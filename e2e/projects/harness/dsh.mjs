import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startMockLlmServer as startBaseMockLlmServer } from '../../mcp/mocks/mock-llm-server.mjs'

const PLATFORM_DIR = fileURLToPath(new URL('../../../', import.meta.url))

export async function startMockLlmServer(scriptOrOpts = {}) {
  return await startBaseMockLlmServer(scriptOrOpts)
}

export function resolveDshInstall() {
  const agentsDist = join(PLATFORM_DIR, 'agents', 'dist', 'index.js')
  const desktopRuntimeDir = join(PLATFORM_DIR, 'desktop', 'runtime')
  const anchorPath = join(desktopRuntimeDir, 'package.json')
  const desktopNodeModules = join(desktopRuntimeDir, 'node_modules')
  const dshPkg = join(desktopNodeModules, '@deepseek-ai', 'dsh', 'package.json')
  const envOverride = process.env.AA_DSH_INSTALL

  return {
    platformDir: PLATFORM_DIR,
    agentsDist,
    anchorPath,
    desktopRuntimeDir,
    desktopNodeModules,
    dshPkg,
    envOverride,
    available:
      existsSync(agentsDist) &&
      existsSync(anchorPath) &&
      existsSync(desktopNodeModules) &&
      (existsSync(dshPkg) || (typeof envOverride === 'string' && existsSync(envOverride))),
  }
}

export function isDshAvailable() {
  return resolveDshInstall().available
}

export function stageDshRuntime(root) {
  const info = resolveDshInstall()
  assert.ok(existsSync(info.anchorPath), `Missing desktop runtime anchor at ${info.anchorPath}`)
  assert.ok(existsSync(info.agentsDist), `Missing built agents/dist/index.js at ${info.agentsDist}`)

  const agentsDir = join(PLATFORM_DIR, 'agents')
  const dshDir = join(root, 'dsh-runtime')
  mkdirSync(dshDir, { recursive: true })
  cpSync(join(agentsDir, 'runtime'), join(dshDir, 'runtime'), { recursive: true })
  cpSync(join(agentsDir, 'dist'), join(dshDir, 'dist'), { recursive: true })
  cpSync(join(agentsDir, 'package.json'), join(dshDir, 'package.json'))
  if (existsSync(join(agentsDir, 'cordis.patch.yml'))) {
    cpSync(join(agentsDir, 'cordis.patch.yml'), join(dshDir, 'cordis.patch.yml'))
  }

  const nmDir = join(dshDir, 'node_modules')
  mkdirSync(nmDir, { recursive: true })
  for (const entry of readdirSync(info.desktopNodeModules)) {
    if (entry === '@anywhereai') continue
    symlinkSync(join(info.desktopNodeModules, entry), join(nmDir, entry), 'dir')
  }

  const scopeDir = join(nmDir, '@anywhereai')
  mkdirSync(scopeDir, { recursive: true })
  symlinkSync(join(PLATFORM_DIR, 'server', 'core'), join(scopeDir, 'core'), 'dir')
  symlinkSync(join(PLATFORM_DIR, 'packages', 'docs'), join(scopeDir, 'docs'), 'dir')
  symlinkSync(join(PLATFORM_DIR, 'node'), join(scopeDir, 'node'), 'dir')
  symlinkSync(join(PLATFORM_DIR, 'packages', 'protocol'), join(scopeDir, 'protocol'), 'dir')

  const stagedAgentsPkg = join(scopeDir, 'agents')
  mkdirSync(stagedAgentsPkg, { recursive: true })
  cpSync(join(agentsDir, 'package.json'), join(stagedAgentsPkg, 'package.json'))
  cpSync(join(agentsDir, 'dist'), join(stagedAgentsPkg, 'dist'), { recursive: true })
  if (existsSync(join(agentsDir, 'cordis.patch.yml'))) {
    cpSync(join(agentsDir, 'cordis.patch.yml'), join(stagedAgentsPkg, 'cordis.patch.yml'))
  }

  return { dshDir, anchorPath: info.anchorPath }
}

export async function importAgentRuntimeModule(relPath) {
  const abs = resolve(PLATFORM_DIR, relPath)
  try {
    return await import(pathToFileURL(abs).href)
  } catch (err) {
    assert.fail(`Required runtime module not implemented or failed to load (${relPath}): ${err?.message ?? err}`)
  }
}

export const DEFAULT_GLOBAL_BOT_TOOLS = [
  'read',
  'read_file',
  'view_file',
  'read_image',
  'glob',
  'grep',
  'ls',
  'list',
  'find',
  'search',
  'write',
  'write_file',
  'edit',
  'edit_file',
  'apply_patch',
  'multi_edit',
  'replace_file_content',
  'ask_user',
  'bash',
  'exec',
  'shell',
  'browser',
  'web_fetch',
  'subagent',
  'create_bot',
  'message_bot',
  'run_code',
]

export async function createMockPolicyHarness({
  vaultDir,
  docPath = null,
  contractText = 'Project Bot E2E Contract',
  globalTools = DEFAULT_GLOBAL_BOT_TOOLS,
  sessionCwd,
  autoEnforce = true,
} = {}) {
  const policyMod = await importAgentRuntimeModule('agents/runtime/project-bot-policy.mjs')
  assert.equal(
    typeof policyMod.enforceProjectBotPolicy,
    'function',
    'agents/runtime/project-bot-policy.mjs must export enforceProjectBotPolicy()',
  )

  const toolNames = [...globalTools]
  const restrictions = []
  const preExecuteHandlers = []
  const promptSections = []
  const sandboxCalls = []
  const effects = []

  const toolsApi = {
    definitions() {
      return toolNames.map((name) => ({ name }))
    },
    restrict(rule) {
      restrictions.push(rule)
    },
  }

  const agent = {
    id: `ag_mock_pbot_${randomBytes(3).toString('hex')}`,
    session: { id: 'ses_mock_pbot', cwd: sessionCwd ?? vaultDir },
    ctx: {
      get(key) {
        if (key === 'tools') return toolsApi
        return undefined
      },
      on(eventName, handler) {
        if (eventName === 'tools/pre-execute') {
          preExecuteHandlers.push(handler)
        }
      },
      effect(fn, label) {
        effects.push(label ?? 'effect')
        return fn()
      },
      systemPrompt: {
        section(spec) {
          promptSections.push(spec)
        },
      },
    },
  }

  const setSandboxMode = (session, mode) => {
    sandboxCalls.push({ session, mode })
  }

  const enforce = (override = {}) =>
    policyMod.enforceProjectBotPolicy({
      agent,
      rootTools: toolsApi,
      setSandboxMode,
      vault: vaultDir,
      docPath,
      contractText,
      ...override,
    })

  let initialResult = null
  if (autoEnforce) {
    initialResult = enforce()
  }

  async function invokeTool(name, input = {}, { cwd } = {}) {
    const exec = {
      name,
      input,
      args: input,
      arguments: input,
      params: input,
      cwd: cwd ?? agent.session.cwd,
    }
    let idx = 0
    const next = async () => {
      if (idx < preExecuteHandlers.length) {
        const h = preExecuteHandlers[idx++]
        return await h(exec, next)
      }
      return { kind: 'allow' }
    }
    const res = await next()
    return res ?? { kind: 'allow' }
  }

  return {
    policyMod,
    agent,
    toolsApi,
    restrictions,
    preExecuteHandlers,
    promptSections,
    sandboxCalls,
    effects,
    initialResult,
    enforce,
    invokeTool,
  }
}

export async function startDshProjectHost({ env, root, cleanup, mockLlm, secrets, dshEnv = {} } = {}) {
  const workRoot = root ?? env.root
  const { dshDir, anchorPath } = stageDshRuntime(workRoot)
  assert.ok(mockLlm ?? env.mockLlm, 'startDshProjectHost requires mockLlm')
  const llm = mockLlm ?? env.mockLlm
  const tracker = secrets ?? env.secrets
  const llmApiKey = tracker.track(`mock-llm-${randomBytes(8).toString('hex')}`)

  const chiefPair = await env.tokens.pairAgent('e2e-dsh-chief')
  const devPairing = await env.http.post('/api/v1/pairing', {
    role: 'device',
    scope: 'write',
    label: 'e2e-dsh-project-node',
  })
  assert.equal(devPairing.status, 200, `Pairing failed for DSH host: ${devPairing.text}`)
  const pairCode = tracker.track(devPairing.body.pairingCode)

  const [
    { HostChannel },
    { createDshAdapter },
    { botList, removeMissingBotAgents, runBotAgentSync },
    { DeviceNode, DraftEmitter, fileTokenStore, buildDeviceTools },
    { ProtocolError },
  ] = await Promise.all([
    import(join(dshDir, 'runtime', 'channel.mjs')),
    import(join(dshDir, 'runtime', 'adapter.mjs')),
    import(join(dshDir, 'runtime', 'bot-host.mjs')),
    import('../../../node/src/index.ts'),
    import('@anywhereai/protocol'),
  ])

  const dshChild = fork(join(dshDir, 'runtime', 'host.mjs'), [], {
    cwd: join(workRoot, 'workspace'),
    execArgv: ['--expose-internals'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: join(workRoot, 'home'),
      DSH_HOME: join(workRoot, 'dsh'),
      AA_HOME: workRoot,
      AA_VAULT: env.vaultDir,
      AA_DSH_INSTALL_ANCHOR: anchorPath,
      ANYWHERE_HUB_URL: env.baseUrl,
      ANYWHERE_AGENT_TOKEN: chiefPair.token,
      AA_DSH_ROLE: 'chief',
      AA_MODEL_PROVIDER: 'custom',
      AA_MODEL_ID: 'mock-mcp-model',
      AA_MODEL_PROTOCOL: 'openai-completions',
      AA_MODEL_BASE_URL: llm.baseUrl,
      AA_MODEL_API_KEY: llmApiKey,
      AA_MONITOR_BOT: '0',
      AA_REPORTER_BOT: '0',
      ...dshEnv,
    },
  })

  if (dshChild.pid) env.spawnedChildPids?.add(dshChild.pid)
  dshChild.stdout?.on('data', () => {})
  dshChild.stderr?.on('data', (b) => env.logs?.push(`[dsh-stderr] ${String(b)}`))

  const dshChannel = new HostChannel(dshChild, { bootTimeoutMs: 90_000 })
  await dshChannel.ready

  const store = fileTokenStore(join(workRoot, 'node-state', 'device-token.json'))
  const locations = {
    home: { path: join(workRoot, 'home'), source: 'env' },
    vault: { path: env.vaultDir, source: 'env' },
    workspace: { path: join(workRoot, 'workspace'), source: 'env' },
    shellData: { path: join(workRoot, 'shell'), source: 'env' },
  }

  let realDeviceNode = null
  const observeVault = (params) => realDeviceNode.link.request('core.vault.observe', params)
  const catalog = { models: [{ id: 'mock-mcp-model', name: 'Mock MCP Model' }], model: 'mock-mcp-model' }

  const chiefAdapter = createDshAdapter({
    channel: dshChannel,
    DraftEmitter,
    model: 'mock-mcp-model',
    role: 'chief',
    forkSupported: false,
    observeVault,
    catalog,
  })
  const serverBotAgent = ({ id, name, model: botModel }) => ({
    id,
    name,
    kind: 'server-bot',
    ...(botModel ? { model: botModel } : {}),
    adapter: createDshAdapter({
      channel: dshChannel,
      DraftEmitter,
      model: botModel || 'mock-mcp-model',
      role: 'chief',
      fixedBotId: id,
      forkSupported: false,
      observeVault,
      catalog,
    }),
  })

  const agents = [
    { id: 'chief', name: 'Anywhere', kind: 'super', model: 'mock-mcp-model', eagerResume: true, adapter: chiefAdapter },
  ]
  const pendingBotNames = new Set()
  const botHost = {
    async create(input) {
      if (typeof input?.name === 'string' && input.name !== '') pendingBotNames.add(input.name)
      try {
        const r = await dshChannel.request('bot.create', input)
        return { agent: serverBotAgent({ id: r.agentId, name: r.name, model: r.model ?? 'mock-mcp-model' }) }
      } catch (error) {
        const code = typeof error?.code === 'string' && /^E_[A-Z0-9_]+$/.test(error.code) ? error.code : 'E_INTERNAL'
        throw new ProtocolError(code, error instanceof Error ? error.message : 'bot create failed')
      } finally {
        if (typeof input?.name === 'string') pendingBotNames.delete(input.name)
      }
    },
    async delete(input) {
      try {
        const r = await dshChannel.request('bot.delete', { agentId: input.agentId })
        return { deleted: r?.deleted === true }
      } catch (error) {
        const code = typeof error?.code === 'string' && /^E_[A-Z0-9_]+$/.test(error.code) ? error.code : 'E_INTERNAL'
        throw new ProtocolError(code, error instanceof Error ? error.message : 'bot delete failed')
      }
    },
  }

  realDeviceNode = new DeviceNode({
    hubUrl: env.wsUrl,
    stateDir: join(workRoot, 'node-state'),
    homeDir: join(workRoot, 'home'),
    locations,
    store,
    tools: buildDeviceTools({ locations, homeDir: join(workRoot, 'home'), env: {}, exec: false }),
    device: {
      name: 'E2E DSH Project Device',
      platform: process.platform === 'darwin' ? 'macos' : 'linux',
      os: { name: process.platform },
      app: { name: 'AnywhereAI Chief', version: '0.1.0' },
    },
    agents,
    botHost,
    capabilities: ['chief', 'dsh-host'],
  })

  let botSyncTimer = null
  let pendingBots = []
  let botSyncBooted = false
  const applyBots = (bots) => {
    const visible =
      pendingBotNames.size === 0 ? botList(bots) : botList(bots).filter((bot) => !pendingBotNames.has(bot.name))
    let changed = runBotAgentSync({
      agents,
      bots: visible,
      addAgent: (spec) => serverBotAgent({ id: spec.id, name: spec.name, model: 'mock-mcp-model' }),
      renameAgent: (a, name) => {
        a.name = name
      },
    })
    if (removeMissingBotAgents({ agents, bots: visible })) changed = true
    if (changed) {
      void realDeviceNode
        ?.refreshAgents()
        .then(() => {
          if (realDeviceNode?.link.state() === 'online') {
            return realDeviceNode.link.request('core.node.update', { node: realDeviceNode.buildHello() }).catch(() => undefined)
          }
          return undefined
        })
        .catch(() => {})
    }
  }

  dshChannel.onMessage((msg) => {
    if (msg?.type !== 'runtime-state') return
    pendingBots = msg.state?.bots ?? []
    if (!botSyncBooted) {
      botSyncBooted = true
      applyBots(pendingBots)
      return
    }
    if (botSyncTimer) return
    botSyncTimer = setTimeout(() => {
      botSyncTimer = undefined
      applyBots(pendingBots)
    }, 250)
    botSyncTimer.unref?.()
  })

  const pairInfo = await realDeviceNode.link.pair(pairCode)
  tracker.track(pairInfo.deviceToken)
  await realDeviceNode.start()

  const deadline = Date.now() + 30_000
  while (!env.core.hub.isOnline(pairInfo.deviceId)) {
    if (Date.now() > deadline) throw new Error('timeout waiting for DSH DeviceNode online')
    await new Promise((r) => setTimeout(r, 25))
  }

  const close = async () => {
    if (botSyncTimer) {
      clearTimeout(botSyncTimer)
      botSyncTimer = null
    }
    if (realDeviceNode) {
      const n = realDeviceNode
      realDeviceNode = null
      await n.stop().catch(() => {})
    }
    await dshChannel.dispose().catch(() => {})
    if (dshChild.exitCode === null) {
      try {
        dshChild.kill('SIGTERM')
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 200))
      if (dshChild.exitCode === null) {
        try {
          dshChild.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
    }
  }

  cleanup?.register?.(close)
  env.cleanupStack?.register?.(close)

  return {
    deviceId: pairInfo.deviceId,
    chiefPair,
    node: realDeviceNode,
    channel: dshChannel,
    child: dshChild,
    dshDir,
    agents,
    close,
  }
}
