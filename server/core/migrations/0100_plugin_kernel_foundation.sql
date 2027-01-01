-- Phase 0 (0.2.0) Plugin Microkernel Foundation Schema.
-- Numbering discipline: 0093–0099 are strictly reserved for v0.1.x hotfixes; 0.2.0 starts at 0100.
-- Every table and index uses idempotent IF NOT EXISTS so re-runs and partial replays are safe.

-- 1. Cross-entity work links: associates kernel sessions/tasks/dispatch receipts with plugin/domain entities
--    (e.g. daily.todo, inbox.acceptance) and records human unlock timestamps for Human-Stop Hard Halt decoupling.
CREATE TABLE IF NOT EXISTS work_links (
  id                   TEXT PRIMARY KEY,
  session_id           TEXT,
  task_id              TEXT,
  dispatch_receipt_id  TEXT,
  entity_kind          TEXT NOT NULL,
  entity_id            TEXT NOT NULL,
  entity_meta          JSONB NOT NULL DEFAULT '{}'::jsonb,
  unlocked_by_human_at BIGINT,
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_work_links_tuple
  ON work_links (entity_kind, entity_id, COALESCE(session_id, ''), COALESCE(task_id, ''), COALESCE(dispatch_receipt_id, ''));
CREATE INDEX IF NOT EXISTS idx_work_links_entity
  ON work_links (entity_kind, entity_id);
CREATE INDEX IF NOT EXISTS idx_work_links_session
  ON work_links (session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_work_links_task
  ON work_links (task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_work_links_receipt
  ON work_links (dispatch_receipt_id) WHERE dispatch_receipt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_work_links_unlock
  ON work_links (entity_kind, entity_id, unlocked_by_human_at DESC) WHERE unlocked_by_human_at IS NOT NULL;

-- 2. Kernel Bot executor-switch handoffs (decouples Bot executor switching from anywhere.docs Vault writes;
--    anywhere.docs can optionally mirror rows to Vault markdown via Outbox `bot.switched`).
CREATE TABLE IF NOT EXISTS bot_handoffs (
  id                   TEXT PRIMARY KEY,
  bot_id               TEXT NOT NULL,
  project_id           TEXT,
  from_executor        TEXT,
  to_executor          TEXT,
  from_session_id      TEXT,
  to_session_id        TEXT,
  summary_markdown     TEXT NOT NULL,
  extra_context        JSONB NOT NULL DEFAULT '{}'::jsonb,
  mirrored_doc_path    TEXT,
  created_at           BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_handoffs_bot
  ON bot_handoffs (bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_handoffs_project
  ON bot_handoffs (project_id, created_at DESC) WHERE project_id IS NOT NULL;

-- 3. Kernel lightweight Bot KV memory fallback (serves Bot memory when anywhere.docs is uninstalled).
CREATE TABLE IF NOT EXISTS bot_kv_memory (
  bot_id               TEXT NOT NULL,
  mem_key              TEXT NOT NULL,
  content              TEXT NOT NULL,
  metadata             JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by           TEXT,
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL,
  PRIMARY KEY (bot_id, mem_key)
);

CREATE INDEX IF NOT EXISTS idx_bot_kv_memory_bot_updated
  ON bot_kv_memory (bot_id, updated_at DESC);

-- 4. Multi-plugin project Bot bindings (`PRIMARY KEY (project_id, bot_id)` + `template_id` index +
--    partial unique constraint enforcing single instance per project when `cardinality = 'per_project'`).
CREATE TABLE IF NOT EXISTS project_bot_bindings (
  project_id           TEXT NOT NULL,
  bot_id               TEXT NOT NULL,
  template_id          TEXT NOT NULL,
  cardinality          TEXT NOT NULL DEFAULT 'per_project' CHECK (cardinality IN ('singleton', 'per_project', 'multi')),
  enabled              BOOLEAN NOT NULL DEFAULT TRUE,
  config_override      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL,
  PRIMARY KEY (project_id, bot_id)
);

CREATE INDEX IF NOT EXISTS idx_project_bot_bindings_template
  ON project_bot_bindings (template_id);
CREATE INDEX IF NOT EXISTS idx_project_bot_bindings_bot
  ON project_bot_bindings (bot_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_bot_bindings_per_project
  ON project_bot_bindings (project_id, template_id)
  WHERE cardinality = 'per_project';

-- 5. Bounded durable Kernel Outbox (`kernel_events`) + per-consumer cursor tracking (`plugin_event_cursors`).
--    Retention defaults: 7 days / 100,000 rows; lagged cursors transition to `status = 'expired'` for fullResync.
CREATE TABLE IF NOT EXISTS kernel_events (
  id                   BIGSERIAL PRIMARY KEY,
  event_type           TEXT NOT NULL,
  aggregate_kind       TEXT,
  aggregate_id         TEXT,
  payload              JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at           BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_kernel_events_type_id
  ON kernel_events (event_type, id);
CREATE INDEX IF NOT EXISTS idx_kernel_events_created_at
  ON kernel_events (created_at);

CREATE TABLE IF NOT EXISTS plugin_event_cursors (
  consumer_id          TEXT PRIMARY KEY,
  last_event_id        BIGINT NOT NULL DEFAULT 0,
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'expired')),
  last_processed_at    BIGINT,
  expired_at           BIGINT,
  updated_at           BIGINT NOT NULL
);

-- 6. Idempotent upgrade backfill: migrate existing human acceptance replies linked to todos into `work_links`
--    so upgrading from v0.1.x -> 0.2.0 never falsely triggers `E_HUMAN_STOPPED` for already-unlocked todos.
INSERT INTO work_links (
  id, session_id, task_id, dispatch_receipt_id,
  entity_kind, entity_id, entity_meta, unlocked_by_human_at,
  created_at, updated_at
)
SELECT
  'wl_mig_' || md5(
    'daily.todo:' || btrim(elem->>'todoId') || ':' ||
    COALESCE(NULLIF(btrim(a.session_id), ''), '') || ':' ||
    COALESCE(NULLIF(btrim(a.task_id), ''), '')
  ) AS id,
  NULLIF(btrim(a.session_id), '') AS session_id,
  NULLIF(btrim(a.task_id), '') AS task_id,
  NULL AS dispatch_receipt_id,
  'daily.todo' AS entity_kind,
  btrim(elem->>'todoId') AS entity_id,
  jsonb_build_object('source', 'migration_0100_backfill') AS entity_meta,
  MAX(a.user_replied_at) AS unlocked_by_human_at,
  MIN(a.created_at) AS created_at,
  MAX(a.user_replied_at) AS updated_at
FROM acceptances a
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(a.linked_todos) = 'array' THEN a.linked_todos ELSE '[]'::jsonb END
) elem
WHERE a.user_replied_at IS NOT NULL
  AND jsonb_typeof(elem) = 'object'
  AND btrim(COALESCE(elem->>'todoId', '')) <> ''
GROUP BY
  btrim(elem->>'todoId'),
  NULLIF(btrim(a.session_id), ''),
  NULLIF(btrim(a.task_id), '')
ON CONFLICT (entity_kind, entity_id, COALESCE(session_id, ''), COALESCE(task_id, ''), COALESCE(dispatch_receipt_id, ''))
DO UPDATE SET
  unlocked_by_human_at = GREATEST(COALESCE(work_links.unlocked_by_human_at, 0), EXCLUDED.unlocked_by_human_at),
  updated_at = GREATEST(work_links.updated_at, EXCLUDED.updated_at);
