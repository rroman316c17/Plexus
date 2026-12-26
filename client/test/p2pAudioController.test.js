import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioController } from '../src/lib/p2pAudioController.js';
import { createFileController } from '../src/lib/p2pFileController.js';
import { createP2PSlot } from '../src/lib/p2pSlot.js';
import { createReceiveStorage } from '../src/lib/p2pFileStorage.js';

class Socket {
  connected = true;
  handlers = new Map();
  commands = [];
  response = null;
  on(event, handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(handler);
  }
  off(event, handler) { this.handlers.get(event)?.delete(handler); }
  timeout() { return this; }
  emit(event, payload, ack) {
    this.commands.push({ event, payload });
    ack(null, this.response?.(event, payload) || { ok: true, sessionId: 'outgoing-id' });
  }
  receive(event, data) {
    for (const handler of this.handlers.get(event) || []) handler(data);
  }
}
class Track extends EventTarget {
  kind = 'audio';
  enabled = true;
  readyState = 'live';
  stop() { this.readyState = 'ended'; }
}
class Stream {
  constructor(tracks = []) { this.tracks = tracks; }
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks.filter(track => track.kind === 'audio'); }
  addTrack(track) { this.tracks.push(track); }
}
class Audio extends EventTarget {
  srcObject = null;
  played = false;
  paused = false;
  removed = false;
  blocked = false;
  async play() {
    if (this.blocked) throw new DOMException('blocked', 'NotAllowedError');
    this.played = true;
  }
  pause() { this.paused = true; }
  remove() { this.removed = true; }
}
const member = { id: 5, display_name: 'Пользователь' };

function setup(t, options = {}) {
  const socket = new Socket();
  const slot = createP2PSlot();
  const states = [];
  const local = new Track();
  const remote = new Track();
  const audio = new Audio();
  const pc = new EventTarget();
  const added = [];
  pc.addTrack = (track, stream) => added.push({ track, stream });
  const peer = {
    pc, closed: false, offered: false, received: [],
    close() { this.closed = true; },
    startOffer() { this.offered = true; },
    receive(signal) { this.received.push(signal); },
  };
  const controller = createAudioController(socket, state => states.push(state), slot, {
    microphone: async () => new Stream([local]),
    peerFactory: () => peer,
    audioFactory: () => audio,
    streamFactory: () => new Stream(),
    ...options,
  });
  t.after(() => controller.dispose());
  const event = (name, extra = {}) => socket.receive('p2p:' + name, { type: 'audio', sessionId: 'outgoing-id', ...extra });
  const state = () => states.at(-1);
  const track = () => pc.dispatchEvent(Object.assign(new Event('track'), { track: remote }));
  return { socket, slot, controller, local, remote, audio, peer, added, event, state, track };
}

test('исходящий вызов, offer, SDP, звук, mute, завершение', async t => {
  const f = setup(t);
  await f.controller.start(member);
  assert.equal(f.state().stage, 'waiting');
  assert.deepEqual(f.socket.commands[0], { event: 'p2p:request', payload: { targetUserId: 5, type: 'audio' } });
  f.event('accepted');
  assert.equal(f.peer.offered, true);
  assert.equal(f.added[0].track, f.local);
  f.event('signal', { signal: { type: 'answer', sdp: 'mock' } });
  assert.equal(f.peer.received.length, 1);
  f.event('active');
  f.track();
  await Promise.resolve();
  assert.equal(f.audio.played, true);
  assert.equal(f.state().stage, 'active');
  f.controller.toggleMute();
  assert.equal(f.local.enabled, false);
  f.controller.toggleMute();
  assert.equal(f.local.enabled, true);
  f.controller.end();
  assert.equal(f.state().stage, 'ended');
  assert.equal(f.socket.commands.at(-1).payload.reason, 'ended');
  assert.equal(f.local.readyState, 'ended');
  assert.equal(f.remote.readyState, 'ended');
  assert.equal(f.peer.closed, true);
  assert.equal(f.audio.srcObject, null);
  assert.equal(f.audio.removed, true);
  assert.equal(f.audio.paused, true);
  assert.equal(f.slot.busy, false);
});

test('входящий вызов: принятие, без offer, завершение собеседником', async t => {
  const f = setup(t);
  f.event('incoming', { fromUserId: 5 });
  assert.equal(f.state().stage, 'incoming');
  await f.controller.accept();
  assert.equal(f.socket.commands[0].event, 'p2p:accept');
  assert.equal(f.peer.offered, false);
  f.event('accepted');
  assert.equal(f.added.length, 1);
  f.event('active');
  f.event('ended', { reason: 'access_lost' });
  assert.equal(f.state().stage, 'error');
  assert.match(f.state().message, /Доступ/);
  assert.equal(f.local.readyState, 'ended');
  assert.equal(f.peer.closed, true);
  assert.equal(f.slot.busy, false);
});

test('отклонение входящего не запрашивает микрофон', t => {
  const f = setup(t, { microphone: () => assert.fail('Микрофон не должен запрашиваться') });
  f.event('incoming', { fromUserId: 5 });
  f.controller.end();
  assert.equal(f.socket.commands[0].event, 'p2p:reject');
  assert.equal(f.state().stage, 'ended');
  assert.equal(f.slot.busy, false);
});

test('отказ микрофона отклоняет входящий и освобождает слот', async t => {
  const f = setup(t, { microphone: async () => { throw new DOMException('denied', 'NotAllowedError'); } });
  f.event('incoming', { fromUserId: 5 });
  await f.controller.accept();
  assert.equal(f.socket.commands[0].event, 'p2p:reject');
  assert.match(f.state().message, /микрофону запрещён/);
  assert.equal(f.slot.busy, false);
});

test('отмена во время разрешения микрофона останавливает поздний поток', async t => {
  let resolve;
  const f = setup(t, { microphone: () => new Promise(r => { resolve = r; }) });
  const pending = f.controller.start(member);
  f.controller.end();
  resolve(new Stream([f.local]));
  await pending;
  assert.equal(f.local.readyState, 'ended');
  assert.equal(f.socket.commands.length, 0);
  assert.equal(f.slot.busy, false);
});

test('занятость удалённого пользователя освобождает микрофон', async t => {
  const f = setup(t);
  f.socket.response = () => ({ ok: false, message: 'Один из участников уже занят' });
  await f.controller.start(member);
  assert.match(f.state().message, /занят/);
  assert.equal(f.local.readyState, 'ended');
  assert.equal(f.slot.busy, false);
});

test('запрет autoplay: ручное воспроизведение, отключение и очистка', async t => {
  const f = setup(t);
  f.audio.blocked = true;
  await f.controller.start(member);
  f.event('accepted');
  f.event('active');
  f.track();
  await Promise.resolve();
  assert.equal(f.state().playbackBlocked, true);
  f.audio.blocked = false;
  await f.controller.resumePlayback();
  assert.equal(f.state().playbackBlocked, false);
  assert.equal(f.audio.played, true);
  f.socket.receive('disconnect');
  assert.equal(f.state().stage, 'error');
  assert.equal(f.local.readyState, 'ended');
  assert.equal(f.audio.removed, true);
  assert.equal(f.slot.busy, false);
  f.controller.dispose();
  assert.ok([...f.socket.handlers.values()].every(handlers => handlers.size === 0));
});

test('общий слот исключает пересечение реальных файлового и аудиоконтроллеров', async t => {
  const f = setup(t);
  const fileStates = [];
  const file = createFileController(f.socket, state => fileStates.push(state), undefined, f.slot);
  t.after(() => file.dispose());
  await f.controller.start(member);
  await file.start(member, { name: 'test', size: 1 });
  assert.equal(fileStates.length, 0);
  f.socket.receive('p2p:incoming', { type: 'file', sessionId: 'file-id', fromUserId: 6, file: { name: 'test', size: 1 } });
  assert.equal(f.socket.commands.at(-1).event, 'p2p:reject');
  assert.equal(f.state().stage, 'waiting');
  f.controller.end();
  await file.start(member, { name: 'test', size: 1 });
  assert.equal(fileStates.at(-1).stage, 'waiting');
  const count = f.socket.commands.length;
  await f.controller.start(member);
  assert.equal(f.socket.commands.length, count);
  f.event('incoming', { fromUserId: 6, sessionId: 'audio-id' });
  assert.equal(f.socket.commands.at(-1).event, 'p2p:reject');
  // Typed events with an identical ID must not affect the file controller.
  f.event('ended', { reason: 'ended' });
  assert.equal(fileStates.at(-1).stage, 'waiting');
  file.cancel();
  assert.equal(f.slot.busy, false);
  f.event('incoming', { fromUserId: 6, sessionId: 'audio-id' });
  assert.equal(f.state().stage, 'incoming');
});

test('UnknownError OPFS сообщает о возможном ограничении приватного режима', async () => {
  await assert.rejects(createReceiveStorage('test', {
    picker: null,
    storage: { async getDirectory() { throw new DOMException('unavailable', 'UnknownError'); } },
  }), /приватный режим/);
});

test('отказ собеседника останавливает микрофон исходящего вызова', async t => {
  const f = setup(t);
  await f.controller.start(member);
  f.event('ended', { reason: 'rejected' });
  assert.match(f.state().message, /отклонён/);
  assert.equal(f.local.readyState, 'ended');
  assert.equal(f.slot.busy, false);
});

test('таймаут соединения закрывает peer и освобождает микрофон', async t => {
  const f = setup(t);
  await f.controller.start(member);
  f.event('accepted');
  f.event('ended', { reason: 'connecting_timeout' });
  assert.equal(f.state().stage, 'error');
  assert.equal(f.peer.closed, true);
  assert.equal(f.local.readyState, 'ended');
  assert.equal(f.slot.busy, false);
});

test('отсутствие микрофона не отправляет запрос серверу', async t => {
  const f = setup(t, { microphone: async () => { throw new DOMException('not found', 'NotFoundError'); } });
  await f.controller.start(member);
  assert.match(f.state().message, /Микрофон не найден/);
  assert.equal(f.socket.commands.length, 0);
  assert.equal(f.slot.busy, false);
});
