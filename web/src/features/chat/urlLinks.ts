/**
 * URL recognition and CJK-safe bare-URL normalization for chat transcripts.
 *
 * Ensures bare HTTP(S) URLs in plain user messages are clickable and bare HTTP(S) URLs adjacent
 * to CJK text/punctuation in Markdown are not corrupted by GFM's ASCII-only autolink boundary.
 */

export type TextUrlSegment =
  | { kind: 'text'; value: string }
  | { kind: 'url'; href: string; label: string }

// CJK ideographs, kana, hangul, full-width forms, and CJK punctuation that should terminate bare URLs in prose.
const CJK_OR_FULLWIDTH_RE = /[\u2014-\u2027\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/
const BARE_URL_RE = /https?:\/\/[^\s<>"'`\u2014-\u2027\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]+/gi
const TRAILING_PUNCT = /[.,;:!?'"]+$/

function countChar(s: string, ch: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) if (s[i] === ch) n++
  return n
}

/** Trim trailing sentence punctuation and unbalanced closing brackets/parens from a raw URL token. */
export function trimBareUrlToken(raw: string): { url: string; trailing: string } {
  let url = raw
  while (url.length > 0) {
    const punct = TRAILING_PUNCT.exec(url)
    if (punct) {
      url = url.slice(0, -punct[0].length)
      continue
    }
    const last = url[url.length - 1]
    if (last === ')' && countChar(url, ')') > countChar(url, '(')) {
      url = url.slice(0, -1)
      continue
    }
    if (last === ']' && countChar(url, ']') > countChar(url, '[')) {
      url = url.slice(0, -1)
      continue
    }
    if (last === '}' && countChar(url, '}') > countChar(url, '{')) {
      url = url.slice(0, -1)
      continue
    }
    break
  }
  return { url, trailing: raw.slice(url.length) }
}

function validHttpUrl(candidate: string): string | undefined {
  try {
    const parsed = new URL(candidate)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
      return parsed.href
    }
  } catch { /* ignore invalid URLs */ }
  return undefined
}

/** Split plain text (such as user bubbles) into literal text runs and clickable HTTP(S) URL segments. */
export function splitTextUrls(text: string): TextUrlSegment[] {
  if (!text || !/https?:\/\//i.test(text)) return [{ kind: 'text', value: text }]
  const segments: TextUrlSegment[] = []
  let lastIndex = 0
  BARE_URL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BARE_URL_RE.exec(text)) !== null) {
    const raw = match[0]
    const start = match.index
    const { url } = trimBareUrlToken(raw)
    const href = url ? validHttpUrl(url) : undefined
    if (!href) continue
    if (start > lastIndex) segments.push({ kind: 'text', value: text.slice(lastIndex, start) })
    segments.push({ kind: 'url', href, label: url })
    lastIndex = start + url.length
  }
  if (lastIndex === 0) return [{ kind: 'text', value: text }]
  if (lastIndex < text.length) segments.push({ kind: 'text', value: text.slice(lastIndex) })
  return segments
}

// Single-pass tokenizer over non-code Markdown spans: skip existing links/images, angle autolinks, and link defs.
const MD_URL_TOKEN_RE = /(!?\[(?:[^\]\\]|\\.)*\]\((?:<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\))|(<https?:\/\/[^>\s]+>)|(^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S+)|(https?:\/\/[^\s<>"'`\u2014-\u2027\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]+)/gim

/**
 * Wrap bare HTTP(S) URLs adjacent to CJK/full-width text or punctuation in `<url>` autolinks
 * outside code fences, inline code, and existing Markdown links, so GFM never glues CJK text onto the URL.
 */
export function normalizeMarkdownBareUrls(text: string): string {
  if (!text || !/https?:\/\//i.test(text) || !CJK_OR_FULLWIDTH_RE.test(text)) return text
  const fenceParts = text.split(/(```[\s\S]*?```)/g)
  return fenceParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part
      const inlineParts = part.split(/(`[^`\n]+`)/g)
      return inlineParts
        .map((seg, i) => {
          if (i % 2 === 1 || !/https?:\/\//i.test(seg)) return seg
          MD_URL_TOKEN_RE.lastIndex = 0
          return seg.replace(MD_URL_TOKEN_RE, (full, mdLink, angleLink, refDef, bareUrl, offset: number, src: string) => {
            if (mdLink || angleLink || refDef || !bareUrl) return full
            const { url, trailing } = trimBareUrlToken(bareUrl)
            if (!url || !validHttpUrl(url)) return full
            const prevChar = offset > 0 ? src[offset - 1]! : ''
            const nextChar = offset + bareUrl.length < src.length ? src[offset + bareUrl.length]! : ''
            // Only rewrite when CJK/full-width characters touch the URL (where GFM's ASCII autolink boundary fails).
            if (!CJK_OR_FULLWIDTH_RE.test(prevChar) && !CJK_OR_FULLWIDTH_RE.test(nextChar)) {
              return full
            }
            return `<${url}>${trailing}`
          })
        })
        .join('')
    })
    .join('')
}

const VALID_PLUGIN_SCHEME_URI_RE = /^(?:paper|worktree):\/\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:#[A-Za-z0-9._=&,-]{1,120})?$/
const MD_PLUGIN_URI_TOKEN_RE = /(!?\[(?:[^\]\\]|\\.)*\]\((?:<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\))|(^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S+)|(<(?:paper|worktree):\/\/[^>\s]+>)|(`[^`\n]+`)|((?:paper|worktree):\/\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:#[A-Za-z0-9._=&,-]{1,120})?)/gim

function cleanTrailingPluginUriPunct(rawUri: string): { uri: string; trailing: string } {
  let uri = rawUri
  while (uri.length > 0 && /[.,;:!?-]$/.test(uri) && !/#(?:p|page)=\d+$/.test(uri)) {
    if (uri.endsWith('-') && !/\.$/.test(uri)) break
    uri = uri.slice(0, -1)
  }
  return { uri, trailing: rawUri.slice(uri.length) }
}

/**
 * Turn backtick-wrapped `` `paper://<id>#p=<page>` `` citations, `<paper://...>` autolinks, and bare `paper://...` /
 * `worktree://...` URIs outside fenced code blocks and existing Markdown links into clickable Markdown links.
 * Instructional placeholders like `` `paper://<paperId>#p=<page>` `` stay literal `<code>` spans.
 */
export function normalizeMarkdownPluginLinks(text: string): string {
  if (!text || (!text.includes('paper://') && !text.includes('worktree://'))) return text
  const fenceParts = text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g)
  return fenceParts
    .map((part, idx) => {
      if (idx % 2 === 1 || (!part.includes('paper://') && !part.includes('worktree://'))) return part
      MD_PLUGIN_URI_TOKEN_RE.lastIndex = 0
      return part.replace(
        MD_PLUGIN_URI_TOKEN_RE,
        (full, mdLink, refDef, angleUri, codeSpan, bareUri, offset: number, src: string) => {
          if (mdLink || refDef) return full
          if (angleUri) {
            const inner = angleUri.slice(1, -1).trim()
            return VALID_PLUGIN_SCHEME_URI_RE.test(inner) ? `[${inner}](${inner})` : full
          }
          if (codeSpan) {
            const inner = codeSpan.slice(1, -1).trim()
            return VALID_PLUGIN_SCHEME_URI_RE.test(inner) ? `[${codeSpan}](${inner})` : full
          }
          if (bareUri) {
            const prevChar = offset > 0 ? src[offset - 1]! : ''
            if (/[A-Za-z0-9+/=._-]/.test(prevChar)) return full
            const { uri, trailing } = cleanTrailingPluginUriPunct(bareUri)
            return VALID_PLUGIN_SCHEME_URI_RE.test(uri) ? `[${uri}](${uri})${trailing}` : full
          }
          return full
        },
      )
    })
    .join('')
}
