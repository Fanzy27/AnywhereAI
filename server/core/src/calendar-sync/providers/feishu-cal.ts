/**
 * Feishu / Lark Calendar v4 bidirectional provider.
 * Reuses `SecretVault` and `resolveFeishuToken` from `sources/connectors/feishu.ts` (including OAuth refresh write-back). Own work.
 */
import type { CalEvent } from '@anywhereai/docs'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db } from '../../db/pool.ts'
import type { SecretVault } from '../../sources/secrets.ts'
import { baseUrlOf, resolveFeishuToken } from '../../sources/connectors/feishu.ts'
import { safeCalendarFetch, validateCalendarUrl, type CalendarUrlOpts } from '../http-guard.ts'

export class FeishuPreconditionError extends Error {
  constructor(message = 'Feishu event conflict') {
    super(message)
    this.name = 'FeishuPreconditionError'
  }
}

export interface FeishuCalendarEvent {
  externalUid: string
  remoteHref: string
  remoteEtag: string | null
  title: string
  start: string
  end: string
  allDay: boolean
  status: 'confirmed' | 'pending' | 'cancelled'
  location?: string
  description?: string
}

export interface FeishuTokenContext {
  baseUrl: string
  token: string
  refreshToken: () => Promise<string>
}

const pad2 = (n: number) => String(n).padStart(2, '0')

function epochSecToLocalIso(secStr: string, tz: string): string {
  const ms = Number(secStr) * 1000
  const d = new Date(Number.isFinite(ms) ? ms : Date.now())
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
    const parts = fmt.formatToParts(d)
    const get = (k: string) => parts.find((p) => p.type === k)?.value ?? '00'
    const hh = get('hour') === '24' ? '00' : get('hour')
    return `${get('year')}-${get('month')}-${get('day')}T${hh}:${get('minute')}:00`
  } catch {
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:00`
  }
}

function addMinutesIso(iso: string, mins: number): string {
  const y = Number(iso.slice(0, 4))
  const m = Number(iso.slice(5, 7))
  const d = Number(iso.slice(8, 10))
  const hh = Number(iso.slice(11, 13))
  const mm = Number(iso.slice(14, 16))
  const dt = new Date(Date.UTC(y, m - 1, d, hh, mm + mins, 0))
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}T${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}:00`
}

function localIsoToEpochSec(iso: string, tz: string): string {
  const y = Number(iso.slice(0, 4))
  const m = Number(iso.slice(5, 7))
  const d = Number(iso.slice(8, 10))
  const hh = Number(iso.slice(11, 13))
  const mm = Number(iso.slice(14, 16))
  const target = Date.UTC(y, m - 1, d, hh, mm, 0)
  let guess = target
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    for (let i = 0; i < 2; i++) {
      const parts = fmt.formatToParts(new Date(guess))
      const g = (k: string) => Number(parts.find((p) => p.type === k)?.value ?? '0')
      const actual = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') === 24 ? 0 : g('hour'), g('minute'), g('second'))
      guess -= actual - target
    }
  } catch {
    // UTC fallback
  }
  return String(Math.floor(guess / 1000))
}

function makeFeishuSafeFetch(baseFetchFn: typeof fetch, opts: CalendarUrlOpts): typeof fetch {
  return async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers: Record<string, string> = {}
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => { headers[k] = v })
    }
    const body = typeof init?.body === 'string' ? init.body : undefined
    const res = await safeCalendarFetch(urlStr, {
      method: init?.method ?? 'GET',
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
      maxBytes: 2 * 1024 * 1024,
      allowInsecureHttp: opts.allowInsecureHttp,
      allowPrivate: opts.allowPrivate,
      allowLoopback: opts.allowLoopback,
      signal: init?.signal ?? undefined,
      fetchFn: baseFetchFn,
    })
    const responseBody = res.status === 204 || res.status === 304 ? null : res.text
    return new Response(responseBody, { status: res.status, headers: res.headers })
  }
}

export async function resolveAccountFeishuContext(opts: {
  db: Db
  vault: SecretVault
  accountId: string
  sourceId: string | null
  url: string | null
  credentialsEnc: string | null
  signal?: AbortSignal
  fetchFn?: typeof fetch
} & CalendarUrlOpts): Promise<FeishuTokenContext> {
  const baseFetchFn = opts.fetchFn ?? fetch
  const guardedFetch = makeFeishuSafeFetch(baseFetchFn, opts)
  let config: Record<string, unknown> = {}
  let secret: Record<string, unknown> = {}
  let onRefresh: (patch: Record<string, unknown>) => Promise<void>

  if (opts.sourceId) {
    const src = (
      await opts.db.query<{ connector_config: Record<string, unknown> | null; connector_secret_enc: string | null }>(
        `SELECT connector_config, connector_secret_enc FROM information_sources WHERE id = $1`,
        [opts.sourceId],
      )
    ).rows[0]
    if (!src) throw new ProtocolError('E_NOT_FOUND', 'linked Feishu source not found')
    config = src.connector_config && typeof src.connector_config === 'object' ? { ...src.connector_config } : {}
    secret = opts.vault.decryptJson(src.connector_secret_enc)
    onRefresh = async (patch) => {
      Object.assign(secret, patch)
      const enc = opts.vault.encryptJson(secret)
      await opts.db.query(`UPDATE information_sources SET connector_secret_enc = $2, updated_at = $3 WHERE id = $1`, [
        opts.sourceId,
        enc,
        Date.now(),
      ])
    }
  } else {
    secret = opts.vault.decryptJson(opts.credentialsEnc)
    config = {
      ...(typeof secret['region'] === 'string' ? { region: secret['region'] } : {}),
      ...(typeof secret['apiBase'] === 'string' ? { apiBase: secret['apiBase'] } : opts.url ? { apiBase: opts.url } : {}),
      ...(typeof secret['tokenUrl'] === 'string' ? { tokenUrl: secret['tokenUrl'] } : {}),
      ...(typeof secret['oauthProvider'] === 'string' ? { oauthProvider: secret['oauthProvider'] } : {}),
    }
    onRefresh = async (patch) => {
      Object.assign(secret, patch)
      const enc = opts.vault.encryptJson(secret)
      await opts.db.query(`UPDATE calendar_sync_accounts SET credentials_enc = $2, updated_at = $3 WHERE id = $1`, [
        opts.accountId,
        enc,
        Date.now(),
      ])
    }
  }

  const baseUrl = baseUrlOf(config)
  validateCalendarUrl(baseUrl, {
    allowInsecureHttp: opts.allowInsecureHttp,
    allowPrivate: opts.allowPrivate,
    allowLoopback: opts.allowLoopback,
  })
  const tokenUrl = typeof config['tokenUrl'] === 'string' ? config['tokenUrl'].trim() : ''
  if (tokenUrl) {
    validateCalendarUrl(tokenUrl, {
      allowInsecureHttp: opts.allowInsecureHttp,
      allowPrivate: opts.allowPrivate,
      allowLoopback: opts.allowLoopback,
    })
  }

  const token = await resolveFeishuToken(config, secret, opts.signal, guardedFetch, onRefresh)
  return {
    baseUrl,
    token,
    refreshToken: async () => {
      secret['expiresAt'] = 1
      return resolveFeishuToken(config, secret, opts.signal, guardedFetch, onRefresh)
    },
  }
}

async function feishuApi<T>(
  ctx: FeishuTokenContext,
  method: string,
  path: string,
  opts: {
    body?: unknown
    signal?: AbortSignal
    fetchFn?: typeof fetch
  } & CalendarUrlOpts = {},
): Promise<T> {
  const run = async (tok: string) => {
    return safeCalendarFetch(`${ctx.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${tok}`,
        ...(opts.body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      maxBytes: 4 * 1024 * 1024,
      allowInsecureHttp: opts.allowInsecureHttp,
      allowPrivate: opts.allowPrivate,
      allowLoopback: opts.allowLoopback,
      signal: opts.signal,
      fetchFn: opts.fetchFn,
    })
  }

  let res = await run(ctx.token)
  if (res.status === 401) {
    ctx.token = await ctx.refreshToken()
    res = await run(ctx.token)
  }
  if (res.status === 401 || res.status === 403) {
    throw new ProtocolError('E_CONNECTOR_AUTH', `Feishu calendar auth failed (HTTP ${String(res.status)})`)
  }
  if (res.status === 412) {
    throw new FeishuPreconditionError()
  }
  let parsed: { code?: number; msg?: string; data?: T }
  try {
    parsed = JSON.parse(res.text) as { code?: number; msg?: string; data?: T }
  } catch {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Feishu calendar invalid JSON response (HTTP ${String(res.status)})`)
  }
  if (res.status < 200 || res.status >= 300) {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', parsed.msg || `Feishu calendar HTTP ${String(res.status)}`)
  }
  if (parsed.code !== undefined && parsed.code !== 0) {
    if (parsed.code === 99991663 || parsed.code === 99991668 || parsed.code === 99991677) {
      throw new ProtocolError('E_CONNECTOR_AUTH', parsed.msg || `Feishu calendar auth error (${String(parsed.code)})`)
    }
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', parsed.msg || `Feishu calendar error (${String(parsed.code)})`, {
      feishuCode: parsed.code,
    })
  }
  return (parsed.data ?? {}) as T
}

export async function resolveFeishuCalendarId(
  ctx: FeishuTokenContext,
  requestedId: string | null | undefined,
  opts: { signal?: AbortSignal; fetchFn?: typeof fetch } & CalendarUrlOpts = {},
): Promise<string> {
  if (requestedId && requestedId !== 'primary') return requestedId
  const data = await feishuApi<{
    calendar_list?: Array<{ calendar_id?: string; type?: string; role?: string }>
  }>(ctx, 'GET', '/open-apis/calendar/v4/calendars?page_size=50', opts)
  const list = data.calendar_list ?? []
  const primary = list.find((c) => c.type === 'primary') ?? list[0]
  if (!primary?.calendar_id) {
    throw new ProtocolError('E_NOT_FOUND', 'no accessible Feishu calendar found')
  }
  return primary.calendar_id
}

interface RawFeishuEvent {
  event_id?: string
  summary?: string
  description?: string
  status?: string
  revision?: number | string
  update_time?: string
  start_time?: { timestamp?: string; date?: string }
  end_time?: { timestamp?: string; date?: string }
  location?: { name?: string; address?: string }
}

function mapFeishuEvent(ev: RawFeishuEvent, timezone: string): FeishuCalendarEvent | null {
  if (!ev.event_id) return null
  const st = ev.start_time ?? {}
  const en = ev.end_time ?? {}
  let allDay = false
  let start: string
  let end: string

  if (st.date) {
    allDay = true
    const startDay = st.date.slice(0, 10)
    const endDay = en.date && en.date.slice(0, 10) >= startDay ? en.date.slice(0, 10) : startDay
    start = `${startDay}T00:00:00`
    end = `${endDay}T23:59:00`
  } else if (st.timestamp) {
    start = epochSecToLocalIso(st.timestamp, timezone)
    end = en.timestamp ? epochSecToLocalIso(en.timestamp, timezone) : addMinutesIso(start, 60)
    if (end <= start) end = addMinutesIso(start, 30)
  } else {
    return null
  }

  const status: FeishuCalendarEvent['status'] =
    ev.status === 'cancelled' ? 'cancelled' : ev.status === 'tentative' ? 'pending' : 'confirmed'

  const etag = ev.revision !== undefined ? String(ev.revision) : ev.update_time ?? null
  return {
    externalUid: ev.event_id,
    remoteHref: ev.event_id,
    remoteEtag: etag,
    title: ev.summary?.trim() || '(No title)',
    start,
    end,
    allDay,
    status,
    ...(ev.location?.name ? { location: ev.location.name.trim() } : {}),
    ...(ev.description ? { description: ev.description.trim() } : {}),
  }
}

export async function pullFeishuEvents(
  ctx: FeishuTokenContext,
  opts: {
    calendarId: string
    syncToken?: string | null
    timezone: string
    now?: number
    signal?: AbortSignal
    fetchFn?: typeof fetch
  } & CalendarUrlOpts,
): Promise<{ events: FeishuCalendarEvent[]; syncToken: string | null }> {
  const now = opts.now ?? Date.now()
  const events: FeishuCalendarEvent[] = []
  let pageToken = ''
  let nextSyncToken: string | null = opts.syncToken ?? null
  let useSyncToken = Boolean(opts.syncToken)

  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({ page_size: '100' })
    if (useSyncToken && opts.syncToken) {
      q.set('sync_token', opts.syncToken)
    } else {
      q.set('start_time', String(Math.floor((now - 30 * 86_400_000) / 1000)))
      q.set('end_time', String(Math.floor((now + 90 * 86_400_000) / 1000)))
    }
    if (pageToken) q.set('page_token', pageToken)

    let data: {
      items?: RawFeishuEvent[]
      page_token?: string
      sync_token?: string
      has_more?: boolean
    }
    try {
      data = await feishuApi(ctx, 'GET', `/open-apis/calendar/v4/calendars/${encodeURIComponent(opts.calendarId)}/events?${q}`, opts)
    } catch (err) {
      const fcode = (err as { details?: { feishuCode?: number } }).details?.feishuCode
      if (useSyncToken && (fcode === 190005 || fcode === 191002)) {
        useSyncToken = false
        nextSyncToken = null
        pageToken = ''
        continue
      }
      throw err
    }

    for (const item of data.items ?? []) {
      const mapped = mapFeishuEvent(item, opts.timezone)
      if (mapped) events.push(mapped)
    }
    if (data.sync_token) nextSyncToken = data.sync_token
    if (!data.has_more || !data.page_token) break
    pageToken = data.page_token
  }

  return { events, syncToken: nextSyncToken }
}

function toFeishuEventBody(ev: CalEvent, timezone: string): Record<string, unknown> {
  const start_time = ev.allDay
    ? { date: ev.start.slice(0, 10) }
    : { timestamp: localIsoToEpochSec(ev.start, timezone), timezone }
  const end_time = ev.allDay
    ? { date: ev.end.slice(0, 10) }
    : { timestamp: localIsoToEpochSec(ev.end, timezone), timezone }

  return {
    summary: ev.title,
    start_time,
    end_time,
    ...(ev.location ? { location: { name: ev.location } } : {}),
    ...(ev.status === 'cancelled' ? { status: 'cancelled' } : ev.status === 'pending' ? { status: 'tentative' } : { status: 'confirmed' }),
  }
}

export async function createFeishuEvent(
  ctx: FeishuTokenContext,
  opts: {
    calendarId: string
    event: CalEvent
    timezone: string
    signal?: AbortSignal
    fetchFn?: typeof fetch
  } & CalendarUrlOpts,
): Promise<{ eventId: string; etag: string | null }> {
  const data = await feishuApi<{ event?: RawFeishuEvent }>(
    ctx,
    'POST',
    `/open-apis/calendar/v4/calendars/${encodeURIComponent(opts.calendarId)}/events`,
    { ...opts, body: toFeishuEventBody(opts.event, opts.timezone) },
  )
  const eventId = data.event?.event_id
  if (!eventId) throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'Feishu calendar create returned no event_id')
  return {
    eventId,
    etag: data.event?.revision !== undefined ? String(data.event.revision) : data.event?.update_time ?? null,
  }
}

export async function updateFeishuEvent(
  ctx: FeishuTokenContext,
  opts: {
    calendarId: string
    eventId: string
    event: CalEvent
    timezone: string
    signal?: AbortSignal
    fetchFn?: typeof fetch
  } & CalendarUrlOpts,
): Promise<{ etag: string | null }> {
  const data = await feishuApi<{ event?: RawFeishuEvent }>(
    ctx,
    'PATCH',
    `/open-apis/calendar/v4/calendars/${encodeURIComponent(opts.calendarId)}/events/${encodeURIComponent(opts.eventId)}`,
    { ...opts, body: toFeishuEventBody(opts.event, opts.timezone) },
  )
  return {
    etag: data.event?.revision !== undefined ? String(data.event.revision) : data.event?.update_time ?? null,
  }
}

export async function deleteFeishuEvent(
  ctx: FeishuTokenContext,
  opts: {
    calendarId: string
    eventId: string
    signal?: AbortSignal
    fetchFn?: typeof fetch
  } & CalendarUrlOpts,
): Promise<void> {
  await feishuApi(
    ctx,
    'DELETE',
    `/open-apis/calendar/v4/calendars/${encodeURIComponent(opts.calendarId)}/events/${encodeURIComponent(opts.eventId)}`,
    opts,
  )
}
