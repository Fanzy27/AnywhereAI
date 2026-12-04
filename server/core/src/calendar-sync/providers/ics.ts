/**
 * Pull-only ICS subscription provider (`ETag` / `Last-Modified` / `304`). Own work.
 */
import { parseIcs, type IcsCalendar } from '@anywhereai/docs'
import { ProtocolError } from '@anywhereai/protocol'
import { safeCalendarFetch, type CalendarUrlOpts } from '../http-guard.ts'

export interface IcsCredentials {
  username?: string
  password?: string
  bearerToken?: string
}

export interface PullIcsInput extends CalendarUrlOpts {
  url: string
  timezone: string
  etag?: string | null
  lastModified?: string | null
  creds?: IcsCredentials
  timeoutMs?: number
  signal?: AbortSignal
  fetchFn?: typeof fetch
  now?: number
}

export type PullIcsResult =
  | { notModified: true }
  | {
      notModified: false
      etag: string | null
      lastModified: string | null
      calendar: IcsCalendar
      expandWindow: { startDay: string; endDay: string }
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

function authHeader(creds?: IcsCredentials): Record<string, string> {
  if (!creds) return {}
  if (creds.bearerToken) return { authorization: `Bearer ${creds.bearerToken}` }
  if (creds.username && creds.password !== undefined) {
    const raw = Buffer.from(`${creds.username}:${creds.password}`, 'utf8').toString('base64')
    return { authorization: `Basic ${raw}` }
  }
  return {}
}

export async function pullIcsFeed(input: PullIcsInput): Promise<PullIcsResult> {
  const headers: Record<string, string> = {
    accept: 'text/calendar, text/plain;q=0.9, */*;q=0.8',
    ...authHeader(input.creds),
  }
  if (input.etag) headers['if-none-match'] = input.etag
  if (input.lastModified) headers['if-modified-since'] = input.lastModified

  const res = await safeCalendarFetch(input.url, {
    method: 'GET',
    headers,
    maxBytes: 10 * 1024 * 1024,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    allowInsecureHttp: input.allowInsecureHttp,
    allowPrivate: input.allowPrivate,
    allowLoopback: input.allowLoopback,
    signal: input.signal,
    fetchFn: input.fetchFn,
  })

  if (res.status === 304) return { notModified: true }
  if (res.status === 401 || res.status === 403) {
    throw new ProtocolError('E_CONNECTOR_AUTH', `ICS feed authentication failed (HTTP ${String(res.status)})`)
  }
  if (res.status < 200 || res.status >= 300) {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `ICS feed returned HTTP ${String(res.status)}`)
  }

  const nowMs = input.now ?? Date.now()
  const nowDay = dayInTz(nowMs, input.timezone)
  const startDay = shiftDay(nowDay, -30)
  const endDay = shiftDay(nowDay, 90)
  const calendar = parseIcs(res.text, {
    defaultTz: input.timezone,
    expandFrom: startDay,
    expandTo: endDay,
    now: nowMs,
  })
  return {
    notModified: false,
    etag: res.headers.get('etag'),
    lastModified: res.headers.get('last-modified'),
    calendar,
    expandWindow: { startDay, endDay },
  }
}
