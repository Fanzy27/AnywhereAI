-- P2-1: user-defined proactive rules (schedule / doc_change / event). Core is the single source of truth; the
-- scheduler evaluates time rules and the event/document producers evaluate the rest. A rule can only ask for a wake /
-- notification; it never edits documents directly (those still go through docs commit/approval).
CREATE TABLE IF NOT EXISTS proactive_rules (
  id            TEXT PRIMARY KEY,
  enabled       BOOLEAN NOT NULL DEFAULT true,
  name          TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  trigger_kind  TEXT NOT NULL CHECK (trigger_kind IN ('schedule', 'doc_change', 'event')),
  condition     JSONB NOT NULL DEFAULT '{}'::jsonb,
  action        JSONB NOT NULL DEFAULT '{"kind":"wake"}'::jsonb,
  quiet         BOOLEAN NOT NULL DEFAULT false,
  priority      INTEGER NOT NULL DEFAULT 60 CHECK (priority BETWEEN 0 AND 100),
  last_fired_at BIGINT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);
-- The scheduler only scans enabled rules; last_fired_at suppresses a second fire for the same scheduled instant.
CREATE INDEX IF NOT EXISTS proactive_rules_enabled_last_fired ON proactive_rules(enabled, last_fired_at);
