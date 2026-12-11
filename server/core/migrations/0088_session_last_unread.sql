-- Authoritative timestamp of the latest user-facing unread-worthy reply or turn completion on a session.
-- Separated from `last_at` so startup metadata probes (`mode_changed` / `commands_updated`), silent
-- `[NO_REPLY]` / `[PASS]` bot wakes, dispatch receipts, and child/subagent events never trigger false unread dots.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_unread_at bigint NOT NULL DEFAULT 0;
