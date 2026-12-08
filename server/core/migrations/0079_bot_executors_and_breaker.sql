-- Migration 0079: Batch 3 Bot Executor Engine binding (`dsh` | `claude` | `codex`),
-- Runtime Health & Circuit Breaker persistence, per-Bot encrypted isolated provider credentials,
-- and per-Bot Memory MCP tool verification columns on injection receipts.
-- Own work. Additive only; preserves all Batch 1 security constraints (0076, 0077) and Batch 2 registry (0078).

ALTER TABLE bots
  ADD COLUMN IF NOT EXISTS executor_engine TEXT NOT NULL DEFAULT 'dsh'
    CHECK (executor_engine IN ('dsh', 'claude', 'codex', 'external', 'other'));

ALTER TABLE bots
  ADD COLUMN IF NOT EXISTS runtime_health TEXT NOT NULL DEFAULT 'healthy'
    CHECK (runtime_health IN ('healthy', 'circuit_open', 'degraded'));

ALTER TABLE bots
  ADD COLUMN IF NOT EXISTS circuit_breaker JSONB;

-- AES-256-GCM encrypted isolated per-Bot provider credentials (API key / gateway / baseUrl); NEVER returned in plaintext.
ALTER TABLE bots
  ADD COLUMN IF NOT EXISTS executor_auth_enc TEXT;

-- Masked non-secret metadata (`{ configured, engine, mode, baseUrl, keyHint, updatedAt }`).
ALTER TABLE bots
  ADD COLUMN IF NOT EXISTS executor_auth_meta JSONB;

UPDATE bots
   SET executor_engine = CASE
     WHEN executor_kind = 'dsh-builtin' THEN 'dsh'
     WHEN executor_kind = 'external-mcp' THEN 'external'
     WHEN host_agent_id ILIKE '%claude%' THEN 'claude'
     WHEN host_agent_id ILIKE '%codex%' THEN 'codex'
     ELSE 'other'
   END
 WHERE executor_engine = 'dsh' AND executor_kind <> 'dsh-builtin';

ALTER TABLE bot_injection_receipts
  ADD COLUMN IF NOT EXISTS expected_memory_tools JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE bot_injection_receipts
  ADD COLUMN IF NOT EXISTS client_memory_tool_names JSONB;

ALTER TABLE bot_injection_receipts
  ADD COLUMN IF NOT EXISTS mcp_server_statuses JSONB;

ALTER TABLE bot_injection_receipts
  ADD COLUMN IF NOT EXISTS live_verified BOOLEAN NOT NULL DEFAULT false;
