-- Migration 0076: Explicit bot_kind on agent tokens and pairing codes for per-bot credential isolation. Own work. Additive only.
-- Separates built-in Chief, Monitor, Reporter, Project, Custom Subordinate, and External Bots cryptographically
-- at the token layer instead of sharing Chief's token with self-declared identity headers.

ALTER TABLE device_tokens
  ADD COLUMN IF NOT EXISTS bot_kind TEXT
    CHECK (bot_kind IS NULL OR bot_kind IN ('chief', 'monitor', 'reporter', 'project', 'custom', 'external'));

ALTER TABLE pairing_codes
  ADD COLUMN IF NOT EXISTS bot_kind TEXT
    CHECK (bot_kind IS NULL OR bot_kind IN ('chief', 'monitor', 'reporter', 'project', 'custom', 'external'));

-- Backfill existing tokens cleanly from legacy (agent_scope, agent_id, project_id) columns.
UPDATE device_tokens
   SET bot_kind = 'project'
 WHERE bot_kind IS NULL
   AND project_id IS NOT NULL;

UPDATE device_tokens
   SET bot_kind = 'chief'
 WHERE bot_kind IS NULL
   AND agent_scope = true
   AND agent_id IS NULL
   AND project_id IS NULL;

UPDATE device_tokens t
   SET bot_kind = CASE
     WHEN t.agent_id = 'ag_reporter'
       OR EXISTS (
         SELECT 1 FROM agent_tool_policies p
          WHERE p.agent_id = t.agent_id AND p.tool = 'report_deliver' AND p.allowed = true
       )
     THEN 'reporter'
     ELSE 'monitor'
   END
 WHERE t.bot_kind IS NULL
   AND t.agent_scope = true
   AND t.agent_id IS NOT NULL
   AND t.project_id IS NULL;

CREATE INDEX IF NOT EXISTS device_tokens_active_agent_idx
  ON device_tokens (agent_id)
  WHERE agent_scope = true AND agent_id IS NOT NULL AND revoked_at IS NULL;
