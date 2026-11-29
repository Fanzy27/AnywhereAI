/**
 * Hub-side `node.mcp.sync` builder and push helper (`@anywhereai/core` Feature 20):
 * - Serializes per-device pushes with `KeyedQueue` and monotonic revisions
 * - Resolves Hub base URL dynamically (`AA_PUBLIC_URL` -> `hub.linkOrigin(deviceId)` -> listening `host:port`)
 * - Emits direct `stdio` mounts and Hub-proxied `streamable-http` relay mounts with HMAC-scoped `aar_...` tokens
 * - Strictly omits all built-in workers (`监控员`, `报告员`, `ag_monitor`, `ag_reporter`) & ineligible agents
 * - Never triggered by silent OAuth access-token refresh
 */
import { createHmac, randomBytes } from 'node:crypto'
import {
  ProtocolError,
  isSuperAgentEligibleForMcp,
  type EffectiveMcpMount,
  type McpAuthType,
  type McpTransport,
  type NodeHello,
  type ParamsOf,
} from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import type { SecretVault } from '../sources/secrets.ts'
import type { Log } from '../util/logger.ts'
import { KeyedQueue } from '../util/sync.ts'
import { decryptSecrets } from './credentials.ts'

export const MCP_RELAY_HMAC_PURPOSE = 'mcp-relay-v1'
export const MCP_RELAY_TOKEN_PREFIX = 'aar_'

export interface McpRelayTokenClaims {
  v: 1
  aid: string
  did?: string | undefined
  iat: number
}

export function mintMcpRelayToken(
  vault: SecretVault,
  claims: { agentId: string; deviceId?: string | undefined; now?: number | undefined },
): string {
  const payload: McpRelayTokenClaims = {
    v: 1,
    aid: claims.agentId,
    ...(claims.deviceId ? { did: claims.deviceId } : {}),
    iat: claims.now ?? Date.now(),
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', vault.deriveKey(MCP_RELAY_HMAC_PURPOSE))
    .update(payloadB64)
    .digest('base64url')
  return `${MCP_RELAY_TOKEN_PREFIX}${payloadB64}.${sig}`
}

export interface McpSyncServiceDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  vault: SecretVault
  getHubBaseUrl: (deviceId?: string) => string
}

interface BoundServerRow {
  id: string
  slug: string
  name: string
  transport: McpTransport
  url: string | null
  command: string | null
  args_json: string[] | null
  cwd: string | null
  auth_type: McpAuthType
  tool_call_timeout_ms: number | null
  allowed_tools_json: string[] | null
  secrets_enc: string | null
}

export class McpSyncService {
  private readonly db: Db
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly vault: SecretVault
  private readonly getHubBaseUrl: (deviceId?: string) => string
  private readonly queue = new KeyedQueue()
  private readonly bootPrefix = randomBytes(4).toString('hex')
  private seq = 0
  private closed = false
  private readonly inflight = new Set<Promise<void>>()

  constructor(deps: McpSyncServiceDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.cfg = deps.cfg
    this.log = deps.log
    this.vault = deps.vault
    this.getHubBaseUrl = deps.getHubBaseUrl
  }

  private track<T extends Promise<void>>(p: T): T {
    this.inflight.add(p)
    void p.finally(() => this.inflight.delete(p))
    return p
  }

  beginClose(): void {
    this.closed = true
  }

  async close(): Promise<void> {
    this.closed = true
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight])
    }
  }

  private nextRevision(): string {
    this.seq += 1
    return `${this.bootPrefix}-${String(this.seq)}`
  }

  async buildNodeSyncPayloadForDevice(deviceId: string): Promise<ParamsOf<'node.mcp.sync'>> {
    const revision = this.nextRevision()
    if (this.closed) return { agents: {}, revision }
    const devRow = (
      await this.db.query<{ node_hello: NodeHello | null }>(
        `SELECT node_hello FROM devices WHERE id = $1 AND revoked_at IS NULL`,
        [deviceId],
      )
    ).rows[0]

    if (this.closed) return { agents: {}, revision }
    const declaredAgents = devRow?.node_hello?.agents ?? []
    const hasServerBot = declaredAgents.some((agent) => agent.kind === 'server-bot')
    const projectBotIds = hasServerBot
      ? (
          await this.db.query<{ bot_agent_id: string }>(
            `SELECT bot_agent_id FROM projects WHERE bot_agent_id IS NOT NULL AND status <> 'archived'`,
          )
        ).rows.map((r) => r.bot_agent_id)
      : []
    const eligibleAgents = declaredAgents.filter((agent) =>
      isSuperAgentEligibleForMcp(agent, {
        monitorId: this.cfg.AA_MONITOR_AGENT_ID,
        reporterId: this.cfg.AA_REPORTER_AGENT_ID,
        projectBotIds,
      }),
    )

    const hubBaseUrl = this.getHubBaseUrl(deviceId).replace(/\/+$/, '')
    const agents: Record<string, EffectiveMcpMount[]> = {}

    for (const agent of eligibleAgents) {
      if (this.closed) return { agents: {}, revision }
      const rows = (
        await this.db.query<BoundServerRow>(
          `SELECT s.id, s.slug, s.name, s.transport, s.url, s.command, s.args_json, s.cwd,
                  s.auth_type, s.tool_call_timeout_ms, b.allowed_tools_json, c.secrets_enc
           FROM mcp_agent_bindings b
           JOIN mcp_servers s ON s.id = b.server_id
           LEFT JOIN mcp_server_credentials c ON c.server_id = s.id
           WHERE b.agent_id = $1
             AND b.enabled = true
             AND s.enabled = true
           ORDER BY s.slug ASC, s.id ASC`,
          [agent.id],
        )
      ).rows

      const mounts: EffectiveMcpMount[] = []
      for (const row of rows) {
        const allowedTools = Array.isArray(row.allowed_tools_json) ? row.allowed_tools_json : null
        if (row.transport === 'stdio') {
          const secrets = decryptSecrets(this.vault, row.secrets_enc)
          mounts.push({
            serverId: row.id,
            slug: row.slug,
            name: row.name,
            transport: 'stdio',
            ...(row.command ? { command: row.command } : {}),
            args: Array.isArray(row.args_json) ? row.args_json : [],
            ...(row.cwd ? { cwd: row.cwd } : {}),
            ...(secrets.env && Object.keys(secrets.env).length > 0 ? { env: secrets.env } : {}),
            allowedTools,
            ...(row.tool_call_timeout_ms !== null ? { toolCallTimeoutMs: row.tool_call_timeout_ms } : {}),
          })
          continue
        }

        // Remote servers (`streamable-http` / `sse`): route through Hub Streamable HTTP relay with scoped token.
        // Raw upstream API keys, bearer tokens, custom headers, and OAuth tokens NEVER leave Core.
        const relayToken = mintMcpRelayToken(this.vault, {
          agentId: agent.id,
          deviceId,
        })
        mounts.push({
          serverId: row.id,
          slug: row.slug,
          name: row.name,
          transport: 'streamable-http',
          url: `${hubBaseUrl}/api/v1/mcp/relay/${row.id}`,
          headers: {
            Authorization: `Bearer ${relayToken}`,
          },
          allowedTools,
          ...(row.tool_call_timeout_ms !== null ? { toolCallTimeoutMs: row.tool_call_timeout_ms } : {}),
        })
      }

      agents[agent.id] = mounts
    }

    return { agents, revision }
  }

  syncDevice(deviceId: string): Promise<void> {
    if (this.closed) return Promise.resolve()
    const p = this.queue.run(deviceId, async () => {
      if (this.closed || !this.hub.isOnline(deviceId)) return
      try {
        const payload = await this.buildNodeSyncPayloadForDevice(deviceId)
        if (this.closed || !this.hub.isOnline(deviceId)) return
        if (Object.keys(payload.agents).length === 0) return
        await this.hub.callDevice(deviceId, 'node.mcp.sync', payload, 15_000)
      } catch (err) {
        if (this.closed) return
        if (
          err instanceof ProtocolError &&
          (err.code === 'E_DEVICE_OFFLINE' || err.code === 'E_UNSUPPORTED_METHOD')
        ) {
          this.log.debug({ deviceId, code: err.code }, 'skipped node.mcp.sync delivery')
          return
        }
        this.log.warn({ err, deviceId }, 'node.mcp.sync RPC failed')
      }
    })
    return this.track(p)
  }

  syncForAgents(agentIds: string[]): Promise<void> {
    if (this.closed) return Promise.resolve()
    const p = (async () => {
      const cleanIds = new Set(agentIds.map((id) => id.trim()).filter(Boolean))
      if (cleanIds.size === 0 || this.closed) return

      const onlineIds = this.hub.onlineDevices
      if (onlineIds.length === 0 || this.closed) return

      const rows = (
        await this.db.query<{ id: string; node_hello: NodeHello | null }>(
          `SELECT id, node_hello FROM devices WHERE id = ANY($1::text[]) AND revoked_at IS NULL`,
          [onlineIds],
        )
      ).rows
      if (this.closed) return

      const needsProjectBots = rows.some((row) =>
        (row.node_hello?.agents ?? []).some((a) => cleanIds.has(a.id) && a.kind === 'server-bot'),
      )
      const projectBotIds = needsProjectBots
        ? (
            await this.db.query<{ bot_agent_id: string }>(
              `SELECT bot_agent_id FROM projects WHERE bot_agent_id IS NOT NULL AND status <> 'archived'`,
            )
          ).rows.map((r) => r.bot_agent_id)
        : []
      if (this.closed) return

      const targets: string[] = []
      for (const row of rows) {
        const agents = row.node_hello?.agents ?? []
        const hasMatch = agents.some(
          (a) =>
            cleanIds.has(a.id) &&
            isSuperAgentEligibleForMcp(a, {
              monitorId: this.cfg.AA_MONITOR_AGENT_ID,
              reporterId: this.cfg.AA_REPORTER_AGENT_ID,
              projectBotIds,
            }),
        )
        if (hasMatch) targets.push(row.id)
      }

      await Promise.all(targets.map((deviceId) => this.syncDevice(deviceId)))
    })()
    return this.track(p)
  }

  syncAllOnlineDevices(): Promise<void> {
    if (this.closed) return Promise.resolve()
    const p = Promise.all(this.hub.onlineDevices.map((deviceId) => this.syncDevice(deviceId))).then(
      () => undefined,
    )
    return this.track(p)
  }
}
