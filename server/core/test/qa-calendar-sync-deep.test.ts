import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseEvents, applyEventPatch, appendEvent, removeEvent } from '@anywhereai/docs'
import { ProtocolError } from '@anywhereai/protocol'
import { makeEnv, stopShared, waitFor, type Env } from './helpers.ts'
import {
  validateCalendarUrl,
  safeCalendarFetch,
  isPrivateOrMetadataIp,
} from '../src/calendar-sync/http-guard.ts'
import { pullIcsFeed } from '../src/calendar-sync/providers/ics.ts'
import { pullCaldav, discoverCaldav, putCaldavEvent, deleteCaldavEvent } from '../src/calendar-sync/providers/caldav.ts'

const TMP_ROOT = '/tmp/aa-qa-sources/calendar'
let runTmpDir: string
let env: Env
let writeToken: string
let readToken: string
let deviceToken: string

// Fixed "now" for deterministic RRULE & time-range window testing: 2026-11-20T04:00:00Z (12:00 Asia/Shanghai)
const FIXED_NOW = Date.UTC(2026, 10, 20, 4, 0, 0)
let currentNow = FIXED_NOW

async function listenInRange(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
  preferredPort: number,
): Promise<{ server: ReturnType<typeof createServer>; base: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      void Promise.resolve(handler(req, res, bodyStr)).catch((err) => {
        if (!res.headersSent) {
          res.statusCode = 500
          res.end(String(err))
        }
      })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        server.listen(0, '127.0.0.1', () => resolve())
      } else {
        reject(err)
      }
    })
    server.listen(preferredPort, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as { port: number }).port
  const base = `http://127.0.0.1:${String(port)}`
  return {
    server,
    base,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

before(async () => {
  mkdirSync(TMP_ROOT, { recursive: true })
  runTmpDir = realpathSync(mkdtempSync(join(TMP_ROOT, 'run-')))
  env = await makeEnv(
    {
      AA_DATA_DIR: runTmpDir,
      AA_DOC_WRITES_PER_MIN: '1000',
      AA_CALENDAR_ALLOW_LOOPBACK: 'true',
    },
    {
      chiefNow: () => currentNow,
      docNow: () => currentNow,
    },
  )
  writeToken = (await env.pairDevice('qa-cal-write', 'client', 'write')).token
  readToken = (await env.pairDevice('qa-cal-read', 'client', 'read')).token
  deviceToken = (await env.pairDevice('qa-cal-device', 'device', 'full')).token
})

after(async () => {
  await env.close()
  await stopShared()
  rmSync(runTmpDir, { recursive: true, force: true })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// 1. SSRF & HTTP Security Guard (http-guard.ts)
// ═══════════════════════════════════════════════════════════════════════════════════════════════

test('QA-HTTP-1: SSRF guard blocks loopback, private, metadata, IPv6 NAT64/Teredo/6to4, octal/hex/decimal IPs, credentials, non-http schemes, redirects, size limits, and mid-stream timeouts', async (t) => {
  // 1a. Schemes & credentials
  for (const bad of [
    'file:///etc/passwd',
    'gopher://127.0.0.1:70/_GET',
    'ftp://example.com/cal.ics',
    'javascript:alert(1)',
    'https://user:pass@calendar.example.com/a.ics',
    'https://user@calendar.example.com/a.ics',
    'https://:secret@calendar.example.com/a.ics',
    'webcal://user:pass@calendar.example.com/a.ics',
  ]) {
    assert.throws(() => validateCalendarUrl(bad), /https:\/\/|credentials|invalid/, `must reject ${bad}`)
  }

  // 1b. Private, loopback, link-local, metadata, octal/hex/decimal, IPv6 mapped/NAT64/6to4/Teredo
  for (const blockedUrl of [
    'https://127.0.0.1/cal.ics',
    'https://127.0.0.2/cal.ics',
    'https://127.1/cal.ics',
    'https://0177.0.0.1/cal.ics',
    'https://0x7f000001/cal.ics',
    'https://2130706433/cal.ics',
    'https://0.0.0.0/cal.ics',
    'https://10.0.0.1/cal.ics',
    'https://100.64.0.1/cal.ics',
    'https://169.254.169.254/latest/meta-data/',
    'https://172.16.0.1/cal.ics',
    'https://192.168.1.1/cal.ics',
    'https://224.0.0.1/cal.ics',
    'https://[::1]/cal.ics',
    'https://[::]/cal.ics',
    'https://[fc00::1]/cal.ics',
    'https://[fd12:3456::1]/cal.ics',
    'https://[fe80::1]/cal.ics',
    'https://[::ffff:127.0.0.1]/cal.ics',
    'https://[::ffff:7f00:1]/cal.ics',
    'https://[::ffff:169.254.169.254]/cal.ics',
    'https://[64:ff9b::169.254.169.254]/cal.ics',
    'https://[64:ff9b:1::127.0.0.1]/cal.ics',
    'https://[2002:7f00:0001::1]/cal.ics',
    'https://[2002:a9fe:a9fe::1]/cal.ics',
    'https://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/cal.ics',
    'https://localhost/cal.ics',
    'https://sub.localhost/cal.ics',
    'webcal://127.0.0.1/cal.ics',
  ]) {
    assert.throws(
      () => validateCalendarUrl(blockedUrl, { allowLoopback: false }),
      /blocked/,
      `must block ${blockedUrl} when allowLoopback=false`,
    )
  }

  // RFC 8215 local-use NAT64 & Teredo direct unit assertions
  assert.equal(isPrivateOrMetadataIp('64:ff9b:1::127.0.0.1'), true, 'RFC 8215 local-use NAT64 must be blocked')
  assert.equal(isPrivateOrMetadataIp('2001:0000:4136:e378:8000:63bf:3fff:fdd2'), true, 'Teredo tunnel IPv6 must be blocked')
  assert.equal(isPrivateOrMetadataIp('198.18.0.1'), true, 'RFC 2544 benchmarking IPv4 must be blocked')
  assert.equal(isPrivateOrMetadataIp('1.1.1.1'), false)
  assert.equal(isPrivateOrMetadataIp('2606:4700:4700::1111'), false)

  // 1c. Local HTTP server for redirects, maxBytes (Content-Length & streamed), and header/mid-body timeouts
  let secretHitCount = 0
  const srv = await listenInRange((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (path === '/redirect-private') {
      res.statusCode = 302
      res.setHeader('location', '/secret')
      res.end()
      return
    }
    if (path === '/secret') {
      secretHitCount++
      res.statusCode = 200
      res.end('SECRET')
      return
    }
    if (path === '/oversize-header') {
      const payload = 'A'.repeat(2048)
      res.statusCode = 200
      res.setHeader('content-length', String(payload.length))
      res.end(payload)
      return
    }
    if (path === '/oversize-chunked') {
      res.statusCode = 200
      res.setHeader('transfer-encoding', 'chunked')
      res.write('B'.repeat(600))
      res.write('C'.repeat(600))
      res.end()
      return
    }
    if (path === '/hang-headers') {
      // Never respond until connection closes
      return
    }
    if (path === '/hang-mid-body') {
      res.statusCode = 200
      res.setHeader('content-type', 'text/calendar')
      res.write('BEGIN:VCALENDAR\r\n')
      // Stall without ending
      return
    }
    res.statusCode = 404
    res.end()
  }, 19460)
  t.after(async () => {
    await srv.close()
  })

  // Redirect blocked via real fetch
  await assert.rejects(
    () => safeCalendarFetch(`${srv.base}/redirect-private`, { allowLoopback: true }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_CONNECTOR_UNAVAILABLE',
  )
  assert.equal(secretHitCount, 0, 'redirect target must never be requested')

  // Defense-in-depth: custom fetchFn returning 302 without honoring redirect:'error' must also be rejected!
  await assert.rejects(
    () =>
      safeCalendarFetch(`${srv.base}/redirect-private`, {
        allowLoopback: true,
        fetchFn: async () => new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
      }),
    (err: unknown) => err instanceof ProtocolError && (err.code === 'E_VALIDATION' || err.code === 'E_CONNECTOR_UNAVAILABLE'),
  )

  // Oversize via Content-Length
  await assert.rejects(
    () => safeCalendarFetch(`${srv.base}/oversize-header`, { allowLoopback: true, maxBytes: 1024 }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_PAYLOAD_TOO_LARGE',
  )

  // Oversize via chunked stream without Content-Length
  await assert.rejects(
    () => safeCalendarFetch(`${srv.base}/oversize-chunked`, { allowLoopback: true, maxBytes: 1024 }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_PAYLOAD_TOO_LARGE',
  )

  // Header timeout
  await assert.rejects(
    () => safeCalendarFetch(`${srv.base}/hang-headers`, { allowLoopback: true, timeoutMs: 120 }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_CONNECTOR_UNAVAILABLE',
  )

  // Mid-stream body stall timeout MUST throw ProtocolError('E_CONNECTOR_UNAVAILABLE'), not raw DOMException
  await assert.rejects(
    () => safeCalendarFetch(`${srv.base}/hang-mid-body`, { allowLoopback: true, timeoutMs: 150 }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_CONNECTOR_UNAVAILABLE',
  )
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// 2. ICS Subscriptions Deep QA (providers/ics.ts + service.ts)
// ═══════════════════════════════════════════════════════════════════════════════════════════════

test('QA-ICS-1: ETag & Last-Modified 304, RRULE expansion (DAILY/WEEKLY/MONTHLY/YEARLY/EXDATE/RECURRENCE-ID), TZID/UTC/floating, folded/escaped text, EXDATE removal, cross-month move, malformed/empty/unbounded feeds, and HTTP errors', async (t) => {
  currentNow = FIXED_NOW // 2026-11-20T04:00:00Z
  let mode: 'ok' | '404' | '410' | '500' | '401' | 'empty' = 'ok'
  let etag: string | null = '"ics-deep-1"'
  let lastModified: string | null = 'Thu, 19 Nov 2026 10:00:00 GMT'
  let feedBody = ''
  const seenHeaders: Array<{ inm?: string; ims?: string }> = []

  const srv = await listenInRange((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (path === '/slow.ics') {
      // Intentional hang for timeout test
      return
    }
    if (path !== '/deep.ics') {
      res.statusCode = 404
      res.end()
      return
    }
    const inm = req.headers['if-none-match'] as string | undefined
    const ims = req.headers['if-modified-since'] as string | undefined
    seenHeaders.push({ ...(inm ? { inm } : {}), ...(ims ? { ims } : {}) })

    if (mode === '404') { res.statusCode = 404; res.end('not found'); return }
    if (mode === '410') { res.statusCode = 410; res.end('gone'); return }
    if (mode === '500') { res.statusCode = 500; res.end('internal error'); return }
    if (mode === '401') { res.statusCode = 401; res.end('unauthorized'); return }

    if ((etag && inm === etag) || (!etag && lastModified && ims === lastModified)) {
      res.statusCode = 304
      res.end()
      return
    }

    res.statusCode = 200
    res.setHeader('content-type', 'text/calendar; charset=utf-8')
    if (etag) res.setHeader('etag', etag)
    if (lastModified) res.setHeader('last-modified', lastModified)
    res.end(mode === 'empty' ? 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n' : feedBody)
  }, 19461)
  t.after(async () => {
    await srv.close()
  })

  // Rich ICS feed exercising RRULE types, EXDATE, RECURRENCE-ID override + cancel, all-day, TZID, UTC Z, floating,
  // CRLF folding, escaped chars including \n, malformed VEVENTs, duplicate UID, and unbounded RRULE
  feedBody = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//QA//DeepTest//EN',
    'BEGIN:VTIMEZONE',
    'TZID:Custom/Plus0530',
    'BEGIN:STANDARD',
    'TZOFFSETTO:+0530',
    'END:STANDARD',
    'END:VTIMEZONE',
    // 1. DAILY with INTERVAL=2, COUNT=3
    'BEGIN:VEVENT',
    'UID:rrule-daily@qa',
    'DTSTART;TZID=Asia/Shanghai:20261110T080000',
    'DTEND;TZID=Asia/Shanghai:20261110T083000',
    'RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3',
    'SUMMARY:Daily Check',
    'END:VEVENT',
    // 2. WEEKLY with BYDAY=MO,WE, INTERVAL=1, UNTIL, EXDATE, RECURRENCE-ID override & RECURRENCE-ID cancel
    'BEGIN:VEVENT',
    'UID:rrule-weekly@qa',
    'DTSTART;TZID=Asia/Shanghai:20261102T093000',
    'DTEND;TZID=Asia/Shanghai:20261102T100000',
    'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261111T235900',
    'EXDATE;TZID=Asia/Shanghai:20261104T093000',
    'SUMMARY:Weekly Standup',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:rrule-weekly@qa',
    'RECURRENCE-ID;TZID=Asia/Shanghai:20261109T093000',
    'DTSTART;TZID=Asia/Shanghai:20261109T110000',
    'DTEND;TZID=Asia/Shanghai:20261109T113000',
    'SUMMARY:Weekly Standup Moved',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:rrule-weekly@qa',
    'RECURRENCE-ID;TZID=Asia/Shanghai:20261111T093000',
    'DTSTART;TZID=Asia/Shanghai:20261111T093000',
    'DTEND;TZID=Asia/Shanghai:20261111T100000',
    'SUMMARY:Weekly Standup',
    'STATUS:CANCELLED',
    'END:VEVENT',
    // 3. MONTHLY with BYMONTHDAY=25 (hits Nov 25, Dec 25, Jan 25)
    'BEGIN:VEVENT',
    'UID:rrule-monthly@qa',
    'DTSTART;TZID=Asia/Shanghai:20261125T150000',
    'DTEND;TZID=Asia/Shanghai:20261125T160000',
    'RRULE:FREQ=MONTHLY;BYMONTHDAY=25;COUNT=2',
    'SUMMARY:Monthly Ops',
    'END:VEVENT',
    // 4. YEARLY
    'BEGIN:VEVENT',
    'UID:rrule-yearly@qa',
    'DTSTART;VALUE=DATE:20251128',
    'DTEND;VALUE=DATE:20251129',
    'RRULE:FREQ=YEARLY;COUNT=3',
    'SUMMARY:Annual Summit',
    'END:VEVENT',
    // 5. All-day multi-day VALUE=DATE
    'BEGIN:VEVENT',
    'UID:allday-multi@qa',
    'DTSTART;VALUE=DATE:20261118',
    'DTEND;VALUE=DATE:20261121',
    'SUMMARY:Offsite\\, Q4\\; Planning',
    'END:VEVENT',
    // 6. TZID America/New_York, UTC Z, floating, VTIMEZONE custom offset, CRLF folding + escaped \n in SUMMARY & LOCATION
    'BEGIN:VEVENT',
    'UID:tz-ny@qa',
    'DTSTART;TZID=America/New_York:20261120T090000',
    'DTEND;TZID=America/New_York:20261120T100000',
    'SUMMARY:NY Sync\\nLine Two',
    'LOCATION:Floor 3\\nRoom (B)',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:utc-folded@qa',
    'DTSTART:20261120T010000Z',
    'DTEND:20261120T020000Z',
    'SUMMARY:Folded',
    '  Title with',
    '\tTab Fold',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:floating-ev@qa',
    'DTSTART:20261121T140000',
    'DTEND:20261121T150000',
    'SUMMARY:Floating Time Event',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:vtz-custom@qa',
    'DTSTART;TZID=Custom/Plus0530:20261121T100000',
    'DTEND;TZID=Custom/Plus0530:20261121T110000',
    'SUMMARY:Custom VTIMEZONE Event',
    'END:VEVENT',
    // 7. Duplicate UID in same feed (must NOT duplicate in Markdown!)
    'BEGIN:VEVENT',
    'UID:dup-uid@qa',
    'DTSTART;TZID=Asia/Shanghai:20261122T100000',
    'DTEND;TZID=Asia/Shanghai:20261122T110000',
    'SUMMARY:Dup First',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:dup-uid@qa',
    'DTSTART;TZID=Asia/Shanghai:20261122T100000',
    'DTEND;TZID=Asia/Shanghai:20261122T110000',
    'SUMMARY:Dup Second',
    'END:VEVENT',
    // 8. Unbounded DAILY RRULE (must be capped safely within [now-30d, now+90d])
    'BEGIN:VEVENT',
    'UID:unbounded-daily@qa',
    'DTSTART;TZID=Asia/Shanghai:20261119T070000',
    'DTEND;TZID=Asia/Shanghai:20261119T071500',
    'RRULE:FREQ=DAILY',
    'SUMMARY:Morning Habit',
    'END:VEVENT',
    // 9. Malformed VEVENTs (missing UID, missing DTSTART, invalid date)
    'BEGIN:VEVENT',
    'DTSTART:20261120T100000Z',
    'SUMMARY:Missing UID',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:no-dtstart@qa',
    'SUMMARY:No Start',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:bad-date@qa',
    'DTSTART:20269999T999999Z',
    'SUMMARY:Invalid Date',
    'END:VEVENT',
    // 10. Event that will be moved across months later (Nov -> Dec)
    'BEGIN:VEVENT',
    'UID:cross-month@qa',
    'DTSTART;TZID=Asia/Shanghai:20261129T160000',
    'DTEND;TZID=Asia/Shanghai:20261129T170000',
    'SUMMARY:Cross Month Event',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const created = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: writeToken,
    body: { provider: 'ics', name: 'QA Deep ICS', url: `${srv.base}/deep.ics`, timezone: 'Asia/Shanghai' },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const accId = created.body.account.id as string

  const s1 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(s1.status, 200, JSON.stringify(s1.body))
  assert.ok(s1.body.created > 10)

  const docNov1 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  assert.equal(docNov1.status, 200)
  const evsNov = parseEvents('calendar/2026-11', docNov1.body.doc.body)
  const docDec1 = await env.http('GET', '/api/v1/docs/calendar/2026-12', { token: writeToken })
  const evsDec = parseEvents('calendar/2026-12', docDec1.body.doc.body)

  // Verify RRULE DAILY (Nov 10, 12, 14)
  assert.deepEqual(
    evsNov.filter((e) => e.title === 'Daily Check').map((e) => e.start).sort(),
    ['2026-11-10T08:00:00', '2026-11-12T08:00:00', '2026-11-14T08:00:00'],
  )
  // Verify WEEKLY with EXDATE (Nov 4 excluded), RECURRENCE-ID override (Nov 9 -> 11:00), RECURRENCE-ID cancel (Nov 11 skipped)
  assert.deepEqual(
    evsNov.filter((e) => e.title.startsWith('Weekly Standup')).map((e) => `${e.start}|${e.title}`).sort(),
    ['2026-11-02T09:30:00|Weekly Standup', '2026-11-09T11:00:00|Weekly Standup Moved'],
  )
  // Verify MONTHLY (Nov 25 & Dec 25)
  assert.equal(evsNov.filter((e) => e.title === 'Monthly Ops').length, 1)
  assert.equal(evsDec.filter((e) => e.title === 'Monthly Ops').length, 1)
  // Verify YEARLY (Nov 28, 2026 all-day)
  const annual = evsNov.find((e) => e.title === 'Annual Summit')
  assert.ok(annual && annual.allDay === true && annual.start === '2026-11-28T00:00:00')
  // Verify all-day multi-day exclusive DTEND 20261121 -> inclusive 2026-11-20 + escaped commas/semicolons
  const offsite = evsNov.find((e) => e.title === 'Offsite, Q4; Planning')
  assert.ok(offsite && offsite.allDay === true && offsite.start === '2026-11-18T00:00:00' && offsite.end === '2026-11-20T23:59:00')
  // Verify TZID America/New_York (EST UTC-5: 09:00 -> 22:00 Asia/Shanghai) + multiline SUMMARY/LOCATION normalized cleanly
  const ny = evsNov.find((e) => e.title === 'NY Sync Line Two')
  assert.ok(ny, 'NY event must be parsed and serialized')
  assert.equal(ny.start, '2026-11-20T22:00:00')
  assert.equal(ny.location, 'Floor 3 Room (B)')
  // Verify UTC Z + CRLF space & tab folding
  const folded = evsNov.find((e) => e.title === 'Folded Title withTab Fold')
  assert.ok(folded && folded.start === '2026-11-20T09:00:00')
  // Verify floating time
  const floating = evsNov.find((e) => e.title === 'Floating Time Event')
  assert.ok(floating && floating.start === '2026-11-21T14:00:00')
  // Verify VTIMEZONE custom +0530 -> +0800 (+2.5h -> 12:30)
  const vtz = evsNov.find((e) => e.title === 'Custom VTIMEZONE Event')
  assert.ok(vtz && vtz.start === '2026-11-21T12:30:00')
  // REGRESSION: Duplicate UID in same feed must produce exactly ONE event, not two!
  const dupMatches = evsNov.filter((e) => e.title.startsWith('Dup '))
  assert.equal(dupMatches.length, 1, `duplicate UID in single pull must not duplicate events, got ${dupMatches.length}`)
  // Unbounded DAILY RRULE capped safely within [2026-11-19 .. 2027-02-18] (~92 instances, well below 200)
  const linksCount = (
    await env.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM calendar_event_links WHERE account_id = $1 AND external_uid LIKE 'unbounded-daily@qa#%'`, [accId])
  ).rows[0]!.n
  assert.ok(linksCount >= 80 && linksCount <= 100, `unbounded RRULE should be safely capped within horizon, got ${linksCount}`)

  // 2a. 304 Not Modified via ETag -> NO doc revision bump, lastSyncAt updates cleanly
  const revBefore304 = docNov1.body.doc.revision as number
  const syncAt1 = s1.body.syncedAt as number
  currentNow = FIXED_NOW + 60_000
  const s304 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(s304.status, 200)
  assert.equal(s304.body.pulled, 0)
  assert.equal(s304.body.updated, 0)
  assert.equal(s304.body.syncedAt, FIXED_NOW + 60_000)
  assert.ok(s304.body.syncedAt > syncAt1)
  assert.equal(seenHeaders.at(-1)?.inm, '"ics-deep-1"')
  assert.equal(seenHeaders.at(-1)?.ims, lastModified)
  const docAfter304 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  assert.equal(docAfter304.body.doc.revision, revBefore304, '304 must not trigger spurious doc writes')

  // 2b. 304 Not Modified via Last-Modified alone (no ETag)
  etag = null
  lastModified = 'Fri, 20 Nov 2026 05:00:00 GMT'
  // First sync with new feed (no etag, only last-modified) + REGRESSION checks:
  // - Update NY Sync\nLine Two -> NY Sync\nLine Three (MUST NOT trigger false conflict due to \n!)
  // - Add EXDATE 20261112T080000 to rrule-daily@qa (MUST cancel Nov 12 occurrence even though UID still exists!)
  // - Move cross-month@qa from 2026-11-29 to 2026-12-03 (MUST move cleanly from Nov to Dec without conflict!)
  feedBody = feedBody
    .replace('SUMMARY:NY Sync\\nLine Two', 'SUMMARY:NY Sync\\nLine Three')
    .replace('RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3', 'RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3\r\nEXDATE;TZID=Asia/Shanghai:20261112T080000')
    .replace('DTSTART;TZID=Asia/Shanghai:20261129T160000\r\nDTEND;TZID=Asia/Shanghai:20261129T170000', 'DTSTART;TZID=Asia/Shanghai:20261203T160000\r\nDTEND;TZID=Asia/Shanghai:20261203T170000')

  const sUpdate = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(sUpdate.status, 200, JSON.stringify(sUpdate.body))
  assert.equal(sUpdate.body.conflicts, 0, 'escaped newline update and cross-month move must produce 0 false conflicts')

  const docNov2 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evsNov2 = parseEvents('calendar/2026-11', docNov2.body.doc.body)
  const docDec2 = await env.http('GET', '/api/v1/docs/calendar/2026-12', { token: writeToken })
  const evsDec2 = parseEvents('calendar/2026-12', docDec2.body.doc.body)

  // Escaped newline event updated cleanly without conflict
  assert.ok(evsNov2.some((e) => e.title === 'NY Sync Line Three' && !e.conflictWith), 'multiline SUMMARY must update cleanly without false conflict')
  // EXDATE added to existing RRULE series cancelled Nov 12 occurrence
  const dailyNov12 = evsNov2.find((e) => e.title === 'Daily Check' && e.start === '2026-11-12T08:00:00')
  assert.equal(dailyNov12?.status, 'cancelled', 'newly added EXDATE must cancel excluded RRULE occurrence')
  assert.equal(evsNov2.find((e) => e.title === 'Daily Check' && e.start === '2026-11-10T08:00:00')?.status, 'confirmed')
  assert.equal(evsNov2.find((e) => e.title === 'Daily Check' && e.start === '2026-11-14T08:00:00')?.status, 'confirmed')
  // Cross-month move removed from Nov and added to Dec
  assert.equal(evsNov2.some((e) => e.title === 'Cross Month Event'), false, 'moved event must be removed from old month doc')
  assert.ok(evsDec2.some((e) => e.title === 'Cross Month Event' && e.start === '2026-12-03T16:00:00'), 'moved event must appear in new month doc')

  // Verify Last-Modified-only 304 works on next sync
  const revBeforeLm304 = docNov2.body.doc.revision as number
  const sLm304 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(sLm304.status, 200)
  assert.equal(sLm304.body.pulled, 0)
  assert.equal(seenHeaders.at(-1)?.ims, lastModified)
  const docAfterLm304 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  assert.equal(docAfterLm304.body.doc.revision, revBeforeLm304)

  // 2c. HTTP 404 / 410 / 500 / 401 / timeout error handling preserves docs and sets account error status
  for (const [errMode, expectedStatus] of [
    ['404', 'error'],
    ['410', 'error'],
    ['500', 'error'],
    ['401', 'auth_required'],
  ] as const) {
    mode = errMode
    const sr = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
    assert.ok(sr.status >= 400, `expected error HTTP status for ICS ${errMode}, got ${sr.status}`)
    const list = await env.http('GET', '/api/v1/calendar-sync/sources', { token: writeToken })
    const acc = list.body.accounts.find((a: { id: string }) => a.id === accId)
    assert.equal(acc.status, expectedStatus)
    assert.ok(acc.lastError)
  }

  // Timeout on pullIcsFeed directly (fast timeoutMs)
  await assert.rejects(
    () => pullIcsFeed({ url: `${srv.base}/slow.ics`, timezone: 'Asia/Shanghai', allowLoopback: true, timeoutMs: 120 }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_CONNECTOR_UNAVAILABLE',
  )

  // 2d. Empty VCALENDAR on fresh account succeeds with 0 events
  mode = 'empty'
  etag = '"empty-1"'
  const emptyAcc = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: writeToken,
    body: { provider: 'ics', name: 'Empty ICS', url: `${srv.base}/deep.ics` },
  })
  assert.equal(emptyAcc.status, 201)
  const sEmpty = await env.http('POST', `/api/v1/calendar-sync/sources/${emptyAcc.body.account.id}/sync`, { token: writeToken })
  assert.equal(sEmpty.status, 200)
  assert.equal(sEmpty.body.pulled, 0)
  assert.equal(sEmpty.body.created, 0)

  // Cleanup accounts created by this test so subsequent tests have isolated state
  await env.http('DELETE', `/api/v1/calendar-sync/sources/${accId}`, { token: writeToken })
  await env.http('DELETE', `/api/v1/calendar-sync/sources/${emptyAcc.body.account.id}`, { token: writeToken })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// 3. CalDAV XML/Protocol Parsing, Historical Preservation, and Sync-Token Incremental / Fallback
// ═══════════════════════════════════════════════════════════════════════════════════════════════

test('QA-CALDAV-1: Multi-propstat 404+200, CDATA vs XML entities, non-BMP entities, self-closing tags, no-trailing-slash relative hrefs, weak ETags, time-range historical preservation, and RFC 6578 sync-collection + 403/410 fallback', async (t) => {
  currentNow = FIXED_NOW // 2026-11-20
  let syncToken = 'https://dav.local/sync/tok-1'
  let ctag: string | null = null // Exercise sync-token primary path
  let syncCollectionMode: 'normal' | 'expire-403' | 'expire-410' = 'normal'
  let syncCollectionCalls = 0
  let calendarQueryCalls = 0

  interface DavRec {
    href: string
    etag: string
    ics: string
    inWindow: boolean
    useCdata?: boolean
    omitInlineData?: boolean
    leading404Propstat?: boolean
  }
  const items = new Map<string, DavRec>()
  let deltaChangedHrefs: string[] = []
  let deltaDeletedHrefs: string[] = []

  const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

  const srv = await listenInRange((req, res, body) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname

    if (req.method === 'PROPFIND' && (path === '/dav/cal' || path === '/dav/cal/')) {
      res.statusCode = 207
      res.setHeader('content-type', 'application/xml; charset=utf-8')
      // Deliberately put a 404 propstat with self-closing attribute tags BEFORE the 200 propstat!
      res.end(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/">
  <d:response>
    <d:href>/dav/cal/</d:href>
    <d:propstat>
      <d:prop>${ctag ? '' : '<cs:getctag xmlns:cs="http://calendarserver.org/ns/"/>'}</d:prop>
      <d:status>HTTP/1.1 404 Not Found</d:status>
    </d:propstat>
    <d:propstat>
      <d:prop>
        <d:displayname>Team &amp; Ops &#x1F680;</d:displayname>
        ${ctag ? `<cs:getctag>${ctag}</cs:getctag>` : ''}
        <d:sync-token>${syncToken}</d:sync-token>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`)
      return
    }

    if (req.method === 'REPORT' && (path === '/dav/cal' || path === '/dav/cal/')) {
      if (body.includes('sync-collection')) {
        syncCollectionCalls++
        if (syncCollectionMode === 'expire-403') {
          res.statusCode = 403
          res.setHeader('content-type', 'application/xml; charset=utf-8')
          res.end(`<?xml version="1.0"?><D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>`)
          return
        }
        if (syncCollectionMode === 'expire-410') {
          res.statusCode = 410
          res.end('sync token expired')
          return
        }
        res.statusCode = 207
        res.setHeader('content-type', 'application/xml; charset=utf-8')
        const changedXml = deltaChangedHrefs
          .map((h) => items.get(h))
          .filter((x): x is DavRec => Boolean(x))
          .map((it) => `<d:response><d:href>${it.href}</d:href><d:propstat><d:prop><d:getetag>${escapeXml(it.etag)}</d:getetag><c:calendar-data xmlns:c="urn:ietf:params:xml:ns:caldav">${escapeXml(it.ics)}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`)
          .join('')
        const deletedXml = deltaDeletedHrefs
          .map((h) => `<d:response><d:href>${h}</d:href><d:status>HTTP/1.1 404</d:status></d:response>`)
          .join('')
        res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${changedXml}${deletedXml}<d:sync-token>${syncToken}</d:sync-token></d:multistatus>`)
        return
      }

      // REPORT calendar-query (only returns inWindow items, simulating compliant server time-range filtering!)
      calendarQueryCalls++
      res.statusCode = 207
      res.setHeader('content-type', 'application/xml; charset=utf-8')
      const blocks = [...items.values()]
        .filter((it) => it.inWindow)
        .map((it) => {
          const dataXml = it.omitInlineData
            ? ''
            : it.useCdata
              ? `<cal:calendar-data xmlns:cal="urn:ietf:params:xml:ns:caldav"><![CDATA[${it.ics}]]></cal:calendar-data>`
              : `<C:calendar-data xmlns:C="urn:ietf:params:xml:ns:caldav">${escapeXml(it.ics)}</C:calendar-data>`
          const missingPropstat = it.leading404Propstat
            ? `<d:propstat><d:prop><c:calendar-data xmlns:c="urn:ietf:params:xml:ns:caldav"/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>`
            : ''
          return `<d:response><d:href>${it.href}</d:href>${missingPropstat}<d:propstat><d:prop><d:getetag>${escapeXml(it.etag)}</d:getetag>${dataXml}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
        })
        .join('')
      res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${blocks}<d:sync-token>${syncToken}</d:sync-token></d:multistatus>`)
      return
    }

    if (req.method === 'GET') {
      const match = [...items.values()].find((it) => {
        const resolved = it.href.startsWith('/') ? it.href : `/dav/cal/${it.href}`
        return resolved === path
      })
      if (!match) { res.statusCode = 404; res.end(); return }
      res.statusCode = 200
      res.setHeader('etag', match.etag)
      res.setHeader('content-type', 'text/calendar')
      res.end(match.ics)
      return
    }

    res.statusCode = 404
    res.end()
  }, 19462)
  t.after(async () => {
    await srv.close()
  })

  // Seed 4 items:
  // 1) Relative href without leading slash + CDATA containing literal "&amp; &lt;" (MUST NOT double-decode!)
  items.set('rel-cdata.ics', {
    href: 'rel-cdata.ics',
    etag: 'W/"weak-1"',
    inWindow: true,
    useCdata: true,
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:dav-cdata',
      'DTSTART;TZID=Asia/Shanghai:20261121T090000',
      'DTEND;TZID=Asia/Shanghai:20261121T100000',
      'SUMMARY:CDATA Literal &amp; &lt;Tag&gt;',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  // 2) Multi-propstat (404 before 200) + XML entities &amp; &lt; + non-BMP emoji &#x1F680;
  items.set('/dav/cal/multi-propstat.ics', {
    href: '/dav/cal/multi-propstat.ics',
    etag: '"strong-1"',
    inWindow: true,
    leading404Propstat: true,
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:dav-propstat',
      'DTSTART;TZID=Asia/Shanghai:20261121T110000',
      'DTEND;TZID=Asia/Shanghai:20261121T120000',
      'SUMMARY:R&D <Launch>',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  // 3) Non-.ics resource href with omitted inline calendar-data (requires GET fallback!)
  items.set('/dav/cal/event-no-ext-42', {
    href: '/dav/cal/event-no-ext-42',
    etag: '"noext-1"',
    inWindow: true,
    omitInlineData: true,
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:dav-noext',
      'DTSTART;TZID=Asia/Shanghai:20261121T130000',
      'DTEND;TZID=Asia/Shanghai:20261121T140000',
      'SUMMARY:No Extension Resource',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  // 4) Historical event (2026-09-15, older than 30 days) — visible on Sync 1 when currentNow=2026-09-15, hidden from calendar-query later!
  items.set('/dav/cal/old-sept.ics', {
    href: '/dav/cal/old-sept.ics',
    etag: '"old-1"',
    inWindow: true,
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:dav-old-sept',
      'DTSTART;TZID=Asia/Shanghai:20260915T100000',
      'DTEND;TZID=Asia/Shanghai:20260915T110000',
      'SUMMARY:September Kickoff',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })

  // Verify discoverCaldav decodes XML entities + non-BMP emoji &#x1F680; cleanly even when 404 propstat precedes 200 propstat
  const disc = await discoverCaldav({ url: `${srv.base}/dav/cal`, allowLoopback: true })
  assert.equal(disc.displayName, 'Team & Ops 🚀')
  assert.equal(disc.syncToken, 'https://dav.local/sync/tok-1')
  assert.equal(disc.ctag, null)

  // Note: URL deliberately has NO trailing slash (`/dav/cal`)!
  const create = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: writeToken,
    body: { provider: 'caldav', name: 'QA Deep CalDAV', url: `${srv.base}/dav/cal`, direction: 'bidirectional' },
  })
  assert.equal(create.status, 201)
  const accId = create.body.account.id as string

  // Sync 1 (full calendar-query, obtains syncToken tok-1)
  const s1 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(s1.status, 200, JSON.stringify(s1.body))
  assert.equal(s1.body.created, 4)
  assert.equal(calendarQueryCalls, 1)
  assert.equal(syncCollectionCalls, 0)

  const docNov = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evsNov = parseEvents('calendar/2026-11', docNov.body.doc.body)
  assert.ok(evsNov.some((e) => e.title === 'CDATA Literal &amp; &lt;Tag&gt;'), 'CDATA literal entities must NOT be XML-decoded')
  assert.ok(evsNov.some((e) => e.title === 'R&D <Launch>'), 'multi-propstat 404+200 must keep valid event and decode XML entities')
  assert.ok(evsNov.some((e) => e.title === 'No Extension Resource'), 'non-.ics resource with ETag must be fetched via GET fallback')

  // Verify relative href resolved WITH collection path (`/dav/cal/rel-cdata.ics`, not `/dav/rel-cdata.ics`) and weak ETag preserved
  const cdataLink = (
    await env.db.query<{ remote_href: string; remote_etag: string }>(
      `SELECT remote_href, remote_etag FROM calendar_event_links WHERE account_id = $1 AND external_uid = 'dav-cdata'`,
      [accId],
    )
  ).rows[0]!
  assert.equal(cdataLink.remote_href, `${srv.base}/dav/cal/rel-cdata.ics`)
  assert.equal(cdataLink.remote_etag, 'W/"weak-1"')

  // Sync 2: unchanged syncToken -> skipped (0 REPORT calls)
  const sUnchanged = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(sUnchanged.status, 200)
  assert.equal(sUnchanged.body.pulled, 0)
  assert.equal(syncCollectionCalls, 0)
  assert.equal(calendarQueryCalls, 1)

  // Sync 3: RFC 6578 sync-collection incremental pull!
  // Server changes ONLY multi-propstat.ics, deletes event-no-ext-42, and omits rel-cdata.ics & old-sept.ics (untouched!)
  syncToken = 'https://dav.local/sync/tok-2'
  items.set('/dav/cal/multi-propstat.ics', {
    href: '/dav/cal/multi-propstat.ics',
    etag: '"strong-2"',
    inWindow: true,
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:dav-propstat',
      'DTSTART;TZID=Asia/Shanghai:20261121T110000',
      'DTEND;TZID=Asia/Shanghai:20261121T120000',
      'SUMMARY:R&D <Launch v2>',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  items.delete('/dav/cal/event-no-ext-42')
  deltaChangedHrefs = ['/dav/cal/multi-propstat.ics']
  deltaDeletedHrefs = ['/dav/cal/event-no-ext-42']

  const sDelta = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(sDelta.status, 200, JSON.stringify(sDelta.body))
  assert.equal(syncCollectionCalls, 1, 'must use RFC 6578 sync-collection when syncToken exists')
  assert.equal(calendarQueryCalls, 1, 'incremental sync-collection must not run full calendar-query')

  const docNovDelta = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evsNovDelta = parseEvents('calendar/2026-11', docNovDelta.body.doc.body)
  assert.equal(evsNovDelta.find((e) => e.title === 'R&D <Launch v2>')?.status, 'confirmed')
  assert.equal(evsNovDelta.find((e) => e.title === 'No Extension Resource')?.status, 'cancelled', '404 href in sync-collection must cancel')
  assert.equal(evsNovDelta.find((e) => e.title === 'CDATA Literal &amp; &lt;Tag&gt;')?.status, 'confirmed', 'untouched event omitted in sync-collection must NOT be cancelled')

  // Sync 4: sync-token expires with 403 valid-sync-token -> MUST fall back to full calendar-query!
  // AND mark old-sept.ics as outside time-range (inWindow = false) to verify historical event is NOT wrongly cancelled!
  items.get('/dav/cal/old-sept.ics')!.inWindow = false
  syncToken = 'https://dav.local/sync/tok-3'
  syncCollectionMode = 'expire-403'

  const sFallback403 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(sFallback403.status, 200, JSON.stringify(sFallback403.body))
  assert.equal(syncCollectionCalls, 2)
  assert.equal(calendarQueryCalls, 2, '403 valid-sync-token must fall back to full calendar-query')

  // REGRESSION: Historical Sept event (outside [now-30d, now+90d]) MUST remain confirmed!
  const docSept = await env.http('GET', '/api/v1/docs/calendar/2026-09', { token: writeToken })
  const evsSept = parseEvents('calendar/2026-09', docSept.body.doc.body)
  assert.equal(
    evsSept.find((e) => e.title === 'September Kickoff')?.status,
    'confirmed',
    'historical event outside CalDAV calendar-query time-range must NEVER be wrongly cancelled',
  )

  // Sync 5: sync-token expires with 410 Gone -> MUST also fall back to full calendar-query!
  syncToken = 'https://dav.local/sync/tok-4'
  syncCollectionMode = 'expire-410'
  const sFallback410 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(sFallback410.status, 200, JSON.stringify(sFallback410.body))
  assert.equal(syncCollectionCalls, 3)
  assert.equal(calendarQueryCalls, 3, '410 expired sync-token must fall back to full calendar-query')

  await env.http('DELETE', `/api/v1/calendar-sync/sources/${accId}`, { token: writeToken })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// 4. CalDAV Bidirectional Concurrency & Full Conflict Lifecycle
// ═══════════════════════════════════════════════════════════════════════════════════════════════

test('QA-CALDAV-2: Local delete vs remote modified (412), remote delete (404/410) on PUT vs local edit, multi-412 same month, double-resolve race, convergent edit (no false conflict), and repeated conflicts', async (t) => {
  currentNow = FIXED_NOW
  let ctag = 'c-1'
  const items = new Map<string, { href: string; etag: string; ics: string }>()
  let putMode: 'normal' | '404-on-missing' = 'normal'
  const puts: Array<{ path: string; ifMatch?: string; ifNoneMatch?: string; body: string }> = []
  const deletes: Array<{ path: string; ifMatch?: string }> = []

  const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

  const srv = await listenInRange((req, res, body) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (path === '/dav2/' && req.method === 'PROPFIND') {
      res.statusCode = 207
      res.setHeader('content-type', 'application/xml; charset=utf-8')
      res.end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:CS="http://calendarserver.org/ns/"><D:response><D:href>/dav2/</D:href><D:propstat><D:prop><D:displayname>Bi</D:displayname><CS:getctag>${ctag}</CS:getctag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`)
      return
    }
    if (path === '/dav2/' && req.method === 'REPORT') {
      res.statusCode = 207
      res.setHeader('content-type', 'application/xml; charset=utf-8')
      const blocks = [...items.values()]
        .map((it) => `<D:response><D:href>${it.href}</D:href><D:propstat><D:prop><D:getetag>${it.etag}</D:getetag><C:calendar-data xmlns:C="urn:ietf:params:xml:ns:caldav">${escapeXml(it.ics)}</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`)
        .join('')
      res.end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${blocks}</D:multistatus>`)
      return
    }
    if (req.method === 'GET') {
      const it = items.get(path)
      if (!it) { res.statusCode = 404; res.end(); return }
      res.statusCode = 200
      res.setHeader('etag', it.etag)
      res.setHeader('content-type', 'text/calendar')
      res.end(it.ics)
      return
    }
    if (req.method === 'PUT') {
      const ifMatch = req.headers['if-match'] as string | undefined
      const ifNoneMatch = req.headers['if-none-match'] as string | undefined
      puts.push({ path, ...(ifMatch ? { ifMatch } : {}), ...(ifNoneMatch ? { ifNoneMatch } : {}), body })
      const cur = items.get(path)
      if (!cur && ifMatch) {
        res.statusCode = putMode === '404-on-missing' ? 404 : 412
        res.end(putMode === '404-on-missing' ? 'Not Found' : 'Precondition Failed')
        return
      }
      if (cur && ifMatch && ifMatch !== cur.etag) {
        res.statusCode = 412
        res.end('Precondition Failed')
        return
      }
      if (cur && ifNoneMatch === '*') {
        res.statusCode = 412
        res.end('Already Exists')
        return
      }
      const nextEtag = `"et-${String(puts.length + 100)}"`
      items.set(path, { href: path, etag: nextEtag, ics: body })
      ctag = `c-${String(puts.length + 100)}`
      res.statusCode = cur ? 204 : 201
      res.setHeader('etag', nextEtag)
      res.end()
      return
    }
    if (req.method === 'DELETE') {
      const ifMatch = req.headers['if-match'] as string | undefined
      deletes.push({ path, ...(ifMatch ? { ifMatch } : {}) })
      const cur = items.get(path)
      if (!cur) { res.statusCode = 404; res.end(); return }
      if (ifMatch && ifMatch !== cur.etag) {
        res.statusCode = 412
        res.end('Precondition Failed')
        return
      }
      items.delete(path)
      ctag = `c-del-${String(deletes.length)}`
      res.statusCode = 204
      res.end()
      return
    }
    res.statusCode = 404
    res.end()
  }, 19463)
  t.after(async () => {
    await srv.close()
  })

  const makeIcs = (uid: string, summary: string, day = '20261124', hmStart = '100000', hmEnd = '110000') =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTART;TZID=Asia/Shanghai:${day}T${hmStart}`,
      `DTEND;TZID=Asia/Shanghai:${day}T${hmEnd}`,
      `SUMMARY:${summary}`,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')

  items.set('/dav2/del-race-1.ics', { href: '/dav2/del-race-1.ics', etag: '"d1-v1"', ics: makeIcs('del-race-1', 'Delete Race Keep Remote', '20261124', '090000', '100000') })
  items.set('/dav2/del-race-2.ics', { href: '/dav2/del-race-2.ics', etag: '"d2-v1"', ics: makeIcs('del-race-2', 'Delete Race Keep Local', '20261124', '100000', '110000') })
  items.set('/dav2/rem-404.ics', { href: '/dav2/rem-404.ics', etag: '"r404-v1"', ics: makeIcs('rem-404', 'Remote 404 Event', '20261124', '110000', '120000') })
  items.set('/dav2/multi-a.ics', { href: '/dav2/multi-a.ics', etag: '"ma-v1"', ics: makeIcs('multi-a', 'Multi Conflict A', '20261124', '130000', '140000') })
  items.set('/dav2/multi-b.ics', { href: '/dav2/multi-b.ics', etag: '"mb-v1"', ics: makeIcs('multi-b', 'Multi Conflict B', '20261124', '140000', '150000') })
  items.set('/dav2/converge.ics', { href: '/dav2/converge.ics', etag: '"cv-v1"', ics: makeIcs('converge', 'Converge Base', '20261124', '150000', '160000') })

  const create = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: writeToken,
    body: { provider: 'caldav', name: 'QA Bi CalDAV', url: `${srv.base}/dav2/`, direction: 'bidirectional' },
  })
  assert.equal(create.status, 201)
  const accId = create.body.account.id as string

  const s1 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(s1.status, 200)
  assert.equal(s1.body.created, 6)

  // ── 4A. Local delete vs Remote modified (412 on DELETE) -> real remote snapshot + fresh ETag! ──
  items.set('/dav2/del-race-1.ics', { href: '/dav2/del-race-1.ics', etag: '"d1-v2"', ics: makeIcs('del-race-1', 'Remote Updated Real Title 1', '20261124', '093000', '103000') })
  items.set('/dav2/del-race-2.ics', { href: '/dav2/del-race-2.ics', etag: '"d2-v2"', ics: makeIcs('del-race-2', 'Remote Updated Real Title 2', '20261124', '103000', '113000') })

  const doc1 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evs1 = parseEvents('calendar/2026-11', doc1.body.doc.body)
  const evDel1 = evs1.find((e) => e.title === 'Delete Race Keep Remote')!
  const evDel2 = evs1.find((e) => e.title === 'Delete Race Keep Local')!

  let bodyAfterDel = removeEvent(doc1.body.doc.body, evDel1.id, { docPath: 'calendar/2026-11' })
  bodyAfterDel = removeEvent(bodyAfterDel, evDel2.id, { docPath: 'calendar/2026-11' })
  const cmDel = await env.http('POST', '/api/v1/docs/commit', {
    token: writeToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: bodyAfterDel, base_revision: doc1.body.doc.revision }] },
  })
  assert.equal(cmDel.status, 200)

  await waitFor(async () => {
    const c = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })
    return c.body.conflicts.length >= 2
  })

  const confDelList = (await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })).body.conflicts as any[]
  const cDel1 = confDelList.find((c) => c.externalUid === 'del-race-1')
  const cDel2 = confDelList.find((c) => c.externalUid === 'del-race-2')
  assert.ok(cDel1 && cDel2)
  assert.equal(cDel1.local.deleted, true)
  assert.equal(cDel1.remote.title, 'Remote Updated Real Title 1', 'delete-412 conflict must fetch real remote title, not fallback externalUid')
  assert.equal(cDel1.remote.start, '2026-11-24T09:30:00')
  assert.equal(cDel2.remote.title, 'Remote Updated Real Title 2')

  // Resolve cDel1 with keep_remote -> restores REAL remote event into Markdown
  const rDel1 = await env.http('POST', `/api/v1/calendar-sync/conflicts/${cDel1.id}/resolve`, {
    token: writeToken,
    body: { resolution: 'keep_remote' },
  })
  assert.equal(rDel1.status, 200, JSON.stringify(rDel1.body))
  const docAfterRestore = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  assert.ok(
    parseEvents('calendar/2026-11', docAfterRestore.body.doc.body).some((e) => e.title === 'Remote Updated Real Title 1' && e.start === '2026-11-24T09:30:00'),
    'keep_remote on delete-412 must restore the real remote event',
  )

  // Resolve cDel2 with keep_local -> sends DELETE with FRESH ETag "d2-v2" so remote deletion succeeds!
  const rDel2 = await env.http('POST', `/api/v1/calendar-sync/conflicts/${cDel2.id}/resolve`, {
    token: writeToken,
    body: { resolution: 'keep_local' },
  })
  assert.equal(rDel2.status, 200, JSON.stringify(rDel2.body))
  assert.equal(deletes.at(-1)?.ifMatch, '"d2-v2"', 'keep_local delete resolution must send fresh remote ETag')
  assert.equal(items.has('/dav2/del-race-2.ics'), false, 'remote event must be deleted after keep_local')

  // ── 4B. Remote delete returning 404 on PUT (with If-Match) vs local edit -> conflict with remote.deleted=true ──
  items.delete('/dav2/rem-404.ics')
  putMode = '404-on-missing'
  const doc2 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evs2 = parseEvents('calendar/2026-11', doc2.body.doc.body)
  const evRem404 = evs2.find((e) => e.title === 'Remote 404 Event')!
  const bodyRem404 = applyEventPatch(doc2.body.doc.body, evRem404.id, { title: 'Edited After Remote 404' }, { docPath: 'calendar/2026-11' })
  assert.equal(
    (await env.http('POST', '/api/v1/docs/commit', {
      token: writeToken,
      body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: bodyRem404, base_revision: doc2.body.doc.revision }] },
    })).status,
    200,
  )
  await waitFor(async () => {
    const c = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })
    return c.body.conflicts.some((x: { externalUid: string }) => x.externalUid === 'rem-404')
  })
  putMode = 'normal'
  const cRem404 = (await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })).body.conflicts.find(
    (x: { externalUid: string }) => x.externalUid === 'rem-404',
  )
  assert.equal(cRem404.remote.deleted, true, 'PUT 404 on linked resource must create remote.deleted conflict')

  // Double-resolve concurrency race: two simultaneous resolve requests -> exactly one 200, one 409!
  const [resRaceA, resRaceB] = await Promise.all([
    env.http('POST', `/api/v1/calendar-sync/conflicts/${cRem404.id}/resolve`, {
      token: writeToken,
      body: { resolution: 'keep_local' },
    }),
    env.http('POST', `/api/v1/calendar-sync/conflicts/${cRem404.id}/resolve`, {
      token: writeToken,
      body: { resolution: 'keep_local' },
    }),
  ])
  const raceStatuses = [resRaceA.status, resRaceB.status].sort()
  assert.deepEqual(raceStatuses, [200, 409], `concurrent double-resolve must produce [200, 409], got ${JSON.stringify(raceStatuses)}`)

  // ── 4C. Two events in SAME month hitting 412 simultaneously -> BOTH get conflictWith markers! ──
  items.set('/dav2/multi-a.ics', { href: '/dav2/multi-a.ics', etag: '"ma-v2"', ics: makeIcs('multi-a', 'Multi Remote A2', '20261124', '130000', '140000') })
  items.set('/dav2/multi-b.ics', { href: '/dav2/multi-b.ics', etag: '"mb-v2"', ics: makeIcs('multi-b', 'Multi Remote B2', '20261124', '140000', '150000') })
  const doc3 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evs3 = parseEvents('calendar/2026-11', doc3.body.doc.body)
  const evMA = evs3.find((e) => e.title === 'Multi Conflict A')!
  const evMB = evs3.find((e) => e.title === 'Multi Conflict B')!
  let bodyMulti = applyEventPatch(doc3.body.doc.body, evMA.id, { title: 'Multi Local A2' }, { docPath: 'calendar/2026-11' })
  bodyMulti = applyEventPatch(bodyMulti, evMB.id, { title: 'Multi Local B2' }, { docPath: 'calendar/2026-11' })
  assert.equal(
    (await env.http('POST', '/api/v1/docs/commit', {
      token: writeToken,
      body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: bodyMulti, base_revision: doc3.body.doc.revision }] },
    })).status,
    200,
  )
  await waitFor(async () => {
    const c = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })
    return c.body.conflicts.length >= 2
  })
  const docAfterMulti = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evsAfterMulti = parseEvents('calendar/2026-11', docAfterMulti.body.doc.body)
  assert.ok(evsAfterMulti.find((e) => e.id === evMA.id)?.conflictWith, 'first 412 event must keep conflictWith marker')
  assert.ok(evsAfterMulti.find((e) => e.id === evMB.id)?.conflictWith, 'second 412 event in same month must also get conflictWith marker')

  // Resolve both & verify repeated conflict on multi-a works cleanly after resolution
  const pendingMulti = (await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })).body.conflicts as any[]
  for (const c of pendingMulti) {
    const r = await env.http('POST', `/api/v1/calendar-sync/conflicts/${c.id}/resolve`, {
      token: writeToken,
      body: { resolution: 'keep_remote' },
    })
    assert.equal(r.status, 200)
  }

  // Trigger a SECOND (repeated) conflict on multi-a after resolution!
  items.set('/dav2/multi-a.ics', { href: '/dav2/multi-a.ics', etag: '"ma-v3"', ics: makeIcs('multi-a', 'Multi Remote A3', '20261124', '130000', '140000') })
  const docRepeat = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const bodyRepeat = applyEventPatch(docRepeat.body.doc.body, evMA.id, { title: 'Multi Local A3' }, { docPath: 'calendar/2026-11' })
  await env.http('POST', '/api/v1/docs/commit', {
    token: writeToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: bodyRepeat, base_revision: docRepeat.body.doc.revision }] },
  })
  await waitFor(async () => {
    const c = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })
    return c.body.conflicts.some((x: { externalUid: string }) => x.externalUid === 'multi-a')
  })
  const cRepeat = (await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })).body.conflicts.find(
    (x: { externalUid: string }) => x.externalUid === 'multi-a',
  )
  assert.equal((await env.http('POST', `/api/v1/calendar-sync/conflicts/${cRepeat.id}/resolve`, { token: writeToken, body: { resolution: 'keep_local' } })).status, 200)

  // ── 4D. Convergent dual edit (both sides make exact same edit) -> MUST NOT create false conflict! ──
  await env.http('PATCH', `/api/v1/calendar-sync/sources/${accId}`, { token: writeToken, body: { direction: 'pull' } })
  const docConv = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evConv = parseEvents('calendar/2026-11', docConv.body.doc.body).find((e) => e.title === 'Converge Base')!
  const bodyConv = applyEventPatch(docConv.body.doc.body, evConv.id, { title: 'Converged Same Title' }, { docPath: 'calendar/2026-11' })
  await env.http('POST', '/api/v1/docs/commit', {
    token: writeToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: bodyConv, base_revision: docConv.body.doc.revision }] },
  })
  items.set('/dav2/converge.ics', { href: '/dav2/converge.ics', etag: '"cv-v2"', ics: makeIcs('converge', 'Converged Same Title', '20261124', '150000', '160000') })
  ctag = 'c-converge'
  const sConv = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(sConv.status, 200)
  assert.equal(sConv.body.conflicts, 0, 'identical concurrent edits on both sides must converge cleanly without conflict')

  await env.http('DELETE', `/api/v1/calendar-sync/sources/${accId}`, { token: writeToken })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// 5. Feishu Calendar v4 Bidirectional Sync Deep QA
// ═══════════════════════════════════════════════════════════════════════════════════════════════

test('QA-FEISHU-1: Tenant token + 400/99991663 refresh, paginated list + sync_token incremental + mid-page 190005 fallback, 429 Retry-After recovery, all-day/NY timezone, cancelled without start_time, push 412/404 conflict + real remote snapshot & keep_local recreate/delete', async (t) => {
  currentNow = FIXED_NOW
  let tenantTokenSeq = 0
  let validToken = ''
  let forceNextAuthErr: 'none' | '401' | '400-99991663' = 'none'
  let force429Remaining = 0
  let forceExpireSyncTokenOnPage = -1
  let forcePatchStatus: 200 | 412 | 404 = 200
  let forceDeleteStatus: 204 | 404 | 412 = 204
  const deletedIds: string[] = []
  const createdBodies: any[] = []
  const patchedCalls: Array<{ id: string; body: any }> = []

  // Store events keyed by event_id
  const fsStore = new Map<string, any>()
  let deltaItems: any[] | null = null
  let syncTokenCounter = 1
  const pageSizeMock = 2 // force multi-page pagination

  const srv = await listenInRange((req, res, body) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname

    // Tenant access token endpoint
    if (path === '/open-apis/auth/v3/tenant_access_token/internal' && req.method === 'POST') {
      tenantTokenSeq++
      validToken = `t_tok_${String(tenantTokenSeq)}`
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ code: 0, tenant_access_token: validToken, expire: 7200 }))
      return
    }

    // Simulated rate limit 429
    if (force429Remaining > 0) {
      force429Remaining--
      res.statusCode = 429
      res.setHeader('retry-after', '0')
      res.end('Too Many Requests')
      return
    }

    // Auth check + simulated expiry
    const auth = req.headers.authorization
    if (forceNextAuthErr === '401') {
      forceNextAuthErr = 'none'
      res.statusCode = 401
      res.end(JSON.stringify({ code: 99991663, msg: 'token expired' }))
      return
    }
    if (forceNextAuthErr === '400-99991663') {
      forceNextAuthErr = 'none'
      res.statusCode = 400
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ code: 99991663, msg: 'Invalid access token for authorization' }))
      return
    }
    if (auth !== `Bearer ${validToken}`) {
      res.statusCode = 401
      res.end(JSON.stringify({ code: 99991663, msg: 'bad token' }))
      return
    }

    // List calendars
    if (path === '/open-apis/calendar/v4/calendars' && req.method === 'GET') {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ code: 0, data: { calendar_list: [{ calendar_id: 'cal_qa_primary', type: 'primary' }] } }))
      return
    }

    // List events (paginated + sync_token)
    if (path === '/open-apis/calendar/v4/calendars/cal_qa_primary/events' && req.method === 'GET') {
      const syncTok = url.searchParams.get('sync_token')
      const pageIdx = Number(url.searchParams.get('page_token') || '0')
      if (syncTok && forceExpireSyncTokenOnPage === pageIdx) {
        forceExpireSyncTokenOnPage = -1
        res.statusCode = 400 // Real Feishu returns HTTP 400 with code 190005!
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ code: 190005, msg: 'sync_token expired' }))
        return
      }
      const sourceList = syncTok && deltaItems !== null ? deltaItems : [...fsStore.values()]
      const slice = sourceList.slice(pageIdx * pageSizeMock, (pageIdx + 1) * pageSizeMock)
      const hasMore = (pageIdx + 1) * pageSizeMock < sourceList.length
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            items: slice,
            has_more: hasMore,
            ...(hasMore ? { page_token: String(pageIdx + 1) } : { sync_token: `fstok_${String(++syncTokenCounter)}` }),
          },
        }),
      )
      return
    }

    // Create event
    if (path === '/open-apis/calendar/v4/calendars/cal_qa_primary/events' && req.method === 'POST') {
      const parsed = JSON.parse(body)
      createdBodies.push(parsed)
      const newId = `fs_new_${String(createdBodies.length)}`
      const rec = { event_id: newId, ...parsed, revision: 1 }
      fsStore.set(newId, rec)
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ code: 0, data: { event: rec } }))
      return
    }

    // Single event GET / PATCH / DELETE
    if (path.startsWith('/open-apis/calendar/v4/calendars/cal_qa_primary/events/')) {
      const evId = decodeURIComponent(path.split('/').pop()!)
      if (req.method === 'GET') {
        const cur = fsStore.get(evId)
        if (!cur) {
          res.statusCode = 404
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ code: 191003, msg: 'event not found' }))
          return
        }
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ code: 0, data: { event: cur } }))
        return
      }
      if (req.method === 'PATCH') {
        const parsed = JSON.parse(body)
        patchedCalls.push({ id: evId, body: parsed })
        if (forcePatchStatus === 412) {
          res.statusCode = 412
          res.end('Precondition Failed')
          return
        }
        if (forcePatchStatus === 404) {
          res.statusCode = 404
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ code: 191003, msg: 'event not found' }))
          return
        }
        const cur = fsStore.get(evId) ?? { event_id: evId, revision: 1 }
        const updated = { ...cur, ...parsed, event_id: evId, revision: Number(cur.revision ?? 1) + 1 }
        fsStore.set(evId, updated)
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ code: 0, data: { event: updated } }))
        return
      }
      if (req.method === 'DELETE') {
        deletedIds.push(evId)
        if (forceDeleteStatus === 412) {
          res.statusCode = 412
          res.end('Precondition Failed')
          return
        }
        fsStore.delete(evId)
        if (forceDeleteStatus === 404) {
          res.statusCode = 404
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ code: 191003, msg: 'already deleted' }))
          return
        }
        res.statusCode = 204
        res.end()
        return
      }
    }

    res.statusCode = 404
    res.end('not found')
  }, 19464)
  t.after(async () => {
    await srv.close()
  })

  // Seed 5 events (forces 3 pages with pageSizeMock=2!) in America/New_York timezone
  // 2026-11-26T14:00:00Z = 09:00 America/New_York (EST UTC-5)
  const ts = (hUtc: number) => String(Math.floor(Date.UTC(2026, 10, 26, hUtc, 0, 0) / 1000))
  fsStore.set('fs_1', { event_id: 'fs_1', summary: 'NY Timed 1', start_time: { timestamp: ts(14) }, end_time: { timestamp: ts(15) }, status: 'confirmed', revision: 1 })
  fsStore.set('fs_2', { event_id: 'fs_2', summary: 'NY AllDay', start_time: { date: '2026-11-26' }, end_time: { date: '2026-11-26' }, status: 'confirmed', revision: 1 })
  fsStore.set('fs_3', { event_id: 'fs_3', summary: 'NY Timed 3 (Will Cancel NoTime)', start_time: { timestamp: ts(16) }, end_time: { timestamp: ts(17) }, status: 'confirmed', revision: 1 })
  fsStore.set('fs_4', { event_id: 'fs_4', summary: 'NY Timed 4 (Will Remote 404)', start_time: { timestamp: ts(18) }, end_time: { timestamp: ts(19) }, status: 'confirmed', revision: 1 })
  fsStore.set('fs_5', { event_id: 'fs_5', summary: 'NY Timed 5 (Will Del 412)', start_time: { timestamp: ts(20) }, end_time: { timestamp: ts(21) }, status: 'confirmed', revision: 1 })

  const cr = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: writeToken,
    body: {
      provider: 'feishu',
      name: 'QA Feishu NY',
      timezone: 'America/New_York',
      direction: 'bidirectional',
      credentials: { appId: 'cli_qa', appSecret: 'sec_qa', apiBase: srv.base },
    },
  })
  assert.equal(cr.status, 201, JSON.stringify(cr.body))
  const accId = cr.body.account.id as string

  // Sync 1 with 2x HTTP 429 rate-limit + HTTP 400 code 99991663 token refresh!
  force429Remaining = 2
  forceNextAuthErr = '400-99991663'
  const s1 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(s1.status, 200, JSON.stringify(s1.body))
  assert.equal(s1.body.pulled, 5)
  assert.equal(s1.body.created, 5)
  assert.ok(tenantTokenSeq >= 2, 'Feishu HTTP 400 code 99991663 must trigger tenant token refresh')

  const doc1 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evs1 = parseEvents('calendar/2026-11', doc1.body.doc.body)
  assert.equal(evs1.find((e) => e.title === 'NY Timed 1')?.start, '2026-11-26T09:00:00', 'UTC 14:00 must convert to 09:00 America/New_York')
  assert.equal(evs1.find((e) => e.title === 'NY AllDay')?.allDay, true)

  // Sync 2: Incremental sync_token delivers cancelled fs_3 WITHOUT start_time/end_time!
  fsStore.set('fs_3', { ...fsStore.get('fs_3'), status: 'cancelled' })
  deltaItems = [
    { event_id: 'fs_3', status: 'cancelled' }, // No start_time!
  ]
  const s2 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(s2.status, 200, JSON.stringify(s2.body))
  const doc2 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  assert.equal(
    parseEvents('calendar/2026-11', doc2.body.doc.body).find((e) => e.title === 'NY Timed 3 (Will Cancel NoTime)')?.status,
    'cancelled',
    'Feishu cancelled event without start_time must cancel local event',
  )

  // Sync 3: Mid-pagination expired sync_token (page 0 returns items, page 1 returns HTTP 400 code 190005!) + HTTP 401 refresh!
  deltaItems = [fsStore.get('fs_1'), fsStore.get('fs_2'), fsStore.get('fs_4')]
  forceNextAuthErr = '401'
  forceExpireSyncTokenOnPage = 1
  const s3 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: writeToken })
  assert.equal(s3.status, 200, JSON.stringify(s3.body))
  assert.equal(s3.body.pulled, 5, 'mid-pagination 190005 fallback must clear partial incremental items and return clean full list')
  assert.ok(tenantTokenSeq >= 3, 'HTTP 401 must also trigger token refresh')
  deltaItems = null

  // Push conflict 412 on fs_1 -> MUST fetch real remote event via GET /events/fs_1!
  fsStore.set('fs_1', { ...fsStore.get('fs_1'), summary: 'Feishu Real Remote Title', revision: 9 })
  forcePatchStatus = 412
  const docPre412 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evFs1 = parseEvents('calendar/2026-11', docPre412.body.doc.body).find((e) => e.title === 'NY Timed 1')!
  const bodyEdit1 = applyEventPatch(docPre412.body.doc.body, evFs1.id, { title: 'Feishu Local Edit' }, { docPath: 'calendar/2026-11' })
  const cmEdit1 = await env.http('POST', '/api/v1/docs/commit', {
    token: writeToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: bodyEdit1, base_revision: docPre412.body.doc.revision }] },
  })
  assert.equal(cmEdit1.status, 200, JSON.stringify(cmEdit1.body))
  await waitFor(async () => {
    const c = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })
    return c.body.conflicts.some((x: { externalUid: string }) => x.externalUid === 'fs_1')
  })
  forcePatchStatus = 200
  const cFs1 = (await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })).body.conflicts.find(
    (x: { externalUid: string }) => x.externalUid === 'fs_1',
  )
  assert.equal(cFs1.remote.title, 'Feishu Real Remote Title', 'Feishu 412 conflict must fetch real remote title instead of copying local')
  assert.equal(cFs1.local.title, 'Feishu Local Edit')
  assert.equal((await env.http('POST', `/api/v1/calendar-sync/conflicts/${cFs1.id}/resolve`, { token: writeToken, body: { resolution: 'keep_remote' } })).status, 200)

  // Push conflict 404/191003 on fs_4 (remote deleted while local edited) -> remote.deleted=true -> keep_local re-creates via POST!
  fsStore.delete('fs_4')
  forcePatchStatus = 404
  const doc3 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evFs4 = parseEvents('calendar/2026-11', doc3.body.doc.body).find((e) => e.title === 'NY Timed 4 (Will Remote 404)')!
  const bodyEdit4 = applyEventPatch(doc3.body.doc.body, evFs4.id, { title: 'Recreate On Feishu' }, { docPath: 'calendar/2026-11' })
  const cmEdit4 = await env.http('POST', '/api/v1/docs/commit', {
    token: writeToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: bodyEdit4, base_revision: doc3.body.doc.revision }] },
  })
  assert.equal(cmEdit4.status, 200, JSON.stringify(cmEdit4.body))
  await waitFor(async () => {
    const c = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })
    return c.body.conflicts.some((x: { externalUid: string }) => x.externalUid === 'fs_4')
  })
  forcePatchStatus = 200
  const cFs4 = (await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })).body.conflicts.find(
    (x: { externalUid: string }) => x.externalUid === 'fs_4',
  )
  assert.equal(cFs4.remote.deleted, true, 'Feishu PATCH 404/191003 must record remote.deleted=true conflict')
  const createdBefore = createdBodies.length
  const rFs4 = await env.http('POST', `/api/v1/calendar-sync/conflicts/${cFs4.id}/resolve`, {
    token: writeToken,
    body: { resolution: 'keep_local' },
  })
  assert.equal(rFs4.status, 200, JSON.stringify(rFs4.body))
  assert.equal(createdBodies.length, createdBefore + 1, 'keep_local on remotely-deleted Feishu event must re-create via POST')
  assert.equal(createdBodies.at(-1)?.summary, 'Recreate On Feishu')
  const relinked = (
    await env.db.query<{ external_uid: string }>(`SELECT external_uid FROM calendar_event_links WHERE id = $1`, [cFs4.linkId])
  ).rows[0]!
  assert.equal(relinked.external_uid, 'fs_new_1', 're-created Feishu event must update external_uid on link')

  // Local delete of fs_5 hitting 412 -> real remote snapshot -> keep_local deletes on Feishu (204 empty body)!
  fsStore.set('fs_5', { ...fsStore.get('fs_5'), summary: 'Feishu Remote Edited Before Del', revision: 7 })
  forceDeleteStatus = 412
  const doc4 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evFs5 = parseEvents('calendar/2026-11', doc4.body.doc.body).find((e) => e.title === 'NY Timed 5 (Will Del 412)')!
  const bodyDel5 = removeEvent(doc4.body.doc.body, evFs5.id, { docPath: 'calendar/2026-11' })
  const cmDel5 = await env.http('POST', '/api/v1/docs/commit', {
    token: writeToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: bodyDel5, base_revision: doc4.body.doc.revision }] },
  })
  assert.equal(cmDel5.status, 200, JSON.stringify(cmDel5.body))
  await waitFor(async () => {
    const c = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })
    return c.body.conflicts.some((x: { externalUid: string }) => x.externalUid === 'fs_5')
  })
  forceDeleteStatus = 204
  const cFs5 = (await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })).body.conflicts.find(
    (x: { externalUid: string }) => x.externalUid === 'fs_5',
  )
  assert.equal(cFs5.remote.title, 'Feishu Remote Edited Before Del')
  const delCountBefore = deletedIds.length
  const rFs5 = await env.http('POST', `/api/v1/calendar-sync/conflicts/${cFs5.id}/resolve`, {
    token: writeToken,
    body: { resolution: 'keep_local' },
  })
  assert.equal(rFs5.status, 200, JSON.stringify(rFs5.body))
  assert.equal(deletedIds.length, delCountBefore + 1, 'keep_local on local-deleted Feishu conflict must call DELETE on Feishu')
  assert.equal(fsStore.has('fs_5'), false)

  // Local delete of fs_2 when remote already returns 404/191003 -> idempotent cleanup, no error!
  forceDeleteStatus = 404
  const doc5 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: writeToken })
  const evFs2 = parseEvents('calendar/2026-11', doc5.body.doc.body).find((e) => e.title === 'NY AllDay')!
  const bodyDel2 = removeEvent(doc5.body.doc.body, evFs2.id, { docPath: 'calendar/2026-11' })
  const cmDel2 = await env.http('POST', '/api/v1/docs/commit', {
    token: writeToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: bodyDel2, base_revision: doc5.body.doc.revision }] },
  })
  assert.equal(cmDel2.status, 200, JSON.stringify(cmDel2.body))
  await waitFor(async () => {
    const links = (await env.db.query(`SELECT id FROM calendar_event_links WHERE account_id = $1 AND external_uid = 'fs_2'`, [accId])).rows
    return links.length === 0
  })

  await env.http('DELETE', `/api/v1/calendar-sync/sources/${accId}`, { token: writeToken })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// 6. Routes, Auth Scope Enforcement, Multi-Calendar Isolation, Patch/Pause/Delete Cleanup & Locking
// ═══════════════════════════════════════════════════════════════════════════════════════════════

test('QA-ROUTES-1: Auth scopes, patch validation & cursor reset, multi-calendar isolation, pause/delete conflict cleanup, and concurrent sync locking (zero duplicate events)', async (t) => {
  currentNow = FIXED_NOW
  let slowHits = 0
  let feedA = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:shared-uid-1',
    'DTSTART;TZID=Asia/Shanghai:20261210T090000',
    'DTEND;TZID=Asia/Shanghai:20261210T100000',
    'SUMMARY:Cal A Event',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const feedB = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:shared-uid-1',
    'DTSTART;TZID=Asia/Shanghai:20261210T110000',
    'DTEND;TZID=Asia/Shanghai:20261210T120000',
    'SUMMARY:Cal B Event',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const srv = await listenInRange(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (path === '/slow-a.ics') {
      slowHits++
      await new Promise((r) => setTimeout(r, 80))
      if (req.headers['if-none-match'] === '"slow-a-1"') {
        res.statusCode = 304
        res.end()
        return
      }
      res.statusCode = 200
      res.setHeader('etag', '"slow-a-1"')
      res.setHeader('content-type', 'text/calendar')
      res.end(feedA)
      return
    }
    if (path === '/feed-b.ics') {
      if (req.headers['if-none-match'] === '"slow-a-1"') {
        // Deliberately return 304 if stale ETag from feed A was leaked to feed B!
        res.statusCode = 304
        res.end()
        return
      }
      res.statusCode = 200
      res.setHeader('etag', '"feed-b-1"')
      res.setHeader('content-type', 'text/calendar')
      res.end(feedB)
      return
    }
    res.statusCode = 404
    res.end()
  }, 19465)
  t.after(async () => {
    await srv.close()
  })

  // 6a. Auth scope enforcement
  assert.equal((await env.http('GET', '/api/v1/calendar-sync/sources', { token: null })).status, 401)
  assert.equal((await env.http('GET', '/api/v1/calendar-sync/conflicts', { token: null })).status, 401)
  assert.equal((await env.http('GET', '/api/v1/calendar-sync/sources', { token: readToken })).status, 200)
  assert.equal((await env.http('GET', '/api/v1/calendar-sync/conflicts', { token: readToken })).status, 200)
  assert.equal(
    (await env.http('POST', '/api/v1/calendar-sync/sources', {
      token: readToken,
      body: { provider: 'ics', name: 'ReadOnlyDenied', url: `${srv.base}/slow-a.ics` },
    })).status,
    403,
  )
  assert.equal((await env.http('GET', '/api/v1/calendar-sync/sources', { token: deviceToken })).status, 403)

  // 6b. Create two isolated accounts pointing into the same month `calendar/2026-12`
  const accA = (
    await env.http('POST', '/api/v1/calendar-sync/sources', {
      token: writeToken,
      body: { provider: 'ics', name: 'Iso A', url: `${srv.base}/slow-a.ics` },
    })
  ).body.account.id as string
  const accB = (
    await env.http('POST', '/api/v1/calendar-sync/sources', {
      token: writeToken,
      body: { provider: 'ics', name: 'Iso B', url: `${srv.base}/feed-b.ics` },
    })
  ).body.account.id as string

  // Read token denied on PATCH / sync / DELETE
  assert.equal((await env.http('PATCH', `/api/v1/calendar-sync/sources/${accA}`, { token: readToken, body: { paused: true } })).status, 403)
  assert.equal((await env.http('POST', `/api/v1/calendar-sync/sources/${accA}/sync`, { token: readToken })).status, 403)
  assert.equal((await env.http('DELETE', `/api/v1/calendar-sync/sources/${accA}`, { token: readToken })).status, 403)

  // 6c. Concurrent manual + scheduled sync locking (5 simultaneous syncs on accA + concurrent sync on accB)
  const results = await Promise.all([
    env.http('POST', `/api/v1/calendar-sync/sources/${accA}/sync`, { token: writeToken }),
    env.http('POST', `/api/v1/calendar-sync/sources/${accA}/sync`, { token: writeToken }),
    env.http('POST', `/api/v1/calendar-sync/sources/${accA}/sync`, { token: writeToken }),
    env.core.calendarSync.syncAccount(accA),
    env.http('POST', `/api/v1/calendar-sync/sources/${accB}/sync`, { token: writeToken }),
  ])
  for (const r of results) {
    if ('status' in r) assert.equal(r.status, 200)
    else assert.equal(r.ok, true)
  }
  assert.ok(slowHits >= 1)

  const docDec = await env.http('GET', '/api/v1/docs/calendar/2026-12', { token: writeToken })
  const evsDec = parseEvents('calendar/2026-12', docDec.body.doc.body)
  assert.equal(evsDec.filter((e) => e.title === 'Cal A Event').length, 1, 'concurrent syncs must never duplicate Cal A Event')
  assert.equal(evsDec.filter((e) => e.title === 'Cal B Event').length, 1, 'concurrent multi-account sync must preserve Cal B Event')

  // 6d. PATCH validation & cursor reset on URL change
  // Clearing url on ICS must fail with 400
  const nullUrlRes = await env.http('PATCH', `/api/v1/calendar-sync/sources/${accA}`, {
    token: writeToken,
    body: { url: null },
  })
  assert.equal(nullUrlRes.status, 400, 'PATCH url:null on ICS account must be rejected with 400')

  // Invalid sourceId on PATCH must return 404, not 500
  const badSrcRes = await env.http('PATCH', `/api/v1/calendar-sync/sources/${accA}`, {
    token: writeToken,
    body: { sourceId: 'src_nonexistent_1234' },
  })
  assert.equal(badSrcRes.status, 404, 'PATCH with nonexistent sourceId must return 404, not 500')

  // Changing URL from /slow-a.ics -> /feed-b.ics MUST reset stored ETag so /feed-b.ics does not get stale If-None-Match!
  const changeUrl = await env.http('PATCH', `/api/v1/calendar-sync/sources/${accA}`, {
    token: writeToken,
    body: { url: `${srv.base}/feed-b.ics` },
  })
  assert.equal(changeUrl.status, 200)
  const sAfterUrlChange = await env.http('POST', `/api/v1/calendar-sync/sources/${accA}/sync`, { token: writeToken })
  assert.equal(sAfterUrlChange.status, 200)
  assert.equal(sAfterUrlChange.body.pulled, 1, 'changing account URL must reset ETag so new feed is actually fetched')

  // 6e. Pause prevents scheduled poll; delete clears pending conflicts AND stale conflictWith markers in Markdown
  // Create a pending conflict on accA first
  const docPreConf = await env.http('GET', '/api/v1/docs/calendar/2026-12', { token: writeToken })
  const evA = parseEvents('calendar/2026-12', docPreConf.body.doc.body).find((e) => e.syncedTo === `ics:${accA}`)!
  const editedA = applyEventPatch(docPreConf.body.doc.body, evA.id, { title: 'Local Edit Before Delete' }, { docPath: 'calendar/2026-12' })
  await env.http('POST', '/api/v1/docs/commit', {
    token: writeToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-12', body: editedA, base_revision: docPreConf.body.doc.revision }] },
  })
  // Switch back to slow-a.ics with changed title so sync produces a conflict
  feedA = feedA.replace('SUMMARY:Cal A Event', 'SUMMARY:Remote Changed For Delete Cleanup')
  await env.http('PATCH', `/api/v1/calendar-sync/sources/${accA}`, { token: writeToken, body: { url: `${srv.base}/slow-a.ics` } })
  const sConf = await env.http('POST', `/api/v1/calendar-sync/sources/${accA}/sync`, { token: writeToken })
  assert.equal(sConf.status, 200)
  assert.equal(sConf.body.conflicts, 1)

  const docWithConf = await env.http('GET', '/api/v1/docs/calendar/2026-12', { token: writeToken })
  assert.ok(parseEvents('calendar/2026-12', docWithConf.body.doc.body).find((e) => e.id === evA.id)?.conflictWith)

  // Pause accA
  const pausedRes = await env.http('PATCH', `/api/v1/calendar-sync/sources/${accA}`, { token: writeToken, body: { paused: true } })
  assert.equal(pausedRes.status, 200)
  assert.equal(pausedRes.body.account.paused, true)
  assert.equal(pausedRes.body.account.status, 'paused')

  // Delete accA -> pending conflict cascaded AND stale conflictWith marker cleared from Markdown, while accB stays untouched!
  const delA = await env.http('DELETE', `/api/v1/calendar-sync/sources/${accA}`, { token: writeToken })
  assert.equal(delA.status, 200)
  const remainingConfs = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: writeToken })
  assert.equal(remainingConfs.body.conflicts.length, 0)
  const docAfterDelA = await env.http('GET', '/api/v1/docs/calendar/2026-12', { token: writeToken })
  const evsAfterDelA = parseEvents('calendar/2026-12', docAfterDelA.body.doc.body)
  assert.equal(
    evsAfterDelA.find((e) => e.id === evA.id)?.conflictWith,
    undefined,
    'deleting account must clear stale conflictWith marker in Markdown',
  )
  assert.ok(evsAfterDelA.some((e) => e.syncedTo === `ics:${accB}` && e.title === 'Cal B Event'), 'accB must stay isolated and intact')

  await env.http('DELETE', `/api/v1/calendar-sync/sources/${accB}`, { token: writeToken })
})
