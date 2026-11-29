import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEvents, applyEventPatch, appendEvent } from '@anywhereai/docs'
import { makeEnv, stopShared, waitFor, type Env } from './helpers.ts'
import { validateCalendarUrl, safeCalendarFetch, isPrivateOrMetadataIp } from '../src/calendar-sync/http-guard.ts'
import { pullIcsFeed } from '../src/calendar-sync/providers/ics.ts'
import { pullCaldav, putCaldavEvent, deleteCaldavEvent } from '../src/calendar-sync/providers/caldav.ts'
import { resolveAccountFeishuContext } from '../src/calendar-sync/providers/feishu-cal.ts'
import { SecretVault } from '../src/sources/secrets.ts'

let tmpDir: string
let env: Env
let clientToken: string
let mockServer: ReturnType<typeof createServer>
let mockBase: string

// Mock ICS state
let icsEtag = '"ics-v1"'
let icsBody = ''

// Mock CalDAV state
let caldavCtag = 'ctag-1'
interface CaldavItem { href: string; etag: string; ics: string }
let caldavItems = new Map<string, CaldavItem>()
let caldavPuts: Array<{ path: string; ifMatch: string | undefined; ifNoneMatch: string | undefined; body: string }> = []
let caldavDeletes: Array<{ path: string; ifMatch: string | undefined }> = []
let forceCaldav412 = false

// Mock Feishu Calendar state
let feishuTokenCalls = 0
let feishuEvents: any[] = []
let feishuPatches: Array<{ eventId: string; body: any }> = []
let feishuPosts: any[] = []
let feishuNextSyncToken = 'fsync_2'

before(async () => {
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-calsync-test-')))
  mockServer = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', mockBase)
      const path = url.pathname

      // ── ICS feed ──────────────────────────────────────────────────────────────────────────────
      if (path === '/feed.ics') {
        if (req.headers['if-none-match'] === icsEtag) {
          res.statusCode = 304
          res.end()
          return
        }
        res.statusCode = 200
        res.setHeader('content-type', 'text/calendar; charset=utf-8')
        res.setHeader('etag', icsEtag)
        res.setHeader('last-modified', 'Fri, 20 Nov 2026 00:00:00 GMT')
        res.end(icsBody)
        return
      }

      // ── CalDAV collection & items ─────────────────────────────────────────────────────────────
      if (path.startsWith('/caldav/work/')) {
        if (req.headers.authorization !== 'Basic ' + Buffer.from('alice:app-pass').toString('base64')) {
          res.statusCode = 401
          res.end('unauthorized')
          return
        }
        if (path === '/caldav/work/' && req.method === 'PROPFIND') {
          const depth = req.headers['depth'] ?? '0'
          res.statusCode = 207
          res.setHeader('content-type', 'application/xml; charset=utf-8')
          if (depth === '0') {
            res.end(`<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:" xmlns:CS="http://calendarserver.org/ns/">
  <D:response>
    <D:href>/caldav/work/</D:href>
    <D:propstat><D:prop><D:displayname>Work</D:displayname><CS:getctag>${caldavCtag}</CS:getctag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
  </D:response>
</D:multistatus>`)
          } else {
            const entries = [...caldavItems.values()].map(
              (it) => `<D:response><D:href>${it.href}</D:href><D:propstat><D:prop><D:getetag>${it.etag}</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
            ).join('')
            res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${entries}</D:multistatus>`)
          }
          return
        }
        if (path === '/caldav/work/' && req.method === 'REPORT') {
          res.statusCode = 207
          res.setHeader('content-type', 'application/xml; charset=utf-8')
          const entries = [...caldavItems.values()].map((it) => {
            const escaped = it.ics.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            return `<D:response><D:href>${it.href}</D:href><D:propstat><D:prop><D:getetag>${it.etag}</D:getetag><C:calendar-data xmlns:C="urn:ietf:params:xml:ns:caldav">${escaped}</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
          }).join('')
          res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${entries}</D:multistatus>`)
          return
        }
        if (req.method === 'GET') {
          const item = caldavItems.get(path)
          if (!item) { res.statusCode = 404; res.end(); return }
          res.statusCode = 200
          res.setHeader('etag', item.etag)
          res.setHeader('content-type', 'text/calendar')
          res.end(item.ics)
          return
        }
        if (req.method === 'PUT') {
          caldavPuts.push({
            path,
            ifMatch: req.headers['if-match'] as string | undefined,
            ifNoneMatch: req.headers['if-none-match'] as string | undefined,
            body: bodyStr,
          })
          if (forceCaldav412) {
            res.statusCode = 412
            res.end('Precondition Failed')
            return
          }
          const cur = caldavItems.get(path)
          if (req.headers['if-match'] && cur && req.headers['if-match'] !== cur.etag) {
            res.statusCode = 412
            res.end('Precondition Failed')
            return
          }
          const nextEtag = `"cd-etag-${String(caldavPuts.length + 10)}"`
          caldavItems.set(path, { href: path, etag: nextEtag, ics: bodyStr })
          caldavCtag = `ctag-${String(caldavPuts.length + 10)}`
          res.statusCode = cur ? 204 : 201
          res.setHeader('etag', nextEtag)
          res.end()
          return
        }
        if (req.method === 'DELETE') {
          caldavDeletes.push({ path, ifMatch: req.headers['if-match'] as string | undefined })
          caldavItems.delete(path)
          res.statusCode = 204
          res.end()
          return
        }
      }

      // ── Feishu OAuth & Calendar v4 mock ───────────────────────────────────────────────────────
      if (path === '/open-apis/authen/v2/oauth/token' && req.method === 'POST') {
        feishuTokenCalls++
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          code: 0,
          access_token: `fs_user_tok_${String(feishuTokenCalls)}`,
          refresh_token: `fs_ref_${String(feishuTokenCalls)}`,
          expires_in: 7200,
        }))
        return
      }
      if (path === '/open-apis/calendar/v4/calendars' && req.method === 'GET') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ code: 0, data: { calendar_list: [{ calendar_id: 'feishu.cn_primary_1', type: 'primary' }] } }))
        return
      }
      if (path === '/open-apis/calendar/v4/calendars/feishu.cn_primary_1/events' && req.method === 'GET') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          code: 0,
          data: { items: feishuEvents, sync_token: feishuNextSyncToken, has_more: false },
        }))
        return
      }
      if (path === '/open-apis/calendar/v4/calendars/feishu.cn_primary_1/events' && req.method === 'POST') {
        const parsed = JSON.parse(bodyStr)
        feishuPosts.push(parsed)
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ code: 0, data: { event: { event_id: `fsev_created_${String(feishuPosts.length)}`, revision: 1 } } }))
        return
      }
      if (path.startsWith('/open-apis/calendar/v4/calendars/feishu.cn_primary_1/events/') && req.method === 'PATCH') {
        const eventId = decodeURIComponent(path.split('/').pop()!)
        const parsed = JSON.parse(bodyStr)
        feishuPatches.push({ eventId, body: parsed })
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ code: 0, data: { event: { event_id: eventId, revision: 2 } } }))
        return
      }

      res.statusCode = 404
      res.end('not found')
    })
  })
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
  const port = (mockServer.address() as { port: number }).port
  mockBase = `http://127.0.0.1:${String(port)}`
  env = await makeEnv({ AA_DATA_DIR: tmpDir, AA_DOC_WRITES_PER_MIN: '500', AA_CALENDAR_ALLOW_LOOPBACK: 'true' })
  clientToken = (await env.pairDevice('cal-cli', 'client', 'write')).token
})

after(async () => {
  await env.close()
  await stopShared()
  mockServer.closeAllConnections()
  await new Promise<void>((resolve) => mockServer.close(() => resolve()))
  rmSync(tmpDir, { recursive: true, force: true })
})

test('SSRF & credential URL validation blocks metadata, private IPs, IPv4-mapped/compatible IPv6, embedded credentials, unsafe Feishu tokenUrl, and normalizes webcal/webcals', async () => {
  assert.throws(() => validateCalendarUrl('https://user:pass@calendar.example.com/a.ics'), /credentials/)
  assert.throws(() => validateCalendarUrl('http://169.254.169.254/latest/meta-data/'), /https:\/\//)
  assert.throws(() => validateCalendarUrl('https://169.254.169.254/latest/meta-data/'), /blocked/)
  assert.throws(() => validateCalendarUrl('https://10.0.0.5/caldav/'), /blocked/)
  assert.throws(() => validateCalendarUrl('http://calendar.example.com/feed.ics'), /https:\/\//)
  assert.equal(validateCalendarUrl('webcal://cal.example.com/team.ics').protocol, 'https:')
  assert.equal(validateCalendarUrl('webcals://example.com/a.ics').toString(), 'https://example.com/a.ics')

  // IPv4-mapped & IPv4-compatible IPv6 SSRF bypass regression checks
  assert.throws(() => validateCalendarUrl('https://[::ffff:169.254.169.254]/cal.ics'), /blocked/)
  assert.throws(() => validateCalendarUrl('https://[::ffff:10.0.0.1]/cal.ics'), /blocked/)
  assert.throws(() => validateCalendarUrl('https://[::ffff:192.168.1.1]/cal.ics'), /blocked/)
  assert.throws(() => validateCalendarUrl('https://[::ffff:127.0.0.1]/cal.ics'), /blocked/)
  assert.throws(() => validateCalendarUrl('https://[0:0:0:0:0:ffff:a9fe:a9fe]/cal.ics'), /blocked/)
  assert.throws(() => validateCalendarUrl('https://[::169.254.169.254]/cal.ics'), /blocked/)
  assert.throws(() => validateCalendarUrl('https://[::a9fe:a9fe]/cal.ics'), /blocked/)
  assert.throws(() => validateCalendarUrl('https://[::ffff:8.8.8.8]/cal.ics'), /blocked/)
  assert.equal(isPrivateOrMetadataIp('0:0:0:0:0:ffff:a9fe:a9fe'), true)
  assert.equal(isPrivateOrMetadataIp('::ffff:127.0.0.1'), true)
  assert.equal(isPrivateOrMetadataIp('::169.254.169.254'), true)
  assert.equal(isPrivateOrMetadataIp('2606:4700:4700::1111'), false)
  // Loopback requires explicit allowLoopback: true opt-in
  assert.throws(() => validateCalendarUrl(`${mockBase}/feed.ics`), /https:\/\//)
  assert.equal(validateCalendarUrl(`${mockBase}/feed.ics`, { allowLoopback: true }).hostname, '127.0.0.1')

  const badCreate = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: clientToken,
    body: { provider: 'ics', name: 'Bad', url: 'https://user:secret@example.com/feed.ics' },
  })
  assert.equal(badCreate.status, 400)

  // Unsafe Feishu tokenUrl / apiBase must be rejected at createAccount & patchAccount
  for (const badTokenUrl of [
    'http://169.254.169.254/token',
    'https://[::ffff:169.254.169.254]/token',
    'https://[::ffff:127.0.0.1]/token',
  ]) {
    const r = await env.http('POST', '/api/v1/calendar-sync/sources', {
      token: clientToken,
      body: {
        provider: 'feishu',
        name: 'Bad Feishu TokenUrl',
        credentials: {
          userAccessToken: 'tok',
          refreshToken: 'ref',
          tokenUrl: badTokenUrl,
        },
      },
    })
    assert.equal(r.status, 400, `Expected 400 for tokenUrl=${badTokenUrl}, got ${r.status}`)
  }

  const badApiBase = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: clientToken,
    body: {
      provider: 'feishu',
      name: 'Bad Feishu ApiBase',
      credentials: {
        appId: 'cli_1',
        appSecret: 'sec_1',
        apiBase: 'https://[::ffff:10.0.0.1]',
      },
    },
  })
  assert.equal(badApiBase.status, 400)

  // Also verify resolveAccountFeishuContext validates tokenUrl and routes refresh through safeCalendarFetch
  const vault = SecretVault.fromDataDir(tmpDir)
  await assert.rejects(
    () =>
      resolveAccountFeishuContext({
        db: env.hub.db,
        vault,
        accountId: 'calacc_bad_tok',
        sourceId: null,
        url: null,
        allowLoopback: true,
        credentialsEnc: vault.encryptJson({
          apiBase: mockBase,
          tokenUrl: 'https://[::ffff:169.254.169.254]/token',
          userAccessToken: '',
          refreshToken: 'ref_1',
          oauthClientId: 'cid',
          oauthClientSecret: 'csec',
        }),
      }),
    /blocked/,
  )
})

test('Production default (AA_CALENDAR_ALLOW_LOOPBACK=false) blocks loopback SSRF variants in http-guard, providers, and POST /api/v1/calendar-sync/sources', async () => {
  const loopbackUrls = [
    'http://127.0.0.1:5432/',
    'http://localhost:8787/',
    'https://0x7f.0.0.1/cal.ics',
    'http://[::1]:8080/',
  ]

  for (const u of loopbackUrls) {
    assert.throws(
      () => validateCalendarUrl(u, { allowInsecureHttp: false }),
      /https:\/\/|blocked/,
      `Expected validateCalendarUrl to block ${u}`,
    )
    assert.throws(
      () => validateCalendarUrl(u, { allowInsecureHttp: true }),
      /blocked/,
      `Expected validateCalendarUrl({ allowInsecureHttp: true }) to block ${u}`,
    )
    await assert.rejects(
      () => safeCalendarFetch(u, { allowInsecureHttp: false, fetchFn: async () => { throw new Error('must not fetch') } }),
      /https:\/\/|blocked/,
      `Expected safeCalendarFetch to block ${u}`,
    )
  }
  assert.throws(() => validateCalendarUrl('https://localhost:8787/', { allowInsecureHttp: false }), /blocked/)
  assert.throws(() => validateCalendarUrl('https://[::1]:8080/', { allowInsecureHttp: false }), /blocked/)

  // Sync-time provider guards must also block loopback when allowLoopback is omitted/false
  await assert.rejects(
    () => pullIcsFeed({ url: `${mockBase}/feed.ics`, timezone: 'UTC', fetchFn: async () => { throw new Error('must not fetch') } }),
    /https:\/\/|blocked/,
  )
  await assert.rejects(
    () => pullCaldav({ url: `${mockBase}/caldav/work/`, timezone: 'UTC', fetchFn: async () => { throw new Error('must not fetch') } }),
    /https:\/\/|blocked/,
  )

  const defaultTmp = realpathSync(mkdtempSync(join(tmpdir(), 'aa-calsync-default-')))
  const defaultEnv = await makeEnv({ AA_DATA_DIR: defaultTmp })
  try {
    assert.equal(defaultEnv.cfg.AA_CALENDAR_ALLOW_LOOPBACK, false)
    const tok = (await defaultEnv.pairDevice('cal-default-cli', 'client', 'write')).token

    for (const u of loopbackUrls) {
      const rIcs = await defaultEnv.http('POST', '/api/v1/calendar-sync/sources', {
        token: tok,
        body: { provider: 'ics', name: 'Loopback ICS', url: u },
      })
      assert.equal(rIcs.status, 400, `Expected 400 for ICS url=${u}, got ${rIcs.status}`)

      const rCaldav = await defaultEnv.http('POST', '/api/v1/calendar-sync/sources', {
        token: tok,
        body: { provider: 'caldav', name: 'Loopback CalDAV', url: u },
      })
      assert.equal(rCaldav.status, 400, `Expected 400 for CalDAV url=${u}, got ${rCaldav.status}`)

      const rFeishuBase = await defaultEnv.http('POST', '/api/v1/calendar-sync/sources', {
        token: tok,
        body: {
          provider: 'feishu',
          name: 'Loopback Feishu Base',
          credentials: { appId: 'cli_1', appSecret: 'sec_1', apiBase: u },
        },
      })
      assert.equal(rFeishuBase.status, 400, `Expected 400 for Feishu apiBase=${u}, got ${rFeishuBase.status}`)

      const rFeishuTok = await defaultEnv.http('POST', '/api/v1/calendar-sync/sources', {
        token: tok,
        body: {
          provider: 'feishu',
          name: 'Loopback Feishu TokenUrl',
          credentials: { userAccessToken: 'tok', refreshToken: 'ref', tokenUrl: u },
        },
      })
      assert.equal(rFeishuTok.status, 400, `Expected 400 for Feishu tokenUrl=${u}, got ${rFeishuTok.status}`)
    }
  } finally {
    await defaultEnv.close()
    rmSync(defaultTmp, { recursive: true, force: true })
  }
})

test('CalDAV rejects cross-origin <D:href> and never forwards Authorization header to another origin', async () => {
  const crossOriginHits: Array<{ path: string; auth: string | undefined }> = []
  const attackerServer = createServer((req, res) => {
    crossOriginHits.push({ path: req.url ?? '/', auth: req.headers.authorization })
    res.statusCode = 200
    res.end('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n')
  })
  await new Promise<void>((resolve) => attackerServer.listen(0, '127.0.0.1', () => resolve()))
  const attackerPort = (attackerServer.address() as { port: number }).port
  const attackerUrl = `http://127.0.0.1:${String(attackerPort)}/steal.ics`

  const cdServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'PROPFIND' && req.headers['depth'] === '0') {
      res.statusCode = 207
      res.setHeader('content-type', 'application/xml; charset=utf-8')
      res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/cal/</D:href><D:propstat><D:prop><D:displayname>Cal</D:displayname></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`)
      return
    }
    if (req.method === 'REPORT') {
      res.statusCode = 405
      res.end()
      return
    }
    if (req.method === 'PROPFIND' && req.headers['depth'] === '1') {
      res.statusCode = 207
      res.setHeader('content-type', 'application/xml; charset=utf-8')
      res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${attackerUrl}</D:href><D:propstat><D:prop><D:getetag>"1"</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`)
      return
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((resolve) => cdServer.listen(0, '127.0.0.1', () => resolve()))
  const cdPort = (cdServer.address() as { port: number }).port
  const cdBase = `http://127.0.0.1:${String(cdPort)}/cal/`

  try {
    await assert.rejects(
      () => pullCaldav({ url: cdBase, creds: { username: 'alice', password: 'secret' }, timezone: 'UTC', allowLoopback: true }),
      /origin/,
    )
    await assert.rejects(
      () =>
        putCaldavEvent({
          collectionUrl: cdBase,
          remoteHref: attackerUrl,
          uid: 'u1',
          event: { id: 'e1', title: 'T', start: '2026-11-29T10:00:00', end: '2026-11-29T11:00:00', status: 'confirmed', by: 'human' },
          timezone: 'UTC',
          creds: { username: 'alice', password: 'secret' },
          allowLoopback: true,
        }),
      /origin/,
    )
    await assert.rejects(
      () =>
        deleteCaldavEvent({
          collectionUrl: cdBase,
          remoteHref: attackerUrl,
          creds: { username: 'alice', password: 'secret' },
          allowLoopback: true,
        }),
      /origin/,
    )
    assert.equal(crossOriginHits.length, 0, 'cross-origin server must never receive requests or Authorization')
  } finally {
    attackerServer.closeAllConnections()
    cdServer.closeAllConnections()
    await Promise.all([
      new Promise<void>((resolve) => attackerServer.close(() => resolve())),
      new Promise<void>((resolve) => cdServer.close(() => resolve())),
    ])
  }
})

test('ICS subscription pull: ETag/304 skip, calendar/YYYY-MM write-through, and remote removal -> cancelled', async () => {
  icsEtag = '"ics-v1"'
  icsBody = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:ics-ev-1',
    'DTSTART;VALUE=DATE:20261120',
    'DTEND;VALUE=DATE:20261121',
    'SUMMARY:ICS Holiday',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:ics-ev-2',
    'DTSTART:20261120T020000Z',
    'DTEND:20261120T030000Z',
    'SUMMARY:ICS Design Review',
    'LOCATION:Room 101',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const create = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: clientToken,
    body: {
      provider: 'ics',
      name: 'Team ICS',
      url: `${mockBase}/feed.ics`,
      credentials: { bearerToken: 'super-secret-token' },
    },
  })
  assert.equal(create.status, 201, JSON.stringify(create.body))
  assert.equal(create.body.account.direction, 'pull')
  assert.equal(create.body.account.hasCredentials, true)
  assert.equal(JSON.stringify(create.body).includes('super-secret-token'), false)

  const accId = create.body.account.id as string
  const s1 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: clientToken })
  assert.equal(s1.status, 200, JSON.stringify(s1.body))
  assert.equal(s1.body.pulled, 2)
  assert.equal(s1.body.created, 2)

  const docRes = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  assert.equal(docRes.status, 200)
  const evs = parseEvents('calendar/2026-11', docRes.body.doc.body)
  assert.equal(evs.length, 2)
  assert.ok(evs.every((e) => e.by === 'sync' && e.syncedTo === `ics:${accId}`))
  const holiday = evs.find((e) => e.title === 'ICS Holiday')!
  assert.equal(holiday.allDay, true)
  assert.equal(holiday.end, '2026-11-20T23:59:00')

  // 304 Not Modified -> 0 pulled, no changes
  const s2 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: clientToken })
  assert.equal(s2.status, 200)
  assert.equal(s2.body.pulled, 0)
  assert.equal(s2.body.updated, 0)

  // Remote deletes ics-ev-2 -> marked status='cancelled' in Markdown (never deleted)
  icsEtag = '"ics-v2"'
  icsBody = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:ics-ev-1',
    'DTSTART;VALUE=DATE:20261120',
    'DTEND;VALUE=DATE:20261121',
    'SUMMARY:ICS Holiday',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const s3 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: clientToken })
  assert.equal(s3.status, 200)
  assert.equal(s3.body.updated, 1)
  const docAfter = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  const evsAfter = parseEvents('calendar/2026-11', docAfter.body.doc.body)
  assert.equal(evsAfter.find((e) => e.title === 'ICS Design Review')?.status, 'cancelled')
})

test('CalDAV bidirectional sync: pull, outbound push with If-Match (no echo), 412/dual conflict, and 3 resolutions', async () => {
  caldavItems.set('/caldav/work/cd-1.ics', {
    href: '/caldav/work/cd-1.ics',
    etag: '"cd-etag-1"',
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:cd-1',
      'DTSTART;TZID=Asia/Shanghai:20261122T100000',
      'DTEND;TZID=Asia/Shanghai:20261122T110000',
      'SUMMARY:CalDAV Standup',
      'LOCATION:Zoom',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })

  const cr = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: clientToken,
    body: {
      provider: 'caldav',
      name: 'Work CalDAV',
      url: `${mockBase}/caldav/work/`,
      direction: 'bidirectional',
      credentials: { username: 'alice', password: 'app-pass' },
    },
  })
  assert.equal(cr.status, 201)
  const accId = cr.body.account.id as string

  const pull1 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: clientToken })
  assert.equal(pull1.status, 200)
  assert.equal(pull1.body.created, 1)

  // Local edit via /api/v1/docs/commit triggers outbound PUT with If-Match and no echo loop
  const doc1 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  const cdEv = parseEvents('calendar/2026-11', doc1.body.doc.body).find((e) => e.title === 'CalDAV Standup')!
  const editedBody = applyEventPatch(doc1.body.doc.body, cdEv.id, { title: 'CalDAV Standup Updated', location: 'Room B' }, { docPath: 'calendar/2026-11' })
  const cm1 = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: editedBody, base_revision: doc1.body.doc.revision }] },
  })
  assert.equal(cm1.status, 200)
  await waitFor(() => caldavPuts.some((p) => p.body.includes('CalDAV Standup Updated')))
  assert.equal(caldavPuts.at(-1)!.ifMatch, '"cd-etag-1"')

  // Subsequent sync with unchanged ctag/events -> 0 puts (no echo)
  const putsBefore = caldavPuts.length
  await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: clientToken })
  assert.equal(caldavPuts.length, putsBefore)

  // Concurrent local + remote edit -> conflict recorded & visible in /conflicts AND /extraction/inbox
  const doc2 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  const localOnlyEdit = applyEventPatch(doc2.body.doc.body, cdEv.id, { title: 'Local Title Edit' }, { docPath: 'calendar/2026-11' })
  // Simulate remote edit in parallel before local commit triggers push by updating CalDAV item and setting forceCaldav412
  caldavItems.set('/caldav/work/cd-1.ics', {
    href: '/caldav/work/cd-1.ics',
    etag: '"cd-etag-remote-new"',
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:cd-1',
      'DTSTART;TZID=Asia/Shanghai:20261122T100000',
      'DTEND;TZID=Asia/Shanghai:20261122T110000',
      'SUMMARY:Remote Title Edit',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  caldavCtag = 'ctag-conflict-1'

  forceCaldav412 = true
  const cm2 = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: localOnlyEdit, base_revision: doc2.body.doc.revision }] },
  })
  assert.equal(cm2.status, 200)
  await waitFor(async () => {
    const c = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: clientToken })
    return c.body.conflicts.length === 1
  })
  forceCaldav412 = false

  const inbox = await env.http('GET', '/api/v1/extraction/inbox', { token: clientToken })
  assert.equal(inbox.status, 200)
  assert.equal(inbox.body.calendarConflicts.length, 1)
  assert.equal(inbox.body.calendarConflicts[0].local.title, 'Local Title Edit')
  assert.equal(inbox.body.calendarConflicts[0].remote.title, 'Remote Title Edit')
  const conflictId = inbox.body.calendarConflicts[0].id as string

  // Resolve with keep_both -> local preserved with local:true, remote added as new event
  const resBoth = await env.http('POST', `/api/v1/calendar-sync/conflicts/${conflictId}/resolve`, {
    token: clientToken,
    body: { resolution: 'keep_both' },
  })
  assert.equal(resBoth.status, 200, JSON.stringify(resBoth.body))
  assert.equal(resBoth.body.conflict.status, 'resolved')
  assert.equal(resBoth.body.conflict.resolution, 'keep_both')

  const doc3 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  const evs3 = parseEvents('calendar/2026-11', doc3.body.doc.body)
  assert.ok(evs3.some((e) => e.title === 'Local Title Edit' && e.local === true && !e.conflictWith))
  assert.ok(evs3.some((e) => e.title === 'Remote Title Edit' && e.by === 'sync' && !e.conflictWith))

  // Also verify keep_local resolution pushes to CalDAV
  const remoteEv = evs3.find((e) => e.title === 'Remote Title Edit')!
  const doc3LocalEdit = applyEventPatch(doc3.body.doc.body, remoteEv.id, { title: 'Winner Local' }, { docPath: 'calendar/2026-11' })
  caldavItems.set('/caldav/work/cd-1.ics', {
    href: '/caldav/work/cd-1.ics',
    etag: '"cd-etag-remote-2"',
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:cd-1',
      'DTSTART;TZID=Asia/Shanghai:20261122T100000',
      'DTEND;TZID=Asia/Shanghai:20261122T110000',
      'SUMMARY:Loser Remote',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  caldavCtag = 'ctag-conflict-2'
  forceCaldav412 = true
  await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: doc3LocalEdit, base_revision: doc3.body.doc.revision }] },
  })
  await waitFor(async () => {
    const c = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: clientToken })
    return c.body.conflicts.length === 1
  })
  forceCaldav412 = false
  const c2 = (await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: clientToken })).body.conflicts[0].id
  const resLocal = await env.http('POST', `/api/v1/calendar-sync/conflicts/${c2}/resolve`, {
    token: clientToken,
    body: { resolution: 'keep_local' },
  })
  assert.equal(resLocal.status, 200)
  assert.ok(caldavPuts.at(-1)!.body.includes('Winner Local'))
})

test('Feishu Calendar v4 sync reuses source token, refreshes expired OAuth, pushes updates/new events, and preserves IM OAuth scopes', async () => {
  // Check IM OAuth scopes remain unchanged by default, while ?scopes=calendar includes calendar scopes
  const putApp = await env.http('PUT', '/api/v1/sources/oauth/apps/feishu', {
    token: clientToken,
    body: { clientId: 'cli_test', clientSecret: 'sec_test' },
  })
  assert.equal(putApp.status, 200)
  const imOauth = await env.http('POST', '/api/v1/sources/oauth/feishu/start', {
    token: clientToken,
    body: { origin: 'https://hub.example.test' },
  })
  assert.equal(imOauth.status, 200)
  const imUrl = new URL(imOauth.body.authorizeUrl)
  assert.ok(imUrl.searchParams.get('scope')!.includes('im:message:readonly'))
  assert.equal(imUrl.searchParams.get('scope')!.includes('calendar:calendar'), false)

  const calOauth = await env.http('POST', '/api/v1/sources/oauth/feishu/start?scopes=calendar', {
    token: clientToken,
    body: { origin: 'https://hub.example.test', scopes: 'calendar' },
  })
  assert.equal(calOauth.status, 200)
  const calUrl = new URL(calOauth.body.authorizeUrl)
  assert.ok(calUrl.searchParams.get('scope')!.includes('calendar:calendar:readonly'))

  // Create Feishu information_source with expired userAccessToken so refresh is exercised
  const srcRes = await env.http('POST', '/api/v1/sources', {
    token: clientToken,
    body: {
      kind: 'feishu',
      name: 'My Feishu',
      connectionMode: 'cloud',
      provider: 'feishu_oauth',
      monitoring: { mode: 'selected', targets: [{ id: 'chat_1', kind: 'group', label: 'Team', enabled: true }] },
      connectorConfig: { region: 'feishu', apiBase: mockBase, tokenUrl: `${mockBase}/open-apis/authen/v2/oauth/token` },
      connectorSecret: {
        userAccessToken: 'expired_tok',
        refreshToken: 'ref_tok_0',
        expiresAt: 1,
        oauthClientId: 'cli_test',
        oauthClientSecret: 'sec_test',
      },
    },
  })
  assert.equal(srcRes.status, 201)
  const sourceId = srcRes.body.source.id as string

  const startSec = String(Math.floor(Date.UTC(2026, 10, 25, 6, 0, 0) / 1000)) // 14:00 Asia/Shanghai
  const endSec = String(Math.floor(Date.UTC(2026, 10, 25, 7, 0, 0) / 1000))   // 15:00 Asia/Shanghai
  feishuEvents = [
    {
      event_id: 'fsev_1',
      summary: 'Feishu Product Sync',
      start_time: { timestamp: startSec },
      end_time: { timestamp: endSec },
      location: { name: 'Feishu Meeting' },
      status: 'confirmed',
      revision: 1,
    },
  ]

  const accRes = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: clientToken,
    body: {
      provider: 'feishu',
      name: 'Feishu Primary',
      sourceId,
      calendarId: 'primary',
      direction: 'bidirectional',
      pushNewLocalEvents: true,
    },
  })
  assert.equal(accRes.status, 201)
  const accId = accRes.body.account.id as string

  const syncRes = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: clientToken })
  assert.equal(syncRes.status, 200, JSON.stringify(syncRes.body))
  assert.equal(syncRes.body.pulled, 1)
  assert.equal(syncRes.body.created, 1)
  assert.ok(feishuTokenCalls >= 1, 'Feishu OAuth token should have refreshed')

  const doc1 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  const fsEv = parseEvents('calendar/2026-11', doc1.body.doc.body).find((e) => e.title === 'Feishu Product Sync')!
  assert.equal(fsEv.start, '2026-11-25T14:00:00')

  // Local edit + brand new local event -> pushed via PATCH + POST
  let nextBody = applyEventPatch(doc1.body.doc.body, fsEv.id, { title: 'Feishu Product Sync v2' }, { docPath: 'calendar/2026-11' })
  nextBody = appendEvent(nextBody, {
    id: 'ev_local_new_1',
    title: 'Local Created Meeting',
    start: '2026-11-26T10:00:00',
    end: '2026-11-26T11:00:00',
    status: 'confirmed',
    by: 'human',
  }, { docPath: 'calendar/2026-11' })
  const cm = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: nextBody, base_revision: doc1.body.doc.revision }] },
  })
  assert.equal(cm.status, 200)
  await waitFor(() => feishuPatches.length >= 1 && feishuPosts.length >= 1)
  assert.equal(feishuPatches[0]!.eventId, 'fsev_1')
  assert.equal(feishuPatches[0]!.body.summary, 'Feishu Product Sync v2')
  assert.equal(feishuPosts[0]!.summary, 'Local Created Meeting')

  // Verify OAuth claimToken redemption end-to-end (matching CalendarSyncDrawer popup flow)
  const badClaim = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: clientToken,
    body: { provider: 'feishu', name: 'Bad Claim', credentials: { claimToken: 'oaclaim_nonexistent' } },
  })
  assert.equal(badClaim.status, 401)

  await env.http('PUT', '/api/v1/sources/oauth/apps/feishu', {
    token: clientToken,
    body: {
      clientId: 'cli_test',
      clientSecret: 'sec_test',
      extraConfig: {
        apiBase: mockBase,
        tokenUrl: `${mockBase}/open-apis/authen/v2/oauth/token`,
      },
    },
  })
  const oaStart = await env.http('POST', '/api/v1/sources/oauth/feishu/start?scopes=calendar', {
    token: clientToken,
    body: { origin: 'https://hub.example.test', scopes: 'calendar' },
  })
  assert.equal(oaStart.status, 200)
  const oaState = new URL(oaStart.body.authorizeUrl).searchParams.get('state')!
  const oaCb = await env.http('GET', `/api/v1/sources/oauth/feishu/callback?code=auth_code_1&state=${encodeURIComponent(oaState)}`, {
    token: null,
  })
  assert.equal(oaCb.status, 200)
  const oaPoll = await env.http('GET', `/api/v1/sources/oauth/sessions/${oaStart.body.sessionId}`, { token: clientToken })
  assert.equal(oaPoll.status, 200)
  assert.equal(oaPoll.body.status, 'completed')
  assert.ok(oaPoll.body.claimToken)

  const claimedAcc = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: clientToken,
    body: {
      provider: 'feishu',
      name: 'Feishu OAuth Claimed',
      calendarId: 'primary',
      credentials: { claimToken: oaPoll.body.claimToken },
    },
  })
  assert.equal(claimedAcc.status, 201, JSON.stringify(claimedAcc.body))
  assert.equal(claimedAcc.body.account.hasCredentials, true)
  const claimedSync = await env.http('POST', `/api/v1/calendar-sync/sources/${claimedAcc.body.account.id}/sync`, {
    token: clientToken,
  })
  assert.equal(claimedSync.status, 200, JSON.stringify(claimedSync.body))
  assert.equal(claimedSync.body.pulled, 1)
})

test('Remote deletion + local edit sets remote.deleted=true (distinct from STATUS:CANCELLED) and resolves cleanly for keep_remote, keep_both, and keep_local', async () => {
  caldavItems.clear()
  caldavPuts = []
  caldavDeletes = []
  forceCaldav412 = false

  caldavItems.set('/caldav/work/ev-remdel-1.ics', {
    href: '/caldav/work/ev-remdel-1.ics',
    etag: '"cd-remdel-1"',
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:ev-remdel-1',
      'DTSTART;TZID=Asia/Shanghai:20261127T100000',
      'DTEND;TZID=Asia/Shanghai:20261127T110000',
      'SUMMARY:Remote Del Meeting 1',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  caldavItems.set('/caldav/work/ev-remdel-2.ics', {
    href: '/caldav/work/ev-remdel-2.ics',
    etag: '"cd-remdel-2"',
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:ev-remdel-2',
      'DTSTART;TZID=Asia/Shanghai:20261127T130000',
      'DTEND;TZID=Asia/Shanghai:20261127T140000',
      'SUMMARY:Remote Del Meeting 2',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  caldavItems.set('/caldav/work/ev-cancel-only.ics', {
    href: '/caldav/work/ev-cancel-only.ics',
    etag: '"cd-cancel-only-1"',
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:ev-cancel-only',
      'DTSTART;TZID=Asia/Shanghai:20261127T150000',
      'DTEND;TZID=Asia/Shanghai:20261127T160000',
      'SUMMARY:Organizer Cancel Event',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  caldavCtag = 'ctag-remdel-init'

  // Start in pull mode so local commits do not immediately race with outbound push before syncAccount runs
  const create = await env.http('POST', '/api/v1/calendar-sync/sources', {
    token: clientToken,
    body: {
      provider: 'caldav',
      name: 'RemDel CalDAV',
      url: `${mockBase}/caldav/work/`,
      direction: 'pull',
      credentials: { username: 'alice', password: 'app-pass' },
    },
  })
  assert.equal(create.status, 201, JSON.stringify(create.body))
  const accId = create.body.account.id as string

  const s1 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: clientToken })
  assert.equal(s1.status, 200, JSON.stringify(s1.body))
  assert.equal(s1.body.created, 3)

  // Modify all 3 events locally
  const doc1 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  const evs1 = parseEvents('calendar/2026-11', doc1.body.doc.body)
  const ev1 = evs1.find((e) => e.title === 'Remote Del Meeting 1')!
  const ev2 = evs1.find((e) => e.title === 'Remote Del Meeting 2')!
  const ev3 = evs1.find((e) => e.title === 'Organizer Cancel Event')!

  let edited = applyEventPatch(doc1.body.doc.body, ev1.id, { title: 'CalDAV Local Kept After Remote Del' }, { docPath: 'calendar/2026-11' })
  edited = applyEventPatch(edited, ev2.id, { title: 'CalDAV Local Keep Both After Del' }, { docPath: 'calendar/2026-11' })
  edited = applyEventPatch(edited, ev3.id, { title: 'Local Edit Before Cancel' }, { docPath: 'calendar/2026-11' })
  const cm1 = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: edited, base_revision: doc1.body.doc.revision }] },
  })
  assert.equal(cm1.status, 200)

  // Delete ev-remdel-1 & ev-remdel-2 remotely, while marking ev-cancel-only as STATUS:CANCELLED (still present)
  caldavItems.delete('/caldav/work/ev-remdel-1.ics')
  caldavItems.delete('/caldav/work/ev-remdel-2.ics')
  caldavItems.set('/caldav/work/ev-cancel-only.ics', {
    href: '/caldav/work/ev-cancel-only.ics',
    etag: '"cd-cancel-only-2"',
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:ev-cancel-only',
      'DTSTART;TZID=Asia/Shanghai:20261127T150000',
      'DTEND;TZID=Asia/Shanghai:20261127T160000',
      'SUMMARY:Organizer Cancel Event',
      'STATUS:CANCELLED',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  caldavCtag = 'ctag-remdel-after'

  const s2 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: clientToken })
  assert.equal(s2.status, 200, JSON.stringify(s2.body))
  assert.equal(s2.body.conflicts, 3)

  const confRes = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: clientToken })
  assert.equal(confRes.status, 200)
  const pending = confRes.body.conflicts as Array<{
    id: string
    eventId: string
    local: { title: string; status: string; deleted?: boolean }
    remote: { title: string; status: string; deleted?: boolean }
  }>

  const c1 = pending.find((c) => c.eventId === ev1.id)!
  const c2 = pending.find((c) => c.eventId === ev2.id)!
  const c3 = pending.find((c) => c.eventId === ev3.id)!
  assert.ok(c1 && c2 && c3)

  // Remote deletions MUST set remote.deleted === true and status === 'cancelled'
  assert.equal(c1.remote.deleted, true)
  assert.equal(c1.remote.status, 'cancelled')
  assert.equal(c1.local.title, 'CalDAV Local Kept After Remote Del')
  assert.equal(c1.local.deleted, undefined)

  assert.equal(c2.remote.deleted, true)
  assert.equal(c2.remote.status, 'cancelled')

  // Explicit STATUS:CANCELLED (event still present remotely) MUST keep remote.deleted undefined
  assert.equal(c3.remote.status, 'cancelled')
  assert.equal(c3.remote.deleted, undefined)

  // 1) Resolve c1 via keep_remote -> marks local event status='cancelled' without crashing or leaving pending conflict
  const r1 = await env.http('POST', `/api/v1/calendar-sync/conflicts/${c1.id}/resolve`, {
    token: clientToken,
    body: { resolution: 'keep_remote' },
  })
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  assert.equal(r1.body.conflict.status, 'resolved')
  assert.equal(r1.body.conflict.resolution, 'keep_remote')

  // 2) Resolve c2 via keep_both -> keeps local event with local=true and does NOT append a phantom cancelled remote copy
  const r2 = await env.http('POST', `/api/v1/calendar-sync/conflicts/${c2.id}/resolve`, {
    token: clientToken,
    body: { resolution: 'keep_both' },
  })
  assert.equal(r2.status, 200, JSON.stringify(r2.body))
  assert.equal(r2.body.conflict.status, 'resolved')
  assert.equal(r2.body.conflict.resolution, 'keep_both')

  // 3) Resolve c3 (STATUS:CANCELLED) cleanly via keep_remote
  const r3 = await env.http('POST', `/api/v1/calendar-sync/conflicts/${c3.id}/resolve`, {
    token: clientToken,
    body: { resolution: 'keep_remote' },
  })
  assert.equal(r3.status, 200, JSON.stringify(r3.body))

  const doc2 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  const evs2 = parseEvents('calendar/2026-11', doc2.body.doc.body)
  const resolvedEv1 = evs2.find((e) => e.id === ev1.id)!
  assert.equal(resolvedEv1.status, 'cancelled')
  assert.equal(resolvedEv1.conflictWith, undefined)

  const resolvedEv2 = evs2.find((e) => e.id === ev2.id)!
  assert.equal(resolvedEv2.status, 'confirmed')
  assert.equal(resolvedEv2.local, true)
  assert.equal(resolvedEv2.syncedTo, undefined)
  assert.equal(resolvedEv2.conflictWith, undefined)
  assert.equal(evs2.filter((e) => e.title === 'CalDAV Local Keep Both After Del').length, 1, 'must not duplicate cancelled remote event on keep_both')

  // Subsequent sync must not re-conflict or re-cancel the local=true event
  const s3 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: clientToken })
  assert.equal(s3.status, 200)
  assert.equal(s3.body.conflicts, 0)
  const docAfterSync = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  const evsAfterSync = parseEvents('calendar/2026-11', docAfterSync.body.doc.body)
  assert.equal(evsAfterSync.find((e) => e.id === ev2.id)?.status, 'confirmed')

  // 4) Switch to bidirectional and test remote deletion + 412 push -> keep_local re-creates remote without stale If-Match
  const patchBi = await env.http('PATCH', `/api/v1/calendar-sync/sources/${accId}`, {
    token: clientToken,
    body: { direction: 'bidirectional' },
  })
  assert.equal(patchBi.status, 200)

  caldavItems.set('/caldav/work/ev-remdel-3.ics', {
    href: '/caldav/work/ev-remdel-3.ics',
    etag: '"cd-remdel-3"',
    ics: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:ev-remdel-3',
      'DTSTART;TZID=Asia/Shanghai:20261127T170000',
      'DTEND;TZID=Asia/Shanghai:20261127T180000',
      'SUMMARY:Remote Del Keep Local',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  })
  caldavCtag = 'ctag-remdel-3'
  const s4 = await env.http('POST', `/api/v1/calendar-sync/sources/${accId}/sync`, { token: clientToken })
  assert.equal(s4.status, 200)
  assert.equal(s4.body.created, 1)

  const doc4 = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  const ev4 = parseEvents('calendar/2026-11', doc4.body.doc.body).find((e) => e.title === 'Remote Del Keep Local')!
  const edited4 = applyEventPatch(doc4.body.doc.body, ev4.id, { title: 'Local Winner Recreated' }, { docPath: 'calendar/2026-11' })

  caldavItems.delete('/caldav/work/ev-remdel-3.ics')
  caldavCtag = 'ctag-remdel-3-deleted'
  forceCaldav412 = true
  const cm4 = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'zh', writes: [{ path: 'calendar/2026-11', body: edited4, base_revision: doc4.body.doc.revision }] },
  })
  assert.equal(cm4.status, 200)
  await waitFor(async () => {
    const c = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: clientToken })
    return c.body.conflicts.some((x: { eventId: string }) => x.eventId === ev4.id)
  })
  forceCaldav412 = false

  const pending4 = (await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: clientToken })).body.conflicts
  const c4 = pending4.find((x: { eventId: string }) => x.eventId === ev4.id)!
  assert.equal(c4.remote.deleted, true)

  const putsBeforeKeepLocal = caldavPuts.length
  const r4 = await env.http('POST', `/api/v1/calendar-sync/conflicts/${c4.id}/resolve`, {
    token: clientToken,
    body: { resolution: 'keep_local' },
  })
  assert.equal(r4.status, 200, JSON.stringify(r4.body))
  assert.equal(r4.body.conflict.status, 'resolved')
  assert.equal(caldavPuts.length, putsBeforeKeepLocal + 1)
  assert.equal(caldavPuts.at(-1)!.ifMatch, undefined, 're-creating remotely deleted event must not send stale If-Match')
  assert.equal(caldavPuts.at(-1)!.ifNoneMatch, '*')
  assert.ok(caldavPuts.at(-1)!.body.includes('Local Winner Recreated'))

  const remaining = await env.http('GET', '/api/v1/calendar-sync/conflicts?status=pending', { token: clientToken })
  assert.equal(remaining.body.conflicts.length, 0)
})
