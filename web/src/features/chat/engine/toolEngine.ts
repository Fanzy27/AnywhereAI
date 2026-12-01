/**
 * O(1) tool pairing, WeakMap-cached edit diff summaries, and turn-level file change rollups.
 * Adapted from Orca's `native-chat-tool-pairs.ts` and `native-chat-edit-cards.ts`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 */
import type { DiffFile, TNode, ToolNode } from '../../../lib/agentEvents.ts'
import { composeFileDiffs, countDiffLines } from '../../../../../packages/protocol/src/tool-semantics.ts'

export { composeFileDiffs, countDiffLines }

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

/** True when a finished tool call ended with an error or non-zero exit code. */
export function isToolCallFailed(n: Pick<ToolNode, 'status' | 'exitCode'>): boolean {
  return n.status !== 'running' && (n.status === 'failed' || (n.exitCode ?? 0) !== 0)
}

export interface WorkRunOutcome {
  toolTotal: number
  failedCount: number
  /** True only when EVERY tool in the work run failed (the run as a whole failed). */
  allFailed: boolean
  /** True when some tools failed while at least one other tool succeeded (recoverable intermediate errors). */
  partialFailed: boolean
}

/** Classify a work-run's tool outcomes so 1 intermediate tool error never flags an otherwise completed run as failed. */
export function summarizeWorkRunOutcome(toolNodes: readonly Pick<ToolNode, 'status' | 'exitCode'>[]): WorkRunOutcome {
  const toolTotal = toolNodes.length
  let failedCount = 0
  for (const n of toolNodes) if (isToolCallFailed(n)) failedCount++
  return {
    toolTotal,
    failedCount,
    allFailed: toolTotal > 0 && failedCount === toolTotal,
    partialFailed: failedCount > 0 && failedCount < toolTotal,
  }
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

/**
 * Aggregate all applied file edits produced across a list of process nodes (including nested subagent groups).
 * Excludes failed/stopped tool calls and composes chained per-file snapshots so repeated whole-file diffs never double-count.
 */
export function buildTurnDiffRollup(
  nodes: readonly TNode[],
  deriveDiffsFn?: (node: ToolNode) => DiffFile[],
): TurnDiffRollup {
  const rawByPath = new Map<string, { diffs: DiffFile[]; edits: number }>()
  const walk = (list: readonly TNode[]): void => {
    for (const n of list) {
      if (n.k === 'agent') { walk(n.nodes); continue }
      if (n.k !== 'tool') continue
      if (n.status === 'failed' || n.status === 'stopped') continue
      const { diffs } = cachedToolDiffStats(n, deriveDiffsFn)
      for (const d of diffs) {
        const p = d.path?.trim()
        if (!p) continue
        const existing = rawByPath.get(p)
        if (existing) {
          existing.diffs.push(d)
          existing.edits += 1
        } else {
          rawByPath.set(p, { diffs: [d], edits: 1 })
        }
      }
    }
  }
  walk(nodes)
  const files: FileDiffSummary[] = []
  let totalAdded = 0
  let totalRemoved = 0
  for (const [path, entry] of rawByPath) {
    const composed = composeFileDiffs(entry.diffs)
    let added = 0
    let removed = 0
    for (const d of composed) {
      const c = countDiffLines(d)
      added += c.added
      removed += c.removed
    }
    const first = composed[0]
    if (added === 0 && removed === 0 && first?.oldText !== null) continue
    const isNew = first !== undefined && (first.oldText === null || (first.oldText === '' && first.newText.length > 0))
    files.push({
      path,
      added,
      removed,
      edits: entry.edits,
      isNew,
    })
    totalAdded += added
    totalRemoved += removed
  }
  return { files, totalAdded, totalRemoved }
}
