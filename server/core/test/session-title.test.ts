import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_SESSION_TITLE_MAX_WIDTH, displayWidthOf } from '@anywhereai/protocol'
import { autoTitleOf } from '../src/store/rows.ts'
import { makeEnv, TestDevice, type Env } from './helpers.ts'

let env: Env
let dev: TestDevice

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('title-core')
  dev = new TestDevice(env, p.token, 'title-core')
  await dev.connect()
})

after(async () => {
  dev.close()
  await env.close()
})

const meta = async (id: string): Promise<Record<string, any>> =>
  (await env.http('GET', `/api/v1/sessions/${id}`)).body.session

test('autoTitleOf distills long Chinese/English prompts, Pre-Turn Context, code, URLs, paths, and attachment fallbacks', () => {
  const preTurn = '[Anywhere Pre-Turn Context]\n[Doc: a.md]\nsecret\n[/Anywhere Pre-Turn Context]\n\n帮我修改 /Users/alice/repo/server/core/src/store/sessions.ts 里的标题生成逻辑，同时补齐单测。'
  assert.equal(autoTitleOf(preTurn), '帮我修改 sessions.ts 里的标题生成逻辑')

  const longEn = 'Investigate why newly created sessions show overly long default names in the sidebar and fix word-boundary truncation'
  const enTitle = autoTitleOf(longEn)
  assert.ok(displayWidthOf(enTitle) <= DEFAULT_SESSION_TITLE_MAX_WIDTH)
  assert.ok(!/\btruncat…$/.test(enTitle))

  assert.equal(autoTitleOf('', { attachments: [{ name: 'image.png', kind: 'image' }] }), '图片会话')
  assert.equal(autoTitleOf('   ', { fallback: '未命名会话' }), '未命名会话')
})

test('SessionStore.upsertSession distills noisy engine/auto titles while keeping user titles and historical rows untouched', async () => {
  // 1. Verbose engine title with Pre-Turn Context + long URL + Markdown gets distilled cleanly
  await dev.upsertSession('core-title-1', {
    title: '[Anywhere Pre-Turn Context]\nctx\n[/Anywhere Pre-Turn Context]\n## 请排查 https://github.com/org/repo/pull/12345/files#diff-abcdef 这个 PR 导致的内存泄漏问题，并给出修复方案。',
    titleSource: 'engine',
  })
  const m1 = await meta('core-title-1')
  assert.equal(m1.titleSource, 'engine')
  assert.ok(!m1.title.includes('Anywhere Pre-Turn Context'))
  assert.ok(!m1.title.includes('diff-abcdef'))
  assert.ok(displayWidthOf(m1.title) <= DEFAULT_SESSION_TITLE_MAX_WIDTH, `got: ${m1.title}`)

  // 2. Late `auto` title must NEVER downgrade an existing `engine` title
  await dev.upsertSession('core-title-1', {
    title: 'Late provisional title',
    titleSource: 'auto',
  })
  assert.equal((await meta('core-title-1')).title, m1.title)
  assert.equal((await meta('core-title-1')).titleSource, 'engine')

  // 3. Explicit user title on open or PATCH is stored 100% verbatim (never truncated) and blocks later engine/auto upserts
  const explicitUserTitle = '用户手动指定的超长完整会话标题（包含括号、路径 /Users/alice/a/b/c.ts 与自定义标点：保持原样不截断！）'
  await dev.upsertSession('core-title-2', { title: explicitUserTitle, titleSource: 'user' })
  const m2 = await meta('core-title-2')
  assert.equal(m2.title, explicitUserTitle)
  assert.equal(m2.titleSource, 'user')

  await dev.upsertSession('core-title-2', { title: 'Engine Attempt', titleSource: 'engine' })
  await dev.upsertSession('core-title-2', { title: 'Auto Attempt', titleSource: 'auto' })
  assert.equal((await meta('core-title-2')).title, explicitUserTitle)
  assert.equal((await meta('core-title-2')).titleSource, 'user')

  // 4. PATCH /api/v1/sessions/:id manual rename preserves exact text and locks titleSource='user'
  const patched = await env.http('PATCH', '/api/v1/sessions/core-title-1', {
    body: { title: '手动重命名：核心接口回归排查（保留全名）' },
  })
  assert.equal(patched.status, 200)
  assert.equal(patched.body.session.title, '手动重命名：核心接口回归排查（保留全名）')
  assert.equal(patched.body.session.titleSource, 'user')

  await dev.upsertSession('core-title-1', { title: 'Another Engine Name', titleSource: 'engine' })
  assert.equal((await meta('core-title-1')).title, '手动重命名：核心接口回归排查（保留全名）')

  // 5. Existing historical session title in DB is NEVER retroactively modified on read or unrelated updates
  await dev.upsertSession('core-title-hist', { title: '', titleSource: 'default' })
  const legacyLongTitle = '这是一条历史遗留的非常长的会话标题，在升级之前已经写入数据库，我们绝不能对历史标题做破坏性批量改写。'
  await env.db.query(`UPDATE sessions SET title=$2, title_source='engine' WHERE id=$1`, ['core-title-hist', legacyLongTitle])
  assert.equal((await meta('core-title-hist')).title, legacyLongTitle)
})
