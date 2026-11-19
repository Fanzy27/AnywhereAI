import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFrame, encodeFrame, parseRequest, parseNotification, parseResult } from '../src/codec.ts'
import { LIMITS, utf8ByteLength } from '../src/limits.ts'
import type { Frame } from '../src/frames.ts'
import { METHODS, METHOD_NAMES, NOTIFICATIONS } from '../src/methods.ts'

const dec = (o: unknown, max?: number) => decodeFrame(typeof o === 'string' ? o : JSON.stringify(o), max)

describe('round trip', () => {
  const frames: Frame[] = [
    { type: 'request', id: 'r1', method: 'core.ping', params: { t: 1 }, idempotencyKey: 'idem-12345678', asOfSeq: 7 },
    { type: 'response', id: 'r1', ok: true, result: { serverTime: 5 }, asOfSeq: 7 },
    { type: 'response', id: 'r2', ok: false, error: { code: 'E_WRITE_LEASE_TAKEN', message: 'busy', details: { holder: { sessionId: 's' } } } },
    { type: 'notification', method: 'core.presence.update', params: { presence: { state: 'online' } }, id: 'n1' },
  ]
  for (const f of frames) test(`${f.type} survives encode → decode unchanged`, () => {
    const text = encodeFrame(f)
    const r = decodeFrame(text)
    assert.ok(r.ok); assert.deepStrictEqual(r.value, f)
  })
})

describe('malformed frames are rejected with E_VALIDATION', () => {
  const bad: [string, unknown][] = [
    ['not JSON', '{nope'], ['array', []], ['null', null], ['string', '"x"'], ['no type', { id: '1', method: 'core.ping' }],
    ['unknown type', { type: 'event', id: '1' }], ['request without id', { type: 'request', method: 'core.ping' }],
    ['request with empty id', { type: 'request', id: '', method: 'core.ping' }], ['request without method', { type: 'request', id: '1' }],
    ['non-namespaced method', { type: 'request', id: '1', method: 'ping' }], ['method with spaces', { type: 'request', id: '1', method: 'core.pi ng' }],
    ['uppercase namespace', { type: 'request', id: '1', method: 'Core.ping' }],
    ['response without ok', { type: 'response', id: '1', result: {} }], ['error response without error', { type: 'response', id: '1', ok: false }],
    ['error with lowercase code', { type: 'response', id: '1', ok: false, error: { code: 'bad', message: 'm' } }],
    ['negative asOfSeq', { type: 'request', id: '1', method: 'core.ping', asOfSeq: -1 }], ['fractional asOfSeq', { type: 'request', id: '1', method: 'core.ping', asOfSeq: 1.5 }],
    ['bad idempotency key', { type: 'request', id: '1', method: 'core.ping', idempotencyKey: 'short' }],
    ['idempotency key with spaces', { type: 'request', id: '1', method: 'core.ping', idempotencyKey: 'has space in it' }],
    ['numeric id', { type: 'request', id: 5, method: 'core.ping' }], ['notification without method', { type: 'notification' }],
  ]
  for (const [name, input] of bad) test(name, () => {
    const r = dec(input)
    assert.ok(!r.ok, 'should reject'); assert.equal(r.error.code, 'E_VALIDATION')
  })
  test('error details never echo the offending input (tokens)', () => {
    const r = dec({ type: 'request', id: 'x', method: 'bad method', params: { deviceToken: 'tok_SUPERSECRET123' } })
    assert.ok(!r.ok); assert.ok(!JSON.stringify(r.error).includes('SUPERSECRET'))
  })
})

describe('unknown fields tolerated and preserved', () => {
  test('request/response/notification keep extra fields', () => {
    for (const f of [
      { type: 'request', id: '1', method: 'core.ping', future: 1 }, { type: 'response', id: '1', ok: true, future: [1] },
      { type: 'response', id: '1', ok: false, error: { code: 'E_X', message: 'm', future: 1 }, future2: true }, { type: 'notification', method: 'core.future.thing', future: {} },
    ]) { const r = dec(f); assert.ok(r.ok, JSON.stringify(f)); assert.deepStrictEqual(r.value, f) }
  })
})

describe('methods', () => {
  test('unknown request method => E_UNSUPPORTED_METHOD; unknown notification is ignorable (null)', () => {
    const r = dec({ type: 'request', id: '1', method: 'core.future.thing' }); assert.ok(r.ok && r.value.type === 'request')
    const p = parseRequest(r.value as Extract<Frame, { type: 'request' }>, 'device_to_hub'); assert.ok(!p.ok && p.error.code === 'E_UNSUPPORTED_METHOD')
    const n = dec({ type: 'notification', method: 'core.future.thing', params: {} }); assert.ok(n.ok)
    assert.equal(parseNotification(n.value as Extract<Frame, { type: 'notification' }>, 'device_to_hub'), null)
  })
  test('known notification with wrong direction is ignorable', () => {
    assert.equal(parseNotification({ type: 'notification', method: 'node.auth.revoked', params: { reason: 'revoked' } }, 'device_to_hub'), null)
    const ok = parseNotification({ type: 'notification', method: 'node.auth.revoked', params: { reason: 'revoked' } }, 'hub_to_device')
    assert.ok(ok && ok.ok)
  })
  test('params are validated per method (E_VALIDATION with structured issues)', () => {
    const p = parseRequest({ type: 'request', id: '1', method: 'node.session.send', params: { sessionId: 's', inputId: 'not-a-uuid', text: 'hi' } }, 'hub_to_device')
    assert.ok(!p.ok && p.error.code === 'E_VALIDATION')
    const issues = (p.error.details as { issues: { path: string }[] }).issues
    assert.ok(issues.some((i) => i.path === 'inputId'))
  })
  test('deliver params default `when` to now and accept origin', () => {
    const p = parseRequest({ type: 'request', id: '1', method: 'node.session.send', params: { sessionId: 's', inputId: '11111111-1111-4111-8111-111111111111', text: 'hi', origin: { kind: 'automation', source: 'chief' } } }, 'hub_to_device')
    assert.ok(p.ok && p.value.method === 'node.session.send' && p.value.params.when === 'now')
  })
  test('catalogue is internally consistent: namespace matches direction, names pass the frame regex', () => {
    for (const name of METHOD_NAMES) {
      const spec = METHODS[name]
      assert.equal(name.startsWith('core.'), spec.direction === 'device_to_hub', name)
      assert.equal(name.startsWith('node.'), spec.direction === 'hub_to_device', name)
      assert.ok(decodeFrame(JSON.stringify({ type: 'request', id: '1', method: name })).ok, name)
    }
    for (const [name, spec] of Object.entries(NOTIFICATIONS)) assert.equal(name.startsWith('core.'), spec.direction === 'device_to_hub', name)
    assert.ok(METHOD_NAMES.includes('node.lease.acquire') && METHOD_NAMES.includes('core.events.append') && METHOD_NAMES.includes('node.session.fork'))
  })
  test('side-effecting hub→device methods are flagged (outcome unknown after disconnect, no auto retry)', () => {
    for (const n of ['node.session.send', 'node.session.open', 'node.session.stop', 'node.lease.acquire', 'node.tool.call'] as const) assert.equal(METHODS[n].sideEffects, true, n)
    for (const n of ['node.session.list', 'node.session.transcript', 'core.events.after'] as const) assert.equal(METHODS[n].sideEffects, false, n)
  })
  test('result validation', () => {
    assert.ok(parseResult('core.ping', { serverTime: 1 }).ok)
    const r = parseResult('core.ping', { serverTime: 'x' }); assert.ok(!r.ok)
  })
  test('events.append requires `source` on every event (idempotent replay key)', () => {
    const ev = { kind: 'text_delta', text: 'a', sessionId: 's', agentPath: [], receivedAt: 1 }
    assert.ok(!parseRequest({ type: 'request', id: '1', method: 'core.events.append', params: { sessionId: 's', events: [ev] } }, 'device_to_hub').ok)
    assert.ok(parseRequest({ type: 'request', id: '1', method: 'core.events.append', params: { sessionId: 's', events: [{ ...ev, source: { seq: 1 } }] } }, 'device_to_hub').ok)
  })
})

describe('size limits', () => {
  test('a frame exactly at the limit decodes; one byte over => E_PAYLOAD_TOO_LARGE', () => {
    const mk = (n: number) => JSON.stringify({ type: 'notification', method: 'core.x.y', params: { pad: 'a'.repeat(n) } })
    const overhead = utf8ByteLength(mk(0)); const max = 2_000
    assert.ok(decodeFrame(mk(max - overhead), max).ok)
    const r = decodeFrame(mk(max - overhead + 1), max); assert.ok(!r.ok && r.error.code === 'E_PAYLOAD_TOO_LARGE')
  })
  test('limit counts UTF-8 bytes, not characters', () => {
    const s = JSON.stringify({ type: 'notification', method: 'core.x.y', params: { pad: '你'.repeat(400) } })
    assert.equal(utf8ByteLength(s), s.length + 800)
    assert.ok(decodeFrame(s, s.length + 800).ok)
    const r = decodeFrame(s, s.length + 799); assert.ok(!r.ok && r.error.code === 'E_PAYLOAD_TOO_LARGE')
  })
  test('default limit is 1 MiB; encodeFrame refuses oversized frames', () => {
    assert.equal(LIMITS.maxFrameBytes, 1_048_576)
    const big: Frame = { type: 'notification', method: 'core.x.y', params: { pad: 'a'.repeat(LIMITS.maxFrameBytes) } }
    assert.throws(() => encodeFrame(big), /E_PAYLOAD_TOO_LARGE/)
    assert.ok(!dec(JSON.stringify(big)).ok)
  })
  test('batch size cap: more than maxBatchEvents events in one append is rejected', () => {
    const ev = { kind: 'text_delta', text: 'a', sessionId: 's', agentPath: [], receivedAt: 1, source: { seq: 1 } }
    const p = parseRequest({ type: 'request', id: '1', method: 'core.events.append', params: { sessionId: 's', events: Array.from({ length: LIMITS.maxBatchEvents + 1 }, () => ev) } }, 'device_to_hub')
    assert.ok(!p.ok && p.error.code === 'E_VALIDATION')
  })
  test('utf8ByteLength matches Buffer for ascii, BMP, astral and lone surrogates', () => {
    for (const s of ['', 'abc', 'é', '你好', '😀', 'a😀b', '\ud800', 'x\udc00y']) assert.equal(utf8ByteLength(s), Buffer.byteLength(s, 'utf8'), JSON.stringify(s))
  })
})
