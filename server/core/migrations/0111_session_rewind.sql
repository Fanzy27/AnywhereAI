-- Migration 0111: Monotonic timeline revision counter for destructive in-place session rewind
-- (ensures offline/multi-device caches detect rewound timelines and replace cleanly) and durable
-- one-time context-replay handoff text for runtimes without native historical rewind.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS timeline_rev BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pending_rewind_context TEXT;
