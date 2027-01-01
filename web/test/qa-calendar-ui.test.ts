import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  addDays,
  at,
  conflictMap,
  hm,
  layoutDay,
  minutesOfDay,
  mondayOf,
  onDay,
  overlaps,
  parseNL,
  parseStoreISO,
  sameDay,
  snap15,
  startOfDay,
  suggestSlot,
  toItem,
  ymdStr,
  type Item,
} from '../src/pages/calendar/cal-utils.ts'
import zhCalendar from '../src/i18n/zh/calendar.ts'
import enCalendar from '../src/i18n/en/calendar.ts'
import zhInbox from '../src/i18n/zh/inbox.ts'
import enInbox from '../src/i18n/en/inbox.ts'
import zhLive from '../src/i18n/zh/live.ts'
import enLive from '../src/i18n/en/live.ts'

const here = dirname(fileURLToPath(import.meta.url))
const calDir = resolve(here, '../src/pages/calendar')

const mkItem = (overrides: Partial<Item> & { id: string; start: Date; end: Date }): Item => ({
  title: overrides.id,
  allDay: false,
  status: 'confirmed',
  by: 'human',
  ...overrides,
})

const d = (y: number, m: number, day: number, h = 0, min = 0, sec = 0) =>
  new Date(y, m - 1, day, h, min, sec, 0)

/** Pure mirror of MonthGrid's monthDays algorithm for verification (plus direct source parity check). */
function computeMonthDays(anchor: Date): { days: Date[]; month: number } {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1)
  const start = addDays(first, -((first.getDay() + 6) % 7))
  const last = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0)
  const rows = Math.ceil((((first.getDay() + 6) % 7) + last.getDate()) / 7)
  return { days: Array.from({ length: rows * 7 }, (_, i) => addDays(start, i)), month: anchor.getMonth() }
}

test('Calendar range & grid math: Monday alignment, month boundaries, leap year Feb 29, year rollover Dec 31 -> Jan 1', () => {
  // Monday alignment across an entire week (Mon 2026-11-16 .. Sun 2026-11-22)
  for (let day = 16; day <= 22; day++) {
    const m = mondayOf(d(2026, 11, day, 15, 45))
    assert.equal(ymdStr(m), '2026-11-16', `2026-11-${day} should align to Monday 2026-11-16`)
    assert.equal(m.getDay(), 1)
    assert.equal(m.getHours(), 0)
    assert.equal(m.getMinutes(), 0)
  }

  // Leap year Feb 2028 includes Feb 29
  const feb2028 = computeMonthDays(d(2028, 2, 15))
  assert.equal(feb2028.month, 1)
  assert.equal(feb2028.days.length % 7, 0)
  assert.equal(feb2028.days[0].getDay(), 1) // starts on Monday
  assert.equal(feb2028.days[feb2028.days.length - 1].getDay(), 0) // ends on Sunday
  assert.ok(feb2028.days.some((x) => ymdStr(x) === '2028-02-29'), 'leap year Feb 2028 must include Feb 29')

  // Non-leap year Feb 2026 excludes Feb 29
  const feb2026 = computeMonthDays(d(2026, 2, 10))
  assert.equal(feb2026.days.some((x) => ymdStr(x) === '2026-02-29'), false)
  assert.ok(feb2026.days.some((x) => ymdStr(x) === '2026-02-28'))

  // Exact 4-row February (2027-02-01 is a Monday, 28 days -> exactly 28 cells)
  const feb2027 = computeMonthDays(d(2027, 2, 1))
  assert.equal(feb2027.days.length, 28)
  assert.equal(ymdStr(feb2027.days[0]), '2027-02-01')
  assert.equal(ymdStr(feb2027.days[27]), '2027-02-28')

  // Year rollover: Dec 31, 2026 -> Jan 1, 2027
  const dec2026 = computeMonthDays(d(2026, 12, 31))
  assert.equal(ymdStr(addDays(d(2026, 12, 31), 1)), '2027-01-01')
  assert.ok(dec2026.days.some((x) => ymdStr(x) === '2026-12-31'))
  assert.ok(dec2026.days.some((x) => ymdStr(x) === '2027-01-01'))
  assert.equal(ymdStr(dec2026.days[0]), '2026-11-30') // Monday leading spillover
  assert.equal(ymdStr(dec2026.days[dec2026.days.length - 1]), '2027-01-03') // Sunday trailing spillover

  // 3-day range across year boundary
  const threeDay = Array.from({ length: 3 }, (_, i) => addDays(d(2026, 12, 30), i))
  assert.deepEqual(threeDay.map(ymdStr), ['2026-12-30', '2026-12-31', '2027-01-01'])

  // Basic helpers
  assert.equal(sameDay(d(2026, 3, 15, 0, 1), d(2026, 3, 15, 23, 59)), true)
  assert.equal(sameDay(d(2026, 3, 15, 23, 59), d(2026, 3, 16, 0, 0)), false)
  assert.equal(hm(d(2026, 3, 15, 9, 5)), '09:05')
  assert.equal(minutesOfDay(d(2026, 3, 15, 14, 30)), 870)
  assert.equal(snap15(22), 15)
  assert.equal(snap15(23), 30)
  assert.equal(hm(at(d(2026, 3, 15), 90)), '01:30')
})

test('REGRESSION C3: parseStoreISO parses date-only ISO as local midnight, and onDay handles midnight point events & exclusive all-day ends', () => {
  // Date-only ISO string MUST parse as local midnight (00:00), never UTC midnight (which shifts in non-UTC timezones)
  const localMid = parseStoreISO('2026-03-15')
  assert.equal(localMid.getFullYear(), 2026)
  assert.equal(localMid.getMonth(), 2)
  assert.equal(localMid.getDate(), 15)
  assert.equal(localMid.getHours(), 0, 'date-only ISO must parse as local 00:00, not UTC 00:00')
  assert.equal(localMid.getMinutes(), 0)

  // Local datetime ISO still parses accurately
  const dt = parseStoreISO('2026-03-15T14:30:00')
  assert.equal(ymdStr(dt), '2026-03-15')
  assert.equal(hm(dt), '14:30')

  // Multi-day cross-midnight timed event (22:00 Mar 15 -> 01:00 Mar 16)
  const cross = mkItem({ id: 'cross', start: d(2026, 3, 15, 22, 0), end: d(2026, 3, 16, 1, 0) })
  assert.equal(onDay(cross, d(2026, 3, 14)), false)
  assert.equal(onDay(cross, d(2026, 3, 15)), true)
  assert.equal(onDay(cross, d(2026, 3, 16)), true)
  assert.equal(onDay(cross, d(2026, 3, 17)), false)

  // Timed event ending exactly at midnight (22:00 Mar 15 -> 00:00 Mar 16) must NOT spill onto Mar 16
  const endsAtMid = mkItem({ id: 'midend', start: d(2026, 3, 15, 22, 0), end: d(2026, 3, 16, 0, 0) })
  assert.equal(onDay(endsAtMid, d(2026, 3, 15)), true)
  assert.equal(onDay(endsAtMid, d(2026, 3, 16)), false)

  // All-day event (inclusive 23:59 end)
  const allDayInc = mkItem({ id: 'ad_inc', allDay: true, start: d(2026, 3, 15, 0, 0), end: d(2026, 3, 15, 23, 59) })
  assert.equal(onDay(allDayInc, d(2026, 3, 14)), false)
  assert.equal(onDay(allDayInc, d(2026, 3, 15)), true)
  assert.equal(onDay(allDayInc, d(2026, 3, 16)), false)

  // All-day event (exclusive next-day 00:00 end, common in RFC5545 / external sync) MUST NOT bleed onto Mar 16
  const allDayExc = mkItem({ id: 'ad_exc', allDay: true, start: d(2026, 3, 15, 0, 0), end: d(2026, 3, 16, 0, 0) })
  assert.equal(onDay(allDayExc, d(2026, 3, 15)), true)
  assert.equal(onDay(allDayExc, d(2026, 3, 16)), false, 'exclusive-end all-day event must not bleed into next day')

  // Multi-day all-day event spanning year rollover (Dec 31 -> Jan 2)
  const multiAd = mkItem({ id: 'ad_multi', allDay: true, start: d(2026, 12, 31, 0, 0), end: d(2027, 1, 2, 23, 59) })
  assert.equal(onDay(multiAd, d(2026, 12, 30)), false)
  assert.equal(onDay(multiAd, d(2026, 12, 31)), true)
  assert.equal(onDay(multiAd, d(2027, 1, 1)), true)
  assert.equal(onDay(multiAd, d(2027, 1, 2)), true)
  assert.equal(onDay(multiAd, d(2027, 1, 3)), false)

  // Zero-duration / point event at exact midnight (00:00 -> 00:00) MUST appear on its day
  const pointMid = mkItem({ id: 'pt_mid', start: d(2026, 3, 15, 0, 0), end: d(2026, 3, 15, 0, 0) })
  assert.equal(onDay(pointMid, d(2026, 3, 15)), true, 'zero-duration event at 00:00 must appear on its day')
  assert.equal(onDay(pointMid, d(2026, 3, 14)), false)
  assert.equal(onDay(pointMid, d(2026, 3, 16)), false)

  // Zero-duration / point event mid-day
  const pointMidDay = mkItem({ id: 'pt_noon', start: d(2026, 3, 15, 12, 0), end: d(2026, 3, 15, 12, 0) })
  assert.equal(onDay(pointMidDay, d(2026, 3, 15)), true)
  assert.equal(onDay(pointMidDay, d(2026, 3, 16)), false)

  // Invalid date returns false safely
  const bad = mkItem({ id: 'bad', start: new Date('invalid'), end: new Date('invalid') })
  assert.equal(onDay(bad, d(2026, 3, 15)), false)
})

test('REGRESSION C4: layoutDay handles 2-way, 3-way, nested, partial chains, zero-duration pairs, inverted & pre-1970 events without overlap or NaN', () => {
  // Helper asserting NO two overlapping boxes occupy the same column, and all col/cols are valid integers
  const assertValidLayout = (laid: ReturnType<typeof layoutDay>, label: string) => {
    for (const box of laid) {
      assert.ok(Number.isInteger(box.col) && box.col >= 0, `${label}: invalid col ${box.col}`)
      assert.ok(Number.isInteger(box.cols) && box.cols >= 1, `${label}: invalid cols ${box.cols}`)
      assert.ok(box.col < box.cols, `${label}: col ${box.col} >= cols ${box.cols}`)
      assert.ok(Number.isFinite(100 / box.cols), `${label}: non-finite width`)
    }
    for (let i = 0; i < laid.length; i++) {
      for (let j = i + 1; j < laid.length; j++) {
        const a = laid[i], b = laid[j]
        if (a.col === b.col) {
          assert.equal(
            overlaps(a.item, b.item),
            false,
            `${label}: overlapping items ${a.item.id} & ${b.item.id} placed in same col ${a.col}`,
          )
        }
      }
    }
  }

  // Back-to-back touching: separate clusters, each full-width (cols=1)
  const b2b = layoutDay([
    mkItem({ id: 'a', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 11, 0) }),
    mkItem({ id: 'b', start: d(2026, 3, 15, 11, 0), end: d(2026, 3, 15, 12, 0) }),
  ])
  assertValidLayout(b2b, 'back-to-back')
  assert.deepEqual(b2b.map((x) => [x.item.id, x.col, x.cols]), [['a', 0, 1], ['b', 0, 1]])

  // 2-way overlap
  const two = layoutDay([
    mkItem({ id: 'a', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 11, 0) }),
    mkItem({ id: 'b', start: d(2026, 3, 15, 10, 30), end: d(2026, 3, 15, 11, 30) }),
  ])
  assertValidLayout(two, '2-way')
  assert.deepEqual(two.map((x) => [x.item.id, x.col, x.cols]), [['a', 0, 2], ['b', 1, 2]])

  // 3-way simultaneous overlap
  const three = layoutDay([
    mkItem({ id: 'a', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 12, 0) }),
    mkItem({ id: 'b', start: d(2026, 3, 15, 10, 15), end: d(2026, 3, 15, 11, 45) }),
    mkItem({ id: 'c', start: d(2026, 3, 15, 10, 30), end: d(2026, 3, 15, 11, 30) }),
  ])
  assertValidLayout(three, '3-way')
  assert.equal(three.every((x) => x.cols === 3), true)
  assert.deepEqual(new Set(three.map((x) => x.col)), new Set([0, 1, 2]))

  // Nested + partial chain (A: 09:00-10:30, B: 10:00-11:30, C: 11:00-12:00 -> reuses col 0, total cols=2)
  const chain = layoutDay([
    mkItem({ id: 'a', start: d(2026, 3, 15, 9, 0), end: d(2026, 3, 15, 10, 30) }),
    mkItem({ id: 'b', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 11, 30) }),
    mkItem({ id: 'c', start: d(2026, 3, 15, 11, 0), end: d(2026, 3, 15, 12, 0) }),
  ])
  assertValidLayout(chain, 'partial-chain')
  assert.deepEqual(chain.map((x) => [x.item.id, x.col, x.cols]), [['a', 0, 2], ['b', 1, 2], ['c', 0, 2]])

  // REGRESSION: two zero-duration events at the exact same start time MUST get distinct columns!
  const twoPts = layoutDay([
    mkItem({ id: 'p1', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 10, 0) }),
    mkItem({ id: 'p2', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 10, 0) }),
  ])
  assertValidLayout(twoPts, 'two-zero-duration')
  assert.equal(twoPts.length, 2)
  assert.equal(twoPts[0].cols, 2, 'two zero-duration events at same timestamp must split into 2 columns')
  assert.notEqual(twoPts[0].col, twoPts[1].col)

  // REGRESSION: two zero-duration events + 1 timed event at 10:00 -> 3 distinct columns!
  const mixPts = layoutDay([
    mkItem({ id: 't1', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 11, 0) }),
    mkItem({ id: 'p1', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 10, 0) }),
    mkItem({ id: 'p2', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 10, 0) }),
  ])
  assertValidLayout(mixPts, 'mixed-zero-duration')
  assert.equal(mixPts.every((x) => x.cols === 3), true, 'timed + 2 point events at 10:00 need 3 columns')
  assert.deepEqual(new Set(mixPts.map((x) => x.col)), new Set([0, 1, 2]))

  // REGRESSION: pre-1970 dates & inverted/invalid-date items do not break layout
  const pre70 = layoutDay([
    mkItem({ id: 'h1', start: d(1969, 7, 20, 10, 0), end: d(1969, 7, 20, 11, 0) }),
    mkItem({ id: 'h2', start: d(1969, 7, 20, 11, 0), end: d(1969, 7, 20, 12, 0) }),
  ])
  assertValidLayout(pre70, 'pre-1970')
  assert.deepEqual(pre70.map((x) => [x.item.id, x.col, x.cols]), [['h1', 0, 1], ['h2', 0, 1]])

  const withInvalid = layoutDay([
    mkItem({ id: 'ok', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 11, 0) }),
    mkItem({ id: 'inv', start: d(2026, 3, 15, 11, 0), end: d(2026, 3, 15, 10, 0) }),
    mkItem({ id: 'nan', start: new Date('invalid'), end: d(2026, 3, 15, 12, 0) }),
  ])
  assertValidLayout(withInvalid, 'with-invalid')
  assert.equal(withInvalid.some((x) => x.item.id === 'nan'), false)
})

test('REGRESSION C5: AI pending/tentative events & strict time conflict rules (touching, overlap, contained, cancelled, all-day, point events, suggestSlot)', () => {
  const confirmed = mkItem({ id: 'ev_conf', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 11, 0), status: 'confirmed', by: 'human' })
  const backToBack = mkItem({ id: 'ev_b2b', start: d(2026, 3, 15, 11, 0), end: d(2026, 3, 15, 12, 0), status: 'confirmed', by: 'sync', syncedTo: 'feishu:cal_1' })
  const aiPendingOverlap = mkItem({ id: 'ev_ai_pend', start: d(2026, 3, 15, 10, 30), end: d(2026, 3, 15, 11, 30), status: 'pending', by: 'agent' })
  const cancelledOverlap = mkItem({ id: 'ev_cancel', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 11, 0), status: 'cancelled', by: 'agent' })
  const allDay = mkItem({ id: 'ev_allday', start: d(2026, 3, 15, 0, 0), end: d(2026, 3, 15, 23, 59), allDay: true, status: 'confirmed', by: 'human' })
  const contained = mkItem({ id: 'ev_inside', start: d(2026, 3, 15, 10, 15), end: d(2026, 3, 15, 10, 45), status: 'confirmed', by: 'sync', syncedTo: 'caldav:1' })

  // Back-to-back touching events MUST NOT falsely conflict
  assert.equal(overlaps(confirmed, backToBack), false)
  assert.equal(overlaps(backToBack, confirmed), false)
  const b2bMap = conflictMap([confirmed, backToBack, cancelledOverlap, allDay])
  assert.equal(b2bMap.size, 0, 'back-to-back, cancelled, and all-day events must not trigger false conflicts')

  // AI pending event overlapping BOTH confirmed and synced events detects both conflicts symmetrically
  const map = conflictMap([confirmed, backToBack, aiPendingOverlap, cancelledOverlap, allDay, contained])
  assert.equal(map.has('ev_cancel'), false, 'cancelled event must never appear in conflictMap')
  assert.equal(map.has('ev_allday'), false, 'all-day event must never appear in conflictMap')
  assert.deepEqual(new Set(map.get('ev_ai_pend')?.map((x) => x.id)), new Set(['ev_conf', 'ev_b2b', 'ev_inside']))
  assert.deepEqual(new Set(map.get('ev_conf')?.map((x) => x.id)), new Set(['ev_ai_pend', 'ev_inside']))
  assert.deepEqual(new Set(map.get('ev_b2b')?.map((x) => x.id)), new Set(['ev_ai_pend']))

  // Point/zero-duration events: same-start & identical instant MUST conflict; touching end MUST NOT
  const ptAtStart = mkItem({ id: 'pt_start', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 10, 0) })
  const ptAtStart2 = mkItem({ id: 'pt_start2', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 10, 0) })
  const ptInside = mkItem({ id: 'pt_in', start: d(2026, 3, 15, 10, 30), end: d(2026, 3, 15, 10, 30) })
  const ptAtEnd = mkItem({ id: 'pt_end', start: d(2026, 3, 15, 11, 0), end: d(2026, 3, 15, 11, 0) })
  assert.equal(overlaps(confirmed, ptAtStart), true, 'point event at timed start must conflict')
  assert.equal(overlaps(ptAtStart, confirmed), true, 'overlaps must be symmetric')
  assert.equal(overlaps(ptAtStart, ptAtStart2), true, 'two point events at same instant must conflict')
  assert.equal(overlaps(confirmed, ptInside), true, 'point event inside timed event must conflict')
  assert.equal(overlaps(confirmed, ptAtEnd), false, 'point event touching timed end must NOT conflict')

  // suggestSlot: skips over busy block ending at :45 + adjacent 11:00-12:00 block to find 12:00 (not 12:15!)
  const blocker1 = mkItem({ id: 'b1', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 10, 45) })
  const blocker2 = mkItem({ id: 'b2', start: d(2026, 3, 15, 11, 0), end: d(2026, 3, 15, 12, 0) })
  const cand = mkItem({ id: 'cand', start: d(2026, 3, 15, 10, 0), end: d(2026, 3, 15, 11, 0), status: 'pending', by: 'agent' })
  const slot = suggestSlot(cand, [cand, blocker1, blocker2])
  assert.ok(slot)
  assert.equal(hm(slot), '12:00', 'suggestSlot should find 12:00 right after blocker2 ends, not skip to 12:15')

  // suggestSlot returns null for all-day event and when schedule is full past 21:00
  assert.equal(suggestSlot(allDay, [allDay, confirmed]), null)
  const fullDay = mkItem({ id: 'full', start: d(2026, 3, 15, 9, 0), end: d(2026, 3, 15, 22, 0) })
  assert.equal(suggestSlot(cand, [cand, fullDay]), null)

  // toItem preserves AI pending/agent fields cleanly
  const converted = toItem({
    id: 'ev_conv', title: 'AI Sync', start: '2026-03-15T14:00:00', end: '2026-03-15T15:00:00',
    status: 'pending', by: 'agent', syncedTo: 'feishu:1',
  })
  assert.equal(converted.status, 'pending')
  assert.equal(converted.by, 'agent')
  assert.equal(converted.allDay, false)
  assert.equal(hm(converted.start), '14:00')
})

test('REGRESSION C6: parseNL handles Chinese/English dates, leap year, night period ("夜里"), and rejects impossible dates/times', () => {
  const now = d(2026, 11, 18, 9, 20) // Wednesday

  // Standard cases
  const p1 = parseNL('明天下午2点半和张三对方案', now)
  assert.equal(p1.found, true)
  assert.equal(ymdStr(p1.date!), '2026-11-19')
  assert.equal(p1.h, 14)
  assert.equal(p1.m, 30)
  assert.equal(p1.title, '和张三对方案')

  const p2 = parseNL('tomorrow 3:15pm Review PR', now)
  assert.equal(p2.found, true)
  assert.equal(ymdStr(p2.date!), '2026-11-19')
  assert.equal(p2.h, 15)
  assert.equal(p2.m, 15)
  assert.equal(p2.title, 'Review PR')

  // Valid leap year date accepted
  const leapOk = parseNL('2028-02-29 Leap Day Sync', now)
  assert.equal(leapOk.found, true)
  assert.equal(ymdStr(leapOk.date!), '2028-02-29')

  // REGRESSION: "夜里9点" must resolve to 21:00, not 09:00!
  const night = parseNL('今天夜里9点部署发布', now)
  assert.equal(night.found, true)
  assert.equal(night.h, 21, '夜里9点 must resolve to 21:00, not 09:00')
  assert.equal(night.m, 0)

  // REGRESSION: impossible dates like 2026-02-29 (non-leap) or 2026-02-30 must NOT silently roll into March!
  const nonLeap = parseNL('2026-02-29 Impossible date', now)
  assert.equal(nonLeap.date, undefined, '2026-02-29 in non-leap year must be rejected, not rolled to March 1')

  const feb30 = parseNL('2026-02-30 Impossible date', now)
  assert.equal(feb30.date, undefined, '2026-02-30 must be rejected, not rolled to March 2')

  // REGRESSION: impossible times like 24点, 3点80分, 99:99pm must NOT produce out-of-range h/m!
  const h24 = parseNL('明天24点检查', now)
  assert.equal(h24.h, undefined, '24点 must not produce invalid hour 24')

  const m80 = parseNL('明天3点80分开会', now)
  assert.equal(m80.h, undefined, '3点80分 must not produce invalid minute 80')

  const badAmPm = parseNL('99:99pm nonsense', now)
  assert.equal(badAmPm.h, undefined, '99:99pm must be rejected')
})

test('REGRESSION C1/C2/C7/C8: calendar UI source contracts, live clock usage, allDay reschedule, Agenda empty state, URL validation & conflict card', async () => {
  // C1: MonthGrid, TimeGrid, parts MUST import NOW from ../../lib/clock (not frozen ../../data/mock!)
  for (const fname of ['MonthGrid.tsx', 'TimeGrid.tsx', 'parts.tsx', 'index.tsx']) {
    const src = readFileSync(join(calDir, fname), 'utf8')
    assert.equal(
      /import\s*\{[^}]*\bNOW\b[^}]*\}\s*from\s*['"]\.\.\/\.\.\/data\/mock['"]/.test(src),
      false,
      `${fname} must import NOW from ../../lib/clock, not frozen ../../data/mock`,
    )
  }

  // C2: Rescheduling in index.tsx must pass v.allDay to moveTo / patch
  const indexSrc = readFileSync(join(calDir, 'index.tsx'), 'utf8')
  assert.match(
    indexSrc,
    /moveTo\(\s*selected\.id\s*,\s*v\.start\s*,\s*v\.end\s*,\s*['"]form['"]\s*,\s*v\.allDay\s*\)/,
    'reschedule submit must pass v.allDay to moveTo',
  )

  // C7: Agenda empty state must distinguish onlyPending vs normal empty, and phone FAB must not require hasEvents
  assert.match(
    indexSrc,
    /onlyPending\s*\?\s*t\(['"]calendar\.empty\.pendingNone['"]\)\s*:\s*t\(['"]calendar\.empty\.body['"]\)/,
    'Agenda empty state must use calendar.empty.body when onlyPending is false',
  )
  assert.equal(
    /phone\s*&&\s*hasEvents\s*&&\s*!side/.test(indexSrc),
    false,
    'Phone FAB must remain available even when calendar has 0 events',
  )

  // C8: CalendarSyncDrawer URL validation, Feishu reuseSourceId payload hygiene, & CalendarConflictCard diff/date safety
  const calUtils = await import('../src/pages/calendar/cal-utils.ts') as Record<string, unknown>
  assert.equal(typeof calUtils.isValidCalUrl, 'function', 'cal-utils must export isValidCalUrl used by CalendarSyncDrawer')
  const isValidCalUrl = calUtils.isValidCalUrl as (raw: string) => boolean
  assert.equal(isValidCalUrl('https://calendar.example.com/feed.ics'), true)
  assert.equal(isValidCalUrl('webcal://calendar.example.com/feed.ics'), true)
  assert.equal(isValidCalUrl('webcals://calendar.example.com/feed.ics'), true)
  assert.equal(isValidCalUrl('http://127.0.0.1:19480/feed.ics'), true)
  assert.equal(isValidCalUrl('http://localhost:8080/cal'), true)
  assert.equal(isValidCalUrl('http://example.com/insecure.ics'), false, 'non-loopback http:// must be rejected')
  assert.equal(isValidCalUrl('https://user:pass@calendar.example.com/feed.ics'), false, 'embedded credentials in URL must be rejected')
  assert.equal(isValidCalUrl('javascript:alert(1)'), false)
  assert.equal(isValidCalUrl(''), false)

  assert.equal(typeof calUtils.buildCalendarSyncCreatePayload, 'function', 'cal-utils must export buildCalendarSyncCreatePayload')
  const buildCalendarSyncCreatePayload = calUtils.buildCalendarSyncCreatePayload as (
    input: Record<string, unknown>,
  ) => { ok: true; payload: Record<string, unknown> } | { ok: false; errorKey: string }
  // Feishu reuseSourceId MUST NOT leak stale appId/appSecret
  const feishuReuse = buildCalendarSyncCreatePayload({
    tab: 'feishu',
    name: 'Work Feishu',
    url: '',
    direction: 'bidirectional',
    pollIntervalSec: 900,
    bearerToken: '',
    username: '',
    password: '',
    region: 'feishu',
    calendarId: 'primary',
    appId: 'cli_stale',
    appSecret: 'sec_stale',
    reuseSourceId: 'src_existing',
  })
  assert.equal(feishuReuse.ok, true)
  if (feishuReuse.ok) {
    assert.equal(feishuReuse.payload.sourceId, 'src_existing')
    const creds = feishuReuse.payload.credentials as Record<string, unknown> | undefined
    assert.equal(creds?.appId, undefined, 'stale appId must not be sent when reusing sourceId')
    assert.equal(creds?.appSecret, undefined, 'stale appSecret must not be sent when reusing sourceId')
  }

  // CalDAV missing credentials fails with errCaldavCreds
  const caldavMissing = buildCalendarSyncCreatePayload({
    tab: 'caldav',
    name: 'iCloud',
    url: 'https://caldav.icloud.com/',
    direction: 'bidirectional',
    pollIntervalSec: 900,
    bearerToken: '',
    username: '',
    password: '',
    region: 'feishu',
    calendarId: 'primary',
    appId: '',
    appSecret: '',
    reuseSourceId: '',
  })
  assert.equal(caldavMissing.ok, false)
  if (!caldavMissing.ok) assert.equal(caldavMissing.errorKey, 'calendar.sync.errCaldavCreds')

  // ICS rejects URL with embedded credentials
  const icsCredUrl = buildCalendarSyncCreatePayload({
    tab: 'ics',
    name: 'Bad Feed',
    url: 'https://alice:secret@example.com/a.ics',
    direction: 'pull',
    pollIntervalSec: 900,
    bearerToken: '',
    username: '',
    password: '',
    region: 'feishu',
    calendarId: 'primary',
    appId: '',
    appSecret: '',
    reuseSourceId: '',
  })
  assert.equal(icsCredUrl.ok, false)
  if (!icsCredUrl.ok) assert.equal(icsCredUrl.errorKey, 'calendar.sync.errUrl')

  // CalendarConflictCard exported helpers: diff detection & safe date formatting
  assert.equal(typeof calUtils.computeConflictDiff, 'function', 'cal-utils must export computeConflictDiff')
  assert.equal(typeof calUtils.formatConflictSideWhen, 'function', 'cal-utils must export formatConflictSideWhen')
  const computeConflictDiff = calUtils.computeConflictDiff as (
    local: Record<string, unknown>,
    remote: Record<string, unknown>,
  ) => { titleDiff: boolean; timeDiff: boolean; locDiff: boolean; showLoc: boolean }
  const formatConflictSideWhen = calUtils.formatConflictSideWhen as (
    side: Record<string, unknown>,
    lang: 'zh' | 'en',
    t: (k: string) => string,
  ) => string
  const diff = computeConflictDiff(
    { title: 'Standup', start: '2026-03-15T10:00:00', end: '2026-03-15T10:30:00', location: 'Room A' },
    { title: 'Standup', start: '2026-03-15T10:30:00', end: '2026-03-15T11:00:00', location: 'Room B' },
  )
  assert.deepEqual(diff, { titleDiff: false, timeDiff: true, locDiff: true, showLoc: true })
  const deletedDiff = computeConflictDiff(
    { title: 'Gone', start: '', end: '', deleted: true },
    { title: 'Remote', start: '2026-03-15T10:00:00', end: '2026-03-15T11:00:00' },
  )
  assert.equal(deletedDiff.titleDiff, false)
  assert.equal(deletedDiff.timeDiff, false)
  const dateOnlyFormatted = formatConflictSideWhen(
    { title: 'Holiday', start: '2026-03-15', end: '2026-03-15', allDay: true },
    'en',
    (k: string) => enCalendar[k] ?? k,
  )
  assert.ok(dateOnlyFormatted.includes('3/15') && dateOnlyFormatted.includes('All day'), `got ${dateOnlyFormatted}`)

  // Safe ISO timestamp formatting (no RangeError on NaN / Infinity / out-of-range epoch)
  assert.equal(typeof calUtils.safeIsoFromMs, 'function', 'cal-utils must export safeIsoFromMs')
  const safeIsoFromMs = calUtils.safeIsoFromMs as (ms: number | null | undefined) => string | null
  assert.equal(safeIsoFromMs(NaN), null)
  assert.equal(safeIsoFromMs(Infinity), null)
  assert.equal(safeIsoFromMs(1e20), null)
  assert.equal(safeIsoFromMs(0), null)
  assert.ok(safeIsoFromMs(Date.UTC(2026, 2, 15, 10, 0, 0))?.startsWith('2026-03-15'))

  // Ensure CalendarSyncDrawer and CalendarConflictCard actually delegate to these helpers
  const drawerSrc = readFileSync(join(calDir, 'CalendarSyncDrawer.tsx'), 'utf8')
  assert.ok(drawerSrc.includes('buildCalendarSyncCreatePayload'), 'CalendarSyncDrawer must use buildCalendarSyncCreatePayload')
  const cardSrc = readFileSync(join(calDir, 'CalendarConflictCard.tsx'), 'utf8')
  assert.ok(cardSrc.includes('computeConflictDiff') && cardSrc.includes('formatConflictSideWhen'), 'CalendarConflictCard must use shared diff/date helpers')
})

test('Calendar i18n completeness: every static and dynamic calendar/inbox.sync key exists in both zh and en', () => {
  const zh: Record<string, string> = { ...zhCalendar, ...zhInbox, ...zhLive }
  const en: Record<string, string> = { ...enCalendar, ...enInbox, ...enLive }
  const files = readdirSync(calDir).filter((f) => /\.(ts|tsx)$/.test(f))
  for (const f of files) {
    const src = readFileSync(join(calDir, f), 'utf8')
    for (const m of src.matchAll(/\bt\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
      const k = m[1]
      if (k.startsWith('common.') || k.startsWith('offline.')) continue
      assert.ok(zh[k], `missing zh key ${k} referenced in ${f}`)
      assert.ok(en[k], `missing en key ${k} referenced in ${f}`)
    }
  }
  const dynamicGroups: Record<string, string[]> = {
    'calendar.sync.provider.': ['ics', 'caldav', 'feishu', 'lark'],
    'calendar.sync.dir.': ['pull', 'bidirectional'],
    'calendar.sync.status.': ['idle', 'active', 'syncing', 'connected', 'error', 'paused', 'auth_required'],
    'calendar.status.': ['confirmed', 'pending', 'cancelled'],
    'calendar.rem.': ['none', 'start', '10m', '1h', '1d'],
  }
  for (const [prefix, values] of Object.entries(dynamicGroups)) {
    for (const v of values) {
      const k = prefix + v
      assert.ok(zh[k], `missing zh dynamic key ${k}`)
      assert.ok(en[k], `missing en dynamic key ${k}`)
    }
  }
})
