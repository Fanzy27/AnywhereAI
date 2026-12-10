import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { PROJECT_BOT_TOOLS, ProtocolError } from '@anywhereai/protocol'
import { parseTodos, applyTodoPatch } from '@anywhereai/docs'
import { makeEnv, nodeHello, openSse, TestDevice, waitFor, ADMIN, type Env } from './helpers.ts'

async function pairChiefToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: 'chief-host-' + Math.random().toString(36).slice(2, 6), name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}
import { buildChiefBoard } from '../src/chief/board.ts'
import { loadCompressedSessionBriefing, loadProjectSummaryBlock } from '../src/digest/daily.ts'
import { buildCompressedSessionsBriefing } from '../src/digest/compress.ts'
import { buildReportWorkerPrompt } from '../src/reports/prompts.ts'
import { buildInventory } from '../src/proposals/service.ts'

const cliDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
})

const superDecl = (id = 'chief', name = 'Anywhere') => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'super',
  name,
})

const botDecl = (id: string, name: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'server-bot',
  name,
  engine: { runtime: 'dsh', model: 'claude-opus-4' },
})

function wireDeviceHandlers(device: TestDevice, opts: { defaultCwd?: string; nextBotId?: () => string } = {}) {
  const sessions = new Map<string, Record<string, unknown>>()
  const opens: any[] = []
  const sends: any[] = []
  const stops: any[] = []

  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes,
      ...(p.cwd ? { cwd: p.cwd } : opts.defaultCwd ? { cwd: opts.defaultCwd } : {}),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
      ...(p.model ? { model: p.model } : {}),
      ...(p.effort ? { effort: p.effort } : {}),
      ...(p.worker ? { worker: p.worker } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  device.handlers.set('node.session.stop', (p: any) => {
    stops.push(p)
    return { stopped: true, droppedInputs: 0 }
  })
  device.handlers.set('node.session.archive', () => ({ archived: true }))
  device.handlers.set('node.agent.catalog', (p: any) => ({
    agentId: p.agentId,
    models: [{ id: 'sonnet', name: 'Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
    defaultModel: 'sonnet',
  }))
  device.handlers.set('node.bot.create', (p: any) => {
    const id = opts.nextBotId ? opts.nextBotId() : 'bot_prj_1'
    return { agent: botDecl(id, p.name) }
  })
  device.handlers.set('node.bot.delete', () => ({ deleted: true }))
  return { sessions, opens, sends, stops }
}

async function mcpCall(env: Env, token: string | null, name: string, args: Record<string, unknown> = {}) {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const text = res.body?.result?.content?.[0]?.text
  assert.ok(typeof text === 'string', JSON.stringify(res.body))
  return JSON.parse(text) as Record<string, any>
}

async function mcpList(env: Env, token: string | null): Promise<string[]> {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return (res.body?.result?.tools ?? []).map((t: any) => String(t.name))
}

let seqNo = 0
async function appendTurn(
  dev: TestDevice,
  sessionId: string,
  query: string,
  reply: string,
  opts: { inputId?: string; outcome?: 'completed' | 'failed'; at?: number; files?: string[] } = {},
) {
  const baseAt = opts.at ?? Date.now()
  const seq1 = ++seqNo * 10
  const seq2 = seq1 + 1
  const seq3 = seq1 + 2
  const seq4 = seq1 + 3
  const events: any[] = [
    {
      sessionId,
      agentPath: [],
      receivedAt: baseAt,
      source: { streamId: 's_' + sessionId, seq: seq1, index: 0 },
      kind: 'user_message',
      input: query,
      evidence: 'acknowledged',
      ...(opts.inputId ? { inputId: opts.inputId } : {}),
      origin: { kind: 'automation', source: 'test' },
    },
    {
      sessionId,
      agentPath: [],
      receivedAt: baseAt + 10,
      source: { streamId: 's_' + sessionId, seq: seq2, index: 0 },
      kind: 'turn_started',
    },
    ...(opts.files?.length
      ? [
          {
            sessionId,
            agentPath: [],
            receivedAt: baseAt + 15,
            source: { streamId: 's_' + sessionId, seq: seq3, index: 0 },
            kind: 'tool_call_started',
            callId: 'c_' + seq3,
            tool: 'edit',
            toolName: 'edit',
            toolKind: 'edit',
            title: 'Edit file',
            input: '{}',
            locations: opts.files.map((p) => ({ path: p })),
          },
          {
            sessionId,
            agentPath: [],
            receivedAt: baseAt + 16,
            source: { streamId: 's_' + sessionId, seq: seq3 + 1, index: 0 },
            kind: 'tool_call_ended',
            callId: 'c_' + seq3,
            result: 'ok',
            exitCode: 0,
          },
        ]
      : []),
    {
      sessionId,
      agentPath: [],
      receivedAt: baseAt + 20,
      source: { streamId: 's_' + sessionId, seq: seq4, index: 0 },
      kind: 'text_delta',
      text: reply,
      messageId: 'm_' + seq4,
    },
    {
      sessionId,
      agentPath: [],
      receivedAt: baseAt + 30,
      source: { streamId: 's_' + sessionId, seq: seq4 + 1, index: 0 },
      kind: 'turn_ended',
      outcome: opts.outcome === 'failed'
        ? { kind: 'failed', failure: 'provider', reason: 'simulated failure' }
        : { kind: opts.outcome ?? 'completed' },
    },
  ]
  await dev.append(sessionId, events)
}

describe('projects M3: core MCP tools, folding, circuit breakers & ecosystem backend', () => {
  test('GET /api/v1/chief/project-bots, 14-tool isolation, cross-project/device E_FORBIDDEN, offline E_DEVICE_OFFLINE, and user agent_stop confirmation', async () => {
    const env = await makeEnv()
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('mac-1')
      const dev1 = new TestDevice(env, p1.token, 'mac-1')
      dev1.agents = [cliDecl('claude', 'Claude'), cliDecl('codex', 'Codex'), superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_m3_${++botSeq}` })
      await dev1.connect()

      const p2 = await env.pairDevice('gpu-2')
      const dev2 = new TestDevice(env, p2.token, 'gpu-2')
      dev2.agents = [cliDecl('codex2', 'Codex GPU')]
      wireDeviceHandlers(dev2)
      await dev2.connect()

      const sse = await openSse(`${env.base}/api/v1/stream`, ADMIN)
      const c1 = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: p1.deviceId,
          rootPath: '/Users/alice/work/alpha',
          name: 'Alpha',
          enableBot: false,
          defaultAgentId: 'claude',
        },
      })
      assert.equal(c1.status, 201)
      const prj1Id = c1.body.project.id as string

      // Enable Bot via /bot and verify project_updated SSE fires AFTER DB update
      const botEnable = await env.http('POST', `/api/v1/projects/${prj1Id}/bot`, {
        body: { enabled: true, docMode: 'create_template', botName: 'Alpha管家' },
      })
      assert.equal(botEnable.status, 200, JSON.stringify(botEnable.body))
      const prj1 = botEnable.body.project
      await waitFor(() => sse.msgs.some((m) => m.type === 'project_updated' && m.projectId === prj1Id))
      sse.abort()

      const c2 = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: p2.deviceId,
          rootPath: '/srv/beta',
          name: 'Beta',
          enableBot: false,
        },
      })
      assert.equal(c2.status, 201)
      const prj2Id = c2.body.project.id as string

      // Chief client token for GET /api/v1/chief/project-bots
      const chiefToken = await pairChiefToken(env)
      const botsRes = await env.http('GET', '/api/v1/chief/project-bots', { token: chiefToken })
      assert.equal(botsRes.status, 200, JSON.stringify(botsRes.body))
      assert.equal(botsRes.body.projectBots.length, 1)
      assert.equal(botsRes.body.projectBots[0].projectId, prj1Id)
      assert.equal(botsRes.body.projectBots[0].botAgentId, prj1.botAgentId)
      assert.equal(botsRes.body.projectBots[0].botName, 'Alpha管家')
      assert.equal(botsRes.body.projectBots[0].deviceName, 'mac-1')

      // Provision Project Bot token via POST /api/v1/chief/project-bot
      const prov = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: prj1.botAgentId, projectId: prj1Id },
      })
      assert.equal(prov.status, 200, JSON.stringify(prov.body))
      const botToken = prov.body.token as string

      // Project Bot cannot access /api/v1/chief/project-bots (403 E_FORBIDDEN)
      const botListBots = await env.http('GET', '/api/v1/chief/project-bots', { token: botToken })
      assert.equal(botListBots.status, 403)
      assert.equal(botListBots.body.error.code, 'E_FORBIDDEN')

      // Monitor sub-bot cannot access /api/v1/chief/project-bots (403 E_FORBIDDEN)
      const monProv = await env.http('POST', '/api/v1/chief/monitor-bot', {
        token: chiefToken,
        body: { agentId: 'ag_monitor' },
      })
      assert.equal(monProv.status, 200)
      const monListBots = await env.http('GET', '/api/v1/chief/project-bots', { token: monProv.body.token })
      assert.equal(monListBots.status, 403)
      assert.equal(monListBots.body.error.code, 'E_FORBIDDEN')

      // MCP tools/list for Project Bot strictly equals the 16 PROJECT_BOT_TOOLS
      const listed = await mcpList(env, botToken)
      assert.deepEqual([...listed].sort(), [...PROJECT_BOT_TOOLS].sort())

      // Calling non-whitelisted existing tools as Project Bot returns E_FORBIDDEN; removed tools return E_UNSUPPORTED_METHOD
      for (const forbiddenTool of ['chief_board', 'project_dispatch', 'session_archive', 'sources_list', 'custom_source', 'pack', 'candidate_resolve']) {
        const out = await mcpCall(env, botToken, forbiddenTool, {})
        assert.equal(out.ok, false, forbiddenTool)
        assert.equal(out.code, 'E_FORBIDDEN', `${forbiddenTool} expected E_FORBIDDEN, got ${JSON.stringify(out)}`)
      }
      for (const removedTool of ['task_create', 'browser_open', 'todo_launch', 'project_todo_add', 'device_tools']) {
        const out = await mcpCall(env, botToken, removedTool, {})
        assert.equal(out.ok, false, removedTool)
        assert.equal(out.code, 'E_UNSUPPORTED_METHOD', `${removedTool} expected E_UNSUPPORTED_METHOD, got ${JSON.stringify(out)}`)
      }

      // Non-project-bot (Monitor Bot) still returns E_TOOL_NOT_DECLARED for undeclared existing tools
      const monCall = await mcpCall(env, monProv.body.token, 'chief_board', {})
      assert.equal(monCall.ok, false)
      assert.equal(monCall.code, 'E_TOOL_NOT_DECLARED')

      // Seed sessions: s1 in prj1 (user-started), s2 in prj2, s3 standalone on dev1
      await dev1.upsertSession('ses_p1_user', { agentId: 'claude', cwd: '/Users/alice/work/alpha/src', startedBy: 'you', title: 'Alpha User Task' })
      await appendTurn(dev1, 'ses_p1_user', 'Fix alpha bug', 'Found secret token issue in alpha')
      await dev2.upsertSession('ses_p2_other', { agentId: 'codex2', cwd: '/srv/beta', startedBy: 'you', title: 'Beta Secret' })
      await appendTurn(dev2, 'ses_p2_other', 'Beta query', 'Beta reply')
      await dev1.upsertSession('ses_standalone', { agentId: 'claude', cwd: '/Users/alice/other', startedBy: 'you', title: 'Standalone' })
      await env.core.chief.digest.idle()

      // agent_list scoped to dev1, excludes bots, rejects mismatched project
      const agList = await mcpCall(env, botToken, 'agent_list', {})
      assert.equal(agList.ok, true)
      assert.deepEqual(agList.agents.map((x: any) => x.id).sort(), ['claude', 'codex'])
      assert.equal((await mcpCall(env, botToken, 'agent_list', { device: p2.deviceId })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'agent_list', { project: prj2Id })).code, 'E_FORBIDDEN')

      // project_board & session_list locked to prj1
      const pBoard = await mcpCall(env, botToken, 'project_board', {})
      assert.equal(pBoard.ok, true)
      assert.equal(pBoard.board.project.id, prj1Id)
      assert.equal((await mcpCall(env, botToken, 'project_board', { project: prj2Id })).code, 'E_FORBIDDEN')
      const pSess = await mcpCall(env, botToken, 'session_list', {})
      assert.equal(pSess.ok, true)
      assert.deepEqual(pSess.sessions.map((x: any) => x.id), ['ses_p1_user'])
      assert.equal((await mcpCall(env, botToken, 'session_list', { project: prj2Id })).code, 'E_FORBIDDEN')

      // Read/grep isolation across projects/devices/cwds
      assert.equal((await mcpCall(env, botToken, 'session_outline', { session: 'ses_p2_other' })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'session_outline', { session: 'ses_standalone' })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'session_read', { session: 'ses_p2_other' })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'session_list', { session: 'ses_p2_other' })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'session_list', { device: p2.deviceId, detail: 'head' })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'session_list', { cwd: '/Users/alice/other' })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'session_grep', { pattern: 'Beta', device: p2.deviceId })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'session_grep', { pattern: 'Beta', session: 'ses_p2_other' })).code, 'E_FORBIDDEN')

      const okGrep = await mcpCall(env, botToken, 'session_grep', { pattern: 'alpha' })
      assert.equal(okGrep.ok, true)
      assert.ok(okGrep.matches.every((m: any) => m.session_id === 'ses_p1_user'))
      assert.equal((await mcpCall(env, botToken, 'session_grep', { pattern: 'Beta' })).matches.length, 0)

      // Write isolation: cross-device, cross-project, out-of-root cwd -> E_FORBIDDEN
      assert.equal((await mcpCall(env, botToken, 'agent_send', { open_only: true, agent: 'codex2', device: p2.deviceId })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'agent_send', { open_only: true, agent: 'claude', cwd: '/Users/alice/other' })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'agent_send', { session: 'ses_p2_other', message: 'hi', request_id: 'r_cross_1' })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'agent_send', { session: 'ses_standalone', message: 'hi', request_id: 'r_cross_2' })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'agent_send', { agent: 'claude', cwd: '/Users/alice/work/alpha2', message: 'hi', request_id: 'r_cross_3' })).code, 'E_FORBIDDEN')
      // Project Bot may explicitly pass reply_to="chief" on an in-project session (default remains "bot")
      const replyChiefRes = await mcpCall(env, botToken, 'agent_send', { session: 'ses_p1_user', message: 'hi', reply_to: 'chief', request_id: 'r_reply_chief' })
      assert.equal(replyChiefRes.ok, true, `Project Bot reply_to="chief" should succeed: ${JSON.stringify(replyChiefRes)}`)

      // agent_stop on user-started session -> confirmation card (not immediate stop)
      const stopUser = await mcpCall(env, botToken, 'agent_stop', { session: 'ses_p1_user', reason: 'stuck', request_id: 'stop_u1' })
      assert.equal(stopUser.ok, true)
      assert.equal(stopUser.confirmation_required, true)
      assert.ok(stopUser.confirmation_id)
      const confRow = (await env.db.query(`SELECT status, action FROM session_action_confirmations WHERE id=$1`, [stopUser.confirmation_id])).rows[0]
      assert.equal(confRow?.status, 'pending')
      assert.equal(confRow?.action, 'agent_stop')

      // Offline bound device -> E_DEVICE_OFFLINE
      dev1.close()
      await waitFor(() => !env.hub.isOnline(p1.deviceId))
      const offOpen = await mcpCall(env, botToken, 'agent_send', { open_only: true, agent: 'claude', request_id: 'off_open_1' })
      assert.equal(offOpen.ok, false)
      assert.equal(offOpen.code, 'E_DEVICE_OFFLINE')

      dev2.close()
    } finally {
      await env.close()
    }
  })

  test('retired project_todo_add stays removed; native project & inbox/tasks todo writes keep marker roundtrip and deterministic IDs', async () => {
    const nowMs = Date.UTC(2026, 10, 29, 10, 0, 0)
    const env = await makeEnv({}, { chiefNow: () => nowMs, docNow: () => nowMs })
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('todo-dev')
      const dev1 = new TestDevice(env, p1.token, 'todo-dev')
      dev1.agents = [cliDecl('claude'), superDecl()]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_todo_${++botSeq}` })
      await dev1.connect()

      const chiefToken = await pairChiefToken(env)
      const cBound = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/bound-app', name: 'Bound App', slug: 'bound-app', enableBot: true, docMode: 'create_template' },
      })
      assert.equal(cBound.status, 201)
      const prjBound = cBound.body.project
      const provBound = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: prjBound.botAgentId, projectId: prjBound.id },
      })
      const boundToken = provBound.body.token as string

      // 1) project_todo_add is no longer exposed in tools/list and fails with E_UNSUPPORTED_METHOD
      const boundToolsRes = await env.http('POST', '/api/v1/mcp', {
        token: boundToken,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      })
      assert.equal(boundToolsRes.status, 200)
      assert.equal((boundToolsRes.body?.result?.tools ?? []).some((t: any) => t.name === 'project_todo_add'), false)
      const removedCall = await mcpCall(env, boundToken, 'project_todo_add', { text: 'Legacy call' })
      assert.equal(removedCall.ok, false)
      assert.equal(removedCall.code, 'E_UNSUPPORTED_METHOD')

      // 2) Native Vault commit of a plain `- [ ]` todo line auto-assigns a deterministic todo ID and preserves markers
      const docInit = (await env.http('GET', '/api/v1/docs/projects/bound-app/index')).body.doc
      const withTodo = String(docInit.body).replace(/(## 待办\s*\n)/, `$1- [ ] Add streaming metrics @prio(high) <!-- from:project-bot:${prjBound.id} -->\n`)
      const commitRes = await env.http('POST', '/api/v1/docs/commit', {
        body: { session: 'ui', lang: 'zh', description: 'native todo', writes: [{ path: 'projects/bound-app/index', body: withTodo, base_revision: docInit.revision }] },
      })
      assert.equal(commitRes.status, 200, JSON.stringify(commitRes.body))
      const afterDoc = (await env.http('GET', '/api/v1/docs/projects/bound-app/index')).body.doc
      const parsed = parseTodos('projects/bound-app/index', afterDoc.body, { defaultProject: 'bound-app' })
      const added = parsed.find((t) => t.text === 'Add streaming metrics')
      assert.ok(added && (added.id.startsWith('td_') || added.id.startsWith('md_')), `expected deterministic todo id, got ${JSON.stringify(added)}`)
      const patched = applyTodoPatch(afterDoc.body, added!.id, { done: true, state: 'done' }, { docPath: 'projects/bound-app/index' })
      assert.ok(patched.includes(`<!-- from:project-bot:${prjBound.id} -->`))

      dev1.close()
    } finally {
      await env.close()
    }
  })

  test('quiet reply_to=bot wake routing, project_dispatch, project_escalate, project_status_update & circuit breakers', async () => {
    // Fixed daytime clock (14:00 Asia/Shanghai) so routine project_escalation (priority=70) is not deferred by wall-clock quiet hours.
    const dayNow = Date.UTC(2026, 10, 29, 6, 0, 0)
    const env = await makeEnv({}, { chiefNow: () => dayNow })
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('cb-dev')
      const dev1 = new TestDevice(env, p1.token, 'cb-dev')
      dev1.agents = [cliDecl('claude'), superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_cb_${++botSeq}` })
      await dev1.connect()

      // Open Chief session so loopCheck/from_session works
      await dev1.upsertSession('ses_chief_main', { agentId: 'chief', startedBy: 'you', title: 'Chief' })

      const sseGlobal = await openSse(`${env.base}/api/v1/stream`, ADMIN)
      const c1 = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/cb', name: 'CB Project', enableBot: true, docMode: 'create_template', defaultAgentId: 'claude' },
      })
      assert.equal(c1.status, 201)
      const prj = c1.body.project

      const c2 = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/cb2', name: 'CB Project 2', enableBot: true, docMode: 'none' },
      })
      assert.equal(c2.status, 201)
      const prj2 = c2.body.project

      const chiefToken = await pairChiefToken(env)
      const prov1 = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: prj.botAgentId, projectId: prj.id },
      })
      const botToken1 = prov1.body.token as string

      // 1) project_status_update updates DB & emits project_status_updated global SSE
      const stUp = await mcpCall(env, botToken1, 'project_status_update', {
        status_summary: 'Implementing MCP circuit breakers',
        focus: 'Circuit breakers',
        blockers: ['none'],
        next_steps: ['run core tests'],
      })
      assert.equal(stUp.ok, true)
      await waitFor(() => sseGlobal.msgs.some((m) => m.type === 'project_status_updated' && m.projectId === prj.id && m.statusSummary === 'Implementing MCP circuit breakers'))
      sseGlobal.abort()

      // 2) project_dispatch (Chief -> Project Bot, depth=1)
      const disp = await mcpCall(env, chiefToken, 'project_dispatch', {
        project: prj.id,
        goal: 'Ship feature X',
        done_when: ['Tests green'],
        request_id: 'pd_1',
      })
      assert.equal(disp.ok, true, JSON.stringify(disp))
      assert.equal(disp.dispatch_depth, 1)

      // 3) Project Bot dispatches child via agent_send(reply_to='bot') -> depth=2
      const sendChild = await mcpCall(env, botToken1, 'agent_send', {
        agent: 'claude',
        session: 'new',
        message: 'Implement feature X',
        reply_to: 'bot',
        request_id: 'bot_send_1',
      })
      assert.equal(sendChild.ok, true, JSON.stringify(sendChild))
      assert.equal(sendChild.reply_to, 'bot')
      assert.equal(sendChild.dispatch_depth, 2)
      const childSid = sendChild.session_id as string

      // Child finishes turn -> silent receipt appended to bot_session_id + wake ONLY for bot_agent_id (NOT Chief!)
      await appendTurn(dev1, childSid, 'Implement feature X', 'Feature X done and tested', { inputId: sendChild.input_id })
      await env.core.chief.idle()

      const botEvs = await env.db.query<{ payload: any }>(`SELECT payload FROM session_events WHERE session_id=$1`, [prj.botSessionId])
      assert.ok(botEvs.rows.some((r) => r.payload?.id === 'receipt:bot_send_1'), 'receipt appended to Project Bot session')

      const chiefWakePoll = await env.http('GET', '/api/v1/chief/wakes/next', { token: chiefToken })
      assert.equal(chiefWakePoll.status, 200)
      assert.equal(chiefWakePoll.body.wake, null, 'Chief wake queue must NOT receive reply_to=bot wake')

      const botWakePoll = await env.http('GET', `/api/v1/chief/wakes/next?targetAgentId=${prj.botAgentId}`, { token: botToken1 })
      assert.equal(botWakePoll.status, 200)
      assert.ok(botWakePoll.body.wake)
      assert.equal(botWakePoll.body.wake.targetAgentId, prj.botAgentId)
      const ackBot = await env.http('POST', `/api/v1/chief/wakes/${botWakePoll.body.wake.id}/ack`, { token: botToken1, body: { ok: true } })
      assert.equal(ackBot.status, 200)

      // 4) Ban ProjectBot <-> ProjectBot
      const botToBot = await mcpCall(env, botToken1, 'agent_send', {
        agent: prj2.botAgentId,
        message: 'hey peer bot',
        request_id: 'b2b_1',
      })
      assert.equal(botToBot.ok, false)
      assert.equal(botToBot.code, 'E_FORBIDDEN')

      // 5) dispatch_depth > 2 -> E_WAITING_LOOP
      const depthTooDeep = await mcpCall(env, botToken1, 'agent_send', {
        agent: 'claude',
        session: 'new',
        from_session: childSid, // childSid has dispatch_depth=2
        message: 'nest again',
        request_id: 'deep_3',
      })
      assert.equal(depthTooDeep.ok, false)
      assert.equal(depthTooDeep.code, 'E_WAITING_LOOP')

      // 6) Chief -> ProjectBot -> Chief ping-pong breaker (fresh project with no exec turns)
      const cPing = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/ping', name: 'Ping Proj', enableBot: true, docMode: 'none' },
      })
      const prjPing = cPing.body.project
      const provPing = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: prjPing.botAgentId, projectId: prjPing.id },
      })
      const pingToken = provPing.body.token as string

      // Chief rejects calling project_escalate
      assert.equal((await mcpCall(env, chiefToken, 'project_escalate', { subject: 'x', summary: 'y' })).code, 'E_FORBIDDEN')

      const pd1 = await mcpCall(env, chiefToken, 'project_dispatch', { project: prjPing.id, goal: 'Do out-of-scope work', request_id: 'pp_d1' })
      assert.equal(pd1.ok, true)
      const esc1 = await mcpCall(env, pingToken, 'project_escalate', { kind: 'out_of_scope', subject: 'Needs another machine', summary: 'Cannot run on dev1', request_id: 'pp_e1' })
      assert.equal(esc1.ok, true)
      assert.ok(esc1.notice_id)
      assert.ok(esc1.wake_id)
      // 3rd hop without intervening user/exec turn -> E_WAITING_LOOP
      const pd2 = await mcpCall(env, chiefToken, 'project_dispatch', { project: prjPing.id, goal: 'Bounce back again', request_id: 'pp_d2' })
      assert.equal(pd2.ok, false)
      assert.equal(pd2.code, 'E_WAITING_LOOP')

      // Verify escalation woke Chief (target_agent_id IS NULL)
      const chiefEscWake = await env.http('GET', '/api/v1/chief/wakes/next', { token: chiefToken })
      assert.equal(chiefEscWake.status, 200)
      assert.ok(chiefEscWake.body.wake)
      assert.equal(chiefEscWake.body.wake.kind, 'project_escalation')
      assert.equal(chiefEscWake.body.wake.targetAgentId, null)

      // 7) Min privilege intersection: autonomy_mode='ask_all' OR device tier='read' blocks act
      await env.http('PATCH', `/api/v1/projects/${prj.id}`, { body: { autonomyMode: 'ask_all' } })
      const askAllBlocked = await mcpCall(env, botToken1, 'agent_send', { open_only: true, agent: 'claude', request_id: 'ask_blk_1' })
      assert.equal(askAllBlocked.ok, false)
      assert.equal(askAllBlocked.code, 'E_FORBIDDEN')
      await env.http('PATCH', `/api/v1/projects/${prj.id}`, { body: { autonomyMode: 'auto_low_risk' } })

      await env.http('PUT', `/api/v1/devices/${p1.deviceId}/agents/claude/chief-tier`, { body: { tier: 'read' } })
      const devReadBlocked = await mcpCall(env, botToken1, 'agent_send', { session: childSid, message: 'blocked by read tier', request_id: 'tier_blk_1' })
      assert.equal(devReadBlocked.ok, false)
      assert.equal(devReadBlocked.code, 'E_FORBIDDEN')
      await env.http('PUT', `/api/v1/devices/${p1.deviceId}/agents/claude/chief-tier`, { body: { tier: 'act' } })

      // 8) Max 1 auto-retry cap on consecutive failed dispatches (2 failures -> 3rd blocked with E_BUDGET)
      const tkObj = await env.core.chief.tasks.create('chief', { title: 'Retry capped task', origin: 'chief' })
      const taskId = tkObj.id
      const f1 = await mcpCall(env, botToken1, 'agent_send', { session: childSid, task: taskId, message: 'attempt 1', request_id: 'ret_1' })
      assert.equal(f1.ok, true)
      await appendTurn(dev1, childSid, 'attempt 1', 'failed 1', { inputId: f1.input_id, outcome: 'failed' })
      await env.core.chief.idle()

      const f2 = await mcpCall(env, botToken1, 'agent_send', { session: childSid, task: taskId, message: 'attempt 2 (auto retry)', request_id: 'ret_2' })
      assert.equal(f2.ok, true)
      await appendTurn(dev1, childSid, 'attempt 2 (auto retry)', 'failed 2', { inputId: f2.input_id, outcome: 'failed' })
      await env.core.chief.idle()

      const f3 = await mcpCall(env, botToken1, 'agent_send', { session: childSid, task: taskId, message: 'attempt 3 (over limit)', request_id: 'ret_3' })
      assert.equal(f3.ok, false)
      assert.equal(f3.code, 'E_BUDGET')

      dev1.close()
    } finally {
      await env.close()
    }
  })

  test('folding protocol: chief_board, agent_sessions, agent_digest, Reporter loadCompressedSessionBriefing & prompts', async () => {
    const nowMs = Date.UTC(2026, 10, 29, 10, 0, 0)
    const env = await makeEnv({}, { chiefNow: () => nowMs })
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('fold-dev')
      const dev1 = new TestDevice(env, p1.token, 'fold-dev')
      dev1.agents = [cliDecl('claude'), superDecl('chief')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_fold_${++botSeq}` })
      await dev1.connect()

      // Managed project with 4 child sessions (one waiting_user!) + 1 Plain project with 2 sessions
      const cm = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/Users/dev/managed-proj', name: 'ManagedApp', enableBot: true, docMode: 'create_template' },
      })
      const managed = cm.body.project
      await env.http('PATCH', `/api/v1/projects/${managed.id}`, { body: { statusSummary: '4 child sessions active' } })

      const cp = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/Users/dev/plain-proj', name: 'PlainBlog', enableBot: false },
      })
      const plain = cp.body.project

      const cu = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/Users/dev/unbound-proj', name: 'UnboundDir', enableBot: false },
      })
      assert.equal(cu.status, 201)

      for (let i = 1; i <= 4; i++) {
        await dev1.upsertSession(`ses_m_${i}`, { agentId: 'claude', cwd: '/Users/dev/managed-proj/pkg' + i, title: `Managed Child ${i}` })
        await appendTurn(dev1, `ses_m_${i}`, `Query m${i}`, `Reply m${i}`, { at: nowMs - 60_000 + i * 1000, files: [`src/m${i}.ts`] })
      }
      await appendTurn(dev1, managed.botSessionId, 'Summarize progress', 'All 4 modules in flight', { at: nowMs - 30_000 })

      // Make ses_m_4 waiting_user so it penetrates to top approvals waiting(...)
      await dev1.append('ses_m_4', [{
        sessionId: 'ses_m_4',
        agentPath: [],
        receivedAt: nowMs - 10_000,
        source: { streamId: 's_wait', seq: 999, index: 0 },
        kind: 'app_request',
        requestId: 'req_wait_m4',
        type: 'approval',
        requestKind: 'approval',
      } as any])

      await dev1.upsertSession('ses_p_1', { agentId: 'claude', cwd: '/Users/dev/plain-proj', title: 'Plain Session 1' })
      await appendTurn(dev1, 'ses_p_1', 'Polish CSS', 'Polished typography', { at: nowMs - 40_000 })
      await dev1.upsertSession('ses_loose_1', { agentId: 'claude', cwd: '/tmp/scratch', title: 'Loose Session' })
      await appendTurn(dev1, 'ses_loose_1', 'Loose query', 'Loose reply', { at: nowMs - 50_000 })
      await env.core.chief.digest.idle()

      // 1) chief_board folding + waiting_user penetration + privacy/path bounds
      const board = await buildChiefBoard(env.db, { maxChars: 2500, now: nowMs, isOnline: (id) => env.hub.isOnline(id) })
      assert.ok(board.chars <= 2500)
      assert.ok(!board.text.includes('/Users/'), 'no /Users/ home paths')
      assert.ok(board.text.includes('Managed Projects (folded'), board.text)
      assert.ok(board.text.includes('4 child sessions active'), board.text)
      assert.ok(board.text.includes('+1 more child sessions'), board.text)
      assert.match(board.text, /approvals waiting\(\d+\):.*ses_m_4/)
      assert.ok(board.text.includes('[PlainBlog]'), board.text)
      assert.ok(board.text.includes('ses_p_1'), board.text)

      const tiny = await buildChiefBoard(env.db, { maxChars: 300, now: nowMs })
      assert.ok(tiny.chars <= 300)

      // 2) session_list folding + drill-down
      const chiefToken = await pairChiefToken(env)
      const agSessFolded = await mcpCall(env, chiefToken, 'session_list', { agent: 'claude', device: p1.deviceId })
      assert.equal(agSessFolded.ok, true)
      assert.ok(!agSessFolded.sessions.some((s: any) => s.id.startsWith('ses_m_')), 'managed children folded out by default')
      assert.ok(agSessFolded.sessions.some((s: any) => s.id === 'ses_p_1'), 'plain project unfolded')
      assert.ok(agSessFolded.folded_projects.some((fp: any) => fp.project_id === managed.id && fp.child_count === 4))

      const agSessExpanded = await mcpCall(env, chiefToken, 'session_list', { agent: 'claude', device: p1.deviceId, project: managed.id })
      assert.equal(agSessExpanded.sessions.length, 4)

      const agDigFolded = await mcpCall(env, chiefToken, 'session_list', { device: p1.deviceId })
      assert.ok(!agDigFolded.items.some((it: any) => it.head.session_id.startsWith('ses_m_')))
      assert.ok(agDigFolded.items.some((it: any) => it.head.session_id === 'ses_p_1'))
      assert.ok(agDigFolded.folded_projects.some((fp: any) => fp.project_id === managed.id && fp.child_count === 4))

      const agDigExpanded = await mcpCall(env, chiefToken, 'session_list', { device: p1.deviceId, include_project_children: true })
      assert.ok(agDigExpanded.items.some((it: any) => it.head.session_id === 'ses_m_1'))

      // topic / cwd filtered session_list skips folding and does not attach unrelated folded_projects
      const agDigTopic = await mcpCall(env, chiefToken, 'session_list', { device: p1.deviceId, topic: 'Query m1' })
      assert.equal(agDigTopic.ok, true)
      assert.equal(agDigTopic.folded_projects, undefined, 'topic-filtered session_list must not attach folded_projects')
      assert.ok(agDigTopic.items.some((it: any) => it.head.session_id === 'ses_m_1'))

      const agDigCwd = await mcpCall(env, chiefToken, 'session_list', { device: p1.deviceId, cwd: '/Users/dev/plain-proj' })
      assert.equal(agDigCwd.ok, true)
      assert.equal(agDigCwd.folded_projects, undefined, 'cwd-filtered session_list must not attach folded_projects')
      assert.ok(agDigCwd.items.some((it: any) => it.head.session_id === 'ses_p_1'))

      // 3) Reporter loadCompressedSessionBriefing & loadProjectSummaryBlock & prompts
      const briefing = await loadCompressedSessionBriefing(env.db, {
        startMs: nowMs - 3_600_000,
        endMs: nowMs + 60_000,
        timeZone: 'Asia/Shanghai',
        maxChars: 12_000,
        periodLabel: '今日',
      })
      assert.equal(briefing.sessionsIncluded, briefing.sessionsTotal)
      assert.ok(briefing.sessionsTotal >= 7)
      assert.ok(briefing.text.includes('[托管折叠] ManagedApp'), briefing.text)
      assert.ok(briefing.text.includes('4 child sessions active'), briefing.text)
      assert.ok(briefing.text.includes('[纯目录项目 · 不折叠 · PlainBlog]'), briefing.text)
      for (const id of [managed.botSessionId, 'ses_m_1', 'ses_m_2', 'ses_m_3', 'ses_m_4', 'ses_p_1', 'ses_loose_1']) {
        assert.ok(briefing.text.includes(id), `100% coverage missing ${id}`)
      }

      const projBlock = await loadProjectSummaryBlock(env.db)
      assert.ok(projBlock.includes('[托管 · 有项目管家]'), projBlock)
      assert.ok(projBlock.includes('4 child sessions active'), projBlock)
      assert.ok(projBlock.includes('UnboundDir'), projBlock)

      const ddPrompt = await buildReportWorkerPrompt({
        db: env.db,
        runId: 'run_dd_1',
        reportKind: 'daily_digest',
        date: '2026-11-29',
        timezone: 'Asia/Shanghai',
        periodKey: '2026-11-29',
        targetDocPath: 'journal/2026/11/2026-11-29',
      })
      assert.ok(ddPrompt.includes('[托管折叠]'))
      assert.ok(ddPrompt.includes('[纯目录项目 · 不折叠]'))

      const mbPrompt = await buildReportWorkerPrompt({
        db: env.db,
        runId: 'run_mb_1',
        reportKind: 'morning_brief',
        date: '2026-11-29',
        timezone: 'Asia/Shanghai',
        periodKey: '2026-11-29',
        targetDocPath: 'journal/2026/11/2026-11-29',
      })
      assert.doesNotMatch(mbPrompt, /session_outline\(session\)/)

      dev1.close()
    } finally {
      await env.close()
    }
  })

  test('ProposalTarget(project_bot) lifecycle, anti-premature review, direct_cli override lock, and global search for projects', async () => {
    const env = await makeEnv()
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('prop-dev')
      const dev1 = new TestDevice(env, p1.token, 'prop-dev')
      dev1.agents = [cliDecl('claude'), superDecl('chief')]
      const dev1Hooks = wireDeviceHandlers(dev1, { nextBotId: () => `bot_prop_${++botSeq}` })
      await dev1.connect()

      const p2 = await env.pairDevice('prop-dev-2')
      const dev2 = new TestDevice(env, p2.token, 'prop-dev-2')
      dev2.agents = [cliDecl('codex2')]
      wireDeviceHandlers(dev2)
      await dev2.connect()

      const c1 = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: p1.deviceId,
          rootPath: '/work/prop-app',
          name: 'PropApp',
          description: 'Searchable Apollo engine project',
          enableBot: true,
          docMode: 'create_template',
          defaultAgentId: 'claude',
        },
      })
      const prj = c1.body.project
      const chiefToken = await pairChiefToken(env)
      const prov = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: prj.botAgentId, projectId: prj.id },
      })
      const botToken = prov.body.token as string

      // 1) buildInventory includes projects
      const inv = await buildInventory(env.hub, env.db)
      assert.ok(inv.projects.some((x) => x.projectId === prj.id && x.botAgentId === prj.botAgentId))

      // 2) Project Bot proposal_create without candidate + isolation locks
      assert.equal((await mcpCall(env, botToken, 'proposal_create', { candidate: 'cnd_1', title: 'x', message: 'm', done_when: ['d'] })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'proposal_create', { title: 'x', message: 'm', done_when: ['d'], target: { mode: 'new', device: p2.deviceId } })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'proposal_create', { title: 'x', message: 'm', done_when: ['d'], target: { mode: 'new', cwd: '/work/outside' } })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botToken, 'proposal_create', { title: 'x', message: 'm', done_when: ['d'], target: { mode: 'project_bot' } })).code, 'E_FORBIDDEN')

      const botProp = await mcpCall(env, botToken, 'proposal_create', {
        title: 'Run migration on prop-app',
        goal: 'Apply schema update safely',
        message: 'Execute migration script',
        done_when: ['Migration applied'],
        risk: 'high',
        target: { mode: 'new', agent: 'claude', cwd: '/work/prop-app/db' },
      })
      assert.equal(botProp.ok, true, JSON.stringify(botProp))
      assert.equal(botProp.proposal.target.projectId, prj.id)
      assert.equal(botProp.proposal.target.deviceId, p1.deviceId)

      // 3) Chief proposal_create with mode='project_bot' from candidate
      const src = await env.http('POST', '/api/v1/sources', {
        body: {
          kind: 'wechat',
          name: 'Apollo Chat',
          cloudAnalysis: false,
          monitoring: { mode: 'selected', targets: [{ id: 'grp_apollo', kind: 'group', label: 'Apollo', enabled: true, note: '' }] },
        },
      })
      assert.equal(src.status, 201, JSON.stringify(src.body))
      await env.db.query(
        `INSERT INTO candidates(id, source_id, kind, title, confidence, evidence, payload, status, created_at)
         VALUES ('cnd_prj_1', $1, 'task', 'Fix Apollo regression', 0.9, '[]'::jsonb, '{"goal":"Fix regression"}'::jsonb, 'pending', $2)`,
        [src.body.source.id, Date.now()],
      )

      const chiefProp = await mcpCall(env, chiefToken, 'proposal_create', {
        candidate: 'cnd_prj_1',
        feasible: true,
        target: { mode: 'project_bot', project: prj.id },
        message: 'Route Apollo regression fix',
        done_when: ['Regression test passes'],
      })
      assert.equal(chiefProp.ok, true, JSON.stringify(chiefProp))
      assert.equal(chiefProp.proposal.target.mode, 'project_bot')
      assert.equal(chiefProp.proposal.target.projectId, prj.id)
      assert.equal(chiefProp.proposal.target.botAgentId, prj.botAgentId)

      // Approve mode='project_bot' -> delivers to bot_session_id, binds taskId
      const decBot = await env.http('POST', `/api/v1/proposals/${chiefProp.proposal.id}/decide`, {
        body: { action: 'approve', acceptance: 'user' },
      })
      assert.equal(decBot.status, 200, JSON.stringify(decBot.body))
      assert.equal(decBot.body.ok, true)
      const taskId = decBot.body.proposal.taskId as string
      assert.ok(taskId)

      // Project Bot routes to child execution session with taskId, then finishes its own routing turn (WITH inputId matching production) ->
      // 0 premature Chief turn_done wakes, 0 intent_id=0 ledger rows, and task MUST remain 'running' (not premature 'review')
      const botDelivery = dev1Hooks.sends.find((s: any) => s.sessionId === prj.botSessionId)
      assert.ok(botDelivery?.inputId, 'expected proposal dispatch inputId on Project Bot session')
      const childDisp = await mcpCall(env, botToken, 'agent_send', {
        agent: 'claude',
        session: 'new',
        task: taskId,
        message: 'Execute regression fix',
        reply_to: 'bot',
        request_id: 'prop_route_1',
      })
      assert.equal(childDisp.ok, true)
      await appendTurn(dev1, prj.botSessionId, 'Route Apollo', 'Delegated to claude child session', { inputId: botDelivery.inputId })
      await env.core.chief.idle()

      const chiefTurnDoneWakes = (await env.db.query<{ id: number }>(
        `SELECT id FROM chief_wakes WHERE kind = 'turn_done' AND target_agent_id IS NULL`,
      )).rows
      assert.equal(chiefTurnDoneWakes.length, 0, 'Bot routing turn must NOT emit premature Chief turn_done wake')

      const bogusLedgerRows = (await env.db.query<{ id: number }>(
        `SELECT id FROM message_ledger WHERE intent_id = 0`,
      )).rows
      assert.equal(bogusLedgerRows.length, 0, 'Synthetic proposal receipt must NOT write intent_id=0 row to message_ledger')

      const taskMid = (await env.db.query<{ state: string }>(`SELECT state FROM tasks WHERE id=$1`, [taskId])).rows[0]
      assert.equal(taskMid?.state, 'running', 'Bot routing turn must NOT prematurely flip task to review while child is running')

      // NR-3: Child finishes a `reply_to='bot'` turn -> task stays 'running' (no premature Chief task_review wake!),
      // quiet receipt wakes Project Bot, and Project Bot's wrap-up turn finalizes task -> 'review'.
      await appendTurn(dev1, childDisp.session_id, 'Execute regression fix', 'Regression fixed', { inputId: childDisp.input_id })
      await env.core.chief.idle()
      const taskStillRunning = (await env.db.query<{ state: string }>(`SELECT state FROM tasks WHERE id=$1`, [taskId])).rows[0]
      assert.equal(taskStillRunning?.state, 'running', 'child reply_to=bot completion must not flip task to review before Project Bot wrap-up')
      const chiefPrematureReview = (await env.db.query<{ id: number }>(
        `SELECT id FROM chief_wakes WHERE kind = 'task_review' AND target_agent_id IS NULL`,
      )).rows
      assert.equal(chiefPrematureReview.length, 0, 'child reply_to=bot completion must not wake Chief with premature task_review')

      // Project Bot wrap-up turn (with no remaining open child dispatches) transitions task -> 'review'
      await appendTurn(dev1, prj.botSessionId, 'Review child receipt', 'Verified regression fix and updated project status')
      await env.core.chief.idle()
      const taskDone = (await env.db.query<{ state: string }>(`SELECT state FROM tasks WHERE id=$1`, [taskId])).rows[0]
      assert.equal(taskDone?.state, 'review')

      // 4) Override target from project_bot -> direct_cli (locked to project.device_id & project.root_path)
      await env.db.query(
        `INSERT INTO candidates(id, source_id, kind, title, confidence, evidence, payload, status, created_at)
         VALUES ('cnd_prj_2', $1, 'task', 'Direct CLI override', 0.9, '[]'::jsonb, '{}'::jsonb, 'pending', $2)`,
        [src.body.source.id, Date.now()],
      )
      const pOv = await mcpCall(env, chiefToken, 'proposal_create', {
        candidate: 'cnd_prj_2',
        feasible: true,
        target: { mode: 'project_bot', project: prj.id },
        message: 'Direct or routed fix',
        done_when: ['Done'],
      })
      // Cross-device override rejected with 403 E_FORBIDDEN
      const badDevOv = await env.http('POST', `/api/v1/proposals/${pOv.proposal.id}/decide`, {
        body: { action: 'approve', target: { mode: 'new', deviceId: p2.deviceId, agentId: 'codex2', cwd: '/work/prop-app' } },
      })
      assert.equal(badDevOv.status, 403)
      assert.equal(badDevOv.body.error.code, 'E_FORBIDDEN')

      // Out-of-root override rejected with 403 E_FORBIDDEN
      const badCwdOv = await env.http('POST', `/api/v1/proposals/${pOv.proposal.id}/decide`, {
        body: { action: 'approve', target: { mode: 'new', deviceId: p1.deviceId, agentId: 'claude', cwd: '/work/other' } },
      })
      assert.equal(badCwdOv.status, 403)
      assert.equal(badCwdOv.body.error.code, 'E_FORBIDDEN')

      // Bot targets rejected on direct_cli mode='new' override with 403 E_FORBIDDEN
      const badBotOv = await env.http('POST', `/api/v1/proposals/${pOv.proposal.id}/decide`, {
        body: { action: 'approve', target: { mode: 'new', deviceId: p1.deviceId, agentId: prj.botAgentId, cwd: '/work/prop-app' } },
      })
      assert.equal(badBotOv.status, 403)
      assert.equal(badBotOv.body.error.code, 'E_FORBIDDEN')

      const badChiefOv = await env.http('POST', `/api/v1/proposals/${pOv.proposal.id}/decide`, {
        body: { action: 'approve', target: { mode: 'new', deviceId: p1.deviceId, agentId: 'chief', cwd: '/work/prop-app' } },
      })
      assert.equal(badChiefOv.status, 403)
      assert.equal(badChiefOv.body.error.code, 'E_FORBIDDEN')

      // Valid direct_cli override inside project root succeeds
      const goodOv = await env.http('POST', `/api/v1/proposals/${pOv.proposal.id}/decide`, {
        body: { action: 'approve', target: { mode: 'new', agentId: 'claude', cwd: '/work/prop-app/sub' } },
      })
      assert.equal(goodOv.status, 200, JSON.stringify(goodOv.body))
      assert.equal(goodOv.body.proposal.target.mode, 'new')
      assert.equal(goodOv.body.proposal.target.deviceId, p1.deviceId)
      assert.equal(goodOv.body.proposal.target.cwd, '/work/prop-app/sub')

      // 5) Global search for projects
      const sDefault = await env.http('GET', '/api/v1/search/global', { query: { q: 'Apollo' } })
      assert.equal(sDefault.status, 200)
      assert.ok(sDefault.body.projects.some((p: any) => p.id === prj.id && p.hasBot === true))

      const sTypeOnly = await env.http('GET', '/api/v1/search/global', { query: { q: 'PropApp', types: 'project' } })
      assert.equal(sTypeOnly.status, 200)
      assert.equal(sTypeOnly.body.projects.length, 1)
      assert.equal(sTypeOnly.body.projects[0].id, prj.id)

      // Archived projects filtered by includeArchived=false
      await env.http('DELETE', `/api/v1/projects/${prj.id}`)
      const sNoArch = await env.http('GET', '/api/v1/search/global', { query: { q: 'PropApp', types: 'project', includeArchived: 'false' } })
      assert.equal(sNoArch.body.projects.length, 0)
      const sWithArch = await env.http('GET', '/api/v1/search/global', { query: { q: 'PropApp', types: 'project', includeArchived: 'true' } })
      assert.equal(sWithArch.body.projects.length, 1)

      dev1.close()
      dev2.close()
    } finally {
      await env.close()
    }
  })

  test('M3 R2 remediation: from_session isolation & depth floor, device_agent_tier=none on project_sessions/project_board, and cross-project task binding guard', async () => {
    const env = await makeEnv()
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('rem-dev-1')
      const dev1 = new TestDevice(env, p1.token, 'rem-dev-1')
      dev1.agents = [cliDecl('claude'), cliDecl('codex'), superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_rem_${++botSeq}` })
      await dev1.connect()

      const p2 = await env.pairDevice('rem-dev-2')
      const dev2 = new TestDevice(env, p2.token, 'rem-dev-2')
      dev2.agents = [cliDecl('codex2')]
      wireDeviceHandlers(dev2)
      await dev2.connect()

      const c1 = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/rem-p1', name: 'RemP1', enableBot: true, docMode: 'none', defaultAgentId: 'claude' },
      })
      assert.equal(c1.status, 201)
      const prj1 = c1.body.project

      const c2 = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p2.deviceId, rootPath: '/work/rem-p2', name: 'RemP2', enableBot: true, docMode: 'none', defaultAgentId: 'codex2' },
      })
      assert.equal(c2.status, 201)
      const prj2 = c2.body.project

      const chiefToken = await pairChiefToken(env)
      const prov1 = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: prj1.botAgentId, projectId: prj1.id },
      })
      const botToken1 = prov1.body.token as string

      // Seed sessions: Chief session, P1 child user session, P1 codex session, P2 session
      await dev1.upsertSession('ses_rem_chief', { agentId: 'chief', startedBy: 'you', title: 'Chief' })
      await dev1.upsertSession('ses_rem_p1_user', { agentId: 'claude', cwd: '/work/rem-p1/app', startedBy: 'you', title: 'P1 User' })
      await dev1.upsertSession('ses_rem_p1_codex', { agentId: 'codex', cwd: '/work/rem-p1/codex', startedBy: 'you', title: 'P1 Codex' })
      await dev2.upsertSession('ses_rem_p2', { agentId: 'codex2', cwd: '/work/rem-p2/app', startedBy: 'you', title: 'P2 Session' })

      // 1) agent_send with foreign project's from_session or Chief's from_session -> E_FORBIDDEN + zero receipt leak
      const badFromForeign = await mcpCall(env, botToken1, 'agent_send', {
        session: 'ses_rem_p1_user',
        from_session: 'ses_rem_p2',
        message: 'attempt receipt injection to p2',
        request_id: 'rem_from_p2',
      })
      assert.equal(badFromForeign.ok, false)
      assert.equal(badFromForeign.code, 'E_FORBIDDEN')

      const badFromChief = await mcpCall(env, botToken1, 'agent_send', {
        session: 'ses_rem_p1_user',
        from_session: 'ses_rem_chief',
        message: 'attempt receipt injection to chief',
        request_id: 'rem_from_chief',
      })
      assert.equal(badFromChief.ok, false)
      assert.equal(badFromChief.code, 'E_FORBIDDEN')

      const leakedReceipts = (await env.db.query<{ request_id: string }>(
        `SELECT request_id FROM agent_dispatch_receipts WHERE request_id IN ('rem_from_p2', 'rem_from_chief')`,
      )).rows
      assert.equal(leakedReceipts.length, 0, 'rejected from_session must leave zero receipts')

      // 2) Depth-breaker floor: after project_dispatch (depth=1 on bot_session_id), passing a depth-0 project child
      // as from_session must NOT downgrade dispatch_depth below 2
      const pd = await mcpCall(env, chiefToken, 'project_dispatch', {
        project: prj1.id,
        goal: 'Implement depth check',
        done_when: ['Done'],
        request_id: 'rem_pd_1',
      })
      assert.equal(pd.ok, true)
      assert.equal(pd.dispatch_depth, 1)

      const sendWithChildFrom = await mcpCall(env, botToken1, 'agent_send', {
        agent: 'claude',
        session: 'new',
        from_session: 'ses_rem_p1_user',
        message: 'child work',
        request_id: 'rem_child_from_1',
      })
      assert.equal(sendWithChildFrom.ok, true, JSON.stringify(sendWithChildFrom))
      assert.equal(sendWithChildFrom.dispatch_depth, 2, 'botSessionDepth=1 must floor dispatch_depth at 2')

      // 3) Cross-project task binding guard in agent_send (normal & open_only)
      const tkP2 = await env.core.chief.tasks.create('chief', { title: 'Project 2 Task', origin: 'chief' })
      const p2TaskId = tkP2.id
      await env.core.chief.tasks.bindSession(p2TaskId, 'ses_rem_p2')

      const sendForeignTask = await mcpCall(env, botToken1, 'agent_send', {
        session: 'ses_rem_p1_user',
        task: p2TaskId,
        message: 'hijack p2 task',
        request_id: 'rem_task_hijack_1',
      })
      assert.equal(sendForeignTask.ok, false)
      assert.equal(sendForeignTask.code, 'E_FORBIDDEN')

      const openForeignTask = await mcpCall(env, botToken1, 'agent_send', {
        open_only: true,
        agent: 'claude',
        task: p2TaskId,
        request_id: 'rem_task_hijack_2',
      })
      assert.equal(openForeignTask.ok, false)
      assert.equal(openForeignTask.code, 'E_FORBIDDEN')

      // 4) device_agent_tier = 'none' blocks session_list and project_board for Project Bot & Chief
      await env.http('PUT', `/api/v1/devices/${p1.deviceId}/chief-tier`, { body: { tier: 'none' } })
      const botProjSessNone = await mcpCall(env, botToken1, 'session_list', {})
      assert.equal(botProjSessNone.ok, false)
      assert.equal(botProjSessNone.code, 'E_FORBIDDEN')

      const botProjBoardNone = await mcpCall(env, botToken1, 'project_board', {})
      assert.equal(botProjBoardNone.ok, false)
      assert.equal(botProjBoardNone.code, 'E_FORBIDDEN')

      const chiefProjSessNone = await mcpCall(env, chiefToken, 'session_list', { project: prj1.id })
      assert.equal(chiefProjSessNone.ok, false)
      assert.equal(chiefProjSessNone.code, 'E_FORBIDDEN')

      const chiefProjBoardNone = await mcpCall(env, chiefToken, 'project_board', { project: prj1.id })
      assert.equal(chiefProjBoardNone.ok, false)
      assert.equal(chiefProjBoardNone.code, 'E_FORBIDDEN')

      // Per-agent 'none' override filters that agent's sessions from session_list
      await env.http('PUT', `/api/v1/devices/${p1.deviceId}/chief-tier`, { body: { tier: 'act' } })
      await env.http('PUT', `/api/v1/devices/${p1.deviceId}/agents/codex/chief-tier`, { body: { tier: 'none' } })
      const filteredProjSess = await mcpCall(env, botToken1, 'session_list', {})
      assert.equal(filteredProjSess.ok, true)
      assert.ok(!filteredProjSess.sessions.some((s: any) => s.agent_id === 'codex'), 'agent with tier=none must be excluded')
      assert.ok(filteredProjSess.sessions.some((s: any) => s.agent_id === 'claude'))
      assert.equal((await mcpCall(env, botToken1, 'session_list', { agent: 'codex' })).code, 'E_FORBIDDEN')

      dev1.close()
      dev2.close()
    } finally {
      await env.close()
    }
  })

  test('M3 R3 remediation: folding-pagination >200 & bot-shadowing, ghost project E_NOT_FOUND, 0-turn briefing, privacy redaction, project_dispatch tier, and todo_launch project lock', async () => {
    const env = await makeEnv()
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('r3-dev-1')
      const dev1 = new TestDevice(env, p1.token, 'r3-dev-1')
      dev1.agents = [cliDecl('claude'), superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_r3_${++botSeq}` })
      await dev1.connect()

      const p2 = await env.pairDevice('r3-dev-2')
      const dev2 = new TestDevice(env, p2.token, 'r3-dev-2')
      dev2.agents = [cliDecl('claude'), cliDecl('codex2')]
      wireDeviceHandlers(dev2)
      await dev2.connect()

      const chiefToken = await pairChiefToken(env)

      // 1) Create M1 (managed), M2 (managed), Plain1 (plain), QuietM3 (managed with 0 turns)
      const m1 = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/r3-m1', name: 'M1Proj', enableBot: true, docMode: 'create_template', slug: 'm1proj', defaultAgentId: 'claude' },
      })).body.project
      const m2 = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/r3-m2', name: 'M2Proj', enableBot: true, docMode: 'none', defaultAgentId: 'claude' },
      })).body.project
      const plain1 = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/r3-plain', name: 'Plain1Proj', enableBot: false },
      })).body.project
      const quietM3 = (await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/r3-quiet', name: 'QuietM3', enableBot: true, docMode: 'none', defaultAgentId: 'claude' },
      })).body.project

      assert.ok(m1.botSessionId && m2.botSessionId && quietM3.botSessionId && plain1.id)

      const now = Date.now()
      // Older plain (3) + standalone (2) sessions
      for (let i = 1; i <= 3; i++) {
        await dev1.upsertSession(`ses_r3_plain_${i}`, { agentId: 'claude', cwd: '/work/r3-plain', title: `Plain ${i}` })
        await appendTurn(dev1, `ses_r3_plain_${i}`, `Plain q${i}`, `Plain r${i}`, { at: now - 120_000 + i * 100 })
      }
      for (let i = 1; i <= 2; i++) {
        await dev1.upsertSession(`ses_r3_loose_${i}`, { agentId: 'claude', cwd: '/work/r3-loose', title: `Loose ${i}` })
        await appendTurn(dev1, `ses_r3_loose_${i}`, `Loose q${i}`, `Loose r${i}`, { at: now - 110_000 + i * 100 })
      }
      // Older M2 sessions (5)
      for (let i = 1; i <= 5; i++) {
        await dev1.upsertSession(`ses_r3_m2_${i}`, { agentId: 'claude', cwd: '/work/r3-m2', title: `M2 ${i}` })
      }
      await env.db.query(`UPDATE sessions SET last_at = $1 WHERE id LIKE 'ses_r3_m2_%'`, [now - 90_000])

      // Bulk-seed 210 newer sessions in M1 (>200 folding-pagination boundary)
      const m1Values: string[] = []
      const m1Params: unknown[] = [p1.deviceId, m1.id]
      for (let i = 1; i <= 210; i++) {
        const sid = `ses_r3_m1_${String(i).padStart(3, '0')}`
        const ts = now - 50_000 + i * 10
        m1Values.push(`($${m1Params.length + 1}, 'claude', $1, $2, 'auto', 'idle', false, 'normal', 'normal', false, 'you', '/work/r3-m1', $${m1Params.length + 2}, $${m1Params.length + 2}, $${m1Params.length + 3})`)
        m1Params.push(sid, ts, `M1 Child ${i}`)
      }
      await env.db.query(
        `INSERT INTO sessions (id, agent_id, device_id, project_id, project_pin, state, writes, privacy, kind, worker, started_by, cwd, created_at, last_at, title)
         VALUES ${m1Values.join(', ')}`,
        m1Params,
      )

      // Fix 1: session_list(agent) with 210 in M1, 5 in M2, 3 plain, 2 standalone (limit=20)
      const agSess = await mcpCall(env, chiefToken, 'session_list', { agent: 'claude', device: p1.deviceId, limit: 20 })
      assert.equal(agSess.ok, true, JSON.stringify(agSess))
      assert.equal(agSess.sessions.length, 5, 'all 3 plain + 2 standalone sessions must be returned')
      const fpM1 = agSess.folded_projects.find((f: any) => f.project_id === m1.id)
      const fpM2 = agSess.folded_projects.find((f: any) => f.project_id === m2.id)
      assert.equal(fpM1?.child_count, 210, 'M1 child_count must not be truncated at 60/200')
      assert.equal(fpM2?.child_count, 5, 'M2 must not be starved by M1')

      // Fix 2: session_list({ limit: 2 }) with newer bot_session_id turns
      await appendTurn(dev1, m1.botSessionId, 'Bot turn M1', 'Bot reply M1', { at: now + 10_000 })
      await appendTurn(dev1, m2.botSessionId, 'Bot turn M2', 'Bot reply M2', { at: now + 11_000 })
      await env.core.chief.digest.idle()

      const agDig = await mcpCall(env, chiefToken, 'session_list', { device: p1.deviceId, limit: 2 })
      assert.equal(agDig.ok, true, JSON.stringify(agDig))
      assert.equal(agDig.items.length, 2, 'bot sessions must not consume session_list limit slots')
      assert.ok(agDig.items.every((it: any) => it.head.session_id !== m1.botSessionId && it.head.session_id !== m2.botSessionId))

      // Fix 4: session_list with non-existent project -> E_NOT_FOUND
      const ghostSess = await mcpCall(env, chiefToken, 'session_list', { agent: 'claude', project: 'prj_ghost' })
      assert.equal(ghostSess.ok, false)
      assert.equal(ghostSess.code, 'E_NOT_FOUND')
      const ghostDig = await mcpCall(env, chiefToken, 'session_list', { project: 'prj_ghost', detail: 'head' })
      assert.equal(ghostDig.ok, false)
      assert.equal(ghostDig.code, 'E_NOT_FOUND')

      // Fix 3: loadCompressedSessionBriefing with 0-turn QuietM3 must NOT emit phantom [托管折叠] block
      // Fix 6: managed child session with privacy='private' must NOT leak title or reply in [托管折叠]
      await dev1.upsertSession('ses_r3_priv', { agentId: 'claude', cwd: '/work/r3-m2', privacy: 'private', title: 'PrivateTitleX' })
      await appendTurn(dev1, 'ses_r3_priv', 'PrivateQueryX', 'PrivateReplyX', { at: now + 500 })
      await env.core.chief.digest.idle()

      const briefing = await loadCompressedSessionBriefing(env.db, {
        startMs: now - 3_600_000,
        endMs: now + 3_600_000,
        timeZone: 'UTC',
        maxChars: 24_000,
      })
      assert.ok(!briefing.text.includes('QuietM3'), `0-turn managed project must not emit phantom [托管折叠]:\n${briefing.text}`)
      assert.ok(briefing.text.includes('ses_r3_priv'), 'private session ID must remain covered')
      assert.ok(!briefing.text.includes('PrivateTitleX'), `private title leaked:\n${briefing.text}`)
      assert.ok(!briefing.text.includes('PrivateReplyX'), `private reply leaked:\n${briefing.text}`)

      const directCompressed = buildCompressedSessionsBriefing([], {
        fmtTime: () => '12:00',
        maxChars: 8_000,
        managedProjects: [{
          projectId: m2.id,
          name: 'M2Proj',
          slug: 'm2proj',
          rootPath: '/work/r3-m2',
          botAgentId: m2.botAgentId,
          botSessionId: m2.botSessionId,
          childSessions: [{
            sessionId: 'ses_priv_unit',
            agentId: 'claude',
            title: 'PrivateTitleX',
            privacy: 'private',
            turnCount: 2,
            rollingSummary: 'SecretRollingSummary',
            createdAt: now,
            lastAt: now,
            cwd: '/work/r3-m2/secret',
            entries: [],
          }],
        }],
      })
      assert.ok(directCompressed.text.includes('ses_priv_unit'))
      assert.ok(!directCompressed.text.includes('PrivateTitleX'))
      assert.ok(!directCompressed.text.includes('SecretRollingSummary'))

      // Fix 5 + NR-10: project_dispatch blocks device tier='none' (E_FORBIDDEN), but allows tier='read'
      // (passing a read-only hint while Project Bot's own execution tools remain hard-locked at effectiveTier='read').
      await env.http('PUT', `/api/v1/devices/${p1.deviceId}/chief-tier`, { body: { tier: 'none' } })
      const pdNone = await mcpCall(env, chiefToken, 'project_dispatch', { project: m1.id, goal: 'Should fail', request_id: 'r3_pd_none' })
      assert.equal(pdNone.ok, false)
      assert.equal(pdNone.code, 'E_FORBIDDEN')

      await env.http('PUT', `/api/v1/devices/${p1.deviceId}/chief-tier`, { body: { tier: 'read' } })
      const pdRead = await mcpCall(env, chiefToken, 'project_dispatch', { project: m1.id, goal: 'Triage and update project doc on read-tier device', request_id: 'r3_pd_read' })
      assert.equal(pdRead.ok, true, JSON.stringify(pdRead))
      const provM1 = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: m1.botAgentId, projectId: m1.id },
      })
      const botReadSend = await mcpCall(env, provM1.body.token as string, 'agent_send', { agent: 'claude', session: 'new', message: 'must remain blocked', request_id: 'r3_bot_read_block' })
      assert.equal(botReadSend.ok, false)
      assert.equal(botReadSend.code, 'E_FORBIDDEN')

      await env.http('PUT', `/api/v1/devices/${p1.deviceId}/chief-tier`, { body: { tier: 'act' } })

      // Fix 7: todo_launch project device / root_path / offline lock (via projects/<slug>/index doc AND @project(<slug>))
      const projDoc = (await env.http('GET', '/api/v1/docs/projects/m1proj/index')).body.doc
      const projTodoBody = projDoc.body.trimEnd() + '\n- [ ] Bound proj todo <!-- todo:td_r3_proj -->\n'
      const cProjDoc = await env.http('POST', '/api/v1/docs/commit', {
        body: { session: 'ui', lang: 'zh', description: 'add proj todo', writes: [{ path: 'projects/m1proj/index', body: projTodoBody, base_revision: projDoc.revision }] },
      })
      assert.equal(cProjDoc.status, 200, JSON.stringify(cProjDoc.body))

      const inboxDocRes = await env.http('GET', '/api/v1/docs/inbox/tasks')
      const inboxBaseBody = inboxDocRes.status === 200
        ? String(inboxDocRes.body.doc.body).trimEnd()
        : '---\ntype: tasks\ncreated: 2026-11-29\n---\n# 待办\n\n## 待办'
      const inboxTodoBody = `${inboxBaseBody}\n- [ ] Tagged proj todo @project(m1proj) <!-- todo:td_r3_tag -->\n`
      const cInboxDoc = await env.http('POST', '/api/v1/docs/commit', {
        body: {
          session: 'ui',
          lang: 'zh',
          description: 'add tagged todo',
          writes: [{ path: 'inbox/tasks', body: inboxTodoBody, base_revision: inboxDocRes.status === 200 ? inboxDocRes.body.doc.revision : 0 }],
        },
      })
      assert.equal(cInboxDoc.status, 200, JSON.stringify(cInboxDoc.body))

      // Cross-device rejected
      const tlCrossDev = await mcpCall(env, chiefToken, 'agent_send', {
        todo_id: 'td_r3_proj',
        doc_path: 'projects/m1proj/index',
        agent: 'claude',
        device: p2.deviceId,
        cwd: '/work/r3-m1',
      })
      assert.equal(tlCrossDev.ok, false)
      assert.equal(tlCrossDev.code, 'E_FORBIDDEN')

      const tlTagCrossDev = await mcpCall(env, chiefToken, 'agent_send', {
        todo_id: 'td_r3_tag',
        doc_path: 'inbox/tasks',
        agent: 'claude',
        device: p2.deviceId,
      })
      assert.equal(tlTagCrossDev.ok, false)
      assert.equal(tlTagCrossDev.code, 'E_FORBIDDEN')

      // Out-of-root cwd rejected
      const tlBadCwd = await mcpCall(env, chiefToken, 'agent_send', {
        todo_id: 'td_r3_proj',
        doc_path: 'projects/m1proj/index',
        agent: 'claude',
        device: p1.deviceId,
        cwd: '/work/outside',
      })
      assert.equal(tlBadCwd.ok, false)
      assert.equal(tlBadCwd.code, 'E_FORBIDDEN')

      // Managed Project todo launch without bypass_project_bot_reason is blocked with E_FORBIDDEN
      const tlManagedBlocked = await mcpCall(env, chiefToken, 'agent_send', {
        todo_id: 'td_r3_proj',
        doc_path: 'projects/m1proj/index',
        agent: 'claude',
        device: p1.deviceId,
        cwd: '/work/r3-m1/sub',
        request_id: 'r3_tl_proj_blocked',
      })
      assert.equal(tlManagedBlocked.ok, false)
      assert.equal(tlManagedBlocked.code, 'E_FORBIDDEN')
      assert.match(String(tlManagedBlocked.message), /project_dispatch/)

      // Valid bound launch with explicit user-named executor exemption succeeds, attaches projectId, and records audit_log exemption
      const tlOkProj = await mcpCall(env, chiefToken, 'agent_send', {
        todo_id: 'td_r3_proj',
        doc_path: 'projects/m1proj/index',
        agent: 'claude',
        device: p1.deviceId,
        cwd: '/work/r3-m1/sub',
        bypass_project_bot_reason: 'User explicitly requested direct Claude Code execution for this todo',
        request_id: 'r3_tl_proj_ok',
      })
      assert.equal(tlOkProj.ok, true, JSON.stringify(tlOkProj))
      assert.equal(tlOkProj.exemption?.recorded, true)
      assert.equal(tlOkProj.exemption?.audit_action, 'chief.managed_project_bypass')
      const sesProj = (await env.http('GET', `/api/v1/sessions/${tlOkProj.session_id}`)).body.session
      assert.equal(sesProj.projectId, m1.id)
      assert.equal(sesProj.deviceId, p1.deviceId)
      assert.equal(sesProj.cwd, '/work/r3-m1/sub')
      const tlAudit = (await env.db.query<{ action: string; target_id: string; details: any }>(
        `SELECT action, target_id, details FROM audit_log WHERE action='chief.managed_project_bypass' AND target_id=$1 ORDER BY at DESC LIMIT 1`,
        [m1.id],
      )).rows[0]
      assert.equal(tlAudit?.action, 'chief.managed_project_bypass')
      assert.equal(tlAudit?.details?.tool, 'todo_launch')
      assert.match(String(tlAudit?.details?.reason), /Claude Code/)

      // Name-based @project(<name>) on an unbound project + launch.cwd fallback + stale launch.cwd clamping
      const unboundCreate = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: p1.deviceId,
          rootPath: '/work/r3-unbound-name',
          name: 'Alpha Name Match',
          slug: 'alpha-name-match',
          docMode: 'none',
          defaultAgentId: 'claude',
        },
      })
      assert.equal(unboundCreate.status, 201, JSON.stringify(unboundCreate.body))
      const unboundProj = unboundCreate.body.project

      const inboxCur = (await env.http('GET', '/api/v1/docs/inbox/tasks')).body.doc
      const inboxExtra = [
        String(inboxCur.body).trimEnd(),
        '- [ ] Name matched todo @project(alpha name match) <!-- todo:td_r3_name launch={"cwd":"/work/outside-stale"} -->',
        '- [ ] Cwd matched todo <!-- todo:td_r3_cwd launch={"cwd":"/work/r3-unbound-name/pkg","deviceId":"' + p1.deviceId + '"} -->',
      ].join('\n') + '\n'
      const cInboxExtra = await env.http('POST', '/api/v1/docs/commit', {
        body: {
          session: 'ui',
          lang: 'zh',
          description: 'add name and cwd matched todos',
          writes: [{ path: 'inbox/tasks', body: inboxExtra, base_revision: inboxCur.revision }],
        },
      })
      assert.equal(cInboxExtra.status, 200, JSON.stringify(cInboxExtra.body))

      const tlByName = await mcpCall(env, chiefToken, 'agent_send', {
        todo_id: 'td_r3_name',
        doc_path: 'inbox/tasks',
        request_id: 'r3_tl_by_name',
      })
      assert.equal(tlByName.ok, true, JSON.stringify(tlByName))
      const sesByName = (await env.http('GET', `/api/v1/sessions/${tlByName.session_id}`)).body.session
      assert.equal(sesByName.projectId, unboundProj.id)
      assert.equal(sesByName.deviceId, p1.deviceId)
      assert.equal(sesByName.cwd, '/work/r3-unbound-name')

      const tlByCwd = await mcpCall(env, chiefToken, 'agent_send', {
        todo_id: 'td_r3_cwd',
        doc_path: 'inbox/tasks',
        request_id: 'r3_tl_by_cwd',
      })
      assert.equal(tlByCwd.ok, true, JSON.stringify(tlByCwd))
      const sesByCwd = (await env.http('GET', `/api/v1/sessions/${tlByCwd.session_id}`)).body.session
      assert.equal(sesByCwd.projectId, unboundProj.id)
      assert.equal(sesByCwd.deviceId, p1.deviceId)
      assert.equal(sesByCwd.cwd, '/work/r3-unbound-name/pkg')

      // Offline bound device -> E_DEVICE_OFFLINE
      dev1.close()
      await waitFor(() => !env.hub.isOnline(p1.deviceId))
      const tlOffline = await mcpCall(env, chiefToken, 'agent_send', {
        todo_id: 'td_r3_tag',
        doc_path: 'inbox/tasks',
        agent: 'claude',
        request_id: 'r3_tl_offline',
      })
      assert.equal(tlOffline.ok, false)
      assert.equal(tlOffline.code, 'E_DEVICE_OFFLINE')

      dev2.close()
    } finally {
      await env.close()
    }
  })

  test('Round 4 fixes: NR-11 slug scope, NR-1xRC-4 candidate dispatch, NR-6 scanStuck folding + notif guard, NR-2 bot proposal quiet receipt, NR-9, NR-12, and 3A progressive drilldown', async () => {
    const now = Date.UTC(2026, 10, 29, 6, 0, 0) // 14:00 Asia/Shanghai (daytime)
    const env = await makeEnv({}, { chiefNow: () => now })
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('r4-dev-1')
      const dev1 = new TestDevice(env, p1.token, 'r4-dev-1')
      dev1.agents = [cliDecl('claude'), superDecl('chief', 'Anywhere')]
      const dev1Hooks = wireDeviceHandlers(dev1, { nextBotId: () => `bot_r4_${++botSeq}` })
      await dev1.connect()

      const c1 = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/r4-alpha', name: 'Alpha App', slug: 'alpha-app', enableBot: true, docMode: 'create_template', defaultAgentId: 'claude' },
      })
      assert.equal(c1.status, 201, JSON.stringify(c1.body))
      const prj1 = c1.body.project

      const c2 = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/r4-beta', name: 'Beta App', slug: 'beta-app', enableBot: true, docMode: 'none', defaultAgentId: 'claude' },
      })
      assert.equal(c2.status, 201, JSON.stringify(c2.body))
      const prj2 = c2.body.project

      const chiefToken = await pairChiefToken(env)
      const prov1 = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: prj1.botAgentId, projectId: prj1.id },
      })
      const botToken1 = prov1.body.token as string

      // Seed normal + sensitive sessions in Alpha App
      await dev1.upsertSession('ses_r4_norm', { agentId: 'claude', cwd: '/work/r4-alpha/src', title: 'Alpha Normal' })
      for (let t = 0; t < 4; t++) {
        await appendTurn(dev1, 'ses_r4_norm', `Alpha turn ${t} query`, `Alpha turn ${t} reply with keyword NEEDLE_${t} ` + 'z'.repeat(2_000), { at: now - 300_000 + t * 10_000 })
      }
      await dev1.upsertSession('ses_r4_sens', { agentId: 'claude', cwd: '/work/r4-alpha/sec', privacy: 'sensitive', title: 'Alpha Sensitive' })
      await appendTurn(dev1, 'ses_r4_sens', 'Sensitive query', 'Sensitive reply', { at: now - 100_000 })
      await env.core.chief.digest.idle()

      // 1) NR-11: Project Bot passes own slug on all scoped tools -> ok; foreign slug/id -> E_FORBIDDEN
      for (const [tool, args] of [
        ['project_board', { project: 'alpha-app' }],
        ['session_list', { project: 'alpha-app' }],
        ['project_status_update', { project: 'alpha-app', status_summary: 'Updated via slug' }],
        ['agent_list', { project: 'alpha-app', include_models: false }],
        ['session_list', { project: 'alpha-app', detail: 'head' }],
        ['session_grep', { project: 'alpha-app', pattern: 'NEEDLE_2' }],
        ['proposal_create', { title: 'Slug prop', message: 'Run fix', done_when: ['ok'], target: { mode: 'new', project: 'alpha-app', agent: 'claude' } }],
      ] as Array<[string, Record<string, unknown>]>) {
        const res = await mcpCall(env, botToken1, tool, args)
        assert.equal(res.ok, true, `${tool} with own slug failed: ${JSON.stringify(res)}`)
      }
      // Chief can also query session_list by project slug
      const chiefSlugSessions = await mcpCall(env, chiefToken, 'session_list', { agent: 'claude', project: 'alpha-app' })
      assert.equal(chiefSlugSessions.ok, true, JSON.stringify(chiefSlugSessions))
      assert.ok(chiefSlugSessions.sessions.some((s: any) => s.id === 'ses_r4_norm'))
      for (const [tool, args] of [
        ['project_board', { project: 'beta-app' }],
        ['session_list', { project: 'beta-app' }],
        ['session_list', { project: 'beta-app', detail: 'head' }],
        ['session_grep', { project: 'beta-app', pattern: 'NEEDLE' }],
        ['proposal_create', { title: 'Cross', message: 'Run', done_when: ['ok'], target: { mode: 'new', project: 'beta-app', agent: 'claude' } }],
      ] as Array<[string, Record<string, unknown>]>) {
        const res = await mcpCall(env, botToken1, tool, args)
        assert.equal(res.ok, false, `${tool} with foreign slug must fail`)
        assert.equal(res.code, 'E_FORBIDDEN')
      }

      // 2) Item 3A: project_board rollingSummary (normal only), session_list multi-session default='head' & sensitive E_PRIVATE, session_read defaults (6000c, tail=2), session_grep(project=slug)
      const pb = await mcpCall(env, chiefToken, 'project_board', { project: 'alpha-app' })
      assert.equal(pb.ok, true, JSON.stringify(pb))
      const normBoardSess = pb.board.sessions.find((s: any) => s.id === 'ses_r4_norm')
      const sensBoardSess = pb.board.sessions.find((s: any) => s.id === 'ses_r4_sens')
      assert.ok(typeof normBoardSess?.rolling_summary === 'string' && normBoardSess.rolling_summary.length > 0 && normBoardSess.rolling_summary.length <= 120)
      assert.equal(sensBoardSess?.rolling_summary, undefined, 'sensitive session must not expose rollingSummary on project_board')

      const digHeadDefault = await mcpCall(env, chiefToken, 'session_list', { project: 'alpha-app', detail: 'entries' })
      assert.equal(digHeadDefault.ok, true)
      const normDigItem = digHeadDefault.items.find((it: any) => it.head.session_id === 'ses_r4_norm')
      assert.ok(normDigItem)
      assert.deepEqual(normDigItem.entries, [], 'multi-session session_list must downgrade to head (0 entries)')

      const digSensFull = await mcpCall(env, chiefToken, 'session_list', { session: 'ses_r4_sens', detail: 'full' })
      assert.equal(digSensFull.ok, false)
      assert.equal(digSensFull.code, 'E_PRIVATE', 'sensitive session must reject detail=full with E_PRIVATE')

      const readDefault = await mcpCall(env, chiefToken, 'session_read', { session: 'ses_r4_norm' })
      assert.equal(readDefault.ok, true, JSON.stringify(readDefault))
      assert.equal(readDefault.returned_turns, 2, 'session_read default tail must be 2')

      const grepBySlug = await mcpCall(env, chiefToken, 'session_grep', { project: 'alpha-app', pattern: 'NEEDLE_3' })
      assert.equal(grepBySlug.ok, true, JSON.stringify(grepBySlug))
      assert.ok(grepBySlug.matches.some((m: any) => m.session_id === 'ses_r4_norm' && m.turn === 3))

      // 3) NR-12: bogus free-form `task` returns actionable E_NOT_FOUND hint
      const badTask = await mcpCall(env, botToken1, 'agent_send', { session: 'ses_r4_norm', message: 'hi', task: 'invented-slug', request_id: 'r4_bad_task' })
      assert.equal(badTask.ok, false)
      assert.equal(badTask.code, 'E_NOT_FOUND')
      assert.match(String(badTask.message), /tk_/)

      // 4) NR-1 × RC-4: project_dispatch(candidate=...) accepts task + doc_patch + todo via slug, closes atomically; agent_send hints Managed Project
      const src = await env.http('POST', '/api/v1/sources', {
        body: {
          kind: 'wechat',
          name: 'R4 Chat',
          cloudAnalysis: false,
          monitoring: { mode: 'selected', targets: [{ id: 'grp_r4', kind: 'group', label: 'R4', enabled: true, note: '' }] },
        },
      })
      assert.equal(src.status, 201, JSON.stringify(src.body))
      const sid = src.body.source.id as string
      await env.db.query(
        `INSERT INTO candidates(id, source_id, kind, title, confidence, evidence, payload, status, created_at) VALUES
         ('cnd_r4_task', $1, 'task', 'Fix Alpha crash', 0.9, '[{"sourceId":"s","externalId":"e1","quote":"crash in auth"}]'::jsonb, '{"goal":"fix"}'::jsonb, 'pending', $2),
         ('cnd_r4_patch', $1, 'doc_patch', 'Update Alpha log', 0.9, '[{"sourceId":"s","externalId":"e2","quote":"released v2"}]'::jsonb, '{"target":{"path":"projects/alpha-app"}}'::jsonb, 'pending', $2)`,
        [sid, now],
      )
      const pdCand = await mcpCall(env, chiefToken, 'project_dispatch', {
        project: 'alpha-app',
        goal: 'Handle crash & update log',
        candidates: ['cnd_r4_task', 'cnd_r4_patch'],
        request_id: 'r4_pd_cands',
      })
      assert.equal(pdCand.ok, true, JSON.stringify(pdCand))
      assert.deepEqual(pdCand.resolved_candidates.sort(), ['cnd_r4_patch', 'cnd_r4_task'])
      const cStatuses = (await env.db.query<{ id: string; status: string }>(`SELECT id, status FROM candidates WHERE id IN ('cnd_r4_task','cnd_r4_patch') ORDER BY id`)).rows
      assert.deepEqual(cStatuses.map((r) => r.status), ['approved', 'approved'])
      // Re-dispatching already-approved candidate fails E_CANDIDATE_DECIDED
      const pdDup = await mcpCall(env, chiefToken, 'project_dispatch', {
        project: 'alpha-app',
        goal: 'Dup',
        candidate: 'cnd_r4_task',
        request_id: 'r4_pd_dup',
      })
      assert.equal(pdDup.ok, false)
      assert.equal(pdDup.code, 'E_CANDIDATE_DECIDED')

      // 4b) Managed Project routing gate: Chief direct agent_send / session_open / project_todo_add / candidate_to_todo blocked without exemption;
      // explicit user-named bypass_project_bot_reason succeeds with durable audit_log + message_ledger exemption; same-task double-dispatch blocked.
      const sendsBeforeBlock = dev1Hooks.sends.length
      const blockedExisting = await mcpCall(env, chiefToken, 'agent_send', { session: 'ses_r4_norm', message: 'bypass attempt', request_id: 'r4_direct_blocked_1' })
      assert.equal(blockedExisting.ok, false)
      assert.equal(blockedExisting.code, 'E_FORBIDDEN')
      assert.match(String(blockedExisting.message), /project_dispatch/)
      assert.match(String(blockedExisting.message), /bypass_project_bot_reason/)

      const blockedNewCwd = await mcpCall(env, chiefToken, 'agent_send', { agent: 'claude', device: p1.deviceId, session: 'new', cwd: '/work/r4-alpha/sub', message: 'new bypass attempt', request_id: 'r4_direct_blocked_2' })
      assert.equal(blockedNewCwd.ok, false)
      assert.equal(blockedNewCwd.code, 'E_FORBIDDEN')

      const blockedOpen = await mcpCall(env, chiefToken, 'agent_send', { open_only: true, agent: 'claude', device: p1.deviceId, cwd: '/work/r4-alpha/sub', request_id: 'r4_open_blocked' })
      assert.equal(blockedOpen.ok, false)
      assert.equal(blockedOpen.code, 'E_FORBIDDEN')
      assert.equal(dev1Hooks.sends.length, sendsBeforeBlock, 'blocked bypasses must deliver 0 messages')

      // Chief must forward Managed Project todo creation to Project Bot instead of calling candidate_resolve(outcome='todo', todo={...}) directly
      await env.db.query(
        `INSERT INTO candidates(id, source_id, kind, title, confidence, evidence, payload, status, created_at) VALUES
         ('cnd_r4_todo_gate', $1, 'task', 'Add Alpha retry', 0.9, '[{"sourceId":"s","externalId":"e3","quote":"add retry"}]'::jsonb, '{"goal":"add retry","project":"alpha-app"}'::jsonb, 'pending', $2)`,
        [sid, now],
      )
      const blockedCandToTodo = await mcpCall(env, chiefToken, 'candidate_resolve', {
        candidate: 'cnd_r4_todo_gate',
        outcome: 'todo',
        summary: 'Try adding todo directly',
        todo: { project: 'alpha-app', text: 'Add Alpha retry', apply: true },
      })
      assert.equal(blockedCandToTodo.ok, false)
      assert.equal(blockedCandToTodo.code, 'E_FORBIDDEN')
      assert.match(String(blockedCandToTodo.message), /project_dispatch/)

      // Forwarding without done_when delivers clean forwarding note to Project Bot
      const fwdSendCountBefore = dev1Hooks.sends.length
      const pdFwd = await mcpCall(env, chiefToken, 'project_dispatch', {
        project: 'alpha-app',
        goal: '用户反馈登录偶尔超时，请排查并决定是否建待办',
        candidate: 'cnd_r4_todo_gate',
        request_id: 'r4_pd_fwd_nodone',
      })
      assert.equal(pdFwd.ok, true, JSON.stringify(pdFwd))
      const fwdMsg = dev1Hooks.sends[fwdSendCountBefore]?.text ?? ''
      assert.match(fwdMsg, /\[Anywhere 转发任务/)
      assert.match(fwdMsg, /未预设验收条件/)

      // Explicit user-named executor exemption succeeds and writes audit_log + message_ledger exemption record
      const directChief = await mcpCall(env, chiefToken, 'agent_send', {
        session: 'ses_r4_norm',
        message: 'direct ping',
        bypass_project_bot_reason: 'User explicitly asked to send directly to Claude session ses_r4_norm',
        request_id: 'r4_direct_exempt',
      })
      assert.equal(directChief.ok, true, JSON.stringify(directChief))
      assert.equal(directChief.exemption?.recorded, true)
      assert.equal(directChief.exemption?.audit_action, 'chief.managed_project_bypass')
      assert.equal(directChief.exemption?.project_id, prj1.id)
      assert.match(String(directChief.hint ?? ''), /double-dispatch/)
      const bypassAudit = (await env.db.query<{ action: string; target_id: string; details: any }>(
        `SELECT action, target_id, details FROM audit_log WHERE action='chief.managed_project_bypass' AND target_id=$1 AND details->>'requestId'='r4_direct_exempt'`,
        [prj1.id],
      )).rows[0]
      assert.ok(bypassAudit, 'direct CLI bypass must write durable audit_log exemption record')
      assert.equal(bypassAudit.details?.tool, 'agent_send')
      assert.equal(bypassAudit.details?.sessionId, 'ses_r4_norm')
      const bypassLedger = (await env.db.query<{ details: any }>(
        `SELECT details FROM message_ledger WHERE id=$1`,
        [directChief.ledger_id],
      )).rows[0]
      assert.equal(bypassLedger?.details?.managed_project_bypass?.project_id, prj1.id)
      assert.match(String(bypassLedger?.details?.managed_project_bypass?.reason), /ses_r4_norm/)

      // Explicit exemption on agent_send(open_only=true) also works and records audit_log exemption
      const exemptOpen = await mcpCall(env, chiefToken, 'agent_send', {
        open_only: true,
        agent: 'claude',
        device: p1.deviceId,
        cwd: '/work/r4-alpha/sub',
        bypass_project_bot_reason: 'User explicitly asked to open a fresh Claude session in alpha-app',
        request_id: 'r4_open_exempt',
      })
      assert.equal(exemptOpen.ok, true, JSON.stringify(exemptOpen))
      assert.equal(exemptOpen.exemption?.recorded, true)

      // Same-task double-dispatch protection: project_dispatch(task) blocks concurrent direct agent_send(task)
      const ddTaskObj = await env.core.chief.tasks.create('chief', { title: 'No double dispatch', goal: 'Single route only', origin: 'chief' })
      const pdTask = await mcpCall(env, chiefToken, 'project_dispatch', {
        project: 'alpha-app',
        goal: 'Handle single-route task',
        task: ddTaskObj.id,
        request_id: 'r4_dd_pd',
      })
      assert.equal(pdTask.ok, true, JSON.stringify(pdTask))
      const ddSend = await mcpCall(env, chiefToken, 'agent_send', {
        session: 'ses_r4_norm',
        task: ddTaskObj.id,
        message: 'duplicate direct dispatch',
        bypass_project_bot_reason: 'User mentioned claude earlier',
        request_id: 'r4_dd_direct',
      })
      assert.equal(ddSend.ok, false)
      assert.equal(ddSend.code, 'E_CONFLICT')
      assert.match(String(ddSend.message), /double-dispatch/)

      // 5) NR-2: Project Bot proposal_create stamps botAgentId -> user approval dispatches with origin='bot' + reply_to='bot' receipt -> quiet bot wake + Gate 2 acceptance, 0 Chief wakes
      const botPropRes = await mcpCall(env, botToken1, 'proposal_create', {
        title: 'Run Alpha migration',
        goal: 'Apply DB migration',
        message: 'Execute db:migrate',
        done_when: ['Migration succeeded'],
        risk: 'high',
        target: { mode: 'new', agent: 'claude', cwd: '/work/r4-alpha' },
      })
      assert.equal(botPropRes.ok, true, JSON.stringify(botPropRes))
      assert.equal(botPropRes.proposal.target.botAgentId, prj1.botAgentId)

      const decRes = await env.http('POST', `/api/v1/proposals/${botPropRes.proposal.id}/decide`, { body: { action: 'approve', acceptance: 'user' } })
      assert.equal(decRes.status, 200, JSON.stringify(decRes.body))
      const propTaskId = decRes.body.proposal.taskId as string
      const propTaskRow = (await env.db.query<{ origin: string }>(`SELECT origin FROM tasks WHERE id=$1`, [propTaskId])).rows[0]
      assert.equal(propTaskRow?.origin, 'bot')
      const propSend = dev1Hooks.sends.find((s: any) => s.text?.includes('Execute db:migrate'))
      assert.ok(propSend?.inputId, 'NR-2 proposal dispatch must deliver with deterministic inputId')

      const chiefWakesBefore = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM chief_wakes WHERE target_agent_id IS NULL`)).rows[0]?.n ?? 0)
      await appendTurn(dev1, propSend.sessionId, 'Execute db:migrate', 'Migration finished cleanly', { inputId: propSend.inputId })
      await env.core.chief.idle()
      const chiefWakesAfter = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM chief_wakes WHERE target_agent_id IS NULL`)).rows[0]?.n ?? 0)
      assert.equal(chiefWakesAfter, chiefWakesBefore, 'NR-2 approved bot proposal completion must NOT wake Chief')
      const botPropWake = await env.http('GET', `/api/v1/chief/wakes/next?targetAgentId=${prj1.botAgentId}`, { token: botToken1 })
      assert.equal(botPropWake.status, 200)
      assert.ok(botPropWake.body.wake, 'Project Bot must receive quiet turn_done receipt for approved proposal')
      assert.equal(botPropWake.body.wake.kind, 'turn_done')
      assert.equal(botPropWake.body.wake.targetAgentId, prj1.botAgentId)
      const propTaskAfter = (await env.db.query<{ state: string }>(`SELECT state FROM tasks WHERE id=$1`, [propTaskId])).rows[0]
      assert.equal(propTaskAfter?.state, 'review', 'NR-2 proposal task must transition to review so Gate 2 sweepAcceptances runs')

      // 6) NR-6 & NR-9: scanStuck folds child session to bot_agent_id (0 user notifications on ack); hung bot_session_id stays on Chief; project_escalation creates user notification on Chief ack
      const staleTs = now - 60 * 60_000
      await env.db.query(`UPDATE sessions SET state='running', last_at=$2 WHERE id IN ('ses_r4_norm', $1)`, [prj1.botSessionId, staleTs])
      const stuckCount = await env.core.chief.scanStuck()
      assert.ok(stuckCount >= 2, `expected >=2 stuck sessions, got ${stuckCount}`)
      await env.core.chief.idle()

      const botStuckRows = (await env.db.query<{ id: number; target_agent_id: string | null }>(
        `SELECT id, target_agent_id FROM chief_wakes WHERE kind='agent_stuck' AND payload->>'sessionId'='ses_r4_norm'`,
      )).rows
      assert.equal(botStuckRows.length, 1)
      assert.equal(botStuckRows[0]?.target_agent_id, prj1.botAgentId, 'Managed child agent_stuck must fold to bot_agent_id')

      const hungBotRows = (await env.db.query<{ id: number; target_agent_id: string | null }>(
        `SELECT id, target_agent_id FROM chief_wakes WHERE kind='agent_stuck' AND payload->>'sessionId'=$1`,
        [prj1.botSessionId],
      )).rows
      assert.equal(hungBotRows.length, 1)
      assert.equal(hungBotRows[0]?.target_agent_id, null, 'Hung Project Bot session itself must wake Chief (NULL)')

      // Acking a folded Project Bot wake must NOT create a global user notification
      const notifsBeforeBotAck = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM user_notifications`)).rows[0]?.n ?? 0)
      await env.http('POST', `/api/v1/chief/wakes/${botStuckRows[0]!.id}/ack`, { token: botToken1, body: { ok: true } })
      const notifsAfterBotAck = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM user_notifications`)).rows[0]?.n ?? 0)
      assert.equal(notifsAfterBotAck, notifsBeforeBotAck, 'Folded Project Bot wake ack must never push global user_notifications')

      // NR-9: project_escalation acked by Chief DOES push a user notification
      const escRes = await mcpCall(env, botToken1, 'project_escalate', { kind: 'blocker', subject: 'Need prod creds', summary: 'Blocked on creds', request_id: 'r4_esc_notif' })
      assert.equal(escRes.ok, true, JSON.stringify(escRes))
      await env.http('POST', `/api/v1/chief/wakes/${escRes.wake_id}/ack`, { token: chiefToken, body: { ok: true } })
      const escNotifs = (await env.db.query<{ title: string; body: string }>(
        `SELECT title, body FROM user_notifications WHERE title LIKE '%Alpha App%'`,
      )).rows
      assert.ok(escNotifs.length >= 1, 'NR-9 project_escalation ack must create a user notification')

      dev1.close()
    } finally {
      await env.close()
    }
  })

  test('Project Bot device_tools & device_call allow full read/write on bound & host devices, block 3rd devices, backfill policies, and commit pre-open metadata', async () => {
    const env = await makeEnv()
    try {
      const pHost = await env.pairDevice('fs-host-dev')
      const devHost = new TestDevice(env, pHost.token, 'fs-host-dev')
      devHost.agents = [superDecl('chief', 'Anywhere')]
      devHost.tools = [
        { name: 'fs.read', tier: 'read', scope: 'workspace', schema: {} },
        { name: 'fs.list', tier: 'read', scope: 'workspace', schema: {} },
        { name: 'fs.write', tier: 'act', scope: 'workspace', schema: {} },
      ]
      wireDeviceHandlers(devHost, { nextBotId: () => 'bot_fs_1' })

      const pProj = await env.pairDevice('fs-proj-ssh-dev')
      const devProj = new TestDevice(env, pProj.token, 'fs-proj-ssh-dev')
      devProj.agents = [cliDecl('claude')]
      devProj.tools = [
        { name: 'fs.read', tier: 'read', scope: 'workspace', schema: {} },
        { name: 'fs.list', tier: 'read', scope: 'workspace', schema: {} },
        { name: 'fs.write', tier: 'act', scope: 'workspace', schema: {} },
      ]
      wireDeviceHandlers(devProj)

      const pOther = await env.pairDevice('fs-other-dev')
      const devOther = new TestDevice(env, pOther.token, 'fs-other-dev')
      devOther.agents = [cliDecl('codex')]
      devOther.tools = [{ name: 'fs.list', tier: 'read', scope: 'workspace', schema: {} }]
      wireDeviceHandlers(devOther)

      let botCreateParams: any = null
      let preOpenSnapshot: { botAgentId: string | null; docPath: string | null; policyCount: number } | null = null
      const origCreate = devHost.handlers.get('node.bot.create')!
      devHost.handlers.set('node.bot.create', (p: any) => {
        botCreateParams = p
        return origCreate(p)
      })
      const origOpen = devHost.handlers.get('node.session.open')!
      devHost.handlers.set('node.session.open', async (p: any) => {
        if (p.agentId === 'bot_fs_1') {
          const row = (await env.db.query<{ bot_agent_id: string | null; doc_path: string | null }>(
            `SELECT bot_agent_id, doc_path FROM projects WHERE slug = 'fs-demo'`,
          )).rows[0]
          const pols = (await env.db.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM agent_tool_policies WHERE agent_id = 'bot_fs_1' AND allowed = true`,
          )).rows[0]
          preOpenSnapshot = {
            botAgentId: row?.bot_agent_id ?? null,
            docPath: row?.doc_path ?? null,
            policyCount: pols?.n ?? 0,
          }
        }
        return origOpen(p)
      })

      const projToolCalls: any[] = []
      devProj.handlers.set('node.tool.call', (p: any) => {
        projToolCalls.push(p)
        if (p.tool === 'fs.list') return { result: { path: p.args.path, entries: [{ name: 'README.md', kind: 'file' }], truncated: false } }
        if (p.tool === 'fs.read') return { result: { path: p.args.path, text: '# FS Demo\n', bytes: 10, truncated: false } }
        if (p.tool === 'fs.write') return { result: { path: p.args.path, bytes: String(p.args.content ?? '').length } }
        return { result: null }
      })
      const hostToolCalls: any[] = []
      devHost.handlers.set('node.tool.call', (p: any) => {
        hostToolCalls.push(p)
        return { result: { path: p.args.path, text: 'from host\n', bytes: 10, truncated: false } }
      })

      await devHost.connect()
      await devProj.connect()
      await devOther.connect()

      // 1) Creating project with enableBot passes projectMeta to node.bot.create and commits DB + policies BEFORE node.session.open
      const c1 = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: pProj.deviceId,
          rootPath: '/work/fs-demo',
          name: 'FS Demo',
          slug: 'fs-demo',
          description: '验证项目管家初始化配置同步',
          enableBot: true,
          docMode: 'create_template',
          defaultAgentId: 'claude',
        },
      })
      assert.equal(c1.status, 201, JSON.stringify(c1.body))
      const prj = c1.body.project
      assert.ok(botCreateParams?.projectMeta, 'node.bot.create must receive projectMeta')
      assert.equal(botCreateParams.projectMeta.projectId, prj.id)
      assert.equal(botCreateParams.projectMeta.rootPath, '/work/fs-demo')
      assert.equal(botCreateParams.projectMeta.docPath, 'projects/fs-demo/index')
      assert.equal(botCreateParams.projectMeta.description, '验证项目管家初始化配置同步')
      assert.equal(botCreateParams.projectMeta.defaultAgentId, 'claude')
      assert.ok(typeof botCreateParams.projectMeta.defaultAgentName === 'string' && botCreateParams.projectMeta.defaultAgentName.length > 0)
      assert.deepEqual(preOpenSnapshot, {
        botAgentId: 'bot_fs_1',
        docPath: 'projects/fs-demo/index',
        policyCount: PROJECT_BOT_TOOLS.length,
      })

      const chiefToken = await pairChiefToken(env)
      const listBots = await env.http('GET', '/api/v1/chief/project-bots', { token: chiefToken })
      assert.equal(listBots.status, 200)
      const listedProj = (listBots.body.projectBots as any[]).find((b) => b.projectId === prj.id)
      assert.equal(listedProj?.description, '验证项目管家初始化配置同步')
      const prov = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: prj.botAgentId, projectId: prj.id },
      })
      assert.equal(prov.status, 200)
      const botToken = prov.body.token as string

      // 2) device_list omits device -> returns bound project device (and host device) with declared tools
      const dt = await mcpCall(env, botToken, 'device_list', {})
      assert.equal(dt.ok, true, JSON.stringify(dt))
      const projDevEntry = (dt.devices as any[]).find((d) => d.id === pProj.deviceId)
      assert.ok(projDevEntry, JSON.stringify(dt))
      assert.deepEqual(projDevEntry.tools.map((t: any) => t.name).sort(), ['fs.list', 'fs.read', 'fs.write'])

      // 3) device_call omits device -> full read & write anywhere on bound project device (including outside root_path)
      const listRes = await mcpCall(env, botToken, 'device_call', { tool: 'fs.list', args: { path: '/etc' } })
      assert.equal(listRes.ok, true, JSON.stringify(listRes))
      assert.equal(listRes.device.id, pProj.deviceId)
      const readRes = await mcpCall(env, botToken, 'device_call', { tool: 'fs.read', args: { path: '/work/other/notes.txt' } })
      assert.equal(readRes.ok, true, JSON.stringify(readRes))
      assert.equal(readRes.result.text, '# FS Demo\n')
      const writeRes = await mcpCall(env, botToken, 'device_call', { tool: 'fs.write', args: { path: '/tmp/out.txt', content: 'hello' } })
      assert.equal(writeRes.ok, true, JSON.stringify(writeRes))
      assert.equal(writeRes.result.bytes, 5)
      assert.equal(projToolCalls.length, 3)

      // 4) Project Bot can also call device_list / device_call on its host device (botDeviceId)
      const hostRead = await mcpCall(env, botToken, 'device_call', { device: pHost.deviceId, tool: 'fs.read', args: { path: '/var/log/app.log' } })
      assert.equal(hostRead.ok, true, JSON.stringify(hostRead))
      assert.equal(hostRead.device.id, pHost.deviceId)
      assert.equal(hostToolCalls.length, 1)

      // 5) Unrelated 3rd device is still blocked with E_FORBIDDEN
      const thirdTools = await mcpCall(env, botToken, 'device_list', { device: pOther.deviceId })
      assert.equal(thirdTools.ok, false)
      assert.equal(thirdTools.code, 'E_FORBIDDEN')
      const thirdCall = await mcpCall(env, botToken, 'device_call', { device: pOther.deviceId, tool: 'fs.list', args: { path: '/tmp' } })
      assert.equal(thirdCall.ok, false)
      assert.equal(thirdCall.code, 'E_FORBIDDEN')

      // Chief device_list without device lists all authorized devices
      const chiefList = await mcpCall(env, chiefToken, 'device_list', {})
      assert.equal(chiefList.ok, true)
      assert.ok((chiefList.devices as any[]).length >= 2)

      // 6) Device tier enforcement (same as Chief): read blocks fs.write, none hides device & blocks device_call
      await env.db.query(
        `INSERT INTO device_agent_tier(device_id, tier, updated_at) VALUES ($1, 'read', $2)
         ON CONFLICT (device_id) DO UPDATE SET tier='read', updated_at=$2`,
        [pProj.deviceId, Date.now()],
      )
      assert.equal((await mcpCall(env, botToken, 'device_call', { tool: 'fs.read', args: { path: '/work/fs-demo/README.md' } })).ok, true)
      const writeBlocked = await mcpCall(env, botToken, 'device_call', { tool: 'fs.write', args: { path: '/work/fs-demo/a.txt', content: 'x' } })
      assert.equal(writeBlocked.ok, false)
      assert.equal(writeBlocked.code, 'E_FORBIDDEN')
      await env.db.query(`UPDATE device_agent_tier SET tier='none' WHERE device_id=$1`, [pProj.deviceId])
      const noneList = await mcpCall(env, botToken, 'device_list', {})
      assert.equal(noneList.ok, true)
      assert.equal((noneList.devices as any[]).some((d) => d.id === pProj.deviceId), false, 'tier=none device hidden from device_list')
      assert.equal((await mcpCall(env, botToken, 'device_call', { tool: 'fs.read', args: { path: '/work/fs-demo/README.md' } })).code, 'E_FORBIDDEN')
      await env.db.query(`UPDATE device_agent_tier SET tier='act' WHERE device_id=$1`, [pProj.deviceId])

      // 7) backfillProjectBotToolPolicies removes retired rows and inserts missing device_list/device_call without overwriting allowed=false
      await env.db.query(`INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ($1, 'project_fs_list', true, $2), ($1, 'device_tools', true, $2)`, [prj.botAgentId, Date.now()])
      await env.db.query(`DELETE FROM agent_tool_policies WHERE agent_id = $1 AND tool = 'device_list'`, [prj.botAgentId])
      await env.db.query(`UPDATE agent_tool_policies SET allowed = false WHERE agent_id = $1 AND tool = 'device_call'`, [prj.botAgentId])
      const backfilled = await env.core.projects.backfillProjectBotToolPolicies()
      assert.equal(backfilled, 1)
      const polCheck = (await env.db.query<{ tool: string; allowed: boolean }>(
        `SELECT tool, allowed FROM agent_tool_policies WHERE agent_id = $1 AND tool IN ('device_list', 'device_tools', 'device_call', 'project_fs_list') ORDER BY tool`,
        [prj.botAgentId],
      )).rows
      assert.deepEqual(polCheck, [
        { tool: 'device_call', allowed: false },
        { tool: 'device_list', allowed: true },
      ])

      // 8) Offline bound device maps cleanly to E_DEVICE_OFFLINE
      devProj.close()
      await waitFor(() => !env.core.hub.isOnline(pProj.deviceId))
      await env.db.query(`UPDATE agent_tool_policies SET allowed = true WHERE agent_id = $1 AND tool = 'device_call'`, [prj.botAgentId])
      const offlineRes = await mcpCall(env, botToken, 'device_call', { tool: 'fs.list', args: { path: '/work/fs-demo' } })
      assert.equal(offlineRes.ok, false)
      assert.equal(offlineRes.code, 'E_DEVICE_OFFLINE')

      devHost.close()
      devOther.close()
    } finally {
      await env.close()
    }
  })

  test('regression: re-entrant POST /api/v1/chief/project-bot inside node.session.open never deadlocks project creation, bot enable, or rollback', async () => {
    const env = await makeEnv()
    try {
      const pHost = await env.pairDevice('local-host')
      const devHost = new TestDevice(env, pHost.token, 'local-host')
      devHost.agents = [superDecl('dsh', 'Anywhere'), cliDecl('codex', 'Codex')]
      let seq = 0
      wireDeviceHandlers(devHost, { nextBotId: () => `bot_reentrant_${++seq}` })

      const chiefToken = await pairChiefToken(env)
      const origOpen = devHost.handlers.get('node.session.open')!
      let failOpenAfterProvision = false
      const provisionedDuringOpen: Array<{ agentId: string; projectId: string; status: number; token?: string }> = []

      // Mirror real `agents/runtime/host.mjs` `open` -> `pinBotTools`: fetch `/api/v1/chief/project-bots` and
      // immediately call `POST /api/v1/chief/project-bot` BEFORE returning from `node.session.open`.
      devHost.handlers.set('node.session.open', async (p: any) => {
        if (typeof p.agentId === 'string' && p.agentId.startsWith('bot_reentrant_')) {
          const listRes = await env.http('GET', '/api/v1/chief/project-bots', { token: chiefToken })
          assert.equal(listRes.status, 200, JSON.stringify(listRes.body))
          const entry = (listRes.body.projectBots as any[]).find((b) => b.botAgentId === p.agentId)
          assert.ok(entry?.projectId, `expected ${p.agentId} in /api/v1/chief/project-bots before open`)

          const provRes = await Promise.race([
            env.http('POST', '/api/v1/chief/project-bot', {
              token: chiefToken,
              body: { agentId: p.agentId, projectId: entry.projectId },
            }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('DEADLOCK: POST /api/v1/chief/project-bot stalled inside node.session.open')), 3_000),
            ),
          ])
          provisionedDuringOpen.push({
            agentId: p.agentId,
            projectId: entry.projectId,
            status: provRes.status,
            ...(typeof provRes.body?.token === 'string' ? { token: provRes.body.token } : {}),
          })
          if (failOpenAfterProvision) {
            throw new ProtocolError('E_AGENT_UNAVAILABLE', 'simulated open failure after re-entrant provision')
          }
        }
        return origOpen(p)
      })

      await devHost.connect()

      // 1) POST /api/v1/projects with enableBot: true completes immediately without deadlocking
      const t0 = Date.now()
      const c1 = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: pHost.deviceId,
          rootPath: '/work/reentrant-create',
          name: 'Reentrant Create',
          enableBot: true,
          docMode: 'create_template',
        },
      })
      const createElapsedMs = Date.now() - t0
      assert.equal(c1.status, 201, JSON.stringify(c1.body))
      assert.ok(createElapsedMs < 3_000, `expected fast project creation, took ${createElapsedMs}ms`)
      assert.equal(provisionedDuringOpen.length, 1)
      assert.equal(provisionedDuringOpen[0]!.status, 200)
      assert.ok(provisionedDuringOpen[0]!.token, 'token must be issued inside node.session.open')
      // Token issued during open is valid and immediately usable on scoped MCP
      const boardRes = await env.http('GET', `/api/v1/projects/${c1.body.project.id}/board`, {
        token: provisionedDuringOpen[0]!.token,
      })
      assert.equal(boardRes.status, 200)

      // 2) POST /api/v1/projects/:id/bot (enabling a bot on an existing project) also never deadlocks
      const c2 = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: pHost.deviceId,
          rootPath: '/work/reentrant-enable',
          name: 'Reentrant Enable',
          enableBot: false,
        },
      })
      assert.equal(c2.status, 201, JSON.stringify(c2.body))
      const t1 = Date.now()
      const en = await env.http('POST', `/api/v1/projects/${c2.body.project.id}/bot`, {
        body: { enabled: true, docMode: 'none' },
      })
      const enableElapsedMs = Date.now() - t1
      assert.equal(en.status, 200, JSON.stringify(en.body))
      assert.ok(enableElapsedMs < 3_000, `expected fast configureBot, took ${enableElapsedMs}ms`)
      assert.equal(provisionedDuringOpen.length, 2)
      assert.equal(provisionedDuringOpen[1]!.status, 200)
      assert.ok(provisionedDuringOpen[1]!.token)

      // 3) If node.session.open fails AFTER re-entrant provision succeeded, rollback revokes the token and cleans policies
      failOpenAfterProvision = true
      const c3 = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: pHost.deviceId,
          rootPath: '/work/reentrant-rollback',
          name: 'Reentrant Rollback',
          enableBot: true,
          docMode: 'none',
        },
      })
      failOpenAfterProvision = false
      assert.equal(c3.status, 503, JSON.stringify(c3.body))
      assert.equal(provisionedDuringOpen.length, 3)
      const rolledBack = provisionedDuringOpen[2]!
      assert.equal(rolledBack.status, 200)
      assert.ok(rolledBack.token)
      const activeTokens = (await env.db.query<{ id: string }>(
        `SELECT id FROM device_tokens WHERE project_id = $1 AND revoked_at IS NULL`,
        [rolledBack.projectId],
      )).rows
      assert.equal(activeTokens.length, 0, 'rollback must revoke token issued during failed open')
      const leakedPolicies = (await env.db.query<{ tool: string }>(
        `SELECT tool FROM agent_tool_policies WHERE agent_id = $1`,
        [rolledBack.agentId],
      )).rows
      assert.equal(leakedPolicies.length, 0, 'rollback must remove agent_tool_policies')

      devHost.close()
    } finally {
      await env.close()
    }
  })
})
