-- Migration 0037: explicit vault folders (empty directory sync) and document move redirects. Additive only.

CREATE TABLE IF NOT EXISTS document_folders (
  path        TEXT   PRIMARY KEY CHECK (char_length(path) BETWEEN 1 AND 512),
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS document_redirects (
  old_path     TEXT   PRIMARY KEY CHECK (char_length(old_path) BETWEEN 1 AND 512),
  new_path     TEXT   NOT NULL CHECK (char_length(new_path) BETWEEN 1 AND 512),
  changeset_id TEXT   NOT NULL,
  created_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS document_redirects_new_idx ON document_redirects (new_path);
