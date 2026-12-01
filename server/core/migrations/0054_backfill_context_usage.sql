-- Backfill missing `usage.context.tokens` on historical `usage` session events.
--
-- DSH / Super Agent / server-bot previously emitted only `usage.tokens` (with disjoint
-- `input`, `cacheRead`, `cacheWrite`), omitting `usage.context`, which caused the frontend
-- to display 0 context usage. Claude stream-json/SSH (`agent_id = 'claude'`) also emitted
-- only `usage.tokens`, where `tokens.input` already sums uncached + cacheRead + cacheWrite.
--
-- `contextWindow` was not persisted historically and stays NULL here; the UI resolves the
-- denominator live from the agent's model catalog.

-- 1) DSH / Super Agent / server-bot sessions: disjoint sum (input + cacheRead + cacheWrite).
UPDATE session_events se
SET payload = jsonb_set(
  se.payload,
  '{usage,context}',
  jsonb_build_object(
    'tokens',
    (
      CASE WHEN (se.payload->'usage'->'tokens'->>'input') ~ '^[0-9]+(\.[0-9]+)?$'
        THEN FLOOR((se.payload->'usage'->'tokens'->>'input')::numeric)::bigint ELSE 0 END
      + CASE WHEN (se.payload->'usage'->'tokens'->>'cacheRead') ~ '^[0-9]+(\.[0-9]+)?$'
        THEN FLOOR((se.payload->'usage'->'tokens'->>'cacheRead')::numeric)::bigint ELSE 0 END
      + CASE WHEN (se.payload->'usage'->'tokens'->>'cacheWrite') ~ '^[0-9]+(\.[0-9]+)?$'
        THEN FLOOR((se.payload->'usage'->'tokens'->>'cacheWrite')::numeric)::bigint ELSE 0 END
    ),
    'contextWindow', NULL,
    'percent', NULL
  ),
  true
)
FROM sessions s
LEFT JOIN devices d ON d.id = s.device_id
WHERE se.session_id = s.id
  AND se.kind = 'usage'
  AND se.payload->'usage'->'context' IS NULL
  AND se.payload->'usage'->'tokens' IS NOT NULL
  AND (
    s.agent_id IN ('chief', 'dsh')
    OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(d.node_hello->'agents', '[]'::jsonb)) a
      WHERE a->>'id' = s.agent_id
        AND (a->>'kind' IN ('super', 'server-bot') OR a->>'id' = 'dsh')
    )
  )
  AND (
    CASE WHEN (se.payload->'usage'->'tokens'->>'input') ~ '^[0-9]+(\.[0-9]+)?$'
      THEN FLOOR((se.payload->'usage'->'tokens'->>'input')::numeric)::bigint ELSE 0 END
    + CASE WHEN (se.payload->'usage'->'tokens'->>'cacheRead') ~ '^[0-9]+(\.[0-9]+)?$'
      THEN FLOOR((se.payload->'usage'->'tokens'->>'cacheRead')::numeric)::bigint ELSE 0 END
    + CASE WHEN (se.payload->'usage'->'tokens'->>'cacheWrite') ~ '^[0-9]+(\.[0-9]+)?$'
      THEN FLOOR((se.payload->'usage'->'tokens'->>'cacheWrite')::numeric)::bigint ELSE 0 END
  ) > 0;

-- 2) Claude stream-json/SSH sessions: `tokens.input` already includes cacheRead + cacheWrite.
UPDATE session_events se
SET payload = jsonb_set(
  se.payload,
  '{usage,context}',
  jsonb_build_object(
    'tokens',
    FLOOR((se.payload->'usage'->'tokens'->>'input')::numeric)::bigint,
    'contextWindow', NULL,
    'percent', NULL
  ),
  true
)
FROM sessions s
WHERE se.session_id = s.id
  AND se.kind = 'usage'
  AND se.payload->'usage'->'context' IS NULL
  AND se.payload->'usage'->'tokens' IS NOT NULL
  AND s.agent_id = 'claude'
  AND (se.payload->'usage'->'tokens'->>'input') ~ '^[0-9]+(\.[0-9]+)?$'
  AND FLOOR((se.payload->'usage'->'tokens'->>'input')::numeric)::bigint > 0;
