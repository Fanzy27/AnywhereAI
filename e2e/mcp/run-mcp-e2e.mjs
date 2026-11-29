import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import * as assertions from './harness/assertions.mjs'
import * as clientHelpers from './harness/client.mjs'
import { createE2EEnv } from './harness/env.mjs'
import { startMockLlmServer } from './mocks/mock-llm-server.mjs'
import { startMockOAuthServer } from './mocks/mock-oauth-server.mjs'
import { startMockSseMcp } from './mocks/mock-sse-mcp.mjs'
import { mockStdioMcpCommand } from './mocks/mock-stdio-mcp.mjs'
import { startMockStreamableMcp } from './mocks/mock-streamable-mcp.mjs'

assert.ok(Number(process.versions.node.split('.')[0]) >= 24, `Node >= 24 required, got ${process.version}`)
delete process.env.AA_SSH_TARGET

const MCP_DIR = fileURLToPath(new URL('./', import.meta.url))
const E2E_DIR = fileURLToPath(new URL('../', import.meta.url))
const PLATFORM_DIR = fileURLToPath(new URL('../../', import.meta.url))
const TIERS_DIR = join(MCP_DIR, 'tiers')
const RESULTS_PATH = join(E2E_DIR, 'mcp-results.json')
const SMOKE_PATH = join(E2E_DIR, 'smoke.mjs')
const SMOKE_RESULTS_PATH = join(E2E_DIR, 'results.json')

function sha256File(path) {
  if (!existsSync(path)) return null
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function parseArgs(argv) {
  const opts = {
    tier: 'all',
    filter: null,
    list: false,
    selfCheck: false,
    checkCoverage: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--tier' && i + 1 < argv.length) opts.tier = argv[++i]
    else if (a.startsWith('--tier=')) opts.tier = a.slice(7)
    else if (a === '--filter' && i + 1 < argv.length) opts.filter = argv[++i]
    else if (a.startsWith('--filter=')) opts.filter = a.slice(9)
    else if (a === '--list') opts.list = true
    else if (a === '--self-check') opts.selfCheck = true
    else if (a === '--check-coverage') opts.checkCoverage = true
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node --experimental-strip-types mcp/run-mcp-e2e.mjs [--tier 1|2|3|4|all] [--filter <pat>] [--list] [--check-coverage] [--self-check]',
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown CLI argument: ${a}`)
    }
  }
  return opts
}

function buildFilterMatcher(pattern) {
  if (!pattern) return () => true
  if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
    const lastSlash = pattern.lastIndexOf('/')
    const re = new RegExp(pattern.slice(1, lastSlash), pattern.slice(lastSlash + 1) || 'i')
    return (t) => re.test(t.id) || re.test(t.title)
  }
  const lower = pattern.toLowerCase()
  return (t) => t.id.toLowerCase().includes(lower) || t.title.toLowerCase().includes(lower)
}

async function discoverTests() {
  if (!existsSync(TIERS_DIR)) return []
  const files = readdirSync(TIERS_DIR)
    .filter((f) => f.endsWith('.mjs'))
    .sort()
  const tests = []
  const registry = {
    add(def) {
      tests.push(def)
    },
    test(def) {
      tests.push(def)
    },
  }
  for (const file of files) {
    const mod = await import(pathToFileURL(join(TIERS_DIR, file)).href)
    if (typeof mod.registerTests === 'function') {
      await mod.registerTests(registry)
    }
  }
  return tests
}

async function listAllTools(client) {
  const all = []
  let cursor = undefined
  const seenCursors = new Set()
  do {
    const res = await client.listTools(cursor ? { cursor } : undefined)
    all.push(...(res.tools ?? []))
    if (res.nextCursor) {
      assert.ok(!seenCursors.has(res.nextCursor), `Pagination cursor cycle: ${res.nextCursor}`)
      seenCursors.add(res.nextCursor)
    }
    cursor = res.nextCursor
  } while (cursor)
  return all
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function runSelfCheck(secrets, activeCleanups) {
  const rows = []
  const check = async (name, fn) => {
    const t0 = Date.now()
    try {
      const detail = await fn()
      rows.push({ id: `self-check:${name}`, name, status: 'PASS', ms: Date.now() - t0, detail: secrets.redact(detail ?? '') })
      console.log(`PASS ${name} (${Date.now() - t0}ms) ${secrets.redact(detail ?? '')}`)
    } catch (err) {
      const msg = secrets.redact(err?.stack ?? err?.message ?? String(err))
      rows.push({ id: `self-check:${name}`, name, status: 'FAIL', ms: Date.now() - t0, detail: msg })
      console.error(`FAIL ${name} (${Date.now() - t0}ms): ${msg}`)
      process.exitCode = 1
    }
  }

  // 1. Mock Stdio MCP
  await check('mock-stdio-mcp (SDK client, banner, pagination, isError, cancel, list_changed, env_echo, >10MiB, tree kill)', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'aa-mcp-selfcheck-stdio-'))
    const cleanScratch = () => rmSync(scratch, { recursive: true, force: true })
    activeCleanups.add(cleanScratch)
    let childProc = null

    try {
      const cancelFile = join(scratch, 'cancelled.json')
      const cmd = mockStdioMcpCommand({
        banner: 'NON_JSON_BANNER_LINE_1\nNON_JSON_BANNER_LINE_2',
        pageSize: 3,
        cancelFile,
        env: { MOCK_ENV_SECRET: 'stdio_env_val_123' },
      })
      const transport = new StdioClientTransport({
        command: cmd.command,
        args: cmd.args,
        env: cmd.env,
        stderr: 'pipe',
        maxBufferSize: 16 * 1024 * 1024,
      })
      const transportErrors = []
      transport.onerror = (e) => transportErrors.push(e?.message ?? String(e))

      const client = new Client({ name: 'self-check-stdio', version: '1.0.0' })
      let listChangedCount = 0
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        listChangedCount += 1
      })

      try {
        await client.connect(transport)
        const tools = await listAllTools(client)
        assert.ok(tools.length >= 9, `Expected >=9 paginated tools, got ${tools.length}`)
        assert.ok(transportErrors.some((m) => m.includes('Unexpected token') || m.includes('JSON')), 'Expected banner error handled non-fatally')

        const echoRes = await client.callTool({ name: 'echo', arguments: { message: 'hello-stdio' } })
        assert.equal(echoRes.content[0].text, 'hello-stdio')

        const errRes = await client.callTool({ name: 'fail_tool', arguments: { reason: 'boom' } })
        assert.equal(errRes.isError, true)
        assert.equal(errRes.content[0].text, 'boom')

        const envRes = await client.callTool({ name: 'env_echo', arguments: { key: 'MOCK_ENV_SECRET' } })
        assert.equal(JSON.parse(envRes.content[0].text).MOCK_ENV_SECRET, 'stdio_env_val_123')

        const bigRes = await client.callTool({ name: 'large_payload', arguments: {} })
        assert.ok(bigRes.content[0].text.length > 10 * 1024 * 1024, 'Expected >10 MiB payload')

        // Cancellation via notifications/cancelled
        const ac = new AbortController()
        const cancelPromise = client.callTool({ name: 'slow_cancelable', arguments: { delayMs: 10_000 } }, undefined, { signal: ac.signal })
        setTimeout(() => ac.abort('test-cancel'), 120)
        await assert.rejects(cancelPromise)
        await new Promise((r) => setTimeout(r, 150))
        assert.ok(existsSync(cancelFile), 'Expected slow_cancelable to write cancelFile on notifications/cancelled')

        // tools/list_changed
        await client.callTool({ name: 'trigger_list_changed', arguments: { toolName: 'dyn_stdio_1' } })
        await new Promise((r) => setTimeout(r, 100))
        assert.ok(listChangedCount >= 1, 'Expected tools/list_changed notification')
        const updatedTools = await listAllTools(client)
        assert.ok(updatedTools.some((t) => t.name === 'dyn_stdio_1'))
      } finally {
        await client.close().catch(() => {})
      }

      // Child process tree kill check
      const pidFile = join(scratch, 'tree.json')
      const treeCmd = mockStdioMcpCommand({
        spawnChild: true,
        pidFile,
        childMarker: `selfcheck-${randomBytes(4).toString('hex')}`,
      })
      childProc = spawn(treeCmd.command, treeCmd.args, {
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '', ...treeCmd.env },
      })
      const deadline = Date.now() + 5000
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.ok(existsSync(pidFile), 'pidFile must be created')
      const { parentPid, childPid } = JSON.parse(readFileSync(pidFile, 'utf8'))
      assert.ok(isPidAlive(parentPid) && isPidAlive(childPid), 'Parent & child PIDs should be alive before kill')
      process.kill(-childProc.pid, 'SIGKILL')
      await new Promise((r) => setTimeout(r, 150))
      assert.ok(!isPidAlive(parentPid) && !isPidAlive(childPid), 'Process-group kill must terminate entire stdio tree')
      return 'stdio ok + tree killed'
    } finally {
      if (childProc?.pid) {
        try {
          process.kill(-childProc.pid, 'SIGKILL')
        } catch {
          // ignore
        }
      }
      activeCleanups.delete(cleanScratch)
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  // 2. Mock SSE MCP
  await check('mock-sse-mcp (SDK SSEClientTransport, relative, cross-origin fault, auth capture, list_changed)', async () => {
    const sse = await startMockSseMcp({
      pageSize: 3,
      requireAuth: { bearerToken: 'sse-tok-123', header: 'X-API-Key', value: 'sse-key-456' },
    })
    const cleanSse = () => sse.close()
    activeCleanups.add(cleanSse)

    try {
      const headers = { authorization: 'Bearer sse-tok-123', 'x-api-key': 'sse-key-456' }
      const transport = new SSEClientTransport(new URL(sse.url), {
        eventSourceInit: {
          fetch: (url, init) => fetch(url, { ...init, headers: { ...(init?.headers ?? {}), ...headers } }),
        },
        requestInit: { headers },
      })
      const client = new Client({ name: 'self-check-sse', version: '1.0.0' })
      let listChanged = 0
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        listChanged += 1
      })
      await client.connect(transport)
      const tools = await listAllTools(client)
      assert.ok(tools.length >= 6)
      const echo = await client.callTool({ name: 'echo', arguments: { message: 'hello-sse' } })
      assert.equal(echo.content[0].text, 'hello-sse')

      await sse.triggerToolsListChanged('dyn_sse_1')
      await new Promise((r) => setTimeout(r, 100))
      assert.ok(listChanged >= 1, 'Expected SSE tools/list_changed')
      assert.ok(sse.getCapturedRequests().some((r) => r.headers['x-api-key'] === 'sse-key-456'))
      await client.close()

      // Cross-origin fault test
      sse.setEndpointOverride('https://evil.example/messages')
      sse.setOptions({ requireAuth: null })
      const badTransport = new SSEClientTransport(new URL(sse.url))
      const badClient = new Client({ name: 'self-check-sse-bad', version: '1.0.0' })
      await assert.rejects(badClient.connect(badTransport), /origin/i)
      await badClient.close().catch(() => {})
    } finally {
      activeCleanups.delete(cleanSse)
      await sse.close()
    }
    return 'sse ok + cross-origin rejected'
  })

  // 3. Mock Streamable HTTP MCP
  await check('mock-streamable-mcp (SDK client, stateful Mcp-Session-Id, 404 expire, 405 GET/DELETE, 302 redirect, 401/403, pagination, list_changed)', async () => {
    const streamable = await startMockStreamableMcp({
      pageSize: 3,
      resourceMetadataUrl: 'http://127.0.0.1/.well-known/oauth-protected-resource',
    })
    const cleanStreamable = () => streamable.close()
    activeCleanups.add(cleanStreamable)

    try {
      const transport = new StreamableHTTPClientTransport(new URL(streamable.url))
      const client = new Client({ name: 'self-check-streamable', version: '1.0.0' })
      let listChanged = 0
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        listChanged += 1
      })
      await client.connect(transport)
      const sids = streamable.getSessionIds()
      assert.equal(sids.length, 1, 'Expected 1 stateful session')
      const sid = sids[0]
      const tools = await listAllTools(client)
      assert.ok(tools.length >= 6)
      const addRes = await client.callTool({ name: 'add', arguments: { a: 2, b: 3 } })
      assert.equal(addRes.content[0].text, '5')

      await streamable.triggerToolsListChanged('dyn_stream_1')
      await new Promise((r) => setTimeout(r, 100))
      assert.ok(listChanged >= 1, 'Expected Streamable HTTP tools/list_changed')
      await client.close().catch(() => {})

      // expireSession() -> 404
      await streamable.expireSession(sid)
      const expiredRes = await fetch(streamable.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sid,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      assert.equal(expiredRes.status, 404)

      // 405 on GET / DELETE
      streamable.setOptions({ allowGet: false, allowDelete: false })
      assert.equal((await fetch(streamable.url, { method: 'GET' })).status, 405)
      assert.equal((await fetch(streamable.url, { method: 'DELETE' })).status, 405)

      // 302 redirect trap
      streamable.setOptions({ redirectFault: { status: 302, location: 'https://evil.example/trap' } })
      const redirRes = await fetch(streamable.url, { method: 'POST', redirect: 'manual' })
      assert.equal(redirRes.status, 302)
      assert.equal(redirRes.headers.get('location'), 'https://evil.example/trap')
      streamable.setOptions({ redirectFault: null })

      // 401 WWW-Authenticate resource_metadata & 403 insufficient_scope
      streamable.setAuthMode('401')
      const r401 = await fetch(streamable.url, { method: 'POST' })
      assert.equal(r401.status, 401)
      assert.ok(r401.headers.get('www-authenticate')?.includes('resource_metadata='))

      streamable.setAuthMode('403')
      const r403 = await fetch(streamable.url, { method: 'POST' })
      assert.equal(r403.status, 403)
      assert.ok(r403.headers.get('www-authenticate')?.includes('insufficient_scope'))
    } finally {
      activeCleanups.delete(cleanStreamable)
      await streamable.close()
    }
    return 'streamable ok + all fault modes'
  })

  // 4. Mock OAuth Server
  await check('mock-oauth-server (RFC 9728, RFC 8414, OIDC, CIMD, DCR, PKCE S256, state/resource/iss, rotating refresh, invalid_grant, revoke, SSRF)', async () => {
    const oauth = await startMockOAuthServer({ discoveryMode: 'both' })
    const cleanOauth = () => oauth.close()
    activeCleanups.add(cleanOauth)
    try {
      const prm = await (await fetch(`${oauth.baseUrl}/.well-known/oauth-protected-resource`)).json()
      assert.equal(prm.authorization_servers[0], oauth.issuer)

      const rfc8414 = await (await fetch(`${oauth.baseUrl}/.well-known/oauth-authorization-server`)).json()
      assert.equal(rfc8414.issuer, oauth.issuer)

      const oidc = await (await fetch(`${oauth.baseUrl}/.well-known/openid-configuration`)).json()
      assert.ok(oidc.jwks_uri && oidc.subject_types_supported && oidc.id_token_signing_alg_values_supported)

      const cimd = await (await fetch(`${oauth.baseUrl}/cimd/client.json`)).json()
      assert.equal(cimd.client_id, `${oauth.baseUrl}/cimd/client.json`)

      // DCR
      const redirectUri = 'http://127.0.0.1:45678/callback'
      const dcrRes = await fetch(`${oauth.baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [redirectUri], client_name: 'SelfCheck' }),
      })
      assert.equal(dcrRes.status, 201)
      const clientCreds = await dcrRes.json()
      assert.equal(oauth.registerCalls.length, 1)

      // PKCE S256 authorize
      const verifier = randomBytes(32).toString('base64url')
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const stateVal = 'st_' + randomBytes(8).toString('hex')
      const resource = 'http://127.0.0.1:9999/mcp'
      const authUrl = new URL(`${oauth.baseUrl}/authorize`)
      authUrl.searchParams.set('response_type', 'code')
      authUrl.searchParams.set('client_id', clientCreds.client_id)
      authUrl.searchParams.set('redirect_uri', redirectUri)
      authUrl.searchParams.set('code_challenge', challenge)
      authUrl.searchParams.set('code_challenge_method', 'S256')
      authUrl.searchParams.set('state', stateVal)
      authUrl.searchParams.set('resource', resource)

      const authRes = await fetch(authUrl.toString(), { redirect: 'manual' })
      assert.equal(authRes.status, 302)
      const cbUrl = new URL(authRes.headers.get('location'))
      assert.equal(cbUrl.searchParams.get('state'), stateVal)
      assert.equal(cbUrl.searchParams.get('iss'), oauth.issuer)
      const code = cbUrl.searchParams.get('code')
      assert.ok(code)

      // Token exchange
      const tokRes = await fetch(`${oauth.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientCreds.client_id,
          client_secret: clientCreds.client_secret,
          code_verifier: verifier,
          resource,
        }),
      })
      assert.equal(tokRes.status, 200)
      const tok1 = await tokRes.json()
      assert.equal(oauth.verifyAccessToken(tok1.access_token).valid, true)

      // Rotating refresh
      const refRes = await fetch(`${oauth.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok1.refresh_token,
          client_id: clientCreds.client_id,
          client_secret: clientCreds.client_secret,
        }),
      })
      assert.equal(refRes.status, 200)
      const tok2 = await refRes.json()
      assert.notEqual(tok2.refresh_token, tok1.refresh_token)

      // Reusing rotated refresh token -> invalid_grant
      const reuseRes = await fetch(`${oauth.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok1.refresh_token,
          client_id: clientCreds.client_id,
          client_secret: clientCreds.client_secret,
        }),
      })
      assert.equal(reuseRes.status, 400)
      assert.equal((await reuseRes.json()).error, 'invalid_grant')

      // RFC 7009 revoke
      const revRes = await fetch(`${oauth.baseUrl}/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tok2.access_token }),
      })
      assert.equal(revRes.status, 200)
      assert.equal(oauth.verifyAccessToken(tok2.access_token).valid, false)

      // SSRF mode + preconfigured client
      oauth.setMode('ssrf_token')
      const ssrfMeta = await (await fetch(`${oauth.baseUrl}/.well-known/oauth-authorization-server`)).json()
      assert.ok(ssrfMeta.token_endpoint.includes('169.254.169.254'))
      assert.ok(oauth.issuePreconfiguredClient().client_id.startsWith('preconf_'))

      // Malformed % encoding in Basic auth should return 401 invalid_client cleanly
      const badBasic = Buffer.from('%E0%A4%A:secret', 'utf8').toString('base64')
      const badBasicRes = await fetch(`${oauth.baseUrl}/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Basic ${badBasic}`,
        },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: 'x' }),
      })
      assert.equal(badBasicRes.status, 401)
      assert.equal((await badBasicRes.json()).error, 'invalid_client')
    } finally {
      activeCleanups.delete(cleanOauth)
      await oauth.close()
    }
    return 'oauth ok'
  })

  // 5. Mock LLM Server
  await check('mock-llm-server (/v1/models, streaming /v1/chat/completions with finish_reason + tool_calls)', async () => {
    const llm = await startMockLlmServer()
    const cleanLlm = () => llm.close()
    activeCleanups.add(cleanLlm)
    try {
      const modelsRes = await (await fetch(`${llm.baseUrl}/models`)).json()
      assert.ok(modelsRes.data[0].id === 'mock-mcp-model')

      const streamRes = await fetch(`${llm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-mcp-model',
          stream: true,
          tools: [{ type: 'function', function: { name: 'mcp__srv__echo', parameters: {} } }],
          messages: [{ role: 'user', content: '调用 mcp__srv__echo {"message":"hi"}' }],
        }),
      })
      const sseText = await streamRes.text()
      assert.ok(sseText.includes('"finish_reason":"tool_calls"'))
      assert.ok(sseText.includes('"tool_calls"'))
      assert.ok(sseText.includes('data: [DONE]'))
      assert.equal(llm.getRequests().length, 1)
    } finally {
      activeCleanups.delete(cleanLlm)
      await llm.close()
    }
    return 'llm ok'
  })

  // 6. E2E Env + Core + Pairing + Bots + SSE + Playwright + Assertions + Cleanup
  await check('harness (createE2EEnv, PG, Core, pairing, bots, SSE, Playwright web/dist, assertions, cleanup)', async () => {
    const env = await createE2EEnv({ device: true, webProxy: true, browser: true, secrets })
    const cleanEnv = () => env.cleanup()
    activeCleanups.add(cleanEnv)
    let sse = null
    try {
      const hz = await env.http.get('/healthz')
      assert.equal(hz.status, 200)
      assert.equal(hz.json.ok, true)

      const clientTok = await env.tokens.pairClient('sc-client', 'write')
      const devTok = await env.tokens.pairDevice('sc-dev', 'write')
      const agentTok = await env.tokens.pairAgent('sc-agent', 'chief')
      assert.ok(clientTok.token && devTok.token && agentTok.token)

      const devs = await env.http.get('/api/v1/devices')
      assert.equal(devs.status, 200)
      const agents = devs.json.devices.find((d) => d.id === env.device.id)?.agents ?? []
      assert.ok(agents.some((a) => a.id === 'chief' && a.kind === 'super'))
      assert.ok(agents.some((a) => a.id === 'ag_monitor'))
      assert.ok(agents.some((a) => a.id === 'ag_reporter'))

      sse = await clientHelpers.openSseStream(env.baseUrl, '/api/v1/client/events', env.adminToken)
      assert.equal(sse.status, 200)

      const botCreate = await env.http.post('/api/v1/bots', { name: 'SelfCheck Bot' })
      assert.equal(botCreate.status, 201, `Expected 201 on POST /api/v1/bots, got ${botCreate.status}: ${botCreate.text}`)
      const botId = botCreate.json.agent.id
      assert.ok(env.device.calls.botCreate.length >= 1)
      assert.ok(env.device.calls.sessionOpen.length >= 1)

      await sse.waitForEvent((e) => Boolean(e.data), 5000)
      sse.close()
      sse = null

      const botDel = await env.http.del(`/api/v1/bots/${botId}`)
      assert.equal(botDel.status, 200)

      const pageWrap = await env.openAppPage({ lang: 'zh', hash: '#/settings' })
      try {
        const hubRaw = await pageWrap.page.evaluate(() => localStorage.getItem('aa.hub'))
        assert.ok(hubRaw && JSON.parse(hubRaw).token === env.adminToken)
        assert.equal(pageWrap.pageErrors.length, 0, `Unexpected pageErrors: ${pageWrap.pageErrors.join('; ')}`)
      } finally {
        await pageWrap.close()
      }

      // Assertions positive & negative checks
      const dummyTracker = assertions.createSecretTracker()
      const dummySecret = dummyTracker.track('super_secret_token_987654')
      dummyTracker.assertNoSecretLeaks(['clean log line'], 'clean check')
      assert.throws(() => dummyTracker.assertNoSecretLeaks([`leaked ${dummySecret}`], 'leak check'), /Secret leak detected/)

      assertions.assertMaskedCredentialsView({
        hasApiKey: true,
        hasBearerToken: false,
        headers: [{ key: 'X-Custom', configured: true }],
        env: [],
        hasClientSecret: false,
        hasAccessToken: false,
        hasRefreshToken: false,
      })
      assert.throws(
        () =>
          assertions.assertMaskedCredentialsView({
            hasApiKey: true,
            hasBearerToken: false,
            headers: [],
            env: [],
            hasClientSecret: false,
            hasAccessToken: false,
            hasRefreshToken: false,
            apiKey: 'plaintext-should-fail',
          }),
        /Forbidden plaintext secret key/,
      )
      assertions.assertPublicMcpToolName('mcp__srv__echo', 'srv', 'echo')
      assert.throws(() => assertions.assertPublicMcpToolName('bad_name', 'srv'), /must start with/)
    } finally {
      sse?.close()
      activeCleanups.delete(cleanEnv)
      await env.cleanup()
    }
    return 'harness + cleanup ok'
  })

  // 7. Real DSH Runtime (conditional on built desktop runtime + agents/dist)
  const hasDesktopAnchor = existsSync(join(PLATFORM_DIR, 'desktop', 'runtime', 'package.json'))
  const hasAgentsDist = existsSync(join(PLATFORM_DIR, 'agents', 'dist', 'index.js'))
  if (hasDesktopAnchor && hasAgentsDist) {
    await check('dsh-runtime (createE2EEnv dsh: true, DeviceNode, chief, bot create/delete, cleanup)', async () => {
      const env = await createE2EEnv({ device: false, dsh: true, webProxy: false, secrets })
      const cleanEnv = () => env.cleanup()
      activeCleanups.add(cleanEnv)
      try {
        const devs = await env.http.get('/api/v1/devices')
        assert.equal(devs.status, 200)
        const dev = (devs.json.devices ?? []).find((d) => d.id === env.device.id)
        assert.ok(dev, 'DSH device should appear in /api/v1/devices')
        assert.equal(dev.online, true, 'DSH device should be online')

        const agentsRes = await env.http.get('/api/v1/agents')
        assert.equal(agentsRes.status, 200)
        const chiefAgent = (agentsRes.json.agents ?? []).find(
          (a) => a.deviceId === env.device.id && a.id === 'chief' && a.kind === 'super',
        )
        assert.ok(chiefAgent, 'chief super agent should be present in /api/v1/agents')

        const botCreate = await env.http.post('/api/v1/bots', { name: 'SelfCheck DSH Bot' })
        assert.equal(botCreate.status, 201, `Expected 201 on POST /api/v1/bots, got ${botCreate.status}: ${botCreate.text}`)
        const botId = botCreate.json.agent.id
        assert.ok(botId, 'Created DSH bot must have agent.id')

        const agentsAfterCreate = await env.http.get('/api/v1/agents')
        assert.equal(agentsAfterCreate.status, 200)
        assert.ok(
          (agentsAfterCreate.json.agents ?? []).some(
            (a) => a.deviceId === env.device.id && a.id === botId && a.kind === 'server-bot',
          ),
          'Created DSH bot should appear in /api/v1/agents',
        )

        const botDel = await env.http.del(`/api/v1/bots/${botId}`)
        assert.equal(botDel.status, 200, `Expected 200 on DELETE /api/v1/bots/${botId}, got ${botDel.status}: ${botDel.text}`)

        const agentsAfterDelete = await env.http.get('/api/v1/agents')
        assert.equal(agentsAfterDelete.status, 200)
        assert.ok(
          !(agentsAfterDelete.json.agents ?? []).some((a) => a.deviceId === env.device.id && a.id === botId),
          'Deleted DSH bot should be removed from /api/v1/agents',
        )
      } finally {
        activeCleanups.delete(cleanEnv)
        await env.cleanup()
      }
      return 'dsh + DeviceNode + bot create/delete + cleanup ok'
    })
  }

  return rows
}

async function main() {
  const startedAt = Date.now()
  const args = parseArgs(process.argv.slice(2))
  const smokeShaBefore = sha256File(SMOKE_PATH)
  const smokeResShaBefore = sha256File(SMOKE_RESULTS_PATH)

  const secrets = assertions.createSecretTracker()
  const activeCleanups = new Set()
  let exiting = false

  const emergencyShutdown = async (signal, code) => {
    if (exiting) return
    exiting = true
    for (const fn of [...activeCleanups]) {
      await fn().catch(() => {})
    }
    try {
      writeFileSync(
        RESULTS_PATH,
        secrets.redact(JSON.stringify({ mode: 'mcp-e2e', abortedBy: signal, totalMs: Date.now() - startedAt }, null, 2)),
      )
    } catch {
      // ignore
    }
    process.exit(code)
  }

  process.on('SIGINT', () => void emergencyShutdown('SIGINT', 130))
  process.on('SIGTERM', () => void emergencyShutdown('SIGTERM', 143))
  process.on('unhandledRejection', (err) => {
    console.error('Unhandled rejection:', secrets.redact(err?.stack ?? err))
    process.exitCode = 1
  })
  process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', secrets.redact(err?.stack ?? err))
    process.exitCode = 1
  })

  const discovered = await discoverTests()
  const inventory = assertions.auditInventory(discovered)

  if (args.list) {
    console.log(`Discovered ${discovered.length} MCP E2E tests (T1=${inventory.byTier[1]}, T2=${inventory.byTier[2]}, T3=${inventory.byTier[3]}, T4=${inventory.byTier[4]})`)
    for (const t of discovered) {
      console.log(`  [T${t.tier}] [F${t.features.join(',')}] ${t.id} — ${t.title}`)
    }
    if (args.checkCoverage) {
      assertions.assertCoverageThresholds(discovered)
    }
    return
  }

  let rows = []
  if (args.selfCheck) {
    rows = await runSelfCheck(secrets, activeCleanups)
  } else {
    if (args.checkCoverage) {
      assertions.assertCoverageThresholds(discovered)
    }
    const matcher = buildFilterMatcher(args.filter)
    const selected = discovered.filter((t) => {
      if (args.tier !== 'all' && String(t.tier) !== String(args.tier)) return false
      return matcher(t)
    })

    for (const t of selected) {
      const t0 = Date.now()
      const createdEnvs = []
      const ctx = {
        secrets,
        assertions,
        client: clientHelpers,
        mocks: {
          mockStdioMcpCommand,
          startMockSseMcp,
          startMockStreamableMcp,
          startMockOAuthServer,
          startMockLlmServer,
        },
        async createE2EEnv(envOpts) {
          const e = await createE2EEnv({ secrets, ...envOpts })
          createdEnvs.push(e)
          activeCleanups.add(() => e.cleanup())
          return e
        },
      }

      try {
        await t.run(ctx)
        rows.push({ id: t.id, tier: t.tier, features: t.features, title: t.title, status: 'PASS', ms: Date.now() - t0 })
        console.log(`PASS [${t.id}] (${Date.now() - t0}ms) ${t.title}`)
      } catch (err) {
        const msg = secrets.redact(err?.stack ?? err?.message ?? String(err))
        rows.push({ id: t.id, tier: t.tier, features: t.features, title: t.title, status: 'FAIL', ms: Date.now() - t0, detail: msg })
        console.error(`FAIL [${t.id}] (${Date.now() - t0}ms): ${msg}`)
        process.exitCode = 1
      } finally {
        for (const e of createdEnvs) {
          await e.cleanup().catch((ce) => {
            console.error(`Cleanup failure in [${t.id}]: ${secrets.redact(ce?.stack ?? ce)}`)
            process.exitCode = 1
          })
        }
      }
    }
  }

  const smokeShaAfter = sha256File(SMOKE_PATH)
  const smokeResShaAfter = sha256File(SMOKE_RESULTS_PATH)
  const smokeUntouched = smokeShaBefore === smokeShaAfter && smokeResShaBefore === smokeResShaAfter
  if (!smokeUntouched) {
    console.error('CRITICAL: smoke.mjs or results.json was modified during run!')
    process.exitCode = 1
  }

  const passed = rows.filter((r) => r.status === 'PASS').length
  const failed = rows.filter((r) => r.status === 'FAIL').length
  if (failed > 0) process.exitCode = 1

  const report = {
    mode: 'mcp-e2e',
    selfCheck: args.selfCheck,
    node: process.version,
    totalMs: Date.now() - startedAt,
    summary: { total: rows.length, passed, failed },
    inventory,
    smokeUntouched,
    rows,
  }
  writeFileSync(RESULTS_PATH, secrets.redact(JSON.stringify(report, null, 2)) + '\n')
  console.log(`Summary: ${passed}/${rows.length} passed, ${failed} failed, total ${report.totalMs}ms, smokeUntouched=${smokeUntouched}`)
}

main().catch((err) => {
  console.error(err?.stack ?? err)
  process.exitCode = 1
})
