export const USERNAME_RE = /^[A-Za-z0-9_]{3,32}$/;

export function registrationError({ username, password, displayName }) {
  if (!USERNAME_RE.test(username || '')) return 'Имя: 3–32 латинских буквы, цифры или _';
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) return 'Пароль должен содержать от 8 до 128 символов';
  const name = String(displayName || '').trim();
  if (name.length < 1 || name.length > 64) return 'Отображаемое имя должно содержать от 1 до 64 символов';
  return '';
}
