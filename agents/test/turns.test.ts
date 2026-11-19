import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TurnCollector, type TurnDigest } from '../src/turns.ts'

test('TurnCollector emits one digest per turn with the last assistant text and tool count', () => {
  const out: TurnDigest[] = []
  const c = new TurnCollector((d) => out.push(d))
  c.onEvent('s', { type: 'turn/start', data: { turn: 3 } })
  c.onEvent('s', { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'first' }, { type: 'tool-call' }] } } })
  c.onEvent('s', { type: 'tool/call', data: {} })
  c.onEvent('s', { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final answer' }] } } })
  c.onEvent('s', { type: 'turn/end', time: 123, data: { reason: { kind: 'completed' } } })
  c.onEvent('s', { type: 'turn/end', data: {} })
  assert.deepEqual(out, [{ sessionId: 's', turn: 3, endedAt: 123, replyText: 'final answer', toolCalls: 1, reason: 'completed' }])
})
