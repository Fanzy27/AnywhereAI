/**
 * Pure line-level unified diff builder shared by ConflictDialog (DOC-02) and Document History Diff (DOC-01).
 * Zero React/DOM dependencies so unit tests can assert line stats, collapsing, and edge cases directly.
 */
import { diffLines } from 'diff'

export type DiffRowKind = 'ctx' | 'del' | 'add' | 'gap'

export interface DiffRow {
  kind: DiffRowKind
  text: string
  leftLine?: number
  rightLine?: number
  omitted?: number
}

export interface UnifiedDiffResult {
  /** Compact diff rows with `contextLines` around each change hunk and `gap` dividers for omitted unchanged stretches. */
  rows: DiffRow[]
  /** Uncollapsed full diff rows. */
  allRows: DiffRow[]
  added: number
  removed: number
  hasDiff: boolean
  totalLines: number
  hasCollapsed: boolean
}

function splitLinesPreserve(text: string): string[] {
  if (!text) return []
  const norm = text.replace(/\r\n?/g, '\n')
  const parts = norm.split('\n')
  // Drop trailing empty element caused by final newline so line counts match editors accurately.
  if (parts.length > 0 && parts[parts.length - 1] === '' && norm.endsWith('\n')) {
    parts.pop()
  }
  return parts
}

export function computeUnifiedDiff(leftText: string, rightText: string, contextLines = 3): UnifiedDiffResult {
  const normLeft = leftText.replace(/\r\n?/g, '\n')
  const normRight = rightText.replace(/\r\n?/g, '\n')
  if (normLeft === normRight) {
    const lines = splitLinesPreserve(normLeft)
    return {
      rows: [],
      allRows: lines.map((text, idx) => ({ kind: 'ctx', text, leftLine: idx + 1, rightLine: idx + 1 })),
      added: 0,
      removed: 0,
      hasDiff: false,
      totalLines: lines.length,
      hasCollapsed: false,
    }
  }

  const changes = diffLines(normLeft, normRight)
  const allRows: DiffRow[] = []
  let leftLine = 1
  let rightLine = 1
  let added = 0
  let removed = 0

  for (const part of changes) {
    const lines = splitLinesPreserve(part.value)
    if (part.added) {
      for (const line of lines) {
        allRows.push({ kind: 'add', text: line, rightLine: rightLine++ })
        added += 1
      }
    } else if (part.removed) {
      for (const line of lines) {
        allRows.push({ kind: 'del', text: line, leftLine: leftLine++ })
        removed += 1
      }
    } else {
      for (const line of lines) {
        allRows.push({ kind: 'ctx', text: line, leftLine: leftLine++, rightLine: rightLine++ })
      }
    }
  }

  // Mark which rows are within `contextLines` of any add/del row.
  const keep = new Uint8Array(allRows.length)
  for (let i = 0; i < allRows.length; i++) {
    if (allRows[i]!.kind !== 'ctx') {
      const lo = Math.max(0, i - contextLines)
      const hi = Math.min(allRows.length - 1, i + contextLines)
      for (let k = lo; k <= hi; k++) keep[k] = 1
    }
  }

  const rows: DiffRow[] = []
  let hasCollapsed = false
  let i = 0
  while (i < allRows.length) {
    if (keep[i]) {
      rows.push(allRows[i]!)
      i++
      continue
    }
    let j = i
    while (j < allRows.length && !keep[j]) j++
    const count = j - i
    if (count <= 2) {
      for (let k = i; k < j; k++) rows.push(allRows[k]!)
    } else {
      hasCollapsed = true
      rows.push({ kind: 'gap', text: '', omitted: count })
    }
    i = j
  }

  return {
    rows,
    allRows,
    added,
    removed,
    hasDiff: added > 0 || removed > 0,
    totalLines: allRows.length,
    hasCollapsed,
  }
}
