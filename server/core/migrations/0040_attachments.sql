-- Migration 0040: Content-addressed binary attachments
CREATE TABLE IF NOT EXISTS attachments (
  id          TEXT   PRIMARY KEY,
  sha256      TEXT   NOT NULL,
  name        TEXT   NOT NULL CHECK (char_length(name) <= 500),
  kind        TEXT   NOT NULL CHECK (kind IN ('image', 'file', 'paste')),
  media_type  TEXT   NOT NULL CHECK (char_length(media_type) <= 120),
  size_bytes  BIGINT NOT NULL CHECK (size_bytes >= 0),
  session_id  TEXT   REFERENCES sessions(id) ON DELETE SET NULL,
  created_by  TEXT,
  created_at  BIGINT NOT NULL,
  expires_at  BIGINT
);
CREATE INDEX IF NOT EXISTS attachments_sha256_idx ON attachments(sha256);
CREATE INDEX IF NOT EXISTS attachments_expires_idx ON attachments(expires_at) WHERE expires_at IS NOT NULL;
