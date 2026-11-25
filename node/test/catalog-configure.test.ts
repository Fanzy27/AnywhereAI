/**
 * node.agent.catalog + node.session.open/configure model·effort·cwd·noProject + honest presence + titles.
 * Real WebSocket (FakeHub) and a fake adapter: no CLI, tmp dirs only.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, CatalogInfo, OpenOptions } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const catalogInfo = (): CatalogInfo => ({
  models: [{ id: 'm1', name: 'Model One', efforts: ['low', 'high'], defaultEffort: 'low' }, { id: 'm2', name: 'Model Two' }],
  model: 'm1', source: 'runtime', canSwitch: true,
})

async function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cat-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const other = join(root, 'other'); mkdirSync(other)
  const hub = await FakeHub.start()
  const opens: OpenOptions[] = []
  let catalogCalls = 0
  const emitters = new Map<string, DraftEmitter>()
  const adapter: AgentAdapter = {
    kind: 'fake',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    catalog: async () => { catalogCalls++; return catalogInfo() },
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => undefined,
    async open(o) {
      opens.push({ ...o })
      const emitter = new DraftEmitter(o.sessionId); emitters.set(o.sessionId, emitter)
      return {
        sessionId: o.sessionId, engineRef: () => o.engineRef ?? 'native-1', whenEngineRef: async () => o.engineRef ?? 'native-1',
        state: () => 'idle', canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async (inputId: string, text: string) => { emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged' }); emitter.emit({ kind: 'turn_started' }) },
        cancel: async () => undefined,
        answer: async () => false, close: async () => undefined,
      }
    },
  }
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [{ id: 'a1', name: 'A1', adapter }], backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('catalog-code-1234')
  await node.link.pair('catalog-code-1234')
  await node.start()
  await waitFor(() => hub.hellos.length > 0, 6000, 'hello')
  return { root, homeDir, workspace, other, hub, node, opens, emitters, catalogCalls: () => catalogCalls }
}

test('catalog: hello carries the real default model; catalog reports models/efforts/source and is cached 60 s', async () => {
  const { hub, node, catalogCalls } = await setup()
  try {
    const hello = hub.hellos[0] as any
    assert.equal(hello.node.agents[0].engine.model, 'm1', 'default model comes from the adapter catalogue')
    assert.deepEqual(hello.node.presence, { state: 'online', active: false }, 'honest presence: no invented activity')
    const cat = await hub.call('node.agent.catalog', { agentId: 'a1' })
    assert.deepEqual(cat.models.map((m: any) => m.id), ['m1', 'm2'])
    assert.deepEqual(cat.models[0].efforts.map((e: any) => e.id), ['low', 'high'])
    assert.equal(cat.models[0].defaultEffort, 'low'); assert.equal(cat.source, 'runtime'); assert.equal(cat.canSwitch, true); assert.equal(cat.model, 'm1')
    await hub.call('node.agent.catalog', { agentId: 'a1' })
    assert.equal(catalogCalls(), 1, '60 s cache: one adapter probe for two calls')
    await assert.rejects(hub.call('node.agent.catalog', { agentId: 'nope' }), (e: any) => e.code === 'E_NO_AGENT')
  } finally { await node.stop(); await hub.close() }
})

test('open/configure apply model and effort, reopen at a turn boundary, change cwd in place, clear with null', async () => {
  const { hub, node, opens, workspace, other } = await setup()
  try {
    const opened = await hub.call('node.session.open', { sessionId: 'S1', agentId: 'a1', mode: 'new', cwd: workspace, writes: true, permissionMode: 'write', title: 'My task', model: 'm2', effort: 'high' })
    assert.equal(opened.session.title, 'My task'); assert.equal(opened.session.titleSource, 'user')
    assert.equal(opens[0]!.model, 'm2'); assert.equal(opens[0]!.effort, 'high'); assert.equal(opens[0]!.title, 'My task')
    assert.equal((await hub.call('node.agent.catalog', { agentId: 'a1' })).model, 'm2', 'catalog current value follows what the adapter actually applied')
    const cfg = await hub.call('node.session.configure', { sessionId: 'S1', cwd: other, noProject: true })
    assert.equal(cfg.session.id, 'S1'); assert.equal(cfg.session.cwd, other); assert.equal(cfg.session.noProject, true)
    assert.equal(opens.at(-1)!.cwd, other, 'cwd change reopens the engine session, same platform session id')
    const cleared = await hub.call('node.session.configure', { sessionId: 'S1', model: null, effort: null })
    assert.equal('model' in cleared.session, false); assert.equal('effort' in cleared.session, false)
    assert.equal(opens.at(-1)!.model, undefined); assert.equal(opens.at(-1)!.effort, undefined)
    // an untitled session says so (the hub owns the visible name), never "New session"
    const untitled = await hub.call('node.session.open', { sessionId: 'S2', agentId: 'a1', mode: 'new', cwd: workspace, writes: false })
    assert.equal(untitled.session.title, ''); assert.equal(untitled.session.titleSource, 'default')
  } finally { await node.stop(); await hub.close() }
})

test('presence: active flips with agent work and is sent as core.presence.update once per change', async () => {
  const { hub, node, emitters } = await setup()
  try {
    await hub.call('node.session.open', { sessionId: 'P1', agentId: 'a1', mode: 'new', cwd: (await hub.call('node.workspace.list', {})).defaultCwd, writes: false })
    const emitter = emitters.get('P1')!
    await hub.call('node.session.send', { sessionId: 'P1', inputId: '00000000-0000-4000-8000-000000000001', text: 'work', when: 'now' })
    await waitFor(() => hub.notifications.some((n) => n.method === 'core.presence.update' && (n.params as any).presence.active === true), 4000, 'presence active')
    emitter.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
    await waitFor(() => (hub.notifications.filter((n) => n.method === 'core.presence.update').at(-1)?.params as any)?.presence.active === false, 4000, 'presence idle')
    const updates = hub.notifications.filter((n) => n.method === 'core.presence.update')
    assert.ok(updates.every((n) => (n.params as any).presence.state === 'online'))
    assert.equal(updates.length, 2, 'one update per real change, not per event')
  } finally { await node.stop(); await hub.close() }
})

test('configure while a turn runs is a clear E_CONFLICT (model switches only at turn boundaries)', async () => {
  const { hub, node, workspace } = await setup()
  try {
    await hub.call('node.session.open', { sessionId: 'B1', agentId: 'a1', mode: 'new', cwd: workspace, writes: false })
    await hub.call('node.session.send', { sessionId: 'B1', inputId: '00000000-0000-4000-8000-000000000002', text: 'run', when: 'now' })
    // the fake prompt does not end the turn: the session stays running
    await waitFor(() => node.sessionMeta('B1')?.state === 'running', 4000, 'running')
    await assert.rejects(hub.call('node.session.configure', { sessionId: 'B1', model: 'm2' }), (e: any) => e.code === 'E_CONFLICT' && e.details?.field === 'model')
  } finally { await node.stop(); await hub.close() }
})
