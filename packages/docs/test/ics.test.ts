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
