-- Periodic report workers (2026-11-28):
-- Dedicated worker sessions for daily (shared across morning_brief / evening_brief / daily_digest of the same day),
-- weekly (weekly_review), and monthly (monthly_review) reports, plus run/handoff history for read-only drawer & doc backlinks.

CREATE TABLE IF NOT EXISTS report_worker_sessions (
  scope_key         TEXT PRIMARY KEY,
  scope_kind        TEXT NOT NULL CHECK (scope_kind IN ('daily', 'weekly', 'monthly')),
  period_label      TEXT NOT NULL,
  timezone          TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  state             TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived', 'failed')),
  reports_included  JSONB NOT NULL DEFAULT '[]'::jsonb,
  target_doc_path   TEXT,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  archived_at       BIGINT
);

CREATE INDEX IF NOT EXISTS idx_report_worker_sessions_doc
  ON report_worker_sessions(target_doc_path)
  WHERE target_doc_path IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_report_worker_sessions_state
  ON report_worker_sessions(state, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_report_worker_sessions_session
  ON report_worker_sessions(session_id);

CREATE TABLE IF NOT EXISTS periodic_report_runs (
  id                TEXT PRIMARY KEY,
  scope_key         TEXT NOT NULL,
  report_kind       TEXT NOT NULL CHECK (report_kind IN ('morning_brief', 'evening_brief', 'daily_digest', 'weekly_review', 'monthly_review')),
  period_key        TEXT NOT NULL,
  dedupe_key        TEXT NOT NULL UNIQUE,
  worker_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  state             TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'delivered', 'failed')),
  headline          TEXT,
  handoff_markdown  TEXT,
  docs_updated      JSONB NOT NULL DEFAULT '[]'::jsonb,
  meta              JSONB NOT NULL DEFAULT '{}'::jsonb,
  nudge_sent        BOOLEAN NOT NULL DEFAULT FALSE,
  error             TEXT,
  started_at        BIGINT NOT NULL,
  delivered_at      BIGINT,
  updated_at        BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_periodic_report_runs_scope
  ON periodic_report_runs(scope_key, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_periodic_report_runs_session
  ON periodic_report_runs(worker_session_id)
  WHERE worker_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_periodic_report_runs_state
  ON periodic_report_runs(state, started_at ASC);

-- Relax chief_wakes text length constraint from 12,000 to 32,000 so rich periodic report handoffs are never truncated.
ALTER TABLE chief_wakes DROP CONSTRAINT IF EXISTS chief_wakes_text_check;
ALTER TABLE chief_wakes ADD CONSTRAINT chief_wakes_text_check CHECK (char_length(text) <= 32000);
