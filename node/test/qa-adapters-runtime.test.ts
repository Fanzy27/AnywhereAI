/**
 * Deep adversarial QA regression suite for runtime safety modules:
 * `supervisor.ts`, `ownership-journal.ts`, `timeline-assembler.ts`, `transcript-cache.ts`,
 * `background-turn-gate.ts`, plus protocol `bounded.ts` & `failure.ts` integration.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  boundText,
  classifyFailure,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  utf8ByteLength,
  type SessionEventDraft,
} from '@anywhereai/protocol'
import {
  parseSpawnFailureLine,
  ProviderOwnershipJournal,
  ProviderTimelineAssembler,
  spawnSupervisedProcess,
  TranscriptReadCache,
} from '../src/runtime/index.ts'
import { BackgroundTurnGate } from '../src/background-turn-gate.ts'

function makeTmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `aa-qa-${prefix}`))
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('BackgroundTurnGate: non-root (nested subagent) task_ended arms settle timer and transitions heldMode; new task_started during settle grace cancels timer', async () => {
  const deferred: SessionEventDraft[] = []
  const gate = new BackgroundTurnGate({
    sessionId: 'ses_gate_nested',
    settleGraceMs: 30,
    onDeferredEvent: (d) => deferred.push(d),
  })
  const feed = (d: Record<string, unknown>, agentPath: string[] = [], at = 1_000) =>
    gate.process({ sessionId: 'ses_gate_nested', agentPath, receivedAt: at, ...d } as unknown as SessionEventDraft)

  try {
    // 1. Depth-2 subagent task started on non-root agentPath ['child-1']
    feed({ kind: 'turn_started', trigger: 'user' }, [], 100)
    feed({ kind: 'task_started', taskId: 'grandchild-1', taskType: 'agent', background: true }, ['child-1'], 110)
    feed({ kind: 'task_started', taskId: 'mon-nested', taskType: 'tool', nativeType: 'monitor', background: true }, ['child-1'], 115)

    // Root foreground finishes -> held as background_agent
    const y1 = feed({ kind: 'turn_ended', outcome: { kind: 'completed' } }, [], 120)
    assert.equal(y1[0]?.kind, 'turn_yielded')
    assert.equal((y1[0] as any).mode, 'background_agent')
    assert.equal(gate.isHeld(), true)

    // Nested agent task ends on non-root path -> heldMode MUST transition to 'monitoring'
    const end1 = feed({ kind: 'task_ended', taskId: 'grandchild-1', status: 'completed' }, ['child-1'], 200)
    assert.ok(end1.some((e) => e.kind === 'turn_yielded' && (e as any).mode === 'monitoring'), 'non-root task_ended must transition heldMode from background_agent -> monitoring')
    assert.equal(gate.heldModeValue(), 'monitoring')

    // Last nested task ends on non-root path via terminal task_updated -> MUST arm settle timer!
    feed({ kind: 'task_updated', taskId: 'mon-nested', status: 'completed' }, ['child-1'], 250)

    // Before the 30ms settle timer fires, a NEW finite background agent task starts -> must cancel settle timer and switch heldMode!
    const midStart = feed({ kind: 'task_started', taskId: 'late-agent', taskType: 'agent', background: true }, ['child-1'], 260)
    assert.ok(midStart.some((e) => e.kind === 'turn_yielded' && (e as any).mode === 'background_agent'))
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(deferred.length, 0, 'new finite task during settle grace must keep turn held')
    assert.equal(gate.isHeld(), true)

    // Now end the final nested task -> settle timer MUST fire and emit turn_ended(completed)!
    feed({ kind: 'task_ended', taskId: 'late-agent', status: 'completed' }, ['child-1'], 350)
    await new Promise((r) => setTimeout(r, 70))
    assert.equal(deferred.length, 1, 'non-root final task_ended must trigger owed-settle turn_ended')
    assert.equal(deferred[0]?.kind, 'turn_ended')
    assert.equal((deferred[0] as any).outcome?.kind, 'completed')
    assert.equal(gate.isHeld(), false)
  } finally {
    gate.dispose()
  }
})

test('ProviderTimelineAssembler: bounds 128KiB outputs & huge input deltas, handles circular inputs, preserves subagent agentPath on exit cancellation, and deduplicates double exit', () => {
  const asm = new ProviderTimelineAssembler({ sessionId: 'ses_asm_qa' })
  const all: SessionEventDraft[] = []
  asm.onEvent((d) => all.push(d))

  asm.apply({ type: 'turn.open' })

  // Circular object in tool input must not throw
  const circular: Record<string, unknown> = { cmd: 'ls' }
  circular.self = circular
  assert.doesNotThrow(() => {
    asm.apply({ type: 'tool.open', callId: 'c_circ', tool: 'Bash', input: circular })
  })

  // Huge multi-byte UTF-8 tool.input.delta & tool.close must be bounded <= 128 KiB
  const bigUtf8 = '中'.repeat(60_000) // 180,000 bytes > 128 KiB
  const deltaDrafts = asm.apply({ type: 'tool.input.delta', callId: 'c_circ', delta: bigUtf8 })
  const deltaEv = deltaDrafts[0] as Extract<SessionEventDraft, { kind: 'tool_call_input_delta' }>
  assert.ok(utf8ByteLength(deltaEv.delta) <= DEFAULT_TOOL_OUTPUT_MAX_BYTES, `tool.input.delta exceeded 128 KiB: ${utf8ByteLength(deltaEv.delta)}`)

  const closeDrafts = asm.apply({ type: 'tool.close', callId: 'c_circ', result: 'ok', output: bigUtf8 })
  const closeEv = closeDrafts[0] as Extract<SessionEventDraft, { kind: 'tool_call_ended' }>
  const outText = closeEv.content?.[0]?.type === 'text' ? closeEv.content[0].text : ''
  assert.ok(utf8ByteLength(outText) <= DEFAULT_TOOL_OUTPUT_MAX_BYTES)
  assert.ok(outText.includes('truncated'))

  // Pending request on a subagent agentPath MUST be cancelled with that exact agentPath on session.exited
  asm.apply({
    type: 'request.open',
    requestId: 'rq_sub_1',
    requestKind: 'approval',
    requestType: 'can_use_tool',
    action: 'Bash',
    agentPath: ['sub_lane_1'],
  })

  asm.apply({ type: 'session.exited', code: 1, reason: 'segfault' })
  // Second session.exited MUST be idempotent (no duplicate exited event)
  const dupExit = asm.apply({ type: 'session.exited', code: 1, reason: 'segfault again' })
  assert.equal(dupExit.length, 0, 'duplicate session.exited must be ignored')

  const cancelEv = all.find((e) => e.kind === 'app_request_cancelled' && (e as any).requestId === 'rq_sub_1')
  assert.ok(cancelEv)
  assert.deepEqual(cancelEv.agentPath, ['sub_lane_1'], 'cancelled subagent request must preserve its original agentPath')
  assert.equal(all.filter((e) => e.kind === 'exited').length, 1)
})

test('spawnSupervisedProcess: reaps SIGTERM-ignoring grandchild via SIGKILL escalation and surfaces ENOENT spawn failure marker', async () => {
  // 1. Child spawns a grandchild that explicitly traps & ignores SIGTERM; graceful stop() must escalate to SIGKILL -pgid!
  const proc = spawnSupervisedProcess({
    command: process.execPath,
    args: [
      '-e',
      `
      const { spawn } = require('node:child_process');
      process.on('SIGTERM', () => {});
      const gc = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 10000);'], { stdio: 'ignore' });
      console.log('PIDS=' + process.pid + ',' + gc.pid);
      setInterval(() => {}, 10000);
      `,
    ],
    cwd: tmpdir(),
    env: process.env,
    stdinEndGraceMs: 100,
    sigtermGraceMs: 150,
  })

  let childPid = 0
  let gcPid = 0
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for child/grandchild PIDs')), 5_000)
    proc.child.stdout?.setEncoding('utf8')
    proc.child.stdout?.on('data', (chunk: string) => {
      const m = /PIDS=(\d+),(\d+)/.exec(chunk)
      if (m) {
        childPid = Number(m[1])
        gcPid = Number(m[2])
        clearTimeout(timer)
        resolve()
      }
    })
  })
  assert.ok(childPid > 1 && gcPid > 1)
  assert.equal(isPidAlive(gcPid), true)

  await proc.stop() // graceful -> SIGTERM -> 150ms -> SIGKILL -pgid!
  assert.equal(isPidAlive(childPid), false, 'SIGTERM-ignoring child must be SIGKILL-reaped')
  assert.equal(isPidAlive(gcPid), false, 'SIGTERM-ignoring grandchild must be SIGKILL-reaped (zero orphans)')

  // 2. Non-existent binary surfaces structured PROVIDER_SPAWN_FAILURE_MARKER on stderr and settles pgid to null
  const bad = spawnSupervisedProcess({
    command: '/nonexistent/binary-for-qa-supervisor',
    args: [],
    cwd: tmpdir(),
    env: process.env,
  })
  let stderr = ''
  bad.child.stderr?.setEncoding('utf8')
  bad.child.stderr?.on('data', (c: string) => { stderr += c })
  const exitCode = await new Promise<number | null>((resolve) => bad.child.once('exit', (code) => resolve(code)))
  assert.equal(exitCode, 127)
  assert.equal(await bad.pgid, null)
  const parsedFail = parseSpawnFailureLine(stderr)
  assert.ok(parsedFail && parsedFail.code === 'ENOENT')
})

test('ProviderOwnershipJournal: guards against self-kill on PID reuse, cleans corrupt & stale .pending files, and sweeps dead-boot orphan group', async () => {
  const dir = makeTmp('journal-qa-')
  try {
    const j1 = new ProviderOwnershipJournal(dir, 'boot-old')
    const sample = j1.register({ pgid: 999_997, agentId: 'claude' })
    sample.remove()

    const procDir = join(dir, 'provider-processes')
    // 1. Corrupt JSON file
    writeFileSync(join(procDir, 'corrupt.json'), '{not-json')
    // 2. Stale .json.pending file (backdated > 60s)
    const stalePending = join(procDir, 'crashed-write.json.pending')
    writeFileSync(stalePending, '{"partial":')
    const oldTime = new Date(Date.now() - 120_000)
    utimesSync(stalePending, oldTime, oldTime)
    // 3. Adversarial record whose pgid collides with OUR OWN process.pid (PID reuse after crash!)
    writeFileSync(
      join(procDir, 'self-pid-reuse.json'),
      JSON.stringify({
        version: 1,
        nonce: 'self-pid-reuse',
        hostname: sample.record.hostname,
        bootId: 'boot-ancient',
        ownerPid: 999_998,
        pgid: process.pid,
        agentId: 'codex',
        createdAt: Date.now() - 60_000,
      }),
    )

    const j2 = new ProviderOwnershipJournal(dir, 'boot-current')
    const res = await j2.recoverOrphans({ sigtermGraceMs: 100 })
    assert.equal(res.swept, 0, 'must NEVER signal own process.pid on PGID collision')
    assert.ok(res.cleaned >= 2, 'must clean corrupt json and self-pid stale record')
    assert.equal(existsSync(stalePending), false, 'stale .json.pending file must be cleaned on recovery')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TranscriptReadCache: invalidates on atomic rename with identical size+mtime (inode change) and evicts LRU entries', () => {
  const dir = makeTmp('cache-qa-')
  try {
    const f1 = join(dir, 'a.jsonl')
    const f2 = join(dir, 'b.jsonl')
    const f3 = join(dir, 'c.jsonl')
    const fixedTime = new Date('2026-12-01T00:00:00.000Z')
    writeFileSync(f1, '{"v":1}\n')
    utimesSync(f1, fixedTime, fixedTime)
    writeFileSync(f2, '{"v":2}\n')
    writeFileSync(f3, '{"v":3}\n')

    const cache = new TranscriptReadCache<string>(2)
    let reads = 0
    const read = (p: string) => cache.getOrParse(p, () => { reads++; return `${p}:${reads}` })

    assert.equal(read(f1), `${f1}:1`)
    assert.equal(read(f1), `${f1}:1`) // cache hit

    // Atomic replacement with exact SAME byte length & SAME mtimeMs, different inode!
    const tmpFile = join(dir, 'a.tmp')
    writeFileSync(tmpFile, '{"v":9}\n')
    utimesSync(tmpFile, fixedTime, fixedTime)
    renameSync(tmpFile, f1)
    assert.equal(read(f1), `${f1}:2`, 'atomic rename with same size+mtime must invalidate via inode check')

    // LRU capacity = 2
    read(f2)
    read(f1) // touch f1 so f2 is oldest
    read(f3) // evicts f2
    assert.equal(cache.size, 2)
    assert.equal(read(f1), `${f1}:2`, 'touched f1 stays cached')

    // Deleted file returns undefined and purges cache entry
    rmSync(f1)
    assert.equal(read(f1), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('protocol boundText & classifyFailure safety invariants', () => {
  const emoji = '🚀'.repeat(100) // 400 UTF-8 bytes
  const b = boundText(emoji, 120, { mode: 'head-tail', includeDigest: true })
  assert.equal(b.truncated, true)
  assert.ok(b.digest && b.digest.length === 16)
  // No broken UTF-16 surrogate pairs in truncated output
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(b.text), false)

  assert.equal(classifyFailure('HTTP 401 Unauthorized: invalid api key'), 'auth')
  assert.equal(classifyFailure('402 Payment Required: insufficient_quota'), 'billing')
  assert.equal(classifyFailure('Weekly limit reached, resets at 00:00 UTC'), 'quota')
  assert.equal(classifyFailure('429 Too Many Requests: rate limit exceeded'), 'rate_limited')
  assert.equal(classifyFailure('prompt is too long: maximum context length'), 'input_too_large')
  assert.equal(classifyFailure('model_not_found: gpt-99'), 'model_unavailable')
  assert.equal(classifyFailure('529 overloaded'), 'overloaded')
  assert.equal(classifyFailure('NOT_FOUND (code 404): Requested entity was not found'), 'provider')
  assert.equal(classifyFailure('process exited (137) broken pipe'), 'runtime_exited')
  assert.equal(classifyFailure('ACP stdout closed'), 'runtime_exited')
  assert.equal(classifyFailure('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory'), 'runtime_exited')
})
