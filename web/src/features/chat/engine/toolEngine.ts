/**
 * O(1) tool pairing, WeakMap-cached edit diff summaries, and turn-level file change rollups.
 * Adapted from Orca's `native-chat-tool-pairs.ts` and `native-chat-edit-cards.ts`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 */
import type { DiffFile, TNode, ToolNode } from '../../../lib/agentEvents.ts'

export interface GenericToolCallLike {
  readonly kind: 'call'
  readonly callId?: string
}

export interface GenericToolResultLike {
  readonly kind: 'result'
  readonly callId?: string
}

export type GenericToolPair<C, R> = { call?: C; result?: R }

interface PendingNode {
  slot: number
  callId: string | undefined
  previous?: PendingNode
  next?: PendingNode
  nextWithId?: PendingNode
}

interface IdQueue {
  first: PendingNode
  last: PendingNode
}

class PendingCallQueue {
  private first: PendingNode | undefined
  private last: PendingNode | undefined
  private byId: Map<string, IdQueue> | undefined

  add(slot: number, callId: string | undefined): void {
    const node: PendingNode = { slot, callId, previous: this.last }
    if (this.last) this.last.next = node
    else this.first = node
    this.last = node
    if (this.byId) this.indexNode(node, this.byId)
  }

  private indexNode(node: PendingNode, byId: Map<string, IdQueue>): void {
    if (node.callId === undefined) return
    const q = byId.get(node.callId)
    if (q) { q.last.nextWithId = node; q.last = node }
    else byId.set(node.callId, { first: node, last: node })
  }

  take(callId: string | undefined): number | undefined {
    let node = this.first
    if (node && callId !== undefined && node.callId !== callId) {
      if (!this.byId) {
        const byId = new Map<string, IdQueue>()
        for (let cur: PendingNode | undefined = node; cur; cur = cur.next) this.indexNode(cur, byId)
        this.byId = byId
      }
      node = this.byId.get(callId)?.first
    }
    if (!node) return undefined
    if (node.previous) node.previous.next = node.next
    else this.first = node.next
    if (node.next) node.next.previous = node.previous
    else this.last = node.previous
    if (this.byId && node.callId !== undefined) {
      const q = this.byId.get(node.callId)
      if (q && node.nextWithId) q.first = node.nextWithId
      else this.byId.delete(node.callId)
    }
    if (!this.first) this.byId = undefined
    return node.slot
  }
}

/** O(N) amortized O(1)-per-item pairing: named results match oldest call of same id; unnamed match oldest call. */
export function pairToolEvents<C extends GenericToolCallLike, R extends GenericToolResultLike>(
  items: readonly (C | R)[],
): GenericToolPair<C, R>[] {
  const pairs: GenericToolPair<C, R>[] = []
  const pending = new PendingCallQueue()
  for (const item of items) {
    if (item.kind === 'call') {
      pending.add(pairs.length, item.callId)
      pairs.push({ call: item })
    } else {
      const slot = pending.take(item.callId)
      if (slot === undefined) pairs.push({ result: item })
      else pairs[slot]!.result = item
    }
  }
  return pairs
}

export interface FileDiffSummary {
  path: string
  added: number
  removed: number
  edits: number
  isNew: boolean
}

export interface TurnDiffRollup {
  files: FileDiffSummary[]
  totalAdded: number
  totalRemoved: number
}

const toolDiffCache = new WeakMap<ToolNode, { sig: string; diffs: DiffFile[]; added: number; removed: number }>()

function countDiffLines(d: DiffFile): { added: number; removed: number } {
  const oldLines = d.oldText ? d.oldText.split('\n') : []
  const newLines = d.newText ? d.newText.split('\n') : []
  if (!d.oldText) return { added: newLines.length, removed: 0 }
  // Fast line-bag approximation for large files, exact LCS for normal edits
  if (oldLines.length * newLines.length > 160_000) {
    return { added: Math.max(0, newLines.length - oldLines.length) || newLines.length, removed: Math.max(0, oldLines.length - newLines.length) }
  }
  const prev = new Uint32Array(newLines.length + 1)
  const curr = new Uint32Array(newLines.length + 1)
  for (let i = oldLines.length - 1; i >= 0; i--) {
    for (let j = newLines.length - 1; j >= 0; j--) {
      curr[j] = oldLines[i] === newLines[j] ? prev[j + 1]! + 1 : Math.max(prev[j]!, curr[j + 1]!)
    }
    prev.set(curr)
  }
  const lcs = prev[0]!
  return { added: newLines.length - lcs, removed: oldLines.length - lcs }
}

/** WeakMap-cached diff derivation & line stats for a single ToolNode. */
export function cachedToolDiffStats(
  n: ToolNode,
  deriveDiffsFn?: (node: ToolNode) => DiffFile[],
): { diffs: DiffFile[]; added: number; removed: number } {
  const sig = `${n.status}:${n.diff?.length ?? 0}:${n.inputPartial ? 'p' : 'f'}`
  const hit = toolDiffCache.get(n)
  if (hit && hit.sig === sig) return hit
  const diffs = n.diff?.length ? n.diff : (deriveDiffsFn ? deriveDiffsFn(n) : [])
  let added = 0
  let removed = 0
  for (const d of diffs) {
    const c = countDiffLines(d)
    added += c.added
    removed += c.removed
  }
  const val = { sig, diffs, added, removed }
  toolDiffCache.set(n, val)
  return val
}

/** Aggregate all file edits produced across a list of process nodes (including nested subagent groups). */
export function buildTurnDiffRollup(
  nodes: readonly TNode[],
  deriveDiffsFn?: (node: ToolNode) => DiffFile[],
): TurnDiffRollup {
  const byPath = new Map<string, FileDiffSummary>()
  const walk = (list: readonly TNode[]): void => {
    for (const n of list) {
      if (n.k === 'agent') { walk(n.nodes); continue }
      if (n.k !== 'tool') continue
      const { diffs } = cachedToolDiffStats(n, deriveDiffsFn)
      for (const d of diffs) {
        const c = countDiffLines(d)
        const existing = byPath.get(d.path)
        if (existing) {
          existing.added += c.added
          existing.removed += c.removed
          existing.edits += 1
        } else {
          byPath.set(d.path, {
            path: d.path,
            added: c.added,
            removed: c.removed,
            edits: 1,
            isNew: d.oldText === null || d.oldText === '',
          })
        }
      }
    }
  }
  walk(nodes)
  const files = [...byPath.values()]
  let totalAdded = 0
  let totalRemoved = 0
  for (const f of files) {
    totalAdded += f.added
    totalRemoved += f.removed
  }
  return { files, totalAdded, totalRemoved }
}
