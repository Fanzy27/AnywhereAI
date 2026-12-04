-- Migration 0071: indexes for hot queries found in the 2026-12-04 performance scan. Own work. Additive only.

-- 1) Pending approval/question lookups by (session, requestId): inbox poll (every 12 s per client),
--    pendingRequestDetail, analytics recorder and the boot-time analytics backfill. Without this the only usable
--    index is UNIQUE(session_id, seq), so each lookup read every event of the session.
CREATE INDEX IF NOT EXISTS session_events_app_request
  ON session_events(session_id, (payload->>'requestId'), seq DESC)
  WHERE kind = 'app_request';

-- 2) Daily Chief model-turn cap (`modelTurnsToday`), evaluated on every wake claim.
CREATE INDEX IF NOT EXISTS chief_wakes_acked_global
  ON chief_wakes(acked_at)
  WHERE target_agent_id IS NULL AND status = 'acked';

-- 3) `deliverReceipts` runs after every turn_ended; only the existing partial index covers completed_at IS NULL.
CREATE INDEX IF NOT EXISTS agent_dispatch_undelivered
  ON agent_dispatch_receipts(created_at)
  WHERE completed_at IS NOT NULL AND delivered_at IS NULL;

-- 4) Receipt todo resolution by task (`message_ledger WHERE task_id=$1 ... ORDER BY id DESC LIMIT 1`).
CREATE INDEX IF NOT EXISTS message_ledger_task
  ON message_ledger(task_id, id DESC)
  WHERE task_id IS NOT NULL;

-- 5) Monitor worker-session archive sweep (every extraction tick).
CREATE INDEX IF NOT EXISTS source_windows_unarchived_session
  ON source_windows(closed_at, id)
  WHERE session_id IS NOT NULL AND session_archived = false;
