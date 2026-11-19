/**
 * Live-mode document sync: write-through from the store's `putDocumentBody` to the hub, plus the read-side hydrate.
 * Own work. The store stays the optimistic, local source for the UI (todos/events are derived from the Markdown it holds); this module
 * keeps the hub in step and surfaces what the hub says back:
 *   - structured validation issues ({code,line,expected,fix}) -> a dialog using the existing `docs.err.<code>.*` i18n keys
 *   - E_CONFLICT with an E_STALE_BASE issue -> "reload" prompt (our base_revision is behind)
 *   - E_APPROVAL_REQUIRED (system/home, system/nav, …) -> confirm dialog -> POST /docs/approvals -> recommit with the token
 *   - success with a changeset id -> revert via POST /docs/revert/:id (used by the approval toast's Undo)
 * Writes are serialised per path. In demo mode (`localBackend`) `push` does nothing, so default behaviour is unchanged.
 */
import { docBackend } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { errText } from './errors'
import type { CommitOutcome, DocBackend, DocIssue } from '../../lib/api/docBackend'

type Lang = 'zh' | 'en'
export interface DocSyncState {
  hydrated: boolean
  /** paths whose last write did not reach the hub */
  unsynced: string[]
  stale: { path: string } | null
  issues: { path: string; list: DocIssue[]; code: string } | null
  approval: { path: string; body: string | null } | null
}
export interface DocSyncHost {
  putLocal: (path: string, body: string | undefined) => void
  bodyOf: (path: string) => string | undefined
  lang: () => Lang
  toast: (text: string, o?: { undo?: () => void; tone?: 'default' | 'ok' | 'danger' }) => void
  t: (key: string, p?: Record<string, string | number>) => string
}

const empty = (): DocSyncState => ({ hydrated: false, unsynced: [], stale: null, issues: null, approval: null })
let state = empty()
const subs = new Set<() => void>()
const set = (p: Partial<DocSyncState>): void => { state = { ...state, ...p }; for (const s of subs) s() }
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

  /** Pull every hub document into the local store (hub wins for paths it has; local-only paths are kept and not uploaded). */
  async hydrate(): Promise<number> {
    const b = docBackend(); const h = host
    if (b.kind !== 'http' || !h) return 0
    const list = await b.list()
    let n = 0
    const queue = [...list]
    const worker = async (): Promise<void> => {
      for (let it = queue.shift(); it; it = queue.shift()) {
        if (state.unsynced.includes(it.path)) continue            // do not clobber a local edit that has not reached the hub
        const d = await b.get(it.path)
        if (!d) continue
        revisions.set(d.path, d.revision)
        if (h.bodyOf(d.path) !== d.body) { h.putLocal(d.path, d.body); n++ }
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    set({ hydrated: true })
    return n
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
    set({ stale: null, issues: null, unsynced: state.unsynced.filter((x) => x !== path) })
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

function markUnsynced(path: string): void { if (!state.unsynced.includes(path)) set({ unsynced: [...state.unsynced, path] }) }
function fail(path: string, e: unknown): void {
  markUnsynced(path)
  const h = host
  if (!h) return
  const code = isApiError(e) ? e.code : 'E_INTERNAL'
  h.toast(h.t('live.doc.syncFail', { path, error: errText(h.t, code) }), { tone: 'danger' })
}
