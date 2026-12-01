-- Configurable quiet hours: independent toggle, per-category scope, post-quiet delivery mode,
-- and durable queue for Web Push notifications held during quiet hours.
ALTER TABLE proactivity_settings
  ADD COLUMN IF NOT EXISTS quiet_enabled BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE proactivity_settings
  ADD COLUMN IF NOT EXISTS quiet_policy JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS push_quiet_queue (
  id              BIGSERIAL PRIMARY KEY,
  subscription_id TEXT      NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
  kind            TEXT      NOT NULL,
  category        TEXT      NOT NULL,
  payload         JSONB     NOT NULL,
  urgency         TEXT      NOT NULL DEFAULT 'normal',
  ttl_sec         INTEGER   NOT NULL DEFAULT 3600,
  dedupe_key      TEXT,
  status          TEXT      NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'dropped', 'failed')),
  available_at    BIGINT    NOT NULL,
  created_at      BIGINT    NOT NULL,
  flushed_at      BIGINT,
  last_error      TEXT
);

CREATE INDEX IF NOT EXISTS push_quiet_queue_due_idx
  ON push_quiet_queue(status, available_at, id);

CREATE INDEX IF NOT EXISTS push_quiet_queue_sub_idx
  ON push_quiet_queue(subscription_id, status, available_at);
