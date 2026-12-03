/**
 * Discord Official Bot cloud connector (zero external dependencies).
 * Discovers guilds & text channels via REST v10, catches up via `after=<snowflake>`,
 * and listens 24/7 via Discord Gateway WebSocket (Hello / Heartbeat / Identify / Resume / MESSAGE_CREATE).
 * Official Bot accounts only (user self-bots are prohibited by Discord ToS).
 */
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
  waitTransientRetry,
} from './types.ts'

const DEFAULT_DISCORD_API = 'https://discord.com/api/v10'
// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15)
const DEFAULT_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15)

function apiBaseOf(config: Record<string, unknown>): string {
  return (str(config.apiBase) || DEFAULT_DISCORD_API).replace(/\/+$/, '')
}

async function discordApi<T>(
  apiBase: string,
  botToken: string,
  path: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(`${apiBase}${path}`, {
      method: 'GET',
      headers: {
        Authorization: `Bot ${botToken}`,
        'User-Agent': 'AnywhereAI-Bot (https://anywhereai.local, 1.0)',
      },
      signal: fetchSignal(signal, 15_000),
    })
    if (res.status === 401) {
      throw new ProtocolError('E_CONNECTOR_AUTH', 'Discord Bot Token rejected (HTTP 401)')
    }
    if (res.status === 403) {
      // HTTP 403 on a channel or guild means Missing Access/Permissions, NOT an invalid Bot Token.
      throw new ProtocolError('E_CONNECTOR_CONFIG', `Discord Bot lacks permission for ${path} (HTTP 403)`)
    }
    if (isRetryableHttpStatus(res.status)) {
      let bodyRetryAfterSec: number | undefined
      if (res.status === 429) {
        const errBody = (await res.json().catch(() => ({}))) as { retry_after?: number }
        if (typeof errBody.retry_after === 'number') bodyRetryAfterSec = errBody.retry_after
      }
      const retryAfterMs = parseRetryAfterMs(res.headers, bodyRetryAfterSec)
      if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) continue
      throw new ProtocolError(
        'E_CONNECTOR_UNAVAILABLE',
        `Discord REST ${path} HTTP ${res.status}`,
        retryAfterMs !== null ? { retryAfterMs } : undefined,
      )
    }
    if (!res.ok) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Discord REST ${path} HTTP ${res.status}`)
    }
    return (await res.json()) as T
  }
}

interface DiscordUser {
  id: string
  username?: string
  global_name?: string
  bot?: boolean
}

interface DiscordGuild {
  id: string
  name: string
}

interface DiscordChannel {
  id: string
  type: number // 0=GUILD_TEXT, 1=DM, 5=GUILD_ANNOUNCEMENT, 11/12=threads
  name?: string
}

interface DiscordMessage {
  id: string
  channel_id: string
  timestamp?: string
  content?: string
  author?: DiscordUser
  attachments?: Array<{ filename?: string }>
  embeds?: Array<{ title?: string; description?: string }>
  referenced_message?: {
    content?: string
    author?: DiscordUser
  } | null
  message_snapshots?: Array<{
    message?: {
      content?: string
      attachments?: Array<{ filename?: string }>
      embeds?: Array<{ title?: string; description?: string }>
    }
  }>
}

function compareSnowflake(a: string, b: string): number {
  try {
    const ba = BigInt(a)
    const bb = BigInt(b)
    return ba < bb ? -1 : ba > bb ? 1 : 0
  } catch {
    return a.localeCompare(b)
  }
}

async function discoverDiscordChannels(
  apiBase: string,
  botToken: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
  onlyGuildId?: string,
): Promise<SourceSubject[]> {
  const allGuilds = await discordApi<DiscordGuild[]>(apiBase, botToken, '/users/@me/guilds?limit=50', signal, fetchFn)
  const guilds = onlyGuildId ? (allGuilds ?? []).filter((g) => g.id === onlyGuildId) : (allGuilds ?? [])
  const subjects: SourceSubject[] = []
  for (const g of guilds) {
    try {
      const channels = await discordApi<DiscordChannel[]>(apiBase, botToken, `/guilds/${g.id}/channels`, signal, fetchFn)
      for (const ch of channels ?? []) {
        if (![0, 5, 11, 12].includes(ch.type)) continue
        subjects.push({
          id: `discord:channel:${ch.id}`,
          kind: 'channel',
          label: `${g.name} / #${ch.name || ch.id}`.slice(0, 200),
        })
      }
    } catch {
      // Skip guilds where channel listing fails.
    }
  }
  return subjects
}

function channelIdFromSubject(subjectId: string): string {
  const parts = subjectId.split(':')
  return parts.length >= 3 ? parts.slice(2).join(':') : subjectId
}

function formatDiscordMessage(msg: DiscordMessage, subject: SourceSubject): NormalizedEvent | null {
  const bits: string[] = []
  if (msg.referenced_message && typeof msg.referenced_message === 'object') {
    const refContent = str(msg.referenced_message.content)
    const refAuthor = str(msg.referenced_message.author?.global_name) || str(msg.referenced_message.author?.username)
    if (refContent) {
      bits.push(`> ${refAuthor ? `${refAuthor}: ` : ''}${refContent.slice(0, 200)}`)
    }
  }
  if (msg.content && msg.content.trim()) bits.push(msg.content.trim())
  for (const a of msg.attachments ?? []) {
    if (a?.filename) bits.push(`[附件] ${a.filename}`)
  }
  for (const e of msg.embeds ?? []) {
    if (!e || typeof e !== 'object') continue
    const summary = [e.title, e.description].filter(Boolean).join(': ').trim()
    if (summary) bits.push(summary)
  }
  for (const snap of msg.message_snapshots ?? []) {
    const sm = snap?.message
    if (!sm || typeof sm !== 'object') continue
    const snapBits: string[] = []
    if (sm.content && sm.content.trim()) snapBits.push(sm.content.trim())
    for (const a of sm.attachments ?? []) {
      if (a?.filename) snapBits.push(`[附件] ${a.filename}`)
    }
    for (const e of sm.embeds ?? []) {
      if (!e || typeof e !== 'object') continue
      const summary = [e.title, e.description].filter(Boolean).join(': ').trim()
      if (summary) snapBits.push(summary)
    }
    if (snapBits.length > 0) bits.push(`[转发] ${snapBits.join('\n')}`)
  }
  const text = clampText(bits.join('\n'))
  if (!text) return null
  const author = (str(msg.author?.global_name) || str(msg.author?.username) || str(msg.author?.id) || 'discord').slice(0, 300)
  const ts = msg.timestamp && Number.isFinite(Date.parse(msg.timestamp))
    ? new Date(Date.parse(msg.timestamp)).toISOString()
    : new Date().toISOString()
  return {
    externalId: `discord:${msg.channel_id}:${msg.id}`,
    occurredAt: ts,
    kind: 'message',
    actor: author,
    conversation: subject.label,
    title: '',
    text,
    subject,
  }
}

async function syncDiscordRest(ctx: ConnectorRuntimeCtx): Promise<ConnectorSyncResult> {
  const apiBase = apiBaseOf(ctx.config)
  const botToken = str(ctx.secret.botToken)
  if (!botToken) throw new ProtocolError('E_CONNECTOR_AUTH', 'Discord Bot Token is required')

  const onlyGuildId = str(ctx.config.guildId) || undefined
  const subjects = await discoverDiscordChannels(apiBase, botToken, ctx.signal, ctx.fetchFn, onlyGuildId)
  const fresh = await ctx.reload()
  const enabled: SourceSubject[] =
    fresh.monitoring.mode === 'all'
      ? subjects
      : fresh.monitoring.targets.filter((t) => t.enabled).map(({ id, kind, label }) => ({ id, kind, label }))

  const cursors: Record<string, string> = { ...(fresh.state.cursors ?? {}) }
  const events: NormalizedEvent[] = []
  const failures: unknown[] = []

  for (const target of enabled) {
    if (ctx.signal.aborted) break
    const chId = channelIdFromSubject(target.id)
    let after = cursors[target.id] || ''
    try {
      const seen = new Set<string>()
      const collected: DiscordMessage[] = []
      const maxPages = after ? 10 : 1
      for (let page = 0; page < maxPages; page++) {
        const qs = after ? `?after=${encodeURIComponent(after)}&limit=50` : '?limit=25'
        const msgs = await discordApi<DiscordMessage[]>(apiBase, botToken, `/channels/${chId}/messages${qs}`, ctx.signal, ctx.fetchFn)
        const batch = Array.isArray(msgs) ? msgs.filter((m) => m && typeof m.id === 'string' && m.id.length > 0) : []
        if (batch.length === 0) break
        let batchMax = after
        for (const m of batch) {
          if (!seen.has(m.id)) {
            seen.add(m.id)
            collected.push(m)
          }
          if (!batchMax || compareSnowflake(m.id, batchMax) > 0) batchMax = m.id
        }
        if (!after || batch.length < 50 || batchMax === after) break
        after = batchMax
      }
      // Discord returns newest-first; sort ascending by snowflake id.
      const ordered = collected.sort((a, b) => compareSnowflake(a.id, b.id))
      let maxId = cursors[target.id] || ''
      for (const m of ordered) {
        if (!maxId || compareSnowflake(m.id, maxId) > 0) maxId = m.id
        const ev = formatDiscordMessage(m, target)
        if (ev) events.push(ev)
      }
      if (maxId) cursors[target.id] = maxId
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') throw err
      failures.push(err)
      ctx.log.warn({ sourceId: ctx.sourceId, subjectId: target.id, err: safeErrMsg(err) }, 'discord channel pull skipped')
    }
  }

  if (enabled.length > 0 && failures.length === enabled.length) {
    const first = failures[0]
    if (first instanceof ProtocolError) throw first
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', safeErrMsg(first))
  }

  return {
    subjects,
    events,
    statePatch: { cursors, lastSyncAt: Date.now() },
  }
}

export const discordConnector: CloudConnector = {
  provider: 'discord_bot',

  async test(config, secret, fetchFn = fetch): Promise<ConnectorTestResult> {
    const apiBase = apiBaseOf(config)
    const botToken = str(secret.botToken)
    if (!botToken) {
      return { ok: false, subjects: [], errorCode: 'E_CONNECTOR_CONFIG', detail: 'Discord Bot Token is required.' }
    }
    try {
      const me = await discordApi<DiscordUser>(apiBase, botToken, '/users/@me', undefined, fetchFn)
      const onlyGuildId = str(config.guildId) || undefined
      const subjects = await discoverDiscordChannels(apiBase, botToken, undefined, fetchFn, onlyGuildId)
      return {
        ok: true,
        accountLabel: me.username ? `@${me.username}` : 'Discord Bot',
        subjects,
      }
    } catch (err) {
      if (err instanceof ProtocolError) {
        return { ok: false, subjects: [], errorCode: err.code, detail: err.message }
      }
      return { ok: false, subjects: [], errorCode: 'E_CONNECTOR_UNAVAILABLE', detail: safeErrMsg(err) }
    }
  },

  async syncOnce(ctx): Promise<ConnectorSyncResult> {
    return syncDiscordRest(ctx)
  },

  async run(ctx): Promise<void> {
    const apiBase = apiBaseOf(ctx.config)
    const botToken = str(ctx.secret.botToken)
    const pollIntervalMs = Math.max(num(ctx.config.pollIntervalMs, 60_000), 2_000)
    const preferGateway = ctx.config.syncMode !== 'poll'

    if (!botToken) {
      await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', 'Missing Discord Bot Token')
      await ctx.setStatus('auth_required', 'Missing Discord Bot Token')
      return
    }

    const channelLookup = new Map<string, SourceSubject>()
    let backoffMs = 2_000
    let sessionId: string | null = null
    let resumeUrl: string | null = null
    let lastSeq: number | null = null
    let selfBotId: string | null = null
    await ctx.setStatus('connecting', null)

    const doRestSync = async () => {
      const res = await syncDiscordRest(ctx)
      for (const s of res.subjects) channelLookup.set(channelIdFromSubject(s.id), s)
      if (res.subjects.length > 0) await ctx.publishCatalog(res.subjects)
      if (res.events.length > 0) await ctx.ingest(res.events)
      if (res.statePatch) await ctx.saveState({ ...res.statePatch, status: 'connected', message: null })
      await ctx.heartbeat('ok')
      await ctx.setStatus('connected', null)
    }

    while (!ctx.signal.aborted) {
      try {
        await doRestSync()
        backoffMs = 2_000
      } catch (err) {
        if (ctx.signal.aborted) return
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', err.message)
          await ctx.setStatus('auth_required', err.message)
          return
        }
        const msg = safeErrMsg(err)
        await ctx.heartbeat('error', 'E_CONNECTOR_UNAVAILABLE', msg)
        await ctx.setStatus('error', msg)
        await sleepAbortable(Math.max(backoffMs, retryAfterOf(err) ?? 0), ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 30_000)
        continue
      }

      if (!preferGateway) {
        await sleepAbortable(pollIntervalMs, ctx.signal)
        continue
      }

      let gwUrl: string
      const currentResumeUrl = resumeUrl as string | null
      const usingResume = Boolean(currentResumeUrl && sessionId)
      try {
        if (usingResume && currentResumeUrl) {
          gwUrl = currentResumeUrl.includes('?') ? currentResumeUrl : `${currentResumeUrl}?v=10&encoding=json`
        } else {
          const gw = await discordApi<{ url?: string }>(apiBase, botToken, '/gateway/bot', ctx.signal, ctx.fetchFn)
          if (!gw?.url) throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'Discord /gateway/bot returned no url')
          gwUrl = gw.url.includes('?') ? gw.url : `${gw.url}?v=10&encoding=json`
        }
      } catch (err) {
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', err.message)
          await ctx.setStatus('auth_required', err.message)
          return
        }
        await sleepAbortable(pollIntervalMs, ctx.signal)
        continue
      }

      try {
        const fatalAuth = await new Promise<string | null>((resolve, reject) => {
          const ws = new WebSocket(gwUrl)
          let hbTimer: ReturnType<typeof setInterval> | undefined

          const cleanup = () => {
            if (hbTimer) { clearInterval(hbTimer); hbTimer = undefined }
            ctx.signal.removeEventListener('abort', onAbort)
            try { ws.close() } catch { /* ignore */ }
          }
          const onAbort = () => { cleanup(); resolve(null) }
          ctx.signal.addEventListener('abort', onAbort, { once: true })

          ws.addEventListener('message', (ev) => {
            void (async () => {
              try {
                let pkt: { op: number; s?: number | null; t?: string | null; d?: Record<string, unknown> }
                try {
                  pkt = JSON.parse(String(ev.data))
                } catch {
                  return
                }
                if (!pkt || typeof pkt !== 'object' || Array.isArray(pkt)) return
                if (typeof pkt.s === 'number') lastSeq = pkt.s

                if (pkt.op === 10) {
                  // Hello -> start heartbeat and Identify/Resume
                  const interval = Math.max(Number(pkt.d?.heartbeat_interval || 41250), 2_000)
                  if (hbTimer) clearInterval(hbTimer)
                  hbTimer = setInterval(() => {
                    if (ws.readyState === WebSocket.OPEN) {
                      ws.send(JSON.stringify({ op: 1, d: lastSeq }))
                      void ctx.heartbeat('ok')
                    }
                  }, interval)
                  hbTimer.unref?.()

                  if (sessionId && lastSeq !== null) {
                    ws.send(JSON.stringify({ op: 6, d: { token: botToken, session_id: sessionId, seq: lastSeq } }))
                  } else {
                    ws.send(JSON.stringify({
                      op: 2,
                      d: {
                        token: botToken,
                        intents: DEFAULT_INTENTS,
                        properties: { os: 'linux', browser: 'anywhereai', device: 'anywhereai' },
                      },
                    }))
                  }
                } else if (pkt.op === 1) {
                  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 1, d: lastSeq }))
                } else if (pkt.op === 7) {
                  cleanup(); resolve(null)
                } else if (pkt.op === 9) {
                  sessionId = null; resumeUrl = null; lastSeq = null
                  cleanup(); resolve(null)
                } else if (pkt.op === 0 && pkt.t === 'READY') {
                  sessionId = str(pkt.d?.session_id) || null
                  resumeUrl = str(pkt.d?.resume_gateway_url) || null
                  selfBotId = str((pkt.d?.user as { id?: string } | undefined)?.id) || null
                  await ctx.heartbeat('ok').catch(() => {})
                  await ctx.setStatus('connected', null).catch(() => {})
                } else if (pkt.op === 0 && pkt.t === 'MESSAGE_CREATE' && pkt.d) {
                  const msg = pkt.d as unknown as DiscordMessage
                  if (!msg.id || !msg.channel_id) return
                  if (selfBotId && msg.author?.id === selfBotId) return
                  const known = channelLookup.get(msg.channel_id)
                  const subject: SourceSubject = known ?? {
                    id: `discord:channel:${msg.channel_id}`,
                    kind: 'channel',
                    label: `#${msg.channel_id}`,
                  }
                  const event = formatDiscordMessage(msg, subject)
                  if (event) {
                    await ctx.publishCatalog([subject]).catch(() => {})
                    await ctx.ingest([event]).catch((e) => {
                      ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(e) }, 'discord gateway ingest error')
                    })
                    const prevId = ctx.state.cursors?.[subject.id]
                    const cur = !prevId || compareSnowflake(msg.id, prevId) > 0
                      ? { [subject.id]: msg.id }
                      : undefined
                    await ctx.saveState({
                      ...(cur ? { cursors: cur } : {}),
                      lastSyncAt: Date.now(),
                      status: 'connected',
                      message: null,
                    }).catch(() => {})
                  }
                }
              } catch (err) {
                ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(err) }, 'discord gateway packet error')
              }
            })()
          })

          ws.addEventListener('close', (ev) => {
            cleanup()
            if (ev.code === 4004) {
              resolve('Discord Bot Token authentication failed (4004)')
              return
            }
            if (ev.code === 4014) {
              resolve('Discord Message Content Intent is disabled in Developer Portal (4014)')
              return
            }
            if (ev.code === 4007 || ev.code === 4009) {
              sessionId = null; resumeUrl = null; lastSeq = null
            }
            resolve(null)
          })
          ws.addEventListener('error', () => {
            cleanup()
            if (usingResume) {
              sessionId = null; resumeUrl = null; lastSeq = null
            }
            reject(new Error('Discord Gateway WebSocket error'))
          })
        })

        if (fatalAuth) {
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', fatalAuth)
          await ctx.setStatus('auth_required', fatalAuth)
          return
        }
      } catch (err) {
        if (ctx.signal.aborted) return
        ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(err) }, 'discord gateway reconnect')
        await sleepAbortable(backoffMs, ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 30_000)
      }
    }
  },
}
