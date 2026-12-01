-- Track non-agent background monitoring sub-mode and live background tasks per session (agent-agnostic).
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS working_mode TEXT NULL CHECK (working_mode IN ('monitoring')),
  ADD COLUMN IF NOT EXISTS background_tasks JSONB NOT NULL DEFAULT '[]'::jsonb;
