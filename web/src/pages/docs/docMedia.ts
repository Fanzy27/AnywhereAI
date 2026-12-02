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
} from '../../../../packages/docs/src/htmlDoc.ts'
import { isImageAssetPath } from '../../../../packages/docs/src/htmlDoc.ts'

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
 */
export function parseObsidianImageSpec(raw: string): ParsedObsidianImageSpec {
  const parts = raw.split('|').map((p) => p.trim())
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
  return {
    alt: rawAlt.slice(0, idx).trim(),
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

const STANDALONE_MD_IMG_RE = /^\s*!\[([^\]]*)\]\(([^)\n]+)\)\s*$/
const STANDALONE_WIKI_EMBED_RE = /^\s*!\[\[([^\]\n]+)\]\]\s*$/

/** Parse a single Markdown line as a standalone image block, or return null if it is not a standalone image. */
export function parseStandaloneImageLine(line: string): ParsedImageRef | null {
  const md = STANDALONE_MD_IMG_RE.exec(line)
  if (md) {
    const { alt, width, height } = parseAltSizeHint(md[1] ?? '')
    const { src, title } = parseMdImageTarget(md[2] ?? '')
    if (!src) return null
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

function decodeSegmentSafe(seg: string): string {
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

function resolveRelativeToDoc(rawPath: string, docPath?: string): string | null {
  const baseParts = docPath && docPath.includes('/') ? docPath.slice(0, docPath.lastIndexOf('/')).split('/').filter(Boolean) : []
  const stack = [...baseParts]
  for (const rawSeg of rawPath.split('/')) {
    if (!rawSeg || rawSeg === '.') continue
    if (rawSeg === '..') {
      if (stack.length === 0) return null
      stack.pop()
      continue
    }
    stack.push(decodeSegmentSafe(rawSeg))
  }
  return stack.length > 0 ? stack.join('/') : null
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
    const rest = noHash.slice(DOC_ASSET_PREFIX.length).split('/').filter(Boolean).map(decodeSegmentSafe)
    if (rest.length === 0 || rest.some((s) => s === '.' || s === '..')) {
      return { kind: 'invalid', reason: 'invalid-asset-path' }
    }
    return { kind: 'vault', path: rest.join('/'), ...(docPath ? { fromDoc: docPath } : {}) }
  }

  if (noHash.startsWith('./') || noHash.startsWith('../')) {
    const resolved = resolveRelativeToDoc(noHash, docPath)
    if (!resolved) return { kind: 'invalid', reason: 'path-traversal' }
    return { kind: 'vault', path: resolved, ...(docPath ? { fromDoc: docPath } : {}) }
  }

  const stripped = noHash.replace(/^\/+/, '')
  const segs = stripped.split('/').filter(Boolean).map(decodeSegmentSafe)
  if (segs.length === 0 || segs.some((s) => s === '.' || s === '..')) {
    return { kind: 'invalid', reason: 'invalid-path' }
  }
  return { kind: 'vault', path: segs.join('/'), ...(docPath ? { fromDoc: docPath } : {}) }
}

export function encodeAssetUrlPath(assetPath: string): string {
  return assetPath.split('/').map((s) => encodeURIComponent(s)).join('/')
}

/**
 * Add `target="_blank" rel="noopener noreferrer"` to external HTTP(S) `<a>` links that omit `target`,
 * leaving internal `#anchor` TOC links completely untouched.
 */
export function rewriteHtmlExternalLinks(html: string): string {
  return html.replace(/<a\b([^>]*?)>/gi, (full, attrs: string) => {
    if (!/\bhref\s*=\s*(?:"https?:\/\/|'https?:\/\/)/i.test(attrs)) return full
    if (/\btarget\s*=/i.test(attrs)) return full
    const hasRel = /\brel\s*=/i.test(attrs)
    const extra = hasRel ? ' target="_blank"' : ' target="_blank" rel="noopener noreferrer"'
    return `<a${attrs}${extra}>`
  })
}

const HTML_IMG_TAG_RE = /<img\b([^>]*?)>/gi
const SRC_ATTR_RE = /(\bsrc\s*=\s*)(?:"([^"]+)"|'([^']+)')/i

/** Collect unique local/vault/attachment `<img src="...">` attribute values inside an HTML document. */
export function findHtmlLocalImgRefs(html: string, docPath?: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  HTML_IMG_TAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = HTML_IMG_TAG_RE.exec(html)) !== null) {
    const sm = SRC_ATTR_RE.exec(m[1] ?? '')
    if (!sm) continue
    const raw = (sm[2] ?? sm[3] ?? '').trim()
    if (!raw || seen.has(raw)) continue
    const kind = classifyImageSource(raw, docPath).kind
    if (kind === 'vault' || kind === 'attachment') {
      seen.add(raw)
      out.push(raw)
    }
  }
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
const HTML_META_REFRESH_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:"refresh"|'refresh'|refresh)[^>]*>/gi
const HTML_META_CSP_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi

/**
 * Prepare an HTML document for isolated sandbox preview without mutating the source document:
 * 1. Rewrites external HTTP(S) `<a>` tags to open in a new tab (`target="_blank" rel="noopener noreferrer"`).
 * 2. Inlines resolved local/vault/attachment `<img src>` references as `data:` URIs.
 * 3. Strips `<base>` and `<meta http-equiv="refresh">` tags, and prepends our strict CSP `<meta>` + scroll containment style.
 */
export function hardenHtmlForSandbox(html: string, resolvedImgs?: ReadonlyMap<string, string>): string {
  const withLinks = rewriteHtmlExternalLinks(html)
  const withImgs = resolvedImgs && resolvedImgs.size > 0 ? inlineHtmlImgDataUrls(withLinks, resolvedImgs) : withLinks
  const stripped = withImgs
    .replace(HTML_BASE_TAG_RE, '')
    .replace(HTML_META_REFRESH_RE, '')
    .replace(HTML_META_CSP_RE, '')
  const headInject =
    `<meta http-equiv="Content-Security-Policy" content="${HTML_SANDBOX_CSP}" />` +
    `<style data-aa-sandbox-perf>html{overscroll-behavior:contain;}</style>`
  if (/<head\b[^>]*>/i.test(stripped)) {
    return stripped.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headInject}`)
  }
  if (/<html\b[^>]*>/i.test(stripped)) {
    return stripped.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${headInject}</head>`)
  }
  return `<!doctype html><html><head><meta charset="UTF-8" />${headInject}</head><body>${stripped}</body></html>`
}

/** Replace local `<img src="...">` attribute values with resolved `data:` URLs for sandboxed `srcDoc` preview. */
export function inlineHtmlImgDataUrls(html: string, replacements: ReadonlyMap<string, string>): string {
  if (replacements.size === 0) return html
  return html.replace(HTML_IMG_TAG_RE, (full, attrs: string) => {
    const nextAttrs = attrs.replace(SRC_ATTR_RE, (attrFull, prefix: string, dq?: string, sq?: string) => {
      const raw = (dq ?? sq ?? '').trim()
      const dataUrl = replacements.get(raw)
      if (!dataUrl) return attrFull
      return `${prefix}"${dataUrl}"`
    })
    return nextAttrs === attrs ? full : `<img${nextAttrs}>`
  })
}
