import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error production runtime is plain ESM
import { ANYWHERE_MCP_TOOL, DEFAULT_BOT_ROLE, MONITOR_BOT_NAME, PROJECT_BOT_BRIEF, PROJECT_BOT_ROLE, REPORTER_BOT_NAME, applyBotContractSection, closePinnedWorkerSession, createMonitorWorkerSession, ensureBotTools, ensureMonitorBot, ensureReporterBot, fetchBotOrg, fetchProjectBots, isLegacyChiefInstructions, isProjectBot, makeCreateBot, planBotAgentSync, provisionProjectBot, provisionProjectBotToken, reconcileSubordinateBotInstructions, rememberClosedBinding, removeMissingBotAgents, resolveOpenBot, runBotAgentSync, selectBot, selectMonitorWorkerBot, selectReporterWorkerBot, shouldUseReporterWorker } from '../runtime/bot-host.mjs'
// @ts-expect-error production runtime is plain ESM
import { MONITOR_MCP_TOOL } from '../runtime/monitor-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { enforceProjectBotPolicy } from '../runtime/project-bot-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { projectBotContract } from '../runtime/platform-prompt.mjs'

/** Fresh per-test DS-Bot state view: the Chief plus two user Bots (one with an earlier part). */
const bots = () => [
  { id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' },
  { id: 'bot-1', name: 'Researcher', role: DEFAULT_BOT_ROLE, sessionId: 'sess-1', parts: ['part-1'], model: 'deepseek-official/deepseek-flash', effort: 'high' },
  { id: 'bot-2', name: 'Writer', role: DEFAULT_BOT_ROLE, sessionId: 'sess-2', parts: [] },
  // Not a platform Bot (created by the old per-session helper or in DS-Bot's own UI): never advertised as an agent.
  { id: 'legacy-bot', name: 'AnywhereAI DSH', role: 'Device Agent', sessionId: 'sess-legacy' },
]

test('bot.create sends the DS-Bot create-bot parameters and answers with the new Bot identity', async () => {
  const calls: Array<{ endpoint: string; payload: any }> = []
  const mounted: string[] = []
  const refreshes: number[] = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    return endpoint === 'create-bot' ? { id: 'bot-9', name: 'Researcher', model: 'deepseek-official/deepseek-v4-pro', effort: 'high', sessionId: 'sess-9' } : true
  }
  const createBot = makeCreateBot({ api, ensureBotTools: async (bot: any) => { mounted.push(bot.id) }, refresh: () => { refreshes.push(1) }, provider: 'deepseek-official', defaultModel: 'deepseek-flash', platformInstructions: '平台通用指令', workDir: '/tmp/workspace' })
  const out = await createBot({ name: 'Researcher', role: '文献综述', instructions: '只做文献综述', model: 'deepseek-v4-pro', effort: 'high', color: '#123456' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.endpoint, 'create-bot')
  assert.deepEqual(calls[0]!.payload, {
    name: 'Researcher',
    role: DEFAULT_BOT_ROLE,
    brief: '文献综述',
    color: '#123456',
    instructions: '平台通用指令\n\n职责：文献综述\n\n只做文献综述',
    model: 'deepseek-official/deepseek-v4-pro',
    effort: 'high',
    workDir: '/tmp/workspace',
  }, 'the create-bot payload carries the platform role, merged instructions, provider-qualified model and the runtime workDir')
  assert.deepEqual(mounted, ['bot-9'], 'the new Bot gets the platform MCP tools before the call returns')
  assert.equal(refreshes.length, 1, 'the host refreshes runtime-state once after the mount')
  assert.deepEqual(out, { botId: 'bot-9', agentId: 'bot-9', name: 'Researcher', model: 'deepseek-v4-pro', effort: 'high', sessionId: 'sess-9' })
  // A request with only a name inherits the platform role/instructions/default model and passes no effort/color.
  await createBot({ name: 'Defaulted' })
  const payload = calls[1]!.payload
  assert.equal(payload.role, DEFAULT_BOT_ROLE)
  assert.equal(payload.model, 'deepseek-official/deepseek-flash')
  assert.equal(payload.instructions, '平台通用指令')
  assert.equal('effort' in payload, false)
  assert.equal('color' in payload, false)
})

test('open binds an explicit Bot by botId or by an engineRef hitting its id/sessionId/parts', async () => {
  const list = bots()
  const calls: Array<{ endpoint: string; payload: any }> = []
  const api = async (endpoint: string, payload: any = {}) => { calls.push({ endpoint, payload }); return endpoint === 'state' ? { bots: list } : true }
  const deps = { api, chief: list[0], role: 'chief', provider: 'deepseek-official', defaultModel: 'deepseek-flash', platformInstructions: '通用' }
  assert.equal((await resolveOpenBot({ ...deps, p: { botId: 'bot-1' }, needsState: true })).id, 'bot-1')
  assert.equal((await resolveOpenBot({ ...deps, p: { engineRef: 'sess-1' }, needsState: true })).id, 'bot-1', 'a native session id binds to its Bot')
  assert.equal((await resolveOpenBot({ ...deps, p: { engineRef: 'part-1' }, needsState: true })).id, 'bot-1', 'an earlier part binds to its Bot')
  assert.equal((await resolveOpenBot({ ...deps, p: { engineRef: 'bot-2' }, needsState: true })).id, 'bot-2')
  assert.equal(calls.filter(c => c.endpoint === 'create-bot').length, 0, 'a live Bot is bound, never recreated')
  // No Bot named: the Chief keeps the existing behaviour and no state call is needed.
  const before = calls.length
  assert.equal((await resolveOpenBot({ ...deps, p: {}, needsState: false })).id, 'chief-bot')
  assert.equal(calls.length, before)
  // A stale ref falls back to the Chief instead of spawning a Bot nobody asked for.
  assert.equal((await resolveOpenBot({ ...deps, p: { botId: 'deleted-bot' }, needsState: true })).id, 'chief-bot')
  assert.equal(calls.filter(c => c.endpoint === 'create-bot').length, 0)
})

test('a model/effort carried by open is applied to the bound Bot settings, not to the Chief', async () => {
  const list = bots()
  const calls: Array<{ endpoint: string; payload: any }> = []
  const api = async (endpoint: string, payload: any = {}) => { calls.push({ endpoint, payload }); return endpoint === 'state' ? { bots: list } : true }
  const bot = await resolveOpenBot({ api, p: { botId: 'bot-2', model: 'deepseek-v4-pro', effort: 'max' }, chief: list[0], role: 'chief', needsState: true, provider: 'deepseek-official', defaultModel: 'deepseek-flash' })
  const update = calls.find(c => c.endpoint === 'update-bot')!
  assert.deepEqual(update.payload, { id: 'bot-2', model: 'deepseek-official/deepseek-v4-pro', effort: 'max' })
  assert.equal(bot.model, 'deepseek-official/deepseek-v4-pro')
  assert.equal(bot.effort, 'max')
})

test('models/configure target the named Bot, then the session binding, then the Chief', () => {
  const list = bots()
  const chief = list[0]
  assert.equal(selectBot({ bots: list, chief, botId: 'bot-2' }).id, 'bot-2')
  assert.equal(selectBot({ bots: list, chief, engineRef: 'sess-1' }).id, 'bot-1', 'engineRef resolves to its Bot for catalog/configure')
  assert.equal(selectBot({ bots: list, chief, binding: { botId: 'bot-1' } }).id, 'bot-1', 'an unnamed command keeps the session binding')
  assert.equal(selectBot({ bots: list, chief, botId: 'bot-2', binding: { botId: 'bot-1' } }).id, 'bot-2', 'an explicit botId wins over the binding')
  assert.equal(selectBot({ bots: list, chief }).id, 'chief-bot')
  assert.equal(selectBot({ bots: { a: list[1] }, chief, botId: 'bot-1' }).id, 'bot-1', 'the stored id -> Bot map shape is accepted')
  assert.equal(selectBot({ bots: list, chief, botId: 'gone', binding: { botId: 'bot-1' } }).id, 'bot-1', 'an unknown ref falls back to the binding')
  assert.equal(selectBot({ bots: list, chief, botId: 'gone' }).id, 'chief-bot')
})

test('ensureBotTools mounts the Anywhere MCP server once per Bot agent scope', async () => {
  const attempts: Array<{ agent: string; config: any }> = []
  const mounted = new Set<string>()
  const agents = new Map<string, any>([['bot-1', {}], ['sess-2', {}]])
  const sessionController = {
    async resolveAgent(id: string) {
      const agent = agents.get(id)
      if (agent === undefined) throw new Error('E_DSH_SESSION_NOT_FOUND')
      agent.ctx = {
        get: () => ({ definitions: () => mounted.has(id) ? [{ name: ANYWHERE_MCP_TOOL }] : [] }),
        plugin: (_plugin: any, config: any) => ({ await: async () => { attempts.push({ agent: id, config }); mounted.add(id) } }),
      }
      return { agent }
    },
  }
  const mcpClient = { name: 'fake-anywhere-mcp-client' }
  const config = { transport: 'streamable-http', serverName: 'anywhere', url: 'http://hub/api/v1/mcp' }
  const first = await ensureBotTools({ sessionController, mcpClient, bot: { id: 'bot-1' }, config })
  assert.deepEqual(first.toolNames, [ANYWHERE_MCP_TOOL])
  assert.equal(attempts.length, 1)
  assert.deepEqual(attempts[0]!.config, config, 'the mount uses the host Anywhere MCP configuration')
  await ensureBotTools({ sessionController, mcpClient, bot: { id: 'bot-1' }, config })
  assert.equal(attempts.length, 1, 'an agent that already publishes the platform tools is left alone')
  await ensureBotTools({ sessionController, mcpClient, bot: { id: 'bot-2', sessionId: 'sess-2' }, config })
  assert.equal(attempts.length, 2, 'every Bot has its own agent scope and its own mount')
  assert.equal(attempts[1]!.agent, 'sess-2', 'a Bot is resolved by its live chat session, its id only as the fallback')
  await assert.rejects(ensureBotTools({ sessionController, mcpClient, bot: { id: 'missing' }, config }), /E_DSH_SESSION_NOT_FOUND/)

  const failingController = {
    async resolveAgent(id: string) {
      return { error: Object.assign(new Error(`resume failed for session "${id}": SessionFormatError`), { code: 'gateway/internal' }) }
    },
  }
  await assert.rejects(
    ensureBotTools({ sessionController: failingController, mcpClient, bot: { id: 'bot-bad', sessionId: 'sess-bad' }, config }),
    (err: any) => err instanceof Error
      && err.code === 'E_AGENT_UNAVAILABLE'
      && /E_BOT_AGENT_UNAVAILABLE/.test(err.message)
      && /SessionFormatError/.test(err.message)
      && err.details?.sessionId === 'sess-bad'
      && err.details?.causeCode === 'gateway/internal',
  )
})

test('runtime-state Bot sync adds each server Bot once, skips the Chief and renames in place', () => {
  const chief = { id: 'chief', name: 'Anywhere', kind: 'super' }
  const agents: any[] = [chief]
  const list = bots()
  const added: any[] = []
  const sync = (next: any[]) => runBotAgentSync({
    agents,
    bots: next,
    addAgent: (spec: any) => { const agent = { id: spec.id, name: spec.name, kind: 'server-bot' }; added.push(agent); return agent },
    renameAgent: (agent: any, name: string) => { agent.name = name },
  })
  assert.equal(sync(list), true)
  assert.deepEqual(agents.map(a => a.id), ['chief', 'bot-1', 'bot-2'], 'each Bot becomes one server-bot agent; the Chief is never duplicated')
  assert.deepEqual(added.map(a => a.id), ['bot-1', 'bot-2'])
  assert.equal(sync(list), false, 'the same snapshot is a no-op (no duplicate agents, no refresh)')
  assert.equal(added.length, 2)
  const renamed = list.map(bot => bot.id === 'bot-2' ? { ...bot, name: 'Writer Pro' } : bot)
  assert.equal(sync(renamed), true)
  assert.equal(agents.find(a => a.id === 'bot-2')!.name, 'Writer Pro')
  assert.equal(sync(renamed), false)
  // A snapshot that repeats one id adds it once; the stored id -> Bot map shape is tolerated too.
  const plan = planBotAgentSync({ agents: [], bots: { a: { id: 'bot-4', name: 'A', role: DEFAULT_BOT_ROLE }, b: { id: 'bot-4', name: 'A', role: DEFAULT_BOT_ROLE } } })
  assert.deepEqual(plan.add.map((a: any) => a.id), ['bot-4'])
  assert.deepEqual(plan.rename, [])
})


test('removeMissingBotAgents drops deleted server Bots but keeps the chief and CLI agents', () => {
  const agents = [
    { id: 'chief', kind: 'super', name: 'Anywhere' },
    { id: 'cli-1', kind: 'cli', name: 'Claude Code' },
    { id: 'bot-1', kind: 'server-bot', name: 'Keep' },
    { id: 'bot-2', kind: 'server-bot', name: 'Delete' },
  ]
  const changed = removeMissingBotAgents({ agents, bots: [{ id: 'chief-bot', name: 'Anywhere' }, { id: 'bot-1', name: 'Keep' }] })
  assert.equal(changed, true)
  assert.deepEqual(agents.map(a => a.id), ['chief', 'cli-1', 'bot-1'])
  assert.equal(removeMissingBotAgents({ agents, bots: [{ id: 'chief-bot', name: 'Anywhere' }, { id: 'bot-1', name: 'Keep' }] }), false, 'a second pass is a no-op')
})

test('ensureMonitorBot creates 监控员 once, reuses it on restart, and fetches its restricted hub token', async () => {
  const stored: any[] = [{ id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' }]
  const calls: Array<{ endpoint: string; payload: any }> = []
  const hubCalls: Array<{ url: string; body: any; auth: string }> = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'state') return { bots: stored }
    if (endpoint === 'create-bot') {
      const created = { id: 'bot-mon-1', sessionId: 'sess-mon-1', ...payload }
      stored.push(created)
      return created
    }
    return true
  }
  const fetchImpl = async (url: string, init: any) => {
    hubCalls.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization })
    return { ok: true, json: async () => ({ agentId: 'bot-mon-1', token: 'aat_monitor_restricted' }) }
  }
  const first = await ensureMonitorBot({
    api, provider: 'deepseek-official', defaultModel: 'deepseek-flash',
    monitorInstructions: '只读监控指令', workDir: '/tmp/ws',
    hubUrl: 'http://127.0.0.1:8787/', chiefToken: 'aat_chief_main', fetchImpl: fetchImpl as any,
  })
  assert.equal(first.monitorAgentId, 'bot-mon-1')
  assert.equal(first.monitorToken, 'aat_monitor_restricted')
  assert.equal(first.bot.name, MONITOR_BOT_NAME)
  assert.equal(first.bot.role, DEFAULT_BOT_ROLE)
  assert.equal(hubCalls.length, 1)
  assert.equal(hubCalls[0]!.url, 'http://127.0.0.1:8787/api/v1/chief/monitor-bot')
  assert.deepEqual(hubCalls[0]!.body, { agentId: 'bot-mon-1' })

  // Restart: existing `监控员` is reused without calling create-bot again
  const createCountBefore = calls.filter(c => c.endpoint === 'create-bot').length
  const second = await ensureMonitorBot({
    api, provider: 'deepseek-official', defaultModel: 'deepseek-flash',
    monitorInstructions: '只读监控指令', workDir: '/tmp/ws',
    hubUrl: 'http://127.0.0.1:8787', chiefToken: 'aat_chief_main', fetchImpl: fetchImpl as any,
  })
  assert.equal(second.monitorAgentId, 'bot-mon-1')
  assert.equal(calls.filter(c => c.endpoint === 'create-bot').length, createCountBefore)
})

test('ensureReporterBot syncs updated role instructions on restart for an existing 报告员 bot', async () => {
  const stored: any[] = [
    { id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' },
    { id: 'bot-rep-1', name: REPORTER_BOT_NAME, role: DEFAULT_BOT_ROLE, sessionId: 'sess-rep-1', model: 'deepseek-official/deepseek-flash', instructions: '旧版长文指令' },
  ]
  const calls: Array<{ endpoint: string; payload: any }> = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'state') return { bots: stored }
    return true
  }
  const fetchImpl = async () => ({ ok: true, json: async () => ({ agentId: 'bot-rep-1', token: 'aat_reporter_restricted' }) })
  const res = await ensureReporterBot({
    api, provider: 'deepseek-official', defaultModel: 'deepseek-flash',
    reporterInstructions: '新版简洁简报指令', workDir: '/tmp/vault',
    hubUrl: 'http://127.0.0.1:8787', chiefToken: 'aat_chief_main', fetchImpl: fetchImpl as any,
  })
  assert.equal(res.reporterAgentId, 'bot-rep-1')
  const updates = calls.filter(c => c.endpoint === 'update-bot')
  assert.equal(updates.length, 1)
  assert.equal(updates[0]!.payload.id, 'bot-rep-1')
  assert.match(updates[0]!.payload.instructions, /新版简洁简报指令/)
  assert.match(updates[0]!.payload.instructions, /职责：定期报告员/)
})

// ── worker sessions (monitor worker round) ─────────────────────────────────────────────────────────────────────
test('a worker open selects the monitor Bot and starts an isolated native session with the platform tools mounted on it', async () => {
  const list = [
    { id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' },
    { id: 'bot-mon', name: MONITOR_BOT_NAME, role: DEFAULT_BOT_ROLE, sessionId: 'main-native' },
    { id: 'bot-1', name: 'Researcher', role: DEFAULT_BOT_ROLE, sessionId: 'sess-1' },
  ]
  assert.equal(selectMonitorWorkerBot({ bots: list, botId: 'bot-mon' })?.id, 'bot-mon', 'an explicit botId wins')
  assert.equal(selectMonitorWorkerBot({ bots: list, monitorAgentId: 'bot-mon' })?.id, 'bot-mon', 'the configured monitor id is next')
  assert.equal(selectMonitorWorkerBot({ bots: list })?.id, 'bot-mon', 'the built-in 监控员 Bot is the fallback')
  assert.equal(selectMonitorWorkerBot({ bots: list, monitorName: 'Nope' }), undefined, 'no monitor Bot => no worker session')
  assert.equal(selectMonitorWorkerBot({ bots: list, botId: 'missing-bot', monitorAgentId: 'missing-mon' })?.id, 'bot-mon', 'unknown ids fall back to the built-in 监控员 Bot')
  // An explicit botId that names a live Bot is honoured (the hub already restricts worker opens to server-bots).
  assert.equal(selectMonitorWorkerBot({ bots: list, botId: 'bot-1', monitorName: 'Nope' })?.id, 'bot-1')

  const created: any[] = [], renames: any[] = [], mounts: any[] = []
  const controller = {
    async create(request: any) { created.push(request); return { sessionId: 'native-worker-1' } },
    async resolveAgent(id: string) { return { agent: { id, session: { id } } } },
  }
  const sessionTitle = { rename(session: any, title: string) { renames.push({ session, title }) } }
  const config = { transport: 'streamable-http', serverName: 'anywhere' }
  const out = await createMonitorWorkerSession({
    controller, sessionTitle, bot: { id: 'bot-mon', sessionId: 'main-native' }, title: '监控窗口 12345678', cwd: '/tmp/ws',
    mcpClient: {}, config, requiredTool: MONITOR_MCP_TOOL,
    mountTools: async (deps: any) => { mounts.push(deps); return { agent: { ctx: {} } } },
  })
  assert.deepEqual(created, [{ cwd: '/tmp/ws' }], 'the isolated native session is created in the window cwd')
  assert.deepEqual(renames.map((r) => r.title), ['监控窗口 12345678'], 'the window title is applied (best effort)')
  assert.equal(mounts.length, 1)
  assert.equal(mounts[0].bot.sessionId, 'native-worker-1', 'the platform tools mount on the NEW native session, not the permanent one')
  assert.equal(mounts[0].config, config)
  assert.equal(mounts[0].requiredTool, MONITOR_MCP_TOOL)
  assert.equal(out.sessionId, 'native-worker-1'); assert.equal(out.botId, 'bot-mon'); assert.ok(out.agent)
})

test('a worker session provisions its restricted monitor token first and never runs without it', async () => {
  const mounts: any[] = [], provisioned: string[] = [], archived: string[] = []
  const controller = { async create() { return { sessionId: 'native-w2' } }, async resolveAgent() { return { agent: { session: {} } } } }
  const base = {
    controller, sessionTitle: undefined, bot: { id: 'bot-mon', sessionId: 'main-native' }, title: 't', cwd: '/tmp/ws',
    mcpClient: {}, requiredTool: MONITOR_MCP_TOOL, mountTools: async (deps: any) => { mounts.push(deps); return { agent: {} } },
    workspaceRegistry: { async archiveSession(id: string) { archived.push(id) } },
  }
  const out = await createMonitorWorkerSession({
    ...base, config: undefined,
    provisionToken: async (agentId: string) => { provisioned.push(agentId); return { transport: 'streamable-http', headers: { authorization: 'Bearer aat_monitor' } } },
  })
  assert.deepEqual(provisioned, ['bot-mon'], 'the host mints the monitor token when it booted without one')
  assert.equal(mounts[0].config.headers.authorization, 'Bearer aat_monitor')
  assert.equal(out.sessionId, 'native-w2')

  // No config and no token => E_DSH_MONITOR_POLICY, and the half-created native session is archived, not orphaned.
  await assert.rejects(
    createMonitorWorkerSession({ ...base, config: undefined, provisionToken: async () => undefined }),
    (e: any) => e.code === 'E_DSH_MONITOR_POLICY',
  )
  assert.deepEqual(archived, ['native-w2'], 'a session that cannot get its monitor tools is archived')
})

test('stopping a pinned worker archives its native session and leaves a closed E_SESSION_ARCHIVED tombstone', async () => {
  const archived: string[] = []
  const registry = { async archiveSession(id: string, opts: any) { archived.push(`${id}:${String(opts?.stopActivity)}`) } }
  const pinned = { sessionId: 'native-w3', botId: 'bot-mon', pinned: true }
  await closePinnedWorkerSession({ held: pinned, workspaceRegistry: registry, controller: { async cancel() { throw new Error('archive succeeded; the fallback must not run') } } })
  assert.deepEqual(archived, ['native-w3:true'], 'the native session is archived with stopActivity')
  // Archive failure degrades to stopping the activity only; the permanent conversation is never touched.
  const cancelled: string[] = []
  await closePinnedWorkerSession({
    held: pinned, workspaceRegistry: { async archiveSession() { throw new Error('archive failed') } },
    controller: { async cancel(p: any) { cancelled.push(p.sessionId) } },
  })
  assert.deepEqual(cancelled, ['native-w3'])
  await closePinnedWorkerSession({ held: { sessionId: 'main-native', botId: 'bot-mon' }, workspaceRegistry: registry, controller: { async cancel() {} } })
  assert.deepEqual(archived, ['native-w3:true'], 'a non-pinned binding (the Bot permanent conversation) is never archived here')

  // The tombstone keeps the archived native id (so late sends fail explicitly) and the set is bounded.
  const bindings = new Map<string, any>()
  bindings.set('ses_main', { sessionId: 'main-native', botId: 'bot-mon' })
  rememberClosedBinding(bindings, 'ses_w1', pinned)
  assert.deepEqual(bindings.get('ses_w1'), { sessionId: 'native-w3', botId: 'bot-mon', pinned: true, closed: true })
  for (let i = 0; i < 600; i++) rememberClosedBinding(bindings, `ses_c${String(i)}`, { sessionId: `n${String(i)}`, botId: 'bot-mon', pinned: true })
  assert.ok(bindings.size <= 512, 'the tombstone set is capped')
  assert.ok(bindings.has('ses_main'), 'active bindings are never evicted')
  assert.ok(bindings.has('ses_c599'), 'the newest tombstone is kept')
})

test('selectReporterWorkerBot never hijacks 监控员 when both 监控员 and 报告员 exist, and ensureBotTools serializes concurrent mounts per agent', async () => {
  const list = [
    { id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' },
    { id: 'bot-mon', name: MONITOR_BOT_NAME, role: DEFAULT_BOT_ROLE, sessionId: 'mon-native' },
    { id: 'bot-rep', name: REPORTER_BOT_NAME, role: DEFAULT_BOT_ROLE, sessionId: 'rep-native' },
    { id: 'bot-user', name: 'Helper', role: DEFAULT_BOT_ROLE, sessionId: 'user-native' },
  ]
  assert.equal(selectReporterWorkerBot({ bots: list, botId: 'bot-mon', reporterAgentId: 'bot-rep' }), undefined)
  assert.equal(selectReporterWorkerBot({ bots: list, botId: 'bot-user', reporterAgentId: 'bot-rep' }), undefined)
  assert.equal(selectReporterWorkerBot({ bots: list, botId: 'bot-rep', reporterAgentId: 'bot-rep' })?.id, 'bot-rep')
  assert.equal(selectReporterWorkerBot({ bots: list, botId: REPORTER_BOT_NAME, reporterAgentId: 'bot-rep' })?.id, 'bot-rep')
  assert.equal(selectReporterWorkerBot({ bots: list, reporterAgentId: 'bot-rep' })?.id, 'bot-rep')

  // Regression: default monitor worker `open` without botId/engineRef (`requestedBotId === undefined`)
  // must NEVER match `undefined === undefined` against `reporterAgentId` or `targetReporter.sessionId`.
  const repNoSession = { id: 'bot-rep', name: REPORTER_BOT_NAME, role: DEFAULT_BOT_ROLE }
  const targetDefault = selectReporterWorkerBot({ bots: [...list.slice(0, 2), repNoSession], botId: undefined, reporterAgentId: undefined })
  assert.equal(targetDefault?.id, 'bot-rep')
  assert.equal(shouldUseReporterWorker({ requestedBotId: undefined, targetReporter: targetDefault, reporterAgentId: undefined }), false)
  assert.equal(shouldUseReporterWorker({ requestedBotId: '', targetReporter: targetDefault, reporterAgentId: '' }), false)
  assert.equal(shouldUseReporterWorker({ requestedBotId: undefined, targetReporter: list[2], reporterAgentId: undefined }), false)
  assert.equal(shouldUseReporterWorker({ requestedBotId: 'bot-rep', targetReporter: list[2], reporterAgentId: 'bot-rep' }), true)
  assert.equal(shouldUseReporterWorker({ requestedBotId: 'rep-native', targetReporter: list[2], reporterAgentId: undefined }), true)
  assert.equal(shouldUseReporterWorker({ requestedBotId: REPORTER_BOT_NAME, targetReporter: repNoSession, reporterAgentId: undefined }), true)

  // Concurrent ensureBotTools calls on the same agent serialize and mount plugin only once
  let pluginCalls = 0
  let mounted = false
  const agent = {
    id: 'chief',
    ctx: {
      get: () => ({ definitions: () => mounted ? [{ name: ANYWHERE_MCP_TOOL }] : [] }),
      plugin: () => ({
        await: async () => {
          pluginCalls += 1
          await new Promise((r) => setTimeout(r, 30))
          mounted = true
        },
      }),
    },
  }
  const sessionController = { resolveAgent: async () => ({ agent }) }
  await Promise.all([
    ensureBotTools({ sessionController, mcpClient: {}, bot: { id: 'chief' }, config: { serverName: 'anywhere' } }),
    ensureBotTools({ sessionController, mcpClient: {}, bot: { id: 'chief' }, config: { serverName: 'anywhere' } }),
  ])
  assert.equal(pluginCalls, 1)
})

test('isProjectBot, fetchProjectBots, provisionProjectBotToken, and makeCreateBot Project Bot isolation', async () => {
  assert.equal(PROJECT_BOT_BRIEF, '项目管家')
  assert.equal(PROJECT_BOT_ROLE, 'project-bot')

  assert.equal(isProjectBot({ id: 'ag_1', brief: '项目管家' }), true)
  assert.equal(isProjectBot({ id: 'ag_2', role: 'project-bot' }), true)
  assert.equal(isProjectBot({ id: 'ag_3', instructions: 'foo\n职责：项目管家\nbar' }), true)
  assert.equal(isProjectBot({ id: 'ag_4' }, new Map([['ag_4', { projectId: 'prj_1' }]])), true)
  assert.equal(isProjectBot({ botId: 'ag_4', sessionId: 's_4' }, new Map([['ag_4', { projectId: 'prj_1' }]])), true)
  assert.equal(isProjectBot({ botId: 'ag_5', botBrief: '项目管家' }), true)
  assert.equal(isProjectBot({ botId: 'ag_6', botRole: 'project-bot' }), true)
  assert.equal(isProjectBot({ botId: 'ag_7', isProjectBotHint: true }), true)
  assert.equal(isProjectBot({ id: 'ag_chief', name: 'Chief' }), false)

  // fetchProjectBots parses { projectBots } and { bots }, and degrades gracefully to undefined on 404/error
  const botsA = await fetchProjectBots({
    hubUrl: 'http://hub.local/',
    chiefToken: 'aat_chief',
    fetchImpl: (async (url: string, init: any) => {
      assert.equal(url, 'http://hub.local/api/v1/chief/project-bots')
      assert.equal(init.headers.authorization, 'Bearer aat_chief')
      return new Response(JSON.stringify({
        projectBots: [{ projectId: 'prj_1', name: 'App', slug: 'app', deviceId: 'dev_1', rootPath: '/srv/app', docPath: 'projects/app', botAgentId: 'ag_p1' }],
      }), { status: 200 })
    }) as any,
  })
  assert.equal(botsA?.length, 1)
  assert.equal(botsA?.[0]?.projectId, 'prj_1')

  const botsB = await fetchProjectBots({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    fetchImpl: (async () => new Response(JSON.stringify({
      bots: [{ projectId: 'prj_2', botAgentId: 'ag_p2', docPath: null }],
    }), { status: 200 })) as any,
  })
  assert.equal(botsB?.length, 1)
  assert.equal(botsB?.[0]?.docPath, null)

  assert.equal(await fetchProjectBots({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    fetchImpl: (async () => new Response('not found', { status: 404 })) as any,
  }), undefined)
  assert.equal(await fetchProjectBots({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    fetchImpl: (async () => { throw new Error('ECONNREFUSED') }) as any,
  }), undefined)

  // provisionProjectBot + provisionProjectBotToken
  const full = await provisionProjectBot({
    hubUrl: 'http://hub.local/',
    chiefToken: 'aat_chief',
    agentId: 'ag_p1',
    projectId: 'prj_1',
    fetchImpl: (async (url: string, init: any) => {
      assert.equal(url, 'http://hub.local/api/v1/chief/project-bot')
      assert.deepEqual(JSON.parse(init.body), { agentId: 'ag_p1', projectId: 'prj_1' })
      return new Response(JSON.stringify({ agentId: 'ag_p1', projectId: 'prj_1', token: 'aat_proj_1', tools: ['project_board'] }), { status: 200 })
    }) as any,
  })
  assert.deepEqual(full, { agentId: 'ag_p1', projectId: 'prj_1', token: 'aat_proj_1', tools: ['project_board'] })

  const tok = await provisionProjectBotToken({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    agentId: 'ag_p1',
    projectId: 'prj_1',
    fetchImpl: (async () => new Response(JSON.stringify({ token: 'aat_proj_2' }), { status: 200 })) as any,
  })
  assert.equal(tok, 'aat_proj_2')
  assert.equal(await provisionProjectBotToken({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    agentId: 'ag_p1',
    projectId: 'prj_1',
    fetchImpl: (async () => new Response('forbidden', { status: 403 })) as any,
  }), undefined)

  // makeCreateBot routes Project Bot role to projectBotInstructions + projectWorkDir (Vault), not Chief's cwd
  const createdPayloads: any[] = []
  const mountedConfigs: any[] = []
  const projectBotsMap = new Map<string, any>()
  const createBot = makeCreateBot({
    api: async (endpoint: string, payload: any) => {
      if (endpoint === 'create-bot') {
        createdPayloads.push(payload)
        return { id: 'ag_p_new', sessionId: 'sess_p_new', ...payload }
      }
      return true
    },
    ensureBotTools: async (bot: any) => {
      // Fail-closed pinBotTools simulation: Project Bot without committed projectId must NEVER mount Chief MCP!
      if (isProjectBot(bot, projectBotsMap)) {
        const agent = {
          id: bot.sessionId,
          session: { id: bot.sessionId, cwd: '/srv/vault' },
          ctx: {
            get: () => ({ definitions: () => [{ name: 'read' }, { name: 'write' }, { name: 'bash' }], restrict: () => {} }),
            on: () => {},
            effect: (fn: () => void) => fn(),
            systemPrompt: { section: () => () => {} },
          },
        }
        enforceProjectBotPolicy({ agent, vault: '/srv/vault', docPath: null, contractText: projectBotContract('/srv/vault', { name: bot.name, docPath: null }) })
        const meta = projectBotsMap.get(bot.id)
        if (!meta?.projectId) return { agent, toolNames: [] }
        mountedConfigs.push({ botId: bot.id, projectId: meta.projectId })
        return { agent, toolNames: [ANYWHERE_MCP_TOOL] }
      }
      mountedConfigs.push({ botId: bot.id, chiefFallback: true })
      return { agent: undefined, toolNames: [ANYWHERE_MCP_TOOL] }
    },
    refresh: () => {},
    provider: 'openai',
    defaultModel: 'gpt-5',
    platformInstructions: 'CHIEF_INSTRUCTIONS',
    projectBotInstructions: 'PROJECT_BOT_INSTRUCTIONS',
    workDir: '/srv/code-workspace',
    projectWorkDir: '/srv/vault',
  })

  const created = await createBot({ name: 'App 管家', role: '项目管家' })
  assert.equal(created.botId, 'ag_p_new')
  assert.equal(createdPayloads[0]!.workDir, '/srv/vault')
  assert.match(createdPayloads[0]!.instructions, /PROJECT_BOT_INSTRUCTIONS/)
  assert.doesNotMatch(createdPayloads[0]!.instructions, /CHIEF_INSTRUCTIONS/)
  assert.equal(mountedConfigs.length, 0, 'fail-closed: Chief MCP is never mounted when projectId is not yet committed')
})

test('makeCreateBot distinguishes duplicate-name E_CONFLICT from other DS-Bot bot/refused errors and HostChannel preserves error details', async () => {
  const { EventEmitter } = await import('node:events')
  // @ts-expect-error production runtime is plain ESM
  const { HostChannel } = await import('../runtime/channel.mjs')

  // 1. True duplicate Bot name -> E_CONFLICT + E_BOT_NAME_TAKEN + details.reason=bot_name_taken
  const dupCreate = makeCreateBot({
    api: async () => {
      throw new Error('E_DSH_BOT_REQUEST {"code":"bot/refused","message":"A Bot named AnywhereAI 管家 already exists","details":{}}')
    },
    ensureBotTools: async () => ({ agent: undefined, toolNames: [] }),
    refresh: () => {},
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
    platformInstructions: 'p',
    workDir: '/tmp/w',
  })
  await assert.rejects(dupCreate({ name: 'AnywhereAI 管家' }), (err: any) => {
    assert.equal(err.code, 'E_CONFLICT')
    assert.equal(err.message, 'E_BOT_NAME_TAKEN')
    assert.equal(err.details?.reason, 'bot_name_taken')
    return true
  })

  // 2. Non-duplicate bot/refused (e.g. unavailable model/effort) -> E_VALIDATION with exact DS-Bot refusal message (NOT E_BOT_NAME_TAKEN)
  const modelCreate = makeCreateBot({
    api: async () => {
      throw new Error('E_DSH_BOT_REQUEST {"code":"bot/refused","message":"Model deepseek-official/gpt-5.4 is not available. Available models: deepseek-official/deepseek-flash","details":{}}')
    },
    ensureBotTools: async () => ({ agent: undefined, toolNames: [] }),
    refresh: () => {},
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
    platformInstructions: 'p',
    workDir: '/tmp/w',
  })
  await assert.rejects(modelCreate({ name: 'AnywhereAI 管家', model: 'gpt-5.4' }), (err: any) => {
    assert.equal(err.code, 'E_VALIDATION')
    assert.match(err.message, /Model deepseek-official\/gpt-5\.4 is not available/)
    assert.equal(err.details?.reason, 'bot_refused')
    assert.equal(err.details?.botCode, 'bot/refused')
    return true
  })

  // 3. HostChannel preserves errorMessage and errorDetails across IPC
  const fakeChild = Object.assign(new EventEmitter(), {
    connected: true,
    exitCode: null,
    signalCode: null,
    kill() {},
    send(msg: any, cb?: (e?: Error | null) => void) {
      cb?.(null)
      if (msg?.type === 'request') {
        queueMicrotask(() => {
          fakeChild.emit('message', {
            type: 'response',
            id: msg.id,
            error: 'E_CONFLICT',
            errorMessage: 'E_BOT_NAME_TAKEN',
            errorDetails: { reason: 'bot_name_taken' },
          })
        })
      }
    },
  })
  const ch = new HostChannel(fakeChild)
  fakeChild.emit('message', { type: 'ready' })
  await assert.rejects(ch.request('bot.create', { name: 'Dup' }), (err: any) => {
    assert.equal(err.code, 'E_CONFLICT')
    assert.equal(err.message, 'E_BOT_NAME_TAKEN')
    assert.deepEqual(err.details, { reason: 'bot_name_taken' })
    return true
  })
})

test('ensureBotTools disposes and re-mounts Anywhere MCP fork when fingerprint changes', async () => {
  let mounts = 0
  let disposes = 0
  const agent: any = {}
  agent.ctx = {
    get: () => ({ definitions: () => mounts > 0 ? [{ name: ANYWHERE_MCP_TOOL }] : [] }),
    plugin: () => ({
      await: async () => { mounts++ },
      dispose: async () => { disposes++ },
    }),
  }
  const sessionController = { async resolveAgent() { return { agent } } }
  const mcpClient = { name: 'fake-mcp-client' }
  const config = { transport: 'streamable-http', serverName: 'anywhere', url: 'http://hub/api/v1/mcp' }

  await ensureBotTools({ sessionController, mcpClient, bot: { id: 'pbot-1' }, config, fingerprint: 'fp-1' })
  assert.equal(mounts, 1)
  assert.equal(disposes, 0)

  // Same fingerprint -> reuses existing mounted fork
  await ensureBotTools({ sessionController, mcpClient, bot: { id: 'pbot-1' }, config, fingerprint: 'fp-1' })
  assert.equal(mounts, 1)
  assert.equal(disposes, 0)

  // Changed fingerprint (e.g. project default agent/model/routingHint updated) -> disposes old fork and remounts
  await ensureBotTools({ sessionController, mcpClient, bot: { id: 'pbot-1' }, config, fingerprint: 'fp-2' })
  assert.equal(disposes, 1)
  assert.equal(mounts, 2)
})

test('makeCreateBot forwards projectMeta to buildProjectBotInstructions and ensureBotTools before kickoff', async () => {
  const calls: Array<{ endpoint: string; payload: any }> = []
  const mounted: Array<{ botId: string; meta: any }> = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    return { id: 'pbot-99', name: payload.name, role: payload.role, brief: payload.brief, sessionId: 'sess-pbot-99' }
  }
  const createBot = makeCreateBot({
    api,
    ensureBotTools: async (bot: any, meta: any) => { mounted.push({ botId: bot.id, meta }) },
    refresh: () => {},
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
    platformInstructions: '通用指令',
    buildProjectBotInstructions: (meta: any) => `项目管家指令(${meta?.name ?? 'unknown'} -> ${meta?.docPath ?? 'none'})`,
    workDir: '/tmp/vault',
  })
  const projectMeta = {
    projectId: 'prj_demo',
    name: 'Demo App',
    slug: 'demo-app',
    deviceId: 'dev_1',
    rootPath: '/home/dev/demo-app',
    docPath: 'projects/demo-app',
    configDocPath: 'projects/demo-app/config',
    autonomyMode: 'auto_low_risk',
  }
  await createBot({ name: 'Demo App 管家', role: '项目管家', projectMeta })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.payload.role, DEFAULT_BOT_ROLE)
  assert.equal(calls[0]!.payload.brief, PROJECT_BOT_BRIEF)
  assert.equal(calls[0]!.payload.instructions, '项目管家指令(Demo App -> projects/demo-app)\n\n职责：项目管家')
  assert.deepEqual(mounted, [{ botId: 'pbot-99', meta: projectMeta }])
})

test('makeCreateBot uses buildSubordinateBotInstructions for custom bots (never leaking Chief instructions)', async () => {
  const calls: Array<{ endpoint: string; payload: any }> = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    return { id: 'bot-sub-1', name: payload.name, role: payload.role, brief: payload.brief, sessionId: 'sess-sub-1' }
  }
  const createBot = makeCreateBot({
    api,
    ensureBotTools: async () => {},
    refresh: () => {},
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
    platformInstructions: '你是 AnywhereAI 的个人助理 Anywhere（系统内部角色名 Chief）',
    buildSubordinateBotInstructions: (input: any) => `下级专项 Bot(${input?.name ?? ''})`,
    workDir: '/tmp/workspace',
  })
  await createBot({ name: '文献助理', role: '文献检索', instructions: '回答请简短' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.payload.instructions, '下级专项 Bot(文献助理)\n\n职责：文献检索\n\n回答请简短')
  assert.equal(isLegacyChiefInstructions(calls[0]!.payload.instructions), false)
})

test('reconcileSubordinateBotInstructions heals legacy Chief instructions while preserving user instructions', () => {
  const legacy = '你是 AnywhereAI 的个人助理 Anywhere（系统内部角色名 Chief），文档库位于 "/vault"。\n\n职责：论文阅读\n\n只用中文回复。'
  const subBase = '你是 AnywhereAI 平台中的下级专项 Bot「论文助手」（你不是总管：平台中仅内置默认 Bot Anywhere 才是总管）。'
  assert.equal(isLegacyChiefInstructions(legacy), true)
  const healed = reconcileSubordinateBotInstructions(legacy, subBase, { role: '论文阅读' })
  assert.equal(healed.changed, true)
  assert.equal(isLegacyChiefInstructions(healed.instructions), false)
  assert.ok(healed.instructions.includes(subBase))
  assert.ok(healed.instructions.includes('职责：论文阅读'))
  assert.ok(healed.instructions.includes('只用中文回复。'))
  // Idempotent on second pass
  const again = reconcileSubordinateBotInstructions(healed.instructions, subBase, { role: '论文阅读' })
  assert.equal(again.changed, false)
})

test('applyBotContractSection scopes contract per agent, skips identical text, and cleanly replaces on org update', () => {
  const sections: Array<{ name: string; text: string; disposed: boolean }> = []
  const makeAgent = () => ({
    ctx: {
      systemPrompt: {
        section(spec: { name: string; text: string }) {
          const entry = { name: spec.name, text: spec.text, disposed: false }
          sections.push(entry)
          return () => { entry.disposed = true }
        },
      },
      effect(fn: () => () => void) { return fn() },
    },
  })
  const chiefAgent = makeAgent()
  const subAgent = makeAgent()

  const r1 = applyBotContractSection({ agent: chiefAgent, contractText: 'CHIEF_CONTRACT' })
  assert.deepEqual(r1, { applied: true, unchanged: false })
  const r2 = applyBotContractSection({ agent: chiefAgent, contractText: 'CHIEF_CONTRACT' })
  assert.deepEqual(r2, { applied: true, unchanged: true })
  assert.equal(sections.length, 1)

  const s1 = applyBotContractSection({ agent: subAgent, contractText: 'SUB_CONTRACT_V1' })
  assert.deepEqual(s1, { applied: true, unchanged: false })
  assert.equal(sections.length, 2)
  assert.equal(sections[0]!.disposed, false)
  assert.equal(sections[1]!.disposed, false)

  // Updating subAgent disposes ONLY subAgent's old section and leaves chiefAgent untouched
  const s2 = applyBotContractSection({ agent: subAgent, contractText: 'SUB_CONTRACT_V2' })
  assert.deepEqual(s2, { applied: true, unchanged: false })
  assert.equal(sections[0]!.disposed, false)
  assert.equal(sections[1]!.disposed, true)
  assert.equal(sections[2]!.disposed, false)
  assert.equal(sections[2]!.text, 'SUB_CONTRACT_V2')
})

test('fetchBotOrg fetches GET /api/v1/chief/bot-org and degrades cleanly on failure', async () => {
  const seen: string[] = []
  const ok = await fetchBotOrg({
    hubUrl: 'http://hub.local/',
    chiefToken: 'tok-chief',
    fetchImpl: (async (url: string) => {
      seen.push(url)
      return new Response(JSON.stringify({ orgDocPath: 'bots/org', chief: { id: 'chief', name: 'Anywhere', memoryPath: 'bots/chief/memory' }, members: [] }), { status: 200 })
    }) as any,
  })
  assert.deepEqual(seen, ['http://hub.local/api/v1/chief/bot-org'])
  assert.equal(ok?.orgDocPath, 'bots/org')
  const fail = await fetchBotOrg({
    hubUrl: 'http://hub.local',
    chiefToken: 'tok-chief',
    fetchImpl: (async () => new Response('err', { status: 500 })) as any,
  })
  assert.equal(fail, undefined)
})




