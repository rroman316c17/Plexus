const express = require('express');
const authenticate = require('../middleware/auth');
const { requireMembership, roleAtLeast } = require('../lib/access');
const { positiveInteger } = require('../lib/validation');
const { receiveMultipart, UploadError } = require('../lib/multipartMessage');
const { promoteUpload, discardUpload } = require('../lib/attachmentStorage');

const router = express.Router({ mergeParams: true });

function validText(text) {
  return typeof text === 'string' && !text.includes('\0') && [...text].length <= 4000;
}

const hasContent = text => /[^\s\p{White_Space}]/u.test(text);

function publicMessage(row) {
  return {
    id: row.id,
    channelId: row.channel_id,
    author: { id: row.author_user_id, username: row.username, displayName: row.display_name },
    text: row.text,
    createdAt: row.created_at,
    editedAt: row.edited_at,
    attachment: row.attachment_id == null ? null : {
      id: row.attachment_id, originalName: row.original_name, sizeBytes: row.size_bytes,
    },
  };
}

// All mutations are committed by PostgreSQL before publication. A delivery
// failure must not turn a committed mutation into a failed HTTP response.
async function publish(req, event, payload) {
  try {
    await req.app.get('io')?.of('/channel').publishMessage?.(event, {
      communityId: req.communityId, channelId: req.channelId, ...payload,
    });
  } catch (error) {
    console.error('Ошибка доставки события сообщения:', error.message);
  }
}

router.use(authenticate, (req, res, next) => {
  if (!positiveInteger(req.params.communityId) || !positiveInteger(req.params.channelId)) {
    return res.status(400).json({ error: 'Некорректный идентификатор сообщества или канала' });
  }
  return next();
}, requireMembership, async (req, res, next) => {
  try {
    const channelId = positiveInteger(req.params.channelId);
    const result = await req.app.get('db').query(
      'SELECT 1 FROM channels WHERE id = $1 AND community_id = $2',
      [channelId, req.communityId]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Канал не найден' });
    req.channelId = channelId;
    return next();
  } catch (error) {
    return next(error);
  }
});

router.get('/', async (req, res, next) => {
  const beforeId = req.query.beforeId === undefined ? null : positiveInteger(req.query.beforeId);
  const requestedLimit = req.query.limit === undefined ? 100 : positiveInteger(req.query.limit);
  if ((req.query.beforeId !== undefined && (!beforeId || typeof req.query.beforeId !== 'string'))
    || !requestedLimit || (req.query.limit !== undefined && typeof req.query.limit !== 'string')) {
    return res.status(400).json({ error: 'Некорректные параметры пагинации' });
  }
  const limit = Math.min(requestedLimit, 100);
  try {
    const { rows } = await req.app.get('db').query(
      `SELECT m.*, u.username, u.display_name, a.id AS attachment_id, a.original_name, a.size_bytes
         FROM messages m JOIN users u ON u.id = m.author_user_id
         LEFT JOIN attachments a ON a.message_id = m.id
        WHERE m.channel_id = $1 AND ($2::integer IS NULL OR m.id < $2)
        ORDER BY m.id DESC LIMIT $3`,
      [req.channelId, beforeId, limit + 1]
    );
    const messages = rows.slice(0, limit).map(publicMessage);
    const nextBeforeId = rows.length > limit ? messages[messages.length - 1].id : null;
    return res.json({ messages, nextBeforeId });
  } catch (error) {
    return next(error);
  }
});

router.post('/', async (req, res, next) => {
  let file;
  let client;
  let committed = false;
  try {
    let text = req.body?.text;
    if (req.is('multipart/form-data')) ({ text, file } = await receiveMultipart(req));
    if (!validText(text) || (!hasContent(text) && !file)) {
      throw new UploadError(400, 'Сообщение должно содержать текст от 1 до 4000 символов или вложение');
    }
    if (!hasContent(text)) text = '';
    if (req.aborted || res.destroyed) throw new UploadError(400, 'Загрузка прервана');

    client = await req.app.get('db').connect();
    await client.query('BEGIN');
    // A streaming upload can take time; membership and account state may
    // have changed since the initial route middleware ran.
    const access = await client.query(
      `SELECT 1 FROM channels ch JOIN community_members cm ON cm.community_id = ch.community_id
         JOIN users u ON u.id = cm.user_id
        WHERE ch.id = $1 AND ch.community_id = $2 AND cm.user_id = $3 AND NOT u.is_blocked
        FOR SHARE OF ch, cm, u`,
      [req.channelId, req.communityId, req.user.id]
    );
    if (!access.rowCount) throw new UploadError(403, 'Нет доступа к каналу');
    const { rows } = await client.query(
      `WITH inserted AS (
         INSERT INTO messages (channel_id, author_user_id, text) VALUES ($1, $2, $3)
         RETURNING *
       ) SELECT inserted.*, u.username, u.display_name
           FROM inserted JOIN users u ON u.id = inserted.author_user_id`,
      [req.channelId, req.user.id, text]
    );
    if (file) {
      const attachment = await client.query(
        `INSERT INTO attachments (message_id, original_name, storage_key, size_bytes)
         VALUES ($1, $2, $3, $4) RETURNING id AS attachment_id, original_name, size_bytes`,
        [rows[0].id, file.originalName, file.storageKey, file.sizeBytes]
      );
      Object.assign(rows[0], attachment.rows[0]);
      await promoteUpload(file);
    }
    if (req.aborted || res.destroyed) throw new UploadError(400, 'Загрузка прервана');
    await client.query('COMMIT');
    committed = true;
    client.release();
    client = null;
    const message = publicMessage(rows[0]);
    await publish(req, 'message:created', { message });
    return res.status(201).json({ message });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (!committed) await discardUpload(file);
    if (error instanceof UploadError) return res.status(error.status).json({ error: error.message });
    return next(error);
  } finally {
    client?.release();
  }
});

router.patch('/:messageId', async (req, res, next) => {
  const messageId = positiveInteger(req.params.messageId);
  if (!messageId || !validText(req.body?.text)) {
    return res.status(400).json({ error: 'Некорректное сообщение: требуется идентификатор и текст от 1 до 4000 символов' });
  }
  try {
    const db = req.app.get('db');
    const existing = await db.query(
      `SELECT m.author_user_id, a.id AS attachment_id FROM messages m
       LEFT JOIN attachments a ON a.message_id = m.id WHERE m.id = $1 AND m.channel_id = $2`,
      [messageId, req.channelId]
    );
    if (!existing.rowCount) return res.status(404).json({ error: 'Сообщение не найдено' });
    if (existing.rows[0].author_user_id !== req.user.id) return res.status(403).json({ error: 'Редактировать сообщение может только автор' });
    if (!hasContent(req.body.text) && existing.rows[0].attachment_id == null) {
      return res.status(400).json({ error: 'Сообщение без вложения не может быть пустым или пробельным' });
    }
    const { rows } = await db.query(
      `WITH updated AS (
         UPDATE messages SET text = $3, edited_at = NOW()
          WHERE id = $1 AND channel_id = $2 AND author_user_id = $4 RETURNING *
       ) SELECT updated.*, u.username, u.display_name, a.id AS attachment_id, a.original_name, a.size_bytes
           FROM updated JOIN users u ON u.id = updated.author_user_id
           LEFT JOIN attachments a ON a.message_id = updated.id`,
      [messageId, req.channelId, hasContent(req.body.text) ? req.body.text : '', req.user.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Сообщение не найдено' });
    const message = publicMessage(rows[0]);
    await publish(req, 'message:updated', { message });
    return res.json({ message });
  } catch (error) {
    return next(error);
  }
});

router.delete('/:messageId', async (req, res, next) => {
  const messageId = positiveInteger(req.params.messageId);
  if (!messageId) return res.status(400).json({ error: 'Некорректный идентификатор сообщения' });
  try {
    const db = req.app.get('db');
    const existing = await db.query('SELECT author_user_id FROM messages WHERE id = $1 AND channel_id = $2', [messageId, req.channelId]);
    if (!existing.rowCount) return res.status(404).json({ error: 'Сообщение не найдено' });
    const moderator = roleAtLeast(req.membership.role, 'moderator');
    if (existing.rows[0].author_user_id !== req.user.id && !moderator) {
      return res.status(403).json({ error: 'Недостаточно прав для удаления сообщения' });
    }
    const result = await db.query(
      `DELETE FROM messages WHERE id = $1 AND channel_id = $2 AND (author_user_id = $3 OR $4::boolean)`,
      [messageId, req.channelId, req.user.id, moderator]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Сообщение не найдено' });
    await publish(req, 'message:deleted', { messageId });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
