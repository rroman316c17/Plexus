const ROLE_RANK = Object.freeze({ user: 0, moderator: 1, admin: 2 });

function roleAtLeast(role, required) {
  return Object.hasOwn(ROLE_RANK, role) && Object.hasOwn(ROLE_RANK, required)
    && ROLE_RANK[role] >= ROLE_RANK[required];
}

async function readMembership(db, communityId, userId) {
  const { rows } = await db.query(
    `SELECT cm.role, (c.owner_user_id = cm.user_id) AS owner
       FROM community_members cm
       JOIN communities c ON c.id = cm.community_id
      WHERE cm.community_id = $1 AND cm.user_id = $2`,
    [communityId, userId]
  );
  return rows[0] ?? null;
}

async function requireMembership(req, res, next) {
  try {
    const communityId = Number(req.params.communityId ?? req.params.id ?? req.body?.communityId);
    if (!Number.isInteger(communityId) || communityId <= 0) {
      return res.status(400).json({ error: 'Некорректный идентификатор сообщества' });
    }
    const membership = await readMembership(req.app.get('db'), communityId, req.user.id);
    if (!membership) return res.status(403).json({ error: 'Нет доступа к сообществу' });
    req.communityId = communityId;
    req.membership = membership;
    return next();
  } catch (error) {
    return next(error);
  }
}

function requireRole(required) {
  return (req, res, next) => roleAtLeast(req.membership?.role, required)
    ? next()
    : res.status(403).json({ error: 'Недостаточно прав' });
}

module.exports = { readMembership, requireMembership, requireRole, roleAtLeast };
