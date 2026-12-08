-- Migration 0080: External Bot Integration (Routine Webhook Wakeup + Remote MCP Callback).
-- Own work. Additive only; preserves all Batch 1 security gates (0076, 0077), Batch 2 registry (0078),
-- and Batch 3 CLI executor / circuit breaker tables (0079).

-- Per-Bot External Executor Connector configuration (1:1 with `bots.id`).
-- Stores SSRF-checked Routine Webhook URL, AES-256-GCM encrypted outbound webhook auth,
-- independent revocable Remote MCP callback token binding (`mcp_token_id`), retry/timeout bounds,
-- and live wakeup observability state.
CREATE TABLE IF NOT EXISTS bot_external_connectors (
  bot_id                    TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  provider                  TEXT NOT NULL DEFAULT 'routine_webhook'
                              CHECK (provider IN ('routine_webhook', 'grok_bot', 'generic_mcp')),
  trigger_url               TEXT NOT NULL,
  trigger_method            TEXT NOT NULL DEFAULT 'POST'
                              CHECK (trigger_method IN ('POST')),
  trigger_payload_mode      TEXT NOT NULL DEFAULT 'anywhere_wake_v1'
                              CHECK (trigger_payload_mode IN ('anywhere_wake_v1', 'minimal_prompt', 'custom_json')),
  trigger_custom_payload    JSONB,
  -- AES-256-GCM encrypted outbound webhook auth secret via SecretVault; NEVER returned in plaintext.
  trigger_auth_enc          TEXT,
  -- Masked non-secret metadata (`{ configured, scheme, headerName, keyHint, updatedAt }`).
  trigger_auth_meta         JSONB NOT NULL DEFAULT '{"configured":false,"scheme":"none"}'::jsonb,
  mcp_callback_url          TEXT,
  -- Independent revocable bearer token in `device_tokens` for Remote MCP callback (zero shared credentials).
  mcp_token_id              TEXT REFERENCES device_tokens(id) ON DELETE SET NULL,
  mcp_token_prefix          TEXT,
  mcp_token_issued_at       BIGINT,
  mcp_token_revoked_at      BIGINT,
  wake_timeout_ms           INT NOT NULL DEFAULT 15000 CHECK (wake_timeout_ms >= 1000 AND wake_timeout_ms <= 60000),
  callback_timeout_ms       INT NOT NULL DEFAULT 120000 CHECK (callback_timeout_ms >= 2000 AND callback_timeout_ms <= 600000),
  execution_timeout_ms      INT NOT NULL DEFAULT 300000 CHECK (execution_timeout_ms >= 3000 AND execution_timeout_ms <= 1800000),
  max_retries               INT NOT NULL DEFAULT 3 CHECK (max_retries >= 0 AND max_retries <= 10),
  base_backoff_ms           INT NOT NULL DEFAULT 5000 CHECK (base_backoff_ms >= 200 AND base_backoff_ms <= 60000),
  rate_limit_cooldown_until BIGINT,
  consecutive_failures      INT NOT NULL DEFAULT 0,
  last_wake_state           TEXT NOT NULL DEFAULT 'idle'
                              CHECK (last_wake_state IN (
                                'idle', 'waking', 'accepted_awaiting_callback', 'claimed_running', 'completed',
                                'wake_timeout', 'rate_limited', 'wake_failed', 'callback_timeout',
                                'execution_interrupted', 'revoked'
                              )),
  last_wake_error           TEXT,
  last_wake_at              BIGINT,
  last_callback_at          BIGINT,
  last_completed_at         BIGINT,
  verified_at               BIGINT,
  created_at                BIGINT NOT NULL,
  updated_at                BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS bot_external_connectors_token_idx
  ON bot_external_connectors (mcp_token_id) WHERE mcp_token_id IS NOT NULL;

-- Durable External Bot Wakeup & Remote MCP Callback Job Ledger.
-- Tracks every cold-wakeup lifecycle cleanly with bounded retries, explicit HTTP 2xx != success
-- (`accepted_awaiting_callback`), callback deadlines, claim leases (`claim_token`), execution deadlines,
-- injection receipt linkage, and emitted acceptance card linkage.
CREATE TABLE IF NOT EXISTS bot_external_jobs (
  id                   TEXT PRIMARY KEY,
  bot_id               TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  session_id           TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  wake_id              BIGINT REFERENCES chief_wakes(id) ON DELETE SET NULL,
  client_message_id    TEXT,
  source_kind          TEXT NOT NULL CHECK (source_kind IN ('user_message', 'wake', 'manual_wake')),
  prompt_text          TEXT NOT NULL,
  metadata             JSONB NOT NULL DEFAULT '{}'::jsonb,
  status               TEXT NOT NULL DEFAULT 'queued'
                         CHECK (status IN (
                           'queued', 'waking', 'accepted_awaiting_callback', 'claimed_running', 'completed',
                           'wake_timeout', 'rate_limited', 'wake_failed', 'callback_timeout',
                           'execution_interrupted', 'cancelled'
                         )),
  attempts             INT NOT NULL DEFAULT 0,
  max_attempts         INT NOT NULL DEFAULT 4 CHECK (max_attempts >= 1 AND max_attempts <= 11),
  next_retry_at        BIGINT,
  last_http_status     INT,
  last_error_code      TEXT,
  last_error           TEXT,
  webhook_accepted_at  BIGINT,
  callback_deadline_at BIGINT,
  claimed_at           BIGINT,
  claim_token          TEXT,
  heartbeat_at         BIGINT,
  execution_deadline_at BIGINT,
  injection_receipt_id TEXT,
  result_summary       TEXT,
  acceptance_card_id   TEXT,
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL,
  finished_at          BIGINT
);

CREATE INDEX IF NOT EXISTS bot_external_jobs_bot_created_idx
  ON bot_external_jobs (bot_id, created_at DESC);

CREATE INDEX IF NOT EXISTS bot_external_jobs_active_idx
  ON bot_external_jobs (status, next_retry_at)
  WHERE status IN ('queued', 'waking', 'accepted_awaiting_callback', 'claimed_running', 'wake_timeout', 'rate_limited', 'wake_failed', 'callback_timeout')
    AND finished_at IS NULL;

CREATE INDEX IF NOT EXISTS bot_external_jobs_wake_idx
  ON bot_external_jobs (wake_id) WHERE wake_id IS NOT NULL;
