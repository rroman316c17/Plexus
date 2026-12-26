const fs = require('node:fs/promises');
const { fileRoot, storagePath } = require('./attachmentStorage');

const BATCH_SIZE = 100;

async function requireDirectory(root) {
  if (!(await fs.stat(root)).isDirectory()) throw new Error('FILE_ROOT must be a directory');
}

async function processEntry(pool, key, root) {
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    // Protect the existence check until unlink and commit. In particular, a
    // concurrent INSERT of the same storage key cannot become a live attachment
    // between the check and unlink. Take this lock before the queue row lock:
    // attachment DELETE takes its table lock before the trigger inserts a key.
    await client.query('LOCK TABLE attachments IN SHARE MODE');
    const queued = await client.query(
      'SELECT storage_key FROM file_delete_queue WHERE storage_key = $1 FOR UPDATE SKIP LOCKED',
      [key]
    );
    if (!queued.rowCount) {
      await client.query('COMMIT');
      return 'skipped';
    }
    const active = await client.query('SELECT 1 FROM attachments WHERE storage_key = $1', [key]);
    if (active.rowCount) {
      await client.query('COMMIT');
      return 'active';
    }

    const filename = storagePath(key, root);
    // A missing/misconfigured root is not evidence that a queued file is gone.
    await requireDirectory(root);
    let outcome = 'deleted';
    try {
      await fs.unlink(filename);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await requireDirectory(root);
      outcome = 'missing';
    }
    await client.query('DELETE FROM file_delete_queue WHERE storage_key = $1', [key]);
    await client.query('COMMIT');
    return outcome;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

// Read the queue in key order, and attempt each entry at most once per run.
// No directory scan, no deletion of unregistered files, and no tight retry loop.
async function processFileDeleteQueue(pool, { root = fileRoot(), onError = () => {} } = {}) {
  const result = { deleted: 0, missing: 0, active: 0, skipped: 0, failed: 0 };
  let cursor = null;
  while (true) {
    const { rows } = await pool.query(
      `SELECT storage_key FROM file_delete_queue
        WHERE ($1::text IS NULL OR storage_key > $1)
        ORDER BY storage_key LIMIT $2`,
      [cursor, BATCH_SIZE]
    );
    if (!rows.length) return result;
    for (const { storage_key: key } of rows) {
      cursor = key;
      try {
        const outcome = await processEntry(pool, key, root);
        result[outcome]++;
      } catch (error) {
        result.failed++;
        onError(key, error);
      }
    }
  }
}

module.exports = { processFileDeleteQueue };
