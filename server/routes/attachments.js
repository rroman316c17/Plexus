const express = require('express');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const authenticate = require('../middleware/auth');
const { positiveInteger } = require('../lib/validation');
const { storagePath } = require('../lib/attachmentStorage');

const router = express.Router();

router.get('/:id/download', authenticate, async (req, res, next) => {
  const id = positiveInteger(req.params.id);
  if (!id) return res.status(400).json({ error: 'Некорректный идентификатор вложения' });
  let handle;
  try {
    const { rows } = await req.app.get('db').query(
      `SELECT a.original_name, a.storage_key, a.size_bytes, (cm.user_id IS NOT NULL) AS allowed
         FROM attachments a JOIN messages m ON m.id = a.message_id
         JOIN channels ch ON ch.id = m.channel_id
         LEFT JOIN community_members cm ON cm.community_id = ch.community_id AND cm.user_id = $2
        WHERE a.id = $1`,
      [id, req.user.id]
    );
    const attachment = rows[0];
    if (!attachment) return res.status(404).json({ error: 'Вложение не найдено' });
    if (!attachment.allowed) return res.status(403).json({ error: 'Нет доступа к вложению' });
    try {
      handle = await fs.promises.open(storagePath(attachment.storage_key), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return res.status(404).json({ error: 'Файл не найден' });
      throw error;
    }
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== attachment.size_bytes) return res.status(404).json({ error: 'Файл недоступен' });
    res.attachment(attachment.original_name);
    res.type('application/octet-stream');
    res.set('Content-Length', String(stat.size));
    res.set('Cache-Control', 'private, no-store');
    await pipeline(handle.createReadStream(), res);
  } catch (error) {
    if (!res.destroyed) return next(error);
  } finally {
    await handle?.close().catch(() => {});
  }
});

module.exports = router;
