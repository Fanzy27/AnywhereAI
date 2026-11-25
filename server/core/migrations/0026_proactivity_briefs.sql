-- P1-5: rhythm briefs (morning/evening/weekly) stored with the proactive settings.
ALTER TABLE proactivity_settings ADD COLUMN IF NOT EXISTS briefs JSONB NOT NULL DEFAULT '{}'::jsonb;
