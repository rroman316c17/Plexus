import { createPeerConnection, p2pCommand } from './peerConnection.js';
import { receiveFile, sendFile } from './p2pFileTransfer.js';
import { createReceiveStorage } from './p2pFileStorage.js';
import { createP2PSlot } from './p2pSlot.js';

const LABEL = 'plexus-file';
const REASONS = {
  rejected: 'Предложение отклонено', cancelled: 'Передача отменена', ended: 'Сеанс завершён',
  pending_timeout: 'Истекло время ожидания принятия', connecting_timeout: 'Не удалось установить прямое соединение за 30 секунд',
  disconnected: 'Участник отключился', access_lost: 'Доступ к общему сообществу потерян',
  error: 'Передача завершилась ошибкой',
};
const errorText = error => error?.name === 'QuotaExceededError'
  ? 'Недостаточно места для записи файла' : error?.message || 'Ошибка передачи файла';

export function createFileController(socket, onChange, onDownloads = () => {}, slot = createP2PSlot()) {
  const downloads = new Map();
  const publishDownloads = () => {
    if (!disposed) onDownloads([...downloads.values()].map(item => ({ ...item.download, started: item.started, removing: item.removing })));
  };
  async function discard(storage) {
    if (storage) {
      try { await storage.discard(); }
      catch (error) { console.warn('Не удалось очистить временный P2P-файл:', error.name); }
    }
  }
  async function abortStorage(storage) {
    try { await storage.writable.abort(); } catch { /* Stream may already be closed. */ }
    await discard(storage);
  }
  let current = null;
  let disposed = false;
  const live = s => current === s && !s.done && !disposed;
  function publish(s, stage = s.stage, message = '') {
    s.stage = stage;
    if (!disposed) onChange({ direction: s.direction, peerUserId: s.peerUserId, peerName: s.peerName,
      file: s.file, stage, bytes: s.bytes, message });
  }
  function make(direction, peerUserId, file, peerName, id = null) {
    return { direction, peerUserId, peerName, file, id, bytes: 0, abort: new AbortController(), early: [] };
  }
  function command(name, s, extra = {}) {
    return p2pCommand(socket, name, { sessionId: s.id, ...extra });
  }
  function cleanup(s) {
    s.done = true;
    clearTimeout(s.timer);
    s.abort.abort();
    s.channelCleanup?.();
    s.channel?.close();
    s.peer?.close();
    if (s.storage) void abortStorage(s.storage);
    s.storage = null;
    s.localFile = null;
    s.early.length = 0;
    if (current === s) current = null;
    s.release();
  }
  function finish(s, stage, message, reason) {
    if (!live(s)) return;
    const reject = s.direction === 'incoming' && !s.acceptSent && !s.peer;
    cleanup(s);
    publish(s, stage, message);
    if (reason && s.id && socket.connected) {
      void command(reject ? 'reject' : 'end', s, reject ? {} : { reason }).catch(() => {});
    }
  }
  function fail(s, error) { finish(s, 'error', errorText(error), 'error'); }
  function arm(s, ms, message) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => fail(s, new Error(message)), ms);
  }
  function progress(s, bytes) { if (live(s)) { s.bytes = bytes; publish(s, 'transferring'); } }
  function ready(s) {
    if (!live(s) || !s.serverActive || s.channel?.readyState !== 'open' || s.started || s.verified) return;
    s.started = true;
    clearTimeout(s.timer);
    publish(s, 'transferring');
    if (s.direction !== 'outgoing') return;
    void sendFile({ channel: s.channel, file: s.localFile, signal: s.abort.signal,
      onProgress: bytes => progress(s, bytes) }).then(async () => {
      if (!live(s)) return;
      s.verified = true;
      publish(s, 'finishing');
      await command('end', s, { reason: 'completed' });
      finish(s, 'completed', 'Файл передан и проверен');
    }).catch(error => fail(s, error));
  }
  function attachChannel(s, channel) {
    if (!live(s)) { channel.close(); return; }
    if (s.channel || channel.label !== LABEL || !channel.ordered || channel.maxRetransmits != null || channel.maxPacketLifeTime != null) {
      channel.close(); fail(s, new Error('Некорректный канал передачи')); return;
    }
    s.channel = channel;
    channel.binaryType = 'arraybuffer';
    const open = () => ready(s);
    const closed = () => { if (!s.verified) fail(s, new Error('Прямое соединение разорвано')); };
    channel.addEventListener('open', open);
    channel.addEventListener('close', closed);
    channel.addEventListener('error', closed);
    s.channelCleanup = () => {
      channel.removeEventListener('open', open);
      channel.removeEventListener('close', closed);
      channel.removeEventListener('error', closed);
    };
    if (s.direction === 'incoming') {
      const storage = s.storage;
      if (!storage) { fail(s, new Error('Файл для записи не выбран')); return; }
      s.storage = null; // The protocol owns this stream until it has settled.
      let download;
      void receiveFile({ channel, writable: storage.writable, expectedSize: s.file.size, signal: s.abort.signal,
        onProgress: bytes => progress(s, bytes),
        onStored: async bytes => { download = await storage.prepareDownload(bytes); },
      }).then(async () => {
        if (!live(s)) { await discard(storage); return; }
        s.verified = true;
        if (download) {
          downloads.set(download.id, { download, storage, started: false });
          publishDownloads();
        }
        publish(s, 'finishing');
        arm(s, 30000, 'Не получено подтверждение завершения сеанса');
      }).catch(async error => { fail(s, error); await discard(storage); });
    }
    ready(s);
  }
  function begin(s) {
    if (!live(s) || s.peer) return;
    try {
      publish(s, 'connecting');
      arm(s, 35000, 'Не удалось установить прямое WebRTC-соединение');
      s.peer = createPeerConnection({ socket, sessionId: s.id, initiator: s.direction === 'outgoing',
        onError: error => { if (!s.verified) fail(s, error); },
        onDataChannel: channel => attachChannel(s, channel) });
      if (s.direction === 'outgoing') {
        attachChannel(s, s.peer.pc.createDataChannel(LABEL, { ordered: true }));
        void s.peer.startOffer();
      }
    } catch (error) { fail(s, error); }
  }
  function event(name, payload) {
    const s = current;
    if (!s || !payload || (payload.type && payload.type !== 'file')) return;
    if (!s.id && s.direction === 'outgoing') {
      if (s.early.length >= 256) fail(s, new Error('Слишком много сообщений сигнализации'));
      else s.early.push([name, payload]);
      return;
    }
    if (s.id !== payload.sessionId) return;
    if (name === 'accepted') begin(s);
    else if (name === 'signal') { if (s.peer) s.peer.receive(payload.signal); else fail(s, new Error('Сигнализация до принятия сеанса')); }
    else if (name === 'active') { s.serverActive = true; ready(s); }
    else if (name === 'ended') {
      const reason = payload.reason;
      if (reason === 'completed' && s.verified) finish(s, 'completed', 'Файл передан и проверен');
      else if (['rejected', 'cancelled', 'ended'].includes(reason)) finish(s, 'cancelled', REASONS[reason]);
      else finish(s, 'error', REASONS[reason] || 'Передача не подтверждена');
    }
  }
  function incoming(payload) {
    if (payload.type !== 'file') return;
    const release = !current && !disposed && slot.acquire();
    if (!release) {
      void p2pCommand(socket, 'reject', { sessionId: payload.sessionId }).catch(() => {});
      return;
    }
    const s = make('incoming', payload.fromUserId, payload.file, null, payload.sessionId);
    s.release = release;
    current = s;
    publish(s, 'incoming');
    arm(s, 65000, 'Истекло время ожидания принятия');
  }
  const handlers = { incoming, ...Object.fromEntries(['accepted', 'signal', 'active', 'ended'].map(name =>
    [name, payload => event(name, payload)])) };
  const disconnect = () => { if (current) finish(current, 'error', 'Связь с сервером сигнализации потеряна'); };
  for (const [name, handler] of Object.entries(handlers)) socket.on('p2p:' + name, handler);
  socket.on('disconnect', disconnect);

  return {
    get busy() { return Boolean(current); },
    async start(member, file) {
      if (current || disposed) return;
      const release = slot.acquire();
      if (!release) return;
      const s = make('outgoing', member.id, { name: file.name, size: file.size }, member.display_name);
      s.release = release;
      current = s;
      s.localFile = file;
      publish(s, 'waiting');
      try {
        const result = await p2pCommand(socket, 'request', { targetUserId: Number(member.id), type: 'file', file: s.file });
        s.id = result.sessionId;
        if (!live(s)) {
          if (socket.connected) void command('end', s, { reason: 'cancelled' }).catch(() => {});
          return;
        }
        arm(s, 65000, 'Истекло время ожидания принятия');
        for (const [name, payload] of s.early.splice(0)) event(name, payload);
      } catch (error) { fail(s, error); }
    },
    async accept() {
      const s = current;
      if (!s || s.stage !== 'incoming') return;
      publish(s, 'choosing');
      try {
        const storage = await createReceiveStorage(s.file.name);
        if (!live(s)) { await abortStorage(storage); return; }
        s.storage = storage;
        s.acceptSent = true;
        publish(s, 'connecting');
        await command('accept', s);
        begin(s);
      } catch (error) {
        if (error.name === 'AbortError' && !s.acceptSent) finish(s, 'cancelled', 'Выбор места сохранения отменён', 'cancelled');
        else fail(s, error);
      }
    },
    markDownloaded(id) {
      const item = downloads.get(id);
      if (item) { item.started = true; publishDownloads(); }
    },
    async removeDownload(id) {
      const item = downloads.get(id);
      if (!item || item.removing) return;
      item.removing = true;
      publishDownloads();
      try {
        await item.storage.discard();
        downloads.delete(id);
      } finally {
        item.removing = false;
        publishDownloads();
      }
    },
    cancel() { if (current) finish(current, 'cancelled', 'Передача отменена', 'cancelled'); },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (current) {
        const s = current;
        const reject = s.direction === 'incoming' && !s.acceptSent;
        cleanup(s);
        if (s.id && socket.connected) void command(reject ? 'reject' : 'end', s, reject ? {} : { reason: 'cancelled' }).catch(() => {});
      }
      for (const [name, handler] of Object.entries(handlers)) socket.off('p2p:' + name, handler);
      socket.off('disconnect', disconnect);
      for (const item of downloads.values()) {
        // A browser download has no reliable completion event. Do not revoke
        // its URL or remove its source on logout/unmount.
        if (!item.started) void discard(item.storage);
      }
      downloads.clear();
    },
  };
}
