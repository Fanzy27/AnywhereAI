/**
 * Local WeFlow HTTP/SSE client for DeviceNode (zero external dependencies).
 * Security: strictly restricts connections to loopback addresses (127.0.0.1 / localhost / [::1]).
 * Licensing boundary: AnywhereAI never embeds or bundles WeFlow code (CC BY-NC-SA 4.0); this client
 * only speaks to the user's independently installed WeFlow local API service (default port 5031).
 */
import { createHash } from 'node:crypto'
import {
  ProtocolError,
  type NodeSourceProbeResult,
  type NodeSourceSyncParams,
  type NodeSourceSyncResult,
  type SourceEventWire,
  type SourceSubjectWire,
} from '@anywhereai/protocol'

export const DEFAULT_WEFLOW_URL = 'http://127.0.0.1:5031'

export function validateLoopbackBaseUrl(raw?: unknown): string {
  const s = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_WEFLOW_URL
  let u: URL
  try {
    u = new URL(s)
  } catch {
    throw new ProtocolError('E_CONNECTOR_CONFIG', 'Invalid WeFlow local API URL')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ProtocolError('E_CONNECTOR_CONFIG', 'WeFlow URL must use http or https')
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new ProtocolError('E_CONNECTOR_CONFIG', 'WeFlow URL must not contain credentials, query, or fragment')
  }
  const host = u.hostname.toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    throw new ProtocolError('E_CONNECTOR_CONFIG', 'WeFlow local connector only connects to loopback addresses (127.0.0.1 / localhost)')
  }
  return u.origin + u.pathname.replace(/\/+$/, '')
}

function tokenFrom(secret?: Record<string, unknown>, config?: Record<string, unknown>): string {
  const s = secret?.apiToken ?? secret?.token ?? secret?.weflowToken ?? config?.apiToken
  return typeof s === 'string' ? s.trim() : ''
}

function authHeaders(token: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {}
}

interface RawWeFlowSession {
  talker?: string
  username?: string
  id?: string
  wxid?: string
  displayName?: string
  nickName?: string
  remark?: string
  name?: string
  title?: string
  type?: string | number
  sessionType?: string
  chatType?: string
  isGroup?: boolean
  isChatRoom?: boolean
}

function normalizeSession(s: RawWeFlowSession): SourceSubjectWire | null {
  const talker = String(s.talker ?? s.username ?? s.wxid ?? s.id ?? '').trim()
  if (!talker) return null
  const isGroup =
    Boolean(s.isGroup || s.isChatRoom) ||
    s.type === 'group' ||
    s.sessionType === 'group' ||
    s.chatType === 'group' ||
    talker.endsWith('@chatroom')
  const label = String(s.remark || s.displayName || s.nickName || s.name || s.title || talker).trim().slice(0, 200)
  return {
    id: `${isGroup ? 'wechat:group' : 'wechat:private'}:${talker}`,
    kind: isGroup ? 'group' : 'person',
    label: label || talker,
  }
}

function extractArray(body: unknown, keys: string[]): unknown[] {
  if (Array.isArray(body)) return body
  if (body && typeof body === 'object') {
    const obj = body as Record<string, unknown>
    for (const k of keys) {
      if (Array.isArray(obj[k])) return obj[k] as unknown[]
    }
    if (obj.data && typeof obj.data === 'object') {
      const d = obj.data as Record<string, unknown>
      for (const k of keys) {
        if (Array.isArray(d[k])) return d[k] as unknown[]
      }
    }
  }
  return []
}

async function fetchWeFlowSessions(
  baseUrl: string,
  token: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<SourceSubjectWire[]> {
  const res = await fetchFn(`${baseUrl}/api/v1/sessions?limit=500`, {
    headers: authHeaders(token),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    redirect: 'error',
  })
  if (res.status === 401 || res.status === 403) {
    throw new ProtocolError('E_CONNECTOR_AUTH', 'WeFlow API token rejected')
  }
  if (!res.ok) {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `WeFlow /api/v1/sessions HTTP ${res.status}`)
  }
  const body = await res.json()
  const rawList = extractArray(body, ['sessions', 'items', 'list', 'data'])
  const map = new Map<string, SourceSubjectWire>()
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const subj = normalizeSession(item as RawWeFlowSession)
    if (subj) map.set(subj.id, subj)
  }
  return [...map.values()]
}

export async function probeWeFlow(
  config: Record<string, unknown>,
  secret: Record<string, unknown> | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<NodeSourceProbeResult> {
  let baseUrl: string
  try {
    baseUrl = validateLoopbackBaseUrl(config.baseUrl)
  } catch (err) {
    return {
      reachable: false,
      subjects: [],
      errorCode: 'E_CONNECTOR_CONFIG',
      detail: err instanceof Error ? err.message : 'Invalid WeFlow URL',
    }
  }
  const token = tokenFrom(secret, config)
  let version: string | undefined
  try {
    let healthOk = false
    for (const path of ['/api/v1/health', '/health']) {
      try {
        const r = await fetchFn(`${baseUrl}${path}`, {
          headers: authHeaders(token),
          signal: AbortSignal.timeout(4_000),
          redirect: 'error',
        })
        if (r.ok) {
          healthOk = true
          try {
            const j = (await r.json()) as { version?: string; status?: string }
            if (typeof j.version === 'string') version = j.version
          } catch { /* non-json ok */ }
          break
        }
        if (r.status === 401 || r.status === 403) {
          return {
            reachable: false,
            subjects: [],
            errorCode: 'E_CONNECTOR_AUTH',
            detail: 'WeFlow API rejected the configured Bearer token.',
          }
        }
      } catch { /* try fallback path */ }
    }
    if (!healthOk) {
      return {
        reachable: false,
        subjects: [],
        errorCode: 'E_CONNECTOR_UNAVAILABLE',
        detail: `Cannot reach WeFlow at ${baseUrl}. Make sure WeFlow is running and Settings → API Service is enabled.`,
      }
    }
    const subjects = await fetchWeFlowSessions(baseUrl, token, fetchFn)
    return {
      reachable: true,
      ...(version ? { version } : {}),
      accountLabel: `WeFlow (${subjects.length} chats)`,
      subjects,
    }
  } catch (err) {
    if (err instanceof ProtocolError) {
      return { reachable: false, subjects: [], errorCode: err.code, detail: err.message }
    }
    return {
      reachable: false,
      subjects: [],
      errorCode: 'E_CONNECTOR_UNAVAILABLE',
      detail: err instanceof Error ? err.message : 'WeFlow probe failed',
    }
  }
}

interface RawWeFlowMessage {
  serverId?: string | number
  localId?: string | number
  platformMessageId?: string | number
  id?: string | number
  createTime?: number | string
  timestamp?: number | string
  isSend?: boolean | number | string
  isSelf?: boolean
  senderUsername?: string
  senderDisplayName?: string
  senderName?: string
  accountName?: string
  nickName?: string
  sender?: string
  content?: string
  parsedContent?: string
  text?: string
  mediaType?: string
  type?: string | number
  replyToContent?: string
  replyToSender?: string
  replyToName?: string
  quote?: { accountName?: string; senderName?: string; sender?: string; content?: string }
}

function talkerOfSubjectId(subjectId: string): string {
  if (subjectId.startsWith('wechat:group:')) return subjectId.slice('wechat:group:'.length)
  if (subjectId.startsWith('wechat:private:')) return subjectId.slice('wechat:private:'.length)
  return subjectId
}

function parseTimestampMs(raw: number | string | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? Math.floor(n) : Math.floor(n * 1000)
    const d = Date.parse(raw)
    if (Number.isFinite(d)) return d
  }
  return Date.now()
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&amp;/g, '&')
    .trim()
}

function extractXmlTag(xml: string, tag: string): string {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(xml)
  return m && m[1] !== undefined ? decodeXmlEntities(m[1]) : ''
}

function messageText(m: RawWeFlowMessage): string {
  let quoteSender = ''
  let quoteBody = ''
  let body = (m.parsedContent || m.content || m.text || '').trim()

  if (typeof m.replyToContent === 'string' && m.replyToContent.trim()) {
    quoteBody = m.replyToContent.trim()
    quoteSender = String(m.replyToSender || m.replyToName || '').trim()
  } else if (m.quote && typeof m.quote.content === 'string' && m.quote.content.trim()) {
    quoteBody = m.quote.content.trim()
    quoteSender = String(m.quote.accountName || m.quote.senderName || m.quote.sender || '').trim()
  }

  // Extract WeChat XML <refermsg> / <appmsg> reply text and quoted snippet when raw XML is returned.
  if (body.includes('<refermsg>') || body.includes('<appmsg')) {
    const referBlock = /<refermsg(?:\s[^>]*)?>([\s\S]*?)<\/refermsg>/i.exec(body)?.[1] ?? ''
    if (referBlock) {
      const refContent = extractXmlTag(referBlock, 'content')
      const refSender = extractXmlTag(referBlock, 'displayname')
      if (!quoteBody && refContent) {
        quoteBody = refContent
        if (!quoteSender && refSender) quoteSender = refSender
      }
      const withoutRefer = body.replace(/<refermsg(?:\s[^>]*)?>[\s\S]*?<\/refermsg>/gi, '')
      const appTitle = extractXmlTag(withoutRefer, 'title')
      if (appTitle) body = appTitle
    }
  }

  const parts: string[] = []
  if (quoteBody) {
    const cleanQuote = quoteBody.replace(/\s*\r?\n\s*/g, ' ').trim()
    const prefix = quoteSender ? `${quoteSender}: ` : ''
    parts.push(`> ${(prefix + cleanQuote).slice(0, 160)}`)
  }
  if (body) parts.push(body)
  else if (m.mediaType) parts.push(`[${m.mediaType}]`)
  return parts.join('\n').trim().slice(0, 90_000)
}

function nonZeroIdToken(v: string | number | undefined): string {
  if (v === undefined || v === null) return ''
  const s = String(v).trim()
  return s !== '' && !/^0+$/.test(s) ? s : ''
}

function boundedWeFlowId(talker: string, suffix: string): string {
  const full = `weflow:${talker}:${suffix}`
  if (full.length <= 300) return full
  const h = createHash('sha256').update(talker).digest('hex').slice(0, 16)
  const avail = Math.max(0, 300 - 'weflow:'.length - suffix.length - h.length - 2)
  return `weflow:${talker.slice(0, avail)}_${h}:${suffix}`.slice(0, 300)
}

function stableWeFlowId(talker: string, m: RawWeFlowMessage, tsMs: number, text: string, isSelf: boolean): string {
  // Always stringify serverId to avoid 64-bit precision loss; ignore placeholder "0" emitted by WeFlow 5.x.
  const rawId =
    nonZeroIdToken(m.serverId) ||
    nonZeroIdToken(m.platformMessageId) ||
    nonZeroIdToken(m.localId) ||
    nonZeroIdToken(m.id)
  if (rawId) {
    return boundedWeFlowId(talker, rawId)
  }
  const senderKey = String(
    m.senderUsername ||
    m.sender ||
    m.senderDisplayName ||
    m.senderName ||
    m.accountName ||
    (isSelf ? '__self__' : ''),
  )
  const digest = createHash('sha256').update(`${talker}:${tsMs}:${senderKey}:${text}`).digest('hex').slice(0, 24)
  return boundedWeFlowId(talker, `h_${digest}`)
}

export async function syncWeFlow(
  params: NodeSourceSyncParams,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NodeSourceSyncResult> {
  const baseUrl = validateLoopbackBaseUrl(params.config?.baseUrl)
  const token = tokenFrom(params.secret, params.config)
  const subjects = await fetchWeFlowSessions(baseUrl, token, fetchFn, signal)

  const enabledTargets: SourceSubjectWire[] =
    params.monitoring.mode === 'all'
      ? subjects
      : params.monitoring.targets.filter((t) => t.enabled).map(({ id, kind, label }) => ({ id, kind, label }))

  const cursors: Record<string, string> = { ...(params.cursors ?? {}) }
  const lookbackHours = typeof params.config?.initialLookbackHours === 'number' && params.config.initialLookbackHours > 0
    ? Math.min(params.config.initialLookbackHours, 24 * 30)
    : 24
  const defaultStartSec = Math.floor((Date.now() - lookbackHours * 3600_000) / 1000)
  const limit = Math.min(Math.max(params.maxPerTarget ?? 100, 1), 200)
  const events: SourceEventWire[] = []
  let truncated = false

  for (const target of enabledTargets) {
    if (signal?.aborted) break
    const talker = talkerOfSubjectId(target.id)
    const prevSec = Number(cursors[target.id] || 0)
    const startSec = prevSec > 0 ? Math.max(prevSec - 1, 0) : defaultStartSec
    let maxSec = prevSec
    let offset = 0
    const seenIds = new Set<string>()
    let targetTruncated = false

    for (let page = 0; page < 5; page++) {
      if (signal?.aborted) {
        targetTruncated = true
        break
      }
      const qs = new URLSearchParams({
        talker,
        limit: String(limit),
        offset: String(offset),
        start: String(startSec),
      })
      const res = await fetchFn(`${baseUrl}/api/v1/messages?${qs}`, {
        headers: authHeaders(token),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
        redirect: 'error',
      })
      if (res.status === 401 || res.status === 403) {
        throw new ProtocolError('E_CONNECTOR_AUTH', 'WeFlow API token rejected')
      }
      if (!res.ok) {
        targetTruncated = true
        break
      }
      const body = await res.json()
      const list = extractArray(body, ['messages', 'items', 'data'])
      if (list.length === 0) break

      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue
        const m = raw as RawWeFlowMessage
        const tsMs = parseTimestampMs(m.createTime ?? m.timestamp)
        const tsSec = Math.floor(tsMs / 1000)
        if (tsSec > maxSec) maxSec = tsSec
        const text = messageText(m)
        if (!text) continue
        const isSelf =
          m.isSend === true ||
          m.isSend === 1 ||
          m.isSend === '1' ||
          m.isSend === 'true' ||
          m.isSelf === true
        const externalId = stableWeFlowId(talker, m, tsMs, text, isSelf)
        if (seenIds.has(externalId)) continue
        seenIds.add(externalId)
        const actor = isSelf
          ? '我'
          : String(
              m.senderDisplayName ||
              m.senderName ||
              m.accountName ||
              m.nickName ||
              m.sender ||
              m.senderUsername ||
              target.label,
            ).trim().slice(0, 300)

        events.push({
          externalId,
          occurredAt: new Date(tsMs).toISOString(),
          kind: 'message',
          actor,
          conversation: target.label,
          title: '',
          text,
          subject: target,
        })
        if (events.length >= 500) {
          truncated = true
          targetTruncated = true
          break
        }
      }
      const hasMore = Boolean(body && typeof body === 'object' && (body as { hasMore?: unknown }).hasMore === true)
      if (targetTruncated || !hasMore || list.length < limit) break
      if (page === 4) {
        targetTruncated = true
        truncated = true
        break
      }
      offset += list.length
    }
    if (maxSec > 0 && !targetTruncated) cursors[target.id] = String(maxSec)
    if (truncated) break
  }

  return { subjects, events, cursors, ...(truncated ? { truncated: true } : {}) }
}

/**
 * Subscribe to WeFlow's optional SSE stream (`/api/v1/push/messages`).
 * Resolves cleanly if the stream closes or is unavailable; caller falls back to periodic polling.
 */
export async function watchWeFlowSse(
  config: Record<string, unknown>,
  secret: Record<string, unknown> | undefined,
  signal: AbortSignal,
  onNewMessage: (payload: Record<string, unknown>) => void,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  const baseUrl = validateLoopbackBaseUrl(config.baseUrl)
  const token = tokenFrom(secret, config)
  const res = await fetchFn(`${baseUrl}/api/v1/push/messages`, {
    headers: {
      ...authHeaders(token),
      Accept: 'text/event-stream',
    },
    signal,
    redirect: 'error',
  })
  if (!res.ok || !res.body) return false
  const ct = res.headers.get('content-type')
  if (ct && !ct.toLowerCase().includes('text/event-stream')) {
    try { await res.body.cancel() } catch { /* ignore */ }
    return false
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let currentEvent = 'message'
  let dataLines: string[] = []

  const flush = () => {
    if (dataLines.length === 0) return
    const raw = dataLines.join('\n').trim()
    const ev = currentEvent
    currentEvent = 'message'
    dataLines = []
    if (!raw) return
    if (ev === 'message.new' || ev === 'message') {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') onNewMessage(parsed as Record<string, unknown>)
      } catch { /* ignore non-json keepalive */ }
    }
  }

  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '')
        buffer = buffer.slice(nl + 1)
        if (line === '') {
          flush()
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim())
        }
        nl = buffer.indexOf('\n')
      }
    }
  } finally {
    try { await reader.cancel() } catch { /* ignore */ }
  }
  return true
}
