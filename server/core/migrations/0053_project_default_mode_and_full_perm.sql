-- Add native agent permission mode id to projects and switch platform-wide default permission to 'full'.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS default_mode_id TEXT;
ALTER TABLE projects ALTER COLUMN default_permission SET DEFAULT 'full';
ALTER TABLE sessions ALTER COLUMN permission_mode SET DEFAULT 'full';
