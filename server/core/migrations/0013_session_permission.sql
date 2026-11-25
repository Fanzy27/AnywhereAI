-- Keep native permission selection distinct from directory lease status.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS permission_mode TEXT NOT NULL DEFAULT 'write' CHECK(permission_mode IN ('read','write','full'));
UPDATE sessions SET permission_mode=CASE WHEN writes THEN 'write' ELSE 'read' END;
