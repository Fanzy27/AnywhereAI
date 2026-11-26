-- Own additive migration for cloud & local-device source connectors.
-- Keeps existing rows and constraints backward-compatible while adding encrypted connector credentials,
-- dual-placement tracking (cloud vs local_device vs bridge vs manual) and per-source sync state.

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
        OR pg_get_constraintdef(oid) LIKE '%connection_mode IN%'
        OR pg_get_constraintdef(oid) LIKE '%connection_mode = ANY%'
      )
  LOOP
    EXECUTE format('ALTER TABLE information_sources DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE information_sources
  ADD CONSTRAINT information_sources_kind_v2_check
  CHECK (kind IN (
    'wechat', 'feishu', 'email', 'telegram', 'slack', 'discord',
    'meeting', 'webhook', 'dingtalk', 'wecom', 'qq', 'whatsapp', 'imessage'
  ));

ALTER TABLE information_sources
  ADD CONSTRAINT information_sources_connection_mode_v2_check
  CHECK (connection_mode IN ('file', 'bridge', 'cloud', 'local_device'));

ALTER TABLE information_sources
  ADD COLUMN IF NOT EXISTS placement TEXT NOT NULL DEFAULT 'manual'
  CHECK (placement IN ('cloud', 'local_device', 'bridge', 'manual'));

ALTER TABLE information_sources
  ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'file_import';

ALTER TABLE information_sources
  ADD COLUMN IF NOT EXISTS device_id TEXT;

ALTER TABLE information_sources
  ADD COLUMN IF NOT EXISTS connector_config JSONB NOT NULL DEFAULT '{}';

ALTER TABLE information_sources
  ADD COLUMN IF NOT EXISTS connector_secret_enc TEXT;

ALTER TABLE information_sources
  ADD COLUMN IF NOT EXISTS connector_state JSONB NOT NULL DEFAULT '{}';

-- Backfill existing rows cleanly without losing semantics.
UPDATE information_sources
SET
  placement = CASE WHEN connection_mode = 'bridge' THEN 'bridge' ELSE 'manual' END,
  provider = CASE WHEN connection_mode = 'bridge' THEN 'external_bridge' ELSE 'file_import' END
WHERE provider = 'file_import' AND placement = 'manual';

CREATE INDEX IF NOT EXISTS information_sources_device_idx
  ON information_sources(device_id)
  WHERE device_id IS NOT NULL;
