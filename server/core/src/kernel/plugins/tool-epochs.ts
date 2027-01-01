/**
 * Frozen Per-Session Tool Surface Epochs (`session_tool_epochs`), Per-Session Plugin Overrides
 * (`session_plugin_overrides`), Session-Bound Gateway Tokens (`tok_sess_*`), and Injection Audits.
 *
 * Design invariants (design-final.md §3.4):
 * - Opening a session freezes a `session_tool_epochs` snapshot so KV prefix caches remain byte-stable.
 * - `tok_sess_*` tokens are bound ONLY to `session_id` (NEVER `epoch_id`), so compaction boundaries
 *   and explicit user reload-tools actions switch active epochs without invalidating the token.
 * - Single-session third-party tool budget: `MAX_PLUGIN_TOOLS = 12` & `MAX_PLUGIN_SCHEMA_TOKENS = 3,500`.
 * - **`tier: 'act'` tools NEVER fold into `aa_plugin_tools`!** Excess `read`/`none` tools fold into
 *   `folded_readonly_tools_json` and remain callable via `aa_plugin_tools` strictly within the active epoch.
 * - `session.privacy === 'sensitive'` hard-skips ALL non-official plugins.
 * - Epoch refresh happens ONLY on new session, explicit Injection Pill reload, `compaction_ended`,
 *   or executor switch — NEVER via `live_notify`.
 */
import { createHash, randomBytes } from 'node:crypto'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db, SqlRunner } from '../../db/pool.ts'
import { newId, safeEqual, sha256hex } from '../../util/ids.ts'
import type { PluginManager } from './manager.ts'
import {
  MAX_PLUGIN_SCHEMA_TOKENS,
  MAX_PLUGIN_TOOLS,
  estimateTokens,
  validatePluginToolWireName,
  type PluginInjectionScope,
  type PluginToolContribution,
  type PluginTrustTier,
  type SafeScopedSinkPolicy,
} from './types.ts'

export interface FrozenPluginToolEntry {
  pluginId: string
  slug: string
  toolName: string
  /** Name exposed on gateway `aa`: `<slug>_<toolName>`. */
  gatewayToolName: string
  /** Full Claude wire name: `mcp__aa__<slug>_<toolName>` (<= 64 chars). */
  wireName: string
  description: string
  inputSchema: Record<string, unknown>
  tier: 'none' | 'read' | 'act'
  taintPolicy: 'strict_confirm' | 'safe_scoped_sink'
  taintScope?: SafeScopedSinkPolicy | undefined
  requiresHumanApproval?: boolean | undefined
  executor?: PluginToolContribution['executor'] | undefined
  maxResultBytes?: number | undefined
  schemaTokens: number
}

export interface SessionToolEpoch {
  epochId: string
  sessionId: string
  kernelTools: string[]
  directPluginTools: FrozenPluginToolEntry[]
  foldedReadonlyTools: FrozenPluginToolEntry[]
  surfaceHash: string
  createdAt: number
  active: boolean
}

export interface FreezeEpochInput {
  sessionId: string
  kernelTools?: readonly string[] | undefined
  sessionPrivacy?: 'normal' | 'private' | 'sensitive' | undefined
  scopes?: readonly PluginInjectionScope[] | undefined
  botId?: string | null | undefined
  botTemplateId?: string | null | undefined
  workspaceHints?: readonly string[] | undefined
  maxDirectTools?: number | undefined
  maxSchemaTokens?: number | undefined
}

export type BotTemplateToolAccessChecker = (
  botId: string,
  opts: {
    pluginId?: string | undefined
    toolName: string
    gatewayToolName?: string | undefined
    declaredOutboundDomains?: readonly string[] | undefined
  },
) => Promise<{
  allowed: boolean
  code?: 'E_APPROVAL_REQUIRED' | 'E_FORBIDDEN'
  reason?: string
  approvalId?: string
  kind?: 'act_tool' | 'outbound_domain'
  target?: string
}>

export interface SessionPluginInjectionItem {
  pluginId: string
  slug: string
  displayName: string | { zh: string; en: string }
  trustTier: PluginTrustTier
  globalEnabled: boolean
  sessionOverride: boolean | null
  effectiveEnabled: boolean
  status: 'active' | 'folded' | 'skipped_privacy' | 'disabled_session' | 'disabled_global' | 'pending_reload'
  directToolCount: number
  foldedToolCount: number
  officialToolCount: number
  schemaTokens: number
  promptTokens: number
  contextTokens: number
  totalTokens: number
}

export interface RecordedToolCallAudit {
  ts: number
  epochId: string
  pluginId: string
  toolName: string
  gatewayToolName: string
  viaMetaTool: boolean
  status: string
  durationMs: number
  taintLevel?: 'trusted_metadata' | 'user_local' | 'external_untrusted'
  taintPolicy?: 'strict_confirm' | 'safe_scoped_sink'
  taintDecision?: string
  taintBoundary?: string
  taintReason?: string
}

export interface SessionInjectionSummary {
  sessionId: string
  privacy: 'normal' | 'private' | 'sensitive'
  epochId: string | null
  surfaceHash: string | null
  needsReload: boolean
  activePluginCount: number
  directToolCount: number
  foldedToolCount: number
  schemaTokens: number
  promptTokens: number
  contextTokens: number
  totalTokens: number
  plugins: SessionPluginInjectionItem[]
  recentToolCalls?: RecordedToolCallAudit[]
  updatedAt: number
}

interface EpochRow {
  epoch_id: string
  session_id: string
  kernel_tools_json: string[]
  direct_plugin_tools_json: FrozenPluginToolEntry[]
  folded_readonly_tools_json: FrozenPluginToolEntry[]
  surface_hash: string
  created_at: number
  active: boolean
}

interface OverrideRow {
  session_id: string
  plugin_id: string
  enabled: boolean
  updated_at: number
}

interface GatewayTokenRow {
  token_id: string
  session_id: string
  token_hash: string
  revoked_at: number | null
}

interface AuditRow {
  session_id: string
  epoch_id: string | null
  surface_hash: string | null
  compiled_hash: string | null
  prompt_tokens: number
  context_tokens: number
  total_tokens: number
  plugins_json: Array<{ pluginId: string; promptTokens?: number; contextTokens?: number }>
  tool_calls_json?: RecordedToolCallAudit[] | null
  updated_at: number
}

/** Derive canonical injection scopes for a Bot kind (only `chief` & `project` receive `steward_bots`). */
export function injectionScopesForBotKind(botKind?: string | null): PluginInjectionScope[] {
  if (botKind === 'chief' || botKind === 'project') {
    return ['plugin_bots', 'steward_bots']
  }
  return ['plugin_bots']
}
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')
const MAX_CACHED_SESSION_TOKENS = 2_000

function rowToEpoch(r: EpochRow): SessionToolEpoch {
  return {
    epochId: r.epoch_id,
    sessionId: r.session_id,
    kernelTools: Array.isArray(r.kernel_tools_json) ? r.kernel_tools_json : [],
    directPluginTools: Array.isArray(r.direct_plugin_tools_json) ? r.direct_plugin_tools_json : [],
    foldedReadonlyTools: Array.isArray(r.folded_readonly_tools_json) ? r.folded_readonly_tools_json : [],
    surfaceHash: r.surface_hash,
    createdAt: Number(r.created_at),
    active: r.active === true,
  }
}

function toolMatchesTarget(
  tool: PluginToolContribution,
  opts: {
    scopes: ReadonlySet<PluginInjectionScope>
    botTemplateId?: string | null | undefined
    workspaceHints?: ReadonlySet<string> | undefined
    hasCapability: (cap: string) => boolean
    sessionPrivacy: 'normal' | 'private' | 'sensitive'
  },
): boolean {
  const targets = tool.recommendedTargets
  if (!targets || !Array.isArray(targets.scopes) || targets.scopes.length === 0) return false

  if (opts.sessionPrivacy === 'private' && targets.allowedPrivacy && !targets.allowedPrivacy.includes('private')) {
    return false
  }
  if (targets.requiresCapabilities && targets.requiresCapabilities.length > 0) {
    for (const cap of targets.requiresCapabilities) {
      if (!opts.hasCapability(cap)) return false
    }
  }

  const scopeOverlap = targets.scopes.some((s) => opts.scopes.has(s))
  if (!scopeOverlap) return false

  if (opts.scopes.has('plugin_bots') && targets.botTemplates && targets.botTemplates.length > 0) {
    if (!opts.botTemplateId || !targets.botTemplates.includes(opts.botTemplateId)) {
      // Allow workspace_sessions / all_user_sessions match if also targeted
      if (!targets.scopes.some((s) => s !== 'plugin_bots' && opts.scopes.has(s))) return false
    }
  }
  if (targets.workspaceContains && targets.workspaceContains.length > 0 && opts.workspaceHints && opts.workspaceHints.size > 0) {
    const matched = targets.workspaceContains.some((pat) => {
      if (pat.startsWith('*.')) {
        const suffix = pat.slice(1)
        for (const h of opts.workspaceHints!) {
          if (h.endsWith(suffix)) return true
        }
        return false
      }
      return opts.workspaceHints!.has(pat)
    })
    if (!matched && !targets.scopes.includes('all_user_sessions') && !opts.scopes.has('plugin_bots')) {
      return false
    }
  }
  return true
}

/**
 * Partition candidate third-party gateway tools into `direct` vs `foldedReadonly` while strictly honoring:
 *  - `MAX_PLUGIN_TOOLS` (default 12) and `MAX_PLUGIN_SCHEMA_TOKENS` (default 3,500)
 *  - **`tier === 'act'` tools NEVER fold into `aa_plugin_tools`!**
 */
export function partitionToolsWithBudget(
  candidates: readonly FrozenPluginToolEntry[],
  opts: { maxDirectTools?: number; maxSchemaTokens?: number } = {},
): { direct: FrozenPluginToolEntry[]; foldedReadonly: FrozenPluginToolEntry[]; excludedAct: FrozenPluginToolEntry[] } {
  const maxTools = Math.max(1, opts.maxDirectTools ?? MAX_PLUGIN_TOOLS)
  const maxTokens = Math.max(200, opts.maxSchemaTokens ?? MAX_PLUGIN_SCHEMA_TOKENS)

  // Deterministic ordering: `act` tools get direct-slot priority (since they can NEVER fold),
  // followed by `read`/`none` tools.
  const actCandidates = candidates.filter((c) => c.tier === 'act')
  const roCandidates = candidates.filter((c) => c.tier !== 'act')

  const direct: FrozenPluginToolEntry[] = []
  const foldedReadonly: FrozenPluginToolEntry[] = []
  const excludedAct: FrozenPluginToolEntry[] = []
  let usedTokens = 0

  const metaToolReserveTokens = 160
  const totalCandidateTokens = candidates.reduce((s, c) => s + c.schemaTokens, 0)
  const needsMetaReserve =
    roCandidates.length > 0
    && (candidates.length > maxTools || totalCandidateTokens > maxTokens)

  const directSlotBudget = needsMetaReserve ? Math.max(0, maxTools - 1) : maxTools
  const directTokenBudget = needsMetaReserve ? Math.max(0, maxTokens - metaToolReserveTokens) : maxTokens

  for (const act of actCandidates) {
    if (direct.length + 1 <= directSlotBudget && usedTokens + act.schemaTokens <= directTokenBudget) {
      direct.push(act)
      usedTokens += act.schemaTokens
    } else {
      // Never fold `act` tools into aa_plugin_tools!
      excludedAct.push(act)
    }
  }

  const roTotalTokens = roCandidates.reduce((s, c) => s + c.schemaTokens, 0)
  const allRoFit = direct.length + roCandidates.length <= maxTools && usedTokens + roTotalTokens <= maxTokens

  if (allRoFit) {
    for (const ro of roCandidates) {
      direct.push(ro)
      usedTokens += ro.schemaTokens
    }
  } else {
    for (const ro of roCandidates) {
      if (direct.length + 1 <= directSlotBudget && usedTokens + ro.schemaTokens <= directTokenBudget) {
        direct.push(ro)
        usedTokens += ro.schemaTokens
      } else {
        foldedReadonly.push(ro)
      }
    }
  }

  return { direct, foldedReadonly, excludedAct }
}

export class ToolEpochService {
  private readonly db: Db
  private readonly plugins: PluginManager
  private readonly now: () => number
  private readonly checkBotToolAccess: BotTemplateToolAccessChecker | undefined
  /** Bounded cache of raw `tok_sess_*` tokens by `sessionId` for reuse across open/rehydrate. */
  private readonly rawSessionTokens = new Map<string, { token: string; tokenId: string }>()

  constructor(opts: {
    db: Db
    plugins: PluginManager
    now?: (() => number) | undefined
    checkBotToolAccess?: BotTemplateToolAccessChecker | undefined
  }) {
    this.db = opts.db
    this.plugins = opts.plugins
    this.now = opts.now ?? Date.now
    this.checkBotToolAccess = opts.checkBotToolAccess
  }

  async listSessionOverrides(sessionId: string, q: SqlRunner = this.db): Promise<Map<string, boolean>> {
    const rows = (await q.query<OverrideRow>(
      `SELECT session_id, plugin_id, enabled, updated_at FROM session_plugin_overrides WHERE session_id = $1`,
      [sessionId],
    )).rows
    return new Map(rows.map((r) => [r.plugin_id, r.enabled === true]))
  }

  async setSessionPluginOverride(
    sessionId: string,
    pluginId: string,
    enabled: boolean,
  ): Promise<{ sessionId: string; pluginId: string; enabled: boolean; updatedAt: number; needsReload: boolean }> {
    const plugin = this.plugins.getPlugin(pluginId)
    if (!plugin) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    const now = this.now()
    await this.db.query(
      `INSERT INTO session_plugin_overrides (session_id, plugin_id, enabled, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id, plugin_id)
       DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = EXCLUDED.updated_at`,
      [sessionId, pluginId, enabled, now],
    )
    return { sessionId, pluginId, enabled, updatedAt: now, needsReload: true }
  }

  /** Compute what the current plugin tool surface would be for a session right now (without persisting). */
  async computeCandidateSurface(input: FreezeEpochInput, q: SqlRunner = this.db): Promise<{
    kernelTools: string[]
    directPluginTools: FrozenPluginToolEntry[]
    foldedReadonlyTools: FrozenPluginToolEntry[]
    surfaceHash: string
  }> {
    const privacy = input.sessionPrivacy ?? 'normal'
    const scopes = new Set<PluginInjectionScope>(
      input.scopes && input.scopes.length > 0 ? input.scopes : ['workspace_sessions', 'all_user_sessions'],
    )
    const workspaceHints = input.workspaceHints ? new Set(input.workspaceHints) : undefined
    const overrides = await this.listSessionOverrides(input.sessionId, q)
    const kernelTools = [...new Set(input.kernelTools ?? [])].sort()

    const candidates: FrozenPluginToolEntry[] = []
    for (const item of this.plugins.listActiveGatewayTools()) {
      // Hard privacy gate: sensitive sessions skip all non-official plugins.
      if (privacy === 'sensitive' && item.trustTier !== 'official') continue
      const ov = overrides.get(item.pluginId)
      if (ov === false) continue
      // Even when explicitly overridden on for this session, required capabilities must still be satisfied.
      const reqCaps = item.tool.recommendedTargets?.requiresCapabilities
      if (reqCaps && reqCaps.length > 0 && reqCaps.some((cap) => !this.plugins.capabilities.has(cap))) {
        continue
      }
      const matched = ov === true || toolMatchesTarget(item.tool, {
        scopes,
        botTemplateId: input.botTemplateId,
        workspaceHints,
        hasCapability: (cap) => this.plugins.capabilities.has(cap),
        sessionPrivacy: privacy,
      })
      if (!matched) continue
      const { gatewayToolName, wireName } = validatePluginToolWireName(item.slug, item.tool.name)
      if (input.botId && this.checkBotToolAccess) {
        const pluginRec = this.plugins.getPlugin(item.pluginId)
        const declaredDomains = (pluginRec?.manifest.permissions ?? [])
          .flatMap((p) => (
            typeof p === 'object' && p !== null && p.kind === 'network:outbound' && Array.isArray(p.domains)
              ? p.domains.filter((d): d is string => typeof d === 'string')
              : []
          ))
        const access = await this.checkBotToolAccess(input.botId, {
          pluginId: item.pluginId,
          toolName: item.tool.name,
          gatewayToolName,
          declaredOutboundDomains: declaredDomains,
        })
        if (!access.allowed) continue
      }
      const schemaTokens = estimateTokens(
        JSON.stringify({
          name: gatewayToolName,
          description: item.tool.description,
          inputSchema: item.tool.inputSchema,
        }),
      )
      candidates.push({
        pluginId: item.pluginId,
        slug: item.slug,
        toolName: item.tool.name,
        gatewayToolName,
        wireName,
        description: item.tool.description,
        inputSchema: item.tool.inputSchema,
        tier: item.tool.tier,
        taintPolicy: item.tool.taintPolicy ?? 'strict_confirm',
        ...(item.tool.taintScope ? { taintScope: item.tool.taintScope } : {}),
        ...(item.tool.requiresHumanApproval === true ? { requiresHumanApproval: true } : {}),
        ...(item.tool.executor ? { executor: item.tool.executor } : {}),
        ...(item.tool.maxResultBytes !== undefined ? { maxResultBytes: item.tool.maxResultBytes } : {}),
        schemaTokens,
      })
    }

    candidates.sort((a, b) => a.gatewayToolName.localeCompare(b.gatewayToolName))
    const { direct, foldedReadonly } = partitionToolsWithBudget(candidates, {
      ...(input.maxDirectTools !== undefined ? { maxDirectTools: input.maxDirectTools } : {}),
      ...(input.maxSchemaTokens !== undefined ? { maxSchemaTokens: input.maxSchemaTokens } : {}),
    })

    const surfaceHash = sha256(
      JSON.stringify({
        kernelTools,
        direct: direct.map((t) => `${t.gatewayToolName}:${t.tier}`),
        folded: foldedReadonly.map((t) => `${t.gatewayToolName}:${t.tier}`),
      }),
    )

    return {
      kernelTools,
      directPluginTools: direct,
      foldedReadonlyTools: foldedReadonly,
      surfaceHash,
    }
  }

  /** Freeze a new active `session_tool_epochs` snapshot for `sessionId` (serialized per session via PG advisory xact lock). */
  async freezeEpoch(input: FreezeEpochInput): Promise<SessionToolEpoch> {
    const epochId = newId('ep')
    const now = this.now()
    const row = await this.db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`aa_epoch:${input.sessionId}`])
      const computed = await this.computeCandidateSurface(input, tx)
      await tx.query(
        `UPDATE session_tool_epochs SET active = FALSE WHERE session_id = $1 AND active = TRUE`,
        [input.sessionId],
      )
      const ins = await tx.query<EpochRow>(
        `INSERT INTO session_tool_epochs (
           epoch_id, session_id, kernel_tools_json, direct_plugin_tools_json,
           folded_readonly_tools_json, surface_hash, created_at, active
         ) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,TRUE)
         RETURNING *`,
        [
          epochId,
          input.sessionId,
          JSON.stringify(computed.kernelTools),
          JSON.stringify(computed.directPluginTools),
          JSON.stringify(computed.foldedReadonlyTools),
          computed.surfaceHash,
          now,
        ],
      )
      return ins.rows[0]!
    })
    return rowToEpoch(row)
  }

  async getActiveEpoch(sessionId: string, q: SqlRunner = this.db): Promise<SessionToolEpoch | null> {
    const row = (await q.query<EpochRow>(
      `SELECT * FROM session_tool_epochs WHERE session_id = $1 AND active = TRUE ORDER BY created_at DESC LIMIT 1`,
      [sessionId],
    )).rows[0]
    return row ? rowToEpoch(row) : null
  }

  async ensureActiveEpoch(input: FreezeEpochInput): Promise<SessionToolEpoch> {
    const existing = await this.getActiveEpoch(input.sessionId)
    if (existing) return existing
    const epochId = newId('ep')
    const now = this.now()
    const row = await this.db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`aa_epoch:${input.sessionId}`])
      const recheck = (await tx.query<EpochRow>(
        `SELECT * FROM session_tool_epochs WHERE session_id = $1 AND active = TRUE ORDER BY created_at DESC LIMIT 1`,
        [input.sessionId],
      )).rows[0]
      if (recheck) return recheck
      const computed = await this.computeCandidateSurface(input, tx)
      const ins = await tx.query<EpochRow>(
        `INSERT INTO session_tool_epochs (
           epoch_id, session_id, kernel_tools_json, direct_plugin_tools_json,
           folded_readonly_tools_json, surface_hash, created_at, active
         ) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,TRUE)
         RETURNING *`,
        [
          epochId,
          input.sessionId,
          JSON.stringify(computed.kernelTools),
          JSON.stringify(computed.directPluginTools),
          JSON.stringify(computed.foldedReadonlyTools),
          computed.surfaceHash,
          now,
        ],
      )
      return ins.rows[0]!
    })
    return rowToEpoch(row)
  }

  /**
   * Explicitly reload a session's frozen tool epoch (triggered by Injection Pill button,
   * `compaction_ended`, or executor switch — NEVER emits `live_notify`).
   * Serialized per session with a Postgres advisory xact lock so concurrent reloads never collide.
   */
  async reloadEpoch(
    sessionId: string,
    opts: Omit<FreezeEpochInput, 'sessionId'> & { reason?: string } = {},
  ): Promise<{ previousEpochId: string | null; epoch: SessionToolEpoch; changed: boolean }> {
    const epochId = newId('ep')
    const now = this.now()
    return this.db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`aa_epoch:${sessionId}`])
      const prev = await this.getActiveEpoch(sessionId, tx)
      const computed = await this.computeCandidateSurface(
        {
          ...opts,
          sessionId,
          kernelTools: opts.kernelTools ?? prev?.kernelTools ?? [],
        },
        tx,
      )
      await tx.query(
        `UPDATE session_tool_epochs SET active = FALSE WHERE session_id = $1 AND active = TRUE`,
        [sessionId],
      )
      const ins = await tx.query<EpochRow>(
        `INSERT INTO session_tool_epochs (
           epoch_id, session_id, kernel_tools_json, direct_plugin_tools_json,
           folded_readonly_tools_json, surface_hash, created_at, active
         ) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,TRUE)
         RETURNING *`,
        [
          epochId,
          sessionId,
          JSON.stringify(computed.kernelTools),
          JSON.stringify(computed.directPluginTools),
          JSON.stringify(computed.foldedReadonlyTools),
          computed.surfaceHash,
          now,
        ],
      )
      const next = rowToEpoch(ins.rows[0]!)
      return {
        previousEpochId: prev?.epochId ?? null,
        epoch: next,
        changed: prev?.surfaceHash !== next.surfaceHash,
      }
    })
  }

  /**
   * Ensure a durable, revocable gateway token `tok_sess_*` bound ONLY to `session_id` (NOT `epoch_id`).
   * Reuses the cached raw token if still unrevoked; otherwise mints a fresh one and persists its SHA-256 hash.
   */
  async ensureSessionGatewayToken(sessionId: string): Promise<{ token: string; tokenId: string }> {
    const cached = this.rawSessionTokens.get(sessionId)
    if (cached) {
      const check = (await this.db.query<{ revoked_at: number | null }>(
        `SELECT revoked_at FROM session_gateway_tokens WHERE token_id = $1 LIMIT 1`,
        [cached.tokenId],
      )).rows[0]
      if (check && check.revoked_at === null) {
        return cached
      }
      this.rawSessionTokens.delete(sessionId)
    }
    const raw = 'tok_sess_' + randomBytes(32).toString('base64url')
    const tokenId = newId('sgt')
    const hash = sha256hex(raw)
    const now = this.now()
    await this.db.query(
      `INSERT INTO session_gateway_tokens (token_id, session_id, token_hash, prefix, issued_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [tokenId, sessionId, hash, raw.slice(0, 14), now],
    )
    if (this.rawSessionTokens.size >= MAX_CACHED_SESSION_TOKENS) {
      const oldest = this.rawSessionTokens.keys().next().value
      if (oldest !== undefined) this.rawSessionTokens.delete(oldest)
    }
    const entry = { token: raw, tokenId }
    this.rawSessionTokens.set(sessionId, entry)
    return entry
  }

  /** Authenticate a `tok_sess_*` bearer credential strictly for `/api/v1/mcp/gateway`. */
  async authenticateGatewayToken(rawToken: string | undefined): Promise<{ sessionId: string; tokenId: string }> {
    if (!rawToken || !rawToken.startsWith('tok_sess_') || rawToken.length > 512) {
      throw new ProtocolError('E_UNAUTHENTICATED', 'valid session gateway token (tok_sess_*) is required')
    }
    const hash = sha256hex(rawToken)
    const row = (await this.db.query<GatewayTokenRow>(
      `SELECT token_id, session_id, token_hash, revoked_at FROM session_gateway_tokens WHERE token_hash = $1 LIMIT 1`,
      [hash],
    )).rows[0]
    if (!row || !safeEqual(row.token_hash, hash)) {
      throw new ProtocolError('E_UNAUTHENTICATED', 'invalid session gateway token')
    }
    if (row.revoked_at !== null) {
      throw new ProtocolError('E_TOKEN_REVOKED', 'session gateway token has been revoked')
    }
    return { sessionId: row.session_id, tokenId: row.token_id }
  }

  async revokeSessionGatewayTokens(sessionId: string, reason = 'session_closed'): Promise<number> {
    this.rawSessionTokens.delete(sessionId)
    const res = await this.db.query(
      `UPDATE session_gateway_tokens SET revoked_at = $2, revoked_reason = $3 WHERE session_id = $1 AND revoked_at IS NULL`,
      [sessionId, this.now(), reason],
    )
    return res.rowCount ?? 0
  }

  /** Clean up all per-session plugin epoch/override/token/audit state when a session is permanently deleted. */
  async purgeSessionState(sessionId: string): Promise<void> {
    this.rawSessionTokens.delete(sessionId)
    await this.db.tx(async (tx) => {
      await tx.query(`DELETE FROM session_gateway_tokens WHERE session_id = $1`, [sessionId])
      await tx.query(`DELETE FROM session_plugin_overrides WHERE session_id = $1`, [sessionId])
      await tx.query(`DELETE FROM session_injection_audits WHERE session_id = $1`, [sessionId])
      await tx.query(`DELETE FROM session_tool_epochs WHERE session_id = $1`, [sessionId])
    })
  }

  /** Persist per-session injection audit metrics (merges prompt/context tokens cleanly without clobbering). */
  async recordInjectionAudit(input: {
    sessionId: string
    epochId?: string | null | undefined
    surfaceHash?: string | null | undefined
    compiledHash?: string | null | undefined
    promptTokens?: number | undefined
    contextTokens?: number | undefined
    plugins: Array<{ pluginId: string; promptTokens?: number | undefined; contextTokens?: number | undefined }>
  }): Promise<void> {
    const now = this.now()
    const existing = (await this.db.query<AuditRow>(
      `SELECT * FROM session_injection_audits WHERE session_id = $1 LIMIT 1`,
      [input.sessionId],
    )).rows[0]

    const mergedByPlugin = new Map<string, { pluginId: string; promptTokens: number; contextTokens: number }>()
    if (existing && Array.isArray(existing.plugins_json)) {
      for (const prev of existing.plugins_json) {
        mergedByPlugin.set(prev.pluginId, {
          pluginId: prev.pluginId,
          promptTokens: Number(prev.promptTokens ?? 0),
          contextTokens: Number(prev.contextTokens ?? 0),
        })
      }
    }
    for (const item of input.plugins) {
      const prev = mergedByPlugin.get(item.pluginId)
      mergedByPlugin.set(item.pluginId, {
        pluginId: item.pluginId,
        promptTokens: item.promptTokens !== undefined ? Math.max(0, Math.round(item.promptTokens)) : (prev?.promptTokens ?? 0),
        contextTokens: item.contextTokens !== undefined ? Math.max(0, Math.round(item.contextTokens)) : (prev?.contextTokens ?? 0),
      })
    }
    const mergedPlugins = [...mergedByPlugin.values()]
    const promptTokens = input.promptTokens !== undefined
      ? Math.max(0, Math.round(input.promptTokens))
      : Number(existing?.prompt_tokens ?? 0)
    const contextTokens = input.contextTokens !== undefined
      ? Math.max(0, Math.round(input.contextTokens))
      : Number(existing?.context_tokens ?? 0)
    const totalTokens = promptTokens + contextTokens

    await this.db.query(
      `INSERT INTO session_injection_audits (
         session_id, epoch_id, surface_hash, compiled_hash,
         prompt_tokens, context_tokens, total_tokens, plugins_json, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
       ON CONFLICT (session_id) DO UPDATE SET
         epoch_id = COALESCE(EXCLUDED.epoch_id, session_injection_audits.epoch_id),
         surface_hash = COALESCE(EXCLUDED.surface_hash, session_injection_audits.surface_hash),
         compiled_hash = COALESCE(EXCLUDED.compiled_hash, session_injection_audits.compiled_hash),
         prompt_tokens = EXCLUDED.prompt_tokens,
         context_tokens = EXCLUDED.context_tokens,
         total_tokens = EXCLUDED.total_tokens,
         plugins_json = EXCLUDED.plugins_json,
         updated_at = EXCLUDED.updated_at`,
      [
        input.sessionId,
        input.epochId ?? null,
        input.surfaceHash ?? null,
        input.compiledHash ?? null,
        promptTokens,
        contextTokens,
        totalTokens,
        JSON.stringify(mergedPlugins),
        now,
      ],
    )
  }

  /** Record a real underlying plugin tool invocation (direct or via `aa_plugin_tools`) in `session_injection_audits`. */
  async recordToolCallAudit(input: {
    sessionId: string
    epochId: string
    pluginId: string
    toolName: string
    gatewayToolName: string
    viaMetaTool: boolean
    status: string
    durationMs: number
    taintLevel?: 'trusted_metadata' | 'user_local' | 'external_untrusted' | undefined
    taintPolicy?: 'strict_confirm' | 'safe_scoped_sink' | undefined
    taintDecision?: string | undefined
    taintBoundary?: string | undefined
    taintReason?: string | undefined
  }): Promise<void> {
    const now = this.now()
    const entry: RecordedToolCallAudit = {
      ts: now,
      epochId: input.epochId,
      pluginId: input.pluginId,
      toolName: input.toolName,
      gatewayToolName: input.gatewayToolName,
      viaMetaTool: input.viaMetaTool,
      status: input.status,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      ...(input.taintLevel ? { taintLevel: input.taintLevel } : {}),
      ...(input.taintPolicy ? { taintPolicy: input.taintPolicy } : {}),
      ...(input.taintDecision ? { taintDecision: input.taintDecision } : {}),
      ...(input.taintBoundary ? { taintBoundary: input.taintBoundary } : {}),
      ...(input.taintReason ? { taintReason: input.taintReason } : {}),
    }
    await this.db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`aa_audit:${input.sessionId}`])
      const existing = (await tx.query<{ tool_calls_json: RecordedToolCallAudit[] | null }>(
        `SELECT tool_calls_json FROM session_injection_audits WHERE session_id = $1 LIMIT 1`,
        [input.sessionId],
      )).rows[0]
      const prev = Array.isArray(existing?.tool_calls_json) ? existing.tool_calls_json : []
      const next = [...prev, entry].slice(-100)
      await tx.query(
        `INSERT INTO session_injection_audits (
           session_id, epoch_id, prompt_tokens, context_tokens, total_tokens,
           plugins_json, tool_calls_json, updated_at
         ) VALUES ($1, $2, 0, 0, 0, '[]'::jsonb, $3::jsonb, $4)
         ON CONFLICT (session_id) DO UPDATE SET
           epoch_id = COALESCE(session_injection_audits.epoch_id, EXCLUDED.epoch_id),
           tool_calls_json = EXCLUDED.tool_calls_json,
           updated_at = EXCLUDED.updated_at`,
        [input.sessionId, input.epochId, JSON.stringify(next), now],
      )
    })
  }

  async getToolCallAudits(sessionId: string): Promise<RecordedToolCallAudit[]> {
    const row = (await this.db.query<{ tool_calls_json: RecordedToolCallAudit[] | null }>(
      `SELECT tool_calls_json FROM session_injection_audits WHERE session_id = $1 LIMIT 1`,
      [sessionId],
    )).rows[0]
    return Array.isArray(row?.tool_calls_json) ? row.tool_calls_json : []
  }

  /** Build real-time summary powering the Chat top bar Injection Pill (`GET /api/v1/sessions/:id/injection-summary`). */
  async buildInjectionSummary(
    sessionId: string,
    opts: {
      sessionPrivacy?: 'normal' | 'private' | 'sensitive' | undefined
      projectId?: string | null | undefined
      botId?: string | null | undefined
      scopes?: readonly PluginInjectionScope[] | undefined
      botTemplateId?: string | null | undefined
    } = {},
  ): Promise<SessionInjectionSummary> {
    const privacy = opts.sessionPrivacy ?? 'normal'
    const [epoch, overrides, auditRow] = await Promise.all([
      this.getActiveEpoch(sessionId),
      this.listSessionOverrides(sessionId),
      this.db.query<AuditRow>(`SELECT * FROM session_injection_audits WHERE session_id = $1 LIMIT 1`, [sessionId])
        .then((r) => r.rows[0] ?? null),
    ])

    const candidate = await this.computeCandidateSurface({
      sessionId,
      sessionPrivacy: privacy,
      kernelTools: epoch?.kernelTools ?? [],
      ...(opts.scopes ? { scopes: opts.scopes } : {}),
      ...(opts.botTemplateId !== undefined ? { botTemplateId: opts.botTemplateId } : {}),
    })
    const needsReload = epoch !== null && epoch.surfaceHash !== candidate.surfaceHash

    const scopeKeys = [`session:${sessionId}`, 'global']
    if (opts.projectId) scopeKeys.push(`project:${opts.projectId}`)
    if (opts.botId) scopeKeys.push(`bot:${opts.botId}`)
    const liveContextTokensByPlugin = this.plugins.snapshots.estimateScopeTokensByPlugin(scopeKeys)

    const auditByPlugin = new Map<string, { promptTokens: number; contextTokens: number }>()
    if (auditRow && Array.isArray(auditRow.plugins_json)) {
      for (const item of auditRow.plugins_json) {
        auditByPlugin.set(item.pluginId, {
          promptTokens: Number(item.promptTokens ?? 0),
          contextTokens: Number(item.contextTokens ?? 0),
        })
      }
    }

    const directByPlugin = new Map<string, FrozenPluginToolEntry[]>()
    const foldedByPlugin = new Map<string, FrozenPluginToolEntry[]>()
    for (const t of epoch?.directPluginTools ?? candidate.directPluginTools) {
      const list = directByPlugin.get(t.pluginId) ?? []
      list.push(t)
      directByPlugin.set(t.pluginId, list)
    }
    for (const t of epoch?.foldedReadonlyTools ?? candidate.foldedReadonlyTools) {
      const list = foldedByPlugin.get(t.pluginId) ?? []
      list.push(t)
      foldedByPlugin.set(t.pluginId, list)
    }

    const plugins: SessionPluginInjectionItem[] = []
    let totalDirectTools = 0
    let totalFoldedTools = 0
    let totalSchemaTokens = 0
    let totalPromptTokens = 0
    let totalContextTokens = 0
    let activePluginCount = 0

    for (const rec of this.plugins.listPlugins({ includeUninstalled: false })) {
      const ov = overrides.has(rec.pluginId) ? overrides.get(rec.pluginId)! : null
      const privacySkipped = privacy === 'sensitive' && rec.trustTier !== 'official'
      const effectiveEnabled = rec.enabled && ov !== false && !privacySkipped

      const directList = privacySkipped ? [] : (directByPlugin.get(rec.pluginId) ?? [])
      const foldedList = privacySkipped ? [] : (foldedByPlugin.get(rec.pluginId) ?? [])
      const officialToolCount = rec.trustTier === 'official'
        ? (rec.manifest.contributes?.tools ?? []).filter((t) => Boolean(t.officialAlias)).length
        : 0

      const schemaTokens = directList.reduce((s, t) => s + t.schemaTokens, 0)
      const audited = auditByPlugin.get(rec.pluginId)
      const fallbackPromptTokens = effectiveEnabled
        ? (rec.manifest.contributes?.prompts ?? []).reduce(
            (s, p) => s + Math.min(p.tokenBudget.maxTokens, estimateTokens(typeof p.template === 'string' ? p.template : (p.template?.zh ?? ''))),
            0,
          )
        : 0
      const promptTokens = effectiveEnabled ? (audited?.promptTokens ?? fallbackPromptTokens) : 0
      const contextTokens = effectiveEnabled ? (audited?.contextTokens ?? (liveContextTokensByPlugin[rec.pluginId] ?? 0)) : 0
      const totalTokens = schemaTokens + promptTokens + contextTokens

      const inCurrentEpoch = directList.length > 0 || foldedList.length > 0
      const candidateHasTools = candidate.directPluginTools.some((t) => t.pluginId === rec.pluginId)
        || candidate.foldedReadonlyTools.some((t) => t.pluginId === rec.pluginId)

      let status: SessionPluginInjectionItem['status']
      if (!rec.enabled) status = 'disabled_global'
      else if (privacySkipped) status = 'skipped_privacy'
      else if (ov === false) status = 'disabled_session'
      else if (epoch !== null && inCurrentEpoch !== candidateHasTools) status = 'pending_reload'
      else if (foldedList.length > 0 && directList.length === 0) status = 'folded'
      else status = 'active'

      if (effectiveEnabled && (status === 'active' || status === 'folded' || status === 'pending_reload')) {
        activePluginCount++
      }
      totalDirectTools += directList.length
      totalFoldedTools += foldedList.length
      totalSchemaTokens += schemaTokens
      totalPromptTokens += promptTokens
      totalContextTokens += contextTokens

      plugins.push({
        pluginId: rec.pluginId,
        slug: rec.slug,
        displayName: rec.manifest.displayName,
        trustTier: rec.trustTier,
        globalEnabled: rec.enabled,
        sessionOverride: ov,
        effectiveEnabled,
        status,
        directToolCount: directList.length,
        foldedToolCount: foldedList.length,
        officialToolCount,
        schemaTokens,
        promptTokens,
        contextTokens,
        totalTokens,
      })
    }

    return {
      sessionId,
      privacy,
      epochId: epoch?.epochId ?? null,
      surfaceHash: epoch?.surfaceHash ?? null,
      needsReload,
      activePluginCount,
      directToolCount: totalDirectTools,
      foldedToolCount: totalFoldedTools,
      schemaTokens: totalSchemaTokens,
      promptTokens: totalPromptTokens,
      contextTokens: totalContextTokens,
      totalTokens: totalSchemaTokens + totalPromptTokens + totalContextTokens,
      plugins,
      recentToolCalls: Array.isArray(auditRow?.tool_calls_json) ? auditRow.tool_calls_json.slice(-25) : [],
      updatedAt: auditRow ? Number(auditRow.updated_at) : this.now(),
    }
  }
}
