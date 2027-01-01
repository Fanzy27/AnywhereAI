/**
 * Pure media & HTML document helpers for the Docs page (no React, no DOM, no network).
 * Shared by markdown.tsx, liveEdit.ts, HtmlDocView.tsx, docAssets.ts, and scripts/ tests.
 */
export {
  extractHtmlHeadings,
  extractHtmlTitle,
  htmlHasScripts,
  imageMimeFromPath,
  isHtmlDocPath,
  isImageAssetPath,
  replaceHtmlTitle,
  stripHtmlToText,
} from '../../../packages/docs/src/htmlDoc.ts'
import { decodeBasicHtmlEntities, isImageAssetPath } from '../../../packages/docs/src/htmlDoc.ts'

export interface ParsedObsidianImageSpec {
  target: string
  alias?: string
  width?: number
  height?: number
}

export interface ParsedImageRef {
  src: string
  alt: string
  title?: string
  width?: number
  height?: number
  wikilink: boolean
}

export type ImageSource =
  | { kind: 'attachment'; id: string; ref: string }
  | { kind: 'vault'; path: string; fromDoc?: string }
  | { kind: 'external'; url: string }
  | { kind: 'data'; url: string }
  | { kind: 'invalid'; reason: string }

const SIZE_RE = /^(\d{2,4})(?:x(\d{2,4}))?$/i
const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/=\s]+$/i
const SAFE_INLINE_IMG_DATA_RE = /^data:image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[a-z0-9+/=\s]+$/i
const ATTACHMENT_PATH_RE = /^\/api\/v1\/attachments\/([^/?#]+)(?:\?[^#]*)?(?:#.*)?$/i
const DOC_ASSET_PREFIX = '/api/v1/docs/assets/'

function clampDim(n: number): number | undefined {
  if (!Number.isFinite(n) || n < 16) return undefined
  return Math.min(4096, Math.round(n))
}

function parseSizeToken(token: string): { width?: number; height?: number } | null {
  const m = SIZE_RE.exec(token.trim())
  if (!m) return null
  const width = clampDim(Number(m[1]))
  const height = m[2] ? clampDim(Number(m[2])) : undefined
  if (!width) return null
  return height ? { width, height } : { width }
}

/**
 * Parse Obsidian image wikilink inner text (`![[<raw>]]`):
 *   - `notes/assets/pic.png`
 *   - `notes/assets/pic.png|500`
 *   - `notes/assets/pic.png|500x300`
 *   - `notes/assets/pic.png|Caption`
 *   - `notes/assets/pic.png|Caption|600`
 *   - `notes/assets/pic.png|Caption|600x400`
 *   - `notes/assets/pic.png\|600` (escaped pipe in GFM tables)
 */
export function parseObsidianImageSpec(raw: string): ParsedObsidianImageSpec {
  const parts = raw.split(/\\?\|/).map((p) => p.trim())
  const target = (parts[0] ?? '').replace(/#.*$/, '').trim()
  if (parts.length === 1) return { target }

  let width: number | undefined
  let height: number | undefined
  const rest = parts.slice(1).filter(Boolean)
  if (rest.length > 0) {
    const lastSize = parseSizeToken(rest[rest.length - 1]!)
    if (lastSize) {
      width = lastSize.width
      height = lastSize.height
      rest.pop()
    }
  }
  const alias = rest.join(' | ').trim() || undefined
  return {
    target,
    ...(alias ? { alias } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  }
}

/**
 * Parse Obsidian-style size hint in Markdown image alt text (`![Caption|600](src)` or `![|400x300](src)`).
 */
export function parseAltSizeHint(rawAlt: string): { alt: string; width?: number; height?: number } {
  const idx = rawAlt.lastIndexOf('|')
  if (idx < 0) return { alt: rawAlt.trim() }
  const size = parseSizeToken(rawAlt.slice(idx + 1))
  if (!size) return { alt: rawAlt.trim() }
  const left = rawAlt.slice(0, idx).replace(/\\$/, '').trim()
  return {
    alt: left,
    ...(size.width !== undefined ? { width: size.width } : {}),
    ...(size.height !== undefined ? { height: size.height } : {}),
  }
}

/**
 * Parse standard Markdown image destination (`dest`, `<dest with spaces>`, `dest "title"`, `dest 'title'`).
 */
export function parseMdImageTarget(rawDest: string): { src: string; title?: string } {
  const s = rawDest.trim()
  if (!s) return { src: '' }
  if (s.startsWith('<')) {
    const close = s.indexOf('>')
    if (close > 1) {
      const src = s.slice(1, close).trim()
      const after = s.slice(close + 1).trim()
      const tm = /^(?:"([^"]*)"|'([^']*)')$/.exec(after)
      const title = tm ? (tm[1] ?? tm[2] ?? '').trim() : undefined
      return title ? { src, title } : { src }
    }
  }
  const withTitle = /^(.+?)\s+(?:"([^"]*)"|'([^']*)')$/.exec(s)
  if (withTitle) {
    const src = withTitle[1]!.trim()
    const title = (withTitle[2] ?? withTitle[3] ?? '').trim()
    return title ? { src, title } : { src }
  }
  return { src: s }
}

const STANDALONE_WIKI_EMBED_RE = /^\s*!\[\[([^\]\n]+)\]\]\s*$/

/** Parse a standalone `![alt](dest)` line supporting `<dest with parens>`, balanced parens in filenames, and quoted titles with parens. */
function parseStandaloneMdImage(line: string): { rawAlt: string; rawDest: string } | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('![') || trimmed.startsWith('![[') || !trimmed.endsWith(')')) return null
  const closeBracket = trimmed.indexOf('](')
  if (closeBracket < 2) return null
  const rawAlt = trimmed.slice(2, closeBracket)
  if (rawAlt.includes(']') || rawAlt.includes('\n')) return null

  const inner = trimmed.slice(closeBracket + 2, -1)
  if (!inner || inner.includes('\n')) return null
  // Verify balanced parentheses outside quotes and angle-bracketed destinations so `![a](x.png) text ![b](y.png)` is NOT misparsed.
  let depth = 0
  let inAngle = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (quote) {
      if (ch === '\\' && i + 1 < inner.length) { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (inAngle) {
      if (ch === '>') inAngle = false
      continue
    }
    if (ch === '<' && i === 0) { inAngle = true; continue }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth < 0) return null
    }
  }
  if (depth !== 0 || inAngle || quote !== null) return null
  return { rawAlt, rawDest: inner }
}

/** Parse a single Markdown line as a standalone image block, or return null if it is not a standalone image. */
export function parseStandaloneImageLine(line: string): ParsedImageRef | null {
  const md = parseStandaloneMdImage(line)
  if (md) {
    const { alt, width, height } = parseAltSizeHint(md.rawAlt)
    const { src, title } = parseMdImageTarget(md.rawDest)
    if (!src) return null
    // Let non-image multimodal embeds (pdf/csv/html/audio/video) be handled by parseStandaloneEmbedLine.
    if (classifyDocsEmbedKind(src) !== null) return null
    return {
      src,
      alt,
      ...(title ? { title } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      wikilink: false,
    }
  }
  const wiki = STANDALONE_WIKI_EMBED_RE.exec(line)
  if (wiki) {
    const spec = parseObsidianImageSpec(wiki[1] ?? '')
    if (!spec.target || !isImageAssetPath(spec.target)) return null
    return {
      src: spec.target,
      alt: spec.alias ?? '',
      ...(spec.width !== undefined ? { width: spec.width } : {}),
      ...(spec.height !== undefined ? { height: spec.height } : {}),
      wikilink: true,
    }
  }
  return null
}

export type DocsEmbedKind = 'html' | 'pdf' | 'csv' | 'audio' | 'video'

export interface ParsedEmbedRef {
  src: string
  alt: string
  kind: DocsEmbedKind
  width?: number
  height?: number
  wikilink: boolean
}

const EMBED_EXT_KIND: Readonly<Record<string, DocsEmbedKind>> = {
  '.html': 'html',
  '.htm': 'html',
  '.pdf': 'pdf',
  '.csv': 'csv',
  '.tsv': 'csv',
  '.mp4': 'video',
  '.webm': 'video',
  '.mov': 'video',
  '.m4v': 'video',
  '.ogv': 'video',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.m4a': 'audio',
  '.ogg': 'audio',
  '.aac': 'audio',
  '.flac': 'audio',
}

const MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.html': 'text/html',
  '.htm': 'text/html',
}

function extOfEmbedPath(path: string | undefined): string {
  if (!path) return ''
  const clean = path.trim().split(/[?#]/, 1)[0] ?? ''
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const base = slash >= 0 ? clean.slice(slash + 1) : clean
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

/** Classify a path into a supported Docs multimodal embed kind (`html` / `pdf` / `csv` / `audio` / `video`), or null. */
export function classifyDocsEmbedKind(path: string | undefined): DocsEmbedKind | null {
  const ext = extOfEmbedPath(path)
  return ext ? (EMBED_EXT_KIND[ext] ?? null) : null
}

/** Resolve MIME type for an embedded Docs asset path. */
export function mediaMimeFromPath(path: string): string {
  const ext = extOfEmbedPath(path)
  return (ext && MEDIA_MIME_BY_EXT[ext]) || 'application/octet-stream'
}

/**
 * Parse a standalone multimodal embed line (`![[report.html]]`, `![[paper.pdf|600]]`,
 * `![[metrics.csv]]`, `![[demo.mp4]]`, `![[voice.m4a]]`, or standard `![alt](file.pdf)`).
 */
export function parseStandaloneEmbedLine(line: string): ParsedEmbedRef | null {
  const wiki = STANDALONE_WIKI_EMBED_RE.exec(line)
  if (wiki) {
    const spec = parseObsidianImageSpec(wiki[1] ?? '')
    if (!spec.target) return null
    const kind = classifyDocsEmbedKind(spec.target)
    if (!kind) return null
    return {
      src: spec.target,
      alt: spec.alias ?? '',
      kind,
      ...(spec.width !== undefined ? { width: spec.width } : {}),
      ...(spec.height !== undefined ? { height: spec.height } : {}),
      wikilink: true,
    }
  }
  const md = parseStandaloneMdImage(line)
  if (md) {
    const { alt, width, height } = parseAltSizeHint(md.rawAlt)
    const { src } = parseMdImageTarget(md.rawDest)
    if (!src) return null
    const kind = classifyDocsEmbedKind(src)
    if (!kind) return null
    return {
      src,
      alt,
      kind,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      wikilink: false,
    }
  }
  return null
}

function decodeSegmentSafe(seg: string): string {
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

function hasControlChars(s: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(s)
}

function normalizeDecodedSegments(rawPath: string, initialStack: string[]): string | null {
  const stack = [...initialStack]
  for (const rawSeg of rawPath.split('/')) {
    if (!rawSeg) continue
    const decoded = decodeSegmentSafe(rawSeg)
    if (hasControlChars(decoded)) return null
    // Re-split after percent-decoding so `%2f` / `%5c` cannot smuggle `..` past segment checks.
    for (const part of decoded.replace(/\\/g, '/').split('/')) {
      if (!part || part === '.') continue
      if (part === '..') {
        if (stack.length === 0) return null
        stack.pop()
        continue
      }
      stack.push(part)
    }
  }
  return stack.length > 0 ? stack.join('/') : null
}

function resolveRelativeToDoc(rawPath: string, docPath?: string): string | null {
  const baseParts = docPath && docPath.includes('/') ? docPath.slice(0, docPath.lastIndexOf('/')).split('/').filter(Boolean) : []
  return normalizeDecodedSegments(rawPath, baseParts)
}

/**
 * Classify an image `src` into an authenticated vault asset, authenticated attachment,
 * external HTTP(S) URL, safe raster `data:` URI, or blocked/invalid source.
 */
export function classifyImageSource(rawSrc: string, docPath?: string): ImageSource {
  let src = rawSrc.trim()
  if (src.startsWith('<') && src.endsWith('>') && src.length > 2) src = src.slice(1, -1).trim()
  if (!src) return { kind: 'invalid', reason: 'empty' }

  if (/^data:/i.test(src)) {
    return SAFE_DATA_IMAGE_RE.test(src)
      ? { kind: 'data', url: src }
      : { kind: 'invalid', reason: 'unsafe-data-uri' }
  }
  if (/^https?:\/\//i.test(src)) return { kind: 'external', url: src }
  if (src.startsWith('//')) return { kind: 'invalid', reason: 'protocol-relative' }
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return { kind: 'invalid', reason: 'blocked-scheme' }

  const att = ATTACHMENT_PATH_RE.exec(src)
  if (att) {
    const id = decodeSegmentSafe(att[1]!)
    const ref = src.split('#')[0]!
    return { kind: 'attachment', id, ref }
  }

  const noHash = src.split('#')[0]!.split('?')[0]!.replace(/\\/g, '/').trim()
  if (!noHash) return { kind: 'invalid', reason: 'empty' }

  if (noHash.toLowerCase().startsWith(DOC_ASSET_PREFIX)) {
    const rawRest = noHash.slice(DOC_ASSET_PREFIX.length)
    const segs = rawRest.split('/').filter(Boolean).flatMap((s) => decodeSegmentSafe(s).replace(/\\/g, '/').split('/'))
    if (segs.length === 0 || segs.some((s) => !s || s === '.' || s === '..' || hasControlChars(s))) {
      return { kind: 'invalid', reason: 'invalid-asset-path' }
    }
    return { kind: 'vault', path: segs.join('/'), ...(docPath ? { fromDoc: docPath } : {}) }
  }

  if (noHash.startsWith('./') || noHash.startsWith('../')) {
    const resolved = resolveRelativeToDoc(noHash, docPath)
    if (!resolved) return { kind: 'invalid', reason: 'path-traversal' }
    return { kind: 'vault', path: resolved, ...(docPath ? { fromDoc: docPath } : {}) }
  }

  const stripped = noHash.replace(/^\/+/, '')
  const segs = stripped.split('/').filter(Boolean).flatMap((s) => decodeSegmentSafe(s).replace(/\\/g, '/').split('/'))
  if (segs.length === 0 || segs.some((s) => !s || s === '.' || s === '..' || hasControlChars(s))) {
    return { kind: 'invalid', reason: 'invalid-path' }
  }
  return { kind: 'vault', path: segs.join('/'), ...(docPath ? { fromDoc: docPath } : {}) }
}

export function encodeAssetUrlPath(assetPath: string): string {
  return assetPath.split('/').map((s) => encodeURIComponent(s)).join('/')
}

const HTML_SKIP_BLOCKS_RE = /<!--[\s\S]*?-->|<\s*(script|style|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi
const HTML_SKIP_NON_SCRIPT_BLOCKS_RE = /<!--[\s\S]*?-->|<\s*(style|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi
const HTML_SKIP_NON_STYLE_BLOCKS_RE = /<!--[\s\S]*?-->|<\s*(script|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi

/** Transform only HTML markup segments outside comments, `<script>`, `<style>`, `<noscript>`, and `<template>` blocks. */
function mapHtmlOutsideSkippedTags(html: string, transform: (seg: string) => string): string {
  HTML_SKIP_BLOCKS_RE.lastIndex = 0
  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = HTML_SKIP_BLOCKS_RE.exec(html)) !== null) {
    if (m.index > last) out += transform(html.slice(last, m.index))
    out += m[0]
    last = m.index + m[0].length
  }
  if (last < html.length) out += transform(html.slice(last))
  return out
}

/** Transform segments outside comments, `<script>`, `<noscript>`, and `<template>` blocks (retaining real `<style>` tags). */
function mapHtmlOutsideNonStyleSkippedTags(html: string, transform: (seg: string) => string): string {
  HTML_SKIP_NON_STYLE_BLOCKS_RE.lastIndex = 0
  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = HTML_SKIP_NON_STYLE_BLOCKS_RE.exec(html)) !== null) {
    if (m.index > last) out += transform(html.slice(last, m.index))
    out += m[0]
    last = m.index + m[0].length
  }
  if (last < html.length) out += transform(html.slice(last))
  return out
}

/**
 * Add `target="_blank" rel="noopener noreferrer"` to external HTTP(S) `<a>` links that omit `target`,
 * leaving internal `#anchor` TOC links, `data-*` attributes, and `<script>` / `<style>` blocks completely untouched.
 */
export function rewriteHtmlExternalLinks(html: string): string {
  return mapHtmlOutsideSkippedTags(html, (seg) =>
    seg.replace(/<a\b([^>]*?)>/gi, (full, attrs: string) => {
      if (!/(?:^|[\s/])href\s*=\s*(?:"https?:\/\/|'https?:\/\/|https?:\/\/)/i.test(attrs)) return full
      if (/(?:^|[\s/])target\s*=/i.test(attrs)) return full
      const hasRel = /(?:^|[\s/])rel\s*=/i.test(attrs)
      const extra = hasRel ? ' target="_blank"' : ' target="_blank" rel="noopener noreferrer"'
      return `<a${attrs}${extra}>`
    }),
  )
}

const HTML_IMG_TAG_RE = /<img\b([^>]*?)>/gi
const SRC_ATTR_RE = /(^|[\s/])(src\s*=\s*)(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/i
const SRCSET_ATTR_RE = /(^|[\s/])(srcset\s*=\s*)(?:"([^"]+)"|'([^']+)')/i
const STYLE_TAG_RE = /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi
const STYLE_ATTR_RE = /((?:^|[\s/])style\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi
const CSS_URL_RE = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/gi

function parseSrcsetEntries(rawSrcset: string): Array<{ url: string; descriptor: string }> {
  const out: Array<{ url: string; descriptor: string }> = []
  for (const part of rawSrcset.split(',')) {
    const t = part.trim()
    if (!t) continue
    const sp = t.search(/\s/)
    if (sp < 0) out.push({ url: t, descriptor: '' })
    else out.push({ url: t.slice(0, sp).trim(), descriptor: t.slice(sp).trim() })
  }
  return out
}

function collectCssLocalUrls(css: string, docPath: string | undefined, add: (raw: string) => void): void {
  CSS_URL_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = CSS_URL_RE.exec(css)) !== null) {
    const raw = decodeBasicHtmlEntities((m[1] ?? m[2] ?? m[3] ?? '').trim())
    if (!raw) continue
    const kind = classifyImageSource(raw, docPath).kind
    if (kind === 'vault' || kind === 'attachment') add(raw)
  }
}

function inlineCssLocalUrls(css: string, replacements: ReadonlyMap<string, string>): string {
  return css.replace(CSS_URL_RE, (full, dq?: string, sq?: string, uq?: string) => {
    const raw = decodeBasicHtmlEntities((dq ?? sq ?? uq ?? '').trim())
    const dataUrl = replacements.get(raw)
    if (!dataUrl || !SAFE_INLINE_IMG_DATA_RE.test(dataUrl)) return full
    return `url("${dataUrl}")`
  })
}

/** Collect unique local/vault/attachment `<img src>`, `<img srcset>`, and CSS `url(...)` references inside an HTML document (skipping comments, `<script>`, `<noscript>`, `<template>`). */
export function findHtmlLocalImgRefs(html: string, docPath?: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (raw: string) => {
    if (!raw || seen.has(raw)) return
    const kind = classifyImageSource(raw, docPath).kind
    if (kind === 'vault' || kind === 'attachment') {
      seen.add(raw)
      out.push(raw)
    }
  }

  mapHtmlOutsideSkippedTags(html, (seg) => {
    HTML_IMG_TAG_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = HTML_IMG_TAG_RE.exec(seg)) !== null) {
      const attrs = m[1] ?? ''
      const sm = SRC_ATTR_RE.exec(attrs)
      if (sm) add(decodeBasicHtmlEntities((sm[3] ?? sm[4] ?? sm[5] ?? '').trim()))
      const ssm = SRCSET_ATTR_RE.exec(attrs)
      if (ssm) {
        for (const entry of parseSrcsetEntries(decodeBasicHtmlEntities(ssm[3] ?? ssm[4] ?? ''))) {
          add(entry.url)
        }
      }
    }

    STYLE_ATTR_RE.lastIndex = 0
    while ((m = STYLE_ATTR_RE.exec(seg)) !== null) {
      collectCssLocalUrls(decodeBasicHtmlEntities(m[2] ?? m[3] ?? ''), docPath, add)
    }
    return seg
  })

  mapHtmlOutsideNonStyleSkippedTags(html, (seg) => {
    STYLE_TAG_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = STYLE_TAG_RE.exec(seg)) !== null) {
      collectCssLocalUrls(m[2] ?? '', docPath, add)
    }
    return seg
  })

  return out
}

/**
 * Strict Content-Security-Policy enforced on sandboxed HTML previews (both via HTTP header on `/html-sandbox.html`
 * and via injected `<meta>` tag so Web, Mobile Capacitor, and Desktop Electron all enforce the exact same boundary):
 * - Interactive inline scripts, canvas/SVG charts, and local data/blob assets run cleanly.
 * - ALL network requests (`connect-src 'none'`), external scripts/styles/images, nested iframes, plugins,
 *   `<base>` hijacking, and form submissions are strictly blocked.
 */
export const HTML_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline' data: blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';"

const HTML_BASE_TAG_RE = /<base\b[^>]*>/gi
const HTML_META_REFRESH_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh\b)[^>]*>/gi
const HTML_META_CSP_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:"\s*content-security-policy\s*"|'\s*content-security-policy\s*'|content-security-policy\b)[^>]*>/gi

function injectAfterFirstTagOutsideComments(html: string, tagRe: RegExp, inject: (matchedTag: string) => string): string | null {
  const skipRe = /<!--[\s\S]*?-->|<\s*(script|style|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi
  let last = 0
  let m: RegExpExecArray | null
  while ((m = skipRe.exec(html)) !== null) {
    const seg = html.slice(last, m.index)
    const hit = tagRe.exec(seg)
    if (hit) {
      const start = last + hit.index
      return html.slice(0, start) + inject(hit[0]) + html.slice(start + hit[0].length)
    }
    last = m.index + m[0].length
  }
  const tail = html.slice(last)
  const hit = tagRe.exec(tail)
  if (hit) {
    const start = last + hit.index
    return html.slice(0, start) + inject(hit[0]) + html.slice(start + hit[0].length)
  }
  return null
}

/**
 * Inject deterministic `id="aa-heading-N"` attributes onto `<h2>`–`<h4>` elements that lack an `id`
 * (skipping HTML comments, `<script>`, `<style>`, `<noscript>`, `<template>`) so both script-enabled
 * runner `postMessage` scrolling and script-free static `#anchor` scrolling can jump reliably to any
 * outline heading without mutating the source document.
 */
export function injectHtmlHeadingIds(html: string): string {
  const skipRe = /<!--[\s\S]*?-->|<\s*(script|style|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi
  const headingRe = /<(h[2-4])(\b[^>]*)>/gi
  let idx = 0
  const rewriteSeg = (seg: string): string =>
    seg.replace(headingRe, (full, tag: string, attrs: string) => {
      const hasId = /\bid\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i.test(attrs)
      const assigned = `aa-heading-${idx++}`
      if (hasId) return full
      return `<${tag}${attrs} id="${assigned}">`
    })

  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = skipRe.exec(html)) !== null) {
    out += rewriteSeg(html.slice(last, m.index))
    out += m[0]
    last = m.index + m[0].length
  }
  out += rewriteSeg(html.slice(last))
  return out
}

/**
 * Prepare an HTML document for isolated sandbox preview without mutating the source document:
 * 1. Rewrites external HTTP(S) `<a>` tags to open in a new tab (`target="_blank" rel="noopener noreferrer"`).
 * 2. Inlines resolved local/vault/attachment `<img src>`, `<img srcset>`, and CSS `url(...)` references as `data:` URIs.
 * 3. Injects deterministic `id="aa-heading-N"` on `<h2>`–`<h4>` headings lacking an `id` for Outline navigation.
 * 4. Strips `<base>` and `<meta http-equiv="refresh">` / author CSP tags, and prepends our strict CSP `<meta>` + scroll containment style outside comments.
 */
export function hardenHtmlForSandbox(html: string, resolvedImgs?: ReadonlyMap<string, string>): string {
  const withLinks = rewriteHtmlExternalLinks(html)
  const withImgs = resolvedImgs && resolvedImgs.size > 0 ? inlineHtmlImgDataUrls(withLinks, resolvedImgs) : withLinks
  const withHeadingIds = injectHtmlHeadingIds(withImgs)
  const stripped = mapHtmlOutsideSkippedTags(withHeadingIds, (seg) =>
    seg
      .replace(HTML_BASE_TAG_RE, '')
      .replace(HTML_META_REFRESH_RE, '')
      .replace(HTML_META_CSP_RE, ''),
  )
  const headInject =
    `<meta http-equiv="Content-Security-Policy" content="${HTML_SANDBOX_CSP}" />` +
    `<style data-aa-sandbox-perf>html{overscroll-behavior:contain;scroll-behavior:smooth;}</style>`
  const intoHead = injectAfterFirstTagOutsideComments(stripped, /<head\b[^>]*>/i, (m) => `${m}\n${headInject}`)
  if (intoHead !== null) return intoHead
  const intoHtml = injectAfterFirstTagOutsideComments(stripped, /<html\b[^>]*>/i, (m) => `${m}\n<head>${headInject}</head>`)
  if (intoHtml !== null) return intoHtml
  return `<!doctype html><html><head><meta charset="UTF-8" />${headInject}</head><body>${stripped}</body></html>`
}

/** Replace local `<img src>`, `<img srcset>`, and CSS `url(...)` values with validated `data:image/` URLs for sandboxed preview. */
export function inlineHtmlImgDataUrls(html: string, replacements: ReadonlyMap<string, string>): string {
  if (replacements.size === 0) return html
  let out = mapHtmlOutsideSkippedTags(html, (seg) => {
    let nextSeg = seg.replace(HTML_IMG_TAG_RE, (full, attrs: string) => {
      let nextAttrs = attrs.replace(SRC_ATTR_RE, (attrFull, lead: string, prefix: string, dq?: string, sq?: string, uq?: string) => {
        const raw = decodeBasicHtmlEntities((dq ?? sq ?? uq ?? '').trim())
        const dataUrl = replacements.get(raw)
        if (!dataUrl || !SAFE_INLINE_IMG_DATA_RE.test(dataUrl)) return attrFull
        return `${lead}${prefix}"${dataUrl}"`
      })
      nextAttrs = nextAttrs.replace(SRCSET_ATTR_RE, (attrFull, lead: string, prefix: string, dq?: string, sq?: string) => {
        const entries = parseSrcsetEntries(decodeBasicHtmlEntities(dq ?? sq ?? ''))
        let changed = false
        const rebuilt = entries.map(({ url, descriptor }) => {
          const dataUrl = replacements.get(url)
          if (dataUrl && SAFE_INLINE_IMG_DATA_RE.test(dataUrl)) {
            changed = true
            return descriptor ? `${dataUrl} ${descriptor}` : dataUrl
          }
          return descriptor ? `${url} ${descriptor}` : url
        })
        return changed ? `${lead}${prefix}"${rebuilt.join(', ')}"` : attrFull
      })
      return nextAttrs === attrs ? full : `<img${nextAttrs}>`
    })

    nextSeg = nextSeg.replace(STYLE_ATTR_RE, (full, prefix: string, dq?: string, sq?: string) => {
      const quote = dq !== undefined ? '"' : "'"
      const rawCss = decodeBasicHtmlEntities(dq ?? sq ?? '')
      const nextCss = inlineCssLocalUrls(rawCss, replacements)
      if (nextCss === rawCss) return full
      // Escape quotes matching outer style attribute quote if needed
      const safeCss = quote === '"' ? nextCss.replace(/"/g, "'") : nextCss.replace(/'/g, '"')
      return `${prefix}${quote}${safeCss}${quote}`
    })

    return nextSeg
  })

  out = mapHtmlOutsideNonStyleSkippedTags(out, (seg) =>
    seg.replace(STYLE_TAG_RE, (full, open: string, css: string, close: string) => {
      const nextCss = inlineCssLocalUrls(css, replacements)
      return nextCss === css ? full : `${open}${nextCss}${close}`
    }),
  )

  return out
}

const HTML_LINK_TAG_RE = /<link\b([^>]*?)>/gi
const HTML_SCRIPT_TAG_RE = /<script\b([^>]*?)>([\s\S]*?)<\/script\s*>/gi
const HREF_ATTR_RE = /(?:^|[\s/])href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/i
const REL_ATTR_RE = /(?:^|[\s/])rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i
const TYPE_ATTR_RE = /(?:^|[\s/])type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i
const PROTOCOL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

function readAttrVal(re: RegExp, attrs: string): string {
  const m = re.exec(attrs)
  return m ? decodeBasicHtmlEntities((m[1] ?? m[2] ?? m[3] ?? '').trim()) : ''
}

function readSrcAttrVal(attrs: string): string {
  const m = SRC_ATTR_RE.exec(attrs)
  return m ? decodeBasicHtmlEntities((m[3] ?? m[4] ?? m[5] ?? '').trim()) : ''
}

/** True when a `<link href>` or `<script src>` points to a local file rather than an external/data/blob URL. */
export function isLocalHtmlAssetRef(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return false
  if (hasControlChars(trimmed)) return false
  if (PROTOCOL_SCHEME_RE.test(trimmed)) return false
  return true
}

function isExternalHttpRef(raw: string): boolean {
  const trimmed = raw.trim()
  return /^https?:\/\//i.test(trimmed) || trimmed.startsWith('//')
}

export interface HtmlLocalScriptRef {
  raw: string
  isModule: boolean
}

/** Collect unique local `<link rel="stylesheet" href="...">` references from an HTML document. */
export function findHtmlLocalStyleRefs(html: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  mapHtmlOutsideSkippedTags(html, (seg) => {
    HTML_LINK_TAG_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = HTML_LINK_TAG_RE.exec(seg)) !== null) {
      const attrs = m[1] ?? ''
      const rel = readAttrVal(REL_ATTR_RE, attrs).toLowerCase()
      if (!rel.split(/\s+/).includes('stylesheet')) continue
      const href = readAttrVal(HREF_ATTR_RE, attrs)
      if (!isLocalHtmlAssetRef(href) || seen.has(href)) continue
      seen.add(href)
      out.push(href)
    }
    return seg
  })
  return out
}

/** Collect unique local `<script src="...">` references from an HTML document. */
export function findHtmlLocalScriptRefs(html: string): HtmlLocalScriptRef[] {
  const seen = new Set<string>()
  const out: HtmlLocalScriptRef[] = []
  HTML_SKIP_NON_SCRIPT_BLOCKS_RE.lastIndex = 0
  let last = 0
  let skip: RegExpExecArray | null
  const scan = (seg: string) => {
    HTML_SCRIPT_TAG_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = HTML_SCRIPT_TAG_RE.exec(seg)) !== null) {
      const attrs = m[1] ?? ''
      const src = readSrcAttrVal(attrs)
      if (!isLocalHtmlAssetRef(src) || seen.has(src)) continue
      seen.add(src)
      const isModule = readAttrVal(TYPE_ATTR_RE, attrs).toLowerCase() === 'module'
      out.push({ raw: src, isModule })
    }
  }
  while ((skip = HTML_SKIP_NON_SCRIPT_BLOCKS_RE.exec(html)) !== null) {
    if (skip.index > last) scan(html.slice(last, skip.index))
    last = skip.index + skip[0].length
  }
  if (last < html.length) scan(html.slice(last))
  return out
}

/** Collect unique external HTTP(S) `<script src>` / `<link rel="stylesheet" href>` URLs (blocked by offline sandbox CSP). */
export function findHtmlExternalResourceRefs(html: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (raw: string) => {
    if (!isExternalHttpRef(raw)) return
    const normalized = raw.startsWith('//') ? `https:${raw}` : raw
    if (seen.has(normalized)) return
    seen.add(normalized)
    out.push(normalized)
  }
  mapHtmlOutsideSkippedTags(html, (seg) => {
    HTML_LINK_TAG_RE.lastIndex = 0
    let lm: RegExpExecArray | null
    while ((lm = HTML_LINK_TAG_RE.exec(seg)) !== null) {
      const attrs = lm[1] ?? ''
      const rel = readAttrVal(REL_ATTR_RE, attrs).toLowerCase()
      if (!rel.split(/\s+/).includes('stylesheet')) continue
      add(readAttrVal(HREF_ATTR_RE, attrs))
    }
    return seg
  })
  HTML_SKIP_NON_SCRIPT_BLOCKS_RE.lastIndex = 0
  let last = 0
  let skip: RegExpExecArray | null
  const scanScripts = (seg: string) => {
    HTML_SCRIPT_TAG_RE.lastIndex = 0
    let sm: RegExpExecArray | null
    while ((sm = HTML_SCRIPT_TAG_RE.exec(seg)) !== null) {
      add(readSrcAttrVal(sm[1] ?? ''))
    }
  }
  while ((skip = HTML_SKIP_NON_SCRIPT_BLOCKS_RE.exec(html)) !== null) {
    if (skip.index > last) scanScripts(html.slice(last, skip.index))
    last = skip.index + skip[0].length
  }
  if (last < html.length) scanScripts(html.slice(last))
  return out
}

const JS_COMMENT_OR_IMPORT_RE =
  /(?<!:)\/\/[^\n]*|\/\*[\s\S]*?\*\/|\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?(['"])(\.\.?\/[^'"]+)\1|\bimport\s*\(\s*(['"])(\.\.?\/[^'"]+)\3\s*\)/g

/** Extract unique relative ES module specifiers (`./...` or `../...`) from JS/MJS source (ignoring comments). */
export function findJsRelativeImports(jsCode: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  JS_COMMENT_OR_IMPORT_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = JS_COMMENT_OR_IMPORT_RE.exec(jsCode)) !== null) {
    const spec = m[2] ?? m[4]
    if (!spec || seen.has(spec)) continue
    seen.add(spec)
    out.push(spec)
  }
  return out
}

/** Rewrite static/dynamic relative ES module specifiers (`./...` / `../...`) via `mapSpecifier`. */
export function rewriteJsRelativeImports(
  jsCode: string,
  mapSpecifier: (rawSpec: string) => string | undefined,
): string {
  JS_COMMENT_OR_IMPORT_RE.lastIndex = 0
  return jsCode.replace(JS_COMMENT_OR_IMPORT_RE, (full, q1?: string, spec1?: string, q2?: string, spec2?: string) => {
    const spec = spec1 ?? spec2
    const quote = q1 ?? q2
    if (!spec || !quote) return full
    const next = mapSpecifier(spec)
    if (!next || next === spec) return full
    return full.replace(`${quote}${spec}${quote}`, `${quote}${next}${quote}`)
  })
}

/** Collect relative ES module specifiers referenced by inline `<script type="module">` blocks. */
export function findHtmlInlineModuleImports(html: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  HTML_SKIP_NON_SCRIPT_BLOCKS_RE.lastIndex = 0
  let last = 0
  let skip: RegExpExecArray | null
  const scan = (seg: string) => {
    HTML_SCRIPT_TAG_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = HTML_SCRIPT_TAG_RE.exec(seg)) !== null) {
      const attrs = m[1] ?? ''
      if (readSrcAttrVal(attrs)) continue
      if (readAttrVal(TYPE_ATTR_RE, attrs).toLowerCase() !== 'module') continue
      for (const spec of findJsRelativeImports(m[2] ?? '')) {
        if (!seen.has(spec)) {
          seen.add(spec)
          out.push(spec)
        }
      }
    }
  }
  while ((skip = HTML_SKIP_NON_SCRIPT_BLOCKS_RE.exec(html)) !== null) {
    if (skip.index > last) scan(html.slice(last, skip.index))
    last = skip.index + skip[0].length
  }
  if (last < html.length) scan(html.slice(last))
  return out
}

function escapeInlineStyle(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style')
}

function escapeInlineScript(js: string): string {
  return js.replace(/<\/script/gi, '<\\/script')
}

function escapeHtmlAttrValue(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Rewrite relative `url(...)` inside an inlined stylesheet so paths remain relative to the HTML document's directory. */
export function rebaseCssRelativeUrls(css: string, rebase: (rawUrl: string) => string): string {
  return css.replace(CSS_URL_RE, (full, dq?: string, sq?: string, uq?: string) => {
    const raw = decodeBasicHtmlEntities((dq ?? sq ?? uq ?? '').trim())
    if (!raw || !isLocalHtmlAssetRef(raw)) return full
    const next = rebase(raw)
    return next === raw ? full : `url("${next.replace(/"/g, '\\"')}")`
  })
}

export interface HtmlLocalAssetBundle {
  /** Map from raw `<link href>` -> CSS text (already rebased if needed). */
  styles?: ReadonlyMap<string, string>
  /** Map from raw `<script src>` -> JS text (already import-rewritten if ES module). */
  scripts?: ReadonlyMap<string, string>
  /** Map from canonical module specifier (e.g. `@aa-local/...`) -> module JS text for inline `importmap` + `blob:` loading. */
  moduleMap?: ReadonlyMap<string, string>
  /** Optional specifier rewriter for inline `<script type="module">` blocks. */
  rewriteInlineModule?: (rawSpec: string) => string | undefined
}

/**
 * Inline resolved local `<link rel="stylesheet">`, `<script src>`, and transitive local ES module graphs
 * into an HTML document so multi-file interactive prototypes (`index.html` + `styles.css` + `app.js`)
 * render cleanly inside the opaque offline sandbox.
 */
export function inlineHtmlLocalAssets(html: string, assets: HtmlLocalAssetBundle): string {
  const hasStyles = Boolean(assets.styles && assets.styles.size > 0)
  const hasScripts = Boolean(assets.scripts && assets.scripts.size > 0)
  const hasModules = Boolean(assets.moduleMap && assets.moduleMap.size > 0)
  const hasInlineRewrite = Boolean(assets.rewriteInlineModule)
  if (!hasStyles && !hasScripts && !hasModules && !hasInlineRewrite) return html

  let out = html
  if (hasStyles) {
    out = mapHtmlOutsideSkippedTags(out, (seg) =>
      seg.replace(HTML_LINK_TAG_RE, (full, attrs: string) => {
        const rel = readAttrVal(REL_ATTR_RE, attrs).toLowerCase()
        if (!rel.split(/\s+/).includes('stylesheet')) return full
        const href = readAttrVal(HREF_ATTR_RE, attrs)
        const css = assets.styles?.get(href)
        if (css === undefined) return full
        return `<style data-aa-inlined-href="${escapeHtmlAttrValue(href)}">\n${escapeInlineStyle(css)}\n</style>`
      }),
    )
  }

  if (hasScripts || hasInlineRewrite) {
    HTML_SKIP_NON_SCRIPT_BLOCKS_RE.lastIndex = 0
    let rebuilt = ''
    let last = 0
    let skip: RegExpExecArray | null
    const rewriteSeg = (seg: string): string =>
      seg.replace(HTML_SCRIPT_TAG_RE, (full, attrs: string, body: string) => {
        const src = readSrcAttrVal(attrs)
        const typeVal = readAttrVal(TYPE_ATTR_RE, attrs)
        const isModule = typeVal.toLowerCase() === 'module'
        if (src) {
          const js = assets.scripts?.get(src)
          if (js === undefined) return full
          const typeAttr = isModule ? ' type="module"' : (typeVal ? ` type="${escapeHtmlAttrValue(typeVal)}"` : '')
          return `<script${typeAttr} data-aa-inlined-src="${escapeHtmlAttrValue(src)}">\n${escapeInlineScript(js)}\n</script>`
        }
        if (isModule && assets.rewriteInlineModule) {
          const nextBody = rewriteJsRelativeImports(body, assets.rewriteInlineModule)
          if (nextBody !== body) return `<script${attrs}>${nextBody}</script>`
        }
        return full
      })
    while ((skip = HTML_SKIP_NON_SCRIPT_BLOCKS_RE.exec(out)) !== null) {
      if (skip.index > last) rebuilt += rewriteSeg(out.slice(last, skip.index))
      rebuilt += skip[0]
      last = skip.index + skip[0].length
    }
    if (last < out.length) rebuilt += rewriteSeg(out.slice(last))
    out = rebuilt
  }

  if (hasModules && assets.moduleMap) {
    const entries: Array<[string, string]> = []
    for (const [spec, code] of assets.moduleMap.entries()) entries.push([spec, code])
    const payload = JSON.stringify(entries).replace(/<\//g, '<\\/')
    const loader =
      `<script data-aa-local-importmap>(function(){` +
      `try{var entries=${payload};var imports={};` +
      `for(var i=0;i<entries.length;i++){imports[entries[i][0]]=URL.createObjectURL(new Blob([entries[i][1]],{type:'text/javascript'}));}` +
      `var im=document.createElement('script');im.type='importmap';im.textContent=JSON.stringify({imports:imports});` +
      `(document.head||document.documentElement).appendChild(im);` +
      `}catch(_){}})();</script>`
    const intoHead = injectAfterFirstTagOutsideComments(out, /<head\b[^>]*>/i, (m) => `${m}\n${loader}`)
    if (intoHead !== null) out = intoHead
    else {
      const intoHtml = injectAfterFirstTagOutsideComments(out, /<html\b[^>]*>/i, (m) => `${m}\n<head>${loader}</head>`)
      out = intoHtml ?? `${loader}${out}`
    }
  }

  return out
}

/**
 * Resolve the URL for `/html-sandbox.html?sid=...` safely across HTTP(S) web/desktop origins (always anchored
 * to origin root when Vite base is `./` or `/`, preventing nested-route SPA `index.html` fallback) and `file://`.
 */
export function resolveHtmlSandboxRunnerUrl(
  sid: string,
  opts?: { baseUrl?: string; locationHref?: string },
): string {
  const qs = `html-sandbox.html?sid=${encodeURIComponent(sid)}`
  const base = opts?.baseUrl ?? './'
  const href = opts?.locationHref ?? (typeof window !== 'undefined' ? window.location?.href : '')
  if (href) {
    try {
      const u = new URL(href)
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        if (base === './' || base === '.' || base === '/' || base === '') {
          return `/${qs}`
        }
        const normalizedBase = base.startsWith('/') ? base : `/${base}`
        const prefix = normalizedBase.endsWith('/') ? normalizedBase : `${normalizedBase}/`
        return `${prefix}${qs}`
      }
    } catch { /* fall through to relative base */ }
  }
  const prefix = base.endsWith('/') ? base : `${base}/`
  return `${prefix}${qs}`
}
