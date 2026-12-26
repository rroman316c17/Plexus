const express = require('express');
const authenticate = require('../middleware/auth');
const requireSystemAdmin = require('../middleware/systemAdmin');
const { positiveInteger } = require('../lib/validation');

const router = express.Router();
router.use(authenticate, requireSystemAdmin);

router.get('/users', async (req, res, next) => {
  try {
    const { rows } = await req.app.get('db').query(
      `SELECT id, username, display_name, is_blocked, is_system_admin, created_at, last_seen_at
         FROM users ORDER BY id`
    );
    return res.json({ users: rows });
  } catch (error) {
    return next(error);
  }
});

router.patch('/users/:userId/block', async (req, res, next) => {
  const userId = positiveInteger(req.params.userId);
  const blocked = req.body?.blocked;
  if (!userId || typeof blocked !== 'boolean') return res.status(400).json({ error: 'Некорректные параметры блокировки' });
  if (userId === req.user.id && blocked) return res.status(409).json({ error: 'Нельзя заблокировать собственную учётную запись' });
  try {
    const { rows } = await req.app.get('db').query(
      `UPDATE users SET is_blocked = $2, updated_at = NOW()
        WHERE id = $1
        RETURNING id, username, display_name, is_blocked, is_system_admin`,
      [userId, blocked]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Учётная запись не найдена' });
    if (blocked) req.app.get('io')?.of('/channel').disconnectUser?.(userId);
    return res.json({ user: rows[0] });
  } catch (error) {
    return next(error);
  }
});

router.get('/communities', async (req, res, next) => {
  try {
    const { rows } = await req.app.get('db').query(
      `SELECT c.id, c.name, c.owner_user_id, u.username AS owner_username,
              count(cm.user_id)::integer AS members_count, c.created_at
         FROM communities c
         JOIN users u ON u.id = c.owner_user_id
         LEFT JOIN community_members cm ON cm.community_id = c.id
        GROUP BY c.id, u.username
        ORDER BY c.id`
    );
    return res.json({ communities: rows });
  } catch (error) {
    return next(error);
  }
});

router.delete('/communities/:communityId', async (req, res, next) => {
  const communityId = positiveInteger(req.params.communityId);
  if (!communityId) return res.status(400).json({ error: 'Некорректный идентификатор сообщества' });
  try {
    const result = await req.app.get('db').query(`DELETE FROM communities WHERE id = $1`, [communityId]);
    if (!result.rowCount) return res.status(404).json({ error: 'Сообщество не найдено' });
    req.app.get('io')?.of('/channel').to(`community:${communityId}`).emit('community:deleted', { communityId });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
