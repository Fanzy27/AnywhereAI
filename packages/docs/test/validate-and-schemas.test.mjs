import test from 'node:test'
import assert from 'node:assert/strict'
import { validate, FIXED_SECTIONS, KNOWN_TYPES } from '../src/validate.ts'
import {
  renderMemorySeedDoc,
  mergeMemoryAtlas,
  extractCuratedMemoryText,
  VAULT_ATLAS_START,
  VAULT_ATLAS_END,
} from '../src/docSchemas.ts'

test('KNOWN_TYPES includes review-week, review-month, and memory', () => {
  for (const t of ['review-week', 'review-month', 'memory']) {
    assert.ok(KNOWN_TYPES.includes(t), `missing ${t}`)
  }
  assert.deepEqual(validate('---\ntype: review-week\ncreated: 2026-11-29\n---\n# 2026-W48\n\n## 本周推进\n- Done\n'), [])
  assert.deepEqual(validate('---\ntype: review-month\ncreated: 2026-11-30\n---\n# 2026-11\n\n## 本月里程碑\n- Ship\n'), [])
  assert.deepEqual(validate(renderMemorySeedDoc('zh', '2026-11-27')), [])
  assert.deepEqual(validate(renderMemorySeedDoc('en', '2026-11-27')), [])
})

test('validate() emits actionable expected and fix on every structural error', () => {
  const cases = [
    { name: 'missing frontmatter', body: '# Hello\n', code: 'E_FM_MISSING', match: /frontmatter|---/i },
    { name: 'unclosed frontmatter', body: '---\ntype: note\n# Hello\n', code: 'E_FM_UNCLOSED', match: /closing `---`/i },
    { name: 'missing required fm key', body: '---\ntype: note\n---\n# Hi\n', code: 'E_FM_REQUIRED', match: /created/i },
    { name: 'unknown type', body: '---\ntype: bogus\ncreated: 2026-11-27\n---\n# Hi\n', code: 'E_FM_TYPE', match: /valid document type/i },
    { name: 'bad date', body: '---\ntype: note\ncreated: 2026-02-30\n---\n# Hi\n', code: 'E_DATE_FORMAT', match: /YYYY-MM-DD/i },
    { name: 'bad task', body: '---\ntype: note\ncreated: 2026-11-27\n---\n* [X] bad\n', code: 'E_TASK_FORMAT', match: /- \[ \]/i },
    { name: 'unclosed fence', body: '---\ntype: note\ncreated: 2026-11-27\n---\n```ts\nconst x = 1\n', code: 'E_FENCE_UNCLOSED', match: /close the code fence/i },
    { name: 'bad query verb', body: '---\ntype: note\ncreated: 2026-11-27\n---\n```query\nnotes all\n```\n', code: 'E_QUERY_VERB', match: /tasks/i },
    { name: 'bad provenance mark', body: '---\ntype: note\ncreated: 2026-11-27\n---\nhello <!-- agent:bad -->\n', code: 'E_MARK_FORMAT', match: /agent:/i },
    {
      name: 'missing project section',
      body: '---\ntype: project\ncreated: 2026-11-27\n---\n# RL\n\n## 目标\nx\n\n## 下一步\ny\n\n## 待办\n- [ ] z\n',
      code: 'E_SECTION_MISSING',
      match: /近期日志/,
    },
  ]
  for (const c of cases) {
    const issues = validate(c.body)
    const found = issues.find((i) => i.code === c.code)
    assert.ok(found, `${c.name}: expected ${c.code}, got ${JSON.stringify(issues)}`)
    assert.ok(found.expected && found.expected.length > 5, `${c.name}: expected must be populated`)
    assert.ok(found.fix && c.match.test(found.fix + ' ' + found.expected), `${c.name}: fix/expected should match ${c.match}, got ${found.expected} / ${found.fix}`)
  }
})

test('FIXED_SECTIONS accepts natural synonyms while preserving canonical zh/en at indices 0 and 1', () => {
  for (const [type, sections] of Object.entries(FIXED_SECTIONS)) {
    for (const variants of sections) {
      assert.ok(variants.length >= 2, `${type} must provide at least canonical [zh, en]`)
    }
  }
  const body = '---\ntype: project\ncreated: 2026-11-27\n---\n# 数据高效 RL\n\n## 背景与目标\n场景\n\n## 下一步\n1. 实验\n\n## 待办\n- [ ] 跑基线\n\n## 进展日志\n- 2026-11-27 立项\n'
  assert.deepEqual(validate(body), [])
})

test('mergeMemoryAtlas preserves human/agent curated content byte-for-byte and is idempotent', () => {
  const initial = renderMemorySeedDoc('zh', '2026-11-27', '- 项目：暂无')
  const edited = initial
    .replace('- 身份与方向：', '- 身份与方向：AI 系统与强化学习工程师')
    .replace('- 专有术语与缩写（如内部框架名、项目简称，写清全称与含义，避免 Agent 误判）：', '- AcmeTrain：内部轻量训练框架（不是知识追踪）')

  const r1 = mergeMemoryAtlas(edited, '### 目录\n- `projects/` (1)', 'zh', '2026-11-28')
  assert.equal(r1.changed, true)
  assert.ok(r1.body.includes('AI 系统与强化学习工程师'))
  assert.ok(r1.body.includes('AcmeTrain：内部轻量训练框架（不是知识追踪）'))
  assert.ok(r1.body.includes('updated: 2026-11-28'))
  assert.ok(r1.body.includes(`${VAULT_ATLAS_START}\n### 目录\n- \`projects/\` (1)\n${VAULT_ATLAS_END}`))
  assert.deepEqual(validate(r1.body), [])

  // Identical atlas produces changed: false (zero revision churn)
  const r2 = mergeMemoryAtlas(r1.body, '### 目录\n- `projects/` (1)', 'zh', '2026-11-29')
  assert.equal(r2.changed, false)
  assert.equal(r2.body, r1.body)

  // Curated extraction returns only filled user facts, never placeholders or atlas content
  const curated = extractCuratedMemoryText(r1.body)
  assert.ok(curated.includes('AI 系统与强化学习工程师'))
  assert.ok(curated.includes('AcmeTrain：内部轻量训练框架'))
  assert.ok(!curated.includes('### 目录'))
  assert.ok(!curated.includes('工作习惯与沟通风格'))
})
