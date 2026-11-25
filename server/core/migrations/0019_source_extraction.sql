-- Information-source extraction pipeline (docs/backend/source-extraction-pipeline.md).
-- Additive only: windows, candidates, proposals, delivery acceptances, per-source analysis policy,
-- per-agent tool policy (monitor bot) and durable notices the monitor sends to Anywhere.
-- Core stays the single source of truth; every applied write still goes through docs.commit().

-- ── windows: one readable slice of a source conversation ────────────────────────────────────────────────
CREATE TABLE source_windows (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES information_sources(id) ON DELETE CASCADE,
  subject_id TEXT,
  subject_kind TEXT,
  from_event_id BIGINT NOT NULL,
  to_event_id BIGINT NOT NULL,
  event_count INTEGER NOT NULL CHECK (event_count >= 0),
  first_occurred_at BIGINT,
  last_occurred_at BIGINT,
  closed_reason TEXT NOT NULL DEFAULT 'idle' CHECK (closed_reason IN ('idle','size','meeting_end','manual','import_end')),
  state TEXT NOT NULL DEFAULT 'closed' CHECK (state IN ('closed','processing','done','skipped','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at BIGINT,
  last_error TEXT,
  closed_at BIGINT NOT NULL,
  processed_at BIGINT,
  UNIQUE (source_id, subject_id, from_event_id)
);
CREATE INDEX source_windows_queue ON source_windows(state, closed_at);
CREATE INDEX source_windows_source ON source_windows(source_id, to_event_id DESC);

-- ── one row per model call, for cost accounting and replay ──────────────────────────────────────────────
CREATE TABLE extraction_runs (
  id TEXT PRIMARY KEY,
  window_id TEXT REFERENCES source_windows(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN ('screen','extract','assess')),
  model TEXT,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  outcome TEXT CHECK (outcome IN ('none','candidates','skipped','failed')),
  error_code TEXT,
  started_at BIGINT NOT NULL,
  ended_at BIGINT
);
CREATE INDEX extraction_runs_recent ON extraction_runs(started_at DESC);

-- ── candidates: the only thing the monitor may produce ──────────────────────────────────────────────────
CREATE TABLE candidates (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES information_sources(id) ON DELETE CASCADE,
  window_id TEXT REFERENCES source_windows(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('doc_patch','todo','task')),
  title TEXT NOT NULL,
  payload JSONB NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  evidence JSONB NOT NULL DEFAULT '[]',
  dedupe JSONB,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','needs_review','approved','rejected','applied','superseded','expired')),
  decided_by TEXT,
  decided_at BIGINT,
  decision_reason TEXT,
  applied_changeset_id TEXT,
  proposal_id TEXT,
  idempotency_key TEXT UNIQUE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT
);
CREATE INDEX candidates_queue ON candidates(status, created_at DESC);
CREATE INDEX candidates_source ON candidates(source_id, created_at DESC);
CREATE INDEX candidates_window ON candidates(window_id);

-- ── proposals: Anywhere's assessment (who/where + message + doneWhen + side effects) ────────────────────
CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  candidate_id TEXT REFERENCES candidates(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  done_when JSONB NOT NULL DEFAULT '[]',
  target JSONB NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  side_effects JSONB NOT NULL DEFAULT '[]',
  budget JSONB,
  risk TEXT NOT NULL DEFAULT 'medium' CHECK (risk IN ('low','medium','high')),
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('draft','pending','approved','dispatched','running','awaiting_acceptance','done','failed','rejected','deferred')),
  task_id TEXT,
  result_summary TEXT,
  rejection_reason TEXT,
  evidence JSONB,
  acceptance_mode TEXT NOT NULL DEFAULT 'user' CHECK (acceptance_mode IN ('user','auto')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX proposals_queue ON proposals(status, created_at DESC);

-- ── delivery acceptances: the second approval gate ──────────────────────────────────────────────────────
CREATE TABLE acceptances (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  task_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  summary TEXT,
  diff JSONB,
  evidence JSONB,
  decided_by TEXT,
  decided_at BIGINT,
  reason TEXT,
  created_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX acceptances_pending ON acceptances(proposal_id) WHERE status = 'pending';

-- ── per-source analysis policy (graded approval; L1 approve is the shipped default) ─────────────────────
CREATE TABLE extraction_policies (
  source_id TEXT PRIMARY KEY REFERENCES information_sources(id) ON DELETE CASCADE,
  default_level TEXT NOT NULL DEFAULT 'approve' CHECK (default_level IN ('off','approve','auto_append','auto_all')),
  rules JSONB NOT NULL DEFAULT '[]',
  daily_cap INTEGER NOT NULL DEFAULT 20,
  updated_at BIGINT NOT NULL
);

-- ── per-agent tool policy: the monitor bot must not receive the Chief's agent_* tools ───────────────────
CREATE TABLE agent_tool_policies (
  agent_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  allowed BOOLEAN NOT NULL DEFAULT true,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (agent_id, tool)
);

-- ── durable notices from the monitor to Anywhere (notify_anywhere); read on the Chief's next wake ───────
CREATE TABLE chief_notices (
  id TEXT PRIMARY KEY,
  from_agent TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('note','question','blocker','done')),
  subject TEXT NOT NULL,
  text TEXT NOT NULL,
  refs JSONB NOT NULL DEFAULT '[]',
  created_at BIGINT NOT NULL,
  read_at BIGINT
);
CREATE INDEX chief_notices_queue ON chief_notices(read_at, created_at);

-- ── bind agent-scope tokens to a concrete bot (the monitor has a different tool set) ────────────────────
ALTER TABLE device_tokens ADD COLUMN agent_id TEXT;
ALTER TABLE pairing_codes ADD COLUMN agent_id TEXT;
CREATE INDEX device_tokens_agent ON device_tokens(agent_id) WHERE agent_id IS NOT NULL;
