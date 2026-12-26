const crypto = require('crypto');

function createInviteCode() {
  return crypto.randomBytes(18).toString('base64url');
}

function hashInviteCode(code) {
  return crypto.createHash('sha256').update(String(code), 'utf8').digest('hex');
}

module.exports = { createInviteCode, hashInviteCode };
