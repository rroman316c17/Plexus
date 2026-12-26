const jwt = require('jsonwebtoken');

function readBearer(req) {
  const match = String(req.headers.authorization ?? '').match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? null;
}

module.exports = async function authenticate(req, res, next) {
  const secret = process.env.JWT_SECRET;
  if (!secret) return res.status(503).json({ error: 'Сервер не настроен' });
  const token = readBearer(req);
  if (!token) return res.status(401).json({ error: 'Требуется вход' });

  try {
    const payload = jwt.verify(token, secret);
    const userId = Number(payload.sub);
    if (!Number.isInteger(userId) || userId <= 0) throw new Error('bad subject');
    const { rows } = await req.app.get('db').query(
      `SELECT id, username, display_name, is_system_admin, is_blocked
         FROM users WHERE id = $1`,
      [userId]
    );
    const user = rows[0];
    if (!user) return res.status(401).json({ error: 'Учётная запись не найдена' });
    if (user.is_blocked) return res.status(403).json({ error: 'Учётная запись заблокирована', code: 'ACCOUNT_BLOCKED' });
    req.user = user;
    return next();
  } catch (error) {
    if (error?.name === 'JsonWebTokenError' || error?.name === 'TokenExpiredError' || error?.message === 'bad subject') {
      return res.status(401).json({ error: 'Недействительный сеанс' });
    }
    return next(error);
  }
};
