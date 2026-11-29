-- Migration 0047: Super Agent MCP server registry, encrypted credentials, per-agent bindings, and OAuth attempts.
-- Own work. Built-in worker isolation and credential secrecy are enforced across schema, service, and API layers.

CREATE TABLE IF NOT EXISTS mcp_servers (
  id                  TEXT    PRIMARY KEY,
  slug                TEXT    NOT NULL CHECK (lower(slug) <> 'anywhere'),
  name                TEXT    NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  enabled             BOOLEAN NOT NULL DEFAULT true,
  transport           TEXT    NOT NULL CHECK (transport IN ('streamable-http', 'sse', 'stdio')),
  url                 TEXT,
  command             TEXT,
  args_json           JSONB   NOT NULL DEFAULT '[]'::jsonb,
  cwd                 TEXT,
  auth_type           TEXT    NOT NULL DEFAULT 'none'
                              CHECK (auth_type IN ('none', 'api_key', 'bearer', 'headers', 'oauth2')),
  auth_config_json    JSONB   NOT NULL DEFAULT '{}'::jsonb,
  auth_status         TEXT    NOT NULL DEFAULT 'unconfigured'
                              CHECK (auth_status IN ('unconfigured', 'signed_out', 'authorizing', 'authorized', 'expired', 'needs_reauth', 'error')),
  connection_status   TEXT    NOT NULL DEFAULT 'unknown'
                              CHECK (connection_status IN ('disabled', 'unknown', 'connecting', 'connected', 'error')),
  last_error          TEXT,
  last_tested_at      BIGINT,
  last_latency_ms     INTEGER,
  server_info_json    JSONB,
  instructions        TEXT,
  cached_tools_json   JSONB   NOT NULL DEFAULT '[]'::jsonb,
  tool_call_timeout_ms INTEGER,
  version             INTEGER NOT NULL DEFAULT 1,
  created_at          BIGINT  NOT NULL,
  updated_at          BIGINT  NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS mcp_servers_slug_lower_idx ON mcp_servers (lower(slug));

CREATE TABLE IF NOT EXISTS mcp_server_credentials (
  server_id           TEXT    PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
  secrets_enc         TEXT,
  oauth_tokens_enc    TEXT,
  oauth_meta_json     JSONB   NOT NULL DEFAULT '{}'::jsonb,
  grant_version       INTEGER NOT NULL DEFAULT 1,
  updated_at          BIGINT  NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_agent_bindings (
  server_id           TEXT    NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  agent_id            TEXT    NOT NULL,
  enabled             BOOLEAN NOT NULL DEFAULT true,
  allowed_tools_json  JSONB,
  created_at          BIGINT  NOT NULL,
  updated_at          BIGINT  NOT NULL,
  PRIMARY KEY (server_id, agent_id)
);

CREATE INDEX IF NOT EXISTS mcp_agent_bindings_agent_idx ON mcp_agent_bindings (agent_id);

CREATE TABLE IF NOT EXISTS mcp_oauth_attempts (
  flow_id             TEXT    PRIMARY KEY,
  server_id           TEXT    NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  state_hash          TEXT    NOT NULL UNIQUE,
  code_verifier_enc   TEXT    NOT NULL,
  redirect_uri        TEXT    NOT NULL,
  issuer              TEXT,
  resource            TEXT,
  status              TEXT    NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'completed', 'failed', 'expired')),
  error               TEXT,
  created_at          BIGINT  NOT NULL,
  expires_at          BIGINT  NOT NULL,
  completed_at        BIGINT
);

CREATE INDEX IF NOT EXISTS mcp_oauth_attempts_expires_idx ON mcp_oauth_attempts (expires_at);
