-- Own explicit monitoring scope. Legacy sources keep all mode until reconfigured.
ALTER TABLE information_sources ADD COLUMN connection_mode TEXT NOT NULL DEFAULT 'file' CHECK(connection_mode IN ('file','bridge'));
ALTER TABLE information_sources ADD COLUMN monitoring JSONB NOT NULL DEFAULT '{"mode":"all","targets":[]}';
CREATE TABLE source_subject_catalog (
 source_id TEXT NOT NULL REFERENCES information_sources(id),
 subject_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('person','group','channel','meeting','mailbox','feed')),
 label TEXT NOT NULL, discovered_at BIGINT NOT NULL,
 PRIMARY KEY(source_id,subject_id)
);
ALTER TABLE source_events ADD COLUMN subject_id TEXT;
ALTER TABLE source_events ADD COLUMN subject_kind TEXT;
ALTER TABLE source_events ADD COLUMN subject_label TEXT;
ALTER TABLE source_event_receipts ADD COLUMN subject_id TEXT;
CREATE INDEX source_events_subject ON source_events(source_id,subject_id,id DESC);
