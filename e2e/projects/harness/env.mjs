import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSuperAgentEligibleForMcp } from '@anywhereai/protocol'
import { bootCore } from '../../../server/core/src/boot.ts'
import { loadConfig } from '../../../server/core/src/config.ts'
import { Db } from '../../../server/core/src/db/pool.ts'
import { createRootLogger } from '../../../server/core/src/util/logger.ts'
import { TestDevice, nodeHello, ev } from '../../../server/core/test/helpers.ts'
import { createHttpClient, createMcpClient, createSecretTracker, createTokenHelpers, openSseStream } from './clients.mjs'
import { startMockLlmServer } from './dsh.mjs'
import { launchBrowser, openSeededPage, startWebProxy } from './ui-audit.mjs'

let embeddedModulePromise = null
export async function loadEmbeddedPgModule() {
  if (!embeddedModulePromise) {
    const prevSigint = new Set(process.listeners('SIGINT'))
    const prevSigterm = new Set(process.listeners('SIGTERM'))
    embeddedModulePromise = import('../../../server/core/src/db/embedded.ts').then((mod) => {
      for (const fn of process.listeners('SIGINT')) {
        if (!prevSigint.has(fn)) process.removeListener('SIGINT', fn)
      }
      for (const fn of process.listeners('SIGTERM')) {
        if (!prevSigterm.has(fn)) process.removeListener('SIGTERM', fn)
      }
      return mod
    })
  }
  return await embeddedModulePromise
}

export async function loadStartEmbedded() {
  const mod = await loadEmbeddedPgModule()
  return mod.startEmbedded
}

export async function loadCreateDatabase() {
  const mod = await loadEmbeddedPgModule()
  return mod.createDatabase
}

export class CleanupStack {
  constructor() {
    this._items = []
    this._ran = false
  }
  register(fn) {
    if (typeof fn === 'function') this._items.push(fn)
    return fn
  }
  async run() {
    if (this._ran) return
    this._ran = true
    const errors = []
    for (const fn of [...this._items].reverse()) {
      try {
        await fn()
      } catch (err) {
        errors.push(err)
      }
    }
    this._items = []
    if (errors.length > 0) throw errors[0]
  }
}

export function listProcessEntries() {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = /^(\d+)\s+(\d+)\s+([\s\S]+)$/.exec(line)
        if (!m) return null
        return { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

export function baselineProcessIds() {
  return new Set(listProcessEntries().map((p) => p.pid))
}

export async function assertNoStrayProcesses(matchTarget, basePids = new Set(), spawnedPids = new Set(), strict = true) {
  const matchList = (Array.isArray(matchTarget) ? matchTarget : matchTarget ? [matchTarget] : []).filter(Boolean)
  const matches = (p) =>
    !basePids.has(p.pid) &&
    p.pid !== process.pid &&
    (spawnedPids.has(p.pid) || matchList.some((m) => p.command.includes(m)))

  // Poll up to ~1000ms for child processes (e.g. macOS embedded Postgres) to exit cleanly before signalling
  const graceDeadline = Date.now() + 1000
  let stragglers = listProcessEntries().filter(matches)
  while (stragglers.length > 0 && Date.now() < graceDeadline) {
    await new Promise((r) => setTimeout(r, 75))
    stragglers = listProcessEntries().filter(matches)
  }

  for (const s of stragglers) {
    try {
      process.kill(s.pid, 'SIGTERM')
    } catch {
      // ignore
    }
  }
  if (stragglers.length > 0) {
    const termDeadline = Date.now() + 250
    while (listProcessEntries().filter(matches).length > 0 && Date.now() < termDeadline) {
      await new Promise((r) => setTimeout(r, 50))
    }
    for (const s of listProcessEntries().filter(matches)) {
      try {
        process.kill(s.pid, 'SIGKILL')
      } catch {
        // ignore
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }

  const surviving = listProcessEntries().filter(matches)
  assert.equal(surviving.length, 0, `Orphan processes survived cleanup: ${JSON.stringify(surviving)}`)
  if (strict && stragglers.length > 0) {
    assert.fail(`Orphan processes required SIGKILL during cleanup: ${JSON.stringify(stragglers)}`)
  }
}

export function createIsolatedRoot(prefix = 'aa-projects-e2e-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  for (const dir of ['pg', 'data', 'vault', 'workspace', 'workspace2', 'outside', 'home', 'dsh', 'node-state', 'logs']) {
    mkdirSync(join(root, dir), { recursive: true })
  }
  return root
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export async function waitFor(pred, label = 'condition', ms = 15_000) {
  const deadline = Date.now() + ms
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await sleep(25)
  }
}

export function defaultAgentCap() {
  return {
    fork: 'none',
    ask: ['digest'],
    steer: false,
    queue: { supported: true, durable: false },
    withdraw: false,
    discover: false,
    mcpServers: true,
  }
}

export function defaultScriptedAgents() {
  return [
    {
      id: 'chief',
      kind: 'super',
      name: 'Anywhere',
      state: 'ready',
      engine: { runtime: 'dsh', model: 'mock-mcp-model' },
      capabilities: defaultAgentCap(),
    },
    {
      id: 'agent-1',
      kind: 'cli',
      name: 'Claude Code',
      state: 'ready',
      engine: { runtime: 'claude', model: 'claude-sonnet' },
      capabilities: {
        fork: 'none',
        ask: ['digest'],
        steer: true,
        queue: { supported: true, durable: false },
        withdraw: true,
        discover: false,
        mcpServers: true,
      },
    },
    {
      id: 'ag_monitor',
      kind: 'server-bot',
      name: '监控员',
      state: 'ready',
      engine: { runtime: 'dsh', model: 'mock-mcp-model' },
      capabilities: defaultAgentCap(),
    },
    {
      id: 'ag_reporter',
      kind: 'server-bot',
      name: '报告员',
      state: 'ready',
      engine: { runtime: 'dsh', model: 'mock-mcp-model' },
      capabilities: defaultAgentCap(),
    },
  ]
}

export async function makeEnv(opts = {}) {
  delete process.env.AA_SSH_TARGET

  const secrets = opts.secrets ?? createSecretTracker()
  const root = createIsolatedRoot(opts.prefix ?? 'aa-projects-e2e-')
  const basePids = baselineProcessIds()
  const spawnedChildPids = new Set()
  const cleanupStack = new CleanupStack()
  const logs = []

  const useBrowser = Boolean(opts.browser ?? false)
  const useWebProxy = Boolean(opts.webProxy ?? useBrowser)
  const useMockLlm = Boolean(opts.mockLlm ?? opts.dsh ?? false)

  let pg = null
  let core = null
  let webProxy = null
  let browser = null
  let mockLlm = null
  let cleanupPromise = null
  const devices = []

  const cleanup = async () => {
    if (cleanupPromise) return cleanupPromise
    cleanupPromise = (async () => {
      const errors = []
      try {
        await cleanupStack.run()
      } catch (e) {
        errors.push(e)
      }

      if (core?.mcpSync?.queue && core.mcpSync.queue.size > 0) {
        await waitFor(() => !core?.mcpSync?.queue || core.mcpSync.queue.size === 0, 'mcpSync queue drain', 5000).catch((e) =>
          errors.push(e),
        )
      }

      if (core) {
        await core.stop().catch((e) => errors.push(e))
        core = null
      }

      if (pg) {
        await pg.stop().catch((e) => errors.push(e))
        pg = null
      }

      try {
        await assertNoStrayProcesses(root, basePids, spawnedChildPids, opts.strictNoOrphans !== false)
      } catch (e) {
        errors.push(e)
      }

      rmSync(root, { recursive: true, force: true })

      try {
        secrets.assertNoSecretLeaks(logs, 'Core captured logs')
      } catch (e) {
        errors.push(e)
      }

      assert.equal(existsSync(root), false, `Temp root ${root} still exists after cleanup`)
      if (errors.length > 0) throw errors[0]
    })()
    return cleanupPromise
  }

  try {
    let dbUrl
    if (opts.pgUrl && opts.standalonePg !== true) {
      const createDatabase = await loadCreateDatabase()
      const dbName = `prj_${randomBytes(5).toString('hex')}`
      dbUrl = await createDatabase(opts.pgUrl, dbName)
      try {
        const pw = new URL(opts.pgUrl).password
        if (pw) secrets.track(pw)
      } catch {
        // ignore
      }
    } else {
      const startEmbedded = await loadStartEmbedded()
      pg = await startEmbedded({ dir: join(root, 'pg') })
      dbUrl = pg.url
      try {
        const pw = new URL(pg.url).password
        if (pw) secrets.track(pw)
      } catch {
        // ignore
      }
    }

    const adminToken = secrets.track(`aa-admin-${randomBytes(24).toString('base64url')}`)
    const log = createRootLogger({
      level: opts.logLevel ?? 'debug',
      destination: {
        write(line) {
          logs.push(line)
          return true
        },
      },
    })

    const cfg = loadConfig({
      AA_DATA_DIR: join(root, 'data'),
      AA_VAULT: join(root, 'vault'),
      AA_ADMIN_TOKEN: adminToken,
      AA_HOST: '127.0.0.1',
      AA_PORT: '0',
      AA_LOG_LEVEL: opts.logLevel ?? 'debug',
      AA_TRUST_PROXY: 'true',
      AA_HEARTBEAT_MS: '60000',
      AA_RPC_TIMEOUT_MS: '5000',
      AA_REST_RATE_PER_MIN: '100000',
      AA_DOC_WRITES_PER_MIN: '10000',
      AA_STREAM_MAX_BACKLOG: '65536',
      AA_EXTRACT_ENABLED: 'false',
      AA_ANALYTICS_ENABLED: 'false',
      ...(opts.config ?? {}),
    })

    core = await bootCore(cfg, log, new Db(dbUrl, log), {
      tokenizer: false,
      ...(opts.docNow ? { docNow: opts.docNow } : {}),
      ...(opts.chiefNow ? { chiefNow: opts.chiefNow } : {}),
      ...(opts.summarizer ? { summarizer: opts.summarizer } : {}),
    })

    const corePort = core.app.server.address().port
    const baseUrl = `http://127.0.0.1:${corePort}`
    const wsUrl = `ws://127.0.0.1:${corePort}/api/v1/link`
    const http = createHttpClient(baseUrl, adminToken, secrets)
    const tokens = createTokenHelpers(http, secrets)
    const mcp = createMcpClient(baseUrl, adminToken, secrets)

    if (useWebProxy) {
      webProxy = await startWebProxy(corePort, cleanupStack)
    }

    if (useMockLlm && !opts.llmUrl) {
      mockLlm = await startMockLlmServer(opts.mockLlmOpts ?? (typeof opts.mockLlm === 'object' ? opts.mockLlm : undefined))
      cleanupStack.register(async () => {
        await mockLlm.close()
      })
    }

    if (useBrowser) {
      browser = await launchBrowser(cleanupStack, { root })
    }

    const addDevice = async (devOpts = {}) => {
      const idx = devices.length + 1
      const devName = devOpts.name ?? `E2E Device ${idx}`
      const paired = await tokens.pairDevice(devName, devOpts.scope ?? 'write', devOpts.platform ?? 'macos')
      const dev = new TestDevice({ wsUrl }, paired.token, devName)
      let revision = devOpts.revision ?? 1
      dev.agents = devOpts.agents ? [...devOpts.agents] : defaultScriptedAgents()
      dev.tools = devOpts.tools ? [...devOpts.tools] : []

      const calls = {
        sessionOpen: [],
        sessionSend: [],
        sessionStop: [],
        sessionArchive: [],
        sessionConfigure: [],
        botCreate: [],
        botDelete: [],
        leaseAcquire: [],
        leaseRelease: [],
        mcpTest: [],
        mcpSync: [],
      }

      dev.handlers.set('node.session.open', async (params) => {
        calls.sessionOpen.push(params)
        if (typeof devOpts.onSessionOpen === 'function') return await devOpts.onSessionOpen(params)
        const now = Date.now()
        const session = {
          id: params.sessionId ?? `ses_${randomBytes(6).toString('hex')}`,
          agentId: params.agentId,
          deviceId: paired.deviceId,
          title: params.title ?? 'E2E Session',
          cwd: params.cwd ?? join(root, 'workspace'),
          engineRef: params.engineRef ?? params.agentId,
          state: 'idle',
          startedBy: params.startedBy ?? 'you',
          writes: Boolean(params.writes),
          permissionMode: params.permissionMode ?? 'read',
          createdAt: now,
          lastAt: now,
        }
        return { session, engineRef: session.engineRef }
      })

      dev.handlers.set('node.session.send', async (params) => {
        calls.sessionSend.push(params)
        if (typeof devOpts.onSessionSend === 'function') return await devOpts.onSessionSend(params)
        return { sessionId: params.sessionId, inputId: params.inputId, landed: 'prompt', queued: false }
      })

      dev.handlers.set('node.session.stop', async (params) => {
        calls.sessionStop.push(params)
        if (typeof devOpts.onSessionStop === 'function') return await devOpts.onSessionStop(params)
        return { stopped: true, droppedInputs: 0 }
      })

      dev.handlers.set('node.session.archive', async (params) => {
        calls.sessionArchive.push(params)
        return { archived: true }
      })

      dev.handlers.set('node.session.configure', async (params) => {
        calls.sessionConfigure.push(params)
        if (typeof devOpts.onSessionConfigure === 'function') return await devOpts.onSessionConfigure(params)
        const existing = await core.store.getMeta(params.sessionId)
        return {
          session: {
            ...(existing ?? { id: params.sessionId, agentId: 'agent-1', deviceId: paired.deviceId, title: 'E2E', state: 'idle', startedBy: 'you', writes: false }),
            ...(params.title !== undefined ? { title: params.title } : {}),
            ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
            ...(params.noProject !== undefined ? { noProject: params.noProject } : {}),
            ...(params.permissionMode !== undefined ? { permissionMode: params.permissionMode } : {}),
            ...(params.model !== undefined ? { model: params.model } : {}),
            ...(params.effort !== undefined ? { effort: params.effort } : {}),
          },
        }
      })

      dev.handlers.set('node.session.list', async () => ({ sessions: [] }))
      dev.handlers.set('node.agent.catalog', async (params) => ({
        agentId: params.agentId,
        models: [{ id: 'mock-mcp-model', name: 'Mock MCP Model' }],
        canSwitch: false,
      }))
      dev.handlers.set('node.agent.commands', async (params) => ({
        agentId: params.agentId,
        commands: [],
        modes: [],
        source: 'runtime',
      }))
      dev.handlers.set('node.session.commands', async (params) => ({
        sessionId: params.sessionId,
        commands: [],
        modes: [],
      }))
      dev.handlers.set('node.workspace.list', async () => ({
        defaultCwd: devOpts.defaultCwd ?? join(root, 'workspace'),
        permissionMode: 'write',
        recentProjects: devOpts.recentProjects ?? [],
        home: join(root, 'home'),
      }))
      dev.handlers.set('node.workspace.browse', async (params) => ({
        path: params?.path ?? join(root, 'workspace'),
        parent: join(root),
        crumbs: [],
        entries: [],
      }))
      dev.handlers.set('node.bot.create', async (params) => {
        calls.botCreate.push(params)
        if (typeof devOpts.onBotCreate === 'function') return await devOpts.onBotCreate(params)
        const trimmedName = String(params.name ?? '').trim()
        if (
          trimmedName.toLowerCase() === 'chief' ||
          dev.agents.some((a) => String(a.name ?? '').trim() === trimmedName)
        ) {
          throw Object.assign(new Error('E_BOT_NAME_TAKEN'), { code: 'E_CONFLICT' })
        }
        const botId = `bot_${randomBytes(4).toString('hex')}`
        const agent = {
          id: botId,
          kind: 'server-bot',
          name: params.name,
          state: 'ready',
          engine: { runtime: 'dsh', model: params.model ?? 'mock-mcp-model' },
          capabilities: defaultAgentCap(),
        }
        dev.agents.push(agent)
        return { agent, sessionId: `ses_${botId}` }
      })
      dev.handlers.set('node.bot.delete', async (params) => {
        calls.botDelete.push(params)
        dev.agents = dev.agents.filter((a) => a.id !== params.agentId)
        return { deleted: true }
      })
      dev.handlers.set('node.lease.acquire', async (params) => {
        calls.leaseAcquire.push(params)
        return {
          lease: {
            leaseId: `lease_${randomBytes(4).toString('hex')}`,
            deviceId: paired.deviceId,
            cwd: params.cwd,
            sessionId: params.sessionId,
            acquiredAt: Date.now(),
          },
        }
      })
      dev.handlers.set('node.lease.release', async (params) => {
        calls.leaseRelease.push(params)
        return { released: true }
      })
      dev.handlers.set('node.mcp.test', async (params) => {
        calls.mcpTest.push(params)
        return { ok: true, latencyMs: 1, serverInfo: { name: 'mock', version: '1.0.0' }, protocolVersion: '2025-11-25', tools: [] }
      })
      const customMcpSync = devOpts.handlers?.['node.mcp.sync']
      let mcpSyncCompleted = 0
      dev.handlers.set('node.mcp.sync', async (params) => {
        calls.mcpSync.push(params)
        try {
          if (typeof customMcpSync === 'function') return await customMcpSync(params)
          return { applied: true, agentCount: Object.keys(params?.agents ?? {}).length, revision: String(params?.revision ?? '1') }
        } finally {
          mcpSyncCompleted += 1
        }
      })

      if (devOpts.handlers) {
        for (const [method, fn] of Object.entries(devOpts.handlers)) {
          if (method === 'node.mcp.sync') continue
          dev.handlers.set(method, fn)
        }
      }

      const hasEligibleMcpAgent = () =>
        dev.agents.some((a) =>
          isSuperAgentEligibleForMcp(a, {
            monitorId: cfg.AA_MONITOR_AGENT_ID,
            reporterId: cfg.AA_REPORTER_AGENT_ID,
          }),
        )

      if (devOpts.connect !== false) {
        const prevSyncCount = calls.mcpSync.length
        const prevSyncCompleted = mcpSyncCompleted
        await dev.connect({ revision })
        await waitFor(() => core.hub.isOnline(paired.deviceId), `device ${paired.deviceId} online`)
        if (hasEligibleMcpAgent()) {
          await waitFor(
            () =>
              calls.mcpSync.length > prevSyncCount &&
              mcpSyncCompleted > prevSyncCompleted &&
              (!core?.mcpSync?.queue || core.mcpSync.queue.size === 0),
            `device ${paired.deviceId} initial node.mcp.sync`,
          )
        } else {
          await waitFor(
            () =>
              calls.mcpSync.length <= mcpSyncCompleted &&
              (!core?.mcpSync?.queue || core.mcpSync.queue.size === 0),
            `device ${paired.deviceId} initial mcpSync settle`,
          )
        }
      }

      const wrapper = {
        id: paired.deviceId,
        deviceId: paired.deviceId,
        name: devName,
        token: paired.token,
        raw: dev,
        calls,
        handlers: dev.handlers,
        notifications: dev.notifications,
        get agents() {
          return dev.agents
        },
        set agents(v) {
          dev.agents = v
        },
        get tools() {
          return dev.tools
        },
        set tools(v) {
          dev.tools = v
        },
        async disconnect({ terminate = false } = {}) {
          if (!core.hub.isOnline(paired.deviceId)) return
          if (terminate) dev.terminate()
          else dev.close()
          await dev.closed
          await waitFor(() => !core.hub.isOnline(paired.deviceId), `device ${paired.deviceId} offline`)
        },
        async reconnect({ revision: rev } = {}) {
          const prevSyncCount = calls.mcpSync.length
          const prevSyncCompleted = mcpSyncCompleted
          revision = rev ?? revision + 1
          await dev.connect({ revision })
          await waitFor(() => core.hub.isOnline(paired.deviceId), `device ${paired.deviceId} online`)
          if (hasEligibleMcpAgent()) {
            await waitFor(
              () =>
                calls.mcpSync.length > prevSyncCount &&
                mcpSyncCompleted > prevSyncCompleted &&
                (!core?.mcpSync?.queue || core.mcpSync.queue.size === 0),
              `device ${paired.deviceId} reconnect node.mcp.sync`,
            )
          } else {
            await waitFor(
              () =>
                calls.mcpSync.length <= mcpSyncCompleted &&
                (!core?.mcpSync?.queue || core.mcpSync.queue.size === 0),
              `device ${paired.deviceId} reconnect mcpSync settle`,
            )
          }
        },
        async upsertSession(id, extra = {}) {
          return await dev.upsertSession(id, extra)
        },
        async appendEvents(sessionId, events) {
          return await dev.append(sessionId, events)
        },
        async sendNodeUpdate() {
          revision += 1
          return await dev.rpc('core.node.update', {
            node: nodeHello(devName, revision, dev.agents, dev.tools ?? []),
          })
        },
        async addAgent(spec) {
          const agent = {
            id: spec.id ?? `ag_${randomBytes(4).toString('hex')}`,
            kind: spec.kind ?? 'cli',
            name: spec.name ?? spec.id ?? 'Agent',
            state: spec.state ?? 'ready',
            engine: spec.engine ?? { runtime: 'claude', model: 'claude-sonnet' },
            capabilities: spec.capabilities ?? defaultAgentCap(),
          }
          dev.agents.push(agent)
          await wrapper.sendNodeUpdate()
          return agent
        },
        rpc: (method, params, extra) => dev.rpc(method, params, extra),
        close: () => dev.close(),
      }

      cleanupStack.register(async () => {
        try {
          const isWsActive = dev.ws && (dev.ws.readyState === 0 || dev.ws.readyState === 1)
          dev.close()
          if (isWsActive) {
            await Promise.race([dev.closed, sleep(250)])
          }
        } catch {
          // ignore
        }
      })

      devices.push(wrapper)
      return wrapper
    }

    const devSpecs = opts.devices
    if (typeof devSpecs === 'number') {
      for (let i = 0; i < devSpecs; i++) await addDevice()
    } else if (Array.isArray(devSpecs)) {
      for (const spec of devSpecs) await addDevice(spec)
    } else if (devSpecs !== false) {
      await addDevice()
    }

    const openAppPage = async (pageOpts = {}) => {
      assert.ok(webProxy, 'openAppPage requires webProxy or browser enabled')
      if (!browser) browser = await launchBrowser(cleanupStack, { root })
      return await openSeededPage(browser, webProxy.url, pageOpts.token ?? adminToken, cleanupStack, pageOpts)
    }

    const openSse = async (path = '/api/v1/client/events', token = adminToken) => {
      const sse = await openSseStream(baseUrl, path, token)
      cleanupStack.register(() => sse.close())
      return sse
    }

    const commitDoc = async (path, body, commitOpts = {}) => {
      const res = await http.post('/api/v1/docs/commit', {
        session: commitOpts.session ?? 'ui',
        lang: commitOpts.lang ?? 'zh',
        writes: [{ path, body, ...(commitOpts.baseRevision !== undefined ? { baseRevision: commitOpts.baseRevision } : {}) }],
        deletes: [],
        ...(commitOpts.description ? { description: commitOpts.description } : {}),
      })
      assert.equal(res.status, 200, `commitDoc(${path}) failed: ${res.text}`)
      assert.equal(res.body?.ok, true, `commitDoc(${path}) not ok: ${res.text}`)
      return res.body
    }

    return {
      root,
      vaultDir: join(root, 'vault'),
      workspaceDir: join(root, 'workspace'),
      workspace2Dir: join(root, 'workspace2'),
      outsideDir: join(root, 'outside'),
      pg,
      db: core.db,
      core,
      baseUrl,
      wsUrl,
      adminToken,
      http,
      tokens,
      mcp,
      devices,
      get device() {
        return devices[0] ?? null
      },
      addDevice,
      webProxy,
      webUrl: webProxy?.url ?? null,
      mockLlm,
      browser,
      logs,
      secrets,
      cleanupStack,
      spawnedChildPids,
      openAppPage,
      openSse,
      commitDoc,
      waitFor,
      ev,
      cleanup,
    }
  } catch (err) {
    await cleanup().catch(() => {})
    throw err
  }
}
