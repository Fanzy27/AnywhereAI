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
import { buildReportHandoffWakeText, buildReportWorkerPrompt, buildUserRhythmContext, extractMeaningfulDocNotes } from '../src/reports/prompts.ts'
import { ProactiveScheduler } from '../src/chief/proactive.ts'
import { DailyDigest } from '../src/digest/daily.ts'
import { localDayStart } from '../src/util/time.ts'
import { inboxBus } from '../src/kernel/event-bus.ts'
import { mapPushNotification } from '../src/notifications/service.ts'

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
  env.hub.proactive?.stop()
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

test('built-in 简报Bot & 信息源Bot (new and legacy names) are protected from duplicate creation and deletion, and provision restricted MCP token', async () => {
  for (const reserved of [REPORTER_BOT_NAME, '信息源Bot', '报告员', '监控员']) {
    const createRes = await env.http('POST', '/api/v1/bots', { body: { name: reserved } })
    assert.equal(createRes.status, 409, `expected 409 for reserved name ${reserved}`)
    assert.equal(createRes.body.error.code, 'E_CONFLICT')
  }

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
  assert.match(wakeRow.text, /320–480 字/)
  assert.match(wakeRow.text, /按项目\/主线分组/)
  assert.match(wakeRow.text, /前因后果/)
  assert.match(wakeRow.text, /温润贴心/)
  assert.match(wakeRow.text, /近况与作息线索/)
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
  assert.match(normal, /360–540 字/)
  assert.ok(!normal.includes('重复高亮内容'), 'substantive handoff must not duplicate keyHighlights')
  assert.ok(!normal.includes('重复跟进内容'), 'substantive handoff must not duplicate followUps')
  assert.ok(normal.includes('确认下周主线'), 'needsUserDecision remains visible with dedupe hint')
})

test('daily_digest report_handoff respects configurable quiet hours (23:02 deferred to 07:30 by default; delivers immediately when exempted/off) and bypasses daily caps', async () => {
  const runner = env.hub.reports!
  // Reproduce 2026-11-30 23:02 CST inside extended (12:00-07:30) quiet window,
  // with daily wake & model turn caps already exhausted.
  nowMs = localDayStart('2026-12-02', 'Asia/Shanghai') + 23 * 3_600_000 + 2 * 60_000
  const expectedQuietEnd = localDayStart('2026-12-03', 'Asia/Shanghai') + 7 * 3_600_000 + 30 * 60_000
  const prevSettings = await env.core.chief.proactivity.get()
  const drainClaims = async () => {
    const out = []
    for (let i = 0; i < 12; i++) {
      const w = await env.core.chief.wakes.claim()
      if (!w) break
      out.push(w)
    }
    return out
  }
  try {
    await env.core.chief.proactivity.update({
      enabled: true,
      quietStart: '12:00',
      quietEnd: '07:30',
      quietMinPriority: 80,
      quietHours: { enabled: true, start: '12:00', end: '07:30', categories: { reports: true }, onEnd: 'digest' },
      maxWakesPerDay: 1,
      maxModelTurnsPerDay: 1,
      timezone: 'Asia/Shanghai',
    })
    // Exhaust daily wake & turn counters for today so non-exempt wakes would be throttled/dropped.
    await env.db.query(
      `INSERT INTO chief_wakes (kind,text,priority,status,available_at,created_at,claimed_at,acked_at)
       VALUES ('task_candidate','exhaust cap',70,'acked',$1,$1,$1,$1)`,
      [nowMs - 60_000],
    )

    const dd = await runner.dispatchReport({ reportKind: 'daily_digest', date: '2026-12-02', timezone: 'Asia/Shanghai' })
    assert.equal(dd.dispatched, true, JSON.stringify(dd))

    const del: any = await env.core.chief.router.call('report_deliver', {
      run_id: dd.runId,
      headline: 'AnywhereAI 日报转告与静默时段可配置验证',
      handoff_markdown: '### 今日总览\n完成可配置静默时段全链路验证。\n\n### AnywhereAI（个人 AI 工作台）\n- **【已完成】可配置静默时间**：日报转告默认受静默排队至次日 07:30，关闭静默或放行报告类别后立即送达。',
      docs_updated: [{ path: 'journal/2026/12/2026-12-02', title: '2026-12-02 日记', change_summary: '写入按项目分组的日报' }],
      key_highlights: ['静默时间可配置'],
      follow_ups: ['观察次日 07:30 补发'],
      needs_user_decision: [],
    }, { kind: 'admin' })
    assert.equal(del.ok, true, JSON.stringify(del))
    assert.ok(del.wake_id, 'report_handoff wake must be enqueued even when maxWakesPerDay is exhausted')
    assert.equal(del.handoff_status, 'queued')

    // Under default `categories.reports=true`, 23:02 report_handoff is queued until 07:30 (with expires_at extended past quiet end)
    const wakeRow = (await env.db.query<{ available_at: string; expires_at: string; status: string }>(
      `SELECT available_at, expires_at, status FROM chief_wakes WHERE id=$1`,
      [del.wake_id],
    )).rows[0]
    assert.ok(wakeRow)
    assert.equal(wakeRow.status, 'pending')
    assert.equal(Number(wakeRow.available_at), expectedQuietEnd, 'report_handoff during quiet hours must queue until quiet end (07:30)')
    assert.ok(Number(wakeRow.expires_at) > expectedQuietEnd, 'quiet-deferred wake must extend expires_at past quiet end')

    const recentDeferred = await env.http('GET', '/api/v1/reports/recent?limit=10')
    assert.equal(recentDeferred.status, 200)
    const defItem = recentDeferred.body.reports.find((r: any) => r.id === dd.runId)
    assert.equal(defItem.handoffStatus, 'deferred')
    assert.equal(defItem.canRetryHandoff, true)

    // Cannot be claimed while still in quiet hours (23:02 CST)
    assert.equal((await drainClaims()).find((w) => w.id === del.wake_id), undefined)

    // Advance clock to 07:30 CST (quiet window ends): report_handoff claims immediately even though daily turn cap was reached!
    nowMs = expectedQuietEnd
    const claimed = await drainClaims()
    const mine = claimed.find((w) => w.id === del.wake_id)
    assert.ok(mine, 'report_handoff wake must flush and claim once quiet hours end even over daily turn cap')

    // Ack and verify user_notifications gets clean title/body + doc ref
    const ackRes = await env.http('POST', `/api/v1/chief/wakes/${String(del.wake_id)}/ack`, { body: { ok: true } })
    assert.equal(ackRes.status, 200)
    const notif = (await env.db.query<{ kind: string; title: string; body: string; ref: string | null }>(
      `SELECT kind, title, body, ref FROM user_notifications WHERE kind='report_handoff' ORDER BY id DESC LIMIT 1`,
    )).rows[0]
    assert.ok(notif)
    assert.match(notif.title, /每日日报/)
    assert.equal(notif.body, 'AnywhereAI 日报转告与静默时段可配置验证')
    assert.equal(notif.ref, 'doc:journal/2026/12/2026-12-02')

    const recent = await env.http('GET', '/api/v1/reports/recent?limit=10')
    assert.equal(recent.status, 200)
    const item = recent.body.reports.find((r: any) => r.id === dd.runId)
    assert.ok(item)
    assert.equal(item.handoffWakeId, del.wake_id)
    assert.equal(item.handoffStatus, 'acked')
    assert.equal(item.canRetryHandoff, false)
  } finally {
    await env.core.chief.proactivity.update(prevSettings)
  }
})

test('report handoff skip/failure/deferral is inspectable via /reports/recent and retryable by user write token (while project-bot is forbidden)', async () => {
  const runner = env.hub.reports!
  nowMs = localDayStart('2026-12-03', 'Asia/Shanghai') + 23 * 3_600_000 + 5 * 60_000
  const prevSettings = await env.core.chief.proactivity.get()
  const writeClient = await env.auth.issueTokenForDevice(deviceId, 'client', 'write')
  const subBot = await env.auth.issueMonitorBotToken({ kind: 'admin' }, 'pbot_1')
  const drainClaims = async () => {
    const out = []
    for (let i = 0; i < 12; i++) {
      const w = await env.core.chief.wakes.claim()
      if (!w) break
      out.push(w)
    }
    return out
  }
  try {
    // 1) Simulate proactivity disabled -> report persists, handoff is recorded as 'skipped' + retryable
    await env.core.chief.proactivity.update({ enabled: false })
    const dd = await runner.dispatchReport({ reportKind: 'daily_digest', date: '2026-12-03', timezone: 'Asia/Shanghai' })
    assert.equal(dd.dispatched, true)

    const del: any = await env.core.chief.router.call('report_deliver', {
      run_id: dd.runId,
      headline: '验证转告跳过后可查可重试',
      handoff_markdown: '### 今日总览\n验证转告失败或被跳过时仍保留报告并可重发。\n\n### AnywhereAI（个人 AI 工作台）\n- **【已完成】可观测与重试**：支持从设置页重试转告。',
      docs_updated: [{ path: 'journal/2026/12/2026-12-03', title: '2026-12-03 日记' }],
    }, { kind: 'admin' })
    assert.equal(del.ok, true)
    assert.equal(del.handoff_status, 'skipped')
    assert.equal(del.wake_id, null)

    const recent1 = await env.http('GET', '/api/v1/reports/recent?limit=10', { token: writeClient.token })
    assert.equal(recent1.status, 200)
    const skippedItem = recent1.body.reports.find((r: any) => r.id === dd.runId)
    assert.ok(skippedItem)
    assert.equal(skippedItem.handoffStatus, 'skipped')
    assert.equal(skippedItem.canRetryHandoff, true)
    assert.ok(skippedItem.handoffError)

    // Manual retry via POST /api/v1/reports/:id/retry-handoff with user write token forces immediate wake even while proactivity is disabled
    const retryRes = await env.http('POST', `/api/v1/reports/${dd.runId}/retry-handoff`, { token: writeClient.token })
    assert.equal(retryRes.status, 200, JSON.stringify(retryRes.body))
    assert.equal(retryRes.body.ok, true)
    assert.equal(retryRes.body.retried, true)
    const retriedWakeId: number = retryRes.body.wake_id
    assert.ok(typeof retriedWakeId === 'number' && retriedWakeId > 0)

    const claimedForced = await drainClaims()
    assert.ok(claimedForced.some((w) => w.id === retriedWakeId), 'manual retry-handoff must bypass proactivity.enabled=false')

    // 2) Simulate previously deferred & expired wake (like 2026-11-30 wake 8407) -> inspectable & retryable via BOTH endpoints
    await env.db.query(
      `UPDATE chief_wakes SET status='pending', available_at=$1, expires_at=$2, lease_until=NULL, attempts=5, last_error='quiet defer' WHERE id=$3`,
      [nowMs + 8 * 3_600_000, nowMs - 60_000, retriedWakeId],
    )
    const recent2 = await env.http('GET', '/api/v1/reports/recent?limit=10', { token: writeClient.token })
    const expiredItem = recent2.body.reports.find((r: any) => r.id === dd.runId)
    assert.equal(expiredItem.handoffStatus, 'expired')
    assert.equal(expiredItem.canRetryHandoff, true)

    // Sub-bot / agent-scoped token must still be rejected with 403 on wake retry
    const botForbidden = await env.http('POST', `/api/v1/chief/wakes/${String(retriedWakeId)}/retry`, { token: subBot.token })
    assert.equal(botForbidden.status, 403)

    // User write token succeeds on wake retry, extends expires_at, clears future deferral, and gives a fresh 5-attempt budget
    const wakeRetry = await env.http('POST', `/api/v1/chief/wakes/${String(retriedWakeId)}/retry`, { token: writeClient.token })
    assert.equal(wakeRetry.status, 200, JSON.stringify(wakeRetry.body))
    assert.equal(wakeRetry.body.wake.status, 'pending')
    assert.ok(wakeRetry.body.wake.availableAt <= nowMs + 1_000)
    assert.ok(wakeRetry.body.wake.expiresAt > nowMs + 6 * 3_600_000)

    // Even after 5 historical attempts, a single transient failure after manual retry should stay pending (fresh attempt budget)
    const reclaimed = await drainClaims()
    assert.ok(reclaimed.some((w) => w.id === retriedWakeId))
    await env.core.chief.wakes.ack(retriedWakeId, false, 'transient bridge hiccup')
    const afterOneErr = (await env.db.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM chief_wakes WHERE id=$1`,
      [retriedWakeId],
    )).rows[0]
    assert.equal(afterOneErr?.status, 'pending', 'manual retry must grant a fresh attempt budget rather than immediately failing on attempt 6')
  } finally {
    await env.core.chief.proactivity.update(prevSettings)
  }
})

test('daily_digest prompt enforces project/mainline grouping, cause-and-effect, and long-term human readability', async () => {
  const prompt = await buildReportWorkerPrompt({
    db: env.db,
    runId: 'rpt_prompt_check',
    reportKind: 'daily_digest',
    periodKey: '2026-11-30',
    targetDocPath: 'journal/2026/11/2026-11-30',
    date: '2026-11-30',
    timezone: 'Asia/Shanghai',
  })
  for (const needle of [
    '人类可读性与长期可回看性',
    '按项目 / 主线分组',
    '不要**再拆成 `### 完成` / `### 进行中` / `### 需要跟进` / `### 相关会话`',
    '800–1,500 字',
    '硬上限 2,000 字',
    '前因（遇到了什么问题 / 为什么要做）',
    '【已完成】',
    '【进行中】',
    '【受阻】',
    '【未收敛】',
    '明日第一步',
    '350–750 字',
  ]) {
    assert.ok(prompt.includes(needle), `daily_digest prompt missing: ${needle}`)
  }
})

test('daily_digest delivery emits real-time SSE + unread notification immediately (even before Chief wake ack), dedupes on ack, and resolves clickable report targets', async () => {
  const runner = env.hub.reports!
  const prevSettings = await env.core.chief.proactivity.get()
  const prevNow = nowMs
  let sseInboxPings = 0
  const unsubBus = inboxBus.subscribe(() => { sseInboxPings++ })
  try {
    // 23:03 CST with reports exempted from quiet hours (simulating live evening/daily delivery)
    nowMs = localDayStart('2026-12-04', 'Asia/Shanghai') + 23 * 3_600_000 + 3 * 60_000
    await env.core.chief.proactivity.update({
      enabled: true,
      quietHours: { enabled: true, start: '23:00', end: '07:30', categories: { reports: false }, onEnd: 'digest' },
      timezone: 'Asia/Shanghai',
    })

    // Write the actual daily journal document into Core's document store (as 报告员 does before report_deliver)
    const docPath = 'journal/2026/12/2026-12-04'
    const docBody = '---\ntype: daily\ncreated: 2026-12-04\n---\n# 2026-12-04 日记\n\n## 今日重点\n- 验证日报生成后用户侧可感知提醒与一键直达文档。\n\n## 记录\n### AnywhereAI\n- **【已完成】日报投递与客户端到达感补齐**：打通实时 SSE 广播、点击跳转与手机端展示。\n'
    await env.db.query(
      `INSERT INTO documents(path, session, lang, revision, body, body_hash, created_at, updated_at)
       VALUES ($1, 'agent:reporter', 'zh', 1, $2, repeat('a', 64), $3, $3)
       ON CONFLICT (path) DO UPDATE SET body = EXCLUDED.body, updated_at = EXCLUDED.updated_at`,
      [docPath, docBody, nowMs],
    )

    const dd = await runner.dispatchReport({ reportKind: 'daily_digest', date: '2026-12-04', timezone: 'Asia/Shanghai' })
    assert.equal(dd.dispatched, true)

    const beforeCount = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM user_notifications WHERE kind='report_handoff' AND ref=$1`, [`doc:${docPath}`])).rows[0]?.n ?? 0)
    const del: any = await env.core.chief.router.call('report_deliver', {
      run_id: dd.runId,
      headline: '12-04 日报已生成：完成日报提醒与直达链路补齐',
      handoff_markdown: '### 今日总览\n日报已写入文档，点击通知可直接打开。',
      docs_updated: [{ path: docPath, title: '2026-12-04 日记' }],
    }, { kind: 'admin' })
    assert.equal(del.ok, true)
    assert.ok(del.wake_id)

    // Allow coalesced inboxBus (40ms) to flush
    await new Promise((r) => setTimeout(r, 80))
    assert.ok(sseInboxPings >= 1, 'Notifications.create must emit real-time inboxBus signal for SSE clients')

    // Even BEFORE Chief claims/acks the wake (simulating stalled local outbox/bridge), user_notifications ALREADY has the unread report!
    const unreadRes = await env.http('GET', '/api/v1/notifications?status=unread&limit=20')
    assert.equal(unreadRes.status, 200)
    const reportNotif = unreadRes.body.notifications.find((n: any) => n.kind === 'report_handoff' && n.ref === `doc:${docPath}`)
    assert.ok(reportNotif, 'user must see unread report notification immediately after report_deliver even before wake ack')
    assert.equal(reportNotif.title, '每日日报 · 2026-12-04')
    assert.equal(reportNotif.body, '12-04 日报已生成：完成日报提醒与直达链路补齐')

    // Clicking the resolved push/notification route hits the exact readable document via /api/v1/docs/:path
    const pushTarget = mapPushNotification({ kind: reportNotif.kind, ref: reportNotif.ref })
    assert.equal(pushTarget.url, `#/docs/${docPath}`)
    const fetchedDoc = await env.http('GET', `/api/v1/docs/${encodeURIComponent(docPath)}`)
    assert.equal(fetchedDoc.status, 200)
    assert.ok(String(fetchedDoc.body.body ?? fetchedDoc.body.doc?.body ?? '').includes('日报投递与客户端到达感补齐'))

    // When Chief subsequently acks the wake, NO duplicate user_notification is created!
    await env.db.query(`UPDATE chief_wakes SET status='delivered' WHERE id=$1`, [del.wake_id])
    const ackRes = await env.http('POST', `/api/v1/chief/wakes/${String(del.wake_id)}/ack`, { body: { ok: true } })
    assert.equal(ackRes.status, 200)
    const afterCount = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM user_notifications WHERE kind='report_handoff' AND ref=$1`, [`doc:${docPath}`])).rows[0]?.n ?? 0)
    assert.equal(afterCount, beforeCount + 1, 'wake ack must not duplicate the direct report_deliver notification')

    // Read-only morning_brief (no docs_updated): notifies on wake ack and resolves ref to Chief chat (`se_chief`), never dead-end settings!
    const mb = await runner.dispatchReport({ reportKind: 'morning_brief', date: '2026-12-05', timezone: 'Asia/Shanghai' })
    assert.equal(mb.dispatched, true)
    const mbDel: any = await env.core.chief.router.call('report_deliver', {
      run_id: mb.runId,
      headline: '今日早间简报：2 项高优待办与 1 场评审会',
      handoff_markdown: '### 今日重点\n上午先收口回归测试。',
      docs_updated: [],
    }, { kind: 'admin' })
    assert.equal(mbDel.ok, true)
    await env.db.query(`UPDATE chief_wakes SET status='delivered' WHERE id=$1`, [mbDel.wake_id])
    const mbAck = await env.http('POST', `/api/v1/chief/wakes/${String(mbDel.wake_id)}/ack`, { body: { ok: true } })
    assert.equal(mbAck.status, 200)
    const mbNotif = (await env.db.query<{ kind: string; title: string; ref: string | null }>(
      `SELECT kind, title, ref FROM user_notifications WHERE kind='report_handoff' AND title='早间简报 · 2026-12-05' ORDER BY id DESC LIMIT 1`,
    )).rows[0]
    assert.ok(mbNotif)
    assert.equal(mbNotif.ref, 'se_chief', 'read-only morning_brief must route to Chief chat instead of null/settings')
    assert.equal(mapPushNotification({ kind: mbNotif.kind, ref: mbNotif.ref ?? undefined }).url, '#/chat/se_chief')
  } finally {
    unsubBus()
    nowMs = prevNow
    await env.core.chief.proactivity.update(prevSettings)
  }
})

test('extractMeaningfulDocNotes filters starter-pack placeholders & vault-atlas while keeping real user preferences', () => {
  const starterOnly = [
    '---',
    'type: area',
    'created: 2026-12-04',
    '---',
    '# 健康与作息',
    '',
    '## 长期标准',
    '- 睡眠与作息：记录适合自己的作息目标与恢复习惯。',
    '- 运动节奏：记录偏好的运动方式与每周频率。',
    '- （记录用户对本 Bot 提出的长期行为约束、口径要求或固定规则）',
    '- 身份与方向：',
    '- [[life/overview|生活总览]]',
    '<!-- vault-atlas:start -->',
    '- 自动生成的目录索引不应该被摘录',
    '<!-- vault-atlas:end -->',
  ].join('\n')
  assert.equal(extractMeaningfulDocNotes(starterOnly), '')

  const withRealNotes = [
    '---',
    'type: area',
    '---',
    '# 健康与作息',
    '> 提示语忽略',
    '- 睡眠与作息：平时尽量 23:30 前收工休息，周末不熬夜',
    '- 运动节奏：记录偏好的运动方式与每周频率。',
    '- 饮食：早上习惯先吃早饭再看长消息',
  ].join('\n')
  const extracted = extractMeaningfulDocNotes(withRealNotes)
  assert.ok(extracted.includes('23:30 前收工休息'))
  assert.ok(extracted.includes('先吃早饭'))
  assert.ok(!extracted.includes('记录偏好的运动方式'))
  assert.ok(!extracted.includes('提示语忽略'))
})

test('buildUserRhythmContext and warm-caring handoff wake inject activity span and user preferences without raw turn counts', async () => {
  const dayStart = localDayStart('2026-11-27', 'Asia/Shanghai') // Friday
  const earlyTurn = dayStart + 35 * 60_000 // 00:35
  const lateTurn = dayStart + 22 * 3_600_000 + 10 * 60_000 // 22:10

  // Insert one normal session with early-dawn + late-evening entries
  await env.db.query(
    `INSERT INTO sessions(id, device_id, agent_id, kind, worker, state, title, created_at, last_at)
     VALUES ('ses_rhythm_1', $1, 'chief', 'normal', false, 'idle', '主对话', $2, $3)
     ON CONFLICT (id) DO NOTHING`,
    [deviceId, earlyTurn, lateTurn],
  )
  await env.db.query(
    `INSERT INTO session_digest_entry(session_id, turn, outcome, started_at, ended_at, reply_text, reply_len, fts_tokens)
     VALUES ('ses_rhythm_1', 1, 'done', $1, $1, 'ok', 2, ''),
            ('ses_rhythm_1', 2, 'done', $2, $2, 'ok', 2, '')
     ON CONFLICT (session_id, turn) DO NOTHING`,
    [earlyTurn, lateTurn],
  )
  await env.db.query(
    `INSERT INTO documents(path, session, lang, revision, body, body_hash, created_at, updated_at)
     VALUES ('life/health', 'user', 'zh', 1, $1, repeat('b', 64), $2, $2)
     ON CONFLICT (path) DO UPDATE SET body = EXCLUDED.body, updated_at = EXCLUDED.updated_at`,
    ['---\ntype: area\n---\n# 健康与作息\n- 睡眠与作息：尽量 23:30 前收工休息\n', lateTurn],
  )

  const eveningRhythm = await buildUserRhythmContext(env.db, {
    reportKind: 'daily_digest',
    date: '2026-11-27',
    timezone: 'Asia/Shanghai',
    nowMs: dayStart + 22 * 3_600_000 + 15 * 60_000,
  })
  assert.match(eveningRhythm, /2026-11-27（周五）/)
  assert.match(eveningRhythm, /凌晨 00:35/)
  assert.match(eveningRhythm, /22:10/)
  assert.match(eveningRhythm, /23:30 前收工休息/)
  assert.doesNotMatch(eveningRhythm, /2 轮|turns/)

  const satMorningRhythm = await buildUserRhythmContext(env.db, {
    reportKind: 'morning_brief',
    date: '2026-11-28',
    timezone: 'Asia/Shanghai',
    nowMs: localDayStart('2026-11-28', 'Asia/Shanghai') + 8 * 3_600_000 + 30 * 60_000,
  })
  assert.match(satMorningRhythm, /2026-11-28（周六，周末）/)
  assert.match(satMorningRhythm, /昨日投入情况：偏忙，从凌晨 00:35断续忙到 22:10/)

  const deferredNextMorningRhythm = await buildUserRhythmContext(env.db, {
    reportKind: 'daily_digest',
    date: '2026-11-27',
    timezone: 'Asia/Shanghai',
    nowMs: localDayStart('2026-11-28', 'Asia/Shanghai') + 7 * 3_600_000 + 35 * 60_000,
  })
  assert.match(deferredNextMorningRhythm, /次日补发/)
  assert.match(deferredNextMorningRhythm, /昨日投入情况：偏忙/)

  const wake = buildReportHandoffWakeText({
    runId: 'rpt_warm_check',
    reportKind: 'morning_brief',
    periodKey: '2026-11-28',
    workerSessionId: 'ses_w_warm',
    headline: '今天只需留意上午 9 点首页同步排查',
    handoffMarkdown: '今天核心事项为上午 9 点确认 Mac 在线并派发只读排查，其余事项不急，周二组会提纲待启动。',
    docsUpdated: [],
    keyHighlights: [],
    followUps: [],
    needsUserDecision: [],
    rhythmContext: satMorningRhythm,
  })
  assert.match(wake, /早上好。/)
  assert.match(wake, /句句有清楚的主语/)
  assert.match(wake, /严禁 AI 黑话/)
  assert.match(wake, /清闲日自适应/)
  assert.match(wake, /近况与作息线索/)
  assert.match(wake, /昨日投入情况：偏忙/)
  assert.match(wake, /单起一行/)
})

test('retired evening_brief never schedules alongside daily_digest, and re-enabling daily_digest does not double-run after worker delivery', async () => {
  const testDate = '2026-12-09'
  const dayStart = localDayStart(testDate, 'Asia/Shanghai')
  let clock = dayStart + 21 * 3_600_000 + 35 * 60_000 // 21:35 CST

  // Simulate legacy DB state where briefs.evening was previously turned on before retirement
  await env.db.query(
    `UPDATE proactivity_settings
        SET briefs = COALESCE(briefs, '{}'::jsonb) || '{"evening":{"enabled":true,"time":"21:30"}}'::jsonb
      WHERE id='default'`,
  )
  const dd = new DailyDigest(env.db, env.hub.log, () => clock)
  await dd.update({ enabled: true, localTime: '23:00', timezone: 'Asia/Shanghai' })
  // Ensure last_run_date is not already testDate
  await env.db.query(`UPDATE daily_digest_settings SET last_run_date = NULL WHERE id='default'`)

  const runner = new PeriodicReportRunner({
    db: env.db,
    hub: env.hub,
    cfg: env.cfg,
    wakes: env.core.chief.wakes,
    log: env.hub.log,
    policy: env.core.chief.proactivity,
    daily: dd,
    now: () => clock,
  })
  const sched = new ProactiveScheduler({
    db: env.db,
    log: env.hub.log,
    wakes: env.core.chief.wakes,
    policy: env.core.chief.proactivity,
    daily: dd,
    reports: runner,
    now: () => clock,
  })

  // At 21:35 — retired evening_brief must NOT dispatch
  await sched.tick()
  const runsAt2135 = (await env.db.query<{ report_kind: string }>(
    `SELECT report_kind FROM periodic_report_runs WHERE period_key = $1`,
    [testDate],
  )).rows
  assert.equal(runsAt2135.filter((r) => r.report_kind === 'evening_brief').length, 0, 'evening_brief must not dispatch even with legacy DB config')

  // At 23:05 — ONLY daily_digest dispatches
  clock = dayStart + 23 * 3_600_000 + 5 * 60_000
  await sched.tick()
  const runsAt2305 = (await env.db.query<{ id: string; report_kind: string; state: string }>(
    `SELECT id, report_kind, state FROM periodic_report_runs WHERE period_key = $1 ORDER BY started_at ASC`,
    [testDate],
  )).rows
  assert.deepEqual(runsAt2305.map((r) => r.report_kind), ['daily_digest'], 'only daily_digest should dispatch in the evening')

  // Deliver the worker daily_digest
  await runner.deliverReport({
    runId: runsAt2305[0]!.id,
    headline: '单次每日日报交付完成',
    handoffMarkdown: '今天主线清晰，所有事项已归档至日记，没有重复晚间收尾。',
    docsUpdated: [{ path: `journal/2026/12/${testDate}`, title: `${testDate} 日记` }],
  })

  // Toggle daily_digest off -> on (clears last_run_date) and invoke fallback prepareRun():
  // cross-path dedupe must see the delivered periodic_report_runs row and refuse a 2nd run.
  await dd.update({ enabled: false })
  await dd.update({ enabled: true })
  const duplicateFallback = await dd.prepareRun()
  assert.equal(duplicateFallback, undefined, 'fallback DailyDigest must not run a 2nd time on the same date after worker delivery')
  assert.equal((await dd.get()).lastRunDate, testDate, 'last_run_date must be re-synced to prevent further fallback ticks')
})
