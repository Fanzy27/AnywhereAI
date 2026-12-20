/**
 * HTTP Routes for Microkernel Plugins, Third-Party MCP Gateway `aa`, Session Injection Summary /
 * Overrides / Tool Epoch Reload, Core Prompt Compiler, and Unified Widget Summary.
 *
 * Strictly domain-agnostic microkernel routes (0.2.0 Phase 1).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { Id, ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
import type { Principal } from '../../auth/service.ts'
import { compilePrompt } from '../prompt-compiler.ts'
import type { PluginMcpGateway } from './mcp-gateway.ts'
import type { PluginManager } from './manager.ts'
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
}
