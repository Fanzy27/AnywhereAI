-- Migration 0083: Human-AI Collaboration, Unified Work Orders, Single-Card Uniqueness,
-- Human-Stop Hard Halt, Human Lease, 3-Tier Code Write Policy & Baseline Collab Metrics (v4).
-- Idempotent and additive.

-- 1. tasks: add paused_by_human state + unified work-order columns
DO $$
DECLARE cname text;
BEGIN
  FOR cname IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'tasks'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%state%'
  LOOP
    EXECUTE format('ALTER TABLE tasks DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE tasks
  ADD CONSTRAINT tasks_state_check
  CHECK (state IN ('queued','running','paused','paused_by_human','manual','waiting_user','waiting_device','review','done','failed','cancelled'));

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS owner_agent_id TEXT,
  ADD COLUMN IF NOT EXISTS parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS origin_session_id TEXT,
  ADD COLUMN IF NOT EXISTS intent TEXT NOT NULL DEFAULT 'execute',
  ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS human_stopped_at BIGINT;

DO $$
DECLARE cname text;
BEGIN
  FOR cname IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'tasks'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%intent%'
  LOOP
    EXECUTE format('ALTER TABLE tasks DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE tasks
  ADD CONSTRAINT tasks_intent_check
  CHECK (intent IN ('execute', 'query', 'sync'));

CREATE INDEX IF NOT EXISTS tasks_parent_idx ON tasks (parent_task_id) WHERE parent_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_owner_state_idx ON tasks (owner_agent_id, state) WHERE owner_agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_project_state_idx ON tasks (project_id, state, updated_at DESC) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_origin_session_idx ON tasks (origin_session_id) WHERE origin_session_id IS NOT NULL;

-- 2. acceptances: extend turn_state ('drafting', 'reworking') + diff_snapshot, liveness & user lock columns
DO $$
DECLARE cname text;
BEGIN
  FOR cname IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'acceptances'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%turn_state%'
  LOOP
    EXECUTE format('ALTER TABLE acceptances DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE acceptances
  ADD CONSTRAINT acceptances_turn_state_check
  CHECK (turn_state IN ('drafting', 'needs_user', 'waiting_agent', 'reworking', 'stale_no_reply'));

ALTER TABLE acceptances
  ADD COLUMN IF NOT EXISTS no_deliverables_reason TEXT,
  ADD COLUMN IF NOT EXISTS diff_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS draft_fallback_at BIGINT,
  ADD COLUMN IF NOT EXISTS user_locked_at BIGINT,
  ADD COLUMN IF NOT EXISTS rework_started_at BIGINT,
  ADD COLUMN IF NOT EXISTS liveness_state TEXT,
  ADD COLUMN IF NOT EXISTS liveness_detail TEXT,
  ADD COLUMN IF NOT EXISTS liveness_checked_at BIGINT;

DO $$
DECLARE cname text;
BEGIN
  FOR cname IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'acceptances'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%liveness_state%'
  LOOP
    EXECUTE format('ALTER TABLE acceptances DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE acceptances
  ADD CONSTRAINT acceptances_liveness_state_check
  CHECK (liveness_state IS NULL OR liveness_state IN ('ok', 'dispatch_error', 'stalled_silent'));

CREATE INDEX IF NOT EXISTS acceptances_drafting_idx
  ON acceptances (created_at ASC)
  WHERE status = 'pending' AND turn_state = 'drafting';

CREATE INDEX IF NOT EXISTS acceptances_reworking_idx
  ON acceptances (COALESCE(rework_started_at, user_replied_at, updated_at))
  WHERE status = 'pending' AND turn_state IN ('waiting_agent', 'reworking');

-- 3. acceptance_tickets: N:M join table with partial unique index enforcing at most ONE pending card per ticket_id
CREATE TABLE IF NOT EXISTS acceptance_tickets (
  acceptance_id TEXT NOT NULL REFERENCES acceptances(id) ON DELETE CASCADE,
  ticket_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  is_pending    BOOLEAN NOT NULL DEFAULT true,
  created_at    BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM now()) * 1000)::bigint,
  PRIMARY KEY (acceptance_id, ticket_id)
);

CREATE INDEX IF NOT EXISTS acceptance_tickets_ticket_idx ON acceptance_tickets (ticket_id);

-- Safely deduplicate any pre-existing duplicate pending acceptance cards sharing the same task_id
-- before creating the partial unique index.
WITH ranked AS (
  SELECT id, task_id,
         ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, id DESC) AS rn
    FROM acceptances
   WHERE status = 'pending' AND COALESCE(card_kind, 'acceptance') = 'acceptance' AND task_id IS NOT NULL
)
UPDATE acceptances a
   SET status = 'rejected',
       reason = COALESCE(NULLIF(a.reason, ''), 'merged_duplicate_pending_card'),
       decided_by = COALESCE(a.decided_by, 'system'),
       decided_at = COALESCE(a.decided_at, (EXTRACT(EPOCH FROM now()) * 1000)::bigint),
       updated_at = (EXTRACT(EPOCH FROM now()) * 1000)::bigint
  FROM ranked r
 WHERE a.id = r.id AND r.rn > 1;

INSERT INTO acceptance_tickets (acceptance_id, ticket_id, is_pending, created_at)
SELECT a.id, a.task_id, (a.status = 'pending'), a.created_at
  FROM acceptances a
  JOIN tasks t ON t.id = a.task_id
 WHERE COALESCE(a.card_kind, 'acceptance') = 'acceptance'
ON CONFLICT (acceptance_id, ticket_id) DO UPDATE SET is_pending = EXCLUDED.is_pending;

CREATE UNIQUE INDEX IF NOT EXISTS acceptance_tickets_pending_ticket_uniq
  ON acceptance_tickets (ticket_id)
  WHERE is_pending = true;

CREATE OR REPLACE FUNCTION sync_acceptance_tickets_pending() RETURNS trigger AS $$
BEGIN
  UPDATE acceptance_tickets
     SET is_pending = (NEW.status = 'pending')
   WHERE acceptance_id = NEW.id;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS acceptances_sync_tickets_pending_trg ON acceptances;
CREATE TRIGGER acceptances_sync_tickets_pending_trg
  AFTER UPDATE OF status ON acceptances
  FOR EACH ROW EXECUTE FUNCTION sync_acceptance_tickets_pending();

-- 4. sessions: human presence, human soft lease & human-stop timestamp
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS last_human_turn_at BIGINT,
  ADD COLUMN IF NOT EXISTS human_lease_until BIGINT,
  ADD COLUMN IF NOT EXISTS human_presence_mode TEXT,
  ADD COLUMN IF NOT EXISTS last_human_stopped_at BIGINT;

DO $$
DECLARE cname text;
BEGIN
  FOR cname IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'sessions'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%human_presence_mode%'
  LOOP
    EXECUTE format('ALTER TABLE sessions DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE sessions
  ADD CONSTRAINT sessions_human_presence_mode_check
  CHECK (human_presence_mode IS NULL OR human_presence_mode IN ('observer', 'active'));

CREATE INDEX IF NOT EXISTS sessions_human_lease_idx
  ON sessions (human_lease_until)
  WHERE human_lease_until IS NOT NULL;

-- 5. agent_dispatch_receipts: stopped_by, deliverables_json, intent, fulfillment_nudged_at
ALTER TABLE agent_dispatch_receipts
  ADD COLUMN IF NOT EXISTS stopped_by TEXT,
  ADD COLUMN IF NOT EXISTS deliverables_json JSONB,
  ADD COLUMN IF NOT EXISTS intent TEXT,
  ADD COLUMN IF NOT EXISTS fulfillment_nudged_at BIGINT;

DO $$
DECLARE cname text;
BEGIN
  FOR cname IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'agent_dispatch_receipts'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%stopped_by%'
  LOOP
    EXECUTE format('ALTER TABLE agent_dispatch_receipts DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE agent_dispatch_receipts
  ADD CONSTRAINT agent_dispatch_receipts_stopped_by_check
  CHECK (stopped_by IS NULL OR stopped_by IN ('human', 'bot', 'system'));

-- 6. projects: 3-tier manager write policy (default: vault_only)
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS code_write_policy TEXT NOT NULL DEFAULT 'vault_only';

DO $$
DECLARE cname text;
BEGIN
  FOR cname IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'projects'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%code_write_policy%'
  LOOP
    EXECUTE format('ALTER TABLE projects DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE projects
  ADD CONSTRAINT projects_code_write_policy_check
  CHECK (code_write_policy IN ('vault_only', 'repo_markdown', 'project_code'));

-- 7. human_lease_wait_queue: visible deferred Bot write tasks waiting on active human lease
CREATE TABLE IF NOT EXISTS human_lease_wait_queue (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  project_id  TEXT REFERENCES projects(id) ON DELETE SET NULL,
  task_id     TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  actor       TEXT NOT NULL,
  request_id  TEXT NOT NULL,
  title       TEXT NOT NULL,
  message     TEXT NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  status      TEXT NOT NULL DEFAULT 'waiting_human_lease'
                CHECK (status IN ('waiting_human_lease', 'dispatched', 'cancelled')),
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS human_lease_wait_queue_session_idx
  ON human_lease_wait_queue (session_id, status, created_at ASC);

CREATE INDEX IF NOT EXISTS human_lease_wait_queue_project_idx
  ON human_lease_wait_queue (project_id, status, created_at ASC)
  WHERE project_id IS NOT NULL;

-- 8. collab_metrics: structured audit log for the 6 baseline collaboration metrics (v4 §3)
CREATE TABLE IF NOT EXISTS collab_metrics (
  id          BIGSERIAL PRIMARY KEY,
  metric      TEXT NOT NULL,
  project_id  TEXT,
  task_id     TEXT,
  session_id  TEXT,
  card_id     TEXT,
  actor       TEXT,
  value       DOUBLE PRECISION NOT NULL DEFAULT 1,
  meta        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS collab_metrics_metric_created_idx
  ON collab_metrics (metric, created_at DESC);

CREATE INDEX IF NOT EXISTS collab_metrics_project_idx
  ON collab_metrics (project_id, created_at DESC)
  WHERE project_id IS NOT NULL;
