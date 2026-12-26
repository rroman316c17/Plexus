'use strict';

const assert = require('node:assert/strict');
const { before, beforeEach, after, test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Pool } = require('pg');
const supertest = require('supertest');

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) throw new Error('TEST_DATABASE_URL is required');
let testUrl;
try { testUrl = new URL(connectionString); }
catch { throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL URL'); }
if (!['postgres:', 'postgresql:'].includes(testUrl.protocol)
    || testUrl.pathname !== '/plexus_test' || !testUrl.hostname || !testUrl.username || !testUrl.port
    || testUrl.search || testUrl.hash) {
  throw new Error('TEST_DATABASE_URL must explicitly target plexus_test without connection overrides');
}

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'plexus-integration-test-secret';
process.env.BCRYPT_SALT_ROUNDS = '4';

const { createApp } = require('../index');
const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
const app = createApp(pool);
const api = supertest(app);
const MAX_BYTES = 25000000;
let tempRoot;
let testRoot;

async function assertSafeTestDatabase() {
  const { rows } = await pool.query('SELECT current_database() AS name');
  if (rows[0]?.name !== 'plexus_test') throw new Error('Refusing to modify a database other than plexus_test');
}

before(async () => {
  await assertSafeTestDatabase();
  const { rows } = await pool.query("SELECT to_regclass('public.attachments') AS attachments, to_regclass('public.file_delete_queue') AS queue");
  if (!rows[0].attachments || !rows[0].queue) throw new Error('Apply database/003_attachments.sql to plexus_test before running tests');
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'plexus-attachments-test-'));
});

beforeEach(async () => {
  await assertSafeTestDatabase();
  testRoot = await fs.mkdtemp(path.join(tempRoot, 'case-'));
  process.env.FILE_ROOT = testRoot;
  await pool.query('TRUNCATE file_delete_queue, attachments, messages, channels, community_members, communities, users RESTART IDENTITY CASCADE');
});

after(async () => {
  try { await pool.end(); }
  finally { if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true }); }
});

function authorized(method, url, user) {
  return api[method](url).set('Authorization', `Bearer ${user.token}`);
}

async function register(username) {
  const response = await api.post('/api/register').send({ username, password: 'password123', displayName: username });
  assert.equal(response.status, 201);
  return { ...response.body.user, token: response.body.token };
}

async function setup() {
  const owner = await register('owner_user');
  const created = await authorized('post', '/api/communities', owner).send({ name: 'Сообщество' });
  assert.equal(created.status, 201);
  const communityId = created.body.community.id;
  const channel = await authorized('post', `/api/communities/${communityId}/channels`, owner).send({ name: 'Общий' });
  assert.equal(channel.status, 201);
  const channelId = channel.body.channel.id;
  return { owner, communityId, channelId, url: `/api/communities/${communityId}/channels/${channelId}/messages` };
}

function upload(fixture, data, filename = 'test.bin') {
  return authorized('post', fixture.url, fixture.owner).attach('file', data, filename);
}

async function sendFile(fixture, data = Buffer.from('Plexus'), filename = 'test.bin') {
  const response = await upload(fixture, data, filename);
  assert.equal(response.status, 201);
  return response.body.message;
}

function download(id, user) {
  return authorized('get', `/api/attachments/${id}/download`, user).buffer(true).parse((response, done) => {
    const chunks = [];
    response.on('data', chunk => chunks.push(chunk));
    response.on('end', () => done(null, Buffer.concat(chunks)));
    response.on('error', done);
  });
}

async function assertEmpty() {
  const { rows } = await pool.query(`SELECT (SELECT count(*)::integer FROM messages) AS messages,
    (SELECT count(*)::integer FROM attachments) AS attachments`);
  assert.deepEqual(rows[0], { messages: 0, attachments: 0 });
  assert.deepEqual(await fs.readdir(testRoot), []);
}

async function storageKey(id) {
  const { rows } = await pool.query('SELECT storage_key FROM attachments WHERE id = $1', [id]);
  return rows[0].storage_key;
}

test('текст и вложение сохраняются, история и событие содержат публичные метаданные', async () => {
  const fixture = await setup();
  const events = [];
  app.set('io', { of: () => ({ publishMessage: (event, payload) => events.push({ event, payload: JSON.parse(JSON.stringify(payload)) }) }) });
  try {
    const data = Buffer.from('test data');
    const response = await authorized('post', fixture.url, fixture.owner).field('text', 'Текст').attach('file', data, 'файл.txt');
    assert.equal(response.status, 201);
    const message = response.body.message;
    assert.equal(message.text, 'Текст');
    assert.deepEqual(message.attachment, { id: message.attachment.id, originalName: 'файл.txt', sizeBytes: data.length });
    const history = await authorized('get', fixture.url, fixture.owner);
    assert.equal(history.status, 200);
    assert.deepEqual(history.body.messages, [message]);
    assert.deepEqual(events, [{ event: 'message:created', payload: { communityId: fixture.communityId, channelId: fixture.channelId, message } }]);
    const key = await storageKey(message.attachment.id);
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.deepEqual(await fs.readFile(path.join(testRoot, key)), data);
    assert.deepEqual(await fs.readdir(testRoot), [key]);
  } finally { app.set('io', undefined); }
});

test('допускается только файл, обычный JSON сохраняет attachment: null', async () => {
  const fixture = await setup();
  const message = await sendFile(fixture);
  assert.equal(message.text, '');
  assert.ok(message.attachment.id);
  const whitespace = await authorized('post', fixture.url, fixture.owner).field('text', '  \n ').attach('file', Buffer.from('x'), 'x.txt');
  assert.equal(whitespace.status, 201);
  assert.equal(whitespace.body.message.text, '');
  const jsonResponse = await authorized('post', fixture.url, fixture.owner).send({ text: 'Обычное сообщение' });
  assert.equal(jsonResponse.status, 201);
  assert.equal(jsonResponse.body.message.attachment, null);
  assert.equal((await authorized('post', fixture.url, fixture.owner).field('text', '   ')).status, 400);
});

test('при скачивании содержимое совпадает, файл выдаётся как attachment', async () => {
  const fixture = await setup();
  const bytes = Buffer.from([0, 255, 1, 42, 0]);
  const message = await sendFile(fixture, bytes, 'download.bin');
  const response = await download(message.attachment.id, fixture.owner);
  assert.equal(response.status, 200);
  assert.match(response.headers['content-disposition'], /^attachment;.*download\.bin/i);
  assert.match(response.headers['content-type'], /^application\/octet-stream/);
  assert.deepEqual(response.body, bytes);
});

test('размер 25 000 000 допускается, превышение на один байт возвращает 413', async () => {
  const fixture = await setup();
  const message = await sendFile(fixture, Buffer.alloc(MAX_BYTES, 7));
  assert.equal(message.attachment.sizeBytes, MAX_BYTES);
  const key = await storageKey(message.attachment.id);
  assert.equal((await fs.stat(path.join(testRoot, key))).size, MAX_BYTES);
  const oversized = await upload(fixture, Buffer.alloc(MAX_BYTES + 1));
  assert.equal(oversized.status, 413);
  const { rows } = await pool.query('SELECT count(*)::integer AS count FROM messages');
  assert.equal(rows[0].count, 1);
  assert.deepEqual(await fs.readdir(testRoot), [key]);
});

test('два файла отклоняются без записей БД и остаточных файлов', async () => {
  const fixture = await setup();
  const response = await upload(fixture, Buffer.from('first')).attach('file', Buffer.from('second'), 'second.txt');
  assert.equal(response.status, 400);
  await assertEmpty();
});

test('посторонний, заблокированный и неавторизованный пользователь не скачивают файл', async () => {
  const fixture = await setup();
  const outsider = await register('outside_user');
  const message = await sendFile(fixture);
  const url = `/api/attachments/${message.attachment.id}/download`;
  assert.equal((await authorized('get', url, outsider)).status, 403);
  assert.equal((await api.get(url)).status, 401);
  await pool.query('UPDATE users SET is_blocked = TRUE WHERE id = $1', [fixture.owner.id]);
  assert.equal((await authorized('get', url, fixture.owner)).status, 403);
});

test('после удаления сообщения скачивание сразу недоступно, ключ попадает в очередь', async () => {
  const fixture = await setup();
  const message = await sendFile(fixture);
  const key = await storageKey(message.attachment.id);
  assert.equal((await authorized('delete', `${fixture.url}/${message.id}`, fixture.owner)).status, 200);
  assert.equal((await authorized('get', `/api/attachments/${message.attachment.id}/download`, fixture.owner)).status, 404);
  const { rows } = await pool.query('SELECT storage_key FROM file_delete_queue');
  assert.deepEqual(rows, [{ storage_key: key }]);
  assert.equal((await fs.stat(path.join(testRoot, key))).isFile(), true);
});

test('каскадное удаление канала и сообщества регистрирует файлы в очереди', async () => {
  const fixture = await setup();
  const first = await sendFile(fixture);
  const firstKey = await storageKey(first.attachment.id);
  const secondChannel = await authorized('post', `/api/communities/${fixture.communityId}/channels`, fixture.owner).send({ name: 'Второй' });
  assert.equal(secondChannel.status, 201);
  const secondFixture = { ...fixture, url: `/api/communities/${fixture.communityId}/channels/${secondChannel.body.channel.id}/messages` };
  const second = await sendFile(secondFixture);
  const secondKey = await storageKey(second.attachment.id);
  assert.equal((await authorized('delete', `/api/communities/${fixture.communityId}/channels/${fixture.channelId}`, fixture.owner)).status, 200);
  assert.equal((await authorized('delete', `/api/communities/${fixture.communityId}`, fixture.owner)).status, 200);
  const { rows } = await pool.query('SELECT storage_key FROM file_delete_queue');
  assert.deepEqual(rows.map(row => row.storage_key).sort(), [firstKey, secondKey].sort());
});

test('невалидный текст с файлом и неверное поле файла не оставляют записей или файлов', async () => {
  const fixture = await setup();
  const invalid = await authorized('post', fixture.url, fixture.owner).field('text', 'x'.repeat(4001)).attach('file', Buffer.from('data'), 'x.txt');
  assert.equal(invalid.status, 400);
  await assertEmpty();
  const wrongField = await authorized('post', fixture.url, fixture.owner).attach('wrong', Buffer.from('data'), 'x.txt');
  assert.equal(wrongField.status, 400);
  await assertEmpty();
});

test('ошибка фиксации транзакции откатывает сообщение и удаляет уже подготовленный файл', async () => {
  const fixture = await setup();
  // Inject a failure before COMMIT on a real transaction in plexus_test.
  // All other queries use the real PostgreSQL connection.
  app.set('db', {
    query: pool.query.bind(pool),
    async connect() {
      const client = await pool.connect();
      return {
        query(sql, parameters) {
          if (sql === 'COMMIT') throw new Error('Injected commit failure');
          return client.query(sql, parameters);
        },
        release: () => client.release(),
      };
    },
  });
  try {
    const response = await upload(fixture, Buffer.from('transaction failure'));
    assert.equal(response.status, 500);
    await assertEmpty();
  } finally { app.set('db', pool); }
});

test('редактирование текста не заменяет вложение и позволяет оставить только файл', async () => {
  const fixture = await setup();
  const message = await sendFile(fixture);
  const edited = await authorized('patch', `${fixture.url}/${message.id}`, fixture.owner).send({ text: 'Подпись' });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.body.message.attachment, message.attachment);
  const cleared = await authorized('patch', `${fixture.url}/${message.id}`, fixture.owner).send({ text: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.message.text, '');
  assert.deepEqual(cleared.body.message.attachment, message.attachment);
});

test('очистка очереди удаляет только удалённые вложения и безопасна при повторном запуске', async () => {
  const { processFileDeleteQueue } = require('../lib/fileDeleteQueue');
  const fixture = await setup();
  const removed = await sendFile(fixture);
  const active = await sendFile(fixture);
  const removedKey = await storageKey(removed.attachment.id);
  const activeKey = await storageKey(active.attachment.id);
  assert.equal((await authorized('delete', `${fixture.url}/${removed.id}`, fixture.owner)).status, 200);
  // Even an inconsistent queue must never allow removal of a live attachment.
  await pool.query('INSERT INTO file_delete_queue (storage_key) VALUES ($1)', [activeKey]);
  const result = await processFileDeleteQueue(pool, { root: testRoot });
  assert.deepEqual(result, { deleted: 1, missing: 0, active: 1, skipped: 0, failed: 0 });
  assert.deepEqual(await fs.readdir(testRoot), [activeKey]);
  await assert.rejects(fs.stat(path.join(testRoot, removedKey)), { code: 'ENOENT' });
  assert.equal((await download(active.attachment.id, fixture.owner)).status, 200);
  assert.deepEqual((await pool.query('SELECT storage_key FROM file_delete_queue')).rows, [{ storage_key: activeKey }]);
  assert.deepEqual(await processFileDeleteQueue(pool, { root: testRoot }), { deleted: 0, missing: 0, active: 1, skipped: 0, failed: 0 });
});
