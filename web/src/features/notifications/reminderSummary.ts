/**
 * Clean Markdown & [[wikilink]] formatting helpers for all reminder/notification summaries
 * (Web/Phone arrival box, Notification Center list, macOS Menu Bar alert & popover,
 * Settings > Notifications history, and OS native notification copy).
 *
 * Reuses `wikilinks.ts` directly (never duplicating path validation or tokenization) and stays
 * pure TS with zero React/DOM dependencies so it is directly unit-tested under `node --test`.
 */
import {
  docPathFromHref,
  normalizeDocTarget,
  normalizeSessionTarget,
  normalizeWorkerTarget,
  sessionIdFromHref,
  splitPlainTextTokens,
  stripWikilinksForPreview,
  workerSessionFromHref,
} from '../chat/wikilinks.ts'

const WIKILINK_ANY_RE = /\[\[([^\]|\uFF5C\n]+?)(?:\\?[|\uFF5C]([^\]\n]+?))?\]\]/g
const INTERNAL_MD_LINK_RE = /\[([^\]\n]+)\]\((#\/docs\/[^)\s]+|aa-doc:[^)\s]+|(?:#\/worker-session\/|aa-worker:|worker:)[^)\s]+|(?:#\/session\/|aa-session:|session:)[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g
const PLACEHOLDER_RE = /\uE000WL(\d+)\uE001/g

function defaultDocTitle(docPath: string): string {
  const seg = docPath.split('/').filter(Boolean).pop() ?? docPath
  return seg.replace(/\.md$/i, '')
}

/** Strip Markdown formatting symbols from ordinary prose while preserving identifiers like `snake_case_v2`. */
function stripMarkdownText(input: string): string {
  let s = input
  // 1. Strip fenced code block markers & inline code backticks (keeping readable code text inside)
  s = s.replace(/```[A-Za-z0-9_+-]*[ \t]*\n?/g, ' ')
  s = s.replace(/`+([^`\n]+?)`+/g, '$1')
  // 2. Unwrap Markdown images `![alt](url)` -> `alt`
  s = s.replace(/!\[([^\]]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
  // 3. Unwrap standard Markdown links `[label](url)` -> `label` (supports 1 level of balanced parens)
  s = s.replace(/\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
  // 4. Unwrap reference-style links `[label][ref]` -> `label`
  s = s.replace(/\[([^\]\n]+)\]\[[^\]\n]*\]/g, '$1')
  // 5. Strip line-level Markdown block prefixes (headings, quotes, rules, task lists, bullets, numbered lists, table dividers)
  s = s.replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, '')
  s = s.replace(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*$/gm, '')
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
  s = s.replace(/[ \t]+#{1,6}[ \t]*$/gm, '')
  s = s.replace(/^[ \t]{0,3}(?:>[ \t]?)+/gm, '')
  s = s.replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, '')
  s = s.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '')
  // 6. Unwrap inline emphasis & strikethrough (2 passes handle nested `***bold italic***` or `**~~text~~**`)
  for (let pass = 0; pass < 2; pass++) {
    s = s.replace(/(\*\*|__)([^\n]+?)\1/g, '$2')
    s = s.replace(/~~([^\n]+?)~~/g, '$1')
    s = s.replace(/(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g, '$1')
    s = s.replace(/(?<![A-Za-z0-9_])_(?!\s)([^_\n]+?)(?<!\s)_(?![A-Za-z0-9_])/g, '$1')
  }
  // 7. Clean any remaining non-clickable/malformed `[[target|label]]` so raw brackets & pipes never leak
  s = s.replace(WIKILINK_ANY_RE, (_full, target: string, label?: string) => (label ?? target).trim())
  // 8. Remove dangling unclosed bold/strike/code markers left by upstream truncation
  s = s.replace(/\*\*|~~|`/g, '')
  // 9. Unescape common Markdown backslash escapes
  s = s.replace(/\\([*_~`#[\]|\\])/g, '$1')
  // 10. Collapse whitespace cleanly for compact notification summaries
  return s.replace(/\s+/g, ' ').trim()
}

function cleanWikilinkLabel(rawLabel: string | undefined, fallback: string): string {
  const cleaned = rawLabel ? stripMarkdownText(rawLabel).replace(/[[\]|]/g, '').trim() : ''
  return cleaned || fallback
}

/**
 * Strip Markdown syntax while converting internal doc/worker links and preserving valid `[[...]]`
 * wikilinks intact (so paths with underscores/dots are never mangled and links remain clickable).
 */
function cleanMarkdownKeepingWikilinks(raw: string): string {
  if (!raw) return ''
  // Unwrap code fences/backticks first so even backtick-wrapped `[[path|title]]` turns into a clean title/link.
  let s = raw.replace(/```[A-Za-z0-9_+-]*[ \t]*\n?/g, ' ').replace(/`+([^`\n]+?)`+/g, '$1')

  // Convert internal Markdown doc/worker links `[label](#/docs/path)` / `[label](aa-doc:path)` to canonical wikilinks
  // before general Markdown link stripping so they stay clickable too.
  if (s.includes('](')) {
    s = s.replace(INTERNAL_MD_LINK_RE, (full, rawLabel: string, dest: string) => {
      const workerId = workerSessionFromHref(dest) ?? normalizeWorkerTarget(dest)
      if (workerId !== undefined) {
        const label = cleanWikilinkLabel(rawLabel, '查看工作过程')
        return `[[worker:${workerId}|${label}]]`
      }
      const sessionId = sessionIdFromHref(dest) ?? normalizeSessionTarget(dest)
      if (sessionId !== undefined) {
        const label = cleanWikilinkLabel(rawLabel, '查看执行会话')
        return `[[session:${sessionId}|${label}]]`
      }
      const docPath = docPathFromHref(dest)
      if (docPath !== undefined) {
        const label = cleanWikilinkLabel(rawLabel, defaultDocTitle(docPath))
        return `[[${docPath}|${label}]]`
      }
      return full
    })
  }

  // Mask valid `[[...]]` tokens with private-use placeholders so Markdown stripping never touches doc paths.
  const saved: string[] = []
  if (s.includes('[[')) {
    s = s.replace(WIKILINK_ANY_RE, (full, rawTarget: string, rawLabel?: string) => {
      const workerId = normalizeWorkerTarget(rawTarget)
      if (workerId !== undefined) {
        const label = cleanWikilinkLabel(rawLabel, '查看工作过程')
        const idx = saved.push(`[[worker:${workerId}|${label}]]`) - 1
        return `\uE000WL${idx}\uE001`
      }
      const sessionId = normalizeSessionTarget(rawTarget)
      if (sessionId !== undefined) {
        const label = cleanWikilinkLabel(rawLabel, '查看执行会话')
        const idx = saved.push(`[[session:${sessionId}|${label}]]`) - 1
        return `\uE000WL${idx}\uE001`
      }
      const docPath = normalizeDocTarget(rawTarget)
      if (docPath !== undefined) {
        const label = cleanWikilinkLabel(rawLabel, defaultDocTitle(docPath))
        const idx = saved.push(`[[${docPath}|${label}]]`) - 1
        return `\uE000WL${idx}\uE001`
      }
      return full
    })
  }

  const stripped = stripMarkdownText(s)
  if (saved.length === 0) return stripped
  return stripped.replace(PLACEHOLDER_RE, (_m, idxStr: string) => saved[Number(idxStr)] ?? '')
}

/**
 * Truncate cleaned rich text by visible character count (label length, not raw path length) so truncation
 * never chops a `[[path|title]]` token in half and leaves broken brackets behind.
 */
function truncateRichByVisibleLength(richText: string, maxVisible: number): string {
  if (!richText || maxVisible <= 0) return ''
  const tokens = splitPlainTextTokens(richText)
  let out = ''
  let used = 0
  for (const tok of tokens) {
    if (used >= maxVisible) break
    const remaining = maxVisible - used
    if (tok.kind === 'text') {
      if (tok.value.length <= remaining) {
        out += tok.value
        used += tok.value.length
      } else {
        out += tok.value.slice(0, remaining)
        used = maxVisible
        break
      }
    } else if (tok.kind === 'url') {
      if (tok.label.length <= remaining) {
        out += tok.label
        used += tok.label.length
      } else {
        out += tok.label.slice(0, remaining)
        used = maxVisible
        break
      }
    } else if (tok.kind === 'doc') {
      if (tok.label.length <= remaining) {
        out += `[[${tok.path}|${tok.label}]]`
        used += tok.label.length
      } else {
        const cut = tok.label.slice(0, remaining).trimEnd()
        if (cut) out += `[[${tok.path}|${cut}]]`
        used = maxVisible
        break
      }
    } else if (tok.kind === 'session') {
      if (tok.label.length <= remaining) {
        out += `[[session:${tok.sessionId}|${tok.label}]]`
        used += tok.label.length
      } else {
        const cut = tok.label.slice(0, remaining).trimEnd()
        if (cut) out += `[[session:${tok.sessionId}|${cut}]]`
        used = maxVisible
        break
      }
    } else {
      if (tok.label.length <= remaining) {
        out += `[[worker:${tok.sessionId}|${tok.label}]]`
        used += tok.label.length
      } else {
        const cut = tok.label.slice(0, remaining).trimEnd()
        if (cut) out += `[[worker:${tok.sessionId}|${cut}]]`
        used = maxVisible
        break
      }
    }
  }
  return out.trim()
}

export interface FormattedReminderSummary {
  /** Clean plain display text (all Markdown & wikilink syntax resolved to human-readable titles). */
  plain: string
  /** Cleaned text retaining canonical `[[path|title]]` tokens when clickable doc/worker links exist. */
  rich?: string
}

/** Format a reminder title or summary into clean plain text plus optional rich text preserving clickable wikilinks. */
export function formatReminderSummary(raw: string | undefined | null, maxVisible = 240): FormattedReminderSummary {
  if (!raw) return { plain: '' }
  const cleaned = cleanMarkdownKeepingWikilinks(raw)
  if (!cleaned) return { plain: '' }
  const truncatedRich = truncateRichByVisibleLength(cleaned, maxVisible)
  const plain = stripWikilinksForPreview(truncatedRich).replace(/\s+/g, ' ').trim()
  const hasRichLinks = truncatedRich !== plain && truncatedRich.includes('[[')
  return hasRichLinks ? { plain, rich: truncatedRich } : { plain }
}

/** Format a reminder title or summary as clean plain text (zero Markdown / wikilink syntax). */
export function formatReminderPlainText(raw: string | undefined | null, maxVisible = 240): string {
  return formatReminderSummary(raw, maxVisible).plain
}

/** Format a reminder title or summary for `<PlainTextWithLinks />` (clean text with clickable wikilinks preserved). */
export function formatReminderRichText(raw: string | undefined | null, maxVisible = 240): string {
  const res = formatReminderSummary(raw, maxVisible)
  return res.rich ?? res.plain
}

export interface TrayInlinePart {
  /** Visible text segment (plain prose or readable doc title). */
  t: string
  /** Optional internal `#/docs/...` hash when this segment is a clickable document wikilink. */
  h?: string
}

/** Serialize rich reminder text into minimal inline parts for the sandboxed macOS menu bar window. */
export function serializeSummaryParts(richText: string | undefined): TrayInlinePart[] | undefined {
  if (!richText || !richText.includes('[[')) return undefined
  const tokens = splitPlainTextTokens(richText)
  if (!tokens.some((tok) => tok.kind === 'doc')) return undefined
  const parts: TrayInlinePart[] = []
  for (const tok of tokens) {
    if (parts.length >= 16) break
    if (tok.kind === 'doc') {
      const hash = '#/docs/' + tok.path.split('/').map((s) => encodeURIComponent(s)).join('/')
      parts.push({ t: tok.label, h: hash })
    } else {
      const text = tok.kind === 'text' ? tok.value : tok.label
      if (!text) continue
      const prev = parts[parts.length - 1]
      if (prev && !prev.h) prev.t += text
      else parts.push({ t: text })
    }
  }
  return parts.some((p) => Boolean(p.h)) ? parts : undefined
}
