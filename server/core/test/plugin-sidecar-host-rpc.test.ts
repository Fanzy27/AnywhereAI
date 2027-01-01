/**
 * Zero-Postgres Real Child-Process Integration Suite for the Unified Plugin Framework (`0.2.0`).
 *
 * Exercises REAL spawned Node sidecar processes against REAL Core kernel services:
 *  - `SidecarHostManager` full-duplex stdio JSON-RPC 2.0 Host RPC bridge (`AA_PLUGIN_HOST_BRIDGE=1`)
 *  - `PluginStorageService` (KV / Collections / Blobs + Range + disk persistence)
 *  - `CapabilityRegistry` (third-party `capabilities.provides` + reverse `host.capabilities.has/invoke`)
 *  - `WidgetSummaryService` (third-party `mobileWidgets` -> `widget.summary` with sanitization)
 *  - `PluginSchedulerService` (`scheduledJobs` -> `scheduler.run` + teardown on disable)
 *  - `compilePromptAsync` (`builderMethod` -> `prompt.build` + `<plugin_instructions>` wrapping + sensitive gate)
 *  - `@anywhereai/plugin-sdk` `definePlugin` + `runStdioSidecar` full-duplex round-trip
 *  - Upgraded `plugins/community-literature/sidecar.mjs` durable collection persistence across restart
 *  - Upgraded `plugins/community-git-worktree/sidecar.mjs` real `host.workspaces.*` & `host.device.callVerb` RPC
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Db } from '../src/db/pool.ts'
import {
  CapabilityRegistry,
  PluginSchedulerService,
  PluginStorageService,
  SidecarHostManager,
  WidgetSummaryService,
  type InstalledPluginRecord,
  type PluginManifest,
} from '../src/kernel/plugins/index.ts'
import { compilePromptAsync } from '../src/kernel/prompt-compiler.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)))

/** Minimal in-memory SQL mock implementing ONLY the 4 plugin storage/placement tables for deterministic child-process E2E tests. */
function createInMemoryPluginDb(): Db {
  const placements = new Map<string, Record<string, unknown>>()
  const kv = new Map<string, { plugin_id: string; key: string; value_json: unknown; sensitivity: string; updated_at: number }>()
  const collections = new Map<string, { plugin_id: string; collection: string; doc_id: string; doc_json: Record<string, unknown>; sensitivity: string; created_at: number; updated_at: number }>()
  const blobs = new Map<string, { plugin_id: string; blob_id: string; mime_type: string; size_bytes: number; sha256: string; storage_rel_path: string; sensitivity: string; meta_json: Record<string, unknown>; created_at: number }>()

  const query = async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> => {
    const q = sql.replace(/\s+/g, ' ').trim()
    // plugin_placements
    if (q.startsWith('SELECT * FROM plugin_placements WHERE plugin_id = $1')) {
      const row = placements.get(String(params[0]))
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO plugin_placements')) {
      const pid = String(params[0])
      const prev = placements.get(pid)
      const row: Record<string, unknown> = {
        plugin_id: pid,
        state_scope: params[1],
        placement_mode: params[2],
        host_device_id: params[3] ?? null,
        endpoint: params[4] ?? null,
        status: prev?.['status'] ?? 'stopped',
        last_seen_at: prev?.['last_seen_at'] ?? null,
        suspended_until: prev?.['suspended_until'] ?? null,
        suspend_reason: prev?.['suspend_reason'] ?? null,
        crash_timestamps_json: prev?.['crash_timestamps_json'] ?? [],
        local_exec_confirmed_at: params[5] ?? null,
        local_exec_confirmed_by: params[6] ?? null,
        meta_json: typeof params[7] === 'string' ? JSON.parse(params[7]) : (params[7] ?? {}),
        created_at: prev?.['created_at'] ?? params[8],
        updated_at: params[8],
      }
      placements.set(pid, row)
      return { rows: [row], rowCount: 1 }
    }
    if (q.startsWith('UPDATE plugin_placements SET status = $2')) {
      const pid = String(params[0])
      const prev = placements.get(pid)
      if (!prev) return { rows: [], rowCount: 0 }
      prev['status'] = params[1]
      if (params[2] !== null) prev['last_seen_at'] = params[2]
      if (params[3] === true) prev['suspend_reason'] = params[4]
      if (params[5] === true) prev['suspended_until'] = params[6]
      if (params[7] !== null) prev['crash_timestamps_json'] = JSON.parse(String(params[7]))
      if (params[8] !== null) prev['endpoint'] = params[8]
      prev['updated_at'] = params[9]
      return { rows: [prev], rowCount: 1 }
    }
    // plugin_kv_store
    if (q.includes('FROM plugin_kv_store WHERE plugin_id = $1 AND key = $2')) {
      const hit = kv.get(`${params[0]}::${params[1]}`)
      return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO plugin_kv_store')) {
      const row = {
        plugin_id: String(params[0]),
        key: String(params[1]),
        value_json: JSON.parse(String(params[2])),
        sensitivity: String(params[3]),
        updated_at: Number(params[4]),
      }
      kv.set(`${row.plugin_id}::${row.key}`, row)
      return { rows: [row], rowCount: 1 }
    }
    if (q.startsWith('DELETE FROM plugin_kv_store WHERE plugin_id = $1 AND key = $2')) {
      const del = kv.delete(`${params[0]}::${params[1]}`)
      return { rows: [], rowCount: del ? 1 : 0 }
    }
    if (q.includes('FROM plugin_kv_store WHERE plugin_id = $1')) {
      const pid = String(params[0])
      const items = [...kv.values()].filter((r) => r.plugin_id === pid)
      return { rows: items, rowCount: items.length }
    }
    // plugin_collections
    if (q.startsWith('INSERT INTO plugin_collections')) {
      const k = `${params[0]}::${params[1]}::${params[2]}`
      const prev = collections.get(k)
      const row = {
        plugin_id: String(params[0]),
        collection: String(params[1]),
        doc_id: String(params[2]),
        doc_json: JSON.parse(String(params[3])),
        sensitivity: String(params[4]),
        created_at: prev?.created_at ?? Number(params[5]),
        updated_at: Number(params[5]),
      }
      collections.set(k, row)
      return { rows: [row], rowCount: 1 }
    }
    if (q.includes('FROM plugin_collections WHERE plugin_id = $1 AND collection = $2 AND doc_id = $3')) {
      const hit = collections.get(`${params[0]}::${params[1]}::${params[2]}`)
      return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 }
    }
    if (q.startsWith('DELETE FROM plugin_collections WHERE plugin_id = $1 AND collection = $2 AND doc_id = $3')) {
      const del = collections.delete(`${params[0]}::${params[1]}::${params[2]}`)
      return { rows: [], rowCount: del ? 1 : 0 }
    }
    if (q.includes('FROM plugin_collections WHERE plugin_id = $1 AND collection = $2')) {
      const pid = String(params[0])
      const col = String(params[1])
      const items = [...collections.values()].filter((r) => r.plugin_id === pid && r.collection === col)
      return { rows: items, rowCount: items.length }
    }
    // plugin_blobs
    if (q.startsWith('INSERT INTO plugin_blobs')) {
      const row = {
        plugin_id: String(params[0]),
        blob_id: String(params[1]),
        mime_type: String(params[2]),
        size_bytes: Number(params[3]),
        sha256: String(params[4]),
        storage_rel_path: String(params[5]),
        sensitivity: String(params[6]),
        meta_json: JSON.parse(String(params[7])),
        created_at: Number(params[8]),
      }
      blobs.set(`${row.plugin_id}::${row.blob_id}`, row)
      return { rows: [row], rowCount: 1 }
    }
    if (q.includes('FROM plugin_blobs WHERE plugin_id = $1 AND blob_id = $2')) {
      const hit = blobs.get(`${params[0]}::${params[1]}`)
      return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 }
    }
    if (q.startsWith('DELETE FROM plugin_blobs WHERE plugin_id = $1 AND blob_id = $2')) {
      const del = blobs.delete(`${params[0]}::${params[1]}`)
      return { rows: [], rowCount: del ? 1 : 0 }
    }
    return { rows: [], rowCount: 0 }
  }

  return {
    query: query as unknown as Db['query'],
    tx: (async <T>(fn: (tx: Db) => Promise<T>) => fn({ query } as unknown as Db)) as unknown as Db['tx'],
  } as Db
}

describe('Sidecar Bidirectional Host RPC, SDK Runtime, Capabilities, Scheduler, Widgets, Dynamic Prompts & Flagship Sidecars', () => {
  test('SDK definePlugin + runStdioSidecar executes full bidirectional Host RPC (KV, Collections, Blobs, Capabilities, Snapshots, Notifications, Scheduler, Widgets, Dynamic Prompts, Config Update)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aa-sdk-rpc-e2e-'))
    const dataDir = join(tmpDir, 'data')
    const plugDir = join(tmpDir, 'sdk-plugin')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(plugDir, { recursive: true })

    const sdkSidecarPath = join(REPO_ROOT, 'packages/plugin-sdk/dist/index.js')
    const entryPath = join(plugDir, 'plugin.mjs')
    writeFileSync(
      entryPath,
      `import { definePlugin, runStdioSidecar } from ${JSON.stringify(sdkSidecarPath)}

const manifest = {
  id: 'community.sdk-full',
  slug: 'sdkfull',
  version: '1.0.0',
  pluginApiVersion: '1.0',
  displayName: { zh: 'SDK 完整插件', en: 'SDK Full Plugin' },
  description: { zh: '测试 SDK 全能力', en: 'Tests full SDK capabilities' },
  author: { name: 'Tester' },
  license: 'Apache-2.0',
  engines: { anywhereai: '>=0.2.0-0', protocolFeatures: ['plugins.v1'] },
  runtime: {
    core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio', command: process.execPath, args: [${JSON.stringify(entryPath)}] },
    web: { tier: 'sdui' },
  },
  permissions: ['storage:kv', 'storage:blobs', 'routes:http', 'scheduler:jobs', 'notifications:send', 'ai:inject:user-sessions'],
  capabilities: {
    provides: [{ id: 'sdkfull.calc', version: '1.0.0', methods: ['double'] }],
  },
  contributes: {
    ui: {
      mobileWidgets: [{ widgetId: 'sdkfull.summary', title: { zh: '摘要', en: 'Summary' }, refreshIntervalMin: 15, summaryMethod: 'getCards' }],
    },
    scheduledJobs: [{ id: 'tick', intervalMs: 60000, method: 'onTick', respectQuietHours: false }],
    prompts: [{ id: 'dyn', channel: 'static_system', priority: 100, tokenBudget: { maxTokens: 120, overflow: 'truncate' }, recommendedTargets: { scopes: ['workspace_sessions'] }, builderMethod: 'buildDyn' }],
    contextProviders: [{ id: 'status', mode: 'push_snapshot', cacheStrategy: 'hash_delta', minTaint: 'user_local', tokenBudget: { minTokens: 20, maxTokens: 200, truncationMode: 'tail_lines' }, recommendedTargets: { scopes: ['workspace_sessions'] } }],
    tools: [
      {
        name: 'run_all',
        description: 'Run all host APIs',
        inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
        tier: 'read',
        recommendedTargets: { scopes: ['workspace_sessions'] },
      },
    ],
  },
}

const plugin = definePlugin({
  manifest,
  tools: {
    async run_all(args, ctx) {
      await ctx.storage.kv.set('k1', { n: args.n })
      const gotKv = await ctx.storage.kv.get('k1')
      await ctx.storage.collections.put('items', 'i1', { label: 'hello', n: args.n })
      const colItems = await ctx.storage.collections.query('items')
      const blobPut = await ctx.storage.blobs.put(Buffer.from('SDKBlobBytes'), 'text/plain', { blobId: 'b1' })
      const blobGot = await ctx.storage.blobs.get('b1')
      const capAvail = ctx.capabilities.has('sdkfull.calc')
      const capVal = await ctx.capabilities.invoke('sdkfull.calc', 'double', { x: args.n })
      await ctx.snapshots.push('status', 'global', 'Snapshot n=' + args.n)
      const notif = await ctx.notifications.send({ title: 'Hello from SDK', body: 'n=' + args.n, severity: 'info' })
      return {
        ok: true,
        gotKv,
        colCount: colItems.length,
        blobText: blobGot?.data?.toString('utf8'),
        blobSha: blobPut.sha256,
        capAvail,
        capVal,
        notif,
        callerActor: ctx.call.callerActor,
        humanDecisionId: ctx.call.humanDecisionId,
      }
    },
  },
  routes: {
    'GET:items/:id': async (req, ctx) => {
      const saved = await ctx.storage.kv.get('k1')
      return { path: req.path, saved }
    },
  },
  capabilities: {
    'sdkfull.calc': {
      async double(payload, ctx) {
        return { doubled: Number(payload?.x || 0) * 2, actor: ctx.call.callerActor }
      },
    },
  },
  jobs: {
    async tick(_info, ctx) {
      await ctx.storage.kv.set('tick_ran', true)
      return { ok: true, ticked: true }
    },
  },
  promptBuilders: {
    async buildDyn(params, ctx) {
      return 'Dynamic SDK prompt lang=' + params.lang + ' tag=' + String(ctx.config.tag || 'init')
    },
  },
  mobileWidgets: {
    async getCards() {
      return [{ id: 'c1', title: 'SDK Card', sensitivity: 'public', deepLink: '#/p/sdkfull' }]
    },
  },
  sessionHooks: {
    async beforeOpen(params, ctx) {
      await ctx.storage.kv.set('hook_' + params.sessionId, params.options)
      return { ok: true }
    },
  },
  async onConfigUpdated(cfg, _patch, ctx) {
    await ctx.storage.kv.set('cfg_live', cfg)
  },
})

runStdioSidecar(plugin)
`,
      'utf8',
    )

    const db = createInMemoryPluginDb()
    const records = new Map<string, InstalledPluginRecord>()
    const pushedSnapshots: Array<Record<string, unknown>> = []
    const sentNotifications: Array<Record<string, unknown>> = []

    const storage = new PluginStorageService({
      db,
      dataDir,
      getPluginPermissions: (pid) => records.get(pid)?.manifest.permissions,
    })
    const capabilities = new CapabilityRegistry({
      isPluginEnabled: (pid) => Boolean(records.get(pid)?.enabled),
      isPluginOfficial: (pid) => records.get(pid)?.trustTier === 'official',
    })
    const widgets = new WidgetSummaryService({
      isPluginEnabled: (pid) => Boolean(records.get(pid)?.enabled),
      isPluginInstalled: (pid) => Boolean(records.get(pid)?.installed),
    })
    const sidecars = new SidecarHostManager({
      db,
      storage,
      getPlugin: (pid) => records.get(pid),
      hostBridge: {
        listActiveCapabilities: () => capabilities.listActive().map((c) => c.capabilityId),
        invokeCapability: (callerPluginId, capId, method, payload, ctx) =>
          capabilities.forPlugin(callerPluginId, {
            ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
            ...(ctx?.sessionPrivacy ? { sessionPrivacy: ctx.sessionPrivacy } : {}),
          }).invoke(capId, method, payload),
        pushSnapshot: async (input) => {
          pushedSnapshots.push(input)
          return { ok: true }
        },
        sendNotification: async (pluginId, input) => {
          sentNotifications.push({ pluginId, ...input })
          return { ok: true, id: sentNotifications.length }
        },
      },
    })

    const manifest: PluginManifest = {
      id: 'community.sdk-full',
      slug: 'sdkfull',
      version: '1.0.0',
      pluginApiVersion: '1.0',
      displayName: { zh: 'SDK 完整插件', en: 'SDK Full Plugin' },
      description: { zh: '测试 SDK 全能力', en: 'Tests full SDK capabilities' },
      author: { name: 'Tester' },
      license: 'Apache-2.0',
      engines: { anywhereai: '>=0.2.0-0', protocolFeatures: ['plugins.v1'] },
      runtime: {
        core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio', command: process.execPath, args: [entryPath] },
        web: { tier: 'sdui' },
      },
      permissions: ['storage:kv', 'storage:blobs', 'routes:http', 'scheduler:jobs', 'notifications:send', 'ai:inject:user-sessions'],
      capabilities: { provides: [{ id: 'sdkfull.calc', version: '1.0.0', methods: ['double'] }] },
      contributes: {
        ui: { mobileWidgets: [{ widgetId: 'sdkfull.summary', title: { zh: '摘要', en: 'Summary' }, refreshIntervalMin: 15, summaryMethod: 'getCards' }] },
        scheduledJobs: [{ id: 'tick', intervalMs: 60_000, method: 'onTick', respectQuietHours: false }],
        prompts: [{ id: 'dyn', channel: 'static_system', priority: 100, tokenBudget: { maxTokens: 120, overflow: 'truncate' }, recommendedTargets: { scopes: ['workspace_sessions'] }, builderMethod: 'buildDyn' }],
        contextProviders: [{ id: 'status', mode: 'push_snapshot', cacheStrategy: 'hash_delta', minTaint: 'user_local', tokenBudget: { minTokens: 20, maxTokens: 200, truncationMode: 'tail_lines' }, recommendedTargets: { scopes: ['workspace_sessions'] } }],
        tools: [{ name: 'run_all', description: 'Run all', inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }, tier: 'read', recommendedTargets: { scopes: ['workspace_sessions'] } }],
      },
    }

    records.set(manifest.id, {
      pluginId: manifest.id,
      slug: manifest.slug,
      version: manifest.version,
      trustTier: 'community_local',
      runtimeKind: 'out-of-proc-sidecar',
      builtin: false,
      installed: true,
      enabled: true,
      dataState: 'active',
      config: { tag: 'v1' },
      manifest,
      installedAt: Date.now(),
      updatedAt: Date.now(),
    })

    // Register sidecar declarative capability & mobileWidget (mirrors PluginManager.registerSidecarDeclarativeProviders)
    capabilities.register(manifest.id, manifest.capabilities!.provides![0]!, {
      double: (payload, ctx) => sidecars.callMethod(manifest.id, 'capabilities/invoke', {
        capabilityId: 'sdkfull.calc',
        method: 'double',
        payload,
        _verifiedContext: ctx,
      }),
    })
    widgets.registerProvider({
      widgetId: 'sdkfull.summary',
      pluginId: manifest.id,
      title: { zh: '摘要', en: 'Summary' },
      fetchCards: async ({ limit, includePrivate }) => {
        const res = (await sidecars.callMethod(manifest.id, 'widget.summary', {
          widgetId: 'sdkfull.summary',
          summaryMethod: 'getCards',
          limit,
          includePrivate,
        })) as { cards: Array<{ id: string; title: string; sensitivity: 'public'; deepLink: string }> }
        return res.cards
      },
    })

    try {
      await sidecars.configurePlacement(manifest.id, { stateScope: 'hub_singleton', placementMode: 'server-unit' })

      // 1. tools/call exercises full bidirectional Host RPC + verifiedContext forwarding
      const res = await sidecars.callTool(manifest.id, 'run_all', { n: 21 }, {
        callerActor: 'bot:session:ses_99',
        sessionId: 'ses_99',
        sessionPrivacy: 'normal',
        humanDecisionId: 'sac_42',
      })
      assert.equal(res['ok'], true)
      assert.deepEqual(res['gotKv'], { n: 21 })
      assert.equal(res['colCount'], 1)
      assert.equal(res['blobText'], 'SDKBlobBytes')
      assert.equal(res['capAvail'], true)
      assert.deepEqual(res['capVal'], { doubled: 42, actor: 'plugin:community.sdk-full' })
      assert.equal(res['callerActor'], 'bot:session:ses_99')
      assert.equal(res['humanDecisionId'], 'sac_42')
      assert.equal(pushedSnapshots.length, 1)
      assert.equal(sentNotifications.length, 1)
      assert.equal(sentNotifications[0]?.['title'], 'Hello from SDK')

      // Verify blob really landed in Core PluginStorageService on disk & DB
      const coreBlob = await storage.blobGet(manifest.id, 'b1')
      assert.equal(coreBlob?.data.toString('utf8'), 'SDKBlobBytes')

      // 2. `:param` HTTP route matching inside SDK sidecar
      const routeOut = (await sidecars.callMethod(manifest.id, 'http.handle', {
        method: 'GET',
        path: 'items/abc',
      })) as { path?: string; saved?: { n?: number } }
      assert.equal(routeOut.path, 'items/abc')
      assert.equal(routeOut.saved?.n, 21)

      // 3. Config update forwarded live -> affects dynamic `prompt.build` via `compilePromptAsync`
      await sidecars.notifyConfigUpdated(manifest.id, { tag: 'live-updated' }, { tag: 'live-updated' })
      const fakePlugins = {
        sidecars,
        capabilities,
        listActivePromptContributions: () => [
          { pluginId: manifest.id, slug: manifest.slug, trustTier: 'community_local' as const, contribution: manifest.contributes.prompts![0]! },
        ],
        listPlugins: () => [...records.values()],
        isEnabled: (pid: string) => Boolean(records.get(pid)?.enabled),
        isOfficialToolDisabled: () => false,
        isPluginOwnedOfficialTool: () => false,
        onLifecycle: () => () => {},
      }
      const compiled = await compilePromptAsync({
        lang: 'en',
        scopes: ['workspace_sessions'],
        plugins: fakePlugins as never,
      })
      assert.ok(compiled.text.includes('Dynamic SDK prompt lang=en tag=live-updated'))
      assert.ok(compiled.text.includes('<plugin_instructions'))

      // Sensitive session MUST skip third-party dynamic prompt
      const sensCompiled = await compilePromptAsync({
        lang: 'en',
        sessionPrivacy: 'sensitive',
        scopes: ['workspace_sessions'],
        plugins: fakePlugins as never,
      })
      assert.ok(!sensCompiled.text.includes('Dynamic SDK prompt'))

      // 4. PluginSchedulerService runs `tick` job
      const scheduler = new PluginSchedulerService({ plugins: fakePlugins as never })
      const tickRes = (await scheduler.runJobNow(manifest.id, 'tick')) as { ok?: boolean; ticked?: boolean }
      assert.equal(tickRes.ticked, true)
      const tickKv = await storage.kvGet(manifest.id, 'tick_ran')
      assert.equal(tickKv?.value, true)
      scheduler.stop()

      // 5. WidgetSummaryService returns third-party mobile widget cards
      const wSummary = await widgets.buildSummary({ widgetIds: ['sdkfull.summary'] })
      assert.equal(wSummary.widgets['sdkfull.summary']?.status, 'ok')
      assert.equal(wSummary.widgets['sdkfull.summary']?.cards[0]?.title, 'SDK Card')

      // 6. session.beforeOpen hook works
      await sidecars.callMethod(manifest.id, 'session.beforeOpen', { sessionId: 'ses_hook', options: { fast: true } })
      const hookKv = await storage.kvGet(manifest.id, 'hook_ses_hook')
      assert.deepEqual(hookKv?.value, { fast: true })
    } finally {
      await sidecars.stopAll()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('upgraded community.literature and community.git-worktree sidecars use real Host RPC storage and workspaces', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aa-flagship-rpc-'))
    const db = createInMemoryPluginDb()
    const records = new Map<string, InstalledPluginRecord>()
    const storage = new PluginStorageService({
      db,
      dataDir: tmpDir,
      getPluginPermissions: (pid) => records.get(pid)?.manifest.permissions,
    })
    const sidecars = new SidecarHostManager({
      db,
      storage,
      getPlugin: (pid) => records.get(pid),
      hostBridge: {
        workspaces: {
          listAllocations: async () => [{ id: 'alloc_1', branchName: 'feat/unified', status: 'ready', worktreePath: '/repo/.wt/feat' }],
          getSessionBinding: async (_pid, sessionId) => ({
            deviceId: 'dev_1',
            projectId: 'proj_1',
            cwd: '/repo/.wt/feat',
            allocation: { id: 'alloc_1', deviceId: 'dev_1', branchName: 'feat/unified', baseRef: 'main', worktreePath: '/repo/.wt/feat', status: 'ready', repoRoot: '/repo' },
            binding: { sessionId, effectiveCwd: '/repo/.wt/feat' },
          }),
          allocate: async () => ({ allocation: { id: 'alloc_new', status: 'ready' } }),
          release: async () => ({ ok: true, released: true }),
          callDeviceVerb: async (_pid, _dev, params) => {
            assert.equal(typeof params['repoPath'], 'string', 'git verbs must pass canonical repoPath')
            if (params['verb'] === 'git.status') return { branch: 'feat/unified', files: [{ path: 'a.ts', status: 'M' }, { path: 'b.ts', status: 'M' }], ahead: 2, behind: 1 }
            if (params['verb'] === 'git.diff') return { diff: '+console.log("real-diff")' }
            return { ok: true }
          },
        },
      },
    })

    const litDir = join(REPO_ROOT, 'plugins/community-literature')
    const litManifest = JSON.parse(readFileSync(join(litDir, 'manifest.json'), 'utf8')) as PluginManifest
    litManifest.runtime.core = { ...litManifest.runtime.core!, command: process.execPath, args: [join(litDir, 'sidecar.mjs')] }

    const gitDir = join(REPO_ROOT, 'plugins/community-git-worktree')
    const gitManifest = JSON.parse(readFileSync(join(gitDir, 'manifest.json'), 'utf8')) as PluginManifest
    gitManifest.runtime.core = { ...gitManifest.runtime.core!, command: process.execPath, args: [join(gitDir, 'sidecar.mjs')] }

    for (const m of [litManifest, gitManifest]) {
      records.set(m.id, {
        pluginId: m.id,
        slug: m.slug,
        version: m.version,
        trustTier: 'community_local',
        runtimeKind: 'out-of-proc-sidecar',
        builtin: false,
        installed: true,
        enabled: true,
        dataState: 'active',
        config: {},
        manifest: m,
        installedAt: Date.now(),
        updatedAt: Date.now(),
      })
      await sidecars.configurePlacement(m.id, { stateScope: 'hub_singleton', placementMode: 'server-unit' })
    }

    try {
      // 1. community.literature persists paper via Host RPC across sidecar process restart!
      const added = (await sidecars.callMethod(litManifest.id, 'http.handle', {
        method: 'POST',
        path: 'papers',
        body: { id: 'durable-1', title: 'Host RPC Literature Paper', authors: 'Bob', year: '2026' },
      })) as { ok?: boolean }
      assert.equal(added.ok, true)

      await sidecars.stop(litManifest.id)
      const fetched = (await sidecars.callMethod(litManifest.id, 'http.handle', {
        method: 'GET',
        path: 'papers/durable-1',
      })) as { paper?: { title?: string } }
      assert.equal(fetched.paper?.title, 'Host RPC Literature Paper')

      // 2. community.git-worktree returns REAL branch, aheadBehind, diff & worktrees via Host RPC!
      const wtOverview = (await sidecars.callMethod(gitManifest.id, 'http.handle', {
        method: 'GET',
        path: 'sessions/ses_git_1/worktree-pr',
      })) as { branch?: string; changedCount?: string; aheadBehind?: string; unifiedDiff?: string; worktrees?: unknown[] }
      assert.equal(wtOverview.branch, 'feat/unified')
      assert.equal(wtOverview.changedCount, '2')
      assert.equal(wtOverview.aheadBehind, '+2 / -1')
      assert.equal(wtOverview.unifiedDiff, '+console.log("real-diff")')
      assert.equal(wtOverview.worktrees?.length, 1)
    } finally {
      await sidecars.stopAll()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
