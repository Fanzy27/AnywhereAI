import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import WebSocket from 'ws'

const RAW_CREDENTIAL_PATTERNS = [
  { label: 'raw admin bearer', re: /Bearer\s+aa-admin-[A-Za-z0-9_-]{8,}/ },
  { label: 'raw aat token', re: /\baat_[A-Za-z0-9_-]{12,}\b/ },
  { label: 'raw postgres password', re: /postgres(?:ql)?:\/\/[^:\s]+:([^@\s<]{6,})@/ },
]

export function createSecretTracker() {
  const secrets = new Set()
  const sortedSecrets = () => [...secrets].sort((a, b) => b.length - a.length)

  return {
    track(value) {
      if (typeof value === 'string' && value.length >= 6) {
        secrets.add(value)
      }
      return value
    },
    has(value) {
      return secrets.has(value)
    },
    list() {
      return [...secrets]
    },
    redact(text) {
      let out = String(text ?? '')
      for (const s of sortedSecrets()) {
        out = out.replaceAll(s, '<secret>')
      }
      return out
    },
    assertNoSecretLeaks(linesOrText, contextLabel = 'output') {
      const lines = Array.isArray(linesOrText)
        ? linesOrText.map((l) => String(l ?? ''))
        : String(linesOrText ?? '').split(/\r?\n/)
      const tracked = sortedSecrets()

      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx]
        for (const s of tracked) {
          if (line.includes(s)) {
            const prefix = s.slice(0, Math.min(4, s.length))
            assert.fail(
              `Secret leak detected in ${contextLabel} at line ${idx + 1}: matched tracked secret "${prefix}..." (len=${s.length})`,
            )
          }
        }
        for (const pat of RAW_CREDENTIAL_PATTERNS) {
          const m = pat.re.exec(line)
          if (m) {
            if (m[0].includes('<secret>')) continue
            assert.fail(`Secret leak detected in ${contextLabel} at line ${idx + 1}: matched ${pat.label}`)
          }
        }
      }
    },
  }
}

function buildUrl(baseUrl, path, query) {
  const full = path.startsWith('http://') || path.startsWith('https://') ? path : `${baseUrl}${path}`
  if (!query) return full
  const u = new URL(full)
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null) u.searchParams.set(k, String(v))
  }
  return u.toString()
}

export async function apiRequest(baseUrl, token, method, path, body, opts = {}) {
  const headers = { ...(opts.headers ?? {}) }
  if (token !== null && token !== undefined && !headers.authorization && !headers.Authorization) {
    headers.authorization = `Bearer ${token}`
  }
  const hasBody = body !== undefined
  if (hasBody && !headers['content-type'] && !headers['Content-Type']) {
    headers['content-type'] = 'application/json'
  }
  const payload =
    !hasBody
      ? undefined
      : typeof body === 'string' || Buffer.isBuffer(body)
        ? body
        : JSON.stringify(body)

  const res = await fetch(buildUrl(baseUrl, path, opts.query), {
    method,
    headers,
    ...(payload !== undefined ? { body: payload } : {}),
    redirect: opts.redirect ?? 'follow',
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
  })

  const text = await res.text()
  let parsed = text
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }

  return {
    status: res.status,
    ok: res.ok,
    headers: Object.fromEntries(res.headers.entries()),
    body: parsed,
    json: parsed,
    text,
  }
}

export function expectError(res, expectedStatus, expectedCode, secretTracker) {
  const redact = (t) => (secretTracker ? secretTracker.redact(t) : t)
  assert.equal(
    res.status,
    expectedStatus,
    `Expected HTTP ${expectedStatus}, got ${res.status}: ${redact(res.text)}`,
  )
  if (expectedCode) {
    const actualCode = res.body?.error?.code ?? res.body?.code
    assert.equal(
      actualCode,
      expectedCode,
      `Expected error code ${expectedCode}, got ${actualCode}: ${redact(res.text)}`,
    )
  }
  return res
}

export function createHttpClient(baseUrl, defaultToken, secretTracker) {
  const request = async (method, path, opts = {}) => {
    const tok = opts.token === undefined ? defaultToken : opts.token
    return await apiRequest(baseUrl, tok, method, path, opts.body, {
      headers: opts.headers,
      query: opts.query,
      timeoutMs: opts.timeoutMs,
      redirect: opts.redirect,
    })
  }

  const client = {
    baseUrl,
    request,
    get: (path, opts) => request('GET', path, opts),
    post: (path, body, opts) => request('POST', path, { ...opts, body }),
    put: (path, body, opts) => request('PUT', path, { ...opts, body }),
    patch: (path, body, opts) => request('PATCH', path, { ...opts, body }),
    del: (path, opts) => request('DELETE', path, opts),
    expectError: (res, expectedStatus, expectedCode) =>
      expectError(res, expectedStatus, expectedCode, secretTracker),
  }

  // Callable convenience: http('GET', '/api/v1/...', opts)
  const fn = (method, path, opts = {}) => request(method, path, opts)
  Object.assign(fn, client)
  return fn
}

export function createMcpClient(baseUrl, token, secretTracker) {
  let nextId = 1
  const http = createHttpClient(baseUrl, token, secretTracker)

  async function rpc(method, params, id = nextId++) {
    const payload = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }
    const res = await http.post('/api/v1/mcp', payload)
    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      body: res.body,
      text: res.text,
      result: res.body?.result,
      error: res.body?.error,
    }
  }

  async function initialize(protocolVersion = '2025-11-25') {
    const res = await rpc('initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'aa-projects-e2e', version: '1.0.0' },
    })
    assert.equal(res.status, 200, `MCP initialize failed (${res.status}): ${res.text}`)
    assert.equal(res.error, undefined, `MCP initialize JSON-RPC error: ${JSON.stringify(res.error)}`)
    return res.result
  }

  async function ping() {
    const res = await rpc('ping', {})
    return res
  }

  async function listTools() {
    const res = await rpc('tools/list', {})
    assert.equal(res.status, 200, `MCP tools/list failed (${res.status}): ${res.text}`)
    assert.equal(res.error, undefined, `MCP tools/list JSON-RPC error: ${JSON.stringify(res.error)}`)
    return res.result?.tools ?? []
  }

  async function callTool(name, args = {}) {
    const res = await rpc('tools/call', { name, arguments: args })
    return {
      status: res.status,
      rpc: res.body,
      error: res.error,
      result: res.result,
      isError: res.result?.isError,
      structured: res.result?.structuredContent,
      text: res.text,
    }
  }

  async function expectToolOk(name, args = {}) {
    const out = await callTool(name, args)
    assert.equal(out.status, 200, `MCP tools/call ${name} HTTP ${out.status}: ${secretTracker ? secretTracker.redact(out.text) : out.text}`)
    assert.equal(out.error, undefined, `MCP tools/call ${name} JSON-RPC error: ${JSON.stringify(out.error)}`)
    assert.equal(out.isError, false, `MCP tools/call ${name} returned isError=true: ${JSON.stringify(out.structured)}`)
    assert.equal(out.structured?.ok, true, `MCP tools/call ${name} expected ok:true, got: ${JSON.stringify(out.structured)}`)
    return out.structured
  }

  async function expectToolError(name, args = {}, expectedCode) {
    const out = await callTool(name, args)
    assert.equal(out.status, 200, `MCP tools/call ${name} HTTP ${out.status}: ${secretTracker ? secretTracker.redact(out.text) : out.text}`)
    assert.equal(out.error, undefined, `MCP tools/call ${name} JSON-RPC error: ${JSON.stringify(out.error)}`)
    assert.equal(out.isError, true, `MCP tools/call ${name} expected isError=true, got: ${JSON.stringify(out.structured)}`)
    assert.equal(out.structured?.ok, false, `MCP tools/call ${name} expected ok:false, got: ${JSON.stringify(out.structured)}`)
    if (expectedCode) {
      assert.equal(
        out.structured?.code,
        expectedCode,
        `MCP tools/call ${name} expected code ${expectedCode}, got ${out.structured?.code}: ${JSON.stringify(out.structured)}`,
      )
    }
    return out.structured
  }

  return {
    baseUrl,
    token,
    rpc,
    initialize,
    ping,
    listTools,
    callTool,
    expectToolOk,
    expectToolError,
  }
}

export function createTokenHelpers(http, secretTracker) {
  const pairWithRole = async ({ name, role, scope, agent = false, agentId, clientKind, platform = 'linux' }) => {
    const pairingRes = await http.post('/api/v1/pairing', {
      label: name,
      role,
      scope,
      ...(agent ? { agent: true } : {}),
      ...(agentId ? { agentId } : {}),
    })
    assert.equal(pairingRes.status, 200, `Pairing creation failed: ${pairingRes.text}`)
    const pairingCode = pairingRes.body.pairingCode
    secretTracker?.track(pairingCode)

    const pairRes = await http.post(
      '/api/v1/pair',
      {
        protocolVersions: ['1.0'],
        pairingCode,
        device: {
          id: `local-${name}-${randomBytes(4).toString('hex')}`,
          name,
          platform,
          os: { name: 'test' },
          app: { name: 'e2e', version: '0.1.0' },
        },
        client: { kind: clientKind, version: '0.1.0' },
      },
      { token: null },
    )
    assert.equal(pairRes.status, 200, `Pair exchange failed: ${pairRes.text}`)
    const token = pairRes.body.deviceToken
    secretTracker?.track(token)

    return {
      deviceId: pairRes.body.deviceId,
      token,
      tokenId: pairRes.body.tokenId,
      scope: pairRes.body.scope,
      agentId,
      client: createHttpClient(http.baseUrl, token, secretTracker),
      mcp: createMcpClient(http.baseUrl, token, secretTracker),
    }
  }

  async function provisionBot(endpoint, chiefToken, agentId, extraBody = {}) {
    const tok = chiefToken ?? null
    const res = await http.post(endpoint, { agentId, ...extraBody }, tok ? { token: tok } : {})
    return res
  }

  return {
    pairClient: (name = 'e2e-client', scope = 'write') =>
      pairWithRole({ name, role: 'client', scope, clientKind: 'web' }),
    pairDevice: (name = 'e2e-device', scope = 'write', platform = 'macos') =>
      pairWithRole({ name, role: 'device', scope, clientKind: 'node', platform }),
    pairAgent: (name = 'e2e-agent', agentId) =>
      pairWithRole({ name, role: 'client', scope: 'read', agent: true, agentId, clientKind: 'web' }),
    async provisionProjectBot(chiefToken, agentId, projectId) {
      const res = await provisionBot('/api/v1/chief/project-bot', chiefToken, agentId, { projectId })
      assert.equal(
        res.status,
        200,
        `POST /api/v1/chief/project-bot failed (${res.status}): ${secretTracker ? secretTracker.redact(res.text) : res.text}`,
      )
      assert.ok(typeof res.body?.token === 'string' && res.body.token.length > 0, 'Missing token in project-bot response')
      secretTracker?.track(res.body.token)
      return {
        agentId: res.body.agentId,
        projectId: res.body.projectId,
        token: res.body.token,
        tools: res.body.tools ?? [],
        client: createHttpClient(http.baseUrl, res.body.token, secretTracker),
        mcp: createMcpClient(http.baseUrl, res.body.token, secretTracker),
      }
    },
    async provisionMonitorBot(chiefToken, agentId = 'ag_monitor_e2e') {
      const res = await provisionBot('/api/v1/chief/monitor-bot', chiefToken, agentId)
      assert.equal(res.status, 200, `POST /api/v1/chief/monitor-bot failed (${res.status}): ${res.text}`)
      secretTracker?.track(res.body.token)
      return {
        agentId: res.body.agentId,
        token: res.body.token,
        tools: res.body.tools ?? [],
        client: createHttpClient(http.baseUrl, res.body.token, secretTracker),
        mcp: createMcpClient(http.baseUrl, res.body.token, secretTracker),
      }
    },
    async provisionReporterBot(chiefToken, agentId = 'ag_reporter_e2e') {
      const res = await provisionBot('/api/v1/chief/reporter-bot', chiefToken, agentId)
      assert.equal(res.status, 200, `POST /api/v1/chief/reporter-bot failed (${res.status}): ${res.text}`)
      secretTracker?.track(res.body.token)
      return {
        agentId: res.body.agentId,
        token: res.body.token,
        tools: res.body.tools ?? [],
        client: createHttpClient(http.baseUrl, res.body.token, secretTracker),
        mcp: createMcpClient(http.baseUrl, res.body.token, secretTracker),
      }
    },
  }
}

export async function openSseStream(urlOrBase, pathOrOpts, token) {
  let url = urlOrBase
  let opts = {}
  if (typeof pathOrOpts === 'string') {
    url = pathOrOpts.startsWith('http') ? pathOrOpts : `${urlOrBase}${pathOrOpts}`
    opts = { token }
  } else if (pathOrOpts && typeof pathOrOpts === 'object') {
    url = pathOrOpts.path ? `${urlOrBase}${pathOrOpts.path}` : urlOrBase
    opts = pathOrOpts
  }

  const ac = new AbortController()
  const headers = { accept: 'text/event-stream', ...(opts.headers ?? {}) }
  const authTok = opts.token ?? token
  if (authTok) headers.authorization = `Bearer ${authTok}`

  const res = await fetch(url, { headers, signal: ac.signal })
  const events = []
  const waiters = new Set()

  const notifyWaiters = (evt) => {
    for (const w of [...waiters]) {
      if (w.predicate(evt)) {
        waiters.delete(w)
        clearTimeout(w.timer)
        w.resolve(evt)
      }
    }
  }

  const dispatchFrame = (rawFrame) => {
    const lines = rawFrame.split(/\r?\n/)
    let id = undefined
    let event = 'message'
    const dataLines = []
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue
      if (line.startsWith('id:')) id = line.slice(3).trim()
      else if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length === 0 && id === undefined && event === 'message') return
    const rawData = dataLines.join('\n')
    let data = rawData
    try {
      data = rawData ? JSON.parse(rawData) : null
    } catch {
      data = rawData
    }
    const evt = { id, event, data, raw: rawFrame }
    events.push(evt)
    notifyWaiters(evt)
  }

  const closed = (async () => {
    if (!res.ok || !res.body) return
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true })
        let match
        while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const frame = buffer.slice(0, match.index)
          buffer = buffer.slice(match.index + match[0].length)
          if (frame.trim()) dispatchFrame(frame)
        }
      }
    } catch (err) {
      if (err?.name !== 'AbortError') throw err
    }
  })()
  closed.catch(() => {})

  return {
    status: res.status,
    ok: res.ok,
    headers: Object.fromEntries(res.headers.entries()),
    events,
    closed,
    async waitForEvent(predicate, timeoutMs = 10_000) {
      const existing = events.find(predicate)
      if (existing) return existing
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(entry)
          reject(new Error(`SSE waitForEvent timeout after ${timeoutMs}ms`))
        }, timeoutMs)
        const entry = { predicate, resolve, reject, timer }
        waiters.add(entry)
      })
    },
    close() {
      ac.abort()
      for (const w of waiters) {
        clearTimeout(w.timer)
        w.reject(new Error('SSE stream closed'))
      }
      waiters.clear()
    },
  }
}

export async function openWs(wsUrl, opts = {}) {
  const ws = new WebSocket(wsUrl, {
    maxPayload: opts.maxPayload ?? 64 * 1024 * 1024,
    headers: opts.headers,
  })
  const messages = []
  const waiters = new Set()

  await new Promise((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })

  ws.on('message', (data) => {
    const raw = data.toString()
    let parsed = raw
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = raw
    }
    messages.push(parsed)
    for (const w of [...waiters]) {
      if (w.predicate(parsed)) {
        waiters.delete(w)
        clearTimeout(w.timer)
        w.resolve(parsed)
      }
    }
  })

  return {
    ws,
    messages,
    sendJson(obj) {
      ws.send(JSON.stringify(obj))
    },
    async nextMessage(predicate, timeoutMs = 10_000) {
      const existing = messages.find(predicate)
      if (existing) return existing
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(entry)
          reject(new Error(`WS nextMessage timeout after ${timeoutMs}ms`))
        }, timeoutMs)
        const entry = { predicate, resolve, reject, timer }
        waiters.add(entry)
      })
    },
    close() {
      try {
        ws.close()
      } catch {
        // ignore
      }
    },
  }
}
