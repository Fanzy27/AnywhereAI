-- Migration 0006: document library write pipeline (documents, revisions, changesets, guide receipts, FTS). Own work. Additive only.
-- (The task brief named this 0004_docs.sql; 0004 and 0005 were already taken, so it is numbered 0006.)
-- `session` columns hold the AnywhereAI session string of the writer (not a user-auth concept). `documents.session` = the session of the LAST write.

CREATE TABLE IF NOT EXISTS documents (
  path        TEXT    PRIMARY KEY CHECK (char_length(path) BETWEEN 1 AND 512),
  session     TEXT    NOT NULL,
  lang        TEXT    NOT NULL CHECK (lang IN ('zh', 'en')),
  revision    BIGINT  NOT NULL CHECK (revision >= 1),
  body        TEXT    NOT NULL,
  body_hash   TEXT    NOT NULL CHECK (char_length(body_hash) = 64),
  -- Chinese tokenisation hook: the application (nodejieba, later step) stores space-separated tokens here; empty for now.
  fts_tokens  TEXT    NOT NULL DEFAULT '',
  fts         TSVECTOR NOT NULL DEFAULT ''::tsvector,
  created_at  BIGINT  NOT NULL,
  updated_at  BIGINT  NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_path_prefix_idx ON documents (path text_pattern_ops);
CREATE INDEX IF NOT EXISTS documents_updated_idx     ON documents (updated_at DESC);
CREATE INDEX IF NOT EXISTS documents_fts_idx         ON documents USING GIN (fts);

-- 'simple' config: language-neutral, ASCII words lower-cased; CJK runs stay one token until fts_tokens is filled by a real segmenter.
CREATE OR REPLACE FUNCTION documents_fts_refresh() RETURNS trigger AS $$
BEGIN
  NEW.fts := setweight(to_tsvector('simple', coalesce(NEW.path, '')), 'A')
          || setweight(to_tsvector('simple', coalesce(NEW.body, '')), 'B')
          || setweight(to_tsvector('simple', coalesce(NEW.fts_tokens, '')), 'B');
  RETURN NEW;
END
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS documents_fts_trg ON documents;
CREATE TRIGGER documents_fts_trg BEFORE INSERT OR UPDATE OF path, body, fts_tokens ON documents
  FOR EACH ROW EXECUTE FUNCTION documents_fts_refresh();

CREATE TABLE IF NOT EXISTS changesets (
  id           TEXT   PRIMARY KEY,
  session      TEXT   NOT NULL,
  description  TEXT   NOT NULL DEFAULT '',
  reverts_id   TEXT   REFERENCES changesets (id),          -- set on a revert changeset: the changeset it undoes
  created_at   BIGINT NOT NULL,
  reverted_at  BIGINT
);
CREATE INDEX IF NOT EXISTS changesets_created_idx ON changesets (created_at DESC);

CREATE TABLE IF NOT EXISTS document_revisions (
  id             BIGSERIAL PRIMARY KEY,
  path           TEXT   NOT NULL,
  session        TEXT   NOT NULL,
  lang           TEXT   NOT NULL CHECK (lang IN ('zh', 'en')),
  revision       BIGINT NOT NULL CHECK (revision >= 1),
  body           TEXT   NOT NULL,                           -- '' for a delete revision
  body_hash      TEXT   NOT NULL,
  prev_revision  BIGINT,
  change_type    TEXT   NOT NULL CHECK (change_type IN ('create', 'update', 'delete', 'revert')),
  changeset_id   TEXT   NOT NULL REFERENCES changesets (id),
  created_at     BIGINT NOT NULL,
  UNIQUE (path, revision)
);
CREATE INDEX IF NOT EXISTS document_revisions_changeset_idx ON document_revisions (changeset_id);

CREATE TABLE IF NOT EXISTS changeset_docs (
  changeset_id  TEXT NOT NULL REFERENCES changesets (id),
  path          TEXT NOT NULL,
  prev_body     TEXT,                                       -- NULL: the document did not exist before
  next_body     TEXT,                                       -- NULL: the document was deleted
  PRIMARY KEY (changeset_id, path)
);

-- guide_receipts: "session_id read guide_path (at version guide_hash)". session_id = the agent/hub session id, session = the AnywhereAI session string.
CREATE TABLE IF NOT EXISTS guide_receipts (
  session_id  TEXT   NOT NULL,
  session     TEXT   NOT NULL,
  guide_path  TEXT   NOT NULL,
  guide_hash  TEXT   NOT NULL DEFAULT '',
  read_at     BIGINT NOT NULL,
  PRIMARY KEY (session_id, guide_path)
);
