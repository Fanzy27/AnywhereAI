/**
 * Agent login readiness recovery & flicker prevention tests (DeviceNode + FakeHub).
 * Simulates the full real-world flow:
 *   1. Agent boots as `needs_login` with `loginHint`
 *   2. Transient probe errors / `unknown` never cause state flicker
 *   3. Completing CLI login in terminal is picked up automatically by background polling (and stops polling once ready)
 *   4. Manual `node.agent.recheck` RPC and closing/exiting a `__device__` login terminal trigger immediate recovery
 *   5. Opening a session immediately self-heals `needs_login` -> `ready` without waiting for a turn to finish
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode, type TerminalController } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, CatalogInfo } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

interface HelloAgentDecl {
  id: string
  state: string
  loginHint?: string
  engine?: { model?: string }
}

function latestHelloAgents(hub: FakeHub): HelloAgentDecl[] {
  const hello = hub.hellos.at(-1) as { node?: { agents?: HelloAgentDecl[] } } | undefined
  assert.ok(hello?.node?.agents, 'expected hello.node.agents')
  return hello.node.agents
}

function makeFakeTerminalController(): TerminalController & {
  opened: Array<{ terminalId: string; sessionId: string; cwd: string }>
  closed: string[]
  exited: Set<string>
} {
  const opened: Array<{ terminalId: string; sessionId: string; cwd: string }> = []
  const closed: string[] = []
  const exited = new Set<string>()
  return {
    opened,
    closed,
    exited,
    open(p) {
      opened.push({ terminalId: p.terminalId, sessionId: p.sessionId, cwd: p.cwd })
      return { terminalId: p.terminalId, sessionId: p.sessionId, cwd: p.cwd, shell: '/bin/sh', pid: 4242, cols: p.cols, rows: p.rows }
    },
    read(p) {
      const done = exited.has(p.terminalId)
      return { terminalId: p.terminalId, cursor: p.after, truncated: false, chunks: [], status: done ? 'exited' : 'running', exitCode: done ? 0 : null }
    },
    input() { return { accepted: true } },
    resize() { return { accepted: true } },
    close(p) { closed.push(p.terminalId); return { closed: true } },
    async closeSession() {},
    async closeAll() {},
  }
}

test('DeviceNode: automatic background auth recheck recovers needs_login -> ready after terminal login with zero flicker', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-auth-poll-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const tokenFile = join(root, 'cli-auth.token')
  const hub = await FakeHub.start()

  let detectMode: 'file' | 'unknown' | 'throw' = 'file'
  let detectCalls = 0
  let catalogCalls = 0

  const adapter: AgentAdapter = {
    kind: 'acp:cursor',
    async detect() {
      detectCalls++
      if (detectMode === 'throw') throw new Error('transient ssh timeout')
      if (detectMode === 'unknown') return { found: true, signedIn: 'unknown' }
      return { found: true, signedIn: existsSync(tokenFile) ? 'yes' : 'no', version: '2026.12.01' }
    },
    listModels: async () => [],
    async catalog(): Promise<CatalogInfo> {
      catalogCalls++
      if (!existsSync(tokenFile)) return { models: [], canSwitch: false, source: 'static' }
      return { models: [{ id: 'claude-4.5-opus', name: 'Claude 4.5 Opus' }], model: 'claude-4.5-opus', canSwitch: true, source: 'runtime' }
    },
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => undefined,
    async open(o) {
      const emitter = new DraftEmitter(o.sessionId)
      return {
        sessionId: o.sessionId, engineRef: () => 'ref-1', whenEngineRef: async () => 'ref-1',
        state: () => 'idle', canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb), prompt: async () => undefined, cancel: async () => undefined,
        answer: async () => false, close: async () => undefined,
      }
    },
  }

  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'remote-box-mock', platform: 'linux', os: { name: 'Linux' }, app: { name: 'AnywhereAI SSH Relay', version: '0.1.0' } },
    agents: [{ id: 'cursor', name: 'Cursor Agent', adapter }],
    authRecheckIntervalMs: 60,
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('auth-poll-1234')
    await node.link.pair('auth-poll-1234')
    await node.start()
    await waitFor(() => hub.hellos.length > 0, 5000, 'initial hello')

    const initialDecl = latestHelloAgents(hub).find((a) => a.id === 'cursor')
    assert.ok(initialDecl, 'expected cursor agent in initial hello')
    assert.equal(initialDecl.state, 'needs_login')
    assert.equal(initialDecl.loginHint, 'Run `cursor-agent login` in terminal')

    // Transient errors & `unknown` must NEVER flicker state or push spurious node updates
    const updatesBefore = hub.updates.length
    detectMode = 'throw'
    await new Promise((r) => setTimeout(r, 150))
    detectMode = 'unknown'
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(hub.updates.length, updatesBefore, 'transient error/unknown must not trigger spurious core.node.update')

    // Simulate user completing login in terminal (creates native CLI token file)
    detectMode = 'file'
    writeFileSync(tokenFile, 'authenticated', 'utf8')

    // Background polling automatically detects login and pushes core.node.update -> ready
    await waitFor(
      () => hub.updates.some((u: any) => u.agents.some((a: any) => a.id === 'cursor' && a.state === 'ready')),
      5000,
      'auto recovery to ready',
    )
    const readyDecl = (hub.updates.at(-1) as any).agents.find((a: any) => a.id === 'cursor')
    assert.equal(readyDecl.state, 'ready')
    assert.equal(readyDecl.engine.model, 'claude-4.5-opus')
    assert.ok(catalogCalls >= 1)

    // Drain any in-flight passive recheck before snapshotting steady-state counters
    await node.recheckAgents({ passive: true })

    // Once ready, polling stops automatically & transient errors never downgrade back to needs_login
    const callsAfterReady = detectCalls
    const updatesAfterReady = hub.updates.length
    detectMode = 'throw'
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(detectCalls, callsAfterReady, 'background auth timer must stop once all agents are ready')
    assert.equal(hub.updates.length, updatesAfterReady, 'no flicker after ready')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode: manual node.agent.recheck and __device__ terminal close trigger immediate login recovery', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-auth-term-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()
  const terms = makeFakeTerminalController()

  let loggedIn = false
  const adapter: AgentAdapter = {
    kind: 'acp:codebuddy',
    detect: async () => ({ found: true, signedIn: loggedIn ? 'yes' : 'no', version: '2.184.0' }),
    listModels: async () => [],
    catalog: async () => loggedIn
      ? { models: [{ id: 'cb-pro', name: 'CodeBuddy Pro' }], model: 'cb-pro', canSwitch: true, source: 'runtime' }
      : { models: [], canSwitch: false, source: 'static' },
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => undefined,
    async open(o) {
      const emitter = new DraftEmitter(o.sessionId)
      return {
        sessionId: o.sessionId, engineRef: () => 'cb-1', whenEngineRef: async () => 'cb-1',
        state: () => 'idle', canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb), prompt: async () => undefined, cancel: async () => undefined,
        answer: async () => false, close: async () => undefined,
      }
    },
  }

  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'remote-box-cb', platform: 'linux', os: { name: 'Linux' }, app: { name: 'AnywhereAI SSH Relay', version: '0.1.0' } },
    agents: [{ id: 'codebuddy', name: 'CodeBuddy', adapter }],
    remoteTerminals: terms,
    authRecheckIntervalMs: 0, // disable background polling to test explicit triggers cleanly
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('auth-term-1234')
    await node.link.pair('auth-term-1234')
    await node.start()
    await waitFor(() => hub.hellos.length > 0, 5000, 'initial hello')
    assert.equal(latestHelloAgents(hub)[0]?.state, 'needs_login')

    // 1. Explicit recheck before login stays needs_login (changed: false)
    const before = await hub.call('node.agent.recheck', { agentId: 'codebuddy' })
    assert.equal(before.changed, false)
    assert.equal(before.agents[0].state, 'needs_login')

    // 2. Open device-level login terminal (`__device__`, no session required!)
    const opened = await hub.call('node.terminal.open', {
      sessionId: '__device__',
      terminalId: 'term_login_1',
      ownerId: 'admin',
      cols: 80,
      rows: 24,
    })
    assert.equal(opened.terminalId, 'term_login_1')
    assert.equal(opened.sessionId, '__device__')
    assert.equal(terms.opened.length, 1)

    // 3. User finishes login inside terminal and closes it -> immediate automatic recheck & core.node.update
    loggedIn = true
    await hub.call('node.terminal.close', {
      sessionId: '__device__',
      terminalId: 'term_login_1',
      ownerId: 'admin',
    })
    await waitFor(
      () => hub.updates.some((u: any) => u.agents.some((a: any) => a.id === 'codebuddy' && a.state === 'ready')),
      5000,
      'terminal close triggers immediate recheck',
    )
    const after = await hub.call('node.agent.recheck', { agentId: 'codebuddy' })
    assert.equal(after.agents[0].state, 'ready')
    assert.equal(after.agents[0].engine.model, 'cb-pro')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode: opening a session immediately promotes a stale needs_login agent to ready without waiting for turn end', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-auth-open-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()

  const adapter: AgentAdapter = {
    kind: 'acp:cursor',
    detect: async () => ({ found: true, signedIn: 'no' }),
    listModels: async () => [],
    catalog: async () => ({ models: [], canSwitch: false, source: 'static' }),
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => undefined,
    async open(o) {
      const emitter = new DraftEmitter(o.sessionId)
      return {
        sessionId: o.sessionId, engineRef: () => 'live-1', whenEngineRef: async () => 'live-1',
        state: () => 'idle', canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb), prompt: async () => undefined, cancel: async () => undefined,
        answer: async () => false, close: async () => undefined,
      }
    },
  }

  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'remote-box-open', platform: 'linux', os: { name: 'Linux' }, app: { name: 'AnywhereAI SSH Relay', version: '0.1.0' } },
    agents: [{ id: 'cursor', name: 'Cursor Agent', adapter }],
    authRecheckIntervalMs: 0,
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('auth-open-1234')
    await node.link.pair('auth-open-1234')
    await node.start()
    await waitFor(() => hub.hellos.length > 0, 5000, 'initial hello')
    assert.equal(latestHelloAgents(hub)[0]?.state, 'needs_login')

    await hub.call('node.session.open', {
      sessionId: 'ses_open_heal',
      agentId: 'cursor',
      mode: 'new',
      cwd: workspace,
      writes: true,
    })
    await waitFor(
      () => hub.updates.some((u: any) => u.agents.some((a: any) => a.id === 'cursor' && a.state === 'ready')),
      5000,
      'open heals needs_login immediately',
    )
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
