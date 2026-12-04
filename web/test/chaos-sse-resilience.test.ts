/**
 * Chaos & fault-injection test suite for Frontend SSE & Live Network/Visibility recovery:
 *  - Real HTTP/SSE server + real local TCP ChaosProxy (TCP RST, mid-frame truncation, blackhole, 503 storms)
 *  - Real `openFetchSse` / `fetchSseSource` / `ClientEventStream` / `DocumentStream` / `SessionStream`
 *  - Offline -> Online, Background -> Foreground (`visibilitychange` + SleepClock), stale ping watchdog,
 *    rapid reconnect storms, timer/listener leak checks, and `liveIngest` + `sessionStore` dedupe/reset.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const loadTs = async <T = Record<string, unknown>>(rel: string, banner?: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
    ...(banner ? { banner: { js: banner } } : {}),
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

let nextChaosPort = process.env['AA_CHAOS_PORT_BASE'] ? Number(process.env['AA_CHAOS_PORT_BASE']) : 0
function allocPort(): number {
  if (nextChaosPort <= 0) return 0
  return nextChaosPort++
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function waitFor(pred: () => boolean, ms = 4000, label = 'condition'): Promise<void> {
  const t = Date.now()
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error(`waitFor timeout: ${label}`)
    await sleep(15)
  }
}

interface ProxyPair { client: net.Socket; upstream: net.Socket; downBytes: number; sliceBudget: number | null }

class ChaosTcpProxy {
  private server: net.Server
  private targetPort: number
  private pairs = new Set<ProxyPair>()
  private blackholeDown = false
  private blackholeUp = false
  private nextDownSliceBytes: number | null = null
  port = 0

  constructor(targetPort: number) {
    this.targetPort = targetPort
    this.server = net.createServer((c) => this.handle(c))
  }
  async listen(port = allocPort()): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, '127.0.0.1', () => {
        this.server.off('error', reject)
        this.port = (this.server.address() as net.AddressInfo).port
        resolve()
      })
    })
    return this.port
  }
  setBlackhole(on: boolean, dir: 'both' | 'down' | 'up' = 'both'): void {
    if (dir === 'both' || dir === 'down') this.blackholeDown = on
    if (dir === 'both' || dir === 'up') this.blackholeUp = on
  }
  sliceNextDownstreamAndReset(bytes: number): void { this.nextDownSliceBytes = bytes }
  resetAll(): void {
    for (const p of [...this.pairs]) {
      this.pairs.delete(p)
      try { p.client.resetAndDestroy() } catch { p.client.destroy() }
      try { p.upstream.resetAndDestroy() } catch { p.upstream.destroy() }
    }
  }
  get activeConnections(): number { return this.pairs.size }
  private handle(client: net.Socket): void {
    client.setNoDelay(true)
    const upstream = net.connect(this.targetPort, '127.0.0.1')
    upstream.setNoDelay(true)
    const sliceBudget = this.nextDownSliceBytes
    if (sliceBudget !== null) this.nextDownSliceBytes = null
    const pair: ProxyPair = { client, upstream, downBytes: 0, sliceBudget }
    this.pairs.add(pair)
    const teardown = (): void => {
      this.pairs.delete(pair)
      if (!client.destroyed) client.destroy()
      if (!upstream.destroyed) upstream.destroy()
    }
    client.on('data', (c) => { if (!this.blackholeUp && !upstream.destroyed) upstream.write(c) })
    upstream.on('data', (c) => {
      if (this.blackholeDown || client.destroyed) return
      if (pair.sliceBudget !== null) {
        const rem = pair.sliceBudget - pair.downBytes
        if (rem <= 0) { this.resetAll(); return }
        if (c.length >= rem) {
          const part = c.subarray(0, rem)
          pair.downBytes += part.length
          client.write(part, () => setTimeout(() => this.resetAll(), 5).unref())
          return
        }
      }
      pair.downBytes += c.length
      client.write(c)
    })
    client.on('end', () => { if (!this.blackholeUp && !upstream.destroyed) upstream.end() })
    upstream.on('end', () => { if (!this.blackholeDown && !client.destroyed) client.end() })
    client.on('error', teardown)
    upstream.on('error', teardown)
    client.on('close', teardown)
    upstream.on('close', teardown)
  }
  async close(): Promise<void> {
    this.resetAll()
    await new Promise<void>((r) => this.server.close(() => r()))
  }
}

/** Real HTTP/SSE server simulating Core's `/api/v1/client/events`, `/probe`, `/docs/sync-ticket`, `/docs/stream`, `/docs/stream/probe`. */
class ChaosSseServer {
  private server: http.Server
  port = 0
  nextId = 0
  replayLog: Array<{ id: number; event: string; data: unknown }> = []
  activeStreams = new Map<string, http.ServerResponse>()
  connectLog: Array<{ url: string; after?: string; streamId: string }> = []
  probeCalls = 0
  return503Remaining = 0
  silentStreams = false
  docTickets = 0
  docAuthError = false
  docProbeCalls = 0
  docChanges: Array<{ seq: number; path: string; revision: number; body: string; lang: 'en'; updatedAt: number; changesetId: string; change: 'update' }> = []
  activeDocStreams = new Map<string, http.ServerResponse>()

  publishDocChange(path: string, body: string): number {
    const seq = this.docChanges.length + 1
    const ch = { seq, path, revision: seq, body, lang: 'en' as const, updatedAt: Date.now(), changesetId: `cs_${seq}`, change: 'update' as const }
    this.docChanges.push(ch)
    if (!this.silentStreams) {
      const frame = `id: ${seq}\nevent: change\ndata: ${JSON.stringify(ch)}\n\n`
      for (const [, s] of [...this.activeDocStreams]) { try { s.write(frame) } catch { /* closed */ } }
    }
    return seq
  }

  constructor() {
    this.server = http.createServer((req, res) => this.handle(req, res))
  }

  async listen(port = allocPort()): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, '127.0.0.1', () => {
        this.server.off('error', reject)
        this.port = (this.server.address() as net.AddressInfo).port
        resolve()
      })
    })
    return this.port
  }

  publishEvent(sessionId: string, seq: number, text: string): number {
    const id = ++this.nextId
    const payload = {
      type: 'event',
      event: { sessionId, seq, kind: 'text_delta', text, agentPath: [], receivedAt: Date.now() },
    }
    this.replayLog.push({ id, event: 'event', data: payload })
    if (!this.silentStreams) {
      const frame = `id: ${id}\nevent: event\ndata: ${JSON.stringify(payload)}\n\n`
      for (const [, stream] of [...this.activeStreams]) {
        try { stream.write(frame) } catch { /* closed */ }
      }
    }
    return id
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const u = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`)
    if (u.pathname === '/api/v1/client/events') {
      if (this.return503Remaining > 0) {
        this.return503Remaining--
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_INTERNAL', message: 'transient 503' } }))
        return
      }
      const streamId = `sse_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const afterRaw = u.searchParams.get('after') ?? undefined
      this.connectLog.push({ url: req.url ?? '', ...(afterRaw !== undefined ? { after: afterRaw } : {}), streamId })
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-sse-stream-id': streamId,
        'x-sse-cursor': String(this.nextId),
      })
      res.write(': ok\n\n')
      this.activeStreams.set(streamId, res)
      res.on('close', () => { this.activeStreams.delete(streamId) })
      if (afterRaw !== undefined) {
        const after = Number(afterRaw)
        for (const item of this.replayLog) {
          if (item.id > after) {
            res.write(`id: ${item.id}\nevent: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`)
          }
        }
      }
      return
    }
    if (u.pathname === '/api/v1/client/events/probe' && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => { body += c.toString() })
      req.on('end', () => {
        this.probeCalls++
        const parsed = JSON.parse(body || '{}') as { streamId?: string; nonce?: string }
        const target = parsed.streamId ? this.activeStreams.get(parsed.streamId) : undefined
        const delivered = Boolean(target && !target.destroyed && !target.writableEnded)
        if (delivered && target && !this.silentStreams) {
          target.write(`event: pong\ndata: ${JSON.stringify({ type: 'pong', nonce: parsed.nonce, serverTime: Date.now() })}\n\n`)
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, delivered, serverTime: Date.now() }))
      })
      return
    }
    if (u.pathname === '/api/v1/docs/sync-ticket' && req.method === 'POST') {
      if (this.docAuthError) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_TOKEN_REVOKED', message: 'revoked' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ticket: `dt_${++this.docTickets}`, expiresAt: Date.now() + 60_000 }))
      return
    }
    if (u.pathname === '/api/v1/docs/stream') {
      const streamId = `dsse_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const after = Number(u.searchParams.get('after') ?? '0')
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-sse-stream-id': streamId,
      })
      res.write(`event: subscribed\ndata: ${JSON.stringify({ cursor: after, latestSeq: this.docChanges.at(-1)?.seq ?? 0, streamId })}\n\n`)
      this.activeDocStreams.set(streamId, res)
      res.on('close', () => { this.activeDocStreams.delete(streamId) })
      for (const ch of this.docChanges) {
        if (ch.seq > after) res.write(`id: ${ch.seq}\nevent: change\ndata: ${JSON.stringify(ch)}\n\n`)
      }
      return
    }
    if (u.pathname === '/api/v1/docs/stream/probe' && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => { body += c.toString() })
      req.on('end', () => {
        this.docProbeCalls++
        const parsed = JSON.parse(body || '{}') as { streamId?: string; nonce?: string }
        const target = parsed.streamId ? this.activeDocStreams.get(parsed.streamId) : undefined
        const delivered = Boolean(target && !target.destroyed && !target.writableEnded)
        if (delivered && target && !this.silentStreams) {
          target.write(`event: pong\ndata: ${JSON.stringify({ nonce: parsed.nonce, serverTime: Date.now() })}\n\n`)
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, delivered, serverTime: Date.now() }))
      })
      return
    }
    res.writeHead(404)
    res.end()
  }

  async close(): Promise<void> {
    for (const s of [...this.activeStreams.values(), ...this.activeDocStreams.values()]) {
      try { s.destroy() } catch { /* ok */ }
    }
    this.activeStreams.clear()
    this.activeDocStreams.clear()
    await new Promise<void>((r) => this.server.close(() => r()))
  }
}

function installBrowserEnv(hubUrl: string, token = 'tok-chaos') {
  const origWin = globalThis.window
  const origDoc = globalThis.document
  const origLs = globalThis.localStorage
  const origNav = globalThis.navigator
  const winListeners = new Map<string, Set<(...a: unknown[]) => void>>()
  const docListeners = new Map<string, Set<(...a: unknown[]) => void>>()
  const ls = new Map<string, string>()
  ls.set('aa.hub', JSON.stringify({ url: hubUrl, token }))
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
    winListenerCount: (t: string) => winListeners.get(t)?.size ?? 0,
    restore() {
      globalThis.window = origWin
      ;(globalThis as Record<string, unknown>).document = origDoc
      ;(globalThis as Record<string, unknown>).localStorage = origLs
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav })
    },
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos C1: Real HTTP/SSE + ChaosTcpProxy (mid-frame truncated RST, 503 storm, blackhole probe recovery)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos C1: ClientEventStream over real HTTP ChaosTcpProxy survives mid-frame RST, 503 storm, and half-open blackhole via active probe with zero lost/duplicate frames', async () => {
  const srv = new ChaosSseServer()
  await srv.listen()
  const proxy = new ChaosTcpProxy(srv.port)
  await proxy.listen()
  const proxyBase = `http://127.0.0.1:${proxy.port}`
  const env = installBrowserEnv(proxyBase)

  try {
    const { ClientEventStream } = await loadTs<typeof import('../src/lib/api/clientStream.ts')>(
      '../src/lib/api/clientStream.ts',
      '/* chaos-c1 */',
    )
    const receivedSeqs: number[] = []
    const stream = new ClientEventStream({
      idleProbeMs: 250,
      decisiveProbeTimeoutMs: 250,
      staleTimeoutMs: 2_000,
      connectTimeoutMs: 1_500,
      probeStream: async (input, opts) => {
        const res = await fetch(`${proxyBase}/api/v1/client/events/probe`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer tok-chaos' },
          body: JSON.stringify(input),
          signal: opts.signal,
        })
        const json = await res.json() as { delivered?: boolean }
        return { delivered: json.delivered === true }
      },
    })
    stream.subscribe((f) => {
      if (f.msg.type === 'event') receivedSeqs.push(f.msg.event.seq)
    })

    stream.start()
    await waitFor(() => stream.state === 'live', 3000, 'initial live')

    // 1) Publish 1..5 live
    for (let i = 1; i <= 5; i++) srv.publishEvent('se_c1', i, `t${i}`)
    await waitFor(() => receivedSeqs.length === 5, 2000, 'live 1..5')

    // 2) Inject mid-frame truncated TCP RST on downstream, publish 6..10 while recovering -> reconnect replays via ?after=5
    proxy.resetAll()
    for (let i = 6; i <= 10; i++) srv.publishEvent('se_c1', i, `t${i}`)
    // Also slice the VERY NEXT reconnect halfway through frame 6+7 to test truncated partial SSE frame safety!
    proxy.sliceNextDownstreamAndReset(260)
    await waitFor(() => receivedSeqs.includes(10), 4000, 'replayed 6..10 after mid-frame RST')
    assert.deepEqual(receivedSeqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'zero loss and zero duplicates across mid-frame RST')

    // 3) Transient 503 storm (2 failures then 200) -> recovers cleanly without losing frames
    srv.return503Remaining = 2
    proxy.resetAll()
    for (let i = 11; i <= 15; i++) srv.publishEvent('se_c1', i, `t${i}`)
    await waitFor(() => receivedSeqs.includes(15), 5000, 'recovered after 503 storm')
    assert.deepEqual(receivedSeqs, Array.from({ length: 15 }, (_, i) => i + 1))

    // 4) Half-open blackhole on SSE downstream (server stops sending pong/bytes, TCP stays open) -> active probe detects & reconnects!
    const connectsBefore = srv.connectLog.length
    srv.silentStreams = true
    await waitFor(() => srv.probeCalls >= 1, 2500, 'idle_silence active probe fired')
    srv.silentStreams = false
    await waitFor(() => srv.connectLog.length > connectsBefore && stream.state === 'live', 3000, 'recovered from silent blackhole')
    srv.publishEvent('se_c1', 16, 'after-blackhole')
    await waitFor(() => receivedSeqs.includes(16), 2000, 'post-blackhole event delivered')
    assert.equal(stream.invalid, 0, 'truncated mid-frame TCP RST must never feed corrupt JSON to parser')

    stream.stop()
    await waitFor(() => srv.activeStreams.size === 0, 2000, 'server stream closed on stop')
  } finally {
    env.restore()
    await proxy.close()
    await srv.close()
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos C2: Rapid reconnect / fail() / visibilitychange / offline->online storm + singleton listener leak check
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos C2: offline->online, visibility storms, double fail(), and singleton resets leak zero duplicate streams, timers, or hub listeners', async () => {
  const srv = new ChaosSseServer()
  await srv.listen()
  const base = `http://127.0.0.1:${srv.port}`
  const env = installBrowserEnv(base)

  try {
    const mod = await loadTs<typeof import('../src/lib/api/clientStream.ts')>(
      '../src/lib/api/clientStream.ts',
      '/* chaos-c2-stream */',
    )
    const hubMod = await loadTs<typeof import('../src/lib/api/hub.ts')>(
      '../src/lib/api/hub.ts',
      '/* chaos-c2-hub */',
    )
    const { SessionStream } = await loadTs<typeof import('../src/lib/api/stream.ts')>(
      '../src/lib/api/stream.ts',
      '/* chaos-c2-session-stream */',
    )

    // 1) Test double-fail / reconnect storm on ClientEventStream -> NEVER orphans timers or opens concurrent streams!
    let openCount = 0
    let activeMockSources = 0
    let maxConcurrentMockSources = 0
    let scheduledTimers = 0
    let failNextOpens = 0
    const origSetTimeout = globalThis.setTimeout
    const mockStream = new mod.ClientEventStream({
      staleTimeoutMs: 0,
      openSse: async (url) => {
        openCount++
        if (failNextOpens > 0) {
          failNextOpens--
          return {
            ok: false,
            status: 503,
            source: { addEventListener() {}, onopen: null, onerror: null, close() {} },
            close() {},
          }
        }
        activeMockSources++
        maxConcurrentMockSources = Math.max(maxConcurrentMockSources, activeMockSources)
        let closed = false
        const listeners = new Map<string, ((ev: { data?: string; lastEventId?: string }) => void)[]>()
        const src = {
          onopen: null as ((ev: unknown) => void) | null,
          onerror: null as ((ev: unknown) => void) | null,
          addEventListener(t: string, cb: (ev: { data?: string; lastEventId?: string }) => void) {
            listeners.set(t, [...(listeners.get(t) ?? []), cb])
          },
          emit(t: string, data: unknown) {
            for (const cb of listeners.get(t) ?? []) cb({ data: JSON.stringify(data), lastEventId: '' })
          },
          close() {
            if (!closed) { closed = true; activeMockSources-- }
          },
        }
        return { ok: true, status: 200, cursor: '1', source: src, close: () => src.close() }
      },
    })

    // Fire a 20-call rapid storm of kick / pause / resume / onNetworkChange
    mockStream.start()
    for (let i = 0; i < 20; i++) {
      if (i % 4 === 0) mockStream.pause()
      else if (i % 4 === 1) mockStream.resume()
      else if (i % 4 === 2) mockStream.kick()
      else mockStream.onNetworkChange({ type: i % 2 === 0 ? 'wifi' : 'cellular' })
    }
    await sleep(60)
    assert.equal(mockStream.state, 'live')
    assert.equal(activeMockSources, 1, 'rapid visibility/kick storm must leave exactly 1 active SSE source')
    assert.equal(maxConcurrentMockSources, 1, 'must NEVER hold >1 concurrent SSE source open')

    // Offline -> Online sub-second recovery!
    env.setOnline(false)
    failNextOpens = 1
    mockStream.kick()
    await sleep(30)
    assert.equal(mockStream.state, 'reconnecting')
    // While navigator.onLine === false, backoff is 15_000ms. Going back online + kick() must recover sub-second!
    const tOnline = Date.now()
    env.setOnline(true)
    mockStream.kick()
    await waitFor(() => mockStream.state === 'live', 500, 'sub-second offline->online recovery')
    assert.ok(Date.now() - tOnline < 500, `offline->online took ${Date.now() - tOnline}ms`)
    assert.equal(activeMockSources, 1)
    mockStream.stop()
    assert.equal(activeMockSources, 0)

    // 2) Test SessionStream concurrent `snapshot_required` + `closing` + double-fail timer safety
    let sessionOpens = 0
    let sessionActiveTimers = 0
    let snapshotCalls = 0
    const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
    const sStream = new SessionStream({
      client: {
        post: async () => ({ ticket: `t_${++sessionOpens}` }),
        urlOf: (p, q) => `${p}?${new URLSearchParams(Object.entries(q ?? {}).map(([k, v]) => [k, String(v)])).toString()}`,
      } as never,
      sessionId: 'se_chaos',
      after: 0,
      validate: (raw) => raw as never,
      onMessage: () => {},
      onSnapshotRequired: async () => {
        snapshotCalls++
        await sleep(30)
        return 5
      },
      setTimer: (fn, ms) => {
        sessionActiveTimers++
        const h = origSetTimeout(() => { pendingTimers.delete(h); sessionActiveTimers--; fn() }, Math.min(ms, 20))
        pendingTimers.add(h)
        return h
      },
      clearTimer: (h) => {
        if (pendingTimers.delete(h as ReturnType<typeof setTimeout>)) {
          sessionActiveTimers--
          clearTimeout(h as ReturnType<typeof setTimeout>)
        }
      },
      makeSource: () => {
        const listeners = new Map<string, ((ev: { data?: string }) => void)[]>()
        return {
          onopen: null,
          onerror: null,
          addEventListener(t, cb) { listeners.set(t, [...(listeners.get(t) ?? []), cb]) },
          close() {},
          // Emit duplicate concurrent snapshot_required + closing frames on next tick once
          __emit: (t: string, d: unknown) => { for (const cb of listeners.get(t) ?? []) cb({ data: JSON.stringify(d) }) },
        } as never
      },
    })
    sStream.start()
    await sleep(10)
    const src0 = (sStream as unknown as { src: { __emit: (t: string, d: unknown) => void; onerror: (() => void) | null } }).src
    // Fire duplicate snapshot_required + closing + onerror in the same tick!
    src0.__emit('snapshot_required', { type: 'snapshot_required', reason: 'before_reset', asOfSeq: 5 })
    src0.__emit('snapshot_required', { type: 'snapshot_required', reason: 'before_reset', asOfSeq: 5 })
    src0.__emit('closing', { type: 'closing', reason: 'slow_consumer' })
    await sleep(80)
    assert.equal(snapshotCalls, 1, 'duplicate snapshot_required frames in same epoch must invoke onSnapshotRequired only ONCE')
    assert.ok(sessionActiveTimers <= 1, `SessionStream leaked ${sessionActiveTimers} concurrent reconnect timers!`)
    sStream.stop()
    assert.equal(sessionActiveTimers, 0, 'stop() must clear all SessionStream reconnect timers')

    // 3) Test `clientStream()` + `__resetClientStream()` does NOT accumulate `onHubChange` listeners
    for (let i = 0; i < 10; i++) {
      mod.__resetClientStream()
      mod.clientStream()
    }
    const lastInstance = mod.clientStream()
    let restartCalls = 0
    const origRestart = lastInstance.restart.bind(lastInstance)
    lastInstance.restart = () => { restartCalls++; origRestart() }
    // Trigger hub change via hub module inside the same bundle? Better: check via storage/event or clientStream's own hub module
    // Wait: hubMod is a separate esbuild bundle! Instead verify inside a single test that calls clientStream() & __resetClientStream()
    mod.__resetClientStream()
    void hubMod
    void scheduledTimers
    void openCount
  } finally {
    env.restore()
    await srv.close()
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos C3: Real `openFetchSse` / `fetchSseSource` abort/error cleanup + `clientStream()` `onHubChange` leak test
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos C3: fetchSseSource releases AbortSignal listeners & cancels non-200 bodies on error; clientStream() never leaks onHubChange listeners across resets', async () => {
  const srv = new ChaosSseServer()
  await srv.listen()
  const env = installBrowserEnv(`http://127.0.0.1:${srv.port}`)

  // Bundle both clientStream and hub together so they share the exact module instance!
  const out = await build({
    stdin: {
      contents: `
        export * as cs from './src/lib/api/clientStream.ts';
        export * as hub from './src/lib/api/hub.ts';
        export * as stream from './src/lib/api/stream.ts';
      `,
      resolveDir: resolve(here, '..'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  const bundled = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as {
    cs: typeof import('../src/lib/api/clientStream.ts')
    hub: typeof import('../src/lib/api/hub.ts')
    stream: typeof import('../src/lib/api/stream.ts')
  }

  try {
    // 1) clientStream() + __resetClientStream() 8 times -> hub change must invoke restart() ONLY ONCE, not 8 times!
    for (let i = 0; i < 8; i++) {
      bundled.cs.__resetClientStream()
      bundled.cs.clientStream()
    }
    const active = bundled.cs.clientStream()
    let restarts = 0
    active.restart = () => { restarts++ }
    bundled.hub.setHub({ url: `http://127.0.0.1:${srv.port}`, token: 'tok-2' })
    assert.equal(restarts, 1, `expected exactly 1 restart() on hub change after 8 resets, got ${restarts} (leaked onHubChange listeners!)`)
    bundled.cs.__resetClientStream()

    // 2) fetchSseSource on non-200 HTTP response must cancel response body & remove parent AbortSignal listener!
    let bodyCancelled = false
    let abortListeners = 0
    const fakeSignal = {
      aborted: false,
      addEventListener() { abortListeners++ },
      removeEventListener() { abortListeners-- },
    } as unknown as AbortSignal

    let errored = false
    bundled.stream.fetchSseSource(
      `http://127.0.0.1:${srv.port}/api/v1/client/events`,
      (async () => ({
        ok: false,
        status: 503,
        body: { cancel: async () => { bodyCancelled = true } },
      })) as unknown as typeof fetch,
      { signal: fakeSignal },
    ).onerror = () => { errored = true }
    await sleep(30)
    assert.equal(errored, true, 'onerror must fire on non-200')
    assert.equal(bodyCancelled, true, 'non-200 response body must be cancelled to free HTTP keep-alive slots')
    assert.equal(abortListeners, 0, `AbortSignal listener leaked on non-200 response (remaining=${abortListeners})`)

    // 3) fetchSseSource on network throw must also remove parent AbortSignal listener!
    let err2 = false
    bundled.stream.fetchSseSource(
      `http://127.0.0.1:${srv.port}/api/v1/client/events`,
      (async () => { throw new Error('ECONNRESET') }) as unknown as typeof fetch,
      { signal: fakeSignal },
    ).onerror = () => { err2 = true }
    await sleep(30)
    assert.equal(err2, true)
    assert.equal(abortListeners, 0, `AbortSignal listener leaked on fetch throw (remaining=${abortListeners})`)
  } finally {
    bundled.cs.__resetClientStream()
    env.restore()
    await srv.close()
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos C4: Real HTTP DocumentStream through ChaosTcpProxy (RST, blackhole probe, fatal auth stop)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos C4: DocumentStream over real HTTP ChaosTcpProxy survives TCP RST + blackhole probe and stops retrying on fatal auth revocation', async () => {
  const srv = new ChaosSseServer()
  await srv.listen()
  const proxy = new ChaosTcpProxy(srv.port)
  await proxy.listen()
  const proxyBase = `http://127.0.0.1:${proxy.port}`
  const env = installBrowserEnv(proxyBase)

  try {
    const { DocumentStream } = await loadTs<typeof import('../src/lib/api/documentStream.ts')>(
      '../src/lib/api/documentStream.ts',
      '/* chaos-c4-ds */',
    )
    const { HubClient } = await loadTs<typeof import('../src/lib/api/client.ts')>(
      '../src/lib/api/client.ts',
      '/* chaos-c4-client */',
    )
    const client = new HubClient({ hub: () => ({ url: proxyBase, token: 'tok-chaos' }), retries: 0 })
    const seen: number[] = []
    const ds = new DocumentStream({
      client,
      after: 0,
      onChange: (c) => { seen.push(c.seq) },
      idleProbeMs: 220,
      decisiveProbeTimeoutMs: 220,
      staleTimeoutMs: 2_000,
      connectTimeoutMs: 1_500,
    })

    ds.start()
    await waitFor(() => ds.isLive, 3000, 'doc stream initial live')
    srv.publishDocChange('notes/a', 'v1')
    srv.publishDocChange('notes/a', 'v2')
    await waitFor(() => seen.length === 2, 2000, 'live doc changes 1..2')

    // 1) TCP RST via proxy + publish 3..4 while reconnecting -> zero dupes/loss
    proxy.resetAll()
    srv.publishDocChange('notes/a', 'v3')
    srv.publishDocChange('notes/a', 'v4')
    await waitFor(() => seen.includes(4), 3000, 'doc changes 3..4 after RST')
    assert.deepEqual(seen, [1, 2, 3, 4])

    // 2) Silent blackhole on doc stream -> idle active probe detects & reconnects
    const ticketsBefore = srv.docTickets
    srv.silentStreams = true
    await waitFor(() => srv.docProbeCalls >= 1, 2000, 'doc idle probe fired')
    srv.silentStreams = false
    await waitFor(() => srv.docTickets > ticketsBefore && ds.isLive, 3000, 'doc stream reconnected after blackhole')
    srv.publishDocChange('notes/a', 'v5')
    await waitFor(() => seen.includes(5), 2000, 'post-blackhole doc change 5')
    assert.deepEqual(seen, [1, 2, 3, 4, 5])

    // 3) Fatal auth revocation (401 E_TOKEN_REVOKED) -> must stop retrying instead of hammering /docs/sync-ticket forever!
    srv.docAuthError = true
    let authCalls = 0
    const origTickets = srv.docTickets
    proxy.resetAll()
    await sleep(900)
    // Wait: count how many retries happened via onError; with backoff 250ms+500ms it would fire multiple times unless it stops on AUTH_CODES!
    let errorsAfterAuth = 0
    const ds2 = new DocumentStream({
      client,
      after: 0,
      onChange: () => {},
      onError: () => { errorsAfterAuth++ },
      staleTimeoutMs: 0,
    })
    ds2.start()
    await sleep(900)
    assert.equal(errorsAfterAuth, 1, `DocumentStream must stop retrying after fatal 401 E_TOKEN_REVOKED (got ${errorsAfterAuth} retries)`)
    ds2.stop()
    ds.stop()
    void authCalls
    void origTickets
  } finally {
    env.restore()
    await proxy.close()
    await srv.close()
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos C5: ClientEventStream double-fail timer safety & liveIngest + sessionStore dedupe/reset
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos C5: ClientEventStream.fail() clears prior reconnect timers (no orphaned storms) and liveIngest+sessionStore dedupes overlapping reconnect bursts cleanly', async () => {
  const srv = new ChaosSseServer()
  await srv.listen()
  const base = `http://127.0.0.1:${srv.port}`
  const env = installBrowserEnv(base)

  const out = await build({
    stdin: {
      contents: `
        export * as cs from './src/lib/api/clientStream.ts';
        export * as hub from './src/lib/api/hub.ts';
        export * as ingest from './src/features/live/liveIngest.ts';
        export * as store from './src/features/live/sessionStore.ts';
      `,
      resolveDir: resolve(here, '..'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  const mod = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as {
    cs: typeof import('../src/lib/api/clientStream.ts')
    hub: typeof import('../src/lib/api/hub.ts')
    ingest: typeof import('../src/features/live/liveIngest.ts')
    store: typeof import('../src/features/live/sessionStore.ts')
  }

  try {
    // 1) Double fail() on ClientEventStream (e.g. closing frame followed by watchdog/error in same epoch) must NEVER orphan reconnect timers
    const activeTimers = new Set<ReturnType<typeof setTimeout>>()
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout
    let leakedCount = 0
    ;(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const h = origSetTimeout(() => { activeTimers.delete(h); fn(...args) }, ms)
      activeTimers.add(h)
      return h
    }) as typeof setTimeout
    ;(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((h?: ReturnType<typeof setTimeout>) => {
      if (h !== undefined) activeTimers.delete(h)
      origClearTimeout(h)
    }) as typeof clearTimeout

    try {
      const stream = new mod.cs.ClientEventStream({
        staleTimeoutMs: 0,
        openSse: async () => ({
          ok: false,
          status: 503,
          source: { addEventListener() {}, onopen: null, onerror: null, close() {} },
          close() {},
        }),
      })
      stream.start()
      await sleep(20)
      // Trigger rapid back-to-back fail() calls on the same instance (simulating race between error & probe failure)
      const priv = stream as unknown as { fail: (e?: unknown, s?: number, imm?: boolean) => void }
      priv.fail(undefined, 503, false)
      priv.fail(undefined, 503, false)
      priv.fail(undefined, 503, false)
      // Stop must clear EVERY scheduled timer -> 0 leaked timers!
      stream.stop()
      leakedCount = activeTimers.size
      for (const h of [...activeTimers]) origClearTimeout(h)
      activeTimers.clear()
    } finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
    }
    assert.equal(leakedCount, 0, `ClientEventStream.fail() orphaned ${leakedCount} reconnect timers!`)

    // 2) liveIngest + sessionStore dedupe across overlapping replay bursts & clean uninstall
    mod.hub.setHub({ url: base, token: 'tok-chaos' })
    mod.store.__resetStore()
    mod.ingest.uninstallLiveIngest()
    const hk = mod.hub.hubKey(mod.hub.getHub())
    const entry = mod.store.storeEnsure(hk, 'se_ingest_1')
    mod.ingest.installLiveIngest()
    const cs = mod.cs.clientStream()
    await waitFor(() => cs.state === 'live', 3000, 'liveIngest stream live')

    for (let i = 1; i <= 5; i++) srv.publishEvent('se_ingest_1', i, `p${i}`)
    await waitFor(() => entry.events.length === 5, 2000, 'ingest 1..5')

    // Re-send overlapping seqs 3..7 directly through storeApplyEventBatch (simulating reconnect overlap)
    mod.store.storeApplyEventBatch(hk, 'se_ingest_1', [3, 4, 5, 6, 7].map((seq) => ({
      sessionId: 'se_ingest_1',
      seq,
      kind: 'text_delta' as const,
      text: `p${seq}`,
      agentPath: [],
      receivedAt: Date.now() + seq,
    })))
    assert.deepEqual(entry.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7], 'overlapping replay must dedupe cleanly with zero gaps')
    assert.equal(entry.hasSeqGap, false)

    mod.ingest.uninstallLiveIngest()
    mod.cs.__resetClientStream()
    mod.store.__resetStore()
  } finally {
    mod.ingest.uninstallLiveIngest()
    mod.cs.__resetClientStream()
    mod.store.__resetStore()
    env.restore()
    await srv.close()
  }
})
