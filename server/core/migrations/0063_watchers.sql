-- Migration 0063: Server-managed conditional self-wake watchers and run observability log.
-- Watchers execute inside Core's capability-restricted sandbox (read-only public HTTPS GET only;
-- no outbound messaging, no payments, no destructive operations, no internal SSRF, no data exfiltration)
-- and enqueue durable wakes (`watcher_triggered` / `watcher_failed`) through `chief_wakes`.

CREATE TABLE IF NOT EXISTS watchers (
  id                   TEXT    PRIMARY KEY,
  name                 TEXT    NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  enabled              BOOLEAN NOT NULL DEFAULT true,
  target_agent_id      TEXT,
  every_minutes        INTEGER NOT NULL CHECK (every_minutes BETWEEN 1 AND 10080),
  cooldown_minutes     INTEGER NOT NULL DEFAULT 60 CHECK (cooldown_minutes BETWEEN 1 AND 10080),
  max_wakes_per_day    INTEGER NOT NULL DEFAULT 5 CHECK (max_wakes_per_day BETWEEN 1 AND 24),
  priority             INTEGER NOT NULL DEFAULT 82 CHECK (priority BETWEEN 0 AND 100),
  quiet_bypass         BOOLEAN NOT NULL DEFAULT false,
  evaluator_kind       TEXT    NOT NULL CHECK (evaluator_kind IN ('script', 'json_threshold', 'regex_match', 'trigger_only')),
  config               JSONB   NOT NULL DEFAULT '{}'::jsonb,
  state                JSONB   NOT NULL DEFAULT '{}'::jsonb,
  trigger_secret_hash  TEXT,
  last_checked_at      BIGINT,
  next_check_at        BIGINT,
  last_woke_at         BIGINT,
  last_dedupe_key      TEXT,
  last_status          TEXT    NOT NULL DEFAULT 'idle' CHECK (last_status IN ('idle', 'ok_silent', 'woke', 'suppressed', 'error', 'policy_blocked', 'paused_auto')),
  last_summary         TEXT,
  last_error           TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_by           TEXT    NOT NULL DEFAULT 'chief',
  created_at           BIGINT  NOT NULL,
  updated_at           BIGINT  NOT NULL
);

CREATE INDEX IF NOT EXISTS watchers_due_idx ON watchers(enabled, next_check_at) WHERE enabled = true;

CREATE TABLE IF NOT EXISTS watcher_runs (
  id             BIGSERIAL PRIMARY KEY,
  watcher_id     TEXT      NOT NULL REFERENCES watchers(id) ON DELETE CASCADE,
  trigger_source TEXT      NOT NULL CHECK (trigger_source IN ('schedule', 'manual', 'dry_run', 'external_trigger')),
  outcome        TEXT      NOT NULL CHECK (outcome IN ('ok_silent', 'woke', 'suppressed', 'error', 'policy_blocked')),
  woke           BOOLEAN   NOT NULL DEFAULT false,
  wake_id        BIGINT,
  summary        TEXT,
  error_code     TEXT,
  error_message  TEXT,
  http_requests  INTEGER   NOT NULL DEFAULT 0,
  duration_ms    INTEGER   NOT NULL DEFAULT 0,
  details        JSONB     NOT NULL DEFAULT '{}'::jsonb,
  created_at     BIGINT    NOT NULL
);

CREATE INDEX IF NOT EXISTS watcher_runs_watcher_created_idx ON watcher_runs(watcher_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS watcher_runs_woke_created_idx ON watcher_runs(created_at DESC) WHERE woke = true;
