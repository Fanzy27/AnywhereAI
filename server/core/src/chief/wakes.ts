/** Durable Chief wake queue (P0): events/schedulers enqueue here; the bridge claims, delivers and acks. */
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { ChiefEvent } from '@anywhereai/protocol'
import type { ProactivitySettings } from './proactivity.ts'

export interface WakeRow {
  id: number
  kind: string
  text: string
  priority: number
  hidden: boolean
  payload: Record<string, unknown>
  targetAgentId: string | null
  attempts: number
  createdAt: number
}

/** P2-4 observability types (do not change the existing stats()/recent() shapes). */
export type WakeStatus = 'pending' | 'delivered' | 'acked' | 'failed' | 'dropped'
const WAKE_STATUSES: readonly WakeStatus[] = ['pending', 'delivered', 'acked', 'failed', 'dropped']
const isWakeStatus = (s: string): s is WakeStatus => (WAKE_STATUSES as readonly string[]).includes(s)
export interface WakeStatusCounts { pending: number; delivered: number; acked: number; failed: number; dropped: number; total: number }
export interface WakeDetailedRow {
  id: number
  kind: string
  text: string
  priority: number
  hidden: boolean
  status: WakeStatus
  attempts: number
  lastError: string | null
  claimedAt: number | null
  ackedAt: number | null
  availableAt: number
  expiresAt: number | null
  createdAt: number
}
export interface WakeStatsDetailed { total: number; byStatus: WakeStatusCounts; byKind: Record<string, WakeStatusCounts>; recent: WakeDetailedRow[] }
const emptyWakeCounts = (): WakeStatusCounts => ({ pending: 0, delivered: 0, acked: 0, failed: 0, dropped: 0, total: 0 })
const WAKE_TEXT_PREVIEW = 280

export interface EnqueueInput {
  kind: string
  text: string
  priority?: number
  dedupeKey?: string
  availableAt?: number
  hidden?: boolean
  payload?: Record<string, unknown>
  targetAgentId?: string | null
  expiresAt?: number
}

const WAKE_KINDS: Record<string, { priority: number; wake: boolean }> = {
  turn_done: { priority: 80, wake: true },
  // Below quiet/busy threshold (80) so background source handoffs respect quiet hours and wait for an active Chief turn
  // (preventing duplicate wakes when the active turn's `candidates_pending` already resolves a newly-arrived candidate).
  task_candidate: { priority: 70, wake: true },
  task_review: { priority: 75, wake: true },
  task_failed: { priority: 75, wake: true },
  approval_waiting: { priority: 60, wake: true },
  agent_stuck: { priority: 40, wake: true },
  task_stall: { priority: 55, wake: true },
  morning_brief: { priority: 65, wake: true },
  evening_brief: { priority: 65, wake: true },
  weekly_review: { priority: 65, wake: true },
  monthly_review: { priority: 65, wake: true },
  report_handoff: { priority: 68, wake: true },
  custom_rule: { priority: 60, wake: true },
  task_done: { priority: 50, wake: false },
  project_escalation: { priority: 70, wake: true },
  reminder_due: { priority: 80, wake: true },
  todo_due: { priority: 75, wake: true },
  calendar_soon: { priority: 70, wake: true },
  daily_digest: { priority: 60, wake: true },
}

/** Which emitted Chief event becomes a durable wake. Unknown kinds stay board-only. */
export function wakeForEvent(ev: ChiefEvent): EnqueueInput | undefined {
  const spec = WAKE_KINDS[ev.kind]
  if (!spec?.wake) return undefined
  const details = (ev.details ?? {}) as Record<string, unknown>
  // A turn_done becomes a wake only for an explicitly routed dispatch receipt; ordinary session completions stay board/digest material.
  let targetAgentId: string | null | undefined
  if (ev.kind === 'turn_done') {
    if (details['receipt'] !== true) return undefined
    if (details['replyTo'] === 'chief') {
      targetAgentId = null
    } else if (details['replyTo'] === 'bot') {
      if (typeof details['targetAgentId'] !== 'string' || details['targetAgentId'].length === 0) return undefined
      targetAgentId = details['targetAgentId']
    } else {
      return undefined
    }
  } else if (typeof details['targetAgentId'] === 'string' && details['targetAgentId'].length > 0) {
    // Folded Managed Project events (e.g. `agent_stuck`) route directly to the owning Project Bot.
    targetAgentId = details['targetAgentId']
  }
  // Approval waiting is an inbox card first; only the 10-minute timeout sweep wakes the Chief.
  if (ev.kind === 'approval_waiting') return undefined
  // Only tasks issued by the built-in Super Agent trigger acceptance/failure wakes; user/bot tasks stay quiet.
  if (ev.kind === 'task_review' || ev.kind === 'task_failed') {
    if (details['origin'] !== 'chief') return undefined
  }
  let priority = spec.priority
  if (ev.kind === 'task_candidate') {
    const urgency = details['urgency']
    if (urgency === 'critical') priority = 90
    else if (urgency === 'urgent') priority = 82
    else priority = 70
  }
  const dedupeKey = typeof details['handoffDedupeKey'] === 'string' && details['handoffDedupeKey'].length > 0
    ? details['handoffDedupeKey']
    : typeof details['candidateId'] === 'string'
      ? `task_candidate:${details['candidateId']}`
      : typeof details['requestId'] === 'string'
        ? `${ev.kind}:request:${details['requestId']}`
        : `${ev.kind}:${ev.sessionId ?? 'unknown'}:${ev.id}`
  const reply = typeof ev.replySummary === 'string' ? `｜${ev.replySummary}` : ''
  const reviewHint = ev.kind === 'task_review' ? ' 请核对结果后用 review_request 工具给用户收件箱发验收卡；不要让用户直接看到内部摘要。' : ''
  return {
    kind: ev.kind, priority, dedupeKey,
    text: `${ev.summary}${reply}${reviewHint}`.slice(0, 24_000),
    payload: { eventId: ev.id, sessionId: ev.sessionId ?? null, deviceId: ev.deviceId ?? null, taskId: ev.taskId ?? null, ...details },
    ...(targetAgentId !== undefined ? { targetAgentId } : {}),
  }
}

export type WakeSkipReason = 'proactivity_disabled' | 'kind_disabled' | 'daily_cap' | 'cooldown' | 'duplicate'
export interface EnqueueResult {
  id?: number | undefined
  skippedReason?: WakeSkipReason | undefined
}

export class ChiefWakes {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  private readonly settings: ProactivitySettings | undefined
  constructor(db: Db, log: Log, now: () => number = Date.now, settings?: ProactivitySettings) { this.db = db; this.log = log; this.now = now; this.settings = settings }

  async enqueue(input: EnqueueInput): Promise<number | undefined> {
    return (await this.enqueueWithResult(input)).id
  }

  async enqueueWithResult(input: EnqueueInput): Promise<EnqueueResult> {
    const now = this.now()
    let availableAt = input.availableAt ?? now
    const priority = input.priority ?? 50
    const isTargeted = typeof input.targetAgentId === 'string' && input.targetAgentId.length > 0
    const isCoordination = isTargeted || input.kind === 'project_escalation' || input.kind === 'turn_done'
    if (this.settings) {
      const s = await this.settings.get()
      if (!s.enabled && !isTargeted) {
        this.log.info({ kind: input.kind }, 'wake skipped: proactivity disabled')
        return { skippedReason: 'proactivity_disabled' }
      }
      if (!isTargeted && this.settings.kindRule(s, input.kind).enabled === false) {
        this.log.info({ kind: input.kind }, 'wake skipped: kind disabled')
        return { skippedReason: 'kind_disabled' }
      }
      const bypassCap = isCoordination || priority >= 80
      if (!bypassCap && await this.settings.wakesToday(s) >= s.maxWakesPerDay) {
        this.log.warn({ kind: input.kind, maxWakesPerDay: s.maxWakesPerDay }, 'wake skipped: daily cap')
        return { skippedReason: 'daily_cap' }
      }
      const cooldown = this.settings.kindRule(s, input.kind).cooldownSec ?? 0
      if (cooldown > 0 && priority < 80) {
        const since = now - cooldown * 1_000
        const entity = (['projectId', 'sessionId', 'taskId', 'reminderId', 'ruleId'] as const)
          .map((k) => (typeof input.payload?.[k] === 'string' ? [k, input.payload[k] as string] as const : undefined))
          .find((pair) => pair !== undefined)
        const r = await this.db.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM chief_wakes WHERE kind=$1 AND status <> 'dropped' AND created_at >= $2${entity ? ` AND payload->>'${entity[0]}'=$3` : ''}`,
          entity ? [input.kind, since, entity[1]] : [input.kind, since],
        )
        if (Number(r.rows[0]?.n ?? 0) > 0) {
          this.log.info({ kind: input.kind, entity: entity?.[0] }, 'wake skipped: cooldown')
          return { skippedReason: 'cooldown' }
        }
      }
      const bypassQuiet = (input.kind === 'custom_rule' && input.payload?.['quiet'] === true)
        || (input.kind === 'turn_done' && isTargeted)
      if (!bypassQuiet) {
        availableAt = this.settings.deferForQuiet(s, availableAt, priority)
      }
    }
    const r = await this.db.query<{ id: number }>(
      `INSERT INTO chief_wakes(kind,dedupe_key,text,priority,available_at,hidden,payload,target_agent_id,created_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)
       ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
      [input.kind, input.dedupeKey ?? null, input.text.slice(0, 24_000), priority, availableAt, input.hidden === true, JSON.stringify(input.payload ?? {}), input.targetAgentId ?? null, now, input.expiresAt ?? now + 86_400_000])
    const id = r.rows[0]?.id
    if (id === undefined) return { skippedReason: 'duplicate' }
    return { id }
  }

  /** Atomically claim the next due pending wake, skipping stale items and deferring low-priority wakes during quiet hours or active user chat. */
  async claim(opts: { targetAgentId?: string | null | undefined; includeAnyTarget?: boolean | undefined } = {}): Promise<WakeRow | undefined> {
    const settings = this.settings ? await this.settings.get() : undefined
    const chiefDisabled = settings !== undefined && !settings.enabled
    const targetingBotOnly = typeof opts.targetAgentId === 'string' && opts.targetAgentId.length > 0
    if (chiefDisabled && !targetingBotOnly && opts.includeAnyTarget !== true) {
      return undefined
    }
    const chiefTurnsOverCap = !targetingBotOnly && settings !== undefined && this.settings !== undefined
      && settings.maxModelTurnsPerDay > 0
      && await this.settings.modelTurnsToday(settings) >= settings.maxModelTurnsPerDay
    return this.db.tx(async (c) => {
      const now = this.now()
      // Detect if the user is actively conversing with the Chief right now so low-priority background wakes do not interrupt mid-flow.
      const chiefActiveRow = (await c.query<{ id: string; state: string; last_at: number }>(
        `SELECT id, state, last_at FROM sessions WHERE agent_id='chief' AND state IN ('running', 'idle', 'waiting_user') ORDER BY last_at DESC LIMIT 1`,
      )).rows[0]
      const chiefMidTurn = chiefActiveRow?.state === 'running'
      let chiefBusy = chiefMidTurn
      if (!chiefBusy && chiefActiveRow !== undefined) {
        // Only treat an idle Chief session as "actively chatting" when a human user message (not a background receipt/notice)
        // happened within the last 90s; fall back to `last_at` when a synthetic test session has no event rows.
        const userEv = (await c.query<{ received_at: number }>(
          `SELECT received_at FROM session_events
            WHERE session_id=$1 AND kind='user_message' AND COALESCE(payload->'origin'->>'kind', 'user') <> 'automation'
            ORDER BY seq DESC LIMIT 1`,
          [chiefActiveRow.id],
        )).rows[0]
        if (userEv !== undefined) {
          chiefBusy = (now - Number(userEv.received_at)) < 90_000
        } else {
          const anyEv = (await c.query<{ n: string }>(`SELECT 1::text AS n FROM session_events WHERE session_id=$1 LIMIT 1`, [chiefActiveRow.id])).rows[0]
          chiefBusy = anyEv === undefined && (now - Number(chiefActiveRow.last_at)) < 90_000
        }
      }

      const args: unknown[] = [now]
      let targetFilter = 'AND target_agent_id IS NULL'
      if (opts.includeAnyTarget === true) {
        targetFilter = ''
      } else if (typeof opts.targetAgentId === 'string' && opts.targetAgentId.length > 0) {
        args.push(opts.targetAgentId)
        targetFilter = `AND target_agent_id = $${String(args.length)}`
      }

      const candidates = (await c.query<Record<string, unknown>>(
        `SELECT id,kind,text,priority,hidden,payload,target_agent_id,attempts,created_at FROM chief_wakes
          WHERE ((status='pending' AND available_at <= $1) OR (status='delivered' AND lease_until IS NOT NULL AND lease_until < $1))
            AND (expires_at IS NULL OR expires_at > $1)
            ${targetFilter}
          ORDER BY priority DESC, id ASC LIMIT 24 FOR UPDATE SKIP LOCKED`, args)).rows

      let loggedCapSkip = false
      for (const row of candidates) {
        const id = Number(row['id'])
        const kind = String(row['kind'])
        const priority = Number(row['priority'])
        const payload = (row['payload'] ?? {}) as Record<string, unknown>

        const rowTarget = row['target_agent_id'] === null || row['target_agent_id'] === undefined ? null : String(row['target_agent_id'])
        if (rowTarget === null) {
          if (chiefDisabled) continue
          // Daily model-turn cap throttles routine proactive nudges only; never starve urgent wakes,
          // explicit Project Bot escalations, dispatch receipts, or Project Bot targeted wakes.
          if (chiefTurnsOverCap && priority < 80 && kind !== 'project_escalation' && kind !== 'turn_done') {
            if (!loggedCapSkip) {
              this.log.warn({ kind, priority, maxModelTurnsPerDay: settings?.maxModelTurnsPerDay }, 'chief wake skipped: daily model turn cap reached')
              loggedCapSkip = true
            }
            continue
          }
        }
        // Re-check quiet hours at delivery time (handles quiet-window changes or retries crossing into quiet hours).
        const bypassQuiet = (kind === 'custom_rule' && payload['quiet'] === true)
          || (kind === 'turn_done' && rowTarget !== null)
        if (settings && this.settings && !bypassQuiet) {
          const deferred = this.settings.deferForQuiet(settings, now, priority)
          if (deferred > now) {
            await c.query(`UPDATE chief_wakes SET status='pending', available_at=$1, lease_until=NULL WHERE id=$2`, [deferred, id])
            continue
          }
        }

        // Drop stale state-dependent wakes before waking the model.
        if (kind === 'approval_waiting' && typeof payload['sessionId'] === 'string') {
          const s = (await c.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [payload['sessionId']])).rows[0]
          if (!s || s.state !== 'waiting_user') {
            await c.query(`UPDATE chief_wakes SET status='dropped', last_error='session no longer waiting_user', lease_until=NULL WHERE id=$1`, [id])
            continue
          }
        }
        if (kind === 'agent_stuck' && typeof payload['sessionId'] === 'string') {
          const s = (await c.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [payload['sessionId']])).rows[0]
          if (!s || s.state !== 'running') {
            await c.query(`UPDATE chief_wakes SET status='dropped', last_error='session no longer running', lease_until=NULL WHERE id=$1`, [id])
            continue
          }
        }
        if (kind === 'task_stall' && typeof payload['taskId'] === 'string') {
          const t = (await c.query<{ state: string }>(`SELECT state FROM tasks WHERE id=$1`, [payload['taskId']])).rows[0]
          if (!t || !['running', 'waiting_user', 'waiting_device'].includes(t.state)) {
            await c.query(`UPDATE chief_wakes SET status='dropped', last_error='task no longer stalled', lease_until=NULL WHERE id=$1`, [id])
            continue
          }
        }
        if (kind === 'task_candidate') {
          const candIds = Array.isArray(payload['candidateIds'])
            ? (payload['candidateIds'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
            : typeof payload['candidateId'] === 'string' && payload['candidateId'].length > 0
              ? [payload['candidateId']]
              : []
          if (candIds.length > 0) {
            const pending = (await c.query<{ id: string }>(
              `SELECT id FROM candidates WHERE id = ANY($1::text[]) AND status = 'pending' LIMIT 1`,
              [candIds],
            )).rows[0]
            if (!pending) {
              await c.query(`UPDATE chief_wakes SET status='dropped', last_error='candidate no longer pending', lease_until=NULL WHERE id=$1`, [id])
              continue
            }
          }
        }

        // Defer low-priority proactive nudges while the user is actively chatting with Chief or Chief is mid-turn;
        // also defer `turn_done` dispatch receipts while Chief or a Project Bot is mid-turn so a background session-end
        // event never splices into or interrupts an active user turn.
        if (rowTarget === null) {
          if (kind === 'turn_done' && chiefMidTurn) {
            await c.query(`UPDATE chief_wakes SET status='pending', available_at=$1, lease_until=NULL WHERE id=$2`, [now + 20_000, id])
            continue
          }
          if (priority < 80 && (kind === 'project_escalation' ? chiefMidTurn : chiefBusy)) {
            const deferMs = chiefMidTurn ? 20_000 : 90_000
            await c.query(`UPDATE chief_wakes SET status='pending', available_at=$1, lease_until=NULL WHERE id=$2`, [now + deferMs, id])
            continue
          }
        }
        if (rowTarget !== null) {
          const botRow = (await c.query<{ id: string; state: string }>(
            `SELECT id, state FROM sessions WHERE agent_id=$1 AND kind='normal' AND worker=false AND state<>'archived' ORDER BY last_at DESC LIMIT 1`,
            [rowTarget],
          )).rows[0]
          if (botRow?.state === 'running' && (priority < 85 || kind === 'turn_done')) {
            await c.query(`UPDATE chief_wakes SET status='pending', available_at=$1, lease_until=NULL WHERE id=$2`, [now + 20_000, id])
            continue
          }
          // Short grace window after a human user message to a Project Bot so a concurrent `turn_done` wake does not
          // coalesce into the same DSH `next-turn` batch as the user's in-flight prompt.
          if (botRow !== undefined && kind === 'turn_done') {
            const recentHuman = (await c.query<{ received_at: number }>(
              `SELECT received_at FROM session_events
                WHERE session_id=$1 AND kind='user_message' AND COALESCE(payload->'origin'->>'kind', 'user') <> 'automation'
                ORDER BY seq DESC LIMIT 1`,
              [botRow.id],
            )).rows[0]
            if (recentHuman !== undefined && (now - Number(recentHuman.received_at)) < 10_000) {
              await c.query(`UPDATE chief_wakes SET status='pending', available_at=$1, lease_until=NULL WHERE id=$2`, [now + 10_000, id])
              continue
            }
          }
        }

        await c.query(`UPDATE chief_wakes SET status='delivered', attempts=attempts+1, claimed_at=$1, lease_until=$2 WHERE id=$3`, [now, now + 60_000, id])
        return {
          id, kind, text: String(row['text']), priority,
          hidden: Boolean(row['hidden']), payload, targetAgentId: rowTarget, attempts: Number(row['attempts']) + 1,
          createdAt: Number(row['created_at']),
        }
      }
      return undefined
    })
  }

  async ack(id: number, ok: boolean, error?: string): Promise<WakeRow | undefined> {
    const now = this.now()
    if (ok) {
      const r = await this.db.query(`UPDATE chief_wakes SET status='acked', acked_at=$1, last_error=NULL, lease_until=NULL WHERE id=$2 RETURNING *`, [now, id])
      const row = r.rows[0]
      return row === undefined ? undefined : {
        id: Number(row['id']), kind: String(row['kind']), text: String(row['text']), priority: Number(row['priority']),
        hidden: Boolean(row['hidden']), payload: (row['payload'] ?? {}) as Record<string, unknown>,
        targetAgentId: row['target_agent_id'] === null || row['target_agent_id'] === undefined ? null : String(row['target_agent_id']),
        attempts: Number(row['attempts']), createdAt: Number(row['created_at']),
      }
    }
    // Retry with exponential backoff (10s -> 30s -> 90s -> 270s) up to 5 attempts, otherwise leave failed for observability/UI.
    await this.db.query(
      `UPDATE chief_wakes SET status=CASE WHEN attempts >= 5 THEN 'failed' ELSE 'pending' END,
              available_at=$1 + (10000 * POWER(3, LEAST(GREATEST(attempts - 1, 0), 3)))::bigint,
              last_error=$2, lease_until=NULL
        WHERE id=$3`, [now, (error ?? '').slice(0, 1_000), id])
    return undefined
  }

  async stats(): Promise<{ pending: number; failed: number; acked: number }> {
    const r = await this.db.query<{ status: string; n: string }>(`SELECT status, count(*)::text AS n FROM chief_wakes GROUP BY status`)
    const m = new Map(r.rows.map((x) => [x.status, Number(x.n)]))
    return { pending: m.get('pending') ?? 0, failed: m.get('failed') ?? 0, acked: m.get('acked') ?? 0 }
  }

  async recent(limit = 50): Promise<WakeRow[]> {
    const r = await this.db.query<Record<string, unknown>>(`SELECT * FROM chief_wakes ORDER BY id DESC LIMIT $1`, [Math.min(Math.max(1, limit), 200)])
    return r.rows.map((row) => ({
      id: Number(row['id']), kind: String(row['kind']), text: String(row['text']), priority: Number(row['priority']),
      hidden: Boolean(row['hidden']), payload: (row['payload'] ?? {}) as Record<string, unknown>,
      targetAgentId: row['target_agent_id'] === null || row['target_agent_id'] === undefined ? null : String(row['target_agent_id']),
      attempts: Number(row['attempts']),
      createdAt: Number(row['created_at']),
    }))
  }

  /** P2-4: per-kind/status delivery aggregates for the settings observability panel; recent rows carry attempts/errors/timestamps. */
  async statsDetailed(): Promise<WakeStatsDetailed> {
    const r = await this.db.query<{ kind: string; status: string; n: string }>(`SELECT kind, status, count(*)::text AS n FROM chief_wakes GROUP BY kind, status`)
    const byStatus = emptyWakeCounts()
    const byKind: Record<string, WakeStatusCounts> = {}
    let total = 0
    for (const row of r.rows) {
      const n = Number(row.n)
      total += n
      byStatus.total += n
      const counts = (byKind[row.kind] ??= emptyWakeCounts())
      counts.total += n
      if (isWakeStatus(row.status)) { byStatus[row.status] += n; counts[row.status] += n }
    }
    return { total, byStatus, byKind, recent: await this.recentDetailed(50) }
  }

  /** P2-4: recent wakes with delivery diagnostics; `text` is truncated so the settings panel stays small. */
  async recentDetailed(limit = 50): Promise<WakeDetailedRow[]> {
    const r = await this.db.query<Record<string, unknown>>(
      `SELECT id,kind,text,priority,hidden,status,attempts,last_error,claimed_at,acked_at,available_at,expires_at,created_at
         FROM chief_wakes ORDER BY id DESC LIMIT $1`, [Math.min(Math.max(1, limit), 200)])
    return r.rows.map((row) => this.toDetailed(row))
  }

  /** P2-4: put a failed wake back in the queue. attempts/last_error are kept so the delivery history stays visible. */
  async retry(id: number): Promise<WakeDetailedRow | undefined> {
    const r = await this.db.query<Record<string, unknown>>(
      `UPDATE chief_wakes SET status='pending', available_at=$1, lease_until=NULL
        WHERE id=$2 AND status='failed'
        RETURNING id,kind,text,priority,hidden,status,attempts,last_error,claimed_at,acked_at,available_at,expires_at,created_at`, [this.now(), id])
    const row = r.rows[0]
    return row === undefined ? undefined : this.toDetailed(row)
  }

  private toDetailed(row: Record<string, unknown>): WakeDetailedRow {
    const text = String(row['text'] ?? '')
    const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
    return {
      id: Number(row['id']), kind: String(row['kind']), text: text.length > WAKE_TEXT_PREVIEW ? `${text.slice(0, WAKE_TEXT_PREVIEW)}…` : text,
      priority: Number(row['priority']), hidden: Boolean(row['hidden']), status: isWakeStatus(String(row['status'])) ? String(row['status']) as WakeStatus : 'pending',
      attempts: Number(row['attempts']), lastError: row['last_error'] === null || row['last_error'] === undefined ? null : String(row['last_error']),
      claimedAt: num(row['claimed_at']), ackedAt: num(row['acked_at']), availableAt: num(row['available_at']) ?? Number(row['created_at']), expiresAt: num(row['expires_at']),
      createdAt: Number(row['created_at']),
    }
  }
}
