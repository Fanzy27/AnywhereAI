/**
 * End-to-end verification for Super Agent & Project Bot Inbox Acceptance Cards + Standalone Chief Proposals:
 *  1. Project Bot (项目管家) calls MCP `review_request` (no tk_* task needed) -> rich card in inbox + SSE `inbox_changed`
 *     -> user replies (card stays pending, wakes Project Bot via real AnywhereBridge, Bot updates card & responds)
 *     -> user accepts with note (card closes, wakes Project Bot, 0 leaks to Chief)
 *  2. Project Bot `review_request` -> user rejects with reason -> wakes Project Bot with criteria & rejection note
 *  3. Chief (Anywhere) standalone `review_request` -> user action wakes Chief even during quiet hours / proactivity off
 *  4. Custom Super Agent Bot (`x-anywhere-bot-id`) `review_request` -> wakes exact custom Bot session
 *  5. Chief standalone `proposal_create` (without external source candidate) -> inbox proposal -> approve -> dispatch
 *     -> Gate-2 acceptance card enriched with title/context/criteria/session -> user accepts -> wakes Chief
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, TestDevice, openSse, waitFor, type Env } from './helpers.ts'
import { PROJECT_BOT_TOOLS } from '@anywhereai/protocol'
import { parseTodos, requiredGuides } from '@anywhereai/docs'
import { commit } from '../src/docs/commit.ts'
import { markGuideRead } from '../src/docs/guides.ts'
import { promoteTimedOutDraftAcceptances } from '../src/proposals/service.ts'
import { AnywhereBridge, type AgentLike, type BridgeHost } from '../../../agents/src/bridge.ts'
import { StaticChiefLocator } from '../../../agents/src/locator.ts'
import { resolveConfig } from '../../../agents/src/config.ts'

const cliDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  name,
  kind: 'cli',
})
const superDecl = (id = 'chief', name = 'Anywhere') => ({
  ...(nodeHello().agents[0] as any),
  id,
  name,
  kind: 'super',
})
const botDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  name,
  kind: 'server-bot',
  engine: { runtime: 'dsh', model: 'claude-opus-4' },
})

async function pairChiefToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: {
        id: 'chief-acc-' + Math.random().toString(36).slice(2, 6),
        name: 'chief-acc-e2e',
        platform: 'macos',
        os: { name: 'macos' },
        app: { name: 'test', version: '0' },
      },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}

async function mcpCall(
  env: Env,
  token: string,
  name: string,
  args: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<any> {
  const res = await fetch(`${env.base}/api/v1/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  if (body?.result?.structuredContent !== undefined) return body.result.structuredContent
  const text = body?.result?.content?.[0]?.text
  assert.ok(typeof text === 'string', JSON.stringify(body))
  return JSON.parse(text)
}

async function mcpList(env: Env, token: string): Promise<string[]> {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return (res.body.result.tools as Array<{ name: string }>).map((t) => t.name)
}

function wireDeviceHandlers(dev: TestDevice, opts: { nextBotId: () => string }) {
  const sends: Array<Record<string, unknown>> = []
  const sessions = new Map<string, Record<string, unknown>>()
  dev.handlers.set('node.bot.create', (p: any) => {
    const botId = opts.nextBotId()
    const agent = botDecl(botId, p.name ?? botId)
    dev.agents = [...(dev.agents ?? []), agent]
    return { agent }
  })
  dev.handlers.set('node.bot.delete', () => ({ deleted: true }))
  dev.handlers.set('node.session.open', (p: any) => {
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes ?? false,
      ...(p.cwd ? { cwd: p.cwd } : {}),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  dev.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  dev.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  dev.handlers.set('node.agent.catalog', (p: any) => ({
    agentId: p.agentId,
    models: [{ id: 'sonnet', name: 'Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
    defaultModel: 'sonnet',
  }))
  dev.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: `ls_${String(p.sessionId)}`, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  return { sends }
}

/** Fake DSH BridgeHost that records delivered wakes per session and invokes an onFollowup responder (simulating real LLM turns). */
function createRespondingBridgeHost(onFollowup?: (sessionId: string, text: string, kind: string) => void | Promise<void>) {
  const deliveries: Array<{ sessionId: string; text: string; kind: string }> = []
  const responses: Array<{ sessionId: string; reply: string }> = []
  const agents = new Map<string, AgentLike>()
  const host: BridgeHost = {
    makeMessage(text, kind) {
      return { text, kind }
    },
    async mountMcp() {},
    async agentOf(sessionId) {
      let ag = agents.get(sessionId)
      if (!ag) {
        ag = {
          id: sessionId,
          followup(msg: any) {
            deliveries.push({ sessionId, text: String(msg.text), kind: String(msg.kind) })
            void Promise.resolve(onFollowup?.(sessionId, String(msg.text), String(msg.kind))).then(() => {
              responses.push({ sessionId, reply: `Handled wake in ${sessionId}` })
            })
          },
        }
        agents.set(sessionId, ag)
      }
      return ag
    },
    async flushSession() {},
  }
  return { host, deliveries, responses }
}

describe('Inbox Acceptance Cards & Standalone Proposals E2E', () => {
  test('Project Bot review_request -> inbox SSE -> user reply -> wake & update -> user accept/reject -> wake response (isolated from Chief)', async () => {
    const env = await makeEnv()
    let bridge: AnywhereBridge | undefined
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('acc-dev-1')
      const dev1 = new TestDevice(env, p1.token, 'acc-dev-1')
      dev1.agents = [cliDecl('claude'), superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_acc_${++botSeq}` })
      await dev1.connect()

      // Seed Chief session and two projects (Alpha & Beta)
      await dev1.upsertSession('ses_chief_main', { agentId: 'chief', startedBy: 'you', title: 'Anywhere 主助理' })

      const cAlpha = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/alpha', name: 'Alpha', slug: 'alpha', enableBot: true, docMode: 'create_template', defaultAgentId: 'claude' },
      })
      assert.equal(cAlpha.status, 201, JSON.stringify(cAlpha.body))
      const alpha = cAlpha.body.project

      const cBeta = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/beta', name: 'Beta', slug: 'beta', enableBot: true, docMode: 'none', defaultAgentId: 'claude' },
      })
      assert.equal(cBeta.status, 201)
      const beta = cBeta.body.project

      // Create an execution session inside Alpha and one inside Beta
      await dev1.upsertSession('ses_alpha_exec', { agentId: 'claude', cwd: '/work/alpha', startedBy: 'chief', title: '登录接口限流改造' })
      await dev1.upsertSession('ses_beta_exec', { agentId: 'claude', cwd: '/work/beta', startedBy: 'chief', title: 'Beta 内部任务' })

      const chiefToken = await pairChiefToken(env)
      const provAlpha = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: alpha.botAgentId, projectId: alpha.id },
      })
      assert.equal(provAlpha.status, 200, JSON.stringify(provAlpha.body))
      const alphaBotToken = provAlpha.body.token as string

      // 1) Verify Project Bot tools/list includes review_request (exact PROJECT_BOT_TOOLS)
      const listed = await mcpList(env, alphaBotToken)
      assert.equal(listed.length, PROJECT_BOT_TOOLS.length)
      assert.ok(listed.includes('review_request'), 'Project Bot must be granted review_request')

      // 2) Verify Project Bot isolation guards on review_request
      const crossProj = await mcpCall(env, alphaBotToken, 'review_request', {
        title: '跨项目越权测试',
        result: '不应该成功',
        project: beta.id,
      })
      assert.equal(crossProj.ok, false)
      assert.equal(crossProj.code, 'E_FORBIDDEN')

      const crossSess = await mcpCall(env, alphaBotToken, 'review_request', {
        title: '跨项目会话测试',
        result: '不应该成功',
        session: 'ses_beta_exec',
      })
      assert.equal(crossSess.ok, false)
      assert.equal(crossSess.code, 'E_FORBIDDEN')

      // 3) Connect real SSE client to watch inbox_changed push
      const clientTok = (await env.pairDevice('acc-web-client', 'client', 'write')).token
      const sse = await openSse(`${env.base}/api/v1/client/events`, clientTok)

      // 4) Project Bot initiates a plain-language acceptance card with full context, criteria, result & links
      const createRes = await mcpCall(env, alphaBotToken, 'review_request', {
        title: '已完成登录接口防刷限流改造',
        context: '之前登录接口没有按 IP 限制频率，压测时容易被打满。我安排开发在网关层补上了每分钟限流并加了友好提示。',
        criteria: [
          '同一 IP 每分钟超过阈值时返回明确提示，不影响正常用户登录',
          '自动化回归测试全部通过',
        ],
        result: '已按每分钟 30 次上线到本地分支，12 条登录与限流测试全部通过，改动说明已同步到项目文档。',
        session: 'ses_alpha_exec',
        docs: [alpha.docPath, 'sealed/should-not-leak'],
        request_id: 'acc-alpha-001',
      })
      assert.equal(createRes.ok, true, JSON.stringify(createRes))
      assert.equal(createRes.created, true)
      const accId = createRes.acceptance_id as string
      assert.ok(accId.startsWith('acc_'))

      // Idempotency retry with same request_id must return same card without duplicating
      const dupRes = await mcpCall(env, alphaBotToken, 'review_request', {
        title: '已完成登录接口防刷限流改造',
        result: '重复重试不应建两张卡',
        request_id: 'acc-alpha-001',
      })
      assert.equal(dupRes.ok, true)
      assert.equal(dupRes.created, false)
      assert.equal(dupRes.acceptance_id, accId)

      // SSE must deliver inbox_changed immediately
      await waitFor(() => sse.msgs.some((m) => m.type === 'inbox_changed'), 3000)
      sse.abort()

      // 5) Fetch inbox via GET /api/v1/extraction/inbox and verify card content & links
      const inbox1 = await env.http('GET', '/api/v1/extraction/inbox')
      assert.equal(inbox1.status, 200)
      const card = (inbox1.body.acceptances as any[]).find((x) => x.id === accId)
      assert.ok(card, 'acceptance card must appear in /api/v1/extraction/inbox')
      assert.equal(card.title, '已完成登录接口防刷限流改造')
      assert.match(card.context, /按 IP 限制频率/)
      assert.equal(card.criteria.length, 2)
      assert.match(card.summary, /12 条登录与限流测试全部通过/)
      assert.equal(card.projectId, alpha.id)
      assert.equal(card.projectName, 'Alpha')
      assert.equal(card.sessionId, 'ses_alpha_exec')
      assert.equal(card.sessionTitle, '登录接口限流改造')
      assert.equal(card.ownerAgentId, alpha.botAgentId)
      assert.equal(card.ownerSessionId, alpha.botSessionId)
      assert.deepEqual(card.docs.map((d: any) => d.path), ['projects/alpha/index'], 'sealed/ doc must be stripped')
      assert.ok(card.docs[0].title, 'Vault doc title should be resolved automatically')

      // 6) Boot real AnywhereBridge wired to Chief & Alpha Project Bot sessions; when Alpha Bot wakes on user reply, it updates the card!
      const botReplies: string[] = []
      const { host, deliveries } = createRespondingBridgeHost(async (sid, text) => {
        if (sid === alpha.botSessionId && text.includes('限流阈值改成每分钟 60 次')) {
          // Simulate Project Bot responding to user's reply by updating the pending card
          const upd = await mcpCall(env, alphaBotToken, 'review_request', {
            acceptance: accId,
            result: '已按你的建议把阈值调成每分钟 60 次并重新跑通全部 12 条测试，现在可以验收了。',
          })
          assert.equal(upd.ok, true, JSON.stringify(upd))
          botReplies.push('updated-after-reply')
        } else if (sid === alpha.botSessionId && text.includes('用户动作：接受通过')) {
          botReplies.push('acknowledged-accept')
        } else if (sid === alpha.botSessionId && text.includes('用户动作：驳回退回')) {
          botReplies.push('acknowledged-reject')
        }
      })

      const cfg = resolveConfig({
        hubUrl: env.base,
        token: chiefToken,
        wakeTransport: 'queue',
        wakeOnEvents: false,
        wakeTargetAgentId: '*',
      })!
      const locator = new StaticChiefLocator(['ses_chief_main'], {
        botSessions: { [alpha.botAgentId]: [alpha.botSessionId] },
        projectBotAgentIds: [alpha.botAgentId],
      })
      bridge = new AnywhereBridge({ config: cfg, host, locator })
      bridge.start()

      // 7) User Action A: REPLY (keeps card pending, wakes Alpha Project Bot with reply text, Bot updates card!)
      const emptyReply = await env.http('POST', `/api/v1/acceptances/${accId}/decide`, {
        body: { action: 'reply', note: '   ' },
      })
      assert.equal(emptyReply.status, 400, 'blank reply must be rejected with E_VALIDATION')

      const replyRes = await env.http('POST', `/api/v1/acceptances/${accId}/decide`, {
        body: { action: 'reply', note: '限流阈值改成每分钟 60 次合适吗？30 次有点紧' },
      })
      assert.equal(replyRes.status, 200, JSON.stringify(replyRes.body))
      assert.equal(replyRes.body.ok, true)
      assert.equal(replyRes.body.wakeEnqueued, true)
      assert.equal(replyRes.body.targetAgentId, alpha.botAgentId)
      assert.equal(replyRes.body.acceptance.status, 'pending')
      assert.equal(replyRes.body.acceptance.replies.length, 1)
      assert.equal(replyRes.body.acceptance.replies[0].by, 'user')

      // Wait for real AnywhereBridge to claim wake, wake Alpha Project Bot, and Project Bot to update the card!
      await waitFor(() => botReplies.includes('updated-after-reply'), 6000)
      assert.equal(deliveries.filter((d) => d.sessionId === 'ses_chief_main').length, 0, 'Chief must NOT be woken by Project Bot acceptance')
      const replyWake = deliveries.find((d) => d.sessionId === alpha.botSessionId && d.text.includes('限流阈值改成每分钟 60 次'))
      assert.ok(replyWake, 'Alpha Project Bot must receive exact reply content')
      assert.match(replyWake.text, /acceptance_decided/)

      // Verify updated card in inbox shows both user reply and agent update
      const inboxAfterReply = await env.http('GET', `/api/v1/acceptances/${accId}`)
      assert.equal(inboxAfterReply.status, 200)
      assert.equal(inboxAfterReply.body.acceptance.status, 'pending')
      assert.match(inboxAfterReply.body.acceptance.summary, /每分钟 60 次/)
      assert.equal(inboxAfterReply.body.acceptance.replies.length, 2)
      assert.equal(inboxAfterReply.body.acceptance.replies[1].by, 'agent')

      // 8) User Action B: ACCEPT with note -> closes card & wakes Alpha Project Bot
      const acceptRes = await env.http('POST', `/api/v1/acceptances/${accId}/decide`, {
        body: { action: 'accept', note: '60 次很好，验收通过，帮我记一笔项目日志' },
      })
      assert.equal(acceptRes.status, 200, JSON.stringify(acceptRes.body))
      assert.equal(acceptRes.body.wakeEnqueued, true)
      assert.equal(acceptRes.body.acceptance.status, 'accepted')

      await waitFor(() => botReplies.includes('acknowledged-accept'), 6000)
      const accWake = deliveries.find((d) => d.sessionId === alpha.botSessionId && d.text.includes('帮我记一笔项目日志'))
      assert.ok(accWake, 'Alpha Project Bot must receive accept action & user reply')

      // Pending inbox no longer shows the accepted card
      const inboxAfterAccept = await env.http('GET', '/api/v1/extraction/inbox')
      assert.equal((inboxAfterAccept.body.acceptances as any[]).some((x) => x.id === accId), false)

      // 9) User Action C: REJECT on a second card -> closes card as rejected & wakes Alpha Project Bot with rejection reason
      const create2 = await mcpCall(env, alphaBotToken, 'review_request', {
        title: '移动端登录页间距微调',
        context: '修复 iPhone 小屏上提交按钮贴底太近的问题。',
        criteria: ['按钮与底部安全区保留至少 16px 间距'],
        result: '已调整底部内边距并自测通过。',
        session: 'ses_alpha_exec',
      })
      assert.equal(create2.ok, true)
      const acc2Id = create2.acceptance_id as string

      const rejRes = await env.http('POST', `/api/v1/acceptances/${acc2Id}/decide`, {
        body: { action: 'reject', note: '横屏时按钮还是有点挤，请顺手修一下横屏布局' },
      })
      assert.equal(rejRes.status, 200, JSON.stringify(rejRes.body))
      assert.equal(rejRes.body.acceptance.status, 'rejected')
      assert.equal(rejRes.body.wakeEnqueued, true)

      await waitFor(() => botReplies.includes('acknowledged-reject'), 6000)
      const rejWake = deliveries.find((d) => d.sessionId === alpha.botSessionId && d.text.includes('横屏布局'))
      assert.ok(rejWake, 'Alpha Project Bot must receive reject action & rejection note')
      assert.match(rejWake.text, /按钮与底部安全区保留至少 16px 间距/)
      assert.equal(deliveries.filter((d) => d.sessionId === 'ses_chief_main').length, 0)

      dev1.close()
    } finally {
      await bridge?.stop()
      await env.close()
    }
  })

  test('Chief standalone review_request (bypasses quiet hours & disabled proactivity), custom Bot routing, and standalone Chief proposal_create E2E', async () => {
    const env = await makeEnv()
    let bridge: AnywhereBridge | undefined
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('acc-dev-2')
      const dev1 = new TestDevice(env, p1.token, 'acc-dev-2')
      dev1.agents = [
        cliDecl('claude'),
        superDecl('chief', 'Anywhere'),
        botDecl('bot_custom_ops', '运维助手'),
      ]
      const { sends } = wireDeviceHandlers(dev1, { nextBotId: () => `bot_acc2_${++botSeq}` })
      await dev1.connect()

      await dev1.upsertSession('ses_chief_main', { agentId: 'chief', startedBy: 'you', title: 'Anywhere' })
      await dev1.upsertSession('ses_custom_ops', { agentId: 'bot_custom_ops', startedBy: 'you', title: '运维助手' })

      // Disable background proactivity & set 24h quiet hours: user inbox acceptance actions MUST STILL wake immediately!
      await env.http('PATCH', '/api/v1/proactivity', {
        body: { enabled: false, quietStart: '00:00', quietEnd: '23:59' },
      })

      const chiefToken = await pairChiefToken(env)

      // 1) Chief standalone review_request (no pre-existing tk_* task required!)
      const chiefRev = await mcpCall(env, chiefToken, 'review_request', {
        title: '已整理本周客户反馈汇总',
        context: '按你早上的要求，把最近 3 天收集到的客户反馈按紧急程度做了分类并写进了文档。',
        criteria: ['列出 Top 3 高频问题', '给出下周优先处理建议'],
        result: '已汇总 18 条反馈并提炼出 3 个核心改进点，详见关联文档。',
        docs: ['inbox/tasks'],
      })
      assert.equal(chiefRev.ok, true, JSON.stringify(chiefRev))
      const chiefAccId = chiefRev.acceptance_id as string

      // 2) Custom Super Agent Bot (with its own per-bot token) calls review_request
      const customOpsProv = await env.http('POST', '/api/v1/chief/custom-bot', { token: chiefToken, body: { agentId: 'bot_custom_ops' } })
      assert.equal(customOpsProv.status, 200, JSON.stringify(customOpsProv.body))
      const customOpsToken = customOpsProv.body.token as string
      const customRev = await mcpCall(
        env,
        customOpsToken,
        'review_request',
        {
          title: '测试环境缓存清理与预热完成',
          context: '排查到旧缓存导致配置未生效，已清理并重新预热。',
          criteria: ['缓存命中率恢复正常'],
          result: '已清理完毕，接口响应时间回到 40ms 以内。',
        },
      )
      assert.equal(customRev.ok, true, JSON.stringify(customRev))
      const customAccId = customRev.acceptance_id as string
      assert.equal(customRev.acceptance.ownerAgentId, 'bot_custom_ops')
      assert.equal(customRev.acceptance.ownerName, '运维助手')

      // Boot AnywhereBridge wired to Chief + custom Bot
      const { host, deliveries } = createRespondingBridgeHost()
      const cfg = resolveConfig({
        hubUrl: env.base,
        token: chiefToken,
        wakeTransport: 'queue',
        wakeOnEvents: false,
        wakeTargetAgentId: '*',
      })!
      const locator = new StaticChiefLocator(['ses_chief_main'], {
        botSessions: { bot_custom_ops: ['ses_custom_ops'] },
      })
      bridge = new AnywhereBridge({ config: cfg, host, locator })
      bridge.start()

      // User accepts Chief's card -> MUST wake Chief even with proactivity=false & quiet hours!
      const decChief = await env.http('POST', `/api/v1/acceptances/${chiefAccId}/decide`, {
        body: { action: 'accept', note: '整理得非常清楚，辛苦！' },
      })
      assert.equal(decChief.status, 200, JSON.stringify(decChief.body))
      assert.equal(decChief.body.wakeEnqueued, true)
      assert.equal(decChief.body.targetAgentId, null)

      await waitFor(() => deliveries.some((d) => d.sessionId === 'ses_chief_main' && d.text.includes('整理得非常清楚')), 6000)

      // User replies to Custom Bot's card -> MUST wake bot_custom_ops (NOT Chief!)
      const decCustom = await env.http('POST', `/api/v1/acceptances/${customAccId}/decide`, {
        body: { action: 'reply', note: '生产环境需要同样清一次吗？' },
      })
      assert.equal(decCustom.status, 200, JSON.stringify(decCustom.body))
      assert.equal(decCustom.body.targetAgentId, 'bot_custom_ops')

      await waitFor(() => deliveries.some((d) => d.sessionId === 'ses_custom_ops' && d.text.includes('生产环境需要同样清一次吗')), 6000)
      assert.equal(deliveries.some((d) => d.sessionId === 'ses_chief_main' && d.text.includes('生产环境需要同样清一次吗')), false)

      // 3) Chief standalone proposal_create (NO external source candidate!) -> fixes the real bug reported by user!
      const propRes = await mcpCall(env, chiefToken, 'proposal_create', {
        title: '批量更新测试环境配置',
        goal: '把新的限流参数应用到测试环境并验证健康检查',
        message: '更新测试环境限流配置为 60/min 并跑健康检查',
        done_when: ['测试环境健康检查返回 200', '新限流配置生效'],
        target: { mode: 'new', agent: 'claude', cwd: '/work/test-env' },
        side_effects: [{ kind: 'device_tool', detail: '重启测试环境服务' }],
        risk: 'medium',
      })
      assert.equal(propRes.ok, true, JSON.stringify(propRes))
      const propId = propRes.proposal.id as string
      assert.equal(propRes.proposal.target.deviceId, p1.deviceId, 'deviceId should auto-resolve when unambiguous')

      // Verify proposal appears in inbox and approve -> dispatch -> Gate-2 acceptance -> accept -> wakes Chief!
      const inboxProp = await env.http('GET', '/api/v1/extraction/inbox')
      assert.ok((inboxProp.body.proposals as any[]).some((p) => p.id === propId), 'standalone proposal must appear in inbox')

      const approveProp = await env.http('POST', `/api/v1/proposals/${propId}/decide`, {
        body: { action: 'approve', acceptance: 'user' },
      })
      assert.equal(approveProp.status, 200, JSON.stringify(approveProp.body))
      assert.equal(approveProp.body.ok, true)
      assert.ok(sends.some((s) => String(s['text'] ?? '').includes('更新测试环境限流配置')))

      // Simulate CLI session finishing turn so Gate-2 sweepAcceptances creates an enriched acceptance card
      const dispatchedTaskId = approveProp.body.proposal.taskId as string
      const execSend = sends.find((s) => String(s['text'] ?? '').includes('更新测试环境限流配置'))!
      await env.db.query(`UPDATE tasks SET state='review', result='测试环境健康检查 200，限流配置 60/min 已生效' WHERE id=$1`, [dispatchedTaskId])

      const inboxGate2 = await env.http('GET', '/api/v1/extraction/inbox')
      // v4 A3: sweepAcceptances creates a `drafting` card first (hidden from acceptances queue until Bot curates or 90s fallback)
      const draftGate2 = (inboxGate2.body.draftingAcceptances as any[]).find((a) => a.proposalId === propId)
      assert.ok(draftGate2, 'Gate-2 drafting acceptance card must be created by sweepAcceptances')
      assert.equal(draftGate2.turnState, 'drafting')
      assert.equal((inboxGate2.body.acceptances as any[]).some((a) => a.proposalId === propId), false)

      // After 90s fallback window, drafting card promotes cleanly into `needs_user` in `acceptances`!
      const promoted = await promoteTimedOutDraftAcceptances(env.db, {}, Date.now() + 95_000)
      assert.equal(promoted, 1)
      const inboxPromoted = await env.http('GET', '/api/v1/extraction/inbox')
      const gate2Acc = (inboxPromoted.body.acceptances as any[]).find((a) => a.proposalId === propId)
      assert.ok(gate2Acc, 'Gate-2 acceptance card must promote to needs_user after 90s fallback')
      assert.equal(gate2Acc.turnState, 'needs_user')
      assert.equal(gate2Acc.title, '批量更新测试环境配置')
      assert.deepEqual(gate2Acc.criteria, ['测试环境健康检查返回 200', '新限流配置生效'])
      assert.equal(gate2Acc.sessionId, execSend['sessionId'])

      const decGate2 = await env.http('POST', `/api/v1/acceptances/${gate2Acc.id}/decide`, {
        body: { action: 'accept', note: 'Gate-2 验收确认通过' },
      })
      assert.equal(decGate2.status, 200, JSON.stringify(decGate2.body))
      await waitFor(() => deliveries.some((d) => d.sessionId === 'ses_chief_main' && d.text.includes('Gate-2 验收确认通过')), 6000)

      dev1.close()
    } finally {
      await bridge?.stop()
      await env.close()
    }
  })

  test('Project Bot unified inbox_request blocker/user-input card: secret scrubbing, options, multi-turn reply, submit wake, and sensitive redaction', async () => {
    const env = await makeEnv()
    let bridge: AnywhereBridge | undefined
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('blk-dev-1')
      const dev1 = new TestDevice(env, p1.token, 'blk-dev-1')
      dev1.agents = [cliDecl('claude'), superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_blk_${++botSeq}` })
      await dev1.connect()

      await dev1.upsertSession('ses_chief_main', { agentId: 'chief', startedBy: 'you', title: 'Anywhere 主助理' })

      const cAlpha = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/tag-analyze', name: 'tag_analyze', slug: 'tag-analyze', enableBot: true, docMode: 'create_template', defaultAgentId: 'claude' },
      })
      assert.equal(cAlpha.status, 201, JSON.stringify(cAlpha.body))
      const alpha = cAlpha.body.project

      const cBeta = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/other', name: 'Other', slug: 'other', enableBot: true, docMode: 'none', defaultAgentId: 'claude' },
      })
      assert.equal(cBeta.status, 201)
      const beta = cBeta.body.project

      await dev1.upsertSession('ses_tag_phase1', { agentId: 'claude', cwd: '/work/tag-analyze', startedBy: 'chief', title: '阶段一数据拉取' })
      await dev1.upsertSession('ses_other_exec', { agentId: 'claude', cwd: '/work/other', startedBy: 'chief', title: 'Other 任务' })

      const chiefToken = await pairChiefToken(env)
      const provAlpha = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: alpha.botAgentId, projectId: alpha.id },
      })
      assert.equal(provAlpha.status, 200, JSON.stringify(provAlpha.body))
      const alphaBotToken = provAlpha.body.token as string

      // 1) Verify Project Bot tools/list includes inbox_request (same exact PROJECT_BOT_TOOLS)
      const listed = await mcpList(env, alphaBotToken)
      assert.equal(listed.length, PROJECT_BOT_TOOLS.length)
      assert.ok(listed.includes('inbox_request'), 'Project Bot must be granted inbox_request')
      assert.ok(listed.includes('review_request'), 'Project Bot must be granted review_request')

      // 2) Isolation checks on inbox_request
      const crossProj = await mcpCall(env, alphaBotToken, 'inbox_request', {
        title: '越权测试',
        context: '跨项目',
        action_needed: '不应通过',
        project: beta.id,
      })
      assert.equal(crossProj.ok, false)
      assert.equal(crossProj.code, 'E_FORBIDDEN')

      const crossSess = await mcpCall(env, alphaBotToken, 'inbox_request', {
        title: '越权会话测试',
        context: '跨项目会话',
        action_needed: '不应通过',
        session: 'ses_other_exec',
      })
      assert.equal(crossSess.ok, false)
      assert.equal(crossSess.code, 'E_FORBIDDEN')

      // 3) Watch real SSE inbox_changed while Project Bot sends blocker card (also verify secret pattern scrubbing!)
      const clientTok = (await env.pairDevice('blk-web-client', 'client', 'write')).token
      const sse = await openSse(`${env.base}/api/v1/client/events`, clientTok)

      const fakeLeakedToken = 'sk-' + 'testFakeSecretValue1234567890abcdef'
      const createBlk = await mcpCall(env, alphaBotToken, 'inbox_request', {
        kind: 'credential',
        title: '阶段一拉取缺少自进化平台访问配置',
        context: `阶段一脚本调用平台接口返回 401（示例旧串 ${fakeLeakedToken} 必须被脱敏），目前停在数据拉取前。`,
        action_needed: '请选择下一步方式，或填写测试环境账号标识让我继续拉取阶段一数据。',
        usage: '用于执行阶段一分析脚本并生成报告，不会对外发送。',
        options: [
          { id: 'opt_staging', label: '先用 staging 公共只读配置跑通', detail: '不依赖个人凭据，先验证阶段一逻辑' },
          { id: 'opt_pause', label: '先暂停阶段一，等我稍后在设备端配置好' },
        ],
        allow_custom_input: true,
        session: 'ses_tag_phase1',
        docs: ['projects/tag-analyze'],
        request_id: 'blk-tag-001',
      })
      assert.equal(createBlk.ok, true, JSON.stringify(createBlk))
      assert.equal(createBlk.created, true)
      const blkId = createBlk.card_id as string
      assert.ok(blkId.startsWith('acc_'), 'blocker card shares acceptances pipeline')

      await waitFor(() => sse.msgs.some((m) => m.type === 'inbox_changed'), 3000)

      // 4) Verify card content in GET /api/v1/extraction/inbox & confirm zero secret leakage
      const inboxRes = await env.http('GET', '/api/v1/extraction/inbox')
      assert.equal(inboxRes.status, 200)
      const card = (inboxRes.body.acceptances as any[]).find((x) => x.id === blkId)
      assert.ok(card, 'blocker card must appear in /api/v1/extraction/inbox')
      assert.equal(card.cardKind, 'blocker')
      assert.equal(card.blockerKind, 'credential')
      assert.equal(card.title, '阶段一拉取缺少自进化平台访问配置')
      assert.equal(card.actionNeeded, '请选择下一步方式，或填写测试环境账号标识让我继续拉取阶段一数据。')
      assert.equal(card.usageHint, '用于执行阶段一分析脚本并生成报告，不会对外发送。')
      assert.equal(card.options.length, 2)
      assert.equal(card.sessionId, 'ses_tag_phase1')
      assert.equal(card.projectId, alpha.id)
      assert.equal(card.ownerAgentId, alpha.botAgentId)
      assert.equal(card.docs.some((d: any) => d.path === 'projects/tag-analyze'), true)
      assert.equal(JSON.stringify(card).includes(fakeLeakedToken), false, 'raw secret pattern must NEVER land in card')

      // 5) Boot real AnywhereBridge; when woken on user reply, Project Bot replies via inbox_request(card, reply)
      const botEvents: string[] = []
      const { host, deliveries } = createRespondingBridgeHost(async (sid, text) => {
        if (sid === alpha.botSessionId && text.includes('staging 公共配置能覆盖全量标签吗')) {
          const upd = await mcpCall(env, alphaBotToken, 'inbox_request', {
            card: blkId,
            reply: 'staging 公共配置包含 90% 核心标签样本，足够跑通阶段一结构验证。',
          })
          assert.equal(upd.ok, true, JSON.stringify(upd))
          botEvents.push('blocker-replied')
        } else if (sid === alpha.botSessionId && text.includes('先用 staging 公共只读配置跑通')) {
          botEvents.push('blocker-resumed')
        } else if (sid === alpha.botSessionId && text.includes('已安全提交测试口令')) {
          botEvents.push('sensitive-resumed')
        }
      })

      const cfg = resolveConfig({
        hubUrl: env.base,
        token: chiefToken,
        wakeTransport: 'queue',
        wakeOnEvents: false,
        wakeTargetAgentId: '*',
      })!
      const locator = new StaticChiefLocator(['ses_chief_main'], {
        botSessions: { [alpha.botAgentId]: [alpha.botSessionId] },
        projectBotAgentIds: [alpha.botAgentId],
      })
      bridge = new AnywhereBridge({ config: cfg, host, locator })
      bridge.start()

      // 6) User replies with a question -> wakes Project Bot -> Project Bot responds on the SAME card
      const repRes = await env.http('POST', `/api/v1/acceptances/${blkId}/decide`, {
        body: { action: 'reply', note: 'staging 公共配置能覆盖全量标签吗？' },
      })
      assert.equal(repRes.status, 200, JSON.stringify(repRes.body))
      assert.equal(repRes.body.acceptance.status, 'pending')

      await waitFor(() => botEvents.includes('blocker-replied'), 6000)
      assert.equal(deliveries.filter((d) => d.sessionId === 'ses_chief_main').length, 0, 'Chief must NOT be woken')

      const afterBotReply = await env.http('GET', `/api/v1/acceptances/${blkId}`)
      assert.equal(afterBotReply.body.acceptance.replies.length, 2)
      assert.equal(afterBotReply.body.acceptance.replies[1].by, 'agent')
      assert.equal(afterBotReply.body.acceptance.replies[1].action, 'reply')
      assert.match(afterBotReply.body.acceptance.replies[1].text, /90% 核心标签样本/)

      // 7) User chooses option + note -> submits blocker card -> wakes Project Bot to continue automatically!
      const badOpt = await env.http('POST', `/api/v1/acceptances/${blkId}/decide`, {
        body: { action: 'accept', optionId: 'nonexistent_opt' },
      })
      assert.equal(badOpt.status, 400, 'invalid optionId must fail with E_VALIDATION')

      const submitRes = await env.http('POST', `/api/v1/acceptances/${blkId}/decide`, {
        body: { action: 'accept', optionId: 'opt_staging', note: '好的，先按 staging 跑通阶段一' },
      })
      assert.equal(submitRes.status, 200, JSON.stringify(submitRes.body))
      assert.equal(submitRes.body.acceptance.status, 'accepted')
      assert.equal(submitRes.body.wakeEnqueued, true)

      await waitFor(() => botEvents.includes('blocker-resumed'), 6000)
      const resumeWake = deliveries.find((d) => d.sessionId === alpha.botSessionId && d.text.includes('先按 staging 跑通阶段一'))
      assert.ok(resumeWake, 'Project Bot must receive chosen option and note')
      assert.match(resumeWake.text, /先用 staging 公共只读配置跑通/)

      // 8) Sensitive input card redacts stored card fields so secrets never persist on the card
      const sensBlk = await mcpCall(env, alphaBotToken, 'inbox_request', {
        kind: 'credential',
        title: '提供一次性测试口令',
        context: '需要一次性测试口令验证沙箱接口',
        action_needed: '请填写测试口令',
        usage: '仅用于本次沙箱验证',
        sensitive: true,
      })
      assert.equal(sensBlk.ok, true)
      const sensId = sensBlk.card_id as string
      const sensSubmit = await env.http('POST', `/api/v1/acceptances/${sensId}/decide`, {
        body: { action: 'accept', note: '已安全提交测试口令-demo-one-time-pass' },
      })
      assert.equal(sensSubmit.status, 200, JSON.stringify(sensSubmit.body))
      assert.equal(sensSubmit.body.acceptance.decisionNote, '••••••（已安全提交）')
      assert.equal(JSON.stringify(sensSubmit.body.acceptance).includes('demo-one-time-pass'), false, 'sensitive submission must NOT remain plaintext on card')
      await waitFor(() => botEvents.includes('sensitive-resumed'), 6000)

      sse.abort()
      dev1.close()
    } finally {
      await bridge?.stop()
      await env.close()
    }
  })

  test('Acceptance card linked to Vault todo: hard E_AGENT_TODO_DONE rule, multi-turn reply/update, and auto-completion on user accept', async () => {
    const env = await makeEnv()
    let bridge: AnywhereBridge | undefined
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('todo-acc-dev-1')
      const dev1 = new TestDevice(env, p1.token, 'todo-acc-dev-1')
      dev1.agents = [cliDecl('claude'), superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_td_${++botSeq}` })
      await dev1.connect()

      await dev1.upsertSession('ses_chief_main', { agentId: 'chief', startedBy: 'you', title: 'Anywhere' })

      const cAlpha = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/alpha-td', name: 'AlphaTD', slug: 'alpha-td', enableBot: true, docMode: 'create_template', defaultAgentId: 'claude' },
      })
      assert.equal(cAlpha.status, 201, JSON.stringify(cAlpha.body))
      const alpha = cAlpha.body.project

      const cBeta = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/beta-td', name: 'BetaTD', slug: 'beta-td', enableBot: true, docMode: 'create_template', defaultAgentId: 'claude' },
      })
      assert.equal(cBeta.status, 201, JSON.stringify(cBeta.body))
      const beta = cBeta.body.project

      const chiefToken = await pairChiefToken(env)
      const provAlpha = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: alpha.botAgentId, projectId: alpha.id },
      })
      assert.equal(provAlpha.status, 200)
      const alphaBotToken = provAlpha.body.token as string

      const provBeta = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: beta.botAgentId, projectId: beta.id },
      })
      assert.equal(provBeta.status, 200)
      const betaBotToken = provBeta.body.token as string

      // 1) Create an open todo in Alpha and another in Beta via native Vault document commit (the canonical workflow)
      const alphaTodoDoc = alpha.docPath as string
      const alphaDocInit = await env.http('GET', `/api/v1/docs/${alphaTodoDoc}`)
      assert.equal(alphaDocInit.status, 200)
      const alphaWithTodo = String(alphaDocInit.body.doc.body).replace(
        /(## 待办\s*\n)/,
        '$1- [ ] 完成登录限流改造并补全测试 <!-- todo:td_alpha_e2e_1 -->\n',
      )
      const commitAlphaTodo = await env.http('POST', '/api/v1/docs/commit', {
        body: { session: 'ui', lang: 'zh', description: 'add alpha todo', writes: [{ path: alphaTodoDoc, body: alphaWithTodo, base_revision: alphaDocInit.body.doc.revision }] },
      })
      assert.equal(commitAlphaTodo.status, 200, JSON.stringify(commitAlphaTodo.body))
      const alphaDocAfterAdd = await env.http('GET', `/api/v1/docs/${alphaTodoDoc}`)
      const alphaTodoId = parseTodos(alphaTodoDoc, alphaDocAfterAdd.body.doc.body).find((t) => t.text.includes('完成登录限流改造'))?.id ?? ''
      assert.ok(alphaTodoId, 'expected auto-assigned todo id in Alpha doc')

      const betaTodoDoc = beta.docPath as string
      const betaDocInit = await env.http('GET', `/api/v1/docs/${betaTodoDoc}`)
      assert.equal(betaDocInit.status, 200)
      const betaWithTodo = String(betaDocInit.body.doc.body).replace(
        /(## 待办\s*\n)/,
        '$1- [ ] Beta 独立待办 <!-- todo:td_beta_e2e_1 -->\n',
      )
      const commitBetaTodo = await env.http('POST', '/api/v1/docs/commit', {
        body: { session: 'ui', lang: 'zh', description: 'add beta todo', writes: [{ path: betaTodoDoc, body: betaWithTodo, base_revision: betaDocInit.body.doc.revision }] },
      })
      assert.equal(commitBetaTodo.status, 200, JSON.stringify(commitBetaTodo.body))
      const betaDocAfterAdd = await env.http('GET', `/api/v1/docs/${betaTodoDoc}`)
      const betaTodoId = parseTodos(betaTodoDoc, betaDocAfterAdd.body.doc.body).find((t) => t.text.includes('Beta 独立待办'))?.id ?? ''
      assert.ok(betaTodoId, 'expected auto-assigned todo id in Beta doc')

      // 2) Verify hard rule: agent CANNOT directly check off `- [x]` OR set `state=done` on the open todo!
      const docBefore = await env.http('GET', `/api/v1/docs/${alphaTodoDoc}`)
      assert.equal(docBefore.status, 200)
      const bodyBefore = docBefore.body.doc.body as string
      const revBefore = docBefore.body.doc.revision as number
      assert.match(bodyBefore, new RegExp(`- \\[ \\][^\\n]*todo:${alphaTodoId}`))

      // Record guide receipts so Stage G passes and Stage C `E_AGENT_TODO_DONE` guard is exercised directly
      const agentSid = 'ses_agent_todo_e2e'
      for (const gp of requiredGuides(alphaTodoDoc)) {
        await markGuideRead(agentSid, agentSid, gp, env.db)
      }

      const directCheckBody = bodyBefore.replace(
        new RegExp(`(- \\[) (\\][^\\n]*todo:${alphaTodoId})`),
        '$1x$2',
      )
      const blockCheck = await commit({
        session: agentSid,
        lang: 'zh',
        source: 'agent',
        description: 'agent tries direct check',
        writes: [{ path: alphaTodoDoc, body: directCheckBody, base_revision: revBefore }],
      }, { db: env.db })
      assert.equal(blockCheck.ok, false)
      if (!blockCheck.ok) {
        assert.equal(blockCheck.code, 'E_CORE_LOCKED')
        const doneIssue = blockCheck.issues[0]?.issues.find((i) => i.code === 'E_AGENT_TODO_DONE')
        assert.ok(doneIssue, `expected E_AGENT_TODO_DONE, got ${JSON.stringify(blockCheck)}`)
        assert.match(String(doneIssue.fix ?? ''), /review_request/)
      }

      const stateDoneBody = bodyBefore.replace(
        new RegExp(`(todo:${alphaTodoId})([^>]*-->)`),
        '$1 state=done$2',
      )
      const blockStateDone = await commit({
        session: agentSid,
        lang: 'zh',
        source: 'agent',
        description: 'agent tries state=done',
        writes: [{ path: alphaTodoDoc, body: stateDoneBody, base_revision: revBefore }],
      }, { db: env.db })
      assert.equal(blockStateDone.ok, false)
      if (!blockStateDone.ok) {
        assert.equal(blockStateDone.code, 'E_CORE_LOCKED')
        assert.ok(blockStateDone.issues[0]?.issues.some((i) => i.code === 'E_AGENT_TODO_DONE'))
      }

      // Marking `state=review` (still `- [ ]`) IS allowed while awaiting acceptance
      const reviewBody = bodyBefore.replace(
        new RegExp(`(todo:${alphaTodoId})([^>]*-->)`),
        '$1 state=review$2',
      )
      const allowReview = await commit({
        session: agentSid,
        lang: 'zh',
        source: 'agent',
        description: 'mark awaiting review',
        writes: [{ path: alphaTodoDoc, body: reviewBody, base_revision: revBefore }],
      }, { db: env.db })
      assert.equal(allowReview.ok, true, JSON.stringify(allowReview))

      // 3) Project Bot cannot link another project's todo
      const crossTodo = await mcpCall(env, alphaBotToken, 'review_request', {
        title: '越权关联 Beta 待办',
        result: '不应该允许',
        todo: betaTodoId,
      })
      assert.equal(crossTodo.ok, false)
      assert.equal(crossTodo.code, 'E_FORBIDDEN')

      // 4) Project Bot submits acceptance card linked to Alpha's todo
      const revRes = await mcpCall(env, alphaBotToken, 'review_request', {
        title: '登录限流改造已完成，请验收',
        context: '已完成登录接口每分钟限流改造并补齐单测。',
        criteria: ['单 IP 超限时明确提示', '全部单测通过'],
        result: '本地 12 条回归测试全部通过。',
        todo: alphaTodoId,
      })
      assert.equal(revRes.ok, true, JSON.stringify(revRes))
      const accId = revRes.acceptance_id as string
      assert.equal(revRes.acceptance.todos.length, 1)
      assert.equal(revRes.acceptance.todos[0].todoId, alphaTodoId)
      assert.equal(revRes.acceptance.todos[0].docPath, alphaTodoDoc)
      assert.ok(revRes.acceptance.docs.some((d: any) => d.path === alphaTodoDoc), 'todo doc should be auto-linked')

      // 5) Boot AnywhereBridge; when user asks a follow-up, Bot replies & updates card!
      const botEvents: string[] = []
      const { host, deliveries } = createRespondingBridgeHost(async (sid, text) => {
        if (sid === alpha.botSessionId && text.includes('压测 P99 延迟是多少')) {
          const upd = await mcpCall(env, alphaBotToken, 'review_request', {
            acceptance: accId,
            reply: '压测 500 并发下 P99 延迟为 18ms，已同步更新到验收结果中。',
            result: '本地 12 条测试全绿；500 并发压测 P99 延迟 18ms，限流提示准确。',
          })
          assert.equal(upd.ok, true, JSON.stringify(upd))
          botEvents.push('replied-and-updated')
        } else if (sid === alpha.botSessionId && text.includes('系统已自动将关联待办标记为完成')) {
          botEvents.push('accept-todo-done-wake')
        }
      })

      const cfg = resolveConfig({
        hubUrl: env.base,
        token: chiefToken,
        wakeTransport: 'queue',
        wakeOnEvents: false,
        wakeTargetAgentId: '*',
      })!
      const locator = new StaticChiefLocator(['ses_chief_main'], {
        botSessions: { [alpha.botAgentId]: [alpha.botSessionId] },
        projectBotAgentIds: [alpha.botAgentId],
      })
      bridge = new AnywhereBridge({ config: cfg, host, locator })
      bridge.start()

      // 6) User replies with a question -> wakes Bot -> Bot updates card & posts reply -> user sees it in Inbox!
      const clientTok = (await env.pairDevice('todo-web-client', 'client', 'write')).token
      const sse = await openSse(`${env.base}/api/v1/client/events`, clientTok)

      const userReply = await env.http('POST', `/api/v1/acceptances/${accId}/decide`, {
        body: { action: 'reply', note: '压测 P99 延迟是多少？' },
      })
      assert.equal(userReply.status, 200, JSON.stringify(userReply.body))

      await waitFor(() => botEvents.includes('replied-and-updated'), 6000)
      await waitFor(() => sse.msgs.filter((m) => m.type === 'inbox_changed').length >= 2, 4000)
      sse.abort()

      const inboxMid = await env.http('GET', '/api/v1/extraction/inbox')
      const midCard = (inboxMid.body.acceptances as any[]).find((x) => x.id === accId)
      assert.ok(midCard)
      assert.match(midCard.summary, /P99 延迟 18ms/)
      assert.equal(midCard.replies.length, 2)
      assert.equal(midCard.replies[0].by, 'user')
      assert.equal(midCard.replies[1].by, 'agent')
      assert.equal(midCard.replies[1].action, 'reply')
      assert.match(midCard.replies[1].text, /P99 延迟为 18ms/)

      // 7) User clicks ACCEPT -> linked Vault todo automatically flips to `- [x]` (and clears `state=review`)!
      const accDec = await env.http('POST', `/api/v1/acceptances/${accId}/decide`, {
        body: { action: 'accept', note: '指标达标，验收通过' },
      })
      assert.equal(accDec.status, 200, JSON.stringify(accDec.body))
      assert.equal(accDec.body.acceptance.status, 'accepted')
      assert.equal(accDec.body.completedTodos.length, 1)
      assert.equal(accDec.body.completedTodos[0].todoId, alphaTodoId)
      assert.equal(accDec.body.completedTodos[0].docPath, alphaTodoDoc)
      assert.ok(accDec.body.completedTodos[0].changesetId, 'auto-completion must produce an auditable changeset')

      // Verify Vault Markdown doc now has `- [x]` and no lingering `state=review`!
      const docAfter = await env.http('GET', `/api/v1/docs/${alphaTodoDoc}`)
      assert.equal(docAfter.status, 200)
      const bodyAfter = docAfter.body.doc.body as string
      const todoLine = bodyAfter.split('\n').find((l) => l.includes(`todo:${alphaTodoId}`))
      assert.ok(todoLine, `todo line missing in ${bodyAfter}`)
      assert.match(todoLine, /^- \[x\] /, `expected checked-off todo line, got: ${todoLine}`)
      assert.equal(todoLine.includes('state=review'), false, `state=review should be cleared: ${todoLine}`)

      // Verify Bot receives wake confirming todo auto-completion
      await waitFor(() => botEvents.includes('accept-todo-done-wake'), 6000)
      assert.ok(deliveries.some((d) => d.sessionId === alpha.botSessionId && d.text.includes('系统已自动将关联待办标记为完成')))

      // 8) Attempting to submit a new acceptance card for the now-completed todo fails with E_TODO_CLOSED
      const closedTodo = await mcpCall(env, alphaBotToken, 'review_request', {
        title: '重复提交已完成待办',
        result: '不应该允许',
        todo: alphaTodoId,
      })
      assert.equal(closedTodo.ok, false)
      assert.equal(closedTodo.code, 'E_TODO_CLOSED')

      dev1.close()
    } finally {
      await bridge?.stop()
      await env.close()
    }
  })

  test('Acceptance card deliverables: multi-device files (outside Vault), localhost/https links, device+attachment+url images, code-file warning, permission & isolation guards', async () => {
    const env = await makeEnv()
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('mac-deliverable')
      const p2 = await env.pairDevice('gpu-deliverable')
      const dev1 = new TestDevice(env, p1.token, 'mac-deliverable')
      const dev2 = new TestDevice(env, p2.token, 'gpu-deliverable')
      dev1.agents = [cliDecl('claude'), superDecl('chief', 'Anywhere')]
      dev2.agents = [cliDecl('codex')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_art_${++botSeq}` })
      wireDeviceHandlers(dev2, { nextBotId: () => `bot_art_${++botSeq}` })
      await dev1.connect()
      await dev2.connect()

      const chiefToken = await pairChiefToken(env)

      // Upload a real PNG image attachment to Hub so we test attachmentId pinning too
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      )
      const upRes = await fetch(`${env.base}/api/v1/attachments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${chiefToken.length ? (await env.pairDevice('web-att-up', 'client', 'write')).token : ''}`,
          'content-type': 'image/png',
          'x-attachment-kind': 'image',
          'x-attachment-name': 'shot.png',
        },
        body: tinyPng,
      })
      assert.equal(upRes.status, 201)
      const attId = ((await upRes.json()) as any).attachment.id as string
      assert.ok(attId.startsWith('att_'))

      // 1) Chief issues a standalone acceptance card linking files across TWO devices (outside Vault), localhost + https links, and 3 image sources
      const res = await mcpCall(env, chiefToken, 'review_request', {
        title: 'Q3 经营分析报告与本地看板已就绪',
        context: '在 Mac 上生成了报告与截图，在 GPU 机器上导出了明细表，并起好了本地看板。',
        criteria: ['报告数据准确', '本地站点可访问', '截图展示清晰'],
        result: '全部产物已生成，点击下方即可查看。',
        files: [
          { device: p1.deviceId, path: '/Users/dev/exports/q3-report.md', title: 'Q3 分析报告', description: '含图表与结论' },
          { device: p2.deviceId, path: '/data/exports/metrics.csv', title: '明细指标表' },
        ],
        links: [
          { url: 'http://localhost:3000/q3', title: '本地部署看板', description: '实时筛选图表' },
          'https://example.com/preview/q3',
        ],
        images: [
          { device: p1.deviceId, path: '/Users/dev/shots/dashboard.png', caption: '首页截图' },
          { attachment_id: attId, caption: '上传附件截图' },
          { url: 'http://127.0.0.1:3000/preview.png', caption: '本地预览图' },
        ],
        request_id: 'acc-artifacts-001',
      })
      assert.equal(res.ok, true, JSON.stringify(res))
      assert.equal(res.created, true)
      assert.equal(res.warnings, undefined, 'deliverable files (md/csv) should not trigger source-code warnings')
      const accId = res.acceptance_id as string

      // Verify persisted card in GET /api/v1/extraction/inbox has enriched device names & all 3 artifact types
      const inboxRes = await env.http('GET', '/api/v1/extraction/inbox')
      assert.equal(inboxRes.status, 200)
      const card = (inboxRes.body.acceptances as any[]).find((x) => x.id === accId)
      assert.ok(card)
      assert.equal(card.files.length, 2)
      assert.equal(card.files[0].deviceId, p1.deviceId)
      assert.equal(card.files[0].deviceName, 'mac-deliverable')
      assert.equal(card.files[0].path, '/Users/dev/exports/q3-report.md')
      assert.equal(card.files[1].deviceId, p2.deviceId)
      assert.equal(card.files[1].deviceName, 'gpu-deliverable')
      assert.equal(card.links.length, 2)
      assert.equal(card.links[0].url, 'http://localhost:3000/q3')
      assert.equal(card.links[1].url, 'https://example.com/preview/q3')
      assert.equal(card.images.length, 3)
      assert.equal(card.images[0].deviceId, p1.deviceId)
      assert.equal(card.images[0].deviceName, 'mac-deliverable')
      assert.equal(card.images[1].attachmentId, attId)
      assert.equal(card.images[2].url, 'http://127.0.0.1:3000/preview.png')

      // Hub attachment follows the unified 3-day retention policy (no hidden permanent exemption)
      const attRow = (await env.hub.db.query<{ created_at: string | number; expires_at: string | number | null }>(
        `SELECT created_at, expires_at FROM attachments WHERE id = $1`,
        [attId],
      )).rows[0]
      assert.equal(Number(attRow?.expires_at), Number(attRow?.created_at) + 3 * 86_400_000)

      // 2) Attaching a source code file triggers a non-blocking warning
      const codeWarn = await mcpCall(env, chiefToken, 'review_request', {
        acceptance: accId,
        reply: '补充了脚本供参考',
        files: [
          { device: p1.deviceId, path: '/Users/dev/exports/q3-report.md', title: 'Q3 分析报告' },
          { device: p1.deviceId, path: '/Users/dev/repo/src/index.ts' },
        ],
      })
      assert.equal(codeWarn.ok, true, JSON.stringify(codeWarn))
      assert.ok(Array.isArray(codeWarn.warnings) && codeWarn.warnings.some((w: string) => w.includes('index.ts')), JSON.stringify(codeWarn))

      // 3) Security validations: unsafe link schemes, embedded credentials, path traversal, relative paths
      for (const badLink of ['javascript:alert(1)', 'file:///etc/passwd', 'http://user:secret@localhost:3000']) {
        const bad = await mcpCall(env, chiefToken, 'review_request', {
          title: '非法链接',
          result: '应被拒绝',
          links: [badLink],
        })
        assert.equal(bad.ok, false, `expected reject for link: ${badLink}`)
        assert.equal(bad.code, 'E_VALIDATION')
      }
      for (const badPath of ['../etc/passwd', '/tmp/../etc/passwd', 'relative/report.md']) {
        const bad = await mcpCall(env, chiefToken, 'review_request', {
          title: '非法路径',
          result: '应被拒绝',
          device: p1.deviceId,
          files: [badPath],
        })
        assert.equal(bad.ok, false, `expected reject for path: ${badPath}`)
        assert.equal(bad.code, 'E_VALIDATION')
      }

      // 4) Project Bot isolation: Project Bot on dev1 cannot attach files from dev2, and defaults shorthand paths to dev1
      const cProj = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/p1', name: 'P1', slug: 'p1-art', enableBot: true, docMode: 'none', defaultAgentId: 'claude' },
      })
      assert.equal(cProj.status, 201)
      const proj = cProj.body.project
      const prov = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: proj.botAgentId, projectId: proj.id },
      })
      const botToken = prov.body.token as string

      const crossDev = await mcpCall(env, botToken, 'review_request', {
        title: '跨设备文件越权',
        result: '不应成功',
        files: [{ device: p2.deviceId, path: '/data/secret.csv' }],
      })
      assert.equal(crossDev.ok, false)
      assert.equal(crossDev.code, 'E_FORBIDDEN')

      // Shorthand string file path defaults to project's bound device (dev1)
      const ownDev = await mcpCall(env, botToken, 'review_request', {
        title: '本设备产物',
        result: '已完成',
        files: ['/tmp/p1-report.pdf'],
      })
      assert.equal(ownDev.ok, true, JSON.stringify(ownDev))
      assert.equal(ownDev.acceptance.files[0].deviceId, p1.deviceId)

      // 5) Device permission tier check: revoking Chief read tier on dev2 (`none`) blocks attaching dev2 files
      await env.hub.db.query(
        `INSERT INTO device_agent_tier(device_id, tier, updated_at) VALUES ($1, 'none', $2)
         ON CONFLICT (device_id) DO UPDATE SET tier = 'none', updated_at = $2`,
        [p2.deviceId, Date.now()],
      )
      const tierBlocked = await mcpCall(env, chiefToken, 'review_request', {
        title: '权限已关闭的设备',
        result: '不应成功',
        files: [{ device: p2.deviceId, path: '/data/exports/metrics.csv' }],
      })
      assert.equal(tierBlocked.ok, false)
      assert.equal(tierBlocked.code, 'E_FORBIDDEN')

      // 6) User accept enqueues wake including linked files/links/images summary
      const decRes = await env.http('POST', `/api/v1/acceptances/${accId}/decide`, {
        body: { action: 'accept', note: '报告与截图已看，通过' },
      })
      assert.equal(decRes.status, 200)
      assert.equal(decRes.body.wakeEnqueued, true)

      dev1.close()
      dev2.close()
    } finally {
      await env.close()
    }
  })

  test('E2E todo_add -> review_request -> accept -> Markdown - [x]: Project Bot (bound/unbound), Chief (personal/plain), strict scope & role guards, and 4-todo in-place backfill', async () => {
    const env = await makeEnv()
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('mac-todo-add-e2e')
      const dev1 = new TestDevice(env, p1.token, 'mac-todo-add-e2e')
      dev1.agents = [cliDecl('claude'), superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_tdadd_${++botSeq}` })
      await dev1.connect()

      // Provision: 2 bound Managed Projects (Alpha, Beta), 1 unbound Managed Project (Gamma), 1 Plain Project (Plain)
      const cAlpha = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/alpha-ta', name: 'AlphaTA', slug: 'alpha-ta', enableBot: true, docMode: 'create_template', defaultAgentId: 'claude' },
      })
      assert.equal(cAlpha.status, 201, JSON.stringify(cAlpha.body))
      const alpha = cAlpha.body.project

      const cBeta = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/beta-ta', name: 'BetaTA', slug: 'beta-ta', enableBot: true, docMode: 'create_template', defaultAgentId: 'claude' },
      })
      assert.equal(cBeta.status, 201, JSON.stringify(cBeta.body))
      const beta = cBeta.body.project

      const cGamma = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/gamma-ta', name: 'GammaTA', slug: 'gamma-ta', enableBot: true, docMode: 'none', defaultAgentId: 'claude' },
      })
      assert.equal(cGamma.status, 201, JSON.stringify(cGamma.body))
      const gamma = cGamma.body.project

      const seedPlainDoc = await env.http('POST', '/api/v1/docs/commit', {
        body: {
          session: 'ui',
          lang: 'zh',
          description: 'seed plain project doc',
          writes: [{
            path: 'projects/plain-ta',
            body: '---\ntype: project\ncreated: 2026-12-02\n---\n# PlainTA\n\n## 目标\n测试纯目录项目\n\n## 下一步\n待定\n\n## 待办\n\n## 近期日志\n- 2026-12-02：立项。\n',
            base_revision: 0,
          }],
        },
      })
      assert.equal(seedPlainDoc.status, 200, JSON.stringify(seedPlainDoc.body))
      const cPlain = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/plain-ta', name: 'PlainTA', slug: 'plain-ta', enableBot: false, docMode: 'existing', docPath: 'projects/plain-ta', defaultAgentId: 'claude' },
      })
      assert.equal(cPlain.status, 201, JSON.stringify(cPlain.body))
      const plain = cPlain.body.project
      assert.equal(plain.docPath, 'projects/plain-ta')

      const chiefToken = await pairChiefToken(env)
      const provAlpha = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: alpha.botAgentId, projectId: alpha.id },
      })
      assert.equal(provAlpha.status, 200)
      const alphaTok = provAlpha.body.token as string

      const provGamma = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: gamma.botAgentId, projectId: gamma.id },
      })
      assert.equal(provGamma.status, 200)
      const gammaTok = provGamma.body.token as string

      // Verify Alpha Project Bot sees `todo_add` in tools/list with project default locked
      const alphaToolsRes = await env.http('POST', '/api/v1/mcp', {
        token: alphaTok,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      })
      assert.equal(alphaToolsRes.status, 200)
      const alphaTools = alphaToolsRes.body.result.tools as Array<{ name: string; inputSchema: any }>
      assert.equal(alphaTools.length, PROJECT_BOT_TOOLS.length)
      const todoAddSchema = alphaTools.find((t) => t.name === 'todo_add')
      assert.ok(todoAddSchema, 'Project Bot must see todo_add in tools/list')
      assert.equal(todoAddSchema.inputSchema.properties.project.default, alpha.id)

      // ── 1) Bound Project Bot: todo_add -> review_request -> user accept -> `- [x]` in project doc ──
      const alphaAdd = await mcpCall(env, alphaTok, 'todo_add', {
        text: '补齐待办工具并跑通验收',
        prio: 'high',
        notes: '通过 todo_add 拿到系统编号后关联 review_request',
        acceptance: ['返回 td_* 编号', '验收通过后自动变为已完成'],
        request_id: 'ta-alpha-1',
      })
      assert.equal(alphaAdd.ok, true, JSON.stringify(alphaAdd))
      assert.match(String(alphaAdd.todo_id), /^td_/)
      assert.equal(alphaAdd.doc_path, alpha.docPath)
      assert.equal(alphaAdd.project_id, alpha.id)
      assert.ok(typeof alphaAdd.detail_doc === 'string' && alphaAdd.detail_doc.startsWith('projects/alpha-ta/tasks/'), `expected projects/alpha-ta/tasks/*, got ${String(alphaAdd.detail_doc)}`)
      const alphaTodoId = alphaAdd.todo_id as string

      const alphaDocCreated = await env.http('GET', `/api/v1/docs/${alpha.docPath}`)
      assert.equal(alphaDocCreated.status, 200)
      const alphaCreatedLine = String(alphaDocCreated.body.doc.body).split('\n').find((l) => l.includes(`todo:${alphaTodoId}`))
      assert.ok(alphaCreatedLine, 'created todo line must exist in Alpha doc')
      assert.match(alphaCreatedLine, /^- \[ \] 补齐待办工具并跑通验收 /)

      const alphaRev = await mcpCall(env, alphaTok, 'review_request', {
        title: 'Alpha 新建待办验收',
        context: '通过 todo_add 创建并关联该待办。',
        criteria: ['文档中该待办自动勾选为 - [x]'],
        result: '已实现并自测通过。',
        todo: alphaTodoId,
      })
      assert.equal(alphaRev.ok, true, JSON.stringify(alphaRev))
      assert.equal(alphaRev.acceptance.todos[0].todoId, alphaTodoId)

      const alphaAcc = await env.http('POST', `/api/v1/acceptances/${alphaRev.acceptance_id}/decide`, {
        body: { action: 'accept', note: '验收通过' },
      })
      assert.equal(alphaAcc.status, 200, JSON.stringify(alphaAcc.body))
      assert.equal(alphaAcc.body.completedTodos.length, 1)
      assert.equal(alphaAcc.body.completedTodos[0].todoId, alphaTodoId)

      const alphaDocDone = await env.http('GET', `/api/v1/docs/${alpha.docPath}`)
      const alphaDoneLine = String(alphaDocDone.body.doc.body).split('\n').find((l) => l.includes(`todo:${alphaTodoId}`))
      assert.ok(alphaDoneLine)
      assert.match(alphaDoneLine, /^- \[x\] 补齐待办工具并跑通验收 /, `expected - [x], got: ${alphaDoneLine}`)

      // ── 2) Unbound Project Bot: todo_add (inbox/tasks + @project) -> review_request -> accept -> `- [x]` ──
      const gammaAdd = await mcpCall(env, gammaTok, 'todo_add', {
        text: '未绑定项目待办自动勾选',
        prio: 'medium',
        request_id: 'ta-gamma-1',
      })
      assert.equal(gammaAdd.ok, true, JSON.stringify(gammaAdd))
      assert.match(String(gammaAdd.todo_id), /^td_/)
      assert.equal(gammaAdd.doc_path, 'inbox/tasks')
      const gammaTodoId = gammaAdd.todo_id as string

      const inboxAfterGamma = await env.http('GET', '/api/v1/docs/inbox/tasks')
      const gammaLineBefore = String(inboxAfterGamma.body.doc.body).split('\n').find((l) => l.includes(`todo:${gammaTodoId}`))
      assert.ok(gammaLineBefore)
      assert.ok(gammaLineBefore.includes(`@project(${gamma.slug})`))
      assert.ok(gammaLineBefore.includes(`<!-- from:project-bot:${gamma.id} -->`))

      const gammaRev = await mcpCall(env, gammaTok, 'review_request', {
        title: 'Gamma 未绑定待办验收',
        result: '已完成',
        todo: gammaTodoId,
      })
      assert.equal(gammaRev.ok, true, JSON.stringify(gammaRev))
      const gammaAcc = await env.http('POST', `/api/v1/acceptances/${gammaRev.acceptance_id}/decide`, {
        body: { action: 'accept' },
      })
      assert.equal(gammaAcc.status, 200, JSON.stringify(gammaAcc.body))
      assert.equal(gammaAcc.body.completedTodos[0].todoId, gammaTodoId)

      const inboxAfterGammaAcc = await env.http('GET', '/api/v1/docs/inbox/tasks')
      const gammaLineDone = String(inboxAfterGammaAcc.body.doc.body).split('\n').find((l) => l.includes(`todo:${gammaTodoId}`))
      assert.ok(gammaLineDone)
      assert.match(gammaLineDone, /^- \[x\] 未绑定项目待办自动勾选 /)

      // ── 3) Project Bot scope & cross-project guards ──
      const betaDetailPath = 'projects/beta-ta/tasks/secret-detail'
      const commitBetaDetail = await env.http('POST', '/api/v1/docs/commit', {
        body: {
          session: 'ui',
          lang: 'zh',
          description: 'seed beta detail',
          writes: [{ path: betaDetailPath, body: '---\ntype: note\ncreated: 2026-12-02\n---\n# Beta Detail\n', base_revision: 0 }],
        },
      })
      assert.equal(commitBetaDetail.status, 200)

      for (const [label, tok, args] of [
        ['cross-project id', alphaTok, { text: '越权跨项目', project: beta.id }],
        ['cross-project doc_path', alphaTok, { text: '越权写别家文档', doc_path: beta.docPath }],
        ['bound bot writing inbox/tasks', alphaTok, { text: '绑定项目写收件箱', doc_path: 'inbox/tasks' }],
        ['cross-project detail_doc', alphaTok, { text: '越权引用别家详情', detail_doc: betaDetailPath }],
        ['unbound bot writing other doc', gammaTok, { text: '未绑定写别家文档', doc_path: alpha.docPath }],
      ] as Array<[string, string, Record<string, unknown>]>) {
        const res = await mcpCall(env, tok, 'todo_add', args)
        assert.equal(res.ok, false, `${label} must fail`)
        assert.equal(res.code, 'E_FORBIDDEN', `${label} must return E_FORBIDDEN, got ${JSON.stringify(res)}`)
      }

      // ── 4) Chief: personal inbox/tasks + Plain Project full E2E; Managed Project blocked ──
      const chiefPersonal = await mcpCall(env, chiefToken, 'todo_add', {
        title: '总管个人待办验收测试',
        priority: 'low',
        request_id: 'ta-chief-personal-1',
      })
      assert.equal(chiefPersonal.ok, true, JSON.stringify(chiefPersonal))
      assert.match(String(chiefPersonal.todo_id), /^td_/)
      assert.equal(chiefPersonal.doc_path, 'inbox/tasks')
      const chiefPersonalId = chiefPersonal.todo_id as string

      const chiefPersonalRev = await mcpCall(env, chiefToken, 'review_request', {
        title: '总管个人待办验收卡',
        result: '已完成',
        todo: chiefPersonalId,
      })
      assert.equal(chiefPersonalRev.ok, true, JSON.stringify(chiefPersonalRev))
      const chiefPersonalAcc = await env.http('POST', `/api/v1/acceptances/${chiefPersonalRev.acceptance_id}/decide`, {
        body: { action: 'accept' },
      })
      assert.equal(chiefPersonalAcc.status, 200)
      assert.equal(chiefPersonalAcc.body.completedTodos[0].todoId, chiefPersonalId)
      const inboxAfterChief = await env.http('GET', '/api/v1/docs/inbox/tasks')
      const chiefLineDone = String(inboxAfterChief.body.doc.body).split('\n').find((l) => l.includes(`todo:${chiefPersonalId}`))
      assert.ok(chiefLineDone)
      assert.match(chiefLineDone, /^- \[x\] 总管个人待办验收测试 /)

      const chiefPlain = await mcpCall(env, chiefToken, 'todo_add', {
        project: plain.id,
        text: '纯目录项目待办闭环',
        prio: 'medium',
        request_id: 'ta-chief-plain-1',
      })
      assert.equal(chiefPlain.ok, true, JSON.stringify(chiefPlain))
      assert.equal(chiefPlain.doc_path, plain.docPath)
      const plainTodoId = chiefPlain.todo_id as string
      const plainRev = await mcpCall(env, chiefToken, 'review_request', {
        title: '纯目录项目验收卡',
        result: '已完成',
        todo: plainTodoId,
      })
      assert.equal(plainRev.ok, true, JSON.stringify(plainRev))
      const plainAcc = await env.http('POST', `/api/v1/acceptances/${plainRev.acceptance_id}/decide`, {
        body: { action: 'accept' },
      })
      assert.equal(plainAcc.status, 200)
      const plainDocDone = await env.http('GET', `/api/v1/docs/${plain.docPath}`)
      const plainLineDone = String(plainDocDone.body.doc.body).split('\n').find((l) => l.includes(`todo:${plainTodoId}`))
      assert.ok(plainLineDone)
      assert.match(plainLineDone, /^- \[x\] 纯目录项目待办闭环 /)

      // Chief MUST still be blocked from directly writing Managed Project todos (both via project & via doc_path)
      const chiefManagedById = await mcpCall(env, chiefToken, 'todo_add', { project: alpha.id, text: '总管直写托管项目' })
      assert.equal(chiefManagedById.ok, false)
      assert.equal(chiefManagedById.code, 'E_FORBIDDEN')
      assert.equal(chiefManagedById.details?.reason, 'managed_project_requires_project_dispatch')

      const chiefManagedByPath = await mcpCall(env, chiefToken, 'todo_add', { doc_path: alpha.docPath, text: '总管按路径直写托管项目' })
      assert.equal(chiefManagedByPath.ok, false)
      assert.equal(chiefManagedByPath.code, 'E_FORBIDDEN')
      assert.equal(chiefManagedByPath.details?.reason, 'managed_project_requires_project_dispatch')

      // ── 5) Role whitelist strictness: Custom Subordinate Bot, Monitor, Reporter are DENIED ──
      const subNopeProv = await env.http('POST', '/api/v1/chief/custom-bot', { body: { agentId: 'bot_sub_nope' } })
      assert.equal(subNopeProv.status, 200)
      const subDenied = await mcpCall(env, subNopeProv.body.token as string, 'todo_add', { text: '下级 Bot 越权' })
      assert.equal(subDenied.ok, false)
      assert.equal(subDenied.code, 'E_FORBIDDEN')

      const monProv = await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'bot_mon_ta_e2e' } })
      assert.equal(monProv.status, 200)
      const monDenied = await mcpCall(env, monProv.body.token as string, 'todo_add', { text: '监控员越权' })
      assert.equal(monDenied.ok, false)
      assert.equal(monDenied.code, 'E_TOOL_NOT_DECLARED')

      const repProv = await env.http('POST', '/api/v1/chief/reporter-bot', { body: { agentId: 'bot_rep_ta_e2e' } })
      assert.equal(repProv.status, 200)
      const repDenied = await mcpCall(env, repProv.body.token as string, 'todo_add', { text: '报告员越权' })
      assert.equal(repDenied.ok, false)
      assert.equal(repDenied.code, 'E_TOOL_NOT_DECLARED')

      // ── 6) Exact 4 unnumbered todos in-place backfill + acceptance auto-complete (titles, details & sibling todos untouched) ──
      const fourItems = [
        { text: '验收卡 markdown 与文档链接不渲染', slug: 'card-markdown-render', prio: 'high' },
        { text: '文件预览标签与返回会话状态', slug: 'inspector-preview-label', prio: 'medium' },
        { text: '返回会话保持上次界面', slug: 'session-return-state', prio: 'medium' },
        { text: '审批有更新要回复到原审批', slug: 'prompt-approval-update', prio: 'high' },
      ] as const
      const siblingOpenLine = `- [ ] 手机端收件箱首屏改为审批缩略卡片 [[${alpha.docPath}/mobile-inbox-redesign|详情]] @prio(medium)`
      const siblingDoneLine = `- [x] 已有完成待办 [[${alpha.docPath}/done-one|详情]] @prio(high) <!-- todo:td_existing_done by=agent -->`

      const alphaCur = await env.http('GET', `/api/v1/docs/${alpha.docPath}`)
      const seededBlock = [
        siblingDoneLine,
        ...fourItems.map((it) => `- [ ] ${it.text} [[${alpha.docPath}/${it.slug}|详情]] @prio(${it.prio})`),
        siblingOpenLine,
      ].join('\n')
      const seededBody = String(alphaCur.body.doc.body).replace(/(## 待办\s*\n)/, `$1${seededBlock}\n`)
      const seedWrites = [
        ...fourItems.map((it) => ({
          path: `${alpha.docPath}/${it.slug}`,
          body: `---\ntype: note\ncreated: 2026-12-02\n---\n# ${it.text}\n\n原始详情正文保持不变（${it.slug}）。\n`,
          base_revision: 0,
        })),
        { path: alpha.docPath, body: seededBody, base_revision: alphaCur.body.doc.revision },
      ]
      const seedCommit = await env.http('POST', '/api/v1/docs/commit', {
        body: { session: 'ui', lang: 'zh', description: 'seed 4 unnumbered todos', writes: seedWrites },
      })
      assert.equal(seedCommit.status, 200, JSON.stringify(seedCommit.body))

      const backfilledIds: string[] = []
      for (const it of fourItems) {
        const bf = await mcpCall(env, alphaTok, 'todo_add', { text: it.text })
        assert.equal(bf.ok, true, JSON.stringify(bf))
        assert.equal(bf.backfilled, true, `expected in-place backfill for ${it.text}`)
        assert.match(String(bf.todo_id), /^td_/)
        assert.equal(bf.detail_doc, `${alpha.docPath}/${it.slug}`)
        backfilledIds.push(bf.todo_id as string)
      }
      assert.equal(new Set(backfilledIds).size, 4, 'all 4 backfilled todos must have unique td_* IDs')

      // Verify zero duplicates, untouched sibling lines, untouched titles/links/prio, and untouched detail doc bodies
      const afterBackfillDoc = await env.http('GET', `/api/v1/docs/${alpha.docPath}`)
      const afterBackfillBody = String(afterBackfillDoc.body.doc.body)
      const afterLines = afterBackfillBody.split('\n')
      assert.ok(afterLines.includes(siblingOpenLine), 'untouched sibling open todo must remain byte-for-byte identical')
      assert.ok(afterLines.includes(siblingDoneLine), 'untouched sibling done todo must remain byte-for-byte identical')
      for (let i = 0; i < fourItems.length; i++) {
        const it = fourItems[i]!
        const id = backfilledIds[i]!
        const matches = afterLines.filter((l) => l.includes(it.text))
        assert.equal(matches.length, 1, `must not duplicate line for "${it.text}"`)
        assert.equal(
          matches[0],
          `- [ ] ${it.text} [[${alpha.docPath}/${it.slug}|详情]] @prio(${it.prio}) <!-- todo:${id} by=agent -->`,
        )
        const det = await env.http('GET', `/api/v1/docs/${alpha.docPath}/${it.slug}`)
        assert.equal(det.body.doc.body, `---\ntype: note\ncreated: 2026-12-02\n---\n# ${it.text}\n\n原始详情正文保持不变（${it.slug}）。\n`)
      }

      // Link first backfilled todo in review_request -> Accept -> verify `- [x]` and other 3 remain `- [ ]`
      const bfRev = await mcpCall(env, alphaTok, 'review_request', {
        title: '验收卡 markdown 与文档链接渲染',
        result: '已按补回编号关联并验收通过',
        todo: backfilledIds[0],
      })
      assert.equal(bfRev.ok, true, JSON.stringify(bfRev))
      assert.ok(bfRev.acceptance.docs.some((d: any) => d.path === `${alpha.docPath}/${fourItems[0].slug}`), 'detail doc should auto-attach')
      const bfAcc = await env.http('POST', `/api/v1/acceptances/${bfRev.acceptance_id}/decide`, {
        body: { action: 'accept' },
      })
      assert.equal(bfAcc.status, 200, JSON.stringify(bfAcc.body))
      assert.equal(bfAcc.body.completedTodos[0].todoId, backfilledIds[0])

      const finalDoc = await env.http('GET', `/api/v1/docs/${alpha.docPath}`)
      const finalLines = String(finalDoc.body.doc.body).split('\n')
      const firstFinal = finalLines.find((l) => l.includes(`todo:${backfilledIds[0]}`))!
      assert.match(firstFinal, /^- \[x\] 验收卡 markdown 与文档链接不渲染 /)
      for (let i = 1; i < fourItems.length; i++) {
        const otherLine = finalLines.find((l) => l.includes(`todo:${backfilledIds[i]}`))!
        assert.match(otherLine, /^- \[ \] /, `other backfilled todo ${i} must stay open`)
      }
      assert.ok(finalLines.includes(siblingOpenLine), 'sibling open todo must remain untouched after accept')

      dev1.close()
    } finally {
      await env.close()
    }
  })

  test('review_request files support stage_to_hub (offline-resilient & pinned), attachment_id, and >100 MiB warning', async () => {
    const env = await makeEnv()
    try {
      const p1 = await env.pairDevice('acc-stage-mac')
      const dev1 = new TestDevice(env, p1.token, 'acc-stage-mac')
      dev1.agents = [cliDecl('claude'), superDecl('chief', 'Anywhere')]
      wireDeviceHandlers(dev1, { nextBotId: () => 'bot_stage_1' })

      const installerBuf = Buffer.alloc(600_000)
      for (let i = 0; i < installerBuf.length; i++) installerBuf[i] = (i * 73 + 11) & 0xff
      dev1.handlers.set('node.file.stat', (params: any) => {
        if (params.path === '/dist/AnywhereAI-Stage.dmg') {
          return { path: params.path, kind: 'file', size: installerBuf.length, mtimeMs: 1_700_000_000_000, mimeType: 'application/x-apple-diskimage' }
        }
        if (params.path === '/dist/Oversized-120MB.dmg') {
          return { path: params.path, kind: 'file', size: 120 * 1024 * 1024, mtimeMs: 1_700_000_000_000, mimeType: 'application/x-apple-diskimage' }
        }
        throw Object.assign(new Error('not found'), { code: 'E_NOT_FOUND' })
      })
      dev1.handlers.set('node.file.read_chunk', (params: any) => {
        if (params.path !== '/dist/AnywhereAI-Stage.dmg') throw Object.assign(new Error('not found'), { code: 'E_NOT_FOUND' })
        const slice = installerBuf.subarray(params.offset, Math.min(installerBuf.length, params.offset + params.length))
        return {
          path: params.path,
          offset: params.offset,
          bytesRead: slice.length,
          size: installerBuf.length,
          mtimeMs: 1_700_000_000_000,
          eof: params.offset + slice.length >= installerBuf.length,
          contentBase64: slice.toString('base64'),
        }
      })
      await dev1.connect()

      const chiefToken = await pairChiefToken(env)
      const writeToken = (await env.pairDevice('acc-stage-writer', 'client', 'write')).token

      // Pre-upload a direct Hub attachment to attach via `attachment_id`
      const directPkg = Buffer.from('DIRECT-HUB-PKG-BYTES-1234567890', 'utf8')
      const upDirect = await fetch(`${env.base}/api/v1/attachments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${writeToken}`,
          'content-type': 'application/x-newton-compatible-pkg',
          'x-attachment-name': 'Helper.pkg',
        },
        body: directPkg,
      })
      assert.equal(upDirect.status, 201)
      const directAtt = ((await upDirect.json()) as { attachment: any }).attachment

      // Call review_request with: (1) stage_to_hub device installer, (2) direct attachment_id, (3) >100 MiB device file
      const res = await mcpCall(env, chiefToken, 'review_request', {
        title: 'macOS 安装包验收（含离线可用副本与超限提示）',
        result: '已打包桌面端安装包并缓存一份到 Hub',
        files: [
          { device_id: p1.deviceId, path: '/dist/AnywhereAI-Stage.dmg', title: 'macOS 安装包（Hub 副本）', stage_to_hub: true },
          { attachment_id: directAtt.id, title: '辅助安装器' },
          { device_id: p1.deviceId, path: '/dist/Oversized-120MB.dmg', title: '超大未压缩包' },
        ],
      })
      assert.equal(res.ok, true, JSON.stringify(res))
      assert.ok(Array.isArray(res.warnings) && res.warnings.some((w: string) => w.includes('100 MiB')), `expected >100 MiB warning, got ${JSON.stringify(res.warnings)}`)

      const inbox = await env.http('GET', '/api/v1/extraction/inbox')
      assert.equal(inbox.status, 200)
      const card = (inbox.body.acceptances as any[]).find((x) => x.id === res.acceptance_id)
      assert.ok(card)
      assert.equal(card.files.length, 3)

      const stagedFile = card.files[0]
      assert.ok(stagedFile.attachmentId, 'stage_to_hub must attach Hub attachmentId')
      assert.equal(stagedFile.size, installerBuf.length)
      assert.match(String(stagedFile.sha256), /^[0-9a-f]{64}$/)

      const directFile = card.files[1]
      assert.equal(directFile.attachmentId, directAtt.id)
      assert.equal(directFile.size, directPkg.length)

      const oversizedFile = card.files[2]
      assert.equal(oversizedFile.size, 120 * 1024 * 1024)
      assert.equal(oversizedFile.attachmentId, undefined)

      // Both staged & direct Hub attachments follow the unified 3-day retention policy (no hidden permanent exemption)
      for (const attId of [stagedFile.attachmentId, directAtt.id]) {
        const row = (await env.db.query<{ created_at: string | number; expires_at: string | number | null }>(
          `SELECT created_at, expires_at FROM attachments WHERE id=$1`,
          [attId],
        )).rows[0]
        assert.equal(Number(row?.expires_at), Number(row?.created_at) + 3 * 86_400_000, `attachment ${attId} must follow 3-day default retention`)
      }

      // Disconnect the source device -> staged Hub copy MUST still download intact via ticket!
      dev1.close()
      await waitFor(async () => {
        const dRes = await env.http('GET', '/api/v1/devices')
        const d = (dRes.body?.devices ?? []).find((x: any) => x.id === p1.deviceId)
        return Boolean(d && !d.online)
      }, 3000)

      const tick = await env.http('POST', '/api/v1/files/download-ticket', {
        body: { kind: 'attachment', attachmentId: stagedFile.attachmentId },
      })
      assert.equal(tick.status, 200, JSON.stringify(tick.body))
      const dl = await fetch(`${env.base}${tick.body.url}`)
      assert.equal(dl.status, 200)
      const gotBytes = Buffer.from(await dl.arrayBuffer())
      assert.equal(gotBytes.length, installerBuf.length)
      assert.equal(Buffer.compare(gotBytes, installerBuf), 0)
    } finally {
      await env.close()
    }
  })

  test('One-pending-acceptance-per-todo invariant: same-role & cross-role duplicate blocked with hint, in-place reply succeeds, unbound allowed, concurrent race safe, and re-opening after reject/accept works', async () => {
    const env = await makeEnv()
    try {
      let botSeq = 0
      const p1 = await env.pairDevice('mac-one-card-per-todo')
      const dev1 = new TestDevice(env, p1.token, 'mac-one-card-per-todo')
      dev1.agents = [cliDecl('claude'), superDecl('chief', 'Anywhere'), botDecl('bot_sub_dup', '专项助理')]
      wireDeviceHandlers(dev1, { nextBotId: () => `bot_onecard_${++botSeq}` })
      await dev1.connect()

      const cAlpha = await env.http('POST', '/api/v1/projects', {
        body: { deviceId: p1.deviceId, rootPath: '/work/onecard-alpha', name: 'OneCardAlpha', slug: 'onecard-alpha', enableBot: true, docMode: 'create_template', defaultAgentId: 'claude' },
      })
      assert.equal(cAlpha.status, 201, JSON.stringify(cAlpha.body))
      const alpha = cAlpha.body.project

      const chiefTok = await pairChiefToken(env)
      const provAlpha = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefTok,
        body: { agentId: alpha.botAgentId, projectId: alpha.id },
      })
      assert.equal(provAlpha.status, 200, JSON.stringify(provAlpha.body))
      const alphaTok = provAlpha.body.token as string

      // Seed 3 todos in Alpha project via Project Bot `todo_add`
      const t1Res = await mcpCall(env, alphaTok, 'todo_add', { text: '修复 404 与后台任务状态', prio: 'high', request_id: 'oc-td-1' })
      const t2Res = await mcpCall(env, alphaTok, 'todo_add', { text: '跨角色重复发卡防护', prio: 'medium', request_id: 'oc-td-2' })
      const t3Res = await mcpCall(env, alphaTok, 'todo_add', { text: '并发发卡竞态防护', prio: 'medium', request_id: 'oc-td-3' })
      assert.equal(t1Res.ok, true, JSON.stringify(t1Res))
      assert.equal(t2Res.ok, true, JSON.stringify(t2Res))
      assert.equal(t3Res.ok, true, JSON.stringify(t3Res))
      const td1 = t1Res.todo_id as string
      const td2 = t2Res.todo_id as string
      const td3 = t3Res.todo_id as string

      const countPendingCardsForTodo = async (todoId: string): Promise<number> => {
        const inbox = await env.http('GET', '/api/v1/extraction/inbox')
        assert.equal(inbox.status, 200)
        return (inbox.body.acceptances as any[]).filter(
          (a) => a.status === 'pending' && Array.isArray(a.todos) && a.todos.some((t: any) => t.todoId === todoId),
        ).length
      }

      // 1) Project Bot opens first acceptance card bound to td1 -> succeeds with explicit in-place update hint
      const first = await mcpCall(env, alphaTok, 'review_request', {
        title: '404 与后台任务修复（初版）',
        result: '已完成首版修复并跑通单测。',
        todo: td1,
        request_id: 'oc-rev-1',
      })
      assert.equal(first.ok, true, JSON.stringify(first))
      assert.equal(first.created, true)
      const acc1 = first.acceptance_id as string
      assert.ok(typeof first.hint === 'string' && first.hint.includes(`card="${acc1}"`), `expected update hint with card id, got: ${String(first.hint)}`)
      assert.equal(await countPendingCardsForTodo(td1), 1)

      // Idempotent replay with exact same request_id still succeeds (created=false), never spuriously conflicts
      const replay = await mcpCall(env, alphaTok, 'review_request', {
        title: '404 与后台任务修复（初版）',
        result: '已完成首版修复并跑通单测。',
        todo: td1,
        request_id: 'oc-rev-1',
      })
      assert.equal(replay.ok, true, JSON.stringify(replay))
      assert.equal(replay.created, false)
      assert.equal(replay.acceptance_id, acc1)
      assert.equal(await countPendingCardsForTodo(td1), 1)

      // 2) Same owner (Project Bot) calling review_request for td1 without `card` -> v4 A1 key normalization upserts acc1 in-place (ZERO duplicate card)!
      const dupSameRole = await mcpCall(env, alphaTok, 'review_request', {
        title: '404 与后台任务修复（最终版）',
        result: '补了一项边界修复，误开了第二张卡。',
        todo: td1,
        request_id: 'oc-rev-1-dup',
      })
      assert.equal(dupSameRole.ok, true, `v4 A1 same-owner duplicate must upsert in-place: ${JSON.stringify(dupSameRole)}`)
      assert.equal(dupSameRole.created, false)
      assert.equal(dupSameRole.upserted, true)
      assert.equal(dupSameRole.acceptance_id, acc1)
      assert.equal(await countPendingCardsForTodo(td1), 1, 'inbox must still contain strictly 1 pending card for td1')

      // 3) Project Bot explicitly replies/updates acc1 in place -> succeeds, still 1 card in inbox
      const updated = await mcpCall(env, alphaTok, 'review_request', {
        card: acc1,
        reply: '已按最终版补全边界修复，请在这张原卡上直接验收。',
        result: '最终版已完成修复并通过全部回归。',
        todo: td1, // passing the same todo on its own card is allowed
      })
      assert.equal(updated.ok, true, JSON.stringify(updated))
      assert.equal(updated.updated, true)
      assert.equal(updated.acceptance_id, acc1)
      assert.ok(updated.acceptance.replies.length >= 1)
      assert.match(updated.acceptance.summary, /最终版/)
      assert.equal(await countPendingCardsForTodo(td1), 1)

      // 4) Cross-role conflict (Project Bot owns acc1 on td1 -> Chief tries to open a new card for td1 -> E_CONFLICT, single-owner enforces can_update_existing=false!)
      const chiefDup = await mcpCall(env, chiefTok, 'review_request', {
        title: '总管误重复发 td1 验收卡',
        result: '不应生成第二张卡',
        todo: td1,
        request_id: 'oc-chief-dup-td1',
      })
      assert.equal(chiefDup.ok, false, JSON.stringify(chiefDup))
      assert.equal(chiefDup.code, 'E_CONFLICT')
      assert.equal(chiefDup.details?.existing_card_id, acc1)
      assert.equal(chiefDup.details?.existing_owner_agent_id, alpha.botAgentId)
      assert.equal(chiefDup.details?.can_update_existing, false)
      assert.equal(await countPendingCardsForTodo(td1), 1)

      // 5) Cross-role conflict reverse direction (Chief owns acc2 on td2 -> Project Bot & Custom Subordinate Bot both blocked with E_CONFLICT!)
      const chiefCard = await mcpCall(env, chiefTok, 'review_request', {
        title: '总管发起的 td2 验收卡',
        result: '已完成并请验收',
        todo: td2,
        request_id: 'oc-chief-td2',
      })
      assert.equal(chiefCard.ok, true, JSON.stringify(chiefCard))
      const acc2 = chiefCard.acceptance_id as string
      assert.equal(await countPendingCardsForTodo(td2), 1)

      const botDupTd2 = await mcpCall(env, alphaTok, 'review_request', {
        title: '项目管家重复发 td2 验收卡',
        result: '不应生成第二张卡',
        todo: td2,
        request_id: 'oc-bot-dup-td2',
      })
      assert.equal(botDupTd2.ok, false, JSON.stringify(botDupTd2))
      assert.equal(botDupTd2.code, 'E_CONFLICT')
      assert.equal(botDupTd2.details?.existing_card_id, acc2)
      assert.equal(botDupTd2.details?.existing_owner_agent_id, null)
      assert.equal(botDupTd2.details?.can_update_existing, false, 'Project Bot cannot mutate Chief-owned card directly')
      assert.match(String(botDupTd2.hint), /原发起方|原卡/)

      const subDupProv = await env.http('POST', '/api/v1/chief/custom-bot', { body: { agentId: 'bot_sub_dup' } })
      assert.equal(subDupProv.status, 200)
      const subDupTd2 = await mcpCall(
        env,
        subDupProv.body.token as string,
        'review_request',
        { title: '下级 Bot 重复发 td2 验收卡', result: '不应生成第二张卡', todo: td2, request_id: 'oc-sub-dup-td2' },
      )
      assert.equal(subDupTd2.ok, false, JSON.stringify(subDupTd2))
      assert.equal(subDupTd2.code, 'E_CONFLICT')
      assert.equal(subDupTd2.details?.existing_card_id, acc2)
      assert.equal(await countPendingCardsForTodo(td2), 1)

      // 6) Unbound acceptance cards remain allowed (no hard block), while trying to bind an already-pending todo via update mode is blocked
      const unbound = await mcpCall(env, alphaTok, 'review_request', {
        title: '无对应待办的临时交付',
        result: '确实没有待办，允许直接发验收卡。',
        request_id: 'oc-unbound-1',
      })
      assert.equal(unbound.ok, true, JSON.stringify(unbound))
      assert.equal(unbound.created, true)
      assert.equal(unbound.warnings, undefined)
      assert.match(String(unbound.hint), /未绑定待办/)
      const accUnbound = unbound.acceptance_id as string

      const bypassViaUpdate = await mcpCall(env, alphaTok, 'review_request', {
        card: accUnbound,
        reply: '试图把已绑在 acc1 的 td1 再绑到另一张未结卡',
        todo: td1,
      })
      assert.equal(bypassViaUpdate.ok, false, JSON.stringify(bypassViaUpdate))
      assert.equal(bypassViaUpdate.code, 'E_CONFLICT')
      assert.equal(bypassViaUpdate.details?.existing_card_id, acc1)
      assert.equal(await countPendingCardsForTodo(td1), 1)

      // 7) Concurrent cross-role race on td3: strictly 1 succeeds and 1 gets E_CONFLICT pointing to the winner!
      const [raceBot, raceChief] = await Promise.all([
        mcpCall(env, alphaTok, 'review_request', { title: '并发卡-管家', result: '管家发卡', todo: td3, request_id: 'oc-race-bot' }),
        mcpCall(env, chiefTok, 'review_request', { title: '并发卡-总管', result: '总管发卡', todo: td3, request_id: 'oc-race-chief' }),
      ])
      const raceWinners = [raceBot, raceChief].filter((r) => r.ok === true)
      const raceLosers = [raceBot, raceChief].filter((r) => r.ok === false)
      assert.equal(raceWinners.length, 1, `expected strictly 1 winner, got ${JSON.stringify([raceBot, raceChief])}`)
      assert.equal(raceLosers.length, 1)
      assert.equal(raceLosers[0]!.code, 'E_CONFLICT')
      assert.equal(raceLosers[0]!.details?.existing_card_id, raceWinners[0]!.acceptance_id)
      assert.equal(await countPendingCardsForTodo(td3), 1)

      // 8) Exception after closed: rejecting acc1 leaves historical acc1 intact (`rejected`) AND allows opening a new card for td1!
      const rejAcc1 = await env.http('POST', `/api/v1/acceptances/${acc1}/decide`, {
        body: { action: 'reject', reason: '还需要补一条边界场景' },
      })
      assert.equal(rejAcc1.status, 200, JSON.stringify(rejAcc1.body))
      assert.equal(await countPendingCardsForTodo(td1), 0)

      const reopenAfterReject = await mcpCall(env, alphaTok, 'review_request', {
        title: '404 与后台任务修复（驳回后重提）',
        result: '已按驳回意见补齐边界场景并重测通过。',
        todo: td1,
        request_id: 'oc-rev-1-v2',
      })
      assert.equal(reopenAfterReject.ok, true, JSON.stringify(reopenAfterReject))
      assert.equal(reopenAfterReject.created, true)
      const acc1V2 = reopenAfterReject.acceptance_id as string
      assert.notEqual(acc1V2, acc1)
      assert.equal(await countPendingCardsForTodo(td1), 1)

      // Accept acc1V2 -> td1 auto-flips to `- [x]`, while historical acc1 stays `rejected` & acc1V2 stays `accepted`
      const acceptV2 = await env.http('POST', `/api/v1/acceptances/${acc1V2}/decide`, {
        body: { action: 'accept', note: '通过' },
      })
      assert.equal(acceptV2.status, 200, JSON.stringify(acceptV2.body))
      assert.equal(acceptV2.body.completedTodos[0].todoId, td1)

      const histRows = (await env.db.query<{ id: string; status: string }>(
        `SELECT id, status FROM acceptances WHERE id = ANY($1::text[]) ORDER BY created_at ASC`,
        [[acc1, acc1V2]],
      )).rows
      assert.deepEqual(histRows, [
        { id: acc1, status: 'rejected' },
        { id: acc1V2, status: 'accepted' },
      ])

      // Subsequent follow-up work opens a new card bound to a fresh todo cleanly
      const t4Res = await mcpCall(env, alphaTok, 'todo_add', { text: '404 验收通过后的新后续需求', prio: 'low', request_id: 'oc-td-4' })
      assert.equal(t4Res.ok, true)
      const followupCard = await mcpCall(env, alphaTok, 'review_request', {
        title: '后续新增功能验收',
        result: '已完成并绑定新待办。',
        todo: t4Res.todo_id,
        request_id: 'oc-rev-4',
      })
      assert.equal(followupCard.ok, true, JSON.stringify(followupCard))
      assert.equal(followupCard.created, true)

      dev1.close()
    } finally {
      await env.close()
    }
  })
})
