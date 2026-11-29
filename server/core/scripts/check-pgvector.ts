/**
 * Standalone readiness probe for Postgres `pgvector` + migration `0043` + cosine `<=>` query + tokenizer status.
 * Usage: AA_DATA_DIR=/tmp/... [AA_DB_URL=postgres://...] node scripts/check-pgvector.ts
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { Db, runMigrations } from '../src/db/pool.ts'
import { startEmbedded } from '../src/db/embedded.ts'
import { detectPgvectorReady, embeddingClientFromConfig } from '../src/docs/embeddings.ts'
import { getTokenizerStatus, loadJiebaTokenizer } from '../src/docs/tokenize.ts'

let tempDir: string | undefined
let db: Db | undefined
let stopEmbedded: (() => Promise<void>) | undefined

try {
  const env = { ...process.env }
  if (!env.AA_DATA_DIR) {
    tempDir = mkdtempSync(join(tmpdir(), 'aa-pgvec-probe-'))
    env.AA_DATA_DIR = tempDir
  }
  const cfg = loadConfig(env)
  const log = createRootLogger({ level: 'silent' })
  let dbUrl = cfg.AA_DB_URL
  if (!dbUrl) {
    const pg = await startEmbedded({ dir: join(cfg.AA_DATA_DIR, 'pg'), keep: false })
    dbUrl = pg.url
    stopEmbedded = pg.stop
  }
  db = new Db(dbUrl, log)

  // Always apply base migrations first without pgvector so we can probe pg_extension cleanly.
  await runMigrations(db, { pgvector: false })

  const extAvail = await db.query<{ name: string }>(
    `SELECT name FROM pg_available_extensions WHERE name = 'vector' LIMIT 1`,
  )
  const extInstalled = await db.query<{ extname: string }>(
    `SELECT extname FROM pg_extension WHERE extname = 'vector' LIMIT 1`,
  )

  let pgvectorMigrationApplied = false
  let migrationError: string | undefined
  if ((extAvail.rowCount ?? 0) > 0 || (extInstalled.rowCount ?? 0) > 0) {
    try {
      await runMigrations(db, { pgvector: true })
      pgvectorMigrationApplied = true
    } catch (err) {
      migrationError = (err as Error).message
    }
  }

  const ready = await detectPgvectorReady(db)
  let cosineDistanceOk = false
  let cosineSample: number | null = null
  if (ready.ready) {
    try {
      const r = await db.query<{ dist: number }>(
        `SELECT ('[1,0,0]'::vector <=> '[0.5,0.5,0]'::vector)::float8 AS dist`,
      )
      cosineSample = r.rows[0]?.dist ?? null
      cosineDistanceOk = typeof cosineSample === 'number' && Number.isFinite(cosineSample)
    } catch {
      cosineDistanceOk = false
    }
  }

  const totalRow = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM documents`)
  let docsEmbedded = 0
  if (ready.ready) {
    const embRow = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM documents WHERE embedding IS NOT NULL`)
    docsEmbedded = embRow.rows[0]?.n ?? 0
  }

  const tok = loadJiebaTokenizer(log)
  const embedder = embeddingClientFromConfig(cfg)
  const ok = ready.ready && cosineDistanceOk

  const report = {
    ok,
    pgvectorAvailableInPg: (extAvail.rowCount ?? 0) > 0,
    pgvectorExtensionActive: (extInstalled.rowCount ?? 0) > 0 || ready.ready,
    pgvectorMigrationApplied,
    pgvectorReady: ready.ready,
    ...(ready.reason ? { reason: ready.reason } : {}),
    ...(migrationError ? { migrationError } : {}),
    cosineDistanceOk,
    ...(cosineSample !== null ? { cosineSample } : {}),
    embedderConfigured: embedder.configured,
    embedderModel: embedder.configured ? embedder.model : null,
    tokenizer: getTokenizerStatus(tok).engine,
    docsTotal: totalRow.rows[0]?.n ?? 0,
    docsEmbedded,
  }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exitCode = ok ? 0 : 1
} catch (err) {
  process.stdout.write(JSON.stringify({ ok: false, error: (err as Error).message }, null, 2) + '\n')
  process.exitCode = 1
} finally {
  if (db) await db.close().catch(() => {})
  if (stopEmbedded) await stopEmbedded().catch(() => {})
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
}
