-- Migration 0061: Vault document binary assets (embedded images for Markdown & HTML docs). Own work. Additive only.

CREATE TABLE IF NOT EXISTS document_assets (
  path       TEXT   PRIMARY KEY CHECK (char_length(path) BETWEEN 1 AND 512),
  sha256     TEXT   NOT NULL CHECK (char_length(sha256) = 64),
  media_type TEXT   NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  session    TEXT   NOT NULL DEFAULT 'ui',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS document_assets_sha256_idx  ON document_assets (sha256);
CREATE INDEX IF NOT EXISTS document_assets_updated_idx ON document_assets (updated_at DESC);
