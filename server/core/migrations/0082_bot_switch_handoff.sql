-- Migration 0082: Durable Bot Switch Handoff Document tracking & DB-backed active executor token revocation.
-- Own work. Additive only; preserves all prior Bot Registry & Security Gate invariants.

-- Track the active isolated executor bearer token id (`claude`/`codex`/`antigravity`) on PostgreSQL so
-- switching away or deleting a Bot revokes the previous executor's token reliably even across Core restarts.
ALTER TABLE bots
  ADD COLUMN IF NOT EXISTS active_executor_token_id TEXT;

-- Persist handoff document path, handover mode, outgoing agent brief, and one-time acknowledgement timestamp
-- on each Bot execution switch audit record.
ALTER TABLE bot_execution_switches
  ADD COLUMN IF NOT EXISTS handoff_doc_path TEXT;

ALTER TABLE bot_execution_switches
  ADD COLUMN IF NOT EXISTS handoff_mode TEXT;

ALTER TABLE bot_execution_switches
  ADD COLUMN IF NOT EXISTS handoff_summary TEXT;

ALTER TABLE bot_execution_switches
  ADD COLUMN IF NOT EXISTS handoff_acked_at BIGINT;

-- Link rebound sessions to their most recent switchId so pre-turn handoff injection binds to the exact switch
-- and is cleanly retired once acknowledged.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS rebound_switch_id TEXT;

CREATE INDEX IF NOT EXISTS bot_execution_switches_unacked_idx
  ON bot_execution_switches (bot_id, switched_at DESC)
  WHERE handoff_acked_at IS NULL;
