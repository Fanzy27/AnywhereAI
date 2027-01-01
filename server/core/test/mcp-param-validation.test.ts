/**
 * Non-PG unit regressions for Hub MCP strict parameter validation, prompt/contract clarity,
 * `agent_send(todo_id + message)` Context Transfer Packet ordering, and narrowed
 * `premature_in_flight_review_blocked` classification (td_tKqwDeaZcsE4Friv).
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { CHIEF_TOOL_NAMES } from '@anywhereai/protocol'
import { ToolRouter } from '../src/chief/tools.ts'
import { McpServer } from '../src/chief/mcp.ts'
import { buildUnifiedRoleContract } from '../src/bots/contract.ts'
import { classifyProgressOnlyCardReply, isPrematureInFlightResult } from '../src/proposals/service.ts'

const ADMIN = { kind: 'admin' as const }

function makeStubRouter(overrides: {
  query?: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>
  deliver?: (sessionId: string, input: { text: string; [k: string]: unknown }) => Promise<any>
  openSession?: (opts: any) => Promise<any>
  sessionRequire?: (id: string) => Promise<any>
  remindersCreate?: (opts: any) => Promise<any>
} = {}) {
  const delivered: Array<{ sessionId: string; text: string; input: any }> = []
  const hub: any = {
    db: {
      query: overrides.query ?? (async () => ({ rows: [] })),
    },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    auth: {
      audit: async () => {},
    },
    store: {
      require: overrides.sessionRequire ?? (async (id: string) => ({
        id,
        device_id: 'dev_1',
        agent_id: 'claude',
        bot_id: null,
        project_id: null,
        title: 'Test',
        cwd: '/repo',
        state: 'idle',
        writes: true,
        permission_mode: 'full',
        mode_id: null,
        kind: 'normal',
        worker: false,
        privacy: 'normal',
        started_by: 'chief',
        task_id: null,
        human_lease_until: null,
        last_human_stopped_at: null,
      })),
    },
    outbox: {
      emit: async () => {},
    },
    isOnline: () => true,
    isHumanLeaseActive: () => false,
    assertNotHumanStopped: async () => {},
    openSession: overrides.openSession ?? (async (opts: any) => ({
      session: { id: 'ses_new_1', agentId: opts.agentId ?? 'claude' },
    })),
    deliver: overrides.deliver ?? (async (sessionId: string, input: any) => {
      delivered.push({ sessionId, text: input.text, input })
      return { landed: 'prompt', queued: false, inputId: input.inputId ?? 'inp_1', delivery: 'landed' }
    }),
    reminders: {
      list: async () => [],
      create: overrides.remindersCreate ?? (async (opts: any) => ({
        id: 'rem_1',
        title: opts.title,
        body: opts.body,
        dueAt: opts.dueAt,
        status: 'pending',
      })),
      get: async () => undefined,
      cancel: async () => undefined,
    },
  }
  const cfg: any = {
    AA_CHIEF_CALLS_PER_MIN: 200,
    AA_CHIEF_DEFAULT_TIER: 'act',
    AA_CHIEF_MAX_INFLIGHT: 20,
    AA_CHIEF_ASK_PER_HOUR: 100,
    AA_MONITOR_AGENT_ID: 'ag_monitor',
    AA_REPORTER_AGENT_ID: 'ag_reporter',
  }
  const ledger: any = {
    intent: async () => 1,
    outcome: async () => 2,
    byRequest: async () => undefined,
  }
  const tasks: any = {
    get: async () => undefined,
    create: async (_actor: string, input: any) => ({
      id: 'tk_test_1',
      title: input.title,
      goal: input.goal,
      doneWhen: input.doneWhen ?? [],
      state: 'queued',
      sessionIds: [],
    }),
    bindSession: async () => {},
    cancel: async () => {},
  }
  const router = new ToolRouter({
    hub,
    cfg,
    digest: {} as any,
    ledger,
    tasks,
    events: {} as any,
    browser: {} as any,
    now: () => Date.parse('2026-12-31T12:00:00+08:00'),
  })
  return { router, hub, delivered }
}

describe('Hub MCP strict unknown-parameter rejection & schema hygiene', () => {
  test('every Hub MCP tool emits additionalProperties:false and Chief schema stays under 40 KB', async () => {
    const { router } = makeStubRouter()
    const allTools = router.list()
    assert.ok(allTools.length >= 35, `expected >= 35 tools, got ${allTools.length}`)
    for (const tool of allTools) {
      assert.equal(
        tool.inputSchema['additionalProperties'],
        false,
        `tool "${tool.name}" must enforce additionalProperties:false to prevent silent arg drops`,
      )
    }

    const chiefTools = allTools
      .filter((t) => (CHIEF_TOOL_NAMES as readonly string[]).includes(t.name))
      .map((t) => ({ name: t.name, description: `${t.description} [permission: ${t.tier}]`, inputSchema: t.inputSchema }))
    const bytes = Buffer.byteLength(JSON.stringify(chiefTools), 'utf8')
    assert.ok(bytes < 40_000, `Chief MCP tools/list schema must stay under 40 KB, got ${bytes}`)

    const agentSend = allTools.find((t) => t.name === 'agent_send')!
    assert.match(agentSend.description, /`message`/i)
    const sendProps = agentSend.inputSchema['properties'] as Record<string, { description?: string }>
    assert.match(sendProps['attachments']?.description ?? '', /attachment_id/)
    assert.match(sendProps['attachments']?.description ?? '', /media_type/)
    assert.match(sendProps['attachments']?.description ?? '', /name/)

    const reviewReq = allTools.find((t) => t.name === 'review_request')!
    assert.match(reviewReq.description, /`result`/i)

    const mcp = new McpServer(router)
    const initResp = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, ADMIN)
    const instructions = String((initResp.body as any)?.result?.instructions ?? '')
    assert.match(instructions, /agent_send uses `message`/)
    assert.match(instructions, /attachment_id, media_type\?, name\?/)
    assert.match(instructions, /review_request uses `result`/)
  })

  test('P0: agent_send rejects prompt/text/body/summary even when todo_id is set (never silently drops)', async () => {
    const { router, delivered } = makeStubRouter()

    for (const badKey of ['prompt', 'text', 'body', 'summary', 'instruction', 'content'] as const) {
      const res = await router.call('agent_send', {
        todo_id: 'td_tKqwDeaZcsE4Friv',
        session: 'new',
        [badKey]: '5 大红线：严禁静默丢参',
      }, ADMIN)
      assert.equal(res.ok, false, `agent_send must reject unknown key "${badKey}"`)
      assert.equal(res.code, 'E_VALIDATION')
      assert.match(res.message, new RegExp(badKey))
      assert.match(res.message, /use "message"/)
      assert.ok(res.hint && res.hint.includes('message'), `hint should suggest message: ${String(res.hint)}`)
      const details = res.details as Record<string, any>
      assert.deepEqual(details.unrecognized_keys, [badKey])
      assert.equal(details.suggestions[badKey], 'message')
    }
    assert.equal(delivered.length, 0, 'rejected agent_send calls must never deliver anything')

    // Nested attachments item mistyped keys (`id`, `mime_type`) also return actionable E_VALIDATION hints
    const badAtt = await router.call('agent_send', {
      session: 'ses_1',
      message: '请查看截图',
      attachments: [{ id: 'att_123', mime_type: 'image/png' }],
    }, ADMIN)
    assert.equal(badAtt.ok, false)
    assert.equal(badAtt.code, 'E_VALIDATION')
    assert.match(badAtt.message, /attachments\.0\.id.*attachment_id/)
    assert.match(badAtt.message, /attachments\.0\.mime_type.*media_type/)

    // `mode: 'interrupt'` keeps its dedicated agent_stop error message
    const intErr = await router.call('agent_send', {
      session: 'ses_1',
      message: '打断',
      mode: 'interrupt',
    }, ADMIN)
    assert.equal(intErr.ok, false)
    assert.equal(intErr.code, 'E_VALIDATION')
    assert.match(intErr.message, /agent_stop/)

    // `mode: 'new'` is caught instead of silently dropped
    const modeNewErr = await router.call('agent_send', {
      todo_id: 'td_1',
      mode: 'new',
      message: '启动',
    }, ADMIN)
    assert.equal(modeNewErr.ok, false)
    assert.equal(modeNewErr.code, 'E_VALIDATION')
    assert.match(modeNewErr.message, /"mode".*open_mode/)

    // Blank whitespace-only message is rejected instead of falling back silently
    const blankMsg = await router.call('agent_send', {
      todo_id: 'td_1',
      message: '   \n\t  ',
    }, ADMIN)
    assert.equal(blankMsg.ok, false)
    assert.equal(blankMsg.code, 'E_VALIDATION')
  })

  test('P1: other Hub MCP tools reject mistyped/unknown parameters with canonical suggestions (no silent drops)', async () => {
    const { router } = makeStubRouter()

    const cases: Array<{ tool: string; args: Record<string, unknown>; badKey: string; expectSuggestion: string }> = [
      { tool: 'review_request', args: { title: '完成', body: '全部通过' }, badKey: 'body', expectSuggestion: 'result' },
      { tool: 'review_request', args: { title: '完成', result: '已交付', todo_id: 'td_1' }, badKey: 'todo_id', expectSuggestion: 'todo' },
      { tool: 'review_request', args: { card_id: 'acc_1', reply: '补充结论' }, badKey: 'card_id', expectSuggestion: 'card' },
      { tool: 'review_request', args: { title: '完成', result: '已交付', deliverables: ['/tmp/a.md'] }, badKey: 'deliverables', expectSuggestion: 'files' },
      { tool: 'todo_add', args: { text: '修复丢参', description: '详细要求' }, badKey: 'description', expectSuggestion: 'notes' },
      { tool: 'todo_add', args: { text: '修复丢参', summary: '详细要求' }, badKey: 'summary', expectSuggestion: 'notes' },
      { tool: 'todo_add', args: { text: '修复丢参', criteria: ['单测通过'] }, badKey: 'criteria', expectSuggestion: 'acceptance' },
      { tool: 'agent_ask', args: { session: 'ses_1', prompt: '现在做到哪了' }, badKey: 'prompt', expectSuggestion: 'question' },
      { tool: 'agent_ask', args: { session: 'ses_1', message: '现在做到哪了' }, badKey: 'message', expectSuggestion: 'question' },
      { tool: 'session_list', args: { search: 'plugin' }, badKey: 'search', expectSuggestion: 'query' },
      { tool: 'session_list', args: { status: 'idle' }, badKey: 'status', expectSuggestion: 'state' },
      { tool: 'session_list', args: { archived: true }, badKey: 'archived', expectSuggestion: 'include_archived' },
      { tool: 'project_dispatch', args: { project: 'demo', message: '去查一下', request_id: 'req_pd_1' }, badKey: 'message', expectSuggestion: 'goal' },
      { tool: 'project_status_update', args: { summary: '进展顺利' }, badKey: 'summary', expectSuggestion: 'status_summary' },
      { tool: 'inbox_request', args: { title: '需确认', action_needed: '选方案', allow_free_text: true }, badKey: 'allow_free_text', expectSuggestion: 'allow_custom_input' },
      { tool: 'ask_user', args: { question: '选哪项', allow_custom_input: true }, badKey: 'allow_custom_input', expectSuggestion: 'allow_free_text' },
      { tool: 'reminder', args: { action: 'create', title: '开会', fire_at: '2026-12-31T15:00:00+08:00' }, badKey: 'fire_at', expectSuggestion: 'at' },
      { tool: 'schedule', args: { action: 'create', name: '巡检', every_minutes: 30, prompt: '查状态' }, badKey: 'prompt', expectSuggestion: 'text' },
      { tool: 'session_grep', args: { query: 'agent_send' }, badKey: 'query', expectSuggestion: 'pattern' },
      { tool: 'session_read', args: { session: 'ses_1', offset: 100 }, badKey: 'offset', expectSuggestion: 'char_offset' },
      { tool: 'chief_board', args: { project_id: 'prj_1' }, badKey: 'project_id', expectSuggestion: 'project_id' },
      { tool: 'chief_board', args: { sessionId: 'ses_1' }, badKey: 'sessionId', expectSuggestion: 'sessionId' },
      { tool: 'proposal_create', args: { title: 't', why: 'reason' }, badKey: 'why', expectSuggestion: 'reason' },
      { tool: 'proposal_create', args: { title: 't', action: { prompt: 'p' } }, badKey: 'action', expectSuggestion: 'target / message / goal' },
      { tool: 'candidate_resolve', args: { id: 'cnd_1', outcome: 'done', summary: 'ok' }, badKey: 'id', expectSuggestion: 'candidate' },
      { tool: 'task_cancel', args: { id: 'tk_1' }, badKey: 'id', expectSuggestion: 'task' },
      { tool: 'watcher', args: { action: 'create', name: 'w', evaluator_kind: 'json_threshold', prompt: 'hi' }, badKey: 'prompt', expectSuggestion: 'wake_prompt' },
      { tool: 'source_query', args: { source: 'src_1', query: 'abc' }, badKey: 'query', expectSuggestion: 'q' },
      { tool: 'session_outline', args: { session: 'ses_1', offset: 5 }, badKey: 'offset', expectSuggestion: 'offset_turn' },
      { tool: 'device_call', args: { device: 'dev_1', method: 'fs.read' }, badKey: 'method', expectSuggestion: 'tool' },
      { tool: 'pack', args: { action: 'diff', pack_id: 'personal' }, badKey: 'pack_id', expectSuggestion: 'pack' },
    ]

    for (const tc of cases) {
      const res = await router.call(tc.tool, tc.args, ADMIN)
      assert.equal(res.ok, false, `${tc.tool} must reject unknown key "${tc.badKey}"`)
      assert.equal(res.code, 'E_VALIDATION', `${tc.tool} should return E_VALIDATION, got ${JSON.stringify(res)}`)
      assert.match(res.message, new RegExp(tc.badKey), `${tc.tool} error should name "${tc.badKey}": ${res.message}`)
      assert.match(res.message, new RegExp(tc.expectSuggestion), `${tc.tool} error should guide toward "${tc.expectSuggestion}": ${res.message}`)
    }

    // reminder(action="create") without at / in_minutes is rejected instead of firing immediately at now
    const missingTime = await router.call('reminder', { action: 'create', title: '漏填时间' }, ADMIN)
    assert.equal(missingTime.ok, false)
    assert.equal(missingTime.code, 'E_VALIDATION')
    assert.match(missingTime.message, /`at`.*`in_minutes`/)

    // Kernel HITL envelope field (`humanDecisionId`) is transparently stripped before `.strict()` validation
    const hitlOk = await router.call('reminder', {
      action: 'list',
      humanDecisionId: 'sac_verified_1',
    }, ADMIN)
    assert.equal(hitlOk.ok, true, JSON.stringify(hitlOk))

    // Nested union & nested object unknown keys MUST surface actionable parameter suggestions (never collapse to opaque "Invalid input")
    const nestedCases: Array<{
      tool: string
      args: Record<string, unknown>
      expectPathKey: string
      expectSuggestion: string
      expectAllowedField: string
    }> = [
      { tool: 'review_request', args: { title: 't', result: '已完成修复', docs: [{ doc_path: 'projects/a' }] }, expectPathKey: 'docs.0.doc_path', expectSuggestion: 'path', expectAllowedField: 'path' },
      { tool: 'review_request', args: { title: 't', result: '已完成修复', links: [{ href: 'https://example.com' }] }, expectPathKey: 'links.0.href', expectSuggestion: 'url', expectAllowedField: 'url' },
      { tool: 'review_request', args: { title: 't', result: '已完成修复', todo: [{ todo_id: 'td_1' }] }, expectPathKey: 'todo.0.todo_id', expectSuggestion: 'id', expectAllowedField: 'doc_path' },
      { tool: 'review_request', args: { title: 't', result: '已完成修复', files: [{ id: 'att_1', media_type: 'text/html' }] }, expectPathKey: 'files.0.id', expectSuggestion: 'attachment_id', expectAllowedField: 'mime_type' },
      { tool: 'inbox_request', args: { title: 't', action_needed: '选', options: [{ text: 'A' }] }, expectPathKey: 'options.0.text', expectSuggestion: 'label', expectAllowedField: 'label' },
      { tool: 'ask_user', args: { question: '选哪个', options: [{ label: 'A', hint: '说明' }] }, expectPathKey: 'options.0.hint', expectSuggestion: 'description', expectAllowedField: 'description' },
      { tool: 'proposal_create', args: { title: 't', budget: { max_tokens: 100 } }, expectPathKey: 'budget.max_tokens', expectSuggestion: 'tokens', expectAllowedField: 'tokens' },
      { tool: 'proposal_create', args: { title: 't', side_effects: [{ kind: 'delete', description: 'x' }] }, expectPathKey: 'side_effects.0.description', expectSuggestion: 'detail', expectAllowedField: 'detail' },
      { tool: 'report_deliver', args: { run_id: 'run_1', headline: 'h', handoff_markdown: 'm', docs_updated: [{ path: 'a', summary: 'x' }] }, expectPathKey: 'docs_updated.0.summary', expectSuggestion: 'change_summary', expectAllowedField: 'change_summary' },
      { tool: 'candidate_resolve', args: { candidate: 'cnd_1', outcome: 'todo', summary: 's', todo: { title: 'x', acceptance: ['a'] } }, expectPathKey: 'todo.title', expectSuggestion: 'text', expectAllowedField: 'done_when' },
      { tool: 'custom_source', args: { action: 'create', params: { unknown_param: 1 } }, expectPathKey: 'unknown_param', expectSuggestion: 'unknown_param', expectAllowedField: 'name' },
    ]
    for (const nc of nestedCases) {
      const res = await router.call(nc.tool, nc.args, ADMIN)
      assert.equal(res.ok, false, `${nc.tool} must reject nested key "${nc.expectPathKey}"`)
      assert.equal(res.code, 'E_VALIDATION', `${nc.tool} expected E_VALIDATION, got ${JSON.stringify(res)}`)
      assert.match(res.message, new RegExp(nc.expectPathKey.replace(/\./g, '\\.')), `${nc.tool} message should include ${nc.expectPathKey}: ${res.message}`)
      assert.match(res.message, new RegExp(nc.expectSuggestion), `${nc.tool} message should suggest ${nc.expectSuggestion}: ${res.message}`)
      assert.ok(res.hint && res.hint.includes(nc.expectAllowedField), `${nc.tool} hint should list nested allowed field "${nc.expectAllowedField}": ${String(res.hint)}`)
    }

    // Backward-compatible canonical additions & safe alias normalization (no silent drop of malformed aliases)
    const archRes = await router.call('session_archive', { session: 'ses_1', reason: 'cleanup' }, ADMIN)
    assert.notEqual(archRes.code, 'E_VALIDATION', `session_archive with reason must pass schema validation: ${JSON.stringify(archRes)}`)

    const pdFromRes = await router.call('project_dispatch', {
      project: 'prj_1',
      goal: '测试 from_session',
      from_session: 'ses_chief_1',
      request_id: 'req_pd_from_1',
    }, ADMIN)
    assert.notEqual(pdFromRes.code, 'E_VALIDATION', `project_dispatch with from_session must pass schema validation: ${JSON.stringify(pdFromRes)}`)

    const camelSessionRes = await router.call('session_outline', { sessionId: 'ses_1' }, ADMIN)
    assert.notEqual(camelSessionRes.code, 'E_VALIDATION', `scoped tools must normalize camelCase sessionId: ${JSON.stringify(camelSessionRes)}`)

    const badWritesType = await router.call('agent_send', { session: 'ses_1', message: 'hi', writes: 'false' }, ADMIN)
    assert.equal(badWritesType.ok, false)
    assert.equal(badWritesType.code, 'E_VALIDATION')

    const orphanTodoDocPath = await router.call('review_request', { title: 't', result: '已完成', todo_doc_path: 'inbox/tasks' }, ADMIN)
    assert.equal(orphanTodoDocPath.ok, false)
    assert.equal(orphanTodoDocPath.code, 'E_VALIDATION')
  })

  test('P1: agent_send with todo_id + message places Steward message at line 1 above Context Transfer Packet', async () => {
    const todoDocBody = [
      '---',
      'type: tasks',
      'created: 2026-12-31',
      '---',
      '# 待办',
      '',
      '## 待办',
      '- [ ] 根治 MCP 静默丢参 Bug <!-- todo:td_tKqwDeaZcsE4Friv state=open by=agent -->',
      '',
    ].join('\n')

    const { router, delivered } = makeStubRouter({
      query: async (sql: string) => {
        if (sql.includes('INSERT INTO tool_requests')) {
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('FROM documents') && sql.includes('body LIKE')) {
          return {
            rows: [{ path: 'inbox/tasks', title: '待办', body: todoDocBody, revision: 1, lang: 'zh', agent_access: 'open' }],
          }
        }
        if (sql.includes('FROM documents WHERE path=$1')) {
          return {
            rows: [{ path: 'inbox/tasks', title: '待办', body: todoDocBody, revision: 1, lang: 'zh', agent_access: 'open' }],
          }
        }
        if (sql.includes('FROM devices')) {
          return {
            rows: [{
              id: 'dev_1',
              name: 'MacBook',
              online: true,
              node_hello: {
                agents: [{
                  id: 'claude',
                  kind: 'cli',
                  name: 'Claude Code',
                  state: 'ready',
                  capabilities: { steer: true, fork: 'native', ask: ['fork', 'digest'], mcpServers: true },
                }],
              },
            }],
          }
        }
        // Supply a verbatim user quote so buildContextTransferPacket emits a non-empty Context Transfer Packet
        if (sql.includes('FROM session_events') && sql.includes("kind = 'user_message'")) {
          return {
            rows: [{
              session_id: 'ses_origin',
              seq: 1,
              payload: { input: '这也是个 bug，去修一下，可能是平台 bot 的 prompt 没写好，也有可能是工具参数名不合理' },
              received_at: Date.parse('2026-12-31T11:50:00+08:00'),
            }],
          }
        }
        if (sql.includes('FROM session_digest_entry')) {
          return {
            rows: [{
              session_id: 'ses_prev_1',
              turn: 1,
              query_summary: '核查 agent_send 丢参',
              reply_summary: '发现 tools.ts 缺少 strict 校验导致 prompt 被静默剥离',
              reply_text: '发现 server/core/src/chief/tools.ts 缺少 strict 校验',
              outcome: 'done',
              files_touched: { paths: ['server/core/src/chief/tools.ts'] },
              ended_at: Date.parse('2026-12-31T11:55:00+08:00'),
            }],
          }
        }
        if (sql.includes('FROM sessions') && sql.includes('ANY($1::text[])')) {
          return {
            rows: [{ id: 'ses_origin', privacy: 'normal', cwd: '/repo' }],
          }
        }
        return { rows: [] }
      },
    })

    const stewardInstruction = '\n\n【目标】5 大红线：彻底根治 agent_send 静默丢参 Bug，严禁静默丢弃 prompt。'
    // Call `agent_send` with todo_id + explicit message + from_session + session="new".
    // Post-delivery doc commit will hit our stub DB (returning empty/conflict after delivery), which is fine —
    // what we verify here is the exact outbound prompt delivered to `hub.deliver`!
    await router.call('agent_send', {
      todo_id: 'td_tKqwDeaZcsE4Friv',
      agent: 'claude',
      device: 'dev_1',
      session: 'new',
      from_session: 'ses_origin',
      message: stewardInstruction,
      request_id: 'req_todo_msg_order_1',
    }, ADMIN)

    assert.equal(delivered.length, 1, 'expected exactly one delivered prompt')
    const sentText = delivered[0]!.text
    assert.ok(
      sentText.startsWith('【目标】5 大红线：彻底根治 agent_send 静默丢参 Bug'),
      `Steward message MUST be placed at char 0 (line 1) ahead of Context Transfer Packet, got:\n${sentText.slice(0, 300)}`,
    )
    const packetIdx = sentText.indexOf('## 任务交接上下文包（Context Transfer Packet）')
    assert.ok(packetIdx > 0, `expected Context Transfer Packet below message, got:\n${sentText}`)
    assert.ok(
      sentText.includes('\n\n---\n\n## 任务交接上下文包（Context Transfer Packet）'),
      'expected clean horizontal divider separating Steward message from Context Transfer Packet',
    )
  })
})

describe('Narrowed premature_in_flight_review_blocked classification', () => {
  test('does NOT false-positive on completed reports citing objective environment status or quoted states', () => {
    const completedReports = [
      '经核查，GitHub Release v0.2.0-dev.5 已发布，但云端当前仍在跑 0.2.0-dev.3，需用户确认是否升级。',
      '本次发版核查对比：\n- 本地与 GitHub 已对齐 0.2.0-dev.5\n- 云端当前仍在跑 `0.2.0-dev.3`\n- 建议择机重启升级',
      '云端当前仍在跑 0.2.0-dev.3，本地构建版本为 0.2.0-dev.5，存在 2 个预发布版本差。',
      '203.0.113.10 目前仍在跑 0.2.0-dev.3，而 GitHub 最新版是 0.2.0-dev.5。',
      '线上服务（203.0.113.10）目前仍在跑旧版 0.2.0-dev.3，本地已切到 0.2.0-dev.5。',
      'The cloud hub (203.0.113.10) is currently running 0.2.0-dev.3 while local is 0.2.0-dev.5.',
      'Desktop app is still running old build 0.2.0-dev.3 on macOS.',
      '当前仍在跑 `0.2.0-dev.3`，与目标版本 0.2.0-dev.5 不一致。',
      '修复了收件箱卡片误停留在「处理中」状态的问题，改动涉及 proposals/service.ts 和 chief/tools.ts。',
      '单测跑完后 288/288 PASS，0 失败，本地构建完成后已生成安装包。',
      '排查了 agent_send 已派发但丢参数的 bug，已在 tools.ts 中增加严格参数校验。',
      'Release audit summary: GitHub release matches 0.2.0-dev.5, cloud server is currently running 0.2.0-dev.3.',
    ]
    for (const report of completedReports) {
      assert.equal(
        classifyProgressOnlyCardReply(report).isProgressOnly,
        false,
        `must NOT block completed report: ${report}`,
      )
      assert.equal(
        isPrematureInFlightResult(report),
        false,
        `isPrematureInFlightResult must allow completed report: ${report}`,
      )
    }
  })

  test('STILL blocks genuine progress-only / in-flight dispatch placeholders', () => {
    const placeholders = [
      '收到',
      '好的，我马上处理',
      'Got it, will do',
      '收到，已派给 Claude 修改阈值并补跑压测，跑完后更新到这张卡上。',
      '已下达修订任务给执行会话，正在跑压测，等结果回来后再更新原卡。',
      '已派给 Claude 执行，完成后再把报告同步给你。',
      '收到，已安排执行会话开始补跑压测，完成后更新。',
      '执行会话仍在跑压测，跑完后再同步原卡。',
      '已派给 Claude 排查，但云端仍在跑 0.2.0-dev.3，等跑完后更新原卡。',
      '已确认收到，已派给 Claude 修改，跑完后更新原卡。',
      '已定位问题，已派给 Claude 修复，完成后更新原卡。',
      '已排查初步方向，正在让 Claude 修改中，等结果回来后再同步。',
      '经核查需要改动两处，已安排 Claude 开始修复，跑完后更新。',
      '已整理需求并已派给 Codex 执行，完成后再发报告。',
      '已核对需求，正在处理中，稍后更新。',
      '已确认该问题，正在排查中，有新结果后再同步。',
      '任务还在跑，跑完后第一时间把完整报告更新到这张卡上。',
      'Claude 正在跑回归，完成后第一时间更新原卡。',
      'Dispatched to Claude, working on it and will update once done.',
      'Initial findings shared with Claude; working on it and will update after tests finish.',
    ]
    for (const stub of placeholders) {
      assert.equal(
        classifyProgressOnlyCardReply(stub).isProgressOnly,
        true,
        `must still block progress stub: ${stub}`,
      )
      assert.equal(
        isPrematureInFlightResult(stub),
        true,
        `isPrematureInFlightResult must still block: ${stub}`,
      )
    }
  })
})

describe('Unified Bot Contract & AGENTS.md template canonical parameter names', () => {
  test('both compact (AGENTS.md/systemContract) and full role contracts state exact canonical parameter names', () => {
    for (const compact of [true, false]) {
      const chiefContract = buildUnifiedRoleContract({
        bot: {
          id: 'chief',
          kind: 'chief',
          name: 'Anywhere',
          role: '总管',
          instructions: null,
          memoryPath: 'bots/chief/memory.md',
          profilePath: null,
          projectId: null,
          executionMode: 'local',
          executorKind: 'acp',
          executorEngine: 'antigravity',
          executionStance: 'delegate_only',
          templateId: null,
          templateBasePrompt: null,
          userPromptMode: 'append_rules',
          userRulesText: null,
          userForkedPrompt: null,
        },
        diskless: true,
        compact,
      })
      assert.match(chiefContract, /`agent_send`.*`message`/, `compact=${compact} missing agent_send.message`)
      assert.match(chiefContract, /attachment_id, media_type\?, name\?/, `compact=${compact} missing attachments object schema`)
      assert.match(chiefContract, /`review_request`.*`result`/, `compact=${compact} missing review_request.result`)
      assert.match(chiefContract, /`todo_add`.*`text`.*`notes`.*`acceptance`/, `compact=${compact} missing todo_add params`)
      assert.match(chiefContract, /`agent_ask`.*`question`/, `compact=${compact} missing agent_ask.question`)
      assert.match(chiefContract, /E_VALIDATION/, `compact=${compact} missing strict E_VALIDATION warning`)
    }
  })
})
