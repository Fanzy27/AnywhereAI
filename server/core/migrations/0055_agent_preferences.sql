-- Migration 0054: Durable per-(device, agent) session configuration preferences
-- (permission tier, native mode id, model, reasoning effort). Own work.
CREATE TABLE IF NOT EXISTS agent_preferences (
  device_id       TEXT   NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  agent_id        TEXT   NOT NULL CHECK (char_length(agent_id) BETWEEN 1 AND 200),
  permission_mode TEXT   CHECK (permission_mode IS NULL OR permission_mode IN ('read', 'write', 'full')),
  mode_id         TEXT   CHECK (mode_id IS NULL OR char_length(mode_id) <= 120),
  model           TEXT   CHECK (model IS NULL OR char_length(model) <= 200),
  effort          TEXT   CHECK (effort IS NULL OR char_length(effort) <= 100),
  updated_at      BIGINT NOT NULL,
  PRIMARY KEY (device_id, agent_id)
);
