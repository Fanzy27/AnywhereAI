/**
 * Pure path/command formatting and consecutive read-run grouping helpers for Orca tool rows (Scheme C).
 *
 * Responsibilities:
 *  - Strip session `cwd` and OS home directory prefixes (`~`) safely across POSIX, Windows, & UNC paths.
 *  - Split paths into high-entropy `displayName` + muted relative `dir` (preserving root `/` & `//` prefixes),
 *    with O(N·D) reverse-trie shortest-unique-suffix disambiguation when sibling steps share a basename.
 *  - Compute Longest Common Directory Prefix across consecutive read steps (segment-aligned, never mid-segment).
 *  - Parse compound shell commands (`&&`, `||`, `|`, `;`) in strict O(N) while respecting quotes, nested `"$(...)"`,
 *    backticks, `${...}`, `[[ ... ]]`, `>|`, `#` comments, compound keywords (`if`/`for`/`while`/`case`), and heredocs.
 *  - Group consecutive eligible completed file-read steps (≥ 2) into one `ReadRunGroup` without hiding errors or running steps.
 */

export interface FormattedPathLabel {
  /** Original untouched path (used for tooltips, copy, and file open). */
  full: string
  /** Relative path stripped of `cwd` or home prefix (`~`). */
  rel: string
  /** High-entropy tail shown prominently (basename, or disambiguated `parent/basename`). */
  displayName: string
  /** Remaining parent directory ending with `/` (or empty string when none). */
  dir: string
  /** Bare filename segment. */
  base: string
}

export interface ShellChainSegment {
  op: '&&' | '||' | '|' | ';' | null
  cmd: string
}

export interface ShellCommandSummary {
  /** Full command with `cwd` and home prefixes shortened, single-line whitespace normalized. */
  fullShort: string
  /** First (lead) sub-command, shortened for compact display. */
  lead: string
  /** All parsed chain segments (with raw original sub-command text for exact copying). */
  segments: ShellChainSegment[]
  /** Number of segments in the chain. */
  segmentCount: number
  /** Single command, pure pipeline (`|`), or compound chain (`&&` / `||` / `;`). */
  kind: 'single' | 'pipe' | 'chain'
  /** Concise shortened preview of the second segment (e.g. `&& ls -la ~/.gemini/...`). */
  tailPreview?: string
}

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:\//
const WINDOWS_DRIVE_SEG_RE = /^[a-zA-Z]:$/
const POSIX_HOME_RE = /^\/(?:Users|home)\/[^/]+(?=\/|$)/
const WINDOWS_HOME_RE = /^[a-zA-Z]:\/Users\/[^/]+(?=\/|$)/i
const KNOWN_BARE_FILE_RE = /^(?:readme|license|licence|makefile|dockerfile|procfile|gemfile|rakefile|justfile|changelog|notice|authors|vagrantfile)$/i

/** Hard length cap for shell tokenization so 500 KiB inline scripts never block the UI thread. */
const MAX_PARSE_CMD_LEN = 16_384
const MAX_SHELL_SEGMENTS = 64
const MAX_DISPLAY_CMD_LEN = 4_096

function normalizeSlashes(raw: string): string {
  return raw.replace(/\\/g, '/')
}

function stripLeadingDotSlash(p: string): string {
  if (p === '.' || p === './') return '.'
  return p.replace(/^(?:\.\/)+/, '')
}

function trimTrailingSlashes(p: string): string {
  if (p === '/' || p === '//' || /^[a-zA-Z]:\/$/.test(p)) return p
  return p.replace(/\/+$/, '')
}

function isCaseInsensitivePath(normPath: string): boolean {
  return WINDOWS_DRIVE_RE.test(normPath) || normPath.startsWith('//')
}

function splitNormalizedPath(rel: string): { root: '' | '/' | '//'; segs: string[] } {
  const root: '' | '/' | '//' = rel.startsWith('//') ? '//' : rel.startsWith('/') ? '/' : ''
  const rest = root ? rel.slice(root.length) : rel
  const segs = rest.split('/').filter(Boolean)
  return { root, segs }
}

function formatDirPrefix(root: '' | '/' | '//', dirSegs: readonly string[]): string {
  if (dirSegs.length === 0) return root
  return `${root}${dirSegs.join('/')}/`
}

function joinKeySegs(segs: readonly string[]): string {
  if (segs.length === 0) return ''
  const head = segs[0]!
  if (head === '/' || head === '//') {
    return head + segs.slice(1).join('/')
  }
  return segs.join('/')
}

/** True when `raw` looks like a concrete filesystem path rather than a URL, glob, or search query. */
export function isConcretePathLike(raw: string | undefined): raw is string {
  if (!raw) return false
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 4096) return false
  if (/[\r\n\t]/.test(trimmed)) return false
  if (URL_SCHEME_RE.test(trimmed)) return false
  if (/[?*<>|"]/.test(trimmed)) return false
  return /[\\/]/.test(trimmed)
    || /^[^/\s]+\.[a-zA-Z0-9_+-]{1,16}$/.test(trimmed)
    || KNOWN_BARE_FILE_RE.test(trimmed)
}

/**
 * Strip the session working directory (`cwd`) prefix when `raw` is inside `cwd`,
 * otherwise compress `/Users/<name>/` or `/home/<name>/` (and `C:/Users/<name>/`) to `~/`.
 */
export function stripPathPrefixes(raw: string, cwd?: string): string {
  const trimmed = raw.trim()
  if (!trimmed || URL_SCHEME_RE.test(trimmed)) return trimmed
  const normRaw = normalizeSlashes(trimmed)
  const norm = normRaw.startsWith('/') || WINDOWS_DRIVE_RE.test(normRaw) || normRaw.startsWith('~')
    ? normRaw
    : stripLeadingDotSlash(normRaw)

  if (cwd && cwd.trim()) {
    const normCwd = trimTrailingSlashes(normalizeSlashes(cwd.trim()))
    if (normCwd && normCwd !== '/' && normCwd !== '//') {
      const caseInsensitive = isCaseInsensitivePath(normCwd)
      const cmpPath = caseInsensitive ? norm.toLowerCase() : norm
      const cmpCwd = caseInsensitive ? normCwd.toLowerCase() : normCwd
      if (cmpPath === cmpCwd) return '.'
      const prefix = cmpCwd.endsWith('/') ? cmpCwd : `${cmpCwd}/`
      if (cmpPath.startsWith(prefix)) {
        const rest = norm.slice(prefix.length)
        return rest || '.'
      }
    }
  }

  const posixHome = POSIX_HOME_RE.exec(norm)
  if (posixHome) {
    const rest = norm.slice(posixHome[0].length)
    return rest ? `~${rest}` : '~'
  }
  const winHome = WINDOWS_HOME_RE.exec(norm)
  if (winHome) {
    const rest = norm.slice(winHome[0].length)
    return rest ? `~${rest}` : '~'
  }

  return norm
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Shorten `cwd` and home-directory absolute paths inside a shell command for display only
 * (only replaces at token boundaries so flags/substrings are never corrupted).
 */
export function shortenCommandPaths(command: string, cwd?: string): string {
  const bounded = command.length > MAX_DISPLAY_CMD_LEN
    ? `${command.slice(0, MAX_DISPLAY_CMD_LEN)}…`
    : command
  let out = bounded.replace(/\s+/g, ' ').trim()
  if (!out) return ''

  if (cwd && cwd.trim()) {
    const normCwd = trimTrailingSlashes(normalizeSlashes(cwd.trim()))
    const rawCwd = trimTrailingSlashes(cwd.trim())
    const candidates = rawCwd !== normCwd ? [rawCwd, normCwd] : [normCwd]
    for (const c of candidates) {
      if (!c || c === '/' || c === '//' || c.length < 3) continue
      const flags = isCaseInsensitivePath(normalizeSlashes(c)) ? 'gi' : 'g'
      const sep = c.includes('\\') ? '\\\\' : '/'
      const withSlash = new RegExp(`(^|[\\s="'(:])${escapeRegExp(c)}${sep}`, flags)
      out = out.replace(withSlash, '$1')
      const exact = new RegExp(`(^|[\\s="'(:])${escapeRegExp(c)}(?=$|[\\s"'):;&|])`, flags)
      out = out.replace(exact, '$1.')
    }
  }

  // Compress POSIX/macOS and Windows home directory paths at token boundaries.
  out = out.replace(/(^|[\s="'(:])\/(?:Users|home)\/[^/\s"');&|]+\//g, '$1~/')
  out = out.replace(/(^|[\s="'(:])[a-zA-Z]:(?:\\|\/)Users(?:\\|\/)[^\\/\s"');&|]+(?:\\|\/)/gi, '$1~/')
  return out
}

type ShellFrame = 'squote' | 'dquote' | 'backtick' | 'cmdsub' | 'paren' | 'param' | 'brace' | 'dblbracket'
type CompoundCloser = 'fi' | 'done' | 'esac'

const COMPOUND_OPENERS: Record<string, CompoundCloser> = {
  if: 'fi',
  for: 'done',
  while: 'done',
  until: 'done',
  select: 'done',
  case: 'esac',
}
const CMD_START_KEYWORDS = new Set(['then', 'do', 'else', 'elif', '!'])

function isWordBoundaryBefore(input: string, idx: number): boolean {
  if (idx <= 0) return true
  return /[\s;|&(\n]/.test(input[idx - 1]!)
}

function isWordBoundaryAfter(input: string, idx: number): boolean {
  if (idx >= input.length) return true
  return /[\s;|&)\n]/.test(input[idx]!)
}

/**
 * Parse compound shell commands into ordered segments separated by `&&`, `||`, `|`, or `;`,
 * in strict O(N) time while respecting single/double quotes, nested `"$(...)"`, backticks,
 * `${...}`, `(...)`, `{ ... }`, `[[ ... ]]`, `>|` redirects, `#` comments, shell control blocks
 * (`if`/`for`/`while`/`until`/`case`), and heredocs (`<<`).
 */
export function parseShellCommandChain(rawCmd: string): ShellChainSegment[] {
  const input = rawCmd.trim()
  if (!input) return []
  if (input.length > MAX_PARSE_CMD_LEN) return [{ op: null, cmd: input }]

  const segments: ShellChainSegment[] = []
  const stack: ShellFrame[] = []
  const compoundStack: CompoundCloser[] = []
  let segStart = 0
  let curOp: ShellChainSegment['op'] = null
  let atCmdStart = true

  const pushSegment = (endIdx: number): void => {
    const trimmed = input.slice(segStart, endIdx).trim()
    if (trimmed) segments.push({ op: curOp, cmd: trimmed })
  }

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    const next = input[i + 1]
    const top = stack.length > 0 ? stack[stack.length - 1] : null

    // Inside single quotes: literal until matching `'`
    if (top === 'squote') {
      if (ch === "'") stack.pop()
      continue
    }

    // Inside double quotes: backslash escapes, nested `$(...)`, `${...}`, and `` `...` ``
    if (top === 'dquote') {
      if (ch === '\\' && i + 1 < input.length) { i++; continue }
      if (ch === '"') { stack.pop(); continue }
      if (ch === '$' && next === '(') { stack.push('cmdsub'); i++; continue }
      if (ch === '$' && next === '{') { stack.push('param'); i++; continue }
      if (ch === '`') { stack.push('backtick'); continue }
      continue
    }

    // Inside backticks: backslash escapes and nested quotes
    if (top === 'backtick') {
      if (ch === '\\' && i + 1 < input.length) { i++; continue }
      if (ch === '`') { stack.pop(); continue }
      if (ch === "'") { stack.push('squote'); continue }
      if (ch === '"') { stack.push('dquote'); continue }
      continue
    }

    // Inside `${...}` parameter expansion
    if (top === 'param') {
      if (ch === '\\' && i + 1 < input.length) { i++; continue }
      if (ch === '}') { stack.pop(); continue }
      if (ch === "'") { stack.push('squote'); continue }
      if (ch === '"') { stack.push('dquote'); continue }
      if (ch === '$' && next === '{') { stack.push('param'); i++; continue }
      if (ch === '$' && next === '(') { stack.push('cmdsub'); i++; continue }
      continue
    }

    // Backslash escape outside single quotes
    if (ch === '\\' && i + 1 < input.length) {
      i++
      atCmdStart = false
      continue
    }

    // Shell comment `# ... \n` at word start
    if (ch === '#' && isWordBoundaryBefore(input, i)) {
      while (i < input.length && input[i] !== '\n') i++
      continue
    }

    // Quotes & command/parameter substitutions
    if (ch === "'") { stack.push('squote'); atCmdStart = false; continue }
    if (ch === '"') { stack.push('dquote'); atCmdStart = false; continue }
    if (ch === '`') { stack.push('backtick'); atCmdStart = false; continue }
    if (ch === '$' && next === '(') { stack.push('cmdsub'); i++; atCmdStart = true; continue }
    if (ch === '$' && next === '{') { stack.push('param'); i++; atCmdStart = false; continue }

    // Heredoc (`<<` or `<<-`, excluding `<<<` here-string): keep whole script intact as one segment
    if (ch === '<' && next === '<') {
      if (input[i + 2] === '<') {
        i += 2
        atCmdStart = false
        continue
      }
      return [{ op: null, cmd: input }]
    }

    // Noclobber redirect `>|`: NOT a pipe
    if (ch === '>' && next === '|') {
      i++
      atCmdStart = false
      continue
    }

    // `[[ ... ]]` bash conditional expression
    if (top === 'dblbracket') {
      if (ch === ']' && next === ']' && isWordBoundaryAfter(input, i + 2)) {
        stack.pop()
        i++
      }
      continue
    }
    if (ch === '[' && next === '[' && isWordBoundaryBefore(input, i) && isWordBoundaryAfter(input, i + 2)) {
      stack.push('dblbracket')
      i++
      atCmdStart = false
      continue
    }

    // Parentheses / subshells / `$(...)`
    if (ch === '(') {
      stack.push('paren')
      atCmdStart = true
      continue
    }
    if (ch === ')') {
      if (top === 'paren' || top === 'cmdsub') stack.pop()
      atCmdStart = false
      continue
    }

    // Group braces `{ ... }`
    if (ch === '{' && isWordBoundaryBefore(input, i) && isWordBoundaryAfter(input, i + 1)) {
      stack.push('brace')
      atCmdStart = true
      continue
    }
    if (ch === '}' && top === 'brace' && isWordBoundaryBefore(input, i) && isWordBoundaryAfter(input, i + 1)) {
      stack.pop()
      atCmdStart = false
      continue
    }

    // Whitespace / newlines
    if (ch === '\n' || ch === '\r') {
      atCmdStart = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      continue
    }

    // Track bash compound control keywords (`if`..`fi`, `for`/`while`/`until`/`select`..`done`, `case`..`esac`)
    if (/[a-zA-Z!]/.test(ch) && isWordBoundaryBefore(input, i)) {
      let end = i + 1
      while (end < input.length && /[a-zA-Z0-9_-]/.test(input[end]!)) end++
      if (isWordBoundaryAfter(input, end)) {
        const word = input.slice(i, end)
        const expectedCloser = COMPOUND_OPENERS[word]
        if (atCmdStart && expectedCloser) {
          compoundStack.push(expectedCloser)
          atCmdStart = false
          i = end - 1
          continue
        }
        if (compoundStack.length > 0 && compoundStack[compoundStack.length - 1] === word) {
          compoundStack.pop()
          atCmdStart = false
          i = end - 1
          continue
        }
        if (CMD_START_KEYWORDS.has(word)) {
          atCmdStart = true
          i = end - 1
          continue
        }
      }
      atCmdStart = false
      i = end - 1
      continue
    }

    // Top-level chain / pipeline delimiters (only when outside every quote, group, and compound control block)
    if (stack.length === 0 && compoundStack.length === 0 && segments.length + 1 < MAX_SHELL_SEGMENTS) {
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        pushSegment(i)
        curOp = (ch + next) as '&&' | '||'
        i++
        segStart = i + 1
        atCmdStart = true
        continue
      }
      if (ch === '|') {
        pushSegment(i)
        curOp = '|'
        if (next === '&') i++
        segStart = i + 1
        atCmdStart = true
        continue
      }
      if (ch === ';') {
        if (next === ';' || next === '&') {
          i++
          atCmdStart = true
          continue
        }
        pushSegment(i)
        curOp = ';'
        segStart = i + 1
        atCmdStart = true
        continue
      }
    }

    atCmdStart = false
  }

  pushSegment(input.length)
  return segments.length > 0 ? segments : [{ op: null, cmd: input }]
}

/** Build a compact display summary for single or compound shell commands. */
export function summarizeShellChain(command: string, cwd?: string): ShellCommandSummary {
  const fullShort = shortenCommandPaths(command, cwd)
  const segments = parseShellCommandChain(command)
  if (segments.length <= 1) {
    return {
      fullShort,
      lead: fullShort,
      segments,
      segmentCount: segments.length,
      kind: 'single',
    }
  }
  const lead = shortenCommandPaths(segments[0]!.cmd, cwd)
  const allPipes = segments.slice(1).every((s) => s.op === '|')
  const second = segments[1]!
  const tailPreview = `${second.op ?? ''} ${shortenCommandPaths(second.cmd, cwd)}`.trim()
  return {
    fullShort,
    lead,
    segments,
    segmentCount: segments.length,
    kind: allPipes ? 'pipe' : 'chain',
    tailPreview,
  }
}

/** Format a single path without sibling disambiguation (preserving `/` & `//` roots). */
export function formatSingleToolPath(raw: string, cwd?: string): FormattedPathLabel {
  const rel = stripPathPrefixes(raw, cwd)
  const { root, segs } = splitNormalizedPath(rel)
  if (segs.length === 0) {
    return { full: raw, rel, displayName: rel, dir: '', base: rel }
  }
  const base = segs[segs.length - 1]!
  const dir = formatDirPrefix(root, segs.slice(0, -1))
  return { full: raw, rel, displayName: base, dir, base }
}

interface SuffixTrieNode {
  count: number
  children: Map<string, SuffixTrieNode>
}

/**
 * Format a batch of sibling paths with O(N·D) reverse-trie shortest-unique-suffix disambiguation
 * (e.g. `web/src/pages/chat/index.tsx` & `web/src/pages/docs/index.tsx` -> `chat/index.tsx` & `docs/index.tsx`),
 * preserving leading `/` and UNC `//` roots so rooted & relative paths never collide or lose their root.
 */
export function buildDisambiguatedPathLabels(
  entries: ReadonlyArray<{ id: string; path: string }>,
  cwd?: string,
): Map<string, FormattedPathLabel> {
  type ParsedEntry = {
    id: string
    full: string
    rel: string
    root: '' | '/' | '//'
    segs: string[]
    keySegs: string[]
    base: string
  }

  const byBase = new Map<string, ParsedEntry[]>()
  for (const e of entries) {
    const rel = stripPathPrefixes(e.path, cwd)
    const { root, segs } = splitNormalizedPath(rel)
    const base = segs[segs.length - 1] ?? rel
    const keySegs = root ? [root, ...segs] : segs
    let bucket = byBase.get(base)
    if (!bucket) {
      bucket = []
      byBase.set(base, bucket)
    }
    bucket.push({ id: e.id, full: e.path, rel, root, segs, keySegs, base })
  }

  const out = new Map<string, FormattedPathLabel>()
  for (const [base, bucket] of byBase) {
    const uniqueByRel = new Map<string, ParsedEntry>()
    for (const b of bucket) {
      if (!uniqueByRel.has(b.rel)) uniqueByRel.set(b.rel, b)
    }

    if (uniqueByRel.size <= 1) {
      for (const b of bucket) {
        const dir = b.segs.length > 0 ? formatDirPrefix(b.root, b.segs.slice(0, -1)) : ''
        out.set(b.id, { full: b.full, rel: b.rel, displayName: base, dir, base })
      }
      continue
    }

    // Build reverse suffix Trie over distinct relative paths in this basename bucket: strict O(sum of depths).
    const trieRoot: SuffixTrieNode = { count: 0, children: new Map() }
    for (const u of uniqueByRel.values()) {
      let cur = trieRoot
      for (let k = u.keySegs.length - 1; k >= 0; k--) {
        const seg = u.keySegs[k]!
        let child = cur.children.get(seg)
        if (!child) {
          child = { count: 0, children: new Map() }
          cur.children.set(seg, child)
        }
        child.count++
        cur = child
      }
    }

    const computedByRel = new Map<string, { displayName: string; dir: string }>()
    for (const u of uniqueByRel.values()) {
      let cur = trieRoot
      let take = Math.min(2, u.keySegs.length)
      for (let depth = 1; depth <= u.keySegs.length; depth++) {
        const seg = u.keySegs[u.keySegs.length - depth]!
        const next = cur.children.get(seg)
        if (!next) break
        cur = next
        if (depth >= 2 && cur.count === 1) {
          take = depth
          break
        }
        if (depth === u.keySegs.length) {
          take = depth
        }
      }
      const tailSegs = u.keySegs.slice(u.keySegs.length - take)
      const parentSegs = u.keySegs.slice(0, u.keySegs.length - take)
      const displayName = joinKeySegs(tailSegs)
      const dir = parentSegs.length === 0
        ? ''
        : (parentSegs[0] === '/' || parentSegs[0] === '//')
          ? formatDirPrefix(parentSegs[0], parentSegs.slice(1))
          : `${parentSegs.join('/')}/`
      computedByRel.set(u.rel, { displayName, dir })
    }

    for (const b of bucket) {
      const res = computedByRel.get(b.rel)!
      out.set(b.id, { full: b.full, rel: b.rel, displayName: res.displayName, dir: res.dir, base })
    }
  }
  return out
}

/**
 * Segment-aligned Longest Common Directory Prefix across relative file paths.
 * Returns `dir/` (with trailing slash) or `''` when files share no meaningful common directory.
 */
export function commonDirectoryPrefix(relPaths: readonly string[]): string {
  if (relPaths.length === 0) return ''
  const dirLists = relPaths.map((p) => {
    const rawNorm = normalizeSlashes(p.trim())
    const normalized = rawNorm.startsWith('/') || WINDOWS_DRIVE_RE.test(rawNorm) || rawNorm.startsWith('~')
      ? rawNorm
      : stripLeadingDotSlash(rawNorm)
    const { root, segs } = splitNormalizedPath(normalized)
    const parents = segs.slice(0, -1)
    return root ? [root, ...parents] : parents
  })
  const first = dirLists[0]!
  if (first.length === 0) return ''
  const caseInsensitive = first[0] === '//' || WINDOWS_DRIVE_SEG_RE.test(first[0]!)
  let len = first.length
  for (let i = 1; i < dirLists.length; i++) {
    const cur = dirLists[i]!
    len = Math.min(len, cur.length)
    for (let j = 0; j < len; j++) {
      const a = first[j]!
      const b = cur[j]!
      if (caseInsensitive ? a.toLowerCase() !== b.toLowerCase() : a !== b) {
        len = j
        break
      }
    }
  }
  if (len <= 0) return ''
  const commonSegs = first.slice(0, len)
  // Bare root `/`, `//`, `~`, or Windows drive root `C:` carries too little grouping value; require >= 1 real dir.
  if (
    commonSegs.length === 1
    && (commonSegs[0] === '/' || commonSegs[0] === '//' || commonSegs[0] === '~' || WINDOWS_DRIVE_SEG_RE.test(commonSegs[0]!))
  ) {
    return ''
  }
  // UNC path requires at least `//server/share/` (host alone is not a directory).
  if (commonSegs[0] === '//' && commonSegs.length < 3) return ''
  if (commonSegs[0] === '/' || commonSegs[0] === '//') {
    return `${commonSegs[0]}${commonSegs.slice(1).join('/')}/`
  }
  return `${commonSegs.join('/')}/`
}

/**
 * Resolve the absolute copyable directory path corresponding to `commonRelDir`.
 */
export function resolveCommonFullDirectory(
  commonRelDir: string,
  cwd: string | undefined,
  sampleFullPaths: readonly string[],
): string | undefined {
  if (!commonRelDir) return undefined
  if (commonRelDir.startsWith('~/')) {
    for (const full of sampleFullPaths) {
      const norm = normalizeSlashes(full.trim())
      const posix = POSIX_HOME_RE.exec(norm)
      if (posix) return posix[0] + commonRelDir.slice(1)
      const win = WINDOWS_HOME_RE.exec(norm)
      if (win) return win[0] + commonRelDir.slice(1)
    }
    return commonRelDir
  }
  if (commonRelDir.startsWith('/') || WINDOWS_DRIVE_RE.test(commonRelDir)) {
    return commonRelDir
  }
  if (cwd && cwd.trim()) {
    const cleanCwd = trimTrailingSlashes(normalizeSlashes(cwd.trim()))
    if (cleanCwd === '/' || (WINDOWS_DRIVE_RE.test(cleanCwd) && cleanCwd.endsWith('/'))) {
      return `${cleanCwd}${commonRelDir}`
    }
    return `${cleanCwd}/${commonRelDir}`
  }
  return commonRelDir
}

/**
 * Split a child file's relative path after removing the shared `commonRelDir`.
 */
export function splitRelativeToCommon(
  relPath: string,
  commonRelDir: string,
  disambiguatedDisplayName?: string,
): { file: string; subDir: string } {
  const normRaw = normalizeSlashes(relPath.trim())
  const norm = normRaw.startsWith('/') || WINDOWS_DRIVE_RE.test(normRaw) || normRaw.startsWith('~')
    ? normRaw
    : stripLeadingDotSlash(normRaw)
  let unique = norm
  if (commonRelDir) {
    const caseInsensitive = isCaseInsensitivePath(commonRelDir)
    const matches = caseInsensitive
      ? norm.toLowerCase().startsWith(commonRelDir.toLowerCase())
      : norm.startsWith(commonRelDir)
    if (matches) {
      unique = norm.slice(commonRelDir.length)
    }
  }
  const { root, segs } = splitNormalizedPath(unique)
  const fallbackBase = segs[segs.length - 1] ?? unique
  if (
    disambiguatedDisplayName
    && (unique === disambiguatedDisplayName || unique.endsWith(`/${disambiguatedDisplayName}`))
  ) {
    const prefix = unique.slice(0, unique.length - disambiguatedDisplayName.length)
    return { file: disambiguatedDisplayName, subDir: prefix }
  }
  const subDir = segs.length > 0 ? formatDirPrefix(root, segs.slice(0, -1)) : ''
  return { file: fallbackBase, subDir }
}

/**
 * Extract a concise line-range badge (e.g. `L1–186`, `L460–615`, `L40+`) from Read/view_file tool input arguments.
 */
export function extractReadLineRange(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined
  const num = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = args[k]
      if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 1) return v
    }
    return undefined
  }

  const startExplicit = num('StartLine', 'startLine', 'start_line', 'line_start', 'fromLine')
  const endExplicit = num('EndLine', 'endLine', 'end_line', 'line_end', 'toLine')
  if (startExplicit !== undefined && endExplicit !== undefined && endExplicit >= startExplicit) {
    return startExplicit === endExplicit ? `L${startExplicit}` : `L${startExplicit}–${endExplicit}`
  }
  if (startExplicit !== undefined) return `L${startExplicit}+`

  const offset = num('offset', 'lineOffset', 'line')
  const limit = num('limit', 'lineLimit', 'maxLines', 'lines')
  if (offset !== undefined && limit !== undefined) {
    const end = offset + limit - 1
    return end === offset ? `L${offset}` : `L${offset}–${end}`
  }
  if (offset !== undefined) return `L${offset}+`
  if (limit !== undefined) return limit === 1 ? 'L1' : `L1–${limit}`
  return undefined
}

/**
 * Format the compact target preview used in collapsed Bot drawer headers (`botStepHeadline`) and
 * live `ToolGroup` headers without right-clipping the filename off absolute paths.
 */
export function formatCompactTargetPreview(
  rawTarget: string,
  opts: { kind: string; category?: string; cwd?: string; maxLen?: number },
): string {
  const maxLen = opts.maxLen ?? 52
  const trimmedRaw = rawTarget.trim()
  if (!trimmedRaw) return ''

  const isShell = opts.category === 'shell' || opts.kind === 'run'
  if (isShell) {
    // Pass raw multiline text so heredocs and comments are parsed before whitespace folding.
    const summary = summarizeShellChain(trimmedRaw, opts.cwd)
    if (summary.segmentCount > 1) {
      const suffix = summary.kind === 'pipe' ? ` (${summary.segmentCount}|)` : ` (+${summary.segmentCount - 1})`
      const budget = Math.max(12, maxLen - suffix.length)
      const lead = summary.lead.length > budget ? summary.lead.slice(0, budget - 1).trimEnd() + '…' : summary.lead
      return `${lead}${suffix}`
    }
    return summary.fullShort.length > maxLen
      ? summary.fullShort.slice(0, maxLen - 1).trimEnd() + '…'
      : summary.fullShort
  }

  const clean = trimmedRaw.replace(/\s+/g, ' ')

  const isFileCategory =
    opts.category === 'read'
    || opts.category === 'edit'
    || opts.category === 'write'
    || opts.category === 'notebook'
    || opts.category === 'list'
    || ((opts.category === undefined || opts.category === 'other') && (opts.kind === 'read' || opts.kind === 'edit'))

  if (isFileCategory && isConcretePathLike(clean)) {
    const formatted = formatSingleToolPath(clean, opts.cwd)
    if (formatted.rel.length <= maxLen) return formatted.rel
    // Always preserve the filename; prepend as many trailing parent segments as fit within `maxLen`.
    const { segs } = splitNormalizedPath(formatted.rel)
    const base = segs[segs.length - 1] ?? formatted.base
    if (base.length >= maxLen) {
      return base.slice(0, maxLen - 1) + '…'
    }
    if (segs.length <= 1 || base.length + 2 > maxLen) {
      return base
    }
    let acc = base
    for (let i = segs.length - 2; i >= 0; i--) {
      const next = `${segs[i]}/${acc}`
      if (next.length + 2 > maxLen) {
        return `…/${acc}`
      }
      acc = next
    }
    return acc
  }

  if (clean.length <= maxLen) return clean
  return clean.slice(0, maxLen - 1).trimEnd() + '…'
}

export type GroupedRunItem<T> =
  | { kind: 'single'; item: T }
  | { kind: 'read_run'; items: T[] }

/**
 * Scheme C grouping: collapse consecutive runs of >= 2 eligible file-read steps into one `read_run` item
 * while leaving single reads, non-reads, running steps, failed/stopped steps, and special receipts untouched.
 */
export function groupConsecutiveReadSteps<T>(
  items: readonly T[],
  isEligibleRead: (item: T) => boolean,
): GroupedRunItem<T>[] {
  const out: GroupedRunItem<T>[] = []
  let i = 0
  while (i < items.length) {
    const cur = items[i]!
    if (isEligibleRead(cur)) {
      let j = i + 1
      while (j < items.length && isEligibleRead(items[j]!)) j++
      if (j - i >= 2) {
        out.push({ kind: 'read_run', items: items.slice(i, j) })
        i = j
        continue
      }
    }
    out.push({ kind: 'single', item: cur })
    i++
  }
  return out
}
