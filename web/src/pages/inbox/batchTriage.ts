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
