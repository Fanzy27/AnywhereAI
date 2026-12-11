-- Migration 0089: Per-Bot native engine permission mode ID (e.g. Antigravity 'turbo'/'auto'/'accept-edits'/'default'/'plan',
-- Claude 'bypassPermissions'/'acceptEdits'/'default'/'plan', Codex/DSH 'danger-full-access'/'workspace-write'/'read-only').
-- NULL means derive the engine's native mode from `permission_mode` ('full' default | 'write' | 'read').
ALTER TABLE bots
  ADD COLUMN IF NOT EXISTS permission_mode_id TEXT;
