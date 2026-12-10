/**
 * Wave 3 Docs tests:
 *  - C-R1: Non-blocking `docQualityWarningsOf` (`W_MISSING_SUMMARY`, `W_DOC_TOO_LONG`, `W_RAW_INTERNAL_REF`)
 *    wired in server `commit()` with short/blank human draft exemption.
 *  - #16: CJK / substring search prioritizes human main docs ahead of `bots/*`, `handoffs/*`, and
 *    `audience: agent` docs before `LIMIT`, and exposes `audience`, `docType`, and `displayTier`.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, type Env } from './helpers.ts'
import { commit, markGuideRead, searchDocs } from '../src/docs/index.ts'

let env: Env

before(async () => {
  env = await makeEnv()
})

after(async () => {
  await env.close()
})

test('Wave 3 (C-R1): commit() emits non-blocking W_MISSING_SUMMARY, W_DOC_TOO_LONG, W_RAW_INTERNAL_REF and skips W_MISSING_SUMMARY on blank/short human drafts', async () => {
  const deps = { db: env.db }
  const rootGuide = '---\ntype: guide\ncreated: 2026-12-10\n---\n# Root Guide\n'
  const seedGuide = await commit({
    session: 'system',
    lang: 'zh',
    source: 'human',
    writes: [{ path: 'AGENTS.md', body: rootGuide, base_revision: 0 }],
  }, deps)
  assert.equal(seedGuide.ok, true)
  await markGuideRead('agent-s1', 'agent-s1', 'AGENTS.md', env.db)

  // 1) Human blank / heading-only / short (<120 chars) draft WITHOUT summary -> skips W_MISSING_SUMMARY
  const shortHuman = await commit({
    session: 'ui',
    lang: 'zh',
    source: 'human',
    writes: [{
      path: 'notes/fresh-draft',
      base_revision: 0,
      body: '---\ntype: note\ncreated: 2026-12-10\n---\n# 新草稿\n先写两句想法。\n',
    }],
  }, deps)
  assert.equal(shortHuman.ok, true)
  const shortWarnCodes = (shortHuman.warnings ?? []).flatMap((pw) => pw.warnings.map((w) => w.code))
  assert.ok(!shortWarnCodes.includes('W_MISSING_SUMMARY'), 'short human draft should skip W_MISSING_SUMMARY')

  // 2) Agent write of the SAME short doc WITHOUT summary -> DOES emit non-blocking W_MISSING_SUMMARY (still ok: true!)
  const shortAgent = await commit({
    session: 'agent-s1',
    lang: 'zh',
    source: 'agent',
    writes: [{
      path: 'notes/agent-short-draft',
      base_revision: 0,
      body: '---\ntype: note\ncreated: 2026-12-10\n---\n# Agent 草稿\n这是一份简短笔记。\n',
    }],
  }, deps)
  assert.equal(shortAgent.ok, true, 'quality warnings must NEVER block commit')
  const agentCodes = (shortAgent.warnings ?? []).flatMap((pw) => pw.warnings.map((w) => w.code))
  assert.ok(agentCodes.includes('W_MISSING_SUMMARY'), 'agent write missing summary must emit W_MISSING_SUMMARY')

  // 3) Substantive human doc (>=120 chars), too long (>3000 chars without headings/details), and raw local path / internal ID ->
  //    ALL 3 non-blocking warnings emitted, commit STILL succeeds!
  const longProse = '这是一段持续输出且没有二级标题也没有折叠块的详细说明正文内容。'.repeat(120)
  const noisyDoc = [
    '---',
    'type: note',
    'created: 2026-12-10',
    '---',
    '# 超长文档',
    longProse,
    '参考路径 /Users/alice/work/secret-repo/main.ts 与会话 ses_abc12345。',
  ].join('\n')
  const fullWarnRes = await commit({
    session: 'ui',
    lang: 'zh',
    source: 'human',
    writes: [{ path: 'notes/noisy-human-doc', base_revision: 0, body: noisyDoc }],
  }, deps)
  assert.equal(fullWarnRes.ok, true, 'W_* quality warnings must never reject writes')
  const allCodes = (fullWarnRes.warnings ?? []).flatMap((pw) => pw.warnings.map((w) => w.code))
  assert.ok(allCodes.includes('W_MISSING_SUMMARY'), 'substantive human doc missing summary should warn')
  assert.ok(allCodes.includes('W_DOC_TOO_LONG'), 'overlong human doc without headings/details should warn')
  assert.ok(allCodes.includes('W_RAW_INTERNAL_REF'), 'bare local path & ses_* ID should warn')

  // 4) HTML, guide, and _module.md writes do NOT receive doc quality warnings
  const exemptRes = await commit({
    session: 'ui',
    lang: 'zh',
    source: 'human',
    writes: [
      { path: 'notes/visual.html', base_revision: 0, body: '<!doctype html><html><body>/Users/alice/foo ses_123456</body></html>' },
      { path: 'notes/_module.md', base_revision: 0, body: '---\ntype: module\ncreated: 2026-12-10\n---\n# Module\n' },
    ],
  }, deps)
  assert.equal(exemptRes.ok, true)
  assert.equal((exemptRes.warnings ?? []).length, 0)
})

test('Wave 3 (#16): CJK substring search ranks human main docs before bots/*, handoffs/*, and audience:agent docs prior to LIMIT and returns audience/docType/displayTier', async () => {
  const deps = { db: env.db }
  const needle = '核心路由算法验证词'
  const writes: Array<{ path: string; body: string; base_revision: number }> = []

  // Seed 25 alphabetically-early agent/system docs (`bots/*`, `handoffs/*`, and explicit `audience: agent`)
  for (let i = 0; i < 12; i++) {
    const idx = String(i).padStart(2, '0')
    writes.push({
      path: `bots/b${idx}/memory`,
      base_revision: 0,
      body: `---\ntype: bot-memory\ncreated: 2026-12-10\n---\n# Bot ${idx}\n## 专属长期要求\n记录 ${needle}\n## 常用工作偏好与经验\n- 稳健\n`,
    })
    writes.push({
      path: `handoffs/h${idx}`,
      base_revision: 0,
      body: `---\ntype: note\ncreated: 2026-12-10\naudience: agent\n---\n# Handoff ${idx}\n交接 ${needle}\n`,
    })
  }
  writes.push({
    path: 'a-agent-note',
    base_revision: 0,
    body: `---\ntype: note\ncreated: 2026-12-10\naudience: agent\n---\n# Agent Only\n内部 ${needle}\n`,
  })
  // Seed human project log (secondary tier) and alphabetically-late human main docs (`projects/*`, `notes/*`)
  writes.push({
    path: 'projects/zeta/log',
    base_revision: 0,
    body: `---\ntype: project-log\ncreated: 2026-12-10\nsummary: 日志\n---\n# 日志\n## 日志\n${needle}\n`,
  })
  writes.push({
    path: 'projects/zeta/index',
    base_revision: 0,
    body: `---\ntype: project\ncreated: 2026-12-10\nsummary: 主项目\n---\n# 主项目\n## 目标\n${needle}\n## 下一步\n待确认\n## 待办\n- [ ] 验收\n## 近期日志\n- 推进中\n`,
  })
  writes.push({
    path: 'notes/zeta-design',
    base_revision: 0,
    body: `---\ntype: note\ncreated: 2026-12-10\nsummary: 架构笔记\n---\n# 架构笔记\n${needle}\n`,
  })

  const res = await commit({
    session: 'ui',
    lang: 'zh',
    source: 'human',
    writes,
  }, deps)
  assert.equal(res.ok, true)

  // With limit=5, human main docs MUST NOT be crowded out by the 24 alphabetically-earlier bots/* & handoffs/* docs!
  const search = await searchDocs(env.db, needle, { limit: 5 })
  assert.equal(search.mode, 'substring')
  assert.equal(search.hits.length, 5)

  // First two hits must be the two human main docs (`notes/zeta-design`, `projects/zeta/index`)
  assert.deepEqual(search.hits.slice(0, 2).map((h) => h.path), ['notes/zeta-design', 'projects/zeta/index'])
  assert.equal(search.hits[0]!.audience, 'human')
  assert.equal(search.hits[0]!.docType, 'note')
  assert.equal(search.hits[0]!.displayTier, 'main')
  assert.equal(search.hits[1]!.audience, 'human')
  assert.equal(search.hits[1]!.docType, 'project')
  assert.equal(search.hits[1]!.displayTier, 'main')

  // Next hit is the collapsible human project-log
  assert.equal(search.hits[2]!.path, 'projects/zeta/log')
  assert.equal(search.hits[2]!.displayTier, 'project_log')

  // Remaining slots fall through to agent_system hits, explicitly tagged `audience: 'agent'`
  for (const h of search.hits.slice(3)) {
    assert.equal(h.audience, 'agent')
    assert.equal(h.displayTier, 'agent_system')
  }
})
