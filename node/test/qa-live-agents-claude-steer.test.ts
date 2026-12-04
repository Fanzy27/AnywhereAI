/**
 * Deterministic offline regression tests for real Claude Code mid-turn `steer()` lifecycle bugs
 * discovered during live Claude Code 2.1.x + DeepSeek E2E testing:
 *  - When `steer()` pushes a `priority: 'now'` user message during an active turn, real Claude Code
 *    terminates the preempted turn with an intermediate `result` (`stop_reason: null` during text
 *    streaming or `stop_reason: 'tool_use'` after tool completion) and immediately begins the
 *    steered continuation turn (`system.init` -> `system.status: requesting` -> `assistant` ->
 *    final `result` with `stop_reason: 'end_turn'`).
 *  - Both `ClaudeSdkSession` and stream-json `ClaudeSession` must stay `running` across the
 *    preempted `result`, coalesce multiple steers cleanly, honor explicit `cancel()`, and re-arm
 *    `running` + `turn_started` if a late-steered turn starts after a raced `end_turn` result.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Query as ClaudeSdkQuery, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { createClaudeAdapter } from '../src/adapters/claude.ts'

async function waitFor(pred: () => boolean, timeoutMs = 4_000, label = 'condition'): Promise<void> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function makeFakeSdkQuery() {
  const inboxPushes: Record<string, unknown>[] = []
  let pushEvent!: (msg: Record<string, unknown>) => void
  let endStream!: () => void
  let interrupted = 0

  const queryImpl = (({ prompt }: { prompt: AsyncIterable<Record<string, unknown>> }): ClaudeSdkQuery => {
    void (async () => {
      for await (const m of prompt) inboxPushes.push(m)
    })()
    const queue: Record<string, unknown>[] = []
    let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
    let closed = false
    pushEvent = (msg) => {
      if (closed) return
      if (waiter) {
        const w = waiter
        waiter = undefined
        w({ value: msg as unknown as SDKMessage, done: false })
      } else {
        queue.push(msg)
      }
    }
    endStream = () => {
      closed = true
      if (waiter) {
        const w = waiter
        waiter = undefined
        w({ value: undefined as unknown as SDKMessage, done: true })
      }
    }
    return {
      async next() {
        if (queue.length > 0) return { value: queue.shift() as unknown as SDKMessage, done: false }
        if (closed) return { value: undefined as unknown as SDKMessage, done: true }
        return new Promise((resolve) => { waiter = resolve })
      },
      async return() { endStream(); return { value: undefined, done: true } },
      async throw(e: unknown) { endStream(); throw e },
      [Symbol.asyncIterator]() { return this },
      interrupt: async () => { interrupted++ },
      setModel: async () => undefined,
      setPermissionMode: async () => undefined,
      applyFlagSettings: async () => undefined,
      initializationResult: async () => ({ commands: [] }),
      supportedCommands: async () => [],
      supportedModels: async () => [],
      close: () => endStream(),
    } as unknown as ClaudeSdkQuery
  }) as NonNullable<Parameters<typeof createClaudeAdapter>[1]>['queryImpl']

  return {
    queryImpl,
    inboxPushes,
    push: (msg: Record<string, unknown>) => pushEvent(msg),
    end: () => endStream(),
    get interrupted() { return interrupted },
  }
}

test('ClaudeSdkSession: mid-turn steer stays running across preempted result (stop_reason: null and tool_use) and coalesces double steer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-qa-live-steer-sdk-'))
  const fake = makeFakeSdkQuery()
  const adapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fake.queryImpl, claudeRoot: root })
  try {
    const s = await adapter.open({ sessionId: 'sdk-steer-1', cwd: root, mode: 'full' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    // --- Case 1: text-streaming steer (RESULT #1 stop_reason: null -> RESULT #2 stop_reason: end_turn) ---
    await s.prompt('11111111-1111-4111-8111-111111111111', 'Count from 1 to 80')
    assert.equal(s.state(), 'running')

    fake.push({ type: 'system', subtype: 'init', session_id: 'cc-live-1', model: 'deepseek-chat' })
    fake.push({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } })
    fake.push({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    fake.push({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '1\n2\n3' } } })
    await waitFor(() => evs.some((e) => e.kind === 'text_delta' && e.text === '1\n2\n3'), 2000, 'initial delta')

    // Double steer while Turn 1 is active: Claude coalesces both into ONE continuation turn.
    assert.equal(await s.steer!('22222222-2222-4222-8222-222222222222', 'STOP and say STEER_A'), true)
    assert.equal(await s.steer!('33333333-3333-4333-8333-333333333333', 'and also STEER_B'), true)

    // Preempted RESULT #1 from Claude Code 2.1.x
    fake.push({ type: 'result', subtype: 'success', is_error: false, stop_reason: null, result: '1\n2\n3', usage: { input_tokens: 10, output_tokens: 3 } })
    await waitFor(() => evs.some((e) => e.kind === 'usage'), 2000, 'preempted usage')

    // Session MUST still be running (no premature turn_ended!), canSteer() true, busy /compact still blocked
    assert.equal(s.state(), 'running', 'session must NOT flip to idle on preempted steer result')
    assert.equal(s.canSteer(), true)
    assert.equal(evs.filter((e) => e.kind === 'turn_ended').length, 0, 'preempted result must not emit turn_ended')
    const compactWhileSteered = await s.executeCommand!({ command: 'compact' })
    assert.equal(compactWhileSteered.ok, false, '/compact must remain blocked while steered turn is active')

    // Steered continuation turn runs and finishes with stop_reason: 'end_turn'
    fake.push({ type: 'system', subtype: 'init', session_id: 'cc-live-1', model: 'deepseek-chat' })
    fake.push({ type: 'system', subtype: 'status', status: 'requesting' })
    fake.push({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm2' } } })
    fake.push({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    fake.push({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'STEER_A STEER_B' } } })
    fake.push({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'STEER_A STEER_B' })

    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 1, 2000, 'final turn_ended')
    assert.equal(s.state(), 'idle', 'session must settle to idle after coalesced steered result')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'STEER_A STEER_B'))

    // --- Case 2: mid-tool steer (RESULT #1 stop_reason: 'tool_use' -> RESULT #2 stop_reason: 'end_turn') ---
    await s.prompt('44444444-4444-4444-8444-444444444444', 'Run sleep 5')
    assert.equal(s.state(), 'running')
    assert.equal(await s.steer!('55555555-5555-4555-8555-555555555555', 'Switch to STEER_TOOL_OK'), true)

    fake.push({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'tool_use', result: '' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(s.state(), 'running', 'session must stay running after stop_reason=tool_use preempted result')
    assert.equal(evs.filter((e) => e.kind === 'turn_ended').length, 1)

    fake.push({ type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: 'STEER_TOOL_OK' }] } })
    fake.push({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'STEER_TOOL_OK' })
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 2, 2000, 'second turn_ended')
    assert.equal(s.state(), 'idle')

    // --- Case 3: early steer during requesting -> Claude emits is_error:true + terminal_reason:aborted_streaming ---
    await s.prompt('61111111-1111-4111-8111-111111111111', 'Run sleep 10')
    assert.equal(await s.steer!('62222222-2222-4222-8222-222222222222', 'STOP and say EARLY_STEER_OK'), true)
    fake.push({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      stop_reason: null,
      terminal_reason: 'aborted_streaming',
      errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'],
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(s.state(), 'running', 'session must stay running on terminal_reason=aborted_streaming preempted steer')
    assert.equal(evs.filter((e) => e.kind === 'turn_ended').length, 2)
    fake.push({ type: 'assistant', message: { id: 'm3b', content: [{ type: 'text', text: 'EARLY_STEER_OK' }] } })
    fake.push({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', terminal_reason: 'completed', result: 'EARLY_STEER_OK' })
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 3, 2000, 'early steer turn_ended')
    assert.equal(s.state(), 'idle')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'EARLY_STEER_OK'))

    // --- Case 4: explicit cancel() after steer() with terminal_reason:aborted_streaming must emit aborted (not failed) ---
    await s.prompt('66666666-6666-4666-8666-666666666666', 'Long task')
    assert.equal(await s.steer!('77777777-7777-4777-8777-777777777777', 'Steer before cancel'), true)
    await s.cancel()
    fake.push({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      stop_reason: null,
      terminal_reason: 'aborted_streaming',
      errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'],
    })
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 4, 2000, 'cancel turn_ended')
    assert.equal(s.state(), 'idle')
    const cancelEnd = evs.filter((e) => e.kind === 'turn_ended')[3] as Extract<SessionEventDraft, { kind: 'turn_ended' }>
    assert.equal(cancelEnd.outcome.kind, 'aborted')

    // --- Case 5: raced end_turn before steer was read -> subagent frames must NOT falsely re-arm root; root frame re-arms cleanly ---
    const turnStartsBeforeRace = evs.filter((e) => e.kind === 'turn_started').length
    await s.prompt('88888888-8888-4888-8888-888888888888', 'Fast turn')
    assert.equal(await s.steer!('99999999-9999-4999-8999-999999999999', 'Late steer'), true)
    // Turn 1 finished end_turn right before Claude read the steer
    fake.push({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'fast done' })
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 5, 2000, 'raced turn 1 end')
    assert.equal(s.state(), 'idle')

    // Background subagent emits frames while awaitingLateSteerTurn=true: MUST NOT flip root to running!
    fake.push({ type: 'system', subtype: 'status', status: 'requesting', parent_tool_use_id: 'sub-bg-1' })
    fake.push({ type: 'assistant', parent_tool_use_id: 'sub-bg-1', message: { id: 'm-sub', content: [{ type: 'text', text: 'bg child chatter' }] } })
    await waitFor(() => evs.some((e) => e.kind === 'text_delta' && e.text === 'bg child chatter'), 2000, 'bg subagent delta')
    assert.equal(s.state(), 'idle', 'subagent frames must NOT falsely re-arm root running state')
    assert.equal(evs.filter((e) => e.kind === 'turn_started').length, turnStartsBeforeRace + 1, 'subagent frames must NOT emit root turn_started')

    // 10ms later root Claude starts executing the late steered turn
    fake.push({ type: 'system', subtype: 'status', status: 'requesting' })
    await waitFor(() => s.state() === 'running', 2000, 're-armed running on late steer')
    assert.equal(evs.filter((e) => e.kind === 'turn_started').length, turnStartsBeforeRace + 2, 'must emit turn_started for re-armed late steered turn')
    fake.push({ type: 'assistant', message: { id: 'm4', content: [{ type: 'text', text: 'LATE_STEER_DONE' }] } })
    fake.push({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'LATE_STEER_DONE' })
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 6, 2000, 'late steer turn_ended')
    assert.equal(s.state(), 'idle')

    // --- Case 6: legacy single-result mock (no stop_reason field) settles immediately ---
    await s.prompt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Mock turn')
    assert.equal(await s.steer!('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Mock steer'), true)
    fake.push({ type: 'result', subtype: 'success', is_error: false, result: 'merged ok' })
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 7, 2000, 'mock single result')
    assert.equal(s.state(), 'idle')

    // --- Case 7: non-success result subtype (error_max_turns with is_error:false & stop_reason:null) must fail immediately and NOT hang or arm awaitingLateSteerTurn ---
    const turnStartsBeforeMax = evs.filter((e) => e.kind === 'turn_started').length
    await s.prompt('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Max turns task')
    assert.equal(await s.steer!('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'Steer before max turns'), true)
    fake.push({ type: 'result', subtype: 'error_max_turns', is_error: false, stop_reason: null, result: 'Reached max turns' })
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 8, 2000, 'error_max_turns turn_ended')
    assert.equal(s.state(), 'idle', 'non-success result subtype must settle to idle')
    const maxTurnsEnd = evs.filter((e) => e.kind === 'turn_ended')[7] as Extract<SessionEventDraft, { kind: 'turn_ended' }>
    assert.equal(maxTurnsEnd.outcome.kind, 'failed')
    // A subsequent status frame must NOT falsely re-arm running because awaitingLateSteerTurn must stay false
    fake.push({ type: 'system', subtype: 'status', status: 'requesting' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(s.state(), 'idle', 'non-success result must not arm awaitingLateSteerTurn')
    assert.equal(evs.filter((e) => e.kind === 'turn_started').length, turnStartsBeforeMax + 1)
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('ClaudeSession (stream-json): sends priority:now on steer, stays running across preempted result, and ignores subagent frames for late-steer re-arm', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-qa-live-steer-cli-'))
  const script = join(root, 'fake-claude-steer.mjs')
  const stdinLog = join(root, 'stdin.jsonl')
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let mode = 'idle'
rl.on('line', (l) => {
  appendFileSync(${JSON.stringify(stdinLog)}, l + '\\n')
  const m = JSON.parse(l)
  if (m.type !== 'user') return
  const txt = JSON.stringify(m)
  if (txt.includes('start slow')) {
    mode = 'preempt'
    send({ type: 'system', subtype: 'init', session_id: 'cli-steer-1', model: 'deepseek-chat' })
    send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'c1' } } })
    send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } } })
    return
  }
  if (mode === 'preempt' && txt.includes('CLI_STEER_DONE')) {
    mode = 'idle'
    send({ type: 'result', subtype: 'success', is_error: false, stop_reason: null, result: 'partial' })
    setTimeout(() => {
      send({ type: 'system', subtype: 'init', session_id: 'cli-steer-1', model: 'deepseek-chat' })
      send({ type: 'system', subtype: 'status', status: 'requesting' })
      send({ type: 'assistant', message: { id: 'c2', content: [{ type: 'text', text: 'CLI_STEER_DONE' }] } })
      send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'CLI_STEER_DONE' })
    }, 60)
    return
  }
  if (txt.includes('race turn')) {
    mode = 'race'
    return
  }
  if (mode === 'race' && txt.includes('LATE_CLI_STEER')) {
    mode = 'idle'
    send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'race done' })
    setTimeout(() => {
      send({ type: 'system', subtype: 'status', status: 'requesting', parent_tool_use_id: 'cli-sub-1' })
      send({ type: 'assistant', parent_tool_use_id: 'cli-sub-1', message: { id: 'c-sub', content: [{ type: 'text', text: 'cli subagent note' }] } })
    }, 30)
  }
})
`,
  )
  chmodSync(script, 0o755)

  const adapter = createClaudeAdapter({ command: script }, { transport: 'stream-json', claudeRoot: root })
  try {
    const s = await adapter.open({ sessionId: 'cli-steer-1', cwd: root, mode: 'full' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    await s.prompt('11111111-1111-4111-8111-111111111111', 'start slow')
    await waitFor(() => evs.some((e) => e.kind === 'text_delta' && e.text === 'partial'), 3000, 'partial delta')

    assert.equal(await s.steer!('22222222-2222-4222-8222-222222222222', 'now say CLI_STEER_DONE'), true)
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4000, 'cli steered turn_ended')

    const text = evs.filter((e) => e.kind === 'text_delta').map((e) => e.text).join('')
    assert.ok(text.includes('CLI_STEER_DONE'), `expected steered text before turn_ended, got: ${JSON.stringify(text)}`)
    assert.equal(evs.filter((e) => e.kind === 'turn_ended').length, 1, 'must emit only 1 turn_ended after steered continuation finishes')
    assert.equal(s.state(), 'idle')

    const frames = readFileSync(stdinLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const steerFrame = frames.find((f) => f['type'] === 'user' && JSON.stringify(f).includes('CLI_STEER_DONE'))
    assert.equal(steerFrame?.['priority'], 'now', 'ClaudeSession.steer must set priority: now')

    // Verify subagent frames after raced end_turn do NOT falsely re-arm ClaudeSession root state to running
    const startsBeforeRace = evs.filter((e) => e.kind === 'turn_started').length
    await s.prompt('33333333-3333-4333-8333-333333333333', 'race turn')
    assert.equal(await s.steer!('44444444-4444-4444-8444-444444444444', 'LATE_CLI_STEER'), true)
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 2, 3000, 'cli race end')
    await waitFor(() => evs.some((e) => e.kind === 'text_delta' && e.text === 'cli subagent note'), 3000, 'cli subagent delta')
    assert.equal(s.state(), 'idle', 'subagent frames must not re-arm ClaudeSession root running state')
    assert.equal(evs.filter((e) => e.kind === 'turn_started').length, startsBeforeRace + 1)
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
