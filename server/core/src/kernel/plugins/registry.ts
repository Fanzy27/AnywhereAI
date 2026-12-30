/**
 * GitHub-Native Serverless Plugin Marketplace Registry Client, Merkle/Ed25519 Verifier,
 * Triple-Immutable GitHub Identity Guard, 15-Minute ETag `revoked.json` Kill-Switch,
 * Sideloading (`owner/repo[@tag]` & `.aaplug`), AI-Native Pre-Install Impact Preview,
 * Archived (`keep_data`) Storage Statistics, and Sanitized `anywhere-profile.json` Export/Import
 * (`0.2.0` Phase 5, `marketplace-ecosystem.md` §1–§4).
 *
 * Security invariants:
 *  - Zero backend marketplace server required: consumes static GitHub Pages / Raw JSON artifacts.
 *  - Merkle chain (OPUS-M-P0-2): `PINNED_REGISTRY_KEYS` -> `Ed25519(index.json, index.json.sig)`
 *    (with envelope `keyId` === payload `keyId`) -> `detailSha256`/`detailSize` over raw `plugins/<id>.json`
 *    -> `assetSha256` over `.aaplug` (plus optional `manifestSha256` over archive `manifest.json`).
 *  - Triple-immutable GitHub ownership lock (OPUS-M-P1-3): pins `githubRepoId`, `githubOwnerId`,
 *    `repo`, and `maintainers[].githubUserId`; any drift across upgrades (or releaseAuthorUserId
 *    not in maintainers) fails closed (`E_OWNERSHIP_CHANGED`).
 *  - 15-minute ETag `revoked.json` kill-switch (OPUS-M-P2-1): never uses jsDelivr (even via 3xx
 *    redirects or trailing-dot hostnames); validates Ed25519, `keyId`, `generatedAt`/`expiresAt`,
 *    monotonic `serial` (`FOR UPDATE`, `E_REGISTRY_ROLLBACK`); persists full verified rules so
 *    subsequent installs / `304 Not Modified` responses can never bypass revocations; enforces
 *    structural anti-footgun guardrails (forbids wildcards/unbounded ranges & disabling `anywhere.*`);
 *    auto-disables matched plugins, stops sidecars, revokes session & bot tokens, and audits.
 *  - All outbound HTTP goes through `createSsrfGuardedFetch` with `blockLoopback: true` in production
 *    (RFC 6890 private/loopback/metadata IP + redirect guard).
 *  - Profile export strictly scrubs all secret/token/credential keys, `settingsSchema` password/secret
 *    fields, platform tokens, DSNs, credentialed URLs, and bearer headers before serialization.
 */
import { createHash, createPublicKey, timingSafeEqual, verify as cryptoVerify } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db } from '../../db/pool.ts'
import type { Log } from '../../util/logger.ts'
import {
  createSsrfGuardedFetch,
  isLoopbackHost,
  isPrivateOrMetadataIp,
  McpSsrfError,
} from '../../util/ssrf.ts'
import {
  extractInspectedAaplugToDir,
  inspectAaplugArchive,
  MAX_AAPLUG_ARCHIVE_BYTES,
  normalizeSafeArchivePath,
  resolveSafeSubdirInPluginRoot,
  type InspectedAaplugArchive,
} from './archive.ts'
import type { PluginManager } from './manager.ts'
import {
  isPrereleaseVersion,
  isStrictSemverVersion,
  isUnboundedOrWildcardRange,
  isValidSemverRange,
  satisfiesHostEngine,
  satisfiesSemverRange,
} from './semver.ts'
import { resolveReinstallSidecarPlacement, type SidecarHostManager } from './sidecar.ts'
import type { PluginStorageService, PluginStorageUsage } from './storage.ts'
import {
  AA_GATEWAY_WIRE_PREFIX,
  deriveBotTemplateSecurityFloor,
  estimateTokens,
  hasExternalNetworkPermission,
  hasUntrustedContextProvider,
  MAX_PLUGIN_SCHEMA_TOKENS,
  MAX_PLUGIN_TOOLS,
  PLUGIN_ID_RE,
  validatePluginManifest,
  type BotNativeToolPolicy,
  type InstalledPluginRecord,
  type LocalizedText,
  type PluginManifest,
  type PluginPermission,
  type PluginTrustTier,
} from './types.ts'

// ── Pinned Ed25519 Registry Public Keys (multi-key rotation ready) ───────────────────────────────
// Official public keys for `Fanzy27/anywhereai-plugins` static index & revocation signatures.
// Strictly isolated from `AA_RELEASE_SIGN_KEY` and `AA_WEB_BUNDLE_SIGN_KEY` (OPUS-M-P0-3).
export const PINNED_REGISTRY_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'aa-reg-2026-v1': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAio+r9CHXH5MXaPtIubIIVtYbg6VEr1qCXSIGDY0UUh8=',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
  'aa-reg-2026-v2': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAMAkjmfrWcHm260ORXG7LREGdVoOo7l+j5tgVWPC+/gE=',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
})

export const DEFAULT_REGISTRY_SOURCE_ID = 'official'
export const DEFAULT_REGISTRY_BASE_URL = 'https://registry.anywhereai.dev/v1/'
export const DEFAULT_REGISTRY_MIRRORS: readonly string[] = Object.freeze([
  'https://fanzy27.github.io/anywhereai-plugins/v1/',
  'https://raw.githubusercontent.com/Fanzy27/anywhereai-plugins/registry-dist/v1/',
])
export const DEFAULT_REVOKED_POLL_INTERVAL_MS = 15 * 60 * 1000 // 15 minutes
export const CLOCK_SKEW_TOLERANCE_MS = 10 * 60 * 1000 // ±10 minutes (OPUS-M-P2-1)
const MAX_METADATA_BYTES = 4 * 1024 * 1024 // 4 MiB for index/detail/revoked JSON
const MAX_CUSTOM_REGISTRY_SOURCES = 20
const MAX_PUBLIC_KEYS_PER_SOURCE = 16
const MAX_PROFILE_SOURCES = 32
const MAX_PROFILE_PLUGINS = 200
const SAFE_SOURCE_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/
const SAFE_KEY_ID_RE = /^[A-Za-z0-9._-]{2,64}$/
const SAFE_SHA256_RE = /^[0-9a-f]{64}$/i
const GITHUB_REPO_ONLY_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})$/
const GITHUB_REPO_SPEC_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})(?:@([A-Za-z0-9._/+:-]{1,128}))?$/
const GITHUB_ASSET_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'codeload.github.com',
])
const FORBIDDEN_PROFILE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SAFE_KEY_SUFFIX_ALLOWLIST = new Set([
  'hotkey',
  'shortcutkey',
  'primarykey',
  'sortkey',
  'groupbykey',
  'cachekey',
  'displaykey',
  'layoutkey',
  'viewkey',
  'tabkey',
])
const SENSITIVE_KEY_RE = /(?:secret|token|pass(?:word|wd|phrase)?|pwd|api[-_]?key|private[-_]?key|ssh[-_]?key|master[-_]?key|hmac[-_]?key|app[-_]?key|bot[-_]?key|service[-_]?key|vapid[-_]?key|signing[-_]?key|access[-_]?key|session[-_]?key|encryption[-_]?key|client[-_]?secret|credential|cookie|oauth|bearer|auth(?:orization|[-_]?header|[-_]?code)?|webhook|dsn|jdbc|connection[-_]?str(?:ing)?|conn[-_]?str|database[-_]?url|db[-_]?url|pem|p12|pfx|keystore|jwt)/i
const SENSITIVE_VALUE_RE = /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|(?:^|\s)(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}|(?:aaa|aat|aas|stk|dlk|tok_sess|aa_tok|github_pat|ghp|gho|ghu|ghs|ghr|glpat|npm|pypi|hf|whsec|xox[a-z]|xapp|sk|pk_live|rk)[_-]?[A-Za-z0-9_-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@|jdbc:[a-z0-9]+:|[?&](?:api[-_]?key|token|access_token|secret|password|passwd|pwd|auth|sig|key)=|(?:hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/webhooks\/|open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/))/i

export type PluginCapabilityTier = 'high_risk_human_gate' | 'low_risk_auto_index'
export type RevocationSeverity = 'advisory' | 'disable' | 'critical_malware'
export type PluginSourceType = 'builtin' | 'registry' | 'sideload_repo' | 'sideload_archive' | 'dev_dir'

const SEVERITY_RANK: Readonly<Record<RevocationSeverity, number>> = {
  advisory: 1,
  disable: 2,
  critical_malware: 3,
}

export interface RegistrySignatureEnvelope {
  keyId: string
  alg: 'ed25519'
  signature: string
  payloadSha256?: string | undefined
}

export interface RegistryIndexPluginEntry {
  id: string
  slug: string
  trustTier: 'verified' | 'community' | 'community_local'
  capabilityTier: PluginCapabilityTier
  latestVersion: string
  channels?: { stable?: string; prerelease?: string } | undefined
  reviewed?: boolean | undefined
  metaPath: string
  detailSha256: string
  detailSize: number
  categories?: string[] | undefined
  tags?: string[] | undefined
  localization?: {
    zh?: { name: string; summary: string }
    en?: { name: string; summary: string }
  } | undefined
  engines?: { anywhereai?: string } | undefined
}

export interface RegistryIndexDocument {
  schemaVersion: '1.0'
  serial: number
  generatedAt: string
  expiresAt: string
  keyId: string
  plugins: RegistryIndexPluginEntry[]
}

export interface RegistryPluginMaintainer {
  github: string
  githubUserId: number
}

export interface RegistryPluginVersionEntry {
  version: string
  pluginApiVersion: string
  engines?: { anywhereai?: string; protocolFeatures?: string[] } | undefined
  assetUrl: string
  assetSha256: string
  manifestSha256?: string | undefined
  releaseTag?: string | undefined
  releaseAuthorUserId?: number | undefined
  publishedAt?: string | undefined
  reviewed?: boolean | undefined
  manifest?: PluginManifest | undefined
}

export interface RegistryPluginDetailDocument {
  id: string
  slug: string
  repo: string
  githubRepoId: number
  githubOwnerId: number
  trustTier: 'verified' | 'community' | 'community_local'
  capabilityTier?: PluginCapabilityTier | undefined
  categories?: string[] | undefined
  tags?: string[] | undefined
  maintainers: RegistryPluginMaintainer[]
  homepage?: string | undefined
  license?: string | undefined
  localization?: {
    zh?: { name: string; summary: string }
    en?: { name: string; summary: string }
  } | undefined
  latestVersion: string
  versions: RegistryPluginVersionEntry[]
}

export interface RevocationEntry {
  pluginId: string
  affectedVersions: string
  assetSha256?: string | undefined
  severity: RevocationSeverity
  reason: LocalizedText
  fixedIn?: string | undefined
  issuedAt: string
}

export interface RevokedListDocument {
  schemaVersion: '1.0'
  serial: number
  generatedAt: string
  expiresAt: string
  keyId: string
  revocations: RevocationEntry[]
}

export interface RegistrySourceRecord {
  sourceId: string
  name: string
  baseUrl: string
  publicKeys: Record<string, string>
  mirrorUrls: string[]
  enabled: boolean
  isDefault: boolean
  lastIndexSerial: number
  lastRevokedSerial: number
  lastRevokedEtag: string | null
  lastRevoked: RevokedListDocument | null
  lastRevokedExpiresAt: number | null
  lastIndex: RegistryIndexDocument | null
  lastSyncedAt: number | null
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export interface PluginProvenanceRecord {
  pluginId: string
  sourceType: PluginSourceType
  sourceId: string | null
  repo: string | null
  githubRepoId: number | null
  githubOwnerId: number | null
  maintainerUserIds: number[]
  installedVersion: string
  assetSha256: string | null
  detailSha256: string | null
  manifestSha256: string | null
  capabilityTier: PluginCapabilityTier
  reviewedVersion: string | null
  sideloaded: boolean
  installedDir: string | null
  installedAt: number
  updatedAt: number
}

export interface PluginRevocationAlert {
  pluginId: string
  sourceId: string
  severity: RevocationSeverity
  affectedVersions: string
  assetSha256: string | null
  reason: LocalizedText
  fixedIn: string | null
  issuedAt: string
  revokedSerial: number
  detectedAt: number
  autoDisabledAt: number | null
  acknowledgedAt: number | null
}

export interface FeaturedPluginCatalogItem {
  id: string
  slug: string
  version: string
  trustTier: PluginTrustTier
  category: string
  tags: string[]
  repo?: string | undefined
  homepage?: string | undefined
  manifest: PluginManifest
  sourceDir?: string | undefined
}

export interface MarketplaceBundleItem {
  id: string
  name: LocalizedText
  tag: LocalizedText
  tagline: LocalizedText
  gradient: string
  pluginIds: string[]
  mode?: 'install' | 'minimal'
}

export interface MarketplaceDiscoverItem {
  id: string
  slug: string
  displayName: LocalizedText
  description: LocalizedText
  version: string
  latestVersion: string
  trustTier: PluginTrustTier
  capabilityTier: PluginCapabilityTier
  category: string
  tags: string[]
  origin: 'builtin' | 'featured' | 'registry' | 'sideloaded'
  sourceId: string | null
  repo: string | null
  homepage: string | null
  installed: boolean
  enabled: boolean
  dataState: 'active' | 'kept' | 'purged' | 'not_installed'
  installedVersion: string | null
  updateAvailable: boolean
  sideloaded: boolean
  reviewed: boolean
  compatibleWithHost: boolean
  revocation: PluginRevocationAlert | null
  provenance: PluginProvenanceRecord | null
  manifest?: PluginManifest | undefined
  dependencies?: {
    required: string[]
    recommended: string[]
    missingRequired: string[]
    activeDependents: string[]
  }
}

export const BUILTIN_MARKETPLACE_BUNDLES: readonly MarketplaceBundleItem[] = [
  {
    id: 'anywhere-personal-suite',
    name: { zh: '高效个人工作台', en: 'Personal Productivity Suite' },
    tag: { zh: '官方推荐', en: 'Official Pick' },
    tagline: {
      zh: '笔记、待办、收件箱、信息源与每日简报一站配齐，开箱即用。',
      en: 'Docs, daily todos & calendar, inbox, sources, and daily briefings ready out of the box.',
    },
    gradient: 'linear-gradient(135deg, #1d4ed8 0%, #0d9488 100%)',
    pluginIds: ['anywhere.docs', 'anywhere.daily', 'anywhere.inbox', 'anywhere.sources', 'anywhere.reports'],
    mode: 'install',
  },
  {
    id: 'anywhere-research-suite',
    name: { zh: '学术文献精读套件', en: 'Research & Paper Suite' },
    tag: { zh: '科研精选', en: 'Research' },
    tagline: {
      zh: '轻量级 Zotero 文献工作台 + 文档库专属论文笔记 + 日常研究进度管理。',
      en: 'Lightweight Zotero literature workbench, vault-backed paper notes, and daily research tracking.',
    },
    gradient: 'linear-gradient(135deg, #994124 0%, #c26a4a 100%)',
    pluginIds: ['community.literature', 'anywhere.docs', 'anywhere.daily'],
    mode: 'install',
  },
  {
    id: 'anywhere-devops-suite',
    name: { zh: '全栈代码协作套件', en: 'DevOps & Worktree Suite' },
    tag: { zh: '研发协作', en: 'DevOps' },
    tagline: {
      zh: '每会话隔离 Git Worktree + Diff 审查 + 收件箱统一交付验收。',
      en: 'Isolated per-session Git worktrees, sandboxed Diff viewer, and inbox review workflow.',
    },
    gradient: 'linear-gradient(135deg, #047857 0%, #4338ca 100%)',
    pluginIds: ['community.git-worktree', 'anywhere.inbox', 'anywhere.docs'],
    mode: 'install',
  },
  {
    id: 'anywhere-minimal-core',
    name: { zh: '极简纯净对话模式', en: 'Minimal Pure Chat' },
    tag: { zh: '微内核体验', en: 'Microkernel' },
    tagline: {
      zh: '保留数据并折叠全部可选插件，只留最纯粹的 AI 对话与核心紧急确认。',
      en: 'Pause all optional modules (keeping data) for a pure chat & urgent confirmation experience.',
    },
    gradient: 'linear-gradient(135deg, #334155 0%, #0f172a 100%)',
    pluginIds: [],
    mode: 'minimal',
  },
]

export interface InstallImpactDependencyItem {
  pluginId: string
  version: string
  displayName: LocalizedText
  trustTier: PluginTrustTier
  capabilityTier: PluginCapabilityTier
  status: 'active' | 'will_enable' | 'will_install' | 'unavailable'
  requiresRiskConfirmation: boolean
  riskWarnings: string[]
  permissions: {
    outboundDomains: string[]
    oauthProviders: string[]
    deviceVerbs: string[]
    storage: string[]
    aiInjectionScopes: string[]
  }
}

export interface InstallImpactRiskWarningItem {
  code:
    | 'sideload_unverified'
    | 'high_capability'
    | 'outbound_domains'
    | 'user_session_injection'
    | 'local_sidecar_exec'
    | 'dependency_missing'
    | 'dependency_risk'
  severity: 'warn' | 'info'
  title: LocalizedText
  detail: LocalizedText
  meta?: Record<string, string | string[]> | undefined
}

export interface InstallImpactPreview {
  pluginId: string
  slug: string
  version: string
  displayName: LocalizedText
  description: LocalizedText
  icon?: string | undefined
  presentation?: {
    tagline?: LocalizedText | undefined
    highlights?: Array<{ title: LocalizedText; description: LocalizedText }> | undefined
  } | undefined
  uiSummary?: {
    navItems: number
    inspectorTabs: number
    replacesCoreTabs: string[]
    draftOptions: number
    quickSettings: number
    widgets: number
  } | undefined
  trustTier: PluginTrustTier
  capabilityTier: PluginCapabilityTier
  origin: 'builtin' | 'featured' | 'registry' | 'sideload_repo' | 'sideload_archive'
  requiresRiskConfirmation: boolean
  riskWarnings: string[]
  riskWarningItems: InstallImpactRiskWarningItem[]
  requiredDependencies: InstallImpactDependencyItem[]
  tools: Array<{
    name: string
    wireName: string
    description?: string | undefined
    tier: 'none' | 'read' | 'act'
    taintPolicy: 'strict_confirm' | 'safe_scoped_sink'
    schemaTokens: number
    scopes: string[]
    officialAlias?: string | undefined
  }>
  toolBudget: {
    directToolCount: number
    foldedToolCount: number
    actToolCount: number
    readToolCount: number
    estimatedSchemaTokens: number
    budgetLimitTools: number
    budgetLimitSchemaTokens: number
    tokenBudgetPercent: number
    userSessionToolCount?: number | undefined
    userSessionSchemaTokens?: number | undefined
    userSessionTokenBudgetPercent?: number | undefined
    botOnlyToolCount?: number | undefined
  }
  prompts: Array<{
    id: string
    slot: string | null
    priority: number
    maxTokens: number
    scopes: string[]
    template?: LocalizedText | undefined
    semanticTags?: string[] | undefined
  }>
  estimatedPromptTokens: number
  contextProviders: Array<{
    id: string
    mode: string
    minTaint: string
    maxTokens: number
  }>
  estimatedContextTokens: number
  botTemplates: Array<{
    templateId: string
    name: LocalizedText
    role?: LocalizedText | undefined
    cardinality: string
    autoProvision?: boolean | undefined
    headless: boolean
    executionStance?: string | undefined
    declaredNativeToolPolicy: string
    enforcedNativeToolPolicy: BotNativeToolPolicy
    enforcedAllowExternalMcpRelay: boolean
    triggers?: Array<{ kind: string; eventName?: string | undefined; defaultCron?: string | undefined }> | undefined
    grantedPluginTools?: string[] | undefined
    grantedCoreTools?: string[] | undefined
    promptPreview?: LocalizedText | undefined
  }>
  permissions: {
    raw: PluginPermission[]
    outboundDomains: string[]
    oauthProviders: string[]
    deviceVerbs: string[]
    storage: string[]
    aiInjectionScopes: string[]
  }
  sidecar: {
    runtimeKind: string
    stateScope: string | null
    defaultPlacement: string | null
    memoryLimitMb: number | null
    requiresLocalExecConfirmation: boolean
  }
  privacyStatement: {
    sensitiveSessionBlocked: boolean
    summary: LocalizedText
  }
  upgradeDiff: {
    fromVersion: string
    toVersion: string
    addedTools: string[]
    removedTools: string[]
    addedPermissions: string[]
    addedOutboundDomains: string[]
  } | null
}

export interface ArchivedPluginDataItem {
  pluginId: string
  slug: string
  version: string
  displayName: LocalizedText
  trustTier: PluginTrustTier
  builtin: boolean
  updatedAt: number
  storage: PluginStorageUsage
  tableRowCounts: Record<string, number>
  totalTableRows: number
}

export interface AnywhereProfilePluginEntry {
  pluginId: string
  slug: string
  version: string
  enabled: boolean
  installed: boolean
  trustTier: PluginTrustTier
  builtin: boolean
  sourceType: PluginSourceType
  sourceId: string | null
  repo: string | null
  config: Record<string, unknown>
}

export interface AnywhereProfileSourceEntry {
  sourceId: string
  name: string
  baseUrl: string
  mirrorUrls: string[]
  publicKeys: Record<string, string>
  enabled: boolean
  isDefault: boolean
}

export interface AnywhereProfileDocument {
  schemaVersion: 'anywhere-profile/1'
  exportedAt: string
  hostVersion: string
  plugins: AnywhereProfilePluginEntry[]
  registrySources: AnywhereProfileSourceEntry[]
}

export interface ProfileImportAction {
  kind: 'enable' | 'disable' | 'update_config' | 'upsert_source' | 'skip_not_installed' | 'skip_invalid'
  targetId: string
  detail: string
}

export interface ProfileImportResult {
  ok: true
  dryRun: boolean
  actions: ProfileImportAction[]
  appliedCount: number
  skippedCount: number
  scrubbedKeysCount: number
}

export interface BuiltinTableStatsProvider {
  (pluginId: string): Promise<Record<string, number>>
}

export interface PluginRegistryServiceDeps {
  db: Db
  plugins: PluginManager
  storage: PluginStorageService
  sidecars?: SidecarHostManager | undefined
  dataDir: string
  hostVersion: string
  defaultRegistryUrl?: string | undefined
  pinnedKeys?: Readonly<Record<string, string>> | undefined
  log?: Log | undefined
  now?: (() => number) | undefined
  fetchFn?: typeof fetch | undefined
  allowLoopbackForTest?: boolean | undefined
  pollIntervalMs?: number | undefined
  onSecurityAudit?: (action: string, targetId: string | null, details: Record<string, unknown>) => Promise<void> | void
  onRevokePluginTokens?: (pluginId: string, reason: string) => Promise<number> | number
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function timingSafeHexEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const aa = a.trim().toLowerCase()
  const bb = b.trim().toLowerCase()
  if (!SAFE_SHA256_RE.test(aa) || !SAFE_SHA256_RE.test(bb)) return false
  return timingSafeEqual(Buffer.from(aa, 'hex'), Buffer.from(bb, 'hex'))
}

function assertSafeInputDepthAndKeys(val: unknown, label: string, maxDepth = 16, depth = 0): void {
  if (depth > maxDepth) {
    throw new ProtocolError('E_VALIDATION', `${label} exceeds maximum nesting depth (${maxDepth})`)
  }
  if (!val || typeof val !== 'object') return
  if (Array.isArray(val)) {
    for (const item of val) assertSafeInputDepthAndKeys(item, label, maxDepth, depth + 1)
    return
  }
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (FORBIDDEN_PROFILE_KEYS.has(key)) {
      throw new ProtocolError('E_FORBIDDEN', `${label} contains forbidden prototype key "${key}"`)
    }
    assertSafeInputDepthAndKeys((val as Record<string, unknown>)[key], label, maxDepth, depth + 1)
  }
}

export function deriveCapabilityTier(manifest: PluginManifest): PluginCapabilityTier {
  const perms = manifest.permissions ?? []
  const coreRt = manifest.runtime?.core
  const webRt = manifest.runtime?.web
  if (coreRt?.stateScope === 'device_workspace') return 'high_risk_human_gate'
  if (webRt?.tier === 'sandboxed-webview') return 'high_risk_human_gate'
  for (const t of manifest.contributes?.tools ?? []) {
    if (t.tier === 'act') return 'high_risk_human_gate'
  }
  for (const p of perms) {
    if (
      p === 'ai:inject:user-sessions'
      || p === 'workspace:allocate'
      || p === 'browser:capture_active_session'
    ) {
      return 'high_risk_human_gate'
    }
    if (
      typeof p === 'object'
      && p !== null
      && (p.kind === 'network:outbound' || p.kind === 'oauth:connector' || p.kind === 'device:verbs')
    ) {
      return 'high_risk_human_gate'
    }
  }
  return 'low_risk_auto_index'
}

export function assertValidEd25519PublicKeyPem(pem: string, label: string): void {
  if (typeof pem !== 'string' || !pem.includes('BEGIN PUBLIC KEY')) {
    throw new ProtocolError('E_VALIDATION', `${label} must be a valid Ed25519 SPKI PEM public key`)
  }
  try {
    const keyObj = createPublicKey(pem)
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      throw new ProtocolError('E_VALIDATION', `${label} must use Ed25519 algorithm (got ${String(keyObj.asymmetricKeyType)})`)
    }
  } catch (err) {
    if (err instanceof ProtocolError) throw err
    throw new ProtocolError('E_VALIDATION', `${label} is not a valid Ed25519 SPKI PEM public key`)
  }
}

export function normalizeRegistryBaseUrl(rawUrl: string, allowLoopback = false): string {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed || trimmed.length > 512 || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new ProtocolError('E_VALIDATION', 'invalid registry URL')
  }
  if (trimmed.includes('%25')) {
    throw new ProtocolError('E_FORBIDDEN', 'registry URL must not contain IPv6 zone identifiers')
  }
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    throw new ProtocolError('E_VALIDATION', `malformed registry URL: "${trimmed}"`)
  }
  if (u.username || u.password) {
    throw new ProtocolError('E_FORBIDDEN', 'registry URL must not embed credentials')
  }
  if (u.hostname.includes('%') || u.host.includes('%')) {
    throw new ProtocolError('E_FORBIDDEN', 'registry URL must not contain IPv6 zone identifiers')
  }
  if (u.protocol !== 'https:' && !(allowLoopback && u.protocol === 'http:')) {
    throw new ProtocolError('E_FORBIDDEN', 'registry URL must use https://')
  }
  if (!allowLoopback) {
    if (isLoopbackHost(u.hostname) || isPrivateOrMetadataIp(u.hostname)) {
      throw new ProtocolError('E_FORBIDDEN', 'registry URL must not target loopback, private, or metadata addresses')
    }
  }
  u.hash = ''
  u.search = ''
  const out = u.toString()
  return out.endsWith('/') ? out : `${out}/`
}

export function isJsDelivrUrl(rawUrl: string): boolean {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, '')
    return h === 'jsdelivr.net' || h.endsWith('.jsdelivr.net')
  } catch {
    return false
  }
}

export function isWildcardAffectedVersions(rawRange: string): boolean {
  return isUnboundedOrWildcardRange(rawRange)
}

function isSensitiveConfigKey(key: string, secretFieldKeys?: ReadonlySet<string>): boolean {
  if (secretFieldKeys?.has(key)) return true
  if (SENSITIVE_KEY_RE.test(key)) return true
  const lower = key.toLowerCase()
  if (
    !SAFE_KEY_SUFFIX_ALLOWLIST.has(lower)
    && (lower.endsWith('key') || lower.endsWith('_key') || lower.endsWith('-key'))
    && lower.length >= 4
  ) {
    return true
  }
  return false
}

/** Recursively scrub secret/token/password keys, schema secret fields, and secret patterns for `anywhere-profile.json`. */
export function sanitizeProfileConfig(
  raw: unknown,
  counter: { scrubbed: number } = { scrubbed: 0 },
  depth = 0,
  secretFieldKeys?: ReadonlySet<string>,
): Record<string, unknown> {
  if (depth > 16) {
    counter.scrubbed++
    return {}
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_PROFILE_KEYS.has(k)) {
      counter.scrubbed++
      continue
    }
    if (isSensitiveConfigKey(k, depth === 0 ? secretFieldKeys : undefined)) {
      counter.scrubbed++
      continue
    }
    const clean = sanitizeProfileValue(v, counter, depth + 1)
    if (clean !== undefined) out[k] = clean
  }
  return out
}

function sanitizeProfileValue(val: unknown, counter: { scrubbed: number }, depth: number): unknown {
  if (depth > 16) {
    counter.scrubbed++
    return undefined
  }
  if (val === null || typeof val === 'boolean' || typeof val === 'number') {
    return Number.isFinite(val as number) || typeof val !== 'number' ? val : undefined
  }
  if (typeof val === 'string') {
    if (SENSITIVE_VALUE_RE.test(val)) {
      counter.scrubbed++
      return undefined
    }
    return val
  }
  if (Array.isArray(val)) {
    const arr: unknown[] = []
    for (const item of val) {
      const clean = sanitizeProfileValue(item, counter, depth + 1)
      if (clean !== undefined) arr.push(clean)
    }
    return arr
  }
  if (typeof val === 'object') {
    return sanitizeProfileConfig(val, counter, depth)
  }
  return undefined
}

function extractManifestSecretFieldKeys(manifest: PluginManifest): Set<string> {
  const keys = new Set<string>()
  const props = manifest.settingsSchema?.properties
  if (props && typeof props === 'object') {
    for (const [k, field] of Object.entries(props)) {
      if (field && typeof field === 'object' && (field.secret === true || field.uiWidget === 'password')) {
        keys.add(k)
      }
    }
  }
  return keys
}

export function verifySignedRegistryPayload(opts: {
  rawBytes: Buffer
  sigDoc: unknown
  allowedKeys: Readonly<Record<string, string>>
  docLabel: string
}): { keyId: string; payloadSha256: string } {
  if (!opts.sigDoc || typeof opts.sigDoc !== 'object' || Array.isArray(opts.sigDoc)) {
    throw new ProtocolError('E_REGISTRY_SIGNATURE', `${opts.docLabel} signature envelope must be a JSON object`)
  }
  const sig = opts.sigDoc as Partial<RegistrySignatureEnvelope>
  if (sig.alg !== 'ed25519' || typeof sig.keyId !== 'string' || !sig.keyId.trim() || typeof sig.signature !== 'string' || !sig.signature.trim()) {
    throw new ProtocolError('E_REGISTRY_SIGNATURE', `${opts.docLabel} signature envelope is missing valid alg/keyId/signature`)
  }
  if (!Object.prototype.hasOwnProperty.call(opts.allowedKeys, sig.keyId)) {
    throw new ProtocolError('E_REGISTRY_SIGNATURE', `${opts.docLabel} signed by untrusted keyId "${sig.keyId}"`, {
      keyId: sig.keyId,
    })
  }
  const pubPem = opts.allowedKeys[sig.keyId]!
  assertValidEd25519PublicKeyPem(pubPem, `registry public key "${sig.keyId}"`)
  const actualSha = sha256Hex(opts.rawBytes)
  if (sig.payloadSha256 !== undefined && !timingSafeHexEqual(sig.payloadSha256, actualSha)) {
    throw new ProtocolError('E_REGISTRY_SIGNATURE', `${opts.docLabel} payloadSha256 mismatch`)
  }
  let sigBytes: Buffer
  try {
    sigBytes = Buffer.from(sig.signature.trim(), 'base64')
    if (sigBytes.byteLength !== 64) {
      throw new Error('Ed25519 signature must be 64 bytes')
    }
  } catch {
    throw new ProtocolError('E_REGISTRY_SIGNATURE', `${opts.docLabel} contains malformed Ed25519 base64 signature`)
  }
  let valid = false
  try {
    valid = cryptoVerify(null, opts.rawBytes, pubPem, sigBytes)
  } catch {
    valid = false
  }
  if (!valid) {
    throw new ProtocolError('E_REGISTRY_SIGNATURE', `${opts.docLabel} Ed25519 signature verification failed`, {
      keyId: sig.keyId,
    })
  }
  return { keyId: sig.keyId, payloadSha256: actualSha }
}

interface RegistrySourceRow {
  source_id: string
  name: string
  base_url: string
  public_keys_json: Record<string, string>
  mirror_urls_json: string[]
  enabled: boolean
  is_default: boolean
  last_index_serial: number | string
  last_revoked_serial: number | string
  last_revoked_etag: string | null
  last_revoked_json: RevokedListDocument | null
  last_revoked_expires_at: number | string | null
  last_index_json: RegistryIndexDocument | null
  last_synced_at: number | string | null
  last_error: string | null
  created_at: number | string
  updated_at: number | string
}

interface ProvenanceRow {
  plugin_id: string
  source_type: PluginSourceType
  source_id: string | null
  repo: string | null
  github_repo_id: number | string | null
  github_owner_id: number | string | null
  maintainer_user_ids_json: number[]
  installed_version: string
  asset_sha256: string | null
  detail_sha256: string | null
  manifest_sha256: string | null
  capability_tier: PluginCapabilityTier
  reviewed_version: string | null
  sideloaded: boolean
  installed_dir: string | null
  installed_at: number | string
  updated_at: number | string
}

interface RevocationRow {
  plugin_id: string
  source_id: string
  severity: RevocationSeverity
  affected_versions: string
  asset_sha256: string | null
  reason_json: LocalizedText
  fixed_in: string | null
  issued_at: string
  revoked_serial: number | string
  detected_at: number | string
  auto_disabled_at: number | string | null
  acknowledged_at: number | string | null
}

function rowToSource(r: RegistrySourceRow): RegistrySourceRecord {
  return {
    sourceId: r.source_id,
    name: r.name,
    baseUrl: r.base_url,
    publicKeys: r.public_keys_json && typeof r.public_keys_json === 'object' ? r.public_keys_json : {},
    mirrorUrls: Array.isArray(r.mirror_urls_json) ? r.mirror_urls_json : [],
    enabled: Boolean(r.enabled),
    isDefault: Boolean(r.is_default),
    lastIndexSerial: Number(r.last_index_serial ?? 0),
    lastRevokedSerial: Number(r.last_revoked_serial ?? 0),
    lastRevokedEtag: r.last_revoked_etag ?? null,
    lastRevoked: r.last_revoked_json ?? null,
    lastRevokedExpiresAt: r.last_revoked_expires_at !== null && r.last_revoked_expires_at !== undefined ? Number(r.last_revoked_expires_at) : null,
    lastIndex: r.last_index_json ?? null,
    lastSyncedAt: r.last_synced_at !== null && r.last_synced_at !== undefined ? Number(r.last_synced_at) : null,
    lastError: r.last_error ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }
}

function rowToProvenance(r: ProvenanceRow): PluginProvenanceRecord {
  return {
    pluginId: r.plugin_id,
    sourceType: r.source_type,
    sourceId: r.source_id ?? null,
    repo: r.repo ?? null,
    githubRepoId: r.github_repo_id !== null && r.github_repo_id !== undefined ? Number(r.github_repo_id) : null,
    githubOwnerId: r.github_owner_id !== null && r.github_owner_id !== undefined ? Number(r.github_owner_id) : null,
    maintainerUserIds: Array.isArray(r.maintainer_user_ids_json) ? r.maintainer_user_ids_json.map(Number).filter(Number.isSafeInteger) : [],
    installedVersion: r.installed_version,
    assetSha256: r.asset_sha256 ?? null,
    detailSha256: r.detail_sha256 ?? null,
    manifestSha256: r.manifest_sha256 ?? null,
    capabilityTier: r.capability_tier,
    reviewedVersion: r.reviewed_version ?? null,
    sideloaded: Boolean(r.sideloaded),
    installedDir: r.installed_dir ?? null,
    installedAt: Number(r.installed_at),
    updatedAt: Number(r.updated_at),
  }
}

function rowToRevocation(r: RevocationRow): PluginRevocationAlert {
  return {
    pluginId: r.plugin_id,
    sourceId: r.source_id,
    severity: r.severity,
    affectedVersions: r.affected_versions,
    assetSha256: r.asset_sha256 ?? null,
    reason: r.reason_json ?? { zh: '安全下架通知', en: 'Security revocation' },
    fixedIn: r.fixed_in ?? null,
    issuedAt: r.issued_at,
    revokedSerial: Number(r.revoked_serial ?? 0),
    detectedAt: Number(r.detected_at),
    autoDisabledAt: r.auto_disabled_at !== null && r.auto_disabled_at !== undefined ? Number(r.auto_disabled_at) : null,
    acknowledgedAt: r.acknowledged_at !== null && r.acknowledged_at !== undefined ? Number(r.acknowledged_at) : null,
  }
}

function parseSha256SumsStrict(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const m = /^([0-9a-fA-F]{64})\s+\*?([^\s].*?)$/.exec(trimmed)
    if (!m || !m[1] || !m[2]) continue
    const name = m[2].trim().split(/[\\/]/).pop() ?? ''
    if (!name) continue
    const hash = m[1].toLowerCase()
    const prev = out.get(name)
    if (prev && prev !== hash) {
      throw new ProtocolError('E_REGISTRY_SIGNATURE', `conflicting duplicate SHA256SUMS.txt entries for "${name}"`)
    }
    out.set(name, hash)
  }
  return out
}

function permissionFingerprint(p: PluginPermission): string {
  if (typeof p === 'string') return p
  if (p.kind === 'network:outbound') return `network:outbound:${[...p.domains].sort().join(',')}`
  if (p.kind === 'oauth:connector') return `oauth:connector:${[...p.providers].sort().join(',')}`
  if (p.kind === 'device:verbs') return `device:verbs:${[...p.verbs].sort().join(',')}`
  if (p.kind === 'capability:consume') return `capability:consume:${p.capability}`
  return JSON.stringify(p)
}

function extractPermissionsSummary(perms: readonly PluginPermission[]): InstallImpactPreview['permissions'] {
  const outboundDomains = new Set<string>()
  const oauthProviders = new Set<string>()
  const deviceVerbs = new Set<string>()
  const storage = new Set<string>()
  const aiInjectionScopes = new Set<string>()

  for (const p of perms) {
    if (typeof p === 'string') {
      if (p.startsWith('storage:')) storage.add(p)
      if (p.startsWith('ai:inject:')) aiInjectionScopes.add(p)
    } else if (p && typeof p === 'object') {
      if (p.kind === 'network:outbound') for (const d of p.domains) outboundDomains.add(d)
      if (p.kind === 'oauth:connector') for (const pr of p.providers) oauthProviders.add(pr)
      if (p.kind === 'device:verbs') for (const v of p.verbs) deviceVerbs.add(v)
    }
  }
  return {
    raw: [...perms],
    outboundDomains: [...outboundDomains].sort(),
    oauthProviders: [...oauthProviders].sort(),
    deviceVerbs: [...deviceVerbs].sort(),
    storage: [...storage].sort(),
    aiInjectionScopes: [...aiInjectionScopes].sort(),
  }
}

function revocationEntryMatches(
  entry: RevocationEntry,
  pluginId: string,
  version: string,
  assetSha256?: string | null,
): boolean {
  if (entry.pluginId !== pluginId) return false
  const versionHit = Boolean(
    entry.affectedVersions
    && entry.affectedVersions.trim()
    && satisfiesSemverRange(version, entry.affectedVersions, { includePrerelease: true }),
  )
  const shaHit = Boolean(entry.assetSha256 && assetSha256 && timingSafeHexEqual(entry.assetSha256, assetSha256))
  return versionHit || shaHit
}

function pickHighestSeverityRevocation<T extends { severity: RevocationSeverity }>(matches: readonly T[]): T | null {
  if (matches.length === 0) return null
  let best = matches[0]!
  for (let i = 1; i < matches.length; i++) {
    if (SEVERITY_RANK[matches[i]!.severity] > SEVERITY_RANK[best.severity]) {
      best = matches[i]!
    }
  }
  return best
}

export class PluginRegistryService {
  private readonly db: Db
  private readonly plugins: PluginManager
  private readonly storage: PluginStorageService
  private readonly sidecars: SidecarHostManager | undefined
  private readonly dataDir: string
  private readonly hostVersion: string
  private readonly defaultRegistryUrl: string
  private readonly pinnedKeys: Readonly<Record<string, string>>
  private readonly log: Log | undefined
  private readonly now: () => number
  private readonly fetchFn: typeof fetch | undefined
  private readonly allowLoopbackForTest: boolean
  private readonly pollIntervalMs: number
  private readonly onSecurityAudit: PluginRegistryServiceDeps['onSecurityAudit']
  private readonly onRevokePluginTokens: PluginRegistryServiceDeps['onRevokePluginTokens']

  private readonly featuredCatalog = new Map<string, FeaturedPluginCatalogItem>()
  private readonly builtinTableStatsProviders = new Map<string, BuiltinTableStatsProvider>()
  private readonly syncInFlight = new Map<string, Promise<{
    source: RegistrySourceRecord
    index: RegistryIndexDocument
    activeBaseUrl: string
    expired: boolean
    clockSkewWarning: boolean
  }>>()
  private readonly revokedInFlight = new Map<string, Promise<{
    sourceId: string
    notModified: boolean
    serial: number
    etag: string | null
    matched: PluginRevocationAlert[]
    autoDisabled: string[]
  }>>()
  private abortCtrl = new AbortController()
  private revocationTimer: ReturnType<typeof setInterval> | undefined
  private pollerStarted = false
  private lastClockSkewWarning = false

  constructor(deps: PluginRegistryServiceDeps) {
    this.db = deps.db
    this.plugins = deps.plugins
    this.storage = deps.storage
    this.sidecars = deps.sidecars
    this.dataDir = resolve(deps.dataDir)
    this.hostVersion = deps.hostVersion
    this.allowLoopbackForTest = deps.allowLoopbackForTest === true
    this.defaultRegistryUrl = normalizeRegistryBaseUrl(
      deps.defaultRegistryUrl ?? DEFAULT_REGISTRY_BASE_URL,
      this.allowLoopbackForTest,
    )
    this.pinnedKeys = deps.pinnedKeys ?? PINNED_REGISTRY_KEYS
    this.log = deps.log
    this.now = deps.now ?? Date.now
    this.fetchFn = deps.fetchFn
    this.pollIntervalMs = Math.max(5_000, deps.pollIntervalMs ?? DEFAULT_REVOKED_POLL_INTERVAL_MS)
    this.onSecurityAudit = deps.onSecurityAudit
    this.onRevokePluginTokens = deps.onRevokePluginTokens
  }

  /** Register a repo-bundled community showcase plugin (e.g. `community.git-worktree`, `community.literature`) for Discover. */
  registerFeaturedPlugin(item: FeaturedPluginCatalogItem): void {
    this.featuredCatalog.set(item.id, item)
  }

  /** Look up a registered bundled flagship showcase plugin by ID. */
  getFeaturedPlugin(pluginId: string): FeaturedPluginCatalogItem | undefined {
    return this.featuredCatalog.get(pluginId)
  }

  /** Register a table-row-count callback for a built-in plugin's archived data breakdown (keeps kernel domain-agnostic). */
  registerBuiltinTableStatsProvider(pluginId: string, provider: BuiltinTableStatsProvider): void {
    this.builtinTableStatsProviders.set(pluginId, provider)
  }

  /** Ensure default official registry source exists in Postgres and rehydrate active webAssetsDirs after restart. */
  async bootstrap(): Promise<void> {
    const now = this.now()
    const defaultMirrors = this.defaultRegistryUrl === DEFAULT_REGISTRY_BASE_URL ? [...DEFAULT_REGISTRY_MIRRORS] : []
    const existing = await this.getSource(DEFAULT_REGISTRY_SOURCE_ID)
    if (!existing) {
      await this.db.query(
        `INSERT INTO plugin_registry_sources (
           source_id, name, base_url, public_keys_json, mirror_urls_json, enabled, is_default, created_at, updated_at
         ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, TRUE, TRUE, $6, $6)
         ON CONFLICT (source_id) DO NOTHING`,
        [
          DEFAULT_REGISTRY_SOURCE_ID,
          'AnywhereAI Official Registry',
          this.defaultRegistryUrl,
          JSON.stringify(this.pinnedKeys),
          JSON.stringify(defaultMirrors),
          now,
        ],
      )
    } else {
      const urlChanged = existing.baseUrl !== this.defaultRegistryUrl
      await this.db.query(
        `UPDATE plugin_registry_sources
            SET base_url = $2,
                public_keys_json = $3::jsonb,
                mirror_urls_json = $4::jsonb,
                last_index_serial = CASE WHEN $5::boolean THEN 0 ELSE last_index_serial END,
                last_revoked_serial = CASE WHEN $5::boolean THEN 0 ELSE last_revoked_serial END,
                last_revoked_etag = CASE WHEN $5::boolean THEN NULL ELSE last_revoked_etag END,
                updated_at = $6
          WHERE source_id = $1`,
        [
          DEFAULT_REGISTRY_SOURCE_ID,
          this.defaultRegistryUrl,
          JSON.stringify(this.pinnedKeys),
          JSON.stringify(defaultMirrors),
          urlChanged,
          now,
        ],
      )
    }

    // Rehydrate verified web assets dirs (including `keep_data` archived plugins so restore works immediately)
    // and self-heal bundled `featured-local` plugin paths & manifests across release upgrades.
    const provMap = await this.listProvenance()
    for (const [pluginId, prov] of provMap.entries()) {
      let rec = this.plugins.getPlugin(pluginId)
      if (!rec || rec.dataState === 'purged') continue
      let effectiveDir = prov.installedDir
      let healedFeaturedDir = false
      const isFeaturedLocal = prov.sourceId === 'featured-local'
      const existingPlacement = isFeaturedLocal && this.sidecars && rec.runtimeKind === 'out-of-proc-sidecar'
        ? await this.sidecars.getPlacement(pluginId).catch(() => null)
        : null
      const isDevMode = existingPlacement?.meta['devMode'] === true
      if (isFeaturedLocal) {
        const feat = this.featuredCatalog.get(pluginId)
        const featDir = feat?.sourceDir
        if (
          featDir
          && existsSync(featDir)
          && (!effectiveDir || !existsSync(effectiveDir) || (feat.version === rec.version && effectiveDir !== featDir))
        ) {
          effectiveDir = featDir
          healedFeaturedDir = true
        }
        // Refresh bundled featured manifest in place when upgraded (e.g. slimmed tool surface / post-rename cleanup),
        // preserving user enabled/config/dataState and never clobbering active `devMode` overrides.
        if (
          feat?.manifest
          && !isDevMode
          && typeof this.plugins.refreshInstalledManifest === 'function'
          && JSON.stringify(rec.manifest) !== JSON.stringify(feat.manifest)
        ) {
          const refreshed = await this.plugins.refreshInstalledManifest(pluginId, feat.manifest).catch(() => null)
          if (refreshed) rec = refreshed
        }
      }
      if (!effectiveDir || !existsSync(effectiveDir)) continue
      if (healedFeaturedDir) {
        await this.db.query(
          `UPDATE plugin_provenance SET installed_dir = $2, updated_at = $3 WHERE plugin_id = $1`,
          [pluginId, effectiveDir, now],
        ).catch(() => undefined)
      }
      if (isFeaturedLocal && this.sidecars && rec.runtimeKind === 'out-of-proc-sidecar') {
        if (!existingPlacement) {
          await this.configureInstalledSidecar(rec, effectiveDir).catch(() => undefined)
        } else if (!isDevMode && existingPlacement.meta['installedDir'] !== effectiveDir) {
          await this.sidecars.configurePlacement(pluginId, {
            meta: { installedDir: effectiveDir },
          }).catch(() => undefined)
        }
      }
      const relWebDir = rec.manifest.runtime?.web?.assetsDir
      if (typeof relWebDir === 'string' && relWebDir.trim()) {
        try {
          const resolvedWeb = resolveSafeSubdirInPluginRoot(effectiveDir, relWebDir)
          if (resolvedWeb) this.plugins.setPluginWebAssetsDir(pluginId, resolvedWeb)
        } catch {
          // ignore tampered or removed directory on startup
        }
      }
    }
  }

  startRevocationPoller(): void {
    if (this.pollerStarted) return
    this.pollerStarted = true
    if (this.abortCtrl.signal.aborted) {
      this.abortCtrl = new AbortController()
    }
    // OPUS-M-P2-1: Poll revoked.json immediately on startup as well as every 15 minutes.
    void this.checkAllRevocations().catch((err: unknown) => {
      this.log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'startup revoked.json poll failed')
    })
    this.revocationTimer = setInterval(() => {
      void this.checkAllRevocations().catch((err: unknown) => {
        this.log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'periodic revoked.json poll failed')
      })
    }, this.pollIntervalMs)
    this.revocationTimer.unref?.()
  }

  stop(): void {
    if (this.revocationTimer) {
      clearInterval(this.revocationTimer)
      this.revocationTimer = undefined
    }
    this.pollerStarted = false
    try { this.abortCtrl.abort(new Error('plugin registry service stopped')) } catch { /* ignore */ }
  }

  private assertSafeOutboundUrl(rawUrl: string, opts: { forbidJsDelivr?: boolean; githubAssetsOnly?: boolean } = {}): URL {
    let u: URL
    try {
      u = new URL(rawUrl)
    } catch {
      throw new ProtocolError('E_VALIDATION', `malformed outbound URL "${rawUrl}"`)
    }
    if (u.username || u.password) {
      throw new ProtocolError('E_FORBIDDEN', 'outbound URL must not contain embedded credentials')
    }
    if (u.hostname.includes('%') || u.host.includes('%')) {
      throw new ProtocolError('E_FORBIDDEN', 'outbound URL must not contain IPv6 zone identifiers')
    }
    if (opts.forbidJsDelivr && isJsDelivrUrl(u.href)) {
      throw new ProtocolError('E_FORBIDDEN', 'revoked.json kill-switch must not fetch from jsDelivr CDN')
    }
    if (!this.allowLoopbackForTest) {
      if (u.protocol !== 'https:') {
        throw new ProtocolError('E_FORBIDDEN', 'registry and asset downloads must use https://')
      }
      if (isLoopbackHost(u.hostname) || isPrivateOrMetadataIp(u.hostname)) {
        throw new ProtocolError('E_FORBIDDEN', 'outbound request to loopback, private, or metadata address is forbidden')
      }
    } else if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      throw new ProtocolError('E_FORBIDDEN', 'outbound URL must use https:// or http://')
    }
    if (opts.githubAssetsOnly && !this.allowLoopbackForTest) {
      const host = u.hostname.toLowerCase().replace(/\.+$/, '')
      const isGh = GITHUB_ASSET_HOSTS.has(host) || host.endsWith('.githubusercontent.com')
      if (!isGh) {
        throw new ProtocolError('E_FORBIDDEN', `GitHub release asset download host "${host}" is not on the GitHub asset allowlist`)
      }
    }
    return u
  }

  private getSafeFetch(
    resourceUrl: string,
    maxBytes: number,
    opts: { forbidJsDelivr?: boolean } = {},
  ): typeof fetch {
    return createSsrfGuardedFetch({
      resourceUrl,
      maxBytes,
      timeoutMs: 20_000,
      maxRedirects: 5,
      allowRedirects: true,
      allowPrivateIp: this.allowLoopbackForTest,
      allowInsecureHttp: this.allowLoopbackForTest,
      blockLoopback: !this.allowLoopbackForTest,
      signal: this.abortCtrl.signal,
      ...(opts.forbidJsDelivr
        ? {
            validateUrl: (u: URL) => {
              if (isJsDelivrUrl(u.href)) {
                throw new McpSsrfError('redirect_origin', u.origin, 'revoked.json must not redirect to jsDelivr CDN')
              }
            },
          }
        : {}),
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
    })
  }

  private async fetchBytes(
    url: string,
    opts: {
      maxBytes: number
      ifNoneMatch?: string | null
      accept?: string
      forbidJsDelivr?: boolean
      githubAssetsOnly?: boolean
    } = { maxBytes: MAX_METADATA_BYTES },
  ): Promise<{ status: number; bytes: Buffer; etag: string | null; serverDateMs: number | null }> {
    const parsedUrl = this.assertSafeOutboundUrl(url, {
      forbidJsDelivr: opts.forbidJsDelivr,
      githubAssetsOnly: opts.githubAssetsOnly,
    })
    const safeFetch = this.getSafeFetch(parsedUrl.href, opts.maxBytes, {
      forbidJsDelivr: opts.forbidJsDelivr,
    })
    const headers: Record<string, string> = {
      accept: opts.accept ?? 'application/json, application/octet-stream',
      'user-agent': `AnywhereAI-Core/${this.hostVersion}`,
    }
    if (opts.ifNoneMatch) headers['if-none-match'] = opts.ifNoneMatch
    let res: Response
    try {
      res = await safeFetch(parsedUrl.href, { method: 'GET', headers })
    } catch (err) {
      if (err instanceof McpSsrfError) {
        if (err.code === 'timeout') {
          throw new ProtocolError('E_TIMEOUT', `registry fetch timed out: ${err.message}`, { code: err.code, origin: err.origin })
        }
        if (err.code === 'lookup_failed') {
          throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `registry DNS lookup failed: ${err.message}`, { code: err.code, origin: err.origin })
        }
        if (err.code === 'too_large') {
          throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `registry response exceeded limit: ${err.message}`, { code: err.code, origin: err.origin })
        }
        throw new ProtocolError('E_FORBIDDEN', `SSRF protection blocked registry request: ${err.message}`, {
          code: err.code,
          origin: err.origin,
        })
      }
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `registry fetch failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    const dateHdr = res.headers.get('date')
    const serverDateMs = dateHdr && !Number.isNaN(Date.parse(dateHdr)) ? Date.parse(dateHdr) : null
    if (serverDateMs !== null && Math.abs(this.now() - serverDateMs) > CLOCK_SKEW_TOLERANCE_MS) {
      this.lastClockSkewWarning = true
      this.log?.warn({ localMs: this.now(), serverDateMs }, 'local system clock differs from registry HTTP Date by > 10 minutes')
    }
    if (res.status === 304) {
      return { status: 304, bytes: Buffer.alloc(0), etag: res.headers.get('etag') ?? opts.ifNoneMatch ?? null, serverDateMs }
    }
    const arr = await res.arrayBuffer()
    const bytes = Buffer.from(arr)
    if (bytes.byteLength > opts.maxBytes) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `registry response exceeded limit of ${opts.maxBytes} bytes`)
    }
    return { status: res.status, bytes, etag: res.headers.get('etag'), serverDateMs }
  }

  private allowedKeysForSource(source: RegistrySourceRecord): Readonly<Record<string, string>> {
    // Official default source ALWAYS pins `this.pinnedKeys` (ignores any tampered DB key overrides).
    if (source.isDefault || source.sourceId === DEFAULT_REGISTRY_SOURCE_ID) {
      return this.pinnedKeys
    }
    return source.publicKeys
  }

  // ── 1. Registry Source Management ──────────────────────────────────────────────────────────────
  async listSources(): Promise<RegistrySourceRecord[]> {
    const rows = (await this.db.query<RegistrySourceRow>(
      `SELECT * FROM plugin_registry_sources ORDER BY is_default DESC, created_at ASC, source_id ASC`,
    )).rows
    return rows.map(rowToSource)
  }

  async getSource(sourceId: string): Promise<RegistrySourceRecord | null> {
    const row = (await this.db.query<RegistrySourceRow>(
      `SELECT * FROM plugin_registry_sources WHERE source_id = $1 LIMIT 1`,
      [sourceId],
    )).rows[0]
    return row ? rowToSource(row) : null
  }

  private validateCustomSourceInput(input: {
    sourceId: string
    name: string
    baseUrl: string
    publicKeys: Record<string, string>
    mirrorUrls?: string[] | undefined
    enabled?: boolean | undefined
  }): {
    sourceId: string
    name: string
    baseUrl: string
    cleanKeys: Record<string, string>
    mirrorUrls: string[]
    enabled: boolean
  } {
    const sourceId = String(input.sourceId || '').trim().toLowerCase()
    if (!SAFE_SOURCE_ID_RE.test(sourceId)) {
      throw new ProtocolError('E_VALIDATION', `invalid registry sourceId "${sourceId}"`)
    }
    if (sourceId === DEFAULT_REGISTRY_SOURCE_ID) {
      throw new ProtocolError('E_FORBIDDEN', 'cannot overwrite pinned official registry source; add a custom source instead')
    }
    const baseUrl = normalizeRegistryBaseUrl(input.baseUrl, this.allowLoopbackForTest)
    const rawMirrors = input.mirrorUrls ?? []
    if (!Array.isArray(rawMirrors) || rawMirrors.length > 10) {
      throw new ProtocolError('E_VALIDATION', 'custom registry source may specify at most 10 mirror URLs')
    }
    const mirrorUrls = rawMirrors.map((u) => normalizeRegistryBaseUrl(u, this.allowLoopbackForTest))
    if (!input.publicKeys || typeof input.publicKeys !== 'object' || Array.isArray(input.publicKeys)) {
      throw new ProtocolError('E_VALIDATION', 'custom registry source must provide publicKeys object')
    }
    const keyEntries = Object.entries(input.publicKeys)
    if (keyEntries.length === 0) {
      throw new ProtocolError('E_VALIDATION', 'custom registry source must provide at least one pinned Ed25519 public key')
    }
    if (keyEntries.length > MAX_PUBLIC_KEYS_PER_SOURCE) {
      throw new ProtocolError('E_VALIDATION', `custom registry source may specify at most ${MAX_PUBLIC_KEYS_PER_SOURCE} public keys`)
    }
    const cleanKeys: Record<string, string> = Object.create(null) as Record<string, string>
    for (const [k, pem] of keyEntries) {
      if (FORBIDDEN_PROFILE_KEYS.has(k) || !SAFE_KEY_ID_RE.test(k)) {
        throw new ProtocolError('E_VALIDATION', `invalid public keyId "${k}"`)
      }
      assertValidEd25519PublicKeyPem(pem, `publicKeys.${k}`)
      cleanKeys[k] = pem.trim()
    }
    const safeKeyObj: Record<string, string> = {}
    for (const [k, v] of Object.entries(cleanKeys)) {
      Object.defineProperty(safeKeyObj, k, { value: v, enumerable: true, writable: true, configurable: true })
    }
    return {
      sourceId,
      name: String(input.name || '').trim().slice(0, 120) || sourceId,
      baseUrl,
      cleanKeys: safeKeyObj,
      mirrorUrls,
      enabled: input.enabled !== false,
    }
  }

  async upsertSource(input: {
    sourceId: string
    name: string
    baseUrl: string
    publicKeys: Record<string, string>
    mirrorUrls?: string[] | undefined
    enabled?: boolean | undefined
  }): Promise<RegistrySourceRecord> {
    const validated = this.validateCustomSourceInput(input)
    const existing = await this.getSource(validated.sourceId)
    if (!existing) {
      const countRow = (await this.db.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM plugin_registry_sources WHERE is_default = FALSE`,
      )).rows[0]
      if (Number(countRow?.c ?? 0) >= MAX_CUSTOM_REGISTRY_SOURCES) {
        throw new ProtocolError('E_FORBIDDEN', `maximum of ${MAX_CUSTOM_REGISTRY_SOURCES} custom registry sources reached`)
      }
    }
    const now = this.now()
    const row = (await this.db.query<RegistrySourceRow>(
      `INSERT INTO plugin_registry_sources (
         source_id, name, base_url, public_keys_json, mirror_urls_json, enabled, is_default, created_at, updated_at
       ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, FALSE, $7, $7)
       ON CONFLICT (source_id) DO UPDATE SET
         name = EXCLUDED.name,
         base_url = EXCLUDED.base_url,
         public_keys_json = EXCLUDED.public_keys_json,
         mirror_urls_json = EXCLUDED.mirror_urls_json,
         enabled = EXCLUDED.enabled,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        validated.sourceId,
        validated.name,
        validated.baseUrl,
        JSON.stringify(validated.cleanKeys),
        JSON.stringify(validated.mirrorUrls),
        validated.enabled,
        now,
      ],
    )).rows[0]!
    return rowToSource(row)
  }

  async deleteSource(sourceId: string): Promise<{ ok: true; sourceId: string }> {
    if (sourceId === DEFAULT_REGISTRY_SOURCE_ID) {
      throw new ProtocolError('E_FORBIDDEN', 'cannot delete the default official registry source')
    }
    const res = await this.db.query(`DELETE FROM plugin_registry_sources WHERE source_id = $1`, [sourceId])
    if ((res.rowCount ?? 0) === 0) {
      throw new ProtocolError('E_NOT_FOUND', `registry source "${sourceId}" not found`)
    }
    await this.db.query(`DELETE FROM plugin_revocation_state WHERE source_id = $1`, [sourceId]).catch(() => undefined)
    return { ok: true, sourceId }
  }

  // ── 2. Signed Merkle Index Sync (`index.json` + `index.json.sig`) ──────────────────────────────
  async syncIndex(sourceId: string = DEFAULT_REGISTRY_SOURCE_ID): Promise<{
    source: RegistrySourceRecord
    index: RegistryIndexDocument
    activeBaseUrl: string
    expired: boolean
    clockSkewWarning: boolean
  }> {
    const existingFlight = this.syncInFlight.get(sourceId)
    if (existingFlight) return existingFlight
    const task = this.syncIndexInner(sourceId).finally(() => {
      if (this.syncInFlight.get(sourceId) === task) {
        this.syncInFlight.delete(sourceId)
      }
    })
    this.syncInFlight.set(sourceId, task)
    return task
  }

  private async syncIndexInner(sourceId: string): Promise<{
    source: RegistrySourceRecord
    index: RegistryIndexDocument
    activeBaseUrl: string
    expired: boolean
    clockSkewWarning: boolean
  }> {
    const source = await this.getSource(sourceId)
    if (!source) throw new ProtocolError('E_NOT_FOUND', `registry source "${sourceId}" not found`)
    const allowedKeys = this.allowedKeysForSource(source)
    const candidates = [source.baseUrl, ...source.mirrorUrls]

    let lastErr: unknown
    let expiredFallback: { parsed: RegistryIndexDocument; base: string } | null = null

    for (const base of candidates) {
      try {
        const indexUrl = new URL('index.json', base).toString()
        const sigUrl = new URL('index.json.sig', base).toString()
        const [idxRes, sigRes] = await Promise.all([
          this.fetchBytes(indexUrl, { maxBytes: MAX_METADATA_BYTES }),
          this.fetchBytes(sigUrl, { maxBytes: 64 * 1024 }),
        ])
        if (idxRes.status !== 200) {
          throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `index.json HTTP ${idxRes.status}`)
        }
        if (sigRes.status !== 200) {
          throw new ProtocolError('E_REGISTRY_SIGNATURE', `index.json.sig HTTP ${sigRes.status}`)
        }
        let sigDoc: unknown
        try {
          sigDoc = JSON.parse(sigRes.bytes.toString('utf8'))
        } catch {
          throw new ProtocolError('E_REGISTRY_SIGNATURE', 'index.json.sig is not valid JSON')
        }
        const verified = verifySignedRegistryPayload({
          rawBytes: idxRes.bytes,
          sigDoc,
          allowedKeys,
          docLabel: 'index.json',
        })
        let parsed: RegistryIndexDocument
        try {
          parsed = JSON.parse(idxRes.bytes.toString('utf8')) as RegistryIndexDocument
        } catch {
          throw new ProtocolError('E_VALIDATION', 'index.json is not valid JSON')
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new ProtocolError('E_VALIDATION', 'index.json must be a JSON object')
        }
        if (typeof parsed.keyId !== 'string' || parsed.keyId !== verified.keyId) {
          throw new ProtocolError('E_REGISTRY_SIGNATURE', `index.json keyId "${String(parsed.keyId)}" does not match signature envelope keyId "${verified.keyId}"`)
        }
        if (parsed.schemaVersion !== '1.0' || !Number.isSafeInteger(parsed.serial) || parsed.serial <= 0 || !Array.isArray(parsed.plugins)) {
          throw new ProtocolError('E_VALIDATION', 'index.json failed schema validation')
        }
        if (typeof parsed.generatedAt !== 'string' || typeof parsed.expiresAt !== 'string') {
          throw new ProtocolError('E_VALIDATION', 'index.json generatedAt/expiresAt must be ISO timestamp strings')
        }
        const expiresAtMs = Date.parse(parsed.expiresAt)
        const generatedAtMs = Date.parse(parsed.generatedAt)
        if (Number.isNaN(expiresAtMs) || Number.isNaN(generatedAtMs) || expiresAtMs <= generatedAtMs) {
          throw new ProtocolError('E_VALIDATION', 'index.json has invalid generatedAt/expiresAt timestamps')
        }
        const expired = this.now() > expiresAtMs + CLOCK_SKEW_TOLERANCE_MS

        // Validate every entry's Merkle anchor format and uniqueness
        const seenIds = new Set<string>()
        for (const entry of parsed.plugins) {
          if (
            !entry
            || typeof entry !== 'object'
            || typeof entry.id !== 'string'
            || typeof entry.slug !== 'string'
            || typeof entry.detailSha256 !== 'string'
            || !PLUGIN_ID_RE.test(entry.id)
            || entry.id.includes('..')
            || !SAFE_SHA256_RE.test(entry.detailSha256)
            || !Number.isSafeInteger(entry.detailSize)
            || entry.detailSize <= 0
          ) {
            throw new ProtocolError('E_VALIDATION', `invalid index entry for plugin "${String(entry?.id)}"`)
          }
          if (seenIds.has(entry.id)) {
            throw new ProtocolError('E_VALIDATION', `duplicate index entry "${entry.id}"`)
          }
          seenIds.add(entry.id)
          if (entry.id.startsWith('anywhere.')) {
            throw new ProtocolError('E_FORBIDDEN', `registry index may not publish reserved official id "${entry.id}"`)
          }
          normalizeSafeArchivePath(entry.metaPath)
        }

        // If expired and more mirrors remain, remember fallback and try fresher mirrors first
        if (expired) {
          if (!expiredFallback || parsed.serial > expiredFallback.parsed.serial) {
            expiredFallback = { parsed, base }
          }
          continue
        }

        const now = this.now()
        const updated = await this.db.tx(async (tx) => {
          const locked = (await tx.query<RegistrySourceRow>(
            `SELECT * FROM plugin_registry_sources WHERE source_id = $1 FOR UPDATE`,
            [sourceId],
          )).rows[0]
          if (!locked) throw new ProtocolError('E_NOT_FOUND', `registry source "${sourceId}" not found`)
          const currentSerial = Number(locked.last_index_serial ?? 0)
          if (parsed.serial < currentSerial) {
            throw new ProtocolError(
              'E_REGISTRY_ROLLBACK',
              `index.json serial ${parsed.serial} is older than persisted serial ${currentSerial}`,
              { serial: parsed.serial, lastSerial: currentSerial, sourceId },
            )
          }
          return (await tx.query<RegistrySourceRow>(
            `UPDATE plugin_registry_sources
                SET last_index_serial = $2,
                    last_index_json = $3::jsonb,
                    last_synced_at = $4,
                    last_error = NULL,
                    updated_at = $4
              WHERE source_id = $1 AND last_index_serial <= $2
              RETURNING *`,
            [sourceId, parsed.serial, JSON.stringify(parsed), now],
          )).rows[0]!
        })

        return {
          source: rowToSource(updated),
          index: parsed,
          activeBaseUrl: base,
          expired: false,
          clockSkewWarning: this.lastClockSkewWarning,
        }
      } catch (err) {
        lastErr = err
        // Security violations MUST fail closed immediately — do NOT silently retry mirrors!
        if (
          err instanceof ProtocolError
          && (err.code === 'E_REGISTRY_SIGNATURE' || err.code === 'E_REGISTRY_ROLLBACK' || err.code === 'E_FORBIDDEN')
        ) {
          await this.db.query(
            `UPDATE plugin_registry_sources SET last_error = $2, updated_at = $3 WHERE source_id = $1`,
            [sourceId, err.message, this.now()],
          ).catch(() => undefined)
          throw err
        }
      }
    }

    // All mirrors returned expired signed index (and no fresh mirror succeeded)
    if (expiredFallback) {
      const { parsed, base } = expiredFallback
      const now = this.now()
      const updated = await this.db.tx(async (tx) => {
        const locked = (await tx.query<RegistrySourceRow>(
          `SELECT * FROM plugin_registry_sources WHERE source_id = $1 FOR UPDATE`,
          [sourceId],
        )).rows[0]
        if (!locked) throw new ProtocolError('E_NOT_FOUND', `registry source "${sourceId}" not found`)
        const currentSerial = Number(locked.last_index_serial ?? 0)
        if (parsed.serial < currentSerial) {
          throw new ProtocolError(
            'E_REGISTRY_ROLLBACK',
            `index.json serial ${parsed.serial} is older than persisted serial ${currentSerial}`,
            { serial: parsed.serial, lastSerial: currentSerial, sourceId },
          )
        }
        return (await tx.query<RegistrySourceRow>(
          `UPDATE plugin_registry_sources
              SET last_error = $2,
                  updated_at = $3
            WHERE source_id = $1
            RETURNING *`,
          [sourceId, `index.json expired (expiresAt=${parsed.expiresAt})`, now],
        )).rows[0]!
      })
      return {
        source: rowToSource(updated),
        index: parsed,
        activeBaseUrl: base,
        expired: true,
        clockSkewWarning: this.lastClockSkewWarning,
      }
    }

    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'unknown error')
    await this.db.query(
      `UPDATE plugin_registry_sources SET last_error = $2, updated_at = $3 WHERE source_id = $1`,
      [sourceId, msg, this.now()],
    ).catch(() => undefined)
    if (lastErr instanceof ProtocolError) throw lastErr
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `failed to sync registry "${sourceId}": ${msg}`)
  }

  /**
   * Fetch and cryptographically verify `plugins/<id>.json` against the signed Merkle anchor
   * (`detailSha256` + `detailSize`) in `index.json`.
   */
  async fetchVerifiedPluginDetail(
    sourceId: string,
    pluginId: string,
  ): Promise<{
    source: RegistrySourceRecord
    activeBaseUrl: string
    indexEntry: RegistryIndexPluginEntry
    detail: RegistryPluginDetailDocument
    detailSha256: string
    expired: boolean
  }> {
    const synced = await this.syncIndex(sourceId)
    if (synced.expired) {
      throw new ProtocolError('E_REGISTRY_EXPIRED', `registry "${sourceId}" index has expired (expiresAt=${synced.index.expiresAt})`)
    }
    const indexEntry = synced.index.plugins.find((p) => p.id === pluginId)
    if (!indexEntry) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found in registry "${sourceId}"`, {
        sourceId,
        pluginId,
      })
    }
    const safeMetaPath = normalizeSafeArchivePath(indexEntry.metaPath)
    const mirrorOrder = [
      synced.activeBaseUrl,
      ...[synced.source.baseUrl, ...synced.source.mirrorUrls].filter((u) => u !== synced.activeBaseUrl),
    ]

    let lastErr: unknown
    for (const base of mirrorOrder) {
      try {
        const baseOrigin = new URL(base).origin
        const resolvedUrl = new URL(safeMetaPath, base)
        if (resolvedUrl.origin !== baseOrigin) {
          throw new ProtocolError('E_FORBIDDEN', `plugin detail metaPath "${safeMetaPath}" escaped registry origin`)
        }
        const res = await this.fetchBytes(resolvedUrl.toString(), { maxBytes: MAX_METADATA_BYTES })
        if (res.status !== 200) {
          throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `failed to fetch plugin detail ${safeMetaPath}: HTTP ${res.status}`)
        }
        // Merkle link #2: raw byte size + timingSafeEqual SHA-256 verification
        if (res.bytes.byteLength !== indexEntry.detailSize) {
          throw new ProtocolError(
            'E_REGISTRY_SIGNATURE',
            `Merkle detailSize mismatch for "${pluginId}": expected ${indexEntry.detailSize}, got ${res.bytes.byteLength}`,
            { pluginId, expectedSize: indexEntry.detailSize, actualSize: res.bytes.byteLength },
          )
        }
        const actualDetailSha = sha256Hex(res.bytes)
        if (!timingSafeHexEqual(actualDetailSha, indexEntry.detailSha256)) {
          throw new ProtocolError(
            'E_REGISTRY_SIGNATURE',
            `Merkle detailSha256 mismatch for "${pluginId}"`,
            { pluginId, expectedSha256: indexEntry.detailSha256, actualSha256: actualDetailSha },
          )
        }
        let detail: RegistryPluginDetailDocument
        try {
          detail = JSON.parse(res.bytes.toString('utf8')) as RegistryPluginDetailDocument
        } catch {
          throw new ProtocolError('E_VALIDATION', `plugin detail "${safeMetaPath}" is not valid JSON`)
        }
        this.validateTripleImmutableDetail(detail, indexEntry)
        return {
          source: synced.source,
          activeBaseUrl: base,
          indexEntry,
          detail,
          detailSha256: actualDetailSha,
          expired: synced.expired,
        }
      } catch (err) {
        lastErr = err
        if (err instanceof ProtocolError && (err.code === 'E_REGISTRY_SIGNATURE' || err.code === 'E_FORBIDDEN' || err.code === 'E_VALIDATION')) {
          throw err
        }
      }
    }
    if (lastErr instanceof ProtocolError) throw lastErr
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `failed to fetch plugin detail for "${pluginId}": ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`)
  }

  private validateTripleImmutableDetail(detail: RegistryPluginDetailDocument, indexEntry: RegistryIndexPluginEntry): void {
    if (!detail || typeof detail !== 'object' || Array.isArray(detail) || detail.id !== indexEntry.id || detail.slug !== indexEntry.slug) {
      throw new ProtocolError('E_REGISTRY_SIGNATURE', `detail id/slug mismatch against signed index entry "${indexEntry.id}"`)
    }
    if (detail.id.startsWith('anywhere.') || detail.id.includes('..')) {
      throw new ProtocolError('E_FORBIDDEN', `external registry plugin cannot claim official/invalid namespace "${detail.id}"`)
    }
    if (typeof detail.repo !== 'string' || !GITHUB_REPO_ONLY_RE.test(detail.repo.trim()) || detail.repo.includes('..')) {
      throw new ProtocolError('E_VALIDATION', `plugin "${detail.id}" has invalid GitHub repo "${String(detail.repo)}"`)
    }
    if (!Number.isSafeInteger(detail.githubRepoId) || detail.githubRepoId <= 0) {
      throw new ProtocolError('E_VALIDATION', `plugin "${detail.id}" missing immutable numeric githubRepoId`)
    }
    if (!Number.isSafeInteger(detail.githubOwnerId) || detail.githubOwnerId <= 0) {
      throw new ProtocolError('E_VALIDATION', `plugin "${detail.id}" missing immutable numeric githubOwnerId`)
    }
    if (!Array.isArray(detail.maintainers) || detail.maintainers.length === 0) {
      throw new ProtocolError('E_VALIDATION', `plugin "${detail.id}" must declare at least one maintainer with githubUserId`)
    }
    for (const m of detail.maintainers) {
      if (!m || typeof m.github !== 'string' || !m.github.trim() || !Number.isSafeInteger(m.githubUserId) || m.githubUserId <= 0) {
        throw new ProtocolError('E_VALIDATION', `plugin "${detail.id}" contains invalid maintainer githubUserId`)
      }
    }
    if (!Array.isArray(detail.versions) || detail.versions.length === 0) {
      throw new ProtocolError('E_VALIDATION', `plugin "${detail.id}" has no published versions`)
    }
  }

  private async assertImmutableOwnershipContinuity(
    pluginId: string,
    detail: RegistryPluginDetailDocument,
    versionEntry: RegistryPluginVersionEntry,
  ): Promise<void> {
    const existing = await this.getProvenance(pluginId)
    const maintainerIds = [...new Set(detail.maintainers.map((m) => m.githubUserId))].sort((a, b) => a - b)
    if (!Number.isSafeInteger(versionEntry.releaseAuthorUserId) || (versionEntry.releaseAuthorUserId ?? 0) <= 0) {
      throw new ProtocolError(
        'E_OWNERSHIP_CHANGED',
        `registry release "${pluginId}@${versionEntry.version}" is missing immutable numeric releaseAuthorUserId`,
        { pluginId, version: versionEntry.version },
      )
    }
    const releaseAuthorId = versionEntry.releaseAuthorUserId as number
    if (!maintainerIds.includes(releaseAuthorId)) {
      throw new ProtocolError(
        'E_OWNERSHIP_CHANGED',
        `release author githubUserId ${releaseAuthorId} is not in declared maintainers for "${pluginId}"`,
        { pluginId, releaseAuthorUserId: releaseAuthorId, maintainerUserIds: maintainerIds },
      )
    }
    if (!existing) return
    // Unpinned bundled `featured-local` provenance carries no immutable GitHub repo/owner/maintainer IDs;
    // upgrading to a signed Official Registry release establishes the initial triple-immutable provenance pin.
    const isUnpinnedFeaturedLocal =
      existing.sourceId === 'featured-local'
      && existing.githubRepoId === null
      && existing.githubOwnerId === null
      && existing.maintainerUserIds.length === 0
    if (isUnpinnedFeaturedLocal) return
    if (existing.repo && existing.repo.toLowerCase() !== detail.repo.trim().toLowerCase()) {
      throw new ProtocolError(
        'E_OWNERSHIP_CHANGED',
        `repository name changed for "${pluginId}" (${existing.repo} -> ${detail.repo}); possible repository rename or transfer`,
        { pluginId, previousRepo: existing.repo, newRepo: detail.repo },
      )
    }
    if (existing.githubRepoId !== null && existing.githubRepoId !== detail.githubRepoId) {
      throw new ProtocolError(
        'E_OWNERSHIP_CHANGED',
        `immutable githubRepoId changed for "${pluginId}" (${existing.githubRepoId} -> ${detail.githubRepoId})`,
        { pluginId, previousRepoId: existing.githubRepoId, newRepoId: detail.githubRepoId },
      )
    }
    if (existing.githubOwnerId !== null && existing.githubOwnerId !== detail.githubOwnerId) {
      throw new ProtocolError(
        'E_OWNERSHIP_CHANGED',
        `immutable githubOwnerId changed for "${pluginId}" (${existing.githubOwnerId} -> ${detail.githubOwnerId}); possible repository transfer`,
        { pluginId, previousOwnerId: existing.githubOwnerId, newOwnerId: detail.githubOwnerId },
      )
    }
    if (existing.maintainerUserIds.length > 0) {
      const prevSorted = [...new Set(existing.maintainerUserIds)].sort((a, b) => a - b)
      // Require release author to be in previously pinned maintainers AND reject silent maintainer-set changes
      // (defends against 2-step maintainer takeover where [Alice] -> [Alice, Mallory] -> [Mallory]).
      const exactSameSet =
        prevSorted.length === maintainerIds.length
        && prevSorted.every((id, i) => id === maintainerIds[i])
      if (!prevSorted.includes(releaseAuthorId) || !exactSameSet) {
        throw new ProtocolError(
          'E_OWNERSHIP_CHANGED',
          `maintainer identity set changed for "${pluginId}" ([${prevSorted.join(',')}] -> [${maintainerIds.join(',')}]); possible account takeover`,
          { pluginId, previousMaintainers: prevSorted, newMaintainers: maintainerIds, releaseAuthorUserId: releaseAuthorId },
        )
      }
    }
  }

  // ── 3. 15-Minute ETag `revoked.json` Kill-Switch ───────────────────────────────────────────────
  async listRevocationAlerts(): Promise<PluginRevocationAlert[]> {
    const rows = (await this.db.query<RevocationRow>(
      `SELECT * FROM plugin_revocation_state ORDER BY detected_at DESC, plugin_id ASC, source_id ASC`,
    )).rows
    return rows.map(rowToRevocation)
  }

  async getRevocationAlert(pluginId: string): Promise<PluginRevocationAlert | null> {
    const rows = (await this.db.query<RevocationRow>(
      `SELECT * FROM plugin_revocation_state WHERE plugin_id = $1`,
      [pluginId],
    )).rows
    return pickHighestSeverityRevocation(rows.map(rowToRevocation))
  }

  /**
   * Evaluate persisted `revoked.json` rule sets across all applicable enabled sources + active alerts
   * for a specific `(pluginId, version, assetSha256)`. Never relies solely on `plugin_revocation_state`
   * (so newly installed or reinstalled plugins are blocked even when subsequent polls hit `304 Not Modified`).
   */
  async findMatchingRevocation(
    pluginId: string,
    version: string,
    opts: { assetSha256?: string | null; sourceId?: string | null } = {},
  ): Promise<{ sourceId: string; entry: RevocationEntry } | null> {
    if (pluginId.startsWith('anywhere.')) return null
    const prov = await this.getProvenance(pluginId)
    const effectiveSourceId = opts.sourceId ?? prov?.sourceId ?? null
    const effectiveSha = opts.assetSha256 ?? prov?.assetSha256 ?? null
    const sources = (await this.listSources()).filter((s) => s.enabled)
    const matches: Array<{ sourceId: string; entry: RevocationEntry; severity: RevocationSeverity }> = []

    for (const src of sources) {
      const isOfficialSource = src.isDefault || src.sourceId === DEFAULT_REGISTRY_SOURCE_ID
      // Custom sources may only revoke plugins originating from that same custom source
      if (!isOfficialSource && effectiveSourceId !== src.sourceId) continue
      const rules = src.lastRevoked?.revocations ?? []
      for (const entry of rules) {
        if (entry.severity === 'advisory') continue
        if (revocationEntryMatches(entry, pluginId, version, effectiveSha)) {
          matches.push({ sourceId: src.sourceId, entry, severity: entry.severity })
        }
      }
    }

    // Also inspect active plugin_revocation_state rows for this exact version/sha
    const alertRows = (await this.db.query<RevocationRow>(
      `SELECT * FROM plugin_revocation_state WHERE plugin_id = $1`,
      [pluginId],
    )).rows
    for (const row of alertRows) {
      if (row.severity === 'advisory') continue
      const isOfficialRow = row.source_id === DEFAULT_REGISTRY_SOURCE_ID
      if (!isOfficialRow && effectiveSourceId !== row.source_id) continue
      const entry: RevocationEntry = {
        pluginId: row.plugin_id,
        affectedVersions: row.affected_versions,
        ...(row.asset_sha256 ? { assetSha256: row.asset_sha256 } : {}),
        severity: row.severity,
        reason: row.reason_json ?? { zh: '安全下架通知', en: 'Security revocation' },
        ...(row.fixed_in ? { fixedIn: row.fixed_in } : {}),
        issuedAt: row.issued_at,
      }
      if (revocationEntryMatches(entry, pluginId, version, effectiveSha)) {
        matches.push({ sourceId: row.source_id, entry, severity: entry.severity })
      }
    }

    const worst = pickHighestSeverityRevocation(matches)
    return worst ? { sourceId: worst.sourceId, entry: worst.entry } : null
  }

  /** Central kill-switch enforcement gate invoked by `PluginManager.installPlugin()` and `PluginManager.enable()`. */
  async assertNotRevoked(
    pluginId: string,
    version: string,
    opts: { assetSha256?: string | null; sourceId?: string | null } = {},
  ): Promise<void> {
    const match = await this.findMatchingRevocation(pluginId, version, opts)
    if (!match) return
    throw new ProtocolError(
      'E_PLUGIN_REVOKED',
      `plugin "${pluginId}@${version}" is blocked by active security revocation (${match.entry.severity})`,
      {
        pluginId,
        version,
        sourceId: match.sourceId,
        severity: match.entry.severity,
        fixedIn: match.entry.fixedIn ?? null,
      },
    )
  }

  async checkAllRevocations(opts: { force?: boolean } = {}): Promise<{
    checkedSources: number
    notModifiedCount: number
    matchedRevocations: PluginRevocationAlert[]
    autoDisabledPlugins: string[]
    errors: Array<{ sourceId: string; error: string }>
  }> {
    const sources = (await this.listSources()).filter((s) => s.enabled)
    let notModifiedCount = 0
    const matchedRevocations: PluginRevocationAlert[] = []
    const autoDisabledPlugins: string[] = []
    const errors: Array<{ sourceId: string; error: string }> = []

    for (const s of sources) {
      try {
        const res = await this.checkSourceRevocations(s.sourceId, { force: opts.force })
        if (res.notModified) notModifiedCount++
        matchedRevocations.push(...res.matched)
        autoDisabledPlugins.push(...res.autoDisabled)
      } catch (err) {
        errors.push({ sourceId: s.sourceId, error: err instanceof Error ? err.message : String(err) })
      }
    }
    return {
      checkedSources: sources.length,
      notModifiedCount,
      matchedRevocations,
      autoDisabledPlugins,
      errors,
    }
  }

  async checkSourceRevocations(
    sourceId: string = DEFAULT_REGISTRY_SOURCE_ID,
    opts: { force?: boolean } = {},
  ): Promise<{
    sourceId: string
    notModified: boolean
    serial: number
    etag: string | null
    matched: PluginRevocationAlert[]
    autoDisabled: string[]
  }> {
    const existingFlight = this.revokedInFlight.get(sourceId)
    if (existingFlight) return existingFlight
    const task = this.checkSourceRevocationsInner(sourceId, opts).finally(() => {
      if (this.revokedInFlight.get(sourceId) === task) {
        this.revokedInFlight.delete(sourceId)
      }
    })
    this.revokedInFlight.set(sourceId, task)
    return task
  }

  private async checkSourceRevocationsInner(
    sourceId: string,
    opts: { force?: boolean } = {},
  ): Promise<{
    sourceId: string
    notModified: boolean
    serial: number
    etag: string | null
    matched: PluginRevocationAlert[]
    autoDisabled: string[]
  }> {
    const source = await this.getSource(sourceId)
    if (!source) throw new ProtocolError('E_NOT_FOUND', `registry source "${sourceId}" not found`)
    const allowedKeys = this.allowedKeysForSource(source)

    // OPUS-M-P1-4: NEVER fetch revoked.json through long-cache jsDelivr CDN
    const candidates = [source.baseUrl, ...source.mirrorUrls].filter((u) => !isJsDelivrUrl(u))
    if (candidates.length === 0) {
      throw new ProtocolError('E_FORBIDDEN', 'no non-jsDelivr URL available for revoked.json kill-switch')
    }

    // Bypass If-None-Match when cached revoked.json has expired or was never persisted (defeats indefinite 304 freeze!)
    const cachedExpired =
      source.lastRevokedExpiresAt === null
      || this.now() > source.lastRevokedExpiresAt + CLOCK_SKEW_TOLERANCE_MS
      || !source.lastRevoked
    const effectiveEtag = opts.force || cachedExpired ? null : source.lastRevokedEtag

    let lastErr: unknown
    for (const base of candidates) {
      try {
        const revokedUrl = new URL('revoked.json', base).toString()
        const sigUrl = new URL('revoked.json.sig', base).toString()

        const revRes = await this.fetchBytes(revokedUrl, {
          maxBytes: MAX_METADATA_BYTES,
          ifNoneMatch: effectiveEtag,
          forbidJsDelivr: true,
        })

        if (revRes.status === 304) {
          const now = this.now()
          await this.db.query(
            `UPDATE plugin_registry_sources SET last_synced_at = $2, updated_at = $2 WHERE source_id = $1`,
            [sourceId, now],
          )
          // Re-apply persisted rules against any plugins installed since the last poll
          const reapplied = await this.applyRevocationRulesForSource(
            source,
            source.lastRevoked?.revocations ?? [],
            source.lastRevokedSerial,
          )
          return {
            sourceId,
            notModified: true,
            serial: source.lastRevokedSerial,
            etag: revRes.etag ?? source.lastRevokedEtag,
            matched: reapplied.matched,
            autoDisabled: reapplied.autoDisabled,
          }
        }

        if (revRes.status !== 200) {
          throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `revoked.json HTTP ${revRes.status}`)
        }

        const sigRes = await this.fetchBytes(sigUrl, { maxBytes: 64 * 1024, forbidJsDelivr: true })
        if (sigRes.status !== 200) {
          throw new ProtocolError('E_REGISTRY_SIGNATURE', `revoked.json.sig HTTP ${sigRes.status}`)
        }
        let sigDoc: unknown
        try {
          sigDoc = JSON.parse(sigRes.bytes.toString('utf8'))
        } catch {
          throw new ProtocolError('E_REGISTRY_SIGNATURE', 'revoked.json.sig is not valid JSON')
        }
        const verified = verifySignedRegistryPayload({
          rawBytes: revRes.bytes,
          sigDoc,
          allowedKeys,
          docLabel: 'revoked.json',
        })

        let parsed: RevokedListDocument
        try {
          parsed = JSON.parse(revRes.bytes.toString('utf8')) as RevokedListDocument
        } catch {
          throw new ProtocolError('E_VALIDATION', 'revoked.json is not valid JSON')
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new ProtocolError('E_VALIDATION', 'revoked.json must be a JSON object')
        }
        if (typeof parsed.keyId !== 'string' || parsed.keyId !== verified.keyId) {
          throw new ProtocolError('E_REGISTRY_SIGNATURE', `revoked.json keyId "${String(parsed.keyId)}" does not match signature envelope keyId "${verified.keyId}"`)
        }
        if (parsed.schemaVersion !== '1.0' || !Number.isSafeInteger(parsed.serial) || parsed.serial <= 0 || !Array.isArray(parsed.revocations)) {
          throw new ProtocolError('E_VALIDATION', 'revoked.json failed schema validation')
        }
        if (typeof parsed.generatedAt !== 'string' || typeof parsed.expiresAt !== 'string') {
          throw new ProtocolError('E_VALIDATION', 'revoked.json generatedAt/expiresAt must be ISO timestamp strings')
        }
        const generatedAtMs = Date.parse(parsed.generatedAt)
        const expiresAtMs = Date.parse(parsed.expiresAt)
        if (Number.isNaN(generatedAtMs) || Number.isNaN(expiresAtMs) || expiresAtMs <= generatedAtMs) {
          throw new ProtocolError('E_VALIDATION', 'revoked.json has invalid generatedAt/expiresAt timestamps')
        }
        if (this.now() > expiresAtMs + CLOCK_SKEW_TOLERANCE_MS) {
          throw new ProtocolError('E_REGISTRY_EXPIRED', `revoked.json has expired (expiresAt=${parsed.expiresAt})`)
        }

        // Anti-footgun guardrails (OPUS-M-P2-1): reject wildcard/unbounded disable/malware rules & forbid disabling `anywhere.*`.
        const validEntries: RevocationEntry[] = []
        for (const entry of parsed.revocations) {
          if (!entry || typeof entry !== 'object' || typeof entry.pluginId !== 'string' || !PLUGIN_ID_RE.test(entry.pluginId) || entry.pluginId.includes('..')) {
            throw new ProtocolError('E_VALIDATION', `invalid pluginId in revoked.json: "${String(entry?.pluginId)}"`)
          }
          if (!['advisory', 'disable', 'critical_malware'].includes(entry.severity)) {
            throw new ProtocolError('E_VALIDATION', `invalid revocation severity "${String(entry.severity)}"`)
          }
          if (entry.severity !== 'advisory' && entry.pluginId.toLowerCase().startsWith('anywhere.')) {
            throw new ProtocolError(
              'E_FORBIDDEN',
              `revoked.json guardrail: official built-in plugin "${entry.pluginId}" may only receive "advisory" notices, never "${entry.severity}"`,
            )
          }
          if (entry.assetSha256 !== undefined) {
            if (typeof entry.assetSha256 !== 'string' || !SAFE_SHA256_RE.test(entry.assetSha256)) {
              throw new ProtocolError('E_VALIDATION', `invalid assetSha256 in revoked.json for "${entry.pluginId}"`)
            }
          }
          const rawRange = typeof entry.affectedVersions === 'string' ? entry.affectedVersions.trim() : ''
          if (rawRange) {
            if (!isValidSemverRange(rawRange)) {
              throw new ProtocolError('E_VALIDATION', `invalid affectedVersions SemVer range "${rawRange}" for "${entry.pluginId}"`)
            }
            if (entry.severity !== 'advisory' && isWildcardAffectedVersions(rawRange)) {
              throw new ProtocolError(
                'E_FORBIDDEN',
                `revoked.json guardrail: unbounded/wildcard affectedVersions "${rawRange}" is forbidden for "${entry.severity}"`,
              )
            }
          } else if (!entry.assetSha256) {
            throw new ProtocolError(
              'E_FORBIDDEN',
              `revoked.json guardrail: entry for "${entry.pluginId}" must specify bounded affectedVersions or valid assetSha256`,
            )
          }
          validEntries.push({ ...entry, affectedVersions: rawRange })
        }

        const now = this.now()
        // Transactional serial lock prevents concurrent poll rollback/wipe race
        await this.db.tx(async (tx) => {
          const locked = (await tx.query<RegistrySourceRow>(
            `SELECT * FROM plugin_registry_sources WHERE source_id = $1 FOR UPDATE`,
            [sourceId],
          )).rows[0]
          if (!locked) throw new ProtocolError('E_NOT_FOUND', `registry source "${sourceId}" not found`)
          const currentSerial = Number(locked.last_revoked_serial ?? 0)
          if (parsed.serial < currentSerial) {
            throw new ProtocolError(
              'E_REGISTRY_ROLLBACK',
              `revoked.json serial ${parsed.serial} is older than persisted serial ${currentSerial}`,
              { serial: parsed.serial, lastSerial: currentSerial, sourceId },
            )
          }
          await tx.query(
            `UPDATE plugin_registry_sources
                SET last_revoked_serial = $2,
                    last_revoked_etag = $3,
                    last_revoked_json = $4::jsonb,
                    last_revoked_expires_at = $5,
                    last_synced_at = $6,
                    last_error = NULL,
                    updated_at = $6
              WHERE source_id = $1 AND last_revoked_serial <= $2`,
            [sourceId, parsed.serial, revRes.etag ?? null, JSON.stringify({ ...parsed, revocations: validEntries }), expiresAtMs, now],
          )
        })

        const applied = await this.applyRevocationRulesForSource(source, validEntries, parsed.serial)
        return {
          sourceId,
          notModified: false,
          serial: parsed.serial,
          etag: revRes.etag ?? null,
          matched: applied.matched,
          autoDisabled: applied.autoDisabled,
        }
      } catch (err) {
        lastErr = err
        if (
          err instanceof ProtocolError
          && (err.code === 'E_REGISTRY_SIGNATURE' || err.code === 'E_REGISTRY_ROLLBACK' || err.code === 'E_FORBIDDEN' || err.code === 'E_VALIDATION')
        ) {
          throw err
        }
      }
    }

    if (lastErr instanceof ProtocolError) throw lastErr
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `failed to check revocations for "${sourceId}": ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`)
  }

  private async applyRevocationRulesForSource(
    source: RegistrySourceRecord,
    validEntries: readonly RevocationEntry[],
    revokedSerial: number,
  ): Promise<{ matched: PluginRevocationAlert[]; autoDisabled: string[] }> {
    const now = this.now()
    const isOfficialSource = source.isDefault || source.sourceId === DEFAULT_REGISTRY_SOURCE_ID
    const installed = this.plugins.listPlugins({ includeUninstalled: false })
    const matched: PluginRevocationAlert[] = []
    const autoDisabled: string[] = []
    const matchedPluginIds = new Set<string>()

    for (const rec of installed) {
      const prov = await this.getProvenance(rec.pluginId)
      // Custom registry sources may ONLY revoke plugins installed from that same custom source
      if (!isOfficialSource && prov?.sourceId !== source.sourceId) continue

      // Evaluate ALL matching entries and select highest severity (`critical_malware > disable > advisory`)
      const hits = validEntries.filter((entry) =>
        revocationEntryMatches(entry, rec.pluginId, rec.version, prov?.assetSha256),
      )
      const hit = pickHighestSeverityRevocation(hits)
      if (!hit) continue
      matchedPluginIds.add(rec.pluginId)

      let autoDisabledAt: number | null = null
      if ((hit.severity === 'disable' || hit.severity === 'critical_malware') && !rec.pluginId.startsWith('anywhere.')) {
        if (rec.enabled) {
          await this.plugins.disable(rec.pluginId)
          autoDisabledAt = now
          autoDisabled.push(rec.pluginId)
        } else {
          autoDisabledAt = now
        }
        await this.sidecars?.stop(rec.pluginId).catch(() => undefined)
        const revokedTokens = await Promise.resolve(
          this.onRevokePluginTokens?.(rec.pluginId, `revoked:${hit.severity}`),
        ).catch(() => 0)
        await Promise.resolve(
          this.onSecurityAudit?.('plugin.revoked.auto_disabled', rec.pluginId, {
            sourceId: source.sourceId,
            severity: hit.severity,
            version: rec.version,
            affectedVersions: hit.affectedVersions,
            revokedSerial,
            revokedTokens,
          }),
        ).catch(() => undefined)
      } else {
        await Promise.resolve(
          this.onSecurityAudit?.('plugin.revoked.advisory', rec.pluginId, {
            sourceId: source.sourceId,
            severity: hit.severity,
            version: rec.version,
            affectedVersions: hit.affectedVersions,
            revokedSerial,
          }),
        ).catch(() => undefined)
      }

      const row = (await this.db.query<RevocationRow>(
        `INSERT INTO plugin_revocation_state (
           plugin_id, source_id, severity, affected_versions, asset_sha256, reason_json,
           fixed_in, issued_at, revoked_serial, detected_at, auto_disabled_at
         ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)
         ON CONFLICT (plugin_id, source_id) DO UPDATE SET
           severity = EXCLUDED.severity,
           affected_versions = EXCLUDED.affected_versions,
           asset_sha256 = EXCLUDED.asset_sha256,
           reason_json = EXCLUDED.reason_json,
           fixed_in = EXCLUDED.fixed_in,
           issued_at = EXCLUDED.issued_at,
           revoked_serial = EXCLUDED.revoked_serial,
           detected_at = EXCLUDED.detected_at,
           auto_disabled_at = COALESCE(EXCLUDED.auto_disabled_at, plugin_revocation_state.auto_disabled_at)
         RETURNING *`,
        [
          rec.pluginId,
          source.sourceId,
          hit.severity,
          hit.affectedVersions,
          hit.assetSha256 ?? null,
          JSON.stringify(hit.reason ?? { zh: '安全下架通知', en: 'Security revocation' }),
          hit.fixedIn ?? null,
          hit.issuedAt || new Date(now).toISOString(),
          revokedSerial,
          now,
          autoDisabledAt,
        ],
      )).rows[0]!
      matched.push(rowToRevocation(row))
    }

    // Clear stale alerts from THIS source for plugins no longer matching (persisted rules in last_revoked_json remain intact!)
    const prevAlerts = (await this.db.query<RevocationRow>(
      `SELECT * FROM plugin_revocation_state WHERE source_id = $1`,
      [source.sourceId],
    )).rows
    for (const prev of prevAlerts) {
      if (!matchedPluginIds.has(prev.plugin_id)) {
        await this.db.query(
          `DELETE FROM plugin_revocation_state WHERE plugin_id = $1 AND source_id = $2`,
          [prev.plugin_id, source.sourceId],
        )
      }
    }

    return { matched, autoDisabled }
  }

  // ── 4. Provenance Storage ──────────────────────────────────────────────────────────────────────
  async getProvenance(pluginId: string): Promise<PluginProvenanceRecord | null> {
    const row = (await this.db.query<ProvenanceRow>(
      `SELECT * FROM plugin_provenance WHERE plugin_id = $1 LIMIT 1`,
      [pluginId],
    )).rows[0]
    return row ? rowToProvenance(row) : null
  }

  async listProvenance(): Promise<Map<string, PluginProvenanceRecord>> {
    const rows = (await this.db.query<ProvenanceRow>(`SELECT * FROM plugin_provenance`)).rows
    return new Map(rows.map((r) => [r.plugin_id, rowToProvenance(r)]))
  }

  private async saveProvenance(input: {
    pluginId: string
    sourceType: PluginSourceType
    sourceId?: string | null
    repo?: string | null
    githubRepoId?: number | null
    githubOwnerId?: number | null
    maintainerUserIds?: number[]
    installedVersion: string
    assetSha256?: string | null
    detailSha256?: string | null
    manifestSha256?: string | null
    capabilityTier: PluginCapabilityTier
    reviewedVersion?: string | null
    sideloaded: boolean
    installedDir?: string | null
  }): Promise<PluginProvenanceRecord> {
    const now = this.now()
    const row = (await this.db.query<ProvenanceRow>(
      `INSERT INTO plugin_provenance (
         plugin_id, source_type, source_id, repo, github_repo_id, github_owner_id,
         maintainer_user_ids_json, installed_version, asset_sha256, detail_sha256,
         manifest_sha256, capability_tier, reviewed_version, sideloaded, installed_dir,
         installed_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16)
       ON CONFLICT (plugin_id) DO UPDATE SET
         source_type = EXCLUDED.source_type,
         source_id = EXCLUDED.source_id,
         repo = COALESCE(EXCLUDED.repo, plugin_provenance.repo),
         github_repo_id = COALESCE(EXCLUDED.github_repo_id, plugin_provenance.github_repo_id),
         github_owner_id = COALESCE(EXCLUDED.github_owner_id, plugin_provenance.github_owner_id),
         maintainer_user_ids_json = CASE
           WHEN jsonb_array_length(EXCLUDED.maintainer_user_ids_json) > 0 THEN EXCLUDED.maintainer_user_ids_json
           ELSE plugin_provenance.maintainer_user_ids_json
         END,
         installed_version = EXCLUDED.installed_version,
         asset_sha256 = EXCLUDED.asset_sha256,
         detail_sha256 = EXCLUDED.detail_sha256,
         manifest_sha256 = EXCLUDED.manifest_sha256,
         capability_tier = EXCLUDED.capability_tier,
         reviewed_version = EXCLUDED.reviewed_version,
         sideloaded = EXCLUDED.sideloaded,
         installed_dir = EXCLUDED.installed_dir,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        input.pluginId,
        input.sourceType,
        input.sourceId ?? null,
        input.repo ?? null,
        input.githubRepoId ?? null,
        input.githubOwnerId ?? null,
        JSON.stringify(input.maintainerUserIds ?? []),
        input.installedVersion,
        input.assetSha256 ?? null,
        input.detailSha256 ?? null,
        input.manifestSha256 ?? null,
        input.capabilityTier,
        input.reviewedVersion ?? null,
        input.sideloaded,
        input.installedDir ?? null,
        now,
      ],
    )).rows[0]!
    return rowToProvenance(row)
  }

  private resolveKnownManifestForDependency(
    pluginId: string,
    extraCatalog?: ReadonlyMap<string, {
      manifest?: PluginManifest | undefined
      trustTier: PluginTrustTier
      origin: InstallImpactPreview['origin']
      reviewed?: boolean | undefined
      version: string
      displayName: LocalizedText
      capabilityTier?: PluginCapabilityTier | undefined
    }>,
  ): {
    manifest?: PluginManifest | undefined
    trustTier: PluginTrustTier
    origin: InstallImpactPreview['origin']
    reviewed: boolean
    version: string
    displayName: LocalizedText
    capabilityTier: PluginCapabilityTier
  } | null {
    const builtin = this.plugins.getBuiltinRegistration(pluginId)
    if (builtin) {
      return {
        manifest: builtin.manifest,
        trustTier: 'official',
        origin: 'builtin',
        reviewed: true,
        version: builtin.manifest.version,
        displayName: builtin.manifest.displayName,
        capabilityTier: deriveCapabilityTier(builtin.manifest),
      }
    }
    const feat = this.featuredCatalog.get(pluginId)
    if (feat) {
      return {
        manifest: feat.manifest,
        trustTier: feat.trustTier,
        origin: 'featured',
        reviewed: true,
        version: feat.version,
        displayName: feat.manifest.displayName,
        capabilityTier: deriveCapabilityTier(feat.manifest),
      }
    }
    const installed = this.plugins.getPlugin(pluginId)
    if (installed && installed.dataState !== 'purged') {
      return {
        manifest: installed.manifest,
        trustTier: installed.trustTier,
        origin: installed.builtin ? 'builtin' : 'registry',
        reviewed: installed.trustTier !== 'community_local',
        version: installed.version,
        displayName: installed.manifest.displayName,
        capabilityTier: deriveCapabilityTier(installed.manifest),
      }
    }
    const extra = extraCatalog?.get(pluginId)
    if (extra) {
      return {
        manifest: extra.manifest,
        trustTier: extra.trustTier,
        origin: extra.origin,
        reviewed: extra.reviewed === true,
        version: extra.version,
        displayName: extra.displayName,
        capabilityTier: extra.manifest ? deriveCapabilityTier(extra.manifest) : (extra.capabilityTier ?? 'high_risk_human_gate'),
      }
    }
    return null
  }

  // ── 5. AI-Native Pre-Install Impact Preview ────────────────────────────────────────────────────
  computeInstallImpactPreview(
    manifest: PluginManifest,
    opts: {
      trustTier: PluginTrustTier
      origin: InstallImpactPreview['origin']
      reviewed?: boolean | undefined
      depCatalog?: ReadonlyMap<string, {
        manifest?: PluginManifest | undefined
        trustTier: PluginTrustTier
        origin: InstallImpactPreview['origin']
        reviewed?: boolean | undefined
        version: string
        displayName: LocalizedText
        capabilityTier?: PluginCapabilityTier | undefined
      }> | undefined
    },
  ): InstallImpactPreview {
    validatePluginManifest(manifest, opts.trustTier)
    const capabilityTier = deriveCapabilityTier(manifest)
    const permsSummary = extractPermissionsSummary(manifest.permissions ?? [])
    const rawTools = manifest.contributes?.tools ?? []

    const tools = rawTools.map((tool) => {
      const isOfficial = opts.trustTier === 'official' && Boolean(tool.officialAlias)
      const wireName = isOfficial
        ? `mcp__anywhere__${tool.officialAlias}`
        : `${AA_GATEWAY_WIRE_PREFIX}${manifest.slug}_${tool.name}`
      const schemaTokens = estimateTokens(
        JSON.stringify({
          name: isOfficial ? tool.officialAlias : `${manifest.slug}_${tool.name}`,
          description: tool.description,
          inputSchema: tool.inputSchema ?? {},
        }),
      )
      return {
        name: tool.name,
        wireName,
        ...(tool.description ? { description: tool.description } : {}),
        tier: tool.tier,
        taintPolicy: tool.taintPolicy ?? 'strict_confirm',
        schemaTokens,
        scopes: tool.recommendedTargets?.scopes ?? [],
        ...(tool.officialAlias ? { officialAlias: tool.officialAlias } : {}),
      }
    })

    const actToolCount = tools.filter((t) => t.tier === 'act').length
    const readToolCount = tools.length - actToolCount
    const thirdPartyTools = opts.trustTier === 'official' ? [] : tools
    // Estimate direct vs folded against session budget (act tools NEVER fold)
    const directActCount = thirdPartyTools.filter((t) => t.tier === 'act').length
    const remainingSlots = Math.max(0, MAX_PLUGIN_TOOLS - directActCount)
    const thirdPartyRead = thirdPartyTools.filter((t) => t.tier !== 'act')
    const directReadCount = Math.min(remainingSlots, thirdPartyRead.length)
    const directToolCount = opts.trustTier === 'official' ? tools.length : directActCount + directReadCount
    const foldedToolCount = Math.max(0, thirdPartyRead.length - directReadCount)
    const estimatedSchemaTokens = tools.reduce((acc, t) => acc + t.schemaTokens, 0)
    const tokenBudgetPercent = Math.min(100, Math.round((estimatedSchemaTokens / MAX_PLUGIN_SCHEMA_TOKENS) * 100))

    const isUserSessionTool = (scopes: readonly string[]): boolean =>
      scopes.includes('workspace_sessions') || scopes.includes('all_user_sessions')
    const userSessionTools = tools.filter((t) => isUserSessionTool(t.scopes))
    const botOnlyToolCount = tools.filter(
      (t) => !isUserSessionTool(t.scopes) && (t.scopes.includes('plugin_bots') || t.scopes.includes('steward_bots')),
    ).length
    const userSessionToolCount = userSessionTools.length
    const userSessionSchemaTokens = userSessionTools.reduce((acc, t) => acc + t.schemaTokens, 0)
    const userSessionTokenBudgetPercent = Math.min(
      100,
      Math.round((userSessionSchemaTokens / MAX_PLUGIN_SCHEMA_TOKENS) * 100),
    )

    const truncateLocalized = (val: LocalizedText | undefined, maxLen = 280): LocalizedText | undefined => {
      if (!val) return undefined
      if (typeof val === 'string') return val.length > maxLen ? `${val.slice(0, maxLen - 1)}…` : val
      return {
        zh: val.zh.length > maxLen ? `${val.zh.slice(0, maxLen - 1)}…` : val.zh,
        en: val.en.length > maxLen ? `${val.en.slice(0, maxLen - 1)}…` : val.en,
      }
    }

    const prompts = (manifest.contributes?.prompts ?? []).map((p) => {
      const tpl = truncateLocalized(p.template, 280)
      return {
        id: p.id,
        slot: p.slot ?? null,
        priority: p.priority,
        maxTokens: p.tokenBudget?.maxTokens ?? 0,
        scopes: p.recommendedTargets?.scopes ?? [],
        ...(tpl ? { template: tpl } : {}),
        ...(Array.isArray(p.semanticTags) && p.semanticTags.length > 0 ? { semanticTags: [...p.semanticTags] } : {}),
      }
    })
    const estimatedPromptTokens = prompts.reduce((acc, p) => acc + p.maxTokens, 0)

    const contextProviders = (manifest.contributes?.contextProviders ?? []).map((cp) => ({
      id: cp.id,
      mode: cp.mode,
      minTaint: cp.minTaint ?? (hasExternalNetworkPermission(manifest.permissions ?? []) ? 'external_untrusted' : 'user_local'),
      maxTokens: cp.tokenBudget?.maxTokens ?? 0,
    }))
    const estimatedContextTokens = contextProviders.reduce((acc, cp) => acc + cp.maxTokens, 0)

    const hasUntrusted = hasUntrustedContextProvider(manifest)
    const botTemplates = (manifest.contributes?.botTemplates ?? []).map((tpl) => {
      const floor = deriveBotTemplateSecurityFloor(tpl, manifest.permissions ?? [], {
        hasUntrustedInput: hasUntrusted,
      })
      const promptPreview = truncateLocalized(tpl.baseSystemPrompt, 280)
      const triggers = Array.isArray(tpl.triggers)
        ? tpl.triggers.map((tr) => ({
            kind: tr.kind,
            ...(tr.kind === 'event' && tr.eventName ? { eventName: tr.eventName } : {}),
            ...(tr.kind === 'schedule' && tr.defaultCron ? { defaultCron: tr.defaultCron } : {}),
          }))
        : []
      const grantedPluginTools = Array.isArray(tpl.defaultToolGrants?.pluginTools)
        ? [...tpl.defaultToolGrants.pluginTools]
        : []
      const grantedCoreTools = Array.isArray(tpl.defaultToolGrants?.coreTools)
        ? [...tpl.defaultToolGrants.coreTools]
        : []
      return {
        templateId: `${manifest.id}:${tpl.key}`,
        name: tpl.defaultName,
        ...(tpl.defaultRole ? { role: tpl.defaultRole } : {}),
        cardinality: tpl.cardinality,
        autoProvision: Boolean(tpl.autoProvision),
        headless: tpl.headless,
        ...(tpl.executionStance ? { executionStance: tpl.executionStance } : {}),
        declaredNativeToolPolicy: tpl.nativeToolPolicy,
        enforcedNativeToolPolicy: floor.nativeToolPolicy,
        enforcedAllowExternalMcpRelay: floor.allowExternalMcpRelay,
        ...(triggers.length > 0 ? { triggers } : {}),
        ...(grantedPluginTools.length > 0 ? { grantedPluginTools } : {}),
        ...(grantedCoreTools.length > 0 ? { grantedCoreTools } : {}),
        ...(promptPreview ? { promptPreview } : {}),
      }
    })

    const coreRt = manifest.runtime?.core
    const defaultPlacement = coreRt?.defaultPlacement ?? null
    const requiresLocalExecConfirmation =
      opts.trustTier === 'community_local'
      && coreRt?.kind === 'out-of-proc-sidecar'
      && (defaultPlacement === 'device-pinned' || defaultPlacement === 'device-workspace')

    const riskWarnings: string[] = []
    const riskWarningItems: InstallImpactRiskWarningItem[] = []
    if (opts.origin === 'sideload_repo' || opts.origin === 'sideload_archive') {
      riskWarnings.push('Sideloaded / unverified package: not signed by the official AnywhereAI registry.')
      riskWarningItems.push({
        code: 'sideload_unverified',
        severity: 'warn',
        title: {
          zh: '未经官方注册表签名（侧载安装包）',
          en: 'Unverified sideloaded package',
        },
        detail: {
          zh: '该插件并非来自官方 Ed25519 签名注册表，请在确认来源可信后再安装。',
          en: 'This package is not signed by the official AnywhereAI registry. Install only if you trust its source.',
        },
      })
    }
    if (capabilityTier === 'high_risk_human_gate' && opts.trustTier !== 'official') {
      const hasHumanGateAct = tools.some((t) => t.tier === 'act' && t.taintPolicy === 'strict_confirm')
      riskWarnings.push('High-capability plugin: declares write/act tools, external network/OAuth, device verbs, or Webview/workspace access.')
      riskWarningItems.push({
        code: 'high_capability',
        severity: 'warn',
        title: {
          zh: hasHumanGateAct
            ? '具备写入或执行能力（高风险操作受人工确认护栏保护）'
            : '声明扩展权限与高能力接口',
          en: hasHumanGateAct
            ? 'Declares write/action tools (human confirmation enforced for high-impact actions)'
            : 'High-capability plugin permissions',
        },
        detail: {
          zh: hasHumanGateAct
            ? '插件包含写入、外网或工作区访问能力；其中高影响动作由内核强制要求你二次确认后才会执行。'
            : '插件声明了写入工具、外网/OAuth、设备动词或沙箱视图等高级能力，安装前请确认符合预期。',
          en: hasHumanGateAct
            ? 'Declares write, network, or workspace capabilities; high-impact actions require explicit human confirmation.'
            : 'Declares write tools, external network/OAuth, device verbs, or sandboxed workspace views.',
        },
      })
    }
    if (permsSummary.outboundDomains.length > 0) {
      const domainList = permsSummary.outboundDomains.join(', ')
      riskWarnings.push(`Outbound network domains requested: ${domainList}`)
      riskWarningItems.push({
        code: 'outbound_domains',
        severity: 'info',
        title: {
          zh: `仅限连接白名单外网服务（${permsSummary.outboundDomains.length} 个域名）`,
          en: `Outbound network limited to ${permsSummary.outboundDomains.length} domain(s)`,
        },
        detail: {
          zh: `外网出站白名单锁定为 ${domainList}，内核会阻断向其他域名的访问。`,
          en: `Outbound requests are restricted to ${domainList}; other external hosts remain blocked.`,
        },
        meta: { domains: [...permsSummary.outboundDomains] },
      })
    }
    if (permsSummary.aiInjectionScopes.includes('ai:inject:user-sessions')) {
      riskWarnings.push('Can inject tools and prompts into regular user CLI/DSH sessions.')
      riskWarningItems.push({
        code: 'user_session_injection',
        severity: 'info',
        title: {
          zh: '会在符合条件的常规会话中提供 AI 辅助能力',
          en: 'Injects AI tools and prompts into matching regular sessions',
        },
        detail: {
          zh: userSessionToolCount > 0
            ? `向常规会话注入 ${userSessionToolCount} 项工具（约占 ${userSessionTokenBudgetPercent}% 上下文预算）与精简规则提示；隐私会话自动屏蔽。`
            : '向符合条件的常规会话注入精简规则提示（不额外占用直出工具槽位）；隐私会话自动屏蔽。',
          en: userSessionToolCount > 0
            ? `Adds ${userSessionToolCount} tool(s) (~${userSessionTokenBudgetPercent}% context budget) and prompt guidance to regular sessions; blocked in sensitive sessions.`
            : 'Adds concise prompt guidance to matching regular sessions without extra direct tool slots; blocked in sensitive sessions.',
        },
      })
    }
    if (requiresLocalExecConfirmation) {
      const memTextZh = coreRt?.memoryLimitMb ? `（内存上限 ${coreRt.memoryLimitMb} MB）` : ''
      const memTextEn = coreRt?.memoryLimitMb ? ` (memory cap ${coreRt.memoryLimitMb} MB)` : ''
      riskWarnings.push('Requests local device sidecar execution; explicit local-execution confirmation will be required before running locally.')
      riskWarningItems.push({
        code: 'local_sidecar_exec',
        severity: 'warn',
        title: {
          zh: '需要在本机运行独立隔离进程（Sidecar）',
          en: 'Runs an isolated local device sidecar process',
        },
        detail: {
          zh: `该插件将在设备工作区以独立子进程运行${memTextZh}，激活前需你明确授权本机执行。`,
          en: `Executes in an isolated child process on your device${memTextEn}; explicit local-execution confirmation is required before running.`,
        },
      })
    }

    // Aggregate transitive required dependencies & disclose their permissions/risks before install!
    const requiredDependencies: InstallImpactDependencyItem[] = []
    const depOrderedIds: string[] = []
    const depVisited = new Set<string>([manifest.id])
    const collectDepClosure = (reqIds: readonly string[]): void => {
      for (const depId of reqIds) {
        if (depVisited.has(depId)) continue
        depVisited.add(depId)
        const desc = this.resolveKnownManifestForDependency(depId, opts.depCatalog)
        if (desc?.manifest?.dependencies?.required?.length) {
          collectDepClosure(desc.manifest.dependencies.required)
        }
        depOrderedIds.push(depId)
      }
    }
    collectDepClosure(manifest.dependencies?.required ?? [])

    let anyDepRequiresRiskConfirmation = false
    for (const depId of depOrderedIds) {
      const existingDep = this.plugins.getPlugin(depId)
      const desc = this.resolveKnownManifestForDependency(depId, opts.depCatalog)
      if (!desc) {
        requiredDependencies.push({
          pluginId: depId,
          version: 'unknown',
          displayName: depId,
          trustTier: 'community_local',
          capabilityTier: 'high_risk_human_gate',
          status: 'unavailable',
          requiresRiskConfirmation: false,
          riskWarnings: [`Required dependency "${depId}" is not available in configured sources.`],
          permissions: { outboundDomains: [], oauthProviders: [], deviceVerbs: [], storage: [], aiInjectionScopes: [] },
        })
        riskWarnings.push(`Required dependency "${depId}" could not be found in built-in, featured, or synced registry sources.`)
        riskWarningItems.push({
          code: 'dependency_missing',
          severity: 'warn',
          title: {
            zh: `缺少必需前置依赖：${depId}`,
            en: `Missing required dependency: ${depId}`,
          },
          detail: {
            zh: `当前已配置的内置插件与注册表源中未找到 "${depId}"，请先添加对应源或安装该依赖。`,
            en: `"${depId}" could not be found in built-in, featured, or synced registry sources.`,
          },
          meta: { pluginId: depId },
        })
        continue
      }
      const depPerms = extractPermissionsSummary(desc.manifest?.permissions ?? [])
      const status: InstallImpactDependencyItem['status'] = this.plugins.isEnabled(depId)
        ? 'active'
        : existingDep && existingDep.dataState !== 'purged'
          ? 'will_enable'
          : 'will_install'
      const depRiskWarnings: string[] = []
      const depNeedsRisk =
        status === 'will_install'
        && desc.trustTier !== 'official'
        && (
          desc.trustTier === 'community_local'
          || desc.capabilityTier === 'high_risk_human_gate'
          || !desc.reviewed
        )
      if (status === 'will_install') {
        if (desc.capabilityTier === 'high_risk_human_gate' && desc.trustTier !== 'official') {
          depRiskWarnings.push(`Auto-installed dependency "${depId}" (${desc.trustTier}) declares high-capability permissions.`)
        }
        if (depPerms.outboundDomains.length > 0) {
          depRiskWarnings.push(`Dependency "${depId}" requests outbound domains: ${depPerms.outboundDomains.join(', ')}`)
        }
        if (depPerms.deviceVerbs.length > 0) {
          depRiskWarnings.push(`Dependency "${depId}" requests device verbs: ${depPerms.deviceVerbs.join(', ')}`)
        }
        if (depPerms.aiInjectionScopes.includes('ai:inject:user-sessions')) {
          depRiskWarnings.push(`Dependency "${depId}" can inject tools/prompts into regular user sessions.`)
        }
      }
      if (depNeedsRisk) {
        anyDepRequiresRiskConfirmation = true
        if (depRiskWarnings.length > 0) {
          riskWarnings.push(...depRiskWarnings)
        } else {
          riskWarnings.push(`Auto-installed required dependency "${depId}" (${desc.trustTier}) requires risk confirmation.`)
        }
        riskWarningItems.push({
          code: 'dependency_risk',
          severity: 'warn',
          title: {
            zh: `将自动安装社区依赖插件：${depId}`,
            en: `Auto-installs required dependency: ${depId}`,
          },
          detail: {
            zh: `安装前请同步知晓依赖插件 "${depId}" 声明的权限与信任等级（${desc.trustTier}）。`,
            en: `Required dependency "${depId}" (${desc.trustTier}) will be installed automatically and requires risk confirmation.`,
          },
          meta: { pluginId: depId },
        })
      }
      requiredDependencies.push({
        pluginId: depId,
        version: desc.version,
        displayName: desc.displayName,
        trustTier: desc.trustTier,
        capabilityTier: desc.capabilityTier,
        status,
        requiresRiskConfirmation: depNeedsRisk,
        riskWarnings: depRiskWarnings,
        permissions: {
          outboundDomains: depPerms.outboundDomains,
          oauthProviders: depPerms.oauthProviders,
          deviceVerbs: depPerms.deviceVerbs,
          storage: depPerms.storage,
          aiInjectionScopes: depPerms.aiInjectionScopes,
        },
      })
    }

    const requiresRiskConfirmation =
      anyDepRequiresRiskConfirmation
      || (
        opts.trustTier !== 'official'
        && (
          opts.origin === 'sideload_repo'
          || opts.origin === 'sideload_archive'
          || opts.trustTier === 'community_local'
          || capabilityTier === 'high_risk_human_gate'
          || !opts.reviewed
        )
      )

    const existing = this.plugins.getPlugin(manifest.id)
    let upgradeDiff: InstallImpactPreview['upgradeDiff'] = null
    if (existing && existing.installed) {
      const prevTools = new Set((existing.manifest.contributes?.tools ?? []).map((t) => t.name))
      const nextTools = new Set(rawTools.map((t) => t.name))
      const prevPerms = new Set((existing.manifest.permissions ?? []).map(permissionFingerprint))
      const nextPerms = new Set((manifest.permissions ?? []).map(permissionFingerprint))
      const prevDomains = new Set(extractPermissionsSummary(existing.manifest.permissions ?? []).outboundDomains)
      upgradeDiff = {
        fromVersion: existing.version,
        toVersion: manifest.version,
        addedTools: [...nextTools].filter((t) => !prevTools.has(t)),
        removedTools: [...prevTools].filter((t) => !nextTools.has(t)),
        addedPermissions: [...nextPerms].filter((p) => !prevPerms.has(p)),
        addedOutboundDomains: permsSummary.outboundDomains.filter((d) => !prevDomains.has(d)),
      }
    }

    const uiContrib = manifest.contributes?.ui
    const replacesCoreTabs: string[] = (uiContrib?.inspectorTabs ?? [])
      .map((tab): string | undefined => tab.replacesCoreTab)
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
    const uiSummary = {
      navItems: uiContrib?.navItems?.length ?? 0,
      inspectorTabs: uiContrib?.inspectorTabs?.length ?? 0,
      replacesCoreTabs,
      draftOptions: uiContrib?.draftSessionOptions?.length ?? 0,
      quickSettings: uiContrib?.quickSettings?.length ?? 0,
      widgets: (uiContrib?.homeWidgets?.length ?? 0) + (uiContrib?.mobileWidgets?.length ?? 0),
    }
    const presentation = manifest.presentation
      ? {
          ...(manifest.presentation.tagline ? { tagline: manifest.presentation.tagline } : {}),
          ...(Array.isArray(manifest.presentation.highlights) && manifest.presentation.highlights.length > 0
            ? {
                highlights: manifest.presentation.highlights.slice(0, 4).map((h) => ({
                  title: h.title,
                  description: h.description,
                })),
              }
            : {}),
        }
      : undefined

    const sensitiveBlocked = opts.trustTier !== 'official'
    return {
      pluginId: manifest.id,
      slug: manifest.slug,
      version: manifest.version,
      displayName: manifest.displayName,
      description: manifest.description,
      ...(manifest.icon ? { icon: manifest.icon } : {}),
      ...(presentation ? { presentation } : {}),
      uiSummary,
      trustTier: opts.trustTier,
      capabilityTier,
      origin: opts.origin,
      requiresRiskConfirmation,
      riskWarnings,
      riskWarningItems,
      requiredDependencies,
      tools,
      toolBudget: {
        directToolCount,
        foldedToolCount,
        actToolCount,
        readToolCount,
        estimatedSchemaTokens,
        budgetLimitTools: MAX_PLUGIN_TOOLS,
        budgetLimitSchemaTokens: MAX_PLUGIN_SCHEMA_TOKENS,
        tokenBudgetPercent,
        userSessionToolCount,
        userSessionSchemaTokens,
        userSessionTokenBudgetPercent,
        botOnlyToolCount,
      },
      prompts,
      estimatedPromptTokens,
      contextProviders,
      estimatedContextTokens,
      botTemplates,
      permissions: permsSummary,
      sidecar: {
        runtimeKind: coreRt?.kind ?? 'none',
        stateScope: coreRt?.stateScope ?? null,
        defaultPlacement,
        memoryLimitMb: coreRt?.memoryLimitMb ?? null,
        requiresLocalExecConfirmation,
      },
      privacyStatement: {
        sensitiveSessionBlocked: sensitiveBlocked,
        summary: sensitiveBlocked
          ? {
              zh: '隐私会话（sensitive）保护：非官方插件在敏感会话中将被内核硬屏蔽（零工具注入、零上下文快照、零 API/Blob 访问、零明文审计）。',
              en: 'Sensitive-session protection: non-official plugins are hard-blocked by the microkernel in sensitive sessions (zero tools, zero context, zero API/Blob access, zero plaintext audits).',
            }
          : {
              zh: '官方内置插件：遵循内核隐私分区与最小权限边界。',
              en: 'Official built-in plugin: adheres to microkernel privacy zones and least-privilege boundaries.',
            },
      },
      upgradeDiff,
    }
  }

  /**
   * Compute an authentic AI-Native Impact Preview for a Registry plugin.
   * When `ver.manifest` is omitted from `plugins/<id>.json`, downloads and inspects the Merkle-verified
   * `.aaplug` archive (`assetSha256` + `manifestSha256`) instead of fabricating a zero-permission manifest.
   */
  async previewRegistryPlugin(input: {
    pluginId: string
    sourceId?: string | undefined
    version?: string | undefined
  }): Promise<{ preview: InstallImpactPreview; archiveSha256?: string; manifestSha256?: string; manifest?: PluginManifest }> {
    const sourceId = input.sourceId ?? DEFAULT_REGISTRY_SOURCE_ID
    const { source, activeBaseUrl, detail } = await this.fetchVerifiedPluginDetail(sourceId, input.pluginId)
    const targetVer = input.version?.trim() || detail.latestVersion
    const ver = detail.versions.find((v) => v.version === targetVer)
    if (!ver) {
      throw new ProtocolError('E_NOT_FOUND', `version "${targetVer}" not found for "${input.pluginId}"`)
    }
    const isOfficialSource = source.isDefault && source.sourceId === DEFAULT_REGISTRY_SOURCE_ID
    const trustTier: PluginTrustTier = isOfficialSource && detail.trustTier === 'verified' && ver.reviewed === true ? 'verified' : 'community_local'
    const depCatalog = await this.buildDepCatalogMap()
    if (ver.manifest) {
      return {
        manifest: ver.manifest,
        preview: this.computeInstallImpactPreview(ver.manifest, {
          trustTier,
          origin: 'registry',
          reviewed: isOfficialSource && ver.reviewed === true,
          depCatalog,
        }),
      }
    }
    // Merkle-verified archive inspection when detail JSON omitted inline manifest
    const assetUrl = new URL(ver.assetUrl, activeBaseUrl).toString()
    const assetRes = await this.fetchBytes(assetUrl, {
      maxBytes: MAX_AAPLUG_ARCHIVE_BYTES,
      accept: 'application/octet-stream, application/gzip',
    })
    if (assetRes.status !== 200) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `failed to fetch archive for preview: HTTP ${assetRes.status}`)
    }
    const actualSha = sha256Hex(assetRes.bytes)
    if (!timingSafeHexEqual(actualSha, ver.assetSha256)) {
      throw new ProtocolError('E_REGISTRY_SIGNATURE', `Merkle assetSha256 mismatch during preview of "${input.pluginId}@${targetVer}"`)
    }
    const inspected = await inspectAaplugArchive(assetRes.bytes)
    if (ver.manifestSha256 && !timingSafeHexEqual(inspected.manifestSha256, ver.manifestSha256)) {
      throw new ProtocolError('E_REGISTRY_SIGNATURE', `manifestSha256 mismatch during preview of "${input.pluginId}@${targetVer}"`)
    }
    return {
      archiveSha256: inspected.archiveSha256,
      manifestSha256: inspected.manifestSha256,
      manifest: inspected.manifest,
      preview: this.computeInstallImpactPreview(inspected.manifest, {
        trustTier,
        origin: 'registry',
        reviewed: isOfficialSource && ver.reviewed === true,
        depCatalog,
      }),
    }
  }

  /** Fetch & inspect a GitHub `owner/repo[@tag]` release for pre-install Impact Preview (never mutates disk/DB). */
  async previewGitHubRepoSideload(input: {
    repoSpec: string
    githubApiBaseUrl?: string | undefined
  }): Promise<{
    repo: string
    archiveSha256: string
    manifestSha256: string
    fileCount: number
    totalExtractedBytes: number
    preview: InstallImpactPreview
  }> {
    const { parsed, inspected } = await this.fetchAndInspectGitHubRelease(input)
    const depCatalog = await this.buildDepCatalogMap()
    return {
      repo: parsed.fullRepo,
      archiveSha256: inspected.archiveSha256,
      manifestSha256: inspected.manifestSha256,
      fileCount: inspected.fileCount,
      totalExtractedBytes: inspected.totalExtractedBytes,
      preview: this.computeInstallImpactPreview(inspected.manifest, {
        trustTier: 'community_local',
        origin: 'sideload_repo',
        reviewed: false,
        depCatalog,
      }),
    }
  }

  /** Build a dependency lookup catalog from built-in, featured, and synced registry items for impact previews. */
  async buildDepCatalogMap(): Promise<
    Map<
      string,
      {
        manifest?: PluginManifest | undefined
        trustTier: PluginTrustTier
        origin: InstallImpactPreview['origin']
        reviewed?: boolean | undefined
        version: string
        displayName: LocalizedText
        capabilityTier?: PluginCapabilityTier | undefined
      }
    >
  > {
    const catalog = await this.buildDiscoverCatalog({})
    return new Map(
      catalog.items.map((it) => [
        it.id,
        {
          manifest: it.manifest,
          trustTier: it.trustTier,
          origin: it.origin === 'sideloaded' ? ('registry' as const) : it.origin,
          reviewed: it.reviewed,
          version: it.latestVersion,
          displayName: it.displayName,
          capabilityTier: it.capabilityTier,
        },
      ]),
    )
  }

  // ── 6. Registry Install / Featured Install / Sideload (`owner/repo[@tag]` & `.aaplug`) ─────────
  private getInstalledPluginVersionDir(pluginId: string, version: string): string {
    if (!PLUGIN_ID_RE.test(pluginId) || pluginId.includes('..') || pluginId.includes('/') || pluginId.includes('\\')) {
      throw new ProtocolError('E_VALIDATION', `invalid pluginId "${pluginId}"`)
    }
    if (!isStrictSemverVersion(version)) {
      throw new ProtocolError('E_VALIDATION', `invalid plugin SemVer version "${version}"`)
    }
    const safeVer = version.replace(/[^A-Za-z0-9._-]/g, '_')
    if (!safeVer || safeVer === '.' || safeVer === '..' || safeVer.startsWith('.') || safeVer.includes('..')) {
      throw new ProtocolError('E_VALIDATION', `invalid plugin version "${version}"`)
    }
    const pluginRoot = this.storage.getPluginInstalledDir(pluginId)
    const dest = resolve(pluginRoot, safeVer)
    const rel = relative(pluginRoot, dest)
    if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolute(rel)) {
      throw new ProtocolError('E_FORBIDDEN', `plugin installation path escaped root for "${pluginId}@${version}"`)
    }
    return dest
  }

  private async configureInstalledSidecar(rec: InstalledPluginRecord, extractedDir: string): Promise<void> {
    if (!this.sidecars || rec.runtimeKind !== 'out-of-proc-sidecar') return
    await this.sidecars.stop(rec.pluginId).catch(() => undefined)
    const existing = await this.sidecars.getPlacement(rec.pluginId)
    const resolved = resolveReinstallSidecarPlacement(rec, existing)
    await this.sidecars.configurePlacement(rec.pluginId, {
      stateScope: resolved.stateScope,
      placementMode: resolved.placementMode,
      meta: {
        installedDir: extractedDir,
        devDir: null,
        devMode: false,
        awaitingLocalExecConfirmation: resolved.awaitingLocalExecConfirmation,
        requestedPlacementMode: resolved.requestedPlacementMode ?? null,
      },
    })
  }

  private assertNoPluginConflictsBeforeExtract(manifest: PluginManifest): void {
    for (const existing of this.plugins.listPlugins({ includeUninstalled: true })) {
      if (existing.slug === manifest.slug && existing.pluginId !== manifest.id) {
        throw new ProtocolError('E_CONFLICT', `plugin slug "${manifest.slug}" is already used by "${existing.pluginId}"`, {
          slug: manifest.slug,
          existingPluginId: existing.pluginId,
        })
      }
      if (existing.installed && existing.pluginId !== manifest.id) {
        const existingSchemes = new Set((existing.manifest.contributes?.ui?.linkSchemes ?? []).map((s) => s.scheme.toLowerCase()))
        for (const ls of manifest.contributes?.ui?.linkSchemes ?? []) {
          const sc = ls.scheme.toLowerCase()
          if (existingSchemes.has(sc)) {
            throw new ProtocolError('E_CONFLICT', `link scheme "${sc}" is already registered by "${existing.pluginId}"`, {
              scheme: sc,
              existingPluginId: existing.pluginId,
            })
          }
        }
      }
    }
  }

  private async installInspectedArchive(opts: {
    inspected: InspectedAaplugArchive
    trustTier: 'verified' | 'community_local'
    sourceType: PluginSourceType
    sourceId?: string | null
    repo?: string | null
    githubRepoId?: number | null
    githubOwnerId?: number | null
    maintainerUserIds?: number[]
    detailSha256?: string | null
    reviewedVersion?: string | null
    sideloaded: boolean
    enabled?: boolean
  }): Promise<{ plugin: InstalledPluginRecord; provenance: PluginProvenanceRecord; extractedDir: string }> {
    const manifest = opts.inspected.manifest

    // Guard against sideloading over an existing registry-pinned plugin (would erode triple-immutable provenance)
    if (opts.sideloaded) {
      const existingProv = await this.getProvenance(manifest.id)
      if (existingProv && existingProv.sourceType === 'registry' && (existingProv.githubRepoId !== null || existingProv.githubOwnerId !== null)) {
        throw new ProtocolError(
          'E_OWNERSHIP_CHANGED',
          `refusing to overwrite registry-verified plugin "${manifest.id}" via unsigned sideload; uninstall first if you intend to replace provenance`,
          { pluginId: manifest.id, existingSourceId: existingProv.sourceId },
        )
      }
    }

    // Re-check active critical/disable revocations across persisted rules before touching disk
    await this.assertNotRevoked(manifest.id, manifest.version, {
      assetSha256: opts.inspected.archiveSha256,
      sourceId: opts.sourceId ?? null,
    })

    const sanitizedManifest: PluginManifest = {
      ...manifest,
      ...(manifest.distribution && typeof manifest.distribution === 'object'
        ? { distribution: { ...manifest.distribution, builtin: false } }
        : {}),
    }
    validatePluginManifest(sanitizedManifest, opts.trustTier, { hostVersion: this.hostVersion })
    this.assertNoPluginConflictsBeforeExtract(sanitizedManifest)

    const destDir = this.getInstalledPluginVersionDir(sanitizedManifest.id, sanitizedManifest.version)
    const extractedDir = extractInspectedAaplugToDir(opts.inspected, destDir)

    let webAssetsDir: string | undefined
    if (typeof sanitizedManifest.runtime?.web?.assetsDir === 'string' && sanitizedManifest.runtime.web.assetsDir.trim()) {
      webAssetsDir = resolveSafeSubdirInPluginRoot(extractedDir, sanitizedManifest.runtime.web.assetsDir)
    }

    const plugin = await this.plugins.installPlugin({
      manifest: sanitizedManifest,
      trustTier: opts.trustTier,
      enabled: opts.enabled !== false,
      ...(webAssetsDir ? { webAssetsDir } : {}),
    })

    // Clear any stale revocation alerts that no longer match this newly installed safe version
    const staleAlerts = (await this.db.query<RevocationRow>(
      `SELECT * FROM plugin_revocation_state WHERE plugin_id = $1`,
      [plugin.pluginId],
    )).rows
    for (const st of staleAlerts) {
      const stillMatches = revocationEntryMatches(
        {
          pluginId: st.plugin_id,
          affectedVersions: st.affected_versions,
          ...(st.asset_sha256 ? { assetSha256: st.asset_sha256 } : {}),
          severity: st.severity,
          reason: st.reason_json,
          issuedAt: st.issued_at,
        },
        plugin.pluginId,
        plugin.version,
        opts.inspected.archiveSha256,
      )
      if (!stillMatches) {
        await this.db.query(
          `DELETE FROM plugin_revocation_state WHERE plugin_id = $1 AND source_id = $2`,
          [plugin.pluginId, st.source_id],
        )
      }
    }

    await this.configureInstalledSidecar(plugin, extractedDir)
    const provenance = await this.saveProvenance({
      pluginId: plugin.pluginId,
      sourceType: opts.sourceType,
      sourceId: opts.sourceId ?? null,
      repo: opts.repo ?? null,
      githubRepoId: opts.githubRepoId ?? null,
      githubOwnerId: opts.githubOwnerId ?? null,
      maintainerUserIds: opts.maintainerUserIds ?? [],
      installedVersion: plugin.version,
      assetSha256: opts.inspected.archiveSha256,
      detailSha256: opts.detailSha256 ?? null,
      manifestSha256: opts.inspected.manifestSha256,
      capabilityTier: deriveCapabilityTier(plugin.manifest),
      reviewedVersion: opts.reviewedVersion ?? null,
      sideloaded: opts.sideloaded,
      installedDir: extractedDir,
    })

    return { plugin, provenance, extractedDir }
  }

  /** Install or upgrade a plugin from a signed GitHub-Native Registry source (full Merkle + triple-ID check). */
  async installFromRegistry(input: {
    pluginId: string
    sourceId?: string | undefined
    version?: string | undefined
    confirmRisk?: boolean | undefined
  }): Promise<{ plugin: InstalledPluginRecord; provenance: PluginProvenanceRecord; preview: InstallImpactPreview }> {
    const sourceId = input.sourceId ?? DEFAULT_REGISTRY_SOURCE_ID
    const { source, activeBaseUrl, detail, detailSha256 } = await this.fetchVerifiedPluginDetail(sourceId, input.pluginId)

    const targetVer = input.version?.trim() || detail.latestVersion
    const verEntry = detail.versions.find((v) => v.version === targetVer)
    if (!verEntry) {
      throw new ProtocolError('E_NOT_FOUND', `version "${targetVer}" of "${input.pluginId}" not found in registry "${sourceId}"`)
    }
    if (!SAFE_SHA256_RE.test(verEntry.assetSha256)) {
      throw new ProtocolError('E_REGISTRY_SIGNATURE', `missing valid assetSha256 for "${input.pluginId}@${targetVer}"`)
    }
    if (verEntry.engines?.anywhereai && !satisfiesHostEngine(this.hostVersion, verEntry.engines.anywhereai)) {
      throw new ProtocolError(
        'E_VALIDATION',
        `plugin "${input.pluginId}@${targetVer}" requires anywhereai "${verEntry.engines.anywhereai}" (host is "${this.hostVersion}")`,
      )
    }

    // Triple-immutable GitHub ownership check
    await this.assertImmutableOwnershipContinuity(input.pluginId, detail, verEntry)

    // Pre-check revocation before downloading up to 50 MiB
    await this.assertNotRevoked(input.pluginId, targetVer, { assetSha256: verEntry.assetSha256, sourceId })

    // Download .aaplug and verify Merkle link #3 (assetSha256 + optional manifestSha256)
    const assetUrl = new URL(verEntry.assetUrl, activeBaseUrl).toString()
    const assetRes = await this.fetchBytes(assetUrl, {
      maxBytes: MAX_AAPLUG_ARCHIVE_BYTES,
      accept: 'application/octet-stream, application/gzip',
    })
    if (assetRes.status !== 200) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `failed to download plugin archive: HTTP ${assetRes.status}`)
    }
    const actualAssetSha = sha256Hex(assetRes.bytes)
    if (!timingSafeHexEqual(actualAssetSha, verEntry.assetSha256)) {
      throw new ProtocolError(
        'E_REGISTRY_SIGNATURE',
        `Merkle assetSha256 mismatch for "${input.pluginId}@${targetVer}"`,
        { pluginId: input.pluginId, version: targetVer, expectedSha256: verEntry.assetSha256, actualSha256: actualAssetSha },
      )
    }

    const inspected = await inspectAaplugArchive(assetRes.bytes)
    if (verEntry.manifestSha256 && !timingSafeHexEqual(inspected.manifestSha256, verEntry.manifestSha256)) {
      throw new ProtocolError('E_REGISTRY_SIGNATURE', `manifestSha256 mismatch for "${input.pluginId}@${targetVer}"`)
    }
    if (inspected.manifest.id !== detail.id || inspected.manifest.slug !== detail.slug || inspected.manifest.version !== verEntry.version) {
      throw new ProtocolError(
        'E_REGISTRY_SIGNATURE',
        `archive manifest identity (${inspected.manifest.id}@${inspected.manifest.version}) does not match signed registry metadata (${detail.id}@${verEntry.version})`,
      )
    }

    // Custom registry sources may NEVER mint `trustTier: 'verified'` — only the pinned official source can!
    const isOfficialSource = source.isDefault && source.sourceId === DEFAULT_REGISTRY_SOURCE_ID
    const trustTier: 'verified' | 'community_local' =
      isOfficialSource && detail.trustTier === 'verified' && verEntry.reviewed === true ? 'verified' : 'community_local'
    const preview = this.computeInstallImpactPreview(inspected.manifest, {
      trustTier,
      origin: 'registry',
      reviewed: isOfficialSource && verEntry.reviewed === true,
    })
    if (preview.requiresRiskConfirmation && input.confirmRisk !== true) {
      throw new ProtocolError(
        'E_APPROVAL_REQUIRED',
        `explicit risk confirmation (confirmRisk: true) is required before installing "${input.pluginId}"`,
        { pluginId: input.pluginId, capabilityTier: preview.capabilityTier },
      )
    }

    const res = await this.installInspectedArchive({
      inspected,
      trustTier,
      sourceType: 'registry',
      sourceId,
      repo: detail.repo.trim(),
      githubRepoId: detail.githubRepoId,
      githubOwnerId: detail.githubOwnerId,
      maintainerUserIds: detail.maintainers.map((m) => m.githubUserId),
      detailSha256,
      reviewedVersion: isOfficialSource && verEntry.reviewed ? verEntry.version : null,
      sideloaded: false,
    })

    return { plugin: res.plugin, provenance: res.provenance, preview }
  }

  /** Install a built-in official plugin (re-install after uninstall) or a repo-featured showcase plugin. */
  async installBuiltinOrFeatured(input: {
    pluginId: string
    confirmRisk?: boolean | undefined
  }): Promise<{ plugin: InstalledPluginRecord; preview: InstallImpactPreview }> {
    const builtin = this.plugins.getBuiltinRegistration(input.pluginId)
    if (builtin) {
      const preview = this.computeInstallImpactPreview(builtin.manifest, {
        trustTier: 'official',
        origin: 'builtin',
        reviewed: true,
      })
      const plugin = await this.plugins.installPlugin({
        manifest: builtin.manifest,
        trustTier: 'official',
        enabled: true,
      })
      return { plugin, preview }
    }
    const featured = this.featuredCatalog.get(input.pluginId)
    if (!featured) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${input.pluginId}" is not a built-in or featured plugin`)
    }
    await this.assertNotRevoked(featured.id, featured.version, { sourceId: 'featured-local' })
    const preview = this.computeInstallImpactPreview(featured.manifest, {
      trustTier: featured.trustTier,
      origin: 'featured',
      reviewed: true,
    })
    if (preview.requiresRiskConfirmation && input.confirmRisk !== true) {
      throw new ProtocolError(
        'E_APPROVAL_REQUIRED',
        `explicit risk confirmation (confirmRisk: true) is required before installing "${input.pluginId}"`,
      )
    }
    let webAssetsDir: string | undefined
    if (featured.sourceDir && featured.manifest.runtime?.web?.assetsDir) {
      webAssetsDir = resolveSafeSubdirInPluginRoot(featured.sourceDir, featured.manifest.runtime.web.assetsDir)
    }
    const plugin = await this.plugins.installPlugin({
      manifest: {
        ...featured.manifest,
        ...(featured.manifest.distribution ? { distribution: { ...featured.manifest.distribution, builtin: false } } : {}),
      },
      trustTier: featured.trustTier,
      enabled: true,
      ...(webAssetsDir ? { webAssetsDir } : {}),
    })
    if (featured.sourceDir) {
      await this.configureInstalledSidecar(plugin, featured.sourceDir)
    }
    await this.saveProvenance({
      pluginId: plugin.pluginId,
      sourceType: 'registry',
      sourceId: 'featured-local',
      repo: null,
      installedVersion: plugin.version,
      capabilityTier: deriveCapabilityTier(plugin.manifest),
      reviewedVersion: plugin.version,
      sideloaded: false,
      installedDir: featured.sourceDir ?? null,
    })
    return { plugin, preview }
  }

  /** Sideload a local `.aaplug` archive buffer (with full zip-slip/symlink/bomb protection and risk gate). */
  async installFromArchiveBuffer(input: {
    archiveBytes: Buffer
    confirmUntrusted?: boolean | undefined
  }): Promise<{ plugin: InstalledPluginRecord; provenance: PluginProvenanceRecord; preview: InstallImpactPreview }> {
    // Reject unconfirmed installs BEFORE spending CPU/RAM decompressing up to 100 MiB (use /preview for inspection)
    if (input.confirmUntrusted !== true) {
      throw new ProtocolError(
        'E_APPROVAL_REQUIRED',
        'sideloading an unsigned .aaplug archive requires explicit risk acknowledgement (confirmUntrusted: true)',
      )
    }
    const inspected = await inspectAaplugArchive(input.archiveBytes)
    const preview = this.computeInstallImpactPreview(inspected.manifest, {
      trustTier: 'community_local',
      origin: 'sideload_archive',
      reviewed: false,
    })
    const res = await this.installInspectedArchive({
      inspected,
      trustTier: 'community_local',
      sourceType: 'sideload_archive',
      sideloaded: true,
    })
    return { plugin: res.plugin, provenance: res.provenance, preview }
  }

  /** Parse & validate `owner/repo[@tag]` spec for GitHub Release sideloading. */
  parseGitHubRepoSpec(repoSpec: string): { owner: string; repo: string; tag?: string | undefined; fullRepo: string } {
    const trimmed = String(repoSpec || '').trim()
    const m = GITHUB_REPO_SPEC_RE.exec(trimmed)
    if (!m || !m[1] || !m[2] || m[2] === '.' || m[2] === '..' || m[2].includes('..')) {
      throw new ProtocolError('E_VALIDATION', `invalid GitHub repo spec "${trimmed}"; expected "owner/repo" or "owner/repo@v1.0.0"`)
    }
    const tag = m[3]
    if (tag !== undefined) {
      if (
        tag === '.'
        || tag === '..'
        || tag.includes('..')
        || tag.startsWith('/')
        || tag.endsWith('/')
        || tag.includes('//')
        || tag.includes(':')
        || tag.startsWith('-')
      ) {
        throw new ProtocolError('E_VALIDATION', `invalid GitHub release tag "${tag}" in "${trimmed}"`)
      }
    }
    return {
      owner: m[1],
      repo: m[2],
      ...(tag ? { tag } : {}),
      fullRepo: `${m[1]}/${m[2]}`,
    }
  }

  private async fetchAndInspectGitHubRelease(input: {
    repoSpec: string
    githubApiBaseUrl?: string | undefined
  }): Promise<{
    parsed: { owner: string; repo: string; tag?: string | undefined; fullRepo: string }
    relJson: {
      tag_name?: string
      author?: { id?: number }
      assets?: Array<{ name?: string; browser_download_url?: string; size?: number }>
    }
    inspected: InspectedAaplugArchive
  }> {
    const parsed = this.parseGitHubRepoSpec(input.repoSpec)
    const isDefaultGitHub = !input.githubApiBaseUrl
    const apiBase = normalizeRegistryBaseUrl(
      input.githubApiBaseUrl ?? 'https://api.github.com/',
      this.allowLoopbackForTest,
    )
    const expectedPrefix = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/`
    const releasePath = parsed.tag
      ? `repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/tags/${encodeURIComponent(parsed.tag)}`
      : `repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/latest`
    const releaseUrl = new URL(releasePath, apiBase)
    if (isDefaultGitHub && !releaseUrl.pathname.startsWith(expectedPrefix)) {
      throw new ProtocolError('E_FORBIDDEN', `GitHub release URL escaped repository release path for "${input.repoSpec}"`)
    }

    const relRes = await this.fetchBytes(releaseUrl.toString(), {
      maxBytes: MAX_METADATA_BYTES,
      accept: 'application/vnd.github+json',
    })
    if (relRes.status !== 200) {
      throw new ProtocolError('E_NOT_FOUND', `GitHub release lookup failed for ${input.repoSpec} (HTTP ${relRes.status})`)
    }
    let relJson: {
      tag_name?: string
      author?: { id?: number }
      assets?: Array<{ name?: string; browser_download_url?: string; size?: number }>
    }
    try {
      relJson = JSON.parse(relRes.bytes.toString('utf8')) as typeof relJson
    } catch {
      throw new ProtocolError('E_VALIDATION', 'invalid JSON returned from GitHub release API')
    }
    const assets = Array.isArray(relJson.assets) ? relJson.assets : []
    const aaplugAsset = assets.find((a) => typeof a.name === 'string' && a.name.endsWith('.aaplug') && typeof a.browser_download_url === 'string')
    if (!aaplugAsset || !aaplugAsset.browser_download_url || !aaplugAsset.name) {
      throw new ProtocolError('E_NOT_FOUND', `release for ${input.repoSpec} contains no .aaplug asset`)
    }
    const archiveRes = await this.fetchBytes(aaplugAsset.browser_download_url, {
      maxBytes: MAX_AAPLUG_ARCHIVE_BYTES,
      accept: 'application/octet-stream',
      githubAssetsOnly: isDefaultGitHub,
    })
    if (archiveRes.status !== 200) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `failed to download .aaplug asset (HTTP ${archiveRes.status})`)
    }

    // Fail-closed SHA256SUMS.txt verification whenever published alongside the release
    const sumsAsset = assets.find((a) => a.name === 'SHA256SUMS.txt' && typeof a.browser_download_url === 'string')
    if (sumsAsset?.browser_download_url) {
      const sumsRes = await this.fetchBytes(sumsAsset.browser_download_url, {
        maxBytes: 256 * 1024,
        accept: 'text/plain',
        githubAssetsOnly: isDefaultGitHub,
      })
      if (sumsRes.status !== 200) {
        throw new ProtocolError('E_REGISTRY_SIGNATURE', `failed to download SHA256SUMS.txt for verification (HTTP ${sumsRes.status})`)
      }
      const sums = parseSha256SumsStrict(sumsRes.bytes.toString('utf8'))
      const expected = sums.get(aaplugAsset.name)
      if (!expected) {
        throw new ProtocolError('E_REGISTRY_SIGNATURE', `SHA256SUMS.txt is missing checksum entry for "${aaplugAsset.name}"`)
      }
      if (!timingSafeHexEqual(sha256Hex(archiveRes.bytes), expected)) {
        throw new ProtocolError('E_REGISTRY_SIGNATURE', `SHA256SUMS.txt mismatch for ${aaplugAsset.name}`)
      }
    }

    const inspected = await inspectAaplugArchive(archiveRes.bytes)
    return { parsed, relJson, inspected }
  }

  /**
   * Sideload a plugin directly from a GitHub Release (`owner/repo[@tag]`).
   * Validates owner/repo/tag strictly, enforces risk acknowledgement upfront, enforces SSRF & GitHub host
   * allowlist, fail-closed SHA256SUMS.txt verification, and rejects `anywhere.*` spoofing.
   */
  async sideloadFromGitHubRepo(input: {
    repoSpec: string
    confirmUntrusted?: boolean | undefined
    githubApiBaseUrl?: string | undefined
  }): Promise<{ plugin: InstalledPluginRecord; provenance: PluginProvenanceRecord; preview: InstallImpactPreview }> {
    this.parseGitHubRepoSpec(input.repoSpec)
    if (input.confirmUntrusted !== true) {
      throw new ProtocolError(
        'E_APPROVAL_REQUIRED',
        `sideloading "${input.repoSpec}" requires explicit risk acknowledgement (confirmUntrusted: true)`,
        { repoSpec: input.repoSpec },
      )
    }
    const { parsed, relJson, inspected } = await this.fetchAndInspectGitHubRelease(input)
    const preview = this.computeInstallImpactPreview(inspected.manifest, {
      trustTier: 'community_local',
      origin: 'sideload_repo',
      reviewed: false,
    })
    const res = await this.installInspectedArchive({
      inspected,
      trustTier: 'community_local',
      sourceType: 'sideload_repo',
      repo: parsed.fullRepo,
      maintainerUserIds: typeof relJson.author?.id === 'number' && Number.isSafeInteger(relJson.author.id) ? [relJson.author.id] : [],
      sideloaded: true,
    })
    return { plugin: res.plugin, provenance: res.provenance, preview }
  }

  // ── 7. Unified Discover Catalog (Offline-safe: 5 builtins + 2 featured + Registry sources) ────
  async buildDiscoverCatalog(opts: {
    search?: string | undefined
    category?: string | undefined
    tier?: string | undefined
    refresh?: boolean | undefined
  } = {}): Promise<{
    hostVersion: string
    isPrereleaseHost: boolean
    clockSkewWarning: boolean
    sources: RegistrySourceRecord[]
    items: MarketplaceDiscoverItem[]
    bundles: MarketplaceBundleItem[]
    revocations: PluginRevocationAlert[]
  }> {
    if (opts.refresh) {
      const enabledSources = (await this.listSources()).filter((s) => s.enabled)
      for (const s of enabledSources) {
        await this.syncIndex(s.sourceId).catch(() => undefined)
      }
    }

    const [sources, provMap, revAlerts] = await Promise.all([
      this.listSources(),
      this.listProvenance(),
      this.listRevocationAlerts(),
    ])
    const revById = new Map<string, PluginRevocationAlert>()
    for (const alert of revAlerts) {
      const prev = revById.get(alert.pluginId)
      if (!prev || SEVERITY_RANK[alert.severity] > SEVERITY_RANK[prev.severity]) {
        revById.set(alert.pluginId, alert)
      }
    }
    const installedList = this.plugins.listPlugins({ includeUninstalled: true })
    const installedById = new Map(installedList.map((p) => [p.pluginId, p]))
    const itemsById = new Map<string, MarketplaceDiscoverItem>()
    const isPreHost = isPrereleaseVersion(this.hostVersion)

    // 1. All 5 official Tier 0 built-in plugins (always available, even 100% offline)
    for (const rec of installedList) {
      if (!rec.builtin) continue
      const prov = provMap.get(rec.pluginId) ?? null
      itemsById.set(rec.pluginId, {
        id: rec.pluginId,
        slug: rec.slug,
        displayName: rec.manifest.displayName,
        description: rec.manifest.description,
        version: rec.version,
        latestVersion: rec.version,
        trustTier: 'official',
        capabilityTier: deriveCapabilityTier(rec.manifest),
        category: rec.manifest.distribution?.category ?? 'productivity',
        tags: ['official', 'builtin'],
        origin: 'builtin',
        sourceId: null,
        repo: 'Fanzy27/AnywhereAI',
        homepage: 'https://github.com/Fanzy27/AnywhereAI',
        installed: rec.installed,
        enabled: rec.enabled,
        dataState: rec.dataState,
        installedVersion: rec.installed ? rec.version : null,
        updateAvailable: false,
        sideloaded: false,
        reviewed: true,
        compatibleWithHost: true,
        revocation: revById.get(rec.pluginId) ?? null,
        provenance: prov,
        manifest: rec.manifest,
      })
    }

    // 2. Repo flagship featured community plugins (`community.git-worktree`, `community.literature`)
    for (const feat of this.featuredCatalog.values()) {
      const rec = installedById.get(feat.id)
      const prov = provMap.get(feat.id) ?? null
      const compat = satisfiesHostEngine(this.hostVersion, feat.manifest.engines?.anywhereai)
      itemsById.set(feat.id, {
        id: feat.id,
        slug: feat.slug,
        displayName: feat.manifest.displayName,
        description: feat.manifest.description,
        version: feat.version,
        latestVersion: feat.version,
        trustTier: feat.trustTier,
        capabilityTier: deriveCapabilityTier(feat.manifest),
        category: feat.category,
        tags: feat.tags,
        origin: 'featured',
        sourceId: 'featured-local',
        repo: feat.repo ?? null,
        homepage: feat.homepage ?? null,
        installed: rec?.installed ?? false,
        enabled: rec?.enabled ?? false,
        dataState: rec?.dataState ?? 'not_installed',
        installedVersion: rec?.installed ? rec.version : null,
        updateAvailable: Boolean(rec?.installed && rec.version !== feat.version),
        sideloaded: prov?.sideloaded ?? false,
        reviewed: true,
        compatibleWithHost: compat,
        revocation: revById.get(feat.id) ?? null,
        provenance: prov,
        manifest: feat.manifest,
      })
    }

    // 3. Cached signed indexes from enabled Registry sources (`is_default DESC` ensures official runs first)
    for (const src of sources) {
      if (!src.enabled || !src.lastIndex) continue
      const isOfficialSource = src.isDefault && src.sourceId === DEFAULT_REGISTRY_SOURCE_ID
      const indexExpiresMs = Date.parse(src.lastIndex.expiresAt)
      const indexExpired = Number.isNaN(indexExpiresMs) || this.now() > indexExpiresMs + CLOCK_SKEW_TOLERANCE_MS
      for (const entry of src.lastIndex.plugins) {
        if (entry.id.startsWith('anywhere.')) continue
        // Never allow a custom source to hijack an existing builtin, featured, or official-registry catalog entry!
        const prevItem = itemsById.get(entry.id)
        if (!isOfficialSource && prevItem && (prevItem.origin === 'builtin' || prevItem.origin === 'featured' || prevItem.sourceId === DEFAULT_REGISTRY_SOURCE_ID)) {
          continue
        }
        // Host channel filtering (OPUS-M-P1-5): stable host hides prerelease-only registry plugins
        const channelVersion = isPreHost
          ? (entry.channels?.prerelease ?? entry.channels?.stable ?? entry.latestVersion)
          : (entry.channels?.stable ?? (isPrereleaseVersion(entry.latestVersion) ? undefined : entry.latestVersion))
        if (!channelVersion) continue
        const compat = satisfiesHostEngine(this.hostVersion, entry.engines?.anywhereai)
        if (!isPreHost && !compat && entry.engines?.anywhereai && entry.engines.anywhereai.includes('-')) continue
        // Never let an expired or incompatible cached registry entry overwrite a compatible bundled featured plugin.
        if (prevItem?.origin === 'featured' && prevItem.compatibleWithHost && (!compat || indexExpired)) {
          continue
        }

        const rec = installedById.get(entry.id)
        const prov = provMap.get(entry.id) ?? null
        const trustTier: PluginTrustTier =
          isOfficialSource && entry.trustTier === 'verified' && entry.reviewed !== false ? 'verified' : 'community_local'
        const displayName: LocalizedText = entry.localization?.zh?.name || entry.localization?.en?.name
          ? {
              zh: entry.localization?.zh?.name ?? entry.localization?.en?.name ?? entry.id,
              en: entry.localization?.en?.name ?? entry.localization?.zh?.name ?? entry.id,
            }
          : entry.id
        const description: LocalizedText = entry.localization?.zh?.summary || entry.localization?.en?.summary
          ? {
              zh: entry.localization?.zh?.summary ?? entry.localization?.en?.summary ?? '',
              en: entry.localization?.en?.summary ?? entry.localization?.zh?.summary ?? '',
            }
          : ''

        itemsById.set(entry.id, {
          id: entry.id,
          slug: entry.slug,
          displayName,
          description,
          version: channelVersion,
          latestVersion: channelVersion,
          trustTier,
          capabilityTier: entry.capabilityTier,
          category: entry.categories?.[0] ?? 'agent',
          tags: entry.tags ?? [],
          origin: 'registry',
          sourceId: src.sourceId,
          repo: prov?.repo ?? prevItem?.repo ?? null,
          homepage: prevItem?.homepage ?? null,
          installed: rec?.installed ?? false,
          enabled: rec?.enabled ?? false,
          dataState: rec?.dataState ?? 'not_installed',
          installedVersion: rec?.installed ? rec.version : null,
          updateAvailable: Boolean(rec?.installed && rec.version !== channelVersion),
          sideloaded: prov?.sideloaded ?? false,
          reviewed: isOfficialSource && entry.reviewed === true,
          compatibleWithHost: compat,
          revocation: revById.get(entry.id) ?? null,
          provenance: prov,
          ...(rec?.manifest
            ? { manifest: rec.manifest }
            : prevItem?.origin === 'featured' && prevItem.manifest && prevItem.version === channelVersion
              ? { manifest: prevItem.manifest }
              : {}),
        })
      }
    }

    // 4. Include any sideloaded/dev-loaded installed plugins not already in catalog
    for (const rec of installedList) {
      if (itemsById.has(rec.pluginId)) continue
      const prov = provMap.get(rec.pluginId) ?? null
      itemsById.set(rec.pluginId, {
        id: rec.pluginId,
        slug: rec.slug,
        displayName: rec.manifest.displayName,
        description: rec.manifest.description,
        version: rec.version,
        latestVersion: rec.version,
        trustTier: rec.trustTier,
        capabilityTier: deriveCapabilityTier(rec.manifest),
        category: rec.manifest.distribution?.category ?? 'agent',
        tags: prov?.sideloaded ? ['sideloaded'] : ['local'],
        origin: 'sideloaded',
        sourceId: prov?.sourceId ?? null,
        repo: prov?.repo ?? null,
        homepage: rec.manifest.author?.url ?? null,
        installed: rec.installed,
        enabled: rec.enabled,
        dataState: rec.dataState,
        installedVersion: rec.installed ? rec.version : null,
        updateAvailable: false,
        sideloaded: prov?.sideloaded ?? true,
        reviewed: false,
        compatibleWithHost: satisfiesHostEngine(this.hostVersion, rec.manifest.engines?.anywhereai),
        revocation: revById.get(rec.pluginId) ?? null,
        provenance: prov,
        manifest: rec.manifest,
      })
    }

    let items = [...itemsById.values()]
    if (opts.search?.trim()) {
      const q = opts.search.trim().toLowerCase()
      items = items.filter((it) => {
        const zhName = typeof it.displayName === 'string' ? it.displayName : (it.displayName?.zh ?? '')
        const enName = typeof it.displayName === 'string' ? it.displayName : (it.displayName?.en ?? '')
        const zhDesc = typeof it.description === 'string' ? it.description : (it.description?.zh ?? '')
        const enDesc = typeof it.description === 'string' ? it.description : (it.description?.en ?? '')
        return (
          it.id.toLowerCase().includes(q)
          || it.slug.toLowerCase().includes(q)
          || zhName.toLowerCase().includes(q)
          || enName.toLowerCase().includes(q)
          || zhDesc.toLowerCase().includes(q)
          || enDesc.toLowerCase().includes(q)
          || it.tags.some((t) => typeof t === 'string' && t.toLowerCase().includes(q))
        )
      })
    }
    if (opts.category?.trim() && opts.category !== 'all') {
      items = items.filter((it) => it.category === opts.category)
    }
    if (opts.tier?.trim() && opts.tier !== 'all') {
      items = items.filter((it) => it.trustTier === opts.tier)
    }

    const originWeight: Record<MarketplaceDiscoverItem['origin'], number> = {
      builtin: 0,
      featured: 1,
      registry: 2,
      sideloaded: 3,
    }
    items.sort((a, b) => originWeight[a.origin] - originWeight[b.origin] || a.id.localeCompare(b.id))

    // Enrich each item with resolved explicit + capability dependency metadata
    const capProviders = new Map<string, string[]>()
    for (const it of itemsById.values()) {
      for (const prov of it.manifest?.capabilities?.provides ?? []) {
        const list = capProviders.get(prov.id) ?? []
        if (!list.includes(it.id)) list.push(it.id)
        capProviders.set(prov.id, list)
      }
    }
    const enrichDeps = (it: MarketplaceDiscoverItem): void => {
      const reqSet = new Set<string>(it.manifest?.dependencies?.required ?? [])
      const recSet = new Set<string>(it.manifest?.dependencies?.recommended ?? [])
      for (const cr of it.manifest?.capabilities?.requires ?? []) {
        const provider = cr.preferredProvider ?? capProviders.get(cr.capability)?.[0]
        if (provider && provider !== it.id) reqSet.add(provider)
      }
      for (const co of it.manifest?.capabilities?.optional ?? []) {
        const provider = co.preferredProvider ?? capProviders.get(co.capability)?.[0]
        if (provider && provider !== it.id && !reqSet.has(provider)) recSet.add(provider)
      }
      const required = [...reqSet]
      const recommended = [...recSet]
      const missingRequired = required.filter((rid) => !this.plugins.isEnabled(rid))
      const activeDependents = this.plugins.getActiveDependents(it.id).map((d) => d.pluginId)
      it.dependencies = { required, recommended, missingRequired, activeDependents }
    }
    for (const it of items) enrichDeps(it)

    return {
      hostVersion: this.hostVersion,
      isPrereleaseHost: isPreHost,
      clockSkewWarning: this.lastClockSkewWarning,
      sources,
      items,
      bundles: [...BUILTIN_MARKETPLACE_BUNDLES],
      revocations: revAlerts,
    }
  }

  /** List built-in curated scenario bundles. */
  listBundles(): MarketplaceBundleItem[] {
    return [...BUILTIN_MARKETPLACE_BUNDLES]
  }

  /**
   * Compute a cycle-checked recursive topological dependency closure across built-in, featured,
   * installed, and optional catalog items. Throws `409 E_CONFLICT` (`reason: 'dependency_cycle'`) on cycles.
   */
  private computeTopologicalDependencyClosure(
    rootIds: readonly string[],
    opts: {
      overrideManifests?: ReadonlyMap<string, PluginManifest> | undefined
      catalogById?: ReadonlyMap<string, MarketplaceDiscoverItem> | undefined
    } = {},
  ): string[] {
    const ordered: string[] = []
    const visiting = new Set<string>()
    const visited = new Set<string>()

    const getDeps = (id: string): string[] => {
      const override = opts.overrideManifests?.get(id)
      const builtin = this.plugins.getBuiltinRegistration(id)
      const feat = this.featuredCatalog.get(id)
      const installed = this.plugins.getPlugin(id)
      const cat = opts.catalogById?.get(id)
      const manifest = override ?? builtin?.manifest ?? feat?.manifest ?? (installed?.dataState !== 'purged' ? installed?.manifest : undefined) ?? cat?.manifest
      if (manifest?.dependencies?.required) return manifest.dependencies.required
      return cat?.dependencies?.required ?? []
    }

    const visit = (id: string): void => {
      if (visiting.has(id)) {
        const path = [...visiting]
        const idx = path.indexOf(id)
        const cycle = idx >= 0 ? [...path.slice(idx), id] : [id, id]
        throw new ProtocolError(
          'E_CONFLICT',
          `dependency cycle detected: ${cycle.join(' -> ')}`,
          { reason: 'dependency_cycle', pluginId: id, cycle },
        )
      }
      if (visited.has(id)) return
      visiting.add(id)
      for (const dep of getDeps(id)) {
        visit(dep)
      }
      visiting.delete(id)
      visited.add(id)
      ordered.push(id)
    }

    for (const id of rootIds) visit(id)
    return ordered
  }

  /**
   * Install a marketplace plugin together with its full recursive required dependency closure:
   *  1. Computes the recursive topological closure & checks for dependency cycles (`409 E_CONFLICT`).
   *  2. Pre-validates ALL dependencies and the target plugin (availability, revocation, compatibility,
   *     and aggregated risk confirmation) BEFORE writing anything to DB or disk.
   *  3. Installs/enables dependencies in strict topological order, then installs the target plugin.
   */
  async installWithDependencies(input: {
    pluginId: string
    sourceId?: string | undefined
    version?: string | undefined
    confirmRisk?: boolean | undefined
    installDependencies?: boolean | undefined
  }): Promise<{
    plugin: InstalledPluginRecord
    preview: InstallImpactPreview
    provenance?: PluginProvenanceRecord | undefined
    installedDependencies: string[]
    enabledDependencies: string[]
  }> {
    const installDeps = input.installDependencies !== false
    const catalog = await this.buildDiscoverCatalog({})
    const catalogById = new Map(catalog.items.map((it) => [it.id, it]))
    const depCatalog = new Map(
      catalog.items.map((it) => [
        it.id,
        {
          manifest: it.manifest,
          trustTier: it.trustTier,
          origin: it.origin === 'sideloaded' ? ('registry' as const) : it.origin,
          reviewed: it.reviewed,
          version: it.latestVersion,
          displayName: it.displayName,
          capabilityTier: it.capabilityTier,
        },
      ]),
    )

    const isBuiltinOrFeaturedTarget =
      Boolean(this.plugins.getBuiltinRegistration(input.pluginId))
      || input.sourceId === 'featured-local'
      || Boolean(this.featuredCatalog.has(input.pluginId) && !input.sourceId)

    // Pre-resolve target manifest & preview so we have full dependency declarations before mutating anything
    let targetManifest: PluginManifest | undefined
    let targetPreview: InstallImpactPreview
    if (isBuiltinOrFeaturedTarget) {
      const builtin = this.plugins.getBuiltinRegistration(input.pluginId)
      if (builtin) {
        targetManifest = builtin.manifest
        targetPreview = this.computeInstallImpactPreview(builtin.manifest, {
          trustTier: 'official',
          origin: 'builtin',
          reviewed: true,
          depCatalog,
        })
      } else {
        const feat = this.featuredCatalog.get(input.pluginId)
        if (!feat) {
          throw new ProtocolError('E_NOT_FOUND', `plugin "${input.pluginId}" is not a built-in or featured plugin`)
        }
        await this.assertNotRevoked(feat.id, feat.version, { sourceId: 'featured-local' })
        targetManifest = feat.manifest
        targetPreview = this.computeInstallImpactPreview(feat.manifest, {
          trustTier: feat.trustTier,
          origin: 'featured',
          reviewed: true,
          depCatalog,
        })
      }
    } else {
      const prevRes = await this.previewRegistryPlugin({
        pluginId: input.pluginId,
        sourceId: input.sourceId,
        version: input.version,
      })
      const catTarget = catalogById.get(input.pluginId)
      targetManifest = prevRes.manifest ?? catTarget?.manifest
      targetPreview = prevRes.preview
    }

    const overrideManifests = new Map<string, PluginManifest>()
    if (targetManifest) overrideManifests.set(input.pluginId, targetManifest)

    // 1. Recursive topological closure with DFS cycle detection
    const orderedClosure = this.computeTopologicalDependencyClosure([input.pluginId], {
      overrideManifests,
      catalogById,
    })
    const depIds = orderedClosure.filter((id) => id !== input.pluginId)

    // 2. Global dependency-graph cycle check including all planned manifests BEFORE mutating anything
    const plannedManifests = new Map<string, PluginManifest>(overrideManifests)
    for (const depId of depIds) {
      const desc = this.resolveKnownManifestForDependency(depId, depCatalog)
      if (desc?.manifest) plannedManifests.set(depId, desc.manifest)
    }
    if (targetManifest) {
      this.plugins.assertNoDependencyCycle(input.pluginId, targetManifest, plannedManifests)
    }
    for (const [pid, pm] of plannedManifests.entries()) {
      this.plugins.assertNoDependencyCycle(pid, pm, plannedManifests)
    }

    // 3. Pre-validate every dependency before ANY DB/disk writes
    const missingDeps = depIds.filter((id) => !this.plugins.isEnabled(id))
    if (!installDeps && missingDeps.length > 0) {
      throw new ProtocolError(
        'E_CONFLICT',
        `plugin "${input.pluginId}" requires enabled dependency plugin(s): ${missingDeps.join(', ')}`,
        {
          reason: 'missing_required_dependencies',
          pluginId: input.pluginId,
          missingDependencies: missingDeps,
        },
      )
    }

    const depPlan: Array<{ pluginId: string; action: 'enable' | 'install_builtin_featured' | 'install_registry'; sourceId?: string | undefined; version?: string | undefined; requiresRisk: boolean }> = []
    const unavailableDeps: string[] = []
    for (const depId of missingDeps) {
      const existingDep = this.plugins.getPlugin(depId)
      if (existingDep && existingDep.dataState !== 'purged') {
        if (!existingDep.builtin) {
          await this.assertNotRevoked(depId, existingDep.version)
        }
        depPlan.push({ pluginId: depId, action: 'enable', requiresRisk: false })
        continue
      }
      const depBuiltin = this.plugins.getBuiltinRegistration(depId)
      if (depBuiltin) {
        depPlan.push({ pluginId: depId, action: 'install_builtin_featured', requiresRisk: false })
        continue
      }
      const depFeat = this.featuredCatalog.get(depId)
      if (depFeat) {
        await this.assertNotRevoked(depFeat.id, depFeat.version, { sourceId: 'featured-local' })
        const depPrev = this.computeInstallImpactPreview(depFeat.manifest, {
          trustTier: depFeat.trustTier,
          origin: 'featured',
          reviewed: true,
          depCatalog,
        })
        depPlan.push({ pluginId: depId, action: 'install_builtin_featured', requiresRisk: depPrev.requiresRiskConfirmation })
        continue
      }
      const depCat = catalogById.get(depId)
      if (depCat && depCat.origin === 'registry' && depCat.sourceId) {
        const depPrevRes = await this.previewRegistryPlugin({
          pluginId: depId,
          sourceId: depCat.sourceId,
          version: depCat.latestVersion,
        })
        depPlan.push({
          pluginId: depId,
          action: 'install_registry',
          sourceId: depCat.sourceId,
          version: depCat.latestVersion,
          requiresRisk: depPrevRes.preview.requiresRiskConfirmation,
        })
        continue
      }
      unavailableDeps.push(depId)
    }

    if (unavailableDeps.length > 0) {
      throw new ProtocolError(
        'E_CONFLICT',
        `required dependency plugin(s) are unavailable: ${unavailableDeps.join(', ')}`,
        {
          reason: 'missing_required_dependencies',
          pluginId: input.pluginId,
          missingDependencies: unavailableDeps,
          uninstalledDependencies: unavailableDeps,
        },
      )
    }

    // Enforce unified risk gate BEFORE installing any dependency or target!
    const riskyDepIds = depPlan.filter((d) => d.requiresRisk).map((d) => d.pluginId)
    if ((targetPreview.requiresRiskConfirmation || riskyDepIds.length > 0) && input.confirmRisk !== true) {
      throw new ProtocolError(
        'E_APPROVAL_REQUIRED',
        `explicit risk confirmation (confirmRisk: true) is required before installing "${input.pluginId}"${riskyDepIds.length > 0 ? ` and required dependency plugin(s): ${riskyDepIds.join(', ')}` : ''}`,
        {
          pluginId: input.pluginId,
          capabilityTier: targetPreview.capabilityTier,
          ...(riskyDepIds.length > 0 ? { riskyDependencyIds: riskyDepIds } : {}),
        },
      )
    }

    // 4. Commit dependencies in strict topological order, then install target
    const installedDependencies: string[] = []
    const enabledDependencies: string[] = []
    for (const step of depPlan) {
      if (step.action === 'enable') {
        await this.plugins.enable(step.pluginId)
        enabledDependencies.push(step.pluginId)
      } else if (step.action === 'install_builtin_featured') {
        await this.installBuiltinOrFeatured({ pluginId: step.pluginId, confirmRisk: input.confirmRisk })
        installedDependencies.push(step.pluginId)
        enabledDependencies.push(step.pluginId)
      } else {
        await this.installFromRegistry({
          pluginId: step.pluginId,
          sourceId: step.sourceId,
          version: step.version,
          confirmRisk: input.confirmRisk,
        })
        installedDependencies.push(step.pluginId)
        enabledDependencies.push(step.pluginId)
      }
    }

    if (isBuiltinOrFeaturedTarget) {
      const res = await this.installBuiltinOrFeatured({
        pluginId: input.pluginId,
        confirmRisk: input.confirmRisk,
      })
      return {
        plugin: res.plugin,
        preview: targetPreview,
        installedDependencies,
        enabledDependencies,
      }
    }
    const res = await this.installFromRegistry({
      pluginId: input.pluginId,
      sourceId: input.sourceId,
      version: input.version,
      confirmRisk: input.confirmRisk,
    })
    return {
      plugin: res.plugin,
      provenance: res.provenance,
      preview: res.preview,
      installedDependencies,
      enabledDependencies,
    }
  }

  /** Apply a curated scenario bundle (full topological closure + pre-check + risk gate before mutating). */
  async applyBundle(input: {
    bundleId: string
    pluginIds?: string[] | undefined
    confirmRisk?: boolean | undefined
  }): Promise<{
    ok: true
    bundleId: string
    installed: string[]
    enabled: string[]
    disabled: string[]
  }> {
    const bundle = BUILTIN_MARKETPLACE_BUNDLES.find((b) => b.id === input.bundleId)
    if (!bundle) {
      throw new ProtocolError('E_NOT_FOUND', `bundle "${input.bundleId}" not found`, { bundleId: input.bundleId })
    }
    const installed: string[] = []
    const enabled: string[] = []
    const disabled: string[] = []

    if (bundle.mode === 'minimal') {
      for (const rec of this.plugins.listPlugins({ includeUninstalled: false })) {
        if (rec.enabled) {
          await this.plugins.disable(rec.pluginId, { cascade: true })
          disabled.push(rec.pluginId)
        }
      }
      return { ok: true, bundleId: bundle.id, installed, enabled, disabled }
    }

    const allowedSet = new Set(bundle.pluginIds)
    const targetIds = Array.isArray(input.pluginIds) && input.pluginIds.length > 0
      ? input.pluginIds.filter((id) => allowedSet.has(id))
      : [...bundle.pluginIds]

    // 1. Compute full recursive topological closure with cycle detection
    const ordered = this.computeTopologicalDependencyClosure(targetIds)

    // 2. Full pre-check BEFORE mutating DB/disk
    const plannedManifests = new Map<string, PluginManifest>()
    const riskyPluginIds: string[] = []
    const unavailableIds: string[] = []
    const ops: Array<{ pluginId: string; action: 'noop' | 'enable' | 'install_builtin_featured' }> = []

    for (const pluginId of ordered) {
      const existing = this.plugins.getPlugin(pluginId)
      if (existing?.installed) {
        plannedManifests.set(pluginId, existing.manifest)
        if (existing.enabled) {
          ops.push({ pluginId, action: 'noop' })
        } else {
          if (!existing.builtin) {
            await this.assertNotRevoked(pluginId, existing.version)
          }
          ops.push({ pluginId, action: 'enable' })
        }
        continue
      }
      if (existing && existing.dataState === 'kept') {
        plannedManifests.set(pluginId, existing.manifest)
        if (!existing.builtin) {
          await this.assertNotRevoked(pluginId, existing.version)
        }
        ops.push({ pluginId, action: 'enable' })
        continue
      }
      const builtin = this.plugins.getBuiltinRegistration(pluginId)
      if (builtin) {
        plannedManifests.set(pluginId, builtin.manifest)
        ops.push({ pluginId, action: 'install_builtin_featured' })
        continue
      }
      const feat = this.featuredCatalog.get(pluginId)
      if (feat) {
        await this.assertNotRevoked(feat.id, feat.version, { sourceId: 'featured-local' })
        plannedManifests.set(pluginId, feat.manifest)
        const prev = this.computeInstallImpactPreview(feat.manifest, {
          trustTier: feat.trustTier,
          origin: 'featured',
          reviewed: true,
        })
        if (prev.requiresRiskConfirmation) riskyPluginIds.push(pluginId)
        ops.push({ pluginId, action: 'install_builtin_featured' })
        continue
      }
      unavailableIds.push(pluginId)
    }

    if (unavailableIds.length > 0) {
      throw new ProtocolError(
        'E_CONFLICT',
        `bundle "${bundle.id}" references unavailable plugin(s): ${unavailableIds.join(', ')}`,
        { reason: 'missing_required_dependencies', bundleId: bundle.id, missingDependencies: unavailableIds },
      )
    }

    for (const [pid, pm] of plannedManifests.entries()) {
      this.plugins.assertNoDependencyCycle(pid, pm, plannedManifests)
    }

    if (riskyPluginIds.length > 0 && input.confirmRisk !== true) {
      throw new ProtocolError(
        'E_APPROVAL_REQUIRED',
        `explicit risk confirmation (confirmRisk: true) is required for community/high-risk plugin(s) in bundle "${bundle.id}": ${riskyPluginIds.join(', ')}`,
        { bundleId: bundle.id, riskyPluginIds },
      )
    }

    // 3. Apply in strict topological order
    for (const op of ops) {
      if (op.action === 'noop') continue
      if (op.action === 'enable') {
        await this.plugins.enable(op.pluginId)
        enabled.push(op.pluginId)
      } else {
        await this.installBuiltinOrFeatured({ pluginId: op.pluginId, confirmRisk: input.confirmRisk })
        installed.push(op.pluginId)
        enabled.push(op.pluginId)
      }
    }
    return { ok: true, bundleId: bundle.id, installed, enabled, disabled }
  }

  // ── 8. Archived (`keep_data`) Storage & Table Usage Statistics ─────────────────────────────────
  async listArchivedPluginData(): Promise<{
    items: ArchivedPluginDataItem[]
    totalDiskBytes: number
    totalTableRows: number
  }> {
    const kept = this.plugins
      .listPlugins({ includeUninstalled: true })
      .filter((p) => p.dataState === 'kept')

    const items: ArchivedPluginDataItem[] = []
    for (const rec of kept) {
      const storage = await this.storage.getPluginStorageUsage(rec.pluginId)
      let tableRowCounts: Record<string, number> = {}
      const statsProvider = this.builtinTableStatsProviders.get(rec.pluginId)
      if (statsProvider) {
        tableRowCounts = await statsProvider(rec.pluginId).catch(() => ({}))
      }
      const totalTableRows =
        storage.kvEntries
        + storage.collectionDocs
        + storage.blobCount
        + Object.values(tableRowCounts).reduce((acc, n) => acc + (Number.isFinite(n) ? n : 0), 0)
      items.push({
        pluginId: rec.pluginId,
        slug: rec.slug,
        version: rec.version,
        displayName: rec.manifest.displayName,
        trustTier: rec.trustTier,
        builtin: rec.builtin,
        updatedAt: rec.updatedAt,
        storage,
        tableRowCounts,
        totalTableRows,
      })
    }

    return {
      items,
      totalDiskBytes: items.reduce((acc, it) => acc + it.storage.totalDiskBytes, 0),
      totalTableRows: items.reduce((acc, it) => acc + it.totalTableRows, 0),
    }
  }

  // ── 9. Sanitized `anywhere-profile.json` Export & Import ───────────────────────────────────────
  async exportProfile(): Promise<{ profile: AnywhereProfileDocument; scrubbedKeysCount: number }> {
    const counter = { scrubbed: 0 }
    const [allPlugins, provMap, sources] = await Promise.all([
      Promise.resolve(this.plugins.listPlugins({ includeUninstalled: true })),
      this.listProvenance(),
      this.listSources(),
    ])

    const plugins: AnywhereProfilePluginEntry[] = allPlugins
      .filter((p) => p.installed || p.builtin)
      .map((p) => {
        const prov = provMap.get(p.pluginId)
        const secretFields = extractManifestSecretFieldKeys(p.manifest)
        return {
          pluginId: p.pluginId,
          slug: p.slug,
          version: p.version,
          enabled: p.enabled,
          installed: p.installed,
          trustTier: p.trustTier,
          builtin: p.builtin,
          sourceType: prov?.sourceType ?? (p.builtin ? 'builtin' : 'sideload_archive'),
          sourceId: prov?.sourceId ?? null,
          repo: prov?.repo ?? null,
          config: sanitizeProfileConfig(p.config, counter, 0, secretFields),
        }
      })

    const registrySources: AnywhereProfileSourceEntry[] = sources.map((s) => ({
      sourceId: s.sourceId,
      name: s.name,
      baseUrl: normalizeRegistryBaseUrl(s.baseUrl, this.allowLoopbackForTest),
      mirrorUrls: s.mirrorUrls.map((m) => normalizeRegistryBaseUrl(m, this.allowLoopbackForTest)),
      publicKeys: s.isDefault ? {} : { ...s.publicKeys },
      enabled: s.enabled,
      isDefault: s.isDefault,
    }))

    return {
      profile: {
        schemaVersion: 'anywhere-profile/1',
        exportedAt: new Date(this.now()).toISOString(),
        hostVersion: this.hostVersion,
        plugins,
        registrySources,
      },
      scrubbedKeysCount: counter.scrubbed,
    }
  }

  async importProfile(input: {
    profile: unknown
    dryRun?: boolean | undefined
  }): Promise<ProfileImportResult> {
    if (!input.profile || typeof input.profile !== 'object' || Array.isArray(input.profile)) {
      throw new ProtocolError('E_VALIDATION', 'anywhere-profile.json must be a JSON object')
    }
    assertSafeInputDepthAndKeys(input.profile, 'anywhere-profile.json', 16)
    const raw = input.profile as Partial<AnywhereProfileDocument>
    if (raw.schemaVersion !== 'anywhere-profile/1') {
      throw new ProtocolError('E_VALIDATION', `unsupported profile schemaVersion "${String(raw.schemaVersion)}"`)
    }
    const rawSources = Array.isArray(raw.registrySources) ? raw.registrySources : []
    const rawPlugins = Array.isArray(raw.plugins) ? raw.plugins : []
    if (rawSources.length > MAX_PROFILE_SOURCES) {
      throw new ProtocolError('E_VALIDATION', `profile exceeds maximum of ${MAX_PROFILE_SOURCES} registry sources`)
    }
    if (rawPlugins.length > MAX_PROFILE_PLUGINS) {
      throw new ProtocolError('E_VALIDATION', `profile exceeds maximum of ${MAX_PROFILE_PLUGINS} plugin entries`)
    }

    const dryRun = input.dryRun === true
    const actions: ProfileImportAction[] = []
    const counter = { scrubbed: 0 }
    let appliedCount = 0
    let skippedCount = 0

    // Phase A: Pre-validate ALL custom sources & plugin transitions before mutating anything
    const validatedSources: Array<{
      sourceId: string
      name: string
      baseUrl: string
      publicKeys: Record<string, string>
      mirrorUrls: string[]
      enabled: boolean
    }> = []

    for (const src of rawSources) {
      if (!src || typeof src !== 'object' || Array.isArray(src) || typeof src.sourceId !== 'string') {
        skippedCount++
        actions.push({ kind: 'skip_invalid', targetId: 'unknown-source', detail: 'malformed registry source entry' })
        continue
      }
      const normId = src.sourceId.trim().toLowerCase()
      if (src.isDefault || normId === DEFAULT_REGISTRY_SOURCE_ID) continue
      try {
        const valid = this.validateCustomSourceInput({
          sourceId: normId,
          name: String(src.name || normId),
          baseUrl: String(src.baseUrl || ''),
          mirrorUrls: Array.isArray(src.mirrorUrls) ? src.mirrorUrls.map(String) : [],
          publicKeys: src.publicKeys && typeof src.publicKeys === 'object' && !Array.isArray(src.publicKeys)
            ? (src.publicKeys as Record<string, string>)
            : {},
          enabled: src.enabled !== false,
        })
        actions.push({
          kind: 'upsert_source',
          targetId: valid.sourceId,
          detail: `Configure custom registry source "${valid.name}" (${valid.baseUrl})`,
        })
        validatedSources.push({
          sourceId: valid.sourceId,
          name: valid.name,
          baseUrl: valid.baseUrl,
          publicKeys: valid.cleanKeys,
          mirrorUrls: valid.mirrorUrls,
          enabled: valid.enabled,
        })
      } catch (err) {
        skippedCount++
        actions.push({
          kind: 'skip_invalid',
          targetId: normId || 'unknown-source',
          detail: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const plannedPluginOps: Array<{
      pluginId: string
      toggle?: 'enable' | 'disable'
      config?: Record<string, unknown>
    }> = []

    for (const entry of rawPlugins) {
      if (
        !entry
        || typeof entry !== 'object'
        || Array.isArray(entry)
        || typeof entry.pluginId !== 'string'
        || !PLUGIN_ID_RE.test(entry.pluginId)
        || entry.pluginId.includes('..')
      ) {
        skippedCount++
        actions.push({ kind: 'skip_invalid', targetId: String(entry?.pluginId ?? 'unknown'), detail: 'invalid pluginId' })
        continue
      }
      const existing = this.plugins.getPlugin(entry.pluginId)
      if (!existing || !existing.installed) {
        skippedCount++
        actions.push({
          kind: 'skip_not_installed',
          targetId: entry.pluginId,
          detail: `Plugin "${entry.pluginId}" is not installed on this hub; install it first from Marketplace.`,
        })
        continue
      }

      let toggle: 'enable' | 'disable' | undefined
      if (typeof entry.enabled === 'boolean') {
        if (entry.enabled && !existing.enabled) {
          if (!existing.builtin) {
            const rev = await this.findMatchingRevocation(entry.pluginId, existing.version)
            if (rev) {
              skippedCount++
              actions.push({
                kind: 'skip_invalid',
                targetId: entry.pluginId,
                detail: `Blocked by active security revocation (${rev.entry.severity})`,
              })
              continue
            }
          }
          toggle = 'enable'
          actions.push({ kind: 'enable', targetId: entry.pluginId, detail: `Enable plugin "${entry.pluginId}"` })
        } else if (!entry.enabled && existing.enabled) {
          toggle = 'disable'
          actions.push({ kind: 'disable', targetId: entry.pluginId, detail: `Disable plugin "${entry.pluginId}"` })
        }
      }

      const secretFields = extractManifestSecretFieldKeys(existing.manifest)
      const cleanConfig = sanitizeProfileConfig(entry.config ?? {}, counter, 0, secretFields)
      const configKeys = Object.keys(cleanConfig)
      let configToApply: Record<string, unknown> | undefined
      if (configKeys.length > 0 && JSON.stringify(cleanConfig) !== JSON.stringify(sanitizeProfileConfig(existing.config, { scrubbed: 0 }, 0, secretFields))) {
        actions.push({
          kind: 'update_config',
          targetId: entry.pluginId,
          detail: `Update ${configKeys.length} non-sensitive config key(s): ${configKeys.join(', ')}`,
        })
        configToApply = cleanConfig
      }

      if (toggle || configToApply) {
        plannedPluginOps.push({ pluginId: entry.pluginId, ...(toggle ? { toggle } : {}), ...(configToApply ? { config: configToApply } : {}) })
      }
    }

    // Phase B: Apply validated plan only when dryRun === false
    if (!dryRun) {
      for (const s of validatedSources) {
        await this.upsertSource(s)
        appliedCount++
      }
      for (const op of plannedPluginOps) {
        if (op.toggle === 'enable') {
          await this.plugins.enable(op.pluginId)
          appliedCount++
        } else if (op.toggle === 'disable') {
          await this.plugins.disable(op.pluginId)
          appliedCount++
        }
        if (op.config) {
          await this.plugins.updateConfig(op.pluginId, op.config)
          appliedCount++
        }
      }
    }

    return {
      ok: true,
      dryRun,
      actions,
      appliedCount,
      skippedCount,
      scrubbedKeysCount: counter.scrubbed,
    }
  }
}

/** Bundled flagship showcase community plugins (subdir -> expected plugin ID) shipped alongside Core runtimes. */
export const BUNDLED_FEATURED_PLUGINS: ReadonlyArray<{ subdir: string; expectedId: string }> = Object.freeze([
  { subdir: 'community-git-worktree', expectedId: 'community.git-worktree' },
  { subdir: 'community-literature', expectedId: 'community.literature' },
])

/** Bundled flagship showcase community plugin directory names shipped alongside Core runtimes. */
export const BUNDLED_FEATURED_PLUGIN_DIRS: readonly string[] = Object.freeze(
  BUNDLED_FEATURED_PLUGINS.map((p) => p.subdir),
)

const SAFE_FEATURED_SUBDIR_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const MAX_FEATURED_MANIFEST_BYTES = 512 * 1024

function isSafeContainedFeaturedPluginDir(baseRoot: string, candidateDir: string): boolean {
  try {
    if (!existsSync(baseRoot) || !existsSync(candidateDir)) return false
    if (lstatSync(candidateDir).isSymbolicLink()) return false
    const mPath = join(candidateDir, 'manifest.json')
    if (!existsSync(mPath)) return false
    const mLst = lstatSync(mPath)
    if (mLst.isSymbolicLink() || !mLst.isFile()) return false
    const realRoot = realpathSync(baseRoot)
    const realDir = realpathSync(candidateDir)
    const rel = relative(realRoot, realDir)
    if (!rel || rel === '.' || rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolute(rel)) {
      return false
    }
    const realManifest = realpathSync(mPath)
    const mRel = relative(realDir, realManifest)
    if (mRel !== 'manifest.json') return false
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a bundled flagship plugin directory across every Core deployment layout:
 *  - explicit `AA_FEATURED_PLUGINS_DIR` override (strictly validated absolute path without `..`)
 *  - monorepo TS/JS (`server/core/{src,dist}` -> `../../../plugins/<name>`)
 *  - Linux server bundle (`packages/core/dist` -> `../../../plugins/<name>`)
 *  - Electron Desktop packaged runtime (`runtime/node_modules/@anywhereai/core/dist` -> `../../../../plugins/<name>`)
 *  - colocated inside `@anywhereai/core` (`../plugins/<name>`)
 *  - optional `cwd` fallback ONLY when explicitly requested or when `moduleDir` is omitted (prevents CWD planting)
 */
export function resolveFeaturedPluginDir(
  pluginSubdir: string,
  opts: {
    moduleDir?: string | undefined
    cwd?: string | undefined
    envDir?: string | undefined
  } = {},
): { resolvedDir: string | null; searchedPaths: string[] } {
  if (typeof pluginSubdir !== 'string' || pluginSubdir.includes('\0')) {
    return { resolvedDir: null, searchedPaths: [] }
  }
  const cleanName = pluginSubdir.replace(/^plugins[\\/]/, '')
  if (!SAFE_FEATURED_SUBDIR_RE.test(cleanName) || cleanName.includes('..') || cleanName.includes('/') || cleanName.includes('\\')) {
    return { resolvedDir: null, searchedPaths: [] }
  }
  const candidates: Array<{ baseRoot: string; dir: string }> = []
  const seenDirs = new Set<string>()
  const pushUnique = (baseRoot: string, dir: string): void => {
    const absRoot = resolve(baseRoot)
    const absDir = resolve(dir)
    if (!seenDirs.has(absDir)) {
      seenDirs.add(absDir)
      candidates.push({ baseRoot: absRoot, dir: absDir })
    }
  }

  const rawEnv = opts.envDir !== undefined ? opts.envDir : process.env['AA_FEATURED_PLUGINS_DIR']
  if (typeof rawEnv === 'string' && rawEnv.trim()) {
    const trimmedEnv = rawEnv.trim()
    if (isAbsolute(trimmedEnv) && !trimmedEnv.includes('\0') && !trimmedEnv.split(/[\\/]/).includes('..')) {
      const envBase = resolve(trimmedEnv)
      pushUnique(envBase, join(envBase, cleanName))
      pushUnique(envBase, join(envBase, 'plugins', cleanName))
    }
  }
  if (opts.moduleDir) {
    const modDir = resolve(opts.moduleDir)
    const root3 = resolve(modDir, '..', '..', '..')
    const root4 = resolve(modDir, '..', '..', '..', '..')
    const root1 = resolve(modDir, '..')
    pushUnique(root3, join(root3, 'plugins', cleanName))
    pushUnique(root4, join(root4, 'plugins', cleanName))
    pushUnique(root1, join(root1, 'plugins', cleanName))
  }
  if (opts.cwd !== undefined || !opts.moduleDir) {
    const cwdBase = resolve(opts.cwd ?? process.cwd())
    pushUnique(cwdBase, join(cwdBase, 'plugins', cleanName))
  }

  const searchedPaths = candidates.map((c) => c.dir)
  for (const cand of candidates) {
    if (isSafeContainedFeaturedPluginDir(cand.baseRoot, cand.dir)) {
      return { resolvedDir: cand.dir, searchedPaths }
    }
  }
  return { resolvedDir: null, searchedPaths }
}

/** Helper to load & validate a repo/runtime-bundled plugin manifest JSON safely for `registerFeaturedPlugin`. */
export function loadFeaturedManifestFromDir(
  pluginDir: string,
  opts: { log?: Log | undefined; expectedId?: string | undefined } = {},
): FeaturedPluginCatalogItem | null {
  try {
    const resolvedInput = resolve(pluginDir)
    if (!existsSync(resolvedInput) || lstatSync(resolvedInput).isSymbolicLink()) {
      opts.log?.warn({ pluginDir }, 'rejected missing or symlinked featured plugin directory')
      return null
    }
    const absDir = realpathSync(resolvedInput)
    const mPath = join(absDir, 'manifest.json')
    if (!existsSync(mPath)) return null
    const mLst = lstatSync(mPath)
    if (mLst.isSymbolicLink() || !mLst.isFile()) {
      opts.log?.warn({ pluginDir: absDir }, 'rejected symlinked or non-file featured plugin manifest.json')
      return null
    }
    if (statSync(mPath).size > MAX_FEATURED_MANIFEST_BYTES) {
      opts.log?.warn({ pluginDir: absDir }, 'rejected oversized featured plugin manifest.json')
      return null
    }
    const manifest = JSON.parse(readFileSync(mPath, 'utf8')) as PluginManifest
    if (
      !manifest
      || typeof manifest !== 'object'
      || Array.isArray(manifest)
      || typeof manifest.id !== 'string'
      || typeof manifest.slug !== 'string'
      || typeof manifest.version !== 'string'
    ) {
      opts.log?.warn({ pluginDir: absDir }, 'ignored invalid featured plugin manifest')
      return null
    }
    const lowerId = manifest.id.toLowerCase()
    if (lowerId === 'anywhere' || lowerId.startsWith('anywhere.') || manifest.distribution?.builtin === true) {
      opts.log?.warn({ pluginDir: absDir, pluginId: manifest.id }, 'rejected featured plugin claiming official namespace or builtin flag')
      return null
    }
    if (opts.expectedId && manifest.id !== opts.expectedId) {
      opts.log?.warn({ pluginDir: absDir, pluginId: manifest.id, expectedId: opts.expectedId }, 'rejected featured plugin with unexpected manifest id')
      return null
    }
    validatePluginManifest(manifest, 'community_local')
    return {
      id: manifest.id,
      slug: manifest.slug,
      version: manifest.version,
      trustTier: 'community_local',
      category: manifest.distribution?.category ?? 'devtools',
      tags: ['flagship', 'community', manifest.distribution?.category ?? 'devtools'],
      repo: manifest.author?.url?.includes('github.com/') ? manifest.author.url.split('github.com/')[1] : 'Fanzy27/anywhereai-plugins',
      homepage: manifest.author?.url,
      manifest,
      sourceDir: absDir,
    }
  } catch (err) {
    opts.log?.warn(
      { pluginDir, err: err instanceof Error ? err.message : String(err) },
      'failed to load featured plugin manifest',
    )
    return null
  }
}
