'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createP2PSessions } = require('../lib/p2pSessions');

function fakeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  function schedule(callback, delay, interval = false) {
    const id = ++nextId;
    timers.set(id, { callback, at: now + delay, interval: interval ? delay : 0 });
    return id;
  }
  return {
    now: () => now,
    setTimeout: (callback, delay) => schedule(callback, delay),
    clearTimeout: id => timers.delete(id),
    setInterval: (callback, delay) => schedule(callback, delay, true),
    clearInterval: id => timers.delete(id),
    count: () => timers.size,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const [id, timer] = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
        if (!timer || timer.at > end) break;
        now = timer.at;
        if (timer.interval) timer.at += timer.interval;
        else timers.delete(id);
        await timer.callback();
      }
      now = end;
    },
  };
}

function fakeSocket(id, userId) {
  return { id, data: { userId }, connected: true, events: [],
    emit(event, payload) { this.events.push({ event, payload }); } };
}

function fixture() {
  const clock = fakeClock();
  const first = fakeSocket('first', 1);
  const second = fakeSocket('second', 2);
  const third = fakeSocket('third', 3);
  const tab = fakeSocket('second-tab', 2);
  const sockets = [first, second, third, tab];
  const access = { allowed: true, error: false };
  const sessions = createP2PSessions({
    clock, findSocket: userId => sockets.find(socket => socket.data.userId === userId && socket.connected),
    isOnline: socket => socket.connected,
    canConnect: async () => { if (access.error) throw new Error('DB unavailable'); return access.allowed; },
  });
  const command = (socket, event, payload) => sessions.handle(socket, event, payload);
  const request = (socket = first, targetUserId = 2) => command(socket, 'request', { targetUserId, type: 'audio' });
  const events = (socket, event) => socket.events.filter(item => item.event === `p2p:${event}`).map(item => item.payload);
  return { clock, first, second, third, tab, access, sessions, command, request, events };
}

async function accepted(f) {
  const result = await f.request();
  assert.equal(result.ok, true);
  assert.deepEqual(await f.command(f.second, 'accept', { sessionId: result.sessionId }), { ok: true, sessionId: result.sessionId, state: 'connecting' });
  return result.sessionId;
}

test('создание файлового сеанса, принятие и переход в active после двух подтверждений', async () => {
  const f = fixture();
  const file = { name: 'file.bin', size: Number.MAX_SAFE_INTEGER };
  const result = await f.command(f.first, 'request', { targetUserId: 2, type: 'file', file });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'pending');
  assert.match(result.sessionId, /^[0-9a-f-]{36}$/);
  const { sessionId } = result;
  assert.deepEqual(f.events(f.second, 'incoming'), [{ sessionId, type: 'file', fromUserId: 1, file }]);
  assert.deepEqual(f.events(f.tab, 'incoming'), []);
  assert.equal((await f.command(f.second, 'accept', { sessionId })).state, 'connecting');
  for (const socket of [f.first, f.second]) assert.deepEqual(f.events(socket, 'accepted'), [{ sessionId, type: 'file' }]);
  assert.equal((await f.command(f.first, 'connected', { sessionId })).state, 'connecting');
  assert.equal((await f.command(f.first, 'connected', { sessionId })).state, 'connecting');
  assert.deepEqual(f.events(f.first, 'active'), []);
  assert.equal((await f.command(f.second, 'connected', { sessionId })).state, 'active');
  for (const socket of [f.first, f.second]) assert.deepEqual(f.events(socket, 'active'), [{ sessionId, type: 'file' }]);
  assert.equal(f.clock.count(), 1);
  await f.clock.advance(90000);
  assert.equal((await f.command(f.second, 'end', { sessionId, reason: 'completed' })).ok, true);
  assert.equal(f.clock.count(), 0);
});

test('посторонний пользователь и другая вкладка не могут принять или изменить сеанс', async () => {
  const f = fixture();
  const { sessionId } = await f.request();
  for (const socket of [f.third, f.tab]) {
    for (const event of ['accept', 'reject', 'connected', 'end', 'signal']) {
      assert.equal((await f.command(socket, event, { sessionId, ...(event === 'signal' ? { signal: { type: 'candidate', candidate: null } } : {}) })).code, 'FORBIDDEN');
    }
  }
  assert.equal((await f.command(f.first, 'accept', { sessionId })).code, 'FORBIDDEN');
  assert.equal((await f.command(f.second, 'accept', { sessionId })).ok, true);
  assert.equal((await f.command(f.tab, 'signal', { sessionId, signal: { type: 'candidate', candidate: null } })).code, 'FORBIDDEN');
  assert.equal((await f.command(f.second, 'end', { sessionId })).ok, true);
});

test('один пользователь не может иметь параллельные сеансы, включая конкурентные запросы и вкладки', async () => {
  const f = fixture();
  const results = await Promise.all([f.request(f.first, 2), f.request(f.third, 2)]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.find(result => !result.ok).code, 'BUSY');
  const { sessionId } = results.find(result => result.ok);
  assert.equal((await f.request(f.tab, 3)).code, 'BUSY');
  assert.equal((await f.command(f.second, 'reject', { sessionId })).ok, true);
  assert.equal((await f.request()).ok, true);
});

test('до принятия сигнализация запрещена; после принятия пересылается только второму участнику', async () => {
  const f = fixture();
  const { sessionId } = await f.request();
  const offer = { type: 'offer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' };
  assert.equal((await f.command(f.first, 'signal', { sessionId, signal: offer })).code, 'BAD_STATE');
  assert.equal((await f.command(f.first, 'connected', { sessionId })).code, 'BAD_STATE');
  await f.command(f.second, 'accept', { sessionId });
  assert.equal((await f.command(f.first, 'signal', { sessionId, signal: offer })).ok, true);
  assert.deepEqual(f.events(f.second, 'signal'), [{ sessionId, signal: offer }]);
  assert.deepEqual(f.events(f.third, 'signal'), []);
  assert.deepEqual(f.events(f.tab, 'signal'), []);
  const answer = { type: 'answer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' };
  const candidate = { type: 'candidate', candidate: { candidate: 'candidate:1 1 UDP 1 192.0.2.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: null } };
  for (const signal of [answer, candidate, { type: 'candidate', candidate: null }]) {
    assert.equal((await f.command(f.second, 'signal', { sessionId, signal })).ok, true);
  }
  assert.deepEqual(f.events(f.first, 'signal').map(event => event.signal), [answer, candidate, { type: 'candidate', candidate: null }]);
});

test('отклоняются произвольные payload, бинарные данные, адресат и некорректные метаданные', async () => {
  const f = fixture();
  for (const size of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '5']) {
    assert.equal((await f.command(f.first, 'request', { targetUserId: 2, type: 'file', file: { name: 'file', size } })).code, 'BAD_PAYLOAD');
  }
  assert.equal((await f.command(f.first, 'request', { targetUserId: 2, type: 'audio', file: {} })).code, 'BAD_PAYLOAD');
  const sessionId = await accepted(f);
  for (const signal of [Buffer.from('file'), { type: 'file', data: Buffer.from('file') },
    { type: 'offer', sdp: 'not SDP' }, { type: 'answer', sdp: 'v=0\n', binary: Buffer.from('file') },
    { type: 'candidate', candidate: { candidate: 'arbitrary', sdpMid: '0' } },
    { type: 'candidate', candidate: { candidate: 'candidate:1', sdpMid: '0', extra: true } }]) {
    assert.equal((await f.command(f.first, 'signal', { sessionId, signal })).code, 'BAD_PAYLOAD');
  }
  assert.equal((await f.command(f.first, 'signal', { sessionId, targetUserId: 3, signal: { type: 'candidate', candidate: null } })).code, 'BAD_PAYLOAD');
  assert.deepEqual(f.events(f.second, 'signal'), []);
});

test('самовызов, отсутствие общего сообщества, офлайн и ошибка БД отклоняются', async () => {
  const f = fixture();
  assert.equal((await f.request(f.first, 1)).code, 'SELF');
  f.access.allowed = false;
  assert.equal((await f.request()).code, 'FORBIDDEN');
  f.access.allowed = true;
  f.access.error = true;
  assert.equal((await f.request()).code, 'SERVER_ERROR');
  f.access.error = false;
  f.second.connected = false;
  f.tab.connected = false;
  assert.equal((await f.request()).code, 'OFFLINE');
  assert.equal(f.clock.count(), 0);
});

test('отмена и отклонение уведомляют обе стороны, освобождают пользователей и очищают таймеры', async () => {
  const f = fixture();
  const one = await f.request();
  assert.equal((await f.command(f.first, 'end', { sessionId: one.sessionId, reason: 'cancelled' })).ok, true);
  for (const socket of [f.first, f.second]) assert.equal(f.events(socket, 'ended')[0].reason, 'cancelled');
  assert.equal(f.clock.count(), 0);
  assert.equal((await f.command(f.second, 'accept', { sessionId: one.sessionId })).code, 'NOT_FOUND');
  const two = await f.request();
  assert.equal((await f.command(f.second, 'reject', { sessionId: two.sessionId })).ok, true);
  for (const socket of [f.first, f.second]) assert.equal(f.events(socket, 'ended')[1].reason, 'rejected');
  assert.equal(f.clock.count(), 0);
  assert.equal((await f.request()).ok, true);
});

test('ожидание предложения ограничено 60 секундами, установление соединения — 30 секундами', async () => {
  const f = fixture();
  const first = await f.request();
  await f.clock.advance(59999);
  assert.equal((await f.request()).code, 'BUSY');
  await f.clock.advance(1);
  assert.equal(f.events(f.first, 'ended')[0].reason, 'pending_timeout');
  assert.equal((await f.command(f.second, 'accept', { sessionId: first.sessionId })).code, 'NOT_FOUND');
  assert.equal(f.clock.count(), 0);
  const sessionId = await accepted(f);
  await f.command(f.first, 'connected', { sessionId });
  await f.clock.advance(29999);
  assert.equal((await f.request()).code, 'BUSY');
  await f.clock.advance(1);
  assert.equal(f.events(f.second, 'ended')[1].reason, 'connecting_timeout');
  assert.equal(f.clock.count(), 0);
  assert.equal((await f.request()).ok, true);
});

test('отключение другой вкладки не влияет на сеанс, отключение связанного сокета завершает его', async () => {
  const f = fixture();
  const sessionId = await accepted(f);
  f.tab.connected = false;
  f.sessions.disconnect(f.tab);
  assert.deepEqual(f.events(f.first, 'ended'), []);
  f.second.connected = false;
  f.sessions.disconnect(f.second);
  assert.deepEqual(f.events(f.first, 'ended'), [{ sessionId, type: 'audio', reason: 'disconnected' }]);
  assert.equal(f.clock.count(), 0);
  assert.equal((await f.request(f.first, 3)).ok, true);
});

test('утрата доступа блокирует сигнализацию и периодически завершает активный сеанс', async () => {
  const f = fixture();
  const sessionId = await accepted(f);
  f.access.allowed = false;
  assert.equal((await f.command(f.first, 'signal', { sessionId, signal: { type: 'candidate', candidate: null } })).code, 'FORBIDDEN');
  assert.deepEqual(f.events(f.second, 'signal'), []);
  assert.equal(f.events(f.first, 'ended')[0].reason, 'access_lost');
  assert.equal(f.clock.count(), 0);
  f.access.allowed = true;
  const activeId = await accepted(f);
  await f.command(f.first, 'connected', { sessionId: activeId });
  await f.command(f.second, 'connected', { sessionId: activeId });
  f.access.allowed = false;
  await f.clock.advance(5000);
  assert.equal(f.events(f.second, 'ended')[1].reason, 'access_lost');
  assert.equal(f.clock.count(), 0);
});
