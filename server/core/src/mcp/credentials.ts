/**
 * AES-256-GCM at-rest encryption, masked read projection, `keep: true` destination-change guard,
 * and clean wipe for MCP server credentials (`mcp_server_credentials` & `mcp_oauth_attempts`).
 */
import {
  ProtocolError,
  normalizeMcpUrlOrigin,
  type McpAuthConfig,
  type McpAuthStatus,
  type McpAuthType,
  type McpSecretRowInput,
  type McpSecretRowView,
  type McpServerCredentialsInput,
  type McpServerCredentialsView,
  type McpSingleSecretInput,
  type McpTransport,
} from '@anywhereai/protocol'
import type { PoolClient } from 'pg'
import type { SecretVault } from '../sources/secrets.ts'

export interface McpDecryptedSecrets {
  apiKey?: string | undefined
  bearerToken?: string | undefined
  headers?: Record<string, string> | undefined
  env?: Record<string, string> | undefined
  oauthClientSecret?: string | undefined
}

export interface McpDecryptedOAuthTokens {
  accessToken?: string | undefined
  refreshToken?: string | undefined
  idToken?: string | undefined
  tokenType?: string | undefined
  expiresAt?: number | undefined
  scope?: string | undefined
}

export interface McpDestinationShape {
  transport: McpTransport
  url: string | null | undefined
  command: string | null | undefined
}

function cleanStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v
      count++
    }
  }
  return count > 0 ? out : undefined
}

export function encryptSecrets(vault: SecretVault, secrets: McpDecryptedSecrets): string | null {
  const payload: Record<string, unknown> = {}
  if (secrets.apiKey !== undefined && secrets.apiKey.length > 0) payload['apiKey'] = secrets.apiKey
  if (secrets.bearerToken !== undefined && secrets.bearerToken.length > 0) payload['bearerToken'] = secrets.bearerToken
  if (secrets.headers && Object.keys(secrets.headers).length > 0) payload['headers'] = secrets.headers
  if (secrets.env && Object.keys(secrets.env).length > 0) payload['env'] = secrets.env
  if (secrets.oauthClientSecret !== undefined && secrets.oauthClientSecret.length > 0) {
    payload['oauthClientSecret'] = secrets.oauthClientSecret
  }
  if (Object.keys(payload).length === 0) return null
  return vault.encryptJson(payload)
}

export function decryptSecrets(vault: SecretVault, ciphertext: string | null | undefined): McpDecryptedSecrets {
  if (!ciphertext) return {}
  let parsed: Record<string, unknown>
  try {
    parsed = vault.decryptJson(ciphertext)
  } catch {
    throw new ProtocolError('E_INTERNAL', 'failed to decrypt MCP server credentials')
  }
  return {
    ...(typeof parsed['apiKey'] === 'string' ? { apiKey: parsed['apiKey'] } : {}),
    ...(typeof parsed['bearerToken'] === 'string' ? { bearerToken: parsed['bearerToken'] } : {}),
    ...(cleanStringRecord(parsed['headers']) ? { headers: cleanStringRecord(parsed['headers']) } : {}),
    ...(cleanStringRecord(parsed['env']) ? { env: cleanStringRecord(parsed['env']) } : {}),
    ...(typeof parsed['oauthClientSecret'] === 'string' ? { oauthClientSecret: parsed['oauthClientSecret'] } : {}),
  }
}

export function encryptOAuthTokens(vault: SecretVault, tokens: McpDecryptedOAuthTokens): string | null {
  const payload: Record<string, unknown> = {}
  if (tokens.accessToken !== undefined && tokens.accessToken.length > 0) payload['accessToken'] = tokens.accessToken
  if (tokens.refreshToken !== undefined && tokens.refreshToken.length > 0) payload['refreshToken'] = tokens.refreshToken
  if (tokens.idToken !== undefined && tokens.idToken.length > 0) payload['idToken'] = tokens.idToken
  if (tokens.tokenType !== undefined && tokens.tokenType.length > 0) payload['tokenType'] = tokens.tokenType
  if (typeof tokens.expiresAt === 'number' && Number.isFinite(tokens.expiresAt)) payload['expiresAt'] = tokens.expiresAt
  if (tokens.scope !== undefined && tokens.scope.length > 0) payload['scope'] = tokens.scope
  if (Object.keys(payload).length === 0) return null
  return vault.encryptJson(payload)
}

export function decryptOAuthTokens(vault: SecretVault, ciphertext: string | null | undefined): McpDecryptedOAuthTokens {
  if (!ciphertext) return {}
  let parsed: Record<string, unknown>
  try {
    parsed = vault.decryptJson(ciphertext)
  } catch {
    throw new ProtocolError('E_INTERNAL', 'failed to decrypt MCP OAuth tokens')
  }
  return {
    ...(typeof parsed['accessToken'] === 'string' ? { accessToken: parsed['accessToken'] } : {}),
    ...(typeof parsed['refreshToken'] === 'string' ? { refreshToken: parsed['refreshToken'] } : {}),
    ...(typeof parsed['idToken'] === 'string' ? { idToken: parsed['idToken'] } : {}),
    ...(typeof parsed['tokenType'] === 'string' ? { tokenType: parsed['tokenType'] } : {}),
    ...(typeof parsed['expiresAt'] === 'number' ? { expiresAt: parsed['expiresAt'] } : {}),
    ...(typeof parsed['scope'] === 'string' ? { scope: parsed['scope'] } : {}),
  }
}

export function projectMaskedSecrets(
  secrets: McpDecryptedSecrets,
  oauthTokens: McpDecryptedOAuthTokens = {},
): McpServerCredentialsView {
  const headers: McpSecretRowView[] = Object.keys(secrets.headers ?? {})
    .sort((a, b) => a.localeCompare(b))
    .map((key) => ({ key, configured: true }))
  const env: McpSecretRowView[] = Object.keys(secrets.env ?? {})
    .sort((a, b) => a.localeCompare(b))
    .map((key) => ({ key, configured: true }))

  return {
    hasApiKey: typeof secrets.apiKey === 'string' && secrets.apiKey.length > 0,
    hasBearerToken: typeof secrets.bearerToken === 'string' && secrets.bearerToken.length > 0,
    headers,
    env,
    hasClientSecret: typeof secrets.oauthClientSecret === 'string' && secrets.oauthClientSecret.length > 0,
    hasAccessToken: typeof oauthTokens.accessToken === 'string' && oauthTokens.accessToken.length > 0,
    hasRefreshToken: typeof oauthTokens.refreshToken === 'string' && oauthTokens.refreshToken.length > 0,
  }
}

export function hasDestinationChanged(prev: McpDestinationShape, next: McpDestinationShape): boolean {
  if (prev.transport !== next.transport) return true
  if (next.transport === 'stdio') {
    return (prev.command ?? '') !== (next.command ?? '')
  }
  if (!prev.url || !next.url) return true
  return normalizeMcpUrlOrigin(prev.url) !== normalizeMcpUrlOrigin(next.url)
}

const HEADER_SECRET_FIELDS = new Set(['apiKey', 'bearerToken'])
const SAFE_AUTH_SCHEME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/

function assertSafeHeaderSecretValue(field: string, value: string): void {
  if (HEADER_SECRET_FIELDS.has(field) && /[\r\n\0]/.test(value)) {
    throw new ProtocolError('E_VALIDATION', `${field} value must not contain CR, LF, or NUL`, { field })
  }
}

function resolveSingleSecretOnCreate(input: McpSingleSecretInput | undefined, field: string): string | undefined {
  if (!input) return undefined
  if (input.keep === true) {
    throw new ProtocolError('E_VALIDATION', `keep: true is not allowed on create for ${field}`, { field })
  }
  if (input.value === undefined || input.value.length === 0) {
    throw new ProtocolError('E_VALIDATION', `${field} value must not be empty`, { field })
  }
  assertSafeHeaderSecretValue(field, input.value)
  return input.value
}

function resolveRowsOnCreate(
  rows: McpSecretRowInput[] | undefined,
  field: 'headers' | 'env',
): Record<string, string> | undefined {
  if (!rows || rows.length === 0) return undefined
  const out: Record<string, string> = {}
  for (const row of rows) {
    if (row.keep === true) {
      throw new ProtocolError('E_VALIDATION', `keep: true is not allowed on create for ${field}.${row.key}`, {
        field,
        key: row.key,
      })
    }
    if (row.value === undefined || (field === 'headers' && row.value.length === 0)) {
      throw new ProtocolError('E_VALIDATION', `${field}.${row.key} value must not be empty`, {
        field,
        key: row.key,
      })
    }
    out[row.key] = row.value
  }
  return out
}

function resolveSingleSecretOnPatch(
  existingValue: string | undefined,
  input: McpSingleSecretInput | undefined,
  destinationChanged: boolean,
  field: string,
): string | undefined {
  if (input === undefined) {
    return destinationChanged ? undefined : existingValue
  }
  if (input.keep === true) {
    if (destinationChanged) {
      throw new ProtocolError(
        'E_CONFLICT',
        'cannot keep existing credentials after changing server URL origin, transport, or command',
        { reason: 'destination_changed', field },
      )
    }
    if (existingValue === undefined || existingValue.length === 0) {
      throw new ProtocolError('E_CONFLICT', `cannot keep ${field}: no saved value exists`, {
        reason: 'saved_value_missing',
        field,
      })
    }
    return existingValue
  }
  if (input.value === undefined || input.value.length === 0) {
    throw new ProtocolError('E_VALIDATION', `${field} value must not be empty`, { field })
  }
  assertSafeHeaderSecretValue(field, input.value)
  return input.value
}

function resolveRowsOnPatch(
  existingMap: Record<string, string> | undefined,
  rows: McpSecretRowInput[] | undefined,
  destinationChanged: boolean,
  field: 'headers' | 'env',
): Record<string, string> | undefined {
  if (rows === undefined) {
    return destinationChanged ? undefined : existingMap
  }
  if (rows.length === 0) return undefined
  const out: Record<string, string> = {}
  for (const row of rows) {
    if (row.keep === true) {
      if (destinationChanged) {
        throw new ProtocolError(
          'E_CONFLICT',
          'cannot keep existing credentials after changing server URL origin, transport, or command',
          { reason: 'destination_changed', field, key: row.key },
        )
      }
      let saved = existingMap?.[row.key]
      if (saved === undefined && field === 'headers' && existingMap) {
        const lower = row.key.toLowerCase()
        const matchKey = Object.keys(existingMap).find((k) => k.toLowerCase() === lower)
        if (matchKey !== undefined) saved = existingMap[matchKey]
      }
      if (saved === undefined) {
        throw new ProtocolError('E_CONFLICT', `cannot keep ${field}.${row.key}: no saved value exists`, {
          reason: 'saved_value_missing',
          field,
          key: row.key,
        })
      }
      out[row.key] = saved
    } else {
      if (row.value === undefined || (field === 'headers' && row.value.length === 0)) {
        throw new ProtocolError('E_VALIDATION', `${field}.${row.key} value must not be empty`, {
          field,
          key: row.key,
        })
      }
      out[row.key] = row.value
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function assertAuthTypeCredentialCompatibility(
  transport: McpTransport,
  authType: McpAuthType,
  input: McpServerCredentialsInput | undefined,
): void {
  if (!input) return
  if (transport !== 'stdio' && input.env && input.env.length > 0) {
    throw new ProtocolError('E_VALIDATION', 'env credentials are only valid for stdio transport')
  }
  if (transport === 'stdio' && (input.apiKey || input.bearerToken || (input.headers && input.headers.length > 0) || input.oauthClientSecret)) {
    throw new ProtocolError('E_VALIDATION', 'HTTP auth credentials are not valid for stdio transport')
  }
  if (authType === 'oauth2' && (input.apiKey || input.bearerToken || (input.headers && input.headers.length > 0))) {
    throw new ProtocolError('E_VALIDATION', 'static HTTP credentials cannot be combined with oauth2 authType')
  }
  if (authType !== 'api_key' && input.apiKey) {
    throw new ProtocolError('E_VALIDATION', `apiKey credential requires authType "api_key"`)
  }
  if (authType !== 'bearer' && input.bearerToken) {
    throw new ProtocolError('E_VALIDATION', `bearerToken credential requires authType "bearer"`)
  }
  if (authType !== 'headers' && input.headers && input.headers.length > 0) {
    throw new ProtocolError('E_VALIDATION', `headers credentials require authType "headers"`)
  }
  if (authType !== 'oauth2' && input.oauthClientSecret) {
    throw new ProtocolError('E_VALIDATION', `oauthClientSecret requires authType "oauth2"`)
  }
}

export function mergeCredentialsForCreate(
  transport: McpTransport,
  authType: McpAuthType,
  input: McpServerCredentialsInput | undefined,
): McpDecryptedSecrets {
  assertAuthTypeCredentialCompatibility(transport, authType, input)
  if (!input) return {}
  const out: McpDecryptedSecrets = {}
  const apiKey = resolveSingleSecretOnCreate(input.apiKey, 'apiKey')
  if (apiKey !== undefined) out.apiKey = apiKey
  const bearerToken = resolveSingleSecretOnCreate(input.bearerToken, 'bearerToken')
  if (bearerToken !== undefined) out.bearerToken = bearerToken
  const headers = resolveRowsOnCreate(input.headers, 'headers')
  if (headers !== undefined) out.headers = headers
  const env = resolveRowsOnCreate(input.env, 'env')
  if (env !== undefined) out.env = env
  const oauthClientSecret = resolveSingleSecretOnCreate(input.oauthClientSecret, 'oauthClientSecret')
  if (oauthClientSecret !== undefined) out.oauthClientSecret = oauthClientSecret
  return out
}

export function mergeCredentialsForPatch(opts: {
  prevDestination: McpDestinationShape
  nextDestination: McpDestinationShape
  prevAuthType: McpAuthType
  nextAuthType: McpAuthType
  existing: McpDecryptedSecrets
  input: McpServerCredentialsInput | undefined
}): { secrets: McpDecryptedSecrets; destinationChanged: boolean; clearOAuthTokens: boolean } {
  assertAuthTypeCredentialCompatibility(opts.nextDestination.transport, opts.nextAuthType, opts.input)
  const destinationChanged = hasDestinationChanged(opts.prevDestination, opts.nextDestination)
  const input = opts.input ?? {}
  const out: McpDecryptedSecrets = {}

  // Check keep: true explicitly against destinationChanged even for fields whose authType changed,
  // before filtering by nextAuthType so caller gets a clear 409 destination_changed error.
  const nextApiKey = resolveSingleSecretOnPatch(opts.existing.apiKey, input.apiKey, destinationChanged, 'apiKey')
  const nextBearer = resolveSingleSecretOnPatch(opts.existing.bearerToken, input.bearerToken, destinationChanged, 'bearerToken')
  const nextHeaders = resolveRowsOnPatch(opts.existing.headers, input.headers, destinationChanged, 'headers')
  const nextEnv = resolveRowsOnPatch(opts.existing.env, input.env, destinationChanged, 'env')
  const nextClientSecret = resolveSingleSecretOnPatch(
    opts.existing.oauthClientSecret,
    input.oauthClientSecret,
    destinationChanged,
    'oauthClientSecret',
  )

  if (opts.nextDestination.transport === 'stdio') {
    if (nextEnv !== undefined) out.env = nextEnv
  } else {
    if (opts.nextAuthType === 'api_key' && nextApiKey !== undefined) out.apiKey = nextApiKey
    if (opts.nextAuthType === 'bearer' && nextBearer !== undefined) out.bearerToken = nextBearer
    if (opts.nextAuthType === 'headers' && nextHeaders !== undefined) out.headers = nextHeaders
    if (opts.nextAuthType === 'oauth2' && nextClientSecret !== undefined) out.oauthClientSecret = nextClientSecret
  }

  const clearOAuthTokens =
    destinationChanged ||
    (opts.prevAuthType === 'oauth2' && opts.nextAuthType !== 'oauth2')

  return { secrets: out, destinationChanged, clearOAuthTokens }
}

export function deriveInitialAuthStatus(
  authType: McpAuthType,
  secrets: McpDecryptedSecrets,
  oauthTokens: McpDecryptedOAuthTokens = {},
): McpAuthStatus {
  switch (authType) {
    case 'none':
      return 'authorized'
    case 'api_key':
      return secrets.apiKey ? 'authorized' : 'unconfigured'
    case 'bearer':
      return secrets.bearerToken ? 'authorized' : 'unconfigured'
    case 'headers':
      return secrets.headers && Object.keys(secrets.headers).length > 0 ? 'authorized' : 'unconfigured'
    case 'oauth2':
      if (oauthTokens.accessToken) return 'authorized'
      return 'signed_out'
  }
}

export function buildEffectiveAuthHeaders(
  authType: McpAuthType,
  authConfig: McpAuthConfig,
  secrets: McpDecryptedSecrets,
  oauthTokens: McpDecryptedOAuthTokens = {},
): Record<string, string> {
  switch (authType) {
    case 'none':
      return {}
    case 'api_key': {
      if (!secrets.apiKey) return {}
      const headerName = authConfig.apiKeyHeader ?? 'X-API-Key'
      const prefix = authConfig.apiKeyPrefix ?? ''
      return { [headerName]: `${prefix}${secrets.apiKey}` }
    }
    case 'bearer': {
      if (!secrets.bearerToken) return {}
      return { Authorization: `Bearer ${secrets.bearerToken}` }
    }
    case 'headers':
      return { ...(secrets.headers ?? {}) }
    case 'oauth2': {
      if (!oauthTokens.accessToken || /[\r\n\0]/.test(oauthTokens.accessToken)) return {}
      const rawScheme = oauthTokens.tokenType?.trim()
      const scheme =
        rawScheme && SAFE_AUTH_SCHEME_RE.test(rawScheme)
          ? rawScheme.toLowerCase() === 'bearer'
            ? 'Bearer'
            : rawScheme
          : 'Bearer'
      return { Authorization: `${scheme} ${oauthTokens.accessToken}` }
    }
  }
}

export async function wipeCredentials(client: PoolClient, serverId: string): Promise<void> {
  await client.query(`DELETE FROM mcp_oauth_attempts WHERE server_id = $1`, [serverId])
  await client.query(`DELETE FROM mcp_server_credentials WHERE server_id = $1`, [serverId])
}
