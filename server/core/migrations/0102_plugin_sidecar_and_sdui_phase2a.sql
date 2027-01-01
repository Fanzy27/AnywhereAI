-- Phase 2A (0.2.0) Out-of-Process Sidecar Placement, Isolated Plugin Storage, Bot Template Upgrades & Tool Call Audits.
-- Numbering discipline: 0093–0099 reserved exclusively for v0.1.x hotfixes; 0.2.0 starts at 0100.
-- Every DDL statement is idempotent so re-runs and partial replays are safe.

-- 1. Single-writer Sidecar placement & 3-Strike crash circuit breaker state (`plugin_placements`).
CREATE TABLE IF NOT EXISTS plugin_placements (
  plugin_id                TEXT PRIMARY KEY REFERENCES installed_plugins(plugin_id) ON DELETE CASCADE,
  state_scope              TEXT NOT NULL CHECK (state_scope IN ('hub_singleton', 'device_workspace')),
  placement_mode           TEXT NOT NULL DEFAULT 'server-unit'
                           CHECK (placement_mode IN ('server-unit', 'device-pinned', 'device-workspace', 'remote-http')),
  host_device_id           TEXT,
  endpoint                 TEXT,
  status                   TEXT NOT NULL DEFAULT 'stopped'
                           CHECK (status IN ('stopped', 'starting', 'ready', 'offline', 'suspended', 'error')),
  last_seen_at             BIGINT,
  suspended_until          BIGINT,
  suspend_reason           TEXT,
  crash_timestamps_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  local_exec_confirmed_at  BIGINT,
  local_exec_confirmed_by  TEXT,
  meta_json                JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at               BIGINT NOT NULL,
  updated_at               BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plugin_placements_scope_device
  ON plugin_placements (state_scope, host_device_id)
  WHERE host_device_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_plugin_placements_status
  ON plugin_placements (status);

-- 2. Managed isolated plugin storage (strict `plugin_id` tenant isolation; never shares tables across plugins).
CREATE TABLE IF NOT EXISTS plugin_kv_store (
  plugin_id    TEXT NOT NULL REFERENCES installed_plugins(plugin_id) ON DELETE CASCADE,
  key          TEXT NOT NULL,
  value_json   JSONB NOT NULL,
  sensitivity  TEXT NOT NULL DEFAULT 'public' CHECK (sensitivity IN ('public', 'private', 'sealed')),
  updated_at   BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, key)
);

CREATE INDEX IF NOT EXISTS idx_plugin_kv_store_plugin_updated
  ON plugin_kv_store (plugin_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS plugin_collections (
  plugin_id    TEXT NOT NULL REFERENCES installed_plugins(plugin_id) ON DELETE CASCADE,
  collection   TEXT NOT NULL,
  doc_id       TEXT NOT NULL,
  doc_json     JSONB NOT NULL,
  sensitivity  TEXT NOT NULL DEFAULT 'public' CHECK (sensitivity IN ('public', 'private', 'sealed')),
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, collection, doc_id)
);

CREATE INDEX IF NOT EXISTS idx_plugin_collections_plugin_col_updated
  ON plugin_collections (plugin_id, collection, updated_at DESC);

CREATE TABLE IF NOT EXISTS plugin_blobs (
  plugin_id         TEXT NOT NULL REFERENCES installed_plugins(plugin_id) ON DELETE CASCADE,
  blob_id           TEXT NOT NULL,
  mime_type         TEXT NOT NULL,
  size_bytes        BIGINT NOT NULL CHECK (size_bytes >= 0),
  sha256            TEXT NOT NULL,
  storage_rel_path  TEXT NOT NULL,
  sensitivity       TEXT NOT NULL DEFAULT 'public' CHECK (sensitivity IN ('public', 'private', 'sealed')),
  meta_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, blob_id)
);

CREATE INDEX IF NOT EXISTS idx_plugin_blobs_plugin_created
  ON plugin_blobs (plugin_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_plugin_blobs_plugin_sha256
  ON plugin_blobs (plugin_id, sha256);

-- 3. Bot template upgrade governance & three-way merge columns (`design-final.md` §3.3).
ALTER TABLE bots ADD COLUMN IF NOT EXISTS template_base_prompt TEXT;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS template_base_snapshot TEXT;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS user_prompt_mode TEXT NOT NULL DEFAULT 'append_rules';
ALTER TABLE bots ADD COLUMN IF NOT EXISTS user_rules_text TEXT;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS user_forked_prompt TEXT;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS user_tool_overrides JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS approved_template_version TEXT;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS pending_tool_approvals_json JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'bots_user_prompt_mode_check'
  ) THEN
    ALTER TABLE bots
      ADD CONSTRAINT bots_user_prompt_mode_check
      CHECK (user_prompt_mode IN ('append_rules', 'fork_override'));
  END IF;
END $$;

-- Extend `bots_execution_stance_check` to accept `scoped_mcp_only` (guarded on wire by `bot.templates.v1`).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'bots_execution_stance_check'
  ) THEN
    ALTER TABLE bots DROP CONSTRAINT bots_execution_stance_check;
  END IF;
  ALTER TABLE bots
    ADD CONSTRAINT bots_execution_stance_check
    CHECK (
      execution_stance IS NULL
      OR execution_stance IN ('delegate_only', 'hands_on', 'readonly_mcp', 'vault_mcp_only', 'scoped_mcp_only')
    );
END $$;

-- 4. Record real underlying plugin tool invocations (including meta-tool `aa_plugin_tools` calls) in `session_injection_audits`.
ALTER TABLE session_injection_audits
  ADD COLUMN IF NOT EXISTS tool_calls_json JSONB NOT NULL DEFAULT '[]'::jsonb;
