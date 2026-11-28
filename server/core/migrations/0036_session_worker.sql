-- Worker sessions (monitor worker round): an extra, non-permanent conversation owned by a single-session Bot.
-- `worker=false` keeps every existing row's behaviour unchanged; worker rows never show up in ordinary session lists
-- and are the only single-session exception that may be archived.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS worker BOOLEAN NOT NULL DEFAULT false;
