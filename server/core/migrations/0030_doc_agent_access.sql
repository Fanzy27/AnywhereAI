-- Per-document agent write permission; default open. Existing documents inherit open.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS agent_access TEXT NOT NULL DEFAULT 'open'
  CHECK (agent_access IN ('open', 'read', 'none'));
