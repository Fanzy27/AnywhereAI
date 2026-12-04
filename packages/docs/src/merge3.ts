// Pure multi-hunk line-level three-way merge for concurrent Markdown document writes.
// Own code (shared across Core MarkdownVault, device sync, and tests; React-free).
// Disjoint hunks and identical convergent edits merge cleanly. When `mergePureInsertions` is enabled,
// concurrent pure insertions at the same line boundary (e.g. two writers appending different todos under
// `## 待办` or log entries under `## 近期日志`) are both preserved in deterministic order instead of
// triggering a false conflict or overwriting one another. Overlapping edits to existing lines always
// return `null` so genuine conflicts are never silently clobbered.

/** One contiguous changed region of `a` → `b`, in `a`'s line coordinates. */
export interface LineHunk {
  start: number
  end: number
  repl: string[]
}

export interface Merge3Options {
  /**
   * When both sides perform pure insertions (`start === end`) at the exact same line boundary,
   * preserve both insertions instead of failing with `null`. Default `false` for strict editor
   * callers; `true` for server/vault concurrent-write merges.
   */
  mergePureInsertions?: boolean
}

const MAX_MYERS_DISTANCE = 2_000
const HEADING_RE = /^#{1,6}\s+\S/

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function startsWithHeading(lines: readonly string[]): boolean {
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    return HEADING_RE.test(trimmed)
  }
  return false
}

/** Combine two pure insertions at the same boundary without duplicating identical lines or pulling section items under a new heading. */
function combinePureInsertions(mine: readonly string[], theirs: readonly string[]): string[] {
  if (sameLines(mine, theirs)) return [...theirs]
  // Keep section-local items (e.g. a newly appended todo line) before a newly introduced section heading.
  const mineIsHeading = startsWithHeading(mine)
  const theirsIsHeading = startsWithHeading(theirs)
  const first = theirsIsHeading && !mineIsHeading ? mine : theirs
  const second = theirsIsHeading && !mineIsHeading ? theirs : mine
  // If one insertion is an exact prefix/suffix containment of the other, avoid duplicating identical non-empty lines.
  if (first.length >= second.length && second.length > 0) {
    let matchesPrefix = true
    for (let i = 0; i < second.length; i++) if (first[i] !== second[i]) { matchesPrefix = false; break }
    if (matchesPrefix) return [...first]
    let matchesSuffix = true
    for (let i = 0; i < second.length; i++) if (first[first.length - second.length + i] !== second[i]) { matchesSuffix = false; break }
    if (matchesSuffix) return [...first]
  }
  if (second.length > first.length && first.length > 0) {
    let matchesPrefix = true
    for (let i = 0; i < first.length; i++) if (second[i] !== first[i]) { matchesPrefix = false; break }
    if (matchesPrefix) return [...second]
    let matchesSuffix = true
    for (let i = 0; i < first.length; i++) if (second[second.length - first.length + i] !== first[i]) { matchesSuffix = false; break }
    if (matchesSuffix) return [...second]
  }
  return [...first, ...second]
}

/** Line-level Myers diff producing disjoint hunks in `a`'s line coordinates. */
export function diffHunks(a: readonly string[], b: readonly string[]): LineHunk[] {
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const A = a.slice(p, a.length - s)
  const B = b.slice(p, b.length - s)
  const N = A.length
  const M = B.length
  if (N === 0 && M === 0) return []
  if (N === 0 || M === 0) return [{ start: p, end: a.length - s, repl: [...B] }]

  const max = N + M
  const maxD = Math.min(max, MAX_MYERS_DISTANCE)
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []
  let found = false
  for (let d = 0; d <= maxD; d++) {
    // Store only the active diagonal window [-d..d] instead of copying the entire 2*maxD+1 buffer each step.
    trace.push(v.slice(maxD - d, maxD + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[k - 1 + maxD]! < v[k + 1 + maxD]!))
        ? v[k + 1 + maxD]!
        : v[k - 1 + maxD]! + 1
      let y = x - k
      while (x < N && y < M && A[x] === B[y]) { x++; y++ }
      v[k + maxD] = x
      if (x >= N && y >= M) { found = true; break }
    }
    if (found) break
  }

  // Fallback for giant full-document rewrites exceeding the edit-distance budget: treat as one coarse hunk.
  if (!found) return [{ start: p, end: a.length - s, repl: [...B] }]

  const matches: [number, number][] = []
  let x = N, y = M
  for (let d = trace.length - 1; d >= 0; d--) {
    if (d === 0) {
      while (x > 0 && y > 0) {
        x--; y--
        matches.push([x, y])
      }
      break
    }
    const vd = trace[d]!
    const k = x - y
    const prevK = (k === -d || (k !== d && vd[k - 1 + d]! < vd[k + 1 + d]!)) ? k + 1 : k - 1
    const prevX = vd[prevK + d]!
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--; y--
      matches.push([x, y])
    }
    x = prevX; y = prevY
  }
  matches.reverse()
  matches.push([N, M])

  const hunks: LineHunk[] = []
  let cx = 0, cy = 0
  for (const [mx, my] of matches) {
    if (cx < mx || cy < my) {
      hunks.push({ start: p + cx, end: p + mx, repl: B.slice(cy, my) })
    }
    cx = mx + 1
    cy = my + 1
  }
  return hunks
}

function splitLogicalLines(s: string): { lines: string[]; trailingNl: boolean } {
  if (s === '') return { lines: [], trailingNl: false }
  const trailingNl = s.endsWith('\n')
  const core = trailingNl ? s.slice(0, -1) : s
  return { lines: core.split('\n'), trailingNl }
}

function joinLogicalLines(lines: readonly string[], trailingNl: boolean): string {
  if (lines.length === 0) return trailingNl ? '\n' : ''
  return lines.join('\n') + (trailingNl ? '\n' : '')
}

/**
 * Multi-hunk line-level three-way merge.
 * Returns the merged document string, or `null` when both sides modified overlapping lines differently.
 */
export function merge3(base: string, mine: string, theirs: string, opts: Merge3Options = {}): string | null {
  if (mine === base) return theirs
  if (theirs === base || theirs === mine) return mine

  const usesCrlf = base.includes('\r\n') || theirs.includes('\r\n')
  const norm = (s: string): string => s.replace(/\r\n/g, '\n')
  const withEol = (s: string): string => (usesCrlf ? s.replace(/\n/g, '\r\n') : s)
  const nBase = norm(base)
  const nMine = norm(mine)
  const nTheirs = norm(theirs)
  if (nMine === nBase) return theirs
  if (nTheirs === nBase) return mine
  if (nTheirs === nMine) return withEol(nMine)

  const bSplit = splitLogicalLines(nBase)
  const mSplit = splitLogicalLines(nMine)
  const tSplit = splitLogicalLines(nTheirs)
  const B = bSplit.lines
  const mHunks = diffHunks(B, mSplit.lines)
  const tHunks = diffHunks(B, tSplit.lines)
  const outTrailingNl = mSplit.trailingNl === bSplit.trailingNl
    ? tSplit.trailingNl
    : tSplit.trailingNl === bSplit.trailingNl
      ? mSplit.trailingNl
      : (mSplit.trailingNl || tSplit.trailingNl)

  const out: string[] = []
  let pos = 0
  let i = 0, j = 0
  while (i < mHunks.length && j < tHunks.length) {
    const m = mHunks[i]!
    const t = tHunks[j]!
    if (m.start === t.start && m.end === t.end && sameLines(m.repl, t.repl)) {
      out.push(...B.slice(pos, m.start), ...m.repl)
      pos = m.end
      i++; j++
    } else if (m.start === m.end && t.start === t.end && m.start === t.start) {
      if (!opts.mergePureInsertions) return null
      out.push(...B.slice(pos, m.start), ...combinePureInsertions(m.repl, t.repl))
      pos = m.end
      i++; j++
    } else if (m.end <= t.start) {
      out.push(...B.slice(pos, m.start), ...m.repl)
      pos = m.end
      i++
    } else if (t.end <= m.start) {
      out.push(...B.slice(pos, t.start), ...t.repl)
      pos = t.end
      j++
    } else {
      // Overlapping hunks: collect the full connected overlap cluster. When every hunk in the cluster
      // is a 1-to-1 same-length line replacement, reconcile line-by-line so adjacent non-conflicting
      // or convergent edits coalesced by Myers diff do not trigger false conflicts.
      let cStart = Math.min(m.start, t.start)
      let cEnd = Math.max(m.end, t.end)
      let i2 = i + 1
      let j2 = j + 1
      let grew = true
      while (grew) {
        grew = false
        while (i2 < mHunks.length && mHunks[i2]!.start < cEnd) {
          cEnd = Math.max(cEnd, mHunks[i2]!.end)
          i2++
          grew = true
        }
        while (j2 < tHunks.length && tHunks[j2]!.start < cEnd) {
          cEnd = Math.max(cEnd, tHunks[j2]!.end)
          j2++
          grew = true
        }
      }
      let allOneToOne = true
      for (let k = i; k < i2; k++) {
        const h = mHunks[k]!
        if (h.end === h.start || h.end - h.start !== h.repl.length) { allOneToOne = false; break }
      }
      if (allOneToOne) {
        for (let k = j; k < j2; k++) {
          const h = tHunks[k]!
          if (h.end === h.start || h.end - h.start !== h.repl.length) { allOneToOne = false; break }
        }
      }
      if (!allOneToOne) return null
      const spanLen = cEnd - cStart
      const mLines = B.slice(cStart, cEnd)
      for (let k = i; k < i2; k++) {
        const h = mHunks[k]!
        for (let u = 0; u < h.repl.length; u++) mLines[h.start - cStart + u] = h.repl[u]!
      }
      const tLines = B.slice(cStart, cEnd)
      for (let k = j; k < j2; k++) {
        const h = tHunks[k]!
        for (let u = 0; u < h.repl.length; u++) tLines[h.start - cStart + u] = h.repl[u]!
      }
      const resolved: string[] = []
      for (let u = 0; u < spanLen; u++) {
        const bv = B[cStart + u]!
        const mv = mLines[u]!
        const tv = tLines[u]!
        if (mv === bv) resolved.push(tv)
        else if (tv === bv || mv === tv) resolved.push(mv)
        else return null
      }
      out.push(...B.slice(pos, cStart), ...resolved)
      pos = cEnd
      i = i2
      j = j2
    }
  }
  while (i < mHunks.length) {
    const m = mHunks[i++]!
    out.push(...B.slice(pos, m.start), ...m.repl)
    pos = m.end
  }
  while (j < tHunks.length) {
    const t = tHunks[j++]!
    out.push(...B.slice(pos, t.start), ...t.repl)
    pos = t.end
  }
  out.push(...B.slice(pos))
  return withEol(joinLogicalLines(out, outTrailingNl))
}
