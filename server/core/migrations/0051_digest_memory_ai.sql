-- Migration 0051: Session digest L1 brief summary, runtime AI summarization & hybrid vector search settings, and portable embedding columns.
-- Additive only. Works on both standard PostgreSQL (embedded-postgres / remote PG) AND pgvector-enabled PostgreSQL.

ALTER TABLE session_digest_head ADD COLUMN IF NOT EXISTS brief_summary TEXT;
ALTER TABLE session_digest_head ADD COLUMN IF NOT EXISTS summary_model TEXT;
ALTER TABLE session_digest_head ADD COLUMN IF NOT EXISTS summary_updated_at BIGINT;
ALTER TABLE session_digest_head ADD COLUMN IF NOT EXISTS embedding_vec DOUBLE PRECISION[];
ALTER TABLE session_digest_head ADD COLUMN IF NOT EXISTS embedding_model TEXT;
ALTER TABLE session_digest_head ADD COLUMN IF NOT EXISTS embedding_hash TEXT;

ALTER TABLE session_digest_entry ADD COLUMN IF NOT EXISTS embedding_vec DOUBLE PRECISION[];
ALTER TABLE session_digest_entry ADD COLUMN IF NOT EXISTS embedding_model TEXT;
ALTER TABLE session_digest_entry ADD COLUMN IF NOT EXISTS embedding_hash TEXT;

CREATE TABLE IF NOT EXISTS digest_settings (
  id                     SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  llm_enabled            BOOLEAN  NOT NULL DEFAULT false,
  llm_protocol           TEXT     NOT NULL DEFAULT 'openai' CHECK (llm_protocol IN ('openai', 'anthropic')),
  llm_base_url           TEXT,
  llm_api_key_enc        TEXT,
  llm_model              TEXT,
  available_models       JSONB    NOT NULL DEFAULT '[]'::jsonb,
  embedding_enabled      BOOLEAN  NOT NULL DEFAULT false,
  embedding_base_url     TEXT,
  embedding_api_key_enc  TEXT,
  embedding_model        TEXT,
  updated_at             BIGINT   NOT NULL DEFAULT 0
);

INSERT INTO digest_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
