-- Migration 0002: sessions, session_events, event_raw, leases, audit_log
-- Own work. Event model follows protocol SessionEvent (seq bigint, source stream/seq/index for dedup).
-- session_digest_head/entry reserved per super-agent-tools §3 (no logic yet).

CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT    PRIMARY KEY,
  agent_id        TEXT    NOT NULL,
  device_id       TEXT    REFERENCES devices(id) ON DELETE SET NULL,
  title           TEXT    NOT NULL DEFAULT '' CHECK (char_length(title) <= 500),
  cwd             TEXT    CHECK (char_length(cwd) <= 4096),
  engine_ref      TEXT    CHECK (char_length(engine_ref) <= 500),
  state           TEXT    NOT NULL DEFAULT 'idle'
                            CHECK (state IN ('running','waiting_user','idle','queued','archived')),
  started_by      TEXT    NOT NULL DEFAULT 'device'
                            CHECK (started_by IN ('you','chief','device')),
  writes          BOOLEAN NOT NULL DEFAULT false,
  task_id         TEXT,
  queued_count    INTEGER NOT NULL DEFAULT 0,
  privacy         TEXT    NOT NULL DEFAULT 'normal'
                            CHECK (privacy IN ('normal','private','sensitive')),
  kind            TEXT    NOT NULL DEFAULT 'normal'
                            CHECK (kind IN ('normal','ask-fork')),
  parent_session_id TEXT  REFERENCES sessions(id) ON DELETE SET NULL,
  turn_count      INTEGER NOT NULL DEFAULT 0,
  turn_active     BOOLEAN NOT NULL DEFAULT false, -- root agent has an open turn (derived by the hub from events)
  last_seq        BIGINT  NOT NULL DEFAULT 0,
  reset_seq       BIGINT  NOT NULL DEFAULT 0,   -- events with seq <= reset_seq are gone; cursors below it need a snapshot
  last_source     JSONB,                         -- source of the newest stored event (resume cursor for the device)
  pending_requests JSONB  NOT NULL DEFAULT '[]', -- open app_request ids
  queue           JSONB   NOT NULL DEFAULT '[]', -- mirrored device queue items
  queue_revision  BIGINT  NOT NULL DEFAULT 0,
  created_at      BIGINT  NOT NULL,
  last_at         BIGINT  NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_device_id  ON sessions(device_id);
CREATE INDEX IF NOT EXISTS sessions_agent_id   ON sessions(agent_id);
CREATE INDEX IF NOT EXISTS sessions_last_at    ON sessions(last_at DESC);
CREATE INDEX IF NOT EXISTS sessions_state      ON sessions(state);

-- session_events: append-only, hub assigns seq.
-- Dedup by source: (session_id, source_stream_id, source_seq, source_index) UNIQUE,
-- and (session_id, seq) UNIQUE (the durable cursor).
CREATE TABLE IF NOT EXISTS session_events (
  id              BIGSERIAL PRIMARY KEY,
  session_id      TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq             BIGINT  NOT NULL,          -- hub-assigned, per-session monotonic
  agent_path      JSONB   NOT NULL DEFAULT '[]',
  kind            TEXT    NOT NULL CHECK (char_length(kind) <= 100),
  payload         JSONB   NOT NULL,          -- event body without the envelope fields stored in columns
  source          JSONB,                     -- original EventSource (loose)
  -- Source triple, all NULL for hub-generated events. When a source exists: stream '' if absent, index 0 if absent.
  source_stream   TEXT,                      -- EventSource.streamId (OAR streamId)
  source_seq      BIGINT,                    -- EventSource.seq (OAR seq, restarts on resume)
  source_index    INTEGER,                   -- EventSource.index (tiebreak within same OAR seq)
  received_at     BIGINT  NOT NULL,
  UNIQUE (session_id, seq),
  -- Dedup: the same source triple is stored once. Hub events (all NULL) never collide (NULLs are distinct).
  UNIQUE (session_id, source_stream, source_seq, source_index)
);
CREATE INDEX IF NOT EXISTS session_events_received_at ON session_events(received_at);

-- event_raw: 30-day retention, debug/replay only. NOT REFERENCED by application logic.
CREATE TABLE IF NOT EXISTS event_raw (
  id              BIGSERIAL PRIMARY KEY,
  session_id      TEXT    NOT NULL,
  received_at     BIGINT  NOT NULL,
  payload         JSONB   NOT NULL
);
CREATE INDEX IF NOT EXISTS event_raw_session ON event_raw(session_id, received_at);
-- Retention: rows older than 30 days are pruned by the maintenance job.

-- leases: directory write lease per device+cwd (architecture.md §3, lease.ts).
CREATE TABLE IF NOT EXISTS leases (
  id              TEXT    PRIMARY KEY,
  device_id       TEXT    NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  session_id      TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  cwd             TEXT    NOT NULL CHECK (char_length(cwd) BETWEEN 1 AND 4096),
  acquired_at     BIGINT  NOT NULL,
  expires_at      BIGINT,
  released_at     BIGINT,
  release_reason  TEXT,
  CHECK (released_at IS NULL OR release_reason IS NOT NULL)
);
-- at most one active lease per device+cwd
CREATE UNIQUE INDEX IF NOT EXISTS leases_one_active ON leases(device_id, cwd) WHERE released_at IS NULL;

-- audit_log: security-relevant actions (pairing, revoke, auth failures).
CREATE TABLE IF NOT EXISTS audit_log (
  id              BIGSERIAL PRIMARY KEY,
  at              BIGINT  NOT NULL,
  actor_kind      TEXT    NOT NULL CHECK (actor_kind IN ('device','admin','system')),
  actor_id        TEXT,
  action          TEXT    NOT NULL CHECK (char_length(action) <= 100),
  target_kind     TEXT,
  target_id       TEXT,
  details         JSONB   NOT NULL DEFAULT '{}',
  ip              TEXT    CHECK (char_length(ip) <= 64)
);
CREATE INDEX IF NOT EXISTS audit_log_at       ON audit_log(at DESC);
CREATE INDEX IF NOT EXISTS audit_log_actor    ON audit_log(actor_id, at DESC);

-- session_digest_head / _entry: reserved, no logic in P1.
CREATE TABLE IF NOT EXISTS session_digest_head (
  session_id      TEXT    PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  agent_id        TEXT    NOT NULL,
  device_id       TEXT,
  engine_ref      TEXT,
  cwd             TEXT,
  title           TEXT,
  started_by      TEXT,
  task_id         TEXT,
  privacy         TEXT    NOT NULL DEFAULT 'normal',
  state           TEXT,
  turn_count      INTEGER NOT NULL DEFAULT 0,
  rolling_summary TEXT,
  topics          JSONB,
  last_turn_at    BIGINT,
  last_event_seq  BIGINT  NOT NULL DEFAULT 0,
  digest_state    TEXT    NOT NULL DEFAULT 'fresh'
                            CHECK (digest_state IN ('fresh','stale','degraded'))
);

CREATE TABLE IF NOT EXISTS session_digest_entry (
  id              BIGSERIAL PRIMARY KEY,
  session_id      TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn            INTEGER NOT NULL CHECK (turn >= 0),
  turn_ref        JSONB,
  query_origin    TEXT,
  query_text      TEXT    CHECK (char_length(query_text) <= 1600),
  query_summary   TEXT    CHECK (char_length(query_summary) <= 480),
  reply_text      TEXT    CHECK (char_length(reply_text) <= 16000),
  reply_summary   TEXT    CHECK (char_length(reply_summary) <= 1200),
  reply_len       INTEGER NOT NULL DEFAULT 0,
  reply_truncated BOOLEAN NOT NULL DEFAULT false,
  outcome         TEXT    NOT NULL CHECK (outcome IN ('done','stopped','failed','interrupted','waiting_user')),
  files_touched   JSONB,
  tools_used      JSONB,
  started_at      BIGINT,
  ended_at        BIGINT,
  tokens          JSONB,
  redacted        BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (session_id, turn)
);
CREATE INDEX IF NOT EXISTS session_digest_entry_session ON session_digest_entry(session_id);
