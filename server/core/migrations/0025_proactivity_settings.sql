-- P0-2/P0-3: one row of proactive-wake policy (quiet hours, caps, per-kind toggles/lead times).
CREATE TABLE IF NOT EXISTS proactivity_settings (
  id                    TEXT PRIMARY KEY DEFAULT 'default',
  enabled               BOOLEAN NOT NULL DEFAULT true,
  timezone              TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  quiet_start           TEXT NOT NULL DEFAULT '23:00',
  quiet_end             TEXT NOT NULL DEFAULT '07:30',
  quiet_min_priority    INTEGER NOT NULL DEFAULT 80,
  max_wakes_per_day     INTEGER NOT NULL DEFAULT 60,
  max_model_turns_per_day INTEGER NOT NULL DEFAULT 30,
  kinds                 JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at            BIGINT NOT NULL
);
INSERT INTO proactivity_settings(id,updated_at) VALUES('default',0) ON CONFLICT (id) DO NOTHING;
