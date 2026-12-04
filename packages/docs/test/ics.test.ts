import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseIcs,
  serializeIcsEvent,
  calendarEventHash,
  deterministicSyncEventId,
} from '../src/ics.ts'
import { validateEvents, serializeEvent, parseEvents } from '../src/mdEvents.ts'

test('parseIcs: unfolding, text unescaping, exclusive DTEND all-day, UTC/TZID conversion, zero-duration clamp', () => {
  const raw = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'X-WR-CALNAME:Team Calendar',
    'BEGIN:VEVENT',
    'UID:allday-1@example.com',
    'DTSTART;VALUE=DATE:20261120',
    'DTEND;VALUE=DATE:20261121',
    'SUMMARY:Project Kickoff\\, Day 1',
    'LOCATION:Room A\\; Floor 3',
    'DESCRIPTION:Line 1\\nLine 2\\\\end',
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:utc-meeting@example.com',
    'DTSTART:20261120T013000Z',
    'DTEND:20261120T023000Z',
    'SUMMARY:Morning Sync with',
    '  Distributed Team',
    'ATTENDEE;CN="Alice, Wang":mailto:alice@example.com',
    'STATUS:TENTATIVE',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:zero-dur@example.com',
    'DTSTART;TZID=Asia/Shanghai:20261120T140000',
    'DTEND;TZID=Asia/Shanghai:20261120T140000',
    'SUMMARY:Instant Check-in',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const cal = parseIcs(raw, { defaultTz: 'Asia/Shanghai' })
  assert.equal(cal.calName, 'Team Calendar')
  assert.equal(cal.events.length, 3)

  const e1 = cal.events.find((e) => e.uid === 'allday-1@example.com')!
  assert.equal(e1.allDay, true)
  assert.equal(e1.start, '2026-11-20T00:00:00')
  assert.equal(e1.end, '2026-11-20T23:59:00') // exclusive 20261121 converted to inclusive 2026-11-20
  assert.equal(e1.summary, 'Project Kickoff, Day 1')
  assert.equal(e1.location, 'Room A; Floor 3')
  assert.equal(e1.description, 'Line 1\nLine 2\\end')
  assert.equal(e1.status, 'confirmed')

  const e2 = cal.events.find((e) => e.uid === 'utc-meeting@example.com')!
  assert.equal(e2.allDay, false)
  assert.equal(e2.start, '2026-11-20T09:30:00') // 01:30Z -> 09:30 Asia/Shanghai
  assert.equal(e2.end, '2026-11-20T10:30:00')
  assert.equal(e2.summary, 'Morning Sync with Distributed Team')
  assert.deepEqual(e2.attendees, ['Alice, Wang'])
  assert.equal(e2.status, 'pending')

  const e3 = cal.events.find((e) => e.uid === 'zero-dur@example.com')!
  assert.equal(e3.start, '2026-11-20T14:00:00')
  assert.equal(e3.end, '2026-11-20T14:30:00') // clamped +30m

  // Verify all parsed events serialize into valid Markdown event lines
  const mdLines = cal.events.map((ev) =>
    serializeEvent({
      id: deterministicSyncEventId('calacc_1', ev.occurrenceKey),
      title: ev.summary,
      start: ev.start,
      end: ev.end,
      allDay: ev.allDay || undefined,
      status: ev.status,
      location: ev.location,
      by: 'sync',
      syncedTo: 'ics:calacc_1',
    }),
  )
  const doc = `---\ntype: calendar\ncreated: 2026-11-20\nmonth: 2026-11\n---\n\n${mdLines.join('\n')}\n`
  assert.deepEqual(validateEvents(doc, true), [])
  assert.equal(parseEvents('calendar/2026-11', doc).length, 3)
})

test('parseIcs: RRULE weekly expansion with EXDATE and RECURRENCE-ID override', () => {
  const raw = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:standup@example.com',
    'DTSTART;TZID=Asia/Shanghai:20261102T093000',
    'DTEND;TZID=Asia/Shanghai:20261102T100000',
    'SUMMARY:Weekly Standup',
    'RRULE:FREQ=WEEKLY;COUNT=4;BYDAY=MO',
    'EXDATE;TZID=Asia/Shanghai:20261109T093000',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:standup@example.com',
    'RECURRENCE-ID;TZID=Asia/Shanghai:20261116T093000',
    'DTSTART;TZID=Asia/Shanghai:20261116T110000',
    'DTEND;TZID=Asia/Shanghai:20261116T113000',
    'SUMMARY:Weekly Standup (Moved)',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const cal = parseIcs(raw, {
    defaultTz: 'Asia/Shanghai',
    expandFrom: '2026-11-01',
    expandTo: '2026-11-30',
  })
  // Nov 2 (regular), Nov 9 (excluded), Nov 16 (overridden to 11:00), Nov 23 (regular)
  assert.equal(cal.events.length, 3)
  const starts = cal.events.map((e) => e.start).sort()
  assert.deepEqual(starts, ['2026-11-02T09:30:00', '2026-11-16T11:00:00', '2026-11-23T09:30:00'])
  const moved = cal.events.find((e) => e.start === '2026-11-16T11:00:00')!
  assert.equal(moved.summary, 'Weekly Standup (Moved)')
  assert.equal(moved.occurrenceKey, 'standup@example.com#2026-11-16T09:30')
})

test('serializeIcsEvent round-trips timed and all-day CalEvent and calendarEventHash ignores order/whitespace', () => {
  const allDayEv = {
    id: 'ev_1',
    title: 'All-day Summit',
    start: '2026-11-20T00:00:00',
    end: '2026-11-21T23:59:00',
    allDay: true,
    status: 'confirmed' as const,
    location: 'Hall B',
    by: 'human' as const,
  }
  const ics = serializeIcsEvent(allDayEv, { uid: 'ev_1@anywhereai', tz: 'Asia/Shanghai' })
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20261120'))
  assert.ok(ics.includes('DTEND;VALUE=DATE:20261122')) // inclusive 20..21 -> exclusive 20..22
  const back = parseIcs(ics, { defaultTz: 'Asia/Shanghai' })
  assert.equal(back.events.length, 1)
  assert.equal(back.events[0]!.start, '2026-11-20T00:00:00')
  assert.equal(back.events[0]!.end, '2026-11-21T23:59:00')
  assert.equal(back.events[0]!.allDay, true)

  const h1 = calendarEventHash({ title: 'Sync', start: '2026-11-20T09:30:00', end: '2026-11-20T10:30:00', status: 'confirmed', people: ['Bob', 'Alice'] })
  const h2 = calendarEventHash({ title: ' Sync ', start: '2026-11-20T09:30:00', end: '2026-11-20T10:30:00', status: 'confirmed', people: ['Alice', 'Bob'] })
  assert.equal(h1, h2)
})

test('KI-01: serializeIcsEvent preserves UTC without -8h shift and supports explicit sourceTz conversion', () => {
  const ev = {
    id: 'ev_utc',
    title: 'UTC Sync',
    start: '2026-12-04T10:00:00',
    end: '2026-12-04T11:00:00',
    status: 'confirmed' as const,
    by: 'human' as const,
  }

  // tz: 'UTC' without sourceTz treats event wall time as UTC (no hardcoded Asia/Shanghai -8h shift)
  const icsUtc = serializeIcsEvent(ev, { uid: 'utc-1@anywhereai', tz: 'UTC' })
  assert.ok(icsUtc.includes('DTSTART:20261204T100000Z'), icsUtc)
  assert.ok(icsUtc.includes('DTEND:20261204T110000Z'), icsUtc)
  const roundTripUtc = parseIcs(icsUtc, { defaultTz: 'UTC' })
  assert.equal(roundTripUtc.events.length, 1)
  assert.equal(roundTripUtc.events[0]!.start, '2026-12-04T10:00:00')
  assert.equal(roundTripUtc.events[0]!.end, '2026-12-04T11:00:00')

  // Explicit sourceTz converts local wall time to UTC Z stamp cleanly
  const icsFromShanghai = serializeIcsEvent(ev, { uid: 'utc-2@anywhereai', tz: 'UTC', sourceTz: 'Asia/Shanghai' })
  assert.ok(icsFromShanghai.includes('DTSTART:20261204T020000Z'), icsFromShanghai)
  assert.ok(icsFromShanghai.includes('DTEND:20261204T030000Z'), icsFromShanghai)
  const roundTripShanghai = parseIcs(icsFromShanghai, { defaultTz: 'Asia/Shanghai' })
  assert.equal(roundTripShanghai.events[0]!.start, '2026-12-04T10:00:00')
  assert.equal(roundTripShanghai.events[0]!.end, '2026-12-04T11:00:00')

  // Explicit sourceTz converting UTC wall time to non-UTC target TZID (EST = UTC-5 in December)
  const icsToNy = serializeIcsEvent(ev, { uid: 'ny-1@anywhereai', tz: 'America/New_York', sourceTz: 'UTC' })
  assert.ok(icsToNy.includes('DTSTART;TZID=America/New_York:20261204T050000'), icsToNy)
  assert.ok(icsToNy.includes('DTEND;TZID=America/New_York:20261204T060000'), icsToNy)
  const roundTripNy = parseIcs(icsToNy, { defaultTz: 'UTC' })
  assert.equal(roundTripNy.events[0]!.start, '2026-12-04T10:00:00')
  assert.equal(roundTripNy.events[0]!.end, '2026-12-04T11:00:00')
})

test('KI-02: DAILY and WEEKLY RRULE fast-forward to windowStartDay when COUNT is absent, preserving phase and COUNT semantics', () => {
  // 1. Long-running DAILY (>5.5 years / >2000 days before window)
  const dailyOld = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:daily-2020@example.com',
    'DTSTART;TZID=Asia/Shanghai:20200101T090000',
    'DTEND;TZID=Asia/Shanghai:20200101T093000',
    'SUMMARY:Daily Check',
    'RRULE:FREQ=DAILY',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:daily-int3@example.com',
    'DTSTART;TZID=Asia/Shanghai:20200102T080000',
    'DTEND;TZID=Asia/Shanghai:20200102T083000',
    'SUMMARY:Every 3 Days',
    'RRULE:FREQ=DAILY;INTERVAL=3',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:daily-counted@example.com',
    'DTSTART;TZID=Asia/Shanghai:20200101T070000',
    'DTEND;TZID=Asia/Shanghai:20200101T073000',
    'SUMMARY:Counted Daily',
    'RRULE:FREQ=DAILY;COUNT=5',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:daily-expired@example.com',
    'DTSTART;TZID=Asia/Shanghai:20200101T060000',
    'DTEND;TZID=Asia/Shanghai:20200101T063000',
    'SUMMARY:Expired Daily',
    'RRULE:FREQ=DAILY;UNTIL=20250101T000000Z',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const dailyCal = parseIcs(dailyOld, {
    defaultTz: 'Asia/Shanghai',
    expandFrom: '2026-12-01',
    expandTo: '2026-12-05',
  })
  const dailyStarts = dailyCal.events.filter((e) => e.uid === 'daily-2020@example.com').map((e) => e.start)
  assert.deepEqual(dailyStarts, [
    '2026-12-01T09:00:00',
    '2026-12-02T09:00:00',
    '2026-12-03T09:00:00',
    '2026-12-04T09:00:00',
    '2026-12-05T09:00:00',
  ])
  // 2020-01-02 to 2026-12-01 is 2525 days; 2525 % 3 === 2 -> next aligned day is 2026-12-02, then 2026-12-05
  const int3Starts = dailyCal.events.filter((e) => e.uid === 'daily-int3@example.com').map((e) => e.start)
  assert.deepEqual(int3Starts, ['2026-12-02T08:00:00', '2026-12-05T08:00:00'])
  // COUNT=5 ended in Jan 2020 -> 0 instances in Dec 2026
  assert.equal(dailyCal.events.filter((e) => e.uid === 'daily-counted@example.com').length, 0)
  // UNTIL in 2025 -> 0 instances in Dec 2026
  assert.equal(dailyCal.events.filter((e) => e.uid === 'daily-expired@example.com').length, 0)

  // 2. Long-running WEEKLY (>2000 weeks before window: 1980 -> 2026 is ~2447 weeks) with INTERVAL=2 parity
  const weeklyOld = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:weekly-1980@example.com',
    'DTSTART;TZID=UTC:19800107T100000', // Monday, week Sunday = 1980-01-06
    'DTEND;TZID=UTC:19800107T103000',
    'SUMMARY:Biweekly Sync',
    'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:weekly-counted@example.com',
    'DTSTART;TZID=UTC:20200106T100000',
    'DTEND;TZID=UTC:20200106T103000',
    'SUMMARY:Counted Weekly',
    'RRULE:FREQ=WEEKLY;COUNT=3;BYDAY=MO',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const weeklyCal = parseIcs(weeklyOld, {
    defaultTz: 'UTC',
    expandFrom: '2026-12-01',
    expandTo: '2026-12-20',
  })
  // 1980-01-06 to 2026-11-29 is 17129 days = 2447 weeks (odd -> off week).
  // Next even week Sunday is 2026-12-06 -> Mon 2026-12-07 & Fri 2026-12-11.
  // Next even week Sunday is 2026-12-20 -> Mon 2026-12-21 (> expandTo).
  const biweeklyStarts = weeklyCal.events.filter((e) => e.uid === 'weekly-1980@example.com').map((e) => e.start)
  assert.deepEqual(biweeklyStarts, ['2026-12-07T10:00:00', '2026-12-11T10:00:00'])
  assert.equal(weeklyCal.events.filter((e) => e.uid === 'weekly-counted@example.com').length, 0)
})

test('KI-03: recurring short timed events preserve <30min durations while zero-duration still clamps to 30m', () => {
  const raw = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:standup-15m@example.com',
    'DTSTART;TZID=Asia/Shanghai:20261204T090000',
    'DTEND;TZID=Asia/Shanghai:20261204T091500',
    'SUMMARY:15m Standup',
    'RRULE:FREQ=DAILY;COUNT=2',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:checkin-5m@example.com',
    'DTSTART;TZID=Asia/Shanghai:20261204T140000',
    'DURATION:PT5M',
    'SUMMARY:5m Check-in',
    'RRULE:FREQ=DAILY;COUNT=2',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:pulse-1m@example.com',
    'DTSTART;TZID=Asia/Shanghai:20261204T160000',
    'DTEND;TZID=Asia/Shanghai:20261204T160100',
    'SUMMARY:1m Pulse',
    'RRULE:FREQ=DAILY;COUNT=2',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:zero-recur@example.com',
    'DTSTART;TZID=Asia/Shanghai:20261204T180000',
    'DTEND;TZID=Asia/Shanghai:20261204T180000',
    'SUMMARY:Zero Recur',
    'RRULE:FREQ=DAILY;COUNT=2',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const cal = parseIcs(raw, {
    defaultTz: 'Asia/Shanghai',
    expandFrom: '2026-12-01',
    expandTo: '2026-12-10',
  })

  const s15 = cal.events.filter((e) => e.uid === 'standup-15m@example.com')
  assert.deepEqual(
    s15.map((e) => [e.start, e.end]),
    [
      ['2026-12-04T09:00:00', '2026-12-04T09:15:00'],
      ['2026-12-05T09:00:00', '2026-12-05T09:15:00'],
    ],
  )
  const s5 = cal.events.filter((e) => e.uid === 'checkin-5m@example.com')
  assert.deepEqual(
    s5.map((e) => [e.start, e.end]),
    [
      ['2026-12-04T14:00:00', '2026-12-04T14:05:00'],
      ['2026-12-05T14:00:00', '2026-12-05T14:05:00'],
    ],
  )
  const s1 = cal.events.filter((e) => e.uid === 'pulse-1m@example.com')
  assert.deepEqual(
    s1.map((e) => [e.start, e.end]),
    [
      ['2026-12-04T16:00:00', '2026-12-04T16:01:00'],
      ['2026-12-05T16:00:00', '2026-12-05T16:01:00'],
    ],
  )
  const s0 = cal.events.filter((e) => e.uid === 'zero-recur@example.com')
  assert.deepEqual(
    s0.map((e) => [e.start, e.end]),
    [
      ['2026-12-04T18:00:00', '2026-12-04T18:30:00'],
      ['2026-12-05T18:00:00', '2026-12-05T18:30:00'],
    ],
  )
})

test('KI-04: YEARLY RRULE supports positive/negative BYDAY ordinals and multi/negative BYMONTHDAY', () => {
  const raw = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:thanksgiving@example.com',
    'DTSTART;VALUE=DATE:20261126',
    'DTEND;VALUE=DATE:20261127',
    'SUMMARY:Thanksgiving',
    'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:memorial-day@example.com',
    'DTSTART;VALUE=DATE:20260525',
    'DTEND;VALUE=DATE:20260526',
    'SUMMARY:Memorial Day',
    'RRULE:FREQ=YEARLY;BYMONTH=5;BYDAY=-1MO',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:semi-annual@example.com',
    'DTSTART;VALUE=DATE:20260201',
    'DTEND;VALUE=DATE:20260202',
    'SUMMARY:Month Markers',
    'RRULE:FREQ=YEARLY;BYMONTH=2,7;BYMONTHDAY=1,15,-1',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:friday-13th@example.com',
    'DTSTART;VALUE=DATE:20260101',
    'DTEND;VALUE=DATE:20260102',
    'SUMMARY:Friday the 13th',
    'RRULE:FREQ=MONTHLY;BYMONTHDAY=13;BYDAY=FR',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const cal = parseIcs(raw, {
    defaultTz: 'UTC',
    expandFrom: '2026-01-01',
    expandTo: '2028-12-31',
  })

  assert.deepEqual(
    cal.events.filter((e) => e.uid === 'thanksgiving@example.com').map((e) => e.start.slice(0, 10)),
    ['2026-11-26', '2027-11-25', '2028-11-23'],
  )
  assert.deepEqual(
    cal.events.filter((e) => e.uid === 'memorial-day@example.com').map((e) => e.start.slice(0, 10)),
    ['2026-05-25', '2027-05-31', '2028-05-29'],
  )
  // 2026/2027 Feb has 28 days; 2028 is leap year -> Feb 29
  assert.deepEqual(
    cal.events.filter((e) => e.uid === 'semi-annual@example.com').map((e) => e.start.slice(0, 10)),
    [
      '2026-02-01', '2026-02-15', '2026-02-28',
      '2026-07-01', '2026-07-15', '2026-07-31',
      '2027-02-01', '2027-02-15', '2027-02-28',
      '2027-07-01', '2027-07-15', '2027-07-31',
      '2028-02-01', '2028-02-15', '2028-02-29',
      '2028-07-01', '2028-07-15', '2028-07-31',
    ],
  )
  assert.deepEqual(
    cal.events.filter((e) => e.uid === 'friday-13th@example.com' && e.start.startsWith('2026-')).map((e) => e.start.slice(0, 10)),
    ['2026-02-13', '2026-03-13', '2026-11-13'],
  )
})
