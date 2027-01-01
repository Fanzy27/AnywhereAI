-- Migration 0107: preserve historical session token usage when sessions are permanently deleted.
-- Own work. Additive only; intentionally zero foreign keys so session, device, project, or bot
-- deletions never erase past daily token consumption ledgers.

CREATE TABLE IF NOT EXISTS deleted_session_token_usage (
  id              BIGSERIAL PRIMARY KEY,
  occurred_at     BIGINT    NOT NULL,
  session_id      TEXT      NOT NULL,
  seq             BIGINT    NOT NULL DEFAULT 0,
  bot_id          TEXT,
  agent_id        TEXT      NOT NULL,
  device_id       TEXT,
  worker          BOOLEAN   NOT NULL DEFAULT false,
  executor_kind   TEXT,
  project_id      TEXT,
  usage_payload   JSONB     NOT NULL
);

CREATE INDEX IF NOT EXISTS deleted_session_token_usage_occurred_at
  ON deleted_session_token_usage (occurred_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS deleted_session_token_usage_session_seq_uq
  ON deleted_session_token_usage (session_id, seq);
