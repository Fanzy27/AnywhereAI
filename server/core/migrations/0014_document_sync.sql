-- Own whole-library sync cursor. Capture accepted revisions in their transaction;
-- transaction-scoped global lock serializes cursor allocation with commit order.
CREATE TABLE IF NOT EXISTS document_changes (
  seq BIGSERIAL PRIMARY KEY,
  path TEXT NOT NULL,
  revision INTEGER NOT NULL,
  body TEXT,
  lang TEXT NOT NULL,
  changeset_id TEXT NOT NULL,
  change_type TEXT NOT NULL,
  received_at BIGINT NOT NULL,
  UNIQUE(path,revision)
);
INSERT INTO document_changes(path,revision,body,lang,changeset_id,change_type,received_at)
SELECT r.path,r.revision,CASE WHEN r.change_type='delete' OR c.next_body IS NULL THEN NULL ELSE r.body END,r.lang,r.changeset_id,r.change_type,r.created_at
FROM document_revisions r LEFT JOIN changeset_docs c ON c.changeset_id=r.changeset_id AND c.path=r.path
ORDER BY r.created_at,r.changeset_id,r.path,r.revision ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION document_changes_capture() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(727003);
  INSERT INTO document_changes(path,revision,body,lang,changeset_id,change_type,received_at)
  VALUES(NEW.path,NEW.revision,CASE WHEN NEW.change_type='delete' OR NOT EXISTS(SELECT 1 FROM documents WHERE path=NEW.path) THEN NULL ELSE NEW.body END,NEW.lang,NEW.changeset_id,NEW.change_type,NEW.created_at)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER document_changes_trg AFTER INSERT ON document_revisions FOR EACH ROW EXECUTE FUNCTION document_changes_capture();
