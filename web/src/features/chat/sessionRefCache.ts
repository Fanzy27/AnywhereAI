/**
 * Hub-scoped, deduplicated, bounded-concurrency session reference metadata cache.
 *
 * Pure TypeScript (zero React / DOM imports) so unit tests exercise caching, LRU eviction,
 * in-flight deduplication, bounded concurrency, TTL negative-caching, hub isolation,
 * SSE meta/deletion updates, and click navigation decisions directly.
 */
import type { ProjectView, Session } from '../../data/types'
import { isValidSessionRefId, type SessionRefEntry, type SessionRefPresentation } from './sessionRefs.ts'

export type SessionRefFetchResult =
  | {
      kind: 'found'
      title?: string
      state?: Session['state']
      privacy?: Session['privacy']
      projectId?: string | null
      projectName?: string
      agentId?: string
      botId?: string | null
      worker?: boolean
      sessionKind?: string
      session?: Session
    }
  | { kind: 'missing' }
  | { kind: 'forbidden' }
  | { kind: 'error' }

export type SessionRefFetcher = (scopeKey: string, sessionId: string) => Promise<SessionRefFetchResult>

export interface SessionRefRegistryOptions {
  fetcher?: SessionRefFetcher
  isOnline?: () => boolean
  externalLookup?: (scopeKey: string, sessionId: string) => SessionRefEntry | undefined
  now?: () => number
  maxEntriesPerScope?: number
  maxConcurrency?: number
  maxBatchSize?: number
  maxQueueSize?: number
  negativeTtlMs?: number
  errorTtlMs?: number
}

interface ScopeState {
  catalog: Map<string, SessionRefEntry>
  projectNames: Map<string, string>
  resolved: Map<string, SessionRefEntry>
  idVersions: Map<string, number>
  inFlight: Map<string, Promise<SessionRefEntry>>
  queue: string[]
  queuedSet: Set<string>
  activeCount: number
  pumpScheduled: boolean
  listeners: Map<string, Set<() => void>>
}

const DEFAULT_MAX_ENTRIES = 500
const DEFAULT_MAX_CONCURRENCY = 3
const DEFAULT_MAX_BATCH = 24
const DEFAULT_MAX_QUEUE = 64
const DEFAULT_NEGATIVE_TTL_MS = 5 * 60_000
const DEFAULT_ERROR_TTL_MS = 30_000

function sameDisplayEntry(a: SessionRefEntry | undefined, b: SessionRefEntry | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.status === b.status
    && a.title === b.title
    && a.state === b.state
    && a.privacy === b.privacy
    && (a.projectId ?? null) === (b.projectId ?? null)
    && a.projectName === b.projectName
    && a.agentId === b.agentId
    && (a.botId ?? null) === (b.botId ?? null)
    && Boolean(a.worker) === Boolean(b.worker)
    && a.kind === b.kind
  )
}

export class SessionRefRegistry {
  private readonly scopes = new Map<string, ScopeState>()
  private fetcher: SessionRefFetcher | undefined
  private isOnline: () => boolean
  private externalLookup: ((scopeKey: string, sessionId: string) => SessionRefEntry | undefined) | undefined
  private readonly now: () => number
  private readonly maxEntriesPerScope: number
  private readonly maxConcurrency: number
  private readonly maxBatchSize: number
  private readonly maxQueueSize: number
  private readonly negativeTtlMs: number
  private readonly errorTtlMs: number

  constructor(opts: SessionRefRegistryOptions = {}) {
    this.fetcher = opts.fetcher
    this.isOnline = opts.isOnline ?? (() => true)
    this.externalLookup = opts.externalLookup
    this.now = opts.now ?? Date.now
    this.maxEntriesPerScope = opts.maxEntriesPerScope ?? DEFAULT_MAX_ENTRIES
    this.maxConcurrency = Math.max(1, opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)
    this.maxBatchSize = Math.max(1, opts.maxBatchSize ?? DEFAULT_MAX_BATCH)
    this.maxQueueSize = Math.max(1, opts.maxQueueSize ?? DEFAULT_MAX_QUEUE)
    this.negativeTtlMs = opts.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS
    this.errorTtlMs = opts.errorTtlMs ?? DEFAULT_ERROR_TTL_MS
  }

  configure(opts: Partial<Pick<SessionRefRegistryOptions, 'fetcher' | 'isOnline' | 'externalLookup'>>): void {
    if ('fetcher' in opts) this.fetcher = opts.fetcher
    if (opts.isOnline) this.isOnline = opts.isOnline
    if ('externalLookup' in opts) this.externalLookup = opts.externalLookup
  }

  reset(): void {
    this.scopes.clear()
  }

  private scopeOf(scopeKey: string): ScopeState {
    let s = this.scopes.get(scopeKey)
    if (!s) {
      s = {
        catalog: new Map(),
        projectNames: new Map(),
        resolved: new Map(),
        idVersions: new Map(),
        inFlight: new Map(),
        queue: [],
        queuedSet: new Set(),
        activeCount: 0,
        pumpScheduled: false,
        listeners: new Map(),
      }
      this.scopes.set(scopeKey, s)
    }
    return s
  }

  private notify(scope: ScopeState, sessionId: string): void {
    scope.idVersions.set(sessionId, (scope.idVersions.get(sessionId) ?? 0) + 1)
    const set = scope.listeners.get(sessionId)
    if (!set || set.size === 0) return
    for (const fn of [...set]) {
      try { fn() } catch { /* ignore listener error */ }
    }
  }

  /** Monotonic version sum for `sessionIds` in `scopeKey` (tearing-safe primitive for `useSyncExternalStore`). */
  getVersion(scopeKey: string, sessionIds: readonly string[]): number {
    const scope = this.scopes.get(scopeKey)
    if (!scope || sessionIds.length === 0) return 0
    let sum = 0
    for (const id of sessionIds) {
      sum += scope.idVersions.get(id) ?? 0
    }
    return sum
  }

  private isExpired(entry: SessionRefEntry): boolean {
    if (entry.status === 'found' || entry.status === 'unavailable') return false
    const age = this.now() - entry.updatedAt
    if (entry.status === 'missing' || entry.status === 'forbidden') return age >= this.negativeTtlMs
    if (entry.status === 'error') return age >= this.errorTtlMs
    return false
  }

  private putResolved(scope: ScopeState, entry: SessionRefEntry): boolean {
    const prev = scope.resolved.get(entry.id)
    // Refresh LRU order.
    if (prev !== undefined) scope.resolved.delete(entry.id)
    scope.resolved.set(entry.id, entry)
    while (scope.resolved.size > this.maxEntriesPerScope) {
      const oldestKey = scope.resolved.keys().next().value
      if (oldestKey === undefined) break
      scope.resolved.delete(oldestKey)
    }
    return !sameDisplayEntry(prev, entry)
  }

  private withProjectName(scope: ScopeState, entry: SessionRefEntry): SessionRefEntry {
    if (entry.projectName || !entry.projectId) return entry
    const name = scope.projectNames.get(entry.projectId)
    return name ? { ...entry, projectName: name } : entry
  }

  /**
   * Synchronous best-effort lookup (0ms, zero network):
   * 1. Synced in-memory session catalog (live / demo / hydrated sessions)
   * 2. External synchronous lookup (e.g. `live:<hk>:sessions` cache & `sessionStore`)
   * 3. Hub-scoped on-demand resolved cache (respecting TTL on negative/error entries)
   * 4. Pending in-flight / queued status
   */
  get(scopeKey: string, sessionId: string): SessionRefEntry | undefined {
    if (!scopeKey || !isValidSessionRefId(sessionId)) return undefined
    const scope = this.scopes.get(scopeKey)
    if (scope) {
      const cat = scope.catalog.get(sessionId)
      if (cat) return cat
    }
    const ext = this.externalLookup?.(scopeKey, sessionId)
    if (ext) return scope ? this.withProjectName(scope, ext) : ext
    if (!scope) return undefined
    const res = scope.resolved.get(sessionId)
    if (res && !this.isExpired(res)) {
      return this.withProjectName(scope, res)
    }
    if (scope.inFlight.has(sessionId) || scope.queuedSet.has(sessionId)) {
      return { id: sessionId, status: 'loading', updatedAt: this.now() }
    }
    return undefined
  }

  /** Subscribe to updates for a specific `(scopeKey, sessionId)` pair. */
  subscribe(scopeKey: string, sessionId: string, listener: () => void): () => void {
    const scope = this.scopeOf(scopeKey)
    let set = scope.listeners.get(sessionId)
    if (!set) {
      set = new Set()
      scope.listeners.set(sessionId, set)
    }
    set.add(listener)
    return () => {
      const cur = scope.listeners.get(sessionId)
      if (!cur) return
      cur.delete(listener)
      if (cur.size === 0) scope.listeners.delete(sessionId)
    }
  }

  /**
   * Mirror the active session & project list into `scopeKey`, notifying ONLY subscribers
   * whose referenced session actually changed title / state / privacy / project.
   *
   * Sessions aging out of the top-100 list are dropped from `catalog` WITHOUT being marked `missing`
   * (they remain eligible for on-demand lookup if still referenced).
   */
  syncCatalog(
    scopeKey: string,
    sessions: readonly Session[],
    projects?: readonly Pick<ProjectView, 'id' | 'name'>[],
  ): void {
    if (!scopeKey) return
    const scope = this.scopeOf(scopeKey)
    const nextProjectNames = new Map<string, string>()
    if (projects) {
      for (const p of projects) {
        if (p.id && p.name) nextProjectNames.set(p.id, p.name)
      }
    }
    scope.projectNames = nextProjectNames

    const ts = this.now()
    const prevCatalog = scope.catalog
    const nextCatalog = new Map<string, SessionRefEntry>()
    const changedIds = new Set<string>()

    for (const s of sessions) {
      if (!s || !isValidSessionRefId(s.id)) continue
      const projName = s.projectId ? nextProjectNames.get(s.projectId) : undefined
      const entry: SessionRefEntry = {
        id: s.id,
        status: 'found',
        title: s.title,
        state: s.state,
        ...(s.privacy ? { privacy: s.privacy } : {}),
        ...(s.projectId !== undefined ? { projectId: s.projectId } : {}),
        ...(projName ? { projectName: projName } : {}),
        agentId: s.agentId,
        ...(s.botId !== undefined ? { botId: s.botId } : {}),
        session: s,
        updatedAt: ts,
      }
      nextCatalog.set(s.id, entry)
      const prev = prevCatalog.get(s.id) ?? scope.resolved.get(s.id)
      if (!sameDisplayEntry(prev, entry)) {
        changedIds.add(s.id)
      }
      // Keep resolved cache consistent if this id was previously negative-cached or fetched.
      if (scope.resolved.has(s.id)) {
        this.putResolved(scope, entry)
      }
    }

    // Check resolved entries whose projectName changed.
    for (const [id, res] of scope.resolved) {
      if (nextCatalog.has(id) || !res.projectId) continue
      const nextName = nextProjectNames.get(res.projectId)
      if (nextName !== res.projectName) {
        scope.resolved.set(id, { ...res, ...(nextName ? { projectName: nextName } : { projectName: undefined }) })
        changedIds.add(id)
      }
    }

    // Sessions dropped from catalog (e.g. archived or evicted past #100): preserve their last known metadata
    // in `resolved` so mounted chips NEVER revert to an endless `loading` state. Explicit deletions always go
    // through `markDeleted`, which overwrites `resolved` with `status: 'missing'`.
    for (const [id, prevEntry] of prevCatalog) {
      if (!nextCatalog.has(id)) {
        const existingResolved = scope.resolved.get(id)
        if (!existingResolved) {
          this.putResolved(scope, prevEntry)
        } else if (!sameDisplayEntry(prevEntry, existingResolved)) {
          changedIds.add(id)
        }
      }
    }

    scope.catalog = nextCatalog
    for (const id of changedIds) {
      this.notify(scope, id)
    }
  }

  /** Apply an authoritative live SSE `meta` frame to update title / state / privacy immediately. */
  applyMeta(scopeKey: string, entry: Omit<SessionRefEntry, 'status' | 'updatedAt'>): void {
    if (!scopeKey || !isValidSessionRefId(entry.id)) return
    const scope = this.scopeOf(scopeKey)
    const status = entry.kind === 'ask-fork' ? 'unavailable' : 'found'
    const full: SessionRefEntry = this.withProjectName(scope, {
      ...entry,
      status,
      updatedAt: this.now(),
    })
    const prevVisible = this.get(scopeKey, entry.id)
    this.putResolved(scope, full)
    if (scope.catalog.has(entry.id)) {
      if (entry.worker === true || entry.kind === 'ask-fork') {
        scope.catalog.delete(entry.id)
      } else {
        scope.catalog.set(entry.id, full)
      }
    }
    if (!sameDisplayEntry(prevVisible, full)) {
      this.notify(scope, entry.id)
    }
  }

  /** Mark a permanently deleted session (from SSE `session_deleted` or local delete) as missing immediately. */
  markDeleted(scopeKey: string, sessionId: string): void {
    if (!scopeKey || !isValidSessionRefId(sessionId)) return
    const scope = this.scopeOf(scopeKey)
    const prevVisible = this.get(scopeKey, sessionId)
    scope.catalog.delete(sessionId)
    const missing: SessionRefEntry = { id: sessionId, status: 'missing', updatedAt: this.now() }
    this.putResolved(scope, missing)
    if (!sameDisplayEntry(prevVisible, missing)) {
      this.notify(scope, sessionId)
    }
  }

  /** Mark an unauthorized/forbidden session immediately so mounted chips become non-navigable. */
  markForbidden(scopeKey: string, sessionId: string): void {
    if (!scopeKey || !isValidSessionRefId(sessionId)) return
    const scope = this.scopeOf(scopeKey)
    const prevVisible = this.get(scopeKey, sessionId)
    scope.catalog.delete(sessionId)
    const forbidden: SessionRefEntry = { id: sessionId, status: 'forbidden', updatedAt: this.now() }
    this.putResolved(scope, forbidden)
    if (!sameDisplayEntry(prevVisible, forbidden)) {
      this.notify(scope, sessionId)
    }
  }

  /**
   * Re-request any actively subscribed IDs currently in transient `error` state (e.g. after reconnecting online).
   * Respects batch/concurrency caps and leaves `found` / `missing` / `forbidden` entries untouched.
   */
  retryErrors(scopeKey: string, opts?: { canFetch?: boolean }): void {
    if (!scopeKey || !this.isOnline()) return
    const scope = this.scopes.get(scopeKey)
    if (!scope || scope.listeners.size === 0) return
    const toRetry: string[] = []
    for (const [id, set] of scope.listeners) {
      if (set.size === 0) continue
      const res = scope.resolved.get(id)
      if (res?.status === 'error') {
        scope.resolved.delete(id)
        toRetry.push(id)
      }
    }
    if (toRetry.length > 0) {
      this.request(scopeKey, toRetry, opts)
    }
  }

  /**
   * Queue on-demand lookups for any `sessionIds` not already resolved in memory/cache.
   * Deduplicates concurrent requests, enforces bounded concurrency & batch caps, and respects offline state.
   */
  request(scopeKey: string, sessionIds: readonly string[], opts?: { canFetch?: boolean }): void {
    if (!scopeKey || sessionIds.length === 0) return
    const scope = this.scopeOf(scopeKey)
    const canFetch = opts?.canFetch !== false && Boolean(this.fetcher)

    let added = 0
    for (const id of sessionIds) {
      if (!isValidSessionRefId(id)) continue
      if (scope.catalog.has(id)) continue
      if (this.externalLookup?.(scopeKey, id)) continue
      const cached = scope.resolved.get(id)
      if (cached && !this.isExpired(cached)) continue
      if (scope.inFlight.has(id) || scope.queuedSet.has(id)) continue

      if (!canFetch) {
        // Demo / unconfigured hub: no remote lookup possible — resolve immediately to missing instead of spinning.
        const missing: SessionRefEntry = { id, status: 'missing', updatedAt: this.now() }
        if (this.putResolved(scope, missing)) this.notify(scope, id)
        continue
      }

      if (!this.isOnline()) {
        const offlineEntry: SessionRefEntry = { id, status: 'error', updatedAt: this.now() }
        if (this.putResolved(scope, offlineEntry)) this.notify(scope, id)
        continue
      }

      if (added >= this.maxBatchSize || scope.queue.length >= this.maxQueueSize) break
      scope.queuedSet.add(id)
      scope.queue.push(id)
      added++
    }

    if (added > 0 && !scope.pumpScheduled) {
      scope.pumpScheduled = true
      queueMicrotask(() => {
        scope.pumpScheduled = false
        this.pump(scopeKey, scope)
      })
    }
  }

  /** Fetch (or await an existing in-flight fetch for) a single session ID immediately — used on click when still loading. */
  async resolveNow(scopeKey: string, sessionId: string, opts?: { canFetch?: boolean }): Promise<SessionRefEntry> {
    const existing = this.get(scopeKey, sessionId)
    if (existing && existing.status !== 'loading' && existing.status !== 'error') {
      return existing
    }
    const scope = this.scopeOf(scopeKey)
    const inFlight = scope.inFlight.get(sessionId)
    if (inFlight) return inFlight

    if (!isValidSessionRefId(sessionId) || opts?.canFetch === false || !this.fetcher) {
      const missing: SessionRefEntry = { id: sessionId, status: 'missing', updatedAt: this.now() }
      if (isValidSessionRefId(sessionId) && this.putResolved(scope, missing)) {
        this.notify(scope, sessionId)
      }
      return missing
    }
    if (!this.isOnline()) {
      const err: SessionRefEntry = { id: sessionId, status: 'error', updatedAt: this.now() }
      if (this.putResolved(scope, err)) this.notify(scope, sessionId)
      return err
    }

    // Remove from pending queue if it was waiting in line.
    if (scope.queuedSet.has(sessionId)) {
      scope.queuedSet.delete(sessionId)
      const qIdx = scope.queue.indexOf(sessionId)
      if (qIdx >= 0) scope.queue.splice(qIdx, 1)
    }
    return this.startFetch(scopeKey, scope, sessionId)
  }

  private pump(scopeKey: string, scope: ScopeState): void {
    if (!this.fetcher) {
      scope.queue.length = 0
      scope.queuedSet.clear()
      return
    }
    while (scope.activeCount < this.maxConcurrency && scope.queue.length > 0) {
      const nextId = scope.queue.shift()!
      scope.queuedSet.delete(nextId)
      // Re-check in case catalog or SSE populated it while queued.
      if (scope.catalog.has(nextId) || this.externalLookup?.(scopeKey, nextId)) continue
      const cached = scope.resolved.get(nextId)
      if (cached && !this.isExpired(cached)) continue
      if (scope.inFlight.has(nextId)) continue
      if (!this.isOnline()) {
        const err: SessionRefEntry = { id: nextId, status: 'error', updatedAt: this.now() }
        if (this.putResolved(scope, err)) this.notify(scope, nextId)
        continue
      }
      void this.startFetch(scopeKey, scope, nextId)
    }
  }

  private startFetch(scopeKey: string, scope: ScopeState, sessionId: string): Promise<SessionRefEntry> {
    const fetcher = this.fetcher!
    scope.activeCount++
    const p = Promise.resolve()
      .then(() => fetcher(scopeKey, sessionId))
      .then((res): SessionRefEntry => {
        const ts = this.now()
        if (res.kind === 'found') {
          const status = res.sessionKind === 'ask-fork' ? 'unavailable' : 'found'
          return this.withProjectName(scope, {
            id: sessionId,
            status,
            ...(res.title !== undefined ? { title: res.title } : {}),
            ...(res.state ? { state: res.state } : {}),
            ...(res.privacy ? { privacy: res.privacy } : {}),
            ...(res.projectId !== undefined ? { projectId: res.projectId } : {}),
            ...(res.projectName ? { projectName: res.projectName } : {}),
            ...(res.agentId ? { agentId: res.agentId } : {}),
            ...(res.botId !== undefined ? { botId: res.botId } : {}),
            ...(res.worker !== undefined ? { worker: res.worker } : {}),
            ...(res.sessionKind ? { kind: res.sessionKind } : {}),
            ...(res.session ? { session: res.session } : {}),
            updatedAt: ts,
          })
        }
        return { id: sessionId, status: res.kind, updatedAt: ts }
      })
      .catch((): SessionRefEntry => ({ id: sessionId, status: 'error', updatedAt: this.now() }))
      .then((entry) => {
        scope.inFlight.delete(sessionId)
        scope.activeCount = Math.max(0, scope.activeCount - 1)
        // If catalog already received an authoritative session while in-flight, never downgrade it.
        const cat = scope.catalog.get(sessionId)
        if (cat && entry.status !== 'found') {
          this.pump(scopeKey, scope)
          return cat
        }
        const changed = this.putResolved(scope, entry)
        if (changed) this.notify(scope, sessionId)
        this.pump(scopeKey, scope)
        return entry
      })

    scope.inFlight.set(sessionId, p)
    return p
  }
}

export type SessionRefClickDecision =
  | { action: 'navigate'; sessionId: string; session?: Session }
  | { action: 'open_worker'; sessionId: string; title?: string }
  | { action: 'toast'; i18nKey: string; tone?: 'danger' }

/**
 * Pure click-routing decision for a session reference chip:
 * blocks mis-navigation for missing/forbidden/unavailable sessions, routes worker sessions to the worker drawer,
 * avoids redundant reload on the currently open session, and passes hydrated session metadata for 0ms open.
 */
export function decideSessionRefClick(
  sessionId: string,
  entry: SessionRefEntry | undefined,
  opts?: { currentSessionId?: string; presentation?: Pick<SessionRefPresentation, 'label' | 'state'> },
): SessionRefClickDecision {
  if (entry?.status === 'missing') {
    return { action: 'toast', i18nKey: 'chat.sessionRef.notFound' }
  }
  if (entry?.status === 'forbidden') {
    return { action: 'toast', i18nKey: 'chat.sessionRef.forbidden', tone: 'danger' }
  }
  if (entry?.status === 'unavailable' || entry?.kind === 'ask-fork') {
    return { action: 'toast', i18nKey: 'chat.sessionRef.unavailable' }
  }
  if (entry?.status === 'error') {
    return { action: 'toast', i18nKey: 'chat.sessionRef.loadError' }
  }
  if (entry?.status === 'found' && entry.worker === true) {
    const title = opts?.presentation?.label || entry.title || undefined
    return { action: 'open_worker', sessionId, ...(title ? { title } : {}) }
  }
  if (opts?.currentSessionId && opts.currentSessionId === sessionId) {
    return { action: 'toast', i18nKey: 'chat.sessionRef.alreadyHere' }
  }
  return {
    action: 'navigate',
    sessionId,
    ...(entry?.session ? { session: entry.session } : {}),
  }
}
