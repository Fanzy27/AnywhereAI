-- Migration 0043 (CONDITIONAL, applied only when AA_PGVECTOR=1; see db/pool.ts). Own work.
-- Adds unconstrained vector embedding columns to documents for hybrid FTS + semantic search.
CREATE EXTENSION IF NOT EXISTS vector;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding vector;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding_model TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding_hash TEXT;
