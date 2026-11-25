-- Own additive migration: device digest counter and hub event seq are independent.
ALTER TABLE session_digest_head ADD COLUMN device_digest_seq BIGINT NOT NULL DEFAULT 0 CHECK (device_digest_seq >= 0);
