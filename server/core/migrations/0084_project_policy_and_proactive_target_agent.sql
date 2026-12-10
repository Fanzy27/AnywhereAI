-- Follow-up to 0083_collab_work_order_v4.sql (kept separate so databases that already applied 0083 pass checksum verification).

-- 1. projects: default manager write policy to project_code (opt-in tightening to repo_markdown or vault_only)
ALTER TABLE projects
  ALTER COLUMN code_write_policy SET DEFAULT 'project_code';

-- 2. proactive_rules: optional per-bot scoping so Project Bots can own isolated schedule rules
ALTER TABLE proactive_rules
  ADD COLUMN IF NOT EXISTS target_agent_id TEXT;

CREATE INDEX IF NOT EXISTS proactive_rules_target_agent_idx
  ON proactive_rules (target_agent_id)
  WHERE target_agent_id IS NOT NULL;
