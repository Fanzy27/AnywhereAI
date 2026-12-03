/**
 * Telegram Bot API cloud connector (24/7 long-polling via `getUpdates`, zero external dependencies).
 * Automatically discovers chats/groups/channels and preserves forwarded message attribution.
 */
import { ProtocolError } from '@anywhereai/protocol'
import type { SourceSubject } from '../types.ts'
import {
  type CloudConnector,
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

const DEFAULT_TG_API = 'https://api.telegram.org'

interface TgUser {
  id?: number
  is_bot?: boolean
  first_name?: string
  last_name?: string
  username?: string
}

interface TgChat {
  id: number
  type: 'private' | 'group' | 'supergroup' | 'channel' | string
  title?: string
  username?: string
  first_name?: string
  last_name?: string
}

interface TgMessage {
  message_id: number
  date: number
  chat: TgChat
  from?: TgUser
  sender_chat?: TgChat
  text?: string
  caption?: string
  forward_origin?: {
    type?: string
    sender_user?: TgUser
    sender_user_name?: string
    sender_chat?: TgChat
    chat?: TgChat
  }
  forward_from?: TgUser
  forward_sender_name?: string
  reply_to_message?: { text?: string; caption?: string; from?: TgUser }
  document?: { file_name?: string }
  photo?: unknown[]
  voice?: { duration?: number }
  video?: { file_name?: string }
}

interface TgUpdate {
  update_id: number
  message?: TgMessage
  edited_message?: TgMessage
  channel_post?: TgMessage
  edited_channel_post?: TgMessage
}

function userLabel(u?: TgUser): string {
  if (!u) return ''
  const full = [u.first_name, u.last_name].filter(Boolean).join(' ').trim()
  if (full && u.username) return `${full} (@${u.username})`
  return full || (u.username ? `@${u.username}` : u.id ? String(u.id) : '')
}

function chatToSubject(c: TgChat): SourceSubject {
  const kind: SourceSubject['kind'] =
    c.type === 'private' ? 'person' : c.type === 'channel' ? 'channel' : 'group'
  const label =
    str(c.title) ||
    [c.first_name, c.last_name].filter(Boolean).join(' ').trim() ||
    (c.username ? `@${c.username}` : `Chat ${c.id}`)
  return {
    id: `telegram:${kind}:${c.id}`,
    kind,
    label: label.slice(0, 200),
  }
}

function forwardPrefix(m: TgMessage): string {
  const o = m.forward_origin
  if (o) {
    const who =
      userLabel(o.sender_user) ||
      str(o.sender_user_name) ||
      str(o.sender_chat?.title) ||
      str(o.chat?.title)
    if (who) return `[转发自 ${who}] `
  }
  const legacy = userLabel(m.forward_from) || str(m.forward_sender_name)
  return legacy ? `[转发自 ${legacy}] ` : ''
}

function parseTgUpdates(updates: TgUpdate[]): {
  events: NormalizedEvent[]
  subjects: SourceSubject[]
  maxUpdateId: number | null
} {
  const events: NormalizedEvent[] = []
  const subjectMap = new Map<string, SourceSubject>()
  let maxUpdateId: number | null = null

  if (!Array.isArray(updates)) return { events, subjects: [], maxUpdateId }
  for (const u of updates) {
    if (!u || typeof u !== 'object') continue
    if (typeof u.update_id === 'number' && Number.isFinite(u.update_id)) {
      maxUpdateId = maxUpdateId === null ? u.update_id : Math.max(maxUpdateId, u.update_id)
    }
    const msg = u.message ?? u.channel_post ?? u.edited_message ?? u.edited_channel_post
    if (!msg || typeof msg !== 'object' || !msg.chat || msg.chat.id == null) continue
    const subject = chatToSubject(msg.chat)
    subjectMap.set(subject.id, subject)

    const bodyParts: string[] = []
    if (msg.reply_to_message) {
      const q = str(msg.reply_to_message.text) || str(msg.reply_to_message.caption)
      if (q) bodyParts.push(`> ${q.slice(0, 160)}`)
    }
    const rawText = str(msg.text) || str(msg.caption)
    if (rawText) {
      bodyParts.push(forwardPrefix(msg) + rawText)
    } else if (msg.document?.file_name) {
      bodyParts.push(`${forwardPrefix(msg)}[文件] ${msg.document.file_name}`)
    } else if (msg.photo) {
      bodyParts.push(`${forwardPrefix(msg)}[图片]`)
    } else if (msg.voice) {
      bodyParts.push(`${forwardPrefix(msg)}[语音]`)
    } else if (msg.video) {
      bodyParts.push(`${forwardPrefix(msg)}[视频]`)
    }

    const text = clampText(bodyParts.join('\n'))
    if (!text) continue

    const isEdited = Boolean(u.edited_message || u.edited_channel_post)
    const actor = userLabel(msg.from) || str(msg.sender_chat?.title) || subject.label
    events.push({
      externalId: isEdited
        ? `tg:${msg.chat.id}:${msg.message_id}:u${u.update_id}`
        : `tg:${msg.chat.id}:${msg.message_id}`,
      occurredAt: toIsoMs((msg.date || 0) * 1000),
      kind: 'message',
      actor: actor.slice(0, 300),
      conversation: subject.label,
      title: '',
      text,
      subject,
    })
  }
  return { events, subjects: [...subjectMap.values()], maxUpdateId }
}

function apiUrl(config: Record<string, unknown>, token: string, method: string): string {
  const base = (str(config.apiBase) || DEFAULT_TG_API).replace(/\/+$/, '')
  return `${base}/bot${token}/${method}`
}

async function tgCall<T>(
  config: Record<string, unknown>,
  token: string,
  method: string,
  params: Record<string, unknown> | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(apiUrl(config, token, method), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params ?? {}),
      signal: fetchSignal(signal, timeoutMs),
    })
    if (res.status === 401 || res.status === 404) {
      throw new ProtocolError('E_CONNECTOR_AUTH', 'Invalid Telegram Bot Token')
    }
    if (res.status === 409) {
      // getUpdates conflicts with an active webhook (e.g. the bot is also used by another tool).
      throw new ProtocolError(
        'E_CONNECTOR_CONFIG',
        'This bot still has a webhook set, so long-polling cannot start. Remove it with the Bot API deleteWebhook, or use another bot.',
      )
    }
    if (isRetryableHttpStatus(res.status)) {
      let bodyRetryAfterSec: number | undefined
      if (res.status === 429) {
        const errBody = (await res.json().catch(() => ({}))) as { parameters?: { retry_after?: number } }
        if (typeof errBody.parameters?.retry_after === 'number') bodyRetryAfterSec = errBody.parameters.retry_after
      }
      const retryAfterMs = parseRetryAfterMs(res.headers, bodyRetryAfterSec)
      if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) continue
      throw new ProtocolError(
        'E_CONNECTOR_UNAVAILABLE',
        `Telegram API HTTP ${res.status}`,
        retryAfterMs !== null ? { retryAfterMs } : undefined,
      )
    }
    if (!res.ok) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Telegram API HTTP ${res.status}`)
    }
    let data: { ok?: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } }
    try {
      data = (await res.json()) as typeof data
    } catch {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'Telegram API returned malformed JSON')
    }
    if (!data || typeof data !== 'object' || !data.ok) {
      if (data?.error_code === 401 || data?.error_code === 404) {
        throw new ProtocolError('E_CONNECTOR_AUTH', data.description || 'Invalid Telegram Bot Token')
      }
      if (data?.error_code === 409 && /webhook/i.test(data.description ?? '')) {
        throw new ProtocolError(
          'E_CONNECTOR_CONFIG',
          'This bot still has a webhook set, so long-polling cannot start. Remove it with the Bot API deleteWebhook, or use another bot.',
        )
      }
      if (data?.error_code === 429) {
        const retryAfterMs = parseRetryAfterMs(res.headers, data.parameters?.retry_after)
        if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) continue
        throw new ProtocolError(
          'E_CONNECTOR_UNAVAILABLE',
          data.description || 'Telegram API rate limited',
          retryAfterMs !== null ? { retryAfterMs } : undefined,
        )
      }
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', data?.description || 'Telegram API error')
    }
    return data.result as T
  }
}

export const telegramConnector: CloudConnector = {
  provider: 'telegram_bot',

  async test(config, secret, fetchFn = fetch): Promise<ConnectorTestResult> {
    const token = str(secret.botToken)
    if (!token) {
      return { ok: false, subjects: [], errorCode: 'E_CONNECTOR_CONFIG', detail: 'Bot Token is required' }
    }
    try {
      const me = await tgCall<TgUser>(config, token, 'getMe', undefined, 10_000, undefined, fetchFn)
      const label = me.username ? `@${me.username}` : (me.first_name || 'Telegram Bot')
      // Peek non-destructively (no offset commit) to discover recent chats if any.
      let subjects: SourceSubject[] = []
      try {
        const updates = await tgCall<TgUpdate[]>(config, token, 'getUpdates', { timeout: 0, limit: 50 }, 8_000, undefined, fetchFn)
        subjects = parseTgUpdates(updates ?? []).subjects
      } catch { /* ignore peek failure (e.g. webhook active) */ }
      return { ok: true, accountLabel: label, subjects }
    } catch (err) {
      if (err instanceof ProtocolError) {
        return { ok: false, subjects: [], errorCode: err.code, detail: err.message }
      }
      return { ok: false, subjects: [], errorCode: 'E_CONNECTOR_UNAVAILABLE', detail: safeErrMsg(err) }
    }
  },

  async syncOnce(ctx): Promise<ConnectorSyncResult> {
    const token = str(ctx.secret.botToken)
    if (!token) throw new ProtocolError('E_CONNECTOR_AUTH', 'Missing Telegram Bot Token')
    let offset = ctx.state.cursor ? Number(ctx.state.cursor) : undefined
    const allEvents: NormalizedEvent[] = []
    const subjectMap = new Map<string, SourceSubject>()
    let maxUpdateId: number | null = null

    for (let page = 0; page < 5; page++) {
      if (ctx.signal.aborted) break
      const updates = await tgCall<TgUpdate[]>(
        ctx.config,
        token,
        'getUpdates',
        {
          ...(Number.isFinite(offset) ? { offset } : {}),
          timeout: 0,
          limit: 100,
          allowed_updates: ['message', 'edited_message', 'channel_post', 'edited_channel_post'],
        },
        12_000,
        ctx.signal,
        ctx.fetchFn,
      )
      const parsed = parseTgUpdates(updates ?? [])
      for (const s of parsed.subjects) subjectMap.set(s.id, s)
      allEvents.push(...parsed.events)
      if (parsed.maxUpdateId !== null) {
        const nextOffset = parsed.maxUpdateId + 1
        maxUpdateId = maxUpdateId === null ? parsed.maxUpdateId : Math.max(maxUpdateId, parsed.maxUpdateId)
        if (offset !== undefined && nextOffset <= offset) break
        offset = nextOffset
      }
      if (!Array.isArray(updates) || updates.length < 100) break
    }
    return {
      subjects: [...subjectMap.values()],
      events: allEvents,
      statePatch: {
        ...(maxUpdateId !== null ? { cursor: String(maxUpdateId + 1) } : {}),
        lastSyncAt: Date.now(),
      },
    }
  },

  async run(ctx): Promise<void> {
    const token = str(ctx.secret.botToken)
    if (!token) {
      await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', 'Missing Telegram Bot Token')
      await ctx.setStatus('auth_required', 'Missing Telegram Bot Token')
      return
    }
    const pollSec = Math.min(Math.max(num(ctx.config.pollTimeoutSec, 25), 1), 50)
    let offset = ctx.state.cursor ? Number(ctx.state.cursor) : undefined
    let backoffMs = 1_500
    await ctx.setStatus('connecting', null)

    while (!ctx.signal.aborted) {
      try {
        const updates = await tgCall<TgUpdate[]>(
          ctx.config,
          token,
          'getUpdates',
          {
            ...(Number.isFinite(offset) ? { offset } : {}),
            timeout: pollSec,
            limit: 100,
            allowed_updates: ['message', 'edited_message', 'channel_post', 'edited_channel_post'],
          },
          (pollSec + 10) * 1000,
          ctx.signal,
          ctx.fetchFn,
        )
        backoffMs = 1_500
        const parsed = parseTgUpdates(updates ?? [])
        const nextOffset = parsed.maxUpdateId !== null ? parsed.maxUpdateId + 1 : offset
        if (parsed.subjects.length > 0) await ctx.publishCatalog(parsed.subjects)
        if (parsed.events.length > 0) await ctx.ingest(parsed.events)
        // Advance offset ONLY AFTER publishCatalog & ingest succeed so Telegram never deletes un-ingested updates!
        offset = nextOffset
        await ctx.saveState({
          ...(offset !== undefined ? { cursor: String(offset) } : {}),
          lastSyncAt: Date.now(),
          status: 'connected',
          message: null,
        })
        await ctx.heartbeat('ok')
        await ctx.setStatus('connected', null)
      } catch (err) {
        if (ctx.signal.aborted) return
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', err.message)
          await ctx.setStatus('auth_required', err.message)
          return
        }
        const msg = safeErrMsg(err)
        ctx.log.warn({ sourceId: ctx.sourceId, err: msg }, 'telegram poll error')
        await ctx.heartbeat('error', 'E_CONNECTOR_UNAVAILABLE', msg)
        await ctx.setStatus('error', msg)
        await sleepAbortable(Math.max(backoffMs, retryAfterOf(err) ?? 0), ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 30_000)
      }
    }
  },
}
