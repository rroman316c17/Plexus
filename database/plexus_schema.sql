BEGIN;

CREATE TYPE community_role AS ENUM ('user', 'moderator', 'admin');

CREATE TABLE users (
  id              SERIAL PRIMARY KEY,
  username        VARCHAR(32) NOT NULL UNIQUE,
  password_hash   TEXT NOT NULL,
  display_name    VARCHAR(64) NOT NULL,
  is_blocked      BOOLEAN NOT NULL DEFAULT FALSE,
  is_system_admin BOOLEAN NOT NULL DEFAULT FALSE,
  is_online       BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT users_username_format CHECK (username ~ '^[a-z0-9_]{3,32}$'),
  CONSTRAINT users_display_name_length CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 64)
);

CREATE TABLE communities (
  id                SERIAL PRIMARY KEY,
  name              VARCHAR(64) NOT NULL,
  owner_user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  invite_code_hash  CHAR(64) UNIQUE,
  invite_created_at TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT communities_name_length CHECK (char_length(btrim(name)) BETWEEN 1 AND 64),
  CONSTRAINT communities_invite_pair CHECK (
    (invite_code_hash IS NULL AND invite_created_at IS NULL)
    OR (invite_code_hash IS NOT NULL AND invite_created_at IS NOT NULL)
  )
);

CREATE TABLE community_members (
  community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         community_role NOT NULL DEFAULT 'user',
  joined_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (community_id, user_id)
);

CREATE INDEX community_members_user_idx ON community_members(user_id, community_id);

CREATE TABLE channels (
  id           SERIAL PRIMARY KEY,
  community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  name         VARCHAR(64) NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT channels_name_length CHECK (char_length(btrim(name)) BETWEEN 1 AND 64)
);

CREATE INDEX channels_community_idx ON channels(community_id, id);

CREATE FUNCTION add_community_owner_membership()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO community_members (community_id, user_id, role)
  VALUES (NEW.id, NEW.owner_user_id, 'admin');
  RETURN NEW;
END;
$$;

CREATE TRIGGER communities_add_owner
AFTER INSERT ON communities
FOR EACH ROW EXECUTE FUNCTION add_community_owner_membership();

CREATE FUNCTION check_community_owner_membership()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  community_id_value INTEGER;
  owner_id INTEGER;
BEGIN
  community_id_value := CASE WHEN TG_OP = 'DELETE' THEN OLD.community_id ELSE NEW.community_id END;
  SELECT owner_user_id INTO owner_id FROM communities WHERE id = community_id_value;
  IF owner_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM community_members
     WHERE community_id = community_id_value AND user_id = owner_id AND role = 'admin'
  ) THEN
    RAISE EXCEPTION 'community owner must remain an administrator' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER community_members_protect_owner
AFTER INSERT OR UPDATE OR DELETE ON community_members
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_community_owner_membership();

COMMIT;
