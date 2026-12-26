const fs = require('node:fs');
const { PassThrough, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const Busboy = require('busboy');
const { MAX_FILE_BYTES, fileRoot, newUpload, discardUpload } = require('./attachmentStorage');

class UploadError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function tooLarge() { return new UploadError(413, 'Размер файла превышает 25 000 000 байт'); }
function badMultipart() { return new UploadError(400, 'Некорректные данные вложения'); }

async function receiveMultipart(req) {
  let parser;
  try {
    parser = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: {
      files: 1, fields: 1, parts: 3, fieldSize: 16001, fileSize: MAX_FILE_BYTES + 1,
    } });
  } catch { req.resume(); throw badMultipart(); }

  const root = fileRoot();
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  if (req.aborted) throw badMultipart();

  let text = '';
  let file;
  let writing = Promise.resolve();
  let failure;
  const fail = error => { if (!failure || error.status === 413) failure = error; };
  parser.on('field', (name, value, info) => {
    if (name !== 'text' || info.nameTruncated || info.valueTruncated) fail(badMultipart());
    else text = value;
  });
  parser.on('filesLimit', () => fail(new UploadError(400, 'Допускается только один файл')));
  parser.on('fieldsLimit', () => fail(badMultipart()));
  parser.on('partsLimit', () => fail(badMultipart()));
  parser.on('file', (name, stream, info) => {
    stream.on('error', () => fail(badMultipart()));
    stream.on('limit', () => fail(tooLarge()));
    if (name !== 'file' || !info.filename || /[\0\r\n]/.test(info.filename)) {
      fail(badMultipart());
      stream.resume();
      return;
    }
    file = { ...newUpload(root), originalName: info.filename, sizeBytes: 0 };
    const input = new PassThrough();
    // Isolate Busboy from pipeline destruction: on write failure continue
    // draining its file stream so the multipart parser can finish normally.
    stream.once('error', error => input.destroy(error));
    const count = new Transform({ transform(chunk, _encoding, done) {
      file.sizeBytes += chunk.length;
      if (file.sizeBytes > MAX_FILE_BYTES) return done(tooLarge());
      return done(null, chunk);
    } });
    const output = fs.createWriteStream(file.temporary, { flags: 'wx', mode: 0o600 });
    output.once('open', () => { file.ownsTemporary = true; });
    writing = pipeline(input, count, output).catch(error => {
      fail(error);
      stream.unpipe(input);
      stream.resume();
    });
    stream.pipe(input);
  });

  const abort = () => { fail(badMultipart()); parser.destroy(badMultipart()); };
  const finished = new Promise(resolve => {
    parser.once('error', () => {
      fail(badMultipart());
      req.unpipe(parser);
      if (!req.destroyed) req.resume();
    });
    parser.once('close', resolve);
  });
  req.once('aborted', abort);
  req.once('error', abort);
  try {
    req.pipe(parser);
    await finished;
    await writing;
    if (req.aborted) fail(badMultipart());
    if (failure) throw failure;
    return { text, file };
  } catch (error) {
    await discardUpload(file);
    throw error;
  } finally {
    req.off('aborted', abort);
    req.off('error', abort);
  }
}

module.exports = { receiveMultipart, UploadError };
