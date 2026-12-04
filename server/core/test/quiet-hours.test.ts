/**
 * Configurable Quiet Hours — boundary & end-to-end tests:
 *  1. Pure boundary matrix: default 23:00–07:30 enabled, overnight (start > end), same-day (start < end),
 *     equal start == end treated as off, independent enabled toggle, timezone awareness, category classification.
 *  2. REST API (`GET/PATCH /api/v1/proactivity`) persistence, defaults, validation (bad HH:mm, bad timezone, bad onEnd).
 *  3. Daily report / review handoff (`report_handoff`) default quiet behavior (23:02 -> 07:30) + configurable exemption/disable
 *     + live reconciliation when quiet hours is toggled off mid-window.
 *  4. Approval cards (`app_request` / `waiting_user`, `approval_waiting`, `task_review`) and urgent messages
 *     (`urgency: 'urgent'|'critical'`, `reminder_due`, `calendar_soon`, high-risk `proposal`) penetrate by default
 *     and become quiet-governed when explicitly enabled in `categories`.
 *  5. End-of-quiet queue handling (`onEnd: 'digest'` vs `onEnd: 'drop'`) end-to-end across BOTH Chief wakes and
 *     encrypted Web Push notifications.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, ev, nodeHello, waitFor, stopShared } from './helpers.ts'
import {
  DEFAULT_QUIET_CATEGORIES,
  DEFAULT_QUIET_HOURS,
  classifyQuietCategory,
  evaluateQuietHours,
  isQuietWindowActive,
  quietWindowEndAt,
  type QuietHoursConfig,
} from '../src/chief/proactivity.ts'
import { PeriodicReportRunner, REPORTER_BOT_NAME } from '../src/reports/runner.ts'
import { emitTaskCandidate } from '../src/extract/notify.ts'

const at = (iso: string): number => Date.parse(iso)

function decryptAes128Gcm(body: Buffer, uaEcdh: ReturnType<typeof createECDH>, authSecret: Buffer): Buffer {
  const salt = body.subarray(0, 16)
  const idlen = body.readUInt8(20)
  const asPub = body.subarray(21, 21 + idlen)
  const enc = body.subarray(21 + idlen)
  const ciphertext = enc.subarray(0, enc.length - 16)
  const authTag = enc.subarray(enc.length - 16)
  const uaPub = uaEcdh.getPublicKey()
  const shared = uaEcdh.computeSecret(asPub)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), uaPub, asPub])
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32))
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12))
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(authTag)
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  assert.equal(plain[plain.length - 1], 0x02)
  return plain.subarray(0, plain.length - 1)
}

test('boundary matrix: toggle, cross-midnight (23:00–07:30), same-day (01:00–06:00), equal-as-off, timezone, and category classification', () => {
  // 1) Defaults match existing behavior: 23:00–07:30, enabled=true, reports/proactive silenced, approval/urgent bypass, digest on end
  assert.equal(DEFAULT_QUIET_HOURS.enabled, true)
  assert.equal(DEFAULT_QUIET_HOURS.start, '23:00')
  assert.equal(DEFAULT_QUIET_HOURS.end, '07:30')
  assert.equal(DEFAULT_QUIET_HOURS.onEnd, 'digest')
  assert.deepEqual(DEFAULT_QUIET_CATEGORIES, { reports: true, proactive: true, approval: false, urgent: false })

  // 2) Cross-midnight 23:00–07:30 (Asia/Shanghai)
  const overnight: QuietHoursConfig = { ...DEFAULT_QUIET_HOURS, timezone: 'Asia/Shanghai' }
  assert.equal(isQuietWindowActive(overnight, at('2026-11-30T22:59:00+08:00')), false, '22:59 before start')
  assert.equal(isQuietWindowActive(overnight, at('2026-11-30T23:00:00+08:00')), true, '23:00 exact start (inclusive)')
  assert.equal(isQuietWindowActive(overnight, at('2026-11-30T23:02:00+08:00')), true, '23:02 inside cross-midnight window')
  assert.equal(isQuietWindowActive(overnight, at('2026-11-30T23:59:00+08:00')), true, '23:59 before midnight')
  assert.equal(isQuietWindowActive(overnight, at('2026-12-01T00:00:00+08:00')), true, '00:00 exact midnight')
  assert.equal(isQuietWindowActive(overnight, at('2026-12-01T07:29:00+08:00')), true, '07:29 one minute before end')
  assert.equal(isQuietWindowActive(overnight, at('2026-12-01T07:30:00+08:00')), false, '07:30 exact end (exclusive)')
  assert.equal(quietWindowEndAt(overnight, at('2026-11-30T23:02:00+08:00')), at('2026-12-01T07:30:00+08:00'), '23:02 -> next day 07:30')
  assert.equal(quietWindowEndAt(overnight, at('2026-12-01T00:05:00+08:00')), at('2026-12-01T07:30:00+08:00'), '00:05 -> same day 07:30')

  // 3) Same-day interval 01:00–06:00 (start < end)
  const sameDay: QuietHoursConfig = { ...overnight, start: '01:00', end: '06:00' }
  assert.equal(isQuietWindowActive(sameDay, at('2026-12-01T00:59:00+08:00')), false, '00:59 outside same-day window')
  assert.equal(isQuietWindowActive(sameDay, at('2026-12-01T01:00:00+08:00')), true, '01:00 exact start (inclusive)')
  assert.equal(isQuietWindowActive(sameDay, at('2026-12-01T03:30:00+08:00')), true, '03:30 inside same-day window')
  assert.equal(isQuietWindowActive(sameDay, at('2026-12-01T05:59:00+08:00')), true, '05:59 inside same-day window')
  assert.equal(isQuietWindowActive(sameDay, at('2026-12-01T06:00:00+08:00')), false, '06:00 exact end (exclusive)')
  assert.equal(isQuietWindowActive(sameDay, at('2026-11-30T23:02:00+08:00')), false, '23:02 outside 01:00–06:00')
  assert.equal(quietWindowEndAt(sameDay, at('2026-12-01T01:15:00+08:00')), at('2026-12-01T06:00:00+08:00'), '01:15 -> same day 06:00')

  // 4) Start == end treated as off
  for (const eq of ['00:00', '23:00', '07:30']) {
    const cfg: QuietHoursConfig = { ...overnight, start: eq, end: eq }
    assert.equal(isQuietWindowActive(cfg, at(`2026-12-01T${eq}:00+08:00`)), false, `${eq}==${eq} must disable quiet hours`)
    assert.equal(isQuietWindowActive(cfg, at('2026-11-30T23:02:00+08:00')), false)
  }

  // 5) Toggle enabled=false disables quiet hours even inside 23:00–07:30
  const disabled: QuietHoursConfig = { ...overnight, enabled: false }
  assert.equal(isQuietWindowActive(disabled, at('2026-11-30T23:02:00+08:00')), false)
  assert.equal(quietWindowEndAt(disabled, at('2026-11-30T23:02:00+08:00')), at('2026-11-30T23:02:00+08:00'))

  // 6) Timezone difference at the same UTC instant (2026-11-30T15:02:00Z = 23:02 CST = 10:02 EST)
  const utcInstant = at('2026-11-30T15:02:00Z')
  assert.equal(isQuietWindowActive({ ...overnight, timezone: 'Asia/Shanghai' }, utcInstant), true)
  assert.equal(isQuietWindowActive({ ...overnight, timezone: 'America/New_York' }, utcInstant), false)

  // 7) Category classification & configurability
  assert.equal(classifyQuietCategory({ kind: 'report_handoff', priority: 68 }), 'reports')
  assert.equal(classifyQuietCategory({ kind: 'daily_digest', priority: 60 }), 'reports')
  assert.equal(classifyQuietCategory({ kind: 'weekly_review', priority: 65 }), 'reports')
  assert.equal(classifyQuietCategory({ kind: 'waiting_user', priority: 90 }), 'approval')
  assert.equal(classifyQuietCategory({ kind: 'approval_waiting', priority: 60 }), 'approval')
  assert.equal(classifyQuietCategory({ kind: 'task_review', priority: 80 }), 'approval')
  assert.equal(classifyQuietCategory({ kind: 'task_candidate', priority: 82, urgency: 'urgent' }), 'urgent')
  assert.equal(classifyQuietCategory({ kind: 'reminder_due', priority: 85 }), 'urgent')
  assert.equal(classifyQuietCategory({ kind: 'proposal', priority: 90 }), 'urgent')
  assert.equal(classifyQuietCategory({ kind: 'proposal', priority: 75 }), 'proactive')
  assert.equal(classifyQuietCategory({ kind: 'todo_due', priority: 75 }), 'proactive')

  // Approval card (priority 90) penetrates by default, and IS silenced when categories.approval=true
  const defaultEval = evaluateQuietHours({ quietHours: overnight, quietMinPriority: 80 }, at('2026-11-30T23:02:00+08:00'), { kind: 'waiting_user', priority: 90 })
  assert.equal(defaultEval.silenced, false)
  assert.equal(defaultEval.category, 'approval')

  const quietApproval = evaluateQuietHours(
    { quietHours: { ...overnight, categories: { ...overnight.categories, approval: true } }, quietMinPriority: 80 },
    at('2026-11-30T23:02:00+08:00'),
    { kind: 'waiting_user', priority: 90 },
  )
  assert.equal(quietApproval.silenced, true)
  assert.equal(quietApproval.releaseAt, at('2026-12-01T07:30:00+08:00'))
})

test('REST API /api/v1/proactivity returns defaults, validates quietHours payloads, and persists updates', async () => {
  const env = await makeEnv()
  try {
    const initial = await env.http('GET', '/api/v1/proactivity')
    assert.equal(initial.status, 200)
    assert.equal(initial.body.settings.quietEnabled, true)
    assert.equal(initial.body.settings.quietStart, '23:00')
    assert.equal(initial.body.settings.quietEnd, '07:30')
    assert.deepEqual(initial.body.settings.quietHours, {
      enabled: true,
      start: '23:00',
      end: '07:30',
      timezone: 'Asia/Shanghai',
      categories: { reports: true, proactive: true, approval: false, urgent: false },
      onEnd: 'digest',
    })

    // Validation rejects bad time, bad timezone, bad onEnd
    const badTime = await env.http('PATCH', '/api/v1/proactivity', { body: { quietHours: { start: '25:00' } } })
    assert.equal(badTime.status, 400)
    const badTz = await env.http('PATCH', '/api/v1/proactivity', { body: { quietHours: { timezone: 'Mars/Olympus' } } })
    assert.equal(badTz.status, 400)
    const badOnEnd = await env.http('PATCH', '/api/v1/proactivity', { body: { quietHours: { onEnd: 'archive' } } })
    assert.equal(badOnEnd.status, 400)

    // Valid custom update persists across GET
    const patched = await env.http('PATCH', '/api/v1/proactivity', {
      body: {
        quietHours: {
          enabled: true,
          start: '01:00',
          end: '06:00',
          timezone: 'America/Los_Angeles',
          categories: { reports: false, approval: true },
          onEnd: 'drop',
        },
      },
    })
    assert.equal(patched.status, 200)
    assert.deepEqual(patched.body.settings.quietHours, {
      enabled: true,
      start: '01:00',
      end: '06:00',
      timezone: 'America/Los_Angeles',
      categories: { reports: false, proactive: true, approval: true, urgent: false },
      onEnd: 'drop',
    })
    assert.equal(patched.body.settings.quietStart, '01:00')
    assert.equal(patched.body.settings.quietEnd, '06:00')

    const reloaded = await env.http('GET', '/api/v1/proactivity')
    assert.deepEqual(reloaded.body.settings.quietHours, patched.body.settings.quietHours)
  } finally {
    await env.close()
    await stopShared()
  }
})

test('end-to-end wakes & report handoff: default 23:02 quiet deferral -> digest flush vs drop, approval/urgent penetration, and mid-window toggle release', async () => {
  let clock = at('2026-11-30T23:02:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => clock, docNow: () => clock })
  const pair = await env.pairDevice('quiet-e2e-host')
  const dev = new TestDevice(env, pair.token, 'quiet-e2e-host')
  const decl = (id: string, kind: string, name: string) => ({
    ...(nodeHello().agents[0] as any),
    id,
    kind,
    name,
    engine: { runtime: 'dsh', model: 'deepseek-v4.1' },
  })
  dev.agents = [decl('chief', 'super', 'Anywhere'), decl('ag_reporter', 'server-bot', REPORTER_BOT_NAME)]
  const liveSessions = new Map<string, Record<string, unknown>>()
  dev.handlers.set('node.session.open', (p: any) => {
    const meta = { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: 'chief', writes: false, worker: true, permissionMode: 'read' }
    liveSessions.set(p.sessionId, meta)
    return { session: meta }
  })
  dev.handlers.set('node.session.list', (p: any) => ({ sessions: [...liveSessions.values()].filter((s) => s['agentId'] === p.agentId) }))
  dev.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
  dev.handlers.set('node.session.archive', () => ({ archived: true }))

  try {
    env.hub.proactive?.stop()
    await dev.connect()
    const runner = new PeriodicReportRunner({
      db: env.db,
      hub: env.hub,
      cfg: env.cfg,
      wakes: env.core.chief.wakes,
      log: env.hub.log,
      policy: env.core.chief.proactivity,
      daily: env.hub.dailyDigest,
      now: () => clock,
    })
    env.hub.reports = runner

    // ── Part A: 2026-11-30 23:02 CST under default settings (23:00–07:30, onEnd='digest') ──
    const dd = await runner.dispatchReport({ reportKind: 'daily_digest', date: '2026-11-30', timezone: 'Asia/Shanghai' })
    assert.equal(dd.dispatched, true)
    const del: any = await env.core.chief.router.call('report_deliver', {
      run_id: dd.runId,
      headline: '11-30 每日日报（默认受静默排队）',
      handoff_markdown: '### 今日总览\n完成静默时段可配置改造。\n\n### AnywhereAI\n- **【已完成】静默策略引擎**：支持跨午夜与当天区间。',
      docs_updated: [{ path: 'journal/2026/11/2026-11-30', title: '2026-11-30 日记' }],
    }, { kind: 'admin' })
    assert.equal(del.ok, true)
    const rptWakeId: number = del.wake_id

    // Also enqueue 2 more silenced wakes during quiet hours (normal task_candidate & todo_due)
    const candWakeId = await env.core.chief.wakes.enqueue({
      kind: 'task_candidate',
      priority: 70,
      hidden: true,
      dedupeKey: 'quiet-digest-cand-1',
      text: '发现一个普通待办候选：整理下周会议纪要',
      payload: { title: '整理下周会议纪要', urgency: 'normal' },
    })
    clock = at('2026-12-01T00:15:00+08:00')
    const todoWakeId = await env.core.chief.wakes.enqueue({
      kind: 'todo_due',
      priority: 75,
      hidden: true,
      dedupeKey: 'quiet-digest-todo-1',
      text: '待办跟进提醒：1 项今天到期',
      payload: { title: '提交周报', overdueCount: 0, dueTodayCount: 1, upcomingCount: 0 },
    })
    assert.ok(candWakeId && todoWakeId)

    // Meanwhile, approval_waiting & urgent task_candidate & reminder_due MUST penetrate immediately at 00:15!
    await env.db.query(
      `INSERT INTO sessions(id,agent_id,state,kind,title,privacy,created_at,last_at) VALUES('ses_wait_quiet','claude','waiting_user','normal','Deploy Prod','normal',$1,$1)`,
      [clock],
    )
    const approvalWakeId = await env.core.chief.wakes.enqueue({
      kind: 'approval_waiting',
      priority: 60,
      hidden: true,
      dedupeKey: 'quiet-pierce-approval-1',
      text: '会话「Deploy Prod」正在等待你的审批确认',
      payload: { sessionId: 'ses_wait_quiet', title: 'Deploy Prod' },
    })
    const urgentWakeId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 85,
      hidden: true,
      dedupeKey: 'quiet-pierce-rem-1',
      text: '紧急提醒：检查线上告警',
      payload: { title: '检查线上告警' },
    })
    await env.db.query(
      `INSERT INTO information_sources(id,kind,name,created_at,updated_at) VALUES('src_q','wechat','WX',$1,$1) ON CONFLICT (id) DO NOTHING`,
      [clock],
    )
    await env.db.query(
      `INSERT INTO candidates(id,source_id,kind,title,confidence,payload,evidence,status,created_at) VALUES('cnd_quiet_urg_1','src_q','task','线上故障紧急处理',0.95,'{"urgency":"urgent"}'::jsonb,'[]'::jsonb,'pending',$1)`,
      [clock],
    )
    emitTaskCandidate(env.core.chief.events, {
      id: 'cnd_quiet_urg_1',
      sourceId: 'src_q',
      kind: 'task',
      title: '线上故障紧急处理',
      confidence: 0.95,
      evidence: [],
      status: 'pending',
      createdAt: clock,
      payload: { goal: '立刻排查', urgency: 'urgent' },
    })
    await new Promise((r) => setTimeout(r, 60))

    // Claim during quiet hours (00:15): ONLY approval + urgent + urgent task_candidate claim; the 3 silenced wakes stay queued!
    const claimedDuringQuiet = []
    for (let i = 0; i < 6; i++) {
      const w = await env.core.chief.wakes.claim()
      if (!w) break
      claimedDuringQuiet.push(w)
      await env.core.chief.wakes.ack(w.id, true)
    }
    const quietClaimedIds = new Set(claimedDuringQuiet.map((w) => w.id))
    assert.ok(quietClaimedIds.has(approvalWakeId!), 'approval_waiting must penetrate quiet hours by default even at priority 60')
    assert.ok(quietClaimedIds.has(urgentWakeId!), 'reminder_due (urgent) must penetrate quiet hours by default')
    assert.ok(claimedDuringQuiet.some((w) => w.kind === 'task_candidate' && w.priority === 82), 'urgent task_candidate must penetrate quiet hours')
    assert.ok(!quietClaimedIds.has(rptWakeId), 'report_handoff must stay queued during quiet hours')
    assert.ok(!quietClaimedIds.has(candWakeId!), 'normal task_candidate must stay queued during quiet hours')
    assert.ok(!quietClaimedIds.has(todoWakeId!), 'todo_due must stay queued during quiet hours')

    // At 07:29 CST (1 minute before quiet end): STILL nothing claimable
    clock = at('2026-12-01T07:29:00+08:00')
    assert.equal(await env.core.chief.wakes.claim(), undefined, '07:29 is still inside quiet hours')

    // At 07:30 CST (exact quiet end): the 3 queued wakes coalesce into ONE `quiet_digest` summary wake!
    clock = at('2026-12-01T07:30:00+08:00')
    const digestWake = await env.core.chief.wakes.claim()
    assert.ok(digestWake, 'at 07:30 quiet_digest wake must be claimed')
    assert.equal(digestWake!.kind, 'quiet_digest')
    assert.equal(digestWake!.payload['mergedCount'], 3)
    assert.deepEqual(digestWake!.payload['mergedWakeIds'], [rptWakeId, candWakeId, todoWakeId])
    assert.match(digestWake!.text, /静默期汇总补发（共 3 条）/)
    assert.match(digestWake!.text, /11-30 每日日报|完成静默时段可配置改造/)
    assert.ok(digestWake!.text.includes(`[[worker:${dd.workerSessionId}|`), 'quiet_digest must preserve report worker chip')
    assert.match(digestWake!.text, /整理下周会议纪要/)
    assert.match(digestWake!.text, /待办跟进提醒/)

    // No duplicate individual wakes remain claimable
    assert.equal(await env.core.chief.wakes.claim(), undefined)

    // Acking quiet_digest via HTTP route acks ALL 3 merged source wakes AND emits clean summary notification!
    const ackRes = await env.http('POST', `/api/v1/chief/wakes/${String(digestWake!.id)}/ack`, { body: { ok: true } })
    assert.equal(ackRes.status, 200)
    const mergedStatuses = (await env.db.query<{ id: number; status: string }>(
      `SELECT id, status FROM chief_wakes WHERE id = ANY($1::bigint[]) ORDER BY id`,
      [[rptWakeId, candWakeId, todoWakeId]],
    )).rows
    assert.deepEqual(mergedStatuses.map((r) => r.status), ['acked', 'acked', 'acked'], 'acking quiet_digest must ack all merged source wakes')

    const recentAfterDigest = await env.http('GET', '/api/v1/reports/recent?limit=10')
    const rptItem = recentAfterDigest.body.reports.find((r: any) => r.id === dd.runId)
    assert.equal(rptItem?.handoffStatus, 'acked', 'report handoff status must reflect acked after quiet_digest ack')

    const digestNotif = (await env.db.query<{ kind: string; title: string; body: string; ref: string | null }>(
      `SELECT kind, title, body, ref FROM user_notifications WHERE kind='quiet_digest' ORDER BY id DESC LIMIT 1`,
    )).rows[0]
    assert.ok(digestNotif)
    assert.equal(digestNotif!.title, '静默期汇总（3 条）')
    assert.equal(digestNotif!.ref, 'doc:journal/2026/11/2026-11-30')

    // ── Part B: `onEnd: 'drop'` drops quiet-queued wakes when quiet hours end ──
    clock = at('2026-12-01T23:10:00+08:00')
    await env.http('PATCH', '/api/v1/proactivity', {
      body: { quietHours: { enabled: true, start: '23:00', end: '07:30', onEnd: 'drop', categories: { reports: true, proactive: true, approval: false, urgent: false } } },
    })
    const dropId1 = await env.core.chief.wakes.enqueue({
      kind: 'report_handoff',
      priority: 68,
      hidden: true,
      dedupeKey: 'quiet-drop-rpt-1',
      text: '12-01 日报（结束后应丢弃）',
      payload: { reportLabel: '每日日报', periodKey: '2026-12-01', headline: '应被丢弃' },
    })
    const dropId2 = await env.core.chief.wakes.enqueue({
      kind: 'todo_due',
      priority: 75,
      hidden: true,
      dedupeKey: 'quiet-drop-todo-1',
      text: '待办提醒（结束后应丢弃）',
    })
    assert.ok(dropId1 && dropId2)
    // Still pending during quiet hours
    const midStatus = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id = ANY($1::bigint[])`, [[dropId1, dropId2]])).rows
    assert.deepEqual(midStatus.map((r) => r.status), ['pending', 'pending'])

    // Advance to 07:30 CST -> claim() flushes queue with onEnd='drop' and returns undefined
    clock = at('2026-12-02T07:30:00+08:00')
    assert.equal(await env.core.chief.wakes.claim(), undefined, 'onEnd=drop must deliver nothing after quiet hours')
    const droppedRows = (await env.db.query<{ status: string; last_error: string | null }>(
      `SELECT status, last_error FROM chief_wakes WHERE id = ANY($1::bigint[]) ORDER BY id`,
      [[dropId1, dropId2]],
    )).rows
    assert.deepEqual(droppedRows, [
      { status: 'dropped', last_error: 'quiet_hours_dropped' },
      { status: 'dropped', last_error: 'quiet_hours_dropped' },
    ])

    // ── Part C: Configurable approval/urgent silencing AND mid-window toggle OFF releases queued wake ──
    clock = at('2026-12-02T23:10:00+08:00')
    await env.http('PATCH', '/api/v1/proactivity', {
      body: { quietHours: { enabled: true, start: '23:00', end: '07:30', onEnd: 'digest', categories: { reports: true, proactive: true, approval: true, urgent: true } } },
    })
    const silencedApproval = await env.core.chief.wakes.enqueue({
      kind: 'approval_waiting',
      priority: 60,
      hidden: true,
      dedupeKey: 'quiet-optin-approval-1',
      text: '配置为受静默的审批提醒',
      payload: { sessionId: 'ses_wait_quiet' },
    })
    const silencedUrgent = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 85,
      hidden: true,
      dedupeKey: 'quiet-optin-urgent-1',
      text: '配置为受静默的紧急提醒',
    })
    assert.ok(silencedApproval && silencedUrgent)
    assert.equal(await env.core.chief.wakes.claim(), undefined, 'when approval & urgent are explicitly enabled in quiet categories, they are queued')

    // Now user toggles quiet hours OFF at 23:15 -> reconcileQuietQueue releases them immediately!
    clock = at('2026-12-02T23:15:00+08:00')
    await env.http('PATCH', '/api/v1/proactivity', { body: { quietHours: { enabled: false } } })
    const rel1 = await env.core.chief.wakes.claim()
    const rel2 = await env.core.chief.wakes.claim()
    const relIds = new Set([rel1?.id, rel2?.id])
    assert.ok(relIds.has(silencedApproval!) && relIds.has(silencedUrgent!), 'disabling quiet hours mid-window must immediately release queued wakes')
    if (rel1) await env.core.chief.wakes.ack(rel1.id, true)
    if (rel2) await env.core.chief.wakes.ack(rel2.id, true)

    // ── Part D: Same-day custom window (01:00–06:00) lets 23:02 report deliver immediately & queues 02:30 report until 06:00 ──
    clock = at('2026-12-03T23:02:00+08:00')
    await env.http('PATCH', '/api/v1/proactivity', {
      body: { quietHours: { enabled: true, start: '01:00', end: '06:00', onEnd: 'digest', categories: { reports: true, proactive: true, approval: false, urgent: false } } },
    })
    const nightRpt = await env.core.chief.wakes.enqueue({
      kind: 'report_handoff',
      priority: 68,
      hidden: true,
      dedupeKey: 'sameday-2302-rpt',
      text: '23:02 日报在 01:00–06:00 窗口外立即送达',
    })
    const claimedNight = await env.core.chief.wakes.claim()
    assert.equal(claimedNight?.id, nightRpt, '23:02 is outside same-day 01:00–06:00 quiet window')
    await env.core.chief.wakes.ack(nightRpt!, true)

    clock = at('2026-12-04T02:30:00+08:00')
    const earlyRpt = await env.core.chief.wakes.enqueue({
      kind: 'report_handoff',
      priority: 68,
      hidden: true,
      dedupeKey: 'sameday-0230-rpt',
      text: '02:30 报告在 01:00–06:00 窗口内排队至 06:00',
    })
    assert.equal(await env.core.chief.wakes.claim(), undefined, '02:30 is inside 01:00–06:00')
    clock = at('2026-12-04T06:00:00+08:00')
    const claimed0600 = await env.core.chief.wakes.claim()
    assert.equal(claimed0600?.id, earlyRpt, '06:00 releases queued wake from 01:00–06:00 window')
  } finally {
    dev.close()
    await env.close()
    await stopShared()
  }
})

test('end-to-end Web Push quiet hours: approval cards & urgent pierce; silenced pushes queue and flush as digest or drop at quiet end', async () => {
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-quiet-push-')))
  const captured: Array<{ body: Buffer }> = []
  const mockServer = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      captured.push({ body: Buffer.concat(chunks) })
      res.statusCode = 201
      res.end('ok')
    })
  })
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
  const mockUrl = `http://127.0.0.1:${String((mockServer.address() as { port: number }).port)}`

  let clock = at('2026-11-30T23:10:00+08:00')
  const prevAllowLoopback = process.env['AA_PUSH_ALLOW_LOOPBACK']
  process.env['AA_PUSH_ALLOW_LOOPBACK'] = 'true'
  const env = await makeEnv({ AA_DATA_DIR: tmpDir }, { chiefNow: () => clock })
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const p256dh = ecdh.getPublicKey().toString('base64url')
  const authSecret = randomBytes(16)
  const auth = authSecret.toString('base64url')

  const pair = await env.pairDevice('quiet-push-dev')
  const dev = new TestDevice(env, pair.token, 'quiet-push-dev')
  try {
    const subRes = await env.http('POST', '/api/v1/push/subscriptions', {
      body: { endpoint: `${mockUrl}/sub/q1`, keys: { p256dh, auth }, label: 'Quiet Test Browser' },
    })
    assert.equal(subRes.status, 201)

    await dev.connect()
    await dev.upsertSession('ses-quiet-appr', { title: 'Prod Migration' })

    // 1) Approval card (`app_request` -> `waiting_user`) penetrates default quiet hours (23:10 CST)!
    await dev.append('ses-quiet-appr', [ev('ses-quiet-appr', 'app_request', 1, { requestId: 'req-q-1', action: 'Approve DB migrate' })])
    await waitFor(() => captured.length === 1)
    const pAppr = JSON.parse(decryptAes128Gcm(captured[0]!.body, ecdh, authSecret).toString('utf8'))
    assert.equal(pAppr.kind, 'waiting_user')
    assert.match(pAppr.title, /Prod Migration/)

    // 2) Silenced report & proactive pushes queue instead of pushing at 23:10 / 00:40
    captured.length = 0
    const q1 = await env.hub.push!.dispatch({
      payload: { title: '每日日报 · 2026-11-30', body: '今日日报已整理', kind: 'notice', tag: 'rpt-1', url: '#/docs/journal', priority: 68, ts: clock },
      sourceKind: 'report_handoff',
      dedupeKey: 'push:q-rpt-1',
    })
    assert.equal(q1.sent, 0)
    assert.equal(q1.queued, 1)

    clock = at('2026-12-01T00:40:00+08:00')
    const q2 = await env.hub.push!.dispatch({
      payload: { title: '待办提醒', body: '2 项待办到期', kind: 'notice', tag: 'todo-1', url: '#/today', priority: 75, ts: clock },
      sourceKind: 'todo_due',
      dedupeKey: 'push:q-todo-1',
    })
    assert.equal(q2.sent, 0)
    assert.equal(q2.queued, 1)
    assert.equal(captured.length, 0, 'silenced pushes must not send during quiet hours')

    // 3) At 07:30 CST with default onEnd='digest': flushQuietQueue sends ONE summary push!
    clock = at('2026-12-01T07:30:00+08:00')
    const flushed = await env.hub.push!.flushQuietQueue(clock)
    assert.equal(flushed.sent, 1)
    assert.equal(flushed.digested, 2)
    assert.equal(captured.length, 1)
    const pDigest = JSON.parse(decryptAes128Gcm(captured[0]!.body, ecdh, authSecret).toString('utf8'))
    assert.equal(pDigest.title, '静默期汇总（2 条通知）')
    assert.match(pDigest.body, /每日日报/)
    assert.match(pDigest.body, /待办提醒/)

    // 4) With onEnd='drop': pushes queued at 23:20 are dropped at 07:30 with 0 pushes sent
    captured.length = 0
    clock = at('2026-12-01T23:20:00+08:00')
    await env.http('PATCH', '/api/v1/proactivity', { body: { quietHours: { onEnd: 'drop' } } })
    const qDrop = await env.hub.push!.dispatch({
      payload: { title: '每日日报 · 2026-12-01', body: '静默期丢弃测试', kind: 'notice', tag: 'rpt-drop', url: '#/docs/journal', priority: 68, ts: clock },
      sourceKind: 'report_handoff',
      dedupeKey: 'push:q-drop-1',
    })
    assert.equal(qDrop.sent, 0)
    assert.equal(qDrop.queued, 1)

    clock = at('2026-12-02T07:30:00+08:00')
    const dropFlush = await env.hub.push!.flushQuietQueue(clock)
    assert.equal(dropFlush.sent, 0)
    assert.equal(dropFlush.dropped, 1)
    assert.equal(captured.length, 0, 'onEnd=drop must send zero Web Pushes when quiet hours end')
  } finally {
    if (prevAllowLoopback === undefined) delete process.env['AA_PUSH_ALLOW_LOOPBACK']
    else process.env['AA_PUSH_ALLOW_LOOPBACK'] = prevAllowLoopback
    dev.close()
    await env.close()
    await stopShared()
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
