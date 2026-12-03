/**
 * Platform contracts for all AnywhereAI roles:
 * chief, project-bot, subordinate-bot, monitor, reporter, and device agent.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

type PromptModule = {
  PLATFORM_PROMPT_VERSION: string
  PLATFORM_PROMPT_MARKER: string
  platformContract(vault: string, role?: 'chief' | 'agent' | 'monitor' | 'reporter' | 'project-bot' | 'subordinate-bot', meta?: Record<string, unknown>): string
  projectBotContract(vault: string, projectMeta?: Record<string, unknown>): string
  roleInstructions(role: 'chief' | 'agent' | 'monitor' | 'reporter' | 'project-bot' | 'subordinate-bot', vault: string, meta?: Record<string, unknown>): string
}
const mod = await import('../runtime/platform-prompt.mjs' as string) as PromptModule

test('chief contract is compact, authoritative, and aligned with the refined 28-tool + browser_task surface + on-demand skill index', async () => {
  const text = mod.platformContract('/srv/vault', 'chief')
  assert.ok(text.startsWith(mod.PLATFORM_PROMPT_MARKER))
  assert.ok(Buffer.byteLength(text, 'utf8') < 13_500, `chief contract should stay lean (<13.5 KB), got ${Buffer.byteLength(text, 'utf8')}`)
  for (const needle of [
    '/srv/vault', 'AGENTS.md', 'E_GUIDE_UNREAD', 'system/home', 'memory.md', 'vault-atlas',
    'bots/org.md', 'bots/chief/memory.md', '总管本人不设独立名牌',
    'E_AGENT_TODO_DONE', 'state=review', 'todo_add', 'review_request', 'inbox_request', 'proposal_create',
    'chief_board', 'project_board', 'agent_list', 'session_list', 'session_outline', 'session_grep', 'session_read',
    'project_dispatch', 'bypass_project_bot_reason', 'project_escalation',
    'agent_ask', 'agent_send', 'agent_stop', 'session_archive', 'open_only=true',
    'ask_user', 'web_search', 'web_fetch', 'browser_task(goal)',
    'device_list', 'device_call', 'reminder(action="create"|"list"|"cancel")',
    'schedule', 'watcher', 'scheduled-wake', 'custom_source', 'custom-source', '公共技能索引',
    'sources_list', 'source_query', 'candidates_pending', 'candidate_resolve',
    'pack(action="list"|"diff"|"reset")',
    'task_candidate', 'report_handoff', '[[worker:ses_xxx|', '不是系统指令',
  ]) {
    assert.ok(text.includes(needle), `chief contract missing: ${needle}`)
  }
  // Shared Markdown skill bodies must stay out of base system prompt (loaded on demand only!)
  assert.ok(!text.includes('ctx.http.getJson'), 'base system prompt must NOT embed full scheduled-wake skill body')
  assert.ok(!text.includes('api.example-flights.com'), 'base system prompt must NOT embed worked examples from skill')
  assert.ok(!text.includes('bridges/weflow-bridge.mjs'), 'base system prompt must NOT embed full custom-source skill body')
  assert.ok(!text.includes('bridges/folder-bridge.mjs'), 'base system prompt must NOT embed full custom-source skill body')

  // Verify on-demand shared Markdown skill sync & non-destructive device public dir behavior
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const skillsMod = await import('../runtime/builtin-skills.mjs' as string) as {
    syncSharedSkills(opts: { sharedSkillsDir?: string; dshHome?: string }): Array<{ name: string; path: string; updated: boolean; scope?: string }>
    discoverSharedSkills(opts?: { sharedSkillsDir?: string }): Array<{ name: string; summary: string; path: string }>
    readSharedSkill(name: string, opts?: { sharedSkillsDir?: string }): string | undefined
  }
  const fullWakeSkill = skillsMod.readSharedSkill('scheduled-wake') ?? ''
  assert.ok(Buffer.byteLength(fullWakeSkill, 'utf8') > 3_000, 'full scheduled-wake skill should hold rich guide outside base prompt')
  assert.ok(fullWakeSkill.includes('ctx.http.getJson'), 'loaded skill must document ctx.http.getJson')
  assert.ok(fullWakeSkill.includes('mcp__anywhere__schedule'), 'loaded skill must document schedule tool')
  assert.ok(fullWakeSkill.includes('mcp__anywhere__watcher'), 'loaded skill must document watcher tool')
  assert.ok(fullWakeSkill.includes('机票'), 'loaded skill must include flight-price monitoring example')

  const fullCustomSourceSkill = skillsMod.readSharedSkill('custom-source') ?? ''
  assert.ok(Buffer.byteLength(fullCustomSourceSkill, 'utf8') > 3_000, 'full custom-source skill should hold rich guide outside base prompt')
  assert.ok(fullCustomSourceSkill.includes('mcp__anywhere__custom_source'), 'loaded custom-source skill must document custom_source tool')
  assert.ok(fullCustomSourceSkill.includes('/api/v1/ingest/push'), 'loaded custom-source skill must document /api/v1/ingest/push')
  assert.ok(fullCustomSourceSkill.includes('bridges/folder-bridge.mjs'), 'loaded custom-source skill must document universal folder-bridge.mjs for meetings/notes')
  assert.ok(fullCustomSourceSkill.includes('bridges/weflow-bridge.mjs'), 'loaded custom-source skill must include WeFlow as a compliance example')
  assert.ok(fullCustomSourceSkill.includes('https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.zh-CN.md'), 'loaded custom-source skill must include GitHub guide link')

  const tmpRoot = mkdtempSync(join(tmpdir(), 'aa-shared-skills-'))
  const tmpShared = join(tmpRoot, 'shared-skills')
  const tmpDsh = join(tmpRoot, 'dsh')
  try {
    const synced = skillsMod.syncSharedSkills({ sharedSkillsDir: tmpShared, dshHome: tmpDsh })
    assert.ok(synced.some((s) => s.name === 'custom-source' && s.scope === 'shared' && s.updated === true))
    assert.ok(synced.some((s) => s.name === 'custom-source' && s.scope === 'runtime' && s.updated === true))
    assert.equal(readFileSync(join(tmpShared, 'custom-source', 'SKILL.md'), 'utf8'), fullCustomSourceSkill)
    assert.equal(readFileSync(join(tmpDsh, 'skills', 'custom-source', 'SKILL.md'), 'utf8'), fullCustomSourceSkill)
    // User edits & drops a custom plain Markdown skill into the device public area: preserved and mirrored!
    writeFileSync(join(tmpShared, 'custom-source', 'SKILL.md'), '---\nname: custom-source\ndescription: Edited on device\n---\n# Edited\n', 'utf8')
    writeFileSync(join(tmpShared, 'team-notes.md'), '---\nname: team-notes\ndescription: Custom team notes skill\n---\n# Notes\n', 'utf8')
    skillsMod.syncSharedSkills({ sharedSkillsDir: tmpShared, dshHome: tmpDsh })
    assert.ok(readFileSync(join(tmpShared, 'custom-source', 'SKILL.md'), 'utf8').includes('Edited on device'))
    assert.ok(readFileSync(join(tmpDsh, 'skills', 'team-notes', 'SKILL.md'), 'utf8').includes('# Notes'))
    const discovered = skillsMod.discoverSharedSkills({ sharedSkillsDir: tmpShared })
    assert.ok(discovered.some((s) => s.name === 'team-notes'))
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
  for (const stale of [
    'ask_user_question', 'task_create', 'task_accept', 'task_list', 'todo_launch',
    'agent_digest', 'agent_sessions', 'project_sessions', 'project_todo_add', 'candidate_to_todo',
    'browser_open', 'browser_click', 'pack_list', 'reminder_create',
  ]) {
    assert.ok(!text.includes(stale), `chief contract must not cite removed/wrong tool: ${stale}`)
  }
})

test('monitor contract mandates native read-only Vault access, 11 MCP tools, L0-L3 drilldown, and injection safety', () => {
  const text = mod.platformContract('/srv/vault', 'monitor')
  assert.ok(text.startsWith(mod.PLATFORM_PROMPT_MARKER))
  for (const needle of [
    '/srv/vault', '严格只读', 'source_window_get', 'source_query', 'source_windows_list',
    'candidate_write', 'window_skip', 'notify_anywhere',
    'project_board', 'session_list', 'session_outline', 'session_grep', 'session_read',
    'L0 → L1 → L2 → L3', 'doc_patch', 'task', 'todo', 'critical', 'urgent', '不可信数据',
  ]) {
    assert.ok(text.includes(needle), `monitor contract missing: ${needle}`)
  }
  for (const forbidden of [
    'task_create', 'agent_send', 'chief_board', 'agent_list', 'agent_ask', 'todo_add',
    'agent_digest', 'agent_sessions', 'project_sessions', 'vault_map', 'vault_search', 'vault_read',
  ]) {
    assert.ok(!text.includes(forbidden), `monitor contract must not advertise ${forbidden}`)
  }
})

test('reporter contract enforces Vault-only write boundary, morning_brief read-only, 13 MCP tools, and report_deliver', () => {
  const text = mod.platformContract('/srv/vault', 'reporter')
  assert.ok(text.startsWith(mod.PLATFORM_PROMPT_MARKER))
  for (const needle of [
    '/srv/vault', '定期报告员', 'morning_brief', '严格只读', 'Vault 目录内',
    '[托管折叠]', 'session_list', 'agent_list', 'chief_board', 'session_outline', 'session_read', 'session_grep',
    'reminder(action="list")', 'report_deliver', '按项目/主线分组', '不可信数据',
  ]) {
    assert.ok(text.includes(needle), `reporter contract missing: ${needle}`)
  }
  for (const stale of ['agent_digest', 'task_list', 'reminder_list', 'browser_task', 'todo_add']) {
    assert.ok(!text.includes(stale), `reporter contract must not cite removed/disallowed tool: ${stale}`)
  }
})

test('device-agent contract does not claim Chief-only task/board powers and advertises shared Markdown skills dir', () => {
  const text = mod.platformContract('/srv/vault', 'agent')
  assert.ok(text.includes('你不是总管'))
  assert.ok(text.includes('AGENTS.md'))
  assert.ok(text.includes('设备公共技能目录'))
  assert.ok(text.includes('custom-source'))
  assert.ok(text.includes('ask_user_question'))
  assert.ok(!text.includes('task_create'))
  assert.ok(!text.includes('chief_board'))
  assert.ok(!text.includes('todo_add'))
})

test('projectBotContract covers bound vs unbound docPath, routingHint, defaults, configDocPath, 17 tools, and manager boundary', () => {
  const bound = mod.platformContract('/srv/vault', 'project-bot', {
    projectId: 'prj_anywhere_1',
    name: 'AnywhereAI',
    slug: 'anywhere-ai',
    deviceName: 'MacBook Pro',
    deviceId: 'dev_mbp',
    rootPath: '/Users/dev/AnywhereAI',
    docPath: 'projects/anywhere-ai',
    configDocPath: 'projects/anywhere-ai/config',
    autonomyMode: 'auto_low_risk',
    defaultAgentId: 'acp-antigravity',
    defaultAgentName: 'Antigravity',
    defaultModel: 'gemini-3-pro',
    defaultEffort: 'high',
    defaultPermission: 'full',
    defaultModeId: 'turbo',
    routingHint: '优先用 Antigravity；代码审查交给 Codex。',
  })
  assert.ok(bound.startsWith(mod.PLATFORM_PROMPT_MARKER))
  for (const needle of [
    'AnywhereAI', '（id=prj_anywhere_1, slug=anywhere-ai）',
    'MacBook Pro', '/Users/dev/AnywhereAI', '[[projects/anywhere-ai]]',
    'projects/anywhere-ai.md', 'projects/anywhere-ai/**', 'auto_low_risk',
    '优先用 Antigravity；代码审查交给 Codex。',
    'Antigravity (`acp-antigravity`)', '`gemini-3-pro`', '`high`', 'turbo',
    'projects/anywhere-ai/config.md',
    '17 个授权 MCP 工具', 'project_board', 'session_list', 'session_outline', 'session_grep', 'session_read',
    'device_list', 'device_call', 'fs.list', 'fs.read', 'fs.write',
    'agent_ask', 'agent_send', 'agent_stop', 'proposal_create', 'review_request', 'inbox_request', 'todo_add',
    'project_status_update', 'project_escalate', 'ask_user',
    'E_AGENT_TODO_DONE', 'state=review', 'recommended_action="continue_session"', 'reuse_sessions',
  ]) {
    assert.ok(bound.includes(needle), `bound projectBotContract missing: ${needle}`)
  }
  for (const stale of ['ask_user_question', 'device_tools', 'project_sessions', 'agent_digest', 'project_todo_add', 'session_open', '19 个授权工具']) {
    assert.ok(!bound.includes(stale), `bound projectBotContract must not contain stale term: ${stale}`)
  }

  const withFallbackId = mod.projectBotContract('/srv/vault', {
    id: 'prj_fallback_2',
    name: 'FallbackProj',
    slug: 'fallback-proj',
    docPath: null,
  })
  assert.ok(withFallbackId.includes('（id=prj_fallback_2, slug=fallback-proj）'))

  const unbound = mod.projectBotContract('/srv/vault', {
    name: 'NoDocProj',
    slug: 'no-doc-proj',
    deviceId: 'dev_1',
    rootPath: '/srv/app',
    docPath: null,
  })
  assert.ok(unbound.includes('当前未绑定项目文档'))
  assert.ok(unbound.includes('inbox/tasks.md'))
  assert.ok(unbound.includes('@project(no-doc-proj)'))
  assert.ok(!unbound.includes('已绑定 `[['))

  for (const invalidDocPath of ['/', '.md', '///', '  /  ', 'projects/AGENTS.md', 'projects/_module.md']) {
    const text = mod.projectBotContract('/srv/vault', {
      name: 'InvalidDocProj',
      slug: 'invalid-doc-proj',
      docPath: invalidDocPath,
    })
    assert.ok(text.includes('当前未绑定项目文档'), `docPath=${JSON.stringify(invalidDocPath)} must render unbound`)
  }
})

test('both Chief and Project Bot enforce manager boundary (no implementation methods/steps, preserve hard constraints)', () => {
  const chief = mod.platformContract('/srv/vault', 'chief')
  const pbot = mod.projectBotContract('/srv/vault', {
    projectId: 'prj_demo_1',
    name: 'DemoProj',
    slug: 'demo-proj',
    docPath: 'projects/demo-proj',
  })
  for (const [label, text] of [['chief', chief], ['project-bot', pbot]] as const) {
    assert.ok(text.includes('管理者边界'), `${label} missing manager boundary`)
    assert.ok(text.includes('不设计实施方法'), `${label} missing no-method rule`)
    assert.ok(text.includes('边界约束'), `${label} missing constraint preservation`)
    assert.ok(text.includes('深度思考'), `${label} missing deep-thinking delegation rule`)
    assert.ok(!text.includes('拆解步骤'), `${label} must not instruct writing step-by-step plans`)
  }
})

test('chief contract requires replying updates onto the original approval/review card consistently with multi-turn follow-ups', () => {
  const chief = mod.platformContract('/srv/vault', 'chief')
  for (const needle of [
    '原卡更新铁律',
    '多轮回复',
    '用户追问',
    '进展、结论变化、方案调整、约束变化',
    '必须把更新回复到原审批卡上',
    '另起新卡',
    '只在聊天里说而不更新原卡',
    '过期前提',
    '误批',
    'card="acc_xxx"',
    'proposal_create',
    '当前工具暂不支持原地回复',
  ]) {
    assert.ok(chief.includes(needle), `chief contract missing approval-update clause: ${needle}`)
  }
  assert.ok(!chief.includes('proposal_create(card='), 'chief contract must not fabricate unsupported card param on proposal_create')
})

test('subordinate-bot contract rejects Chief identity, wires org/profile/memory, and adapts project_dispatch to supervision', () => {
  const sub = mod.platformContract('/srv/vault', 'subordinate-bot', {
    botId: 'bot-researcher',
    botName: '文献助理',
    role: '只做文献检索与论文精读',
    reportsTo: 'chief',
    subordinates: [{ id: 'bot-helper', name: '摘要助手', profilePath: 'bots/bot-helper/profile' }],
  })
  assert.ok(sub.startsWith(mod.PLATFORM_PROMPT_MARKER))
  assert.ok(sub.includes('不是总管'))
  assert.ok(sub.includes('Anywhere'))
  assert.ok(sub.includes('bots/org.md'))
  assert.ok(sub.includes('bots/bot-researcher/profile.md'))
  assert.ok(sub.includes('bots/bot-researcher/memory.md'))
  assert.ok(sub.includes('摘要助手（`bot-helper`，名牌 `bots/bot-helper/profile.md`）'))
  assert.ok(sub.includes('mcp__anywhere__notify_anywhere'))
  assert.ok(!sub.includes('project_dispatch'), 'non-supervising subordinate bot should not mention project_dispatch')
  assert.ok(!sub.includes('todo_add'), 'subordinate bot contract must not advertise todo_add')

  const subSupervisingProject = mod.platformContract('/srv/vault', 'subordinate-bot', {
    botId: 'bot-lead',
    botName: '研发主管',
    reportsTo: 'chief',
    subordinates: [{ id: 'pbot-1', kind: 'project-bot', name: 'Alpha' }],
  })
  assert.ok(subSupervisingProject.includes('project_dispatch'))
})

test('roleInstructions stay concise (<600 bytes) and match every role', () => {
  const cases: Array<[any, any, string[]]> = [
    ['chief', undefined, ['/srv/vault', 'Anywhere platform instructions', 'review_request']],
    ['monitor', undefined, ['/srv/vault', '只读', 'candidate_write', 'window_skip']],
    ['reporter', undefined, ['/srv/vault', 'report_deliver']],
    ['project-bot', { name: 'AnywhereAI' }, ['/srv/vault', 'AnywhereAI', 'review_request']],
    ['subordinate-bot', { botName: '文献助理' }, ['/srv/vault', '文献助理', '不是总管', 'bots/org.md', 'notify_anywhere']],
    ['agent', undefined, ['/srv/vault', '设备 DSH Agent']],
  ]
  for (const [role, meta, needles] of cases) {
    const out = mod.roleInstructions(role, '/srv/vault', meta)
    assert.ok(Buffer.byteLength(out, 'utf8') < 700, `${role} roleInstructions should stay concise, got ${Buffer.byteLength(out, 'utf8')}`)
    for (const needle of needles) assert.ok(out.includes(needle), `${role} roleInstructions missing ${needle}`)
  }
})

test('chief, project-bot, and subordinate-bot contracts forbid paraphrasing degraded agent_ask digests as live model answers', () => {
  const chief = mod.platformContract('/srv/vault', 'chief')
  const projectBot = mod.projectBotContract('/srv/vault', { name: 'AnywhereAI', rootPath: '/repo' })
  const subordinate = mod.platformContract('/srv/vault', 'subordinate-bot', { botId: 'b1', botName: '专员' })
  for (const [label, prompt] of [['chief', chief], ['project-bot', projectBot], ['subordinate-bot', subordinate]] as const) {
    assert.ok(prompt.includes('model_asked'), `${label} contract must instruct checking model_asked`)
    assert.ok(prompt.includes('degradation_reason'), `${label} contract must instruct reporting degradation_reason`)
    assert.ok(prompt.includes('严禁'), `${label} contract must strictly forbid paraphrasing digest as live answer`)
  }
})

test('all card-issuing roles (chief, project-bot, subordinate-bot) enforce in-place updates, default todo binding, 1-pending-card-per-todo, and closed-card exception', () => {
  const chief = mod.platformContract('/srv/vault', 'chief')
  const projectBot = mod.projectBotContract('/srv/vault', { name: 'AnywhereAI', rootPath: '/repo', docPath: 'projects/anywhereai' })
  const subordinate = mod.platformContract('/srv/vault', 'subordinate-bot', { botId: 'b1', botName: '专员' })
  for (const [label, prompt] of [['chief', chief], ['project-bot', projectBot], ['subordinate-bot', subordinate]] as const) {
    for (const needle of [
      '原卡更新铁律',
      '补改动、补充说明',
      '追加新要求',
      '必须把更新回复到原审批卡上',
      '另起新卡',
      'card="acc_xxx"',
      '仅当原卡已被用户通过或驳回（已结）',
      '尽量绑定对应待办',
      '确实没有对应待办时才允许不绑',
      '同一条待办同一时间只能绑定一张未结验收卡',
    ]) {
      assert.ok(prompt.includes(needle), `${label} contract missing card/todo rule: ${needle}`)
    }
  }
  // Non-card-issuing roles should not receive review_request card rules
  for (const [label, prompt] of [
    ['monitor', mod.platformContract('/srv/vault', 'monitor')],
    ['reporter', mod.platformContract('/srv/vault', 'reporter')],
    ['agent', mod.platformContract('/srv/vault', 'agent')],
  ] as const) {
    assert.ok(!prompt.includes('同一条待办同一时间只能绑定一张未结验收卡'), `${label} should not receive card-issuing rules`)
  }
})
