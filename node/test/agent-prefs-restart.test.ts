/**
 * DeviceNode restart persistence for per-agent applied model/effort (`agent-prefs.json`)
 * and in-place native modeId -> permissionMode / lease sync for Codex & DSH adapters.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, CatalogInfo } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const catalogInfo = (): CatalogInfo => ({
  models: [
    { id: 'm1', name: 'Model One', efforts: ['low', 'high'], defaultEffort: 'low' },
    { id: 'm2', name: 'Model Two', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  ],
  model: 'm1',
  effort: 'low',
  source: 'runtime',
  canSwitch: true,
})

function makeCodexLikeAdapter() {
  const modes = new Map<string, string>()
  const adapter: AgentAdapter = {
    kind: 'codex',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    catalog: async () => catalogInfo(),
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => undefined,
    async configure(o) {
      const nextMode = typeof o.modeId === 'string' ? o.modeId : modes.get(o.sessionId) ?? 'danger-full-access'
      modes.set(o.sessionId, nextMode)
      return { hotSwitched: true, planMode: nextMode === 'plan', modeId: nextMode }
    },
    async open(o) {
      const emitter = new DraftEmitter(o.sessionId)
      modes.set(o.sessionId, o.modeId ?? 'danger-full-access')
      return {
        sessionId: o.sessionId,
        engineRef: () => o.engineRef ?? 'thread-1',
        whenEngineRef: async () => o.engineRef ?? 'thread-1',
        state: () => 'idle',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async () => undefined,
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => undefined,
      }
    },
  }
  return adapter
}

test('DeviceNode persists applied model/effort across restarts, preserves across unrelated configures, and syncs Codex in-place modeId -> permissionMode + lease', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-pref-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const other = join(root, 'other'); mkdirSync(other)
  const stateDir = join(root, 'state')
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const hub = await FakeHub.start()
  hub.pairCodes.add('pref-node-code')

  const makeNode = () => new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations,
    store: fileTokenStore(join(stateDir, 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [{ id: 'codex', name: 'Codex', adapter: makeCodexLikeAdapter() }],
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    // Node instance #1
    const node1 = makeNode()
    await node1.link.pair('pref-node-code')
    await node1.start()
    await waitFor(() => hub.hellos.length >= 1, 6000, 'hello-1')
    try {
      await hub.call('node.session.open', {
        sessionId: 'S1', agentId: 'codex', mode: 'new', cwd: workspace,
        writes: true, permissionMode: 'full', model: 'm2', effort: 'high',
      })
      const cat1 = await hub.call('node.agent.catalog', { agentId: 'codex' })
      assert.equal(cat1.model, 'm2')
      assert.equal(cat1.effort, 'high')

      // Switching only modeId on S1 must NOT wipe saved model/effort, AND must sync Codex permissionMode + write lease!
      const toReadOnly = await hub.call('node.session.configure', { sessionId: 'S1', modeId: 'read-only', planMode: false })
      assert.equal(toReadOnly.session.modeId, 'read-only')
      assert.equal(toReadOnly.session.permissionMode, 'read')
      assert.equal(toReadOnly.session.writes, false)
      assert.equal(node1.leases.get(workspace, 'S1'), undefined, 'read-only releases write lease')

      const toWrite = await hub.call('node.session.configure', { sessionId: 'S1', modeId: 'workspace-write', planMode: false })
      assert.equal(toWrite.session.modeId, 'workspace-write')
      assert.equal(toWrite.session.permissionMode, 'write')
      assert.equal(toWrite.session.writes, true)
      assert.ok(node1.leases.get(workspace, 'S1'), 'workspace-write re-acquires write lease')

      // Changing cwd on another session S2 (without model/effort) must NOT wipe codex's saved m2/high
      await hub.call('node.session.open', { sessionId: 'S2', agentId: 'codex', mode: 'new', cwd: workspace, writes: true, permissionMode: 'write' })
      await hub.call('node.session.configure', { sessionId: 'S2', cwd: other })
      const catStill = await hub.call('node.agent.catalog', { agentId: 'codex' })
      assert.equal(catStill.model, 'm2')
      assert.equal(catStill.effort, 'high')
    } finally {
      await node1.stop()
    }

    // Node instance #2 (simulating full DeviceNode / Desktop restart using the same stateDir)
    const helloBefore = hub.hellos.length
    const node2 = makeNode()
    await node2.start()
    await waitFor(() => hub.hellos.length > helloBefore, 6000, 'hello-2')
    try {
      const catAfterRestart = await hub.call('node.agent.catalog', { agentId: 'codex' })
      assert.equal(catAfterRestart.model, 'm2', 'persisted model survives DeviceNode restart')
      assert.equal(catAfterRestart.effort, 'high', 'persisted effort survives DeviceNode restart')

      // Explicit null clear resets agent-prefs.json back to adapter default
      await hub.call('node.session.configure', { sessionId: 'S1', model: null, effort: null })
      const catCleared = await hub.call('node.agent.catalog', { agentId: 'codex' })
      assert.equal(catCleared.model, 'm1')
      assert.equal(catCleared.effort, 'low')
    } finally {
      await node2.stop()
    }
  } finally {
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
