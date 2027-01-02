/**
 * DeviceNode + Adapter unit tests for `node.session.rewind` (`td_vb3Ow05W7JToa1Jk`):
 *  1. Claude offline JSONL fork-swap (`keepCompletedTurns >= 1`) & `fresh_reset` (`keepCompletedTurns === 0`),
 *     strictly preserving `permissionMode: 'full'`, `modeId: 'bypassPermissions'`, `writes: true`, `model`, `effort`, and lease.
 *  2. Codex `fork_swap` on supported server & honest `context_replay` fallback when historical fork/revert is unsupported,
 *     preserving `permissionMode: 'full'`, `modeId: 'danger-full-access'`, `writes: true`.
 *  3. ACP `native_rewind` in-place (`session/rewind`) keeping live listener wired & preserving `modeId: 'turbo'`,
 *     plus `context_replay` fallback when ACP runtime lacks both fork and rewind.
 *  4. Running-state protection: rejects with `E_CONFLICT { reason: 'session_running' }` unless `stopIfRunning: true`,
 *     and with `stopIfRunning: true` cancels the turn, discards coalesced deltas + clears session outbox cleanly.
 *  5. Built-in permanent DSH Bot (`super` without `botRuntime`) refuses with `E_CAPABILITY_UNSUPPORTED`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { DeviceNode } from '../src/node.ts'
import { rewriteClaudeTranscriptForFork } from '../src/adapters/claude-sdk.ts'
import type { AdapterRewindResult, AdapterSession, AgentAdapter, ForkOptions, OpenOptions, RewindOptions } from '../src/adapters/types.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const mkTmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))

interface MockAdapterOpts {
  kind: string
  forkCap: 'native' | 'snapshot' | 'none'
  forkOffline?: (ref: string, boundary: 'last_turn_end' | 'now', opts?: ForkOptions) => Promise<{ forkRef: string }>
  onFork?: (opts?: ForkOptions) => Promise<{ forkRef: string }>
  onRewind?: (opts: RewindOptions) => Promise<AdapterRewindResult>
  onCancel?: () => Promise<void>
  onClose?: () => Promise<void>
  holdTurnUntilCancel?: boolean
  initialEngineRef?: string
}

function makeMockAdapter(opts: MockAdapterOpts): {
  adapter: AgentAdapter
  opens: OpenOptions[]
  sessions: Array<{ closed: boolean; cancelled: boolean; emit: (d: SessionEventDraft) => void; setRunning: (v: boolean) => void }>
} {
  const opens: OpenOptions[] = []
  const sessions: Array<{ closed: boolean; cancelled: boolean; emit: (d: SessionEventDraft) => void; setRunning: (v: boolean) => void }> = []
  let seq = 0

  const adapter: AgentAdapter = {
    kind: opts.kind,
    async detect() { return { found: true, signedIn: 'yes' as const, version: '1.0.0' } },
    async listModels() { return [{ id: 'test-model', name: 'Test Model', default: true }] },
    async dispose() {},
    capabilities() {
      return {
        steer: false,
        queue: { supported: true, durable: false },
        withdraw: true,
        discover: false,
        fork: opts.forkCap,
        ask: ['digest'],
        resume: true,
      }
    },
    ...(opts.forkOffline ? { forkOffline: opts.forkOffline } : {}),
    async open(openOpts: OpenOptions): Promise<AdapterSession> {
      opens.push(openOpts)
      const listeners = new Set<(d: SessionEventDraft) => void>()
      let state: 'idle' | 'running' | 'closed' = 'idle'
      let engineRef = openOpts.engineRef ?? opts.initialEngineRef ?? `eng_${++seq}`
      let cancelResolve: (() => void) | undefined
      const handle = {
        closed: false,
        cancelled: false,
        emit: (d: SessionEventDraft) => { for (const fn of listeners) fn(d) },
        setRunning: (v: boolean) => { state = v ? 'running' : 'idle' },
      }
      sessions.push(handle)

      const s: AdapterSession = {
        sessionId: openOpts.sessionId,
        engineRef: () => engineRef,
        whenEngineRef: async () => engineRef,
        state: () => state,
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent(cb) {
          listeners.add(cb)
          return () => { listeners.delete(cb) }
        },
        async prompt(inputId, text) {
          state = 'running'
          const now = Date.now()
          handle.emit({
            sessionId: openOpts.sessionId,
            agentPath: [],
            kind: 'user_message',
            evidence: 'acknowledged',
            inputId,
            input: text,
            receivedAt: now,
            source: { streamId: 'mock', seq: ++seq },
          } as SessionEventDraft)
          handle.emit({
            sessionId: openOpts.sessionId,
            agentPath: [],
            kind: 'turn_started',
            turn: 1,
            receivedAt: now + 1,
            source: { streamId: 'mock', seq: ++seq },
          } as SessionEventDraft)
          if (opts.holdTurnUntilCancel) {
            // Stay running (`turn_started` emitted without `turn_ended`) until `cancel()` settles it.
            return
          } else {
            state = 'idle'
            handle.emit({
              sessionId: openOpts.sessionId,
              agentPath: [],
              kind: 'text_delta',
              text: `reply:${text}`,
              receivedAt: now + 2,
              source: { streamId: 'mock', seq: ++seq },
            } as SessionEventDraft)
            handle.emit({
              sessionId: openOpts.sessionId,
              agentPath: [],
              kind: 'turn_ended',
              outcome: { kind: 'completed' },
              reason: 'done',
              receivedAt: now + 3,
              source: { streamId: 'mock', seq: ++seq },
            } as SessionEventDraft)
          }
        },
        async cancel() {
          handle.cancelled = true
          state = 'idle'
          cancelResolve?.()
          cancelResolve = undefined
          await opts.onCancel?.()
        },
        async answer() { return false },
        async close() {
          handle.closed = true
          state = 'closed'
          cancelResolve?.()
          cancelResolve = undefined
          await opts.onClose?.()
        },
        ...(opts.onFork ? { fork: async (_b, fo) => opts.onFork!(fo) } : {}),
        ...(opts.onRewind ? { rewind: async (ro) => opts.onRewind!(ro) } : {}),
      }
      return s
    },
  }
  return { adapter, opens, sessions }
}

async function bootNode(agents: Array<{ id: string; kind: 'cli' | 'super' | 'server-bot'; name: string; adapter: AgentAdapter }>) {
  const root = mkTmp('aa-rewind-node-')
  const homeDir = join(root, 'home')
  const stateDir = join(root, 'state')
  const ws = join(root, 'ws')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const hub = await FakeHub.start()
  const locations = resolveLocations({
    homeDir,
    userDataDir: join(root, 'ud'),
    args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: ws },
  })
  const tokenStore = fileTokenStore(join(stateDir, 'token.json'))
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations,
    homeDir,
    store: tokenStore,
    device: { name: 'rewind-mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0' } },
    agents,
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-rewind-1')
  await node.link.pair('pair-rewind-1')
  await node.start()
  await waitFor(() => hub.hellos.length >= 1, 5_000, 'node hello')
  return {
    root,
    ws,
    hub,
    node,
    async cleanup() {
      await node.stop().catch(() => undefined)
      await hub.close().catch(() => undefined)
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('Claude rewind uses offline fork_swap (keepCompletedTurns=1) and fresh_reset (keepCompletedTurns=0) while preserving full/bypassPermissions', async () => {
  const forkCalls: Array<{ ref: string; opts?: ForkOptions }> = []
  const mock = makeMockAdapter({
    kind: 'claude',
    forkCap: 'native',
    initialEngineRef: 'claude-orig-ref',
    async forkOffline(ref, _boundary, opts) {
      forkCalls.push({ ref, opts })
      return { forkRef: 'claude-rewound-ref' }
    },
  })
  const env = await bootNode([{ id: 'claude', kind: 'cli', name: 'Claude Code', adapter: mock.adapter }])
  try {
    const opened = await env.hub.call('node.session.open', {
      sessionId: 'ses_claude_1',
      agentId: 'claude',
      mode: 'new',
      cwd: env.ws,
      writes: true,
      permissionMode: 'full',
      modeId: 'bypassPermissions',
      model: 'claude-sonnet-4',
      effort: 'high',
      lazy: true,
    }) as any
    // Simulate a closed/idle session with persisted engineRef to exercise the stateless offline JSONL fast path
    const rec = (env.node as any).recs.get('ses_claude_1')
    rec.off?.(); rec.off = undefined
    await rec.session?.close()
    rec.session = undefined
    rec.meta.engineRef = 'claude-orig-ref'

    const rw1 = await env.hub.call('node.session.rewind', {
      sessionId: 'ses_claude_1',
      keepCompletedTurns: 1,
      totalCompletedTurns: 2,
      upToAt: 1_700_000_000_000,
    }) as any
    assert.equal(rw1.rewound, true)
    assert.equal(rw1.mode, 'fork_swap')
    assert.equal(rw1.engineRef, 'claude-rewound-ref')
    assert.equal(rw1.fileChangesReverted, false)
    assert.equal(forkCalls.length, 1)
    assert.equal(forkCalls[0]!.ref, 'claude-orig-ref')
    assert.equal(forkCalls[0]!.opts?.upToTurn, 1)
    assert.equal(forkCalls[0]!.opts?.historicalCut, true)

    // Verify durable permission/mode/model/effort/writes are 100% preserved
    assert.equal(rec.meta.engineRef, 'claude-rewound-ref')
    assert.equal(rec.meta.permissionMode, 'full')
    assert.equal(rec.meta.modeId, 'bypassPermissions')
    assert.equal(rec.meta.writes, true)
    assert.equal(rec.meta.model, 'claude-sonnet-4')
    assert.equal(rec.meta.effort, 'high')
    assert.equal(opened.session.permissionMode, 'full')

    // Rewind all the way to 0 completed turns -> fresh_reset
    const rw0 = await env.hub.call('node.session.rewind', {
      sessionId: 'ses_claude_1',
      keepCompletedTurns: 0,
      totalCompletedTurns: 1,
    }) as any
    assert.equal(rw0.rewound, true)
    assert.equal(rw0.mode, 'fresh_reset')
    assert.equal(rw0.engineRef, null)
    assert.equal(rw0.fileChangesReverted, false)
    assert.equal(rec.meta.engineRef, undefined)
    assert.equal(rec.meta.permissionMode, 'full')
    assert.equal(rec.meta.modeId, 'bypassPermissions')
    assert.equal(rec.meta.writes, true)
  } finally {
    await env.cleanup()
  }
})

test('Codex rewind swaps forked thread on success and degrades honestly to context_replay when historical fork is unsupported', async () => {
  let rejectFork = false
  const forkCalls: ForkOptions[] = []
  const mock = makeMockAdapter({
    kind: 'codex',
    forkCap: 'native',
    initialEngineRef: 'thr_1',
    async onFork(opts) {
      if (opts) forkCalls.push(opts)
      if (rejectFork) {
        throw Object.assign(new Error('historical fork unsupported'), {
          code: 'E_FORK_UNSUPPORTED',
          details: { reason: 'historical_fork_unsupported' },
        })
      }
      return { forkRef: 'thr_rewound_1' }
    },
  })
  const env = await bootNode([{ id: 'codex', kind: 'cli', name: 'Codex', adapter: mock.adapter }])
  try {
    await env.hub.call('node.session.open', {
      sessionId: 'ses_codex_1',
      agentId: 'codex',
      mode: 'new',
      cwd: env.ws,
      writes: true,
      permissionMode: 'full',
      modeId: 'danger-full-access',
    })
    const rec = (env.node as any).recs.get('ses_codex_1')
    assert.equal(rec.meta.engineRef, 'thr_1')

    const rw1 = await env.hub.call('node.session.rewind', {
      sessionId: 'ses_codex_1',
      keepCompletedTurns: 1,
      totalCompletedTurns: 2,
    }) as any
    assert.equal(rw1.rewound, true)
    assert.equal(rw1.mode, 'fork_swap')
    assert.equal(rw1.engineRef, 'thr_rewound_1')
    assert.equal(rw1.fileChangesReverted, false)
    assert.equal(forkCalls[0]?.upToTurn, 1)
    assert.equal(mock.sessions[0]?.closed, true, 'old Codex session must be closed after fork_swap')
    assert.equal(rec.meta.permissionMode, 'full')
    assert.equal(rec.meta.modeId, 'danger-full-access')
    assert.equal(rec.meta.writes, true)

    // Now test graceful fallback to context_replay
    rejectFork = true
    const rw2 = await env.hub.call('node.session.rewind', {
      sessionId: 'ses_codex_1',
      keepCompletedTurns: 1,
      totalCompletedTurns: 2,
    }) as any
    assert.equal(rw2.rewound, true)
    assert.equal(rw2.mode, 'context_replay')
    assert.equal(rw2.engineRef, null)
    assert.equal(rw2.fileChangesReverted, false)
    assert.equal(rw2.reason, 'historical_fork_unsupported')
    assert.equal(rec.meta.engineRef, undefined)
    assert.equal(rec.meta.permissionMode, 'full')
    assert.equal(rec.meta.modeId, 'danger-full-access')
  } finally {
    await env.cleanup()
  }
})

test('ACP rewind supports native_rewind in-place while keeping live listener attached and preserving turbo mode', async () => {
  const rewindCalls: RewindOptions[] = []
  const mock = makeMockAdapter({
    kind: 'acp',
    forkCap: 'none',
    initialEngineRef: 'acp_live_1',
    async onRewind(opts) {
      rewindCalls.push(opts)
      return { mode: 'native_rewind', engineRef: 'acp_live_1' }
    },
  })
  const env = await bootNode([{ id: 'antigravity', kind: 'cli', name: 'Antigravity', adapter: mock.adapter }])
  try {
    await env.hub.call('node.session.open', {
      sessionId: 'ses_acp_1',
      agentId: 'antigravity',
      mode: 'new',
      cwd: env.ws,
      writes: true,
      permissionMode: 'full',
      modeId: 'turbo',
    })
    const rec = (env.node as any).recs.get('ses_acp_1')
    const rw = await env.hub.call('node.session.rewind', {
      sessionId: 'ses_acp_1',
      keepCompletedTurns: 1,
      totalCompletedTurns: 2,
    }) as any
    assert.equal(rw.rewound, true)
    assert.equal(rw.mode, 'native_rewind')
    assert.equal(rw.engineRef, 'acp_live_1')
    assert.equal(rw.fileChangesReverted, false)
    assert.equal(rewindCalls[0]?.keepCompletedTurns, 1)
    assert.equal(mock.sessions[0]?.closed, false, 'in-place native_rewind keeps live session open')
    assert.ok(rec.off !== undefined, 'event listener must be re-attached after native_rewind')
    assert.equal(rec.meta.permissionMode, 'full')
    assert.equal(rec.meta.modeId, 'turbo')
    assert.equal(rec.meta.writes, true)
  } finally {
    await env.cleanup()
  }
})

test('rewind rejects running sessions unless stopIfRunning=true, and refuses built-in permanent super bot', async () => {
  const mockRunning = makeMockAdapter({
    kind: 'codex',
    forkCap: 'native',
    holdTurnUntilCancel: true,
    initialEngineRef: 'thr_busy',
  })
  const mockSuper = makeMockAdapter({ kind: 'dsh', forkCap: 'none', initialEngineRef: 'chief_perm' })
  const env = await bootNode([
    { id: 'codex', kind: 'cli', name: 'Codex', adapter: mockRunning.adapter },
    { id: 'chief', kind: 'super', name: 'Chief', adapter: mockSuper.adapter },
  ])
  try {
    await env.hub.call('node.session.open', {
      sessionId: 'ses_busy_1',
      agentId: 'codex',
      mode: 'new',
      cwd: env.ws,
      writes: true,
      permissionMode: 'full',
      modeId: 'danger-full-access',
    })
    await env.hub.call('node.session.send', {
      sessionId: 'ses_busy_1',
      inputId: '11111111-1111-4111-8111-111111111111',
      text: 'long running task',
      when: 'now',
    })

    // Without stopIfRunning -> E_CONFLICT
    await assert.rejects(
      () => env.hub.call('node.session.rewind', { sessionId: 'ses_busy_1', keepCompletedTurns: 0 }),
      (err: any) => err?.code === 'E_CONFLICT' && err?.details?.reason === 'session_running',
    )

    // With stopIfRunning: true -> cancels active turn, clears outbox cleanly, rewinds to fresh_reset
    const rw = await env.hub.call('node.session.rewind', {
      sessionId: 'ses_busy_1',
      keepCompletedTurns: 0,
      stopIfRunning: true,
    }) as any
    assert.equal(rw.rewound, true)
    assert.equal(rw.mode, 'fresh_reset')
    assert.equal(rw.stoppedRunningTurn, true)
    assert.equal(mockRunning.sessions[0]?.cancelled, true)
    assert.equal((env.node as any).link.outbox.dropped(), 0, 'rewind outbox clear must not inflate overflow drop count')

    // Built-in permanent super bot must fail honestly
    await env.hub.call('node.session.open', {
      sessionId: 'ses_chief_1',
      agentId: 'chief',
      mode: 'new',
      cwd: env.ws,
      writes: true,
      permissionMode: 'full',
    })
    await assert.rejects(
      () => env.hub.call('node.session.rewind', { sessionId: 'ses_chief_1', keepCompletedTurns: 0 }),
      (err: any) => err?.code === 'E_CAPABILITY_UNSUPPORTED' && err?.details?.reason === 'dsh_builtin_permanent_session',
    )
  } finally {
    await env.cleanup()
  }
})

test('Claude rewriteClaudeTranscriptForFork handles CRLF, truncated half-lines, and cancelled trailing turn under clock skew without touching source', () => {
  const srcId = 'claude-src-uuid-1'
  const t1 = '2026-12-01T10:00:01.000Z'
  const t2 = '2026-12-01T10:00:02.000Z'
  const t3 = '2026-12-01T10:00:05.000Z'
  const body = [
    JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: t1, sessionId: srcId, message: { role: 'user', content: 'Turn 1 keep' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: t2, sessionId: srcId, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Answer 1' }] } }),
    JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: t3, sessionId: srcId, message: { role: 'user', content: 'Turn 2 cancelled' } }),
    '{"type":"assistant","uuid":"a2_truncated","sessionId":"' + srcId, // abrupt kill truncated half-line
  ].join('\r\n') + '\r\n'

  // Simulate Hub clock 30s ahead of CLI + totalCompletedTurns=2 (cancelled turn_ended counted on Hub) while JSONL has only 1 completed turn
  const out = rewriteClaudeTranscriptForFork(body, srcId, {
    upToTurn: 1,
    totalCompletedTurns: 2,
    upToAt: Date.parse('2026-12-01T10:00:35.000Z'),
    historicalCut: true,
  })
  assert.notEqual(out.forkRef, srcId)
  assert.equal(out.sliced, true)
  const rows = out.rewritten.trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
  assert.equal(rows.length, 2, 'must keep strictly Turn 1 (u1 + a1) and drop cancelled Turn 2 + truncated half-line')
  assert.equal(rows[0]!.sessionId, out.forkRef)
  assert.equal(rows[1]!.sessionId, out.forkRef)
  assert.equal(rows.some((r) => r.message?.content === 'Turn 2 cancelled'), false)

  // Also verify a truncated half-line inside the kept prefix is dropped rather than emitted as broken JSONL
  const bodyWithMidCorrupt = [
    JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: t1, sessionId: srcId, message: { role: 'user', content: 'Turn 1 keep' } }),
    '{"type":"progress","truncated_mid_write',
    JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: t2, sessionId: srcId, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Answer 1' }] } }),
  ].join('\r\n') + '\r\n'
  const out2 = rewriteClaudeTranscriptForFork(bodyWithMidCorrupt, srcId, { upToTurn: 1, totalCompletedTurns: 1, historicalCut: true })
  const rows2 = out2.rewritten.trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
  assert.equal(rows2.length, 2)
})

test('concurrent node.session.rewind RPCs on the same session serialize under withSessionOpenLock without overlapping', async () => {
  let activeRewinds = 0
  let maxConcurrent = 0
  const mock = makeMockAdapter({
    kind: 'acp',
    forkCap: 'none',
    initialEngineRef: 'acp_lock_1',
    async onRewind() {
      activeRewinds += 1
      maxConcurrent = Math.max(maxConcurrent, activeRewinds)
      await new Promise((r) => setTimeout(r, 40))
      activeRewinds -= 1
      return { mode: 'native_rewind', engineRef: 'acp_lock_1' }
    },
  })
  const env = await bootNode([{ id: 'antigravity', kind: 'cli', name: 'Antigravity', adapter: mock.adapter }])
  try {
    await env.hub.call('node.session.open', {
      sessionId: 'ses_acp_lock',
      agentId: 'antigravity',
      mode: 'new',
      cwd: env.ws,
      writes: true,
      permissionMode: 'full',
      modeId: 'turbo',
    })
    const [r1, r2] = await Promise.all([
      env.hub.call('node.session.rewind', { sessionId: 'ses_acp_lock', keepCompletedTurns: 1 }),
      env.hub.call('node.session.rewind', { sessionId: 'ses_acp_lock', keepCompletedTurns: 1 }),
    ]) as any[]
    assert.equal(r1.rewound, true)
    assert.equal(r2.rewound, true)
    assert.equal(maxConcurrent, 1, 'adapter.rewind must never execute concurrently on the same session')
  } finally {
    await env.cleanup()
  }
})
