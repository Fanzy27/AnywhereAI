/**
 * Durable Session Taint Watermark & `<untrusted_data>` Enveloping Service (`0109`).
 *
 * Enforces end-to-end `external_untrusted` taint across BOTH:
 *   - `PluginMcpGateway` (`/api/v1/mcp/gateway`, `aa`)
 *   - `ToolRouter` (`/api/v1/mcp`, `anywhere`)
 *
 * Security invariants:
 *  - External Watchers, Source Extraction (`task_candidate` / `patch_handoff`), non-official plugin signals/triggers,
 *    `pull_on_turn` untrusted context providers, and tainted `project_dispatch` hops atomically raise
 *    `session_taint_state.taint_level = 'external_untrusted'` BEFORE turn execution.
 *  - Ephemeral workers (`sticky = true`) stay tainted for their entire session lifetime.
 *  - Persistent interactive sessions (`sticky = false`, e.g., Chief / Project Keeper) reset to `'user_local'`
 *    ONLY on an explicit authenticated human user turn (`origin.kind === 'user'`), preserving usability
 *    while blocking indirect prompt-injection -> RCE/persistence.
 *
 * Strictly domain-agnostic kernel module (zero plugin domain imports).
 */
import type { TaintLevel } from '@anywhereai/protocol'
import type { Db, SqlRunner } from '../db/pool.ts'
import type { PluginContextSnapshotStore } from './plugins/context-snapshots.ts'

export interface SessionTaintRecord {
  sessionId: string
  taintLevel: TaintLevel
  sources: string[]
  sticky: boolean
  taintedAtSeq: number | null
  clearedByHumanSeq: number | null
  updatedAt: number
}

const TAINT_RANK: Readonly<Record<TaintLevel, number>> = {
  trusted_metadata: 0,
  user_local: 1,
  external_untrusted: 2,
}

export function maxTaintLevel(a: TaintLevel | undefined, b: TaintLevel | undefined): TaintLevel {
  const left = a ?? 'trusted_metadata'
  const right = b ?? 'trusted_metadata'
  return TAINT_RANK[left] >= TAINT_RANK[right] ? left : right
}

/** Escape closing `</untrusted_data>` tags (including whitespace/case tricks) to block XML-fence breakout. */
export function escapeUntrustedDataTags(raw: string): string {
  return raw.replace(/<\s*\/\s*untrusted_data\b[^>]*>/gi, '&lt;/untrusted_data&gt;')
}

/** Sanitize attribute values placed inside `<untrusted_data ...>`. */
function safeAttr(val: string | number | undefined): string {
  if (val === undefined || val === null) return ''
  return String(val).replace(/[^a-zA-Z0-9._:/-]/g, '_').slice(0, 120)
}

/**
 * Wrap untrusted external content (Watcher HTTP responses, webhook triggers, external source extractions,
 * third-party plugin events/signals) in a non-escapable `<untrusted_data>` envelope with explicit framing.
 */
export function wrapUntrustedData(
  text: string,
  meta: { source: string; id?: string | number | undefined; topic?: string | undefined },
): string {
  const attrs: string[] = [`source="${safeAttr(meta.source)}"`]
  if (meta.id !== undefined) attrs.push(`id="${safeAttr(meta.id)}"`)
  if (meta.topic) attrs.push(`topic="${safeAttr(meta.topic)}"`)
  const body = escapeUntrustedDataTags(text)
  return `<untrusted_data ${attrs.join(' ')}>\n${body}\n</untrusted_data>`
}

/**
 * Core `/api/v1/mcp` (`ToolRouter`) high-impact sinks BLOCKED under `external_untrusted` taint unless
 * accompanied by a verified bound `humanDecisionId` (or cleared by a subsequent explicit human turn).
 *
 * Intentionally ALLOWS reads + safe human-in-the-loop escalation sinks (`proposal_create`, `inbox_request`,
 * `review_request`, `todo_add`, `ask_user`, `notify_anywhere`, `report_deliver`, `candidate_write`,
 * `window_skip`, `project_escalate`, and taint-propagating `project_dispatch`) so Chief & Project Keepers
 * stay 100% functional on Watcher & Source wakes while stopping autonomous RCE / persistence / prompt poisoning.
 */
export const TAINT_BLOCKED_CORE_TOOLS: ReadonlySet<string> = new Set([
  'agent_send',
  'device_call',
  'agent_stop',
  'task_cancel',
  'session_archive',
  'watcher',
  'schedule',
  'custom_source',
  'pack',
])

/**
 * Vault document paths that control Bot/Agent instructions or org permissions and MUST NOT be written
 * autonomously while a session holds `external_untrusted` taint (blocks indirect prompt-poisoning persistence).
 */
export function isProtectedInstructionDocPath(rawPath: string | null | undefined): boolean {
  if (!rawPath) return false
  const rawNorm = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!rawNorm) return false
  const segments = rawNorm.split('/')
  const resolved: string[] = []
  for (const seg of segments) {
    if (!seg || seg === '.') continue
    // Fail closed on lexical path traversal (`..`) or control characters.
    if (seg === '..' || /[\u0000-\u001f\u007f]/.test(seg)) return true
    resolved.push(seg)
  }
  const norm = resolved.join('/').toLowerCase()
  if (!norm) return false
  if (norm === 'memory' || norm === 'memory.md') return true
  if (norm === 'agents' || norm === 'agents.md' || norm.endsWith('/agents') || norm.endsWith('/agents.md')) return true
  if (norm === 'bots/org' || norm === 'bots/org.md' || norm.startsWith('bots/')) return true
  if (norm.startsWith('system/') || norm.startsWith('sealed/')) return true
  return false
}

/**
 * Evaluate whether a core `/api/v1/mcp` tool invocation is blocked when `sessionTaint === 'external_untrusted'`.
 * Returns `null` if allowed, or a structured block reason if human confirmation is required.
 */
export function evaluateCoreToolUnderTaint(
  toolName: string,
  args: Record<string, unknown>,
  taintLevel: TaintLevel,
): { blocked: true; reason: string } | { blocked: false } {
  if (taintLevel !== 'external_untrusted') return { blocked: false }

  if (TAINT_BLOCKED_CORE_TOOLS.has(toolName)) {
    // Allow purely read-only list/get actions on `watcher` / `schedule` / `custom_source` / `pack`.
    const action = typeof args['action'] === 'string' ? args['action'].trim().toLowerCase() : ''
    if (
      (toolName === 'watcher' || toolName === 'schedule' || toolName === 'custom_source' || toolName === 'pack')
      && (action === 'list' || action === 'get' || action === 'status' || action === 'runs' || action === 'history')
    ) {
      return { blocked: false }
    }
    return {
      blocked: true,
      reason: `tool "${toolName}" is blocked while session carries external_untrusted taint; create an inbox/proposal card or await human confirmation`,
    }
  }

  if (toolName === 'candidate_resolve') {
    const outcome = typeof args['outcome'] === 'string' ? args['outcome'].trim().toLowerCase() : ''
    if (outcome === 'done') {
      return {
        blocked: true,
        reason: 'candidate_resolve(outcome="done") is blocked under external_untrusted taint',
      }
    }
  }

  if (toolName === 'doc_write' || toolName === 'memory_write') {
    const targetPath = typeof args['path'] === 'string' ? args['path'] : ''
    if (toolName === 'memory_write' && args['scope'] === 'shared') {
      return {
        blocked: true,
        reason: 'memory_write(scope="shared") is blocked under external_untrusted taint to prevent prompt poisoning',
      }
    }
    if (targetPath && isProtectedInstructionDocPath(targetPath)) {
      return {
        blocked: true,
        reason: `writing protected instruction/memory path "${targetPath}" is blocked under external_untrusted taint`,
      }
    }
  }

  return { blocked: false }
}

export class SessionTaintService {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  /** Atomically raise a session's taint watermark to `external_untrusted`. */
  async markUntrusted(
    sessionId: string,
    source: string,
    opts: { sticky?: boolean | undefined; seq?: number | undefined; q?: SqlRunner | undefined } = {},
  ): Promise<void> {
    if (!sessionId || !sessionId.trim()) return
    const q = opts.q ?? this.db
    const cleanSource = source.trim().slice(0, 160) || 'external_untrusted'
    const sticky = opts.sticky === true
    const seq = typeof opts.seq === 'number' && Number.isFinite(opts.seq) ? Math.trunc(opts.seq) : null
    const now = this.now()
    // Ensure session still exists before inserting FK row (gracefully skip deleted/ephemeral non-persisted IDs).
    await q.query(
      `INSERT INTO session_taint_state (session_id, taint_level, sources_json, sticky, tainted_at_seq, updated_at)
       SELECT s.id, 'external_untrusted', jsonb_build_array($2::text), $3, $4, $5
         FROM sessions s
        WHERE s.id = $1
       ON CONFLICT (session_id) DO UPDATE
         SET taint_level = 'external_untrusted',
             sources_json = (
               SELECT COALESCE(jsonb_agg(val), '[]'::jsonb)
                 FROM (
                   SELECT DISTINCT val
                     FROM jsonb_array_elements_text(
                       CASE
                         WHEN jsonb_typeof(session_taint_state.sources_json) = 'array' THEN session_taint_state.sources_json
                         ELSE '[]'::jsonb
                       END || jsonb_build_array($2::text)
                     ) AS t(val)
                    LIMIT 32
                 ) sub
             ),
             sticky = (session_taint_state.sticky OR EXCLUDED.sticky),
             tainted_at_seq = COALESCE(EXCLUDED.tainted_at_seq, session_taint_state.tainted_at_seq),
             updated_at = EXCLUDED.updated_at`,
      [sessionId, cleanSource, sticky, seq, now],
    )
  }

  /**
   * Reset non-sticky persistent session taint back to `'user_local'` on an explicit authenticated human turn.
   * Ephemeral worker sessions (`sticky = true`) are NEVER cleared.
   */
  async clearOnHumanTurn(
    sessionId: string,
    opts: { seq?: number | undefined; q?: SqlRunner | undefined } = {},
  ): Promise<boolean> {
    if (!sessionId || !sessionId.trim()) return false
    const q = opts.q ?? this.db
    const seq = typeof opts.seq === 'number' && Number.isFinite(opts.seq) ? Math.trunc(opts.seq) : null
    const res = await q.query(
      `UPDATE session_taint_state
          SET taint_level = 'user_local',
              sources_json = '[]'::jsonb,
              cleared_by_human_seq = COALESCE($2, cleared_by_human_seq),
              updated_at = $3
        WHERE session_id = $1
          AND sticky = FALSE
          AND taint_level = 'external_untrusted'`,
      [sessionId, seq, this.now()],
    )
    return (res.rowCount ?? 0) > 0
  }

  /**
   * Surgically roll back a single speculative taint source (e.g. an idle wake that ended up queued or failed)
   * WITHOUT wiping taint stamped by any concurrent untrusted source (`pull_on_turn`, other wakes, sticky workers).
   */
  async removeSourceIfOnly(
    sessionId: string,
    source: string,
    opts: { q?: SqlRunner | undefined } = {},
  ): Promise<boolean> {
    if (!sessionId || !sessionId.trim() || !source || !source.trim()) return false
    const q = opts.q ?? this.db
    const cleanSource = source.trim().slice(0, 160)
    const now = this.now()
    const res = await q.query(
      `UPDATE session_taint_state
          SET sources_json = (
                SELECT COALESCE(jsonb_agg(val), '[]'::jsonb)
                  FROM jsonb_array_elements_text(
                    CASE WHEN jsonb_typeof(sources_json) = 'array' THEN sources_json ELSE '[]'::jsonb END
                  ) AS t(val)
                 WHERE val <> $2
              ),
              taint_level = CASE
                WHEN EXISTS (
                  SELECT 1
                    FROM jsonb_array_elements_text(
                      CASE WHEN jsonb_typeof(sources_json) = 'array' THEN sources_json ELSE '[]'::jsonb END
                    ) AS t(val)
                   WHERE val <> $2
                ) THEN 'external_untrusted'
                ELSE 'user_local'
              END,
              updated_at = $3
        WHERE session_id = $1
          AND sticky = FALSE
          AND taint_level = 'external_untrusted'`,
      [sessionId, cleanSource, now],
    )
    return (res.rowCount ?? 0) > 0
  }

  async getState(sessionId: string, q: SqlRunner = this.db): Promise<SessionTaintRecord | null> {
    if (!sessionId || !sessionId.trim()) return null
    const row = (await q.query<{
      session_id: string
      taint_level: TaintLevel
      sources_json: unknown
      sticky: boolean
      tainted_at_seq: string | number | null
      cleared_by_human_seq: string | number | null
      updated_at: string | number
    }>(
      `SELECT session_id, taint_level, sources_json, sticky, tainted_at_seq, cleared_by_human_seq, updated_at
         FROM session_taint_state
        WHERE session_id = $1
        LIMIT 1`,
      [sessionId],
    )).rows[0]
    if (!row) return null
    return {
      sessionId: row.session_id,
      taintLevel: row.taint_level,
      sources: Array.isArray(row.sources_json) ? row.sources_json.filter((x): x is string => typeof x === 'string') : [],
      sticky: Boolean(row.sticky),
      taintedAtSeq: row.tainted_at_seq !== null ? Number(row.tainted_at_seq) : null,
      clearedByHumanSeq: row.cleared_by_human_seq !== null ? Number(row.cleared_by_human_seq) : null,
      updatedAt: Number(row.updated_at),
    }
  }

  /**
   * Compute effective taint for a session across BOTH `session_taint_state` and active `plugin_context_snapshots`.
   * Fail-closed on DB read errors when checking security sinks.
   */
  async getEffectiveTaint(
    sessionId: string | null | undefined,
    opts: {
      scopes?: readonly string[] | undefined
      snapshots?: PluginContextSnapshotStore | undefined
      baseline?: TaintLevel | undefined
    } = {},
  ): Promise<TaintLevel> {
    let effective: TaintLevel = opts.baseline ?? 'user_local'
    if (sessionId) {
      const state = await this.getState(sessionId)
      if (state) {
        effective = maxTaintLevel(effective, state.taintLevel)
      }
    }
    if (effective !== 'external_untrusted' && opts.snapshots && opts.scopes && opts.scopes.length > 0) {
      const rows = opts.snapshots.readForScopes([...opts.scopes])
      for (const snap of rows) {
        effective = maxTaintLevel(effective, snap.taintLevel)
        if (effective === 'external_untrusted') break
      }
    }
    return effective
  }
}
