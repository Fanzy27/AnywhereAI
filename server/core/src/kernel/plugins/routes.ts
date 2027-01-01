/**
 * HTTP Routes for Microkernel Plugins, Third-Party MCP Gateway `aa`, Session Injection Summary /
 * Overrides / Tool Epoch Reload, Core Prompt Compiler, and Unified Widget Summary.
 *
 * Strictly domain-agnostic microkernel routes (0.2.0 Phase 1).
 */
import { existsSync, realpathSync, statSync, createReadStream } from 'node:fs'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  Id,
  MAX_PLUGIN_MIGRATION_BYTES,
  PluginMigrationExportRequestSchema,
  PluginMigrationImportRequestSchema,
  PluginMigrationResyncRequestSchema,
  ProtocolError,
  isSafeSduiApiPath,
  issuesOf,
  type JsonValue,
} from '@anywhereai/protocol'
import type { Principal } from '../../auth/service.ts'
import { compilePromptAsync } from '../prompt-compiler.ts'
import { freezeVerifiedContext, sanitizeCapabilityPayload } from './capability-registry.ts'
import { assertDevDirsWithinAllowedRoots, loadDevPluginsFromDirs } from './dev-loader.ts'
import type { PluginMcpGateway } from './mcp-gateway.ts'
import type { PluginManager } from './manager.ts'
import type { PluginMigrationService } from './migration.ts'
import { inspectAaplugArchive, MAX_AAPLUG_ARCHIVE_BYTES } from './archive.ts'
import type { PluginRegistryService } from './registry.ts'
import type { SidecarHostManager } from './sidecar.ts'
import type { PluginStorageService } from './storage.ts'
import { injectionScopesForBotKind, type ToolEpochService } from './tool-epochs.ts'
import type { PluginInjectionScope, PluginManifest, PluginTrustTier } from './types.ts'

const PluginIdParam = z.object({ id: z.string().min(3).max(85) })
const SessionIdParam = z.object({ id: Id })

const InstallPluginBody = z.object({
  manifest: z.record(z.string(), z.unknown()),
  trustTier: z.enum(['community_local']).optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
})

const UninstallPluginBody = z.object({
  mode: z.enum(['keep_data', 'purge']).default('keep_data'),
  cascade: z.boolean().optional(),
})

const EnablePluginBody = z.object({
  enableDependencies: z.boolean().optional(),
}).default({})

const DisablePluginBody = z.object({
  cascade: z.boolean().optional(),
}).default({})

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
  migration?: PluginMigrationService | undefined
  registry?: PluginRegistryService | undefined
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
  completeAssistantPrompt?: (input: {
    systemPrompt: string
    userPrompt: string
    maxTokens?: number
  }) => Promise<{ configured: boolean; text?: string; model?: string }>
}

function bearerOf(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization
  return typeof h === 'string' && h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined
}

const PLUGIN_WEB_MIME_MAP: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
}

const SAFE_INLINE_BLOB_MIMES: ReadonlySet<string> = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'text/plain',
  'application/json',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'video/mp4',
  'video/webm',
])

function parseSingleByteRange(rawRange: string, totalBytes: number): { kind: 'ok'; start: number; end: number } | { kind: 'invalid' } {
  const clean = rawRange.trim()
  if (!/^bytes=/i.test(clean)) return { kind: 'invalid' }
  const spec = clean.slice('bytes='.length).trim()
  // Reject multi-range specs or empty spec
  if (!spec || spec.includes(',')) return { kind: 'invalid' }
  if (totalBytes <= 0) return { kind: 'invalid' }

  // Suffix range: bytes=-N
  const suffixMatch = /^-(\d+)$/.exec(spec)
  if (suffixMatch) {
    const suffixLen = Number(suffixMatch[1])
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { kind: 'invalid' }
    const start = Math.max(0, totalBytes - suffixLen)
    return { kind: 'ok', start, end: totalBytes - 1 }
  }

  // Standard or open-ended range: bytes=start-end or bytes=start-
  const stdMatch = /^(\d+)-(\d*)$/.exec(spec)
  if (!stdMatch) return { kind: 'invalid' }
  const start = Number(stdMatch[1])
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) return { kind: 'invalid' }
  const end = stdMatch[2] ? Math.min(totalBytes - 1, Number(stdMatch[2])) : totalBytes - 1
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'invalid' }
  return { kind: 'ok', start, end }
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

function extractAllSessionIdsFromPluginRequest(req: FastifyRequest, subPath?: string): {
  sessionIds: string[]
  primarySessionId?: string
} {
  const found: string[] = []
  const pushValid = (raw: string, source: string): void => {
    const trimmed = raw.trim()
    if (!trimmed) return
    if (trimmed.includes(',') || !SAFE_SESSION_ID_RE.test(trimmed)) {
      throw new ProtocolError('E_VALIDATION', `invalid sessionId in ${source}`)
    }
    found.push(trimmed)
  }

  if (subPath) {
    const re = /(?:^|\/)sessions\/([^/]+)(?:\/|$)/g
    let m: RegExpExecArray | null
    while ((m = re.exec(subPath)) !== null) {
      if (m[1]) {
        let decoded: string
        try {
          decoded = decodeURIComponent(m[1])
        } catch {
          throw new ProtocolError('E_VALIDATION', 'malformed sessionId encoding in path')
        }
        pushValid(decoded, 'path')
      }
    }
  }

  const q = req.query as Record<string, unknown> | undefined
  if (q && q['sessionId'] !== undefined) {
    const qv = q['sessionId']
    if (typeof qv === 'string') {
      pushValid(qv, 'query')
    } else if (Array.isArray(qv)) {
      for (const item of qv) {
        if (typeof item !== 'string') throw new ProtocolError('E_VALIDATION', 'invalid query sessionId')
        pushValid(item, 'query')
      }
    } else {
      throw new ProtocolError('E_VALIDATION', 'invalid query sessionId')
    }
  }

  for (const hdrName of ['x-aa-session-id', 'x-session-id'] as const) {
    const hdr = req.headers[hdrName]
    if (hdr === undefined) continue
    if (Array.isArray(hdr)) {
      throw new ProtocolError('E_VALIDATION', `duplicate ${hdrName} header is forbidden`)
    }
    if (typeof hdr === 'string' && hdr.trim()) {
      pushValid(hdr, `header:${hdrName}`)
    }
  }

  const body = req.body as Record<string, unknown> | undefined
  if (body && typeof body === 'object' && !Array.isArray(body) && body['sessionId'] !== undefined && body['sessionId'] !== null) {
    if (typeof body['sessionId'] !== 'string') {
      throw new ProtocolError('E_VALIDATION', 'invalid body sessionId')
    }
    pushValid(body['sessionId'], 'body')
  }

  const unique = [...new Set(found)]
  if (unique.length > 1) {
    throw new ProtocolError('E_FORBIDDEN', 'conflicting sessionId values across path, query, headers, and body', {
      sessionIds: unique,
    })
  }
  return {
    sessionIds: unique,
    ...(unique[0] ? { primarySessionId: unique[0] } : {}),
  }
}

function resolveSafeStaticWebAsset(webRoot: string, rawSubPath: string): string | null {
  const clean = rawSubPath.replace(/^\/+/, '')
  if (!clean || clean.length > 512) return null
  if (/[\x00-\x1f\x7f\\:]/.test(clean)) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(clean)
  } catch {
    return null
  }
  if (/[\x00-\x1f\x7f\\:]/.test(decoded) || decoded.startsWith('/')) return null
  const segments = decoded.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) return null
  try {
    if (!existsSync(webRoot)) return null
    const realRoot = realpathSync(webRoot)
    const candidate = resolve(realRoot, decoded)
    if (!existsSync(candidate)) return null
    const realCandidate = realpathSync(candidate)
    const rel = relative(realRoot, realCandidate)
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.startsWith(sep)) return null
    const st = statSync(realCandidate)
    if (!st.isFile()) return null
    return realCandidate
  } catch {
    return null
  }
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
      trustTier: 'community_local',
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
    const b = parse(EnablePluginBody, req.body ?? {})
    const plugin = await plugins.enable(id, { enableDependencies: b.enableDependencies })
    await audit(p, 'plugin.enable', 'plugin', id, { version: plugin.version, enableDependencies: Boolean(b.enableDependencies) })
    return { ok: true, plugin }
  })

  app.post('/api/v1/plugins/:id/disable', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(PluginIdParam, req.params)
    const b = parse(DisablePluginBody, req.body ?? {})
    const plugin = await plugins.disable(id, { cascade: b.cascade })
    await audit(p, 'plugin.disable', 'plugin', id, { version: plugin.version, cascade: Boolean(b.cascade) })
    return { ok: true, plugin }
  })

  app.post('/api/v1/plugins/:id/uninstall', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(PluginIdParam, req.params)
    const b = parse(UninstallPluginBody, req.body ?? {})
    const res = await plugins.uninstall(id, { mode: b.mode, cascade: b.cascade })
    await audit(p, 'plugin.uninstall', 'plugin', id, { mode: b.mode, dataState: res.dataState, cascade: Boolean(b.cascade) })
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
    if (b.sessionId && !info) {
      throw new ProtocolError('E_NOT_FOUND', `session "${b.sessionId}" not found`, { sessionId: b.sessionId })
    }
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
    return compilePromptAsync({
      lang: b.lang ?? 'zh',
      sessionId: b.sessionId,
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
    const body = parse(
      z.object({
        hostDeviceId: z.string().min(1).max(120).nullable().optional(),
        placementMode: z.enum(['server-unit', 'device-pinned', 'device-workspace', 'remote-http']).optional(),
      }).strict(),
      req.body ?? {},
    )
    const placement = await sidecars.confirmLocalExecution(id, p.kind === 'admin' ? 'admin' : p.deviceId, body)
    await audit(p, 'plugin.confirm_local_exec', 'plugin', id, {
      placementMode: placement.placementMode,
      hostDeviceId: placement.hostDeviceId,
    })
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

  const assertPluginSessionPrivacyAllowed = async (
    principal: Principal,
    pluginId: string,
    sessionIds: readonly string[],
    surface: 'api' | 'blob' | 'web',
  ): Promise<'normal' | 'private' | 'sensitive' | undefined> => {
    if (sessionIds.length === 0) return undefined
    const rec = plugins.getPlugin(pluginId)
    let resolvedPrivacy: 'normal' | 'private' | 'sensitive' | undefined
    for (const sessionId of sessionIds) {
      const info = await resolveSessionInfo(sessionId)
      if (!info) {
        throw new ProtocolError('E_NOT_FOUND', `session "${sessionId}" not found`, { sessionId, pluginId, surface })
      }
      if (info.privacy === 'sensitive' && rec?.trustTier !== 'official') {
        await audit(principal, 'plugin.privacy_blocked', 'session', sessionId, {
          pluginId,
          surface,
          sessionPrivacy: 'sensitive',
          reason: 'sensitive_session_privacy_gate',
        }).catch(() => undefined)
        throw new ProtocolError(
          'E_FORBIDDEN',
          `Non-official plugin "${pluginId}" access (${surface}) is blocked in sensitive sessions`,
          {
            pluginId,
            sessionId,
            surface,
            sessionPrivacy: 'sensitive',
            reason: 'sensitive_session_privacy_gate',
          },
        )
      }
      resolvedPrivacy = info.privacy
    }
    return resolvedPrivacy
  }

  const handlePluginBlob = async (req: FastifyRequest, reply: FastifyReply, isHead: boolean): Promise<unknown> => {
    const p = await clientAuth(req, 'read')
    const { id, blobId } = parse(
      z.object({ id: z.string().min(3).max(85), blobId: z.string().min(2).max(128) }),
      req.params,
    )
    if (!plugins.isEnabled(id)) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${id}" is disabled or uninstalled`, { pluginId: id })
    }
    const { sessionIds } = extractAllSessionIdsFromPluginRequest(req)
    await assertPluginSessionPrivacyAllowed(p, id, sessionIds, 'blob')
    const storage = d.storage ?? plugins.storage
    if (!storage) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'plugin storage is not configured')

    const info = await storage.blobMeta(id, blobId)
    if (!info) throw new ProtocolError('E_NOT_FOUND', 'plugin blob not found', { pluginId: id, blobId })

    const etag = `"${info.meta.sha256}"`
    const rawRange = typeof req.headers.range === 'string' ? req.headers.range.trim() : ''
    const ifNoneMatch = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : ''
    if (!rawRange && ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch === '*')) {
      return reply
        .code(304)
        .header('etag', etag)
        .header('accept-ranges', 'bytes')
        .header('vary', 'Authorization')
        .header('cache-control', 'private, max-age=300')
        .send()
    }

    const mimeLower = info.meta.mimeType.split(';')[0]!.trim().toLowerCase()
    const forceAttachment = !SAFE_INLINE_BLOB_MIMES.has(mimeLower)

    if (isHead) {
      void reply
        .code(200)
        .header('content-type', info.meta.mimeType)
        .header('content-length', String(info.totalBytes))
        .header('accept-ranges', 'bytes')
        .header('etag', etag)
        .header('x-content-sha256', info.meta.sha256)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('vary', 'Authorization')
        .header('cache-control', 'private, max-age=300')
      if (forceAttachment) void reply.header('content-disposition', 'attachment')
      return reply.send()
    }

    if (rawRange) {
      const parsedRange = parseSingleByteRange(rawRange, info.totalBytes)
      if (parsedRange.kind === 'invalid') {
        return reply
          .code(416)
          .header('accept-ranges', 'bytes')
          .header('content-range', `bytes */${info.totalBytes}`)
          .header('x-content-type-options', 'nosniff')
          .header('cache-control', 'no-store')
          .send({ error: { code: 'E_VALIDATION', message: 'invalid or unsatisfiable byte range' } })
      }
      const opened = await storage.openBlobReadStream(id, blobId, {
        start: parsedRange.start,
        end: parsedRange.end,
      })
      if (!opened) throw new ProtocolError('E_NOT_FOUND', 'plugin blob not found', { pluginId: id, blobId })
      const chunkLen = opened.end - opened.start + 1
      const streamEtag = `"${opened.meta.sha256}"`
      void reply
        .code(206)
        .header('content-type', opened.meta.mimeType)
        .header('accept-ranges', 'bytes')
        .header('content-range', `bytes ${opened.start}-${opened.end}/${opened.totalBytes}`)
        .header('content-length', String(chunkLen))
        .header('etag', streamEtag)
        .header('x-content-sha256', opened.meta.sha256)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('vary', 'Authorization')
        .header('cache-control', 'private, max-age=300')
      if (forceAttachment) void reply.header('content-disposition', 'attachment')
      return reply.send(opened.stream)
    }

    const opened = await storage.openBlobReadStream(id, blobId)
    if (!opened) throw new ProtocolError('E_NOT_FOUND', 'plugin blob not found', { pluginId: id, blobId })
    const streamEtag = `"${opened.meta.sha256}"`
    void reply
      .code(200)
      .header('content-type', opened.meta.mimeType)
      .header('content-length', String(opened.totalBytes))
      .header('accept-ranges', 'bytes')
      .header('etag', streamEtag)
      .header('x-content-sha256', opened.meta.sha256)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('vary', 'Authorization')
      .header('cache-control', 'private, max-age=300')
    if (forceAttachment) void reply.header('content-disposition', 'attachment')
    return reply.send(opened.stream)
  }

  app.route({
    method: 'HEAD',
    url: '/api/v1/plugins/:id/blobs/:blobId',
    handler: async (req, reply) => handlePluginBlob(req, reply, true),
  })
  app.route({
    method: 'GET',
    url: '/api/v1/plugins/:id/blobs/:blobId',
    exposeHeadRoute: false,
    handler: async (req, reply) => handlePluginBlob(req, reply, false),
  })

  // Static web assets for `sandboxed-webview` plugins (consumed by Desktop `aa-plugin://` proxy & Web sandbox host).
  // Served strictly with `sandbox` CSP + `Content-Disposition: attachment` + `no-store` so plugin HTML/SVG can NEVER
  // execute scripts directly on the Core / Web UI origin.
  app.get('/api/v1/plugins/:id/web/*', async (req, reply) => {
    const p = await clientAuth(req, 'read')
    const params = req.params as { id?: string; '*': string }
    const { id } = parse(PluginIdParam, { id: params.id })
    if (!plugins.isEnabled(id)) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${id}" is disabled or uninstalled`, { pluginId: id })
    }
    const { sessionIds } = extractAllSessionIdsFromPluginRequest(req)
    await assertPluginSessionPrivacyAllowed(p, id, sessionIds, 'web')
    const webRoot = plugins.getPluginWebAssetsDir(id)
    if (!webRoot) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${id}" has no registered web assets`, { pluginId: id })
    }
    const subPath = String(params['*'] ?? '')
    const resolvedFile = resolveSafeStaticWebAsset(webRoot, subPath)
    if (!resolvedFile) {
      throw new ProtocolError('E_NOT_FOUND', 'plugin web asset not found', { pluginId: id, path: subPath })
    }
    const ext = extname(resolvedFile).toLowerCase()
    const mime = PLUGIN_WEB_MIME_MAP[ext] ?? 'application/octet-stream'
    let size: number
    try {
      size = statSync(resolvedFile).size
    } catch {
      throw new ProtocolError('E_NOT_FOUND', 'plugin web asset not found', { pluginId: id, path: subPath })
    }
    void reply
      .code(200)
      .header('content-type', mime)
      .header('content-length', String(size))
      .header('content-disposition', 'attachment')
      .header('x-content-type-options', 'nosniff')
      .header('cross-origin-resource-policy', 'same-origin')
      .header('referrer-policy', 'no-referrer')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('vary', 'Authorization')
      .header('cache-control', 'private, no-store')
    return reply.send(createReadStream(resolvedFile))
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
      navItems: (ui?.navItems ?? []).filter((n) => Boolean(n.sdui || n.view)).map((n) => ({ id: n.id, label: n.label, route: n.route, ...(n.sdui ? { sdui: n.sdui } : {}), ...(n.view ? { view: n.view } : {}) })),
      workspaceViewers: ui?.workspaceViewers ?? [],
      linkSchemes: ui?.linkSchemes ?? [],
      inspectorTabs: (ui?.inspectorTabs ?? []).filter((t) => Boolean(t.sdui || t.view)).map((t) => ({
        id: t.id,
        title: t.title,
        order: t.order,
        ...(t.replacesCoreTab ? { replacesCoreTab: t.replacesCoreTab } : {}),
        ...(t.when ? { when: t.when } : {}),
        ...(t.sdui ? { sdui: t.sdui } : {}),
        ...(t.view ? { view: t.view } : {}),
      })),
      draftSessionOptions: ui?.draftSessionOptions ?? [],
      homeWidgets: (ui?.homeWidgets ?? []).filter((w) => Boolean(w.sdui)).map((w) => ({ id: w.id, title: w.title, defaultSize: w.defaultSize, sdui: w.sdui })),
      settingsSections: (ui?.settingsSections ?? []).filter((s) => Boolean(s.sdui)).map((s) => ({ id: s.id, title: s.title, group: s.group, sdui: s.sdui })),
      ...(ui?.settingsWorkbench ? { settingsWorkbench: ui.settingsWorkbench } : {}),
    }
  })

  const handlePluginApiRoute = async (req: FastifyRequest): Promise<unknown> => {
    const method = req.method.toUpperCase()
    const p = await clientAuth(req, method === 'GET' ? 'read' : 'write')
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
    const { sessionIds, primarySessionId: sessionId } = extractAllSessionIdsFromPluginRequest(req, subPath)
    const sessionPrivacy = await assertPluginSessionPrivacyAllowed(p, id, sessionIds, 'api')
    const rawBodyObj = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
      ? (req.body as Record<string, unknown>)
      : undefined
    const verifiedHumanDecisionId =
      (p.kind === 'admin' || (p.kind === 'token' && p.agent !== true))
      && typeof rawBodyObj?.['humanDecisionId'] === 'string'
      && rawBodyObj['humanDecisionId'].trim().length > 0
      && rawBodyObj['humanDecisionId'].trim().length <= 128
        ? rawBodyObj['humanDecisionId'].trim()
        : undefined
    const safeQuery = (sanitizeCapabilityPayload(req.query ?? {}) ?? {}) as Record<string, unknown>
    const safeBody = (sanitizeCapabilityPayload(req.body ?? {}) ?? {}) as Record<string, unknown>
    if (verifiedHumanDecisionId) {
      safeBody['humanDecisionId'] = verifiedHumanDecisionId
    }
    const verifiedCtx = freezeVerifiedContext({
      callerActor: `plugin:${id}`,
      ...(sessionId ? { sessionId } : {}),
      ...(sessionPrivacy ? { sessionPrivacy } : {}),
    })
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
        verifiedCtx,
      )
    }
    const sidecars = d.sidecars ?? plugins.sidecars
    if (rec.runtimeKind === 'out-of-proc-sidecar' && sidecars) {
      return sidecars.callMethod(id, 'http.handle', {
        method,
        path: subPath,
        query: safeQuery,
        body: safeBody,
        _verifiedContext: verifiedCtx,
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

  // Domain-agnostic AI assistant completion helper for enabled plugins (strictly auth + rate-limit + sensitive-session gated).
  app.post('/api/v1/plugins/:id/ai/assist', async (req) => {
    d.rateLimitHit?.(`plugin_ai_assist:${req.ip}`)
    const p = await clientAuth(req, 'write')
    const { id } = parse(PluginIdParam, req.params)
    const rec = plugins.getPlugin(id)
    if (!rec) throw new ProtocolError('E_NOT_FOUND', `plugin "${id}" not found`, { pluginId: id })
    if (!rec.enabled) throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${id}" is disabled or uninstalled`, { pluginId: id })
    const { sessionIds } = extractAllSessionIdsFromPluginRequest(req)
    await assertPluginSessionPrivacyAllowed(p, id, sessionIds, 'api')
    const body = parse(
      z.object({
        systemPrompt: z.string().min(1).max(16_000),
        userPrompt: z.string().min(1).max(32_000),
        maxTokens: z.number().int().min(128).max(3000).optional(),
        sessionId: Id.optional(),
      }).strict(),
      req.body ?? {},
    )
    if (!d.completeAssistantPrompt) {
      return { ok: true, configured: false }
    }
    const out = await d.completeAssistantPrompt({
      systemPrompt: body.systemPrompt,
      userPrompt: body.userPrompt,
      ...(body.maxTokens ? { maxTokens: body.maxTokens } : {}),
    })
    await d.audit?.(p, 'plugin.ai_assist', 'plugin', id, {
      sessionId: body.sessionId ?? null,
      promptChars: body.userPrompt.length,
      configured: out.configured,
    })
    return { ok: true, ...out }
  })

  // ── 8. Phase 4 Symmetric Plugin Data Migration API (`export` / `import` / `full-resync`) ───────
  // Authenticate (`full` scope) & rate-limit inside `preParsing` BEFORE Fastify buffers or parses up to
  // 16.25 MiB of JSON body, preventing unauthenticated OOM DoS on low-memory hosts.
  const authedMigrationPrincipals = new WeakMap<FastifyRequest, Principal>()
  const migrationPreParsing = async (req: FastifyRequest, _reply: unknown, payload: unknown) => {
    d.rateLimitHit?.(`migration:${req.ip}`)
    const p = await clientAuth(req, 'full')
    authedMigrationPrincipals.set(req, p)
    return payload
  }

  app.post(
    '/api/v1/plugins/:id/migration/export',
    { preParsing: migrationPreParsing },
    async (req) => {
      const p = authedMigrationPrincipals.get(req) ?? (await clientAuth(req, 'full'))
      const { id } = parse(PluginIdParam, req.params)
      if (!d.migration) {
        throw new ProtocolError('E_UNSUPPORTED_METHOD', 'plugin migration service is not configured')
      }
      const { sessionIds } = extractAllSessionIdsFromPluginRequest(req)
      const sessionPrivacy = await assertPluginSessionPrivacyAllowed(p, id, sessionIds, 'api')
      const body = parse(PluginMigrationExportRequestSchema, req.body ?? {})
      const res = await d.migration.exportPlugin(id, {
        includeSensitive: body.includeSensitive,
        sessionPrivacy,
      })
      await audit(p, 'plugin.migration.export', 'plugin', id, {
        method: res.method,
        includeSensitive: body.includeSensitive,
        byteLength: res.byteLength,
        counts: res.bundle.counts ?? {},
      })
      return res
    },
  )

  app.post(
    '/api/v1/plugins/:id/migration/import',
    { bodyLimit: MAX_PLUGIN_MIGRATION_BYTES + 256 * 1024, preParsing: migrationPreParsing },
    async (req) => {
      const p = authedMigrationPrincipals.get(req) ?? (await clientAuth(req, 'full'))
      const { id } = parse(PluginIdParam, req.params)
      if (!d.migration) {
        throw new ProtocolError('E_UNSUPPORTED_METHOD', 'plugin migration service is not configured')
      }
      const { sessionIds } = extractAllSessionIdsFromPluginRequest(req)
      const sessionPrivacy = await assertPluginSessionPrivacyAllowed(p, id, sessionIds, 'api')
      const body = parse(PluginMigrationImportRequestSchema, req.body ?? {})
      const res = await d.migration.importPlugin(id, {
        bundle: body.bundle,
        mode: body.mode,
        allowSensitive: body.allowSensitive,
        dryRun: body.dryRun,
        sessionPrivacy,
      })
      await audit(p, 'plugin.migration.import', 'plugin', id, {
        method: res.method,
        mode: res.mode,
        dryRun: res.dryRun,
        allowSensitive: body.allowSensitive,
        imported: res.imported,
        skipped: res.skipped ?? {},
      })
      return res
    },
  )

  app.post(
    '/api/v1/plugins/:id/migration/full-resync',
    { preParsing: migrationPreParsing },
    async (req) => {
      const p = authedMigrationPrincipals.get(req) ?? (await clientAuth(req, 'full'))
      const { id } = parse(PluginIdParam, req.params)
      if (!d.migration) {
        throw new ProtocolError('E_UNSUPPORTED_METHOD', 'plugin migration service is not configured')
      }
      const { sessionIds } = extractAllSessionIdsFromPluginRequest(req)
      const sessionPrivacy = await assertPluginSessionPrivacyAllowed(p, id, sessionIds, 'api')
      const body = parse(PluginMigrationResyncRequestSchema, req.body ?? {})
      const res = await d.migration.fullResyncPlugin(id, {
        reason: body.reason,
        resetExpiredCursor: body.resetExpiredCursor,
        sessionPrivacy,
      })
      await audit(p, 'plugin.migration.full_resync', 'plugin', id, {
        method: res.method,
        cursorsReset: res.cursorsReset,
        resynced: res.resynced ?? {},
      })
      return res
    },
  )

  // ── 9. Phase 5 GitHub-Native Plugin Marketplace, Sideloading, Kill-Switch, Archived Data & Profile ──
  const requireRegistry = (): PluginRegistryService => {
    if (!d.registry) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', 'plugin marketplace registry is not configured')
    }
    return d.registry
  }

  const authedArchivePrincipals = new WeakMap<FastifyRequest, Principal>()
  const archiveUploadPreParsing = async (req: FastifyRequest, _reply: unknown, payload: unknown) => {
    d.rateLimitHit?.(`plugin_archive:${req.ip}`)
    const p = await clientAuth(req, 'full')
    authedArchivePrincipals.set(req, p)
    return payload
  }

  const authedProfilePrincipals = new WeakMap<FastifyRequest, Principal>()
  const profileImportPreParsing = async (req: FastifyRequest, _reply: unknown, payload: unknown) => {
    d.rateLimitHit?.(`plugin_profile:${req.ip}`)
    const p = await clientAuth(req, 'full')
    authedProfilePrincipals.set(req, p)
    return payload
  }

  // Max base64 body for a 50 MiB .aaplug archive (~67 MiB JSON envelope)
  const MAX_AAPLUG_BASE64_BODY_LIMIT = Math.ceil((MAX_AAPLUG_ARCHIVE_BYTES * 4) / 3) + 512 * 1024
  const MAX_PROFILE_IMPORT_BYTES = 512 * 1024
  const MAX_CONCURRENT_ARCHIVE_UNPACKS = 2
  let activeArchiveUnpacks = 0

  const withArchiveUnpackSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activeArchiveUnpacks >= MAX_CONCURRENT_ARCHIVE_UNPACKS) {
      throw new ProtocolError('E_RATE_LIMITED', 'too many concurrent .aaplug archive inspections; retry shortly')
    }
    activeArchiveUnpacks++
    try {
      return await fn()
    } finally {
      activeArchiveUnpacks--
    }
  }

  const decodeStrictBase64Archive = (rawBase64: string): Buffer => {
    const clean = rawBase64.replace(/\s+/g, '')
    if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
      throw new ProtocolError('E_VALIDATION', 'archiveBase64 must be valid base64')
    }
    const buf = Buffer.from(clean, 'base64')
    if (buf.byteLength === 0 || buf.byteLength > MAX_AAPLUG_ARCHIVE_BYTES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `archive exceeds maximum size of ${MAX_AAPLUG_ARCHIVE_BYTES} bytes`)
    }
    return buf
  }

  app.get('/api/v1/plugins/marketplace/discover', async (req) => {
    const q = parse(
      z.object({
        search: z.string().max(200).optional(),
        category: z.string().max(64).optional(),
        tier: z.string().max(32).optional(),
        refresh: z.enum(['true', 'false', '1', '0']).optional(),
      }),
      req.query ?? {},
    )
    const refresh = q.refresh === 'true' || q.refresh === '1'
    await clientAuth(req, refresh ? 'write' : 'read')
    const reg = requireRegistry()
    return reg.buildDiscoverCatalog({
      search: q.search,
      category: q.category,
      tier: q.tier,
      refresh,
    })
  })

  app.get('/api/v1/plugins/marketplace/sources', async (req) => {
    await clientAuth(req, 'read')
    const reg = requireRegistry()
    return { sources: await reg.listSources() }
  })

  app.post('/api/v1/plugins/marketplace/sources', async (req, reply) => {
    const p = await clientAuth(req, 'full')
    const reg = requireRegistry()
    const body = parse(
      z.object({
        sourceId: z.string().min(2).max(64),
        name: z.string().min(1).max(120),
        baseUrl: z.string().min(8).max(512),
        publicKeys: z.record(z.string(), z.string().min(32).max(4096)),
        mirrorUrls: z.array(z.string().min(8).max(512)).max(10).optional(),
        enabled: z.boolean().optional(),
      }).strict(),
      req.body ?? {},
    )
    const source = await reg.upsertSource(body)
    await audit(p, 'plugin.registry.source.upsert', 'registry_source', source.sourceId, {
      baseUrl: source.baseUrl,
      keyIds: Object.keys(source.publicKeys),
    })
    reply.code(201)
    return { ok: true, source }
  })

  app.delete('/api/v1/plugins/marketplace/sources/:sourceId', async (req) => {
    const p = await clientAuth(req, 'full')
    const reg = requireRegistry()
    const { sourceId } = parse(z.object({ sourceId: z.string().min(2).max(64) }), req.params)
    const res = await reg.deleteSource(sourceId)
    await audit(p, 'plugin.registry.source.delete', 'registry_source', sourceId, {})
    return res
  })

  app.post('/api/v1/plugins/marketplace/sources/:sourceId/sync', async (req) => {
    const p = await clientAuth(req, 'full')
    const reg = requireRegistry()
    const { sourceId } = parse(z.object({ sourceId: z.string().min(2).max(64) }), req.params)
    const synced = await reg.syncIndex(sourceId)
    await audit(p, 'plugin.registry.source.sync', 'registry_source', sourceId, {
      serial: synced.index.serial,
      pluginCount: synced.index.plugins.length,
      expired: synced.expired,
    })
    return { ok: true, ...synced }
  })

  app.post(
    '/api/v1/plugins/marketplace/preview',
    { bodyLimit: MAX_AAPLUG_BASE64_BODY_LIMIT, preParsing: archiveUploadPreParsing },
    async (req) => {
      authedArchivePrincipals.get(req) ?? (await clientAuth(req, 'full'))
      const reg = requireRegistry()
      const body = parse(
        z.object({
          pluginId: z.string().min(3).max(85).optional(),
          sourceId: z.string().min(2).max(64).optional(),
          version: z.string().min(1).max(64).optional(),
          repoSpec: z.string().min(3).max(260).optional(),
          manifest: z.record(z.string(), z.unknown()).optional(),
          archiveBase64: z.string().min(16).optional(),
          origin: z.enum(['builtin', 'featured', 'registry', 'sideload_repo', 'sideload_archive']).optional(),
        }).strict(),
        req.body ?? {},
      )

      if (body.archiveBase64) {
        return withArchiveUnpackSlot(async () => {
          const archiveBuf = decodeStrictBase64Archive(body.archiveBase64!)
          const inspected = await inspectAaplugArchive(archiveBuf)
          const depCatalog = await reg.buildDepCatalogMap()
          return {
            ok: true,
            archiveSha256: inspected.archiveSha256,
            manifestSha256: inspected.manifestSha256,
            fileCount: inspected.fileCount,
            totalExtractedBytes: inspected.totalExtractedBytes,
            preview: reg.computeInstallImpactPreview(inspected.manifest, {
              trustTier: 'community_local',
              origin: 'sideload_archive',
              reviewed: false,
              depCatalog,
            }),
          }
        })
      }

      if (body.repoSpec) {
        return withArchiveUnpackSlot(async () => {
          const res = await reg.previewGitHubRepoSideload({ repoSpec: body.repoSpec! })
          return { ok: true, ...res }
        })
      }

      if (body.manifest) {
        const serialized = JSON.stringify(body.manifest)
        if (Buffer.byteLength(serialized, 'utf8') > 512 * 1024) {
          throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'manifest payload exceeds 512 KiB limit')
        }
        const rawManifest = body.manifest as unknown as PluginManifest
        const depCatalog = await reg.buildDepCatalogMap()
        // Never grant `official` trustTier to untrusted caller-supplied manifest JSON
        return {
          ok: true,
          preview: reg.computeInstallImpactPreview(rawManifest, {
            trustTier: 'community_local',
            origin: body.origin === 'builtin' ? 'registry' : (body.origin ?? 'registry'),
            reviewed: false,
            depCatalog,
          }),
        }
      }

      if (body.pluginId) {
        const depCatalog = await reg.buildDepCatalogMap()
        const builtin = plugins.getBuiltinRegistration(body.pluginId)
        if (builtin) {
          return {
            ok: true,
            preview: reg.computeInstallImpactPreview(builtin.manifest, {
              trustTier: 'official',
              origin: 'builtin',
              reviewed: true,
              depCatalog,
            }),
          }
        }
        if (body.sourceId === 'featured-local') {
          const feat = reg.getFeaturedPlugin(body.pluginId)
          if (!feat) {
            throw new ProtocolError('E_NOT_FOUND', `featured plugin "${body.pluginId}" not found`, {
              pluginId: body.pluginId,
              sourceId: 'featured-local',
            })
          }
          return {
            ok: true,
            preview: reg.computeInstallImpactPreview(feat.manifest, {
              trustTier: feat.trustTier,
              origin: 'featured',
              reviewed: true,
              depCatalog,
            }),
          }
        }
        if (!body.sourceId) {
          const featured = depCatalog.get(body.pluginId)
          if (featured?.manifest && featured.origin === 'featured') {
            return {
              ok: true,
              preview: reg.computeInstallImpactPreview(featured.manifest, {
                trustTier: featured.trustTier,
                origin: 'featured',
                reviewed: featured.reviewed,
                depCatalog,
              }),
            }
          }
        }
        const res = await reg.previewRegistryPlugin({
          pluginId: body.pluginId,
          sourceId: body.sourceId,
          version: body.version,
        })
        return { ok: true, ...res }
      }

      throw new ProtocolError('E_VALIDATION', 'provide pluginId, repoSpec, manifest, or archiveBase64 to compute install impact preview')
    },
  )

  app.get('/api/v1/plugins/marketplace/bundles', async (req) => {
    await clientAuth(req, 'read')
    const reg = requireRegistry()
    return { ok: true, bundles: reg.listBundles() }
  })

  app.post('/api/v1/plugins/marketplace/bundles/:bundleId/apply', async (req) => {
    const p = await clientAuth(req, 'full')
    const reg = requireRegistry()
    const { bundleId } = parse(z.object({ bundleId: z.string().min(2).max(80) }), req.params)
    const body = parse(
      z.object({
        pluginIds: z.array(z.string().min(3).max(85)).max(24).optional(),
        confirmRisk: z.boolean().optional(),
      }).strict(),
      req.body ?? {},
    )
    const res = await reg.applyBundle({
      bundleId,
      pluginIds: body.pluginIds,
      confirmRisk: body.confirmRisk,
    })
    await audit(p, 'plugin.marketplace.bundle_apply', 'bundle', bundleId, {
      installed: res.installed,
      enabled: res.enabled,
      disabled: res.disabled,
    })
    return res
  })

  app.post('/api/v1/plugins/marketplace/install', async (req, reply) => {
    const p = await clientAuth(req, 'full')
    const reg = requireRegistry()
    const body = parse(
      z.object({
        pluginId: z.string().min(3).max(85),
        sourceId: z.string().min(2).max(64).optional(),
        version: z.string().min(1).max(64).optional(),
        confirmRisk: z.boolean().optional(),
        installDependencies: z.boolean().optional(),
      }).strict(),
      req.body ?? {},
    )
    const res = await reg.installWithDependencies(body)
    await audit(p, 'plugin.marketplace.install', 'plugin', res.plugin.pluginId, {
      origin: res.preview.origin,
      sourceId: body.sourceId ?? (res.provenance?.sourceId ?? null),
      version: res.plugin.version,
      ...(res.provenance?.assetSha256 ? { assetSha256: res.provenance.assetSha256 } : {}),
      ...(res.provenance?.githubRepoId ? { githubRepoId: res.provenance.githubRepoId } : {}),
      ...(res.provenance?.githubOwnerId ? { githubOwnerId: res.provenance.githubOwnerId } : {}),
      ...(res.installedDependencies.length > 0 ? { installedDependencies: res.installedDependencies } : {}),
    })
    reply.code(201)
    return { ok: true, ...res }
  })

  app.post('/api/v1/plugins/marketplace/sideload/repo', async (req, reply) => {
    const p = await clientAuth(req, 'full')
    const reg = requireRegistry()
    const body = parse(
      z.object({
        repoSpec: z.string().min(3).max(260),
        confirmUntrusted: z.boolean().optional(),
      }).strict(),
      req.body ?? {},
    )
    const res = await reg.sideloadFromGitHubRepo(body)
    await audit(p, 'plugin.sideload.repo', 'plugin', res.plugin.pluginId, {
      repo: res.provenance.repo,
      version: res.plugin.version,
      assetSha256: res.provenance.assetSha256,
    })
    reply.code(201)
    return { ok: true, ...res }
  })

  app.post(
    '/api/v1/plugins/marketplace/sideload/archive',
    { bodyLimit: MAX_AAPLUG_BASE64_BODY_LIMIT, preParsing: archiveUploadPreParsing },
    async (req, reply) => {
      const p = authedArchivePrincipals.get(req) ?? (await clientAuth(req, 'full'))
      const reg = requireRegistry()
      const body = parse(
        z.object({
          archiveBase64: z.string().min(16),
          confirmUntrusted: z.boolean().optional(),
        }).strict(),
        req.body ?? {},
      )
      if (body.confirmUntrusted !== true) {
        throw new ProtocolError(
          'E_APPROVAL_REQUIRED',
          'sideloading an unsigned .aaplug archive requires explicit risk acknowledgement (confirmUntrusted: true)',
        )
      }
      const res = await withArchiveUnpackSlot(async () => {
        const archiveBytes = decodeStrictBase64Archive(body.archiveBase64)
        return reg.installFromArchiveBuffer({
          archiveBytes,
          confirmUntrusted: body.confirmUntrusted,
        })
      })
      await audit(p, 'plugin.sideload.archive', 'plugin', res.plugin.pluginId, {
        version: res.plugin.version,
        assetSha256: res.provenance.assetSha256,
      })
      reply.code(201)
      return { ok: true, ...res }
    },
  )

  app.get('/api/v1/plugins/marketplace/revocations', async (req) => {
    await clientAuth(req, 'read')
    const reg = requireRegistry()
    return { revocations: await reg.listRevocationAlerts() }
  })

  app.post('/api/v1/plugins/marketplace/revocations/check', async (req) => {
    const p = await clientAuth(req, 'full')
    const reg = requireRegistry()
    const body = parse(
      z.object({
        sourceId: z.string().min(2).max(64).optional(),
        force: z.boolean().optional(),
      }).strict(),
      req.body ?? {},
    )
    if (body.sourceId) {
      const res = await reg.checkSourceRevocations(body.sourceId, { force: body.force })
      await audit(p, 'plugin.revocations.check', 'registry_source', body.sourceId, {
        notModified: res.notModified,
        matchedCount: res.matched.length,
        autoDisabled: res.autoDisabled,
      })
      return { ok: true, ...res }
    }
    const res = await reg.checkAllRevocations({ force: body.force })
    await audit(p, 'plugin.revocations.check', 'registry_source', null, {
      checkedSources: res.checkedSources,
      matchedCount: res.matchedRevocations.length,
      autoDisabled: res.autoDisabledPlugins,
    })
    return { ok: true, ...res }
  })

  app.get('/api/v1/plugins/archived-data', async (req) => {
    await clientAuth(req, 'read')
    const reg = requireRegistry()
    return reg.listArchivedPluginData()
  })

  app.get('/api/v1/plugins/profile/export', async (req) => {
    const p = await clientAuth(req, 'full')
    const reg = requireRegistry()
    const res = await reg.exportProfile()
    await audit(p, 'plugin.profile.export', 'plugin', null, {
      pluginCount: res.profile.plugins.length,
      sourceCount: res.profile.registrySources.length,
      scrubbedKeysCount: res.scrubbedKeysCount,
    })
    return { ok: true, ...res }
  })

  app.post(
    '/api/v1/plugins/profile/import',
    { bodyLimit: MAX_PROFILE_IMPORT_BYTES, preParsing: profileImportPreParsing },
    async (req) => {
      const p = authedProfilePrincipals.get(req) ?? (await clientAuth(req, 'full'))
      const reg = requireRegistry()
      const body = parse(
        z.object({
          profile: z.record(z.string(), z.unknown()),
          dryRun: z.boolean().optional(),
        }).strict(),
        req.body ?? {},
      )
      const res = await reg.importProfile({
        profile: body.profile,
        dryRun: body.dryRun,
      })
      await audit(p, 'plugin.profile.import', 'plugin', null, {
        dryRun: res.dryRun,
        appliedCount: res.appliedCount,
        skippedCount: res.skippedCount,
        scrubbedKeysCount: res.scrubbedKeysCount,
      })
      return res
    },
  )
}
