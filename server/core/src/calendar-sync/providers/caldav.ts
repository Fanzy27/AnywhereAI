/**
 * Pure-TS CalDAV provider (RFC 4791 / RFC 6578): PROPFIND discovery, REPORT calendar-query / sync-collection + GET fallback,
 * PUT with If-Match/If-None-Match, DELETE with If-Match, and 412 Precondition Failed conflict detection. Own work.
 */
import { parseIcs, serializeIcsEvent, type CalEvent, type IcsEvent } from '@anywhereai/docs'
import { ProtocolError } from '@anywhereai/protocol'
import { normalizeCalendarUrl, safeCalendarFetch, type CalendarUrlOpts } from '../http-guard.ts'

export interface CaldavCredentials {
  username?: string
  password?: string
  bearerToken?: string
}

export class CaldavPreconditionError extends Error {
  constructor(message = 'CalDAV 412 Precondition Failed') {
    super(message)
    this.name = 'CaldavPreconditionError'
  }
}

export interface CaldavResource {
  href: string
  etag: string | null
  rawUids: string[]
  events: IcsEvent[]
}

export type PullCaldavResult =
  | { unchanged: true; ctag: string | null; syncToken: string | null }
  | {
      unchanged: false
      ctag: string | null
      syncToken: string | null
      syncMode: 'incremental' | 'time-range' | 'full'
      expandWindow: { startDay: string; endDay: string }
      resources: CaldavResource[]
      deletedHrefs: string[]
    }

const pad2 = (n: number) => String(n).padStart(2, '0')

function dayInTz(epochMs: number, tz: string): string {
  const d = new Date(epochMs)
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d)
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '01'
    return `${get('year')}-${get('month')}-${get('day')}`
  } catch {
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
  }
}

function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number)
  const dt = new Date(Date.UTC(y!, m! - 1, d! + delta))
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`
}

function authHeader(creds?: CaldavCredentials): Record<string, string> {
  if (!creds) return {}
  if (creds.bearerToken) return { authorization: `Bearer ${creds.bearerToken}` }
  if (creds.username !== undefined && creds.password !== undefined) {
    return { authorization: `Basic ${Buffer.from(`${creds.username}:${creds.password}`, 'utf8').toString('base64')}` }
  }
  return {}
}

function escapeXmlText(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function safeFromCodePoint(cp: number): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return ''
  try {
    return String.fromCodePoint(cp)
  } catch {
    return ''
  }
}

function decodeXmlSegment(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => safeFromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => safeFromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&')
}

function decodeXmlEntities(s: string): string {
  const cdataRe = /<!\[CDATA\[([\s\S]*?)\]\]>/g
  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = cdataRe.exec(s)) !== null) {
    if (m.index > last) out += decodeXmlSegment(s.slice(last, m.index))
    out += m[1] ?? ''
    last = m.index + m[0].length
  }
  if (last < s.length) out += decodeXmlSegment(s.slice(last))
  return out
}

function extractTagBlocks(xml: string, localName: string): string[] {
  // Match non-self-closing opening tag (even with attributes containing quotes) and its closing tag.
  const re = new RegExp(
    `<(?:[A-Za-z0-9_.-]+:)?${localName}(?:\\s(?:[^>"']|"[^"]*"|'[^']*')*)?(?<!/)>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${localName}\\s*>`,
    'gi',
  )
  const out: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) out.push(m[1] ?? '')
  return out
}

function extractFirstTag(xml: string, localName: string): string | null {
  const blocks = extractTagBlocks(xml, localName)
  if (blocks.length === 0) return null
  return decodeXmlEntities(blocks[0]!).trim()
}

function parseHttpStatusCode(statusStr: string | null): number | null {
  if (!statusStr) return null
  const m = /\s(\d{3})(?:\s|$)/.exec(statusStr)
  return m ? Number(m[1]) : null
}

function normalizeEtag(etag: string | null | undefined): string | null {
  if (!etag) return null
  const t = etag.trim()
  return t || null
}

function resolveHref(baseUrl: string, href: string): string {
  try {
    return new URL(href, baseUrl).toString()
  } catch {
    return href
  }
}

function assertSameOriginHref(baseUrl: string, targetUrl: string): URL {
  const base = new URL(normalizeCalendarUrl(baseUrl))
  let target: URL
  try {
    target = new URL(normalizeCalendarUrl(targetUrl))
  } catch {
    throw new ProtocolError('E_VALIDATION', 'invalid CalDAV resource href')
  }
  if (target.origin !== base.origin) {
    throw new ProtocolError('E_VALIDATION', 'CalDAV resource href must match collection origin')
  }
  return target
}

function formatUtcRangeStamp(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
}

interface ParsedResponseBlock {
  href: string
  status: number
  etag: string | null
  calendarData: string | null
  getctag: string | null
  syncToken: string | null
  displayName: string | null
  isCollection: boolean
}

function parseMultistatus(xml: string): { responses: ParsedResponseBlock[]; syncToken: string | null } {
  const responseRe =
    /<(?:[A-Za-z0-9_.-]+:)?response(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?(?<!\/)>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?response\s*>/gi
  const propstatRe =
    /<(?:[A-Za-z0-9_.-]+:)?propstat(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?(?<!\/)>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?propstat\s*>/gi

  const withoutResponses = xml.replace(responseRe, '')
  const topSyncToken = extractFirstTag(withoutResponses, 'sync-token') || null

  const blocks = extractTagBlocks(xml, 'response')
  const responses: ParsedResponseBlock[] = []
  for (const blk of blocks) {
    const href = extractFirstTag(blk, 'href') ?? ''
    const propstats = extractTagBlocks(blk, 'propstat')
    const outsidePropstat = blk.replace(propstatRe, '')
    const directStatus = parseHttpStatusCode(extractFirstTag(outsidePropstat, 'status'))

    let etag: string | null = null
    let calendarData: string | null = null
    let getctag: string | null = null
    let syncToken: string | null = null
    let displayName: string | null = null
    let isCollection = false
    let hasOkPropstat = false
    let firstPropstatStatus: number | null = null

    if (propstats.length > 0) {
      for (const ps of propstats) {
        const psStatus = parseHttpStatusCode(extractFirstTag(ps, 'status')) ?? 200
        if (firstPropstatStatus === null) firstPropstatStatus = psStatus
        if (psStatus >= 200 && psStatus < 300) {
          hasOkPropstat = true
          if (etag === null) etag = normalizeEtag(extractFirstTag(ps, 'getetag'))
          if (calendarData === null) calendarData = extractFirstTag(ps, 'calendar-data')
          if (getctag === null) getctag = extractFirstTag(ps, 'getctag') || null
          if (syncToken === null) syncToken = extractFirstTag(ps, 'sync-token') || null
          if (displayName === null) displayName = extractFirstTag(ps, 'displayname')
          if (!isCollection) {
            const rt = extractTagBlocks(ps, 'resourcetype')[0]
            if (rt && /<(?:[A-Za-z0-9_.-]+:)?collection(?:\s|\/|>)/i.test(rt)) isCollection = true
          }
        }
      }
    } else {
      etag = normalizeEtag(extractFirstTag(blk, 'getetag'))
      calendarData = extractFirstTag(blk, 'calendar-data')
      getctag = extractFirstTag(blk, 'getctag') || null
      syncToken = extractFirstTag(blk, 'sync-token') || null
      displayName = extractFirstTag(blk, 'displayname')
    }

    const status = directStatus ?? (hasOkPropstat ? 200 : (firstPropstatStatus ?? 200))
    responses.push({ href, status, etag, calendarData, getctag, syncToken, displayName, isCollection })
  }
  return { responses, syncToken: topSyncToken }
}

export async function discoverCaldav(opts: {
  url: string
  creds?: CaldavCredentials
  signal?: AbortSignal
  fetchFn?: typeof fetch
} & CalendarUrlOpts): Promise<{ displayName: string | null; ctag: string | null; syncToken: string | null }> {
  const body = `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:CS="http://calendarserver.org/ns/">
  <D:prop>
    <D:displayname/>
    <CS:getctag/>
    <D:sync-token/>
  </D:prop>
</D:propfind>`
  const res = await safeCalendarFetch(opts.url, {
    method: 'PROPFIND',
    headers: {
      'content-type': 'application/xml; charset=utf-8',
      depth: '0',
      ...authHeader(opts.creds),
    },
    body,
    maxBytes: 2 * 1024 * 1024,
    allowInsecureHttp: opts.allowInsecureHttp,
    allowPrivate: opts.allowPrivate,
    allowLoopback: opts.allowLoopback,
    signal: opts.signal,
    fetchFn: opts.fetchFn,
  })
  if (res.status === 401 || res.status === 403) {
    throw new ProtocolError('E_CONNECTOR_AUTH', `CalDAV authentication failed (HTTP ${String(res.status)})`)
  }
  if (res.status !== 207 && (res.status < 200 || res.status >= 300)) {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `CalDAV PROPFIND failed (HTTP ${String(res.status)})`)
  }
  const parsed = parseMultistatus(res.text)
  const first = parsed.responses[0]
  return {
    displayName: first?.displayName ?? null,
    ctag: first?.getctag ?? null,
    syncToken: first?.syncToken ?? parsed.syncToken ?? null,
  }
}

export async function pullCaldav(opts: {
  url: string
  creds?: CaldavCredentials
  ctag?: string | null
  syncToken?: string | null
  timezone: string
  signal?: AbortSignal
  fetchFn?: typeof fetch
  now?: number
} & CalendarUrlOpts): Promise<PullCaldavResult> {
  const now = opts.now ?? Date.now()
  const meta = await discoverCaldav({
    url: opts.url,
    creds: opts.creds,
    allowInsecureHttp: opts.allowInsecureHttp,
    allowPrivate: opts.allowPrivate,
    allowLoopback: opts.allowLoopback,
    signal: opts.signal,
    fetchFn: opts.fetchFn,
  })

  if (meta.ctag && opts.ctag && meta.ctag === opts.ctag) {
    return { unchanged: true, ctag: meta.ctag, syncToken: meta.syncToken ?? opts.syncToken ?? null }
  }
  if (!meta.ctag && meta.syncToken && opts.syncToken && meta.syncToken === opts.syncToken) {
    return { unchanged: true, ctag: null, syncToken: meta.syncToken }
  }

  const nowDay = dayInTz(now, opts.timezone)
  const startDay = shiftDay(nowDay, -30)
  const endDay = shiftDay(nowDay, 90)
  const startStamp = formatUtcRangeStamp(now - 30 * 86_400_000)
  const endStamp = formatUtcRangeStamp(now + 90 * 86_400_000)

  let responses: ParsedResponseBlock[] = []
  let nextSyncToken = meta.syncToken
  let syncMode: 'incremental' | 'time-range' | 'full' = 'time-range'
  let handled = false

  // RFC 6578 sync-collection incremental pull when we already hold a sync-token
  if (opts.syncToken) {
    const syncBody = `<?xml version="1.0" encoding="utf-8" ?>
<D:sync-collection xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:sync-token>${escapeXmlText(opts.syncToken)}</D:sync-token>
  <D:sync-level>1</D:sync-level>
  <D:prop>
    <D:getetag/>
    <C:calendar-data/>
  </D:prop>
</D:sync-collection>`
    const syncRes = await safeCalendarFetch(opts.url, {
      method: 'REPORT',
      headers: {
        'content-type': 'application/xml; charset=utf-8',
        ...authHeader(opts.creds),
      },
      body: syncBody,
      maxBytes: 8 * 1024 * 1024,
      allowInsecureHttp: opts.allowInsecureHttp,
      allowPrivate: opts.allowPrivate,
      allowLoopback: opts.allowLoopback,
      signal: opts.signal,
      fetchFn: opts.fetchFn,
    })
    if (syncRes.status === 401) {
      throw new ProtocolError('E_CONNECTOR_AUTH', `CalDAV sync-collection auth failed (HTTP ${String(syncRes.status)})`)
    }
    if (syncRes.status === 207 || (syncRes.status >= 200 && syncRes.status < 300)) {
      const parsed = parseMultistatus(syncRes.text)
      responses = parsed.responses
      nextSyncToken = parsed.syncToken ?? meta.syncToken ?? opts.syncToken
      syncMode = 'incremental'
      handled = true
    }
    // On 403 (DAV:valid-sync-token) / 410 (Gone) / 400 / 405 / 501 / 412, fall back to full calendar-query resync.
  }

  if (!handled) {
    const reportBody = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>
    <C:calendar-data/>
  </D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
        <C:time-range start="${startStamp}" end="${endStamp}"/>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`

    let reportRes = await safeCalendarFetch(opts.url, {
      method: 'REPORT',
      headers: {
        'content-type': 'application/xml; charset=utf-8',
        depth: '1',
        ...authHeader(opts.creds),
      },
      body: reportBody,
      maxBytes: 8 * 1024 * 1024,
      allowInsecureHttp: opts.allowInsecureHttp,
      allowPrivate: opts.allowPrivate,
      allowLoopback: opts.allowLoopback,
      signal: opts.signal,
      fetchFn: opts.fetchFn,
    })

    if (reportRes.status === 207 || (reportRes.status >= 200 && reportRes.status < 300)) {
      const parsed = parseMultistatus(reportRes.text)
      responses = parsed.responses
      if (parsed.syncToken) nextSyncToken = parsed.syncToken
      syncMode = 'time-range'
    } else if (reportRes.status === 401 || reportRes.status === 403) {
      throw new ProtocolError('E_CONNECTOR_AUTH', `CalDAV REPORT auth failed (HTTP ${String(reportRes.status)})`)
    } else {
      // Fallback: PROPFIND Depth 1 listing resources
      const pfBody = `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:">
  <D:prop><D:getetag/><D:resourcetype/></D:prop>
</D:propfind>`
      reportRes = await safeCalendarFetch(opts.url, {
        method: 'PROPFIND',
        headers: {
          'content-type': 'application/xml; charset=utf-8',
          depth: '1',
          ...authHeader(opts.creds),
        },
        body: pfBody,
        maxBytes: 4 * 1024 * 1024,
        allowInsecureHttp: opts.allowInsecureHttp,
        allowPrivate: opts.allowPrivate,
        allowLoopback: opts.allowLoopback,
        signal: opts.signal,
        fetchFn: opts.fetchFn,
      })
      if (reportRes.status === 401 || reportRes.status === 403) {
        throw new ProtocolError('E_CONNECTOR_AUTH', `CalDAV PROPFIND auth failed (HTTP ${String(reportRes.status)})`)
      }
      if (reportRes.status !== 207 && (reportRes.status < 200 || reportRes.status >= 300)) {
        throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `CalDAV sync failed (HTTP ${String(reportRes.status)})`)
      }
      responses = parseMultistatus(reportRes.text).responses
      syncMode = 'full'
    }
  }

  const baseCollectionUrl = opts.url.endsWith('/') ? opts.url : `${opts.url}/`
  const collectionPath = new URL(baseCollectionUrl).pathname.replace(/\/+$/, '')
  const resources: CaldavResource[] = []
  const deletedHrefs: string[] = []

  for (const r of responses) {
    if (!r.href) continue
    const absHref = resolveHref(baseCollectionUrl, r.href)
    const parsedHref = assertSameOriginHref(opts.url, absHref)
    const hrefPath = parsedHref.pathname.replace(/\/+$/, '')
    if (hrefPath === collectionPath) continue // skip collection self entry

    if (r.status === 404 || r.status === 410) {
      deletedHrefs.push(absHref)
      continue
    }
    if (r.isCollection) continue

    let icsText = r.calendarData
    let etag = r.etag
    if (!icsText && (r.etag !== null || /\.ics$/i.test(hrefPath))) {
      const getRes = await safeCalendarFetch(absHref, {
        method: 'GET',
        headers: { accept: 'text/calendar', ...authHeader(opts.creds) },
        maxBytes: 2 * 1024 * 1024,
        allowInsecureHttp: opts.allowInsecureHttp,
        allowPrivate: opts.allowPrivate,
        allowLoopback: opts.allowLoopback,
        signal: opts.signal,
        fetchFn: opts.fetchFn,
      })
      if (getRes.status === 404 || getRes.status === 410) {
        deletedHrefs.push(absHref)
        continue
      }
      if (getRes.status >= 200 && getRes.status < 300) {
        icsText = getRes.text
        etag = normalizeEtag(getRes.headers.get('etag')) ?? etag
      }
    }
    if (!icsText) continue

    const parsed = parseIcs(icsText, { defaultTz: opts.timezone, expandFrom: startDay, expandTo: endDay, now })
    resources.push({
      href: absHref,
      etag,
      rawUids: parsed.rawUids,
      events: parsed.events,
    })
  }

  return {
    unchanged: false,
    ctag: meta.ctag,
    syncToken: nextSyncToken,
    syncMode,
    expandWindow: { startDay, endDay },
    resources,
    deletedHrefs,
  }
}

export async function getCaldavResource(opts: {
  collectionUrl: string
  remoteHref: string
  timezone: string
  creds?: CaldavCredentials
  signal?: AbortSignal
  fetchFn?: typeof fetch
  now?: number
} & CalendarUrlOpts): Promise<({ deleted: true } | ({ deleted: false } & CaldavResource)) | null> {
  const base = opts.collectionUrl.endsWith('/') ? opts.collectionUrl : `${opts.collectionUrl}/`
  const targetUrl = resolveHref(base, opts.remoteHref)
  assertSameOriginHref(opts.collectionUrl, targetUrl)

  const res = await safeCalendarFetch(targetUrl, {
    method: 'GET',
    headers: { accept: 'text/calendar', ...authHeader(opts.creds) },
    maxBytes: 2 * 1024 * 1024,
    allowInsecureHttp: opts.allowInsecureHttp,
    allowPrivate: opts.allowPrivate,
    allowLoopback: opts.allowLoopback,
    signal: opts.signal,
    fetchFn: opts.fetchFn,
  })
  if (res.status === 404 || res.status === 410) {
    return { deleted: true }
  }
  if (res.status < 200 || res.status >= 300) return null
  const now = opts.now ?? Date.now()
  const nowDay = dayInTz(now, opts.timezone)
  const parsed = parseIcs(res.text, {
    defaultTz: opts.timezone,
    expandFrom: shiftDay(nowDay, -30),
    expandTo: shiftDay(nowDay, 90),
    now,
  })
  return {
    deleted: false,
    href: targetUrl,
    etag: normalizeEtag(res.headers.get('etag')),
    rawUids: parsed.rawUids,
    events: parsed.events,
  }
}

export async function putCaldavEvent(opts: {
  collectionUrl: string
  remoteHref?: string | null
  uid: string
  etag?: string | null
  isCreate?: boolean
  event: CalEvent
  timezone: string
  creds?: CaldavCredentials
  signal?: AbortSignal
  fetchFn?: typeof fetch
} & CalendarUrlOpts): Promise<{ href: string; etag: string | null }> {
  const base = opts.collectionUrl.endsWith('/') ? opts.collectionUrl : `${opts.collectionUrl}/`
  const targetUrl = opts.remoteHref
    ? resolveHref(base, opts.remoteHref)
    : `${base}${encodeURIComponent(opts.uid)}.ics`
  assertSameOriginHref(opts.collectionUrl, targetUrl)

  const icsBody = serializeIcsEvent(opts.event, { uid: opts.uid, tz: opts.timezone })
  const headers: Record<string, string> = {
    'content-type': 'text/calendar; charset=utf-8',
    ...authHeader(opts.creds),
  }
  if (opts.etag) headers['if-match'] = opts.etag
  else if (opts.isCreate) headers['if-none-match'] = '*'

  const res = await safeCalendarFetch(targetUrl, {
    method: 'PUT',
    headers,
    body: icsBody,
    maxBytes: 1024 * 1024,
    allowInsecureHttp: opts.allowInsecureHttp,
    allowPrivate: opts.allowPrivate,
    allowLoopback: opts.allowLoopback,
    signal: opts.signal,
    fetchFn: opts.fetchFn,
  })

  if (res.status === 412) throw new CaldavPreconditionError()
  if ((res.status === 404 || res.status === 410) && !opts.isCreate && (opts.etag || opts.remoteHref)) {
    throw new CaldavPreconditionError(`CalDAV remote resource deleted (HTTP ${String(res.status)})`)
  }
  if (res.status === 401 || res.status === 403) {
    throw new ProtocolError('E_CONNECTOR_AUTH', `CalDAV PUT auth failed (HTTP ${String(res.status)})`)
  }
  if (res.status < 200 || res.status >= 300) {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `CalDAV PUT failed (HTTP ${String(res.status)})`)
  }

  let nextEtag = normalizeEtag(res.headers.get('etag'))
  if (!nextEtag) {
    // Some CalDAV servers omit ETag on PUT 201/204; fetch HEAD/GET to capture current ETag cleanly.
    const head = await safeCalendarFetch(targetUrl, {
      method: 'HEAD',
      headers: authHeader(opts.creds),
      maxBytes: 256 * 1024,
      allowInsecureHttp: opts.allowInsecureHttp,
      allowPrivate: opts.allowPrivate,
      allowLoopback: opts.allowLoopback,
      signal: opts.signal,
      fetchFn: opts.fetchFn,
    }).catch(() => null)
    if (head && head.status >= 200 && head.status < 300) {
      nextEtag = normalizeEtag(head.headers.get('etag'))
    }
  }
  return { href: targetUrl, etag: nextEtag }
}

export async function deleteCaldavEvent(opts: {
  collectionUrl: string
  remoteHref: string
  etag?: string | null
  creds?: CaldavCredentials
  signal?: AbortSignal
  fetchFn?: typeof fetch
} & CalendarUrlOpts): Promise<void> {
  const base = opts.collectionUrl.endsWith('/') ? opts.collectionUrl : `${opts.collectionUrl}/`
  const targetUrl = resolveHref(base, opts.remoteHref)
  assertSameOriginHref(opts.collectionUrl, targetUrl)
  const headers: Record<string, string> = { ...authHeader(opts.creds) }
  if (opts.etag) headers['if-match'] = opts.etag

  const res = await safeCalendarFetch(targetUrl, {
    method: 'DELETE',
    headers,
    maxBytes: 256 * 1024,
    allowInsecureHttp: opts.allowInsecureHttp,
    allowPrivate: opts.allowPrivate,
    allowLoopback: opts.allowLoopback,
    signal: opts.signal,
    fetchFn: opts.fetchFn,
  })
  if (res.status === 412) throw new CaldavPreconditionError()
  if (res.status === 401 || res.status === 403) {
    throw new ProtocolError('E_CONNECTOR_AUTH', `CalDAV DELETE auth failed (HTTP ${String(res.status)})`)
  }
  if (res.status === 404 || res.status === 410 || (res.status >= 200 && res.status < 300)) return
  throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `CalDAV DELETE failed (HTTP ${String(res.status)})`)
}
