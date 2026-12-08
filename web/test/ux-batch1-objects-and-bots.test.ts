import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'ux-batch1-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'mod-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      entryPoints: [entry],
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'stub-css-and-assets',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
          b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
          b.onResolve({ filter: /\.svg(\?raw)?$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg></svg>"', loader: 'js' }))
          b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
            const src = readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}')
            return { contents: src, loader: 'tsx' }
          })
        },
      }],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('ContextMenu presentation: switches to bottom sheet on phone (<768px) and honors explicit mode overrides', async () => {
  const mod = await loadTs<typeof import('../src/ui/ContextMenu.tsx')>('../src/ui/ContextMenu.tsx')
  assert.equal(mod.shouldRenderContextSheet('auto', 390), true)
  assert.equal(mod.shouldRenderContextSheet('auto', 767), true)
  assert.equal(mod.shouldRenderContextSheet('auto', 768), false)
  assert.equal(mod.shouldRenderContextSheet('auto', 1440), false)
  assert.equal(mod.shouldRenderContextSheet('sheet', 1440), true)
  assert.equal(mod.shouldRenderContextSheet('popover', 390), false)
})

test('useLongPress helpers: cancels on >10px drag and suppresses trailing click within window', async () => {
  const mod = await loadTs<typeof import('../src/ui/useLongPress.ts')>('../src/ui/useLongPress.ts')
  assert.equal(mod.shouldCancelLongPress(100, 100, 106, 106, 10), false) // ~8.5px
  assert.equal(mod.shouldCancelLongPress(100, 100, 108, 108, 10), true)  // ~11.3px
  assert.equal(mod.shouldCancelLongPress(100, 100, 100, 111, 10), true)
  assert.equal(mod.shouldSuppressPostLongPressClick(1000, 1200), true)
  assert.equal(mod.shouldSuppressPostLongPressClick(1000, 1650), true)
  assert.equal(mod.shouldSuppressPostLongPressClick(1000, 1800), false)
  assert.equal(mod.shouldSuppressPostLongPressClick(null, 1200), false)
})

test('Bot Registry mappers + rebound session ownership: Bot switched to local Claude keeps identity & stays out of Work Agent lists', async () => {
  const mappers = await loadTs<typeof import('../src/lib/api/mappers.ts')>('../src/lib/api/mappers.ts')
  const botUi = await loadTs<typeof import('../src/features/chat/botUi.ts')>('../src/features/chat/botUi.ts')
  const sessAgent = await loadTs<typeof import('../src/features/chat/sessionAgent.ts')>('../src/features/chat/sessionAgent.ts')
  const helpers = await loadTs<typeof import('../src/lib/api/botExecutorHelpers.ts')>('../src/lib/api/botExecutorHelpers.ts')

  const botAgent = mappers.mapAgent({
    id: 'bot_research',
    botId: 'bot_research',
    botStatus: 'active',
    deviceId: 'dev_mac',
    deviceName: 'My MacBook',
    deviceOnline: true,
    kind: 'server-bot',
    name: '新名字研究 Bot',
    role: '深度论文与实验整理',
    instructions: '只输出中文结论与出处',
    color: '#43668e',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    hostDeviceId: 'dev_mac',
    hostAgentId: 'claude',
    primarySessionId: 'ses_bot_research_1',
    state: 'ready',
    engine: { runtime: 'claude', model: 'claude-sonnet-4-6' },
  })
  const cliAgent = mappers.mapAgent({
    id: 'claude',
    deviceId: 'dev_mac',
    deviceName: 'My MacBook',
    deviceOnline: true,
    kind: 'cli',
    name: 'Claude Code',
    state: 'ready',
    engine: { runtime: 'claude', model: 'claude-sonnet-4-6' },
  })
  assert.equal(helpers.botRegistryIdOf(botAgent), 'bot_research')
  assert.equal(botAgent.instructions, '只输出中文结论与出处')
  assert.equal(botAgent.color, '#43668e')
  assert.equal(botAgent.executionMode, 'local')
  assert.equal(botAgent.executorEngine, 'claude')
  assert.equal(botAgent.primarySessionId, 'ses_bot_research_1')

  // Session rebound onto MacBook's `claude` CLI still carries `botId: 'bot_research'`
  const reboundSession = mappers.mapSession({
    id: 'ses_bot_research_1',
    deviceId: 'dev_mac',
    agentId: 'claude',
    botId: 'bot_research',
    executionMode: 'local',
    executorKind: 'local-cli',
    title: '新名字研究 Bot',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    createdAt: 1_700_000_000_000,
    lastAt: 1_700_000_010_000,
  })
  const normalCliSession = mappers.mapSession({
    id: 'ses_cli_1',
    deviceId: 'dev_mac',
    agentId: 'claude',
    title: 'Normal CLI task',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    createdAt: 1_700_000_000_000,
    lastAt: 1_700_000_020_000,
  })

  // 1. chatListSessions excludes rebound Bot sessions (never leaks into Projects/Work sessions!)
  const listed = botUi.chatListSessions([reboundSession, normalCliSession], [botAgent, cliAgent])
  assert.deepEqual(listed.map((s) => s.id), ['ses_cli_1'])

  // 2. findLatestAgentSession resolves Bot's rebound session even though session.agentId is `dev_mac:claude`
  assert.equal(botUi.findLatestAgentSession(botAgent, [reboundSession, normalCliSession])?.id, 'ses_bot_research_1')
  // And CLI Work Agent does NOT steal the Bot's session!
  assert.equal(botUi.findLatestAgentSession(cliAgent, [reboundSession, normalCliSession])?.id, 'ses_cli_1')

  // 3. resolveSessionAgent resolves rebound session back to the Bot (NOT the underlying CLI Work Agent)
  const resolved = sessAgent.resolveSessionAgent(reboundSession, [cliAgent, botAgent], [])
  assert.equal(resolved.registered, true)
  assert.equal(resolved.agent?.id, botAgent.id)
  assert.equal(resolved.agent?.name, '新名字研究 Bot')
})

test('Project Sidebar archived projects & Work Agent disconnect scoping', async () => {
  const mod = await loadTs<typeof import('../src/features/chat/projectSidebar.ts')>('../src/features/chat/projectSidebar.ts')

  const baseProj = {
    slug: 'p',
    description: '',
    deviceId: 'dev_local',
    deviceName: 'Mac',
    deviceOnline: true,
    rootPath: '/code/p',
    docPath: null,
    botAgentId: null,
    botDeviceId: null,
    botSessionId: null,
    defaultAgentId: null,
    defaultPermission: 'write' as const,
    defaultModel: null,
    defaultEffort: null,
    routingHint: '',
    autonomyMode: 'auto_low_risk' as const,
    statusSummary: '',
    statusMeta: {},
    createdAt: 1000,
    hasBot: false,
  }
  const activeProj = { ...baseProj, id: 'prj_active', name: 'Active', status: 'active' as const, updatedAt: 2000, archivedAt: null }
  const archOld = { ...baseProj, id: 'prj_old', name: 'Old', status: 'archived' as const, updatedAt: 1500, archivedAt: 1500 }
  const archNew = { ...baseProj, id: 'prj_new', name: 'New', status: 'archived' as const, updatedAt: 3000, archivedAt: 3000 }

  const model = mod.computeProjectSidebarModel({
    projects: [activeProj, archOld, archNew],
    sessions: [],
    agents: [],
    pinned: new Set(),
    filterMode: 'active',
  })
  assert.deepEqual(model.projectGroups.map((g) => g.project.id), ['prj_active'])
  assert.deepEqual(model.archivedProjects.map((p) => p.id), ['prj_new', 'prj_old'])

  // Work Agent disconnect scope: local non-dsh CLI = 'local'; SSH relay = 'remote'; other remote machine = null; Bot = null
  const localClaude = { id: 'dev_local:claude', kind: 'cli' as const, deviceId: 'dev_local' }
  const localDsh = { id: 'dev_local:dsh', kind: 'cli' as const, deviceId: 'dev_local' }
  const relayCodex = { id: 'dev_ssh:codex', kind: 'cli' as const, deviceId: 'dev_ssh' }
  const otherMachineClaude = { id: 'dev_other:claude', kind: 'cli' as const, deviceId: 'dev_other' }
  const serverBot = { id: 'dev_local:bot_1', kind: 'server-bot' as const, deviceId: 'dev_local' }

  const ctx = {
    localDeviceId: 'dev_local',
    hasLocalDisconnect: true,
    relayDeviceIds: new Set(['dev_ssh']),
    hasRemoteDisconnect: true,
  }
  assert.equal(mod.canDisconnectWorkAgent(localClaude, ctx), 'local')
  assert.equal(mod.canDisconnectWorkAgent(localDsh, ctx), null)
  assert.equal(mod.canDisconnectWorkAgent(relayCodex, ctx), 'remote')
  assert.equal(mod.canDisconnectWorkAgent(otherMachineClaude, ctx), null)
  assert.equal(mod.canDisconnectWorkAgent(serverBot, ctx), null)
})

test('Settings > Agents classifyAgentManageRow: Project Keeper NEVER receives Delete action even without projectId', async () => {
  const mod = await loadTs<typeof import('../src/pages/settings/Agents.tsx')>('../src/pages/settings/Agents.tsx')

  const keeperWithProj = mod.classifyAgentManageRow(
    { id: 'dev_srv:bot_k1', kind: 'server-bot', name: 'Alpha 管家', deviceId: 'dev_srv', role: '项目管家', projectId: 'prj_1' },
    { projectBotIds: new Set(['bot_k1']) },
  )
  assert.equal(keeperWithProj.action, 'projectKeeper')
  assert.equal(keeperWithProj.projectId, 'prj_1')

  // Edge case: projectId omitted (e.g. archived project or stale cache) — still NEVER 'delete'!
  const keeperWithoutProj = mod.classifyAgentManageRow(
    { id: 'dev_srv:bot_k2', kind: 'server-bot', name: 'Beta 管家', deviceId: 'dev_srv', role: 'project-bot' },
    {},
  )
  assert.equal(keeperWithoutProj.action, 'projectKeeper')
  assert.notEqual(keeperWithoutProj.action, 'delete')

  // Regular custom Bot still gets 'delete'
  const customBot = mod.classifyAgentManageRow(
    { id: 'dev_srv:bot_custom', kind: 'server-bot', name: '写作助手', deviceId: 'dev_srv', role: '周报整理' },
    {},
  )
  assert.equal(customBot.action, 'delete')
})

test('Markdown removeTodo + appendTodo round-trip cleanly for Todo deletion & Undo', async () => {
  const mod = await loadTs<typeof import('../src/lib/mdTodos.ts')>('../src/lib/mdTodos.ts')
  let doc = '# 待办\n\n'
  doc = mod.appendTodo(doc, { id: 'td_1', text: '写周报', done: false, by: 'human' })
  doc = mod.appendTodo(doc, { id: 'td_2', text: '审稿实验', done: false, by: 'human', due: '2026-12-10' })
  const parsedBefore = mod.parseTodos('inbox/tasks', doc)
  assert.equal(parsedBefore.length, 2)

  const afterRemove = mod.removeTodo(doc, 'td_1', { docPath: 'inbox/tasks' })
  assert.ok(!afterRemove.includes('写周报'))
  assert.ok(afterRemove.includes('审稿实验'))

  const restored = mod.appendTodo(afterRemove, { id: 'td_1', text: '写周报', done: false, by: 'human' })
  assert.ok(restored.includes('写周报'))
  assert.equal(mod.parseTodos('inbox/tasks', restored).length, 2)
})
