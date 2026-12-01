-- Unified Inbox Request Cards (acceptance + blocker/user-input) & Todo Auto-Completion on Acceptance.
-- Additive only: reuses the `acceptances` table, SSE `inbox_changed`, and `acceptance_decided` wake pipeline
-- for both pending acceptance cards (`review_request`) and blocker / user-input cards (`inbox_request`), and
-- stores linked Vault todos so accepting an acceptance card automatically marks its linked todos done.

ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS card_kind TEXT NOT NULL DEFAULT 'acceptance'
  CHECK (card_kind IN ('acceptance', 'blocker'));
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS blocker_kind TEXT
  CHECK (blocker_kind IS NULL OR blocker_kind IN ('credential', 'permission', 'decision', 'input'));
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS action_needed TEXT;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS usage_hint TEXT;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS input_options JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS allow_custom_input BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS sensitive_input BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS linked_todos JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS completed_todos JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS acceptances_card_kind_status_idx
  ON acceptances(card_kind, status, created_at DESC);
