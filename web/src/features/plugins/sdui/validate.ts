/**
 * Client-side defense-in-depth validator for closed 16-primitive `sdui/v1` trees (`0.2.0` Phase 2A).
 * Rejects unknown primitives, excessive depth/node counts, HTML/JS injection, and unsafe URL schemes.
 */
import {
  isSafeSduiApiPath,
  isSafeSduiNavigateRoute,
  MAX_SDUI_DEPTH,
  MAX_SDUI_NODES,
  SDUI_PRIMITIVE_SET,
  SDUI_SCHEMA_VERSION,
  stripSduiControlChars,
  type SduiAction,
  type SduiNode,
  type SduiViewSpec,
} from './types'

const UNSAFE_SCHEME_RE = /(?:^|[\s(])(?:javascript|vbscript|data|file|blob)\s*:/i
const UNSAFE_HTML_RE = /<\s*(?:script|iframe|object|embed|svg|style|link|meta|form|base|math|foreignobject)\b|\bon[a-z]+\s*=/i
const JSON_PATH_RE = /^\$(?:\.[A-Za-z0-9_-]+|\[\d+\])*$/
const FORBIDDEN_PROP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_SDUI_STRING_LEN = 16_000

export interface ClientSduiValidation {
  ok: boolean
  nodeCount: number
  maxDepth: number
  issues: string[]
}

function isSafeJsonPath(path: unknown): boolean {
  if (typeof path !== 'string' || !JSON_PATH_RE.test(path)) return false
  const segments = path.slice(1).split(/[.[\]]+/).filter(Boolean)
  return segments.every((seg) => !FORBIDDEN_PROP_KEYS.has(seg))
}

function hasForbiddenKeysDeep(val: unknown, depth = 0): boolean {
  if (depth > 8 || val === null || typeof val !== 'object') return false
  if (Array.isArray(val)) return val.some((x) => hasForbiddenKeysDeep(x, depth + 1))
  for (const k of Object.keys(val as Record<string, unknown>)) {
    if (FORBIDDEN_PROP_KEYS.has(k)) return true
    if (hasForbiddenKeysDeep((val as Record<string, unknown>)[k], depth + 1)) return true
  }
  return false
}

function isUnsafeString(val: unknown, maxLen = MAX_SDUI_STRING_LEN): boolean {
  if (typeof val !== 'string') return false
  if (val.length > maxLen) return true
  const norm = stripSduiControlChars(val)
  return UNSAFE_HTML_RE.test(norm) || UNSAFE_SCHEME_RE.test(norm)
}

function checkLocalized(val: unknown, label: string, issues: string[]): void {
  if (typeof val === 'string') {
    if (isUnsafeString(val)) issues.push(`${label}: unsafe HTML or URL scheme`)
    return
  }
  if (val && typeof val === 'object') {
    const o = val as Record<string, unknown>
    if (typeof o.zh !== 'string' || typeof o.en !== 'string') {
      issues.push(`${label}: localized text must have string zh and en`)
      return
    }
    if (isUnsafeString(o.zh) || isUnsafeString(o.en)) {
      issues.push(`${label}: unsafe HTML or URL scheme`)
    }
    return
  }
  issues.push(`${label}: expected string or { zh, en }`)
}

function checkAction(action: unknown, label: string, issues: string[]): void {
  if (!action || typeof action !== 'object') {
    issues.push(`${label}: action must be an object`)
    return
  }
  const a = action as Partial<SduiAction> & Record<string, unknown>
  switch (a.kind) {
    case 'api': {
      if (a.method !== 'POST' && a.method !== 'PATCH' && a.method !== 'DELETE') {
        issues.push(`${label}.method: invalid HTTP method`)
      }
      const p = typeof a.path === 'string' ? a.path.trim() : ''
      if (!isSafeSduiApiPath(p)) {
        issues.push(`${label}.path: unsafe relative plugin API path`)
      }
      if (a.bodyTemplate !== undefined && hasForbiddenKeysDeep(a.bodyTemplate)) {
        issues.push(`${label}.bodyTemplate: forbidden prototype key`)
      }
      if (a.confirm !== undefined) checkLocalized(a.confirm, `${label}.confirm`, issues)
      return
    }
    case 'navigate': {
      const r = typeof a.route === 'string' ? a.route : ''
      if (!isSafeSduiNavigateRoute(r)) {
        issues.push(`${label}.route: must be a safe #/ hash route`)
      }
      return
    }
    case 'open_viewer': {
      if (typeof a.viewerId !== 'string' || !a.viewerId || isUnsafeString(a.viewerId)) {
        issues.push(`${label}.viewerId: invalid`)
      }
      if (typeof a.resourceId !== 'string' || !a.resourceId || isUnsafeString(a.resourceId)) {
        issues.push(`${label}.resourceId: invalid`)
      }
      if (a.locator !== undefined && hasForbiddenKeysDeep(a.locator)) {
        issues.push(`${label}.locator: forbidden prototype key`)
      }
      return
    }
    case 'chat_insert_ref': {
      const ref = a.ref as Record<string, unknown> | undefined
      if (!ref || typeof ref !== 'object' || typeof ref.kind !== 'string' || typeof ref.id !== 'string' || typeof ref.label !== 'string') {
        issues.push(`${label}.ref: invalid reference payload`)
        return
      }
      if (isUnsafeString(ref.id) || isUnsafeString(ref.label) || isUnsafeString(ref.quote)) {
        issues.push(`${label}.ref: unsafe text`)
      }
      if (ref.locator !== undefined && hasForbiddenKeysDeep(ref.locator)) {
        issues.push(`${label}.ref.locator: forbidden prototype key`)
      }
      return
    }
    case 'chat_send_prompt': {
      if (typeof a.textTemplate !== 'string' || !a.textTemplate || isUnsafeString(a.textTemplate)) {
        issues.push(`${label}.textTemplate: invalid`)
      }
      return
    }
    default:
      issues.push(`${label}.kind: disallowed action kind "${String(a.kind)}"`)
  }
}

function walkNode(
  node: unknown,
  depth: number,
  state: { count: number; maxDepth: number; issues: string[] },
): void {
  if (depth > state.maxDepth) state.maxDepth = depth
  if (depth > MAX_SDUI_DEPTH) {
    state.issues.push(`SDUI tree exceeds maximum depth (${MAX_SDUI_DEPTH})`)
    return
  }
  if (!node || typeof node !== 'object') {
    state.issues.push('SDUI node must be an object')
    return
  }
  state.count += 1
  if (state.count > MAX_SDUI_NODES) {
    state.issues.push(`SDUI tree exceeds maximum node count (${MAX_SDUI_NODES})`)
    return
  }
  const n = node as Record<string, unknown>
  const type = typeof n.type === 'string' ? n.type : ''
  if (!SDUI_PRIMITIVE_SET.has(type)) {
    state.issues.push(`Disallowed or unknown SDUI primitive "${type}"`)
    return
  }
  if ('dangerouslySetInnerHTML' in n || 'html' in n || 'script' in n) {
    state.issues.push(`Disallowed raw HTML/script field on "${type}"`)
    return
  }

  switch (type as SduiNode['type']) {
    case 'Stack': {
      if (n.direction !== 'row' && n.direction !== 'col') state.issues.push('Stack.direction must be row or col')
      if (!Array.isArray(n.children)) { state.issues.push('Stack.children must be array'); return }
      for (const c of n.children) walkNode(c, depth + 1, state)
      return
    }
    case 'SplitPane': {
      walkNode(n.left, depth + 1, state)
      walkNode(n.right, depth + 1, state)
      return
    }
    case 'Tabs': {
      if (!Array.isArray(n.tabs) || n.tabs.length === 0) { state.issues.push('Tabs.tabs must be non-empty array'); return }
      for (const tab of n.tabs) {
        if (!tab || typeof tab !== 'object') { state.issues.push('Tabs item must be object'); continue }
        const t = tab as Record<string, unknown>
        if (typeof t.id !== 'string' || !t.id) state.issues.push('Tab.id required')
        checkLocalized(t.label, 'Tab.label', state.issues)
        walkNode(t.content, depth + 1, state)
      }
      return
    }
    case 'Grid': {
      if (n.cols !== 1 && n.cols !== 2 && n.cols !== 3) state.issues.push('Grid.cols must be 1, 2, or 3')
      if (!Array.isArray(n.children)) { state.issues.push('Grid.children must be array'); return }
      for (const c of n.children) walkNode(c, depth + 1, state)
      return
    }
    case 'Text':
    case 'Markdown': {
      if (typeof n.value !== 'string' || isUnsafeString(n.value)) {
        state.issues.push(`${type}.value must be safe string`)
      }
      return
    }
    case 'Badge': {
      if (typeof n.label !== 'string' || isUnsafeString(n.label)) state.issues.push('Badge.label must be safe string')
      return
    }
    case 'KeyValueList': {
      if (!Array.isArray(n.items)) { state.issues.push('KeyValueList.items must be array'); return }
      for (const item of n.items) {
        if (!item || typeof item !== 'object') { state.issues.push('KeyValueList item invalid'); continue }
        const kv = item as Record<string, unknown>
        checkLocalized(kv.label, 'KeyValueList.label', state.issues)
        if (typeof kv.value !== 'string' || isUnsafeString(kv.value)) state.issues.push('KeyValueList.value unsafe')
      }
      return
    }
    case 'DataList': {
      if (!isSafeJsonPath(n.itemsPath)) {
        state.issues.push('DataList.itemsPath must be valid safe JSONPath')
      }
      if (n.groupBy !== undefined && (typeof n.groupBy !== 'string' || !/^[A-Za-z0-9_-]+$/.test(n.groupBy) || FORBIDDEN_PROP_KEYS.has(n.groupBy))) {
        state.issues.push('DataList.groupBy invalid or forbidden key')
      }
      if (n.itemAction !== undefined) checkAction(n.itemAction, 'DataList.itemAction', state.issues)
      if (n.emptyText !== undefined) checkLocalized(n.emptyText, 'DataList.emptyText', state.issues)
      walkNode(n.itemTemplate, depth + 1, state)
      return
    }
    case 'CodeDiffBlock': {
      if (!isSafeJsonPath(n.diffPath)) {
        state.issues.push('CodeDiffBlock.diffPath must be valid safe JSONPath')
      }
      if (n.inlineAction !== undefined) checkAction(n.inlineAction, 'CodeDiffBlock.inlineAction', state.issues)
      return
    }
    case 'StatMetric': {
      checkLocalized(n.label, 'StatMetric.label', state.issues)
      if (typeof n.value !== 'string' || isUnsafeString(n.value)) state.issues.push('StatMetric.value unsafe')
      if (n.delta !== undefined && (typeof n.delta !== 'string' || isUnsafeString(n.delta))) state.issues.push('StatMetric.delta unsafe')
      return
    }
    case 'Image': {
      const att = typeof n.attachmentId === 'string' ? n.attachmentId.trim() : ''
      const bp = typeof n.blobPath === 'string' ? n.blobPath.trim() : ''
      if (!att && !bp) {
        state.issues.push('Image requires attachmentId or blobPath')
        return
      }
      if (att && !isSafeJsonPath(att) && (att.includes('://') || isUnsafeString(att) || att.includes('..') || att.includes('/') || att.includes('\\'))) {
        state.issues.push('Image.attachmentId unsafe')
      }
      if (bp && !isSafeJsonPath(bp) && (bp.includes('://') || bp.startsWith('//') || bp.startsWith('/') || isUnsafeString(bp) || bp.includes('..') || /%2e%2e/i.test(bp) || bp.includes('\\'))) {
        state.issues.push('Image.blobPath must be relative plugin blob path (external URLs disallowed)')
      }
      if (n.alt !== undefined && (typeof n.alt !== 'string' || isUnsafeString(n.alt, 300))) {
        state.issues.push('Image.alt unsafe')
      }
      return
    }
    case 'Form': {
      const fieldsObj = n.fields && typeof n.fields === 'object' && !Array.isArray(n.fields)
        ? (n.fields as Record<string, unknown>)
        : null
      const keys = fieldsObj ? Object.keys(fieldsObj) : []
      if (!fieldsObj || keys.length === 0 || keys.length > 40) {
        state.issues.push('Form.fields must be non-empty object (<=40 fields)')
      } else {
        for (const fk of keys) {
          if (FORBIDDEN_PROP_KEYS.has(fk) || !/^[A-Za-z0-9_-]{1,64}$/.test(fk)) {
            state.issues.push(`Form.fields.${fk}: invalid or forbidden key`)
            continue
          }
          const field = fieldsObj[fk]
          if (!field || typeof field !== 'object') {
            state.issues.push(`Form.fields.${fk}: must be object`)
            continue
          }
          const f = field as Record<string, unknown>
          checkLocalized(f.title, `Form.fields.${fk}.title`, state.issues)
          if (f.description !== undefined) checkLocalized(f.description, `Form.fields.${fk}.description`, state.issues)
        }
      }
      checkLocalized(n.submitLabel, 'Form.submitLabel', state.issues)
      checkAction(n.submitAction, 'Form.submitAction', state.issues)
      return
    }
    case 'ActionButton': {
      checkLocalized(n.label, 'ActionButton.label', state.issues)
      checkAction(n.action, 'ActionButton.action', state.issues)
      return
    }
    case 'SelectFilter': {
      if (typeof n.paramKey !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(n.paramKey) || FORBIDDEN_PROP_KEYS.has(n.paramKey)) {
        state.issues.push('SelectFilter.paramKey invalid')
      }
      if (!Array.isArray(n.options) || n.options.length === 0 || n.options.length > 100) {
        state.issues.push('SelectFilter.options must be non-empty (<=100)')
      } else {
        for (const opt of n.options) {
          if (!opt || typeof opt !== 'object') { state.issues.push('SelectFilter.option invalid'); continue }
          const o = opt as Record<string, unknown>
          if (typeof o.value !== 'string' || isUnsafeString(o.value, 200)) state.issues.push('SelectFilter.option.value unsafe')
          checkLocalized(o.label, 'SelectFilter.option.label', state.issues)
        }
      }
      return
    }
    case 'EmptyState': {
      checkLocalized(n.title, 'EmptyState.title', state.issues)
      if (n.description !== undefined) checkLocalized(n.description, 'EmptyState.description', state.issues)
      if (n.primaryAction !== undefined) checkAction(n.primaryAction, 'EmptyState.primaryAction', state.issues)
      return
    }
  }
}

export function validateSduiNodeClient(node: unknown): ClientSduiValidation {
  const state = { count: 0, maxDepth: 0, issues: [] as string[] }
  walkNode(node, 1, state)
  return { ok: state.issues.length === 0, nodeCount: state.count, maxDepth: state.maxDepth, issues: state.issues }
}

export function validateSduiViewSpecClient(spec: unknown): ClientSduiValidation {
  if (!spec || typeof spec !== 'object') {
    return { ok: false, nodeCount: 0, maxDepth: 0, issues: ['SDUI view spec must be an object'] }
  }
  const s = spec as Partial<SduiViewSpec> & Record<string, unknown>
  const issues: string[] = []
  if (s.schemaVersion !== SDUI_SCHEMA_VERSION) {
    issues.push(`Unsupported SDUI schemaVersion "${String(s.schemaVersion)}"`)
  }
  if (s.dataEndpoint !== undefined) {
    const ep = typeof s.dataEndpoint === 'string' ? s.dataEndpoint.trim() : ''
    if (!isSafeSduiApiPath(ep)) {
      issues.push('Invalid SDUI dataEndpoint')
    }
  }
  const tree = validateSduiNodeClient(s.root)
  return {
    ok: issues.length === 0 && tree.ok,
    nodeCount: tree.nodeCount,
    maxDepth: tree.maxDepth,
    issues: [...issues, ...tree.issues],
  }
}
