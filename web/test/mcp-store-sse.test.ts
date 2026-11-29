import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const loadTs = async <T = Record<string, unknown>>(rel: string, banner?: string): Promise<T> => {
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
    ...(banner ? { banner: { js: banner } } : {}),
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const flush = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms))

function makeFakeSource(url: string) {
  const listeners = new Map<string, ((ev: { data?: string; lastEventId?: string }) => void)[]>()
  return {
    url,
    closed: false,
    onopen: null as ((ev: unknown) => void) | null,
    onerror: null as ((ev: unknown) => void) | null,
    addEventListener(type: string, cb: (ev: { data?: string; lastEventId?: string }) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), cb])
    },
    emit(type: string, payload: unknown, lastEventId = '') {
      const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
      for (const cb of listeners.get(type) ?? []) cb({ data, lastEventId })
    },
    close() { this.closed = true },
  }
}

function sampleServer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'srv_1',
    slug: 'linear',
    name: 'Linear',
    enabled: true,
    transport: 'streamable-http',
    url: 'https://mcp.linear.app/mcp',
    args: [],
    authType: 'oauth2',
    authConfig: { oauthMode: 'auto' },
    credentials: {
      hasApiKey: false,
      hasBearerToken: false,
      headers: [],
      env: [],
      hasClientSecret: false,
      hasAccessToken: false,
      hasRefreshToken: false,
    },
    authStatus: 'unconfigured',
    connectionStatus: 'unknown',
    cachedTools: [],
    version: 1,
    createdAt: 1000,
    updatedAt: 1000,
    toolCount: 0,
    bindingCount: 0,
    ...overrides,
  }
}

test('createMcpStore handles conflicts, OAuth lifecycle, bindings, debounced SSE refresh, and hub reset', async () => {
  const { createMcpStore } = await loadTs<typeof import('../src/features/mcp/mcpStore.ts')>('../src/features/mcp/mcpStore.ts')
  const { ApiError } = await loadTs<typeof import('../src/lib/api/client.ts')>('../src/lib/api/client.ts')

  let live = true
  let hk = 'hub_a'
  let listCalls = 0
  let getCalls = 0
  let botBindCalls = 0
  let serverView = sampleServer()
  let bindings = [{ serverId: 'srv_1', agentId: 'chief', enabled: true, allowedTools: null, createdAt: 1, updatedAt: 1 }]

  const fakeApi = {
    async list() { listCalls++; return [sampleServer({ ...serverView, bindingCount: bindings.length })] as never },
    async get(id: string) { getCalls++; assert.equal(id, 'srv_1'); return { server: serverView, bindings } as never },
    async create(input: unknown) { void input; return serverView as never },
    async patch(_id: string, input: { version: number; name?: string }) {
      if (input.version === 1) {
        throw new ApiError('E_CONFLICT', 'stale', 409, { reason: 'mcp_server_stale', expectedVersion: 2, gotVersion: 1 })
      }
      serverView = sampleServer({ ...serverView, version: 3, ...(input.name ? { name: input.name } : {}) })
      return serverView as never
    },
    async remove() { return { ok: true, deleted: true } },
    async parse() { return { servers: [], warnings: [] } },
    async test() {
      throw new ApiError('E_DEVICE_AMBIGUOUS', 'ambiguous', 409, {
        candidates: [{ deviceId: 'dev_1', deviceName: 'Laptop' }, { deviceId: 'dev_2', deviceName: 'Desktop' }],
      })
    },
    async startOAuth() {
      return { flowId: 'fl_42', authorizationUrl: 'https://auth.linear.app/authorize?x=1', redirectUri: 'https://hub/cb', expiresAt: Date.now() + 60_000 }
    },
    async waitOAuth(_id: string, flowId: string) {
      serverView = sampleServer({ ...serverView, authStatus: 'authorized', credentials: { ...serverView.credentials, hasAccessToken: true } })
      return { flowId, serverId: 'srv_1', status: 'completed' as const, authStatus: 'authorized' as const }
    },
    async finishOAuth(_id: string, flowId: string) {
      return { ok: true, serverId: 'srv_1', flowId, authStatus: 'authorized' as const }
    },
    async signOutOAuth() {
      serverView = sampleServer({ ...serverView, authStatus: 'signed_out' })
      return { ok: true as const, serverId: 'srv_1', authStatus: 'signed_out' as const }
    },
    async listBindingsForServer() { return bindings as never },
    async upsertBinding(serverId: string, agentId: string, body?: { enabled?: boolean; allowedTools?: string[] | null }) {
      const b = { serverId, agentId, enabled: body?.enabled ?? true, allowedTools: body?.allowedTools ?? null, createdAt: 1, updatedAt: 2 }
      bindings = [...bindings.filter((x) => x.agentId !== agentId), b]
      return b as never
    },
    async deleteBinding(_serverId: string, agentId: string) {
      bindings = bindings.filter((x) => x.agentId !== agentId)
      return { ok: true, deleted: true }
    },
    async listBindingsForAgent(agentId: string) {
      botBindCalls++
      return bindings.filter((b) => b.agentId === agentId).map((b) => ({ ...b, server: serverView })) as never
    },
    async upsertBotBinding() { throw new Error('unused') },
    async deleteBotBinding() { throw new Error('unused') },
    async listEligibleAgents() {
      return [{ id: 'chief', uiId: 'dev_1:chief', name: 'Anywhere', kind: 'super' as const, deviceId: 'dev_1', online: true }]
    },
  }

  const store = createMcpStore({
    api: fakeApi as never,
    isLive: () => live,
    getHubKey: () => hk,
    debounceMs: 25,
  })

  await store.getState().refreshServers()
  await store.getState().refreshServer('srv_1')
  await store.getState().refreshBotBindings('chief')
  assert.equal(store.getState().servers.length, 1)
  assert.equal(store.getState().detailsById['srv_1']?.bindings.length, 1)

  // 409 mcp_server_stale records conflict state
  await assert.rejects(() => store.getState().patchServer('srv_1', { version: 1, name: 'Linear 2' }))
  assert.equal(store.getState().conflictByServer['srv_1']?.reason, 'mcp_server_stale')
  assert.equal(store.getState().conflictByServer['srv_1']?.expectedVersion, 2)

  // Succeeding patch clears conflict
  await store.getState().patchServer('srv_1', { version: 2, name: 'Linear 2' })
  assert.equal(store.getState().conflictByServer['srv_1'], undefined)
  assert.equal(store.getState().detailsById['srv_1']?.server.name, 'Linear 2')

  // Ambiguous device on testServer populates ambiguousDevicesById
  await assert.rejects(() => store.getState().testServer('srv_1'))
  assert.equal(store.getState().ambiguousDevicesById['srv_1']?.length, 2)

  // OAuth flow: start -> postMessage ignores wrong flowId -> matching postMessage completes -> signout resets
  await store.getState().startOAuthFlow('srv_1')
  assert.equal(store.getState().oauthFlowsByServer['srv_1']?.status, 'waiting')
  assert.equal(store.getState().handleOAuthPostMessage({ type: 'other', flowId: 'fl_42', ok: true }), false)
  assert.equal(store.getState().handleOAuthPostMessage({ type: 'anywhereai:mcp-oauth', flowId: 'fl_wrong', serverId: 'srv_1', ok: true }), false)
  assert.equal(store.getState().handleOAuthPostMessage({ type: 'anywhereai:mcp-oauth', flowId: 'fl_42', serverId: 'srv_1', ok: true }), true)
  assert.equal(store.getState().oauthFlowsByServer['srv_1']?.status, 'completed')

  await store.getState().signOutOAuth('srv_1')
  assert.equal(store.getState().detailsById['srv_1']?.server.authStatus, 'signed_out')

  // Debounced SSE applyMcpChanged coalesces bursts into 1 batch
  const beforeList = listCalls
  const beforeGet = getCalls
  const beforeBot = botBindCalls
  store.getState().applyMcpChanged({ type: 'mcp_changed', serverId: 'srv_1', agentId: 'chief', action: 'binding_changed' })
  store.getState().applyMcpChanged({ type: 'mcp_changed', serverId: 'srv_1', agentId: 'chief', action: 'updated' })
  store.getState().applyMcpChanged({ type: 'mcp_changed', serverId: 'srv_1', action: 'tested' })
  await flush(50)
  assert.equal(listCalls - beforeList, 1)
  assert.equal(getCalls - beforeGet, 1)
  assert.equal(botBindCalls - beforeBot, 1)

  // Hub change reset clears everything
  hk = 'hub_b'
  live = false
  store.getState().reset(hk)
  assert.equal(store.getState().hubKey, 'hub_b')
  assert.equal(store.getState().servers.length, 0)
  assert.deepEqual(store.getState().detailsById, {})
  assert.deepEqual(store.getState().oauthFlowsByServer, {})
})

test('ClientEventStream dispatches mcp_changed frames without dropping missing sessionId', async () => {
  const origWin = globalThis.window
  const mem = new Map<string, string>()
  try {
    mem.set('aa.hub', JSON.stringify({ url: 'http://hub.test', token: 'tok-mcp' }))
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      aaSecrets: { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: string) => mem.set(k, v), remove: (k: string) => mem.delete(k) },
    } as unknown as Window & typeof globalThis

    const { ClientEventStream } = await loadTs<typeof import('../src/lib/api/clientStream.ts')>(
      '../src/lib/api/clientStream.ts',
      '/* test-mcp-sse */',
    )

    let src: ReturnType<typeof makeFakeSource> | null = null
    const stream = new ClientEventStream({
      openSse: async (url) => {
        src = makeFakeSource(url)
        return { ok: true, status: 200, source: src, close: () => src?.close() }
      },
    })

    const received: unknown[] = []
    stream.subscribeMcpChanged((ev) => received.push(ev))
    stream.start()
    await flush()

    assert.ok(src)
    src.emit('mcp_changed', { type: 'mcp_changed', serverId: 'srv_1', agentId: 'chief', action: 'binding_changed', at: 1234 }, '88')
    await flush()

    assert.equal(stream.cursor, '88')
    assert.equal(received.length, 1)
    assert.deepEqual(received[0], {
      type: 'mcp_changed',
      serverId: 'srv_1',
      agentId: 'chief',
      action: 'binding_changed',
      at: 1234,
    })

    stream.stop()
  } finally {
    globalThis.window = origWin
  }
})
