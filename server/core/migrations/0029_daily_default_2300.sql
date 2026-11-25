-- Canonical daily journal time: 23:00, on by default; evening brief is no longer the default writer.
ALTER TABLE daily_digest_settings ALTER COLUMN local_time SET DEFAULT '23:00';
ALTER TABLE daily_digest_settings ALTER COLUMN enabled SET DEFAULT true;
