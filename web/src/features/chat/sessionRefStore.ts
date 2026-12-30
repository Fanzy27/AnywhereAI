/**
 * Singleton app-level session reference store & React hook binding `SessionRefRegistry` to:
 *  - live hub REST lookup (`GET /api/v1/sessions/:id`) without mutating the top-100 sidebar cache,
 *  - synchronous reads from `live:<hk>:sessions` and `sessionStore`,
 *  - live SSE `meta` / `session_deleted` updates, and
 *  - demo/live catalog sync from `StoreProvider` & `Chat`.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import type { ProjectView, Session } from '../../data/types'
import { getHub, hubClient, hubKey, stableHubKey, useHub } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { clientStream } from '../../lib/api/clientStream'
import { mapSession } from '../../lib/api/mappers'
import type { SessionMeta } from '../../lib/api/protocol'
import { openWorkerDrawer } from '../../lib/api/reports'
import { snapshot } from '../../lib/cache'
import type { TFn } from '../../lib/i18n'
import { storeGet } from '../live/sessionStore'
import {
  decideSessionRefClick,
  SessionRefRegistry,
  type SessionRefFetchResult,
} from './sessionRefCache'
import { isValidSessionRefId, type SessionRefEntry } from './sessionRefs'

export const DEMO_SESSION_REF_SCOPE = 'demo'

function metaToRefEntry(meta: SessionMeta, updatedAt = Date.now()): SessionRefEntry {
  const mapped = mapSession(meta)
  return {
    id: meta.id,
    status: meta.kind === 'ask-fork' ? 'unavailable' : 'found',
    title: meta.title ?? '',
    state: meta.state,
    ...(meta.privacy ? { privacy: meta.privacy } : {}),
    ...(meta.projectId !== undefined ? { projectId: meta.projectId } : {}),
    agentId: mapped.agentId,
    ...(meta.botId !== undefined ? { botId: meta.botId } : {}),
    ...(meta.worker !== undefined ? { worker: meta.worker } : {}),
    ...(meta.kind ? { kind: meta.kind } : {}),
    session: mapped,
    updatedAt,
  }
}

function activeScopeKey(): string {
  const hub = getHub()
  return hub ? hubKey(hub) : DEMO_SESSION_REF_SCOPE
}

function externalSyncLookup(scopeKey: string, sessionId: string): SessionRefEntry | undefined {
  if (!scopeKey || scopeKey === DEMO_SESSION_REF_SCOPE) return undefined
  const hub = getHub()
  if (!hub || hubKey(hub) !== scopeKey) return undefined
  // 1) Check `live:<hk>:sessions` cached list (0ms, no network).
  const listSnap = snapshot<SessionMeta[]>(`live:${scopeKey}:sessions`, `live:${stableHubKey(hub)}:sessions`)
  if (listSnap) {
    const hit = listSnap.value.find((s) => s.id === sessionId)
    if (hit) return metaToRefEntry(hit, listSnap.at)
  }
  // 2) Check `sessionStore` LRU cache (holds up to 48 opened/archived sessions).
  const stored = storeGet(scopeKey, sessionId)
  if (stored?.meta) return metaToRefEntry(stored.meta)
  return undefined
}

async function fetchSessionRefFromHub(scopeKey: string, sessionId: string): Promise<SessionRefFetchResult> {
  const hub = getHub()
  if (!hub || hubKey(hub) !== scopeKey) return { kind: 'error' }
  try {
    const res = await hubClient.get<{ session?: SessionMeta }>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
    )
    if (!res?.session) return { kind: 'missing' }
    const m = res.session
    const mapped = mapSession(m)
    return {
      kind: 'found',
      title: m.title ?? '',
      state: m.state,
      ...(m.privacy ? { privacy: m.privacy } : {}),
      ...(m.projectId !== undefined ? { projectId: m.projectId } : {}),
      agentId: mapped.agentId,
      ...(m.botId !== undefined ? { botId: m.botId } : {}),
      ...(m.worker !== undefined ? { worker: m.worker } : {}),
      ...(m.kind ? { sessionKind: m.kind } : {}),
      session: mapped,
    }
  } catch (e) {
    if (isApiError(e)) {
      if (e.status === 404 || e.code === 'E_SESSION_NOT_FOUND' || e.code === 'E_NOT_FOUND') {
        return { kind: 'missing' }
      }
      if (e.status === 401 || e.status === 403 || e.code === 'E_FORBIDDEN' || e.code === 'E_UNAUTHORIZED') {
        return { kind: 'forbidden' }
      }
    }
    return { kind: 'error' }
  }
}

function isBrowserAndStreamOnline(): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false
  const cs = clientStream()
  if (cs.state === 'offline') return false
  return true
}

export const sessionRefRegistry = new SessionRefRegistry({
  fetcher: fetchSessionRefFromHub,
  isOnline: isBrowserAndStreamOnline,
  externalLookup: externalSyncLookup,
})

let reconnectWired = false
function ensureReconnectRetryWired(): void {
  if (reconnectWired || typeof window === 'undefined') return
  reconnectWired = true
  const retryActive = () => {
    const hub = getHub()
    if (!hub) return
    sessionRefRegistry.retryErrors(hubKey(hub), { canFetch: true })
  }
  window.addEventListener('online', retryActive)
  try {
    let prevState = clientStream().state
    clientStream().onState((nextState) => {
      if (prevState !== 'live' && nextState === 'live') retryActive()
      prevState = nextState
    })
  } catch { /* non-browser or test environment */ }
}

/** Sync the current session + project list into the active scope (called from `StoreProvider` & `Chat`). */
export function syncSessionRefCatalog(
  scopeKey: string,
  sessions: readonly Session[],
  projects?: readonly Pick<ProjectView, 'id' | 'name'>[],
): void {
  sessionRefRegistry.syncCatalog(scopeKey, sessions, projects)
}

/** Propagate an authoritative SSE `meta` frame to any mounted session reference chips for that ID. */
export function applySessionRefMeta(hk: string, meta: SessionMeta): void {
  if (!hk || !meta?.id) return
  const mapped = mapSession(meta)
  sessionRefRegistry.applyMeta(hk, {
    id: meta.id,
    title: meta.title ?? '',
    state: meta.state,
    ...(meta.privacy ? { privacy: meta.privacy } : {}),
    ...(meta.projectId !== undefined ? { projectId: meta.projectId } : {}),
    agentId: mapped.agentId,
    ...(meta.botId !== undefined ? { botId: meta.botId } : {}),
    ...(meta.worker !== undefined ? { worker: meta.worker } : {}),
    ...(meta.kind ? { kind: meta.kind } : {}),
    session: mapped,
  })
}

/** Propagate an SSE `session_deleted` frame immediately so chips turn non-navigable. */
export function markSessionRefDeleted(hk: string, sessionId: string): void {
  if (!hk || !sessionId) return
  sessionRefRegistry.markDeleted(hk, sessionId)
}

/** Propagate a 401/403 session access denial immediately so mounted chips turn non-navigable. */
export function markSessionRefForbidden(hk: string, sessionId: string): void {
  if (!hk || !sessionId) return
  sessionRefRegistry.markForbidden(hk, sessionId)
}

/** Synchronous lookup of the current cached/catalog metadata for `sessionId` in the active scope. */
export function getResolvedSessionRef(sessionId: string, scopeKey?: string): SessionRefEntry | undefined {
  return sessionRefRegistry.get(scopeKey ?? activeScopeKey(), sessionId)
}

const EMPTY_REF_MAP = new Map<string, SessionRefEntry | undefined>()

/**
 * React hook subscribing ONLY to the exact `sessionIds` referenced by one message/block.
 * Zero subscriptions and zero fetches when `sessionIds.length === 0`.
 */
export function useResolvedSessionRefs(sessionIds: readonly string[]): ReadonlyMap<string, SessionRefEntry | undefined> {
  const hub = useHub()
  const scopeKey = hub ? hubKey(hub) : DEMO_SESSION_REF_SCOPE
  const canFetch = hub !== null
  const idKey = sessionIds.length > 0 ? sessionIds.join('\u0000') : ''

  const stableIds = useMemo(() => (idKey ? idKey.split('\u0000') : []), [idKey])
  const subscribe = useCallback((onStoreChange: () => void) => {
    if (stableIds.length === 0) return () => {}
    ensureReconnectRetryWired()
    const unsubs = stableIds.map((id) => sessionRefRegistry.subscribe(scopeKey, id, onStoreChange))
    return () => {
      for (const off of unsubs) off()
    }
  }, [scopeKey, stableIds])

  const getVersion = useCallback(
    () => sessionRefRegistry.getVersion(scopeKey, stableIds),
    [scopeKey, stableIds],
  )
  const version = useSyncExternalStore(subscribe, getVersion, getVersion)

  useEffect(() => {
    if (stableIds.length === 0) return
    sessionRefRegistry.request(scopeKey, stableIds, { canFetch })
  }, [scopeKey, stableIds, canFetch])

  return useMemo(() => {
    if (stableIds.length === 0) return EMPTY_REF_MAP
    // `version` intentionally drives recomputation when any subscribed ID updates.
    void version
    const map = new Map<string, SessionRefEntry | undefined>()
    for (const id of stableIds) {
      map.set(id, sessionRefRegistry.get(scopeKey, id))
    }
    return map
  }, [scopeKey, stableIds, version])
}

const pendingClickActivations = new Set<string>()

/**
 * Shared click activation handler for session reference links (`aa-session:<id>` / `#/session/<id>`).
 * Prevents mis-navigation on missing/forbidden/unavailable sessions, opens worker sessions in the worker drawer,
 * avoids redundant reloads on the active session, and awaits resolution if clicked mid-load.
 */
export function activateSessionRef(
  sessionId: string,
  opts: {
    currentSessionId?: string
    label?: string
    onNavigate: (sessionId: string, hydratedSession?: Session) => void
    toast?: (msg: string, o?: { tone?: 'ok' | 'danger' }) => void
    t?: TFn
  },
): void {
  // Fast path: clicking a reference to the session currently on screen needs zero network round-trips.
  if (opts.currentSessionId && opts.currentSessionId === sessionId) {
    if (opts.toast && opts.t) opts.toast(opts.t('chat.sessionRef.alreadyHere'))
    return
  }

  const scopeKey = activeScopeKey()
  const entry = isValidSessionRefId(sessionId) ? sessionRefRegistry.get(scopeKey, sessionId) : undefined

  // If the user clicked immediately while an on-demand lookup is still in flight (or retrying a transient error),
  // resolve first so clicking a deleted/forbidden/offline ID shows an accurate toast instead of mis-navigating.
  if (
    isValidSessionRefId(sessionId)
    && (!entry || entry.status === 'loading' || entry.status === 'error')
    && scopeKey !== DEMO_SESSION_REF_SCOPE
  ) {
    const activationKey = `${scopeKey}\u0000${sessionId}`
    if (pendingClickActivations.has(activationKey)) return
    pendingClickActivations.add(activationKey)
    void sessionRefRegistry.resolveNow(scopeKey, sessionId, { canFetch: true })
      .then((resolved) => {
        if (activeScopeKey() !== scopeKey) return
        const decision = decideSessionRefClick(sessionId, resolved, {
          currentSessionId: opts.currentSessionId,
          presentation: opts.label ? { label: opts.label, state: 'resolved' } : undefined,
        })
        if (decision.action === 'toast') {
          if (opts.toast && opts.t) {
            opts.toast(opts.t(decision.i18nKey), decision.tone ? { tone: decision.tone } : undefined)
          }
          return
        }
        if (decision.action === 'open_worker') {
          openWorkerDrawer(decision.sessionId, { title: decision.title })
          return
        }
        opts.onNavigate(decision.sessionId, decision.session)
      })
      .finally(() => {
        pendingClickActivations.delete(activationKey)
      })
    return
  }

  const decision = decideSessionRefClick(sessionId, entry, {
    currentSessionId: opts.currentSessionId,
    presentation: opts.label ? { label: opts.label, state: 'resolved' } : undefined,
  })
  if (decision.action === 'toast') {
    if (opts.toast && opts.t) {
      opts.toast(opts.t(decision.i18nKey), decision.tone ? { tone: decision.tone } : undefined)
    }
    return
  }
  if (decision.action === 'open_worker') {
    openWorkerDrawer(decision.sessionId, { title: decision.title })
    return
  }
  opts.onNavigate(decision.sessionId, decision.session)
}
