-- Iteration 3: per-(device, agent) Chief permission tier overrides & user-session stop/archive confirmations. Own work.

CREATE TABLE IF NOT EXISTS agent_device_tiers (
  device_id  TEXT   NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  agent_id   TEXT   NOT NULL,
  tier       TEXT   NOT NULL CHECK (tier IN ('none','read','act')),
  updated_at BIGINT NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (device_id, agent_id)
);

CREATE TABLE IF NOT EXISTS session_action_confirmations (
  id              TEXT    PRIMARY KEY,
  session_id      TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  action          TEXT    NOT NULL CHECK (action IN ('agent_stop','session_archive')),
  reason          TEXT    NOT NULL DEFAULT '',
  drop_queue      BOOLEAN NOT NULL DEFAULT false,
  requested_by    TEXT    NOT NULL DEFAULT 'chief',
  status          TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  decision_reason TEXT,
  created_at      BIGINT  NOT NULL,
  decided_at      BIGINT,
  decided_by      TEXT
);
CREATE INDEX IF NOT EXISTS sac_status_idx ON session_action_confirmations(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS sac_pending_unique ON session_action_confirmations(session_id, action) WHERE status = 'pending';
