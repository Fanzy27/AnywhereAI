-- Own durable receipt routing: each accepted agent input returns at most one
-- completion to its requester, even after the Chief feed reconnects/restarts.
CREATE TABLE IF NOT EXISTS agent_dispatch_receipts (
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  input_id TEXT NOT NULL,
  from_session TEXT REFERENCES sessions(id),
  reply_to TEXT NOT NULL CHECK (reply_to IN ('chief','user')),
  agent_id TEXT NOT NULL,
  device_id TEXT,
  task_id TEXT,
  intent_id BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  completed_turn INTEGER,
  completed_at BIGINT,
  completion JSONB,
  delivered_at BIGINT,
  PRIMARY KEY(actor,request_id)
);
CREATE INDEX IF NOT EXISTS agent_dispatch_pending ON agent_dispatch_receipts(session_id,created_at) WHERE completed_at IS NULL;
