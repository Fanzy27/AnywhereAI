-- Migration 0048: Persist session plan_mode, mode_id, available_modes, and commands on sessions.
-- Own work. Aligns mode_id limit (120 chars) with @anywhereai/protocol AgentModeDeclSchema.id.

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS plan_mode BOOLEAN;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mode_id TEXT CHECK (mode_id IS NULL OR char_length(mode_id) <= 120);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS available_modes JSONB;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS commands JSONB;
