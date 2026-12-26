BEGIN;

ALTER TABLE messages DROP CONSTRAINT messages_text_length,
  DROP CONSTRAINT messages_text_not_blank,
  ADD CONSTRAINT messages_text_length CHECK (char_length(text) BETWEEN 0 AND 4000),
  ADD CONSTRAINT messages_text_not_blank CHECK (text = '' OR text ~ '[^[:space:]]');

CREATE TABLE attachments (
  id            SERIAL PRIMARY KEY,
  message_id    INTEGER NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
  original_name TEXT NOT NULL CHECK (char_length(original_name) > 0),
  storage_key   TEXT NOT NULL UNIQUE CHECK (storage_key ~ '^[0-9a-f]{64}$'),
  size_bytes    INTEGER NOT NULL CHECK (size_bytes BETWEEN 0 AND 25000000),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE file_delete_queue (
  storage_key TEXT PRIMARY KEY CHECK (storage_key ~ '^[0-9a-f]{64}$'),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE FUNCTION enqueue_attachment_deletion()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO file_delete_queue (storage_key) VALUES (OLD.storage_key)
  ON CONFLICT (storage_key) DO NOTHING;
  RETURN OLD;
END;
$$;

CREATE TRIGGER attachments_enqueue_deletion
AFTER DELETE ON attachments FOR EACH ROW
EXECUTE FUNCTION enqueue_attachment_deletion();

COMMIT;
