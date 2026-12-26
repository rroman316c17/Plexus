require('dotenv').config({ quiet: true });
const pool = require('../db');
const { fileRoot } = require('../lib/attachmentStorage');
const { processFileDeleteQueue } = require('../lib/fileDeleteQueue');

async function main() {
  const { rows } = await pool.query('SELECT current_database() AS name');
  // Avoid accidental execution against a non-Plexus database. The storage
  // root still must be the same as the backend's configured FILE_ROOT.
  if (!['plexus_db', 'plexus_test'].includes(rows[0]?.name)) {
    throw new Error('Очистка допустима только для plexus_db или plexus_test');
  }
  const root = fileRoot();
  console.log(`База: ${rows[0].name}; FILE_ROOT: ${root}`);
  const result = await processFileDeleteQueue(pool, {
    root,
    onError: (key, error) => console.error(`Файл ${key}: ${error.code || error.message}; оставлен в очереди`),
  });
  console.log(`Удалено: ${result.deleted}; отсутствовало: ${result.missing}; действующих: ${result.active}; пропущено: ${result.skipped}; ошибок: ${result.failed}`);
  if (result.failed || result.active) process.exitCode = 1;
}

main().finally(() => pool.end()).catch(error => {
  console.error('Очистка не завершена:', error.code || error.message);
  process.exitCode = 1;
});
