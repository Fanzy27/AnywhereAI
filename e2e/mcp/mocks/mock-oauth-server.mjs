import { createServer } from 'node:http'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

function escapeHtml(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function safeEqualStr(a, b) {
  const ab = Buffer.from(String(a), 'utf8')
  const bb = Buffer.from(String(b), 'utf8')
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

async function readBodyText(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

function parseBasicAuth(header) {
  if (!header || !header.toLowerCase().startsWith('basic ')) return null
  const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')
  const idx = decoded.indexOf(':')
  if (idx < 0) return null
  try {
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    }
  } catch {
    return null
  }
}

function isLoopbackRedirectUri(raw) {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
  } catch {
    return false
  }
}

export async function startMockOAuthServer(opts = {}) {
  const state = {
    host: opts.host ?? '127.0.0.1',
    port: opts.port ?? 0,
    discoveryMode: opts.discoveryMode ?? 'both', // 'rfc8414' | 'oidc' | 'both' | 'none'
    dcrEnabled: opts.dcrEnabled !== false,
    cimdEnabled: opts.cimdEnabled !== false,
    protectedResourceUrl: opts.protectedResourceUrl ?? null,
    expectedResource: opts.expectedResource ?? null,
    scopesSupported: opts.scopesSupported ?? ['mcp:read', 'mcp:write'],
    accessTokenTtlSeconds: opts.accessTokenTtlSeconds ?? 3600,
    rotateRefreshTokens: opts.rotateRefreshTokens !== false,
    autoApprove: opts.autoApprove !== false,
    ssrfMode: opts.ssrfMode ?? 'none', // 'none' | 'token_endpoint_imds' | 'auth_server_imds' | 'jwks_imds' | 'authorization_endpoint_imds'
    faults: {
      issMismatch: false,
      omitIss: false,
      stateMismatch: false,
      authorizeError: null,
      forceInvalidGrant: false,
      forceInvalidClient: false,
      ...(opts.faults ?? {}),
    },
  }

  const clients = new Map()
  const authCodes = new Map()
  const accessTokens = new Map()
  const refreshTokens = new Map()
  const revokedTokens = new Set()

  const registerCalls = []
  const tokenCalls = []
  const revokeCalls = []
  const authorizeCalls = []

  const addClient = (c) => {
    const client = {
      client_id: c.client_id ?? `client_${randomUUID()}`,
      ...(c.client_secret !== undefined ? { client_secret: c.client_secret } : {}),
      redirect_uris: [...(c.redirect_uris ?? ['http://127.0.0.1/callback'])],
      token_endpoint_auth_method: c.token_endpoint_auth_method ?? (c.client_secret ? 'client_secret_post' : 'none'),
      client_name: c.client_name ?? 'Preconfigured Mock Client',
      client_id_issued_at: Math.floor(Date.now() / 1000),
    }
    clients.set(client.client_id, client)
    return client
  }

  for (const pc of opts.preconfiguredClients ?? []) {
    addClient(pc)
  }

  let baseUrl = ''
  let issuer = ''

  const asMetadata = (isOidc) => {
    const meta = {
      issuer,
      authorization_endpoint:
        state.ssrfMode === 'authorization_endpoint_imds'
          ? 'http://169.254.169.254/latest/meta-data/'
          : `${baseUrl}/authorize`,
      token_endpoint:
        state.ssrfMode === 'token_endpoint_imds'
          ? 'http://169.254.169.254/latest/meta-data/iam/security-credentials/'
          : `${baseUrl}/token`,
      ...(state.dcrEnabled ? { registration_endpoint: `${baseUrl}/register` } : {}),
      revocation_endpoint: `${baseUrl}/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
      scopes_supported: state.scopesSupported,
      client_id_metadata_document_supported: state.cimdEnabled,
      authorization_response_iss_parameter_supported: true,
    }
    if (isOidc) {
      meta.jwks_uri =
        state.ssrfMode === 'jwks_imds'
          ? 'http://169.254.169.254/latest/meta-data/'
          : `${baseUrl}/jwks.json`
      meta.subject_types_supported = ['public']
      meta.id_token_signing_alg_values_supported = ['RS256']
    }
    return meta
  }

  const sendJson = (res, status, data) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(data))
  }

  const server = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = urlObj.pathname

      // RFC 9728 Protected Resource Metadata
      if (req.method === 'GET' && (pathname === '/.well-known/oauth-protected-resource' || pathname.startsWith('/.well-known/oauth-protected-resource/'))) {
        return sendJson(res, 200, {
          resource: state.protectedResourceUrl ?? baseUrl,
          authorization_servers:
            state.ssrfMode === 'auth_server_imds' ? ['http://169.254.169.254/latest/meta-data/'] : [issuer],
          scopes_supported: state.scopesSupported,
          bearer_methods_supported: ['header'],
        })
      }

      // RFC 8414 Authorization Server Metadata
      if (req.method === 'GET' && (pathname === '/.well-known/oauth-authorization-server' || pathname.startsWith('/.well-known/oauth-authorization-server/'))) {
        if (state.discoveryMode !== 'rfc8414' && state.discoveryMode !== 'both') {
          return sendJson(res, 404, { error: 'not_found' })
        }
        return sendJson(res, 200, asMetadata(false))
      }

      // OpenID Connect Discovery
      if (req.method === 'GET' && (pathname === '/.well-known/openid-configuration' || pathname.endsWith('/.well-known/openid-configuration'))) {
        if (state.discoveryMode !== 'oidc' && state.discoveryMode !== 'both') {
          return sendJson(res, 404, { error: 'not_found' })
        }
        return sendJson(res, 200, asMetadata(true))
      }

      if (req.method === 'GET' && pathname === '/jwks.json') {
        return sendJson(res, 200, { keys: [] })
      }

      if (req.method === 'GET' && pathname === '/cimd/client.json') {
        if (!state.cimdEnabled) return sendJson(res, 404, { error: 'not_found' })
        return sendJson(res, 200, {
          client_id: `${baseUrl}/cimd/client.json`,
          client_name: 'Mock CIMD Client',
          redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        })
      }

      // RFC 7591 Dynamic Client Registration
      if (req.method === 'POST' && pathname === '/register') {
        const raw = await readBodyText(req)
        let body = {}
        try {
          body = raw ? JSON.parse(raw) : {}
        } catch {
          return sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Invalid JSON' })
        }
        registerCalls.push({ timestamp: Date.now(), body, headers: { ...req.headers } })
        if (!state.dcrEnabled) {
          return sendJson(res, 403, { error: 'access_denied', error_description: 'DCR disabled' })
        }
        if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
          return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris required' })
        }
        for (const u of body.redirect_uris) {
          try {
            new URL(u)
          } catch {
            return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: `Invalid redirect_uri: ${u}` })
          }
        }
        const authMethod = body.token_endpoint_auth_method ?? 'client_secret_basic'
        const clientId = `dcr_${randomUUID()}`
        const clientSecret = authMethod === 'none' ? undefined : `sec_${randomBytes(18).toString('base64url')}`
        const clientRecord = {
          client_id: clientId,
          ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
          redirect_uris: body.redirect_uris,
          token_endpoint_auth_method: authMethod,
          client_name: body.client_name ?? 'Dynamic MCP Client',
          grant_types: body.grant_types ?? ['authorization_code', 'refresh_token'],
          response_types: body.response_types ?? ['code'],
          ...(body.scope ? { scope: body.scope } : {}),
          client_id_issued_at: Math.floor(Date.now() / 1000),
        }
        clients.set(clientId, clientRecord)
        return sendJson(res, 201, clientRecord)
      }

      // OAuth 2.1 Authorization Endpoint
      if (req.method === 'GET' && pathname === '/authorize') {
        const query = Object.fromEntries(urlObj.searchParams.entries())
        authorizeCalls.push({ timestamp: Date.now(), query, headers: { ...req.headers } })

        const {
          response_type: responseType,
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: challengeMethod,
          state: clientState,
          resource,
          scope,
        } = query

        if (!clientId || !redirectUri) {
          return sendJson(res, 400, { error: 'invalid_request', error_description: 'client_id and redirect_uri are required' })
        }

        const registered = clients.get(clientId)
        const isCimd = state.cimdEnabled && /^https?:\/\//i.test(clientId)
        if (registered) {
          if (!registered.redirect_uris.includes(redirectUri)) {
            return sendJson(res, 400, { error: 'invalid_request', error_description: 'redirect_uri mismatch' })
          }
        } else if (isCimd) {
          if (!isLoopbackRedirectUri(redirectUri)) {
            return sendJson(res, 400, { error: 'invalid_request', error_description: 'CIMD redirect_uri must be loopback' })
          }
        } else {
          return sendJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id' })
        }

        const retIss = state.faults.issMismatch ? 'https://wrong-issuer.example' : issuer
        const retState = state.faults.stateMismatch ? 'tampered-state' : (clientState ?? '')

        const buildErrorRedirect = (errCode, desc) => {
          const u = new URL(redirectUri)
          u.searchParams.set('error', errCode)
          if (desc) u.searchParams.set('error_description', desc)
          if (clientState) u.searchParams.set('state', retState)
          if (!state.faults.omitIss) u.searchParams.set('iss', retIss)
          return u.toString()
        }

        if (state.faults.authorizeError) {
          res.writeHead(302, { location: buildErrorRedirect(state.faults.authorizeError, 'Fault injected') })
          return res.end()
        }
        if (responseType !== 'code') {
          res.writeHead(302, { location: buildErrorRedirect('unsupported_response_type', 'Expected code') })
          return res.end()
        }
        if (challengeMethod !== 'S256' || !codeChallenge) {
          res.writeHead(302, { location: buildErrorRedirect('invalid_request', 'PKCE S256 required') })
          return res.end()
        }
        if (!clientState) {
          res.writeHead(302, { location: buildErrorRedirect('invalid_request', 'state parameter required') })
          return res.end()
        }
        if (state.expectedResource && resource !== state.expectedResource) {
          res.writeHead(302, { location: buildErrorRedirect('invalid_target', 'Unexpected resource parameter') })
          return res.end()
        }

        const code = `code_${randomBytes(16).toString('base64url')}`
        authCodes.set(code, {
          clientId,
          redirectUri,
          codeChallenge,
          resource: resource ?? null,
          scope: scope ?? state.scopesSupported.join(' '),
          issuedAt: Date.now(),
        })

        const target = new URL(redirectUri)
        target.searchParams.set('code', code)
        target.searchParams.set('state', retState)
        if (!state.faults.omitIss) target.searchParams.set('iss', retIss)

        if (state.autoApprove) {
          res.writeHead(302, { location: target.toString() })
          return res.end()
        }

        const href = target.toString()
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        return res.end(
          `<!doctype html><html><body><h1>Mock OAuth Consent</h1><p>Client: ${escapeHtml(clientId)}</p><p>Redirect: <code id="callback-url">${escapeHtml(href)}</code></p><a id="approve" href="${escapeHtml(href)}">Approve</a></body></html>`,
        )
      }

      // Token Endpoint
      if (req.method === 'POST' && pathname === '/token') {
        const raw = await readBodyText(req)
        const params = Object.fromEntries(new URLSearchParams(raw))
        const hasBasic = Boolean(req.headers.authorization?.toLowerCase().startsWith('basic '))
        const basic = parseBasicAuth(req.headers.authorization)
        if (hasBasic && !basic) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'Malformed Basic authorization header' })
        }
        const clientId = basic?.clientId ?? params.client_id
        const clientSecret = basic?.clientSecret ?? params.client_secret

        tokenCalls.push({
          timestamp: Date.now(),
          grant_type: params.grant_type,
          client_id: clientId,
          params,
          headers: { ...req.headers },
        })

        if (state.faults.forceInvalidClient) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'Injected invalid_client fault' })
        }

        const registered = clientId ? clients.get(clientId) : null
        const isCimd = Boolean(clientId && state.cimdEnabled && /^https?:\/\//i.test(clientId))
        if (!registered && !isCimd) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'Unknown client' })
        }
        if (registered?.client_secret && !safeEqualStr(clientSecret ?? '', registered.client_secret)) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'Invalid client_secret' })
        }

        if (params.grant_type === 'authorization_code') {
          const code = params.code
          const stored = code ? authCodes.get(code) : null
          if (code) authCodes.delete(code)
          if (!stored) {
            return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired authorization code' })
          }
          if (stored.clientId !== clientId || stored.redirectUri !== params.redirect_uri) {
            return sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id or redirect_uri mismatch' })
          }
          if (stored.resource && params.resource && params.resource !== stored.resource) {
            return sendJson(res, 400, { error: 'invalid_target', error_description: 'resource mismatch' })
          }
          const verifier = params.code_verifier ?? ''
          const derivedChallenge = createHash('sha256').update(verifier).digest('base64url')
          if (!verifier || !safeEqualStr(derivedChallenge, stored.codeChallenge)) {
            return sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' })
          }

          const accessToken = `at_${randomBytes(18).toString('base64url')}`
          const refreshToken = `rt_${randomBytes(18).toString('base64url')}`
          const expiresAt = Date.now() + state.accessTokenTtlSeconds * 1000
          accessTokens.set(accessToken, {
            token: accessToken,
            clientId,
            scope: stored.scope,
            resource: stored.resource,
            expiresAt,
          })
          refreshTokens.set(refreshToken, {
            token: refreshToken,
            clientId,
            scope: stored.scope,
            resource: stored.resource,
          })
          return sendJson(res, 200, {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: state.accessTokenTtlSeconds,
            refresh_token: refreshToken,
            ...(stored.scope ? { scope: stored.scope } : {}),
          })
        }

        if (params.grant_type === 'refresh_token') {
          if (state.faults.forceInvalidGrant) {
            return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Refresh token revoked or expired' })
          }
          const rt = params.refresh_token
          const stored = rt ? refreshTokens.get(rt) : null
          if (!stored || stored.clientId !== clientId || revokedTokens.has(rt)) {
            return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or rotated refresh token' })
          }

          let nextRefreshToken = rt
          if (state.rotateRefreshTokens) {
            refreshTokens.delete(rt)
            revokedTokens.add(rt)
            nextRefreshToken = `rt_${randomBytes(18).toString('base64url')}`
            refreshTokens.set(nextRefreshToken, {
              token: nextRefreshToken,
              clientId,
              scope: stored.scope,
              resource: stored.resource,
            })
          }

          const accessToken = `at_${randomBytes(18).toString('base64url')}`
          const expiresAt = Date.now() + state.accessTokenTtlSeconds * 1000
          accessTokens.set(accessToken, {
            token: accessToken,
            clientId,
            scope: stored.scope,
            resource: stored.resource,
            expiresAt,
          })
          return sendJson(res, 200, {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: state.accessTokenTtlSeconds,
            refresh_token: nextRefreshToken,
            ...(stored.scope ? { scope: stored.scope } : {}),
          })
        }

        return sendJson(res, 400, { error: 'unsupported_grant_type' })
      }

      // RFC 7009 Token Revocation
      if (req.method === 'POST' && pathname === '/revoke') {
        const raw = await readBodyText(req)
        const params = Object.fromEntries(new URLSearchParams(raw))
        const basic = parseBasicAuth(req.headers.authorization)
        const clientId = basic?.clientId ?? params.client_id
        revokeCalls.push({
          timestamp: Date.now(),
          token: params.token,
          token_type_hint: params.token_type_hint,
          client_id: clientId,
          headers: { ...req.headers },
        })
        if (params.token) {
          accessTokens.delete(params.token)
          refreshTokens.delete(params.token)
          revokedTokens.add(params.token)
        }
        return sendJson(res, 200, {})
      }

      return sendJson(res, 404, { error: 'not_found' })
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'server_error', error_description: String(err?.message ?? err) })
      } else if (!res.writableEnded) {
        res.destroy()
      }
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(state.port, state.host, () => resolve())
  })

  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : state.port
  baseUrl = `http://${state.host}:${port}`
  issuer = baseUrl

  return {
    port,
    baseUrl,
    issuer,
    registerCalls,
    tokenCalls,
    revokeCalls,
    authorizeCalls,
    verifyAccessToken(bearerToken, requiredScope) {
      const raw = bearerToken?.startsWith('Bearer ') ? bearerToken.slice(7).trim() : bearerToken
      if (!raw) return { valid: false, reason: 'missing_token' }
      if (revokedTokens.has(raw)) return { valid: false, reason: 'revoked' }
      const info = accessTokens.get(raw)
      if (!info) return { valid: false, reason: 'unknown_token' }
      if (Date.now() > info.expiresAt) return { valid: false, reason: 'expired', tokenInfo: info }
      if (requiredScope) {
        const scopes = String(info.scope ?? '').split(/\s+/).filter(Boolean)
        if (!scopes.includes(requiredScope)) return { valid: false, reason: 'insufficient_scope', tokenInfo: info }
      }
      return { valid: true, tokenInfo: info }
    },
    issuePreconfiguredClient(overrides = {}) {
      return addClient({
        client_id: overrides.client_id ?? `preconf_${randomUUID()}`,
        client_secret: overrides.client_secret ?? `presec_${randomBytes(16).toString('base64url')}`,
        redirect_uris: overrides.redirect_uris ?? ['http://127.0.0.1/callback'],
        token_endpoint_auth_method: overrides.token_endpoint_auth_method ?? 'client_secret_post',
        client_name: overrides.client_name ?? 'Preconfigured Client',
      })
    },
    setMode(modeOrOpts) {
      if (typeof modeOrOpts === 'string') {
        if (modeOrOpts === 'rfc8414' || modeOrOpts === 'oidc' || modeOrOpts === 'both' || modeOrOpts === 'none') {
          state.discoveryMode = modeOrOpts
        } else if (modeOrOpts === 'no_dcr') {
          state.dcrEnabled = false
        } else if (modeOrOpts === 'dcr') {
          state.dcrEnabled = true
        } else if (modeOrOpts === 'ssrf_token') {
          state.ssrfMode = 'token_endpoint_imds'
        } else if (modeOrOpts === 'ssrf_auth_server') {
          state.ssrfMode = 'auth_server_imds'
        } else if (modeOrOpts === 'ssrf_none') {
          state.ssrfMode = 'none'
        } else if (modeOrOpts === 'invalid_grant') {
          state.faults.forceInvalidGrant = true
        }
        return
      }
      if (modeOrOpts && typeof modeOrOpts === 'object') {
        Object.assign(state, modeOrOpts)
      }
    },
    setFaults(partialFaults) {
      Object.assign(state.faults, partialFaults)
    },
    setOptions(partialOpts) {
      if (partialOpts.faults) {
        Object.assign(state.faults, partialOpts.faults)
        const rest = { ...partialOpts }
        delete rest.faults
        Object.assign(state, rest)
      } else {
        Object.assign(state, partialOpts)
      }
    },
    getIssuedTokens() {
      return {
        accessTokens: [...accessTokens.values()],
        refreshTokens: [...refreshTokens.values()],
        revokedTokens: [...revokedTokens.values()],
      }
    },
    getState() {
      return {
        clients: [...clients.values()],
        activeAccessTokens: [...accessTokens.values()],
        activeRefreshTokens: [...refreshTokens.values()],
        revokedTokens: [...revokedTokens.values()],
        authorizeRequests: [...authorizeCalls],
        registerRequests: [...registerCalls],
        tokenRequests: [...tokenCalls],
        revokeRequests: [...revokeCalls],
      }
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
