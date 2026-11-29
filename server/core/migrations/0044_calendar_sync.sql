-- Iteration 5 Contract A: External Calendar Bidirectional Sync (ICS / CalDAV / Feishu). Own work.

CREATE TABLE IF NOT EXISTS calendar_sync_accounts (
  id                    TEXT    PRIMARY KEY,
  provider              TEXT    NOT NULL CHECK (provider IN ('ics', 'caldav', 'feishu')),
  name                  TEXT    NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  url                   TEXT,
  calendar_id           TEXT,
  source_id             TEXT    REFERENCES information_sources(id) ON DELETE SET NULL,
  credentials_enc       TEXT,
  direction             TEXT    NOT NULL DEFAULT 'bidirectional'
                                  CHECK (direction IN ('pull', 'bidirectional')),
  push_new_local_events BOOLEAN NOT NULL DEFAULT false,
  timezone              TEXT    NOT NULL DEFAULT 'Asia/Shanghai',
  sync_token            TEXT,
  ctag                  TEXT,
  etag                  TEXT,
  last_modified         TEXT,
  poll_interval_sec     INTEGER NOT NULL DEFAULT 300 CHECK (poll_interval_sec BETWEEN 30 AND 86400),
  paused                BOOLEAN NOT NULL DEFAULT false,
  last_sync_at          BIGINT,
  status                TEXT    NOT NULL DEFAULT 'idle'
                                  CHECK (status IN ('idle', 'syncing', 'connected', 'auth_required', 'error', 'paused')),
  last_error_code       TEXT,
  last_error            TEXT,
  created_at            BIGINT  NOT NULL,
  updated_at            BIGINT  NOT NULL
);

CREATE TABLE IF NOT EXISTS calendar_event_links (
  id              TEXT    PRIMARY KEY,
  account_id      TEXT    NOT NULL REFERENCES calendar_sync_accounts(id) ON DELETE CASCADE,
  external_uid    TEXT    NOT NULL,
  remote_href     TEXT,
  remote_etag     TEXT,
  remote_seq      INTEGER NOT NULL DEFAULT 0,
  vault_path      TEXT    NOT NULL,
  event_id        TEXT    NOT NULL,
  local_hash      TEXT    NOT NULL,
  remote_hash     TEXT    NOT NULL,
  conflict_state  TEXT    NOT NULL DEFAULT 'clean'
                            CHECK (conflict_state IN ('clean', 'conflict', 'pending_push')),
  last_synced_at  BIGINT  NOT NULL,
  UNIQUE (account_id, external_uid),
  UNIQUE (vault_path, event_id, account_id)
);
CREATE INDEX IF NOT EXISTS cal_links_vault_idx ON calendar_event_links(vault_path, event_id);
CREATE INDEX IF NOT EXISTS cal_links_account_idx ON calendar_event_links(account_id, conflict_state);

CREATE TABLE IF NOT EXISTS calendar_sync_conflicts (
  id              TEXT    PRIMARY KEY,
  account_id      TEXT    NOT NULL REFERENCES calendar_sync_accounts(id) ON DELETE CASCADE,
  link_id         TEXT    NOT NULL REFERENCES calendar_event_links(id) ON DELETE CASCADE,
  vault_path      TEXT    NOT NULL,
  event_id        TEXT    NOT NULL,
  external_uid    TEXT    NOT NULL,
  base_snapshot   JSONB,
  local_snapshot  JSONB   NOT NULL,
  remote_snapshot JSONB   NOT NULL,
  remote_etag     TEXT,
  remote_href     TEXT,
  status          TEXT    NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'resolved')),
  resolution      TEXT    CHECK (resolution IN ('keep_local', 'keep_remote', 'keep_both')),
  created_at      BIGINT  NOT NULL,
  resolved_at     BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS cal_conflicts_pending_link_uniq
  ON calendar_sync_conflicts(link_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS cal_conflicts_status_idx
  ON calendar_sync_conflicts(status, created_at DESC);
