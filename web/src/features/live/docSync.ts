/**
 * Live-mode document sync: write-through from the store's `putDocumentBody` to the hub, plus the read-side hydrate.
 * Own work. The store stays the optimistic, local source for the UI (todos/events are derived from the Markdown it holds); this module
 * keeps the hub in step and surfaces what the hub says back:
 *   - structured validation issues ({code,line,expected,fix}) -> a dialog using the existing `docs.err.<code>.*` i18n keys
 *   - E_CONFLICT with an E_STALE_BASE issue -> "reload" prompt (our base_revision is behind)
 *   - E_APPROVAL_REQUIRED (system/home, system/nav, …) -> confirm dialog -> POST /docs/approvals -> recommit with the token
 *   - success with a changeset id -> revert via POST /docs/revert/:id (used by the approval toast's Undo)
 *   - local-edit conflicts on hydrate: show a dialog (task 1) letting the user choose per-document
 * Writes are serialised per path. In demo mode (`localBackend`) `push` does nothing, so default behaviour is unchanged.
 */
import { docBackend, hubClient } from '../../lib/api'
import { getHub } from '../../lib/api/hub'
import { onIdle } from '../../lib/cache'
import { DocumentStream, type LibraryChange, type LibrarySnapshot } from '../../lib/api/documentStream'
import { libraryStore, type CachedDoc, type LibraryMeta } from './libraryCache'
import { isApiError } from '../../lib/api/client'
import { isPluginEnabled } from '../../kernel/uiRegistry'
import { errText } from './errors'
import type { CommitOutcome, DocBackend, DocIssue, FolderOutcome, MoveOutcome, PathWarnings, RemoteDoc } from '../../lib/api/docBackend'

type Lang = 'zh' | 'en'

/** Classification of a path's local vs hub state. Pure function (testable in live-api.mjs). */
export type ConflictKind = 'identical' | 'localOnly' | 'hubOnly' | 'diverged'
export function classify(localBody: string | undefined, hubBody: string | undefined): ConflictKind {
  if (localBody === undefined && hubBody === undefined) return 'identical'
  if (localBody === undefined) return 'hubOnly'
  if (hubBody === undefined) return 'localOnly'
  if (localBody === hubBody) return 'identical'
  return 'diverged'
}

export type ConflictChoice = 'upload' | 'useServer' | 'copy'
export interface ConflictEntry {
  path: string
  kind: ConflictKind
  hubBody: string | undefined
  hubRevision: number
  localBody?: string
  baseBody?: string
  hubUpdatedAt?: number
  hubAuthor?: string
}
export interface ConflictPlan { [path: string]: ConflictChoice }

/** Resolve a plan of choices into concrete operations. Pure function (testable in live-api.mjs). */
export interface ConflictOp { path: string; action: 'upload' | 'overwriteLocal' | 'writeCopy'; copyPath?: string }
export function plan(entries: ConflictEntry[], choices: ConflictPlan): ConflictOp[] {
  return entries.map((e) => {
    const choice = choices[e.path] ?? 'useServer'
    if (choice === 'upload') return { path: e.path, action: 'upload' as const }
    if (choice === 'copy') return { path: e.path, action: 'writeCopy' as const, copyPath: safeCopyPath(e.path) }
    return { path: e.path, action: 'overwriteLocal' as const }
  })
}

/** Build a copy path that is valid for its directory and doesn't violate shard or system-lock rules.
 *  For sharded dirs (`journal/`, `ledger/`, `calendar/`), `system/`, and resident metadata (`AGENTS.md`, `_module.md`),
 *  the copy goes into `inbox/` so saving a backup never triggers `E_SHARD_PATH`, `E_CORE_LOCKED`, or `E_APPROVAL_REQUIRED`. */
export function safeCopyPath(path: string): string {
  if (
    path.startsWith('journal/')
    || path.startsWith('ledger/')
    || path.startsWith('calendar/')
    || path.startsWith('system/')
    || path === 'AGENTS.md'
    || path.endsWith('/AGENTS.md')
    || path === '_module.md'
    || path.endsWith('/_module.md')
  ) {
    const base = (path.split('/').at(-1) ?? path).replace(/\.md$/i, '')
    return `inbox/${base}-local-copy`
  }
  const slash = path.lastIndexOf('/')
  if (slash === -1) return `${path}-local-copy`
  return `${path.slice(0, slash)}/${path.slice(slash + 1)}-local-copy`
}

const normBody = (s: string | undefined): string | undefined =>
  s === undefined ? undefined : s.replace(/\r\n?/g, '\n').replace(/\s+$/, '')

// Accepted-library cache: the last bodies the hub accepted, keyed by hub + credential, one IndexedDB record per document
// (`libraryCache.ts`) plus the change-log cursor they are complete up to. `startLibrary()` paints it right after the first
// frame (a cold start shows the real Home and documents without waiting for the network) and then asks the hub only for
// changes after that cursor; the full snapshot is fetched only with no cache, on a stream reset, or when a delete/revert
// may have recorded redirects. A cached body is never treated as a draft: if it differs from the hub it is overwritten.
const LEGACY_LIBRARY_PREFIX = 'aa.docSync.library.'
function fnv(text: string): string { let h = 0x811c9dc5; for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 } return h.toString(36) }
const libraryId = (): string | undefined => { const hub = getHub(); return hub ? fnv(hub.url + '\0' + hub.token) : undefined }
const accepted = new Map<string, { body: string; revision: number }>()
/** Docs changed since the last flush (null = deleted). */
const dirtyDocs = new Map<string, CachedDoc | null>()
let libMeta: LibraryMeta | null = null
let libReplaceAll = false
let libMetaDirty = false
/** Library the in-memory state belongs to; nothing is written until it was loaded (or a snapshot replaced it). */
let libOwner: string | undefined
let libraryTimer: ReturnType<typeof setTimeout> | undefined
let cancelLibraryIdle: (() => void) | null = null
let libFlush: Promise<void> = Promise.resolve()
function persistLibrary(): void {
  if (libraryTimer) { clearTimeout(libraryTimer); libraryTimer = undefined }
  if (cancelLibraryIdle) { cancelLibraryIdle(); cancelLibraryIdle = null }
  const lib = libOwner
  if (!lib || (dirtyDocs.size === 0 && !libReplaceAll && !libMetaDirty)) return
  const write = {
    replaceAll: libReplaceAll,
    docs: libReplaceAll ? [...accepted].map(([p, d]): [string, CachedDoc] => [p, d]) : [...dirtyDocs],
    meta: libMeta ? { ...libMeta, folders: [...libMeta.folders], redirects: { ...libMeta.redirects } } : null,
  }
  dirtyDocs.clear(); libReplaceAll = false; libMetaDirty = false
  // Writes are chained so an older flush can never land after a newer one.
  libFlush = libFlush.then(async () => {
    const ok = await libraryStore().write(lib, write)
    if (!ok && libOwner === lib) { libMeta = null; libMetaDirty = true } // cache incomplete: next start takes the snapshot
  }).catch(() => undefined)
}
function scheduleLibraryFlush(): void {
  if (libraryTimer) clearTimeout(libraryTimer)
  if (cancelLibraryIdle) { cancelLibraryIdle(); cancelLibraryIdle = null }
  libraryTimer = setTimeout(() => {
    libraryTimer = undefined
    cancelLibraryIdle = onIdle(persistLibrary, 2000)
  }, 1200)
}
function remember(path: string, body: string | undefined | null, revision: number): void {
  if (body === undefined || body === null) {
    if (!accepted.has(path) && !libReplaceAll && libLoaded) return
    accepted.delete(path); dirtyDocs.set(path, null)
  } else {
    const prev = accepted.get(path)
    if (prev && prev.body === body && prev.revision === revision) return
    const d = { body, revision }; accepted.set(path, d); dirtyDocs.set(path, d)
  }
  scheduleLibraryFlush()
}
function updateLibMeta(patch: Partial<LibraryMeta>): void {
  if (!libMeta) return
  libMeta = { ...libMeta, ...patch }
  libMetaDirty = true
  scheduleLibraryFlush()
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('pagehide', () => persistLibrary())
/** The old single-blob localStorage cache: drop it (it has no cursor) so it stops costing a synchronous 4 MB parse. */
function dropLegacyLibrary(): void {
  try {
    if (typeof localStorage === 'undefined') return
    for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k?.startsWith(LEGACY_LIBRARY_PREFIX)) localStorage.removeItem(k) }
  } catch { /* unavailable */ }
}
const CHANGES_PAGE = 500

// Persist actual unsent drafts by credential fingerprint.
let draftKey: string | undefined
let drafts: Record<string, string | null> = {}
function persistUnsynced(list: string[]): void {
  if (!draftKey) return
  const keep = Object.fromEntries(list.filter(p => p in drafts).map(p => [p, drafts[p]]))
  try { if (Object.keys(keep).length) localStorage.setItem(draftKey, JSON.stringify(keep)); else localStorage.removeItem(draftKey) } catch { /* storage unavailable */ }
}
function dropDrafts(paths: Iterable<string>): void {
  for (const p of paths) delete drafts[p]
}

export type DocLoadStatus = 'loaded' | 'not_found' | 'forbidden' | 'offline' | 'error'

export interface ConflictErrorInfo {
  code: string
  issues: DocIssue[]
}

export interface DocSyncState {
  hydrated: boolean
  /** paths whose last write did not reach the hub (persisted across reloads) */
  unsynced: string[]
  stale: { path: string } | null
  issues: { path: string; list: DocIssue[]; code: string } | null
  approval: { path: string; body: string | null } | null
  /** local-edit conflicts detected at hydrate; null = no pending dialog */
  conflicts: ConflictEntry[] | null
  /** per-path error feedback when resolving a conflict failed (e.g. validation error on local draft) */
  conflictErrors: Record<string, ConflictErrorInfo>
  /** how many conflicts are unresolved (shown in persistent banner) */
  unsyncedConflicts: string[]
  /** non-blocking per-path validation warnings from commit() (e.g. W_SHARD_PATH) */
  warnings: Record<string, DocIssue[]>
}
export interface DocSyncHost {
  putLocal: (path: string, body: string | undefined) => void
  /** Optional batched mutation applied in a single React state update (avoids N full Markdown re-indexes during hydrate). */
  putLocalBatch?: (changes: Array<{ path: string; body: string | undefined }>) => void
  setFolders?: (folders: string[]) => void
  setRedirects?: (redirects: Record<string, string>) => void
  bodyOf: (path: string) => string | undefined
  lang: () => Lang
  paths?: () => string[]
  toast: (text: string, o?: { undo?: () => void; tone?: 'default' | 'ok' | 'danger' }) => void
  t: (key: string, p?: Record<string, string | number>) => string
}

const empty = (): DocSyncState => ({ hydrated: false, unsynced: [], stale: null, issues: null, approval: null, conflicts: null, conflictErrors: {}, unsyncedConflicts: [], warnings: {} })
let state = empty()
const subs = new Set<() => void>()
const set = (p: Partial<DocSyncState>): void => {
  state = { ...state, ...p }
  if (p.unsynced !== undefined) persistUnsynced(p.unsynced)
  for (const s of subs) s()
}
const revisions = new Map<string, number>()
const latest = new Map<string, number>()
const changesets = new Map<string, string>()
const chains = new Map<string, Promise<void>>()
/** Bodies this client pushed whose own echo may still come back on the library stream (the live editor autosaves often). */
const pushed = new Map<string, (string | null)[]>()
let host: DocSyncHost | null = null
let library: DocumentStream | undefined
let retryStartLibrary: (() => void) | undefined
let libraryEpoch = 0
let libraryCursor = 0
/** The persisted cache of `libOwner` was read into `accepted` (so incremental writes are enough). */
let libLoaded = false
let pendingApproval: { path: string; body: string | null; lang: Lang } | null = null

export const docSync = {
  subscribe(cb: () => void): () => void { subs.add(cb); return () => { subs.delete(cb) } },
  get state(): DocSyncState { return state },
  attach(h: DocSyncHost): void { host = h },
  /** Forget everything (hub disconnected / switched). */
  reset(): void { persistLibrary(); libOwner = undefined; libLoaded = false; libMeta = null; libReplaceAll = false; libMetaDirty = false; dirtyDocs.clear(); accepted.clear(); libraryEpoch++; retryStartLibrary = undefined; library?.stop(); library = undefined; draftKey = undefined; drafts = {}; libraryCursor = 0; revisions.clear(); latest.clear(); changesets.clear(); chains.clear(); pushed.clear(); pendingApproval = null; state = empty(); for (const s of subs) s() },
  /** Force-reconnect the document library SSE stream (or immediately trigger initial hydrate if still retrying). */
  reconnect(): void {
    if (library) {
      library.kick(true)
      return
    }
    retryStartLibrary?.()
  },
  revisionOf: (path: string): number | undefined => revisions.get(path),
  /** First-run writes have already passed commit/approval; mirror them without a second HTTP write or conflict. */
  acceptCommitted(docs: RemoteDoc[]): void {
    for (const d of docs) { latest.set(d.path, d.revision); revisions.set(d.path, d.revision); remember(d.path, d.body, d.revision); host?.putLocal(d.path, d.body) }
    const accepted = new Set(docs.map(d => d.path))
    dropDrafts(accepted)
    const nextConflictErrors = { ...state.conflictErrors }
    const nextWarnings = { ...state.warnings }
    for (const p of accepted) {
      delete nextConflictErrors[p]
      delete nextWarnings[p]
    }
    set({
      unsynced: state.unsynced.filter(p => !accepted.has(p)),
      unsyncedConflicts: state.unsyncedConflicts.filter(p => !accepted.has(p)),
      conflicts: state.conflicts?.filter(d => !accepted.has(d.path)) ?? null,
      conflictErrors: nextConflictErrors,
      warnings: nextWarnings,
    })
  },
  changesetOf: (path: string): string | undefined => changesets.get(path),
  /** Session and library notifications deduplicate by accepted revision. */
  async receiveWrite(path: string, revision: number, changesetId: string): Promise<void> {
    const b = docBackend()
    if (b.kind !== 'http' || revision <= (latest.get(path) ?? 0)) return
    const d = await b.get(path)
    applyAccepted(path, d?.body, d?.revision ?? revision, changesetId, undefined, { updatedAt: d?.updatedAt, author: d?.session })
  },

  /** Transaction-consistent library followed by its durable change log. */
  async hydrate(prefetched?: LibrarySnapshot): Promise<number> {
    if (docBackend().kind !== 'http' || !host || !isPluginEnabled('anywhere.docs')) return 0
    const epoch = libraryEpoch
    const snapshot = prefetched ?? await hubClient.get<LibrarySnapshot>('/api/v1/docs/sync')
    if (epoch !== libraryEpoch || !host) return 0
    if (snapshot.feature_disabled === true) return 0
    const present = new Set(snapshot.docs.map(d => d.path))
    const previous = new Set([...(host.paths?.() ?? []), ...revisions.keys(), ...state.unsynced])
    const batch: Array<{ path: string; body: string | undefined }> = []
    for (const d of snapshot.docs) applyAccepted(d.path, d.body, d.revision, undefined, batch, { updatedAt: d.updatedAt })
    for (const path of previous) if (!present.has(path)) applyAccepted(path, undefined, revisions.get(path) ?? 0, undefined, batch)
    if (batch.length > 0) {
      if (host.putLocalBatch) host.putLocalBatch(batch)
      else for (const item of batch) host.putLocal(item.path, item.body)
    }
    if (Array.isArray(snapshot.folders)) host.setFolders?.(snapshot.folders)
    if (snapshot.redirects && typeof snapshot.redirects === 'object') host.setRedirects?.(snapshot.redirects)
    libraryCursor = snapshot.asOfSeq
    if (library && snapshot.asOfSeq < library.after) library.setCursor(snapshot.asOfSeq, true)
    const lib = libraryId()
    if (lib) {
      if (libOwner !== lib) { libOwner = lib; libLoaded = false }
      // Without the persisted copy loaded, rows of documents deleted meanwhile may linger on disk: rewrite the library once.
      if (!libLoaded) { libReplaceAll = true; libLoaded = true }
      libMeta = {
        v: 2,
        asOfSeq: snapshot.asOfSeq,
        folders: Array.isArray(snapshot.folders) ? snapshot.folders : (libMeta?.folders ?? []),
        redirects: snapshot.redirects && typeof snapshot.redirects === 'object' ? snapshot.redirects : (libMeta?.redirects ?? {}),
        redirectsAt: snapshot.asOfSeq,
        structSeq: 0,
      }
      libMetaDirty = true
      scheduleLibraryFlush()
    }
    set({ hydrated: true })
    return snapshot.docs.length
  },

  /**
   * Bring the library up to date from the persisted cursor using the change log only. Returns false when the caller must
   * take the full snapshot instead: no cursor, a delete/revert (a move may have recorded redirects, which only the snapshot
   * returns), or a backlog bigger than CHANGES_PAGE × 4 changes (each change carries a full body; past that the snapshot is
   * cheaper). Changes already applied stay applied; the snapshot then reconciles the rest.
   */
  async catchUp(signal?: AbortSignal): Promise<boolean> {
    if (docBackend().kind !== 'http' || !host || !isPluginEnabled('anywhere.docs') || !libMeta || !libLoaded || libOwner !== libraryId()) return false
    const epoch = libraryEpoch
    let after = libMeta.asOfSeq
    let structural = libMeta.structSeq > libMeta.redirectsAt
    if (structural) return false
    const batch: Array<{ path: string; body: string | undefined }> = []
    let complete = false
    for (let page = 0; page < 4; page++) {
      const r = await hubClient.get<{ changes: LibraryChange[]; cursor: number }>('/api/v1/docs/changes', { query: { after, limit: CHANGES_PAGE }, ...(signal ? { signal } : {}) })
      if (epoch !== libraryEpoch || !host || signal?.aborted) return false
      const list = Array.isArray(r?.changes) ? r.changes : []
      for (const c of list) {
        if (c.change === 'delete' || c.change === 'revert') structural = true
        applyAccepted(c.path, c.body ?? undefined, c.revision, c.changesetId, batch, { updatedAt: c.updatedAt })
        if (c.seq > after) after = c.seq
      }
      if (list.length < CHANGES_PAGE) { complete = true; break }
    }
    if (batch.length > 0) {
      if (host.putLocalBatch) host.putLocalBatch(batch)
      else for (const item of batch) host.putLocal(item.path, item.body)
    }
    if (!complete || structural) return false
    try {
      const f = await hubClient.get<{ folders?: unknown }>('/api/v1/docs/folders', signal ? { signal } : undefined)
      if (epoch !== libraryEpoch || !host || signal?.aborted) return false
      if (Array.isArray(f?.folders)) {
        const folders = f.folders.filter((x): x is string => typeof x === 'string')
        host.setFolders?.(folders)
        updateLibMeta({ folders })
      }
    } catch { /* folders stay as cached; the stream pushes the next change */ }
    libraryCursor = after
    if (libMeta && after > libMeta.asOfSeq) updateLibMeta({ asOfSeq: after })
    set({ hydrated: true })
    return true
  },

  startLibrary(): () => void {
    const epoch = ++libraryEpoch
    library?.stop()
    let stopped = false
    let retry: ReturnType<typeof setTimeout> | undefined
    let attemptGen = 0
    let attemptCtl: AbortController | undefined
    const triggerNow = (): void => {
      if (stopped || epoch !== libraryEpoch || library) return
      if (retry) { clearTimeout(retry); retry = undefined }
      // Abort any hung initial catchUp / /docs/sync attempt so manual reconnect retries immediately.
      if (attemptCtl) {
        try { attemptCtl.abort() } catch { /* ignore */ }
        attemptCtl = undefined
      }
      void start()
    }
    retryStartLibrary = triggerNow
    const start = async (): Promise<void> => {
      if (stopped || epoch !== libraryEpoch || library) return
      const myGen = ++attemptGen
      const ctl = new AbortController()
      attemptCtl = ctl
      try {
        const hub = getHub()
        if (!hub || !isPluginEnabled('anywhere.docs')) return
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(hub.url + '\0' + hub.token))
        if (stopped || epoch !== libraryEpoch) return
        const lib = libraryId()
        if (lib && libOwner !== lib) {
          // Read after the first frame (this runs from an effect, behind an await) so a large library never blocks it.
          const loaded = await libraryStore().load(lib).catch(() => null)
          if (stopped || epoch !== libraryEpoch) return
          libOwner = lib
          libLoaded = loaded !== null
          libMeta = loaded?.meta ?? null
          const paint: Array<{ path: string; body: string | undefined }> = []
          for (const [path, d] of loaded?.docs ?? []) {
            accepted.set(path, d)
            // base revisions for edits made before the hub answers (the body was painted from the cache)
            if (!revisions.has(path)) revisions.set(path, d.revision)
            // The cursor vouches that these are the hub's accepted revisions; without it they are only a paint.
            if (libMeta && !latest.has(path)) latest.set(path, d.revision)
            if (host && host.bodyOf(path) === undefined) paint.push({ path, body: d.body })
          }
          if (host && paint.length > 0) {
            if (host.putLocalBatch) host.putLocalBatch(paint)
            else for (const item of paint) host.putLocal(item.path, item.body)
          }
          if (host && libMeta) { host.setFolders?.(libMeta.folders); host.setRedirects?.(libMeta.redirects) }
          dropLegacyLibrary()
        }
        draftKey = 'aa.docSync.drafts.' + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
        try {
          const value: unknown = JSON.parse(localStorage.getItem(draftKey) ?? '{}')
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            drafts = { ...Object.fromEntries(Object.entries(value).filter(([, b]) => typeof b === 'string' || b === null)), ...drafts } as Record<string, string | null>
            for (const [p, body] of Object.entries(drafts)) host?.putLocal(p, body ?? undefined)
            set({ unsynced: Object.keys(drafts) })
          }
        } catch { /* malformed or unavailable cache */ }
        const caughtUp = await docSync.catchUp(ctl.signal).catch(() => false)
        if (stopped || epoch !== libraryEpoch || myGen !== attemptGen || ctl.signal.aborted || !isPluginEnabled('anywhere.docs')) return
        const hasLeftoverDrafts = state.unsynced.some((p) => !chains.has(p))
        if (!caughtUp || hasLeftoverDrafts) {
          const snapshot = await hubClient.get<LibrarySnapshot>('/api/v1/docs/sync', { signal: ctl.signal })
          if (stopped || epoch !== libraryEpoch || myGen !== attemptGen || ctl.signal.aborted || !host || snapshot.feature_disabled === true) return
          await docSync.hydrate(snapshot)
        }
        if (stopped || epoch !== libraryEpoch || myGen !== attemptGen || ctl.signal.aborted || !isPluginEnabled('anywhere.docs')) return
        library = new DocumentStream({
          client: hubClient,
          after: libraryCursor,
          onChange: (change: LibraryChange) => {
            if (epoch !== libraryEpoch) return
            applyAccepted(change.path, change.body ?? undefined, change.revision, change.changesetId, undefined, { updatedAt: change.updatedAt })
            if (change.seq > libraryCursor) libraryCursor = change.seq
            if (libMeta) {
              const patch: Partial<LibraryMeta> = {}
              if (change.seq > libMeta.asOfSeq) patch.asOfSeq = change.seq
              if (change.change === 'delete' || change.change === 'revert') patch.structSeq = Math.max(libMeta.structSeq, change.seq)
              if (patch.asOfSeq !== undefined || patch.structSeq !== undefined) updateLibMeta(patch)
            }
          },
          onFolders: (folders: string[]) => {
            if (epoch !== libraryEpoch) return
            host?.setFolders?.(folders)
            updateLibMeta({ folders })
          },
          onReset: async () => {
            if (epoch !== libraryEpoch) return
            // The hub's change log restarted below our cursor: revisions from the cache no longer order against it.
            latest.clear()
            await docSync.hydrate()
            if (epoch === libraryEpoch) library?.setCursor(libraryCursor, true)
          },
        })
        library.start()
      } catch (err) {
        // Stop cleanly without retry storm when `anywhere.docs` plugin is disabled/uninstalled.
        if (isApiError(err) && err.code === 'E_PLUGIN_DISABLED') return
        if (!stopped && epoch === libraryEpoch && myGen === attemptGen) {
          // If reloading offline with persisted unsent drafts from a previous session, surface them in UnsyncedBanner.
          const leftover = state.unsynced.filter((p) => !chains.has(p) && !state.unsyncedConflicts.includes(p))
          if (leftover.length > 0) set({ unsyncedConflicts: [...state.unsyncedConflicts, ...leftover] })
          retry = setTimeout(() => { retry = undefined; void start() }, 1000)
        }
      } finally {
        if (attemptCtl === ctl) attemptCtl = undefined
      }
    }
    void start()
    return () => {
      stopped = true
      attemptGen++
      if (attemptCtl) { try { attemptCtl.abort() } catch { /* ignore */ } attemptCtl = undefined }
      if (retry) clearTimeout(retry)
      if (retryStartLibrary === triggerNow) retryStartLibrary = undefined
      if (epoch === libraryEpoch) { libraryEpoch++; library?.stop(); library = undefined }
    }
  },

  /** Apply conflict choices (from the dialog). */
  async resolveConflicts(choices: ConflictPlan): Promise<void> {
    const b = docBackend(); const h = host; const conflicts = state.conflicts
    if (!conflicts || b.kind !== 'http' || !h) return
    const ops = plan(conflicts, choices)
    const lang = h.lang()
    const remaining: string[] = []
    const nextErrors: Record<string, ConflictErrorInfo> = {}

    const clearPath = (p: string): void => {
      dropDrafts([p])
      set({
        unsynced: state.unsynced.filter((x) => x !== p),
        unsyncedConflicts: state.unsyncedConflicts.filter((x) => x !== p),
      })
    }

    const applyServerVersion = async (path: string, conflict: ConflictEntry | undefined): Promise<boolean> => {
      try {
        const d = await b.get(path)
        if (d) {
          latest.set(d.path, d.revision)
          revisions.set(d.path, d.revision)
          remember(d.path, d.body, d.revision)
          h.putLocal(d.path, d.body)
        } else {
          revisions.delete(path)
          remember(path, undefined, 0)
          h.putLocal(path, undefined)
        }
        clearPath(path)
        return true
      } catch (e) {
        if (conflict && conflict.hubBody !== undefined) {
          latest.set(path, conflict.hubRevision)
          revisions.set(path, conflict.hubRevision)
          remember(path, conflict.hubBody, conflict.hubRevision)
          h.putLocal(path, conflict.hubBody)
          clearPath(path)
          return true
        }
        fail(path, e)
        nextErrors[path] = { code: isApiError(e) ? e.code : 'E_INTERNAL', issues: [] }
        return false
      }
    }

    for (const op of ops) {
      const conflict = conflicts.find((c) => c.path === op.path)
      if (op.action === 'overwriteLocal') {
        const ok = await applyServerVersion(op.path, conflict)
        if (!ok) remaining.push(op.path)
      } else if (op.action === 'writeCopy') {
        const localBody = h.bodyOf(op.path)
        const ok = await applyServerVersion(op.path, conflict)
        if (!ok) {
          remaining.push(op.path)
        } else if (localBody !== undefined && op.copyPath) {
          h.putLocal(op.copyPath, localBody)
          docSync.push(op.copyPath, localBody)
        }
      } else if (op.action === 'upload') {
        // Upload local version. Choosing "Upload mine" + "Apply choices" in the modal is an explicit human confirmation,
        // so if the path requires an approval token (e.g. `system/home` or `system/nav`), mint one and complete the commit.
        const localBody = h.bodyOf(op.path) ?? null
        const baseReq = {
          path: op.path,
          body: localBody,
          ...(conflict?.hubRevision !== undefined ? { baseRevision: conflict.hubRevision } : {}),
          lang,
        }
        try {
          let approved = false
          let r = await b.commit(baseReq)
          if (!r.ok && r.code === 'E_APPROVAL_REQUIRED') {
            const { token } = await b.approve([{ path: op.path, body: localBody }])
            approved = true
            r = await b.commit({ ...baseReq, description: 'resolved conflict in UI', approvalToken: token })
          }
          if (r.ok) {
            for (const x of r.revisions) { latest.set(x.path, x.revision); revisions.set(x.path, x.revision); if (x.path === op.path) remember(x.path, localBody, x.revision) }
            if (r.changesetId) changesets.set(op.path, r.changesetId)
            clearPath(op.path)
            if (approved && r.changesetId) {
              h.toast(h.t('live.doc.approved', { path: op.path }), { tone: 'ok', undo: () => { void docSync.revert(r.changesetId, op.path) } })
            }
          } else if (r.code === 'E_CONFLICT' && r.issues.flatMap((i) => i.issues).some((i) => i.code === 'E_STALE_BASE')) {
            // Hub advanced again: re-fetch; if already equal, accept cleanly, else refresh conflict & notify user.
            const fresh = await b.get(op.path).catch(() => null)
            if (fresh && normBody(fresh.body) === normBody(localBody ?? undefined)) {
              latest.set(op.path, fresh.revision)
              revisions.set(op.path, fresh.revision)
              remember(op.path, fresh.body, fresh.revision)
              h.putLocal(op.path, fresh.body)
              clearPath(op.path)
            } else {
              if (fresh) {
                const updated: ConflictEntry = {
                  path: op.path,
                  kind: 'diverged',
                  hubBody: fresh.body,
                  hubRevision: fresh.revision,
                  localBody: localBody ?? undefined,
                  baseBody: accepted.get(op.path)?.body,
                  ...(fresh.updatedAt ? { hubUpdatedAt: fresh.updatedAt } : {}),
                  ...(fresh.session ? { hubAuthor: fresh.session } : {}),
                }
                const newConflicts = [...(state.conflicts ?? []).filter((c) => c.path !== op.path), updated]
                set({ conflicts: newConflicts })
              }
              nextErrors[op.path] = { code: 'E_STALE_BASE', issues: [] }
              h.toast(h.t('live.doc.stale.title', { path: op.path }), { tone: 'danger' })
              remaining.push(op.path)
            }
          } else {
            const mine = r.issues.find((i) => i.path === op.path)?.issues ?? r.issues.flatMap((i) => i.issues)
            nextErrors[op.path] = { code: r.code, issues: mine }
            h.toast(h.t('live.doc.syncFail', { path: op.path, error: errText(h.t, mine[0]?.code ?? r.code) }), { tone: 'danger' })
            remaining.push(op.path)
          }
        } catch (e) {
          fail(op.path, e)
          nextErrors[op.path] = { code: isApiError(e) ? e.code : 'E_INTERNAL', issues: [] }
          remaining.push(op.path)
        }
      }
    }
    const leftConflicts = (state.conflicts ?? []).filter((c) => remaining.includes(c.path))
    set({
      conflicts: leftConflicts.length ? leftConflicts : null,
      conflictErrors: leftConflicts.length ? nextErrors : {},
    })
  },

  /** The live editor had unsaved typing when the hub's version arrived and could not merge the two: keep the typed version locally
   *  (not committed) and raise the normal conflict dialog, so the person chooses upload / use server / keep a copy. */
  holdConflict(path: string, localBody: string, hubBody: string | undefined, opts?: { baseBody?: string; hubUpdatedAt?: number; hubAuthor?: string }): void {
    const h = host
    if (docBackend().kind !== 'http' || !h) return
    drafts[path] = localBody
    h.putLocal(path, localBody)
    markUnsynced(path, true)
    persistUnsynced(state.unsynced)
    const conflict: ConflictEntry = {
      path,
      kind: classify(localBody, hubBody),
      hubBody,
      hubRevision: hubBody === undefined ? 0 : revisions.get(path) ?? 0,
      localBody,
      baseBody: opts?.baseBody ?? accepted.get(path)?.body,
      ...(opts?.hubUpdatedAt !== undefined ? { hubUpdatedAt: opts.hubUpdatedAt } : {}),
      ...(opts?.hubAuthor ? { hubAuthor: opts.hubAuthor } : {}),
    }
    set({ conflicts: [...(state.conflicts ?? []).filter((c) => c.path !== path), conflict] })
  },
  /** Update the locally held draft for a conflicted path (e.g. continued typing after clicking "Handle later")
   *  without committing to the hub or overwriting the remote revision. */
  updateHeldDraft(path: string, localBody: string): void {
    const h = host
    if (docBackend().kind !== 'http' || !h) return
    if (!state.unsynced.includes(path) && !state.unsyncedConflicts.includes(path) && !state.conflicts?.some((c) => c.path === path)) {
      return
    }
    drafts[path] = localBody
    h.putLocal(path, localBody)
    persistUnsynced(state.unsynced)
    if (state.conflicts?.some((c) => c.path === path)) {
      set({
        conflicts: state.conflicts.map((c) => (c.path === path ? { ...c, localBody, kind: classify(localBody, c.hubBody) } : c)),
      })
    }
  },
  /** Local draft body stored for a path, if any. */
  localDraftOf: (path: string): string | undefined => {
    const d = drafts[path]
    if (typeof d === 'string') return d
    return host?.bodyOf(path)
  },
  /** Whether `path` has an unresolved conflict (the live editor pauses autosave until it is settled). */
  hasConflict: (path: string): boolean => !!state.conflicts?.some((c) => c.path === path),
  /** Whether a write of `path` is on its way to the hub right now. */
  inFlight: (path: string): boolean => chains.has(path),

  /** Dismiss the conflict dialog without resolving; paths stay in unsyncedConflicts banner. */
  dismissConflicts(): void { set({ conflicts: null, conflictErrors: {} }) },

  /** Re-open the review dialog from the banner: re-run hydrate, which re-classifies local vs hub (never overwrites local edits) and rebuilds `conflicts`. */
  async reopenConflicts(): Promise<void> {
    try { await docSync.hydrate() } catch { /* hub unreachable: the banner stays, nothing is lost */ }
  },

  /** Called by the store after it applied a local change. `body === undefined` = delete. */
  push(path: string, body: string | undefined): void {
    const b = docBackend()
    if (b.kind !== 'http' || !host || !isPluginEnabled('anywhere.docs')) return
    drafts[path] = body ?? null
    const own = pushed.get(path) ?? []
    own.push(body ?? null); if (own.length > 8) own.shift()
    pushed.set(path, own)
    markUnsynced(path)
    persistUnsynced(state.unsynced)
    const lang = host.lang()
    const prev = chains.get(path) ?? Promise.resolve()
    const epoch = libraryEpoch
    const next = prev.then(() => epoch === libraryEpoch ? doCommit(b, path, body ?? null, lang, epoch) : undefined).catch(() => { /* handled inside */ })
    chains.set(path, next)
    void next.finally(() => { if (chains.get(path) === next) chains.delete(path) })
  },

  /** Approval dialog answers. */
  async approve(): Promise<void> {
    const p = pendingApproval; const b = docBackend(); const h = host
    set({ approval: null }); pendingApproval = null
    if (!p || b.kind !== 'http' || !h) return
    try {
      const { token } = await b.approve([{ path: p.path, body: p.body }])
      const r = await b.commit({ path: p.path, body: p.body, ...(revisions.has(p.path) ? { baseRevision: revisions.get(p.path)! } : {}), lang: p.lang, description: 'approved in UI', approvalToken: token })
      await settle(b, p.path, p.body, p.lang, r, true)
    } catch (e) { fail(p.path, e) }
  },
  async declineApproval(): Promise<void> {
    const p = state.approval; set({ approval: null }); pendingApproval = null
    if (p) await docSync.reload(p.path)
  },
  /** Read-only on-demand fetch for deep-links (e.g. cross-project `[[...]]` links not yet in local cache). Never marks the path unsynced. */
  async loadOnDemand(path: string): Promise<DocLoadStatus> {
    const b = docBackend(); const h = host
    if (!getHub() || b.kind !== 'http' || !h) return 'offline'
    try {
      const d = await b.get(path)
      if (!d) return 'not_found'
      latest.set(d.path, d.revision)
      revisions.set(d.path, d.revision)
      remember(d.path, d.body, d.revision)
      h.putLocal(d.path, d.body)
      return 'loaded'
    } catch (e) {
      if (isApiError(e)) {
        if (e.status === 401 || e.status === 403 || e.code === 'E_FORBIDDEN' || e.code === 'E_UNAUTHENTICATED' || e.code === 'E_TOKEN_REVOKED' || e.code === 'E_SCOPE_DENIED') {
          return 'forbidden'
        }
        if (e.status === 404 || e.code === 'E_NOT_FOUND' || e.code === 'E_DOC_NOT_FOUND') {
          return 'not_found'
        }
      }
      return 'error'
    }
  },
  /** Drop the local version of `path` and take the hub's. */
  async reload(path: string): Promise<void> {
    const b = docBackend(); const h = host
    dropDrafts([path])
    const nextConflictErrors = { ...state.conflictErrors }
    delete nextConflictErrors[path]
    const nextWarnings = { ...state.warnings }
    delete nextWarnings[path]
    set({
      stale: null,
      issues: null,
      unsynced: state.unsynced.filter((x) => x !== path),
      unsyncedConflicts: state.unsyncedConflicts.filter((x) => x !== path),
      conflicts: state.conflicts?.filter((c) => c.path !== path) ?? null,
      conflictErrors: nextConflictErrors,
      warnings: nextWarnings,
    })
    if (b.kind !== 'http' || !h) return
    try {
      const d = await b.get(path)
      if (d) { latest.set(d.path, d.revision); revisions.set(d.path, d.revision); remember(d.path, d.body, d.revision); h.putLocal(path, d.body) } else { revisions.delete(path); remember(path, undefined, 0); h.putLocal(path, undefined) }
    } catch (e) { fail(path, e) }
  },
  dismiss(): void { set({ stale: null, issues: null }) },
  dismissWarning(path: string): void {
    if (!(path in state.warnings)) return
    const nextWarnings = { ...state.warnings }
    delete nextWarnings[path]
    set({ warnings: nextWarnings })
  },

  async revert(changesetId: string, path: string): Promise<boolean> {
    const b = docBackend(); const h = host
    if (b.kind !== 'http' || !h) return false
    try {
      const r = await b.revert(changesetId)
      if (r.ok) {
        if (path) await docSync.reload(path); else await docSync.hydrate()
        return true
      }
      if (r.code === 'E_CONFLICT') {
        h.toast(h.t('docs.revert.conflict'), { tone: 'danger' })
      } else {
        h.toast(h.t('live.doc.revert.fail', { code: r.code }), { tone: 'danger' })
      }
    } catch (e) { fail(path || changesetId, e) }
    return false
  },

  async createFolder(path: string): Promise<FolderOutcome> {
    const b = docBackend()
    if (b.kind !== 'http') return { ok: true, folders: [], local: true }
    const r = await b.createFolder(path)
    if (r.ok) host?.setFolders?.(r.folders)
    return r
  },

  async deleteFolder(path: string, recursive = false): Promise<FolderOutcome> {
    const b = docBackend()
    if (b.kind !== 'http') return { ok: true, folders: [], local: true }
    const r = await b.deleteFolder(path, recursive)
    if (r.ok) {
      host?.setFolders?.(r.folders)
      if (recursive) await docSync.hydrate()
    }
    return r
  },

  async move(from: string, to: string, kind: 'auto' | 'doc' | 'folder' = 'auto'): Promise<MoveOutcome> {
    const b = docBackend()
    if (b.kind !== 'http') return { ok: true, moved: [], movedFolders: [], updatedLinks: [], folders: [], local: true }
    // Wait for any in-flight writes on `from` or `from/*` before moving so trailing pushes do not race with rename.
    const cleanFrom = from.replace(/^\/+|\/+$/g, '')
    const prefix = `${cleanFrom}/`
    for (;;) {
      const pending: Promise<void>[] = []
      for (const [k, p] of chains.entries()) {
        if (k === from || k === cleanFrom || k.startsWith(prefix)) pending.push(p)
      }
      if (pending.length === 0) break
      await Promise.allSettled(pending)
    }
    const r = await b.move(from, to, kind)
    if (r.ok) {
      const nextWarnings = { ...state.warnings }
      let changed = false
      for (const k of Object.keys(nextWarnings)) {
        if (k === from || k.startsWith(from + '/')) { delete nextWarnings[k]; changed = true }
      }
      if (changed) set({ warnings: nextWarnings })
      host?.setFolders?.(r.folders)
      await docSync.hydrate()
    }
    return r
  },
}

async function doCommit(b: DocBackend, path: string, body: string | null, lang: Lang, epoch: number): Promise<void> {
  try {
    const r = await b.commit({ path, body, ...(revisions.has(path) ? { baseRevision: revisions.get(path)! } : {}), lang })
    if (epoch === libraryEpoch) await settle(b, path, body, lang, r, false)
  } catch (e) { if (epoch === libraryEpoch) fail(path, e) }
}

/** Pure helper (testable in live-api.mjs): merge non-blocking commit warnings into the per-path warning map. */
export function applyCommitWarnings(
  prev: Record<string, DocIssue[]>,
  path: string,
  warnings?: PathWarnings[],
): Record<string, DocIssue[]> {
  const next = { ...prev }
  delete next[path]
  if (warnings?.length) {
    for (const pw of warnings) {
      if (pw.warnings.length) next[pw.path] = pw.warnings
    }
  }
  return next
}

async function settle(b: DocBackend, path: string, body: string | null, lang: Lang, r: CommitOutcome, approved: boolean): Promise<void> {
  const h = host
  if (!h) return
  if (r.ok) {
    for (const x of r.revisions) { latest.set(x.path, x.revision); revisions.set(x.path, x.revision); if (x.path === path) remember(path, body, x.revision) }
    if (r.changesetId) changesets.set(path, r.changesetId)
    const nextWarnings = applyCommitWarnings(state.warnings, path, r.warnings)
    if ((h.bodyOf(path) ?? null) === body) {
      dropDrafts([path])
      const nextConflictErrors = { ...state.conflictErrors }
      delete nextConflictErrors[path]
      set({
        unsynced: state.unsynced.filter((x) => x !== path),
        unsyncedConflicts: state.unsyncedConflicts.filter(x => x !== path),
        conflicts: state.conflicts?.filter(x => x.path !== path) ?? null,
        conflictErrors: nextConflictErrors,
        warnings: nextWarnings,
      })
    } else if (r.warnings?.length || path in state.warnings) {
      set({ warnings: nextWarnings })
    }
    if (approved && r.changesetId) h.toast(h.t('live.doc.approved', { path }), { tone: 'ok', undo: () => { void docSync.revert(r.changesetId, path) } })
    return
  }
  const mine = r.issues.find((i) => i.path === path)?.issues ?? r.issues.flatMap((i) => i.issues)
  markUnsynced(path)
  if (r.code === 'E_APPROVAL_REQUIRED') { pendingApproval = { path, body, lang }; set({ approval: { path, body } }); return }
  if (r.code === 'E_CONFLICT' && mine.some((i) => i.code === 'E_STALE_BASE')) {
    // DOC-02: Fetch the latest hub version and surface a diff-capable ConflictDialog instead of forcing a blind overwrite.
    try {
      const fresh = await b.get(path)
      if (fresh) {
        if (normBody(fresh.body) === normBody(body ?? undefined)) {
          latest.set(path, fresh.revision)
          revisions.set(path, fresh.revision)
          remember(path, fresh.body, fresh.revision)
          dropDrafts([path])
          set({
            unsynced: state.unsynced.filter((x) => x !== path),
            unsyncedConflicts: state.unsyncedConflicts.filter((x) => x !== path),
            conflicts: state.conflicts?.filter((x) => x.path !== path) ?? null,
          })
          return
        }
        const conflict: ConflictEntry = {
          path,
          kind: classify(body ?? undefined, fresh.body),
          hubBody: fresh.body,
          hubRevision: fresh.revision,
          localBody: body ?? undefined,
          baseBody: accepted.get(path)?.body,
          ...(fresh.updatedAt ? { hubUpdatedAt: fresh.updatedAt } : {}),
          ...(fresh.session ? { hubAuthor: fresh.session } : {}),
        }
        set({
          conflicts: [...(state.conflicts ?? []).filter((c) => c.path !== path), conflict],
          unsyncedConflicts: [...new Set([...state.unsyncedConflicts, path])],
        })
        return
      }
    } catch {
      // Fallback to stale reload prompt if remote fetch is unreachable.
    }
    markUnsynced(path, true)
    set({ stale: { path } })
    return
  }
  markUnsynced(path, true)
  set({ issues: { path, list: mine, code: r.code } })
}

function markUnsynced(path: string, isConflict = false): void {
  if (!state.unsynced.includes(path)) set({ unsynced: [...state.unsynced, path] })
  if (isConflict && !state.unsyncedConflicts.includes(path)) {
    set({ unsyncedConflicts: [...state.unsyncedConflicts, path] })
  }
}
function fail(path: string, e: unknown): void {
  markUnsynced(path, true)
  const h = host
  if (!h) return
  const code = isApiError(e) ? e.code : 'E_INTERNAL'
  h.toast(h.t('live.doc.syncFail', { path, error: errText(h.t, code) }), { tone: 'danger' })
}

function applyAccepted(
  path: string,
  body: string | undefined,
  revision: number,
  changesetId?: string,
  batch?: Array<{ path: string; body: string | undefined }>,
  meta?: { updatedAt?: number; author?: string },
): void {
  const h = host
  if (!h || revision < (latest.get(path) ?? 0)) return
  const local = h.bodyOf(path)
  const prevAccepted = accepted.get(path)?.body
  // The echo of an earlier save of ours, arriving after we already typed further: accepted history, not someone else's change.
  const own = pushed.get(path)
  const echo = own?.indexOf(body ?? null) ?? -1
  if (normBody(local) !== normBody(body) && echo >= 0 && (state.unsynced.includes(path) || chains.has(path))) {
    own!.splice(0, echo + 1)
    latest.set(path, revision)
    remember(path, body, revision)
    if (body === undefined) revisions.delete(path); else if (!chains.has(path)) revisions.set(path, revision)
    if (changesetId) changesets.set(path, changesetId)
    return
  }
  if (normBody(local) !== normBody(body) && (state.unsynced.includes(path) || chains.has(path))) {
    // Keep the hub's accepted body in the persisted cache (the cursor moves past this change); the draft stays in drafts.
    remember(path, body, revision)
    const conflict: ConflictEntry = {
      path,
      kind: classify(local, body),
      hubBody: body,
      hubRevision: body === undefined ? 0 : revision,
      localBody: local,
      baseBody: prevAccepted,
      ...(meta?.updatedAt !== undefined ? { hubUpdatedAt: meta.updatedAt } : {}),
      ...(meta?.author ? { hubAuthor: meta.author } : {}),
    }
    set({ conflicts: [...(state.conflicts ?? []).filter(c => c.path !== path), conflict], unsyncedConflicts: [...new Set([...state.unsyncedConflicts, path])] })
    return
  }
  latest.set(path, revision)
  remember(path, body, revision)
  if (body === undefined) revisions.delete(path); else revisions.set(path, revision)
  if (changesetId) changesets.set(path, changesetId)
  if (local !== body) {
    if (batch) batch.push({ path, body })
    else h.putLocal(path, body)
  }
  if (state.unsynced.includes(path)) {
    dropDrafts([path])
    const nextConflictErrors = { ...state.conflictErrors }
    delete nextConflictErrors[path]
    set({
      unsynced: state.unsynced.filter(p => p !== path),
      unsyncedConflicts: state.unsyncedConflicts.filter(p => p !== path),
      conflicts: state.conflicts?.filter(c => c.path !== path) ?? null,
      conflictErrors: nextConflictErrors,
    })
  }
}
