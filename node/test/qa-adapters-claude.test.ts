/**
 * Deep adversarial QA regression suite for Claude Code adapter
 * (`claude.ts`, `claude-sdk.ts`, `claude-stream.ts`, `claude-commands.ts`, `claude-questions.ts`).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Query as ClaudeSdkQuery, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  SessionEventDraftSchema,
  type SessionEventDraft,
} from '@anywhereai/protocol'
import { createAgentEventProjector } from '@anywhereai/protocol/web'
import { ClaudeStreamProjection } from '../src/adapters/claude-stream.ts'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import {
  forkClaudeSessionTranscript,
  NEVER_AUTO_APPROVE_TOOLS,
  rewriteClaudeTranscriptForFork,
} from '../src/adapters/claude-sdk.ts'
import { discoverClaudeFilesystemCommands } from '../src/adapters/claude-commands.ts'

function makeTmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `aa-qa-${prefix}`))
}

async function waitFor(pred: () => boolean, ms = 4_000, label = 'timeout'): Promise<void> {
  const deadline = Date.now() + ms
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

const streamEv = (event: Record<string, unknown>) => ({ type: 'stream_event', event })
const assistantEv = (id: string, content: unknown[]) => ({ type: 'assistant', message: { id, content } })

function makeFakeSdkQuery(opts: {
  exposeAskSideQuestion?: boolean
  askSideResponse?: { response?: unknown; synthetic?: unknown } | null
  onSetPermissionMode?: (mode: string) => void
  onSetModel?: (model?: string) => void
  onApplyFlagSettings?: (settings: Record<string, unknown>) => void
  onStopTask?: (taskId: string) => void
} = {}) {
  let capturedCanUseTool: ((toolName: string, input: Record<string, unknown>, ctx: any) => Promise<any>) | undefined
  let capturedOptions: Record<string, unknown> | undefined
  const receivedPrompts: unknown[] = []
  let pushEvent!: (msg: Record<string, unknown>) => void
  let endStream!: () => void

  const queryImpl = (({ prompt, options }: any): ClaudeSdkQuery => {
    capturedOptions = options
    capturedCanUseTool = options.canUseTool
    void (async () => {
      for await (const m of prompt) receivedPrompts.push(m)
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

    const gen: Record<string, unknown> = {
      async next(): Promise<IteratorResult<SDKMessage>> {
        if (queue.length > 0) return { value: queue.shift() as unknown as SDKMessage, done: false }
        if (closed) return { value: undefined as unknown as SDKMessage, done: true }
        return new Promise((resolve) => { waiter = resolve })
      },
      async return() { endStream(); return { value: undefined, done: true } },
      async throw(e: unknown) { endStream(); throw e },
      [Symbol.asyncIterator]() { return this },
      interrupt: async () => undefined,
      setModel: async (m?: string) => { opts.onSetModel?.(m) },
      setPermissionMode: async (m: string) => { opts.onSetPermissionMode?.(m) },
      applyFlagSettings: async (s: Record<string, unknown>) => { opts.onApplyFlagSettings?.(s) },
      stopTask: async (id: string) => { opts.onStopTask?.(id) },
      supportedModels: async () => [
        { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', supportedEffortLevels: ['low', 'medium', 'high'] },
      ],
      initializationResult: async () => ({ commands: [] }),
      supportedCommands: async () => [],
      close: () => endStream(),
    }
    if (opts.exposeAskSideQuestion) {
      gen.askSideQuestion = async () => opts.askSideResponse ?? { response: 'sdk-side-answer', synthetic: false }
    }
    return gen as unknown as ClaudeSdkQuery
  }) as any

  return {
    queryImpl,
    getCanUseTool: () => capturedCanUseTool,
    getOptions: () => capturedOptions,
    receivedPrompts,
    pushEvent: (m: Record<string, unknown>) => pushEvent(m),
    endStream: () => endStream(),
  }
}

test('ClaudeStreamProjection: streamed input_json_delta is finalized on content_block_stop and never wiped to {} by empty assistant snapshot', () => {
  const p = new ClaudeStreamProjection()
  const projector = createAgentEventProjector()
  const emit = (drafts: Array<Record<string, unknown>>, path: string[] = []) =>
    drafts.flatMap((d) =>
      projector.push({
        ...d,
        sessionId: 'ses_stream',
        agentPath: path,
        receivedAt: Date.now(),
      } as unknown as SessionEventDraft),
    )

  // Case 1: incremental input_json_delta -> content_block_stop -> assistant with empty {}
  p.project(streamEv({ type: 'message_start', message: { id: 'm1' } }), [])
  const s1 = p.project(streamEv({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: 'tu_1', name: 'mcp__github__list_issues', input: {} },
  }), [])
  assert.equal(s1[0]?.kind, 'tool_call_started')
  assert.equal(s1[0]?.server, 'github')
  assert.equal(s1[0]?.toolName, 'list_issues')
  assert.equal(s1[0]?.input, undefined, 'empty {} start input must not be emitted')

  const d1 = p.project(streamEv({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"owner":"acme",' } }), [])
  const d2 = p.project(streamEv({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"repo":"platform"}' } }), [])
  const stop1 = p.project(streamEv({ type: 'content_block_stop', index: 0 }), [])
  assert.equal(stop1.length, 1, 'content_block_stop must emit finalized tool_call_input')
  assert.equal(stop1[0]?.kind, 'tool_call_input')
  assert.deepEqual(JSON.parse(String(stop1[0]?.input)), { owner: 'acme', repo: 'platform' })

  // Empty assistant snapshot arriving afterwards MUST NOT overwrite streamed input with '{}'
  const emptySnap = p.project(assistantEv('m1', [{ type: 'tool_use', id: 'tu_1', name: 'mcp__github__list_issues', input: {} }]), [])
  assert.equal(emptySnap.some((e) => e.kind === 'tool_call_input' && e.input === '{}'), false, 'empty assistant snapshot must not wipe streamed input to {}')

  const projected = [
    ...emit(s1),
    ...emit(d1),
    ...emit(d2),
    ...emit(stop1),
    ...emit(emptySnap),
  ]
  const lastUpdate = [...projected].reverse().find((e) => e.t === 'tool.update' && e.callId === 'tu_1') as any
  assert.ok(lastUpdate)
  assert.equal(lastUpdate.inputPartial, false)
  assert.deepEqual(lastUpdate.input, { owner: 'acme', repo: 'platform' })

  // Case 2: streamed input_json_delta WITHOUT content_block_stop, followed by assistant with empty {}
  p.project(streamEv({ type: 'message_start', message: { id: 'm2' } }), [])
  p.project(streamEv({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_2', name: 'Bash', input: {} } }), [])
  p.project(streamEv({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"pwd"}' } }), [])
  const snap2 = p.project(assistantEv('m2', [{ type: 'tool_use', id: 'tu_2', name: 'Bash', input: {} }]), [])
  assert.equal(snap2.length, 1)
  assert.equal(snap2[0]?.kind, 'tool_call_input')
  assert.deepEqual(JSON.parse(String(snap2[0]?.input)), { command: 'pwd' })

  // Case 3: malformed partial JSON chunks must be preserved as readable raw text, never lost into '{}'
  p.project(streamEv({ type: 'message_start', message: { id: 'm3' } }), ['sub_1'])
  p.project(streamEv({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_3', name: 'Bash', input: {} } }), ['sub_1'])
  p.project(streamEv({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi' } }), ['sub_1'])
  const stop3 = p.project(streamEv({ type: 'content_block_stop', index: 0 }), ['sub_1'])
  assert.equal(stop3.length, 1)
  assert.equal(stop3[0]?.kind, 'tool_call_input')
  assert.equal(stop3[0]?.input, '{"command":"echo hi')
  const emptySnap3 = p.project(assistantEv('m3', [{ type: 'tool_use', id: 'tu_3', name: 'Bash', input: {} }]), ['sub_1'])
  assert.equal(emptySnap3.some((e) => e.kind === 'tool_call_input' && e.input === '{}'), false)

  // Case 4: already-stringified JSON in body.input must NOT be double-encoded
  const strStart = p.project(assistantEv('m4', [{ type: 'tool_use', id: 'tu_4', name: 'Read', input: '{"file_path":"/src/app.ts"}' }]), [])
  const started4 = strStart.find((e) => e.kind === 'tool_call_started')
  assert.ok(started4, 'stringified input should still emit tool_call_started')
  assert.deepEqual(JSON.parse(String(started4.input)), { file_path: '/src/app.ts' }, 'must not double-encode JSON string input')
  const input4 = strStart.find((e) => e.kind === 'tool_call_input')
  assert.ok(input4)
  assert.deepEqual(JSON.parse(String(input4.input)), { file_path: '/src/app.ts' })
})

test('ClaudeSdkSession: pre-aborted canUseTool signal resolves immediately without hanging or leaking ghost app_request; ExitPlanMode gated; invalid question answer preserves pending', async () => {
  const sdk = makeFakeSdkQuery()
  const adapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: sdk.queryImpl })
  const dir = makeTmp('claude-sdk-canuse-')
  try {
    const s = await adapter.open({ sessionId: 'ses_sdk_qa1', cwd: dir, mode: 'full' })
    const events: SessionEventDraft[] = []
    s.onEvent((e) => events.push(e))

    const canUseTool = sdk.getCanUseTool()!
    assert.ok(canUseTool)

    // 1. Pre-aborted AbortSignal MUST settle immediately with deny and emit ZERO app_request
    const preAborted = new AbortController()
    preAborted.abort(new Error('already cancelled'))
    const preResult = await Promise.race([
      canUseTool('AskUserQuestion', { questions: [{ question: 'Pick?', options: [{ label: 'A' }] }] }, { signal: preAborted.signal, toolUseID: 'tu_aborted' }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('handleCanUseTool HUNG on pre-aborted signal')), 500)),
    ])
    assert.equal(preResult.behavior, 'deny')
    assert.equal(s.pendingRequests(), 0)
    assert.equal(events.filter((e) => e.kind === 'app_request').length, 0, 'pre-aborted signal must not leak ghost app_request')

    // 2. NEVER_AUTO_APPROVE_TOOLS includes both AskUserQuestion and ExitPlanMode; ExitPlanMode MUST prompt even in full mode
    assert.equal(NEVER_AUTO_APPROVE_TOOLS.has('ExitPlanMode'), true)
    assert.equal(NEVER_AUTO_APPROVE_TOOLS.has('AskUserQuestion'), true)
    const exitPlanPromise = canUseTool('ExitPlanMode', { plan: 'Step 1' }, { signal: new AbortController().signal, toolUseID: 'tu_exit_plan' })
    await waitFor(() => events.some((e) => e.kind === 'app_request' && (e as any).callId === 'tu_exit_plan'), 1_000, 'ExitPlanMode request')
    const exitReq = events.find((e) => e.kind === 'app_request' && (e as any).callId === 'tu_exit_plan') as Extract<SessionEventDraft, { kind: 'app_request' }>
    assert.equal(exitReq.requestKind, 'approval')
    assert.equal(await s.answer(exitReq.requestId, { decision: 'allow_once' }), true)
    assert.equal((await exitPlanPromise).behavior, 'allow')

    // 3. Invalid AskUserQuestion answer MUST reject E_CLAUDE_INVALID_ANSWER and keep pendingRequests() === 1 for retry
    const qPromise = canUseTool('AskUserQuestion', {
      questions: [{ question: 'Env?', options: [{ label: 'Dev' }, { label: 'Prod' }] }],
    }, { signal: new AbortController().signal, toolUseID: 'tu_q_retry' })
    await waitFor(() => events.some((e) => e.kind === 'app_request' && (e as any).callId === 'tu_q_retry'), 1_000, 'AskUserQuestion request')
    const qReq = events.find((e) => e.kind === 'app_request' && (e as any).callId === 'tu_q_retry') as Extract<SessionEventDraft, { kind: 'app_request' }>

    await assert.rejects(s.answer(qReq.requestId, { answers: { wrong_key: 'x' } }), /E_CLAUDE_INVALID_ANSWER/)
    assert.equal(s.pendingRequests(), 1, 'invalid question answer must NOT destroy pending question')

    assert.equal(await s.answer(qReq.requestId, { answers: { q0: 'o1' } }), true)
    const qRes = await qPromise
    assert.equal(qRes.behavior, 'allow')
    assert.deepEqual(qRes.updatedInput.answers, { 'Env?': 'Prod' })
    assert.equal(s.pendingRequests(), 0)
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Claude SDK & stream-json: busy /compact is rejected instead of steering into running turn; stopTask clears fgTasks; dead prompt throws', async () => {
  const dir = makeTmp('claude-compact-busy-')
  const stoppedTasks: string[] = []
  const sdk = makeFakeSdkQuery({ onStopTask: (id) => stoppedTasks.push(id) })
  const sdkAdapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: sdk.queryImpl })

  // Fake stream-json CLI that stays running on SLOW and rejects bypassPermissions if asked
  const fakeScript = join(dir, 'fake-claude-qa.mjs')
  const stdinLog = join(dir, 'stdin.jsonl')
  writeFileSync(
    fakeScript,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  appendFileSync(${JSON.stringify(stdinLog)}, line + '\\n')
  const m = JSON.parse(line)
  if (m.type === 'control_request' && m.request?.subtype === 'set_permission_mode') {
    if (m.request.mode === 'bypassPermissions') {
      out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'bypass refused' } })
    } else {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
    }
    return
  }
  if (m.type === 'control_request' && m.request?.subtype === 'side_question') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { response: 'cold-fallback:' + m.request.question, synthetic: false } } })
    return
  }
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [] } } })
    return
  }
  if (m.type === 'user') {
    const text = (m.message?.content ?? []).map((b) => b.text ?? '').join('')
    // Emit system/init with empty session_id to verify resumed engineRef is not wiped to ""
    out({ type: 'system', subtype: 'init', session_id: '', model: 'fake-sonnet' })
    if (!text.includes('SLOW')) {
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
    }
  }
})
`,
    'utf8',
  )
  chmodSync(fakeScript, 0o755)
  const cliAdapter = createClaudeAdapter({ command: fakeScript }, { transport: 'stream-json', idleReclaimMs: 0 })

  try {
    // 1. SDK busy /compact rejection + fgTask stopTask
    const sdkSes = await sdkAdapter.open({ sessionId: 'ses_sdk_compact', cwd: dir, mode: 'write' })
    const sdkEvents: SessionEventDraft[] = []
    sdkSes.onEvent((e) => sdkEvents.push(e))
    await sdkSes.prompt('11111111-1111-4111-8111-111111111111', 'long running work')
    assert.equal(sdkSes.state(), 'running')

    const busySdk = await sdkSes.executeCommand!({ command: 'compact', args: 'focus' })
    assert.equal(busySdk.ok, false, 'SDK must reject /compact while turn is active')
    assert.match(busySdk.error ?? '', /active turn|busy|compact/i)
    assert.equal(await sdkSes.steer!('22222222-2222-4222-8222-222222222222', '/compact focus'), false, 'steer must reject /compact mid-turn')

    // Foreground task stopped via stopTask must emit task_ended and clear activeTasks()
    sdk.pushEvent({ type: 'system', subtype: 'task_started', task_id: 'fg_1', task_type: 'local_agent', is_backgrounded: false })
    await waitFor(() => sdkSes.activeTasks() === 1, 1_000, 'fg task tracked')
    assert.equal(await sdkSes.stopTask!('fg_1'), true)
    assert.equal(sdkSes.activeTasks(), 0, 'stopTask must clear foreground task too')
    assert.ok(sdkEvents.some((e) => e.kind === 'task_ended' && (e as any).taskId === 'fg_1' && (e as any).status === 'stopped'))

    // 2. Stream-json busy /compact rejection, engineRef preservation, mode rollback of lastNonPlanModeId, idleReclaimMs=0, dead prompt
    const cliSes = await cliAdapter.open({ sessionId: 'ses_cli_qa', cwd: dir, mode: 'write', engineRef: 'resumed-ref-1' })
    const cliEvents: SessionEventDraft[] = []
    cliSes.onEvent((e) => cliEvents.push(e))

    // Start slow turn (also triggers system/init with empty session_id)
    await cliSes.prompt('33333333-3333-4333-8333-333333333333', 'SLOW task')
    await waitFor(() => cliEvents.some((e) => e.kind === 'model'), 2_000, 'init processed')
    assert.equal(cliSes.engineRef(), 'resumed-ref-1', 'empty session_id in system/init must not clobber resumed engineRef')

    const busyCli = await cliSes.executeCommand!({ command: 'compact' })
    assert.equal(busyCli.ok, false, 'CLI stream-json must reject /compact while turn is active')
    assert.match(busyCli.error ?? '', /active turn|busy|compact/i)
    assert.equal(await cliSes.steer!('44444444-4444-4444-8444-444444444444', '/compact'), false)

    // Attempt switch to bypassPermissions (fake CLI refuses it) -> must roll back modeId AND lastNonPlanModeId to acceptEdits
    await cliAdapter.configure!({ sessionId: 'ses_cli_qa', modeId: 'bypassPermissions' })
    await waitFor(() => cliEvents.some((e) => e.kind === 'notice' && (e as any).code === 'E_CLAUDE_MODE_REJECTED'), 2_000, 'mode rejected')
    // Now enter plan mode and exit plan mode -> must restore acceptEdits, NOT the refused bypassPermissions!
    await cliAdapter.configure!({ sessionId: 'ses_cli_qa', planMode: true })
    const restored = (await cliAdapter.configure!({ sessionId: 'ses_cli_qa', planMode: false })) as { modeId?: string }
    assert.equal(restored.modeId, 'acceptEdits', 'exiting plan mode must restore lastNonPlanModeId (acceptEdits), not the refused bypassPermissions')

    // Close session and verify prompt() throws instead of silently hanging in running=true
    await cliSes.close()
    await assert.rejects(cliSes.prompt('55555555-5555-4555-8555-555555555555', 'after close'), /closed/i)
    assert.equal(cliSes.state(), 'closed')
  } finally {
    await sdkAdapter.dispose()
    await cliAdapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ClaudeAdapter.askSide: falls back to cold CLI side_question when live SDK runtime does not expose askSideQuestion', async () => {
  const dir = makeTmp('claude-side-fallback-')
  const fakeCli = join(dir, 'fake-claude-cold.mjs')
  writeFileSync(
    fakeCli,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [] } } })
  } else if (m.type === 'control_request' && m.request?.subtype === 'side_question') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { response: 'cold-cli-reply:' + m.request.question, synthetic: false } } })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeCli, 0o755)

  const sdk = makeFakeSdkQuery({ exposeAskSideQuestion: false })
  const adapter = createClaudeAdapter({ command: fakeCli }, { transport: 'sdk', queryImpl: sdk.queryImpl })
  try {
    const s = await adapter.open({ sessionId: 'ses_side_fb', cwd: dir, engineRef: 'eng-side-1' })
    assert.equal(s.state(), 'idle')
    const res = await adapter.askSide!({
      mode: 'snapshot',
      sessionId: 'ses_side_fb',
      engineRef: 'eng-side-1',
      cwd: dir,
      question: 'status?',
      timeoutMs: 5_000,
      maxReplyChars: 500,
    })
    assert.equal(res.text, 'cold-cli-reply:status?')
    assert.equal(res.includesInflight, false)
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rewriteClaudeTranscriptForFork & forkClaudeSessionTranscript: handles upToAt+onlyCompletedTurns with incomplete file and trims dangling tool_use', async () => {
  const srcId = '66666666-6666-4666-8666-666666666666'

  // 1. Transcript with only an incomplete turn + upToAt + onlyCompletedTurns must NOT throw fork_transcript_empty
  const partialBody = [
    JSON.stringify({ type: 'file-history-snapshot', messageId: 'snap1', timestamp: '2026-12-01T10:00:00.000Z' }),
    JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-01T10:00:01.000Z', sessionId: srcId, message: { role: 'user', content: 'working...' } }),
  ].join('\n') + '\n'
  const r1 = rewriteClaudeTranscriptForFork(partialBody, srcId, {
    upToAt: Date.parse('2026-12-01T10:00:05.000Z'),
    onlyCompletedTurns: true,
  })
  assert.equal(r1.hasCompletedTurn, false)
  assert.equal(r1.rewritten, '')

  // 1b. Transcript with zero user turns (e.g., only a snapshot) + upToAt + onlyCompletedTurns must also return hasCompletedTurn:false instead of throwing
  const snapOnlyBody = JSON.stringify({ type: 'file-history-snapshot', messageId: 'snap0', timestamp: '2026-12-01T10:00:00.000Z' }) + '\n'
  const r1b = rewriteClaudeTranscriptForFork(snapOnlyBody, srcId, {
    upToAt: Date.parse('2026-12-01T10:00:05.000Z'),
    onlyCompletedTurns: true,
  })
  assert.equal(r1b.hasCompletedTurn, false)
  assert.equal(r1b.rewritten, '')

  // 2. Completed assistant followed by <task-notification> and an in-flight assistant tool_use (no tool_result yet):
  //    onlyCompletedTurns fork MUST trim back to the last completed assistant so the forked transcript has NO dangling tool_use!
  const midWakeupBody = [
    JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-01T10:00:00.000Z', sessionId: srcId, message: { role: 'user', content: 'start job' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-01T10:00:02.000Z', sessionId: srcId, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'started' }] } }),
    JSON.stringify({ type: 'user', uuid: 'u_notif', parentUuid: 'a1', timestamp: '2026-12-01T10:00:10.000Z', sessionId: srcId, message: { role: 'user', content: '<task-notification>done</task-notification>' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a_inflight', parentUuid: 'u_notif', timestamp: '2026-12-01T10:00:11.000Z', sessionId: srcId, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_orphan', name: 'Bash', input: { command: 'ls' } }] } }),
  ].join('\n') + '\n'

  const r2 = rewriteClaudeTranscriptForFork(midWakeupBody, srcId, { onlyCompletedTurns: true })
  assert.equal(r2.hasCompletedTurn, true)
  const rows = r2.rewritten.trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>)
  assert.equal(rows.length, 2, 'dangling in-flight tool_use after task-notification must be trimmed')
  assert.equal(rows[1]?.message?.stop_reason, 'end_turn')
  assert.equal(rows.some((r) => JSON.stringify(r).includes('tu_orphan')), false)

  // 3. forkClaudeSessionTranscript when disk only has snapshot-only file while running -> waits idle, then forks once completed!
  const dir = makeTmp('claude-fork-race-')
  const projDir = join(dir, 'projects', '-proj')
  mkdirSync(projDir, { recursive: true })
  const srcPath = join(projDir, `${srcId}.jsonl`)
  writeFileSync(srcPath, snapOnlyBody)
  try {
    const res = await forkClaudeSessionTranscript({
      spec: { command: 'claude' },
      claudeRoot: dir,
      isDead: () => false,
      isRunning: () => true,
      currentEngineRef: () => srcId,
      whenEngineRef: async () => srcId,
      waitIdle: async () => {
        // Turn completes and writes real completed lines
        writeFileSync(srcPath, midWakeupBody.split('\n').slice(0, 2).join('\n') + '\n')
      },
      boundary: 'last_turn_end',
      opts: { upToAt: Date.parse('2026-12-01T10:00:05.000Z') },
    })
    assert.match(res.forkRef, /^[0-9a-f-]{36}$/)
    const forkedLines = readFileSync(join(projDir, `${res.forkRef}.jsonl`), 'utf8').trim().split('\n')
    assert.equal(forkedLines.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discoverClaudeFilesystemCommands: follows symlinked skills/commands safely and guards against symlink loops', async () => {
  const dir = makeTmp('claude-cmds-symlink-')
  const cfgDir = join(dir, 'claude-cfg')
  const externalSkill = join(dir, 'external-skill')
  const externalCmd = join(dir, 'external-cmd.md')
  mkdirSync(join(cfgDir, 'skills'), { recursive: true })
  mkdirSync(join(cfgDir, 'commands', 'sub'), { recursive: true })
  mkdirSync(externalSkill, { recursive: true })
  writeFileSync(join(externalSkill, 'SKILL.md'), '---\ndescription: Linked skill works\n---\nBody\n')
  writeFileSync(externalCmd, '---\ndescription: Linked command works\n---\nBody\n')
  symlinkSync(externalSkill, join(cfgDir, 'skills', 'linked-skill'))
  symlinkSync(externalCmd, join(cfgDir, 'commands', 'linked-cmd.md'))
  // Intentional directory symlink loop to verify cycle guard
  symlinkSync(join(cfgDir, 'commands'), join(cfgDir, 'commands', 'sub', 'loop'))

  try {
    const cmds = await discoverClaudeFilesystemCommands({ claudeConfigDir: cfgDir })
    assert.ok(cmds.some((c) => c.name === 'linked-skill' && c.source === 'skill'), 'symlinked skill must be discovered')
    assert.ok(cmds.some((c) => c.name === 'linked-cmd' && c.source === 'custom'), 'symlinked command must be discovered')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
