import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, type Env } from './helpers.ts'
import { OpenAiEmbeddingClient, vectorLiteral, type EmbeddingClient } from '../src/docs/embeddings.ts'
import { searchDocs } from '../src/docs/query.ts'
import { backfillDocs } from '../src/docs/backfill.ts'
import { loadStructure } from '../src/extract/structure.ts'
import type { DocQ } from '../src/docs/types.ts'

let env: Env
let clientToken: string
let deviceToken: string
let agentClientToken: string

before(async () => {
  env = await makeEnv({ AA_DOC_WRITES_PER_MIN: '500' })
  clientToken = (await env.pairDevice('search-cli', 'client', 'write')).token
  deviceToken = (await env.pairDevice('search-dev', 'device', 'write')).token
  const ac = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', scope: 'read', agent: true, agentId: 'ag_chief' })
  const ap = await env.auth.pair({
    protocolVersions: ['1.0'],
    pairingCode: ac.pairingCode,
    device: { id: 'chief-1', name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
    client: { kind: 'node', version: '0' },
  }, '127.0.0.1')
  agentClientToken = ap.deviceToken
})

after(async () => {
  await env.close()
  await stopShared()
})

test('GET /api/v1/docs/search routes properly before /api/v1/docs/* and enforces excludeSealed for agent/device tokens', async () => {
  const c1 = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [
        { path: 'knowledge/hybrid-guide', base_revision: 0, body: '---\ntype: note\ncreated: 2026-11-28\n---\n# Hybrid Search\n\nPgvector semantic search rocket fuel.\n' },
        { path: 'sealed/private-keys', base_revision: 0, body: '---\ntype: note\ncreated: 2026-11-28\nzone: sealed\n---\n# Private Keys\n\nRocket fuel launch code.\n' },
      ],
    },
  })
  assert.equal(c1.status, 200)
  await env.db.query(`UPDATE documents SET agent_access = 'none' WHERE path = 'sealed/private-keys'`)

  // Human client sees both docs in /api/v1/docs/search
  const humanSearch = await env.http('GET', '/api/v1/docs/search?q=rocket&mode=hybrid', { token: clientToken })
  assert.equal(humanSearch.status, 200)
  assert.equal(humanSearch.body.mode, 'fts')
  assert.equal(humanSearch.body.degradedReason, 'pgvector_disabled')
  assert.equal(humanSearch.body.hits.length, 2)

  // Device token cannot see sealed docs in search, list, get, or sync
  const agSearch = await env.http('GET', '/api/v1/docs/search?q=rocket', { token: deviceToken })
  assert.equal(agSearch.status, 200)
  assert.deepEqual(agSearch.body.hits.map((h: { path: string }) => h.path), ['knowledge/hybrid-guide'])

  const agList = await env.http('GET', '/api/v1/docs', { token: deviceToken })
  assert.equal(agList.status, 200)
  assert.ok(!agList.body.docs.some((d: { path: string }) => d.path === 'sealed/private-keys'))

  const agGet = await env.http('GET', '/api/v1/docs/sealed/private-keys', { token: deviceToken })
  assert.equal(agGet.status, 404)

  const agSync = await env.http('GET', '/api/v1/docs/sync', { token: deviceToken })
  assert.equal(agSync.status, 200)
  assert.ok(!agSync.body.docs.some((d: { path: string }) => d.path === 'sealed/private-keys'))

  // Non-sealed document with agent_access='none' must also be excluded from search, sync, and incremental /docs/changes
  const c2 = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [
        { path: 'knowledge/restricted-note', base_revision: 0, body: '---\ntype: note\ncreated: 2026-11-28\n---\n# Restricted Note\n\nRocket fuel restricted secret.\n' },
      ],
    },
  })
  assert.equal(c2.status, 200)
  const lockRes = await env.http('PATCH', '/api/v1/doc-access', {
    token: clientToken,
    body: { path: 'knowledge/restricted-note', access: 'none' },
  })
  assert.equal(lockRes.status, 200)

  const agChanges = await env.http('GET', '/api/v1/docs/changes?after=0&limit=100', { token: deviceToken })
  assert.equal(agChanges.status, 200)
  assert.ok(!agChanges.body.changes.some((c: { path: string }) => c.path === 'sealed/private-keys'))
  assert.ok(!agChanges.body.changes.some((c: { path: string }) => c.path === 'knowledge/restricted-note'))
  assert.ok(agChanges.body.changes.some((c: { path: string }) => c.path === 'knowledge/hybrid-guide'))

  const humanChanges = await env.http('GET', '/api/v1/docs/changes?after=0&limit=100', { token: clientToken })
  assert.equal(humanChanges.status, 200)
  assert.ok(humanChanges.body.changes.some((c: { path: string }) => c.path === 'knowledge/restricted-note'))

  // Agent-scoped client token is blocked by default-deny on /docs/*, and loadStructure excludes sealed docs
  const scSearch = await env.http('GET', '/api/v1/docs/search?q=rocket', { token: agentClientToken })
  assert.equal(scSearch.status, 403)
  const structure = await loadStructure(env.db)
  assert.ok(!structure.docs.some((d) => d.path === 'sealed/private-keys'))
})

test('OpenAiEmbeddingClient & vectorLiteral validate inputs and call /embeddings', async () => {
  assert.equal(vectorLiteral([0.1, -0.25, 1]), '[0.1,-0.25,1]')
  assert.throws(() => vectorLiteral([]))
  assert.throws(() => vectorLiteral([1, Number.NaN]))

  let capturedUrl = ''
  let capturedBody = ''
  const client = new OpenAiEmbeddingClient({
    baseUrl: 'https://embed.example.test/v1/',
    apiKey: 'sk-test',
    model: 'text-embedding-3-small',
    dims: 3,
    fetch: async (url, init) => {
      capturedUrl = String(url)
      capturedBody = String(init?.body ?? '')
      return new Response(JSON.stringify({
        data: [
          { index: 1, embedding: [0, 1, 0] },
          { index: 0, embedding: [1, 0, 0] },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(client.configured, true)
  const vecs = await client.embed(['first', 'second'])
  assert.equal(capturedUrl, 'https://embed.example.test/v1/embeddings')
  assert.deepEqual(JSON.parse(capturedBody), { model: 'text-embedding-3-small', input: ['first', 'second'], dimensions: 3 })
  assert.deepEqual(vecs, [[1, 0, 0], [0, 1, 0]])
})

test('searchDocs executes RRF (k=60) hybrid merge and falls back cleanly on embedding failure', async () => {
  const mockEmbedder: EmbeddingClient = {
    configured: true,
    model: 'mock-embed',
    async embed() { return [[0.5, 0.5, 0.5]] },
  }

  // Mock DocQ simulating pgvector-ready Postgres returning both vector & FTS lists
  const mockDb: DocQ = {
    async query(sql: string) {
      if (sql.includes('pg_extension') || sql.includes('information_schema.columns')) {
        return { rows: [{ '?column?': 1 }], rowCount: 1 } as never
      }
      if (sql.includes('embedding <=>')) {
        return {
          rows: [
            { path: 'knowledge/semantic-top', revision: 1, lang: 'en', body: 'Vector hit body', vscore: 0.95 },
            { path: 'knowledge/both', revision: 2, lang: 'en', body: 'Both hit body', vscore: 0.88 },
          ],
          rowCount: 2,
        } as never
      }
      if (sql.includes('plainto_tsquery')) {
        return {
          rows: [
            { path: 'knowledge/both', revision: 2, lang: 'en', rank: 0.9, snippet: '<b>Both</b> hit' },
            { path: 'knowledge/fts-top', revision: 1, lang: 'en', rank: 0.7, snippet: '<b>FTS</b> hit' },
          ],
          rowCount: 2,
        } as never
      }
      return { rows: [], rowCount: 0 } as never
    },
  }

  const hybrid = await searchDocs(mockDb, 'query', { pgvectorEnabled: true, embedder: mockEmbedder, limit: 5 })
  assert.equal(hybrid.mode, 'hybrid')
  assert.equal(hybrid.hits[0]!.path, 'knowledge/both', 'doc appearing in both FTS & vector ranks first via RRF')
  assert.deepEqual(hybrid.hits[0]!.matchedBy, ['fts', 'vector'])
  assert.ok(hybrid.hits[0]!.rank > hybrid.hits[1]!.rank)

  // Graceful fallback when pgvectorEnabled=true on embedded PG (no vector extension)
  const degraded = await searchDocs(env.db, 'rocket', { pgvectorEnabled: true, embedder: mockEmbedder })
  assert.equal(degraded.mode, 'fts')
  assert.equal(degraded.degradedReason, 'pgvector_unavailable')

  // Graceful fallback when embedder throws
  const failingEmbedder: EmbeddingClient = {
    configured: true,
    model: 'fail',
    async embed() { throw new Error('upstream 503') },
  }
  const failFallback = await searchDocs(mockDb, 'query', { pgvectorEnabled: true, embedder: failingEmbedder })
  assert.equal(failFallback.mode, 'fts')
  assert.equal(failFallback.degradedReason, 'embedding_failed')
})

test('backfillDocs paginates via keyset, respects dryRun, and updates fts_tokens idempotently', async () => {
  await env.db.query(`UPDATE documents SET fts_tokens = ''`)
  const dry = await backfillDocs(env.db, {
    tokenize: (t) => t.toLowerCase().split(/\W+/).filter(Boolean).join(' '),
    batchSize: 1,
    dryRun: true,
  })
  assert.ok(dry.scanned >= 2)
  assert.ok(dry.ftsUpdated >= 2)

  // Confirm dryRun left fts_tokens empty
  const beforeRow = (await env.db.query<{ fts_tokens: string }>(`SELECT fts_tokens FROM documents WHERE path = 'knowledge/hybrid-guide'`)).rows[0]!
  assert.equal(beforeRow.fts_tokens, '')

  const applied = await backfillDocs(env.db, {
    tokenize: (t) => t.toLowerCase().split(/\W+/).filter(Boolean).join(' '),
    batchSize: 1,
  })
  assert.equal(applied.ftsUpdated, dry.ftsUpdated)

  const afterRow = (await env.db.query<{ fts_tokens: string }>(`SELECT fts_tokens FROM documents WHERE path = 'knowledge/hybrid-guide'`)).rows[0]!
  assert.match(afterRow.fts_tokens, /pgvector/)

  // Second run is idempotent (0 updates)
  const second = await backfillDocs(env.db, {
    tokenize: (t) => t.toLowerCase().split(/\W+/).filter(Boolean).join(' '),
    batchSize: 1,
  })
  assert.equal(second.ftsUpdated, 0)

  // Embeddings backfill on non-pgvector DB reports pgvector_disabled cleanly
  const embDisabled = await backfillDocs(env.db, { embeddings: true, pgvector: false })
  assert.equal(embDisabled.degradedReason, 'pgvector_disabled')
  assert.equal(embDisabled.embeddingsUpdated, 0)
})
