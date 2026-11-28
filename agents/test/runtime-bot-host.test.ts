import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error production runtime is plain ESM
import { ANYWHERE_MCP_TOOL, DEFAULT_BOT_ROLE, MONITOR_BOT_NAME, closePinnedWorkerSession, createMonitorWorkerSession, ensureBotTools, ensureMonitorBot, makeCreateBot, planBotAgentSync, rememberClosedBinding, removeMissingBotAgents, resolveOpenBot, runBotAgentSync, selectBot, selectMonitorWorkerBot } from '../runtime/bot-host.mjs'
// @ts-expect-error production runtime is plain ESM
import { MONITOR_MCP_TOOL } from '../runtime/monitor-policy.mjs'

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

