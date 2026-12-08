-- Migration 0081: Extend `bots.executor_engine` allowlist for empirically verified ACP dialect executors (`antigravity`).
-- Own work. Additive only; preserves all Batch 1/2/3 security constraints and tables (0076-0080).

DO $$
DECLARE
  cname TEXT;
BEGIN
  FOR cname IN
    SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
     WHERE rel.relname = 'bots'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) ILIKE '%executor_engine%'
  LOOP
    EXECUTE format('ALTER TABLE bots DROP CONSTRAINT IF EXISTS %I', cname);
  END LOOP;
END $$;

ALTER TABLE bots
  ADD CONSTRAINT bots_executor_engine_check
    CHECK (executor_engine IN ('dsh', 'claude', 'codex', 'antigravity', 'external', 'other'));
