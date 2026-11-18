// Starter packs: reset / diff / switch as PURE functions over a plain `{ path: body }` map. No React, no store, node-runnable.
//
//   - The pack data (src/presets/*) is the READ-ONLY source of truth. There is no second copy in the writable document store.
//   - A pack OWNS exactly these paths: `system/home`, the resident guides (AGENTS.md files of the pack), the starter documents,
//     and `system/nav` if the pack sets one. Everything else is the user's and is never read, written or deleted here.
//   - Nothing in this module deletes a document. A reset only (re)writes pack-owned paths that are missing or differ from the pack.
//   - `applyResetPlan` goes through putDocumentBody and returns ONE undo for the whole plan.
// Agent tools pack_list / pack_diff / pack_reset are thin wrappers over packList / diffAgainstPack / resetPlan(+applyResetPlan):
// contract in platform/docs/starter-packs.md. Spec for adding a pack: same file.
import type { DocNode, Lang } from '../data/types'
import { DEFAULT_PACK, PACKS, PACK_IDS, packById, type PackDef, type PackId } from '../presets'
import { GUIDES, GUIDE_PATHS } from '../pages/docs/guides'
import { WORKBENCH_PATH } from './workbenchDoc'

export type { PackDef, PackId } from '../presets'
export { DEFAULT_PACK, PACKS, PACK_IDS, packById } from '../presets'

export const NAV_PATH = 'system/nav'
export type ResetScope = 'home' | 'guides' | 'all-pack-docs'
export const RESET_SCOPES: readonly ResetScope[] = ['home', 'guides', 'all-pack-docs']
export type PackDocKind = 'home' | 'guide' | 'starter' | 'nav'
export type DocStatus = 'same' | 'missing' | 'modified'

export interface PackDoc { path: string; kind: PackDocKind; body: string }
export interface PackDiffEntry { path: string; kind: PackDocKind; status: DocStatus }
export interface PlanWrite { path: string; kind: PackDocKind; body: string; status: 'missing' | 'modified'; added: number; removed: number }
export interface ResetPlan {
  packId: PackId; scope: ResetScope; lang: Lang
  /** what would be written; empty = nothing to do */
  writes: PlanWrite[]
  /** pack-owned paths in scope that already match the pack */
  unchanged: string[]
  /** pack-owned starter documents in scope that the user changed and this plan leaves alone (overwriteStarter=false) */
  keptStarter: string[]
}

export const normalizePackId = (v: unknown): PackId => (typeof v === 'string' && (PACK_IDS as readonly string[]).includes(v) ? (v as PackId) : DEFAULT_PACK)
const norm = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\s+$/, '')
const isGuide = (p: string) => p === 'AGENTS.md' || p.endsWith('/AGENTS.md')

/** Every document the pack owns, in a stable order: home, guides (shared or pack variant), then starter documents. */
export function packDocs(packId: string, lang: Lang): PackDoc[] {
  const pack = packById(packId)
  if (!pack) return []
  const out: PackDoc[] = [{ path: WORKBENCH_PATH, kind: 'home', body: pack.home[lang] }]
  for (const p of Object.values(GUIDE_PATHS)) out.push({ path: p, kind: 'guide', body: pack.guides?.[p]?.[lang] ?? GUIDES[lang][p] })
  for (const [path, body] of Object.entries(pack.docs)) out.push({ path, kind: isGuide(path) ? 'guide' : 'starter', body: body[lang] })
  if (pack.nav) out.push({ path: NAV_PATH, kind: 'nav', body: pack.nav[lang] })
  return out
}

const inScope = (kind: PackDocKind, scope: ResetScope) => scope === 'all-pack-docs' || (scope === 'home' ? kind === 'home' : kind === 'guide')

/** Which pack documents are missing / modified / same in `docs` (the effective bodies, seeds included). User-created documents are not looked at. */
export function diffAgainstPack(packId: string, docs: Readonly<Record<string, string | undefined>>, lang: Lang = 'zh'): PackDiffEntry[] {
  return packDocs(packId, lang).map((d) => {
    const cur = docs[d.path]
    return { path: d.path, kind: d.kind, status: cur === undefined ? 'missing' : norm(cur) === norm(d.body) ? 'same' : 'modified' }
  })
}

/** changed lines as a multiset difference (cheap, order-insensitive; good enough for a preview) */
export function lineDelta(before: string | undefined, after: string): { added: number; removed: number } {
  const count = (s: string) => { const m = new Map<string, number>(); for (const l of norm(s).split('\n')) m.set(l, (m.get(l) ?? 0) + 1); return m }
  const a = count(before ?? ''), b = count(after)
  let added = 0, removed = 0
  for (const [l, n] of b) added += Math.max(0, n - (a.get(l) ?? 0))
  for (const [l, n] of a) removed += Math.max(0, n - (b.get(l) ?? 0))
  return { added, removed }
}

/**
 * The writes that bring `scope` of the pack back. Pure; touches nothing.
 *  - 'home' = `system/home`; 'guides' = every AGENTS.md of the pack; 'all-pack-docs' = home + guides + starter documents (+ nav).
 *  - Missing docs are always restored. Modified home / guides / nav are restored (the caller shows the diff and confirms).
 *  - Modified STARTER documents are only overwritten with `opts.overwriteStarter` (they are where users keep real content).
 *  - Never deletes, never lists a path outside the pack.
 */
export function resetPlan(packId: string, scope: ResetScope, docs: Readonly<Record<string, string | undefined>>, lang: Lang = 'zh', opts: { overwriteStarter?: boolean } = {}): ResetPlan {
  const plan: ResetPlan = { packId: normalizePackId(packId), scope, lang, writes: [], unchanged: [], keptStarter: [] }
  if (!packById(packId)) return { ...plan, packId: packId as PackId }
  const status = new Map(diffAgainstPack(packId, docs, lang).map((e) => [e.path, e.status]))
  for (const d of packDocs(packId, lang)) {
    if (!inScope(d.kind, scope)) continue
    const st = status.get(d.path)!
    if (st === 'same') { plan.unchanged.push(d.path); continue }
    if (st === 'modified' && d.kind === 'starter' && !opts.overwriteStarter) { plan.keptStarter.push(d.path); continue }
    plan.writes.push({ path: d.path, kind: d.kind, body: d.body, status: st, ...lineDelta(docs[d.path], d.body) })
  }
  return plan
}

/** True when the plan would overwrite text the user (or an agent) wrote, so a confirmation with the diff is required. */
export const needsConfirm = (plan: ResetPlan) => plan.writes.some((w) => w.status === 'modified')

/**
 * Apply a plan through `put` (the store's putDocumentBody) as one gesture. Returns ONE undo that restores every touched path
 * to its previous override (`undefined` = no override, i.e. back to the seed or to "does not exist"). `null` when there is nothing to write.
 */
export function applyResetPlan(plan: ResetPlan, overrides: Readonly<Record<string, string | undefined>>, put: (path: string, body: string | undefined) => void): (() => void) | null {
  if (!plan.writes.length) return null
  const before = plan.writes.map((w) => ({ path: w.path, had: overrides[w.path] }))
  for (const w of plan.writes) put(w.path, w.body)
  return () => { for (const b of before) put(b.path, b.had) }
}

/** pack_list */
export function packList(lang: Lang, current?: string) {
  return PACKS.map((p) => ({ id: p.id, name: p.name[lang], description: p.description[lang], persona: p.persona[lang], current: p.id === current, docs: packDocs(p.id, lang).length }))
}

/** Top-level folders a pack adds (for the picker preview). */
export const packFolders = (pack: PackDef): string[] => pack.tree.filter((n) => n.type === 'folder' && !n.path.includes('/')).map((n) => n.path)

/* ---------------------------------------------------------------- tree nodes */

const flat = (nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => [n, ...(n.children ? flat(n.children) : [])])
const ALL_NODES = new Map(PACKS.flatMap((p) => p.tree).map((n) => [n.path, n] as const))

/**
 * The Docs tree needs a node for every written pack document. Given the paths that have a body, insert the missing pack nodes
 * (and their folders) into `docs`. Returns `docs` itself when nothing is missing. Pure; used by the store next to withCalendarNodes.
 */
export function ensurePackNodes(docs: DocNode[], paths: readonly string[], lang: Lang): DocNode[] {
  const written = new Set(paths)
  const have = new Set(flat(docs).map((n) => n.path))
  const want = [...ALL_NODES.values()].filter((n) => n.type !== 'folder' && written.has(n.path) && !have.has(n.path))
  if (!want.length) return docs
  const make = (path: string): DocNode => {
    const n = ALL_NODES.get(path)
    const type = n?.type ?? 'folder'
    return { id: 'd_pk_' + path.replace(/[^\w]+/g, '_'), title: n?.title[lang] ?? path.split('/').pop()!, path, type, zone: n?.zone ?? (type === 'guide' ? 'system' : 'open') }
  }
  let tree = docs
  const insert = (nodes: DocNode[], node: DocNode, parent: string): DocNode[] => {
    if (!parent) return [...nodes, node]
    if (nodes.some((n) => n.path === parent)) return nodes.map((n) => n.path === parent ? { ...n, children: [...(n.children ?? []), node] } : n)
    return nodes.map((n) => n.children && parent.startsWith(n.path + '/') ? { ...n, children: insert(n.children, node, parent) } : n)
  }
  const add = (path: string) => {
    if (flat(tree).some((n) => n.path === path)) return
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    if (parent) add(parent)
    tree = insert(tree, make(path), parent)
  }
  for (const n of want.sort((a, b) => a.path.localeCompare(b.path))) add(n.path)
  return tree
}
