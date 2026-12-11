-- Migration 0086: Per-Bot execution permission mode ('read' | 'write' | 'full').
-- Defaults to 'full' (highest permission mode) for Chief, custom, project, and external bots;
-- built-in locked workers preserve their strict Batch 1 boundaries ('read' for monitor, 'write' for reporter).
ALTER TABLE bots
  ADD COLUMN IF NOT EXISTS permission_mode TEXT NOT NULL DEFAULT 'full'
    CHECK (permission_mode IN ('read', 'write', 'full'));

UPDATE bots SET permission_mode = 'read' WHERE kind = 'monitor' AND permission_mode <> 'read';
UPDATE bots SET permission_mode = 'write' WHERE kind = 'reporter' AND permission_mode <> 'write';
