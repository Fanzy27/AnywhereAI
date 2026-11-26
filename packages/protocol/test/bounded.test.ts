import test from 'node:test'
import assert from 'node:assert/strict'
import { boundText } from '../src/bounded.ts'

test('boundText passes small UTF-8 strings through unchanged', () => {
  const r = boundText('hello 世界', 64)
  assert.equal(r.truncated, false)
  assert.equal(r.text, 'hello 世界')
  assert.equal(r.originalBytes, new TextEncoder().encode('hello 世界').byteLength)
  assert.equal(r.keptBytes, r.originalBytes)
})

test('boundText head-tail truncates cleanly on UTF-8 character boundaries and reports digest', () => {
  const big = '前缀😀'.repeat(200) + 'TAIL_MARKER_END'
  const r = boundText(big, 512, { mode: 'head-tail', includeDigest: true })
  assert.equal(r.truncated, true)
  assert.ok(r.keptBytes <= 512, `expected keptBytes <= 512, got ${r.keptBytes}`)
  assert.ok(r.text.includes('TAIL_MARKER_END'))
  assert.ok(r.text.includes('truncated'))
  assert.ok(!r.text.includes('\uFFFD'), 'must not produce UTF-8 replacement chars')
  assert.equal(r.digest?.length, 16)
})
