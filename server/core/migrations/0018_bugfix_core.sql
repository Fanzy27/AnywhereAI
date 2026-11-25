-- Migration 0018: core-side bugfix round (2026-11-22, bugfix-contract §3).
-- Own work.
--  * session titles get a provenance column: 'default' (placeholder ''), 'auto' (first user message), 'engine' (the CLI's own name), 'user' (renamed by hand).
--  * the model/effort a session runs with are hub-owned facts (chosen per session, forwarded to the device on open/configure).
--  * device presence moves from an in-memory Map to a durable table so the board / device_list are right after a restart, and the hub never
--    invents an offline->online flap for a device that simply was not seen since boot.

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS title_source TEXT NOT NULL DEFAULT 'default'
  CHECK (title_source IN ('default', 'auto', 'user', 'engine'));
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model  TEXT CHECK (model  IS NULL OR char_length(model)  <= 200);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS effort TEXT CHECK (effort IS NULL OR char_length(effort) <= 100);

-- Backfill provenance: the old device default was the literal 'New session'; real names came from discovery (engine) or the user (unknown => default).
UPDATE sessions SET title_source = 'default' WHERE title = 'New session';
UPDATE sessions SET title = '' WHERE title = 'New session';
UPDATE sessions SET title_source = 'engine' WHERE title_source = 'default' AND title <> '';

CREATE INDEX IF NOT EXISTS sessions_title_source ON sessions(title_source);

-- Durable device presence (one row per device). `revision` increases on every observed transition; `offline_since` is set when the link drops and
-- cleared when it comes back, so "offline for 3h" is a fact rather than "since this process started".
CREATE TABLE IF NOT EXISTS device_presence (
  device_id     TEXT    PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  state         TEXT    NOT NULL DEFAULT 'offline' CHECK (state IN ('online', 'intermittent', 'offline')),
  last_seen_at  BIGINT,
  offline_since BIGINT,
  revision      BIGINT  NOT NULL DEFAULT 0,
  meta          JSONB   NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS device_presence_state ON device_presence(state);

INSERT INTO device_presence(device_id, state, last_seen_at, offline_since, revision)
SELECT id, 'offline', NULL, NULL, 0 FROM devices
ON CONFLICT (device_id) DO NOTHING;
