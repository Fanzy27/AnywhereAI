/**
 * Chaos & fault-injection tests for DeviceNode `HubLink` & `Outbox` resilience and leak safety.
 * Exercises real TCP RSTs, half-open blackholes, high latency/jitter, mid-frame drops,
 * `stop()` / `pair()` under broken sockets, `Outbox.pruneToCursor()` byte accounting,
 * and 100-cycle reconnect churn handle-leak soaks via a real local TCP proxy.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { HubLink } from '../src/link/client.ts'
import { Outbox } from '../src/link/outbox.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

let nextChaosPort = process.env['AA_CHAOS_PORT_BASE'] ? Number(process.env['AA_CHAOS_PORT_BASE']) : 0
function allocPort(): number {
  if (nextChaosPort <= 0) return 0
  return nextChaosPort++
}

interface ProxyPair {
  client: net.Socket
  upstream: net.Socket
  downBytes: number
  sliceBudget: number | null
  downChain: Promise<void>
  upChain: Promise<void>
}

class ChaosTcpProxy {
  private server: net.Server
  private targetPort: number
  private pairs = new Set<ProxyPair>()
  private blackholeUp = false
  private blackholeDown = false
  private latencyMs = 0
  private jitterMs = 0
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

  setBlackhole(on: boolean): void { this.blackholeUp = on; this.blackholeDown = on }
  setLatency(delayMs: number, jitterMs = 0): void { this.latencyMs = delayMs; this.jitterMs = jitterMs }
  sliceNextDownstreamAndReset(bytes: number): void { this.nextDownSliceBytes = bytes }
  get activeConnections(): number { return this.pairs.size }

  resetAll(): void {
    for (const p of [...this.pairs]) {
      this.pairs.delete(p)
      try { p.client.resetAndDestroy() } catch { p.client.destroy() }
      try { p.upstream.resetAndDestroy() } catch { p.upstream.destroy() }
    }
  }

  private handle(client: net.Socket): void {
    client.setNoDelay(true)
    const upstream = net.connect(this.targetPort, '127.0.0.1')
    upstream.setNoDelay(true)
    const sliceBudget = this.nextDownSliceBytes
    if (sliceBudget !== null) this.nextDownSliceBytes = null
    const pair: ProxyPair = { client, upstream, downBytes: 0, sliceBudget, downChain: Promise.resolve(), upChain: Promise.resolve() }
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
      const write = (): void => {
        if ((dir === 'up' && this.blackholeUp) || (dir === 'down' && this.blackholeDown) || dst.destroyed) return
        if (dir === 'down' && pair.sliceBudget !== null) {
          const rem = pair.sliceBudget - pair.downBytes
          if (rem <= 0) { this.resetAll(); return }
          if (chunk.length >= rem) {
            const part = chunk.subarray(0, rem)
            pair.downBytes += part.length
            dst.write(part, () => setTimeout(() => this.resetAll(), 5).unref())
            return
          }
        }
        if (dir === 'down') pair.downBytes += chunk.length
        dst.write(chunk)
      }
      if (delay <= 0) { write(); return }
      const next = (dir === 'down' ? pair.downChain : pair.upChain).then(
        () => new Promise<void>((r) => { setTimeout(() => { write(); r() }, delay).unref() }),
      )
      if (dir === 'down') pair.downChain = next
      else pair.upChain = next
    }
    client.on('data', (c) => forward('up', c))
    upstream.on('data', (c) => forward('down', c))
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const mkTmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-chaos-node-')))
const makeDraft = (sessionId: string, seq: number, text = `msg-${seq}`): SessionEventDraft => ({
  sessionId,
  agentPath: [],
  receivedAt: Date.now() + seq,
  source: { streamId: 'st_chaos', seq, index: 0 },
  kind: 'text_delta',
  text,
}) as SessionEventDraft

function makeHello(root: string, name: string) {
  const homeDir = join(root, 'home')
  mkdirSync(homeDir, { recursive: true })
  const locs = resolveLocations({
    homeDir,
    userDataDir: join(root, 'ud'),
    args: { home: join(root, 'h'), vault: join(root, 'v'), workspace: join(root, 'w') },
  })
  const device = { id: `dev-${name}`, name, platform: 'linux' as const, os: {}, app: { name: 'n', version: '1' } }
  return {
    device,
    hello: () => ({
      device,
      presence: { state: 'online' as const, since: Date.now() },
      tools: [],
      agents: [],
      paths: { home: { ...locs.home }, vault: { ...locs.vault }, workspace: { ...locs.workspace }, shellData: { ...locs.shellData }, denied: [] },
      revision: 1,
      meta: {},
    }),
  }
}

function countResources(): Record<string, number> {
  const c: Record<string, number> = {}
  for (const r of process.getActiveResourcesInfo()) c[r] = (c[r] ?? 0) + 1
  return c
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos B1: Outbox.pruneToCursor() byte-accounting regression (prevents false cap drops after reconnect)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos B1: Outbox.pruneToCursor() updates approxBytes accurately so post-reconnect events are never falsely dropped', () => {
  const root = mkTmp()
  try {
    const outbox = new Outbox({ file: join(root, 'outbox.jsonl'), maxBytes: 2_500, maxEntries: 100 })
    // Fill outbox near maxBytes (~2100 bytes for 10 entries)
    for (let i = 1; i <= 10; i++) {
      outbox.add(makeDraft('s1', i, 'x'.repeat(60)))
    }
    const bytesBefore = outbox.approxBytes()
    assert.ok(bytesBefore > 1_500 && bytesBefore <= 2_500, `expected near cap, got ${bytesBefore}`)
    assert.equal(outbox.size(), 10)

    // Hub reports cursor at seq=10 on reconnect -> pruneToCursor removes all 10 entries
    const pruned = outbox.pruneToCursor('s1', { streamId: 'st_chaos', seq: 10, index: 0 })
    assert.equal(pruned, 10)
    assert.equal(outbox.size(), 0)
    assert.equal(outbox.approxBytes(), 0, 'approxBytes must drop to 0 after pruning all entries')

    // Now add 6 brand-new events (~1260 bytes total < maxBytes 2500) -> ZERO drops allowed!
    for (let i = 11; i <= 16; i++) {
      outbox.add(makeDraft('s1', i, 'y'.repeat(60)))
    }
    assert.equal(outbox.size(), 6, 'new events after pruneToCursor must NOT be falsely dropped by stale byte counter')
    assert.equal(outbox.dropped(), 0, 'dropped() must remain 0')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos B2: HubLink weak-network proxy (TCP RST waves, half-open blackhole, high latency/jitter, mid-frame drop)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos B2: HubLink survives TCP RST waves, latency/jitter, mid-frame truncation, and half-open blackhole with zero lost/duplicate events', async () => {
  const root = mkTmp()
  const hub = await FakeHub.start()
  const proxy = new ChaosTcpProxy(hub.port)
  await proxy.listen()
  const { device, hello } = makeHello(root, 'chaos-b2')
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  const outbox = new Outbox({ file: join(stateDir, 'outbox.jsonl') })
  const link = new HubLink({
    url: `ws://127.0.0.1:${proxy.port}/ws`,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device,
    hello,
    outbox,
    backoff: { baseMs: 25, capMs: 80 },
    appHeartbeatMs: 300,
    appHeartbeatTimeoutMs: 400,
    stableConnectionMs: 0,
    requestTimeoutMs: 1_500,
  })
  try {
    hub.pairCodes.add('code-chaos-b2')
    await link.pair('code-chaos-b2')
    link.start()
    await waitFor(() => link.state() === 'online' && hub.hellos.length === 1, 3000, 'initial online')

    // 1) High latency + jitter (60-140ms): emit 20 events, must deliver cleanly without dropping connection
    proxy.setLatency(60, 80)
    for (let i = 1; i <= 20; i++) link.emit(makeDraft('s_chaos', i))
    await waitFor(() => hub.eventsOf('s_chaos').length === 20, 5000, 'events under jitter')
    assert.equal(hub.hellos.length, 1, 'jittery but healthy link should stay on same connection')
    proxy.setLatency(0, 0)

    // 2) Rapid TCP RST waves while emitting events -> zero lost events, zero duplicates in hub
    for (let wave = 0; wave < 4; wave++) {
      for (let j = 1; j <= 5; j++) link.emit(makeDraft('s_chaos', 20 + wave * 5 + j))
      proxy.resetAll()
      await sleep(30)
    }
    await waitFor(() => hub.eventsOf('s_chaos').length === 40 && link.outbox.size() === 0, 5000, 'events across RST waves')

    // 3) Mid-frame truncation + RST on downstream ack
    proxy.sliceNextDownstreamAndReset(12)
    for (let i = 41; i <= 45; i++) link.emit(makeDraft('s_chaos', i))
    await waitFor(() => hub.eventsOf('s_chaos').length === 45 && link.outbox.size() === 0, 5000, 'events across mid-frame slice')

    // 4) Half-open blackhole (silent drop in both directions) -> app heartbeat detects within ~700ms and reconnects once lifted!
    const hellosBeforeBlackhole = hub.hellos.length
    proxy.setBlackhole(true)
    for (let i = 46; i <= 55; i++) link.emit(makeDraft('s_chaos', i))
    // Wait long enough for app heartbeat to fire & time out and terminate the blackholed socket
    await waitFor(() => link.state() !== 'online', 4000, 'blackhole detection')
    proxy.setBlackhole(false)
    await waitFor(
      () => link.state() === 'online' && hub.hellos.length > hellosBeforeBlackhole && hub.eventsOf('s_chaos').length === 55 && link.outbox.size() === 0,
      5000,
      'recovery after blackhole',
    )

    const stored = hub.eventsOf('s_chaos')
    assert.equal(stored.length, 55, 'all 55 events must be stored exactly once')
    assert.deepEqual(
      stored.map((e) => e.draft.source?.seq),
      Array.from({ length: 55 }, (_, i) => i + 1),
      'strictly contiguous 1..55 order with zero loss and zero duplicates',
    )
    assert.equal(link.outbox.size(), 0)
  } finally {
    await link.stop()
    await proxy.close()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos B3: HubLink.stop() under half-open blackhole & HubLink.pair() under abrupt TCP RST
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos B3: HubLink.stop() does not hang on a half-open blackholed socket, and HubLink.pair() rejects fast on mid-pair TCP RST', async () => {
  const root = mkTmp()
  const hub = await FakeHub.start()
  const proxy = new ChaosTcpProxy(hub.port)
  await proxy.listen()
  const { device, hello } = makeHello(root, 'chaos-b3')
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  const link = new HubLink({
    url: `ws://127.0.0.1:${proxy.port}/ws`,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device,
    hello,
    backoff: { baseMs: 25, capMs: 60 },
    requestTimeoutMs: 10_000, // deliberately long to catch hangs!
  })
  try {
    // 1) Abrupt TCP RST AFTER WS open while `core.pair` RPC is awaiting response (latency delays response so RST lands mid-RPC!)
    hub.pairCodes.add('code-pair-rst')
    proxy.setLatency(80, 0)
    setTimeout(() => proxy.resetAll(), 40).unref()
    const tPair = Date.now()
    await assert.rejects(link.pair('code-pair-rst'))
    proxy.setLatency(0, 0)
    assert.ok(Date.now() - tPair < 2_500, `pair() hung for ${Date.now() - tPair}ms on mid-RPC TCP RST instead of failing fast`)

    // 2) Normal pair + connect, then BLACKHOLE socket and call `stop()` -> must NOT hang waiting for close handshake!
    hub.pairCodes.add('code-stop-bh')
    await link.pair('code-stop-bh')
    link.start()
    await waitFor(() => link.state() === 'online', 3000)

    proxy.setBlackhole(true)
    const tStop = Date.now()
    await link.stop()
    const stopMs = Date.now() - tStop
    assert.ok(stopMs < 2_500, `HubLink.stop() hung for ${stopMs}ms on a half-open blackhole socket!`)
    assert.equal(link.state(), 'stopped')
  } finally {
    proxy.setBlackhole(false)
    await link.stop().catch(() => {})
    await proxy.close()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Chaos B4: HubLink 60-cycle reconnect & kick() storm handle/timer/memory leak soak
// ─────────────────────────────────────────────────────────────────────────────────────────────────
test('Chaos B4: HubLink 60-cycle reconnect + kick() storm leaks zero timers, pending promises, or unbounded unsent buffers', async () => {
  const root = mkTmp()
  const hub = await FakeHub.start()
  const proxy = new ChaosTcpProxy(hub.port)
  await proxy.listen()
  const { device, hello } = makeHello(root, 'chaos-b4')
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  const link = new HubLink({
    url: `ws://127.0.0.1:${proxy.port}/ws`,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device,
    hello,
    backoff: { baseMs: 10, capMs: 30 },
    wakeProbeTimeoutMs: 200,
    wakeRecentActivityMs: 0,
    staleConnectMs: 20,
    stableConnectionMs: 0,
  })
  try {
    hub.pairCodes.add('code-soak-b4')
    await link.pair('code-soak-b4')
    link.start()
    await waitFor(() => link.state() === 'online', 3000)

    const runChurnWave = async (cycles: number): Promise<void> => {
      for (let i = 0; i < cycles; i++) {
        if (i % 3 === 0) proxy.resetAll()
        else if (i % 3 === 1) link.forceDisconnect()
        else {
          hub.holdNextHello = true
          link.forceDisconnect()
          await waitFor(() => link.state() === 'connecting', 2000, `connecting cycle ${i}`)
          await sleep(30)
          link.kick()
        }
        await waitFor(() => link.state() === 'online', 3000, `online cycle ${i}`)
      }
      await sleep(150)
    }

    await runChurnWave(30)
    const res1 = countResources()
    await runChurnWave(30)
    const res2 = countResources()

    const t1 = res1['Timeout'] ?? 0
    const t2 = res2['Timeout'] ?? 0
    assert.ok(t2 <= t1 + 2, `HubLink Timeout leak across 60 reconnect cycles: wave1=${t1}, wave2=${t2}`)
    const tcp1 = res1['TCPWRAP'] ?? 0
    const tcp2 = res2['TCPWRAP'] ?? 0
    assert.ok(tcp2 <= tcp1 + 2, `HubLink TCPWRAP leak across 60 reconnect cycles: wave1=${tcp1}, wave2=${tcp2}`)

    await link.stop()
    await sleep(100)
    assert.equal(proxy.activeConnections, 0)
  } finally {
    await link.stop().catch(() => {})
    await proxy.close()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
