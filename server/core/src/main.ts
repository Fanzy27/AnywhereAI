/**
 * Server entry point. Own work. Reads config from env, optionally boots embedded Postgres if no AA_DB_URL is set.
 */
import { loadConfig, validateDataDir } from './config.ts'
import { createRootLogger } from './util/logger.ts'
import { Db, runMigrations } from './db/pool.ts'
import { startEmbedded } from './db/embedded.ts'
import { AuthService } from './auth/service.ts'
import { SessionStore } from './store/sessions.ts'
import { Fanout } from './hub/fanout.ts'
import { Hub } from './hub/hub.ts'
import { buildServer } from './http/server.ts'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { PROTOCOL_VERSION } from '@anywhereai/protocol'

const cfg = loadConfig()
const log = createRootLogger({ level: cfg.AA_LOG_LEVEL })

async function main(): Promise<void> {
  log.info({ version: PROTOCOL_VERSION, port: cfg.AA_PORT, host: cfg.AA_HOST }, 'aa-core starting')
  await mkdir(cfg.AA_DATA_DIR, { recursive: true })
  let dbUrl = cfg.AA_DB_URL
  let stopEmbedded: (() => Promise<void>) | undefined
  if (!dbUrl) {
    log.info('AA_DB_URL not set; booting embedded Postgres in AA_DATA_DIR/pg')
    const pg = await startEmbedded({ dir: join(cfg.AA_DATA_DIR, 'pg'), keep: true })
    dbUrl = pg.url
    stopEmbedded = pg.stop
    log.info({ url: dbUrl.replace(/:[^:@]+@/, ':***@') }, 'embedded pg running')
  }
  const db = new Db(dbUrl, log)
  await runMigrations(db)
  const auth = new AuthService(db, log, { adminToken: cfg.AA_ADMIN_TOKEN, pairingCodeTtlSec: cfg.AA_PAIRING_TTL_SEC, serverVersion: PROTOCOL_VERSION })
  const store = new SessionStore(db, log, { catchupMaxEvents: cfg.AA_CATCHUP_MAX_EVENTS })
  const fanout = new Fanout({ coalesceMs: cfg.AA_COALESCE_MS, maxBacklog: cfg.AA_STREAM_MAX_BACKLOG, maxBuffered: 5_000 })
  const hub = new Hub({ db, log, cfg, auth, store, fanout, serverVersion: PROTOCOL_VERSION })
  const app = await buildServer({ hub, log, cfg })
  await app.listen({ host: cfg.AA_HOST, port: cfg.AA_PORT })
  log.info({ host: cfg.AA_HOST, port: cfg.AA_PORT }, 'aa-core listening')

  const shutdown = async (): Promise<void> => {
    log.info('shutting down')
    await hub.shutdown()
    await app.close()
    await db.close()
    if (stopEmbedded) await stopEmbedded()
    process.exit(0)
  }
  process.once('SIGTERM', () => void shutdown())
  process.once('SIGINT', () => void shutdown())
}

main().catch((e) => { log.fatal({ err: (e as Error).stack }, 'startup failed'); process.exit(1) })
