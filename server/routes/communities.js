const express = require('express');
const authenticate = require('../middleware/auth');
const { requireMembership, requireRole } = require('../lib/access');
const { createInviteCode, hashInviteCode } = require('../lib/invites');
const { positiveInteger, validEntityName } = require('../lib/validation');

const router = express.Router();
router.use(authenticate);

router.get('/', async (req, res, next) => {
  try {
    const { rows } = await req.app.get('db').query(
      `SELECT c.id, c.name, c.owner_user_id, c.created_at, cm.role,
              (c.owner_user_id = $1) AS owner
         FROM community_members cm
         JOIN communities c ON c.id = cm.community_id
        WHERE cm.user_id = $1
        ORDER BY lower(c.name), c.id`,
      [req.user.id]
    );
    return res.json({ communities: rows });
  } catch (error) {
    return next(error);
  }
});

router.post('/', async (req, res, next) => {
  const name = String(req.body?.name ?? '').trim();
  if (!validEntityName(name)) return res.status(400).json({ error: 'Название должно содержать от 1 до 64 символов' });
  const client = await req.app.get('db').connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO communities (name, owner_user_id) VALUES ($1, $2)
       RETURNING id, name, owner_user_id, created_at`,
      [name, req.user.id]
    );
    const community = rows[0];
    await client.query('COMMIT');
    return res.status(201).json({ community: { ...community, role: 'admin', owner: true } });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally {
    client.release();
  }
});

router.post('/join', async (req, res, next) => {
  const code = String(req.body?.code ?? '').trim();
  if (code.length < 16 || code.length > 128) return res.status(400).json({ error: 'Некорректный код приглашения' });
  let client;
  try {
    client = await req.app.get('db').connect();
    await client.query('BEGIN');
    const selected = await client.query(
      `SELECT id FROM communities WHERE invite_code_hash = $1 FOR UPDATE`,
      [hashInviteCode(code)]
    );
    if (!selected.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Приглашение недействительно или отозвано' });
    }

    const communityId = selected.rows[0].id;
    const inserted = await client.query(
      `INSERT INTO community_members (community_id, user_id, role)
       VALUES ($1, $2, 'user'::community_role)
       ON CONFLICT (community_id, user_id) DO NOTHING`,
      [communityId, req.user.id]
    );
    const { rows } = await client.query(
      `SELECT c.id, c.name, c.owner_user_id, cm.role, (c.owner_user_id = $2) AS owner
         FROM communities c
         JOIN community_members cm ON cm.community_id = c.id AND cm.user_id = $2
        WHERE c.id = $1`,
      [communityId, req.user.id]
    );
    if (!rows[0]) throw new Error('Community membership not found after join');

    const joined = inserted.rowCount === 1;
    await client.query('COMMIT');
    return res.status(joined ? 201 : 200).json({ community: { ...rows[0], joined } });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally {
    client?.release();
  }
});

router.get('/:id', requireMembership, async (req, res, next) => {
  try {
    const { rows } = await req.app.get('db').query(
      `SELECT id, name, owner_user_id, created_at, updated_at
         FROM communities WHERE id = $1`,
      [req.communityId]
    );
    return res.json({ community: { ...rows[0], role: req.membership.role, owner: req.membership.owner } });
  } catch (error) {
    return next(error);
  }
});

router.patch('/:id', requireMembership, requireRole('admin'), async (req, res, next) => {
  const name = String(req.body?.name ?? '').trim();
  if (!validEntityName(name)) return res.status(400).json({ error: 'Название должно содержать от 1 до 64 символов' });
  try {
    const { rows } = await req.app.get('db').query(
      `UPDATE communities SET name = $2, updated_at = NOW() WHERE id = $1
       RETURNING id, name, owner_user_id, created_at, updated_at`,
      [req.communityId, name]
    );
    req.app.get('io')?.of('/channel').to(`community:${req.communityId}`).emit('community:updated', rows[0]);
    return res.json({ community: rows[0] });
  } catch (error) {
    return next(error);
  }
});

router.delete('/:id', requireMembership, requireRole('admin'), async (req, res, next) => {
  if (!req.membership.owner) return res.status(403).json({ error: 'Удалить сообщество может только владелец' });
  try {
    await req.app.get('db').query(`DELETE FROM communities WHERE id = $1`, [req.communityId]);
    req.app.get('io')?.of('/channel').to(`community:${req.communityId}`).emit('community:deleted', { communityId: req.communityId });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

router.post('/:id/invite', requireMembership, requireRole('admin'), async (req, res, next) => {
  const code = createInviteCode();
  try {
    await req.app.get('db').query(
      `UPDATE communities SET invite_code_hash = $2, invite_created_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [req.communityId, hashInviteCode(code)]
    );
    return res.json({ code });
  } catch (error) {
    return next(error);
  }
});

router.delete('/:id/invite', requireMembership, requireRole('admin'), async (req, res, next) => {
  try {
    await req.app.get('db').query(
      `UPDATE communities SET invite_code_hash = NULL, invite_created_at = NULL, updated_at = NOW()
        WHERE id = $1`,
      [req.communityId]
    );
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

router.post('/:id/leave', requireMembership, async (req, res, next) => {
  if (req.membership.owner) return res.status(409).json({ error: 'Владелец должен удалить сообщество и не может выйти из него' });
  try {
    await req.app.get('db').query(
      `DELETE FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [req.communityId, req.user.id]
    );
    req.app.get('io')?.of('/channel').to(`community:${req.communityId}`).emit('members:changed', { communityId: req.communityId });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

router.get('/:id/members', requireMembership, async (req, res, next) => {
  try {
    const { rows } = await req.app.get('db').query(
      `SELECT u.id, u.username, u.display_name, u.is_online, u.last_seen_at,
              cm.role, cm.joined_at, (c.owner_user_id = u.id) AS owner
         FROM community_members cm
         JOIN users u ON u.id = cm.user_id
         JOIN communities c ON c.id = cm.community_id
        WHERE cm.community_id = $1
        ORDER BY cm.joined_at, u.id`,
      [req.communityId]
    );
    return res.json({ members: rows });
  } catch (error) {
    return next(error);
  }
});

router.patch('/:id/members/:userId', requireMembership, requireRole('admin'), async (req, res, next) => {
  const userId = positiveInteger(req.params.userId);
  const role = req.body?.role;
  if (!userId || !['user', 'moderator'].includes(role)) return res.status(400).json({ error: 'Допустима роль user или moderator' });
  try {
    const { rows } = await req.app.get('db').query(
      `UPDATE community_members cm SET role = $3
        FROM communities c
       WHERE cm.community_id = $1 AND cm.user_id = $2
         AND c.id = cm.community_id AND c.owner_user_id <> cm.user_id
       RETURNING cm.community_id, cm.user_id, cm.role`,
      [req.communityId, userId, role]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Участник не найден или является владельцем' });
    req.app.get('io')?.of('/channel').to(`community:${req.communityId}`).emit('members:changed', { communityId: req.communityId });
    return res.json({ member: rows[0] });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
