// Resident guides: `AGENTS.md` files in the document vault. Pure module (no React, no store), node-runnable.
//
// Contract (hub side enforces it; the front end mirrors it so the demo behaves the same):
//   - doc_read(path)  → the result carries the guide chain of that path (attachGuides) and the session records GuideReceipt[]
//   - doc_write(path) → source=agent is rejected with E_GUIDE_UNREAD unless every existing guide of the chain was read in this session
//                       (and is still the same version: a receipt carries the content hash)
// Chain = `AGENTS.md` of every directory from the vault root down to the document's directory, nearest last:
//   requiredGuides('system/home')  → ['AGENTS.md', 'system/AGENTS.md']
//   requiredGuides('calendar/2026-11') → ['AGENTS.md', 'calendar/AGENTS.md']
// Spec: platform/docs/home-workbench.md §Guides.
import { hash36 } from './mdCore.ts'

export const GUIDE_FILE = 'AGENTS.md'

/** Proof that a session read one guide: which file, which version (content hash), when. */
export interface GuideReceipt { path: string; hash: string; at: number }
export interface AttachedGuide { path: string; body: string; hash: string }
export interface GuideBundle { guides: AttachedGuide[]; receipts: GuideReceipt[]; text: string }

export type WriteSource = 'human' | 'agent' | 'sync'
export interface GuideIssue { code: 'E_GUIDE_UNREAD'; line: number; params: { paths: string; doc: string }; expected: string; fix: string }

const norm = (p: string): string => {
  const segs: string[] = []
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') { if (segs.length > 0) segs.pop(); continue }
    segs.push(seg)
  }
  return segs.join('/')
}
export const guideHash = (body: string) => hash36(body)
export const isGuidePath = (p: string) => { const n = norm(p); return n === GUIDE_FILE || n.endsWith('/' + GUIDE_FILE) }

/** AGENTS.md chain from the vault root to the directory of `docPath`, nearest last. `exists` drops guides that are not in the vault. */
export function requiredGuides(docPath: string, exists?: (guidePath: string) => boolean): string[] {
  const parts = norm(docPath).split('/'); parts.pop()                       // directory of the doc
  const chain = [GUIDE_FILE, ...parts.map((_, k) => `${parts.slice(0, k + 1).join('/')}/${GUIDE_FILE}`)]
  return exists ? chain.filter(exists) : chain
}

/** What doc_read attaches next to the document: the chain's text (existing guides only), with receipts to record in the session. */
export function attachGuides(docPath: string, getBody: (path: string) => string | undefined, now = Date.now()): GuideBundle {
  const guides: AttachedGuide[] = []
  for (const path of requiredGuides(docPath)) {
    const body = getBody(path)
    if (body !== undefined) guides.push({ path, body, hash: guideHash(body) })
  }
  return {
    guides,
    receipts: guides.map((g) => ({ path: g.path, hash: g.hash, at: now })),
    text: guides.map((g) => `<!-- guide: ${g.path} -->\n${g.body.trimEnd()}`).join('\n\n'),
  }
}

/** Guides of the chain that this session has not read (missing receipt, or the guide changed since it was read). */
export function unreadGuides(docPath: string, receipts: readonly GuideReceipt[], getBody: (path: string) => string | undefined): string[] {
  return requiredGuides(docPath)
    .filter((p) => getBody(p) !== undefined)
    .filter((p) => !receipts.some((r) => r.path === p && r.hash === guideHash(getBody(p)!)))
}

/** The `E_GUIDE_UNREAD` rule: only writes with source=agent are checked. */
export function guideIssue(docPath: string, source: WriteSource, receipts: readonly GuideReceipt[], getBody: (path: string) => string | undefined): GuideIssue | null {
  if (source !== 'agent') return null
  const missing = unreadGuides(docPath, receipts, getBody)
  if (!missing.length) return null
  const paths = missing.join(', ')
  return {
    code: 'E_GUIDE_UNREAD', line: 1, params: { paths, doc: norm(docPath) },
    expected: `the AGENTS.md chain of "${norm(docPath)}" was read in this session before writing`,
    fix: `read ${paths} first (doc_read on the document attaches them), then retry the write`,
  }
}

export interface DocWriteArgs<I> {
  path: string; body: string; source: WriteSource
  receipts: readonly GuideReceipt[]
  getBody: (path: string) => string | undefined
  /** the document validator (pages/docs/validate.ts `validate`); injected so this module stays free of page code */
  validate?: (body: string) => I[]
  put: (path: string, body: string) => void
}
export type DocWriteResult<I> = { ok: true } | { ok: false; guide: GuideIssue } | { ok: false; issues: I[] }

/** doc_write as the front end can do it: guide check (agents only) → validation → write. Nothing is written on failure. */
export function docWrite<I extends { code: string }>(a: DocWriteArgs<I>): DocWriteResult<I> {
  const g = guideIssue(a.path, a.source, a.receipts, a.getBody)
  if (g) return { ok: false, guide: g }
  const issues = a.validate?.(a.body) ?? []
  if (issues.length && a.source === 'agent') return { ok: false, issues }
  a.put(a.path, a.body)
  return { ok: true }
}
