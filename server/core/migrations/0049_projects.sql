-- Project Mechanism (v2.1): projects table + incremental extensions to sessions,
-- session_digest_head, device_tokens, chief_wakes, and agent_dispatch_receipts.

CREATE TABLE IF NOT EXISTS projects (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  slug               TEXT NOT NULL UNIQUE CHECK (char_length(slug) BETWEEN 1 AND 160),
  description        TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  device_id          TEXT NOT NULL REFERENCES devices(id),
  root_path          TEXT NOT NULL CHECK (char_length(root_path) >= 1),
  doc_path           TEXT,
  bot_agent_id       TEXT,
  bot_device_id      TEXT,
  bot_session_id     TEXT,
  default_agent_id   TEXT,
  default_permission TEXT NOT NULL DEFAULT 'write' CHECK (default_permission IN ('read', 'write', 'full')),
  default_model      TEXT,
  default_effort     TEXT,
  routing_hint       TEXT NOT NULL DEFAULT '',
  autonomy_mode      TEXT NOT NULL DEFAULT 'auto_low_risk' CHECK (autonomy_mode IN ('ask_all', 'auto_low_risk', 'auto_all')),
  status_summary     TEXT NOT NULL DEFAULT '',
  status_meta        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  archived_at        BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS projects_device_root_active_uniq
  ON projects (device_id, (CASE WHEN root_path ~ '^([A-Za-z]:/|//)' THEN lower(root_path) ELSE root_path END))
  WHERE status <> 'archived';

CREATE INDEX IF NOT EXISTS projects_status_idx
  ON projects (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS projects_bot_agent_idx
  ON projects (bot_agent_id) WHERE bot_agent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS projects_doc_path_idx
  ON projects (doc_path) WHERE doc_path IS NOT NULL;

-- sessions: project ownership + pinning ('auto' | 'manual' | 'detached')
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS project_pin TEXT NOT NULL DEFAULT 'auto'
  CHECK (project_pin IN ('auto', 'manual', 'detached'));

CREATE INDEX IF NOT EXISTS sessions_project_state_last_idx
  ON sessions (project_id, state, last_at DESC);

-- session_digest_head: synchronous project_id mirror for board/digest queries
ALTER TABLE session_digest_head
  ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS session_digest_head_project_idx
  ON session_digest_head (project_id) WHERE project_id IS NOT NULL;

-- device_tokens: project-scoped agent token isolation
ALTER TABLE device_tokens
  ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS device_tokens_project_idx
  ON device_tokens (project_id) WHERE project_id IS NOT NULL;

-- chief_wakes: target_agent_id isolation (NULL = Anywhere/Chief, non-null = Project Bot)
ALTER TABLE chief_wakes
  ADD COLUMN IF NOT EXISTS target_agent_id TEXT;

CREATE INDEX IF NOT EXISTS chief_wakes_target_pending_idx
  ON chief_wakes (target_agent_id, status, available_at, priority DESC, id);

-- agent_dispatch_receipts: support reply_to = 'bot', project_id, and dispatch_depth
DO $$
DECLARE cname text;
BEGIN
  FOR cname IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'agent_dispatch_receipts'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%reply_to%'
  LOOP
    EXECUTE format('ALTER TABLE agent_dispatch_receipts DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE agent_dispatch_receipts
  ADD CONSTRAINT agent_dispatch_receipts_reply_to_check
  CHECK (reply_to IN ('chief', 'bot', 'user'));

ALTER TABLE agent_dispatch_receipts
  ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;

ALTER TABLE agent_dispatch_receipts
  ADD COLUMN IF NOT EXISTS dispatch_depth INTEGER NOT NULL DEFAULT 0
  CHECK (dispatch_depth >= 0);

CREATE INDEX IF NOT EXISTS agent_dispatch_project_idx
  ON agent_dispatch_receipts (project_id, completed_at) WHERE project_id IS NOT NULL;
