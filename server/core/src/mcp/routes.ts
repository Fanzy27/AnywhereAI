/**
 * REST API routes for MCP server registry, paste parser, and per-Super-Agent bindings.
 * All routes enforce `clientAuth` (client or admin tokens; agent tokens rejected) and never return plaintext secrets.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  Id,
  McpAgentBindingPutSchema,
  McpParseRequestSchema,
  McpServerCreateSchema,
  McpServerPatchSchema,
  ProtocolError,
  RESERVED_MCP_SERVER_SLUGS,
  issuesOf,
  type JsonValue,
} from '@anywhereai/protocol'
import type { Principal } from '../auth/service.ts'
import type { Hub } from '../hub/hub.ts'
import type { McpOAuthService } from './oauth.ts'
import { parseMcpPaste } from './paste.ts'
import type { McpProbeService } from './probe.ts'
import type { McpRelayService } from './relay.ts'
import { isLoopbackHost } from '../util/ssrf.ts'
import type { McpRegistryService } from './store.ts'

export interface McpRoutesDeps {
  service: McpRegistryService
  hub: Hub
  clientAuth: (req: FastifyRequest, need?: 'read' | 'write' | 'full') => Promise<Principal>
  probe?: McpProbeService | undefined
  oauth?: McpOAuthService | undefined
  relay?: McpRelayService | undefined
}

const ServerIdParams = z.object({ id: Id })
const BindingParams = z.object({ id: Id, agentId: Id })
const AgentOnlyParams = z.object({ agentId: Id })
const BotServerParams = z.object({ agentId: Id, serverId: Id })
const TestBodySchema = z
  .object({
    deviceId: Id.optional(),
    timeoutMs: z.number().int().min(500).max(120_000).optional(),
  })
  .default({})
const OAuthStartBodySchema = z
  .object({
    origin: z.string().url().max(300).optional(),
    mode: z.enum(['popup', 'manual']).optional(),
  })
  .default({})
const OAuthFinishBodySchema = z.object({
  flowId: Id,
  callbackUrl: z.string().min(1).max(8_192),
})
const OAuthWaitQuerySchema = z.object({
  flowId: Id,
  timeoutMs: z.coerce.number().int().min(100).max(25_000).default(20_000),
})

export function registerMcpRoutes(app: FastifyInstance, deps: McpRoutesDeps): void {
  const { service, hub, clientAuth, probe, oauth, relay } = deps

  const requestOrigin = (req: FastifyRequest, hint?: string): string => {
    if (hint) {
      try {
        const u = new URL(hint)
        if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) {
          return u.origin
        }
      } catch { /* ignore invalid hint */ }
    }
    const xfProto = hub.cfg.AA_TRUST_PROXY && typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0]!.trim()
      : undefined
    const xfHost = hub.cfg.AA_TRUST_PROXY && typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0]!.trim()
      : undefined
    const proto = xfProto || req.protocol || 'http'
    const host = xfHost || req.headers.host || '127.0.0.1'
    return `${proto}://${host}`
  }

  const isLoopbackOrigin = (origin: string): boolean => {
    try {
      return isLoopbackHost(new URL(origin).hostname)
    } catch {
      return false
    }
  }

  const parse = <T extends z.ZodType>(schema: T, data: unknown): z.output<T> => {
    const r = schema.safeParse(data)
    if (!r.success) {
      throw new ProtocolError('E_VALIDATION', 'invalid MCP request', {
        issues: issuesOf(r.error) as unknown as JsonValue,
      })
    }
    return r.data
  }

  // ── MCP Server Registry ────────────────────────────────────────────────────────────────────────

  app.get('/api/v1/mcp-servers', async (req) => {
    await clientAuth(req, 'read')
    const servers = await service.listServers()
    return { servers }
  })

  app.post('/api/v1/mcp-servers', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const raw = (req.body ?? {}) as Record<string, unknown>
    if (typeof raw['slug'] === 'string' && RESERVED_MCP_SERVER_SLUGS.has(raw['slug'].toLowerCase())) {
      throw new ProtocolError('E_CONFLICT', `slug "${raw['slug']}" is reserved`, {
        reason: 'reserved_slug',
        slug: raw['slug'],
      })
    }
    const body = parse(McpServerCreateSchema, raw)
    const server = await service.createServer(body)
    await hub.auth.audit(p, 'mcp.server.create', 'mcp_server', server.id, {
      slug: server.slug,
      transport: server.transport,
      authType: server.authType,
    })
    void reply.status(201)
    return { server }
  })

  // Register static `/parse` and `/oauth/callback` routes before `:id` parameter routes.
  app.post('/api/v1/mcp-servers/parse', async (req) => {
    await clientAuth(req, 'read')
    const body = parse(McpParseRequestSchema, req.body ?? {})
    return parseMcpPaste(body.input, {
      ...(body.name !== undefined ? { name: body.name } : {}),
    })
  })

  app.get('/api/v1/mcp-servers/oauth/callback', async (req, reply) => {
    if (!oauth) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', 'MCP OAuth service is not configured')
    }
    const q = (req.query ?? {}) as Record<string, unknown>
    const out = await oauth.handleCallbackQuery(q)
    reply
      .code(out.status)
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
    return out.html
  })

  app.get('/api/v1/mcp-servers/:id', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(ServerIdParams, req.params)
    const [server, bindings] = await Promise.all([
      service.getServer(id),
      service.listBindingsForServer(id),
    ])
    return { server, bindings }
  })

  app.patch('/api/v1/mcp-servers/:id', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(ServerIdParams, req.params)
    const raw = (req.body ?? {}) as Record<string, unknown>
    if (typeof raw['slug'] === 'string' && RESERVED_MCP_SERVER_SLUGS.has(raw['slug'].toLowerCase())) {
      throw new ProtocolError('E_CONFLICT', `slug "${raw['slug']}" is reserved`, {
        reason: 'reserved_slug',
        slug: raw['slug'],
      })
    }
    const body = parse(McpServerPatchSchema, raw)
    const server = await service.patchServer(id, body)
    await hub.auth.audit(p, 'mcp.server.update', 'mcp_server', server.id, {
      slug: server.slug,
      version: server.version,
    })
    return { server }
  })

  app.delete('/api/v1/mcp-servers/:id', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(ServerIdParams, req.params)
    const res = await service.deleteServer(id)
    await hub.auth.audit(p, 'mcp.server.delete', 'mcp_server', id, {
      affectedAgentCount: res.affectedAgentIds.length,
    })
    return { ok: true, deleted: res.deleted }
  })

  app.post('/api/v1/mcp-servers/:id/test', async (req) => {
    if (!probe) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', 'MCP probe service is not configured')
    }
    const p = await clientAuth(req, 'write')
    const { id } = parse(ServerIdParams, req.params)
    const body = parse(TestBodySchema, req.body ?? {})
    const result = await probe.testServer(id, {
      ...(body.deviceId !== undefined ? { deviceId: body.deviceId } : {}),
      ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
    })
    await hub.auth.audit(p, 'mcp.server.test', 'mcp_server', id, {
      ok: result.ok,
      latencyMs: result.latencyMs,
    })
    return result
  })

  app.post('/api/v1/mcp-servers/:id/oauth/start', async (req) => {
    if (!oauth) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', 'MCP OAuth service is not configured')
    }
    const p = await clientAuth(req, 'write')
    const { id } = parse(ServerIdParams, req.params)
    const body = parse(OAuthStartBodySchema, req.body ?? {})
    const reqSelfOrigin = requestOrigin(req)
    const origin = requestOrigin(req, body.origin)
    if (
      body.mode !== 'manual' &&
      !hub.cfg.AA_PUBLIC_URL &&
      origin !== reqSelfOrigin &&
      isLoopbackOrigin(origin) &&
      !isLoopbackOrigin(reqSelfOrigin)
    ) {
      throw new ProtocolError(
        'E_CONNECTOR_CONFIG',
        'OAuth callback requires AA_PUBLIC_URL when accessed from a loopback shell against a remote Hub',
      )
    }
    const res = await oauth.startOAuth(id, {
      requestOrigin: origin,
      ...(body.mode ? { mode: body.mode } : {}),
    })
    await hub.auth.audit(p, 'mcp.oauth.start', 'mcp_server', id, { flowId: res.flowId })
    return res
  })

  app.post('/api/v1/mcp-servers/:id/oauth/finish', async (req) => {
    if (!oauth) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', 'MCP OAuth service is not configured')
    }
    const p = await clientAuth(req, 'write')
    const { id } = parse(ServerIdParams, req.params)
    const body = parse(OAuthFinishBodySchema, req.body ?? {})
    const res = await oauth.finishManual(id, body)
    await hub.auth.audit(p, 'mcp.oauth.finish', 'mcp_server', id, {
      flowId: res.flowId,
      ok: res.ok,
    })
    return res
  })

  app.get('/api/v1/mcp-servers/:id/oauth/wait', async (req) => {
    if (!oauth) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', 'MCP OAuth service is not configured')
    }
    await clientAuth(req, 'read')
    const { id } = parse(ServerIdParams, req.params)
    const q = parse(OAuthWaitQuerySchema, req.query ?? {})
    return oauth.waitForFlow(id, q.flowId, q.timeoutMs)
  })

  app.post('/api/v1/mcp-servers/:id/oauth/signout', async (req) => {
    if (!oauth) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', 'MCP OAuth service is not configured')
    }
    const p = await clientAuth(req, 'write')
    const { id } = parse(ServerIdParams, req.params)
    const res = await oauth.signOut(id)
    await hub.auth.audit(p, 'mcp.oauth.signout', 'mcp_server', id, {})
    return res
  })

  // ── Per-Server Bindings (/api/v1/mcp-servers/:id/bindings...) ─────────────────────────────────

  app.get('/api/v1/mcp-servers/:id/bindings', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(ServerIdParams, req.params)
    const bindings = await service.listBindingsForServer(id)
    return { bindings }
  })

  app.get('/api/v1/mcp-servers/:id/bindings/:agentId', async (req) => {
    await clientAuth(req, 'read')
    const { id, agentId } = parse(BindingParams, req.params)
    const binding = await service.getBinding(id, agentId)
    return { binding }
  })

  app.put('/api/v1/mcp-servers/:id/bindings/:agentId', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id, agentId } = parse(BindingParams, req.params)
    const body = parse(McpAgentBindingPutSchema, req.body ?? {})
    const binding = await service.upsertBinding(id, agentId, body)
    await hub.auth.audit(p, 'mcp.binding.upsert', 'mcp_binding', `${id}:${binding.agentId}`, {
      enabled: binding.enabled,
    })
    return { binding }
  })

  app.delete('/api/v1/mcp-servers/:id/bindings/:agentId', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id, agentId } = parse(BindingParams, req.params)
    const res = await service.deleteBinding(id, agentId)
    await hub.auth.audit(p, 'mcp.binding.delete', 'mcp_binding', `${id}:${agentId}`, {
      deleted: res.deleted,
    })
    return res
  })

  // ── Per-Bot / Per-Super-Agent Bindings (/api/v1/bots/:agentId/mcp-servers...) ─────────────────

  app.get('/api/v1/bots/:agentId/mcp-servers', async (req) => {
    await clientAuth(req, 'read')
    const { agentId } = parse(AgentOnlyParams, req.params)
    const rows = await service.listBindingsForAgent(agentId)
    return {
      bindings: rows.map((r) => ({
        ...r.binding,
        server: r.server,
      })),
    }
  })

  app.get('/api/v1/bots/:agentId/mcp-servers/:serverId', async (req) => {
    await clientAuth(req, 'read')
    const { agentId, serverId } = parse(BotServerParams, req.params)
    const binding = await service.getBinding(serverId, agentId)
    return { binding }
  })

  app.put('/api/v1/bots/:agentId/mcp-servers/:serverId', async (req) => {
    const p = await clientAuth(req, 'write')
    const { agentId, serverId } = parse(BotServerParams, req.params)
    const body = parse(McpAgentBindingPutSchema, req.body ?? {})
    const binding = await service.upsertBinding(serverId, agentId, body)
    await hub.auth.audit(p, 'mcp.binding.upsert', 'mcp_binding', `${serverId}:${binding.agentId}`, {
      enabled: binding.enabled,
    })
    return { binding }
  })

  app.delete('/api/v1/bots/:agentId/mcp-servers/:serverId', async (req) => {
    const p = await clientAuth(req, 'write')
    const { agentId, serverId } = parse(BotServerParams, req.params)
    const res = await service.deleteBinding(serverId, agentId)
    await hub.auth.audit(p, 'mcp.binding.delete', 'mcp_binding', `${serverId}:${agentId}`, {
      deleted: res.deleted,
    })
    return res
  })

  if (relay) {
    relay.registerRoutes(app)
  }
}
