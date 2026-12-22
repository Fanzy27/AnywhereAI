/**
 * Regression tests for token usage extraction and deduplication across Node adapters & transcript imports:
 *  - ACP adapter: extracts per-turn `PromptResponse.usage` (camelCase / snake_case / disjoint / thoughtTokens)
 *    and `usage_update` embedded tokens without double-counting.
 *  - Claude stream-json adapter: deduplicates multi-block `assistant` frames sharing `message.id`, keeps
 *    `result.usage` fallback when only `message_start` prelude arrived, and captures subagent `usage.tokens`.
 *  - Codex adapter: deduplicates repeated `thread/tokenUsage/updated` notifications with unchanged `total`
 *    and computes `context.percent`.
 *  - Transcript imports (`importClaudeTranscript` & `importCodexRollout`): deduplicate multi-block Claude lines
 *    and duplicate Codex `token_count` records, and delta-diff cumulative `total_token_usage` fallbacks.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createAcpAdapter, extractAcpTokenUsage } from '../src/adapters/acp.ts'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { createCodexAdapter } from '../src/adapters/codex.ts'
import { importClaudeTranscript, importCodexRollout } from '../src/discovery/transcript-import.ts'

const waitFor = async (pred: () => boolean, ms = 4000) => {
  const t = Date.now()
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error('timeout waiting for condition')
    await new Promise((r) => setTimeout(r, 15))
  }
}

test('extractAcpTokenUsage handles ACP camelCase/snake_case, disjoint input, separate thoughtTokens, and ignores context-only updates', () => {
  assert.equal(extractAcpTokenUsage({ used: 34_500, size: 1_000_000 }), undefined)

  // Inclusive input + separate thoughtTokens (totalTokens = 5000 + 300 + 200 = 5500)
  const geminiStyle = extractAcpTokenUsage({
    inputTokens: 5000,
    outputTokens: 300,
    cachedReadTokens: 3500,
    thoughtTokens: 200,
    totalTokens: 5500,
  })
  assert.deepEqual(geminiStyle, { input: 5000, output: 500, cacheRead: 3500, reasoning: 200 })

  // Disjoint inputTokens (inputTokens < cachedReadTokens)
  const disjoint = extractAcpTokenUsage({
    input_tokens: 800,
    output_tokens: 150,
    cache_read_input_tokens: 4200,
    cache_creation_input_tokens: 500,
  })
  assert.deepEqual(disjoint, { input: 5500, output: 150, cacheRead: 4200, cacheWrite: 500 })
})

test('ACP adapter emits usage.tokens from PromptResponse.usage and does not double-count usage_update tokens', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-tu-acp-')))
  const fakeAcp = join(dir, 'fake-acp-tokens.mjs')
  writeFileSync(fakeAcp, `
import { createInterface } from 'node:readline'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
let turn = 0
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.method === 'initialize') {
    out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'fake-agy', version: '1.0' } } })
  } else if (m.method === 'session/new') {
    out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'acp-tok-1' } })
  } else if (m.method === 'session/prompt') {
    turn++
    const sid = m.params.sessionId
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn ' + turn } } } })
    if (turn === 1) {
      // Turn 1: context-only usage_update + per-turn PromptResponse.usage
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 12000, size: 1000000 } } })
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 12000, outputTokens: 420, cachedReadTokens: 8000, thoughtTokens: 120, totalTokens: 12420 } } })
    } else if (turn === 2) {
      // Turn 2: usage_update BEFORE PromptResponse.usage echoing identical tokens (must not double-count!)
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 18000, size: 1000000, usage: { inputTokens: 18000, outputTokens: 300, cachedReadTokens: 14000 } } } })
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 18000, outputTokens: 300, cachedReadTokens: 14000 } } })
    } else if (turn === 3) {
      // Turn 3 (P1-4a): PromptResponse.usage arrives BEFORE post-response usage_update + malformed negative context values
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 21000, outputTokens: 350, cachedReadTokens: 15000 } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: -5, size: -10, usage: { inputTokens: 21000, outputTokens: 350, cachedReadTokens: 15000 } } } })
    } else if (turn === 4) {
      // Turn 4 (P1-4b): Multiple cumulative usage_update ticks in one turn + Subagent usage_update (must NOT swallow root PromptResponse.usage or pollute root context!)
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', agentPath: ['sub_research_1'], used: 1500, size: 100000, usage: { inputTokens: 1500, outputTokens: 90 } } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', agentPath: ['sub_research_1'], used: 1500, size: 100000, usage: { inputTokens: 1500, outputTokens: 90 } } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 10000, size: 1000000, usage: { inputTokens: 10000, outputTokens: 100 } } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 26000, size: 1000000, usage: { inputTokens: 26000, outputTokens: 480 } } } })
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 26000, outputTokens: 480 } } })
    }
  }
})
rl.on('close', () => process.exit(0))
`, 'utf8')

  const adapter = createAcpAdapter({ command: process.execPath, args: [fakeAcp] }, { dialectId: 'antigravity' })
  try {
    const sess = await adapter.open({ sessionId: 'ses_acp_tok', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    sess.onEvent((e) => evs.push(e))

    await sess.prompt('11111111-1111-4111-8111-111111111101', 'turn one')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 1)
    await sess.prompt('11111111-1111-4111-8111-111111111102', 'turn two')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 2)
    await sess.prompt('11111111-1111-4111-8111-111111111103', 'turn three')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 3)
    await sess.prompt('11111111-1111-4111-8111-111111111104', 'turn four')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 4)
    await new Promise((r) => setTimeout(r, 30))

    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `invalid schema: ${e.kind}`)
    const rootTokenEvents = evs
      .filter((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage' && e.agentPath.length === 0 && e.usage.tokens !== undefined)
      .map((e) => e.usage.tokens!)
    const subTokenEvents = evs
      .filter((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage' && e.agentPath.length > 0 && e.usage.tokens !== undefined)
    const rootContextValues = evs
      .filter((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage' && e.agentPath.length === 0 && e.usage.context !== undefined)
      .map((e) => e.usage.context!.tokens)

    assert.equal(rootTokenEvents.length, 4, 'must emit exactly one root token usage event per turn')
    assert.deepEqual(rootTokenEvents[0], { input: 12000, output: 420, cacheRead: 8000, reasoning: 120 })
    assert.deepEqual(rootTokenEvents[1], { input: 18000, output: 300, cacheRead: 14000 })
    assert.deepEqual(rootTokenEvents[2], { input: 21000, output: 350, cacheRead: 15000 })
    assert.deepEqual(rootTokenEvents[3], { input: 26000, output: 480 })

    assert.equal(subTokenEvents.length, 1, 'duplicate subagent usage_update tick must collapse to 1 subagent token event')
    assert.deepEqual(subTokenEvents[0]!.agentPath, ['sub_research_1'])
    assert.deepEqual(subTokenEvents[0]!.usage.tokens, { input: 1500, output: 90 })
    assert.equal(rootContextValues.includes(1500), false, 'subagent context window must NOT overwrite root context occupancy')
    assert.equal(rootContextValues.some((v) => v !== null && v < 0), false, 'negative context values must be sanitized')
    await sess.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Claude stream-json deduplicates multi-block assistant message.id, preserves result.usage after message_start-only turn, and counts subagents', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-tu-claude-')))
  const fakeScript = join(dir, 'fake-claude-multiblock.mjs')
  writeFileSync(fakeScript, `
import { createInterface } from 'node:readline'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
let n = 0
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type !== 'user') return
  n++
  if (n === 1) {
    out({ type: 'system', subtype: 'init', session_id: 'cc-mb-1', model: 'claude-sonnet-4-6' })
    // 3 assistant frames sharing the SAME message.id (thinking + text + final block) + 1 subagent frame
    out({ type: 'assistant', message: { id: 'msg_01', stop_reason: null, content: [{ type: 'thinking', thinking: 'hmm' }], usage: { input_tokens: 100, cache_read_input_tokens: 4900, output_tokens: 4 } } })
    out({ type: 'assistant', message: { id: 'msg_01', stop_reason: null, content: [{ type: 'text', text: 'Working' }], usage: { input_tokens: 100, cache_read_input_tokens: 4900, output_tokens: 40 } } })
    out({ type: 'assistant', message: { id: 'msg_01', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Working done.' }], usage: { input_tokens: 100, cache_read_input_tokens: 4900, output_tokens: 180 } } })
    out({ type: 'assistant', parent_tool_use_id: 'tu_sub_1', message: { id: 'msg_sub_01', stop_reason: 'end_turn', content: [{ type: 'text', text: 'sub done' }], usage: { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 90 } } })
    out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'Working done.', usage: { input_tokens: 100, cache_read_input_tokens: 4900, output_tokens: 180 } })
  } else {
    // Turn 2: message_start prelude ONLY (no assistant.usage), followed by result.usage -> MUST NOT drop result.usage!
    out({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 300, cache_read_input_tokens: 6700, output_tokens: 0 } } } })
    out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'ok', usage: { input_tokens: 300, cache_read_input_tokens: 6700, output_tokens: 250 } })
  }
})
rl.on('close', () => process.exit(0))
`, 'utf8')

  const adapter = createClaudeAdapter({ command: process.execPath, args: [fakeScript] }, { transport: 'stream-json' })
  try {
    const sess = await adapter.open({ sessionId: 'ses_cc_mb', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    sess.onEvent((e) => evs.push(e))

    await sess.prompt('11111111-1111-4111-8111-111111111201', 'first')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 1)
    await sess.prompt('11111111-1111-4111-8111-111111111202', 'second')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 2)

    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `invalid schema: ${e.kind}`)
    const rootTokenEvents = evs.filter(
      (e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage' && e.agentPath.length === 0 && e.usage.tokens !== undefined,
    )
    const subTokenEvents = evs.filter(
      (e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage' && e.agentPath.length > 0 && e.usage.tokens !== undefined,
    )

    assert.equal(rootTokenEvents.length, 2, 'must emit 1 deduped root usage for turn 1 + 1 fallback result.usage for turn 2')
    assert.equal(rootTokenEvents[0]!.usage.tokens!.input, 5000)
    assert.equal(rootTokenEvents[0]!.usage.tokens!.output, 180)
    assert.equal(rootTokenEvents[1]!.usage.tokens!.input, 7000)
    assert.equal(rootTokenEvents[1]!.usage.tokens!.output, 250)

    assert.equal(subTokenEvents.length, 1, 'must emit subagent usage on nested agentPath')
    assert.equal(subTokenEvents[0]!.usage.tokens!.input, 1000)
    assert.equal(subTokenEvents[0]!.usage.tokens!.output, 90)
    await sess.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Codex adapter deduplicates repeated thread/tokenUsage/updated notifications with unchanged total and computes percent', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-tu-codex-')))
  const fakeCodex = join(dir, 'fake-codex-usage.mjs')
  writeFileSync(fakeCodex, `
import { createInterface } from 'node:readline'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.method === 'initialize') {
    out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex-test' } })
  } else if (m.method === 'thread/start') {
    out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr_u1' } } })
  } else if (m.method === 'turn/start') {
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'turn_1' } } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_u1', turn: { id: 'turn_1' } } })
    const step1 = { inputTokens: 10000, outputTokens: 500, cachedInputTokens: 7000, reasoningOutputTokens: 120, totalTokens: 10500 }
    // Emit twice with identical cumulative total (duplicate rate-limit/status tick)
    out({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'thr_u1', tokenUsage: { total: step1, last: step1, modelContextWindow: 200000 } } })
    out({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'thr_u1', tokenUsage: { total: step1, last: step1, modelContextWindow: 200000 } } })
    // Emit step 2 with increased total
    const step2Last = { inputTokens: 12000, outputTokens: 400, cachedInputTokens: 9000, totalTokens: 12400 }
    const step2Total = { inputTokens: 22000, outputTokens: 900, cachedInputTokens: 16000, reasoningOutputTokens: 120, totalTokens: 22900 }
    out({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'thr_u1', tokenUsage: { total: step2Total, last: step2Last, modelContextWindow: 200000 } } })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_u1', turn: { id: 'turn_1', status: 'completed' } } })
  }
})
rl.on('close', () => process.exit(0))
`, 'utf8')

  const adapter = createCodexAdapter({ command: process.execPath, args: [fakeCodex] })
  try {
    const sess = await adapter.open({ sessionId: 'ses_cx_dedup', cwd: dir })
    const evs: SessionEventDraft[] = []
    sess.onEvent((e) => evs.push(e))
    await sess.prompt('11111111-1111-4111-8111-111111111301', 'run')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))

    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `invalid schema: ${e.kind}`)
    const usages = evs.filter((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage')
    assert.equal(usages.length, 2, 'duplicate total notification must be suppressed')
    assert.equal(usages[0]!.usage.tokens?.input, 10000)
    assert.equal(usages[0]!.usage.context?.percent, 5.3)
    assert.equal(usages[1]!.usage.tokens?.input, 12000)
    assert.equal(usages[1]!.usage.context?.percent, 6.2)
    await sess.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('importClaudeTranscript and importCodexRollout deduplicate multi-block frames and repeated token_count snapshots', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-tu-import-')))
  try {
    const ccFile = join(dir, 'claude-mb.jsonl')
    writeFileSync(ccFile, [
      JSON.stringify({ type: 'user', uuid: 'u1', cwd: dir, timestamp: '2026-12-04T02:00:00.000Z', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: '2026-12-04T02:00:01.000Z', message: { id: 'msg_dup', role: 'assistant', stop_reason: null, content: [{ type: 'thinking', thinking: 't' }], usage: { input_tokens: 100, cache_read_input_tokens: 3900, output_tokens: 5 } } }),
      JSON.stringify({ type: 'assistant', uuid: 'a2', timestamp: '2026-12-04T02:00:02.000Z', message: { id: 'msg_dup', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 100, cache_read_input_tokens: 3900, output_tokens: 160 } } }),
    ].join('\n') + '\n', 'utf8')

    const ccBatch = importClaudeTranscript(ccFile, { sessionId: 'dev:claude:mb', engineRef: 'mb' })
    const ccUsages = ccBatch.events.filter((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage')
    assert.equal(ccUsages.length, 1, 'multi-block assistant lines sharing message.id must collapse to 1 usage event')
    assert.equal(ccUsages[0]!.usage.tokens?.input, 4000)
    assert.equal(ccUsages[0]!.usage.tokens?.output, 160)

    const cxFile = join(dir, 'rollout-dedup.jsonl')
    writeFileSync(cxFile, [
      JSON.stringify({ timestamp: '2026-12-04T02:01:00.000Z', type: 'session_meta', payload: { id: 'cx1', cwd: dir, model: 'gpt-5.4' } }),
      // Duplicate total_token_usage rows with last_token_usage
      JSON.stringify({ timestamp: '2026-12-04T02:01:01.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 200, total_tokens: 5200 }, last_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 200, total_tokens: 5200 }, model_context_window: 200000 } } }),
      JSON.stringify({ timestamp: '2026-12-04T02:01:02.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 200, total_tokens: 5200 }, last_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 200, total_tokens: 5200 }, model_context_window: 200000 } } }),
      // Total-only fallback row (must compute delta = +4000 in, +300 out, NOT sum 9000!)
      JSON.stringify({ timestamp: '2026-12-04T02:01:05.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 9000, cached_input_tokens: 6000, output_tokens: 500, total_tokens: 9500 }, model_context_window: 200000 } } }),
    ].join('\n') + '\n', 'utf8')

    const cxBatch = importCodexRollout(cxFile, { sessionId: 'dev:codex:cx1', engineRef: 'cx1' })
    const cxUsages = cxBatch.events.filter((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage')
    assert.equal(cxUsages.length, 2, 'duplicate total_token_usage must be suppressed')
    assert.equal(cxUsages[0]!.usage.tokens?.input, 5000)
    assert.equal(cxUsages[0]!.usage.tokens?.output, 200)
    assert.equal(cxUsages[1]!.usage.tokens?.input, 4000)
    assert.equal(cxUsages[1]!.usage.tokens?.output, 300)
    assert.equal(cxUsages[1]!.usage.tokens?.cacheRead, 3000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
