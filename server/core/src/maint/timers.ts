/**
 * Maintenance timers: registered at boot, cleared at shutdown. Own work.
 * Jobs: pruneRaw (event_raw retention), bounded table retention (`retention.ts`), document history packing (`docs/history.ts`), expired pairing codes, idempotency_keys cleanup, expired SSE stream tickets.
 * Timers are unref'd and a job never overlaps itself; a failing job is logged and retried on the next tick (never crashes the process).
 */
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { SessionStore } from '../store/sessions.ts'
import type { AuthService } from '../auth/service.ts'
import type { DownloadTicketStore, TicketStore } from '../auth/tickets.ts'
import { purgeExpiredSources } from '../sources/service.ts'
import { purgeExpiredAttachments } from '../attachments/store.ts'
import { purgePushDedupe } from '../push/service.ts'
import { pruneSseReplay } from '../hub/sse-replay.ts'
import { purgeRetention } from './retention.ts'
import { packDocumentHistory } from '../docs/history.ts'

export interface MaintOpts {
  intervalMs: number; ticketSweepMs: number; rawRetentionDays: number; idempotencyTtlHours: number; pairingRetentionHours: number
  /** finished answer_ledger / deliveries / tool_requests rows older than this are deleted; job is off when undefined */
  ledgerTtlDays?: number | undefined
  sseReplay?: { retentionHours: number; maxRows: number } | undefined
  dataDir?: string | undefined
  sources?: boolean
  /** Interval (ms) for periodic stale-running session reconciliation (default: 120_000 ms when `reconcileSessions` is supplied). */
  reconcileIntervalMs?: number | undefined
  /** Bounded retention sweep (`retention.ts`); defaults to on whenever `sources` is on (the production boot). */
  retention?: boolean | undefined
  now?: () => number
}
export interface MaintDeps { db: Db; log: Log; store: SessionStore; auth: AuthService; tickets: TicketStore; downloadTickets?: DownloadTicketStore; reconcileSessions?: () => Promise<number>; pruneOutbox?: (now: number) => Promise<number> }

/** Document history packing (`docs/history.ts`): older revisions become reverse deltas, undo data becomes references. */
async function packHistoryCount(db: Db): Promise<number> {
  const r = await packDocumentHistory(db)
  return r.revisions + r.changesetDocs
}

export async function purgeIdempotency(db: Db, ttlMs: number, now: number): Promise<number> {
  const r = await db.query(`DELETE FROM idempotency_keys WHERE created_at < $1`, [now - ttlMs])
  return r.rowCount ?? 0
}

/**
 * Delete finished idempotency-ledger rows older than `ttlMs`: answer_ledger 'unknown'/'acked', deliveries 'unknown' and finished ('landed'/'rejected' = acked, 'failed'),
 * and the Chief's tool_requests ('done'/'unknown'). In-flight ('sending') rows are never touched. After the TTL a replay of the same key is treated as new
 * (the same window the idempotency_keys cleanup already uses).
 */
export async function purgeLedgers(db: Db, ttlMs: number, now: number): Promise<number> {
  const cut = now - ttlMs
  const a = await db.query(`DELETE FROM answer_ledger WHERE status IN ('unknown','acked','failed') AND updated_at < $1`, [cut])
  const d = await db.query(`DELETE FROM deliveries WHERE status IN ('unknown','landed','rejected','failed') AND updated_at < $1`, [cut])
  const t = await db.query(`DELETE FROM tool_requests WHERE status IN ('done','unknown') AND updated_at < $1`, [cut])
  return (a.rowCount ?? 0) + (d.rowCount ?? 0) + (t.rowCount ?? 0)
}

export class Maintenance {
  private timers: ReturnType<typeof setInterval>[] = []
  private firstRuns: ReturnType<typeof setTimeout>[] = []
  private running = new Set<string>()
  readonly runs: Record<string, number> = {}
  private readonly d: MaintDeps
  private readonly o: MaintOpts
  constructor(d: MaintDeps, o: MaintOpts) { this.d = d; this.o = o }
  private get now(): number { return (this.o.now ?? Date.now)() }
  private get retentionOn(): boolean { return this.o.retention ?? this.o.sources === true }

  start(): void {
    if (this.timers.length > 0) return
    if (this.o.sources) this.every('sourceEvents', this.o.intervalMs, async () => purgeExpiredSources(this.d.db, this.now))
    if (this.retentionOn) this.every('retention', this.o.intervalMs, async () => purgeRetention(this.d.db, this.now))
    if (this.retentionOn) {
      // Not part of runAll(): boot awaits runAll, and the first pass after an upgrade may have a long history to pack.
      const pack = async (): Promise<number> => packHistoryCount(this.d.db)
      this.every('docHistory', this.o.intervalMs, pack)
      const first = setTimeout(() => { void this.run('docHistory', pack) }, Math.min(60_000, this.o.intervalMs))
      first.unref()
      this.firstRuns.push(first)
    }
    this.every('pruneRaw', this.o.intervalMs, async () => this.d.store.pruneRaw(this.o.rawRetentionDays * 86_400_000))
    this.every('pairingCodes', this.o.intervalMs, async () => this.d.auth.purgeExpired(this.o.pairingRetentionHours * 3_600_000))
    this.every('idempotencyKeys', this.o.intervalMs, async () => purgeIdempotency(this.d.db, this.o.idempotencyTtlHours * 3_600_000, this.now))
    this.every('streamTickets', this.o.ticketSweepMs, async () => this.d.tickets.sweep() + (this.d.downloadTickets?.sweep() ?? 0))
    if (this.d.reconcileSessions) {
      const reconFn = this.d.reconcileSessions
      this.every('reconcileSessions', Math.max(5_000, this.o.reconcileIntervalMs ?? 120_000), async () => reconFn())
    }
    if (this.d.pruneOutbox) {
      const outboxFn = this.d.pruneOutbox
      this.every('kernelOutbox', this.o.intervalMs, async () => outboxFn(this.now))
    }
    if (this.o.dataDir) {
      const dataDir = this.o.dataDir
      this.every('attachments', this.o.intervalMs, async () => purgeExpiredAttachments(this.d.db, dataDir, this.now))
    }
    const ttl = this.o.ledgerTtlDays
    if (ttl !== undefined) {
      this.every('ledgers', this.o.intervalMs, async () => {
        let removed = await purgeLedgers(this.d.db, ttl * 86_400_000, this.now)
        if (this.o.dataDir) {
          removed += await purgePushDedupe(this.d.db, this.now).catch((e: unknown) => {
            this.d.log.warn({ job: 'pushDedupe', err: (e as Error).message }, 'maintenance job failed')
            return 0
          })
        }
        if (this.o.sseReplay) {
          removed += await pruneSseReplay(this.d.db, {
            maxAgeMs: this.o.sseReplay.retentionHours * 3_600_000,
            maxRowsPerKind: this.o.sseReplay.maxRows,
            now: this.now,
          }).catch((e: unknown) => {
            this.d.log.warn({ job: 'sseReplay', err: (e as Error).message }, 'maintenance job failed')
            return 0
          })
        }
        return removed
      })
    }
  }
  stop(): void { for (const t of this.timers) clearInterval(t); this.timers = []; for (const t of this.firstRuns) clearTimeout(t); this.firstRuns = [] }
  get active(): number { return this.timers.length }

  /** Run every job once now (also used by tests and for an immediate sweep at boot). */
  async runAll(): Promise<Record<string, number>> {
    const out: Record<string, number> = {}
    for (const [name, fn] of this.jobs()) out[name] = await this.run(name, fn)
    return out
  }
  private jobs(): [string, () => Promise<number>][] {
    const ttl = this.o.ledgerTtlDays
    return [
      ...(this.o.sources ? [['sourceEvents', async () => purgeExpiredSources(this.d.db, this.now)] as [string, () => Promise<number>]] : []),
      ...(this.retentionOn ? [['retention', async () => purgeRetention(this.d.db, this.now)] as [string, () => Promise<number>]] : []),
      ...(ttl !== undefined ? [['ledgers', async () => purgeLedgers(this.d.db, ttl * 86_400_000, this.now)] as [string, () => Promise<number>]] : []),
      ...(this.o.sseReplay ? [['sseReplay', async () => pruneSseReplay(this.d.db, { maxAgeMs: this.o.sseReplay!.retentionHours * 3_600_000, maxRowsPerKind: this.o.sseReplay!.maxRows, now: this.now })] as [string, () => Promise<number>]] : []),
      ...(this.o.dataDir ? [
        ['attachments', async () => purgeExpiredAttachments(this.d.db, this.o.dataDir!, this.now)] as [string, () => Promise<number>],
        ['pushDedupe', async () => purgePushDedupe(this.d.db, this.now)] as [string, () => Promise<number>],
      ] : []),
      ...(this.d.pruneOutbox ? [['kernelOutbox', async () => this.d.pruneOutbox!(this.now)] as [string, () => Promise<number>]] : []),
      ['pruneRaw', async () => this.d.store.pruneRaw(this.o.rawRetentionDays * 86_400_000)],
      ['pairingCodes', async () => this.d.auth.purgeExpired(this.o.pairingRetentionHours * 3_600_000)],
      ['idempotencyKeys', async () => purgeIdempotency(this.d.db, this.o.idempotencyTtlHours * 3_600_000, this.now)],
      ['streamTickets', async () => this.d.tickets.sweep()],
    ]
  }
  private every(name: string, ms: number, fn: () => Promise<number>): void {
    const t = setInterval(() => { void this.run(name, fn) }, ms)
    t.unref()
    this.timers.push(t)
  }
  private async run(name: string, fn: () => Promise<number>): Promise<number> {
    if (this.running.has(name)) return 0
    this.running.add(name)
    try {
      const n = await fn()
      this.runs[name] = (this.runs[name] ?? 0) + 1
      if (n > 0) this.d.log.info({ job: name, removed: n }, 'maintenance')
      return n
    } catch (e) { this.d.log.warn({ job: name, err: (e as Error).message }, 'maintenance job failed'); return 0 }
    finally { this.running.delete(name) }
  }
}
