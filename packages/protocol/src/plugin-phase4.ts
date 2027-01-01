/**
 * Phase 4 Plugin Contracts (`0.2.0` Phase 4, SDK `1.0.0` freeze):
 *  - Symmetric Plugin Data Migration Contract (`migration: { export, import, fullResyncMethod }`,
 *    also accepting canonical `exportMethod` / `importMethod` aliases) + JSON Schema & bundle validation
 *  - Dynamic `ui.starterPrompts` contribution contract (enabling zero-domain-leak `ChiefStarterPrompts`)
 *  - Device-side Plugin Lifecycle Sync (`node.plugin.sync` for `VaultReplica` linkage with `anywhere.docs`)
 *  - Strict `vault_only -> read_only` effective code-write-policy resolver
 */
import { z } from 'zod'
import {
  SduiLocalizedTextSchema,
  hasUnsafeSduiText,
  isSafeSduiNavigateRoute,
  type SduiLocalizedText,
} from './sdui.ts'

export const SUPPORTED_PLUGIN_API_VERSIONS = ['0.1-alpha', '0.2-beta', '0.3-rc', '1.0'] as const
export type PluginApiVersion = (typeof SUPPORTED_PLUGIN_API_VERSIONS)[number]
export const PLUGIN_SDK_FROZEN_API_VERSION = '1.0' as const
export const PLUGIN_MIGRATION_FORMAT_VERSION = 'aa-plugin-migration/1' as const
export const MAX_PLUGIN_MIGRATION_BYTES = 16 * 1024 * 1024
export const MAX_PLUGIN_MIGRATION_DEPENDS_ON = 16
export const MAX_MIGRATION_NESTING_DEPTH = 24
export const MAX_MIGRATION_COUNTS_KEYS = 64
export const MAX_STARTER_PROMPTS_PER_PLUGIN = 8

const SAFE_MIGRATION_METHOD_RE = /^[a-zA-Z][a-zA-Z0-9._:-]{0,95}$/
const SAFE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,80}$/
const SAFE_STARTER_PROMPT_ID_RE = /^[a-z][a-z0-9_.-]{1,63}$/
const SAFE_SHA256_HEX_RE = /^[a-f0-9]{64}$/
const SAFE_CAPABILITY_ID_RE = /^[a-z][a-z0-9._-]{1,80}$/
const SAFE_CAPABILITY_METHOD_RE = /^[a-zA-Z][a-zA-Z0-9._:-]{0,80}$/
const SAFE_DOMAIN_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
const SAFE_PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const SAFE_VERB_RE = /^[a-z][a-z0-9._-]{1,63}$/
const SAFE_NAV_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const SAFE_NAV_ROUTE_RE = /^\/?[a-z0-9][a-z0-9/_-]{0,127}$/
const SAFE_ICON_RE = /^[a-zA-Z0-9._-]{1,48}$/
const SEMVER_LITERAL_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const ALLOWED_STRING_PERMISSIONS = new Set([
  'storage:kv',
  'storage:sqlite',
  'storage:blobs',
  'session:read',
  'session:lifecycle',
  'workspace:allocate',
  'browser:capture_active_session',
  'ai:inject:bots',
  'ai:inject:user-sessions',
  'ai:assist',
  'bot:register',
  'bots:wake',
  'events:emit',
  'scheduler:jobs',
  'notifications:send',
  'routes:http',
])

const ALLOWED_PUBLIC_EVENT_TOPICS = new Set([
  'session.opened',
  'session.turnEnded',
  'session.archived',
  'docs.committed',
  'project.created',
  'project.updated',
  'workspace.released',
  'dispatch.created',
])
const SAFE_PLUGIN_EVENT_TOPIC_RE = /^plugin:[a-z0-9][a-z0-9._-]{2,80}:[a-z][a-z0-9._-]{0,63}$/

const ALLOWED_CORE_SLOT_OVERRIDES = new Set(['storage.bot_memory', 'home.layout_source'])

/**
 * Fail-closed prototype-key & nesting depth detector.
 * Returns `true` (reject) if any forbidden key (`__proto__`, `constructor`, `prototype`),
 * cycle, or nesting depth beyond `maxDepth` is encountered.
 */
export function hasForbiddenKeysDeep(
  val: unknown,
  depth = 0,
  maxDepth = MAX_MIGRATION_NESTING_DEPTH,
  seen = new WeakSet<object>(),
): boolean {
  if (val === null || typeof val !== 'object') return false
  if (depth > maxDepth) return true
  if (seen.has(val)) return true
  seen.add(val)
  try {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (hasForbiddenKeysDeep(item, depth + 1, maxDepth, seen)) return true
      }
      return false
    }
    const obj = val as Record<string, unknown>
    for (const key of Object.keys(obj)) {
      if (FORBIDDEN_KEYS.has(key)) return true
      if (hasForbiddenKeysDeep(obj[key], depth + 1, maxDepth, seen)) return true
    }
    return false
  } finally {
    seen.delete(val)
  }
}

/**
 * Normalize and deeply validate a JSON-serializable migration value without stripping
 * legitimate domain keys (such as `source` or `actor`).
 *
 * Fail-closed on:
 *  - nesting depth > `maxDepth` (blocks stack-overflow DoS)
 *  - circular references
 *  - forbidden prototype keys (`__proto__`, `constructor`, `prototype`)
 *  - non-JSON primitives (`bigint`, `function`, `symbol`, `NaN`, `Infinity`, `-Infinity`)
 *
 * Normalizes `Date`/`.toJSON()`, converts `undefined` array elements to `null`, omits `undefined`
 * object properties, and normalizes `-0` to `0` so wire JSON and canonical JSON match 1:1.
 */
export function sanitizeMigrationValue(
  val: unknown,
  opts: { maxDepth?: number } = {},
): unknown {
  const maxDepth = opts.maxDepth ?? MAX_MIGRATION_NESTING_DEPTH
  const seen = new WeakSet<object>()
  const walk = (node: unknown, depth: number): unknown => {
    if (depth > maxDepth) {
      throw new Error(`migration payload exceeds maximum nesting depth (${maxDepth})`)
    }
    if (node === null || typeof node === 'boolean' || typeof node === 'string') return node
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) {
        throw new Error('migration payload contains non-finite number')
      }
      return Object.is(node, -0) ? 0 : node
    }
    if (node === undefined) return undefined
    if (typeof node !== 'object') {
      throw new Error(`migration payload contains unsupported value type "${typeof node}"`)
    }
    if (seen.has(node)) {
      throw new Error('migration payload contains circular reference')
    }
    seen.add(node)
    try {
      const maybeToJson = (node as { toJSON?: unknown }).toJSON
      if (typeof maybeToJson === 'function') {
        return walk(maybeToJson.call(node), depth + 1)
      }
      if (Array.isArray(node)) {
        const out: unknown[] = new Array(node.length)
        for (let i = 0; i < node.length; i++) {
          const item = walk(node[i], depth + 1)
          out[i] = item === undefined ? null : item
        }
        return out
      }
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(node as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(key)) {
          throw new Error(`migration payload contains forbidden prototype key "${key}"`)
        }
        const cleaned = walk((node as Record<string, unknown>)[key], depth + 1)
        if (cleaned !== undefined) {
          Object.defineProperty(out, key, {
            value: cleaned,
            enumerable: true,
            configurable: true,
            writable: true,
          })
        }
      }
      return out
    } finally {
      seen.delete(node)
    }
  }
  return walk(val, 0)
}

/**
 * Deterministic canonical JSON serializer with bounded recursion, cycle guard, sorted keys,
 * `.toJSON()` normalization, and array `undefined -> null` parity with standard `JSON.stringify`.
 */
export function canonicalJsonStringify(
  value: unknown,
  maxDepth = MAX_MIGRATION_NESTING_DEPTH,
): string {
  const sanitized = sanitizeMigrationValue(value, { maxDepth })
  const serialize = (node: unknown, depth: number): string => {
    if (depth > maxDepth) {
      throw new Error(`canonical JSON exceeds maximum nesting depth (${maxDepth})`)
    }
    if (node === null || node === undefined) return 'null'
    if (typeof node !== 'object') return JSON.stringify(node)
    if (Array.isArray(node)) {
      return `[${node.map((item) => serialize(item, depth + 1)).join(',')}]`
    }
    const obj = node as Record<string, unknown>
    const keys = Object.keys(obj).sort()
    const entries: string[] = []
    for (const k of keys) {
      const v = obj[k]
      if (v === undefined) continue
      entries.push(`${JSON.stringify(k)}:${serialize(v, depth + 1)}`)
    }
    return `{${entries.join(',')}}`
  }
  return serialize(sanitized, 0)
}

export interface MigrationChecksumEnvelope {
  formatVersion: string
  pluginId: string
  schemaVersion: number
  includeSensitive: boolean
  payload: Record<string, unknown>
}

/**
 * Build the canonical authenticated envelope string hashed into `PluginMigrationBundle.checksumSha256`.
 * Binds `formatVersion`, `pluginId`, `schemaVersion`, `includeSensitive`, and `payload` together so
 * flipping `includeSensitive` or swapping `pluginId` invalidates the digest.
 */
export function buildMigrationChecksumCanonicalJson(
  envelope: MigrationChecksumEnvelope,
  maxDepth = MAX_MIGRATION_NESTING_DEPTH,
): string {
  return canonicalJsonStringify(
    {
      formatVersion: envelope.formatVersion,
      pluginId: envelope.pluginId,
      schemaVersion: envelope.schemaVersion,
      includeSensitive: envelope.includeSensitive,
      payload: envelope.payload,
    },
    maxDepth,
  )
}

export function validateMigrationCounts(
  raw: unknown,
): { ok: true; counts: Record<string, number> } | { ok: false; issue: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, issue: 'counts must be a plain object' }
  }
  const keys = Object.keys(raw as Record<string, unknown>)
  if (keys.length > MAX_MIGRATION_COUNTS_KEYS) {
    return { ok: false, issue: `counts exceeds max ${MAX_MIGRATION_COUNTS_KEYS} keys` }
  }
  const clean: Record<string, number> = {}
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k)) return { ok: false, issue: `counts contains forbidden key "${k}"` }
    if (!k || k.length > 64) return { ok: false, issue: `invalid counts key "${k}"` }
    const v = (raw as Record<string, unknown>)[k]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || !Number.isSafeInteger(v)) {
      return { ok: false, issue: `counts.${k} must be a non-negative safe integer` }
    }
    Object.defineProperty(clean, k, { value: v, enumerable: true, configurable: true, writable: true })
  }
  return { ok: true, counts: clean }
}

/** Validate SemVer range syntax (matching Core `semver.ts` comparator grammar). */
export function isValidSemverRangeSyntax(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 128) return false
  const clauses = trimmed.split('||').map((s) => s.trim())
  if (clauses.length === 0 || clauses.some((c) => !c)) return false
  for (const clause of clauses) {
    const tokens = clause.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return false
    for (const tok of tokens) {
      if (tok === '*') continue
      if (tok.startsWith('^') || tok.startsWith('~')) {
        if (!SEMVER_LITERAL_RE.test(tok.slice(1))) return false
        continue
      }
      const m = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(tok)
      if (!m || !SEMVER_LITERAL_RE.test(m[2]!)) return false
    }
  }
  return true
}

/** Validate `manifest.permissions` entries strictly against the frozen SDK v1.0 schema. */
export function validatePluginPermissions(
  raw: unknown,
  opts: { isOfficial?: boolean } = {},
): { ok: true } | { ok: false; issues: string[] } {
  if (!Array.isArray(raw)) return { ok: false, issues: ['permissions must be an array'] }
  if (raw.length > 64) return { ok: false, issues: ['permissions exceeds maximum of 64 entries'] }
  const issues: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]
    if (typeof entry === 'string') {
      if (!ALLOWED_STRING_PERMISSIONS.has(entry)) {
        issues.push(`permissions[${i}]: unknown permission "${entry}"`)
      }
      continue
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      issues.push(`permissions[${i}]: must be a permission string or descriptor object`)
      continue
    }
    const obj = entry as Record<string, unknown>
    const kind = obj['kind']
    if (kind === 'network:outbound') {
      const domains = obj['domains']
      if (!Array.isArray(domains) || domains.length === 0 || domains.length > 64) {
        issues.push(`permissions[${i}].domains: must be a non-empty array of <= 64 hostnames`)
      } else {
        for (const d of domains) {
          const trimmed = typeof d === 'string' ? d.trim() : ''
          const wildcardAllowed = opts.isOfficial === true && trimmed === '*'
          if (typeof d !== 'string' || (!wildcardAllowed && !SAFE_DOMAIN_RE.test(trimmed))) {
            issues.push(`permissions[${i}].domains: invalid hostname "${String(d)}"`)
          }
        }
      }
    } else if (kind === 'oauth:connector') {
      const providers = obj['providers']
      if (!Array.isArray(providers) || providers.length === 0 || providers.length > 32) {
        issues.push(`permissions[${i}].providers: must be a non-empty array of <= 32 providers`)
      } else {
        for (const p of providers) {
          if (typeof p !== 'string' || !SAFE_PROVIDER_RE.test(p.trim())) {
            issues.push(`permissions[${i}].providers: invalid provider "${String(p)}"`)
          }
        }
      }
    } else if (kind === 'device:verbs') {
      const verbs = obj['verbs']
      if (!Array.isArray(verbs) || verbs.length === 0 || verbs.length > 32) {
        issues.push(`permissions[${i}].verbs: must be a non-empty array of <= 32 device verbs`)
      } else {
        for (const v of verbs) {
          if (typeof v !== 'string' || !SAFE_VERB_RE.test(v.trim())) {
            issues.push(`permissions[${i}].verbs: invalid verb "${String(v)}"`)
          }
        }
      }
    } else if (kind === 'capability:consume') {
      const cap = obj['capability']
      if (typeof cap !== 'string' || !SAFE_CAPABILITY_ID_RE.test(cap.trim())) {
        issues.push(`permissions[${i}].capability: invalid capability id "${String(cap)}"`)
      }
    } else if (kind === 'events:subscribe') {
      const topics = obj['topics']
      if (!Array.isArray(topics) || topics.length === 0 || topics.length > 32) {
        issues.push(`permissions[${i}].topics: must be a non-empty array of <= 32 event topics`)
      } else {
        for (const t of topics) {
          const trimmed = typeof t === 'string' ? t.trim() : ''
          const validTopic = ALLOWED_PUBLIC_EVENT_TOPICS.has(trimmed) || SAFE_PLUGIN_EVENT_TOPIC_RE.test(trimmed)
          if (typeof t !== 'string' || !validTopic) {
            issues.push(`permissions[${i}].topics: disallowed or wildcard event topic "${String(t)}"`)
          }
        }
      }
    } else {
      issues.push(`permissions[${i}].kind: unknown permission kind "${String(kind)}"`)
    }
  }
  return issues.length === 0 ? { ok: true } : { ok: false, issues }
}

/** Validate `manifest.capabilities` declarations and enforce official-only `overridesCoreSlot`. */
export function validatePluginCapabilities(
  raw: unknown,
  opts: { isOfficial: boolean },
): { ok: true } | { ok: false; issues: string[] } {
  if (raw === undefined) return { ok: true }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, issues: ['capabilities must be an object'] }
  }
  const obj = raw as Record<string, unknown>
  const issues: string[] = []
  if (obj['provides'] !== undefined) {
    if (!Array.isArray(obj['provides']) || obj['provides'].length > 32) {
      issues.push('capabilities.provides must be an array of <= 32 items')
    } else {
      for (let i = 0; i < obj['provides'].length; i++) {
        const p = obj['provides'][i] as Record<string, unknown> | null
        if (!p || typeof p !== 'object' || Array.isArray(p)) {
          issues.push(`capabilities.provides[${i}] must be an object`)
          continue
        }
        if (typeof p['id'] !== 'string' || !SAFE_CAPABILITY_ID_RE.test(p['id'])) {
          issues.push(`capabilities.provides[${i}].id is invalid`)
        }
        if (typeof p['version'] !== 'string' || !SEMVER_LITERAL_RE.test(p['version'])) {
          issues.push(`capabilities.provides[${i}].version must be valid SemVer`)
        }
        if (!Array.isArray(p['methods']) || p['methods'].some((m) => typeof m !== 'string' || !SAFE_CAPABILITY_METHOD_RE.test(m))) {
          issues.push(`capabilities.provides[${i}].methods must be an array of valid method names`)
        }
        if (p['overridesCoreSlot'] !== undefined) {
          if (!opts.isOfficial) {
            issues.push(`capabilities.provides[${i}].overridesCoreSlot is restricted to official plugins`)
          } else if (typeof p['overridesCoreSlot'] !== 'string' || !ALLOWED_CORE_SLOT_OVERRIDES.has(p['overridesCoreSlot'])) {
            issues.push(`capabilities.provides[${i}].overridesCoreSlot "${String(p['overridesCoreSlot'])}" is invalid`)
          }
        }
      }
    }
  }
  for (const field of ['requires', 'optional'] as const) {
    const arr = obj[field]
    if (arr === undefined) continue
    if (!Array.isArray(arr) || arr.length > 32) {
      issues.push(`capabilities.${field} must be an array of <= 32 items`)
      continue
    }
    for (let i = 0; i < arr.length; i++) {
      const req = arr[i] as Record<string, unknown> | null
      if (!req || typeof req !== 'object' || Array.isArray(req)) {
        issues.push(`capabilities.${field}[${i}] must be an object`)
        continue
      }
      if (typeof req['capability'] !== 'string' || !SAFE_CAPABILITY_ID_RE.test(req['capability'])) {
        issues.push(`capabilities.${field}[${i}].capability is invalid`)
      }
      if (!isValidSemverRangeSyntax(req['versionRange'])) {
        issues.push(`capabilities.${field}[${i}].versionRange is invalid SemVer range`)
      }
    }
  }
  if (obj['conflicts'] !== undefined) {
    if (!Array.isArray(obj['conflicts']) || obj['conflicts'].length > 32 || obj['conflicts'].some((c) => typeof c !== 'string' || !SAFE_PLUGIN_ID_RE.test(c))) {
      issues.push('capabilities.conflicts must be an array of valid plugin IDs')
    }
  }
  return issues.length === 0 ? { ok: true } : { ok: false, issues }
}

/** Validate `manifest.contributes.ui.navItems` safely (route traversal/XSS, slug binding & officialRouteAlias gate). */
export function validatePluginNavItems(
  raw: unknown,
  opts: { isOfficial: boolean; slug?: string },
): { ok: true } | { ok: false; issues: string[] } {
  if (raw === undefined) return { ok: true }
  if (!Array.isArray(raw) || raw.length > 16) {
    return { ok: false, issues: ['ui.navItems must be an array of <= 16 items'] }
  }
  const issues: string[] = []
  const seenIds = new Set<string>()
  const placements = new Set(['primary', 'secondary', 'mobile-more'])
  const cleanSlug = typeof opts.slug === 'string' ? opts.slug.trim().toLowerCase() : ''
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      issues.push(`ui.navItems[${i}] must be an object`)
      continue
    }
    const id = item['id']
    if (typeof id !== 'string' || !SAFE_NAV_ID_RE.test(id)) {
      issues.push(`ui.navItems[${i}].id is invalid`)
    } else if (seenIds.has(id)) {
      issues.push(`ui.navItems[${i}].id "${id}" is duplicated`)
    } else {
      seenIds.add(id)
    }
    const route = item['route']
    if (
      typeof route !== 'string'
      || !SAFE_NAV_ROUTE_RE.test(route)
      || route.includes('..')
      || route.includes('//')
    ) {
      issues.push(`ui.navItems[${i}].route "${String(route)}" is unsafe`)
    } else if (!opts.isOfficial && cleanSlug) {
      const norm = route.replace(/^\/+/, '')
      if (!norm.startsWith(`p/${cleanSlug}/`) || norm.length <= `p/${cleanSlug}/`.length) {
        issues.push(`ui.navItems[${i}].route "${route}" must stay scoped under "p/${cleanSlug}/" for non-official plugins`)
      }
    }
    if (item['order'] !== undefined) {
      const ord = item['order']
      if (typeof ord !== 'number' || !Number.isFinite(ord) || !Number.isInteger(ord) || ord < -1000 || ord > 10000) {
        issues.push(`ui.navItems[${i}].order must be an integer between -1000 and 10000`)
      }
    }
    if (item['officialRouteAlias'] !== undefined) {
      if (!opts.isOfficial) {
        issues.push(`ui.navItems[${i}].officialRouteAlias is restricted to official plugins`)
      } else if (typeof item['officialRouteAlias'] !== 'string' || !SAFE_NAV_ID_RE.test(item['officialRouteAlias'])) {
        issues.push(`ui.navItems[${i}].officialRouteAlias is invalid`)
      }
    }
    if (typeof item['icon'] !== 'string' || !SAFE_ICON_RE.test(item['icon'])) {
      issues.push(`ui.navItems[${i}].icon is invalid`)
    }
    if (typeof item['placement'] !== 'string' || !placements.has(item['placement'])) {
      issues.push(`ui.navItems[${i}].placement is invalid`)
    }
    const labelRes = SduiLocalizedTextSchema.safeParse(item['label'])
    if (!labelRes.success) {
      issues.push(`ui.navItems[${i}].label is invalid`)
    } else {
      const lbl = labelRes.data
      if (typeof lbl === 'string' ? hasUnsafeSduiText(lbl) : (hasUnsafeSduiText(lbl.zh) || hasUnsafeSduiText(lbl.en))) {
        issues.push(`ui.navItems[${i}].label contains unsafe text`)
      }
    }
  }
  return issues.length === 0 ? { ok: true } : { ok: false, issues }
}

// ── 1. Symmetric Plugin Migration Contract (`migration: { export, import, fullResyncMethod }`) ───────────────

export const PluginMigrationContractSchema = z.object({
  /** Schema revision of the plugin's exported payload (defaults to 1). */
  schemaVersion: z.number().int().min(1).max(1_000).default(1),
  /** Optional plugin IDs that must be imported before this plugin during full migrations. */
  dependsOn: z.array(z.string().regex(SAFE_PLUGIN_ID_RE)).max(MAX_PLUGIN_MIGRATION_DEPENDS_ON).optional(),
  /** Export method name (concise alias for `exportMethod`). */
  export: z.string().regex(SAFE_MIGRATION_METHOD_RE).optional(),
  /** Canonical export method name (design-final.md §3.1). */
  exportMethod: z.string().regex(SAFE_MIGRATION_METHOD_RE).optional(),
  /** Import method name (concise alias for `importMethod`). */
  import: z.string().regex(SAFE_MIGRATION_METHOD_RE).optional(),
  /** Canonical import method name (design-final.md §3.1). */
  importMethod: z.string().regex(SAFE_MIGRATION_METHOD_RE).optional(),
  /** Optional full reconciliation method invoked after Outbox cursor expiry or manual resync. */
  fullResyncMethod: z.string().regex(SAFE_MIGRATION_METHOD_RE).optional(),
  /** Optional per-plugin payload byte cap (never exceeds kernel MAX_PLUGIN_MIGRATION_BYTES). */
  maxPayloadBytes: z.number().int().min(1024).max(MAX_PLUGIN_MIGRATION_BYTES).optional(),
}).strict()

export interface PluginMigrationContract {
  schemaVersion?: number | undefined
  dependsOn?: string[] | undefined
  export?: string | undefined
  exportMethod?: string | undefined
  import?: string | undefined
  importMethod?: string | undefined
  fullResyncMethod?: string | undefined
  maxPayloadBytes?: number | undefined
}

export interface NormalizedPluginMigrationContract {
  schemaVersion: number
  dependsOn: string[]
  exportMethod: string
  importMethod: string
  fullResyncMethod?: string | undefined
  maxPayloadBytes: number
}

export function validatePluginMigrationContract(
  raw: unknown,
): { ok: true; contract: NormalizedPluginMigrationContract } | { ok: false; issues: string[] } {
  if (hasForbiddenKeysDeep(raw)) {
    return { ok: false, issues: ['migration contract contains forbidden prototype key'] }
  }
  const parsed = PluginMigrationContractSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => `${i.path.join('.') || 'migration'}: ${i.message}`),
    }
  }
  const d = parsed.data
  const issues: string[] = []
  if (d.export && d.exportMethod && d.export !== d.exportMethod) {
    issues.push('migration.export and migration.exportMethod must match when both are provided')
  }
  if (d.import && d.importMethod && d.import !== d.importMethod) {
    issues.push('migration.import and migration.importMethod must match when both are provided')
  }
  const exportMethod = d.exportMethod ?? d.export
  const importMethod = d.importMethod ?? d.import
  if (!exportMethod) issues.push('migration requires export (or exportMethod)')
  if (!importMethod) issues.push('migration requires import (or importMethod)')
  if (issues.length > 0) return { ok: false, issues }
  return {
    ok: true,
    contract: {
      schemaVersion: d.schemaVersion ?? 1,
      dependsOn: d.dependsOn ? [...new Set(d.dependsOn)] : [],
      exportMethod: exportMethod!,
      importMethod: importMethod!,
      ...(d.fullResyncMethod ? { fullResyncMethod: d.fullResyncMethod } : {}),
      maxPayloadBytes: d.maxPayloadBytes ?? MAX_PLUGIN_MIGRATION_BYTES,
    },
  }
}

export const PluginMigrationImportModeSchema = z.enum(['merge', 'replace'])
export type PluginMigrationImportMode = z.infer<typeof PluginMigrationImportModeSchema>

export const PluginMigrationBundleSchema = z.object({
  formatVersion: z.literal(PLUGIN_MIGRATION_FORMAT_VERSION),
  pluginId: z.string().regex(SAFE_PLUGIN_ID_RE),
  pluginVersion: z.string().min(1).max(64),
  schemaVersion: z.number().int().min(1).max(1_000),
  exportedAt: z.number().int().min(0),
  includeSensitive: z.boolean(),
  checksumSha256: z.string().regex(SAFE_SHA256_HEX_RE),
  counts: z.record(z.string().min(1).max(64), z.number().int().min(0))
    .refine((c) => Object.keys(c).length <= MAX_MIGRATION_COUNTS_KEYS && !hasForbiddenKeysDeep(c, 0, 2), {
      message: `counts must contain at most ${MAX_MIGRATION_COUNTS_KEYS} safe keys`,
    })
    .optional(),
  payload: z.record(z.string(), z.unknown()),
}).strict()

export type PluginMigrationBundle = z.infer<typeof PluginMigrationBundleSchema>

export const PluginMigrationExportRequestSchema = z.object({
  includeSensitive: z.boolean().default(false),
  sessionId: z.string().min(1).max(128).optional(),
}).strict()

export const PluginMigrationImportRequestSchema = z.object({
  mode: PluginMigrationImportModeSchema.default('merge'),
  allowSensitive: z.boolean().default(false),
  dryRun: z.boolean().default(false),
  sessionId: z.string().min(1).max(128).optional(),
  bundle: PluginMigrationBundleSchema,
}).strict()

export const PluginMigrationResyncRequestSchema = z.object({
  reason: z.string().max(240).optional(),
  resetExpiredCursor: z.boolean().default(true),
  sessionId: z.string().min(1).max(128).optional(),
}).strict()

/** Portable JSON Schema (draft 2020-12) for `PluginManifest.migration` (SDK v1.0.0 frozen contract). */
export const PLUGIN_MIGRATION_JSON_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://anywhereai.dev/schemas/plugin-migration-v1.json',
  title: 'AnywhereAI Plugin Symmetric Migration Contract (v1.0)',
  type: 'object',
  additionalProperties: false,
  properties: {
    schemaVersion: { type: 'integer', minimum: 1, maximum: 1000, default: 1 },
    dependsOn: {
      type: 'array',
      maxItems: MAX_PLUGIN_MIGRATION_DEPENDS_ON,
      items: { type: 'string', pattern: SAFE_PLUGIN_ID_RE.source },
    },
    export: { type: 'string', pattern: SAFE_MIGRATION_METHOD_RE.source },
    exportMethod: { type: 'string', pattern: SAFE_MIGRATION_METHOD_RE.source },
    import: { type: 'string', pattern: SAFE_MIGRATION_METHOD_RE.source },
    importMethod: { type: 'string', pattern: SAFE_MIGRATION_METHOD_RE.source },
    fullResyncMethod: { type: 'string', pattern: SAFE_MIGRATION_METHOD_RE.source },
    maxPayloadBytes: { type: 'integer', minimum: 1024, maximum: MAX_PLUGIN_MIGRATION_BYTES },
  },
  allOf: [
    { anyOf: [{ required: ['export'] }, { required: ['exportMethod'] }] },
    { anyOf: [{ required: ['import'] }, { required: ['importMethod'] }] },
  ],
})

// ── 2. Dynamic Chief Starter Prompt Contributions (`ui.starterPrompts`) ────────────────────────────────────

export const StarterPromptContributionSchema = z.object({
  id: z.string().regex(SAFE_STARTER_PROMPT_ID_RE),
  title: SduiLocalizedTextSchema,
  subtitle: SduiLocalizedTextSchema,
  promptText: SduiLocalizedTextSchema,
  icon: z.string().min(1).max(48).optional(),
  order: z.number().int().min(-1000).max(1000).default(50),
  actionKind: z.enum(['prefill_prompt', 'navigate']).default('prefill_prompt'),
  route: z.string().max(240).optional(),
}).strict()

export interface StarterPromptContribution {
  id: string
  title: SduiLocalizedText
  subtitle: SduiLocalizedText
  promptText: SduiLocalizedText
  icon?: string | undefined
  order?: number | undefined
  actionKind?: 'prefill_prompt' | 'navigate' | undefined
  route?: string | undefined
}

export function validateStarterPromptContribution(
  raw: unknown,
): { ok: true; prompt: StarterPromptContribution } | { ok: false; issues: string[] } {
  if (hasForbiddenKeysDeep(raw)) {
    return { ok: false, issues: ['starter prompt contains forbidden prototype key'] }
  }
  const parsed = StarterPromptContributionSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => `${i.path.join('.') || 'starterPrompt'}: ${i.message}`),
    }
  }
  const d = parsed.data
  const issues: string[] = []
  const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
  const checkText = (label: string, val: SduiLocalizedText): void => {
    if (typeof val === 'string') {
      if (hasUnsafeSduiText(val) || CONTROL_CHARS_RE.test(val)) issues.push(`${label} contains unsafe characters`)
    } else {
      if (hasUnsafeSduiText(val.zh) || CONTROL_CHARS_RE.test(val.zh)) issues.push(`${label}.zh contains unsafe characters`)
      if (hasUnsafeSduiText(val.en) || CONTROL_CHARS_RE.test(val.en)) issues.push(`${label}.en contains unsafe characters`)
    }
  }
  checkText('title', d.title)
  checkText('subtitle', d.subtitle)
  checkText('promptText', d.promptText)
  if (d.actionKind === 'navigate') {
    if (!d.route || !isSafeSduiNavigateRoute(d.route)) {
      issues.push('starterPrompt with actionKind="navigate" requires a safe route')
    }
  } else if (d.route !== undefined && !isSafeSduiNavigateRoute(d.route)) {
    issues.push('starterPrompt.route is unsafe')
  }
  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, prompt: d }
}

// ── 3. Device Plugin Lifecycle Sync (`node.plugin.sync`) ───────────────────────────────────────────────────

export const NodePluginStateEntrySchema = z.object({
  enabled: z.boolean(),
  version: z.string().max(64).optional(),
}).strict()

export const NodePluginSyncParamsSchema = z.object({
  plugins: z.record(z.string().regex(SAFE_PLUGIN_ID_RE), NodePluginStateEntrySchema),
}).strict()
export type NodePluginSyncParams = z.infer<typeof NodePluginSyncParamsSchema>

export const NodePluginSyncResultSchema = z.object({
  applied: z.array(z.string().max(100)).max(200),
  vaultReplicaState: z.string().max(64).optional(),
}).strict()
export type NodePluginSyncResult = z.infer<typeof NodePluginSyncResultSchema>

// ── 4. Effective Code Write Policy Security Floor (`vault_only -> read_only`) ──────────────────────────────

export const EffectiveCodeWritePolicySchema = z.enum(['read_only', 'vault_only', 'repo_markdown', 'project_code'])
export type EffectiveCodeWritePolicy = z.infer<typeof EffectiveCodeWritePolicySchema>

/**
 * Authoritative ADR-1 security floor resolver:
 * When `anywhere.docs` is disabled/uninstalled, `vault_only` MUST strictly clamp to `read_only`
 * (NEVER widened to `repo_markdown` or `project_code`).
 */
export function resolveEffectiveCodeWritePolicy(
  rawPolicy: string | null | undefined,
  docsEnabled: boolean,
): EffectiveCodeWritePolicy {
  const clean = typeof rawPolicy === 'string' ? rawPolicy.trim().toLowerCase() : ''
  if (clean === 'read_only') return 'read_only'
  if (clean === 'vault_only') {
    return docsEnabled ? 'vault_only' : 'read_only'
  }
  if (clean === 'repo_markdown') return 'repo_markdown'
  return 'project_code'
}
