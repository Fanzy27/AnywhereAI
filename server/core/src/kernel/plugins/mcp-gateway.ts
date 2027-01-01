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
import { posix as posixPath } from 'node:path'
import { z } from 'zod'
import { ProtocolError, validatePluginContentParts, type DeviceVerbParams, type DeviceVerbResult } from '@anywhereai/protocol'
import type { SessionTaintService } from '../taint.ts'
import { evaluateSafeScopedSinkPolicy, freezeVerifiedContext, sanitizeCapabilityPayload } from './capability-registry.ts'
import type { PluginManager } from './manager.ts'
import {
  injectionScopesForBotKind,
  type BotTemplateToolAccessChecker,
  type FrozenPluginToolEntry,
  type SessionToolEpoch,
  type ToolEpochService,
} from './tool-epochs.ts'
import {
  AA_GATEWAY_SERVER_NAME,
  DEFAULT_PLUGIN_TOOL_MAX_RESULT_BYTES,
  hasExternalNetworkPermission,
  type PluginContentPart,
  type PluginInjectionScope,
  type TaintLevel,
  type VerifiedSessionBoundScope,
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
}).strict()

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
  taintLevel: TaintLevel
  taintPolicy?: 'strict_confirm' | 'safe_scoped_sink' | undefined
  taintDecision?: string | undefined
  taintBoundary?: string | undefined
  taintReason?: string | undefined
}

/** Validate JSON tool arguments against a JSON Schema object before dispatching direct or meta-tool calls. */
export function validateToolArgsAgainstSchema(
  args: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): { ok: true } | { ok: false; issues: string[] } {
  if (!schema || typeof schema !== 'object') return { ok: true }
  const issues: string[] = []
  const required = Array.isArray(schema['required']) ? (schema['required'] as unknown[]).filter((r): r is string => typeof r === 'string') : []
  for (const key of required) {
    if (!(key in args) || args[key] === undefined) {
      issues.push(`missing required argument "${key}"`)
    }
  }
  const props = schema['properties'] && typeof schema['properties'] === 'object'
    ? (schema['properties'] as Record<string, Record<string, unknown>>)
    : undefined
  if (schema['additionalProperties'] === false && props) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(props, key)) {
        issues.push(`unexpected argument "${key}"`)
      }
    }
  }
  if (props) {
    for (const [key, val] of Object.entries(args)) {
      if (val === undefined) continue
      const propSchema = props[key]
      if (!propSchema || typeof propSchema !== 'object') continue
      const expectedType = propSchema['type']
      if (typeof expectedType === 'string') {
        const typeOk =
          (expectedType === 'string' && typeof val === 'string')
          || (expectedType === 'number' && typeof val === 'number' && Number.isFinite(val))
          || (expectedType === 'integer' && typeof val === 'number' && Number.isInteger(val))
          || (expectedType === 'boolean' && typeof val === 'boolean')
          || (expectedType === 'array' && Array.isArray(val))
          || (expectedType === 'object' && val !== null && typeof val === 'object' && !Array.isArray(val))
        if (!typeOk) {
          issues.push(`argument "${key}" must be of type ${expectedType}`)
        }
      }
      if (Array.isArray(propSchema['enum']) && !propSchema['enum'].includes(val)) {
        issues.push(`argument "${key}" must be one of [${propSchema['enum'].map(String).join(', ')}]`)
      }
      if (typeof val === 'number') {
        if (typeof propSchema['minimum'] === 'number' && val < propSchema['minimum']) {
          issues.push(`argument "${key}" must be >= ${propSchema['minimum']}`)
        }
        if (typeof propSchema['maximum'] === 'number' && val > propSchema['maximum']) {
          issues.push(`argument "${key}" must be <= ${propSchema['maximum']}`)
        }
      }
      if (typeof val === 'string') {
        if (typeof propSchema['minLength'] === 'number' && val.length < propSchema['minLength']) {
          issues.push(`argument "${key}" length must be >= ${propSchema['minLength']}`)
        }
        if (typeof propSchema['maxLength'] === 'number' && val.length > propSchema['maxLength']) {
          issues.push(`argument "${key}" length must be <= ${propSchema['maxLength']}`)
        }
      }
    }
  }
  return issues.length === 0 ? { ok: true } : { ok: false, issues }
}

export interface PluginMcpGatewayDeps {
  plugins: PluginManager
  epochs: ToolEpochService
  sessionTaint?: SessionTaintService | undefined
  resolveSessionMeta?: (sessionId: string) => Promise<{
    privacy?: 'normal' | 'private' | 'sensitive'
    permissionMode?: 'read' | 'write' | 'full' | null
    planMode?: boolean
    projectId?: string | null
    deviceId?: string | null
    cwd?: string | null
    botId?: string | null
    botKind?: string | null
    botTemplateId?: string | null
    botExecutionStance?: string | null
  } | null>
  /** Optional kernel HITL verifier for tools requiring unconditional human confirmation (`strict_confirm`). */
  verifyHumanApproval?: (opts: {
    sessionId: string
    actorId: string
    decisionId: string
    pluginId: string
    toolName: string
    args: Record<string, unknown>
  }) => Promise<boolean>
  /** Kernel-derived bound scope (worktree allocation, bound PR metadata, project/session) for `safe_scoped_sink` enforcement. */
  resolveSessionBoundScope?: (sessionId: string) => Promise<VerifiedSessionBoundScope | null>
  /** Hardened kernel dispatcher for plugin tools with `executor: { kind: 'device_verb', verb }`. */
  callDeviceVerb?: (
    deviceId: string,
    params: DeviceVerbParams,
    opts: { pluginId: string; projectId?: string | null | undefined; sessionId?: string | undefined; bypassStrictConfirm?: boolean | undefined },
  ) => Promise<DeviceVerbResult>
  /** Validate an `attachment_ref` part against session ownership, privacy, and stored MIME type. */
  validateAttachmentRef?: (opts: {
    attachmentId: string
    declaredMimeType: string
    pluginId: string
    sessionId: string
    sessionPrivacy: 'normal' | 'private' | 'sensitive'
  }) => Promise<{ ok: true } | { ok: false; reason: string }>
  checkBotToolAccess?: BotTemplateToolAccessChecker | undefined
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
      } else if (part.type === 'citation') {
        content.push({
          type: 'text',
          text: JSON.stringify({
            type: 'citation',
            scheme: part.scheme,
            resourceId: part.resourceId,
            label: part.label,
            ...(part.quote ? { quote: part.quote } : {}),
            ...(part.locator ? { locator: part.locator } : {}),
          }),
        })
      } else if (part.type === 'file_ref') {
        content.push({
          type: 'text',
          text: JSON.stringify({
            type: 'file_ref',
            ...(part.path ? { path: part.path } : {}),
            ...(part.blobId ? { blobId: part.blobId } : {}),
            ...(part.pluginId ? { pluginId: part.pluginId } : {}),
            ...(part.mimeType ? { mimeType: part.mimeType } : {}),
            ...(part.label ? { label: part.label } : {}),
            ...(part.lineStart !== undefined ? { lineStart: part.lineStart } : {}),
            ...(part.lineEnd !== undefined ? { lineEnd: part.lineEnd } : {}),
          }),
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
  private readonly sessionTaint: SessionTaintService | undefined
  private readonly resolveSessionMeta: PluginMcpGatewayDeps['resolveSessionMeta']
  private readonly verifyHumanApproval: PluginMcpGatewayDeps['verifyHumanApproval']
  private readonly resolveSessionBoundScope: PluginMcpGatewayDeps['resolveSessionBoundScope']
  private readonly callDeviceVerb: PluginMcpGatewayDeps['callDeviceVerb']
  private readonly validateAttachmentRef: PluginMcpGatewayDeps['validateAttachmentRef']
  private readonly checkBotToolAccess: BotTemplateToolAccessChecker | undefined
  private readonly onAudit: PluginMcpGatewayDeps['onAudit']
  private readonly now: () => number

  constructor(deps: PluginMcpGatewayDeps) {
    this.plugins = deps.plugins
    this.epochs = deps.epochs
    this.sessionTaint = deps.sessionTaint
    this.resolveSessionMeta = deps.resolveSessionMeta
    this.verifyHumanApproval = deps.verifyHumanApproval
    this.resolveSessionBoundScope = deps.resolveSessionBoundScope
    this.callDeviceVerb = deps.callDeviceVerb
    this.validateAttachmentRef = deps.validateAttachmentRef
    this.checkBotToolAccess = deps.checkBotToolAccess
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
    ctx: {
      sessionId: string
      epoch: SessionToolEpoch
      sessionPrivacy: 'normal' | 'private' | 'sensitive'
      permissionMode?: 'read' | 'write' | 'full' | null
      planMode?: boolean
      projectId?: string | null
      deviceId?: string | null
      cwd?: string | null
      botId?: string | null
      botTemplateId?: string | null
      botExecutionStance?: string | null
      viaMetaTool: boolean
    },
  ): Promise<{ content: Array<Record<string, unknown>>; structuredContent: Record<string, unknown>; isError: boolean }> {
    const startedAt = this.now()
    let status = 'ok'
    const pluginRec = this.plugins.getPlugin(entry.pluginId)
    const liveTool = pluginRec?.manifest.contributes?.tools?.find((t) => t.name === entry.toolName)
    const taintScopeKeys = [`session:${ctx.sessionId}`, 'global']
    if (ctx.projectId) taintScopeKeys.push(`project:${ctx.projectId}`)
    if (ctx.botId) taintScopeKeys.push(`bot:${ctx.botId}`)
    const sessionSnapshots = this.plugins.snapshots.readForScopes(taintScopeKeys).filter((s) => {
      if (!this.plugins.isEnabled(s.pluginId)) return false
      if (ctx.sessionPrivacy === 'sensitive' && this.plugins.getPlugin(s.pluginId)?.trustTier !== 'official') return false
      return true
    })
    const persistedTaint = this.sessionTaint
      ? await this.sessionTaint.getEffectiveTaint(ctx.sessionId).catch(() => 'external_untrusted' as const)
      : 'user_local'
    const hasUntrustedSessionTaint =
      persistedTaint === 'external_untrusted'
      || sessionSnapshots.some((s) => s.taintLevel === 'external_untrusted')
    const hasPluginExternalPerm = pluginRec ? hasExternalNetworkPermission(pluginRec.manifest.permissions ?? []) : false
    const taintLevel: TaintLevel = (hasUntrustedSessionTaint || hasPluginExternalPerm) ? 'external_untrusted' : 'user_local'
    const effectiveTaintPolicy = liveTool?.taintPolicy ?? entry.taintPolicy ?? 'strict_confirm'
    let taintDecision: string | undefined
    let taintBoundary: string | undefined
    let taintReason: string | undefined

    try {
      // 1. Tombstone check: plugin disabled globally, uninstalled, or overridden off for this session mid-epoch.
      const overrides = await this.epochs.listSessionOverrides(ctx.sessionId)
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

      // 2. Re-verify trust/tier: write/act tools may NEVER execute through `aa_plugin_tools`, even if manifest changed mid-epoch.
      const effectiveTier = liveTool?.tier ?? entry.tier
      if (ctx.viaMetaTool && effectiveTier === 'act') {
        status = 'E_FORBIDDEN'
        return toMcpToolResult(
          {
            ok: false,
            code: 'E_FORBIDDEN',
            retryable: false,
            pluginId: entry.pluginId,
            tool: entry.gatewayToolName,
            message: 'Write/act tools may never be executed via aa_plugin_tools.',
          },
          { isError: true },
        )
      }

      // 2b. Read-only / Plan session hard gate: BOTH user sessions AND Bot sessions in `read` or `plan` mode
      //     cannot execute `tier: 'act'` plugin tools, with ONE narrow auditable exception: a `scoped_mcp_only`
      //     Bot whose template explicitly granted this plugin tool (which still undergoes taint + strict_confirm + safe_scoped_sink).
      const isScopedMcpTemplateActAllowed = Boolean(
        ctx.botId
        && ctx.botExecutionStance === 'scoped_mcp_only'
        && ctx.botTemplateId
        && ctx.planMode !== true
        && pluginRec?.manifest.contributes?.botTemplates?.some(
          (tpl) => `${entry.pluginId}:${tpl.key}` === ctx.botTemplateId
            && (tpl.defaultToolGrants.pluginTools ?? []).includes(entry.toolName),
        ),
      )
      if ((ctx.permissionMode === 'read' || ctx.planMode === true) && effectiveTier === 'act' && !isScopedMcpTemplateActAllowed) {
        status = 'E_FORBIDDEN'
        return toMcpToolResult(
          {
            ok: false,
            code: 'E_FORBIDDEN',
            reason: 'readonly_session_mode',
            retryable: false,
            pluginId: entry.pluginId,
            tool: entry.gatewayToolName,
            message: `Write/act tool "${entry.gatewayToolName}" is blocked while the session is in read-only or plan mode.`,
          },
          { isError: true },
        )
      }

      // 3. Privacy hard gate (re-checked at call time in case session privacy changed mid-session).
      if (ctx.sessionPrivacy === 'sensitive' && pluginRec?.trustTier !== 'official') {
        status = 'E_FORBIDDEN_SENSITIVE_PRIVACY'
        return toMcpToolResult(
          {
            ok: false,
            code: 'E_FORBIDDEN',
            reason: 'sensitive_session_privacy_gate',
            retryable: false,
            pluginId: entry.pluginId,
            tool: entry.gatewayToolName,
            message: 'Third-party plugin tools and multimodal outputs are blocked in sensitive sessions.',
          },
          { isError: true },
        )
      }
      if (
        ctx.sessionPrivacy === 'private'
        && liveTool?.recommendedTargets?.allowedPrivacy
        && !liveTool.recommendedTargets.allowedPrivacy.includes('private')
      ) {
        status = 'E_FORBIDDEN'
        return toMcpToolResult(
          {
            ok: false,
            code: 'E_FORBIDDEN',
            retryable: false,
            pluginId: entry.pluginId,
            tool: entry.gatewayToolName,
            message: `Tool "${entry.gatewayToolName}" is not permitted in private sessions.`,
          },
          { isError: true },
        )
      }

      // 3b. Bot template upgrade governance gate: enforce `pending_user_approval` and `user_tool_overrides`
      //     for elevated `act` tools and newly introduced `network:outbound` domains on the live call path!
      if (ctx.botId && this.checkBotToolAccess) {
        const declaredDomains = (pluginRec?.manifest.permissions ?? [])
          .flatMap((p) => (
            typeof p === 'object' && p !== null && p.kind === 'network:outbound' && Array.isArray(p.domains)
              ? p.domains.filter((d): d is string => typeof d === 'string')
              : []
          ))
        const botAccess = await this.checkBotToolAccess(ctx.botId, {
          pluginId: entry.pluginId,
          toolName: entry.toolName,
          gatewayToolName: entry.gatewayToolName,
          declaredOutboundDomains: declaredDomains,
        })
        if (!botAccess.allowed) {
          status = botAccess.code ?? 'E_APPROVAL_REQUIRED'
          return toMcpToolResult(
            {
              ok: false,
              code: status,
              retryable: false,
              pluginId: entry.pluginId,
              tool: entry.gatewayToolName,
              ...(botAccess.approvalId ? { approvalId: botAccess.approvalId } : {}),
              ...(botAccess.kind ? { approvalKind: botAccess.kind } : {}),
              ...(botAccess.target ? { approvalTarget: botAccess.target } : {}),
              message: botAccess.reason ?? `Tool "${entry.gatewayToolName}" is blocked pending Bot template upgrade approval.`,
            },
            { isError: true },
          )
        }
      }

      // 4. Sanitize & validate arguments against declared JSON Schema BEFORE taint scope & dispatch.
      //    `humanDecisionId` is a kernel HITL envelope field (verified via `verifyHumanApproval`), so strip it
      //    before validating strict `additionalProperties: false` tool schemas or forwarding to executors.
      const rawApprovalDecisionId = typeof args['humanDecisionId'] === 'string' && args['humanDecisionId'].trim()
        ? args['humanDecisionId'].trim()
        : undefined
      const safeArgs = (sanitizeCapabilityPayload(args) ?? {}) as Record<string, unknown>
      const declaredProps = (liveTool?.inputSchema ?? entry.inputSchema)?.['properties']
      if (!declaredProps || typeof declaredProps !== 'object' || !Object.hasOwn(declaredProps, 'humanDecisionId')) {
        delete safeArgs['humanDecisionId']
      }
      const argCheck = validateToolArgsAgainstSchema(safeArgs, liveTool?.inputSchema ?? entry.inputSchema)
      if (!argCheck.ok) {
        status = 'E_VALIDATION'
        return toMcpToolResult(
          {
            ok: false,
            code: 'E_VALIDATION',
            retryable: false,
            pluginId: entry.pluginId,
            tool: entry.gatewayToolName,
            issues: argCheck.issues,
            message: `Invalid arguments for "${entry.gatewayToolName}": ${argCheck.issues.join('; ')}`,
          },
          { isError: true },
        )
      }

      // 5. Kernel-enforced `strict_confirm` (unconditional human gate for remote push / merge / branch removal / PR verdict)
      //    and `taintPolicy: 'safe_scoped_sink'` gate for direct `act` tools under `external_untrusted` taint.
      const resolvedBoundScope = this.resolveSessionBoundScope
        ? await this.resolveSessionBoundScope(ctx.sessionId).catch(() => null)
        : null
      const boundScope: VerifiedSessionBoundScope = {
        sessionId: ctx.sessionId,
        ...(ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
        ...(ctx.deviceId !== undefined ? { deviceId: ctx.deviceId } : {}),
        ...(resolvedBoundScope ?? {}),
      }
      const effectiveExecutor = liveTool?.executor ?? entry.executor
      const mustAlwaysConfirmHuman =
        effectiveTier === 'act'
        && (
          liveTool?.requiresHumanApproval === true
          || entry.requiresHumanApproval === true
          || (
            effectiveExecutor?.kind === 'device_verb'
            && (
              effectiveExecutor.verb === 'git.push'
              || effectiveExecutor.verb === 'git.merge'
              || effectiveExecutor.verb === 'git.worktree.remove'
            )
          )
        )
      const actorId = ctx.botId ? `bot:${ctx.botId}` : `bot:session:${ctx.sessionId}`
      let verifiedHumanDecisionId: string | undefined
      if (mustAlwaysConfirmHuman) {
        if (rawApprovalDecisionId && this.verifyHumanApproval) {
          const ok = await this.verifyHumanApproval({
            sessionId: ctx.sessionId,
            actorId,
            decisionId: rawApprovalDecisionId,
            pluginId: entry.pluginId,
            toolName: entry.toolName,
            args: safeArgs,
          }).catch(() => false)
          if (ok) verifiedHumanDecisionId = rawApprovalDecisionId
        }
        if (!verifiedHumanDecisionId) {
          status = 'E_APPROVAL_REQUIRED'
          taintDecision = 'blocked_strict_confirm'
          taintReason = `Tool "${entry.gatewayToolName}" requires explicit human confirmation (strict_confirm) and cannot run autonomously via MCP.`
          return toMcpToolResult(
            {
              ok: false,
              code: 'E_APPROVAL_REQUIRED',
              retryable: false,
              requiresConfirmation: true,
              pluginId: entry.pluginId,
              tool: entry.gatewayToolName,
              taintLevel,
              taintPolicy: 'strict_confirm',
              taintDecision: 'blocked_strict_confirm',
              message: taintReason,
            },
            { isError: true },
          )
        }
      }

      const effectiveTaintScope = liveTool?.taintScope ?? entry.taintScope
      if (effectiveTier === 'act' && hasUntrustedSessionTaint && !verifiedHumanDecisionId) {
        const taintEval = evaluateSafeScopedSinkPolicy({
          tier: effectiveTier,
          taintLevel: 'external_untrusted',
          taintPolicy: effectiveTaintPolicy,
          taintScope: effectiveTaintScope,
          trustTier: pluginRec?.trustTier,
          args: safeArgs,
          boundScope,
        })
        taintDecision = taintEval.decision
        taintBoundary = taintEval.boundary
        taintReason = taintEval.reason
        if (!taintEval.allowed) {
          status = taintEval.code ?? 'E_APPROVAL_REQUIRED'
          return toMcpToolResult(
            {
              ok: false,
              code: status,
              retryable: false,
              pluginId: entry.pluginId,
              tool: entry.gatewayToolName,
              taintLevel: 'external_untrusted',
              taintPolicy: effectiveTaintPolicy,
              taintDecision: taintEval.decision,
              ...(taintEval.boundary ? { taintBoundary: taintEval.boundary } : {}),
              message: taintEval.reason ?? `Tool "${entry.gatewayToolName}" blocked under external_untrusted taint.`,
            },
            { isError: true },
          )
        }
      }

      // Never stamp AI tool calls as `'kernel'`; bind actor strictly to the bot or user session.
      const verifiedCtx = freezeVerifiedContext({
        callerActor: ctx.botId ? `bot:${ctx.botId}` : `bot:session:${ctx.sessionId}`,
        ...(verifiedHumanDecisionId ? { humanDecisionId: verifiedHumanDecisionId } : {}),
        sessionId: ctx.sessionId,
        sessionPrivacy: ctx.sessionPrivacy,
        taintLevel,
        boundScope,
      })

      // 6. Dispatch to in-process handler, hardened `device_verb`, OR out-of-process Sidecar host manager.
      const handler = this.plugins.getToolHandler(entry.pluginId, entry.toolName)
      let out: Record<string, unknown>
      if (handler) {
        out = await handler(safeArgs, verifiedCtx)
      } else if (effectiveExecutor?.kind === 'device_verb' && this.callDeviceVerb) {
        const targetDeviceId = boundScope.deviceId ?? ctx.deviceId
        if (!targetDeviceId) {
          status = 'E_DEVICE_OFFLINE'
          return toMcpToolResult(
            {
              ok: false,
              code: 'E_DEVICE_OFFLINE',
              retryable: true,
              pluginId: entry.pluginId,
              tool: entry.gatewayToolName,
              message: 'No target device is bound to this session for device_verb execution.',
            },
            { isError: true },
          )
        }
        const defaultRepoPath = boundScope.worktreePath ?? boundScope.repoRoot ?? ctx.cwd ?? undefined
        if (!defaultRepoPath) {
          status = 'E_FORBIDDEN'
          return toMcpToolResult(
            {
              ok: false,
              code: 'E_FORBIDDEN',
              retryable: false,
              pluginId: entry.pluginId,
              tool: entry.gatewayToolName,
              message: 'Session has no bound worktree or working directory for device_verb execution.',
            },
            { isError: true },
          )
        }
        const normPosix = (p: string): string | null => {
          if (!p || /[\x00-\x1f\x7f]/.test(p)) return null
          const s = p.replace(/\\/g, '/')
          if (s.split('/').includes('..')) return null
          const n = posixPath.normalize(s)
          return n === '/' ? '/' : n.replace(/\/+$/, '')
        }
        const verbArgs: Record<string, unknown> = { ...safeArgs }
        // Confine EVERY `device_verb` call (read OR act, tainted OR untainted) to the session's bound workspace!
        if (typeof verbArgs['repoPath'] === 'string' && verbArgs['repoPath'].trim()) {
          const reqNorm = normPosix(verbArgs['repoPath'].trim())
          const boundNorm = normPosix(defaultRepoPath)
          const withinBound = Boolean(
            reqNorm && boundNorm && (
              boundScope.worktreePath
                ? reqNorm === boundNorm
                : (reqNorm === boundNorm || reqNorm.startsWith(`${boundNorm}/`))
            ),
          )
          if (!withinBound) {
            status = 'E_FORBIDDEN'
            return toMcpToolResult(
              {
                ok: false,
                code: 'E_FORBIDDEN',
                retryable: false,
                pluginId: entry.pluginId,
                tool: entry.gatewayToolName,
                message: `repoPath "${verbArgs['repoPath']}" escapes session-bound workspace "${defaultRepoPath}"`,
              },
              { isError: true },
            )
          }
          verbArgs['repoPath'] = boundScope.worktreePath ?? verbArgs['repoPath'].trim()
        } else {
          verbArgs['repoPath'] = defaultRepoPath
        }
        if (effectiveExecutor.verb === 'git.commit' || effectiveExecutor.verb === 'git.push' || effectiveExecutor.verb === 'git.merge') {
          const branchField = effectiveExecutor.verb === 'git.merge' ? 'sourceBranch' : 'branchName'
          if ((effectiveExecutor.verb === 'git.push' || effectiveExecutor.verb === 'git.merge') && (!boundScope.worktreePath || !boundScope.branchName)) {
            status = 'E_FORBIDDEN'
            return toMcpToolResult(
              {
                ok: false,
                code: 'E_FORBIDDEN',
                retryable: false,
                pluginId: entry.pluginId,
                tool: entry.gatewayToolName,
                message: `${effectiveExecutor.verb} via MCP requires a session bound to an isolated git worktree`,
              },
              { isError: true },
            )
          }
          if (boundScope.branchName) {
            if (typeof verbArgs[branchField] === 'string' && verbArgs[branchField].trim() !== boundScope.branchName) {
              status = 'E_FORBIDDEN'
              return toMcpToolResult(
                {
                  ok: false,
                  code: 'E_FORBIDDEN',
                  retryable: false,
                  pluginId: entry.pluginId,
                  tool: entry.gatewayToolName,
                  message: `${branchField} "${verbArgs[branchField]}" does not match bound worktree branch "${boundScope.branchName}"`,
                },
                { isError: true },
              )
            }
            if (effectiveExecutor.verb === 'git.push' || effectiveExecutor.verb === 'git.merge') {
              verbArgs[branchField] = boundScope.branchName
            }
          }
          if (effectiveExecutor.verb === 'git.push') {
            const targetRemoteBr = typeof verbArgs['remoteBranch'] === 'string' ? verbArgs['remoteBranch'].trim() : ''
            if (targetRemoteBr === 'main' || targetRemoteBr === 'master') {
              status = 'E_FORBIDDEN'
              return toMcpToolResult(
                {
                  ok: false,
                  code: 'E_FORBIDDEN',
                  retryable: false,
                  pluginId: entry.pluginId,
                  tool: entry.gatewayToolName,
                  message: `pushing directly to protected remote branch "${targetRemoteBr}" via MCP is forbidden`,
                },
                { isError: true },
              )
            }
          }
          if (effectiveExecutor.verb === 'git.merge' && typeof verbArgs['targetBranch'] === 'string' && verbArgs['targetBranch'].trim()) {
            const tb = verbArgs['targetBranch'].trim()
            if (tb !== 'main' && tb !== 'master') {
              status = 'E_FORBIDDEN'
              return toMcpToolResult(
                {
                  ok: false,
                  code: 'E_FORBIDDEN',
                  retryable: false,
                  pluginId: entry.pluginId,
                  tool: entry.gatewayToolName,
                  message: `unexpected targetBranch "${tb}" for MCP git.merge`,
                },
                { isError: true },
              )
            }
          }
          if (effectiveExecutor.verb === 'git.commit') {
            delete verbArgs['branchName']
            delete verbArgs['force']
          }
        }
        const verbPayload: Record<string, unknown> = {
          ...verbArgs,
          verb: effectiveExecutor.verb,
        }
        const verbRes = await this.callDeviceVerb(targetDeviceId, verbPayload as DeviceVerbParams, {
          pluginId: entry.pluginId,
          projectId: boundScope.projectId ?? ctx.projectId,
          sessionId: ctx.sessionId,
          ...(verifiedHumanDecisionId ? { bypassStrictConfirm: true } : {}),
        })
        out = verbRes as unknown as Record<string, unknown>
      } else if (pluginRec?.runtimeKind === 'out-of-proc-sidecar' && this.plugins.sidecars) {
        const sidecarToolName = effectiveExecutor?.kind === 'sidecar_mcp'
          ? effectiveExecutor.toolName
          : entry.toolName
        out = await this.plugins.sidecars.callTool(entry.pluginId, sidecarToolName, safeArgs, verifiedCtx)
      } else {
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

      const { contentParts, ...rest } = out as { contentParts?: PluginContentPart[]; [k: string]: unknown }
      let validatedParts: PluginContentPart[] | undefined
      if (contentParts !== undefined) {
        const partCheck = validatePluginContentParts(contentParts)
        if (!partCheck.ok) {
          status = 'E_VALIDATION'
          return toMcpToolResult(
            {
              ok: false,
              code: 'E_VALIDATION',
              retryable: false,
              pluginId: entry.pluginId,
              tool: entry.gatewayToolName,
              issues: partCheck.issues,
              message: `Plugin tool returned invalid contentParts: ${partCheck.issues.join('; ')}`,
            },
            { isError: true },
          )
        }
        validatedParts = partCheck.value
        for (const part of validatedParts) {
          if (part.type === 'attachment_ref') {
            if (!this.validateAttachmentRef) {
              status = 'E_FORBIDDEN'
              return toMcpToolResult(
                {
                  ok: false,
                  code: 'E_FORBIDDEN',
                  retryable: false,
                  pluginId: entry.pluginId,
                  tool: entry.gatewayToolName,
                  message: 'attachment_ref validation is unavailable in this gateway configuration',
                },
                { isError: true },
              )
            }
            const attCheck = await this.validateAttachmentRef({
              attachmentId: part.attachmentId,
              declaredMimeType: part.mimeType,
              pluginId: entry.pluginId,
              sessionId: ctx.sessionId,
              sessionPrivacy: ctx.sessionPrivacy,
            })
            if (!attCheck.ok) {
              status = 'E_FORBIDDEN'
              return toMcpToolResult(
                {
                  ok: false,
                  code: 'E_FORBIDDEN',
                  retryable: false,
                  pluginId: entry.pluginId,
                  tool: entry.gatewayToolName,
                  message: `Blocked unauthorized attachment_ref "${part.attachmentId}": ${attCheck.reason}`,
                },
                { isError: true },
              )
            }
          } else if (part.type === 'file_ref') {
            if (part.pluginId && part.pluginId !== entry.pluginId) {
              status = 'E_FORBIDDEN'
              return toMcpToolResult(
                {
                  ok: false,
                  code: 'E_FORBIDDEN',
                  retryable: false,
                  pluginId: entry.pluginId,
                  tool: entry.gatewayToolName,
                  message: `file_ref pluginId "${part.pluginId}" does not match owning plugin "${entry.pluginId}"`,
                },
                { isError: true },
              )
            }
            if (part.blobId && !part.pluginId) {
              part.pluginId = entry.pluginId
            }
          }
        }
      }
      const payload: Record<string, unknown> = { ok: true, ...rest }
      if (validatedParts && validatedParts.length > 0) {
        // Avoid doubling inline base64 image payloads in both `content` and `structuredContent`.
        payload['contentParts'] = validatedParts.map((part) =>
          part.type === 'image'
            ? {
                type: 'image',
                mimeType: part.mimeType,
                ...(part.alt ? { alt: part.alt } : {}),
                ...(part.width !== undefined ? { width: part.width } : {}),
                ...(part.height !== undefined ? { height: part.height } : {}),
                inlineOmitted: true,
              }
            : part,
        )
      }
      if (payload['ok'] === false) status = String(payload['code'] ?? 'E_VALIDATION')
      return toMcpToolResult(payload, {
        isError: payload['ok'] === false,
        maxBytes: entry.maxResultBytes ?? DEFAULT_PLUGIN_TOOL_MAX_RESULT_BYTES,
        ...(validatedParts ? { contentParts: validatedParts } : {}),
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
      const durationMs = Math.max(0, this.now() - startedAt)
      const auditEntry: GatewayCallAuditEntry = {
        sessionId: ctx.sessionId,
        epochId: ctx.epoch.epochId,
        pluginId: entry.pluginId,
        toolName: entry.toolName,
        gatewayToolName: entry.gatewayToolName,
        viaMetaTool: ctx.viaMetaTool,
        status,
        durationMs,
        taintLevel,
        taintPolicy: effectiveTaintPolicy,
        ...(taintDecision ? { taintDecision } : {}),
        ...(taintBoundary ? { taintBoundary } : {}),
        ...(taintReason ? { taintReason } : {}),
      }
      // Persist real underlying tool name (never just `aa_plugin_tools`) to `session_injection_audits`.
      // For `sensitive` sessions, never record non-official plaintext/invocation traces unless it is a
      // metadata-only privacy block denial (`E_FORBIDDEN_SENSITIVE_PRIVACY`).
      if (
        ctx.sessionPrivacy !== 'sensitive'
        || pluginRec?.trustTier === 'official'
        || status === 'E_FORBIDDEN_SENSITIVE_PRIVACY'
      ) {
        await this.epochs.recordToolCallAudit(auditEntry).catch(() => undefined)
      }
      this.onAudit?.(auditEntry)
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
          const sessionPrivacy = sessMeta?.privacy ?? 'normal'
          const epoch = await this.epochs.ensureActiveEpoch({
            sessionId,
            sessionPrivacy,
            scopes,
            ...(sessMeta?.botId !== undefined ? { botId: sessMeta.botId } : {}),
            ...(sessMeta?.botTemplateId !== undefined ? { botTemplateId: sessMeta.botTemplateId } : {}),
          })
          const isReadonlySession = sessMeta?.permissionMode === 'read' || sessMeta?.planMode === true
          const visibleDirect = epoch.directPluginTools.filter((t) => {
            const pluginRec = this.plugins.getPlugin(t.pluginId)
            if (sessionPrivacy === 'sensitive' && pluginRec?.trustTier !== 'official') return false
            if (isReadonlySession && t.tier === 'act') {
              const isScopedMcpTemplateActAllowed = Boolean(
                sessMeta?.botId
                && sessMeta?.botExecutionStance === 'scoped_mcp_only'
                && sessMeta?.botTemplateId
                && sessMeta?.planMode !== true
                && pluginRec?.manifest.contributes?.botTemplates?.some(
                  (tpl) => `${t.pluginId}:${tpl.key}` === sessMeta.botTemplateId
                    && (tpl.defaultToolGrants.pluginTools ?? []).includes(t.toolName),
                ),
              )
              if (!isScopedMcpTemplateActAllowed) return false
            }
            return true
          })
          const visibleFolded = sessionPrivacy === 'sensitive'
            ? epoch.foldedReadonlyTools.filter((t) => this.plugins.getPlugin(t.pluginId)?.trustTier === 'official')
            : epoch.foldedReadonlyTools
          const tools: Array<Record<string, unknown>> = visibleDirect.map((t) => ({
            name: t.gatewayToolName,
            description: `${t.description} [permission: ${t.tier}]`,
            inputSchema: t.inputSchema,
          }))
          if (visibleFolded.length > 0) {
            tools.push(this.buildMetaToolDef({ ...epoch, foldedReadonlyTools: visibleFolded }))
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
            ...(sessMeta?.botId !== undefined ? { botId: sessMeta.botId } : {}),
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
              const overrides = await this.epochs.listSessionOverrides(sessionId)
              const matched: FrozenPluginToolEntry[] = []
              for (const t of epoch.foldedReadonlyTools) {
                const pRec = this.plugins.getPlugin(t.pluginId)
                if (!this.plugins.isEnabled(t.pluginId) || overrides.get(t.pluginId) === false) continue
                if (sessionPrivacy === 'sensitive' && pRec?.trustTier !== 'official') continue
                const liveT = pRec?.manifest.contributes?.tools?.find((x) => x.name === t.toolName)
                if ((liveT?.tier ?? t.tier) === 'act') continue
                if (dom && t.slug.toLowerCase() !== dom) continue
                if (q && !t.gatewayToolName.toLowerCase().includes(q) && !t.description.toLowerCase().includes(q)) continue
                matched.push(t)
              }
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
            if (!m.tool || m.tool === META_TOOL_NAME) {
              return rpcErr(id, -32602, 'aa_plugin_tools(action="call") requires a valid folded "tool" name')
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
              permissionMode: sessMeta?.permissionMode,
              planMode: sessMeta?.planMode,
              projectId: sessMeta?.projectId,
              deviceId: sessMeta?.deviceId,
              cwd: sessMeta?.cwd,
              botId: sessMeta?.botId,
              botTemplateId: sessMeta?.botTemplateId,
              botExecutionStance: sessMeta?.botExecutionStance,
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
            permissionMode: sessMeta?.permissionMode,
            planMode: sessMeta?.planMode,
            projectId: sessMeta?.projectId,
            deviceId: sessMeta?.deviceId,
            cwd: sessMeta?.cwd,
            botId: sessMeta?.botId,
            botTemplateId: sessMeta?.botTemplateId,
            botExecutionStance: sessMeta?.botExecutionStance,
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
