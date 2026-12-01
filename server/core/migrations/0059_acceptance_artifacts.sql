-- Device file deliverables, clickable links, and inline previewable images on Inbox Acceptance Cards.
-- Additive only: extends the existing `acceptances` table with optional JSONB arrays.

ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS files JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS links JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE acceptances ADD COLUMN IF NOT EXISTS images JSONB NOT NULL DEFAULT '[]'::jsonb;
