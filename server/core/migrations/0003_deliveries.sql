-- Migration 0003: delivery ledger (hub -> device node.session.send, idempotent by clientMessageId; 'unknown' is never re-sent).
CREATE TABLE IF NOT EXISTS deliveries (
  session_id        TEXT   NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  client_message_id TEXT   NOT NULL,
  input_id          TEXT   NOT NULL,
  params_hash       TEXT   NOT NULL,
  status            TEXT   NOT NULL CHECK (status IN ('sending','landed','rejected','unknown','failed')),
  result            JSONB,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  PRIMARY KEY (session_id, client_message_id)
);

-- Replay cache for requests carrying an idempotencyKey (same key + same params => first response replayed; different params => E_CONFLICT).
-- Responses of secret-bearing methods (core.pairing.create) are never stored: `response` is NULL and a replay answers E_CONFLICT.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  device_id    TEXT   NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  key          TEXT   NOT NULL,
  method       TEXT   NOT NULL,
  params_hash  TEXT   NOT NULL,
  response     JSONB,
  created_at   BIGINT NOT NULL,
  PRIMARY KEY (device_id, key)
);
CREATE INDEX IF NOT EXISTS idempotency_created ON idempotency_keys(created_at);
