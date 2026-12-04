-- Migration 0069: Track requester-initiated suppression on agent_dispatch_receipts so
-- dispatches actively stopped or archived by their own requester do not emit redundant
-- completion/abort receipts or wakes, while non-requester failures continue reporting normally.
-- Additive/idempotent.

ALTER TABLE agent_dispatch_receipts
  ADD COLUMN IF NOT EXISTS suppressed_at BIGINT,
  ADD COLUMN IF NOT EXISTS suppressed_reason TEXT;
