-- Cross-device read receipts for notification/reminder feed items (approvals, questions,
-- proposals, candidates, session confirmations, calendar conflicts, triggered reminders).
-- Viewing an item marks its notification read across all devices while keeping the underlying
-- persistent inbox card untouched until the user decides to act on it.
CREATE TABLE IF NOT EXISTS reminder_reads (
  item_key TEXT PRIMARY KEY,
  read_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS reminder_reads_at_idx ON reminder_reads(read_at DESC);
