-- Migration 0046: backend usage analytics, traceable approval ledger, monitor funnel & materialized snapshots.
-- Own work. Additive only; zero foreign keys to operational tables so audit/research records survive retention purges
-- (answer_ledger 7d, event_raw 30d, source_events 30d) and session/device deletions.

-- 1) Immutable append-only event stream capturing discrete lifecycle transitions, multi-round decisions & failures.
CREATE TABLE IF NOT EXISTS analytics_events (
  id              BIGSERIAL PRIMARY KEY,
  occurred_at     BIGINT    NOT NULL,
  domain          TEXT      NOT NULL CHECK (char_length(domain) BETWEEN 1 AND 64),
  event_type      TEXT      NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 100),
  actor_kind      TEXT      NOT NULL DEFAULT 'system'
                            CHECK (actor_kind IN ('user','chief','monitor','reporter','agent','system')),
  actor_id        TEXT,
  -- Traceability anchors (nullable, intentionally no FK cascade)
  session_id      TEXT,
  device_id       TEXT,
  agent_id        TEXT,
  task_id         TEXT,
  source_id       TEXT,
  window_id       TEXT,
  candidate_id    TEXT,
  proposal_id     TEXT,
  acceptance_id   TEXT,
  request_id      TEXT,
  changeset_id    TEXT,
  -- Session conversation segment anchors
  seq_from        BIGINT,
  seq_to          BIGINT,
  turn_number     INTEGER,
  -- Structured outcome / scrubbed user remark
  outcome         TEXT,
  note            TEXT,
  payload         JSONB     NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key      TEXT      UNIQUE
);
CREATE INDEX IF NOT EXISTS analytics_events_occurred ON analytics_events(occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_events_domain_type ON analytics_events(domain, event_type, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_events_session ON analytics_events(session_id, occurred_at DESC) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_events_candidate ON analytics_events(candidate_id) WHERE candidate_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_events_proposal ON analytics_events(proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_events_request ON analytics_events(session_id, request_id) WHERE request_id IS NOT NULL;

-- 2) Unified traceable approval & human-decision ledger across all 8 platform decision gates.
CREATE TABLE IF NOT EXISTS analytics_approvals (
  id                  TEXT      PRIMARY KEY,
  source_key          TEXT      NOT NULL UNIQUE,
  category            TEXT      NOT NULL CHECK (category IN (
                        'session_approval', 'session_question',
                        'candidate_doc_patch', 'candidate_todo',
                        'proposal_gate1', 'acceptance_gate2',
                        'task_review', 'doc_approval'
                      )),
  status              TEXT      NOT NULL DEFAULT 'pending' CHECK (status IN (
                        'pending', 'approved', 'auto_approved', 'rejected',
                        'deferred', 'cancelled', 'timeout', 'expired', 'unknown'
                      )),
  raw_decision        TEXT,
  decided_by          TEXT,
  note                TEXT,
  reason              TEXT,
  reply_delivery      TEXT,
  edited_by_user      BOOLEAN   NOT NULL DEFAULT false,
  title               TEXT,
  action              TEXT,
  detail              TEXT,
  risk                TEXT,
  -- End-to-end provenance anchors
  session_id          TEXT,
  chief_session_id    TEXT,
  monitor_session_id  TEXT,
  device_id           TEXT,
  agent_id            TEXT,
  agent_kind          TEXT,
  model               TEXT,
  effort              TEXT,
  request_id          TEXT,
  call_id             TEXT,
  source_id           TEXT,
  window_id           TEXT,
  candidate_id        TEXT,
  proposal_id         TEXT,
  acceptance_id       TEXT,
  task_id             TEXT,
  changeset_id        TEXT,
  -- Conversation segment traceability (exact session_events seq range + bounded scrubbed snapshot)
  turn_number         INTEGER,
  request_seq         BIGINT,
  resolved_seq        BIGINT,
  segment_from_seq    BIGINT,
  segment_to_seq      BIGINT,
  segment_snapshot    JSONB     NOT NULL DEFAULT '{}'::jsonb,
  metadata            JSONB     NOT NULL DEFAULT '{}'::jsonb,
  requested_at        BIGINT    NOT NULL,
  decided_at          BIGINT,
  latency_ms          BIGINT,
  updated_at          BIGINT    NOT NULL
);
CREATE INDEX IF NOT EXISTS analytics_approvals_category_status ON analytics_approvals(category, status, requested_at DESC);
CREATE INDEX IF NOT EXISTS analytics_approvals_requested ON analytics_approvals(requested_at DESC);
CREATE INDEX IF NOT EXISTS analytics_approvals_session ON analytics_approvals(session_id, request_seq) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_approvals_candidate ON analytics_approvals(candidate_id) WHERE candidate_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_approvals_proposal ON analytics_approvals(proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_approvals_task ON analytics_approvals(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_approvals_changeset ON analytics_approvals(changeset_id) WHERE changeset_id IS NOT NULL;

-- 3) Monitor pipeline & task disposition funnel (one traceable row per candidate + derived todo lineage).
CREATE TABLE IF NOT EXISTS analytics_monitor_items (
  candidate_id              TEXT      PRIMARY KEY,
  parent_candidate_id       TEXT,
  source_id                 TEXT      NOT NULL,
  source_kind               TEXT,
  source_name               TEXT,
  subject_id                TEXT,
  subject_kind              TEXT,
  window_id                 TEXT,
  monitor_session_id        TEXT,
  kind                      TEXT      NOT NULL CHECK (kind IN ('doc_patch','todo','task')),
  origin_kind               TEXT      NOT NULL DEFAULT 'monitor'
                                      CHECK (origin_kind IN ('monitor','derived_from_task')),
  title                     TEXT      NOT NULL,
  confidence                REAL,
  evidence_snapshot         JSONB     NOT NULL DEFAULT '[]'::jsonb,
  disposition               TEXT      NOT NULL DEFAULT 'pending' CHECK (disposition IN (
                              'pending',
                              'super_agent_done',
                              'converted_to_todo_direct',
                              'converted_to_todo_pending',
                              'converted_to_proposal',
                              'discarded_by_super_agent',
                              'infeasible_discarded',
                              'user_approved_applied',
                              'auto_applied',
                              'user_rejected',
                              'needs_review',
                              'expired'
                            )),
  raw_status                TEXT      NOT NULL DEFAULT 'pending',
  decided_by                TEXT,
  resolution_summary        TEXT,
  resolution_doc_path       TEXT,
  wake_id                   BIGINT,
  chief_session_id          TEXT,
  chief_seq_from            BIGINT,
  chief_seq_to              BIGINT,
  derived_todo_candidate_id TEXT,
  proposal_id               TEXT,
  proposal_status           TEXT,
  task_id                   TEXT,
  task_state                TEXT,
  execution_session_id      TEXT,
  acceptance_id             TEXT,
  acceptance_status         TEXT,
  applied_changeset_id      TEXT,
  reverted_at               BIGINT,
  edited_by_user            BOOLEAN   NOT NULL DEFAULT false,
  metadata                  JSONB     NOT NULL DEFAULT '{}'::jsonb,
  created_at                BIGINT    NOT NULL,
  resolved_at               BIGINT,
  evaluation_latency_ms     BIGINT,
  updated_at                BIGINT    NOT NULL
);
CREATE INDEX IF NOT EXISTS analytics_monitor_items_kind_disp ON analytics_monitor_items(kind, disposition, created_at DESC);
CREATE INDEX IF NOT EXISTS analytics_monitor_items_source ON analytics_monitor_items(source_id, created_at DESC);
CREATE INDEX IF NOT EXISTS analytics_monitor_items_window ON analytics_monitor_items(window_id) WHERE window_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_monitor_items_parent ON analytics_monitor_items(parent_candidate_id) WHERE parent_candidate_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_monitor_items_proposal ON analytics_monitor_items(proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_monitor_items_changeset ON analytics_monitor_items(applied_changeset_id) WHERE applied_changeset_id IS NOT NULL;

-- 4) Materialized cumulative and daily summary snapshots (+ instance metadata for future volunteer uploads).
CREATE TABLE IF NOT EXISTS analytics_snapshots (
  snapshot_key    TEXT      PRIMARY KEY,
  scope           TEXT      NOT NULL CHECK (scope IN ('cumulative','daily','meta')),
  period_key      TEXT      NOT NULL,
  schema_version  INTEGER   NOT NULL DEFAULT 1,
  from_at         BIGINT,
  to_at           BIGINT,
  generated_at    BIGINT    NOT NULL,
  summary         JSONB     NOT NULL
);
CREATE INDEX IF NOT EXISTS analytics_snapshots_scope ON analytics_snapshots(scope, period_key DESC);
