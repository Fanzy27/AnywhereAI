-- Migration 0072: session append / turn bookkeeping hot paths (2026-12-04 performance pass). Own work. Additive only.

-- 1) Root `turn_ended` lookups by session: digest capture (count of finished turns, previous turn end) on every
--    turn_ended, analytics segment extraction for every approval, and the hub's last-turn probes. Without this
--    index each of them reads every event of the session through UNIQUE(session_id, seq).
CREATE INDEX IF NOT EXISTS session_events_root_turn_ended
  ON session_events(session_id, seq)
  WHERE kind = 'turn_ended' AND agent_path = '[]'::jsonb;

-- 2) Leave free space in each `sessions` heap page so the per-batch append UPDATE (which no longer touches the
--    indexed `last_at` while a turn streams) can be a HOT update on the same page. Applies to newly written pages.
ALTER TABLE sessions SET (fillfactor = 85);
