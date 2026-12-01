-- First-class Inbox Acceptance Cards (Super Agent + Project Bot review_request & Gate-2 proposal delivery).
-- Additive only: relaxes acceptances.proposal_id to nullable so Super Agents / Project Bots can issue
-- standalone acceptance cards directly into the user inbox with rich human-readable context, criteria,
-- clickable links (project / session / docs), reply history, and owner routing for wake-on-action.

ALTER TABLE acceptances ALTER COLUMN proposal_id DROP NOT NULL;

ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS context TEXT;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS criteria JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS session_id TEXT;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS docs JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS owner_agent_id TEXT;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS owner_session_id TEXT;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS owner_name TEXT;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS replies JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS updated_at BIGINT;

CREATE UNIQUE INDEX IF NOT EXISTS acceptances_idempotency_uniq
  ON acceptances(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS acceptances_status_created_idx
  ON acceptances(status, created_at DESC);
CREATE INDEX IF NOT EXISTS acceptances_project_idx
  ON acceptances(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS acceptances_task_pending_idx
  ON acceptances(task_id) WHERE task_id IS NOT NULL AND status = 'pending';
