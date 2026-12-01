/**
 * Outlook / Microsoft 365 official Graph API OAuth2 connector (zero external dependencies, strictly read-only).
 * Uses `Mail.Read offline_access` with `Prefer: outlook.body-content-type="text"` and never toggles `isRead`.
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
} from './types.ts'

const DEFAULT_GRAPH_API = 'https://graph.microsoft.com/v1.0/me'

interface GraphFolder {
  id: string
  displayName: string
  wellKnownName?: string
}

interface GraphMessage {
  id: string
  subject?: string
  receivedDateTime?: string
  bodyPreview?: string
  body?: { content?: string; contentType?: string }
  from?: { emailAddress?: { name?: string; address?: string } }
  conversationId?: string
}

function apiBaseOf(config: Record<string, unknown>): string {
  return (str(config.apiBase) || DEFAULT_GRAPH_API).replace(/\/+$/, '')
}

async function ensureFreshToken(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
): Promise<string> {
  const accessToken = str(secret.accessToken)
  const refreshToken = str(secret.refreshToken)
  const expiresAt = typeof secret.expiresAt === 'number' ? secret.expiresAt : 0
  const clientId = str(secret.oauthClientId)
  const clientSecret = str(secret.oauthClientSecret)

  const needsRefresh = !accessToken || (expiresAt > 0 && Date.now() >= expiresAt - 120_000)
  if (!needsRefresh && accessToken) return accessToken
  if (!refreshToken || !clientId || !clientSecret) {
    if (accessToken) return accessToken
    throw new ProtocolError('E_CONNECTOR_AUTH', 'Outlook OAuth token expired and no refresh token is available')
  }
  const refreshed = await refreshOAuthToken({
    provider: 'microsoft',
    refreshToken,
    clientId,
    clientSecret,
    tokenUrl: str(config.tokenUrl) || undefined,
    fetchFn,
    signal,
  })
  secret.accessToken = refreshed.accessToken
  if (refreshed.refreshToken) secret.refreshToken = refreshed.refreshToken
  if (refreshed.expiresAt) secret.expiresAt = refreshed.expiresAt
  if (onRefresh) {
    await onRefresh({
      accessToken: refreshed.accessToken,
      ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
      ...(refreshed.expiresAt ? { expiresAt: refreshed.expiresAt } : {}),
    })
  }
  return refreshed.accessToken
}

async function graphApi<T>(
  apiBase: string,
  token: string,
  path: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<T> {
  const res = await fetchFn(`${apiBase}${path}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Prefer: 'outlook.body-content-type="text"',
    },
    signal: fetchSignal(signal, 20_000),
  })
  if (res.status === 401 || res.status === 403) {
    throw new ProtocolError('E_CONNECTOR_AUTH', `Microsoft Graph rejected credentials (HTTP ${res.status})`)
  }
  if (!res.ok) {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Microsoft Graph ${path} HTTP ${res.status}`)
  }
  return (await res.json()) as T
}

async function graphWithRefresh<T>(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  path: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
): Promise<T> {
  const apiBase = apiBaseOf(config)
  let token = await ensureFreshToken(config, secret, fetchFn, signal, onRefresh)
  try {
    return await graphApi<T>(apiBase, token, path, signal, fetchFn)
  } catch (err) {
    if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH' && str(secret.refreshToken)) {
      secret.expiresAt = 1
      token = await ensureFreshToken(config, secret, fetchFn, signal, onRefresh)
      return graphApi<T>(apiBase, token, path, signal, fetchFn)
    }
    throw err
  }
}

async function discoverOutlookFolders(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
): Promise<{ email: string; subjects: SourceSubject[] }> {
  const me = await graphWithRefresh<{ mail?: string; userPrincipalName?: string; displayName?: string }>(
    config,
    secret,
    '?$select=mail,userPrincipalName,displayName',
    signal,
    fetchFn,
    onRefresh,
  )
  const foldersRes = await graphWithRefresh<{ value?: GraphFolder[] }>(
    config,
    secret,
    '/mailFolders?$top=50',
    signal,
    fetchFn,
    onRefresh,
  )
  const skip = new Set(['deleteditems', 'junkemail', 'drafts', 'outbox'])
  const valid = (foldersRes.value ?? []).filter(
    (f) => !skip.has((f.wellKnownName || f.displayName || '').toLowerCase()),
  )
  // Keep Inbox first so default mode:'all' always picks Inbox reliably.
  valid.sort((a, b) => {
    const aInbox = (a.wellKnownName || a.displayName || '').toLowerCase() === 'inbox' ? 0 : 1
    const bInbox = (b.wellKnownName || b.displayName || '').toLowerCase() === 'inbox' ? 0 : 1
    return aInbox - bInbox
  })
  const subjects: SourceSubject[] = valid.map((f) => ({
    id: `outlook:folder:${f.id}`,
    kind: 'mailbox',
    label: f.displayName || f.wellKnownName || f.id,
  }))
  return {
    email: me.mail || me.userPrincipalName || me.displayName || str(config.email) || 'Outlook',
    subjects,
  }
}

function folderIdFromSubjectId(subjectId: string): string {
  return subjectId.startsWith('outlook:folder:') ? subjectId.slice('outlook:folder:'.length) : subjectId
}

export const outlookOAuthConnector: CloudConnector = {
  provider: 'outlook_oauth',

  async test(config, secret, fetchFn = fetch): Promise<ConnectorTestResult> {
    try {
      const { email, subjects } = await discoverOutlookFolders(config, { ...secret }, undefined, fetchFn)
      return { ok: true, accountLabel: email, subjects }
    } catch (err) {
      const code = err instanceof ProtocolError ? err.code : 'E_CONNECTOR_UNAVAILABLE'
      return { ok: false, subjects: [], errorCode: code, detail: safeErrMsg(err) }
    }
  },

  async syncOnce(ctx: ConnectorRuntimeCtx): Promise<ConnectorSyncResult> {
    const onRefresh = (patch: Record<string, unknown>) => ctx.updateSecret(patch)
    const { email, subjects } = await discoverOutlookFolders(
      ctx.config,
      ctx.secret,
      ctx.signal,
      ctx.fetchFn,
      onRefresh,
    )
    const inbox = subjects.find((s) => s.label.toLowerCase() === 'inbox') ?? subjects[0]
    const enabled =
      ctx.monitoring.mode === 'all'
        ? (inbox ? [inbox] : [])
        : ctx.monitoring.targets.filter((t) => t.enabled && (t.id.startsWith('outlook:folder:') || !t.id.includes(':')))

    const cursors: Record<string, string> = { ...(ctx.state.cursors ?? {}) }
    const events: NormalizedEvent[] = []
    const top = Math.min(50, Math.max(5, num(ctx.config.maxMessagesPerSync, 25)))

    for (const target of enabled) {
      if (ctx.signal.aborted) break
      const folderId = folderIdFromSubjectId(target.id)
      const prevIso = cursors[folderId] || ''
      const params = new URLSearchParams({
        $top: String(top),
        $orderby: 'receivedDateTime desc',
        $select: 'id,subject,receivedDateTime,bodyPreview,body,from,conversationId',
      })
      if (prevIso) {
        params.set('$filter', `receivedDateTime gt ${prevIso}`)
      }
      const listRes = await graphWithRefresh<{ value?: GraphMessage[] }>(
        ctx.config,
        ctx.secret,
        `/mailFolders/${encodeURIComponent(folderId)}/messages?${params.toString()}`,
        ctx.signal,
        ctx.fetchFn,
        onRefresh,
      )
      const msgs = (listRes.value ?? []).slice().reverse()
      let maxIso = prevIso

      for (const m of msgs) {
        const occurredAt = m.receivedDateTime || new Date().toISOString()
        if (prevIso && occurredAt <= prevIso) continue
        const subjectLine = m.subject?.trim() || '(No Subject)'
        const rawBody = (m.body?.content || m.bodyPreview || '').trim()
        const actor = m.from?.emailAddress?.name
          ? `${m.from.emailAddress.name} <${m.from.emailAddress.address || ''}>`
          : m.from?.emailAddress?.address
        events.push({
          externalId: `outlook:${m.id}`,
          occurredAt,
          kind: 'email',
          subject: { id: target.id, kind: 'mailbox', label: target.label },
          actor: (actor || '').slice(0, 300),
          conversation: target.label.slice(0, 300),
          title: subjectLine.slice(0, 500),
          text: clampText(rawBody ? `${subjectLine}\n\n${rawBody}` : subjectLine),
        })
        if (occurredAt > maxIso) maxIso = occurredAt
      }
      if (maxIso && maxIso !== prevIso) {
        cursors[folderId] = maxIso
      }
    }

    return {
      subjects,
      events,
      statePatch: {
        accountLabel: email,
        cursors,
        lastSyncAt: Date.now(),
      },
    }
  },

  async run(ctx: ConnectorRuntimeCtx): Promise<void> {
    const pollMs = Math.max(30_000, num(ctx.config.pollIntervalMs, 90_000))
    while (!ctx.signal.aborted) {
      try {
        const latest = await ctx.reload()
        if (latest.paused) {
          await ctx.setStatus('paused', null)
          return
        }
        await ctx.setStatus('connecting', null)
        const res = await this.syncOnce({
          ...ctx,
          monitoring: latest.monitoring,
          config: latest.config,
          state: latest.state,
        })
        if (res.subjects.length) await ctx.publishCatalog(res.subjects)
        if (res.events.length) await ctx.ingest(res.events)
        if (res.statePatch) await ctx.saveState(res.statePatch)
        await ctx.setStatus('connected', null)
        await ctx.heartbeat('ok')
      } catch (err) {
        if (ctx.signal.aborted) return
        const msg = safeErrMsg(err)
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.setStatus('auth_required', msg)
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', msg)
          return
        }
        await ctx.setStatus('error', msg)
        await ctx.heartbeat('error', 'E_CONNECTOR_UNAVAILABLE', msg)
      }
      await sleepAbortable(pollMs, ctx.signal)
    }
  },
}
