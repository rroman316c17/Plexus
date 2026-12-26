import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BLOCK_BYTES, sendFile, receiveFile } from '../src/lib/p2pFileTransfer.js';
import { createReceiveStorage, safeFileName } from '../src/lib/p2pFileStorage.js';

class Channel extends EventTarget {
  readyState = 'open';
  bufferedAmount = 0;
  sent = [];
  send(data) {
    this.sent.push(data);
    setTimeout(() => {
      if (this.other.readyState === 'open') this.other.dispatchEvent(new MessageEvent('message', { data }));
    }, 0);
  }
}
function pair() {
  const a = new Channel(), b = new Channel();
  a.other = b; b.other = a;
  return [a, b];
}
function disk() {
  return {
    blocks: [], closed: false, aborted: false,
    async write(block) { this.blocks.push(block.slice()); },
    async close() { this.closed = true; },
    async abort() { this.aborted = true; },
  };
}
const digest = data => createHash('sha256').update(data).digest('hex');

for (const size of [0, BLOCK_BYTES * 2 + 7]) {
  test('передача, ACK после записи, SHA-256: ' + size, async () => {
    const [sender, receiver] = pair();
    const writable = disk();
    const data = Uint8Array.from({ length: size }, (_, i) => i % 251);
    let prepared = false;
    const file = {
      size,
      slice(start, end) {
        assert.equal(writable.blocks.reduce((sum, block) => sum + block.length, 0), start);
        return new Blob([data.slice(start, end)]);
      },
    };
    const originalSend = receiver.send.bind(receiver);
    receiver.send = frame => {
      if (JSON.parse(frame).type === 'verified') {
        assert.equal(writable.closed, true);
        assert.equal(prepared, true);
      }
      originalSend(frame);
    };
    const [received, sent] = await Promise.all([
      receiveFile({ channel: receiver, writable, expectedSize: size,
        onStored: async () => { assert.equal(writable.closed, true); prepared = true; } }),
      sendFile({ channel: sender, file }),
    ]);
    assert.equal(sent.sha256, digest(data));
    assert.deepEqual(received, sent);
    assert.equal(writable.closed, true);
    assert.equal(writable.aborted, false);
    assert.deepEqual(writable.blocks.flatMap(block => [...block]), [...data]);
    assert.ok(sender.sent.filter(block => block instanceof ArrayBuffer).every(block => block.byteLength <= BLOCK_BYTES));
  });
}

for (const [title, size, frame, pattern] of [
  ['неверный хеш', 0, JSON.stringify({ type: 'finish', size: 0, sha256: '0'.repeat(64) }), /SHA-256/],
  ['неверный размер', 1, JSON.stringify({ type: 'finish', size: 0, sha256: digest('') }), /Размер/],
  ['некорректный JSON', 0, '{', /Некорректные/],
  ['лишний блок', 0, new Uint8Array([42]).buffer, /Некорректные/],
]) {
  test(title + ': запись отменяется, ACK нет', async () => {
    const [sender, receiver] = pair();
    const writable = disk();
    const promise = receiveFile({ channel: receiver, writable, expectedSize: size });
    sender.send(frame);
    await assert.rejects(promise, pattern);
    assert.equal(writable.aborted, true);
    assert.equal(writable.closed, false);
    assert.equal(receiver.sent.length, 0);
  });
}

test('ошибка записи не подтверждает блок', async () => {
  const [sender, receiver] = pair();
  const writable = disk();
  writable.write = async () => { throw new DOMException('disk full', 'QuotaExceededError'); };
  const promise = receiveFile({ channel: receiver, writable, expectedSize: 1 });
  sender.send(new Uint8Array([42]).buffer);
  await assert.rejects(promise, { name: 'QuotaExceededError' });
  assert.equal(receiver.sent.length, 0);
  assert.equal(writable.aborted, true);
});

test('ошибка close не подтверждает завершение', async () => {
  const [sender, receiver] = pair();
  const writable = disk();
  writable.close = async () => { throw new Error('close failed'); };
  const promise = receiveFile({ channel: receiver, writable, expectedSize: 0 });
  sender.send(JSON.stringify({ type: 'finish', size: 0, sha256: digest('') }));
  await assert.rejects(promise, /close failed/);
  assert.equal(receiver.sent.length, 0);
  assert.equal(writable.aborted, true);
});

test('отмена прерывает незавершённую запись', async () => {
  const [, receiver] = pair();
  const writable = disk();
  const abort = new AbortController();
  const promise = receiveFile({ channel: receiver, writable, expectedSize: 1, signal: abort.signal });
  abort.abort();
  await assert.rejects(promise, { name: 'AbortError' });
  assert.equal(writable.aborted, true);
});

test('отправитель не принимает ложное подтверждение хеша', async () => {
  const [sender, receiver] = pair();
  receiver.addEventListener('message', () => receiver.send(JSON.stringify({ type: 'verified', size: 0, sha256: '0'.repeat(64) })));
  await assert.rejects(sendFile({ channel: sender, file: new Blob([]) }), /Некорректные данные/);
});

function opfsMock() {
  const writable = disk();
  const calls = [];
  const handle = {
    async createWritable() { return writable; },
    async getFile() {
      assert.equal(writable.closed, true);
      return new Blob(writable.blocks);
    },
  };
  const dir = {
    async getFileHandle(key) { calls.push(['create', key]); return handle; },
    async removeEntry(key) { calls.push(['remove', key]); },
  };
  const options = {
    picker: null, uniqueId: () => 'unique',
    storage: { async getDirectory() { return { async getDirectoryHandle() { return dir; } }; } },
    urls: {
      createObjectURL(file) { calls.push(['url', file.size]); return 'blob:mock'; },
      revokeObjectURL(url) { calls.push(['revoke', url]); },
    },
  };
  return { options, writable, calls, handle };
}

test('picker имеет приоритет, имя очищается, OPFS не вызывается', async () => {
  const writable = disk();
  const name = 'a' + String.fromCharCode(1) + '/b\\c';
  assert.equal(safeFileName(name), 'a__b_c');
  const sink = await createReceiveStorage(name, {
    picker: async opts => { assert.equal(opts.suggestedName, 'a__b_c'); return { async createWritable() { return writable; } }; },
    storage: { getDirectory() { assert.fail('OPFS не должен вызываться'); } },
  });
  assert.equal(sink.writable, writable);
  assert.equal(await sink.prepareDownload(0), null);
});

test('OPFS: поток, URL после проверки, удаление только по запросу', async () => {
  const { options, writable, calls } = opfsMock();
  const sink = await createReceiveStorage('../test', options);
  const [sender, receiver] = pair();
  let download;
  await Promise.all([
    receiveFile({ channel: receiver, writable: sink.writable, expectedSize: 3,
      onStored: async bytes => { download = await sink.prepareDownload(bytes); } }),
    sendFile({ channel: sender, file: new Blob(['abc']) }),
  ]);
  assert.equal(writable.closed, true);
  assert.equal(download.url, 'blob:mock');
  assert.equal(download.size, 3);
  assert.deepEqual(calls, [['create', 'transfer-unique'], ['url', 3]]);
  await sink.discard();
  await sink.discard();
  assert.deepEqual(calls.slice(2), [['remove', 'transfer-unique'], ['revoke', 'blob:mock']]);
});

test('OPFS: ошибка создания потока удаляет временный файл, квота сохраняется', async () => {
  const { options, calls, handle } = opfsMock();
  handle.createWritable = async () => { throw new DOMException('full', 'QuotaExceededError'); };
  await assert.rejects(createReceiveStorage('file', options), { name: 'QuotaExceededError' });
  assert.deepEqual(calls, [['create', 'transfer-unique'], ['remove', 'transfer-unique']]);
});

test('отсутствующий API и приватный режим дают понятную ошибку', async () => {
  await assert.rejects(createReceiveStorage('file', { picker: null, storage: {} }), /не поддерживает/);
  await assert.rejects(createReceiveStorage('file', {
    picker: null, storage: { async getDirectory() { throw new DOMException('denied', 'SecurityError'); } },
  }), /приватный режим/);
});

test('отмена во время закрытия потока не отправляет verified и ждёт завершения I/O', async () => {
  const [sender, receiver] = pair();
  const writable = disk();
  const abort = new AbortController();
  let completeClose;
  let startedClose;
  const started = new Promise(resolve => { startedClose = resolve; });
  writable.close = async () => {
    await new Promise(resolve => { completeClose = resolve; startedClose(); });
    writable.closed = true;
  };
  const promise = receiveFile({ channel: receiver, writable, expectedSize: 0, signal: abort.signal });
  sender.send(JSON.stringify({ type: 'finish', size: 0, sha256: digest('') }));
  await started;
  abort.abort();
  completeClose();
  await assert.rejects(promise, { name: 'AbortError' });
  assert.equal(writable.closed, true);
  assert.equal(receiver.sent.length, 0);
});

test('ошибка подготовки файла для скачивания не отправляет verified', async () => {
  const [sender, receiver] = pair();
  const { options, calls, handle } = opfsMock();
  handle.getFile = async () => { throw new Error('OPFS unavailable'); };
  const sink = await createReceiveStorage('file', options);
  const promise = receiveFile({ channel: receiver, writable: sink.writable, expectedSize: 0,
    onStored: bytes => sink.prepareDownload(bytes) });
  sender.send(JSON.stringify({ type: 'finish', size: 0, sha256: digest('') }));
  await assert.rejects(promise, /OPFS unavailable/);
  assert.equal(receiver.sent.length, 0);
  await sink.discard();
  assert.deepEqual(calls, [['create', 'transfer-unique'], ['remove', 'transfer-unique']]);
});
