import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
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

test('0054_backfill_context_usage backfills DSH disjoint totals and Claude inclusive totals without double-counting', async () => {
  let url = process.env['AA_TEST_PG_URL']
  if (!url) { own ??= await startEmbedded(); url = own.url }
  const db = new Db(await createDatabase(url, 'm' + randomBytes(4).toString('hex')), log)
  try {
    await runMigrations(db)
    const now = Date.now()
    // Seed a DSH/Chief device and a Claude device
    await db.query(
      `INSERT INTO devices(id, name, platform, info, node_hello, node_rev, created_at) VALUES ($1,$2,$3,$4,$5,1,$6)`,
      ['dev_chief', 'Super', 'macos', '{}', JSON.stringify({ agents: [{ id: 'chief', kind: 'super' }, { id: 'bot_proj', kind: 'server-bot' }] }), now],
    )
    await db.query(
      `INSERT INTO devices(id, name, platform, info, node_hello, node_rev, created_at) VALUES ($1,$2,$3,$4,$5,1,$6)`,
      ['dev_cli', 'Mac', 'macos', '{}', JSON.stringify({ agents: [{ id: 'claude', kind: 'cli' }] }), now],
    )
    for (const [sid, aid, did] of [
      ['ses_chief', 'chief', 'dev_chief'],
      ['ses_bot', 'bot_proj', 'dev_chief'],
      ['ses_claude', 'claude', 'dev_cli'],
    ] as const) {
      await db.query(
        `INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, writes, privacy, kind, created_at, last_at)
         VALUES ($1,$2,$3,'t','idle','you',false,'normal','normal',$4,$4)`,
        [sid, aid, did, now],
      )
    }
    // Insert legacy usage rows (no usage.context) and one row that already has usage.context
    await db.query(
      `INSERT INTO session_events(session_id, seq, kind, agent_path, payload, source_stream, source_seq, source_index, source, received_at) VALUES
       ('ses_chief', 1, 'usage', '{}', $1::jsonb, 's1', 0, 0, '{"streamId":"s1","seq":0,"index":0}'::jsonb, $5),
       ('ses_chief', 2, 'usage', '{}', $2::jsonb, 's1', 1, 0, '{"streamId":"s1","seq":1,"index":0}'::jsonb, $5),
       ('ses_bot',   1, 'usage', '{}', $3::jsonb, 's2', 0, 0, '{"streamId":"s2","seq":0,"index":0}'::jsonb, $5),
       ('ses_claude',1, 'usage', '{}', $4::jsonb, 's3', 0, 0, '{"streamId":"s3","seq":0,"index":0}'::jsonb, $5)`,
      [
        JSON.stringify({ kind: 'usage', usage: { tokens: { input: 1200, output: 300, cacheRead: 18000, cacheWrite: 800 } } }),
        JSON.stringify({ kind: 'usage', usage: { context: { tokens: 99999, contextWindow: 128000, percent: 78.1 }, tokens: { input: 100, output: 50 } } }),
        JSON.stringify({ kind: 'usage', usage: { tokens: { input: 400, output: 100, cacheRead: 9600 } } }),
        JSON.stringify({ kind: 'usage', usage: { tokens: { input: 15000, output: 200, cacheRead: 12000, cacheWrite: 1000 } } }),
        now,
      ],
    )

    // Re-run 0054 SQL directly to simulate upgrading an existing database with legacy rows
    const sql = await readFile(join(MIGRATIONS_DIR, '0054_backfill_context_usage.sql'), 'utf8')
    await db.query(sql)
    await db.query(sql) // idempotent re-run

    const rows = (await db.query<{ session_id: string; seq: number; payload: { usage?: { context?: { tokens: number | null; contextWindow: number | null; percent: number | null } } } }>(
      `SELECT session_id, seq, payload FROM session_events ORDER BY session_id, seq`,
    )).rows
    const byKey = new Map(rows.map((r) => [`${r.session_id}:${r.seq}`, r.payload.usage?.context]))
    assert.deepEqual(byKey.get('ses_chief:1'), { tokens: 20000, contextWindow: null, percent: null })
    assert.deepEqual(byKey.get('ses_chief:2'), { tokens: 99999, contextWindow: 128000, percent: 78.1 })
    assert.deepEqual(byKey.get('ses_bot:1'), { tokens: 10000, contextWindow: null, percent: null })
    assert.deepEqual(byKey.get('ses_claude:1'), { tokens: 15000, contextWindow: null, percent: null })
  } finally { await db.close() }
})
