-- Cross-device session read watermark: lets desktop & mobile stay in sync on session unread dots.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_read_at bigint NOT NULL DEFAULT 0;
