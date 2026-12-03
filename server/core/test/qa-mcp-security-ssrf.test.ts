import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { createGzip } from 'node:zlib'
import {
  McpSsrfError,
  createSsrfGuardedFetch,
  createSsrfGuardedStreamFetch,
  isMetadataIp,
  isPublicIp,
} from '../src/mcp/ssrf.ts'
import {
  decryptOAuthTokens,
  decryptSecrets,
  encryptOAuthTokens,
  encryptSecrets,
} from '../src/mcp/credentials.ts'
import { McpOAuthService, renderMcpOAuthCallbackHtml } from '../src/mcp/oauth.ts'
import { SecretVault } from '../src/sources/secrets.ts'
import { makeEnv, stopShared, type Env } from './helpers.ts'

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const srv = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const port = (srv.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

async function readText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

describe('QA MCP SSRF, DNS rebinding, Credentials & OAuth Security', () => {
  test('blocks public-to-loopback redirect even when resourceUrl is omitted', async () => {
    let localHit = false
    const localSrv = await startHttpServer((_req, res) => {
      localHit = true
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('internal-secret')
    })
    try {
      const guarded = createSsrfGuardedFetch({
        lookup: async (host) => (host === 'attacker.example' ? ['93.184.216.34'] : ['127.0.0.1']),
        fetchFn: async (input) => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (u.startsWith('https://attacker.example/')) {
            return new Response(null, { status: 302, headers: { location: `${localSrv.url}/admin` } })
          }
          localHit = true
          return new Response('should not reach loopback', { status: 200 })
        },
      })

      await assert.rejects(
        () => guarded('https://attacker.example/start'),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'private_endpoint',
        'public initial URL must NOT be allowed to redirect to 127.0.0.1 when resourceUrl is omitted',
      )
      assert.equal(localHit, false)

      // Standalone loopback fetch without resourceUrl must still work
      const directLoopback = createSsrfGuardedFetch()
      const okRes = await directLoopback(`${localSrv.url}/ok`)
      assert.equal(okRes.status, 200)
      assert.equal(await okRes.text(), 'internal-secret')
      assert.equal(localHit, true)
    } finally {
      await localSrv.close()
    }
  })

  test('blocks RFC 6890/9637 special IPv6 ranges including Teredo-encapsulated loopback & metadata', () => {
    const blocked = [
      '2001::1',
      '2001:0:4136:e378:8000:63bf:80ff:fffe', // Teredo client = ~0x80ff:fffe = 127.0.0.1
      '2001:0:4136:e378:8000:63bf:5601:5601', // Teredo client = ~0x5601:5601 = 169.254.169.254
      '2001:2::1', // Benchmarking
      '2001:10::1', // ORCHID
      '2001:20::1', // ORCHIDv2
      '3fff::1', // RFC 9637 Documentation
      '5f00::1', // RFC 9602 SRv6
      '192.88.99.1', // 6to4 relay anycast
    ]
    for (const ip of blocked) {
      assert.equal(isPublicIp(ip), false, `expected ${ip} to be non-public`)
    }
    assert.equal(isMetadataIp('2001:0:4136:e378:8000:63bf:5601:5601'), true, 'Teredo metadata IP must be detected')
    assert.equal(isPublicIp('2606:4700:4700::1111'), true)
  })

  test('pins validated DNS resolution per hop so DNS rebinding cannot dial a second address', async () => {
    let hits = 0
    const srv = await startHttpServer((req, res) => {
      hits++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ host: req.headers.host, ok: true }))
    })
    try {
      // Negative proof: lookup returns 127.0.0.2 (server listens ONLY on 127.0.0.1).
      // Without DNS pinning, OS DNS resolves rebind.localhost -> 127.0.0.1 and would erroneously hit `srv`!
      const pinnedAway = createSsrfGuardedFetch({
        timeoutMs: 800,
        lookup: async () => ['127.0.0.2'],
      })
      await assert.rejects(() => pinnedAway(`http://rebind.localhost:${srv.port}/should-not-hit`))
      assert.equal(hits, 0, 'fetch must dial ONLY the address returned by lookup, never re-resolving via OS DNS')

      // Positive proof: lookup returns 127.0.0.1 on call 1 and metadata IP on call 2 -> called ONCE and hits srv
      let lookupCalls = 0
      const httpGuarded = createSsrfGuardedFetch({
        lookup: async (hostname) => {
          lookupCalls++
          assert.equal(hostname, 'rebind.localhost')
          return lookupCalls === 1 ? ['127.0.0.1'] : ['169.254.169.254']
        },
      })

      const ok = await httpGuarded(`http://rebind.localhost:${srv.port}/hello`)
      assert.equal(ok.status, 200)
      const json = (await ok.json()) as { host: string; ok: boolean }
      assert.equal(json.ok, true)
      assert.equal(json.host, `rebind.localhost:${srv.port}`)
      assert.equal(lookupCalls, 1, 'DNS lookup must happen strictly ONCE per hop (pinned socket dial)')
      assert.equal(hits, 1)
    } finally {
      await srv.close()
    }
  })

  test('pinnedNodeFetch handles stalled/aborted/reset/cancelled gzip responses cleanly with zero uncaught errors', async () => {
    let cancelUpstreamClosed = false
    const openStreams: Array<{ end: () => void; destroy: () => void }> = []
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/stall-gzip') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        const gz = createGzip()
        gz.pipe(res)
        gz.write('{"partial":true,')
        gz.flush()
        openStreams.push(gz, res)
        req.on('close', () => {
          gz.destroy()
          if (!res.writableEnded) res.destroy()
        })
        return
      }
      if (req.url === '/reset-gzip') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        const gz = createGzip()
        gz.pipe(res)
        gz.write('{"will_reset":')
        gz.flush()
        setTimeout(() => {
          // Abruptly reset the underlying TCP socket mid-gzip stream
          req.socket.destroy()
          gz.destroy()
        }, 30)
        return
      }
      if (req.url === '/cancel-gzip') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' })
        const gz = createGzip()
        gz.pipe(res)
        gz.write('data: hi\n\n')
        gz.flush()
        openStreams.push(gz, res)
        req.on('close', () => {
          cancelUpstreamClosed = true
          gz.destroy()
          if (!res.writableEnded) res.destroy()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    const uncaught: unknown[] = []
    const onUncaught = (err: unknown) => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)

    try {
      // 1) Mid-body timeout on stalled gzip response via pinnedNodeFetch (hostname triggers pinnedNodeFetch)
      const timedOut = createSsrfGuardedFetch({
        timeoutMs: 120,
        lookup: async () => ['127.0.0.1'],
      })
      await assert.rejects(
        () => timedOut(`http://gzip-qa.localhost:${srv.port}/stall-gzip`),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'timeout',
      )

      // 2) Abrupt TCP reset mid-gzip rejects cleanly without uncaught 'error' on res
      const resetFetch = createSsrfGuardedFetch({
        timeoutMs: 2_000,
        lookup: async () => ['127.0.0.1'],
      })
      await assert.rejects(() => resetFetch(`http://gzip-qa.localhost:${srv.port}/reset-gzip`))

      // 3) Cancelling webStream destroys underlying gzip + res so upstream closes promptly
      const streamFetch = createSsrfGuardedStreamFetch({
        timeoutMs: 2_000,
        lookup: async () => ['127.0.0.1'],
      })
      const streamRes = await streamFetch(`http://gzip-qa.localhost:${srv.port}/cancel-gzip`)
      assert.equal(streamRes.status, 200)
      await streamRes.body?.cancel()
      const deadline = Date.now() + 1_500
      while (!cancelUpstreamClosed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(cancelUpstreamClosed, true, 'cancelling compressed webStream must destroy underlying res socket')

      await new Promise((r) => setTimeout(r, 40))
      assert.deepEqual(uncaught, [], 'compressed stream abort/reset/cancel must never emit uncaught errors')
    } finally {
      process.off('uncaughtException', onUncaught)
      for (const s of openStreams) {
        try { s.destroy() } catch { /* ignore */ }
      }
      await srv.close()
    }
  })

  test('refuses cross-origin redirects carrying API key or custom auth headers, and enforces timeout during body read', async () => {
    let evilHit = false
    const evil = await startHttpServer((_req, res) => {
      evilHit = true
      res.writeHead(200)
      res.end('leaked')
    })
    const stallAndRedir = await startHttpServer((req, res) => {
      if (req.url === '/redir') {
        res.writeHead(302, { location: `${evil.url}/steal` })
        res.end()
        return
      }
      if (req.url === '/stall-body') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write('{"partial":')
        // Intentionally never ends until client aborts
        req.on('close', () => {
          if (!res.writableEnded) res.end()
        })
        return
      }
      if (req.url === '/bad-scheme-redir') {
        res.writeHead(302, { location: 'file:///etc/passwd' })
        res.end()
        return
      }
      if (req.url === '/cred-redir') {
        res.writeHead(302, { location: `http://admin:secret@127.0.0.1:${stallAndRedir.port}/ok` })
        res.end()
        return
      }
      res.writeHead(200)
      res.end('ok')
    })

    try {
      const guarded = createSsrfGuardedFetch({ resourceUrl: `${stallAndRedir.url}/mcp` })

      for (const hdr of [
        { 'X-API-Key': 'sk_top_secret' },
        { 'Api-Key': 'ak_top_secret' },
        { 'X-Auth-Token': 'tok_top_secret' },
        { 'X-Custom-Secret': 'sec_top_secret' },
      ]) {
        await assert.rejects(
          () => guarded(`${stallAndRedir.url}/redir`, { headers: hdr }),
          (err: unknown) => err instanceof McpSsrfError && err.code === 'redirect_origin',
          `cross-origin redirect with ${Object.keys(hdr)[0]} must be refused`,
        )
      }
      assert.equal(evilHit, false)

      await assert.rejects(
        () => guarded(`${stallAndRedir.url}/bad-scheme-redir`),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'insecure',
      )
      await assert.rejects(
        () => guarded(`${stallAndRedir.url}/cred-redir`),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'embedded_credentials',
      )

      const fastTimeout = createSsrfGuardedFetch({
        resourceUrl: `${stallAndRedir.url}/mcp`,
        timeoutMs: 120,
      })
      await assert.rejects(
        () => fastTimeout(`${stallAndRedir.url}/stall-body`),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'timeout',
      )

      // Stream mode still allows open SSE body after headers arrive
      const streamGuarded = createSsrfGuardedStreamFetch({
        resourceUrl: `${stallAndRedir.url}/mcp`,
        timeoutMs: 500,
      })
      const streamRes = await streamGuarded(`${stallAndRedir.url}/stall-body`)
      assert.equal(streamRes.status, 200)
      await streamRes.body?.cancel()
    } finally {
      await stallAndRedir.close()
      await evil.close()
    }
  })

  test('SecretVault AES-256-GCM uses unique IVs, detects tampering/wrong key, and never leaks secrets in errors', () => {
    const v1 = new SecretVault(randomBytes(32))
    const v2 = new SecretVault(randomBytes(32))
    const secretVal = 'sk_live_never_appear_in_error_999'

    const c1 = encryptSecrets(v1, { apiKey: secretVal })
    const c2 = encryptSecrets(v1, { apiKey: secretVal })
    assert.ok(c1 && c2 && c1 !== c2, 'AES-256-GCM must use fresh random IV per encryption')
    assert.ok(!c1.includes(secretVal))
    assert.deepEqual(decryptSecrets(v1, c1), { apiKey: secretVal })

    // Tampered ciphertext rejected cleanly without echoing secret or ciphertext
    const rawBuf = Buffer.from(c1.slice(3), 'base64')
    rawBuf[rawBuf.length - 1] = rawBuf[rawBuf.length - 1]! ^ 0xff
    const tampered = `v1:${rawBuf.toString('base64')}`
    assert.throws(
      () => decryptSecrets(v1, tampered),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        return msg.includes('failed to decrypt') && !msg.includes(secretVal) && !msg.includes(tampered)
      },
    )

    // Key rotation mismatch throws E_INTERNAL without leaking secrets
    assert.throws(
      () => decryptSecrets(v2, c1),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'E_INTERNAL',
    )

    const tokEnc = encryptOAuthTokens(v1, { accessToken: 'at_1', refreshToken: 'rt_1', idToken: 'idt_1' })
    assert.ok(tokEnc)
    assert.deepEqual(decryptOAuthTokens(v1, tokEnc), { accessToken: 'at_1', refreshToken: 'rt_1', idToken: 'idt_1' })
    assert.throws(
      () => decryptOAuthTokens(v2, tokEnc),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'E_INTERNAL',
    )
  })

  test('renderMcpOAuthCallbackHtml escapes </script>, <, >, &, U+2028, U+2029 against XSS', () => {
    const xssPayload = '</script><script>alert("xss")</script>\u2028\u2029&<>'
    const html = renderMcpOAuthCallbackHtml({
      ok: false,
      flowId: 'oa_xss',
      serverId: 'mcp_xss',
      serverName: '<b>Evil</b>',
      errorCode: xssPayload,
      errorMessage: xssPayload,
    })

    // Only the one legitimate closing </script> tag at the end of the page may exist
    const scriptCloses = html.match(/<\/script>/gi) ?? []
    assert.equal(scriptCloses.length, 1, 'XSS payload must NOT inject extra </script> tag')
    assert.ok(!html.includes('<script>alert('), 'XSS payload must NOT inject unescaped script tag')
    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html)
    assert.ok(scriptMatch, 'callback HTML must contain postMessage script')
    assert.ok(
      !scriptMatch[1]!.includes('\u2028') && !scriptMatch[1]!.includes('\u2029'),
      'line/paragraph separators must be escaped in script JSON',
    )
    assert.ok(scriptMatch[1]!.includes('\\u003c/script\\u003e'), 'embedded JSON must unicode-escape < and >')
  })
})

describe('QA MCP Core API Security, Credentials CRLF & OAuth Races', () => {
  let env: Env
  let clientToken: string

  before(async () => {
    env = await makeEnv()
    clientToken = (await env.pairDevice('qa-sec-ui', 'client', 'full')).token
  })

  after(async () => {
    await env.close()
    await stopShared()
  })

  test('rejects CRLF injection in apiKey and bearerToken on create and patch', async () => {
    const badApiKey = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'crlf-apikey',
        name: 'CRLF API Key',
        transport: 'streamable-http',
        url: 'https://example.com/mcp',
        authType: 'api_key',
        credentials: { apiKey: { value: 'good\r\nX-Injected: evil' } },
      },
    })
    assert.equal(badApiKey.status, 400, JSON.stringify(badApiKey.body))

    const badBearer = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'crlf-bearer',
        name: 'CRLF Bearer',
        transport: 'streamable-http',
        url: 'https://example.com/mcp',
        authType: 'bearer',
        credentials: { bearerToken: { value: 'tok\nX-Evil: 1' } },
      },
    })
    assert.equal(badBearer.status, 400, JSON.stringify(badBearer.body))

    const created = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'crlf-patch',
        name: 'CRLF Patch',
        transport: 'streamable-http',
        url: 'https://example.com/mcp',
        authType: 'bearer',
        credentials: { bearerToken: { value: 'clean_tok' } },
      },
    })
    assert.equal(created.status, 201)
    const serverId = created.body.server.id as string

    const badPatch = await env.http('PATCH', `/api/v1/mcp-servers/${serverId}`, {
      token: clientToken,
      body: {
        version: 1,
        credentials: { bearerToken: { value: 'clean\r\nEvil: 1' } },
      },
    })
    assert.equal(badPatch.status, 400)
    await env.http('DELETE', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
  })

  test('enforces IPv6 [::1] and *.localhost loopback guard on /oauth/start against remote Host', async () => {
    const created = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'oauth-ipv6-guard',
        name: 'OAuth IPv6 Guard',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        authType: 'oauth2',
      },
    })
    assert.equal(created.status, 201)
    const serverId = created.body.server.id as string

    try {
      for (const loopbackOrigin of ['http://[::1]:5173', 'http://app.localhost:5173']) {
        // Use Fastify inject so the custom Host header is not stripped by WHATWG fetch forbidden-header rules
        const res = await env.app.inject({
          method: 'POST',
          url: `/api/v1/mcp-servers/${serverId}/oauth/start`,
          headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
            host: 'hub.example.com',
          },
          payload: { origin: loopbackOrigin },
        })
        const body = res.json() as { error?: { code?: string } }
        assert.equal(body.error?.code, 'E_CONNECTOR_CONFIG', `expected E_CONNECTOR_CONFIG for origin ${loopbackOrigin}, got ${res.statusCode} ${JSON.stringify(body)}`)
      }
    } finally {
      await env.http('DELETE', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
    }
  })

  test('OAuth callback escapes XSS with nosniff/no-referrer headers, finishManual validates URLs/fragments, and rejects CRLF OAuth tokens', async () => {
    let returnPoisonToken = false
    let echoClientSecretOnError = false

    const authSrv = await startHttpServer(async (req, res) => {
      if (req.url === '/mcp' && req.method === 'POST') {
        res.writeHead(401, {
          'www-authenticate': `Bearer resource_metadata="${authSrv.url}/.well-known/oauth-protected-resource"`,
        })
        res.end()
        return
      }
      if (req.url === '/.well-known/oauth-protected-resource') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ resource: `${authSrv.url}/mcp`, authorization_servers: [authSrv.url] }))
        return
      }
      if (req.url === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: authSrv.url,
            authorization_endpoint: `${authSrv.url}/authorize`,
            token_endpoint: `${authSrv.url}/token`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['client_secret_post'],
          }),
        )
        return
      }
      if (req.url === '/token' && req.method === 'POST') {
        const raw = await readText(req)
        const form = new URLSearchParams(raw)
        if (echoClientSecretOnError) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: 'invalid_grant',
              error_description: `rejected secret=${form.get('client_secret') ?? ''}`,
            }),
          )
          return
        }
        if (returnPoisonToken) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              access_token: 'tok\r\nX-Injected: 1',
              token_type: 'Bearer\r\nEvil: 2',
              expires_in: 3600,
            }),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: 'at_clean_ok',
            refresh_token: 'rt_clean_ok',
            token_type: 'bearer',
            expires_in: 3600,
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    const created = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'oauth-qa-sec',
        name: 'OAuth QA Sec',
        transport: 'streamable-http',
        url: `${authSrv.url}/mcp`,
        authType: 'oauth2',
        authConfig: { oauthMode: 'preconfigured', clientId: 'cid-qa-1' },
        credentials: { oauthClientSecret: { value: 'csec_super_secret_qa_7788' } },
      },
    })
    assert.equal(created.status, 201)
    const serverId = created.body.server.id as string

    try {
      // 1) Callback XSS test + security headers
      const s1 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
        token: clientToken,
        body: {},
      })
      assert.equal(s1.status, 200, JSON.stringify(s1.body))
      const state1 = new URL(s1.body.authorizationUrl as string).searchParams.get('state')!
      const cbRes = await fetch(
        `${env.base}/api/v1/mcp-servers/oauth/callback?state=${encodeURIComponent(state1)}&error=${encodeURIComponent('</script><script>alert(1)</script>')}`,
      )
      assert.equal(cbRes.status, 400)
      assert.equal(cbRes.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(cbRes.headers.get('referrer-policy'), 'no-referrer')
      assert.equal(cbRes.headers.get('cache-control'), 'no-store')
      const cbHtml = await cbRes.text()
      assert.equal((cbHtml.match(/<\/script>/gi) ?? []).length, 1)
      assert.ok(!cbHtml.includes('<script>alert(1)'))

      // 2) finishManual malformed URL returns 400 E_VALIDATION (not 500)
      const s2 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
        token: clientToken,
        body: { mode: 'manual' },
      })
      assert.equal(s2.status, 200)
      const badManual = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/finish`, {
        token: clientToken,
        body: { flowId: s2.body.flowId, callbackUrl: 'http://[invalid-url' },
      })
      assert.equal(badManual.status, 400)
      assert.equal(badManual.body.error.code, 'E_VALIDATION')

      // 3) finishManual query string with trailing #fragment succeeds cleanly
      const state2 = new URL(s2.body.authorizationUrl as string).searchParams.get('state')!
      const okManual = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/finish`, {
        token: clientToken,
        body: { flowId: s2.body.flowId, callbackUrl: `?code=ok_code&state=${encodeURIComponent(state2)}#_=_` },
      })
      assert.equal(okManual.status, 200, JSON.stringify(okManual.body))
      assert.equal(okManual.body.ok, true)
      assert.equal(okManual.body.authStatus, 'authorized')

      // 4) Poisoned CRLF access_token / token_type rejected during exchange
      returnPoisonToken = true
      const s3 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
        token: clientToken,
        body: { mode: 'manual' },
      })
      const state3 = new URL(s3.body.authorizationUrl as string).searchParams.get('state')!
      const poisonRes = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/finish`, {
        token: clientToken,
        body: { flowId: s3.body.flowId, callbackUrl: `?code=poison&state=${encodeURIComponent(state3)}` },
      })
      assert.equal(poisonRes.status, 200)
      assert.equal(poisonRes.body.ok, false, 'CRLF-poisoned OAuth token must be rejected')
      returnPoisonToken = false

      // 5) Echoed client_secret in AS error is redacted from response and DB last_error
      echoClientSecretOnError = true
      const s4 = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/start`, {
        token: clientToken,
        body: { mode: 'manual' },
      })
      const state4 = new URL(s4.body.authorizationUrl as string).searchParams.get('state')!
      const errRes = await env.http('POST', `/api/v1/mcp-servers/${serverId}/oauth/finish`, {
        token: clientToken,
        body: { flowId: s4.body.flowId, callbackUrl: `?code=fail&state=${encodeURIComponent(state4)}` },
      })
      assert.equal(errRes.body.ok, false)
      assert.ok(!JSON.stringify(errRes.body).includes('csec_super_secret_qa_7788'), 'client_secret must be redacted from finishManual response')
      const srvAfter = await env.http('GET', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
      assert.ok(!JSON.stringify(srvAfter.body).includes('csec_super_secret_qa_7788'), 'client_secret must be redacted from server lastError')
    } finally {
      await env.http('DELETE', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
      await authSrv.close()
    }
  })

  test('refreshOnUnauthorized handles stale in-flight refresh from prior grant_version without falsely returning null', async () => {
    let releaseFirstRefresh!: () => void
    const firstRefreshGate = new Promise<void>((r) => { releaseFirstRefresh = r })
    let refreshCalls = 0

    const authSrv = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        refreshCalls++
        const body = new URLSearchParams(await readText(req))
        const rt = body.get('refresh_token')
        if (rt === 'rt_old_grant') {
          await firstRefreshGate
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ access_token: 'at_stale_should_discard', refresh_token: 'rt_stale', token_type: 'Bearer', expires_in: 3600 }))
          return
        }
        if (rt === 'rt_new_grant') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ access_token: 'at_new_refreshed', refresh_token: 'rt_new_grant_2', token_type: 'Bearer', expires_in: 3600 }))
          return
        }
      }
      res.writeHead(404)
      res.end()
    })

    const created = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'oauth-race-qa',
        name: 'OAuth Race QA',
        transport: 'streamable-http',
        url: `${authSrv.url}/mcp`,
        authType: 'oauth2',
        authConfig: { oauthMode: 'preconfigured', clientId: 'cid-race' },
      },
    })
    assert.equal(created.status, 201)
    const serverId = created.body.server.id as string

    const oauth = new McpOAuthService({
      db: env.db,
      hub: env.hub,
      cfg: env.cfg,
      log: env.core.mcp.log,
      vault: env.core.mcp.vault,
    })

    try {
      const meta = {
        issuer: authSrv.url,
        redirectUri: `${env.base}/api/v1/mcp-servers/oauth/callback`,
        resource: `${authSrv.url}/mcp`,
        metadata: {
          issuer: authSrv.url,
          authorization_endpoint: `${authSrv.url}/authorize`,
          token_endpoint: `${authSrv.url}/token`,
          response_types_supported: ['code'],
        },
        client: {
          client_id: 'cid-race',
          token_endpoint_auth_method: 'none',
          issuer: authSrv.url,
          redirectUri: `${env.base}/api/v1/mcp-servers/oauth/callback`,
          mode: 'preconfigured',
        },
      }
      // Seed grant_version=1 with near-expired old token
      const oldTokEnc = encryptOAuthTokens(env.core.mcp.vault, {
        accessToken: 'at_old_grant',
        refreshToken: 'rt_old_grant',
        expiresAt: Date.now() + 5_000,
      })
      await env.db.query(
        `UPDATE mcp_server_credentials SET oauth_tokens_enc = $2, oauth_meta_json = $3::jsonb, grant_version = 1 WHERE server_id = $1`,
        [serverId, oldTokEnc, JSON.stringify(meta)],
      )

      // Start old refresh (blocks on firstRefreshGate)
      const oldRefreshPromise = oauth.getUsableAccessToken(serverId)
      while (refreshCalls < 1) await new Promise((r) => setTimeout(r, 10))

      // Simulate concurrent re-auth bumping grant_version -> 2 with new tokens
      const newTokEnc = encryptOAuthTokens(env.core.mcp.vault, {
        accessToken: 'at_new_grant',
        refreshToken: 'rt_new_grant',
        expiresAt: Date.now() + 3_600_000,
      })
      await env.db.query(
        `UPDATE mcp_server_credentials SET oauth_tokens_enc = $2, grant_version = 2 WHERE server_id = $1`,
        [serverId, newTokEnc],
      )

      // Now a caller gets 401 on at_new_grant while oldRefreshPromise is still in-flight!
      const reactivePromise = oauth.refreshOnUnauthorized(serverId, 'at_new_grant')
      await new Promise((r) => setTimeout(r, 20))
      releaseFirstRefresh()

      await oldRefreshPromise
      const fresh = await reactivePromise
      assert.ok(fresh, 'refreshOnUnauthorized must NOT return null after stale grant_version refresh aborts')
      assert.equal(fresh.accessToken, 'at_new_refreshed')
      assert.equal(refreshCalls, 2)
    } finally {
      await env.http('DELETE', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
      await authSrv.close()
    }
  })

  test('probe error redacts oauth idToken alongside all other credentials', async () => {
    const idTokenSecret = 'eyJ_fake_id_token_secret_987654321'
    const echoSrv = await startHttpServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(`upstream failed while validating ${idTokenSecret}`)
    })
    const created = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'probe-redact-idt',
        name: 'Probe Redact IDToken',
        transport: 'streamable-http',
        url: `${echoSrv.url}/mcp`,
        authType: 'oauth2',
      },
    })
    assert.equal(created.status, 201)
    const serverId = created.body.server.id as string

    try {
      const tokEnc = encryptOAuthTokens(env.core.mcp.vault, {
        accessToken: 'at_probe_secret_1234',
        refreshToken: 'rt_probe_secret_5678',
        idToken: idTokenSecret,
        expiresAt: Date.now() + 3_600_000,
      })
      await env.db.query(
        `UPDATE mcp_server_credentials SET oauth_tokens_enc = $2 WHERE server_id = $1`,
        [serverId, tokEnc],
      )

      const res = await env.http('POST', `/api/v1/mcp-servers/${serverId}/test`, {
        token: clientToken,
        body: {},
      })
      assert.equal(res.status, 200)
      assert.equal(res.body.ok, false)
      assert.ok(!JSON.stringify(res.body).includes(idTokenSecret), 'idToken must be redacted from probe error response')
    } finally {
      await env.http('DELETE', `/api/v1/mcp-servers/${serverId}`, { token: clientToken })
      await echoSrv.close()
    }
  })
})
