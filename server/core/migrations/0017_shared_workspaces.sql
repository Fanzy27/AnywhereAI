-- User decision: many agents/sessions may write in the same workspace.
-- Grants are session-scoped; releasing one never changes another session.
DROP INDEX IF EXISTS leases_one_active;
CREATE UNIQUE INDEX IF NOT EXISTS leases_one_active_session ON leases(session_id,cwd) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS leases_workspace_active ON leases(device_id,cwd) WHERE released_at IS NULL;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS no_project BOOLEAN NOT NULL DEFAULT FALSE;
