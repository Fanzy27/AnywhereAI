/**
 * Pure safety-gating, selection, and reverse-undo helpers for Inbox Batch Triage.
 * Zero React/DOM dependencies so unit tests and `scripts/live-api.mjs` verify every invariant directly.
 */
import type { InboxItem } from '../../data/types'
import {
  docPatchPayloadOf,
  todoPayloadOf,
  type Candidate,
  type CandidateBatchItemResult,
} from '../../lib/api/extraction'

export function isForbiddenBatchTarget(path: string): boolean {
  const p = path.trim().replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '').toLowerCase()
  if (!p || p.includes('..') || p.includes('\\')) return true
  if (p === 'agents.md' || p.endsWith('/agents.md') || p === 'agents' || p.endsWith('/agents')) return true
  if (p === '_module.md' || p.endsWith('/_module.md') || p === '_module' || p.endsWith('/_module')) return true
  if (p === 'system' || p.startsWith('system/')) return true
  if (p === 'sealed' || p.startsWith('sealed/')) return true
  return false
}

/**
 * Strict low-risk safety predicate for Live extraction candidates:
 * ONLY `status === 'pending'` and either:
 *  - `kind === 'todo'` with valid payload and non-forbidden target, or
 *  - `kind === 'doc_patch'` with `patch.op === 'append'`, `!target.create`, and non-forbidden target.
 * Rejects `task`, `needs_review`, `replace_text`, `set_field`, `create: true`, and system/sealed/guide targets.
 */
export function isBatchEligibleCandidate(c: Candidate): boolean {
  if (c.status !== 'pending') return false
  if (c.kind === 'todo') {
    const p = todoPayloadOf(c.payload)
    return p !== undefined && !isForbiddenBatchTarget(p.target.path)
  }
  if (c.kind === 'doc_patch') {
    const p = docPatchPayloadOf(c.payload)
    return p !== undefined && p.patch.op === 'append' && !p.target.create && !isForbiddenBatchTarget(p.target.path)
  }
  return false
}

/**
 * Strict safety predicate for Live Inbox entries (`LiveEntry` union).
 * Returns `true` ONLY for low-risk `cand:*` entries; NEVER for `dec:*`, `conf:*`, `calsync:*`, `prop:*`, `acc:*`, `rev:*`, or `dn:*`.
 */
export function isBatchEligibleLive(entry: { key: string; candidate?: Candidate } | null | undefined): boolean {
  if (!entry || !entry.key.startsWith('cand:') || !entry.candidate) return false
  return isBatchEligibleCandidate(entry.candidate)
}

/** Strict low-risk predicate for Demo Inbox items: never auto-select external, irreversible, questions, or conflicts. */
export function isBatchEligibleDemo(item: InboxItem | null | undefined): boolean {
  if (!item) return false
  return !item.external && item.reversible && item.kind !== 'question' && item.kind !== 'conflict'
}

export function isSafeKeyboardApproveLive(entry: { key: string; candidate?: Candidate } | null | undefined): boolean {
  return isBatchEligibleLive(entry)
}

export function isSafeKeyboardApproveDemo(item: InboxItem | null | undefined): boolean {
  return isBatchEligibleDemo(item)
}

export function toggleBatchKey(selected: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(selected)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

export function pruneBatchKeys(selected: ReadonlySet<string>, validKeys: Iterable<string>): Set<string> {
  const valid = new Set(validKeys)
  const next = new Set<string>()
  for (const k of selected) {
    if (valid.has(k)) next.add(k)
  }
  return next
}

export function collectBatchChangesets(results: readonly CandidateBatchItemResult[]): string[] {
  const out: string[] = []
  for (const r of results) {
    if (r.ok && r.changesetId) out.push(r.changesetId)
  }
  return out
}

export async function revertChangesetsReverse(
  changesetIds: readonly string[],
  revertFn: (changesetId: string) => Promise<{ ok: boolean; code?: string }>,
): Promise<{ reverted: number; failed: string[] }> {
  let reverted = 0
  const failed: string[] = []
  for (let i = changesetIds.length - 1; i >= 0; i--) {
    const id = changesetIds[i]
    try {
      const res = await revertFn(id)
      if (res.ok) reverted++
      else failed.push(id)
    } catch {
      failed.push(id)
    }
  }
  return { reverted, failed }
}

/** True while a CJK/dead-key IME composition session is active (handles WebKit `keyCode === 229`). */
export function isImeComposingEvent(e: {
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
}): boolean {
  return Boolean(
    e.isComposing
    || e.nativeEvent?.isComposing
    || e.keyCode === 229
    || e.nativeEvent?.keyCode === 229,
  )
}

interface EditableTargetLike {
  isContentEditable?: boolean
  closest?: (selector: string) => unknown
}

export interface InboxKeyEventLike {
  defaultPrevented?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
  target?: unknown
}

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

/**
 * Unified keyboard safety gate for Inbox triage (`j`/`k`/`x`/`a`/`Enter`/`Backspace`/`Escape`):
 * blocks events during CJK IME composition, inside any editable element (including bare
 * `contenteditable` / `plaintext-only`), when modifiers are held, or when a modal dialog is open.
 */
export function shouldIgnoreInboxKeyEvent(
  e: InboxKeyEventLike,
  opts?: { hasOpenDialog?: boolean },
): boolean {
  if (e.defaultPrevented) return true
  if (isImeComposingEvent(e)) return true
  if (e.metaKey || e.ctrlKey || e.altKey) return true
  const el = e.target as EditableTargetLike | null | undefined
  if (el?.isContentEditable) return true
  if (typeof el?.closest === 'function' && el.closest(EDITABLE_SELECTOR)) return true
  const dialogOpen = opts?.hasOpenDialog ?? (typeof document !== 'undefined' && Boolean(document.querySelector('[role="dialog"]')))
  if (dialogOpen) return true
  return false
}

export interface DeepLinkActiveEntry {
  key: string
  group: string
  /** Primary identifiers (exact composite keys like `ses_1:req_1`, entity IDs). */
  ids: readonly string[]
  /** Secondary fallback identifiers (e.g. bare `requestId`), only checked if no primary ID matches. */
  fallbackIds?: readonly string[]
}

export interface DeepLinkCompletedEntry {
  key: string
  ids: readonly string[]
}

/**
 * Resolve `#/inbox/<param>` across active entries and completed history:
 *  - `param === 'completed'` switches to the completed archive tab even when the active queue is empty.
 *  - Exact key / primary ID matches always beat secondary fallback IDs (preventing cross-session `requestId` collisions).
 *  - Falls back to completed entries when the item has already been decided.
 */
export function resolveInboxDeepLink(
  param: string,
  active: readonly DeepLinkActiveEntry[],
  completed: readonly DeepLinkCompletedEntry[],
): { filter: string; key: string | null } | null {
  const clean = param.trim()
  if (!clean) return null
  if (clean === 'completed') {
    return { filter: 'completed', key: completed[0]?.key ?? null }
  }
  const exactActive = active.find((e) => e.key === clean || e.ids.includes(clean))
  if (exactActive) return { filter: exactActive.group, key: exactActive.key }

  const fallbackActive = active.find((e) => e.fallbackIds?.includes(clean))
  if (fallbackActive) return { filter: fallbackActive.group, key: fallbackActive.key }

  const doneMatch = completed.find((e) => e.key === clean || e.ids.includes(clean))
  if (doneMatch) return { filter: 'completed', key: doneMatch.key }

  return null
}

/**
 * Execute chunked batch decisions (<= 25 per hub request) so a mid-batch transport failure in
 * chunk 2+ NEVER discards earlier committed chunks, their changesets, or reverse-order Undo.
 */
export async function executeChunkedBatchDecide(
  ids: readonly string[],
  runChunk: (chunk: string[]) => Promise<CandidateBatchItemResult[]>,
  chunkSize = 25,
): Promise<{ results: CandidateBatchItemResult[]; chunkErrorCode?: string }> {
  const size = Math.max(1, chunkSize)
  const results: CandidateBatchItemResult[] = []
  for (let i = 0; i < ids.length; i += size) {
    const chunk = ids.slice(i, i + size)
    try {
      const chunkResults = await runChunk(chunk)
      results.push(...chunkResults)
    } catch (e) {
      const rawCode = typeof e === 'object' && e !== null && 'code' in e && typeof (e as { code?: unknown }).code === 'string'
        ? (e as { code: string }).code
        : 'E_NETWORK'
      const rawMessage = e instanceof Error && e.message ? e.message : rawCode
      for (let j = i; j < ids.length; j++) {
        results.push({ id: ids[j]!, ok: false, status: 'failed', error: { code: rawCode, message: rawMessage } })
      }
      return { results, chunkErrorCode: rawCode }
    }
  }
  return { results }
}

/** Prune optimistically-hidden `(sessionId:requestId)` keys once the hub no longer reports them pending. */
export function pruneOptimisticDoneKeys(
  done: ReadonlySet<string>,
  activeHubKeys: Iterable<string>,
): Set<string> {
  if (done.size === 0) return new Set()
  const present = new Set(activeHubKeys)
  const next = new Set<string>()
  for (const k of done) {
    if (present.has(k)) next.add(k)
  }
  return next
}
