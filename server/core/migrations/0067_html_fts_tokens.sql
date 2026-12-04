-- Migration 0067: Exclude raw HTML body from documents.fts for .html/.htm documents (index path + plain-text fts_tokens only). Additive/idempotent.

CREATE OR REPLACE FUNCTION documents_fts_refresh() RETURNS trigger AS $$
BEGIN
  IF coalesce(NEW.path, '') ~* '\.html?$' THEN
    NEW.fts := setweight(to_tsvector('simple', coalesce(NEW.path, '')), 'A')
            || setweight(to_tsvector('simple', coalesce(NEW.fts_tokens, '')), 'B');
  ELSE
    NEW.fts := setweight(to_tsvector('simple', coalesce(NEW.path, '')), 'A')
            || setweight(to_tsvector('simple', coalesce(NEW.body, '')), 'B')
            || setweight(to_tsvector('simple', coalesce(NEW.fts_tokens, '')), 'B');
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

-- Backfill existing .html/.htm rows so previously indexed raw <style>/<script>/HTML markup tokens are purged from documents.fts.
UPDATE documents
   SET fts = setweight(to_tsvector('simple', coalesce(path, '')), 'A')
          || setweight(to_tsvector('simple', coalesce(fts_tokens, '')), 'B')
 WHERE path ~* '\.html?$';
