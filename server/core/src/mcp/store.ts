/**
 * Core MCP Server Registry, Built-in Worker Isolation Guard, Per-Super-Agent Bindings,
 * and Effective Mount Config Builder (`@anywhereai/core` Features 1–3, 5–8).
 */
import {
  BUILTIN_MONITOR_AGENT_ID,
  BUILTIN_MONITOR_BOT_NAME,
  BUILTIN_REPORTER_AGENT_ID,
  BUILTIN_REPORTER_BOT_NAME,
  ProtocolError,
  isBuiltinWorkerBotName,
  isSuperAgentEligibleForMcp,
  publicMcpToolName,
  validateMcpServerSlug,
  type EffectiveMcpMount,
  type McpAgentBinding,
  type McpAgentBindingPut,
  type McpAuthConfig,
  type McpAuthStatus,
  type McpAuthType,
  type McpCachedTool,
  type McpConnectionStatus,
  type McpServerCreate,
  type McpServerInfo,
  type McpServerPatch,
  type McpServerSummary,
  type McpServerView,
  type McpTransport,
  type NodeHello,
} from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import type { SecretVault } from '../kernel/secrets.ts'
import { newId } from '../util/ids.ts'
import type { Log } from '../util/logger.ts'
import {
  buildEffectiveAuthHeaders,
  decryptOAuthTokens,
  decryptSecrets,
  deriveInitialAuthStatus,
  encryptSecrets,
  hasDestinationChanged,
  mergeCredentialsForCreate,
  mergeCredentialsForPatch,
  projectMaskedSecrets,
  wipeCredentials,
} from './credentials.ts'
import type { McpRevocationSnapshot } from './oauth.ts'
import { resolveEffectiveBotPolicy } from '../bots/policy.ts'

interface McpServerRow {
  id: string
  slug: string
  name: string
  enabled: boolean
  transport: McpTransport
  url: string | null
  command: string | null
  args_json: string[] | null
  cwd: string | null
  auth_type: McpAuthType
  auth_config_json: McpAuthConfig | null
  auth_status: McpAuthStatus
  connection_status: McpConnectionStatus
  last_error: string | null
  last_tested_at: number | null
  last_latency_ms: number | null
  server_info_json: McpServerInfo | null
  instructions: string | null
  cached_tools_json: McpCachedTool[] | null
  tool_call_timeout_ms: number | null
  version: number
  created_at: number
  updated_at: number
}

interface McpCredentialRow {
  server_id: string
  secrets_enc: string | null
  oauth_tokens_enc: string | null
  oauth_meta_json: Record<string, unknown> | null
  grant_version: number
  updated_at: number
}

interface McpBindingRow {
  server_id: string
  agent_id: string
  enabled: boolean
  allowed_tools_json: string[] | null
  created_at: number
  updated_at: number
}

export interface McpRegistryDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  vault: SecretVault
  onSyncNeeded?: (agentIds: string[]) => Promise<void> | void
  onTokensCleared?: (snapshot: McpRevocationSnapshot) => Promise<void> | void
}

function isPgUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505'
}

const MAX_CACHED_TOOL_SCHEMA_BYTES = 32_768

function boundToolInputSchema(raw: Record<string, unknown> | undefined): McpCachedTool['inputSchema'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  try {
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') <= MAX_CACHED_TOOL_SCHEMA_BYTES) {
      return raw as McpCachedTool['inputSchema']
    }
  } catch {
    // Non-serializable schema falls back to minimal object schema
  }
  return { type: 'object' }
}

export function normalizeCachedTools(
  slug: string,
  tools: Array<{ name: string; description?: string | undefined; inputSchema?: Record<string, unknown> | undefined }>,
): McpCachedTool[] {
  const seenRaw = new Set<string>()
  const seenPublic = new Set<string>()
  const out: McpCachedTool[] = []
  for (const t of tools) {
    if (typeof t.name !== 'string' || t.name.length === 0 || t.name.length > 200) continue
    if (seenRaw.has(t.name)) {
      throw new ProtocolError('E_CONFLICT', `duplicate MCP tool "${t.name}" on server "${slug}"`, {
        reason: 'duplicate_mcp_tool',
        toolName: t.name,
      })
    }
    seenRaw.add(t.name)
    const publicName = publicMcpToolName(slug, t.name)
    if (seenPublic.has(publicName)) {
      throw new ProtocolError('E_CONFLICT', `MCP tool "${t.name}" collides on public name "${publicName}"`, {
        reason: 'duplicate_mcp_tool',
        toolName: t.name,
        publicName,
      })
    }
    seenPublic.add(publicName)
    const boundedSchema = boundToolInputSchema(t.inputSchema)
    out.push({
      name: t.name,
      publicName,
      ...(typeof t.description === 'string' ? { description: t.description.slice(0, 8_000) } : {}),
      ...(boundedSchema !== undefined ? { inputSchema: boundedSchema } : {}),
    })
  }
  return out
}

export class McpRegistryService {
  readonly db: Db
  readonly hub: Hub
  readonly cfg: Config
  readonly log: Log
  readonly vault: SecretVault
  private onSyncNeeded: ((agentIds: string[]) => Promise<void> | void) | undefined
  private onTokensCleared: ((snapshot: McpRevocationSnapshot) => Promise<void> | void) | undefined

  constructor(deps: McpRegistryDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.cfg = deps.cfg
    this.log = deps.log
    this.vault = deps.vault
    this.onSyncNeeded = deps.onSyncNeeded
    this.onTokensCleared = deps.onTokensCleared
  }

  setHooks(hooks: {
    onSyncNeeded?: ((agentIds: string[]) => Promise<void> | void) | undefined
    onTokensCleared?: ((snapshot: McpRevocationSnapshot) => Promise<void> | void) | undefined
  }): void {
    if (hooks.onSyncNeeded !== undefined) this.onSyncNeeded = hooks.onSyncNeeded
    if (hooks.onTokensCleared !== undefined) this.onTokensCleared = hooks.onTokensCleared
  }

  private emitChange(detail: {
    serverId?: string | undefined
    agentId?: string | undefined
    action: 'created' | 'updated' | 'deleted' | 'tested' | 'auth_changed' | 'binding_changed'
  }): void {
    try {
      this.hub.fanout.publishGlobal({
        type: 'mcp_changed',
        ...(detail.serverId ? { serverId: detail.serverId } : {}),
        ...(detail.agentId ? { agentId: detail.agentId } : {}),
        action: detail.action,
        at: Date.now(),
      })
    } catch (err) {
      this.log.warn({ err, detail }, 'failed to publish mcp_changed stream event')
    }
  }

  private async notifySync(agentIds: string[]): Promise<void> {
    if (!this.onSyncNeeded || agentIds.length === 0) return
    try {
      await this.onSyncNeeded(agentIds)
    } catch (err) {
      this.log.warn({ err, agentIds }, 'mcp sync hook failed')
    }
  }

  private toServerView(row: McpServerRow, cred?: McpCredentialRow | null): McpServerView {
    const secrets = decryptSecrets(this.vault, cred?.secrets_enc)
    const oauthTokens = decryptOAuthTokens(this.vault, cred?.oauth_tokens_enc)
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      enabled: row.enabled,
      transport: row.transport,
      url: row.url,
      command: row.command,
      args: Array.isArray(row.args_json) ? row.args_json : [],
      cwd: row.cwd,
      authType: row.auth_type,
      authConfig: row.auth_config_json ?? {},
      credentials: projectMaskedSecrets(secrets, oauthTokens),
      authStatus: row.auth_status,
      connectionStatus: row.connection_status,
      lastError: row.last_error,
      lastTestedAt: row.last_tested_at,
      lastLatencyMs: row.last_latency_ms,
      serverInfo: row.server_info_json,
      instructions: row.instructions,
      cachedTools: Array.isArray(row.cached_tools_json) ? row.cached_tools_json : [],
      toolCallTimeoutMs: row.tool_call_timeout_ms,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private toBinding(row: McpBindingRow): McpAgentBinding {
    return {
      serverId: row.server_id,
      agentId: row.agent_id,
      enabled: row.enabled,
      allowedTools: Array.isArray(row.allowed_tools_json) ? row.allowed_tools_json : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /**
   * Enforce strict Super Agent eligibility before any binding read/write.
   * Rejects built-in workers (`ag_monitor`, `ag_reporter`, `'监控员'`, `'报告员'`) and ineligible
   * agents (`cli`, etc.) with `403 E_FORBIDDEN`, and unknown non-chief agents with `404 E_NO_AGENT`.
   */
  async assertAgentEligibleForMcp(agentId: string): Promise<void> {
    const trimmed = agentId.trim()
    if (!trimmed) {
      throw new ProtocolError('E_VALIDATION', 'agentId is required')
    }
    if (
      trimmed === BUILTIN_MONITOR_AGENT_ID ||
      trimmed === BUILTIN_REPORTER_AGENT_ID ||
      trimmed === this.cfg.AA_MONITOR_AGENT_ID ||
      trimmed === this.cfg.AA_REPORTER_AGENT_ID ||
      trimmed === BUILTIN_MONITOR_BOT_NAME ||
      trimmed === BUILTIN_REPORTER_BOT_NAME ||
      isBuiltinWorkerBotName(trimmed)
    ) {
      throw new ProtocolError('E_FORBIDDEN', 'built-in worker bots cannot access MCP servers', {
        agentId: trimmed,
      })
    }

    // Policy-compiler check: block ANY `plugin_worker`, `headless`, `scoped_mcp_only`, or `external-mcp` Bot
    // (also matching runtime `host_agent_id` aliases so DSH alias IDs can never bypass the floor).
    let regBot = await this.hub.botRegistry?.getBot(trimmed).catch(() => undefined)
    if (!regBot) {
      const aliasRow = (await this.db.query<{ id: string }>(
        `SELECT id FROM bots WHERE host_agent_id = $1 AND status <> 'deleted' LIMIT 1`,
        [trimmed],
      ).catch(() => ({ rows: [] as Array<{ id: string }> }))).rows[0]
      if (aliasRow) regBot = await this.hub.botRegistry?.getBot(aliasRow.id).catch(() => undefined)
    }
    if (regBot && regBot.status !== 'deleted') {
      const policy = resolveEffectiveBotPolicy({
        bot: regBot,
        plugins: this.hub.plugins,
        capabilities: this.hub.plugins?.capabilities,
      })
      if (!policy.allowExternalMcpRelay) {
        throw new ProtocolError('E_FORBIDDEN', `bot "${trimmed}" (${policy.botTier}) is not allowed to access external MCP relay`, {
          agentId: trimmed,
          botTier: policy.botTier,
          lockedReasons: [...policy.lockedReasons],
        })
      }
    }

    const devices = (
      await this.db.query<{ id: string; node_hello: NodeHello | null }>(
        `SELECT id, node_hello FROM devices WHERE revoked_at IS NULL`,
      )
    ).rows

    const matches = devices.flatMap((d) =>
      (d.node_hello?.agents ?? []).filter((a) => a.id === trimmed),
    )

    if (matches.length > 0) {
      for (const a of matches) {
        if (
          !isSuperAgentEligibleForMcp(a, {
            monitorId: this.cfg.AA_MONITOR_AGENT_ID,
            reporterId: this.cfg.AA_REPORTER_AGENT_ID,
          })
        ) {
          throw new ProtocolError('E_FORBIDDEN', 'agent is not eligible for MCP bindings', {
            agentId: trimmed,
            kind: a.kind,
          })
        }
      }
      return
    }

    if (trimmed === 'chief') return

    throw new ProtocolError('E_NO_AGENT', 'agent not found', { agentId: trimmed })
  }

  /** Non-throwing eligibility check used by `buildEffectiveMcpConfigForAgent` & defense-in-depth filtering. */
  async isAgentEligibleForMcp(agentId: string): Promise<boolean> {
    const trimmed = agentId.trim()
    if (!trimmed) return false
    if (
      trimmed === BUILTIN_MONITOR_AGENT_ID ||
      trimmed === BUILTIN_REPORTER_AGENT_ID ||
      trimmed === this.cfg.AA_MONITOR_AGENT_ID ||
      trimmed === this.cfg.AA_REPORTER_AGENT_ID ||
      trimmed === BUILTIN_MONITOR_BOT_NAME ||
      trimmed === BUILTIN_REPORTER_BOT_NAME ||
      isBuiltinWorkerBotName(trimmed)
    ) {
      return false
    }

    let regBot = await this.hub.botRegistry?.getBot(trimmed).catch(() => undefined)
    if (!regBot) {
      const aliasRow = (await this.db.query<{ id: string }>(
        `SELECT id FROM bots WHERE host_agent_id = $1 AND status <> 'deleted' LIMIT 1`,
        [trimmed],
      ).catch(() => ({ rows: [] as Array<{ id: string }> }))).rows[0]
      if (aliasRow) regBot = await this.hub.botRegistry?.getBot(aliasRow.id).catch(() => undefined)
    }
    if (regBot && regBot.status !== 'deleted') {
      const policy = resolveEffectiveBotPolicy({
        bot: regBot,
        plugins: this.hub.plugins,
        capabilities: this.hub.plugins?.capabilities,
      })
      if (!policy.allowExternalMcpRelay) return false
    }

    const devices = (
      await this.db.query<{ id: string; node_hello: NodeHello | null }>(
        `SELECT id, node_hello FROM devices WHERE revoked_at IS NULL`,
      )
    ).rows

    const matches = devices.flatMap((d) =>
      (d.node_hello?.agents ?? []).filter((a) => a.id === trimmed),
    )
    if (matches.length > 0) {
      return matches.every((a) =>
        isSuperAgentEligibleForMcp(a, {
          monitorId: this.cfg.AA_MONITOR_AGENT_ID,
          reporterId: this.cfg.AA_REPORTER_AGENT_ID,
        }),
      )
    }
    return trimmed === 'chief'
  }

  private assertSlugValid(slug: string): void {
    const res = validateMcpServerSlug(slug)
    if (!res.ok) {
      if (res.reason === 'reserved') {
        throw new ProtocolError('E_CONFLICT', res.message, { reason: 'reserved_slug', slug })
      }
      throw new ProtocolError('E_VALIDATION', res.message, { slug })
    }
  }

  async listServers(): Promise<McpServerSummary[]> {
    const rows = (
      await this.db.query<
        McpServerRow & {
          secrets_enc: string | null
          oauth_tokens_enc: string | null
          binding_count: number
        }
      >(
        `SELECT s.*, c.secrets_enc, c.oauth_tokens_enc,
                COALESCE(b.cnt, 0)::int AS binding_count
         FROM mcp_servers s
         LEFT JOIN mcp_server_credentials c ON c.server_id = s.id
         LEFT JOIN (
           SELECT server_id, COUNT(*) AS cnt
           FROM mcp_agent_bindings
           GROUP BY server_id
         ) b ON b.server_id = s.id
         ORDER BY s.created_at ASC, s.id ASC`,
      )
    ).rows

    return rows.map((row) => {
      const view = this.toServerView(row, {
        server_id: row.id,
        secrets_enc: row.secrets_enc,
        oauth_tokens_enc: row.oauth_tokens_enc,
        oauth_meta_json: null,
        grant_version: 1,
        updated_at: row.updated_at,
      })
      return {
        ...view,
        toolCount: view.cachedTools.length,
        bindingCount: row.binding_count,
      }
    })
  }

  async getServer(id: string): Promise<McpServerView> {
    const row = (
      await this.db.query<
        McpServerRow & { secrets_enc: string | null; oauth_tokens_enc: string | null }
      >(
        `SELECT s.*, c.secrets_enc, c.oauth_tokens_enc
         FROM mcp_servers s
         LEFT JOIN mcp_server_credentials c ON c.server_id = s.id
         WHERE s.id = $1`,
        [id],
      )
    ).rows[0]
    if (!row) {
      throw new ProtocolError('E_NOT_FOUND', 'MCP server not found', { serverId: id })
    }
    return this.toServerView(row, {
      server_id: row.id,
      secrets_enc: row.secrets_enc,
      oauth_tokens_enc: row.oauth_tokens_enc,
      oauth_meta_json: null,
      grant_version: 1,
      updated_at: row.updated_at,
    })
  }

  async createServer(input: McpServerCreate): Promise<McpServerView> {
    this.assertSlugValid(input.slug)
    if (input.transport === 'stdio' && input.authType !== 'none') {
      throw new ProtocolError('E_VALIDATION', 'stdio transport only supports authType "none"')
    }
    const cachedTools = normalizeCachedTools(input.slug, input.cachedTools ?? [])
    const secrets = mergeCredentialsForCreate(input.transport, input.authType, input.credentials)
    const secretsEnc = encryptSecrets(this.vault, secrets)
    const authStatus = deriveInitialAuthStatus(input.authType, secrets)
    const connectionStatus: McpConnectionStatus = input.enabled ? 'unknown' : 'disabled'
    const now = Date.now()
    const id = newId('mcp')

    const url = input.transport === 'stdio' ? null : (input.url ?? null)
    const command = input.transport === 'stdio' ? (input.command ?? null) : null
    const args = input.transport === 'stdio' ? input.args : []
    const cwd = input.transport === 'stdio' ? (input.cwd ?? null) : null

    try {
      await this.db.tx(async (tx) => {
        await tx.query(
          `INSERT INTO mcp_servers (
            id, slug, name, enabled, transport, url, command, args_json, cwd,
            auth_type, auth_config_json, auth_status, connection_status,
            cached_tools_json, tool_call_timeout_ms, version, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9,
            $10, $11::jsonb, $12, $13,
            $14::jsonb, $15, 1, $16, $16
          )`,
          [
            id,
            input.slug,
            input.name,
            input.enabled,
            input.transport,
            url,
            command,
            JSON.stringify(args),
            cwd,
            input.authType,
            JSON.stringify(input.authConfig ?? {}),
            authStatus,
            connectionStatus,
            JSON.stringify(cachedTools),
            input.toolCallTimeoutMs ?? null,
            now,
          ],
        )
        await tx.query(
          `INSERT INTO mcp_server_credentials (
            server_id, secrets_enc, oauth_tokens_enc, oauth_meta_json, grant_version, updated_at
          ) VALUES ($1, $2, NULL, '{}'::jsonb, 1, $3)`,
          [id, secretsEnc, now],
        )
      })
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new ProtocolError('E_CONFLICT', `MCP server slug "${input.slug}" already exists`, {
          reason: 'duplicate_slug',
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
        })
      }
      throw err
    }

    this.emitChange({ serverId: id, action: 'created' })
    return this.getServer(id)
  }

  async patchServer(id: string, input: McpServerPatch): Promise<McpServerView> {
    let affectedAgentIds: string[] = []
    let shouldSync = false
    let revocationSnapshot: McpRevocationSnapshot | undefined

    try {
      await this.db.tx(async (tx) => {
        const row = (
          await tx.query<McpServerRow>(`SELECT * FROM mcp_servers WHERE id = $1 FOR UPDATE`, [id])
        ).rows[0]
        if (!row) {
          throw new ProtocolError('E_NOT_FOUND', 'MCP server not found', { serverId: id })
        }
        if (input.version !== row.version) {
          throw new ProtocolError('E_CONFLICT', 'MCP server was modified concurrently', {
            reason: 'mcp_server_stale',
            expectedVersion: row.version,
            gotVersion: input.version,
          })
        }

        const credRow = (
          await tx.query<McpCredentialRow>(
            `SELECT * FROM mcp_server_credentials WHERE server_id = $1 FOR UPDATE`,
            [id],
          )
        ).rows[0]

        const nextSlug = input.slug ?? row.slug
        if (input.slug !== undefined) {
          this.assertSlugValid(nextSlug)
        }
        const nextName = input.name ?? row.name
        const nextEnabled = input.enabled ?? row.enabled
        const nextTransport = input.transport ?? row.transport
        const nextUrl =
          nextTransport === 'stdio'
            ? null
            : input.url !== undefined
              ? input.url
              : row.url
        const nextCommand =
          nextTransport === 'stdio'
            ? input.command !== undefined
              ? input.command
              : row.command
            : null
        const nextArgs =
          nextTransport === 'stdio'
            ? input.args ?? (Array.isArray(row.args_json) ? row.args_json : [])
            : []
        const nextCwd =
          nextTransport === 'stdio'
            ? input.cwd !== undefined
              ? input.cwd
              : row.cwd
            : null
        const nextAuthType =
          nextTransport === 'stdio' && input.authType === undefined
            ? 'none'
            : (input.authType ?? row.auth_type)
        const nextAuthConfig = input.authConfig ?? row.auth_config_json ?? {}
        const nextTimeout =
          input.toolCallTimeoutMs !== undefined
            ? input.toolCallTimeoutMs
            : row.tool_call_timeout_ms

        if (nextTransport === 'stdio') {
          if (!nextCommand) {
            throw new ProtocolError('E_VALIDATION', 'command is required for stdio transport')
          }
          if (nextAuthType !== 'none') {
            throw new ProtocolError('E_VALIDATION', 'stdio transport only supports authType "none"')
          }
        } else if (!nextUrl) {
          throw new ProtocolError('E_VALIDATION', `url is required for ${nextTransport} transport`)
        }

        const existingSecrets = decryptSecrets(this.vault, credRow?.secrets_enc)
        const existingTokens = decryptOAuthTokens(this.vault, credRow?.oauth_tokens_enc)

        const merged = mergeCredentialsForPatch({
          prevDestination: { transport: row.transport, url: row.url, command: row.command },
          nextDestination: { transport: nextTransport, url: nextUrl, command: nextCommand },
          prevAuthType: row.auth_type,
          nextAuthType,
          existing: existingSecrets,
          input: input.credentials,
        })

        const nextCachedTools =
          nextSlug !== row.slug
            ? normalizeCachedTools(nextSlug, Array.isArray(row.cached_tools_json) ? row.cached_tools_json : [])
            : Array.isArray(row.cached_tools_json)
              ? row.cached_tools_json
              : []

        const nextSecretsEnc = encryptSecrets(this.vault, merged.secrets)
        const nextTokens = merged.clearOAuthTokens ? {} : existingTokens
        const nextTokensEnc = merged.clearOAuthTokens ? null : (credRow?.oauth_tokens_enc ?? null)

        if (merged.clearOAuthTokens && (existingTokens.accessToken || existingTokens.refreshToken)) {
          revocationSnapshot = {
            serverId: id,
            serverUrl: row.url,
            secrets: existingSecrets,
            oauthTokens: existingTokens,
            oauthMeta: credRow?.oauth_meta_json ?? {},
          }
        }

        const destChanged = hasDestinationChanged(
          { transport: row.transport, url: row.url, command: row.command },
          { transport: nextTransport, url: nextUrl, command: nextCommand },
        )
        const authConfigChangedForOAuth =
          row.auth_type === 'oauth2' &&
          nextAuthType === 'oauth2' &&
          input.authConfig !== undefined &&
          JSON.stringify(row.auth_config_json ?? {}) !== JSON.stringify(nextAuthConfig)
        const invalidatePendingOAuth =
          destChanged || row.auth_type !== nextAuthType || !nextEnabled || authConfigChangedForOAuth

        const nextAuthStatus =
          merged.clearOAuthTokens ||
          row.auth_type !== nextAuthType ||
          (invalidatePendingOAuth && row.auth_status === 'authorizing') ||
          (nextAuthType !== 'oauth2' && input.credentials !== undefined)
            ? deriveInitialAuthStatus(nextAuthType, merged.secrets, nextTokens)
            : row.auth_status

        let nextConnectionStatus = row.connection_status
        if (!nextEnabled) {
          nextConnectionStatus = 'disabled'
        } else if (row.connection_status === 'disabled' || destChanged) {
          nextConnectionStatus = 'unknown'
        }

        const now = Date.now()
        await tx.query(
          `UPDATE mcp_servers
           SET slug = $2,
               name = $3,
               enabled = $4,
               transport = $5,
               url = $6,
               command = $7,
               args_json = $8::jsonb,
               cwd = $9,
               auth_type = $10,
               auth_config_json = $11::jsonb,
               auth_status = $12,
               connection_status = $13,
               cached_tools_json = $14::jsonb,
               tool_call_timeout_ms = $15,
               version = version + 1,
               updated_at = $16
           WHERE id = $1`,
          [
            id,
            nextSlug,
            nextName,
            nextEnabled,
            nextTransport,
            nextUrl,
            nextCommand,
            JSON.stringify(nextArgs),
            nextCwd,
            nextAuthType,
            JSON.stringify(nextAuthConfig),
            nextAuthStatus,
            nextConnectionStatus,
            JSON.stringify(nextCachedTools),
            nextTimeout,
            now,
          ],
        )

        await tx.query(
          `INSERT INTO mcp_server_credentials (
             server_id, secrets_enc, oauth_tokens_enc, oauth_meta_json, grant_version, updated_at
           ) VALUES ($1, $2, $3, '{}'::jsonb, 1, $4)
           ON CONFLICT (server_id) DO UPDATE SET
             secrets_enc = EXCLUDED.secrets_enc,
             oauth_tokens_enc = EXCLUDED.oauth_tokens_enc,
             oauth_meta_json = CASE WHEN $5 THEN '{}'::jsonb ELSE mcp_server_credentials.oauth_meta_json END,
             grant_version = CASE WHEN $5 THEN mcp_server_credentials.grant_version + 1 ELSE mcp_server_credentials.grant_version END,
             updated_at = EXCLUDED.updated_at`,
          [id, nextSecretsEnc, nextTokensEnc, now, merged.clearOAuthTokens],
        )

        if (invalidatePendingOAuth) {
          const expireReason = destChanged
            ? 'destination_changed'
            : row.auth_type !== nextAuthType
              ? 'auth_type_changed'
              : !nextEnabled
                ? 'server_disabled'
                : 'auth_config_changed'
          await tx.query(
            `UPDATE mcp_oauth_attempts
             SET status = 'expired', error = $2, completed_at = $3
             WHERE server_id = $1 AND status = 'pending'`,
            [id, expireReason, now],
          )
        }

        const bound = (
          await tx.query<{ agent_id: string }>(
            `SELECT agent_id FROM mcp_agent_bindings WHERE server_id = $1`,
            [id],
          )
        ).rows
        affectedAgentIds = bound.map((b) => b.agent_id)
        shouldSync = affectedAgentIds.length > 0
      })
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new ProtocolError('E_CONFLICT', `MCP server slug "${input.slug}" already exists`, {
          reason: 'duplicate_slug',
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
        })
      }
      throw err
    }

    if (revocationSnapshot && this.onTokensCleared) {
      void Promise.resolve(this.onTokensCleared(revocationSnapshot)).catch((err) => {
        this.log.warn({ err, serverId: id }, 'mcp revocation hook failed')
      })
    }
    this.emitChange({ serverId: id, action: 'updated' })
    if (shouldSync) await this.notifySync(affectedAgentIds)
    return this.getServer(id)
  }

  async deleteServer(id: string): Promise<{ deleted: boolean; affectedAgentIds: string[] }> {
    let affectedAgentIds: string[] = []
    let revocationSnapshot: McpRevocationSnapshot | undefined
    await this.db.tx(async (tx) => {
      const existing = (
        await tx.query<{ id: string; url: string | null }>(`SELECT id, url FROM mcp_servers WHERE id = $1 FOR UPDATE`, [id])
      ).rows[0]
      if (!existing) {
        throw new ProtocolError('E_NOT_FOUND', 'MCP server not found', { serverId: id })
      }
      const credRow = (
        await tx.query<McpCredentialRow>(
          `SELECT * FROM mcp_server_credentials WHERE server_id = $1 FOR UPDATE`,
          [id],
        )
      ).rows[0]
      if (credRow?.oauth_tokens_enc) {
        const oauthTokens = decryptOAuthTokens(this.vault, credRow.oauth_tokens_enc)
        if (oauthTokens.accessToken || oauthTokens.refreshToken) {
          revocationSnapshot = {
            serverId: id,
            serverUrl: existing.url,
            secrets: decryptSecrets(this.vault, credRow.secrets_enc),
            oauthTokens,
            oauthMeta: credRow.oauth_meta_json ?? {},
          }
        }
      }
      affectedAgentIds = (
        await tx.query<{ agent_id: string }>(
          `SELECT agent_id FROM mcp_agent_bindings WHERE server_id = $1`,
          [id],
        )
      ).rows.map((r) => r.agent_id)

      await wipeCredentials(tx, id)
      await tx.query(`DELETE FROM mcp_servers WHERE id = $1`, [id])
    })

    if (revocationSnapshot && this.onTokensCleared) {
      void Promise.resolve(this.onTokensCleared(revocationSnapshot)).catch((err) => {
        this.log.warn({ err, serverId: id }, 'mcp revocation hook failed on delete')
      })
    }
    this.emitChange({ serverId: id, action: 'deleted' })
    await this.notifySync(affectedAgentIds)
    return { deleted: true, affectedAgentIds }
  }

  private async ensureServerExists(serverId: string): Promise<void> {
    const r = await this.db.query<{ id: string }>(`SELECT id FROM mcp_servers WHERE id = $1`, [serverId])
    if (r.rowCount === 0) {
      throw new ProtocolError('E_NOT_FOUND', 'MCP server not found', { serverId })
    }
  }

  async listBindingsForServer(serverId: string): Promise<McpAgentBinding[]> {
    await this.ensureServerExists(serverId)
    const rows = (
      await this.db.query<McpBindingRow>(
        `SELECT * FROM mcp_agent_bindings WHERE server_id = $1 ORDER BY created_at ASC, agent_id ASC`,
        [serverId],
      )
    ).rows

    const out: McpAgentBinding[] = []
    for (const r of rows) {
      if (await this.isAgentEligibleForMcp(r.agent_id)) {
        out.push(this.toBinding(r))
      }
    }
    return out
  }

  async getBinding(serverId: string, agentId: string): Promise<McpAgentBinding> {
    await this.assertAgentEligibleForMcp(agentId)
    await this.ensureServerExists(serverId)
    const row = (
      await this.db.query<McpBindingRow>(
        `SELECT * FROM mcp_agent_bindings WHERE server_id = $1 AND agent_id = $2`,
        [serverId, agentId.trim()],
      )
    ).rows[0]
    if (!row) {
      throw new ProtocolError('E_NOT_FOUND', 'MCP agent binding not found', {
        serverId,
        agentId: agentId.trim(),
      })
    }
    return this.toBinding(row)
  }

  async upsertBinding(
    serverId: string,
    agentId: string,
    input: McpAgentBindingPut,
  ): Promise<McpAgentBinding> {
    await this.assertAgentEligibleForMcp(agentId)
    await this.ensureServerExists(serverId)
    const cleanAgentId = agentId.trim()
    const now = Date.now()
    const allowedTools = input.allowedTools ?? null

    const row = (
      await this.db.query<McpBindingRow>(
        `INSERT INTO mcp_agent_bindings (
           server_id, agent_id, enabled, allowed_tools_json, created_at, updated_at
         ) VALUES ($1, $2, $3, $4::jsonb, $5, $5)
         ON CONFLICT (server_id, agent_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           allowed_tools_json = EXCLUDED.allowed_tools_json,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          serverId,
          cleanAgentId,
          input.enabled,
          allowedTools === null ? null : JSON.stringify(allowedTools),
          now,
        ],
      )
    ).rows[0]!

    this.emitChange({ serverId, agentId: cleanAgentId, action: 'binding_changed' })
    await this.notifySync([cleanAgentId])
    return this.toBinding(row)
  }

  async deleteBinding(serverId: string, agentId: string): Promise<{ ok: boolean; deleted: boolean }> {
    await this.assertAgentEligibleForMcp(agentId)
    await this.ensureServerExists(serverId)
    const cleanAgentId = agentId.trim()
    const res = await this.db.query(
      `DELETE FROM mcp_agent_bindings WHERE server_id = $1 AND agent_id = $2`,
      [serverId, cleanAgentId],
    )
    const deleted = (res.rowCount ?? 0) > 0
    if (deleted) {
      this.emitChange({ serverId, agentId: cleanAgentId, action: 'binding_changed' })
      await this.notifySync([cleanAgentId])
    }
    return { ok: true, deleted }
  }

  async listBindingsForAgent(
    agentId: string,
  ): Promise<Array<{ binding: McpAgentBinding; server: McpServerView }>> {
    await this.assertAgentEligibleForMcp(agentId)
    const cleanAgentId = agentId.trim()
    const rows = (
      await this.db.query<
        McpBindingRow &
          McpServerRow & {
            b_enabled: boolean
            b_created_at: number
            b_updated_at: number
            secrets_enc: string | null
            oauth_tokens_enc: string | null
          }
      >(
        `SELECT s.*,
                c.secrets_enc,
                c.oauth_tokens_enc,
                b.server_id,
                b.agent_id,
                b.enabled AS b_enabled,
                b.allowed_tools_json,
                b.created_at AS b_created_at,
                b.updated_at AS b_updated_at
         FROM mcp_agent_bindings b
         JOIN mcp_servers s ON s.id = b.server_id
         LEFT JOIN mcp_server_credentials c ON c.server_id = s.id
         WHERE b.agent_id = $1
         ORDER BY s.created_at ASC, s.id ASC`,
        [cleanAgentId],
      )
    ).rows

    return rows.map((r) => ({
      binding: {
        serverId: r.server_id,
        agentId: r.agent_id,
        enabled: r.b_enabled,
        allowedTools: Array.isArray(r.allowed_tools_json) ? r.allowed_tools_json : null,
        createdAt: r.b_created_at,
        updatedAt: r.b_updated_at,
      },
      server: this.toServerView(r, {
        server_id: r.id,
        secrets_enc: r.secrets_enc,
        oauth_tokens_enc: r.oauth_tokens_enc,
        oauth_meta_json: null,
        grant_version: 1,
        updated_at: r.updated_at,
      }),
    }))
  }

  async cleanupAgentBindings(agentId: string): Promise<void> {
    const cleanAgentId = agentId.trim()
    if (!cleanAgentId) return
    const res = await this.db.query<{ server_id: string }>(
      `DELETE FROM mcp_agent_bindings WHERE agent_id = $1 RETURNING server_id`,
      [cleanAgentId],
    )
    if ((res.rowCount ?? 0) > 0) {
      this.emitChange({ agentId: cleanAgentId, action: 'binding_changed' })
    }
  }

  /**
   * Build effective runtime MCP mounts for a single agent.
   * Strictly returns `[]` for built-in workers (`ag_monitor`, `ag_reporter`, `'监控员'`, `'报告员'`)
   * and ineligible agents (`cli`, etc.) EVEN IF stale rows exist in `mcp_agent_bindings`.
   */
  async buildEffectiveMcpConfigForAgent(agentId: string): Promise<EffectiveMcpMount[]> {
    if (!(await this.isAgentEligibleForMcp(agentId))) {
      return []
    }
    const cleanAgentId = agentId.trim()
    const rows = (
      await this.db.query<
        McpServerRow & {
          allowed_tools_json: string[] | null
          secrets_enc: string | null
          oauth_tokens_enc: string | null
        }
      >(
        `SELECT s.*,
                b.allowed_tools_json,
                c.secrets_enc,
                c.oauth_tokens_enc
         FROM mcp_agent_bindings b
         JOIN mcp_servers s ON s.id = b.server_id
         LEFT JOIN mcp_server_credentials c ON c.server_id = s.id
         WHERE b.agent_id = $1
           AND b.enabled = true
           AND s.enabled = true
         ORDER BY s.slug ASC, s.id ASC`,
        [cleanAgentId],
      )
    ).rows

    return rows.map((row) => {
      const secrets = decryptSecrets(this.vault, row.secrets_enc)
      const oauthTokens = decryptOAuthTokens(this.vault, row.oauth_tokens_enc)
      const allowedTools = Array.isArray(row.allowed_tools_json) ? row.allowed_tools_json : null

      if (row.transport === 'stdio') {
        return {
          serverId: row.id,
          slug: row.slug,
          name: row.name,
          transport: row.transport,
          ...(row.command ? { command: row.command } : {}),
          args: Array.isArray(row.args_json) ? row.args_json : [],
          ...(row.cwd ? { cwd: row.cwd } : {}),
          ...(secrets.env && Object.keys(secrets.env).length > 0 ? { env: secrets.env } : {}),
          allowedTools,
          ...(row.tool_call_timeout_ms !== null ? { toolCallTimeoutMs: row.tool_call_timeout_ms } : {}),
        }
      }

      const headers = buildEffectiveAuthHeaders(
        row.auth_type,
        row.auth_config_json ?? {},
        secrets,
        oauthTokens,
      )

      return {
        serverId: row.id,
        slug: row.slug,
        name: row.name,
        transport: row.transport,
        ...(row.url ? { url: row.url } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        allowedTools,
        ...(row.tool_call_timeout_ms !== null ? { toolCallTimeoutMs: row.tool_call_timeout_ms } : {}),
      }
    })
  }
}
