import { createPeerConnection, p2pCommand } from './peerConnection.js';
import { createP2PSlot } from './p2pSlot.js';

const REASONS = {
  rejected: 'Вызов отклонён', cancelled: 'Вызов отменён', ended: 'Вызов завершён',
  pending_timeout: 'Собеседник не ответил', connecting_timeout: 'Не удалось установить прямое соединение',
  disconnected: 'Собеседник отключился', access_lost: 'Доступ к общему сообществу потерян',
  error: 'Ошибка аудиосвязи',
};

function microphoneError(error) {
  return ({
    NotAllowedError: 'Доступ к микрофону запрещён. Проверьте разрешения браузера.',
    NotFoundError: 'Микрофон не найден',
    NotReadableError: 'Не удалось получить доступ к микрофону. Возможно, он занят.',
    SecurityError: 'Доступ к микрофону недоступен в этом контексте',
    AbortError: 'Получение доступа к микрофону прервано',
  })[error?.name] || error?.message || 'Ошибка микрофона';
}

function getMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Для микрофона необходим совместимый браузер и HTTPS или localhost');
  return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
}

function createAudio() {
  const audio = document.createElement('audio');
  audio.hidden = true;
  audio.autoplay = false;
  audio.setAttribute('playsinline', '');
  document.body.append(audio);
  return audio;
}

const stopStream = stream => stream?.getTracks().forEach(track => track.stop());

export function createAudioController(socket, onChange, slot = createP2PSlot(), {
  microphone = getMicrophone,
  peerFactory = createPeerConnection,
  audioFactory = createAudio,
  streamFactory = () => new MediaStream(),
} = {}) {
  let current = null;
  let disposed = false;
  const live = s => current === s && !disposed;
  const command = (name, s, extra = {}) => p2pCommand(socket, name, { sessionId: s.id, ...extra });
  function publish(s, stage = s.stage, message = s.message || '') {
    s.stage = stage;
    s.message = message;
    if (!disposed) onChange({
      direction: s.direction, peerUserId: s.peerUserId, peerName: s.peerName,
      stage, message, muted: s.muted, playbackBlocked: s.playbackBlocked,
      seconds: s.startedAt == null ? 0 : Math.floor((Date.now() - s.startedAt) / 1000),
    });
  }
  function reserve(direction, peerUserId, peerName, id = null) {
    if (disposed || current) return null;
    const release = slot.acquire();
    if (!release) return null;
    const s = { direction, peerUserId, peerName, id, release, muted: false, early: [], listeners: [] };
    current = s;
    return s;
  }
  function listen(s, target, event, callback) {
    target.addEventListener(event, callback);
    s.listeners.push(() => target.removeEventListener(event, callback));
  }
  function cleanup(s) {
    if (current === s) current = null;
    clearTimeout(s.timer);
    clearInterval(s.ticker);
    for (const remove of s.listeners.splice(0)) remove();
    s.peer?.close();
    stopStream(s.local);
    stopStream(s.remote);
    if (s.audio) {
      s.audio.pause();
      s.audio.srcObject = null;
      s.audio.remove();
    }
    s.early.length = 0;
    s.release();
  }
  function finish(s, stage, message, reason) {
    if (!live(s)) return;
    const reject = s.direction === 'incoming' && !s.acceptSent;
    cleanup(s);
    s.playbackBlocked = false;
    publish(s, stage, message);
    if (reason && s.id && socket.connected) {
      void command(reject ? 'reject' : 'end', s, reject ? {} : { reason }).catch(() => {});
    }
  }
  const fail = (s, error) => finish(s, 'error', error?.message || 'Ошибка аудиосвязи', 'error');
  function arm(s, ms, message) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => fail(s, new Error(message)), ms);
  }
  async function acquireMicrophone(s) {
    let stream;
    try {
      stream = await microphone();
      if (!live(s)) { stopStream(stream); return false; }
      s.local = stream;
      if (!stream.getAudioTracks().length || stream.getAudioTracks().every(track => track.readyState === 'ended')) {
        throw new Error('Микрофон не найден');
      }
      for (const track of stream.getTracks()) {
        if (track.kind !== 'audio') { track.stop(); continue; }
        listen(s, track, 'ended', () => fail(s, new Error('Микрофон отключён')));
      }
      return true;
    } catch (error) {
      if (live(s)) fail(s, new Error(microphoneError(error)));
      else stopStream(stream);
      return false;
    }
  }
  async function play(s) {
    if (!live(s) || !s.audio?.srcObject) return;
    try {
      // Calling play() directly also permits a user-gesture retry in Safari/Chrome.
      await s.audio.play();
      if (live(s)) { s.playbackBlocked = false; publish(s); }
    } catch (error) {
      if (!live(s)) return;
      if (error.name === 'NotAllowedError') { s.playbackBlocked = true; publish(s); }
      else fail(s, new Error('Не удалось воспроизвести звук собеседника'));
    }
  }
  function begin(s) {
    if (!live(s) || s.peer) return;
    try {
      publish(s, 'connecting');
      arm(s, 35000, 'Не удалось установить прямое аудиосоединение');
      s.remote = streamFactory();
      s.audio = audioFactory();
      listen(s, s.audio, 'error', () => fail(s, new Error('Ошибка воспроизведения звука')));
      s.peer = peerFactory({
        socket, sessionId: s.id, initiator: s.direction === 'outgoing',
        onError: error => fail(s, error), onDataChannel: channel => channel.close(),
      });
      listen(s, s.peer.pc, 'track', event => {
        if (!live(s)) return;
        const track = event.track;
        if (track.kind !== 'audio') { track.stop(); return; }
        s.remote.addTrack(track);
        listen(s, track, 'ended', () => fail(s, new Error('Аудиопоток собеседника отключён')));
        s.audio.srcObject = s.remote;
        void play(s);
      });
      for (const track of s.local.getAudioTracks()) s.peer.pc.addTrack(track, s.local);
      if (s.direction === 'outgoing') void s.peer.startOffer();
    } catch (error) { fail(s, error); }
  }
  function event(name, payload) {
    const s = current;
    if (!s || !payload || (payload.type && payload.type !== 'audio')) return;
    if (!s.id && s.direction === 'outgoing') {
      if (s.early.length >= 256) fail(s, new Error('Слишком много сообщений сигнализации'));
      else s.early.push([name, payload]);
      return;
    }
    if (s.id !== payload.sessionId) return;
    if (name === 'accepted') begin(s);
    else if (name === 'signal') {
      if (s.peer) s.peer.receive(payload.signal);
      else fail(s, new Error('Сигнализация до принятия вызова'));
    } else if (name === 'active' && s.startedAt == null) {
      clearTimeout(s.timer);
      s.startedAt = Date.now();
      publish(s, 'active');
      s.ticker = setInterval(() => { if (live(s)) publish(s); }, 1000);
    } else if (name === 'ended') {
      const reason = payload.reason;
      finish(s, ['ended', 'cancelled', 'rejected', 'pending_timeout'].includes(reason) ? 'ended' : 'error',
        REASONS[reason] || 'Вызов завершён');
    }
  }
  function incoming(payload) {
    if (payload.type !== 'audio') return;
    const s = reserve('incoming', payload.fromUserId, null, payload.sessionId);
    if (!s) {
      void p2pCommand(socket, 'reject', { sessionId: payload.sessionId }).catch(() => {});
      return;
    }
    publish(s, 'incoming');
    arm(s, 65000, 'Истекло время ожидания ответа');
  }
  const handlers = { incoming, ...Object.fromEntries(['accepted', 'signal', 'active', 'ended'].map(name =>
    [name, payload => event(name, payload)])) };
  const disconnect = () => { if (current) finish(current, 'error', 'Связь с сервером сигнализации потеряна'); };
  for (const [name, handler] of Object.entries(handlers)) socket.on('p2p:' + name, handler);
  socket.on('disconnect', disconnect);

  return {
    get busy() { return Boolean(current); },
    async start(member) {
      const s = reserve('outgoing', member.id, member.display_name);
      if (!s) return;
      publish(s, 'microphone');
      if (!await acquireMicrophone(s) || !live(s)) return;
      publish(s, 'waiting');
      try {
        const result = await p2pCommand(socket, 'request', { targetUserId: Number(member.id), type: 'audio' });
        s.id = result.sessionId;
        if (!live(s)) {
          if (socket.connected) void command('end', s, { reason: 'cancelled' }).catch(() => {});
          return;
        }
        arm(s, 65000, 'Собеседник не ответил');
        for (const [name, payload] of s.early.splice(0)) event(name, payload);
      } catch (error) { fail(s, error); }
    },
    async accept() {
      const s = current;
      if (!s || s.stage !== 'incoming') return;
      publish(s, 'microphone');
      if (!await acquireMicrophone(s) || !live(s)) return;
      s.acceptSent = true;
      publish(s, 'connecting');
      try { await command('accept', s); begin(s); }
      catch (error) { fail(s, error); }
    },
    toggleMute() {
      const s = current;
      if (!s?.local || s.stage !== 'active') return;
      s.muted = !s.muted;
      for (const track of s.local.getAudioTracks()) track.enabled = !s.muted;
      publish(s);
    },
    resumePlayback() { if (current) return play(current); },
    end() {
      const s = current;
      if (!s) return;
      const incoming = s.direction === 'incoming' && !s.acceptSent;
      finish(s, 'ended', incoming ? 'Вызов отклонён' : 'Вызов завершён', s.stage === 'active' ? 'ended' : 'cancelled');
    },
    dispose() {
      if (disposed) return;
      if (current) {
        const s = current;
        const reject = s.direction === 'incoming' && !s.acceptSent;
        cleanup(s);
        if (s.id && socket.connected) void command(reject ? 'reject' : 'end', s, reject ? {} : { reason: 'cancelled' }).catch(() => {});
      }
      disposed = true;
      for (const [name, handler] of Object.entries(handlers)) socket.off('p2p:' + name, handler);
      socket.off('disconnect', disconnect);
    },
  };
}
