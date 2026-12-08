-- Migration 0078: Server-side Bot Registry (SSOT), default 'server' execution mode,
-- lossless execution-mode switch audit trail, unified pre-turn injection receipts & drift detection,
-- and durable delivery payloads for lossless session queue replay across mode switches.
-- Own work. Additive only; preserves all Batch 1 security tables and constraints (0076, 0077).

-- Platform-wide default Bot hosting execution mode (singleton row; defaults to 'server').
CREATE TABLE IF NOT EXISTS bot_hosting_config (
  id                     INT PRIMARY KEY CHECK (id = 1),
  default_execution_mode TEXT NOT NULL DEFAULT 'server'
                           CHECK (default_execution_mode IN ('server', 'local')),
  updated_at             BIGINT NOT NULL DEFAULT 0,
  updated_by             TEXT
);

INSERT INTO bot_hosting_config(id, default_execution_mode, updated_at)
VALUES (1, 'server', (EXTRACT(EPOCH FROM now()) * 1000)::BIGINT)
ON CONFLICT (id) DO NOTHING;

-- Canonical Server-Side Bot Registry (Single Source of Truth for identity, permissions,
-- memory ownership, org hierarchy, execution placement, executor binding, and capability parity).
CREATE TABLE IF NOT EXISTS bots (
  id                    TEXT PRIMARY KEY,
  kind                  TEXT NOT NULL
                          CHECK (kind IN ('chief', 'monitor', 'reporter', 'project', 'custom', 'external')),
  name                  TEXT NOT NULL,
  role                  TEXT,
  instructions          TEXT,
  color                 TEXT,
  status                TEXT NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active', 'disabled', 'deleted')),
  permission_profile    JSONB NOT NULL DEFAULT '{}'::jsonb,
  memory_path           TEXT NOT NULL,
  profile_path          TEXT,
  memory_scope          TEXT NOT NULL DEFAULT 'own_and_shared'
                          CHECK (memory_scope IN ('chief_full', 'own_and_shared', 'project_and_shared', 'read_only', 'none')),
  reports_to            TEXT REFERENCES bots(id) ON DELETE SET NULL,
  project_id            TEXT REFERENCES projects(id) ON DELETE SET NULL,
  execution_mode        TEXT NOT NULL DEFAULT 'server'
                          CHECK (execution_mode IN ('server', 'local')),
  executor_kind         TEXT NOT NULL DEFAULT 'dsh-builtin'
                          CHECK (executor_kind IN ('dsh-builtin', 'local-cli', 'acp', 'external-mcp', 'custom')),
  host_device_id        TEXT REFERENCES devices(id) ON DELETE SET NULL,
  host_agent_id         TEXT,
  primary_session_id    TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  model                 TEXT,
  effort                TEXT,
  declared_capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  capability_status     TEXT NOT NULL DEFAULT 'unverified'
                          CHECK (capability_status IN ('full', 'degraded', 'rejected', 'unverified')),
  capability_report     JSONB,
  legacy_mirror_source  TEXT,
  legacy_mirror_at      BIGINT,
  version               BIGINT NOT NULL DEFAULT 1,
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL,
  deleted_at            BIGINT
);

CREATE INDEX IF NOT EXISTS bots_status_mode_idx ON bots (status, execution_mode);
CREATE INDEX IF NOT EXISTS bots_host_device_idx ON bots (host_device_id) WHERE host_device_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS bots_project_idx ON bots (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS bots_reports_to_idx ON bots (reports_to) WHERE reports_to IS NOT NULL;

-- Always ensure built-in root Chief exists in the server registry with server-side default execution.
INSERT INTO bots(
  id, kind, name, role, status, permission_profile, memory_path, profile_path, memory_scope,
  reports_to, execution_mode, executor_kind, capability_status, version, created_at, updated_at
)
VALUES (
  'chief',
  'chief',
  'Anywhere',
  '内置总管',
  'active',
  '{"role":"chief","canEditOrg":true,"canAccessMcpRelay":true,"readOnly":false}'::jsonb,
  'bots/chief/memory',
  NULL,
  'chief_full',
  NULL,
  'server',
  'dsh-builtin',
  'unverified',
  1,
  (EXTRACT(EPOCH FROM now()) * 1000)::BIGINT,
  (EXTRACT(EPOCH FROM now()) * 1000)::BIGINT
)
ON CONFLICT (id) DO NOTHING;

-- Audit log of lossless execution-mode / executor switches.
CREATE TABLE IF NOT EXISTS bot_execution_switches (
  id                          TEXT PRIMARY KEY,
  bot_id                      TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  session_id                  TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  from_mode                   TEXT,
  to_mode                     TEXT NOT NULL CHECK (to_mode IN ('server', 'local')),
  from_executor_kind          TEXT,
  to_executor_kind            TEXT NOT NULL,
  from_device_id              TEXT,
  to_device_id                TEXT,
  from_agent_id               TEXT,
  to_agent_id                 TEXT,
  from_engine_ref             TEXT,
  to_engine_ref               TEXT,
  preserved_seq               BIGINT NOT NULL DEFAULT 0,
  preserved_queue_count       INT NOT NULL DEFAULT 0,
  preserved_acceptances_count INT NOT NULL DEFAULT 0,
  capability_status           TEXT NOT NULL,
  reason                      TEXT,
  switched_by                 TEXT,
  switched_at                 BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS bot_execution_switches_bot_idx
  ON bot_execution_switches (bot_id, switched_at DESC);

-- Unified Pre-Turn Capability Injection Receipts & Drift Detection audit table.
CREATE TABLE IF NOT EXISTS bot_injection_receipts (
  id                    TEXT PRIMARY KEY,
  bot_id                TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  session_id            TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  turn                  INT NOT NULL DEFAULT 0,
  bundle_hash           TEXT NOT NULL,
  contract_hash         TEXT NOT NULL,
  tool_surface_hash     TEXT NOT NULL,
  expected_tools        JSONB NOT NULL DEFAULT '[]'::jsonb,
  executor_kind         TEXT NOT NULL,
  execution_mode        TEXT NOT NULL CHECK (execution_mode IN ('server', 'local')),
  injected_sections     JSONB NOT NULL DEFAULT '[]'::jsonb,
  skipped_sections      JSONB NOT NULL DEFAULT '[]'::jsonb,
  degraded_capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
  prompt_compensated    JSONB NOT NULL DEFAULT '[]'::jsonb,
  client_ack_hash       TEXT,
  client_applied_sections JSONB,
  client_tool_names     JSONB,
  drift_detected        BOOLEAN NOT NULL DEFAULT false,
  drift_details         JSONB,
  issued_at             BIGINT NOT NULL,
  acked_at              BIGINT
);

CREATE INDEX IF NOT EXISTS bot_injection_receipts_bot_idx
  ON bot_injection_receipts (bot_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS bot_injection_receipts_session_idx
  ON bot_injection_receipts (session_id, issued_at DESC) WHERE session_id IS NOT NULL;

-- Additive session binding metadata so Bot sessions survive device/executor rebinding cleanly.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL;
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS execution_mode TEXT
    CHECK (execution_mode IS NULL OR execution_mode IN ('server', 'local'));
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS executor_kind TEXT
    CHECK (executor_kind IS NULL OR executor_kind IN ('dsh-builtin', 'local-cli', 'acp', 'external-mcp', 'custom'));
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS rebound_at BIGINT;

CREATE INDEX IF NOT EXISTS sessions_bot_id_idx
  ON sessions (bot_id) WHERE bot_id IS NOT NULL;

-- Additive durable payload storage on deliveries so queued session inputs preserve full text/attachments/origin
-- across lossless server <-> local execution mode switches.
ALTER TABLE deliveries
  ADD COLUMN IF NOT EXISTS payload JSONB;
