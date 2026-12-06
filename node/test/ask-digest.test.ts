import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LIMITS } from '@anywhereai/protocol'
import { DeviceNode } from '../src/node.ts'
import { createCodexAdapter } from '../src/adapters/codex.ts'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { DigestLedger } from '../src/digest.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const FAKE_CODEX = fileURLToPath(new URL('./fake/fake-codex.mjs', import.meta.url))
const FAKE_CLAUDE = fileURLToPath(new URL('./fake/fake-claude.mjs', import.meta.url))
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-ask-')))
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

async function setup(stateOverride?: { root: string }) {
  const root = stateOverride?.root ?? tmp(); const homeDir = join(root, 'home'); const stateDir = join(root, 'state')
  mkdirSync(homeDir, { recursive: true }); mkdirSync(stateDir, { recursive: true })
  const log = join(root, 'codex-calls.jsonl'); writeFileSync(log, '')
  const hub = await FakeHub.start()
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } })
  const node = new DeviceNode({
    hubUrl: hub.url, stateDir, locations, homeDir, store,
    device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [
      { id: 'codex-1', name: 'Codex', adapter: createCodexAdapter({ command: process.execPath, args: [FAKE_CODEX], env: { FAKE_CODEX_LOG: log } }, { idleReclaimMs: 60_000 }) },
      { id: 'claude-1', name: 'Claude', adapter: createClaudeAdapter({ command: process.execPath, args: [FAKE_CLAUDE] }, { idleReclaimMs: 60_000 }) },
    ],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('code-ask-1')
  await node.link.pair('code-ask-1')
  await node.start(); await waitFor(() => hub.hellos.length === 1, 6000, 'hello')
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: any })
  const cwd = (n: string) => { const d = join(root, n); mkdirSync(d, { recursive: true }); return realpathSync(d) }
  return { root, hub, node, calls, cwd }
}
const finish = async (s: Awaited<ReturnType<typeof setup>>) => { await s.node.stop(); await s.hub.close(); rmSync(s.root, { recursive: true, force: true }) }

test('hello declares fork/ask capability probes per adapter (codex and claude native fork)', async () => {
  const s = await setup()
  try {
    const agents = (s.hub.hellos[0] as any).node.agents as any[]
    const cx = agents.find((a) => a.id === 'codex-1').capabilities, cl = agents.find((a) => a.id === 'claude-1').capabilities
    assert.equal(cx.fork, 'native'); assert.deepEqual(cx.ask, ['fork', 'snapshot']); assert.equal(cx.forkProbe, 'schema_confirmed_turn_unverified')
    // Claude's transcript can be cloned to a new engine id AND supports native side_question via snapshot mode.
    assert.equal(cl.fork, 'native'); assert.deepEqual(cl.ask, ['snapshot']); assert.equal(cl.forkProbe, 'verified')
  } finally { await finish(s) }
})

test('ask ladder: fork + snapshot answered on an ephemeral thread; target lease, queue, events, digest untouched; claude ask -> E_FORK_UNSUPPORTED(hint digest)', async () => {
  const s = await setup()
  try {
    const work = s.cwd('w')
    await s.hub.call('node.session.open', { agentId: 'codex-1', mode: 'new', cwd: work, writes: true, sessionId: 'T1' })
    await s.hub.call('node.session.send', { sessionId: 'T1', inputId: U(1), text: 'first question', when: 'now' })
    await waitFor(() => s.hub.eventsOf('T1').some((e) => e.draft.kind === 'turn_ended'), 6000, 'turn 1 done')
    // second turn, slow, still running while we ask
    await s.hub.call('node.session.send', { sessionId: 'T1', inputId: U(2), text: 'SLOW second', when: 'now' })
    await s.hub.call('node.session.send', { sessionId: 'T1', inputId: U(3), text: 'queued third', when: 'after_turn' })
    await waitFor(() => s.node.sessionMeta('T1')?.state === 'running', 3000, 'running')
    const eventsBefore = s.hub.eventsOf('T1').length
    const queueBefore = s.node.sessionMeta('T1')!.queued
    const digestBefore = s.node.digest.lastSeq()
    const targetTurnStartsBefore = s.calls().filter((c) => c.method === 'turn/start' && c.params.threadId === 'thread-1').length

    const r = await s.hub.call('node.session.ask', { sessionId: 'T1', question: 'what did you answer?', mode: 'fork' })
    assert.equal(r.modeUsed, 'fork')
    assert.match(r.answer, /^side\(thread-1\):what did you answer\?/)
    assert.ok(r.forkRef.startsWith('fork-'))
    assert.equal(r.basedOn.includesInflight, false)
    const calls = s.calls()
    const fork = calls.find((c) => c.method === 'thread/fork')!
    assert.equal(fork.params.threadId, 'thread-1'); assert.equal(fork.params.ephemeral, true); assert.equal(fork.params.excludeTurns, true)
    assert.equal(fork.params.approvalPolicy, 'never'); assert.equal(fork.params.sandbox, 'read-only')
    assert.ok(typeof fork.params.lastTurnId === 'string', 'fork boundary = last completed turn, not the running one')
    assert.ok(calls.some((c) => c.method === 'thread/unsubscribe' && c.params.threadId === r.forkRef), 'the fork is reclaimed')
    // target undisturbed
    assert.equal(calls.filter((c) => c.method === 'turn/start' && c.params.threadId === 'thread-1').length, targetTurnStartsBefore, 'no turn was started on the target')
    assert.equal(s.node.sessionMeta('T1')!.queued, queueBefore, 'queue unchanged')
    assert.equal(s.node.sessionMeta('T1')!.writes, true, 'lease kept')
    assert.equal(s.node.leases.get(work,'T1')?.sessionId,'T1','target workspace grant is unchanged')
    assert.equal(s.node.digest.lastSeq(), digestBefore, 'ask writes nothing into the digest')
    assert.ok(!s.hub.eventsOf('T1').slice(eventsBefore).some((e) => JSON.stringify(e.draft).includes('side(')), 'ask output never enters the target event stream')

    // the target's own queue still drains normally afterwards
    await waitFor(() => s.hub.eventsOf('T1').filter((e) => e.draft.kind === 'user_message').length >= 3, 8000, 'queued input delivered')
    await waitFor(() => s.node.sessionMeta('T1')?.state === 'idle', 8000, 'idle')

    const snap = await s.hub.call('node.session.ask', { sessionId: 'T1', question: 'summarise', mode: 'snapshot' })
    assert.equal(snap.modeUsed, 'snapshot'); assert.match(snap.answer, /with-snapshot:summarise/)
    assert.ok(snap.basedOn.turn >= 1)
    const startCall = s.calls().filter((c) => c.method === 'thread/start').pop()!
    assert.equal(startCall.params.ephemeral, true)
    const snapTurn = s.calls().filter((c) => c.method === 'turn/start').pop()!
    assert.ok(snapTurn.params.input[0].text.includes('first question') && snapTurn.params.input[0].text.includes('echo:first question'), 'snapshot carries device-captured final texts')

    // no tools, ever
    await assert.rejects(s.hub.call('node.session.ask', { sessionId: 'T1', question: 'x', mode: 'fork', allowTools: true }), (e: any) => e.code === 'E_VALIDATION')

    // claude supports native snapshot side_question mid-turn without interrupting, queuing, or mutating target events
    await s.hub.call('node.session.open', { agentId: 'claude-1', mode: 'new', cwd: s.cwd('c'), writes: true, sessionId: 'C1' })
    await s.hub.call('node.session.send', { sessionId: 'C1', inputId: U(4), text: 'SLOW claude turn', when: 'now' })
    await waitFor(() => s.node.sessionMeta('C1')?.state === 'running', 3000, 'claude running')
    const claudeEventsBefore = s.hub.eventsOf('C1').length
    const claudeDigestBefore = s.node.digest.lastSeq()
    const claudeSide = await s.hub.call('node.session.ask', { sessionId: 'C1', question: 'what are you doing?', mode: 'snapshot' })
    assert.equal(claudeSide.modeUsed, 'snapshot')
    assert.equal(claudeSide.answer, 'side-claude:what are you doing?')
    assert.equal(claudeSide.basedOn.includesInflight, true)
    assert.equal(s.node.sessionMeta('C1')!.queued, 0, 'claude side-ask never queues')
    assert.equal(s.node.digest.lastSeq(), claudeDigestBefore, 'claude side-ask writes nothing to digest')
    assert.ok(!s.hub.eventsOf('C1').slice(claudeEventsBefore).some((e) => JSON.stringify(e.draft).includes('side-claude:')), 'side-ask never enters claude event stream')
    await waitFor(() => s.node.sessionMeta('C1')?.state === 'idle', 6000, 'claude slow turn finishes undisturbed')
    for (const mode of ['fork', 'digest', 'readonly_resume']) {
      await assert.rejects(s.hub.call('node.session.ask', { sessionId: 'C1', question: 'x', mode }), (e: any) => e.code === 'E_FORK_UNSUPPORTED' && JSON.stringify(e.details.hint) === '["snapshot","digest"]', mode)
    }
    await assert.rejects(s.hub.call('node.session.ask', { sessionId: 'NOPE', question: 'x', mode: 'fork' }), (e: any) => e.code === 'E_SESSION_NOT_FOUND')
  } finally { await finish(s) }
})

test('digest: final reply per turn (text after the last tool call) is captured on disk and pulled by cursor; survives restart; transcript is bounded', async () => {
  const s = await setup()
  const root = s.root
  try {
    await s.hub.call('node.session.open', { agentId: 'codex-1', mode: 'new', cwd: s.cwd('w'), writes: false, sessionId: 'D1' })
    await s.hub.call('node.session.send', { sessionId: 'D1', inputId: U(11), text: 'TOOLTHEN alpha', when: 'now' })
    await waitFor(() => s.node.digest.turnCount('D1') === 1, 6000, 'turn 1 captured')
    await s.hub.call('node.session.send', { sessionId: 'D1', inputId: U(12), text: 'beta', when: 'now' })
    await waitFor(() => s.node.digest.turnCount('D1') === 2, 6000, 'turn 2 captured')
    const pull = await s.hub.call('node.session.digest_pull', { sessionId: 'D1', sinceSeq: 0 })
    assert.equal(pull.entries.length, 2); assert.equal(pull.hasMore, false); assert.equal(pull.throughSeq, pull.entries[1].seq)
    assert.equal(pull.entries[0].turn, 0); assert.equal(pull.entries[0].queryText, 'TOOLTHEN alpha')
    assert.equal(pull.entries[0].replyText, 'echo:TOOLTHEN alpha', 'intermediate narration before the tool call is not the final reply')
    assert.equal(pull.entries[0].outcome, 'done'); assert.equal(pull.entries[1].replyText, 'echo:beta')
    const next = await s.hub.call('node.session.digest_pull', { sessionId: 'D1', sinceSeq: pull.entries[0].seq, limit: 1 })
    assert.deepEqual(next.entries.map((e: any) => e.turn), [1]); assert.equal(next.hasMore, false)
    const none = await s.hub.call('node.session.digest_pull', { sinceSeq: pull.throughSeq })
    assert.deepEqual([none.entries.length, none.throughSeq], [0, pull.throughSeq])
    const tr = await s.hub.call('node.session.transcript', { sessionId: 'D1', maxChars: 100 })
    assert.deepEqual(tr.events.map((e: any) => e.role), ['user', 'agent', 'user', 'agent'])
    const small = await s.hub.call('node.session.transcript', { sessionId: 'D1', maxChars: 100, tail: 2 })
    assert.equal(small.events.length, 2); assert.equal(small.truncated, true); assert.equal(small.events[1].text, 'echo:beta')
    await s.node.stop(); await s.hub.close()
    // restart on the same state dir: the ledger is on disk
    const again = new DigestLedger({ file: join(root, 'state', 'digest.jsonl') })
    assert.equal(again.turnCount('D1'), 2); assert.equal(again.pull(0).entries.length, 2)
    assert.equal(again.record({ sessionId: 'D1', query: 'q', reply: 'r', outcome: 'done' }).turn, 2, 'turn numbering continues after restart')
    assert.ok(!readFileSync(join(root, 'state', 'digest.jsonl'), 'utf8').includes('token'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('digest: turns that finish while the hub is away are still recorded (queued input runs offline)', async () => {
  const s = await setup()
  try {
    await s.hub.call('node.session.open', { agentId: 'codex-1', mode: 'new', cwd: s.cwd('w'), writes: false, sessionId: 'O1' })
    await s.hub.call('node.session.send', { sessionId: 'O1', inputId: U(21), text: 'SLOW online', when: 'now' })
    await s.hub.call('node.session.send', { sessionId: 'O1', inputId: U(22), text: 'offline one', when: 'after_turn' })
    await s.hub.close() // hub gone; the node keeps running turns
    await waitFor(() => s.node.digest.turnCount('O1') === 2, 8000, 'both turns captured without a hub')
    const p = s.node.digestPull({ sinceSeq: 0, sessionId: 'O1' } as never)
    assert.deepEqual((p.entries as any[]).map((e) => e.replyText), ['echo:SLOW online', 'echo:offline one'])
    assert.ok(s.node.link.outbox.size() > 0, 'events wait in the outbox as before')
  } finally { await s.node.stop(); rmSync(s.root, { recursive: true, force: true }) }
})

test('digest ledger: cap keeps newest entries, replies clipped with replyTruncated, torn last line tolerated', () => {
  const dir = tmp(); const file = join(dir, 'digest.jsonl')
  const l = new DigestLedger({ file, maxEntries: 3 })
  const overCap = LIMITS.digest.replyText + 1_000
  for (let i = 0; i < 5; i++) l.record({ sessionId: 'S', query: `q${String(i)}`, reply: i === 3 ? 'y'.repeat(5_000) : i === 4 ? 'x'.repeat(overCap) : `r${String(i)}`, outcome: 'done' })
  assert.deepEqual(l.pull(0).entries.map((e) => e.turn), [2, 3, 4])
  assert.equal(l.pull(0).entries[1]!.replyTruncated, false); assert.equal(l.pull(0).entries[1]!.replyLen, 5_000)
  assert.equal(l.pull(0).entries[2]!.replyTruncated, true); assert.equal(l.pull(0).entries[2]!.replyLen, overCap); assert.ok(l.pull(0).entries[2]!.replyText.length <= LIMITS.digest.replyText)
  writeFileSync(file, readFileSync(file, 'utf8') + '{"sessionId":"S","turn":9,"seq')
  const r = new DigestLedger({ file, maxEntries: 3 })
  assert.equal(r.pull(0).entries.length, 3); assert.equal(r.turnCount('S'), 5)
  rmSync(dir, { recursive: true, force: true })
  assert.ok(!existsSync(dir))
})

test('digest ledger seedTurnCount and node.session.open/cursors turnCount prevent turn ordinal reset to 0', async () => {
  const l = new DigestLedger()
  assert.equal(l.turnCount('S1'), 0)
  l.seedTurnCount('S1', 3)
  assert.equal(l.turnCount('S1'), 3)
  l.seedTurnCount('S1', 1) // monotonic: smaller seed never rewinds
  assert.equal(l.turnCount('S1'), 3)
  const rec = l.record({ sessionId: 'S1', query: 'after reconnect', reply: 'ok', outcome: 'done' })
  assert.equal(rec.turn, 3)
  assert.equal(l.turnCount('S1'), 4)

  const s = await setup()
  try {
    await s.hub.call('node.session.open', {
      agentId: 'codex-1',
      mode: 'new',
      cwd: s.cwd('seeded'),
      writes: false,
      sessionId: 'S-SEEDED',
      turnCount: 4,
    })
    assert.equal(s.node.digest.turnCount('S-SEEDED'), 4)
    await s.hub.call('node.session.send', { sessionId: 'S-SEEDED', inputId: U(31), text: 'hello seeded', when: 'now' })
    await waitFor(
      () => (s.hub.events.get('S-SEEDED') ?? []).some((ev) => ev.draft.kind === 'turn_ended'),
      6000,
      'seeded turn_ended',
    )
    const endEv = (s.hub.events.get('S-SEEDED') ?? []).find((ev) => ev.draft.kind === 'turn_ended')
    assert.equal((endEv?.draft as { turn?: number } | undefined)?.turn, 4, 'turn_ended must stamp seeded turn ordinal instead of 0')
    assert.equal(s.node.digest.turnCount('S-SEEDED'), 5)
  } finally {
    await finish(s)
  }
})

test('offline session metadata updates and presence transitions resync automatically on reconnect without interrupting the session', async () => {
  const s = await setup()
  try {
    await s.hub.call('node.session.open', {
      agentId: 'codex-1',
      mode: 'new',
      cwd: s.cwd('meta-sync'),
      writes: false,
      sessionId: 'S-OFFLINE-META',
    })
    const upsertsBefore = s.hub.upserts.length
    const presBefore = s.hub.notifications.filter((n) => n.method === 'core.presence.update').length

    // Drop the Hub link temporarily and simulate an offline engine title update while disconnected.
    s.hub.holdNextHello = true
    s.node.link.forceDisconnect()
    await waitFor(() => s.node.link.state() !== 'online', 3_000, 'link leaves online')

    const recs = (s.node as unknown as { recs: Map<string, any>; onAdapterEvent: (r: any, d: any) => void }).recs
    const rec = recs.get('S-OFFLINE-META')
    assert.ok(rec)
    ;(s.node as unknown as { onAdapterEvent: (r: any, d: any) => void }).onAdapterEvent(rec, {
      sessionId: 'S-OFFLINE-META',
      agentPath: [],
      kind: 'session_title',
      title: 'Offline Refined Title',
    })
    assert.equal(rec.meta.title, 'Offline Refined Title')

    // Allow reconnect to succeed: dirty session metadata and current presence must resync automatically.
    s.hub.holdNextHello = false
    s.node.wake()
    await waitFor(() => s.node.link.state() === 'online', 5_000, 'link back online')
    await waitFor(
      () => s.hub.upserts.slice(upsertsBefore).some((u) => u['id'] === 'S-OFFLINE-META' && u['title'] === 'Offline Refined Title'),
      5_000,
      'dirty session metadata resynced via core.session.upsert after reconnect',
    )
    await waitFor(
      () => s.hub.notifications.filter((n) => n.method === 'core.presence.update').length > presBefore,
      5_000,
      'presence republished after reconnect',
    )
  } finally {
    await finish(s)
  }
})
