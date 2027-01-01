-- 0104_daily_sql_ssot_phase3.sql
-- Phase 3 Official Plugin `anywhere.daily` SQL Single SSOT (`design-final.md` §6.2 & §6.2.1).
-- Numbered strictly in the 0100+ range reserved for `v0.2.0-*` (0093-0099 stay reserved for v0.1.x hotfixes).

CREATE TABLE IF NOT EXISTS daily_todos (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'todo' CHECK (state IN ('todo', 'doing', 'waiting', 'blocked', 'done', 'cancelled')),
  done BOOLEAN NOT NULL DEFAULT FALSE,
  priority TEXT CHECK (priority IS NULL OR priority IN ('p0', 'p1', 'p2', 'p3')),
  due_date TEXT,
  project_id TEXT,
  parent_id TEXT,
  recur TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'public' CHECK (sensitivity IN ('public', 'private', 'sealed')),
  source_doc_path TEXT,
  detail_doc_path TEXT,
  active_session_id TEXT,
  task_id TEXT,
  launch_json JSONB,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NOT NULL DEFAULT 'human',
  completed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS daily_todos_state_due_idx
  ON daily_todos (state, due_date);
CREATE INDEX IF NOT EXISTS daily_todos_project_idx
  ON daily_todos (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS daily_todos_sensitivity_idx
  ON daily_todos (sensitivity);
CREATE INDEX IF NOT EXISTS daily_todos_updated_idx
  ON daily_todos (updated_at DESC, id);

CREATE TABLE IF NOT EXISTS daily_todo_aliases (
  alias_id TEXT PRIMARY KEY,
  todo_id TEXT NOT NULL REFERENCES daily_todos(id) ON DELETE CASCADE,
  source_doc_path TEXT,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS daily_todo_aliases_todo_idx
  ON daily_todo_aliases (todo_id);

CREATE TABLE IF NOT EXISTS daily_events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT,
  all_day BOOLEAN NOT NULL DEFAULT FALSE,
  timezone TEXT,
  location TEXT,
  attendees_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  project_id TEXT,
  remind_minutes INTEGER,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'tentative', 'cancelled')),
  sensitivity TEXT NOT NULL DEFAULT 'public' CHECK (sensitivity IN ('public', 'private', 'sealed')),
  source_doc_path TEXT,
  legacy_event_id TEXT,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS daily_events_start_idx
  ON daily_events (start_at);
CREATE INDEX IF NOT EXISTS daily_events_project_idx
  ON daily_events (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS daily_events_sensitivity_idx
  ON daily_events (sensitivity);
CREATE UNIQUE INDEX IF NOT EXISTS daily_events_legacy_source_uniq
  ON daily_events (source_doc_path, legacy_event_id)
  WHERE source_doc_path IS NOT NULL AND legacy_event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS daily_oauth_tokens (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  account_id TEXT REFERENCES calendar_sync_accounts(id) ON DELETE CASCADE,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret_enc TEXT NOT NULL,
  expires_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS daily_oauth_tokens_provider_account_uniq
  ON daily_oauth_tokens (provider, account_id)
  WHERE account_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS daily_migration_state (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('pending', 'dry_run', 'migrated', 'reverted')),
  todos_imported INTEGER NOT NULL DEFAULT 0,
  aliases_created INTEGER NOT NULL DEFAULT 0,
  events_imported INTEGER NOT NULL DEFAULT 0,
  links_rebuilt INTEGER NOT NULL DEFAULT 0,
  changeset_id TEXT,
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  migrated_at BIGINT,
  updated_at BIGINT NOT NULL
);

-- Extend `calendar_event_links` & `calendar_sync_conflicts` to bind to SQL `daily_events` while
-- preserving full backward compatibility with pre-migration rows and zero duplicate pushes (§6.2.1 Step 3).
ALTER TABLE calendar_event_links
  ADD COLUMN IF NOT EXISTS daily_event_id TEXT REFERENCES daily_events(id) ON DELETE CASCADE;
ALTER TABLE calendar_event_links
  ADD COLUMN IF NOT EXISTS legacy_vault_path TEXT;

ALTER TABLE calendar_event_links
  DROP CONSTRAINT IF EXISTS calendar_event_links_vault_path_event_id_account_id_key;

CREATE UNIQUE INDEX IF NOT EXISTS calendar_event_links_daily_event_acct_uniq
  ON calendar_event_links (daily_event_id, account_id)
  WHERE daily_event_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS calendar_event_links_legacy_vault_acct_uniq
  ON calendar_event_links (vault_path, event_id, account_id)
  WHERE daily_event_id IS NULL;

ALTER TABLE calendar_sync_conflicts
  ADD COLUMN IF NOT EXISTS daily_event_id TEXT REFERENCES daily_events(id) ON DELETE SET NULL;
