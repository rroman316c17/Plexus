const { randomUUID } = require('node:crypto');

const PENDING_MS = 60000;
const CONNECTING_MS = 30000;
const ACCESS_CHECK_MS = 5000;
const COMMANDS = ['request', 'accept', 'reject', 'signal', 'connected', 'end'];
const END_REASONS = ['ended', 'cancelled', 'completed', 'error'];

const fail = (code, message) => ({ ok: false, code, message });
const ok = (session, extra = {}) => ({ ok: true, sessionId: session.id, ...extra });
const badPayload = () => fail('BAD_PAYLOAD', 'Некорректные данные команды P2P');
const missing = () => fail('NOT_FOUND', 'Сеанс не найден или завершён');
const forbidden = () => fail('FORBIDDEN', 'Нет доступа к сеансу P2P');
const badState = () => fail('BAD_STATE', 'Команда недоступна в текущем состоянии сеанса');
const offline = () => fail('OFFLINE', 'Один из участников не в сети');
const busy = () => fail('BUSY', 'Один из участников уже занят');
const serverError = () => fail('SERVER_ERROR', 'Ошибка сигнализации P2P');

function record(value) {
  return value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function only(value, keys) {
  return record(value) && Object.keys(value).every(key => keys.includes(key));
}

function userId(value) {
  return Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function fileMetadata(value) {
  if (!only(value, ['name', 'size']) || typeof value.name !== 'string' || !value.name.trim()
      || Buffer.byteLength(value.name, 'utf8') > 1024 || /[\u0000-\u001f\u007f]/.test(value.name)
      || !Number.isSafeInteger(value.size) || value.size < 0) return null;
  return { name: value.name, size: value.size };
}

function validateSignal(value) {
  if (!record(value)) return null;
  if (value.type === 'offer' || value.type === 'answer') {
    if (!only(value, ['type', 'sdp']) || typeof value.sdp !== 'string'
        || !/^v=0\r?\n/.test(value.sdp) || Buffer.byteLength(value.sdp, 'utf8') > 65536
        || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value.sdp)) return null;
    return { type: value.type, sdp: value.sdp };
  }
  if (value.type !== 'candidate' || !only(value, ['type', 'candidate'])) return null;
  const candidate = value.candidate;
  if (candidate === null) return { type: 'candidate', candidate: null };
  if (!only(candidate, ['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'])
      || typeof candidate.candidate !== 'string' || Buffer.byteLength(candidate.candidate, 'utf8') > 4096
      || /[\u0000-\u001f\u007f]/.test(candidate.candidate)
      || (candidate.candidate !== '' && !candidate.candidate.startsWith('candidate:'))) return null;
  const mid = candidate.sdpMid ?? null;
  const index = candidate.sdpMLineIndex ?? null;
  const fragment = candidate.usernameFragment ?? null;
  const validLabel = label => label === null || (typeof label === 'string' && label.length <= 256 && !/[\u0000-\u001f\u007f]/.test(label));
  if (!validLabel(mid) || !validLabel(fragment)
      || (index !== null && (!Number.isInteger(index) || index < 0 || index > 65535))
      || (candidate.candidate !== '' && mid === null && index === null)) return null;
  return { type: 'candidate', candidate: { candidate: candidate.candidate, sdpMid: mid, sdpMLineIndex: index, usernameFragment: fragment } };
}

function createP2PSessions({ findSocket, isOnline, canConnect, clock = {
  now: Date.now, setTimeout, clearTimeout, setInterval, clearInterval,
} }) {
  const sessions = new Map();
  const byUser = new Map();

  const participant = (socket, session) => session.peers.find(peer => peer.socket === socket && peer.userId === socket.data.userId);
  const live = session => sessions.get(session.id) === session;
  const eventData = session => ({ sessionId: session.id, type: session.type });

  function notify(session, event, payload) {
    for (const peer of session.peers) if (peer.socket.connected) peer.socket.emit(`p2p:${event}`, payload);
  }

  function finish(session, reason) {
    if (!live(session)) return;
    sessions.delete(session.id);
    for (const peer of session.peers) if (byUser.get(peer.userId) === session.id) byUser.delete(peer.userId);
    clock.clearTimeout(session.timeout);
    clock.clearInterval(session.accessTimer);
    notify(session, 'ended', { ...eventData(session), reason });
  }

  function expire(session) {
    if (live(session) && session.deadline !== null && clock.now() >= session.deadline) {
      finish(session, session.state === 'pending' ? 'pending_timeout' : 'connecting_timeout');
    }
    return !live(session);
  }

  function deadline(session, duration) {
    clock.clearTimeout(session.timeout);
    session.deadline = duration === null ? null : clock.now() + duration;
    session.timeout = duration === null ? undefined : clock.setTimeout(() => expire(session), duration);
    session.timeout?.unref?.();
  }

  async function checkPair(first, second) {
    if (!isOnline(first.socket) || !isOnline(second.socket)) return offline();
    let allowed;
    try { allowed = await canConnect(first.userId, second.userId); }
    catch { return serverError(); }
    if (!isOnline(first.socket) || !isOnline(second.socket)) return offline();
    return allowed ? null : forbidden();
  }

  async function verify(session) {
    if (expire(session)) return missing();
    const failure = await checkPair(...session.peers);
    if (expire(session)) return missing();
    if (failure) finish(session, failure.code === 'OFFLINE' ? 'disconnected'
      : failure.code === 'FORBIDDEN' ? 'access_lost' : 'error');
    return failure;
  }

  async function request(socket, payload) {
    if (!only(payload, ['targetUserId', 'type', 'file']) || !userId(payload.targetUserId)
        || !['file', 'audio'].includes(payload.type)) return badPayload();
    const file = payload.type === 'file' ? fileMetadata(payload.file) : null;
    if (payload.type === 'file' ? !file : Object.hasOwn(payload, 'file')) return badPayload();
    const initiatorId = socket.data.userId;
    if (initiatorId === payload.targetUserId) return fail('SELF', 'Нельзя начать сеанс с собой');
    if (byUser.has(initiatorId) || byUser.has(payload.targetUserId)) return busy();
    const target = findSocket(payload.targetUserId);
    if (!target || target.data.userId !== payload.targetUserId) return offline();
    const peers = [{ socket, userId: initiatorId }, { socket: target, userId: payload.targetUserId }];
    const failure = await checkPair(...peers);
    if (failure) return failure;
    // Recheck after the asynchronous DB lookup; reserve both users without
    // an await between the check and insertion into the in-memory registry.
    if (peers.some(peer => !isOnline(peer.socket))) return offline();
    if (peers.some(peer => byUser.has(peer.userId))) return busy();
    const session = { id: randomUUID(), type: payload.type, peers, file, state: 'pending', connected: new Set(), deadline: null, checking: false };
    sessions.set(session.id, session);
    for (const peer of peers) byUser.set(peer.userId, session.id);
    deadline(session, PENDING_MS);
    session.accessTimer = clock.setInterval(async () => {
      if (!live(session) || session.checking) return;
      session.checking = true;
      try { await verify(session); }
      catch { finish(session, 'error'); }
      finally { session.checking = false; }
    }, ACCESS_CHECK_MS);
    session.accessTimer?.unref?.();
    target.emit('p2p:incoming', { ...eventData(session), fromUserId: initiatorId, ...(file ? { file } : {}) });
    return ok(session, { state: session.state });
  }

  async function handle(socket, command, payload) {
    if (!userId(socket?.data?.userId) || !socket.connected) return offline();
    if (!COMMANDS.includes(command)) return badPayload();
    if (command === 'request') return isOnline(socket) ? request(socket, payload) : offline();
    const keys = command === 'signal' ? ['sessionId', 'signal'] : command === 'end' ? ['sessionId', 'reason'] : ['sessionId'];
    if (!only(payload, keys) || typeof payload.sessionId !== 'string' || payload.sessionId.length !== 36) return badPayload();
    const session = sessions.get(payload.sessionId);
    if (!session) return missing();
    const peer = participant(socket, session);
    if (!peer) return forbidden();
    if (expire(session)) return missing();
    if (command === 'end') {
      const reason = payload.reason === undefined ? 'ended' : payload.reason;
      if (!END_REASONS.includes(reason)) return badPayload();
      finish(session, reason);
      return ok(session);
    }
    if (command === 'accept' || command === 'reject') {
      if (peer !== session.peers[1]) return forbidden();
      if (session.state !== 'pending') return badState();
      if (command === 'reject') { finish(session, 'rejected'); return ok(session); }
    } else if (session.state === 'pending') return badState();
    const signal = command === 'signal' ? validateSignal(payload.signal) : null;
    if (command === 'signal' && !signal) return badPayload();
    const failure = await verify(session);
    if (failure) return failure;
    if (command === 'accept') {
      if (session.state !== 'pending') return badState();
      session.state = 'connecting';
      deadline(session, CONNECTING_MS);
      notify(session, 'accepted', eventData(session));
      return ok(session, { state: session.state });
    }
    if (command === 'signal') {
      const other = session.peers.find(item => item !== peer);
      other.socket.emit('p2p:signal', { sessionId: session.id, signal });
      return ok(session);
    }
    if (command === 'connected') {
      session.connected.add(peer.userId);
      if (session.state === 'connecting' && session.connected.size === 2) {
        session.state = 'active';
        deadline(session, null);
        notify(session, 'active', eventData(session));
      }
      return ok(session, { state: session.state });
    }
    return badPayload();
  }

  function disconnect(socket, reason = 'disconnected') {
    const session = sessions.get(byUser.get(socket.data.userId));
    if (session && participant(socket, session)) finish(session, reason);
  }

  return { handle, disconnect };
}

module.exports = { createP2PSessions, COMMANDS };
