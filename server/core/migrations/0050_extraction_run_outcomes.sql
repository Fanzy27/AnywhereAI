-- Widen extraction_runs.outcome CHECK constraint to record passing pre-screens ('passed')
-- and all-rejected extraction drafts ('rejected') alongside existing outcomes.
DO $$
DECLARE
  con_name text;
BEGIN
  FOR con_name IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'extraction_runs'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%outcome%'
  LOOP
    EXECUTE format('ALTER TABLE extraction_runs DROP CONSTRAINT %I', con_name);
  END LOOP;
END $$;

ALTER TABLE extraction_runs
  ADD CONSTRAINT extraction_runs_outcome_check
  CHECK (outcome IN ('none', 'candidates', 'passed', 'skipped', 'rejected', 'failed'));
