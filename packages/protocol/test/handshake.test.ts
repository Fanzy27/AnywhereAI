import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { PairParamsSchema, PairResultSchema, HelloParamsSchema, HelloResultSchema, PairingCreateResultSchema, PairingCreateParamsSchema, TokenScopeSchema, TOKEN_SCOPES, scopeAtLeast } from '../src/handshake.ts'
import { parseRequest } from '../src/codec.ts'
import { NodeHelloSchema, ToolDeclSchema, AgentDeclSchema } from '../src/node-hello.ts'
import { redact, describeFrame, REDACTED } from '../src/redact.ts'
import { decodeFrame } from '../src/codec.ts'
import { helloParams, nodeHello } from './samples.ts'

describe('pairing + token auth', () => {
  const device = nodeHello().device, client = helloParams().client
  test('pair: code → device token round trip', () => {
    const p = PairParamsSchema.parse({ protocolVersions: ['1.0'], pairingCode: 'ABCD-EFGH-1234', device, client })
    assert.equal(p.pairingCode, 'ABCD-EFGH-1234')
    const r = PairResultSchema.parse({ selectedVersion: '1.0', deviceId: 'dev-1', deviceToken: 'tok_0123456789abcdef', tokenId: 'tk-1', issuedAt: 1 })
    assert.equal(r.deviceToken.length >= 8, true)
  })
  test('pair rejects missing/short code and bad version strings', () => {
    for (const bad of [{ pairingCode: '' }, { pairingCode: 'short' }, { pairingCode: undefined }, { protocolVersions: [] }, { protocolVersions: ['v1'] }]) {
      assert.equal(PairParamsSchema.safeParse({ protocolVersions: ['1.0'], pairingCode: 'ABCD-EFGH-1234', device, client, ...bad }).success, false, JSON.stringify(bad))
    }
  })
  test('hello requires a token; hello result carries limits and resume cursors', () => {
    assert.ok(HelloParamsSchema.safeParse(helloParams()).success)
    const { deviceToken: _t, ...noToken } = helloParams()
    assert.equal(HelloParamsSchema.safeParse(noToken).success, false)
    assert.equal(HelloParamsSchema.safeParse({ ...helloParams(), deviceToken: 'short' }).success, false)
    const r = HelloResultSchema.parse({ selectedVersion: '1.0', serverVersion: '0.1.0', features: ['deliver'], deviceId: 'dev-1', connectionId: 'c1', serverTime: 1, heartbeatMs: 15_000, limits: { maxFrameBytes: 1048576, maxBatchEvents: 500 }, cursors: [{ sessionId: 's', lastSeq: 42, lastSource: { streamId: 'st', seq: 9, index: 1 } }] })
    assert.equal(r.cursors[0]?.lastSeq, 42)
  })
  test('pairing code creation result', () => { assert.ok(PairingCreateResultSchema.safeParse({ pairingCode: 'ABCD-EFGH-1234', expiresAt: 5 }).success) })
})

describe('tokens never reach logs', () => {
  const secretFrame = JSON.stringify({ type: 'request', id: '1', method: 'core.hello', params: helloParams() })
  test('redact masks token-like keys at any depth and bearer/sk strings', () => {
    const out = JSON.stringify(redact({ deviceToken: 'tok_0123456789abcdef', nested: { pairingCode: 'ABCD-EFGH-1234', Authorization: 'Bearer abcdefghijkl', list: [{ api_key: 'k' }] }, msg: 'failed with sk-abcdefgh12345678 and Bearer abcdefghijklmnop', ok: 'keep' }))
    for (const s of ['tok_0123456789abcdef', 'ABCD-EFGH-1234', 'abcdefghijkl', 'sk-abcdefgh12345678']) assert.ok(!out.includes(s), s)
    assert.ok(out.includes(REDACTED) && out.includes('keep'))
  })
  test('redact does not mutate its input and survives deep structures', () => {
    const o = { deviceToken: 'tok_0123456789abcdef' }; redact(o); assert.equal(o.deviceToken, 'tok_0123456789abcdef')
    let deep: Record<string, unknown> = {}; const root = deep; for (let i = 0; i < 100; i++) { deep.n = {}; deep = deep.n as Record<string, unknown> }
    assert.doesNotThrow(() => redact(root))
  })
  test('describeFrame never contains params/results/tokens', () => {
    const d = decodeFrame(secretFrame); assert.ok(d.ok)
    const s = JSON.stringify(describeFrame(d.value))
    assert.ok(!s.includes('tok_') && !s.includes('deviceToken')); assert.match(s, /core\.hello/)
    const e = decodeFrame(JSON.stringify({ type: 'response', id: '9', ok: false, error: { code: 'E_UNAUTHENTICATED', message: 'bad token tok_0123456789abcdef' } })); assert.ok(e.ok)
    assert.deepEqual(describeFrame(e.value), { type: 'response', id: '9', ok: false, errorCode: 'E_UNAUTHENTICATED' })
  })
  test('NodeHello declaration has no token/secret field and a hello result never echoes the token', () => {
    const keys = JSON.stringify(Object.keys(NodeHelloSchema.shape)); assert.ok(!/token|secret|password|key/i.test(keys))
    assert.ok(!('deviceToken' in HelloResultSchema.shape) && !('pairingCode' in HelloResultSchema.shape))
  })
})

describe('node.hello declaration', () => {
  test('valid sample parses; device/presence/tools/agents/paths present', () => {
    const h = NodeHelloSchema.parse(nodeHello())
    assert.equal(h.device.platform, 'macos'); assert.equal(h.tools[0]?.tier, 'read'); assert.equal(h.agents[0]?.capabilities.fork, 'none'); assert.equal(h.paths.vault.source, 'env')
  })
  test('rejects bad tier/scope/state/source, NUL in path, missing capability fields', () => {
    const h = nodeHello()
    assert.equal(ToolDeclSchema.safeParse({ ...h.tools[0], tier: 'root' }).success, false)
    assert.equal(ToolDeclSchema.safeParse({ ...h.tools[0], scope: 'galaxy' }).success, false)
    assert.equal(ToolDeclSchema.safeParse({ ...h.tools[0], name: 'rm -rf /' }).success, false, 'tool name is an identifier, not a command line')
    assert.equal(AgentDeclSchema.safeParse({ ...h.agents[0], state: 'confused' }).success, false)
    const { steer: _s, ...caps } = h.agents[0]!.capabilities
    assert.equal(AgentDeclSchema.safeParse({ ...h.agents[0], capabilities: caps }).success, false)
    assert.equal(NodeHelloSchema.safeParse({ ...h, paths: { ...h.paths, home: { path: 'a\0b', source: 'default' } } }).success, false)
    assert.equal(NodeHelloSchema.safeParse({ ...h, paths: { ...h.paths, home: { path: '/x', source: 'magic' } } }).success, false)
    assert.equal(NodeHelloSchema.safeParse({ ...h, presence: { state: 'sleeping' } }).success, false)
  })
  test('per-runtime capabilities cover fork/ask/steer/queue/withdraw/discover', () => {
    const c = AgentDeclSchema.parse({ ...nodeHello().agents[0], capabilities: { fork: 'native', ask: ['fork', 'snapshot'], steer: false, queue: { supported: true, durable: true }, withdraw: false, discover: false } }).capabilities
    assert.deepEqual([c.fork, c.ask, c.steer, c.queue.durable, c.withdraw, c.discover], ['native', ['fork', 'snapshot'], false, true, false, false])
  })
  test('fixtures contain no personal paths/usernames', () => {
    const s = JSON.stringify(nodeHello()); assert.ok(!/\/Users\/|\/home\/[a-z]|C:\\\\Users/i.test(s))
  })
  test('compatStatus, probeStatus, upgradeHint, and diagnostics parse and degrade unknown future strings safely', () => {
    const baseAgent = nodeHello().agents[0]!
    const known = AgentDeclSchema.parse({
      ...baseAgent,
      engine: {
        ...baseAgent.engine,
        compatStatus: 'outdated',
        upgradeHint: 'npm install -g @anthropic-ai/claude-code',
        probeStatus: 'timeout',
        diagnostics: [{ code: 'sdk_fallback', level: 'warn', message: 'Fell back to stream-json' }],
      },
    })
    assert.equal(known.engine.compatStatus, 'outdated')
    assert.equal(known.engine.upgradeHint, 'npm install -g @anthropic-ai/claude-code')
    assert.equal(known.engine.probeStatus, 'timeout')
    assert.equal(known.engine.diagnostics?.[0]?.code, 'sdk_fallback')
    const future = AgentDeclSchema.parse({
      ...baseAgent,
      engine: { ...baseAgent.engine, compatStatus: 'deprecated_soon', probeStatus: 'future_probe_state' },
    })
    assert.equal(future.engine.compatStatus, 'unknown')
    assert.equal(future.engine.probeStatus, 'unprobed')
    assert.equal(AgentDeclSchema.safeParse({ ...baseAgent, engine: { ...baseAgent.engine, compatStatus: '' } }).success, false)
    assert.equal(AgentDeclSchema.safeParse({ ...baseAgent, engine: { ...baseAgent.engine, compatStatus: 42 } }).success, false)
  })
})

describe('token scopes', () => {
  test('exactly read < write < full; scopeAtLeast is a total order', () => {
    assert.deepEqual([...TOKEN_SCOPES], ['read', 'write', 'full'])
    const ok = (h: 'read' | 'write' | 'full', n: 'read' | 'write' | 'full') => scopeAtLeast(h, n)
    assert.deepEqual(TOKEN_SCOPES.map((h) => TOKEN_SCOPES.map((n) => ok(h, n))), [[true, false, false], [true, true, false], [true, true, true]])
  })
  test('pairing.create params: scope defaults to write, unknown scope rejected', () => {
    assert.equal(PairingCreateParamsSchema.parse({}).scope, 'write')
    assert.equal(PairingCreateParamsSchema.parse({ scope: 'full', label: 'x' }).scope, 'full')
    assert.equal(PairingCreateParamsSchema.safeParse({ scope: 'root' }).success, false)
    assert.equal(TokenScopeSchema.safeParse('admin').success, false)
    const p = parseRequest({ type: 'request', id: '1', method: 'core.pairing.create', params: { scope: 'read' } }, 'device_to_hub')
    assert.ok(p.ok && p.value.method === 'core.pairing.create' && p.value.params.scope === 'read')
    const d = parseRequest({ type: 'request', id: '2', method: 'core.pairing.create', params: {} }, 'device_to_hub')
    assert.ok(d.ok && d.value.method === 'core.pairing.create' && d.value.params.scope === 'write')
  })
  test('pair result carries the scope additively (old results without it still parse)', () => {
    const base = { selectedVersion: '1.0', deviceId: 'dev-1', deviceToken: 'tok_0123456789abcdef', tokenId: 'tk-1', issuedAt: 1 }
    assert.equal(PairResultSchema.parse(base).scope, undefined)
    assert.equal(PairResultSchema.parse({ ...base, scope: 'read' }).scope, 'read')
    assert.equal(PairResultSchema.safeParse({ ...base, scope: 'nope' }).success, false)
  })
})
