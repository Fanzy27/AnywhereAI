-- Migration 0109: Canonical Bot Tiering, Durable Session Taint State, Bound Single-Use Action Confirmations,
-- Wake Cascade/Taint Hardening & Namespaced Session Plugin Meta.
-- Numbering discipline: 0093-0099 reserved for v0.1.x hotfixes; 0.2.0 starts at 0100.
-- Every DDL statement is strictly idempotent and backward-compatible (`bots.kind` and `device_tokens.bot_kind` remain intact).

-- 1. Canonical additive Bot tiering, UI visibility, session mode & wake policy columns on `bots`.
ALTER TABLE bots ADD COLUMN IF NOT EXISTS bot_tier TEXT NOT NULL DEFAULT 'custom_specialist';
ALTER TABLE bots ADD COLUMN IF NOT EXISTS ui_visibility TEXT NOT NULL DEFAULT 'sidebar';
ALTER TABLE bots ADD COLUMN IF NOT EXISTS session_mode TEXT NOT NULL DEFAULT 'persistent';
ALTER TABLE bots ADD COLUMN IF NOT EXISTS wake_policy_json JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bots_bot_tier_check') THEN
    ALTER TABLE bots
      ADD CONSTRAINT bots_bot_tier_check
      CHECK (bot_tier IN ('chief', 'project_keeper', 'plugin_worker', 'custom_specialist'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bots_ui_visibility_check') THEN
    ALTER TABLE bots
      ADD CONSTRAINT bots_ui_visibility_check
      CHECK (ui_visibility IN ('sidebar', 'project_drawer', 'worker_drawer'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bots_session_mode_check') THEN
    ALTER TABLE bots
      ADD CONSTRAINT bots_session_mode_check
      CHECK (session_mode IN ('persistent', 'ephemeral_worker'));
  END IF;
END $$;

-- Idempotent backfill: align legacy built-in workers onto first-class plugin templates & tiers
-- without mutating `bots.kind` or `device_tokens.bot_kind`.
UPDATE bots
   SET template_id = COALESCE(template_id, 'anywhere.sources:monitor'),
       headless = TRUE,
       native_tool_policy = COALESCE(native_tool_policy, 'readonly_sandbox'),
       bot_tier = 'plugin_worker',
       ui_visibility = 'worker_drawer',
       session_mode = 'ephemeral_worker'
 WHERE kind = 'monitor';

UPDATE bots
   SET template_id = COALESCE(template_id, 'anywhere.reports:reporter'),
       headless = TRUE,
       native_tool_policy = COALESCE(native_tool_policy, 'readonly_sandbox'),
       bot_tier = 'plugin_worker',
       ui_visibility = 'worker_drawer',
       session_mode = 'ephemeral_worker'
 WHERE kind = 'reporter';

UPDATE bots
   SET bot_tier = 'chief',
       ui_visibility = 'sidebar',
       session_mode = 'persistent'
 WHERE id = 'chief' OR kind = 'chief';

UPDATE bots
   SET bot_tier = 'plugin_worker',
       ui_visibility = CASE WHEN headless THEN 'worker_drawer' ELSE 'sidebar' END,
       session_mode = CASE WHEN headless THEN 'ephemeral_worker' ELSE session_mode END
 WHERE template_id IS NOT NULL
   AND id <> 'chief'
   AND kind NOT IN ('chief', 'monitor', 'reporter');

UPDATE bots
   SET bot_tier = 'project_keeper',
       ui_visibility = 'project_drawer',
       session_mode = 'persistent'
 WHERE kind = 'project'
   AND template_id IS NULL;

UPDATE bots
   SET bot_tier = 'custom_specialist',
       ui_visibility = 'sidebar'
 WHERE kind IN ('custom', 'external')
   AND template_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_bots_tier_status ON bots (bot_tier, status);

-- 2. Durable per-session taint watermark (`session_taint_state`) enforced across BOTH `aa` MCP Gateway & `anywhere` ToolRouter.
CREATE TABLE IF NOT EXISTS session_taint_state (
  session_id           TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  taint_level          TEXT NOT NULL DEFAULT 'user_local'
                       CHECK (taint_level IN ('trusted_metadata', 'user_local', 'external_untrusted')),
  sources_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
  sticky               BOOLEAN NOT NULL DEFAULT FALSE,
  tainted_at_seq       BIGINT,
  cleared_by_human_seq BIGINT,
  updated_at           BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_taint_state_untrusted
  ON session_taint_state (updated_at DESC)
  WHERE taint_level = 'external_untrusted';

-- 3. Bound atomic single-use human action confirmations (`session_action_confirmations`).
-- Extends `action` CHECK with `mcp_tool_call` & `workspace_destructive`, adds strict target binding columns
-- (`actor_id`, `plugin_id`, `tool_name`, `args_sha256`, `consumed_at`, `consumed_by`), and splits the partial
-- unique index so concurrent MCP tool confirmations in one session do not collide on `sac_pending_unique`.
ALTER TABLE session_action_confirmations ADD COLUMN IF NOT EXISTS actor_id TEXT;
ALTER TABLE session_action_confirmations ADD COLUMN IF NOT EXISTS plugin_id TEXT;
ALTER TABLE session_action_confirmations ADD COLUMN IF NOT EXISTS tool_name TEXT;
ALTER TABLE session_action_confirmations ADD COLUMN IF NOT EXISTS args_sha256 TEXT;
ALTER TABLE session_action_confirmations ADD COLUMN IF NOT EXISTS consumed_at BIGINT;
ALTER TABLE session_action_confirmations ADD COLUMN IF NOT EXISTS consumed_by TEXT;

DO $$
DECLARE
  cname TEXT;
BEGIN
  FOR cname IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'session_action_confirmations'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) ILIKE '%agent_stop%'
  LOOP
    EXECUTE format('ALTER TABLE session_action_confirmations DROP CONSTRAINT %I', cname);
  END LOOP;
  ALTER TABLE session_action_confirmations
    ADD CONSTRAINT session_action_confirmations_action_check
    CHECK (action IN ('agent_stop', 'session_archive', 'mcp_tool_call', 'workspace_destructive'));
END $$;

DROP INDEX IF EXISTS sac_pending_unique;
CREATE UNIQUE INDEX IF NOT EXISTS sac_pending_unique
  ON session_action_confirmations (session_id, action)
  WHERE status = 'pending' AND action IN ('agent_stop', 'session_archive');

CREATE UNIQUE INDEX IF NOT EXISTS sac_pending_mcp_tool_unique
  ON session_action_confirmations (session_id, COALESCE(plugin_id, ''), COALESCE(tool_name, ''), COALESCE(args_sha256, ''))
  WHERE status = 'pending' AND action IN ('mcp_tool_call', 'workspace_destructive');

CREATE INDEX IF NOT EXISTS sac_approved_unconsumed_idx
  ON session_action_confirmations (session_id, action, decided_at DESC)
  WHERE status = 'approved' AND consumed_at IS NULL;

-- 4. Wake taint propagation, cross-Bot cascade depth/cycle guard & source plugin provenance on `chief_wakes`.
ALTER TABLE chief_wakes ADD COLUMN IF NOT EXISTS taint_level TEXT NOT NULL DEFAULT 'trusted_metadata';
ALTER TABLE chief_wakes ADD COLUMN IF NOT EXISTS cascade_depth INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chief_wakes ADD COLUMN IF NOT EXISTS visited_bot_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE chief_wakes ADD COLUMN IF NOT EXISTS source_plugin_id TEXT;
ALTER TABLE chief_wakes ADD COLUMN IF NOT EXISTS correlation_id TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chief_wakes_taint_level_check') THEN
    ALTER TABLE chief_wakes
      ADD CONSTRAINT chief_wakes_taint_level_check
      CHECK (taint_level IN ('trusted_metadata', 'user_local', 'external_untrusted'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_chief_wakes_correlation
  ON chief_wakes (correlation_id)
  WHERE correlation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chief_wakes_target_status
  ON chief_wakes (target_agent_id, status, available_at)
  WHERE status IN ('pending', 'delivered');

-- 5. Strictly namespaced session plugin metadata (max 4 KiB per plugin, never merged into trusted core fields).
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS plugin_meta JSONB NOT NULL DEFAULT '{}'::jsonb;
