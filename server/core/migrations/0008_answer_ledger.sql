-- Migration 0008: answer idempotency ledger (POST /api/v1/sessions/:id/answers).
-- Each row tracks one answer attempt: same idempotencyKey + same params => first response replayed; same key different params => E_CONFLICT.
-- Status mirrors the deliver ledger: 'sending' -> 'acked' | 'unknown'.
CREATE TABLE IF NOT EXISTS answer_ledger (
  session_id        TEXT   NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  idempotency_key   TEXT   NOT NULL,
  request_id        TEXT   NOT NULL,
  params_hash       TEXT   NOT NULL,
  status            TEXT   NOT NULL CHECK (status IN ('sending','acked','unknown')),
  result            JSONB,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  PRIMARY KEY (session_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS answer_ledger_created ON answer_ledger(created_at);
