/**
 * UX Batch 2 backend search tests:
 * - `findFirstMatchLine` (frontmatter skipping, exact phrase, multi-token, CJK, CRLF)
 * - `/api/v1/search/global` & `/api/v1/docs/search` returning 1-based `line` for Markdown doc hits
 * - `types` scope filtering (`doc`, `todo`, `session`)
 * - Strict `sealed/` isolation (never leaking `line` or `snippet`)
 * - Partial bucket failure resilience (`partialErrors` returns surviving buckets)
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, deviceInfo, stopShared, type Env } from './helpers.ts'
import { commit } from '../src/docs/commit.ts'
import { findFirstMatchLine } from '../src/docs/query.ts'
import { runGlobalSearch } from '../src/search/global.ts'

let env: Env
let temp: string
let clientReadToken: string

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'aa-batch2-search-'))
  env = await makeEnv({ AA_DATA_DIR: join(temp, 'data'), AA_EXTRACT_SCREEN: 'false' })
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', scope: 'read' })
  const paired = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: deviceInfo('batch2-search-client'),
      client: { kind: 'web', version: '1.0' },
    },
    '127.0.0.1',
  )
  clientReadToken = paired.deviceToken

  const r1 = await commit(
    {
      session: 'ui',
      source: 'human',
      lang: 'zh',
      description: 'seed batch2 search docs',
      writes: [
        {
          path: 'knowledge/ablation-plan',
          base_revision: 0,
          body: [
            '---',
            'type: note',
            'created: 2026-12-08',
            '---',
            '# Ablation Study',
            '',
            'Baseline metrics go here.',
            'Run the quantized ablation sweep on Friday.',
            '- [ ] Export ablation latency chart @due(2026-12-10)',
            '中文定位测试：深度检索命中行号验证。',
          ].join('\n'),
        },
        {
          path: 'sealed/private-ablation',
          base_revision: 0,
          body: [
            '---',
            'type: note',
            'created: 2026-12-08',
            'zone: sealed',
            '---',
            '# Private Notes',
            'Secret ablation credential line.',
          ].join('\n'),
        },
      ],
    },
    { db: env.db, log: env.hub.log },
  )
  assert.equal(r1.ok, true, 'seed commit must succeed')
})

after(async () => {
  if (env) await env.close()
  await stopShared()
  if (temp) await rm(temp, { recursive: true, force: true })
})

test('findFirstMatchLine: skips YAML frontmatter, matches exact phrase, multi-token, CJK, and CRLF', () => {
  const md = [
    '---',
    'type: note',
    'title: needle-in-frontmatter',
    '---',
    '# Heading',
    'Intro paragraph',
    'The real needle-in-frontmatter appears on line 7.',
    'Multi token zebra and quartz here.',
    '中文关键词定位验证行。',
  ].join('\r\n')

  assert.equal(findFirstMatchLine(md, 'needle-in-frontmatter'), 7)
  assert.equal(findFirstMatchLine(md, 'zebra quartz'), 8)
  assert.equal(findFirstMatchLine(md, '关键词定位'), 9)
  assert.equal(findFirstMatchLine(md, 'nonexistent_xyz'), undefined)
  assert.equal(findFirstMatchLine('', 'test'), undefined)
})

test('Global Search & Docs Search: return 1-based line numbers, honor types filter, and keep sealed docs isolated', async () => {
  // 1. /api/v1/docs/search returns accurate line number for FTS hit
  const docSearch = await env.http('GET', '/api/v1/docs/search', {
    query: { q: 'quantized ablation sweep' },
    token: clientReadToken,
  })
  assert.equal(docSearch.status, 200)
  const ftsHit = (docSearch.body.hits as { path: string; line?: number }[]).find((h) => h.path === 'knowledge/ablation-plan')
  assert.ok(ftsHit, 'expected knowledge/ablation-plan hit')
  assert.equal(ftsHit.line, 8, 'expected 1-based line 8 for "quantized ablation sweep"')

  // 2. /api/v1/search/global returns line for both doc and todo hits, and honors `types=doc` vs `types=todo`
  const gAll = await env.http('GET', '/api/v1/search/global', {
    query: { q: 'ablation', includeSealed: 'true' },
    token: clientReadToken,
  })
  assert.equal(gAll.status, 200)
  const gDoc = (gAll.body.docs as { path: string; line?: number; snippet: string; sealed?: boolean }[]).find(
    (d) => d.path === 'knowledge/ablation-plan',
  )
  assert.ok(gDoc, 'expected open doc hit')
  assert.equal(gDoc.line, 5, 'first non-frontmatter line containing "ablation" is line 5 (# Ablation Study)')

  const gSealed = (gAll.body.docs as { path: string; line?: number; snippet: string; sealed?: boolean }[]).find(
    (d) => d.path === 'sealed/private-ablation',
  )
  if (gSealed) {
    assert.equal(gSealed.sealed, true)
    assert.equal(gSealed.snippet, '', 'sealed doc must never leak snippet')
    assert.equal(gSealed.line, undefined, 'sealed doc must never leak line number')
  }

  const gTodo = (gAll.body.todos as { docPath: string; line: number; text: string }[]).find(
    (td) => td.docPath === 'knowledge/ablation-plan',
  )
  assert.ok(gTodo, 'expected todo hit')
  assert.equal(gTodo.line, 9)

  // 3. `types=todo` skips docs/sessions/etc.
  const gTodoOnly = await env.http('GET', '/api/v1/search/global', {
    query: { q: 'ablation', types: 'todo' },
    token: clientReadToken,
  })
  assert.equal(gTodoOnly.status, 200)
  assert.equal((gTodoOnly.body.docs as unknown[]).length, 0)
  assert.ok((gTodoOnly.body.todos as unknown[]).length >= 1)

  // 4. CJK substring match returns exact 1-based line number
  const gCjk = await env.http('GET', '/api/v1/search/global', {
    query: { q: '深度检索命中', types: 'doc' },
    token: clientReadToken,
  })
  assert.equal(gCjk.status, 200)
  const cjkHit = (gCjk.body.docs as { path: string; line?: number }[]).find((d) => d.path === 'knowledge/ablation-plan')
  assert.ok(cjkHit, 'expected CJK doc hit')
  assert.equal(cjkHit.line, 10)
})

test('runGlobalSearch: partial bucket failure returns surviving buckets with partialErrors instead of failing all results', async () => {
  const realQuery = env.hub.db.query.bind(env.hub.db)
  const flakyDb = {
    query: async (sql: string, args?: unknown[]) => {
      if (sql.includes('FROM projects')) {
        throw new Error('simulated projects table failure')
      }
      return realQuery(sql, args)
    },
  }
  const fakeHub = Object.create(env.hub, { db: { value: flakyDb } })
  const res = await runGlobalSearch(
    { hub: fakeHub, cfg: env.cfg },
    { q: 'ablation', types: 'doc,project', limitPerType: 8, includeArchived: 'true', includeSealed: 'false' },
  )
  assert.ok(res.docs.some((d) => d.path === 'knowledge/ablation-plan'), 'doc bucket must survive project bucket error')
  assert.deepEqual(res.projects, [])
  assert.deepEqual(res.partialErrors, ['project'])
})
