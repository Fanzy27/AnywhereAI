-- Encrypted server-side Chief (Super Agent) model configuration synced from clients.
-- Enables zero-SSH setup: install-server.sh starts Chief in standby, and saving Model API
-- in any Desktop/Web client activates Chief immediately without hand-editing /etc/anywhereai/chief.env.
CREATE TABLE IF NOT EXISTS chief_model_config (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  protocol        TEXT NOT NULL DEFAULT 'openai',
  wire_api        TEXT NOT NULL DEFAULT 'openai-completions',
  base_url        TEXT NOT NULL DEFAULT '',
  api_key_enc     TEXT,
  primary_model   TEXT NOT NULL DEFAULT '',
  models          JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at      BIGINT NOT NULL DEFAULT 0
);

INSERT INTO chief_model_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
