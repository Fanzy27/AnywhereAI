-- The user's free-text reply when approving / rejecting / deferring a proposal and when accepting a delivery.
-- Approval notes travel to the executing agent inside the dispatched message; rejection notes are kept as the reason.
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS decision_note TEXT;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS decision_note TEXT;
