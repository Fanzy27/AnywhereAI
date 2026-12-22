/**
 * Pure unified-diff parser, cross-worktree file overlap detector, and structured
 * review-annotation formatter for the `Git & Worktree` workflow.
 *
 * Strictly pure text output (zero HTML construction) to maintain XSS immunity.
 */

export type DiffLineKind = 'add' | 'del' | 'ctx' | 'hunk'

export interface ParsedDiffLine {
  id: string
  kind: DiffLineKind
  oldLine: number | null
  newLine: number | null
  text: string
}

export interface ParsedDiffFile {
  path: string
  oldPath?: string
  status: 'A' | 'M' | 'D' | 'R'
  added: number
  removed: number
  lines: ParsedDiffLine[]
}

export interface StatusFileEntry {
  path: string
  indexStatus: string
  worktreeStatus: string
  origPath?: string
}

export interface DiffReviewAnnotation {
  id: string
  filePath: string
  lineNo: number | null
  lineKind: DiffLineKind
  codeLine: string
  comment: string
  createdAt: number
}

export interface CrossWorktreeConflict {
  file: string
  worktreeIds: string[]
  branches: string[]
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/
const DIFF_GIT_UNQUOTED_RE = /^diff --git a\/(.+?) b\/(.+)$/

function unescapeGitQuotedPath(raw: string): string {
  const s = raw.trim()
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s
  const inner = s.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!
      if (next >= '0' && next <= '7') {
        const oct = inner.slice(i + 1, i + 4)
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(Number.parseInt(oct, 8))
          i += 3
          continue
        }
      }
      const escMap: Record<string, number> = {
        '"': 0x22,
        '\\': 0x5c,
        n: 0x0a,
        r: 0x0d,
        t: 0x09,
        b: 0x08,
        f: 0x0c,
      }
      if (escMap[next] !== undefined) {
        bytes.push(escMap[next]!)
        i += 1
        continue
      }
    }
    const encoded = new TextEncoder().encode(ch)
    for (const b of encoded) bytes.push(b)
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes))
}

function stripPrefixPath(raw: string): string {
  const unquoted = unescapeGitQuotedPath(raw)
  if (unquoted === '/dev/null') return ''
  if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) return unquoted.slice(2)
  return unquoted
}

/** Parse both unquoted (`diff --git a/x b/y`) and C-quoted (`diff --git "a/my file" "b/my file"`) headers. */
function parseDiffGitHeader(line: string): { aPath: string; bPath: string } | null {
  if (!line.startsWith('diff --git ')) return null
  const rest = line.slice('diff --git '.length)
  if (rest.startsWith('"')) {
    const readToken = (start: number): { token: string; next: number } | null => {
      if (start >= rest.length) return null
      if (rest[start] === '"') {
        let i = start + 1
        while (i < rest.length) {
          if (rest[i] === '\\') { i += 2; continue }
          if (rest[i] === '"') return { token: rest.slice(start, i + 1), next: i + 1 }
          i += 1
        }
        return null
      }
      const sp = rest.indexOf(' ', start)
      return sp < 0
        ? { token: rest.slice(start), next: rest.length }
        : { token: rest.slice(start, sp), next: sp }
    }
    const first = readToken(0)
    if (!first) return null
    let pos = first.next
    while (pos < rest.length && rest[pos] === ' ') pos += 1
    const second = readToken(pos)
    if (!second) return null
    return { aPath: stripPrefixPath(first.token), bPath: stripPrefixPath(second.token) }
  }
  const m = DIFF_GIT_UNQUOTED_RE.exec(line)
  if (!m) return null
  return { aPath: stripPrefixPath(m[1] ?? ''), bPath: stripPrefixPath(m[2] ?? '') }
}

/**
 * Parse standard `git diff --no-color` unified diff text into structured per-file hunks & line numbers.
 * Optionally merges untracked/dirty files from `git.status` that do not appear in tracked `git diff`.
 */
export function parseUnifiedDiff(
  rawDiff: string,
  statusFiles?: readonly StatusFileEntry[],
): ParsedDiffFile[] {
  const files: ParsedDiffFile[] = []
  const byPath = new Map<string, ParsedDiffFile>()

  let cur: ParsedDiffFile | null = null
  let inHunk = false
  let oldNo = 0
  let newNo = 0
  let lineIdx = 0

  const flushCur = () => {
    if (!cur) return
    if (!byPath.has(cur.path)) {
      byPath.set(cur.path, cur)
      files.push(cur)
    }
    cur = null
    inHunk = false
  }

  const rawLines = rawDiff ? rawDiff.split(/\r?\n/) : []
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!
    const dg = parseDiffGitHeader(line)
    if (dg) {
      flushCur()
      const { aPath, bPath } = dg
      cur = {
        path: bPath || aPath || 'unknown',
        ...(aPath && bPath && aPath !== bPath ? { oldPath: aPath } : {}),
        status: 'M',
        added: 0,
        removed: 0,
        lines: [],
      }
      inHunk = false
      oldNo = 0
      newNo = 0
      lineIdx = 0
      continue
    }
    if (!cur) continue

    const hm = HUNK_HEADER_RE.exec(line)
    if (hm) {
      inHunk = true
      oldNo = Number.parseInt(hm[1] ?? '0', 10) || 1
      newNo = Number.parseInt(hm[2] ?? '0', 10) || 1
      cur.lines.push({
        id: `${cur.path}:h:${lineIdx++}`,
        kind: 'hunk',
        oldLine: null,
        newLine: null,
        text: line,
      })
      continue
    }

    // Metadata headers appear strictly before the first hunk of each file.
    // Once `inHunk` is true, lines like `---` (YAML frontmatter) or `+++` MUST parse as diff code lines!
    if (!inHunk) {
      if (line.startsWith('new file mode ')) {
        cur.status = 'A'
        continue
      }
      if (line.startsWith('deleted file mode ')) {
        cur.status = 'D'
        continue
      }
      if (line.startsWith('rename from ')) {
        cur.status = 'R'
        cur.oldPath = stripPrefixPath(line.slice('rename from '.length))
        continue
      }
      if (line.startsWith('rename to ')) {
        cur.status = 'R'
        cur.path = stripPrefixPath(line.slice('rename to '.length)) || cur.path
        continue
      }
      if (line.startsWith('--- ')) {
        const p = stripPrefixPath(line.slice(4))
        if (!p) cur.status = 'A'
        continue
      }
      if (line.startsWith('+++ ')) {
        const p = stripPrefixPath(line.slice(4))
        if (!p) cur.status = 'D'
        else cur.path = p
        continue
      }
      if (line.startsWith('index ') || line.startsWith('similarity index ') || line.startsWith('old mode ') || line.startsWith('new mode ')) {
        continue
      }
      if (line.startsWith('Binary files ')) {
        cur.lines.push({
          id: `${cur.path}:bin:${lineIdx++}`,
          kind: 'ctx',
          oldLine: null,
          newLine: null,
          text: line,
        })
        continue
      }
      continue
    }

    if (line.startsWith('+')) {
      cur.added += 1
      cur.lines.push({
        id: `${cur.path}:+${newNo}:${lineIdx++}`,
        kind: 'add',
        oldLine: null,
        newLine: newNo++,
        text: line.slice(1),
      })
      continue
    }
    if (line.startsWith('-')) {
      cur.removed += 1
      cur.lines.push({
        id: `${cur.path}:-${oldNo}:${lineIdx++}`,
        kind: 'del',
        oldLine: oldNo++,
        newLine: null,
        text: line.slice(1),
      })
      continue
    }
    if (line.startsWith(' ')) {
      cur.lines.push({
        id: `${cur.path}:c:${newNo}:${lineIdx++}`,
        kind: 'ctx',
        oldLine: oldNo++,
        newLine: newNo++,
        text: line.slice(1),
      })
      continue
    }
    if (line === '\\ No newline at end of file') {
      cur.lines.push({
        id: `${cur.path}:nl:${lineIdx++}`,
        kind: 'ctx',
        oldLine: null,
        newLine: null,
        text: line,
      })
    }
  }
  flushCur()

  if (statusFiles && statusFiles.length > 0) {
    for (const sf of statusFiles) {
      const p = sf.path.trim()
      if (!p || byPath.has(p)) continue
      const isUntracked = sf.indexStatus === '?' || sf.worktreeStatus === '?' || sf.indexStatus === 'A'
      const isDeleted = sf.indexStatus === 'D' || sf.worktreeStatus === 'D'
      const status: ParsedDiffFile['status'] = isUntracked ? 'A' : isDeleted ? 'D' : 'M'
      const placeholder: ParsedDiffFile = {
        path: p,
        status,
        added: isUntracked ? 1 : 0,
        removed: isDeleted ? 1 : 0,
        lines: [],
      }
      byPath.set(p, placeholder)
      files.push(placeholder)
    }
  }

  return files
}

/** Summarize total additions and deletions across parsed diff files. */
export function summarizeDiffStats(files: readonly ParsedDiffFile[]): { fileCount: number; added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const f of files) {
    added += f.added
    removed += f.removed
  }
  return { fileCount: files.length, added, removed }
}

/**
 * Compute cross-worktree same-file overlap alerts across active non-merged worktrees.
 * Any file modified by 2+ distinct active worktrees is flagged in deterministic sorted order.
 */
export function computeCrossWorktreeConflicts(
  worktrees: readonly {
    id: string
    branchName: string
    files: readonly string[]
    status?: string
    merged?: boolean
  }[],
): CrossWorktreeConflict[] {
  const byFile = new Map<string, { worktreeIds: string[]; branches: string[] }>()
  for (const wt of worktrees) {
    if (wt.merged) continue
    if (wt.status && wt.status !== 'ready' && wt.status !== 'preparing') continue
    const seenInWt = new Set<string>()
    for (const rawPath of wt.files) {
      const norm = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
      if (!norm || seenInWt.has(norm)) continue
      seenInWt.add(norm)
      let bucket = byFile.get(norm)
      if (!bucket) {
        bucket = { worktreeIds: [], branches: [] }
        byFile.set(norm, bucket)
      }
      bucket.worktreeIds.push(wt.id)
      bucket.branches.push(wt.branchName)
    }
  }
  const out: CrossWorktreeConflict[] = []
  for (const [file, bucket] of byFile.entries()) {
    if (bucket.worktreeIds.length >= 2) {
      out.push({ file, worktreeIds: bucket.worktreeIds, branches: bucket.branches })
    }
  }
  out.sort((a, b) => b.worktreeIds.length - a.worktreeIds.length || a.file.localeCompare(b.file))
  return out
}

/**
 * Format saved inline diff annotations into a clean, agent-actionable review feedback message.
 * Strips control characters to keep markdown/chat input safe.
 */
export function buildReviewFeedbackMessage(
  branchName: string,
  annotations: readonly DiffReviewAnnotation[],
  lang: 'zh' | 'en' = 'zh',
): string {
  if (annotations.length === 0) return ''
  const cleanBranch = branchName.replace(/[\x00-\x1f\x7f]/g, '').trim() || 'HEAD'
  const header = lang === 'zh'
    ? `请根据以下 \`${cleanBranch}\` 分支的 Diff 行级审阅批注进行修改：`
    : `Please address the following inline diff review comments on branch \`${cleanBranch}\`:`
  const blocks = annotations.map((ann, idx) => {
    const cleanPath = ann.filePath.replace(/[\x00-\x1f\x7f]/g, '').trim()
    const loc = ann.lineNo ? `${cleanPath}:L${ann.lineNo}` : cleanPath
    const sign = ann.lineKind === 'add' ? '+' : ann.lineKind === 'del' ? '-' : ' '
    const cleanCode = ann.codeLine.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 300)
    const cleanComment = ann.comment.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, 2_000)
    return [
      `${idx + 1}. \`${loc}\``,
      cleanCode ? `> ${sign} ${cleanCode}` : '',
      cleanComment,
    ].filter(Boolean).join('\n')
  })
  return `${header}\n\n${blocks.join('\n\n')}`
}
