-- Phase 2B (0.2.0) Git Worktree Allocation Saga & Session Workspace Bindings.
-- Numbering discipline: 0093–0099 reserved exclusively for v0.1.x hotfixes; 0.2.0 starts at 0100.
-- Every DDL statement is idempotent so re-runs and partial replays are safe.

-- 1. Durable Worktree Allocation Saga state machine (`preparing` -> `ready` | `failed` -> `releasing` -> `released`).
CREATE TABLE IF NOT EXISTS workspace_allocations (
  id                    TEXT PRIMARY KEY,
  project_id            TEXT,
  device_id             TEXT NOT NULL,
  plugin_id             TEXT NOT NULL,
  repo_root             TEXT NOT NULL,
  git_common_dir        TEXT,
  worktree_path         TEXT NOT NULL,
  branch_name           TEXT NOT NULL,
  base_ref              TEXT NOT NULL,
  fork_policy           TEXT NOT NULL DEFAULT 'clone'
                        CHECK (fork_policy IN ('clone', 'share', 'deny')),
  dirty_fork_stash_sha  TEXT,
  refcount              INTEGER NOT NULL DEFAULT 0 CHECK (refcount >= 0),
  status                TEXT NOT NULL DEFAULT 'preparing'
                        CHECK (status IN ('preparing', 'ready', 'failed', 'releasing', 'released')),
  error_code            TEXT,
  error_message         TEXT,
  meta_json             JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL,
  released_at           BIGINT
);

CREATE INDEX IF NOT EXISTS idx_workspace_allocations_project_status
  ON workspace_allocations (project_id, status)
  WHERE project_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workspace_allocations_device_status
  ON workspace_allocations (device_id, status);

CREATE INDEX IF NOT EXISTS idx_workspace_allocations_plugin_status
  ON workspace_allocations (plugin_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_allocations_active_path
  ON workspace_allocations (device_id, worktree_path)
  WHERE status IN ('preparing', 'ready', 'releasing');

-- 2. Active & historical bindings between platform sessions and allocated worktrees.
CREATE TABLE IF NOT EXISTS session_workspace_bindings (
  session_id     TEXT NOT NULL,
  allocation_id  TEXT NOT NULL REFERENCES workspace_allocations(id) ON DELETE CASCADE,
  device_id      TEXT NOT NULL,
  effective_cwd  TEXT NOT NULL,
  locked_cwd     BOOLEAN NOT NULL DEFAULT TRUE,
  bound_at       BIGINT NOT NULL,
  released_at    BIGINT,
  PRIMARY KEY (session_id, allocation_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_session_workspace_bindings_active_session
  ON session_workspace_bindings (session_id)
  WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_session_workspace_bindings_allocation_active
  ON session_workspace_bindings (allocation_id)
  WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_session_workspace_bindings_device_active
  ON session_workspace_bindings (device_id)
  WHERE released_at IS NULL;
