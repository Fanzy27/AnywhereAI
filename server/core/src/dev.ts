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
import { Db } from './db/pool.ts'
import { bootCore } from './boot.ts'
import { loadConfig } from './config.ts'

const base = process.env['AA_DATA_DIR'] ?? (await mkdtemp(join(tmpdir(), 'aa-dev-')))
const keep = process.env['AA_DEV_KEEP'] === '1'
const adminToken = process.env['AA_ADMIN_TOKEN'] ?? 'aa-admin-' + randomBytes(24).toString('base64url')
const cfg = loadConfig({ ...process.env, AA_DATA_DIR: base, AA_ADMIN_TOKEN: adminToken, AA_PORT: process.env['AA_PORT'] ?? '8787' })
const log = createRootLogger({ level: cfg.AA_LOG_LEVEL })
const pg = await startEmbedded({ dir: join(base, 'pg') })
const core = await bootCore(cfg, log, new Db(pg.url, log))
const app = core.app
const addr = app.server.address()
const port = typeof addr === 'object' && addr ? addr.port : cfg.AA_PORT
console.log(`\naa-core dev server: http://${cfg.AA_HOST}:${String(port)}\ndata dir: ${base}\nadmin token: ${adminToken}\n`)

let stopping = false
const stop = async (): Promise<void> => {
  if (stopping) return
  stopping = true
  await core.stop(); await pg.stop()
  if (!keep) await rm(base, { recursive: true, force: true })
  process.exit(0)
}
// embedded-postgres installs its own exit hook that calls process.exit(130/143) before our async cleanup finishes; ours replaces it (we stop PG ourselves)
for (const sig of ['SIGINT', 'SIGTERM'] as const) { process.removeAllListeners(sig); process.once(sig, () => void stop()) }
