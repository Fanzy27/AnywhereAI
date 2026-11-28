/**
 * CLI backfill runner for `documents.fts_tokens` and optional `documents.embedding`.
 * Usage: node scripts/backfill-docs.ts [--force-fts] [--embeddings] [--force-embeddings] [--batch-size=50] [--dry-run]
 */
import { join } from 'node:path'
import { loadConfig } from '../src/config.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { Db, runMigrations } from '../src/db/pool.ts'
import { startEmbedded } from '../src/db/embedded.ts'
import { loadJiebaTokenizer } from '../src/docs/tokenize.ts'
import { embeddingClientFromConfig } from '../src/docs/embeddings.ts'
import { backfillDocs } from '../src/docs/backfill.ts'

const args = process.argv.slice(2)
const hasFlag = (name: string) => args.includes(name)
const batchArg = args.find((a) => a.startsWith('--batch-size='))
const batchSize = batchArg ? Math.max(1, Math.min(200, Number(batchArg.slice('--batch-size='.length)) || 50)) : 50

const cfg = loadConfig()
const log = createRootLogger({ level: cfg.AA_LOG_LEVEL })

let stopEmbedded: (() => Promise<void>) | undefined
let db: Db | undefined

try {
  let dbUrl = cfg.AA_DB_URL
  if (!dbUrl) {
    const pg = await startEmbedded({ dir: join(cfg.AA_DATA_DIR, 'pg'), keep: true })
    dbUrl = pg.url
    stopEmbedded = pg.stop
  }
  db = new Db(dbUrl, log)
  await runMigrations(db, { pgvector: cfg.AA_PGVECTOR })
  const tokenize = loadJiebaTokenizer(log)
  const embedder = embeddingClientFromConfig(cfg)
  const result = await backfillDocs(db, {
    tokenize,
    embedder,
    pgvector: cfg.AA_PGVECTOR,
    forceFts: hasFlag('--force-fts'),
    embeddings: hasFlag('--embeddings'),
    forceEmbeddings: hasFlag('--force-embeddings'),
    batchSize,
    dryRun: hasFlag('--dry-run'),
    log,
  })
  process.stdout.write(JSON.stringify({ ok: true, dryRun: hasFlag('--dry-run'), ...result }) + '\n')
} finally {
  if (db) await db.close()
  if (stopEmbedded) await stopEmbedded()
}
