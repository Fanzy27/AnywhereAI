import { test } from 'node:test'
import assert from 'node:assert/strict'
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

const flush = () => new Promise<void>((r) => setTimeout(r, 15))

function makeFakeSource(url: string) {
  const listeners = new Map<string, ((ev: { data?: string; lastEventId?: string }) => void)[]>()
  return {
    url,
    closed: false,
    onopen: null as ((ev: unknown) => void) | null,
    onerror: null as ((ev: unknown) => void) | null,
    addEventListener(type: string, cb: (ev: { data?: string; lastEventId?: string }) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), cb])
    },
    emit(type: string, payload: unknown, lastEventId = '') {
      const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
      for (const cb of listeners.get(type) ?? []) cb({ data, lastEventId })
    },
    close() { this.closed = true },
  }
}

test('DocumentStream: rewinds cursor on reset & subscribed(latestSeq < cursor) and accepts post-reset changes', async () => {
  const { DocumentStream } = await loadTs<typeof import('../src/lib/api/documentStream.ts')>('../src/lib/api/documentStream.ts')
  const sources: ReturnType<typeof makeFakeSource>[] = []
  const changes: number[] = []
  let resets = 0
  let ds: InstanceType<typeof DocumentStream>
  ds = new DocumentStream({
    client: {
      post: async () => ({ ticket: 'dt_1' }) as never,
      urlOf: (path, q) => `${path}?${new URLSearchParams(Object.entries(q ?? {}).map(([k, v]) => [k, String(v)])).toString()}`,
    } as never,
    after: 50,
    onChange: (c) => { changes.push(c.seq) },
    onReset: async () => {
      resets++
      ds.setCursor(3, true)
    },
    source: (url) => {
      const s = makeFakeSource(url)
      sources.push(s)
      return s
    },
    staleTimeoutMs: 0,
  })

  ds.start()
  await flush()
  assert.equal(sources.length, 1)
  assert.ok(sources[0]!.url.includes('after=50'))

  // Server emits reset with asOfSeq=2 (e.g. DB recreated / truncated)
  sources[0]!.emit('reset', { asOfSeq: 2 })
  await flush()
  assert.equal(resets, 1)
  assert.equal(ds.after, 3)

  // Post-reset change at seq=4 must NOT be dropped
  sources[0]!.emit('change', {
    seq: 4,
    path: 'notes/a',
    revision: 1,
    body: 'hi',
    lang: 'en',
    updatedAt: 1000,
    changesetId: 'cs_1',
    change: 'create',
  })
  await flush()
  assert.deepEqual(changes, [4])
  assert.equal(ds.after, 4)

  // Reconnect after another subscribed(latestSeq < cursor) also triggers reset & rewind
  sources[0]!.emit('subscribed', { latestSeq: 1 })
  await flush()
  assert.equal(resets, 2)
  assert.equal(ds.after, 3)
  ds.stop()
})

test('ClientEventStream: tracks Last-Event-ID on reconnect and dispatches global reset & snapshot_required', async () => {
  const origWin = globalThis.window
  const mem = new Map<string, string>()
  try {
    mem.set('aa.hub', JSON.stringify({ url: 'http://hub.test', token: 'tok-abc' }))
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      aaSecrets: { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: string) => mem.set(k, v), remove: (k: string) => mem.delete(k) },
    } as unknown as Window & typeof globalThis

    const { ClientEventStream } = await loadTs<typeof import('../src/lib/api/clientStream.ts')>(
      '../src/lib/api/clientStream.ts',
      '/* test-client-stream */',
    )

    const attempts: { url: string; headers?: Record<string, string>; src: ReturnType<typeof makeFakeSource> }[] = []
    const stream = new ClientEventStream({
      openSse: async (url, opts) => {
        const src = makeFakeSource(url)
        attempts.push({ url, headers: opts?.headers, src })
        return { ok: true, status: 200, source: src, close: () => src.close() }
      },
    })

    const resets: (number | undefined)[] = []
    const frames: string[] = []
    stream.subscribeReset((seq) => resets.push(seq))
    stream.subscribe((f) => frames.push(`${f.msg.type}:${f.sessionId}`))

    stream.start()
    await flush()
    assert.equal(attempts.length, 1)
    assert.equal(attempts[0]!.url, 'http://hub.test/api/v1/client/events')
    assert.equal(attempts[0]!.headers?.['last-event-id'], undefined)

    // Deliver inbox_changed with id=42 -> updates lastEventId
    attempts[0]!.src.emit('inbox_changed', { type: 'inbox_changed', at: 100 }, '42')
    await flush()
    assert.equal(stream.cursor, '42')

    // Reconnect sends ?after=42 (avoids CORS preflight failure on cross-origin mobile/desktop WebViews)
    stream.kick()
    await flush()
    assert.equal(attempts.length, 2)
    assert.equal(attempts[1]!.url, 'http://hub.test/api/v1/client/events?after=42')
    assert.equal(attempts[1]!.headers?.['last-event-id'], undefined)

    // Global reset (no sessionId) is NOT dropped
    attempts[1]!.src.emit('reset', { type: 'reset', resetSeq: 12 })
    await flush()
    assert.deepEqual(resets, [12])
    assert.equal(stream.cursor, '12')

    // snapshot_required is NOT dropped
    attempts[1]!.src.emit('snapshot_required', { type: 'snapshot_required', reason: 'pruned', asOfSeq: 7 })
    await flush()
    assert.deepEqual(resets, [12, 7])

    // Per-session reset still routes to frame listeners
    attempts[1]!.src.emit('reset', { type: 'reset', resetSeq: 3, sessionId: 'se_9' }, '43')
    await flush()
    assert.deepEqual(frames, ['reset:se_9'])
    assert.equal(stream.cursor, '43')

    // Burst resume() calls (visibilitychange + focus + Capacitor appStateChange on Android) must coalesce into 1 connect
    stream.pause()
    stream.resume()
    stream.resume()
    stream.resume()
    await flush()
    assert.equal(attempts.length, 3, 'burst resume() calls must not abort & duplicate in-flight SSE reconnect')
    assert.equal(attempts[2]!.url, 'http://hub.test/api/v1/client/events?after=43')

    stream.stop()
  } finally {
    globalThis.window = origWin
  }
})

test('sessionStore: storeMarkAllStale preserves 0ms warm paint and reset clears all chunk/carry state', async () => {
  const store = await loadTs<typeof import('../src/features/live/sessionStore.ts')>(
    '../src/features/live/sessionStore.ts',
    '/* test-session-store */',
  )
  store.__resetStore()
  const entry = store.storeEnsure('hub_1', 'se_1')
  const snap = {
    session: {
      id: 'se_1', agentId: 'ag_1', title: 'S1', state: 'idle' as const,
      startedBy: 'user' as const, writes: true, queued: 0, lastAt: 1000,
    },
    events: [{
      sessionId: 'se_1', seq: 5, kind: 'turn_started' as const, turn: 1, receivedAt: 1000,
    }],
    asOfSeq: 5,
    oldestOrderSeq: 5,
    hasMoreBefore: true,
    pendingRequests: [],
  }
  store.applySnapshot(entry, snap as never)
  entry.chunk = [{ sessionId: 'se_1', seq: 1, kind: 'turn_started', turn: 0, receivedAt: 500 } as never]
  entry.chunkRest = [{ sessionId: 'se_1', seq: 0, kind: 'turn_started', turn: 0, receivedAt: 400 } as never]
  entry.chunkHasMore = true
  entry.chunkCursor = 1
  entry.carry = [{ sessionId: 'se_1', seq: 2, kind: 'turn_started', turn: 0, receivedAt: 600 } as never]
  entry.carryHasMore = true
  entry.hydrated = true
  assert.equal(entry.stale, false)

  // storeMarkAllStale preserves events + fetchedAt (warm paint ready=true) while marking stale=true
  store.storeMarkAllStale('hub_1')
  assert.equal(entry.stale, true)
  const view = store.storeView('hub_1', 'se_1')
  assert.equal(view?.ready, true)
  assert.equal(entry.events.length, 1)

  // applySnapshot clears stale back to false
  store.applySnapshot(entry, snap as never)
  assert.equal(entry.stale, false)

  // reset frame clears full chunk & carry state + hydrated + sets stale=true
  store.storeApplyFrame('hub_1', 'se_1', { type: 'reset', resetSeq: 0, sessionId: 'se_1' })
  assert.equal(entry.events.length, 0)
  assert.equal(entry.chunk, null)
  assert.deepEqual(entry.chunkRest, [])
  assert.equal(entry.chunkHasMore, false)
  assert.equal(entry.chunkCursor, null)
  assert.deepEqual(entry.carry, [])
  assert.equal(entry.carryHasMore, false)
  assert.equal(entry.hydrated, false)
  assert.equal(entry.stale, true)
  store.__resetStore()
})

test('SessionStream: reset invokes onSnapshotRequired, rewinds cursor, and reconnects', async () => {
  const S = await loadTs<typeof import('../src/lib/api/stream.ts')>('../src/lib/api/stream.ts')
  const P = await loadTs<typeof import('../src/lib/api/protocol.ts')>('../src/lib/api/protocol.ts')
  const proto = await P.loadProtocol()

  const sources: ReturnType<typeof makeFakeSource>[] = []
  const asked: [string, number][] = []
  const msgs: string[] = []
  let tick = 0
  const s = new S.SessionStream({
    client: {
      post: async () => ({ ticket: `t_${++tick}` }),
      urlOf: (path, q) => `${path}?${new URLSearchParams(Object.entries(q ?? {}).map(([k, v]) => [k, String(v)])).toString()}`,
    } as never,
    sessionId: 'se_reset',
    after: 99,
    validate: (raw) => {
      const r = proto.StreamMsgSchema.safeParse(raw)
      return r.success ? (r.data as never) : null
    },
    onMessage: (m) => { msgs.push(m.type) },
    onSnapshotRequired: async (reason, asOf) => {
      asked.push([reason, asOf])
      return 18
    },
    makeSource: (url) => {
      const src = makeFakeSource(url)
      sources.push(src)
      return src
    },
  })

  s.start()
  await flush()
  assert.equal(sources.length, 1)
  sources[0]!.emit('reset', { type: 'reset', resetSeq: 42 })
  await flush()
  assert.deepEqual(asked, [['reset', 42]])
  assert.equal(sources[0]!.closed, true)
  assert.equal(s.after, 18)
  assert.equal(sources.length, 2)
  assert.ok(sources[1]!.url.includes('after=seq%3A18') || sources[1]!.url.includes('after=seq:18'))
  assert.deepEqual(msgs, ['reset'])
  s.stop()
})

test('DocumentStream: decisive active probe verifies live stream via pong and reconnects immediately when server reports delivered=false', async () => {
  const { DocumentStream } = await loadTs<typeof import('../src/lib/api/documentStream.ts')>('../src/lib/api/documentStream.ts')
  const sources: ReturnType<typeof makeFakeSource>[] = []
  let probeCalls = 0
  let delivered = true
  const ds = new DocumentStream({
    client: {
      post: async (path: string, body?: { nonce?: string }) => {
        if (path === '/api/v1/docs/sync-ticket') return { ticket: `dt_${sources.length + 1}` } as never
        if (path === '/api/v1/docs/stream/probe') {
          probeCalls++
          if (delivered) {
            const active = sources.at(-1)!
            setTimeout(() => active.emit('pong', { nonce: body?.nonce ?? '', serverTime: Date.now() }), 10)
          }
          return { ok: true, delivered } as never
        }
        throw new Error(`unexpected post ${path}`)
      },
      urlOf: (path, q) => `${path}?${new URLSearchParams(Object.entries(q ?? {}).map(([k, v]) => [k, String(v)])).toString()}`,
    } as never,
    after: 0,
    onChange: () => {},
    source: (url) => {
      const s = makeFakeSource(url)
      sources.push(s)
      return s
    },
    staleTimeoutMs: 60_000,
    idleProbeMs: 0,
    decisiveProbeTimeoutMs: 180,
  })

  ds.start()
  await flush()
  assert.equal(sources.length, 1)
  sources[0]!.emit('subscribed', { cursor: 0, latestSeq: 0, streamId: 'dsse_1' })
  await flush()

  // Healthy stream: probe triggers pong -> no reconnect
  ds.probeNow('resume', 180)
  await new Promise((r) => setTimeout(r, 220))
  assert.equal(probeCalls, 1)
  assert.equal(sources.length, 1, 'healthy docs stream answering pong must stay open')

  // Dead stream on server: delivered=false -> immediate reconnect
  delivered = false
  ds.probeNow('resume', 180)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(probeCalls, 2)
  assert.equal(sources.length, 2, 'delivered=false must immediately reopen docs stream')
  ds.stop()
})
