-- Migration 0009: session digest store completion (search + freshness), agent-scope tokens, tasks, message ledger, tool idempotency, device tiers.
-- Own work. Additive only (no existing column changes). super-agent-tools.md §3, §4, §7.

-- ── agent-scope tokens (the Chief runtime) ─────────────────────────────────────────────────────────────────────────
-- An agent token is a `client` token whose scope stays 'read' but which is flagged `agent_scope`: AuthService.authenticate() refuses it everywhere
-- except the endpoints that opt in (MCP, chief events/board), so it can neither approve proposals, nor pair devices, nor use the normal client API.
ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS agent_scope BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE device_tokens ADD COLUMN IF NOT EXISTS agent_scope BOOLEAN NOT NULL DEFAULT false;

-- ── digest: live-turn info (freshness 'stale' shows the running query) + full-text search over entries ───────────────
ALTER TABLE session_digest_head  ADD COLUMN IF NOT EXISTS live_query TEXT CHECK (char_length(live_query) <= 480);
ALTER TABLE session_digest_head  ADD COLUMN IF NOT EXISTS live_since BIGINT;
ALTER TABLE session_digest_entry ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'live' CHECK (source IN ('live','push','pull'));
ALTER TABLE session_digest_entry ADD COLUMN IF NOT EXISTS fts_tokens TEXT NOT NULL DEFAULT '';
ALTER TABLE session_digest_entry ADD COLUMN IF NOT EXISTS fts TSVECTOR NOT NULL DEFAULT ''::tsvector;

-- 'simple' config (language neutral); CJK runs are segmented by the application-layer tokenizer into fts_tokens (same hook as documents).
CREATE OR REPLACE FUNCTION session_digest_entry_fts_refresh() RETURNS trigger AS $$
BEGIN
  NEW.fts := setweight(to_tsvector('simple', coalesce(NEW.query_summary, '')), 'B')
          || setweight(to_tsvector('simple', coalesce(NEW.reply_summary, '')), 'B')
          || setweight(to_tsvector('simple', coalesce(NEW.reply_text, '')), 'C')
          || setweight(to_tsvector('simple', coalesce(NEW.fts_tokens, '')), 'B');
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS session_digest_entry_fts_trg ON session_digest_entry;
CREATE TRIGGER session_digest_entry_fts_trg BEFORE INSERT OR UPDATE OF query_summary, reply_summary, reply_text, fts_tokens ON session_digest_entry
  FOR EACH ROW EXECUTE FUNCTION session_digest_entry_fts_refresh();
CREATE INDEX IF NOT EXISTS session_digest_entry_fts_idx ON session_digest_entry USING GIN (fts);
CREATE INDEX IF NOT EXISTS session_digest_entry_ended   ON session_digest_entry(ended_at DESC);
CREATE INDEX IF NOT EXISTS session_digest_head_agent    ON session_digest_head(agent_id);
CREATE INDEX IF NOT EXISTS session_digest_head_task     ON session_digest_head(task_id) WHERE task_id IS NOT NULL;

-- ── tasks (core is the single source of truth; protocol task.ts vocabulary) ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tasks (
  id          TEXT   PRIMARY KEY,
  title       TEXT   NOT NULL CHECK (char_length(title) BETWEEN 1 AND 500),
  goal        TEXT   NOT NULL DEFAULT '' CHECK (char_length(goal) <= 20000),
  state       TEXT   NOT NULL DEFAULT 'queued'
                CHECK (state IN ('queued','running','paused','manual','waiting_user','waiting_device','review','done','failed','cancelled')),
  agent_id    TEXT,
  device_id   TEXT,
  proposal_id TEXT,
  progress    REAL   CHECK (progress IS NULL OR (progress >= 0 AND progress <= 1)),
  done_when   JSONB  NOT NULL DEFAULT '[]',
  result      TEXT   CHECK (char_length(result) <= 20000),
  evidence    JSONB,
  session_ids JSONB  NOT NULL DEFAULT '[]',
  created_by  TEXT   NOT NULL,
  started_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state);

-- ── message ledger: append-only "who told whom what" (intent -> delivered|failed|answered|stopped) ────────────────────
-- No foreign keys on purpose: the record outlives sessions/devices. UPDATE and DELETE are refused by a trigger.
CREATE TABLE IF NOT EXISTS message_ledger (
  id           BIGSERIAL PRIMARY KEY,
  at           BIGINT NOT NULL,
  actor        TEXT   NOT NULL,
  tool         TEXT   NOT NULL CHECK (char_length(tool) <= 64),
  kind         TEXT   NOT NULL CHECK (kind IN ('intent','delivered','answered','failed','stopped')),
  intent_id    BIGINT,
  session_id   TEXT,
  agent_id     TEXT,
  device_id    TEXT,
  request_id   TEXT,
  task_id      TEXT,
  from_session TEXT,
  summary      TEXT   NOT NULL DEFAULT '' CHECK (char_length(summary) <= 2000),
  details      JSONB  NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS message_ledger_session ON message_ledger(session_id, id DESC);
CREATE INDEX IF NOT EXISTS message_ledger_actor   ON message_ledger(actor, tool, at DESC);
CREATE INDEX IF NOT EXISTS message_ledger_at      ON message_ledger(at DESC);
CREATE OR REPLACE FUNCTION message_ledger_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'message_ledger is append-only';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS message_ledger_no_update ON message_ledger;
CREATE TRIGGER message_ledger_no_update BEFORE UPDATE OR DELETE ON message_ledger FOR EACH ROW EXECUTE FUNCTION message_ledger_append_only();

-- ── idempotency of Chief tool calls (same actor + request_id + same params => first response replayed) ─────────────────
CREATE TABLE IF NOT EXISTS tool_requests (
  actor       TEXT   NOT NULL,
  request_id  TEXT   NOT NULL,
  tool        TEXT   NOT NULL,
  params_hash TEXT   NOT NULL,
  status      TEXT   NOT NULL CHECK (status IN ('sending','done','unknown')),
  response    JSONB,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  PRIMARY KEY (actor, request_id)
);
CREATE INDEX IF NOT EXISTS tool_requests_created ON tool_requests(created_at);

-- ── per device permission tier granted to the Chief (only the user changes it; default from config) ──────────────────
CREATE TABLE IF NOT EXISTS device_agent_tier (
  device_id  TEXT   PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  tier       TEXT   NOT NULL CHECK (tier IN ('none','read','act')),
  updated_at BIGINT NOT NULL,
  updated_by TEXT
);
