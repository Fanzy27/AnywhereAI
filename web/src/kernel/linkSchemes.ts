/**
 * Safe `ui.linkSchemes` Resolver & XSS Blocklist (`0.2.0` Phase 3).
 *
 * Strictly lower-layer (`web/src/kernel/`): ZERO imports from `pages/*`.
 * Enforces strict scheme allowlisting for plugin-registered custom link schemes (e.g. `paper://`, `worktree://`)
 * while unconditionally blocking `javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `about:`,
 * control-character smuggling, and path traversal.
 */
import { emitViewerReveal, type SelectionLocator } from './selectionRevealBus'

export const BLOCKED_DANGEROUS_SCHEMES: ReadonlySet<string> = new Set([
  'javascript',
  'vbscript',
  'data',
  'file',
  'blob',
  'about',
  'chrome',
  'chrome-extension',
  'edge',
  'moz-extension',
  'filesystem',
  'view-source',
  'http',
  'https',
  'ws',
  'wss',
  'mailto',
  'tel',
  'sms',
  'ftp',
  'sftp',
  'ssh',
  'smb',
  'ms-msdt',
  'vscode',
  'aa-plugin',
  'anywhereai',
  'aa-doc',
  'aa-worker',
  'aa-session',
  'doc',
  'worker',
  'session',
  'todo',
  'event',
  'inbox',
])

const SAFE_SCHEME_RE = /^[a-z][a-z0-9+.-]{1,23}$/
const UNSAFE_TEXT_RE = /<\s*(?:script|iframe|object|embed|svg|style)\b|\bon[a-z]+\s*=|(?:javascript|vbscript|data|file)\s*:/i

export interface RegisteredLinkScheme {
  pluginId: string
  slug: string
  trustTier: 'official' | 'verified' | 'community_local'
  scheme: string
  icon: string
  hoverCardEndpoint?: string
  onClick:
    | { kind: 'open_viewer'; viewerId: string }
    | { kind: 'navigate'; routeTemplate: string }
}

export interface ParsedCustomLink {
  scheme: string
  resourceId: string
  fragment?: string
  locator: SelectionLocator
}

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) return true
  }
  return false
}

/** Validate that a scheme string is safe to register or handle as a plugin link scheme. */
export function isSafeCustomLinkScheme(raw: string): boolean {
  if (typeof raw !== 'string') return false
  if (hasControlChars(raw)) return false
  const clean = raw.replace(/:$/, '')
  if (!SAFE_SCHEME_RE.test(clean)) return false
  return !BLOCKED_DANGEROUS_SCHEMES.has(clean)
}

const DANGEROUS_URI_SCHEMES: ReadonlySet<string> = new Set([
  'javascript',
  'vbscript',
  'data',
  'file',
  'blob',
  'about',
  'filesystem',
  'view-source',
  'chrome',
  'chrome-extension',
  'edge',
  'moz-extension',
  'aa-plugin',
  'anywhereai',
  'ssh',
  'ftp',
  'sftp',
  'smb',
  'ms-msdt',
  'vscode',
])

/** True iff `rawUri` attempts to invoke a blocked dangerous scheme (`javascript:`, `data:`, `vbscript:`, `file:`, `aa-plugin:`, etc.), even with whitespace/control smuggling. */
export function isDangerousLinkUri(rawUri: string): boolean {
  if (typeof rawUri !== 'string') return true
  let stripped = ''
  for (let i = 0; i < rawUri.length; i++) {
    const c = rawUri.charCodeAt(i)
    if (c > 0x20 && c !== 0x7f) stripped += rawUri[i]
  }
  const colon = stripped.indexOf(':')
  if (colon <= 0) return false
  const scheme = stripped.slice(0, colon).toLowerCase()
  return DANGEROUS_URI_SCHEMES.has(scheme)
}

export function parseCustomPluginUri(
  rawUri: string,
  allowedSchemes: ReadonlySet<string>,
): ParsedCustomLink | null {
  if (typeof rawUri !== 'string') return null
  const trimmed = rawUri.trim()
  if (!trimmed || trimmed.length > 2_048) return null
  if (hasControlChars(trimmed) || isDangerousLinkUri(trimmed)) return null

  const colonIdx = trimmed.indexOf(':')
  if (colonIdx <= 0) return null
  const scheme = trimmed.slice(0, colonIdx).toLowerCase()
  if (!isSafeCustomLinkScheme(scheme) || !allowedSchemes.has(scheme)) return null

  let rest = trimmed.slice(colonIdx + 1)
  if (rest.startsWith('//')) rest = rest.slice(2)
  if (!rest) return null

  let fragment: string | undefined
  const hashIdx = rest.indexOf('#')
  if (hashIdx >= 0) {
    fragment = rest.slice(hashIdx + 1)
    rest = rest.slice(0, hashIdx)
  }
  const qIdx = rest.indexOf('?')
  if (qIdx >= 0) {
    rest = rest.slice(0, qIdx)
  }

  let resourceId: string
  try {
    resourceId = decodeURIComponent(rest)
  } catch {
    return null
  }
  if (!resourceId || resourceId.includes('..') || resourceId.includes('\\') || resourceId.startsWith('/')) {
    return null
  }
  if (UNSAFE_TEXT_RE.test(resourceId)) return null

  const locator: SelectionLocator = {}
  if (fragment) {
    const lineMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(fragment)
    if (lineMatch) {
      locator.lineStart = Number(lineMatch[1])
      if (lineMatch[2]) locator.lineEnd = Number(lineMatch[2])
    } else {
      for (const part of fragment.split('&')) {
        if (!part) continue
        const eq = part.indexOf('=')
        const k = (eq >= 0 ? part.slice(0, eq) : part).trim()
        const v = (eq >= 0 ? part.slice(eq + 1) : '').trim()
        if ((k === 'p' || k === 'page') && /^\d+$/.test(v)) {
          const n = Number(v)
          if (n >= 1 && n <= 100_000) locator.page = n
        } else if (k === 'rect') {
          const nums = v.split(',').map((s) => Number(s))
          if (nums.length === 4 && nums.every((n) => Number.isFinite(n) && n >= 0 && n <= 10_000)) {
            locator.rect = { x: nums[0]!, y: nums[1]!, width: nums[2]!, height: nums[3]! }
          }
        } else if ((k === 'line' || k === 'lineStart') && /^\d+$/.test(v)) {
          locator.lineStart = Number(v)
        } else if (k === 'lineEnd' && /^\d+$/.test(v)) {
          locator.lineEnd = Number(v)
        } else if (k === 'annotation' || k === 'annotationId') {
          try {
            const ann = decodeURIComponent(v)
            if (ann && !UNSAFE_TEXT_RE.test(ann)) locator.annotationId = ann
          } catch {
            // ignore
          }
        } else if (k === 'file' || k === 'filePath') {
          try {
            const fp = decodeURIComponent(v)
            if (fp && !fp.includes('..') && !fp.includes('\\') && !hasControlChars(fp)) locator.filePath = fp
          } catch {
            // ignore
          }
        }
      }
    }
  }

  return {
    scheme,
    resourceId,
    ...(fragment ? { fragment } : {}),
    locator,
  }
}

export type ResolvePluginLinkResult =
  | { matched: false; dangerous?: boolean }
  | { matched: true; blockedByPrivacy: true; scheme: string; pluginId: string }
  | { matched: true; blockedByPrivacy: false; entry: RegisteredLinkScheme; parsed: ParsedCustomLink }

export function resolvePluginLinkHref(
  href: string,
  registered: readonly RegisteredLinkScheme[],
  opts: { sessionPrivacy?: 'normal' | 'private' | 'sensitive' } = {},
): ResolvePluginLinkResult {
  if (isDangerousLinkUri(href)) return { matched: false, dangerous: true }
  const byScheme = new Map<string, RegisteredLinkScheme>()
  for (const item of registered) {
    if (!isSafeCustomLinkScheme(item.scheme)) continue
    if (!byScheme.has(item.scheme)) byScheme.set(item.scheme, item)
  }
  const parsed = parseCustomPluginUri(href, new Set(byScheme.keys()))
  if (!parsed) return { matched: false }
  const entry = byScheme.get(parsed.scheme)
  if (!entry) return { matched: false }

  if (opts.sessionPrivacy === 'sensitive' && entry.trustTier !== 'official') {
    return { matched: true, blockedByPrivacy: true, scheme: entry.scheme, pluginId: entry.pluginId }
  }
  return { matched: true, blockedByPrivacy: false, entry, parsed }
}

function inspectCustomSchemeUri(rawUri: string): { scheme: string; parsed: ParsedCustomLink | null } | null {
  if (typeof rawUri !== 'string') return null
  const trimmed = rawUri.trim()
  if (!trimmed || trimmed.length > 2_048) return null
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx <= 0) return null
  if (!trimmed.slice(colonIdx + 1).startsWith('//')) return null
  const scheme = trimmed.slice(0, colonIdx).toLowerCase()
  if (!isSafeCustomLinkScheme(scheme)) return null
  return {
    scheme,
    parsed: parseCustomPluginUri(trimmed, new Set([scheme])),
  }
}

/**
 * Dispatch a click on a custom `ui.linkSchemes` URI.
 * Returns `true` if handled (or explicitly blocked for XSS/privacy/unregistered custom scheme), `false` if unrelated.
 */
export function dispatchPluginLinkClick(
  href: string,
  registered: readonly RegisteredLinkScheme[],
  opts: {
    sessionId?: string
    sessionPrivacy?: 'normal' | 'private' | 'sensitive'
    onNavigate?: (hashRoute: string) => void
    onPrivacyBlocked?: (pluginId: string, scheme: string) => void
    onUnregisteredScheme?: (scheme: string, parsed: ParsedCustomLink) => void
  } = {},
): boolean {
  const res = resolvePluginLinkHref(href, registered, { sessionPrivacy: opts.sessionPrivacy })
  if (!res.matched) {
    if (res.dangerous === true) return true
    const custom = inspectCustomSchemeUri(href)
    if (custom) {
      const hasRegisteredHandler = registered.some((r) => r.scheme.toLowerCase() === custom.scheme)
      if (!hasRegisteredHandler && custom.parsed) {
        opts.onUnregisteredScheme?.(custom.scheme, custom.parsed)
      }
      // Always consume custom `scheme://` clicks so browsers/WebViews never throw dead external-protocol errors.
      return true
    }
    return false
  }
  if (res.blockedByPrivacy) {
    opts.onPrivacyBlocked?.(res.pluginId, res.scheme)
    return true
  }
  const { entry, parsed } = res
  if (entry.onClick.kind === 'open_viewer') {
    emitViewerReveal(
      {
        pluginId: entry.pluginId,
        trustTier: entry.trustTier,
        viewerId: entry.onClick.viewerId,
        scheme: entry.scheme,
        resourceId: parsed.resourceId,
        locator: parsed.locator,
        sessionId: opts.sessionId,
        openSplit: true,
      },
      { sessionPrivacy: opts.sessionPrivacy },
    )
    return true
  }
  let route = entry.onClick.routeTemplate.replace(':id', encodeURIComponent(parsed.resourceId))
  if (
    parsed.locator.page !== undefined
    && Number.isInteger(parsed.locator.page)
    && parsed.locator.page >= 1
    && parsed.locator.page <= 100_000
    && !/[?&]page=/.test(route)
  ) {
    route += `${route.includes('?') ? '&' : '?'}page=${parsed.locator.page}`
  }
  if (
    route.startsWith('#/')
    && !route.startsWith('#//')
    && !route.includes('..')
    && !route.includes('\\')
    && !route.includes('://')
    && !hasControlChars(route)
    && !isDangerousLinkUri(route)
    && !isDangerousLinkUri(route.slice(2))
  ) {
    opts.onNavigate?.(route)
    return true
  }
  return false
}
