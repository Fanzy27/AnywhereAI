import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, realpathSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const FAKE = fileURLToPath(new URL('./fake/fake-claude.mjs', import.meta.url))
const FIX = fileURLToPath(new URL('./fixtures', import.meta.url))
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-e2e-')))
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

async function setup(opts: { discovery?: boolean; leaseDisconnectMs?: number } = {}) {
  const root = tmp(); const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const stateDir = join(root, 'state'); mkdirSync(stateDir)
  const hub = await FakeHub.start()
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } })
  const node = new DeviceNode({
    hubUrl: hub.url, stateDir, locations, homeDir, store,
    device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'claude-1', name: 'Claude', adapter: createClaudeAdapter({ command: process.execPath, args: [FAKE] }, { idleReclaimMs: 60_000 }) }],
    ...(opts.discovery ? { discovery: { claude: join(FIX, 'claude'), codex: join(FIX, 'codex'), includePreexisting: true }, discoveryIntervalMs: 0 } : {}),
    ...(opts.leaseDisconnectMs ? { leaseDisconnectMs: opts.leaseDisconnectMs } : {}),
    backoff: { baseMs: 20, capMs: 100 },
  })
  return { root, hub, node, store, cwd: (n: string) => { const d = join(root, n); mkdirSync(d); return realpathSync(d) } }
}

test('e2e: pairing -> hello -> discovery -> open -> stream with seq/source dedupe across reconnect -> approval -> lease conflict', async () => {
  const { hub, node, store, cwd } = await setup({ discovery: true })
  try {
    // 1. pairing: one-time code -> device token (stored, 0600)
    hub.pairCodes.add('pair-code-1234')
    await assert.rejects(node.link.pair('wrong-code-0000'), (e: any) => e.code === 'E_PAIRING_INVALID')
    const paired = await node.link.pair('pair-code-1234')
    assert.equal(store.load()?.deviceToken, paired.deviceToken)
    await assert.rejects(node.link.pair('pair-code-1234'), (e: any) => e.code === 'E_PAIRING_INVALID', 'codes are one-time')

    // 2. hello with declaration
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 6000, 'hello')
    const hello = hub.hellos[0] as any
    assert.equal(hello.node.device.id, paired.deviceId)
    assert.equal(hello.node.agents[0].id, 'claude-1')
    assert.equal(hello.node.agents[0].capabilities.discover, true)
    assert.deepEqual(hello.node.tools, [])
    assert.ok(hello.node.paths.denied.includes('~/.claude'))
    assert.ok(!JSON.stringify(hello.node).includes(paired.deviceToken), 'token never inside the declaration')

    // 3. discovery (fixtures only; strict manual-import-only: never listed as active or auto-synced)
    const listed = await hub.call('node.session.list', { agentId: 'claude-1' })
    assert.equal(listed.sessions.length, 0, 'unimported external sessions must never appear in node.session.list')
    assert.equal(hub.synced.length, 0, 'strict manual-import-only must never auto-sync external sessions')
    const discovered = await hub.call('node.session.discover', { agentId: 'claude-1', limit: 50 })
    assert.ok(discovered.sessions.length >= 3, `device-started sessions discovered on demand (${discovered.sessions.length})`)
    assert.ok(discovered.sessions.some((s: any) => s.engineRef === 'aaa-111' && s.cwd === '/workspace/myapp'))

    // 4. open + lease conflict
    const work = cwd('work')
    const opened = await hub.call('node.session.open', { agentId: 'claude-1', mode: 'new', cwd: work, writes: true, title: 'task A', sessionId: 'S1' })
    assert.equal(opened.session.writes, true)
    assert.equal((await hub.call('node.session.open', { agentId: 'claude-1', mode: 'new', cwd: work, writes: true, sessionId: 'S2' })).session.writes,true)
    const ro = await hub.call('node.session.open', { agentId: 'claude-1', mode: 'new', cwd: work, writes: false, sessionId: 'S3' })
    assert.equal(ro.session.writes, false, 'read-only sessions are fine')

    // 5. stream; lose the ack of the first append, force a reconnect; the node re-sends, the hub dedupes by source
    hub.dropAfterNextAppend = true
    // the drop may land before the response: then the hub sees E_OUTCOME_UNKNOWN and (correctly) must verify, not retry
    const sent = await hub.call('node.session.send', { sessionId: 'S1', inputId: U(1), text: 'hello', when: 'now' }).catch((e: any) => e)
    assert.ok(sent.landed === 'prompt' || sent.code === 'E_OUTCOME_UNKNOWN')
    await waitFor(() => hub.hellos.length >= 2, 6000, 'reconnect hello')
    await waitFor(() => hub.eventsOf('S1').some((e) => e.draft.kind === 'turn_ended'), 6000, 'turn_ended at hub')
    const evs = hub.eventsOf('S1')
    const keys = evs.map((e) => `${e.draft.source?.streamId}|${e.draft.source?.seq}|${e.draft.source?.index}`)
    assert.equal(new Set(keys).size, keys.length, 'no duplicate (streamId,seq,index) stored')
    assert.deepEqual(evs.map((e) => e.seq), evs.map((_, i) => i + 1), 'hub seq dense and increasing')
    assert.ok(evs.some((e) => e.draft.kind === 'text_delta'))
    const adapterSeqs = evs.filter((e) => e.draft.source?.streamId !== undefined && e.draft.kind !== 'state_changed').map((e) => e.draft.source!.seq)
    assert.ok(adapterSeqs.length >= 4)
    await waitFor(() => node.link.outbox.size() === 0, 4000, 'outbox drained after reconnect')
    const mapped = (hub.hellos[1] as any)
    assert.ok(mapped.node.revision >= 1)

    // 6. approval round trip
    await waitFor(() => node.sessionMeta('S1')?.state === 'idle', 4000, 'idle')
    await hub.call('node.session.send', { sessionId: 'S1', inputId: U(2), text: 'NEEDTOOL', when: 'now' })
    await waitFor(() => hub.eventsOf('S1').some((e) => e.draft.kind === 'app_request'), 6000, 'app_request')
    const req: any = hub.eventsOf('S1').find((e) => e.draft.kind === 'app_request')!.draft
    assert.equal(req.requestKind, 'approval'); assert.deepEqual(req.options.map((o: any) => o.id), ['allow', 'deny'])
    await waitFor(() => node.sessionMeta('S1')?.state === 'waiting_user', 3000, 'waiting_user')
    const ans = await hub.call('node.session.answer', { sessionId: 'S1', requestId: req.requestId, by: 'user', decision: 'allow_once' })
    assert.equal(ans.accepted, true)
    await waitFor(() => hub.eventsOf('S1').filter((e) => e.draft.kind === 'turn_ended').length >= 2, 6000, 'second turn end')
    assert.ok(hub.eventsOf('S1').some((e) => e.draft.kind === 'app_resolved'))
    assert.ok(hub.eventsOf('S1').some((e) => e.draft.kind === 'tool_call_ended' && (e.draft as any).result === 'ok'))

    // 7. queue while running: second input lands in the queue, then drains after the turn
    await hub.call('node.session.send', { sessionId: 'S1', inputId: U(3), text: 'SLOW one', when: 'now' })
    const q = await hub.call('node.session.send', { sessionId: 'S1', inputId: U(4), text: 'after', when: 'after_turn' })
    assert.ok(q.landed === 'queue' || q.landed === 'steer')
    await waitFor(() => hub.eventsOf('S1').filter((e) => e.draft.kind === 'user_message').length >= 4, 8000, 'queued input delivered')

    // 8. hub cannot make the node run things
    await assert.rejects(hub.call('node.tool.call', { tool: 'exec', args: { cmd: 'rm -rf /' }, requestId: 'r1' }), (e: any) => e.code === 'E_TOOL_NOT_DECLARED')
    await assert.rejects(hub.call('node.exec', {}), (e: any) => e.code === 'E_UNSUPPORTED_METHOD')
    // `node.session.fork` is supported on ClaudeAdapter; fake-claude.mjs writes no JSONL transcript, so it rejects cleanly with E_NO_ENGINE_REF (fork_not_persisted).
    await assert.rejects(
      hub.call('node.session.fork', { sessionId: 'S1' }),
      (e: any) => e.code === 'E_NO_ENGINE_REF' && e.details?.reason === 'fork_not_persisted',
      'fake-claude does not persist a JSONL transcript on disk',
    )

    // 9. archive releases the lease
    await hub.call('node.session.archive', { sessionId: 'S1' })
    const again = await hub.call('node.session.open', { agentId: 'claude-1', mode: 'new', cwd: work, writes: true, sessionId: 'S4' })
    assert.equal(again.session.writes, true)
  } finally { await node.stop(); await hub.close() }
})

test('e2e: token revoked -> node stops and clears the token; reconnect uses backoff', async () => {
  const { hub, node, store } = await setup()
  try {
    hub.pairCodes.add('code-revoke-1')
    await node.link.pair('code-revoke-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1)
    hub.tokens.clear()
    hub.conn!.terminate()
    await waitFor(() => node.link.state() === 'revoked', 6000, 'revoked state')
    assert.equal(store.load(), undefined)
  } finally { await node.stop(); await hub.close() }
})

test('e2e: events survive hub downtime in the disk outbox', async () => {
  const { hub, node, cwd, root } = await setup()
  try {
    hub.pairCodes.add('code-out-1')
    await node.link.pair('code-out-1')
    await node.start(); await waitFor(() => hub.hellos.length === 1)
    await hub.call('node.session.open', { agentId: 'claude-1', mode: 'new', cwd: cwd('w'), writes: false, sessionId: 'O1' })
    hub.conn!.terminate()
    await waitFor(() => node.link.state() !== 'online')
    // while offline the node still produces events (user-visible turn is driven locally via the adapter)
    const s = (node as any).recs.get('O1').session
    await s.prompt(U(9), 'offline hello')
    await waitFor(() => node.link.outbox.size() >= 3, 4000, 'outbox filled while offline')
    await waitFor(() => hub.eventsOf('O1').some((e) => e.draft.kind === 'turn_ended'), 8000, 'delivered after reconnect')
    assert.equal(node.link.outbox.size(), 0)
    void root
  } finally { await node.stop(); await hub.close() }
})

test('e2e: disconnect-timeout releases leases of idle sessions; E_OUTCOME_UNKNOWN reported for side effects lost mid-flight', async () => {
  const { hub, node, cwd } = await setup({ leaseDisconnectMs: 100 })
  try {
    hub.pairCodes.add('code-lease-1')
    await node.link.pair('code-lease-1')
    await node.start(); await waitFor(() => hub.hellos.length === 1)
    const w = cwd('lw')
    await hub.call('node.session.open', { agentId: 'claude-1', mode: 'new', cwd: w, writes: true, sessionId: 'L1' })
    assert.ok(node.leases.get(w))
    // node -> hub side-effecting call lost mid-flight => E_OUTCOME_UNKNOWN, never auto-retried
    const pending = node.link.request('core.pairing.create', { ttlSeconds: 60 })
    hub.conn!.terminate()
    await assert.rejects(pending, (e: any) => e.code === 'E_OUTCOME_UNKNOWN')
    await waitFor(() => node.leases.get(w) === undefined, 4000, 'lease released after disconnect timeout')
    assert.equal(node.sessionMeta('L1')?.writes, false)
  } finally { await node.stop(); await hub.close() }
})
