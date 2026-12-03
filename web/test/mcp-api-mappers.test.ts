import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const loadTs = async <T = Record<string, unknown>>(rel: string, opts?: { banner?: string }): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    alias: { zod: resolve(here, '../node_modules/zod') },
    define: { 'import.meta.env': '{}' },
    ...(opts?.banner ? { banner: { js: opts.banner } } : {}),
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

test('MCP pure helpers in web match @anywhereai/protocol contracts exactly', async () => {
  const proto = await loadTs<typeof import('../../packages/protocol/src/mcp.ts')>('../../packages/protocol/src/mcp.ts')
  const webMcp = await loadTs<typeof import('../src/lib/api/mcp.ts')>('../src/lib/api/mcp.ts')

  // 1. Eligibility predicate cross-check
  const cases = [
    { agent: { id: 'chief', kind: 'super', name: 'Anywhere' }, opts: undefined },
    { agent: { id: 'ag_user1', kind: 'server-bot', name: 'Researcher' }, opts: undefined },
    { agent: { id: 'ag_monitor', kind: 'server-bot', name: 'Monitor' }, opts: undefined },
    { agent: { id: 'ag_reporter', kind: 'server-bot', name: 'Reporter' }, opts: undefined },
    { agent: { id: 'ag_custom_mon', kind: 'server-bot', name: 'CustomMon' }, opts: { monitorId: 'ag_custom_mon' } },
    { agent: { id: 'ag_x', kind: 'server-bot', name: '信息源Bot' }, opts: undefined },
    { agent: { id: 'ag_y', kind: 'server-bot', name: '简报Bot' }, opts: undefined },
    { agent: { id: 'ag_x_legacy', kind: 'server-bot', name: '监控员' }, opts: undefined },
    { agent: { id: 'ag_y_legacy', kind: 'server-bot', name: '报告员' }, opts: undefined },
    { agent: { id: 'ag_proj', kind: 'server-bot', name: 'ProjBot', projectId: 'proj_1' }, opts: undefined },
    { agent: { id: 'ag_proj2', kind: 'server-bot', name: 'Proj2', role: 'project-bot' }, opts: undefined },
    { agent: { id: 'ag_proj3', kind: 'server-bot', name: 'Proj3', role: '项目管家' }, opts: undefined },
    { agent: { id: 'claude', kind: 'cli', name: 'Claude Code' }, opts: undefined },
    { agent: { id: 'devbot', kind: 'device-bot', name: 'Device Bot' }, opts: undefined },
    { agent: { id: 'ext1', kind: 'external', name: 'External' }, opts: undefined },
  ]
  for (const c of cases) {
    assert.equal(
      webMcp.isMcpEligibleBot(c.agent, c.opts),
      proto.isSuperAgentEligibleForMcp(c.agent, c.opts),
      `eligibility mismatch for ${JSON.stringify(c)}`,
    )
  }

  // 2. Slug validation cross-check
  for (const slug of ['github', 'my_mcp-1', 'anywhere', 'AnyWhere', '', '-bad', 'a'.repeat(33), 'bad slug']) {
    const w = webMcp.validateMcpSlug(slug)
    const p = proto.validateMcpServerSlug(slug)
    assert.equal(w.ok, p.ok, `slug ok mismatch for "${slug}"`)
    if (!w.ok && !p.ok) assert.equal(w.reason, p.reason, `slug reason mismatch for "${slug}"`)
  }

  // 3. URL origin normalization cross-check
  for (const u of [
    'https://API.Example.COM:443/mcp/v1',
    'http://localhost:80/sse',
    'https://mcp.example.com:8443/mcp',
    'http://[::1]:8080/mcp',
  ]) {
    assert.equal(webMcp.normalizeMcpUrlOrigin(u), proto.normalizeMcpUrlOrigin(u), `origin mismatch for ${u}`)
  }
  assert.throws(() => webMcp.normalizeMcpUrlOrigin('https://user:pass@example.com/mcp'))
  assert.throws(() => webMcp.normalizeMcpUrlOrigin('ftp://example.com/mcp'))

  // 4. publicMcpToolName cross-check
  for (const [slug, rawName] of [
    ['github', 'list_issues'],
    ['my-srv', 'search.docs/v2'],
    ['long_server_slug_12345', 'very_long_tool_name_exceeding_sixty_four_characters_total_length_here'],
  ] as const) {
    assert.equal(webMcp.publicMcpToolName(slug, rawName), proto.publicMcpToolName(slug, rawName))
  }
})

test('mapMcpEligibleAgents & mcpWireAgentId preserve raw agentId, include Project Bots, and exclude built-ins/CLIs', async () => {
  const mappers = await loadTs<typeof import('../src/lib/api/mappers.ts')>('../src/lib/api/mappers.ts')
  assert.equal(mappers.mcpWireAgentId({ id: 'dev_1:ag_bot_9', deviceId: 'dev_1' }), 'ag_bot_9')
  assert.equal(mappers.mcpWireAgentId({ id: 'chief', deviceId: null }), 'chief')

  const mapped = mappers.mapMcpEligibleAgents(
    [
      { agent: { id: 'ag_bot_2', kind: 'server-bot', name: 'Zebra Bot', deviceId: 'dev_1', deviceName: 'Mac', deviceOnline: true }, sessionId: 'se_2' },
      { agent: { id: 'chief', kind: 'super', name: 'Anywhere', deviceId: 'dev_1', deviceName: 'Mac', deviceOnline: true }, sessionId: 'se_1' },
      { agent: { id: 'ag_monitor', kind: 'server-bot', name: '监控员', deviceId: 'dev_1', deviceOnline: true } },
      { agent: { id: 'ag_reporter', kind: 'server-bot', name: '报告员', deviceId: 'dev_1', deviceOnline: true } },
      { agent: { id: 'ag_proj', kind: 'server-bot', name: 'Project Keeper', deviceId: 'dev_1', projectId: 'proj_1' }, projectId: 'proj_1' },
      { agent: { id: 'ag_custom_mon', kind: 'server-bot', name: 'MyMonitor', deviceId: 'dev_1' } },
      { agent: { id: 'claude', kind: 'cli', name: 'Claude', deviceId: 'dev_1' } },
    ],
    'ag_custom_mon',
  )

  assert.equal(mapped.length, 3)
  assert.equal(mapped[0]!.id, 'chief')
  assert.equal(mapped[0]!.uiId, 'dev_1:chief')
  assert.equal(mapped[1]!.id, 'ag_bot_2')
  assert.equal(mapped[1]!.uiId, 'dev_1:ag_bot_2')
  assert.equal(mapped[2]!.id, 'ag_proj')
  assert.equal(mapped[2]!.uiId, 'dev_1:ag_proj')
  assert.equal(mapped[2]!.projectId, 'proj_1')
})

test('mcpApi wraps endpoints, timeouts, waitOAuth retries:0, and propagates ApiError details to errText', async () => {
  const { HubClient, isApiError } = await loadTs<typeof import('../src/lib/api/client.ts')>('../src/lib/api/client.ts')
  const { createMcpApi } = await loadTs<typeof import('../src/lib/api/mcp.ts')>('../src/lib/api/mcp.ts')
  const { errText } = await loadTs<typeof import('../src/features/live/errors.ts')>('../src/features/live/errors.ts')
  const { default: enLive } = await loadTs<{ default: Record<string, string> }>('../src/i18n/en/live.ts')
  const { default: zhLive } = await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/live.ts')

  const calls: { url: string; method: string; body?: string }[] = []
  let nextResponse: { status: number; json: unknown } = { status: 200, json: { servers: [] } }

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    calls.push({ url, method: init?.method ?? 'GET', ...(typeof init?.body === 'string' ? { body: init.body } : {}) })
    return new Response(JSON.stringify(nextResponse.json), {
      status: nextResponse.status,
      headers: { 'content-type': 'application/json' },
    })
  }

  const client = new HubClient({
    hub: () => ({ url: 'http://hub.local', token: 'tok_test' }),
    fetch: fakeFetch,
    sleep: async () => {},
  })
  const api = createMcpApi(client)

  nextResponse = { status: 200, json: { servers: [{ id: 'srv_1', slug: 'gh', name: 'GitHub', toolCount: 2, bindingCount: 1 }] } }
  const list = await api.list()
  assert.equal(list.length, 1)
  assert.equal(calls[0]!.url, 'http://hub.local/api/v1/mcp-servers')

  // waitOAuth clamps query timeoutMs and disables retries (500 should NOT retry 3 times)
  let waitAttempts = 0
  const waitClient = new HubClient({
    hub: () => ({ url: 'http://hub.local', token: 'tok_test' }),
    fetch: async (input) => {
      waitAttempts++
      const url = typeof input === 'string' ? input : input.toString()
      assert.ok(url.includes('flowId=fl_1'))
      assert.ok(url.includes('timeoutMs=10000'))
      return new Response(JSON.stringify({ error: { code: 'E_INTERNAL', message: 'boom' } }), { status: 500 })
    },
    sleep: async () => {},
  })
  await assert.rejects(() => createMcpApi(waitClient).waitOAuth('srv_1', 'fl_1', 10_000), (e) => isApiError(e))
  assert.equal(waitAttempts, 1, 'waitOAuth must pass retries: 0')

  // Verify 409 / 403 / 400 details map cleanly via errText in both en and zh
  const errorCases: { status: number; code: string; details?: Record<string, unknown> }[] = [
    { status: 409, code: 'E_CONFLICT', details: { reason: 'mcp_server_stale', expectedVersion: 3, gotVersion: 2 } },
    { status: 409, code: 'E_CONFLICT', details: { reason: 'destination_changed', field: 'url' } },
    { status: 409, code: 'E_CONFLICT', details: { reason: 'saved_value_missing', key: 'TOKEN' } },
    { status: 409, code: 'E_CONFLICT', details: { reason: 'reserved_slug' } },
    { status: 409, code: 'E_CONFLICT', details: { reason: 'duplicate_slug' } },
    { status: 409, code: 'E_CONFLICT', details: { reason: 'duplicate_mcp_tool', publicName: 'mcp__gh__search' } },
    { status: 409, code: 'E_DEVICE_AMBIGUOUS', details: { candidates: [{ deviceId: 'd1', deviceName: 'Mac' }] } },
    { status: 400, code: 'E_CONNECTOR_CONFIG' },
    { status: 403, code: 'E_FORBIDDEN' },
    { status: 404, code: 'E_NO_AGENT' },
    { status: 501, code: 'E_UNSUPPORTED_METHOD' },
  ]

  const makeT = (dict: Record<string, string>) => (k: string, vars?: Record<string, string | number>) => {
    let v = dict[k] ?? k
    if (vars) for (const [vk, vv] of Object.entries(vars)) v = v.replaceAll(`{${vk}}`, String(vv))
    return v
  }
  const tEn = makeT(enLive)
  const tZh = makeT(zhLive)

  for (const ec of errorCases) {
    nextResponse = { status: ec.status, json: { error: { code: ec.code, message: ec.code, details: ec.details } } }
    let caught: unknown
    try {
      await api.patch('srv_1', { version: 1 })
    } catch (e) {
      caught = e
    }
    assert.ok(isApiError(caught))
    const msgEn = errText(tEn, caught.code, caught.details)
    const msgZh = errText(tZh, caught.code, caught.details)
    assert.ok(!msgEn.includes('Request failed ('), `unexpected generic fallback in en for ${ec.code}:${JSON.stringify(ec.details)}`)
    assert.ok(!msgZh.includes('操作失败（'), `unexpected generic fallback in zh for ${ec.code}:${JSON.stringify(ec.details)}`)
  }
})
