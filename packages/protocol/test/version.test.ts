import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, parseVersion, compareVersions, negotiateVersion, negotiateFeatures } from '../src/version.ts'
import { HelloParamsSchema, PairParamsSchema } from '../src/handshake.ts'
import { parseRequest } from '../src/codec.ts'
import { helloParams } from './samples.ts'

test('current version is supported and well-formed', () => {
  assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes(PROTOCOL_VERSION)); assert.deepEqual(parseVersion(PROTOCOL_VERSION), { major: 1, minor: 0 })
})
test('negotiation picks the highest common version', () => {
  assert.equal(negotiateVersion(['1.0'], ['1.0']), '1.0')
  assert.equal(negotiateVersion(['1.0', '1.2', '1.1'], ['1.0', '1.1', '2.0']), '1.1')
  assert.equal(negotiateVersion(['1.9', '1.10'], ['1.9', '1.10']), '1.10', 'numeric, not lexical')
})
test('no common version / garbage => null (E_UNSUPPORTED_VERSION)', () => {
  assert.equal(negotiateVersion(['2.0'], ['1.0']), null)
  assert.equal(negotiateVersion([], ['1.0']), null)
  assert.equal(negotiateVersion(['one', '1', '1.0.0', '01.0'], ['1.0']), null)
})
test('malformed entries are ignored when a good one exists', () => { assert.equal(negotiateVersion(['x', '1.0'], ['1.0']), '1.0') })
test('compareVersions', () => { assert.ok(compareVersions('1.10', '1.9') > 0); assert.ok(compareVersions('2.0', '1.99') > 0); assert.throws(() => compareVersions('a', '1.0')) })
test('feature negotiation = intersection, order of ours', () => {
  assert.deepEqual(negotiateFeatures(['a', 'b', 'c'], ['c', 'a', 'z']), ['a', 'c']); assert.deepEqual(negotiateFeatures(['a'], undefined), [])
})
test('compat: a hello from a future 1.x peer with unknown fields still parses and keeps them (add-only)', () => {
  const future = { ...helloParams(), protocolVersions: ['1.0', '1.7'], newTopLevel: { x: 1 }, node: { ...helloParams().node, newField: true } }
  const r = HelloParamsSchema.parse(future)
  assert.equal((r as Record<string, unknown>).newTopLevel !== undefined, true)
  assert.equal(((r.node as Record<string, unknown>).newField), true)
  assert.equal(negotiateVersion(r.protocolVersions), '1.0')
})
test('compat: unknown enum values in OPEN vocabularies are tolerated, in CLOSED ones rejected', () => {
  const h = helloParams()
  const open = { ...h, node: { ...h.node, agents: [{ ...h.node.agents[0], kind: 'quantum-bot' }] } }
  assert.ok(HelloParamsSchema.safeParse(open).success, 'agent.kind is open')
  const closed = { ...h, node: { ...h.node, device: { ...h.node.device, platform: 'plan9' } } }
  assert.equal(HelloParamsSchema.safeParse(closed).success, false, 'platform is closed')
})
test('hello with no common version is detectable before auth', () => {
  const p = PairParamsSchema.parse({ ...pairParamsBase(), protocolVersions: ['9.9'] })
  assert.equal(negotiateVersion(p.protocolVersions), null)
})
test('parseRequest enforces direction', () => {
  const r = parseRequest({ type: 'request', id: '1', method: 'node.ping', params: {} }, 'device_to_hub')
  assert.ok(!r.ok && r.error.code === 'E_UNSUPPORTED_METHOD')
})
function pairParamsBase() { const h = helloParams(); return { protocolVersions: ['1.0'], pairingCode: 'ABCD-EFGH-1234', device: h.node.device, client: h.client } }
