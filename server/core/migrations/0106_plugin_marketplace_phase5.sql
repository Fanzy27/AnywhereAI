-- Phase 5 (0.2.0 GA) GitHub-Native Plugin Marketplace, Registry Sources,
-- Triple-Immutable GitHub Provenance, and Revocation Kill-Switch State.
-- Numbering discipline: 0093-0099 reserved for v0.1.x hotfixes; 0.2.0 starts at 0100.
-- Every DDL statement is idempotent so re-runs and partial replays are safe.

-- 1. Configured static GitHub-Native plugin registry sources (default + user custom mirrors/registries).
CREATE TABLE IF NOT EXISTS plugin_registry_sources (
  source_id            TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  base_url             TEXT NOT NULL,
  public_keys_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  mirror_urls_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled              BOOLEAN NOT NULL DEFAULT TRUE,
  is_default           BOOLEAN NOT NULL DEFAULT FALSE,
  last_index_serial      BIGINT NOT NULL DEFAULT 0,
  last_revoked_serial    BIGINT NOT NULL DEFAULT 0,
  last_revoked_etag      TEXT,
  last_revoked_json      JSONB,
  last_revoked_expires_at BIGINT,
  last_index_json        JSONB,
  last_synced_at         BIGINT,
  last_error             TEXT,
  created_at             BIGINT NOT NULL,
  updated_at             BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plugin_registry_sources_enabled
  ON plugin_registry_sources (enabled, is_default DESC, created_at ASC);

-- 2. Triple-immutable GitHub provenance & install origin per installed plugin.
--    Locks github_repo_id + github_owner_id + maintainer_user_ids_json to defend against repo transfer / account takeover.
CREATE TABLE IF NOT EXISTS plugin_provenance (
  plugin_id                 TEXT PRIMARY KEY REFERENCES installed_plugins(plugin_id) ON DELETE CASCADE,
  source_type               TEXT NOT NULL
                            CHECK (source_type IN ('builtin', 'registry', 'sideload_repo', 'sideload_archive', 'dev_dir')),
  source_id                 TEXT,
  repo                      TEXT,
  github_repo_id            BIGINT,
  github_owner_id           BIGINT,
  maintainer_user_ids_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
  installed_version         TEXT NOT NULL,
  asset_sha256              TEXT,
  detail_sha256             TEXT,
  manifest_sha256           TEXT,
  capability_tier           TEXT NOT NULL DEFAULT 'high_risk_human_gate'
                            CHECK (capability_tier IN ('high_risk_human_gate', 'low_risk_auto_index')),
  reviewed_version          TEXT,
  sideloaded                BOOLEAN NOT NULL DEFAULT FALSE,
  installed_dir             TEXT,
  installed_at              BIGINT NOT NULL,
  updated_at                BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plugin_provenance_source
  ON plugin_provenance (source_type, source_id);

-- 3. Active revocation / security advisory alerts detected by the 15-minute ETag revoked.json kill-switch.
--    Composite PK (plugin_id, source_id) prevents custom sources from overwriting/downgrading official revocations.
CREATE TABLE IF NOT EXISTS plugin_revocation_state (
  plugin_id         TEXT NOT NULL,
  source_id         TEXT NOT NULL,
  severity          TEXT NOT NULL CHECK (severity IN ('advisory', 'disable', 'critical_malware')),
  affected_versions TEXT NOT NULL,
  asset_sha256      TEXT,
  reason_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  fixed_in          TEXT,
  issued_at         TEXT NOT NULL,
  revoked_serial    BIGINT NOT NULL DEFAULT 0,
  detected_at       BIGINT NOT NULL,
  auto_disabled_at  BIGINT,
  acknowledged_at   BIGINT,
  PRIMARY KEY (plugin_id, source_id)
);

CREATE INDEX IF NOT EXISTS idx_plugin_revocation_state_severity
  ON plugin_revocation_state (severity, detected_at DESC);
