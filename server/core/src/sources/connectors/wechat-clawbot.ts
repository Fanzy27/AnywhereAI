/**
 * WeChat ClawBot cloud connector using Tencent's official iLink Bot HTTP/JSON API.
 * Does NOT depend on OpenClaw: renders a QR code directly in AnywhereAI, polls confirmation,
 * encrypts and persists the bot_token, and runs a 24/7 cloud `getupdates` long-poll loop.
 *
 * Scope note: Official 1:1 personal ClawBot channel (direct notes, voice-to-text, files, forwarded messages).
 * Does not access ordinary WeChat groups or other contacts' DMs (use the generic open ingest API for custom third-party tools).
 */
import { randomBytes, createHash } from 'node:crypto'
import { ProtocolError } from '@anywhereai/protocol'
import type { SourceSubject } from '../types.ts'
import {
  type CloudConnector,
  type ConnectorRuntimeCtx,
  type ConnectorSyncResult,
  type ConnectorTestResult,
  type NormalizedEvent,
  clampText,
  fetchSignal,
  isRetryableHttpStatus,
  num,
  parseRetryAfterMs,
  retryAfterOf,
  safeErrMsg,
  sleepAbortable,
  str,
  toIsoMs,
  waitTransientRetry,
} from './types.ts'

export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
const CLIENT_VERSION = '132102'
const CHANNEL_VERSION = '2.4.6'

export interface ClawbotQrSession {
  loginId: string
  qrcode: string
  qrcodeImgContent: string
  baseUrl: string
  createdAt: number
  expiresAt: number
}

export interface ClawbotQrStatusResult {
  loginId: string
  status: 'wait' | 'scaned' | 'confirmed' | 'expired'
  credentials?: {
    botToken: string
    baseUrl: string
    botId: string
    userId: string
  }
  suggestedTarget?: SourceSubject
}

function randomWechatUin(): string {
  const uint32 = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf8').toString('base64')
}

function normalizeBaseUrl(raw?: string): string {
  const u = (raw || DEFAULT_ILINK_BASE_URL).trim().replace(/\/+$/, '')
  return u || DEFAULT_ILINK_BASE_URL
}

function ilinkHeaders(botToken?: string): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': CLIENT_VERSION,
    'X-WECHAT-UIN': randomWechatUin(),
  }
  if (botToken) {
    h['AuthorizationType'] = 'ilink_bot_token'
    h['Authorization'] = `Bearer ${botToken}`
  }
  return h
}

/** Manages short-lived QR login handshakes in memory (TTL 6 minutes). */
export class ClawbotLoginStore {
  private readonly sessions = new Map<string, ClawbotQrSession>()

  private gc(now = Date.now()): void {
    for (const [k, v] of this.sessions) {
      if (v.expiresAt <= now) this.sessions.delete(k)
    }
  }

  async start(baseUrlOverride?: string, fetchFn: typeof fetch = fetch): Promise<ClawbotQrSession> {
    this.gc()
    const baseUrl = normalizeBaseUrl(baseUrlOverride)
    const url = `${baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`
    const res = await fetchFn(url, {
      method: 'GET',
      headers: {
        'iLink-App-Id': 'bot',
        'iLink-App-ClientVersion': CLIENT_VERSION,
      },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `iLink QR request failed (HTTP ${res.status})`)
    }
    const body = (await res.json()) as {
      ret?: number
      errcode?: number
      errmsg?: string
      qrcode?: string
      qrcode_img_content?: string
    }
    if ((body.ret && body.ret !== 0) || (body.errcode && body.errcode !== 0) || !body.qrcode || !body.qrcode_img_content) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', body.errmsg || 'iLink did not return a QR code')
    }
    const now = Date.now()
    const session: ClawbotQrSession = {
      loginId: 'cbqr_' + randomBytes(12).toString('base64url'),
      qrcode: body.qrcode,
      qrcodeImgContent: body.qrcode_img_content,
      baseUrl,
      createdAt: now,
      expiresAt: now + 6 * 60_000,
    }
    this.sessions.set(session.loginId, session)
    return session
  }

  async poll(loginId: string, fetchFn: typeof fetch = fetch): Promise<ClawbotQrStatusResult> {
    this.gc()
    const session = this.sessions.get(loginId)
    if (!session) {
      return { loginId, status: 'expired' }
    }
    const url = `${session.baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(session.qrcode)}`
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers: {
          'iLink-App-Id': 'bot',
          'iLink-App-ClientVersion': CLIENT_VERSION,
        },
        signal: AbortSignal.timeout(4_500),
      })
      if (!res.ok) {
        throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `iLink status check failed (HTTP ${res.status})`)
      }
      const data = (await res.json()) as {
        status?: string
        redirect_host?: string
        baseurl?: string
        bot_token?: string
        ilink_bot_id?: string
        ilink_user_id?: string
      }
      if (data.status === 'scaned_but_redirect' && data.redirect_host) {
        const host = data.redirect_host.startsWith('http') ? data.redirect_host : `https://${data.redirect_host}`
        session.baseUrl = normalizeBaseUrl(host)
        return { loginId, status: 'scaned' }
      }
      if (data.status === 'scaned') {
        return { loginId, status: 'scaned' }
      }
      if (data.status === 'expired') {
        this.sessions.delete(loginId)
        return { loginId, status: 'expired' }
      }
      if (data.status === 'confirmed' && data.bot_token) {
        this.sessions.delete(loginId)
        const finalBase = normalizeBaseUrl(data.baseurl || session.baseUrl)
        const botId = str(data.ilink_bot_id, 'clawbot')
        const userId = str(data.ilink_user_id, 'owner')
        const subjectId = `wechat:clawbot:${userId || botId}`
        return {
          loginId,
          status: 'confirmed',
          credentials: {
            botToken: data.bot_token,
            baseUrl: finalBase,
            botId,
            userId,
          },
          suggestedTarget: {
            id: subjectId,
            kind: 'person',
            // Never surface the raw WeChat openid (ilink_user_id) — it is opaque to the user.
            label: '微信 ClawBot 对话',
          },
        }
      }
      return { loginId, status: 'wait' }
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        return { loginId, status: 'wait' }
      }
      throw err
    }
  }
}

interface ILinkMessageItem {
  type?: number
  text_item?: { text?: string }
  voice_item?: { text?: string; playtime?: number }
  image_item?: { url?: string }
  file_item?: { file_name?: string; len?: string }
  video_item?: { play_length?: number }
  ref_msg?: { title?: string; message_item?: ILinkMessageItem }
}

interface ILinkMessage {
  seq?: number
  message_id?: string | number
  from_user_id?: string
  to_user_id?: string
  create_time_ms?: number
  session_id?: string
  message_type?: number
  item_list?: ILinkMessageItem[]
}

function renderItem(item: ILinkMessageItem | null | undefined, depth = 0): string {
  if (!item || typeof item !== 'object' || depth > 5) return ''
  const parts: string[] = []
  if (item.ref_msg && typeof item.ref_msg === 'object') {
    const inner = item.ref_msg.message_item ? renderItem(item.ref_msg.message_item, depth + 1) : ''
    const refText = inner || str(item.ref_msg.title)
    if (refText) parts.push(`> ${refText}`)
  }
  switch (item.type) {
    case 1: {
      const t = str(item.text_item?.text)
      if (t) parts.push(t)
      break
    }
    case 2:
      parts.push('[图片]')
      break
    case 3: {
      const t = str(item.voice_item?.text)
      parts.push(t ? `[语音转文字] ${t}` : '[语音消息]')
      break
    }
    case 4: {
      const name = str(item.file_item?.file_name)
      parts.push(name ? `[文件] ${name}` : '[文件]')
      break
    }
    case 5:
      parts.push('[视频]')
      break
    default: {
      const fallback = str(item.text_item?.text) || str(item.voice_item?.text)
      if (fallback) parts.push(fallback)
      break
    }
  }
  return parts.join('\n').trim()
}

export function parseClawbotMessages(msgs: ILinkMessage[]): {
  events: NormalizedEvent[]
  subjects: SourceSubject[]
} {
  const events: NormalizedEvent[] = []
  const subjectMap = new Map<string, SourceSubject>()
  if (!Array.isArray(msgs)) return { events, subjects: [] }
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue
    // message_type: 1 = USER, 2 = BOT; keep incoming user messages (or unspecified)
    if (m.message_type === 2) continue
    const items = Array.isArray(m.item_list) ? m.item_list : []
    const text = clampText(items.map((it) => renderItem(it, 0)).filter(Boolean).join('\n'))
    if (!text) continue
    const fromId = str(m.from_user_id) || str(m.session_id) || 'direct'
    const subjectId = `wechat:clawbot:${fromId}`
    // The openid is an internal identifier: keep it inside subjectId, never in the display label.
    const label = '微信 ClawBot 对话'
    const subject: SourceSubject = { id: subjectId, kind: 'person', label }
    subjectMap.set(subjectId, subject)
    const idSeed = m.message_id != null
      ? String(m.message_id)
      : m.seq != null
        ? `seq:${m.seq}:${m.create_time_ms ?? 0}`
        : createHash('sha256').update(`${fromId}:${m.create_time_ms ?? 0}:${text}`).digest('hex').slice(0, 24)
    events.push({
      externalId: `clawbot:${idSeed}`,
      occurredAt: toIsoMs(m.create_time_ms),
      kind: 'message',
      actor: fromId,
      conversation: label,
      title: '',
      text,
      subject,
    })
  }
  return { events, subjects: [...subjectMap.values()] }
}

interface GetUpdatesResp {
  ret?: number
  errcode?: number
  errmsg?: string
  msgs?: ILinkMessage[]
  get_updates_buf?: string
  longpolling_timeout_ms?: number
}

async function callGetUpdates(
  baseUrl: string,
  botToken: string,
  buf: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<GetUpdatesResp> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(`${normalizeBaseUrl(baseUrl)}/ilink/bot/getupdates`, {
      method: 'POST',
      headers: ilinkHeaders(botToken),
      body: JSON.stringify({
        base_info: { channel_version: CHANNEL_VERSION },
        get_updates_buf: buf,
      }),
      signal: fetchSignal(signal, timeoutMs),
    })
    if (res.status === 401 || res.status === 403) {
      throw new ProtocolError('E_CONNECTOR_AUTH', 'WeChat ClawBot token rejected; re-scan QR code')
    }
    if (isRetryableHttpStatus(res.status)) {
      const retryAfterMs = parseRetryAfterMs(res.headers)
      if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) continue
      throw new ProtocolError(
        'E_CONNECTOR_UNAVAILABLE',
        `iLink getupdates HTTP ${res.status}`,
        retryAfterMs !== null ? { retryAfterMs } : undefined,
      )
    }
    if (!res.ok) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `iLink getupdates HTTP ${res.status}`)
    }
    let data: GetUpdatesResp
    try {
      data = (await res.json()) as GetUpdatesResp
    } catch {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'iLink getupdates returned malformed JSON')
    }
    if (!data || typeof data !== 'object') {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'iLink getupdates returned invalid payload')
    }
    if (data.ret === -14 || data.errcode === -14) {
      throw new ProtocolError('E_CONNECTOR_AUTH', 'WeChat ClawBot session expired (-14); re-scan QR code')
    }
    if ((data.ret && data.ret !== 0) || (data.errcode && data.errcode !== 0)) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', data.errmsg || `iLink error ${data.errcode ?? data.ret}`)
    }
    return data
  }
}

export const wechatClawbotConnector: CloudConnector = {
  provider: 'wechat_clawbot',

  async test(config, secret, fetchFn = fetch): Promise<ConnectorTestResult> {
    const botToken = str(secret.botToken)
    const baseUrl = normalizeBaseUrl(str(secret.baseUrl) || str(config.baseUrl))
    const userId = str(secret.userId) || str(config.userId)
    const botId = str(secret.botId) || str(config.botId)
    if (!botToken) {
      return {
        ok: false,
        subjects: [],
        errorCode: 'E_CONNECTOR_AUTH',
        detail: 'Missing ClawBot token; scan the WeChat QR code first.',
      }
    }
    try {
      await callGetUpdates(baseUrl, botToken, '', 5_000, undefined, fetchFn)
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        // Long-poll held open without rejecting auth -> token is valid.
      } else if (err instanceof ProtocolError) {
        return { ok: false, subjects: [], errorCode: err.code, detail: err.message }
      } else {
        return { ok: false, subjects: [], errorCode: 'E_CONNECTOR_UNAVAILABLE', detail: safeErrMsg(err) }
      }
    }
    const targetId = `wechat:clawbot:${userId || botId || 'direct'}`
    // ClawBot has no display name of its own; the openid / bot id are internal and must not leak into labels.
    const label = '微信 ClawBot 对话'
    return {
      ok: true,
      accountLabel: '微信 ClawBot',
      subjects: [{ id: targetId, kind: 'person', label }],
    }
  },

  async syncOnce(ctx): Promise<ConnectorSyncResult> {
    const botToken = str(ctx.secret.botToken)
    if (!botToken) throw new ProtocolError('E_CONNECTOR_AUTH', 'ClawBot not logged in')
    const baseUrl = normalizeBaseUrl(str(ctx.secret.baseUrl) || str(ctx.config.baseUrl) || str(ctx.state.baseUrl))
    const prevBuf = str(ctx.state.getUpdatesBuf)
    try {
      const resp = await callGetUpdates(baseUrl, botToken, prevBuf, 5_000, ctx.signal, ctx.fetchFn)
      const parsed = parseClawbotMessages(resp.msgs ?? [])
      const nextBuf = typeof resp.get_updates_buf === 'string' && resp.get_updates_buf.length > 0
        ? resp.get_updates_buf
        : prevBuf
      return {
        subjects: parsed.subjects,
        events: parsed.events,
        statePatch: {
          getUpdatesBuf: nextBuf,
          baseUrl,
          lastSyncAt: Date.now(),
        },
      }
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        return { subjects: [], events: [], statePatch: { lastSyncAt: Date.now() } }
      }
      throw err
    }
  },

  async run(ctx): Promise<void> {
    const botToken = str(ctx.secret.botToken)
    if (!botToken) {
      await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', 'ClawBot QR login required')
      await ctx.setStatus('auth_required', 'ClawBot QR login required')
      return
    }
    const baseUrl = normalizeBaseUrl(str(ctx.secret.baseUrl) || str(ctx.config.baseUrl) || str(ctx.state.baseUrl))
    const pollTimeoutMs = Math.min(Math.max(num(ctx.config.pollTimeoutMs, 35_000), 1_000), 60_000)
    let buf = str(ctx.state.getUpdatesBuf)
    let backoffMs = 1_500
    await ctx.setStatus('connecting', null)

    while (!ctx.signal.aborted) {
      try {
        const resp = await callGetUpdates(baseUrl, botToken, buf, pollTimeoutMs + 5_000, ctx.signal, ctx.fetchFn)
        backoffMs = 1_500
        const nextBuf = typeof resp.get_updates_buf === 'string' && resp.get_updates_buf.length > 0
          ? resp.get_updates_buf
          : buf
        const parsed = parseClawbotMessages(resp.msgs ?? [])
        if (parsed.subjects.length > 0) {
          await ctx.publishCatalog(parsed.subjects)
        }
        if (parsed.events.length > 0) {
          await ctx.ingest(parsed.events)
        }
        // Advance get_updates_buf ONLY AFTER publishCatalog & ingest succeed so no batch is lost on transient errors!
        buf = nextBuf
        await ctx.saveState({
          getUpdatesBuf: buf,
          baseUrl,
          lastSyncAt: Date.now(),
          status: 'connected',
          message: null,
        })
        await ctx.heartbeat('ok')
        await ctx.setStatus('connected', null)
      } catch (err) {
        if (ctx.signal.aborted) return
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          // Normal long-poll idle cycle; record healthy heartbeat and continue immediately.
          await ctx.heartbeat('ok')
          await ctx.setStatus('connected', null)
          continue
        }
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.saveState({ getUpdatesBuf: null, status: 'auth_required', message: err.message })
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', err.message)
          await ctx.setStatus('auth_required', err.message)
          return
        }
        const msg = safeErrMsg(err)
        ctx.log.warn({ sourceId: ctx.sourceId, err: msg }, 'wechat clawbot poll error')
        await ctx.heartbeat('error', 'E_CONNECTOR_UNAVAILABLE', msg)
        await ctx.setStatus('error', msg)
        await sleepAbortable(Math.max(backoffMs, retryAfterOf(err) ?? 0), ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 30_000)
      }
    }
  },
}
