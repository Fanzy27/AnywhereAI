/**
 * Keyset-paginated, idempotent backfill utility for `documents.fts_tokens` (via nodejieba/tokenizer)
 * and optional `documents.embedding` (via pgvector + EmbeddingClient). Own work.
 */
import { isHtmlDocPath, stripHtmlToText } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { detectPgvectorReady, formatDocEmbeddingInput, vectorLiteral, type EmbeddingClient } from './embeddings.ts'
import type { DegradedReason } from './query.ts'

export interface BackfillOpts {
  tokenize?: ((text: string) => string) | undefined
  embedder?: EmbeddingClient | undefined
  pgvector?: boolean
  forceFts?: boolean
  embeddings?: boolean
  forceEmbeddings?: boolean
  batchSize?: number
  dryRun?: boolean
  log?: Log
}

export interface BackfillResult {
  scanned: number
  ftsUpdated: number
  embeddingsUpdated: number
  embeddingsSkipped: number
  degradedReason?: DegradedReason
}

interface BackfillRow {
  path: string
  body: string
  body_hash: string
  fts_tokens: string
  agent_access: string
  embedding_model?: string | null
  embedding_hash?: string | null
}

export async function backfillDocs(db: Db, opts: BackfillOpts = {}): Promise<BackfillResult> {
  const batchSize = Math.min(Math.max(opts.batchSize ?? 50, 1), 200)
  let scanned = 0
  let ftsUpdated = 0
  let embeddingsUpdated = 0
  let embeddingsSkipped = 0
  let degradedReason: DegradedReason | undefined

  let embeddingsReady = false
  if (opts.embeddings) {
    if (!opts.pgvector) {
      degradedReason = 'pgvector_disabled'
    } else {
      const probe = await detectPgvectorReady(db)
      if (!probe.ready) {
        degradedReason = 'pgvector_unavailable'
      } else if (!opts.embedder?.configured) {
        degradedReason = 'embedding_unconfigured'
      } else {
        embeddingsReady = true
      }
    }
  }

  const cols = embeddingsReady
    ? 'path, body, body_hash, fts_tokens, agent_access, embedding_model, embedding_hash'
    : 'path, body, body_hash, fts_tokens, agent_access'

  let after = ''
  let first = true
  while (true) {
    const r = first
      ? await db.query<BackfillRow>(`SELECT ${cols} FROM documents ORDER BY path COLLATE "C" LIMIT $1`, [batchSize])
      : await db.query<BackfillRow>(`SELECT ${cols} FROM documents WHERE path > $1 COLLATE "C" ORDER BY path COLLATE "C" LIMIT $2`, [after, batchSize])
    first = false
    if (r.rows.length === 0) break

    scanned += r.rows.length
    after = r.rows[r.rows.length - 1]!.path

    // 1. FTS tokens backfill (strips HTML tags/CSS/JS for .html/.htm documents to match commit.ts)
    for (const row of r.rows) {
      const isHtml = isHtmlDocPath(row.path)
      if (!opts.tokenize && !isHtml) continue
      if (!opts.forceFts && row.fts_tokens !== '') continue
      const ftsText = isHtml ? stripHtmlToText(row.body) : row.body
      const tokens = opts.tokenize ? opts.tokenize(ftsText) : ftsText.slice(0, 65_536)
      if (tokens === row.fts_tokens) continue
      ftsUpdated++
      if (!opts.dryRun) {
        await db.query(
          `UPDATE documents SET fts_tokens = $2 WHERE path = $1 AND fts_tokens IS DISTINCT FROM $2`,
          [row.path, tokens],
        )
      }
    }

    // 2. Embeddings backfill (never embeds sealed / agent_access='none' documents)
    if (opts.embeddings) {
      if (!embeddingsReady || !opts.embedder) {
        embeddingsSkipped += r.rows.length
      } else {
        const toEmbed: BackfillRow[] = []
        for (const row of r.rows) {
          if (row.agent_access === 'none' || /^sealed(\/|$)/i.test(row.path)) {
            embeddingsSkipped++
            continue
          }
          if (!opts.forceEmbeddings && row.embedding_hash === row.body_hash && row.embedding_model === opts.embedder.model) {
            embeddingsSkipped++
            continue
          }
          toEmbed.push(row)
        }
        if (toEmbed.length > 0) {
          if (opts.dryRun) {
            embeddingsUpdated += toEmbed.length
          } else {
            try {
              const inputs = toEmbed.map((row) => formatDocEmbeddingInput(row.path, row.body))
              const vecs = await opts.embedder.embed(inputs)
              for (let i = 0; i < toEmbed.length; i++) {
                const row = toEmbed[i]!
                const vec = vecs[i]
                if (!vec) {
                  embeddingsSkipped++
                  continue
                }
                const lit = vectorLiteral(vec)
                const upd = await db.query(
                  `UPDATE documents SET embedding = $2::vector, embedding_model = $3, embedding_hash = $4 WHERE path = $1 AND body_hash = $5`,
                  [row.path, lit, opts.embedder.model, row.body_hash, row.body_hash],
                )
                if ((upd.rowCount ?? 0) > 0) embeddingsUpdated++
                else embeddingsSkipped++
              }
            } catch (err) {
              opts.log?.warn({ err: (err as Error).message, batch: toEmbed.length }, 'backfill embeddings batch failed')
              degradedReason = 'embedding_failed'
              embeddingsSkipped += toEmbed.length
            }
          }
        }
      }
    }

    if (r.rows.length < batchSize) break
  }

  return {
    scanned,
    ftsUpdated,
    embeddingsUpdated,
    embeddingsSkipped,
    ...(degradedReason ? { degradedReason } : {}),
  }
}
