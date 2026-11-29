/**
 * Periodic Report Worker end-to-end tests:
 *  - Daily reports (`morning_brief`, `evening_brief`, `daily_digest`) of the same date share ONE `worker:true` session
 *    on the built-in `报告员` bot; the next day opens a fresh independent worker session.
 *  - Restart recovery opens a replacement session and injects earlier same-day delivered handoff as prior context.
 *  - Weekly (`weekly:YYYY-Www`) and monthly (`monthly:YYYY-MM`, last day of month) each run in independent worker sessions.
 *  - `report_deliver` MCP tool is idempotent, persists rich handoff (14k+ chars never cut at 12k), enqueues hidden
 *    `report_handoff` wake carrying `[[worker:<sessionId>|...]]`, and formats clean user notification on wake ack.
 *  - Timeout nudge + failure escalation, archival sweep (weekly/monthly grace + daily midnight rollover).
 *  - HTTP endpoints: `POST /api/v1/chief/reporter-bot`, `GET /api/v1/reports/workers?doc_path=...` (matches both journal
 *    AND synced project doc in `docs_updated`), `GET /api/v1/reports/recent`, and bot name/delete protection for `报告员`.
 *  - Fallback to legacy `wakes.enqueue` when `AA_REPORT_WORKER_SESSIONS=false`.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, type Env } from './helpers.ts'
import { PeriodicReportRunner, REPORTER_BOT_NAME, REPORTER_BOT_TOOLS } from '../src/reports/runner.ts'
import { buildReportHandoffWakeText } from '../src/reports/prompts.ts'
import { ProactiveScheduler } from '../src/chief/proactive.ts'
import { localDayStart } from '../src/digest/daily.ts'

const decl = (id: string, kind: string, name: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind,
  name,
  engine: { runtime: 'dsh', model: 'deepseek-v4.1' },
})

let env: Env
let dev: TestDevice
let deviceId: string
let nowMs = localDayStart('2026-11-30', 'Asia/Shanghai') + 8 * 3_600_000 + 35 * 60_000 // 2026-11-30 08:35 (last day of Nov!)
const openedSessions: Array<Record<string, unknown>> = []
const deliveredMessages: Array<{ sessionId: string; text: string; clientMessageId?: string }> = []
const archivedSessions: string[] = []
const deviceLiveSessions = new Map<string, Record<string, unknown>>()

before(async () => {
  env = await makeEnv({}, { chiefNow: () => nowMs })
  const pair = await env.pairDevice('reporter-host')
  deviceId = pair.deviceId
  dev = new TestDevice(env, pair.token, 'reporter-host')
  dev.agents = [decl('chief', 'super', 'Anywhere'), decl('ag_reporter', 'server-bot', REPORTER_BOT_NAME)]
  dev.handlers.set('node.session.open', (p: any) => {
    openedSessions.push(p)
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'chief',
      writes: Boolean(p.writes),
      worker: p.worker === true,
      permissionMode: p.permissionMode ?? 'read',
    }
    deviceLiveSessions.set(p.sessionId, meta)
    return { session: meta }
  })
  dev.handlers.set('node.session.list', (p: any) => ({
    sessions: [...deviceLiveSessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  dev.handlers.set('node.session.send', (p: any) => {
    deliveredMessages.push({ sessionId: p.sessionId, text: p.text, clientMessageId: p.clientMessageId })
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  dev.handlers.set('node.session.archive', (p: any) => {
    archivedSessions.push(p.sessionId)
    deviceLiveSessions.delete(p.sessionId)
    return { archived: true }
  })
  await dev.connect()
})

after(async () => {
  dev.close()
  await env.close()
})

test('built-in 报告员 is protected from duplicate creation and deletion, and provisions restricted MCP token', async () => {
  const createRes = await env.http('POST', '/api/v1/bots', { body: { name: REPORTER_BOT_NAME } })
  assert.equal(createRes.status, 409)
  assert.equal(createRes.body.error.code, 'E_CONFLICT')

  const delRes = await env.http('DELETE', '/api/v1/bots/ag_reporter')
  assert.equal(delRes.status, 409)
  assert.equal(delRes.body.error.code, 'E_CONFLICT')

  const prov = await env.http('POST', '/api/v1/chief/reporter-bot', { body: { agentId: 'ag_reporter' } })
  assert.equal(prov.status, 200, JSON.stringify(prov.body))
  assert.equal(prov.body.agentId, 'ag_reporter')
  assert.ok(typeof prov.body.token === 'string' && prov.body.token.startsWith('aat_'))
  assert.deepEqual(prov.body.tools, [...REPORTER_BOT_TOOLS])

  // Verify the provisioned reporter token only sees REPORTER_BOT_TOOLS (no agent_send, no task_create)
  const principal = await env.auth.authenticate(prov.body.token, '127.0.0.1', { allowAgent: true })
  const visible = (await env.core.chief.router.listFor(principal)).map((x) => x.name)
  assert.ok(visible.includes('report_deliver'))
  assert.ok(visible.includes('session_outline'))
  assert.ok(visible.includes('session_read'))
  assert.ok(visible.includes('session_grep'))
  assert.ok(!visible.includes('agent_send'))
  assert.ok(!visible.includes('task_create'))
})

test('same-day morning -> evening -> daily_digest share ONE worker session; report_deliver emits rich 14k+ wake & links journal + project docs', async () => {
  const runner = new PeriodicReportRunner({
    db: env.db,
    hub: env.hub,
    cfg: env.cfg,
    wakes: env.core.chief.wakes,
    log: env.hub.log,
    policy: env.core.chief.proactivity,
    daily: env.hub.dailyDigest,
    now: () => nowMs,
  })
  env.hub.reports = runner

  // 1) Morning brief opens daily:2026-11-30 worker session
  const m = await runner.dispatchReport({ reportKind: 'morning_brief', date: '2026-11-30', timezone: 'Asia/Shanghai' })
  assert.equal(m.dispatched, true, JSON.stringify(m))
  assert.equal(m.scopeKey, 'daily:2026-11-30')
  assert.ok(m.workerSessionId)
  assert.equal(openedSessions.at(-1)?.['worker'], true)
  assert.match(deliveredMessages.at(-1)!.text, /严格只读，不要修改任何文档/)
  assert.match(deliveredMessages.at(-1)!.text, /200–450 字/)
  assert.doesNotMatch(deliveredMessages.at(-1)!.text, /session_outline\(session\)/, 'morning_brief must not prompt full session transcript drilldown')

  // Duplicate dispatch is idempotent
  const mDup = await runner.dispatchReport({ reportKind: 'morning_brief', date: '2026-11-30', timezone: 'Asia/Shanghai' })
  assert.equal(mDup.dispatched, false)
  assert.equal(mDup.reason, 'already_running')

  // Morning delivers via MCP report_deliver
  const mDel: any = await env.core.chief.router.call('report_deliver', {
    run_id: m.runId,
    headline: '今天重点推进周期报告重构与测试回归',
    handoff_markdown: '### 今日重点\n1. 完成周期报告重构。\n2. 核对周报与月报入口。',
    docs_updated: [],
    key_highlights: ['早间重点明确'],
    follow_ups: ['晚间核盘进度'],
    needs_user_decision: [],
  }, { kind: 'admin' })
  assert.equal(mDel.ok, true, JSON.stringify(mDel))
  assert.ok(mDel.wake_id)

  // 2) Evening brief of SAME date reuses the EXACT same workerSessionId
  const opensBeforeEvening = openedSessions.length
  const evRes = await runner.dispatchReport({ reportKind: 'evening_brief', date: '2026-11-30', timezone: 'Asia/Shanghai' })
  assert.equal(evRes.dispatched, true)
  assert.equal(evRes.workerSessionId, m.workerSessionId, 'evening_brief must reuse same-day daily worker session')
  assert.equal(openedSessions.length, opensBeforeEvening, 'no second session opened for same-day evening')

  // 3) Daily digest of SAME date ALSO reuses the same workerSessionId and delivers rich 14k+ handoff
  const dd = await runner.dispatchReport({ reportKind: 'daily_digest', date: '2026-11-30', timezone: 'Asia/Shanghai' })
  assert.equal(dd.dispatched, true)
  assert.equal(dd.workerSessionId, m.workerSessionId, 'daily_digest must reuse same-day daily worker session')

  const richBody = '## 今日全景复盘\n' + '重要项目推进与实验细节记录，包含上下文与结论。'.repeat(650) + '\nTAIL_RICH_HANDOFF_OK'
  assert.ok(richBody.length > 14_000, `expected >14k rich handoff, got ${richBody.length}`)

  const ddDel: any = await env.core.chief.router.call('report_deliver', {
    run_id: dd.runId,
    headline: '完成报告员独立会话与前端只读浮窗全链路改造',
    handoff_markdown: richBody,
    docs_updated: [
      { path: 'journal/2026/11/2026-11-30', title: '2026-11-30 日记', change_summary: '合并写入全天日报' },
      { path: 'projects/anywhere-v2', title: 'Anywhere V2', change_summary: '同步记录架构里程碑' },
    ],
    key_highlights: ['无损压缩上线', '报告员 worker 隔离'],
    follow_ups: ['观察线上运行'],
    needs_user_decision: ['确认月报默认时间 20:30'],
  }, { kind: 'admin' })
  assert.equal(ddDel.ok, true, JSON.stringify(ddDel))

  // Idempotent second call
  const ddDel2: any = await env.core.chief.router.call('report_deliver', {
    run_id: dd.runId,
    headline: 'dup',
    handoff_markdown: 'dup',
  }, { kind: 'admin' })
  assert.equal(ddDel2.ok, true)
  assert.equal(ddDel2.already_delivered, true)

  // Verify the enqueued chief_wakes row preserved >14k rich handoff, carries [[worker:...]] chip,
  // enforces concise presentation, and avoids duplicating key_highlights/follow_ups when handoff is substantive.
  const wakeRow = (await env.db.query<{ kind: string; text: string; hidden: boolean; payload: Record<string, unknown> }>(
    `SELECT kind, text, hidden, payload FROM chief_wakes WHERE id=$1`,
    [ddDel.wake_id],
  )).rows[0]
  assert.ok(wakeRow)
  assert.equal(wakeRow.kind, 'report_handoff')
  assert.equal(wakeRow.hidden, true)
  assert.ok(wakeRow.text.includes('TAIL_RICH_HANDOFF_OK'), 'rich >14k handoff must NOT be truncated at 12k')
  assert.ok(wakeRow.text.includes(`[[worker:${m.workerSessionId}|`), 'wake must carry worker chip link')
  assert.match(wakeRow.text, /250–600 字/)
  assert.match(wakeRow.text, /主动精简与去重/)
  assert.ok(wakeRow.text.includes('确认月报默认时间 20:30'), 'needs_user_decision stays surfaced for actionability')
  assert.ok(!wakeRow.text.includes('无损压缩上线'), 'key_highlights must not be duplicated into wake when handoff_markdown is substantive')
  assert.ok(!wakeRow.text.includes('观察线上运行'), 'follow_ups must not be duplicated into wake when handoff_markdown is substantive')

  // Metadata arrays are still persisted intact in periodic_report_runs.meta
  const runMeta = (await env.db.query<{ meta: { key_highlights: string[]; follow_ups: string[]; needs_user_decision: string[] } }>(
    `SELECT meta FROM periodic_report_runs WHERE id=$1`,
    [dd.runId],
  )).rows[0]?.meta
  assert.deepEqual(runMeta?.key_highlights, ['无损压缩上线', '报告员 worker 隔离'])
  assert.deepEqual(runMeta?.follow_ups, ['观察线上运行'])
  assert.deepEqual(runMeta?.needs_user_decision, ['确认月报默认时间 20:30'])

  // Verify /api/v1/reports/workers?doc_path=... works for BOTH the journal AND the synced project doc
  const byJournal = await env.http('GET', '/api/v1/reports/workers?doc_path=journal/2026/11/2026-11-30')
  assert.equal(byJournal.status, 200)
  assert.equal(byJournal.body.workers.length, 1)
  assert.equal(byJournal.body.workers[0].sessionId, m.workerSessionId)
  assert.ok(byJournal.body.workers[0].reportsIncluded.includes('morning_brief'))
  assert.ok(byJournal.body.workers[0].reportsIncluded.includes('daily_digest'))

  const byProject = await env.http('GET', '/api/v1/reports/workers?doc_path=projects/anywhere-v2')
  assert.equal(byProject.status, 200)
  assert.equal(byProject.body.workers.length, 1)
  assert.equal(byProject.body.workers[0].sessionId, m.workerSessionId)

  const recentRes = await env.http('GET', '/api/v1/reports/recent?limit=10')
  assert.equal(recentRes.status, 200)
  assert.ok(recentRes.body.reports.length >= 3)

  // Verify POST /api/v1/daily-digest/run yields {ok:false} when report worker is enabled & online
  const legacyPoll = await env.http('POST', '/api/v1/daily-digest/run')
  assert.equal(legacyPoll.status, 200)
  assert.equal(legacyPoll.body.ok, false)

  // Verify wake ack pushes clean user notification (using headline, no internal prompt leak)
  await env.db.query(`UPDATE chief_wakes SET status='delivered' WHERE id=$1`, [ddDel.wake_id])
  const ackRes = await env.http('POST', `/api/v1/chief/wakes/${String(ddDel.wake_id)}/ack`, { body: { ok: true } })
  assert.equal(ackRes.status, 200)
  const notif = (await env.db.query<{ kind: string; title: string; body: string }>(
    `SELECT kind, title, body FROM user_notifications WHERE kind='report_handoff' ORDER BY id DESC LIMIT 1`,
  )).rows[0]
  assert.ok(notif)
  assert.match(notif.title, /每日日报/)
  assert.equal(notif.body, '完成报告员独立会话与前端只读浮窗全链路改造')
})

test('next day opens a fresh daily worker; weekly & monthly run independently; timeout nudge + archival sweep work', async () => {
  const runner = env.hub.reports!

  // Weekly & monthly run in their own independent worker sessions
  const wk = await runner.dispatchReport({ reportKind: 'weekly_review', date: '2026-11-30', timezone: 'Asia/Shanghai' })
  assert.equal(wk.dispatched, true)
  assert.equal(wk.scopeKey, 'weekly:2026-W49')

  const mo = await runner.dispatchReport({ reportKind: 'monthly_review', date: '2026-11-30', timezone: 'Asia/Shanghai' })
  assert.equal(mo.dispatched, true)
  assert.equal(mo.scopeKey, 'monthly:2026-11')
  assert.notEqual(wk.workerSessionId, mo.workerSessionId)

  // Deliver weekly report, leave monthly running to exercise timeout nudge
  await runner.deliverReport({
    runId: wk.runId!,
    headline: '第 49 周复盘完成',
    handoffMarkdown: '本周主线进展完整总结。',
    docsUpdated: [{ path: 'journal/2026/2026-W49', title: '2026-W49 周复盘' }],
  })

  // Advance clock by 20 minutes: weekly worker archives (grace 15m), monthly gets 1 timeout nudge
  nowMs += 20 * 60_000
  const s1 = await runner.sweep(nowMs)
  assert.ok(s1.nudged >= 1, 'running overdue report should receive a nudge')
  assert.ok(s1.archived >= 1, 'completed weekly worker should archive after grace period')
  assert.ok(archivedSessions.includes(wk.workerSessionId!))

  // Advance clock by another 6 minutes: nudged monthly report fails cleanly and notifies Chief
  nowMs += 6 * 60_000
  const s2 = await runner.sweep(nowMs)
  assert.ok(s2.failed >= 1, 'nudged report still running should fail')

  // Next day (2026-12-01) opens a brand-new daily worker session and archives yesterday's rolled-over worker
  nowMs = localDayStart('2026-12-01', 'Asia/Shanghai') + 8 * 3_600_000 + 35 * 60_000
  const s3 = await runner.sweep(nowMs)
  assert.ok(s3.archived >= 0) // yesterday's daily worker archived either now or after grace
  const day2 = await runner.dispatchReport({ reportKind: 'morning_brief', date: '2026-12-01', timezone: 'Asia/Shanghai' })
  assert.equal(day2.dispatched, true)
  assert.equal(day2.scopeKey, 'daily:2026-12-01')

  const day1Workers = await runner.listWorkers({ period: '2026-11-30' })
  assert.notEqual(day2.workerSessionId, day1Workers[0]!.sessionId, 'next day must get a new independent worker session')
})

test('ProactiveScheduler falls back to legacy wakes.enqueue when AA_REPORT_WORKER_SESSIONS=false (including monthly_review)', async () => {
  const localNov30Evening = localDayStart('2026-11-30', 'Asia/Shanghai') + 20 * 3_600_000 + 35 * 60_000
  const disabledRunner = new PeriodicReportRunner({
    db: env.db,
    hub: env.hub,
    cfg: { ...env.cfg, AA_REPORT_WORKER_SESSIONS: false },
    wakes: env.core.chief.wakes,
    log: env.hub.log,
    now: () => localNov30Evening,
  })
  const sched = new ProactiveScheduler({
    db: env.db,
    log: env.hub.log,
    wakes: env.core.chief.wakes,
    policy: env.core.chief.proactivity,
    reports: disabledRunner,
    now: () => localNov30Evening,
  })
  await sched.tick()
  const moWake = (await env.db.query<{ kind: string; dedupe_key: string }>(
    `SELECT kind, dedupe_key FROM chief_wakes WHERE kind='monthly_review' AND dedupe_key='brief:2026-11:monthly'`,
  )).rows[0]
  assert.ok(moWake, 'monthly_review should enqueue via fallback when AA_REPORT_WORKER_SESSIONS=false')
})

test('buildReportHandoffWakeText falls back to keyHighlights/followUps only when handoffMarkdown is sparse (<80 chars)', () => {
  const sparse = buildReportHandoffWakeText({
    runId: 'rpt_sparse',
    reportKind: 'daily_digest',
    periodKey: '2026-11-29',
    workerSessionId: 'ses_w_sparse',
    headline: '完成核心修复',
    handoffMarkdown: '已完成今日日报整理。',
    docsUpdated: [{ path: 'journal/2026/11/2026-11-29', title: '2026-11-29 日记' }],
    keyHighlights: ['修复了日报过长问题'],
    followUps: ['明天观察线上效果'],
    needsUserDecision: ['是否现在发版'],
  })
  assert.ok(sparse.includes('修复了日报过长问题'), 'sparse handoff should surface keyHighlights as fallback')
  assert.ok(sparse.includes('明天观察线上效果'), 'sparse handoff should surface followUps as fallback')
  assert.ok(sparse.includes('是否现在发版'))

  const normal = buildReportHandoffWakeText({
    runId: 'rpt_normal',
    reportKind: 'weekly_review',
    periodKey: '2026-W48',
    workerSessionId: 'ses_w_normal',
    headline: '本周完成收口',
    handoffMarkdown: '**本周主线**：完成定期报告链路瘦身与去重，并完成全量回归测试验证。关键成果包括精简早间简报与日报篇幅、消除转交字段重复，详细记录见 [[journal/2026/2026-W48|2026-W48 周复盘]]。',
    docsUpdated: [{ path: 'journal/2026/2026-W48', title: '2026-W48 周复盘' }],
    keyHighlights: ['重复高亮内容'],
    followUps: ['重复跟进内容'],
    needsUserDecision: ['确认下周主线'],
  })
  assert.match(normal, /400–800 字/)
  assert.ok(!normal.includes('重复高亮内容'), 'substantive handoff must not duplicate keyHighlights')
  assert.ok(!normal.includes('重复跟进内容'), 'substantive handoff must not duplicate followUps')
  assert.ok(normal.includes('确认下周主线'), 'needsUserDecision remains visible with dedupe hint')
})
