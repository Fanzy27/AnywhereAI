/**
 * Deep adversarial & integration QA tests for Direction 5:
 * Proactive Reminders, Scheduled Self-Wake, Briefings/Reports, Daily/Weekly Digest & Quiet-Hours Push.
 *
 * Covers:
 *  - Reminders lifecycle (`create`, validation throwing ProtocolError('E_VALIDATION'), `due`, `ack`, `cancel`,
 *    idempotency) + cross-device `reminder_reads` sync + `Notifications.read`/`dismiss` idempotency +
 *    `markSessionViewed` scoping
 *  - Scheduled self-wake (`ProactiveRules` one-shot vs interval/daily recurring, idempotent firing, cancellation;
 *    `ChiefWakes` offline/busy defer & retry; quiet-hours deferral, reconciliation, and flush)
 *  - `PeriodicReportRunner`:
 *      * Timeout recovery MUST fail running reports even when reporter device is offline or worker_session_id is null
 *        (and unblock worker archival!)
 *      * Concurrent `deliverReport(runId)` calls MUST NOT create duplicate notifications or clobber `meta.handoff`
 *      * `retryHandoff` MUST carry forward `notificationId` so acking the retried wake does NOT duplicate notifications
 *      * `deliverReport` normalizes leading `/` on `docsUpdated[].path`
 *      * `UserTurnReport` helper contract (outcome formatting, query/reply trimming & bounds)
 *  - Daily & Weekly Digest:
 *      * `loadCompressedSessionBriefing` MUST include multi-day sessions that had turns in `[startMs, endMs)` even
 *        when the session received newer turns after `endMs`
 *      * `DailyDigest.update` invalid inputs throw `ProtocolError('E_VALIDATION')`
 *      * Weekly digest `sealed/` isolation (sealed-only changesets MUST NOT inflate `changesetsTotal`/`changesetsAi`)
 *      * Silent source alerts for all 6 reasons (`auth_required`, `error`, `device_offline`, `extraction_failed`,
 *        `stale`, `never_synced`) sorted by severity
 *      * ISO week year rollover (`2025-12-31` -> `2026-W01`, `2026-12-31` -> `2026-W53`)
 *      * Weekly digest `/export` human section preservation, `zh` <-> `en` language switch, and `409 E_CONFLICT` on stale `base_revision`
 *  - L1/L2/L3 push notification priority & quiet-hours deferred push queue (`digest` coalescing vs `drop` vs `reconcileQuietQueue`)
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ProtocolError } from '@anywhereai/protocol'
import { makeEnv, TestDevice, nodeHello, sleep, type Env } from './helpers.ts'
import { PeriodicReportRunner, REPORTER_BOT_NAME } from '../src/reports/runner.ts'
import { notifyForAckedWake } from '../src/chief/wake-dispatcher.ts'
import { loadCompressedSessionBriefing } from '../src/digest/daily.ts'
import { isoWeekKey, localDayStart } from '../src/util/time.ts'
import {
  formatOutcomeLabel,
  summarizeUserTurnQuery,
  summarizeUserTurnReply,
  USER_TURN_REPLY_MAX_CHARS,
} from '../src/chief/user-turn-report.ts'
import { createAcceptance } from '../src/proposals/service.ts'
import { commit } from '../src/docs/commit.ts'
import { getDoc } from '../src/docs/query.ts'
import { inboxBus } from '../src/kernel/event-bus.ts'

const qaDataDir = (tag: string): string =>
  join(process.env['AA_QA_DATA_DIR'] ?? join(tmpdir(), 'aa-qa-inbox'), `${tag}-${randomBytes(4).toString('hex')}`)

const decl = (id: string, kind: string, name: string) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  name,
  engine: { runtime: 'dsh', model: 'deepseek-v4.1' },
})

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

let env: Env
let dev: TestDevice
let clientToken: string
let nowMs = localDayStart('2026-12-03', 'Asia/Shanghai') + 10 * 3_600_000 // 2026-12-03 10:00 +08:00 (outside quiet hours)
let reporterOffline = false
const deviceLiveSessions = new Map<string, Record<string, unknown>>()

before(async () => {
  env = await makeEnv(
    {
      AA_DATA_DIR: qaDataDir('wake-digest'),
      AA_CONNECTORS_AUTOSTART: 'false',
      AA_EXTRACT_ENABLED: 'false',
      AA_PUSH_ALLOW_LOOPBACK: 'true',
      AA_REPORT_TIMEOUT_MIN: '5',
      AA_REPORT_WORKER_ARCHIVE_MIN: '1',
    },
    { chiefNow: () => nowMs, docNow: () => nowMs },
  )
  env.hub.proactive?.stop()

  const pair = await env.pairDevice('wake-qa-host', 'device')
  dev = new TestDevice(env, pair.token, 'wake-qa-host')
  dev.agents = [decl('chief', 'super', 'Anywhere'), decl('ag_reporter', 'server-bot', REPORTER_BOT_NAME)]
  dev.handlers.set('node.session.open', (p: Record<string, unknown>) => {
    const sid = String(p['sessionId'])
    const meta = {
      id: sid,
      agentId: String(p['agentId']),
      title: String(p['title'] ?? ''),
      state: 'idle',
      startedBy: String(p['startedBy'] ?? 'chief'),
      writes: Boolean(p['writes']),
      worker: p['worker'] === true,
      permissionMode: String(p['permissionMode'] ?? 'read'),
    }
    deviceLiveSessions.set(sid, meta)
    return { session: meta }
  })
  dev.handlers.set('node.session.list', (p: Record<string, unknown>) => ({
    sessions: [...deviceLiveSessions.values()].filter((s) => s['agentId'] === p['agentId']),
  }))
  dev.handlers.set('node.session.send', (p: Record<string, unknown>) => {
    if (reporterOffline) {
      const err = new Error('reporter device offline') as Error & { code?: string }
      err.code = 'E_DEVICE_OFFLINE'
      throw err
    }
    return { sessionId: p['sessionId'], inputId: p['inputId'], landed: 'prompt', queued: false }
  })
  dev.handlers.set('node.session.archive', (p: Record<string, unknown>) => {
    deviceLiveSessions.delete(String(p['sessionId']))
    return { archived: true }
  })
  await dev.connect()

  clientToken = (await env.pairDevice('wake-qa-cli', 'client', 'write')).token
})

after(async () => {
  dev.close()
  await env.close()
})

test('T1: reminders validation (ProtocolError), lifecycle idempotency, cross-device reminder_reads sync, and notification dismiss/read idempotency', async () => {
  const svc = env.hub.reminders!
  const notifs = env.hub.notifications!

  // Validation MUST throw ProtocolError('E_VALIDATION'), NOT bare Error!
  await assert.rejects(
    () => svc.create({ title: '   ', dueAt: nowMs + 1000 }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_VALIDATION',
    'blank reminder title must throw ProtocolError(E_VALIDATION)',
  )
  await assert.rejects(
    () => svc.create({ title: 'Bad dueAt', dueAt: -5 }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_VALIDATION',
    'negative dueAt must throw ProtocolError(E_VALIDATION)',
  )
  await assert.rejects(
    () => svc.create({ title: 'NaN dueAt', dueAt: Number.NaN }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_VALIDATION',
    'NaN dueAt must throw ProtocolError(E_VALIDATION)',
  )

  // Lifecycle ordering + idempotency (ack does not change cancelled; cancel does not change fired)
  const rOld = await svc.create({ title: 'Due earlier', dueAt: nowMs - 20_000 })
  const rNew = await svc.create({ title: 'Due later', dueAt: nowMs - 5_000 })
  const rFut = await svc.create({ title: 'Future reminder', dueAt: nowMs + 60_000 })

  const due = await svc.due(50)
  assert.deepEqual(due.map((r) => r.id), [rOld.id, rNew.id], 'due reminders ordered oldest first')

  const cancelled = await svc.cancel(rFut.id)
  assert.equal(cancelled?.status, 'cancelled')
  const ackCancelled = await svc.ack(rFut.id)
  assert.equal(ackCancelled?.status, 'cancelled', 'ack on cancelled reminder must remain cancelled')

  const acked = await svc.ack(rOld.id)
  assert.equal(acked?.status, 'fired')
  const cancelFired = await svc.cancel(rOld.id)
  assert.equal(cancelFired?.status, 'fired', 'cancel on fired reminder must remain fired')

  // Cross-device reminder_reads sync + monotonic GREATEST(read_at)
  const postReads1 = await env.http('POST', '/api/v1/reminders/reads', {
    token: clientToken,
    body: { keys: [`rem:${rOld.id}`, 'inbox:ses_1:req_1'] },
  })
  assert.equal(postReads1.status, 200)
  const getReads1 = await env.http('GET', '/api/v1/reminders/reads', { token: clientToken })
  assert.equal(getReads1.status, 200)
  assert.equal(getReads1.body.reads[`rem:${rOld.id}`], nowMs)

  // Advance clock and mark again -> read_at advances monotonically
  nowMs += 5_000
  await env.http('POST', '/api/v1/reminders/reads', {
    token: clientToken,
    body: { keys: [`rem:${rOld.id}`] },
  })
  const getReads2 = await env.http('GET', '/api/v1/reminders/reads', { token: clientToken })
  assert.equal(getReads2.body.reads[`rem:${rOld.id}`], nowMs)

  // Notification read / dismiss idempotency: repeated dismiss preserves original dismissed_at & skips spurious inboxBus emit!
  const notifId = await notifs.create({ kind: 'notice', title: 'Test notif', body: 'Hello' })
  await sleep(60) // flush coalesced inboxBus emit from create()
  let busCount = 0
  const unsub = inboxBus.subscribe(() => { busCount++ })
  try {
    assert.equal(await notifs.read(notifId), true)
    await sleep(60)
    assert.equal(busCount, 1, 'first read emits inboxBus')
    assert.equal(await notifs.read(notifId), true, 'second read stays ok:true')
    await sleep(60)
    assert.equal(busCount, 1, 'idempotent re-read must NOT emit spurious inboxBus event')

    const dismissAt1 = nowMs
    assert.equal(await notifs.dismiss(notifId), true)
    await sleep(60)
    assert.equal(busCount, 2, 'first dismiss emits inboxBus')

    nowMs += 10_000
    assert.equal(await notifs.dismiss(notifId), true, 'second dismiss stays ok:true')
    await sleep(60)
    assert.equal(busCount, 2, 'idempotent re-dismiss must NOT emit spurious inboxBus event')

    const row = (await env.db.query<{ dismissed_at: string | number }>(`SELECT dismissed_at FROM user_notifications WHERE id=$1`, [notifId])).rows[0]
    assert.equal(Number(row?.dismissed_at), dismissAt1, 're-dismissing must preserve original dismissed_at timestamp')
  } finally {
    unsub()
  }

  // markSessionViewed clears execution session's notifications & acceptance read state, but skips Chief main session's acceptances
  const execSes = env.store.newId('ses')
  await dev.upsertSession(execSes)
  const { acceptance: execAcc } = await createAcceptance(env.db, { title: 'Exec card', summary: 'Done', sessionId: execSes }, nowMs)
  const nExec = await notifs.create({ kind: 'task_review', title: 'Review exec', body: 'Check', ref: `#/inbox/${execAcc.id}` })
  const viewed = await notifs.markSessionViewed(execSes, { agentId: 'agent-1' })
  assert.equal(viewed.acceptances, 1)
  assert.equal(viewed.notifications, 1)
  const unreadAfter = await notifs.list({ unreadOnly: true })
  assert.ok(!unreadAfter.notifications.some((n) => n.id === nExec))
})

test('T2: scheduled self-wake rules (one-shot vs interval recurring, idempotent firing, cancel) and wake offline/busy retry', async () => {
  const rules = env.core.chief.rules
  const wakes = env.hub.wakes!

  const baseNow = localDayStart('2026-12-03', 'Asia/Shanghai') + 11 * 3_600_000 // 11:00
  nowMs = baseNow

  // 2a. One-shot rule (`repeat: 'once'`) fires ONCE when due and auto-disables
  const onceRule = await rules.create({
    name: 'One-shot check',
    triggerKind: 'schedule',
    condition: { time: '11:05', repeat: 'once', date: '2026-12-03' },
    action: { kind: 'wake', text: 'Check deployment once' },
  })
  assert.equal(onceRule.enabled, true)

  // Before 11:05 -> does not fire
  nowMs = baseNow + 4 * 60_000
  assert.equal((await rules.fireDue(nowMs, 'Asia/Shanghai')).length, 0)

  // At 11:06 -> fires once and records lastFiredAt so it will never fire again
  nowMs = baseNow + 6 * 60_000
  const firedOnce = await rules.fireDue(nowMs, 'Asia/Shanghai')
  assert.equal(firedOnce.length, 1)
  assert.equal(firedOnce[0]?.payload.ruleId, onceRule.id)

  const afterOnce = await rules.get(onceRule.id)
  assert.ok(afterOnce?.lastFiredAt !== null, 'one-shot schedule rule must record lastFiredAt after firing')

  // Firing again at 11:07 and next day -> 0 triggers (idempotent one-shot)
  nowMs = baseNow + 7 * 60_000
  assert.equal((await rules.fireDue(nowMs, 'Asia/Shanghai')).length, 0)
  assert.equal((await rules.fireDue(nowMs + 86_400_000, 'Asia/Shanghai')).length, 0)

  // 2b. Recurring interval rule (`everyMinutes: 15`) fires on schedule, deduplicates within slot, and stops when cancelled/disabled
  const intervalRule = await rules.create({
    name: 'Interval heartbeat',
    triggerKind: 'schedule',
    condition: { everyMinutes: 15, anchorAt: nowMs },
    action: { kind: 'wake', text: 'Check build status' },
  })

  // +14 min -> not yet due
  nowMs += 14 * 60_000
  assert.equal((await rules.fireDue(nowMs, 'Asia/Shanghai')).filter((a) => a.payload.ruleId === intervalRule.id).length, 0)

  // +16 min -> fires 1st time
  nowMs += 2 * 60_000
  const intFire1 = (await rules.fireDue(nowMs, 'Asia/Shanghai')).filter((a) => a.payload.ruleId === intervalRule.id)
  assert.equal(intFire1.length, 1)

  // Same tick again -> idempotent (0 fires)
  assert.equal((await rules.fireDue(nowMs, 'Asia/Shanghai')).filter((a) => a.payload.ruleId === intervalRule.id).length, 0)

  // +15 more min -> fires 2nd time
  nowMs += 15 * 60_000
  const intFire2 = (await rules.fireDue(nowMs, 'Asia/Shanghai')).filter((a) => a.payload.ruleId === intervalRule.id)
  assert.equal(intFire2.length, 1)

  // Disable (cancel) rule -> stops firing permanently
  await rules.update(intervalRule.id, { enabled: false })
  nowMs += 30 * 60_000
  assert.equal((await rules.fireDue(nowMs, 'Asia/Shanghai')).filter((a) => a.payload.ruleId === intervalRule.id).length, 0)

  // 2c. Wake queue offline/busy defer & retry
  const wakeId = await wakes.enqueue({
    kind: 'custom_rule',
    priority: 70,
    dedupeKey: `qa-busy-retry:${String(nowMs)}`,
    text: 'Retryable scheduled wake',
    payload: { ruleId: intervalRule.id },
  })
  assert.ok(wakeId)
  const claimed1 = await wakes.claim({ targetAgentId: null, allowSessionBusy: true, orderBy: 'fifo' })
  assert.equal(claimed1?.id, wakeId)

  // Simulate busy/offline defer by 10s
  await wakes.deferBusy(wakeId!, 10_000)
  const tooEarly = await wakes.claim({ targetAgentId: null, allowSessionBusy: true, orderBy: 'fifo' })
  assert.equal(tooEarly, undefined, 'deferred wake must not be re-claimed before backoff elapses')

  nowMs += 11_000
  const claimed2 = await wakes.claim({ targetAgentId: null, allowSessionBusy: true, orderBy: 'fifo' })
  assert.equal(claimed2?.id, wakeId, 'deferred wake becomes claimable after backoff')
  await wakes.ack(wakeId!, true)
})

test('T3: PeriodicReportRunner timeout fails when device offline, concurrent deliverReport never clobbers handoff, retryHandoff dedupes notifications, and UserTurnReport contracts hold', async () => {
  const runner = new PeriodicReportRunner({
    db: env.db,
    hub: env.hub,
    wakes: env.hub.wakes!,
    cfg: env.cfg,
    log: env.hub.log,
    policy: env.hub.proactivity,
    daily: env.hub.dailyDigest,
    now: () => nowMs,
  })

  // Ensure outside quiet hours (14:00)
  nowMs = localDayStart('2026-12-03', 'Asia/Shanghai') + 14 * 3_600_000

  // 3a. Concurrent deliverReport race + leading slash normalization
  const d1 = await runner.dispatchReport({
    reportKind: 'daily_digest',
    date: '2026-12-03',
    timezone: 'Asia/Shanghai',
    dedupeKey: 'qa_concurrent_daily:2026-12-03',
  })
  assert.equal(d1.dispatched, true)
  const runId1 = d1.runId!

  const notifCountBefore = (await env.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM user_notifications WHERE kind='report_handoff'`)).rows[0]!.n

  const [delA, delB] = await Promise.all([
    runner.deliverReport({
      runId: runId1,
      headline: 'Daily digest headline',
      handoffMarkdown: 'Detailed daily summary.',
      docsUpdated: [{ path: '/journal/2026/12/2026-12-03.md', title: '2026-12-03 Journal' }],
    }),
    runner.deliverReport({
      runId: runId1,
      headline: 'Daily digest headline',
      handoffMarkdown: 'Detailed daily summary.',
      docsUpdated: [{ path: '/journal/2026/12/2026-12-03.md', title: '2026-12-03 Journal' }],
    }),
  ])
  assert.equal(delA.ok, true)
  assert.equal(delB.ok, true)
  assert.equal([delA.already_delivered === true, delB.already_delivered === true].filter(Boolean).length, 1, 'exactly one concurrent deliverReport call must be already_delivered=true')

  const notifCountAfter = (await env.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM user_notifications WHERE kind='report_handoff'`)).rows[0]!.n
  assert.equal(notifCountAfter - notifCountBefore, 1, 'concurrent deliverReport must create ONLY 1 user_notification')

  const runRow1 = (await env.db.query<{ state: string; error: string | null; meta: Record<string, any>; docs_updated: Array<{ path: string }> }>(
    `SELECT state, error, meta, docs_updated FROM periodic_report_runs WHERE id=$1`,
    [runId1],
  )).rows[0]!
  assert.equal(runRow1.state, 'delivered')
  assert.equal(runRow1.error, null, 'concurrent duplicate deliverReport must NOT clobber run error with handoff_skipped:duplicate')
  assert.equal(runRow1.meta['handoff']?.status, 'queued', 'meta.handoff.status must remain queued')
  assert.ok(typeof runRow1.meta['handoff']?.wake_id === 'number', 'meta.handoff.wake_id must be preserved')
  assert.equal(runRow1.docs_updated[0]?.path, 'journal/2026/12/2026-12-03', 'leading slash and .md suffix must be stripped')

  // 3b. retryHandoff carries forward existing notificationId so acking retried wake does NOT create a 2nd notification
  // Mark the initial wake acked so retryHandoff has to enqueue a brand new wake
  const origWakeId = Number(runRow1.meta['handoff'].wake_id)
  await env.db.query(`UPDATE chief_wakes SET status='acked' WHERE id=$1`, [origWakeId])
  const retryRes = await runner.retryHandoff(runId1)
  assert.equal(retryRes.ok, true)
  assert.notEqual(retryRes.wake_id, origWakeId)

  const retriedWake = await env.hub.wakes!.ack(retryRes.wake_id, true)
  assert.ok(retriedWake)
  await notifyForAckedWake(env.hub, retriedWake!)
  const notifCountAfterRetryAck = (await env.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM user_notifications WHERE kind='report_handoff'`)).rows[0]!.n
  assert.equal(notifCountAfterRetryAck, notifCountAfter, 'acking a retried report_handoff wake must NOT duplicate the existing user_notification')

  // 3c. Offline reporter device timeout MUST NOT hang report run in 'running' forever or block worker archival!
  const dOffline = await runner.dispatchReport({
    reportKind: 'weekly_review',
    date: '2026-12-03',
    timezone: 'Asia/Shanghai',
    dedupeKey: 'qa_offline_timeout:2026-W49',
  })
  assert.equal(dOffline.dispatched, true)
  const runOfflineId = dOffline.runId!

  // Reporter device goes offline while report is running
  reporterOffline = true
  try {
    // Advance past timeout (5 min) + grace (5 min) + extra margin (2 min) = 12 min
    nowMs += 12 * 60_000
    const sw = await runner.sweep(nowMs)
    assert.ok(sw.failed >= 1, `expected offline timed-out report run to transition to failed, got sweep=${JSON.stringify(sw)}`)

    const failedRun = (await env.db.query<{ state: string; error: string | null }>(
      `SELECT state, error FROM periodic_report_runs WHERE id=$1`,
      [runOfflineId],
    )).rows[0]
    assert.equal(failedRun?.state, 'failed', 'running report with offline device must fail after timeout + grace instead of hanging forever')

    // After archiveGraceMs (1 min), worker session is no longer blocked by stuck running run and archives cleanly
    // (either during the failing sweep itself since updated_at > grace, or on the next sweep)
    nowMs += 2 * 60_000
    const swArchive = await runner.sweep(nowMs)
    assert.ok(sw.archived + swArchive.archived >= 1, 'worker session should archive cleanly once timed-out run failed')
    const workerRow = (await env.db.query<{ state: string }>(
      `SELECT state FROM report_worker_sessions WHERE session_id = (SELECT worker_session_id FROM periodic_report_runs WHERE id=$1)`,
      [runOfflineId],
    )).rows[0]
    assert.equal(workerRow?.state, 'archived')
  } finally {
    reporterOffline = false
  }

  // 3d. UserTurnReport pure helpers contract
  assert.equal(formatOutcomeLabel('done'), '正常完成 (done)')
  assert.equal(formatOutcomeLabel('failed'), '执行失败 (failed)')
  assert.equal(summarizeUserTurnQuery('  hello\n\nworld  '), 'hello world')
  const hugeReply = 'x'.repeat(USER_TURN_REPLY_MAX_CHARS + 500)
  const trimmedReply = summarizeUserTurnReply(hugeReply)
  assert.equal(trimmedReply.truncated, true)
  assert.ok(trimmedReply.text.length <= USER_TURN_REPLY_MAX_CHARS + 20)
})

test('T4: daily multi-day briefing window, DailyDigest validation, weekly digest sealed isolation, all 6 silent source reasons, ISO week rollover & export', async () => {
  // 4a. DailyDigest.update invalid localTime / timezone MUST throw ProtocolError('E_VALIDATION')
  await assert.rejects(
    () => env.hub.dailyDigest!.update({ localTime: '25:99' }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_VALIDATION',
    'invalid localTime must throw ProtocolError(E_VALIDATION)',
  )
  await assert.rejects(
    () => env.hub.dailyDigest!.update({ timezone: 'Mars/Olympus_Mons' }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_VALIDATION',
    'invalid timezone must throw ProtocolError(E_VALIDATION)',
  )

  // 4b. Multi-day session in `loadCompressedSessionBriefing`:
  // Session has turn 1 on Day 1 (2026-12-01 14:00) AND turn 2 on Day 2 (2026-12-02 09:00).
  // Briefing for Day 1 [2026-12-01 00:00, 2026-12-02 00:00) MUST still include this session!
  const day1Start = localDayStart('2026-12-01', 'Asia/Shanghai')
  const day2Start = localDayStart('2026-12-02', 'Asia/Shanghai')
  const multiSes = env.store.newId('ses')
  await dev.upsertSession(multiSes, { title: 'Multi-day research thread' })
  await env.db.query(`UPDATE sessions SET last_at=$2 WHERE id=$1`, [multiSes, day2Start + 9 * 3_600_000])
  await env.db.query(
    `INSERT INTO session_digest_head(session_id, agent_id, title, privacy, turn_count, rolling_summary, last_turn_at, last_event_seq, digest_state)
     VALUES($1,'agent-1','Multi-day research thread','normal',2,'Worked across two days',$2,10,'fresh')
     ON CONFLICT (session_id) DO UPDATE SET
       title=EXCLUDED.title, turn_count=EXCLUDED.turn_count, rolling_summary=EXCLUDED.rolling_summary,
       last_turn_at=EXCLUDED.last_turn_at, last_event_seq=EXCLUDED.last_event_seq, digest_state='fresh'`,
    [multiSes, day2Start + 9 * 3_600_000],
  )
  await env.db.query(
    `INSERT INTO session_digest_entry(session_id, turn, query_text, query_summary, reply_text, reply_summary, outcome, started_at, ended_at, redacted)
     VALUES($1,1,'Day 1 question','Day 1 question','Day 1 result','Day 1 result','done',$2,$3,false),
           ($1,2,'Day 2 follow-up','Day 2 follow-up','Day 2 result','Day 2 result','done',$4,$5,false)`,
    [
      multiSes,
      day1Start + 14 * 3_600_000,
      day1Start + 14 * 3_600_000 + 30_000,
      day2Start + 9 * 3_600_000,
      day2Start + 9 * 3_600_000 + 30_000,
    ],
  )
  const day1Briefing = await loadCompressedSessionBriefing(env.db, {
    startMs: day1Start,
    endMs: day2Start,
    timeZone: 'Asia/Shanghai',
  })
  assert.ok(
    day1Briefing.text.includes('Multi-day research thread') && day1Briefing.text.includes('Day 1 result'),
    `Day 1 briefing MUST NOT drop multi-day session with newer Day 2 turns; got:\n${day1Briefing.text}`,
  )
  assert.ok(!day1Briefing.text.includes('Day 2 result'), 'Day 1 briefing must not bleed Day 2 turns')

  // 4c. ISO week rollover edge cases
  assert.equal(isoWeekKey('2025-12-31'), '2026-W01')
  assert.equal(isoWeekKey('2026-12-31'), '2026-W53')
  assert.equal(isoWeekKey('2027-01-01'), '2026-W53')
  assert.equal(isoWeekKey('2027-01-04'), '2027-W01')

  // 4d. Weekly digest sealed isolation + all 6 silent source reasons + export/language switch/conflict
  const digestNow = localDayStart('2026-12-03', 'Asia/Shanghai') + 15 * 3_600_000
  nowMs = digestNow

  // Commit 1 normal doc + 1 sealed-only doc
  const normRes = await commit(
    {
      session: 'extract',
      lang: 'zh',
      source: 'human',
      writes: [{ path: 'projects/weekly-test', body: '---\ntype: project\ncreated: 2026-12-03\n---\n# Weekly Test\n\n## 目标\n测试\n\n## 下一步\n待定\n\n## 待办\n\n## 近期日志\n- 2026-12-03：初始。\n', base_revision: 0 }],
      description: 'Normal AI doc update',
    },
    { db: env.db, now: () => digestNow },
  )
  assert.equal(normRes.ok, true, JSON.stringify(normRes))

  const beforeSealed = await env.http('GET', '/api/v1/digest/weekly', {
    token: clientToken,
    query: { days: 7, silentHours: 72, timezone: 'Asia/Shanghai' },
  })
  assert.equal(beforeSealed.status, 200)
  const docsTouchedBefore = beforeSealed.body.summary.docsTouched as number

  const sealedRes = await commit(
    {
      session: 'ui',
      lang: 'zh',
      source: 'human',
      writes: [{ path: 'sealed/personal-diary', body: '---\ntype: note\ncreated: 2026-12-03\nsummary: Private diary\n---\n# Private Diary\n\n## 核心结论\nPrivate\n', base_revision: 0 }],
      description: 'Secret sealed edit',
    },
    { db: env.db, now: () => digestNow + 1000 },
  )
  assert.equal(sealedRes.ok, true, JSON.stringify(sealedRes))

  const afterSealed = await env.http('GET', '/api/v1/digest/weekly', {
    token: clientToken,
    query: { days: 7, silentHours: 72, timezone: 'Asia/Shanghai' },
  })
  assert.equal(afterSealed.status, 200)
  assert.equal(afterSealed.body.summary.docsTouched, docsTouchedBefore, 'sealed/ doc must NOT be counted in docsTouched')
  assert.ok(
    !(afterSealed.body.recentHighlights as Array<{ paths: string[] }>).some((h) => h.paths.some((p) => p.startsWith('sealed/'))),
    'sealed/ paths must never appear in recentHighlights',
  )

  // Seed all 6 silent source reasons across information_sources + calendar_sync_accounts
  const oldTs = digestNow - 5 * 86_400_000
  const offlinePair = await env.pairDevice('offline-src-dev', 'device')
  const insertSrc = async (id: string, name: string, cols: {
    error_code?: string | null
    placement?: 'cloud' | 'local_device' | 'bridge' | 'manual'
    connector_state?: Record<string, unknown>
    device_id?: string | null
    last_received_at?: number | null
    created_at?: number
  }) => {
    await env.db.query(
      `INSERT INTO information_sources(id, kind, name, created_at, updated_at, last_received_at, error_code, placement, connector_state, device_id)
       VALUES($1,'webhook',$2,$3,$3,$4,$5,$6,$7::jsonb,$8)`,
      [
        id,
        name,
        cols.created_at ?? oldTs,
        cols.last_received_at ?? null,
        cols.error_code ?? null,
        cols.placement ?? 'manual',
        JSON.stringify(cols.connector_state ?? {}),
        cols.device_id ?? null,
      ],
    )
  }

  await insertSrc('src_s_auth', 'Auth Src', { error_code: 'E_CONNECTOR_AUTH', connector_state: { status: 'auth_required' } })
  await insertSrc('src_s_err', 'Error Src', { error_code: 'E_SYNC', connector_state: { status: 'error' } })
  await insertSrc('src_s_off', 'Offline Dev Src', { placement: 'local_device', device_id: offlinePair.deviceId, connector_state: { status: 'connected' }, last_received_at: digestNow - 60_000 })
  await insertSrc('src_s_ext', 'Failed Win Src', { last_received_at: digestNow - 60_000 })
  await env.db.query(
    `INSERT INTO source_windows(id, source_id, from_event_id, to_event_id, event_count, state, closed_at)
     VALUES('win_fail_1','src_s_ext',1,5,5,'failed',$1)`,
    [digestNow - 30_000],
  )
  await insertSrc('src_s_stale', 'Stale Src', { last_received_at: oldTs })
  await insertSrc('src_s_never', 'Never Synced Src', { created_at: oldTs, last_received_at: null })

  // Calendar sync silent account
  await env.db.query(
    `INSERT INTO calendar_sync_accounts(id, provider, name, status, last_error_code, created_at, updated_at)
     VALUES('cal_s_auth','caldav','Work Cal','auth_required','E_CAL_AUTH',$1,$1)`,
    [oldTs],
  )

  const digestRes = await env.http('GET', '/api/v1/digest/weekly', {
    token: clientToken,
    query: { days: 7, silentHours: 72, timezone: 'Asia/Shanghai' },
  })
  assert.equal(digestRes.status, 200)
  const silent = digestRes.body.silentSources as Array<{ id: string; reason: string }>
  const byId = new Map(silent.map((s) => [s.id, s.reason]))
  assert.equal(byId.get('src_s_auth'), 'auth_required')
  assert.equal(byId.get('src_s_err'), 'error')
  assert.equal(byId.get('src_s_off'), 'device_offline')
  assert.equal(byId.get('src_s_ext'), 'extraction_failed')
  assert.equal(byId.get('src_s_stale'), 'stale')
  assert.equal(byId.get('src_s_never'), 'never_synced')
  assert.equal(byId.get('cal_s_auth'), 'auth_required')

  // Verify severity ordering: auth_required < error < device_offline < extraction_failed < stale < never_synced
  const order = ['auth_required', 'error', 'device_offline', 'extraction_failed', 'stale', 'never_synced']
  const reasonIdx = silent.map((s) => order.indexOf(s.reason))
  for (let i = 1; i < reasonIdx.length; i++) {
    assert.ok(reasonIdx[i]! >= reasonIdx[i - 1]!, `silentSources must be sorted by severity; got ${JSON.stringify(silent.map((s) => s.reason))}`)
  }

  // Export weekly digest (zh -> human edits -> re-export en -> stale base_revision conflict)
  const expZh = await env.http('POST', '/api/v1/digest/weekly/export', {
    token: clientToken,
    body: { days: 7, silentHours: 72, timezone: 'Asia/Shanghai', lang: 'zh' },
  })
  assert.equal(expZh.status, 200)
  const docPath = expZh.body.path as string
  const rev1 = expZh.body.revision as number
  const doc1 = await getDoc(env.db, docPath)
  assert.ok(doc1?.body.includes('## AI 本周沉淀'))

  // Human adds notes under ## 本周推进
  const withHumanNotes = doc1!.body.replace('## 本周推进\n', '## 本周推进\n- Human manual milestone note\n')
  const humanCommit = await commit(
    {
      session: 'ui',
      lang: 'zh',
      source: 'human',
      writes: [{ path: docPath, body: withHumanNotes, base_revision: rev1 }],
      description: 'Human edits weekly review',
    },
    { db: env.db, now: () => digestNow + 5_000 },
  )
  assert.equal(humanCommit.ok, true)

  // Stale base_revision returns 409 E_CONFLICT
  const conflictExp = await env.http('POST', '/api/v1/digest/weekly/export', {
    token: clientToken,
    body: { days: 7, silentHours: 72, timezone: 'Asia/Shanghai', lang: 'en', base_revision: rev1 },
  })
  assert.equal(conflictExp.status, 409)

  // Re-export in English replaces ## AI 本周沉淀 with ## Settled by AI AND preserves human notes without duplicate AI sections
  const expEn = await env.http('POST', '/api/v1/digest/weekly/export', {
    token: clientToken,
    body: { days: 7, silentHours: 72, timezone: 'Asia/Shanghai', lang: 'en' },
  })
  assert.equal(expEn.status, 200)
  const docEn = await getDoc(env.db, docPath)
  assert.ok(docEn?.body.includes('Human manual milestone note'), 're-export must preserve human edits')
  assert.ok(docEn?.body.includes('## Settled by AI'), 'English AI section inserted')
  assert.ok(!docEn?.body.includes('## AI 本周沉淀'), 'old Chinese AI section replaced cleanly without duplication')
})

test('T5: L1/L2/L3 push notification priority & quiet-hours deferred push queue (digest vs drop vs reconcile)', async () => {
  const push = env.hub.push!
  const pro = env.hub.proactivity!

  // Local mock Web Push endpoint capturing encrypted payloads
  const receivedPayloads: Array<Record<string, unknown>> = []
  const uaEcdh = createECDH('prime256v1')
  uaEcdh.generateKeys()
  const authSecret = randomBytes(16)
  const p256dh = uaEcdh.getPublicKey().toString('base64url')
  const authB64 = authSecret.toString('base64url')

  const pushServer = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const plain = decryptAes128Gcm(Buffer.concat(chunks), uaEcdh, authSecret)
    receivedPayloads.push(JSON.parse(plain.toString('utf8')) as Record<string, unknown>)
    res.writeHead(201).end()
  })
  await new Promise<void>((r) => pushServer.listen(0, '127.0.0.1', () => r()))
  const pushPort = (pushServer.address() as { port: number }).port

  try {
    const sub = await push.upsertSubscription({
      endpoint: `http://127.0.0.1:${String(pushPort)}/push`,
      keys: { p256dh, auth: authB64 },
      label: 'QA Browser',
    })

    // Set clock inside quiet hours: 2026-12-03 23:15 +08:00 (window 23:00–07:30)
    nowMs = localDayStart('2026-12-03', 'Asia/Shanghai') + 23 * 3_600_000 + 15 * 60_000
    await pro.update({
      quietHours: {
        enabled: true,
        start: '23:00',
        end: '07:30',
        timezone: 'Asia/Shanghai',
        categories: { reports: true, proactive: true, approval: false, urgent: false },
        onEnd: 'digest',
      },
    })

    // L1 (approval / waiting_user): penetrates quiet hours immediately!
    const l1 = await push.dispatch({
      payload: {
        title: 'Approval needed',
        body: 'Shell command awaits approval',
        kind: 'waiting_user',
        tag: 'qa-l1',
        url: '#/inbox',
        priority: 95,
        ts: nowMs,
      },
      sourceKind: 'approval_waiting',
      dedupeKey: 'qa-push-l1',
    })
    assert.equal(l1.sent, 1)
    assert.equal(receivedPayloads.length, 1)
    assert.equal(receivedPayloads[0]?.['title'], 'Approval needed')

    // L2 (report_handoff) + L3 (todo_due): silenced & queued into push_quiet_queue!
    const l2 = await push.dispatch({
      payload: {
        title: 'Daily digest ready',
        body: 'Summary available',
        kind: 'notice',
        tag: 'qa-l2',
        url: '#/today',
        priority: 65,
        ts: nowMs,
      },
      sourceKind: 'report_handoff',
      dedupeKey: 'qa-push-l2',
    })
    const l3 = await push.dispatch({
      payload: {
        title: 'Todo reminder',
        body: '2 items due tomorrow',
        kind: 'notice',
        tag: 'qa-l3',
        url: '#/today',
        priority: 50,
        ts: nowMs,
      },
      sourceKind: 'todo_due',
      dedupeKey: 'qa-push-l3',
    })
    assert.equal(l2.sent, 0)
    assert.equal(l2.queued, 1)
    assert.equal(l3.sent, 0)
    assert.equal(l3.queued, 1)
    assert.equal(receivedPayloads.length, 1, 'silenced L2/L3 pushes must not fire during quiet hours')

    // Advance past quiet hours end (2026-12-04 07:35) and flush -> coalesces 2 queued pushes into 1 digest push!
    nowMs = localDayStart('2026-12-04', 'Asia/Shanghai') + 7 * 3_600_000 + 35 * 60_000
    const flushed = await push.flushQuietQueue(nowMs)
    assert.equal(flushed.sent, 1)
    assert.equal(flushed.digested, 2)
    assert.equal(receivedPayloads.length, 2)
    assert.ok(String(receivedPayloads[1]?.['title']).includes('2 条通知'))

    // Now test onEnd='drop' during quiet window -> drops queued items when quiet ends!
    nowMs = localDayStart('2026-12-04', 'Asia/Shanghai') + 23 * 3_600_000 + 20 * 60_000
    await pro.update({ quietHours: { onEnd: 'drop' } })
    const qDrop = await push.dispatch({
      payload: { title: 'Droppable notice', body: 'Night update', kind: 'notice', tag: 'qa-drop', url: '#/today', priority: 50, ts: nowMs },
      sourceKind: 'todo_due',
      dedupeKey: 'qa-push-drop',
    })
    assert.equal(qDrop.queued, 1)

    nowMs = localDayStart('2026-12-05', 'Asia/Shanghai') + 7 * 3_600_000 + 35 * 60_000
    const dropFlush = await push.flushQuietQueue(nowMs)
    assert.equal(dropFlush.dropped, 1)
    assert.equal(dropFlush.sent, 0)
    assert.equal(receivedPayloads.length, 2, 'onEnd=drop must not send dropped pushes')

    // Test reconcileQuietQueue when user disables quiet hours mid-window -> immediately releases queued push!
    nowMs = localDayStart('2026-12-05', 'Asia/Shanghai') + 23 * 3_600_000 + 20 * 60_000
    await pro.update({ quietHours: { enabled: true, onEnd: 'digest' } })
    const qRec = await push.dispatch({
      payload: { title: 'Released early', body: 'Quiet turned off', kind: 'notice', tag: 'qa-rec', url: '#/today', priority: 55, ts: nowMs },
      sourceKind: 'report_handoff',
      dedupeKey: 'qa-push-rec',
    })
    assert.equal(qRec.queued, 1)
    await pro.update({ quietHours: { enabled: false } })
    const recFlush = await push.flushQuietQueue(nowMs)
    assert.equal(recFlush.sent, 1)
    assert.equal(receivedPayloads.length, 3)
    assert.equal(receivedPayloads[2]?.['title'], 'Released early')

    await push.deleteSubscription(sub.id)
  } finally {
    await new Promise<void>((r) => pushServer.close(() => r()))
  }
})
