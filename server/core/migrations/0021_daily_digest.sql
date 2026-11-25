-- Daily digest automation: one user setting row. The Chief runtime polls `/api/v1/daily-digest/run`; Core decides whether
-- today's run is due (timezone-aware) and atomically claims it, so a restart/duplicate tick cannot generate two reports.
CREATE TABLE IF NOT EXISTS daily_digest_settings (
  id            TEXT PRIMARY KEY CHECK (id = 'default'),
  enabled       BOOLEAN NOT NULL DEFAULT false,
  local_time    TEXT NOT NULL DEFAULT '22:00' CHECK (local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  timezone      TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  last_run_date TEXT,
  updated_at    BIGINT NOT NULL
);
INSERT INTO daily_digest_settings (id, enabled, local_time, timezone, updated_at)
VALUES ('default', false, '22:00', 'Asia/Shanghai', 0)
ON CONFLICT (id) DO NOTHING;
