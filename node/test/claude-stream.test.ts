import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ClaudeStreamProjection } from '../src/adapters/claude-stream.ts'

const stream = (event: Record<string, unknown>) => ({ type: 'stream_event', event })
const final = (id: string, content: unknown[]) => ({ type: 'assistant', message: { id, content } })

test('Claude incremental text arrives before completion, snapshots only fill missing suffixes', () => {
  const p = new ClaudeStreamProjection()
  p.project(stream({ type: 'message_start', message: { id: 'm' } }), [])
  p.project(stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }), [])
  const first = p.project(stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你' } }), [])
  assert.deepEqual(first, [{ kind: 'text_delta', text: '你', messageId: 'm' }])
  p.project(stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } }), [])
  assert.deepEqual(p.project(final('m', [{ type: 'text', text: '你好！' }]), []), [{ kind: 'text_delta', text: '！', messageId: 'm' }])
  assert.deepEqual(p.project(final('m', [{ type: 'text', text: '你好！' }]), []), [], 'same final cannot duplicate the reply')
})

test('Claude partial tool input, thinking, and per-block snapshots keep identity and order', () => {
  const p = new ClaudeStreamProjection()
  p.project(stream({ type: 'message_start', message: { id: 'm' } }), [])
  p.project(stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }), [])
  assert.deepEqual(p.project(stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Think' } }), []), [{ kind: 'reasoning', content: { kind: 'text', text: 'Think' }, messageId: 'm' }])
  assert.deepEqual(p.project(final('m', [{ type: 'thinking', thinking: 'Think' }]), []), [])
  assert.equal(p.project(stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't', name: 'Read' } }), [])[0]?.kind, 'tool_call_started')
  assert.deepEqual(p.project(stream({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } }), []), [{ kind: 'tool_call_input_delta', callId: 't', delta: '{"path":' }])
  const tool = p.project(final('m', [{ type: 'tool_use', id: 't', name: 'Read', input: { path: 'x' } }]), [])
  assert.deepEqual(tool, [{ kind: 'tool_call_input', callId: 't', input: '{"path":"x"}' }])
  p.project(stream({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: 'done' } }), [])
  assert.deepEqual(p.project(final('m', [{ type: 'text', text: 'done' }]), []), [])
})

test('Claude interleaved agent lanes and reused content are independent', () => {
  const p = new ClaudeStreamProjection()
  for (const [id, path] of [['root', []], ['child', ['t']]] as const) {
    p.project(stream({ type: 'message_start', message: { id } }), path)
    p.project(stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'same' } }), path)
  }
  assert.deepEqual(p.project(final('child', [{ type: 'text', text: 'same' }]), ['t']), [])
  assert.deepEqual(p.project(final('root', [{ type: 'text', text: 'same' }]), []), [])
  p.project(stream({ type: 'message_start', message: { id: 'root2' } }), [])
  assert.equal(p.project(final('root2', [{ type: 'text', text: 'same' }]), [])[0]?.text, 'same', 'same text in a new message is preserved')
})

test('Claude conflicting final text is explicit instead of appended into a corrupted reply', () => {
  const p = new ClaudeStreamProjection()
  p.project(stream({ type: 'message_start', message: { id: 'm' } }), [])
  p.project(stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'one' } }), [])
  assert.deepEqual(p.project(final('m', [{ type: 'text', text: 'two' }]), []), [{ kind: 'notice', tone: 'error', code: 'E_CLAUDE_STREAM_MISMATCH' }])
})
