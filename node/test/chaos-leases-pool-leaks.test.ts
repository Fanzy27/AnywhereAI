/**
 * Chaos concurrency & long-run resource/leak tests for:
 *  1. LeaseStore & DeviceNode multi-session write-lease contention, expiry, orphan cleanup & lifecycle races
 *  2. CodexSharedServerPool & CodexHost concurrent acquire race, handler leak soak, idle eviction & RSS drain rotation
 *  3. Runtime primitives (spawnSupervisedProcess, JsonRpcPeer, ProviderTimelineAssembler, TranscriptReadCache) handle/timer/listener leaks
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { LeaseStore } from '../src/leases.ts'
import { DeviceNode } from '../src/node.ts'
import type { AgentAdapter, AdapterSession, OpenOptions } from '../src/adapters/index.ts'
import { CodexSharedServerPool, type CodexPoolHandlers } from '../src/adapters/codex-pool.ts'
import { createCodexAdapter } from '../src/adapters/codex.ts'
import { JsonRpcPeer } from '../src/adapters/jsonrpc.ts'
import {
  spawnSupervisedProcess,
  ProviderTimelineAssembler,
  TranscriptReadCache,
} from '../src/runtime/index.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const makeTmp = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const isPidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch { return false }
}

function countResources(type: string): number {
  return process.getActiveResourcesInfo().filter((r) => r === type).length
}

test('chaos leases: 32-session contention, isolation, expired release semantics, and disk persistence', async () => {
  const dir = makeTmp('aa-chaos-lease-')
  const file = join(dir, 'leases.json')
  try {
    const store = new LeaseStore('dev-chaos', file)
    const cwd = '/shared/repo'
    const sessions = Array.from({ length: 32 }, (_, i) => `ses_${String(i).padStart(2, '0')}`)

    // Acquire all 32 sessions concurrently on the same cwd (long TTL first, then short TTL so sync fsync doesn't expire them mid-batch)
    const initial = await Promise.all(sessions.map(async (sid, i) => {
      if (i % 4 === 0) await sleep(1)
      return store.acquire(cwd, sid, 60_000)
    }))
    assert.equal(store.all().length, 32, 'all 32 concurrent sessions hold independent grants')
    assert.equal(new Set(initial.map((l) => l.leaseId)).size, 32, 'every session gets a distinct leaseId')

    // Renew sessions 8..31 multiple times: idempotent leaseId, zero duplicates
    for (let round = 0; round < 5; round++) {
      for (let i = 8; i < 32; i++) {
        const renewed = store.acquire(cwd, sessions[i]!, 60_000)
        assert.equal(renewed.leaseId, initial[i]!.leaseId, `session ${sessions[i]} kept idempotent leaseId on round ${round}`)
      }
    }
    assert.equal(store.all().filter((l) => l.cwd === cwd).length, 32)

    // Shorten TTL on sessions 0..7 using in-memory store (or fast TTL), then let them expire
    for (let i = 0; i < 8; i++) {
      const shortened = store.acquire(cwd, sessions[i]!, 25)
      assert.equal(shortened.leaseId, initial[i]!.leaseId)
    }
    await sleep(45)

    // Releasing an ALREADY-EXPIRED lease MUST return false (by leaseId) and 0 (by sessionId), NOT true/1!
    for (let i = 0; i < 4; i++) {
      const res = store.release({ leaseId: initial[i]!.leaseId, reason: 'timeout' })
      assert.equal(res, false, `expired lease ${initial[i]!.leaseId} must not report released=true`)
    }
    for (let i = 4; i < 8; i++) {
      const n = store.releaseBySession(sessions[i]!)
      assert.equal(n, 0, `expired session ${sessions[i]} must not report releaseBySession > 0`)
    }

    // Active sessions 8..31 must be completely untouched
    for (let i = 8; i < 32; i++) {
      assert.equal(store.get(cwd, sessions[i]!)?.leaseId, initial[i]!.leaseId)
    }

    // Release half of the remaining active sessions; verify the other half stay intact across reload
    for (let i = 8; i < 20; i++) {
      assert.equal(store.release({ sessionId: sessions[i]!, reason: 'manual' }), true)
      assert.equal(store.get(cwd, sessions[i]!), undefined)
    }
    const reloaded = new LeaseStore('dev-chaos', file)
    assert.equal(reloaded.all().length, 12, 'exactly 12 active grants survive persistence reload')
    for (let i = 20; i < 32; i++) {
      assert.equal(reloaded.get(cwd, sessions[i]!)?.leaseId, initial[i]!.leaseId)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('chaos DeviceNode: concurrent duplicate open, archive-vs-open race, lease sync, disconnect orphan/turn-end release, and timer cleanup', async () => {
  const root = makeTmp('aa-chaos-node-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const wsDir = join(root, 'ws'); mkdirSync(wsDir, { recursive: true })
  const wsDir2 = join(root, 'ws2'); mkdirSync(wsDir2, { recursive: true })
  const hub = await FakeHub.start()

  let openCalls = 0
  let openDelayMs = 40
  const createdSessions: Array<{
    sessionId: string
    closed: boolean
    state: 'idle' | 'running' | 'closed'
    emit: (d: Omit<SessionEventDraft, 'sessionId' | 'agentPath' | 'receivedAt' | 'source'>) => void
  }> = []

  const adapter: AgentAdapter = {
    kind: 'stub',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
    open: async (opts: OpenOptions): Promise<AdapterSession> => {
      openCalls++
      const delay = openDelayMs
      if (delay > 0) await sleep(delay)
      let seq = 0
      let listener: ((d: SessionEventDraft) => void) | undefined
      const rec = {
        sessionId: opts.sessionId,
        closed: false,
        state: 'idle' as 'idle' | 'running' | 'closed',
        emit: (d: Omit<SessionEventDraft, 'sessionId' | 'agentPath' | 'receivedAt' | 'source'>) => {
          listener?.({
            ...d,
            sessionId: opts.sessionId,
            agentPath: [],
            receivedAt: Date.now(),
            source: { streamId: `st-${opts.sessionId}-${String(openCalls)}`, seq: ++seq, index: 0 },
          } as unknown as SessionEventDraft)
        },
      }
      createdSessions.push(rec)
      return {
        sessionId: opts.sessionId,
        engineRef: () => `eng-${opts.sessionId}`,
        whenEngineRef: () => Promise.resolve(`eng-${opts.sessionId}`),
        state: () => rec.state,
        canSteer: () => false,
        activeTasks: () => (rec.state === 'running' ? 1 : 0),
        pendingRequests: () => 0,
        onEvent: (fn) => { listener = fn; return () => { listener = undefined } },
        prompt: async (_id, text) => {
          rec.state = 'running'
          rec.emit({ kind: 'user_message', input: text, evidence: 'acknowledged' } as never)
          rec.emit({ kind: 'turn_started' } as never)
        },
        cancel: async () => { rec.state = 'idle' },
        answer: async () => false,
        close: async () => { rec.closed = true; rec.state = 'closed' },
      }
    },
    dispose: async () => {},
  }

  let node: DeviceNode | undefined
  try {
    const store = fileTokenStore(join(stateDir, 'token.json'))
    const locations = resolveLocations({
      homeDir,
      userDataDir: join(root, 'ud'),
      args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: wsDir },
    })
    node = new DeviceNode({
      hubUrl: hub.url,
      stateDir,
      locations,
      homeDir,
      store,
      leaseDisconnectMs: 80,
      device: { name: 'chaos-node', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '1' } },
      agents: [{ id: 'stub', adapter }],
    })
    hub.pairCodes.add('pair-chaos')
    await node.link.pair('pair-chaos')
    await node.start()
    await waitFor(() => node!.link.state() === 'online', 5000, 'node online')

    // 1) Concurrent duplicate `node.session.open` for the same sessionId must coalesce to ONE AdapterSession
    openCalls = 0
    openDelayMs = 40
    const dupResults = await Promise.all(
      Array.from({ length: 8 }, () =>
        hub.call('node.session.open', {
          sessionId: 'ses_dup',
          agentId: 'stub',
          mode: 'new',
          cwd: wsDir,
          writes: true,
          permissionMode: 'write',
        }),
      ),
    )
    assert.equal(dupResults.length, 8)
    assert.equal(openCalls, 1, `concurrent duplicate open must spawn 1 adapter session, got ${openCalls}`)
    assert.equal(node.leases.all().filter((l) => l.sessionId === 'ses_dup').length, 1)

    // 2) Re-opening existing session with new cwd releases old lease; downgrading writes=false releases lease
    openDelayMs = 0
    await hub.call('node.session.open', {
      sessionId: 'ses_dup',
      agentId: 'stub',
      mode: 'resume',
      cwd: wsDir2,
      writes: true,
      permissionMode: 'write',
    })
    assert.equal(node.leases.get(wsDir, 'ses_dup'), undefined, 'old cwd lease must be released when reopening in new cwd')
    assert.ok(node.leases.get(wsDir2, 'ses_dup'), 'new cwd lease must exist')
    await hub.call('node.session.open', {
      sessionId: 'ses_dup',
      agentId: 'stub',
      mode: 'resume',
      cwd: wsDir2,
      writes: false,
      permissionMode: 'read',
    })
    assert.equal(node.leases.get(wsDir2, 'ses_dup'), undefined, 'downgrading writes->false on reopen must release lease')

    // 3) `node.lease.release` RPC syncs `sessionMeta.writes = false`
    await hub.call('node.session.open', {
      sessionId: 'ses_sync',
      agentId: 'stub',
      mode: 'new',
      cwd: wsDir,
      writes: true,
      permissionMode: 'write',
    })
    assert.equal(node.sessionMeta('ses_sync')?.writes, true)
    const rel = await hub.call('node.lease.release', { sessionId: 'ses_sync', reason: 'session_ended' })
    assert.equal(rel.released, true)
    assert.equal(node.sessionMeta('ses_sync')?.writes, false, 'node.lease.release must keep sessionMeta.writes in sync')

    // 4) Archive racing an in-flight slow `node.session.open` must NOT leak an unclosed AdapterSession
    openDelayMs = 80
    const beforeRaceLen = createdSessions.length
    const slowOpen = hub.call('node.session.open', {
      sessionId: 'ses_race_archive',
      agentId: 'stub',
      mode: 'new',
      cwd: wsDir,
      writes: true,
      permissionMode: 'write',
    }).catch(() => undefined)
    await waitFor(() => node!.sessionMeta('ses_race_archive') !== undefined, 2000, 'rec registered during slow open')
    await hub.call('node.session.archive', { sessionId: 'ses_race_archive' })
    await slowOpen
    await sleep(30)
    const racedCreated = createdSessions.slice(beforeRaceLen).filter((s) => s.sessionId === 'ses_race_archive')
    for (const s of racedCreated) {
      assert.equal(s.closed, true, 'late-resolving AdapterSession from open racing archive MUST be closed immediately')
    }
    assert.equal(node.leases.get(wsDir, 'ses_race_archive'), undefined, 'archived session must hold no lease')
    assert.equal(node.sessionMeta('ses_race_archive')?.state, 'archived')

    // 5) Disconnect timeout (`leaseDisconnectMs=80`):
    //    - orphan lease (no Rec) & idle session lease -> released on timeout
    //    - running session -> keeps lease while running, then releases IMMEDIATELY when turn ends while still offline!
    openDelayMs = 0
    await hub.call('node.lease.acquire', { cwd: wsDir, sessionId: 'ses_orphan_only' })
    await hub.call('node.session.open', {
      sessionId: 'ses_idle_off',
      agentId: 'stub',
      mode: 'new',
      cwd: wsDir,
      writes: true,
      permissionMode: 'write',
    })
    await hub.call('node.session.open', {
      sessionId: 'ses_running_off',
      agentId: 'stub',
      mode: 'new',
      cwd: wsDir,
      writes: true,
      permissionMode: 'write',
    })
    await hub.call('node.session.send', {
      sessionId: 'ses_running_off',
      text: 'work hard',
      when: 'now',
      inputId: '11111111-1111-4111-8111-111111111199',
    })
    const runningCtrl = createdSessions.find((s) => s.sessionId === 'ses_running_off' && !s.closed)!
    assert.equal(runningCtrl.state, 'running')

    // Queue a follow-up item on the running session to also verify queueFlushTimers cleanup on stop()
    await hub.call('node.session.send', {
      sessionId: 'ses_running_off',
      text: 'queued while running',
      when: 'after_turn',
      inputId: '11111111-1111-4111-8111-111111111198',
    })

    // Close hub so node stays offline past leaseDisconnectMs (80ms)
    await hub.close()
    await waitFor(() => node!.leases.get(wsDir, 'ses_idle_off') === undefined, 2000, 'idle lease released after disconnect timeout')
    assert.equal(node.leases.get(wsDir, 'ses_orphan_only'), undefined, 'orphan lease with no Rec MUST also be released after disconnect timeout')
    assert.ok(node.leases.get(wsDir, 'ses_running_off'), 'running session MUST keep lease while still running offline')

    // End the running turn while still offline past leaseDisconnectMs -> lease MUST be released now!
    runningCtrl.state = 'idle'
    runningCtrl.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } } as never)
    await waitFor(() => node!.leases.get(wsDir, 'ses_running_off') === undefined, 1500, 'running lease released once turn ends offline')
    assert.equal(node.sessionMeta('ses_running_off')?.writes, false)

    await node.stop()
    // Ensure no lingering queue flush timers remain after stop()
    assert.equal((node as unknown as { queueFlushTimers: Map<string, unknown> }).queueFlushTimers.size, 0, 'queueFlushTimers must be empty after node.stop()')
  } finally {
    await node?.stop().catch(() => undefined)
    await hub.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test('chaos CodexSharedServerPool: concurrent acquire race spawns exactly 1 server, handler leak soak, idle eviction, and RSS drain rotation', async () => {
  const fakeCodex = fileURLToPath(new URL('./fake/fake-codex.mjs', import.meta.url))
  const spec = { command: process.execPath, args: [fakeCodex] }

  // 1) Concurrent cold acquire race (8 parallel acquires -> MUST spawn exactly 1 process, zero orphans!)
  const pool1 = new CodexSharedServerPool({ idleStopMs: 80 })
  const spawnedPids = new Set<number>()
  try {
    const dummyHandlers = (): CodexPoolHandlers => ({
      onNotification: () => {},
      onRequest: async () => ({}),
      onExit: () => {},
    })
    const servers = await Promise.all(Array.from({ length: 8 }, () => pool1.acquire(spec, dummyHandlers())))
    for (const s of servers) if (s.pid) spawnedPids.add(s.pid)
    assert.equal(spawnedPids.size, 1, `concurrent acquire must share 1 process, got PIDs: ${[...spawnedPids].join(', ')}`)
    assert.equal(pool1.activeServerCount, 1)

    // Even WITHOUT acquiring any lease, idle eviction must still reap the server after idleStopMs!
    await waitFor(() => pool1.activeServerCount === 0, 1500, 'idle eviction after acquire without lease')
    for (const pid of spawnedPids) {
      await waitFor(() => !isPidAlive(pid), 3000, `reaped server pid ${pid} exit`)
      assert.equal(isPidAlive(pid), false, `reaped server pid ${pid} must not survive`)
    }
  } finally {
    await pool1.disposeAll()
    for (const pid of spawnedPids) {
      if (isPidAlive(pid)) { try { process.kill(pid, 'SIGKILL') } catch {} }
    }
  }

  // 2) Handler / listener retention soak: 60 sequential acquire+lease+release cycles while 1 anchor lease holds server open
  const pool2 = new CodexSharedServerPool({ idleStopMs: 5_000 })
  try {
    const anchor = await pool2.acquire(spec, {
      onNotification: () => {},
      onRequest: async () => ({}),
      onExit: () => {},
    })
    const releaseAnchor = anchor.acquireLease('anchor')

    let staleNotifHits = 0
    for (let i = 0; i < 60; i++) {
      let released = false
      const srv = await pool2.acquire(spec, {
        onNotification: () => { if (released) staleNotifHits++ },
        onRequest: async () => ({}),
        onExit: () => {},
      })
      const rel = srv.acquireLease(`ephemeral-${String(i)}`)
      rel()
      released = true
    }

    // Trigger real notifications from fake-codex (`thread/start` emits `thread/started` + `thread/name/updated`)
    await anchor.rpc.request('thread/start', { cwd: tmpdir() }, { timeout: 5_000 })
    await sleep(50)
    assert.equal(staleNotifHits, 0, `released pool handlers leaked and received ${staleNotifHits} stale notifications`)

    releaseAnchor()
  } finally {
    await pool2.disposeAll()
  }

  // 3) RSS ceiling drain rotation through real CodexHost / createCodexAdapter
  //    `rssCeilingKb: 1` (1 KB) guarantees any real Node child (~40+ MB RSS) exceeds ceiling!
  const pool3 = new CodexSharedServerPool({ idleStopMs: 120, rssCeilingKb: 1 })
  const adapter = createCodexAdapter(spec, { pool: pool3 })
  try {
    const s1 = await adapter.open({ sessionId: 'ses_rss_1', cwd: tmpdir() })
    const pid1 = (pool3 as unknown as { entries: Map<string, Array<{ proc: { child: { pid?: number } } }>> })
      .entries.values().next().value?.[0]?.proc.child.pid
    assert.ok(pid1 && pid1 > 1, 'first codex server started')

    // Force RSS check window and open a second session -> pool must mark server 1 draining and rotate server 2 onto a new PID!
    for (const group of (pool3 as unknown as { entries: Map<string, Array<{ lastRssCheckAt: number }>> }).entries.values()) {
      for (const e of group) e.lastRssCheckAt = 0
    }
    const s2 = await adapter.open({ sessionId: 'ses_rss_2', cwd: tmpdir() })
    // Wait for async `ps -o rss=` check to mark entry 1 draining, then open s3 to verify rotation to fresh PID
    await waitFor(() => {
      for (const group of (pool3 as unknown as { entries: Map<string, Array<{ draining: boolean }>> }).entries.values()) {
        if (group.some((e) => e.draining)) return true
      }
      return false
    }, 3000, 'server 1 marked draining after RSS ceiling exceeded')

    const s3 = await adapter.open({ sessionId: 'ses_rss_3', cwd: tmpdir() })
    assert.equal(pool3.activeServerCount, 2, 'new session must rotate onto a fresh non-draining server while draining server finishes active sessions')

    // Closing s1 & s2 drains server 1 immediately while server 2 stays alive for s3
    await s1.close()
    await s2.close()
    await waitFor(() => pool3.activeServerCount === 1, 2000, 'draining server 1 exits immediately when its last lease closes')
    await waitFor(() => !isPidAlive(pid1!), 3000, 'draining server 1 process exit')
    assert.equal(isPidAlive(pid1!), false, 'draining server 1 process must exit')

    await s3.close()
    await waitFor(() => pool3.activeServerCount === 0, 2000, 'server 2 reaped after idleStopMs')
  } finally {
    await adapter.dispose()
  }
})

test('chaos runtime: supervisor failed-spawn fast stop, supervised process soak, JsonRpcPeer abort/listener leaks, assembler & cache bounds', async () => {
  // 1) Failed spawn (direct:true, missing binary): stop() MUST NOT hang for 6.5s PROVIDER_SUPERVISOR_MAX_STOP_MS!
  const missing = spawnSupervisedProcess({
    command: '/nonexistent/definitely-not-a-binary-aa-chaos',
    args: [],
    cwd: tmpdir(),
    env: process.env,
    direct: true,
  })
  await new Promise<void>((resolve) => {
    missing.child.once('error', () => resolve())
  })
  const t0 = Date.now()
  await missing.stop()
  const stopMs = Date.now() - t0
  assert.ok(stopMs < 500, `stop() on already-errored child hung for ${stopMs}ms (expected < 500ms)`)

  // 2) Supervised process repeated lifecycle soak (10 cycles): zero surviving children, zero active handle leak
  const timersBefore = countResources('Timeout')
  const procsBefore = countResources('Process')
  const pids: number[] = []
  for (let i = 0; i < 10; i++) {
    const p = spawnSupervisedProcess({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 10000)'],
      cwd: tmpdir(),
      env: process.env,
      stdinEndGraceMs: 100,
      sigtermGraceMs: 200,
    })
    const pgid = await p.pgid
    if (pgid) pids.push(pgid)
    await p.stop({ immediate: true })
  }
  await sleep(50)
  for (const pgid of pids) {
    let alive = false
    try { process.kill(-pgid, 0); alive = true } catch { alive = false }
    assert.equal(alive, false, `supervised group ${pgid} leaked after stop`)
  }
  assert.ok(countResources('Process') <= procsBefore, `Process handles leaked: before=${procsBefore} after=${countResources('Process')}`)
  assert.ok(countResources('Timeout') <= timersBefore + 2, `Timeout handles leaked: before=${timersBefore} after=${countResources('Timeout')}`)

  // 3) JsonRpcPeer mid-flight AbortSignal rejection + zero AbortSignal listener leak across 300 calls
  const peer = new JsonRpcPeer(() => {})
  const ac = new AbortController()
  const tAbort = Date.now()
  const pendingReq = peer.request('slow/method', {}, { timeout: 60_000, signal: ac.signal })
  setTimeout(() => ac.abort(new Error('cancelled-mid-flight')), 20)
  await assert.rejects(pendingReq, /cancelled-mid-flight/)
  assert.ok(Date.now() - tAbort < 500, 'mid-flight abort must reject immediately instead of waiting for 60s timeout')

  // Repeated completed requests sharing one AbortSignal must NOT accumulate abort listeners
  const sharedAc = new AbortController()
  const echoPeer = new JsonRpcPeer((msg) => {
    const m = msg as { id?: number }
    if (m.id !== undefined) queueMicrotask(() => echoPeer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true } })))
  })
  const timersBeforeRpc = countResources('Timeout')
  for (let i = 0; i < 300; i++) {
    await echoPeer.request('ping', {}, { timeout: 30_000, signal: sharedAc.signal })
  }
  // Check listener count via Node's getEventListeners
  const eventsMod = (await import('node:events')) as unknown as { getEventListeners: (t: EventTarget, name: string) => unknown[] }
  assert.equal(eventsMod.getEventListeners(sharedAc.signal, 'abort').length, 0, 'JsonRpcPeer leaked abort listeners on shared AbortSignal')
  assert.ok(countResources('Timeout') <= timersBeforeRpc, 'JsonRpcPeer leaked request timeout timers')
  peer.close()
  echoPeer.close()

  // 4) ProviderTimelineAssembler + TranscriptReadCache bounded-memory soak
  const asm = new ProviderTimelineAssembler({ sessionId: 'ses_soak', maxToolOutputBytes: 512 })
  let count = 0
  const unsub = asm.onEvent(() => { count++ })
  for (let turn = 1; turn <= 100; turn++) {
    asm.apply({ type: 'turn.open', turn })
    for (let j = 0; j < 20; j++) {
      asm.apply({ type: 'tool.open', callId: `c_${turn}_${j}`, tool: 'bash', input: { cmd: 'echo hi' } })
      asm.apply({ type: 'tool.close', callId: `c_${turn}_${j}`, result: 'ok', output: 'A'.repeat(4096) })
    }
    asm.apply({ type: 'turn.end', turn, outcome: { kind: 'completed' } })
  }
  unsub()
  assert.ok(count >= 4_200)
  assert.equal(asm.pendingRequestCount, 0)
  assert.equal(asm.activeTaskCount, 0)

  const cacheDir = makeTmp('aa-chaos-cache-')
  try {
    const cache = new TranscriptReadCache<string>(64)
    for (let i = 0; i < 200; i++) {
      const f = join(cacheDir, `t-${String(i)}.jsonl`)
      writeFileSync(f, `{"n":${String(i)}}\n`)
      cache.getOrParse(f, () => `val-${String(i)}`)
    }
    assert.equal(cache.size, 64, 'TranscriptReadCache must strictly enforce LRU maxEntries')
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})
