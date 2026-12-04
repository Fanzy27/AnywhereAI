/**
 * Personal AI proactive timing & user-facing notification readability tests.
 * Covers: consolidated todo digest (no midnight burst / no per-todo spam), calendar_soon TTL & quiet priority,
 * evening_brief opt-in, stale approval_waiting drop at claim(), active Chief chat deferral for low-priority wakes,
 * exponential retry backoff, and clean notification bodies (no raw prompts or internal IDs).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { makeEnv, stopShared } from './helpers.ts'
import { ProactiveScheduler } from '../src/chief/proactive.ts'
import { ChiefWakes } from '../src/chief/wakes.ts'
import { ProactivitySettings } from '../src/chief/proactivity.ts'

const at = (iso: string): number => Date.parse(iso)

async function quiesceBootProactive(env: Awaited<ReturnType<typeof makeEnv>>): Promise<void> {
  // Drain any in-flight boot tick started by bootCore() without scheduling a follow-up rerun, then clear stray rows.
  const inflight = env.core.hub.proactive?.tick()
  env.core.hub.proactive?.stop()
  await inflight
  await env.db.query(`DELETE FROM chief_wakes`)
  await env.db.query(`DELETE FROM user_notifications`)
}

test('proactive timing: todos batch into one digest after morning brief; calendar sets expiresAt; evening_brief stays opt-in', async () => {
  let clock = at('2026-11-26T00:05:00+08:00')
  const now = () => clock
  const env = await makeEnv({}, { chiefNow: now })
  try {
    await quiesceBootProactive(env)
    const policy = new ProactivitySettings(env.db, env.core.hub.log, now)
    const wakes = new ChiefWakes(env.db, env.core.hub.log, now, policy)
    const sched = new ProactiveScheduler({ db: env.db, log: env.core.hub.log, wakes, policy, now })

    // Seed 3 open dated todos (overdue, today, tomorrow) + 1 calendar event at 07:15
    const sha = (s: string): string => createHash('sha256').update(s).digest('hex')
    const tasksBody = [
      '---', 'type: tasks', 'created: 2026-11-01', '---', '# 待办',
      '- [ ] 逾期任务一 @due(2026-11-24)',
      '- [ ] 今日任务二 @due(2026-11-26)',
      '- [ ] 明日任务三 @due(2026-11-27)',
    ].join('\n')
    const calBody = [
      '---', 'type: calendar', 'created: 2026-11-01', '---', '# 日历',
      '- 2026-11-26 07:15-08:00 晨会 @loc(会议室A) <!-- event:e1 status=confirmed -->',
    ].join('\n')
    await env.db.query(
      `INSERT INTO documents(path,session,lang,revision,body,body_hash,fts_tokens,created_at,updated_at) VALUES($1,'ui','zh',1,$2,$3,'',$4,$4)`,
      ['inbox/tasks', tasksBody, sha(tasksBody), clock],
    )
    await env.db.query(
      `INSERT INTO documents(path,session,lang,revision,body,body_hash,fts_tokens,created_at,updated_at) VALUES($1,'ui','zh',1,$2,$3,'',$4,$4)`,
      ['calendar/2026-11', calBody, sha(calBody), clock],
    )

    // 00:05 — must NOT trigger todo_due burst at midnight
    await sched.tick()
    assert.equal((await wakes.recent(20)).filter((w) => w.kind === 'todo_due').length, 0, 'no midnight todo burst')

    // 07:05 (during quiet hours 23:00-07:30, 10m before 07:15 meeting) — calendar_soon has priority >= 80 and expires after start
    clock = at('2026-11-26T07:05:00+08:00')
    await sched.tick()
    const calWakes = (await wakes.recent(20)).filter((w) => w.kind === 'calendar_soon')
    assert.equal(calWakes.length, 1)
    assert.ok(calWakes[0]!.priority >= 80, 'imminent calendar event bypasses quiet deferral')
    const calRow = (await env.db.query<{ available_at: number; expires_at: number }>(`SELECT available_at, expires_at FROM chief_wakes WHERE id=$1`, [calWakes[0]!.id])).rows[0]!
    assert.equal(Number(calRow.available_at), clock, 'not deferred past meeting start')
    assert.ok(Number(calRow.expires_at) <= at('2026-11-26T07:25:00+08:00'), 'expires shortly after start')

    // 08:35 — morning brief fires, todo_due still waits until after morning brief window
    clock = at('2026-11-26T08:35:00+08:00')
    await sched.tick()
    assert.equal((await wakes.recent(20)).filter((w) => w.kind === 'morning_brief').length, 1)
    assert.equal((await wakes.recent(20)).filter((w) => w.kind === 'todo_due').length, 0, 'does not double-notify during morning brief')

    // 10:05 — todosTick emits ONE consolidated digest wake instead of 3 separate wakes
    clock = at('2026-11-26T10:05:00+08:00')
    await sched.tick()
    const todoWakes = (await wakes.recent(20)).filter((w) => w.kind === 'todo_due')
    assert.equal(todoWakes.length, 1, 'all 3 todos merged into a single daily digest wake')
    assert.equal(todoWakes[0]!.payload['total'], 3)
    assert.equal(todoWakes[0]!.payload['overdueCount'], 1)
    assert.equal(todoWakes[0]!.payload['dueTodayCount'], 1)
    assert.equal(todoWakes[0]!.payload['upcomingCount'], 1)

    // 21:35 — evening_brief is retired: even if a legacy DB row or old client tries to enable briefs.evening, it must never fire
    await policy.update({ briefs: { evening: { enabled: true, time: '21:30' } } })
    assert.equal((await policy.get()).briefs.evening, undefined, 'ProactivitySettings strips retired briefs.evening')
    await env.db.query(`UPDATE proactivity_settings SET briefs = briefs || '{"evening":{"enabled":true,"time":"21:30"}}'::jsonb WHERE id='default'`)
    assert.equal((await policy.get()).briefs.evening, undefined, 'ProactivitySettings strips legacy DB briefs.evening on read')
    clock = at('2026-11-26T21:35:00+08:00')
    await sched.tick()
    assert.equal((await wakes.recent(20)).filter((w) => w.kind === 'evening_brief').length, 0, 'retired evening_brief must never enqueue')
  } finally { await env.close(); await stopShared() }
})

test('wakes.claim drops stale approval wakes, defers low-priority wakes during active Chief chat, and uses exponential backoff', async () => {
  let clock = at('2026-11-26T11:00:00+08:00')
  const now = () => clock
  const env = await makeEnv({}, { chiefNow: now })
  try {
    await quiesceBootProactive(env)
    const policy = new ProactivitySettings(env.db, env.core.hub.log, now)
    const wakes = new ChiefWakes(env.db, env.core.hub.log, now, policy)

    // A session that was waiting_user but is now idle -> stale approval_waiting wake must be dropped at claim()
    await env.db.query(`INSERT INTO sessions(id,agent_id,state,kind,title,privacy,created_at,last_at) VALUES('ses_done','codex','idle','normal','Old','normal',$1,$1)`, [clock])
    const staleId = await wakes.enqueue({ kind: 'approval_waiting', priority: 60, hidden: true, text: 'stale', payload: { sessionId: 'ses_done' } })
    assert.ok(staleId)

    // Chief is currently running a user turn -> ALL incoming system wakes queue (never interrupt mid-turn),
    // while stale approval_waiting is still dropped at claim()
    await env.db.query(`INSERT INTO sessions(id,agent_id,state,kind,title,privacy,created_at,last_at) VALUES('ses_chief','chief','running','normal','Anywhere','normal',$1,$1)`, [clock])
    const lowId = await wakes.enqueue({ kind: 'todo_due', priority: 75, hidden: true, text: 'low priority todo', payload: { today: '2026-11-26' } })
    const highId = await wakes.enqueue({ kind: 'reminder_due', priority: 85, hidden: true, text: 'urgent reminder', payload: { title: '吃药' } })
    assert.ok(lowId && highId)

    assert.equal(await wakes.claim(), undefined, 'all wakes stay queued while Chief is mid-turn (running)')
    const staleRow = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id=$1`, [staleId])).rows[0]!
    assert.equal(staleRow.status, 'dropped')

    // Once Chief finishes the turn (idle, still within the 90s active-chat window):
    // high-priority (>= 80) claims immediately after busy release, while low-priority (< 80) defers during active chat
    await env.db.query(`UPDATE sessions SET state='idle' WHERE id='ses_chief'`)
    await wakes.releaseBusyDeferred('chief')

    const claimed1 = await wakes.claim()
    assert.equal(claimed1?.id, highId, 'urgent reminder claims immediately once Chief finishes its turn')

    const claimed2 = await wakes.claim()
    assert.equal(claimed2, undefined, 'low-priority todo is still deferred while Chief was just chatting (<90s)')

    const lowRow = (await env.db.query<{ status: string; available_at: number }>(`SELECT status, available_at FROM chief_wakes WHERE id=$1`, [lowId])).rows[0]!
    assert.equal(lowRow.status, 'pending')
    assert.ok(Number(lowRow.available_at) > clock, 'low-priority wake was deferred')

    // Exponential backoff on failed ack (attempt 1 -> +10s, attempt 2 -> +30s)
    await wakes.ack(highId!, false, 'temporary error')
    const retry1 = (await env.db.query<{ available_at: number; attempts: number }>(`SELECT available_at, attempts FROM chief_wakes WHERE id=$1`, [highId])).rows[0]!
    assert.equal(Number(retry1.available_at), clock + 10_000)

    clock += 10_000
    const claimedAgain = await wakes.claim()
    assert.equal(claimedAgain?.id, highId)
    await wakes.ack(highId!, false, 'temporary error 2')
    const retry2 = (await env.db.query<{ available_at: number; attempts: number }>(`SELECT available_at, attempts FROM chief_wakes WHERE id=$1`, [highId])).rows[0]!
    assert.equal(Number(retry2.available_at), clock + 30_000, 'second failure backs off 30s')
  } finally { await env.close(); await stopShared() }
})

test('wake ack creates clean user-facing notification body without leaking internal prompts or IDs', async () => {
  const env = await makeEnv({}, { chiefNow: () => at('2026-11-26T00:05:00+08:00') })
  try {
    await quiesceBootProactive(env)
    const id = await env.core.chief.wakes.enqueue({
      kind: 'morning_brief',
      priority: 65,
      hidden: true,
      dedupeKey: 'test:brief:2026-11-26',
      text: '早间简报（系统定时任务，不是用户的话）：请用原生 read 读取 journal/AGENTS.md 和 inbox/tasks...',
      payload: { date: '2026-11-26' },
    })
    assert.ok(id)
    const ack = await env.http('POST', `/api/v1/chief/wakes/${id}/ack`, { body: { ok: true } })
    assert.equal(ack.status, 200)
    const rows = (await env.db.query<{ title: string; body: string }>(`SELECT title, body FROM user_notifications WHERE kind='morning_brief' ORDER BY id DESC LIMIT 1`)).rows
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.title, '早间简报')
    assert.doesNotMatch(rows[0]!.body, /请用原生|AGENTS\.md|系统定时任务/)
    assert.match(rows[0]!.body, /2026-11-26/)
  } finally { await env.close(); await stopShared() }
})
