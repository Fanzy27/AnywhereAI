/** Own regression coverage: real stdio sockets and native incremental/final notifications. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createCodexAdapter } from '../src/adapters/codex.ts'
import { CodexStreamProjection } from '../src/adapters/codex-stream.ts'
import type { DraftBody } from '../src/adapters/emitter.ts'

const fake = fileURLToPath(new URL('./fake/fake-codex-stream.mjs', import.meta.url))
const waitFor = async (fn: () => boolean) => { const before = Date.now(); while (!fn()) { if (Date.now() - before > 4000) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)) } }
test('Codex streams before completion, reconciles final suffix exactly once and handles reused item ids in next turn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-codex-stream-'))
  const home = join(root, 'home'); mkdirSync(home)
  const adapter = createCodexAdapter({ command: process.execPath, args: [fake], env: { HOME: home, CODEX_HOME: join(root, 'codex') } })
  try {
    const session = await adapter.open({ sessionId: 'codex-stream', cwd: root })
    const events: SessionEventDraft[] = []
    session.onEvent(e => events.push(e))
    await session.prompt('input-stream-1', 'first')
    await waitFor(() => events.some(e => e.kind === 'text_delta'))
    assert.equal(events.filter(e => e.kind === 'text_delta').map(e => e.text).join(''), '你')
    assert.equal(events.some(e => e.kind === 'turn_ended'), false, 'first chunk arrives while the CLI is still running')
    await waitFor(() => events.some(e => e.kind === 'turn_ended'))
    await new Promise(r => setTimeout(r, 25))
    assert.equal(events.filter(e => e.kind === 'text_delta').map(e => e.text).join(''), '你好。')
    assert.equal(events.filter(e => e.kind === 'reasoning').map(e => e.content.kind === 'text' ? e.content.text : '').join(''), '检查完成')
    assert.equal(events.filter(e => e.kind === 'turn_started').length, 1)
    assert.equal(events.filter(e => e.kind === 'turn_ended').length, 1)
    assert.ok(events.some(e => e.kind === 'model' && e.model === 'fixture-codex'))
    const toolKinds = events.filter(e => 'callId' in e && e.callId === 'shell1').map(e => e.kind)
    assert.deepEqual(toolKinds, ['tool_call_started', 'tool_call_progress', 'tool_call_ended'])
    assert.ok(events.some(e => e.kind === 'plan' && e.entries[0]?.status === 'running'))
    const firstIds = events.filter(e => e.kind === 'text_delta').map(e => e.messageId)
    assert.equal(new Set(firstIds).size, 1)
    const prior = events.length
    await session.prompt('input-stream-2', 'second')
    await waitFor(() => events.filter(e => e.kind === 'turn_ended').length === 2)
    const fresh = events.slice(prior)
    assert.equal(fresh.filter(e => e.kind === 'text_delta').map(e => e.text).join(''), '你好。')
    assert.ok(fresh.some(e => e.kind === 'text_delta' && e.messageId !== firstIds[0]), 'item ids reused by the engine remain distinct across turns')
    for (const e of events) assert.ok(SessionEventDraftSchema.safeParse(e).success, JSON.stringify(e))
  } finally { await adapter.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('Codex final mismatch is explicit; object reasoning is decoded; summary parts remain ordered', () => {
  const p = new CodexStreamProjection(); p.begin('turn-a')
  const all: DraftBody[] = []
  all.push(...p.delta('item/agentMessage/delta', { itemId: 'm', delta: 'first' }))
  const mismatch = p.complete({ id: 'm', type: 'agentMessage', text: 'different' })
  assert.deepEqual(mismatch.map(e => e.code), ['E_CODEX_STREAM_MISMATCH'])
  assert.deepEqual(p.complete({ id: 'm', type: 'agentMessage', text: 'different' }), [])
  const reasoning = p.complete({ id: 'r', type: 'reasoning', summary: [{ type: 'summary_text', text: '一' }, { type: 'summary_text', text: '二' }], content: [{ type: 'reasoning_text', text: 'raw' }] })
  assert.equal(reasoning.length, 2)
  assert.deepEqual(reasoning.map(e => (e.content as { text: string }).text), ['一', '二'])
  assert.notEqual(reasoning[0]?.messageId, reasoning[1]?.messageId)
  assert.ok(!JSON.stringify(reasoning).includes('[object Object]'))
  assert.deepEqual(p.delta('item/reasoning/textDelta', { itemId: 'late', delta: '' }), [])
})

test('Codex reconciliation bounds a large stream instead of retaining or replaying unbounded text', () => {
  const p = new CodexStreamProjection(); p.begin('bounded')
  assert.equal(p.delta('item/agentMessage/delta', { itemId: 'm', delta: 'a'.repeat(1_000_000) })[0]?.kind, 'text_delta')
  assert.equal(p.delta('item/agentMessage/delta', { itemId: 'm', delta: 'b' })[0]?.code, 'E_CODEX_STREAM_LIMIT')
  p.begin('new')
  assert.equal(p.complete({ id: 'm', type: 'agentMessage', text: 'fresh' })[0]?.text, 'fresh')
})
