/**
 * End-to-end regression suite for Desktop / Web / Mobile disconnect & manual "Reconnect now" recovery:
 *  - Immediate dead-socket teardown on `window 'offline'` (no 22-45s false-'live' hang)
 *  - `reconnectNow()` aborts hung/half-open fetches, clears paused/stopped, forces REST/session reconciliation, returns real outcome
 *  - `reconnectAll()` coordinates Desktop `aaSetup.reconnect`, `docSync.reconnect`, and `clientStream().reconnectNow()`
 *  - Out-of-order `appStateChange(false)` while visible cannot silently pause/kill live SSE
 *  - Proxy-stripped `x-sse-stream-id` header falls back to `: stream-id <id>` SSE comment so active probing still works
 *  - Pre-read abort in `openFetchSse` cancels `res.body` (zero HTTP/1.1 connection slot leaks)
 *  - Interface switch (`wifi -> cellular`) immediately aborts stale in-flight handshake and probes live stream even when <2s quiet
 *  - DocumentStream handles `offline` -> `online` cleanly
 *  - Phone CSS keeps GlobalConnectionBar tappable above PhoneTopBar (`z-index > 30`) and below safe-area top bar
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function waitFor(pred: () => boolean, ms = 4000, label = 'condition'): Promise<void> {
  const t = Date.now()
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error(`waitFor timeout: ${label}`)
    await sleep(15)
  }
}

let bundleSeq = 0
async function bundleModules(code: string) {
  const out = await build({
    stdin: { contents: `${code}\nexport const __bundleSeq = ${++bundleSeq};`, resolveDir: webRoot, loader: 'ts' },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64'))
}

function installEnv(hubUrl: string, opts?: { desktopReconnect?: (input?: unknown) => Promise<unknown> }) {
  const origWin = globalThis.window
  const origDoc = globalThis.document
  const origLs = globalThis.localStorage
  const origNav = globalThis.navigator
  const winListeners = new Map<string, Set<(...a: unknown[]) => void>>()
  const docListeners = new Map<string, Set<(...a: unknown[]) => void>>()
  const capAppListeners = new Map<string, Set<(...a: unknown[]) => void>>()
  const ls = new Map<string, string>()
  ls.set('aa.hub', JSON.stringify({ url: hubUrl, token: 'tok-reconn' }))
  const storageStub = {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => { ls.set(k, v) },
    removeItem: (k: string) => { ls.delete(k) },
  }
  let visState: 'visible' | 'hidden' = 'visible'
  let onLine = true
  const add = (m: Map<string, Set<(...a: unknown[]) => void>>, t: string, fn: (...a: unknown[]) => void) => {
    let s = m.get(t); if (!s) { s = new Set(); m.set(t, s) }; s.add(fn)
  }
  const rem = (m: Map<string, Set<(...a: unknown[]) => void>>, t: string, fn: (...a: unknown[]) => void) => { m.get(t)?.delete(fn) }
  const fire = (m: Map<string, Set<(...a: unknown[]) => void>>, t: string, ev: unknown = {}) => {
    for (const fn of [...(m.get(t) ?? [])]) fn(ev)
  }
  ;(globalThis as Record<string, unknown>).localStorage = storageStub
  globalThis.window = {
    addEventListener: (t: string, fn: (...a: unknown[]) => void) => add(winListeners, t, fn),
    removeEventListener: (t: string, fn: (...a: unknown[]) => void) => rem(winListeners, t, fn),
    dispatchEvent: (ev: { type?: string }) => { if (ev?.type) fire(winListeners, ev.type, ev); return true },
    localStorage: storageStub,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    ...(opts?.desktopReconnect ? { aaSetup: { reconnect: opts.desktopReconnect } } : {}),
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        App: {
          addListener: (name: string, fn: (...a: unknown[]) => void) => {
            add(capAppListeners, name, fn)
            return Promise.resolve({ remove: () => rem(capAppListeners, name, fn) })
          },
        },
      },
    },
  } as unknown as Window & typeof globalThis
  ;(globalThis as Record<string, unknown>).document = {
    get visibilityState() { return visState },
    addEventListener: (t: string, fn: (...a: unknown[]) => void) => add(docListeners, t, fn),
    removeEventListener: (t: string, fn: (...a: unknown[]) => void) => rem(docListeners, t, fn),
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() { return onLine },
    },
  })
  return {
    setVisibility(v: 'visible' | 'hidden') { visState = v; fire(docListeners, 'visibilitychange') },
    setOnline(v: boolean) { onLine = v; fire(winListeners, v ? 'online' : 'offline') },
    fireWindow(t: string) { fire(winListeners, t) },
    fireCapAppState(isActive: boolean) { fire(capAppListeners, 'appStateChange', { isActive }) },
    restore() {
      globalThis.window = origWin
      ;(globalThis as Record<string, unknown>).document = origDoc
      ;(globalThis as Record<string, unknown>).localStorage = origLs
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav })
    },
  }
}

test('ClientEventStream: window offline immediately drops zombie socket to offline; online + reconnectNow() recover and force REST reconciliation', async () => {
  let activeStreams = new Map<string, http.ServerResponse>()
  let nextStreamSeq = 0
  let nextEventId = 0
  let stripStreamIdHeader = false
  let probeCalls = 0
  let failAllConnects = false
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (u.pathname === '/api/v1/client/events') {
      if (failAllConnects) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_INTERNAL', message: 'down' } }))
        return
      }
      const sid = `sse_${++nextStreamSeq}`
      const headers: Record<string, string> = {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      }
      if (!stripStreamIdHeader) {
        headers['x-sse-stream-id'] = sid
        headers['x-sse-cursor'] = String(nextEventId)
      }
      res.writeHead(200, headers)
      res.write(`: ok\n: stream-id ${sid}\n: cursor ${nextEventId}\n\n`)
      activeStreams.set(sid, res)
      res.on('close', () => { activeStreams.delete(sid) })
      return
    }
    if (u.pathname === '/api/v1/client/events/probe' && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => { body += c.toString() })
      req.on('end', () => {
        probeCalls++
        const parsed = JSON.parse(body || '{}') as { streamId?: string; nonce?: string }
        const target = parsed.streamId ? activeStreams.get(parsed.streamId) : undefined
        const delivered = Boolean(target && !target.destroyed && !target.writableEnded)
        if (delivered && target) {
          target.write(`event: pong\ndata: ${JSON.stringify({ type: 'pong', nonce: parsed.nonce, serverTime: Date.now() })}\n\n`)
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, delivered }))
      })
      return
    }
    res.writeHead(404); res.end()
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`
  const env = installEnv(base)

  try {
    const mod = await bundleModules(`
      export * as cs from './src/lib/api/clientStream.ts';
    `) as { cs: typeof import('../src/lib/api/clientStream.ts') }

    const stream = mod.cs.clientStream()
    const reconcileObservedOnLive: boolean[] = []
    stream.onState((st) => {
      if (st === 'live') reconcileObservedOnLive.push(stream.shouldReconcileRest())
    })

    // 1) Initial connect with proxy-stripped x-sse-stream-id header: stream learns streamId via `: stream-id` comment!
    stripStreamIdHeader = true
    stream.start()
    await waitFor(() => stream.state === 'live', 3000, 'initial live')
    await sleep(40)
    stream.probeNow('resume', 500, false)
    await waitFor(() => probeCalls >= 1, 2000, 'comment-delivered streamId enabled active probe')

    // 2) OS reports offline -> immediately drops dead socket & transitions to 'offline' (not stuck 'live' for 45s!)
    env.setOnline(false)
    assert.equal(stream.state, 'offline', 'window offline must immediately transition stream to offline')
    await waitFor(() => activeStreams.size === 0, 2000, 'zombie SSE socket closed immediately on offline')

    // 3) OS reports online -> automatically reconnects sub-second
    env.setOnline(true)
    await waitFor(() => stream.state === 'live', 2000, 'auto-reconnect on online')

    // 4) Manual reconnectNow() while cursor is set: forces fresh socket AND shouldReconcileRest() === true on live!
    const beforeCount = nextStreamSeq
    const resOk = await stream.reconnectNow({ timeoutMs: 2000 })
    assert.equal(resOk.ok, true)
    assert.equal(resOk.state, 'live')
    assert.ok(nextStreamSeq > beforeCount, 'reconnectNow must open a brand-new SSE stream')
    assert.equal(reconcileObservedOnLive.at(-1), true, 'manual reconnectNow must force REST/session reconciliation even on short cursor replay')

    // 5) Manual reconnectNow() when server is unreachable resolves cleanly with ok=false (never hangs!)
    failAllConnects = true
    const resFail = await stream.reconnectNow({ timeoutMs: 2000 })
    assert.equal(resFail.ok, false)
    assert.notEqual(resFail.state, 'live')

    // 6) Server returns -> next manual reconnectNow() succeeds immediately
    failAllConnects = false
    const resRecover = await stream.reconnectNow({ timeoutMs: 2000 })
    assert.equal(resRecover.ok, true)
    assert.equal(resRecover.state, 'live')

    mod.cs.__resetClientStream()
  } finally {
    env.restore()
    for (const s of [...activeStreams.values()]) { try { s.destroy() } catch {} }
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

test('ClientEventStream: interface switch aborts fresh stale connect and probes immediately even when quietMs < 2000', async () => {
  const env = installEnv('http://hub.test')
  try {
    const mod = await bundleModules(`
      export * as cs from './src/lib/api/clientStream.ts';
    `) as { cs: typeof import('../src/lib/api/clientStream.ts') }

    let openCalls = 0
    let probeCalls = 0
    let abortedFirst = false
    let releaseSecond: (() => void) | null = null
    const stream = new mod.cs.ClientEventStream({
      staleTimeoutMs: 0,
      probeStream: async () => {
        probeCalls++
        return { delivered: true }
      },
      openSse: async (_url, opts) => {
        const idx = ++openCalls
        if (idx === 1) {
          // Hang first handshake (simulating dead Wi-Fi SYN) until aborted
          return await new Promise((resolve) => {
            opts?.signal?.addEventListener('abort', () => {
              abortedFirst = true
              resolve({ ok: false, status: 0, source: { addEventListener() {}, onopen: null, onerror: null, close() {} }, close() {} })
            }, { once: true })
          })
        }
        if (idx === 2) {
          await new Promise<void>((r) => { releaseSecond = r; r() })
        }
        return {
          ok: true,
          status: 200,
          streamId: `sse_${idx}`,
          source: { addEventListener() {}, onopen: null, onerror: null, close() {} },
          close() {},
        }
      },
    })

    // Seed initial connection type = wifi
    stream.onNetworkChange({ type: 'wifi' })
    stream.start()
    await sleep(20)
    assert.equal(openCalls, 1)
    assert.equal(stream.state, 'connecting')

    // Switch wifi -> cellular 20ms into hung connect: must abort #1 immediately (not swallowed by inFlight!)
    stream.onNetworkChange({ type: 'cellular' })
    await waitFor(() => abortedFirst && stream.state === 'live', 1500, 'interface switch aborted hung connect and went live')
    assert.equal(openCalls, 2)

    // Immediately switch cellular -> wifi while live (quietMs ~0ms < 2000ms): must probe immediately!
    stream.onNetworkChange({ type: 'wifi' })
    await waitFor(() => probeCalls >= 1, 1000, 'interface switch probed live stream even when quietMs < 2000ms')
    stream.stop()
    void releaseSecond
  } finally {
    env.restore()
  }
})

test('openFetchSse: cancels response body if aborted during macrotask yield before reading', async () => {
  const mod = await bundleModules(`
    export * as stream from './src/lib/api/stream.ts';
  `) as { stream: typeof import('../src/lib/api/stream.ts') }

  let cancelled = false
  let getReaderCalled = false
  const fakeBody = {
    getReader() { getReaderCalled = true; return { read: async () => ({ done: true, value: undefined }), cancel: async () => {}, releaseLock() {} } },
    cancel: async () => { cancelled = true },
  }
  const h = await mod.stream.openFetchSse('http://127.0.0.1/sse', {
    fetchFn: (async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: fakeBody,
    })) as unknown as typeof fetch,
  })
  // Synchronously close before the setTimeout(0) yield in pump() fires
  h.close()
  await sleep(30)
  assert.equal(getReaderCalled, false)
  assert.equal(cancelled, true, 'response body must be cancelled when closed before reading starts')
})

test('reconnectAll(): wakes Desktop aaSetup.reconnect before opening fresh SSE, kicks docSync, and coalesces duplicate clicks', async () => {
  const events: string[] = []
  let activeStreams = new Set<http.ServerResponse>()
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (u.pathname === '/api/v1/client/events') {
      events.push('sse:open')
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-sse-stream-id': 'sse_r1' })
      res.write(': ok\n\n')
      activeStreams.add(res)
      res.on('close', () => { activeStreams.delete(res) })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`

  const env = installEnv(base, {
    desktopReconnect: async (input) => {
      events.push(`desktop:reconnect:${JSON.stringify(input)}`)
      return { ok: true, value: { ok: true } }
    },
  })

  try {
    const mod = await bundleModules(`
      export * as cs from './src/lib/api/clientStream.ts';
      export { reconnectAll } from './src/features/live/reconnect.ts';
      export { docSync } from './src/features/live/docSync.ts';
    `) as {
      cs: typeof import('../src/lib/api/clientStream.ts')
      reconnectAll: typeof import('../src/features/live/reconnect.ts').reconnectAll
      docSync: typeof import('../src/features/live/docSync.ts').docSync
    }

    let docReconnectCalls = 0
    const origDocReconnect = mod.docSync.reconnect
    mod.docSync.reconnect = () => {
      docReconnectCalls++
      events.push('docSync:reconnect')
      origDocReconnect()
    }

    // Double-click manual reconnect: must coalesce into ONE desktop wake + ONE SSE open!
    const [r1, r2] = await Promise.all([
      mod.reconnectAll({ reason: 'manual' }),
      mod.reconnectAll({ reason: 'manual' }),
    ])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(docReconnectCalls, 1, 'concurrent manual reconnect clicks must coalesce')
    assert.equal(events[0], 'desktop:reconnect:{"force":true,"reason":"manual"}', 'desktop main reconnect must flush stale sockets BEFORE renderer opens fresh SSE')
    assert.equal(events[1], 'docSync:reconnect')
    assert.equal(events[2], 'sse:open')

    mod.cs.__resetClientStream()
  } finally {
    env.restore()
    for (const s of [...activeStreams]) { try { s.destroy() } catch {} }
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

test('DocumentStream: window offline immediately closes live doc stream and online reconnects from cursor', async () => {
  let openCount = 0
  const env = installEnv('http://127.0.0.1:9999')
  try {
    const mod = await bundleModules(`
      export { DocumentStream } from './src/lib/api/documentStream.ts';
    `) as { DocumentStream: typeof import('../src/lib/api/documentStream.ts').DocumentStream }

    const sources: Array<{ closed: boolean; emit: (t: string, d: unknown) => void }> = []
    let errorCount = 0
    const ds = new mod.DocumentStream({
      client: {
        post: async () => ({ ticket: `dt_${++openCount}` }) as never,
        urlOf: (p, q) => `${p}?${new URLSearchParams(Object.entries(q ?? {}).map(([k, v]) => [k, String(v)])).toString()}`,
      } as never,
      after: 10,
      onChange: () => {},
      onError: () => { errorCount++ },
      staleTimeoutMs: 0,
      source: () => {
        const listeners = new Map<string, ((ev: { data?: string }) => void)[]>()
        const s = {
          closed: false,
          onopen: null,
          onerror: null,
          addEventListener(t: string, cb: (ev: { data?: string }) => void) { listeners.set(t, [...(listeners.get(t) ?? []), cb]) },
          emit(t: string, d: unknown) { for (const cb of listeners.get(t) ?? []) cb({ data: JSON.stringify(d) }) },
          close() { this.closed = true },
        }
        sources.push(s)
        return s
      },
    })

    ds.start()
    await waitFor(() => sources.length === 1, 1000)
    sources[0]!.emit('subscribed', { cursor: 10, latestSeq: 10, streamId: 'ds_1' })
    assert.equal(ds.isLive, true)

    // OS offline -> immediately tears down zombie stream
    env.setOnline(false)
    assert.equal(ds.isLive, false)
    assert.equal(sources[0]!.closed, true)
    assert.ok(errorCount >= 1)

    // OS online -> immediately opens fresh stream
    env.setOnline(true)
    await waitFor(() => sources.length === 2, 1000)
    sources[1]!.emit('subscribed', { cursor: 10, latestSeq: 10, streamId: 'ds_2' })
    assert.equal(ds.isLive, true)
    ds.stop()
  } finally {
    env.restore()
  }
})

test('Phone GlobalConnectionBar CSS & i18n parity keep the Reconnect button above PhoneTopBar and clear of safe-area', () => {
  const shellCss = readFileSync(resolve(webRoot, 'src/styles/shell.css'), 'utf8')
  const zhCommon = readFileSync(resolve(webRoot, 'src/i18n/zh/common.ts'), 'utf8')
  const enCommon = readFileSync(resolve(webRoot, 'src/i18n/en/common.ts'), 'utf8')

  const phoneBarBlock = shellCss.slice(shellCss.indexOf('.app-phone > .global-conn-bar'))
  assert.ok(phoneBarBlock.includes('position: absolute;'), 'phone GlobalConnectionBar must be positioned explicitly')
  assert.ok(phoneBarBlock.includes('top: var(--ph-top'), 'phone GlobalConnectionBar must sit below PhoneTopBar/safe-top')
  assert.ok(/z-index:\s*3[5-9]/.test(phoneBarBlock), 'phone GlobalConnectionBar z-index must exceed PhoneTopBar (30)')

    for (const key of ['conn.bar.retrying', 'conn.bar.retryFailed']) {
    assert.ok(zhCommon.includes(`"${key}"`), `zh/common.ts missing ${key}`)
    assert.ok(enCommon.includes(`"${key}"`), `en/common.ts missing ${key}`)
  }
})

test('ClientEventStream: offline -> reconnectNow() within <8s never masks displayState to live, and stays offline while navigator.onLine===false (P1-2)', async () => {
  const env = installEnv('http://127.0.0.1:9')
  try {
    const mod = await bundleModules(`
      export * as cs from './src/lib/api/clientStream.ts';
    `) as { cs: typeof import('../src/lib/api/clientStream.ts') }

    let failOpens = false
    const stream = new mod.cs.ClientEventStream({
      staleTimeoutMs: 0,
      openSse: async () => {
        if (failOpens) {
          return { ok: false, status: 0, source: { addEventListener() {}, onopen: null, onerror: null, close() {} }, close() {} }
        }
        return { ok: true, status: 200, streamId: 's_p12', source: { addEventListener() {}, onopen: null, onerror: null, close() {} }, close() {} }
      },
    })
    stream.start()
    await waitFor(() => stream.state === 'live', 1000)

    // Go offline via OS event (elapsed ~0ms << 8s)
    env.setOnline(false)
    failOpens = true
    stream.markNetworkOffline()
    assert.equal(stream.state, 'offline')
    assert.equal(stream.displayState, 'offline')

    // Track EVERY displayState emitted during manual reconnectNow() -> must NEVER duck to 'live'!
    const seenDisplay: string[] = []
    stream.onState(() => { seenDisplay.push(stream.displayState) })
    const failed = await stream.reconnectNow({ timeoutMs: 1000 })
    assert.equal(failed.ok, false)
    assert.equal(stream.state, 'offline', 'must stay offline while navigator.onLine===false instead of regressing to reconnecting')
    assert.equal(stream.displayState, 'offline')
    assert.ok(!seenDisplay.includes('live'), `manual retry while offline must NEVER flash displayState='live' (saw ${JSON.stringify(seenDisplay)})`)

    // Recover online -> manual reconnectNow succeeds and unpins silent grace
    env.setOnline(true)
    failOpens = false
    const okRes = await stream.reconnectNow({ timeoutMs: 1000 })
    assert.equal(okRes.ok, true)
    assert.equal(stream.state, 'live')
    assert.equal(stream.displayState, 'live')
    stream.stop()
  } finally {
    env.restore()
  }
})

test('ClientEventStream: out-of-order Capacitor appStateChange(false) while document is visible & focused never kills live SSE (P1-1)', async () => {
  const env = installEnv('http://127.0.0.1:9998')
  ;(globalThis.document as unknown as { hasFocus: () => boolean }).hasFocus = () => true
  const origSetTimeout = globalThis.setTimeout
  // Compress 15s BACKGROUND_PAUSE_GRACE_MS to 30ms for fast deterministic test
  ;(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    origSetTimeout(fn, ms === 15_000 ? 30 : ms, ...args)) as typeof setTimeout
  try {
    const mod = await bundleModules(`
      export * as cs from './src/lib/api/clientStream.ts';
    `) as { cs: typeof import('../src/lib/api/clientStream.ts') }

    let closedCount = 0
    const stream = mod.cs.clientStream()
    ;(stream as unknown as { openSse: unknown }).openSse = async () => ({
      ok: true,
      status: 200,
      streamId: 'cap_1',
      source: { addEventListener() {}, onopen: null, onerror: null, close() { closedCount++ } },
      close() { closedCount++ },
    })
    stream.start()
    await waitFor(() => stream.state === 'live', 1000)

    // Out-of-order Capacitor appStateChange(false) while document is visible & focused
    env.fireCapAppState(false)
    await sleep(80)
    assert.equal(closedCount, 0, 'stale appStateChange(false) while foreground & focused must NOT pause/close live SSE')
    assert.equal(stream.state, 'live')
    mod.cs.__resetClientStream()
  } finally {
    globalThis.setTimeout = origSetTimeout
    env.restore()
  }
})

test('ClientEventStream: armWatchdog wall-clock sleep jump > staleTimeoutMs runs full decisive probe without 50ms abort, and visible-tab resume detects wall jump (P1-3)', async () => {
  const env = installEnv('http://127.0.0.1:9997')
  try {
    const mod = await bundleModules(`
      export * as cs from './src/lib/api/clientStream.ts';
      export { createSleepClock } from './src/lib/api/streamClock.ts';
    `) as {
      cs: typeof import('../src/lib/api/clientStream.ts')
      createSleepClock: typeof import('../src/lib/api/streamClock.ts').createSleepClock
    }

    let wallMs = 1_000_000
    let monoMs = 1_000
    const clock = mod.createSleepClock({ wallNow: () => wallMs, monoNow: () => monoMs })

    let openCount = 0
    let probeCount = 0
    let activeSrc: { emitPong: () => void } | null = null
    const stream = new mod.cs.ClientEventStream({
      sleepClock: clock,
      staleTimeoutMs: 120,
      idleProbeMs: 80,
      decisiveProbeTimeoutMs: 400,
      openSse: async () => {
        openCount++
        const listeners = new Map<string, ((ev: { data?: string }) => void)[]>()
        const src = {
          onopen: null as ((ev: unknown) => void) | null,
          onerror: null as ((ev: unknown) => void) | null,
          addEventListener(t: string, cb: (ev: { data?: string }) => void) { listeners.set(t, [...(listeners.get(t) ?? []), cb]) },
          emitPong() { for (const cb of listeners.get('pong') ?? []) cb({ data: '{}' }) },
          close() {},
        }
        activeSrc = src
        return { ok: true, status: 200, streamId: `sw_${openCount}`, source: src, close() {} }
      },
      probeStream: async () => {
        probeCount++
        // Simulate 120ms WAN pong latency (>50ms!)
        setTimeout(() => { activeSrc?.emitPong() }, 120)
        return { delivered: true }
      },
    })

    stream.start()
    await waitFor(() => stream.state === 'live', 1000)
    assert.equal(openCount, 1)

    // 1) Simulate laptop sleep jump of 60s (> staleTimeoutMs=120ms) while foreground tab stayed visible
    wallMs += 60_000
    monoMs += 50
    stream.lastActivityAt = Date.now() - 60_000
    // Watchdog wakes at ~80ms, sees wallJumpMs=59_950 >= 1000 AND silentMs=60s > staleTimeoutMs=120ms, launches 400ms decisive probe.
    // Pong arrives in 120ms: must NOT be killed at 50ms by a re-armed passive watchdog!
    await waitFor(() => probeCount >= 1, 1000, 'wall jump triggered decisive probe')
    await sleep(220)
    assert.equal(openCount, 1, 'healthy 120ms pong must succeed without passive watchdog killing socket at 50ms')
    assert.equal(stream.state, 'live')

    // 2) Visible-tab resume() (backgroundSince === null) after another 5s wall jump must detect sleep jump and probe!
    const probesBefore = probeCount
    wallMs += 5_000
    monoMs += 10
    stream.resume()
    await waitFor(() => probeCount > probesBefore, 1000, 'visible-tab resume() detected wall jump via sampleWallJumpMs before consumeForegroundSleepGapMs')
    stream.stop()
  } finally {
    env.restore()
  }
})

test('ClientEventStream & DocumentStream: idle_silence probe HTTP 404/405 re-arms passive watchdog so silent half-open socket still reconnects', async () => {
  const env = installEnv('http://127.0.0.1:9996')
  try {
    const mod = await bundleModules(`
      export * as cs from './src/lib/api/clientStream.ts';
      export { DocumentStream } from './src/lib/api/documentStream.ts';
      export { ApiError } from './src/lib/api/client.ts';
    `) as {
      cs: typeof import('../src/lib/api/clientStream.ts')
      DocumentStream: typeof import('../src/lib/api/documentStream.ts').DocumentStream
      ApiError: typeof import('../src/lib/api/client.ts').ApiError
    }

    // 1) ClientEventStream
    let csOpens = 0
    let csProbes = 0
    const cs = new mod.cs.ClientEventStream({
      staleTimeoutMs: 260,
      idleProbeMs: 80,
      decisiveProbeTimeoutMs: 200,
      openSse: async () => {
        csOpens++
        return {
          ok: true,
          status: 200,
          streamId: `s404_${csOpens}`,
          source: { onopen: null, onerror: null, addEventListener() {}, close() {} },
          close() {},
        }
      },
      probeStream: async () => {
        csProbes++
        throw new mod.ApiError('E_NOT_FOUND', 'probe endpoint unsupported', 404)
      },
    })
    cs.start()
    await waitFor(() => cs.state === 'live', 1000)
    await waitFor(() => csProbes >= 1, 1000, 'ClientEventStream idle_silence probe attempted')
    await waitFor(() => csOpens >= 2, 1500, 'ClientEventStream passive watchdog re-armed after 404 and reconnected dead socket')
    cs.stop()

    // 2) DocumentStream
    let dsOpens = 0
    let dsProbes = 0
    const fakeClient = {
      urlOf: (path: string) => `http://127.0.0.1:9996${path}`,
      post: async (path: string) => {
        if (path === '/api/v1/docs/stream/probe') {
          dsProbes++
          throw new mod.ApiError('E_METHOD_NOT_ALLOWED', 'probe unsupported', 405)
        }
        return { ticket: 'tk_1' }
      },
    }
    const ds = new mod.DocumentStream({
      client: fakeClient as unknown as import('../src/lib/api/client.ts').HubClient,
      after: 0,
      onChange: () => {},
      staleTimeoutMs: 260,
      idleProbeMs: 80,
      decisiveProbeTimeoutMs: 200,
      source: () => {
        dsOpens++
        const id = `d405_${dsOpens}`
        const listeners = new Map<string, ((ev: { data?: string }) => void)[]>()
        queueMicrotask(() => {
          for (const cb of listeners.get('subscribed') ?? []) {
            cb({ data: JSON.stringify({ latestSeq: 0, streamId: id }) })
          }
        })
        return {
          onerror: null,
          addEventListener(type: string, cb: (ev: { data?: string }) => void) {
            listeners.set(type, [...(listeners.get(type) ?? []), cb])
          },
          close() {},
        }
      },
    })
    ds.start()
    await waitFor(() => ds.isLive, 1000, 'DocumentStream initial live')
    await waitFor(() => dsProbes >= 1, 1000, 'DocumentStream idle_silence probe attempted')
    await waitFor(() => dsOpens >= 2, 1500, 'DocumentStream passive watchdog re-armed after 405 and reconnected dead socket')
    ds.stop()
  } finally {
    env.restore()
  }
})
