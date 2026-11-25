-- Durable Chief wake queue (P0). Events/schedulers enqueue; the Chief runtime claims, delivers and acks. A queued wake
-- survives Core/bridge restarts; dedupe_key prevents the same logical event from waking the model twice.
CREATE TABLE IF NOT EXISTS chief_wakes (
  id            BIGSERIAL PRIMARY KEY,
  kind          TEXT NOT NULL,
  dedupe_key    TEXT UNIQUE,
  text          TEXT NOT NULL CHECK (char_length(text) <= 12000),
  priority      INTEGER NOT NULL DEFAULT 50,
  available_at  BIGINT NOT NULL,
  hidden        BOOLEAN NOT NULL DEFAULT false,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','acked','failed','dropped')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  claimed_at    BIGINT,
  created_at    BIGINT NOT NULL,
  acked_at      BIGINT,
  last_error    TEXT
);
CREATE INDEX IF NOT EXISTS chief_wakes_pending ON chief_wakes(status, available_at, priority DESC, id);
CREATE INDEX IF NOT EXISTS chief_wakes_created ON chief_wakes(created_at DESC);
