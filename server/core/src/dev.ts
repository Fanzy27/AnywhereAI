/**
 * `npm run dev`: boots the hub with embedded Postgres 16 in a temp dir (removed on exit unless AA_DEV_KEEP=1), generates an admin token, prints the
 * connection info once to stdout. Nothing is written outside the temp dir. Own work.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createRootLogger } from './util/logger.ts'
import { startEmbedded } from './db/embedded.ts'
import { Db, runMigrations } from './db/pool.ts'
import { AuthService } from './auth/service.ts'
import { SessionStore } from './store/sessions.ts'
import { Fanout } from './hub/fanout.ts'
import { Hub } from './hub/hub.ts'
import { buildServer } from './http/server.ts'
import { loadConfig } from './config.ts'
import { PROTOCOL_VERSION } from '@anywhereai/protocol'

const base = process.env['AA_DATA_DIR'] ?? (await mkdtemp(join(tmpdir(), 'aa-dev-')))
const keep = process.env['AA_DEV_KEEP'] === '1'
const adminToken = process.env['AA_ADMIN_TOKEN'] ?? 'aa-admin-' + randomBytes(24).toString('base64url')
const cfg = loadConfig({ ...process.env, AA_DATA_DIR: base, AA_ADMIN_TOKEN: adminToken, AA_PORT: process.env['AA_PORT'] ?? '8787' })
const log = createRootLogger({ level: cfg.AA_LOG_LEVEL })
const pg = await startEmbedded({ dir: join(base, 'pg') })
const db = new Db(pg.url, log)
await runMigrations(db)
const auth = new AuthService(db, log, { adminToken, pairingCodeTtlSec: cfg.AA_PAIRING_TTL_SEC, serverVersion: PROTOCOL_VERSION })
const store = new SessionStore(db, log, { catchupMaxEvents: cfg.AA_CATCHUP_MAX_EVENTS })
const fanout = new Fanout({ coalesceMs: cfg.AA_COALESCE_MS, maxBacklog: cfg.AA_STREAM_MAX_BACKLOG, maxBuffered: 5_000 })
const hub = new Hub({ db, log, cfg, auth, store, fanout, serverVersion: PROTOCOL_VERSION })
const app = await buildServer({ hub, log, cfg })
await app.listen({ host: cfg.AA_HOST, port: cfg.AA_PORT })
const addr = app.server.address()
const port = typeof addr === 'object' && addr ? addr.port : cfg.AA_PORT
console.log(`\naa-core dev server: http://${cfg.AA_HOST}:${String(port)}\ndata dir: ${base}\nadmin token: ${adminToken}\n`)

let stopping = false
const stop = async (): Promise<void> => {
  if (stopping) return
  stopping = true
  await hub.shutdown(); await app.close(); await db.close(); await pg.stop()
  if (!keep) await rm(base, { recursive: true, force: true })
  process.exit(0)
}
process.once('SIGINT', () => void stop())
process.once('SIGTERM', () => void stop())
