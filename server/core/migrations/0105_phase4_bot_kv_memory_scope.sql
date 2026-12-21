-- Phase 4 (0.2.0) Kernel Bot KV Memory Scoping & Privacy Isolation.
-- Numbering discipline: 0093-0099 reserved for v0.1.x hotfixes; 0100-0104 committed in Phases 0-3.
-- Strictly additive & idempotent (`IF NOT EXISTS`) so re-runs and partial replays are safe.

ALTER TABLE bot_kv_memory
  ADD COLUMN IF NOT EXISTS project_id TEXT;

ALTER TABLE bot_kv_memory
  ADD COLUMN IF NOT EXISTS privacy TEXT NOT NULL DEFAULT 'normal'
  CHECK (privacy IN ('normal', 'private', 'sensitive'));

CREATE INDEX IF NOT EXISTS idx_bot_kv_memory_bot_project
  ON bot_kv_memory (bot_id, project_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_bot_kv_memory_bot_privacy
  ON bot_kv_memory (bot_id, privacy, updated_at DESC);
