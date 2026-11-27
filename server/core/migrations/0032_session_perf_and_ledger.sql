-- Migration 0031:
-- 1) Denormalize `sessions.last_turn_reason` to eliminate the per-row correlated subquery over `session_events`
--    on every listSessions/getSession read.
-- 2) Allow `answer_ledger.status = 'failed'` so non-E_OUTCOME_UNKNOWN failures do not permanently wedge retries
--    under the same idempotencyKey.

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_turn_reason TEXT;

UPDATE sessions s
SET last_turn_reason = sub.reason
FROM (
  SELECT DISTINCT ON (e.session_id)
    e.session_id,
    COALESCE(
      CASE e.payload->>'reason'
        WHEN 'done' THEN 'done'
        WHEN 'cancelled' THEN 'cancelled'
        WHEN 'error' THEN 'error'
        WHEN 'overflow' THEN 'overflow'
      END,
      CASE e.payload->'outcome'->>'kind'
        WHEN 'completed' THEN 'done'
        WHEN 'aborted' THEN 'cancelled'
        WHEN 'failed' THEN CASE WHEN e.payload->'outcome'->>'failure' = 'input_too_large' THEN 'overflow' ELSE 'error' END
      END
    ) AS reason
  FROM session_events e
  WHERE e.kind = 'turn_ended'
  ORDER BY e.session_id, e.seq DESC
) sub
WHERE s.id = sub.session_id AND s.last_turn_reason IS NULL;

DO $$
DECLARE
  cname text;
BEGIN
  SELECT conname INTO cname
  FROM pg_constraint
  WHERE conrelid = 'answer_ledger'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%status%';
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE answer_ledger DROP CONSTRAINT %I', cname);
  END IF;
  ALTER TABLE answer_ledger
    ADD CONSTRAINT answer_ledger_status_check CHECK (status IN ('sending','acked','unknown','failed'));
END $$;
