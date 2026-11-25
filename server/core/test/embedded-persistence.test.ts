/** Real PG restart regression: a persistent deployment retains rows, password and WAL durability. Own work. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
