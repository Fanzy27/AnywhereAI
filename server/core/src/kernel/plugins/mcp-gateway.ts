/**
 * Stateless Streamable-HTTP Third-Party Plugin MCP Gateway (`aa`, mounted at `/api/v1/mcp/gateway`).
 *
 * Strictly implements the verified minimal wire contract from `docs/plugins/cli-spikes-0.2.0.md`:
 *   - `POST server/discover` -> `{}`
 *   - `POST initialize` -> protocolVersion + capabilities `{ tools: { listChanged: false } }` + serverInfo `{ name: 'aa' }`
 *   - `POST notifications/initialized` (and any notifications/*) -> HTTP 202 empty body
 *   - `POST ping` -> `{}`
 *   - `POST tools/list` -> reads frozen `session_tool_epochs` for the token-bound `session_id`
 *   - `POST tools/call` -> invokes direct plugin tool or readonly meta-tool `aa_plugin_tools`,
 *     returning structured tombstone `E_PLUGIN_DISABLED` when disabled mid-epoch (preserving KV prefix cache!)
 *   - `GET` / `DELETE` -> HTTP 405
 */
import { z } from 'zod'
import { ProtocolError } from '@anywhereai/protocol'
import { freezeVerifiedContext, sanitizeCapabilityPayload } from './capability-registry.ts'
import type { PluginManager } from './manager.ts'
import {
  injectionScopesForBotKind,
  type FrozenPluginToolEntry,
  type SessionToolEpoch,
  type ToolEpochService,
} from './tool-epochs.ts'
import {
  AA_GATEWAY_SERVER_NAME,
  DEFAULT_PLUGIN_TOOL_MAX_RESULT_BYTES,
  type PluginContentPart,
  type PluginInjectionScope,
} from './types.ts'

export const GATEWAY_MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const
export const META_TOOL_NAME = 'aa_plugin_tools'

const JsonRpcReqSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().min(1).max(100),
  params: z.unknown().optional(),
})

const MetaToolArgsSchema = z.object({
  action: z.enum(['search', 'call']),
  domain: z.string().max(64).optional(),
  query: z.string().max(200).optional(),
  tool: z.string().max(64).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
})

type RpcResp = {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

const rpcErr = (id: string | number | null, code: number, message: string, data?: unknown): RpcResp => ({
  jsonrpc: '2.0',
  id,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
})

export interface GatewayCallAuditEntry {
  sessionId: string
  epochId: string
  pluginId: string
  toolName: string
  gatewayToolName: string
  viaMetaTool: boolean
  status: string
  durationMs: number
}

export interface PluginMcpGatewayDeps {
  plugins: PluginManager
  epochs: ToolEpochService
  resolveSessionMeta?: (sessionId: string) => Promise<{
    privacy?: 'normal' | 'private' | 'sensitive'
    botId?: string | null
    botKind?: string | null
    botTemplateId?: string | null
  } | null>
  onAudit?: (entry: GatewayCallAuditEntry) => void
  now?: () => number
}

/** Truncate a string safely to at most `maxBytes` UTF-8 bytes without splitting UTF-16 surrogate pairs. */
function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    bytes += chBytes
    end += ch.length
  }
  return text.slice(0, end)
}

function capJsonText(obj: Record<string, unknown>, maxBytes: number): string {
  const raw = JSON.stringify(obj)
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw
  const previewBudget = Math.max(64, maxBytes - 120)
  const preview = truncateUtf8Safe(raw, previewBudget)
  return JSON.stringify({
    ok: obj['ok'] !== false,
    truncated: true,
    preview,
  })
}

function toMcpToolResult(
  payload: Record<string, unknown>,
  opts: { isError?: boolean; maxBytes?: number; contentParts?: PluginContentPart[] } = {},
): {
  content: Array<Record<string, unknown>>
  structuredContent: Record<string, unknown>
  isError: boolean
} {
  const maxBytes = opts.maxBytes ?? DEFAULT_PLUGIN_TOOL_MAX_RESULT_BYTES
  const content: Array<Record<string, unknown>> = []
  if (opts.contentParts && opts.contentParts.length > 0) {
    for (const part of opts.contentParts) {
      if (part.type === 'text') {
        content.push({ type: 'text', text: truncateUtf8Safe(part.text, maxBytes) })
      } else if (part.type === 'image') {
        content.push({ type: 'image', data: part.base64, mimeType: part.mimeType })
      } else if (part.type === 'attachment_ref') {
        content.push({
          type: 'text',
          text: JSON.stringify({ type: 'attachment_ref', attachmentId: part.attachmentId, mimeType: part.mimeType, ...(part.caption ? { caption: part.caption } : {}) }),
        })
      }
    }
  }
  if (content.length === 0) {
    content.push({ type: 'text', text: capJsonText(payload, maxBytes) })
  }
  return {
    content,
    structuredContent: payload,
    isError: opts.isError ?? payload['ok'] === false,
  }
}

export class PluginMcpGateway {
  private readonly plugins: PluginManager
  private readonly epochs: ToolEpochService
  private readonly resolveSessionMeta: PluginMcpGatewayDeps['resolveSessionMeta']
  private readonly onAudit: PluginMcpGatewayDeps['onAudit']
  private readonly now: () => number

  constructor(deps: PluginMcpGatewayDeps) {
    this.plugins = deps.plugins
    this.epochs = deps.epochs
    this.resolveSessionMeta = deps.resolveSessionMeta
    this.onAudit = deps.onAudit
    this.now = deps.now ?? Date.now
  }

  private buildMetaToolDef(epoch: SessionToolEpoch): Record<string, unknown> {
    const domains = [...new Set(epoch.foldedReadonlyTools.map((t) => t.slug))].sort()
    return {
      name: META_TOOL_NAME,
      description: `Search or invoke read-only plugin tools folded under the active session epoch (domains: ${domains.join(', ') || 'none'}). Write/act tools are never folded here. [permission: read]`,
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['search', 'call'] },
          domain: { type: 'string', description: 'Optional plugin slug filter' },
          query: { type: 'string', description: 'Search keyword for action="search"' },
          tool: { type: 'string', description: 'Exact gateway tool name (<slug>_<tool>) for action="call"' },
          args: { type: 'object', description: 'Tool arguments for action="call"' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    }
  }

  private async executeEpochTool(
    entry: FrozenPluginToolEntry,
    args: Record<string, unknown>,
    ctx: { sessionId: string; epoch: SessionToolEpoch; sessionPrivacy: 'normal' | 'private' | 'sensitive'; botId?: string | null; viaMetaTool: boolean },
  ): Promise<{ content: Array<Record<string, unknown>>; structuredContent: Record<string, unknown>; isError: boolean }> {
    const startedAt = this.now()
    let status = 'ok'
    try {
      // 1. Tombstone check: plugin disabled globally or overridden off for this session mid-epoch.
      const overrides = await this.epochs.listSessionOverrides(ctx.sessionId)
      const pluginRec = this.plugins.getPlugin(entry.pluginId)
      const disabledGlobally = !this.plugins.isEnabled(entry.pluginId)
      const disabledInSession = overrides.get(entry.pluginId) === false
      if (disabledGlobally || disabledInSession) {
        status = 'E_PLUGIN_DISABLED'
        return toMcpToolResult(
          {
            ok: false,
            code: 'E_PLUGIN_DISABLED',
            retryable: false,
            pluginId: entry.pluginId,
            tool: entry.gatewayToolName,
            epochId: ctx.epoch.epochId,
            message: disabledGlobally
              ? `Plugin "${entry.pluginId}" was disabled or uninstalled during the current tool epoch.`
              : `Plugin "${entry.pluginId}" was disabled for this session; reload tools to refresh the tool surface.`,
          },
          { isError: true },
        )
      }

      // 2. Privacy hard gate (re-checked at call time in case session privacy was upgraded mid-session).
      if (ctx.sessionPrivacy === 'sensitive' && pluginRec?.trustTier !== 'official') {
        status = 'E_FORBIDDEN'
        return toMcpToolResult(
          {
            ok: false,
            code: 'E_FORBIDDEN',
            retryable: false,
            pluginId: entry.pluginId,
            tool: entry.gatewayToolName,
            message: 'Third-party plugin tools are blocked in sensitive sessions.',
          },
          { isError: true },
        )
      }

      // 3. Handler / sidecar availability check.
      const handler = this.plugins.getToolHandler(entry.pluginId, entry.toolName)
      if (!handler) {
        status = 'E_PLUGIN_HOST_OFFLINE'
        return toMcpToolResult(
          {
            ok: false,
            code: 'E_PLUGIN_HOST_OFFLINE',
            retryable: true,
            pluginId: entry.pluginId,
            tool: entry.gatewayToolName,
            epochId: ctx.epoch.epochId,
            message: `Plugin "${entry.pluginId}" executor/sidecar is currently offline or unavailable.`,
          },
          { isError: true },
        )
      }

      // Never stamp AI tool calls as `'kernel'`; bind actor strictly to the bot or user session.
      const verifiedCtx = freezeVerifiedContext({
        callerActor: ctx.botId ? `bot:${ctx.botId}` : `bot:session:${ctx.sessionId}`,
        sessionId: ctx.sessionId,
        sessionPrivacy: ctx.sessionPrivacy,
      })

      const safeArgs = (sanitizeCapabilityPayload(args) ?? {}) as Record<string, unknown>
      const out = await handler(safeArgs, verifiedCtx)
      const { contentParts, ...rest } = out as { contentParts?: PluginContentPart[]; [k: string]: unknown }
      const payload: Record<string, unknown> = { ok: true, ...rest }
      if (payload['ok'] === false) status = String(payload['code'] ?? 'E_VALIDATION')
      return toMcpToolResult(payload, {
        isError: payload['ok'] === false,
        maxBytes: entry.maxResultBytes ?? DEFAULT_PLUGIN_TOOL_MAX_RESULT_BYTES,
        ...(Array.isArray(contentParts) ? { contentParts } : {}),
      })
    } catch (err) {
      status = err instanceof ProtocolError ? err.code : 'E_INTERNAL'
      return toMcpToolResult(
        {
          ok: false,
          code: status,
          retryable: err instanceof ProtocolError ? err.code === 'E_PLUGIN_HOST_OFFLINE' : false,
          pluginId: entry.pluginId,
          tool: entry.gatewayToolName,
          message: err instanceof Error ? err.message : 'plugin tool call failed',
        },
        { isError: true },
      )
    } finally {
      this.onAudit?.({
        sessionId: ctx.sessionId,
        epochId: ctx.epoch.epochId,
        pluginId: entry.pluginId,
        toolName: entry.toolName,
        gatewayToolName: entry.gatewayToolName,
        viaMetaTool: ctx.viaMetaTool,
        status,
        durationMs: Math.max(0, this.now() - startedAt),
      })
    }
  }

  private async handleOne(msg: unknown, sessionId: string): Promise<RpcResp | undefined> {
    const parsed = JsonRpcReqSchema.safeParse(msg)
    if (!parsed.success) return rpcErr(null, -32600, 'Invalid Request')
    const { id, method, params } = parsed.data
    const isNotification = id === undefined

    try {
      switch (method) {
        case 'server/discover':
          // Required harmless probe response verified in Spike S1 & S3 (`docs/plugins/cli-spikes-0.2.0.md`).
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: {} }

        case 'initialize': {
          const want = (params as { protocolVersion?: string } | undefined)?.protocolVersion
          const version = (GATEWAY_MCP_VERSIONS as readonly string[]).includes(want ?? '')
            ? (want as string)
            : GATEWAY_MCP_VERSIONS[0]
          return {
            jsonrpc: '2.0',
            id: id ?? null,
            result: {
              protocolVersion: version,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: AA_GATEWAY_SERVER_NAME, version: '0.2.0' },
              instructions: 'AnywhereAI stateless plugin MCP gateway (`aa`). Tools are bound to this session tool surface epoch.',
            },
          }
        }

        case 'ping':
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: {} }

        case 'resources/list':
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: { resources: [] } }

        case 'resources/templates/list':
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }

        case 'tools/list': {
          if (isNotification) return undefined
          const sessMeta = this.resolveSessionMeta ? await this.resolveSessionMeta(sessionId) : undefined
          if (this.resolveSessionMeta && sessMeta === null) {
            return rpcErr(id, -32001, 'Session not found or closed')
          }
          const scopes: PluginInjectionScope[] = sessMeta?.botId
            ? injectionScopesForBotKind(sessMeta.botKind)
            : ['workspace_sessions', 'all_user_sessions']
          const epoch = await this.epochs.ensureActiveEpoch({
            sessionId,
            sessionPrivacy: sessMeta?.privacy ?? 'normal',
            scopes,
            ...(sessMeta?.botTemplateId !== undefined ? { botTemplateId: sessMeta.botTemplateId } : {}),
          })
          const tools: Array<Record<string, unknown>> = epoch.directPluginTools.map((t) => ({
            name: t.gatewayToolName,
            description: `${t.description} [permission: ${t.tier}]`,
            inputSchema: t.inputSchema,
          }))
          if (epoch.foldedReadonlyTools.length > 0) {
            tools.push(this.buildMetaToolDef(epoch))
          }
          return { jsonrpc: '2.0', id, result: { tools } }
        }

        case 'tools/call': {
          if (isNotification) return undefined
          const callParams = z
            .object({
              name: z.string().min(1).max(64),
              arguments: z.record(z.string(), z.unknown()).optional(),
            })
            .safeParse(params)
          if (!callParams.success) {
            return rpcErr(id, -32602, 'Invalid params', { issues: callParams.error.issues.map((i) => i.message) })
          }
          const sessMeta = this.resolveSessionMeta ? await this.resolveSessionMeta(sessionId) : undefined
          if (this.resolveSessionMeta && sessMeta === null) {
            return rpcErr(id, -32001, 'Session not found or closed')
          }
          const sessionPrivacy = sessMeta?.privacy ?? 'normal'
          const scopes: PluginInjectionScope[] = sessMeta?.botId
            ? injectionScopesForBotKind(sessMeta.botKind)
            : ['workspace_sessions', 'all_user_sessions']
          const epoch = await this.epochs.ensureActiveEpoch({
            sessionId,
            sessionPrivacy,
            scopes,
            ...(sessMeta?.botTemplateId !== undefined ? { botTemplateId: sessMeta.botTemplateId } : {}),
          })
          const toolName = callParams.data.name
          const args = callParams.data.arguments ?? {}

          if (toolName === META_TOOL_NAME) {
            const metaParsed = MetaToolArgsSchema.safeParse(args)
            if (!metaParsed.success) {
              return rpcErr(id, -32602, 'Invalid aa_plugin_tools arguments', {
                issues: metaParsed.error.issues.map((i) => i.message),
              })
            }
            const m = metaParsed.data
            if (m.action === 'search') {
              const q = (m.query ?? '').trim().toLowerCase()
              const dom = (m.domain ?? '').trim().toLowerCase()
              const matched = epoch.foldedReadonlyTools.filter((t) => {
                if (dom && t.slug.toLowerCase() !== dom) return false
                if (!q) return true
                return t.gatewayToolName.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)
              })
              return {
                jsonrpc: '2.0',
                id,
                result: toMcpToolResult({
                  ok: true,
                  epochId: epoch.epochId,
                  tools: matched.map((t) => ({
                    tool: t.gatewayToolName,
                    pluginId: t.pluginId,
                    tier: t.tier,
                    description: t.description,
                    inputSchema: t.inputSchema,
                  })),
                }),
              }
            }
            // action === 'call'
            if (!m.tool) {
              return rpcErr(id, -32602, 'aa_plugin_tools(action="call") requires "tool"')
            }
            const target = epoch.foldedReadonlyTools.find((t) => t.gatewayToolName === m.tool)
            if (!target) {
              return {
                jsonrpc: '2.0',
                id,
                result: toMcpToolResult(
                  {
                    ok: false,
                    code: 'E_TOOL_NOT_DECLARED',
                    retryable: false,
                    tool: m.tool,
                    epochId: epoch.epochId,
                    message: `Tool "${m.tool}" is not in this session epoch's folded read-only tools.`,
                  },
                  { isError: true },
                ),
              }
            }
            if (target.tier === 'act') {
              return {
                jsonrpc: '2.0',
                id,
                result: toMcpToolResult(
                  {
                    ok: false,
                    code: 'E_FORBIDDEN',
                    retryable: false,
                    tool: m.tool,
                    message: 'Write/act tools may never be executed via aa_plugin_tools.',
                  },
                  { isError: true },
                ),
              }
            }
            const execRes = await this.executeEpochTool(target, m.args ?? {}, {
              sessionId,
              epoch,
              sessionPrivacy,
              botId: sessMeta?.botId,
              viaMetaTool: true,
            })
            return { jsonrpc: '2.0', id, result: execRes }
          }

          const directTarget = epoch.directPluginTools.find((t) => t.gatewayToolName === toolName)
          if (!directTarget) {
            return {
              jsonrpc: '2.0',
              id,
              result: toMcpToolResult(
                {
                  ok: false,
                  code: 'E_TOOL_NOT_DECLARED',
                  retryable: false,
                  tool: toolName,
                  epochId: epoch.epochId,
                  message: `Tool "${toolName}" is not exposed in active session tool epoch "${epoch.epochId}".`,
                },
                { isError: true },
              ),
            }
          }

          const execRes = await this.executeEpochTool(directTarget, args, {
            sessionId,
            epoch,
            sessionPrivacy,
            botId: sessMeta?.botId,
            viaMetaTool: false,
          })
          return { jsonrpc: '2.0', id, result: execRes }
        }

        default:
          if (isNotification || method.startsWith('notifications/')) return undefined
          return rpcErr(id, -32601, `Method not found: ${method}`)
      }
    } catch {
      return isNotification ? undefined : rpcErr(id, -32603, 'Internal error')
    }
  }

  /** Handle a POST JSON-RPC 2.0 body (single message or batch). Returns status 202 with empty body for notifications. */
  async handle(body: unknown, sessionId: string): Promise<{ status: number; body?: unknown }> {
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > 50) return { status: 400, body: rpcErr(null, -32600, 'Invalid Request') }
      const out = (await Promise.all(body.map((m) => this.handleOne(m, sessionId)))).filter((r): r is RpcResp => r !== undefined)
      return out.length === 0 ? { status: 202 } : { status: 200, body: out }
    }
    if (body === null || typeof body !== 'object') {
      return { status: 400, body: rpcErr(null, -32700, 'Parse error') }
    }
    if ('result' in (body as object) || 'error' in (body as object)) return { status: 202 }
    const res = await this.handleOne(body, sessionId)
    return res === undefined ? { status: 202 } : { status: 200, body: res }
  }
}
