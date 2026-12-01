import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { DeviceNode } from '../src/node.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { Outbox } from '../src/link/outbox.ts'
import { backoffDelay } from '../src/link/backoff.ts'
import { sanitizeSessionEventDraft } from '../src/link/sanitize.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-link-')))
const draft = (n: number, sessionId = 'S', streamId = 'st'): SessionEventDraft => ({ kind: 'text_delta', text: `t${String(n)}`, sessionId, agentPath: [], receivedAt: 1, source: { streamId, seq: n, index: 0 } }) as SessionEventDraft

test('backoff: exponential with full jitter, capped, floored', () => {
  assert.equal(backoffDelay(0, { random: () => 0.999, baseMs: 500, capMs: 30000 }), 499)
  assert.ok(backoffDelay(5, { random: () => 0.999, baseMs: 500, capMs: 30000 }) > 15000)
  assert.ok(backoffDelay(30, { random: () => 0.999, baseMs: 500, capMs: 30000 }) <= 30000)
  assert.equal(backoffDelay(3, { random: () => 0, minMs: 100 }), 100)
})

test('outbox: dedupe by source, persistence across restart, torn last line tolerated, cap drops oldest and counts, prune by cursor', () => {
  const dir = tmp(); const f = join(dir, 'o.jsonl')
  const o = new Outbox({ file: f })
  assert.equal(o.add(draft(1)), true); assert.equal(o.add(draft(1)), false, 'duplicate source ignored')
  o.add(draft(2)); o.add(draft(3))
  writeFileSync(f, `${readFileSync(f, 'utf8')}{"kind":"text_del`) // crash mid-write
  const o2 = new Outbox({ file: f })
  assert.equal(o2.size(), 3, 'reloaded; torn line dropped')
  assert.equal(o2.pruneToCursor('S', { streamId: 'st', seq: 2, index: 0 }), 2)
  assert.equal(o2.nextBatch(10)!.drafts[0]!.source!.seq, 3)
  o2.ack(o2.nextBatch(10)!.drafts)
  assert.equal(o2.size(), 0)
  const small = new Outbox({ file: join(dir, 'small.jsonl'), maxEntries: 5 })
  for (let i = 0; i < 9; i++) small.add(draft(i))
  assert.equal(small.size(), 5); assert.equal(small.dropped(), 4)
  assert.equal(small.nextBatch(10)!.drafts[0]!.source!.seq, 4, 'oldest dropped first')
  assert.equal(new Outbox({ file: join(dir, 'small.jsonl') }).size(), 5, 'cap persisted')

  // Byte-budgeted nextBatch respects maxBytes while allowing a singleton oversized event
  const byteBox = new Outbox()
  const big1: SessionEventDraft = { kind: 'text_delta', text: 'A'.repeat(200), sessionId: 'S', agentPath: [], receivedAt: 1, source: { streamId: 'st', seq: 1, index: 0 } }
  const big2: SessionEventDraft = { kind: 'text_delta', text: 'B'.repeat(120), sessionId: 'S', agentPath: [], receivedAt: 1, source: { streamId: 'st', seq: 2, index: 0 } }
  const big3: SessionEventDraft = { kind: 'text_delta', text: 'C'.repeat(120), sessionId: 'S', agentPath: [], receivedAt: 1, source: { streamId: 'st', seq: 3, index: 0 } }
  byteBox.add(big1); byteBox.add(big2); byteBox.add(big3)
  const b1 = byteBox.nextBatch(10, 250)!
  assert.equal(b1.drafts.length, 1, 'singleton event exceeding maxBytes is still returned alone')
  assert.equal(b1.drafts[0]!.source!.seq, 1)
  byteBox.ack(b1.drafts)
  const b2 = byteBox.nextBatch(10, 500)!
  assert.equal(b2.drafts.length, 2, 'two smaller events fit within byte budget')
})

async function setup(tools: ConstructorParameters<typeof DeviceNode>[0]['tools'] = []) {
  const root = tmp(); const homeDir = join(root, 'home'); mkdirSync(homeDir); const stateDir = join(root, 'state'); mkdirSync(stateDir)
  const hub = await FakeHub.start()
  const node = new DeviceNode({
    hubUrl: hub.url, stateDir, homeDir, store: fileTokenStore(join(stateDir, 'token.json')), tools,
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'h'), vault: join(root, 'v'), workspace: join(root, 'w') } }),
    device: { name: 'T', platform: 'linux', os: {}, app: { name: 'n', version: '1' } }, agents: [], backoff: { baseMs: 20, capMs: 80 },
  })
  hub.pairCodes.add('code-link-0001'); await node.link.pair('code-link-0001'); await node.start(); await waitFor(() => hub.hellos.length === 1)
  return { hub, node }
}

test('link: hub without resume cursors -> node re-sends -> hub dedupes by source (no duplicate stored)', async () => {
  const { hub, node } = await setup()
  try {
    hub.omitCursors = true
    hub.dropAfterNextAppend = true
    node.link.emit(draft(1)); node.link.emit(draft(2))
    await waitFor(() => hub.hellos.length >= 2, 6000, 'reconnect')
    await waitFor(() => node.link.outbox.size() === 0, 6000, 'drained')
    assert.equal(hub.eventsOf('S').length, 2, 'stored exactly once')
    assert.ok(hub.duplicatesSeen >= 1, `hub saw replayed events and skipped them (${hub.duplicatesSeen})`)
  } finally { await node.stop(); await hub.close() }
})

test('link: declared tool runs once; connection lost mid-call -> real result re-announced after reconnect; replay answered from ledger', async () => {
  let runs = 0
  const { hub, node } = await setup([{ decl: { name: 'slow.echo', tier: 'read', scope: 'device', schema: { type: 'object' } }, run: async (a) => { runs++; await new Promise((r) => setTimeout(r, 250)); return { echoed: a.v } } }])
  try {
    assert.deepEqual((hub.hellos[0] as any).node.tools.map((t: any) => t.name), ['slow.echo'])
    const call = hub.call('node.tool.call', { tool: 'slow.echo', args: { v: 7 }, requestId: 'r1' }, 'idem-key-0001')
    call.catch(() => undefined)
    await new Promise((r) => setTimeout(r, 60))
    hub.conn!.terminate()
    await waitFor(() => hub.hellos.length >= 2, 6000, 'reconnect')
    await waitFor(() => hub.notifications.some((n) => n.method === 'core.call.settled'), 4000, 'settled notice')
    const settled: any = hub.notifications.find((n) => n.method === 'core.call.settled')!.params
    assert.equal(settled.calls[0].ok, true); assert.deepEqual(settled.calls[0].result, { result: { echoed: 7 } })
    const replay = await hub.call('node.tool.call', { tool: 'slow.echo', args: { v: 7 }, requestId: 'r1' }, 'idem-key-0001')
    assert.deepEqual(replay, { result: { echoed: 7 } })
    assert.equal(runs, 1, 'executed once (replay served from the ledger)')
    // an undeclared tool is refused even though the method exists
    await assert.rejects(hub.call('node.tool.call', { tool: 'fs.write', args: {}, requestId: 'r2' }), (e: any) => e.code === 'E_TOOL_NOT_DECLARED')
  } finally { await node.stop(); await hub.close() }
})

test('link: request id replay is scoped to socket; explicit idempotency survives reconnect', async () => {
  let runs = 0
  const { hub, node } = await setup([{ decl: { name: 'echo', tier: 'read', scope: 'device', schema: { type: 'object' } }, run: async (a) => { runs++; return { echoed: a.v } } }])
  const params = (v: number) => ({ tool: 'echo', args: { v }, requestId: 'inner' })
  try {
    assert.deepEqual(await hub.call('node.tool.call', params(1), undefined, 'h1'), { result: { echoed: 1 } })
    assert.deepEqual(await hub.call('node.tool.call', params(1), undefined, 'h1'), { result: { echoed: 1 } })
    assert.equal(runs, 1)
    await hub.call('node.tool.call', params(7), 'durable-idem-1', 'h2')
    hub.conn!.terminate()
    await waitFor(() => hub.hellos.length >= 2)
    assert.deepEqual(await hub.call('node.tool.call', params(2), undefined, 'h1'), { result: { echoed: 2 } })
    assert.equal(runs, 3)
    assert.deepEqual(await hub.call('node.tool.call', params(7), 'durable-idem-1', 'h3'), { result: { echoed: 7 } })
    assert.equal(runs, 3)
  } finally { await node.stop(); await hub.close() }
})

test('sanitizeSessionEventDraft clamps oversized ShortText/reason fields, drops empty callId, and keeps valid drafts ===', () => {
  const valid = draft(1)
  assert.strictEqual(sanitizeSessionEventDraft(valid), valid, 'valid in-bounds draft returns identical reference')

  const oversizedReq = {
    kind: 'app_request',
    sessionId: 'S',
    agentPath: [],
    receivedAt: 1,
    source: { streamId: 'st', seq: 1, index: 0 },
    requestId: 'rq1',
    type: 'can_use_tool',
    requestKind: 'approval',
    action: 'A'.repeat(2_500),
    detail: 'D'.repeat(3_500),
    callId: '',
  } as unknown as SessionEventDraft
  const cleanReq = sanitizeSessionEventDraft(oversizedReq) as Extract<SessionEventDraft, { kind: 'app_request' }>
  assert.equal(SessionEventDraftSchema.safeParse(cleanReq).success, true)
  assert.ok((cleanReq.action?.length ?? 0) <= 2_000)
  assert.ok((cleanReq.detail?.length ?? 0) <= 2_000)
  assert.equal(cleanReq.callId, undefined, 'empty callId must be omitted to satisfy Id min(1)')

  const longExit = {
    kind: 'exited',
    sessionId: 'S',
    agentPath: [],
    receivedAt: 1,
    source: { streamId: 'st', seq: 2, index: 0 },
    code: 1,
    reason: 'E'.repeat(2_500),
  } as unknown as SessionEventDraft
  const cleanExit = sanitizeSessionEventDraft(longExit) as Extract<SessionEventDraft, { kind: 'exited' }>
  assert.equal(SessionEventDraftSchema.safeParse(cleanExit).success, true)
  assert.ok((cleanExit.reason?.length ?? 0) <= 2_000)

  const longTurnEnd = {
    kind: 'turn_ended',
    sessionId: 'S',
    agentPath: [],
    receivedAt: 1,
    source: { streamId: 'st', seq: 3, index: 0 },
    outcome: { kind: 'failed', failure: 'unknown', reason: 'R'.repeat(9_000) },
  } as unknown as SessionEventDraft
  const cleanTurnEnd = sanitizeSessionEventDraft(longTurnEnd) as Extract<SessionEventDraft, { kind: 'turn_ended' }>
  assert.equal(SessionEventDraftSchema.safeParse(cleanTurnEnd).success, true)
  assert.ok(((cleanTurnEnd.outcome as { reason?: string }).reason?.length ?? 0) <= 8_000)
})

test('link: E_VALIDATION bisects batch so one invalid draft never drops valid sibling drafts', async () => {
  const { hub, node } = await setup()
  try {
    // Bypass link.emit() sanitizer by pushing directly to outbox to exercise HubLink.flush() bisection
    const valid1: SessionEventDraft = {
      kind: 'tool_call_input',
      callId: 'tu_1',
      input: '{"command":"echo sibling-1"}',
      sessionId: 'S_BISECT',
      agentPath: [],
      receivedAt: 1,
      source: { streamId: 'st', seq: 1, index: 0 },
    }
    const invalidPoison = {
      kind: 'app_request',
      requestId: 'rq_bad',
      type: 'can_use_tool',
      requestKind: 'approval',
      action: 'Run Bash',
      detail: 'X'.repeat(3_000), // violates ShortText max(2000)
      sessionId: 'S_BISECT',
      agentPath: [],
      receivedAt: 2,
      source: { streamId: 'st', seq: 2, index: 0 },
    } as unknown as SessionEventDraft
    const valid2: SessionEventDraft = {
      kind: 'text_delta',
      text: 'sibling-2',
      sessionId: 'S_BISECT',
      agentPath: [],
      receivedAt: 3,
      source: { streamId: 'st', seq: 3, index: 0 },
    }
    node.link.outbox.add(valid1)
    node.link.outbox.add(invalidPoison)
    node.link.outbox.add(valid2)
    // Emit a 4th valid event to kick flush
    node.link.emit(draft(4, 'S_BISECT', 'st'))

    await waitFor(() => node.link.outbox.size() === 0, 6000, 'outbox drained after bisection')
    const stored = hub.eventsOf('S_BISECT')
    assert.deepEqual(
      stored.map((e) => e.draft.kind),
      ['tool_call_input', 'text_delta', 'text_delta'],
      'only the invalid poison event is dropped; all valid siblings are preserved',
    )
    assert.equal((stored[0]!.draft as { input?: string }).input, '{"command":"echo sibling-1"}')
  } finally { await node.stop(); await hub.close() }
})

test('link: transient append error retries while online without stalling outbox', async () => {
  const { hub, node } = await setup()
  try {
    hub.failNextAppendWith = 'E_INTERNAL'
    node.link.emit(draft(1, 'S_RETRY', 'st'))
    await waitFor(() => hub.eventsOf('S_RETRY').length === 1, 6000, 'retried event accepted')
    assert.equal(node.link.outbox.size(), 0)
    assert.equal(hub.hellos.length, 1, 'recovered via scheduled flush retry without needing reconnect')
  } finally { await node.stop(); await hub.close() }
})

test('sanitizeSessionEventDraft and Outbox.load strip NUL bytes / lone surrogates while keeping literal \\\\u0000 snippets', () => {
  const dirtyTool: SessionEventDraft = {
    kind: 'tool_call_ended',
    callId: 'c_vite',
    result: 'ok',
    content: [
      { type: 'text', text: 'transforming (14) \u0000vite/preload-helper.js\uD83D' },
      { type: 'text', text: 'const key = `${a}\\u0000${b}`' },
    ],
    sessionId: 'S_NUL',
    agentPath: [],
    receivedAt: 10,
    source: { streamId: 'st', seq: 1, index: 0 },
  }
  const cleaned = sanitizeSessionEventDraft(dirtyTool) as Extract<SessionEventDraft, { kind: 'tool_call_ended' }>
  assert.equal((cleaned.content?.[0] as { text: string }).text, 'transforming (14) vite/preload-helper.js\uFFFD')
  assert.equal((cleaned.content?.[1] as { text: string }).text, 'const key = `${a}\\u0000${b}`')

  // Simulate pre-existing poisoned outbox.jsonl on disk from before upgrade
  const dir = tmp()
  const file = join(dir, 'outbox.jsonl')
  writeFileSync(file, JSON.stringify(dirtyTool) + '\n')
  const loaded = new Outbox({ file })
  assert.equal(loaded.size(), 1)
  const batch = loaded.nextBatch(10)!
  assert.equal(((batch.drafts[0] as Extract<SessionEventDraft, { kind: 'tool_call_ended' }>).content?.[0] as { text: string }).text, 'transforming (14) vite/preload-helper.js\uFFFD')
  const onDisk = readFileSync(file, 'utf8')
  assert.ok(!onDisk.includes('\\u0000vite'), 'rewritten outbox.jsonl on disk must no longer contain NUL escape')
  assert.ok(onDisk.includes('\\\\u0000'), 'literal escaped \\\\u0000 in source snippet must stay preserved')
})

test('link: E_INTERNAL never head-of-line blocks sibling sessions and quarantines isolated poison to .dead.jsonl while preserving events during full outage', async () => {
  const root = tmp(); const homeDir = join(root, 'home'); mkdirSync(homeDir); const stateDir = join(root, 'state'); mkdirSync(stateDir)
  const hub = await FakeHub.start()
  const node = new DeviceNode({
    hubUrl: hub.url, stateDir, homeDir, store: fileTokenStore(join(stateDir, 'token.json')),
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'h'), vault: join(root, 'v'), workspace: join(root, 'w') } }),
    device: { name: 'T', platform: 'linux', os: {}, app: { name: 'n', version: '1' } }, agents: [], backoff: { baseMs: 15, capMs: 40 },
    outboxFlushStallMs: 60,
  })
  hub.pairCodes.add('code-hol-0001'); await node.link.pair('code-hol-0001')
  try {
    await node.start()
    await waitFor(() => hub.hellos.length === 1)

    // 1. Poison event at idx=0 of S_POISON must NOT block S_SIBLING; once S_SIBLING proves hub healthy,
    //    only the single poison event is quarantined to outbox.dead.jsonl and S_POISON's turn_ended still lands!
    hub.onAppend = (_sid, evs) => (evs.some((e) => e.source?.seq === 621) ? 'E_INTERNAL' : undefined)
    node.link.outbox.add({ kind: 'text_delta', text: 'poison-621', sessionId: 'S_POISON', agentPath: [], receivedAt: 1, source: { streamId: 'st-p', seq: 621, index: 0 } })
    node.link.outbox.add({ kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId: 'S_SIBLING', agentPath: [], receivedAt: 2, source: { streamId: 'st-s', seq: 1, index: 0 } } as SessionEventDraft)
    node.link.outbox.add({ kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId: 'S_POISON', agentPath: [], receivedAt: 3, source: { streamId: 'st-p', seq: 622, index: 0 } } as SessionEventDraft)
    void node.link.flush()

    await waitFor(() => hub.eventsOf('S_SIBLING').length === 1, 4000, 'sibling session flushes immediately past E_INTERNAL')
    await waitFor(() => hub.eventsOf('S_POISON').some((e) => e.draft.kind === 'turn_ended') && node.link.outbox.size() === 0, 5000, 'poison quarantined and rest of S_POISON drained')
    const deadText = readFileSync(join(stateDir, 'outbox.dead.jsonl'), 'utf8')
    assert.match(deadText, /poison-621/)
    assert.equal(hub.eventsOf('S_POISON').length, 1)

    // 2. Full Hub outage (ALL appends return E_INTERNAL): ZERO events dropped/quarantined, outboxStalledMs advances,
    //    and once Hub recovers all events flush cleanly!
    hub.onAppend = () => 'E_INTERNAL'
    node.link.emit(draft(1, 'S_OUTAGE_A', 'st-o'))
    node.link.emit(draft(1, 'S_OUTAGE_B', 'st-o'))
    await waitFor(() => node.link.outboxStalledMs('S_OUTAGE_A') >= 60, 4000, 'outbox stall clock advances while failing')
    assert.equal(node.link.outbox.size(), 2, 'zero events dropped during hub-wide outage')
    const deadAfterOutage = readFileSync(join(stateDir, 'outbox.dead.jsonl'), 'utf8')
    assert.equal(deadAfterOutage, deadText, 'dead-letter must not grow during hub-wide outage')

    // Recover hub -> both sessions drain cleanly and stall clears
    hub.onAppend = undefined
    await waitFor(() => hub.eventsOf('S_OUTAGE_A').length === 1 && hub.eventsOf('S_OUTAGE_B').length === 1 && node.link.outbox.size() === 0, 5000, 'outage events flush after recovery')
    assert.equal(node.link.outboxStalledMs('S_OUTAGE_A'), 0)
  } finally { await node.stop(); await hub.close() }
})
