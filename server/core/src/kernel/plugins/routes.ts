/**
 * HTTP Routes for Microkernel Plugins, Third-Party MCP Gateway `aa`, Session Injection Summary /
 * Overrides / Tool Epoch Reload, Core Prompt Compiler, and Unified Widget Summary.
 *
 * Strictly domain-agnostic microkernel routes (0.2.0 Phase 1).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { Id, ProtocolError, isSafeSduiApiPath, issuesOf, type JsonValue } from '@anywhereai/protocol'
import type { Principal } from '../../auth/service.ts'
import { compilePrompt } from '../prompt-compiler.ts'
import { freezeVerifiedContext, sanitizeCapabilityPayload } from './capability-registry.ts'
import { assertDevDirsWithinAllowedRoots, loadDevPluginsFromDirs } from './dev-loader.ts'
import type { PluginMcpGateway } from './mcp-gateway.ts'
import type { PluginManager } from './manager.ts'
import type { SidecarHostManager } from './sidecar.ts'
import type { PluginStorageService } from './storage.ts'
import { injectionScopesForBotKind, type ToolEpochService } from './tool-epochs.ts'
import type { PluginInjectionScope, PluginManifest, PluginTrustTier } from './types.ts'

const PluginIdParam = z.object({ id: z.string().min(3).max(85) })
const SessionIdParam = z.object({ id: Id })

const InstallPluginBody = z.object({
  manifest: z.record(z.string(), z.unknown()),
  trustTier: z.enum(['verified', 'community_local']).optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
})

const UninstallPluginBody = z.object({
  mode: z.enum(['keep_data', 'purge']).default('keep_data'),
})

const PluginConfigPatchBody = z.record(z.string(), z.unknown())

const SessionPluginOverrideBody = z.object({
  pluginId: z.string().min(3).max(85),
  enabled: z.boolean(),
})

const CompilePromptBody = z.object({
  lang: z.enum(['zh', 'en']).optional(),
  sessionId: Id.optional(),
  botId: z.string().min(1).max(160).optional(),
  botTemplateId: z.string().min(1).max(160).optional(),
  botIdentityText: z.string().max(40_000).optional(),
  userOverrideText: z.string().max(20_000).optional(),
  officialAllowedTools: z.array(z.string().min(1).max(100)).max(200).optional(),
  officialToolStyle: z.enum(['mcp', 'bare']).optional(),
  scopes: z.array(z.enum(['plugin_bots', 'workspace_sessions', 'steward_bots', 'all_user_sessions'])).max(4).optional(),
})

const WidgetsSummaryQuery = z.object({
  widgets: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  includePrivate: z.enum(['true', 'false', '1', '0']).optional(),
})

export interface PluginRouteDeps {
  plugins: PluginManager
  epochs: ToolEpochService
  gateway: PluginMcpGateway
  sidecars?: SidecarHostManager | undefined
  storage?: PluginStorageService | undefined
  devPluginDirs?: string | undefined
  clientAuth: (req: FastifyRequest, need?: 'read' | 'write' | 'full') => Promise<Principal>
  chiefOrClientAuth: (req: FastifyRequest) => Promise<Principal>
  /** Optional rate-limit hook applied to `/api/v1/mcp/gateway` to prevent token brute-forcing. */
  rateLimitHit?: (key: string) => void
  audit: (p: Principal, action: string, targetKind: string | null, targetId: string | null, details: Record<string, unknown>) => Promise<void>
  resolveSessionInfo: (sessionId: string) => Promise<{
    id: string
    privacy: 'normal' | 'private' | 'sensitive'
    projectId: string | null
    botId: string | null
    botKind?: string | null
    botTemplateId?: string | null
  } | null>
  onSessionEpochReloaded?: (sessionId: string, epochId: string) => Promise<void>
}

function bearerOf(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization
  return typeof h === 'string' && h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined
}

function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data)
  if (!r.success) {
    throw new ProtocolError('E_VALIDATION', 'invalid request', { issues: issuesOf(r.error) as unknown as JsonValue })
  }
  return r.data
}

export function registerPluginKernelRoutes(app: FastifyInstance, d: PluginRouteDeps): void {
  const { plugins, epochs, gateway, clientAuth, chiefOrClientAuth, audit, resolveSessionInfo } = d

  // ── 1. Plugin Registry Management API ──────────────────────────────────────────────────────────
  app.get('/api/v1/plugins', async (req) => {
    await clientAuth(req, 'read')
    const q = (req.query ?? {}) as { includeUninstalled?: string }
    const includeUninstalled = q.includeUninstalled !== 'false'
    return {
      plugins: plugins.listPlugins({ includeUninstalled }),
      ui: plugins.getUiManifestSnapshot(),
      capabilities: plugins.capabilities.listActive(),
    }
  })

  app.get('/api/v1/plugins/:id', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(PluginIdParam, req.params)
    const plugin = plugins.getPlugin(id)
    if (!plugin) throw new ProtocolError('E_NOT_FOUND', `plugin "${id}" not found`, { pluginId: id })
    return { plugin }
  })

  app.post('/api/v1/plugins', async (req, reply) => {
    const p = await clientAuth(req, 'full')
    const b = parse(InstallPluginBody, req.body ?? {})
    const installed = await plugins.installPlugin({
      manifest: b.manifest as unknown as PluginManifest,
      ...(b.trustTier ? { trustTier: b.trustTier as PluginTrustTier } : {}),
      ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
      ...(b.config ? { config: b.config } : {}),
    })
    await audit(p, 'plugin.install', 'plugin', installed.pluginId, {
      slug: installed.slug,
      version: installed.version,
      trustTier: installed.trustTier,
      enabled: installed.enabled,
    })
    reply.code(201)
    return { ok: true, plugin: installed }
  })

  app.post('/api/v1/plugins/:id/enable', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(PluginIdParam, req.params)
    const plugin = await plugins.enable(id)
    await audit(p, 'plugin.enable', 'plugin', id, { version: plugin.version })
    return { ok: true, plugin }
  })

  app.post('/api/v1/plugins/:id/disable', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(PluginIdParam, req.params)
    const plugin = await plugins.disable(id)
    await audit(p, 'plugin.disable', 'plugin', id, { version: plugin.version })
    return { ok: true, plugin }
  })

  app.post('/api/v1/plugins/:id/uninstall', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(PluginIdParam, req.params)
    const b = parse(UninstallPluginBody, req.body ?? {})
    const res = await plugins.uninstall(id, { mode: b.mode })
    await audit(p, 'plugin.uninstall', 'plugin', id, { mode: b.mode, dataState: res.dataState })
    return res
  })

  app.patch('/api/v1/plugins/:id/config', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(PluginIdParam, req.params)
    const patch = parse(PluginConfigPatchBody, req.body ?? {})
    const plugin = await plugins.updateConfig(id, patch)
    await audit(p, 'plugin.config.update', 'plugin', id, { keys: Object.keys(patch) })
    return { ok: true, plugin }
  })

  // ── 2. Stateless Third-Party HTTP MCP Gateway (`aa`: /api/v1/mcp/gateway) ──────────────────────
  app.post('/api/v1/mcp/gateway', async (req, reply) => {
    d.rateLimitHit?.(`mcp_gw:${req.ip}`)
    const tok = await epochs.authenticateGatewayToken(bearerOf(req))
    const out = await gateway.handle(req.body, tok.sessionId)
    void reply.status(out.status)
    if (out.body === undefined) return reply.send()
    return out.body
  })

  const gatewayMethodNotAllowed = async (_req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    void reply.status(405).header('allow', 'POST')
    return {
      error: {
        code: 'E_UNSUPPORTED_METHOD',
        message: 'this MCP gateway endpoint is POST only (stateless HTTP transport)',
      },
    }
  }
  app.get('/api/v1/mcp/gateway', gatewayMethodNotAllowed)
  app.delete('/api/v1/mcp/gateway', gatewayMethodNotAllowed)

  // ── 3. Per-Session Plugin Injection Summary, Overrides & Explicit Tool Epoch Reload ────────────
  app.get('/api/v1/sessions/:id/injection-summary', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(SessionIdParam, req.params)
    const info = await resolveSessionInfo(id)
    if (!info) throw new ProtocolError('E_NOT_FOUND', 'session not found', { sessionId: id })
    const scopes: PluginInjectionScope[] = info.botId
      ? injectionScopesForBotKind(info.botKind)
      : ['workspace_sessions', 'all_user_sessions']
    return epochs.buildInjectionSummary(id, {
      sessionPrivacy: info.privacy,
      projectId: info.projectId,
      botId: info.botId,
      botTemplateId: info.botTemplateId,
      scopes,
    })
  })

  app.patch('/api/v1/sessions/:id/plugin-overrides', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(SessionIdParam, req.params)
    const info = await resolveSessionInfo(id)
    if (!info) throw new ProtocolError('E_NOT_FOUND', 'session not found', { sessionId: id })
    const b = parse(SessionPluginOverrideBody, req.body ?? {})
    const override = await epochs.setSessionPluginOverride(id, b.pluginId, b.enabled)
    await audit(p, 'session.plugin_override', 'session', id, { pluginId: b.pluginId, enabled: b.enabled })
    const scopes: PluginInjectionScope[] = info.botId
      ? injectionScopesForBotKind(info.botKind)
      : ['workspace_sessions', 'all_user_sessions']
    const summary = await epochs.buildInjectionSummary(id, {
      sessionPrivacy: info.privacy,
      projectId: info.projectId,
      botId: info.botId,
      botTemplateId: info.botTemplateId,
      scopes,
    })
    return { ok: true, override, summary }
  })

  app.post('/api/v1/sessions/:id/reload-tools', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(SessionIdParam, req.params)
    const info = await resolveSessionInfo(id)
    if (!info) throw new ProtocolError('E_NOT_FOUND', 'session not found', { sessionId: id })
    const scopes: PluginInjectionScope[] = info.botId
      ? injectionScopesForBotKind(info.botKind)
      : ['workspace_sessions', 'all_user_sessions']
    const reloaded = await epochs.reloadEpoch(id, {
      reason: 'user_reload',
      sessionPrivacy: info.privacy,
      botId: info.botId,
      botTemplateId: info.botTemplateId,
      scopes,
    })
    await d.onSessionEpochReloaded?.(id, reloaded.epoch.epochId).catch(() => undefined)
    await audit(p, 'session.reload_tools', 'session', id, {
      previousEpochId: reloaded.previousEpochId,
      epochId: reloaded.epoch.epochId,
      changed: reloaded.changed,
    })
    const summary = await epochs.buildInjectionSummary(id, {
      sessionPrivacy: info.privacy,
      projectId: info.projectId,
      botId: info.botId,
      botTemplateId: info.botTemplateId,
      scopes,
    })
    return {
      ok: true,
      previousEpochId: reloaded.previousEpochId,
      epoch: reloaded.epoch,
      changed: reloaded.changed,
      summary,
    }
  })

  // ── 4. Core Single-Source Slotted Prompt Compiler Endpoint (consumed by DSH host & tools) ──────
  app.post('/api/v1/prompts/compile', async (req) => {
    const caller = await chiefOrClientAuth(req)
    const b = parse(CompilePromptBody, req.body ?? {})
    const info = b.sessionId ? await resolveSessionInfo(b.sessionId) : null
    if (caller.kind === 'token' && caller.agent === true && caller.agentId !== undefined) {
      if (b.botId !== undefined && b.botId !== caller.agentId) {
        throw new ProtocolError('E_FORBIDDEN', 'subordinate bot token may only compile prompts for itself')
      }
      if (info && info.botId !== caller.agentId) {
        throw new ProtocolError('E_FORBIDDEN', 'subordinate bot token cannot inspect another session prompt state')
      }
    }
    const epoch = b.sessionId ? await epochs.getActiveEpoch(b.sessionId) : null
    const overrides = b.sessionId ? await epochs.listSessionOverrides(b.sessionId) : undefined
    return compilePrompt({
      lang: b.lang ?? 'zh',
      botIdentityText: b.botIdentityText,
      userOverrideText: b.userOverrideText,
      epoch,
      officialAllowedTools: b.officialAllowedTools,
      officialToolStyle: b.officialToolStyle ?? 'mcp',
      sessionPrivacy: info?.privacy ?? 'normal',
      scopes: b.scopes,
      botTemplateId: b.botTemplateId ?? info?.botTemplateId,
      sessionOverrides: overrides,
      plugins,
    })
  })

  // ── 5. Unified Widget Summary API (`GET /api/v1/widgets/summary`) ──────────────────────────────
  app.get('/api/v1/widgets/summary', async (req) => {
    await clientAuth(req, 'read')
    const q = parse(WidgetsSummaryQuery, req.query ?? {})
    const widgetIds = q.widgets ? q.widgets.split(',').map((s) => s.trim()).filter(Boolean) : undefined
    const includePrivate = q.includePrivate === 'true' || q.includePrivate === '1'
    return plugins.widgets.buildSummary({
      ...(widgetIds && widgetIds.length > 0 ? { widgetIds } : {}),
      ...(q.limit !== undefined ? { limitPerWidget: q.limit } : {}),
      includePrivate,
    })
  })

  // ── 6. Phase 2A Sidecar Placement, Local-Exec Confirmation, Resume, Storage & Dev Reload ───────
  app.get('/api/v1/plugins/:id/placement', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(PluginIdParam, req.params)
    if (!plugins.getPlugin(id)) throw new ProtocolError('E_NOT_FOUND', `plugin "${id}" not found`, { pluginId: id })
    const sidecars = d.sidecars ?? plugins.sidecars
    const placement = sidecars ? await sidecars.getPlacement(id) : null
    return { placement }
  })

  app.put('/api/v1/plugins/:id/placement', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(PluginIdParam, req.params)
    const sidecars = d.sidecars ?? plugins.sidecars
    if (!sidecars) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'sidecar runtime is not configured')
    const body = parse(
      z.object({
        stateScope: z.enum(['hub_singleton', 'device_workspace']).optional(),
        placementMode: z.enum(['server-unit', 'device-pinned', 'device-workspace', 'remote-http']).optional(),
        hostDeviceId: z.string().min(1).max(120).nullable().optional(),
        endpoint: z.string().url().max(500).nullable().optional(),
        confirmLocalExec: z.boolean().optional(),
      }).strict(),
      req.body ?? {},
    )
    const placement = await sidecars.configurePlacement(id, {
      ...body,
      confirmedBy: p.kind === 'admin' ? 'admin' : p.deviceId,
    })
    await audit(p, 'plugin.placement.update', 'plugin', id, {
      stateScope: placement.stateScope,
      placementMode: placement.placementMode,
      hostDeviceId: placement.hostDeviceId,
    })
    return { ok: true, placement }
  })

  app.post('/api/v1/plugins/:id/confirm-local-exec', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(PluginIdParam, req.params)
    const sidecars = d.sidecars ?? plugins.sidecars
    if (!sidecars) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'sidecar runtime is not configured')
    const placement = await sidecars.confirmLocalExecution(id, p.kind === 'admin' ? 'admin' : p.deviceId)
    await audit(p, 'plugin.confirm_local_exec', 'plugin', id, { placementMode: placement.placementMode })
    return { ok: true, placement }
  })

  app.post('/api/v1/plugins/:id/resume', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(PluginIdParam, req.params)
    const sidecars = d.sidecars ?? plugins.sidecars
    if (!sidecars) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'sidecar runtime is not configured')
    const placement = await sidecars.resume(id)
    await audit(p, 'plugin.sidecar.resume', 'plugin', id, { status: placement.status })
    return { ok: true, placement }
  })

  app.post('/api/v1/plugins/:id/health', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(PluginIdParam, req.params)
    if (!plugins.getPlugin(id)) throw new ProtocolError('E_NOT_FOUND', `plugin "${id}" not found`, { pluginId: id })
    const sidecars = d.sidecars ?? plugins.sidecars
    if (!sidecars) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'sidecar runtime is not configured')
    return sidecars.healthCheck(id)
  })

  app.get('/api/v1/plugins/:id/storage/usage', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(PluginIdParam, req.params)
    if (!plugins.getPlugin(id)) throw new ProtocolError('E_NOT_FOUND', `plugin "${id}" not found`, { pluginId: id })
    const storage = d.storage ?? plugins.storage
    if (!storage) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'plugin storage is not configured')
    return { usage: await storage.getPluginStorageUsage(id) }
  })

  app.get('/api/v1/plugins/:id/blobs/:blobId', async (req, reply) => {
    await clientAuth(req, 'read')
    const { id, blobId } = parse(
      z.object({ id: z.string().min(3).max(85), blobId: z.string().min(1).max(128) }),
      req.params,
    )
    if (!plugins.isEnabled(id)) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${id}" is disabled or uninstalled`, { pluginId: id })
    }
    const storage = d.storage ?? plugins.storage
    if (!storage) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'plugin storage is not configured')
    const rawRange = typeof req.headers.range === 'string' ? req.headers.range.trim() : ''
    const rangeMatch = /^bytes=(\d+)-(\d*)$/.exec(rawRange)
    if (rangeMatch) {
      const start = Number(rangeMatch[1])
      const end = rangeMatch[2] ? Number(rangeMatch[2]) : undefined
      if (!Number.isSafeInteger(start) || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) {
        return reply.code(416).send({ error: { code: 'E_VALIDATION', message: 'invalid byte range' } })
      }
      const reqLen = end !== undefined ? Math.min(4 * 1024 * 1024, end - start + 1) : 1024 * 1024
      const sliced = await storage.blobReadRange(id, blobId, start, reqLen)
      if (!sliced) throw new ProtocolError('E_NOT_FOUND', 'plugin blob not found', { pluginId: id, blobId })
      if (sliced.totalBytes === 0 || start >= sliced.totalBytes) {
        return reply.code(416).header('content-range', `bytes */${sliced.totalBytes}`).send()
      }
      const actualEnd = sliced.chunk.length > 0 ? sliced.offset + sliced.chunk.length - 1 : sliced.offset
      void reply
        .code(206)
        .header('content-type', sliced.meta.mimeType)
        .header('accept-ranges', 'bytes')
        .header('content-range', `bytes ${sliced.offset}-${actualEnd}/${sliced.totalBytes}`)
        .header('content-length', String(sliced.chunk.length))
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, max-age=300')
      return reply.send(sliced.chunk)
    }
    const found = await storage.blobGet(id, blobId)
    if (!found) throw new ProtocolError('E_NOT_FOUND', 'plugin blob not found', { pluginId: id, blobId })
    void reply
      .header('content-type', found.meta.mimeType)
      .header('accept-ranges', 'bytes')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, max-age=300')
    return reply.send(found.data)
  })

  app.post('/api/v1/plugins/dev/reload', async (req) => {
    const p = await clientAuth(req, 'full')
    const body = parse(z.object({ dirs: z.string().max(4_000).optional() }).strict(), req.body ?? {})
    if (!d.devPluginDirs || !d.devPluginDirs.trim()) {
      throw new ProtocolError('E_FORBIDDEN', 'AA_PLUGIN_DEV_DIRS is not configured on this server')
    }
    if (body.dirs !== undefined) {
      assertDevDirsWithinAllowedRoots(body.dirs, d.devPluginDirs)
    }
    const rawDirs = body.dirs ?? d.devPluginDirs
    const result = await loadDevPluginsFromDirs({
      rawDirs,
      plugins,
      sidecars: d.sidecars ?? plugins.sidecars,
    })
    await audit(p, 'plugin.dev.reload', 'plugin', null, {
      scannedCount: result.scannedDirs.length,
      loadedCount: result.loaded.length,
      errorCount: result.errors.length,
    })
    return { ok: true, ...result }
  })

  // ── 7. Phase 2A Declarative SDUI Views & Plugin API Action Dispatch ────────────────────────────
  app.get('/api/v1/plugins/:id/views', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(PluginIdParam, req.params)
    const rec = plugins.getPlugin(id)
    if (!rec) throw new ProtocolError('E_NOT_FOUND', `plugin "${id}" not found`, { pluginId: id })
    if (!rec.enabled) throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${id}" is disabled`, { pluginId: id })
    const ui = rec.manifest.contributes?.ui
    return {
      pluginId: id,
      navItems: (ui?.navItems ?? []).filter((n) => Boolean(n.sdui)).map((n) => ({ id: n.id, label: n.label, route: n.route, sdui: n.sdui })),
      inspectorTabs: (ui?.inspectorTabs ?? []).filter((t) => Boolean(t.sdui)).map((t) => ({ id: t.id, title: t.title, order: t.order, when: t.when, sdui: t.sdui })),
      draftSessionOptions: ui?.draftSessionOptions ?? [],
      homeWidgets: (ui?.homeWidgets ?? []).filter((w) => Boolean(w.sdui)).map((w) => ({ id: w.id, title: w.title, defaultSize: w.defaultSize, sdui: w.sdui })),
      settingsSections: (ui?.settingsSections ?? []).filter((s) => Boolean(s.sdui)).map((s) => ({ id: s.id, title: s.title, group: s.group, sdui: s.sdui })),
    }
  })

  const handlePluginApiRoute = async (req: FastifyRequest): Promise<unknown> => {
    const method = req.method.toUpperCase()
    await clientAuth(req, method === 'GET' ? 'read' : 'write')
    const params = req.params as { id?: string; '*': string }
    const { id } = parse(PluginIdParam, { id: params.id })
    const subPath = String(params['*'] ?? '').replace(/^\/+/, '')
    if (!subPath || !isSafeSduiApiPath(subPath)) {
      throw new ProtocolError('E_VALIDATION', 'invalid plugin API sub-path', { path: subPath })
    }
    const rec = plugins.getPlugin(id)
    if (!rec) throw new ProtocolError('E_NOT_FOUND', `plugin "${id}" not found`, { pluginId: id })
    if (!rec.enabled) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${id}" is disabled or uninstalled`, { pluginId: id })
    }
    if (rec.trustTier !== 'official' && !(rec.manifest.permissions ?? []).includes('routes:http')) {
      throw new ProtocolError('E_FORBIDDEN', `plugin "${id}" lacks required permission "routes:http"`, {
        pluginId: id,
        permission: 'routes:http',
      })
    }
    const safeQuery = (sanitizeCapabilityPayload(req.query ?? {}) ?? {}) as Record<string, unknown>
    const safeBody = (sanitizeCapabilityPayload(req.body ?? {}) ?? {}) as Record<string, unknown>
    // Try registered in-process HTTP/SDUI handler first (`http:<METHOD>:<path>`, `http:<path>`, or wildcard `http:*`), then Sidecar RPC `http.handle`.
    const inProcHandler =
      plugins.getToolHandler(id, `http:${method}:${subPath}`)
      ?? plugins.getToolHandler(id, `http:${subPath}`)
      ?? plugins.getToolHandler(id, `http:${method}:*`)
      ?? plugins.getToolHandler(id, 'http:*')
    if (inProcHandler) {
      return inProcHandler(
        {
          method,
          path: subPath,
          query: safeQuery,
          body: safeBody,
        },
        freezeVerifiedContext({ callerActor: `plugin:${id}` }),
      )
    }
    const sidecars = d.sidecars ?? plugins.sidecars
    if (rec.runtimeKind === 'out-of-proc-sidecar' && sidecars) {
      return sidecars.callMethod(id, 'http.handle', {
        method,
        path: subPath,
        query: safeQuery,
        body: safeBody,
      })
    }
    throw new ProtocolError('E_NOT_FOUND', `plugin "${id}" has no handler for ${method} /api/${subPath}`, {
      pluginId: id,
      method,
      path: subPath,
    })
  }

  app.get('/api/v1/plugins/:id/api/*', handlePluginApiRoute)
  app.post('/api/v1/plugins/:id/api/*', handlePluginApiRoute)
  app.patch('/api/v1/plugins/:id/api/*', handlePluginApiRoute)
  app.delete('/api/v1/plugins/:id/api/*', handlePluginApiRoute)
}
