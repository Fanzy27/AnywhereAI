/**
 * Adversarial regression tests for Area 5:
 * MCP Settings & mcpStore concurrency, bindingCount accuracy, SSE deleted-server race,
 * overlapping refresh stale-overwrite prevention, hub-switch isolation, and secret masking.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))

async function loadBundledTs<T = Record<string, unknown>>(rel: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(here, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    alias: { zod: resolve(here, '../node_modules/zod') },
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const flush = (ms = 30) => new Promise<void>((r) => setTimeout(r, ms))

function deferred<T>() {
  let resolveFn!: (v: T) => void
  let rejectFn!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolveFn = res; rejectFn = rej })
  return { promise, resolve: resolveFn, reject: rejectFn }
}

function sampleServer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'srv_1',
    slug: 'github',
    name: 'GitHub',
    enabled: true,
    transport: 'streamable-http',
    url: 'https://mcp.example.com/github',
    args: [],
    authType: 'bearer',
    authConfig: {},
    credentials: {
      hasApiKey: false,
      hasBearerToken: true,
      headers: [],
      env: [],
      hasClientSecret: false,
      hasAccessToken: false,
      hasRefreshToken: false,
    },
    authStatus: 'configured',
    connectionStatus: 'ok',
    cachedTools: [{ name: 'list_issues' }, { name: 'create_issue' }],
    version: 1,
    createdAt: 1000,
    updatedAt: 1000,
    toolCount: 2,
    bindingCount: 1,
    ...overrides,
  }
}

test('mcpStore: upsertBinding & deleteBinding preserve exact bindingCount without detailsById loaded', async () => {
  const { createMcpStore } = await loadBundledTs<typeof import('../src/features/mcp/mcpStore.ts')>('../src/features/mcp/mcpStore.ts')

  const srv = sampleServer({ id: 'srv_1', bindingCount: 1 })
  let currentBinding = { serverId: 'srv_1', agentId: 'chief', enabled: true, allowedTools: null as string[] | null, createdAt: 1, updatedAt: 1 }

  const fakeApi = {
    async list() { return [srv] as never },
    async get() { throw new Error('details should stay unloaded in this test') },
    async listBindingsForAgent() { return [{ ...currentBinding, server: srv }] as never },
    async upsertBinding(serverId: string, agentId: string, body?: { enabled?: boolean; allowedTools?: string[] | null }) {
      currentBinding = {
        serverId,
        agentId,
        enabled: body?.enabled ?? true,
        allowedTools: body?.allowedTools ?? null,
        createdAt: 1,
        updatedAt: Date.now(),
      }
      return currentBinding as never
    },
    async deleteBinding() { return { ok: true, deleted: true } },
  }

  const store = createMcpStore({ api: fakeApi as never, isLive: () => true, getHubKey: () => 'hub_1', debounceMs: 10 })
  await store.getState().refreshServers()
  await store.getState().refreshBotBindings('chief')
  assert.equal(store.getState().servers[0]?.bindingCount, 1)

  // Updating allowedTools on an ALREADY-enabled binding must NOT double-increment bindingCount!
  await store.getState().upsertBinding('srv_1', 'chief', { enabled: true, allowedTools: ['list_issues'] })
  assert.equal(store.getState().servers[0]?.bindingCount, 1, 'updating allowedTools on enabled binding must keep bindingCount=1')

  // Disabling an enabled binding must decrement bindingCount to 0!
  await store.getState().upsertBinding('srv_1', 'chief', { enabled: false, allowedTools: ['list_issues'] })
  assert.equal(store.getState().servers[0]?.bindingCount, 0, 'disabling enabled binding must decrement bindingCount to 0')

  // Deleting an already-disabled binding must keep bindingCount=0 (never underflow or subtract from other enabled bindings)!
  store.setState((s) => ({ servers: s.servers.map((x) => ({ ...x, bindingCount: 2 })) }))
  await store.getState().deleteBinding('srv_1', 'chief')
  assert.equal(store.getState().servers[0]?.bindingCount, 2, 'deleting a disabled binding must NOT decrement active bindingCount')
})

test('mcpStore: SSE deleted event cancels queued pendingServerIds refresh and purges deleted server state immediately', async () => {
  const { createMcpStore } = await loadBundledTs<typeof import('../src/features/mcp/mcpStore.ts')>('../src/features/mcp/mcpStore.ts')

  const srv1 = sampleServer({ id: 'srv_1' })
  const srv2 = sampleServer({ id: 'srv_2', slug: 'slack', name: 'Slack' })
  let listServers = [srv1, srv2]
  const getIds: string[] = []

  const fakeApi = {
    async list() { return listServers as never },
    async get(id: string) {
      getIds.push(id)
      const found = listServers.find((x) => x.id === id)
      if (!found) throw new Error('404 not found')
      return { server: found, bindings: [] } as never
    },
    async listBindingsForAgent() {
      return listServers.map((s) => ({ serverId: s.id, agentId: 'chief', enabled: true, allowedTools: null, createdAt: 1, updatedAt: 1, server: s })) as never
    },
  }

  const store = createMcpStore({ api: fakeApi as never, isLive: () => true, getHubKey: () => 'hub_1', debounceMs: 25 })
  await store.getState().refreshServers()
  await store.getState().refreshServer('srv_1')
  await store.getState().refreshBotBindings('chief')
  getIds.length = 0

  // First an 'updated' event queues srv_1 in pendingServerIds, then 'deleted' arrives in the SAME debounce window
  listServers = [srv2]
  store.getState().applyMcpChanged({ type: 'mcp_changed', serverId: 'srv_1', action: 'updated' })
  store.getState().applyMcpChanged({ type: 'mcp_changed', serverId: 'srv_1', action: 'deleted' })

  // Immediately purged from servers list, detailsById, and botBindingsByAgent
  assert.deepEqual(store.getState().servers.map((s) => s.id), ['srv_2'], 'deleted server must be removed from servers immediately')
  assert.equal(store.getState().detailsById['srv_1'], undefined)
  assert.deepEqual(store.getState().botBindingsByAgent['chief']?.map((r) => r.serverId), ['srv_2'])

  await flush(60)
  assert.deepEqual(getIds, [], 'deleted server must be removed from pendingServerIds so no doomed 404 GET runs')
})

test('mcpStore: out-of-order overlapping refreshServers responses cannot overwrite newer data, and hub switch drops in-flight mutations', async () => {
  const { createMcpStore } = await loadBundledTs<typeof import('../src/features/mcp/mcpStore.ts')>('../src/features/mcp/mcpStore.ts')

  const slowList = deferred<unknown[]>()
  const fastList = deferred<unknown[]>()
  const slowTest = deferred<unknown>()
  let listCount = 0
  let hk = 'hub_a'

  const fakeApi = {
    list() {
      listCount++
      return (listCount === 1 ? slowList.promise : fastList.promise) as never
    },
    test() {
      return slowTest.promise as never
    },
  }

  const store = createMcpStore({ api: fakeApi as never, isLive: () => true, getHubKey: () => hk, debounceMs: 10 })

  // Start request #1 (slow), then request #2 (fast)
  const p1 = store.getState().refreshServers()
  const p2 = store.getState().refreshServers()

  fastList.resolve([sampleServer({ id: 'srv_new', name: 'Fresh' })])
  await p2
  assert.equal(store.getState().servers[0]?.id, 'srv_new')

  // Now slow request #1 resolves with stale data -> MUST NOT overwrite Fresh!
  slowList.resolve([sampleServer({ id: 'srv_stale', name: 'Stale' })])
  await p1
  assert.equal(store.getState().servers[0]?.id, 'srv_new', 'stale overlapping refreshServers must never clobber fresher list')

  // Start testServer on hub_a, then switch to hub_b before it resolves
  const testP = store.getState().testServer('srv_new')
  hk = 'hub_b'
  store.getState().reset(hk)
  slowTest.resolve({ ok: true, status: 'ok', tools: [], server: sampleServer({ id: 'srv_new' }) })
  await testP
  assert.equal(store.getState().testResultsById['srv_new'], undefined, 'in-flight testServer from hub_a must not leak into hub_b')
  assert.equal(store.getState().servers.length, 0, 'in-flight testServer from hub_a must not repopulate servers in hub_b')
})

test('McpServers page guards stale deleted selection and busy row toggle', () => {
  const pageSrc = readFileSync(new URL('../src/pages/settings/McpServers.tsx', import.meta.url), 'utf8')
  assert.match(pageSrc, /aria-busy=\{togglingId === srv\.id/, 'McpServers switch wrapper indicates busy state while toggling')
  assert.match(pageSrc, /setSelectedId\(null\)/, 'McpServers recovers when selected server is deleted')
})
