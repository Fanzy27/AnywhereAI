/**
 * Subagent catalog/continuation device handlers (inspector-panel contract 2026-11-22 §1). Own work.
 * A fake adapter proves: missing capability degrades to `supported:false` (list) / E_SUBAGENT_UNAVAILABLE (prompt),
 * supported listings pass through unchanged, the prompt forwards exactly childId/text/delivery/requestId, and the host's
 * error code survives the round trip. No real ~/.dsh / ~/.claude / ~/.codex is touched; tmp dirs only.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, AdapterSession, SubagentListOutcome, SubagentPromptInput } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const ENTRY = { id: 'child-1', label: 'explore auth', mode: 'continuable' as const, activity: 'inactive' as const, parentId: 'native-S1', depth: 1, hasChildren: false }

function sessionFor(sessionId: string, hooks: { list?: () => Promise<SubagentListOutcome>; prompt?: (i: SubagentPromptInput) => Promise<{ messageId?: string }>; onCreated?: (ctl: { emitter: DraftEmitter; markClosed: () => void }) => void }): AdapterSession {
  const emitter = new DraftEmitter(sessionId)
  let closed = false
  hooks.onCreated?.({ emitter, markClosed: () => { closed = true } })
  return {
    sessionId, engineRef: () => 'native-' + sessionId, whenEngineRef: async () => 'native-' + sessionId,
    state: () => (closed ? 'closed' : 'idle'), canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
    onEvent: (cb) => emitter.onEvent(cb),
    prompt: async () => undefined, cancel: async () => undefined, answer: async () => false, close: async () => { closed = true },
    ...(hooks.list ? { listSubagents: hooks.list } : {}),
    ...(hooks.prompt ? { promptSubagent: hooks.prompt } : {}),
  }
}

async function setup(hooks: { list?: () => Promise<SubagentListOutcome>; prompt?: (i: SubagentPromptInput) => Promise<{ messageId?: string }>; /** first N opens succeed, later ones fail */ failOpensAfter?: number; onCreated?: (ctl: { emitter: DraftEmitter; markClosed: () => void }) => void } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-subagent-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()
  const opens: string[] = []
  const adapter: AgentAdapter = {
    kind: 'fake',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => undefined,
    async open(o) {
      opens.push(o.sessionId)
      if (hooks.failOpensAfter !== undefined && opens.length > hooks.failOpensAfter) throw new Error('engine did not start')
      return sessionFor(o.sessionId, hooks)
    },
  }
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [{ id: 'a1', name: 'A1', adapter }], backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('subagent-code-1234')
  await node.link.pair('subagent-code-1234')
  await node.start()
  await waitFor(() => !!hub.conn, 4000, 'node connected')
  return { hub, node, opens, workspace }
}

const openSession = (hub: FakeHub, workspace: string, sessionId = 'S1') =>
  hub.call('node.session.open', { sessionId, agentId: 'a1', mode: 'new', cwd: workspace, writes: false })

test('list: an engine without the capability answers supported:false (session is opened, nothing invented)', async () => {
  const { hub, node, opens, workspace } = await setup()
  try {
    await openSession(hub, workspace)
    const before = opens.length
    const out = await hub.call('node.subagent.list', { sessionId: 'S1' })
    assert.deepEqual(out, { supported: false, subagents: [] })
    assert.equal(opens.length, before, 'the session is already open; listing does not reopen it')
    await assert.rejects(hub.call('node.subagent.list', { sessionId: 'nope' }), (e: any) => e.code === 'E_SESSION_NOT_FOUND')
  } finally { await node.stop(); await hub.close() }
})

test('list: the adapter catalog passes through unchanged (id/label/mode/activity/parent/depth/hasChildren)', async () => {
  const { hub, node, workspace } = await setup({ list: async () => ({ supported: true, subagents: [ENTRY, { id: 'child-2', mode: 'one-shot', activity: 'running', parentId: 'child-1', depth: 2, hasChildren: false }] }) })
  try {
    await openSession(hub, workspace)
    const out = await hub.call('node.subagent.list', { sessionId: 'S1' })
    assert.equal(out.supported, true)
    assert.deepEqual(out.subagents, [ENTRY, { id: 'child-2', mode: 'one-shot', activity: 'running', parentId: 'child-1', depth: 2, hasChildren: false }])
    // an adapter that reports its own `supported:false` (e.g. service partially available) is respected too
  } finally { await node.stop(); await hub.close() }
})

test('list: a session that cannot be opened degrades to E_SUBAGENT_UNAVAILABLE, not E_INTERNAL', async () => {
  const { hub, node, workspace } = await setup({ failOpensAfter: 1 })
  try {
    await openSession(hub, workspace)
    // Archive closes the adapter session; the next list must reopen it and the engine then fails to start.
    await hub.call('node.session.archive', { sessionId: 'S1' })
    await assert.rejects(hub.call('node.subagent.list', { sessionId: 'S1' }), (e: any) => e.code === 'E_SUBAGENT_UNAVAILABLE')
    await assert.rejects(hub.call('node.subagent.list', { sessionId: 'unknown' }), (e: any) => e.code === 'E_SESSION_NOT_FOUND')
  } finally { await node.stop(); await hub.close() }
})

test('list: an adapter failure keeps its host code (the hub downgrades it) rather than collapsing to E_INTERNAL', async () => {
  const { hub, node, workspace } = await setup({ list: async () => { throw Object.assign(new Error('catalog query unavailable'), { code: 'E_SUBAGENT_UNAVAILABLE' }) } })
  try {
    await openSession(hub, workspace)
    await assert.rejects(hub.call('node.subagent.list', { sessionId: 'S1' }), (e: any) => e.code === 'E_SUBAGENT_UNAVAILABLE')
  } finally { await node.stop(); await hub.close() }
  const other = await setup({ list: async () => { throw Object.assign(new Error('boom'), { code: 'E_CHIEF_COMMAND_FAILED' }) } })
  try {
    await openSession(other.hub, other.workspace)
    await assert.rejects(other.hub.call('node.subagent.list', { sessionId: 'S1' }), (e: any) => e.code === 'E_INTERNAL')
  } finally { await other.node.stop(); await other.hub.close() }
})

test('prompt: forwards childId/text/delivery/requestId and returns the messageId', async () => {
  const { hub, node, workspace } = await setup({ prompt: async () => ({ messageId: 'msg-42' }) })
  try {
    await openSession(hub, workspace)
    const requestId = '00000000-0000-4000-8000-000000000042'
    const out = await hub.call('node.subagent.prompt', { sessionId: 'S1', childId: 'child-1', text: 'continue please', delivery: 'steer', requestId })
    assert.deepEqual(out, { messageId: 'msg-42' })
  } finally { await node.stop(); await hub.close() }
})

test('prompt: the adapter receives exactly the continuation input; delivery defaults to queue', async () => {
  const seen: SubagentPromptInput[] = []
  const { hub, node, workspace } = await setup({ prompt: async (i) => { seen.push(i); return {} } })
  try {
    await openSession(hub, workspace)
    assert.deepEqual(await hub.call('node.subagent.prompt', { sessionId: 'S1', childId: 'child-1', text: 'hi' }), {})
    assert.deepEqual(seen[0], { childId: 'child-1', text: 'hi', delivery: 'queue' })
    const requestId = '00000000-0000-4000-8000-000000000043'
    await hub.call('node.subagent.prompt', { sessionId: 'S1', childId: 'child-1', text: 'go', delivery: 'steer', requestId })
    assert.deepEqual(seen[1], { childId: 'child-1', text: 'go', delivery: 'steer', requestId })
  } finally { await node.stop(); await hub.close() }
})

test('prompt: an engine without the capability answers E_SUBAGENT_UNAVAILABLE', async () => {
  const { hub, node, workspace } = await setup()
  try {
    await openSession(hub, workspace)
    await assert.rejects(hub.call('node.subagent.prompt', { sessionId: 'S1', childId: 'child-1', text: 'hi' }), (e: any) => e.code === 'E_SUBAGENT_UNAVAILABLE')
  } finally { await node.stop(); await hub.close() }
})

test('prompt: the host error code survives (not-resumable, unavailable); unknown failures become E_INTERNAL', async () => {
  for (const [raised, expected] of [
    [Object.assign(new Error('one-shot child'), { code: 'E_SUBAGENT_NOT_RESUMABLE' }), 'E_SUBAGENT_NOT_RESUMABLE'],
    [Object.assign(new Error('delivery unavailable'), { code: 'E_SUBAGENT_UNAVAILABLE' }), 'E_SUBAGENT_UNAVAILABLE'],
    [Object.assign(new Error('E_CHIEF_COMMAND_FAILED'), { code: 'E_CHIEF_COMMAND_FAILED' }), 'E_INTERNAL'],
  ] as const) {
    const { hub, node, workspace } = await setup({ prompt: async () => { throw raised } })
    try {
      await openSession(hub, workspace)
      await assert.rejects(hub.call('node.subagent.prompt', { sessionId: 'S1', childId: 'child-1', text: 'hi' }), (e: any) => e.code === expected, `${expected} preserved`)
    } finally { await node.stop(); await hub.close() }
  }
})

test('list: a crashed session (non-zero exited) is NOT respawned by passive subagent polling until explicitly reopened', async () => {
  const ctls: Array<{ emitter: DraftEmitter; markClosed: () => void }> = []
  const { hub, node, opens, workspace } = await setup({ onCreated: (ctl) => { ctls.push(ctl) } })
  try {
    await openSession(hub, workspace)
    assert.equal(opens.length, 1)
    // Simulate CLI process exiting immediately with code 2 (e.g., DS policy CLI error).
    ctls[0]!.markClosed()
    ctls[0]!.emitter.emit({ kind: 'exited', code: 2, reason: 'DS policy: Unrecognized CLI option' })
    // Passive node.subagent.list must fail fast with E_SUBAGENT_UNAVAILABLE and NOT spawn a new process.
    await assert.rejects(hub.call('node.subagent.list', { sessionId: 'S1' }), (e: any) => e.code === 'E_SUBAGENT_UNAVAILABLE')
    await assert.rejects(hub.call('node.subagent.list', { sessionId: 'S1' }), (e: any) => e.code === 'E_SUBAGENT_UNAVAILABLE')
    assert.equal(opens.length, 1, 'passive subagent polling must not respawn a crashed process')
    // An explicit user send reopens the session and clears the crash guard.
    await hub.call('node.session.send', { sessionId: 'S1', inputId: '00000000-0000-4000-8000-000000000099', text: 'retry' })
    assert.equal(opens.length, 2, 'explicit send reopens the session')
    const out = await hub.call('node.subagent.list', { sessionId: 'S1' })
    assert.deepEqual(out, { supported: false, subagents: [] })
  } finally { await node.stop(); await hub.close() }
})
