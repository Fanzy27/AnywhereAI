/**
 * Unified OAuth2 popup authorization engine + encrypted OAuth app credential store.
 *
 * Supported popup login providers:
 * - `google`    -> Gmail REST API (`gmail.readonly`, read-only, offline refresh_token, PKCE)
 * - `microsoft` -> Outlook / Microsoft 365 Graph API (`Mail.Read offline_access`, read-only, PKCE)
 * - `slack`     -> Slack OAuth v2 (`user_scope` read-only channels/groups/im/mpim/users, optional rotation)
 * - `feishu`    -> Feishu Open Platform OAuth2 (`offline_access im:chat:readonly im:message:readonly`, PKCE)
 * - `lark`      -> Lark International OAuth2 (`offline_access im:chat:readonly im:message:readonly`, PKCE)
 * - `discord`   -> Discord Official Bot Server Install OAuth2 (`scope=bot`, guild selection without copying Bot Token)
 *
 * Security invariants:
 * - High-entropy single-use `state` prevents CSRF and replay.
 * - PKCE S256 is used wherever supported (Google, Microsoft, Feishu, Lark).
 * - Raw OAuth tokens (`access_token`, `refresh_token`, `botToken`) NEVER leave the server:
 *   new sources receive a short-lived opaque `claimToken`; re-auth writes directly to the encrypted DB row.
 * - OAuth app client secrets are encrypted at rest via SecretVault (AES-256-GCM) and never returned to clients.
 */
import { createHash, randomBytes } from 'node:crypto'
import { ProtocolError } from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { SecretVault } from '../kernel/secrets.ts'
import type { SourceProviderType, SourceSubject } from './types.ts'
import { fetchSignal, parseRetryAfterMs, safeErrMsg, str } from './connectors/types.ts'

export const OAUTH_PROVIDERS = ['google', 'microsoft', 'slack', 'feishu', 'lark', 'discord'] as const
export type OAuthProviderId = (typeof OAUTH_PROVIDERS)[number]

export function isOAuthProviderId(v: string): v is OAuthProviderId {
  return (OAUTH_PROVIDERS as readonly string[]).includes(v)
}

export interface OAuthProviderSpec {
  id: OAuthProviderId
  sourceKind: 'email' | 'outlook' | 'slack' | 'feishu' | 'discord'
  sourceProvider: SourceProviderType
  labelZh: string
  labelEn: string
  authorizeUrl: string
  tokenUrl: string
  userinfoUrl?: string
  scopes: string[]
  usePkce: boolean
  needsBotToken?: boolean
  consoleUrl: string
  setupHintZh: string
  setupHintEn: string
}

export const OAUTH_SPECS: Record<OAuthProviderId, OAuthProviderSpec> = {
  google: {
    id: 'google',
    sourceKind: 'email',
    sourceProvider: 'gmail_oauth',
    labelZh: 'Gmail (Google 账号)',
    labelEn: 'Gmail (Google Account)',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userinfoUrl: 'https://www.googleapis.com/oauth2/v2/userinfo',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'openid', 'email'],
    usePkce: true,
    consoleUrl: 'https://console.cloud.google.com/apis/credentials',
    setupHintZh: '三步：①在 Google Cloud Console 启用 Gmail API；②配置 OAuth 同意屏幕（若处于测试状态，务必在「测试用户」添加你的 Gmail 地址）；③创建「Web 应用」OAuth 客户端 ID，并将下方回调地址添加到「已获授权的重定向 URI」。',
    setupHintEn: 'Three steps: ① enable the Gmail API; ② configure OAuth Consent Screen (if in Testing mode, add your Gmail under Test users); ③ create a Web application OAuth Client ID and add the Redirect URI below.',
  },
  microsoft: {
    id: 'microsoft',
    sourceKind: 'outlook',
    sourceProvider: 'outlook_oauth',
    labelZh: 'Outlook / Microsoft 365',
    labelEn: 'Outlook / Microsoft 365',
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    userinfoUrl: 'https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName',
    scopes: ['offline_access', 'openid', 'email', 'User.Read', 'Mail.Read'],
    usePkce: true,
    consoleUrl: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
    setupHintZh: '在 Microsoft Entra 应用注册新建应用：受支持的账户类型选「任何组织目录和个人 Microsoft 账户」，重定向 URI 平台选「Web」并填入下方回调地址，然后在「证书和密码」新建客户端密码并复制「值」（不是机密 ID）。',
    setupHintEn: 'In Microsoft Entra App registrations: choose "Accounts in any organizational directory and personal Microsoft accounts", add the Redirect URI below as platform Web, and copy the Client Secret Value (not Secret ID).',
  },
  slack: {
    id: 'slack',
    sourceKind: 'slack',
    sourceProvider: 'slack_oauth',
    labelZh: 'Slack',
    labelEn: 'Slack',
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    scopes: [
      'channels:read',
      'channels:history',
      'groups:read',
      'groups:history',
      'im:read',
      'im:history',
      'mpim:read',
      'mpim:history',
      'users:read',
    ],
    usePkce: false,
    consoleUrl: 'https://api.slack.com/apps',
    setupHintZh: '在 Slack App → OAuth & Permissions 添加下方 Redirect URL，并在「User Token Scopes」添加 channels:read、channels:history、groups:read、groups:history、im:read、im:history、mpim:read、mpim:history、users:read，再从 Basic Information 复制 Client ID 与 Client Secret。',
    setupHintEn: 'Under Slack App → OAuth & Permissions, add the Redirect URL below and grant User Token Scopes (channels/groups/im/mpim read & history, users:read), then copy Client ID & Client Secret from Basic Information.',
  },
  feishu: {
    id: 'feishu',
    sourceKind: 'feishu',
    sourceProvider: 'feishu_oauth',
    labelZh: '飞书（国内版）',
    labelEn: 'Feishu (China)',
    authorizeUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
    tokenUrl: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
    userinfoUrl: 'https://open.feishu.cn/open-apis/authen/v1/user_info',
    scopes: [
      'offline_access',
      'im:chat:readonly',
      'im:message:readonly',
      'im:message.group_msg:get_as_user',
    ],
    usePkce: true,
    consoleUrl: 'https://open.feishu.cn/app',
    setupHintZh: '三步：①在飞书开放平台 → 安全设置 添加下方重定向 URL；②权限管理 →「用户身份权限」开通 im:message:readonly 和「以用户身份获取群聊消息」(im:message.group_msg:get_as_user)；③创建版本并发布。发布后回 App 点「重新登录」重新授权，再点「立即同步」。',
    setupHintEn: 'Three steps: ① add the Redirect URL under Security Settings; ② under Permissions → user-identity scopes grant im:message:readonly and "read group messages as a user" (im:message.group_msg:get_as_user); ③ publish a new version. Then re-sign-in in the app and sync again.',
  },
  lark: {
    id: 'lark',
    sourceKind: 'feishu',
    sourceProvider: 'feishu_oauth',
    labelZh: 'Lark（国际版）',
    labelEn: 'Lark (International)',
    authorizeUrl: 'https://accounts.larksuite.com/open-apis/authen/v1/authorize',
    tokenUrl: 'https://open.larksuite.com/open-apis/authen/v2/oauth/token',
    userinfoUrl: 'https://open.larksuite.com/open-apis/authen/v1/user_info',
    scopes: [
      'offline_access',
      'im:chat:readonly',
      'im:message:readonly',
      'im:message.group_msg:get_as_user',
    ],
    usePkce: true,
    consoleUrl: 'https://open.larksuite.com/app',
    setupHintZh: '三步：①Security Settings 添加下方重定向 URL；②权限管理 →「用户身份权限」开通 im:message:readonly 和「以用户身份获取群聊消息」(im:message.group_msg:get_as_user)；③发布新版本。然后回 App 重新登录并点立即同步。',
    setupHintEn: 'Three steps: add the Redirect URL; grant im:message:readonly and im:message.group_msg:get_as_user under user-identity scopes; publish a new version. Then re-sign-in and sync.',
  },
  discord: {
    id: 'discord',
    sourceKind: 'discord',
    sourceProvider: 'discord_oauth',
    labelZh: 'Discord（一键授权服务器）',
    labelEn: 'Discord (Authorize Server)',
    authorizeUrl: 'https://discord.com/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    scopes: ['bot', 'identify'],
    usePkce: false,
    needsBotToken: true,
    consoleUrl: 'https://discord.com/developers/applications',
    setupHintZh: '在 Discord Developer Portal 创建应用：①在 Bot → Privileged Gateway Intents 开启「Message Content Intent」并复制 Bot Token；②在 OAuth2 → Redirects 添加下方回调地址，并复制 Client ID 与 Client Secret（填一次后所有服务器均可一键弹窗授权）。',
    setupHintEn: 'Create an app in Discord Developer Portal: ① under Bot → Privileged Gateway Intents enable Message Content Intent and copy Bot Token; ② under OAuth2 → Redirects add the Redirect URI below and copy Client ID & Client Secret.',
  },
}

export interface ResolvedOAuthAppConfig {
  provider: OAuthProviderId
  clientId: string
  clientSecret: string
  botToken?: string
  extraConfig: Record<string, unknown>
  source: 'db' | 'env'
}

export interface OAuthAppStatusView {
  provider: OAuthProviderId
  labelZh: string
  labelEn: string
  configured: boolean
  source: 'db' | 'env' | 'none'
  clientId: string | null
  hasClientSecret: boolean
  hasBotToken: boolean
  needsBotToken: boolean
  redirectUri: string
  consoleUrl: string
  setupHintZh: string
  setupHintEn: string
}

interface OAuthAppRow {
  provider: string
  client_id: string
  client_secret_enc: string | null
  extra_config: Record<string, unknown> | null
  extra_secret_enc: string | null
}

function envAppFor(provider: OAuthProviderId, cfg: Config): ResolvedOAuthAppConfig | null {
  switch (provider) {
    case 'google':
      if (!cfg.AA_OAUTH_GOOGLE_CLIENT_ID || !cfg.AA_OAUTH_GOOGLE_CLIENT_SECRET) return null
      return {
        provider,
        clientId: cfg.AA_OAUTH_GOOGLE_CLIENT_ID,
        clientSecret: cfg.AA_OAUTH_GOOGLE_CLIENT_SECRET,
        extraConfig: {},
        source: 'env',
      }
    case 'microsoft':
      if (!cfg.AA_OAUTH_MICROSOFT_CLIENT_ID || !cfg.AA_OAUTH_MICROSOFT_CLIENT_SECRET) return null
      return {
        provider,
        clientId: cfg.AA_OAUTH_MICROSOFT_CLIENT_ID,
        clientSecret: cfg.AA_OAUTH_MICROSOFT_CLIENT_SECRET,
        extraConfig: {},
        source: 'env',
      }
    case 'slack':
      if (!cfg.AA_OAUTH_SLACK_CLIENT_ID || !cfg.AA_OAUTH_SLACK_CLIENT_SECRET) return null
      return {
        provider,
        clientId: cfg.AA_OAUTH_SLACK_CLIENT_ID,
        clientSecret: cfg.AA_OAUTH_SLACK_CLIENT_SECRET,
        extraConfig: {},
        source: 'env',
      }
    case 'feishu':
      if (!cfg.AA_OAUTH_FEISHU_CLIENT_ID || !cfg.AA_OAUTH_FEISHU_CLIENT_SECRET) return null
      return {
        provider,
        clientId: cfg.AA_OAUTH_FEISHU_CLIENT_ID,
        clientSecret: cfg.AA_OAUTH_FEISHU_CLIENT_SECRET,
        extraConfig: {},
        source: 'env',
      }
    case 'lark':
      if (!cfg.AA_OAUTH_LARK_CLIENT_ID || !cfg.AA_OAUTH_LARK_CLIENT_SECRET) return null
      return {
        provider,
        clientId: cfg.AA_OAUTH_LARK_CLIENT_ID,
        clientSecret: cfg.AA_OAUTH_LARK_CLIENT_SECRET,
        extraConfig: {},
        source: 'env',
      }
    case 'discord':
      if (!cfg.AA_OAUTH_DISCORD_CLIENT_ID || !cfg.AA_OAUTH_DISCORD_CLIENT_SECRET || !cfg.AA_OAUTH_DISCORD_BOT_TOKEN) {
        return null
      }
      return {
        provider,
        clientId: cfg.AA_OAUTH_DISCORD_CLIENT_ID,
        clientSecret: cfg.AA_OAUTH_DISCORD_CLIENT_SECRET,
        botToken: cfg.AA_OAUTH_DISCORD_BOT_TOKEN,
        extraConfig: {},
        source: 'env',
      }
  }
}

export class OAuthAppConfigStore {
  private readonly db: Db
  private readonly cfg: Config
  private readonly vault: SecretVault

  constructor(db: Db, cfg: Config, vault: SecretVault) {
    this.db = db
    this.cfg = cfg
    this.vault = vault
  }

  redirectUri(provider: OAuthProviderId, origin: string): string {
    const base = (this.cfg.AA_PUBLIC_URL || origin).replace(/\/+$/, '')
    return `${base}/api/v1/sources/oauth/${provider}/callback`
  }

  async resolve(provider: OAuthProviderId): Promise<ResolvedOAuthAppConfig | null> {
    const res = await this.db.query<OAuthAppRow>(
      `SELECT provider, client_id, client_secret_enc, extra_config, extra_secret_enc
         FROM oauth_app_configs WHERE provider = $1`,
      [provider],
    )
    const row = res.rows[0]
    if (row && row.client_id) {
      const secretObj = this.vault.decryptJson(row.client_secret_enc)
      const extraSecretObj = this.vault.decryptJson(row.extra_secret_enc)
      const clientSecret = str(secretObj.clientSecret)
      const botToken = str(extraSecretObj.botToken) || undefined
      if (clientSecret && (!OAUTH_SPECS[provider].needsBotToken || botToken)) {
        return {
          provider,
          clientId: row.client_id,
          clientSecret,
          botToken,
          extraConfig: row.extra_config ?? {},
          source: 'db',
        }
      }
    }
    return envAppFor(provider, this.cfg)
  }

  async listStatuses(origin: string): Promise<OAuthAppStatusView[]> {
    const res = await this.db.query<OAuthAppRow>(
      `SELECT provider, client_id, client_secret_enc, extra_config, extra_secret_enc FROM oauth_app_configs`,
    )
    const byId = new Map<string, OAuthAppRow>(res.rows.map((r: OAuthAppRow) => [r.provider, r]))
    return OAUTH_PROVIDERS.map((id) => {
      const spec = OAUTH_SPECS[id]
      const row = byId.get(id)
      const env = envAppFor(id, this.cfg)
      const hasDbSecret = Boolean(row?.client_secret_enc)
      const hasDbBot = Boolean(row?.extra_secret_enc)
      const dbReady = Boolean(row?.client_id && hasDbSecret && (!spec.needsBotToken || hasDbBot))
      const source: 'db' | 'env' | 'none' = dbReady ? 'db' : env ? 'env' : 'none'
      const clientId = dbReady ? row!.client_id : env ? env.clientId : row?.client_id ?? null
      return {
        provider: id,
        labelZh: spec.labelZh,
        labelEn: spec.labelEn,
        configured: source !== 'none',
        source,
        clientId,
        hasClientSecret: source !== 'none' || hasDbSecret,
        hasBotToken: source === 'db' ? hasDbBot : Boolean(env?.botToken),
        needsBotToken: Boolean(spec.needsBotToken),
        redirectUri: this.redirectUri(id, origin),
        consoleUrl: spec.consoleUrl,
        setupHintZh: spec.setupHintZh,
        setupHintEn: spec.setupHintEn,
      }
    })
  }

  async save(
    provider: OAuthProviderId,
    input: {
      clientId: string
      clientSecret?: string
      botToken?: string
      extraConfig?: Record<string, unknown>
    },
  ): Promise<void> {
    const existingRes = await this.db.query<OAuthAppRow>(
      `SELECT provider, client_id, client_secret_enc, extra_config, extra_secret_enc
         FROM oauth_app_configs WHERE provider = $1`,
      [provider],
    )
    const existing = existingRes.rows[0]
    const clientSecretEnc = input.clientSecret?.trim()
      ? this.vault.encryptJson({ clientSecret: input.clientSecret.trim() })
      : existing?.client_secret_enc ?? null
    const extraSecretEnc = input.botToken?.trim()
      ? this.vault.encryptJson({ botToken: input.botToken.trim() })
      : existing?.extra_secret_enc ?? null
    const mergedExtra = {
      ...(existing?.extra_config ?? {}),
      ...(input.extraConfig ?? {}),
    }
    await this.db.query(
      `INSERT INTO oauth_app_configs (provider, client_id, client_secret_enc, extra_config, extra_secret_enc, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, now())
       ON CONFLICT (provider) DO UPDATE
       SET client_id = EXCLUDED.client_id,
           client_secret_enc = EXCLUDED.client_secret_enc,
           extra_config = EXCLUDED.extra_config,
           extra_secret_enc = EXCLUDED.extra_secret_enc,
           updated_at = now()`,
      [provider, input.clientId.trim(), clientSecretEnc, JSON.stringify(mergedExtra), extraSecretEnc],
    )
  }

  async remove(provider: OAuthProviderId): Promise<void> {
    await this.db.query(`DELETE FROM oauth_app_configs WHERE provider = $1`, [provider])
  }
}

// ── PKCE helpers ──────────────────────────────────────────────────────────────────────────────────
function createPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

// ── OAuth Token Refresh helper (used by Gmail, Outlook, Feishu, Slack cloud connectors) ───────────
export interface RefreshedOAuthToken {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
}

export async function refreshOAuthToken(opts: {
  provider: OAuthProviderId
  refreshToken: string
  clientId: string
  clientSecret: string
  tokenUrl?: string
  fetchFn?: typeof fetch
  signal?: AbortSignal
}): Promise<RefreshedOAuthToken> {
  const fetchFn = opts.fetchFn ?? fetch
  const spec = OAUTH_SPECS[opts.provider]
  const tokenUrl = (opts.tokenUrl || spec.tokenUrl).trim()

  if (opts.provider === 'feishu' || opts.provider === 'lark') {
    const res = await fetchFn(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: opts.clientId,
        client_secret: opts.clientSecret,
        refresh_token: opts.refreshToken,
      }),
      signal: fetchSignal(opts.signal, 15_000),
    })
    const data = (await res.json().catch(() => ({}))) as {
      code?: number
      access_token?: string
      refresh_token?: string
      expires_in?: number
      error?: string
      error_description?: string
    }
    if (!res.ok || (data.code !== undefined && data.code !== 0) || !data.access_token) {
      const code = data.error || String(data.code ?? res.status)
      const isTransient =
        res.status === 429 ||
        res.status >= 500 ||
        data.code === 99991400 ||
        data.error === 'temporarily_unavailable' ||
        data.error === 'server_error'
      if (isTransient) {
        const retryAfterMs = parseRetryAfterMs(res.headers)
        throw new ProtocolError(
          'E_CONNECTOR_UNAVAILABLE',
          `Feishu OAuth refresh temporarily unavailable (${code})`,
          retryAfterMs !== null ? { retryAfterMs } : undefined,
        )
      }
      throw new ProtocolError('E_CONNECTOR_AUTH', `Feishu OAuth refresh failed (${code})`)
    }
    return {
      accessToken: data.access_token,
      ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
      ...(data.expires_in ? { expiresAt: Date.now() + data.expires_in * 1000 } : {}),
    }
  }

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
    refresh_token: opts.refreshToken,
  })
  if (opts.provider === 'microsoft') {
    form.set('scope', spec.scopes.join(' '))
  }

  const res = await fetchFn(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: fetchSignal(opts.signal, 15_000),
  })
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean
    access_token?: string
    refresh_token?: string
    expires_in?: number
    error?: string
    error_description?: string
    authed_user?: { access_token?: string; refresh_token?: string; expires_in?: number }
  }
  const accessToken = data.authed_user?.access_token || data.access_token
  const refreshToken = data.authed_user?.refresh_token || data.refresh_token
  const expiresIn = data.authed_user?.expires_in ?? data.expires_in
  if (!res.ok || data.error || data.ok === false || !accessToken) {
    const isTransient =
      res.status === 429 ||
      res.status >= 500 ||
      data.error === 'temporarily_unavailable' ||
      data.error === 'server_error' ||
      data.error === 'ratelimited'
    if (isTransient) {
      const retryAfterMs = parseRetryAfterMs(res.headers)
      throw new ProtocolError(
        'E_CONNECTOR_UNAVAILABLE',
        `${opts.provider} OAuth token refresh temporarily unavailable (${data.error || `HTTP ${res.status}`})`,
        retryAfterMs !== null ? { retryAfterMs } : undefined,
      )
    }
    throw new ProtocolError(
      'E_CONNECTOR_AUTH',
      `${opts.provider} OAuth token refresh failed (${data.error || `HTTP ${res.status}`})`,
    )
  }
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
  }
}

// ── Pending OAuth Popup Sessions & One-Time Claim Tokens ──────────────────────────────────────────
export interface PendingOAuthSession {
  sessionId: string
  state: string
  provider: OAuthProviderId
  redirectUri: string
  codeVerifier?: string
  sourceId?: string
  status: 'pending' | 'completed' | 'error'
  expiresAt: number
  claimToken?: string
  reconnected?: boolean
  accountLabel?: string
  subjects?: SourceSubject[]
  suggestedConfig?: Record<string, unknown>
  errorCode?: string
  errorMessage?: string
}

export interface PendingOAuthClaim {
  provider: OAuthProviderId
  sourceProvider: SourceProviderType
  config: Record<string, unknown>
  secret: Record<string, unknown>
  accountLabel: string
  expiresAt: number
}

export interface OAuthExchangeOutput {
  accountLabel: string
  config: Record<string, unknown>
  secret: Record<string, unknown>
}

export function buildAuthorizeUrl(opts: {
  provider: OAuthProviderId
  app: ResolvedOAuthAppConfig
  redirectUri: string
  state: string
  codeChallenge?: string
  scopes?: 'im' | 'calendar' | 'all' | undefined
}): string {
  const spec = OAUTH_SPECS[opts.provider]
  const base = str(opts.app.extraConfig.authorizeUrl) || spec.authorizeUrl
  const u = new URL(base)
  u.searchParams.set('client_id', opts.app.clientId)
  u.searchParams.set('redirect_uri', opts.redirectUri)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('state', opts.state)

  if (opts.provider === 'google') {
    u.searchParams.set('scope', spec.scopes.join(' '))
    u.searchParams.set('access_type', 'offline')
    u.searchParams.set('prompt', 'consent select_account')
    u.searchParams.set('include_granted_scopes', 'true')
  } else if (opts.provider === 'microsoft') {
    u.searchParams.set('scope', spec.scopes.join(' '))
    u.searchParams.set('response_mode', 'query')
    u.searchParams.set('prompt', 'select_account')
  } else if (opts.provider === 'slack') {
    // Request user_scope so the user can read all channels & DMs they already belong to without inviting a bot everywhere.
    u.searchParams.set('user_scope', spec.scopes.join(','))
  } else if (opts.provider === 'feishu' || opts.provider === 'lark') {
    const calScopes = ['calendar:calendar:readonly', 'calendar:calendar']
    const feishuScopes =
      opts.scopes === 'calendar'
        ? ['offline_access', ...calScopes]
        : opts.scopes === 'all'
          ? [...spec.scopes, ...calScopes]
          : spec.scopes
    u.searchParams.set('scope', feishuScopes.join(' '))
  } else if (opts.provider === 'discord') {
    // Official Bot guild authorization popup: permissions = VIEW_CHANNEL (1024) | READ_MESSAGE_HISTORY (65536) = 66560
    u.searchParams.set('scope', spec.scopes.join(' '))
    u.searchParams.set('permissions', '66560')
  }

  if (spec.usePkce && opts.codeChallenge) {
    u.searchParams.set('code_challenge', opts.codeChallenge)
    u.searchParams.set('code_challenge_method', 'S256')
  }
  return u.toString()
}

export async function exchangeOAuthCode(opts: {
  provider: OAuthProviderId
  app: ResolvedOAuthAppConfig
  code: string
  redirectUri: string
  codeVerifier?: string
  guildId?: string
  fetchFn?: typeof fetch
}): Promise<OAuthExchangeOutput> {
  const fetchFn = opts.fetchFn ?? fetch
  const spec = OAUTH_SPECS[opts.provider]
  const tokenUrl = str(opts.app.extraConfig.tokenUrl) || spec.tokenUrl
  const userinfoUrl = str(opts.app.extraConfig.userinfoUrl) || spec.userinfoUrl
  const apiBase = str(opts.app.extraConfig.apiBase) || undefined

  if (opts.provider === 'feishu' || opts.provider === 'lark') {
    const res = await fetchFn(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: opts.app.clientId,
        client_secret: opts.app.clientSecret,
        code: opts.code,
        redirect_uri: opts.redirectUri,
        ...(opts.codeVerifier ? { code_verifier: opts.codeVerifier } : {}),
      }),
      signal: fetchSignal(undefined, 15_000),
    })
    const data = (await res.json().catch(() => ({}))) as {
      code?: number
      access_token?: string
      refresh_token?: string
      expires_in?: number
      error?: string
    }
    if (!res.ok || (data.code !== undefined && data.code !== 0) || !data.access_token) {
      throw new ProtocolError('E_CONNECTOR_AUTH', `Feishu OAuth code exchange failed (${data.error || data.code || res.status})`)
    }
    let accountLabel = opts.provider === 'lark' ? 'Lark User' : '飞书账号'
    if (userinfoUrl) {
      try {
        const uiRes = await fetchFn(userinfoUrl, {
          headers: { Authorization: `Bearer ${data.access_token}` },
          signal: fetchSignal(undefined, 10_000),
        })
        const ui = (await uiRes.json().catch(() => ({}))) as {
          data?: { name?: string; en_name?: string; email?: string }
          name?: string
          email?: string
        }
        accountLabel = ui.data?.name || ui.data?.email || ui.name || ui.email || accountLabel
      } catch {
        // Non-fatal: fallback label is fine
      }
    }
    const region = opts.provider === 'lark' ? 'lark' : 'feishu'
    return {
      accountLabel,
      config: {
        region,
        oauthProvider: opts.provider,
        ...(apiBase ? { apiBase } : {}),
        ...(str(opts.app.extraConfig.tokenUrl) ? { tokenUrl: str(opts.app.extraConfig.tokenUrl) } : {}),
      },
      secret: {
        userAccessToken: data.access_token,
        ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
        ...(data.expires_in ? { expiresAt: Date.now() + data.expires_in * 1000 } : {}),
        oauthClientId: opts.app.clientId,
        oauthClientSecret: opts.app.clientSecret,
      },
    }
  }

  // Standard application/x-www-form-urlencoded token exchange (Google, Microsoft, Slack, Discord)
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: opts.app.clientId,
    client_secret: opts.app.clientSecret,
    code: opts.code,
    redirect_uri: opts.redirectUri,
  })
  if (spec.usePkce && opts.codeVerifier) {
    form.set('code_verifier', opts.codeVerifier)
  }

  const res = await fetchFn(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: fetchSignal(undefined, 15_000),
  })
  const data = (await res.json().catch(() => ({}))) as Record<string, any>

  if (!res.ok || data.error || data.ok === false) {
    throw new ProtocolError(
      'E_CONNECTOR_AUTH',
      `${opts.provider} OAuth token exchange failed (${str(data.error) || `HTTP ${res.status}`})`,
    )
  }

  if (opts.provider === 'google') {
    const accessToken = str(data.access_token)
    if (!accessToken) throw new ProtocolError('E_CONNECTOR_AUTH', 'Google OAuth missing access_token')
    let email = 'Gmail'
    if (userinfoUrl) {
      try {
        const ui = (await (
          await fetchFn(userinfoUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: fetchSignal(undefined, 10_000),
          })
        ).json()) as { email?: string; name?: string }
        email = ui.email || ui.name || email
      } catch {
        // Non-fatal
      }
    }
    return {
      accountLabel: email,
      config: {
        email,
        oauthProvider: 'google',
        ...(apiBase ? { apiBase } : {}),
        ...(str(opts.app.extraConfig.tokenUrl) ? { tokenUrl: str(opts.app.extraConfig.tokenUrl) } : {}),
      },
      secret: {
        accessToken,
        ...(str(data.refresh_token) ? { refreshToken: str(data.refresh_token) } : {}),
        ...(typeof data.expires_in === 'number' ? { expiresAt: Date.now() + data.expires_in * 1000 } : {}),
        oauthClientId: opts.app.clientId,
        oauthClientSecret: opts.app.clientSecret,
      },
    }
  }

  if (opts.provider === 'microsoft') {
    const accessToken = str(data.access_token)
    if (!accessToken) throw new ProtocolError('E_CONNECTOR_AUTH', 'Microsoft OAuth missing access_token')
    let email = 'Outlook'
    if (userinfoUrl) {
      try {
        const ui = (await (
          await fetchFn(userinfoUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: fetchSignal(undefined, 10_000),
          })
        ).json()) as { mail?: string; userPrincipalName?: string; displayName?: string }
        email = ui.mail || ui.userPrincipalName || ui.displayName || email
      } catch {
        // Non-fatal
      }
    }
    return {
      accountLabel: email,
      config: {
        email,
        oauthProvider: 'microsoft',
        ...(apiBase ? { apiBase } : {}),
        ...(str(opts.app.extraConfig.tokenUrl) ? { tokenUrl: str(opts.app.extraConfig.tokenUrl) } : {}),
      },
      secret: {
        accessToken,
        ...(str(data.refresh_token) ? { refreshToken: str(data.refresh_token) } : {}),
        ...(typeof data.expires_in === 'number' ? { expiresAt: Date.now() + data.expires_in * 1000 } : {}),
        oauthClientId: opts.app.clientId,
        oauthClientSecret: opts.app.clientSecret,
      },
    }
  }

  if (opts.provider === 'slack') {
    const userToken = str(data.authed_user?.access_token)
    const botToken = str(data.access_token)
    const primaryToken = userToken || botToken
    if (!primaryToken) throw new ProtocolError('E_CONNECTOR_AUTH', 'Slack OAuth missing access token')
    const refreshToken = str(data.authed_user?.refresh_token) || str(data.refresh_token) || undefined
    const expiresIn = data.authed_user?.expires_in ?? data.expires_in
    const teamName = str(data.team?.name) || 'Slack'
    return {
      accountLabel: teamName,
      config: {
        oauthProvider: 'slack',
        teamId: str(data.team?.id) || undefined,
        ...(apiBase ? { apiBase } : {}),
        ...(str(opts.app.extraConfig.tokenUrl) ? { tokenUrl: str(opts.app.extraConfig.tokenUrl) } : {}),
      },
      secret: {
        botToken: primaryToken,
        ...(refreshToken ? { refreshToken } : {}),
        ...(typeof expiresIn === 'number' ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
        oauthClientId: opts.app.clientId,
        oauthClientSecret: opts.app.clientSecret,
      },
    }
  }

  // Discord: uses the platform's configured Bot Token scoped to the authorized guildId
  const guildId = str(opts.guildId) || str(data.guild?.id)
  const guildName = str(data.guild?.name)
  const botToken = opts.app.botToken
  if (!botToken) {
    throw new ProtocolError('E_CONNECTOR_CONFIG', 'Discord OAuth app is missing Bot Token')
  }
  return {
    accountLabel: guildName ? `Discord · ${guildName}` : guildId ? `Discord (${guildId})` : 'Discord',
    config: {
      oauthProvider: 'discord',
      ...(guildId ? { guildId } : {}),
      ...(apiBase ? { apiBase } : {}),
    },
    secret: {
      botToken,
    },
  }
}

/** Escape text safely for the small OAuth popup completion HTML page. */
function escHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Render a clean bilingual completion page that notifies window.opener and auto-closes. */
export function renderOAuthCallbackHtml(opts: {
  ok: boolean
  sessionId: string
  provider: OAuthProviderId
  accountLabel?: string
  errorMessage?: string
}): string {
  const title = opts.ok ? '授权成功 · Authorization Complete' : '授权未完成 · Authorization Failed'
  const subtitle = opts.ok
    ? `已成功连接 ${opts.accountLabel || opts.provider}，可以关闭此窗口返回 AnywhereAI。`
    : `原因：${safeErrMsg(opts.errorMessage || 'Authorization failed')}。请关闭此窗口后重试。`
  const payload = JSON.stringify({
    type: 'anywhereai:oauth',
    sessionId: opts.sessionId,
    provider: opts.provider,
    ok: opts.ok,
  }).replace(/</g, '\\u003c')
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

export function createOAuthSessionMeta(opts: {
  provider: OAuthProviderId
  redirectUri: string
  sourceId?: string
}): { session: PendingOAuthSession; codeChallenge?: string } {
  const spec = OAUTH_SPECS[opts.provider]
  const sessionId = 'oa_' + randomBytes(12).toString('base64url')
  const state = 'oas_' + randomBytes(20).toString('base64url')
  const pkce = spec.usePkce ? createPkce() : undefined
  return {
    session: {
      sessionId,
      state,
      provider: opts.provider,
      redirectUri: opts.redirectUri,
      codeVerifier: pkce?.verifier,
      sourceId: opts.sourceId,
      status: 'pending',
      expiresAt: Date.now() + 10 * 60_000,
    },
    codeChallenge: pkce?.challenge,
  }
}
