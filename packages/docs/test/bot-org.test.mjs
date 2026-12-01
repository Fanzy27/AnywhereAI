import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BOT_ORG_PATH,
  CHIEF_BOT_ID,
  CHIEF_MEMORY_PATH,
  botDirSegment,
  botMemoryPath,
  botProfilePath,
  extractBotProfileSummary,
  isOrgAncestor,
  listDirectSubordinates,
  parseBotOrgDoc,
  reconcileBotOrgMembers,
  renderBotMemoryDoc,
  renderBotOrgDoc,
  renderBotProfileDoc,
  renderBotsGuideDoc,
  resolveOrgSupervisor,
  validate,
  validateBotOrgDoc,
} from '../dist/index.js'

test('bot path helpers: Chief has memory but NO nameplate; subordinates get both', () => {
  assert.equal(botProfilePath(CHIEF_BOT_ID), null)
  assert.equal(botMemoryPath(CHIEF_BOT_ID), CHIEF_MEMORY_PATH)
  assert.equal(botProfilePath('bot_research'), 'bots/bot_research/profile')
  assert.equal(botMemoryPath('bot_research'), 'bots/bot_research/memory')
  assert.equal(botDirSegment('bot_alpha-1.2'), 'bot_alpha-1.2')
  // Unsafe ids are deterministically sanitized and never collide with reserved names
  assert.match(botDirSegment('org'), /^bot-[0-9a-f]{8}$/)
  assert.match(botDirSegment('../escape/me'), /^escape-me-[0-9a-f]{8}$/)
})

test('renderBotOrgDoc + parseBotOrgDoc round-trip cleanly and validate with zero issues', () => {
  const members = reconcileBotOrgMembers([], [
    { id: 'bot_lead', name: '技术组长', kind: 'custom' },
    { id: 'ag_proj_demo', name: 'Demo 管家', kind: 'project-bot', projectSlug: 'demo' },
    { id: 'ag_monitor', name: '信息源监控员', kind: 'monitor' },
    { id: 'ag_reporter', name: '定期报告员', kind: 'reporter' },
  ])
  const doc = renderBotOrgDoc(members, { created: '2026-12-01', updated: '2026-12-01', lang: 'zh' })
  assert.deepEqual(validate(doc), [])
  const parsed = parseBotOrgDoc(doc)
  assert.ok(parsed)
  assert.equal(parsed.root, CHIEF_BOT_ID)
  assert.equal(parsed.members.length, 4)
  for (const m of parsed.members) {
    assert.equal(m.reportsTo, CHIEF_BOT_ID)
  }
})

test('reconcileBotOrgMembers preserves native reports_to edits and falls back deleted supervisors to chief', () => {
  const initial = reconcileBotOrgMembers([], [
    { id: 'bot_lead', name: '组长', kind: 'custom' },
    { id: 'bot_sub', name: '执行助手', kind: 'custom' },
    { id: 'ag_proj_a', name: '项目A管家', kind: 'project-bot', projectSlug: 'a' },
  ])
  // Simulate native edit: bot_sub & ag_proj_a report to bot_lead
  const editedDoc = renderBotOrgDoc(initial, { created: '2026-12-01' })
    .replace(
      '`bot_sub` | 执行助手 | kind=custom | reports_to=chief',
      '`bot_sub` | 执行助手 | kind=custom | reports_to=bot_lead',
    )
    .replace(
      '`ag_proj_a` | 项目A管家 | kind=project-bot | project=a | reports_to=chief',
      '`ag_proj_a` | 项目A管家 | kind=project-bot | project=a | reports_to=bot_lead',
    )
    + '\n## 协作约定\n- 组长每天汇总给总管。\n'
  assert.deepEqual(validate(editedDoc), [])
  const parsedEdited = parseBotOrgDoc(editedDoc)
  assert.ok(parsedEdited)
  assert.equal(resolveOrgSupervisor(parsedEdited.members, 'bot_sub'), 'bot_lead')
  assert.equal(resolveOrgSupervisor(parsedEdited.members, 'ag_proj_a'), 'bot_lead')
  assert.equal(resolveOrgSupervisor(parsedEdited.members, 'bot_lead'), CHIEF_BOT_ID)
  assert.equal(resolveOrgSupervisor(parsedEdited.members, CHIEF_BOT_ID), null)
  assert.equal(isOrgAncestor(parsedEdited.members, 'bot_lead', 'bot_sub'), true)
  assert.equal(isOrgAncestor(parsedEdited.members, CHIEF_BOT_ID, 'bot_sub'), true)
  assert.equal(isOrgAncestor(parsedEdited.members, 'bot_sub', 'bot_lead'), false)
  assert.deepEqual(listDirectSubordinates(parsedEdited.members, 'bot_lead').map((m) => m.id), ['bot_sub', 'ag_proj_a'])

  // Reconcile when a new bot joins: keeps bot_lead reporting chain & preserves extra section
  const withNew = reconcileBotOrgMembers(parsedEdited.members, [
    { id: 'bot_lead', name: '研发组长', kind: 'custom' },
    { id: 'bot_sub', name: '执行助手', kind: 'custom' },
    { id: 'ag_proj_a', name: '项目A管家', kind: 'project-bot', projectSlug: 'a' },
    { id: 'bot_new', name: '新助手', kind: 'custom' },
  ])
  const rerendered = renderBotOrgDoc(withNew, { existingBody: editedDoc, updated: '2026-12-02' })
  assert.match(rerendered, /## 协作约定/)
  assert.match(rerendered, /`bot_sub` \| 执行助手 \| kind=custom \| reports_to=bot_lead/)
  assert.match(rerendered, /`bot_new` \| 新助手 \| kind=custom \| reports_to=chief/)

  // Reconcile when bot_lead is deleted: orphaned subordinates fall back to chief
  const afterDelete = reconcileBotOrgMembers(withNew, [
    { id: 'bot_sub', name: '执行助手', kind: 'custom' },
    { id: 'ag_proj_a', name: '项目A管家', kind: 'project-bot', projectSlug: 'a' },
  ])
  assert.equal(resolveOrgSupervisor(afterDelete, 'bot_sub'), CHIEF_BOT_ID)
  assert.equal(resolveOrgSupervisor(afterDelete, 'ag_proj_a'), CHIEF_BOT_ID)
})

test('validateBotOrgDoc rejects root tampering, duplicates, unknown supervisors, and cycles', () => {
  const badRoot = [
    '---',
    'type: bot-org',
    'created: 2026-12-01',
    'root: bot_fake',
    '---',
    '## 总管（根）',
    '- `chief` | Anywhere',
    '## 成员与汇报关系',
    '- `chief` | 假下级 | kind=custom | reports_to=bot_a',
    '- `bot_a` | A | kind=custom | reports_to=chief',
    '- `bot_a` | A2 | kind=custom | reports_to=chief',
    '- `bot_b` | B | kind=custom | reports_to=bot_missing',
    '- `bot_c` | C | kind=custom | reports_to=bot_d',
    '- `bot_d` | D | kind=custom | reports_to=bot_c',
    '- `bot_self` | Self | kind=custom | reports_to=bot_self',
  ].join('\n')
  const issues = validateBotOrgDoc(badRoot)
  const codes = new Set(issues.map((i) => i.code))
  assert.ok(codes.has('E_BOT_ORG_ROOT'))
  assert.ok(codes.has('E_BOT_ORG_DUP'))
  assert.ok(codes.has('E_BOT_ORG_UNKNOWN_SUPERVISOR'))
  assert.ok(codes.has('E_BOT_ORG_CYCLE'))
})

test('seed renderers for bot-profile, bot-memory, and bots/AGENTS.md pass validate()', () => {
  const profile = renderBotProfileDoc({
    id: 'bot_ops',
    name: '运维助手',
    kind: 'custom',
    role: '负责 CI 故障排查与日志分析',
    created: '2026-12-01',
  })
  assert.deepEqual(validate(profile), [])
  const extracted = extractBotProfileSummary(profile)
  assert.match(extracted.summary ?? '', /CI 故障排查/)

  const chiefMem = renderBotMemoryDoc({ id: CHIEF_BOT_ID, name: 'Anywhere', isChief: true, created: '2026-12-01' })
  assert.deepEqual(validate(chiefMem), [])
  assert.match(chiefMem, /内置总管/)

  const subMem = renderBotMemoryDoc({ id: 'bot_ops', name: '运维助手', created: '2026-12-01' })
  assert.deepEqual(validate(subMem), [])
  assert.match(subMem, /运维助手/)

  const guide = renderBotsGuideDoc('zh', '2026-12-01')
  assert.deepEqual(validate(guide), [])
  assert.match(guide, new RegExp(BOT_ORG_PATH))
})
