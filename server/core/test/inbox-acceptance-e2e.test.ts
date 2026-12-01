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
        docs: ['projects/alpha', 'sealed/should-not-leak'],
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
      assert.deepEqual(card.docs.map((d: any) => d.path), ['projects/alpha'], 'sealed/ doc must be stripped')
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

      // 2) Custom Super Agent Bot (via x-anywhere-bot-id header) calls review_request
      const customRev = await mcpCall(
        env,
        chiefToken,
        'review_request',
        {
          title: '测试环境缓存清理与预热完成',
          context: '排查到旧缓存导致配置未生效，已清理并重新预热。',
          criteria: ['缓存命中率恢复正常'],
          result: '已清理完毕，接口响应时间回到 40ms 以内。',
        },
        { 'x-anywhere-bot-id': 'bot_custom_ops' },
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
      const gate2Acc = (inboxGate2.body.acceptances as any[]).find((a) => a.proposalId === propId)
      assert.ok(gate2Acc, 'Gate-2 acceptance card must be created by sweepAcceptances')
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
})
