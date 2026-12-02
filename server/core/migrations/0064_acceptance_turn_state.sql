-- Acceptance / blocker card conversational turn state + configurable no-reply timeout.
-- Tracks whether a pending inbox card currently needs user action (`needs_user`),
-- is waiting on the assistant after a user reply (`waiting_agent`), or was re-activated
-- once after waiting past the configured timeout (`stale_no_reply`).
-- Server-authoritative `last_read_at` syncs reminder read state across devices.

ALTER TABLE acceptances
  ADD COLUMN IF NOT EXISTS turn_state TEXT NOT NULL DEFAULT 'needs_user'
    CHECK (turn_state IN ('needs_user', 'waiting_agent', 'stale_no_reply')),
  ADD COLUMN IF NOT EXISTS user_replied_at BIGINT,
  ADD COLUMN IF NOT EXISTS stale_notified_at BIGINT,
  ADD COLUMN IF NOT EXISTS last_read_at BIGINT;

CREATE INDEX IF NOT EXISTS acceptances_waiting_stale_idx
  ON acceptances (user_replied_at)
  WHERE status = 'pending' AND turn_state = 'waiting_agent' AND stale_notified_at IS NULL;

ALTER TABLE proactivity_settings
  ADD COLUMN IF NOT EXISTS acceptance_reply_timeout_hours INTEGER NOT NULL DEFAULT 4
    CHECK (acceptance_reply_timeout_hours >= 1 AND acceptance_reply_timeout_hours <= 24);
