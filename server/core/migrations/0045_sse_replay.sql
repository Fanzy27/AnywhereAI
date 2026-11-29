-- Iteration 5 Contract B: Durable SSE replay log & pruning watermarks across Core restarts. Own work.

CREATE TABLE IF NOT EXISTS sse_replay_events (
  id          BIGSERIAL PRIMARY KEY,
  stream_kind TEXT      NOT NULL CHECK (stream_kind IN ('client', 'chief')),
  stream_seq  BIGINT    NOT NULL,
  event_type  TEXT      NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 64),
  session_id  TEXT,
  payload     JSONB     NOT NULL,
  created_at  BIGINT    NOT NULL,
  UNIQUE (stream_kind, stream_seq)
);
CREATE INDEX IF NOT EXISTS sse_replay_kind_seq_idx ON sse_replay_events(stream_kind, stream_seq ASC);
CREATE INDEX IF NOT EXISTS sse_replay_created_idx ON sse_replay_events(created_at ASC);

CREATE TABLE IF NOT EXISTS sse_replay_watermarks (
  stream_kind      TEXT   PRIMARY KEY CHECK (stream_kind IN ('client', 'chief')),
  pruned_before_id BIGINT NOT NULL DEFAULT 0,
  updated_at       BIGINT NOT NULL
);
INSERT INTO sse_replay_watermarks(stream_kind, pruned_before_id, updated_at)
VALUES ('client', 0, 0), ('chief', 0, 0)
ON CONFLICT (stream_kind) DO NOTHING;
