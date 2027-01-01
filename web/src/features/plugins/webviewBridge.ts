/**
 * Strict Origin-Validated `postMessage` & Private `MessageChannel` Bridge for Sandboxed Plugin Webviews (`0.2.0` Phase 3).
 *
 * Security invariants:
 *  - Desktop Electron `aa-plugin://<slug>.<hubHash>.plugin.local` iframes use
 *    `sandbox="allow-scripts allow-same-origin allow-forms"` (ZERO `nodeIntegration`, ZERO `allow-top-navigation`).
 *  - Web/Mobile opaque fallback iframes use `sandbox="allow-scripts allow-forms"` (NEVER `allow-same-origin`).
 *  - For opaque `srcDoc` frames (`expectedOrigin === 'null'`), NEVER post responses, blob buffers, or
 *    reveal payloads via `targetOrigin: '*'`; exclusively use the private transferred `MessagePort`
 *    (only the initial non-secret `init` + `port2` handoff uses `targetWin.postMessage(..., '*', [port2])`).
 *  - Every incoming `MessageEvent` on `window` is strictly fail-closed verified against
 *    `targetWin !== null && event.source === targetWin`, `event.origin === expectedOrigin`, AND per-mount `channelToken`.
 *  - Non-official plugin API and blob requests are hard-blocked when `sessionPrivacy === 'sensitive'`.
 */
import { fetchPdfByteRange, MAX_PDF_RANGE_CHUNK_BYTES } from '../inspector/viewers/pdfRangeTransport'
import { isSafeCustomLinkScheme } from '../../kernel/linkSchemes'
import {
  emitViewerReveal,
  requestChatInsertRef,
  requestChatSendPrompt,
  type PluginRevealRequest,
  type PluginSelectionRef,
  type SelectionLocator,
} from '../../kernel/selectionRevealBus'
import { getHub } from '../../lib/api/hub'
import { isSafeSduiNavigateRoute } from './sdui/types'

export const AA_PLUGIN_SANDBOX_ATTR_DESKTOP = 'allow-scripts allow-same-origin allow-forms'
export const AA_PLUGIN_SANDBOX_ATTR_OPAQUE = 'allow-scripts allow-forms'

const OPAQUE_WEBVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:",
  "style-src 'unsafe-inline' data: blob:",
  'img-src data: blob:',
  'font-src data: blob:',
  'media-src data: blob:',
  'worker-src blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

const THEME_CSS_TOKEN_NAMES = [
  '--bg',
  '--surface',
  '--surface-card',
  '--surface-subtle',
  '--fg',
  '--fg-muted',
  '--border',
  '--line',
  '--accent',
  '--radius',
  '--font-sans',
  '--font-mono',
] as const

export interface WebviewThemeSnapshot {
  theme: 'light' | 'dark'
  accent?: string
  tokens: Record<string, string>
}

/** Snapshot current host light/dark theme + safe CSS design tokens for `aa-plugin-bridge/1` `init` / `themeChanged`. */
export function collectCurrentThemeBridgePayload(): WebviewThemeSnapshot {
  if (typeof document === 'undefined' || !document.documentElement) {
    return { theme: 'light', tokens: {} }
  }
  const root = document.documentElement
  const rawTheme = root.dataset['theme']
  const theme: 'light' | 'dark' = rawTheme === 'dark' ? 'dark' : 'light'
  const accent = typeof root.dataset['accent'] === 'string' && root.dataset['accent'].trim()
    ? root.dataset['accent'].trim().slice(0, 64)
    : undefined
  const tokens: Record<string, string> = {}
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const cs = window.getComputedStyle(root)
    for (const name of THEME_CSS_TOKEN_NAMES) {
      const val = cs.getPropertyValue(name).trim()
      if (val && val.length <= 200) tokens[name] = val
    }
  }
  return { theme, ...(accent ? { accent } : {}), tokens }
}

function resolveRelativeWebAssetPath(entryHtmlPath: string, assetRef: string): string | null {
  const cleanRef = assetRef.trim().split('#')[0]!.split('?')[0]!.trim()
  if (!cleanRef || cleanRef.startsWith('/') || cleanRef.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanRef)) {
    return null
  }
  const baseParts = entryHtmlPath.replace(/^\/+/, '').split('/').slice(0, -1)
  const combined = [...baseParts, ...cleanRef.split('/')]
  const out: string[] = []
  for (const seg of combined) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (out.length === 0) return null
      out.pop()
      continue
    }
    out.push(seg)
  }
  const rel = out.join('/')
  return isSafeRelativePluginPath(rel) ? rel : null
}

/**
 * Inline relative same-plugin `<link rel="stylesheet" href="./...">` and `<script src="./..."></script>`
 * assets into opaque `srcDoc` HTML so multi-file Vite/ESM/CSS plugin webviews work on Web/Android
 * under `connect-src 'none'` without needing Electron `aa-plugin://`.
 */
export async function inlineRelativeOpaqueWebviewAssets(
  rawHtml: string,
  entryHtmlPath: string,
  fetchAssetText: (relPath: string) => Promise<string | null>,
  opts: { maxAssets?: number; maxTotalBytes?: number } = {},
): Promise<string> {
  const maxAssets = opts.maxAssets ?? 8
  const maxTotalBytes = opts.maxTotalBytes ?? 1_024 * 1_024
  let usedAssets = 0
  let usedBytes = 0
  let html = rawHtml

  const replaceAsync = async (
    input: string,
    regex: RegExp,
    replacer: (match: RegExpExecArray) => Promise<string | null>,
  ): Promise<string> => {
    const matches: RegExpExecArray[] = []
    regex.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = regex.exec(input)) !== null) {
      matches.push(m)
    }
    if (matches.length === 0) return input
    let cursor = 0
    let out = ''
    for (const hit of matches) {
      out += input.slice(cursor, hit.index)
      const replacement = await replacer(hit)
      out += replacement ?? hit[0]!
      cursor = hit.index + hit[0]!.length
    }
    out += input.slice(cursor)
    return out
  }

  // 1. Relative `<link rel="stylesheet" href="...">`
  html = await replaceAsync(
    html,
    /<link\b([^>]*?)\brel\s*=\s*["']stylesheet["']([^>]*?)\/?>/gi,
    async (m) => {
      if (usedAssets >= maxAssets) return null
      const attrs = `${m[1] ?? ''} ${m[2] ?? ''}`
      const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)
      if (!hrefMatch) return null
      const relPath = resolveRelativeWebAssetPath(entryHtmlPath, hrefMatch[1]!)
      if (!relPath || !/\.css$/i.test(relPath)) return null
      const css = await fetchAssetText(relPath).catch(() => null)
      if (css === null) return null
      if (usedBytes + css.length > maxTotalBytes) return null
      usedAssets++
      usedBytes += css.length
      const safeCss = css.replace(/<\/style\b/gi, '<\\/style')
      return `<style data-inlined-src="${relPath}">\n${safeCss}\n</style>`
    },
  )

  // 2. Relative `<script ... src="..."></script>`
  html = await replaceAsync(
    html,
    /<script\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*?)>\s*<\/script>/gi,
    async (m) => {
      if (usedAssets >= maxAssets) return null
      const beforeAttrs = m[1] ?? ''
      const srcVal = m[2] ?? ''
      const afterAttrs = m[3] ?? ''
      const relPath = resolveRelativeWebAssetPath(entryHtmlPath, srcVal)
      if (!relPath || !/\.(?:m?js)$/i.test(relPath)) return null
      const js = await fetchAssetText(relPath).catch(() => null)
      if (js === null) return null
      if (usedBytes + js.length > maxTotalBytes) return null
      usedAssets++
      usedBytes += js.length
      const isModule = /\btype\s*=\s*["']module["']/i.test(`${beforeAttrs} ${afterAttrs}`)
      const safeJs = js.replace(/<\/script\b/gi, '<\\/script')
      return `<script${isModule ? ' type="module"' : ''} data-inlined-src="${relPath}">\n${safeJs}\n</script>`
    },
  )

  return html
}

/** Inject strict CSP meta into opaque `srcDoc` HTML while stripping any attacker-supplied `<meta http-equiv>` or `<base>` tags. */
export function injectOpaqueWebviewCsp(rawHtml: string): string {
  const sanitized = rawHtml
    .replace(/<meta\b[^>]*\bhttp-equiv\s*=[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${OPAQUE_WEBVIEW_CSP}" />`
  if (/<head\b[^>]*>/i.test(sanitized)) {
    return sanitized.replace(/<head\b[^>]*>/i, (m) => `${m}\n  ${metaTag}`)
  }
  return `<!doctype html><html><head>${metaTag}</head><body>${sanitized}</body></html>`
}

const SAFE_BLOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_SUBPATH_CHAR_RE = /^[A-Za-z0-9._/@:%+-]+$/

export interface WebviewBridgeRequest {
  channel: 'aa-plugin-bridge/1'
  token: string
  id?: string
  type:
    | 'ready'
    | 'pluginApi.request'
    | 'blob.readRange'
    | 'selection.changed'
    | 'chat.insertReference'
    | 'chat.sendPrompt'
    | 'ui.openViewer'
    | 'ui.navigate'
  payload?: Record<string, unknown>
}

export interface WebviewBridgeHostMessage {
  channel: 'aa-plugin-bridge/1'
  token: string
  id?: string
  type: 'init' | 'response' | 'themeChanged' | 'contextChanged' | 'view.revealTarget'
  ok?: boolean
  result?: unknown
  error?: string
  payload?: Record<string, unknown>
}

export function isValidWebviewBridgeOrigin(
  actualOrigin: string,
  expectedOrigin: string,
): boolean {
  if (typeof actualOrigin !== 'string' || typeof expectedOrigin !== 'string') return false
  if (expectedOrigin === 'null') return actualOrigin === 'null'
  if (!expectedOrigin.startsWith('aa-plugin://')) return false
  return actualOrigin === expectedOrigin
}

/**
 * Strict validator for plugin API relative subpaths and static webview entries.
 * Blocks `..`, mixed encodings (`.%2e`, `%2e.`, `%252e%252e`), query/fragment smuggling (`?`/`#`),
 * backslashes, control characters, absolute paths, and URL schemes.
 */
export function isSafeRelativePluginPath(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('/') || trimmed.length > 512) return false
  const clean = trimmed
  if (/[\x00-\x1f\x7f\\?#]/.test(clean)) return false
  if (!SAFE_SUBPATH_CHAR_RE.test(clean)) return false
  if (clean.includes('://') || clean.startsWith('//')) return false
  if (/%2e/i.test(clean) || /%2f|%5c|%3f|%23/i.test(clean)) return false

  let decoded = clean
  try {
    for (let i = 0; i < 3; i++) {
      const next = decodeURIComponent(decoded)
      if (next === decoded) break
      decoded = next
    }
  } catch {
    return false
  }
  if (
    /[\x00-\x1f\x7f\\?#]/.test(decoded)
    || decoded.includes('..')
    || decoded.includes('://')
    || decoded.startsWith('/')
  ) {
    return false
  }
  const segs = decoded.split('/')
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) return false
  return true
}

function sanitizeLabel(raw: string): string {
  return raw
    .replace(/[\x00-\x1f\x7f[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

function sanitizeLocator(raw: unknown): SelectionLocator | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const out: SelectionLocator = {}
  if (typeof obj['page'] === 'number' && Number.isInteger(obj['page']) && obj['page'] >= 1 && obj['page'] <= 100_000) {
    out.page = obj['page']
  }
  if (typeof obj['lineStart'] === 'number' && Number.isInteger(obj['lineStart']) && obj['lineStart'] >= 1 && obj['lineStart'] <= 10_000_000) {
    out.lineStart = obj['lineStart']
  }
  if (typeof obj['lineEnd'] === 'number' && Number.isInteger(obj['lineEnd']) && obj['lineEnd'] >= 1 && obj['lineEnd'] <= 10_000_000) {
    out.lineEnd = obj['lineEnd']
  }
  if (typeof obj['filePath'] === 'string') {
    const fp = obj['filePath'].trim()
    if (fp && fp.length <= 512 && !/[\x00-\x1f\x7f\\]/.test(fp) && !fp.includes('..') && !fp.startsWith('/')) {
      out.filePath = fp
    }
  }
  if (typeof obj['annotationId'] === 'string') {
    const ann = obj['annotationId'].trim()
    if (ann && ann.length <= 128 && !/[\x00-\x1f\x7f]/.test(ann)) {
      out.annotationId = ann
    }
  }
  if (obj['rect'] && typeof obj['rect'] === 'object' && !Array.isArray(obj['rect'])) {
    const r = obj['rect'] as Record<string, unknown>
    const x = Number(r['x'])
    const y = Number(r['y'])
    const width = Number(r['width'])
    const height = Number(r['height'])
    if (
      Number.isFinite(x) && x >= 0 && x <= 100_000
      && Number.isFinite(y) && y >= 0 && y <= 100_000
      && Number.isFinite(width) && width >= 0 && width <= 100_000
      && Number.isFinite(height) && height >= 0 && height <= 100_000
    ) {
      out.rect = { x, y, width, height }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export interface WebviewBridgeControllerDeps {
  pluginId: string
  slug: string
  trustTier: 'official' | 'verified' | 'community_local'
  expectedOrigin: string
  channelToken: string
  sessionId?: string
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  getTargetWindow: () => Window | null
  postToTarget?: (msg: WebviewBridgeHostMessage, transfer?: Transferable[]) => void
  onNavigate?: (hashRoute: string) => void
  onReady?: () => void
  onSelection?: (ref: PluginSelectionRef) => void
  fetchImpl?: typeof fetch
}

export function createWebviewBridgeController(deps: WebviewBridgeControllerDeps) {
  let boundPort: MessagePort | null = null

  const detachPort = (): void => {
    if (boundPort) {
      boundPort.onmessage = null
      try { boundPort.close() } catch { /* ignore */ }
      boundPort = null
    }
  }

  const send = (msg: WebviewBridgeHostMessage, transfer?: Transferable[]): void => {
    if (deps.postToTarget) {
      deps.postToTarget(msg, transfer)
      return
    }
    if (boundPort) {
      boundPort.postMessage(msg, transfer ?? [])
      return
    }
    const targetWin = deps.getTargetWindow()
    if (!targetWin) return
    // Security invariant: NEVER broadcast responses, blob buffers, or reveal payloads to `*` on opaque frames!
    if (deps.expectedOrigin === 'null') {
      if (msg.type !== 'init') return
      targetWin.postMessage(msg, '*', transfer)
      return
    }
    targetWin.postMessage(msg, deps.expectedOrigin, transfer)
  }

  const sendReveal = (req: PluginRevealRequest): void => {
    if (deps.sessionPrivacy === 'sensitive' && deps.trustTier !== 'official') return
    if (req.pluginId && req.pluginId !== deps.pluginId) return
    if (req.sessionId && deps.sessionId && req.sessionId !== deps.sessionId) return
    send({
      channel: 'aa-plugin-bridge/1',
      token: deps.channelToken,
      type: 'view.revealTarget',
      payload: {
        resourceId: req.resourceId,
        ...(req.locator ? { locator: req.locator } : {}),
      },
    })
  }

  const dispatchVerifiedData = async (rawData: unknown): Promise<boolean> => {
    const raw = rawData as Partial<WebviewBridgeRequest> | null
    if (!raw || typeof raw !== 'object' || raw.channel !== 'aa-plugin-bridge/1') return false
    if (raw.token !== deps.channelToken) return false

    const reply = (ok: boolean, result?: unknown, error?: string, transfer?: Transferable[]) => {
      if (!raw.id) return
      send(
        {
          channel: 'aa-plugin-bridge/1',
          token: deps.channelToken,
          id: raw.id,
          type: 'response',
          ok,
          ...(result !== undefined ? { result } : {}),
          ...(error ? { error } : {}),
        },
        transfer,
      )
    }

    if (raw.type === 'ready') {
      deps.onReady?.()
      return true
    }

    // Hard privacy gate for non-official plugins inside `sensitive` sessions
    if (deps.sessionPrivacy === 'sensitive' && deps.trustTier !== 'official') {
      reply(false, undefined, 'E_FORBIDDEN: Non-official plugin webview actions are blocked in sensitive sessions')
      return true
    }

    const p = (raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload))
      ? raw.payload
      : {}

    if (raw.type === 'chat.insertReference' || raw.type === 'selection.changed') {
      const resourceId = typeof p['resourceId'] === 'string' ? p['resourceId'].trim() : ''
      const rawLabel = typeof p['label'] === 'string' ? p['label'] : ''
      const label = sanitizeLabel(rawLabel)
      if (!resourceId || resourceId.length > 512 || /[\x00-\x1f\x7f\\]/.test(resourceId) || resourceId.includes('..') || !label) {
        reply(false, undefined, 'E_VALIDATION: valid resourceId and label are required')
        return true
      }
      let scheme: string | undefined
      if (typeof p['scheme'] === 'string' && p['scheme'].trim()) {
        const cand = p['scheme'].trim().toLowerCase()
        if (!isSafeCustomLinkScheme(cand)) {
          reply(false, undefined, 'E_VALIDATION: invalid custom link scheme')
          return true
        }
        scheme = cand
      }
      const locator = sanitizeLocator(p['locator'])
      const ref: PluginSelectionRef = {
        kind: typeof p['kind'] === 'string' && p['kind'].trim() ? p['kind'].trim().slice(0, 64) : deps.slug,
        pluginId: deps.pluginId,
        trustTier: deps.trustTier,
        ...(typeof p['viewerId'] === 'string' && p['viewerId'].trim() ? { viewerId: p['viewerId'].trim().slice(0, 128) } : {}),
        ...(scheme ? { scheme } : {}),
        resourceId,
        label,
        ...(typeof p['quote'] === 'string' ? { quote: p['quote'].replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, 4_000) } : {}),
        ...(locator ? { locator } : {}),
        ...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
      }
      if (raw.type === 'chat.insertReference') {
        const res = requestChatInsertRef(ref, { sessionPrivacy: deps.sessionPrivacy })
        reply(res.ok, res.ok ? { inserted: true } : undefined, res.blockedByPrivacy ? 'E_FORBIDDEN' : undefined)
      } else {
        deps.onSelection?.(ref)
        reply(true, { ok: true })
      }
      return true
    }

    if (raw.type === 'chat.sendPrompt') {
      const text = typeof p['text'] === 'string' ? p['text'].trim() : ''
      if (!text) {
        reply(false, undefined, 'E_VALIDATION: prompt text is required')
        return true
      }
      const targetBotTemplate = typeof p['targetBotTemplate'] === 'string' && p['targetBotTemplate'].trim()
        ? p['targetBotTemplate'].trim().slice(0, 128)
        : undefined
      const res = requestChatSendPrompt(
        {
          pluginId: deps.pluginId,
          trustTier: deps.trustTier,
          text,
          ...(targetBotTemplate ? { targetBotTemplate } : {}),
          ...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
        },
        { sessionPrivacy: deps.sessionPrivacy },
      )
      reply(res.ok, res.ok ? { sent: true } : undefined, res.blockedByPrivacy ? 'E_FORBIDDEN' : undefined)
      return true
    }

    if (raw.type === 'ui.openViewer') {
      const viewerId = typeof p['viewerId'] === 'string' ? p['viewerId'].trim().slice(0, 128) : ''
      const resourceId = typeof p['resourceId'] === 'string' ? p['resourceId'].trim() : ''
      if (!viewerId || !resourceId || resourceId.length > 512 || /[\x00-\x1f\x7f\\]/.test(resourceId) || resourceId.includes('..')) {
        reply(false, undefined, 'E_VALIDATION: valid viewerId and resourceId are required')
        return true
      }
      const locator = sanitizeLocator(p['locator'])
      const res = emitViewerReveal(
        {
          pluginId: deps.pluginId,
          trustTier: deps.trustTier,
          viewerId,
          resourceId,
          ...(locator ? { locator } : {}),
          ...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
          openSplit: true,
        },
        { sessionPrivacy: deps.sessionPrivacy },
      )
      reply(res.ok, res.ok ? { opened: true } : undefined, res.blockedByPrivacy ? 'E_FORBIDDEN' : undefined)
      return true
    }

    if (raw.type === 'pluginApi.request') {
      const method = String(p['method'] ?? 'GET').toUpperCase()
      const subPath = String(p['path'] ?? '').replace(/^\/+/, '')
      if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method) || !isSafeRelativePluginPath(subPath)) {
        reply(false, undefined, 'E_VALIDATION: invalid pluginApi request')
        return true
      }
      // Confine `sessions/:id/...` subpaths to the host-bound sessionId when mounted in a session context
      const sessPathMatch = /^sessions\/([^/]+)(?:\/|$)/.exec(subPath)
      if (sessPathMatch && deps.sessionId) {
        let reqSessId = ''
        try { reqSessId = decodeURIComponent(sessPathMatch[1]!) } catch { reqSessId = '' }
        if (reqSessId !== deps.sessionId) {
          reply(false, undefined, 'E_FORBIDDEN: cross-session pluginApi request blocked')
          return true
        }
      }
      const hub = getHub()
      if (!hub?.url) {
        reply(false, undefined, 'E_DEVICE_OFFLINE: Hub not connected')
        return true
      }
      const baseOriginUrl = hub.url.replace(/\/+$/, '')
      const expectedPrefix = `/api/v1/plugins/${encodeURIComponent(deps.pluginId)}/api/`
      let targetUrl: URL
      try {
        const baseParsed = new URL(baseOriginUrl)
        targetUrl = new URL(`${baseOriginUrl}${expectedPrefix}${subPath}`)
        if (targetUrl.origin !== baseParsed.origin || !targetUrl.pathname.startsWith(expectedPrefix)) {
          reply(false, undefined, 'E_VALIDATION: pluginApi URL escaped plugin prefix')
          return true
        }
        // Append optional validated scalar query parameters cleanly via URLSearchParams
        if (p['query'] && typeof p['query'] === 'object' && !Array.isArray(p['query'])) {
          let count = 0
          for (const [qk, qv] of Object.entries(p['query'] as Record<string, unknown>)) {
            if (count >= 32) break
            if (!qk || qk.length > 64 || /[\x00-\x1f\x7f]/.test(qk)) continue
            if (qv === undefined || qv === null) continue
            if (typeof qv === 'string' || typeof qv === 'number' || typeof qv === 'boolean') {
              targetUrl.searchParams.set(qk, String(qv).slice(0, 512))
              count++
            }
          }
        }
      } catch {
        reply(false, undefined, 'E_VALIDATION: invalid hub URL')
        return true
      }
      try {
        const fetchFn = deps.fetchImpl ?? fetch
        const headers: Record<string, string> = { Accept: 'application/json' }
        if (hub.token) headers['Authorization'] = `Bearer ${hub.token}`
        if (deps.sessionId) headers['X-AA-Session-Id'] = deps.sessionId
        if (method !== 'GET') headers['Content-Type'] = 'application/json'
        const resp = await fetchFn(targetUrl.toString(), {
          method,
          headers,
          redirect: 'error',
          ...(method !== 'GET' && p['body'] !== undefined ? { body: JSON.stringify(p['body']) } : {}),
        })
        const data = await resp.json().catch(() => null)
        reply(resp.ok, data, resp.ok ? undefined : `HTTP ${resp.status}`)
      } catch (err) {
        reply(false, undefined, err instanceof Error ? err.message : 'pluginApi failed')
      }
      return true
    }

    if (raw.type === 'blob.readRange') {
      const blobId = typeof p['blobId'] === 'string' ? p['blobId'].trim() : ''
      const offset = Number(p['offset'])
      const length = Number(p['length'])
      if (
        !SAFE_BLOB_ID_RE.test(blobId)
        || !Number.isSafeInteger(offset)
        || !Number.isSafeInteger(length)
        || offset < 0
        || length <= 0
        || length > MAX_PDF_RANGE_CHUNK_BYTES
        || !Number.isSafeInteger(offset + length)
      ) {
        reply(false, undefined, 'E_VALIDATION: invalid blob.readRange parameters')
        return true
      }
      try {
        const { chunk, status, totalBytes } = await fetchPdfByteRange(
          {
            kind: 'plugin_blob',
            pluginId: deps.pluginId,
            blobId,
            sessionId: deps.sessionId,
            sessionPrivacy: deps.sessionPrivacy,
            isOfficial: deps.trustTier === 'official',
          },
          offset,
          offset + length,
          { fetchImpl: deps.fetchImpl },
        )
        const copy = chunk.slice().buffer
        reply(true, { status, offset, totalBytes, buffer: copy }, undefined, [copy])
      } catch (err) {
        reply(false, undefined, err instanceof Error ? err.message : 'blob.readRange failed')
      }
      return true
    }

    if (raw.type === 'ui.navigate') {
      const route = typeof p['route'] === 'string' ? p['route'].trim() : ''
      if (!isSafeSduiNavigateRoute(route)) {
        reply(false, undefined, 'E_VALIDATION: invalid route')
        return true
      }
      deps.onNavigate?.(route)
      reply(true, { ok: true })
      return true
    }

    return false
  }

  const attachPort = (port: MessagePort): void => {
    detachPort()
    boundPort = port
    port.onmessage = (ev: MessageEvent) => {
      void dispatchVerifiedData(ev.data)
    }
    port.start?.()
  }

  const handleMessage = async (ev: {
    origin: string
    source: unknown
    data: unknown
  }): Promise<boolean> => {
    const targetWin = deps.getTargetWindow()
    // Strictly fail-closed: unmounted/null target window NEVER accepts messages
    if (!targetWin || ev.source !== targetWin) return false
    if (!isValidWebviewBridgeOrigin(ev.origin, deps.expectedOrigin)) return false
    return dispatchVerifiedData(ev.data)
  }

  return { send, sendReveal, handleMessage, attachPort, detachPort }
}
