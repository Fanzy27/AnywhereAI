-- Migration 0004: first-run setup. Own work.
-- admin_credentials: the persistent admin token (SHA-256 hex only; the raw token is shown once by POST /api/v1/setup). Singleton row.
CREATE TABLE IF NOT EXISTS admin_credentials (
  id          TEXT   PRIMARY KEY CHECK (id = 'admin'),
  hash        TEXT   NOT NULL UNIQUE CHECK (char_length(hash) = 64),
  prefix      TEXT   NOT NULL CHECK (char_length(prefix) BETWEEN 4 AND 20),
  created_at  BIGINT NOT NULL
);

-- setup_tokens: one-time first-run tokens printed to the server log (hash only, single use).
CREATE TABLE IF NOT EXISTS setup_tokens (
  id          TEXT   PRIMARY KEY,
  hash        TEXT   NOT NULL UNIQUE CHECK (char_length(hash) = 64),
  created_at  BIGINT NOT NULL,
  used_at     BIGINT
);
