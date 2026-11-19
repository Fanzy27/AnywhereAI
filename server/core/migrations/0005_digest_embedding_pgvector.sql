-- Migration 0005 (CONDITIONAL, applied only when AA_PGVECTOR=1; see db/pool.ts). Own work.
-- Requires the pgvector extension on the server (image pgvector/pgvector:pg16). Dimension is intentionally unconstrained until the embedding model is chosen.
CREATE EXTENSION IF NOT EXISTS vector;
ALTER TABLE session_digest_entry ADD COLUMN IF NOT EXISTS embedding vector;
