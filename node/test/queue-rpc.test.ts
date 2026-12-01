import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { DeviceNode } from '../src/node.ts'
import type { AgentAdapter, AdapterSession } from '../src/adapters/index.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-qrpc-')))
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function makeStubAdapter(opts: { canSteer: boolean; steerResult?: boolean }): {
  adapter: AgentAdapter
  prompts: string[]
  steers: string[]
  finishTurn: () => void
  setState: (s: 'idle' | 'running') => void
} {
  const prompts: string[] = []
  const steers: string[] = []
  let state: 'idle' | 'running' | 'closed' = 'idle'
  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0
  let sid = 'S1'

  const session: AdapterSession = {
    sessionId: 'S1',
    engineRef: () => 'eng-1',
    whenEngineRef: () => Promise.resolve('eng-1'),
    state: () => state,
    canSteer: () => opts.canSteer,
    activeTasks: () => (state === 'running' ? 1 : 0),
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    prompt: async (_id, text) => {
      prompts.push(text)
      state = 'running'
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    ...(opts.canSteer ? {
      steer: async (_id, text) => {
        steers.push(text)
        if (opts.steerResult === false) return false
        emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
        return true
      },
    } : {}),
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }

  const adapter: AgentAdapter = {
    kind: 'stub',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    capabilities: () => ({ fork: 'none', ask: [], steer: opts.canSteer, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
    open: async (o) => { sid = o.sessionId; state = 'idle'; return session },
    dispose: async () => {},
  }

  return {
    adapter,
    prompts,
    steers,
    setState: (s) => { state = s },
    finishTurn: () => {
      state = 'idle'
      emit?.({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
  }
}

async function setup(agents: Array<{ id: string; adapter: AgentAdapter }>) {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const hub = await FakeHub.start()
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } })
  const node = new DeviceNode({
    hubUrl: hub.url, stateDir, locations, homeDir, store,
    device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents,
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-code-queue-1')
  try {
    await node.link.pair('pair-code-queue-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 6000, 'hello')
  } catch (e) {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
    throw e
  }
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })
  return { root, hub, node, work }
}

test('node.session.queue_edit preserves >200-char text and withdraw removes without cancelling turn', async () => {
  const stub = makeStubAdapter({ canSteer: false })
  const s = await setup([{ id: 'stub-1', adapter: stub.adapter }])
  try {
    await s.hub.call('node.session.open', { agentId: 'stub-1', mode: 'new', cwd: s.work, writes: false, sessionId: 'Q1' })
    await s.hub.call('node.session.send', { sessionId: 'Q1', inputId: U(1), text: 'first running turn', when: 'now' })
    const longOriginal = 'A'.repeat(260) + ' original tail'
    const longSecond = 'B'.repeat(260) + ' drop me'
    const r1 = await s.hub.call('node.session.send', { sessionId: 'Q1', inputId: U(2), text: longOriginal, when: 'after_turn' })
    const r2 = await s.hub.call('node.session.send', { sessionId: 'Q1', inputId: U(3), text: longSecond, when: 'after_turn' })
    assert.equal(r1.landed, 'queue'); assert.equal(r2.landed, 'queue')

    const longEdited = 'E'.repeat(260) + ' FULL EDITED TAIL'
    const editRes = await s.hub.call('node.session.queue_edit', { sessionId: 'Q1', inputId: U(2), text: longEdited })
    assert.equal(editRes.updated, true)
    assert.equal(editRes.queue.items.length, 2)
    assert.equal(editRes.queue.items[0].preview.length, 200)

    const wdRes = await s.hub.call('node.session.withdraw', { sessionId: 'Q1', inputId: U(3) })
    assert.equal(wdRes.withdrawn, true)
    assert.equal(wdRes.queue.items.length, 1)

    const missEdit = await s.hub.call('node.session.queue_edit', { sessionId: 'Q1', inputId: U(99), text: 'x' })
    assert.equal(missEdit.updated, false); assert.equal(missEdit.code, 'not_queued')

    // Finish turn 1 -> queue drains the FULL (>200 chars) edited text, not truncated preview
    stub.finishTurn()
    await waitFor(() => stub.prompts.length === 2, 4000, 'flushed edited prompt')
    assert.equal(stub.prompts[1], longEdited)
  } finally {
    await s.node.stop(); await s.hub.close(); rmSync(s.root, { recursive: true, force: true })
  }
})

test('node.session.queue_steer handles steer success, steer_rejected, unsupported, and idle prompt fallback', async () => {
  const canSteerStub = makeStubAdapter({ canSteer: true, steerResult: true })
  const rejectStub = makeStubAdapter({ canSteer: true, steerResult: false })
  const noSteerStub = makeStubAdapter({ canSteer: false })
  const s = await setup([
    { id: 'steer-ok', adapter: canSteerStub.adapter },
    { id: 'steer-rej', adapter: rejectStub.adapter },
    { id: 'no-steer', adapter: noSteerStub.adapter },
  ])
  try {
    // 1. Running + canSteer + steer succeeds -> full text steered & withdrawn
    await s.hub.call('node.session.open', { agentId: 'steer-ok', mode: 'new', cwd: s.work, writes: false, sessionId: 'QS1' })
    await s.hub.call('node.session.send', { sessionId: 'QS1', inputId: U(10), text: 'turn 1', when: 'now' })
    const longSteer = 'S'.repeat(250) + ' full steer text'
    await s.hub.call('node.session.send', { sessionId: 'QS1', inputId: U(11), text: longSteer, when: 'after_turn' })
    const okRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS1', inputId: U(11) })
    assert.equal(okRes.steered, true); assert.equal(okRes.landed, 'steer')
    assert.equal(okRes.queue.items.length, 0)
    assert.deepEqual(canSteerStub.steers, [longSteer])

    // 2. Running + canSteer + steer returns false -> item stays queued
    await s.hub.call('node.session.open', { agentId: 'steer-rej', mode: 'new', cwd: s.work, writes: false, sessionId: 'QS2' })
    await s.hub.call('node.session.send', { sessionId: 'QS2', inputId: U(20), text: 'turn 1', when: 'now' })
    await s.hub.call('node.session.send', { sessionId: 'QS2', inputId: U(21), text: 'keep me queued', when: 'after_turn' })
    const rejRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS2', inputId: U(21) })
    assert.equal(rejRes.steered, false); assert.equal(rejRes.code, 'steer_rejected')
    assert.equal(rejRes.queue.items.length, 1)

    // 3. Running + !canSteer -> unsupported, stays queued; once idle -> prompt fallback & withdrawn
    await s.hub.call('node.session.open', { agentId: 'no-steer', mode: 'new', cwd: s.work, writes: false, sessionId: 'QS3' })
    await s.hub.call('node.session.send', { sessionId: 'QS3', inputId: U(30), text: 'turn 1', when: 'now' })
    await s.hub.call('node.session.send', { sessionId: 'QS3', inputId: U(31), text: 'promote when idle', when: 'after_turn' })
    const unsupRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS3', inputId: U(31) })
    assert.equal(unsupRes.steered, false); assert.equal(unsupRes.code, 'unsupported')
    assert.equal(unsupRes.queue.items.length, 1)

    noSteerStub.setState('idle')
    const idleRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS3', inputId: U(31) })
    assert.equal(idleRes.steered, true); assert.equal(idleRes.landed, 'prompt')
    assert.equal(idleRes.queue.items.length, 0)
    assert.equal(noSteerStub.prompts[1], 'promote when idle')

    // 4. Unknown inputId -> not_queued
    const missRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS3', inputId: U(99) })
    assert.equal(missRes.steered, false); assert.equal(missRes.code, 'not_queued')

    // 5. Running + !canSteer + stopIfUnsupported=true -> cancels current turn and promotes the chosen item ahead of earlier items
    await s.hub.call('node.session.open', { agentId: 'no-steer', mode: 'new', cwd: s.work, writes: false, sessionId: 'QS4' })
    await s.hub.call('node.session.send', { sessionId: 'QS4', inputId: U(40), text: 'turn 1', when: 'now' })
    await s.hub.call('node.session.send', { sessionId: 'QS4', inputId: U(41), text: 'queued first', when: 'after_turn' })
    await s.hub.call('node.session.send', { sessionId: 'QS4', inputId: U(42), text: 'interrupt second now', when: 'after_turn' })
    const stopSendRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS4', inputId: U(42), stopIfUnsupported: true })
    assert.equal(stopSendRes.steered, true)
    assert.equal(stopSendRes.interrupted, true)
    assert.equal(stopSendRes.stopAndSent, true)
    assert.equal(stopSendRes.landed, 'prompt')
    assert.equal(stopSendRes.queue.items.length, 1)
    assert.equal(stopSendRes.queue.items[0].inputId, U(41))
    assert.equal(noSteerStub.prompts.at(-1), 'interrupt second now')
  } finally {
    await s.node.stop(); await s.hub.close(); rmSync(s.root, { recursive: true, force: true })
  }
})
