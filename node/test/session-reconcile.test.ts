import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { DeviceNode } from '../src/node.ts'
import type { AgentAdapter, AdapterSession } from '../src/adapters/index.ts'
import { Outbox } from '../src/link/outbox.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-recon-node-')))

type ControllableEventPayload = SessionEventDraft extends infer U
  ? Omit<U, 'sessionId' | 'agentPath' | 'receivedAt' | 'source'>
  : never

function makeControllableAdapter(): {
  adapter: AgentAdapter
  setState: (s: 'idle' | 'running' | 'closed') => void
  emitEvent: (d: ControllableEventPayload) => void
  closeCount: () => number
} {
  let state: 'idle' | 'running' | 'closed' = 'idle'
  let listener: ((d: SessionEventDraft) => void) | undefined
  let sid = 'S1'
  let seq = 0
  let closes = 0

  const session: AdapterSession = {
    sessionId: 'S1',
    engineRef: () => 'eng-ctrl-1',
    whenEngineRef: () => Promise.resolve('eng-ctrl-1'),
    state: () => state,
    canSteer: () => false,
    activeTasks: () => (state === 'running' ? 1 : 0),
    pendingRequests: () => 0,
    onEvent: (fn) => { listener = fn; return () => { listener = undefined } },
    prompt: async (_id, text) => {
      state = 'running'
      listener?.({
        sessionId: sid,
        agentPath: [],
        kind: 'user_message',
        input: text,
        evidence: 'acknowledged',
        receivedAt: Date.now(),
        source: { streamId: 'st-ctrl', seq: ++seq, index: 0 },
      } as SessionEventDraft)
      listener?.({
        sessionId: sid,
        agentPath: [],
        kind: 'turn_started',
        receivedAt: Date.now(),
        source: { streamId: 'st-ctrl', seq: ++seq, index: 0 },
      } as SessionEventDraft)
    },
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => {
      closes++
      const wasRunning = state === 'running'
      state = 'closed'
      if (wasRunning) {
        listener?.({
          sessionId: sid,
          agentPath: [],
          kind: 'turn_ended',
          outcome: { kind: 'aborted' },
          receivedAt: Date.now(),
          source: { streamId: 'st-ctrl', seq: ++seq, index: 0 },
        } as SessionEventDraft)
      }
    },
  }

  const adapter: AgentAdapter = {
    kind: 'stub',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
    open: async (o) => { sid = o.sessionId; state = 'idle'; return session },
    dispose: async () => {},
  }

  return {
    adapter,
    setState: (s) => { state = s },
    emitEvent: (d) => {
      listener?.({
        ...d,
        sessionId: sid,
        agentPath: [],
        receivedAt: Date.now(),
        source: { streamId: 'st-ctrl', seq: ++seq, index: 0 },
      } as unknown as SessionEventDraft)
    },
    closeCount: () => closes,
  }
}

test('Outbox per-session rejection (E_FORBIDDEN drops, transient E_SESSION_NOT_FOUND defers & retries) never head-of-line blocks sibling sessions', async () => {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const hub = await FakeHub.start()
  let node: DeviceNode | undefined
  try {
    const ctrl = makeControllableAdapter()
    const store = fileTokenStore(join(stateDir, 'token.json'))
    const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } })
    // Reject the very first append (`ses_forbidden_orphan`) with permanent E_FORBIDDEN.
    hub.failNextAppendWith = 'E_FORBIDDEN'

    // Pre-seed outbox.jsonl with a rejected session at index 0 followed by a healthy session's turn_ended!
    const outboxFile = join(stateDir, 'outbox.jsonl')
    const seed = new Outbox({ file: outboxFile })
    seed.add({
      sessionId: 'ses_forbidden_orphan',
      agentPath: [],
      kind: 'text_delta',
      text: 'stale orphan event',
      receivedAt: Date.now(),
      source: { streamId: 'st-orphan', seq: 1, index: 0 },
    } as SessionEventDraft)
    seed.add({
      sessionId: 'ses_healthy_live',
      agentPath: [],
      kind: 'turn_ended',
      outcome: { kind: 'completed' },
      receivedAt: Date.now(),
      source: { streamId: 'st-ok', seq: 1, index: 0 },
    } as SessionEventDraft)

    node = new DeviceNode({
      hubUrl: hub.url,
      stateDir,
      locations,
      homeDir,
      store,
      device: { name: 'OutboxMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
      agents: [{ id: 'stub-1', adapter: ctrl.adapter }],
      backoff: { baseMs: 20, capMs: 100 },
    })
    hub.pairCodes.add('pair-outbox-hol')
    await node.link.pair('pair-outbox-hol')
    await node.start()
    await waitFor(
      () => hub.eventsOf('ses_healthy_live').some((e) => e.draft.kind === 'turn_ended') && node!.link.outbox.size() === 0,
      5_000,
      'healthy session turn_ended flushed and acked past forbidden orphan',
    )
    assert.equal(hub.eventsOf('ses_forbidden_orphan').length, 0, 'permanently forbidden session must be dropped, not retried')
    assert.equal(hub.appendCalls, 2, 'exactly 1 rejected forbidden call + 1 accepted healthy call')
    assert.equal(node.link.outbox.size(), 0, 'outbox must drain cleanly without hanging on permanently rejected session')
    await waitFor(() => hub.notifications.some((n) => n.method === 'core.outbox.drained'), 3_000, 'core.outbox.drained emitted')

    // Now simulate the `node.session.open` race: first append for `ses_brand_new` hits transient E_SESSION_NOT_FOUND
    // while `ses_sibling_2` also has a `turn_ended` queued. Sibling MUST flush immediately in the same pass, AND
    // `ses_brand_new` MUST succeed on retry without losing its early event!
    hub.failNextAppendWith = 'E_SESSION_NOT_FOUND'
    node.link.outbox.add({
      sessionId: 'ses_brand_new',
      agentPath: [],
      kind: 'text_delta',
      text: 'early open event',
      receivedAt: Date.now(),
      source: { streamId: 'st-new', seq: 1, index: 0 },
    } as SessionEventDraft)
    node.link.outbox.add({
      sessionId: 'ses_sibling_2',
      agentPath: [],
      kind: 'turn_ended',
      outcome: { kind: 'completed' },
      receivedAt: Date.now(),
      source: { streamId: 'st-sib2', seq: 1, index: 0 },
    } as SessionEventDraft)
    await node.link.flush()
    assert.equal(hub.eventsOf('ses_sibling_2').length, 1, 'sibling session must flush immediately past transient E_SESSION_NOT_FOUND')
    await waitFor(() => hub.eventsOf('ses_brand_new').length === 1 && node!.link.outbox.size() === 0, 3_000, 'brand-new session early event delivered and acked on retry')
    assert.equal(node.link.outbox.size(), 0)
  } finally {
    await node?.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode.handleSessionsStatus reports running, flushing, digest completion, native transcript completion/abort, and stop() persists turn_ended', async () => {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })

  // Seed two Antigravity on-disk transcripts:
  //  1) Completed cleanly with final reply text
  //  2) Stale mid-tool-call (no final reply, > 20 min old -> abnormal interruption)
  const agyDoneId = '11111111-1111-4111-8111-111111111111'
  const agyDoneDir = join(homeDir, '.gemini', 'antigravity', 'brain', agyDoneId, '.system_generated', 'logs')
  mkdirSync(agyDoneDir, { recursive: true })
  const oldIso = new Date(Date.now() - 30 * 60_000).toISOString()
  writeFileSync(
    join(agyDoneDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: oldIso, content: '<USER_REQUEST>Improve Gmail onboarding</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: oldIso, content: 'Done! Gmail onboarding updated cleanly.' }),
    ].join('\n') + '\n',
  )

  const agyAbortedId = '22222222-2222-4222-8222-222222222222'
  const agyAbortedDir = join(homeDir, '.gemini', 'antigravity', 'brain', agyAbortedId, '.system_generated', 'logs')
  mkdirSync(agyAbortedDir, { recursive: true })
  writeFileSync(
    join(agyAbortedDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: oldIso, content: '<USER_REQUEST>Refactor agent config</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', created_at: oldIso, tool_calls: [{ id: 'tc-47', name: 'edit_file', args: { Path: '/tmp/a.ts' } }] }),
    ].join('\n') + '\n',
  )

  const hub = await FakeHub.start()
  const ctrl = makeControllableAdapter()
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations,
    homeDir,
    store,
    discovery: { homeDir, autoSync: false },
    device: { name: 'StatusMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [
      { id: 'stub-1', adapter: ctrl.adapter },
      { id: 'antigravity', adapter: ctrl.adapter },
    ],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-status-1')
  try {
    await node.link.pair('pair-status-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 5_000, 'hello')

    // Handshake carries activeSessions + pendingOutboxSessions arrays
    const helloNode = hub.hellos[0]!.node as any
    assert.ok(Array.isArray(helloNode.activeSessions))
    assert.ok(Array.isArray(helloNode.pendingOutboxSessions))

    // Open & start a running session on stub-1
    await hub.call('node.session.open', { agentId: 'stub-1', mode: 'new', cwd: work, writes: false, sessionId: 'ses_live_run' })
    await hub.call('node.session.send', { sessionId: 'ses_live_run', inputId: '00000000-0000-4000-8000-000000000001', text: 'do work', when: 'now' })

    const res1 = await hub.call('node.sessions.status', {
      sessions: [
        { sessionId: 'ses_live_run', agentId: 'stub-1', startedBy: 'you' },
        { sessionId: `dev:antigravity:${agyDoneId}`, agentId: 'antigravity', engineRef: agyDoneId, startedBy: 'device' },
        { sessionId: `dev:antigravity:${agyAbortedId}`, agentId: 'antigravity', engineRef: agyAbortedId, startedBy: 'device' },
        { sessionId: 'ses_ghost_0turn', agentId: 'stub-1', startedBy: 'you' },
      ],
    })
    const byId = new Map((res1.statuses as any[]).map((s) => [s.sessionId, s]))
    assert.equal(byId.get('ses_live_run')?.state, 'running')
    assert.equal(byId.get('ses_live_run')?.source, 'runtime')

    assert.equal(byId.get(`dev:antigravity:${agyDoneId}`)?.state, 'idle')
    assert.equal(byId.get(`dev:antigravity:${agyDoneId}`)?.source, 'transcript')
    assert.equal(byId.get(`dev:antigravity:${agyDoneId}`)?.outcome, 'completed')
    assert.match(String(byId.get(`dev:antigravity:${agyDoneId}`)?.replyText), /Gmail onboarding updated cleanly/)

    assert.equal(byId.get(`dev:antigravity:${agyAbortedId}`)?.state, 'idle')
    assert.equal(byId.get(`dev:antigravity:${agyAbortedId}`)?.source, 'transcript')
    assert.equal(byId.get(`dev:antigravity:${agyAbortedId}`)?.outcome, 'aborted')

    assert.equal(byId.get('ses_ghost_0turn')?.state, 'missing')
    assert.equal(byId.get('ses_ghost_0turn')?.outcome, 'aborted')

    // Now finish ses_live_run normally -> node.sessions.status reports idle + completed + replyText from digest ledger!
    ctrl.emitEvent({ kind: 'text_delta', text: 'Final live summary from digest!' } as any)
    ctrl.setState('idle')
    ctrl.emitEvent({ kind: 'turn_ended', outcome: { kind: 'completed' } } as any)
    await waitFor(() => node.link.outbox.size() === 0, 3_000, 'outbox flushed')

    const res2 = await hub.call('node.sessions.status', {
      sessions: [{ sessionId: 'ses_live_run', agentId: 'stub-1', startedBy: 'you', turnCount: 0 }],
    })
    assert.equal(res2.statuses[0].state, 'idle')
    assert.equal(res2.statuses[0].source, 'digest')
    assert.equal(res2.statuses[0].outcome, 'completed')
    assert.equal(res2.statuses[0].replyText, 'Final live summary from digest!')

    // Start another running turn, then call node.stop() -> turn_ended(aborted) must be emitted before link stops!
    await hub.call('node.session.send', { sessionId: 'ses_live_run', inputId: '00000000-0000-4000-8000-000000000002', text: 'run before shutdown', when: 'now' })
    const beforeStopEnds = hub.eventsOf('ses_live_run').filter((e) => e.draft.kind === 'turn_ended').length
    await node.stop()
    const afterStopEnds = hub.eventsOf('ses_live_run').filter((e) => e.draft.kind === 'turn_ended')
    assert.equal(afterStopEnds.length, beforeStopEnds + 1, 'DeviceNode.stop() must flush turn_ended(aborted) for active running turn')
    assert.equal((afterStopEnds.at(-1)?.draft as any).outcome?.kind, 'aborted')
  } finally {
    await node.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Multi-page (>550 KiB) Antigravity transcript with lingering bg task still reports completed + full final reply via node.sessions.status and guards discoveryBaseline', async () => {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })

  // Build a >700 KiB multi-page Antigravity transcript where page 1 ends mid-tool-calls, an earlier background task
  // has no matching SYSTEM_MESSAGE completion, and the real final PLANNER_RESPONSE sits on page 2 with a real timestamp!
  const bigId = '33333333-3333-4333-8333-333333333333'
  const bigDir = join(homeDir, '.gemini', 'antigravity', 'brain', bigId, '.system_generated', 'logs')
  mkdirSync(bigDir, { recursive: true })
  const tStart = Date.now() - 10 * 60 * 60_000
  const tEnd = tStart + 16 * 60_000
  const lines: string[] = [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(tStart).toISOString(), content: '<USER_REQUEST>Improve Gmail integration</USER_REQUEST>' }),
    // 1) A completed background task via SYSTEM_MESSAGE (verifies attachToPrevSeq WeakSet never leaks a Symbol key into encodeFrame!)
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(tStart + 500).toISOString(), tool_calls: [{ id: 'bg-done-1', name: 'run_command', args: { CommandLine: 'echo ok' } }] }),
    JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: new Date(tStart + 800).toISOString(), content: 'Tool is running as a background task with task id: conv/task-done-1' }),
    JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date(tStart + 900).toISOString(), content: '<SYSTEM_MESSAGE>\n[Message] sender=conv/task-done-1 content=Task id "conv/task-done-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>' }),
    // 2) A second background task that never emits a matching SYSTEM_MESSAGE completion
    JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(tStart + 1_000).toISOString(), tool_calls: [{ id: 'bg-call-1', name: 'run_command', args: { CommandLine: 'npm test' } }] }),
    JSON.stringify({ step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: new Date(tStart + 2_000).toISOString(), content: 'Tool is running as a background task with task id: conv/task-bg-999' }),
  ]
  const bigChunk = 'X'.repeat(30_000)
  for (let i = 0; i < 25; i++) {
    const stepAt = new Date(tStart + (i + 3) * 10_000).toISOString()
    lines.push(JSON.stringify({ step_index: 3 + i * 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: stepAt, tool_calls: [{ id: `tc-big-${i}`, name: 'read_file', args: { Path: `/tmp/f${i}.ts` } }] }))
    lines.push(JSON.stringify({ step_index: 4 + i * 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: stepAt, content: bigChunk }))
  }
  lines.push(JSON.stringify({
    step_index: 99,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: new Date(tEnd).toISOString(),
    content: '已完成 Gmail 及其他信息源的用户引导、自动识别与默认全量监控改造。',
  }))
  writeFileSync(join(bigDir, 'transcript_full.jsonl'), lines.join('\n') + '\n')

  const hub = await FakeHub.start()
  const ctrl = makeControllableAdapter()
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations,
    homeDir,
    store,
    discovery: { homeDir, autoSync: false },
    device: { name: 'BigTxMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'antigravity', adapter: ctrl.adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-big-tx')
  try {
    await node.link.pair('pair-big-tx')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 5_000, 'hello')
    // Initialize discovery baseline so `markImported` persists once EOF is reached
    node.discoveryBaseline.evaluate([], new Set(), Date.now() - 60_000, ['antigravity'])

    // 1. Page 1 of wire RPC import_history has hasMore=true and MUST NOT prematurely advance discoveryBaseline!
    const bigSessionId = `dev:antigravity:${bigId}`
    const page1 = await hub.call('node.session.import_history', {
      agentId: 'antigravity',
      engineRef: bigId,
      sessionId: bigSessionId,
      maxEvents: 300,
      maxBytes: 550_000,
    })
    assert.equal(page1.hasMore, true, 'fixture must span >1 wire import page (>550 KiB)')
    assert.equal(node.discoveryBaseline.syncedLastAt('antigravity', bigId), undefined, 'partial hasMore=true page must NOT mark transcript fully synced')

    // Mirror the real manual-import lifecycle: Hub opens/attaches the session after page 1.
    await hub.call('node.session.open', {
      agentId: 'antigravity',
      mode: 'attach',
      startedBy: 'device',
      engineRef: bigId,
      sessionId: bigSessionId,
      cwd: work,
      writes: true,
      title: 'Improve Gmail integration',
    })
    assert.equal(node.discoveryBaseline.syncedLastAt('antigravity', bigId), undefined, 'attach before EOF must NOT prematurely mark transcript synced')

    // 2. node.sessions.status MUST bypass page-1 truncation, see page 2's final reply, close bg task BEFORE text, and report completed!
    const statusRes = await hub.call('node.sessions.status', {
      sessions: [{ sessionId: bigSessionId, agentId: 'antigravity', engineRef: bigId, startedBy: 'device' }],
    })
    const st = statusRes.statuses[0]
    assert.equal(st.state, 'idle')
    assert.equal(st.source, 'transcript')
    assert.equal(st.outcome, 'completed', 'clean final PLANNER_RESPONSE must NOT be misclassified as aborted by lingering bg task')
    assert.match(String(st.replyText), /已完成 Gmail 及其他信息源的用户引导/)
    assert.equal(st.endedAt, tEnd, 'endedAt must match the actual historical transcript finish time, not Date.now()')

    // 3. Finishing the remaining import pages lands text_delta BEFORE turn_ended(completed) and marks baseline synced.
    let after = page1.nextSourceSeq
    let lastPage = page1
    const allEvs = [...page1.events]
    for (let guard = 0; guard < 10 && lastPage.hasMore; guard++) {
      lastPage = await hub.call('node.session.import_history', {
        agentId: 'antigravity',
        engineRef: bigId,
        sessionId: bigSessionId,
        afterSourceSeq: after,
        maxEvents: 300,
        maxBytes: 550_000,
      })
      allEvs.push(...lastPage.events)
      after = lastPage.nextSourceSeq
    }
    assert.equal(lastPage.hasMore, false)
    const finalTextEv = [...allEvs].reverse().find((e) => e.kind === 'text_delta')
    const finalEndEv = allEvs[allEvs.length - 1]
    assert.match(String((finalTextEv as any)?.text ?? ''), /已完成 Gmail 及其他信息源的用户引导/)
    assert.equal(finalEndEv?.kind, 'turn_ended')
    assert.equal((finalEndEv as any)?.outcome?.kind, 'completed')
    assert.equal(node.discoveryBaseline.syncedLastAt('antigravity', bigId), tEnd)
  } finally {
    await node.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode.handleSessionsStatus falls back from flushing to authoritative digest when outbox flush stalls past outboxFlushStallMs', async () => {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })
  const hub = await FakeHub.start()
  const ctrl = makeControllableAdapter()
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations,
    homeDir,
    store,
    discovery: { homeDir, autoSync: false },
    device: { name: 'StallMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'stub-1', adapter: ctrl.adapter }],
    backoff: { baseMs: 20, capMs: 60 },
    outboxFlushStallMs: 80,
  })
  hub.pairCodes.add('pair-stall-1')
  try {
    await node.link.pair('pair-stall-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 5_000, 'hello')

    await hub.call('node.session.open', { agentId: 'stub-1', mode: 'new', cwd: work, writes: false, sessionId: 'ses_stalled_outbox' })
    await hub.call('node.session.send', { sessionId: 'ses_stalled_outbox', inputId: '00000000-0000-4000-8000-000000000099', text: 'build web', when: 'now' })
    await waitFor(() => node.link.outbox.size() === 0, 3_000, 'initial turn events drained')

    // Simulate a hub-side append failure stalling delivery of the final reply + turn_ended
    hub.onAppend = () => 'E_INTERNAL'
    ctrl.emitEvent({ kind: 'text_delta', text: 'Build finished cleanly!' } as any)
    ctrl.setState('idle')
    ctrl.emitEvent({ kind: 'turn_ended', outcome: { kind: 'completed' } } as any)

    // Immediately while below stall threshold: reports flushing so normal transient retries aren't preempted
    const immediate = await hub.call('node.sessions.status', {
      sessions: [{ sessionId: 'ses_stalled_outbox', agentId: 'stub-1', startedBy: 'you', turnCount: 0 }],
    })
    assert.equal(immediate.statuses[0].state, 'flushing')

    // Once stalled past outboxFlushStallMs: falls back to authoritative digest completion instead of deadlocking forever
    await waitFor(() => node.link.outboxStalledMs('ses_stalled_outbox') >= 80, 3_000, 'outbox stall exceeded threshold')
    const afterStall = await hub.call('node.sessions.status', {
      sessions: [{ sessionId: 'ses_stalled_outbox', agentId: 'stub-1', startedBy: 'you', turnCount: 0 }],
    })
    assert.equal(afterStall.statuses[0].state, 'idle')
    assert.equal(afterStall.statuses[0].source, 'digest')
    assert.equal(afterStall.statuses[0].outcome, 'completed')
    assert.equal(afterStall.statuses[0].replyText, 'Build finished cleanly!')
    assert.ok(node.link.outbox.size() > 0, 'stalled events remain preserved in outbox for eventual recovery')
  } finally {
    await node.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Normal online streaming never spams core.outbox.drained and handleSessionsStatus respects idleTurnGraceMs before aborting', async () => {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })
  const hub = await FakeHub.start()
  const ctrl = makeControllableAdapter()
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations,
    homeDir,
    store,
    discovery: { homeDir, autoSync: false },
    device: { name: 'GraceMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'stub-1', adapter: ctrl.adapter }],
    backoff: { baseMs: 20, capMs: 60 },
    idleTurnGraceMs: 120,
  })
  hub.pairCodes.add('pair-grace-1')
  try {
    await node.link.pair('pair-grace-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 5_000, 'hello')

    await hub.call('node.session.open', { agentId: 'stub-1', mode: 'new', cwd: work, writes: false, sessionId: 'ses_live_grace' })
    const drainedBefore = hub.notifications.filter((n) => n.method === 'core.outbox.drained').length

    // Simulate a spontaneous mid-turn event (e.g. kickoff turn whose turn/start was missed -> adapter.state() is 'idle'
    // while BackgroundTurnGate opens the turn on text_delta)
    ctrl.setState('idle')
    ctrl.emitEvent({ kind: 'text_delta', text: '当前一切就绪，等你直接交代任务。' } as any)
    await waitFor(() => node.link.outbox.size() === 0 && hub.eventsOf('ses_live_grace').some((e) => e.draft.kind === 'text_delta'), 3_000, 'live text_delta flushed')

    // 1) Normal online live streaming flush must NOT emit core.outbox.drained
    const drainedAfter = hub.notifications.filter((n) => n.method === 'core.outbox.drained').length
    assert.equal(drainedAfter, drainedBefore, 'normal online streaming flushes must not emit core.outbox.drained')

    // 2) Immediately after live text_delta (within idleTurnGraceMs): handleSessionsStatus reports running, NOT aborted
    const stImmediate = await hub.call('node.sessions.status', {
      sessions: [{ sessionId: 'ses_live_grace', agentId: 'stub-1', startedBy: 'you', turnCount: 0 }],
    })
    assert.equal(stImmediate.statuses[0].state, 'running', 'recently active open foreground turn must not be prematurely aborted')

    // 3) Once silent past idleTurnGraceMs with still no turn_ended/digest: accurately reports aborted (runtime_idle_without_turn_end)
    await new Promise((r) => setTimeout(r, 150))
    const stStale = await hub.call('node.sessions.status', {
      sessions: [{ sessionId: 'ses_live_grace', agentId: 'stub-1', startedBy: 'you', turnCount: 0 }],
    })
    assert.equal(stStale.statuses[0].state, 'idle')
    assert.equal(stStale.statuses[0].outcome, 'aborted')
    assert.equal(stStale.statuses[0].reason, 'runtime_idle_without_turn_end')
  } finally {
    await node.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
