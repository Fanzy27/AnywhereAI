/**
 * Adversarial QA regression tests for SessionQueue races, busy `/compact` interception,
 * workspace grant normalization & lifecycle, Outbox byte accounting, HubLink stop timeout,
 * DeviceManager adoptDevice cleanup, and local file-access bounds.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { encodeFrame, type SessionEventDraft } from '@anywhereai/protocol'
import { SessionQueue } from '../src/queue.ts'
import { LeaseStore } from '../src/leases.ts'
import { Outbox } from '../src/link/outbox.ts'
import { HubLink } from '../src/link/client.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { DeviceNode } from '../src/node.ts'
import { createDeviceManager } from '../src/manager.ts'
import { readLocalFileChunk, statLocalFile } from '../src/file-access.ts'
import type { AdapterSession, AgentAdapter, LocalAttachment } from '../src/adapters/types.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const mkTmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
const U = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function makeControllableSession(opts: {
  state?: 'idle' | 'running'
  canSteer?: boolean
  onSteer?: (id: string, text: string) => Promise<boolean>
  onPrompt?: (id: string, text: string, opts?: { hidden?: boolean }) => Promise<void>
} = {}) {
  let st: 'idle' | 'running' | 'closed' = opts.state ?? 'idle'
  const prompts: Array<{ id: string; text: string; hidden?: boolean; atts?: readonly LocalAttachment[] }> = []
  const steers: Array<{ id: string; text: string }> = []
  const session: AdapterSession = {
    sessionId: 'qa-s',
    engineRef: () => 'eng-qa',
    whenEngineRef: async () => 'eng-qa',
    state: () => st,
    canSteer: () => opts.canSteer ?? false,
    activeTasks: () => (st === 'running' ? 1 : 0),
    pendingRequests: () => 0,
    onEvent: () => () => {},
    prompt: async (id, text, _origin, atts, pOpts) => {
      prompts.push({ id, text, ...(pOpts?.hidden ? { hidden: true } : {}), ...(atts ? { atts } : {}) })
      if (opts.onPrompt) await opts.onPrompt(id, text, pOpts)
      else st = 'running'
    },
    ...(opts.canSteer
      ? {
          steer: async (id, text) => {
            steers.push({ id, text })
            if (opts.onSteer) return opts.onSteer(id, text)
            return true
          },
        }
      : {}),
    cancel: async () => { st = 'idle' },
    answer: async () => false,
    close: async () => { st = 'closed' },
  }
  return {
    session,
    prompts,
    steers,
    setState: (next: 'idle' | 'running' | 'closed') => { st = next },
  }
}

test('SessionQueue.flush: withdraw during async attachment prepare does NOT drop next item or prompt withdrawn item', async () => {
  const q = new SessionQueue()
  const ctrl = makeControllableSession({ state: 'running' })
  const att = { id: 'a1', name: 'x.txt', kind: 'file' as const, ref: '/api/v1/attachments/a1' }

  await q.deliver({ inputId: U(1), text: 'first-with-att', when: 'after_turn', attachments: [att] }, ctrl.session)
  await q.deliver({ inputId: U(2), text: 'second-survivor', when: 'after_turn' }, ctrl.session)
  assert.equal(q.size(), 2)

  let releasePrepare!: () => void
  const prepareStarted = new Promise<void>((resolve) => {
    void resolve
  })
  let startedResolve!: () => void
  const started = new Promise<void>((r) => { startedResolve = r })
  const prepare = async (): Promise<readonly LocalAttachment[]> => {
    startedResolve()
    await new Promise<void>((r) => { releasePrepare = r })
    return [{ id: 'a1', name: 'x.txt', kind: 'file', localPath: '/tmp/a1' }]
  }
  void prepareStarted

  ctrl.setState('idle')
  const flushPromise = q.flush(ctrl.session, prepare)
  await started
  // Withdraw item 1 while its attachment download is still in flight
  assert.equal(q.withdraw(U(1)), true)
  assert.equal(q.size(), 1)
  releasePrepare()
  await flushPromise

  assert.deepEqual(
    ctrl.prompts.map((p) => p.text),
    ['second-survivor'],
    'withdrawn item must never be prompted and surviving item must not be drained/dropped',
  )
  assert.equal(q.size(), 0)
})

test('SessionQueue.flush: enqueueFront (stopAndSend) during async prepare prompts urgent front item without dropping it', async () => {
  const q = new SessionQueue()
  const ctrl = makeControllableSession({ state: 'running' })
  const att = { id: 'a2', name: 'y.txt', kind: 'file' as const, ref: '/api/v1/attachments/a2' }

  await q.deliver({ inputId: U(3), text: 'normal-item', when: 'after_turn', attachments: [att] }, ctrl.session)

  let releasePrepare!: () => void
  let startedResolve!: () => void
  const started = new Promise<void>((r) => { startedResolve = r })
  const prepare = async (): Promise<readonly LocalAttachment[]> => {
    startedResolve()
    await new Promise<void>((r) => { releasePrepare = r })
    return [{ id: 'a2', name: 'y.txt', kind: 'file', localPath: '/tmp/a2' }]
  }

  ctrl.setState('idle')
  const flushPromise = q.flush(ctrl.session, prepare)
  await started
  // Urgent stopAndSend item arrives at the front while normal-item is still preparing
  assert.equal(q.enqueueFront({ inputId: U(4), text: 'urgent-front', when: 'now', interruptRequested: true }).status, 'queued')
  releasePrepare()
  await flushPromise

  assert.equal(ctrl.prompts.length, 1)
  assert.equal(ctrl.prompts[0]!.text, 'urgent-front', 'urgent front item must run first and not be dropped')
  assert.equal(q.size(), 1, 'normal-item remains safely queued for the next turn')
  assert.equal(q.peek()?.inputId, U(3))
})

test('SessionQueue.deliver: concurrent idle deliveries with slow prepare preserve FIFO and never double-prompt a running session', async () => {
  const q = new SessionQueue()
  const ctrl = makeControllableSession({ state: 'idle' })
  const att = { id: 'a3', name: 'z.txt', kind: 'file' as const, ref: '/api/v1/attachments/a3' }

  let releasePrepare!: () => void
  let startedResolve!: () => void
  const started = new Promise<void>((r) => { startedResolve = r })
  const prepare = async (): Promise<readonly LocalAttachment[]> => {
    startedResolve()
    await new Promise<void>((r) => { releasePrepare = r })
    return [{ id: 'a3', name: 'z.txt', kind: 'file', localPath: '/tmp/a3' }]
  }

  const d1Promise = q.deliver({ inputId: U(5), text: 'first-slow-att', when: 'now', attachments: [att] }, ctrl.session, prepare)
  await started
  // Second message arrives while first is preparing attachments on an idle session
  const d2 = await q.deliver({ inputId: U(6), text: 'second-fast', when: 'now' }, ctrl.session, prepare)
  releasePrepare()
  const d1 = await d1Promise

  assert.equal(d1.landed, 'prompt')
  assert.equal(d2.landed, 'queue', 'second message must queue behind in-flight idle prompt preparation')
  assert.deepEqual(ctrl.prompts.map((p) => p.text), ['first-slow-att'])
  assert.equal(q.size(), 1)
  assert.equal(q.peek()?.text, 'second-fast')
})

test('SessionQueue.deliver(when: "now"): steer returning false after turn finishes prompts immediately instead of stranding in queue', async () => {
  const q = new SessionQueue()
  const ctrl = makeControllableSession({
    state: 'running',
    canSteer: true,
    onSteer: async () => {
      // Simulate turn ending right before/during steer attempt
      ctrl.setState('idle')
      return false
    },
  })

  const d = await q.deliver({ inputId: U(7), text: 'land-immediately', when: 'now' }, ctrl.session)
  assert.equal(d.landed, 'prompt', 'must prompt immediately once steer fails because turn already ended')
  assert.deepEqual(ctrl.prompts.map((p) => p.text), ['land-immediately'])
  assert.equal(q.size(), 0)
})

test('SessionQueue.flush: when turnHeld is true (monitoring), flushes queued "now" item even behind an "after_turn" item', async () => {
  const q = new SessionQueue()
  const ctrl = makeControllableSession({ state: 'running' })
  await q.deliver({ inputId: U(8), text: 'deferred-after-turn', when: 'after_turn' }, ctrl.session)
  await q.deliver({ inputId: U(9), text: 'immediate-now-chat', when: 'now' }, ctrl.session)
  assert.equal(q.size(), 2)

  ctrl.setState('idle')
  const flushed = await q.flush(ctrl.session, undefined, { isTurnHeld: () => true })
  assert.equal(flushed, 1)
  assert.deepEqual(ctrl.prompts.map((p) => p.text), ['immediate-now-chat'])
  assert.equal(q.size(), 1)
  assert.equal(q.peek()?.text, 'deferred-after-turn')
})

test('SessionQueue.deliver(when: "interrupt", hidden: true): preserves hidden option on prompt fallback', async () => {
  const q = new SessionQueue()
  const ctrl = makeControllableSession({
    state: 'running',
    canSteer: true,
    onSteer: async () => {
      ctrl.setState('idle')
      return false
    },
  })
  const d = await q.deliver({ inputId: U(10), text: 'secret-wake', when: 'interrupt', hidden: true }, ctrl.session)
  assert.equal(d.landed, 'prompt')
  assert.equal(ctrl.prompts[0]?.hidden, true)
})

test('LeaseStore: normalizes trailing and duplicate slashes so same session does not get duplicate grants', () => {
  const root = mkTmp('aa-qa-lease-')
  try {
    const file = join(root, 'leases.json')
    const store = new LeaseStore('dev-qa', file)
    const l1 = store.acquire('/workspace/repo', 's1')
    const l2 = store.acquire('/workspace/repo/', 's1')
    const l3 = store.acquire('/workspace//repo///', 's1')
    assert.equal(l2.leaseId, l1.leaseId)
    assert.equal(l3.leaseId, l1.leaseId)
    assert.equal(store.all().length, 1)
    assert.equal(store.get('/workspace/repo/', 's1')?.leaseId, l1.leaseId)

    // V1 migration also normalizes cwd
    const v1File = join(root, 'leases-v1.json')
    writeFileSync(v1File, JSON.stringify({
      version: 1,
      leases: { '/workspace/legacy///': { leaseId: 'leg-1', deviceId: 'dev-qa', sessionId: 's-leg', acquiredAt: 100 } },
    }))
    const migrated = new LeaseStore('dev-qa', v1File)
    assert.equal(migrated.get('/workspace/legacy', 's-leg')?.leaseId, 'leg-1')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode: intercepts busy /compact without touching active turn, syncs writes=false on lease release, and rejects archived configure/fork', async () => {
  const root = mkTmp('aa-qa-node-compact-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const workA = join(root, 'work-a'); mkdirSync(workA, { recursive: true })
  const workB = join(root, 'work-b'); mkdirSync(workB, { recursive: true })
  const hub = await FakeHub.start()

  let state: 'idle' | 'running' | 'closed' = 'idle'
  let execCmdCalls = 0
  let steerCalls = 0
  let promptCalls = 0
  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0

  const session: AdapterSession = {
    sessionId: 'S-C1',
    engineRef: () => 'eng-c1',
    whenEngineRef: async () => 'eng-c1',
    state: () => state,
    canSteer: () => true,
    activeTasks: () => (state === 'running' ? 1 : 0),
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    prompt: async (_id, text) => {
      promptCalls++
      state = 'running'
      emit?.({ sessionId: 'S-C1', agentPath: [], kind: 'turn_started', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      emit?.({ sessionId: 'S-C1', agentPath: [], kind: 'user_message', input: text, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    steer: async () => { steerCalls++; return true },
    executeCommand: async ({ command }) => { execCmdCalls++; return { ok: true, handled: true, output: `ran ${command}` } },
    fork: async () => ({ forkRef: 'forked-ref' }),
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }
  const adapter: AgentAdapter = {
    kind: 'claude',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    capabilities: () => ({ fork: 'native', ask: [], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false, commands: true, compact: true }),
    open: async () => session,
    dispose: async () => {},
  }

  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: workA } })
  const node = new DeviceNode({
    hubUrl: hub.url, stateDir, locations, homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'QA Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'claude', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-qa-compact-1')
  try {
    await node.link.pair('pair-qa-compact-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 5000, 'hello')

    await hub.call('node.session.open', { agentId: 'claude', mode: 'new', cwd: workA, writes: true, permissionMode: 'full', sessionId: 'S-C1' })
    assert.equal(node.sessionMeta('S-C1')?.writes, true)
    assert.ok(node.leases.get(workA, 'S-C1'))

    // Start a running turn
    await hub.call('node.session.send', { sessionId: 'S-C1', inputId: U(20), text: 'working...', when: 'now' })
    assert.equal(state, 'running')

    // Busy /compact MUST be intercepted cleanly (ok:false, handled:true) without invoking executeCommand/steer/prompt
    const busyCompact = await hub.call('node.session.command', { sessionId: 'S-C1', command: '/compact' })
    assert.equal(busyCompact.ok, false)
    assert.equal(busyCompact.handled, true, 'must set handled:true so UI does not fall back to sending literal /compact')
    assert.match(String(busyCompact.error), /active turn|finish/i)
    assert.equal(execCmdCalls, 0)
    assert.equal(steerCalls, 0)
    assert.equal(promptCalls, 1)

    // Finish turn -> /compact now succeeds
    state = 'idle'
    emit?.({ sessionId: 'S-C1', agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    const idleCompact = await hub.call('node.session.command', { sessionId: 'S-C1', command: 'compact' })
    assert.equal(idleCompact.ok, true)
    assert.equal(execCmdCalls, 1)

    // Re-opening existing session with writes=false releases its stale lease
    await hub.call('node.session.open', { agentId: 'claude', mode: 'resume', cwd: workB, writes: false, permissionMode: 'read', sessionId: 'S-C1' })
    assert.equal(node.leases.get(workA, 'S-C1'), undefined, 'old lease released when reopened read-only')
    assert.equal(node.sessionMeta('S-C1')?.writes, false)

    // Acquire write lease again, then call node.lease.release -> syncs r.meta.writes = false
    await hub.call('node.session.open', { agentId: 'claude', mode: 'resume', cwd: workB, writes: true, permissionMode: 'write', sessionId: 'S-C1' })
    assert.equal(node.sessionMeta('S-C1')?.writes, true)
    const rel = await hub.call('node.lease.release', { sessionId: 'S-C1', reason: 'session_ended' })
    assert.equal(rel.released, true)
    assert.equal(node.sessionMeta('S-C1')?.writes, false, 'node.lease.release must update r.meta.writes to false')

    // Archive -> configure and fork MUST reject with E_CONFLICT
    await hub.call('node.session.archive', { sessionId: 'S-C1' })
    await assert.rejects(
      hub.call('node.session.configure', { sessionId: 'S-C1', model: 'other' }),
      (e: { code?: string }) => e.code === 'E_CONFLICT',
    )
    await assert.rejects(
      hub.call('node.session.fork', { sessionId: 'S-C1', boundary: 'last_turn_end', writes: false }),
      (e: { code?: string }) => e.code === 'E_CONFLICT',
    )
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Outbox.pruneToCursor updates approxBytes so subsequent live events are not falsely dropped by maxBytes cap', () => {
  const root = mkTmp('aa-qa-outbox-')
  try {
    const ob = new Outbox({ file: join(root, 'outbox.jsonl'), maxBytes: 1_500 })
    const makeEv = (sid: string, seq: number, text: string): SessionEventDraft => ({
      sessionId: sid,
      agentPath: [],
      kind: 'text_delta',
      text,
      receivedAt: 1000 + seq,
      source: { streamId: 's1', seq, index: 0 },
    })
    // Fill ~1200 bytes
    for (let i = 1; i <= 5; i++) ob.add(makeEv('ses_1', i, 'x'.repeat(120)))
    assert.ok(ob.approxBytes() > 900)

    // Prune all 5 events via hub cursor -> approxBytes MUST drop to 0
    assert.equal(ob.pruneToCursor('ses_1', { streamId: 's1', seq: 5, index: 0 }), 5)
    assert.equal(ob.size(), 0)
    assert.equal(ob.approxBytes(), 0, 'pruneToCursor must recalculate byte count')

    // Adding 4 new events (~800 bytes < 1500 cap) must NOT drop anything
    for (let i = 6; i <= 9; i++) ob.add(makeEv('ses_1', i, 'y'.repeat(120)))
    assert.equal(ob.dropped(), 0, 'no live events should be falsely dropped after pruneToCursor')
    assert.equal(ob.size(), 4)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('HubLink.stop completes promptly even when peer socket ignores close handshake', async () => {
  const root = mkTmp('aa-qa-link-stop-')
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((r) => wss.once('listening', () => r()))
  const port = (wss.address() as { port: number }).port
  const sockets: WebSocket[] = []
  wss.on('connection', (ws) => {
    sockets.push(ws)
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id: string; method: string }
      if (msg.method === 'core.hello') {
        ws.send(encodeFrame({
          type: 'response', id: msg.id, ok: true,
          result: { selectedVersion: '1.0', serverVersion: '0.1.0', features: [], deviceId: 'dev_1', connectionId: 'c1', serverTime: Date.now(), heartbeatMs: 20_000, limits: { maxFrameBytes: 1_000_000, maxBatchEvents: 200 }, cursors: [] } as never,
        }))
        // Pause raw underlying TCP socket so peer never replies to WS close frame
        const rawSock = (ws as unknown as { _socket?: { pause?: () => void } })._socket
        rawSock?.pause?.()
      }
    })
  })
  const store = fileTokenStore(join(root, 'tok.json'))
  store.save({ deviceId: 'dev_1', deviceToken: 'tok_secret', hubUrl: `ws://127.0.0.1:${String(port)}` })
  const link = new HubLink({
    url: `ws://127.0.0.1:${String(port)}`,
    store,
    device: { id: 'dev_1', name: 't', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } },
    hello: () => ({
      device: { id: 'dev_1', name: 't', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } },
      presence: { state: 'online', active: false },
      tools: [], agents: [],
      paths: { home: { path: root, source: 'default' }, vault: { path: root, source: 'default' }, workspace: { path: root, source: 'default' }, shellData: { path: root, source: 'default' }, denied: [] },
      revision: 1,
    }),
  })
  try {
    link.start()
    await waitFor(() => link.state() === 'online', 4000, 'online')
    const t0 = Date.now()
    await link.stop()
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 3_000, `HubLink.stop() hung for ${String(elapsed)}ms on unresponsive peer`)
    assert.equal(link.state(), 'stopped')
  } finally {
    await link.stop().catch(() => undefined)
    for (const s of sockets) { try { s.terminate() } catch { /* ignore */ } }
    await new Promise<void>((r) => wss.close(() => r()))
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceManager.adoptDevice stops previously started DeviceNode cleanly without leaking connections', async () => {
  const root = mkTmp('aa-qa-mgr-')
  const hub1 = await FakeHub.start()
  const hub2 = await FakeHub.start()
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const userDataDir = join(root, 'ud'); mkdirSync(userDataDir, { recursive: true })
  const stubAdapter: AgentAdapter = {
    kind: 'stub',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    open: async () => { throw new Error('unused') },
    dispose: async () => {},
  }
  const mgr = createDeviceManager({
    userDataDir, homeDir, appVersion: '0.1.0', platform: process.platform,
    agents: [{ id: 'a1', adapter: stubAdapter }],
  })
  try {
    hub1.pairCodes.add('pair-mgr-1')
    await mgr.pair({ code: 'pair-mgr-1', hubUrl: hub1.url })
    await mgr.start()
    await waitFor(() => hub1.hellos.length === 1 && hub1.wss.clients.size === 1, 4000, 'connected to hub1')

    // Re-adopt onto hub2 while hub1 node is still running -> old hub1 connection MUST be closed!
    await mgr.adoptDevice({ hubUrl: hub2.url, deviceId: 'dev_2', deviceToken: 'tok_2' })
    await waitFor(() => hub1.wss.clients.size === 0, 4000, 'previous hub1 node stopped on adoptDevice')
    await sleep(50)
    assert.equal(hub1.wss.clients.size, 0)
    assert.equal(hub1.conn?.readyState, WebSocket.CLOSED)
  } finally {
    await mgr.stop()
    await hub1.close()
    await hub2.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('file-access: readLocalFileChunk handles NaN requestedLength safely and enforces bounds', () => {
  const root = mkTmp('aa-qa-fa-')
  try {
    const file = join(root, 'sample.txt')
    writeFileSync(file, 'hello world 12345', 'utf8')
    const st = statLocalFile(file, root)
    assert.equal(st.kind, 'file')
    assert.equal(st.size, 17)

    const chunk = readLocalFileChunk(file, root, 0, Number.NaN)
    assert.equal(chunk.bytesRead, 17, 'NaN requestedLength must fall back to default chunk size, not return 0 bytes')
    assert.equal(Buffer.from(chunk.contentBase64, 'base64').toString('utf8'), 'hello world 12345')

    assert.throws(() => readLocalFileChunk(`${root}/../escape`, root, 0, 10), (e: { code?: string }) => e.code === 'E_VALIDATION')
    assert.throws(() => readLocalFileChunk('relative/file.txt', root, 0, 10), (e: { code?: string }) => e.code === 'E_VALIDATION')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode.handleMcpSync rolls back revision watermark on transient onMcpSync failure so same-revision retry applies', async () => {
  const root = mkTmp('aa-qa-mcpsync-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })
  let attempts = 0
  const appliedRevs: string[] = []
  const stubAdapter: AgentAdapter = {
    kind: 'super',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    open: async () => { throw new Error('unused') },
    dispose: async () => {},
  }
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const node = new DeviceNode({
    hubUrl: 'ws://127.0.0.1:1/ws', stateDir, locations, homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'QA', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'chief', kind: 'super', adapter: stubAdapter }],
    onMcpSync: async (p) => {
      attempts++
      if (attempts === 1) throw new Error('transient dsh ipc hiccup')
      appliedRevs.push(p.revision)
    },
  })
  try {
    await assert.rejects(node.handleMcpSync({ revision: 'boot1-1', agents: { chief: [] } }), /transient dsh ipc hiccup/)
    assert.equal(node.getLatestMcpSync(), null, 'failed sync must not cache unapplied payload')
    const retry = await node.handleMcpSync({ revision: 'boot1-1', agents: { chief: [] } })
    assert.equal(retry.applied, true, 'same-revision retry after transient failure must apply')
    assert.deepEqual(appliedRevs, ['boot1-1'])
  } finally {
    await node.stop()
    rmSync(root, { recursive: true, force: true })
  }
})
