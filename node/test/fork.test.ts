/**
 * User-facing native session fork (`node.session.fork`): the node forwards to the adapter's optional fork, preserves host
 * error codes, and reports E_FORK_UNSUPPORTED when the runtime has no fork. Fake adapter only; tmp dirs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, AdapterSession, ForkOptions } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

function sessionFor(sessionId: string, fork?: (boundary: 'last_turn_end' | 'now', opts?: ForkOptions) => Promise<{ forkRef: string }>): AdapterSession {
  const emitter = new DraftEmitter(sessionId)
  return {
    sessionId, engineRef: () => 'native-' + sessionId, whenEngineRef: async () => 'native-' + sessionId,
    state: () => 'idle', canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
    onEvent: (cb) => emitter.onEvent(cb),
    prompt: async () => undefined, cancel: async () => undefined, answer: async () => false, close: async () => undefined,
    ...(fork ? { fork } : {}),
  }
}

async function setup(fork?: (boundary: 'last_turn_end' | 'now', opts?: ForkOptions) => Promise<{ forkRef: string }>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-fork-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()
  const adapter: AgentAdapter = {
    kind: 'fake',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: fork ? 'native' : 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => undefined,
    async open(o) { return sessionFor(o.sessionId, fork) },
  }
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [{ id: 'a1', name: 'A1', adapter }], backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('fork-code-1234')
  await node.link.pair('fork-code-1234')
  await node.start()
  await waitFor(() => !!hub.conn, 4000, 'node connected')
  return { hub, node, workspace }
}

const openSession = (hub: FakeHub, workspace: string, sessionId = 'F1') =>
  hub.call('node.session.open', { sessionId, agentId: 'a1', mode: 'new', cwd: workspace, writes: false })

test('fork: forwards the boundary to the adapter and returns the new engine ref', async () => {
  const boundaries: string[] = []
  const { hub, node, workspace } = await setup(async (boundary) => { boundaries.push(boundary); return { forkRef: 'native-fork-1' } })
  try {
    await openSession(hub, workspace)
    const out = await hub.call('node.session.fork', { sessionId: 'F1', boundary: 'last_turn_end', writes: false })
    assert.deepEqual(out, { forkRef: 'native-fork-1' })
    assert.deepEqual(boundaries, ['last_turn_end'])
  } finally { await node.stop(); await hub.close() }
})

test('fork: an engine without a fork is E_FORK_UNSUPPORTED (never a silent snapshot)', async () => {
  const { hub, node, workspace } = await setup()
  try {
    await openSession(hub, workspace)
    await assert.rejects(hub.call('node.session.fork', { sessionId: 'F1', boundary: 'last_turn_end', writes: false }),
      (e: any) => e.code === 'E_FORK_UNSUPPORTED')
  } finally { await node.stop(); await hub.close() }
})

test('fork: unknown session is E_SESSION_NOT_FOUND', async () => {
  const { hub, node } = await setup(async () => ({ forkRef: 'x' }))
  try {
    await assert.rejects(hub.call('node.session.fork', { sessionId: 'nope', boundary: 'last_turn_end', writes: false }),
      (e: any) => e.code === 'E_SESSION_NOT_FOUND')
  } finally { await node.stop(); await hub.close() }
})

test('fork: forwards upToAt and preserves structured error details from adapter', async () => {
  const received: Array<{ boundary: string; upToAt?: number }> = []
  let failOnce = false
  const { hub, node, workspace } = await setup(async (boundary, opts) => {
    received.push({ boundary, ...(opts?.upToAt !== undefined ? { upToAt: opts.upToAt } : {}) })
    if (failOnce) {
      throw Object.assign(new Error('busy'), { code: 'E_CONFLICT', details: { reason: 'fork_busy' } })
    }
    return { forkRef: 'native-fork-2' }
  })
  try {
    await openSession(hub, workspace)
    const out = await hub.call('node.session.fork', { sessionId: 'F1', boundary: 'last_turn_end', writes: false, upToAt: 123456 })
    assert.deepEqual(out, { forkRef: 'native-fork-2' })
    assert.deepEqual(received, [{ boundary: 'last_turn_end', upToAt: 123456 }])

    failOnce = true
    await assert.rejects(
      hub.call('node.session.fork', { sessionId: 'F1', boundary: 'last_turn_end', writes: false }),
      (e: any) => e.code === 'E_CONFLICT' && e.details?.reason === 'fork_busy',
    )
  } finally { await node.stop(); await hub.close() }
})

test('fork: forwards middle-node cutoff metadata (upToTurn, totalCompletedTurns, historicalCut) to adapter', async () => {
  const received: Array<{ boundary: string; opts?: ForkOptions }> = []
  const { hub, node, workspace } = await setup(async (boundary, opts) => {
    received.push({ boundary, opts })
    return { forkRef: 'native-fork-mid' }
  })
  try {
    await openSession(hub, workspace)
    const out = await hub.call('node.session.fork', {
      sessionId: 'F1',
      boundary: 'last_turn_end',
      writes: false,
      upToAt: 5000,
      upToTurn: 1,
      totalCompletedTurns: 3,
      historicalCut: true,
    })
    assert.deepEqual(out, { forkRef: 'native-fork-mid' })
    assert.deepEqual(received, [{
      boundary: 'last_turn_end',
      opts: { upToAt: 5000, upToTurn: 1, totalCompletedTurns: 3, historicalCut: true },
    }])
  } finally { await node.stop(); await hub.close() }
})
