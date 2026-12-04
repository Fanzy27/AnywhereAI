-- Migration 0070: daily token usage telemetry (system LLM calls + usage event index) & built-in bot custom rules.
-- Own work. Additive only.

-- 1) Fast partial index for querying `kind = 'usage'` session events by time range.
CREATE INDEX IF NOT EXISTS session_events_usage_received_at
  ON session_events(received_at DESC, session_id)
  WHERE kind = 'usage';

-- 2) Direct Core-side LLM token consumption ledger (e.g. digest/memory AI summarizer calls outside session_events).
CREATE TABLE IF NOT EXISTS system_token_usage (
  id           BIGSERIAL PRIMARY KEY,
  occurred_at  BIGINT    NOT NULL,
  source       TEXT      NOT NULL CHECK (char_length(source) BETWEEN 1 AND 64),
  model        TEXT      CHECK (model IS NULL OR char_length(model) <= 200),
  tokens_in    BIGINT    NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out   BIGINT    NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cache_read   BIGINT    NOT NULL DEFAULT 0 CHECK (cache_read >= 0),
  cache_write  BIGINT    NOT NULL DEFAULT 0 CHECK (cache_write >= 0),
  reasoning    BIGINT    NOT NULL DEFAULT 0 CHECK (reasoning >= 0),
  session_id   TEXT
);
CREATE INDEX IF NOT EXISTS system_token_usage_occurred_at
  ON system_token_usage(occurred_at DESC);

-- 3) User-configured custom prompt rules for built-in background bots (信息源Bot / 简报Bot).
CREATE TABLE IF NOT EXISTS builtin_bot_rules (
  bot_key      TEXT      PRIMARY KEY CHECK (bot_key IN ('monitor', 'reporter')),
  enabled      BOOLEAN   NOT NULL DEFAULT true,
  prompt       TEXT      NOT NULL DEFAULT '' CHECK (char_length(prompt) <= 8000),
  updated_at   BIGINT    NOT NULL,
  updated_by   TEXT      CHECK (updated_by IS NULL OR char_length(updated_by) <= 200)
);
