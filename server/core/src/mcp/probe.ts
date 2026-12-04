/**
 * MCP Test Connection orchestrator (`POST /api/v1/mcp-servers/:id/test`):
 * - Single-flight coalescing per `serverId`
 * - Remote probing (`streamable-http` / `sse`) with proactive + 1x 401-reactive OAuth refresh & static header injection
 * - Stdio probing delegated via `node.mcp.test` to an online Device Node (`E_DEVICE_OFFLINE` / `E_DEVICE_AMBIGUOUS`)
 * - Updates connection status, latency, `serverInfo`, `instructions`, and normalized `cachedTools` WITHOUT bumping `version`
 */
import {
  ProtocolError,
  type McpAuthConfig,
  type McpAuthStatus,
  type McpAuthType,
  type McpCachedTool,
  type McpConnectionStatus,
  type McpServerInfo,
  type McpServerView,
  type McpTransport,
  type NodeHello,
} from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import type { SecretVault } from '../sources/secrets.ts'
import type { Log } from '../util/logger.ts'
import { safeErrMsg } from '../sources/connectors/types.ts'
import {
  buildEffectiveAuthHeaders,
  decryptOAuthTokens,
  decryptSecrets,
  type McpDecryptedOAuthTokens,
  type McpDecryptedSecrets,
} from './credentials.ts'
import { isMcpHttpAuthError, probeRemoteMcpServer } from './client.ts'
import type { McpOAuthService } from './oauth.ts'
import type { AddressLookup } from './ssrf.ts'
import { normalizeCachedTools, type McpRegistryService } from './store.ts'

export interface McpProbeServiceDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  vault: SecretVault
  registry: McpRegistryService
  oauth: McpOAuthService
  fetchFn?: typeof fetch | undefined
  lookup?: AddressLookup | undefined
  allowPrivateIp?: boolean | undefined
}

export interface McpTestConnectionResult {
  ok: boolean
  server: McpServerView
  latencyMs: number
  error?: string | undefined
}

interface ProbeRow {
  id: string
  slug: string
  enabled: boolean
  transport: McpTransport
  url: string | null
  command: string | null
  args_json: string[] | null
  cwd: string | null
  auth_type: McpAuthType
  auth_config_json: McpAuthConfig | null
  auth_status: McpAuthStatus
  secrets_enc: string | null
  oauth_tokens_enc: string | null
}

function sanitizeProbeError(
  raw: unknown,
  secrets: McpDecryptedSecrets,
  tokens: McpDecryptedOAuthTokens,
): string {
  let msg = raw instanceof Error ? raw.message : String(raw ?? 'connection test failed')
  msg = safeErrMsg(msg)
  const redact = (val: string | undefined) => {
    if (val && val.length >= 4) {
      msg = msg.replaceAll(val, '[redacted]')
    }
  }
  redact(secrets.apiKey)
  redact(secrets.bearerToken)
  redact(secrets.oauthClientSecret)
  redact(tokens.accessToken)
  redact(tokens.refreshToken)
  redact(tokens.idToken)
  for (const v of Object.values(secrets.headers ?? {})) redact(v)
  for (const v of Object.values(secrets.env ?? {})) redact(v)
  return msg.slice(0, 4_000)
}

function boundServerInfo(raw: McpServerInfo | undefined): McpServerInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  return {
    ...(typeof raw.name === 'string' ? { name: raw.name.slice(0, 300) } : {}),
    ...(typeof raw.version === 'string' ? { version: raw.version.slice(0, 120) } : {}),
    ...(typeof raw.title === 'string' ? { title: raw.title.slice(0, 300) } : {}),
  }
}

export class McpProbeService {
  private readonly db: Db
  private readonly hub: Hub
  private readonly log: Log
  private readonly vault: SecretVault
  private readonly registry: McpRegistryService
  private readonly oauth: McpOAuthService
  private readonly fetchFn: typeof fetch | undefined
  private readonly lookup: AddressLookup | undefined
  private readonly allowPrivateIp: boolean | undefined

  private readonly inflight = new Map<string, Promise<McpTestConnectionResult>>()

  constructor(deps: McpProbeServiceDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.log = deps.log
    this.vault = deps.vault
    this.registry = deps.registry
    this.oauth = deps.oauth
    this.fetchFn = deps.fetchFn
    this.lookup = deps.lookup
    this.allowPrivateIp = deps.allowPrivateIp
  }

  private async resolveStdioProbeDevice(explicitDeviceId?: string): Promise<string> {
    if (explicitDeviceId) {
      const row = (
        await this.db.query<{ id: string }>(
          `SELECT id FROM devices WHERE id = $1 AND revoked_at IS NULL`,
          [explicitDeviceId],
        )
      ).rows[0]
      if (!row) {
        throw new ProtocolError('E_NOT_FOUND', 'device not found', { deviceId: explicitDeviceId })
      }
      if (!this.hub.isOnline(explicitDeviceId)) {
        throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not online', { deviceId: explicitDeviceId })
      }
      return explicitDeviceId
    }

    const rows = (
      await this.db.query<{ id: string; name: string; node_hello: NodeHello | null }>(
        `SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at ASC, id ASC`,
      )
    ).rows

    const online = rows.filter((r) => this.hub.isOnline(r.id))
    if (online.length === 0) {
      throw new ProtocolError('E_DEVICE_OFFLINE', 'no online device available to probe stdio MCP server')
    }

    const superHosts = online.filter((r) => (r.node_hello?.agents ?? []).some((a) => a.kind === 'super'))
    const candidates = superHosts.length > 0 ? superHosts : online

    if (candidates.length > 1) {
      throw new ProtocolError('E_DEVICE_AMBIGUOUS', 'multiple online devices available; specify deviceId', {
        candidates: candidates.map((c) => ({ deviceId: c.id, deviceName: c.name })),
      })
    }

    return candidates[0]!.id
  }

  testServer(
    serverId: string,
    opts: { deviceId?: string | undefined; timeoutMs?: number | undefined } = {},
  ): Promise<McpTestConnectionResult> {
    const flightKey = `${serverId}\0${opts.deviceId ?? ''}`
    const existing = this.inflight.get(flightKey)
    if (existing) return existing

    const promise = this.runTest(serverId, opts).finally(() => {
      if (this.inflight.get(flightKey) === promise) {
        this.inflight.delete(flightKey)
      }
    })
    this.inflight.set(flightKey, promise)
    return promise
  }

  private async runTest(
    serverId: string,
    opts: { deviceId?: string | undefined; timeoutMs?: number | undefined },
  ): Promise<McpTestConnectionResult> {
    const row = (
      await this.db.query<ProbeRow>(
        `SELECT s.id, s.slug, s.enabled, s.transport, s.url, s.command, s.args_json, s.cwd,
                s.auth_type, s.auth_config_json, s.auth_status,
                c.secrets_enc, c.oauth_tokens_enc
         FROM mcp_servers s
         LEFT JOIN mcp_server_credentials c ON c.server_id = s.id
         WHERE s.id = $1`,
        [serverId],
      )
    ).rows[0]

    if (!row) {
      throw new ProtocolError('E_NOT_FOUND', 'MCP server not found', { serverId })
    }

    let stdioDeviceId: string | undefined
    if (row.transport === 'stdio') {
      stdioDeviceId = await this.resolveStdioProbeDevice(opts.deviceId)
    }

    // Decrypt credentials BEFORE flipping connection_status to 'connecting' so a decrypt failure never leaves a server stuck in 'connecting'.
    const secrets = decryptSecrets(this.vault, row.secrets_enc)
    let activeTokens = decryptOAuthTokens(this.vault, row.oauth_tokens_enc)

    if (row.enabled) {
      await this.db.query(
        `UPDATE mcp_servers SET connection_status = 'connecting', updated_at = $2 WHERE id = $1`,
        [serverId, Date.now()],
      )
    }

    const startedAt = Date.now()

    let ok = false
    let latencyMs = 0
    let errorMsg: string | undefined
    let serverInfo: McpServerInfo | undefined
    let instructions: string | undefined
    let cachedTools: McpCachedTool[] | undefined
    let nextAuthStatus: McpAuthStatus | undefined

    try {
      if (row.transport === 'stdio') {
        const rpcTimeoutMs = (opts.timeoutMs ?? 30_000) + 5_000
        const res = await this.hub.callDevice(
          stdioDeviceId!,
          'node.mcp.test',
          {
            serverId: row.id,
            transport: 'stdio',
            command: row.command!,
            args: Array.isArray(row.args_json) ? row.args_json : [],
            ...(secrets.env && Object.keys(secrets.env).length > 0 ? { env: secrets.env } : {}),
            ...(row.cwd ? { cwd: row.cwd } : {}),
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          },
          rpcTimeoutMs,
        )
        latencyMs = res.latencyMs
        if (res.ok) {
          cachedTools = normalizeCachedTools(row.slug, res.tools ?? [])
          serverInfo = boundServerInfo(res.serverInfo)
          instructions = typeof res.instructions === 'string' ? res.instructions.slice(0, 100_000) : undefined
          ok = true
        } else {
          errorMsg = sanitizeProbeError(res.error ?? 'stdio probe failed', secrets, activeTokens)
        }
      } else {
        if (!row.url) {
          throw new ProtocolError('E_VALIDATION', 'MCP server URL is missing')
        }

        if (row.auth_type === 'oauth2') {
          const usable = await this.oauth.getUsableAccessToken(serverId)
          if (!usable?.accessToken) {
            const refreshed = await this.db.query<{ auth_status: McpAuthStatus }>(
              `SELECT auth_status FROM mcp_servers WHERE id = $1`,
              [serverId],
            )
            const curAuthStatus = refreshed.rows[0]?.auth_status ?? row.auth_status
            if (curAuthStatus === 'authorized' || curAuthStatus === 'unknown' as string) {
              nextAuthStatus = 'needs_reauth'
            }
            throw new Error('OAuth sign-in required or access token expired')
          }
          activeTokens = usable
        }

        const runRemote = async (tokens: McpDecryptedOAuthTokens) => {
          const headers = buildEffectiveAuthHeaders(
            row.auth_type,
            row.auth_config_json ?? {},
            secrets,
            tokens,
          )
          return probeRemoteMcpServer({
            transport: row.transport as 'streamable-http' | 'sse',
            url: row.url!,
            headers,
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
            ...(this.lookup ? { lookup: this.lookup } : {}),
            ...(this.allowPrivateIp !== undefined ? { allowPrivateIp: this.allowPrivateIp } : {}),
          })
        }

        let probeOut
        try {
          probeOut = await runRemote(activeTokens)
        } catch (err) {
          if (isMcpHttpAuthError(err)) {
            if (row.auth_type === 'oauth2' && activeTokens.accessToken) {
              const refreshed = await this.oauth.refreshOnUnauthorized(serverId, activeTokens.accessToken)
              if (refreshed?.accessToken) {
                activeTokens = refreshed
                try {
                  probeOut = await runRemote(activeTokens)
                } catch (retryErr) {
                  if (isMcpHttpAuthError(retryErr)) {
                    nextAuthStatus = 'needs_reauth'
                  }
                  throw retryErr
                }
              } else {
                nextAuthStatus = 'needs_reauth'
                throw err
              }
            } else {
              nextAuthStatus = 'error'
              throw err
            }
          } else {
            throw err
          }
        }

        latencyMs = Math.max(0, Date.now() - startedAt)
        cachedTools = normalizeCachedTools(row.slug, probeOut.tools)
        serverInfo = boundServerInfo(probeOut.serverInfo)
        instructions = typeof probeOut.instructions === 'string' ? probeOut.instructions.slice(0, 100_000) : undefined
        if (row.auth_type !== 'none' && row.auth_status !== 'authorized') {
          nextAuthStatus = 'authorized'
        }
        ok = true
      }
    } catch (err) {
      latencyMs = Math.max(0, Date.now() - startedAt)
      errorMsg = sanitizeProbeError(err, secrets, activeTokens)
      ok = false
    }

    const now = Date.now()
    const nextConnectionStatus: McpConnectionStatus = !row.enabled
      ? 'disabled'
      : ok
        ? 'connected'
        : 'error'

    // IMPORTANT: Never bump `version` on test connection so concurrent user edits do not get spurious 409 stale errors.
    let updatedRows = 0
    if (ok) {
      const upd = await this.db.query(
        `UPDATE mcp_servers
         SET connection_status = $2,
             last_error = NULL,
             last_tested_at = $3,
             last_latency_ms = $4,
             server_info_json = $5::jsonb,
             instructions = $6,
             cached_tools_json = $7::jsonb,
             auth_status = COALESCE($8, auth_status),
             updated_at = $3
         WHERE id = $1`,
        [
          serverId,
          nextConnectionStatus,
          now,
          latencyMs,
          serverInfo ? JSON.stringify(serverInfo) : null,
          instructions ?? null,
          JSON.stringify(cachedTools ?? []),
          nextAuthStatus ?? null,
        ],
      )
      updatedRows = upd.rowCount ?? 0
    } else {
      const upd = await this.db.query(
        `UPDATE mcp_servers
         SET connection_status = $2,
             last_error = $3,
             last_tested_at = $4,
             last_latency_ms = $5,
             auth_status = COALESCE($6, auth_status),
             updated_at = $4
         WHERE id = $1`,
        [
          serverId,
          nextConnectionStatus,
          errorMsg ?? 'connection test failed',
          now,
          latencyMs,
          nextAuthStatus ?? null,
        ],
      )
      updatedRows = upd.rowCount ?? 0
    }

    if (updatedRows === 0) {
      throw new ProtocolError('E_NOT_FOUND', 'MCP server not found', { serverId })
    }

    try {
      this.hub.fanout.publishGlobal({
        type: 'mcp_changed',
        serverId,
        action: 'tested',
        at: now,
      })
    } catch (err) {
      this.log.warn({ err, serverId }, 'failed to publish mcp_changed tested event')
    }

    const server = await this.registry.getServer(serverId)
    return {
      ok,
      server,
      latencyMs,
      ...(ok ? {} : { error: errorMsg ?? 'connection test failed' }),
    }
  }
}
