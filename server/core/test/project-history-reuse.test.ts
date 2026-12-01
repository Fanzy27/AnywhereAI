/**
 * Project Bot historical session keyword search & exploration-summary reuse tests:
 *  - Different-topic, same-code-chain tasks match historical sessions via `files_touched` and turn content
 *    (even when titles share zero words) through `project_sessions(query=...)` and `agent_digest(topic=...)`.
 *  - Private sessions never leak into search or reused exploration context.
 *  - `project_dispatch` surfaces related historical exploration summaries (with continue hints) to the Project Bot.
 *  - Project Bot prefers continuing a suitable live session; when opening a new session, exploration summaries
 *    (files touched + conclusions) are attached (auto-enriched or via `reuse_sessions`) without duplicating
 *    context the Project Bot already curated.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, type Env } from './helpers.ts'
import { extractSearchKeywords } from '../src/projects/related-sessions.ts'

const decl = (id: string, kind: string, name: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind,
  name,
  capabilities: {
    ...(nodeHello().agents[0] as any).capabilities,
    steer: id === 'claude' || id === 'codex',
    fork: id === 'claude' ? 'native' : 'none',
    ask: id === 'claude' ? ['fork', 'digest'] : ['digest'],
  },
})

let env: Env
let dev: TestDevice
let deviceId: string
let projectId: string
let botSessionId: string
let botToken: string
const delivered: Array<{ sessionId: string; text: string }> = []
let seqCounter = 0

async function seedSessionWithDigest(opts: {
  id: string
  agentId: string
  title: string
  state: 'idle' | 'running' | 'archived'
  privacy?: 'normal' | 'private'
  query: string
  reply: string
  files: string[]
  lastAt: number
}): Promise<void> {
  await env.db.query(
    `INSERT INTO sessions(id, device_id, agent_id, project_id, title, cwd, state, writes, kind, worker, privacy, started_by, turn_count, created_at, last_at)
     VALUES ($1,$2,$3,$4,$5,'/work/anywhereai',$6,true,'normal',false,$7,'chief',1,$8,$8)`,
    [opts.id, deviceId, opts.agentId, projectId, opts.title, opts.state, opts.privacy ?? 'normal', opts.lastAt],
  )
  await env.hub.digest.push(deviceId, {
    entries: [{
      sessionId: opts.id,
      turn: 1,
      queryOrigin: 'chief',
      queryText: opts.query,
      replyText: opts.reply,
      replyLen: opts.reply.length,
      replyTruncated: false,
      outcome: 'done',
      filesTouched: { paths: opts.files, total: opts.files.length },
      toolsUsed: { read: 4, edit: 2 },
      startedAt: opts.lastAt - 60_000,
      endedAt: opts.lastAt,
    }],
  })
}

async function callMcp(token: string | null, name: string, args: Record<string, unknown>): Promise<any> {
  const principal = token === null
    ? ({ kind: 'admin' } as const)
    : await env.auth.authenticate(token, '127.0.0.1', { allowAgent: true })
  return env.core.chief.router.call(name, args, principal)
}

before(async () => {
  env = await makeEnv()
  const pair = await env.pairDevice('dev-host')
  deviceId = pair.deviceId
  dev = new TestDevice(env, pair.token, 'dev-host')
  dev.agents = [
    decl('chief', 'super', 'Anywhere'),
    decl('pbot_anywhere', 'server-bot', 'AnywhereAI 管家'),
    decl('claude', 'cli', 'Claude Code'),
    decl('codex', 'cli', 'Codex'),
  ]
  dev.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.agent.catalog', (p: any) => ({
    catalog: { agentId: p.agentId, models: [], canSwitch: false, source: 'static' },
  }))
  dev.handlers.set('node.session.open', (p: any) => ({
    session: {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      cwd: p.cwd ?? '/work/anywhereai',
      state: 'idle',
      startedBy: p.startedBy ?? 'chief',
      writes: Boolean(p.writes),
      permissionMode: p.permissionMode ?? 'full',
    },
  }))
  dev.handlers.set('node.session.send', (p: any) => {
    delivered.push({ sessionId: p.sessionId, text: p.text })
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  await dev.connect()

  // Set device tier to full so Project Bot can dispatch
  await env.http('PATCH', `/api/v1/devices/${deviceId}/permissions`, { body: { defaultTier: 'full' } })

  // Create managed project + Project Bot session & token
  const created = await env.core.projects.create({
    name: 'AnywhereAI',
    slug: 'anywhereai',
    deviceId,
    rootPath: '/work/anywhereai',
    defaultAgentId: 'claude',
    autonomyMode: 'auto_low_risk',
  }, { kind: 'admin' })
  projectId = created.project.id
  botSessionId = 'ses_pbot_anywhere'
  const now = Date.now()
  await env.db.query(
    `INSERT INTO sessions(id, device_id, agent_id, project_id, title, cwd, state, writes, kind, worker, privacy, started_by, turn_count, created_at, last_at)
     VALUES ($1,$2,'pbot_anywhere',$3,'AnywhereAI 管家','/work/anywhereai','idle',true,'normal',false,'normal','chief',0,$4,$4)`,
    [botSessionId, deviceId, projectId, now],
  )
  await env.db.query(
    `UPDATE projects SET bot_agent_id='pbot_anywhere', bot_device_id=$2, bot_session_id=$3 WHERE id=$1`,
    [projectId, deviceId, botSessionId],
  )
  const prov = await env.http('POST', '/api/v1/chief/project-bot', {
    body: { agentId: 'pbot_anywhere', projectId },
  })
  assert.equal(prov.status, 200, JSON.stringify(prov.body))
  botToken = prov.body.token as string

  // Seed historical sessions:
  // 1) Live idle session on a DIFFERENT topic ("日报生成后没有转告排查"), touching the chief_wakes / proactivity chain
  await seedSessionWithDigest({
    id: 'ses_daily_quiet',
    agentId: 'claude',
    title: '日报生成后没有转告排查',
    state: 'idle',
    query: '排查 11-30 日报写进日记后没有转告到助手的原因',
    reply: '根因确认：ChiefWakes.claim() 与 enqueueWithResult() 在静默时段调用 ProactivitySettings.deferForQuiet()，将 priority<80 的唤醒推迟到次日 07:30；此外 maxModelTurnsPerDay 也会拦截非豁免唤醒。已修复 report_handoff 豁免与状态关联查询。',
    files: [
      'server/core/src/chief/wakes.ts',
      'server/core/src/chief/proactivity.ts',
      'server/core/src/reports/runner.ts',
    ],
    lastAt: now - 30 * 60_000,
  })

  // 2) Archived session touching wakes.ts & routes.ts (context-only reuse)
  await seedSessionWithDigest({
    id: 'ses_archived_retry',
    agentId: 'claude',
    title: '通知设置页唤醒重试报错 403',
    state: 'archived',
    query: '修复通知设置页点击重试唤醒返回 403 且重发后立刻再次失败的问题',
    reply: '定位到 /api/v1/chief/wakes/:id/retry 误用了 chiefAuth，且 ChiefWakes.retry() 未延长 expires_at 也未设置 retryBaseAttempts 刷新 5 次重试预算。',
    files: [
      'server/core/src/chief/routes.ts',
      'server/core/src/chief/wakes.ts',
    ],
    lastAt: now - 120 * 60_000,
  })

  // 3) Private session touching wakes.ts (must NEVER leak)
  await seedSessionWithDigest({
    id: 'ses_private_wakes',
    agentId: 'claude',
    title: '私密密钥轮换',
    state: 'idle',
    privacy: 'private',
    query: '检查 wakes.ts 里的私密令牌',
    reply: '绝不能泄露的私密结论 SECRET_TOKEN_XYZ',
    files: ['server/core/src/chief/wakes.ts'],
    lastAt: now - 10 * 60_000,
  })

  // 4) Unrelated UI CSS session (should not match wakes/proactivity query)
  await seedSessionWithDigest({
    id: 'ses_ui_css',
    agentId: 'claude',
    title: '调整侧边栏暗色配色',
    state: 'idle',
    query: '优化深色模式侧边栏边框对比度',
    reply: '已更新 base.css 主题变量并检查对比度。',
    files: ['web/src/styles/base.css'],
    lastAt: now - 5 * 60_000,
  })
})

after(async () => {
  dev.close()
  await env.close()
})

test('extractSearchKeywords parses filenames, code symbols, and Chinese domain terms without filler noise', () => {
  const kws = extractSearchKeywords({ query: '帮我优化日历提醒唤醒的退避策略，涉及 server/core/src/chief/wakes.ts 和 deferForQuiet' })
  assert.ok(kws.includes('wakes.ts'))
  assert.ok(kws.includes('wakes'))
  assert.ok(kws.includes('deferforquiet'))
  assert.ok(kws.includes('chief'))
  assert.ok(!kws.includes('帮我'))
})

test('different-topic same-chain task matches historical sessions via project_sessions(query) & agent_digest(topic) without leaking private sessions', async () => {
  // New task has a DIFFERENT topic ("给日历提醒唤醒加指数退避和跳过统计"), sharing the same wakes.ts / deferForQuiet chain.
  const searchRes = await callMcp(botToken, 'project_sessions', {
    query: '日历提醒唤醒 wakes.ts deferForQuiet',
    include_archived: true,
    limit: 5,
  })
  assert.ok(Array.isArray(searchRes.sessions), JSON.stringify(searchRes))
  const ids = searchRes.sessions.map((s: any) => s.id)
  assert.ok(ids.includes('ses_daily_quiet'), `expected live session ses_daily_quiet in ${JSON.stringify(ids)}`)
  assert.ok(ids.includes('ses_archived_retry'), `expected archived session ses_archived_retry in ${JSON.stringify(ids)}`)
  assert.ok(!ids.includes('ses_private_wakes'), 'private session must NEVER be returned or leaked')
  assert.ok(!ids.includes('ses_ui_css'), 'unrelated CSS session must not match wakes/deferForQuiet query')

  const liveHit = searchRes.sessions.find((s: any) => s.id === 'ses_daily_quiet')
  assert.equal(liveHit.recommended_action, 'continue_session', 'live compatible session on same code chain should be recommended to continue')
  assert.ok(liveHit.matched_in.includes('files_touched'))
  assert.ok(liveHit.files_touched.includes('server/core/src/chief/wakes.ts'))
  assert.ok(liveHit.key_conclusions.some((c: string) => c.includes('deferForQuiet')))
  assert.ok(liveHit.exploration_summary.includes('碰过的文件'))
  assert.ok(liveHit.exploration_summary.includes('已有结论'))

  const archivedHit = searchRes.sessions.find((s: any) => s.id === 'ses_archived_retry')
  assert.equal(archivedHit.recommended_action, 'reuse_context_in_new', 'archived session must be context-only, never recommended to resume')
  assert.ok(archivedHit.files_touched.includes('server/core/src/chief/routes.ts'))
  assert.ok(typeof searchRes.reusable_context === 'string' && searchRes.reusable_context.includes('ses_daily_quiet'))

  // agent_digest(topic="wakes.ts") also finds ses_daily_quiet via files_touched indexing
  const digestHit = await callMcp(botToken, 'agent_digest', { topic: 'wakes.ts' })
  const dIds = digestHit.items.map((it: any) => it.head.session_id)
  assert.ok(dIds.includes('ses_daily_quiet'), `agent_digest(topic="wakes.ts") should match by files_touched, got ${JSON.stringify(dIds)}`)
  assert.ok(!dIds.includes('ses_private_wakes'))
})

test('project_dispatch surfaces different-topic same-chain exploration summaries to Project Bot', async () => {
  const beforeLen = delivered.length
  const disp = await callMcp(null, 'project_dispatch', {
    project: projectId,
    goal: '给日历提醒唤醒增加指数退避与跳过原因统计',
    context: '核心链路在 wakes.ts 和 proactivity.ts 的静默期调度',
    request_id: `req_disp_${String(++seqCounter)}`,
  })
  assert.equal(disp.ok, true, JSON.stringify(disp))
  assert.ok(Array.isArray(disp.related_sessions) && disp.related_sessions.length >= 1)
  assert.equal(disp.related_sessions[0].id, 'ses_daily_quiet')

  const botMsg = delivered.slice(beforeLen).find((m) => m.sessionId === botSessionId)
  assert.ok(botMsg, 'project_dispatch must deliver message to Project Bot')
  assert.ok(botMsg.text.includes('【相关历史探索摘要'), 'dispatched task must surface related historical exploration summary')
  assert.ok(botMsg.text.includes('不要预设实施步骤、分析口径或产出文件清单，具体做法由执行 Agent 自行判断'), 'project_dispatch must reinforce manager role boundary')
  assert.ok(botMsg.text.includes('仅作参考，不限制执行 Agent 自行决定做法'), 'related exploration hint must stay non-prescriptive')
  assert.ok(botMsg.text.includes('ses_daily_quiet'))
  assert.ok(botMsg.text.includes('server/core/src/chief/wakes.ts'))
  assert.ok(botMsg.text.includes('deferForQuiet'))
  assert.ok(botMsg.text.includes('可优先续话'))

  // Verify MCP tool descriptions for agent_send & project_dispatch align on the role boundary
  const tools = env.core.chief.router.list()
  const sendDesc = tools.find((t) => t.name === 'agent_send')?.description ?? ''
  const dispDesc = tools.find((t) => t.name === 'project_dispatch')?.description ?? ''
  assert.match(sendDesc, /do NOT prescribe implementation steps, analysis methodology, or output file lists/)
  assert.match(sendDesc, /let the executing agent decide how to execute/)
  assert.match(dispDesc, /do NOT invent detailed acceptance criteria \(`done_when`\), implementation steps, analysis methodology, or output file lists/)
  assert.match(dispDesc, /let the executing agent decide how to execute/)
})

test('Project Bot prefers continuing suitable session; when opening a new session, dispatch context carries exploration summaries without duplication', async () => {
  // 1) Preferred path: Project Bot continues the suitable live session ses_daily_quiet directly
  const beforeCont = delivered.length
  const contRes = await callMcp(botToken, 'agent_send', {
    session: 'ses_daily_quiet',
    message: '承接你在 wakes.ts 和 proactivity.ts 里的排查结论，现在给日历提醒唤醒增加指数退避与跳过原因统计。',
    request_id: `req_cont_${String(++seqCounter)}`,
  })
  assert.equal(contRes.session_id, 'ses_daily_quiet')
  assert.equal(contRes.new_session, false, 'continuing existing suitable session must not open a new session')
  assert.equal(delivered.slice(beforeCont).at(-1)?.sessionId, 'ses_daily_quiet')

  // 2) New-session path (e.g. routing to codex, so claude session cannot be directly resumed):
  //    Even if Project Bot omits exploration summary in raw message, routing layer auto-enriches files_touched + conclusions!
  const beforeNew1 = delivered.length
  const newAuto = await callMcp(botToken, 'agent_send', {
    session: 'new',
    agent: 'codex',
    title: '日历提醒唤醒退避与跳过统计',
    message: '请给日历提醒唤醒增加退避与跳过原因统计，重点关注 wakes.ts 和 proactivity.ts 的 deferForQuiet 链路。',
    request_id: `req_new_auto_${String(++seqCounter)}`,
  })
  assert.equal(newAuto.new_session, true, JSON.stringify(newAuto))
  assert.equal(newAuto.context_attached, true, JSON.stringify(newAuto))
  assert.ok(Array.isArray(newAuto.reused_context_sessions) && newAuto.reused_context_sessions.some((s: any) => s.id === 'ses_daily_quiet'))
  const sentAuto = delivered.slice(beforeNew1).find((m) => m.sessionId === newAuto.session_id)
  assert.ok(sentAuto)
  assert.ok(sentAuto.text.includes('【项目历史相关探索摘要'), 'new session dispatch must carry historical exploration block')
  assert.ok(sentAuto.text.includes('server/core/src/chief/wakes.ts'), 'must include files touched')
  assert.ok(sentAuto.text.includes('deferForQuiet'), 'must include prior conclusion')
  assert.ok(!sentAuto.text.includes('SECRET_TOKEN_XYZ'), 'must never leak private session content')

  // 3) New-session path when Project Bot ALREADY pasted curated exploration summary: must NOT duplicate!
  const beforeNew2 = delivered.length
  const curatedMsg = '目标：优化日历提醒唤醒。\n\n相关历史探索摘要：参考会话 ses_daily_quiet，已碰过 server/core/src/chief/wakes.ts，结论是 deferForQuiet 会推迟 priority<80 唤醒。'
  const newCurated = await callMcp(botToken, 'agent_send', {
    session: 'new',
    agent: 'codex',
    title: '日历提醒唤醒退避（人工整理摘要）',
    message: curatedMsg,
    request_id: `req_new_curated_${String(++seqCounter)}`,
  })
  assert.equal(newCurated.new_session, true)
  assert.equal(newCurated.context_attached, false, 'must not duplicate exploration block when Project Bot already included it')
  const sentCurated = delivered.slice(beforeNew2).find((m) => m.sessionId === newCurated.session_id)
  assert.equal(sentCurated?.text, curatedMsg)

  // 4) Explicit reuse_sessions attaches archived session context (files + conclusions)
  const beforeNew3 = delivered.length
  const newExplicit = await callMcp(botToken, 'agent_send', {
    session: 'new',
    agent: 'codex',
    title: '扩展唤醒管理接口',
    message: '给唤醒管理接口增加批量重试能力。',
    reuse_sessions: ['ses_archived_retry'],
    request_id: `req_new_explicit_${String(++seqCounter)}`,
  })
  assert.equal(newExplicit.context_attached, true)
  const sentExplicit = delivered.slice(beforeNew3).find((m) => m.sessionId === newExplicit.session_id)
  assert.ok(sentExplicit?.text.includes('server/core/src/chief/routes.ts'))
  assert.ok(sentExplicit?.text.includes('retryBaseAttempts'))
})
