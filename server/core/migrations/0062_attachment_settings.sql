-- Migration 0062: Unified Hub attachment retention policy (default 3 days; NULL = keep forever).
-- Applies uniformly to all Hub attachments, including historical rows previously pinned with expires_at IS NULL.

CREATE TABLE IF NOT EXISTS attachment_settings (
  id             TEXT    PRIMARY KEY DEFAULT 'default',
  retention_days INTEGER CHECK (retention_days IS NULL OR (retention_days >= 1 AND retention_days <= 3650)),
  updated_at     BIGINT  NOT NULL
);

INSERT INTO attachment_settings(id, retention_days, updated_at)
VALUES ('default', 3, 0)
ON CONFLICT (id) DO NOTHING;

CREATE INDEX IF NOT EXISTS attachments_created_at_idx ON attachments(created_at);

-- Bring all existing historical attachments under the unified retention policy immediately on upgrade.
UPDATE attachments
SET expires_at = created_at + (
  (SELECT retention_days FROM attachment_settings WHERE id = 'default')::bigint * 86400000
)
WHERE (SELECT retention_days FROM attachment_settings WHERE id = 'default') IS NOT NULL;
