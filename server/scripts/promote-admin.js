require('dotenv').config();
const pool = require('../db');
const { normalizeUsername, validUsername } = require('../lib/validation');

async function main() {
  const username = process.argv[2];
  if (!validUsername(username)) throw new Error('Usage: npm run promote-admin -- username');
  const { rows } = await pool.query(
    `UPDATE users SET is_system_admin = TRUE, updated_at = NOW()
      WHERE username = $1 RETURNING id, username`,
    [normalizeUsername(username)]
  );
  if (!rows[0]) throw new Error('User not found');
  console.log(`System administrator enabled for ${rows[0].username}`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
