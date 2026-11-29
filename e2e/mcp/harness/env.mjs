import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootCore } from '../../../server/core/src/boot.ts'
import { loadConfig } from '../../../server/core/src/config.ts'
import { Db } from '../../../server/core/src/db/pool.ts'
import { createRootLogger } from '../../../server/core/src/util/logger.ts'
import { TestDevice, nodeHello } from '../../../server/core/test/helpers.ts'
import { startMockLlmServer } from '../mocks/mock-llm-server.mjs'
import { createSecretTracker } from './assertions.mjs'
import { createHttpClient, createTokenHelpers, launchE2EBrowser, openPlaywrightPage } from './client.mjs'

let embeddedModulePromise = null
async function loadStartEmbedded() {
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
  const mod = await embeddedModulePromise
  return mod.startEmbedded
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
}

function listProcessEntries() {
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred, label, ms = 15_000) {
  const deadline = Date.now() + ms
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await sleep(25)
  }
}

function defaultAgentCap() {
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

function defaultScriptedAgents() {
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

function stageDshRuntime(root) {
  const platformDir = fileURLToPath(new URL('../../../', import.meta.url))
  const agentsDir = join(platformDir, 'agents')
  const desktopRuntimeDir = join(platformDir, 'desktop', 'runtime')
  const desktopNodeModules = join(desktopRuntimeDir, 'node_modules')
  if (!existsSync(join(desktopRuntimeDir, 'package.json'))) {
    throw new Error(`Missing desktop runtime anchor at ${join(desktopRuntimeDir, 'package.json')}`)
  }
  if (!existsSync(join(agentsDir, 'dist', 'index.js'))) {
    throw new Error(`Missing built platform/agents/dist/index.js — run npm --prefix platform run build`)
  }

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
  for (const entry of readdirSync(desktopNodeModules)) {
    if (entry === '@anywhereai') continue
    symlinkSync(join(desktopNodeModules, entry), join(nmDir, entry), 'dir')
  }

  const scopeDir = join(nmDir, '@anywhereai')
  mkdirSync(scopeDir, { recursive: true })
  symlinkSync(join(platformDir, 'server', 'core'), join(scopeDir, 'core'), 'dir')
  symlinkSync(join(platformDir, 'packages', 'docs'), join(scopeDir, 'docs'), 'dir')
  symlinkSync(join(platformDir, 'node'), join(scopeDir, 'node'), 'dir')
  symlinkSync(join(platformDir, 'packages', 'protocol'), join(scopeDir, 'protocol'), 'dir')

  const stagedAgentsPkg = join(scopeDir, 'agents')
  mkdirSync(stagedAgentsPkg, { recursive: true })
  cpSync(join(agentsDir, 'package.json'), join(stagedAgentsPkg, 'package.json'))
  cpSync(join(agentsDir, 'dist'), join(stagedAgentsPkg, 'dist'), { recursive: true })
  if (existsSync(join(agentsDir, 'cordis.patch.yml'))) {
    cpSync(join(agentsDir, 'cordis.patch.yml'), join(stagedAgentsPkg, 'cordis.patch.yml'))
  }

  return { dshDir, anchorPath: join(desktopRuntimeDir, 'package.json') }
}

export async function createE2EEnv(opts = {}) {
  delete process.env.AA_SSH_TARGET

  const deviceOpt = opts.device !== undefined ? opts.device : opts.enableDevice !== undefined ? opts.enableDevice : true
  const useDsh = Boolean(opts.dsh ?? opts.enableDsh ?? false)
  const useBrowser = Boolean(opts.browser ?? opts.enableBrowser ?? false)
  const useWebProxy = Boolean(opts.webProxy ?? opts.enableWeb ?? useBrowser)
  const useMockLlm = Boolean(opts.enableMockLlm ?? opts.mockLlm ?? useDsh)

  const secrets = opts.secrets ?? createSecretTracker()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-mcp-e2e-')))
  for (const dir of ['pg', 'data', 'vault', 'workspace', 'home', 'dsh', 'node-state', 'shell']) {
    mkdirSync(join(root, dir), { recursive: true })
  }

  const baselinePids = new Set(listProcessEntries().map((p) => p.pid))
  const spawnedChildPids = new Set()
  const cleanups = []
  const logs = []

  let pg = null
  let core = null
  let webServer = null
  let browser = null
  let deviceWrapper = null
  let dshChild = null
  let dshChannel = null
  let realDeviceNode = null
  let mockLlm = null
  let cleanupPromise = null

  const registerCleanup = (fn) => {
    if (typeof fn === 'function') cleanups.push(fn)
  }

  const cleanup = async () => {
    if (cleanupPromise) return cleanupPromise
    cleanupPromise = (async () => {
      const errors = []

      for (const fn of [...cleanups].reverse()) {
        try {
          await fn()
        } catch (err) {
          errors.push(err)
        }
      }

      if (browser) {
        await browser.close().catch((e) => errors.push(e))
        browser = null
      }

      if (webServer) {
        try {
          webServer.closeAllConnections?.()
          await new Promise((resolveClose) => webServer.close(resolveClose))
        } catch (e) {
          errors.push(e)
        }
        webServer = null
      }

      if (realDeviceNode) {
        await realDeviceNode.stop().catch((e) => errors.push(e))
        realDeviceNode = null
      }
      if (dshChannel) {
        await dshChannel.dispose().catch((e) => errors.push(e))
        dshChannel = null
      }
      if (dshChild) {
        if (dshChild.exitCode === null) {
          try {
            dshChild.kill('SIGTERM')
          } catch {
            // ignore
          }
          await sleep(200)
          if (dshChild.exitCode === null) {
            try {
              dshChild.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
        }
        dshChild = null
      }

      if (deviceWrapper) {
        try {
          await deviceWrapper.close()
        } catch (e) {
          errors.push(e)
        }
        deviceWrapper = null
      }

      if (mockLlm) {
        await mockLlm.close().catch((e) => errors.push(e))
        mockLlm = null
      }

      if (core) {
        await core.stop().catch((e) => errors.push(e))
        core = null
      }

      if (pg) {
        await pg.stop().catch((e) => errors.push(e))
        pg = null
      }

      await sleep(100)
      const stragglers = listProcessEntries().filter(
        (p) =>
          !baselinePids.has(p.pid) &&
          (spawnedChildPids.has(p.pid) || p.command.includes(root)),
      )
      for (const s of stragglers) {
        try {
          process.kill(s.pid, 'SIGKILL')
        } catch {
          // ignore
        }
      }
      if (stragglers.length > 0) await sleep(100)

      const surviving = listProcessEntries().filter(
        (p) =>
          !baselinePids.has(p.pid) &&
          (spawnedChildPids.has(p.pid) || p.command.includes(root)),
      )

      rmSync(root, { recursive: true, force: true })

      secrets.assertNoSecretLeaks(logs, 'Core captured logs')

      assert.equal(surviving.length, 0, `Orphan child processes survived cleanup: ${JSON.stringify(surviving)}`)
      assert.equal(existsSync(root), false, `Temp root ${root} still exists after cleanup`)
      if (opts.strictNoOrphans !== false && stragglers.length > 0) {
        assert.fail(`Orphan child processes required SIGKILL during cleanup: ${JSON.stringify(stragglers)}`)
      }

      if (errors.length > 0) throw errors[0]
    })()
    return cleanupPromise
  }

  try {
    const startEmbedded = await loadStartEmbedded()
    pg = await startEmbedded({ dir: join(root, 'pg') })
    secrets.track(new URL(pg.url).password)

    const adminToken = secrets.track(`aa-admin-${randomBytes(24).toString('base64url')}`)
    const log = createRootLogger({
      level: 'trace',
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
      AA_LOG_LEVEL: 'trace',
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

    core = await bootCore(cfg, log, new Db(pg.url, log), { tokenizer: false })
    const corePort = core.app.server.address().port
    const baseUrl = `http://127.0.0.1:${corePort}`
    const wsUrl = `ws://127.0.0.1:${corePort}/api/v1/link`
    const http = createHttpClient(baseUrl, adminToken, secrets)
    const tokens = createTokenHelpers(http, secrets)

    let webUrl = null
    if (useWebProxy) {
      const distDir = fileURLToPath(new URL('../../../web/dist', import.meta.url))
      assert.ok(existsSync(join(distDir, 'index.html')), `Missing web dist at ${distDir}`)

      let proxyPort = 0
      webServer = createServer((req, res) => {
        const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (urlObj.pathname.startsWith('/api/') || urlObj.pathname === '/healthz') {
          const upstream = httpRequest(
            {
              hostname: '127.0.0.1',
              port: corePort,
              path: req.url,
              method: req.method,
              headers: {
                ...req.headers,
                host: `127.0.0.1:${corePort}`,
                'x-forwarded-host': req.headers.host ?? `127.0.0.1:${proxyPort}`,
                'x-forwarded-proto': 'http',
              },
            },
            (upstreamRes) => {
              res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
              upstreamRes.pipe(res)
            },
          )
          upstream.on('error', () => res.destroy())
          res.on('close', () => upstream.destroy())
          req.pipe(upstream)
          return
        }

        const relPath = urlObj.pathname === '/' ? 'index.html' : urlObj.pathname.replace(/^\/+/, '')
        const resolved = resolve(distDir, relPath)
        if (!resolved.startsWith(distDir + '/') && resolved !== distDir) {
          res.writeHead(403)
          res.end('Forbidden')
          return
        }
        try {
          const buf = readFileSync(resolved)
          res.writeHead(200, { 'content-type': MIME_TYPES[extname(resolved)] ?? 'application/octet-stream' })
          res.end(buf)
        } catch {
          res.writeHead(404)
          res.end('Not found')
        }
      })

      await new Promise((resolveListen, rejectListen) => {
        webServer.once('error', rejectListen)
        webServer.listen(0, '127.0.0.1', () => resolveListen())
      })
      proxyPort = webServer.address().port
      webUrl = `http://127.0.0.1:${proxyPort}`
    }

    if (useMockLlm && !opts.llmUrl) {
      mockLlm = await startMockLlmServer(opts.mockLlmOpts)
    }

    if (deviceOpt !== false && !useDsh) {
      const devCfg = typeof deviceOpt === 'object' && deviceOpt ? deviceOpt : {}
      const devName = devCfg.name ?? 'E2E Scripted Device'
      const paired = await tokens.pairDevice(devName, 'write')
      const dev = new TestDevice({ wsUrl }, paired.token, devName)
      let revision = 1
      dev.agents = devCfg.agents ? [...devCfg.agents] : defaultScriptedAgents()

      const calls = {
        mcpTest: [],
        mcpSync: [],
        botCreate: [],
        botDelete: [],
        sessionOpen: [],
      }

      dev.handlers.set('node.mcp.test', async (params) => {
        calls.mcpTest.push(params)
        if (typeof devCfg.mcpTestHandler === 'function') {
          return await devCfg.mcpTestHandler(params)
        }
        return {
          ok: true,
          latencyMs: 1,
          serverInfo: { name: 'mock-stdio', version: '1.0.0' },
          protocolVersion: '2025-11-25',
          tools: [],
        }
      })

      dev.handlers.set('node.mcp.sync', async (params) => {
        calls.mcpSync.push(params)
        if (typeof devCfg.mcpSyncHandler === 'function') {
          return await devCfg.mcpSyncHandler(params)
        }
        return {
          applied: true,
          agentCount: Object.keys(params?.agents ?? {}).length,
          revision: String(params?.revision ?? '1'),
        }
      })

      dev.handlers.set('node.bot.create', async (params) => {
        calls.botCreate.push(params)
        const agent = {
          id: `bot_${randomBytes(4).toString('hex')}`,
          kind: 'server-bot',
          name: params.name,
          state: 'ready',
          engine: { runtime: 'dsh', model: params.model ?? 'mock-mcp-model' },
          capabilities: defaultAgentCap(),
        }
        dev.agents.push(agent)
        return { agent }
      })

      dev.handlers.set('node.bot.delete', async (params) => {
        calls.botDelete.push(params)
        dev.agents = dev.agents.filter((a) => a.id !== params.agentId)
        return { deleted: true }
      })

      dev.handlers.set('node.session.open', async (params) => {
        calls.sessionOpen.push(params)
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

      dev.handlers.set('node.session.list', async () => ({ sessions: [] }))
      dev.handlers.set('node.session.send', async () => ({ accepted: true }))
      dev.handlers.set('node.session.stop', async () => ({ stopped: true }))
      dev.handlers.set('node.session.archive', async () => ({ archived: true }))
      dev.handlers.set('node.agent.catalog', async (params) => ({
        agentId: params.agentId,
        models: [{ id: 'mock-mcp-model', name: 'Mock MCP Model' }],
        model: 'mock-mcp-model',
        canSwitch: false,
        source: 'static',
      }))
      dev.handlers.set('node.agent.commands', async (params) => ({
        agentId: params.agentId,
        commands: [],
        modes: [],
        source: 'static',
      }))
      dev.handlers.set('node.session.commands', async (params) => ({
        sessionId: params.sessionId,
        commands: [],
        modes: [],
      }))
      dev.handlers.set('node.lease.acquire', async () => ({
        leaseId: `lease_${randomBytes(4).toString('hex')}`,
        granted: true,
      }))
      dev.handlers.set('node.lease.release', async () => ({ released: true }))

      await dev.connect({ revision })
      await waitFor(() => core.hub.isOnline(paired.deviceId), 'scripted device online')

      const sendNodeUpdate = async () => {
        revision += 1
        return await dev.rpc('core.node.update', {
          node: nodeHello(devName, revision, dev.agents, dev.tools ?? []),
        })
      }

      const addBotAgent = async (spec) => {
        const agent = {
          id: spec.id ?? `bot_${randomBytes(4).toString('hex')}`,
          kind: spec.kind ?? 'server-bot',
          name: spec.name ?? 'Bot',
          state: spec.state ?? 'ready',
          engine: spec.engine ?? { runtime: 'dsh', model: 'mock-mcp-model' },
          capabilities: spec.capabilities ?? defaultAgentCap(),
        }
        dev.agents.push(agent)
        await sendNodeUpdate()
        return agent
      }

      deviceWrapper = {
        id: paired.deviceId,
        deviceId: paired.deviceId,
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
        sendNodeUpdate,
        addBotAgent,
        rpc: (method, params, extra) => dev.rpc(method, params, extra),
        close: () => dev.close(),
      }
    }

    if (useDsh) {
      const { dshDir, anchorPath } = stageDshRuntime(root)
      assert.ok(opts.llmUrl || mockLlm, 'dsh mode requires mockLlm or opts.llmUrl')
      const llmEndpoint = opts.llmUrl ?? mockLlm.baseUrl
      const llmApiKey = secrets.track(`mock-llm-${randomBytes(8).toString('hex')}`)
      const chiefPair = await tokens.pairAgent('e2e-dsh-chief')
      const devPairing = await http.post('/api/v1/pairing', { role: 'device', scope: 'write', label: 'e2e-dsh-node' })
      assert.equal(devPairing.status, 200)
      const pairCode = secrets.track(devPairing.body.pairingCode)

      const [{ HostChannel }, { createDshAdapter }, { botList, removeMissingBotAgents, runBotAgentSync }, { DeviceNode, DraftEmitter, fileTokenStore, buildDeviceTools }, { ProtocolError }] =
        await Promise.all([
          import(join(dshDir, 'runtime', 'channel.mjs')),
          import(join(dshDir, 'runtime', 'adapter.mjs')),
          import(join(dshDir, 'runtime', 'bot-host.mjs')),
          import('../../../node/src/index.ts'),
          import('@anywhereai/protocol'),
        ])

      dshChild = fork(join(dshDir, 'runtime', 'host.mjs'), [], {
        cwd: join(root, 'workspace'),
        execArgv: ['--expose-internals'],
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: {
          PATH: process.env.PATH ?? '',
          HOME: join(root, 'home'),
          DSH_HOME: join(root, 'dsh'),
          AA_HOME: root,
          AA_VAULT: join(root, 'vault'),
          AA_DSH_INSTALL_ANCHOR: anchorPath,
          ANYWHERE_HUB_URL: baseUrl,
          ANYWHERE_AGENT_TOKEN: chiefPair.token,
          AA_DSH_ROLE: 'chief',
          AA_MODEL_PROVIDER: 'custom',
          AA_MODEL_ID: 'mock-mcp-model',
          AA_MODEL_PROTOCOL: 'openai-completions',
          AA_MODEL_BASE_URL: llmEndpoint,
          AA_MODEL_API_KEY: llmApiKey,
          AA_MONITOR_BOT: '0',
          AA_REPORTER_BOT: '0',
          ...(opts.dshEnv ?? {}),
        },
      })
      if (dshChild.pid) spawnedChildPids.add(dshChild.pid)
      dshChild.stdout?.on('data', () => {})
      dshChild.stderr?.on('data', (b) => logs.push(`[dsh-stderr] ${String(b)}`))

      dshChannel = new HostChannel(dshChild, { bootTimeoutMs: 90_000 })
      await dshChannel.ready

      const store = fileTokenStore(join(root, 'node-state', 'device-token.json'))
      const locations = {
        home: { path: join(root, 'home'), source: 'env' },
        vault: { path: join(root, 'vault'), source: 'env' },
        workspace: { path: join(root, 'workspace'), source: 'env' },
        shellData: { path: join(root, 'shell'), source: 'env' },
      }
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
      const agents = [{ id: 'chief', name: 'Anywhere', kind: 'super', model: 'mock-mcp-model', eagerResume: true, adapter: chiefAdapter }]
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
      let dshStopping = false
      realDeviceNode = new DeviceNode({
        hubUrl: wsUrl,
        stateDir: join(root, 'node-state'),
        homeDir: join(root, 'home'),
        locations,
        store,
        tools: buildDeviceTools({ locations, homeDir: join(root, 'home'), env: {}, exec: false }),
        device: {
          name: 'E2E DSH Device',
          platform: process.platform === 'darwin' ? 'macos' : 'linux',
          os: { name: process.platform },
          app: { name: 'AnywhereAI Chief', version: '0.1.0' },
        },
        agents,
        botHost,
        capabilities: ['chief', 'dsh-host'],
        monitorAgentId: opts.dshEnv?.ANYWHERE_BOT_AGENT_ID ?? process.env.ANYWHERE_BOT_AGENT_ID,
        reporterAgentId: opts.dshEnv?.ANYWHERE_REPORTER_AGENT_ID ?? process.env.ANYWHERE_REPORTER_AGENT_ID,
        onMcpSync: async (payload) => {
          if (!dshStopping && dshChannel) {
            await dshChannel.request('mcp.sync', payload)
          }
        },
      })
      let botSyncTimer = null
      let pendingBots = []
      let botSyncBooted = false
      const applyBots = (bots) => {
        const visible = pendingBotNames.size === 0 ? botList(bots) : botList(bots).filter((bot) => !pendingBotNames.has(bot.name))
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
      registerCleanup(() => {
        dshStopping = true
        if (botSyncTimer) {
          clearTimeout(botSyncTimer)
          botSyncTimer = undefined
        }
      })

      const pairInfo = await realDeviceNode.link.pair(pairCode)
      secrets.track(pairInfo.deviceToken)
      await realDeviceNode.start()
      const cachedMcpSync = realDeviceNode.getLatestMcpSync?.()
      if (cachedMcpSync && !dshStopping) {
        await dshChannel.request('mcp.sync', cachedMcpSync).catch(() => undefined)
      }
      await waitFor(() => core.hub.isOnline(pairInfo.deviceId), 'DSH DeviceNode online', 30_000)

      deviceWrapper = {
        id: pairInfo.deviceId,
        deviceId: pairInfo.deviceId,
        token: pairInfo.deviceToken,
        node: realDeviceNode,
        channel: dshChannel,
        child: dshChild,
        close: async () => {
          dshStopping = true
          if (realDeviceNode) {
            const node = realDeviceNode
            realDeviceNode = null
            await node.stop()
          }
        },
      }
    }

    if (useBrowser) {
      browser = await launchE2EBrowser({ root })
    }

    const openAppPage = async (pageOpts = {}) => {
      assert.ok(webUrl, 'openAppPage requires webProxy or browser enabled')
      if (!browser) browser = await launchE2EBrowser({ root })
      return await openPlaywrightPage(webUrl, pageOpts.token ?? adminToken, {
        browser,
        root,
        ...pageOpts,
      })
    }

    return {
      root,
      pg,
      core,
      baseUrl,
      wsUrl,
      adminToken,
      device: deviceWrapper,
      webUrl,
      webBaseUrl: webUrl,
      mockLlm,
      browser,
      logs,
      secrets,
      http,
      tokens,
      registerCleanup,
      openAppPage,
      cleanup,
    }
  } catch (err) {
    await cleanup().catch(() => {})
    throw err
  }
}
