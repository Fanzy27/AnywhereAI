-- Migration 0068: Track originating changeset_id on document_folders so reverting imports/moves cleans up newly-empty folders created by that changeset. Additive/idempotent.

ALTER TABLE document_folders
  ADD COLUMN IF NOT EXISTS changeset_id TEXT;

CREATE INDEX IF NOT EXISTS document_folders_changeset_idx
  ON document_folders (changeset_id)
  WHERE changeset_id IS NOT NULL;
