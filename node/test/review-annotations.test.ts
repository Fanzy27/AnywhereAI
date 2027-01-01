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

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-rc-node-')))
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function makeAgyLikeAcpAdapter(): {
  adapter: AgentAdapter
  prompts: Array<{ inputId: string; text: string }>
  finishTurn: () => void
} {
  const prompts: Array<{ inputId: string; text: string }> = []
  let state: 'idle' | 'running' | 'closed' = 'idle'
  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0
  let sid = 'S_AGY'

  const session: AdapterSession = {
    sessionId: 'S_AGY',
    engineRef: () => 'acp-agy-1',
    whenEngineRef: () => Promise.resolve('acp-agy-1'),
    state: () => state,
    canSteer: () => false,
    activeTasks: () => (state === 'running' ? 1 : 0),
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    prompt: async (inputId, text, origin) => {
      prompts.push({ inputId, text })
      state = 'running'
      // Matches AcpSession.prompt() (node/src/adapters/acp.ts:1997): emits user_message with inputId & full text
      emit?.({
        sessionId: sid,
        agentPath: [],
        kind: 'user_message',
        input: text,
        inputId,
        ...(origin ? { origin } : {}),
        evidence: 'acknowledged',
        receivedAt: Date.now(),
        source: { streamId: 'acp-agy', seq: ++seq, index: 0 },
      })
    },
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }

  const adapter: AgentAdapter = {
    kind: 'acp',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'agy-1', name: 'Antigravity' }],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
    open: async (o) => { sid = o.sessionId; state = 'idle'; return session },
    dispose: async () => {},
  }

  return {
    adapter,
    prompts,
    finishTurn: () => {
      state = 'idle'
      emit?.({
        sessionId: sid,
        agentPath: [],
        kind: 'turn_ended',
        outcome: { kind: 'completed' },
        receivedAt: Date.now(),
        source: { streamId: 'acp-agy', seq: ++seq, index: 0 },
      })
    },
  }
}

async function setup(adapter: AgentAdapter) {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const hub = await FakeHub.start()
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const locations = resolveLocations({
    homeDir,
    userDataDir: join(root, 'ud'),
    args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') },
  })
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations,
    homeDir,
    store,
    device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0-dev.5' } },
    agents: [{ id: 'agy', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-code-rc-1')
  try {
    await node.link.pair('pair-code-rc-1')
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

test('agy/ACP direct and queued sends preserve reviewComments & quoteRefs cleanly on echoed user_message and queue snapshots', async () => {
  const agy = makeAgyLikeAcpAdapter()
  const s = await setup(agy.adapter)
  try {
    await s.hub.call('node.session.open', { agentId: 'agy', mode: 'new', cwd: s.work, writes: false, sessionId: 'S_AGY' })

    const comment1 = {
      id: 'rc_1',
      path: 'docs/proposal.md',
      fileName: 'proposal.md',
      lineStart: 3,
      quote: '馈，本次把整',
      comment: '111',
    }
    const quote1 = {
      id: 'qr_1',
      path: 'docs/proposal.md',
      fileName: 'proposal.md',
      lineStart: 7,
      quote: '饱满低饱和粉彩',
    }
    const preTurnPrefix = '[Anywhere Pre-Turn Context]\n[File Review Comments]\n1. File: docs/proposal.md (L3)\n   Comment:\n   111\n[/File Review Comments]\n[/Anywhere Pre-Turn Context]'

    // 1. Direct prompt on idle agy work agent
    const id1 = U(1)
    const r1 = await s.hub.call('node.session.send', {
      sessionId: 'S_AGY',
      inputId: id1,
      text: `${preTurnPrefix}\n\n请按评论修改`,
      when: 'now',
      origin: { kind: 'user' },
      reviewComments: [comment1],
      quoteRefs: [quote1],
    }) as { landed: string }
    assert.equal(r1.landed, 'prompt')
    assert.equal(agy.prompts.length, 1)
    assert.ok(agy.prompts[0]!.text.includes('[File Review Comments]'), 'agy receives pre-turn review comments')

    await waitFor(
      () => (s.hub.events.get('S_AGY') ?? []).some((e) => e.draft.kind === 'user_message' && e.draft.inputId === id1),
      4000,
      'direct user_message echo',
    )
    const ev1 = (s.hub.events.get('S_AGY') ?? []).find((e) => e.draft.kind === 'user_message' && e.draft.inputId === id1)!.draft as unknown as Record<string, unknown>
    assert.equal(ev1['input'], '请按评论修改', 'pre-turn context must not leak into visible user_message')
    assert.equal((ev1['reviewComments'] as Array<{ comment: string }>)?.[0]?.comment, '111')
    assert.equal((ev1['quoteRefs'] as Array<{ quote: string }>)?.[0]?.quote, '饱满低饱和粉彩')

    // 2. Queued comment-only send while agy is running
    const comment2 = {
      id: 'rc_2',
      path: 'docs/proposal.md',
      fileName: 'proposal.md',
      lineStart: 7,
      quote: '饱满低饱和粉彩',
      comment: '222',
    }
    const id2 = U(2)
    const r2 = await s.hub.call('node.session.send', {
      sessionId: 'S_AGY',
      inputId: id2,
      text: `${preTurnPrefix}\n\n`,
      when: 'after_turn',
      origin: { kind: 'user' },
      reviewComments: [comment2],
    }) as { landed: string; queue?: { items: Array<Record<string, unknown>> } }
    assert.equal(r2.landed, 'queue')
    assert.equal(r2.queue?.items.length, 1)
    assert.equal(r2.queue?.items[0]?.['preview'], '1 Comment')
    assert.equal(r2.queue?.items[0]?.['textTruncated'], true)
    assert.equal((r2.queue?.items[0]?.['reviewComments'] as Array<{ comment: string }>)?.[0]?.comment, '222')

    // Simulate displayInputs eviction while queued: flushing must rehydrate displayInputs from QueueEntry!
    const recs = (s.node as unknown as { recs: Map<string, { displayInputs?: Map<string, unknown> }> }).recs
    assert.ok(recs.get('S_AGY')?.displayInputs, 'expected displayInputs to be populated before eviction')
    recs.get('S_AGY')!.displayInputs!.clear()

    agy.finishTurn()
    await waitFor(
      () => (s.hub.events.get('S_AGY') ?? []).some((e) => e.draft.kind === 'user_message' && e.draft.inputId === id2),
      4000,
      'queued user_message echo',
    )
    const ev2 = (s.hub.events.get('S_AGY') ?? []).find((e) => e.draft.kind === 'user_message' && e.draft.inputId === id2)!.draft as unknown as Record<string, unknown>
    assert.equal(ev2['input'], '', 'comment-only queued message keeps empty clean input')
    assert.equal((ev2['reviewComments'] as Array<{ comment: string }>)?.[0]?.comment, '222')
  } finally {
    await s.node.stop()
    await s.hub.close()
    rmSync(s.root, { recursive: true, force: true })
  }
})
