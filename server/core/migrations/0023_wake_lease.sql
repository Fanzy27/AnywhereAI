-- P0-1b: lease/expiry for the durable Chief wake queue (a bridge crash must not strand a delivered wake).
ALTER TABLE chief_wakes ADD COLUMN IF NOT EXISTS lease_until BIGINT;
ALTER TABLE chief_wakes ADD COLUMN IF NOT EXISTS expires_at BIGINT;
CREATE INDEX IF NOT EXISTS chief_wakes_lease ON chief_wakes(status, lease_until) WHERE status='delivered';
