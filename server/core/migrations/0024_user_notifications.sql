-- P0-4 durable user notifications (proactive results, reminders, digests). The Web notification center reads these;
-- an app that was closed still sees them on next open.
CREATE TABLE IF NOT EXISTS user_notifications (
  id          BIGSERIAL PRIMARY KEY,
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL CHECK (char_length(title) <= 500),
  body        TEXT NOT NULL CHECK (char_length(body) <= 4000),
  ref         TEXT,
  priority    INTEGER NOT NULL DEFAULT 50,
  agent_id    TEXT,
  created_at  BIGINT NOT NULL,
  read_at     BIGINT,
  dismissed_at BIGINT,
  expires_at  BIGINT
);
CREATE INDEX IF NOT EXISTS user_notifications_unread ON user_notifications(read_at, created_at DESC);
