/** Real PG restart regression: a persistent deployment retains rows, password and WAL durability. Own work. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { startEmbedded, type EmbeddedDb } from '../src/db/embedded.ts'

test('persistent embedded PG restarts with the same credential and durable rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-persistent-pg-'))
  let db: EmbeddedDb | undefined
  let client: pg.Client | undefined
  try {
    db = await startEmbedded({ dir: root, keep: true })
    const password = new URL(db.url).password
    assert.equal((await stat(join(root, 'password'))).mode & 0o777, 0o600)
    client = new pg.Client({ connectionString: db.url }); await client.connect()
    await client.query("CREATE TABLE restart_probe (value text); INSERT INTO restart_probe VALUES ('retained')")
    for (const setting of ['fsync', 'synchronous_commit', 'full_page_writes']) assert.equal((await client.query('SHOW ' + setting)).rows[0]?.[setting], 'on')
    await client.end(); client = undefined; await db.stop(); db = undefined
    db = await startEmbedded({ dir: root, keep: true })
    assert.equal(new URL(db.url).password, password)
    client = new pg.Client({ connectionString: db.url }); await client.connect()
    assert.deepEqual((await client.query('SELECT value FROM restart_probe')).rows, [{ value: 'retained' }])
  } finally { await client?.end(); await db?.stop(); await rm(root, { recursive: true, force: true }) }
})

test('with-pg.ts stops embedded Postgres cleanly on SIGTERM without leaving an orphan listener', async () => {
  if (process.platform === 'win32') return
  const scriptPath = resolve(import.meta.dirname, '..', 'scripts', 'with-pg.ts')
  const child = spawn(
    process.execPath,
    [scriptPath, '--', process.execPath, '-e', 'console.log(process.env.AA_TEST_PG_URL); setInterval(() => {}, 1000)'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let out = ''
  let port = 0
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
  })
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); rejectReady(new Error('with-pg did not start within 15s')) }, 15_000)
    child.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
      const m = out.match(/postgres:\/\/\S+/)
      if (m) {
        clearTimeout(timer)
        port = Number(new URL(m[0]).port)
        resolveReady()
      }
    })
    child.once('exit', () => { clearTimeout(timer); if (!port) rejectReady(new Error('with-pg exited before printing URL')) })
  })
  assert.ok(port > 0, `expected valid PG port, got ${port}`)
  child.kill('SIGTERM')
  const res = await exited
  assert.equal(res.code, 143)
  const stillListening = await new Promise<boolean>((resolvePort) => {
    const sock = connect(port, '127.0.0.1')
    sock.once('connect', () => { sock.destroy(); resolvePort(true) })
    sock.once('error', () => resolvePort(false))
  })
  assert.equal(stillListening, false, `embedded Postgres on port ${port} must be stopped after SIGTERM`)
})
