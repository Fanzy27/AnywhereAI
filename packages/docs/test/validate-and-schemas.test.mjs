import test from 'node:test'
import assert from 'node:assert/strict'
import { validate, validateDocument, docQualityWarningsOf, ALLOWED_MARKDOWN_HTML_TAGS, FIXED_SECTIONS, KNOWN_TYPES } from '../src/validate.ts'
import {
  renderMemorySeedDoc,
  mergeMemoryAtlas,
  extractCuratedMemoryText,
  parseDocAudience,
  resolveDocAudience,
  classifyDocDisplayTier,
  isAgentSystemPath,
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

test('resolveDocAudience and classifyDocDisplayTier implement v4 E1 logical layering', () => {
  // Main sidebar: entity & temporal (including calendar back in main) with audience !== agent
  assert.equal(resolveDocAudience('projects/alpha', 'project'), 'human')
  assert.equal(classifyDocDisplayTier('projects/alpha', 'project'), 'main')
  assert.equal(classifyDocDisplayTier('calendar/2026-12', 'calendar'), 'main')
  assert.equal(resolveDocAudience('calendar/2026-12', 'calendar'), 'human')
  assert.equal(classifyDocDisplayTier('projects/alpha/decisions', 'project-decisions'), 'main')
  assert.equal(classifyDocDisplayTier('knowledge/guide-notes', 'note'), 'main')
  assert.equal(classifyDocDisplayTier('inbox/tasks', 'tasks'), 'main')

  // Dedicated AI memory entry for memory.md
  assert.equal(classifyDocDisplayTier('memory', 'memory'), 'ai_memory')
  assert.equal(classifyDocDisplayTier('memory.md'), 'ai_memory')
  assert.equal(resolveDocAudience('memory', 'memory'), 'human')

  // Project log folds into owning project page
  assert.equal(classifyDocDisplayTier('projects/alpha/log', 'project-log'), 'project_log')
  assert.equal(classifyDocDisplayTier('projects/alpha/log'), 'project_log')

  // Agent & System collapsed tier: meta, project-config, bots/*, handoffs/*, system/*, isTodoDetail, audience: agent
  assert.equal(isAgentSystemPath('bots/chief/memory'), true)
  assert.equal(isAgentSystemPath('handoffs/2026-12-10-summary'), true)
  assert.equal(isAgentSystemPath('system/home'), true)
  assert.equal(isAgentSystemPath('projects/alpha/config'), true)
  assert.equal(isAgentSystemPath('projects/AGENTS.md'), true)
  assert.equal(isAgentSystemPath('calendar/2026-12'), false)

  for (const [p, t] of [
    ['bots/chief/memory', 'bot-memory'],
    ['bots/org', 'bot-org'],
    ['handoffs/session-1', 'note'],
    ['system/nav', 'nav'],
    ['projects/alpha/config', 'project-config'],
    ['inbox/task-details/td-1', 'note'],
    ['projects/alpha/tasks/fix-bug', 'note'],
  ]) {
    assert.equal(resolveDocAudience(p, t), 'agent', `${p} audience must be agent`)
    assert.equal(classifyDocDisplayTier(p, t), 'agent_system', `${p} tier must be agent_system`)
  }

  // Explicit frontmatter audience: agent routes ordinary notes/projects into agent_system
  const agentNote = '---\ntype: note\ncreated: 2026-12-10\naudience: agent\n---\n# Machine scratch\n'
  assert.equal(parseDocAudience(agentNote), 'agent')
  assert.equal(resolveDocAudience('knowledge/scratch', 'note', agentNote), 'agent')
  assert.equal(classifyDocDisplayTier({ path: 'knowledge/scratch', body: agentNote }), 'agent_system')

  // Explicit headings trigger isTodoDetail -> agent_system
  assert.equal(
    classifyDocDisplayTier({ path: 'projects/alpha/custom-item', type: 'note', headings: ['背景与说明', '验收条件'] }),
    'agent_system',
  )
})

test('validateDocument emits non-blocking W_ quality warnings (E2) and whitelists <details>/<summary>', () => {
  assert.ok(ALLOWED_MARKDOWN_HTML_TAGS.has('details'))
  assert.ok(ALLOWED_MARKDOWN_HTML_TAGS.has('summary'))

  // 1) W_MISSING_SUMMARY on human doc without summary (never an E_ error!)
  const noSummary = '---\ntype: note\ncreated: 2026-12-10\n---\n# Architecture Note\n\nShort takeaway.\n'
  assert.deepEqual(validate(noSummary), [])
  const r1 = validateDocument(noSummary, { path: 'knowledge/arch', source: 'agent', receipts: [], getBody: () => undefined })
  assert.equal(r1.errors.length, 0)
  assert.ok(r1.warnings.some((w) => w.code === 'W_MISSING_SUMMARY'))

  // 2) W_DOC_TOO_LONG on >3000 chars prose without headings/<details>, resolved by <details>/<summary>
  const longParagraph = '这是一段用于测试超长无折叠人类文档的连续正文内容。'.repeat(150) // > 3500 chars
  const tooLong = `---\ntype: note\ncreated: 2026-12-10\nsummary: 架构说明\n---\n# 长文档\n\n${longParagraph}\n`
  assert.deepEqual(validate(tooLong), [])
  const r2 = validateDocument(tooLong, { path: 'knowledge/long-note', source: 'agent', receipts: [], getBody: () => undefined })
  assert.equal(r2.errors.length, 0)
  assert.ok(r2.warnings.some((w) => w.code === 'W_DOC_TOO_LONG'))

  // Wrapping details in <details><summary> passes cleanly with zero errors and zero W_DOC_TOO_LONG
  const collapsibleDoc = [
    '---',
    'type: note',
    'created: 2026-12-10',
    'summary: 架构说明（正文精简，细节折叠）',
    '---',
    '# 长文档',
    '',
    '> [!summary]',
    '> 三行核心结论。',
    '',
    '<details>',
    '<summary>展开详细记录</summary>',
    '',
    longParagraph,
    '',
    '</details>',
    '',
  ].join('\n')
  assert.deepEqual(validate(collapsibleDoc), [])
  const r2Clean = validateDocument(collapsibleDoc, { path: 'knowledge/long-note', source: 'agent', receipts: [], getBody: () => undefined })
  assert.equal(r2Clean.errors.length, 0)
  assert.deepEqual(r2Clean.warnings, [])

  // 3) W_RAW_INTERNAL_REF catches bare local paths and internal IDs (ses_/tk_/acc_) in human body,
  //    but ignores fenced code blocks, HTML comments, valid [[worker:ses_...|...]] links, and audience: agent docs
  const leaked = [
    '---',
    'type: note',
    'created: 2026-12-10',
    'summary: 含裸路径与内部 ID 的示例',
    '---',
    '# 示例',
    '',
    '请看 /Users/alice/repo/src/app.ts 和 ses_abc12345 以及 tk_99881 与 acc_77665。',
    '',
  ].join('\n')
  assert.deepEqual(validate(leaked), [])
  const r3 = validateDocument(leaked, { path: 'knowledge/leaked', source: 'agent', receipts: [], getBody: () => undefined })
  assert.equal(r3.errors.length, 0)
  const rawWarn = r3.warnings.find((w) => w.code === 'W_RAW_INTERNAL_REF')
  assert.ok(rawWarn, 'expected W_RAW_INTERNAL_REF')
  assert.equal(rawWarn.params.count, 4)

  // Clean references (fenced code, HTML comment, worker wikilink) produce zero warnings
  const safeRefs = [
    '---',
    'type: note',
    'created: 2026-12-10',
    'summary: 合法引用示例',
    '---',
    '# 合法引用',
    '',
    '查看 [[worker:ses_abc12345|执行详情]] 与 <!-- todo:id=td_12345 --> 注释。',
    '',
    '```bash',
    'cd /Users/alice/repo && echo ses_abc12345 tk_99881 acc_77665',
    '```',
    '',
  ].join('\n')
  assert.deepEqual(docQualityWarningsOf('knowledge/safe', safeRefs), [])

  // Agent-audience doc is exempt from human style warnings
  const agentDoc = `---\ntype: note\ncreated: 2026-12-10\naudience: agent\n---\n# Agent Handoff\n\n/Users/alice/repo ses_abc12345\n${longParagraph}\n`
  assert.deepEqual(docQualityWarningsOf('knowledge/agent-handoff', agentDoc), [])
})
