/**
 * End-to-end regression suite verifying hard server/tool enforcement, non-contradictory wakes,
 * and board visibility for the three inbox/acceptance rule invariants:
 *   1) Premature acceptance cards while execution dispatch is in-flight are hard-blocked;
 *      coalesced Chief wakes containing `[收口提醒]` do not append conflicting `[NO_REPLY]` hints.
 *   2) All duplicate acceptance-card bypass paths (`reply` without `card`, same `session`, same `task`,
 *      inferred `todo` from `session`/`task`, overlapping `waiting_agent` card, follow-up receipt inheritance)
 *      are hard-blocked and return `existing_card_id` + actionable in-place update hints.
 *   3) Progress-only / in-flight-dispatch replies on `waiting_agent` cards (`review_request` & `inbox_request`)
 *      are hard-blocked so card state stays `waiting_agent` (never silently flipped to `needs_user` / "已回复");
 *      after worker completion, `turn_done` wake cites `card="acc_xxx"` and substantive update succeeds cleanly.
 *   4) Chief board (`buildChiefBoard`) and Project Board (`getBoard` / `formatProjectBoard`) surface pending cards.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, TestDevice, ev, waitFor, stopShared, ADMIN, type Env } from './helpers.ts'
import { commit, SYSTEM_SESSION } from '../src/docs/commit.ts'
import { buildChiefBoard } from '../src/chief/board.ts'
import { WakeDispatcher } from '../src/chief/wake-dispatcher.ts'
import { classifyProgressOnlyCardReply, isPrematureInFlightResult } from '../src/proposals/service.ts'
import { formatProjectBoard } from '../../../agents/src/board.ts'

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
    capabilities: { ...base.capabilities, queue: { ...base.capabilities.queue, supported: true, unifiedWakes: true } },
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
    capabilities: { ...base.capabilities, queue: { ...base.capabilities.queue, supported: true, unifiedWakes: true } },
  }
}

async function pairChiefToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: 'chief-enforcer-' + Math.random().toString(36).slice(2, 6), name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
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
  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    return {
      session: {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? '',
        state: 'idle',
        startedBy: p.startedBy ?? 'you',
        writes: p.writes,
        ...(p.cwd ? { cwd: p.cwd } : opts.defaultCwd ? { cwd: opts.defaultCwd } : {}),
      },
    }
  })
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  device.handlers.set('node.bot.create', (p: any) => ({ agent: botDecl('bot_enf_' + Math.random().toString(36).slice(2, 6), p.name) }))
  device.handlers.set('node.bot.delete', () => ({ deleted: true }))
  return { opens, sends }
}

describe('Acceptance rules hard enforcement (duplicate cards, progress-only replies, premature cards, wakes & boards)', () => {
  test('classifyProgressOnlyCardReply & isPrematureInFlightResult accurately separate placeholders from substantive replies', () => {
    for (const stub of [
      '收到',
      '好的，我马上处理',
      'Got it, will do',
      '收到，已派给 Claude 修改阈值并补跑压测，跑完后更新到这张卡上。',
      '已下达修订任务给执行会话，正在跑压测，等结果回来后再更新原卡。',
      'Dispatched to Claude, working on it and will update once done.',
    ]) {
      assert.equal(classifyProgressOnlyCardReply(stub).isProgressOnly, true, `should flag progress stub: ${stub}`)
      assert.equal(isPrematureInFlightResult(stub), true, `should flag premature result: ${stub}`)
    }

    for (const substantive of [
      '压测 500 并发下 P99 延迟为 18ms，已同步更新到验收结果中。',
      '已完成修改：第 3 节吞吐阈值已从 50 改为 60，补跑压测结果 2150 RPS / P99=16.4ms，见 docs/cache-survey.md。',
      '排查结果：原因是连接池最大等待时间默认 500ms 导致超时，已修复并通过单测。',
      '请问这次压测需要跑 4 线程还是 8 线程？请确认后我再继续执行。',
      'Completed benchmark verification: 2150 RPS with 16.4ms P99 latency, all 12 unit tests passed.',
    ]) {
      assert.equal(classifyProgressOnlyCardReply(substantive).isProgressOnly, false, `must allow substantive reply: ${substantive}`)
    }
  })

  test('E2E: hard-blocks progress-only/in-flight replies, all 5 duplicate-card bypasses, premature cards, surfaces pending cards on boards, and keeps wakes contradiction-free', async () => {
    let clock = Date.parse('2026-12-07T11:00:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => clock, docNow: () => clock })
    const chiefTok = await pairChiefToken(env)
    const pairedWork = await env.pairDevice('dev-work-enf')
    const pairedHost = await env.pairDevice('dev-host-enf')
    const workDev = new TestDevice(env, pairedWork.token, 'dev-work-enf')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host-enf')

    try {
      await env.core.chief.wakeDispatcher.stop()

      const workH = wireStandardHandlers(workDev, { defaultCwd: '/repo/enf' })
      const hostH = wireStandardHandlers(hostDev)
      workDev.agents = [cliDecl('claude', 'Claude Code')]
      hostDev.agents = [superDecl('chief', 'Anywhere'), botDecl('bot_enf', '验收校验管家')]
      await workDev.connect()
      await hostDev.connect()
      await hostDev.upsertSession('se_chief', { agentId: 'chief', title: 'Anywhere' })
      await hostDev.upsertSession('se_bot_enf', { agentId: 'bot_enf', title: '验收校验管家' })

      const projRes = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'EnfProj',
          deviceId: pairedWork.deviceId,
          rootPath: '/repo/enf',
          docPath: 'projects/enf',
          defaultAgentId: 'claude',
          defaultPermission: 'full',
          autonomyMode: 'auto_all',
        },
      })
      assert.equal(projRes.status, 201)
      const projId = projRes.body.project.id as string
      await env.db.query(
        `UPDATE projects SET bot_agent_id='bot_enf', bot_device_id=$2, bot_session_id='se_bot_enf' WHERE id=$1`,
        [projId, pairedHost.deviceId],
      )
      const provRes = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefTok,
        body: { agentId: 'bot_enf', projectId: projId },
      })
      const botTok = provRes.body.token as string

      const docCommit = await commit({
        session: SYSTEM_SESSION,
        lang: 'zh',
        source: 'human',
        description: 'seed project doc',
        writes: [{
          path: 'projects/enf',
          body: '---\ntype: project\ncreated: 2026-12-07\n---\n# EnfProj\n\n## 目标\n测试验收卡硬约束。\n\n## 下一步\n- 验证\n\n## 待办\n\n## 近期日志\n- 2026-12-07：立项\n',
          base_revision: 0,
        }],
      }, { db: env.db, now: () => clock })
      assert.equal(docCommit.ok, true)

      // ── 1. Premature review_request while dispatch is in-flight is HARD-BLOCKED ──
      const td1Res = await mcpCall(env, botTok, 'todo_add', { text: '缓存策略基准调研', request_id: 'enf-td-1' })
      assert.equal(td1Res.ok, true)
      const td1 = td1Res.todo_id as string

      const dispatch1 = await mcpCall(env, botTok, 'agent_send', {
        todo_id: td1,
        session: 'new',
        message: '完成缓存策略基准调研并产出 docs/cache-survey.md。',
        request_id: 'enf-disp-1',
      })
      assert.equal(dispatch1.ok, true, JSON.stringify(dispatch1))
      const workerSid = dispatch1.session_id as string
      const taskId1 = dispatch1.task_id as string
      const send1 = workH.sends.at(-1)!

      // Premature review_request before worker finishes -> HARD-BLOCKED!
      const prematureByDispatch = await mcpCall(env, botTok, 'review_request', {
        title: '缓存策略调研初稿',
        result: '已完成首版调研，请验收。',
        todo: td1,
        session: workerSid,
      })
      assert.equal(prematureByDispatch.ok, false)
      assert.equal(prematureByDispatch.code, 'E_CONFLICT')
      assert.equal(prematureByDispatch.details?.reason, 'dispatch_in_flight_premature_review')

      // Premature placeholder result without even linking session/todo -> HARD-BLOCKED!
      const prematurePlaceholder = await mcpCall(env, botTok, 'review_request', {
        title: '临时调研',
        result: '已派给 Claude 执行，完成后再把报告同步给你。',
      })
      assert.equal(prematurePlaceholder.ok, false)
      assert.equal(prematurePlaceholder.code, 'E_VALIDATION')
      assert.equal(prematurePlaceholder.details?.reason, 'premature_in_flight_review_blocked')

      // Worker finishes turn -> review_request now SUCCEEDS!
      clock += 30_000
      await workDev.append(workerSid, [
        ev(workerSid, 'user_message', 1, { input: send1.text, inputId: send1.inputId, evidence: 'acknowledged' }),
        ev(workerSid, 'turn_started', 2),
        ev(workerSid, 'text_delta', 3, { text: '初稿已完成，阈值 50，见 docs/cache-survey.md。', messageId: 'm1' }),
        ev(workerSid, 'turn_ended', 4, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      const acc1Res = await mcpCall(env, botTok, 'review_request', {
        title: '缓存策略调研初稿',
        result: '已完成 LRU/LFU 对比初稿，默认阈值 50，见 docs/cache-survey.md。',
        todo: td1,
        session: workerSid,
        task: taskId1,
      })
      assert.equal(acc1Res.ok, true, JSON.stringify(acc1Res))
      const acc1Id = acc1Res.acceptance_id as string

      // ── 2. User replies on acc1 -> wake uses canonical `card=` & forbids progress reply ──
      clock += 10_000
      const userReply = await env.http('POST', `/api/v1/acceptances/${acc1Id}/decide`, {
        token: ADMIN,
        body: { action: 'reply', note: '请把阈值改成 60 并补跑压测' },
      })
      assert.equal(userReply.status, 200)
      assert.equal(userReply.body.acceptance.turnState, 'waiting_agent')
      await env.core.chief.idle()

      const replyWake = (await env.db.query<{ text: string }>(
        `SELECT text FROM chief_wakes WHERE target_agent_id='bot_enf' AND kind='acceptance_decided' ORDER BY id DESC LIMIT 1`,
      )).rows[0]
      assert.ok(replyWake)
      assert.ok(replyWake.text.includes(`card=${acc1Id}`), `wake header must use canonical card=:\n${replyWake.text}`)
      assert.ok(replyWake.text.includes(`review_request(card="${acc1Id}"`), `wake must use schema param card=:\n${replyWake.text}`)
      assert.ok(!replyWake.text.includes(`acceptance="${acc1Id}"`), `wake must NOT emit non-schema acceptance= param:\n${replyWake.text}`)
      assert.ok(replyWake.text.includes('严禁在刚派单后立即调用 review_request'))

      // Verify Board Visibility: BOTH Project Board & Chief Board now surface pending acc1Id!
      const projBoard = await env.core.projects.getBoard(projId, { kind: 'admin' })
      assert.ok(Array.isArray(projBoard.pendingAcceptances) && projBoard.pendingAcceptances.length === 1)
      assert.equal(projBoard.pendingAcceptances[0]!.id, acc1Id)
      assert.equal(projBoard.pendingAcceptances[0]!.turnState, 'waiting_agent')
      assert.deepEqual(projBoard.pendingAcceptances[0]!.todoIds, [td1])
      const projBoardText = formatProjectBoard(projBoard as unknown as Parameters<typeof formatProjectBoard>[0])
      assert.ok(projBoardText.includes(`pendingCards (1)`), projBoardText)
      assert.ok(projBoardText.includes(acc1Id), projBoardText)
      assert.ok(projBoardText.includes('waiting_agent'), projBoardText)

      const chiefBoard = await buildChiefBoard(env.db, { now: clock })
      assert.ok(chiefBoard.text.includes('pending inbox cards(1)'), chiefBoard.text)
      assert.ok(chiefBoard.text.includes(acc1Id), chiefBoard.text)

      // ── 3. Content-level progress-only reply on waiting_agent card (before dispatch) -> HARD-BLOCKED! ──
      const pureAckBlocked = await mcpCall(env, botTok, 'review_request', {
        card: acc1Id,
        reply: '收到，我马上安排处理。',
      })
      assert.equal(pureAckBlocked.ok, false)
      assert.equal(pureAckBlocked.code, 'E_CONFLICT')
      assert.equal(pureAckBlocked.details?.reason, 'progress_only_reply_blocked')

      // ── 4. Bot dispatches rework on existing session WITHOUT passing todo_id -> inherits task_id & returns linked_pending_card! ──
      clock += 5_000
      const reworkSend = await mcpCall(env, botTok, 'agent_send', {
        session: workerSid,
        message: '把阈值从 50 改成 60 并补跑压测。',
        request_id: 'enf-rework-1',
      })
      assert.equal(reworkSend.ok, true, JSON.stringify(reworkSend))
      assert.equal(reworkSend.linked_pending_card?.id, acc1Id)
      assert.match(String(reworkSend.hint), /严禁在本轮刚派单后调用 review_request/)
      const reworkInputId = workH.sends.at(-1)!.inputId as string

      // Verify receipt inherited `task_id` from `sessions.task_id`!
      const receiptRow = (await env.db.query<{ task_id: string | null }>(
        `SELECT task_id FROM agent_dispatch_receipts WHERE request_id = 'enf-rework-1'`,
      )).rows[0]
      assert.equal(receiptRow?.task_id, taskId1)

      // Bot tries to post a progress reply right after dispatch -> HARD-BLOCKED by server-state in-flight guard!
      const inFlightReplyBlocked = await mcpCall(env, botTok, 'review_request', {
        card: acc1Id,
        reply: '收到，两件事都已安排给 Claude 在原会话继续执行，跑完后我会把改动和压测数字更新到这张卡上。',
      })
      assert.equal(inFlightReplyBlocked.ok, false, JSON.stringify(inFlightReplyBlocked))
      assert.equal(inFlightReplyBlocked.code, 'E_CONFLICT')
      assert.equal(inFlightReplyBlocked.details?.reason, 'dispatch_in_flight_no_progress_reply')

      // Even an elaborate non-placeholder text while direct rework dispatch is still in-flight -> STILL HARD-BLOCKED!
      const stealthInFlightBlocked = await mcpCall(env, botTok, 'review_request', {
        card: acc1Id,
        reply: '本次改动将涉及第 3 节的吞吐公式与并发参数校准，细节已同步给执行会话。',
      })
      assert.equal(stealthInFlightBlocked.ok, false)
      assert.equal(stealthInFlightBlocked.code, 'E_CONFLICT')
      assert.equal(stealthInFlightBlocked.details?.reason, 'dispatch_in_flight_no_progress_reply')

      // Verify acc1 locked in `reworking` (v4 P0 A1/A4) with ZERO agent replies polluted!
      const accCheckMid = await env.http('GET', `/api/v1/acceptances/${acc1Id}`, { token: ADMIN })
      assert.equal(accCheckMid.body.acceptance.turnState, 'reworking')
      assert.equal(accCheckMid.body.acceptance.replies.length, 1)
      assert.equal(accCheckMid.body.acceptance.replies[0].by, 'user')

      // ── 5. Worker finishes rework -> `turn_done` wake cites EXACT `card="${acc1Id}"`! ──
      clock += 40_000
      await workDev.append(workerSid, [
        ev(workerSid, 'user_message', 10, { input: '把阈值从 50 改成 60 并补跑压测。', inputId: reworkInputId, evidence: 'acknowledged' }),
        ev(workerSid, 'turn_started', 11),
        ev(workerSid, 'text_delta', 12, { text: '阈值已改为 60，补跑压测 2150 RPS / P99=16.4ms，已写入 docs/cache-survey.md。', messageId: 'm2' }),
        ev(workerSid, 'turn_ended', 13, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      const doneWake = (await env.db.query<{ text: string; payload: Record<string, unknown> }>(
        `SELECT text, payload FROM chief_wakes WHERE target_agent_id='bot_enf' AND kind='turn_done' AND payload->>'requestId'='enf-rework-1'`,
      )).rows[0]
      assert.ok(doneWake, 'expected turn_done wake for rework')
      assert.equal(doneWake.payload['pendingCardId'], acc1Id)
      assert.equal(doneWake.payload['todoId'], td1)
      assert.ok(doneWake.text.includes(`review_request(card="${acc1Id}"`), `turn_done wake must cite existing card:\n${doneWake.text}`)
      assert.ok(doneWake.text.includes('严禁另开第二张验收卡'))

      // ── 6. Test ALL 4 duplicate-card bypass paths after worker completion -> ZERO duplicate cards created! ──
      // Bypass A: passing `reply` WITHOUT `card` -> HARD-BLOCKED!
      const bypassReplyNoCard = await mcpCall(env, botTok, 'review_request', {
        title: '缓存策略调研（阈值 60 版）',
        result: '已完成阈值 60 压测：2150 RPS / P99=16.4ms。',
        reply: '已按要求改完并补跑压测，见最新数据。',
      })
      assert.equal(bypassReplyNoCard.ok, false)
      assert.equal(bypassReplyNoCard.code, 'E_VALIDATION')
      assert.equal(bypassReplyNoCard.details?.reason, 'reply_requires_existing_card')
      assert.equal(bypassReplyNoCard.details?.pending_cards?.[0]?.card_id, acc1Id)

      // Bypass B (v4 A1 key normalization): same-owner omitting `card` & `todo`, passing same `session` -> upserts acc1Id in-place!
      const bypassSameSession = await mcpCall(env, botTok, 'review_request', {
        title: '补跑压测结果待验收',
        result: '已完成阈值 60 压测：2150 RPS / P99=16.4ms。',
        session: workerSid,
      })
      assert.equal(bypassSameSession.ok, true, JSON.stringify(bypassSameSession))
      assert.equal(bypassSameSession.created, false)
      assert.equal(bypassSameSession.upserted, true)
      assert.equal(bypassSameSession.acceptance_id, acc1Id)

      // Bypass C: omitting `card`, `todo`, `session`, passing same `task` -> upserts acc1Id in-place (still 1 card)!
      const bypassSameTask = await mcpCall(env, botTok, 'review_request', {
        title: '任务复测结果',
        result: '已完成阈值 60 压测：2150 RPS / P99=16.4ms。',
        task: taskId1,
      })
      assert.equal(bypassSameTask.ok, true, JSON.stringify(bypassSameTask))
      assert.equal(bypassSameTask.created, false)
      assert.equal(bypassSameTask.upserted, true)
      assert.equal(bypassSameTask.acceptance_id, acc1Id)

      // Bypass D: when acc1 is waiting_agent again, omitting `card`/`todo`/`session`/`task` with overlapping title -> upserts acc1Id in-place!
      await env.http('POST', `/api/v1/acceptances/${acc1Id}/decide`, {
        token: ADMIN,
        body: { action: 'reply', note: '再确认一下压测并发数' },
      })
      const bypassOverlapWaiting = await mcpCall(env, botTok, 'review_request', {
        title: '任务复测结果（补充并发版）',
        result: '已完成 8 线程阈值 60 压测：2150 RPS / P99=16.4ms。',
      })
      assert.equal(bypassOverlapWaiting.ok, true, JSON.stringify(bypassOverlapWaiting))
      assert.equal(bypassOverlapWaiting.created, false)
      assert.equal(bypassOverlapWaiting.upserted, true)
      assert.equal(bypassOverlapWaiting.acceptance_id, acc1Id)

      // Legitimate in-place update with substantive results -> SUCCEEDS & flips cleanly to `needs_user`!
      const validUpdate = await mcpCall(env, botTok, 'review_request', {
        card: acc1Id,
        reply: '已完成修改：第 3 节吞吐阈值已改为 60，补跑压测 2150 RPS / P99=16.4ms，已更新 docs/cache-survey.md。',
        result: '阈值已改为 60，补跑压测 2150 RPS / P99=16.4ms，见 docs/cache-survey.md。',
      })
      assert.equal(validUpdate.ok, true, JSON.stringify(validUpdate))
      assert.equal(validUpdate.updated, true)
      assert.equal(validUpdate.acceptance.turnState, 'needs_user')
      assert.ok(validUpdate.acceptance.replies.length >= 2)

      // Confirm strictly 1 pending acceptance card exists in DB!
      const totalPending = (await env.db.query<{ c: number }>(`SELECT count(*)::int AS c FROM acceptances WHERE status='pending' AND card_kind='acceptance'`)).rows[0]!.c
      assert.equal(totalPending, 1)

      // ── 7. Blocker card (`inbox_request`) also blocks `reply` without `card` AND progress-only replies ──
      const blocker = await mcpCall(env, botTok, 'inbox_request', {
        kind: 'decision',
        title: '确认压测并发档位',
        action_needed: '请确认压测要跑 4 线程还是 8 线程',
        options: ['4 线程', '8 线程'],
      })
      assert.equal(blocker.ok, true)
      const blockerId = blocker.card_id as string

      await env.http('POST', `/api/v1/acceptances/${blockerId}/decide`, {
        token: ADMIN,
        body: { action: 'reply', note: '8 线程机器撑得住吗？帮我先看一下核数' },
      })
      const blockerNoCard = await mcpCall(env, botTok, 'inbox_request', {
        title: '回复核数',
        action_needed: '请确认',
        reply: '已确认机器有 16 核',
      })
      assert.equal(blockerNoCard.ok, false)
      assert.equal(blockerNoCard.code, 'E_VALIDATION')
      assert.equal(blockerNoCard.details?.reason, 'reply_requires_existing_card')

      const blockerStub = await mcpCall(env, botTok, 'inbox_request', {
        card: blockerId,
        reply: '收到，正在排查机器核数，稍后更新。',
      })
      assert.equal(blockerStub.ok, false)
      assert.equal(blockerStub.code, 'E_CONFLICT')
      assert.equal(blockerStub.details?.reason, 'progress_only_reply_blocked')

      const blockerSubstantive = await mcpCall(env, botTok, 'inbox_request', {
        card: blockerId,
        reply: '排查结果：目标机器为 16 核 32G，8 线程压测余量充足，请问确认跑 8 线程吗？',
      })
      assert.equal(blockerSubstantive.ok, true, JSON.stringify(blockerSubstantive))
      assert.equal(blockerSubstantive.card.turnState, 'needs_user')

      // ── 8. Coalesced Chief wakes containing `[收口提醒]` do NOT append `[防刷屏提示]` / `[NO_REPLY]` ──
      await env.db.query(`DELETE FROM chief_wakes`)
      await env.core.chief.wakes.enqueueWithResult({
        kind: 'turn_done',
        priority: 70,
        dedupeKey: 'coal-1',
        text: 'Delivery req-1 completed (done)｜报告已写入。\n\n[收口提醒] 请核对并调用 review_request 发验收卡。',
        payload: { requestId: 'req-1' },
      })
      await env.core.chief.wakes.enqueueWithResult({
        kind: 'bot_notice',
        priority: 50,
        dedupeKey: 'coal-2',
        text: '同步：后台巡检正常。',
        payload: { note: 'ok' },
      })
      const chiefSendsBefore = hostH.sends.length
      const dispatcher = new WakeDispatcher({ hub: env.hub, wakes: env.core.chief.wakes, log: { info() {}, warn() {}, error() {}, debug() {} } as any })
      dispatcher.start()
      try {
        await waitFor(() => hostH.sends.length > chiefSendsBefore, 5_000)
        const delivered = hostH.sends.slice(chiefSendsBefore).find((s) => s.sessionId === 'se_chief')
        assert.ok(delivered, 'Chief must receive coalesced batch')
        assert.ok(String(delivered.text).includes('[收口提醒]'), `batch must preserve [收口提醒]:\n${delivered.text}`)
        assert.ok(!String(delivered.text).includes('[防刷屏提示]'), `coalesced batch with [收口提醒] must NOT append [防刷屏提示]:\n${delivered.text}`)
      } finally {
        await dispatcher.stop()
      }
    } finally {
      workDev.close()
      hostDev.close()
      await env.close()
    }
  })
})
