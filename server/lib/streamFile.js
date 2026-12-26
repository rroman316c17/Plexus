const fs = require('fs');
const path = require('path');

async function writeStreamAtomically({ stream, destination, maxBytes }) {
  if (!stream || typeof stream.pipe !== 'function') throw new TypeError('stream required');
  if (!path.isAbsolute(destination)) throw new TypeError('absolute destination required');
  const partial = `${destination}.part`;
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });

  return new Promise((resolve, reject) => {
    let bytes = 0;
    let settled = false;
    const output = fs.createWriteStream(partial, { flags: 'wx' });
    const finish = async (error) => {
      if (settled) return;
      settled = true;
      if (error) {
        stream.destroy();
        output.destroy();
        await fs.promises.unlink(partial).catch(() => {});
        reject(error);
        return;
      }
      try {
        await fs.promises.rename(partial, destination);
        resolve({ bytes });
      } catch (renameError) {
        await fs.promises.unlink(partial).catch(() => {});
        reject(renameError);
      }
    };

    stream.on('data', chunk => {
      bytes += chunk.length;
      if (maxBytes > 0 && bytes > maxBytes) {
        const error = new Error('file too large');
        error.code = 'FILE_TOO_LARGE';
        void finish(error);
      }
    });
    stream.once('error', finish);
    output.once('error', finish);
    output.once('finish', () => finish());
    stream.pipe(output);
  });
}

module.exports = { writeStreamAtomically };
