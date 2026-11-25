-- Own information-source registry and bounded durable ingestion. Tokens hash only.
CREATE TABLE information_sources (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('wechat','feishu','meeting','email','webhook')),
 name TEXT NOT NULL, paused BOOLEAN NOT NULL DEFAULT false,
 retention_days INTEGER NOT NULL DEFAULT 30 CHECK(retention_days BETWEEN 1 AND 365),
 stale_after_minutes INTEGER NOT NULL DEFAULT 60 CHECK(stale_after_minutes BETWEEN 1 AND 10080),
 cloud_analysis BOOLEAN NOT NULL DEFAULT false,
 token_hash TEXT UNIQUE, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
 last_received_at BIGINT, last_event_at BIGINT, last_heartbeat_at BIGINT,
 error_code TEXT, token_issued_at BIGINT
);
CREATE TABLE source_events (
 id BIGSERIAL PRIMARY KEY, source_id TEXT NOT NULL REFERENCES information_sources(id),
 external_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
 occurred_at BIGINT NOT NULL, received_at BIGINT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('message','email','meeting','note')),
 actor TEXT NOT NULL DEFAULT '', conversation TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', text TEXT NOT NULL,
 UNIQUE(source_id,external_id)
);
CREATE INDEX source_events_page ON source_events(source_id,id DESC);
CREATE INDEX source_events_retention ON source_events(source_id,received_at);
-- Preserve dedupe after raw retention; deleted together with the source.
CREATE TABLE source_event_receipts (
 source_id TEXT NOT NULL REFERENCES information_sources(id),
 external_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
 PRIMARY KEY(source_id,external_id)
);
