/**
 * Zero-dependency In-Memory Mock Plugin Host (`createMockPluginHost`) for `@anywhereai/plugin-test-kit`.
 *
 * Lets plugin authors write fast (~5ms), deterministic unit tests covering:
 *  - Manifest + 64-char wire tool name + closed 16-primitive `sdui/v1` validation
 *  - Enable / disable / uninstall (`keep_data` | `purge`) lifecycle
 *  - Tool execution with privacy (`normal` | `private` | `sensitive`) and permission enforcement
 *  - Isolated per-plugin KV / Collections / Blobs storage
 *  - Capability invocation across plugins
 *  - Push context snapshots & call audit inspection
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  MAX_PLUGIN_MIGRATION_BYTES,
  PLUGIN_MIGRATION_FORMAT_VERSION,
  ProtocolError,
  buildMigrationChecksumCanonicalJson,
  sanitizeMigrationValue,
  validateMigrationCounts,
  validatePluginMigrationContract,
  validateSduiViewSpec,
  type PluginMigrationBundle,
  type PluginMigrationImportMode,
} from '@anywhereai/protocol'
import {
  validatePluginManifest,
  type DataSensitivity,
  type DefinedPlugin,
  type PluginRuntimeContext,
  type PluginStorageApi,
  type PluginWidgetSummaryCard,
  type TaintLevel,
  type VerifiedCallContext,
} from '@anywhereai/plugin-sdk'

export interface MockPluginAuditEntry {
  ts: number
  kind: 'tool' | 'route' | 'capability' | 'job' | 'prompt' | 'context' | 'widget' | 'session_hook'
  pluginId: string
  target: string
  status: string
  sessionPrivacy: 'normal' | 'private' | 'sensitive'
}

export interface MockNotificationEntry {
  ts: number
  pluginId: string
  title: string
  body?: string
  severity: 'info' | 'warn' | 'alert'
  deepLink?: string
  category?: string
}

export interface MockContextSnapshot {
  pluginId: string
  providerId: string
  scopeKey: string
  contentText: string
  taintLevel: TaintLevel
  updatedAt: number
}

interface MockPluginState {
  plugin: DefinedPlugin
  enabled: boolean
  installed: boolean
  config: Record<string, unknown>
  kv: Map<string, { value: unknown; sensitivity: DataSensitivity }>
  collections: Map<string, Map<string, { doc: Record<string, unknown>; sensitivity: DataSensitivity }>>
  blobs: Map<string, { data: Buffer; mimeType: string; sha256: string; sensitivity: DataSensitivity }>
}

export interface MockPluginHost {
  register(plugin: DefinedPlugin, opts?: { enabled?: boolean; config?: Record<string, unknown> }): Promise<void>
  enable(pluginId: string): Promise<void>
  disable(pluginId: string): Promise<void>
  updateConfig(pluginId: string, patch: Record<string, unknown>): Promise<Record<string, unknown>>
  uninstall(pluginId: string, opts?: { mode?: 'keep_data' | 'purge' }): Promise<void>
  isEnabled(pluginId: string): boolean
  listPlugins(): Array<{ pluginId: string; version: string; enabled: boolean; installed: boolean }>
  callTool(
    pluginId: string,
    toolName: string,
    args?: Record<string, unknown>,
    ctx?: Partial<VerifiedCallContext>,
  ): Promise<Record<string, unknown>>
  callRoute(
    pluginId: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    opts?: { query?: Record<string, unknown>; body?: Record<string, unknown> },
  ): Promise<unknown>
  invokeCapability<TReq = unknown, TRes = unknown>(
    capabilityId: string,
    method: string,
    payload: TReq,
    ctx?: Partial<VerifiedCallContext>,
  ): Promise<TRes>
  runScheduledJob(pluginId: string, jobId: string): Promise<unknown>
  buildPrompt(
    pluginId: string,
    promptId: string,
    opts?: { lang?: 'zh' | 'en'; sessionId?: string; botTemplateId?: string | null },
  ): Promise<string>
  pullContext(
    pluginId: string,
    providerId: string,
    opts?: { sessionId?: string; projectId?: string | null },
  ): Promise<{ contentText: string; taintLevel?: TaintLevel } | null>
  fetchMobileWidget(
    pluginId: string,
    widgetId: string,
    opts?: { limit?: number; includePrivate?: boolean },
  ): Promise<PluginWidgetSummaryCard[]>
  runSessionBeforeOpen(
    pluginId: string,
    params: { sessionId: string; deviceId?: string; projectId?: string | null; cwd?: string; options: Record<string, unknown> },
  ): Promise<Record<string, unknown> | void>
  exportMigration(pluginId: string, opts?: { includeSensitive?: boolean }): Promise<PluginMigrationBundle>
  importMigration(
    pluginId: string,
    bundle: PluginMigrationBundle,
    opts?: { mode?: PluginMigrationImportMode; allowSensitive?: boolean; dryRun?: boolean },
  ): Promise<{ ok: true; imported: Record<string, number>; skipped?: Record<string, number> }>
  fullResyncMigration(pluginId: string, opts?: { reason?: string }): Promise<{ ok: true; resynced?: Record<string, number> }>
  getStorage(pluginId: string): PluginStorageApi
  getAudits(): readonly MockPluginAuditEntry[]
  getSnapshots(scopeKey?: string): readonly MockContextSnapshot[]
  getNotifications(): readonly MockNotificationEntry[]
  validateSdui: typeof validateSduiViewSpec
  reset(): void
}

export function createMockPluginHost(opts: { now?: () => number } = {}): MockPluginHost {
  const now = opts.now ?? Date.now
  const plugins = new Map<string, MockPluginState>()
  const audits: MockPluginAuditEntry[] = []
  const snapshots = new Map<string, MockContextSnapshot>()
  const notifications: MockNotificationEntry[] = []

  const hasPermission = (state: MockPluginState, perm: string): boolean =>
    state.plugin.manifest.permissions.some((p) => p === perm)

  const buildStorageApi = (state: MockPluginState): PluginStorageApi => ({
    kv: {
      async get<T = unknown>(key: string): Promise<T | null> {
        if (!hasPermission(state, 'storage:kv')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:kv`)
        }
        const hit = state.kv.get(key)
        return hit ? (structuredClone(hit.value) as T) : null
      },
      async set(key: string, value: unknown, kvOpts = {}): Promise<void> {
        if (!hasPermission(state, 'storage:kv')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:kv`)
        }
        state.kv.set(key, { value: structuredClone(value), sensitivity: kvOpts.sensitivity ?? 'public' })
      },
      async delete(key: string): Promise<boolean> {
        if (!hasPermission(state, 'storage:kv')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:kv`)
        }
        return state.kv.delete(key)
      },
      async list(prefix?: string) {
        if (!hasPermission(state, 'storage:kv')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:kv`)
        }
        const out: Array<{ key: string; value: unknown; sensitivity: DataSensitivity }> = []
        for (const [k, v] of state.kv.entries()) {
          if (prefix && !k.startsWith(prefix)) continue
          out.push({ key: k, value: structuredClone(v.value), sensitivity: v.sensitivity })
        }
        return out.sort((a, b) => a.key.localeCompare(b.key))
      },
    },
    collections: {
      async get<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, docId: string): Promise<T | null> {
        if (!hasPermission(state, 'storage:kv')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:kv`)
        }
        const hit = state.collections.get(collection)?.get(docId)
        return hit ? (structuredClone(hit.doc) as T) : null
      },
      async put(collection: string, docId: string, doc: Record<string, unknown>, colOpts = {}): Promise<void> {
        if (!hasPermission(state, 'storage:kv')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:kv`)
        }
        let col = state.collections.get(collection)
        if (!col) { col = new Map(); state.collections.set(collection, col) }
        col.set(docId, { doc: structuredClone(doc), sensitivity: colOpts.sensitivity ?? 'public' })
      },
      async delete(collection: string, docId: string): Promise<boolean> {
        if (!hasPermission(state, 'storage:kv')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:kv`)
        }
        return state.collections.get(collection)?.delete(docId) ?? false
      },
      async query<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, filter?: Record<string, unknown>) {
        if (!hasPermission(state, 'storage:kv')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:kv`)
        }
        const col = state.collections.get(collection)
        if (!col) return []
        const out: Array<{ docId: string; doc: T }> = []
        for (const [docId, entry] of col.entries()) {
          if (filter && Object.entries(filter).some(([k, v]) => entry.doc[k] !== v)) continue
          out.push({ docId, doc: structuredClone(entry.doc) as T })
        }
        return out
      },
    },
    blobs: {
      async put(data: Buffer | Uint8Array, mimeType: string, blobOpts = {}) {
        if (!hasPermission(state, 'storage:blobs')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:blobs`)
        }
        const buf = Buffer.from(data)
        const sha256 = createHash('sha256').update(buf).digest('hex')
        const blobId = blobOpts.blobId ?? `blob_${sha256.slice(0, 16)}`
        state.blobs.set(blobId, { data: buf, mimeType, sha256, sensitivity: blobOpts.sensitivity ?? 'public' })
        return { blobId, sizeBytes: buf.length, sha256 }
      },
      async get(blobId: string) {
        if (!hasPermission(state, 'storage:blobs')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:blobs`)
        }
        const hit = state.blobs.get(blobId)
        return hit ? { data: Buffer.from(hit.data), mimeType: hit.mimeType, sizeBytes: hit.data.length } : null
      },
      async delete(blobId: string): Promise<boolean> {
        if (!hasPermission(state, 'storage:blobs')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission storage:blobs`)
        }
        return state.blobs.delete(blobId)
      },
    },
  })

  const hasCapability = (capabilityId: string): boolean => {
    for (const st of plugins.values()) {
      if (!st.enabled || !st.installed) continue
      if (st.plugin.manifest.capabilities?.provides?.some((c) => c.id === capabilityId)) return true
    }
    return false
  }

  const buildCtx = (state: MockPluginState, call?: Partial<VerifiedCallContext>): PluginRuntimeContext => ({
    pluginId: state.plugin.manifest.id,
    slug: state.plugin.manifest.slug,
    config: structuredClone(state.config),
    call: Object.freeze({
      callerActor: call?.callerActor ?? 'kernel',
      ...(call?.humanDecisionId ? { humanDecisionId: call.humanDecisionId } : {}),
      ...(call?.sessionId ? { sessionId: call.sessionId } : {}),
      sessionPrivacy: call?.sessionPrivacy ?? 'normal',
    }),
    storage: buildStorageApi(state),
    capabilities: {
      has: hasCapability,
      invoke: <TReq, TRes>(capId: string, method: string, payload: TReq) =>
        host.invokeCapability<TReq, TRes>(capId, method, payload, { callerActor: `plugin:${state.plugin.manifest.id}` }),
    },
    snapshots: {
      async push(providerId: string, scopeKey: string, contentText: string, snapOpts = {}) {
        const hasExt = state.plugin.manifest.permissions.some(
          (p) => typeof p === 'object' && p !== null && (p.kind === 'network:outbound' || p.kind === 'oauth:connector'),
        )
        const taintLevel: TaintLevel = hasExt ? 'external_untrusted' : (snapOpts.taintLevel ?? 'user_local')
        snapshots.set(`${state.plugin.manifest.id}:${providerId}:${scopeKey}`, {
          pluginId: state.plugin.manifest.id,
          providerId,
          scopeKey,
          contentText,
          taintLevel,
          updatedAt: now(),
        })
      },
    },
    notifications: {
      async send(input) {
        if (!hasPermission(state, 'notifications:send')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission notifications:send`)
        }
        const entry: MockNotificationEntry = {
          ts: now(),
          pluginId: state.plugin.manifest.id,
          title: input.title,
          ...(input.body !== undefined ? { body: input.body } : {}),
          severity: input.severity ?? 'info',
          ...(input.deepLink !== undefined ? { deepLink: input.deepLink } : {}),
          ...(input.category !== undefined ? { category: input.category } : {}),
        }
        notifications.push(entry)
        return { ok: true, id: notifications.length }
      },
    },
    ai: {
      async assist(input) {
        return { configured: true, text: `[mock-ai] ${input.userPrompt.slice(0, 120)}`, model: 'mock' }
      },
    },
    workspaces: {
      async listAllocations() { return [] },
      async getSessionBinding() { return null },
      async allocate(input) {
        if (!hasPermission(state, 'workspace:allocate')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission workspace:allocate`)
        }
        return { allocationId: `mock_alloc_${now()}`, ...input, status: 'active' }
      },
      async release(input) {
        if (!hasPermission(state, 'workspace:allocate')) {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${state.plugin.manifest.id}" lacks permission workspace:allocate`)
        }
        return { ok: true, allocationId: input.allocationId }
      },
      async callDeviceVerb(deviceId, params) {
        return { ok: true, deviceId, params }
      },
    },
  })

  const host: MockPluginHost = {
    async register(plugin, regOpts = {}) {
      validatePluginManifest(plugin.manifest, { trustTier: plugin.trustTier })
      const id = plugin.manifest.id
      const prev = plugins.get(id)
      const state: MockPluginState = {
        plugin,
        enabled: regOpts.enabled !== false,
        installed: true,
        config: { ...(prev?.config ?? {}), ...(regOpts.config ?? {}) },
        kv: prev?.kv ?? new Map(),
        collections: prev?.collections ?? new Map(),
        blobs: prev?.blobs ?? new Map(),
      }
      plugins.set(id, state)
      if (state.enabled) await plugin.onEnable?.(buildCtx(state))
    },

    async enable(pluginId) {
      const st = plugins.get(pluginId)
      if (!st) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not registered`)
      st.installed = true
      st.enabled = true
      await st.plugin.onEnable?.(buildCtx(st))
    },

    async disable(pluginId) {
      const st = plugins.get(pluginId)
      if (!st) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not registered`)
      st.enabled = false
      await st.plugin.onDisable?.(buildCtx(st))
    },

    async updateConfig(pluginId, patch) {
      const st = plugins.get(pluginId)
      if (!st) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not registered`)
      st.config = { ...st.config, ...structuredClone(patch) }
      if (st.enabled) {
        await st.plugin.onConfigUpdated?.(structuredClone(st.config), structuredClone(patch), buildCtx(st))
      }
      return structuredClone(st.config)
    },

    async uninstall(pluginId, uOpts = {}) {
      const st = plugins.get(pluginId)
      if (!st) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not registered`)
      st.enabled = false
      st.installed = false
      await st.plugin.onDisable?.(buildCtx(st))
      if (uOpts.mode === 'purge') {
        st.kv.clear()
        st.collections.clear()
        st.blobs.clear()
        for (const k of [...snapshots.keys()]) {
          if (k.startsWith(`${pluginId}:`)) snapshots.delete(k)
        }
      }
    },

    isEnabled(pluginId) {
      const st = plugins.get(pluginId)
      return Boolean(st && st.installed && st.enabled)
    },

    listPlugins() {
      return [...plugins.values()].map((st) => ({
        pluginId: st.plugin.manifest.id,
        version: st.plugin.manifest.version,
        enabled: st.enabled,
        installed: st.installed,
      }))
    },

    async callTool(pluginId, toolName, args = {}, callCtx = {}) {
      const st = plugins.get(pluginId)
      const privacy = callCtx.sessionPrivacy ?? 'normal'
      if (!st || !st.installed || !st.enabled) {
        audits.push({ ts: now(), kind: 'tool', pluginId, target: toolName, status: 'E_PLUGIN_DISABLED', sessionPrivacy: privacy })
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled or uninstalled`)
      }
      if (privacy === 'sensitive' && st.plugin.trustTier !== 'official') {
        audits.push({ ts: now(), kind: 'tool', pluginId, target: toolName, status: 'E_FORBIDDEN', sessionPrivacy: privacy })
        throw new ProtocolError('E_FORBIDDEN', 'third-party plugin tools are blocked in sensitive sessions')
      }
      const toolDecl = st.plugin.manifest.contributes?.tools?.find((t) => t.name === toolName)
      if (!toolDecl) {
        throw new ProtocolError('E_TOOL_NOT_DECLARED', `tool "${toolName}" is not declared in "${pluginId}"`)
      }
      const required = Array.isArray(toolDecl.inputSchema?.['required'])
        ? (toolDecl.inputSchema['required'] as unknown[]).filter((x): x is string => typeof x === 'string')
        : []
      for (const reqKey of required) {
        if (!(reqKey in args) || args[reqKey] === undefined) {
          audits.push({ ts: now(), kind: 'tool', pluginId, target: toolName, status: 'E_VALIDATION', sessionPrivacy: privacy })
          throw new ProtocolError('E_VALIDATION', `missing required argument "${reqKey}"`)
        }
      }
      const handler = st.plugin.tools[toolName]
      if (!handler) {
        throw new ProtocolError('E_NOT_FOUND', `no handler registered for tool "${pluginId}:${toolName}"`)
      }
      try {
        const res = await handler(args, buildCtx(st, callCtx))
        audits.push({ ts: now(), kind: 'tool', pluginId, target: toolName, status: 'ok', sessionPrivacy: privacy })
        return res
      } catch (err) {
        const code = err instanceof ProtocolError ? err.code : 'E_INTERNAL'
        audits.push({ ts: now(), kind: 'tool', pluginId, target: toolName, status: code, sessionPrivacy: privacy })
        throw err
      }
    },

    async callRoute(pluginId, method, path, routeOpts = {}) {
      const st = plugins.get(pluginId)
      if (!st || !st.installed || !st.enabled) {
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled`)
      }
      const cleanPath = path.replace(/^\/+/, '')
      const handler = st.plugin.routes[`${method}:${cleanPath}`] ?? st.plugin.routes[cleanPath]
      if (!handler) {
        throw new ProtocolError('E_NOT_FOUND', `route ${method} /${cleanPath} not found on "${pluginId}"`)
      }
      const out = await handler({ method, path: cleanPath, query: routeOpts.query ?? {}, body: routeOpts.body ?? {} }, buildCtx(st))
      audits.push({ ts: now(), kind: 'route', pluginId, target: `${method} ${cleanPath}`, status: 'ok', sessionPrivacy: 'normal' })
      return out
    },

    async invokeCapability<TReq = unknown, TRes = unknown>(
      capabilityId: string,
      method: string,
      payload: TReq,
      callCtx: Partial<VerifiedCallContext> = {},
    ): Promise<TRes> {
      for (const st of plugins.values()) {
        if (!st.installed || !st.enabled) continue
        const decl = st.plugin.manifest.capabilities?.provides?.find((c) => c.id === capabilityId)
        if (!decl) continue
        if (!decl.methods.includes(method)) {
          throw new ProtocolError('E_FORBIDDEN', `method "${method}" is not declared on capability "${capabilityId}"`)
        }
        const handler = st.plugin.capabilities[capabilityId]?.[method]
        if (!handler) {
          throw new ProtocolError('E_NOT_FOUND', `capability handler "${capabilityId}.${method}" missing`)
        }
        const res = (await handler(payload, buildCtx(st, callCtx))) as TRes
        audits.push({ ts: now(), kind: 'capability', pluginId: st.plugin.manifest.id, target: `${capabilityId}.${method}`, status: 'ok', sessionPrivacy: callCtx.sessionPrivacy ?? 'normal' })
        return res
      }
      throw new ProtocolError('E_NOT_FOUND', `no active provider for capability "${capabilityId}"`)
    },

    async runScheduledJob(pluginId, jobId) {
      const st = plugins.get(pluginId)
      if (!st || !st.installed || !st.enabled) {
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled`)
      }
      const decl = st.plugin.manifest.contributes?.scheduledJobs?.find((j) => j.id === jobId)
      if (!decl) throw new ProtocolError('E_NOT_FOUND', `scheduled job "${jobId}" not declared on "${pluginId}"`)
      const handler = st.plugin.jobs[decl.id] ?? st.plugin.jobs[decl.method]
      if (!handler) throw new ProtocolError('E_NOT_FOUND', `scheduled job handler "${jobId}" missing`)
      const out = await handler({ jobId: decl.id, method: decl.method }, buildCtx(st))
      audits.push({ ts: now(), kind: 'job', pluginId, target: decl.id, status: 'ok', sessionPrivacy: 'normal' })
      return out
    },

    async buildPrompt(pluginId, promptId, pOpts = {}) {
      const st = plugins.get(pluginId)
      if (!st || !st.installed || !st.enabled) {
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled`)
      }
      const decl = st.plugin.manifest.contributes?.prompts?.find((p) => p.id === promptId)
      if (!decl) throw new ProtocolError('E_NOT_FOUND', `prompt "${promptId}" not declared on "${pluginId}"`)
      const lang: 'zh' | 'en' = pOpts.lang === 'en' ? 'en' : 'zh'
      const handler = (decl.builderMethod ? st.plugin.promptBuilders[decl.builderMethod] : undefined) ?? st.plugin.promptBuilders[decl.id]
      if (!handler) {
        if (!decl.template) return ''
        if (typeof decl.template === 'string') return decl.template
        return decl.template[lang] ?? decl.template.en ?? decl.template.zh ?? ''
      }
      const out = await handler(
        {
          promptId: decl.id,
          method: decl.builderMethod ?? decl.id,
          lang,
          ...(pOpts.sessionId ? { sessionId: pOpts.sessionId } : {}),
          ...(pOpts.botTemplateId !== undefined ? { botTemplateId: pOpts.botTemplateId } : {}),
        },
        buildCtx(st),
      )
      audits.push({ ts: now(), kind: 'prompt', pluginId, target: decl.id, status: 'ok', sessionPrivacy: 'normal' })
      return typeof out === 'string' ? out : out.text
    },

    async pullContext(pluginId, providerId, cOpts = {}) {
      const st = plugins.get(pluginId)
      if (!st || !st.installed || !st.enabled) {
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled`)
      }
      const decl = st.plugin.manifest.contributes?.contextProviders?.find((c) => c.id === providerId)
      if (!decl) throw new ProtocolError('E_NOT_FOUND', `context provider "${providerId}" not declared on "${pluginId}"`)
      const handler = (decl.pullMethod ? st.plugin.contextProviders[decl.pullMethod] : undefined) ?? st.plugin.contextProviders[decl.id]
      if (!handler) throw new ProtocolError('E_NOT_FOUND', `context provider handler "${providerId}" missing`)
      const out = await handler(
        {
          providerId: decl.id,
          method: decl.pullMethod ?? decl.id,
          ...(cOpts.sessionId ? { sessionId: cOpts.sessionId } : {}),
          ...(cOpts.projectId !== undefined ? { projectId: cOpts.projectId } : {}),
        },
        buildCtx(st),
      )
      audits.push({ ts: now(), kind: 'context', pluginId, target: decl.id, status: 'ok', sessionPrivacy: 'normal' })
      if (!out) return null
      return typeof out === 'string' ? { contentText: out } : out
    },

    async fetchMobileWidget(pluginId, widgetId, wOpts = {}) {
      const st = plugins.get(pluginId)
      if (!st || !st.installed || !st.enabled) {
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled`)
      }
      const decl = st.plugin.manifest.contributes?.ui?.mobileWidgets?.find((w) => w.widgetId === widgetId)
      if (!decl) throw new ProtocolError('E_NOT_FOUND', `mobile widget "${widgetId}" not declared on "${pluginId}"`)
      const handler = st.plugin.mobileWidgets[decl.summaryMethod] ?? st.plugin.mobileWidgets[decl.widgetId]
      if (!handler) throw new ProtocolError('E_NOT_FOUND', `mobile widget handler "${widgetId}" missing`)
      const out = await handler(
        {
          widgetId: decl.widgetId,
          summaryMethod: decl.summaryMethod,
          limit: wOpts.limit ?? 5,
          includePrivate: wOpts.includePrivate === true,
        },
        buildCtx(st),
      )
      audits.push({ ts: now(), kind: 'widget', pluginId, target: decl.widgetId, status: 'ok', sessionPrivacy: 'normal' })
      return Array.isArray(out) ? out : out.cards
    },

    async runSessionBeforeOpen(pluginId, params) {
      const st = plugins.get(pluginId)
      if (!st || !st.installed || !st.enabled) {
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled`)
      }
      if (!st.plugin.sessionHooks?.beforeOpen) return undefined
      const out = await st.plugin.sessionHooks.beforeOpen(params, buildCtx(st))
      audits.push({ ts: now(), kind: 'session_hook', pluginId, target: 'session.beforeOpen', status: 'ok', sessionPrivacy: 'normal' })
      return out
    },

    async exportMigration(pluginId, mOpts = {}) {
      const st = plugins.get(pluginId)
      if (!st) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`)
      if (!st.installed || !st.enabled) {
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" must be installed and enabled to export`)
      }
      if (!st.plugin.manifest.migration || !st.plugin.migration?.export) {
        throw new ProtocolError('E_UNSUPPORTED_METHOD', `plugin "${pluginId}" does not declare migration.export`)
      }
      const norm = validatePluginMigrationContract(st.plugin.manifest.migration)
      if (!norm.ok) throw new ProtocolError('E_VALIDATION', norm.issues.join('; '))
      const includeSensitive = mOpts.includeSensitive === true
      const out = await st.plugin.migration.export({ includeSensitive }, buildCtx(st))
      let payload: Record<string, unknown>
      try {
        const clean = sanitizeMigrationValue(out.payload)
        if (!clean || typeof clean !== 'object' || Array.isArray(clean)) {
          throw new Error('migration export payload must be a plain object')
        }
        payload = clean as Record<string, unknown>
      } catch (err) {
        throw new ProtocolError('E_VALIDATION', err instanceof Error ? err.message : String(err))
      }
      let validatedCounts: Record<string, number> | undefined
      if (out.counts !== undefined) {
        const cRes = validateMigrationCounts(out.counts)
        if (!cRes.ok) throw new ProtocolError('E_VALIDATION', cRes.issue)
        validatedCounts = cRes.counts
      }
      const canonical = buildMigrationChecksumCanonicalJson({
        formatVersion: PLUGIN_MIGRATION_FORMAT_VERSION,
        pluginId: st.plugin.manifest.id,
        schemaVersion: norm.contract.schemaVersion,
        includeSensitive,
        payload,
      })
      const maxBytes = Math.min(norm.contract.maxPayloadBytes, MAX_PLUGIN_MIGRATION_BYTES)
      if (Buffer.byteLength(canonical, 'utf8') > maxBytes) {
        throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `migration export exceeds ${maxBytes} bytes`)
      }
      const checksumSha256 = createHash('sha256').update(canonical).digest('hex')
      return {
        formatVersion: PLUGIN_MIGRATION_FORMAT_VERSION,
        pluginId: st.plugin.manifest.id,
        pluginVersion: st.plugin.manifest.version,
        schemaVersion: norm.contract.schemaVersion,
        exportedAt: now(),
        includeSensitive,
        checksumSha256,
        ...(validatedCounts ? { counts: validatedCounts } : {}),
        payload,
      }
    },

    async importMigration(pluginId, bundle, mOpts = {}) {
      const st = plugins.get(pluginId)
      if (!st) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`)
      if (!st.installed || !st.enabled) {
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" must be installed and enabled to import`)
      }
      if (!st.plugin.manifest.migration || !st.plugin.migration?.import) {
        throw new ProtocolError('E_UNSUPPORTED_METHOD', `plugin "${pluginId}" does not declare migration.import`)
      }
      const norm = validatePluginMigrationContract(st.plugin.manifest.migration)
      if (!norm.ok) throw new ProtocolError('E_VALIDATION', norm.issues.join('; '))
      if (bundle.formatVersion !== PLUGIN_MIGRATION_FORMAT_VERSION) {
        throw new ProtocolError('E_VALIDATION', `unsupported migration formatVersion "${String(bundle.formatVersion)}"`)
      }
      if (bundle.pluginId !== pluginId) {
        throw new ProtocolError('E_VALIDATION', `migration bundle pluginId "${bundle.pluginId}" does not match "${pluginId}"`)
      }
      if (!Number.isInteger(bundle.schemaVersion) || bundle.schemaVersion < 1 || bundle.schemaVersion > norm.contract.schemaVersion) {
        throw new ProtocolError('E_VALIDATION', `migration bundle schemaVersion ${String(bundle.schemaVersion)} exceeds supported ${norm.contract.schemaVersion}`)
      }
      if (typeof bundle.includeSensitive !== 'boolean') {
        throw new ProtocolError('E_VALIDATION', 'migration bundle includeSensitive must be a boolean')
      }
      if (bundle.counts !== undefined) {
        const cRes = validateMigrationCounts(bundle.counts)
        if (!cRes.ok) throw new ProtocolError('E_VALIDATION', cRes.issue)
      }
      let cleanPayload: Record<string, unknown>
      try {
        const clean = sanitizeMigrationValue(bundle.payload)
        if (!clean || typeof clean !== 'object' || Array.isArray(clean)) {
          throw new Error('migration bundle payload must be a plain object')
        }
        cleanPayload = clean as Record<string, unknown>
      } catch (err) {
        throw new ProtocolError('E_VALIDATION', err instanceof Error ? err.message : String(err))
      }
      const canonical = buildMigrationChecksumCanonicalJson({
        formatVersion: bundle.formatVersion,
        pluginId: bundle.pluginId,
        schemaVersion: bundle.schemaVersion,
        includeSensitive: bundle.includeSensitive,
        payload: cleanPayload,
      })
      const maxBytes = Math.min(norm.contract.maxPayloadBytes, MAX_PLUGIN_MIGRATION_BYTES)
      if (Buffer.byteLength(canonical, 'utf8') > maxBytes) {
        throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `migration bundle exceeds ${maxBytes} bytes`)
      }
      const computed = createHash('sha256').update(canonical).digest('hex')
      const expected = typeof bundle.checksumSha256 === 'string' ? bundle.checksumSha256.toLowerCase() : ''
      if (
        expected.length !== computed.length
        || !timingSafeEqual(Buffer.from(computed, 'utf8'), Buffer.from(expected, 'utf8'))
      ) {
        throw new ProtocolError('E_VALIDATION', 'migration bundle checksum mismatch')
      }
      if (bundle.includeSensitive && mOpts.allowSensitive !== true) {
        throw new ProtocolError('E_FORBIDDEN', 'sensitive migration bundle requires allowSensitive: true')
      }
      const out = await st.plugin.migration.import(
        {
          schemaVersion: bundle.schemaVersion,
          mode: mOpts.mode ?? 'merge',
          allowSensitive: mOpts.allowSensitive === true,
          dryRun: mOpts.dryRun === true,
          payload: cleanPayload,
        },
        buildCtx(st),
      )
      return { ok: true, imported: out.imported, ...(out.skipped ? { skipped: out.skipped } : {}) }
    },

    async fullResyncMigration(pluginId, mOpts = {}) {
      const st = plugins.get(pluginId)
      if (!st) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`)
      if (!st.installed || !st.enabled) {
        throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" must be installed and enabled to resync`)
      }
      if (!st.plugin.manifest.migration?.fullResyncMethod || !st.plugin.migration?.fullResync) {
        throw new ProtocolError('E_UNSUPPORTED_METHOD', `plugin "${pluginId}" does not declare fullResyncMethod`)
      }
      return st.plugin.migration.fullResync({ ...(mOpts.reason ? { reason: mOpts.reason } : {}) }, buildCtx(st))
    },

    getStorage(pluginId) {
      const st = plugins.get(pluginId)
      if (!st) throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`)
      return buildStorageApi(st)
    },

    getAudits() {
      return [...audits]
    },

    getSnapshots(scopeKey?: string) {
      const list = [...snapshots.values()]
      return scopeKey ? list.filter((s) => s.scopeKey === scopeKey) : list
    },

    getNotifications() {
      return [...notifications]
    },

    validateSdui: validateSduiViewSpec,

    reset() {
      plugins.clear()
      audits.length = 0
      snapshots.clear()
      notifications.length = 0
    },
  }

  return host
}
