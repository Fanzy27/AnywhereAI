/**
 * Closed 16-Primitive Server-Driven UI (`sdui/v1`) Schema & Security Validator (`0.2.0` Phase 2A).
 *
 * Design invariants (`design-final.md` §3.2.A):
 *  - Strictly whitelisted 16 orthogonal primitives:
 *      4 Layout:      Stack, SplitPane, Tabs, Grid
 *      8 Display:     Text, Markdown, Badge, KeyValueList, DataList (with itemAction), CodeDiffBlock, StatMetric, Image
 *      4 Interactive: Form, ActionButton, SelectFilter, EmptyState
 *  - Zero arbitrary HTML / JS / script tags / inline event handlers / external image tracking URLs.
 *  - Strict bounded tree depth (`<= 12`) and total node count (`<= 250`) to prevent recursion/DoS attacks.
 *  - Strict safe scheme enforcement on all actions (`api`, `navigate`, `open_viewer`, `chat_insert_ref`, `chat_send_prompt`)
 *    and `Image` sources (`attachmentId` or relative `blobPath` only).
 */
import { z } from 'zod'

export const SDUI_SCHEMA_VERSION = 'sdui/1' as const
export const MAX_SDUI_DEPTH = 12
export const MAX_SDUI_NODES = 250
export const MAX_SDUI_STRING_LEN = 16_000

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

const UNSAFE_SCHEME_RE = /(?:^|[\s(])(?:javascript|vbscript|data|file|blob)\s*:/i
const UNSAFE_HTML_RE = /<\s*(?:script|iframe|object|embed|svg|style|link|meta|form|base|math|foreignobject)\b|\bon[a-z]+\s*=/i
const SAFE_HASH_ROUTE_RE = /^#\/[A-Za-z0-9._:@$/?=&%+~-]{0,512}$/
const SAFE_RELATIVE_API_PATH_RE = /^[A-Za-z0-9._:@$/?=&%+~-]{1,512}$/
const SAFE_ATTACHMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,128}$/
const SAFE_BLOB_PATH_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*%2e%2e)(?!.*\\)[A-Za-z0-9._:/@$-]{1,512}$/i
const JSON_PATH_RE = /^\$(?:\.[A-Za-z0-9_-]+|\[\d+\])*$/
const FORBIDDEN_PROP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function stripControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0x20 && code !== 0x7f) out += value[i]
  }
  return out
}

function safeDecodeForTraversalCheck(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function isSafeSduiJsonPath(path: string): boolean {
  if (!JSON_PATH_RE.test(path)) return false
  const segments = path.slice(1).split(/[.[\]]+/).filter(Boolean)
  return segments.every((seg) => !FORBIDDEN_PROP_KEYS.has(seg))
}

function hasForbiddenObjectKeysDeep(val: unknown, depth = 0): boolean {
  if (depth > 8 || val === null || typeof val !== 'object') return false
  if (Array.isArray(val)) return val.some((item) => hasForbiddenObjectKeysDeep(item, depth + 1))
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (FORBIDDEN_PROP_KEYS.has(key)) return true
    if (hasForbiddenObjectKeysDeep((val as Record<string, unknown>)[key], depth + 1)) return true
  }
  return false
}

export function hasUnsafeSduiText(value: string): boolean {
  const normalized = stripControlChars(value)
  return UNSAFE_HTML_RE.test(normalized) || UNSAFE_SCHEME_RE.test(normalized)
}

export function isSafeSduiNavigateRoute(route: string): boolean {
  const normalized = stripControlChars(route)
  if (normalized !== route) return false
  if (!SAFE_HASH_ROUTE_RE.test(route)) return false
  if (route.startsWith('#//')) return false
  const decoded = stripControlChars(safeDecodeForTraversalCheck(route))
  if (UNSAFE_SCHEME_RE.test(route) || UNSAFE_SCHEME_RE.test(decoded)) return false
  if (route.includes('..') || decoded.includes('..') || /%2e%2e/i.test(route) || route.includes('\\') || decoded.includes('\\')) return false
  return true
}

export function isSafeSduiApiPath(path: string): boolean {
  const clean = path.trim()
  if (stripControlChars(clean) !== clean) return false
  if (!SAFE_RELATIVE_API_PATH_RE.test(clean)) return false
  if (clean.startsWith('/') || clean.startsWith('//') || clean.includes('://')) return false
  const decoded = stripControlChars(safeDecodeForTraversalCheck(clean))
  if (clean.includes('..') || decoded.includes('..') || /%2e%2e/i.test(clean) || clean.includes('\\') || decoded.includes('\\')) return false
  if (decoded.startsWith('/') || decoded.includes('://')) return false
  if (UNSAFE_SCHEME_RE.test(clean) || UNSAFE_SCHEME_RE.test(decoded)) return false
  return true
}

export function isSafeSduiImageAttachmentId(id: string): boolean {
  if (isSafeSduiJsonPath(id)) return true
  return SAFE_ATTACHMENT_ID_RE.test(id) && !hasUnsafeSduiText(id)
}

export function isSafeSduiImageBlobPath(path: string): boolean {
  if (isSafeSduiJsonPath(path)) return true
  if (stripControlChars(path) !== path) return false
  const decoded = stripControlChars(safeDecodeForTraversalCheck(path))
  if (path.includes('://') || path.startsWith('//') || decoded.includes('://') || decoded.startsWith('//') || decoded.startsWith('/') || decoded.includes('..') || decoded.includes('\\') || hasUnsafeSduiText(path) || hasUnsafeSduiText(decoded)) return false
  return SAFE_BLOB_PATH_RE.test(path)
}

const SafeString = (maxLen = MAX_SDUI_STRING_LEN) =>
  z.string().max(maxLen).refine((v) => !hasUnsafeSduiText(v), {
    message: 'SDUI text must not contain script/HTML tags or unsafe URL schemes',
  })

export const SduiLocalizedTextSchema = z.union([
  SafeString(2_000),
  z.object({
    zh: SafeString(2_000),
    en: SafeString(2_000),
  }).strict(),
])
export type SduiLocalizedText = z.infer<typeof SduiLocalizedTextSchema>

export const SduiFormFieldSchema = z.object({
  type: z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object']),
  title: SduiLocalizedTextSchema,
  description: SduiLocalizedTextSchema.optional(),
  default: z.unknown().optional(),
  enum: z.array(z.union([z.string().max(200), z.number(), z.boolean()])).max(100).optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  minimum: z.number().finite().optional(),
  maximum: z.number().finite().optional(),
  required: z.boolean().optional(),
  secret: z.boolean().optional(),
  scope: z.enum(['global', 'project', 'bot']).optional(),
  uiWidget: z.enum(['text', 'textarea', 'password', 'select', 'toggle', 'cron', 'path-picker', 'bot-picker']).optional(),
}).strict()
export type SduiFormField = z.infer<typeof SduiFormFieldSchema>

export const SduiActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('api'),
    method: z.enum(['POST', 'PATCH', 'DELETE']),
    path: z.string().min(1).max(512).refine(isSafeSduiApiPath, {
      message: 'SDUI api action path must be a safe relative plugin API path',
    }),
    bodyTemplate: z.record(z.string().max(100), z.unknown()).refine((v) => !hasForbiddenObjectKeysDeep(v), {
      message: 'SDUI api bodyTemplate must not contain prototype keys',
    }).optional(),
    confirm: SduiLocalizedTextSchema.optional(),
    optimistic: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('navigate'),
    route: z.string().min(2).max(512).refine(isSafeSduiNavigateRoute, {
      message: 'SDUI navigate route must be a safe in-app hash route starting with #/',
    }),
  }).strict(),
  z.object({
    kind: z.literal('open_viewer'),
    viewerId: z.string().min(1).max(120).regex(/^[A-Za-z0-9._:-]+$/),
    resourceId: SafeString(512).refine((v) => v.length > 0),
    locator: z.record(z.string().max(64), z.unknown()).refine((v) => !hasForbiddenObjectKeysDeep(v), {
      message: 'SDUI locator must not contain prototype keys',
    }).optional(),
  }).strict(),
  z.object({
    kind: z.literal('chat_insert_ref'),
    ref: z.object({
      kind: z.string().min(1).max(64).regex(/^[a-z0-9._-]+$/i),
      id: SafeString(256).refine((v) => v.length > 0),
      label: SafeString(512).refine((v) => v.length > 0),
      quote: SafeString(4_000).optional(),
      locator: z.record(z.string().max(64), z.unknown()).refine((v) => !hasForbiddenObjectKeysDeep(v), {
        message: 'SDUI locator must not contain prototype keys',
      }).optional(),
      attachmentId: z.string().min(1).max(128).refine(isSafeSduiImageAttachmentId, {
        message: 'Invalid attachmentId in chat_insert_ref',
      }).optional(),
    }).strict(),
  }).strict(),
  z.object({
    kind: z.literal('chat_send_prompt'),
    textTemplate: SafeString(8_000).refine((v) => v.length > 0),
    targetBotTemplate: z.string().min(1).max(160).regex(/^[a-z0-9._:-]+$/i).optional(),
  }).strict(),
])
export type SduiAction = z.infer<typeof SduiActionSchema>

export type SduiNode =
  // Layout (4)
  | { type: 'Stack'; direction: 'row' | 'col'; gap?: 'xs' | 'sm' | 'md' | 'lg' | undefined; children: SduiNode[] }
  | { type: 'SplitPane'; ratio?: number | undefined; left: SduiNode; right: SduiNode }
  | { type: 'Tabs'; tabs: Array<{ id: string; label: SduiLocalizedText; content: SduiNode }> }
  | { type: 'Grid'; cols: 1 | 2 | 3; children: SduiNode[] }
  // Display (8)
  | { type: 'Text'; value: string; variant?: 'title' | 'body' | 'muted' | 'mono' | undefined; maxLines?: number | undefined }
  | { type: 'Markdown'; value: string; maxHeightPx?: number | undefined }
  | { type: 'Badge'; label: string; tone?: 'neutral' | 'info' | 'ok' | 'warn' | 'alert' | undefined }
  | { type: 'KeyValueList'; items: Array<{ label: SduiLocalizedText; value: string; mono?: boolean | undefined }> }
  | { type: 'DataList'; itemsPath: string; searchable?: boolean | undefined; groupBy?: string | undefined; itemAction?: SduiAction | undefined; itemTemplate: SduiNode; emptyText?: SduiLocalizedText | undefined }
  | { type: 'CodeDiffBlock'; diffPath: string; language?: string | undefined; maxLines?: number | undefined; inlineAction?: SduiAction | undefined }
  | { type: 'StatMetric'; label: SduiLocalizedText; value: string; delta?: string | undefined; tone?: 'neutral' | 'ok' | 'warn' | 'alert' | undefined }
  | { type: 'Image'; attachmentId?: string | undefined; blobPath?: string | undefined; alt?: string | undefined; maxHeightPx?: number | undefined }
  // Interactive (4)
  | { type: 'Form'; fields: Record<string, SduiFormField>; submitLabel: SduiLocalizedText; submitAction: SduiAction }
  | { type: 'ActionButton'; label: SduiLocalizedText; icon?: string | undefined; variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | undefined; action: SduiAction }
  | { type: 'SelectFilter'; paramKey: string; options: Array<{ value: string; label: SduiLocalizedText }>; defaultValue?: string | undefined }
  | { type: 'EmptyState'; icon?: string | undefined; title: SduiLocalizedText; description?: SduiLocalizedText | undefined; primaryAction?: SduiAction | undefined }

export const SduiNodeSchema: z.ZodType<SduiNode> = z.lazy(() =>
  z.discriminatedUnion('type', [
    // 4 Layout primitives
    z.object({
      type: z.literal('Stack'),
      direction: z.enum(['row', 'col']),
      gap: z.enum(['xs', 'sm', 'md', 'lg']).optional(),
      children: z.array(SduiNodeSchema).max(60),
    }).strict(),
    z.object({
      type: z.literal('SplitPane'),
      ratio: z.number().min(0.15).max(0.85).optional(),
      left: SduiNodeSchema,
      right: SduiNodeSchema,
    }).strict(),
    z.object({
      type: z.literal('Tabs'),
      tabs: z.array(z.object({
        id: z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/),
        label: SduiLocalizedTextSchema,
        content: SduiNodeSchema,
      }).strict()).min(1).max(16),
    }).strict(),
    z.object({
      type: z.literal('Grid'),
      cols: z.union([z.literal(1), z.literal(2), z.literal(3)]),
      children: z.array(SduiNodeSchema).max(60),
    }).strict(),

    // 8 Display primitives
    z.object({
      type: z.literal('Text'),
      value: SafeString(MAX_SDUI_STRING_LEN),
      variant: z.enum(['title', 'body', 'muted', 'mono']).optional(),
      maxLines: z.number().int().min(1).max(50).optional(),
    }).strict(),
    z.object({
      type: z.literal('Markdown'),
      value: SafeString(MAX_SDUI_STRING_LEN),
      maxHeightPx: z.number().int().min(40).max(2_400).optional(),
    }).strict(),
    z.object({
      type: z.literal('Badge'),
      label: SafeString(200),
      tone: z.enum(['neutral', 'info', 'ok', 'warn', 'alert']).optional(),
    }).strict(),
    z.object({
      type: z.literal('KeyValueList'),
      items: z.array(z.object({
        label: SduiLocalizedTextSchema,
        value: SafeString(2_000),
        mono: z.boolean().optional(),
      }).strict()).max(100),
    }).strict(),
    z.object({
      type: z.literal('DataList'),
      itemsPath: z.string().min(1).max(200).refine(isSafeSduiJsonPath, {
        message: 'itemsPath must be a valid safe JSONPath like $.items',
      }),
      searchable: z.boolean().optional(),
      groupBy: z.string().min(1).max(120).regex(/^[A-Za-z0-9_-]+$/).refine((k) => !FORBIDDEN_PROP_KEYS.has(k), {
        message: 'groupBy must not use forbidden prototype keys',
      }).optional(),
      itemAction: SduiActionSchema.optional(),
      itemTemplate: SduiNodeSchema,
      emptyText: SduiLocalizedTextSchema.optional(),
    }).strict(),
    z.object({
      type: z.literal('CodeDiffBlock'),
      diffPath: z.string().min(1).max(200).refine(isSafeSduiJsonPath, {
        message: 'diffPath must be a valid safe JSONPath like $.unifiedDiff',
      }),
      language: z.string().min(1).max(40).regex(/^[a-z0-9._+-]+$/i).optional(),
      maxLines: z.number().int().min(1).max(5_000).optional(),
      inlineAction: SduiActionSchema.optional(),
    }).strict(),
    z.object({
      type: z.literal('StatMetric'),
      label: SduiLocalizedTextSchema,
      value: SafeString(200),
      delta: SafeString(120).optional(),
      tone: z.enum(['neutral', 'ok', 'warn', 'alert']).optional(),
    }).strict(),
    z.object({
      type: z.literal('Image'),
      attachmentId: z.string().min(1).max(128).refine(isSafeSduiImageAttachmentId, {
        message: 'Image attachmentId must be a safe attachment identifier or JSONPath',
      }).optional(),
      blobPath: z.string().min(1).max(512).refine(isSafeSduiImageBlobPath, {
        message: 'Image blobPath must be a safe relative plugin blob path or JSONPath (no external URLs)',
      }).optional(),
      alt: SafeString(300).optional(),
      maxHeightPx: z.number().int().min(24).max(1_600).optional(),
    }).strict().refine((img) => Boolean(img.attachmentId || img.blobPath), {
      message: 'Image requires either attachmentId or blobPath',
    }),

    // 4 Interactive primitives
    z.object({
      type: z.literal('Form'),
      fields: z.record(z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/), SduiFormFieldSchema)
        .refine((f) => Object.keys(f).length > 0 && Object.keys(f).length <= 40 && Object.keys(f).every((k) => !FORBIDDEN_PROP_KEYS.has(k)), {
          message: 'Form must define between 1 and 40 safe fields',
        }),
      submitLabel: SduiLocalizedTextSchema,
      submitAction: SduiActionSchema,
    }).strict(),
    z.object({
      type: z.literal('ActionButton'),
      label: SduiLocalizedTextSchema,
      icon: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/i).optional(),
      variant: z.enum(['primary', 'secondary', 'ghost', 'danger']).optional(),
      action: SduiActionSchema,
    }).strict(),
    z.object({
      type: z.literal('SelectFilter'),
      paramKey: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/).refine((k) => !FORBIDDEN_PROP_KEYS.has(k), {
        message: 'SelectFilter.paramKey must not use forbidden prototype keys',
      }),
      options: z.array(z.object({
        value: SafeString(200),
        label: SduiLocalizedTextSchema,
      }).strict()).min(1).max(100),
      defaultValue: SafeString(200).optional(),
    }).strict(),
    z.object({
      type: z.literal('EmptyState'),
      icon: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/i).optional(),
      title: SduiLocalizedTextSchema,
      description: SduiLocalizedTextSchema.optional(),
      primaryAction: SduiActionSchema.optional(),
    }).strict(),
  ]),
)

export const SduiViewSpecSchema = z.object({
  schemaVersion: z.literal(SDUI_SCHEMA_VERSION),
  dataEndpoint: z.string().min(1).max(512).refine(isSafeSduiApiPath, {
    message: 'dataEndpoint must be a safe relative plugin API path',
  }).optional(),
  refreshOnEvent: z.string().min(1).max(128).regex(/^[a-z0-9._:-]+$/i).optional(),
  root: SduiNodeSchema,
}).strict()
export type SduiViewSpec = z.infer<typeof SduiViewSpecSchema>

export interface SduiValidationResult<T> {
  ok: boolean
  value?: T
  nodeCount: number
  maxDepth: number
  issues: string[]
}

function measureTree(node: unknown, depth: number, state: { count: number; maxDepth: number; errors: string[] }): void {
  if (depth > state.maxDepth) state.maxDepth = depth
  if (depth > MAX_SDUI_DEPTH) {
    state.errors.push(`SDUI tree exceeds max depth ${MAX_SDUI_DEPTH}`)
    return
  }
  if (!node || typeof node !== 'object') return
  state.count += 1
  if (state.count > MAX_SDUI_NODES) {
    state.errors.push(`SDUI tree exceeds max node count ${MAX_SDUI_NODES}`)
    return
  }
  const n = node as Record<string, unknown>
  const type = typeof n['type'] === 'string' ? n['type'] : ''
  if (!SDUI_PRIMITIVE_SET.has(type)) {
    state.errors.push(`Unknown or disallowed SDUI primitive "${type}"`)
    return
  }
  if (type === 'Stack' || type === 'Grid') {
    const children = Array.isArray(n['children']) ? n['children'] : []
    for (const c of children) {
      if (state.errors.length >= 10) return
      measureTree(c, depth + 1, state)
    }
  } else if (type === 'SplitPane') {
    measureTree(n['left'], depth + 1, state)
    measureTree(n['right'], depth + 1, state)
  } else if (type === 'Tabs') {
    const tabs = Array.isArray(n['tabs']) ? n['tabs'] : []
    for (const t of tabs) {
      if (state.errors.length >= 10) return
      if (t && typeof t === 'object') {
        measureTree((t as Record<string, unknown>)['content'], depth + 1, state)
      }
    }
  } else if (type === 'DataList') {
    measureTree(n['itemTemplate'], depth + 1, state)
  }
}

export function validateSduiNode(input: unknown): SduiValidationResult<SduiNode> {
  const stats = { count: 0, maxDepth: 0, errors: [] as string[] }
  measureTree(input, 1, stats)
  if (stats.errors.length > 0) {
    return { ok: false, nodeCount: stats.count, maxDepth: stats.maxDepth, issues: stats.errors }
  }
  const parsed = SduiNodeSchema.safeParse(input)
  if (!parsed.success) {
    return {
      ok: false,
      nodeCount: stats.count,
      maxDepth: stats.maxDepth,
      issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
    }
  }
  return { ok: true, value: parsed.data, nodeCount: stats.count, maxDepth: stats.maxDepth, issues: [] }
}

export function validateSduiViewSpec(input: unknown): SduiValidationResult<SduiViewSpec> {
  if (!input || typeof input !== 'object') {
    return { ok: false, nodeCount: 0, maxDepth: 0, issues: ['SDUI spec must be an object'] }
  }
  const root = (input as Record<string, unknown>)['root']
  const stats = { count: 0, maxDepth: 0, errors: [] as string[] }
  measureTree(root, 1, stats)
  if (stats.errors.length > 0) {
    return { ok: false, nodeCount: stats.count, maxDepth: stats.maxDepth, issues: stats.errors }
  }
  const parsed = SduiViewSpecSchema.safeParse(input)
  if (!parsed.success) {
    return {
      ok: false,
      nodeCount: stats.count,
      maxDepth: stats.maxDepth,
      issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
    }
  }
  return { ok: true, value: parsed.data, nodeCount: stats.count, maxDepth: stats.maxDepth, issues: [] }
}

/** Schema for plugin `contributes.ui.draftSessionOptions` entries (`0.2.0` Phase 2B). */
export const SduiDraftSessionOptionSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i),
  label: SduiLocalizedTextSchema,
  icon: SafeString(64).optional(),
  when: z.object({
    workspaceContains: z.array(SafeString(120)).max(20).optional(),
    hasProject: z.boolean().optional(),
  }).strict().optional(),
  fields: z.record(
    z.string().min(1).max(64).refine((k) => !FORBIDDEN_PROP_KEYS.has(k), 'forbidden field key'),
    SduiFormFieldSchema,
  ).refine((rec) => Object.keys(rec).length >= 1 && Object.keys(rec).length <= 16, {
    message: 'draftSessionOptions.fields must declare between 1 and 16 fields',
  }),
}).strict()

export type SduiDraftSessionOption = z.infer<typeof SduiDraftSessionOptionSchema>

export function validateDraftSessionOption(input: unknown): { ok: true; value: SduiDraftSessionOption; issues: [] } | { ok: false; issues: string[] } {
  const parsed = SduiDraftSessionOptionSchema.safeParse(input)
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
    }
  }
  return { ok: true, value: parsed.data, issues: [] }
}
