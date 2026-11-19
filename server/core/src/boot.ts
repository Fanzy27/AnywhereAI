/** Shared wiring for `main.ts` (production) and `dev.ts`: migrations, admin/setup, hub, HTTP server, maintenance timers, and one `stop()` that undoes all of it. Own work. */
import type { FastifyInstance } from 'fastify'
import { PROTOCOL_VERSION } from '@anywhereai/protocol'
import type { Config } from './config.ts'
import type { Log } from './util/logger.ts'
import { Db, runMigrations } from './db/pool.ts'
import { AuthService } from './auth/service.ts'
import { SessionStore } from './store/sessions.ts'
import { Fanout } from './hub/fanout.ts'
import { Hub } from './hub/hub.ts'
import { buildServer } from './http/server.ts'
import { Maintenance } from './maint/timers.ts'
import { loadJiebaTokenizer, type Tokenizer } from './docs/tokenize.ts'
import { ChiefService } from './chief/service.ts'
import type { Summarizer } from './digest/summarize.ts'

export interface Core { db: Db; auth: AuthService; store: SessionStore; hub: Hub; chief: ChiefService; app: FastifyInstance; maint: Maintenance; setupTokenPrinted: boolean; stop(): Promise<void> }

/** Print the one-time setup token. Goes to the server log exactly once; nothing else ever logs it. */
export function printSetupToken(log: Log, raw: string): void {
  const line = `FIRST-RUN SETUP: no admin exists. One-time setup token (shown once, valid until used or the next restart): ${raw} -- POST /api/v1/setup {"setupToken":"<token>"} returns the admin token once.`
  if (log.isLevelEnabled('warn')) log.warn(line)
  else process.stderr.write(line + '\n')   // a quiet log level must not hide the only way to finish setup
}

/** `tokenizer`: undefined = try nodejieba (optional dependency); `false` = none (simple tsvector + substring only). `docNow` = clock of the document write limiter (tests). */
export async function bootCore(cfg: Config, log: Log, db: Db, opts: { listen?: boolean; tokenizer?: Tokenizer | false; docNow?: () => number; summarizer?: Summarizer; chiefNow?: () => number } = {}): Promise<Core> {
  const mig = await runMigrations(db, { pgvector: cfg.AA_PGVECTOR })
  if (mig.deferred.length > 0) log.info({ deferred: mig.deferred }, 'conditional migrations not applied (AA_PGVECTOR is off)')
  const auth = new AuthService(db, log, { adminToken: cfg.AA_ADMIN_TOKEN, pairingCodeTtlSec: cfg.AA_PAIRING_TTL_SEC, serverVersion: PROTOCOL_VERSION, setupMaxFailures: cfg.AA_SETUP_MAX_FAILURES, setupLockSec: cfg.AA_SETUP_LOCK_SEC })
  await auth.loadAdmin()
  const setupTokenPrinted = await auth.ensureSetupToken((raw) => printSetupToken(log, raw))
  const store = new SessionStore(db, log, { catchupMaxEvents: cfg.AA_CATCHUP_MAX_EVENTS })
  const fanout = new Fanout({ coalesceMs: cfg.AA_COALESCE_MS, maxBacklog: cfg.AA_STREAM_MAX_BACKLOG, maxBuffered: 5_000 })
  const hub = new Hub({ db, log, cfg, auth, store, fanout, serverVersion: PROTOCOL_VERSION })
  const maint = new Maintenance({ db, log, store, auth, tickets: hub.tickets }, {
    intervalMs: cfg.AA_MAINT_INTERVAL_MS, ticketSweepMs: cfg.AA_TICKET_SWEEP_MS, rawRetentionDays: cfg.AA_RAW_RETENTION_DAYS,
    idempotencyTtlHours: cfg.AA_IDEMPOTENCY_TTL_HOURS, pairingRetentionHours: cfg.AA_PAIRING_RETENTION_HOURS, ledgerTtlDays: cfg.AA_LEDGER_TTL_DAYS,
  })
  await maint.runAll()
  maint.start()
  const tokenize = opts.tokenizer === false ? undefined : (opts.tokenizer ?? loadJiebaTokenizer(log))
  const chief = new ChiefService({ hub, cfg, log, tokenize, summarizer: opts.summarizer, now: opts.chiefNow })
  await chief.start()
  const app = await buildServer({ hub, log, cfg, tokenize, docNow: opts.docNow, chief })
  if (opts.listen !== false) await app.listen({ host: cfg.AA_HOST, port: cfg.AA_PORT })
  let stopped = false
  return {
    db, auth, store, hub, chief, app, maint, setupTokenPrinted,
    async stop() { if (stopped) return; stopped = true; maint.stop(); await chief.stop(); await hub.shutdown(); await app.close(); await db.close() },
  }
}
