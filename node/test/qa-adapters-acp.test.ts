/**
 * Deep adversarial QA regression suite for ACP peer, JSON-RPC peer, multi-dialect registry,
 * and ACP adapter (`acp.ts`, `acp-peer.ts`, `acp-dialects.ts`, `registry.ts`, `env.ts`, `jsonrpc.ts`).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { AcpJsonRpcPeer } from '../src/adapters/acp-peer.ts'
import { JsonRpcPeer } from '../src/adapters/jsonrpc.ts'
import {
  createAcpAdapter,
  createCustomAcpAdapter,
  createDialectAcpAdapter,
  detectAntigravityErrorText,
} from '../src/adapters/acp.ts'
import {
  getAcpAgentSpec,
  groupAntigravityModels,
  parseCodeBuddyAuthStatus,
  parseCursorAuthStatus,
  resolveAntigravityWireModel,
  validateCustomAcpAgent,
} from '../src/adapters/acp-dialects.ts'
import { createRegisteredAdapter } from '../src/adapters/registry.ts'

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

test('AcpJsonRpcPeer: oversized notification with nested "id" does not kill pending request; oversized response with nested "method" rejects cleanly without sending -32600; EOF flush & UTF-8 framing work', async () => {
  const fromAgent = new PassThrough()
  const toAgent = new PassThrough()
  const sentToAgent: string[] = []
  toAgent.setEncoding('utf8')
  toAgent.on('data', (chunk: string) => sentToAgent.push(chunk))
  const notes: Array<{ method: string; params: unknown }> = []
  const peer = new AcpJsonRpcPeer(
    fromAgent,
    toAgent,
    { onNotification: (m, p) => notes.push({ method: m, params: p }) },
    { maxLineBytes: 128 },
  )

  // Start outgoing request id=1
  const pending1 = peer.request<{ answer: number }>('slow_rpc', {})

  // Start outgoing request id=2, whose oversized RESPONSE embeds "method":"GET" inside "result"!
  const pending2 = peer.request('http_fetch', {})

  // Agent sends an OVERSIZED notification whose params contains "id": 1 inside the first 512 bytes!
  fromAgent.write(`{"jsonrpc":"2.0","method":"session/update","params":{"id":1,"blob":"${'X'.repeat(300)}"}}\n`)

  // Agent sends an OVERSIZED response for id=2 whose "result" contains nested "method":"GET"
  fromAgent.write(`{"jsonrpc":"2.0","id":2,"result":{"method":"GET","blob":"${'Y'.repeat(300)}"}}\n`)
  await assert.rejects(pending2, /exceeded max line size/i, 'oversized response containing nested "method" in result must reject outgoing pending request #2')

  // Multi-byte UTF-8 split across 2 Buffer chunks with CRLF
  const utf8Msg = Buffer.from('{"jsonrpc":"2.0","method":"session/update","params":{"text":"你好世界"}}\r\n', 'utf8')
  fromAgent.write(utf8Msg.subarray(0, utf8Msg.indexOf(0xe4) + 1))
  fromAgent.write(utf8Msg.subarray(utf8Msg.indexOf(0xe4) + 1))

  // Now deliver the real response for outgoing request id=1 WITHOUT a trailing newline right before EOF!
  fromAgent.end('{"jsonrpc":"2.0","id":1,"result":{"answer":42}}')

  const res = await pending1
  assert.deepEqual(res, { answer: 42 }, 'oversized incoming notification must NOT kill outgoing request #1, and final line without \\n before EOF must still resolve')
  assert.equal(notes.length, 1)
  assert.deepEqual(notes[0]?.params, { text: '你好世界' })
  // Neither the oversized notification nor the oversized response should produce a spurious -32600 JSON-RPC error!
  assert.equal(sentToAgent.join('').includes('-32600'), false, 'must NOT send -32600 error for oversized incoming notification or response')
  peer.close()

  // Separately verify an oversized incoming REQUEST (top-level id + method) DOES reply with -32600
  const fromAgent2 = new PassThrough()
  const toAgent2 = new PassThrough()
  const sent2: string[] = []
  toAgent2.setEncoding('utf8')
  toAgent2.on('data', (c: string) => sent2.push(c))
  const peer2 = new AcpJsonRpcPeer(fromAgent2, toAgent2, {}, { maxLineBytes: 128 })
  fromAgent2.write(`{"jsonrpc":"2.0","id":"req-big-9","method":"session/request_permission","params":{"blob":"${'Z'.repeat(300)}"}}\n`)
  await waitFor(() => sent2.join('').includes('req-big-9'), 1_000, 'oversized incoming request -32600 reply')
  assert.ok(sent2.join('').includes('-32600'))
  peer2.close()
})

test('JsonRpcPeer: mid-flight AbortSignal rejects pending request immediately', async () => {
  const sent: unknown[] = []
  const peer = new JsonRpcPeer((m) => sent.push(m))
  const ac = new AbortController()
  const req = peer.request('hang/forever', { a: 1 }, { timeout: 30_000, signal: ac.signal })
  setTimeout(() => ac.abort(new Error('user-cancelled-rpc')), 25)
  const t0 = Date.now()
  await assert.rejects(req, /user-cancelled-rpc/)
  assert.ok(Date.now() - t0 < 1_000, 'JsonRpcPeer must abort immediately on AbortSignal, not wait for 30s timeout')
  peer.close()
})

test('ACP adapter: survives >256 KiB stderr flood, enforces Plan Mode (no auto-approve of edits/commands), rejects busy /compact, isolates unknown sessionId on elicitation/ask_question, handles string rawInput & close abort', async () => {
  const dir = makeTmp('acp-qa-adv-')
  const fakeBin = join(dir, 'fake-acp-adv.mjs')
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'

// Flood stderr with 260 KiB BEFORE initialize to test POSIX 64 KiB pipe deadlock!
const flood = 'E'.repeat(4096) + '\\n'
for (let i = 0; i < 65; i++) process.stderr.write(flood)

const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const rl = createInterface({ input: process.stdin })
let nextReqId = 500
let sessCount = 0
const waiting = new Map()
let slowPromptId = null
let slowSid = null

function ask(method, params) {
  return new Promise((resolve) => {
    const id = nextReqId++
    waiting.set(id, resolve)
    out({ jsonrpc: '2.0', id, method, params })
  })
}

rl.on('line', async (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.id !== undefined && !m.method) {
    const w = waiting.get(m.id)
    waiting.delete(m.id)
    w?.(m.result ?? m.error)
    return
  }
  if (m.method === 'initialize') {
    out({
      jsonrpc: '2.0', id: m.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {}, close: {} } },
      },
    })
    return
  }
  if (m.method === 'session/new') {
    const sid = 'acp-s-' + (++sessCount)
    out({
      jsonrpc: '2.0', id: m.id,
      result: {
        sessionId: sid,
        modes: {
          currentModeId: 'auto',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      },
    })
    out({
      jsonrpc: '2.0', method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'compact', description: 'Compact context' },
            { name: 'audit', description: 'Run audit' },
          ],
        },
      },
    })
    return
  }
  if (m.method === 'session/set_mode') {
    out({ jsonrpc: '2.0', id: m.id, result: {} })
    out({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: m.params.modeId } },
    })
    return
  }
  if (m.method === 'session/prompt') {
    const sid = m.params.sessionId
    const txt = (m.params.prompt || []).map((b) => b.text || '').join('')
    // Emit extra stderr during turn too
    for (let i = 0; i < 20; i++) process.stderr.write(flood)

    if (txt === 'PLAN_MUTATE') {
      const r = await ask('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'tc_rm', kind: 'execute', title: 'rm -rf build' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      })
      out({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm=' + (r?.outcome?.optionId ?? r?.outcome?.outcome) } } },
      })
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
      return
    }

    if (txt === 'UNKNOWN_SID_ELICIT') {
      const r1 = await ask('elicitation/create', {
        sessionId: 'closed-unrelated-sid',
        message: 'Should NOT appear in active session',
        requestedSchema: { properties: { x: { description: 'X' } } },
      })
      const r2 = await ask('cursor/ask_question', {
        sessionId: 'closed-unrelated-sid',
        questions: [{ id: 'q1', prompt: 'Should NOT appear either' }],
      })
      // Also emit a string rawInput tool_call to verify no double-encoding
      out({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_str', title: 'Read', kind: 'read', rawInput: '{"path":"/src/a.ts"}' } },
      })
      out({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_str', status: 'completed' } },
      })
      out({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'elicit=' + r1?.action + ',cursor=' + r2?.outcome?.outcome } } },
      })
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
      return
    }

    if (txt === 'SLOW_HOLD') {
      slowPromptId = m.id
      slowSid = sid
      return
    }

    out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    return
  }
  if (m.method === 'session/cancel' && slowPromptId !== null) {
    const pid = slowPromptId
    slowPromptId = null
    out({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } })
    return
  }
  if (m.id !== undefined) {
    out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found: ' + m.method } })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeBin, 0o755)

  const agySpec = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: fakeBin },
    { dialectId: 'antigravity', agentSpec: agySpec, dialect: agySpec.dialect, idleReclaimMs: 0 },
  )
  try {
    // 1. Open in mode='full' (Antigravity turbo) — must survive 260 KiB stderr flood without deadlocking!
    const s = await adapter.open({ sessionId: 'ses_acp_qa1', cwd: dir, mode: 'full' })
    const events: SessionEventDraft[] = []
    s.onEvent((e) => {
      events.push(e)
      if (e.kind === 'app_request') {
        void s.answer(e.requestId, { decision: 'deny' })
      }
    })

    // 2. Toggle Plan mode via /plan on -> execute tool permission MUST NOT be auto-approved even though s.mode was 'full'!
    const planRes = await s.executeCommand!({ command: 'plan', args: 'on' })
    assert.equal(planRes.ok, true)
    assert.equal(planRes.planMode, true)

    await s.prompt('in-plan-1', 'PLAN_MUTATE')
    await waitFor(() => events.some((e) => e.kind === 'turn_ended'), 4_000, 'PLAN_MUTATE turn done')
    const planText = events.filter((e) => e.kind === 'text_delta').map((e) => (e as any).text).join('')
    assert.equal(planText, 'perm=deny', 'Plan mode MUST NOT auto-approve execute/edit permissions in a full-tier session!')
    assert.equal(events.filter((e) => e.kind === 'app_request').length, 1, 'approval card must reach the user in Plan mode')

    // 3. Unknown/closed sessionId on elicitation/create & cursor/ask_question MUST NOT leak into active session!
    const beforeElicit = events.length
    await s.prompt('in-elicit-1', 'UNKNOWN_SID_ELICIT')
    await waitFor(() => events.slice(beforeElicit).some((e) => e.kind === 'turn_ended'), 4_000, 'UNKNOWN_SID_ELICIT done')
    const slice = events.slice(beforeElicit)
    assert.equal(slice.filter((e) => e.kind === 'app_request').length, 0, 'unknown sessionId must never mis-route questions to unrelated active session')
    const elicitText = slice.filter((e) => e.kind === 'text_delta').map((e) => (e as any).text).join('')
    assert.equal(elicitText, 'elicit=decline,cursor=cancelled')

    // String rawInput must NOT be double-encoded
    const strTool = slice.find((e) => e.kind === 'tool_call_started' && (e as any).callId === 'tc_str') as any
    assert.ok(strTool)
    assert.deepEqual(JSON.parse(strTool.input), { path: '/src/a.ts' })

    // 4. Busy /compact & busy slash command MUST be rejected while a turn is running without corrupting turnEpoch
    const beforeSlow = events.length
    await s.prompt('in-slow-1', 'SLOW_HOLD')
    assert.equal(s.state(), 'running')

    const busyCompact = await s.executeCommand!({ command: 'compact' })
    assert.equal(busyCompact.ok, false, 'busy /compact must be rejected while ACP turn is running')
    assert.match(busyCompact.error ?? '', /active turn/i)

    const busyAudit = await s.executeCommand!({ command: 'audit' })
    assert.equal(busyAudit.ok, false, 'busy prompt-backed ACP command must be rejected instead of overlapping session/prompt')

    // Cancel slow turn cleanly -> original turn_ended(aborted) arrives (turnEpoch not corrupted!)
    await s.cancel()
    await waitFor(() => events.slice(beforeSlow).some((e) => e.kind === 'turn_ended'), 4_000, 'slow turn cancelled')
    const cancelledEnd = events.slice(beforeSlow).find((e) => e.kind === 'turn_ended') as any
    assert.equal(cancelledEnd?.outcome?.kind, 'aborted')

    // 5. adapter.dispose() while a turn is running must abort turn cleanly
    const beforeDisp = events.length
    await s.prompt('in-slow-2', 'SLOW_HOLD')
    assert.equal(s.state(), 'running')
    await adapter.dispose()
    assert.equal(s.state(), 'closed')
    assert.ok(events.slice(beforeDisp).some((e) => e.kind === 'turn_ended' && (e as any).outcome?.kind === 'aborted'), 'dispose() must emit turn_ended(aborted) for running sessions')

    for (const e of events) assert.equal(SessionEventDraftSchema.safeParse(e).success, true, `invalid ACP draft: ${e.kind}`)
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Multi-dialect ACP registry: Cursor, Antigravity (agy+turbo), CodeBuddy, Gemini, and Custom ACP validation', async () => {
  // Antigravity grouping + wire model resolution + error banner
  const grouped = groupAntigravityModels(
    [
      { id: 'claude-sonnet-4-6-low', name: 'Sonnet 4.6 (Low)' },
      { id: 'claude-sonnet-4-6-high', name: 'Sonnet 4.6 (High)' },
      { id: 'gemini-3-pro', name: 'Gemini 3 Pro' },
    ],
    'claude-sonnet-4-6-low',
  )
  assert.equal(grouped.model, 'claude-sonnet-4-6')
  assert.equal(grouped.effort, 'low')
  assert.deepEqual(grouped.models.find((m) => m.id === 'claude-sonnet-4-6')?.efforts, ['low', 'high'])
  const wire = resolveAntigravityWireModel('claude-sonnet-4-6', 'high', [
    { id: 'claude-sonnet-4-6-low', name: 'Low' },
    { id: 'claude-sonnet-4-6-high', name: 'High' },
  ])
  assert.deepEqual(wire, { modelId: 'claude-sonnet-4-6-high', separateEffort: false })
  assert.equal(detectAntigravityErrorText('\n⚠ NOT_FOUND (code 404): missing\n'), 'NOT_FOUND (code 404): missing')
  assert.equal(detectAntigravityErrorText('Line 1\n⚠ NOT_FOUND (code 404): quoted in prose'), undefined)

  // Cursor / CodeBuddy / Gemini dialect contracts
  const cursorSpec = getAcpAgentSpec('cursor')!
  assert.equal(cursorSpec.dialect?.fullAccessMode?.id, 'yolo')
  assert.equal(cursorSpec.dialect?.isQuestionPermission?.({ options: [{ optionId: '__ask_question_skip__' }] }), true)
  assert.equal(parseCursorAuthStatus({ code: 0, stdout: '{"isAuthenticated":true}', stderr: '' }), 'yes')
  assert.equal(parseCursorAuthStatus({ code: 1, stdout: '', stderr: 'Not logged in' }), 'no')

  const cbSpec = getAcpAgentSpec('codebuddy')!
  assert.deepEqual(cbSpec.args({}), ['--acp'])
  assert.equal(cbSpec.dialect?.permissionModes?.full, 'bypassPermissions')
  assert.equal(parseCodeBuddyAuthStatus({ code: 0, stdout: 'Logged in as dev@example.com', stderr: '' }), 'yes')
  assert.equal(parseCodeBuddyAuthStatus({ code: 1, stdout: 'Please use /login', stderr: '' }), 'no')

  const gemSpec = getAcpAgentSpec('gemini')!
  assert.deepEqual(gemSpec.args({ mode: 'full' }), ['--experimental-acp', '--yolo'])
  assert.deepEqual(gemSpec.args({ mode: 'write' }), ['--experimental-acp'])

  // Custom ACP validation guards (reserved ids, bad command/args/env, null bytes)
  assert.throws(() => validateCustomAcpAgent({ id: 'claude', name: 'Bad', command: 'foo', args: [] }), /reserved/i)
  assert.throws(() => validateCustomAcpAgent({ id: 'dsh', name: 'Bad', command: 'foo', args: [] }), /reserved/i)
  assert.throws(() => validateCustomAcpAgent({ id: 'cursor', name: 'Dup', command: 'foo', args: [] }), /reserved/i)
  assert.throws(() => validateCustomAcpAgent({ id: 'my-acp', name: 'Bad', command: '--flag', args: [] }), /valid binary/i)
  assert.throws(() => validateCustomAcpAgent({ id: 'my-acp', name: 'Bad', command: 'foo', args: ['a\0b'] }), /Invalid ACP argument/i)
  assert.throws(() => validateCustomAcpAgent({ id: 'my-acp', name: 'Bad', command: 'foo', args: [], env: { 'BAD-KEY': '1' } }), /Invalid env/i)

  const valid = validateCustomAcpAgent({ id: 'My-Custom_1', name: 'My Custom ACP', command: 'my-acp-bin', args: ['--acp'], env: { FOO_BAR: '1' } })
  assert.equal(valid.id, 'my-custom_1')
  const customAdapter = createCustomAcpAdapter(valid)
  assert.equal(customAdapter.kind, 'acp:my-custom_1')
  await customAdapter.dispose()

  const regAdapter = createRegisteredAdapter('my-custom_1', { customSpecs: [valid] })
  assert.equal(regAdapter.kind, 'acp:my-custom_1')
  await regAdapter.dispose()
  assert.throws(() => createRegisteredAdapter('does-not-exist'), /Unsupported agent id/)
})

test('ACP stdout-close / exit race: surfaces real exit code, signal & stderr; never fails completed turn on immediate EOF; reaps hung stdout-closing child; guards concurrent open & malformed frames', async () => {
  const dir = makeTmp('acp-stdout-race-')
  const fakeBin = join(dir, 'fake-acp-exit.mjs')
  const pidFile = join(dir, 'hung.pid')
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { closeSync, writeFileSync } from 'node:fs'

const rl = createInterface({ input: process.stdin })
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0

rl.on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.method === 'initialize') {
    out({
      jsonrpc: '2.0',
      id: m.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } },
    })
    return
  }
  if (m.method === 'session/new' || m.method === 'session/resume') {
    const sid = m.params?.sessionId || ('acp-race-' + (++seq))
    out({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid } })
    return
  }
  if (m.method === 'session/prompt') {
    const txt = (m.params?.prompt || []).map((b) => b.text || '').join('')
    if (txt === 'CRASH_429') {
      process.stderr.write('\\u001b[31mError: HTTP 429 Too Many Requests: rate limit exceeded\\u001b[0m\\n')
      process.exit(1)
    }
    if (txt === 'KILL_SIGKILL') {
      process.stderr.write('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\\n')
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 10)
      return
    }
    if (txt === 'DONE_NO_NL_EXIT') {
      out({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final answer' } } },
      })
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }))
      process.exit(0)
    }
    if (txt === 'DONE_WITH_NL_EXIT') {
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
      process.exit(0)
    }
    if (txt === 'EXIT0_MID_TURN') {
      process.exit(0)
    }
    if (txt === 'CLOSE_STDOUT_AND_HANG') {
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
      process.stderr.write('shutting down stdout only\\n')
      // Close fd 1 directly while keeping the event loop alive so the host must reap us after exitGraceMs
      closeSync(1)
      setInterval(() => {}, 10_000)
      return
    }
    if (txt === 'MALFORMED_NOTICES') {
      // Non-array plan.entries must not crash the NDJSON reader loop
      out({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'plan', entries: 'not-an-array' } },
      })
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
      return
    }
    out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeBin, 0o755)

  const runScenario = async (promptText: string, extraOpts: { exitGraceMs?: number; directSpawn?: boolean } = {}) => {
    const adapter = createAcpAdapter({ command: fakeBin }, { idleReclaimMs: 0, ...extraOpts })
    try {
      const s = await adapter.open({ sessionId: `ses-${promptText}`, cwd: dir })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt(`in-${promptText}`, promptText)
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, `${promptText} turn_ended`)
      if (promptText !== 'MALFORMED_NOTICES') {
        await waitFor(() => evs.some((e) => e.kind === 'exited'), 4_000, `${promptText} exited`)
      }
      for (const e of evs) {
        assert.equal(SessionEventDraftSchema.safeParse(e).success, true, `invalid draft in ${promptText}: ${e.kind}`)
      }
      return { adapter, s, evs }
    } finally {
      await adapter.dispose()
    }
  }

  try {
    // 1. Supervised exit(1) with ANSI-colored 429 stderr: must NOT collapse to generic "ACP stdout closed"
    {
      const { evs } = await runScenario('CRASH_429')
      const end = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
      const ex = evs.find((e) => e.kind === 'exited') as Extract<SessionEventDraft, { kind: 'exited' }>
      assert.equal(end.outcome.kind, 'failed')
      if (end.outcome.kind === 'failed') {
        assert.equal(end.outcome.failure, 'rate_limited')
        assert.match(end.outcome.reason, /ACP agent exited \(1\)/)
        assert.match(end.outcome.reason, /HTTP 429 Too Many Requests/)
        assert.doesNotMatch(end.outcome.reason, /\u001b\[/)
      }
      assert.equal(ex.code, 1)
    }

    // 2. Supervised SIGKILL (OOM): must report SIGKILL + heap stderr instead of "ACP stdout closed"
    {
      const { evs } = await runScenario('KILL_SIGKILL')
      const end = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
      assert.equal(end.outcome.kind, 'failed')
      if (end.outcome.kind === 'failed') {
        assert.equal(end.outcome.failure, 'runtime_exited')
        assert.match(end.outcome.reason, /SIGKILL/)
        assert.match(end.outcome.reason, /heap out of memory/i)
      }
    }

    // 3. Final session/prompt result without trailing newline immediately followed by exit(0): turn MUST complete cleanly!
    {
      const { evs } = await runScenario('DONE_NO_NL_EXIT')
      const end = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
      const ex = evs.find((e) => e.kind === 'exited') as Extract<SessionEventDraft, { kind: 'exited' }>
      assert.equal(end.outcome.kind, 'completed', 'completed turn immediately before EOF without newline must not be marked failed')
      assert.equal(ex.code, 0)
      assert.equal(ex.reason, undefined)
      const txt = evs.filter((e) => e.kind === 'text_delta').map((e) => (e as { text: string }).text).join('')
      assert.equal(txt, 'final answer')
    }

    // 4. Final session/prompt result WITH trailing newline immediately followed by exit(0): turn MUST complete cleanly!
    {
      const { evs } = await runScenario('DONE_WITH_NL_EXIT')
      const end = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
      const ex = evs.find((e) => e.kind === 'exited') as Extract<SessionEventDraft, { kind: 'exited' }>
      assert.equal(end.outcome.kind, 'completed')
      assert.equal(ex.code, 0)
      assert.equal(ex.reason, undefined)
    }

    // 5. Premature exit(0) mid-turn (no response sent): must fail cleanly AND allow subsequent open() to recover!
    {
      const adapter = createAcpAdapter({ command: fakeBin }, { idleReclaimMs: 0 })
      try {
        const s1 = await adapter.open({ sessionId: 'ses-exit0-1', cwd: dir })
        const evs1: SessionEventDraft[] = []
        s1.onEvent((e) => evs1.push(e))
        await s1.prompt('in-exit0', 'EXIT0_MID_TURN')
        await waitFor(() => evs1.some((e) => e.kind === 'exited'), 4_000, 'exit0 mid turn')
        const end1 = evs1.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
        assert.equal(end1.outcome.kind, 'failed')
        if (end1.outcome.kind === 'failed') {
          assert.match(end1.outcome.reason, /exited \(0\) before completing the turn/i)
        }
        assert.equal(s1.state(), 'closed')

        // Recovery: opening again spawns a fresh host process and completes normally
        const s2 = await adapter.open({ sessionId: 'ses-exit0-2', cwd: dir, engineRef: s1.engineRef() })
        const evs2: SessionEventDraft[] = []
        s2.onEvent((e) => evs2.push(e))
        await s2.prompt('in-recover', 'HELLO_OK')
        await waitFor(() => evs2.some((e) => e.kind === 'turn_ended'), 4_000, 'recovered turn')
        const end2 = evs2.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
        assert.equal(end2.outcome.kind, 'completed')
      } finally {
        await adapter.dispose()
      }
    }

    // 6. Hung child closes stdout without exiting: grace timer must reap the orphan and surface stderr!
    {
      const { evs } = await runScenario('CLOSE_STDOUT_AND_HANG', { exitGraceMs: 250, directSpawn: true })
      const end = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
      assert.equal(end.outcome.kind, 'failed')
      if (end.outcome.kind === 'failed') {
        assert.match(end.outcome.reason, /process did not exit; terminated/i)
        assert.match(end.outcome.reason, /shutting down stdout only/i)
      }
      const { readFileSync } = await import('node:fs')
      const hungPid = Number(readFileSync(pidFile, 'utf8').trim())
      assert.ok(Number.isInteger(hungPid) && hungPid > 1)
      await waitFor(() => {
        try { process.kill(hungPid, 0); return false } catch { return true }
      }, 3_000, 'hung child reaped')
    }

    // 7. Malformed non-array plan.entries notification must not break the peer
    {
      const { evs } = await runScenario('MALFORMED_NOTICES')
      const end = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
      assert.equal(end.outcome.kind, 'completed')
    }

    // 8. Standalone AcpJsonRpcPeer: onClose MUST fire AFTER final EOF-flushed response microtask settles
    {
      const fromAgent = new PassThrough()
      const toAgent = new PassThrough()
      const seqLog: string[] = []
      const peer = new AcpJsonRpcPeer(fromAgent, toAgent, {
        onClose: (err) => seqLog.push(`close:${err.message}`),
      })
      const p = peer.request<{ stopReason: string }>('session/prompt', {}, { timeoutMs: null }).then((r) => {
        seqLog.push(`resolved:${r.stopReason}`)
        assert.equal(peer.closed, true, 'peer must already report closed while final response microtask settles')
      })
      fromAgent.end('{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}')
      await p
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(seqLog, ['resolved:end_turn', 'close:ACP stdout closed'])
    }

    // 9. AcpJsonRpcPeer with resolveCloseError: stdin closing before stdout flushes final response still delivers response
    {
      const fromAgent = new PassThrough()
      const toAgent = new PassThrough()
      let releaseClose!: () => void
      const closeGate = new Promise<void>((r) => { releaseClose = r })
      const peer = new AcpJsonRpcPeer(fromAgent, toAgent, {}, {
        resolveCloseError: async (err) => {
          await closeGate
          return err
        },
      })
      const p = peer.request<{ stopReason: string }>('session/prompt', {}, { timeoutMs: null })
      // stdin closes FIRST while stdout still has the final response in flight
      toAgent.destroy()
      await new Promise((r) => setTimeout(r, 15))
      fromAgent.end('{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}\n')
      releaseClose()
      const res = await p
      assert.deepEqual(res, { stopReason: 'end_turn' }, 'final response on stdout must still resolve even if stdin closed earlier')
    }

    // 10. Concurrent open() in flight must NOT be killed by an idle-reclaim timer or empty initialize catalog probe
    {
      const slowBin = join(dir, 'fake-acp-slow-open.mjs')
      writeFileSync(
        slowBin,
        `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    return
  }
  if (m.method === 'session/new') {
    setTimeout(() => out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'slow-s1' } }), 180)
    return
  }
  if (m.method === 'session/prompt') {
    out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not found' } })
})
`,
        'utf8',
      )
      chmodSync(slowBin, 0o755)
      const slowAdapter = createAcpAdapter(
        { command: slowBin },
        {
          idleReclaimMs: 60,
          dialect: {
            probeInitializeCatalog: async () => undefined,
          },
        },
      )
      try {
        // Trigger open() (takes 180ms > 60ms idleReclaimMs) concurrently with catalog() (which sees 0 models & probeInitializeCatalog)
        const openPromise = slowAdapter.open({ sessionId: 'ses-slow-open', cwd: dir })
        await new Promise((r) => setTimeout(r, 20))
        await slowAdapter.catalog!()
        const s = await openPromise
        assert.equal(s.state(), 'idle', 'in-flight open() must NOT be killed by concurrent empty catalog probe or short idleReclaimMs')
        const evs: SessionEventDraft[] = []
        s.onEvent((e) => evs.push(e))
        await s.prompt('in-slow-ok', 'hello')
        await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'slow open prompt')
        assert.equal((evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>).outcome.kind, 'completed')
        await s.close()
      } finally {
        await slowAdapter.dispose()
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
