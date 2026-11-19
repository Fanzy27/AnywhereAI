/**
 * Maintenance timers: registered at boot, cleared at shutdown. Own work.
 * Jobs: pruneRaw (event_raw retention), expired pairing codes, idempotency_keys cleanup, expired SSE stream tickets.
 * Timers are unref'd and a job never overlaps itself; a failing job is logged and retried on the next tick (never crashes the process).
 */
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { SessionStore } from '../store/sessions.ts'
import type { AuthService } from '../auth/service.ts'
import type { TicketStore } from '../auth/tickets.ts'

export interface MaintOpts {
  intervalMs: number; ticketSweepMs: number; rawRetentionDays: number; idempotencyTtlHours: number; pairingRetentionHours: number
  now?: () => number
}
export interface MaintDeps { db: Db; log: Log; store: SessionStore; auth: AuthService; tickets: TicketStore }

export async function purgeIdempotency(db: Db, ttlMs: number, now: number): Promise<number> {
  const r = await db.query(`DELETE FROM idempotency_keys WHERE created_at < $1`, [now - ttlMs])
  return r.rowCount ?? 0
}

export class Maintenance {
  private timers: ReturnType<typeof setInterval>[] = []
  private running = new Set<string>()
  readonly runs: Record<string, number> = {}
  private readonly d: MaintDeps
  private readonly o: MaintOpts
  constructor(d: MaintDeps, o: MaintOpts) { this.d = d; this.o = o }
  private get now(): number { return (this.o.now ?? Date.now)() }

  start(): void {
    if (this.timers.length > 0) return
    this.every('pruneRaw', this.o.intervalMs, async () => this.d.store.pruneRaw(this.o.rawRetentionDays * 86_400_000))
    this.every('pairingCodes', this.o.intervalMs, async () => this.d.auth.purgeExpired(this.o.pairingRetentionHours * 3_600_000))
    this.every('idempotencyKeys', this.o.intervalMs, async () => purgeIdempotency(this.d.db, this.o.idempotencyTtlHours * 3_600_000, this.now))
    this.every('streamTickets', this.o.ticketSweepMs, async () => this.d.tickets.sweep())
  }
  stop(): void { for (const t of this.timers) clearInterval(t); this.timers = [] }
  get active(): number { return this.timers.length }

  /** Run every job once now (also used by tests and for an immediate sweep at boot). */
  async runAll(): Promise<Record<string, number>> {
    const out: Record<string, number> = {}
    for (const [name, fn] of this.jobs()) out[name] = await this.run(name, fn)
    return out
  }
  private jobs(): [string, () => Promise<number>][] {
    return [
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
