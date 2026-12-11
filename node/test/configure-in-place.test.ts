/**
 * In-place model/effort switch for hosts that own the model as a setting (DSH / Super Agent).
 * A fake adapter with `configure` proves the node does NOT reopen the engine session, and that the Super Agent may change
 * model/effort while its permissions still belong to the host.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, CatalogInfo } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const catalogInfo = (): CatalogInfo => ({ models: [{ id: 'm1', name: 'One' }, { id: 'm2', name: 'Two', efforts: ['low', 'high'], defaultEffort: 'low' }], model: 'm1', source: 'runtime', canSwitch: true })

async function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-inplace-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()
  const opens: string[] = []
  const configures: Array<{ sessionId: string; model?: string | null; effort?: string | null }> = []
  const adapter: AgentAdapter = {
    kind: 'fake',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    catalog: async () => catalogInfo(),
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    configure: async (o) => { configures.push(o) },
    dispose: async () => undefined,
    async open(o) {
      opens.push(o.sessionId)
      const emitter = new DraftEmitter(o.sessionId)
      return {
        sessionId: o.sessionId, engineRef: () => 'native-' + o.sessionId, whenEngineRef: async () => 'native-' + o.sessionId,
        state: () => 'idle', canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async () => undefined, cancel: async () => undefined, answer: async () => false, close: async () => undefined,
      }
    },
  }
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [
      { id: 'a1', name: 'A1', adapter },
      { id: 'su', name: 'Super', kind: 'super', adapter },
      { id: 'bot-1', name: 'Researcher', role: '文献综述', kind: 'server-bot', adapter },
    ], backoff: { baseMs: 20, capMs: 100 },
    log: (level: string, message: string, fields?: Record<string, unknown>) => { if (level !== 'debug') console.error('NODE', level, message, JSON.stringify(fields ?? {})) },
  })
  hub.pairCodes.add('inplace-code-1234')
  await node.link.pair('inplace-code-1234')
  await node.start()
  await waitFor(() => !!hub.conn, 4000, 'node connected')
  return { hub, node, opens, configures, workspace }
}

test('model/effort switch is applied in place (no engine reopen) for a host-owned model', async () => {
  const { hub, node, opens, configures, workspace } = await setup()
  try {
    await hub.call('node.session.open', { sessionId: 'S9', agentId: 'a1', mode: 'new', cwd: workspace, writes: false, model: 'm1', effort: 'low' })
    const before = opens.length
    const switched = await hub.call('node.session.configure', { sessionId: 'S9', model: 'm2', effort: 'high' })
    assert.equal(switched.session.model, 'm2'); assert.equal(switched.session.effort, 'high')
    assert.equal(opens.length, before, 'an in-place switch must not reopen the engine session')
    assert.deepEqual(configures.at(-1), { sessionId: 'S9', model: 'm2', effort: 'high' })
    const cleared = await hub.call('node.session.configure', { sessionId: 'S9', model: null, effort: null })
    assert.equal('model' in cleared.session, false)
    assert.deepEqual(configures.at(-1), { sessionId: 'S9', model: null, effort: null })
  } finally { await node.stop(); await hub.close() }
})

test('the Super Agent may change model/effort; its permissions and directory stay host-owned', async () => {
  const { hub, node, configures, workspace } = await setup()
  try {
    await hub.call('node.session.open', { sessionId: 'SU1', agentId: 'su', mode: 'new', cwd: workspace, writes: false })
    const su = await hub.call('node.session.configure', { sessionId: 'SU1', model: 'm2', effort: 'low' })
    assert.equal(su.session.model, 'm2'); assert.equal(su.session.effort, 'low')
    assert.deepEqual(configures.at(-1), { sessionId: 'SU1', model: 'm2', effort: 'low' })
    await assert.rejects(hub.call('node.session.configure', { sessionId: 'SU1', permissionMode: 'read' }), (e: any) => e.code === 'E_FORBIDDEN')
    await assert.rejects(hub.call('node.session.configure', { sessionId: 'SU1', cwd: workspace }), (e: any) => e.code === 'E_FORBIDDEN')
    // Native DSH modeId (`danger-full-access` / `workspace-write` / `read-only`) updates Super Agent in-place without CLI write lease.
    const suWrite = await hub.call('node.session.configure', { sessionId: 'SU1', modeId: 'workspace-write', planMode: false })
    assert.equal(suWrite.session.modeId, 'workspace-write')
    assert.equal(suWrite.session.permissionMode, 'write')
    assert.equal(suWrite.session.writes, false, 'Super Agent DSH preset switch must not acquire CLI write flag/lease')
    const suFull = await hub.call('node.session.configure', { sessionId: 'SU1', modeId: 'danger-full-access', planMode: false })
    assert.equal(suFull.session.modeId, 'danger-full-access')
    assert.equal(suFull.session.permissionMode, 'full')
    assert.equal(suFull.session.writes, false)
  } finally { await node.stop(); await hub.close() }
})

test('each Bot keeps its own role declaration and independent model/effort config on the same node', async () => {
  const { hub, node, workspace } = await setup()
  try {
    const helloBefore = node.buildHello()
    const botDecl = helloBefore.agents.find((a) => a.id === 'bot-1')
    assert.equal(botDecl?.role, '文献综述', 'AgentDecl carries the Bot duty role')

    await hub.call('node.session.open', { sessionId: 'SU-IND', agentId: 'su', mode: 'new', cwd: workspace, writes: false })
    await hub.call('node.session.open', { sessionId: 'BOT-IND', agentId: 'bot-1', mode: 'new', cwd: workspace, writes: false })

    await hub.call('node.session.configure', { sessionId: 'SU-IND', model: 'm2', effort: 'high' })
    await hub.call('node.session.configure', { sessionId: 'BOT-IND', model: 'm1', effort: 'low' })

    const suCat = await hub.call('node.agent.catalog', { agentId: 'su' })
    const botCat = await hub.call('node.agent.catalog', { agentId: 'bot-1' })
    assert.equal(suCat.model, 'm2'); assert.equal(suCat.effort, 'high')
    assert.equal(botCat.model, 'm1'); assert.equal(botCat.effort, 'low')

    const helloAfter = node.buildHello()
    assert.equal(helloAfter.agents.find((a) => a.id === 'su')?.engine.model, 'm2')
    assert.equal(helloAfter.agents.find((a) => a.id === 'bot-1')?.engine.model, 'm1')
  } finally { await node.stop(); await hub.close() }
})
