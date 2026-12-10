/**
 * Server-Side CLI/ACP Agent Scanning & Hot-Connect E2E Verification.
 *
 * Verifies the general server-side capability (`cli-agent-host`) allowing ANY user who installs
 * CLI/ACP agents (Antigravity, Claude, Codex, Cursor, etc.) on their Linux server (`anywhereai-chief`)
 * to scan, hot-connect, use for direct sessions (new + resume, model/effort catalog parity), and
 * select as 7x24 server-mode Bot executors directly from the client — with zero downtime for Chief.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { makeEnv, stopShared, TestDevice, nodeHello, waitFor, type Env } from './helpers.ts'
import { DeviceNode, type DeviceBotHost } from '../../../node/src/node.ts'
import { DraftEmitter } from '../../../node/src/adapters/emitter.ts'
import type { AdapterSession, AgentAdapter, OpenOptions } from '../../../node/src/adapters/types.ts'
import type { StoredCredentials, TokenStore } from '../../../node/src/link/token-store.ts'
import { resolveLocations } from '../../../node/src/locations/resolve.ts'

const REAL_AGY_BIN = process.env['AA_REAL_AGY_BIN'] ?? join(homedir(), '.gemini/bin/agy')

after(async () => {
  await stopShared()
})

function makeMemoryTokenStore(initial: StoredCredentials): TokenStore {
  let creds: StoredCredentials | undefined = { ...initial }
  return {
    load: () => creds,
    save: (c) => { creds = { ...c } },
    clear: () => { creds = undefined },
  }
}

function makeStubAdapter(opts: {
  kind: string
  transport?: 'acp'
  models?: Array<{ id: string; name: string; reasoningEfforts?: string[] }>
  replyPrefix?: string
}): AgentAdapter {
  const sessions = new Map<string, string[]>()
  return {
    kind: opts.kind,
    detect: async () => ({ found: true, signedIn: 'yes', version: '1.0.0-stub' }),
    listModels: async () => (opts.models ?? [{ id: `${opts.kind}-default`, name: `${opts.kind} Default`, reasoningEfforts: ['low', 'medium', 'high'] }]) as any,
    capabilities: () => ({
      fork: 'none',
      ask: ['digest'],
      steer: opts.kind === 'dsh',
      queue: { supported: true, durable: false, ...(opts.kind === 'dsh' ? { unifiedWakes: true } : {}) },
      withdraw: opts.kind === 'dsh',
      discover: false,
      ...(opts.transport ? { transport: opts.transport } : {}),
      mcpServers: true,
    }),
    open: async (openOpts: OpenOptions): Promise<AdapterSession> => {
      const emitter = new DraftEmitter(openOpts.sessionId)
      let closed = false
      const engineRefVal = openOpts.engineRef ?? `${opts.kind}_ref_${openOpts.sessionId}`
      if (!sessions.has(engineRefVal)) sessions.set(engineRefVal, [])
      return {
        sessionId: openOpts.sessionId,
        engineRef: () => engineRefVal,
        whenEngineRef: async () => engineRefVal,
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        state: () => (closed ? 'closed' : 'idle'),
        onEvent: (fn) => emitter.onEvent(fn),
        prompt: async (inputId, text, origin) => {
          sessions.get(engineRefVal)?.push(text)
          emitter.emit({ kind: 'user_message', inputId, input: text, evidence: 'acknowledged', ...(origin ? { origin } : {}) })
          emitter.emit({ kind: 'turn_started' })
          emitter.emit({ kind: 'text_delta', text: `${opts.replyPrefix ?? opts.kind.toUpperCase()}_OK:${text.slice(0, 80)}` })
          emitter.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
        },
        answer: async () => false,
        cancel: async () => {},
        close: async () => { closed = true },
      }
    },
    dispose: async () => {},
  }
}

async function waitForRootTurnEnded(
  env: Env,
  sessionId: string,
  minTurns: number,
  timeoutMs = 120_000,
): Promise<Array<{ kind?: string; outcome?: { kind?: string; failure?: string; message?: string }; agentPath?: unknown[] }>> {
  let matched: Array<{ kind?: string; outcome?: { kind?: string; failure?: string; message?: string }; agentPath?: unknown[] }> = []
  await waitFor(async () => {
    const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`)
    if (snap.status !== 200) return false
    const evs = (snap.body?.events ?? []) as Array<{ kind?: string; outcome?: { kind?: string; failure?: string; message?: string }; agentPath?: unknown[] }>
    matched = evs.filter((e) => e.kind === 'turn_ended' && (!Array.isArray(e.agentPath) || e.agentPath.length === 0))
    return matched.length >= minTurns
  }, timeoutMs, 300)
  return matched
}

async function readSessionAssistantTexts(env: Env, sessionId: string): Promise<string> {
  const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`)
  assert.equal(snap.status, 200)
  const evs = (snap.body?.events ?? []) as Array<{ kind?: string; text?: string; agentPath?: unknown[] }>
  return evs
    .filter((e) => e.kind === 'text_delta' && (!Array.isArray(e.agentPath) || e.agentPath.length === 0) && typeof e.text === 'string')
    .map((e) => e.text)
    .join('')
}

async function cleanupAgyBotAppDataDirs(botIds: readonly string[]): Promise<void> {
  const geminiDir = join(homedir(), '.gemini')
  for (const id of botIds) {
    if (!id || typeof id !== 'string') continue
    const safe = id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
    const dir = join(geminiDir, `aa-bot-${safe}`)
    if (existsSync(dir)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// TEST 1: Deterministic Hub REST ↔ Server DeviceNode Scan / Hot-Attach / Persistence / Error Gates
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
test('Server CLI Scan 1: scan, hot-connect with zero Chief downtime, Bot server-mode selection, persistence across restart, live detach & readable errors', async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'aa-srv-scan-stub-'))
  const vaultDir = join(tmpRoot, 'vault')
  const stateDir = join(tmpRoot, 'node-state')
  const workspaceDir = join(tmpRoot, 'workspace')
  const cliHomeDir = join(tmpRoot, 'cli-home')
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(cliHomeDir, { recursive: true })

  const env = await makeEnv({
    AA_DATA_DIR: join(tmpRoot, 'core-data'),
    AA_VAULT: vaultDir,
    AA_RPC_TIMEOUT_MS: '15000',
    AA_HELLO_TIMEOUT_MS: '15000',
  })

  const dshAdapter = makeStubAdapter({ kind: 'dsh', replyPrefix: 'CHIEF_ALIVE' })
  const agyStubAdapter = makeStubAdapter({
    kind: 'acp',
    transport: 'acp',
    models: [
      { id: 'gemini-3-pro-high', name: 'Gemini 3 Pro (High)', reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', reasoningEfforts: ['low', 'high'] },
    ],
    replyPrefix: 'SRV_AGY_STUB',
  })
  const cursorStubAdapter = makeStubAdapter({ kind: 'acp', transport: 'acp', replyPrefix: 'SRV_CURSOR_STUB' })

  const serverPair = await env.pairDevice('AnywhereAI Super Agent')
  const legacyPair = await env.pairDevice('Legacy Device')
  const offlinePair = await env.pairDevice('Offline Server')

  const legacyDev = new TestDevice(env, legacyPair.token, 'Legacy Device')
  legacyDev.meta = { capabilities: ['terminal'] }
  legacyDev.agents = [{ ...(nodeHello().agents[0] as any), id: 'claude', kind: 'cli', name: 'Claude' }]

  const botHost: DeviceBotHost = {
    async create(input) {
      return {
        agent: {
          id: `bot_srv_scan_${Date.now().toString(36)}`,
          name: input.name,
          ...(input.role ? { role: input.role } : {}),
          kind: 'server-bot',
          model: 'dsh-default',
          adapter: dshAdapter,
        },
      }
    },
    async delete() { return { deleted: true } },
  }

  const makeServerNode = () => {
    const locs = resolveLocations({
      args: { home: join(tmpRoot, 'aa-home'), vault: join(tmpRoot, 'node-vault'), workspace: workspaceDir },
      homeDir: tmpRoot,
      userDataDir: join(tmpRoot, 'shell-data'),
    })
    return new DeviceNode({
      hubUrl: env.wsUrl,
      stateDir,
      locations: locs,
      homeDir: tmpRoot,
      store: makeMemoryTokenStore({ deviceId: serverPair.deviceId, deviceToken: serverPair.token, hubUrl: env.wsUrl }),
      device: { id: serverPair.deviceId, name: 'AnywhereAI Super Agent', platform: 'linux', os: { name: 'linux' }, app: { name: 'anywhere-chief', version: '0.1.2' } },
      capabilities: ['chief', 'dsh-host', 'server-bot-host'],
      botHost,
      authRecheckIntervalMs: 0,
      agents: [{ id: 'chief', name: 'Anywhere', kind: 'super', adapter: dshAdapter }],
      cliAgentHost: {
        enabled: true,
        cliHomeDir,
        extraSearchDirs: ['/usr/local/bin', join(cliHomeDir, '.gemini', 'bin')],
        scanImpl: async (opts) => {
          const sel = new Set(opts.selectedIds ?? [])
          return [
            {
              id: 'antigravity',
              name: 'Antigravity',
              command: 'agy',
              installed: true,
              selected: sel.has('antigravity'),
              path: '/usr/local/bin/agy',
              version: '1.5.28',
              readiness: 'ready',
              configured: true,
              signedIn: 'yes',
              transport: 'acp',
            },
            {
              id: 'cursor',
              name: 'Cursor Agent',
              command: 'cursor-agent',
              installed: true,
              selected: sel.has('cursor'),
              path: '/usr/local/bin/cursor-agent',
              version: '2.0.0',
              readiness: 'ready',
              configured: true,
              signedIn: 'yes',
              transport: 'acp',
            },
            {
              id: 'codex',
              name: 'Codex',
              command: 'codex',
              installed: false,
              selected: false,
              readiness: 'unavailable',
              configured: false,
            },
          ]
        },
        buildAgentImpl: (id) => {
          if (id === 'antigravity') return { id: 'antigravity', name: 'Antigravity', kind: 'cli', adapter: agyStubAdapter }
          if (id === 'cursor') return { id: 'cursor', name: 'Cursor Agent', kind: 'cli', adapter: cursorStubAdapter }
          throw new Error(`unsupported test agent ${id}`)
        },
      },
    })
  }

  let serverNode = makeServerNode()

  try {
    await serverNode.start()
    await legacyDev.connect()
    await waitFor(async () => env.hub.isOnline(serverPair.deviceId), 15_000)

    // 1. Server starts with ONLY chief and advertises `cli-agent-host`
    const devs0 = await env.http('GET', '/api/v1/devices')
    assert.equal(devs0.status, 200)
    const srvDev0 = (devs0.body.devices as Array<any>).find((d) => d.id === serverPair.deviceId)
    assert.ok(srvDev0)
    assert.ok(srvDev0.meta?.capabilities?.includes('cli-agent-host'), `expected cli-agent-host in ${JSON.stringify(srvDev0.meta)}`)
    assert.deepEqual((srvDev0.agents as Array<any>).map((a) => a.id), ['chief'])

    // Open a Chief session BEFORE scanning/enabling to prove zero Chief downtime
    const chiefOpen = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: serverPair.deviceId, agentId: 'chief', title: 'Chief Before Scan' },
    })
    assert.equal(chiefOpen.status, 201, JSON.stringify(chiefOpen.body))
    const chiefSessionId = chiefOpen.body.session.id as string

    // 2. Scan server device via Hub REST API
    const scan1 = await env.http('POST', `/api/v1/devices/${encodeURIComponent(serverPair.deviceId)}/agents/scan`, {
      body: { force: true },
    })
    assert.equal(scan1.status, 200, JSON.stringify(scan1.body))
    assert.equal(scan1.body.deviceId, serverPair.deviceId)
    assert.equal(scan1.body.cliHomeDir, cliHomeDir)
    assert.deepEqual(scan1.body.enabledIds, [])
    const agScanned = (scan1.body.agents as Array<any>).find((a) => a.id === 'antigravity')
    assert.equal(agScanned?.installed, true)
    assert.equal(agScanned?.selected, false)
    assert.equal(agScanned?.readiness, 'ready')

    // 3. Readable error gates BEFORE enabling
    const errUninstalled = await env.http('POST', `/api/v1/devices/${encodeURIComponent(serverPair.deviceId)}/agents/enable`, {
      body: { add: ['codex'] },
    })
    assert.equal(errUninstalled.status, 503, JSON.stringify(errUninstalled.body))
    assert.equal(errUninstalled.body.error.code, 'E_AGENT_UNAVAILABLE')

    const errReserved = await env.http('POST', `/api/v1/devices/${encodeURIComponent(serverPair.deviceId)}/agents/enable`, {
      body: { remove: ['chief'] },
    })
    assert.equal(errReserved.status, 400, JSON.stringify(errReserved.body))
    assert.equal(errReserved.body.error.code, 'E_VALIDATION')

    const errEmpty = await env.http('POST', `/api/v1/devices/${encodeURIComponent(serverPair.deviceId)}/agents/enable`, {
      body: {},
    })
    assert.equal(errEmpty.status, 400)
    assert.equal(errEmpty.body.error.code, 'E_VALIDATION')

    const errLegacy = await env.http('POST', `/api/v1/devices/${encodeURIComponent(legacyPair.deviceId)}/agents/scan`, { body: {} })
    assert.equal(errLegacy.body.error.code, 'E_UNSUPPORTED_METHOD')

    const errOffline = await env.http('POST', `/api/v1/devices/${encodeURIComponent(offlinePair.deviceId)}/agents/scan`, { body: {} })
    assert.equal(errOffline.body.error.code, 'E_DEVICE_OFFLINE')

    // 4. Hot-enable `antigravity` + `cursor` on the live server device!
    const en1 = await env.http('POST', `/api/v1/devices/${encodeURIComponent(serverPair.deviceId)}/agents/enable`, {
      body: { add: ['antigravity', 'cursor'] },
    })
    assert.equal(en1.status, 200, JSON.stringify(en1.body))
    assert.deepEqual(en1.body.enabledIds, ['antigravity', 'cursor'])
    assert.deepEqual(en1.body.addedIds, ['antigravity', 'cursor'])
    assert.deepEqual(en1.body.removedIds, [])

    // Chief session opened earlier still works with ZERO downtime!
    const chiefMsg = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(chiefSessionId)}/messages`, {
      body: { text: 'ping chief after hot-attach' },
    })
    assert.equal(chiefMsg.status, 202, JSON.stringify(chiefMsg.body))
    await waitForRootTurnEnded(env, chiefSessionId, 1, 15_000)
    assert.ok((await readSessionAssistantTexts(env, chiefSessionId)).includes('CHIEF_ALIVE_OK:'))

    // Devices list + Agents list + Catalog immediately expose server `antigravity`!
    const devs1 = await env.http('GET', '/api/v1/devices')
    const srvDev1 = (devs1.body.devices as Array<any>).find((d) => d.id === serverPair.deviceId)
    const srvAgentIds1 = (srvDev1.agents as Array<any>).map((a) => a.id)
    assert.ok(srvAgentIds1.includes('chief'))
    assert.ok(srvAgentIds1.includes('antigravity'))
    assert.ok(srvAgentIds1.includes('cursor'))

    const catRes = await env.http('GET', `/api/v1/agents/antigravity/catalog?deviceId=${encodeURIComponent(serverPair.deviceId)}`)
    assert.equal(catRes.status, 200, JSON.stringify(catRes.body))
    assert.ok(Array.isArray(catRes.body.catalog?.models) && catRes.body.catalog.models.length >= 2)

    // 5. Bot executors picker sees server-hosted `antigravity` as 7x24 server-mode selectable, while keeping `cursor` locked!
    const botRes = await env.http('POST', '/api/v1/bots', { body: { name: 'ServerScanBot', role: 'Ops' } })
    assert.equal(botRes.status, 201, JSON.stringify(botRes.body))
    const botId = botRes.body.agent.id as string

    const execRes = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/executors`)
    assert.equal(execRes.status, 200)
    const agCand = (execRes.body.candidates as Array<any>).find((c) => c.deviceId === serverPair.deviceId && c.agentId === 'antigravity')
    assert.ok(agCand, `expected antigravity server candidate in ${JSON.stringify(execRes.body.candidates)}`)
    assert.equal(agCand.executionMode, 'server')
    assert.equal(agCand.executorKind, 'acp')
    assert.equal(agCand.executorEngine, 'antigravity')
    assert.equal(agCand.offlineCapable, true)
    assert.equal(agCand.selectable, true)
    assert.equal(agCand.capabilityParity.status, 'full')

    const cursorCand = (execRes.body.candidates as Array<any>).find((c) => c.deviceId === serverPair.deviceId && c.agentId === 'cursor')
    assert.ok(cursorCand)
    assert.equal(cursorCand.enabledInPhase, false)
    assert.equal(cursorCand.selectable, false)

    // 6. Restart persistence: stop & recreate server DeviceNode with ONLY [chief]; persisted CLI agents auto-restore!
    await serverNode.stop()
    await waitFor(async () => !env.hub.isOnline(serverPair.deviceId), 10_000)

    serverNode = makeServerNode()
    await serverNode.start()
    await waitFor(async () => env.hub.isOnline(serverPair.deviceId), 15_000)

    await waitFor(async () => {
      const dRes = await env.http('GET', '/api/v1/devices')
      const sd = (dRes.body.devices as Array<any>).find((d) => d.id === serverPair.deviceId)
      const ids = (sd?.agents as Array<any> ?? []).map((a) => a.id)
      return ids.includes('antigravity') && ids.includes('cursor')
    }, 10_000)

    // 7. Live detach removes dynamic CLI agents without affecting Chief
    const dis = await env.http('POST', `/api/v1/devices/${encodeURIComponent(serverPair.deviceId)}/agents/enable`, {
      body: { remove: ['antigravity', 'cursor'] },
    })
    assert.equal(dis.status, 200, JSON.stringify(dis.body))
    assert.deepEqual(dis.body.enabledIds, [])
    assert.deepEqual(dis.body.removedIds, ['antigravity', 'cursor'])

    const devs2 = await env.http('GET', '/api/v1/devices')
    const srvDev2 = (devs2.body.devices as Array<any>).find((d) => d.id === serverPair.deviceId)
    assert.deepEqual((srvDev2.agents as Array<any>).map((a) => a.id), ['chief'])
  } finally {
    await serverNode.stop().catch(() => undefined)
    legacyDev.close()
    await env.close()
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// TEST 2: REAL `agy` Binary Full End-to-End Server Scan -> Hot-Connect -> New + Resume Turn -> 7x24 Server Bot Turn
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
test('Server CLI Scan 2 (REAL agy): scan -> hot-connect -> catalog parity -> new turn + restart + resume recall -> 7x24 server-mode Bot executor turn', async (t) => {
  if (process.env['AA_LIVE_CLI_TEST'] !== '1' || !existsSync(REAL_AGY_BIN)) {
    t.skip('Set AA_LIVE_CLI_TEST=1 with local agy binary installed to run real-binary server CLI scan E2E')
    return
  }

  const tmpRoot = await mkdtemp(join(tmpdir(), 'aa-srv-scan-real-agy-'))
  const vaultDir = join(tmpRoot, 'vault')
  const stateDir = join(tmpRoot, 'node-state')
  const workspaceDir = join(tmpRoot, 'workspace')
  const projectWorkDir = join(workspaceDir, 'srv-agy-proj')
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(projectWorkDir, { recursive: true })

  let simNow = Date.UTC(2026, 11, 10, 4, 0, 0)
  const env = await makeEnv({
    AA_DATA_DIR: join(tmpRoot, 'core-data'),
    AA_VAULT: vaultDir,
    AA_RPC_TIMEOUT_MS: '60000',
    AA_HELLO_TIMEOUT_MS: '20000',
  }, { chiefNow: () => (simNow += 100) })

  const dshAdapter = makeStubAdapter({ kind: 'dsh', replyPrefix: 'CHIEF_ZERO_DOWNTIME' })
  const serverPair = await env.pairDevice('AnywhereAI Super Agent')
  const createdBotIds: string[] = []

  const botHost: DeviceBotHost = {
    async create(input) {
      return {
        agent: {
          id: `bot_srv_real_${Date.now().toString(36)}`,
          name: input.name,
          ...(input.role ? { role: input.role } : {}),
          kind: 'server-bot',
          model: 'dsh-default',
          adapter: dshAdapter,
        },
      }
    },
    async delete() { return { deleted: true } },
  }

  const makeRealServerNode = () => {
    const locs = resolveLocations({
      args: { home: join(tmpRoot, 'aa-home'), vault: join(tmpRoot, 'node-vault'), workspace: workspaceDir },
      homeDir: homedir(),
      userDataDir: join(tmpRoot, 'shell-data'),
    })
    return new DeviceNode({
      hubUrl: env.wsUrl,
      stateDir,
      locations: locs,
      homeDir: homedir(),
      store: makeMemoryTokenStore({ deviceId: serverPair.deviceId, deviceToken: serverPair.token, hubUrl: env.wsUrl }),
      device: { id: serverPair.deviceId, name: 'AnywhereAI Super Agent', platform: 'linux', os: { name: 'linux' }, app: { name: 'anywhere-chief', version: '0.1.2' } },
      capabilities: ['chief', 'dsh-host', 'server-bot-host'],
      botHost,
      authRecheckIntervalMs: 0,
      // Starts with ONLY chief (zero CLI agents pre-wired — mirrors production Linux server!)
      agents: [{ id: 'chief', name: 'Anywhere', kind: 'super', adapter: dshAdapter }],
      cliAgentHost: {
        enabled: true,
        cliHomeDir: homedir(),
        extraSearchDirs: [dirname(REAL_AGY_BIN)],
      },
    })
  }

  let serverNode = makeRealServerNode()

  try {
    await serverNode.start()
    await waitFor(async () => env.hub.isOnline(serverPair.deviceId), 15_000)

    // Open Chief session BEFORE scanning/connecting
    const chiefOpen = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: serverPair.deviceId, agentId: 'chief', title: 'Chief Continuity Check' },
    })
    assert.equal(chiefOpen.status, 201)
    const chiefSessionId = chiefOpen.body.session.id as string

    // 1. Scan real host binaries through Hub REST -> server DeviceNode -> scanHostCliAgents
    const scanRes = await env.http('POST', `/api/v1/devices/${encodeURIComponent(serverPair.deviceId)}/agents/scan`, {
      body: { force: true },
    })
    assert.equal(scanRes.status, 200, JSON.stringify(scanRes.body))
    const agScanned = (scanRes.body.agents as Array<any>).find((a) => a.id === 'antigravity')
    assert.ok(agScanned, `antigravity not found in scan output: ${JSON.stringify(scanRes.body.agents)}`)
    assert.equal(agScanned.installed, true)
    assert.equal(agScanned.selected, false)
    assert.equal(agScanned.readiness, 'ready', `Expected real agy to be ready, got: ${JSON.stringify(agScanned)}`)
    assert.equal(agScanned.signedIn, 'yes')

    // 2. Click "接入" (POST /api/v1/devices/:id/agents/enable { add: ['antigravity'] })
    const enableRes = await env.http('POST', `/api/v1/devices/${encodeURIComponent(serverPair.deviceId)}/agents/enable`, {
      body: { add: ['antigravity'] },
    })
    assert.equal(enableRes.status, 200, JSON.stringify(enableRes.body))
    assert.deepEqual(enableRes.body.enabledIds, ['antigravity'])
    const agDecl = (enableRes.body.declaredAgents as Array<any>).find((a) => a.id === 'antigravity')
    assert.equal(agDecl?.state, 'ready')
    assert.equal(agDecl?.capabilities?.mcpServers, true)

    // Verify Chief has ZERO downtime
    const chiefPing = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(chiefSessionId)}/messages`, {
      body: { text: 'chief still alive' },
    })
    assert.equal(chiefPing.status, 202)
    await waitForRootTurnEnded(env, chiefSessionId, 1, 15_000)

    // 3. Verify real Antigravity model & effort catalog parity
    const catRes = await env.http('GET', `/api/v1/agents/antigravity/catalog?deviceId=${encodeURIComponent(serverPair.deviceId)}`)
    assert.equal(catRes.status, 200, JSON.stringify(catRes.body))
    const models = (catRes.body.catalog?.models ?? []) as Array<{ id: string; name?: string; reasoningEfforts?: string[] }>
    assert.ok(models.length > 0, `Expected real Antigravity models in catalog: ${JSON.stringify(catRes.body)}`)

    // 4. Direct session: New session + Real Turn 1 -> Restart server DeviceNode -> Resume SAME session Turn 2!
    const openRes = await env.http('POST', '/api/v1/sessions', {
      body: {
        deviceId: serverPair.deviceId,
        agentId: 'antigravity',
        cwd: projectWorkDir,
        title: 'Real Server Antigravity E2E',
      },
    })
    assert.equal(openRes.status, 201, JSON.stringify(openRes.body))
    const agySessionId = openRes.body.session.id as string

    const canary = 'SRV_AGY_CANARY_90210'
    const turn1Send = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(agySessionId)}/messages`, {
      body: {
        text: `Remember this exact verification code for our next turn: ${canary}. Reply with ONLY: ACK ${canary}`,
      },
    })
    assert.equal(turn1Send.status, 202, JSON.stringify(turn1Send.body))
    const ended1 = await waitForRootTurnEnded(env, agySessionId, 1, 120_000)
    assert.equal(ended1[0]?.outcome?.kind, 'completed', `Turn 1 did not complete: ${JSON.stringify(ended1)}`)
    const text1 = await readSessionAssistantTexts(env, agySessionId)
    assert.ok(text1.includes(canary), `Expected Turn 1 reply to echo ${canary}, got: ${text1}`)

    // Verify engineRef was persisted before simulating service restart
    const sessMeta1 = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(agySessionId)}`)
    assert.equal(sessMeta1.status, 200)
    assert.ok(sessMeta1.body.session?.engineRef, `Expected persisted engineRef: ${JSON.stringify(sessMeta1.body)}`)

    // Simulate `anywhereai-chief.service` restart (fresh DeviceNode initialized ONLY with [chief]!)
    await serverNode.stop()
    await waitFor(async () => !env.hub.isOnline(serverPair.deviceId), 15_000)

    serverNode = makeRealServerNode()
    await serverNode.start()
    await waitFor(async () => env.hub.isOnline(serverPair.deviceId), 15_000)

    // Send Turn 2 to the SAME session -> auto-restores antigravity & resumes real agy conversation!
    const turn2Send = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(agySessionId)}/messages`, {
      body: {
        text: 'What was the exact verification code from my previous message? Reply with ONLY the code.',
      },
    })
    assert.equal(turn2Send.status, 202, JSON.stringify(turn2Send.body))
    const ended2 = await waitForRootTurnEnded(env, agySessionId, 2, 120_000)
    assert.equal(ended2[1]?.outcome?.kind, 'completed', `Turn 2 (resumed) did not complete: ${JSON.stringify(ended2)}`)
    const text2 = await readSessionAssistantTexts(env, agySessionId)
    // Turn 2 should recall the canary again (text2 accumulates Turn 1 + Turn 2; check second occurrence!)
    const occurrences = text2.split(canary).length - 1
    assert.ok(occurrences >= 2, `Expected resumed Turn 2 to recall ${canary} (occurrences=${occurrences}): ${text2}`)

    // 5. Use server-scanned `antigravity` as a 7x24 Server-Mode Bot Executor!
    const botCreate = await env.http('POST', '/api/v1/bots', {
      body: {
        name: 'ServerAgyBot',
        role: 'Server-side Antigravity Bot E2E',
        instructions: 'Always use your anywhere-memory MCP tools when asked to save memory.',
      },
    })
    assert.equal(botCreate.status, 201, JSON.stringify(botCreate.body))
    const botId = botCreate.body.agent.id as string
    createdBotIds.push(botId)

    const execs = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/executors`)
    assert.equal(execs.status, 200)
    const srvAgyCand = (execs.body.candidates as Array<any>).find(
      (c) => c.deviceId === serverPair.deviceId && c.agentId === 'antigravity',
    )
    assert.ok(srvAgyCand)
    assert.equal(srvAgyCand.executionMode, 'server')
    assert.equal(srvAgyCand.executorKind, 'acp')
    assert.equal(srvAgyCand.offlineCapable, true)
    assert.equal(srvAgyCand.selectable, true)
    assert.equal(srvAgyCand.capabilityParity.status, 'full')

    const sw = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: {
        executionMode: 'server',
        executorKind: 'acp',
        targetDeviceId: serverPair.deviceId,
        targetAgentId: 'antigravity',
        reason: 'server_cli_scan_real_e2e',
      },
    })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    assert.equal(sw.body.bot.executionMode, 'server')
    assert.equal(sw.body.bot.executorKind, 'acp')
    assert.equal(sw.body.bot.executorEngine, 'antigravity')
    assert.equal(sw.body.capabilityParity.status, 'full')
    const botSessionId = (sw.body.sessionId ?? sw.body.bot.primarySessionId) as string
    assert.ok(botSessionId, `Expected bot primary sessionId after switch-mode: ${JSON.stringify(sw.body)}`)

    const botMemCanary = 'SRV_BOT_AGY_MEMORY_7733'
    const botMsg = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(botSessionId)}/messages`, {
      body: {
        text: `Call the MCP tool \`memory_write\` with {"mode":"append","entry":"${botMemCanary}: verified on server-scanned Antigravity"}, then reply with ONLY: BOT_MEM_OK ${botMemCanary}`,
      },
    })
    assert.equal(botMsg.status, 202, JSON.stringify(botMsg.body))
    const botEnded = await waitForRootTurnEnded(env, botSessionId, 1, 120_000)
    assert.equal(botEnded[0]?.outcome?.kind, 'completed', `Bot turn failed: ${JSON.stringify(botEnded)}`)

    // Verify clean live-verified capability injection receipt & persisted Bot memory!
    const receiptsRes = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/injection/receipts?limit=5`)
    assert.equal(receiptsRes.status, 200)
    const liveReceipt = (receiptsRes.body.receipts as Array<any>).find((r) => r.liveVerified === true)
    assert.ok(liveReceipt, `Expected liveVerified injection receipt: ${JSON.stringify(receiptsRes.body)}`)
    assert.equal(liveReceipt.driftDetected, false)

    const memRes = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/memory`)
    assert.equal(memRes.status, 200)
    const ownMemoryBody = String(memRes.body.ownMemory?.body ?? memRes.body.combinedText ?? '')
    assert.ok(
      ownMemoryBody.includes(botMemCanary),
      `Expected Bot memory to contain ${botMemCanary}, got: ${JSON.stringify(memRes.body)}`,
    )

    // Emit concise secret-free empirical evidence summary
    console.log(JSON.stringify({
      evidence: 'server-device-cli-scan-real-agy',
      scannedAgent: { id: agScanned.id, version: agScanned.version, readiness: agScanned.readiness, signedIn: agScanned.signedIn, transport: agScanned.transport },
      declaredState: agDecl.state,
      modelCount: models.length,
      sampleModels: models.slice(0, 4).map((m) => ({ id: m.id, efforts: m.reasoningEfforts ?? [] })),
      directTurn1Completed: true,
      restartedAndResumedTurn2RecalledCanary: true,
      serverModeBotExecutor: {
        executionMode: sw.body.bot.executionMode,
        executorKind: sw.body.bot.executorKind,
        executorEngine: sw.body.bot.executorEngine,
        offlineCapable: srvAgyCand.offlineCapable,
        parityStatus: sw.body.capabilityParity.status,
        liveVerifiedReceipt: liveReceipt.liveVerified,
        driftDetected: liveReceipt.driftDetected,
        memoryPersisted: true,
      },
    }, null, 2))
  } finally {
    await serverNode.stop().catch(() => undefined)
    await env.close()
    await cleanupAgyBotAppDataDirs(createdBotIds)
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})
