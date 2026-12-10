/**
 * End-to-end Core regression suite for the Todo -> Dispatch -> Receipt -> Acceptance chain:
 *   1) `agent_send(todo_id=...)` forwards `attachments`, `reuse_sessions` / `auto_reuse_context`,
 *      `title`, `when`, `reply_to`, and `from_session` cleanly instead of dropping them.
 *   2) `agent_send(todo_id=..., session="<existing>")` without explicit `open_mode` automatically
 *      infers `attach` and continues the existing session while binding the todo + task.
 *   3) Completed execution `turn_done` wakes (`outcome="done"`, `dispatchTool="agent_send"`) carry
 *      a JIT `[收口提醒]` (citing `todo="td_xxx"` when bound, or reminding `review_request` + backfill
 *      when unbound), while `formatWakeQueuePreview` strips internal instructions cleanly.
 *   4) `project_dispatch` receipts, `proposal:*` receipts, and failed turns do NOT emit `[收口提醒]`;
 *      `project_dispatch(reply_to!="none")` includes the todo/review reminder while `reply_to="none"` omits it.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, TestDevice, ev, waitFor, stopShared, ADMIN, type Env } from './helpers.ts'
import { deliverReceipts } from '../src/chief/receipts.ts'
import { formatWakeQueuePreview } from '../src/chief/wakes.ts'
import { WakeDispatcher } from '../src/chief/wake-dispatcher.ts'
import { commit, SYSTEM_SESSION } from '../src/docs/commit.ts'

after(async () => { await stopShared() })

const cliDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
})

const superDecl = (id = 'chief', name = 'Anywhere') => {
  const base = nodeHello().agents[0] as any
  return {
    ...base,
    id,
    kind: 'super',
    name,
    capabilities: {
      ...base.capabilities,
      queue: { ...base.capabilities.queue, supported: true, unifiedWakes: true },
    },
  }
}

const botDecl = (id: string, name: string) => {
  const base = nodeHello().agents[0] as any
  return {
    ...base,
    id,
    kind: 'server-bot',
    name,
    engine: { runtime: 'dsh', model: 'deepseek-chat' },
    capabilities: {
      ...base.capabilities,
      queue: { ...base.capabilities.queue, supported: true, unifiedWakes: true },
    },
  }
}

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

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: Math.floor(Math.random() * 100_000), method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const text = res.body?.result?.content?.[0]?.text
  assert.equal(typeof text, 'string', JSON.stringify(res.body))
  return JSON.parse(text) as Record<string, any>
}

function wireStandardHandlers(device: TestDevice, opts: { defaultCwd?: string } = {}) {
  const opens: any[] = []
  const sends: any[] = []
  const sessions = new Map<string, Record<string, unknown>>()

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
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  device.handlers.set('node.bot.create', (p: any) => ({ agent: botDecl('bot_prj_' + Math.random().toString(36).slice(2, 6), p.name) }))
  device.handlers.set('node.bot.delete', () => ({ deleted: true }))
  return { opens, sends, sessions }
}

describe('Todo -> Dispatch -> Receipt -> Acceptance chain', () => {
  test('Project Bot todo_add -> agent_send(todo_id) preserves attachments, reuse_sessions, title, auto-attach, and injects JIT [收口提醒] with todo_id', async () => {
    const clock = Date.parse('2026-12-04T15:00:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => clock, docNow: () => clock })
    const chiefTok = await pairChiefToken(env)
    const pairedDev = await env.pairDevice('dev-research')
    const pairedHost = await env.pairDevice('dev-host-r')
    const workDev = new TestDevice(env, pairedDev.token, 'dev-research')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host-r')

    try {
      // Stop automatic wake draining so we can inspect queued `chief_wakes` rows deterministically
      await env.core.chief.wakeDispatcher.stop()

      const workH = wireStandardHandlers(workDev, { defaultCwd: '/repo/demo-research' })
      const hostH = wireStandardHandlers(hostDev)
      workDev.agents = [cliDecl('claude', 'Claude Code')]
      hostDev.agents = [superDecl('chief', 'Anywhere'), botDecl('bot_demo', '专题调研管家')]
      await workDev.connect()
      await hostDev.connect()
      await hostDev.upsertSession('se_chief', { agentId: 'chief', title: 'Anywhere' })
      await hostDev.upsertSession('se_bot_demo', { agentId: 'bot_demo', title: '专题调研管家' })

      const projRes = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'DemoResearch',
          deviceId: pairedDev.deviceId,
          rootPath: '/repo/demo-research',
          docPath: 'projects/demo-research',
          defaultAgentId: 'claude',
          defaultPermission: 'full',
          autonomyMode: 'auto_all',
        },
      })
      assert.equal(projRes.status, 201, JSON.stringify(projRes.body))
      const projId = projRes.body.project.id as string
      await env.db.query(
        `UPDATE projects SET bot_agent_id='bot_demo', bot_device_id=$2, bot_session_id='se_bot_demo' WHERE id=$1`,
        [projId, pairedHost.deviceId],
      )
      const provRes = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefTok,
        body: { agentId: 'bot_demo', projectId: projId },
      })
      assert.equal(provRes.status, 200, JSON.stringify(provRes.body))
      const botTok = provRes.body.token as string

      // Seed project doc so `todo_add` appends cleanly
      const docCommit = await commit({
        session: SYSTEM_SESSION,
        lang: 'zh',
        source: 'human',
        description: 'seed project doc',
        writes: [{
          path: 'projects/demo-research',
          body: '---\ntype: project\ncreated: 2026-12-04\n---\n# 专题调研\n\n## 目标\n调研测试专题方案。\n\n## 下一步\n- 调研五级谱系\n\n## 待办\n\n## 近期日志\n- 2026-12-04：立项\n',
          base_revision: 0,
        }],
      }, { db: env.db, now: () => clock })
      assert.equal(docCommit.ok, true)

      // Seed a historical exploration session inside the project for `reuse_sessions` + auto-attach tests
      await workDev.upsertSession('ses_hist_1', {
        agentId: 'claude',
        title: '前期文献摸排',
        cwd: '/repo/demo-research',
      })
      await env.db.query(`UPDATE sessions SET project_id=$2 WHERE id=$1`, ['ses_hist_1', projId])
      await env.hub.digest!.push(pairedDev.deviceId, {
        entries: [{
          sessionId: 'ses_hist_1',
          turn: 0,
          queryOrigin: 'chief',
          queryText: '摸排专题文献',
          replyText: '结论：MethodA/MethodB 适合 L3 离线方案，已记录在 notes/method-a.md。',
          replyLen: 35,
          replyTruncated: false,
          outcome: 'done',
          filesTouched: { paths: ['notes/method-a.md'], total: 1 },
          toolsUsed: { read: 2 },
          startedAt: clock - 60_000,
          endedAt: clock,
        }],
      })

      // Upload a real attachment via Hub HTTP API so we test genuine attachment passthrough through `agent_send(todo_id=...)`
      const up = await fetch(`${env.base}/api/v1/attachments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN}`,
          'content-type': 'application/pdf',
          'x-attachment-name': 'survey_scope.pdf',
          'x-attachment-kind': 'file',
        },
        body: Buffer.from('%PDF-1.4\n%test\n'),
      })
      assert.equal(up.status, 201, await up.clone().text())
      const attId = ((await up.json()) as { attachment: { id: string } }).attachment.id

      // 1) Project Bot creates a todo first
      const added = await mcpCall(env, botTok, 'todo_add', {
        text: '测试专题领域调研',
        acceptance: ['给出五级分类谱系', '含引用来源索引'],
        request_id: 'req-add-1',
      })
      assert.equal(added.ok, true, JSON.stringify(added))
      const todoId = added.todo_id as string
      assert.match(todoId, /^td_/)

      // 2) Project Bot dispatches with todo_id + attachments + reuse_sessions + title + when
      const launched = await mcpCall(env, botTok, 'agent_send', {
        todo_id: todoId,
        session: 'new',
        title: '专题深度调研',
        message: '请结合历史摸排完成测试专题领域调研，输出调研报告。',
        when: 'when_idle',
        reuse_sessions: ['ses_hist_1'],
        attachments: [attId],
        request_id: 'req-launch-1',
      })
      assert.equal(launched.ok, true, JSON.stringify(launched))
      assert.equal(launched.todo_id, todoId)
      assert.equal(launched.new_session, true)
      assert.equal(launched.when, 'when_idle')
      assert.equal(launched.context_attached, true, 'reuse_sessions exploration summary must be attached on todo launch')
      assert.equal(launched.attachments?.[0]?.id, attId, 'attachment metadata must be returned')

      const openCall = workH.opens.at(-1)
      assert.equal(openCall?.title, '专题深度调研', 'explicit title must be forwarded to openSession')
      const sendCall = workH.sends.at(-1)
      assert.equal(sendCall?.sessionId, launched.session_id)
      assert.equal(sendCall?.attachments?.[0]?.id, attId, 'attachments must be forwarded to node.session.send')
      assert.ok(String(sendCall?.text ?? '').includes('MethodA'), 'reused exploration context must be injected into worker prompt')
      assert.ok(String(sendCall?.text ?? '').includes('notes/method-a.md'))

      // 3) Worker finishes its turn -> Project Bot gets `turn_done` wake with `[收口提醒]` citing todo_id!
      const workerSid = launched.session_id as string
      const inputId = sendCall.inputId as string
      await workDev.append(workerSid, [
        ev(workerSid, 'user_message', 1, { input: sendCall.text, inputId, evidence: 'acknowledged' }),
        ev(workerSid, 'turn_started', 2),
        ev(workerSid, 'text_delta', 3, { text: '调研完成，报告已写入 demo_topic_survey.md。', messageId: 'm1' }),
        ev(workerSid, 'turn_ended', 4, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      const botWakes = (await env.db.query<{ id: number; kind: string; text: string; payload: Record<string, unknown> }>(
        `SELECT id, kind, text, payload FROM chief_wakes WHERE target_agent_id='bot_demo' AND kind='turn_done' ORDER BY id ASC`,
      )).rows
      assert.equal(botWakes.length, 1, 'Project Bot should receive exactly 1 turn_done wake')
      const wake = botWakes[0]!
      assert.equal(wake.payload['todoId'], todoId)
      assert.equal(wake.payload['dispatchTool'], 'agent_send')
      assert.ok(wake.text.includes('[收口提醒]'), `wake must contain JIT review reminder:\n${wake.text}`)
      assert.ok(wake.text.includes(`review_request(todo="${todoId}"`), `wake must cite bound todo_id:\n${wake.text}`)
      assert.ok(wake.text.includes('严禁仅在聊天里口头交付'))

      // QueueDock preview must strip internal [收口提醒] text completely
      const preview = formatWakeQueuePreview(wake)
      assert.ok(preview.includes('调研完成'), `preview should keep user-facing summary: ${preview}`)
      assert.ok(!preview.includes('[收口提醒]'), `preview must not leak [收口提醒]: ${preview}`)
      assert.ok(!preview.includes('review_request'), `preview must not leak tool names: ${preview}`)

      // 4) Passing existing `session` + `todo_id` WITHOUT `open_mode` auto-attaches (does NOT open a new session!)
      const added2 = await mcpCall(env, botTok, 'todo_add', {
        text: '补充 L4 遗忘对照表',
        request_id: 'req-add-2',
      })
      assert.equal(added2.ok, true)
      const todoId2 = added2.todo_id as string
      const openCountBefore = workH.opens.length
      const attached = await mcpCall(env, botTok, 'agent_send', {
        todo_id: todoId2,
        session: 'ses_hist_1',
        message: '在已有摸排基础上补充 L4 遗忘对照表。',
        request_id: 'req-attach-1',
      })
      assert.equal(attached.ok, true, JSON.stringify(attached))
      assert.equal(attached.session_id, 'ses_hist_1', 'must continue the specified existing session')
      assert.equal(attached.new_session, false, 'must NOT open a new session when continuing an existing one')
      assert.equal(workH.opens.length, openCountBefore, 'node.session.open must not be called on auto-attach')

      // Project Bot may explicitly pass reply_to="chief" on todo_id dispatch (default remains "bot"),
      // keeping single-owner ticket ownership on the Project Bot while routing completion receipt to Chief.
      const allowedReplyTo = await mcpCall(env, botTok, 'agent_send', {
        todo_id: todoId2,
        session: 'ses_hist_1',
        message: 'test direct chief receipt',
        reply_to: 'chief',
        request_id: 'req-allow-replyto-chief',
      })
      assert.equal(allowedReplyTo.ok, true, JSON.stringify(allowedReplyTo))
      const replyToRow = (await env.db.query<{ reply_to: string }>(
        `SELECT reply_to FROM agent_dispatch_receipts WHERE request_id = 'req-allow-replyto-chief'`,
      )).rows[0]
      assert.equal(replyToRow?.reply_to, 'chief')

      // 5) Ad-hoc `agent_send` WITHOUT `todo_id` STILL receives `[收口提醒]` (with backfill reminder) on completion
      await workDev.upsertSession('ses_adhoc_1', { agentId: 'claude', title: '临时补表', cwd: '/repo/demo-research' })
      await env.db.query(`UPDATE sessions SET project_id=$2 WHERE id=$1`, ['ses_adhoc_1', projId])
      const adhoc = await mcpCall(env, botTok, 'agent_send', {
        session: 'ses_adhoc_1',
        message: '再补充一节端侧小模型瓶颈对比。',
        request_id: 'req-adhoc-1',
      })
      assert.equal(adhoc.ok, true, JSON.stringify(adhoc))
      const adhocInputId = workH.sends.at(-1)!.inputId as string
      await workDev.append('ses_adhoc_1', [
        ev('ses_adhoc_1', 'user_message', 1, { input: '再补充一节端侧小模型瓶颈对比。', inputId: adhocInputId, evidence: 'acknowledged' }),
        ev('ses_adhoc_1', 'turn_started', 2),
        ev('ses_adhoc_1', 'text_delta', 3, { text: '端侧小模型对比表已写完。', messageId: 'm2' }),
        ev('ses_adhoc_1', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      const adhocWake = (await env.db.query<{ text: string; payload: Record<string, unknown> }>(
        `SELECT text, payload FROM chief_wakes WHERE target_agent_id='bot_demo' AND kind='turn_done' AND payload->>'requestId'='req-adhoc-1'`,
      )).rows[0]
      assert.ok(adhocWake, 'ad-hoc dispatch completion must wake Project Bot')
      assert.equal(adhocWake.payload['todoId'], undefined)
      assert.ok(adhocWake.text.includes('[收口提醒]'), `ad-hoc wake must still include review reminder:\n${adhocWake.text}`)
      assert.ok(adhocWake.text.includes('review_request'))
      assert.ok(adhocWake.text.includes('todo_add'))

      // 6) Chief `project_dispatch` includes todo/review reminder when reply_to!='none', omits when reply_to='none',
      //    and Project Bot's reply back to Chief does NOT emit `[收口提醒]` on Chief's turn_done wake!
      const hostSendsBefore = hostH.sends.length
      const pdSync = await mcpCall(env, chiefTok, 'project_dispatch', {
        project: projId,
        goal: '同步：下周三开评审会',
        reply_to: 'none',
        request_id: 'req-pd-sync',
      })
      assert.equal(pdSync.ok, true, JSON.stringify(pdSync))
      const syncMsg = hostH.sends[hostSendsBefore]!
      assert.ok(!String(syncMsg.text).includes('待办与验收提示'), 'one-way sync must not include todo/review dispatch hint')

      const pdTask = await mcpCall(env, chiefTok, 'project_dispatch', {
        project: projId,
        goal: '补充模型蒸馏代码调研',
        reply_to: 'chief',
        request_id: 'req-pd-chief',
      })
      assert.equal(pdTask.ok, true, JSON.stringify(pdTask))
      const pdMsg = hostH.sends.at(-1)!
      assert.ok(String(pdMsg.text).includes('待办与验收提示'), 'project_dispatch task must remind Project Bot of todo_add + review_request')

      await hostDev.append('se_bot_demo', [
        ev('se_bot_demo', 'user_message', 1, { input: pdMsg.text, inputId: pdMsg.inputId, evidence: 'acknowledged' }),
        ev('se_bot_demo', 'turn_started', 2),
        ev('se_bot_demo', 'text_delta', 3, { text: '已建待办并派给 Claude 执行。', messageId: 'm_bot_1' }),
        ev('se_bot_demo', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      const chiefPdWake = (await env.db.query<{ text: string; payload: Record<string, unknown> }>(
        `SELECT text, payload FROM chief_wakes WHERE target_agent_id IS NULL AND kind='turn_done' AND payload->>'requestId'='req-pd-chief'`,
      )).rows[0]
      assert.ok(chiefPdWake, 'Chief should receive project_dispatch receipt')
      assert.equal(chiefPdWake.payload['dispatchTool'], 'project_dispatch')
      assert.ok(!chiefPdWake.text.includes('[收口提醒]'), `project_dispatch receipt must NOT add [收口提醒]:\n${chiefPdWake.text}`)

      // 7) Failed turns and `proposal:*` receipts must NOT receive `[收口提醒]`
      await env.db.query(
        `INSERT INTO agent_dispatch_receipts(actor, request_id, session_id, input_id, from_session, reply_to, project_id, dispatch_depth, agent_id, device_id, task_id, intent_id, created_at, completed_at, completion)
         VALUES
           ('bot_demo', 'proposal:prop_123', 'ses_hist_1', 'in-prop-1', 'se_bot_demo', 'bot', $1, 1, 'claude', $2, NULL, 0, $3, $3, $4::jsonb),
           ('bot_demo', 'req-fail-1', 'ses_hist_1', 'in-fail-1', 'se_bot_demo', 'bot', $1, 1, 'claude', $2, NULL, 0, $3, $3, $5::jsonb)`,
        [
          projId,
          pairedDev.deviceId,
          clock,
          JSON.stringify({ sessionId: 'ses_hist_1', turn: 20, outcome: 'done', replySummary: '提案任务已完成', endedAt: clock, agentId: 'claude', deviceId: pairedDev.deviceId, startedBy: 'chief', taskId: null, privacy: 'normal' }),
          JSON.stringify({ sessionId: 'ses_hist_1', turn: 21, outcome: 'failed', outcomeDetail: 'provider: timeout', replySummary: '请求超时', endedAt: clock, agentId: 'claude', deviceId: pairedDev.deviceId, startedBy: 'chief', taskId: null, privacy: 'normal' }),
        ],
      )
      await deliverReceipts(env.hub, env.core.chief.events)
      await env.core.chief.idle()

      const propWake = (await env.db.query<{ text: string; payload: Record<string, unknown> }>(
        `SELECT text, payload FROM chief_wakes WHERE payload->>'requestId'='proposal:prop_123'`,
      )).rows[0]
      assert.ok(propWake)
      assert.equal(propWake.payload['isProposal'], true)
      assert.ok(!propWake.text.includes('[收口提醒]'), 'proposal receipt already uses sweepAcceptances and must not add manual [收口提醒]')

      const failWake = (await env.db.query<{ text: string }>(
        `SELECT text FROM chief_wakes WHERE payload->>'requestId'='req-fail-1'`,
      )).rows[0]
      assert.ok(failWake)
      assert.ok(!failWake.text.includes('[收口提醒]'), 'failed turn must not add [收口提醒]')

      // 8) WakeDispatcher delivering a single Chief `turn_done` with `[收口提醒]` does NOT append conflicting `[防刷屏提示]`
      await env.db.query(`DELETE FROM chief_wakes`)
      const standaloneDev = await env.pairDevice('dev-plain')
      const plainDev = new TestDevice(env, standaloneDev.token, 'dev-plain')
      try {
        const plainH = wireStandardHandlers(plainDev, { defaultCwd: '/tmp/plain' })
        plainDev.agents = [cliDecl('codex', 'Codex')]
        await plainDev.connect()
        await plainDev.upsertSession('ses_plain_1', { agentId: 'codex', title: '散活', cwd: '/tmp/plain' })

        const directSend = await mcpCall(env, chiefTok, 'agent_send', {
          session: 'ses_plain_1',
          message: '生成对比报告',
          reply_to: 'chief',
          request_id: 'req-chief-direct-1',
        })
        assert.equal(directSend.ok, true, JSON.stringify(directSend))
        const plainInId = plainH.sends.at(-1)!.inputId as string
        await plainDev.append('ses_plain_1', [
          ev('ses_plain_1', 'user_message', 1, { input: '生成对比报告', inputId: plainInId, evidence: 'acknowledged' }),
          ev('ses_plain_1', 'turn_started', 2),
          ev('ses_plain_1', 'text_delta', 3, { text: '对比报告已完成。', messageId: 'mp1' }),
          ev('ses_plain_1', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
        ])
        await env.core.chief.idle()

        const chiefSendsBefore = hostH.sends.length
        const dispatcher = new WakeDispatcher({ hub: env.hub, wakes: env.core.chief.wakes, log: { info() {}, warn() {}, error() {}, debug() {} } as any })
        dispatcher.start()
        try {
          await waitFor(() => hostH.sends.length > chiefSendsBefore, 5_000)
          const deliveredToChief = hostH.sends.slice(chiefSendsBefore).find((s) => s.sessionId === 'se_chief')
          assert.ok(deliveredToChief, 'Chief session must receive the direct execution receipt')
          assert.ok(String(deliveredToChief.text).includes('[收口提醒]'), `Chief receipt must include [收口提醒]:\n${deliveredToChief.text}`)
          assert.ok(!String(deliveredToChief.text).includes('[防刷屏提示]'), `Chief receipt with [收口提醒] must not append conflicting [防刷屏提示]:\n${deliveredToChief.text}`)
        } finally {
          await dispatcher.stop()
        }
      } finally {
        plainDev.close()
      }
    } finally {
      workDev.close()
      hostDev.close()
      await env.close()
    }
  })
})
