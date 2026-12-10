/**
 * Unit + real end-to-end tests for user-initiated execution Agent turn reporting inside Projects (`user_turn_report`).
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, nodeHello, TestDevice, waitFor, stopShared, type Env } from './helpers.ts'
import { AnywhereBridge } from '../../../agents/src/bridge.ts'
import { resolveConfig } from '../../../agents/src/config.ts'
import { StaticChiefLocator } from '../../../agents/src/locator.ts'
import {
  flushDebouncedUserTurnReports,
  formatOutcomeLabel,
  summarizeUserTurnQuery,
  summarizeUserTurnReply,
  USER_TURN_REPLY_MAX_CHARS,
} from '../src/chief/user-turn-report.ts'

type ProjectorClass = new (emit: (draft: Record<string, unknown>) => void) => {
  event(ev: Record<string, unknown>): void
}
const { DshProjector } = (await import('../../../agents/runtime/projector.mjs' as string)) as {
  DshProjector: ProjectorClass
}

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

async function pairChiefToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: {
        id: 'chief-host-' + Math.random().toString(36).slice(2, 6),
        name: 'chief',
        platform: 'linux',
        os: { name: 'linux' },
        app: { name: 'test', version: '0' },
      },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}

async function mcpCall(env: Env, token: string | null, name: string, args: Record<string, unknown> = {}) {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return res.body.result.structuredContent as Record<string, any>
}

function wireHostDevice(device: TestDevice, opts: { nextBotId?: () => string } = {}) {
  const sessions = new Map<string, Record<string, unknown>>()
  const sends: Array<Record<string, any>> = []
  const stops: Array<Record<string, any>> = []
  let botSeq = 0

  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => {
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes,
      ...(p.cwd ? { cwd: p.cwd } : {}),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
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
  device.handlers.set('node.bot.create', (p: any) => {
    botSeq += 1
    const id = opts.nextBotId ? opts.nextBotId() : `bot_${botSeq}`
    const a = botDecl(id, p.name)
    device.agents = [...(device.agents ?? []), a]
    return { agent: a }
  })
  device.handlers.set('node.bot.delete', (p: any) => {
    device.agents = (device.agents ?? []).filter((a: any) => a.id !== p.agentId)
    return { deleted: true }
  })
  return { sessions, sends, stops }
}

let globalSeq = 0
async function emitTurn(
  dev: TestDevice,
  sessionId: string,
  opts: {
    query?: string
    reply?: string
    inputId?: string
    origin?: { kind: 'user' } | { kind: 'automation'; source?: string } | { kind: 'notification' } | null
    outcome?: { kind: 'completed' } | { kind: 'aborted' } | { kind: 'failed'; failure?: string; reason?: string }
    toolCallBeforeEnd?: { tool: string; filePath?: string }
    at?: number
    exitWithoutTurnEnd?: { code: number }
  } = {},
) {
  const baseAt = opts.at ?? Date.now()
  const nextSeq = () => ++globalSeq
  const events: any[] = []
  if (opts.query !== undefined) {
    events.push({
      sessionId,
      agentPath: [],
      receivedAt: baseAt,
      source: { streamId: 'utr_' + sessionId, seq: nextSeq(), index: 0 },
      kind: 'user_message',
      input: opts.query,
      evidence: 'acknowledged',
      ...(opts.inputId ? { inputId: opts.inputId } : {}),
      ...(opts.origin !== null && opts.origin !== undefined ? { origin: opts.origin } : {}),
    })
  }
  events.push({
    sessionId,
    agentPath: [],
    receivedAt: baseAt + 10,
    source: { streamId: 'utr_' + sessionId, seq: nextSeq(), index: 0 },
    kind: 'turn_started',
  })
  if (opts.toolCallBeforeEnd) {
    const callId = 'call_' + String(globalSeq)
    events.push({
      sessionId,
      agentPath: [],
      receivedAt: baseAt + 20,
      source: { streamId: 'utr_' + sessionId, seq: nextSeq(), index: 0 },
      kind: 'tool_call_started',
      callId,
      tool: opts.toolCallBeforeEnd.tool,
      toolName: opts.toolCallBeforeEnd.tool,
      ...(opts.toolCallBeforeEnd.filePath
        ? { toolKind: 'edit', locations: [{ path: opts.toolCallBeforeEnd.filePath }] }
        : { toolKind: 'run' }),
    })
  }
  if (opts.reply !== undefined && opts.reply !== '') {
    const msgSeq = nextSeq()
    events.push({
      sessionId,
      agentPath: [],
      receivedAt: baseAt + 30,
      source: { streamId: 'utr_' + sessionId, seq: msgSeq, index: 0 },
      kind: 'text_delta',
      messageId: 'm_' + String(msgSeq),
      text: opts.reply,
    })
  }
  if (opts.exitWithoutTurnEnd) {
    events.push({
      sessionId,
      agentPath: [],
      receivedAt: baseAt + 40,
      source: { streamId: 'utr_' + sessionId, seq: nextSeq(), index: 0 },
      kind: 'exited',
      code: opts.exitWithoutTurnEnd.code,
    })
  } else {
    events.push({
      sessionId,
      agentPath: [],
      receivedAt: baseAt + 40,
      source: { streamId: 'utr_' + sessionId, seq: nextSeq(), index: 0 },
      kind: 'turn_ended',
      outcome: opts.outcome ?? { kind: 'completed' },
    })
  }
  await dev.append(sessionId, events)
}

describe('user-turn-report unit tests', () => {
  test('summarizeUserTurnReply keeps short replies verbatim and truncates long replies while preserving key conclusions', () => {
    const short = summarizeUserTurnReply('已排查完成，根因是超时配置过短，已修复并通过测试。')
    assert.equal(short.truncated, false)
    assert.equal(short.text, '已排查完成，根因是超时配置过短，已修复并通过测试。')

    assert.equal(summarizeUserTurnReply('(no text reply)').text, '(无文本回复)')

    // Long reply with huge fenced code block, explicit "## 结论" section, and verbose trailing appendix
    const bigCode = '```ts\n' + 'const line = "verbose implementation dump";\n'.repeat(80) + '```'
    const verboseAppendix = '## 附录：完整改动明细\n' + '- 文件 src/module/file_extra.ts 改动说明详情内容。'.repeat(60)
    const longStructured = [
      '我检查了连接池与重试逻辑，先复现了超时报错。',
      bigCode,
      '## 结论',
      '根因是 pool.ts 第 88 行异常路径未调用 client.release()，导致高并发下连接池耗尽；已用 try/finally 修复并跑通 42 个集成测试。',
      verboseAppendix,
    ].join('\n\n')
    const structured = summarizeUserTurnReply(longStructured)
    assert.equal(structured.truncated, true)
    assert.ok(structured.text.length <= USER_TURN_REPLY_MAX_CHARS, `expected <= ${USER_TURN_REPLY_MAX_CHARS}, got ${structured.text.length}`)
    assert.equal(structured.totalLen, longStructured.length)
    assert.match(structured.text, /连接池与重试逻辑/, 'must preserve opening context')
    assert.match(structured.text, /pool\.ts 第 88 行.*42 个集成测试/, 'must preserve explicit conclusion section over trailing appendix')
    assert.doesNotMatch(structured.text, /verbose implementation dump/, 'must not dump raw bulky code blocks')

    // Long plain prose reply without headings -> head+tail keeps closing conclusion
    const longPlain =
      '首先梳理了整个发布流水线的配置与缓存命中率。' +
      '中间排查步骤记录了大量构建日志与依赖版本比对细节。'.repeat(70) +
      '最终确认只需把缓存键加上 Node 大版本号即可解决，验证构建耗时从 8 分钟降到 1.5 分钟。'
    const plain = summarizeUserTurnReply(longPlain)
    assert.equal(plain.truncated, true)
    assert.ok(plain.text.length <= USER_TURN_REPLY_MAX_CHARS)
    assert.match(plain.text, /发布流水线/)
    assert.match(plain.text, /从 8 分钟降到 1\.5 分钟/, 'must preserve closing conclusion in plain long reply')
  })

  test('summarizeUserTurnQuery and formatOutcomeLabel format edge cases cleanly', () => {
    assert.equal(summarizeUserTurnQuery(''), '(无文字提问)')
    assert.equal(summarizeUserTurnQuery('简短问题'), '简短问题')
    const longQ = '背景：线上支付回调偶发超时。' + '日志细节片段。'.repeat(60) + '请帮我定位根因并给出修复方案？'
    const sq = summarizeUserTurnQuery(longQ)
    assert.ok(sq.length <= 320)
    assert.match(sq, /支付回调/)
    assert.match(sq, /定位根因并给出修复方案/)

    assert.equal(formatOutcomeLabel('done'), '正常完成 (done)')
    assert.equal(formatOutcomeLabel('stopped'), '被用户停止 (stopped)')
    assert.equal(formatOutcomeLabel('failed', 'quota: API rate limit'), '执行失败 (failed：quota: API rate limit)')
    assert.equal(formatOutcomeLabel('interrupted', 'exit_code=1'), '异常中断 (interrupted：exit_code=1)')
  })
})

describe('user-turn-report end-to-end integration tests', () => {
  test('real user session with execution Agent in Managed Project wakes Project Bot via bridge (no cascade); Project Bot and Chief own user turns emit 0 user_turn_report wakes', async () => {
    const dayNow = Date.parse('2026-12-02T14:00:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => dayNow, docNow: () => dayNow })
    const pair = await env.pairDevice('e2e-dev-1')
    const dev = new TestDevice(env, pair.token, 'e2e-dev-1')
    dev.agents = [superDecl('chief', 'Anywhere'), cliDecl('claude', 'Claude CLI')]
    const hooks = wireHostDevice(dev, { nextBotId: () => 'bot_prj_alpha' })
    const chiefInbox: Array<{ text: string; kind: string }> = []
    const pbotInbox: Array<{ text: string; kind: string }> = []
    let bridge: AnywhereBridge | undefined

    try {
      await dev.connect()
      await dev.upsertSession('ses_chief_main', { agentId: 'chief', title: 'Anywhere', state: 'idle', startedBy: 'you' })
      // Create Managed Project Alpha with Project Bot
      const prjRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'Alpha', slug: 'alpha', deviceId: pair.deviceId, rootPath: '/work/alpha' },
      })
      assert.equal(prjRes.status, 201, JSON.stringify(prjRes.body))
      const projectId = prjRes.body.project.id as string
      const botRes = await env.http('POST', `/api/v1/projects/${projectId}/bot`, {
        body: { enabled: true, doc_mode: 'none' },
      })
      assert.equal(botRes.status, 200, JSON.stringify(botRes.body))
      const pbotAgentId = botRes.body.project.botAgentId as string
      const pbotSessionId = botRes.body.project.botSessionId as string

      // User directly opens a Claude session under Managed Project Alpha
      const childSessionId = 'ses_alpha_user_1'
      await dev.upsertSession(childSessionId, {
        agentId: 'claude',
        title: '排查缓存穿透',
        cwd: '/work/alpha',
        state: 'idle',
        startedBy: 'you',
      })
      await env.db.query(`UPDATE sessions SET project_id=$2 WHERE id=$1`, [childSessionId, projectId])

      // Wire real AnywhereBridge polling queue for BOTH Chief & Project Bot
      const chiefTok = await pairChiefToken(env)
      bridge = new AnywhereBridge({
        config: resolveConfig({ hubUrl: env.base, token: chiefTok, wakeTransport: 'queue', wakeTargetAgentId: '*' }, {})!,
        locator: new StaticChiefLocator(['dsh_chief'], {
          botSessions: { [pbotAgentId]: ['dsh_pbot_alpha'] },
          projectBotAgentIds: [pbotAgentId],
        }),
        host: {
          makeMessage: (text, kind) => ({ text, kind }),
          mountMcp: async () => {},
          agentOf: async (sid) => {
            if (sid === 'dsh_chief') return { id: 'dsh_chief', followup: (m) => chiefInbox.push(m as any) }
            if (sid === 'dsh_pbot_alpha') return { id: 'dsh_pbot_alpha', followup: (m) => pbotInbox.push(m as any) }
            return undefined
          },
        },
      })
      bridge.start()

      // 1) Real user HTTP send to child session under Managed Project Alpha
      const sendRes = await env.http('POST', `/api/v1/sessions/${childSessionId}/messages`, {
        body: { text: '帮我查一下商品详情页缓存穿透的原因' },
      })
      assert.equal(sendRes.status, 202, JSON.stringify(sendRes.body))
      const userSend = hooks.sends.find((s) => s.sessionId === childSessionId)
      assert.ok(userSend, 'device must receive user input')
      assert.equal(userSend.origin?.kind, 'user')

      // Device completes the turn
      await emitTurn(dev, childSessionId, {
        query: userSend.text,
        inputId: userSend.inputId,
        origin: userSend.origin,
        reply: '已定位：商品不存在时未写入空值占位缓存，导致每次请求直击 DB；已在 cache.ts 补了 60s 空值缓存。',
        outcome: { kind: 'completed' },
        at: dayNow,
      })
      await env.core.chief.idle()

      // v4 B4: Project Bot user_turn_report is debounced (3m) until handback or 3m quiet; explicit handback flushes immediately!
      const hbFlush = await env.http('POST', `/api/v1/sessions/${childSessionId}/human-lease`, {
        body: { action: 'handback' },
      })
      assert.equal(hbFlush.status, 200)
      assert.equal(hbFlush.body.flushedReports, 1)

      // Project Bot receives the user_turn_report wake; Chief receives NOTHING
      await waitFor(() => pbotInbox.length === 1, 5_000)
      assert.equal(chiefInbox.length, 0, 'Managed Project child user turn must go to Project Bot, NOT Chief')
      assert.match(pbotInbox[0]!.text, /^\[user_turn_report\]/)
      assert.match(pbotInbox[0]!.text, /用户直接会话汇报/)
      assert.match(pbotInbox[0]!.text, /发起方：用户直接发起（非 Bot 派发）/)
      assert.match(pbotInbox[0]!.text, /正常完成 \(done\)/)
      assert.match(pbotInbox[0]!.text, /商品详情页缓存穿透/)
      assert.match(pbotInbox[0]!.text, /空值占位缓存/)

      const wakeRow1 = (await env.db.query<{ kind: string; target_agent_id: string | null; payload: Record<string, unknown> }>(
        `SELECT kind, target_agent_id, payload FROM chief_wakes WHERE kind='user_turn_report' ORDER BY id DESC LIMIT 1`,
      )).rows[0]!
      assert.equal(wakeRow1.target_agent_id, pbotAgentId)
      assert.equal(wakeRow1.payload.source, 'user_direct')
      assert.equal(wakeRow1.payload.initiator, 'user')
      assert.equal(wakeRow1.payload.subordinateRole, 'project_agent')
      assert.equal(wakeRow1.payload.outcome, 'done')

      // 2) Simulate Project Bot processing that wake via real DshProjector -> MUST NOT cascade to Chief!
      const projectedDrafts: Record<string, unknown>[] = []
      const proj = new DshProjector((draft) => projectedDrafts.push(draft))
      proj.event({
        type: 'user/message',
        seq: 1,
        data: {
          id: 'wake_msg_1',
          content: [{ type: 'text', text: pbotInbox[0]!.text }],
          source: { kind: 'bot', role: 'anywhere-wake', anywhereKind: 'anywhere-event' },
        },
      })
      proj.event({ type: 'turn/start', seq: 2, data: { turn: 1 } })
      proj.event({
        type: 'assistant/message',
        seq: 3,
        data: { message: { id: 'a1', content: [{ type: 'text', text: '已记录到 Alpha 项目上下文。' }] } },
      })
      proj.event({ type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } })

      const projectedEvents = projectedDrafts.map((d, idx) => ({
        ...d,
        sessionId: pbotSessionId,
        agentPath: [],
        receivedAt: dayNow + 100 + idx * 10,
        source: { streamId: 'proj_pbot', seq: idx + 1, index: 0 },
      }))
      await dev.append(pbotSessionId, projectedEvents as any)
      await env.core.chief.idle()
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(chiefInbox.length, 0, 'Project Bot wake-processing turn must NOT cascade to Chief')

      // 3) Real user directly chats with Project Bot -> Project Bot own session MUST NOT emit user_turn_report to Chief!
      const sendBot = await env.http('POST', `/api/v1/sessions/${pbotSessionId}/messages`, {
        body: { text: '下周 Alpha 发布窗口改到周四下午 3 点，先同步一下安排。' },
      })
      assert.equal(sendBot.status, 202, JSON.stringify(sendBot.body))
      const botUserSend = hooks.sends.find((s) => s.sessionId === pbotSessionId)
      assert.ok(botUserSend)
      await emitTurn(dev, pbotSessionId, {
        query: botUserSend.text,
        inputId: botUserSend.inputId,
        origin: botUserSend.origin,
        reply: '好的，已将 Alpha 发布窗口调整为下周四 15:00，并记录在项目进展文档中。',
        outcome: { kind: 'completed' },
        at: dayNow + 20_000,
      })
      await env.core.chief.idle()
      await new Promise((r) => setTimeout(r, 150))

      assert.equal(chiefInbox.length, 0, 'Project Bot own user turn must NOT wake Chief with user_turn_report')
      const pbotOwnReports = Number(
        (await env.db.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM chief_wakes WHERE kind='user_turn_report' AND payload->>'sessionId'=$1`,
          [pbotSessionId],
        )).rows[0]?.n ?? 0,
      )
      assert.equal(pbotOwnReports, 0, 'Project Bot own session must emit 0 user_turn_report rows')

      // Verify zero noisy push user_notifications were generated for user_turn_report
      const notifs = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM user_notifications`)).rows[0]?.n ?? 0)
      assert.equal(notifs, 0, 'user_turn_report must not blast push notifications to user')

      // 4) User directly chats with Chief itself -> Chief is root, MUST NOT self-wake!
      await emitTurn(dev, 'ses_chief_main', {
        query: '今天天气不错',
        reply: '确实，有需要安排的事项随时告诉我。',
        origin: { kind: 'user' },
        at: dayNow + 40_000,
      })
      await env.core.chief.idle()
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(chiefInbox.length, 0, 'Chief own user turn must NEVER self-wake')
    } finally {
      await bridge?.stop()
      dev.close()
      await env.close()
      await stopShared()
    }
  })

  test('stopped mid-way, failed with reason, crashed/interrupted, and long replies are all reported cleanly to supervisor', async () => {
    const dayNow = Date.parse('2026-12-02T15:00:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => dayNow, docNow: () => dayNow })
    const pair = await env.pairDevice('e2e-dev-outcomes')
    const dev = new TestDevice(env, pair.token, 'e2e-dev-outcomes')
    dev.agents = [superDecl('chief', 'Anywhere'), cliDecl('claude', 'Claude CLI')]
    wireHostDevice(dev, { nextBotId: () => 'bot_prj_beta' })

    try {
      await dev.connect()
      const prj = (await env.http('POST', '/api/v1/projects', {
        body: { name: 'Beta', slug: 'beta', deviceId: pair.deviceId, rootPath: '/work/beta' },
      })).body.project
      const botRes = await env.http('POST', `/api/v1/projects/${prj.id}/bot`, { body: { enabled: true, doc_mode: 'none' } })
      const pbotAgentId = botRes.body.project.botAgentId as string

      const sid1 = 'ses_beta_outcomes'
      await dev.upsertSession(sid1, { agentId: 'claude', title: 'Beta 联调', cwd: '/work/beta', state: 'idle', startedBy: 'you' })
      await env.db.query(`UPDATE sessions SET project_id=$2 WHERE id=$1`, [sid1, prj.id])

      // 1) User stops mid-stream (partial reply captured)
      const stopRes = await env.http('POST', `/api/v1/sessions/${sid1}/stop`, { body: { dropQueue: false } })
      assert.equal(stopRes.status, 200)
      await emitTurn(dev, sid1, {
        query: '把整个 Beta 模块重构一下',
        reply: '先梳理现状：目前已发现 3 处循环依赖，正准备拆分第一处...',
        origin: { kind: 'user' },
        outcome: { kind: 'aborted' },
        at: dayNow,
      })
      await env.core.chief.idle()

      await flushDebouncedUserTurnReports(env.db, { sessionId: sid1, now: dayNow })
      const wStopped1 = await env.core.chief.wakes.claim({ targetAgentId: pbotAgentId })
      assert.ok(wStopped1, 'stopped turn with partial reply must wake Project Bot')
      assert.equal(wStopped1.kind, 'user_turn_report')
      assert.equal(wStopped1.payload.outcome, 'stopped')
      assert.match(wStopped1.text, /被用户停止 \(stopped\)/)
      assert.match(wStopped1.text, /把整个 Beta 模块重构一下/)
      assert.match(wStopped1.text, /已发现 3 处循环依赖/)
      await env.core.chief.wakes.ack(wStopped1.id, true)

      // 2) User stops mid-tool (before final text reply)
      await emitTurn(dev, sid1, {
        query: '跑全量压测脚本',
        origin: { kind: 'user' },
        toolCallBeforeEnd: { tool: 'bash' },
        outcome: { kind: 'aborted' },
        at: dayNow + 1_000,
      })
      await env.core.chief.idle()

      await flushDebouncedUserTurnReports(env.db, { sessionId: sid1, now: dayNow })
      const wStopped2 = await env.core.chief.wakes.claim({ targetAgentId: pbotAgentId })
      assert.ok(wStopped2, 'stopped turn before text reply must still wake Project Bot')
      assert.equal(wStopped2.payload.outcome, 'stopped')
      assert.match(wStopped2.text, /被用户停止 \(stopped\)/)
      assert.match(wStopped2.text, /跑全量压测脚本/)
      assert.match(wStopped2.text, /bash×1/)
      await env.core.chief.wakes.ack(wStopped2.id, true)

      // 3) Failed turn with failure reason
      await emitTurn(dev, sid1, {
        query: '生成生产迁移脚本',
        origin: { kind: 'user' },
        outcome: { kind: 'failed', failure: 'quota', reason: 'API rate limit exceeded' },
        at: dayNow + 2_000,
      })
      await env.core.chief.idle()

      await flushDebouncedUserTurnReports(env.db, { sessionId: sid1, now: dayNow })
      const wFailed = await env.core.chief.wakes.claim({ targetAgentId: pbotAgentId })
      assert.ok(wFailed, 'failed turn must wake Project Bot')
      assert.equal(wFailed.payload.outcome, 'failed')
      assert.match(wFailed.text, /执行失败 \(failed：quota: API rate limit exceeded\)/)
      assert.match(wFailed.text, /生成生产迁移脚本/)
      await env.core.chief.wakes.ack(wFailed.id, true)

      // 4) Long reply (> 4000 chars) -> truncated with conclusion preserved
      const longReply = [
        '已完成 Beta 接口性能基准分析。',
        '```ts\n' + 'console.log("huge trace output line");\n'.repeat(100) + '```',
        '## 核心结论',
        '瓶颈在序列化层 JSON.stringify 重复拷贝大对象，改用流式编码后 P99 延迟从 420ms 降至 38ms，建议直接上线。',
      ].join('\n\n')
      await emitTurn(dev, sid1, {
        query: '做一次接口性能压测并给结论',
        reply: longReply,
        origin: { kind: 'user' },
        outcome: { kind: 'completed' },
        at: dayNow + 3_000,
      })
      await env.core.chief.idle()

      await flushDebouncedUserTurnReports(env.db, { sessionId: sid1, now: dayNow })
      const wLong = await env.core.chief.wakes.claim({ targetAgentId: pbotAgentId })
      assert.ok(wLong, 'long reply turn must wake Project Bot')
      assert.equal(wLong.payload.replyTruncated, true)
      assert.ok(String(wLong.payload.reply).length <= USER_TURN_REPLY_MAX_CHARS)
      assert.match(wLong.text, /P99 延迟从 420ms 降至 38ms/, 'key conclusion must survive truncation')
      assert.match(wLong.text, /已截断，原回复约 \d+ 字/)
      assert.doesNotMatch(wLong.text, /huge trace output line/)
      await env.core.chief.wakes.ack(wLong.id, true)

      // 5) Crash / process exit without turn_ended -> interrupted
      const sidCrash = 'ses_beta_crash'
      await dev.upsertSession(sidCrash, { agentId: 'claude', title: 'Beta 崩溃测试', cwd: '/work/beta', state: 'idle', startedBy: 'you' })
      await env.db.query(`UPDATE sessions SET project_id=$2 WHERE id=$1`, [sidCrash, prj.id])
      await emitTurn(dev, sidCrash, {
        query: '编译原生扩展模块',
        origin: { kind: 'user' },
        exitWithoutTurnEnd: { code: 137 },
        at: dayNow + 4_000,
      })
      await env.core.chief.idle()

      await flushDebouncedUserTurnReports(env.db, { sessionId: sidCrash, now: dayNow })
      const wCrash = await env.core.chief.wakes.claim({ targetAgentId: pbotAgentId })
      assert.ok(wCrash, 'crashed turn without turn_ended must still wake Project Bot')
      assert.equal(wCrash.payload.outcome, 'interrupted')
      assert.match(wCrash.text, /异常中断 \(interrupted：exit_code=137\)/)
      await env.core.chief.wakes.ack(wCrash.id, true)
    } finally {
      dev.close()
      await env.close()
      await stopShared()
    }
  })

  test('Bot dispatch receipts NEVER duplicate with user_turn_report; mixed bot+user turns in same session are cleanly distinguished; replay is idempotent', async () => {
    const dayNow = Date.parse('2026-12-02T16:00:00+08:00')
    const env = await makeEnv({}, { chiefNow: () => dayNow, docNow: () => dayNow })
    const pair = await env.pairDevice('e2e-dev-dedupe')
    const dev = new TestDevice(env, pair.token, 'e2e-dev-dedupe')
    dev.agents = [superDecl('chief', 'Anywhere'), cliDecl('claude', 'Claude CLI')]
    const hooks = wireHostDevice(dev, { nextBotId: () => 'bot_prj_gamma' })

    try {
      await dev.connect()
      await dev.upsertSession('ses_chief_gamma', { agentId: 'chief', title: 'Anywhere', state: 'idle', startedBy: 'you' })
      const prj = (await env.http('POST', '/api/v1/projects', {
        body: { name: 'Gamma', slug: 'gamma', deviceId: pair.deviceId, rootPath: '/work/gamma' },
      })).body.project
      const botRes = await env.http('POST', `/api/v1/projects/${prj.id}/bot`, { body: { enabled: true, doc_mode: 'none' } })
      const pbotAgentId = botRes.body.project.botAgentId as string
      const pbotSessionId = botRes.body.project.botSessionId as string

      const pbotProv = await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: pbotAgentId, projectId: prj.id } })
      const pbotTok = pbotProv.body.token as string
      const chiefTok = await pairChiefToken(env)

      // 1) Project Bot dispatches Turn 0 via agent_send(reply_to='bot') -> ONLY 1 turn_done receipt, 0 user_turn_report!
      const disp = await mcpCall(env, pbotTok, 'agent_send', {
        agent: 'claude',
        session: 'new',
        message: '修复 Gamma 登录态刷新问题',
        reply_to: 'bot',
        request_id: 'req_gamma_bot_1',
      })
      assert.equal(disp.ok, true, JSON.stringify(disp))
      const childSid = disp.session_id as string
      const botSend = hooks.sends.find((s) => s.sessionId === childSid && s.inputId === disp.input_id)
      assert.ok(botSend)

      await emitTurn(dev, childSid, {
        query: botSend.text,
        inputId: botSend.inputId,
        origin: botSend.origin,
        reply: '登录态刷新问题已修复，单测全部通过。',
        outcome: { kind: 'completed' },
        at: dayNow,
      })
      await env.core.chief.idle()

      const wakesAfterBotTurn = (await env.db.query<{ kind: string; target_agent_id: string | null }>(
        `SELECT kind, target_agent_id FROM chief_wakes WHERE payload->>'sessionId' = $1 ORDER BY id ASC`,
        [childSid],
      )).rows
      assert.equal(wakesAfterBotTurn.length, 1, `Bot dispatch must emit exactly 1 wake, got ${JSON.stringify(wakesAfterBotTurn)}`)
      assert.equal(wakesAfterBotTurn[0]!.kind, 'turn_done', 'Bot dispatch wake must stay turn_done')
      assert.equal(wakesAfterBotTurn[0]!.target_agent_id, pbotAgentId)

      // 2) Now USER jumps into that SAME Bot-created session (started_by='chief') and sends Turn 1 directly!
      const userRes = await env.http('POST', `/api/v1/sessions/${childSid}/messages`, {
        body: { text: '顺便再补一个 token 过期边界测试' },
      })
      assert.equal(userRes.status, 202)
      const userSend = hooks.sends.find((s) => s.sessionId === childSid && s.text.includes('过期边界测试'))
      assert.ok(userSend)

      await emitTurn(dev, childSid, {
        query: userSend.text,
        inputId: userSend.inputId,
        origin: userSend.origin,
        reply: '已补充 token 过期边界测试并验证通过。',
        outcome: { kind: 'completed' },
        at: dayNow + 1_000,
      })
      await env.core.chief.idle()

      const wakesAfterUserTurn = (await env.db.query<{ kind: string; target_agent_id: string | null; payload: Record<string, unknown> }>(
        `SELECT kind, target_agent_id, payload FROM chief_wakes WHERE payload->>'sessionId' = $1 ORDER BY id ASC`,
        [childSid],
      )).rows
      assert.equal(wakesAfterUserTurn.length, 2)
      assert.equal(wakesAfterUserTurn[0]!.kind, 'turn_done')
      assert.equal(wakesAfterUserTurn[0]!.payload.receipt, true)
      assert.equal(wakesAfterUserTurn[1]!.kind, 'user_turn_report')
      assert.equal(wakesAfterUserTurn[1]!.payload.source, 'user_direct')
      assert.equal(wakesAfterUserTurn[1]!.target_agent_id, pbotAgentId)

      // 3) Replaying turn_ended for the same turn MUST NOT create a duplicate wake
      await dev.append(childSid, [
        {
          sessionId: childSid,
          agentPath: [],
          receivedAt: dayNow + 1_500,
          source: { streamId: 'utr_replay', seq: ++globalSeq, index: 0 },
          kind: 'turn_ended',
          turn: 1,
          outcome: { kind: 'completed' },
        } as any,
      ])
      await env.core.chief.idle()
      const userReportsCount = Number(
        (await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM chief_wakes WHERE kind='user_turn_report' AND payload->>'sessionId'=$1`, [childSid])).rows[0]?.n ?? 0,
      )
      assert.equal(userReportsCount, 1, 'replayed turn_ended must not duplicate user_turn_report')

      // 4) Chief dispatches via project_dispatch to Project Bot -> ONLY turn_done receipt to Chief, 0 user_turn_report!
      const pd = await mcpCall(env, chiefTok, 'project_dispatch', {
        project: prj.id,
        goal: '整理 Gamma 本周里程碑',
        from_session: 'ses_chief_gamma',
        request_id: 'req_pd_gamma_1',
      })
      assert.equal(pd.ok, true, JSON.stringify(pd))
      const pdSend = hooks.sends.find((s) => s.sessionId === pbotSessionId && s.inputId === pd.input_id)
      assert.ok(pdSend)

      await emitTurn(dev, pbotSessionId, {
        query: pdSend.text,
        inputId: pdSend.inputId,
        origin: pdSend.origin,
        reply: '已整理 Gamma 本周里程碑。',
        outcome: { kind: 'completed' },
        at: dayNow + 2_000,
      })
      await env.core.chief.idle()

      const pbotWakes = (await env.db.query<{ kind: string; target_agent_id: string | null }>(
        `SELECT kind, target_agent_id FROM chief_wakes WHERE payload->>'sessionId' = $1 ORDER BY id ASC`,
        [pbotSessionId],
      )).rows
      assert.equal(pbotWakes.length, 1, `project_dispatch must emit only 1 turn_done receipt, got ${JSON.stringify(pbotWakes)}`)
      assert.equal(pbotWakes[0]!.kind, 'turn_done')
      assert.equal(pbotWakes[0]!.target_agent_id, null)
    } finally {
      dev.close()
      await env.close()
      await stopShared()
    }
  })

  test('Plain Project -> Chief, Managed Project busy deferral & quiet-hours delivery, and exclusions (Project Bot, custom Bots, bots/org intermediate supervisor, standalone, private, monitor)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aa-utr-scope-'))
    const vaultDir = join(root, 'vault')
    await mkdir(vaultDir, { recursive: true })
    // 23:30 Asia/Shanghai (inside default quiet hours 23:00–07:30)
    const quietNow = Date.parse('2026-12-02T23:30:00+08:00')
    const env = await makeEnv(
      { AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data') },
      { chiefNow: () => quietNow, docNow: () => quietNow },
    )
    const pair = await env.pairDevice('e2e-dev-scope')
    const dev = new TestDevice(env, pair.token, 'e2e-dev-scope')
    dev.agents = [superDecl('chief', 'Anywhere'), cliDecl('claude', 'Claude CLI')]
    wireHostDevice(dev)

    try {
      await dev.connect()
      await dev.upsertSession('ses_chief_scope', { agentId: 'chief', title: 'Anywhere', state: 'idle', startedBy: 'you' })

      // Create custom intermediate supervisor Lead Bot & custom subordinate Reader Bot in bots/org.md
      const leadRes = await env.http('POST', '/api/v1/bots', { body: { name: '研发总监Bot', role: '研发统筹' } })
      assert.equal(leadRes.status, 201)
      const leadBotId = leadRes.body.agent.id as string
      const leadSessId = leadRes.body.session.id as string

      const readerRes = await env.http('POST', '/api/v1/bots', { body: { name: '论文助理Bot', role: '论文整理' } })
      assert.equal(readerRes.status, 201)
      const readerBotId = readerRes.body.agent.id as string
      const readerSessId = readerRes.body.session.id as string

      // Create Managed Project Delta + Plain Project PlainProj
      const deltaPrj = (await env.http('POST', '/api/v1/projects', {
        body: { name: 'Delta', slug: 'delta', deviceId: pair.deviceId, rootPath: '/work/delta' },
      })).body.project
      const deltaBotRes = await env.http('POST', `/api/v1/projects/${deltaPrj.id}/bot`, { body: { enabled: true, doc_mode: 'none' } })
      const deltaBotId = deltaBotRes.body.project.botAgentId as string
      const deltaBotSessId = deltaBotRes.body.project.botSessionId as string

      const plainPrj = (await env.http('POST', '/api/v1/projects', {
        body: { name: 'PlainProj', slug: 'plain-proj', deviceId: pair.deviceId, rootPath: '/work/plain' },
      })).body.project

      // Subordinate bot cannot edit bots/org.md; human/Chief updates bots/org so deltaBotId & readerBotId report to leadBotId
      const orgPath = join(vaultDir, 'bots', 'org.md')
      const botsGuide = await readFile(join(vaultDir, 'bots', 'AGENTS.md'), 'utf8')
      let orgMd = await readFile(orgPath, 'utf8')
      orgMd = orgMd.replace(new RegExp(`(- \`${deltaBotId}\`[^\\n]*reports_to=)chief`), `$1${leadBotId}`)
      orgMd = orgMd.replace(new RegExp(`(- \`${readerBotId}\`[^\\n]*reports_to=)chief`), `$1${leadBotId}`)
      const deniedObs = await dev.rpc('core.vault.observe', {
        sessionId: leadSessId,
        reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
        writes: [{ path: 'bots/org', body: orgMd }],
      })
      assert.equal(deniedObs.accepted, 0, JSON.stringify(deniedObs))
      assert.equal(deniedObs.results?.[0]?.code, 'E_CORE_LOCKED')
      const orgCommit = await env.http('POST', '/api/v1/docs/commit', {
        body: { session: 'ui', lang: 'zh', writes: [{ path: 'bots/org', body: orgMd }] },
      })
      assert.equal(orgCommit.status, 200, JSON.stringify(orgCommit.body))

      // 1) Managed Project execution Agent -> reports directly to Delta's Project Bot (ignores bots/org intermediate supervisor),
      //    defers while Project Bot is busy, and claims immediately once idle (even during 23:30 quiet hours)
      const deltaExecSid = 'ses_delta_exec_1'
      await dev.upsertSession(deltaExecSid, { agentId: 'claude', title: 'Delta 分片排查', cwd: '/work/delta', state: 'idle', startedBy: 'you' })
      await env.db.query(`UPDATE sessions SET project_id=$2 WHERE id=$1`, [deltaExecSid, deltaPrj.id])
      await emitTurn(dev, deltaExecSid, {
        query: '确认一下 Delta 的数据库分片方案',
        reply: '已按 tenant_id 哈希分片，预计下周一压测。',
        origin: { kind: 'user' },
        at: quietNow,
      })
      await env.core.chief.idle()

      await flushDebouncedUserTurnReports(env.db, { sessionId: deltaExecSid, now: quietNow })
      await env.db.query(`UPDATE sessions SET state='running' WHERE id=$1`, [deltaBotSessId])
      assert.equal(
        await env.core.chief.wakes.claim({ targetAgentId: deltaBotId }),
        undefined,
        'running Project Bot must defer user_turn_report without interrupting',
      )
      await env.db.query(`UPDATE sessions SET state='idle', last_at=$2 WHERE id=$1`, [deltaBotSessId, quietNow - 120_000])
      await env.core.chief.wakes.releaseBusyDeferred(deltaBotId)
      const deltaBotWake = await env.core.chief.wakes.claim({ targetAgentId: deltaBotId })
      assert.ok(deltaBotWake, 'Project Bot must claim user_turn_report immediately after becoming idle (even at 23:30 quiet hours)')
      assert.equal(deltaBotWake.kind, 'user_turn_report')
      assert.equal(deltaBotWake.payload.subordinateRole, 'project_agent')
      assert.match(deltaBotWake.text, /数据库分片方案/)
      await env.core.chief.wakes.ack(deltaBotWake.id, true)
      assert.equal(await env.core.chief.wakes.claim({ targetAgentId: leadBotId }), undefined, 'bots/org intermediate supervisor must receive 0 wakes')

      // 2) Plain Project execution Agent -> routed to Chief (null), defers while Chief is running
      const plainSid = 'ses_plain_child_1'
      await dev.upsertSession(plainSid, { agentId: 'claude', title: 'Plain 脚本', cwd: '/work/plain', state: 'idle', startedBy: 'you' })
      await env.db.query(`UPDATE sessions SET project_id=$2 WHERE id=$1`, [plainSid, plainPrj.id])
      await emitTurn(dev, plainSid, {
        query: '帮我清理 PlainProj 的临时构建产物',
        reply: '已清理 dist 与临时缓存目录。',
        origin: { kind: 'user' },
        at: quietNow + 2_000,
      })
      await env.core.chief.idle()
      await env.db.query(`UPDATE sessions SET state='running' WHERE id='ses_chief_scope'`)
      assert.equal(await env.core.chief.wakes.claim({ targetAgentId: null }), undefined, 'running Chief must not be interrupted')
      await env.db.query(`UPDATE sessions SET state='idle', last_at=$1 WHERE id='ses_chief_scope'`, [quietNow - 120_000])
      await env.core.chief.wakes.releaseBusyDeferred('chief')
      const chiefWake = await env.core.chief.wakes.claim({ targetAgentId: null })
      assert.ok(chiefWake, 'Plain Project user turn must wake Chief once idle')
      assert.equal(chiefWake.kind, 'user_turn_report')
      assert.match(chiefWake.text, /PlainProj/)
      await env.core.chief.wakes.ack(chiefWake.id, true)

      // 3) Excluded sessions: Project Bot own session (with bots/org supervisor), custom subordinate Bots, standalone non-project,
      //    private/sensitive project sessions, and built-in Monitor bot -> ALL emit 0 wakes!
      const wakesBefore = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM chief_wakes`)).rows[0]?.n ?? 0)

      await emitTurn(dev, deltaBotSessId, {
        query: '和项目管家直接对齐一下下周节奏',
        reply: '好的，已同步下周节奏。',
        origin: { kind: 'user' },
        at: quietNow + 3_000,
      })
      await emitTurn(dev, readerSessId, {
        query: '总结一下这篇 MoE 论文的核心创新点',
        reply: '核心是无辅助损失的动态负载均衡路由。',
        origin: { kind: 'user' },
        at: quietNow + 4_000,
      })
      await emitTurn(dev, leadSessId, {
        query: '同步一下研发排期',
        reply: '已了解。',
        origin: { kind: 'user' },
        at: quietNow + 5_000,
      })

      await dev.upsertSession('ses_standalone', { agentId: 'claude', title: '散聊', state: 'idle', startedBy: 'you' })
      await emitTurn(dev, 'ses_standalone', { query: '随便问个语法问题', reply: '这是语法说明。', origin: { kind: 'user' }, at: quietNow + 6_000 })

      await dev.upsertSession('ses_delta_private', { agentId: 'claude', title: '私密排查', cwd: '/work/delta', state: 'idle', startedBy: 'you', privacy: 'private' })
      await env.db.query(`UPDATE sessions SET project_id=$1 WHERE id='ses_delta_private'`, [deltaPrj.id])
      await emitTurn(dev, 'ses_delta_private', { query: '包含私密内容', reply: '私密回答', origin: { kind: 'user' }, at: quietNow + 7_000 })

      await dev.upsertSession('ses_delta_sensitive', { agentId: 'claude', title: '敏感排查', cwd: '/work/delta', state: 'idle', startedBy: 'you', privacy: 'sensitive' })
      await env.db.query(`UPDATE sessions SET project_id=$1 WHERE id='ses_delta_sensitive'`, [deltaPrj.id])
      await emitTurn(dev, 'ses_delta_sensitive', { query: '包含敏感内容', reply: '敏感回答', origin: { kind: 'user' }, at: quietNow + 8_000 })

      await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'bot_monitor_utr' } })
      await dev.upsertSession('ses_mon_utr', { agentId: 'bot_monitor_utr', title: '监控员', state: 'idle', startedBy: 'you' })
      await emitTurn(dev, 'ses_mon_utr', { query: '监控窗口', reply: '已跳过', origin: { kind: 'user' }, at: quietNow + 9_000 })

      await env.core.chief.idle()
      const wakesAfter = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM chief_wakes`)).rows[0]?.n ?? 0)
      assert.equal(wakesAfter, wakesBefore, 'Project Bot, custom Bots, bots/org supervisor, standalone, private, sensitive, and built-in worker sessions must emit 0 wakes')
    } finally {
      dev.close()
      await env.close()
      await stopShared()
      await rm(root, { recursive: true, force: true })
    }
  })
})
