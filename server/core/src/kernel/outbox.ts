/**
 * Bounded durable Kernel Outbox (`kernel_events` + `plugin_event_cursors`).
 *
 * Design invariants (design-final.md ADR-5 & §3.6):
 * - Events are durably persisted to `kernel_events` (works standalone or inside caller DB transactions).
 * - Retention is bounded by age (default 7 days) and row count (default 100,000 rows).
 * - When pruning removes events ahead of a lagged consumer cursor, that consumer's cursor transitions
 *   to `status = 'expired'` (with `expired_at` stamped) so re-enabling runs `fullResync()` cleanly.
 * - Registered in-process consumers (e.g. Tier 0 plugins such as `inbox.proposals`) receive durable,
 *   cursor-tracked delivery with error isolation so a failing consumer never aborts kernel dispatch.
 */
import type { Db, SqlRunner } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'

export const DEFAULT_OUTBOX_RETENTION_MS = 7 * 86_400_000
export const DEFAULT_OUTBOX_MAX_ROWS = 100_000

export type KernelEventType =
  | 'session.opened'
  | 'session.turnStarted'
  | 'session.turnEnded'
  | 'session.archived'
  | 'session.deleted'
  | 'dispatch.created'
  | 'project.created'
  | 'project.updated'
  | 'project.archived'
  | 'project.deleted'
  | 'bot.created'
  | 'bot.updated'
  | 'bot.switched'
  | 'bot.deleted'
  | 'device.presenceChanged'
  | 'device.superseded'
  | 'workspace.released'
  | 'docs.committed'
  | 'plugin.enabled'
  | 'plugin.disabled'
  | `${string}:${string}`

export interface KernelOutboxEvent<P = Record<string, unknown>> {
  id: number
  eventType: string
  aggregateKind: string | null
  aggregateId: string | null
  payload: P
  createdAt: number
}

export interface PluginEventCursor {
  consumerId: string
  lastEventId: number
  status: 'active' | 'paused' | 'expired'
  lastProcessedAt: number | null
  expiredAt: number | null
  updatedAt: number
}

export type OutboxConsumerHandler = (event: KernelOutboxEvent) => Promise<void> | void

interface RegisteredConsumer {
  consumerId: string
  eventTypes: ReadonlySet<string> | null // null = wildcard (all events)
  handler: OutboxConsumerHandler
  inFlight: Promise<number> | null
  rescanRequested: boolean
}

interface KernelEventRow {
  id: number
  event_type: string
  aggregate_kind: string | null
  aggregate_id: string | null
  payload: Record<string, unknown>
  created_at: number
}

interface CursorRow {
  consumer_id: string
  last_event_id: number
  status: 'active' | 'paused' | 'expired'
  last_processed_at: number | null
  expired_at: number | null
  updated_at: number
}

function rowToEvent(r: KernelEventRow): KernelOutboxEvent {
  return {
    id: Number(r.id),
    eventType: r.event_type,
    aggregateKind: r.aggregate_kind,
    aggregateId: r.aggregate_id,
    payload: r.payload && typeof r.payload === 'object' ? r.payload : {},
    createdAt: Number(r.created_at),
  }
}

function rowToCursor(r: CursorRow): PluginEventCursor {
  return {
    consumerId: r.consumer_id,
    lastEventId: Number(r.last_event_id),
    status: r.status,
    lastProcessedAt: r.last_processed_at !== null && r.last_processed_at !== undefined ? Number(r.last_processed_at) : null,
    expiredAt: r.expired_at !== null && r.expired_at !== undefined ? Number(r.expired_at) : null,
    updatedAt: Number(r.updated_at),
  }
}

export class KernelOutboxService {
  private readonly db: Db
  private readonly log: Log | undefined
  private readonly now: () => number
  private readonly consumers = new Map<string, RegisteredConsumer>()

  constructor(opts: { db: Db; log?: Log | undefined; now?: (() => number) | undefined }) {
    this.db = opts.db
    this.log = opts.log
    this.now = opts.now ?? Date.now
  }

  /**
   * Persist an event to `kernel_events`. When `opts.q` is omitted (standalone write), immediately
   * drains matching active in-process consumers so synchronous transitions stay deterministic.
   * When `opts.q` is a transaction client, caller may call `drainConsumers()` after COMMIT.
   */
  async emit<P extends Record<string, unknown>>(
    eventType: KernelEventType,
    payload: P,
    opts: {
      aggregateKind?: string | null | undefined
      aggregateId?: string | null | undefined
      now?: number | undefined
      q?: SqlRunner | undefined
    } = {},
  ): Promise<KernelOutboxEvent<P>> {
    const now = opts.now ?? this.now()
    const q: SqlRunner = opts.q ?? this.db
    const res = await q.query<KernelEventRow>(
      `INSERT INTO kernel_events (event_type, aggregate_kind, aggregate_id, payload, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING *`,
      [eventType, opts.aggregateKind ?? null, opts.aggregateId ?? null, JSON.stringify(payload ?? {}), now],
    )
    const evt = rowToEvent(res.rows[0]!) as KernelOutboxEvent<P>
    // Only dispatch in-process consumers immediately when committed outside an open tx.
    if (opts.q === undefined || opts.q === this.db) {
      await this.drainMatchingConsumers(eventType)
    }
    return evt
  }

  /** Register a durable cursor-tracked in-process consumer (returns an unsubscribe callback). */
  registerConsumer(
    consumerId: string,
    eventTypes: readonly KernelEventType[] | '*',
    handler: OutboxConsumerHandler,
  ): () => void {
    const id = consumerId.trim()
    const entry: RegisteredConsumer = {
      consumerId: id,
      eventTypes: eventTypes === '*' ? null : new Set<string>(eventTypes),
      handler,
      inFlight: null,
      rescanRequested: false,
    }
    this.consumers.set(id, entry)
    return () => {
      if (this.consumers.get(id) === entry) this.consumers.delete(id)
    }
  }

  async ensureCursor(consumerId: string, startFromEventId = 0, now = this.now()): Promise<PluginEventCursor> {
    const res = await this.db.query<CursorRow>(
      `INSERT INTO plugin_event_cursors (consumer_id, last_event_id, status, updated_at)
       VALUES ($1, $2, 'active', $3)
       ON CONFLICT (consumer_id) DO UPDATE SET consumer_id = EXCLUDED.consumer_id
       RETURNING *`,
      [consumerId.trim(), startFromEventId, now],
    )
    return rowToCursor(res.rows[0]!)
  }

  async getCursor(consumerId: string): Promise<PluginEventCursor | null> {
    const row = (await this.db.query<CursorRow>(
      `SELECT * FROM plugin_event_cursors WHERE consumer_id = $1 LIMIT 1`,
      [consumerId.trim()],
    )).rows[0]
    return row ? rowToCursor(row) : null
  }

  async setCursorStatus(consumerId: string, status: 'active' | 'paused' | 'expired', now = this.now()): Promise<PluginEventCursor | null> {
    const row = (await this.db.query<CursorRow>(
      `UPDATE plugin_event_cursors
          SET status = $2,
              expired_at = CASE WHEN $2 = 'expired' THEN COALESCE(expired_at, $3) ELSE NULL END,
              updated_at = $3
        WHERE consumer_id = $1
        RETURNING *`,
      [consumerId.trim(), status, now],
    )).rows[0]
    return row ? rowToCursor(row) : null
  }

  /** Advance a consumer's cursor to `targetEventId` (or the latest event ID) after completing a `fullResync()`. */
  async resetExpiredCursor(consumerId: string, now = this.now(), targetEventId?: number): Promise<PluginEventCursor> {
    let headId: number
    if (typeof targetEventId === 'number' && Number.isSafeInteger(targetEventId) && targetEventId >= 0) {
      headId = targetEventId
    } else {
      const maxRow = (await this.db.query<{ max_id: number | null }>(`SELECT MAX(id) AS max_id FROM kernel_events`)).rows[0]
      headId = maxRow?.max_id !== null && maxRow?.max_id !== undefined ? Number(maxRow.max_id) : 0
    }
    const res = await this.db.query<CursorRow>(
      `INSERT INTO plugin_event_cursors (consumer_id, last_event_id, status, last_processed_at, expired_at, updated_at)
       VALUES ($1, $2, 'active', $3, NULL, $3)
       ON CONFLICT (consumer_id) DO UPDATE
         SET last_event_id = EXCLUDED.last_event_id,
             status = 'active',
             last_processed_at = EXCLUDED.last_processed_at,
             expired_at = NULL,
             updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [consumerId.trim(), headId, now],
    )
    return rowToCursor(res.rows[0]!)
  }

  /** Read pending events after `afterId` (optionally filtered by `eventTypes`). */
  async listSince(
    afterId: number,
    opts: { eventTypes?: readonly string[] | null | undefined; limit?: number | undefined } = {},
  ): Promise<KernelOutboxEvent[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 200, 1_000))
    const types = opts.eventTypes && opts.eventTypes.length > 0 ? [...opts.eventTypes] : null
    const res = types
      ? await this.db.query<KernelEventRow>(
          `SELECT * FROM kernel_events
            WHERE id > $1 AND event_type = ANY($2::text[])
            ORDER BY id ASC
            LIMIT $3`,
          [afterId, types, limit],
        )
      : await this.db.query<KernelEventRow>(
          `SELECT * FROM kernel_events
            WHERE id > $1
            ORDER BY id ASC
            LIMIT $2`,
          [afterId, limit],
        )
    return res.rows.map(rowToEvent)
  }

  /** Drain all pending matching events for a specific registered consumer. */
  async deliverPending(consumerId: string, limit = 100): Promise<number> {
    const consumer = this.consumers.get(consumerId)
    if (!consumer) return 0
    if (consumer.inFlight) {
      // Another event arrived while this consumer is draining: request a follow-up rescan
      // so concurrent emits are never stranded in `kernel_events`.
      consumer.rescanRequested = true
      return await consumer.inFlight
    }

    const batchLimit = Math.max(1, Math.min(limit, 1_000))
    const maxBatches = 50

    const task = (async (): Promise<number> => {
      let delivered = 0
      let batches = 0
      do {
        consumer.rescanRequested = false
        const cursor = await this.ensureCursor(consumer.consumerId, 0)
        if (cursor.status !== 'active') break
        const events = await this.listSince(cursor.lastEventId, {
          eventTypes: consumer.eventTypes ? [...consumer.eventTypes] : null,
          limit: batchLimit,
        })
        if (events.length === 0) continue
        let failed = false
        for (const evt of events) {
          try {
            await consumer.handler(evt)
            const now = this.now()
            await this.db.query(
              `UPDATE plugin_event_cursors
                  SET last_event_id = GREATEST(last_event_id, $2),
                      last_processed_at = $3,
                      updated_at = $3
                WHERE consumer_id = $1`,
              [consumer.consumerId, evt.id, now],
            )
            delivered++
          } catch (err) {
            this.log?.warn(
              { consumerId: consumer.consumerId, eventId: evt.id, eventType: evt.eventType, err: err instanceof Error ? err.message : String(err) },
              'kernel outbox consumer failed; will retry on next sweep',
            )
            failed = true
            break
          }
        }
        if (failed) break
        batches++
        if (events.length >= batchLimit && batches < maxBatches) {
          consumer.rescanRequested = true
        }
      } while (consumer.rescanRequested && batches < maxBatches)
      return delivered
    })()

    consumer.inFlight = task
    try {
      return await task
    } finally {
      if (consumer.inFlight === task) consumer.inFlight = null
    }
  }

  async drainMatchingConsumers(eventType?: string): Promise<number> {
    let total = 0
    for (const consumer of this.consumers.values()) {
      if (eventType && consumer.eventTypes !== null && !consumer.eventTypes.has(eventType)) continue
      total += await this.deliverPending(consumer.consumerId)
    }
    return total
  }

  /**
   * Prune `kernel_events` beyond `maxAgeMs` (default 7 days) or `maxRows` (default 100,000 rows),
   * and mark any consumer cursor whose `last_event_id` fell behind the pruned watermark as `'expired'`.
   *
   * Filtered registered consumers (subscribing to a subset of `event_type`s) are ONLY marked expired
   * when an event matching one of their subscribed types was pruned ahead of their `last_event_id` —
   * pruning unrelated event types never kills an active filtered consumer.
   */
  async prune(opts: {
    maxAgeMs?: number | undefined
    maxRows?: number | undefined
    now?: number | undefined
  } = {}): Promise<{ deleted: number; expiredCursors: number }> {
    const now = opts.now ?? this.now()
    const maxAgeMs = opts.maxAgeMs ?? DEFAULT_OUTBOX_RETENTION_MS
    const maxRows = opts.maxRows ?? DEFAULT_OUTBOX_MAX_ROWS
    const cutoffTs = now - maxAgeMs

    return await this.db.tx(async (tx) => {
      let deleted = 0
      let maxDeletedId = 0
      const maxDeletedByType = new Map<string, number>()

      const recordDeletedRows = (rows: ReadonlyArray<{ event_type: string; max_id: number; cnt: number }>) => {
        for (const r of rows) {
          const cnt = Number(r.cnt)
          const mid = Number(r.max_id)
          if (cnt <= 0) continue
          deleted += cnt
          if (mid > maxDeletedId) maxDeletedId = mid
          const prev = maxDeletedByType.get(r.event_type) ?? 0
          if (mid > prev) maxDeletedByType.set(r.event_type, mid)
        }
      }

      // 1) Age-based prune
      const byAge = await tx.query<{ event_type: string; max_id: number; cnt: number }>(
        `WITH del AS (
           DELETE FROM kernel_events WHERE created_at < $1 RETURNING id, event_type
         )
         SELECT event_type, MAX(id) AS max_id, COUNT(*)::int AS cnt
           FROM del
          GROUP BY event_type`,
        [cutoffTs],
      )
      recordDeletedRows(byAge.rows)

      // 2) Row-count ceiling prune (keep newest `maxRows`)
      if (maxRows >= 0) {
        const byCount = await tx.query<{ event_type: string; max_id: number; cnt: number }>(
          `WITH doomed AS (
             SELECT id FROM kernel_events ORDER BY id DESC OFFSET $1
           ),
           del AS (
             DELETE FROM kernel_events WHERE id IN (SELECT id FROM doomed) RETURNING id, event_type
           )
           SELECT event_type, MAX(id) AS max_id, COUNT(*)::int AS cnt
             FROM del
            GROUP BY event_type`,
          [maxRows],
        )
        recordDeletedRows(byCount.rows)
      }

      // 3) Mark any lagged cursors as `expired` (respecting subscribed eventTypes for active registered consumers)
      let expiredCursors = 0
      if (maxDeletedId > 0) {
        const cursors = (await tx.query<{ consumer_id: string; last_event_id: number; status: string }>(
          `SELECT consumer_id, last_event_id, status
             FROM plugin_event_cursors
            WHERE status <> 'expired'
              FOR UPDATE`,
        )).rows
        const toExpire: string[] = []
        for (const cur of cursors) {
          const lastId = Number(cur.last_event_id)
          const reg = this.consumers.get(cur.consumer_id)
          if (reg && reg.eventTypes !== null && cur.status === 'active') {
            let relevantMax = 0
            for (const t of reg.eventTypes) {
              const mid = maxDeletedByType.get(t) ?? 0
              if (mid > relevantMax) relevantMax = mid
            }
            if (relevantMax > 0 && lastId < relevantMax) {
              toExpire.push(cur.consumer_id)
            }
          } else if (lastId < maxDeletedId) {
            toExpire.push(cur.consumer_id)
          }
        }
        if (toExpire.length > 0) {
          const exp = await tx.query(
            `UPDATE plugin_event_cursors
                SET status = 'expired',
                    expired_at = COALESCE(expired_at, $2),
                    updated_at = $2
              WHERE consumer_id = ANY($1::text[])
                AND status <> 'expired'`,
            [toExpire, now],
          )
          expiredCursors = exp.rowCount ?? 0
        }
      }

      return { deleted, expiredCursors }
    })
  }
}
