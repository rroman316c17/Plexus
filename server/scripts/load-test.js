'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Pool } = require('pg');

const CLIENTS = 10;
const MESSAGES = 30;
const SEED = 120;
const THRESHOLD = 2000;
const runId = 'load_' + randomBytes(10).toString('hex');
const names = Array.from({ length: CLIENTS }, (_, i) => runId + '_' + i);
const communityNames = Array.from({ length: 3 }, (_, i) => runId + '_community_' + i);
const reportPath = path.resolve(__dirname, '../test-results', runId + '.json');
const abort = new AbortController();
const interrupt = () => abort.abort(new Error('Испытание прервано'));
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);

function stats(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const round = n => Math.round(n * 100) / 100;
  return {
    count: sorted.length,
    min: round(sorted[0]),
    mean: round(sorted.reduce((sum, n) => sum + n, 0) / sorted.length),
    max: round(sorted.at(-1)),
    median: round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2),
    p95: round(sorted[Math.ceil(sorted.length * 0.95) - 1]),
  };
}

function testUrl() {
  const value = process.env.TEST_DATABASE_URL;
  if (!value) throw new Error('TEST_DATABASE_URL отсутствует');
  let url;
  try { url = new URL(value); } catch { throw new Error('Некорректный TEST_DATABASE_URL'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/plexus_test'
      || !url.hostname || !url.username || !url.port || url.search || url.hash) {
    throw new Error('TEST_DATABASE_URL должен явно указывать только на plexus_test без параметров переопределения');
  }
  return value;
}

async function verifyDatabase(db) {
  const { rows } = await db.query('SELECT current_database() AS name');
  assert.equal(rows[0]?.name, 'plexus_test', 'Отказ: фактическая база не plexus_test');
}

async function cleanup(pool, attemptedUsers, attemptedCommunities) {
  const client = await pool.connect();
  try {
    await verifyDatabase(client);
    await client.query('BEGIN');
    // Exact, preflight-checked random names. No TRUNCATE, no global reset.
    await client.query(
      `DELETE FROM communities WHERE name = ANY($1::text[]) AND owner_user_id IN
        (SELECT id FROM users WHERE username = ANY($2::text[]))`, [attemptedCommunities, attemptedUsers]);
    await client.query('DELETE FROM users WHERE username = ANY($1::text[])', [attemptedUsers]);
    const remaining = await client.query('SELECT 1 FROM users WHERE username = ANY($1::text[])', [attemptedUsers]);
    assert.equal(remaining.rowCount, 0, 'Не все тестовые пользователи удалены');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function main() {
  const started = performance.now();
  const report = {
    runId, startedAt: new Date().toISOString(), status: 'not_run',
    connectedClients: 0, subscribedClients: 0, usersCreated: 0, communitiesCreated: 0, channelsCreated: 0,
    sharedMembers: 0, historySeeded: 0, messagesAttempted: 0, messagesSent: 0,
    expectedDeliveries: CLIENTS * MESSAGES, receivedEvents: 0, uniqueDeliveries: 0,
    missingEvents: null, duplicateEvents: 0, invalidEvents: 0,
    deliveryMs: null, historyMs: null, historySamples: [],
    thresholdMs: THRESHOLD, thresholdPassed: null, deliveryThresholdPassed: null,
    historyThresholdPassed: null, loadDurationMs: null, sendSpanMs: null,
    errors: [], errorCount: 0, cleanup: 'not_needed',
  };
  const records = new Map();
  const samples = [];
  const sockets = [];
  const sending = [];
  const attemptedUsers = [];
  const attemptedCommunities = [];
  let pool, defaultPool, server, io, root, canCleanup = false, loadStart, lastSend, heartbeat, measuring = false;
  const error = (phase, cause) => {
    const message = String(cause?.message || cause);
    report.errors.push({ phase, message });
    console.error(phase + ': ' + message);
  };
  try {
    const connectionString = testUrl();
    pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    pool.on('error', e => error('pool', e));
    await verifyDatabase(pool);
    const existing = await pool.query('SELECT 1 FROM users WHERE username = ANY($1::text[])', [names]);
    assert.equal(existing.rowCount, 0, 'Коллизия имён тестовых пользователей');
    canCleanup = true;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'plexus-load-'));
    // The app factory receives only the verified test pool, never its default
    // pool or start() (which globally resets online state).
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    process.env.BCRYPT_SALT_ROUNDS = '4';
    process.env.DATABASE_URL = connectionString;
    process.env.FILE_ROOT = root;
    process.env.TRUST_PROXY = '0';
    process.env.PRESENCE_TTL_MS = '25000';
    process.env.PRESENCE_WATCHDOG_MS = '10000';
    process.env.PRESENCE_MIN_WRITE_MS = '3000';
    const { createApp } = require('../index');
    defaultPool = require('../db');
    const { createIO } = require('../socket');
    const { io: connect } = require('../../client/node_modules/socket.io-client');
    const app = createApp(pool);
    server = http.createServer(app);
    io = createIO(server, pool);
    app.set('io', io);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    report.status = 'running';

    async function request(method, route, token, body, status = 200) {
      const response = await fetch(base + route, {
        method, headers: { ...(token && { Authorization: 'Bearer ' + token }),
          ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
      });
      const data = await response.json();
      assert.equal(response.status, status, method + ' ' + route + ' HTTP status');
      return data;
    }
    const users = [];
    for (const username of names) {
      attemptedUsers.push(username);
      const data = await request('POST', '/api/register', null,
        { username, displayName: username, password: randomBytes(16).toString('hex') }, 201);
      users.push({ ...data.user, token: data.token });
      report.usersCreated++;
    }
    const owner = users[0];
    let communityId, channelId;
    for (const name of communityNames) {
      attemptedCommunities.push(name);
      const { community } = await request('POST', '/api/communities', owner.token, { name }, 201);
      report.communitiesCreated++;
      for (let i = 0; i < 20; i++) {
        const { channel } = await request('POST', '/api/communities/' + community.id + '/channels',
          owner.token, { name: 'Нагрузочный канал ' + (i + 1) }, 201);
        report.channelsCreated++;
        if (name === communityNames[0] && i === 0) { communityId = community.id; channelId = channel.id; }
      }
    }
    const { code } = await request('POST', '/api/communities/' + communityId + '/invite', owner.token, {});
    for (const user of users.slice(1)) await request('POST', '/api/communities/join', user.token, { code }, 201);
    const { members } = await request('GET', '/api/communities/' + communityId + '/members', owner.token);
    report.sharedMembers = members.length;
    assert.equal(members.length, CLIENTS);
    const endpoint = '/api/communities/' + communityId + '/channels/' + channelId + '/messages';
    const seededIds = [];
    for (let i = 0; i < SEED; i++) {
      const { message } = await request('POST', endpoint, users[i % CLIENTS].token, { text: runId + '_seed_' + i }, 201);
      seededIds.push(message.id);
      report.historySeeded++;
    }

    for (const user of users) {
      const socket = connect(base + '/channel', {
        auth: { token: user.token }, transports: ['websocket'], autoConnect: false,
        reconnection: false, timeout: 5000, forceNew: true,
      });
      sockets.push(socket);
      socket.on('message:created', payload => {
        if (!measuring) return;
        report.receivedEvents++;
        const record = records.get(payload?.message?.text);
        if (!record || payload.communityId !== communityId || payload.channelId !== channelId
            || payload.message.channelId !== channelId || payload.message.author?.id !== record.authorId
            || !Number.isInteger(payload.message.id)) {
          report.invalidEvents++;
          error('socket payload', new Error('Некорректное или неожидаемое событие message:created'));
          return;
        }
        if (record.deliveries.has(user.id)) {
          report.duplicateEvents++;
          error('socket duplicate', new Error('Повтор события для клиента ' + user.id));
          return;
        }
        record.deliveries.set(user.id, { id: payload.message.id, ms: performance.now() - record.started });
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Таймаут подключения Socket.IO')), 6000);
        socket.once('connect', () => { clearTimeout(timer); resolve(); });
        socket.once('connect_error', e => { clearTimeout(timer); reject(e); });
        socket.connect();
      });
      report.connectedClients++;
      socket.on('disconnect', reason => {
        if (measuring) error('socket disconnect', new Error(reason));
      });
      const ack = await socket.timeout(5000).emitWithAck('join:channel', { communityId, channelId });
      assert.equal(ack?.ok, true, 'Подписка на текстовый канал отклонена');
      report.subscribedClients++;
    }
    heartbeat = setInterval(() => sockets.forEach(socket => {
      if (socket.connected) socket.emit('presence:ping');
    }), 10000);

    // A history request from each subscribed client; includes HTTP and JSON decode.
    await Promise.all(users.map(async (user, i) => {
      const start = performance.now();
      const { messages } = await request('GET', endpoint + '?limit=100', user.token);
      const ms = performance.now() - start;
      assert.equal(messages.length, 100);
      assert.deepEqual(messages.map(message => message.id), seededIds.slice(-100).reverse());
      report.historySamples.push({ client: i + 1, ms, count: messages.length });
    }));
    report.historyMs = stats(report.historySamples.map(value => value.ms));
    report.historyThresholdPassed = report.historySamples.length === CLIENTS
      && report.historySamples.every(value => value.ms <= THRESHOLD);
    report.historySamples.sort((a, b) => a.client - b.client);
    report.historySamples.forEach(value => { value.ms = Math.round(value.ms * 100) / 100; });

    measuring = true;
    loadStart = performance.now();
    for (let i = 0; i < MESSAGES; i++) {
      // Fixed aggregate cadence (not 1 message/s per client).
      const remaining = (lastSend === undefined ? loadStart : lastSend + 1000) - performance.now();
      if (remaining > 0) await delay(remaining, undefined, { signal: abort.signal });
      abort.signal.throwIfAborted();
      const user = users[i % CLIENTS];
      const text = runId + '_measured_' + i;
      const record = { authorId: user.id, started: performance.now(), deliveries: new Map() };
      lastSend = record.started;
      records.set(text, record);
      report.messagesAttempted++;
      sending.push(request('POST', endpoint, user.token, { text }, 201).then(({ message }) => {
        assert.equal(message.text, text);
        assert.equal(message.author.id, user.id);
        assert.equal(message.channelId, channelId);
        record.id = message.id;
        report.messagesSent++;
      }).catch(e => error('POST message ' + (i + 1), e)));
    }
    await Promise.all(sending);
    // Observe late/duplicate events even after the final HTTP response.
    await delay(5000, undefined, { signal: abort.signal });
    measuring = false;
    report.status = 'finished';
  } catch (e) {
    error('scenario', e);
    if (report.status === 'running') report.status = 'aborted';
  } finally {
    await Promise.allSettled(sending);
    measuring = false;
    if (loadStart !== undefined) {
      report.loadDurationMs = Math.round(performance.now() - loadStart);
      report.sendSpanMs = lastSend === undefined ? null : Math.round(lastSend - loadStart);
      for (const record of records.values()) {
        for (const delivery of record.deliveries.values()) {
          if (record.id !== delivery.id) {
            report.invalidEvents++;
            error('socket message id', new Error('ID события не совпадает с HTTP-ответом'));
          } else samples.push(delivery.ms);
        }
      }
      report.uniqueDeliveries = samples.length;
      report.missingEvents = report.expectedDeliveries - samples.length;
      if (report.missingEvents) error('missing events', new Error('Не получено: ' + report.missingEvents));
      report.deliveryMs = stats(samples);
      // Compare raw measurements (not rounded display values).
      report.deliveryThresholdPassed = report.messagesSent === MESSAGES && samples.length === report.expectedDeliveries
        && report.duplicateEvents === 0 && report.invalidEvents === 0 && Math.max(...samples) <= THRESHOLD;
      report.thresholdPassed = report.deliveryThresholdPassed && report.historyThresholdPassed === true;
    }
    clearInterval(heartbeat);
    for (const socket of sockets) { socket.removeAllListeners(); socket.disconnect(); }
    try {
      if (io) await io.close();
      else if (server?.listening) await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    } catch (e) { error('server close', e); }
    if (canCleanup && attemptedUsers.length) {
      try { await cleanup(pool, attemptedUsers, attemptedCommunities); report.cleanup = 'ok'; }
      catch (e) { report.cleanup = 'failed'; error('cleanup', e); }
    }
    if (pool) await pool.end().catch(e => error('pool close', e));
    if (defaultPool) await defaultPool.end().catch(e => error('default pool close', e));
    if (root) await fs.rm(root, { recursive: true, force: true }).catch(e => error('temp cleanup', e));
    report.errorCount = report.errors.length;
    report.durationMs = Math.round(performance.now() - started);
    report.passed = report.status === 'finished' && report.thresholdPassed === true
      && report.cleanup === 'ok' && report.errorCount === 0;
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(report, null, 2));
    console.log('JSON: ' + reportPath);
    if (!report.passed) process.exitCode = 1;
  }
}

main().catch(error => { console.error('Ошибка нагрузочного сценария:', error.message); process.exitCode = 1; })
  .finally(() => { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt); });
