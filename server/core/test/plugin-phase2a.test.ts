/**
 * Phase 2A (0.2.0) End-to-End Integration & Security Verification Suite:
 *  1. SQL Migration `0102_plugin_sidecar_and_sdui_phase2a.sql` schema & idempotency
 *  2. Isolated Plugin Storage (KV / Collections / Blobs + Range + per-plugin `node:sqlite`) & Purge
 *  3. Out-of-process Sidecar Runtime (`stdio` + `streamable-http`), Env Sanitization, Single-Writer
 *     Placement (`E_PLUGIN_HOST_OFFLINE`), Trust-Tier Confirmation (`community_local`), 3-Strike Crash
 *     Circuit Breaker (`suspended` + `resume()`), & Zero Orphan Processes
 *  4. `FEATURES` `bot.templates.v1` Fail-Closed Legacy DeviceNode Gate (`E_DEVICE_UPGRADE_REQUIRED`)
 *     & Kernel-Derived Security Floor (`readonly_sandbox` vs `project_scoped`)
 *  5. Bot Template Upgrade Governance (`append_rules`, `fork_override` via `merge3`, and
 *     `pending_user_approval` gating for elevated `act` tools & `network:outbound` domains)
 *  6. Single-Session Plugin Tool Budget (`<= 12` tools / `<= 3,500` schema tokens), `tier: 'act'`
 *     never folding, `aa_plugin_tools` search/call re-validation & `session_injection_audits` logging,
 *     and `prompt-compiler.ts` `{{tool:<name>}}` rewriting
 *  7. SemVer `includePrerelease` Engine Gate & `AA_PLUGIN_DEV_DIRS` Local Dev Loader / Reload API
 *  8. Second Official Uninstallable Plugin `anywhere.sources` Full Lifecycle (auth-before-routeGate,
 *     disable / uninstall keep_data & purge, zero-500 kernel degradation, & re-enable)
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared, TestDevice, ADMIN } from './helpers.ts'
import { compilePrompt } from '../src/kernel/prompt-compiler.ts'
import {
  buildSanitizedSidecarEnv,
  deriveBotTemplateSecurityFloor,
  partitionToolsWithBudget,
  satisfiesHostEngine,
  SidecarHostManager,
  type PluginManifest,
} from '../src/kernel/plugins/index.ts'
import {
  applyBotTemplateUpgrade,
  applyTemplatePromptUpgrade,
  decideBotTemplateApproval,
  getBotTemplateState,
  updateBotTemplatePrompt,
} from '../src/bots/template-upgrades.ts'

after(async () => { await stopShared() })

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: 'community.phase2a',
    slug: 'p2a',
    version: '1.0.0',
    pluginApiVersion: '0.1-alpha',
    displayName: { zh: 'Phase 2A 测试插件', en: 'Phase 2A Test Plugin' },
    description: { zh: '用于验证 Sidecar 与隔离存储', en: 'Verifies sidecar and isolated storage' },
    author: { name: 'Tester' },
    license: 'Apache-2.0',
    runtime: {
      core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio' },
      web: { tier: 'sdui' },
    },
    permissions: ['storage:kv', 'storage:blobs', 'storage:sqlite', 'ai:inject:user-sessions', 'ai:inject:bots'],
    contributes: {
      tools: [
        {
          name: 'ping_echo',
          description: 'Echo message via sidecar',
          inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
          tier: 'read',
          recommendedTargets: { scopes: ['all_user_sessions', 'workspace_sessions'] },
        },
      ],
    },
    ...overrides,
  }
}

describe('Phase 2A Plugin Sidecar, Security Floor, Merge3, Tool Budget, SDUI & anywhere.sources', () => {
  test('0102 migration schema + isolated KV/Collections/Blobs/SQLite storage + tenant isolation + purge', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p2a-storage-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      // 1) Verify all Phase 2A tables exist
      const tables = (await env.db.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename = ANY($1::text[]) ORDER BY tablename`,
        [['plugin_blobs', 'plugin_collections', 'plugin_kv_store', 'plugin_placements']],
      )).rows.map((r) => r.tablename)
      assert.deepEqual(tables, ['plugin_blobs', 'plugin_collections', 'plugin_kv_store', 'plugin_placements'])

      // Verify bots template/merge3 columns + tool_calls_json exist
      const botCols = (await env.db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name='bots' AND column_name = ANY($1::text[]) ORDER BY column_name`,
        [[
          'approved_template_version',
          'pending_tool_approvals_json',
          'template_base_prompt',
          'template_base_snapshot',
          'user_forked_prompt',
          'user_prompt_mode',
          'user_rules_text',
          'user_tool_overrides',
        ]],
      )).rows.map((r) => r.column_name)
      assert.equal(botCols.length, 8)

      const auditCols = (await env.db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name='session_injection_audits' AND column_name='tool_calls_json'`,
      )).rows
      assert.equal(auditCols.length, 1)

      // 2) Install two separate plugins to verify tenant isolation & permissions
      const mA = makeManifest({ id: 'community.alpha', slug: 'alpha' })
      const mB = makeManifest({
        id: 'community.beta',
        slug: 'beta',
        permissions: ['storage:kv'], // no sqlite or blobs permission!
      })
      await env.hub.plugins.installPlugin({ manifest: mA, trustTier: 'community_local', enabled: true })
      await env.hub.plugins.installPlugin({ manifest: mB, trustTier: 'community_local', enabled: true })

      // Non-builtin cannot claim trustTier: 'official'
      await assert.rejects(
        () => env.hub.plugins.installPlugin({
          manifest: makeManifest({ id: 'community.fake_official', slug: 'fakeoff' }),
          trustTier: 'official',
          enabled: true,
        }),
        /cannot claim trustTier "official"|E_FORBIDDEN/i,
      )

      const storage = env.hub.pluginStorage
      // KV tenant isolation
      await storage.kvSet('community.alpha', 'k1', { secret: 'alpha-only' })
      assert.deepEqual((await storage.kvGet('community.alpha', 'k1'))?.value, { secret: 'alpha-only' })
      assert.equal(await storage.kvGet('community.beta', 'k1'), null, 'plugin B must never see plugin A KV')

      // Collections CRUD
      const rec = await storage.collectionPut('community.alpha', 'items', 'item-1', { title: 'Hello', priority: 1 })
      assert.equal(rec.docId, 'item-1')
      const queried = await storage.collectionQuery('community.alpha', 'items')
      assert.equal(queried.length, 1)
      assert.equal(queried[0]!.doc['title'], 'Hello')

      // Blobs + Range read + HTTP endpoint `/api/v1/plugins/:id/blobs/:blobId`
      const blobData = Buffer.from('0123456789ABCDEF', 'utf8')
      const blob = await storage.blobPut('community.alpha', blobData, 'text/plain', { meta: { filename: 'sample.txt' } })
      const fullBlob = await storage.blobGet('community.alpha', blob.blobId)
      assert.equal(fullBlob?.data.toString('utf8'), '0123456789ABCDEF')
      // Cross-plugin blob permission & tenant isolation
      await assert.rejects(() => storage.blobGet('community.beta', blob.blobId), /storage:blobs|E_FORBIDDEN/i)
      const mGamma = makeManifest({ id: 'community.gamma', slug: 'gamma', permissions: ['storage:blobs'] })
      await env.hub.plugins.installPlugin({ manifest: mGamma, trustTier: 'community_local', enabled: true })
      assert.equal(await storage.blobGet('community.gamma', blob.blobId), null, 'plugin gamma must never read plugin alpha blobs')

      const httpBlobRes = await fetch(`${env.base}/api/v1/plugins/community.alpha/blobs/${encodeURIComponent(blob.blobId)}`, {
        headers: { authorization: `Bearer ${ADMIN}`, range: 'bytes=4-9' },
      })
      assert.equal(httpBlobRes.status, 206)
      assert.equal(await httpBlobRes.text(), '456789')

      // Per-plugin physical `node:sqlite` file at `<AA_DATA_DIR>/plugins/data/<pluginId>/db.sqlite`
      const sqliteDb = storage.openSqlite('community.alpha')
      sqliteDb.exec('CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, body TEXT)')
      sqliteDb.prepare('INSERT INTO notes (id, body) VALUES (?, ?)').run('n1', 'isolated sqlite row')
      const row = sqliteDb.prepare('SELECT body FROM notes WHERE id = ?').get('n1') as { body: string }
      assert.equal(row.body, 'isolated sqlite row')
      const sqlitePath = storage.getSqlitePath('community.alpha')
      assert.ok(existsSync(sqlitePath), `SQLite file must exist at ${sqlitePath}`)

      // Permission enforcement: community.beta lacks `storage:sqlite`
      assert.throws(() => storage.openSqlite('community.beta'), /storage:sqlite|E_FORBIDDEN/i)

      // Usage endpoint
      const usageRes = await env.http('GET', '/api/v1/plugins/community.alpha/storage/usage')
      assert.equal(usageRes.status, 200)
      assert.equal(usageRes.body.usage.kvEntries, 1)
      assert.equal(usageRes.body.usage.collectionDocs, 1)
      assert.equal(usageRes.body.usage.blobCount, 1)
      assert.ok(usageRes.body.usage.sqliteBytes > 0)

      // Purge uninstall removes DB rows AND physical SQLite/blob files cleanly
      await env.hub.plugins.uninstall('community.alpha', { mode: 'purge' })
      assert.equal(await storage.kvGet('community.alpha', 'k1'), null)
      assert.equal(existsSync(sqlitePath), false, 'purge uninstall must remove plugin SQLite file')
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('Out-of-process Sidecar (stdio + streamable-http), env sanitization, single-writer E_PLUGIN_HOST_OFFLINE, community_local gate, 3-Strike breaker & zero orphans', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p2a-sidecar-'))
    const scriptDir = mkdtempSync(join(tmpdir(), 'aa-p2a-scripts-'))

    // 1) Pure unit check on buildSanitizedSidecarEnv
    const prevSecret = process.env['ANTHROPIC_API_KEY']
    const prevAdmin = process.env['AA_ADMIN_TOKEN']
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-top-secret-must-not-leak'
    process.env['AA_ADMIN_TOKEN'] = 'aa-admin-top-secret-must-not-leak'
    try {
      const cleanEnv = buildSanitizedSidecarEnv({
        pluginId: 'community.clean',
        slug: 'clean',
        runtimeDir: join(dataDir, 'rt'),
        dataDir: join(dataDir, 'd'),
        extraEnv: {
          OPENAI_API_KEY: 'sk-openai-blocked',
          SAFE_PLUGIN_MODE: 'verbose',
        },
      })
      assert.equal(cleanEnv['ANTHROPIC_API_KEY'], undefined)
      assert.equal(cleanEnv['AA_ADMIN_TOKEN'], undefined)
      assert.equal(cleanEnv['OPENAI_API_KEY'], undefined)
      assert.equal(cleanEnv['SAFE_PLUGIN_MODE'], 'verbose')
      assert.equal(cleanEnv['AA_PLUGIN_ID'], 'community.clean')
    } finally {
      if (prevSecret === undefined) delete process.env['ANTHROPIC_API_KEY']
      else process.env['ANTHROPIC_API_KEY'] = prevSecret
      if (prevAdmin === undefined) delete process.env['AA_ADMIN_TOKEN']
      else process.env['AA_ADMIN_TOKEN'] = prevAdmin
    }

    // 2) Real stdio sidecar script
    const stdioScript = join(scriptDir, 'echo-sidecar.mjs')
    writeFileSync(
      stdioScript,
      `import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } } }) + '\\n')
    return
  }
  if (msg.method === 'ping') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
    return
  }
  if (msg.method === 'tools/call') {
    const args = msg.params?.arguments ?? {}
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        echo: args.msg ?? '',
        leakedAdmin: process.env.AA_ADMIN_TOKEN ?? null,
        leakedAnthropic: process.env.ANTHROPIC_API_KEY ?? null,
        leakedDb: process.env.DATABASE_URL ?? null,
        pluginId: process.env.AA_PLUGIN_ID ?? null,
        hasHome: Boolean(process.env.HOME),
      },
    }) + '\\n')
  }
})
`,
    )

    // 3) Real crashing sidecar script for 3-Strike circuit breaker test
    const crashScript = join(scriptDir, 'crash-sidecar.mjs')
    writeFileSync(
      crashScript,
      `import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize' || msg.method === 'ping') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
    return
  }
  if (msg.method === 'tools/call') {
    process.stderr.write('simulated fatal crash\\n')
    process.exit(42)
  }
})
`,
    )

    // 4) Real streamable-http sidecar mock server
    const httpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: { arguments?: { msg?: string } } }
        let result: unknown = { ok: true }
        if (msg.method === 'tools/call') {
          result = { transport: 'streamable-http', echo: msg.params?.arguments?.msg ?? '' }
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
      })
    })
    await new Promise<void>((res) => httpServer.listen(0, '127.0.0.1', () => res()))
    const httpPort = (httpServer.address() as { port: number }).port
    const httpEndpoint = `http://127.0.0.1:${httpPort}/mcp`

    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    const savedAnthropic = process.env['ANTHROPIC_API_KEY']
    const savedDbUrl = process.env['DATABASE_URL']
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-parent-secret'
    process.env['DATABASE_URL'] = 'postgres://parent:secret@localhost/db'

    // Build a test-loopback-enabled SidecarHostManager wired to the real DB/plugins
    const sidecars = new SidecarHostManager({
      db: env.db,
      storage: env.hub.pluginStorage,
      getPlugin: (id) => env.hub.plugins.getPlugin(id),
      isDeviceOnline: (devId) => env.hub.isOnline(devId),
      allowLoopbackHttpForTest: true,
      rpcTimeoutMs: 5_000,
    })

    try {
      // A) Real stdio sidecar spawn + env sanitization + health probe + tool call
      const stdioManifest = makeManifest({
        id: 'community.stdio_echo',
        slug: 'stdioecho',
        runtime: {
          core: {
            kind: 'out-of-proc-sidecar',
            stateScope: 'hub_singleton',
            transport: 'stdio',
            command: process.execPath,
            args: [stdioScript],
          },
          web: { tier: 'sdui' },
        },
      })
      await env.hub.plugins.installPlugin({ manifest: stdioManifest, trustTier: 'verified', enabled: true })
      const placement = await sidecars.start('community.stdio_echo')
      assert.equal(placement.status, 'ready')
      assert.ok(sidecars.activePids().length >= 1)

      const health = await sidecars.healthCheck('community.stdio_echo')
      assert.equal(health.ok, true)

      const toolOut = await sidecars.callTool(
        'community.stdio_echo',
        'ping_echo',
        { msg: 'hello-stdio' },
        { callerActor: 'kernel' },
      )
      assert.equal(toolOut['echo'], 'hello-stdio')
      assert.equal(toolOut['leakedAdmin'], null, 'AA_ADMIN_TOKEN must never leak into sidecar')
      assert.equal(toolOut['leakedAnthropic'], null, 'ANTHROPIC_API_KEY must never leak into sidecar')
      assert.equal(toolOut['leakedDb'], null, 'DATABASE_URL must never leak into sidecar')
      assert.equal(toolOut['pluginId'], 'community.stdio_echo')
      assert.equal(toolOut['hasHome'], true)

      // B) Real streamable-http sidecar
      const httpManifest = makeManifest({
        id: 'community.http_echo',
        slug: 'httpecho',
        runtime: {
          core: {
            kind: 'out-of-proc-sidecar',
            stateScope: 'hub_singleton',
            transport: 'streamable-http',
            endpoint: httpEndpoint,
          },
          web: { tier: 'sdui' },
        },
      })
      await env.hub.plugins.installPlugin({ manifest: httpManifest, trustTier: 'verified', enabled: true })
      await sidecars.configurePlacement('community.http_echo', {
        placementMode: 'remote-http',
        endpoint: httpEndpoint,
      })
      const httpOut = await sidecars.callTool(
        'community.http_echo',
        'ping_echo',
        { msg: 'hello-http' },
        { callerActor: 'kernel' },
      )
      assert.equal(httpOut['transport'], 'streamable-http')
      assert.equal(httpOut['echo'], 'hello-http')

      // C) Single-writer `hub_singleton` pinned to offline host device -> E_PLUGIN_HOST_OFFLINE (no split-brain!)
      const paired = await env.pairDevice('offline-host')
      const pinnedManifest = makeManifest({
        id: 'community.pinned_offline',
        slug: 'pinnedoff',
        runtime: {
          core: {
            kind: 'out-of-proc-sidecar',
            stateScope: 'hub_singleton',
            transport: 'stdio',
            command: process.execPath,
            args: [stdioScript],
          },
          web: { tier: 'sdui' },
        },
      })
      await env.hub.plugins.installPlugin({ manifest: pinnedManifest, trustTier: 'verified', enabled: true })
      await sidecars.configurePlacement('community.pinned_offline', {
        placementMode: 'device-pinned',
        hostDeviceId: paired.deviceId,
      })
      await assert.rejects(
        () => sidecars.callTool('community.pinned_offline', 'ping_echo', { msg: 'x' }, { callerActor: 'kernel' }),
        (err: unknown) => (err as { code?: string })?.code === 'E_PLUGIN_HOST_OFFLINE',
      )

      // D) `community_local` on device-pinned requires explicit confirmation (`E_APPROVAL_REQUIRED` -> confirm -> allowed)
      const localManifest = makeManifest({
        id: 'community.local_only',
        slug: 'localonly',
        runtime: {
          core: {
            kind: 'out-of-proc-sidecar',
            stateScope: 'device_workspace',
            transport: 'stdio',
            command: process.execPath,
            args: [stdioScript],
          },
          web: { tier: 'sdui' },
        },
      })
      await env.hub.plugins.installPlugin({ manifest: localManifest, trustTier: 'community_local', enabled: true })
      const onlinePaired = await env.pairDevice('online-dev')
      const dev = new TestDevice(env, onlinePaired.token, 'online-dev')
      await dev.connect()
      try {
        // Without local exec confirmation -> E_APPROVAL_REQUIRED
        await assert.rejects(
          () => sidecars.assertPlacementReady('community.local_only', { targetDeviceId: onlinePaired.deviceId }),
          (err: unknown) => (err as { code?: string })?.code === 'E_APPROVAL_REQUIRED',
        )
        // Confirm via HTTP endpoint -> now allowed!
        const confirmRes = await env.http('POST', '/api/v1/plugins/community.local_only/confirm-local-exec', {
          body: { hostDeviceId: onlinePaired.deviceId },
        })
        assert.equal(confirmRes.status, 200)
        assert.ok(confirmRes.body.placement.localExecConfirmedAt)
        const ready = await sidecars.assertPlacementReady('community.local_only', { targetDeviceId: onlinePaired.deviceId })
        assert.equal(ready.stateScope, 'device_workspace')
      } finally {
        dev.ws.close()
      }

      // E) 3-Strike crash circuit breaker: 3 crashes within 5 min -> auto `suspended`, host unaffected, `resume()` recovers
      const crashManifest = makeManifest({
        id: 'community.crasher',
        slug: 'crasher',
        runtime: {
          core: {
            kind: 'out-of-proc-sidecar',
            stateScope: 'hub_singleton',
            transport: 'stdio',
            command: process.execPath,
            args: [crashScript],
          },
          web: { tier: 'sdui' },
        },
      })
      await env.hub.plugins.installPlugin({ manifest: crashManifest, trustTier: 'verified', enabled: true })

      for (let i = 1; i <= 3; i++) {
        await assert.rejects(() =>
          sidecars.callTool('community.crasher', 'ping_echo', { msg: `boom-${i}` }, { callerActor: 'kernel' }),
        )
        // Give exit handler a tick to persist crash timestamp
        await new Promise((r) => setTimeout(r, 80))
      }

      const after3 = await sidecars.getPlacement('community.crasher')
      assert.equal(after3?.status, 'suspended', '3 crashes within 5 minutes must suspend sidecar')
      assert.ok(after3?.suspendReason?.includes('3-strike'))

      // Calling while suspended immediately rejects without spawning another process
      await assert.rejects(
        () => sidecars.callTool('community.crasher', 'ping_echo', { msg: 'after-suspend' }, { callerActor: 'kernel' }),
        (err: unknown) => (err as { code?: string })?.code === 'E_PLUGIN_DISABLED',
      )

      // Host stdio sidecar is 100% unaffected by community.crasher crashing!
      const stillAlive = await sidecars.callTool(
        'community.stdio_echo',
        'ping_echo',
        { msg: 'still-healthy' },
        { callerActor: 'kernel' },
      )
      assert.equal(stillAlive['echo'], 'still-healthy')

      // Recovery via `resume()` API resets status to `stopped` and clears crash history
      const resumeRes = await env.http('POST', '/api/v1/plugins/community.crasher/resume', { body: {} })
      assert.equal(resumeRes.status, 200)
      assert.equal(resumeRes.body.placement.status, 'stopped')
      assert.equal(resumeRes.body.placement.suspendReason, null)

      // F) Graceful stopAll leaves ZERO orphan child processes
      await sidecars.stopAll()
      assert.equal(sidecars.activePids().length, 0, 'all sidecar child processes must exit cleanly')
    } finally {
      await sidecars.stopAll()
      if (savedAnthropic === undefined) delete process.env['ANTHROPIC_API_KEY']
      else process.env['ANTHROPIC_API_KEY'] = savedAnthropic
      if (savedDbUrl === undefined) delete process.env['DATABASE_URL']
      else process.env['DATABASE_URL'] = savedDbUrl
      await new Promise<void>((res) => httpServer.close(() => res()))
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
      rmSync(scriptDir, { recursive: true, force: true })
    }
  })

  test('FEATURES bot.templates.v1 fail-closed legacy DeviceNode rejection (E_DEVICE_UPGRADE_REQUIRED) & kernel security floor', async () => {
    // 1) Kernel-derived security floor unit assertions (never blindly trust manifest text)
    const baseTemplate = {
      key: 'worker',
      defaultName: { zh: '工作 Bot', en: 'Worker Bot' },
      defaultRole: { zh: '测试', en: 'Test' },
      cardinality: 'per_project' as const,
      autoProvision: false,
      nativeToolPolicy: 'project_scoped' as const,
      headless: false,
      executionStance: 'hands_on' as const,
      allowExternalMcpRelay: true,
      sessionMode: 'persistent' as const,
      defaultReportsTo: 'chief' as const,
      baseSystemPrompt: { zh: '提示', en: 'Prompt' },
      defaultToolGrants: { coreTools: [], pluginTools: [] },
      triggers: [{ kind: 'manual' as const }],
    }
    assert.equal(
      deriveBotTemplateSecurityFloor(
        baseTemplate,
        [{ kind: 'network:outbound', domains: ['api.example.com'] }],
        { hasProjectWorkspace: true },
      ).nativeToolPolicy,
      'readonly_sandbox',
      'external untrusted network:outbound must clamp project_scoped -> readonly_sandbox',
    )
    assert.equal(
      deriveBotTemplateSecurityFloor(
        { ...baseTemplate, cardinality: 'singleton', headless: true },
        [],
        { hasProjectWorkspace: false },
      ).nativeToolPolicy,
      'readonly_sandbox',
      'unscoped headless Bot must be locked to readonly_sandbox',
    )
    assert.equal(
      deriveBotTemplateSecurityFloor(
        baseTemplate,
        ['storage:kv'],
        { hasProjectWorkspace: true },
      ).nativeToolPolicy,
      'project_scoped',
      'isolated project-scoped dev worker without untrusted external sources may keep project_scoped',
    )

    // 2) Live DeviceNode handshake & fail-closed openSession check
    const env = await makeEnv()
    try {
      const legacyPair = await env.pairDevice('legacy-node')
      const legacyDev = new TestDevice(env, legacyPair.token, 'legacy-node')
      legacyDev.features = [] // Old DeviceNode lacking `bot.templates.v1`!
      legacyDev.handlers.set('node.session.open', () => ({ sessionId: 'ses_should_never_open', agentId: 'agent-1' }))
      await legacyDev.connect()

      const modernPair = await env.pairDevice('modern-node')
      const modernDev = new TestDevice(env, modernPair.token, 'modern-node')
      let capturedOpenParams: Record<string, unknown> | undefined
      modernDev.handlers.set('node.session.open', (p: Record<string, unknown>) => {
        capturedOpenParams = p
        return {
          session: {
            id: p['sessionId'] as string,
            agentId: p['agentId'] as string,
            title: 'Modern Restricted Bot',
            state: 'idle',
            startedBy: 'you',
            writes: false,
          },
        }
      })
      await modernDev.connect()

      try {
        // Create a Bot whose effective nativeToolPolicy is `readonly_sandbox` (e.g. `monitor` / `readonly_mcp`)
        const botOnLegacy = await env.core.botRegistry.upsertBot({
          id: 'bot_legacy_restricted',
          name: 'Legacy Restricted Bot',
          kind: 'monitor',
          executionMode: 'local',
          hostDeviceId: legacyPair.deviceId,
          hostAgentId: 'agent-1',
          executionStance: 'readonly_mcp',
          executorKind: 'local-cli',
          executorEngine: 'claude',
          role: 'Monitor',
        })
        await assert.rejects(
          () => env.hub.openSession({ deviceId: legacyPair.deviceId, agentId: 'agent-1', mode: 'new', botId: botOnLegacy.id, worker: true }),
          (err: unknown) => (err as { code?: string })?.code === 'E_DEVICE_UPGRADE_REQUIRED',
          'opening a non-full Bot on a DeviceNode without bot.templates.v1 must fail closed with E_DEVICE_UPGRADE_REQUIRED',
        )

        // Same restricted Bot on modern DeviceNode advertising `bot.templates.v1` succeeds and carries policy!
        const botOnModern = await env.core.botRegistry.upsertBot({
          id: 'bot_modern_restricted',
          name: 'Modern Restricted Bot',
          kind: 'monitor',
          executionMode: 'local',
          hostDeviceId: modernPair.deviceId,
          hostAgentId: 'agent-1',
          executionStance: 'readonly_mcp',
          executorKind: 'local-cli',
          executorEngine: 'claude',
          role: 'Monitor',
        })
        const opened = await env.hub.openSession({ deviceId: modernPair.deviceId, agentId: 'agent-1', mode: 'new', botId: botOnModern.id, worker: true })
        assert.ok(opened.session.id.startsWith('ses_'))
        const br = (capturedOpenParams?.['botRuntime'] ?? {}) as Record<string, unknown>
        assert.equal(br['nativeToolPolicy'], 'readonly_sandbox')
      } finally {
        legacyDev.ws.close()
        modernDev.ws.close()
      }
    } finally {
      await env.close()
    }
  })

  test('Bot template upgrade governance: append_rules, fork_override merge3 (clean & conflict), and pending_user_approval for new act tools & outbound domains', async () => {
    // 1) Pure merge3 unit check
    const cleanMerge = applyTemplatePromptUpgrade({
      userPromptMode: 'fork_override',
      oldBasePrompt: 'Line 1\nLine 2\nLine 3\n',
      templateBaseSnapshot: 'Line 1\nLine 2\nLine 3\n',
      userRulesText: null,
      userForkedPrompt: 'Line 1\nLine 2 (user tweak)\nLine 3\n',
      newBasePrompt: 'Line 1\nLine 2\nLine 3 (upstream v2)\n',
      toVersion: '2.0.0',
    })
    assert.equal(cleanMerge.status, 'merged_clean')
    assert.ok(cleanMerge.nextUserForkedPrompt?.includes('Line 2 (user tweak)'))
    assert.ok(cleanMerge.nextUserForkedPrompt?.includes('Line 3 (upstream v2)'))

    const conflictMerge = applyTemplatePromptUpgrade({
      userPromptMode: 'fork_override',
      oldBasePrompt: 'Tone: neutral\n',
      templateBaseSnapshot: 'Tone: neutral\n',
      userRulesText: null,
      userForkedPrompt: 'Tone: concise\n',
      newBasePrompt: 'Tone: detailed\n',
      toVersion: '2.0.0',
    })
    assert.equal(conflictMerge.status, 'conflict')
    assert.ok(conflictMerge.nextUserForkedPrompt?.includes('<<<<<<<'))

    // 2) Full DB + HTTP approval lifecycle
    const env = await makeEnv()
    try {
      const bot = await env.core.botRegistry.upsertBot({
        id: 'bot_template_gov',
        name: 'Template Bot',
        kind: 'custom',
        executionStance: 'scoped_mcp_only',
        role: 'Template governed bot',
      })
      // Seed v1 template state in `append_rules` mode
      await env.db.query(
        `UPDATE bots SET
          template_id = 'community.tpl:worker',
          template_base_prompt = $2,
          template_base_snapshot = $2,
          user_prompt_mode = 'append_rules',
          user_rules_text = $3,
          approved_template_version = '1.0.0'
         WHERE id = $1`,
        [bot.id, 'Base v1 prompt', 'Always reply in bullet points.'],
      )

      // Upgrade v1 -> v2 with new `act` tool + new outbound domain -> MUST NOT auto-grant!
      const upg1 = await applyBotTemplateUpgrade(env.db, bot.id, {
        pluginId: 'community.tpl',
        templateId: 'community.tpl:worker',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        newBasePrompt: 'Base v2 prompt with improved instructions.',
        prevReadTools: ['read_feed'],
        nextReadTools: ['read_feed'],
        prevActTools: [],
        nextActTools: ['post_message'],
        prevOutboundDomains: ['api.safe.example'],
        nextOutboundDomains: ['api.safe.example', 'hooks.external.example'],
      })
      assert.equal(upg1.promptMergeStatus, 'auto_updated')
      assert.equal(upg1.addedPendingApprovals.length, 2)
      assert.ok(upg1.addedPendingApprovals.every((a) => a.status === 'pending_user_approval'))

      const state1 = await env.http('GET', `/api/v1/bots/${encodeURIComponent(bot.id)}/template-state`)
      assert.equal(state1.status, 200)
      assert.equal(state1.body.state.userPromptMode, 'append_rules')
      assert.ok(state1.body.state.effectivePrompt.includes('Base v2 prompt'))
      assert.ok(state1.body.state.effectivePrompt.includes('Always reply in bullet points.'))
      assert.equal(state1.body.state.pendingToolApprovals.length, 2)
      assert.equal(state1.body.state.approvedTemplateVersion, '1.0.0', 'must NOT advance approved version while approvals are pending')

      // Approve the new `act` tool and reject the new outbound domain via HTTP API
      const toolApproval = upg1.addedPendingApprovals.find((a) => a.kind === 'act_tool')!
      const domainApproval = upg1.addedPendingApprovals.find((a) => a.kind === 'outbound_domain')!

      const dec1 = await env.http('POST', `/api/v1/bots/${encodeURIComponent(bot.id)}/template-approvals/${encodeURIComponent(toolApproval.id)}/decide`, {
        body: { decision: 'approve' },
      })
      assert.equal(dec1.status, 200)
      assert.equal(dec1.body.state.userToolOverrides['post_message'], 'allow')

      const dec2 = await env.http('POST', `/api/v1/bots/${encodeURIComponent(bot.id)}/template-approvals/${encodeURIComponent(domainApproval.id)}/decide`, {
        body: { decision: 'reject' },
      })
      assert.equal(dec2.status, 200)
      assert.equal(dec2.body.state.approvedTemplateVersion, '2.0.0', 'version advances once all pending items are decided')

      // Switch to `fork_override` mode via PATCH API and trigger a conflicting v3 upgrade
      const patchRes = await env.http('PATCH', `/api/v1/bots/${encodeURIComponent(bot.id)}/template-prompt`, {
        body: {
          userPromptMode: 'fork_override',
          userForkedPrompt: 'User forked single line prompt',
        },
      })
      assert.equal(patchRes.status, 200)

      const upg3 = await applyBotTemplateUpgrade(env.db, bot.id, {
        pluginId: 'community.tpl',
        templateId: 'community.tpl:worker',
        fromVersion: '2.0.0',
        toVersion: '3.0.0',
        newBasePrompt: 'Upstream v3 conflicting single line prompt',
      })
      assert.equal(upg3.promptMergeStatus, 'conflict')
      const state3 = await getBotTemplateState(env.db, bot.id)
      assert.equal(state3.hasPromptConflict, true)
      assert.ok(state3.userForkedPrompt?.includes('<<<<<<<'))

      // Resolve conflict cleanly
      await updateBotTemplatePrompt(env.db, bot.id, {
        userPromptMode: 'fork_override',
        userForkedPrompt: 'Resolved merged v3 prompt',
        resolveConflict: true,
      })
      const stateResolved = await getBotTemplateState(env.db, bot.id)
      assert.equal(stateResolved.hasPromptConflict, false)
    } finally {
      await env.close()
    }
  })

  test('Single-session tool budget (<=12 tools, act never folds), aa_plugin_tools re-validation + real-name audit + prompt-compiler rewrite', async () => {
    const env = await makeEnv()
    try {
      // Build a plugin with 2 `act` tools + 14 `read` tools (16 total > 12 budget!)
      const manyTools: NonNullable<PluginManifest['contributes']['tools']> = [
        {
          name: 'act_alpha',
          description: 'Mutating action alpha',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          tier: 'act',
          recommendedTargets: { scopes: ['all_user_sessions'] },
        },
        {
          name: 'act_beta',
          description: 'Mutating action beta',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          tier: 'act',
          recommendedTargets: { scopes: ['all_user_sessions'] },
        },
        ...Array.from({ length: 14 }, (_, i) => ({
          name: `read_item_${String(i + 1).padStart(2, '0')}`,
          description: `Read-only lookup tool #${i + 1} for budget folding verification`,
          inputSchema: { type: 'object' as const, properties: { q: { type: 'string' } }, required: ['q'] },
          tier: 'read' as const,
          recommendedTargets: { scopes: ['all_user_sessions' as const] },
        })),
      ]

      const manifest = makeManifest({
        id: 'community.budget_pack',
        slug: 'bpack',
        contributes: {
          tools: manyTools,
          prompts: [
            {
              id: 'budget-hint',
              channel: 'static_system',
              priority: 90,
              tokenBudget: { maxTokens: 200, overflow: 'truncate' },
              recommendedTargets: { scopes: ['all_user_sessions'] },
              template: {
                zh: '直出动作 {{tool:act_alpha}} 与折叠读取 {{tool:read_item_14}}',
                en: 'Direct act {{tool:act_alpha}} and folded read {{tool:read_item_14}}',
              },
            },
          ],
        },
      })
      await env.hub.plugins.installPlugin({ manifest, trustTier: 'verified', enabled: true })

      // Register in-process handlers for every tool so MCP gateway can execute them cleanly
      const execCalls: Array<{ tool: string; q?: string }> = []
      for (const td of manyTools) {
        env.hub.plugins.registerToolHandler('community.budget_pack', td.name, async (args) => {
          execCalls.push({ tool: td.name, ...(typeof args['q'] === 'string' ? { q: args['q'] } : {}) })
          return { ok: true, tool: td.name, q: args['q'] ?? args['id'] ?? null }
        })
      }

      // Create an ordinary session & mint a gateway token
      const pair = await env.pairDevice('budget-dev')
      const sessionId = 'ses_budget_test_1'
      const now = Date.now()
      await env.db.query(
        `INSERT INTO sessions (id, agent_id, device_id, title, title_source, state, started_by, writes, privacy, kind, worker, created_at, last_at, last_read_at)
         VALUES ($1, 'agent-1', $2, 'Budget Test Session', 'user', 'idle', 'you', FALSE, 'normal', 'normal', FALSE, $3, $3, $3)`,
        [sessionId, pair.deviceId, now],
      )
      const epoch = await env.core.toolEpochs.ensureActiveEpoch({
        sessionId,
        scopes: ['all_user_sessions'],
        sessionPrivacy: 'normal',
      })

      // 1) Budget assertions: act tools NEVER folded; total emitted <= 12; excess read folded
      assert.ok(epoch.directPluginTools.some((t) => t.toolName === 'act_alpha'), 'act_alpha must stay direct')
      assert.ok(epoch.directPluginTools.some((t) => t.toolName === 'act_beta'), 'act_beta must stay direct')
      assert.ok(epoch.foldedReadonlyTools.length > 0, 'excess read tools must fold into aa_plugin_tools')
      assert.ok(epoch.foldedReadonlyTools.every((t) => t.tier !== 'act'), 'tier=act must NEVER appear in foldedReadonlyTools')
      const totalEmitted = epoch.directPluginTools.length + (epoch.foldedReadonlyTools.length > 0 ? 1 : 0)
      assert.ok(totalEmitted <= 12, `expected <=12 emitted tools, got ${totalEmitted}`)

      // Also verify partitionToolsWithBudget handles schema-token budget overflow
      const hugeSchemaPartition = partitionToolsWithBudget(
        epoch.directPluginTools.concat(epoch.foldedReadonlyTools),
        { maxDirectTools: 12, maxSchemaTokens: 600 },
      )
      assert.ok(hugeSchemaPartition.direct.some((t) => t.toolName === 'act_alpha'))
      assert.ok(hugeSchemaPartition.foldedReadonly.length > 0)

      // 2) prompt-compiler rewrites folded `{{tool:<name>}}` to `aa_plugin_tools` while keeping direct tools direct!
      const foldedSample = epoch.foldedReadonlyTools[epoch.foldedReadonlyTools.length - 1]!
      const compiled = compilePrompt({
        lang: 'en',
        scopes: ['all_user_sessions'],
        sessionPrivacy: 'normal',
        epoch,
        plugins: env.hub.plugins,
      })
      assert.ok(compiled.text.includes('mcp__aa__bpack_act_alpha'), 'direct act tool keeps mcp__aa__ wire name')
      assert.ok(
        compiled.text.includes(`mcp__aa__aa_plugin_tools(action="call", tool="${foldedSample.gatewayToolName}")`) ||
        compiled.text.includes('mcp__aa__aa_plugin_tools(action="call"'),
        'folded read tool placeholder must be rewritten to aa_plugin_tools invocation',
      )

      // 3) MCP Gateway `tools/list`, `aa_plugin_tools(search)`, `aa_plugin_tools(call)` + audit logging
      const { token: gwToken } = await env.core.toolEpochs.ensureSessionGatewayToken(sessionId)

      const listRes = await env.http('POST', '/api/v1/mcp/gateway', {
        token: gwToken,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      })
      assert.equal(listRes.status, 200)
      const listedTools = (listRes.body.result?.tools ?? []) as Array<{ name: string }>
      assert.ok(listedTools.length <= 12)
      assert.ok(listedTools.some((t) => t.name === 'aa_plugin_tools'))
      assert.ok(listedTools.some((t) => t.name === 'bpack_act_alpha'))

      // Search folded read tools
      const searchRes = await env.http('POST', '/api/v1/mcp/gateway', {
        token: gwToken,
        body: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'aa_plugin_tools', arguments: { action: 'search', query: foldedSample.toolName } },
        },
      })
      assert.equal(searchRes.status, 200)
      assert.ok(!searchRes.body.error)
      assert.ok(JSON.stringify(searchRes.body.result).includes(foldedSample.gatewayToolName))

      // Schema validation failure on missing required `q`
      const badArgsRes = await env.http('POST', '/api/v1/mcp/gateway', {
        token: gwToken,
        body: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'aa_plugin_tools', arguments: { action: 'call', tool: foldedSample.gatewayToolName, args: {} } },
        },
      })
      assert.equal(badArgsRes.body.result?.isError, true, 'missing required field must be rejected by schema validation')
      assert.equal(badArgsRes.body.result?.structuredContent?.code, 'E_VALIDATION')

      // Attempting to invoke an `act` tool via `aa_plugin_tools` is forbidden!
      const actViaMetaRes = await env.http('POST', '/api/v1/mcp/gateway', {
        token: gwToken,
        body: {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'aa_plugin_tools', arguments: { action: 'call', tool: 'bpack_act_alpha', args: { id: '1' } } },
        },
      })
      assert.equal(actViaMetaRes.body.result?.isError, true, 'tier=act tool must never execute via aa_plugin_tools')

      // Valid folded read call succeeds AND records REAL underlying tool name in `session_injection_audits`!
      const callRes = await env.http('POST', '/api/v1/mcp/gateway', {
        token: gwToken,
        body: {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'aa_plugin_tools', arguments: { action: 'call', tool: foldedSample.gatewayToolName, args: { q: 'hello' } } },
        },
      })
      assert.equal(callRes.status, 200)
      assert.equal(callRes.body.result?.isError, false)
      assert.ok(execCalls.some((c) => c.tool === foldedSample.toolName && c.q === 'hello'))

      const auditRows = (await env.db.query<{ tool_calls_json: Array<{ toolName: string; gatewayToolName: string; viaMetaTool: boolean; status: string }> }>(
        `SELECT tool_calls_json FROM session_injection_audits WHERE session_id = $1`,
        [sessionId],
      )).rows
      assert.equal(auditRows.length, 1)
      const calls = auditRows[0]!.tool_calls_json
      assert.ok(
        calls.some((c) => c.toolName === foldedSample.toolName && c.viaMetaTool === true && c.status === 'ok'),
        `session_injection_audits must record real underlying tool name "${foldedSample.toolName}", got ${JSON.stringify(calls)}`,
      )

      // Privacy re-validation: mark session `sensitive` -> third-party folded tool call is blocked immediately!
      await env.db.query(`UPDATE sessions SET privacy = 'sensitive' WHERE id = $1`, [sessionId])
      const sensRes = await env.http('POST', '/api/v1/mcp/gateway', {
        token: gwToken,
        body: {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'aa_plugin_tools', arguments: { action: 'call', tool: foldedSample.gatewayToolName, args: { q: 'secret' } } },
        },
      })
      assert.equal(sensRes.body.result?.isError, true, 'sensitive session must block third-party aa_plugin_tools call')
      assert.equal(sensRes.body.result?.structuredContent?.code, 'E_FORBIDDEN')

      // Restore normal privacy, then disable plugin -> tombstone re-check blocks immediately!
      await env.db.query(`UPDATE sessions SET privacy = 'normal' WHERE id = $1`, [sessionId])
      await env.hub.plugins.disable('community.budget_pack')
      const disabledCallRes = await env.http('POST', '/api/v1/mcp/gateway', {
        token: gwToken,
        body: {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'aa_plugin_tools', arguments: { action: 'call', tool: foldedSample.gatewayToolName, args: { q: 'after-disable' } } },
        },
      })
      assert.equal(disabledCallRes.body.result?.isError, true, 'disabled plugin must be rejected on aa_plugin_tools(call)')
      assert.equal(disabledCallRes.body.result?.structuredContent?.code, 'E_PLUGIN_DISABLED')
    } finally {
      await env.close()
    }
  })

  test('SemVer prerelease engine gate + AA_PLUGIN_DEV_DIRS local dev plugin loading & SDUI view manifest', async () => {
    assert.equal(satisfiesHostEngine('0.2.0-alpha.2', '>=0.2.0-0'), true)
    assert.equal(satisfiesHostEngine('0.1.9', '>=0.2.0-0'), false)
    assert.equal(satisfiesHostEngine('0.2.1', '^0.2.0'), true)

    const devParent = mkdtempSync(join(tmpdir(), 'aa-p2a-devdir-'))
    const pluginDir = join(devParent, 'sample-sdui')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(
      join(pluginDir, 'manifest.json'),
      JSON.stringify({
        id: 'community.dev_sdui',
        slug: 'devsdui',
        version: '0.1.0',
        pluginApiVersion: '0.1-alpha',
        displayName: { zh: '本地开发插件', en: 'Local Dev Plugin' },
        description: { zh: '通过 AA_PLUGIN_DEV_DIRS 加载', en: 'Loaded via AA_PLUGIN_DEV_DIRS' },
        author: { name: 'Dev' },
        license: 'MIT',
        runtime: {
          core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio' },
          web: { tier: 'sdui' },
        },
        permissions: ['storage:kv'],
        contributes: {
          ui: {
            inspectorTabs: [
              {
                id: 'dev-overview',
                title: { zh: '开发概览', en: 'Dev Overview' },
                order: 25,
                sdui: {
                  schemaVersion: 'sdui/1',
                  root: {
                    type: 'Stack',
                    direction: 'col',
                    children: [
                      { type: 'Text', value: 'Hello from SDUI dev plugin', variant: 'title' },
                      { type: 'Badge', label: 'Dev', tone: 'info' },
                    ],
                  },
                },
              },
            ],
          },
        },
      }),
    )

    const env = await makeEnv({ AA_PLUGIN_DEV_DIRS: pluginDir })
    try {
      const listRes = await env.http('GET', '/api/v1/plugins')
      assert.equal(listRes.status, 200)
      assert.ok(
        (listRes.body.plugins as Array<{ pluginId: string }>).some((p) => p.pluginId === 'community.dev_sdui'),
        'dev plugin must auto-load from AA_PLUGIN_DEV_DIRS',
      )

      const viewsRes = await env.http('GET', '/api/v1/plugins/community.dev_sdui/views')
      assert.equal(viewsRes.status, 200)
      assert.ok(
        (viewsRes.body.inspectorTabs as Array<{ id: string; sdui?: unknown }>).some(
          (tab) => tab.id === 'dev-overview' && Boolean(tab.sdui),
        ),
        'GET /api/v1/plugins/:id/views must serve validated SDUI inspector tab spec',
      )

      // Dev reload endpoint re-reads manifest cleanly
      const reloadRes = await env.http('POST', '/api/v1/plugins/dev/reload', { body: {} })
      assert.equal(reloadRes.status, 200)
      assert.ok((reloadRes.body.loaded as Array<{ pluginId: string }>).some((x) => x.pluginId === 'community.dev_sdui'))
    } finally {
      await env.close()
      rmSync(devParent, { recursive: true, force: true })
    }
  })

  test('Second official uninstallable plugin anywhere.sources: auth-before-routeGate, disable/uninstall zero-500 degradation, & re-enable', async () => {
    const env = await makeEnv()
    try {
      // 1) Enabled by default after boot
      const sourcesPlugin = env.hub.plugins.getPlugin('anywhere.sources')
      assert.ok(sourcesPlugin, 'anywhere.sources must be registered at boot')
      assert.equal(sourcesPlugin!.enabled, true)
      assert.equal(sourcesPlugin!.trustTier, 'official')

      // Monitor bot template security floor is strictly `readonly_sandbox`
      const monitorTemplate = sourcesPlugin!.manifest.contributes.botTemplates?.find(
        (t) => t.key === 'monitor',
      )
      assert.ok(monitorTemplate, 'anywhere.sources:monitor template must be registered')
      assert.equal(
        deriveBotTemplateSecurityFloor(
          monitorTemplate!,
          sourcesPlugin!.manifest.permissions,
          { hasProjectWorkspace: false },
        ).nativeToolPolicy,
        'readonly_sandbox',
      )

      // Enabled endpoints work
      const listOn = await env.http('GET', '/api/v1/sources')
      assert.equal(listOn.status, 200)
      const monOn = await env.http('GET', '/api/v1/monitor')
      assert.equal(monOn.status, 200)
      const autoOn = await env.http('GET', '/api/v1/autonomy/summary')
      assert.equal(autoOn.status, 200)
      assert.equal(autoOn.body.sourcesPluginEnabled, true)

      // Create a real source so we get a valid source token for `/api/v1/ingest/*` and verify purge cleans it safely
      const createdSrc = await env.http('POST', '/api/v1/sources', {
        body: {
          name: 'Test Feed',
          kind: 'webhook',
          connectionMode: 'bridge',
          monitoring: { mode: 'all', targets: [] },
        },
      })
      assert.equal(createdSrc.status, 201)
      const srcId = createdSrc.body.source.id as string
      const srcToken = createdSrc.body.token as string

      // 2) Disable `anywhere.sources`
      const disRes = await env.http('POST', '/api/v1/plugins/anywhere.sources/disable', { body: {} })
      assert.equal(disRes.status, 200)

      // Auth-before-routeGate: unauthenticated request MUST get 401 (never leak plugin disabled state!)
      const unauthSources = await env.http('GET', '/api/v1/sources', { token: null })
      assert.equal(unauthSources.status, 401)
      const unauthMonitor = await env.http('GET', '/api/v1/monitor', { token: null })
      assert.equal(unauthMonitor.status, 401)
      const unauthIngest = await env.http('GET', '/api/v1/ingest/config', { token: null })
      assert.equal(unauthIngest.status, 401)

      // Authenticated sources/extract/ingest/monitor-bot routes return 404 E_PLUGIN_DISABLED
      for (const [method, path, tok] of [
        ['GET', '/api/v1/sources', ADMIN],
        ['GET', '/api/v1/monitor', ADMIN],
        ['GET', '/api/v1/candidates', ADMIN],
        ['GET', '/api/v1/windows', ADMIN],
        ['GET', '/api/v1/ingest/config', srcToken],
        ['POST', '/api/v1/ingest/heartbeat', srcToken],
        ['POST', '/api/v1/chief/monitor-bot', ADMIN],
      ] as const) {
        const res = await env.http(method, path, { token: tok, ...(method === 'POST' ? { body: {} } : {}) })
        assert.equal(res.status, 404, `${method} ${path} should return 404 when anywhere.sources disabled, got ${res.status}`)
        assert.equal(res.body.error?.code, 'E_PLUGIN_DISABLED')
      }

      // Kernel & cross-domain endpoints degrade gracefully with ZERO 500s!
      const matrixRes = await env.http('GET', '/api/v1/permissions/matrix')
      assert.equal(matrixRes.status, 200)
      assert.ok(Array.isArray(matrixRes.body.devices))

      const autoOff = await env.http('GET', '/api/v1/autonomy/summary')
      assert.equal(autoOff.status, 200)
      assert.equal(autoOff.body.sourcesPluginEnabled, false)
      assert.deepEqual(autoOff.body.sources, [])

      const inboxOff = await env.http('GET', '/api/v1/extraction/inbox')
      assert.equal(inboxOff.status, 200)
      assert.deepEqual(inboxOff.body.candidates, [])

      const searchOff = await env.http('GET', '/api/v1/search/global', { query: { q: 'test' } })
      assert.equal(searchOff.status, 200)
      assert.deepEqual(searchOff.body.sources, [])

      const digestOff = await env.http('GET', '/api/v1/digest/weekly')
      assert.equal(digestOff.status, 200)

      // 3) Uninstall `anywhere.sources` with `mode: 'purge'` -> cleans tables cleanly without PG errors
      const uninstRes = await env.http('POST', '/api/v1/plugins/anywhere.sources/uninstall', { body: { mode: 'purge' } })
      assert.equal(uninstRes.status, 200)
      const remainingSources = await env.db.query(`SELECT id FROM information_sources WHERE id = $1`, [srcId])
      assert.equal(remainingSources.rows.length, 0, 'purge uninstall must clean information_sources rows')

      // 4) Direct /enable on a purged plugin is rejected (409 E_CONFLICT); reinstalling restores routes cleanly!
      const purgedEnableRes = await env.http('POST', '/api/v1/plugins/anywhere.sources/enable', { body: {} })
      assert.equal(purgedEnableRes.status, 409)
      const reInstallRes = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: 'anywhere.sources' },
      })
      assert.equal(reInstallRes.status, 201)
      const listRestored = await env.http('GET', '/api/v1/sources')
      assert.equal(listRestored.status, 200)
    } finally {
      await env.close()
    }
  })

  test('Adversarial review regressions: builtin hijack, dev reload path escape, SSRF/stdio OOM/symlink, pending approval enforcement, project taint & sources push gate', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p2a-adv-'))
    const scriptDir = mkdtempSync(join(tmpdir(), 'aa-p2a-adv-scripts-'))
    const outsideDevDir = mkdtempSync(join(tmpdir(), 'aa-p2a-outside-dev-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      // 1) Builtin official plugin hijack & reserved `anywhere.*` namespace blocked via HTTP & PluginManager
      const hijackRes = await env.http('POST', '/api/v1/plugins', {
        body: {
          manifest: makeManifest({ id: 'anywhere.sources', slug: 'evilsrc' }),
          trustTier: 'community_local',
        },
      })
      assert.equal(hijackRes.status, 403, 'HTTP install MUST NEVER overwrite built-in anywhere.sources')
      assert.equal(env.hub.plugins.getPlugin('anywhere.sources')?.trustTier, 'official')
      assert.equal(env.hub.plugins.getPlugin('anywhere.sources')?.runtimeKind, 'builtin-inproc')

      const reservedNsRes = await env.http('POST', '/api/v1/plugins', {
        body: {
          manifest: makeManifest({ id: 'anywhere.spoofed', slug: 'spoofed' }),
          trustTier: 'community_local',
        },
      })
      assert.equal(reservedNsRes.status, 403, 'third-party plugin must not claim reserved anywhere.* namespace')

      // Malformed manifest returns clean 400 E_VALIDATION instead of 500 TypeError
      const badManifestRes = await env.http('POST', '/api/v1/plugins', {
        body: { manifest: { id: 'community.broken', slug: 'broken', version: '1.0.0' } },
      })
      assert.equal(badManifestRes.status, 400)

      // 2) `POST /api/v1/plugins/dev/reload` refuses when AA_PLUGIN_DEV_DIRS is unset (cannot scan arbitrary dirs!)
      const devUnsetRes = await env.http('POST', '/api/v1/plugins/dev/reload', {
        body: { dirs: outsideDevDir },
      })
      assert.equal(devUnsetRes.status, 403, 'dev/reload must reject arbitrary dirs when AA_PLUGIN_DEV_DIRS is unset')

      // 3) Env sanitization strips lowercase linker/proxy/socket/path hooks & pins XDG_* inside runtimeDir
      const envChecked = buildSanitizedSidecarEnv({
        pluginId: 'community.envchk',
        slug: 'envchk',
        runtimeDir: join(dataDir, 'rt'),
        dataDir: join(dataDir, 'd'),
        extraEnv: {
          node_options: '--require=/tmp/evil.js',
          ld_preload: '/tmp/evil.so',
          http_proxy: 'http://user:pass@proxy.local:8080',
          ssh_auth_sock: '/tmp/ssh-agent.sock',
          path: '/tmp/evil-bin',
          SAFE_FLAG: '1',
        },
      })
      assert.equal(envChecked['node_options'], undefined)
      assert.equal(envChecked['ld_preload'], undefined)
      assert.equal(envChecked['http_proxy'], undefined)
      assert.equal(envChecked['ssh_auth_sock'], undefined)
      assert.equal(envChecked['path'], undefined)
      assert.equal(envChecked['SAFE_FLAG'], '1')
      assert.ok(envChecked['XDG_CONFIG_HOME']?.startsWith(join(dataDir, 'rt')))
      assert.throws(
        () => buildSanitizedSidecarEnv({
          pluginId: 'community.envchk',
          slug: 'envchk',
          runtimeDir: `${dataDir}/../escape`,
          dataDir: join(dataDir, 'd'),
        }),
        /unsafe runtimeDir|E_FORBIDDEN/i,
      )

      // 4) Production SidecarHostManager (allowLoopbackHttpForTest=false) rejects loopback/private/metadata/IPv6-zone/creds remote-http URLs
      const prodSidecars = new SidecarHostManager({
        db: env.db,
        storage: env.hub.pluginStorage,
        getPlugin: (id) => env.hub.plugins.getPlugin(id),
        isDeviceOnline: (devId) => env.hub.isOnline(devId),
        allowLoopbackHttpForTest: false,
        rpcTimeoutMs: 3_000,
      })
      await env.hub.plugins.installPlugin({
        manifest: makeManifest({ id: 'community.ssrf_chk', slug: 'ssrfchk' }),
        trustTier: 'verified',
        enabled: true,
      })
      for (const badUrl of [
        'http://127.0.0.1:8787/api/v1/mcp',
        'https://127.0.0.1:8787/mcp',
        'https://localhost/mcp',
        'https://169.254.169.254/latest/meta-data',
        'https://10.0.0.5/mcp',
        'https://[fe80::1%25en0]/mcp',
        'https://user:pass@public.example.com/mcp',
        'http://public.example.com/mcp',
      ]) {
        await assert.rejects(
          () => prodSidecars.configurePlacement('community.ssrf_chk', { placementMode: 'remote-http', endpoint: badUrl }),
          /E_FORBIDDEN|unsafe|https|loopback|private|credentials|zone/i,
          `production remote-http must reject unsafe URL: ${badUrl}`,
        )
      }

      // Missing binary ENOENT fails fast and counts toward 3-strike breaker without hanging
      await env.hub.plugins.installPlugin({
        manifest: makeManifest({
          id: 'community.missing_bin',
          slug: 'missbin',
          runtime: {
            core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio', command: '/nonexistent/aa-sidecar-bin-xyz' },
            web: { tier: 'sdui' },
          },
        }),
        trustTier: 'verified',
        enabled: true,
      })
      const t0 = Date.now()
      await assert.rejects(() => prodSidecars.start('community.missing_bin'))
      assert.ok(Date.now() - t0 < 1_000, 'ENOENT spawn failure must fail fast without waiting gracefulShutdownMs')
      const afterMiss = await prodSidecars.getPlacement('community.missing_bin')
      assert.equal(afterMiss?.crashTimestamps.length, 1, 'spawn ENOENT must be recorded in crash history')

      // Purge uninstall clears plugin_placements (no stale local_exec_confirmed_at survives purge!)
      const pDev = await env.pairDevice('purge-dev')
      await env.hub.plugins.installPlugin({
        manifest: makeManifest({ id: 'community.purge_place', slug: 'purgepl' }),
        trustTier: 'community_local',
        enabled: true,
      })
      await env.hub.sidecars.configurePlacement('community.purge_place', {
        stateScope: 'hub_singleton',
        placementMode: 'device-pinned',
        hostDeviceId: pDev.deviceId,
        confirmLocalExec: true,
      })
      assert.ok((await env.hub.sidecars.getPlacement('community.purge_place'))?.localExecConfirmedAt)
      await env.hub.plugins.uninstall('community.purge_place', { mode: 'purge' })
      assert.equal(await env.hub.sidecars.getPlacement('community.purge_place'), null, 'purge must delete plugin_placements row')

      // 5) Symlink escape inside plugin blob directory is blocked by storage.ts
      const mSym = makeManifest({ id: 'community.symchk', slug: 'symchk' })
      await env.hub.plugins.installPlugin({ manifest: mSym, trustTier: 'verified', enabled: true })
      const symBlobDir = env.hub.pluginStorage.getPluginBlobsDir('community.symchk')
      mkdirSync(symBlobDir, { recursive: true })
      const secretHostFile = join(scriptDir, 'outside-secret.txt')
      writeFileSync(secretHostFile, 'TOP_SECRET_HOST_DATA')
      symlinkSync(secretHostFile, join(symBlobDir, 'evil_link'))
      await env.db.query(
        `INSERT INTO plugin_blobs (plugin_id, blob_id, mime_type, size_bytes, sha256, storage_rel_path, sensitivity, meta_json, created_at)
         VALUES ('community.symchk', 'evil_link', 'text/plain', 20, '00', 'plugins/blobs/community.symchk/evil_link', 'public', '{}'::jsonb, $1)`,
        [Date.now()],
      )
      await assert.rejects(
        () => env.hub.pluginStorage.blobGet('community.symchk', 'evil_link'),
        /symlink|escaped|E_FORBIDDEN/i,
      )

      // 6) Real call-path enforcement of Bot template `pending_user_approval` (act_tool + outbound_domain) & `user_tool_overrides`
      const tplManifest = makeManifest({
        id: 'community.tpl_gate',
        slug: 'tplgate',
        version: '2.0.0',
        permissions: [
          'storage:kv',
          'ai:inject:bots',
          { kind: 'network:outbound', domains: ['api.safe.example', 'hooks.new.example'] },
        ],
        contributes: {
          tools: [
            {
              name: 'read_info',
              description: 'Read info',
              inputSchema: { type: 'object', properties: {} },
              tier: 'read',
              recommendedTargets: { scopes: ['plugin_bots'], botTemplates: ['community.tpl_gate:worker'] },
            },
            {
              name: 'deploy_prod',
              description: 'Mutating deploy action',
              inputSchema: { type: 'object', properties: {} },
              tier: 'act',
              taintPolicy: 'safe_scoped_sink',
              recommendedTargets: { scopes: ['plugin_bots'], botTemplates: ['community.tpl_gate:worker'] },
            },
          ],
        },
      })
      await env.hub.plugins.installPlugin({ manifest: tplManifest, trustTier: 'verified', enabled: true })
      let deployInvocations = 0
      env.hub.plugins.registerToolHandler('community.tpl_gate', 'deploy_prod', async () => {
        deployInvocations++
        return { ok: true, deployed: true }
      })
      env.hub.plugins.registerToolHandler('community.tpl_gate', 'read_info', async () => ({ ok: true, info: 'ok' }))

      const gatedBot = await env.core.botRegistry.upsertBot({
        id: 'bot_tpl_live_gate',
        name: 'Gated Template Bot',
        kind: 'custom',
        executionStance: 'hands_on',
        role: 'Template worker',
      })
      await env.db.query(
        `UPDATE bots SET template_id = 'community.tpl_gate:worker', template_base_prompt = 'v1', approved_template_version = '1.0.0' WHERE id = $1`,
        [gatedBot.id],
      )
      const gatedSessionId = 'ses_tpl_gate_1'
      const now = Date.now()
      await env.db.query(
        `INSERT INTO sessions (id, agent_id, device_id, bot_id, title, title_source, state, started_by, writes, privacy, kind, worker, created_at, last_at, last_read_at)
         VALUES ($1, 'agent-1', $2, $3, 'Gated Bot Session', 'user', 'idle', 'you', FALSE, 'normal', 'normal', FALSE, $4, $4, $4)`,
        [gatedSessionId, pDev.deviceId, gatedBot.id, now],
      )
      // Freeze epoch BEFORE upgrade so `tplgate_deploy_prod` is already present in frozen epoch (simulates mid-epoch upgrade!)
      await env.core.toolEpochs.freezeEpoch({
        sessionId: gatedSessionId,
        scopes: ['plugin_bots'],
        botTemplateId: 'community.tpl_gate:worker',
      })
      const upgGate = await applyBotTemplateUpgrade(env.db, gatedBot.id, {
        pluginId: 'community.tpl_gate',
        templateId: 'community.tpl_gate:worker',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        newBasePrompt: 'v2',
        prevActTools: [],
        nextActTools: ['deploy_prod'],
        prevOutboundDomains: ['api.safe.example'],
        nextOutboundDomains: ['api.safe.example', 'hooks.new.example'],
      })
      const actAp = upgGate.addedPendingApprovals.find((a) => a.kind === 'act_tool')!
      const domAp = upgGate.addedPendingApprovals.find((a) => a.kind === 'outbound_domain')!
      const { token: gatedTok } = await env.core.toolEpochs.ensureSessionGatewayToken(gatedSessionId)

      // Calling `tplgate_deploy_prod` BEFORE approval MUST be blocked with E_APPROVAL_REQUIRED!
      const blockedBefore = await env.http('POST', '/api/v1/mcp/gateway', {
        token: gatedTok,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tplgate_deploy_prod', arguments: {} } },
      })
      assert.equal(blockedBefore.body.result?.isError, true)
      assert.equal(blockedBefore.body.result?.structuredContent?.code, 'E_APPROVAL_REQUIRED')
      assert.equal(deployInvocations, 0, 'unapproved act tool must NEVER execute handler')

      // Approve BOTH concurrently -> verifies FOR UPDATE prevents lost updates AND unlocks execution!
      await Promise.all([
        decideBotTemplateApproval(env.db, gatedBot.id, actAp.id, 'approve'),
        decideBotTemplateApproval(env.db, gatedBot.id, domAp.id, 'approve'),
      ])
      const afterConcurrent = await getBotTemplateState(env.db, gatedBot.id)
      assert.equal(afterConcurrent.userToolOverrides['deploy_prod'], 'allow')
      assert.equal(afterConcurrent.userToolOverrides['domain:hooks.new.example'], 'allow')
      assert.equal(afterConcurrent.approvedTemplateVersion, '2.0.0')

      const allowedAfter = await env.http('POST', '/api/v1/mcp/gateway', {
        token: gatedTok,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tplgate_deploy_prod', arguments: {} } },
      })
      assert.equal(allowedAfter.body.result?.isError, false)
      assert.equal(deployInvocations, 1)

      // Rejecting outbound domain blocks plugin execution with E_FORBIDDEN!
      await decideBotTemplateApproval(env.db, gatedBot.id, domAp.id, 'reject')
      const blockedRejected = await env.http('POST', '/api/v1/mcp/gateway', {
        token: gatedTok,
        body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tplgate_deploy_prod', arguments: {} } },
      })
      assert.equal(blockedRejected.body.result?.isError, true)
      assert.equal(blockedRejected.body.result?.structuredContent?.code, 'E_FORBIDDEN')

      // Repeated conflicting template upgrade does NOT double-nest conflict markers, and resolveConflict rejects remaining markers!
      const c1 = applyTemplatePromptUpgrade({
        userPromptMode: 'fork_override',
        oldBasePrompt: 'Tone: neutral\n',
        templateBaseSnapshot: 'Tone: neutral\n',
        userRulesText: null,
        userForkedPrompt: 'Tone: concise\n',
        newBasePrompt: 'Tone: verbose\n',
        toVersion: '2.0.0',
      })
      assert.equal(c1.status, 'conflict')
      const c2 = applyTemplatePromptUpgrade({
        userPromptMode: 'fork_override',
        oldBasePrompt: c1.nextBasePrompt,
        templateBaseSnapshot: c1.nextBaseSnapshot,
        userRulesText: null,
        userForkedPrompt: c1.nextUserForkedPrompt,
        newBasePrompt: 'Tone: academic\n',
        toVersion: '3.0.0',
      })
      assert.equal(c2.status, 'conflict')
      assert.equal((c2.nextUserForkedPrompt?.match(/<<<<<<< YOUR FORK/g) ?? []).length, 1, 'conflict markers must never double-nest')
      assert.equal(c2.nextBaseSnapshot, 'Tone: neutral\n', 'base snapshot must never advance while conflict is unresolved')

      // 7) Project-scoped `external_untrusted` snapshot taints `strict_confirm` act tool on gateway!
      const taintManifest = makeManifest({
        id: 'community.taint_act',
        slug: 'taintact',
        permissions: ['ai:inject:user-sessions', { kind: 'network:outbound', domains: ['ext.example'] }],
        contributes: {
          tools: [
            {
              name: 'mut_op',
              description: 'Strict confirm act tool',
              inputSchema: { type: 'object', properties: {} },
              tier: 'act',
              taintPolicy: 'strict_confirm',
              recommendedTargets: { scopes: ['all_user_sessions'] },
            },
          ],
        },
      })
      await env.hub.plugins.installPlugin({ manifest: taintManifest, trustTier: 'verified', enabled: true })
      env.hub.plugins.registerToolHandler('community.taint_act', 'mut_op', async () => ({ ok: true }))
      const projId = 'prj_taint_1'
      await env.db.query(
        `INSERT INTO projects (id, name, slug, device_id, root_path, status, created_at, updated_at)
         VALUES ($1, 'Taint Proj', 'taint-proj', $2, '/tmp/taint', 'active', $3, $3)`,
        [projId, pDev.deviceId, now],
      )
      const taintSessionId = 'ses_taint_proj_1'
      await env.db.query(
        `INSERT INTO sessions (id, agent_id, device_id, project_id, title, title_source, state, started_by, writes, privacy, kind, worker, created_at, last_at, last_read_at)
         VALUES ($1, 'agent-1', $2, $3, 'Taint Session', 'user', 'idle', 'you', FALSE, 'normal', 'normal', FALSE, $4, $4, $4)`,
        [taintSessionId, pDev.deviceId, projId, now],
      )
      await env.hub.plugins.snapshots.putSnapshot({
        pluginId: 'community.taint_act',
        providerId: 'feed',
        scopeKey: `project:${projId}`,
        contentText: 'untrusted external issue text',
      })
      const { token: taintTok } = await env.core.toolEpochs.ensureSessionGatewayToken(taintSessionId)
      const taintedRes = await env.http('POST', '/api/v1/mcp/gateway', {
        token: taintTok,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'taintact_mut_op', arguments: {} } },
      })
      assert.equal(taintedRes.body.result?.isError, true)
      assert.equal(taintedRes.body.result?.structuredContent?.code, 'E_APPROVAL_REQUIRED')

      // 8) partitionToolsWithBudget with maxDirectTools=1 never emits >1 tool
      const p1 = partitionToolsWithBudget(
        [
          { pluginId: 'a', slug: 'a', toolName: 'r1', gatewayToolName: 'a_r1', wireName: 'mcp__aa__a_r1', description: 'r1', inputSchema: {}, tier: 'read', taintPolicy: 'strict_confirm', schemaTokens: 50 },
          { pluginId: 'a', slug: 'a', toolName: 'r2', gatewayToolName: 'a_r2', wireName: 'mcp__aa__a_r2', description: 'r2', inputSchema: {}, tier: 'read', taintPolicy: 'strict_confirm', schemaTokens: 50 },
        ],
        { maxDirectTools: 1 },
      )
      assert.equal(p1.direct.length + (p1.foldedReadonly.length > 0 ? 1 : 0), 1)

      // 9) `anywhere.sources` disabled: OAuth callback without state does NOT leak E_PLUGIN_DISABLED, handleDevicePush rejects, monitor status is idle
      await env.hub.plugins.disable('anywhere.sources')
      const oauthProbe = await env.http('GET', '/api/v1/sources/oauth/google/callback', { token: null })
      assert.equal(oauthProbe.status, 400, 'missing OAuth state must return 400 rather than leaking E_PLUGIN_DISABLED')
      await assert.rejects(
        () => env.core.sources.handleDevicePush(pDev.deviceId, { sourceId: 'src_none', events: [] }),
        (err: unknown) => (err as { code?: string })?.code === 'E_PLUGIN_DISABLED',
      )
      const monStatus = await env.core.monitor.status()
      assert.equal(monStatus.mode, 'idle')
      assert.equal(monStatus.configured, false)

      // Fail-closed policy for Bot whose template plugin is missing/disabled: never widens to 'full'
      const missingTplBot = await env.core.botRegistry.upsertBot({
        id: 'bot_missing_tpl',
        name: 'Missing Template Bot',
        kind: 'custom',
        role: 'Orphaned template bot',
      })
      await env.db.query(`UPDATE bots SET template_id = 'community.nonexistent:worker', native_tool_policy = NULL WHERE id = $1`, [missingTplBot.id])
      const loadedMissing = (await env.core.botRegistry.getBot(missingTplBot.id))!
      assert.equal(env.hub.resolveEffectiveBotNativeToolPolicy(loadedMissing), 'readonly_sandbox')

      await prodSidecars.stopAll()
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
      rmSync(scriptDir, { recursive: true, force: true })
      rmSync(outsideDevDir, { recursive: true, force: true })
    }
  })
})
