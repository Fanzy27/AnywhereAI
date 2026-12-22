/**
 * Phase 4 (0.2.0) Pure Microkernel E2E, `anywhere.docs`, `bot_kv_memory`, `vault_only -> read_only`,
 * Zero-Domain-Leak Regex Gate, and Symmetric Plugin Data Migration Verification Suite.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ADMIN, makeEnv, stopShared, TestDevice, type Env } from './helpers.ts'
import { wakeForEvent } from '../src/chief/wakes.ts'

after(async () => { await stopShared() })

const ALL_FIVE_OFFICIAL_PLUGINS = [
  'anywhere.reports',
  'anywhere.sources',
  'anywhere.inbox',
  'anywhere.daily',
  'anywhere.docs',
] as const

const FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE =
  /\b(todo_add|todo_list|todo_patch|reminder|review_request|inbox_request|proposal_create|report_deliver|sources_list|source_window_get|source_query|source_windows_list|candidate_write|window_skip|candidates_pending|candidate_resolve|custom_source|pack|doc_list|doc_read|doc_write)\b/

const FORBIDDEN_DOMAIN_TERMS_RE =
  /\bVault\b|bots\/org\.md|AGENTS\.md|收件箱|验收卡|待办|日程|日报|信息源/

const UNRESOLVED_SLOT_RE = /\{\{[^}]+\}\}/

async function seedSession(
  env: Env,
  id: string,
  opts: { title?: string; privacy?: 'normal' | 'private' | 'sensitive'; deviceId?: string | null; agentId?: string; botId?: string | null; projectId?: string | null } = {},
): Promise<string> {
  const now = Date.now()
  await env.db.pool.query(
    `INSERT INTO sessions (id, agent_id, device_id, bot_id, project_id, title, title_source, state, started_by, writes, privacy, kind, worker, created_at, last_at, last_read_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'user', 'idle', 'you', TRUE, $7, 'normal', FALSE, $8, $8, $8)`,
    [id, opts.agentId ?? 'chief', opts.deviceId ?? null, opts.botId ?? null, opts.projectId ?? null, opts.title ?? 'Test Session', opts.privacy ?? 'normal', now],
  )
  return id
}

describe('0.2.0 Phase 4: anywhere.docs, bot_kv_memory, vault_only->read_only, Pure Microkernel E2E & Symmetric Migration', () => {
  test('1. anywhere.docs auth-first routeGate, bot_kv_memory fallback isolation & vault_only -> read_only security floor', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p4-docs-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      // Unauthenticated request to /api/v1/docs -> 401 before disabling
      const unauthBefore = await fetch(`${env.base}/api/v1/docs`)
      assert.equal(unauthBefore.status, 401)

      // Pair a live device and create a vault_only project while docs is enabled
      const pair = await env.pairDevice('dev-p4-floor')
      const td = new TestDevice(env, pair.token, 'dev-p4-floor')
      const syncedPlugins: Array<Record<string, { enabled: boolean }>> = []
      td.handlers.set('node.plugin.sync', (params) => {
        const p = params as { plugins?: Record<string, { enabled: boolean }> }
        if (p?.plugins) syncedPlugins.push(p.plugins)
        return { ok: true, applied: Object.keys(p?.plugins ?? {}) }
      })
      await td.connect()

      const projRes = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'Strict Vault Project',
          deviceId: pair.deviceId,
          rootPath: '/tmp/strict-vault-repo',
          codeWritePolicy: 'vault_only',
          enableBot: false,
        },
      })
      assert.equal(projRes.status, 201)
      const projectId = (projRes.body as { project: { id: string } }).project.id

      // Disable anywhere.docs -> notifies online devices via node.plugin.sync
      const dis = await env.http('POST', '/api/v1/plugins/anywhere.docs/disable', { body: {} })
      assert.equal(dis.status, 200)
      await new Promise((r) => setTimeout(r, 80))
      assert.ok(
        syncedPlugins.some((p) => p['anywhere.docs']?.enabled === false),
        'disabling anywhere.docs must notify connected devices via node.plugin.sync',
      )

      // Auth STILL runs before routeGate (401 for unauth; /api/v1/docs/sync returns 200 feature_disabled per design-final §6.1, other docs routes 404 E_PLUGIN_DISABLED)
      const unauthAfter = await fetch(`${env.base}/api/v1/docs`)
      assert.equal(unauthAfter.status, 401)
      const unauthSyncAfter = await fetch(`${env.base}/api/v1/docs/sync`)
      assert.equal(unauthSyncAfter.status, 401)
      const docsListAfter = await env.http('GET', '/api/v1/docs')
      assert.equal(docsListAfter.status, 404)
      assert.equal((docsListAfter.body as { error?: { code?: string } }).error?.code, 'E_PLUGIN_DISABLED')
      const docsSyncAfter = await env.http('GET', '/api/v1/docs/sync')
      assert.equal(docsSyncAfter.status, 200)
      const syncBody = docsSyncAfter.body as { feature_disabled?: boolean; docs?: unknown[]; asOfSeq?: number }
      assert.equal(syncBody.feature_disabled, true)
      assert.deepEqual(syncBody.docs, [])
      assert.equal(syncBody.asOfSeq, 0)
      const botDocsAfter = await env.http('GET', '/api/v1/bots/chief/docs')
      assert.equal(botDocsAfter.status, 404)
      const vaultOverviewAfter = await env.http('GET', '/api/v1/chief/vault-overview')
      assert.equal(vaultOverviewAfter.status, 404)
      const digestExportAfter = await env.http('POST', '/api/v1/digest/weekly/export', { body: {} })
      assert.equal(digestExportAfter.status, 404)
      const chiefBotMemFallback = await env.http('GET', '/api/v1/chief/bot-memory?agentId=chief')
      assert.equal(chiefBotMemFallback.status, 200)
      assert.equal((chiefBotMemFallback.body as { backend?: string }).backend, 'bot_kv_memory')

      // Projects CRUD & board keep working with ZERO 500s AND enforce vault_only -> read_only!
      const projGet = await env.http('GET', `/api/v1/projects/${projectId}`)
      assert.equal(projGet.status, 200)
      const projView = (projGet.body as { project: { codeWritePolicy: string; effectiveCodeWritePolicy?: string } }).project
      assert.equal(projView.codeWritePolicy, 'vault_only')
      assert.equal(projView.effectiveCodeWritePolicy, 'read_only')

      const boardRes = await env.http('GET', `/api/v1/projects/${projectId}/board`)
      assert.equal(boardRes.status, 200)
      const boardBody = boardRes.body as { effectiveTier: string; docOverview: { path: string | null; exists: boolean } | null }
      assert.equal(boardBody.effectiveTier, 'read', 'vault_only with docs disabled must clamp effectiveTier to read')
      assert.equal(boardBody.docOverview?.exists ?? false, false)

      // Creating a brand-new project while anywhere.docs is disabled succeeds with zero 500s
      const proj2Res = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'Docless Kernel Project',
          deviceId: pair.deviceId,
          rootPath: '/tmp/docless-repo',
          codeWritePolicy: 'project_code',
          enableBot: false,
        },
      })
      assert.equal(proj2Res.status, 201)

      // Kernel bot_kv_memory fallback via /api/v1/bots/:id/mcp AND /api/v1/bots/:id/memory
      const mcpListRes = await env.http('POST', '/api/v1/bots/chief/mcp', {
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      assert.equal(mcpListRes.status, 200)
      const memTools = ((mcpListRes.body as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? []).map((t) => t.name)
      assert.deepEqual(memTools.sort(), ['memory_read', 'memory_write'])

      // Calling doc_read on /api/v1/bots/chief/mcp while docs disabled -> rejected with E_PLUGIN_DISABLED
      const docCallRes = await env.http('POST', '/api/v1/bots/chief/mcp', {
        body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'doc_read', arguments: { path: 'memory' } } },
      })
      assert.equal(docCallRes.status, 200)
      const docCallStruct = (docCallRes.body as { result?: { isError?: boolean; structuredContent?: { code?: string } } }).result
      assert.equal(docCallStruct?.isError, true)
      assert.equal(docCallStruct?.structuredContent?.code, 'E_PLUGIN_DISABLED')

      // Write & read Chief KV memory (both self and shared)
      const kvWriteOwn = await env.http('POST', '/api/v1/bots/chief/mcp', {
        body: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'memory_write', arguments: { target: 'self', mode: 'replace', body: 'Prefer concise updates' } },
        },
      })
      assert.equal(kvWriteOwn.status, 200)
      assert.equal((kvWriteOwn.body as { result?: { isError?: boolean } }).result?.isError, false)

      const kvWriteShared = await env.http('POST', '/api/v1/bots/chief/mcp', {
        body: {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'memory_write', arguments: { target: 'shared', mode: 'replace', body: 'Team uses UTC+8' } },
        },
      })
      assert.equal(kvWriteShared.status, 200)
      assert.equal((kvWriteShared.body as { result?: { isError?: boolean } }).result?.isError, false)

      const kvReadBoth = await env.http('POST', '/api/v1/bots/chief/mcp', {
        body: {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'memory_read', arguments: {} },
        },
      })
      assert.equal(kvReadBoth.status, 200)
      const readPayload = (kvReadBoth.body as { result?: { structuredContent?: { ownMemory?: { body?: string }; sharedMemory?: { body?: string }; backend?: string } } }).result?.structuredContent
      assert.equal(readPayload?.backend, 'bot_kv_memory')
      assert.ok(readPayload?.ownMemory?.body?.includes('Prefer concise updates'))
      assert.ok(readPayload?.sharedMemory?.body?.includes('Team uses UTC+8'))

      // Strict bot_id / privacy isolation: register a custom bot & verify zero cross-talk
      const botCreate = await env.http('POST', '/api/v1/bots/registry', {
        body: { name: 'Isolated Custom Bot', kind: 'custom', role: 'Helper' },
      })
      assert.equal(botCreate.status, 201)
      const customBotId = (botCreate.body as { bot: { id: string } }).bot.id

      // Custom bot cannot see Chief's own KV memory via /api/v1/bots/:id/memory
      const customMemBefore = await env.http('GET', `/api/v1/bots/${customBotId}/memory`)
      assert.equal(customMemBefore.status, 200)
      const cmBody = customMemBefore.body as { ownMemory?: { body?: string } | null; backend?: string }
      assert.equal(cmBody.backend, 'bot_kv_memory')
      assert.ok(!(cmBody.ownMemory?.body ?? '').includes('Prefer concise updates'), 'sub-bot must never see Chief private KV memory')

      // Custom bot writing own memory persists independently
      const customMemPut = await env.http('PUT', `/api/v1/bots/${customBotId}/memory`, {
        body: { body: 'Custom bot isolated preference' },
      })
      assert.equal(customMemPut.status, 200)
      const customMemAfter = await env.http('GET', `/api/v1/bots/${customBotId}/memory`)
      assert.equal((customMemAfter.body as { ownMemory?: { body?: string } }).ownMemory?.body, 'Custom bot isolated preference')
      // Chief's own memory unchanged
      const chiefMemAfter = await env.http('GET', '/api/v1/bots/chief/memory')
      assert.equal((chiefMemAfter.body as { ownMemory?: { body?: string } }).ownMemory?.body, 'Prefer concise updates')

      // Sensitive writes to shared KV are strictly rejected
      await assert.rejects(
        () => env.core.hub.botKvMemory.set('__shared__', 'secret', 'top-secret', { privacy: 'sensitive' }),
        /sensitive/i,
      )

      td.close()
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('2. Pure Microkernel E2E (ALL 5 official plugins disabled): Core/HITL/Projects/Bots 100% green + STRICT zero-domain-leak regex gate + hot recovery', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p4-micro-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      const pair = await env.pairDevice('dev-p4-micro')
      const td = new TestDevice(env, pair.token, 'dev-p4-micro')
      td.handlers.set('node.session.stop', () => ({ stopped: true, droppedInputs: 0 }))
      await td.connect()

      // Create a project + project bot & a custom bot so we test all 4 prompt/tool surfaces
      const projRes = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'Microkernel App',
          deviceId: pair.deviceId,
          rootPath: '/tmp/micro-app',
          codeWritePolicy: 'vault_only',
          enableBot: false,
        },
      })
      assert.equal(projRes.status, 201)
      const proj = (projRes.body as { project: { id: string } }).project

      const projBot = await env.core.hub.botRegistry!.upsertBot({
        id: 'bot_p4_micro_proj',
        kind: 'project',
        projectId: proj.id,
        name: 'Microkernel Keeper',
        role: 'Project steward',
        executionMode: 'server',
        executorKind: 'dsh-builtin',
      })
      const projBotId = projBot.id

      const customBotRes = await env.http('POST', '/api/v1/bots/registry', {
        body: { name: 'Kernel Specialist', kind: 'custom', role: 'Code review assistant' },
      })
      assert.equal(customBotRes.status, 201)
      const customBotId = (customBotRes.body as { bot: { id: string } }).bot.id

      // Disable ALL 5 official plugins!
      for (const pid of ALL_FIVE_OFFICIAL_PLUGINS) {
        const res = await env.http('POST', `/api/v1/plugins/${pid}/disable`, { body: {} })
        assert.equal(res.status, 200, `failed to disable ${pid}`)
      }

      // 1) Core health, Projects, Sessions, Search, Widgets, Kernel HITL all work with ZERO 500s
      const health = await fetch(`${env.base}/healthz`)
      assert.equal(health.status, 200)

      const userSessionId = await seedSession(env, 'ses_p4_micro_user', {
        title: 'Pure Microkernel Session',
        deviceId: pair.deviceId,
        agentId: 'agent-1',
      })

      // Kernel HITL: ask-user -> hitl/pending -> sessions/:id/answers -> Human-Stop
      const askRes = await env.http('POST', '/api/v1/hitl/ask-user', {
        body: {
          sessionId: userSessionId,
          question: 'Confirm pure microkernel release?',
          options: [{ id: 'yes', label: 'Yes' }],
        },
      })
      assert.equal(askRes.status, 201)
      const reqId = (askRes.body as { requestId: string }).requestId

      const hitlPending = await env.http('GET', '/api/v1/hitl/pending')
      assert.equal(hitlPending.status, 200)
      assert.ok((hitlPending.body as { appRequests: Array<{ requestId: string }> }).appRequests.some((r) => r.requestId === reqId))

      const ansRes = await env.http('POST', `/api/v1/sessions/${userSessionId}/answers`, {
        body: { requestId: reqId, optionId: 'yes', idempotencyKey: 'p4-ans-1' },
      })
      assert.ok(ansRes.status === 200 || ansRes.status === 202, `expected 200/202 on answers, got ${ansRes.status}`)

      const stopRes = await env.http('POST', `/api/v1/sessions/${userSessionId}/stop`, { body: {} })
      assert.ok(stopRes.status === 200 || stopRes.status === 202, `expected 200/202 on session stop, got ${stopRes.status}`)

      // Global search & widget summary return 200 with zero 500s
      const searchRes = await env.http('GET', '/api/v1/search/global?q=Microkernel')
      assert.equal(searchRes.status, 200)
      const searchBody = searchRes.body as { docs: unknown[]; todos: unknown[]; events: unknown[]; sources: unknown[]; sessions: unknown[] }
      assert.deepEqual(searchBody.docs, [])
      assert.deepEqual(searchBody.todos, [])
      assert.deepEqual(searchBody.events, [])
      assert.deepEqual(searchBody.sources, [])

      const widgetsRes = await env.http('GET', '/api/v1/widgets/summary')
      assert.equal(widgetsRes.status, 200)
      const widgetsMap = (widgetsRes.body as { widgets: Record<string, { status: string; cards: unknown[] }> }).widgets
      const okWidgets = Object.entries(widgetsMap).filter(([, w]) => w.status === 'ok').map(([k]) => k)
      assert.deepEqual(okWidgets, ['kernel.sessions'])
      for (const [k, w] of Object.entries(widgetsMap)) {
        if (k !== 'kernel.sessions') {
          assert.equal(w.status, 'disabled', `disabled plugin widget ${k} must report status='disabled'`)
          assert.deepEqual(w.cards, [])
        }
      }

      // 2) STRICT ZERO-DOMAIN-LEAK REGEX GATE across Chief, Project Bot, Custom Bot & Ordinary User Session!
      const adminPrincipal = { kind: 'admin' as const }

      // A. Chief prompt + MCP tools
      const chiefBundle = await env.core.botInjection.prepare('chief', { turn: 1 }, adminPrincipal)
      const chiefText = [
        chiefBundle.contract.text,
        ...chiefBundle.contextDeltas.map((d) => d.text),
      ].join('\n\n')
      assert.doesNotMatch(chiefText, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE, `Chief prompt leaked disabled plugin tool:\n${chiefText}`)
      assert.doesNotMatch(chiefText, FORBIDDEN_DOMAIN_TERMS_RE, `Chief prompt leaked domain term:\n${chiefText}`)
      assert.doesNotMatch(chiefText, UNRESOLVED_SLOT_RE, `Chief prompt left unresolved slot placeholder:\n${chiefText}`)
      assert.ok(!chiefBundle.contextDeltas.some((d) => d.kind === 'vault_overview'), 'Chief must not receive vault_overview when docs disabled')
      assert.ok(chiefBundle.toolSurface.allowedTools.includes('ask_user'), 'Chief must receive permanent Kernel ask_user when inbox disabled')
      for (const toolName of chiefBundle.toolSurface.allowedTools) {
        assert.doesNotMatch(toolName, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE, `Chief toolSurface leaked disabled tool ${toolName}`)
      }
      assert.deepEqual([...(chiefBundle.toolSurface.expectedMemoryTools ?? [])].sort(), ['memory_read', 'memory_write'])

      // B. Project Bot prompt + MCP tools + vault_only -> read_only floor
      const projBotBundle = await env.core.botInjection.prepare(projBotId, { turn: 1 }, adminPrincipal)
      const projBotText = [
        projBotBundle.contract.text,
        ...projBotBundle.contextDeltas.map((d) => d.text),
      ].join('\n\n')
      assert.doesNotMatch(projBotText, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE, `Project Bot prompt leaked disabled tool:\n${projBotText}`)
      assert.doesNotMatch(projBotText, FORBIDDEN_DOMAIN_TERMS_RE, `Project Bot prompt leaked domain term:\n${projBotText}`)
      assert.doesNotMatch(projBotText, UNRESOLVED_SLOT_RE, `Project Bot prompt left unresolved slot:\n${projBotText}`)
      assert.ok(projBotText.includes('read_only'), 'vault_only project contract must reflect read_only floor when docs disabled')
      for (const toolName of projBotBundle.toolSurface.allowedTools) {
        assert.doesNotMatch(toolName, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE, `Project Bot toolSurface leaked ${toolName}`)
      }

      // C. Custom Bot prompt + MCP tools
      const customBundle = await env.core.botInjection.prepare(customBotId, { turn: 1 }, adminPrincipal)
      const customText = [
        customBundle.contract.text,
        ...customBundle.contextDeltas.map((d) => d.text),
      ].join('\n\n')
      assert.doesNotMatch(customText, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE, `Custom Bot prompt leaked disabled tool:\n${customText}`)
      assert.doesNotMatch(customText, FORBIDDEN_DOMAIN_TERMS_RE, `Custom Bot prompt leaked domain term:\n${customText}`)
      assert.doesNotMatch(customText, UNRESOLVED_SLOT_RE, `Custom Bot prompt left unresolved slot:\n${customText}`)
      for (const toolName of customBundle.toolSurface.allowedTools) {
        assert.doesNotMatch(toolName, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE, `Custom Bot toolSurface leaked ${toolName}`)
      }

      // D. Ordinary user session prompt compile (`POST /api/v1/prompts/compile`)
      const compileRes = await env.http('POST', '/api/v1/prompts/compile', {
        body: {
          lang: 'zh',
          sessionId: userSessionId,
          botIdentityText: '你是一个通用开发助手。\n{{work_tracking_rule}}\n{{delivery_rule}}\n{{memory_rule}}',
          scopes: ['workspace_sessions', 'all_user_sessions'],
        },
      })
      assert.equal(compileRes.status, 200)
      const compiledText = (compileRes.body as { text: string }).text
      assert.doesNotMatch(compiledText, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE)
      assert.doesNotMatch(compiledText, FORBIDDEN_DOMAIN_TERMS_RE)
      assert.doesNotMatch(compiledText, UNRESOLVED_SLOT_RE)

      // E. Live MCP `anywhere` endpoint (`initialize` + `tools/list`)
      const mcpInit = await env.http('POST', '/api/v1/mcp', {
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      })
      assert.equal(mcpInit.status, 200)
      const initInstructions = (mcpInit.body as { result?: { instructions?: string } }).result?.instructions ?? ''
      assert.doesNotMatch(initInstructions, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE, `anywhere MCP initialize leaked tool: ${initInstructions}`)
      assert.doesNotMatch(initInstructions, FORBIDDEN_DOMAIN_TERMS_RE, `anywhere MCP initialize leaked domain: ${initInstructions}`)

      const mcpToolsRes = await env.http('POST', '/api/v1/mcp', {
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      })
      assert.equal(mcpToolsRes.status, 200)
      const mcpTools = (mcpToolsRes.body as { result?: { tools?: Array<{ name: string; description: string; inputSchema?: unknown }> } }).result?.tools ?? []
      assert.ok(mcpTools.some((t) => t.name === 'ask_user'))
      for (const tool of mcpTools) {
        assert.doesNotMatch(tool.name, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE, `anywhere MCP tools/list exposed disabled tool: ${tool.name}`)
        assert.doesNotMatch(tool.description, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE, `anywhere MCP tool "${tool.name}" description leaked disabled tool: ${tool.description}`)
        assert.doesNotMatch(tool.description, FORBIDDEN_DOMAIN_TERMS_RE, `anywhere MCP tool "${tool.name}" description leaked domain: ${tool.description}`)
        const schemaJson = JSON.stringify(tool.inputSchema ?? {})
        assert.doesNotMatch(schemaJson, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE, `anywhere MCP tool "${tool.name}" inputSchema leaked disabled tool: ${schemaJson}`)
        assert.doesNotMatch(schemaJson, /\btodo_id\b|\bno_todo_reason\b|收件箱|验收卡|待办|日程/, `anywhere MCP tool "${tool.name}" inputSchema leaked domain property: ${schemaJson}`)
      }

      // E2. Wake text generator in Pure Microkernel mode omits disabled plugin tools/terms
      const pureWake = wakeForEvent(
        {
          id: 1,
          at: Date.now(),
          kind: 'turn_done',
          sessionId: userSessionId,
          deviceId: pair.deviceId,
          agentId: 'agent-1',
          summary: 'Session completed cleanly',
          details: { receipt: true, replyTo: 'chief' },
        },
        { inboxEnabled: false, dailyEnabled: false },
      )
      assert.ok(pureWake)
      assert.doesNotMatch(pureWake.text, FORBIDDEN_DISABLED_PLUGIN_TOOLS_RE)
      assert.doesNotMatch(pureWake.text, FORBIDDEN_DOMAIN_TERMS_RE)

      // F. Third-party MCP gateway `aa` (`POST /api/v1/mcp/gateway`) with session gateway token
      await env.core.hub.toolEpochs.ensureActiveEpoch({
        sessionId: userSessionId,
        kernelTools: [],
        scopes: ['workspace_sessions', 'all_user_sessions'],
      })
      const gwTok = await env.core.hub.toolEpochs.ensureSessionGatewayToken(userSessionId)
      const aaToolsRes = await fetch(`${env.base}/api/v1/mcp/gateway`, {
        method: 'POST',
        headers: { authorization: `Bearer ${gwTok.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      assert.equal(aaToolsRes.status, 200)
      const aaBody = await aaToolsRes.json() as { result?: { tools?: Array<{ name: string }> } }
      assert.deepEqual(aaBody.result?.tools ?? [], [], 'aa gateway must expose zero plugin tools when all plugins are disabled')

      // 3) Hot re-enable all 5 official plugins -> full recovery without restart!
      for (const pid of ALL_FIVE_OFFICIAL_PLUGINS) {
        const res = await env.http('POST', `/api/v1/plugins/${pid}/enable`, { body: {} })
        assert.equal(res.status, 200, `failed to re-enable ${pid}`)
      }

      const docsRecovered = await env.http('GET', '/api/v1/docs')
      assert.equal(docsRecovered.status, 200)
      const docsSyncRecovered = await env.http('GET', '/api/v1/docs/sync')
      assert.equal(docsSyncRecovered.status, 200)
      const dailyRecovered = await env.http('GET', '/api/v1/daily/todos')
      assert.equal(dailyRecovered.status, 200)
      const proposalsRecovered = await env.http('GET', '/api/v1/proposals')
      assert.equal(proposalsRecovered.status, 200)
      const sourcesRecovered = await env.http('GET', '/api/v1/sources')
      assert.equal(sourcesRecovered.status, 200)
      const pluginsList = await env.http('GET', '/api/v1/plugins')
      assert.equal(pluginsList.status, 200)
      const uiManifest = (pluginsList.body as { ui: { enabledPluginIds: string[]; starterPrompts: Array<{ pluginId: string; id: string }> } }).ui
      for (const pid of ALL_FIVE_OFFICIAL_PLUGINS) {
        assert.ok(uiManifest.enabledPluginIds.includes(pid), `${pid} must appear enabled after hot recovery`)
      }
      assert.ok(uiManifest.starterPrompts.some((sp) => sp.pluginId === 'anywhere.daily' && sp.id === 'todo'))
      assert.ok(uiManifest.starterPrompts.some((sp) => sp.pluginId === 'anywhere.sources' && sp.id === 'source'))

      td.close()
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('3. Symmetric plugin data migration (export -> purge -> import -> full-resync) across ALL 5 official plugins + security guards', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p4-mig-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      const now = Date.now()

      // Auth & scope checks on migration routes
      const unauthMig = await fetch(`${env.base}/api/v1/plugins/anywhere.daily/migration/export`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(unauthMig.status, 401)

      // Seed real rows for ALL 5 official plugins
      // 1) anywhere.daily (public + sealed todo, event, reminder)
      await env.db.pool.query(
        `INSERT INTO daily_todos (id, title, notes, state, done, sensitivity, created_at, updated_at)
         VALUES ('td_mig_pub', 'Public Todo', 'notes', 'todo', FALSE, 'public', $1, $1),
                ('td_mig_seal', 'Sealed Todo', 'secret', 'todo', FALSE, 'sealed', $1, $1)`,
        [now],
      )
      await env.db.pool.query(
        `INSERT INTO daily_events (id, title, start_at, status, sensitivity, created_at, updated_at)
         VALUES ('ev_mig_1', 'Review Sync', '2026-12-22T10:00:00Z', 'confirmed', 'public', $1, $1)`,
        [now],
      )
      await env.db.pool.query(
        `INSERT INTO reminders (id, title, body, due_at, status, created_at)
         VALUES ('rem_mig_1', 'Ping team', 'before noon', $1, 'pending', $2)`,
        [now + 60_000, now],
      )

      // 2) anywhere.docs (public doc + sealed doc)
      await env.db.pool.query(
        `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, agent_access, created_at, updated_at)
         VALUES ('notes/mig-public', 'test', 'en', 1, '# Migration Public\nHello world', $2, '', 'open', $1, $1),
                ('sealed/mig-secret', 'test', 'en', 1, '# Secret\nClassified', $3, '', 'none', $1, $1)`,
        [now, 'a'.repeat(64), 'b'.repeat(64)],
      )

      // 3) anywhere.sources (source with secret token_hash + extraction policy + candidate)
      await env.db.pool.query(
        `INSERT INTO information_sources (id, kind, name, token_hash, connector_secret_enc, connector_config, created_at, updated_at)
         VALUES ('src_mig_1', 'webhook', 'Migrated Hook', 'secret_token_hash_never_export', 'enc_secret_never_export', '{"endpoint":"https://example.com","apiKey":"leaked_if_unscrubbed"}'::jsonb, $1, $1)`,
        [now],
      )
      await env.db.pool.query(
        `INSERT INTO extraction_policies (source_id, default_level, rules, daily_cap, updated_at)
         VALUES ('src_mig_1', 'approve', '[]'::jsonb, 15, $1)`,
        [now],
      )
      await env.db.pool.query(
        `INSERT INTO candidates (id, source_id, kind, title, payload, confidence, status, created_at)
         VALUES ('cand_mig_1', 'src_mig_1', 'todo', 'Follow up PR', '{"text":"Follow up PR"}'::jsonb, 0.9, 'pending', $1)`,
        [now],
      )

      // 4) anywhere.reports (digest setting + report run)
      await env.db.pool.query(
        `INSERT INTO daily_digest_settings (id, enabled, local_time, timezone, updated_at)
         VALUES ('default', TRUE, '21:30', 'UTC', $1)
         ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled, local_time = EXCLUDED.local_time, timezone = EXCLUDED.timezone`,
        [now],
      )
      await env.db.pool.query(
        `INSERT INTO periodic_report_runs (id, scope_key, report_kind, period_key, dedupe_key, state, headline, handoff_markdown, started_at, updated_at)
         VALUES ('rep_mig_1', 'daily:2026-12-21', 'daily_digest', '2026-12-21', 'dedupe_mig_1', 'delivered', 'Daily Recap', '# Recap', $1, $1)`,
        [now],
      )

      // 5) anywhere.inbox (proposal + public & sensitive acceptance)
      await env.db.pool.query(
        `INSERT INTO proposals (id, title, goal, target, content_hash, status, created_at, updated_at)
         VALUES ('prop_mig_1', 'Deploy v0.2', 'Run rollout', '{"device":"d1"}'::jsonb, 'ch_mig_1', 'pending', $1, $1)`,
        [now],
      )
      await env.db.pool.query(
        `INSERT INTO acceptances (id, proposal_id, status, title, summary, sensitive_input, created_at, updated_at)
         VALUES ('acc_mig_pub', 'prop_mig_1', 'pending', 'Public Card', 'Ready to review', FALSE, $1, $1),
                ('acc_mig_sens', NULL, 'pending', 'Secret Prompt', 'Provide API token', TRUE, $1, $1)`,
        [now],
      )

      // Verify sensitive exclusion + security guards on anywhere.daily
      const dailyPubExp = await env.http('POST', '/api/v1/plugins/anywhere.daily/migration/export', {
        body: { includeSensitive: false },
      })
      assert.equal(dailyPubExp.status, 200)
      const pubDailyBundle = (dailyPubExp.body as { bundle: { counts: Record<string, number>; checksumSha256: string; payload: Record<string, unknown> } }).bundle
      assert.equal(pubDailyBundle.counts['todos'], 1, 'default export must exclude sealed todos')

      // Tampered checksum rejected (400 E_VALIDATION)
      const tamperedRes = await env.http('POST', '/api/v1/plugins/anywhere.daily/migration/import', {
        body: {
          mode: 'merge',
          bundle: { ...pubDailyBundle, checksumSha256: '0'.repeat(64) },
        },
      })
      assert.equal(tamperedRes.status, 400)
      assert.equal((tamperedRes.body as { error?: { code?: string } }).error?.code, 'E_VALIDATION')

      // Sensitive bundle without allowSensitive: true rejected (403 E_FORBIDDEN)
      const dailyFullExp = await env.http('POST', '/api/v1/plugins/anywhere.daily/migration/export', {
        body: { includeSensitive: true },
      })
      assert.equal(dailyFullExp.status, 200)
      const fullDailyBundle = (dailyFullExp.body as { bundle: { includeSensitive: boolean; counts: Record<string, number> } }).bundle
      assert.equal(fullDailyBundle.includeSensitive, true)
      assert.equal(fullDailyBundle.counts['todos'], 2)

      const blockedSensImport = await env.http('POST', '/api/v1/plugins/anywhere.daily/migration/import', {
        body: { mode: 'merge', allowSensitive: false, bundle: fullDailyBundle },
      })
      assert.equal(blockedSensImport.status, 403)
      assert.equal((blockedSensImport.body as { error?: { code?: string } }).error?.code, 'E_FORBIDDEN')

      // Full round-trip (export -> uninstall(purge) -> enable -> import -> idempotent re-import -> full-resync) across ALL 5 plugins!
      for (const pluginId of ALL_FIVE_OFFICIAL_PLUGINS) {
        const exp = await env.http('POST', `/api/v1/plugins/${pluginId}/migration/export`, {
          body: { includeSensitive: true },
        })
        assert.equal(exp.status, 200, `${pluginId} export failed`)
        const bundle = (exp.body as { bundle: Record<string, unknown> }).bundle

        // Verify anywhere.sources NEVER exported secret tokens or apiKey
        if (pluginId === 'anywhere.sources') {
          const serialized = JSON.stringify(bundle)
          assert.ok(!serialized.includes('secret_token_hash_never_export'), 'must never export token_hash')
          assert.ok(!serialized.includes('enc_secret_never_export'), 'must never export connector_secret_enc')
          assert.ok(!serialized.includes('leaked_if_unscrubbed'), 'must scrub apiKey from connector_config')
        }

        // Purge plugin tables completely
        const uninst = await env.http('POST', `/api/v1/plugins/${pluginId}/uninstall`, {
          body: { mode: 'purge' },
        })
        assert.equal(uninst.status, 200, `${pluginId} purge uninstall failed`)

        // Direct /enable after purge is rejected (409); reinstall cleanly via marketplace install
        const blockedEn = await env.http('POST', `/api/v1/plugins/${pluginId}/enable`, { body: {} })
        assert.equal(blockedEn.status, 409, `${pluginId} direct enable after purge must be blocked`)
        const reInst = await env.http('POST', '/api/v1/plugins/marketplace/install', {
          body: { pluginId },
        })
        assert.equal(reInst.status, 201, `${pluginId} reinstall failed`)

        // Dry-run first
        const dry = await env.http('POST', `/api/v1/plugins/${pluginId}/migration/import`, {
          body: { mode: 'replace', allowSensitive: true, dryRun: true, bundle },
        })
        assert.equal(dry.status, 200, `${pluginId} dryRun import failed`)

        // Real import
        const imp1 = await env.http('POST', `/api/v1/plugins/${pluginId}/migration/import`, {
          body: { mode: 'replace', allowSensitive: true, dryRun: false, bundle },
        })
        assert.equal(imp1.status, 200, `${pluginId} replace import failed: ${JSON.stringify(imp1.body)}`)

        // Idempotent second merge import
        const imp2 = await env.http('POST', `/api/v1/plugins/${pluginId}/migration/import`, {
          body: { mode: 'merge', allowSensitive: true, dryRun: false, bundle },
        })
        assert.equal(imp2.status, 200, `${pluginId} idempotent merge import failed`)

        // Full resync
        const resync = await env.http('POST', `/api/v1/plugins/${pluginId}/migration/full-resync`, {
          body: { reason: 'phase4-roundtrip' },
        })
        assert.equal(resync.status, 200, `${pluginId} full-resync failed`)
      }

      // Verify exact restored rows in Postgres across all 5 plugins!
      assert.equal((await env.db.pool.query(`SELECT id FROM daily_todos ORDER BY id`)).rows.length, 2)
      assert.equal((await env.db.pool.query(`SELECT id FROM daily_events WHERE id = 'ev_mig_1'`)).rows.length, 1)
      assert.equal((await env.db.pool.query(`SELECT id FROM reminders WHERE id = 'rem_mig_1'`)).rows.length, 1)
      assert.equal((await env.db.pool.query(`SELECT path FROM documents WHERE path IN ('notes/mig-public', 'sealed/mig-secret')`)).rows.length, 2)
      assert.equal((await env.db.pool.query(`SELECT id FROM information_sources WHERE id = 'src_mig_1'`)).rows.length, 1)
      assert.equal((await env.db.pool.query(`SELECT id FROM candidates WHERE id = 'cand_mig_1'`)).rows.length, 1)
      assert.equal((await env.db.pool.query(`SELECT local_time FROM daily_digest_settings WHERE id = 'default'`)).rows[0]?.local_time, '21:30')
      assert.equal((await env.db.pool.query(`SELECT id FROM periodic_report_runs WHERE id = 'rep_mig_1'`)).rows.length, 1)
      assert.equal((await env.db.pool.query(`SELECT id FROM proposals WHERE id = 'prop_mig_1'`)).rows.length, 1)
      assert.equal((await env.db.pool.query(`SELECT id FROM acceptances WHERE id IN ('acc_mig_pub', 'acc_mig_sens')`)).rows.length, 2)
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('4. Red-team hardening regressions: KV isolation, vault_only->read_only floor, migration SSRF/XSS/checksum/scrubber & outbox prefix isolation', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p4-rt-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      const now = Date.now()
      const pair = await env.pairDevice('dev-p4-rt')
      const td = new TestDevice(env, pair.token, 'dev-p4-rt')
      await td.connect()

      // 4A. Reserved `__shared__` bot ID registration is blocked
      const badBotReg = await env.http('POST', '/api/v1/bots/registry', {
        body: { id: '__shared__', name: 'Spoof Shared', kind: 'custom' },
      })
      assert.ok(badBotReg.status === 400 || badBotReg.status === 403, `expected 400/403 for __shared__ bot id, got ${badBotReg.status}`)

      // 4B. bot_kv_memory cross-project clobber, prototype key, sensitive overwrite/delete oracle, and projectId:null strict scope
      await assert.rejects(
        () => env.core.hub.botKvMemory.set('bot_rt_1', '__proto__', 'evil'),
        /forbidden|invalid/i,
      )
      await env.core.hub.botKvMemory.set('bot_rt_1', 'notes', 'proj-a-data', { projectId: 'proj_a', privacy: 'normal' })
      await assert.rejects(
        () => env.core.hub.botKvMemory.set('bot_rt_1', 'notes', 'clobber-b', { projectId: 'proj_b', privacy: 'normal' }),
        /project/i,
      )
      await env.core.hub.botKvMemory.set('bot_rt_1', 'secret_key', 'top-secret', { projectId: null, privacy: 'sensitive' })
      await assert.rejects(
        () => env.core.hub.botKvMemory.set('bot_rt_1', 'secret_key', 'downgrade', { projectId: null, privacy: 'normal' }),
        /sensitive/i,
      )
      const delHidden = await env.core.hub.botKvMemory.delete('bot_rt_1', 'secret_key', { projectId: null, includeSensitive: false })
      assert.equal(delHidden, false, 'delete with includeSensitive:false must not delete sensitive entry')
      // projectId: null must NOT pull project-scoped rows from proj_a
      const nullScopeCtx = await env.core.hub.botKvMemory.buildFallbackMemoryContext({
        botId: 'bot_rt_1',
        projectId: null,
        includeShared: false,
        includePrivate: true,
      })
      assert.ok(!nullScopeCtx.ownEntries.some((e) => e.projectId === 'proj_a'), 'projectId:null must not leak project-scoped rows')

      // 4C. vault_only -> read_only floor on Bot Registry update, /chief/project-bots, forkSession & monitor PUT /memory
      const projRes = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'RT Strict Vault',
          deviceId: pair.deviceId,
          rootPath: '/tmp/rt-strict-vault',
          codeWritePolicy: 'vault_only',
          enableBot: false,
        },
      })
      assert.equal(projRes.status, 201)
      const projId = (projRes.body as { project: { id: string } }).project.id
      const projBot = await env.core.hub.botRegistry!.upsertBot({
        id: 'bot_rt_proj',
        kind: 'project',
        projectId: projId,
        name: 'RT Keeper',
        role: 'Keeper',
        executionMode: 'server',
        executorKind: 'dsh-builtin',
      })
      await env.db.pool.query(`UPDATE projects SET bot_agent_id = $2 WHERE id = $1`, [projId, projBot.id])
      const botSes = await seedSession(env, 'ses_rt_proj_bot', {
        agentId: projBot.id,
        botId: projBot.id,
        deviceId: pair.deviceId,
      })
      const monBot = await env.core.hub.botRegistry!.upsertBot({
        id: 'bot_rt_mon',
        kind: 'monitor',
        name: 'RT Monitor',
        role: 'Monitor',
        executionMode: 'server',
        executorKind: 'dsh-builtin',
      })

      // Disable anywhere.docs
      assert.equal((await env.http('POST', '/api/v1/plugins/anywhere.docs/disable', { body: {} })).status, 200)

      // Monitor bot cannot PUT /memory when docs disabled
      const monPut = await env.http('PUT', `/api/v1/bots/${monBot.id}/memory`, { body: { body: 'illegal write' } })
      assert.equal(monPut.status, 403)

      // /api/v1/chief/project-bots clamps codeWritePolicy -> read_only & nulls docPath
      const pbRes = await env.http('GET', '/api/v1/chief/project-bots')
      assert.equal(pbRes.status, 200)
      const pbList = (pbRes.body as { projectBots: Array<{ projectId: string; codeWritePolicy: string; docsEnabled?: boolean; docPath: string | null }> }).projectBots
      const rtPb = pbList.find((x) => x.projectId === projId)
      assert.ok(rtPb)
      assert.equal(rtPb.codeWritePolicy, 'read_only')
      assert.equal(rtPb.docsEnabled, false)
      assert.equal(rtPb.docPath, null)

      // Cannot escalate locked vault_only project bot permissions via PATCH /api/v1/bots/:agentId
      const escBot = await env.http('PATCH', `/api/v1/bots/${projBot.id}`, {
        body: { permissionMode: 'full' },
      })
      assert.equal(escBot.status, 403)

      // Cannot fork a Bot session (rejected fail-closed with 422 E_FORK_UNSUPPORTED)
      const forkBotRes = await env.http('POST', `/api/v1/sessions/${botSes}/fork`, { body: {} })
      assert.equal(forkBotRes.status, 422)
      assert.equal((forkBotRes.body as { error?: { code?: string } }).error?.code, 'E_FORK_UNSUPPORTED')

      // Disabled plugin migration import & full-resync are rejected with 404 E_PLUGIN_DISABLED (while kept-data export still lets users back up)
      const disResync = await env.http('POST', '/api/v1/plugins/anywhere.docs/migration/full-resync', { body: {} })
      assert.equal(disResync.status, 404)
      assert.equal((disResync.body as { error?: { code?: string } }).error?.code, 'E_PLUGIN_DISABLED')
      const disExp = await env.http('POST', '/api/v1/plugins/anywhere.docs/migration/export', { body: {} })
      assert.equal(disExp.status, 200)
      const disImp = await env.http('POST', '/api/v1/plugins/anywhere.docs/migration/import', {
        body: { mode: 'merge', bundle: (disExp.body as { bundle: unknown }).bundle },
      })
      assert.equal(disImp.status, 404)
      assert.equal((disImp.body as { error?: { code?: string } }).error?.code, 'E_PLUGIN_DISABLED')

      // Re-enable anywhere.docs for migration red-team tests
      assert.equal((await env.http('POST', '/api/v1/plugins/anywhere.docs/enable', { body: {} })).status, 200)

      // 4D. Unauthenticated oversized migration request rejected with 401 BEFORE body parsing (preParsing auth)
      const unauthOversize = await fetch(`${env.base}/api/v1/plugins/anywhere.docs/migration/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'merge', bundle: { data: 'x'.repeat(256 * 1024) } }),
      })
      assert.equal(unauthOversize.status, 401)

      // 4E. Authenticated envelope checksum binds includeSensitive & pluginId (tampering rejected with 400 E_VALIDATION)
      await env.db.pool.query(
        `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, agent_access, created_at, updated_at)
         VALUES ('notes/rt-idem', 'test', 'en', 1, '# Idempotent', $2, '', 'open', $1, $1)`,
        [now, 'c'.repeat(64)],
      )
      const docsExp = await env.http('POST', '/api/v1/plugins/anywhere.docs/migration/export', {
        body: { includeSensitive: true },
      })
      assert.equal(docsExp.status, 200)
      const docsBundle = (docsExp.body as { bundle: Record<string, unknown> }).bundle

      // Flipping includeSensitive without recomputing checksum MUST fail
      const flipSens = await env.http('POST', '/api/v1/plugins/anywhere.docs/migration/import', {
        body: { mode: 'merge', allowSensitive: false, bundle: { ...docsBundle, includeSensitive: false } },
      })
      assert.equal(flipSens.status, 400)
      assert.equal((flipSens.body as { error?: { code?: string } }).error?.code, 'E_VALIDATION')

      // Re-importing unchanged docs via merge MUST NOT bump revision
      const revBefore = Number((await env.db.pool.query<{ revision: number }>(`SELECT revision FROM documents WHERE path = 'notes/rt-idem'`)).rows[0]?.revision)
      const mergeIdem = await env.http('POST', '/api/v1/plugins/anywhere.docs/migration/import', {
        body: { mode: 'merge', allowSensitive: true, bundle: docsBundle },
      })
      assert.equal(mergeIdem.status, 200)
      const revAfter = Number((await env.db.pool.query<{ revision: number }>(`SELECT revision FROM documents WHERE path = 'notes/rt-idem'`)).rows[0]?.revision)
      assert.equal(revAfter, revBefore, 'idempotent merge must not inflate document revision')

      // Deeply nested (>24) payload fails closed with 400 E_VALIDATION
      let deep: Record<string, unknown> = { leaf: true }
      for (let i = 0; i < 30; i++) deep = { nested: deep }
      const deepRes = await env.http('POST', '/api/v1/plugins/anywhere.docs/migration/import', {
        body: {
          mode: 'merge',
          bundle: { ...docsBundle, payload: deep },
        },
      })
      assert.equal(deepRes.status, 400)

      // 4F. anywhere.sources deep nested secret scrub + !includeSensitive excludes candidates
      await env.db.pool.query(
        `INSERT INTO information_sources (id, kind, name, token_hash, connector_secret_enc, connector_config, created_at, updated_at)
         VALUES ('src_rt_scrub', 'webhook', 'Deep Scrub', 'th_never', 'enc_never',
                 '{"url":"https://user:superpass@hooks.example.com/in?token=qsec&ok=1","nested":{"password":"nested_secret","safe":"ok"}}'::jsonb, $1, $1)`,
        [now],
      )
      await env.db.pool.query(
        `INSERT INTO candidates (id, source_id, kind, title, payload, confidence, status, created_at)
         VALUES ('cand_rt_1', 'src_rt_scrub', 'todo', 'Private candidate', '{"text":"Private"}', 0.8, 'pending', $1)`,
        [now],
      )
      const srcPubExp = await env.http('POST', '/api/v1/plugins/anywhere.sources/migration/export', {
        body: { includeSensitive: false },
      })
      assert.equal(srcPubExp.status, 200)
      const srcPubStr = JSON.stringify(srcPubExp.body)
      assert.ok(!srcPubStr.includes('superpass'), 'URL password must be scrubbed')
      assert.ok(!srcPubStr.includes('qsec'), 'sensitive URL query token must be scrubbed')
      assert.ok(!srcPubStr.includes('nested_secret'), 'nested secret keys must be scrubbed recursively')
      const srcPubCounts = (srcPubExp.body as { bundle: { counts: Record<string, number> } }).bundle.counts
      assert.equal(srcPubCounts['candidates'], 0, 'candidates must be excluded when includeSensitive=false')

      // 4G. Outbox prefix cursor reset on full-resync does NOT clobber sibling prefixes (`daily` vs `daily_extra`)
      await env.db.pool.query(
        `INSERT INTO plugin_event_cursors (consumer_id, last_event_id, status, updated_at)
         VALUES ('anywhere.daily', 0, 'expired', $1),
                ('daily.sync', 0, 'expired', $1),
                ('daily_extra', 0, 'expired', $1)
         ON CONFLICT (consumer_id) DO UPDATE SET status = 'expired', last_event_id = 0`,
        [now],
      )
      const resyncPrefix = await env.http('POST', '/api/v1/plugins/anywhere.daily/migration/full-resync', {
        body: { reason: 'prefix-isolation-check' },
      })
      assert.equal(resyncPrefix.status, 200)
      const cursors = new Map(
        (await env.db.pool.query<{ consumer_id: string; status: string }>(
          `SELECT consumer_id, status FROM plugin_event_cursors WHERE consumer_id IN ('anywhere.daily', 'daily.sync', 'daily_extra')`,
        )).rows.map((r) => [r.consumer_id, r.status]),
      )
      assert.equal(cursors.get('anywhere.daily'), 'active')
      assert.equal(cursors.get('daily.sync'), 'active')
      assert.equal(cursors.get('daily_extra'), 'expired', 'sibling prefix daily_extra must NOT be modified by anywhere.daily resync')

      td.close()
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
