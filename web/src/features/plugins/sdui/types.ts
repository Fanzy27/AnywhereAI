/**
 * Closed 16-Primitive `sdui/v1` Frontend Types, Safe JSONPath Resolver & Whitelisted Image URL Builder.
 * (`0.2.0` Phase 2A, `design-final.md` §3.2.A)
 */
import type { LocalizedText } from '../../../lib/api/plugins'

export const SDUI_SCHEMA_VERSION = 'sdui/1' as const
export const MAX_SDUI_DEPTH = 12
export const MAX_SDUI_NODES = 250

export const SDUI_LAYOUT_PRIMITIVES = ['Stack', 'SplitPane', 'Tabs', 'Grid'] as const
export const SDUI_DISPLAY_PRIMITIVES = [
  'Text',
  'Markdown',
  'Badge',
  'KeyValueList',
  'DataList',
  'CodeDiffBlock',
  'StatMetric',
  'Image',
] as const
export const SDUI_INTERACTIVE_PRIMITIVES = ['Form', 'ActionButton', 'SelectFilter', 'EmptyState'] as const

export const SDUI_PRIMITIVES = [
  ...SDUI_LAYOUT_PRIMITIVES,
  ...SDUI_DISPLAY_PRIMITIVES,
  ...SDUI_INTERACTIVE_PRIMITIVES,
] as const

export type SduiPrimitiveType = (typeof SDUI_PRIMITIVES)[number]
export const SDUI_PRIMITIVE_SET: ReadonlySet<string> = new Set(SDUI_PRIMITIVES)

export interface SduiFormField {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'
  title: LocalizedText
  description?: LocalizedText
  default?: unknown
  enum?: Array<string | number | boolean>
  min?: number
  max?: number
  minimum?: number
  maximum?: number
  required?: boolean
  secret?: boolean
  scope?: 'global' | 'project' | 'bot'
  uiWidget?: 'text' | 'textarea' | 'password' | 'select' | 'toggle' | 'cron' | 'path-picker' | 'bot-picker'
}

export type SduiAction =
  | { kind: 'api'; method: 'POST' | 'PATCH' | 'DELETE'; path: string; bodyTemplate?: Record<string, unknown>; confirm?: LocalizedText; optimistic?: boolean }
  | { kind: 'navigate'; route: string }
  | { kind: 'open_viewer'; viewerId: string; resourceId: string; locator?: Record<string, unknown> }
  | { kind: 'chat_insert_ref'; ref: { kind: string; id: string; label: string; quote?: string; locator?: Record<string, unknown>; attachmentId?: string } }
  | { kind: 'chat_send_prompt'; textTemplate: string; targetBotTemplate?: string }

export type SduiNode =
  // 4 Layout
  | { type: 'Stack'; direction: 'row' | 'col'; gap?: 'xs' | 'sm' | 'md' | 'lg'; children: SduiNode[] }
  | { type: 'SplitPane'; ratio?: number; left: SduiNode; right: SduiNode }
  | { type: 'Tabs'; tabs: Array<{ id: string; label: LocalizedText; content: SduiNode }> }
  | { type: 'Grid'; cols: 1 | 2 | 3; children: SduiNode[] }
  // 8 Display
  | { type: 'Text'; value: string; variant?: 'title' | 'body' | 'muted' | 'mono'; maxLines?: number }
  | { type: 'Markdown'; value: string; maxHeightPx?: number }
  | { type: 'Badge'; label: string; tone?: 'neutral' | 'info' | 'ok' | 'warn' | 'alert' }
  | { type: 'KeyValueList'; items: Array<{ label: LocalizedText; value: string; mono?: boolean }> }
  | { type: 'DataList'; itemsPath: string; searchable?: boolean; groupBy?: string; itemAction?: SduiAction; itemTemplate: SduiNode; emptyText?: LocalizedText }
  | { type: 'CodeDiffBlock'; diffPath: string; language?: string; maxLines?: number; inlineAction?: SduiAction }
  | { type: 'StatMetric'; label: LocalizedText; value: string; delta?: string; tone?: 'neutral' | 'ok' | 'warn' | 'alert' }
  | { type: 'Image'; attachmentId?: string; blobPath?: string; alt?: string; maxHeightPx?: number }
  // 4 Interactive
  | { type: 'Form'; fields: Record<string, SduiFormField>; submitLabel: LocalizedText; submitAction: SduiAction }
  | { type: 'ActionButton'; label: LocalizedText; icon?: string; variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; action: SduiAction }
  | { type: 'SelectFilter'; paramKey: string; options: Array<{ value: string; label: LocalizedText }>; defaultValue?: string }
  | { type: 'EmptyState'; icon?: string; title: LocalizedText; description?: LocalizedText; primaryAction?: SduiAction }

export interface SduiViewSpec {
  schemaVersion: 'sdui/1'
  dataEndpoint?: string
  refreshOnEvent?: string
  root: SduiNode
}

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SAFE_ATTACHMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,128}$/
const SAFE_BLOB_PATH_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*%2e%2e)(?!.*\\)[A-Za-z0-9._:/@$-]{1,512}$/i
const UNSAFE_SCHEME_RE = /(?:^|[\s(])(?:javascript|vbscript|data|file|blob)\s*:/i
const SAFE_HASH_ROUTE_RE = /^#\/[A-Za-z0-9._:@$/?=&%+~-]{0,512}$/
const SAFE_REL_API_RE = /^[A-Za-z0-9._:@$/?=&%+~-]{1,512}$/

export function stripSduiControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0x20 && code !== 0x7f) out += value[i]
  }
  return out
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function isSafeSduiApiPath(path: string): boolean {
  const clean = path.trim()
  if (!clean || stripSduiControlChars(clean) !== clean) return false
  if (!SAFE_REL_API_RE.test(clean)) return false
  if (clean.startsWith('/') || clean.startsWith('//') || clean.includes('://')) return false
  const decoded = stripSduiControlChars(safeDecode(clean))
  if (clean.includes('..') || decoded.includes('..') || /%2e%2e/i.test(clean) || clean.includes('\\') || decoded.includes('\\')) return false
  if (decoded.startsWith('/') || decoded.includes('://')) return false
  if (UNSAFE_SCHEME_RE.test(clean) || UNSAFE_SCHEME_RE.test(decoded)) return false
  return true
}

export function isSafeSduiNavigateRoute(route: string): boolean {
  if (!route || stripSduiControlChars(route) !== route) return false
  if (!SAFE_HASH_ROUTE_RE.test(route) || route.startsWith('#//')) return false
  const decoded = stripSduiControlChars(safeDecode(route))
  if (route.includes('..') || decoded.includes('..') || /%2e%2e/i.test(route) || route.includes('\\') || decoded.includes('\\')) return false
  if (UNSAFE_SCHEME_RE.test(route) || UNSAFE_SCHEME_RE.test(decoded)) return false
  return true
}

/** Safely resolve a JSONPath (`$.a.b[0].c`) against `data` without prototype traversal. */
export function resolveJsonPath(data: unknown, rawPath: string): unknown {
  if (typeof rawPath !== 'string') return undefined
  const path = rawPath.trim()
  if (path === '$') return data
  if (!path.startsWith('$.') && !path.startsWith('$[')) return undefined
  let cur: unknown = data
  let rest = path.slice(1)
  while (rest.length > 0 && cur !== null && cur !== undefined) {
    if (rest.startsWith('.')) {
      rest = rest.slice(1)
      const m = /^([A-Za-z0-9_-]+)/.exec(rest)
      if (!m) return undefined
      const key = m[1]!
      if (FORBIDDEN_PATH_KEYS.has(key)) return undefined
      if (typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, key)) return undefined
      cur = (cur as Record<string, unknown>)[key]
      rest = rest.slice(key.length)
    } else if (rest.startsWith('[')) {
      const m = /^\[(\d+)\]/.exec(rest)
      if (!m || !Array.isArray(cur)) return undefined
      const idx = Number(m[1])
      cur = cur[idx]
      rest = rest.slice(m[0].length)
    } else {
      return undefined
    }
  }
  return rest.length === 0 ? cur : undefined
}

/** Resolve string value or template (`$.field`, inline `$.field`, or `:sessionId` route params). */
export function interpolateSduiString(
  raw: string,
  data: unknown,
  params?: Record<string, string | undefined>,
): string {
  const trimmed = raw.trim()
  if (/^\$(?:\.[A-Za-z0-9_-]+|\[\d+\])+$/.test(trimmed)) {
    const val = resolveJsonPath(data, trimmed)
    if (val === undefined || val === null) return ''
    return typeof val === 'string' ? val : String(val)
  }
  let out = raw.replace(/\$(?:\.[A-Za-z0-9_-]+|\[\d+\])+/g, (match) => {
    const val = resolveJsonPath(data, match)
    if (val === undefined || val === null) return ''
    return typeof val === 'string' ? val : String(val)
  })
  if (params) {
    out = out.replace(/:([A-Za-z0-9_]+)/g, (match, key: string) => {
      const v = params[key]
      return v !== undefined ? encodeURIComponent(v) : match
    })
  }
  return out
}

/** Resolve any nested object/string templates for SDUI action payloads. */
export function resolveSduiTemplateObject(
  template: Record<string, unknown> | undefined,
  data: unknown,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (extra) {
    for (const [ek, ev] of Object.entries(extra)) {
      if (FORBIDDEN_PATH_KEYS.has(ek)) continue
      out[ek] = ev
    }
  }
  if (!template) return out
  // Merge form/extra values on top of view data so Form bodyTemplate (`$.title`) reads submitted inputs first
  const lookupScope: unknown =
    extra && Object.keys(extra).length > 0
      ? {
          ...(data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {}),
          ...out,
        }
      : data
  for (const [k, v] of Object.entries(template)) {
    if (FORBIDDEN_PATH_KEYS.has(k)) continue
    if (typeof v === 'string') {
      if (/^\$(?:\.[A-Za-z0-9_-]+|\[\d+\])+$/.test(v.trim())) {
        out[k] = resolveJsonPath(lookupScope, v.trim())
      } else {
        out[k] = interpolateSduiString(v, lookupScope)
      }
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = resolveSduiTemplateObject(v as Record<string, unknown>, lookupScope)
    } else {
      out[k] = v
    }
  }
  return out
}

/**
 * Resolve a strictly whitelisted Hub-relative API URL for the zero-script `Image` primitive.
 * NEVER permits external `http(s)://`, `javascript:`, `data:`, `blob:`, or path traversal URLs.
 */
export function resolveWhitelistedSduiImagePath(
  pluginId: string,
  node: { attachmentId?: string; blobPath?: string },
  data: unknown,
): string | null {
  if (node.attachmentId) {
    const id = interpolateSduiString(node.attachmentId, data).trim()
    if (!id || stripSduiControlChars(id) !== id || !SAFE_ATTACHMENT_RE.test(id)) return null
    return `/api/v1/attachments/${encodeURIComponent(id)}`
  }
  if (node.blobPath) {
    const bp = interpolateSduiString(node.blobPath, data).trim()
    const decoded = stripSduiControlChars(safeDecode(bp))
    if (
      !bp
      || stripSduiControlChars(bp) !== bp
      || bp.includes('://')
      || bp.startsWith('//')
      || bp.startsWith('/')
      || decoded.includes('://')
      || decoded.startsWith('//')
      || decoded.startsWith('/')
      || decoded.includes('..')
      || decoded.includes('\\')
      || UNSAFE_SCHEME_RE.test(bp)
      || UNSAFE_SCHEME_RE.test(decoded)
      || !SAFE_BLOB_PATH_RE.test(bp)
    ) return null
    const cleanBlobId = bp.replace(/^blobs\//, '')
    const decodedBlobId = safeDecode(cleanBlobId)
    if (!cleanBlobId || cleanBlobId.includes('/') || cleanBlobId.includes('..') || decodedBlobId.includes('/') || decodedBlobId.includes('..')) return null
    return `/api/v1/plugins/${encodeURIComponent(pluginId)}/blobs/${encodeURIComponent(cleanBlobId)}`
  }
  return null
}
