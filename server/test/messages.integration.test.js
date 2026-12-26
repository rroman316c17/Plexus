'use strict';

const assert = require('node:assert/strict');
const { before, beforeEach, after, test } = require('node:test');
const { Pool } = require('pg');
const supertest = require('supertest');

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) throw new Error('TEST_DATABASE_URL is required');
let testUrl;
try {
  testUrl = new URL(connectionString);
} catch {
  throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL URL');
}
if (!['postgres:', 'postgresql:'].includes(testUrl.protocol)
    || testUrl.pathname !== '/plexus_test'
    || !testUrl.hostname || !testUrl.username || !testUrl.port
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

async function assertSafeTestDatabase() {
  const { rows } = await pool.query('SELECT current_database() AS name');
  if (rows[0]?.name !== 'plexus_test') throw new Error('Refusing to modify a database other than plexus_test');
}

before(async () => {
  await assertSafeTestDatabase();
  const { rows } = await pool.query("SELECT to_regclass('public.messages') AS messages");
  if (!rows[0].messages) throw new Error('Apply database/002_messages.sql to plexus_test before running tests');
});

beforeEach(async () => {
  await assertSafeTestDatabase();
  await pool.query('TRUNCATE messages, channels, community_members, communities, users RESTART IDENTITY CASCADE');
});

after(async () => { await pool.end(); });

function authorized(method, path, user) {
  return api[method](path).set('Authorization', `Bearer ${user.token}`);
}

async function register(username) {
  const response = await api.post('/api/register').send({ username, password: 'password123', displayName: username });
  assert.equal(response.status, 201);
  return { ...response.body.user, token: response.body.token };
}

async function community(owner, name = 'Сообщество') {
  const response = await authorized('post', '/api/communities', owner).send({ name });
  assert.equal(response.status, 201);
  return response.body.community.id;
}

async function channel(owner, communityId, name = 'Общий') {
  const response = await authorized('post', `/api/communities/${communityId}/channels`, owner).send({ name });
  assert.equal(response.status, 201);
  return response.body.channel.id;
}

async function setup() {
  const owner = await register('owner_user');
  const member = await register('member_user');
  const outsider = await register('outside_user');
  const communityId = await community(owner);
  const channelId = await channel(owner, communityId);
  const invite = await authorized('post', `/api/communities/${communityId}/invite`, owner);
  assert.equal(invite.status, 200);
  const joined = await authorized('post', '/api/communities/join', member).send({ code: invite.body.code });
  assert.equal(joined.status, 201);
  const path = `/api/communities/${communityId}/channels/${channelId}/messages`;
  return { owner, member, outsider, communityId, channelId, path };
}

async function send(path, author, text = 'Привет!') {
  const response = await authorized('post', path, author).send({ text });
  assert.equal(response.status, 201);
  return response.body.message;
}

async function promote({ owner, member, communityId }) {
  const response = await authorized('patch', `/api/communities/${communityId}/members/${member.id}`, owner)
    .send({ role: 'moderator' });
  assert.equal(response.status, 200);
}

test('участник отправляет сообщение, история возвращает автора и данные из БД', async () => {
  const { member, owner, channelId, path } = await setup();
  const message = await send(path, member, ' Привет, Plexus! ');
  assert.equal(message.channelId, channelId);
  assert.deepEqual(message.author, { id: member.id, username: member.username, displayName: member.displayName });
  assert.equal(message.text, ' Привет, Plexus! ');
  assert.ok(Number.isFinite(Date.parse(message.createdAt)));
  assert.equal(message.editedAt, null);
  const history = await authorized('get', path, owner);
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.messages, [message]);
  assert.equal(history.body.nextBeforeId, null);
  const { rows } = await pool.query('SELECT text, author_user_id FROM messages WHERE id = $1', [message.id]);
  assert.deepEqual(rows[0], { text: message.text, author_user_id: member.id });
});

test('отклоняются пустой, пробельный, слишком длинный и нестроковый текст', async () => {
  const { member, path } = await setup();
  for (const text of ['', ' \n\t ', 'x'.repeat(4001), 123, null, '\0']) {
    assert.equal((await authorized('post', path, member).send({ text })).status, 400);
  }
  const { rows } = await pool.query('SELECT count(*)::integer AS count FROM messages');
  assert.equal(rows[0].count, 0);
  assert.equal((await send(path, member, '🙂'.repeat(4000))).text, '🙂'.repeat(4000));
});

test('автор редактирует своё сообщение, заполняется editedAt', async () => {
  const { owner, member, path } = await setup();
  const message = await send(path, member);
  for (const text of ['', ' \t ', 'x'.repeat(4001)]) {
    assert.equal((await authorized('patch', `${path}/${message.id}`, member).send({ text })).status, 400);
  }
  const edited = await authorized('patch', `${path}/${message.id}`, member).send({ text: 'Исправлено' });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.message.id, message.id);
  assert.equal(edited.body.message.createdAt, message.createdAt);
  assert.equal(edited.body.message.text, 'Исправлено');
  assert.ok(Number.isFinite(Date.parse(edited.body.message.editedAt)));
  const history = await authorized('get', path, owner);
  assert.deepEqual(history.body.messages, [edited.body.message]);
});

test('участник, moderator и admin не редактируют чужие сообщения', async () => {
  const fixture = await setup();
  const { owner, member, path } = fixture;
  const message = await send(path, owner);
  assert.equal((await authorized('patch', `${path}/${message.id}`, member).send({ text: 'Нет' })).status, 403);
  await promote(fixture);
  assert.equal((await authorized('patch', `${path}/${message.id}`, member).send({ text: 'Нет' })).status, 403);
  const other = await send(path, member);
  assert.equal((await authorized('patch', `${path}/${other.id}`, owner).send({ text: 'Нет' })).status, 403);
  const { rows } = await pool.query('SELECT text, edited_at FROM messages ORDER BY id');
  assert.deepEqual(rows, [{ text: 'Привет!', edited_at: null }, { text: 'Привет!', edited_at: null }]);
});

test('автор удаляет своё сообщение', async () => {
  const { owner, member, path } = await setup();
  const message = await send(path, member);
  assert.equal((await authorized('delete', `${path}/${message.id}`, member)).status, 200);
  const history = await authorized('get', path, owner);
  assert.deepEqual(history.body.messages, []);
  assert.equal((await authorized('delete', `${path}/${message.id}`, member)).status, 404);
});

test('moderator и admin удаляют чужие сообщения, обычный участник не может', async () => {
  const fixture = await setup();
  const { owner, member, path } = fixture;
  const message = await send(path, owner);
  assert.equal((await authorized('delete', `${path}/${message.id}`, member)).status, 403);
  await promote(fixture);
  assert.equal((await authorized('delete', `${path}/${message.id}`, member)).status, 200);
  const other = await send(path, member);
  assert.equal((await authorized('delete', `${path}/${other.id}`, owner)).status, 200);
  const { rows } = await pool.query('SELECT count(*)::integer AS count FROM messages');
  assert.equal(rows[0].count, 0);
});

test('посторонний и бывший участник не могут читать или изменять сообщения', async () => {
  const { owner, member, outsider, communityId, path } = await setup();
  const message = await send(path, owner);
  assert.equal((await authorized('post', `/api/communities/${communityId}/leave`, member)).status, 200);
  for (const user of [outsider, member]) {
    assert.equal((await authorized('get', path, user)).status, 403);
    assert.equal((await authorized('post', path, user).send({ text: 'Нет доступа' })).status, 403);
    assert.equal((await authorized('patch', `${path}/${message.id}`, user).send({ text: 'Нет доступа' })).status, 403);
    assert.equal((await authorized('delete', `${path}/${message.id}`, user)).status, 403);
  }
  assert.equal((await api.get(path)).status, 401);
});

test('история ограничена 100 сообщениями и листается через beforeId без пересечений', async () => {
  const { owner, channelId, path } = await setup();
  await pool.query(
    `INSERT INTO messages (channel_id, author_user_id, text)
     SELECT $1, $2, 'Сообщение ' || n FROM generate_series(1, 105) AS n`,
    [channelId, owner.id]
  );
  const first = await authorized('get', `${path}?limit=1000`, owner);
  assert.equal(first.status, 200);
  assert.equal(first.body.messages.length, 100);
  const firstIds = first.body.messages.map(message => message.id);
  assert.deepEqual(firstIds, Array.from({ length: 100 }, (_, i) => 105 - i));
  assert.equal(first.body.nextBeforeId, 6);
  const second = await authorized('get', `${path}?beforeId=${first.body.nextBeforeId}`, owner);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.messages.map(message => message.id), [5, 4, 3, 2, 1]);
  assert.equal(second.body.nextBeforeId, null);
  const limited = await authorized('get', `${path}?limit=2`, owner);
  assert.equal(limited.body.messages.length, 2);
  assert.equal((await authorized('get', `${path}?beforeId=abc`, owner)).status, 400);
  assert.equal((await authorized('get', `${path}?limit=0`, owner)).status, 400);
});

test('нельзя получить или изменить сообщение через чужой канал либо неверное сообщество', async () => {
  const { owner, communityId, channelId, path } = await setup();
  const message = await send(path, owner);
  const sibling = await channel(owner, communityId, 'Другой канал');
  const siblingPath = `/api/communities/${communityId}/channels/${sibling}/messages`;
  const history = await authorized('get', siblingPath, owner);
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.messages, []);
  assert.equal((await authorized('patch', `${siblingPath}/${message.id}`, owner).send({ text: 'Нет' })).status, 404);
  assert.equal((await authorized('delete', `${siblingPath}/${message.id}`, owner)).status, 404);
  const otherCommunity = await community(owner, 'Другое сообщество');
  const wrongPath = `/api/communities/${otherCommunity}/channels/${channelId}/messages`;
  assert.equal((await authorized('get', wrongPath, owner)).status, 404);
  assert.equal((await authorized('post', wrongPath, owner).send({ text: 'Нет' })).status, 404);
  assert.equal((await authorized('patch', `${wrongPath}/${message.id}`, owner).send({ text: 'Нет' })).status, 404);
  assert.equal((await authorized('delete', `${wrongPath}/${message.id}`, owner)).status, 404);
  assert.equal((await authorized('get', path, owner)).body.messages[0].text, message.text);
});

test('удаление канала каскадно удаляет его сообщения', async () => {
  const { owner, member, communityId, channelId, path } = await setup();
  await send(path, member);
  const otherChannel = await channel(owner, communityId, 'Оставшийся');
  const otherMessage = await send(`/api/communities/${communityId}/channels/${otherChannel}/messages`, member);
  assert.equal((await authorized('delete', `/api/communities/${communityId}/channels/${channelId}`, owner)).status, 200);
  const { rows } = await pool.query('SELECT id FROM messages ORDER BY id');
  assert.deepEqual(rows, [{ id: otherMessage.id }]);
});

test('HTTP публикует события только после успешного изменения БД', async () => {
  const { owner, member, communityId, channelId, path } = await setup();
  const events = [];
  const namespace = {
    async publishMessage(event, payload) {
      const messageId = payload.message?.id ?? payload.messageId;
      const { rows } = await pool.query('SELECT text FROM messages WHERE id = $1', [messageId]);
      events.push({ event, payload: JSON.parse(JSON.stringify(payload)), storedText: rows[0]?.text ?? null });
    },
  };
  // This records the HTTP-to-Socket.IO publication boundary without opening
  // a Socket.IO server or substituting a database mock.
  app.set('io', { of: () => namespace });
  try {
    const message = await send(path, member);
    assert.equal((await authorized('patch', `${path}/${message.id}`, owner).send({ text: 'Запрещено' })).status, 403);
    const edited = await authorized('patch', `${path}/${message.id}`, member).send({ text: 'Обновлено' });
    assert.equal(edited.status, 200);
    assert.equal((await authorized('delete', `${path}/${message.id}`, member)).status, 200);
    assert.equal((await authorized('delete', `${path}/${message.id}`, member)).status, 404);
    assert.deepEqual(events, [
      { event: 'message:created', payload: { communityId, channelId, message }, storedText: message.text },
      { event: 'message:updated', payload: { communityId, channelId, message: edited.body.message }, storedText: 'Обновлено' },
      { event: 'message:deleted', payload: { communityId, channelId, messageId: message.id }, storedText: null },
    ]);
  } finally {
    app.set('io', undefined);
  }
});
