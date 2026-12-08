/**
 * Dev/test Postgres: embedded-postgres (MIT, real PostgreSQL 16 binaries). Own work.
 * Evaluated against PGlite (see README): PGlite is single-connection WASM PG18 without pgvector in its Node exports, so it cannot
 * exercise row locks / concurrent transactions / LISTEN across connections; embedded-postgres can, and keeps migrations identical to production.
 */
import EmbeddedPostgres from 'embedded-postgres'
import { mkdtemp, rm, mkdir, readFile, stat } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomic } from '../util/atomic.ts'

export interface EmbeddedDb { url: string; port: number; dir: string; stop(): Promise<void> }

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })
}

/** Boots an embedded PG16 in `dir` (default: a fresh temp dir, removed on stop). Listens on 127.0.0.1 only. */
export async function startEmbedded(opts: { dir?: string; port?: number; keep?: boolean } = {}): Promise<EmbeddedDb> {
  const dir = opts.dir ?? (await mkdtemp(join(tmpdir(), 'aa-pg-')))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const port = opts.port ?? (await freePort())
  const persistent = opts.keep === true
  const dataDir = join(dir, 'data')
  const initialised = await stat(join(dataDir, 'PG_VERSION')).then(() => true, (e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return false; throw e })
  const passwordFile = join(dir, 'password')
  let password: string
  if (persistent) {
    try { password = (await readFile(passwordFile, 'utf8')).trim() }
    catch (e) {
      if (initialised || (e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('persistent embedded PG needs its private password file; refusing to reinitialise existing data')
      password = randomBytes(32).toString('base64url')
      await writeFileAtomic(passwordFile, password + '\n')
    }
    if (password.length < 16) throw new Error('invalid persistent embedded PG password file')
  } else password = randomBytes(32).toString('base64url')
  // Scratch tests trade durability for speed. Persistent deployments retain PostgreSQL's fsync/WAL guarantees.
  const tuning = persistent ? ['-c', 'max_connections=30', '-c', 'shared_buffers=64MB'] : ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'max_connections=100']
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir, user: 'postgres', password, port, persistent,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags: ['-c', 'listen_addresses=127.0.0.1', ...tuning],
    onLog: () => {}, onError: () => {},
  })
  try {
    if (!initialised) await pg.initialise()
    await pg.start()
  } catch (err) {
    if (opts.dir === undefined && opts.keep !== true) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw err
  }
  let postmasterPid: number | undefined
  try {
    const firstLine = (await readFile(join(dataDir, 'postmaster.pid'), 'utf8')).split(/\r?\n/, 1)[0]?.trim()
    const parsed = firstLine ? Number.parseInt(firstLine, 10) : Number.NaN
    if (Number.isInteger(parsed) && parsed > 1) postmasterPid = parsed
  } catch { /* best effort */ }

  let stopped = false
  let stopPromise: Promise<void> | undefined
  const isPostmasterAlive = (): boolean => {
    if (postmasterPid === undefined || process.platform === 'win32') return true
    try {
      process.kill(postmasterPid, 0)
      return true
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== 'ESRCH'
    }
  }
  // Synchronous fallback: if the Node process exits without awaiting stop() (e.g. a test file omitted stopShared()
  // or process.exit() bypassed embedded-postgres's async exit-hook), send SIGINT (Postgres Fast Shutdown) so the
  // postmaster cleanly detaches and releases its SysV shared memory segment instead of leaking an orphan daemon.
  const onProcessExit = (): void => {
    if (stopped || postmasterPid === undefined || process.platform === 'win32') return
    try { process.kill(postmasterPid, 'SIGINT') } catch { /* already gone */ }
  }
  process.on('exit', onProcessExit)

  const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`
  return {
    url, port, dir,
    stop() {
      stopPromise ??= (async () => {
        stopped = true
        process.off('exit', onProcessExit)
        // Upstream embedded-postgres never clears `this.process` on unexpected exit (SIGKILL/OOM), so awaiting
        // `pg.stop()` directly after postgres already died registers `process.on('exit')` on a dead ChildProcess
        // and hangs forever. Guard against both pre-dead PIDs and mid-shutdown crashes.
        if (isPostmasterAlive()) {
          let stopTimer: ReturnType<typeof setTimeout> | undefined
          let pollTimer: ReturnType<typeof setInterval> | undefined
          try {
            await Promise.race([
              pg.stop(),
              new Promise<void>((resolve) => {
                pollTimer = setInterval(() => {
                  if (!isPostmasterAlive()) resolve()
                }, 100)
                pollTimer.unref?.()
                stopTimer = setTimeout(() => {
                  if (postmasterPid !== undefined && process.platform !== 'win32') {
                    try { process.kill(postmasterPid, 'SIGINT') } catch { /* already gone */ }
                  }
                  resolve()
                }, 10_000)
                stopTimer.unref?.()
              }),
            ])
          } catch {
            if (postmasterPid !== undefined && process.platform !== 'win32') {
              try { process.kill(postmasterPid, 'SIGINT') } catch { /* already gone */ }
            }
          } finally {
            if (pollTimer !== undefined) clearInterval(pollTimer)
            if (stopTimer !== undefined) clearTimeout(stopTimer)
          }
        }
        if (!isPostmasterAlive()) {
          // Clear upstream EmbeddedPostgres.process so its asyncExitHook does not hang waiting on a dead child.
          ;(pg as unknown as { process?: unknown }).process = undefined
        }
        if (opts.keep !== true) {
          if (opts.dir === undefined) {
            await rm(dir, { recursive: true, force: true }).catch(() => undefined)
          } else {
            await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
          }
        }
      })()
      return stopPromise
    },
  }
}

/** Create an isolated database (for tests) on a running server and return its URL. */
export async function createDatabase(adminUrl: string, name: string): Promise<string> {
  const { default: pgmod } = await import('pg')
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw new Error('bad database name')
  const c = new pgmod.Client({ connectionString: adminUrl })
  await c.connect()
  try { await c.query(`CREATE DATABASE ${name}`) } finally { await c.end() }
  const u = new URL(adminUrl)
  u.pathname = '/' + name
  return u.toString()
}
