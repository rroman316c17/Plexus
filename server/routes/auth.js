const bcrypt = require('bcrypt');
const express = require('express');
const jwt = require('jsonwebtoken');
const authenticate = require('../middleware/auth');
const {
  normalizeUsername, validDisplayName, validPassword, validUsername,
} = require('../lib/validation');

const router = express.Router();

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    isSystemAdmin: Boolean(user.is_system_admin),
    isBlocked: Boolean(user.is_blocked),
  };
}

function signToken(userId) {
  return jwt.sign({}, process.env.JWT_SECRET, { subject: String(userId), expiresIn: '7d' });
}

router.post('/register', async (req, res, next) => {
  const { username, password } = req.body ?? {};
  const displayName = String(req.body?.displayName ?? '').trim();
  if (!validUsername(username)) {
    return res.status(400).json({ error: 'Имя учётной записи: 3–32 латинских буквы, цифры или _' });
  }
  if (!validPassword(password)) {
    return res.status(400).json({ error: 'Пароль должен содержать от 8 до 128 символов' });
  }
  if (!validDisplayName(displayName)) {
    return res.status(400).json({ error: 'Отображаемое имя должно содержать от 1 до 64 символов' });
  }

  try {
    const rounds = Number(process.env.BCRYPT_SALT_ROUNDS || 12);
    const passwordHash = await bcrypt.hash(password, rounds);
    const { rows } = await req.app.get('db').query(
      `INSERT INTO users (username, password_hash, display_name)
       VALUES ($1, $2, $3)
       RETURNING id, username, display_name, is_system_admin, is_blocked`,
      [normalizeUsername(username), passwordHash, displayName]
    );
    const user = rows[0];
    return res.status(201).json({ token: signToken(user.id), user: publicUser(user) });
  } catch (error) {
    if (error?.code === '23505') return res.status(409).json({ error: 'Имя учётной записи уже занято' });
    return next(error);
  }
});

router.post('/login', async (req, res, next) => {
  const username = normalizeUsername(req.body?.username);
  const password = req.body?.password;
  if (!username || typeof password !== 'string') {
    return res.status(400).json({ error: 'Укажите имя учётной записи и пароль' });
  }
  try {
    const { rows } = await req.app.get('db').query(
      `SELECT id, username, password_hash, display_name, is_system_admin, is_blocked
         FROM users WHERE username = $1`,
      [username]
    );
    const user = rows[0];
    const valid = user ? await bcrypt.compare(password, user.password_hash) : false;
    if (!valid) return res.status(401).json({ error: 'Неверное имя учётной записи или пароль' });
    if (user.is_blocked) return res.status(403).json({ error: 'Учётная запись заблокирована', code: 'ACCOUNT_BLOCKED' });
    return res.json({ token: signToken(user.id), user: publicUser(user) });
  } catch (error) {
    return next(error);
  }
});

router.get('/me', authenticate, (req, res) => res.json({ user: publicUser(req.user) }));

router.patch('/me', authenticate, async (req, res, next) => {
  const displayName = String(req.body?.displayName ?? '').trim();
  if (!validDisplayName(displayName)) {
    return res.status(400).json({ error: 'Отображаемое имя должно содержать от 1 до 64 символов' });
  }
  try {
    const { rows } = await req.app.get('db').query(
      `UPDATE users SET display_name = $2, updated_at = NOW()
        WHERE id = $1
        RETURNING id, username, display_name, is_system_admin, is_blocked`,
      [req.user.id, displayName]
    );
    return res.json({ user: publicUser(rows[0]) });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
module.exports.publicUser = publicUser;
