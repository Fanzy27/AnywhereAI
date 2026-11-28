-- Migration 0039: Background Web Push (VAPID config, subscriptions, dedupe)
CREATE TABLE IF NOT EXISTS push_config (
  id                TEXT   PRIMARY KEY DEFAULT 'default',
  vapid_public_key  TEXT   NOT NULL,
  vapid_private_key TEXT   NOT NULL,
  subject           TEXT   NOT NULL DEFAULT 'mailto:noreply@anywhereai.local',
  created_at        BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id              TEXT    PRIMARY KEY,
  device_id       TEXT    REFERENCES devices(id) ON DELETE SET NULL,
  endpoint        TEXT    NOT NULL UNIQUE,
  p256dh          TEXT    NOT NULL,
  auth            TEXT    NOT NULL,
  user_agent      TEXT,
  label           TEXT,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  kinds           JSONB   NOT NULL DEFAULT '{}'::jsonb,
  quiet_override  JSONB,
  last_pushed_at  BIGINT,
  last_error      TEXT,
  failure_count   INTEGER NOT NULL DEFAULT 0,
  created_at      BIGINT  NOT NULL,
  updated_at      BIGINT  NOT NULL
);
CREATE INDEX IF NOT EXISTS push_subscriptions_enabled_idx ON push_subscriptions(enabled);

CREATE TABLE IF NOT EXISTS push_dedupe (
  dedupe_key  TEXT   PRIMARY KEY,
  created_at  BIGINT NOT NULL,
  expires_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS push_dedupe_expires_idx ON push_dedupe(expires_at);
