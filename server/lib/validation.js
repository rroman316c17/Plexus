const USERNAME_RE = /^[A-Za-z0-9_]{3,32}$/;

function normalizeUsername(value) {
  return String(value ?? '').trim().toLowerCase();
}

function validUsername(value) {
  return USERNAME_RE.test(String(value ?? '').trim());
}

function validPassword(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 128;
}

function validDisplayName(value) {
  const text = String(value ?? '').trim();
  return text.length >= 1 && text.length <= 64;
}

function validEntityName(value) {
  const text = String(value ?? '').trim();
  return text.length >= 1 && text.length <= 64;
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= 2147483647 ? number : null;
}

module.exports = {
  normalizeUsername,
  positiveInteger,
  validDisplayName,
  validEntityName,
  validPassword,
  validUsername,
};
