/**
 * Full MCP OAuth 2.0 / 2.1 engine (`@anywhereai/core` Features 14–19):
 * - Discovery: unauthenticated `initialize` probe (`401` `WWW-Authenticate` + `200`),
 *   RFC 9728 Protected Resource Metadata (`checkResourceAllowed`), `2025-03-26` origin fallback,
 *   RFC 8414 / OIDC Authorization Server Metadata (`metadata.issuer === issuer` exact match)
 * - Client registration: (1) pre-configured, (2) CIMD URL, (3) RFC 7591 DCR (reused only on `(issuer, redirectUri, 'dcr')`)
 * - PKCE `S256`, 32-byte `base64url` `state`, RFC 8707 `resource` verbatim, `offline_access` / Google offline params
 * - Persistent `mcp_oauth_attempts` (5m TTL), atomic callback/finish/wait, `timingSafeEqual` on `state` hash, RFC 9207 `iss` check
 * - Single-flight proactive (`60s`) & reactive (`401`) refresh without bumping `grant_version` or interrupting active sessions
 * - Terminal loss (`InvalidGrantError` / `InvalidClientError`) -> `needs_reauth` + `grant_version` bump + `node.mcp.sync`
 * - Best-effort RFC 7009 token revocation on sign-out, delete, credential clear, and orphaned refresh
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  isHttpsUrl,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js'
import {
  InvalidClientError,
  InvalidGrantError,
  UnauthorizedClientError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthProtectedResourceMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js'
import { checkResourceAllowed, resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js'
import {
  ProtocolError,
  normalizeMcpUrlOrigin,
  type McpAuthConfig,
  type McpAuthStatus,
  type McpAuthType,
  type McpOAuthMode,
  type McpTransport,
} from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import type { SecretVault } from '../sources/secrets.ts'
import { newId, sha256hex } from '../util/ids.ts'
import type { Log } from '../util/logger.ts'
import { safeErrMsg } from '../sources/connectors/types.ts'
import {
  decryptOAuthTokens,
  decryptSecrets,
  encryptOAuthTokens,
  encryptSecrets,
  hasDestinationChanged,
  type McpDecryptedOAuthTokens,
  type McpDecryptedSecrets,
} from './credentials.ts'
import {
  McpSsrfError,
  assertSecureMcpEndpoint,
  createSsrfGuardedFetch,
  type AddressLookup,
} from './ssrf.ts'

export const OAUTH_ATTEMPT_TTL_MS = 5 * 60_000
export const OAUTH_REFRESH_MARGIN_MS = 60_000
export const OAUTH_HTTP_TIMEOUT_MS = 15_000
export const OAUTH_REVOKE_TIMEOUT_MS = 5_000
export const OAUTH_WAIT_MAX_MS = 25_000
const MAX_PROBE_BODY_BYTES = 64 * 1024

interface StoredClientInfo {
  client_id: string
  token_endpoint_auth_method?: string | undefined
  client_id_issued_at?: number | undefined
  issuer: string
  redirectUri: string
  mode: 'preconfigured' | 'cimd' | 'dcr'
}

type ExtendedAsMetadata = AuthorizationServerMetadata & {
  revocation_endpoint?: string | undefined
  revocation_endpoint_auth_methods_supported?: string[] | undefined
  authorization_response_iss_parameter_supported?: boolean | undefined
}

interface StoredOAuthMeta {
  [key: string]: unknown
  issuer?: string | undefined
  redirectUri?: string | undefined
  resource?: string | undefined
  scope?: string | undefined
  metadata?: ExtendedAsMetadata | undefined
  client?: StoredClientInfo | undefined
}

interface McpServerOAuthRow {
  id: string
  slug: string
  name: string
  enabled: boolean
  transport: McpTransport
  url: string | null
  command: string | null
  auth_type: McpAuthType
  auth_config_json: McpAuthConfig | null
  auth_status: McpAuthStatus
  secrets_enc: string | null
  oauth_tokens_enc: string | null
  oauth_meta_json: StoredOAuthMeta | null
  grant_version: number
}

interface OAuthAttemptRow {
  flow_id: string
  server_id: string
  state_hash: string
  code_verifier_enc: string
  redirect_uri: string
  issuer: string | null
  resource: string | null
  status: 'pending' | 'completed' | 'failed' | 'expired'
  error: string | null
  created_at: number
  expires_at: number
  completed_at: number | null
}

export interface McpRevocationSnapshot {
  serverId: string
  serverUrl: string | null
  secrets: McpDecryptedSecrets
  oauthTokens: McpDecryptedOAuthTokens
  oauthMeta: Record<string, unknown>
}

export interface McpOAuthServiceDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  vault: SecretVault
  fetchFn?: typeof fetch | undefined
  lookup?: AddressLookup | undefined
  now?: (() => number) | undefined
  allowPrivateIp?: boolean | undefined
  onSyncNeeded?: ((agentIds: string[]) => Promise<void> | void) | undefined
}

export interface OAuthDiscoveryResult {
  issuer: string
  metadata: AuthorizationServerMetadata
  resourceMetadata?: OAuthProtectedResourceMetadata | undefined
  resource: string
  scope?: string | undefined
}

export interface OAuthStartResult {
  flowId: string
  authorizationUrl: string
  redirectUri: string
  expiresAt: number
}

export interface OAuthWaitResult {
  flowId: string
  serverId: string
  status: 'pending' | 'completed' | 'failed' | 'expired'
  authStatus: McpAuthStatus
  error?: string | undefined
}

export interface OAuthCallbackOutcome {
  status: number
  ok: boolean
  serverId?: string | undefined
  flowId?: string | undefined
  errorCode?: string | undefined
  errorMessage?: string | undefined
  html: string
}

function escHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function serializeSafeInlineJson(obj: unknown): string {
  return JSON.stringify(obj).replace(/[<>&\u2028\u2029]/g, (ch) => {
    switch (ch) {
      case '<': return '\\u003c'
      case '>': return '\\u003e'
      case '&': return '\\u0026'
      case '\u2028': return '\\u2028'
      case '\u2029': return '\\u2029'
      default: return ch
    }
  })
}

const SAFE_OAUTH_TOKEN_TYPE_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/

function validateOAuthTokenFields(exchanged: OAuthTokens): { accessToken: string; tokenType?: string | undefined } {
  const accessToken = exchanged.access_token
  if (typeof accessToken !== 'string' || accessToken.length === 0 || /[\r\n\0]/.test(accessToken)) {
    throw new ProtocolError('E_VALIDATION', 'OAuth server returned an invalid access_token')
  }
  let tokenType: string | undefined
  if (exchanged.token_type !== undefined && exchanged.token_type !== '') {
    if (typeof exchanged.token_type !== 'string' || !SAFE_OAUTH_TOKEN_TYPE_RE.test(exchanged.token_type)) {
      throw new ProtocolError('E_VALIDATION', 'OAuth server returned an invalid token_type')
    }
    tokenType = exchanged.token_type.toLowerCase() === 'bearer' ? 'Bearer' : exchanged.token_type
  }
  return { accessToken, ...(tokenType ? { tokenType } : {}) }
}

function redactOAuthError(
  raw: unknown,
  secrets?: McpDecryptedSecrets,
  tokens?: McpDecryptedOAuthTokens,
): string {
  let msg = raw instanceof Error ? raw.message : String(raw ?? 'OAuth error')
  const redact = (val: string | undefined) => {
    if (val && val.length >= 4) {
      msg = msg.replaceAll(val, '[redacted]')
    }
  }
  redact(secrets?.oauthClientSecret)
  redact(secrets?.apiKey)
  redact(secrets?.bearerToken)
  redact(tokens?.accessToken)
  redact(tokens?.refreshToken)
  redact(tokens?.idToken)
  return safeErrMsg(msg)
}

export function renderMcpOAuthCallbackHtml(opts: {
  ok: boolean
  flowId?: string | undefined
  serverId?: string | undefined
  serverName?: string | undefined
  errorCode?: string | undefined
  errorMessage?: string | undefined
}): string {
  const title = opts.ok ? '授权成功 · Authorization Complete' : '授权未完成 · Authorization Failed'
  const subtitle = opts.ok
    ? `已成功连接 ${opts.serverName || 'MCP 服务'}，可以关闭此窗口返回 AnywhereAI。`
    : `原因：${safeErrMsg(opts.errorMessage || opts.errorCode || 'Authorization failed')}。请关闭此窗口后重试。`
  const payload = serializeSafeInlineJson({
    type: 'anywhereai:mcp-oauth',
    flowId: opts.flowId ?? null,
    serverId: opts.serverId ?? null,
    ok: opts.ok,
    ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
    ...(opts.errorMessage ? { errorMessage: safeErrMsg(opts.errorMessage) } : {}),
  })
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escHtml(title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; min-height: 100vh;
           display: grid; place-items: center; background: #fafaf9; color: #1c1917; padding: 24px; }
    .card { max-width: 420px; width: 100%; background: #fff; border: 1px solid #e7e5e4; border-radius: 14px;
            padding: 28px 24px; text-align: center; box-shadow: 0 8px 30px rgba(0,0,0,0.06); }
    .badge { display: inline-flex; width: 44px; height: 44px; border-radius: 999px; align-items: center;
             justify-content: center; font-size: 22px; margin-bottom: 14px;
             background: ${opts.ok ? '#ecfdf5' : '#fef2f2'}; color: ${opts.ok ? '#059669' : '#dc2626'}; }
    h1 { font-size: 18px; margin: 0 0 8px; font-weight: 600; }
    p { font-size: 13px; color: #57534e; line-height: 1.65; margin: 0 0 18px; word-break: break-word; }
    button { border: 1px solid #d6d3d1; background: #1c1917; color: #fff; border-radius: 8px;
             padding: 8px 18px; font-size: 13px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${opts.ok ? '✓' : '!'}</div>
    <h1>${escHtml(title)}</h1>
    <p>${escHtml(subtitle)}</p>
    <button type="button" onclick="window.close()">关闭窗口 / Close</button>
  </div>
  <script>
    try {
      if (window.opener && typeof window.opener.postMessage === 'function') {
        window.opener.postMessage(${payload}, '*');
      }
    } catch (e) {}
    ${opts.ok ? 'setTimeout(function () { try { window.close(); } catch (e) {} }, 900);' : ''}
  </script>
</body>
</html>`
}

async function readBoundedText(res: Response, limit: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const take = Math.min(value.byteLength, limit - total)
      if (take > 0) {
        chunks.push(take === value.byteLength ? value : value.subarray(0, take))
        total += take
      }
      if (total >= limit) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
  } catch {
    await reader.cancel().catch(() => undefined)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return new TextDecoder().decode(merged)
}

function answersInitialize(contentType: string, text: string): boolean {
  const ct = contentType.toLowerCase()
  const tryJson = (raw: string): boolean => {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
      const obj = parsed as Record<string, unknown>
      return obj['jsonrpc'] === '2.0' && (obj['result'] !== undefined || obj['error'] !== undefined)
    } catch {
      return false
    }
  }
  if (ct.includes('application/json')) {
    return tryJson(text.trim())
  }
  if (ct.includes('text/event-stream')) {
    const blocks = text.split(/\r?\n\r?\n/)
    for (const block of blocks) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
      if (dataLines.length > 0 && tryJson(dataLines.join('\n'))) return true
    }
  }
  return false
}

function sameIssuer(a: string, b: string): boolean {
  return a === b
}

function selectRegistrationAuthMethod(metadata: AuthorizationServerMetadata): 'none' | 'client_secret_post' | 'client_secret_basic' {
  const supported = metadata.token_endpoint_auth_methods_supported
  if (!supported || supported.length === 0 || supported.includes('none')) return 'none'
  if (supported.includes('client_secret_post')) return 'client_secret_post'
  if (supported.includes('client_secret_basic')) return 'client_secret_basic'
  return 'none'
}

function selectRevocationAuthMethod(
  clientInfo: OAuthClientInformationMixed,
  metadata: ExtendedAsMetadata | undefined,
): 'none' | 'client_secret_post' | 'client_secret_basic' {
  if (!clientInfo.client_secret) return 'none'
  const supported =
    metadata?.revocation_endpoint_auth_methods_supported ??
    metadata?.token_endpoint_auth_methods_supported ??
    []
  if (supported.includes('client_secret_basic')) return 'client_secret_basic'
  if (supported.includes('client_secret_post')) return 'client_secret_post'
  return 'client_secret_basic'
}

function pickSearchParamsFromCallback(rawUrlOrQuery: string): URLSearchParams {
  const trimmed = rawUrlOrQuery.trim()
  if (!trimmed) {
    throw new ProtocolError('E_VALIDATION', 'callbackUrl is required')
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed)
      return u.searchParams
    } catch {
      throw new ProtocolError('E_VALIDATION', 'invalid callbackUrl')
    }
  }
  const hashIdx = trimmed.indexOf('#')
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed
  const qIdx = withoutHash.indexOf('?')
  const qs = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : withoutHash.replace(/^\?/, '')
  return new URLSearchParams(qs)
}

function assertSingleOccurrenceParams(params: URLSearchParams): void {
  const keys = Array.from(params.keys())
  if (new Set(keys).size !== keys.length) {
    throw new ProtocolError('E_VALIDATION', 'duplicate OAuth callback query parameter')
  }
}

async function waitForAbortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

export class McpOAuthService {
  private readonly db: Db
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly vault: SecretVault
  private readonly fetchFn: typeof fetch | undefined
  private readonly lookup: AddressLookup | undefined
  private readonly now: () => number
  private readonly allowPrivateIp: boolean
  private readonly onSyncNeeded: ((agentIds: string[]) => Promise<void> | void) | undefined

  private readonly inFlightRefresh = new Map<string, Promise<McpDecryptedOAuthTokens | null>>()
  private readonly flowWaiters = new Map<string, Set<() => void>>()

  constructor(deps: McpOAuthServiceDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.cfg = deps.cfg
    this.log = deps.log
    this.vault = deps.vault
    this.fetchFn = deps.fetchFn
    this.lookup = deps.lookup
    this.now = deps.now ?? Date.now
    this.allowPrivateIp = deps.allowPrivateIp ?? false
    this.onSyncNeeded = deps.onSyncNeeded
  }

  private emitChange(serverId: string, action: 'auth_changed' | 'updated'): void {
    try {
      this.hub.fanout.publishGlobal({
        type: 'mcp_changed',
        serverId,
        action,
        at: this.now(),
      })
    } catch (err) {
      this.log.warn({ err, serverId, action }, 'failed to emit mcp_changed')
    }
  }

  private async notifySyncForServer(serverId: string): Promise<void> {
    if (!this.onSyncNeeded) return
    try {
      const bound = (
        await this.db.query<{ agent_id: string }>(
          `SELECT agent_id FROM mcp_agent_bindings WHERE server_id = $1`,
          [serverId],
        )
      ).rows
      const ids = bound.map((b) => b.agent_id)
      if (ids.length > 0) await this.onSyncNeeded(ids)
    } catch (err) {
      this.log.warn({ err, serverId }, 'oauth sync hook failed')
    }
  }

  private notifyFlowWaiters(flowId: string): void {
    const set = this.flowWaiters.get(flowId)
    if (!set) return
    for (const wake of [...set]) {
      try { wake() } catch { /* ignore */ }
    }
  }

  private createGuardedFetch(resourceUrl: string, timeoutMs = OAUTH_HTTP_TIMEOUT_MS): typeof fetch {
    return createSsrfGuardedFetch({
      resourceUrl,
      allowRedirects: true,
      timeoutMs,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
      ...(this.lookup ? { lookup: this.lookup } : {}),
      ...(this.allowPrivateIp ? { allowPrivateIp: true } : {}),
    })
  }

  private async loadServerRow(serverId: string): Promise<McpServerOAuthRow> {
    const row = (
      await this.db.query<McpServerOAuthRow>(
        `SELECT s.id, s.slug, s.name, s.enabled, s.transport, s.url, s.command,
                s.auth_type, s.auth_config_json, s.auth_status,
                c.secrets_enc, c.oauth_tokens_enc, c.oauth_meta_json,
                COALESCE(c.grant_version, 1) AS grant_version
         FROM mcp_servers s
         LEFT JOIN mcp_server_credentials c ON c.server_id = s.id
         WHERE s.id = $1`,
        [serverId],
      )
    ).rows[0]
    if (!row) {
      throw new ProtocolError('E_NOT_FOUND', 'MCP server not found', { serverId })
    }
    return row
  }

  private async fetchExactIssuerMetadata(
    issuer: string,
    oauthFetch: typeof fetch,
  ): Promise<AuthorizationServerMetadata> {
    let issuerUrl: URL
    try {
      issuerUrl = new URL(issuer)
    } catch {
      throw new ProtocolError('E_VALIDATION', 'invalid OAuth authorization server URL')
    }
    try {
      assertSecureMcpEndpoint(issuerUrl)
    } catch (err) {
      if (err instanceof McpSsrfError) {
        throw new ProtocolError('E_VALIDATION', err.message, { ssrfCode: err.code })
      }
      throw err
    }

    let metadata: AuthorizationServerMetadata | undefined
    try {
      metadata = await discoverAuthorizationServerMetadata(issuerUrl, { fetchFn: oauthFetch })
    } catch (err) {
      if (err instanceof McpSsrfError) {
        throw new ProtocolError('E_VALIDATION', err.message, { ssrfCode: err.code })
      }
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `failed to fetch OAuth server metadata: ${safeErrMsg(err)}`)
    }
    if (!metadata) {
      throw new ProtocolError('E_VALIDATION', `authorization server metadata not found for ${issuerUrl.origin}`)
    }
    if (!sameIssuer(metadata.issuer, issuer)) {
      throw new ProtocolError('E_CONFLICT', 'authorization server metadata issuer mismatch', {
        expectedIssuer: issuer,
        gotIssuer: metadata.issuer,
      })
    }
    return metadata
  }

  async discoverOAuthForServer(row: McpServerOAuthRow): Promise<OAuthDiscoveryResult> {
    if (row.transport === 'stdio' || !row.url) {
      throw new ProtocolError('E_VALIDATION', 'OAuth is only supported for remote HTTP/SSE MCP servers')
    }
    if (row.auth_type !== 'oauth2') {
      throw new ProtocolError('E_VALIDATION', 'MCP server authType is not oauth2')
    }

    const serverUrl = new URL(row.url)
    try {
      assertSecureMcpEndpoint(serverUrl)
    } catch (err) {
      if (err instanceof McpSsrfError) {
        throw new ProtocolError('E_VALIDATION', err.message, { ssrfCode: err.code })
      }
      throw err
    }

    const authConfig = row.auth_config_json ?? {}
    const oauthFetch = this.createGuardedFetch(row.url, OAUTH_HTTP_TIMEOUT_MS)

    const defaultResource = resourceUrlFromServerUrl(row.url).href
    const requestedScopes = authConfig.scopes && authConfig.scopes.length > 0
      ? authConfig.scopes.join(' ')
      : undefined

    // Explicit authorizationServer override skips resource probe if configured
    if (authConfig.authorizationServer) {
      const metadata = await this.fetchExactIssuerMetadata(authConfig.authorizationServer, oauthFetch)
      const resource = authConfig.resource ?? defaultResource
      const scope = requestedScopes ?? metadata.scopes_supported?.join(' ')
      return {
        issuer: authConfig.authorizationServer,
        metadata,
        resource,
        ...(scope ? { scope } : {}),
      }
    }

    // 1) Unauthenticated initialize probe
    let probeRes: Response
    try {
      probeRes = await oauthFetch(row.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-06-18',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'anywhereai-hub', version: '0.1.0' },
          },
        }),
      })
    } catch (err) {
      if (err instanceof McpSsrfError) {
        throw new ProtocolError('E_VALIDATION', err.message, { ssrfCode: err.code })
      }
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `MCP OAuth probe failed: ${safeErrMsg(err)}`)
    }

    let challenge: { resourceMetadataUrl?: URL | undefined; scope?: string | undefined } = {}
    let saw401 = false
    let saw2xxMcp = false

    if (probeRes.status === 401) {
      saw401 = true
      challenge = extractWWWAuthenticateParams(probeRes)
      await probeRes.body?.cancel().catch(() => undefined)
    } else if (probeRes.status >= 500 || probeRes.status === 408 || probeRes.status === 429) {
      await probeRes.body?.cancel().catch(() => undefined)
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `MCP server returned HTTP ${probeRes.status} during OAuth probe`)
    } else if (probeRes.ok) {
      const ct = probeRes.headers.get('content-type') ?? ''
      const bodyText = await readBoundedText(probeRes, MAX_PROBE_BODY_BYTES)
      saw2xxMcp = answersInitialize(ct, bodyText)
      if (!saw2xxMcp) {
        throw new ProtocolError('E_VALIDATION', 'endpoint did not respond as an MCP server')
      }
    } else {
      await probeRes.body?.cancel().catch(() => undefined)
      if (probeRes.status === 404) {
        throw new ProtocolError('E_VALIDATION', 'MCP server endpoint returned 404')
      }
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `MCP server returned HTTP ${probeRes.status} during OAuth probe`)
    }

    // 2) RFC 9728 Protected Resource Metadata discovery with watched fetch
    let sawMetaServerError = false
    let sawMetaNetworkError = false
    const watchedFetch: typeof fetch = async (input, init) => {
      try {
        const r = await oauthFetch(input, init)
        if (r.status >= 500) sawMetaServerError = true
        return r
      } catch (err) {
        if (err instanceof McpSsrfError) throw err
        sawMetaNetworkError = true
        throw err
      }
    }

    let resourceMetadata: OAuthProtectedResourceMetadata | undefined
    try {
      resourceMetadata = await discoverOAuthProtectedResourceMetadata(
        row.url,
        {
          ...(challenge.resourceMetadataUrl ? { resourceMetadataUrl: challenge.resourceMetadataUrl } : {}),
        },
        watchedFetch,
      )
    } catch (err) {
      if (err instanceof McpSsrfError) {
        throw new ProtocolError('E_VALIDATION', err.message, { ssrfCode: err.code })
      }
      if (sawMetaServerError || sawMetaNetworkError) {
        throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `failed to load protected resource metadata: ${safeErrMsg(err)}`)
      }
      // 4xx / missing RFC 9728 metadata
      resourceMetadata = undefined
    }

    if (resourceMetadata) {
      const allowed = checkResourceAllowed({
        requestedResource: defaultResource,
        configuredResource: resourceMetadata.resource,
      })
      if (!allowed) {
        throw new ProtocolError('E_CONFLICT', 'protected resource metadata resource does not match MCP server URL', {
          configuredResource: resourceMetadata.resource,
        })
      }
    } else if (!saw401) {
      throw new ProtocolError('E_VALIDATION', 'MCP server does not require OAuth or advertise protected resource metadata')
    }

    // 3) Determine issuer (RFC 9728 authorization_servers[0] or 2025-03-26 origin fallback on 401)
    const issuer = resourceMetadata?.authorization_servers?.[0] ?? serverUrl.origin
    const metadata = await this.fetchExactIssuerMetadata(issuer, oauthFetch)

    const resource = authConfig.resource ?? resourceMetadata?.resource ?? defaultResource
    const scope =
      requestedScopes ??
      challenge.scope ??
      resourceMetadata?.scopes_supported?.join(' ') ??
      metadata.scopes_supported?.join(' ')

    return {
      issuer,
      metadata,
      ...(resourceMetadata ? { resourceMetadata } : {}),
      resource,
      ...(scope ? { scope } : {}),
    }
  }

  private async resolveClientRegistration(opts: {
    row: McpServerOAuthRow
    secrets: McpDecryptedSecrets
    storedMeta: StoredOAuthMeta
    discovery: OAuthDiscoveryResult
    redirectUri: string
    oauthFetch: typeof fetch
  }): Promise<{
    clientInformation: OAuthClientInformationMixed
    storedClient: StoredClientInfo
    oauthClientSecret: string | undefined
  }> {
    const authConfig = opts.row.auth_config_json ?? {}
    const mode: McpOAuthMode = authConfig.oauthMode ?? 'auto'
    const { issuer, metadata, scope } = opts.discovery

    const usePreconfigured = (): {
      clientInformation: OAuthClientInformationMixed
      storedClient: StoredClientInfo
      oauthClientSecret: string | undefined
    } => {
      if (!authConfig.clientId) {
        throw new ProtocolError('E_VALIDATION', 'preconfigured OAuth mode requires authConfig.clientId')
      }
      const clientSecret = opts.secrets.oauthClientSecret
      const authMethod: 'none' | 'client_secret_post' | 'client_secret_basic' = clientSecret
        ? (metadata.token_endpoint_auth_methods_supported?.includes('client_secret_basic')
            ? 'client_secret_basic'
            : 'client_secret_post')
        : 'none'
      const clientInformation: OAuthClientInformationMixed = {
        client_id: authConfig.clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        token_endpoint_auth_method: authMethod,
      }
      return {
        clientInformation,
        storedClient: {
          client_id: authConfig.clientId,
          token_endpoint_auth_method: authMethod,
          issuer,
          redirectUri: opts.redirectUri,
          mode: 'preconfigured',
        },
        oauthClientSecret: clientSecret,
      }
    }

    const useCimd = (): {
      clientInformation: OAuthClientInformationMixed
      storedClient: StoredClientInfo
      oauthClientSecret: string | undefined
    } => {
      if (metadata.client_id_metadata_document_supported !== true) {
        throw new ProtocolError(
          'E_VALIDATION',
          'authorization server does not support Client ID Metadata Documents (CIMD)',
        )
      }
      if (!authConfig.clientId || !isHttpsUrl(authConfig.clientId)) {
        throw new ProtocolError('E_VALIDATION', 'CIMD OAuth mode requires an https:// clientId metadata URL')
      }
      const clientInformation: OAuthClientInformationMixed = {
        client_id: authConfig.clientId,
        token_endpoint_auth_method: 'none',
      }
      return {
        clientInformation,
        storedClient: {
          client_id: authConfig.clientId,
          token_endpoint_auth_method: 'none',
          issuer,
          redirectUri: opts.redirectUri,
          mode: 'cimd',
        },
        oauthClientSecret: undefined,
      }
    }

    const useDcr = async (): Promise<{
      clientInformation: OAuthClientInformationMixed
      storedClient: StoredClientInfo
      oauthClientSecret: string | undefined
    }> => {
      const existing = opts.storedMeta.client
      if (
        existing &&
        existing.mode === 'dcr' &&
        sameIssuer(existing.issuer, issuer) &&
        existing.redirectUri === opts.redirectUri
      ) {
        const clientInformation: OAuthClientInformationMixed = {
          client_id: existing.client_id,
          ...(opts.secrets.oauthClientSecret ? { client_secret: opts.secrets.oauthClientSecret } : {}),
          ...(existing.token_endpoint_auth_method
            ? { token_endpoint_auth_method: existing.token_endpoint_auth_method }
            : {}),
          ...(existing.client_id_issued_at !== undefined
            ? { client_id_issued_at: existing.client_id_issued_at }
            : {}),
        }
        return {
          clientInformation,
          storedClient: existing,
          oauthClientSecret: opts.secrets.oauthClientSecret,
        }
      }

      if (!metadata.registration_endpoint) {
        throw new ProtocolError(
          'E_VALIDATION',
          'OAuth server does not support Dynamic Client Registration (DCR); configure clientId manually',
        )
      }

      const authMethod = selectRegistrationAuthMethod(metadata)
      let registered
      try {
        registered = await registerClient(issuer, {
          metadata,
          clientMetadata: {
            client_name: 'AnywhereAI',
            redirect_uris: [opts.redirectUri],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: authMethod,
          },
          ...(scope ? { scope } : {}),
          fetchFn: opts.oauthFetch,
        })
      } catch (err) {
        if (err instanceof McpSsrfError) {
          throw new ProtocolError('E_VALIDATION', err.message, { ssrfCode: err.code })
        }
        throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `OAuth client registration failed: ${safeErrMsg(err)}`)
      }

      return {
        clientInformation: registered,
        storedClient: {
          client_id: registered.client_id,
          token_endpoint_auth_method: registered.token_endpoint_auth_method ?? authMethod,
          ...(registered.client_id_issued_at !== undefined
            ? { client_id_issued_at: registered.client_id_issued_at }
            : {}),
          issuer,
          redirectUri: opts.redirectUri,
          mode: 'dcr',
        },
        oauthClientSecret: registered.client_secret,
      }
    }

    if (mode === 'preconfigured') return usePreconfigured()
    if (mode === 'cimd') return useCimd()
    if (mode === 'dcr') return useDcr()

    // 'auto' priority: (1) preconfigured/cimd if clientId is provided, (2) DCR
    if (authConfig.clientId) {
      if (metadata.client_id_metadata_document_supported === true && isHttpsUrl(authConfig.clientId)) {
        return useCimd()
      }
      return usePreconfigured()
    }
    return useDcr()
  }

  resolveRedirectUri(opts: {
    serverAuthConfig: McpAuthConfig
    requestOrigin?: string | undefined
  }): string {
    if (opts.serverAuthConfig.redirectUri) {
      return opts.serverAuthConfig.redirectUri
    }
    const base = (this.cfg.AA_PUBLIC_URL || opts.requestOrigin || `http://${this.cfg.AA_HOST === '0.0.0.0' ? '127.0.0.1' : this.cfg.AA_HOST}:${this.cfg.AA_PORT}`).replace(/\/+$/, '')
    return `${base}/api/v1/mcp-servers/oauth/callback`
  }

  async startOAuth(
    serverId: string,
    opts: {
      requestOrigin?: string | undefined
      mode?: 'popup' | 'manual' | undefined
    } = {},
  ): Promise<OAuthStartResult> {
    const row = await this.loadServerRow(serverId)
    if (row.transport === 'stdio' || !row.url) {
      throw new ProtocolError('E_VALIDATION', 'OAuth is only supported for remote HTTP/SSE MCP servers')
    }
    if (row.auth_type !== 'oauth2') {
      throw new ProtocolError('E_VALIDATION', 'MCP server authType is not oauth2')
    }

    const expectedServerUrl = row.url
    const expectedOrigin = normalizeMcpUrlOrigin(row.url)
    const expectedTransport = row.transport

    const authConfig = row.auth_config_json ?? {}
    const redirectUri = this.resolveRedirectUri({
      serverAuthConfig: authConfig,
      requestOrigin: opts.requestOrigin,
    })

    const discovery = await this.discoverOAuthForServer(row)
    const oauthFetch = this.createGuardedFetch(row.url, OAUTH_HTTP_TIMEOUT_MS)
    const secrets = decryptSecrets(this.vault, row.secrets_enc)
    const storedMeta = (row.oauth_meta_json ?? {}) as StoredOAuthMeta

    const registration = await this.resolveClientRegistration({
      row,
      secrets,
      storedMeta,
      discovery,
      redirectUri,
      oauthFetch,
    })

    const state = randomBytes(32).toString('base64url')
    const stateHash = sha256hex(state)

    let scope = discovery.scope
    if (
      discovery.metadata.scopes_supported?.includes('offline_access') &&
      (!scope || !scope.split(/\s+/).includes('offline_access'))
    ) {
      scope = scope ? `${scope} offline_access` : 'offline_access'
    }

    const started = await startAuthorization(discovery.issuer, {
      metadata: discovery.metadata,
      clientInformation: registration.clientInformation,
      redirectUrl: redirectUri,
      state,
      resource: discovery.resource,
      ...(scope ? { scope } : {}),
    })

    // Google OAuth requires access_type=offline&prompt=consent to issue refresh tokens
    if (started.authorizationUrl.origin === 'https://accounts.google.com') {
      if (!started.authorizationUrl.searchParams.has('access_type')) {
        started.authorizationUrl.searchParams.set('access_type', 'offline')
      }
      if (!started.authorizationUrl.searchParams.has('prompt')) {
        started.authorizationUrl.searchParams.set('prompt', 'consent')
      }
    }

    try {
      assertSecureMcpEndpoint(started.authorizationUrl)
    } catch (err) {
      if (err instanceof McpSsrfError) {
        throw new ProtocolError('E_VALIDATION', err.message, { ssrfCode: err.code })
      }
      throw err
    }

    const now = this.now()
    const expiresAt = now + OAUTH_ATTEMPT_TTL_MS
    const flowId = newId('oa')
    const codeVerifierEnc = this.vault.encryptJson({
      codeVerifier: started.codeVerifier,
      serverUrl: expectedServerUrl,
      serverUrlOrigin: expectedOrigin,
      transport: expectedTransport,
    })

    const nextSecrets: McpDecryptedSecrets = {
      ...secrets,
      ...(registration.oauthClientSecret ? { oauthClientSecret: registration.oauthClientSecret } : {}),
    }
    if (!registration.oauthClientSecret) {
      delete nextSecrets.oauthClientSecret
    }
    const nextSecretsEnc = encryptSecrets(this.vault, nextSecrets)

    const nextMeta: StoredOAuthMeta = {
      issuer: discovery.issuer,
      redirectUri,
      resource: discovery.resource,
      ...(scope ? { scope } : {}),
      metadata: discovery.metadata,
      client: registration.storedClient,
    }

    await this.db.tx(async (tx) => {
      const srv = (
        await tx.query<{ id: string; transport: McpTransport; url: string | null; auth_type: McpAuthType }>(
          `SELECT id, transport, url, auth_type FROM mcp_servers WHERE id = $1 FOR UPDATE`,
          [serverId],
        )
      ).rows[0]
      const srvOrigin =
        srv?.url && srv.transport !== 'stdio'
          ? (() => {
              try {
                return normalizeMcpUrlOrigin(srv.url)
              } catch {
                return null
              }
            })()
          : null
      if (!srv || srv.auth_type !== 'oauth2' || srv.transport !== expectedTransport || srvOrigin !== expectedOrigin) {
        throw new ProtocolError('E_CONFLICT', 'MCP server destination changed while starting OAuth')
      }

      await tx.query(
        `UPDATE mcp_oauth_attempts
         SET status = 'expired', error = 'superseded', completed_at = $2
         WHERE server_id = $1 AND status = 'pending'`,
        [serverId, now],
      )

      await tx.query(
        `INSERT INTO mcp_oauth_attempts (
           flow_id, server_id, state_hash, code_verifier_enc, redirect_uri, issuer, resource,
           status, created_at, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9)`,
        [
          flowId,
          serverId,
          stateHash,
          codeVerifierEnc,
          redirectUri,
          discovery.issuer,
          discovery.resource,
          now,
          expiresAt,
        ],
      )

      await tx.query(
        `INSERT INTO mcp_server_credentials (
           server_id, secrets_enc, oauth_tokens_enc, oauth_meta_json, grant_version, updated_at
         ) VALUES ($1, $2, NULL, $3::jsonb, 1, $4)
         ON CONFLICT (server_id) DO UPDATE SET
           secrets_enc = EXCLUDED.secrets_enc,
           oauth_meta_json = EXCLUDED.oauth_meta_json,
           updated_at = EXCLUDED.updated_at`,
        [serverId, nextSecretsEnc, JSON.stringify(nextMeta), now],
      )

      await tx.query(
        `UPDATE mcp_servers SET auth_status = 'authorizing', last_error = NULL, updated_at = $2 WHERE id = $1`,
        [serverId, now],
      )
    })

    this.emitChange(serverId, 'auth_changed')

    return {
      flowId,
      authorizationUrl: started.authorizationUrl.href,
      redirectUri,
      expiresAt,
    }
  }

  private async completeAttemptFromParams(
    params: URLSearchParams,
    expectedAttempt?: { serverId: string; flowId: string },
  ): Promise<{
    ok: boolean
    serverId?: string | undefined
    serverName?: string | undefined
    flowId?: string | undefined
    errorCode?: string | undefined
    errorMessage?: string | undefined
  }> {
    assertSingleOccurrenceParams(params)

    const code = params.get('code')
    const oauthError = params.get('error')
    const errorDescription = params.get('error_description')
    const state = params.get('state')
    const iss = params.get('iss')

    if ((code !== null && oauthError !== null) || (code === null && oauthError === null)) {
      throw new ProtocolError('E_VALIDATION', 'OAuth callback must contain either code or error (not both or neither)')
    }
    if (!state) {
      throw new ProtocolError('E_VALIDATION', 'missing OAuth state parameter')
    }

    const computedHash = sha256hex(state)
    const attempt = (
      await this.db.query<OAuthAttemptRow>(
        expectedAttempt
          ? `SELECT * FROM mcp_oauth_attempts WHERE flow_id = $1 AND server_id = $2`
          : `SELECT * FROM mcp_oauth_attempts WHERE state_hash = $1`,
        expectedAttempt ? [expectedAttempt.flowId, expectedAttempt.serverId] : [computedHash],
      )
    ).rows[0]

    if (!attempt) {
      throw new ProtocolError('E_NOT_FOUND', 'OAuth authorization attempt not found or expired')
    }

    const aBuf = Buffer.from(computedHash, 'utf8')
    const bBuf = Buffer.from(attempt.state_hash, 'utf8')
    if (aBuf.length !== bBuf.length || !timingSafeEqual(aBuf, bBuf)) {
      throw new ProtocolError('E_FORBIDDEN', 'OAuth state mismatch')
    }

    const now = this.now()

    // Atomically claim the pending attempt so replay / concurrent callbacks cannot race.
    const claimed = await this.db.tx(async (tx) => {
      const locked = (
        await tx.query<OAuthAttemptRow>(
          `SELECT * FROM mcp_oauth_attempts WHERE flow_id = $1 FOR UPDATE`,
          [attempt.flow_id],
        )
      ).rows[0]
      if (!locked) return { kind: 'missing' as const }
      if (locked.status !== 'pending' || locked.error === 'exchanging') {
        return {
          kind: 'already_settled' as const,
          status: locked.error === 'exchanging' ? 'completing' : locked.status,
          error: locked.error,
        }
      }
      if (now > locked.expires_at) {
        await tx.query(
          `UPDATE mcp_oauth_attempts SET status = 'expired', error = 'expired', completed_at = $2 WHERE flow_id = $1`,
          [locked.flow_id, now],
        )
        return { kind: 'expired' as const }
      }
      if (oauthError !== null) {
        const errMsg = errorDescription ? `${oauthError}: ${errorDescription}` : oauthError
        await tx.query(
          `UPDATE mcp_oauth_attempts SET status = 'failed', error = $2, completed_at = $3 WHERE flow_id = $1`,
          [locked.flow_id, safeErrMsg(errMsg), now],
        )
        const nextAuthStatus: McpAuthStatus = oauthError === 'access_denied' ? 'signed_out' : 'error'
        await tx.query(
          `UPDATE mcp_servers
           SET auth_status = $2, last_error = $3, updated_at = $4
           WHERE id = $1 AND auth_type = 'oauth2' AND auth_status = 'authorizing'`,
          [locked.server_id, nextAuthStatus, safeErrMsg(errMsg), now],
        )
        return { kind: 'oauth_error' as const, errorCode: oauthError, errorMessage: errMsg }
      }

      // Claim attempt atomically before outbound token exchange without exposing 'completed' until tokens commit.
      await tx.query(
        `UPDATE mcp_oauth_attempts SET error = 'exchanging' WHERE flow_id = $1`,
        [locked.flow_id],
      )
      return { kind: 'claimed' as const, row: locked }
    })

    if (claimed.kind === 'missing') {
      throw new ProtocolError('E_NOT_FOUND', 'OAuth attempt missing')
    }
    if (claimed.kind === 'already_settled') {
      throw new ProtocolError('E_CONFLICT', `OAuth authorization attempt already ${claimed.status}`)
    }
    if (claimed.kind === 'expired') {
      this.notifyFlowWaiters(attempt.flow_id)
      throw new ProtocolError('E_CONFLICT', 'OAuth authorization attempt expired')
    }
    if (claimed.kind === 'oauth_error') {
      this.emitChange(attempt.server_id, 'auth_changed')
      this.notifyFlowWaiters(attempt.flow_id)
      return {
        ok: false,
        serverId: attempt.server_id,
        flowId: attempt.flow_id,
        errorCode: claimed.errorCode,
        errorMessage: claimed.errorMessage,
      }
    }

    const row = await this.loadServerRow(attempt.server_id)

    let codeVerifier: string
    let expectedOrigin: string | null = null
    let expectedTransport: string | null = null
    let expectedServerUrl: string | null = null
    try {
      const dec = this.vault.decryptJson(attempt.code_verifier_enc)
      if (typeof dec['codeVerifier'] !== 'string' || !dec['codeVerifier']) {
        throw new Error('missing codeVerifier')
      }
      codeVerifier = dec['codeVerifier']
      expectedOrigin = typeof dec['serverUrlOrigin'] === 'string' && dec['serverUrlOrigin'] ? dec['serverUrlOrigin'] : null
      expectedTransport = typeof dec['transport'] === 'string' && dec['transport'] ? dec['transport'] : null
      expectedServerUrl = typeof dec['serverUrl'] === 'string' && dec['serverUrl'] ? dec['serverUrl'] : null
    } catch {
      await this.markAttemptFailedPreservingChangedServer(
        attempt.flow_id,
        row.id,
        'failed to decrypt PKCE verifier',
        { origin: null, transport: null },
      )
      throw new ProtocolError('E_INTERNAL', 'failed to decrypt OAuth PKCE verifier')
    }

    const currentOrigin =
      row.url && row.transport !== 'stdio'
        ? (() => {
            try {
              return normalizeMcpUrlOrigin(row.url)
            } catch {
              return null
            }
          })()
        : null
    if (
      !row.enabled ||
      row.transport === 'stdio' ||
      !row.url ||
      row.auth_type !== 'oauth2' ||
      !expectedOrigin ||
      currentOrigin !== expectedOrigin ||
      (expectedTransport && row.transport !== expectedTransport)
    ) {
      await this.markAttemptFailedPreservingChangedServer(
        attempt.flow_id,
        row.id,
        !row.enabled ? 'server disabled during OAuth flow' : 'server destination changed during OAuth flow',
        { origin: expectedOrigin, transport: expectedTransport },
      )
      throw new ProtocolError(
        'E_CONFLICT',
        !row.enabled ? 'MCP server was disabled during authorization' : 'MCP server destination changed during authorization',
      )
    }

    const meta = (row.oauth_meta_json ?? {}) as StoredOAuthMeta
    const metadata = meta.metadata
    const issuer = attempt.issuer ?? meta.issuer
    if (!issuer || !metadata || !meta.client) {
      await this.markAttemptFailedPreservingChangedServer(
        attempt.flow_id,
        row.id,
        'OAuth metadata missing for attempt',
        { origin: expectedOrigin, transport: expectedTransport },
      )
      throw new ProtocolError('E_CONFLICT', 'OAuth metadata missing for authorization attempt')
    }

    // RFC 9207 issuer verification
    if (metadata.authorization_response_iss_parameter_supported === true) {
      if (!iss || iss !== issuer) {
        await this.markAttemptFailedPreservingChangedServer(
          attempt.flow_id,
          row.id,
          'issuer_mismatch',
          { origin: expectedOrigin, transport: expectedTransport },
        )
        return {
          ok: false,
          serverId: row.id,
          serverName: row.name,
          flowId: attempt.flow_id,
          errorCode: 'issuer_mismatch',
          errorMessage: 'Authorization server issuer verification failed (RFC 9207)',
        }
      }
    } else if (iss !== null && iss !== issuer) {
      await this.markAttemptFailedPreservingChangedServer(
        attempt.flow_id,
        row.id,
        'issuer_mismatch',
        { origin: expectedOrigin, transport: expectedTransport },
      )
      return {
        ok: false,
        serverId: row.id,
        serverName: row.name,
        flowId: attempt.flow_id,
        errorCode: 'issuer_mismatch',
        errorMessage: 'Authorization server issuer verification failed (RFC 9207)',
      }
    }

    const secrets = decryptSecrets(this.vault, row.secrets_enc)
    const clientInformation: OAuthClientInformationMixed = {
      client_id: meta.client.client_id,
      ...(secrets.oauthClientSecret ? { client_secret: secrets.oauthClientSecret } : {}),
      ...(meta.client.token_endpoint_auth_method
        ? { token_endpoint_auth_method: meta.client.token_endpoint_auth_method }
        : {}),
    }

    const oauthFetch = this.createGuardedFetch(row.url, OAUTH_HTTP_TIMEOUT_MS)
    let exchanged: OAuthTokens
    let validatedToken: { accessToken: string; tokenType?: string | undefined }
    try {
      exchanged = await exchangeAuthorization(issuer, {
        metadata,
        clientInformation,
        authorizationCode: code!,
        codeVerifier,
        redirectUri: attempt.redirect_uri,
        ...(attempt.resource ? { resource: attempt.resource } : {}),
        fetchFn: oauthFetch,
      })
      validatedToken = validateOAuthTokenFields(exchanged)
    } catch (err) {
      const msg = redactOAuthError(err, secrets)
      await this.markAttemptFailedPreservingChangedServer(
        attempt.flow_id,
        row.id,
        msg,
        { origin: expectedOrigin, transport: expectedTransport },
      )
      return {
        ok: false,
        serverId: row.id,
        serverName: row.name,
        flowId: attempt.flow_id,
        errorCode: 'token_exchange_failed',
        errorMessage: msg,
      }
    }

    const tokenNow = this.now()
    const newTokens: McpDecryptedOAuthTokens = {
      accessToken: validatedToken.accessToken,
      ...(exchanged.refresh_token ? { refreshToken: exchanged.refresh_token } : {}),
      ...(exchanged.id_token ? { idToken: exchanged.id_token } : {}),
      ...(validatedToken.tokenType ? { tokenType: validatedToken.tokenType } : {}),
      ...(typeof exchanged.expires_in === 'number' && Number.isFinite(exchanged.expires_in)
        ? { expiresAt: tokenNow + exchanged.expires_in * 1000 }
        : {}),
      ...(exchanged.scope ? { scope: exchanged.scope } : meta.scope ? { scope: meta.scope } : {}),
    }
    const newTokensEnc = encryptOAuthTokens(this.vault, newTokens)

    let oldGrantToRevoke: McpRevocationSnapshot | undefined
    let abortedReason:
      | { kind: 'destination_changed' }
      | { kind: 'invalidated'; alreadySettled: boolean; message: string }
      | undefined

    await this.db.tx(async (tx) => {
      const srv = (
        await tx.query<{
          id: string
          enabled: boolean
          transport: McpTransport
          url: string | null
          command: string | null
          auth_type: McpAuthType
          auth_config_json: McpAuthConfig | null
        }>(
          `SELECT id, enabled, transport, url, command, auth_type, auth_config_json FROM mcp_servers WHERE id = $1 FOR UPDATE`,
          [row.id],
        )
      ).rows[0]
      const cred = (
        await tx.query<{ secrets_enc: string | null; oauth_tokens_enc: string | null; oauth_meta_json: Record<string, unknown> | null }>(
          `SELECT secrets_enc, oauth_tokens_enc, oauth_meta_json FROM mcp_server_credentials WHERE server_id = $1 FOR UPDATE`,
          [row.id],
        )
      ).rows[0]
      const attemptState = (
        await tx.query<{ status: OAuthAttemptRow['status']; error: string | null }>(
          `SELECT status, error FROM mcp_oauth_attempts WHERE flow_id = $1 FOR UPDATE`,
          [attempt.flow_id],
        )
      ).rows[0]

      const srvOrigin =
        srv?.url && srv.transport !== 'stdio'
          ? (() => {
              try {
                return normalizeMcpUrlOrigin(srv.url)
              } catch {
                return null
              }
            })()
          : null
      if (
        !srv ||
        srv.auth_type !== 'oauth2' ||
        srv.transport === 'stdio' ||
        !srv.url ||
        (expectedOrigin && srvOrigin !== expectedOrigin) ||
        (expectedTransport && srv.transport !== expectedTransport) ||
        hasDestinationChanged(
          { transport: row.transport, url: row.url, command: row.command },
          { transport: srv.transport, url: srv.url, command: srv.command },
        )
      ) {
        abortedReason = { kind: 'destination_changed' }
        return
      }

      if (
        !srv.enabled ||
        !attemptState ||
        attemptState.status !== 'pending' ||
        attemptState.error !== 'exchanging' ||
        JSON.stringify(row.auth_config_json ?? {}) !== JSON.stringify(srv.auth_config_json ?? {})
      ) {
        abortedReason = {
          kind: 'invalidated',
          alreadySettled: !attemptState || attemptState.status !== 'pending',
          message: !srv.enabled
            ? 'MCP server was disabled during authorization'
            : attemptState?.error === 'superseded'
              ? 'OAuth authorization attempt was superseded by a newer flow'
              : attemptState?.error === 'signed_out'
                ? 'OAuth authorization was cancelled by sign-out'
                : 'MCP server OAuth configuration changed during authorization',
        }
        return
      }

      if (cred?.oauth_tokens_enc) {
        const prevTokens = decryptOAuthTokens(this.vault, cred.oauth_tokens_enc)
        const prevMeta = (cred.oauth_meta_json ?? {}) as StoredOAuthMeta
        if (
          (prevTokens.accessToken || prevTokens.refreshToken) &&
          prevMeta.client?.client_id &&
          prevMeta.client.client_id !== meta.client?.client_id
        ) {
          oldGrantToRevoke = {
            serverId: row.id,
            serverUrl: srv.url,
            secrets: decryptSecrets(this.vault, cred.secrets_enc),
            oauthTokens: prevTokens,
            oauthMeta: cred.oauth_meta_json ?? {},
          }
        }
      }

      await tx.query(
        `UPDATE mcp_server_credentials
         SET oauth_tokens_enc = $2,
             oauth_meta_json = jsonb_set(COALESCE(oauth_meta_json, '{}'::jsonb), '{obtainedAt}', to_jsonb($3::bigint)),
             grant_version = grant_version + 1,
             updated_at = $3
         WHERE server_id = $1`,
        [row.id, newTokensEnc, tokenNow],
      )

      await tx.query(
        `UPDATE mcp_servers SET auth_status = 'authorized', last_error = NULL, updated_at = $2 WHERE id = $1`,
        [row.id, tokenNow],
      )

      await tx.query(
        `UPDATE mcp_oauth_attempts SET status = 'completed', error = NULL, completed_at = $2 WHERE flow_id = $1`,
        [attempt.flow_id, tokenNow],
      )
    })

    if (abortedReason) {
      // Revoke the newly issued tokens since server state or attempt was invalidated mid-authorization
      void this.revokeTokensBestEffort({
        serverId: row.id,
        serverUrl: expectedServerUrl ?? row.url,
        secrets,
        oauthTokens: newTokens,
        oauthMeta: row.oauth_meta_json ?? {},
      })
      if (abortedReason.kind === 'destination_changed') {
        await this.markAttemptFailedPreservingChangedServer(
          attempt.flow_id,
          row.id,
          'server destination changed during OAuth flow',
          { origin: expectedOrigin, transport: expectedTransport },
        )
        throw new ProtocolError('E_CONFLICT', 'MCP server destination changed during authorization')
      }
      if (!abortedReason.alreadySettled) {
        await this.markAttemptFailedPreservingChangedServer(
          attempt.flow_id,
          row.id,
          abortedReason.message,
          { origin: expectedOrigin, transport: expectedTransport },
        )
      } else {
        this.notifyFlowWaiters(attempt.flow_id)
      }
      throw new ProtocolError('E_CONFLICT', abortedReason.message)
    }

    if (oldGrantToRevoke) {
      void this.revokeTokensBestEffort(oldGrantToRevoke)
    }

    this.emitChange(row.id, 'auth_changed')
    this.notifyFlowWaiters(attempt.flow_id)
    await this.notifySyncForServer(row.id)

    return {
      ok: true,
      serverId: row.id,
      serverName: row.name,
      flowId: attempt.flow_id,
    }
  }

  private async markAttemptFailedPreservingChangedServer(
    flowId: string,
    serverId: string,
    errorMessage: string,
    expected: { origin: string | null; transport: string | null },
  ): Promise<void> {
    const now = this.now()
    const safeMsg = safeErrMsg(errorMessage)
    let serverStatusUpdated = false
    await this.db.tx(async (tx) => {
      const srv = (
        await tx.query<{
          enabled: boolean
          transport: McpTransport
          url: string | null
          auth_type: McpAuthType
          auth_status: McpAuthStatus
        }>(
          `SELECT enabled, transport, url, auth_type, auth_status FROM mcp_servers WHERE id = $1 FOR UPDATE`,
          [serverId],
        )
      ).rows[0]
      const attemptState = (
        await tx.query<{ status: OAuthAttemptRow['status']; error: string | null }>(
          `SELECT status, error FROM mcp_oauth_attempts WHERE flow_id = $1 FOR UPDATE`,
          [flowId],
        )
      ).rows[0]
      if (!attemptState || attemptState.status !== 'pending') {
        // Attempt was already expired/superseded/settled concurrently; preserve its status/error and server auth_status.
        return
      }
      await tx.query(
        `UPDATE mcp_oauth_attempts SET status = 'failed', error = $2, completed_at = $3 WHERE flow_id = $1`,
        [flowId, safeMsg, now],
      )
      const srvOrigin =
        srv?.url && srv.transport !== 'stdio'
          ? (() => {
              try {
                return normalizeMcpUrlOrigin(srv.url)
              } catch {
                return null
              }
            })()
          : null
      const matchesExpected =
        srv !== undefined &&
        srv.enabled &&
        srv.auth_type === 'oauth2' &&
        srv.auth_status === 'authorizing' &&
        expected.origin !== null &&
        srvOrigin === expected.origin &&
        (!expected.transport || srv.transport === expected.transport)
      if (matchesExpected) {
        await tx.query(
          `UPDATE mcp_servers SET auth_status = 'error', last_error = $2, updated_at = $3 WHERE id = $1`,
          [serverId, safeMsg, now],
        )
        serverStatusUpdated = true
      }
    })
    if (serverStatusUpdated) {
      this.emitChange(serverId, 'auth_changed')
    }
    this.notifyFlowWaiters(flowId)
  }

  async handleCallbackQuery(rawQuery: Record<string, unknown> | URLSearchParams): Promise<OAuthCallbackOutcome> {
    let params: URLSearchParams
    if (rawQuery instanceof URLSearchParams) {
      params = rawQuery
    } else {
      params = new URLSearchParams()
      for (const [k, v] of Object.entries(rawQuery)) {
        if (Array.isArray(v)) {
          for (const item of v) params.append(k, String(item))
        } else if (v !== undefined) {
          params.append(k, String(v))
        }
      }
    }

    try {
      const res = await this.completeAttemptFromParams(params)
      return {
        status: res.ok ? 200 : 400,
        ok: res.ok,
        serverId: res.serverId,
        flowId: res.flowId,
        errorCode: res.errorCode,
        errorMessage: res.errorMessage,
        html: renderMcpOAuthCallbackHtml({
          ok: res.ok,
          flowId: res.flowId,
          serverId: res.serverId,
          serverName: res.serverName,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage,
        }),
      }
    } catch (err) {
      const msg = err instanceof ProtocolError ? err.message : safeErrMsg(err)
      const code = err instanceof ProtocolError ? err.code : 'E_VALIDATION'
      const status = err instanceof ProtocolError && err.code === 'E_NOT_FOUND' ? 404 : 400
      return {
        status,
        ok: false,
        errorCode: code,
        errorMessage: msg,
        html: renderMcpOAuthCallbackHtml({
          ok: false,
          errorCode: code,
          errorMessage: msg,
        }),
      }
    }
  }

  async finishManual(
    serverId: string,
    input: { flowId: string; callbackUrl: string },
  ): Promise<{ ok: boolean; serverId: string; flowId: string; authStatus: McpAuthStatus; error?: string | undefined }> {
    const params = pickSearchParamsFromCallback(input.callbackUrl)
    const outcome = await this.completeAttemptFromParams(params, { serverId, flowId: input.flowId })
    const row = await this.loadServerRow(serverId)
    return {
      ok: outcome.ok,
      serverId,
      flowId: input.flowId,
      authStatus: row.auth_status,
      ...(outcome.errorMessage ? { error: outcome.errorMessage } : {}),
    }
  }

  async waitForFlow(
    serverId: string,
    flowId: string,
    timeoutMs = 20_000,
  ): Promise<OAuthWaitResult> {
    const boundedWait = Math.min(Math.max(timeoutMs, 100), OAUTH_WAIT_MAX_MS)
    const deadline = Date.now() + boundedWait

    for (;;) {
      const attempt = (
        await this.db.query<OAuthAttemptRow>(
          `SELECT * FROM mcp_oauth_attempts WHERE flow_id = $1 AND server_id = $2`,
          [flowId, serverId],
        )
      ).rows[0]
      if (!attempt) {
        throw new ProtocolError('E_NOT_FOUND', 'OAuth attempt not found', { flowId, serverId })
      }
      if (attempt.status === 'pending' && this.now() > attempt.expires_at) {
        await this.db.query(
          `UPDATE mcp_oauth_attempts SET status = 'expired', error = 'expired', completed_at = $2 WHERE flow_id = $1 AND status = 'pending'`,
          [flowId, this.now()],
        )
        attempt.status = 'expired'
        attempt.error = 'expired'
      }
      const row = await this.loadServerRow(serverId)
      if (attempt.status !== 'pending' || Date.now() >= deadline) {
        return {
          flowId,
          serverId,
          status: attempt.status,
          authStatus: row.auth_status,
          ...(attempt.status !== 'pending' && attempt.error ? { error: attempt.error } : {}),
        }
      }

      const remaining = Math.min(deadline - Date.now(), 500)
      if (remaining <= 0) continue

      await new Promise<void>((resolve) => {
        let set = this.flowWaiters.get(flowId)
        if (!set) {
          set = new Set()
          this.flowWaiters.set(flowId, set)
        }
        const wake = () => {
          clearTimeout(timer)
          set?.delete(wake)
          if (set && set.size === 0) this.flowWaiters.delete(flowId)
          resolve()
        }
        const timer = setTimeout(wake, remaining)
        timer.unref?.()
        set.add(wake)
      })
    }
  }

  private joinOrStartRefresh(
    serverId: string,
    expectedAccessToken: string | undefined,
  ): { joined: boolean; promise: Promise<McpDecryptedOAuthTokens | null> } {
    const existing = this.inFlightRefresh.get(serverId)
    if (existing) return { joined: true, promise: existing }

    const promise = this.refreshOnce(serverId, expectedAccessToken).finally(() => {
      if (this.inFlightRefresh.get(serverId) === promise) {
        this.inFlightRefresh.delete(serverId)
      }
    })
    this.inFlightRefresh.set(serverId, promise)
    return { joined: false, promise }
  }

  private refreshShared(serverId: string, expectedAccessToken: string | undefined): Promise<McpDecryptedOAuthTokens | null> {
    return this.joinOrStartRefresh(serverId, expectedAccessToken).promise
  }

  private async refreshOnce(
    serverId: string,
    expectedAccessToken: string | undefined,
  ): Promise<McpDecryptedOAuthTokens | null> {
    const row = await this.loadServerRow(serverId)
    if (row.auth_type !== 'oauth2' || row.transport === 'stdio' || !row.url) {
      return null
    }
    const startGrantVersion = row.grant_version
    const tokens = decryptOAuthTokens(this.vault, row.oauth_tokens_enc)
    if (expectedAccessToken !== undefined && tokens.accessToken !== expectedAccessToken) {
      return tokens
    }
    if (!tokens.refreshToken) {
      return null
    }

    const meta = (row.oauth_meta_json ?? {}) as StoredOAuthMeta
    const issuer = meta.issuer
    if (!issuer || !meta.client) {
      return null
    }

    const secrets = decryptSecrets(this.vault, row.secrets_enc)
    const oauthFetch = this.createGuardedFetch(row.url, OAUTH_HTTP_TIMEOUT_MS)

    let metadata = meta.metadata
    if (!metadata?.token_endpoint) {
      metadata = await this.fetchExactIssuerMetadata(issuer, oauthFetch)
    }

    const clientInformation: OAuthClientInformationMixed = {
      client_id: meta.client.client_id,
      ...(secrets.oauthClientSecret ? { client_secret: secrets.oauthClientSecret } : {}),
      ...(meta.client.token_endpoint_auth_method
        ? { token_endpoint_auth_method: meta.client.token_endpoint_auth_method }
        : {}),
    }

    let refreshed: OAuthTokens
    let validatedRefreshed: { accessToken: string; tokenType?: string | undefined }
    try {
      refreshed = await refreshAuthorization(issuer, {
        metadata,
        clientInformation,
        refreshToken: tokens.refreshToken,
        ...(meta.resource ? { resource: meta.resource } : {}),
        fetchFn: oauthFetch,
      })
      validatedRefreshed = validateOAuthTokenFields(refreshed)
    } catch (err) {
      if (err instanceof InvalidClientError || err instanceof UnauthorizedClientError) {
        await this.handleTerminalRefreshLoss(serverId, startGrantVersion, 'client', redactOAuthError(err, secrets, tokens))
        return null
      }
      if (err instanceof InvalidGrantError) {
        await this.handleTerminalRefreshLoss(serverId, startGrantVersion, 'grant', redactOAuthError(err, secrets, tokens))
        return null
      }
      if (err instanceof McpSsrfError) {
        throw new ProtocolError('E_VALIDATION', err.message, { ssrfCode: err.code })
      }
      if (err instanceof ProtocolError) {
        throw err
      }
      // Transient 5xx / network error: preserve existing tokens!
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `OAuth token refresh failed: ${redactOAuthError(err, secrets, tokens)}`)
    }

    const now = this.now()
    const nextTokens: McpDecryptedOAuthTokens = {
      accessToken: validatedRefreshed.accessToken,
      refreshToken: refreshed.refresh_token ?? tokens.refreshToken,
      ...(refreshed.id_token ? { idToken: refreshed.id_token } : tokens.idToken ? { idToken: tokens.idToken } : {}),
      ...(validatedRefreshed.tokenType ? { tokenType: validatedRefreshed.tokenType } : tokens.tokenType ? { tokenType: tokens.tokenType } : {}),
      ...(typeof refreshed.expires_in === 'number' && Number.isFinite(refreshed.expires_in)
        ? { expiresAt: now + refreshed.expires_in * 1000 }
        : {}),
      ...(refreshed.scope ? { scope: refreshed.scope } : tokens.scope ? { scope: tokens.scope } : {}),
    }
    const nextTokensEnc = encryptOAuthTokens(this.vault, nextTokens)

    let committed = false
    let prevAuthStatus: McpAuthStatus = row.auth_status

    await this.db.tx(async (tx) => {
      const srv = (
        await tx.query<{ id: string; transport: McpTransport; url: string | null; command: string | null; auth_type: McpAuthType; auth_status: McpAuthStatus }>(
          `SELECT id, transport, url, command, auth_type, auth_status FROM mcp_servers WHERE id = $1 FOR UPDATE`,
          [serverId],
        )
      ).rows[0]
      const cred = (
        await tx.query<{ grant_version: number }>(
          `SELECT grant_version FROM mcp_server_credentials WHERE server_id = $1 FOR UPDATE`,
          [serverId],
        )
      ).rows[0]

      if (
        !srv ||
        !cred ||
        cred.grant_version !== startGrantVersion ||
        srv.auth_type !== 'oauth2' ||
        hasDestinationChanged(
          { transport: row.transport, url: row.url, command: row.command },
          { transport: srv.transport, url: srv.url, command: srv.command },
        )
      ) {
        return
      }

      prevAuthStatus = srv.auth_status

      // IMPORTANT: Silent refresh NEVER bumps grant_version and NEVER calls onSyncNeeded.
      await tx.query(
        `UPDATE mcp_server_credentials
         SET oauth_tokens_enc = $2,
             updated_at = $3
         WHERE server_id = $1`,
        [serverId, nextTokensEnc, now],
      )
      await tx.query(
        `UPDATE mcp_servers SET auth_status = 'authorized', last_error = NULL, updated_at = $2 WHERE id = $1`,
        [serverId, now],
      )
      committed = true
    })

    if (!committed) {
      // Grant was signed out, deleted, or modified mid-refresh: revoke newly minted tokens cleanly.
      void this.revokeTokensBestEffort({
        serverId,
        serverUrl: row.url,
        secrets,
        oauthTokens: nextTokens,
        oauthMeta: row.oauth_meta_json ?? {},
      })
      return null
    }

    if (prevAuthStatus !== 'authorized') {
      this.emitChange(serverId, 'auth_changed')
    }
    return nextTokens
  }

  private async handleTerminalRefreshLoss(
    serverId: string,
    expectedGrantVersion: number,
    lossKind: 'grant' | 'client',
    errMessage: string,
  ): Promise<void> {
    const now = this.now()
    let changed = false

    await this.db.tx(async (tx) => {
      const cred = (
        await tx.query<{ grant_version: number; secrets_enc: string | null; oauth_meta_json: Record<string, unknown> | null }>(
          `SELECT grant_version, secrets_enc, oauth_meta_json FROM mcp_server_credentials WHERE server_id = $1 FOR UPDATE`,
          [serverId],
        )
      ).rows[0]
      if (!cred || cred.grant_version !== expectedGrantVersion) return

      let nextSecretsEnc = cred.secrets_enc
      let nextMeta = cred.oauth_meta_json ?? {}
      if (lossKind === 'client') {
        const secrets = decryptSecrets(this.vault, cred.secrets_enc)
        delete secrets.oauthClientSecret
        nextSecretsEnc = encryptSecrets(this.vault, secrets)
        const copy = { ...nextMeta }
        delete copy['client']
        nextMeta = copy
      }

      await tx.query(
        `UPDATE mcp_server_credentials
         SET oauth_tokens_enc = NULL,
             secrets_enc = $2,
             oauth_meta_json = $3::jsonb,
             grant_version = grant_version + 1,
             updated_at = $4
         WHERE server_id = $1`,
        [serverId, nextSecretsEnc, JSON.stringify(nextMeta), now],
      )
      await tx.query(
        `UPDATE mcp_servers
         SET auth_status = 'needs_reauth', last_error = $2, updated_at = $3
         WHERE id = $1`,
        [serverId, errMessage, now],
      )
      changed = true
    })

    if (changed) {
      this.emitChange(serverId, 'auth_changed')
      await this.notifySyncForServer(serverId)
    }
  }

  /**
   * Obtain a usable OAuth access token, performing single-flight proactive refresh when within `60s` of expiry.
   * Returns `null` if no usable token exists (signed_out, needs_reauth, or expired without refresh token).
   */
  async getUsableAccessToken(
    serverId: string,
    opts: { signal?: AbortSignal | undefined } = {},
  ): Promise<McpDecryptedOAuthTokens | null> {
    const row = await this.loadServerRow(serverId)
    if (row.auth_type !== 'oauth2') return null
    const tokens = decryptOAuthTokens(this.vault, row.oauth_tokens_enc)
    if (!tokens.accessToken) {
      if (tokens.refreshToken) {
        await waitForAbortable(this.refreshShared(serverId, undefined), opts.signal)
        const reloaded = await this.loadServerRow(serverId)
        const fresh = decryptOAuthTokens(this.vault, reloaded.oauth_tokens_enc)
        return fresh.accessToken ? fresh : null
      }
      return null
    }

    const now = this.now()
    if (tokens.expiresAt !== undefined && tokens.expiresAt - OAUTH_REFRESH_MARGIN_MS <= now) {
      if (!tokens.refreshToken) {
        if (tokens.expiresAt <= now) {
          if (row.auth_status !== 'expired') {
            await this.db.query(
              `UPDATE mcp_servers SET auth_status = 'expired', updated_at = $2 WHERE id = $1`,
              [serverId, now],
            )
            this.emitChange(serverId, 'auth_changed')
          }
          return null
        }
        return tokens
      }

      await waitForAbortable(this.refreshShared(serverId, tokens.accessToken), opts.signal)
      const reloaded = await this.loadServerRow(serverId)
      const fresh = decryptOAuthTokens(this.vault, reloaded.oauth_tokens_enc)
      if (!fresh.accessToken) return null
      if (fresh.expiresAt !== undefined && fresh.expiresAt <= this.now()) return null
      return fresh
    }

    return tokens
  }

  /**
   * Reactive single-flight refresh after an upstream HTTP 401.
   * If a concurrent caller already rotated the token, returns the fresh token without hitting the AS again.
   */
  async refreshOnUnauthorized(
    serverId: string,
    rejectedAccessToken: string,
    signal?: AbortSignal,
  ): Promise<McpDecryptedOAuthTokens | null> {
    const row = await this.loadServerRow(serverId)
    if (row.auth_type !== 'oauth2') return null
    const current = decryptOAuthTokens(this.vault, row.oauth_tokens_enc)
    if (current.accessToken && current.accessToken !== rejectedAccessToken) {
      return current
    }
    if (!current.refreshToken) {
      await this.handleTerminalRefreshLoss(
        serverId,
        row.grant_version,
        'grant',
        'Upstream rejected access token and no refresh token is available',
      )
      return null
    }

    const first = this.joinOrStartRefresh(serverId, rejectedAccessToken)
    await waitForAbortable(first.promise, signal)
    let reloaded = await this.loadServerRow(serverId)
    let fresh = decryptOAuthTokens(this.vault, reloaded.oauth_tokens_enc)
    if (fresh.accessToken && fresh.accessToken !== rejectedAccessToken) {
      return fresh
    }
    // If we piggybacked on an older in-flight refresh (e.g. from a superseded grant_version) that
    // aborted without touching the current grant, run one fresh refresh for rejectedAccessToken.
    if (first.joined && fresh.accessToken === rejectedAccessToken && fresh.refreshToken) {
      await waitForAbortable(this.refreshShared(serverId, rejectedAccessToken), signal)
      reloaded = await this.loadServerRow(serverId)
      fresh = decryptOAuthTokens(this.vault, reloaded.oauth_tokens_enc)
      if (fresh.accessToken && fresh.accessToken !== rejectedAccessToken) {
        return fresh
      }
    }
    return null
  }

  async signOut(serverId: string): Promise<{ ok: boolean; serverId: string; authStatus: McpAuthStatus }> {
    const now = this.now()
    let snapshot: McpRevocationSnapshot | undefined

    await this.db.tx(async (tx) => {
      const srv = (
        await tx.query<{ id: string; url: string | null; auth_type: McpAuthType }>(
          `SELECT id, url, auth_type FROM mcp_servers WHERE id = $1 FOR UPDATE`,
          [serverId],
        )
      ).rows[0]
      if (!srv) {
        throw new ProtocolError('E_NOT_FOUND', 'MCP server not found', { serverId })
      }
      const cred = (
        await tx.query<{ secrets_enc: string | null; oauth_tokens_enc: string | null; oauth_meta_json: Record<string, unknown> | null }>(
          `SELECT secrets_enc, oauth_tokens_enc, oauth_meta_json FROM mcp_server_credentials WHERE server_id = $1 FOR UPDATE`,
          [serverId],
        )
      ).rows[0]

      if (cred?.oauth_tokens_enc) {
        const oauthTokens = decryptOAuthTokens(this.vault, cred.oauth_tokens_enc)
        if (oauthTokens.accessToken || oauthTokens.refreshToken) {
          snapshot = {
            serverId,
            serverUrl: srv.url,
            secrets: decryptSecrets(this.vault, cred.secrets_enc),
            oauthTokens,
            oauthMeta: cred.oauth_meta_json ?? {},
          }
        }
      }

      await tx.query(
        `UPDATE mcp_oauth_attempts
         SET status = 'expired', error = 'signed_out', completed_at = $2
         WHERE server_id = $1 AND status = 'pending'`,
        [serverId, now],
      )

      await tx.query(
        `INSERT INTO mcp_server_credentials (
           server_id, secrets_enc, oauth_tokens_enc, oauth_meta_json, grant_version, updated_at
         ) VALUES ($1, NULL, NULL, '{}'::jsonb, 1, $2)
         ON CONFLICT (server_id) DO UPDATE SET
           oauth_tokens_enc = NULL,
           grant_version = mcp_server_credentials.grant_version + 1,
           updated_at = EXCLUDED.updated_at`,
        [serverId, now],
      )

      await tx.query(
        `UPDATE mcp_servers SET auth_status = 'signed_out', last_error = NULL, updated_at = $2 WHERE id = $1`,
        [serverId, now],
      )
    })

    if (snapshot) {
      await this.revokeTokensBestEffort(snapshot)
    }

    this.emitChange(serverId, 'auth_changed')
    await this.notifySyncForServer(serverId)

    return { ok: true, serverId, authStatus: 'signed_out' }
  }

  /** Best-effort RFC 7009 token revocation (5s timeout per call, refresh_token first then access_token). */
  async revokeTokensBestEffort(snapshot: McpRevocationSnapshot): Promise<void> {
    const meta = snapshot.oauthMeta as StoredOAuthMeta
    const endpoint = meta.metadata?.revocation_endpoint
    if (!endpoint || !snapshot.serverUrl || !meta.client?.client_id) return

    let revocationUrl: URL
    try {
      revocationUrl = new URL(endpoint)
      assertSecureMcpEndpoint(revocationUrl)
    } catch {
      return
    }

    const clientInfo: OAuthClientInformationMixed = {
      client_id: meta.client.client_id,
      ...(snapshot.secrets.oauthClientSecret ? { client_secret: snapshot.secrets.oauthClientSecret } : {}),
      ...(meta.client.token_endpoint_auth_method
        ? { token_endpoint_auth_method: meta.client.token_endpoint_auth_method }
        : {}),
    }

    const authMethod = selectRevocationAuthMethod(clientInfo, meta.metadata)
    const oauthFetch = this.createGuardedFetch(snapshot.serverUrl, OAUTH_REVOKE_TIMEOUT_MS)

    const revokeOne = async (token: string, hint: 'refresh_token' | 'access_token'): Promise<void> => {
      const headers = new Headers({
        'Content-Type': 'application/x-www-form-urlencoded',
      })
      const body = new URLSearchParams({
        token,
        token_type_hint: hint,
      })

      if (authMethod === 'client_secret_basic' && clientInfo.client_secret) {
        const creds = Buffer.from(`${clientInfo.client_id}:${clientInfo.client_secret}`).toString('base64')
        headers.set('Authorization', `Basic ${creds}`)
      } else if (authMethod === 'client_secret_post' && clientInfo.client_secret) {
        body.set('client_id', clientInfo.client_id)
        body.set('client_secret', clientInfo.client_secret)
      } else {
        body.set('client_id', clientInfo.client_id)
      }

      try {
        const res = await oauthFetch(revocationUrl.href, {
          method: 'POST',
          headers,
          body,
        })
        await res.body?.cancel().catch(() => undefined)
      } catch (err) {
        this.log.debug({ err: redactOAuthError(err, snapshot.secrets, snapshot.oauthTokens), serverId: snapshot.serverId, hint }, 'best-effort RFC 7009 revocation failed')
      }
    }

    if (snapshot.oauthTokens.refreshToken) {
      await revokeOne(snapshot.oauthTokens.refreshToken, 'refresh_token')
    }
    if (snapshot.oauthTokens.accessToken) {
      await revokeOne(snapshot.oauthTokens.accessToken, 'access_token')
    }
  }
}

export { createHash }
