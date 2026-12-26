import { createSHA256 } from 'hash-wasm';

export const BLOCK_BYTES = 16 * 1024;
const TIMEOUT = 120000;
const cancelled = () => new DOMException('Передача отменена', 'AbortError');
const protocolError = () => new Error('Некорректные данные протокола передачи файла');
const timeoutError = () => new Error('Истекло время ожидания ответа при передаче файла');

function control(data) {
  if (typeof data !== 'string' || data.length > 512) throw protocolError();
  let value;
  try { value = JSON.parse(data); } catch { throw protocolError(); }
  if (!value || typeof value !== 'object') throw protocolError();
  return value;
}

function waitEvent(channel, event, signal, action) {
  return new Promise((resolve, reject) => {
    let timer;
    function finish(error, value) {
      clearTimeout(timer);
      channel.removeEventListener(event, received);
      channel.removeEventListener('close', closed);
      channel.removeEventListener('error', closed);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    }
    const received = e => finish(null, e);
    const closed = () => finish(new Error('Канал передачи закрыт'));
    const abort = () => finish(cancelled());
    if (signal?.aborted) { abort(); return; }
    if (channel.readyState !== 'open') { closed(); return; }
    channel.addEventListener(event, received);
    channel.addEventListener('close', closed);
    channel.addEventListener('error', closed);
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => finish(timeoutError()), TIMEOUT);
    if (action) Promise.resolve().then(action).catch(finish);
  });
}

async function sendBounded(channel, data, signal) {
  channel.bufferedAmountLowThreshold = BLOCK_BYTES;
  while (channel.bufferedAmount > BLOCK_BYTES) {
    await waitEvent(channel, 'bufferedamountlow', signal);
  }
  if (signal?.aborted) throw cancelled();
  if (channel.readyState !== 'open') throw new Error('Канал передачи закрыт');
  channel.send(data);
}

async function exchange(channel, data, signal) {
  const request = new AbortController();
  const abort = () => request.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const reply = await waitEvent(channel, 'message', request.signal,
      () => sendBounded(channel, data, request.signal));
    return control(reply.data);
  } finally {
    request.abort();
    signal?.removeEventListener('abort', abort);
  }
}

export async function sendFile({ channel, file, signal, onProgress = () => {} }) {
  const hash = await createSHA256();
  hash.init();
  let bytes = 0;
  while (bytes < file.size) {
    if (signal?.aborted) throw cancelled();
    const block = await file.slice(bytes, bytes + Math.min(BLOCK_BYTES, file.size - bytes)).arrayBuffer();
    if (block.byteLength !== Math.min(BLOCK_BYTES, file.size - bytes)) throw protocolError();
    hash.update(new Uint8Array(block));
    const reply = await exchange(channel, block, signal);
    bytes += block.byteLength;
    if (reply.type !== 'ack' || reply.bytes !== bytes) throw protocolError();
    onProgress(bytes);
  }
  const sha256 = hash.digest('hex');
  const reply = await exchange(channel, JSON.stringify({ type: 'finish', size: bytes, sha256 }), signal);
  if (reply.type !== 'verified' || reply.size !== bytes || reply.sha256 !== sha256) throw protocolError();
  return { bytes, sha256 };
}

export async function receiveFile({ channel, writable, expectedSize, signal, onProgress = () => {}, onStored = async () => {} }) {
  let inFlight;
  let closed = false;
  const lifetime = new AbortController();
  try {
    if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) throw protocolError();
    const hashReady = createSHA256().then(hash => { hash.init(); return hash; });
    return await new Promise((resolve, reject) => {
      let bytes = 0;
      let busy = false;
      let settled = false;
      let timer;
      function finish(error, result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        channel.removeEventListener('message', receive);
        channel.removeEventListener('close', disconnected);
        channel.removeEventListener('error', disconnected);
        signal?.removeEventListener('abort', abort);
        lifetime.abort();
        if (error) reject(error); else resolve(result);
      }
      const abort = () => finish(cancelled());
      const disconnected = () => finish(new Error('Канал передачи закрыт'));
      function resetTimer() {
        clearTimeout(timer);
        timer = setTimeout(() => finish(timeoutError()), TIMEOUT);
      }
      async function message(event) {
        busy = true;
        resetTimer();
        try {
          const hash = await hashReady;
          if (settled) return;
          if (event.data instanceof ArrayBuffer) {
            const length = event.data.byteLength;
            if (length === 0 || length !== Math.min(BLOCK_BYTES, expectedSize - bytes)) throw protocolError();
            const block = new Uint8Array(event.data);
            await writable.write(block);
            if (settled) return;
            hash.update(block);
            bytes += length;
            onProgress(bytes);
            await sendBounded(channel, JSON.stringify({ type: 'ack', bytes }), lifetime.signal);
            busy = false;
            if (!settled) resetTimer();
          } else {
            const end = control(event.data);
            const sha256 = hash.digest('hex');
            if (end.type !== 'finish' || bytes !== expectedSize || end.size !== bytes || end.sha256 !== sha256) {
              throw new Error('Размер файла или SHA-256 не совпадает');
            }
            await writable.close();
            closed = true;
            if (settled) return;
            await onStored(bytes);
            if (settled) return;
            await sendBounded(channel, JSON.stringify({ type: 'verified', size: bytes, sha256 }), lifetime.signal);
            finish(null, { bytes, sha256 });
          }
        } catch (error) { finish(error); }
      }
      function receive(event) {
        if (busy) { finish(protocolError()); return; }
        inFlight = message(event);
      }
      channel.binaryType = 'arraybuffer';
      channel.addEventListener('message', receive);
      channel.addEventListener('close', disconnected);
      channel.addEventListener('error', disconnected);
      signal?.addEventListener('abort', abort, { once: true });
      hashReady.catch(finish);
      resetTimer();
      if (signal?.aborted) abort();
      else if (['closed', 'closing'].includes(channel.readyState)) disconnected();
    });
  } finally {
    if (!closed) {
      try { await writable.abort(); } catch { /* The stream may already be errored. */ }
    }
    // Wait for a pending write/close or OPFS getFile before caller removes the entry.
    await inFlight;
  }
}
