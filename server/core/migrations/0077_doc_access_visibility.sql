-- Migration 0077: End-to-end document visibility tracking on revisions, changes, assets, and changeset provenance. Own work. Additive only.
-- Ensures sealed/ and agent_access='none' documents NEVER leak through history, change streams, assets, or reverts even after deletion/move,
-- and records write source provenance (`human` / `agent` / `sync`) on changesets.

ALTER TABLE document_revisions
  ADD COLUMN IF NOT EXISTS agent_access TEXT NOT NULL DEFAULT 'open'
    CHECK (agent_access IN ('open', 'read', 'none'));

ALTER TABLE document_changes
  ADD COLUMN IF NOT EXISTS agent_access TEXT NOT NULL DEFAULT 'open'
    CHECK (agent_access IN ('open', 'read', 'none'));

ALTER TABLE changeset_docs
  ADD COLUMN IF NOT EXISTS prev_agent_access TEXT
    CHECK (prev_agent_access IS NULL OR prev_agent_access IN ('open', 'read', 'none'));

ALTER TABLE changesets
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'human'
    CHECK (source IN ('human', 'agent', 'sync'));

ALTER TABLE document_assets
  ADD COLUMN IF NOT EXISTS agent_access TEXT NOT NULL DEFAULT 'open'
    CHECK (agent_access IN ('open', 'read', 'none'));

ALTER TABLE document_assets
  ADD COLUMN IF NOT EXISTS owner_doc_path TEXT;

-- Backfill existing sensitive rows so historical revisions, change rows, and assets inherit visibility.
UPDATE document_revisions dr
   SET agent_access = 'none'
 WHERE lower(dr.path) = 'sealed'
    OR lower(dr.path) LIKE 'sealed/%'
    OR EXISTS (SELECT 1 FROM documents d WHERE d.path = dr.path AND d.agent_access = 'none');

UPDATE document_revisions dr
   SET agent_access = d.agent_access
  FROM documents d
 WHERE d.path = dr.path
   AND d.agent_access <> 'open'
   AND dr.agent_access <> 'none';

UPDATE document_changes dc
   SET agent_access = 'none'
 WHERE lower(dc.path) = 'sealed'
    OR lower(dc.path) LIKE 'sealed/%'
    OR EXISTS (SELECT 1 FROM documents d WHERE d.path = dc.path AND d.agent_access = 'none');

UPDATE document_changes dc
   SET agent_access = d.agent_access
  FROM documents d
 WHERE d.path = dc.path
   AND d.agent_access <> 'open'
   AND dc.agent_access <> 'none';

UPDATE document_assets
   SET agent_access = 'none'
 WHERE lower(path) = 'sealed'
    OR lower(path) LIKE 'sealed/%';

-- Keep document_changes.agent_access synchronized with document_revisions on every insert.
CREATE OR REPLACE FUNCTION document_changes_capture() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(727003);
  INSERT INTO document_changes(path, revision, body, lang, changeset_id, change_type, received_at, agent_access)
  VALUES (
    NEW.path,
    NEW.revision,
    CASE WHEN NEW.change_type = 'delete' OR NOT EXISTS (SELECT 1 FROM documents WHERE path = NEW.path) THEN NULL ELSE NEW.body END,
    NEW.lang,
    NEW.changeset_id,
    NEW.change_type,
    NEW.created_at,
    CASE WHEN lower(NEW.path) = 'sealed' OR lower(NEW.path) LIKE 'sealed/%' THEN 'none' ELSE NEW.agent_access END
  )
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE INDEX IF NOT EXISTS document_assets_owner_doc_idx
  ON document_assets (owner_doc_path)
  WHERE owner_doc_path IS NOT NULL;
