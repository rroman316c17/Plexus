const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const { createP2PSessions, COMMANDS } = require('./lib/p2pSessions');

function parseId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

function createIO(httpServer, db) {
  const origins = String(process.env.CORS_ORIGIN || 'http://localhost:5173').split(',').map(value => value.trim());
  const io = new Server(httpServer, {
    path: '/socket.io', transports: ['websocket'], cors: { origin: origins, credentials: true },
  });
  const nsp = io.of('/channel');
  const socketsByUser = new Map();
  const lastPing = new Map();
  const ttl = Number(process.env.PRESENCE_TTL_MS || 25000);
  const minimumWrite = Number(process.env.PRESENCE_MIN_WRITE_MS || 3000);
  const lastWrite = new Map();

  function p2pOnline(socket) {
    return Boolean(socket?.connected && nsp.sockets.get(socket.id) === socket
      && socketsByUser.get(socket.data.userId)?.has(socket.id)
      && Date.now() - (lastPing.get(socket.id) || 0) <= ttl
      && (socket.data.jwtExpiresAt == null || Date.now() < socket.data.jwtExpiresAt));
  }

  const p2p = createP2PSessions({
    isOnline: p2pOnline,
    findSocket: userId => [...(socketsByUser.get(userId) ?? [])]
      .map(id => nsp.sockets.get(id)).filter(p2pOnline)
      .sort((first, second) => lastPing.get(second.id) - lastPing.get(first.id))[0],
    async canConnect(firstId, secondId) {
      const { rows } = await db.query(
        `SELECT EXISTS (
           SELECT 1 FROM users a JOIN users b ON b.id = $2
            WHERE a.id = $1 AND NOT a.is_blocked AND NOT b.is_blocked
              AND EXISTS (SELECT 1 FROM community_members first_member
                 JOIN community_members second_member ON second_member.community_id = first_member.community_id
                 WHERE first_member.user_id = a.id AND second_member.user_id = b.id)
         ) AS allowed`,
        [firstId, secondId]
      );
      return rows[0]?.allowed === true;
    },
  });

  async function publishPresence(userId, online) {
    await db.query(`UPDATE users SET is_online = $2, last_seen_at = NOW() WHERE id = $1`, [userId, online]).catch(() => {});
    const { rows } = await db.query(`SELECT community_id FROM community_members WHERE user_id = $1`, [userId]).catch(() => ({ rows: [] }));
    const payload = { userId, online, lastSeenAt: new Date().toISOString() };
    for (const row of rows) nsp.to(`community:${row.community_id}`).emit('presence:update', payload);
  }

  function userOnline(userId) {
    const sockets = socketsByUser.get(userId);
    if (!sockets?.size) return false;
    const now = Date.now();
    return [...sockets].some(socketId => now - (lastPing.get(socketId) || 0) <= ttl);
  }

  nsp.use(async (socket, next) => {
    try {
      if (!process.env.JWT_SECRET) return next(new Error('server_not_configured'));
      const payload = jwt.verify(socket.handshake.auth?.token, process.env.JWT_SECRET);
      const userId = parseId(payload.sub);
      if (!userId) return next(new Error('unauthorized'));
      const { rows } = await db.query(`SELECT id, is_blocked FROM users WHERE id = $1`, [userId]);
      if (!rows[0] || rows[0].is_blocked) return next(new Error(rows[0]?.is_blocked ? 'account_blocked' : 'unauthorized'));
      socket.data.userId = userId;
      socket.data.jwtExpiresAt = typeof payload.exp === 'number' ? payload.exp * 1000 : null;
      return next();
    } catch {
      return next(new Error('unauthorized'));
    }
  });

  nsp.on('connection', socket => {
    const userId = socket.data.userId;
    if (!socketsByUser.has(userId)) socketsByUser.set(userId, new Set());
    socketsByUser.get(userId).add(socket.id);
    lastPing.set(socket.id, Date.now());
    void publishPresence(userId, true);

    for (const command of COMMANDS) {
      socket.on(`p2p:${command}`, async (payload, ack) => {
        if (typeof payload === 'function') return payload({ ok: false, code: 'BAD_PAYLOAD', message: 'Некорректные данные команды P2P' });
        if (typeof ack !== 'function') return;
        try { ack(await p2p.handle(socket, command, payload)); }
        catch {
          p2p.disconnect(socket, 'error');
          ack({ ok: false, code: 'SERVER_ERROR', message: 'Ошибка сигнализации P2P' });
        }
      });
    }

    socket.on('presence:ping', ack => {
      const now = Date.now();
      lastPing.set(socket.id, now);
      if (now - (lastWrite.get(userId) || 0) >= minimumWrite) {
        lastWrite.set(userId, now);
        db.query(`UPDATE users SET is_online = TRUE, last_seen_at = NOW() WHERE id = $1`, [userId]).catch(() => {});
      }
      if (typeof ack === 'function') ack({ ok: true });
    });

    socket.on('join:community', async (payload, ack) => {
      const communityId = parseId(payload?.communityId);
      if (!communityId) return ack?.({ ok: false, code: 'BAD_PAYLOAD' });
      try {
        const result = await db.query(`SELECT 1 FROM community_members WHERE community_id = $1 AND user_id = $2`, [communityId, userId]);
        if (!result.rowCount || !socket.connected) return ack?.({ ok: false, code: 'FORBIDDEN' });
        await socket.join(`community:${communityId}`);
        return ack?.({ ok: true });
      } catch {
        return ack?.({ ok: false, code: 'SERVER_ERROR' });
      }
    });

    socket.on('leave:community', payload => {
      const communityId = parseId(payload?.communityId);
      if (communityId) socket.leave(`community:${communityId}`);
    });

    socket.on('join:channel', async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const communityId = parseId(payload?.communityId);
      const channelId = parseId(payload?.channelId);
      if (!communityId || !channelId) return reply({ ok: false, code: 'BAD_PAYLOAD' });
      try {
        const result = await db.query(
          `SELECT 1 FROM channels ch
           JOIN community_members cm ON cm.community_id = ch.community_id
           JOIN users u ON u.id = cm.user_id
           WHERE ch.id = $1 AND ch.community_id = $2 AND cm.user_id = $3 AND NOT u.is_blocked`,
          [channelId, communityId, userId]
        );
        if (!result.rowCount || !socket.connected) return reply({ ok: false, code: 'FORBIDDEN' });
        await socket.join(`text-channel:${channelId}`);
        return reply({ ok: true });
      } catch {
        return reply({ ok: false, code: 'SERVER_ERROR' });
      }
    });

    socket.on('leave:channel', payload => {
      const channelId = parseId(payload?.channelId);
      if (channelId) socket.leave(`text-channel:${channelId}`);
    });

    socket.on('disconnect', () => {
      p2p.disconnect(socket);
      lastPing.delete(socket.id);
      const sockets = socketsByUser.get(userId);
      sockets?.delete(socket.id);
      if (!sockets?.size) socketsByUser.delete(userId);
      if (!userOnline(userId)) void publishPresence(userId, false);
    });
  });

  const watchdog = setInterval(() => {
    for (const userId of socketsByUser.keys()) if (!userOnline(userId)) void publishPresence(userId, false);
  }, Number(process.env.PRESENCE_WATCHDOG_MS || 10000));
  watchdog.unref?.();

  // Room membership alone is not authorization: the HTTP leave route and
  // other database changes can revoke access while a socket stays connected.
  nsp.publishMessage = async (event, payload) => {
    const room = `text-channel:${payload.channelId}`;
    const subscribers = [...(nsp.adapter.rooms.get(room) ?? [])]
      .map(id => nsp.sockets.get(id)).filter(Boolean);
    if (!subscribers.length) return;
    const userIds = [...new Set(subscribers.map(socket => socket.data.userId))];
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // Hold authorization rows through emission so concurrent revocations
      // cannot commit between the membership check and publication.
      const { rows } = await client.query(
        `SELECT cm.user_id FROM channels ch
         JOIN community_members cm ON cm.community_id = ch.community_id
         JOIN users u ON u.id = cm.user_id
         WHERE ch.id = $1 AND ch.community_id = $2
           AND cm.user_id = ANY($3::integer[]) AND NOT u.is_blocked
         FOR SHARE OF ch, cm, u`,
        [payload.channelId, payload.communityId, userIds]
      );
      const authorized = new Set(rows.map(row => row.user_id));
      for (const socket of subscribers) {
        if (!socket.connected || !socket.rooms.has(room)) continue;
        if (authorized.has(socket.data.userId)) socket.emit(event, payload);
        else socket.leave(room);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };

  nsp.disconnectUser = userId => {
    for (const socketId of socketsByUser.get(Number(userId)) ?? []) {
      const socket = nsp.sockets.get(socketId);
      socket?.emit('account:blocked');
      socket?.disconnect(true);
    }
  };
  return io;
}

module.exports = { createIO };
