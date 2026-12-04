/**
 * Chaos & fault-injection test suite for Core Hub network resilience, crash recovery, SSE replay,
 * and fanout/connection-table leak safety.
 *
 * Uses a real local TCP proxy (`ChaosTcpProxy`) injecting TCP RST (`resetAndDestroy`), half-open
 * blackholes, latency/jitter, mid-frame byte truncation, and Core restarts against real Core +
 * embedded Postgres + real WebSocket/SSE clients + real SIGKILL'd child processes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { PROTOCOL_VERSION, type SessionEventDraft } from '@anywhereai/protocol'
import { loadConfig } from '../src/config.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { Db } from '../src/db/pool.ts'
import { startEmbedded, createDatabase } from '../src/db/embedded.ts'
import { bootCore, type Core } from '../src/boot.ts'
import { pruneSseReplay } from '../src/hub/sse-replay.ts'
import { ADMIN, TestDevice, ev, nodeHello, openSse, sleep, waitFor, type Env } from './helpers.ts'

// Optional port allocation within a dedicated range (e.g. AA_CHAOS_PORT_BASE=19801), defaulting to 0 (OS ephemeral).
let nextChaosPort = process.env['AA_CHAOS_PORT_BASE'] ? Number(process.env['AA_CHAOS_PORT_BASE']) : 0
function allocPort(): number {
  if (nextChaosPort <= 0) return 0
  return nextChaosPort++
}

interface ProxyPair {
  client: net.Socket
  upstream: net.Socket
  downBytes: number
  upBytes: number
  sliceBudget: number | null
  downChain: Promise<void>
  upChain: Promise<void>
}

/**
 * Local TCP chaos proxy transparent to HTTP, SSE, and WebSocket traffic.
 * Supports true TCP RST (`resetAndDestroy`), half-open blackholes, jittered latency,
 * mid-frame byte truncation + RST, and live upstream retargeting (for server restarts).
 */
class ChaosTcpProxy {
  private server: net.Server
  private targetPort: number
  private pairs = new Set<ProxyPair>()
  private blackholeUp = false
  private blackholeDown = false
  private latencyMs = 0
  private jitterMs = 0
  private nextDownSliceBytes: number | null = null
  private dropEveryNth = 0
  private connCount = 0
  port = 0
  totalConnections = 0
  resetsInjected = 0

  constructor(targetPort: number) {
    this.targetPort = targetPort
    this.server = net.createServer((client) => this.handleConn(client))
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

  setTargetPort(port: number): void { this.targetPort = port }
  setBlackhole(on: boolean, dir: 'both' | 'up' | 'down' = 'both'): void {
    if (dir === 'both' || dir === 'up') this.blackholeUp = on
    if (dir === 'both' || dir === 'down') this.blackholeDown = on
  }
  setLatency(delayMs: number, jitterMs = 0): void { this.latencyMs = delayMs; this.jitterMs = jitterMs }
  sliceNextDownstreamAndReset(bytesAfterHeader: number): void { this.nextDownSliceBytes = bytesAfterHeader }
  setDropEveryNth(n: number): void { this.dropEveryNth = n }
  get activeConnections(): number { return this.pairs.size }

  /** Hard TCP RST on every active proxied connection. */
  resetAll(): number {
    let n = 0
    for (const p of [...this.pairs]) {
      this.resetPair(p)
      n++
    }
    return n
  }

  private resetPair(p: ProxyPair): void {
    this.pairs.delete(p)
    this.resetsInjected++
    try { p.client.resetAndDestroy() } catch { try { p.client.destroy() } catch { /* ok */ } }
    try { p.upstream.resetAndDestroy() } catch { try { p.upstream.destroy() } catch { /* ok */ } }
  }

  private handleConn(client: net.Socket): void {
    this.totalConnections++
    this.connCount++
    client.setNoDelay(true)
    if (this.dropEveryNth > 0 && this.connCount % this.dropEveryNth === 0) {
      this.resetsInjected++
      try { client.resetAndDestroy() } catch { client.destroy() }
      return
    }
    const upstream = net.connect(this.targetPort, '127.0.0.1')
    upstream.setNoDelay(true)
    const sliceBudget = this.nextDownSliceBytes
    if (sliceBudget !== null) this.nextDownSliceBytes = null

    const pair: ProxyPair = {
      client,
      upstream,
      downBytes: 0,
      upBytes: 0,
      sliceBudget,
      downChain: Promise.resolve(),
      upChain: Promise.resolve(),
    }
    this.pairs.add(pair)

    const teardown = (): void => {
      this.pairs.delete(pair)
      if (!client.destroyed) client.destroy()
      if (!upstream.destroyed) upstream.destroy()
    }

    const forward = (dir: 'up' | 'down', chunk: Buffer): void => {
      if (dir === 'up' && this.blackholeUp) return
      if (dir === 'down' && this.blackholeDown) return
      const delay = this.latencyMs > 0 ? this.latencyMs + Math.floor(Math.random() * (this.jitterMs + 1)) : 0
      const dst = dir === 'up' ? upstream : client
      const writeChunk = (): void => {
        if (dir === 'up' && this.blackholeUp) return
        if (dir === 'down' && this.blackholeDown) return
        if (dst.destroyed) return
        if (dir === 'down' && pair.sliceBudget !== null) {
          const remaining = pair.sliceBudget - pair.downBytes
          if (remaining <= 0) {
            this.resetPair(pair)
            return
          }
          if (chunk.length >= remaining) {
            const part = chunk.subarray(0, remaining)
            pair.downBytes += part.length
            dst.write(part, () => {
              setTimeout(() => this.resetPair(pair), 5).unref()
            })
            return
          }
        }
        if (dir === 'down') pair.downBytes += chunk.length
        else pair.upBytes += chunk.length
        dst.write(chunk)
      }
      if (delay <= 0) {
        writeChunk()
        return
      }
      const next = (dir === 'down' ? pair.downChain : pair.upChain).then(
        () => new Promise<void>((resolve) => {
          const t = setTimeout(() => { writeChunk(); resolve() }, delay)
          t.unref()
        }),
      )
      if (dir === 'down') pair.downChain = next
      else pair.upChain = next
    }

    client.on('data', (chunk) => forward('up', chunk))
    upstream.on('data', (chunk) => forward('down', chunk))
    client.on('end', () => { if (!this.blackholeUp && !upstream.destroyed) upstream.end() })
    upstream.on('end', () => { if (!this.blackholeDown && !client.destroyed) client.end() })
    client.on('error', teardown)
    upstream.on('error', teardown)
    client.on('close', teardown)
    upstream.on('close', teardown)
  }

  async close(): Promise<void> {
    this.resetAll()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }
}

interface RawSseFrame { id?: string; event?: string; data: any }

async function openRawSse(url: string, token: string | null, headers: Record<string, string> = {}) {
  const ac = new AbortController()
  const res = await fetch(url, {
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    signal: ac.signal,
  })
  const frames: RawSseFrame[] = []
  let ended = false
  let error: unknown
  if (res.status === 200 && res.body) {
    const dec = new TextDecoder()
    let buf = ''
    void (async () => {
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true })
          let idx: number
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            const lines = block.split('\n')
            const idLine = lines.find((l) => l.startsWith('id:'))
            const evLine = lines.find((l) => l.startsWith('event:'))
            const dataLine = lines.find((l) => l.startsWith('data:'))
            if (!dataLine) continue
            frames.push({
              ...(idLine ? { id: idLine.slice(3).trim() } : {}),
              ...(evLine ? { event: evLine.slice(6).trim() } : {}),
              data: JSON.parse(dataLine.slice(5).trim()),
            })
          }
        }
      } catch (e) {
        error = e
      }
      ended = true
    })()
  } else {
    try { await res.body?.cancel() } catch { /* ok */ }
    ended = true
  }
  return {
    status: res.status,
    headers: res.headers,
    frames,
    abort: () => ac.abort(),
    get ended() { return ended },
    get error() { return error },
  }
}

function countResources(): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const r of process.getActiveResourcesInfo()) counts[r] = (counts[r] ?? 0) + 1
  return counts
}

async function bootIsolatedCore(over: Record<string, string> = {}): Promise<{
  core: Core
  dbUrl: string
  root: string
  port: number
  base: string
  wsUrl: string
  pairDevice: (name?: string, role?: 'device' | 'client', scope?: 'read' | 'write' | 'full') => Promise<{ deviceId: string; token: string }>
  http: Env['http']
  stop: (keepDb?: boolean) => Promise<void>
}> {
  const root = await mkdtemp(join(tmpdir(), 'aa-chaos-core-'))
  let pgStop: (() => Promise<void>) | undefined
  let adminUrl = process.env['AA_TEST_PG_URL']
  if (!adminUrl) {
    const pg = await startEmbedded({ dir: join(root, 'pg'), port: allocPort() || undefined })
    adminUrl = pg.url
    pgStop = pg.stop
  }
  const dbUrl = await createDatabase(adminUrl, 'ch_' + randomBytes(4).toString('hex'))
  const log = createRootLogger({ level: 'silent' })
  const portCfg = over['AA_PORT'] ?? String(allocPort())
  const cfg = loadConfig({
    AA_DATA_DIR: join(root, 'data'),
    AA_ADMIN_TOKEN: ADMIN,
    AA_PORT: portCfg,
    AA_HEARTBEAT_MS: '60000',
    AA_RPC_TIMEOUT_MS: '2000',
    AA_HELLO_TIMEOUT_MS: '2000',
    AA_MAX_FRAME_BYTES: '131072',
    AA_MAINT_INTERVAL_MS: '3600000',
    AA_DEVICE_OFFLINE_GRACE_MS: '0',
    AA_CONNECTORS_AUTOSTART: 'false',
    AA_EXTRACT_ENABLED: 'false',
    AA_ANALYTICS_ENABLED: 'false',
    ...over,
  })
  const db = new Db(dbUrl, log)
  const core = await bootCore(cfg, log, db, { tokenizer: false })
  const port = (core.app.server.address() as { port: number }).port
  const base = `http://127.0.0.1:${String(port)}`
  const wsUrl = `ws://127.0.0.1:${String(port)}/api/v1/link`
  return {
    core,
    dbUrl,
    root,
    port,
    base,
    wsUrl,
    async pairDevice(name = 'chaos-dev', role = 'device', scope = 'full') {
      const code = await core.auth.createPairingCode({ kind: 'admin' }, { role, scope })
      const r = await core.auth.pair({
        protocolVersions: [PROTOCOL_VERSION],
        pairingCode: code.pairingCode,
        device: { id: 'local-' + name, name, platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
        client: { kind: 'node', version: '0' },
      }, '127.0.0.1')
      return { deviceId: r.deviceId, token: r.deviceToken }
    },
    async http(method, path, opts = {}) {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) }
      const tok = opts.token === undefined ? ADMIN : opts.token
      if (tok) headers['authorization'] = 'Bearer ' + tok
      if (opts.body !== undefined) headers['content-type'] = 'application/json'
      const qs = opts.query ? Object.entries(opts.query).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&') : ''
      const r = await fetch(base + path + (qs ? (path.includes('?') ? '&' : '?') + qs : ''), {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      })
      const text = await r.text()
      let body: unknown = text
      try { body = JSON.parse(text) } catch { /* not json */ }
      return { status: r.status, body }
    },
    async stop(keepDb = false) {
      await core.stop()
      if (!keepDb) {
        if (pgStop) await pgStop()
        await rm(root, { recursive: true, force: true })
      }
    },
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos 1: Mid-`core.hello` async TCP RST race -> zombie link & heartbeat interval leak
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos 1: TCP RST during async core.hello must not leave zombie links, evict healthy links, or leak heartbeat timers', async () => {
  const env = await bootIsolatedCore({ AA_HEARTBEAT_MS: '1000', AA_DEVICE_OFFLINE_GRACE_MS: '0' })
  const proxy = new ChaosTcpProxy(env.port)
  await proxy.listen()
  try {
    const devA = await env.pairDevice('mid-hello-a', 'device')
    const devB = await env.pairDevice('mid-hello-b', 'device')
    const proxyWsUrl = `ws://127.0.0.1:${proxy.port}/api/v1/link`

    // First, keep devB healthy & online throughout the chaos storm on devB's own deviceId
    const healthyB = new TestDevice({ wsUrl: env.wsUrl } as Env, devB.token, 'mid-hello-b')
    await healthyB.connect()
    assert.equal(env.core.hub.isOnline(devB.deviceId), true)

    await sleep(100)
    const beforeTimeouts = countResources()['Timeout'] ?? 0

    // Fire 30 connections for devA that send `core.hello` and IMMEDIATELY get TCP RST while hello DB awaits are in flight
    for (let i = 0; i < 30; i++) {
      const ws = new WebSocket(proxyWsUrl)
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve())
        ws.once('error', reject)
      })
      ws.on('error', () => { /* expected RST */ })
      ws.send(JSON.stringify({
        type: 'request',
        id: 'h' + i,
        method: 'core.hello',
        params: {
          protocolVersions: ['1.0'],
          deviceToken: devA.token,
          client: { kind: 'node', version: '1' },
          node: nodeHello('mid-hello-a', i + 1),
        },
      }))
      // Stagger RST timing from 0ms to 10ms to hit every await point inside DeviceLink.hello()
      await sleep(i % 10)
      proxy.resetAll()
      await sleep(15)
    }

    // Also fire 15 aborted `core.hello` attempts for devB while healthyB is connected
    for (let i = 0; i < 15; i++) {
      const ws = new WebSocket(proxyWsUrl)
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve())
        ws.once('error', reject)
      })
      ws.on('error', () => {})
      ws.send(JSON.stringify({
        type: 'request',
        id: 'hb' + i,
        method: 'core.hello',
        params: {
          protocolVersions: ['1.0'],
          deviceToken: devB.token,
          client: { kind: 'node', version: '1' },
          node: nodeHello('mid-hello-b', i + 2),
        },
      }))
      await sleep(i % 6)
      proxy.resetAll()
      await sleep(15)
    }

    // Wait for any pending DB queries & 1s close timers to settle
    await sleep(1300)

    assert.equal(env.core.hub.isOnline(devA.deviceId), false, 'devA must not be online after aborted handshakes')
    assert.equal(
      env.core.hub.onlineDevices.includes(devA.deviceId),
      false,
      `devA must NOT remain as a zombie link in hub.onlineDevices (got: ${JSON.stringify(env.core.hub.onlineDevices)})`,
    )
    assert.equal(
      env.core.hub.presenceOf(devA.deviceId).state,
      'offline',
      'devA presence must be offline after aborted handshakes',
    )

    // Cleanly disconnect healthyB as well and verify ZERO leaked heartbeat timers
    healthyB.close()
    await waitFor(() => !env.core.hub.isOnline(devB.deviceId), 2000)
    await sleep(1200)
    assert.equal(env.core.hub.onlineDevices.length, 0, 'hub.onlineDevices must be empty')

    const afterTimeouts = countResources()['Timeout'] ?? 0
    assert.ok(
      afterTimeouts <= beforeTimeouts + 2,
      `leaked Timeout handles after mid-hello RST storm: before=${beforeTimeouts}, after=${afterTimeouts}`,
    )
  } finally {
    await proxy.close()
    await env.stop()
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos 2: Real device revocation race (instant client close on node.auth.revoked) + SSE client token revocation
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos 2: revoking device that closes immediately on node.auth.revoked skips offline grace; revoking client token closes live SSE streams immediately', async () => {
  const env = await bootIsolatedCore({ AA_DEVICE_OFFLINE_GRACE_MS: '3000' })
  try {
    const devCreds = await env.pairDevice('revoke-fast-dev', 'device')
    const clientCreds = await env.pairDevice('revoke-sse-client', 'client', 'read')
    const observerCreds = await env.pairDevice('observer-client', 'client', 'read')

    // Device behaves like real node/src/link/client.ts:830 — closes WS IMMEDIATELY upon receiving node.auth.revoked
    const ws = new WebSocket(env.wsUrl)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    const helloDone = new Promise<void>((resolve) => {
      ws.on('message', (raw) => {
        const f = JSON.parse(raw.toString()) as { type: string; id?: string; method?: string }
        if (f.type === 'response' && f.id === 'h1') resolve()
        if (f.type === 'notification' && f.method === 'node.auth.revoked') {
          // Exact behavior of real HubLink in node/src/link/client.ts:830
          ws.close()
        }
      })
    })
    ws.send(JSON.stringify({
      type: 'request',
      id: 'h1',
      method: 'core.hello',
      params: {
        protocolVersions: ['1.0'],
        deviceToken: devCreds.token,
        client: { kind: 'node', version: '1' },
        node: nodeHello('revoke-fast-dev', 1),
      },
    }))
    await helloDone
    assert.equal(env.core.hub.isOnline(devCreds.deviceId), true)

    // Create a session so we can test both /client/events and /sessions/:id/stream revocation
    await env.core.store.upsertSession(devCreds.deviceId, {
      id: 'rev-s1',
      agentId: 'agent-1',
      title: 'rev',
      state: 'idle',
      startedBy: 'you',
      writes: false,
    })

    // 1) Revoke the device -> MUST NOT enter the 3000ms offlineGrace window!
    const tRevoke = Date.now()
    await env.core.auth.revokeDevice({ kind: 'admin' }, devCreds.deviceId)
    await waitFor(() => !env.core.hub.isOnline(devCreds.deviceId), 1500)
    await sleep(80)
    assert.equal(
      env.core.hub.isReconnecting(devCreds.deviceId),
      false,
      'revoked device that closed on node.auth.revoked must NEVER enter offlineGrace!',
    )
    assert.equal(
      env.core.hub.isOnlineOrReconnecting(devCreds.deviceId),
      false,
      'revoked device must immediately report offline',
    )
    const callT0 = Date.now()
    await assert.rejects(
      env.core.hub.callDevice(devCreds.deviceId, 'node.ping', {}),
      (e: unknown) => (e as { code?: string })?.code === 'E_DEVICE_OFFLINE',
    )
    assert.ok(Date.now() - callT0 < 250, `callDevice on revoked device blocked for ${Date.now() - callT0}ms`)
    assert.ok(Date.now() - tRevoke < 1000, 'revocation transition must complete well below 3000ms grace')

    // 2) Revoke a client token that has live /api/v1/client/events AND /api/v1/sessions/:id/stream open
    const globalSse = await openRawSse(`${env.base}/api/v1/client/events`, clientCreds.token)
    const sessionSse = await openRawSse(`${env.base}/api/v1/sessions/rev-s1/stream`, clientCreds.token)
    const obsSse = await openRawSse(`${env.base}/api/v1/client/events`, observerCreds.token)
    try {
      await waitFor(() => sessionSse.frames.some((f) => f.event === 'subscribed'), 2000)
      await env.core.store.append(null, 'rev-s1', [ev('rev-s1', 'notice', 1, { text: 'before-revoke' })])
      await waitFor(
        () => globalSse.frames.some((f) => f.data?.event?.text === 'before-revoke')
          && sessionSse.frames.some((f) => f.data?.event?.text === 'before-revoke'),
        2000,
      )

      const tClientRevoke = Date.now()
      await env.core.auth.revokeDevice({ kind: 'admin' }, clientCreds.deviceId)
      await waitFor(() => globalSse.ended && sessionSse.ended, 1500)
      assert.ok(Date.now() - tClientRevoke < 1000, 'revoked client SSE streams must close immediately')

      // Post-revocation secret event must NEVER reach the revoked streams, while observer still receives it
      await env.core.store.append(null, 'rev-s1', [ev('rev-s1', 'notice', 2, { text: 'secret-after-revoke' })])
      await waitFor(() => obsSse.frames.some((f) => f.data?.event?.text === 'secret-after-revoke'), 2000)
      await sleep(50)
      assert.equal(globalSse.frames.some((f) => f.data?.event?.text === 'secret-after-revoke'), false)
      assert.equal(sessionSse.frames.some((f) => f.data?.event?.text === 'secret-after-revoke'), false)
    } finally {
      globalSse.abort()
      sessionSse.abort()
      obsSse.abort()
    }
  } finally {
    await env.stop()
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos 3: Device Offline Grace Period under ChaosTcpProxy (latency/jitter, transient RST, blackhole)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos 3: AA_DEVICE_OFFLINE_GRACE_MS absorbs transient TCP RST via proxy without presence flap, then cleanly expires on sustained drop & blackhole', async () => {
  const env = await bootIsolatedCore({
    AA_DEVICE_OFFLINE_GRACE_MS: '700',
    AA_HEARTBEAT_MS: '1000',
    AA_RPC_TIMEOUT_MS: '1200',
  })
  const proxy = new ChaosTcpProxy(env.port)
  await proxy.listen()
  const proxyEnv = { wsUrl: `ws://127.0.0.1:${proxy.port}/api/v1/link` } as Env
  const client = await env.pairDevice('grace-chaos-client', 'client', 'read')
  const sse = await openSse(`${env.base}/api/v1/client/events`, client.token)
  let dev: TestDevice | undefined
  try {
    const d = await env.pairDevice('grace-chaos-dev', 'device')
    dev = new TestDevice(proxyEnv, d.token, 'grace-chaos-dev')
    await dev.connect()
    await waitFor(() => env.core.hub.isOnline(d.deviceId), 2000)

    // Create a running session
    await dev.upsertSession('grace-s1')
    await dev.append('grace-s1', [ev('grace-s1', 'turn_started', 1)])
    assert.equal((await env.core.store.getRow('grace-s1'))?.state, 'running')

    // 1) Inject 40-100ms latency/jitter -> link stays online & RPC succeeds
    proxy.setLatency(40, 60)
    dev.handlers.set('node.ping', () => ({ serverTime: Date.now() }))
    const pingRes = await env.core.hub.callDevice(d.deviceId, 'node.ping', {})
    assert.ok(typeof pingRes.serverTime === 'number')
    proxy.setLatency(0, 0)

    // 2) Inject TCP RST through proxy -> enters grace window -> reconnect within 200ms (< 700ms grace)
    const offlineBefore = sse.msgs.filter((m) => m.type === 'device_presence' && m.deviceId === d.deviceId && m.online === false).length
    proxy.resetAll()
    await waitFor(() => env.core.hub.isReconnecting(d.deviceId), 1500)

    // Issue RPC during grace blip; it must wait and succeed after reconnect
    const queuedRpc = env.core.hub.callDevice(d.deviceId, 'node.session.list', { agentId: 'agent-1', limit: 10 })
    await sleep(150)

    const dev2 = new TestDevice(proxyEnv, d.token, 'grace-chaos-dev')
    dev2.handlers.set('node.session.list', () => ({ sessions: [] }))
    await dev2.connect()
    dev = dev2

    const listRes = await queuedRpc
    assert.deepEqual(listRes, { sessions: [] })
    await sleep(800) // Wait past the original 700ms grace window to ensure timer was cancelled!

    const offlineAfter = sse.msgs.filter((m) => m.type === 'device_presence' && m.deviceId === d.deviceId && m.online === false).length
    assert.equal(offlineAfter, offlineBefore, 'transient drop within grace MUST NOT emit offline flap even after grace time elapses')
    assert.equal((await env.core.store.getRow('grace-s1'))?.state, 'running', 'transient drop must not kill running turn')

    // 3) Sustained drop > grace (700ms): reset proxy, do NOT reconnect -> cleanly emits offline once and rejects waiting RPC
    proxy.resetAll()
    await waitFor(() => env.core.hub.isReconnecting(d.deviceId), 1500)
    const doomedRpc = env.core.hub.callDevice(d.deviceId, 'node.session.list', { agentId: 'agent-1', limit: 10 })
    await assert.rejects(doomedRpc, (e: unknown) => (e as { code?: string })?.code === 'E_DEVICE_OFFLINE')
    await waitFor(
      () => sse.msgs.filter((m) => m.type === 'device_presence' && m.deviceId === d.deviceId && m.online === false).length === offlineBefore + 1,
      2000,
    )
    assert.equal(env.core.hub.isReconnecting(d.deviceId), false)

    // 4) Half-open blackhole (silent packet drop without closing TCP): Hub heartbeat must detect & close (4410)
    const dev3 = new TestDevice(proxyEnv, d.token, 'grace-chaos-dev')
    await dev3.connect()
    dev = dev3
    await waitFor(() => env.core.hub.isOnline(d.deviceId), 2000)

    proxy.setBlackhole(true, 'both')
    const writeInFlight = env.core.hub.callDevice(
      d.deviceId,
      'node.session.send',
      { sessionId: 'grace-s1', inputId: crypto.randomUUID(), text: 'during-blackhole', when: 'now' },
      5000,
    )
    // Hub heartbeat (1000ms) -> app heartbeat / transport probe detects silent blackhole & terminates socket
    await assert.rejects(
      writeInFlight,
      (e: unknown) => (e as { code?: string })?.code === 'E_OUTCOME_UNKNOWN',
      'side-effecting RPC in blackhole must settle as E_OUTCOME_UNKNOWN',
    )
    await waitFor(() => !env.core.hub.isOnline(d.deviceId), 5000)
    proxy.setBlackhole(false, 'both')
  } finally {
    dev?.close()
    sse.abort()
    await proxy.close()
    await env.stop()
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos 4: SSE Gap Replay, Mid-Frame RST, Core Restart, Pruned Cursor, Poison Payload & Half-Open Replay Drain Hang
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos 4: SSE replay survives mid-frame RST, Core restart, cursor pruning, NUL-byte poison payload, and half-open slow-consumer stall during replay', async () => {
  const env1 = await bootIsolatedCore({
    AA_COALESCE_MS: '0',
    AA_STREAM_MAX_BACKLOG: '32768',
  })
  const proxy = new ChaosTcpProxy(env1.port)
  await proxy.listen()
  const proxyBase = `http://127.0.0.1:${proxy.port}`
  const proxyEnv = { wsUrl: `ws://127.0.0.1:${proxy.port}/api/v1/link` } as Env

  let env2Core: Core | undefined
  const openHandles: Array<{ abort(): void }> = []
  try {
    const devCreds = await env1.pairDevice('sse-chaos-dev', 'device')
    const clientCreds = await env1.pairDevice('sse-chaos-client', 'client', 'read')
    const dev1 = new TestDevice(proxyEnv, devCreds.token, 'sse-chaos-dev')
    await dev1.connect()
    await dev1.upsertSession('sse-c1')

    // Emit 10 events, capture baseline SSE cursor
    const sse1 = await openRawSse(`${proxyBase}/api/v1/client/events`, clientCreds.token)
    openHandles.push(sse1)
    assert.equal(sse1.status, 200)
    await dev1.append('sse-c1', Array.from({ length: 10 }, (_, i) => ev('sse-c1', 'notice', i + 1, { text: `m${i + 1}` })))
    await waitFor(() => sse1.frames.filter((f) => f.event === 'event').length === 10, 3000)
    const cursorAfter10 = Number(sse1.frames.at(-1)!.id)
    assert.ok(cursorAfter10 >= 10)
    sse1.abort()

    // Write 10 more events while disconnected, then inject mid-frame byte slice + TCP RST on reconnect!
    await dev1.append('sse-c1', Array.from({ length: 10 }, (_, i) => ev('sse-c1', 'notice', 11 + i, { text: `m${11 + i}` })))
    await env1.core.hub.sseReplay!.flush()

    // Slice after 450 bytes (enough for HTTP 200 headers + ~1-2 partial frames) and TCP RST
    proxy.sliceNextDownstreamAndReset(450)
    const sliced = await openRawSse(`${proxyBase}/api/v1/client/events?after=${cursorAfter10}`, clientCreds.token)
    openHandles.push(sliced)
    await waitFor(() => sliced.ended, 3000)
    const partialIds = sliced.frames.map((f) => Number(f.id)).filter(Number.isFinite)
    const resumeFrom = partialIds.length > 0 ? partialIds.at(-1)! : cursorAfter10

    // Reconnect from last completely parsed frame ID -> MUST receive exact remaining sequence with ZERO gap & ZERO dupes!
    const resumed = await openRawSse(`${proxyBase}/api/v1/client/events`, clientCreds.token, { 'Last-Event-ID': String(resumeFrom) })
    openHandles.push(resumed)
    await waitFor(() => {
      const texts = [...sliced.frames, ...resumed.frames].filter((f) => f.event === 'event').map((f) => f.data.event.text)
      return texts.includes('m20')
    }, 3000)
    const combinedTexts = [...sliced.frames, ...resumed.frames]
      .filter((f) => f.event === 'event' && f.data?.event?.sessionId === 'sse-c1')
      .map((f) => f.data.event.text as string)
    assert.deepEqual(
      combinedTexts,
      Array.from({ length: 10 }, (_, i) => `m${11 + i}`),
      'mid-frame TCP RST + Last-Event-ID resume must deliver m11..m20 exactly once in order',
    )
    const cursorAfter20 = Number(resumed.frames.at(-1)!.id)
    resumed.abort()

    // Test SseReplayStore resilience with NUL byte (`\u0000`) in payload (must not poison PG jsonb batch!)
    const nulSeq = env1.core.hub.sseReplay!.enqueue('client', 'notice', { type: 'notice', text: 'bad\u0000char' })
    const afterNulSeq = env1.core.hub.sseReplay!.enqueue('client', 'notice', { type: 'notice', text: 'healthy-after-nul' })
    await env1.core.hub.sseReplay!.flush('client')
    const nulPage = await env1.core.hub.sseReplay!.since('client', nulSeq - 1, { limit: 10 })
    assert.ok(
      nulPage.events.some((e) => e.id === afterNulSeq),
      'SseReplayStore must persist healthy events even if a sibling event contains NUL bytes',
    )

    // ── Core Restart behind ChaosTcpProxy ────────────────────────────────────────────────────────
    dev1.close()
    await env1.stop(true) // keep DB + root

    const log2 = createRootLogger({ level: 'silent' })
    const cfg2 = loadConfig({
      AA_DATA_DIR: join(env1.root, 'data'),
      AA_ADMIN_TOKEN: ADMIN,
      AA_PORT: String(allocPort()),
      AA_HEARTBEAT_MS: '60000',
      AA_RPC_TIMEOUT_MS: '2000',
      AA_HELLO_TIMEOUT_MS: '2000',
      AA_MAINT_INTERVAL_MS: '3600000',
      AA_DEVICE_OFFLINE_GRACE_MS: '0',
      AA_COALESCE_MS: '0',
      AA_CONNECTORS_AUTOSTART: 'false',
      AA_EXTRACT_ENABLED: 'false',
      AA_ANALYTICS_ENABLED: 'false',
    })
    const db2 = new Db(env1.dbUrl, log2)
    env2Core = await bootCore(cfg2, log2, db2, { tokenizer: false })
    const port2 = (env2Core.app.server.address() as { port: number }).port
    proxy.setTargetPort(port2)

    const dev2 = new TestDevice(proxyEnv, devCreds.token, 'sse-chaos-dev')
    await dev2.connect()
    await dev2.append('sse-c1', [
      ev('sse-c1', 'notice', 21, { text: 'after-restart-21' }),
      ev('sse-c1', 'notice', 22, { text: 'after-restart-22' }),
    ])
    await env2Core.hub.sseReplay!.flush()

    // Reconnect through proxy using Core #1's Last-Event-ID -> zero missed events across restart!
    const afterRestart = await openRawSse(`${proxyBase}/api/v1/client/events`, clientCreds.token, { 'Last-Event-ID': String(cursorAfter20) })
    openHandles.push(afterRestart)
    await waitFor(() => afterRestart.frames.some((f) => f.data?.event?.text === 'after-restart-22'), 3000)
    const restartTexts = afterRestart.frames
      .filter((f) => f.event === 'event' && f.data?.event?.sessionId === 'sse-c1')
      .map((f) => f.data.event.text)
    assert.deepEqual(restartTexts, ['after-restart-21', 'after-restart-22'])
    afterRestart.abort()

    // ── Pruned cursor & cursor_ahead verification ──────────────────────────────────────────────
    await env2Core.hub.sseReplay!.flush()
    const pruned = await pruneSseReplay(env2Core.db, { maxAgeMs: 86_400_000, maxRowsPerKind: 2 })
    assert.ok(pruned >= 10)
    const prunedSse = await openRawSse(`${proxyBase}/api/v1/client/events?after=0`, clientCreds.token)
    openHandles.push(prunedSse)
    await waitFor(() => prunedSse.frames.some((f) => f.event === 'reset' && f.data?.reason === 'pruned'), 3000)
    prunedSse.abort()

    const aheadSse = await openRawSse(`${proxyBase}/api/v1/client/events?after=99999999`, clientCreds.token)
    openHandles.push(aheadSse)
    await waitFor(() => aheadSse.frames.some((f) => f.event === 'reset' && f.data?.reason === 'cursor_ahead'), 3000)
    aheadSse.abort()

    dev2.close()
  } finally {
    for (const h of openHandles) h.abort()
    await proxy.close()
    if (env2Core) await env2Core.stop()
    await rm(env1.root, { recursive: true, force: true })
  }
})

test('Chaos 4b: half-open blackhole slow consumer during /api/v1/client/events?after=0 replay must time out and release globalSubscribers', async () => {
  const env = await bootIsolatedCore({
    AA_COALESCE_MS: '0',
    AA_STREAM_MAX_BACKLOG: '32768',
  })
  let dev: TestDevice | undefined
  let stalledSock: net.Socket | undefined
  try {
    const devCreds = await env.pairDevice('stall-dev', 'device')
    const clientCreds = await env.pairDevice('stall-client', 'client', 'read')
    dev = new TestDevice({ wsUrl: env.wsUrl } as Env, devCreds.token, 'stall-dev')
    await dev.connect()
    await dev.upsertSession('stall-s1')

    // Seed ~8MB of replay events (400 events x 20KB, well under 2000 replay frame cap)
    // to saturate loopback TCP send+recv buffers and hit drainClient().
    const bigText = 'B'.repeat(20_000)
    for (let b = 0; b < 4; b++) {
      const batch = Array.from({ length: 100 }, (_, j) =>
        ev('stall-s1', 'text_delta', 1 + b * 100 + j, { text: bigText, messageId: `big_${b}_${j}` }),
      )
      await env.core.store.append(null, 'stall-s1', batch)
    }
    await env.core.hub.sseReplay!.flush()

    const subsBefore = env.core.hub.fanout.globalSubscribers
    stalledSock = net.connect(env.port, '127.0.0.1')
    await new Promise<void>((r) => stalledSock!.once('connect', () => r()))
    stalledSock.pause() // Stop reading completely -> simulates half-open blackhole mid-replay!
    stalledSock.write(`GET /api/v1/client/events?after=0 HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${clientCreds.token}\r\n\r\n`)

    // Confirm stalled client actually attached and entered replay
    await waitFor(() => env.core.hub.fanout.globalSubscribers === subsBefore + 1, 5_000, 20)

    // Server MUST evict stalled replay consumer within bounded timeout (<= 11.5s) and decrement globalSubscribers back to baseline
    try {
      await waitFor(() => env.core.hub.fanout.globalSubscribers === subsBefore, 12_500, 100)
    } catch {
      assert.fail(`half-open replay consumer hung >12.5s without timing out (globalSubscribers=${env.core.hub.fanout.globalSubscribers})`)
    }
    assert.equal(env.core.hub.fanout.globalSubscribers, subsBefore)
  } finally {
    stalledSock?.destroy()
    dev?.close()
    await env.stop()
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos 5: Real Child Process SIGKILL + Same vs New bootId Orphan Turn Recovery
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos 5: real child process SIGKILL + same bootId preserves state while new bootId reclaims orphan running/waiting turns', async () => {
  const env = await bootIsolatedCore({ AA_DEVICE_OFFLINE_GRACE_MS: '0' })
  const proxy = new ChaosTcpProxy(env.port)
  await proxy.listen()
  const proxyWsUrl = `ws://127.0.0.1:${proxy.port}/api/v1/link`

  const spawnDeviceChild = (args: {
    token: string
    bootId: string
    modern: boolean
    createSessionId?: string
    activeSessionIds?: string[]
  }) => {
    // Minimal real Node child process speaking the real WS protocol (no external files needed)
    const script = `
      import WebSocket from 'ws';
      const cfg = JSON.parse(process.argv[1]);
      const ws = new WebSocket(cfg.wsUrl);
      let seq = 1;
      const rpc = (method, params) => new Promise((resolve, reject) => {
        const id = 'c' + (seq++);
        const onMsg = (raw) => {
          const f = JSON.parse(raw.toString());
          if (f.type === 'response' && f.id === id) {
            ws.off('message', onMsg);
            f.ok ? resolve(f.result) : reject(new Error(f.error?.code || 'ERR'));
          }
        };
        ws.on('message', onMsg);
        ws.send(JSON.stringify({ type: 'request', id, method, params }));
      });
      ws.on('message', (raw) => {
        const f = JSON.parse(raw.toString());
        if (f.type !== 'request') return;
        if (f.method === 'node.sessions.status') {
          const active = new Set(cfg.activeSessionIds || []);
          const statuses = (f.params.sessions || []).map((s) => active.has(s.sessionId)
            ? { sessionId: s.sessionId, state: 'waiting_user', source: 'runtime', pendingRequests: 1 }
            : { sessionId: s.sessionId, state: 'missing', source: 'none', outcome: 'aborted', reason: 'runtime_restarted' });
          ws.send(JSON.stringify({ type: 'response', id: f.id, ok: true, result: { statuses } }));
        } else if (f.method === 'node.ping') {
          ws.send(JSON.stringify({ type: 'response', id: f.id, ok: true, result: { serverTime: Date.now() } }));
        } else {
          ws.send(JSON.stringify({ type: 'response', id: f.id, ok: false, error: { code: 'E_UNSUPPORTED_METHOD', message: 'nope' } }));
        }
      });
      ws.once('open', async () => {
        const node = {
          device: { id: 'child-dev', name: 'child-dev', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
          presence: { state: 'online' },
          tools: [],
          agents: [{ id: 'agent-1', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } }],
          paths: { home: { path: '/tmp/h', source: 'default' }, vault: { path: '/tmp/v', source: 'default' }, workspace: { path: '/tmp/w', source: 'default' }, denied: [] },
          revision: 1,
          ...(cfg.modern ? { activeSessions: (cfg.activeSessionIds || []).map((sessionId) => ({ sessionId, state: 'waiting_user' })) } : {}),
          meta: { bootId: cfg.bootId },
        };
        await rpc('core.hello', { protocolVersions: ['1.0'], deviceToken: cfg.token, client: { kind: 'node', version: '1' }, node });
        if (cfg.createSessionId) {
          await rpc('core.session.upsert', { session: { id: cfg.createSessionId, agentId: 'agent-1', title: 'child-s', state: 'idle', startedBy: 'you', writes: false } });
          await rpc('core.events.append', {
            sessionId: cfg.createSessionId,
            events: [
              { sessionId: cfg.createSessionId, agentPath: [], receivedAt: Date.now(), source: { streamId: 'st1', seq: 1, index: 0 }, kind: 'turn_started' },
              { sessionId: cfg.createSessionId, agentPath: [], receivedAt: Date.now(), source: { streamId: 'st1', seq: 2, index: 0 }, kind: 'tool_call_started', callId: 'tc_1', tool: 'bash', input: '{}' },
              { sessionId: cfg.createSessionId, agentPath: [], receivedAt: Date.now(), source: { streamId: 'st1', seq: 3, index: 0 }, kind: 'app_request', requestId: 'rq_' + cfg.createSessionId, type: 'approval', requestKind: 'approval' },
            ],
          });
        }
        process.stdout.write('READY\\n');
      });
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({ wsUrl: proxyWsUrl, ...args })], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const ready = new Promise<void>((resolve, reject) => {
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => {
        out += d.toString()
        if (out.includes('READY')) resolve()
      })
      child.stderr.on('data', (d) => { err += d.toString() })
      child.once('exit', (code, sig) => reject(new Error(`child exited before READY (code=${code}, sig=${sig}): ${err}`)))
    })
    return { child, ready }
  }

  const children: ReturnType<typeof spawn>[] = []
  try {
    // ── Part A: Modern DeviceNode (with activeSessions + node.sessions.status) ──────────────────
    const devMod = await env.pairDevice('sigkill-modern', 'device')
    const c1 = spawnDeviceChild({ token: devMod.token, bootId: 'boot-M1', modern: true, createSessionId: 'sk-mod-1', activeSessionIds: ['sk-mod-1'] })
    children.push(c1.child)
    await c1.ready
    assert.equal((await env.core.store.getRow('sk-mod-1'))?.state, 'waiting_user')

    // SIGKILL child 1
    c1.child.kill('SIGKILL')
    await new Promise<void>((r) => c1.child.once('exit', () => r()))
    await waitFor(() => !env.core.hub.isOnline(devMod.deviceId), 3000)

    // Same bootId reconnect (simulating network blip while runtime still holds sk-mod-1 active) -> preserves state!
    const c2 = spawnDeviceChild({ token: devMod.token, bootId: 'boot-M1', modern: true, activeSessionIds: ['sk-mod-1'] })
    children.push(c2.child)
    await c2.ready
    await sleep(150)
    assert.equal((await env.core.store.getRow('sk-mod-1'))?.state, 'waiting_user', 'same bootId with active session must preserve waiting_user')
    c2.child.kill('SIGKILL')
    await new Promise<void>((r) => c2.child.once('exit', () => r()))
    await waitFor(() => !env.core.hub.isOnline(devMod.deviceId), 3000)

    // New bootId after SIGKILL restart (activeSessions = []) -> reclaims orphan turn + dangling tool + pending request!
    const c3 = spawnDeviceChild({ token: devMod.token, bootId: 'boot-M2', modern: true, activeSessionIds: [] })
    children.push(c3.child)
    await c3.ready
    await waitFor(async () => (await env.core.store.getRow('sk-mod-1'))?.state === 'idle', 3000)
    const modSnap = (await env.http('GET', '/api/v1/sessions/sk-mod-1/snapshot?limit=20')).body
    const modKinds = (modSnap.events as Array<{ kind: string; outcome?: { kind?: string } }>).map((e) => e.kind)
    assert.ok(modKinds.includes('tool_call_ended'), 'dangling tool_call_started must be closed')
    assert.ok(modKinds.includes('turn_ended'), 'turn_ended must be appended')
    assert.equal(modSnap.events.find((e: { kind: string }) => e.kind === 'turn_ended')?.outcome?.kind, 'aborted')
    assert.ok(modKinds.includes('app_request_cancelled'), 'pending approval must be cancelled')
    assert.ok(modKinds.includes('notice'), 'warn notice must be emitted')
    assert.equal(modSnap.pendingRequests.length, 0)
    c3.child.kill('SIGKILL')
    await new Promise<void>((r) => c3.child.once('exit', () => r()))

    // ── Part B: Legacy node (no activeSessions) SIGKILL + new bootId ────────────────────────────
    const devLeg = await env.pairDevice('sigkill-legacy', 'device')
    const l1 = spawnDeviceChild({ token: devLeg.token, bootId: 'boot-L1', modern: false, createSessionId: 'sk-leg-1' })
    children.push(l1.child)
    await l1.ready
    assert.equal((await env.core.store.getRow('sk-leg-1'))?.state, 'waiting_user')
    l1.child.kill('SIGKILL')
    await new Promise<void>((r) => l1.child.once('exit', () => r()))
    await waitFor(() => !env.core.hub.isOnline(devLeg.deviceId), 3000)

    const l2 = spawnDeviceChild({ token: devLeg.token, bootId: 'boot-L2', modern: false })
    children.push(l2.child)
    await l2.ready
    await waitFor(async () => (await env.core.store.getRow('sk-leg-1'))?.state === 'idle', 3000)
    const legSnap = (await env.http('GET', '/api/v1/sessions/sk-leg-1/snapshot?limit=20')).body
    assert.equal(legSnap.session.pendingCount, 0)
    assert.equal(legSnap.events.find((e: { kind: string }) => e.kind === 'turn_ended')?.outcome?.kind, 'aborted')
    assert.ok((legSnap.events as Array<{ kind: string }>).some((e) => e.kind === 'app_request_cancelled'))
    assert.ok((legSnap.events as Array<{ kind: string }>).some((e) => e.kind === 'notice'))
    l2.child.kill('SIGKILL')
    await new Promise<void>((r) => l2.child.once('exit', () => r()))
  } finally {
    for (const c of children) {
      try { c.kill('SIGKILL') } catch { /* already dead */ }
    }
    await proxy.close()
    await env.stop()
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos 6: Fanout Ring, SSE & WS Connection Table Leak Soak (including pre-auth TCP RST abort storm!)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos 6: 300+ churned SSE & WS connections (normal close, mid-stream RST, pre-auth 0-5ms RST storm) leak zero subscribers, timers, or sockets', async () => {
  const env = await bootIsolatedCore({ AA_DEVICE_OFFLINE_GRACE_MS: '0', AA_HEARTBEAT_MS: '1000', AA_REST_RATE_PER_MIN: '50000' })
  const proxy = new ChaosTcpProxy(env.port)
  await proxy.listen()
  const proxyBase = `http://127.0.0.1:${proxy.port}`
  const proxyWsUrl = `ws://127.0.0.1:${proxy.port}/api/v1/link`

  try {
    const devCreds = await env.pairDevice('soak-dev', 'device')
    const clientCreds = await env.pairDevice('soak-client', 'client', 'read')
    await env.core.store.upsertSession(devCreds.deviceId, {
      id: 'soak-s1',
      agentId: 'agent-1',
      title: 'soak',
      state: 'idle',
      startedBy: 'you',
      writes: false,
    })

    const runWave = async (wave: number): Promise<void> => {
      // A) 40 normal + mid-stream RST global SSE connections (`/api/v1/client/events`)
      const sseHandles: Array<Awaited<ReturnType<typeof openRawSse>>> = []
      for (let i = 0; i < 40; i++) {
        sseHandles.push(await openRawSse(`${proxyBase}/api/v1/client/events`, clientCreds.token))
      }
      await env.core.store.append(null, 'soak-s1', [ev('soak-s1', 'notice', wave * 100 + 1, { text: `w${wave}` })])
      await sleep(40)
      // Half closed cleanly via abort, half via hard TCP RST
      for (let i = 0; i < 20; i++) sseHandles[i]!.abort()
      proxy.resetAll()
      for (let i = 20; i < 40; i++) sseHandles[i]!.abort()

      // B) 40 per-session SSE connections (`/api/v1/sessions/:id/stream`)
      const perSess: Array<Awaited<ReturnType<typeof openRawSse>>> = []
      for (let i = 0; i < 40; i++) {
        perSess.push(await openRawSse(`${proxyBase}/api/v1/sessions/soak-s1/stream`, clientCreds.token))
      }
      await sleep(30)
      for (let i = 0; i < 20; i++) perSess[i]!.abort()
      proxy.resetAll()
      for (let i = 20; i < 40; i++) perSess[i]!.abort()

      // C) 40 pre-auth/mid-auth raw TCP RST abort storms on BOTH SSE endpoints!
      // Client sends GET request and immediately sends TCP RST 0-5ms later while clientAuth / store.require is in flight.
      const abortStorm = async (path: string, count: number): Promise<void> => {
        for (let i = 0; i < count; i++) {
          const sock = net.connect(env.port, '127.0.0.1')
          sock.on('error', () => {})
          await new Promise<void>((r) => sock.once('connect', () => r()))
          sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${clientCreds.token}\r\n\r\n`)
          // Hit different points of async clientAuth / store.require before reply.hijack()
          if (i % 4 > 0) await sleep(i % 4)
          try { sock.resetAndDestroy() } catch { sock.destroy() }
        }
      }
      await abortStorm('/api/v1/client/events', 40)
      await abortStorm('/api/v1/sessions/soak-s1/stream', 40)

      // D) 40 WS device link churns (connect + hello + normal close / RST)
      for (let i = 0; i < 40; i++) {
        const d = new TestDevice({ wsUrl: proxyWsUrl } as Env, devCreds.token, 'soak-dev')
        try {
          await d.connect()
          if (i % 2 === 0) d.close()
          else proxy.resetAll()
        } catch {
          d.terminate()
        }
      }

      // Let sockets and short close timers settle
      try {
        await waitFor(
          () => env.core.hub.fanout.subscribers === 0
            && env.core.hub.fanout.globalSubscribers === 0
            && env.core.hub.onlineDevices.length === 0,
          3000,
        )
      } catch {
        assert.fail(
          `subscriber/link leak after wave ${wave}: subscribers=${env.core.hub.fanout.subscribers}, globalSubscribers=${env.core.hub.fanout.globalSubscribers}, onlineDevices=${env.core.hub.onlineDevices.length}`,
        )
      }
      await sleep(250)
    }

    // Wave 1 (warm up pools/JIT/caches)
    await runWave(1)
    const resAfterWave1 = countResources()
    const heapAfterWave1 = process.memoryUsage().heapUsed

    // Wave 2 (another 160 SSE + 40 WS connections)
    await runWave(2)
    const resAfterWave2 = countResources()
    const heapAfterWave2 = process.memoryUsage().heapUsed

    assert.equal(env.core.hub.fanout.subscribers, 0, 'per-session fanout subscribers must return to 0')
    assert.equal(env.core.hub.fanout.globalSubscribers, 0, 'global fanout subscribers must return to 0')
    assert.equal(env.core.hub.onlineDevices.length, 0, 'onlineDevices must return to 0')
    assert.equal(proxy.activeConnections, 0, 'proxy must have 0 lingering connections')

    const t1 = resAfterWave1['Timeout'] ?? 0
    const t2 = resAfterWave2['Timeout'] ?? 0
    assert.ok(
      t2 <= t1 + 3,
      `Timeout handle leak detected across churn waves: wave1=${t1}, wave2=${t2} (delta=${t2 - t1})`,
    )
    const tcp1 = resAfterWave1['TCPWRAP'] ?? 0
    const tcp2 = resAfterWave2['TCPWRAP'] ?? 0
    assert.ok(
      tcp2 <= tcp1 + 3,
      `TCPWRAP socket leak detected across churn waves: wave1=${tcp1}, wave2=${tcp2} (delta=${tcp2 - tcp1})`,
    )
    // Emit one more event to make sure fanout is healthy and zero leaked sinks fire
    await env.core.store.append(null, 'soak-s1', [ev('soak-s1', 'notice', 999, { text: 'post-soak' })])
    assert.equal(env.core.hub.fanout.globalSubscribers, 0)
    assert.equal(env.core.hub.fanout.subscribers, 0)
    void heapAfterWave1
    void heapAfterWave2
  } finally {
    await proxy.close()
    await env.stop()
  }
})
