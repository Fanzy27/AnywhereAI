-- Preserve historical duplicate Chief timelines, retire extra active sessions.
-- Runtime restoration keeps its first persisted Chief binding; initial session
-- is selected here by creation order. No transcript or digest is deleted.
WITH ranked AS (
 SELECT s.id,row_number() OVER(PARTITION BY s.device_id,s.agent_id ORDER BY s.created_at,s.id) AS n
 FROM sessions s JOIN devices d ON d.id=s.device_id
 WHERE s.kind='normal' AND s.state<>'archived' AND EXISTS(
  SELECT 1 FROM jsonb_array_elements(COALESCE(d.node_hello::jsonb->'agents','[]'::jsonb)) a
  WHERE a->>'id'=s.agent_id AND a->>'kind'='super')
), retired AS (
 UPDATE sessions SET state='archived',writes=false WHERE id IN(SELECT id FROM ranked WHERE n>1) RETURNING id
)
UPDATE leases SET released_at=(extract(epoch from clock_timestamp())*1000)::bigint,release_reason='archived'
WHERE session_id IN(SELECT id FROM retired) AND released_at IS NULL;
