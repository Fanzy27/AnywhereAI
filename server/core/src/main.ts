/**
 * Server entry point. Own work. Reads config from env, optionally boots embedded Postgres if no AA_DB_URL is set.
 * First run: if no admin exists (and AA_ADMIN_TOKEN is unset) a one-time setup token is printed to the log; see README "First-run setup".
 */
import { loadConfig } from './config.ts'
import { createRootLogger } from './util/logger.ts'
import { Db } from './db/pool.ts'
import { startEmbedded } from './db/embedded.ts'
import { bootCore } from './boot.ts'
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
    log.info('embedded pg running')
  }
  const core = await bootCore(cfg, log, new Db(dbUrl, log))
  log.info({ host: cfg.AA_HOST, port: cfg.AA_PORT }, 'aa-core listening')

  let stopping = false
  const shutdown = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    log.info('shutting down')
    await core.stop()
    if (stopEmbedded) await stopEmbedded()
    process.exit(0)
  }
  // embedded-postgres installs its own exit hook that exits (130/143) before our async cleanup finishes; ours replaces it (we stop PG ourselves)
  for (const sig of ['SIGINT', 'SIGTERM'] as const) { process.removeAllListeners(sig); process.once(sig, () => void shutdown()) }
}

main().catch((e) => { log.fatal({ err: (e as Error).stack }, 'startup failed'); process.exit(1) })
