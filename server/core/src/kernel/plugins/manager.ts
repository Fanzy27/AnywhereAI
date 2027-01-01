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
  type BuiltinPluginScheduledJobHandler,
  type BuiltinPluginSessionBeforeOpenHandler,
  type CapabilityMethodHandler,
  type InstalledPluginRecord,
  type PluginBotTemplateContribution,
  type PluginDataState,
  type PluginManifest,
  type PluginPromptContribution,
  type PluginToolContribution,
  type PluginToolHandler,
  type PluginTrustTier,
  type WidgetSummaryCard,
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
  onSessionBeforeOpen?: BuiltinPluginSessionBeforeOpenHandler | undefined
  scheduledJobHandlers?: Record<string, BuiltinPluginScheduledJobHandler> | undefined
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

/**
 * Centralized helper for kernel subsystems that only hold a `Db` handle (no `PluginManager`)
 * to check whether one or more plugins are active (defaulting to true when unbootstrapped).
 */
export async function queryActivePluginsMap(
  db: Db,
  pluginIds: readonly string[],
  plugins?: PluginManager | undefined,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>()
  if (plugins) {
    for (const id of pluginIds) result.set(id, plugins.isActiveOrUnbootstrapped(id))
    return result
  }
  const rows = (await db.query<{ plugin_id: string; enabled: boolean; data_state: string }>(
    `SELECT plugin_id, enabled, data_state FROM installed_plugins WHERE plugin_id = ANY($1::text[])`,
    [pluginIds],
  ).catch(() => ({ rows: [] as Array<{ plugin_id: string; enabled: boolean; data_state: string }> }))).rows
  const byId = new Map(rows.map((r) => [r.plugin_id, r]))
  for (const id of pluginIds) {
    const row = byId.get(id)
    result.set(id, !row || (row.enabled === true && row.data_state === 'active'))
  }
  return result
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
  /** In-process `session.beforeOpen` handlers keyed by `pluginId`. */
  private readonly sessionBeforeOpenHandlers = new Map<string, BuiltinPluginSessionBeforeOpenHandler>()
  /** In-process scheduled job handlers keyed by `${pluginId}:${method}`. */
  private readonly scheduledJobHandlers = new Map<string, BuiltinPluginScheduledJobHandler>()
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
      hasConsumePermission: (callerPluginId, capabilityId) => {
        const rec = this.records.get(callerPluginId)
        if (!rec) return false
        if (rec.trustTier === 'official') return true
        if ((rec.manifest.capabilities?.provides ?? []).some((p) => p.id === capabilityId)) return true
        if ((rec.manifest.capabilities?.requires ?? []).some((r) => r.capability === capabilityId)) return true
        if ((rec.manifest.capabilities?.optional ?? []).some((o) => o.capability === capabilityId)) return true
        return (rec.manifest.permissions ?? []).some(
          (p) => typeof p === 'object' && p !== null && p.kind === 'capability:consume' && p.capability === capabilityId,
        )
      },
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
    if (reg.onSessionBeforeOpen) {
      this.sessionBeforeOpenHandlers.set(id, reg.onSessionBeforeOpen)
    }
    if (reg.scheduledJobHandlers) {
      for (const [method, handler] of Object.entries(reg.scheduledJobHandlers)) {
        this.scheduledJobHandlers.set(`${id}:${method}`, handler)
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

  private registerSidecarDeclarativeProviders(rec: InstalledPluginRecord): void {
    if (this.builtins.has(rec.pluginId) || rec.runtimeKind !== 'out-of-proc-sidecar') return
    // Re-sync sidecar-provided capabilities -> CapabilityRegistry
    this.capabilities.unregisterPlugin(rec.pluginId)
    for (const cap of rec.manifest.capabilities?.provides ?? []) {
      const handlers: Record<string, CapabilityMethodHandler> = {}
      for (const method of cap.methods) {
        handlers[method] = async (payload, verifiedCtx) => {
          if (!this.sidecars) {
            throw new ProtocolError('E_PLUGIN_HOST_OFFLINE', `sidecar host is unavailable for "${rec.pluginId}"`)
          }
          return this.sidecars.callMethod(rec.pluginId, 'capabilities/invoke', {
            capabilityId: cap.id,
            method,
            payload,
            _verifiedContext: {
              callerActor: verifiedCtx.callerActor,
              ...(verifiedCtx.sessionId ? { sessionId: verifiedCtx.sessionId } : {}),
              ...(verifiedCtx.sessionPrivacy ? { sessionPrivacy: verifiedCtx.sessionPrivacy } : {}),
              ...(verifiedCtx.humanDecisionId ? { humanDecisionId: verifiedCtx.humanDecisionId } : {}),
              ...(verifiedCtx.taintLevel ? { taintLevel: verifiedCtx.taintLevel } : {}),
            },
          })
        }
      }
      this.capabilities.register(rec.pluginId, cap, handlers)
    }

    // Re-sync sidecar-provided mobileWidgets -> WidgetSummaryService
    this.widgets.unregisterPlugin(rec.pluginId)
    for (const mw of rec.manifest.contributes?.ui?.mobileWidgets ?? []) {
      const widgetId = mw.widgetId
      const summaryMethod = mw.summaryMethod
      this.widgets.registerProvider({
        widgetId,
        pluginId: rec.pluginId,
        title: mw.title,
        fetchCards: async ({ limit, includePrivate }) => {
          if (!this.sidecars) return []
          const raw = await this.sidecars.callMethod(rec.pluginId, 'widget.summary', {
            widgetId,
            summaryMethod,
            limit,
            includePrivate,
          })
          const list = Array.isArray(raw)
            ? raw
            : (raw && typeof raw === 'object' && Array.isArray((raw as { cards?: unknown }).cards)
                ? ((raw as { cards: unknown[] }).cards)
                : [])
          const sanitized: WidgetSummaryCard[] = []
          for (const item of list.slice(0, limit)) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue
            const c = item as Record<string, unknown>
            const id = typeof c['id'] === 'string' && c['id'].trim() ? c['id'].trim().slice(0, 120) : ''
            const title = typeof c['title'] === 'string' && c['title'].trim() ? c['title'].trim().slice(0, 200) : ''
            if (!id || !title) continue
            const rawLink = typeof c['deepLink'] === 'string' ? c['deepLink'].trim() : ''
            const deepLink = rawLink.startsWith('#/') && !/[\x00-\x1f\x7f]/.test(rawLink) ? rawLink.slice(0, 300) : `#/p/${rec.slug}`
            const sens = c['sensitivity'] === 'private' || c['sensitivity'] === 'sealed' ? c['sensitivity'] : 'public'
            const rawBadge = c['badge'] && typeof c['badge'] === 'object' ? (c['badge'] as Record<string, unknown>) : null
            const tone = rawBadge && (rawBadge['tone'] === 'info' || rawBadge['tone'] === 'warn' || rawBadge['tone'] === 'alert')
              ? rawBadge['tone']
              : 'neutral'
            sanitized.push({
              id,
              title,
              ...(typeof c['subtitle'] === 'string' && c['subtitle'].trim() ? { subtitle: c['subtitle'].trim().slice(0, 240) } : {}),
              ...(rawBadge && typeof rawBadge['text'] === 'string' && rawBadge['text'].trim()
                ? { badge: { text: rawBadge['text'].trim().slice(0, 48), tone } }
                : {}),
              ...(typeof c['timestamp'] === 'number' && Number.isFinite(c['timestamp']) ? { timestamp: c['timestamp'] } : {}),
              sensitivity: sens,
              deepLink,
            })
          }
          return sanitized
        },
      })
    }
  }

  /** Register or update an in-process tool handler (useful for Tier 0 plugins & Phase 1 tests). */
  registerToolHandler(pluginId: string, toolName: string, handler: PluginToolHandler): void {
    this.toolHandlers.set(`${pluginId}:${toolName}`, handler)
  }

  getToolHandler(pluginId: string, toolName: string): PluginToolHandler | undefined {
    return this.toolHandlers.get(`${pluginId}:${toolName}`)
  }

  registerSessionBeforeOpenHandler(pluginId: string, handler: BuiltinPluginSessionBeforeOpenHandler): void {
    this.sessionBeforeOpenHandlers.set(pluginId, handler)
  }

  getSessionBeforeOpenHandler(pluginId: string): BuiltinPluginSessionBeforeOpenHandler | undefined {
    return this.sessionBeforeOpenHandlers.get(pluginId)
  }

  registerScheduledJobHandler(pluginId: string, method: string, handler: BuiltinPluginScheduledJobHandler): void {
    this.scheduledJobHandlers.set(`${pluginId}:${method}`, handler)
  }

  getScheduledJobHandler(pluginId: string, method: string): BuiltinPluginScheduledJobHandler | undefined {
    return this.scheduledJobHandlers.get(`${pluginId}:${method}`)
  }

  setPluginWebAssetsDir(pluginId: string, absDir: string): void {
    this.webAssetsDirs.set(pluginId, absDir)
  }

  getPluginWebAssetsDir(pluginId: string): string | undefined {
    return this.webAssetsDirs.get(pluginId)
  }

  /**
   * Refresh the persisted & in-memory manifest of an already-installed bundled featured plugin
   * across app upgrades (e.g. tool slimming or neutral plugin rename), strictly preserving user
   * `enabled`, `config_json`, `data_state`, `trust_tier`, and `installed_at`, and retiring stale
   * active `session_tool_epochs` when the declared tool surface changed.
   */
  async refreshInstalledManifest(pluginId: string, manifest: PluginManifest): Promise<InstalledPluginRecord | null> {
    const existing = this.records.get(pluginId)
    if (!existing || existing.builtin || existing.dataState === 'purged') return null
    const sanitizedManifest: PluginManifest = {
      ...manifest,
      ...(manifest.distribution && typeof manifest.distribution === 'object'
        ? { distribution: { ...manifest.distribution, builtin: false } }
        : {}),
    }
    if (sanitizedManifest.id !== pluginId) return null
    validatePluginManifest(sanitizedManifest, existing.trustTier, { ...(this.hostVersion ? { hostVersion: this.hostVersion } : {}) })
    for (const other of this.records.values()) {
      if (other.slug === sanitizedManifest.slug && other.pluginId !== pluginId) return null
    }
    const prevToolsJson = JSON.stringify(existing.manifest.contributes?.tools ?? [])
    const nextToolsJson = JSON.stringify(sanitizedManifest.contributes?.tools ?? [])
    const runtimeKind: BackendRuntimeKind = sanitizedManifest.runtime.core?.kind ?? existing.runtimeKind
    const now = this.now()
    const upd = await this.db.query<InstalledPluginRow>(
      `UPDATE installed_plugins
          SET slug = $2,
              version = $3,
              runtime_kind = $4,
              manifest_json = $5::jsonb,
              updated_at = $6
        WHERE plugin_id = $1
        RETURNING *`,
      [pluginId, sanitizedManifest.slug, sanitizedManifest.version, runtimeKind, JSON.stringify(sanitizedManifest), now],
    )
    const row = upd.rows[0]
    if (!row) return null
    const nextRec = rowToRecord(row, false)
    this.records.set(pluginId, nextRec)
    if (nextRec.installed) {
      this.registerSidecarDeclarativeProviders(nextRec)
    }
    if (prevToolsJson !== nextToolsJson) {
      await this.db.query(
        `UPDATE session_tool_epochs
            SET active = FALSE
          WHERE active = TRUE
            AND (
              direct_plugin_tools_json::text LIKE $1
              OR folded_readonly_tools_json::text LIKE $1
            )`,
        [`%"${pluginId}"%`],
      ).catch(() => undefined)
    }
    return nextRec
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
      if (rec.installed) {
        this.registerSidecarDeclarativeProviders(rec)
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
    this.assertNoDependencyCycle(effectiveManifest.id, effectiveManifest)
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

    // Clear stale in-proc handlers from an earlier install/version before re-registering new handlers.
    const handlerPrefix = `${rec.pluginId}:`
    if (input.toolHandlers !== undefined || !builtinReg) {
      for (const k of [...this.toolHandlers.keys()]) {
        if (k.startsWith(handlerPrefix)) this.toolHandlers.delete(k)
      }
    }
    if (input.onSessionBeforeOpen !== undefined || !builtinReg) {
      this.sessionBeforeOpenHandlers.delete(rec.pluginId)
    }
    if (input.scheduledJobHandlers !== undefined || !builtinReg) {
      for (const k of [...this.scheduledJobHandlers.keys()]) {
        if (k.startsWith(handlerPrefix)) this.scheduledJobHandlers.delete(k)
      }
    }

    if (input.toolHandlers) {
      for (const [toolName, handler] of Object.entries(input.toolHandlers)) {
        this.toolHandlers.set(`${rec.pluginId}:${toolName}`, handler)
      }
    }
    if (input.onSessionBeforeOpen) {
      this.sessionBeforeOpenHandlers.set(rec.pluginId, input.onSessionBeforeOpen)
    }
    if (input.scheduledJobHandlers) {
      for (const [method, handler] of Object.entries(input.scheduledJobHandlers)) {
        this.scheduledJobHandlers.set(`${rec.pluginId}:${method}`, handler)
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
    } else {
      this.registerSidecarDeclarativeProviders(rec)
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
    this.sidecars?.broadcastCapabilitiesUpdated(this.capabilities.listActive().map((c) => c.capabilityId))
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

  /**
   * Detect cycles in the active/installed plugin dependency graph (`dependencies.required` + hard
   * capability requirements) if `candidatePluginId` is added/updated with `candidateManifest`.
   * Throws `409 E_CONFLICT` with `details.reason = 'dependency_cycle'`.
   */
  assertNoDependencyCycle(
    candidatePluginId: string,
    candidateManifest: PluginManifest,
    extraNodes?: ReadonlyMap<string, PluginManifest>,
  ): void {
    const manifests = new Map<string, PluginManifest>()
    for (const rec of this.records.values()) {
      if (rec.installed) manifests.set(rec.pluginId, rec.manifest)
    }
    if (extraNodes) {
      for (const [id, m] of extraNodes.entries()) manifests.set(id, m)
    }
    manifests.set(candidatePluginId, candidateManifest)

    const capProviders = new Map<string, string[]>()
    for (const [pid, m] of manifests.entries()) {
      for (const cap of m.capabilities?.provides ?? []) {
        const list = capProviders.get(cap.id) ?? []
        if (!list.includes(pid)) list.push(pid)
        capProviders.set(cap.id, list)
      }
    }

    const depsOf = (pid: string): string[] => {
      const m = manifests.get(pid)
      if (!m) return []
      const out = new Set<string>()
      for (const dep of m.dependencies?.required ?? []) {
        if (manifests.has(dep)) out.add(dep)
      }
      for (const capReq of m.capabilities?.requires ?? []) {
        if (capReq.preferredProvider && capReq.preferredProvider !== pid && manifests.has(capReq.preferredProvider)) {
          out.add(capReq.preferredProvider)
          continue
        }
        const provs = (capProviders.get(capReq.capability) ?? []).filter((p) => p !== pid)
        if (provs.length === 1) out.add(provs[0]!)
      }
      return [...out]
    }

    // 0 = unvisited, 1 = visiting (on stack), 2 = done
    const color = new Map<string, 0 | 1 | 2>()
    const stack: string[] = []
    const dfs = (u: string): void => {
      color.set(u, 1)
      stack.push(u)
      for (const v of depsOf(u)) {
        const c = color.get(v) ?? 0
        if (c === 1) {
          const idx = stack.indexOf(v)
          const cycle = idx >= 0 ? [...stack.slice(idx), v] : [u, v]
          if (cycle.includes(candidatePluginId)) {
            throw new ProtocolError(
              'E_CONFLICT',
              `dependency cycle detected involving plugin "${candidatePluginId}": ${cycle.join(' -> ')}`,
              { reason: 'dependency_cycle', pluginId: candidatePluginId, cycle },
            )
          }
          continue
        }
        if (c === 0) dfs(v)
      }
      stack.pop()
      color.set(u, 2)
    }

    // Start from candidatePluginId first so direct cycles are reported starting there, then scan all nodes
    // so indirect cycles where another installed plugin depends on candidatePluginId are also caught.
    dfs(candidatePluginId)
    for (const pid of manifests.keys()) {
      if ((color.get(pid) ?? 0) === 0) dfs(pid)
    }
  }

  private async validateSinglePluginEnableable(pluginId: string): Promise<InstalledPluginRecord> {
    const existing = this.records.get(pluginId)
    if (!existing) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    if (existing.dataState === 'purged') {
      throw new ProtocolError(
        'E_CONFLICT',
        `cannot enable purged plugin "${pluginId}"; reinstall it first`,
        { reason: 'plugin_purged', pluginId },
      )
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
    return existing
  }

  private async commitEnableSingle(pluginId: string): Promise<InstalledPluginRecord> {
    const existing = this.records.get(pluginId)
    if (!existing) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    if (existing.enabled && existing.installed && existing.dataState === 'active') {
      return existing
    }
    const builtinReg = this.builtins.get(pluginId)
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
    if (!builtinReg && rec.runtimeKind === 'out-of-proc-sidecar') {
      this.registerSidecarDeclarativeProviders(rec)
      await this.sidecars?.notifyLifecycle(pluginId, 'enable').catch(() => undefined)
    }
    this.emitLifecycle({ pluginId, action: 'enabled' })
    await this.outbox?.drainMatchingConsumers('plugin.enabled').catch(() => undefined)
    return rec
  }

  async enable(pluginId: string, opts: { enableDependencies?: boolean } = {}): Promise<InstalledPluginRecord> {
    const existing = await this.validateSinglePluginEnableable(pluginId)
    this.assertNoDependencyCycle(pluginId, existing.manifest)

    const directRequired = existing.manifest.dependencies?.required ?? []
    if (opts.enableDependencies === true) {
      // Resolve full recursive topological closure & validate every missing dependency before mutating state
      const ordered: string[] = []
      const visiting = new Set<string>()
      const visited = new Set<string>()
      const uninstalled: string[] = []
      const visit = (id: string): void => {
        if (visiting.has(id)) {
          throw new ProtocolError(
            'E_CONFLICT',
            `dependency cycle detected involving plugin "${id}"`,
            { reason: 'dependency_cycle', pluginId: id, cycle: [...visiting, id] },
          )
        }
        if (visited.has(id)) return
        visiting.add(id)
        const rec = this.records.get(id)
        if (!rec || rec.dataState === 'purged') {
          uninstalled.push(id)
        } else {
          for (const dep of rec.manifest.dependencies?.required ?? []) visit(dep)
        }
        visiting.delete(id)
        visited.add(id)
        if (id !== pluginId) ordered.push(id)
      }
      for (const depId of directRequired) visit(depId)

      const missing = ordered.filter((id) => !this.isEnabled(id))
      if (uninstalled.length > 0) {
        throw new ProtocolError(
          'E_CONFLICT',
          `plugin "${pluginId}" requires uninstalled or purged plugin(s): ${uninstalled.join(', ')}`,
          {
            reason: 'missing_required_dependencies',
            pluginId,
            missingDependencies: [...new Set([...missing, ...uninstalled])],
            uninstalledDependencies: [...new Set(uninstalled)],
          },
        )
      }
      for (const depId of missing) {
        const depRec = await this.validateSinglePluginEnableable(depId)
        this.assertNoDependencyCycle(depId, depRec.manifest)
      }
      for (const depId of missing) {
        await this.commitEnableSingle(depId)
      }
    } else if (directRequired.length > 0) {
      const missing = directRequired.filter((depId) => !this.isEnabled(depId))
      if (missing.length > 0) {
        const uninstalled = missing.filter((depId) => {
          const r = this.records.get(depId)
          return !r || r.dataState === 'purged'
        })
        throw new ProtocolError(
          'E_CONFLICT',
          `plugin "${pluginId}" requires enabled plugin(s): ${missing.join(', ')}`,
          {
            reason: 'missing_required_dependencies',
            pluginId,
            missingDependencies: missing,
            ...(uninstalled.length > 0 ? { uninstalledDependencies: uninstalled } : {}),
          },
        )
      }
    }

    if (existing.enabled && existing.installed && existing.dataState === 'active') {
      return existing
    }
    return this.commitEnableSingle(pluginId)
  }

  /** List currently enabled plugins that hard-require `pluginId` (explicit `dependencies.required` or sole capability provider). */
  getActiveDependents(pluginId: string): Array<{ pluginId: string; displayName: { zh: string; en: string } | string }> {
    const target = this.records.get(pluginId)
    const providedCaps = new Set((target?.manifest.capabilities?.provides ?? []).map((c) => c.id))
    const out: Array<{ pluginId: string; displayName: { zh: string; en: string } | string }> = []
    for (const rec of this.records.values()) {
      if (!rec.installed || !rec.enabled || rec.pluginId === pluginId) continue
      const explicitReq = rec.manifest.dependencies?.required ?? []
      let depends = explicitReq.includes(pluginId)
      if (!depends && providedCaps.size > 0) {
        for (const capReq of rec.manifest.capabilities?.requires ?? []) {
          if (!providedCaps.has(capReq.capability)) continue
          // Only treat as hard dependent if no OTHER currently enabled plugin provides the same capability
          const hasAlternate = [...this.records.values()].some(
            (other) =>
              other.installed
              && other.enabled
              && other.pluginId !== pluginId
              && (other.manifest.capabilities?.provides ?? []).some((c) => c.id === capReq.capability),
          )
          if (!hasAlternate) {
            depends = true
            break
          }
        }
      }
      if (depends) {
        out.push({ pluginId: rec.pluginId, displayName: rec.manifest.displayName })
      }
    }
    return out
  }

  async disable(pluginId: string, opts: { cascade?: boolean } = {}): Promise<InstalledPluginRecord> {
    return this.disableInternal(pluginId, opts, new Set<string>())
  }

  private async disableInternal(
    pluginId: string,
    opts: { cascade?: boolean },
    visiting: Set<string>,
  ): Promise<InstalledPluginRecord> {
    const existing = this.records.get(pluginId)
    if (!existing) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    if (visiting.has(pluginId)) {
      return existing
    }
    visiting.add(pluginId)
    const dependents = this.getActiveDependents(pluginId).filter((d) => !visiting.has(d.pluginId))
    if (dependents.length > 0) {
      if (opts.cascade !== true) {
        throw new ProtocolError(
          'E_CONFLICT',
          `plugin "${pluginId}" is required by active plugin(s): ${dependents.map((d) => d.pluginId).join(', ')}`,
          {
            reason: 'plugin_has_dependents',
            pluginId,
            dependents: dependents.map((d) => d.pluginId),
          },
        )
      }
      for (const dep of dependents) {
        await this.disableInternal(dep.pluginId, { cascade: true }, visiting)
      }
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
      // Security & lifecycle (R2 P1-5 / P2-1): revoke active executor tokens for non-builtin plugin template Bots on disable
      // without bare `.catch()` inside `db.tx()` (avoids PG `25P02` aborted transaction errors).
      if (!builtinReg) {
        const escapedPrefix = `${pluginId.replace(/[\\%_]/g, (m) => `\\${m}`)}:%`
        const tplBotIds = (await tx.query<{ id: string }>(
          `SELECT id FROM bots WHERE template_id LIKE $1 ESCAPE '\\' AND status <> 'deleted'`,
          [escapedPrefix],
        )).rows.map((r) => r.id)
        if (tplBotIds.length > 0) {
          await tx.query(
            `UPDATE device_tokens SET revoked_at = $2, revoked_reason = 'plugin_disabled'
              WHERE agent_id = ANY($1::text[]) AND revoked_at IS NULL`,
            [tplBotIds, now],
          )
        }
      }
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
      await this.sidecars?.notifyLifecycle(pluginId, 'disable').catch(() => undefined)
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
  async uninstall(pluginId: string, opts: { mode: 'keep_data' | 'purge'; cascade?: boolean }): Promise<UninstallPluginResult> {
    const existing = this.records.get(pluginId)
    if (!existing) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    const dependents = this.getActiveDependents(pluginId)
    if (dependents.length > 0) {
      if (opts.cascade !== true) {
        throw new ProtocolError(
          'E_CONFLICT',
          `plugin "${pluginId}" is required by active plugin(s): ${dependents.map((d) => d.pluginId).join(', ')}`,
          {
            reason: 'plugin_has_dependents',
            pluginId,
            dependents: dependents.map((d) => d.pluginId),
          },
        )
      }
      const visiting = new Set<string>([pluginId])
      for (const dep of dependents) {
        await this.disableInternal(dep.pluginId, { cascade: true }, visiting)
      }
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
      // Security & lifecycle (R2 P1-2 / P2-1): revoke active tokens for non-builtin template Bots on BOTH
      // `keep_data` AND `purge` uninstalls; clean orphaned Bots/bindings/policies on `purge`.
      if (!builtinReg) {
        const escapedPrefix = `${pluginId.replace(/[\\%_]/g, (m) => `\\${m}`)}:%`
        const tplBotIds = (await tx.query<{ id: string }>(
          `SELECT id FROM bots WHERE template_id LIKE $1 ESCAPE '\\'`,
          [escapedPrefix],
        )).rows.map((r) => r.id)
        if (tplBotIds.length > 0) {
          await tx.query(
            `UPDATE device_tokens SET revoked_at = $2, revoked_reason = $3
              WHERE agent_id = ANY($1::text[]) AND revoked_at IS NULL`,
            [tplBotIds, now, mode === 'purge' ? 'plugin_uninstalled_purge' : 'plugin_uninstalled'],
          )
          if (mode === 'purge') {
            await tx.query(
              `UPDATE bots SET status = 'deleted', deleted_at = COALESCE(deleted_at, $2), updated_at = $2 WHERE id = ANY($1::text[])`,
              [tplBotIds, now],
            )
            await tx.query(`DELETE FROM project_bot_bindings WHERE bot_id = ANY($1::text[])`, [tplBotIds])
            await tx.query(`DELETE FROM agent_tool_policies WHERE agent_id = ANY($1::text[])`, [tplBotIds])
          }
        }
      }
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
      await this.sidecars?.notifyLifecycle(pluginId, 'disable').catch(() => undefined)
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
        this.sessionBeforeOpenHandlers.delete(pluginId)
        for (const k of [...this.scheduledJobHandlers.keys()]) {
          if (k.startsWith(prefix)) this.scheduledJobHandlers.delete(k)
        }
        this.webAssetsDirs.delete(pluginId)
        this.capabilities.unregisterPlugin(pluginId)
        this.widgets.unregisterPlugin(pluginId)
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

  async updateConfig(
    pluginId: string,
    patch: Record<string, unknown>,
    opts: { skipHook?: boolean } = {},
  ): Promise<InstalledPluginRecord> {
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
    const schemaProps = existing.manifest.settingsSchema?.properties
    if (schemaProps && typeof schemaProps === 'object') {
      for (const [k, v] of Object.entries(patch)) {
        if (forbiddenKeys.has(k)) continue
        const field = schemaProps[k]
        if (!field) continue
        const minBound = typeof field.min === 'number' ? field.min : field.minimum
        const maxBound = typeof field.max === 'number' ? field.max : field.maximum
        if (field.type === 'boolean') {
          if (typeof v !== 'boolean') {
            throw new ProtocolError('E_VALIDATION', `config field "${k}" must be a boolean`, { pluginId, field: k })
          }
        } else if (field.type === 'string') {
          if (typeof v !== 'string') {
            throw new ProtocolError('E_VALIDATION', `config field "${k}" must be a string`, { pluginId, field: k })
          }
          if (field.required && !v.trim()) {
            throw new ProtocolError('E_VALIDATION', `config field "${k}" is required`, { pluginId, field: k })
          }
        } else if (field.type === 'number' || field.type === 'integer') {
          if (typeof v !== 'number' || !Number.isFinite(v)) {
            throw new ProtocolError('E_VALIDATION', `config field "${k}" must be a finite ${field.type}`, { pluginId, field: k })
          }
          if (field.type === 'integer' && !Number.isInteger(v)) {
            throw new ProtocolError('E_VALIDATION', `config field "${k}" must be an integer`, { pluginId, field: k })
          }
          if (typeof minBound === 'number' && v < minBound) {
            throw new ProtocolError('E_VALIDATION', `config field "${k}" must be >= ${minBound}`, { pluginId, field: k, min: minBound })
          }
          if (typeof maxBound === 'number' && v > maxBound) {
            throw new ProtocolError('E_VALIDATION', `config field "${k}" must be <= ${maxBound}`, { pluginId, field: k, max: maxBound })
          }
        } else if (field.type === 'array') {
          if (!Array.isArray(v)) {
            throw new ProtocolError('E_VALIDATION', `config field "${k}" must be an array`, { pluginId, field: k })
          }
        } else if (field.type === 'object') {
          if (!v || typeof v !== 'object' || Array.isArray(v)) {
            throw new ProtocolError('E_VALIDATION', `config field "${k}" must be an object`, { pluginId, field: k })
          }
        }
        if (Array.isArray(field.enum) && field.enum.length > 0) {
          if (field.type === 'array') {
            for (const item of v as unknown[]) {
              if (!field.enum.includes(item as string | number | boolean)) {
                throw new ProtocolError('E_VALIDATION', `config field "${k}" contains invalid option "${String(item)}"`, { pluginId, field: k })
              }
            }
          } else if (!field.enum.includes(v as string | number | boolean)) {
            throw new ProtocolError('E_VALIDATION', `config field "${k}" must be one of the allowed enum options`, { pluginId, field: k })
          }
        }
      }
    }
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
    if (!opts.skipHook) {
      await this.builtins.get(pluginId)?.onConfigUpdated?.(rec.config, patch)
      if (!this.builtins.has(pluginId) && rec.runtimeKind === 'out-of-proc-sidecar' && rec.enabled) {
        await this.sidecars?.notifyConfigUpdated(pluginId, rec.config, patch).catch(() => undefined)
      }
    }
    this.emitLifecycle({ pluginId, action: 'installed' })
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

  /** Aggregate UI contributions for enabled plugins + installed/disabled plugin IDs for frontend open base. */
  getUiManifestSnapshot(): {
    installedPluginIds: string[]
    enabledPluginIds: string[]
    disabledPluginIds: string[]
    navItems: Array<{ pluginId: string; slug: string; trustTier: PluginTrustTier; id: string; label: { zh: string; en: string } | string; icon: string; route: string; officialRouteAlias?: string; placement: string; order: number; sdui?: SduiViewSpec; view?: PluginViewRef }>
    workspaceViewers: Array<WorkspaceViewerContribution & { pluginId: string; slug: string; trustTier: PluginTrustTier }>
    linkSchemes: Array<LinkSchemeContribution & { pluginId: string; slug: string; trustTier: PluginTrustTier }>
    settingsSections: Array<{ pluginId: string; id: string; group: string; title: { zh: string; en: string } | string; icon: string; mode: string; sdui?: SduiViewSpec }>
    quickSettings: Array<{
      pluginId: string
      slug: string
      trustTier: PluginTrustTier
      id: string
      title: { zh: string; en: string } | string
      subtitle?: { zh: string; en: string } | string
      icon: string
      accentColor?: string
      kind: 'tile' | 'row' | 'toggle'
      order: number
      targetSection?: string
      configToggleKey?: string
      toggleValue?: boolean
    }>
    inspectorTabs: Array<{ pluginId: string; slug: string; trustTier: PluginTrustTier; id: string; title: { zh: string; en: string } | string; icon: string; order: number; replacesCoreTab?: ReplacesCoreTab; when?: Record<string, unknown>; keepMounted?: boolean; sdui?: SduiViewSpec; view?: PluginViewRef }>
    draftSessionOptions: Array<SduiDraftSessionOption & { pluginId: string }>
    starterPrompts: Array<StarterPromptContribution & { pluginId: string }>
    homeWidgets: Array<{ pluginId: string; id: string; title: { zh: string; en: string } | string; defaultSize: string; sdui?: SduiViewSpec }>
    pluginRuntimeWeb: Record<string, { slug: string; trustTier: PluginTrustTier; tier: string; hasWebAssets: boolean }>
  } {
    const installedPluginIds: string[] = []
    const enabledPluginIds: string[] = []
    const disabledPluginIds: string[] = []
    const navItems: Array<{ pluginId: string; slug: string; trustTier: PluginTrustTier; id: string; label: { zh: string; en: string } | string; icon: string; route: string; officialRouteAlias?: string; placement: string; order: number; sdui?: SduiViewSpec; view?: PluginViewRef }> = []
    const workspaceViewers: Array<WorkspaceViewerContribution & { pluginId: string; slug: string; trustTier: PluginTrustTier }> = []
    const linkSchemes: Array<LinkSchemeContribution & { pluginId: string; slug: string; trustTier: PluginTrustTier }> = []
    const settingsSections: Array<{ pluginId: string; id: string; group: string; title: { zh: string; en: string } | string; icon: string; mode: string; sdui?: SduiViewSpec }> = []
    const quickSettings: Array<{
      pluginId: string
      slug: string
      trustTier: PluginTrustTier
      id: string
      title: { zh: string; en: string } | string
      subtitle?: { zh: string; en: string } | string
      icon: string
      accentColor?: string
      kind: 'tile' | 'row' | 'toggle'
      order: number
      targetSection?: string
      configToggleKey?: string
      toggleValue?: boolean
    }> = []
    const inspectorTabs: Array<{ pluginId: string; slug: string; trustTier: PluginTrustTier; id: string; title: { zh: string; en: string } | string; icon: string; order: number; replacesCoreTab?: ReplacesCoreTab; when?: Record<string, unknown>; keepMounted?: boolean; sdui?: SduiViewSpec; view?: PluginViewRef }> = []
    const draftSessionOptions: Array<SduiDraftSessionOption & { pluginId: string }> = []
    const starterPrompts: Array<StarterPromptContribution & { pluginId: string }> = []
    const homeWidgets: Array<{ pluginId: string; id: string; title: { zh: string; en: string } | string; defaultSize: string; sdui?: SduiViewSpec }> = []
    const pluginRuntimeWeb: Record<string, { slug: string; trustTier: PluginTrustTier; tier: string; hasWebAssets: boolean }> = {}

    for (const rec of this.listPlugins({ includeUninstalled: true })) {
      if (rec.installed) {
        installedPluginIds.push(rec.pluginId)
      }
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
          navItems.push({ pluginId: rec.pluginId, slug: rec.slug, trustTier: rec.trustTier, ...nav })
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
        for (const qs of rec.manifest.contributes?.ui?.quickSettings ?? []) {
          const toggleKey = qs.configToggleKey
          const rawVal = toggleKey ? rec.config?.[toggleKey] : undefined
          const schemaDefault = toggleKey ? rec.manifest.settingsSchema?.properties?.[toggleKey]?.default : undefined
          const toggleValue = toggleKey ? Boolean(rawVal !== undefined ? rawVal : schemaDefault) : undefined
          quickSettings.push({
            pluginId: rec.pluginId,
            slug: rec.slug,
            trustTier: rec.trustTier,
            id: qs.id,
            title: qs.title,
            ...(qs.subtitle ? { subtitle: qs.subtitle } : {}),
            icon: qs.icon,
            ...(qs.accentColor || rec.manifest.presentation?.accentColor
              ? { accentColor: qs.accentColor ?? rec.manifest.presentation?.accentColor }
              : {}),
            kind: qs.kind,
            order: qs.order ?? 50,
            ...(qs.targetSection ? { targetSection: qs.targetSection } : {}),
            ...(toggleKey ? { configToggleKey: toggleKey } : {}),
            ...(toggleValue !== undefined ? { toggleValue } : {}),
          })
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
    quickSettings.sort((a, b) => a.order - b.order || `${a.pluginId}:${a.id}`.localeCompare(`${b.pluginId}:${b.id}`))
    inspectorTabs.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    starterPrompts.sort((a, b) => (a.order ?? 50) - (b.order ?? 50) || a.id.localeCompare(b.id))
    return {
      installedPluginIds,
      enabledPluginIds,
      disabledPluginIds,
      navItems,
      workspaceViewers,
      linkSchemes,
      settingsSections,
      quickSettings,
      inspectorTabs,
      draftSessionOptions,
      starterPrompts,
      homeWidgets,
      pluginRuntimeWeb,
    }
  }
}
