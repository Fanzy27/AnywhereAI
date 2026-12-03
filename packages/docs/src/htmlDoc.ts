// Pure HTML document & Vault image asset helpers shared across packages/docs, server/core, node, and web.
// Own work. No React, no DOM, no filesystem dependencies.

const HTML_EXT_RE = /\.html?$/i

export const IMAGE_ASSET_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
}

export const IMAGE_ASSET_EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'image/svg+xml': '.svg',
}

/** True when a Vault document path represents an HTML document (`.html` or `.htm`). */
export function isHtmlDocPath(path: string | undefined): boolean {
  return typeof path === 'string' && HTML_EXT_RE.test(path.trim())
}

/** Lowercase file extension (including leading dot) of a path, or empty string. */
export function pathExtOf(path: string | undefined): string {
  if (!path) return ''
  const clean = path.split(/[?#]/, 1)[0] ?? ''
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const base = slash >= 0 ? clean.slice(slash + 1) : clean
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

/** Image MIME type for a supported Vault image asset path, or undefined if not a supported image extension. */
export function imageMimeFromPath(path: string | undefined): string | undefined {
  const ext = pathExtOf(path)
  return ext ? IMAGE_ASSET_MIME_BY_EXT[ext] : undefined
}

/** True when a path has a supported Vault image extension. */
export function isImageAssetPath(path: string | undefined): boolean {
  return imageMimeFromPath(path) !== undefined
}

/** Map a logical Vault document path to its relative on-disk filename inside the Vault root. */
export function vaultDiskPathOf(docPath: string): string {
  if (
    docPath === 'AGENTS.md' ||
    docPath.endsWith('/AGENTS.md') ||
    docPath === '_module.md' ||
    docPath.endsWith('/_module.md') ||
    isHtmlDocPath(docPath)
  ) {
    return docPath
  }
  return `${docPath}.md`
}

const ENTITY_MAP: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  middot: '·',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
}

export function decodeBasicHtmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, ent: string) => {
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = Number.parseInt(ent.slice(2), 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (ent.startsWith('#')) {
      const cp = Number.parseInt(ent.slice(1), 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    return ENTITY_MAP[ent.toLowerCase()] ?? full
  })
}

function escapeHtmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function stripHtmlCommentsAndNonContent(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\s*(script|style|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<\s*(script|style|noscript|template)\b[^>]*>[\s\S]*$/gi, ' ')
}

/** Strip `<style>`, `<script>`, comments, and HTML tags to produce clean plain text for search & summaries. */
export function stripHtmlToText(html: string | undefined): string {
  if (!html) return ''
  const noBlocks = stripHtmlCommentsAndNonContent(html)
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return decodeBasicHtmlEntities(noBlocks)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Extract a human-readable title from an HTML document (`<title>`, then `<h1>`, then filename without `.html`). */
export function extractHtmlTitle(html: string | undefined, fallbackPath: string): string {
  if (html) {
    const cleaned = stripHtmlCommentsAndNonContent(html)
    const titleM = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(cleaned)
    const fromTitle = titleM ? decodeBasicHtmlEntities(titleM[1]!.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : ''
    if (fromTitle) return fromTitle
    const h1M = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(cleaned)
    const fromH1 = h1M ? decodeBasicHtmlEntities(h1M[1]!.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : ''
    if (fromH1) return fromH1
  }
  const base = fallbackPath.split('/').pop() ?? fallbackPath
  return base.replace(HTML_EXT_RE, '') || base
}

/** Replace the first regex match in HTML that occurs outside `<!-- ... -->` comments and `<script|style|noscript|template>` blocks. */
function replaceFirstOutsideComments(html: string, re: RegExp, replacer: (match: string) => string): string | null {
  const skipRe = /<!--[\s\S]*?-->|<\s*(script|style|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi
  let last = 0
  let m: RegExpExecArray | null
  while ((m = skipRe.exec(html)) !== null) {
    const seg = html.slice(last, m.index)
    const hit = re.exec(seg)
    if (hit) {
      const start = last + hit.index
      return html.slice(0, start) + replacer(hit[0]) + html.slice(start + hit[0].length)
    }
    last = m.index + m[0].length
  }
  const tail = html.slice(last)
  const hit = re.exec(tail)
  if (hit) {
    const start = last + hit.index
    return html.slice(0, start) + replacer(hit[0]) + html.slice(start + hit[0].length)
  }
  return null
}

/** Update (or insert) `<title>...</title>` in an HTML document when renaming it. */
export function replaceHtmlTitle(html: string, title: string): string {
  const safe = escapeHtmlText(title.trim())
  if (!safe) return html
  const byTitle = replaceFirstOutsideComments(html, /<title\b[^>]*>[\s\S]*?<\/title>/i, () => `<title>${safe}</title>`)
  if (byTitle !== null) return byTitle
  const byHead = replaceFirstOutsideComments(html, /<head\b[^>]*>/i, (m) => `${m}\n<title>${safe}</title>`)
  if (byHead !== null) return byHead
  const byHtml = replaceFirstOutsideComments(html, /<html\b[^>]*>/i, (m) => `${m}\n<head><title>${safe}</title></head>`)
  if (byHtml !== null) return byHtml
  return html
}

export interface HtmlHeading {
  level: 2 | 3 | 4
  text: string
  id?: string
}

/** Extract `<h2>`–`<h4>` headings (and optional `id` attributes) from an HTML document for outlines and summaries. */
export function extractHtmlHeadings(html: string | undefined, max = 60): HtmlHeading[] {
  if (!html) return []
  const cleaned = stripHtmlCommentsAndNonContent(html)
  const out: HtmlHeading[] = []
  const re = /<h([2-4])\b([^>]*)>([\s\S]*?)<\/h\1>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(cleaned)) !== null && out.length < max) {
    const level = Number(m[1]) as 2 | 3 | 4
    const attrs = m[2] ?? ''
    const idM = /(?:^|[\s/])id\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(attrs)
    const rawId = (idM?.[1] ?? idM?.[2] ?? idM?.[3] ?? '').trim()
    const id = rawId ? decodeBasicHtmlEntities(rawId).trim() || undefined : undefined
    const text = decodeBasicHtmlEntities((m[3] ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    if (text) out.push(id ? { level, text, id } : { level, text })
  }
  return out
}

/** True when an HTML document contains `<script>` tags, inline `on*=` event handlers, `javascript:` URLs, or `<iframe srcdoc>`. */
export function htmlHasScripts(html: string | undefined): boolean {
  if (!html) return false
  const noComments = html.replace(/<!--[\s\S]*?-->/g, '')
  return (
    /<\s*script\b/i.test(noComments) ||
    /<[a-z][^>]*[\s/]on[a-z]+\s*=/i.test(noComments) ||
    /<[a-z][^>]*[\s/](?:href|src|action|formaction|xlink:href)\s*=\s*(?:"\s*(?:javascript|vbscript)\s*:|'\s*(?:javascript|vbscript)\s*:|(?:javascript|vbscript)\s*:)/i.test(noComments) ||
    /<\s*iframe\b[^>]*[\s/]srcdoc\s*=/i.test(noComments)
  )
}
