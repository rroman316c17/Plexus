'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { processFileDeleteQueue } = require('../lib/fileDeleteQueue');

const key = digit => digit.repeat(64);
const empty = { deleted: 0, missing: 0, active: 0, skipped: 0, failed: 0 };

function mockPool(keys, active = [], locked = []) {
  const queue = new Set(keys);
  let failCommit = false;
  let releases = 0;
  const pool = {
    queue,
    get releases() { return releases; },
    failNextCommit() { failCommit = true; },
    async query(sql, [cursor, limit]) {
      assert.match(sql, /ORDER BY storage_key LIMIT/);
      return { rows: [...queue].sort().filter(k => cursor === null || k > cursor).slice(0, limit)
        .map(storage_key => ({ storage_key })) };
    },
    async connect() {
      let stage = 0;
      let pendingDelete;
      return {
        async query(sql, [k] = []) {
          if (sql.startsWith('BEGIN')) { assert.equal(stage, 0); stage = 1; }
          else if (sql.startsWith('LOCK TABLE attachments')) { assert.equal(stage, 1); stage = 2; }
          else if (sql.includes('FOR UPDATE SKIP LOCKED')) {
            assert.equal(stage, 2); stage = 3;
            return { rowCount: Number(queue.has(k) && !locked.includes(k)) };
          } else if (sql.startsWith('SELECT 1 FROM attachments')) {
            assert.equal(stage, 3); stage = 4;
            return { rowCount: Number(active.includes(k)) };
          } else if (sql.startsWith('DELETE FROM file_delete_queue')) {
            assert.equal(stage, 4); stage = 5;
            pendingDelete = k;
          } else if (sql === 'COMMIT') {
            assert.ok(stage >= 3);
            if (failCommit) { failCommit = false; throw new Error('commit failed'); }
            if (pendingDelete) queue.delete(pendingDelete);
            stage = 6;
          } else if (sql === 'ROLLBACK') { pendingDelete = null; stage = 6; }
          else assert.fail('Unexpected SQL: ' + sql);
          return {};
        },
        release() { assert.equal(stage, 6); releases++; },
      };
    },
  };
  return pool;
}

async function temporaryRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plexus-delete-queue-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('удаляет только очередь, сохраняет действующие и незарегистрированные файлы', async t => {
  const root = await temporaryRoot(t);
  const [deleted, missing, active, unqueued, locked] = ['1', '2', '3', '4', '5'].map(key);
  for (const k of [deleted, active, unqueued, locked]) await fs.writeFile(path.join(root, k), k);
  const pool = mockPool([deleted, missing, active, locked], [active], [locked]);
  assert.deepEqual(await processFileDeleteQueue(pool, { root }), { ...empty, deleted: 1, missing: 1, active: 1, skipped: 1 });
  assert.deepEqual([...pool.queue], [active, locked]);
  assert.deepEqual((await fs.readdir(root)).sort(), [active, unqueued, locked]);
  assert.equal(pool.releases, 4);
});

test('ошибка unlink сохраняет очередь и не останавливает обработку следующих файлов', async t => {
  const root = await temporaryRoot(t);
  const [failed, deleted] = ['1', '2'].map(key);
  await fs.mkdir(path.join(root, failed)); // unlink() cannot remove a directory.
  await fs.writeFile(path.join(root, deleted), 'file');
  const pool = mockPool([failed, deleted]);
  const errors = [];
  const result = await processFileDeleteQueue(pool, { root, onError: k => errors.push(k) });
  assert.deepEqual(result, { ...empty, deleted: 1, failed: 1 });
  assert.deepEqual(errors, [failed]);
  assert.deepEqual([...pool.queue], [failed]);
  await fs.rmdir(path.join(root, failed));
  assert.deepEqual(await processFileDeleteQueue(pool, { root }), { ...empty, missing: 1 });
  assert.deepEqual(await processFileDeleteQueue(pool, { root }), empty);
});

test('ошибка COMMIT после unlink допускает безопасный повторный запуск', async t => {
  const root = await temporaryRoot(t);
  const k = key('1');
  await fs.writeFile(path.join(root, k), 'file');
  const pool = mockPool([k]);
  pool.failNextCommit();
  assert.deepEqual(await processFileDeleteQueue(pool, { root }), { ...empty, failed: 1 });
  assert.equal(pool.queue.has(k), true);
  assert.deepEqual(await fs.readdir(root), []);
  assert.deepEqual(await processFileDeleteQueue(pool, { root }), { ...empty, missing: 1 });
  assert.equal(pool.queue.size, 0);
});

test('путь за пределы FILE_ROOT и отсутствующий каталог не очищают очередь', async t => {
  const root = await temporaryRoot(t);
  const pool = mockPool(['../outside']);
  assert.deepEqual(await processFileDeleteQueue(pool, { root }), { ...empty, failed: 1 });
  assert.equal(pool.queue.size, 1);
  const missingRoot = mockPool([key('1')]);
  assert.deepEqual(await processFileDeleteQueue(missingRoot, { root: path.join(root, 'missing') }), { ...empty, failed: 1 });
  assert.equal(missingRoot.queue.size, 1);
});

test('очередь из нескольких страниц обрабатывается полностью, без повторных попыток в одном запуске', async t => {
  const root = await temporaryRoot(t);
  const keys = Array.from({ length: 105 }, (_, i) => i.toString(16).padStart(64, '0'));
  const pool = mockPool(keys, [keys[0]]);
  assert.deepEqual(await processFileDeleteQueue(pool, { root }), { ...empty, missing: 104, active: 1 });
  assert.deepEqual([...pool.queue], [keys[0]]);
  assert.equal(pool.releases, 105);
});
