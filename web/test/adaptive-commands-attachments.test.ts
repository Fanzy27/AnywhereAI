import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'
import enChat from '../src/i18n/en/chat.ts'
import zhChat from '../src/i18n/zh/chat.ts'
import enLive from '../src/i18n/en/live.ts'
import zhLive from '../src/i18n/zh/live.ts'

const here = dirname(fileURLToPath(import.meta.url))
const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.md': 'text' },
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const makeT = (dict: Record<string, string>) => (k: string, p?: Record<string, string | number>) => {
  let s = dict[k] ?? k
  if (p) for (const [pk, pv] of Object.entries(p)) s = s.split(`{${pk}}`).join(String(pv))
  return s
}

test('Feature #11: commands.ts defensive parsers & agentCommandsPath', async () => {
  const cmd = await loadTs<typeof import('../src/lib/api/commands.ts')>('../src/lib/api/commands.ts')

  // Strips leading '/' and drops malformed entries
  assert.deepEqual(
    cmd.parseSlashCommandDecl({ name: '/plan', description: 'Toggle plan mode', source: 'native', modeAction: 'plan' }),
    { name: 'plan', description: 'Toggle plan mode', source: 'native', modeAction: 'plan' },
  )
  assert.equal(cmd.parseSlashCommandDecl({ name: '', description: 'x', source: 'native' }), null)
  assert.equal(cmd.parseSlashCommandDecl({ name: 'bad', description: 'x', source: 'bogus' }), null)

  // agentCommandsPath omits empty / tilde cwd and includes deviceId
  assert.equal(cmd.agentCommandsPath('claude', 'dev_1', '~/repo'), '/api/v1/agents/claude/commands?deviceId=dev_1')
  assert.equal(
    cmd.agentCommandsPath('claude', 'dev_1', '/Users/test/repo'),
    '/api/v1/agents/claude/commands?deviceId=dev_1&cwd=%2FUsers%2Ftest%2Frepo',
  )

  const parsedAgent = cmd.parseAgentCommands({
    agentId: 'claude',
    commands: [
      { name: '/plan', description: 'Plan', source: 'native', modeAction: 'plan' },
      { name: 'plan', description: 'Duplicate user plan', source: 'custom' },
      { name: 'user-audit', description: 'Audit', source: 'custom', scope: 'user' },
      { name: 'broken', source: 'invalid' },
    ],
    modes: [
      { id: 'default', label: 'Default' },
      { id: 'plan', label: 'Plan Mode' },
    ],
    source: 'runtime',
  })
  assert.ok(parsedAgent)
  assert.deepEqual(parsedAgent.commands.map((c) => c.name), ['plan', 'user-audit'])
  assert.deepEqual(parsedAgent.modes?.map((m) => m.id), ['default', 'plan'])

  const parsedSes = cmd.parseSessionCommands({
    sessionId: 'ses_1',
    commands: [{ name: 'review', description: 'Review changes', source: 'native', modeAction: 'review' }],
    planMode: false,
    modeId: 'code',
  })
  assert.ok(parsedSes)
  assert.equal(parsedSes.planMode, false)
  assert.equal(parsedSes.modeId, 'code')

  const parsedRes = cmd.parseSessionCommandResult({ ok: true, handled: true, planMode: true, modeId: 'plan', output: 'Switched' })
  assert.deepEqual(parsedRes, { ok: true, handled: true, planMode: true, modeId: 'plan', output: 'Switched' })
})

test('Feature #11: mappers preserve capabilities.{commands,skills,planMode} and session planMode/modeId/commands', async () => {
  const mappers = await loadTs<typeof import('../src/lib/api/mappers.ts')>('../src/lib/api/mappers.ts')
  const agent = mappers.mapAgent({
    id: 'claude',
    deviceId: 'dev_1',
    deviceName: 'Mac',
    deviceOnline: true,
    kind: 'cli',
    state: 'ready',
    capabilities: { commands: true, skills: true, planMode: true, compact: true, steer: true },
  })
  assert.equal(agent.commands, true)
  assert.equal(agent.skills, true)
  assert.equal(agent.planMode, true)

  const sesFalse = mappers.mapSession({
    id: 'ses_1',
    agentId: 'claude',
    deviceId: 'dev_1',
    title: 'T',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    planMode: false,
    modeId: 'architect',
    availableModes: [{ id: 'architect', label: 'Architect' }],
    commands: [{ name: 'acp-audit', description: 'Audit', source: 'native' }],
    lastAt: 1_700_000_000_000,
  })
  assert.equal(sesFalse.planMode, false)
  assert.equal(sesFalse.modeId, 'architect')
  assert.deepEqual(sesFalse.availableModes, [{ id: 'architect', label: 'Architect' }])
  assert.deepEqual(sesFalse.commands?.map((c) => c.name), ['acp-audit'])
})

test('Feature #11: buildSlashEntries isolates agents, scopes docs skills, deduplicates, and handles prefix filter', async () => {
  const sc = await loadTs<typeof import('../src/features/chat/slashCommands.ts')>('../src/features/chat/slashCommands.ts')

  const claudeCmds = [
    { name: 'plan', description: 'Plan mode', source: 'native' as const, modeAction: 'plan' },
    { name: 'compact', description: 'Compact', source: 'native' as const, modeAction: 'compact' },
    { name: 'user-audit', description: 'User audit', source: 'custom' as const, scope: 'user' as const },
    { name: 'proj-deploy', description: 'Deploy', source: 'skill' as const, scope: 'project' as const },
  ]
  const codexCmds = [
    { name: 'plan', description: 'Plan mode', source: 'native' as const, modeAction: 'plan' },
    { name: 'review', description: 'Review', source: 'native' as const, modeAction: 'review' },
    { name: 'codex-lint', description: 'Codex lint', source: 'skill' as const },
  ]

  // Claude runtime: no codex-lint, no docs SKILLS, deterministic dedupe
  const claudeList = sc.buildSlashEntries({
    text: '/',
    runtime: true,
    cli: true,
    commands: claudeCmds,
    includeDocsSkills: false,
    lang: 'en',
    allowCompact: true,
    allowNew: true,
    showPlanToggle: true,
    engineModels: [],
    engineEfforts: false,
  })
  const claudeKeys = claudeList.map((e) => e.key)
  assert.ok(claudeKeys.includes('user-audit'))
  assert.ok(claudeKeys.includes('proj-deploy'))
  assert.ok(!claudeKeys.includes('codex-lint'))
  assert.ok(!claudeKeys.includes('customize-docs'))
  assert.equal(claudeKeys.filter((k) => k === 'plan').length, 1)
  assert.equal(claudeList.find((e) => e.key === 'proj-deploy')?.isSkill, true)

  // Codex runtime with /pl prefix filter
  const codexFiltered = sc.buildSlashEntries({
    text: '/pl',
    runtime: true,
    cli: true,
    commands: codexCmds,
    includeDocsSkills: false,
    lang: 'en',
    allowCompact: true,
    allowNew: false,
    showPlanToggle: true,
    engineModels: [],
    engineEfforts: false,
  })
  assert.deepEqual(codexFiltered.map((e) => e.key), ['plan'])

  // Platform bot includes docs SKILLS
  const dshList = sc.buildSlashEntries({
    text: '/',
    runtime: true,
    cli: false,
    commands: [{ name: 'plan', description: 'Plan', source: 'platform' }],
    includeDocsSkills: true,
    lang: 'en',
    allowCompact: false,
    allowNew: false,
    showPlanToggle: true,
    engineModels: [],
    engineEfforts: false,
  })
  assert.ok(dshList.some((e) => e.key === 'plan'))
  assert.ok(dshList.some((e) => e.key === 'customize-docs'))
  assert.ok(!dshList.some((e) => e.key === 'compact'))

  // Busy guard omits /compact from slash dropdown so Enter hits busyUnavailable check
  const busyClaude = sc.buildSlashEntries({
    text: '/compact',
    runtime: true,
    cli: true,
    commands: claudeCmds,
    includeDocsSkills: false,
    lang: 'en',
    allowCompact: false,
    allowNew: true,
    showPlanToggle: true,
    engineModels: [],
    engineEfforts: false,
  })
  assert.equal(busyClaude.length, 0)

  // Empty commands: [] degrades cleanly
  const emptyAcp = sc.buildSlashEntries({
    text: '/',
    runtime: true,
    cli: true,
    commands: [],
    includeDocsSkills: false,
    lang: 'en',
    allowCompact: false,
    allowNew: true,
    showPlanToggle: false,
    engineModels: [],
    engineEfforts: false,
  })
  assert.deepEqual(emptyAcp.map((e) => e.key), ['stop', 'new'])

  // parseSlashInvocation
  assert.deepEqual(sc.parseSlashInvocation('/definitely_nonexistent_cmd'), {
    command: 'definitely_nonexistent_cmd',
    args: '',
    hasArgs: false,
  })
  assert.deepEqual(sc.parseSlashInvocation('/codex-lint src/'), {
    command: 'codex-lint',
    args: 'src/',
    hasArgs: true,
  })
  assert.deepEqual(sc.parseSlashInvocation('/ops:deploy prod'), {
    command: 'ops:deploy',
    args: 'prod',
    hasArgs: true,
  })
  // Unix paths, dotfiles/extensions, double slashes, and non-ASCII leading slash tokens must NOT be parsed as commands
  assert.equal(
    sc.parseSlashInvocation('/data_train/train/dataset/agent/raw_data/trajectory_data/v1.0.2/mid-train/main_user_type/\n派一个agent去看一下'),
    null,
  )
  assert.equal(sc.parseSlashInvocation('/etc/hosts'), null)
  assert.equal(sc.parseSlashInvocation('/tmp/'), null)
  assert.equal(sc.parseSlashInvocation('//comment'), null)
  assert.equal(sc.parseSlashInvocation('/README.md'), null)
  assert.equal(sc.parseSlashInvocation('/中文命令'), null)

  // pickNonEmptyList never lets an empty [] short-circuit fallback lists
  assert.deepEqual(sc.pickNonEmptyList([], undefined, [], [{ name: 'plan' }]), [{ name: 'plan' }])
  assert.deepEqual(sc.pickNonEmptyList(null, [{ name: 'review' }], [{ name: 'plan' }]), [{ name: 'review' }])
  assert.deepEqual(sc.pickNonEmptyList([], null, undefined), [])

  // commandRequiresArgs distinguishes required <arg> from optional [arg]
  assert.equal(sc.commandRequiresArgs('<title>'), true)
  assert.equal(sc.commandRequiresArgs('<low|medium|high|max>'), true)
  assert.equal(sc.commandRequiresArgs('[on|off|<task>]'), false)
  assert.equal(sc.commandRequiresArgs('[--base <branch> | <instructions>]'), false)
  assert.equal(sc.commandRequiresArgs('[<model>]'), false)
  assert.equal(sc.commandRequiresArgs(undefined), false)

  // Substring + alias search ranking (prefix > alias > substring) and badgeKind metadata
  const richCmds = [
    { name: 'review', description: 'Review changes', source: 'native' as const, scope: 'builtin' as const, aliases: ['code-review'] },
    { name: 'security-review', description: 'Run security audit', source: 'native' as const, scope: 'builtin' as const },
    { name: 'rename', description: 'Rename current session', argumentHint: '<title>', source: 'native' as const, scope: 'builtin' as const },
    { name: 'android-cli', description: 'Android CLI helper', source: 'skill' as const, scope: 'plugin' as const },
  ]
  const revMatches = sc.buildSlashEntries({
    text: '/rev',
    runtime: true,
    cli: true,
    commands: richCmds,
    includeDocsSkills: false,
    lang: 'en',
    allowCompact: true,
    allowNew: true,
    showPlanToggle: true,
    engineModels: [],
    engineEfforts: false,
  })
  assert.deepEqual(revMatches.map((e) => e.key), ['review'])
  const aliasMatch = sc.buildSlashEntries({
    text: '/code-rev',
    runtime: true,
    cli: true,
    commands: richCmds,
    includeDocsSkills: false,
    lang: 'en',
    allowCompact: true,
    allowNew: true,
    showPlanToggle: true,
    engineModels: [],
    engineEfforts: false,
  })
  assert.equal(aliasMatch[0]?.key, 'review')
  const allRich = sc.buildSlashEntries({
    text: '/',
    runtime: true,
    cli: true,
    commands: richCmds,
    includeDocsSkills: false,
    lang: 'en',
    allowCompact: true,
    allowNew: true,
    showPlanToggle: true,
    engineModels: [],
    engineEfforts: false,
  })
  assert.equal(allRich.find((e) => e.key === 'rename')?.requiresArg, true)
  assert.equal(allRich.find((e) => e.key === 'android-cli')?.badgeKind, 'plugin')
  assert.equal(allRich.find((e) => e.key === 'review')?.badgeKind, 'agent')
  assert.equal(allRich.find((e) => e.key === 'stop')?.badgeKind, 'platform')
})

test('Feature #11: agentEvents & sessionStore handle commands/modes and isolate subagent agentPath', async () => {
  const F = await loadTs<typeof import('../src/lib/agentEvents.ts')>('../src/lib/agentEvents.ts')
  const SS = await loadTs<typeof import('../src/features/live/sessionStore.ts')>('../src/features/live/sessionStore.ts')
  SS.__resetStore()

  // Transcript folding never turns commands.updated / mode.changed / command.result into unknown rows
  const tr = F.foldEvents([
    { t: 'commands.updated', commands: [{ name: 'plan', description: 'Plan', source: 'native' }], at: 100, seq: 1 },
    { t: 'mode.changed', planMode: true, modeId: 'plan', at: 101, seq: 2 },
    { t: 'command.result', command: 'plan', ok: true, planMode: true, at: 102, seq: 3 },
    { t: 'command.result', command: 'badcmd', ok: false, error: 'Unknown command', at: 103, seq: 4 },
    // Subagent command.result must not leak into root transcript
    { t: 'command.result', command: 'subcmd', ok: false, error: 'Sub failure', agentPath: ['toolu_1'], at: 104, seq: 5 },
  ])
  assert.equal(tr.nodes.some((n) => n.k === 'unknown'), false)
  const cmdNodes = tr.nodes.filter((n) => n.k === 'command')
  assert.equal(cmdNodes.length, 1)
  assert.equal(cmdNodes[0]!.command, 'badcmd')
  assert.equal(cmdNodes[0]!.ok, false)
  assert.equal(cmdNodes[0]!.error, 'Unknown command')

  // sessionStore meta sync + subagent isolation
  const entry = SS.storeEnsure('hub_1', 'ses_1')
  SS.storeSetMeta('hub_1', 'ses_1', {
    id: 'ses_1',
    agentId: 'claude',
    title: 'Test',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    planMode: false,
  })
  // Subagent event must NOT mutate root meta
  SS.storeApplyFrame('hub_1', 'ses_1', {
    type: 'event',
    event: {
      sessionId: 'ses_1',
      agentPath: ['toolu_1'],
      seq: 1,
      receivedAt: 200,
      kind: 'mode_changed',
      planMode: true,
      modeId: 'plan',
    },
  } as never)
  assert.equal(entry.meta?.planMode, false)
  assert.equal(entry.meta?.modeId, undefined)

  // Root event updates root meta immediately
  SS.storeApplyFrame('hub_1', 'ses_1', {
    type: 'event',
    event: {
      sessionId: 'ses_1',
      agentPath: [],
      seq: 2,
      receivedAt: 201,
      kind: 'commands_updated',
      commands: [{ name: 'acp-dynamic-cmd', description: 'Dynamic', source: 'custom' }],
      modes: [{ id: 'plan', label: 'Plan' }],
    },
  } as never)
  assert.deepEqual(entry.meta?.commands?.map((c) => c.name), ['acp-dynamic-cmd'])
  assert.deepEqual(entry.meta?.availableModes?.map((m) => m.id), ['plan'])

  SS.storeApplyFrame('hub_1', 'ses_1', {
    type: 'event',
    event: {
      sessionId: 'ses_1',
      agentPath: [],
      seq: 3,
      receivedAt: 202,
      kind: 'mode_changed',
      modeId: 'plan',
    },
  } as never)
  assert.equal(entry.meta?.planMode, true)
  assert.equal(entry.meta?.modeId, 'plan')

  SS.storePatchMeta('hub_1', 'ses_1', { planMode: false, modeId: 'code' })
  assert.equal(entry.meta?.planMode, false)
  assert.equal(entry.meta?.modeId, 'code')

  // mode_changed { planMode: false } and command_result { planMode: false } clear stale modeId: 'plan'
  SS.storeApplyFrame('hub_1', 'ses_1', {
    type: 'event',
    event: { sessionId: 'ses_1', agentPath: [], seq: 4, receivedAt: 203, kind: 'mode_changed', modeId: 'plan' },
  } as never)
  assert.equal(entry.meta?.planMode, true)
  assert.equal(entry.meta?.modeId, 'plan')

  SS.storeApplyFrame('hub_1', 'ses_1', {
    type: 'event',
    event: { sessionId: 'ses_1', agentPath: [], seq: 5, receivedAt: 204, kind: 'mode_changed', planMode: false },
  } as never)
  assert.equal(entry.meta?.planMode, false)
  assert.equal(entry.meta?.modeId, undefined)

  SS.storeApplyFrame('hub_1', 'ses_1', {
    type: 'event',
    event: { sessionId: 'ses_1', agentPath: [], seq: 6, receivedAt: 205, kind: 'command_result', command: 'plan', ok: true, planMode: true, modeId: 'plan' },
  } as never)
  assert.equal(entry.meta?.planMode, true)
  assert.equal(entry.meta?.modeId, 'plan')

  SS.storeApplyFrame('hub_1', 'ses_1', {
    type: 'event',
    event: { sessionId: 'ses_1', agentPath: [], seq: 7, receivedAt: 206, kind: 'command_result', command: 'plan', ok: true, planMode: false },
  } as never)
  assert.equal(entry.meta?.planMode, false)
  assert.equal(entry.meta?.modeId, undefined)

  // Cold entry (meta === null): root commands_updated/mode_changed & storePatchMeta buffer into pendingMeta without fabricating state: 'idle'
  const cold = SS.storeEnsure('hub_1', 'ses_cold')
  assert.equal(cold.meta, null)
  assert.equal(cold.pendingMeta, null)

  SS.storePatchMeta('hub_1', 'ses_cold', {
    commands: [{ name: 'review', description: 'Review', source: 'native' }],
    planMode: true,
    modeId: 'plan',
  })
  assert.equal(cold.meta, null)
  assert.equal(cold.pendingMeta?.planMode, true)
  assert.equal(cold.pendingMeta?.modeId, 'plan')
  assert.deepEqual(cold.pendingMeta?.commands?.map((c) => c.name), ['review'])

  const coldViewBeforeSnap = SS.storeView('hub_1', 'ses_cold')
  assert.equal(coldViewBeforeSnap?.meta, null)
  assert.equal(coldViewBeforeSnap?.pendingMeta?.planMode, true)
  assert.equal(coldViewBeforeSnap?.pendingMeta?.modeId, 'plan')

  SS.storeApplyFrame('hub_1', 'ses_cold', {
    type: 'event',
    event: {
      sessionId: 'ses_cold',
      agentPath: [],
      seq: 1,
      receivedAt: 300,
      kind: 'commands_updated',
      commands: [{ name: 'plan', description: 'Plan', source: 'native', modeAction: 'plan' }],
      modes: [{ id: 'plan', label: 'Plan' }, { id: 'code', label: 'Code' }],
    },
  } as never)
  SS.storeApplyFrame('hub_1', 'ses_cold', {
    type: 'event',
    event: { sessionId: 'ses_cold', agentPath: [], seq: 2, receivedAt: 301, kind: 'mode_changed', planMode: false },
  } as never)
  assert.equal(cold.meta, null)
  assert.equal(cold.pendingMeta?.planMode, false)
  assert.equal(cold.pendingMeta?.modeId, undefined)
  assert.deepEqual(cold.pendingMeta?.commands?.map((c) => c.name), ['plan'])

  // Once snapshot arrives, pendingMeta is merged onto snap.session (preserving real state: 'running' and pending patches)
  SS.applySnapshot(cold, {
    session: {
      id: 'ses_cold',
      agentId: 'claude',
      title: 'Running session',
      state: 'running',
      startedBy: 'you',
      writes: true,
      planMode: true,
      modeId: 'plan',
    },
    events: [],
    asOfSeq: 2,
    oldestOrderSeq: null,
    hasMoreBefore: false,
    queue: null,
  } as never)
  assert.equal(cold.pendingMeta, null)
  assert.equal(cold.meta?.state, 'running')
  assert.equal(cold.meta?.planMode, false)
  assert.equal(cold.meta?.modeId, undefined)
  assert.deepEqual(cold.meta?.commands?.map((c) => c.name), ['plan'])
  assert.deepEqual(cold.meta?.availableModes?.map((m) => m.id), ['plan', 'code'])

  // storeSetMeta on cold entry (meta === null) with pendingMeta { planMode: false } clears stale modeId: 'plan'
  const coldMeta = SS.storeEnsure('hub_1', 'ses_cold_meta')
  SS.storePatchMeta('hub_1', 'ses_cold_meta', { planMode: false })
  assert.equal(coldMeta.meta, null)
  assert.equal(coldMeta.pendingMeta?.planMode, false)
  SS.storeSetMeta('hub_1', 'ses_cold_meta', {
    id: 'ses_cold_meta',
    agentId: 'claude',
    title: 'Cold meta',
    state: 'running',
    startedBy: 'you',
    writes: true,
    modeId: 'plan',
  })
  assert.equal(coldMeta.pendingMeta, null)
  assert.equal(coldMeta.meta?.state, 'running')
  assert.equal(coldMeta.meta?.planMode, false)
  assert.equal(coldMeta.meta?.modeId, undefined)

  // Warm entry (meta !== null): explicit storeSetMeta replaces meta cleanly without stale pendingMeta
  SS.storeSetMeta('hub_1', 'ses_cold_meta', {
    id: 'ses_cold_meta',
    agentId: 'claude',
    title: 'Cold meta',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    planMode: true,
    modeId: 'plan',
  })
  assert.equal(coldMeta.meta?.planMode, true)
  assert.equal(coldMeta.meta?.modeId, 'plan')

  // Cold entry with pendingMeta { planMode: false, modeId: 'architect' } preserves non-plan modeId
  const coldArch = SS.storeEnsure('hub_1', 'ses_cold_arch')
  SS.storePatchMeta('hub_1', 'ses_cold_arch', { planMode: false, modeId: 'architect' })
  SS.storeSetMeta('hub_1', 'ses_cold_arch', {
    id: 'ses_cold_arch',
    agentId: 'acp',
    title: 'Arch',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    planMode: true,
    modeId: 'plan',
  })
  assert.equal(coldArch.meta?.planMode, false)
  assert.equal(coldArch.meta?.modeId, 'architect')

  // resolveEffectiveModeId suppresses stale 'plan' fallback when effectiveMeta.planMode === false && modeId === undefined
  assert.equal(SS.resolveEffectiveModeId({ planMode: false, modeId: undefined }, 'plan', 'plan'), undefined)
  assert.equal(SS.resolveEffectiveModeId({ planMode: false }, undefined, 'plan'), undefined)
  assert.equal(SS.resolveEffectiveModeId({ planMode: false }, 'architect', 'plan'), 'architect')
  assert.equal(SS.resolveEffectiveModeId({ planMode: false, modeId: 'architect' }, 'plan', 'plan'), 'architect')
  assert.equal(SS.resolveEffectiveModeId({ planMode: true, modeId: 'plan' }, undefined, undefined), 'plan')
  assert.equal(SS.resolveEffectiveModeId(null, 'plan', undefined), 'plan')
  SS.__resetStore()
})

test('Feature #12: computeOnlineState handles boot, reconnect, offline, auth, and browser offline', async () => {
  const { computeOnlineState } = await loadTs<typeof import('../src/lib/connectivity.ts')>('../src/lib/connectivity.ts')
  assert.equal(computeOnlineState(true, true, 'idle'), true)
  assert.equal(computeOnlineState(true, true, 'connecting'), true)
  assert.equal(computeOnlineState(true, true, 'reconnecting'), true)
  assert.equal(computeOnlineState(true, true, 'live'), true)
  assert.equal(computeOnlineState(true, true, 'offline'), false)
  assert.equal(computeOnlineState(true, true, 'auth'), false)
  assert.equal(computeOnlineState(false, true, 'live'), false)
  assert.equal(computeOnlineState(false, false, 'idle'), false)
  assert.equal(computeOnlineState(true, false, 'offline'), true)
})

test('Feature #12: errText formats structured E_VALIDATION / E_PAYLOAD_TOO_LARGE details in en and zh', async () => {
  const { errText, formatBytes } = await loadTs<typeof import('../src/features/live/errors.ts')>('../src/features/live/errors.ts')
  const tEn = makeT(enLive)
  const tZh = makeT(zhLive)

  const htmlEn = errText(tEn, 'E_VALIDATION', { mime: 'text/html', mediaType: 'text/html', reason: 'blocked_mime' })
  const htmlZh = errText(tZh, 'E_VALIDATION', { mime: 'text/html', mediaType: 'text/html', reason: 'blocked_mime' })
  assert.match(htmlEn, /text\/html/i)
  assert.match(htmlEn, /not allowed/i)
  assert.match(htmlZh, /text\/html/)

  const unsupEn = errText(tEn, 'E_VALIDATION', { mime: 'application/x-bad', reason: 'unsupported_mime' })
  assert.match(unsupEn, /application\/x-bad/)
  assert.match(unsupEn, /not supported/i)

  const emptyEn = errText(tEn, 'E_VALIDATION', { reason: 'empty_body' })
  assert.match(emptyEn, /empty/i)

  const bigEn = errText(tEn, 'E_PAYLOAD_TOO_LARGE', { maxBytes: 25 * 1024 * 1024, sizeBytes: 26 * 1024 * 1024, reason: 'exceeds_max_bytes' })
  assert.match(bigEn, /26 MB/)
  assert.match(bigEn, /25 MB/)

  // Boundary: 25 MiB + 1 byte must never round to the same "25 MB" string as 25 MiB
  const max25 = 25 * 1024 * 1024
  const over1 = max25 + 1
  assert.equal(formatBytes(max25), '25 MB')
  assert.notEqual(formatBytes(over1), formatBytes(max25))
  const boundaryEn = errText(tEn, 'E_PAYLOAD_TOO_LARGE', { maxBytes: max25, sizeBytes: over1, reason: 'exceeds_max_bytes' })
  assert.match(boundaryEn, /25\.01 MB/)
  assert.match(boundaryEn, /\b25 MB\b/)

  assert.ok(!errText(tEn, 'E_UNAVAILABLE').includes('E_UNAVAILABLE'))
  assert.ok(!errText(tZh, 'E_UNAVAILABLE').includes('E_UNAVAILABLE'))

  const attMissingZh = errText(tZh, 'E_NOT_FOUND', { attachmentId: 'att_1', reason: 'attachment_not_found' })
  const attMissingEn = errText(tEn, 'E_NOT_FOUND', { attachmentId: 'att_1', reason: 'attachment_not_found' })
  assert.match(attMissingZh, /保留期|清理/)
  assert.match(attMissingEn, /retention|cleaned/i)
})

test('Feature #12: draftBlobStore & draft persistence helpers preserve images, strip blob: URLs, and normalize uploading -> error', async () => {
  const store = await loadTs<typeof import('../src/features/chat/draftBlobStore.ts')>('../src/features/chat/draftBlobStore.ts')
  const runs = await loadTs<typeof import('../src/features/chat/useChatRuns.ts')>('../src/features/chat/useChatRuns.ts')

  await store.__clearDraftBlobStore()
  const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' })
  await store.saveDraftBlob('at_1', { blob, kind: 'image', name: 'retry.png', mediaType: 'image/png' })
  const loaded = await store.loadDraftBlob('at_1')
  assert.ok(loaded)
  assert.equal(loaded.name, 'retry.png')
  assert.equal(loaded.kind, 'image')
  assert.equal(loaded.blob.size, 4)

  await store.deleteDraftBlob('at_1')
  assert.equal(await store.loadDraftBlob('at_1'), undefined)

  const serialized = runs.serializeDraftForStorage({
    text: 'draft',
    attachments: [
      { id: 'at_1', name: 'retry.png', kind: 'image', mediaType: 'image/png', size: 120, preview: 'blob:http://localhost/123', status: 'error', error: 'fail' },
      { id: 'at_2', name: 'inflight.png', kind: 'image', mediaType: 'image/png', size: 50, preview: 'blob:http://localhost/456', status: 'uploading', progress: 40 },
    ],
  })
  assert.equal(serialized.attachments.length, 2)
  assert.equal(serialized.attachments[0]!.preview, undefined)
  assert.equal(serialized.attachments[0]!.status, 'error')

  const normalized = runs.normalizeLoadedDraft(serialized)
  assert.equal(normalized.attachments[0]!.status, 'error')
  assert.equal(normalized.attachments[1]!.status, 'error')
  assert.equal(normalized.attachments[1]!.progress, undefined)
})

test('Feature #11 & #12: en/zh i18n keys for chat.ts and live.ts are 1:1 symmetric', () => {
  assert.deepEqual(Object.keys(enChat).sort(), Object.keys(zhChat).sort())
  assert.deepEqual(Object.keys(enLive).sort(), Object.keys(zhLive).sort())
})

test('Unified composer modeControl deduplicates Plan Mode and resolves native defaults for Claude, Codex, DSH/Super Agent, and ACP', async () => {
  const mc = await loadTs<typeof import('../src/features/chat/modeControl.ts')>('../src/features/chat/modeControl.ts')

  const claudeModes = [
    { id: 'default', label: 'Ask before edits' },
    { id: 'acceptEdits', label: 'Accept edits' },
    { id: 'plan', label: 'Plan Mode' },
    { id: 'bypassPermissions', label: 'Bypass permissions' },
  ]
  const dshModes = [
    { id: 'read-only', label: 'read-only' },
    { id: 'workspace-write', label: 'workspace-write' },
    { id: 'danger-full-access', label: 'danger-full-access' },
    { id: 'plan', label: 'Plan' },
  ]
  const acpNoPlan = [
    { id: 'code', label: 'Code' },
    { id: 'ask', label: 'Ask' },
  ]

  // 1. Claude with modes containing plan -> NEVER renders standalone planToggle; defaults to full access (bypassPermissions)
  const claudeDefault = mc.resolveComposerModeState({ hasRuntime: true, modes: claudeModes, planActive: false, showPlanControl: true })
  assert.equal(claudeDefault.hasModes, true)
  assert.equal(claudeDefault.modesIncludePlan, true)
  assert.equal(claudeDefault.activeModeId, 'bypassPermissions')
  assert.equal(claudeDefault.showStandalonePlanToggle, false)

  // 2. Plan active overrides activeModeId to 'plan' while keeping single control
  const claudePlan = mc.resolveComposerModeState({ hasRuntime: true, modes: claudeModes, modeId: 'acceptEdits', planActive: true, showPlanControl: true })
  assert.equal(claudePlan.activeModeId, 'plan')
  assert.equal(claudePlan.showStandalonePlanToggle, false)

  // 3. DSH / Codex / Super Agent defaults to full access (danger-full-access)
  const dshDefault = mc.resolveComposerModeState({ hasRuntime: true, modes: dshModes, planActive: false, showPlanControl: true })
  assert.equal(dshDefault.activeModeId, 'danger-full-access')
  assert.equal(dshDefault.showStandalonePlanToggle, false)

  // 4. ACP without 'plan' in modes still permits standalone planToggle if supportsPlan is true
  const acpView = mc.resolveComposerModeState({ hasRuntime: true, modes: acpNoPlan, planActive: false, showPlanControl: true })
  assert.equal(acpView.hasModes, true)
  assert.equal(acpView.modesIncludePlan, false)
  assert.equal(acpView.activeModeId, 'code')
  assert.equal(acpView.showStandalonePlanToggle, true)

  // 5. No modes yet (cold/offline) -> falls back to standalone planToggle cleanly
  const coldView = mc.resolveComposerModeState({ hasRuntime: true, modes: [], planActive: false, showPlanControl: true })
  assert.equal(coldView.hasModes, false)
  assert.equal(coldView.showStandalonePlanToggle, true)

  // 6. Localized label resolution distinguishes Claude 'Ask before edits' vs generic 'Default'
  const tZh = (k: string) => zhChat[k] ?? k
  const tEn = (k: string) => enChat[k] ?? k
  assert.equal(mc.resolveModeLabel({ id: 'default', label: 'Ask before edits' }, tZh), '询问批准')
  assert.equal(mc.resolveModeLabel({ id: 'default', label: 'Default' }, tZh), '默认模式')
  assert.equal(mc.resolveModeLabel({ id: 'workspace-write', label: 'workspace-write' }, tZh), '工作区可写')
  assert.equal(mc.resolveModeLabel({ id: 'danger-full-access', label: 'danger-full-access' }, tEn), 'Full access')
  assert.equal(mc.resolveModeLabel({ id: 'plan', label: 'Plan Mode' }, tEn), 'Plan mode')
  assert.equal(mc.resolveModeLabel({ id: 'custom_x', label: 'Custom X' }, tZh), 'Custom X')

  // 7. Draft permission tier derivation preserves write lease on plan toggle
  assert.equal(mc.derivePermissionTierFromModeId('read-only', 'write'), 'read')
  assert.equal(mc.derivePermissionTierFromModeId('danger-full-access', 'write'), 'full')
  assert.equal(mc.derivePermissionTierFromModeId('bypassPermissions', 'write'), 'full')
  assert.equal(mc.derivePermissionTierFromModeId('bypass', 'write'), 'full')
  assert.equal(mc.derivePermissionTierFromModeId('workspace-write', 'read'), 'write')
  assert.equal(mc.derivePermissionTierFromModeId('accept-edits', 'read'), 'write')
  assert.equal(mc.derivePermissionTierFromModeId('plan', 'write'), 'write')

  // 8. Antigravity & Orca ACP modes (default / accept-edits / auto / plan / turbo) collapse cleanly into one ModePicker and default to turbo
  const agyModes = [
    { id: 'default', label: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
    { id: 'accept-edits', label: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
    { id: 'auto', label: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
    { id: 'plan', label: 'Plan', description: 'Plan carefully before executing a task.' },
    { id: 'turbo', label: 'Turbo', description: 'Run all commands without restrictions.' },
  ]
  const agyView = mc.resolveComposerModeState({ hasRuntime: true, modes: agyModes, planActive: false, showPlanControl: true })
  assert.equal(agyView.hasModes, true)
  assert.equal(agyView.modesIncludePlan, true)
  assert.equal(agyView.activeModeId, 'turbo')
  assert.equal(agyView.showStandalonePlanToggle, false)
  assert.equal(mc.derivePermissionTierFromModeId('turbo', 'read'), 'full')
  assert.equal(mc.modeToneOf('turbo'), 'danger')
  assert.equal(mc.resolveModeLabel(agyModes[0]!, tZh), '询问批准')
  assert.equal(mc.resolveModeLabel(agyModes[1]!, tZh), '自动接受编辑')
  assert.equal(mc.resolveModeLabel(agyModes[2]!, tZh), '自动审查')
  assert.equal(mc.resolveModeLabel(agyModes[3]!, tZh), '计划模式')
  assert.equal(mc.resolveModeLabel(agyModes[4]!, tEn), 'Turbo (Full access)')

  // 9. permissionEngineOf resolves ACP dialect agents (Antigravity, Cursor, CodeBuddy, Gemini) instead of collapsing to generic 'acp'
  const pl = await import(new URL('../src/features/chat/permissionLabel.ts', import.meta.url).href)
  assert.equal(pl.permissionEngineOf({ id: 'acp-antigravity', name: 'Antigravity', engine: { runtime: 'acp' } }), 'antigravity')
  assert.equal(pl.permissionEngineOf({ id: 'acp-gemini', name: 'Gemini CLI', engine: { runtime: 'acp' } }), 'gemini')
  assert.equal(pl.permissionEngineOf({ id: 'acp-other', name: 'Custom ACP', engine: { runtime: 'acp' } }), undefined)
  assert.equal(pl.permissionEngineOf({ id: 'dev:cursor', name: 'Cursor Agent', runtime: 'acp:cursor', kind: 'cli' }), 'cursor')
  assert.equal(pl.permissionEngineOf({ id: 'dev:antigravity', name: 'Antigravity', runtime: 'acp:antigravity', kind: 'cli' }), 'antigravity')
  assert.equal(pl.permissionEngineOf({ id: 'dev:codebuddy', name: 'CodeBuddy', runtime: 'acp:codebuddy', kind: 'cli' }), 'codebuddy')
  assert.equal(pl.permissionView({ engine: 'acp:cursor', tier: 'full' }).nativeMode, 'yolo')
  assert.equal(pl.permissionView({ engine: 'acp:cursor', tier: 'write' }).nativeMode, 'agent')
  assert.equal(pl.permissionView({ engine: 'acp:cursor', tier: 'read' }).nativeMode, 'plan')

  // 10. Cursor native modes (`ask` Q&A, `plan`, `agent`, `yolo`) resolve cleanly in modeControl
  const cursorModes = [
    { id: 'ask', label: 'Ask', description: 'Q&A mode - no edits or command execution' },
    { id: 'plan', label: 'Plan', description: 'Read-only mode for planning and designing before implementation' },
    { id: 'agent', label: 'Agent', description: 'Full agent capabilities with tool access' },
    { id: 'yolo', label: 'Full Access', description: 'Run tools and commands without approval prompts.' },
  ]
  assert.equal(mc.resolveModeLabel(cursorModes[0]!, tZh), '问答模式')
  assert.equal(mc.resolveModeLabel(cursorModes[2]!, tZh), '代理模式')
  assert.equal(mc.resolveModeLabel(cursorModes[2]!, tEn), 'Agent')
  const cursorFull = mc.resolveComposerModeState({ hasRuntime: true, modes: cursorModes, planActive: false, showPlanControl: true, permissionTier: 'full', engine: 'cursor' })
  assert.equal(cursorFull.activeModeId, 'yolo')
  const cursorWrite = mc.resolveComposerModeState({ hasRuntime: true, modes: cursorModes, planActive: false, showPlanControl: true, permissionTier: 'write', engine: 'cursor' })
  assert.equal(cursorWrite.activeModeId, 'agent')
})

test('Chat image attachment helpers: MIME inference, SVG safety, clipboard items fallback, and clear error limits', async () => {
  const att = await loadTs<typeof import('../src/lib/api/attachments.ts')>('../src/lib/api/attachments.ts')
  const { errText } = await loadTs<typeof import('../src/features/live/errors.ts')>('../src/features/live/errors.ts')

  // Empty / generic MIME falls back safely by image extension
  assert.equal(att.inferAttachmentMediaType({ type: '', name: 'IMG_001.JPG' }), 'image/jpeg')
  assert.equal(att.inferAttachmentMediaType({ type: 'application/octet-stream', name: 'shot.avif' }), 'image/avif')
  assert.equal(att.inferAttachmentMediaType({ type: 'image/png; charset=utf-8', name: 'a.png' }), 'image/png')
  assert.equal(att.inferAttachmentMediaType({ type: '', name: 'notes.txt' }), 'application/octet-stream')

  assert.equal(att.isImageFile({ type: '', name: 'photo.heic' }), true)
  assert.equal(att.isImageFile({ type: 'image/webp', name: '' }), true)
  assert.equal(att.isImageFile({ type: 'text/plain', name: 'readme.txt' }), false)

  // isImageAttachment recognizes inferred images and excludes SVG from inline <img> rendering
  assert.equal(att.isImageAttachment({ kind: 'file', mediaType: 'image/jpeg', name: 'photo.jpg' }), true)
  assert.equal(att.isImageAttachment({ kind: 'file', mediaType: '', name: 'photo.png' }), true)
  assert.equal(att.isImageAttachment({ kind: 'image', mediaType: 'image/svg+xml', name: 'icon.svg' }), false)
  assert.equal(att.isImageAttachment({ kind: 'file', mediaType: 'text/plain', name: 'a.txt' }), false)

  // Nameless pasted/mobile images get deterministic extension-bearing filenames
  assert.equal(att.normalizeAttachmentName('', 'image/png', 'image'), 'image.png')
  assert.equal(att.normalizeAttachmentName('   ', 'image/jpeg', 'image'), 'image.jpg')
  assert.equal(att.normalizeAttachmentName('shot.webp', 'image/webp', 'image'), 'shot.webp')

  // Clipboard / DnD extraction falls back to DataTransfer.items when files is empty
  const fakeImg = new File([new Uint8Array([137, 80, 78, 71])], 'clip.png', { type: 'image/png' })
  const fromItems = att.extractFilesFromDataTransfer({
    files: [] as unknown as FileList,
    items: [
      { kind: 'string', getAsFile: () => null },
      { kind: 'file', getAsFile: () => fakeImg },
    ] as unknown as DataTransferItemList,
  } as DataTransfer)
  assert.equal(fromItems.length, 1)
  assert.equal(fromItems[0]!.name, 'clip.png')

  // Clear size & format limits in both en and zh
  const tEnChat = makeT(enChat)
  const tZhChat = makeT(zhChat)
  const tEnLive = makeT(enLive)
  const tZhLive = makeT(zhLive)

  assert.match(tEnChat('cx.att.tooBig', { name: 'big.png', max: '10 MB' }), /big\.png.*10 MB/i)
  assert.match(tZhChat('cx.att.tooBig', { name: 'big.png', max: '10 MB' }), /big\.png.*10 MB/)
  assert.match(errText(tEnLive, 'E_PAYLOAD_TOO_LARGE'), /10 MB/i)
  assert.match(errText(tZhLive, 'E_PAYLOAD_TOO_LARGE'), /10 MB/)
  assert.match(errText(tEnLive, 'E_VALIDATION', { mime: 'image/svg+xml', reason: 'blocked_mime' }), /PNG\/JPG\/WebP/i)
  assert.match(errText(tZhLive, 'E_VALIDATION', { mime: 'image/svg+xml', reason: 'blocked_mime' }), /PNG\/JPG\/WebP/)
})
