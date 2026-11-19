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
import { docBackend } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { errText } from './errors'
import type { CommitOutcome, DocBackend, DocIssue } from '../../lib/api/docBackend'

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
export interface ConflictEntry { path: string; kind: ConflictKind; hubBody: string | undefined; hubRevision: number }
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

/** Build a copy path that is valid for its directory and doesn't violate shard rules.
 *  For sharded journal paths, the copy goes into inbox/ instead (which is never sharded). */
export function safeCopyPath(path: string): string {
  if (path.startsWith('journal/') || path.startsWith('ledger/')) {
    // sharded dirs: copy goes to inbox/ using the base filename
    const name = path.split('/').at(-1) ?? path
    return `inbox/${name}-local-copy`
  }
  const slash = path.lastIndexOf('/')
  if (slash === -1) return `${path}-local-copy`
  return `${path.slice(0, slash)}/${path.slice(slash + 1)}-local-copy`
}

const UNSYNCED_PERSIST_KEY = 'aa.docSync.unsynced'

function loadPersistedUnsynced(): string[] {
  try { const v = localStorage.getItem(UNSYNCED_PERSIST_KEY); return v ? (JSON.parse(v) as string[]) : [] } catch { return [] }
}
function persistUnsynced(list: string[]): void {
  try { if (list.length) localStorage.setItem(UNSYNCED_PERSIST_KEY, JSON.stringify(list)); else localStorage.removeItem(UNSYNCED_PERSIST_KEY) } catch { /* ignore */ }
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
  /** how many conflicts are unresolved (shown in persistent banner) */
  unsyncedConflicts: string[]
}
export interface DocSyncHost {
  putLocal: (path: string, body: string | undefined) => void
  bodyOf: (path: string) => string | undefined
  lang: () => Lang
  toast: (text: string, o?: { undo?: () => void; tone?: 'default' | 'ok' | 'danger' }) => void
  t: (key: string, p?: Record<string, string | number>) => string
}

const empty = (): DocSyncState => ({ hydrated: false, unsynced: loadPersistedUnsynced(), stale: null, issues: null, approval: null, conflicts: null, unsyncedConflicts: loadPersistedUnsynced() })
let state = empty()
const subs = new Set<() => void>()
const set = (p: Partial<DocSyncState>): void => {
  state = { ...state, ...p }
  if (p.unsynced !== undefined) persistUnsynced(p.unsynced)
  for (const s of subs) s()
}
const revisions = new Map<string, number>()
const changesets = new Map<string, string>()
const chains = new Map<string, Promise<void>>()
let host: DocSyncHost | null = null
let pendingApproval: { path: string; body: string | null; lang: Lang } | null = null

export const docSync = {
  subscribe(cb: () => void): () => void { subs.add(cb); return () => { subs.delete(cb) } },
  get state(): DocSyncState { return state },
  attach(h: DocSyncHost): void { host = h },
  /** Forget everything (hub disconnected / switched). */
  reset(): void { revisions.clear(); changesets.clear(); chains.clear(); pendingApproval = null; state = empty(); for (const s of subs) s() },
  revisionOf: (path: string): number | undefined => revisions.get(path),
  changesetOf: (path: string): string | undefined => changesets.get(path),

  /** Pull every hub document into the local store.
   *  For paths that have local edits (unsynced) or diverged content, collect conflicts and show the dialog instead of silently skipping.
   *  Hub-only paths are pulled in directly. Local-only paths are left alone. */
  async hydrate(): Promise<number> {
    const b = docBackend(); const h = host
    if (b.kind !== 'http' || !h) return 0
    const list = await b.list()
    let n = 0
    const conflicts: ConflictEntry[] = []
    const queue = [...list]
    const worker = async (): Promise<void> => {
      for (let it = queue.shift(); it; it = queue.shift()) {
        const localBody = h.bodyOf(it.path)
        const isUnsynced = state.unsynced.includes(it.path)
        const d = await b.get(it.path)
        if (!d) continue
        revisions.set(d.path, d.revision)
        const kind = classify(localBody, d.body)
        if (kind === 'identical') {
          // already in sync
        } else if (kind === 'hubOnly') {
          h.putLocal(d.path, d.body); n++
        } else if (kind === 'diverged' || (kind === 'localOnly' && isUnsynced)) {
          // local edits exist — record conflict, do not overwrite
          conflicts.push({ path: d.path, kind, hubBody: d.body, hubRevision: d.revision })
        } else {
          // localOnly and not unsynced: local content the hub doesn't know about yet, keep it
          h.putLocal(d.path, d.body); n++
        }
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    if (conflicts.length > 0) {
      set({ hydrated: true, conflicts, unsyncedConflicts: conflicts.map((c) => c.path) })
    } else {
      set({ hydrated: true })
    }
    return n
  },

  /** Apply conflict choices (from the dialog). */
  async resolveConflicts(choices: ConflictPlan): Promise<void> {
    const b = docBackend(); const h = host; const conflicts = state.conflicts
    if (!conflicts || b.kind !== 'http' || !h) return
    const ops = plan(conflicts, choices)
    const lang = h.lang()
    const remaining: string[] = []
    for (const op of ops) {
      if (op.action === 'overwriteLocal') {
        // take hub version
        const d = await b.get(op.path).catch(() => null)
        if (d) { revisions.set(d.path, d.revision); h.putLocal(d.path, d.body) }
        // remove from unsynced
        set({ unsynced: state.unsynced.filter((x) => x !== op.path), unsyncedConflicts: state.unsyncedConflicts.filter((x) => x !== op.path) })
      } else if (op.action === 'writeCopy') {
        // write local body under sibling path, then take hub version
        const localBody = h.bodyOf(op.path)
        if (localBody !== undefined && op.copyPath) h.putLocal(op.copyPath, localBody)
        const d = await b.get(op.path).catch(() => null)
        if (d) { revisions.set(d.path, d.revision); h.putLocal(d.path, d.body) }
        set({ unsynced: state.unsynced.filter((x) => x !== op.path), unsyncedConflicts: state.unsyncedConflicts.filter((x) => x !== op.path) })
      } else if (op.action === 'upload') {
        // upload local version; on E_STALE_BASE re-prompt with current hub revision
        const localBody = h.bodyOf(op.path) ?? null
        const conflict = conflicts.find((c) => c.path === op.path)
        try {
          const r = await b.commit({ path: op.path, body: localBody, baseRevision: conflict?.hubRevision, lang })
          if (r.ok) {
            for (const x of r.revisions) revisions.set(x.path, x.revision)
            set({ unsynced: state.unsynced.filter((x) => x !== op.path), unsyncedConflicts: state.unsyncedConflicts.filter((x) => x !== op.path) })
          } else if (r.code === 'E_CONFLICT' && r.issues.flatMap((i) => i.issues).some((i) => i.code === 'E_STALE_BASE')) {
            // hub advanced again: re-fetch and re-add to conflicts
            const fresh = await b.get(op.path).catch(() => null)
            if (fresh) {
              const updated = { path: op.path, kind: 'diverged' as ConflictKind, hubBody: fresh.body, hubRevision: fresh.revision }
              const newConflicts = [...(state.conflicts ?? []).filter((c) => c.path !== op.path), updated]
              set({ conflicts: newConflicts })
              remaining.push(op.path)
            }
          } else {
            remaining.push(op.path)
          }
        } catch { remaining.push(op.path) }
      }
    }
    // dismiss dialog if all resolved
    const leftConflicts = (state.conflicts ?? []).filter((c) => remaining.includes(c.path))
    set({ conflicts: leftConflicts.length ? leftConflicts : null })
  },

  /** Dismiss the conflict dialog without resolving; paths stay in unsyncedConflicts banner. */
  dismissConflicts(): void { set({ conflicts: null }) },

  /** Re-open the review dialog from the banner: re-run hydrate, which re-classifies local vs hub (never overwrites local edits) and rebuilds `conflicts`. */
  async reopenConflicts(): Promise<void> {
    try { await docSync.hydrate() } catch { /* hub unreachable: the banner stays, nothing is lost */ }
  },

  /** Called by the store after it applied a local change. `body === undefined` = delete. */
  push(path: string, body: string | undefined): void {
    const b = docBackend()
    if (b.kind !== 'http' || !host) return
    const lang = host.lang()
    const prev = chains.get(path) ?? Promise.resolve()
    const next = prev.then(() => doCommit(b, path, body ?? null, lang)).catch(() => { /* handled inside */ })
    chains.set(path, next)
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
  /** Drop the local version of `path` and take the hub's. */
  async reload(path: string): Promise<void> {
    const b = docBackend(); const h = host
    set({ stale: null, issues: null, unsynced: state.unsynced.filter((x) => x !== path), unsyncedConflicts: state.unsyncedConflicts.filter((x) => x !== path) })
    if (b.kind !== 'http' || !h) return
    try {
      const d = await b.get(path)
      if (d) { revisions.set(path, d.revision); h.putLocal(path, d.body) } else { revisions.delete(path); h.putLocal(path, undefined) }
    } catch (e) { fail(path, e) }
  },
  dismiss(): void { set({ stale: null, issues: null }) },

  async revert(changesetId: string, path: string): Promise<boolean> {
    const b = docBackend(); const h = host
    if (b.kind !== 'http' || !h) return false
    try {
      const r = await b.revert(changesetId)
      if (r.ok) { await docSync.reload(path); return true }
      h.toast(h.t('live.doc.revert.fail', { code: r.code }), { tone: 'danger' })
    } catch (e) { fail(path, e) }
    return false
  },
}

async function doCommit(b: DocBackend, path: string, body: string | null, lang: Lang): Promise<void> {
  try {
    const r = await b.commit({ path, body, ...(revisions.has(path) ? { baseRevision: revisions.get(path)! } : {}), lang })
    await settle(b, path, body, lang, r, false)
  } catch (e) { fail(path, e) }
}

async function settle(b: DocBackend, path: string, body: string | null, lang: Lang, r: CommitOutcome, approved: boolean): Promise<void> {
  const h = host
  if (!h) return
  if (r.ok) {
    for (const x of r.revisions) revisions.set(x.path, x.revision)
    if (r.changesetId) changesets.set(path, r.changesetId)
    set({ unsynced: state.unsynced.filter((x) => x !== path) })
    if (approved && r.changesetId) h.toast(h.t('live.doc.approved', { path }), { tone: 'ok', undo: () => { void docSync.revert(r.changesetId, path) } })
    return
  }
  const mine = r.issues.find((i) => i.path === path)?.issues ?? r.issues.flatMap((i) => i.issues)
  markUnsynced(path)
  if (r.code === 'E_APPROVAL_REQUIRED') { pendingApproval = { path, body, lang }; set({ approval: { path, body } }); return }
  if (r.code === 'E_CONFLICT' && mine.some((i) => i.code === 'E_STALE_BASE')) { set({ stale: { path } }); return }
  set({ issues: { path, list: mine, code: r.code } })
  void b
}

function markUnsynced(path: string): void {
  if (!state.unsynced.includes(path)) set({ unsynced: [...state.unsynced, path] })
  if (!state.unsyncedConflicts.includes(path)) set({ unsyncedConflicts: [...state.unsyncedConflicts, path] })
}
function fail(path: string, e: unknown): void {
  markUnsynced(path)
  const h = host
  if (!h) return
  const code = isApiError(e) ? e.code : 'E_INTERNAL'
  h.toast(h.t('live.doc.syncFail', { path, error: errText(h.t, code) }), { tone: 'danger' })
}
