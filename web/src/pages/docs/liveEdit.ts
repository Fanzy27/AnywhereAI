// Pure helpers for the live (in-place) document editor (LiveDoc.tsx). No React, no DOM: checked by scripts/live-edit.mjs.
// Own code. Conventions follow packages/docs/src/mdTodos.ts: the trailing `<!-- todo:… -->` / `<!-- event:… -->` comment and the
// agent provenance marker `<!-- agent:name@35m -->` are machine data, so the editor hides them and puts them back on save.

/** Trailing machine comments of one line (todo / event / agent / project-bot marker), with the whitespace before them. */
const HIDDEN_TAIL_RE = /(?:\s*<!--\s*(?:(?:todo|event|agent)\s*:|from\s*:\s*project-bot\s*:)(?:(?!-->)[\s\S])*-->)+\s*$/

export interface Hidden { text: string; tail: string }
/** Split a line into what the person edits and the machine tail. `text + tail === line` always holds. */
export function splitHidden(line: string): Hidden {
  const m = HIDDEN_TAIL_RE.exec(line)
  if (!m || m.index === 0) return { text: line, tail: '' }
  return { text: line.slice(0, m.index), tail: line.slice(m.index) }
}
/** Put a machine tail back on an edited line. An emptied line drops its tail (the item was deleted). */
export function joinHidden(text: string, tail: string): string {
  if (!tail) return text
  if (!text.trim()) return text
  const t = text.replace(/\s+$/, '')
  return /^\s/.test(tail) ? t + tail : t + ' ' + tail
}

/** Carry machine tails across an edit of the visible lines: unchanged lines keep theirs (matched from the top and from the bottom);
 *  changed lines take the old changed lines' tails in order; tails of deleted lines are dropped. */
export function remapTails(prev: string[], tails: string[], next: string[]): string[] {
  let p = 0
  while (p < prev.length && p < next.length && prev[p] === next[p]) p++
  let s = 0
  while (s < prev.length - p && s < next.length - p && prev[prev.length - 1 - s] === next[next.length - 1 - s]) s++
  const out: string[] = new Array(next.length).fill('')
  for (let i = 0; i < p; i++) out[i] = tails[i] ?? ''
  for (let i = 0; i < s; i++) out[next.length - 1 - i] = tails[prev.length - 1 - i] ?? ''
  const oldMid = tails.slice(p, prev.length - s).filter(Boolean)
  for (let k = 0; k < oldMid.length && p + k < next.length - s; k++) out[p + k] = oldMid[k]
  return out
}

/** One contiguous changed region of `a` → `b`, in `a`'s line coordinates. */
interface Hunk { start: number; end: number; repl: string[] }

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** Line-level Myers diff producing disjoint hunks in `a`'s line coordinates. */
export function diffHunks(a: string[], b: string[]): Hunk[] {
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const A = a.slice(p, a.length - s)
  const B = b.slice(p, b.length - s)
  const N = A.length
  const M = B.length
  if (N === 0 && M === 0) return []
  if (N === 0 || M === 0) return [{ start: p, end: a.length - s, repl: B }]

  const max = N + M
  const v = new Int32Array(2 * max + 1)
  const trace: Int32Array[] = []
  let found = false
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[k - 1 + max] < v[k + 1 + max]))
        ? v[k + 1 + max]
        : v[k - 1 + max] + 1
      let y = x - k
      while (x < N && y < M && A[x] === B[y]) { x++; y++ }
      v[k + max] = x
      if (x >= N && y >= M) { found = true; break }
    }
    if (found) break
  }

  // Backtrack to recover matching (x, y) pairs along diagonals
  const matches: [number, number][] = []
  let x = N, y = M
  for (let d = trace.length - 1; d >= 0; d--) {
    const vd = trace[d]
    const k = x - y
    const prevK = (k === -d || (k !== d && vd[k - 1 + max] < vd[k + 1 + max])) ? k + 1 : k - 1
    const prevX = vd[prevK + max]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--; y--
      matches.push([x, y])
    }
    if (d === 0) break
    x = prevX; y = prevY
  }
  matches.reverse()
  matches.push([N, M])

  const hunks: Hunk[] = []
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

/** Line-based multi-hunk three-way merge for "I was typing while another device saved". Disjoint hunks and identical convergent
 *  hunks apply cleanly; overlapping edits or differing insertions at the exact same line return null (conflict prompt). */
export function merge3(base: string, mine: string, theirs: string): string | null {
  if (mine === base) return theirs
  if (theirs === base || theirs === mine) return mine
  const B = base.split('\n')
  const mHunks = diffHunks(B, mine.split('\n'))
  const tHunks = diffHunks(B, theirs.split('\n'))
  if (!mHunks.length) return theirs
  if (!tHunks.length) return mine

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
      return null
    } else if (m.end <= t.start) {
      out.push(...B.slice(pos, m.start), ...m.repl)
      pos = m.end
      i++
    } else if (t.end <= m.start) {
      out.push(...B.slice(pos, t.start), ...t.repl)
      pos = t.end
      j++
    } else {
      return null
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
  return out.join('\n')
}

/** Where `seg` (consecutive lines) sits in `lines`, choosing the match nearest to `near`; -1 when it is gone. */
export function relocate(lines: string[], seg: string[], near: number): number {
  if (!seg.length) return Math.min(near, lines.length)
  let best = -1
  for (let i = 0; i + seg.length <= lines.length; i++) {
    let ok = true
    for (let k = 0; k < seg.length; k++) if (lines[i + k] !== seg[k]) { ok = false; break }
    if (ok && (best < 0 || Math.abs(i - near) < Math.abs(best - near))) best = i
  }
  return best
}

const LIST_PREFIX_RE = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s+)?/
/** Length of the Markdown syntax that starts a line of this block kind (`## `, `- [ ] `, `> `), for caret placement. */
export function syntaxPrefix(line: string): number {
  const h = /^#{1,6}\s+/.exec(line); if (h) return h[0].length
  const l = LIST_PREFIX_RE.exec(line); if (l) return l[0].length
  const q = /^\s*>\s?(\[![a-z]+\]\s*)?/i.exec(line); if (q && q[0].length) return q[0].length
  return 0
}

const INLINE_RE = /(`[^`\n]+`)|(\*\*(?:(?!\*\*).)+\*\*)|(!\[\[[^\]\n]+\]\])|(!\[[^\]\n]*\]\([^)\n]+\))|(\[\[[^\]\n]+\]\])|(\[[^\]\n]+\]\([^)\n]+\))|(@(?:due|prio|project|loc|with|remind)\([^)\n]*\))|(\*[^*\s][^*\n]*\*)/g
/** The text the renderer shows for a block's source (syntax removed, lines joined as by <br>), with the source offset of each character. */
export function plainMap(source: string): { plain: string; at: number[] } {
  let plain = ''
  const at: number[] = []
  const keep = (from: number, to: number) => { for (let k = from; k < to; k++) { plain += source[k]; at.push(k) } }
  let lineStart = 0
  for (const line of source.split('\n')) {
    const pre = syntaxPrefix(line)
    let last = pre
    for (const m of line.slice(pre).matchAll(INLINE_RE)) {
      const idx = pre + (m.index ?? 0), tok = m[0]
      keep(lineStart + last, lineStart + idx)
      let a = 0, b = tok.length
      if (m[1]) { a = 1; b = tok.length - 1 }
      else if (m[2]) { a = 2; b = tok.length - 2 }
      else if (m[3]) { const bar = tok.indexOf('|'); a = bar >= 0 ? bar + 1 : 3; b = tok.length - 2 }
      else if (m[4]) { a = 2; b = tok.indexOf('](') }
      else if (m[5]) { const bar = tok.indexOf('|'); a = bar >= 0 ? bar + 1 : 2; b = tok.length - 2 }
      else if (m[6]) { a = 1; b = tok.indexOf('](') }
      else if (m[7]) { a = tok.indexOf('(') + 1; b = tok.length - 1 }
      else { a = 1; b = tok.length - 1 }
      keep(lineStart + idx + a, lineStart + idx + b)
      last = idx + tok.length
    }
    keep(lineStart + last, lineStart + line.length)
    lineStart += line.length + 1
  }
  return { plain, at }
}

/** Map a click in the rendered block to a caret offset in the source. `rendered` is the block's visible text before the click point. */
export function caretFromRendered(source: string, rendered: string): number {
  const { plain, at } = plainMap(source)
  // just after the character before the caret: a click at the end of **bold** stays inside the bold
  const toSource = (i: number) => (!at.length ? syntaxPrefix(source) : i <= 0 ? at[0] : at[Math.min(i, at.length) - 1] + 1)
  if (!rendered) return toSource(0)
  if (plain.startsWith(rendered)) return toSource(rendered.length)
  // rendered text differs (a wikilink shown by its title, a callout title): match its last characters instead
  for (const n of [10, 6, 3, 1]) {
    const tail = rendered.slice(-n)
    if (tail.length < Math.min(n, rendered.length)) continue
    let idx = plain.indexOf(tail, Math.max(0, rendered.length - tail.length - 8))
    if (idx < 0) idx = plain.lastIndexOf(tail)
    if (idx >= 0) return toSource(idx + tail.length)
  }
  return toSource(Math.min(plain.length, rendered.length))
}

/** Enter inside a list item: the text after the caret moves to a new sibling item with the same marker (an open checkbox for tasks,
 *  the next number for ordered lists). Enter on an empty item removes its marker instead (ends the list). */
export function splitListItem(line: string, caret: number): { current: string; next: string; nextCaret: number } | { end: string } | { above: string } {
  const m = LIST_PREFIX_RE.exec(line)
  if (!m) return { current: line.slice(0, caret), next: line.slice(caret), nextCaret: 0 }
  const prefixLen = m[0].length
  if (!line.slice(prefixLen).trim()) return { end: m[1] }
  const [, indent, marker, gap, task] = m
  // Enter before the item's text: a new empty item goes above, the item itself (and its machine comment) stays whole
  if (caret <= prefixLen) return { above: indent + marker + gap + (task ? '[ ] ' : '') }
  const num = /^(\d+)([.)])$/.exec(marker)
  const nextMarker = num ? `${+num[1] + 1}${num[2]}` : marker
  const nextPrefix = indent + nextMarker + gap + (task ? '[ ] ' : '')
  const at = Math.max(caret, prefixLen)
  return { current: line.slice(0, at).replace(/\s+$/, ''), next: nextPrefix + line.slice(at).replace(/^\s+/, ''), nextCaret: nextPrefix.length }
}

/** Flip the checkbox of a task line, leaving everything else (tags, machine comment) byte-for-byte unchanged. */
export function toggleTaskLine(line: string): string {
  return line.replace(/^(\s*[-*+]\s+)\[( |x|X)\]/, (_, pre: string, c: string) => `${pre}[${c === ' ' ? 'x' : ' '}]`)
}

/** Issues that the edit introduced: an existing document with problems must not lock the person out of saving other fixes. */
export function newIssues<T extends { code: string; params: Record<string, string | number> }>(draft: T[], base: T[]): T[] {
  const key = (i: T) => i.code + '|' + JSON.stringify(i.params)
  const left = new Map<string, number>()
  for (const i of base) left.set(key(i), (left.get(key(i)) ?? 0) + 1)
  return draft.filter((i) => { const k = key(i); const n = left.get(k) ?? 0; if (n > 0) { left.set(k, n - 1); return false } return true })
}
