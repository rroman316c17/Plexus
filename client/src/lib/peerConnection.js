const ACK_TIMEOUT = 10000;
const MAX_CANDIDATES = 256;

export function p2pCommand(socket, command, payload, signal) {
  return new Promise((resolve, reject) => {
    if (!socket.connected || signal?.aborted) { reject(new Error('Связь с сервером сигнализации потеряна')); return; }
    const abort = () => {
      signal?.removeEventListener('abort', abort);
      reject(new DOMException('Сеанс отменён', 'AbortError'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    socket.timeout(ACK_TIMEOUT).emit(`p2p:${command}`, payload, (error, result) => {
      signal?.removeEventListener('abort', abort);
      if (error) reject(new Error('Сервер сигнализации не ответил'));
      else if (!result?.ok) reject(new Error(result?.message || 'Команда P2P отклонена'));
      else resolve(result);
    });
  });
}

function iceServers() {
  const configured = import.meta.env?.VITE_STUN_URL ?? 'stun:stun.l.google.com:19302';
  const urls = configured.split(',').map(value => value.trim()).filter(Boolean);
  if (urls.some(url => !/^stuns?:[^\s]+$/i.test(url))) throw new Error('Для P2P разрешены только STUN-серверы');
  return urls.length ? [{ urls }] : [];
}

const relayCandidate = candidate => /\btyp\s+relay\b/i.test(candidate ?? '');
const relaySdp = sdp => /^a=candidate:.*\btyp\s+relay\b/im.test(sdp ?? '');

// Independent of the media/data protocol: callers may configure pc before
// startOffer(), or listen for incoming tracks/data channels.
export function createPeerConnection({ socket, sessionId, initiator, onError, onDataChannel }) {
  if (typeof RTCPeerConnection !== 'function') throw new Error('Браузер не поддерживает WebRTC');
  const pc = new RTCPeerConnection({ iceServers: iceServers(), iceTransportPolicy: 'all' });
  const lifetime = new AbortController();
  const pendingRemote = [];
  const pendingLocal = [];
  let localSent = false;
  let closed = false;
  let connectedReported = false;
  let outgoing = Promise.resolve();
  let incoming = Promise.resolve();
  let queued = 0;

  function fail(error) {
    if (closed) return;
    close();
    onError(error);
  }

  function send(signal) {
    const operation = outgoing.then(() => {
      if (closed) throw new DOMException('Сеанс отменён', 'AbortError');
      return p2pCommand(socket, 'signal', { sessionId, signal }, lifetime.signal);
    });
    outgoing = operation.catch(fail);
    return operation;
  }

  async function sendDescription(description) {
    await pc.setLocalDescription(description);
    if (closed) return;
    const { type, sdp } = pc.localDescription;
    if (relaySdp(sdp)) throw new Error('Ретрансляция WebRTC запрещена');
    await send({ type, sdp });
    if (closed) return;
    localSent = true;
    for (const signal of pendingLocal.splice(0)) void send(signal).catch(fail);
  }

  const ice = event => {
    if (closed) return;
    const candidate = event.candidate;
    if (candidate && relayCandidate(candidate.candidate)) { fail(new Error('Ретрансляция WebRTC запрещена')); return; }
    const signal = { type: 'candidate', candidate: candidate ? {
      candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? null,
      sdpMLineIndex: candidate.sdpMLineIndex ?? null, usernameFragment: candidate.usernameFragment ?? null,
    } : null };
    if (localSent) void send(signal).catch(fail);
    else if (pendingLocal.length >= MAX_CANDIDATES) fail(new Error('Слишком много ICE-кандидатов'));
    else pendingLocal.push(signal);
  };

  function receive(signal) {
    if (closed) return;
    if (++queued > MAX_CANDIDATES) { fail(new Error('Слишком много сообщений сигнализации')); return; }
    incoming = incoming.then(async () => {
      if (closed) return;
      if (signal.type === 'candidate') {
        if (relayCandidate(signal.candidate?.candidate)) throw new Error('Ретрансляция WebRTC запрещена');
        if (!pc.remoteDescription) {
          if (pendingRemote.length >= MAX_CANDIDATES) throw new Error('Слишком много ICE-кандидатов');
          pendingRemote.push(signal.candidate);
        } else await pc.addIceCandidate(signal.candidate);
        return;
      }
      if (relaySdp(signal.sdp) || signal.type !== (initiator ? 'answer' : 'offer') || pc.remoteDescription) {
        throw new Error('Некорректное SDP-описание прямого соединения');
      }
      await pc.setRemoteDescription({ type: signal.type, sdp: signal.sdp });
      for (const candidate of pendingRemote.splice(0)) await pc.addIceCandidate(candidate);
      if (!initiator && !closed) await sendDescription(await pc.createAnswer());
    }).catch(fail).finally(() => { queued -= 1; });
  }

  function stateChanged() {
    if (closed) return;
    if (pc.connectionState === 'connected' && !connectedReported) {
      connectedReported = true;
      void p2pCommand(socket, 'connected', { sessionId }, lifetime.signal).catch(fail);
    } else if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
      fail(new Error('Не удалось установить или сохранить прямое WebRTC-соединение. TURN не используется.'));
    }
  }

  function dataChannel(event) { if (!closed) onDataChannel?.(event.channel); }
  pc.addEventListener('icecandidate', ice);
  pc.addEventListener('connectionstatechange', stateChanged);
  pc.addEventListener('datachannel', dataChannel);

  function close() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    pendingLocal.length = 0;
    pendingRemote.length = 0;
    pc.removeEventListener('icecandidate', ice);
    pc.removeEventListener('connectionstatechange', stateChanged);
    pc.removeEventListener('datachannel', dataChannel);
    pc.close();
  }

  async function startOffer() {
    if (closed || !initiator) return;
    try { await sendDescription(await pc.createOffer()); }
    catch (error) { fail(error); }
  }

  return { pc, receive, startOffer, close };
}
