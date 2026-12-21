/**
 * Microkernel Plugin Manager (`installed_plugins` table + Tier 0 builtins + route gates + lifecycle).
 *
 * Strictly domain-agnostic: plugins register themselves via `registerBuiltin()` or `installPlugin()`.
 * Enforces Spike S1 64-char wire tool name limit on install/register and exposes O(1) synchronous
 * `isEnabled()` / `isOfficialToolDisabled()` / `routeGate()` checks.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'
import {
  ProtocolError,
  SUPPORTED_PLUGIN_API_VERSIONS,
  type LinkSchemeContribution,
  type PluginViewRef,
  type ReplacesCoreTab,
  type SduiDraftSessionOption,
  type SduiViewSpec,
  type StarterPromptContribution,
  type WorkspaceViewerContribution,
} from '@anywhereai/protocol'
import type { Db, Tx } from '../../db/pool.ts'
import type { Log } from '../../util/logger.ts'
import type { KernelOutboxService } from '../outbox.ts'
import { CapabilityRegistry } from './capability-registry.ts'
import { PluginContextSnapshotStore } from './context-snapshots.ts'
import { satisfiesHostEngine } from './semver.ts'
import type { SidecarHostManager } from './sidecar.ts'
import type { PluginStorageService } from './storage.ts'
import { WidgetSummaryService } from './widgets.ts'
import {
  deriveBotTemplateSecurityFloor,
  hasExternalNetworkPermission,
  hasUntrustedContextProvider,
  validatePluginManifest,
  type BackendRuntimeKind,
  type BotNativeToolPolicy,
  type BuiltinPluginRegistration,
  type InstalledPluginRecord,
  type PluginBotTemplateContribution,
  type PluginDataState,
  type PluginManifest,
  type PluginPromptContribution,
  type PluginToolContribution,
  type PluginToolHandler,
  type PluginTrustTier,
} from './types.ts'

interface InstalledPluginRow {
  plugin_id: string
  slug: string
  version: string
  trust_tier: PluginTrustTier
  runtime_kind: BackendRuntimeKind
  enabled: boolean
  installed_at: number
  updated_at: number
  config_json: Record<string, unknown>
  data_state: PluginDataState
  manifest_json: PluginManifest
}

export interface ActiveBotTemplateEntry {
  templateId: string
  pluginId: string
  slug: string
  trustTier: PluginTrustTier
  template: PluginBotTemplateContribution
  enforcedNativeToolPolicy: BotNativeToolPolicy
  enforcedAllowExternalMcpRelay: boolean
}

export interface InstallPluginInput {
  manifest: PluginManifest
  trustTier?: PluginTrustTier | undefined
  enabled?: boolean | undefined
  config?: Record<string, unknown> | undefined
  toolHandlers?: Record<string, PluginToolHandler> | undefined
  webAssetsDir?: string | undefined
}

export interface UninstallPluginResult {
  ok: true
  pluginId: string
  mode: 'keep_data' | 'purge'
  dataState: 'kept' | 'purged'
  purgedSnapshots: number
  purgedOverrides: number
}

function rowToRecord(r: InstalledPluginRow, isBuiltin: boolean): InstalledPluginRecord {
  const manifest = (r.manifest_json && typeof r.manifest_json === 'object' ? r.manifest_json : {}) as PluginManifest
  return {
    pluginId: r.plugin_id,
    slug: r.slug,
    version: r.version,
    trustTier: r.trust_tier,
    runtimeKind: r.runtime_kind,
    enabled: r.enabled === true && r.data_state === 'active',
    installed: r.data_state === 'active',
    builtin: isBuiltin,
    installedAt: Number(r.installed_at),
    updatedAt: Number(r.updated_at),
    config: r.config_json && typeof r.config_json === 'object' ? r.config_json : {},
    dataState: r.data_state,
    manifest,
  }
}

export class PluginManager {
  private readonly db: Db
  private readonly log: Log | undefined
  private readonly outbox: KernelOutboxService | undefined
  private readonly now: () => number
  private readonly hostVersion: string | undefined
  readonly capabilities: CapabilityRegistry
  readonly snapshots: PluginContextSnapshotStore
  readonly widgets: WidgetSummaryService
  storage: PluginStorageService | undefined
  sidecars: SidecarHostManager | undefined
  onPluginUpgraded: ((prev: InstalledPluginRecord, next: InstalledPluginRecord) => Promise<void> | void) | undefined
  revocationGuard: ((pluginId: string, version: string, opts?: { assetSha256?: string | null; builtin?: boolean }) => Promise<void> | void) | undefined

  private readonly builtins = new Map<string, BuiltinPluginRegistration>()
  private readonly records = new Map<string, InstalledPluginRecord>()
  /** In-process tool handlers keyed by `${pluginId}:${toolName}`. */
  private readonly toolHandlers = new Map<string, PluginToolHandler>()
  /** Official `anywhere` endpoint tool aliases owned by a Tier 0 plugin: `officialAlias -> pluginId`. */
  private readonly officialToolOwners = new Map<string, string>()
  /** Optional verified absolute static web assets directories per plugin (for sandboxed webviews & `aa-plugin://`). */
  private readonly webAssetsDirs = new Map<string, string>()
  private readonly lifecycleListeners = new Set<(ev: { pluginId: string; action: 'installed' | 'enabled' | 'disabled' | 'uninstalled' }) => void>()
  private bootstrapped = false

  constructor(opts: {
    db: Db
    log?: Log | undefined
    outbox?: KernelOutboxService | undefined
    now?: (() => number) | undefined
    hostVersion?: string | undefined
  }) {
    this.db = opts.db
    this.log = opts.log
    this.outbox = opts.outbox
    this.now = opts.now ?? Date.now
    this.hostVersion = opts.hostVersion
    this.capabilities = new CapabilityRegistry({
      isPluginEnabled: (pluginId) => this.isEnabled(pluginId),
      isPluginOfficial: (pluginId) => this.records.get(pluginId)?.trustTier === 'official',
    })
    this.snapshots = new PluginContextSnapshotStore({
      db: opts.db,
      now: this.now,
      resolvePluginTaintFloor: (pluginId, providerId) => {
        const rec = this.records.get(pluginId)
        if (!rec) return undefined
        const perms = rec.manifest.permissions ?? []
        const provider = rec.manifest.contributes?.contextProviders?.find((p) => p.id === providerId)
        return {
          hasExternalSource: hasExternalNetworkPermission(perms),
          ...(provider?.minTaint ? { minTaint: provider.minTaint } : {}),
        }
      },
    })
    this.widgets = new WidgetSummaryService({
      isPluginEnabled: (pluginId) => this.isEnabled(pluginId),
      isPluginInstalled: (pluginId) => this.isInstalled(pluginId),
      now: this.now,
    })
  }

  /**
   * Statically register a Tier 0 built-in plugin before `bootstrap()`.
   * Validates manifest & Spike S1 64-char wire tool name constraints immediately.
   */
  registerBuiltin(reg: BuiltinPluginRegistration): void {
    validatePluginManifest(reg.manifest, reg.trustTier)
    const id = reg.manifest.id
    // Check officialAlias collisions across builtins
    for (const tool of reg.manifest.contributes.tools ?? []) {
      if (tool.officialAlias) {
        const existingOwner = this.officialToolOwners.get(tool.officialAlias)
        if (existingOwner && existingOwner !== id) {
          throw new ProtocolError('E_CONFLICT', `official tool alias "${tool.officialAlias}" already owned by "${existingOwner}"`)
        }
        this.officialToolOwners.set(tool.officialAlias, id)
      }
    }
    this.builtins.set(id, reg)

    if (reg.toolHandlers) {
      for (const [toolName, handler] of Object.entries(reg.toolHandlers)) {
        this.toolHandlers.set(`${id}:${toolName}`, handler)
      }
    }
    for (const cap of reg.manifest.capabilities?.provides ?? []) {
      const handlers = reg.capabilityHandlers?.[cap.id] ?? {}
      this.capabilities.register(id, cap, handlers)
    }
    for (const wp of reg.widgetProviders ?? []) {
      this.widgets.registerProvider(wp)
    }
  }

  /** Register or update an in-process tool handler (useful for Tier 0 plugins & Phase 1 tests). */
  registerToolHandler(pluginId: string, toolName: string, handler: PluginToolHandler): void {
    this.toolHandlers.set(`${pluginId}:${toolName}`, handler)
  }

  getToolHandler(pluginId: string, toolName: string): PluginToolHandler | undefined {
    return this.toolHandlers.get(`${pluginId}:${toolName}`)
  }

  setPluginWebAssetsDir(pluginId: string, absDir: string): void {
    this.webAssetsDirs.set(pluginId, absDir)
  }

  getPluginWebAssetsDir(pluginId: string): string | undefined {
    return this.webAssetsDirs.get(pluginId)
  }

  /**
   * Hydrate persisted `installed_plugins` rows, seed registered Tier 0 builtins (preserving user
   * disabled/uninstalled state across restarts), warm `plugin_context_snapshots`, and invoke
   * `onEnable()` for active builtins.
   */
  async bootstrap(): Promise<void> {
    const now = this.now()
    const existingRows = (await this.db.query<InstalledPluginRow>(
      `SELECT * FROM installed_plugins ORDER BY installed_at ASC, plugin_id ASC`,
    )).rows
    const existingById = new Map(existingRows.map((r) => [r.plugin_id, r]))

    for (const [id, reg] of this.builtins.entries()) {
      const runtimeKind: BackendRuntimeKind = reg.manifest.runtime.core?.kind ?? 'builtin-inproc'
      const prev = existingById.get(id)
      if (!prev) {
        const ins = await this.db.query<InstalledPluginRow>(
          `INSERT INTO installed_plugins (
             plugin_id, slug, version, trust_tier, runtime_kind, enabled,
             installed_at, updated_at, config_json, data_state, manifest_json
           ) VALUES ($1,$2,$3,$4,$5,TRUE,$6,$6,'{}'::jsonb,'active',$7::jsonb)
           ON CONFLICT (plugin_id) DO UPDATE SET
             slug = EXCLUDED.slug,
             version = EXCLUDED.version,
             trust_tier = EXCLUDED.trust_tier,
             runtime_kind = EXCLUDED.runtime_kind,
             manifest_json = EXCLUDED.manifest_json,
             updated_at = EXCLUDED.updated_at
           RETURNING *`,
          [id, reg.manifest.slug, reg.manifest.version, reg.trustTier, runtimeKind, now, JSON.stringify(reg.manifest)],
        )
        if (ins.rows[0]) existingById.set(id, ins.rows[0])
      } else {
        // Preserve user's `enabled`, `config_json`, and `data_state` across restarts; refresh manifest & version.
        const upd = await this.db.query<InstalledPluginRow>(
          `UPDATE installed_plugins
              SET slug = $2,
                  version = $3,
                  trust_tier = $4,
                  runtime_kind = $5,
                  manifest_json = $6::jsonb,
                  updated_at = $7
            WHERE plugin_id = $1
            RETURNING *`,
          [id, reg.manifest.slug, reg.manifest.version, reg.trustTier, runtimeKind, JSON.stringify(reg.manifest), now],
        )
        if (upd.rows[0]) existingById.set(id, upd.rows[0])
      }
    }

    this.records.clear()
    for (const [id, row] of existingById.entries()) {
      let effectiveRow = row
      if (
        !this.builtins.has(id)
        && row.enabled === true
        && row.data_state === 'active'
        && !this.isManifestCompatibleWithHost(row.manifest_json)
      ) {
        const quarantined = (await this.db.query<InstalledPluginRow>(
          `UPDATE installed_plugins
              SET enabled = FALSE,
                  updated_at = $2
            WHERE plugin_id = $1
            RETURNING *`,
          [id, now],
        )).rows[0]
        if (quarantined) effectiveRow = quarantined
        this.log?.warn(
          {
            pluginId: id,
            pluginApiVersion: row.manifest_json?.pluginApiVersion,
            requiredEngine: row.manifest_json?.engines?.anywhereai,
            hostVersion: this.hostVersion,
          },
          'quarantined incompatible persisted plugin on bootstrap',
        )
      }
      const rec = rowToRecord(effectiveRow, this.builtins.has(id))
      this.records.set(id, rec)
      // Re-index officialToolOwners from persisted official plugins too
      if (rec.trustTier === 'official') {
        for (const tool of rec.manifest.contributes?.tools ?? []) {
          if (tool.officialAlias) this.officialToolOwners.set(tool.officialAlias, id)
        }
      }
    }

    await this.snapshots.warmFromDb().catch((err: unknown) => {
      this.log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'failed to warm plugin_context_snapshots')
    })

    for (const [id, reg] of this.builtins.entries()) {
      const rec = this.records.get(id)
      if (rec?.enabled) {
        await reg.onEnable?.()
        await reg.onAfterEnable?.()
      } else if (rec && !rec.enabled) {
        await reg.onDisable?.()
        await reg.onAfterDisable?.()
      }
    }
    this.bootstrapped = true
  }

  get isBootstrapped(): boolean {
    return this.bootstrapped
  }

  /** Fast synchronous enabled check (active + enabled). */
  isEnabled(pluginId: string): boolean {
    const rec = this.records.get(pluginId)
    if (!rec) return false
    return rec.enabled && rec.dataState === 'active'
  }

  isInstalled(pluginId: string): boolean {
    const rec = this.records.get(pluginId)
    if (!rec) return false
    return rec.dataState === 'active'
  }

  getPlugin(pluginId: string): InstalledPluginRecord | undefined {
    return this.records.get(pluginId)
  }

  getBuiltinRegistration(pluginId: string): BuiltinPluginRegistration | undefined {
    return this.builtins.get(pluginId)
  }

  listPlugins(opts: { includeUninstalled?: boolean } = {}): InstalledPluginRecord[] {
    const includeUninstalled = opts.includeUninstalled !== false
    return [...this.records.values()]
      .filter((r) => includeUninstalled || r.installed)
      .sort((a, b) => {
        if (a.builtin !== b.builtin) return a.builtin ? -1 : 1
        return a.pluginId.localeCompare(b.pluginId)
      })
  }

  /** Official Tier 0 tool ownership lookup (used by `ToolRouter` & `BotInjectionService`). */
  getOfficialToolOwner(toolName: string): string | undefined {
    return this.officialToolOwners.get(toolName)
  }

  /** True iff `toolName` is owned by a registered Tier 0 plugin that is currently disabled or uninstalled. */
  isOfficialToolDisabled(toolName: string): boolean {
    const owner = this.officialToolOwners.get(toolName)
    if (!owner) return false
    return !this.isEnabled(owner)
  }

  /** True iff `toolName` belongs to ANY registered plugin (official or third-party) rather than the microkernel. */
  isPluginOwnedOfficialTool(toolName: string): boolean {
    return this.officialToolOwners.has(toolName)
  }

  /** True if plugin is enabled, or if PluginManager has never bootstrapped in lightweight test fixtures. */
  isActiveOrUnbootstrapped(pluginId: string): boolean {
    if (this.records.has(pluginId)) return this.isEnabled(pluginId)
    return !this.bootstrapped
  }

  /**
   * Fastify `preHandler` switch gate for Tier 0 plugin HTTP routes.
   * When the plugin is disabled/uninstalled, short-circuits with HTTP 404 (or 409) and `feature_disabled: true`.
   */
  routeGate(
    pluginId: string,
    opts: { statusCode?: 404 | 409 } = {},
  ): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
    const statusCode = opts.statusCode ?? 404
    return async (_req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      if (this.isActiveOrUnbootstrapped(pluginId)) return
      reply.code(statusCode).send({
        feature_disabled: true,
        plugin_id: pluginId,
        error: {
          code: 'E_PLUGIN_DISABLED',
          message: `Plugin "${pluginId}" is disabled or uninstalled`,
          details: { pluginId, feature_disabled: true },
        },
      })
      return reply
    }
  }

  /** Install or reinstall a plugin (builtin or third-party manifest). Enforces 64-char wire-name gate. */
  async installPlugin(input: InstallPluginInput): Promise<InstalledPluginRecord> {
    if (!input.manifest || typeof input.manifest !== 'object' || Array.isArray(input.manifest)) {
      throw new ProtocolError('E_VALIDATION', 'plugin manifest must be an object')
    }
    const manifestId = typeof input.manifest.id === 'string' ? input.manifest.id : ''
    const builtinReg = this.builtins.get(manifestId)
    if (builtinReg) {
      // Never allow external/non-official callers (HTTP POST /plugins or AA_PLUGIN_DEV_DIRS) to hijack a
      // built-in official plugin ID, overwrite its manifest, or escalate into `trustTier: 'official'`.
      if (input.trustTier !== 'official') {
        throw new ProtocolError('E_FORBIDDEN', `cannot overwrite built-in official plugin "${manifestId}"`, {
          pluginId: manifestId,
        })
      }
    } else if (input.trustTier === 'official' || manifestId.startsWith('anywhere.')) {
      throw new ProtocolError('E_FORBIDDEN', `non-builtin plugin "${manifestId}" cannot claim trustTier "official" or reserved "anywhere.*" namespace`, {
        pluginId: manifestId,
      })
    }
    const trustTier: PluginTrustTier = builtinReg?.trustTier ?? input.trustTier ?? 'community_local'
    const effectiveManifest: PluginManifest = builtinReg ? builtinReg.manifest : input.manifest
    validatePluginManifest(effectiveManifest, trustTier, { ...(this.hostVersion ? { hostVersion: this.hostVersion } : {}) })
    if (!builtinReg && this.revocationGuard) {
      await this.revocationGuard(effectiveManifest.id, effectiveManifest.version, { builtin: false })
    }
    const previousRecord = this.records.get(effectiveManifest.id)

    // Ensure slug does not collide with a different plugin_id
    for (const existing of this.records.values()) {
      if (existing.slug === effectiveManifest.slug && existing.pluginId !== effectiveManifest.id) {
        throw new ProtocolError('E_CONFLICT', `plugin slug "${effectiveManifest.slug}" is already used by "${existing.pluginId}"`, {
          slug: effectiveManifest.slug,
          existingPluginId: existing.pluginId,
        })
      }
      // Prevent a newly installed plugin from hijacking an active plugin's declared `ui.linkSchemes`
      if (existing.installed && existing.pluginId !== effectiveManifest.id) {
        const existingSchemes = new Set((existing.manifest.contributes?.ui?.linkSchemes ?? []).map((s) => s.scheme.toLowerCase()))
        for (const ls of effectiveManifest.contributes?.ui?.linkSchemes ?? []) {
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
    if (trustTier === 'official') {
      for (const tool of effectiveManifest.contributes?.tools ?? []) {
        if (tool.officialAlias) {
          const existingOwner = this.officialToolOwners.get(tool.officialAlias)
          if (existingOwner && existingOwner !== effectiveManifest.id) {
            throw new ProtocolError('E_CONFLICT', `official tool alias "${tool.officialAlias}" already owned by "${existingOwner}"`)
          }
        }
      }
    }

    const runtimeKind: BackendRuntimeKind = effectiveManifest.runtime.core?.kind ?? (builtinReg ? 'builtin-inproc' : 'out-of-proc-sidecar')
    const enabled = input.enabled !== false
    const now = this.now()
    const configJson = input.config ?? {}

    if (previousRecord?.runtimeKind === 'out-of-proc-sidecar') {
      await this.sidecars?.stop(effectiveManifest.id).catch(() => undefined)
    }

    const row = (await this.db.query<InstalledPluginRow>(
      `INSERT INTO installed_plugins (
         plugin_id, slug, version, trust_tier, runtime_kind, enabled,
         installed_at, updated_at, config_json, data_state, manifest_json
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8::jsonb,'active',$9::jsonb)
       ON CONFLICT (plugin_id) DO UPDATE SET
         slug = EXCLUDED.slug,
         version = EXCLUDED.version,
         trust_tier = EXCLUDED.trust_tier,
         runtime_kind = EXCLUDED.runtime_kind,
         enabled = EXCLUDED.enabled,
         config_json = CASE WHEN $8::jsonb = '{}'::jsonb THEN installed_plugins.config_json ELSE EXCLUDED.config_json END,
         data_state = 'active',
         manifest_json = EXCLUDED.manifest_json,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        effectiveManifest.id,
        effectiveManifest.slug,
        effectiveManifest.version,
        trustTier,
        runtimeKind,
        enabled,
        now,
        JSON.stringify(configJson),
        JSON.stringify(effectiveManifest),
      ],
    )).rows[0]!

    const rec = rowToRecord(row, Boolean(builtinReg))
    this.records.set(rec.pluginId, rec)

    if (input.toolHandlers) {
      for (const [toolName, handler] of Object.entries(input.toolHandlers)) {
        this.toolHandlers.set(`${rec.pluginId}:${toolName}`, handler)
      }
    }
    if (input.webAssetsDir) {
      this.webAssetsDirs.set(rec.pluginId, input.webAssetsDir)
    }
    if (rec.trustTier === 'official') {
      for (const tool of rec.manifest.contributes?.tools ?? []) {
        if (tool.officialAlias) this.officialToolOwners.set(tool.officialAlias, rec.pluginId)
      }
    }
    if (builtinReg) {
      for (const cap of builtinReg.manifest.capabilities?.provides ?? []) {
        this.capabilities.register(rec.pluginId, cap, builtinReg.capabilityHandlers?.[cap.id] ?? {})
      }
    }

    if (rec.enabled) {
      await builtinReg?.onEnable?.()
      await builtinReg?.onAfterEnable?.()
      await this.outbox?.emit('plugin.enabled', { pluginId: rec.pluginId, slug: rec.slug, version: rec.version }, {
        aggregateKind: 'plugin',
        aggregateId: rec.pluginId,
        now,
      }).catch(() => undefined)
    } else {
      await builtinReg?.onDisable?.()
      await builtinReg?.onAfterDisable?.()
    }
    if (previousRecord && previousRecord.version !== rec.version) {
      await Promise.resolve(this.onPluginUpgraded?.(previousRecord, rec)).catch((err: unknown) => {
        this.log?.warn({ pluginId: rec.pluginId, err: err instanceof Error ? err.message : String(err) }, 'onPluginUpgraded hook failed')
      })
    }
    this.emitLifecycle({ pluginId: rec.pluginId, action: 'installed' })
    return rec
  }

  onLifecycle(fn: (ev: { pluginId: string; action: 'installed' | 'enabled' | 'disabled' | 'uninstalled' }) => void): () => void {
    this.lifecycleListeners.add(fn)
    return () => {
      this.lifecycleListeners.delete(fn)
    }
  }

  private emitLifecycle(ev: { pluginId: string; action: 'installed' | 'enabled' | 'disabled' | 'uninstalled' }): void {
    for (const fn of [...this.lifecycleListeners]) {
      try { fn(ev) } catch { /* listener failure must not break plugin lifecycle */ }
    }
  }

  private isManifestCompatibleWithHost(manifest: PluginManifest | undefined): boolean {
    if (!manifest || typeof manifest !== 'object') return false
    const allowedApiVersions: ReadonlySet<string> = new Set(SUPPORTED_PLUGIN_API_VERSIONS)
    if (!allowedApiVersions.has(String(manifest.pluginApiVersion ?? ''))) return false
    if (this.hostVersion && manifest.engines?.anywhereai) {
      if (!satisfiesHostEngine(this.hostVersion, manifest.engines.anywhereai)) return false
    }
    return true
  }

  async enable(pluginId: string): Promise<InstalledPluginRecord> {
    const existing = this.records.get(pluginId)
    if (!existing) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    const builtinReg = this.builtins.get(pluginId)
    if (!builtinReg) {
      if (!this.isManifestCompatibleWithHost(existing.manifest)) {
        throw new ProtocolError(
          'E_VALIDATION',
          `plugin "${pluginId}" (api=${String(existing.manifest?.pluginApiVersion ?? '')}, engine=${String(existing.manifest?.engines?.anywhereai ?? '*')}) is incompatible with host "${this.hostVersion ?? 'unknown'}"`,
          {
            pluginId,
            pluginApiVersion: existing.manifest?.pluginApiVersion ?? null,
            requiredEngine: existing.manifest?.engines?.anywhereai ?? null,
            hostVersion: this.hostVersion ?? null,
          },
        )
      }
      if (this.revocationGuard) {
        await this.revocationGuard(pluginId, existing.version, { builtin: false })
      }
    }
    if (existing.enabled && existing.installed && existing.dataState === 'active') {
      return existing
    }
    const now = this.now()
    const row = await this.db.tx(async (tx: Tx) => {
      const updated = (await tx.query<InstalledPluginRow>(
        `UPDATE installed_plugins
            SET enabled = TRUE,
                data_state = 'active',
                updated_at = $2
          WHERE plugin_id = $1
          RETURNING *`,
        [pluginId, now],
      )).rows[0]
      if (!updated) {
        throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
      }
      await builtinReg?.onEnable?.(tx)
      await this.outbox?.emit('plugin.enabled', { pluginId: updated.plugin_id, slug: updated.slug, version: updated.version }, {
        aggregateKind: 'plugin',
        aggregateId: updated.plugin_id,
        now,
        q: tx,
      })
      return updated
    })
    const rec = rowToRecord(row, this.builtins.has(pluginId))
    this.records.set(pluginId, rec)
    await builtinReg?.onAfterEnable?.()
    this.emitLifecycle({ pluginId, action: 'enabled' })
    await this.outbox?.drainMatchingConsumers('plugin.enabled').catch(() => undefined)
    return rec
  }

  async disable(pluginId: string): Promise<InstalledPluginRecord> {
    const existing = this.records.get(pluginId)
    if (!existing) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    const now = this.now()
    const builtinReg = this.builtins.get(pluginId)
    await builtinReg?.onBeforeDisable?.()
    const row = await this.db.tx(async (tx: Tx) => {
      const updated = (await tx.query<InstalledPluginRow>(
        `UPDATE installed_plugins
            SET enabled = FALSE,
                updated_at = $2
          WHERE plugin_id = $1
          RETURNING *`,
        [pluginId, now],
      )).rows[0]
      if (!updated) {
        throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
      }
      await builtinReg?.onDisable?.(tx)
      await this.outbox?.emit('plugin.disabled', { pluginId: updated.plugin_id, slug: updated.slug, version: updated.version }, {
        aggregateKind: 'plugin',
        aggregateId: updated.plugin_id,
        now,
        q: tx,
      })
      return updated
    })
    const rec = rowToRecord(row, this.builtins.has(pluginId))
    this.records.set(pluginId, rec)
    await builtinReg?.onAfterDisable?.()
    if (rec.runtimeKind === 'out-of-proc-sidecar') {
      await this.sidecars?.stop(pluginId).catch(() => undefined)
    }
    this.emitLifecycle({ pluginId, action: 'disabled' })
    await this.outbox?.drainMatchingConsumers('plugin.disabled').catch(() => undefined)
    return rec
  }

  /**
   * Uninstall a plugin with transactional `keep_data` vs `purge` cleanup semantics.
   * Builtin plugins keep a persisted tombstone row (`data_state = 'kept' | 'purged'`, `enabled = false`)
   * so restarts never silently resurrect an uninstalled builtin plugin, and re-installing restores it cleanly.
   */
  async uninstall(pluginId: string, opts: { mode: 'keep_data' | 'purge' }): Promise<UninstallPluginResult> {
    const existing = this.records.get(pluginId)
    if (!existing) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    const mode = opts.mode
    const nextDataState: 'kept' | 'purged' = mode === 'purge' ? 'purged' : 'kept'
    const now = this.now()
    const builtinReg = this.builtins.get(pluginId)

    // Stop active background loops/sync workers BEFORE entering transactional `purge(tx)`
    // so in-flight jobs cannot race or insert rows against purged tables.
    await builtinReg?.onBeforeDisable?.()

    let purgedSnapshots = 0
    let purgedOverrides = 0
    let updatedRow: InstalledPluginRow | undefined

    await this.db.tx(async (tx: Tx) => {
      await builtinReg?.onDisable?.(tx)
      await builtinReg?.onUninstall?.({ mode, tx })
      if (mode === 'purge') {
        await builtinReg?.purge?.(tx)
        await this.storage?.purgePluginDbRows(pluginId, tx)
        // Clear sidecar placement state (including local_exec_confirmed_at, endpoint, crash history), provenance,
        // and per-plugin revocation alerts so purged plugins never retain stale approvals or metadata.
        await tx.query(`DELETE FROM plugin_placements WHERE plugin_id = $1`, [pluginId])
        await tx.query(`DELETE FROM plugin_provenance WHERE plugin_id = $1`, [pluginId])
        await tx.query(`DELETE FROM plugin_revocation_state WHERE plugin_id = $1`, [pluginId])
        purgedSnapshots = await this.snapshots.purgePlugin(pluginId, tx, { deferCacheEvict: true })
        const ovRes = await tx.query(`DELETE FROM session_plugin_overrides WHERE plugin_id = $1`, [pluginId])
        purgedOverrides = ovRes.rowCount ?? 0
      }
      const res = await tx.query<InstalledPluginRow>(
        `UPDATE installed_plugins
            SET enabled = FALSE,
                data_state = $2,
                config_json = CASE WHEN $2 = 'purged' THEN '{}'::jsonb ELSE config_json END,
                updated_at = $3
          WHERE plugin_id = $1
          RETURNING *`,
        [pluginId, nextDataState, now],
      )
      updatedRow = res.rows[0]
      await this.outbox?.emit(
        'plugin.disabled',
        { pluginId, slug: existing.slug, uninstalled: true, mode, dataState: nextDataState },
        { aggregateKind: 'plugin', aggregateId: pluginId, now, q: tx },
      )
    })

    // Flip in-memory record state IMMEDIATELY after commit (before async teardown/sidecar stop)
    // so concurrent requests cannot pass `isEnabled()` during teardown and recreate purged rows.
    if (updatedRow) {
      this.records.set(pluginId, rowToRecord(updatedRow, this.builtins.has(pluginId)))
    }
    await builtinReg?.onAfterDisable?.()
    if (existing.runtimeKind === 'out-of-proc-sidecar') {
      await this.sidecars?.stop(pluginId).catch(() => undefined)
    }
    if (mode === 'purge') {
      this.snapshots.evictPluginCache(pluginId)
      this.storage?.cleanupPluginFiles(pluginId)
      await builtinReg?.onAfterPurge?.()
      if (!this.builtins.has(pluginId)) {
        const prefix = `${pluginId}:`
        for (const k of [...this.toolHandlers.keys()]) {
          if (k.startsWith(prefix)) this.toolHandlers.delete(k)
        }
        this.webAssetsDirs.delete(pluginId)
      }
    }
    this.emitLifecycle({ pluginId, action: 'uninstalled' })
    await this.outbox?.drainMatchingConsumers('plugin.disabled').catch(() => undefined)

    return {
      ok: true,
      pluginId,
      mode,
      dataState: nextDataState,
      purgedSnapshots,
      purgedOverrides,
    }
  }

  /** Gracefully detach active builtin hooks and stop running sidecars during Core shutdown. */
  async stop(): Promise<void> {
    for (const [pluginId, reg] of this.builtins.entries()) {
      if (this.isEnabled(pluginId)) {
        try { await reg.onBeforeDisable?.() } catch { /* best effort */ }
        try { await reg.onAfterDisable?.() } catch { /* best effort */ }
      }
    }
    await this.sidecars?.stopAll?.().catch(() => undefined)
  }

  async updateConfig(pluginId: string, patch: Record<string, unknown>): Promise<InstalledPluginRecord> {
    const existing = this.records.get(pluginId)
    if (!existing) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    if (existing.dataState === 'purged') {
      throw new ProtocolError('E_CONFLICT', `cannot update config for purged plugin "${pluginId}"`, { pluginId })
    }
    const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])
    const assertSafeConfig = (val: unknown, depth = 0): void => {
      if (depth > 16) {
        throw new ProtocolError('E_VALIDATION', 'plugin config exceeds maximum nesting depth (16)')
      }
      if (!val || typeof val !== 'object') return
      if (Array.isArray(val)) {
        for (const item of val) assertSafeConfig(item, depth + 1)
        return
      }
      for (const k of Object.keys(val as Record<string, unknown>)) {
        if (forbiddenKeys.has(k)) {
          throw new ProtocolError('E_FORBIDDEN', `forbidden plugin config key "${k}"`)
        }
        assertSafeConfig((val as Record<string, unknown>)[k], depth + 1)
      }
    }
    assertSafeConfig(patch)
    const now = this.now()
    const merged: Record<string, unknown> = { ...existing.config }
    for (const [k, v] of Object.entries(patch)) {
      if (forbiddenKeys.has(k)) continue
      merged[k] = v
    }
    const serialized = JSON.stringify(merged)
    if (Buffer.byteLength(serialized, 'utf8') > 64 * 1024) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'plugin config exceeds 64 KiB limit')
    }
    const row = (await this.db.query<InstalledPluginRow>(
      `UPDATE installed_plugins
          SET config_json = $2::jsonb,
              updated_at = $3
        WHERE plugin_id = $1
        RETURNING *`,
      [pluginId, serialized, now],
    )).rows[0]!
    const rec = rowToRecord(row, this.builtins.has(pluginId))
    this.records.set(pluginId, rec)
    return rec
  }

  /** Collect active Bot templates across all enabled plugins with kernel-derived security floors applied. */
  listActiveBotTemplates(): ActiveBotTemplateEntry[] {
    const out: ActiveBotTemplateEntry[] = []
    for (const rec of this.records.values()) {
      if (!rec.enabled) continue
      for (const tpl of rec.manifest.contributes?.botTemplates ?? []) {
        const floor = deriveBotTemplateSecurityFloor(tpl, rec.manifest.permissions ?? [], {
          hasUntrustedInput: hasUntrustedContextProvider(rec.manifest),
        })
        out.push({
          templateId: `${rec.pluginId}:${tpl.key}`,
          pluginId: rec.pluginId,
          slug: rec.slug,
          trustTier: rec.trustTier,
          template: tpl,
          enforcedNativeToolPolicy: floor.nativeToolPolicy,
          enforcedAllowExternalMcpRelay: floor.allowExternalMcpRelay,
        })
      }
    }
    return out
  }

  getActiveBotTemplate(templateId: string): ActiveBotTemplateEntry | undefined {
    return this.listActiveBotTemplates().find((t) => t.templateId === templateId)
  }

  /** Collect all enabled plugins' prompt contributions for the Core Slotted Prompt Compiler. */
  listActivePromptContributions(): Array<{
    pluginId: string
    slug: string
    trustTier: PluginTrustTier
    contribution: PluginPromptContribution
  }> {
    const out: Array<{
      pluginId: string
      slug: string
      trustTier: PluginTrustTier
      contribution: PluginPromptContribution
    }> = []
    for (const rec of this.records.values()) {
      if (!rec.enabled) continue
      for (const p of rec.manifest.contributes?.prompts ?? []) {
        out.push({
          pluginId: rec.pluginId,
          slug: rec.slug,
          trustTier: rec.trustTier,
          contribution: p,
        })
      }
    }
    return out
  }

  /** Collect all enabled plugins' third-party / gateway tool declarations (excluding officialAlias-only tools). */
  listActiveGatewayTools(): Array<{
    pluginId: string
    slug: string
    trustTier: PluginTrustTier
    runtimeKind: BackendRuntimeKind
    tool: PluginToolContribution
  }> {
    const out: Array<{
      pluginId: string
      slug: string
      trustTier: PluginTrustTier
      runtimeKind: BackendRuntimeKind
      tool: PluginToolContribution
    }> = []
    for (const rec of this.records.values()) {
      if (!rec.enabled) continue
      for (const tool of rec.manifest.contributes?.tools ?? []) {
        if (rec.trustTier === 'official' && tool.officialAlias) continue
        out.push({
          pluginId: rec.pluginId,
          slug: rec.slug,
          trustTier: rec.trustTier,
          runtimeKind: rec.runtimeKind,
          tool,
        })
      }
    }
    return out
  }

  /** Aggregate UI contributions for enabled plugins + disabled plugin IDs for frontend open base. */
  getUiManifestSnapshot(): {
    enabledPluginIds: string[]
    disabledPluginIds: string[]
    navItems: Array<{ pluginId: string; id: string; label: { zh: string; en: string } | string; icon: string; route: string; officialRouteAlias?: string; placement: string; order: number; sdui?: SduiViewSpec; view?: PluginViewRef }>
    workspaceViewers: Array<WorkspaceViewerContribution & { pluginId: string; slug: string; trustTier: PluginTrustTier }>
    linkSchemes: Array<LinkSchemeContribution & { pluginId: string; slug: string; trustTier: PluginTrustTier }>
    settingsSections: Array<{ pluginId: string; id: string; group: string; title: { zh: string; en: string } | string; icon: string; mode: string; sdui?: SduiViewSpec }>
    inspectorTabs: Array<{ pluginId: string; slug: string; trustTier: PluginTrustTier; id: string; title: { zh: string; en: string } | string; icon: string; order: number; replacesCoreTab?: ReplacesCoreTab; when?: Record<string, unknown>; keepMounted?: boolean; sdui?: SduiViewSpec; view?: PluginViewRef }>
    draftSessionOptions: Array<SduiDraftSessionOption & { pluginId: string }>
    starterPrompts: Array<StarterPromptContribution & { pluginId: string }>
    homeWidgets: Array<{ pluginId: string; id: string; title: { zh: string; en: string } | string; defaultSize: string; sdui?: SduiViewSpec }>
    pluginRuntimeWeb: Record<string, { slug: string; trustTier: PluginTrustTier; tier: string; hasWebAssets: boolean }>
  } {
    const enabledPluginIds: string[] = []
    const disabledPluginIds: string[] = []
    const navItems: Array<{ pluginId: string; id: string; label: { zh: string; en: string } | string; icon: string; route: string; officialRouteAlias?: string; placement: string; order: number; sdui?: SduiViewSpec; view?: PluginViewRef }> = []
    const workspaceViewers: Array<WorkspaceViewerContribution & { pluginId: string; slug: string; trustTier: PluginTrustTier }> = []
    const linkSchemes: Array<LinkSchemeContribution & { pluginId: string; slug: string; trustTier: PluginTrustTier }> = []
    const settingsSections: Array<{ pluginId: string; id: string; group: string; title: { zh: string; en: string } | string; icon: string; mode: string; sdui?: SduiViewSpec }> = []
    const inspectorTabs: Array<{ pluginId: string; slug: string; trustTier: PluginTrustTier; id: string; title: { zh: string; en: string } | string; icon: string; order: number; replacesCoreTab?: ReplacesCoreTab; when?: Record<string, unknown>; keepMounted?: boolean; sdui?: SduiViewSpec; view?: PluginViewRef }> = []
    const draftSessionOptions: Array<SduiDraftSessionOption & { pluginId: string }> = []
    const starterPrompts: Array<StarterPromptContribution & { pluginId: string }> = []
    const homeWidgets: Array<{ pluginId: string; id: string; title: { zh: string; en: string } | string; defaultSize: string; sdui?: SduiViewSpec }> = []
    const pluginRuntimeWeb: Record<string, { slug: string; trustTier: PluginTrustTier; tier: string; hasWebAssets: boolean }> = {}

    for (const rec of this.listPlugins({ includeUninstalled: true })) {
      if (rec.enabled) {
        enabledPluginIds.push(rec.pluginId)
        if (rec.manifest.runtime?.web) {
          pluginRuntimeWeb[rec.pluginId] = {
            slug: rec.slug,
            trustTier: rec.trustTier,
            tier: rec.manifest.runtime.web.tier,
            hasWebAssets: this.webAssetsDirs.has(rec.pluginId),
          }
        }
        for (const nav of rec.manifest.contributes?.ui?.navItems ?? []) {
          navItems.push({ pluginId: rec.pluginId, ...nav })
        }
        for (const viewer of rec.manifest.contributes?.ui?.workspaceViewers ?? []) {
          workspaceViewers.push({
            pluginId: rec.pluginId,
            slug: rec.slug,
            trustTier: rec.trustTier,
            ...viewer,
          })
        }
        for (const ls of rec.manifest.contributes?.ui?.linkSchemes ?? []) {
          linkSchemes.push({
            pluginId: rec.pluginId,
            slug: rec.slug,
            trustTier: rec.trustTier,
            ...ls,
          })
        }
        for (const s of rec.manifest.contributes?.ui?.settingsSections ?? []) {
          settingsSections.push({ pluginId: rec.pluginId, ...s })
        }
        for (const tab of rec.manifest.contributes?.ui?.inspectorTabs ?? []) {
          inspectorTabs.push({
            pluginId: rec.pluginId,
            slug: rec.slug,
            trustTier: rec.trustTier,
            id: tab.id,
            title: tab.title,
            icon: tab.icon,
            order: tab.order,
            ...(tab.replacesCoreTab ? { replacesCoreTab: tab.replacesCoreTab } : {}),
            ...(tab.when ? { when: tab.when as Record<string, unknown> } : {}),
            ...(tab.keepMounted !== undefined ? { keepMounted: tab.keepMounted } : {}),
            ...(tab.sdui ? { sdui: tab.sdui } : {}),
            ...(tab.view ? { view: tab.view } : {}),
          })
        }
        for (const opt of rec.manifest.contributes?.ui?.draftSessionOptions ?? []) {
          draftSessionOptions.push({ pluginId: rec.pluginId, ...opt })
        }
        for (const sp of rec.manifest.contributes?.ui?.starterPrompts ?? []) {
          starterPrompts.push({ pluginId: rec.pluginId, ...sp })
        }
        for (const w of rec.manifest.contributes?.ui?.homeWidgets ?? []) {
          homeWidgets.push({
            pluginId: rec.pluginId,
            id: w.id,
            title: w.title,
            defaultSize: w.defaultSize,
            ...(w.sdui ? { sdui: w.sdui } : {}),
          })
        }
      } else {
        disabledPluginIds.push(rec.pluginId)
      }
    }
    navItems.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    inspectorTabs.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    starterPrompts.sort((a, b) => (a.order ?? 50) - (b.order ?? 50) || a.id.localeCompare(b.id))
    return {
      enabledPluginIds,
      disabledPluginIds,
      navItems,
      workspaceViewers,
      linkSchemes,
      settingsSections,
      inspectorTabs,
      draftSessionOptions,
      starterPrompts,
      homeWidgets,
      pluginRuntimeWeb,
    }
  }
}
