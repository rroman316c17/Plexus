require('dotenv').config();

const cors = require('cors');
const express = require('express');
const helmet = require('helmet');
const http = require('http');
const { rateLimit } = require('express-rate-limit');
const pool = require('./db');
const { handleError, notFound } = require('./middleware/errors');

function createApp(db = pool) {
  const app = express();
  app.set('db', db);
  if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
  const origins = String(process.env.CORS_ORIGIN || 'http://localhost:5173').split(',').map(value => value.trim());
  app.use(helmet());
  app.use(cors({ origin: origins, credentials: true }));
  app.use(express.json({ limit: '256kb' }));
  app.use(express.urlencoded({ extended: false, limit: '256kb' }));

  const authLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });
  app.use('/api/register', authLimit);
  app.use('/api/login', authLimit);

  app.use('/api', require('./routes/auth'));
  app.use('/api/attachments', require('./routes/attachments'));
  app.use('/api/communities/:communityId/channels/:channelId/messages', require('./routes/messages'));
  app.use('/api/communities/:communityId/channels', require('./routes/channels'));
  app.use('/api/communities', require('./routes/communities'));
  app.use('/api/admin', require('./routes/admin'));
  app.get('/healthz', (_req, res) => res.json({ ok: true, product: 'Plexus' }));
  app.use(notFound);
  app.use(handleError);
  return app;
}

async function start() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'replace_with_a_long_random_secret') {
    throw new Error('JWT_SECRET must be configured');
  }
  await pool.query(`UPDATE users SET is_online = FALSE`);
  const app = createApp(pool);
  const server = http.createServer(app);
  const { createIO } = require('./socket');
  const io = createIO(server, pool);
  app.set('io', io);
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => console.log(`Plexus API listening on ${port}`));
}

if (require.main === module) {
  start().catch(error => {
    console.error('Plexus failed to start:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { createApp, start };
