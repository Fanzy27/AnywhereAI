-- Reminders (2026-11-23): server-owned, durable, time-based alerts for the personal agent.
-- They are deliberately separate from calendar documents: a reminder is a notification promise, not a Markdown document.
CREATE TABLE IF NOT EXISTS reminders (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 500),
  body        TEXT NOT NULL DEFAULT '' CHECK (char_length(body) <= 4000),
  due_at      BIGINT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'fired', 'cancelled')),
  created_at  BIGINT NOT NULL,
  fired_at    BIGINT,
  ack_at      BIGINT,
  session_id  TEXT,
  agent_id    TEXT,
  device_id   TEXT
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders(status, due_at);
CREATE INDEX IF NOT EXISTS reminders_created ON reminders(created_at DESC);
