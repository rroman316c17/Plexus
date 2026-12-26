const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const MAX_FILE_BYTES = 25000000;

function fileRoot() {
  return path.resolve(__dirname, '..', process.env.FILE_ROOT || 'uploads/plexus-attachments');
}

function storagePath(key, root = fileRoot()) {
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid attachment storage key');
  return path.join(root, key);
}

function newUpload(root) {
  const storageKey = randomBytes(32).toString('hex');
  const destination = storagePath(storageKey, root);
  return { storageKey, destination, temporary: `${destination}.part`, promoted: false, ownsTemporary: false };
}

async function promoteUpload(file) {
  // link() refuses to overwrite an existing destination, unlike rename().
  await fs.promises.link(file.temporary, file.destination);
  file.promoted = true;
  await fs.promises.unlink(file.temporary);
  file.ownsTemporary = false;
}

async function discardUpload(file) {
  if (!file) return;
  const paths = [file.ownsTemporary && file.temporary, file.promoted && file.destination].filter(Boolean);
  for (const name of paths) {
    try { await fs.promises.unlink(name); }
    catch (error) {
      if (error.code !== 'ENOENT') console.error('Не удалось удалить незарегистрированный файл:', error.code);
    }
  }
}

module.exports = { MAX_FILE_BYTES, fileRoot, storagePath, newUpload, promoteUpload, discardUpload };
