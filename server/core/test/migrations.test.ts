import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { startEmbedded, createDatabase } from '../src/db/embedded.ts'
import { Db, runMigrations, MIGRATIONS_DIR } from '../src/db/pool.ts'
import { createRootLogger } from '../src/util/logger.ts'

const log = createRootLogger({ level: 'silent' })
let own: Awaited<ReturnType<typeof startEmbedded>> | undefined
after(async () => { await own?.stop() })

test('migrations apply from scratch, are idempotent, and create the expected schema', async () => {
  let url = process.env['AA_TEST_PG_URL']
  if (!url) { own = await startEmbedded(); url = own.url }
  const db = new Db(await createDatabase(url, 'm' + randomBytes(4).toString('hex')), log)
  try {
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql'))
    const first = await runMigrations(db)
    const cond = files.filter((f) => f.endsWith('_pgvector.sql')).sort()
    assert.ok(cond.length > 0, 'a conditional pgvector step exists')
    assert.deepEqual(first.applied, files.filter((f) => !cond.includes(f)).sort())
    assert.deepEqual(first.deferred, cond, 'flag off => conditional step deferred, not recorded')
    const second = await runMigrations(db)
    assert.deepEqual(second.applied, [])
    const emb = (await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name='session_digest_entry' AND column_name='embedding'`)).rowCount
    assert.equal(emb, 0, 'no embedding column and no vector extension with AA_PGVECTOR off')
    assert.equal((await db.query(`SELECT 1 FROM pg_extension WHERE extname='vector'`)).rowCount, 0)
    assert.equal((await db.query(`SELECT 1 FROM schema_migrations WHERE name LIKE '%pgvector%'`)).rowCount, 0)
    const t = (await db.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema='public'`)).rows.map((r) => r.table_name)
    for (const need of ['devices', 'device_tokens', 'pairing_codes', 'sessions', 'session_events', 'event_raw', 'session_digest_head', 'session_digest_entry', 'leases', 'audit_log', 'deliveries', 'idempotency_keys', 'admin_credentials', 'setup_tokens'])
      assert.ok(t.includes(need), 'missing table ' + need)
    // token tables hold hashes only: no column that could store a raw secret
    const cols = (await db.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name IN ('device_tokens','pairing_codes')`)).rows.map((r) => r.column_name)
    assert.ok(!cols.includes('token') && !cols.includes('code') && cols.includes('hash'))
    // unique constraints exist
    const u = (await db.query<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE tablename='session_events'`)).rows.map((r) => r.indexdef).join('\n')
    assert.match(u, /UNIQUE.*\(session_id, seq\)/)
    assert.match(u, /UNIQUE.*\(session_id, source_stream, source_seq, source_index\)/)
    // 0050_extraction_run_outcomes: allows 'passed' and 'rejected' while rejecting unknown outcomes
    await db.query(`INSERT INTO extraction_runs(id, window_id, stage, model, tokens_in, tokens_out, outcome, started_at, ended_at) VALUES ('exr_pass', NULL, 'screen', 'm', 1, 1, 'passed', 1, 2)`)
    await db.query(`INSERT INTO extraction_runs(id, window_id, stage, model, tokens_in, tokens_out, outcome, started_at, ended_at) VALUES ('exr_rej', NULL, 'extract', 'm', 1, 1, 'rejected', 1, 2)`)
    await assert.rejects(
      db.query(`INSERT INTO extraction_runs(id, window_id, stage, model, tokens_in, tokens_out, outcome, started_at, ended_at) VALUES ('exr_bad', NULL, 'screen', 'm', 1, 1, 'bogus', 1, 2)`),
      /extraction_runs_outcome_check|check constraint/i,
    )
  } finally { await db.close() }
})

test('a migration edited after being applied is rejected (checksum drift)', async () => {
  let url = process.env['AA_TEST_PG_URL']
  if (!url) { own ??= await startEmbedded(); url = own.url }
  const db = new Db(await createDatabase(url, 'm' + randomBytes(4).toString('hex')), log)
  try {
    await runMigrations(db)
    await db.query(`UPDATE schema_migrations SET checksum='deadbeef' WHERE name='0001_devices.sql'`)
    await assert.rejects(runMigrations(db), /modified after being applied/)
  } finally { await db.close() }
})

test('AA_PGVECTOR=1 on a server without the extension fails loudly with a hint (embedded PG has no pgvector); nothing is half-applied', async () => {
  let url = process.env['AA_TEST_PG_URL']
  if (!url) { own ??= await startEmbedded(); url = own.url }
  const db = new Db(await createDatabase(url, 'm' + randomBytes(4).toString('hex')), log)
  try {
    const have = (await db.query(`SELECT 1 FROM pg_available_extensions WHERE name='vector'`)).rowCount ?? 0
    if (have > 0) { await runMigrations(db, { pgvector: true }); return }   // a pgvector-enabled server: the flag-on path is exercised here
    await assert.rejects(runMigrations(db, { pgvector: true }), /pgvector/)
    assert.equal((await db.query(`SELECT 1 FROM schema_migrations WHERE name LIKE '%pgvector%'`)).rowCount, 0)
  } finally { await db.close() }
})
