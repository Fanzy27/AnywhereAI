-- Migration 0007: token scopes (read < write < full). Own work. Additive only.
-- Existing device tokens keep what they could do before (commit + deliver) => 'write'.
-- Existing CLIENT tokens could also create pairing codes and revoke devices before => backfilled to 'full' so nobody is locked out by this upgrade.
-- New pairings default to 'write' (decided in architecture.md §9 #4).

ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'write' CHECK (scope IN ('read', 'write', 'full'));
ALTER TABLE device_tokens ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'write' CHECK (scope IN ('read', 'write', 'full'));
UPDATE device_tokens SET scope = 'full' WHERE role = 'client';
