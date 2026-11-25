-- Only tasks issued by the built-in Super Agent should wake it for acceptance/follow-up; user/bot tasks stay quiet.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'user';
CREATE INDEX IF NOT EXISTS tasks_origin_state ON tasks(origin, state);
