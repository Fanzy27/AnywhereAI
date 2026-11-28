-- Migration 0041: Session last_preview column + backfill for normal sessions
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_preview TEXT;

UPDATE sessions s
   SET last_preview = sub.preview
  FROM (
    SELECT DISTINCT ON (session_id)
           session_id,
           LEFT(REGEXP_REPLACE(TRIM(COALESCE(payload->>'input', payload->>'text', '')), '\s+', ' ', 'g'), 140) AS preview
      FROM session_events
     WHERE kind IN ('user_message', 'text_delta')
       AND COALESCE(TRIM(COALESCE(payload->>'input', payload->>'text', '')), '') <> ''
     ORDER BY session_id, seq DESC
  ) sub
 WHERE s.id = sub.session_id
   AND s.privacy = 'normal'
   AND s.last_preview IS NULL
   AND sub.preview <> '';
