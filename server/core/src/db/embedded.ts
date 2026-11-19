/**
 * Dev/test Postgres: embedded-postgres (MIT, real PostgreSQL 16 binaries). Own work.
 * Evaluated against PGlite (see README): PGlite is single-connection WASM PG18 without pgvector in its Node exports, so it cannot
 * exercise row locks / concurrent transactions / LISTEN across connections; embedded-postgres can, and keeps migrations identical to production.
 */
import EmbeddedPostgres from 'embedded-postgres'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
  await mkdir(dir, { recursive: true })
  const port = opts.port ?? (await freePort())
  const password = 'aa-dev-' + Math.random().toString(36).slice(2)
  const pg = new EmbeddedPostgres({
    databaseDir: join(dir, 'data'), user: 'postgres', password, port, persistent: opts.keep === true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'max_connections=100'],
    onLog: () => {}, onError: () => {},
  })
  await pg.initialise()
  await pg.start()
  const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`
  return {
    url, port, dir,
    async stop() {
      await pg.stop()
      if (opts.dir === undefined && opts.keep !== true) await rm(dir, { recursive: true, force: true })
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
