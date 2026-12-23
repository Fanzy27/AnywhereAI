/**
 * Smart session title distillation shared across core, node, and web.
 *
 * Turns raw first user prompts or verbose engine-proposed titles into crisp,
 * single-line topics while preserving user-provided titles untouched:
 *  - Strips `[Anywhere Pre-Turn Context]...[/Anywhere Pre-Turn Context]` envelopes,
 *    system/IDE/CLI XML tags, Markdown syntax, fenced code blocks, and excess whitespace.
 *  - Compacts overly long URLs and absolute/deep file paths into readable labels.
 *  - Prefers the first meaningful sentence or semantic clause, bounded by CJK-aware
 *    display width (default 44 units: ~16-24 CJK chars / ~44 ASCII chars).
 *  - Truncates English strictly at word boundaries (never mid-word) and strips
 *    dangling punctuation or unclosed brackets.
 *  - Produces clean fallback titles for pure-image, pure-attachment, or empty messages.
 */

export const DEFAULT_SESSION_TITLE_MAX_WIDTH = 44

export interface SessionTitleAttachment {
  readonly name?: string | undefined
  readonly kind?: string | undefined
  readonly mediaType?: string | undefined
}

export interface DeriveSessionTitleOptions {
  /** Maximum visual display width (CJK/fullwidth = 2, ASCII = 1). Defaults to 44 (~22 CJK / ~44 ASCII). */
  readonly maxWidth?: number | undefined
  /** Attachments on the message, used as clean fallback when text is empty or noise-only. */
  readonly attachments?: readonly SessionTitleAttachment[] | undefined
  /** Optional locale hint for generic attachment fallbacks (`'zh' | 'en'`). */
  readonly locale?: 'zh' | 'en' | undefined
  /** Fallback string when both text and attachments yield nothing (defaults to `''`). */
  readonly fallback?: string | undefined
  /** Treat input as a model/engine-proposed title (also strips `Title:`/`标题：` prefixes and outer quotes). */
  readonly fromModel?: boolean | undefined
}

export interface CleanSessionTitleOptions {
  /** Maximum visual display width (CJK/fullwidth = 2, ASCII = 1). Defaults to 44. */
  readonly maxWidth?: number | undefined
  /** Strip model title wrappers (`Title:`, `标题：`, outer quotes). Defaults to `true`. */
  readonly fromModel?: boolean | undefined
}

const UNTITLED_PLACEHOLDERS = new Set([
  '',
  '...',
  '…',
  'new session',
  '(untitled)',
  'untitled',
])

/** True when a session title is empty or a known untitled placeholder. */
export function isUntitledPlaceholder(title: string | undefined | null): boolean {
  const v = (title ?? '').trim()
  return v === '' || UNTITLED_PLACEHOLDERS.has(v.toLowerCase())
}

/** Visual display width of one Unicode code point (CJK/fullwidth/emoji = 2, zero-width = 0, ASCII/Latin = 1). */
export function charDisplayWidth(cp: number): number {
  if (
    cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0x0300 && cp <= 0x036f)
  ) {
    return 0
  }
  if (
    cp > 0xffff
    || (cp >= 0x1100 && cp <= 0x115f)
    || cp === 0x2329 || cp === 0x232a
    || (cp >= 0x2e80 && cp <= 0x303e)
    || (cp >= 0x3041 && cp <= 0x33ff)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0xa4cf)
    || (cp >= 0xa960 && cp <= 0xa97c)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff01 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
  ) {
    return 2
  }
  return 1
}

/** Total visual display width of a string (CJK = 2, ASCII = 1). */
export function displayWidthOf(text: string): number {
  let width = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0)
    if (cp !== undefined) width += charDisplayWidth(cp)
  }
  return width
}

// ── Noise stripping patterns ──────────────────────────────────────────────────────────────────────────────────────

const PRE_TURN_BLOCK_RE = /\[Anywhere Pre-Turn Context\]\r?\n[\s\S]*?\r?\n\[\/Anywhere Pre-Turn Context\](?:\r?\n)*/g
const PRE_TURN_UNCLOSED_RE = /\[Anywhere Pre-Turn Context\][\s\S]*$/g

const SYSTEM_TAG_NAMES = [
  'system-reminder',
  'system_instruction',
  'system',
  'environment_context',
  'user_instructions',
  'permissions',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'task-notification',
  'ide_opened_file',
  'ide_selection',
  'attached_files',
  'attachments',
  'context',
  'observed_from_primary_session',
  'antml:thinking',
  'thinking',
  'user_context',
  'available_skills',
  'skills',
]
const SYSTEM_TAG_ALT = SYSTEM_TAG_NAMES.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
const SYSTEM_TAG_PAIRED_RE = new RegExp(`<(${SYSTEM_TAG_ALT})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`, 'gi')
const SYSTEM_TAG_UNCLOSED_RE = new RegExp(`<(${SYSTEM_TAG_ALT})(?:\\s[^>]*)?>[\\s\\S]*$`, 'gi')
const SYSTEM_TAG_STRAY_RE = new RegExp(`<\\/?(${SYSTEM_TAG_ALT})(?:\\s[^>]*)?>`, 'gi')

const BOILERPLATE_LINE_RE = /^(?:Caveat:\s.*|\[Request interrupted[^\]]*\]|#\s*AGENTS\.md instructions.*)$/gim

const FENCED_CODE_RE = /(^|\n)[ \t]*(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g

const URL_RE = /\b(?:https?|wss?|ftp|file):\/\/[^\s<>()[\]"'`，。！？；：、]+/gi

const GENERIC_FILENAMES = new Set([
  'index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.mjs', 'index.cjs', 'index.css', 'index.html',
  'page.tsx', 'page.ts', 'page.jsx', 'page.js', 'layout.tsx', 'route.ts',
  'mod.rs', 'lib.rs', 'main.rs', 'main.go', 'main.py', 'main.ts', 'app.ts', 'app.tsx',
  '__init__.py', 'readme.md', 'package.json', 'skill.md', 'agents.md',
])

// Unix absolute/home/relative paths with >=2 separators, Windows paths, or >=3-segment repo-relative file paths.
const FILE_PATH_RE = /(^|[\s([{"'“‘`：:，,;；])((?:(?:~|\.\.?|\/)[^\s<>()[\]"'`，。！？；：、]*\/[^\s<>()[\]"'`，。！？；：、]+)|(?:[A-Za-z]:[\\/][^\s<>()[\]"'`，。！？；：、]+)|(?:[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+){2,}\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?))/g

const MODEL_TITLE_PREFIX_RE = /^(?:(?:session\s+)?title|subject|topic|标题|会话标题|对话标题|主题)\s*[:：\-—]\s*/i

const TRIVIAL_GREETING_RE = /^(?:你好|您好|嗨|哈喽|哈罗|在吗|请问|麻烦问一下|麻烦问下|问一下|问下|帮个忙|早上好|下午好|晚上好|大佬好|hi|hello|hey|hi there|hello there|hey there|good morning|good afternoon|good evening|excuse me|please help)[!！?？.。,，~～\s]*$/i
const FILLER_LEADIN_LINE_RE = /^(?:(?:(?:你好|您好|嗨|哈喽|哈罗|大佬好)[,，!！\s]*)?(?:麻烦|请)?(?:帮我|帮忙)?(?:看下|看一下|看看|排查下|排查一下|检查下|检查一下|处理下|处理一下|分析下|分析一下)(?:这|以下)?(?:几个|个)?(?:问题|事项|需求|bug)?\s*[:：]|(?:(?:hi|hello|hey)[,!\s]*)?(?:please\s+|could you\s+|can you\s+)?(?:help(?:\s+me)?\s+(?:with|check|look at)|check|look at|take a look at)(?:\s+(?:the\s+following|these|this)(?:\s+(?:issues?|bugs?|items?|questions?))?)?\s*[:：])$/i

const DANGLING_TRAILING_PUNCT_RE = /[\s,，.。;；:：、\-–—~～·•/\\|([【「『《<（"'“‘`]+$/u
const ALL_TRAILING_PUNCT_RE = /[\s,，.。;；:：!！?？、\-–—~～·•/\\|([【「『《<（"'“‘`]+$/u
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_'-]/
const HAS_MEANINGFUL_CHAR_RE = /[\p{L}\p{N}]/u

const TRAILING_EN_STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'by', 'from',
  'and', 'or', 'but', 'as', 'is', 'are', 'was', 'were', 'be', 'that', 'which', 'into', 'via',
])

const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  '(': ')',
  '[': ']',
  '{': '}',
  '（': '）',
  '【': '】',
  '「': '」',
  '『': '』',
  '《': '》',
}
const CLOSE_TO_OPEN: Readonly<Record<string, string>> = {
  ')': '(',
  ']': '[',
  '}': '{',
  '）': '（',
  '】': '【',
  '」': '「',
  '』': '『',
  '》': '《',
}

const URL_PARTS_RE = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i

function safeDecodePath(raw: string): string {
  try { return decodeURIComponent(raw) } catch { return raw }
}

function compactUrl(rawUrl: string, standalone: boolean): string {
  const cleaned = rawUrl.replace(/[.,;:!?)'"\]}>]+$/, '')
  const trailing = rawUrl.slice(cleaned.length)
  const m = URL_PARTS_RE.exec(cleaned)
  if (!m) {
    return (cleaned.length > 24 ? cleaned.slice(0, 24) : cleaned) + trailing
  }
  const protocol = m[1]!.toLowerCase()
  const authority = m[2] ?? ''
  const pathname = m[3] ?? ''
  if (protocol === 'file') {
    const pathPart = safeDecodePath(pathname)
    return compactSinglePath(pathPart) + trailing
  }
  const host = authority.replace(/^[^@]*@/, '').replace(/^www\./i, '')
  if (!host) {
    return (cleaned.length > 24 ? cleaned.slice(0, 24) : cleaned) + trailing
  }
  if (!standalone) return host + trailing
  const segs = pathname.split('/').filter(Boolean)
  if (segs.length === 0) return host + trailing
  const last = segs[segs.length - 1]!
  const prev = segs.length >= 2 ? segs[segs.length - 2]! : ''
  const suffix = prev && /^(?:issues?|pull|pulls|pr|commit|docs?|blob|tree|discussions?|releases?)$/i.test(prev)
    ? `${prev}/${last}`
    : last
  const combined = `${host}/${suffix}`
  return displayWidthOf(combined) <= 32 ? combined + trailing : host + trailing
}

function compactSinglePath(rawPath: string): string {
  // Preserve optional `:line` or `:line:col` suffix.
  const lineMatch = /^(.+?)(:\d+(?::\d+)?)$/.exec(rawPath)
  const corePath = lineMatch ? lineMatch[1]! : rawPath
  const lineSuffix = lineMatch ? lineMatch[2]! : ''
  const trimmed = corePath.replace(/[\\/]+$/, '')
  const segs = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segs.length <= 1) return rawPath
  // Leave short non-deep paths (e.g. `/api/v1`, `src/app.ts`) intact unless they start from home/root with >=3 segments or >18 chars.
  const isRootOrHome = corePath.startsWith('/') || corePath.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(corePath)
  if (!isRootOrHome && segs.length < 3 && rawPath.length <= 18) return rawPath
  if (isRootOrHome && segs.length <= 2 && rawPath.length <= 18) return rawPath

  const base = segs[segs.length - 1]!
  const prev = segs.length >= 2 ? segs[segs.length - 2]! : ''
  const shortLabel = prev && GENERIC_FILENAMES.has(base.toLowerCase()) ? `${prev}/${base}` : base
  return shortLabel + lineSuffix
}

function compactFilePaths(text: string): string {
  return text.replace(FILE_PATH_RE, (full, prefix: string, candidate: string) => {
    // Strip trailing sentence punctuation that accidentally attached to the path.
    const clean = candidate.replace(/[.,;:!?)'"\]}>]+$/, '')
    const trail = candidate.slice(clean.length)
    // Skip URLs (handled separately) or obvious non-path ratios.
    if (/:\/\//.test(clean)) return full
    const segCount = clean.split(/[\\/]+/).filter(Boolean).length
    if (segCount < 2) return full
    return `${prefix}${compactSinglePath(clean)}${trail}`
  })
}

function stripOuterMatchingQuotes(text: string): string {
  let out = text.trim()
  const pairs: ReadonlyArray<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['‘', '’'],
    ['《', '》'],
    ['「', '」'],
    ['『', '』'],
    ['`', '`'],
  ]
  let changed = true
  while (changed && out.length >= 2) {
    changed = false
    for (const [open, close] of pairs) {
      if (out.startsWith(open) && out.endsWith(close)) {
        const inner = out.slice(open.length, out.length - close.length).trim()
        if (inner !== '') {
          out = inner
          changed = true
          break
        }
      }
    }
  }
  return out
}

function cleanMarkdownLine(rawLine: string): string {
  let line = rawLine.trim()
  if (line === '' || /^[-*_=~]{3,}$/.test(line)) return ''

  // Strip repeated Markdown block prefixes (e.g. `> - [ ] ### Heading`).
  let prev = ''
  while (line !== prev) {
    prev = line
    line = line
      .replace(/^>\s*/, '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+\[[ xX]\]\s+/, '')
      .replace(/^[-*+•▪▸]\s+/, '')
      .replace(/^\d{1,3}[.)、]\s+/, '')
      .trim()
  }
  if (line === '' || /^[-*_=~]{3,}$/.test(line)) return ''

  // Markdown images: keep descriptive alt text if present, drop generic/empty.
  line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => {
    const cleanAlt = alt.trim()
    return cleanAlt && !isGenericImageName(cleanAlt) ? cleanAlt : ''
  })
  // Markdown links: keep visible label.
  line = line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // Wikilinks: `[[path|alias]]` -> `alias`, `[[path/to/note.md]]` -> `note`.
  line = line.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
  line = line.replace(/\[\[([^\]]+)\]\]/g, (_m, target: string) => {
    const seg = target.trim().split('/').pop() ?? target.trim()
    return seg.replace(/\.md$/i, '')
  })
  // Inline code backticks -> keep inner text.
  line = line.replace(/`([^`\n]+)`/g, '$1')
  // Bold / italic / strikethrough (preserve underscores inside identifiers like `snake_case`).
  line = line
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(^|[\s(（[【「『《])\*([^*\n]+)\*(?=$|[\s.,!?;:，。！？；：)）\]】」』》])/g, '$1$2')
    .replace(/(^|[\s(（[【「『《])_([^_\n]+)_(?=$|[\s.,!?;:，。！？；：)）\]】」』》])/g, '$1$2')

  return line.replace(/\s+/g, ' ').trim()
}

function firstMeaningfulCodeLine(blocks: readonly { lang: string; body: string }[]): string {
  for (const block of blocks) {
    for (const raw of block.body.split('\n')) {
      const line = raw.trim()
      if (line === '' || /^[{}\[\]();,]+$/.test(line)) continue
      if (/^(?:\/\/|#|\/\*|\*|--|<!--)\s*$/.test(line)) continue
      const strippedComment = line.replace(/^(?:\/\/|#|\/\*+|\*+|--)\s*/, '').replace(/\*\/$/, '').trim()
      if (strippedComment && HAS_MEANINGFUL_CHAR_RE.test(strippedComment)) {
        return strippedComment
      }
    }
    if (block.lang) {
      return `${block.lang} code`
    }
  }
  return ''
}

const PRE_TURN_OPEN_TAG = '[Anywhere Pre-Turn Context]'
const PRE_TURN_CLOSE_TAG = '[/Anywhere Pre-Turn Context]'
const MAX_TITLE_RAW_SCAN_CHARS = 131_072
const MAX_TITLE_SCAN_LINES = 64

/**
 * Strip context envelopes, system tags, fenced code blocks, Markdown noise, and
 * compact long URLs/paths into clean candidate lines.
 */
export function stripTitleNoise(raw: string, opts?: { readonly fromModel?: boolean | undefined }): string {
  if (typeof raw !== 'string') return ''
  let boundedRaw = raw
  if (boundedRaw.length > MAX_TITLE_RAW_SCAN_CHARS) {
    const lastClose = boundedRaw.lastIndexOf(PRE_TURN_CLOSE_TAG)
    if (lastClose >= 0) {
      boundedRaw = boundedRaw.slice(lastClose + PRE_TURN_CLOSE_TAG.length, lastClose + PRE_TURN_CLOSE_TAG.length + MAX_TITLE_RAW_SCAN_CHARS)
    } else {
      boundedRaw = boundedRaw.slice(0, MAX_TITLE_RAW_SCAN_CHARS)
    }
  }
  let text = boundedRaw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFEFF]/g, '')

  // 1. Strip `[Anywhere Pre-Turn Context]...[/Anywhere Pre-Turn Context]` envelopes (closed or truncated).
  if (text.includes(PRE_TURN_OPEN_TAG)) {
    text = text.replace(PRE_TURN_BLOCK_RE, '\n')
    text = text.replace(PRE_TURN_UNCLOSED_RE, '')
  }

  // 2. Strip known system / IDE / CLI XML tags and boilerplate lines.
  text = text.replace(SYSTEM_TAG_PAIRED_RE, '\n')
  text = text.replace(SYSTEM_TAG_UNCLOSED_RE, '')
  text = text.replace(SYSTEM_TAG_STRAY_RE, '')
  text = text.replace(BOILERPLATE_LINE_RE, '')

  // 3. Extract and remove fenced code blocks; keep fallback lines in case the message is code-only.
  const codeBlocks: Array<{ lang: string; body: string }> = []
  text = text.replace(FENCED_CODE_RE, (_m, lead: string, _fence: string, info: string, body: string) => {
    const lang = info.trim().split(/\s+/)[0] ?? ''
    codeBlocks.push({ lang, body })
    return lead
  })

  // 4. Clean each line of Markdown syntax (bounded to MAX_TITLE_SCAN_LINES meaningful lines so multi-MB log pastes never stall).
  let lines: string[] = []
  for (const rawLine of text.split('\n')) {
    const cleanedLine = cleanMarkdownLine(rawLine)
    if (cleanedLine !== '' && HAS_MEANINGFUL_CHAR_RE.test(cleanedLine)) {
      lines.push(cleanedLine)
      if (lines.length >= MAX_TITLE_SCAN_LINES) break
    }
  }

  if (lines.length === 0 && codeBlocks.length > 0) {
    const fallbackCode = cleanMarkdownLine(firstMeaningfulCodeLine(codeBlocks))
    if (fallbackCode && HAS_MEANINGFUL_CHAR_RE.test(fallbackCode)) {
      lines = [fallbackCode]
    }
  }

  // 5. Compact URLs and overly long file paths on each remaining line.
  lines = lines.map((line) => {
    const withoutUrls = line.replace(URL_RE, '').replace(/\s+/g, ' ').trim()
    const standaloneUrl = !HAS_MEANINGFUL_CHAR_RE.test(withoutUrls)
    let out = line.replace(URL_RE, (u) => compactUrl(u, standaloneUrl))
    out = compactFilePaths(out)
    out = out.replace(/\s+/g, ' ').trim()
    if (opts?.fromModel) {
      out = stripOuterMatchingQuotes(out)
      out = out.replace(MODEL_TITLE_PREFIX_RE, '').trim()
      out = stripOuterMatchingQuotes(out)
    }
    return out
  }).filter((l) => l !== '' && HAS_MEANINGFUL_CHAR_RE.test(l))

  return lines.join('\n')
}

function splitSentences(line: string): string[] {
  const out: string[] = []
  let buf = ''
  const chars = Array.from(line)
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!
    buf += ch
    const next = chars[i + 1]
    if (ch === '。' || ch === '！' || ch === '？') {
      // Absorb consecutive CJK terminators (e.g. `？！`).
      while (i + 1 < chars.length && (chars[i + 1] === '。' || chars[i + 1] === '！' || chars[i + 1] === '？')) {
        i++
        buf += chars[i]!
      }
      const trimmed = buf.trim()
      if (trimmed) out.push(trimmed)
      buf = ''
      continue
    }
    if ((ch === '.' || ch === '!' || ch === '?') && (next === undefined || /\s/.test(next))) {
      // Avoid splitting abbreviations like `e.g.`, `i.e.`, `v1.` or numbered markers.
      const before = buf.slice(0, -1)
      if (ch === '.' && (/(?:^|\s)(?:e\.g|i\.e|vs|etc|mr|mrs|dr|no|fig|v\d+)$/i.test(before) || /(?:^|\s)[A-Za-z]$/.test(before))) {
        continue
      }
      while (i + 1 < chars.length && (chars[i + 1] === '.' || chars[i + 1] === '!' || chars[i + 1] === '?')) {
        i++
        buf += chars[i]!
      }
      const trimmed = buf.trim()
      if (trimmed) out.push(trimmed)
      buf = ''
    }
  }
  const rest = buf.trim()
  if (rest) out.push(rest)
  return out
}

function stripUnclosedTrailingBrackets(text: string, minKeepWidth: number): { text: string; droppedBracket: boolean } {
  const stack: Array<{ ch: string; idx: number }> = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch in OPEN_TO_CLOSE) {
      stack.push({ ch, idx: i })
    } else if (ch in CLOSE_TO_OPEN) {
      const want = CLOSE_TO_OPEN[ch]
      for (let j = stack.length - 1; j >= 0; j--) {
        if (stack[j]!.ch === want) {
          stack.splice(j, 1)
          break
        }
      }
    }
  }
  if (stack.length === 0) return { text, droppedBracket: false }
  const firstUnclosed = stack[0]!.idx
  const before = text.slice(0, firstUnclosed).replace(DANGLING_TRAILING_PUNCT_RE, '').trim()
  if (displayWidthOf(before) >= minKeepWidth) {
    return { text: before, droppedBracket: true }
  }
  // If trimming before the bracket would leave too little, drop only a trailing lone opener.
  const cleaned = text.replace(/[([【「『《（]+$/, '').trim()
  return { text: cleaned, droppedBracket: false }
}

function stripTrailingDanglingEnglishWord(text: string, minKeepWidth: number): string {
  let out = text
  while (true) {
    const m = /^(.+?)\s+([A-Za-z]+)$/.exec(out)
    if (!m) break
    const head = m[1]!.replace(ALL_TRAILING_PUNCT_RE, '').trim()
    const tail = m[2]!.toLowerCase()
    if (!TRAILING_EN_STOPWORDS.has(tail)) break
    if (displayWidthOf(head) < minKeepWidth) break
    out = head
  }
  return out
}

function pickBestClausePrefix(sentence: string, maxWidth: number, minClauseWidth: number): string | undefined {
  // Split at semantic clause boundaries (`；`, `;`, `：`, `:`, `，`, `,`, `、`, `——`, ` — `, ` - `).
  const sepRe = /(?:[；;：:，,、]|——|\s[—–-]\s)/g
  let best: string | undefined
  let match: RegExpExecArray | null
  while ((match = sepRe.exec(sentence)) !== null) {
    const rawPrefix = sentence.slice(0, match.index).replace(ALL_TRAILING_PUNCT_RE, '').trim()
    if (rawPrefix === '') continue
    const balanced = stripUnclosedTrailingBrackets(rawPrefix, minClauseWidth).text
    const w = displayWidthOf(balanced)
    if (w > maxWidth) break
    if (w >= minClauseWidth && HAS_MEANINGFUL_CHAR_RE.test(balanced)) {
      best = balanced
    }
  }
  return best
}

function truncateSmart(sentence: string, maxWidth: number, fromModel: boolean): string {
  const minClauseWidth = Math.min(14, Math.max(6, Math.floor(maxWidth * 0.4)))
  const baseCleaned = sentence.replace(fromModel ? ALL_TRAILING_PUNCT_RE : DANGLING_TRAILING_PUNCT_RE, '').trim()
  if (displayWidthOf(baseCleaned) <= maxWidth) {
    return baseCleaned
  }

  // Stage 1: Prefer a complete semantic clause prefix within budget.
  const clause = pickBestClausePrefix(baseCleaned, maxWidth, minClauseWidth)
  if (clause !== undefined) {
    return clause
  }

  // Stage 2: Check if trimming an unclosed/trailing parenthetical already fits cleanly.
  const chars = Array.from(baseCleaned)
  const ellipsisReserve = maxWidth >= 10 ? 2 : 1
  const budget = Math.max(4, maxWidth - ellipsisReserve)

  let width = 0
  let cut = 0
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i]!.codePointAt(0)
    const cw = cp !== undefined ? charDisplayWidth(cp) : 1
    if (width + cw > budget) break
    width += cw
    cut = i + 1
  }

  // Never split an ASCII word/identifier in half unless backtracking would leave too little.
  if (cut > 0 && cut < chars.length && ASCII_WORD_CHAR_RE.test(chars[cut - 1]!) && ASCII_WORD_CHAR_RE.test(chars[cut]!)) {
    let wordStart = cut - 1
    while (wordStart > 0 && ASCII_WORD_CHAR_RE.test(chars[wordStart - 1]!)) {
      wordStart--
    }
    const candidateBeforeWord = chars.slice(0, wordStart).join('').replace(ALL_TRAILING_PUNCT_RE, '').trim()
    const minWordBacktrack = Math.min(10, Math.max(4, Math.floor(budget * 0.35)))
    if (displayWidthOf(candidateBeforeWord) >= minWordBacktrack) {
      cut = wordStart
    }
  }

  let sliced = chars.slice(0, cut).join('').replace(ALL_TRAILING_PUNCT_RE, '').trim()
  const bracketRes = stripUnclosedTrailingBrackets(sliced, minClauseWidth)
  sliced = bracketRes.text
  sliced = stripTrailingDanglingEnglishWord(sliced, minClauseWidth)
  sliced = sliced.replace(ALL_TRAILING_PUNCT_RE, '').trim()

  if (sliced === '') {
    // Degenerate fallback: hard code-point slice to budget.
    let w = 0
    let fallbackOut = ''
    for (const ch of chars) {
      const cp = ch.codePointAt(0)
      const cw = cp !== undefined ? charDisplayWidth(cp) : 1
      if (w + cw > budget) break
      fallbackOut += ch
      w += cw
    }
    sliced = fallbackOut.trim()
  }

  if (sliced === '') return ''
  // If we cleanly dropped a trailing parenthetical `( ...`, the prefix reads naturally without an ellipsis.
  if (bracketRes.droppedBracket) return sliced
  return `${sliced}…`
}

// ── Attachment fallbacks ──────────────────────────────────────────────────────────────────────────────────────────

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|heic|heif|bmp|svg|avif|tiff?)$/i
const GENERIC_IMAGE_STEM_RE = /^(?:image|img|photo|pic|picture|screenshot|screen\s*shot|pasted[\s_-]*image|clipboard|blob|untitled|capture|snip|微信图片|截屏|屏幕截图|图片)(?:[\s_-]+(?:at|on)?[\s_-]*[\d年月日时分秒T:.-]+(?:[\s_-]*(?:am|pm))?)*$/i

function isImageAttachment(att: SessionTitleAttachment): boolean {
  if (att.kind === 'image') return true
  if (typeof att.mediaType === 'string' && att.mediaType.toLowerCase().startsWith('image/')) return true
  if (typeof att.name === 'string' && IMAGE_EXT_RE.test(att.name.trim())) return true
  return false
}

function isGenericImageName(name: string): boolean {
  const base = name.split(/[\\/]/).pop()?.trim() ?? ''
  if (base === '') return true
  const stem = base.replace(IMAGE_EXT_RE, '').trim()
  if (stem === '') return true
  if (GENERIC_IMAGE_STEM_RE.test(stem)) return true
  // Pure hex/UUID/timestamp names like `a1b2c3d4-e5f6-...` or `1734912345678`.
  if (/^[0-9a-f_-]{12,}$/i.test(stem)) return true
  return false
}

function cleanAttachmentBaseName(rawName: string | undefined): string {
  if (typeof rawName !== 'string') return ''
  const base = rawName
    .replace(/[\u0000-\u001F\u007F\uFEFF]/g, '')
    .trim()
    .split(/[\\/]/)
    .pop()
    ?.trim() ?? ''
  if (base === '' || !HAS_MEANINGFUL_CHAR_RE.test(base)) return ''
  return base.replace(/\s+/g, ' ')
}

function hasCjk(text: string): boolean {
  return /[\u3400-\u9FFF\uF900-\uFAFF]/.test(text)
}

function titleFromAttachments(
  attachments: readonly SessionTitleAttachment[],
  maxWidth: number,
  locale?: 'zh' | 'en',
): string {
  if (attachments.length === 0) return ''
  const allImages = attachments.every(isImageAttachment)
  const firstName = attachments.map((a) => cleanAttachmentBaseName(a.name)).find(Boolean) ?? ''
  const useEn = locale === 'en' || (locale === undefined && firstName !== '' && !hasCjk(firstName) && !allImages)

  if (allImages) {
    if (attachments.length === 1 && firstName !== '' && !isGenericImageName(firstName)) {
      const stem = firstName.replace(IMAGE_EXT_RE, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim()
      if (stem !== '' && HAS_MEANINGFUL_CHAR_RE.test(stem)) {
        const prefix = locale === 'en' ? 'Image · ' : '图片 · '
        return truncateSmart(`${prefix}${stem}`, maxWidth, true)
      }
    }
    if (attachments.length > 1) {
      return locale === 'en' ? `Images (${attachments.length})` : `图片会话 (${attachments.length})`
    }
    return locale === 'en' ? 'Image chat' : '图片会话'
  }

  if (firstName !== '') {
    const extMatch = /(\.[A-Za-z0-9]{1,8})$/.exec(firstName)
    const ext = extMatch ? extMatch[1]! : ''
    const stem = (ext ? firstName.slice(0, -ext.length) : firstName).replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim()
    const readableName = stem !== '' ? `${stem}${ext}` : firstName
    const isUuidLike = /^[0-9a-f_-]{16,}$/i.test(stem)
    if (!isUuidLike) {
      const prefix = useEn ? 'File · ' : '附件 · '
      const suffix = attachments.length > 1 ? ` (+${attachments.length - 1})` : ''
      const suffixWidth = displayWidthOf(suffix)
      const baseMax = Math.max(12, maxWidth - suffixWidth)
      const baseTitle = truncateSmart(`${prefix}${readableName}`, baseMax, true)
      return baseTitle ? `${baseTitle}${suffix}` : ''
    }
  }

  if (attachments.length > 1) {
    return locale === 'en' ? `Files (${attachments.length})` : `附件会话 (${attachments.length})`
  }
  return locale === 'en' ? 'File attachment' : '附件会话'
}

// ── Public API ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Derive a concise, clean session title from a raw user prompt (and optional attachments).
 * Returns `opts.fallback ?? ''` when neither text nor attachments carry usable content.
 */
export function deriveSessionTitle(text: string, opts: DeriveSessionTitleOptions = {}): string {
  const maxWidth = typeof opts.maxWidth === 'number' && Number.isFinite(opts.maxWidth) && opts.maxWidth >= 8
    ? Math.trunc(opts.maxWidth)
    : DEFAULT_SESSION_TITLE_MAX_WIDTH
  const fromModel = opts.fromModel === true

  const cleaned = stripTitleNoise(text, { fromModel })
  if (cleaned !== '') {
    const lines = cleaned.split('\n').filter(Boolean)
    let chosenLine = lines[0] ?? ''
    if (lines.length > 1 && (TRIVIAL_GREETING_RE.test(chosenLine) || FILLER_LEADIN_LINE_RE.test(chosenLine))) {
      chosenLine = lines.slice(1).find((l) => !TRIVIAL_GREETING_RE.test(l) && !FILLER_LEADIN_LINE_RE.test(l)) ?? lines[1]!
    }
    const sentences = splitSentences(chosenLine)
    let chosenSentence = sentences[0] ?? chosenLine
    if (sentences.length > 1 && TRIVIAL_GREETING_RE.test(chosenSentence)) {
      chosenSentence = sentences.slice(1).find((s) => !TRIVIAL_GREETING_RE.test(s)) ?? sentences[1]!
    } else if (TRIVIAL_GREETING_RE.test(chosenSentence) && lines.length > 1) {
      const nextLine = lines.slice(1).find((l) => !TRIVIAL_GREETING_RE.test(l))
      if (nextLine) {
        const nextSentences = splitSentences(nextLine)
        chosenSentence = nextSentences[0] ?? nextLine
      }
    }

    const result = truncateSmart(chosenSentence, maxWidth, fromModel)
    if (result !== '' && !isUntitledPlaceholder(result)) {
      return result
    }
  }

  if (opts.attachments && opts.attachments.length > 0) {
    const attTitle = titleFromAttachments(opts.attachments, maxWidth, opts.locale)
    if (attTitle !== '') return attTitle
  }

  return opts.fallback ?? ''
}

/**
 * Clean and bound a model-proposed or engine-emitted session title.
 * Returns `undefined` when the raw title is empty, a placeholder (`(untitled)`, `New session`),
 * or consists purely of stripped context/noise.
 */
export function cleanSessionTitle(raw: unknown, opts: CleanSessionTitleOptions = {}): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (isUntitledPlaceholder(raw)) return undefined
  const distilled = deriveSessionTitle(raw, {
    maxWidth: opts.maxWidth ?? DEFAULT_SESSION_TITLE_MAX_WIDTH,
    fromModel: opts.fromModel ?? true,
  })
  if (distilled === '' || isUntitledPlaceholder(distilled)) return undefined
  return distilled
}
