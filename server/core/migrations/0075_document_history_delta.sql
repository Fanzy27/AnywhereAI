-- Migration 0075: store document history as reverse deltas instead of full copies. Own work. Additive only.
--
-- Before: every save stored the full body in document_revisions.body and again twice in changeset_docs (prev/next).
-- After:
--  * document_revisions: the newest revision of a path stays full. A background pass (`docs/history.ts`) rewrites
--    older revisions as a reverse delta against the next newer revision (`body_kind='rdelta'`, `body` = delta,
--    `delta_base` = that newer revision). Chains are capped, so some revisions stay full (`body_kind='base'`).
--    `body_hash` always remains the hash of the full text, and readers verify it after reconstruction.
--  * changeset_docs: undo data references the revision that holds the text (`prev_rev` / `next_rev`) instead of
--    copying it. A NULL body with a NULL ref keeps its old meaning (document absent before / deleted after).
--    New commits write references directly; older rows are converted by the same background pass (`packed`).

ALTER TABLE document_revisions
  ADD COLUMN IF NOT EXISTS body_kind TEXT NOT NULL DEFAULT 'full'
    CHECK (body_kind IN ('full', 'base', 'rdelta'));
ALTER TABLE document_revisions ADD COLUMN IF NOT EXISTS delta_base BIGINT;

-- Revisions the background pass has not looked at yet.
CREATE INDEX IF NOT EXISTS document_revisions_unpacked
  ON document_revisions(path, revision)
  WHERE body_kind = 'full';

ALTER TABLE changeset_docs ADD COLUMN IF NOT EXISTS prev_rev BIGINT;
ALTER TABLE changeset_docs ADD COLUMN IF NOT EXISTS next_rev BIGINT;
ALTER TABLE changeset_docs ADD COLUMN IF NOT EXISTS packed BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS changeset_docs_unpacked
  ON changeset_docs(changeset_id)
  WHERE NOT packed;
