// P2-1 user-defined proactive rules: migration, CRUD, schedule evaluation (cron + HH:MM daily/weekly), same-instant
// dedupe, wake-action construction and read-only preview. Embedded PG only, no network.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { startEmbedded, createDatabase, type EmbeddedDb } from '../src/db/embedded.ts'
import { Db, runMigrations } from '../src/db/pool.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { Rules, parseCron, globToRegExp, type RuleInput } from '../src/chief/rules.ts'

const log = createRootLogger({ level: 'silent' })
const ASIA = 'Asia/Shanghai'
const NOW = Date.parse('2026-11-24T09:00:00+08:00') // 2026-11-24 is a Tuesday
const at = (local: string): number => Date.parse(local)

let own: EmbeddedDb | undefined
let db: Db
let clock = NOW
let rules: Rules

before(async () => {
  let url = process.env['AA_TEST_PG_URL']
  if (url === undefined) { own = await startEmbedded(); url = own.url }
  db = new Db(await createDatabase(url, 'rules' + randomBytes(4).toString('hex')), log)
  await runMigrations(db)
  rules = new Rules(db, log, () => clock)
})
after(async () => { await db?.close(); await own?.stop() })
beforeEach(async () => { clock = NOW; await db.query('DELETE FROM proactive_rules') })

const create = (input: RuleInput): Promise<Awaited<ReturnType<Rules['create']>>> => rules.create(input)

test('CRUD: create/list/get/update/remove, defaults and wake action', async () => {
  const created = await create({ name: '早间提醒', triggerKind: 'schedule', condition: { time: '09:00' } })
  assert.match(created.id, /^rule_/)
  assert.equal(created.enabled, true)
  assert.equal(created.quiet, false)
  assert.equal(created.priority, 60)
  assert.equal(created.lastFiredAt, null)
  assert.equal(created.createdAt, NOW)
  assert.equal(created.updatedAt, NOW)
  assert.deepEqual(created.condition, { time: '09:00', repeat: 'daily' })
  assert.deepEqual(created.action, { kind: 'wake' })

  const list = await rules.list()
  assert.equal(list.length, 1)
  assert.equal(list[0]?.id, created.id)
  const got = await rules.get(created.id)
  assert.equal(got?.name, '早间提醒')
  assert.equal(await rules.get('rule_missing'), undefined)

  const updated = await rules.update(created.id, { name: '早间提醒 v2', enabled: false, priority: 80, quiet: true })
  assert.equal(updated.name, '早间提醒 v2')
  assert.equal(updated.enabled, false)
  assert.equal(updated.priority, 80)
  assert.equal(updated.quiet, true)
  assert.equal(updated.createdAt, NOW)
  assert.ok(updated.updatedAt >= NOW)

  const ignore = await create({ name: '忽略提醒', triggerKind: 'event', condition: { kinds: ['turn_done'] }, action: { kind: 'ignore' } })
  assert.equal(rules.actionFor(ignore), undefined, 'ignore rules record the fire but produce no wake')

  assert.equal(await rules.remove(created.id), true)
  assert.equal(await rules.get(created.id), undefined)
  assert.equal(await rules.remove(created.id), false)
})

test('validation rejects malformed rules; missing ids are E_NOT_FOUND', async () => {
  await assert.rejects(create({ name: '  ', triggerKind: 'schedule', condition: { time: '09:00' } }), /invalid rule input/)
  await assert.rejects(create({ name: 'x', triggerKind: 'schedule', condition: { time: '25:00' } }), /invalid rule condition/)
  await assert.rejects(create({ name: 'x', triggerKind: 'schedule', condition: { time: '09:00', repeat: 'weekly' } }), /weekly schedule requires weekdays/)
  await assert.rejects(create({ name: 'x', triggerKind: 'schedule', condition: { time: '09:00', repeat: 'weekly', weekdays: [2], date: '2026-11-24' } }), /date is only valid/)
  await assert.rejects(create({ name: 'x', triggerKind: 'schedule', condition: { cron: '* * *' } }), /cron must have 5 fields/)
  await assert.rejects(create({ name: 'x', triggerKind: 'schedule', condition: { cron: '61 * * * *' } }), /out of range/)
  await assert.rejects(create({ name: 'x', triggerKind: 'nope' as never, condition: {} }), /invalid rule input/)
  await assert.rejects(create({ name: 'x', triggerKind: 'event', condition: { kinds: ['a'], kind: 'b' } }), /kinds OR kind/)
  await assert.rejects(create({ name: 'x', triggerKind: 'schedule', condition: { time: '09:00' }, priority: 101 }), /invalid rule input/)
  await assert.rejects(rules.update('rule_missing', { name: 'y' }), /rule not found/)
  await assert.rejects(rules.previewOne('rule_missing'), /rule not found/)
})

test('cron parsing supports lists/ranges/steps and 5-field validation', () => {
  assert.deepEqual(parseCron('*/15 9-10 * * *').minute, [0, 15, 30, 45])
  assert.deepEqual(parseCron('*/15 9-10 * * *').hour, [9, 10])
  assert.deepEqual(parseCron('0 9 * * 1-5').dow, [1, 2, 3, 4, 5])
  assert.deepEqual(parseCron('0 9 * * 7').dow, [0], 'day-of-week 7 is Sunday')
  assert.deepEqual(parseCron('5,20-22 8 * 11 *').minute, [5, 20, 21, 22])
  assert.equal(parseCron('* * * * *').domRestricted, false)
  assert.equal(parseCron('* * 1,2 * *').domRestricted, true)
  assert.equal(parseCron('* * * * 1,2').dowRestricted, true)
  assert.throws(() => parseCron('* * * *'), /cron must have 5 fields/)
})

test('dueSchedules: daily HH:MM rule matches its minute, lookback and enabled flag', async () => {
  const rule = await create({ name: '9点提醒', triggerKind: 'schedule', condition: { time: '09:00' } })
  const due = await rules.dueSchedules(at('2026-11-24T09:00:20+08:00'), ASIA)
  assert.equal(due.length, 1)
  assert.equal(due[0]?.rule.id, rule.id)
  assert.equal(due[0]?.scheduledAt, at('2026-11-24T09:00:00+08:00'))
  assert.equal(due[0]?.localTime, '2026-11-24 09:00')
  // a later minute is not due
  assert.equal((await rules.dueSchedules(at('2026-11-24T09:05:00+08:00'), ASIA)).length, 0)
  // a delayed tick still catches the minute inside the default lookback window…
  assert.equal((await rules.dueSchedules(at('2026-11-24T09:01:30+08:00'), ASIA)).length, 1)
  // …but not outside a narrower one
  assert.equal((await rules.dueSchedules(at('2026-11-24T09:01:30+08:00'), ASIA, { lookbackMs: 30_000 })).length, 0)
  // disabled rules are never due
  await rules.update(rule.id, { enabled: false })
  assert.equal((await rules.dueSchedules(at('2026-11-24T09:00:20+08:00'), ASIA)).length, 0)
})

test('dueSchedules: cron and weekly rules use the caller timezone', async () => {
  const cron = await create({ name: '每15分钟', triggerKind: 'schedule', condition: { cron: '*/15 9-10 * * *' } })
  const cronDue = await rules.dueSchedules(at('2026-11-24T09:15:10+08:00'), ASIA)
  assert.deepEqual(cronDue.map((d) => d.rule.id), [cron.id])
  assert.equal(cronDue[0]?.scheduledAt, at('2026-11-24T09:15:00+08:00'))
  assert.equal((await rules.dueSchedules(at('2026-11-24T09:16:10+08:00'), ASIA, { lookbackMs: 30_000 })).length, 0)
  // 17:15 Asia/Shanghai is outside the cron's 9-10 hour window
  assert.equal((await rules.dueSchedules(at('2026-11-24T17:15:10+08:00'), ASIA)).length, 0)

  const weekly = await create({ name: '周二复盘', triggerKind: 'schedule', condition: { time: '20:00', repeat: 'weekly', weekdays: [2] } })
  assert.deepEqual((await rules.dueSchedules(at('2026-11-24T20:00:05+08:00'), ASIA)).map((d) => d.rule.id), [weekly.id])
  assert.equal((await rules.dueSchedules(at('2026-11-25T20:00:05+08:00'), ASIA)).length, 0, 'Wednesday is not in weekdays')

  const once = await create({ name: '一次性', triggerKind: 'schedule', condition: { time: '18:00', repeat: 'once', date: '2026-11-24' } })
  assert.deepEqual((await rules.dueSchedules(at('2026-11-24T18:00:10+08:00'), ASIA)).map((d) => d.rule.id), [once.id])
  assert.equal((await rules.dueSchedules(at('2026-11-25T18:00:10+08:00'), ASIA)).length, 0, 'once rule never fires on another date')
})

test('the same scheduled instant never fires twice; fireDue builds the custom_rule wake input', async () => {
  const rule = await create({ name: '喝水提醒', triggerKind: 'schedule', condition: { time: '09:00' }, priority: 70 })
  const scheduledAt = at('2026-11-24T09:00:00+08:00')
  const actions = await rules.fireDue(at('2026-11-24T09:00:10+08:00'), ASIA)
  assert.equal(actions.length, 1)
  const action = actions[0]!
  assert.equal(action.kind, 'custom_rule')
  assert.equal(action.priority, 70)
  assert.equal(action.dedupeKey, `rule:${rule.id}:${Math.floor(scheduledAt / 60_000)}`)
  assert.match(action.text, /喝水提醒/)
  assert.equal(action.payload.ruleId, rule.id)
  assert.equal(action.payload.triggerKind, 'schedule')
  assert.equal(action.payload.actionKind, 'wake')
  assert.equal(action.payload.at, scheduledAt)
  assert.deepEqual(action.payload.condition, { time: '09:00', repeat: 'daily' })
  // last_fired_at records the scheduled instant, not the tick time
  assert.equal((await rules.get(rule.id))?.lastFiredAt, scheduledAt)
  // repeated ticks in the same minute and inside the lookback window are suppressed
  assert.equal((await rules.dueSchedules(at('2026-11-24T09:00:40+08:00'), ASIA)).length, 0)
  assert.equal((await rules.dueSchedules(at('2026-11-24T09:01:50+08:00'), ASIA)).length, 0)
  assert.deepEqual(await rules.fireDue(at('2026-11-24T09:00:50+08:00'), ASIA), [])
  // the next day's instant is due again
  const nextDay = await rules.dueSchedules(at('2026-11-25T09:00:05+08:00'), ASIA)
  assert.equal(nextDay.length, 1)
  assert.equal(nextDay[0]?.scheduledAt, at('2026-11-25T09:00:00+08:00'))
  // event rules never appear in the schedule scan
  await create({ name: '事件规则', triggerKind: 'event', condition: { kinds: ['task_failed'] } })
  assert.equal((await rules.dueSchedules(at('2026-11-25T09:00:05+08:00'), ASIA)).length, 1)
})

test('preview explains timing for schedule rules and wouldTrigger for doc/event rules, without writing', async () => {
  const schedule = await create({ name: '10:30 提醒', triggerKind: 'schedule', condition: { time: '10:30' } })
  const docRule = await create({ name: '项目文档变更', triggerKind: 'doc_change', condition: { pathGlob: 'projects/**/*.md', project: 'alpha' } })
  const eventRule = await create({ name: '任务失败事件', triggerKind: 'event', condition: { kinds: ['task_failed'], project: 'alpha' } })

  const all = await rules.preview(undefined, { timezone: ASIA, now: NOW })
  assert.equal(all.length, 3)
  const sp = all.find((p) => p.ruleId === schedule.id)!
  assert.equal(sp.nextAt, at('2026-11-24T10:30:00+08:00'))
  assert.equal(sp.nextLocal, '2026-11-24 10:30')
  assert.equal(sp.due, false)

  const duePreview = await rules.previewOne(schedule.id, { timezone: ASIA, now: at('2026-11-24T10:30:20+08:00') })
  assert.equal(duePreview.due, true)
  assert.equal(duePreview.dueAt, at('2026-11-24T10:30:00+08:00'))
  assert.equal(duePreview.dueLocal, '2026-11-24 10:30')
  assert.equal(duePreview.nextAt, at('2026-11-25T10:30:00+08:00'))

  const dp = all.find((p) => p.ruleId === docRule.id)!
  assert.equal(dp.wouldTrigger?.triggerKind, 'doc_change')
  assert.equal(dp.wouldTrigger?.pathGlob, 'projects/**/*.md')
  assert.equal(dp.wouldTrigger?.project, 'alpha')
  assert.match(dp.wouldTrigger?.description ?? '', /projects\/\*\*\/\*\.md/)
  assert.match(dp.wouldTrigger?.note ?? '', /不扫描文档/)

  const ep = all.find((p) => p.ruleId === eventRule.id)!
  assert.equal(ep.wouldTrigger?.triggerKind, 'event')
  assert.deepEqual(ep.wouldTrigger?.eventKinds, ['task_failed'])
  assert.equal(ep.wouldTrigger?.project, 'alpha')

  // preview is read-only: nothing was fired
  const fired = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM proactive_rules WHERE last_fired_at IS NOT NULL`)
  assert.equal(Number(fired.rows[0]?.n), 0)

  // a disabled rule previews as disabled, never as due
  await rules.update(eventRule.id, { enabled: false })
  const disabled = await rules.previewOne(eventRule.id, { timezone: ASIA, now: NOW })
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.due, false)
  assert.match(disabled.explanation, /已禁用/)
})

test('matching helpers: doc path globs, project scoping and event kinds', async () => {
  const doc = await create({ name: '文档', triggerKind: 'doc_change', condition: { pathGlob: 'projects/**/*.md', project: 'alpha' } })
  const ev = await create({ name: '事件', triggerKind: 'event', condition: { kinds: ['task_failed', 'task_stall'], project: 'alpha' } })
  const d = (await rules.get(doc.id))!
  const e = (await rules.get(ev.id))!
  assert.equal(rules.matchesDocChange(d, { path: 'projects/alpha/spec.md', project: 'alpha' }), true)
  assert.equal(rules.matchesDocChange(d, { path: 'projects/alpha/deep/spec.md', project: 'alpha' }), true)
  assert.equal(rules.matchesDocChange(d, { path: 'inbox/tasks.md', project: 'alpha' }), false)
  assert.equal(rules.matchesDocChange(d, { path: 'projects/alpha/spec.md', project: 'beta' }), false)
  assert.equal(rules.matchesEvent(e, { kind: 'task_failed', project: 'alpha' }), true)
  assert.equal(rules.matchesEvent(e, { kind: 'turn_done', project: 'alpha' }), false)
  assert.equal(rules.matchesEvent(e, { kind: 'task_failed', project: 'beta' }), false)
  // disabled rules match nothing even if the condition would
  await rules.update(ev.id, { enabled: false })
  assert.equal(rules.matchesEvent((await rules.get(ev.id))!, { kind: 'task_failed', project: 'alpha' }), false)
  assert.equal(globToRegExp('**/*.md').test('a.md'), true)
  assert.equal(globToRegExp('*.md').test('a/b.md'), false)
})
