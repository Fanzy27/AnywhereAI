/**
 * Context usage collection tests for remote SSH / remote-box and imported sessions:
 *  - Claude stream-json CLI (used by SSH relay where SDK is bypassed): parses stream_event/assistant usage,
 *    result.modelUsage[].contextWindow, and post-turn control_request `get_context_usage`.
 *  - importClaudeTranscript: extracts per-assistant-message `message.usage` into protocol `usage` events.
 *  - importCodexRollout: extracts `event_msg` `token_count` (`last_token_usage` + `model_context_window`).
 *  - ACP loadHistory (`captureHistoryUpdate`): preserves `usage_update` frames during history replay.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import { importClaudeTranscript, importCodexRollout } from '../src/discovery/transcript-import.ts'

const waitFor = async (pred: () => boolean, ms = 4000) => {
  const t = Date.now()
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error('timeout waiting for condition')
    await new Promise((r) => setTimeout(r, 15))
  }
}

test('Claude stream-json (SSH relay transport) reports contextWindow from result.modelUsage and exact get_context_usage', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-ctx-claude-')))
  const fakeScript = join(dir, 'fake-claude-ctx.mjs')
  writeFileSync(fakeScript, `
import { createInterface } from 'node:readline'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'remote-cc-1', model: 'claude-opus-4-6[1m]' })
    out({
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: { usage: { input_tokens: 1200, cache_creation_input_tokens: 3000, cache_read_input_tokens: 45000, output_tokens: 0 } }
      }
    })
    out({
      type: 'assistant',
      message: {
        content: [{ type: 'text', text: 'Done on remote-box.' }],
        usage: { input_tokens: 1200, cache_creation_input_tokens: 3000, cache_read_input_tokens: 45000, output_tokens: 240 }
      }
    })
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      result: 'Done on remote-box.',
      usage: { input_tokens: 2400, cache_creation_input_tokens: 6000, cache_read_input_tokens: 90000, output_tokens: 480 },
      modelUsage: {
        'claude-opus-4-6[1m]': { inputTokens: 2400, outputTokens: 480, contextWindow: 1000000 }
      }
    })
  } else if (m.type === 'control_request' && m.request?.subtype === 'get_context_usage') {
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: m.request_id,
        response: { totalTokens: 61500, maxTokens: 1000000, percentage: 6.2 }
      }
    })
  }
})
rl.on('close', () => process.exit(0))
`, 'utf8')

  const adapter = createClaudeAdapter({ command: process.execPath, args: [fakeScript] }, { transport: 'stream-json' })
  try {
    const sess = await adapter.open({ sessionId: 'ses_remote_cc', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    sess.onEvent((e) => evs.push(e))
    await sess.prompt('11111111-1111-4111-8111-111111111111', 'check context')
    await waitFor(() => evs.some((e) => e.kind === 'usage' && e.usage.context?.tokens === 61500))

    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `invalid schema: ${e.kind}`)
    const usages = evs.filter((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage')
    assert.ok(usages.length >= 3, `expected stream/assistant + result(modelUsage) + get_context_usage, got ${usages.length}`)

    // Result frame attaches real 1M contextWindow to per-call turnContextTokens (49200), not over-counted cumulative turn sum (98400).
    const withWindow = usages.find((u) => u.usage.context?.contextWindow === 1_000_000 && u.usage.context?.tokens === 49_200)
    assert.ok(withWindow, `expected result usage with per-call 49200 / 1000000, got ${JSON.stringify(usages)}`)
    assert.equal(withWindow.usage.context?.percent, 4.9)

    // Post-turn control_request get_context_usage delivers authoritative exact occupancy (61500 / 1000000 = 6.2%).
    const finalUsage = usages.at(-1)!
    assert.deepEqual(finalUsage.usage.context, { tokens: 61_500, contextWindow: 1_000_000, percent: 6.2 })
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('importClaudeTranscript and importCodexRollout extract real context usage from remote-box-shaped JSONLs', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-ctx-import-')))
  try {
    // 1) Claude JSONL
    const claudeFile = join(dir, 'cc-session.jsonl')
    writeFileSync(claudeFile, [
      JSON.stringify({ type: 'user', uuid: 'u1', cwd: '/workspace/app', timestamp: '2026-11-30T10:00:00.000Z', message: { role: 'user', content: 'analyze repo' } }),
      JSON.stringify({
        type: 'assistant', uuid: 'a1', timestamp: '2026-11-30T10:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-opus-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Analysis complete.' }],
          usage: { input_tokens: 1500, cache_creation_input_tokens: 4000, cache_read_input_tokens: 32500, output_tokens: 610 },
        },
      }),
    ].join('\n') + '\n', 'utf8')

    const ccBatch = importClaudeTranscript(claudeFile, { sessionId: 'dev:claude:cc-session', engineRef: 'cc-session' })
    const ccUsage = ccBatch.events.find((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage')
    assert.ok(ccUsage, 'importClaudeTranscript must emit usage event from message.usage')
    assert.ok(SessionEventDraftSchema.safeParse(ccUsage).success)
    assert.equal(ccUsage.usage.context?.tokens, 38_000)
    assert.equal(ccUsage.usage.tokens?.output, 610)

    // 2) Codex rollout JSONL (matches real remote-box format: info=null followed by last_token_usage + model_context_window)
    const codexFile = join(dir, 'rollout-2026-11-30-codex1.jsonl')
    writeFileSync(codexFile, [
      JSON.stringify({ timestamp: '2026-11-30T10:01:00.000Z', type: 'session_meta', payload: { id: 'codex1', cwd: '/workspace/app', model: 'gpt-5.4' } }),
      JSON.stringify({ timestamp: '2026-11-30T10:01:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'fix context bar' } }),
      JSON.stringify({ timestamp: '2026-11-30T10:01:02.000Z', type: 'event_msg', payload: { type: 'token_count', info: null } }),
      JSON.stringify({
        timestamp: '2026-11-30T10:01:04.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 240000, cached_input_tokens: 200000, output_tokens: 3000, total_tokens: 243000 },
            last_token_usage: { input_tokens: 118500, cached_input_tokens: 95000, output_tokens: 1500, total_tokens: 120000 },
            model_context_window: 258400,
          },
        },
      }),
      JSON.stringify({ timestamp: '2026-11-30T10:01:05.000Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Fixed!' } }),
    ].join('\n') + '\n', 'utf8')

    const cxBatch = importCodexRollout(codexFile, { sessionId: 'dev:codex:codex1', engineRef: 'codex1' })
    const cxUsage = cxBatch.events.find((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage')
    assert.ok(cxUsage, 'importCodexRollout must emit usage event from token_count')
    assert.ok(SessionEventDraftSchema.safeParse(cxUsage).success)
    assert.deepEqual(cxUsage.usage.context, { tokens: 120_000, contextWindow: 258_400, percent: 46.4 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP loadHistory captures usage_update events during session/load replay', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-ctx-acp-')))
  const fakeAcp = join(dir, 'fake-acp-usage.mjs')
  writeFileSync(fakeAcp, `
import { createInterface } from 'node:readline'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.method === 'initialize') {
    out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-agy', version: '1.0' } } })
  } else if (m.method === 'session/load') {
    const sid = m.params.sessionId
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello remote-box' } } } })
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi there' } } } })
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 34500, size: 1000000 } } })
    out({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
rl.on('close', () => process.exit(0))
`, 'utf8')

  const adapter = createAcpAdapter({ command: process.execPath, args: [fakeAcp] }, { dialectId: 'antigravity' })
  try {
    const batch = await adapter.loadHistory!('acp-s1', { sessionId: 'dev:antigravity:s1', cwd: dir })
    assert.ok(batch, 'ACP loadHistory must return an imported batch')
    const usageEv = batch.events.find((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage')
    assert.ok(usageEv, 'ACP loadHistory must preserve usage_update events')
    assert.ok(SessionEventDraftSchema.safeParse(usageEv).success)
    assert.deepEqual(usageEv.usage.context, { tokens: 34_500, contextWindow: 1_000_000, percent: 3.5 })
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
