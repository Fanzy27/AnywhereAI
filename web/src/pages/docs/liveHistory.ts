/**
 * Document-level Undo/Redo history stack for LiveDoc (DOC-01).
 * Pure module (zero React/DOM dependencies) so cross-block undo/redo is deterministic and unit-testable.
 * Captures up to `MAX_UNDO_STEPS` (50) document snapshots with active block line and caret position,
 * coalescing rapid contiguous typing bursts while preserving distinct steps for block switches,
 * splits, merges, inline formatting, inserts, task toggles, and Find/Replace operations.
 */

export const MAX_UNDO_STEPS = 50
export const COALESCE_WINDOW_MS = 600

export type CaretRange = number | { start: number; end: number }

export interface DocHistorySnapshot {
  body: string
  activeFrom: number | null
  kind?: string
  caret: CaretRange | null
  ts: number
}

export interface DocUndoStack {
  current(): DocHistorySnapshot
  canUndo(): boolean
  canRedo(): boolean
  pastCount(): number
  futureCount(): number
  /** Record a new document body; coalesces rapid single-block typing unless `forceNew` is true. */
  record(
    next: Omit<DocHistorySnapshot, 'ts'> & { ts?: number },
    opts?: { forceNew?: boolean; coalesceKey?: string | null },
  ): void
  /** Update the current snapshot's caret/active metadata without adding a history step. */
  updateCursor(activeFrom: number | null, caret: CaretRange | null, kind?: string): void
  /** Synchronize an external/remote merged body cleanly onto the stack. */
  syncExternal(body: string, activeFrom: number | null, caret: CaretRange | null, ts?: number): void
  undo(): DocHistorySnapshot | null
  redo(): DocHistorySnapshot | null
  reset(body: string, ts?: number): void
}

export function createDocUndoStack(initialBody: string, now: () => number = () => Date.now()): DocUndoStack {
  let cur: DocHistorySnapshot = { body: initialBody, activeFrom: null, caret: null, ts: now() }
  let past: DocHistorySnapshot[] = []
  let future: DocHistorySnapshot[] = []
  let lastCoalesceKey: string | null = null
  let lastRecordTs = 0

  const pushPast = (snap: DocHistorySnapshot) => {
    past.push(snap)
    if (past.length > MAX_UNDO_STEPS) {
      past.splice(0, past.length - MAX_UNDO_STEPS)
    }
  }

  return {
    current: () => cur,
    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    pastCount: () => past.length,
    futureCount: () => future.length,

    record(next, opts = {}) {
      const ts = next.ts ?? now()
      const snap: DocHistorySnapshot = {
        body: next.body,
        activeFrom: next.activeFrom,
        ...(next.kind ? { kind: next.kind } : {}),
        caret: next.caret,
        ts,
      }
      if (snap.body === cur.body) {
        cur = snap
        return
      }
      const key = opts.forceNew ? null : (opts.coalesceKey ?? null)
      const deltaLen = Math.abs(snap.body.length - cur.body.length)
      const canCoalesce = Boolean(
        key !== null
        && key === lastCoalesceKey
        && past.length > 0
        && ts - lastRecordTs >= 0
        && ts - lastRecordTs <= COALESCE_WINDOW_MS
        && deltaLen <= 4,
      )
      if (canCoalesce) {
        cur = snap
        future = []
        lastRecordTs = ts
        return
      }
      pushPast(cur)
      cur = snap
      future = []
      lastCoalesceKey = key
      lastRecordTs = ts
    },

    updateCursor(activeFrom, caret, kind) {
      cur = { ...cur, activeFrom, caret, ...(kind ? { kind } : {}) }
    },

    syncExternal(body, activeFrom, caret, ts = now()) {
      if (body === cur.body) return
      pushPast(cur)
      cur = { body, activeFrom, caret, ts }
      future = []
      lastCoalesceKey = null
      lastRecordTs = ts
    },

    undo() {
      const prev = past.pop()
      if (!prev) return null
      future.push(cur)
      cur = prev
      lastCoalesceKey = null
      return prev
    },

    redo() {
      const next = future.pop()
      if (!next) return null
      pushPast(cur)
      cur = next
      lastCoalesceKey = null
      return next
    },

    reset(body, ts = now()) {
      cur = { body, activeFrom: null, caret: null, ts }
      past = []
      future = []
      lastCoalesceKey = null
      lastRecordTs = 0
    },
  }
}
