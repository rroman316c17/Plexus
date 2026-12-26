const express = require('express');
const authenticate = require('../middleware/auth');
const { requireMembership, requireRole } = require('../lib/access');
const { positiveInteger, validEntityName } = require('../lib/validation');

const router = express.Router({ mergeParams: true });
router.use(authenticate, requireMembership);

router.get('/', async (req, res, next) => {
  try {
    const { rows } = await req.app.get('db').query(
      `SELECT id, community_id, name, created_at, updated_at
         FROM channels WHERE community_id = $1 ORDER BY id`,
      [req.communityId]
    );
    return res.json({ channels: rows });
  } catch (error) {
    return next(error);
  }
});

router.post('/', requireRole('moderator'), async (req, res, next) => {
  const name = String(req.body?.name ?? '').trim();
  if (!validEntityName(name)) return res.status(400).json({ error: 'Название канала должно содержать от 1 до 64 символов' });
  try {
    const { rows } = await req.app.get('db').query(
      `INSERT INTO channels (community_id, name) VALUES ($1, $2)
       RETURNING id, community_id, name, created_at, updated_at`,
      [req.communityId, name]
    );
    req.app.get('io')?.of('/channel').to(`community:${req.communityId}`).emit('channels:changed', { communityId: req.communityId });
    return res.status(201).json({ channel: rows[0] });
  } catch (error) {
    return next(error);
  }
});

router.patch('/:channelId', requireRole('moderator'), async (req, res, next) => {
  const channelId = positiveInteger(req.params.channelId);
  const name = String(req.body?.name ?? '').trim();
  if (!channelId || !validEntityName(name)) return res.status(400).json({ error: 'Некорректные данные канала' });
  try {
    const { rows } = await req.app.get('db').query(
      `UPDATE channels SET name = $3, updated_at = NOW()
        WHERE id = $1 AND community_id = $2
        RETURNING id, community_id, name, created_at, updated_at`,
      [channelId, req.communityId, name]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Канал не найден' });
    req.app.get('io')?.of('/channel').to(`community:${req.communityId}`).emit('channels:changed', { communityId: req.communityId });
    return res.json({ channel: rows[0] });
  } catch (error) {
    return next(error);
  }
});

router.delete('/:channelId', requireRole('moderator'), async (req, res, next) => {
  const channelId = positiveInteger(req.params.channelId);
  if (!channelId) return res.status(400).json({ error: 'Некорректный идентификатор канала' });
  try {
    const result = await req.app.get('db').query(
      `DELETE FROM channels WHERE id = $1 AND community_id = $2`,
      [channelId, req.communityId]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Канал не найден' });
    req.app.get('io')?.of('/channel').to(`community:${req.communityId}`).emit('channels:changed', { communityId: req.communityId });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
