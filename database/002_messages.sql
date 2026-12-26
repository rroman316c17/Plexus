BEGIN;

CREATE TABLE messages (
  id             SERIAL PRIMARY KEY,
  channel_id     INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  author_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  text           TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  edited_at      TIMESTAMPTZ,
  CONSTRAINT messages_text_length CHECK (char_length(text) BETWEEN 1 AND 4000),
  CONSTRAINT messages_text_not_blank CHECK (text ~ '[^[:space:]]')
);

CREATE INDEX messages_channel_history_idx ON messages(channel_id, id DESC);

COMMIT;
