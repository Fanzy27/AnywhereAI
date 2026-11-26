-- OAuth2 app credentials for one-click popup login (Gmail, Outlook/M365, Slack, Feishu/Lark, Discord).
-- Client secrets and optional bot tokens are encrypted at rest with SecretVault (AES-256-GCM).

CREATE TABLE IF NOT EXISTS oauth_app_configs (
  provider TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_secret_enc TEXT,
  extra_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  extra_secret_enc TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Widen kind constraint cleanly (drop any previous kind check constraint by inspecting pg_constraint).
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'information_sources'::regclass
      AND contype = 'c'
      AND (
        pg_get_constraintdef(oid) LIKE '%kind IN%'
        OR pg_get_constraintdef(oid) LIKE '%kind = ANY%'
      )
  LOOP
    EXECUTE format('ALTER TABLE information_sources DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE information_sources
  ADD CONSTRAINT information_sources_kind_v3_check
  CHECK (kind IN (
    'wechat', 'feishu', 'email', 'outlook', 'meeting', 'webhook',
    'telegram', 'slack', 'discord', 'dingtalk', 'wecom',
    'qq', 'whatsapp', 'imessage'
  ));
