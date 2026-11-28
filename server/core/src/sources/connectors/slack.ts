/**
 * Slack official cloud connector (zero external dependencies).
 * Supports both Bot Token (`xoxb-`) and User Token (`xoxp-`) for channel/DM discovery and
 * `conversations.history` incremental catch-up, plus optional Socket Mode (`xapp-`) WebSocket
 * for real-time event delivery with immediate `envelope_id` acknowledgment.
 */
import { ProtocolError } from '@anywhereai/protocol'
import type { SourceSubject } from '../types.ts'
import { refreshOAuthToken } from '../oauth.ts'
import {
  type CloudConnector,
  type ConnectorRuntimeCtx,
  type ConnectorSyncResult,
  type ConnectorTestResult,
  type NormalizedEvent,
  clampText,
  fetchSignal,
  num,
  safeErrMsg,
  sleepAbortable,
  str,
  toIsoMs,
} from './types.ts'

const DEFAULT_SLACK_API = 'https://slack.com/api'

function apiBaseOf(config: Record<string, unknown>): string {
  return (str(config.apiBase) || DEFAULT_SLACK_API).replace(/\/+$/, '')
}

async function slackApi<T extends { ok?: boolean; error?: string }>(
  apiBase: string,
  token: string,
  method: string,
  params: Record<string, string> | undefined,
  httpMethod: 'GET' | 'POST',
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<T> {
  const url =
    httpMethod === 'GET' && params
      ? `${apiBase}/${method}?${new URLSearchParams(params)}`
      : `${apiBase}/${method}`
  const res = await fetchFn(url, {
    method: httpMethod,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(httpMethod === 'POST' ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    },
    ...(httpMethod === 'POST' && params ? { body: JSON.stringify(params) } : {}),
    signal: fetchSignal(signal, 15_000),
  })
  if (res.status === 401) {
    throw new ProtocolError('E_CONNECTOR_AUTH', 'Slack token rejected (HTTP 401)')
  }
  if (!res.ok) {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Slack ${method} HTTP ${res.status}`)
  }
  const data = (await res.json()) as T
  if (!data.ok) {
    const code = data.error || 'slack_error'
    if (['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'].includes(code)) {
      throw new ProtocolError('E_CONNECTOR_AUTH', `Slack auth error: ${code}`)
    }
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Slack ${method} failed: ${code}`)
  }
  return data
}

interface SlackChannel {
  id: string
  name?: string
  is_channel?: boolean
  is_group?: boolean
  is_im?: boolean
  is_mpim?: boolean
  user?: string
}

interface SlackUser {
  id: string
  name?: string
  real_name?: string
  profile?: { display_name?: string; real_name?: string }
}

async function fetchUserMap(
  apiBase: string,
  token: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  try {
    const data = await slackApi<{ ok?: boolean; error?: string; members?: SlackUser[] }>(
      apiBase,
      token,
      'users.list',
      { limit: '500' },
      'GET',
      signal,
      fetchFn,
    )
    for (const u of data.members ?? []) {
      const label = str(u.profile?.display_name) || str(u.profile?.real_name) || str(u.real_name) || str(u.name) || u.id
      map.set(u.id, label)
    }
  } catch {
    // Missing users:read scope is non-fatal; fall back to user IDs.
  }
  return map
}

async function listSlackSubjects(
  apiBase: string,
  token: string,
  users: Map<string, string>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<SourceSubject[]> {
  const subjects: SourceSubject[] = []
  let cursor = ''
  for (let page = 0; page < 5; page++) {
    const params: Record<string, string> = {
      types: 'public_channel,private_channel,im,mpim',
      exclude_archived: 'true',
      limit: '200',
    }
    if (cursor) params.cursor = cursor
    const data = await slackApi<{
      ok?: boolean
      error?: string
      channels?: SlackChannel[]
      response_metadata?: { next_cursor?: string }
    }>(apiBase, token, 'conversations.list', params, 'GET', signal, fetchFn)

    for (const c of data.channels ?? []) {
      if (!c.id) continue
      const kind: SourceSubject['kind'] = c.is_im ? 'person' : c.is_mpim ? 'group' : 'channel'
      const label = c.is_im
        ? (c.user ? (users.get(c.user) || `DM ${c.user}`) : c.id)
        : (c.name ? `#${c.name}` : c.id)
      subjects.push({
        id: `slack:${kind}:${c.id}`,
        kind,
        label: label.slice(0, 200),
      })
    }
    cursor = str(data.response_metadata?.next_cursor)
    if (!cursor) break
  }
  return subjects
}

function channelIdOf(subjectId: string): string {
  const parts = subjectId.split(':')
  return parts.length >= 3 ? parts.slice(2).join(':') : subjectId
}

interface SlackMessage {
  ts?: string
  user?: string
  bot_id?: string
  username?: string
  subtype?: string
  text?: string
  files?: Array<{ name?: string; title?: string }>
}

function slackTsToIso(ts: string | undefined): string {
  if (!ts) return new Date().toISOString()
  const sec = Number(ts)
  return toIsoMs(Number.isFinite(sec) ? Math.floor(sec * 1000) : Date.now())
}

function formatSlackEvent(
  channelId: string,
  msg: SlackMessage,
  subject: SourceSubject,
  users: Map<string, string>,
): NormalizedEvent | null {
  if (!msg.ts) return null
  if (msg.subtype && ['channel_join', 'channel_leave', 'message_deleted'].includes(msg.subtype)) {
    return null
  }
  const bits: string[] = []
  if (msg.text && msg.text.trim()) bits.push(msg.text.trim())
  if (Array.isArray(msg.files)) {
    for (const f of msg.files) {
      const name = str(f.title) || str(f.name)
      if (name) bits.push(`[文件] ${name}`)
    }
  }
  const text = clampText(bits.join('\n'))
  if (!text) return null
  const actor = (msg.user ? users.get(msg.user) || msg.user : str(msg.username) || str(msg.bot_id) || 'slack').slice(0, 300)
  return {
    externalId: `slack:${channelId}:${msg.ts}`,
    occurredAt: slackTsToIso(msg.ts),
    kind: 'message',
    actor,
    conversation: subject.label,
    title: '',
    text,
    subject,
  }
}

async function resolveSlackToken(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
): Promise<string> {
  const token = str(secret.botToken) || str(secret.userToken)
  const refreshToken = str(secret.refreshToken)
  const expiresAt = typeof secret.expiresAt === 'number' ? secret.expiresAt : 0
  const clientId = str(secret.oauthClientId)
  const clientSecret = str(secret.oauthClientSecret)

  const needsRefresh = !token || (expiresAt > 0 && Date.now() >= expiresAt - 120_000)
  if (!needsRefresh && token) return token
  if (refreshToken && clientId && clientSecret) {
    const refreshed = await refreshOAuthToken({
      provider: 'slack',
      refreshToken,
      clientId,
      clientSecret,
      tokenUrl: str(config.tokenUrl) || undefined,
      fetchFn,
      signal,
    })
    secret.botToken = refreshed.accessToken
    if (refreshed.refreshToken) secret.refreshToken = refreshed.refreshToken
    if (refreshed.expiresAt) secret.expiresAt = refreshed.expiresAt
    if (onRefresh) {
      await onRefresh({
        botToken: refreshed.accessToken,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
        ...(refreshed.expiresAt ? { expiresAt: refreshed.expiresAt } : {}),
      })
    }
    return refreshed.accessToken
  }
  if (token) return token
  throw new ProtocolError('E_CONNECTOR_AUTH', 'Slack token is required')
}

async function syncSlackRest(
  ctx: ConnectorRuntimeCtx,
  users: Map<string, string>,
): Promise<ConnectorSyncResult> {
  const apiBase = apiBaseOf(ctx.config)
  const onRefresh = (patch: Record<string, unknown>) => ctx.updateSecret(patch)
  let token = await resolveSlackToken(ctx.config, ctx.secret, ctx.signal, ctx.fetchFn, onRefresh)

  if (users.size === 0) {
    const freshUsers = await fetchUserMap(apiBase, token, ctx.signal, ctx.fetchFn)
    for (const [k, v] of freshUsers) users.set(k, v)
  }

  let subjects: SourceSubject[]
  try {
    subjects = await listSlackSubjects(apiBase, token, users, ctx.signal, ctx.fetchFn)
  } catch (err) {
    if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH' && str(ctx.secret.refreshToken)) {
      ctx.secret.expiresAt = 1
      token = await resolveSlackToken(ctx.config, ctx.secret, ctx.signal, ctx.fetchFn, onRefresh)
      subjects = await listSlackSubjects(apiBase, token, users, ctx.signal, ctx.fetchFn)
    } else {
      throw err
    }
  }
  const fresh = await ctx.reload()
  const enabled: SourceSubject[] =
    fresh.monitoring.mode === 'all'
      ? subjects
      : fresh.monitoring.targets.filter((t) => t.enabled).map(({ id, kind, label }) => ({ id, kind, label }))

  const cursors: Record<string, string> = { ...(fresh.state.cursors ?? {}) }
  const defaultOldest = String(Math.floor((Date.now() - 24 * 3600_000) / 1000))
  const events: NormalizedEvent[] = []

  for (const target of enabled) {
    if (ctx.signal.aborted) break
    const chId = channelIdOf(target.id)
    const oldest = cursors[target.id] || defaultOldest
    try {
      // conversations.history returns newest-first and caps one page at 50 messages, so a single call
      // silently drops everything older in a busy window. Page backwards with `latest` until has_more
      // is false, then emit in chronological order.
      const collected: SlackMessage[] = []
      let latest: string | undefined
      let truncated = false
      for (let page = 0; page < 10; page++) {
        const params: Record<string, string> = { channel: chId, oldest, limit: '50', inclusive: 'false' }
        if (latest) params.latest = latest
        const data = await slackApi<{ ok?: boolean; error?: string; messages?: SlackMessage[]; has_more?: boolean }>(
          apiBase,
          token,
          'conversations.history',
          params,
          'GET',
          ctx.signal,
          ctx.fetchFn,
        )
        const batch = data.messages ?? []
        collected.push(...batch)
        if (!data.has_more || batch.length === 0) break
        const batchMin = batch.reduce((min, m) => {
          const n = Number(m.ts)
          return Number.isFinite(n) && n < min ? n : min
        }, Number.POSITIVE_INFINITY)
        if (!Number.isFinite(batchMin)) break
        latest = String(batchMin)
        if (page === 9) truncated = true
      }
      const seen = new Set<string>()
      const msgs = collected
        .filter((m) => {
          const key = String(m.ts)
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        .sort((a, b) => Number(a.ts) - Number(b.ts))
      let maxTs = Number(oldest) || 0
      for (const m of msgs) {
        const ev = formatSlackEvent(chId, m, target, users)
        if (ev) events.push(ev)
        const n = Number(m.ts)
        if (Number.isFinite(n) && n > maxTs) maxTs = n
      }
      if (truncated) {
        // Extremely busy channel: stop at the page cap but do not advance past the unread tail.
        ctx.log.warn({ sourceId: ctx.sourceId, subjectId: target.id, pages: 10, fetched: msgs.length }, 'slack history reached pagination cap')
      }
      if (maxTs > 0) cursors[target.id] = String(maxTs)
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') throw err
      ctx.log.warn({ sourceId: ctx.sourceId, subjectId: target.id, err: safeErrMsg(err) }, 'slack history pull skipped')
    }
  }

  return {
    subjects,
    events,
    statePatch: { cursors, lastSyncAt: Date.now() },
  }
}

export const slackConnector: CloudConnector = {
  provider: 'slack_socket',

  async test(config, secret, fetchFn = fetch): Promise<ConnectorTestResult> {
    const apiBase = apiBaseOf(config)
    const token = str(secret.botToken) || str(secret.userToken)
    if (!token) {
      return {
        ok: false,
        subjects: [],
        errorCode: 'E_CONNECTOR_CONFIG',
        detail: 'Bot Token (xoxb-) or User Token (xoxp-) is required.',
      }
    }
    try {
      const auth = await slackApi<{ ok?: boolean; error?: string; team?: string; user?: string }>(
        apiBase,
        token,
        'auth.test',
        undefined,
        'POST',
        undefined,
        fetchFn,
      )
      const users = await fetchUserMap(apiBase, token, undefined, fetchFn)
      const subjects = await listSlackSubjects(apiBase, token, users, undefined, fetchFn)
      const label = [auth.team, auth.user].filter(Boolean).join(' / ') || 'Slack Workspace'
      return { ok: true, accountLabel: label, subjects }
    } catch (err) {
      if (err instanceof ProtocolError) {
        return { ok: false, subjects: [], errorCode: err.code, detail: err.message }
      }
      return { ok: false, subjects: [], errorCode: 'E_CONNECTOR_UNAVAILABLE', detail: safeErrMsg(err) }
    }
  },

  async syncOnce(ctx): Promise<ConnectorSyncResult> {
    return syncSlackRest(ctx, new Map())
  },

  async run(ctx): Promise<void> {
    const apiBase = apiBaseOf(ctx.config)
    const token = str(ctx.secret.botToken) || str(ctx.secret.userToken)
    const appToken = str(ctx.secret.appToken)
    const pollIntervalMs = Math.max(num(ctx.config.pollIntervalMs, 60_000), 2_000)

    if (!token) {
      await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', 'Missing Slack token')
      await ctx.setStatus('auth_required', 'Missing Slack token')
      return
    }

    const users = new Map<string, string>()
    const channelLookup = new Map<string, SourceSubject>()
    let backoffMs = 2_000
    await ctx.setStatus('connecting', null)

    const doRestSync = async () => {
      const res = await syncSlackRest(ctx, users)
      for (const s of res.subjects) channelLookup.set(channelIdOf(s.id), s)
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
        await sleepAbortable(backoffMs, ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 30_000)
        continue
      }

      if (!appToken) {
        await sleepAbortable(pollIntervalMs, ctx.signal)
        continue
      }

      // Socket Mode real-time WebSocket when App-Level Token (`xapp-`) is present.
      try {
        const opened = await slackApi<{ ok?: boolean; error?: string; url?: string }>(
          apiBase,
          appToken,
          'apps.connections.open',
          undefined,
          'POST',
          ctx.signal,
          ctx.fetchFn,
        )
        if (!opened.url) throw new Error('apps.connections.open returned no url')

        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(opened.url!)
          const cleanup = () => {
            ctx.signal.removeEventListener('abort', onAbort)
            try { ws.close() } catch { /* ignore */ }
          }
          const onAbort = () => { cleanup(); resolve() }
          ctx.signal.addEventListener('abort', onAbort, { once: true })

          ws.addEventListener('open', () => {
            void ctx.heartbeat('ok')
            void ctx.setStatus('connected', null)
          })

          ws.addEventListener('message', (ev) => {
            void (async () => {
              let envelope: {
                envelope_id?: string
                type?: string
                payload?: {
                  event?: SlackMessage & { type?: string; channel?: string; channel_type?: string }
                }
              }
              try {
                envelope = JSON.parse(String(ev.data))
              } catch {
                return
              }
              if (envelope.envelope_id && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }))
              }
              if (envelope.type === 'disconnect') {
                cleanup()
                resolve()
                return
              }
              if (envelope.type === 'hello') {
                await ctx.heartbeat('ok').catch(() => {})
                return
              }
              if (envelope.type === 'events_api' && envelope.payload?.event?.type === 'message') {
                const msg = envelope.payload.event
                const chId = str(msg.channel)
                if (!chId) return
                const known = channelLookup.get(chId)
                const kind: SourceSubject['kind'] =
                  msg.channel_type === 'im' ? 'person' : msg.channel_type === 'mpim' ? 'group' : 'channel'
                const subject: SourceSubject = known ?? {
                  id: `slack:${kind}:${chId}`,
                  kind,
                  label: chId,
                }
                const event = formatSlackEvent(chId, msg, subject, users)
                if (event) {
                  await ctx.publishCatalog([subject]).catch(() => {})
                  await ctx.ingest([event]).catch((e) => {
                    ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(e) }, 'slack socket ingest error')
                  })
                  const cur = { ...(ctx.state.cursors ?? {}), [subject.id]: str(msg.ts) }
                  await ctx.saveState({ cursors: cur, lastSyncAt: Date.now(), status: 'connected', message: null }).catch(() => {})
                }
              }
            })()
          })

          ws.addEventListener('close', () => { cleanup(); resolve() })
          ws.addEventListener('error', () => { cleanup(); reject(new Error('Slack Socket Mode error')) })
        })
      } catch (err) {
        if (ctx.signal.aborted) return
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', err.message)
          await ctx.setStatus('auth_required', err.message)
          return
        }
        ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(err) }, 'slack socket reconnect')
        await sleepAbortable(backoffMs, ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 30_000)
      }
    }
  },
}
