import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, type Env } from './helpers.ts'
import { createCjkBigramTokenizer, getTokenizerStatus, loadJiebaTokenizer } from '../src/docs/tokenize.ts'
import { searchDocs } from '../src/docs/query.ts'
import { createRootLogger } from '../src/util/logger.ts'

let env: Env
let clientToken: string

before(async () => {
  env = await makeEnv({ AA_DOC_WRITES_PER_MIN: '500' }, { tokenizer: false })
  clientToken = (await env.pairDevice('tok-cli', 'client', 'write')).token
})

after(async () => {
  await env.close()
  await stopShared()
})

test('loadJiebaTokenizer degrades cleanly to undefined on missing module, ABI failure, or broken dict', () => {
  const logs: string[] = []
  const log = createRootLogger({ level: 'warn', destination: { write: (s: string) => { logs.push(s); return true } } as unknown as NodeJS.WritableStream })

  const missing = loadJiebaTokenizer(log, {
    requireFn: () => { throw new Error("Cannot find module 'nodejieba'") },
  })
  assert.equal(missing, undefined)
  assert.deepEqual(getTokenizerStatus(missing), { engine: 'none' })

  const abiMismatch = loadJiebaTokenizer(log, {
    requireFn: () => {
      const err = new Error('The module was compiled against a different Node.js version (ERR_DLOPEN_FAILED)')
      ;(err as NodeJS.ErrnoException).code = 'ERR_DLOPEN_FAILED'
      throw err
    },
  })
  assert.equal(abiMismatch, undefined)

  const brokenWarmup = loadJiebaTokenizer(log, {
    requireFn: () => ({ cutForSearch: () => { throw new Error('dict missing') } }),
  })
  assert.equal(brokenWarmup, undefined)

  const working = loadJiebaTokenizer(log, {
    requireFn: () => ({ cutForSearch: (s: string) => s.split(/\s+/).filter(Boolean) }),
  })
  assert.equal(typeof working, 'function')
  assert.deepEqual(getTokenizerStatus(working), { engine: 'nodejieba' })

  const custom = createCjkBigramTokenizer()
  assert.deepEqual(getTokenizerStatus(custom), { engine: 'custom' })
  assert.ok(custom('交叉实验进展').includes('交叉'))
  assert.ok(logs.some((l) => l.includes('nodejieba unavailable')))
})

test('multi-term CJK search without nodejieba matches via AND substring fallback and GET /api/v1/docs/search/status reports diagnostics', async () => {
  const c = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'zh',
      writes: [
        {
          path: 'knowledge/paper-progress',
          base_revision: 0,
          body: '---\ntype: note\ncreated: 2026-11-29\n---\n# 实验记录\n\n本周正在整理论文的核心章节，同时核对了实验的进度与消融数据。\n',
        },
        {
          path: 'knowledge/other-note',
          base_revision: 0,
          body: '---\ntype: note\ncreated: 2026-11-29\n---\n# 其他记录\n\n这里只提到了论文，没有提到时间安排。\n',
        },
      ],
    },
  })
  assert.equal(c.status, 200)
  assert.equal(c.body.ok, true)

  // Separated multi-term Chinese query ("论文 进度") with tokenizer=false
  const res = await searchDocs(env.db, '论文 进度')
  assert.equal(res.mode, 'substring')
  assert.deepEqual(res.hits.map((h) => h.path), ['knowledge/paper-progress'])

  // HTTP search route also returns the hit
  const httpSearch = await env.http('GET', '/api/v1/docs/search?q=' + encodeURIComponent('论文 进度'), { token: clientToken })
  assert.equal(httpSearch.status, 200)
  assert.equal(httpSearch.body.mode, 'substring')
  assert.deepEqual(httpSearch.body.hits.map((h: { path: string }) => h.path), ['knowledge/paper-progress'])

  // Readiness diagnostic endpoint (registered before /api/v1/docs/*)
  const statusRes = await env.http('GET', '/api/v1/docs/search/status', { token: clientToken })
  assert.equal(statusRes.status, 200, JSON.stringify(statusRes.body))
  assert.equal(statusRes.body.pgvectorEnabled, false)
  assert.equal(statusRes.body.pgvectorReady, false)
  assert.equal(statusRes.body.pgvectorReason, 'pgvector_disabled')
  assert.equal(statusRes.body.tokenizer, 'none')
  assert.equal(statusRes.body.docsTotal, 2)
  assert.equal(statusRes.body.docsEmbedded, 0)
})
