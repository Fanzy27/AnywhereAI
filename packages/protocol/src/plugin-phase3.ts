/**
 * Phase 3 Plugin Contracts (`0.2.0` Phase 3, `pluginApiVersion: '0.3-rc'`):
 *  - Multimodal `PluginContentPart` (`text`, `image`, `attachment_ref`, `citation`, `file_ref`) with strict MIME/size/path validation
 *  - Safe `ui.linkSchemes` allowlist & XSS blocklist (`javascript:`, `data:`, `vbscript:`, `file:`, etc.)
 *  - `ui.workspaceViewers` (1:1 split-screen companion viewers), `PluginViewRef`, and `replacesCoreTab: 'changes'`
 *  - `Selection <-> Reveal` bidirectional bus payload schemas
 */
import { z } from 'zod'
import {
  SduiLocalizedTextSchema,
  SduiViewSpecSchema,
  hasUnsafeSduiText,
  isSafeSduiApiPath,
  isSafeSduiNavigateRoute,
  validateSduiViewSpec,
  type SduiViewSpec,
} from './sdui.ts'

export const MAX_PLUGIN_CONTENT_PARTS = 32
export const MAX_PLUGIN_TEXT_PART_BYTES = 64 * 1024
export const MAX_PLUGIN_IMAGE_PART_BYTES = 5 * 1024 * 1024
export const ALLOWED_PLUGIN_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const
export type PluginImageMimeType = (typeof ALLOWED_PLUGIN_IMAGE_MIMES)[number]

/** Schemes strictly forbidden from plugin registration or link resolution (XSS / local file / host spoofing). */
export const BLOCKED_PLUGIN_LINK_SCHEMES: ReadonlySet<string> = new Set([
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

/** MIME types strictly forbidden on plugin `attachment_ref` / `file_ref` parts to prevent active XSS payloads. */
export const BLOCKED_PLUGIN_REF_MIMES: ReadonlySet<string> = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
  'application/ecmascript',
  'text/ecmascript',
])

const SAFE_LINK_SCHEME_RE = /^[a-z][a-z0-9+.-]{1,23}$/
const SAFE_WEB_ENTRY_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*%2e%2e)(?!.*\\)[A-Za-z0-9._/-]{1,200}\.(?:html|htm)$/i
const SAFE_RESOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/+~-]{0,255}$/
const SAFE_FILE_REF_PATH_RE = /^(?!\/)(?![A-Za-z]:)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*%2e%2e)(?!.*\\)[^\x00-\x1f\x7f]{1,1024}$/i
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function decodeBase64Prefix(b64: string, maxBytes: number): Uint8Array | null {
  const clean = b64.trim()
  if (!clean || clean.length % 4 !== 0 || !BASE64_RE.test(clean)) return null
  const prefixChars = Math.min(clean.length, Math.ceil(maxBytes / 3) * 4)
  const slice = clean.slice(0, prefixChars)
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const out: number[] = []
  for (let i = 0; i < slice.length; i += 4) {
    const c0 = alphabet.indexOf(slice[i]!)
    const c1 = alphabet.indexOf(slice[i + 1]!)
    const c2 = slice[i + 2] === '=' ? -1 : alphabet.indexOf(slice[i + 2]!)
    const c3 = slice[i + 3] === '=' ? -1 : alphabet.indexOf(slice[i + 3]!)
    if (c0 < 0 || c1 < 0 || (slice[i + 2] !== '=' && c2 < 0) || (slice[i + 3] !== '=' && c3 < 0)) return null
    out.push((c0 << 2) | (c1 >> 4))
    if (c2 >= 0) out.push(((c1 & 0x0f) << 4) | (c2 >> 2))
    if (c3 >= 0) out.push(((c2 & 0x03) << 6) | c3)
  }
  return Uint8Array.from(out.slice(0, maxBytes))
}

/** Verify actual binary magic bytes match the declared raster image MIME type (blocks HTML/SVG polyglots). */
export function hasValidPluginImageMagicBytes(mimeType: PluginImageMimeType, base64: string): boolean {
  const bytes = decodeBase64Prefix(base64, 12)
  if (!bytes) return false
  if (mimeType === 'image/png') {
    return (
      bytes.length >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    )
  }
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  }
  if (mimeType === 'image/webp') {
    return (
      bytes.length >= 12
      && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    )
  }
  return false
}

function stripControl(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i)
    if (c >= 0x20 && c !== 0x7f) out += raw[i]
  }
  return out
}

function hasForbiddenKeysDeep(val: unknown, depth = 0): boolean {
  if (depth > 8 || val === null || typeof val !== 'object') return false
  if (Array.isArray(val)) return val.some((item) => hasForbiddenKeysDeep(item, depth + 1))
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return true
    if (hasForbiddenKeysDeep((val as Record<string, unknown>)[key], depth + 1)) return true
  }
  return false
}

/**
 * Strictly validate a plugin-declared custom link scheme (e.g. `paper`, `worktree`, `pr`, `issue`).
 * Rejects control characters, uppercase/whitespace, and ALL dangerous/reserved schemes
 * (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `http:`, `https:`, `aa-plugin:`, etc.).
 */
export function isSafePluginLinkScheme(raw: string): boolean {
  if (typeof raw !== 'string') return false
  if (stripControl(raw) !== raw) return false
  const clean = raw.replace(/:$/, '')
  if (clean !== raw && !raw.endsWith(':')) return false
  if (!SAFE_LINK_SCHEME_RE.test(clean)) return false
  if (BLOCKED_PLUGIN_LINK_SCHEMES.has(clean)) return false
  return true
}

/** Validate a relative HTML entry path inside a plugin's `runtime.web.assetsDir`. */
export function isSafePluginWebEntryPath(entry: string): boolean {
  if (typeof entry !== 'string') return false
  if (stripControl(entry) !== entry) return false
  try {
    const decoded = decodeURIComponent(entry)
    if (decoded !== entry && (decoded.includes('..') || decoded.includes('\\') || decoded.startsWith('/'))) {
      return false
    }
  } catch {
    return false
  }
  return SAFE_WEB_ENTRY_RE.test(entry)
}

export interface ParsedPluginLinkUri {
  scheme: string
  resourceId: string
  fragment?: string
  query: Record<string, string>
  locator: {
    page?: number
    rect?: { x: number; y: number; width: number; height: number }
    lineStart?: number
    lineEnd?: number
    filePath?: string
    annotationId?: string
  }
}

/**
 * Safely parse a custom plugin URI such as:
 *   - `paper://vaswani2017#p=4&rect=0.1,0.2,0.5,0.1`
 *   - `paper:vaswani2017#p=4`
 *   - `worktree://alloc_123/src/app.ts#L12-L24`
 * Strictly rejects any blocked/dangerous scheme (`javascript:`, `data:`, `vbscript:`, `file:`, etc.)
 * and only accepts schemes explicitly present in `allowedSchemes` (when provided).
 */
export function parsePluginLinkUri(
  rawUri: string,
  allowedSchemes?: ReadonlySet<string> | readonly string[],
): ParsedPluginLinkUri | null {
  if (typeof rawUri !== 'string') return null
  const trimmed = rawUri.trim()
  if (!trimmed || trimmed.length > 2_048) return null
  if (stripControl(trimmed) !== trimmed) return null

  const colonIdx = trimmed.indexOf(':')
  if (colonIdx <= 0) return null
  const scheme = trimmed.slice(0, colonIdx).toLowerCase()
  if (!isSafePluginLinkScheme(scheme)) return null
  if (allowedSchemes) {
    const set = allowedSchemes instanceof Set ? allowedSchemes : new Set(allowedSchemes)
    if (!set.has(scheme)) return null
  }

  let rest = trimmed.slice(colonIdx + 1)
  if (rest.startsWith('//')) rest = rest.slice(2)
  if (!rest) return null

  let fragment: string | undefined
  const hashIdx = rest.indexOf('#')
  if (hashIdx >= 0) {
    fragment = rest.slice(hashIdx + 1)
    rest = rest.slice(0, hashIdx)
  }

  const query: Record<string, string> = {}
  const qIdx = rest.indexOf('?')
  if (qIdx >= 0) {
    const qs = rest.slice(qIdx + 1)
    rest = rest.slice(0, qIdx)
    for (const pair of qs.split('&')) {
      if (!pair) continue
      const eq = pair.indexOf('=')
      const k = eq >= 0 ? pair.slice(0, eq) : pair
      const v = eq >= 0 ? pair.slice(eq + 1) : ''
      try {
        const dk = decodeURIComponent(k)
        const dv = decodeURIComponent(v)
        if (dk && !FORBIDDEN_KEYS.has(dk) && stripControl(dk) === dk && stripControl(dv) === dv) {
          query[dk] = dv
        }
      } catch {
        // ignore malformed query param
      }
    }
  }

  let resourceId: string
  try {
    resourceId = decodeURIComponent(rest)
  } catch {
    return null
  }
  if (
    !resourceId
    || stripControl(resourceId) !== resourceId
    || resourceId.includes('..')
    || resourceId.includes('\\')
    || resourceId.startsWith('/')
  ) {
    return null
  }
  if (hasUnsafeSduiText(resourceId)) return null

  const locator: ParsedPluginLinkUri['locator'] = {}
  if (fragment) {
    // Support `#L12-L24` or `#L12`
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
            if (ann && stripControl(ann) === ann && !hasUnsafeSduiText(ann)) locator.annotationId = ann
          } catch {
            // ignore
          }
        } else if (k === 'file' || k === 'filePath') {
          try {
            const fp = decodeURIComponent(v)
            if (fp && stripControl(fp) === fp && SAFE_FILE_REF_PATH_RE.test(fp)) locator.filePath = fp
          } catch {
            // ignore
          }
        }
      }
    }
  }
  if (query['page'] && /^\d+$/.test(query['page']) && locator.page === undefined) {
    locator.page = Number(query['page'])
  }
  if (query['file'] && SAFE_FILE_REF_PATH_RE.test(query['file']) && !locator.filePath) {
    locator.filePath = query['file']
  }

  return {
    scheme,
    resourceId,
    ...(fragment ? { fragment } : {}),
    query,
    locator,
  }
}

/** Estimate exact decoded byte length of a base64 payload without allocating a Buffer. */
export function base64DecodedByteLength(b64: string): number {
  const clean = b64.trim()
  if (!clean) return 0
  if (clean.length % 4 !== 0 || !BASE64_RE.test(clean)) return -1
  let padding = 0
  if (clean.endsWith('==')) padding = 2
  else if (clean.endsWith('=')) padding = 1
  return Math.floor((clean.length * 3) / 4) - padding
}

const SafeLocatorSchema = z.object({
  page: z.number().int().min(1).max(100_000).optional(),
  rect: z.object({
    x: z.number().finite().min(0).max(10_000),
    y: z.number().finite().min(0).max(10_000),
    width: z.number().finite().min(0).max(10_000),
    height: z.number().finite().min(0).max(10_000),
  }).strict().optional(),
  lineStart: z.number().int().min(1).max(1_000_000).optional(),
  lineEnd: z.number().int().min(1).max(1_000_000).optional(),
  filePath: z.string().min(1).max(1_024).refine((p) => SAFE_FILE_REF_PATH_RE.test(p), 'invalid filePath').optional(),
  annotationId: z.string().min(1).max(128).optional(),
}).strict()

export type PluginLocator = z.infer<typeof SafeLocatorSchema>

function utf8ByteLength(str: string): number {
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i++
    } else {
      bytes += 3
    }
  }
  return bytes
}

/** Structured multimodal content parts returned by plugins or attached to turns (`0.2.0` Phase 3). */
export const PluginContentPartSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: z.string().refine(
      (s) => utf8ByteLength(s) <= MAX_PLUGIN_TEXT_PART_BYTES,
      `text part exceeds ${MAX_PLUGIN_TEXT_PART_BYTES} bytes`,
    ),
  }).strict(),
  z.object({
    type: z.literal('image'),
    mimeType: z.enum(ALLOWED_PLUGIN_IMAGE_MIMES),
    base64: z.string().min(4).refine((b64) => {
      const len = base64DecodedByteLength(b64)
      return len > 0 && len <= MAX_PLUGIN_IMAGE_PART_BYTES
    }, `image base64 must be valid and <= ${MAX_PLUGIN_IMAGE_PART_BYTES} decoded bytes`),
    alt: z.string().max(400).optional(),
    width: z.number().int().min(1).max(16_384).optional(),
    height: z.number().int().min(1).max(16_384).optional(),
  }).strict().refine(
    (v) => hasValidPluginImageMagicBytes(v.mimeType, v.base64),
    'image payload magic bytes do not match declared mimeType',
  ),
  z.object({
    type: z.literal('attachment_ref'),
    attachmentId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
    mimeType: z.string().min(3).max(120)
      .regex(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i)
      .refine((m) => !BLOCKED_PLUGIN_REF_MIMES.has(m.toLowerCase()), 'blocked dangerous mimeType'),
    caption: z.string().max(500).optional(),
  }).strict(),
  z.object({
    type: z.literal('citation'),
    scheme: z.string().min(2).max(24).refine(isSafePluginLinkScheme, 'unsafe or blocked citation scheme'),
    resourceId: z.string().min(1).max(256).refine((s) => SAFE_RESOURCE_ID_RE.test(s) && !hasUnsafeSduiText(s), 'invalid citation resourceId'),
    label: z.string().min(1).max(300).refine((s) => !hasUnsafeSduiText(s), 'unsafe citation label'),
    quote: z.string().max(4_000).optional(),
    locator: SafeLocatorSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('file_ref'),
    path: z.string().min(1).max(1_024).refine((p) => SAFE_FILE_REF_PATH_RE.test(p), 'invalid file_ref path').optional(),
    blobId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).optional(),
    pluginId: z.string().min(3).max(85).regex(/^[a-z0-9][a-z0-9._-]{2,80}$/).optional(),
    mimeType: z.string().min(3).max(120)
      .regex(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i)
      .refine((m) => !BLOCKED_PLUGIN_REF_MIMES.has(m.toLowerCase()), 'blocked dangerous mimeType')
      .optional(),
    label: z.string().max(300).optional(),
    lineStart: z.number().int().min(1).max(1_000_000).optional(),
    lineEnd: z.number().int().min(1).max(1_000_000).optional(),
  }).strict().refine((v) => Boolean(v.path || v.blobId), 'file_ref requires either path or blobId'),
])

export type PluginContentPart = z.infer<typeof PluginContentPartSchema>

export function validatePluginContentPart(input: unknown): { ok: true; value: PluginContentPart; issues: [] } | { ok: false; issues: string[] } {
  const parsed = PluginContentPartSchema.safeParse(input)
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<part>'}: ${i.message}`),
    }
  }
  return { ok: true, value: parsed.data, issues: [] }
}

export function validatePluginContentParts(input: unknown): { ok: true; value: PluginContentPart[]; issues: [] } | { ok: false; issues: string[] } {
  if (!Array.isArray(input)) {
    return { ok: false, issues: ['contentParts must be an array'] }
  }
  if (input.length > MAX_PLUGIN_CONTENT_PARTS) {
    return { ok: false, issues: [`contentParts exceeds max count ${MAX_PLUGIN_CONTENT_PARTS}`] }
  }
  const value: PluginContentPart[] = []
  const issues: string[] = []
  let totalImageBytes = 0
  for (let i = 0; i < input.length; i++) {
    const res = validatePluginContentPart(input[i])
    if (!res.ok) {
      for (const msg of res.issues) issues.push(`[${i}] ${msg}`)
      continue
    }
    if (res.value.type === 'image') {
      totalImageBytes += Math.max(0, base64DecodedByteLength(res.value.base64))
      if (totalImageBytes > MAX_PLUGIN_IMAGE_PART_BYTES * 2) {
        issues.push(`[${i}] total inline image payload exceeds ${MAX_PLUGIN_IMAGE_PART_BYTES * 2} bytes`)
        continue
      }
    }
    value.push(res.value)
  }
  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, value, issues: [] }
}

/** View specification shared by `workspaceViewers`, `inspectorTabs`, and `navItems`. */
export const PluginViewRefSchema = z.object({
  tier: z.enum(['builtin-chunk', 'sdui', 'sandboxed-webview']),
  entry: z.string().min(1).max(200).refine(isSafePluginWebEntryPath, {
    message: 'webview entry must be a safe relative .html/.htm path without traversal',
  }).optional(),
  hostNativeViewer: z.enum(['pdf', 'markdown', 'code']).optional(),
  sdui: SduiViewSpecSchema.optional(),
  mobileFallback: SduiViewSpecSchema.optional(),
}).strict().superRefine((val, ctx) => {
  if (val.tier === 'sandboxed-webview' && !val.entry && !val.hostNativeViewer) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'sandboxed-webview view requires either entry or hostNativeViewer',
      path: ['entry'],
    })
  }
  if (val.tier === 'sdui' && !val.sdui) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'sdui view requires sdui specification',
      path: ['sdui'],
    })
  }
})

export type PluginViewRef = z.infer<typeof PluginViewRefSchema>

export function validatePluginViewRef(input: unknown): { ok: true; value: PluginViewRef; issues: [] } | { ok: false; issues: string[] } {
  const parsed = PluginViewRefSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<view>'}: ${i.message}`) }
  }
  if (parsed.data.sdui) {
    const r = validateSduiViewSpec(parsed.data.sdui)
    if (!r.ok) return { ok: false, issues: r.issues }
  }
  if (parsed.data.mobileFallback) {
    const r = validateSduiViewSpec(parsed.data.mobileFallback)
    if (!r.ok) return { ok: false, issues: r.issues }
  }
  return { ok: true, value: parsed.data, issues: [] }
}

export const ReplacesCoreTabSchema = z.enum(['changes'])
export type ReplacesCoreTab = z.infer<typeof ReplacesCoreTabSchema>

/** Schema for plugin `contributes.ui.workspaceViewers` entries (`0.2.0` Phase 3). */
export const WorkspaceViewerContributionSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i),
  title: SduiLocalizedTextSchema,
  icon: z.string().min(1).max(64).refine((s) => !hasUnsafeSduiText(s), 'unsafe icon'),
  resourceSchemes: z.array(
    z.string().min(2).max(24).refine(isSafePluginLinkScheme, 'unsafe or blocked resourceScheme'),
  ).min(1).max(8),
  defaultSplitRatio: z.number().min(0.25).max(0.75).optional(),
  keepMounted: z.boolean().optional(),
  view: PluginViewRefSchema,
}).strict()

export type WorkspaceViewerContribution = z.infer<typeof WorkspaceViewerContributionSchema>

export function validateWorkspaceViewerContribution(input: unknown): { ok: true; value: WorkspaceViewerContribution; issues: [] } | { ok: false; issues: string[] } {
  const parsed = WorkspaceViewerContributionSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<viewer>'}: ${i.message}`) }
  }
  const viewCheck = validatePluginViewRef(parsed.data.view)
  if (!viewCheck.ok) return { ok: false, issues: viewCheck.issues }
  return { ok: true, value: parsed.data, issues: [] }
}

/** Schema for plugin `contributes.ui.linkSchemes` entries (`0.2.0` Phase 3). */
export const LinkSchemeContributionSchema = z.object({
  scheme: z.string().min(2).max(24).refine(isSafePluginLinkScheme, 'unsafe or blocked link scheme'),
  icon: z.string().min(1).max(64).refine((s) => !hasUnsafeSduiText(s), 'unsafe icon'),
  hoverCardEndpoint: z.string().min(1).max(256).refine(isSafeSduiApiPath, 'invalid hoverCardEndpoint').optional(),
  onClick: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('open_viewer'),
      viewerId: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i),
    }).strict(),
    z.object({
      kind: z.literal('navigate'),
      routeTemplate: z.string().min(2).max(512).refine(isSafeSduiNavigateRoute, 'unsafe routeTemplate'),
    }).strict(),
  ]),
}).strict()

export type LinkSchemeContribution = z.infer<typeof LinkSchemeContributionSchema>

export function validateLinkSchemeContribution(input: unknown): { ok: true; value: LinkSchemeContribution; issues: [] } | { ok: false; issues: string[] } {
  const parsed = LinkSchemeContributionSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<linkScheme>'}: ${i.message}`) }
  }
  return { ok: true, value: parsed.data, issues: [] }
}

/** Bidirectional `Selection <-> Reveal` bus payloads (`0.2.0` Phase 3). */
export const PluginSelectionRefSchema = z.object({
  kind: z.string().min(1).max(48),
  pluginId: z.string().min(3).max(85).optional(),
  viewerId: z.string().min(1).max(64).optional(),
  scheme: z.string().min(2).max(24).refine(isSafePluginLinkScheme, 'unsafe scheme').optional(),
  resourceId: z.string().min(1).max(256).refine((s) => !hasUnsafeSduiText(s), 'unsafe resourceId'),
  label: z.string().min(1).max(300).refine((s) => !hasUnsafeSduiText(s), 'unsafe label'),
  quote: z.string().max(4_000).optional(),
  locator: SafeLocatorSchema.optional(),
  attachmentId: z.string().min(1).max(128).optional(),
  sessionId: z.string().min(1).max(128).optional(),
  extra: z.record(z.string().max(64), z.unknown()).refine((v) => !hasForbiddenKeysDeep(v), 'forbidden keys').optional(),
}).strict()

export type PluginSelectionRef = z.infer<typeof PluginSelectionRefSchema>

export const PluginRevealRequestSchema = z.object({
  pluginId: z.string().min(3).max(85).optional(),
  viewerId: z.string().min(1).max(64).optional(),
  scheme: z.string().min(2).max(24).refine(isSafePluginLinkScheme, 'unsafe scheme').optional(),
  resourceId: z.string().min(1).max(256).refine((s) => !hasUnsafeSduiText(s), 'unsafe resourceId'),
  locator: SafeLocatorSchema.optional(),
  sessionId: z.string().min(1).max(128).optional(),
  openSplit: z.boolean().optional(),
}).strict()

export type PluginRevealRequest = z.infer<typeof PluginRevealRequestSchema>

export type { SduiViewSpec }
