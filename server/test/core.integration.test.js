'use strict';

const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');
const { Pool } = require('pg');
const supertest = require('supertest');

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error('TEST_DATABASE_URL is required; integration tests never use DATABASE_URL or server/.env');
}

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
  const databaseName = rows[0]?.name;
  if (databaseName !== 'plexus_test' || !databaseName.endsWith('_test')) {
    throw new Error(`Refusing to modify database ${JSON.stringify(databaseName)}: expected plexus_test`);
  }
  return databaseName;
}

async function resetDatabase() {
  await assertSafeTestDatabase();
  await pool.query('TRUNCATE channels, community_members, communities, users RESTART IDENTITY CASCADE');
}

async function register(username, password = 'password123', displayName = username) {
  return api.post('/api/register').send({ username, password, displayName });
}

function authorized(method, path, token) {
  return api[method](path).set('Authorization', `Bearer ${token}`);
}

async function createCommunity(token, name = 'Тестовое сообщество') {
  return authorized('post', '/api/communities', token).send({ name });
}

before(async () => {
  await assertSafeTestDatabase();
});

beforeEach(async () => {
  await resetDatabase();
});

after(async () => {
  await pool.end();
});

test('регистрация сохраняет нормализованного пользователя и не раскрывает password_hash', async () => {
  const response = await register('Mixed_User', 'password123', 'Роман');

  assert.equal(response.status, 201);
  assert.equal(typeof response.body.token, 'string');
  assert.equal(response.body.user.username, 'mixed_user');
  assert.equal(response.body.user.displayName, 'Роман');
  assert.equal(Object.hasOwn(response.body.user, 'password_hash'), false);

  const { rows } = await pool.query(
    'SELECT username, password_hash, display_name FROM users WHERE id = $1',
    [response.body.user.id]
  );
  assert.equal(rows[0].username, 'mixed_user');
  assert.equal(rows[0].display_name, 'Роман');
  assert.match(rows[0].password_hash, /^\$2[aby]\$/);
});

test('регистрация отклоняет некорректное имя, короткий пароль и пустое отображаемое имя', async () => {
  const badUsername = await register('не подходит', 'password123', 'Имя');
  const shortPassword = await register('valid_user', 'short', 'Имя');
  const emptyDisplayName = await register('valid_user', 'password123', '   ');

  assert.equal(badUsername.status, 400);
  assert.equal(shortPassword.status, 400);
  assert.equal(emptyDisplayName.status, 400);
  const { rows } = await pool.query('SELECT count(*)::integer AS count FROM users');
  assert.equal(rows[0].count, 0);
});

test('повторная регистрация имени без учёта регистра возвращает 409', async () => {
  const first = await register('Case_User');
  const duplicate = await register('CASE_USER', 'password123', 'Другой пользователь');

  assert.equal(first.status, 201);
  assert.equal(duplicate.status, 409);
  const { rows } = await pool.query('SELECT count(*)::integer AS count FROM users');
  assert.equal(rows[0].count, 1);
});

test('вход принимает правильный пароль и отклоняет неправильный', async () => {
  await register('login_user', 'correct-password', 'Пользователь');

  const accepted = await api.post('/api/login').send({ username: 'LOGIN_USER', password: 'correct-password' });
  const rejected = await api.post('/api/login').send({ username: 'login_user', password: 'wrong-password' });

  assert.equal(accepted.status, 200);
  assert.equal(typeof accepted.body.token, 'string');
  assert.equal(rejected.status, 401);
});

test('заблокированная учётная запись не входит и не использует ранее выданный JWT', async () => {
  const registered = await register('blocked_user');
  assert.equal(registered.status, 201);

  await pool.query('UPDATE users SET is_blocked = TRUE WHERE id = $1', [registered.body.user.id]);

  const login = await api.post('/api/login').send({ username: 'blocked_user', password: 'password123' });
  const me = await authorized('get', '/api/me', registered.body.token);

  assert.equal(login.status, 403);
  assert.equal(login.body.code, 'ACCOUNT_BLOCKED');
  assert.equal(me.status, 403);
  assert.equal(me.body.code, 'ACCOUNT_BLOCKED');
});

test('создатель сообщества становится владельцем с ролью admin', async () => {
  const registered = await register('owner_user');
  const created = await createCommunity(registered.body.token);

  assert.equal(created.status, 201);
  assert.equal(created.body.community.owner, true);
  assert.equal(created.body.community.role, 'admin');
  assert.equal(created.body.community.owner_user_id, registered.body.user.id);

  const { rows } = await pool.query(
    `SELECT c.owner_user_id, cm.role
       FROM communities c
       JOIN community_members cm
         ON cm.community_id = c.id AND cm.user_id = c.owner_user_id
      WHERE c.id = $1`,
    [created.body.community.id]
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].owner_user_id, registered.body.user.id);
  assert.equal(rows[0].role, 'admin');
});

test('приглашение допускает однократное вступление и перестаёт работать после отзыва', async () => {
  const owner = await register('invite_owner');
  const member = await register('invite_member');
  const third = await register('invite_third');
  const created = await createCommunity(owner.body.token);
  const communityId = created.body.community.id;

  const invitation = await authorized('post', `/api/communities/${communityId}/invite`, owner.body.token);
  assert.equal(invitation.status, 200);
  assert.equal(typeof invitation.body.code, 'string');

  const joined = await authorized('post', '/api/communities/join', member.body.token)
    .send({ code: invitation.body.code });
  const joinedAgain = await authorized('post', '/api/communities/join', member.body.token)
    .send({ code: invitation.body.code });
  assert.equal(joinedAgain.status, 200);

  const membershipCount = await pool.query(
    'SELECT count(*)::integer AS count FROM community_members WHERE community_id = $1 AND user_id = $2',
    [communityId, member.body.user.id]
  );
  assert.equal(membershipCount.rows[0].count, 1);

  const revoked = await authorized('delete', `/api/communities/${communityId}/invite`, owner.body.token);
  assert.equal(revoked.status, 200);

  const rejected = await authorized('post', '/api/communities/join', third.body.token)
    .send({ code: invitation.body.code });
  assert.equal(rejected.status, 404);
  assert.equal(joined.status, 201, 'Первое вступление по действительному приглашению должно возвращать 201');
});

test('владелец не может выйти или быть понижен', async () => {
  const owner = await register('fixed_owner');
  const created = await createCommunity(owner.body.token);
  const communityId = created.body.community.id;
  const ownerId = owner.body.user.id;

  const leave = await authorized('post', `/api/communities/${communityId}/leave`, owner.body.token);
  const toModerator = await authorized(
    'patch', `/api/communities/${communityId}/members/${ownerId}`, owner.body.token
  ).send({ role: 'moderator' });
  const toUser = await authorized(
    'patch', `/api/communities/${communityId}/members/${ownerId}`, owner.body.token
  ).send({ role: 'user' });

  assert.equal(leave.status, 409);
  assert.equal(toModerator.status, 404);
  assert.equal(toUser.status, 404);
  const { rows } = await pool.query(
    'SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2',
    [communityId, ownerId]
  );
  assert.equal(rows[0].role, 'admin');
});

test('обычный участник не управляет каналами, а moderator создаёт, переименовывает и удаляет канал', async () => {
  const owner = await register('channel_owner');
  const member = await register('channel_member');
  const created = await createCommunity(owner.body.token);
  const communityId = created.body.community.id;

  await pool.query(
    `INSERT INTO community_members (community_id, user_id, role) VALUES ($1, $2, 'user')`,
    [communityId, member.body.user.id]
  );

  const forbidden = await authorized(
    'post', `/api/communities/${communityId}/channels`, member.body.token
  ).send({ name: 'Общий' });
  assert.equal(forbidden.status, 403);

  const adminRoleRejected = await authorized(
    'patch', `/api/communities/${communityId}/members/${member.body.user.id}`, owner.body.token
  ).send({ role: 'admin' });
  assert.equal(adminRoleRejected.status, 400);

  const promoted = await authorized(
    'patch', `/api/communities/${communityId}/members/${member.body.user.id}`, owner.body.token
  ).send({ role: 'moderator' });
  assert.equal(promoted.status, 200);
  assert.equal(promoted.body.member.role, 'moderator');

  const channel = await authorized(
    'post', `/api/communities/${communityId}/channels`, member.body.token
  ).send({ name: 'Общий' });
  assert.equal(channel.status, 201);

  const renamed = await authorized(
    'patch', `/api/communities/${communityId}/channels/${channel.body.channel.id}`, member.body.token
  ).send({ name: 'Новости' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.channel.name, 'Новости');

  const removed = await authorized(
    'delete', `/api/communities/${communityId}/channels/${channel.body.channel.id}`, member.body.token
  );
  assert.equal(removed.status, 200);
  const { rows } = await pool.query('SELECT count(*)::integer AS count FROM channels');
  assert.equal(rows[0].count, 0);

  const demoted = await authorized(
    'patch', `/api/communities/${communityId}/members/${member.body.user.id}`, owner.body.token
  ).send({ role: 'user' });
  assert.equal(demoted.status, 200);
  assert.equal(demoted.body.member.role, 'user');
  const forbiddenAgain = await authorized(
    'post', `/api/communities/${communityId}/channels`, member.body.token
  ).send({ name: 'Запрещённый канал' });
  assert.equal(forbiddenAgain.status, 403);
});

test('обычный пользователь получает 403 для списка пользователей системного администратора', async () => {
  const user = await register('regular_user');
  const response = await authorized('get', '/api/admin/users', user.body.token);

  assert.equal(response.status, 403);
});

test('системный администратор управляет пользователями и сообществами', async () => {
  const admin = await register('system_admin');
  const target = await register('admin_target');
  const created = await createCommunity(target.body.token, 'Удаляемое сообщество');
  await pool.query('UPDATE users SET is_system_admin = TRUE WHERE id = $1', [admin.body.user.id]);

  const users = await authorized('get', '/api/admin/users', admin.body.token);
  assert.equal(users.status, 200);
  assert.equal(users.body.users.length, 2);

  const blocked = await authorized(
    'patch', `/api/admin/users/${target.body.user.id}/block`, admin.body.token
  ).send({ blocked: true });
  assert.equal(blocked.status, 200);
  assert.equal(blocked.body.user.is_blocked, true);

  const unblocked = await authorized(
    'patch', `/api/admin/users/${target.body.user.id}/block`, admin.body.token
  ).send({ blocked: false });
  assert.equal(unblocked.status, 200);
  assert.equal(unblocked.body.user.is_blocked, false);

  const communities = await authorized('get', '/api/admin/communities', admin.body.token);
  assert.equal(communities.status, 200);
  assert.equal(communities.body.communities.length, 1);
  assert.equal(communities.body.communities[0].id, created.body.community.id);

  const removed = await authorized(
    'delete', `/api/admin/communities/${created.body.community.id}`, admin.body.token
  );
  assert.equal(removed.status, 200);
  const { rows } = await pool.query('SELECT count(*)::integer AS count FROM communities');
  assert.equal(rows[0].count, 0);
});
