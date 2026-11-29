import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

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

export function createHttpClient(baseUrl, defaultToken, secretTracker) {
  const request = async (method, path, opts = {}) => {
    const tok = opts.token === undefined ? defaultToken : opts.token
    return await apiRequest(baseUrl, tok, method, path, opts.body, {
      headers: opts.headers,
      query: opts.query,
      timeoutMs: opts.timeoutMs,
      redirect: opts.redirect,
      secretTracker,
    })
  }

  return {
    baseUrl,
    request,
    get: (path, opts) => request('GET', path, opts),
    post: (path, body, opts) => request('POST', path, { ...opts, body }),
    put: (path, body, opts) => request('PUT', path, { ...opts, body }),
    patch: (path, body, opts) => request('PATCH', path, { ...opts, body }),
    del: (path, opts) => request('DELETE', path, opts),
    expectError(res, expectedStatus, expectedCode) {
      assert.equal(
        res.status,
        expectedStatus,
        `Expected HTTP ${expectedStatus}, got ${res.status}: ${secretTracker ? secretTracker.redact(res.text) : res.text}`,
      )
      if (expectedCode) {
        const actualCode = res.body?.error?.code ?? res.body?.code
        assert.equal(
          actualCode,
          expectedCode,
          `Expected error code ${expectedCode}, got ${actualCode}: ${secretTracker ? secretTracker.redact(res.text) : res.text}`,
        )
      }
      return res
    },
  }
}

export function createTokenHelpers(http, secretTracker) {
  const pairWithRole = async ({ name, role, scope, agent = false, agentId, clientKind }) => {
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
          platform: 'linux',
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
    }
  }

  return {
    pairClient: (name = 'e2e-client', scope = 'write') =>
      pairWithRole({ name, role: 'client', scope, clientKind: 'web' }),
    pairDevice: (name = 'e2e-device', scope = 'write') =>
      pairWithRole({ name, role: 'device', scope, clientKind: 'node' }),
    pairAgent: (name = 'e2e-agent', agentId) =>
      pairWithRole({ name, role: 'client', scope: 'read', agent: true, agentId, clientKind: 'web' }),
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

export function resolveBrowserManifest() {
  return (
    process.env.AA_BROWSER_TOOLS_MANIFEST ||
    fileURLToPath(new URL('../../../node_modules/playwright-core/package.json', import.meta.url))
  )
}

export async function launchE2EBrowser({ root, executablePath } = {}) {
  let ownedRoot = null
  const workRoot = root ?? (ownedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'aa-mcp-browser-'))))
  const manifest = resolveBrowserManifest()
  const { chromium } = createRequire(manifest)('playwright-core')

  const defaultMacChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const resolvedBin =
    executablePath ??
    process.env.AA_CHROME_BIN ??
    (existsSync(defaultMacChrome) ? defaultMacChrome : undefined)

  const browser = await chromium.launch({
    ...(resolvedBin ? { executablePath: resolvedBin } : {}),
    headless: true,
    args: ['--no-proxy-server'],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: workRoot,
      TMPDIR: workRoot,
    },
  })

  if (ownedRoot) {
    const origClose = browser.close.bind(browser)
    browser.close = async () => {
      try {
        await origClose()
      } finally {
        rmSync(ownedRoot, { recursive: true, force: true })
      }
    }
  }
  return browser
}

export async function openWebContext(browser, { token, lang = 'zh', viewport = { width: 1280, height: 850 } }) {
  const context = await browser.newContext({ viewport })
  await context.addInitScript(
    ({ tok, lng }) => {
      if ((location.protocol !== 'http:' && location.protocol !== 'https:') || location.origin === 'null') {
        return
      }
      if (tok) {
        localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token: tok }))
      }
      localStorage.setItem(
        'aa.settings.v1',
        JSON.stringify({ onboardingDone: true, packApplied: true, ...(lng ? { lang: lng } : {}) }),
      )
    },
    { tok: token, lng: lang },
  )
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (err) => pageErrors.push(err?.message ?? String(err)))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  return {
    context,
    page,
    pageErrors,
    consoleErrors,
    async close() {
      await context.close()
    },
  }
}

export async function openPlaywrightPage(webUrl, adminToken, opts = {}) {
  let ownedBrowser = null
  const browser =
    opts.browser ?? (ownedBrowser = await launchE2EBrowser({ root: opts.root, executablePath: opts.executablePath }))
  const ctxObj = await openWebContext(browser, {
    token: adminToken,
    lang: opts.lang ?? 'zh',
    viewport: opts.viewport ?? { width: 1280, height: 850 },
  })
  if (opts.navigate !== false) {
    const target = opts.url ?? `${webUrl}${opts.path ?? '/'}${opts.lang ? `?lang=${opts.lang}` : ''}${opts.hash ?? ''}`
    await ctxObj.page.goto(target, { waitUntil: 'domcontentloaded' })
  }
  return {
    browser,
    context: ctxObj.context,
    page: ctxObj.page,
    pageErrors: ctxObj.pageErrors,
    consoleErrors: ctxObj.consoleErrors,
    async close() {
      await ctxObj.close().catch(() => {})
      if (ownedBrowser) await ownedBrowser.close().catch(() => {})
    },
  }
}
