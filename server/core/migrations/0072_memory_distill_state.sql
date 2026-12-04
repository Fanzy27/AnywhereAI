-- Track durable state for nightly long-term memory distillation & expiry cleanup.
CREATE TABLE IF NOT EXISTS memory_distill_state (
  id TEXT PRIMARY KEY,
  last_run_date TEXT,
  last_run_at BIGINT,
  last_summary JSONB,
  updated_at BIGINT NOT NULL DEFAULT 0
);

INSERT INTO memory_distill_state(id, updated_at)
VALUES ('default', 0)
ON CONFLICT (id) DO NOTHING;
