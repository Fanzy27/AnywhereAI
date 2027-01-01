-- Phase 1 (0.2.0) Plugin Runtime, Tool Surface Epochs, Context Snapshots & Session Overrides.
-- Numbering discipline: 0093–0099 reserved for v0.1.x hotfixes; 0.2.0 starts at 0100.
-- All DDL is idempotent so re-runs and partial replays are safe.

-- 1. Installed & built-in plugin registry state (Tier 0 builtin-inproc + Tier 1 out-of-proc-sidecar).
CREATE TABLE IF NOT EXISTS installed_plugins (
  plugin_id      TEXT PRIMARY KEY,
  slug           TEXT NOT NULL UNIQUE,
  version        TEXT NOT NULL,
  trust_tier     TEXT NOT NULL CHECK (trust_tier IN ('official', 'verified', 'community_local')),
  runtime_kind   TEXT NOT NULL CHECK (runtime_kind IN ('builtin-inproc', 'out-of-proc-sidecar', 'none')),
  enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  installed_at   BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL,
  config_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  data_state     TEXT NOT NULL DEFAULT 'active' CHECK (data_state IN ('active', 'kept', 'purged')),
  manifest_json  JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_installed_plugins_enabled
  ON installed_plugins (enabled, trust_tier);

-- 2. Frozen per-session Tool Surface Epochs (preserves KV prefix cache & isolates plugin churn from Bot circuit breakers).
CREATE TABLE IF NOT EXISTS session_tool_epochs (
  epoch_id                    TEXT PRIMARY KEY,
  session_id                  TEXT NOT NULL,
  kernel_tools_json           JSONB NOT NULL DEFAULT '[]'::jsonb,
  direct_plugin_tools_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  folded_readonly_tools_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
  surface_hash                TEXT NOT NULL,
  created_at                  BIGINT NOT NULL,
  active                      BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_session_tool_epochs_active
  ON session_tool_epochs (session_id)
  WHERE active = TRUE;

CREATE INDEX IF NOT EXISTS idx_session_tool_epochs_session_created
  ON session_tool_epochs (session_id, created_at DESC);

-- 3. Push-first plugin context snapshots (O(1) read in Hub.deliver with SHA-256 delta gating & kernel-derived taint).
CREATE TABLE IF NOT EXISTS plugin_context_snapshots (
  plugin_id       TEXT NOT NULL,
  provider_id     TEXT NOT NULL,
  scope_key       TEXT NOT NULL,
  content_text    TEXT NOT NULL,
  content_hash    TEXT NOT NULL,
  taint_level     TEXT NOT NULL DEFAULT 'user_local' CHECK (taint_level IN ('trusted_metadata', 'user_local', 'external_untrusted')),
  token_estimate  INTEGER NOT NULL DEFAULT 0,
  updated_at      BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, provider_id, scope_key)
);

CREATE INDEX IF NOT EXISTS idx_plugin_context_snapshots_scope
  ON plugin_context_snapshots (scope_key, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_plugin_context_snapshots_plugin
  ON plugin_context_snapshots (plugin_id);

-- 4. Per-session plugin enable/disable overrides (controlled from the Chat top bar Injection Pill).
CREATE TABLE IF NOT EXISTS session_plugin_overrides (
  session_id   TEXT NOT NULL,
  plugin_id    TEXT NOT NULL,
  enabled      BOOLEAN NOT NULL,
  updated_at   BIGINT NOT NULL,
  PRIMARY KEY (session_id, plugin_id)
);

CREATE INDEX IF NOT EXISTS idx_session_plugin_overrides_plugin
  ON session_plugin_overrides (plugin_id);

-- 5. Session-bound revocable MCP gateway tokens (`tok_sess_*`, bound strictly to `session_id`, NOT `epoch_id`).
CREATE TABLE IF NOT EXISTS session_gateway_tokens (
  token_id        TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL,
  token_hash      TEXT NOT NULL UNIQUE,
  prefix          TEXT NOT NULL,
  issued_at       BIGINT NOT NULL,
  revoked_at      BIGINT,
  revoked_reason  TEXT
);

CREATE INDEX IF NOT EXISTS idx_session_gateway_tokens_session_active
  ON session_gateway_tokens (session_id)
  WHERE revoked_at IS NULL;

-- 6. Per-session injection audit summary (backs GET /api/v1/sessions/:id/injection-summary).
CREATE TABLE IF NOT EXISTS session_injection_audits (
  session_id      TEXT PRIMARY KEY,
  epoch_id        TEXT,
  surface_hash    TEXT,
  compiled_hash   TEXT,
  prompt_tokens   INTEGER NOT NULL DEFAULT 0,
  context_tokens  INTEGER NOT NULL DEFAULT 0,
  total_tokens    INTEGER NOT NULL DEFAULT 0,
  plugins_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at      BIGINT NOT NULL
);

-- 7. Bot template metadata & kernel-enforced security policy columns (design-final.md §3.3).
ALTER TABLE bots ADD COLUMN IF NOT EXISTS template_id TEXT;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS native_tool_policy TEXT;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS headless BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_bots_template_id ON bots (template_id) WHERE template_id IS NOT NULL;
