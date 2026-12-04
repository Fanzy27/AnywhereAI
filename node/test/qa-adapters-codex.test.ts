/**
 * Deep adversarial QA regression suite for OpenAI Codex adapter & shared server pool
 * (`codex.ts`, `codex-pool.ts`, `codex-stream.ts`).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  SessionEventDraftSchema,
  utf8ByteLength,
  type SessionEventDraft,
} from '@anywhereai/protocol'
import { CodexSharedServerPool } from '../src/adapters/codex-pool.ts'
import { createCodexAdapter, toolItemInput } from '../src/adapters/codex.ts'
import { CodexStreamProjection } from '../src/adapters/codex-stream.ts'

const FAKE_CODEX = fileURLToPath(new URL('./fake/fake-codex.mjs', import.meta.url))

function makeTmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `aa-qa-${prefix}`))
}

async function waitFor(pred: () => boolean, ms = 5_000, label = 'timeout'): Promise<void> {
  const deadline = Date.now() + ms
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

test('CodexSharedServerPool: concurrent acquire() spawns only ONE server, reuses :nofeatures fallback, survives stderr flood, and drains on real provider RSS', async () => {
  const dir = makeTmp('codex-pool-qa-')
  const spawnCountFile = join(dir, 'spawns.log')
  const fakeScript = join(dir, 'fake-codex-pool.mjs')

  writeFileSync(
    fakeScript,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(spawnCountFile)}, JSON.stringify({ pid: process.pid, args }) + '\\n')

// Optionally reject feature flags on first launch when FAKE_REJECT_FEATURES=1
if (process.env.FAKE_REJECT_FEATURES === '1' && args.includes('-c')) {
  process.stderr.write('unknown option -c\\n')
  process.exit(2)
}

// Flood stderr with > 200 KiB (exceeding 64 KiB POSIX pipe buffer!) when FAKE_STDERR_FLOOD=1
if (process.env.FAKE_STDERR_FLOOD === '1') {
  const chunk = 'W'.repeat(4096) + '\\n'
  for (let i = 0; i < 60; i++) process.stderr.write(chunk)
}

const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    setTimeout(() => out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'fake-pool' } }), 40)
  } else if (m.method === 'ping') {
    out({ jsonrpc: '2.0', id: m.id, result: { pid: process.pid } })
  } else if (m.id !== undefined) {
    out({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeScript, 0o755)

  const pool = new CodexSharedServerPool({ idleStopMs: 5_000 })
  try {
    // 1. Concurrent acquire() with stderr flood: MUST spawn exactly ONE server and NEVER deadlock on 240 KiB stderr!
    const spec = { command: fakeScript, env: { FAKE_STDERR_FLOOD: '1' } }
    const noopHandlers = () => ({
      onNotification: () => undefined,
      onRequest: async () => ({}),
      onExit: () => undefined,
    })
    const [s1, s2, s3] = await Promise.all([
      pool.acquire(spec, noopHandlers()),
      pool.acquire(spec, noopHandlers()),
      pool.acquire(spec, noopHandlers()),
    ])
    assert.equal(pool.activeServerCount, 1, 'concurrent acquire() must share a single server, never spawn duplicates or orphan entries')
    const r1 = (await s1.rpc.request('ping')) as { pid: number }
    const r2 = (await s2.rpc.request('ping')) as { pid: number }
    const r3 = (await s3.rpc.request('ping')) as { pid: number }
    assert.equal(r1.pid, r2.pid)
    assert.equal(r2.pid, r3.pid)
    const spawns = readFileSync(spawnCountFile, 'utf8').trim().split('\n')
    assert.equal(spawns.length, 1, `expected exactly 1 spawned process, got ${spawns.length}`)

    // 2. Out-of-band server.stop() MUST invoke onExit handler
    let exitCalled = false
    const s4 = await pool.acquire(spec, {
      onNotification: () => undefined,
      onRequest: async () => ({}),
      onExit: () => { exitCalled = true },
    })
    await s4.stop(true)
    assert.equal(exitCalled, true, 'stopEntry must notify registered onExit handlers')
    assert.equal(pool.activeServerCount, 0)
  } finally {
    await pool.disposeAll()
  }

  // 3. :nofeatures fallback MUST be reused on subsequent acquire() calls (never re-spawning doomed feature-flag servers)
  writeFileSync(spawnCountFile, '')
  const fallbackPool = new CodexSharedServerPool({
    idleStopMs: 5_000,
    featureArgs: ['-c', 'features.default_mode_request_user_input=true'],
  })
  try {
    const fbSpec = { command: fakeScript, env: { FAKE_REJECT_FEATURES: '1' } }
    const h = { onNotification: () => undefined, onRequest: async () => ({}), onExit: () => undefined }
    const a1 = await fallbackPool.acquire(fbSpec, h)
    const rel1 = a1.acquireLease('l1')
    const p1 = (await a1.rpc.request('ping')) as { pid: number }
    const countAfterFirst = readFileSync(spawnCountFile, 'utf8').trim().split('\n').length
    assert.equal(countAfterFirst, 2, 'first acquire tries featureArgs then falls back to nofeatures')

    const a2 = await fallbackPool.acquire(fbSpec, h)
    const p2 = (await a2.rpc.request('ping')) as { pid: number }
    assert.equal(p2.pid, p1.pid, 'second acquire must reuse the live :nofeatures fallback server')
    const countAfterSecond = readFileSync(spawnCountFile, 'utf8').trim().split('\n').length
    assert.equal(countAfterSecond, 2, 'second acquire must NOT spawn another doomed featureArgs server')
    rel1()
  } finally {
    await fallbackPool.disposeAll()
  }

  // 4. RSS cap draining checks the REAL provider PGID (not supervisor child.pid) and drains cleanly when lease releases
  const checkedPids: number[] = []
  let fakeRssKb = 10_000
  const rssPool = new CodexSharedServerPool({
    idleStopMs: 60_000,
    rssCeilingKb: 50_000,
    rssCheckIntervalMs: 0,
    readRssKb: async (pid: number) => {
      checkedPids.push(pid)
      return fakeRssKb
    },
  } as any)
  try {
    const rssSpec = { command: fakeScript }
    const h = { onNotification: () => undefined, onRequest: async () => ({}), onExit: () => undefined }
    const srv1 = await rssPool.acquire(rssSpec, h)
    const release1 = srv1.acquireLease('lease-1')
    const providerPid1 = ((await srv1.rpc.request('ping')) as { pid: number }).pid
    // On POSIX with supervisor wrapper, supervisor pid !== provider pid
    if (process.platform !== 'win32') {
      assert.notEqual(srv1.pid, providerPid1, 'test sanity: supervised child runs in its own detached process group')
    }

    // Spike RSS above ceiling and trigger check on second acquire
    fakeRssKb = 100_000
    await rssPool.acquire(rssSpec, h)
    await waitFor(() => srv1.draining === true, 2_000, 'srv1 marked draining')
    assert.ok(checkedPids.includes(providerPid1), `RSS check must measure real provider PID (${providerPid1}), not supervisor (${String(srv1.pid)}); checked: ${JSON.stringify(checkedPids)}`)

    // While lease-1 is still held, srv1 stays alive, and a new acquire starts a fresh server srv2!
    assert.equal(srv1.exited, false)
    fakeRssKb = 10_000
    const srv2 = await rssPool.acquire(rssSpec, h)
    const providerPid2 = ((await srv2.rpc.request('ping')) as { pid: number }).pid
    assert.notEqual(providerPid2, providerPid1, 'new acquire while draining must get a fresh app-server')
    assert.equal(rssPool.activeServerCount, 2)

    // Releasing lease-1 drains & stops srv1 while srv2 stays healthy
    release1()
    await waitFor(() => srv1.exited === true, 3_000, 'draining srv1 reaped after last lease released')
    assert.equal(rssPool.activeServerCount, 1)
    assert.equal(srv2.exited, false)

    // 5. Zero-lease acquire() when readRssKb triggers draining mid-acquire MUST return a live server (never kill before return)
    fakeRssKb = 100_000
    const srv2Reused = await rssPool.acquire(rssSpec, h)
    await waitFor(() => srv2Reused.draining === true, 2_000, 'zero-lease srv2 marked draining')
    assert.equal(srv2Reused.exited, false, 'zero-lease acquire() must not kill draining server before returning it')
    const pingAfterDrain = (await srv2Reused.rpc.request('ping')) as { pid: number }
    assert.equal(pingAfterDrain.pid, providerPid2, 'returned zero-lease server must remain live for immediate RPC')

    // Subsequent acquire() gets a fresh server srv3; acquiring & releasing a lease on srv2Reused reaps it
    fakeRssKb = 10_000
    const srv3 = await rssPool.acquire(rssSpec, h)
    const providerPid3 = ((await srv3.rpc.request('ping')) as { pid: number }).pid
    assert.notEqual(providerPid3, providerPid2)
    const rel2 = srv2Reused.acquireLease('late-lease')
    rel2()
    await waitFor(() => srv2Reused.exited === true, 3_000, 'draining srv2 reaped on lease release')
    assert.equal(srv3.exited, false)
  } finally {
    await rssPool.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CodexAdapter: multi-turn subagent survives after turn 1, permissionProfile/list works without collaborationMode/list, outputDelta is bounded, resume fallback notice arrives, crash recovers', async () => {
  const dir = makeTmp('codex-qa-adv-')
  const fakeScript = join(dir, 'fake-codex-adv.mjs')
  writeFileSync(
    fakeScript,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const rl = createInterface({ input: process.stdin })
let seq = 0
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'fake-codex-adv' } })
    return
  }
  if (m.method === 'collaborationMode/list') {
    out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } })
    return
  }
  if (m.method === 'permissionProfile/list') {
    out({
      jsonrpc: '2.0', id: m.id,
      result: { data: [{ id: 'read-only', allowed: true }, { id: 'workspace-write', allowed: true }, { id: 'danger-full-access', allowed: true }] },
    })
    return
  }
  if (m.method === 'skills/list') {
    out({ jsonrpc: '2.0', id: m.id, result: { data: [] } })
    return
  }
  if (m.method === 'thread/resume') {
    out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'thread gone' } })
    return
  }
  if (m.method === 'thread/start') {
    const id = 'th-' + (++seq)
    out({ jsonrpc: '2.0', id: m.id, result: { thread: { id } } })
    return
  }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const txt = (m.params.input?.[0]?.text ?? '')
    const turnId = 'turn-' + (++seq)
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })

    if (txt === 'MULTI_TURN_CHILD') {
      const cid = 'child-multi-1'
      out({
        jsonrpc: '2.0', method: 'thread/started',
        params: { thread: { id: cid, source: { subAgent: { thread_spawn: { parent_thread_id: tid, agent_nickname: 'helper' } } } } },
      })
      // Child turn 1
      out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: cid, turn: { id: 'ct-1' } } })
      out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: cid, turnId: 'ct-1', itemId: 'ci-1', delta: 'child-turn-1' } })
      out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: cid, turn: { id: 'ct-1', status: 'completed' } } })
      // Wait 50ms so a 0ms scheduleIdle() bug would have killed & retired the child!
      setTimeout(() => {
        out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: cid, turn: { id: 'ct-2' } } })
        out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: cid, turnId: 'ct-2', itemId: 'ci-2', delta: 'child-turn-2' } })
        out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: cid, turn: { id: 'ct-2', status: 'completed' } } })
        out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
      }, 60)
      return
    }

    if (txt === 'HUGE_DELTA') {
      out({ jsonrpc: '2.0', method: 'item/started', params: { threadId: tid, turnId, item: { id: 'cmd-big', type: 'commandExecution', command: 'cat big.log' } } })
      out({ jsonrpc: '2.0', method: 'item/commandExecution/outputDelta', params: { threadId: tid, turnId, itemId: 'cmd-big', delta: 'A'.repeat(250_000) } })
      out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'cmd-big', type: 'commandExecution', command: 'cat big.log', status: 'completed', exitCode: 0, aggregatedOutput: 'B'.repeat(250_000) } } })
      out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
      return
    }

    if (txt === 'CRASH_MID_TURN') {
      out({ jsonrpc: '2.0', id: 777, method: 'item/commandExecution/requestApproval', params: { threadId: tid, itemId: 'c-crash', command: 'rm -rf /' } })
      setTimeout(() => process.exit(137), 50)
      return
    }

    out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: tid, turnId, itemId: 'm-ok', delta: 'recovered:' + txt } })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    'utf8',
  )
  chmodSync(fakeScript, 0o755)

  const adapter = createCodexAdapter({ command: fakeScript }, { serverIdleStopMs: 5_000, idleReclaimMs: 60_000 })
  try {
    // 1. permissionProfile/list still works when collaborationMode/list fails with -32601!
    const cmdList = await adapter.listCommands!({ cwd: dir })
    assert.ok(cmdList.modes?.some((m) => m.id === 'workspace-write'), `expected permissionProfile modes despite collaborationMode/list -32601, got ${JSON.stringify(cmdList.modes)}`)
    assert.ok(cmdList.modes?.some((m) => m.id === 'danger-full-access'))

    // 2. Resume fallback emits E_CODEX_RESUME_FALLBACK buffered so first onEvent listener receives it!
    const s = await adapter.open({ sessionId: 'ses_cx_adv', cwd: dir, engineRef: 'dead-ref-999' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    assert.ok(
      evs.some((e) => e.kind === 'notice' && (e as any).code === 'E_CODEX_RESUME_FALLBACK'),
      'E_CODEX_RESUME_FALLBACK emitted during open() must be delivered to first subscriber',
    )

    // 3. Multi-turn child subagent must survive after completing turn 1 (not killed at 0ms by scheduleIdle!)
    await s.prompt('11111111-1111-4111-8111-111111111111', 'MULTI_TURN_CHILD')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended' && e.agentPath.length === 0), 4_000, 'root turn done')
    const childTexts = evs.filter((e) => e.kind === 'text_delta' && e.agentPath[0] === 'child-multi-1').map((e) => (e as any).text)
    assert.deepEqual(childTexts, ['child-turn-1', 'child-turn-2'], 'multi-turn child subagent must NOT be retired at 0ms after turn 1')

    // 4. Huge outputDelta (250 KiB) MUST be bounded to <= DEFAULT_TOOL_OUTPUT_MAX_BYTES (128 KiB)
    const beforeHuge = evs.length
    await s.prompt('22222222-2222-4222-8222-222222222222', 'HUGE_DELTA')
    await waitFor(() => evs.slice(beforeHuge).some((e) => e.kind === 'turn_ended' && e.agentPath.length === 0), 4_000, 'huge delta turn done')
    const prog = evs.slice(beforeHuge).find((e) => e.kind === 'tool_call_progress') as Extract<SessionEventDraft, { kind: 'tool_call_progress' }> | undefined
    assert.ok(prog?.outputDelta)
    assert.ok(utf8ByteLength(prog.outputDelta) <= DEFAULT_TOOL_OUTPUT_MAX_BYTES, `outputDelta exceeded 128 KiB: ${utf8ByteLength(prog.outputDelta)}`)
    for (const e of evs) assert.equal(SessionEventDraftSchema.safeParse(e).success, true, `invalid draft: ${e.kind}`)

    // 5. Process crash mid-turn with pending approval cancels request, emits runtime_exited, and next open() recovers cleanly
    const beforeCrash = evs.length
    await s.prompt('33333333-3333-4333-8333-333333333333', 'CRASH_MID_TURN')
    await waitFor(() => evs.slice(beforeCrash).some((e) => e.kind === 'exited'), 4_000, 'crash exited')
    const crashSlice = evs.slice(beforeCrash)
    assert.ok(crashSlice.some((e) => e.kind === 'app_request_cancelled'), 'pending approval must be cancelled on crash')
    assert.ok(crashSlice.some((e) => e.kind === 'turn_ended' && (e as any).outcome?.failure === 'runtime_exited'))
    assert.equal(s.state(), 'closed')
    await assert.rejects(s.prompt('44444444-4444-4444-8444-444444444444', 'after crash'), /closed/i)

    // Recovery: opening a new session spawns a fresh app-server and completes turns normally
    const s2 = await adapter.open({ sessionId: 'ses_cx_recover', cwd: dir })
    const evs2: SessionEventDraft[] = []
    s2.onEvent((e) => evs2.push(e))
    await s2.prompt('55555555-5555-4555-8555-555555555555', 'hello-again')
    await waitFor(() => evs2.some((e) => e.kind === 'turn_ended'), 4_000, 'recovered turn')
    assert.ok(evs2.some((e) => e.kind === 'text_delta' && (e as any).text === 'recovered:hello-again'))
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Codex busy /compact & /review rejection, toolItemInput bounds, and CodexStreamProjection adversarial guards', async () => {
  const dir = makeTmp('codex-busy-cmd-')
  const a = createCodexAdapter({ command: process.execPath, args: [FAKE_CODEX] })
  try {
    const s = await a.open({ sessionId: 'ses_cx_busy', cwd: dir })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('66666666-6666-4666-8666-666666666666', 'SLOW task')
    assert.equal(s.state(), 'running')

    const cmpBusy = await s.executeCommand!({ command: 'compact' })
    assert.equal(cmpBusy.ok, false)
    assert.match(cmpBusy.error ?? '', /active turn/i)

    const revBusy = await s.executeCommand!({ command: 'review' })
    assert.equal(revBusy.ok, false)
    assert.match(revBusy.error ?? '', /active turn/i)

    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'slow turn finish')
  } finally {
    await a.dispose()
    rmSync(dir, { recursive: true, force: true })
  }

  // toolItemInput never leaks raw item metadata and bounds huge arguments
  assert.equal(toolItemInput({ id: 'i1', type: 'commandExecution', status: 'inProgress' }), undefined)
  const hugeArgs = toolItemInput({ id: 'i2', type: 'mcpToolCall', arguments: { payload: 'Z'.repeat(300_000) } })
  assert.ok(hugeArgs && utf8ByteLength(hugeArgs) <= DEFAULT_TOOL_OUTPUT_MAX_BYTES, 'toolItemInput must bound oversized arguments')

  // CodexStreamProjection mismatch & limit
  const proj = new CodexStreamProjection()
  proj.begin('t1')
  proj.delta('item/agentMessage/delta', { itemId: 'a1', delta: 'hello' })
  const mismatch = proj.complete({ id: 'a1', type: 'agentMessage', text: 'different' })
  assert.deepEqual(mismatch, [{ kind: 'notice', tone: 'error', code: 'E_CODEX_STREAM_MISMATCH' }])
})
