-- Migration 0001: devices, device_tokens, pairing_codes
-- Own work. Schema follows architecture.md §3 (devices are primary entity), dev-standards §4 (secrets stored hashed).

CREATE TABLE IF NOT EXISTS devices (
  id           TEXT        PRIMARY KEY,
  name         TEXT        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  platform     TEXT        NOT NULL CHECK (platform IN ('macos','windows','linux','android','ios','web')),
  info         JSONB       NOT NULL DEFAULT '{}',
  node_hello   JSONB,                          -- latest NodeHello declaration (without secrets)
  node_rev     BIGINT      NOT NULL DEFAULT 0, -- NodeHello.revision; hub keeps highest
  created_at   BIGINT      NOT NULL,           -- epoch ms
  revoked_at   BIGINT,
  revoked_reason TEXT
);

-- device_tokens: only the SHA-256 hex digest is stored, never the raw token.
CREATE TABLE IF NOT EXISTS device_tokens (
  id           TEXT        PRIMARY KEY,
  device_id    TEXT        NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  role         TEXT        NOT NULL CHECK (role IN ('device','client')),
  hash         TEXT        NOT NULL UNIQUE CHECK (char_length(hash) = 64), -- SHA-256 hex
  prefix       TEXT        NOT NULL CHECK (char_length(prefix) BETWEEN 4 AND 20), -- for logs only
  issued_at    BIGINT      NOT NULL,
  expires_at   BIGINT,
  last_used_at BIGINT,
  revoked_at   BIGINT,
  revoked_reason TEXT
);
CREATE INDEX IF NOT EXISTS device_tokens_device_id ON device_tokens(device_id);

-- pairing_codes: single-use, TTL, stored hashed.
CREATE TABLE IF NOT EXISTS pairing_codes (
  id           TEXT        PRIMARY KEY,
  hash         TEXT        NOT NULL UNIQUE CHECK (char_length(hash) = 64),
  prefix       TEXT        NOT NULL CHECK (char_length(prefix) BETWEEN 4 AND 20),
  role         TEXT        NOT NULL CHECK (role IN ('device','client')), -- role of the token it will mint
  created_by   TEXT        REFERENCES devices(id) ON DELETE SET NULL, -- null = admin token
  created_at   BIGINT      NOT NULL,
  expires_at   BIGINT      NOT NULL,
  used_at      BIGINT,
  used_by_device TEXT      REFERENCES devices(id) ON DELETE SET NULL,
  label        TEXT        CHECK (char_length(label) <= 200)
);
CREATE INDEX IF NOT EXISTS pairing_codes_expires ON pairing_codes(expires_at);
