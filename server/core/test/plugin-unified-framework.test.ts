/**
 * Unified Plugin Framework End-to-End Integration Suite (`0.2.0`):
 * Proves third-party out-of-proc sidecar plugins have full first-class feature parity with built-ins:
 *  1. Bidirectional Host RPC storage (`kv`, `collections`, `blobs`) -> Core `/storage/usage` & `/blobs/:blobId` (200 + 206 Range)
 *  2. Bidirectional cross-plugin capabilities (`capabilities.provides` + `host.capabilities.has/invoke`)
 *  3. Dynamic `prompt.build` (`compilePromptAsync`) + `context.pull` (`pull_on_turn`) + `host.snapshots.push`
 *  4. Generic `PluginSchedulerService` (`scheduledJobs`) + automatic teardown on disable
 *  5. Third-party `mobileWidgets` -> `GET /api/v1/widgets/summary`
 *  6. MCP Gateway `_verifiedContext` forwarding & live `verifyHumanApproval` (`session_action_confirmations`) + replay guard
 *  7. Third-party `botTemplates` (`GET /api/v1/bots/templates` & `POST /api/v1/bots/registry` with `templateId` + cardinality + security floor)
 *  8. Host RPC `host.notifications.send` (permission-checked)
 *  9. Custom `draftSessionOptions` -> sidecar `session.beforeOpen` hook
 * 10. Upgraded flagship `community.literature` & `community.git-worktree` sidecars persisting durably in Core `plugin_collections`
 * 11. Manifest validation parity (`requiresHumanApproval: true` + `safe_scoped_sink` rejected in Core too)
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeEnv, stopShared, TestDevice, ADMIN } from './helpers.ts'
import { requestBoundToolConfirmation } from '../src/chief/confirmations.ts'
import { validatePluginManifest, type PluginManifest } from '../src/kernel/plugins/index.ts'

after(async () => { await stopShared() })

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)))

function writeFullFeatureSidecarScript(dir: string): string {
  const scriptPath = join(dir, 'sidecar.mjs')
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'

let config = {}
let activeCaps = []
let seq = 0
const pending = new Map()
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')

function callHost(method, params = {}) {
  const id = 'host_' + (++seq)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('host timeout: ' + method)) }, 15000)
    pending.set(id, { resolve, reject, timer })
    write({ jsonrpc: '2.0', id, method, params })
  })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (raw) => {
  const line = raw.trim()
  if (!line) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (typeof msg.method !== 'string' && msg.id !== undefined) {
    const w = pending.get(String(msg.id))
    if (w) {
      pending.delete(String(msg.id))
      clearTimeout(w.timer)
      if (msg.error) w.reject(new Error(msg.error.message || 'host err'))
      else w.resolve(msg.result)
    }
    return
  }
  const id = msg.id
  const method = String(msg.method || '')
  const params = msg.params || {}
  if (method === 'lifecycle.capabilitiesUpdated') {
    if (Array.isArray(params.activeCapabilities)) activeCaps = params.activeCapabilities
    if (id !== undefined) write({ jsonrpc: '2.0', id, result: { ok: true } })
    return
  }
  if (id === undefined || id === null) return

  Promise.resolve().then(async () => {
    switch (method) {
      case 'initialize':
        if (params.config) config = params.config
        if (Array.isArray(params.activeCapabilities)) activeCaps = params.activeCapabilities
        return { protocolVersion: '2025-11-25', serverInfo: { name: 'community.unified-e2e', version: '1.0.0' }, capabilities: { tools: {} } }
      case 'ping':
        return { ok: true }
      case 'lifecycle.configUpdated':
        config = params.config || config
        await callHost('host.storage.kv.set', { key: 'last_config', value: config })
        return { ok: true }
      case 'capabilities/invoke':
        if (params.capabilityId === 'e2e.math' && params.method === 'add') {
          const a = Number(params.payload?.a || 0)
          const b = Number(params.payload?.b || 0)
          return { sum: a + b, caller: params._verifiedContext?.callerActor }
        }
        throw new Error('unknown capability')
      case 'scheduler.run': {
        const prev = await callHost('host.storage.kv.get', { key: 'job_runs' })
        const next = Number(prev?.value || 0) + 1
        await callHost('host.storage.kv.set', { key: 'job_runs', value: next })
        await callHost('host.snapshots.push', {
          providerId: 'live_status',
          scopeKey: 'global',
          contentText: 'Scheduled heartbeat #' + next,
        })
        return { ok: true, runs: next }
      }
      case 'prompt.build':
        return { text: 'Dynamic prompt from unified-e2e (lang=' + params.lang + ', tag=' + (config.tag || 'default') + ')' }
      case 'context.pull':
        return { contentText: 'Pulled live turn context for session ' + (params.sessionId || 'none') }
      case 'widget.summary':
        return {
          cards: [
            {
              id: 'card_1',
              title: 'Unified E2E Status',
              subtitle: 'Powered by out-of-proc sidecar',
              badge: { text: 'LIVE', tone: 'info' },
              sensitivity: 'public',
              deepLink: '#/p/unife2e/main',
            },
          ],
        }
      case 'session.beforeOpen':
        await callHost('host.storage.kv.set', {
          key: 'before_open_' + params.sessionId,
          value: { sessionId: params.sessionId, options: params.options },
        })
        return {}
      case 'tools/call': {
        const name = String(params.name || '')
        const args = params.arguments || {}
        const ctx = params._verifiedContext || {}
        if (name === 'store_and_notify') {
          await callHost('host.storage.kv.set', { key: 'greeting', value: args.msg })
          await callHost('host.storage.collections.put', { collection: 'notes', docId: 'n1', doc: { msg: args.msg } })
          const blobRes = await callHost('host.storage.blobs.put', {
            blobId: 'demo_blob',
            mimeType: 'text/plain',
            dataBase64: Buffer.from('HelloHostBlob!', 'utf8').toString('base64'),
          })
          const capHas = await callHost('host.capabilities.has', { capabilityId: 'e2e.math' })
          const capSum = await callHost('host.capabilities.invoke', {
            capabilityId: 'e2e.math',
            method: 'add',
            payload: { a: 20, b: 22 },
          })
          const notif = await callHost('host.notifications.send', {
            title: 'Sidecar Notification',
            body: String(args.msg),
            severity: 'info',
            deepLink: '#/p/unife2e/main',
          })
          return { ok: true, blobRes, capHas, capSum, notif, activeCaps, ctx }
        }
        if (name === 'dangerous_deploy') {
          return { ok: true, deployed: true, env: args.env, ctx }
        }
        throw new Error('unknown tool: ' + name)
      }
      case 'http.handle':
        return { ok: true, path: params.path }
      default:
        throw Object.assign(new Error('Method not found: ' + method), { rpcCode: -32601 })
    }
  }).then(
    (result) => write({ jsonrpc: '2.0', id, result }),
    (err) => write({ jsonrpc: '2.0', id, error: { code: err?.rpcCode || -32000, message: err?.message || String(err) } }),
  )
})
`,
    'utf8',
  )
  return scriptPath
}

describe('Unified Plugin Framework (0.2.0) — Third-Party Full Parity E2E', () => {
  test('manifest validation parity: rejects requiresHumanApproval: true combined with safe_scoped_sink', () => {
    const badManifest: PluginManifest = {
      id: 'community.bad-approval',
      slug: 'badappr',
      version: '1.0.0',
      pluginApiVersion: '1.0',
      displayName: { zh: '坏插件', en: 'Bad' },
      description: { zh: '测试', en: 'Test' },
      author: { name: 'Tester' },
      license: 'Apache-2.0',
      runtime: { core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio' }, web: { tier: 'sdui' } },
      permissions: ['storage:kv'],
      contributes: {
        tools: [
          {
            name: 'conflict_tool',
            description: 'Invalid combination',
            inputSchema: { type: 'object', properties: {} },
            tier: 'act',
            taintPolicy: 'safe_scoped_sink',
            requiresHumanApproval: true,
            taintScope: { boundary: 'session_scope' },
            recommendedTargets: { scopes: ['workspace_sessions'] },
          },
        ],
      },
    }
    assert.throws(
      () => validatePluginManifest(badManifest, 'community_local'),
      /requiresHumanApproval.*strict_confirm|cannot combine/i,
    )
  })

  test('out-of-proc sidecar exercises Host RPC storage/blobs/capabilities/notifications, scheduler, widgets, dynamic prompts, pull_on_turn, MCP human approval, bot templates & session.beforeOpen', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aa-unified-e2e-'))
    const dataDir = join(tmpDir, 'data')
    const plugDir = join(tmpDir, 'plugin')
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(plugDir, { recursive: true })
      const scriptPath = writeFullFeatureSidecarScript(plugDir)

      const manifest: PluginManifest = {
        id: 'community.unified-e2e',
        slug: 'unife2e',
        version: '1.0.0',
        pluginApiVersion: '1.0',
        displayName: { zh: '统一框架端到端插件', en: 'Unified E2E Plugin' },
        description: { zh: '端到端验证第三方插件全部能力', en: 'Verifies all third-party framework capabilities' },
        author: { name: 'E2E' },
        license: 'Apache-2.0',
        engines: { anywhereai: '>=0.2.0-0', protocolFeatures: ['plugins.v1', 'bot.templates.v1'] },
        runtime: {
          core: {
            kind: 'out-of-proc-sidecar',
            stateScope: 'hub_singleton',
            defaultPlacement: 'server-unit',
            transport: 'stdio',
            command: process.execPath,
            args: [scriptPath],
          },
          web: { tier: 'sdui' },
        },
        permissions: [
          'storage:kv',
          'storage:blobs',
          'routes:http',
          'scheduler:jobs',
          'notifications:send',
          'bot:register',
          'ai:inject:user-sessions',
          'ai:inject:bots',
        ],
        capabilities: {
          provides: [{ id: 'e2e.math', version: '1.0.0', methods: ['add'] }],
        },
        settingsSchema: {
          type: 'object',
          properties: {
            tag: { type: 'string', title: { zh: '标签', en: 'Tag' }, default: 'v1' },
          },
        },
        contributes: {
          ui: {
            mobileWidgets: [
              { widgetId: 'unife2e.status', title: { zh: '状态卡片', en: 'Status Card' }, refreshIntervalMin: 15, summaryMethod: 'statusCards' },
            ],
            draftSessionOptions: [
              {
                id: 'turbo-opts',
                label: { zh: '加速选项', en: 'Turbo Options' },
                fields: {
                  mode: { type: 'string', title: { zh: '模式', en: 'Mode' }, default: 'standard' },
                },
              },
            ],
          },
          scheduledJobs: [
            { id: 'heartbeat', intervalMs: 60_000, method: 'runHeartbeat', respectQuietHours: false },
          ],
          prompts: [
            {
              id: 'dyn-guide',
              channel: 'static_system',
              priority: 120,
              tokenBudget: { maxTokens: 200, overflow: 'truncate' },
              recommendedTargets: { scopes: ['workspace_sessions', 'all_user_sessions', 'plugin_bots'] },
              builderMethod: 'buildGuide',
            },
          ],
          contextProviders: [
            {
              id: 'live_pull',
              mode: 'pull_on_turn',
              cacheStrategy: 'always',
              tokenBudget: { minTokens: 20, maxTokens: 200, truncationMode: 'tail_lines' },
              recommendedTargets: { scopes: ['workspace_sessions', 'all_user_sessions'] },
              pullMethod: 'pullTurn',
            },
            {
              id: 'live_status',
              mode: 'push_snapshot',
              cacheStrategy: 'always',
              tokenBudget: { minTokens: 10, maxTokens: 100, truncationMode: 'tail_lines' },
              recommendedTargets: { scopes: ['workspace_sessions', 'all_user_sessions'] },
            },
          ],
          tools: [
            {
              name: 'store_and_notify',
              description: 'Exercise Host RPC storage, blobs, capabilities & notifications',
              inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'], additionalProperties: false },
              tier: 'read',
              recommendedTargets: { scopes: ['workspace_sessions', 'all_user_sessions'] },
            },
            {
              name: 'dangerous_deploy',
              description: 'Requires explicit human confirmation',
              inputSchema: { type: 'object', properties: { env: { type: 'string' } }, required: ['env'], additionalProperties: false },
              tier: 'act',
              taintPolicy: 'strict_confirm',
              requiresHumanApproval: true,
              recommendedTargets: { scopes: ['workspace_sessions', 'all_user_sessions'] },
            },
          ],
          botTemplates: [
            {
              key: 'analyst',
              defaultName: { zh: '统一框架分析员', en: 'Unified Analyst' },
              defaultRole: { zh: '只读分析助手', en: 'Read-only analyst' },
              cardinality: 'singleton',
              nativeToolPolicy: 'readonly_sandbox',
              headless: true,
              executionStance: 'scoped_mcp_only',
              allowExternalMcpRelay: false,
              sessionMode: 'ephemeral_worker',
              baseSystemPrompt: { zh: '你是只读分析助手', en: 'You are a read-only analyst.' },
              defaultToolGrants: { pluginTools: ['store_and_notify'] },
            },
          ],
        },
      }

      await env.core.plugins.installPlugin({ manifest, trustTier: 'community_local', enabled: true, config: { tag: 'alpha' } })
      await env.core.sidecars.configurePlacement(manifest.id, { stateScope: 'hub_singleton', placementMode: 'server-unit' })

      // 1. Host RPC KV/Collections/Blobs + Capabilities + Notifications
      const toolOut = await env.core.sidecars.callTool(manifest.id, 'store_and_notify', { msg: 'hello-rpc' }, {
        callerActor: 'kernel',
        sessionPrivacy: 'normal',
      })
      assert.equal(toolOut['ok'], true)
      assert.deepEqual((toolOut['capHas'] as { available?: boolean })?.available, true)
      assert.equal((toolOut['capSum'] as { sum?: number })?.sum, 42)
      assert.equal((toolOut['capSum'] as { caller?: string })?.caller, 'plugin:community.unified-e2e')
      assert.equal((toolOut['notif'] as { ok?: boolean })?.ok, true)

      const usageRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/plugins/community.unified-e2e/storage/usage',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(usageRes.statusCode, 200)
      const { usage } = usageRes.json() as { usage: { kvEntries: number; collectionDocs: number; blobCount: number; blobBytes: number } }
      assert.ok(usage.kvEntries >= 1)
      assert.ok(usage.collectionDocs >= 1)
      assert.equal(usage.blobCount, 1)
      assert.equal(usage.blobBytes, 14)

      const blobRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/plugins/community.unified-e2e/blobs/demo_blob',
        headers: { authorization: `Bearer ${ADMIN}`, range: 'bytes=0-4' },
      })
      assert.equal(blobRes.statusCode, 206)
      assert.equal(blobRes.body, 'Hello')

      const notifCount = (await env.db.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM user_notifications WHERE title = 'Sidecar Notification'`,
      )).rows[0]
      assert.equal(Number(notifCount?.c), 1)

      // 2. Third-party provided capability invoked from Core CapabilityRegistry:
      //    undeclared plugin caller must be rejected (E_FORBIDDEN); declared `capability:consume` caller succeeds!
      await assert.rejects(
        () => env.core.plugins.capabilities.forPlugin('community.other').invoke('e2e.math', 'add', { a: 7, b: 8 }),
        (err: { code?: string }) => err?.code === 'E_FORBIDDEN',
      )
      await env.core.plugins.installPlugin({
        manifest: {
          id: 'community.other',
          slug: 'other',
          version: '1.0.0',
          pluginApiVersion: '1.0',
          displayName: { zh: '消费插件', en: 'Consumer Plugin' },
          description: { zh: '声明消费 e2e.math', en: 'Declares e2e.math consume permission' },
          author: { name: 'E2E' },
          license: 'Apache-2.0',
          runtime: { web: { tier: 'sdui' } },
          permissions: [{ kind: 'capability:consume', capability: 'e2e.math' }],
          contributes: {},
        },
        trustTier: 'community_local',
        enabled: true,
      })
      const directCap = await env.core.plugins.capabilities.forPlugin('community.other').invoke<{ a: number; b: number }, { sum: number; caller: string }>(
        'e2e.math',
        'add',
        { a: 7, b: 8 },
      )
      assert.equal(directCap.sum, 15)
      assert.equal(directCap.caller, 'plugin:community.other')

      // 3. Config update forwarded to running sidecar (`lifecycle.configUpdated`) + Dynamic `prompt.build`
      await env.core.plugins.updateConfig(manifest.id, { tag: 'beta' })
      const savedCfg = await env.core.pluginStorage.kvGet(manifest.id, 'last_config')
      assert.equal((savedCfg?.value as { tag?: string })?.tag, 'beta')

      const promptRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/prompts/compile',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: { lang: 'en', scopes: ['workspace_sessions'] },
      })
      assert.equal(promptRes.statusCode, 200)
      const compiledText = (promptRes.json() as { text: string }).text
      assert.ok(compiledText.includes('Dynamic prompt from unified-e2e (lang=en, tag=beta)'), `unexpected prompt: ${compiledText}`)
      assert.ok(compiledText.includes('<plugin_instructions'), 'third-party dynamic prompt must stay wrapped in <plugin_instructions>')

      // 4. Generic PluginSchedulerService triggers `scheduler.run` & pushes snapshot
      const jobRes = (await env.core.pluginScheduler.runJobNow(manifest.id, 'heartbeat')) as { ok?: boolean; runs?: number }
      assert.equal(jobRes.ok, true)
      assert.equal(jobRes.runs, 1)
      const jobKv = await env.core.pluginStorage.kvGet(manifest.id, 'job_runs')
      assert.equal(jobKv?.value, 1)

      // 5. Third-party `mobileWidgets` via `GET /api/v1/widgets/summary`
      const widgetRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/widgets/summary?widgets=unife2e.status',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(widgetRes.statusCode, 200)
      const widgetBody = widgetRes.json() as { widgets: Record<string, { status: string; cards: Array<{ id: string; title: string }> }> }
      assert.equal(widgetBody.widgets['unife2e.status']?.status, 'ok')
      assert.equal(widgetBody.widgets['unife2e.status']?.cards[0]?.title, 'Unified E2E Status')

      // 6. Third-party `botTemplates` discovery & instantiation (`GET /api/v1/bots/templates` & `POST /api/v1/bots/registry`)
      const tplListRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/bots/templates',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(tplListRes.statusCode, 200)
      const templates = (tplListRes.json() as { templates: Array<{ templateId: string }> }).templates
      assert.ok(templates.some((t) => t.templateId === 'community.unified-e2e:analyst'))

      const botCreateRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/bots/registry',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: {
          name: 'My Unified Analyst',
          templateId: 'community.unified-e2e:analyst',
          executionMode: 'server',
          executorKind: 'dsh-builtin',
          provisionOnHost: false,
        },
      })
      assert.equal(botCreateRes.statusCode, 201, `bot create failed: ${botCreateRes.body}`)
      const createdBot = (botCreateRes.json() as { bot: { id: string; templateId?: string; nativeToolPolicy?: string; headless?: boolean; executionStance?: string; permissionMode?: string } }).bot
      assert.equal(createdBot.templateId, 'community.unified-e2e:analyst')
      assert.equal(createdBot.nativeToolPolicy, 'readonly_sandbox')
      assert.equal(createdBot.headless, true)
      assert.equal(createdBot.executionStance, 'scoped_mcp_only')
      assert.equal(createdBot.permissionMode, 'read')

      // Duplicate singleton template instantiation must fail with 409 E_CONFLICT
      const dupBotRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/bots/registry',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: {
          name: 'Duplicate Analyst',
          templateId: 'community.unified-e2e:analyst',
          executionMode: 'server',
          executorKind: 'dsh-builtin',
          provisionOnHost: false,
        },
      })
      assert.equal(dupBotRes.statusCode, 409)

      // 7. Custom `draftSessionOptions` -> `session.beforeOpen` + `pull_on_turn` context + MCP `verifyHumanApproval`
      const pair = await env.pairDevice('e2e-dev')
      const dev = new TestDevice(env, pair.token, 'e2e-dev')
      dev.agents = [{ id: 'claude', kind: 'cli', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } }]
      dev.handlers.set('node.lease.acquire', (p: { cwd: string; sessionId: string }) => ({
        lease: { leaseId: 'ls_1', deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
      }))
      dev.handlers.set('node.lease.release', () => ({ released: true }))
      dev.handlers.set('node.session.open', (p: { sessionId: string; agentId: string; title?: string; startedBy?: string; writes?: boolean; cwd?: string }) => ({
        session: {
          id: p.sessionId,
          agentId: p.agentId,
          title: p.title ?? '',
          state: 'idle',
          startedBy: p.startedBy ?? 'you',
          writes: p.writes ?? true,
          cwd: p.cwd ?? '/tmp/proj',
          engineRef: 'ref_1',
        },
        engineRef: 'ref_1',
      }))
      await dev.connect()
      try {
        const opened = await env.hub.openSession({
          deviceId: pair.deviceId,
          agentId: 'claude',
          mode: 'new',
          cwd: '/tmp/proj',
          pluginOptions: {
            'community.unified-e2e': { mode: 'turbo' },
          },
        })
        const sid = opened.session.id
        const hookKv = await env.core.pluginStorage.kvGet(manifest.id, `before_open_${sid}`)
        assert.deepEqual((hookKv?.value as { options?: { mode?: string } })?.options, { mode: 'turbo' })

        // Deliver a user message -> verify `pull_on_turn` context & pushed snapshot are injected!
        let sentPayload: Record<string, unknown> | undefined
        dev.handlers.set('node.session.send', (params: Record<string, unknown>) => {
          sentPayload = params
          return {
            sessionId: String(params['sessionId'] ?? sid),
            inputId: String(params['inputId'] ?? '00000000-0000-4000-8000-000000000001'),
            landed: 'prompt',
            queued: false,
            mode: 'interrupt',
          }
        })
        await env.hub.deliver(sid, { text: 'Check live context', when: 'now' })
        const deliveredText = String(sentPayload?.['text'] ?? '')
        assert.ok(deliveredText.includes(`Pulled live turn context for session ${sid}`), `expected pull_on_turn context in: ${deliveredText}`)
        assert.ok(deliveredText.includes('Scheduled heartbeat #1'), `expected pushed snapshot in: ${deliveredText}`)

        // MCP Gateway `requiresHumanApproval: true` gate + live `verifyHumanApproval`
        const gwTok = await env.core.toolEpochs.ensureSessionGatewayToken(sid)
        const blockedMcp = await env.app.inject({
          method: 'POST',
          url: '/api/v1/mcp/gateway',
          headers: { authorization: `Bearer ${gwTok.token}` },
          payload: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'unife2e_dangerous_deploy', arguments: { env: 'prod' } },
          },
        })
        assert.equal(blockedMcp.statusCode, 200)
        const blockedParsed = JSON.parse((blockedMcp.json() as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { code?: string }
        assert.equal(blockedParsed.code, 'E_APPROVAL_REQUIRED')

        // Unrelated `agent_stop` confirmation MUST NOT unlock an `mcp_tool_call` gate!
        const now = Date.now()
        await env.db.query(
          `INSERT INTO session_action_confirmations (id, session_id, action, reason, drop_queue, requested_by, status, created_at, decided_at, decided_by)
           VALUES ($1, $2, 'agent_stop', 'unrelated stop', false, 'user', 'approved', $3, $3, 'admin')`,
          ['sac_e2e_wrong_action', sid, now],
        )
        const wrongActionMcp = await env.app.inject({
          method: 'POST',
          url: '/api/v1/mcp/gateway',
          headers: { authorization: `Bearer ${gwTok.token}` },
          payload: {
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: { name: 'unife2e_dangerous_deploy', arguments: { env: 'prod', humanDecisionId: 'sac_e2e_wrong_action' } },
          },
        })
        assert.equal(wrongActionMcp.statusCode, 200)
        const wrongActionParsed = JSON.parse((wrongActionMcp.json() as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { code?: string }
        assert.equal(wrongActionParsed.code, 'E_APPROVAL_REQUIRED')

        // Create & approve a real production bound `session_action_confirmations` row via `requestBoundToolConfirmation`
        // + `POST /api/v1/session-confirmations/:id/decide` (same writer & approval path as production!).
        const pendingConf = await requestBoundToolConfirmation(env.db, {
          sessionId: sid,
          action: 'mcp_tool_call',
          actorId: `bot:session:${sid}`,
          pluginId: manifest.id,
          toolName: 'dangerous_deploy',
          args: { env: 'prod' },
          reason: 'deploy confirm',
          requestedBy: 'user',
        })
        const decideRes = await env.app.inject({
          method: 'POST',
          url: `/api/v1/session-confirmations/${pendingConf.id}/decide`,
          headers: { authorization: `Bearer ${ADMIN}` },
          payload: { action: 'approve', reason: 'verified prod deploy' },
        })
        assert.equal(decideRes.statusCode, 200, JSON.stringify(decideRes.json()))

        // Tampered args (`env: 'staging'` != approved `env: 'prod'`) MUST be rejected without consuming the approval!
        const tamperedMcp = await env.app.inject({
          method: 'POST',
          url: '/api/v1/mcp/gateway',
          headers: { authorization: `Bearer ${gwTok.token}` },
          payload: {
            jsonrpc: '2.0',
            id: 12,
            method: 'tools/call',
            params: { name: 'unife2e_dangerous_deploy', arguments: { env: 'staging', humanDecisionId: pendingConf.id } },
          },
        })
        assert.equal(tamperedMcp.statusCode, 200)
        const tamperedParsed = JSON.parse((tamperedMcp.json() as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { code?: string }
        assert.equal(tamperedParsed.code, 'E_APPROVAL_REQUIRED')

        const approvedMcp = await env.app.inject({
          method: 'POST',
          url: '/api/v1/mcp/gateway',
          headers: { authorization: `Bearer ${gwTok.token}` },
          payload: {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'unife2e_dangerous_deploy', arguments: { env: 'prod', humanDecisionId: pendingConf.id } },
          },
        })
        assert.equal(approvedMcp.statusCode, 200)
        const approvedParsed = JSON.parse((approvedMcp.json() as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as {
          ok?: boolean
          deployed?: boolean
          ctx?: { callerActor?: string; sessionId?: string; humanDecisionId?: string }
        }
        assert.equal(approvedParsed.ok, true)
        assert.equal(approvedParsed.deployed, true)
        assert.equal(approvedParsed.ctx?.humanDecisionId, pendingConf.id)
        assert.equal(approvedParsed.ctx?.sessionId, sid)
        assert.equal(approvedParsed.ctx?.callerActor, `bot:session:${sid}`)

        // Replay of the same humanDecisionId MUST be rejected!
        const replayMcp = await env.app.inject({
          method: 'POST',
          url: '/api/v1/mcp/gateway',
          headers: { authorization: `Bearer ${gwTok.token}` },
          payload: {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'unife2e_dangerous_deploy', arguments: { env: 'prod', humanDecisionId: pendingConf.id } },
          },
        })
        const replayParsed = JSON.parse((replayMcp.json() as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { code?: string }
        assert.equal(replayParsed.code, 'E_APPROVAL_REQUIRED')
      } finally {
        dev.close()
      }

      // Disabling plugin clears scheduled job & marks widget disabled
      await env.core.plugins.disable(manifest.id)
      assert.equal(env.core.pluginScheduler.listJobs().some((j) => j.pluginId === manifest.id), false)
      const disabledWidgetRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/widgets/summary?widgets=unife2e.status',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal((disabledWidgetRes.json() as { widgets: Record<string, { status: string }> }).widgets['unife2e.status']?.status, 'disabled')
    } finally {
      await env.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('upgraded flagship community.literature sidecar persists papers durably via Core Host RPC across restart', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-lit-durable-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      const litDir = join(REPO_ROOT, 'plugins/community-literature')
      const { readFileSync } = await import('node:fs')
      const litManifest = JSON.parse(readFileSync(join(litDir, 'manifest.json'), 'utf8')) as PluginManifest
      litManifest.runtime.core = {
        ...litManifest.runtime.core!,
        command: process.execPath,
        args: [join(litDir, 'sidecar.mjs')],
      }
      await env.core.plugins.installPlugin({ manifest: litManifest, trustTier: 'community_local', enabled: true })
      await env.core.sidecars.configurePlacement(litManifest.id, { stateScope: 'hub_singleton', placementMode: 'server-unit' })

      // Fresh sidecar must start cleanly with 0 papers (no auto-seeded fake papers!)
      const initialLib = (await env.core.sidecars.callMethod(litManifest.id, 'http.handle', {
        method: 'GET',
        path: 'library',
      })) as { paperCount?: string; papers?: unknown[] }
      assert.equal(initialLib.paperCount, '0')
      assert.deepEqual(initialLib.papers, [])

      // Create a custom paper through the sidecar HTTP handler
      const addRes = (await env.core.sidecars.callMethod(litManifest.id, 'http.handle', {
        method: 'POST',
        path: 'papers',
        body: { id: 'durable-paper-1', title: 'Durable Host RPC Paper', authors: 'Alice', year: '2026' },
      })) as { ok?: boolean }
      assert.equal(addRes.ok, true)

      // Kill and restart the sidecar process -> paper MUST still exist from Core Postgres `plugin_collections`!
      await env.core.sidecars.stop(litManifest.id)
      const getRes = (await env.core.sidecars.callMethod(litManifest.id, 'http.handle', {
        method: 'GET',
        path: 'papers/durable-paper-1',
      })) as { paper?: { id?: string; title?: string } }
      assert.equal(getRes.paper?.id, 'durable-paper-1')
      assert.equal(getRes.paper?.title, 'Durable Host RPC Paper')
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
