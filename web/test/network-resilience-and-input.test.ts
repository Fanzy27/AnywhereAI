import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`
const assetShimPlugin: Plugin = {
  name: 'asset-shim',
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-raw' }))
    b.onLoad({ filter: /.*/, namespace: 'stub-raw' }, () => ({ contents: 'export default ""', loader: 'js' }))
    b.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}'),
      loader: 'tsx',
    }))
    b.onLoad({ filter: /src\/lib\/pagePreload\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}'),
      loader: 'ts',
    }))
  },
}
const loadTs = async <T = Record<string, unknown>>(rel: string, banner?: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    jsx: 'automatic',
    plugins: [assetShimPlugin],
    loader: { '.css': 'empty', '.svg': 'text', '.md': 'text' },
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
    banner: { js: banner ? `${cjsBanner}\n${banner}` : cjsBanner },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const flush = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms))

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

test('Never-interrupted input: Composer textarea is never disabled and Conversation never unmounts Composer for ReadOnlyDock', () => {
  const composerSrc = readFileSync(resolve(here, '../src/features/chat/Composer.tsx'), 'utf8')
  const textareaMatch = composerSrc.match(/<textarea\b[^>]*className="chat-input"[^>]*>/)
  assert.ok(textareaMatch, 'Composer must render textarea.chat-input')
  assert.ok(!/\bdisabled\s*=/.test(textareaMatch[0]!), 'Composer <textarea> must NEVER set HTML disabled (typing/IME/focus must stay uninterrupted offline)')

  const chatSrc = readFileSync(resolve(here, '../src/pages/chat/index.tsx'), 'utf8')
  assert.ok(!chatSrc.includes(': roReason && !running ? ('), 'Conversation must not swap Composer out for ReadOnlyDock on device offline')
  const dockStart = chatSrc.indexOf('{showOfflineDock && (')
  assert.ok(dockStart >= 0, 'Conversation must render non-destructive offline banner inside .chat-bottom-dock')
  const dockSlice = chatSrc.slice(dockStart, dockStart + 900)
  assert.ok(dockSlice.includes('<ReadOnlyDock') && dockSlice.includes('{composer}'), 'ReadOnlyDock must sit alongside {composer}, never unmount it')
})

test('reconcileComposerDraft: stale parent prop or delayed flush echo never rolls back active typing/IME', async () => {
  const { reconcileComposerDraft } = await loadTs<typeof import('../src/features/chat/Composer.tsx')>(
    '../src/features/chat/Composer.tsx',
    '/* test-reconcile-draft */',
  )

  // 1) User typed "你好世界"; debounced flush sent "你好" to parent, but parent hasn't re-rendered yet (propText still "")
  const r1 = reconcileComposerDraft({
    sessionChanged: false,
    propText: '',
    prevPropText: '',
    localText: '你好世界',
    pendingFlushed: ['你好'],
  })
  assert.equal(r1.nextText, '你好世界')
  assert.equal(r1.externalSync, false)
  assert.deepEqual(r1.nextPendingFlushed, ['你好'])

  // 2) Parent commits the earlier flush "你好" while user has already typed "你好世界" -> echo ignored!
  const r2 = reconcileComposerDraft({
    sessionChanged: false,
    propText: '你好',
    prevPropText: '',
    localText: '你好世界',
    pendingFlushed: ['你好'],
  })
  assert.equal(r2.nextText, '你好世界')
  assert.equal(r2.nextPrevPropText, '你好')
  assert.equal(r2.externalSync, false)
  assert.deepEqual(r2.nextPendingFlushed, [])

  // 3) Genuine external prefill or failed-send restore arrives -> synced into localText
  const r3 = reconcileComposerDraft({
    sessionChanged: false,
    propText: 'Restored failed message',
    prevPropText: '',
    localText: '',
    pendingFlushed: [],
  })
  assert.equal(r3.nextText, 'Restored failed message')
  assert.equal(r3.externalSync, true)

  // 4) Switching sessions immediately adopts the new session's draft
  const r4 = reconcileComposerDraft({
    sessionChanged: true,
    propText: 'Session B draft',
    prevPropText: 'Session A',
    localText: 'Session A unsynced',
    pendingFlushed: ['Session A'],
  })
  assert.equal(r4.nextText, 'Session B draft')
  assert.equal(r4.externalSync, true)
  assert.deepEqual(r4.nextPendingFlushed, [])
})

test('ClientEventStream: ignores rtt/downlink jitter on same interface, aborts in-flight handshakes on kick(), and hides <8s reconnects', async () => {
  const origWin = globalThis.window
  const origLs = globalThis.localStorage
  const ls = new Map<string, string>()
  try {
    ls.set('aa.hub', JSON.stringify({ url: 'http://hub.resilience.test', token: 'tok-res' }))
    const storageStub = {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => { ls.set(k, v) },
      removeItem: (k: string) => { ls.delete(k) },
    }
    ;(globalThis as Record<string, unknown>).localStorage = storageStub
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      localStorage: storageStub,
    } as unknown as Window & typeof globalThis

    const { ClientEventStream, deriveDisplayConnState } = await loadTs<typeof import('../src/lib/api/clientStream.ts')>(
      '../src/lib/api/clientStream.ts',
      '/* test-resilience-stream */',
    )

    // 1) Pure silent-reconnect helper
    const now = 100_000
    assert.equal(deriveDisplayConnState('reconnecting', now - 3_000, now), 'live', '<8s reconnect stays invisible')
    assert.equal(deriveDisplayConnState('reconnecting', now - 9_000, now), 'reconnecting', '>=8s reconnect surfaces subtle badge')
    assert.equal(deriveDisplayConnState('offline', now - 30_000, now), 'offline')

    // 2) Same-interface network jitter does NOT kill a healthy live SSE stream
    const signals: (AbortSignal | undefined)[] = []
    let releasePendingHandshake: (() => void) | null = null
    let holdNextHandshake = false
    const sources: ReturnType<typeof makeFakeSource>[] = []
    const stream = new ClientEventStream({
      offlineAfterAttempts: 2,
      offlineMinDurationMs: 40,
      openSse: async (url, opts) => {
        signals.push(opts?.signal)
        if (holdNextHandshake) {
          holdNextHandshake = false
          await new Promise<void>((resolve) => {
            releasePendingHandshake = resolve
            opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          const s = makeFakeSource(url)
          return { ok: false, status: 0, source: s, close: () => s.close() }
        }
        const s = makeFakeSource(url)
        sources.push(s)
        return { ok: true, status: 200, cursor: '10', source: s, close: () => s.close() }
      },
    })

    stream.start()
    await flush(25)
    assert.equal(stream.state, 'live')
    assert.equal(signals.length, 1)

    // Simulate Chromium/WebView firing `navigator.connection` change every 6s with same `type: 'wifi'`
    stream.lastActivityAt = Date.now() - 8_000
    stream.onNetworkChange({ type: 'wifi' })
    stream.onNetworkChange({ type: 'wifi' })
    await flush(20)
    assert.equal(signals.length, 1, 'same-interface rtt/downlink jitter must NOT kill live SSE')
    assert.equal(stream.state, 'live')

    // 3) In-flight handshake is aborted immediately when kick() starts a new connect
    holdNextHandshake = true
    stream.kick()
    await flush(10)
    assert.equal(signals.length, 2)
    assert.equal(signals[1]?.aborted, false)
    stream.kick()
    assert.equal(signals[1]?.aborted, true, 'subsequent kick() must abort the prior in-flight fetch handshake')
    releasePendingHandshake?.()
    await flush(25)
    assert.equal(stream.state, 'live')

    // 4) Cursor-backed short reconnect skips redundant REST reconciliation; reset forces reconciliation
    assert.equal(stream.lastConnectUsedCursor, true)
    assert.equal(stream.shouldReconcileRest(), false, 'short cursor-backed reconnect should skip REST storm')
    sources.at(-1)!.emit('reset', { type: 'reset', resetSeq: 12 })
    await flush(10)
    assert.equal(stream.shouldReconcileRest(), true, 'reset must trigger REST reconciliation')

    stream.stop()
  } finally {
    globalThis.window = origWin
    ;(globalThis as Record<string, unknown>).localStorage = origLs
  }
})

test('openFetchSse: cancels ReadableStream reader on close() and yields on large frame bursts', async () => {
  const { openFetchSse } = await loadTs<typeof import('../src/lib/api/stream.ts')>('../src/lib/api/stream.ts')

  // 1) Closing source explicitly cancels the underlying reader
  let cancelCalled = false
  let pendingReadResolve: ((v: { value: undefined; done: true }) => void) | null = null
  const h1 = await openFetchSse('http://hub.test/api/v1/client/events', {
    fetchFn: (async () => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            read: () => new Promise<{ value: undefined; done: true }>((r) => { pendingReadResolve = r }),
            cancel: async () => { cancelCalled = true; pendingReadResolve?.({ value: undefined, done: true }) },
            releaseLock() {},
          }
        },
      },
    })) as unknown as typeof fetch,
  })
  await flush(15)
  h1.close()
  assert.equal(cancelCalled, true, 'source.close() must call reader.cancel() to release HTTP/1.1 connection slots')

  // 2) Single giant chunk with 120 frames yields between batches and delivers every frame in order
  let payload = ''
  for (let i = 1; i <= 120; i++) payload += `event: event\nid: ${i}\ndata: {"n":${i}}\n\n`
  let sent = false
  const h2 = await openFetchSse('http://hub.test/api/v1/client/events', {
    fetchFn: (async () => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            async read() {
              if (!sent) { sent = true; return { value: new TextEncoder().encode(payload), done: false } }
              return { value: undefined, done: true }
            },
            async cancel() {},
            releaseLock() {},
          }
        },
      },
    })) as unknown as typeof fetch,
  })
  const seen: number[] = []
  h2.source.addEventListener('event', (ev) => { seen.push((JSON.parse(ev.data ?? '{}') as { n: number }).n) })
  await flush(60)
  assert.equal(seen.length, 120)
  assert.equal(seen[0], 1)
  assert.equal(seen[119], 120)
  h2.close()
})

test('HubClient: idempotentRetry retries transient 503/E_DEVICE_OFFLINE for keyed writes, while default POST never auto-retries', async () => {
  const { HubClient } = await loadTs<typeof import('../src/lib/api/client.ts')>('../src/lib/api/client.ts')
  let calls = 0
  const client = new HubClient({
    hub: () => ({ url: 'http://hub.test', token: 'tok' }),
    sleep: async () => {},
    fetch: (async () => {
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { code: 'E_DEVICE_OFFLINE', message: 'reconnecting' } }), { status: 503 })
      }
      return new Response(JSON.stringify({ landed: 'prompt' }), { status: 200 })
    }) as typeof fetch,
  })

  const ok = await client.post<{ landed: string }>('/api/v1/sessions/s1/messages', { text: 'hi', clientMessageId: 'cm_1' }, { idempotentRetry: true, retries: 2 })
  assert.equal(ok.landed, 'prompt')
  assert.equal(calls, 2, 'idempotent write should retry once after transient 503/E_DEVICE_OFFLINE')

  calls = 0
  await assert.rejects(
    client.post('/api/v1/sessions/s1/messages', { text: 'hi' }),
    (e: unknown) => (e as { code?: string })?.code === 'E_DEVICE_OFFLINE',
  )
  assert.equal(calls, 1, 'non-idempotent POST must never auto-retry')
})

test('sessionStore: storeApplyEventBatch maintains incremental hasSeqGap in O(1) without full scans', async () => {
  const store = await loadTs<typeof import('../src/features/live/sessionStore.ts')>(
    '../src/features/live/sessionStore.ts',
    '/* test-session-batch */',
  )
  store.__resetStore()
  const entry = store.storeEnsure('hub_b', 'se_b')
  const makeEv = (seq: number) => ({
    sessionId: 'se_b', seq, kind: 'text_delta' as const, text: `c${seq}`, agentPath: [], receivedAt: 1000 + seq,
  })
  store.storeApplyEventBatch('hub_b', 'se_b', [makeEv(1), makeEv(2), makeEv(3)])
  assert.equal(entry.events.length, 3)
  assert.equal(entry.hasSeqGap, false)

  store.storeApplyEventBatch('hub_b', 'se_b', [makeEv(4), makeEv(5)])
  assert.equal(entry.events.length, 5)
  assert.equal(entry.hasSeqGap, false)

  // Introduce a gap (skip seq 6) -> incrementally flagged immediately
  store.storeApplyEventBatch('hub_b', 'se_b', [makeEv(7)])
  assert.equal(entry.hasSeqGap, true)
  store.__resetStore()
})

test('createSleepClock: detects CPU sleep gap via wall vs monotonic clock delta', async () => {
  const { createSleepClock } = await loadTs<typeof import('../src/lib/api/streamClock.ts')>(
    '../src/lib/api/streamClock.ts',
    '/* test-sleep-clock */',
  )
  let wall = 10_000
  let mono = 1_000
  const clock = createSleepClock({ wallNow: () => wall, monoNow: () => mono })

  // Normal foreground progression (no sleep): gap = 0
  wall += 5_000
  mono += 5_000
  assert.equal(clock.sampleWallJumpMs(), 0)

  // Background + device sleep for 12s (wall jumps +15s while monotonic advances only +3s)
  clock.markBackground()
  wall += 15_000
  mono += 3_000
  assert.equal(clock.consumeForegroundSleepGapMs(), 12_000)
  // Second consume is 0 (already consumed)
  assert.equal(clock.consumeForegroundSleepGapMs(), 0)
})

test('ClientEventStream decisive SSE probes: preserves healthy streams on pong, reconnects fast on delivered=false or black-hole timeout, and probes on interface switch', async () => {
  const origWin = globalThis.window
  const origLs = globalThis.localStorage
  const ls = new Map<string, string>()
  try {
    ls.set('aa.hub', JSON.stringify({ url: 'http://hub.probe.test', token: 'tok-probe' }))
    const storageStub = {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => { ls.set(k, v) },
      removeItem: (k: string) => { ls.delete(k) },
    }
    ;(globalThis as Record<string, unknown>).localStorage = storageStub
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      localStorage: storageStub,
    } as unknown as Window & typeof globalThis

    const { ClientEventStream } = await loadTs<typeof import('../src/lib/api/clientStream.ts')>(
      '../src/lib/api/clientStream.ts',
      '/* test-client-probe */',
    )
    const { createSleepClock } = await loadTs<typeof import('../src/lib/api/streamClock.ts')>(
      '../src/lib/api/streamClock.ts',
      '/* test-client-probe-clock */',
    )

    let wall = 100_000
    let mono = 1_000
    const clock = createSleepClock({ wallNow: () => wall, monoNow: () => mono })

    const sources: ReturnType<typeof makeFakeSource>[] = []
    let probeMode: 'pong' | 'dead_server' | 'blackhole' = 'pong'
    let probeCalls = 0
    const stream = new ClientEventStream({
      sleepClock: clock,
      decisiveProbeTimeoutMs: 180,
      idleProbeMs: 0,
      staleTimeoutMs: 60_000,
      openSse: async (url) => {
        const s = makeFakeSource(url)
        sources.push(s)
        return { ok: true, status: 200, cursor: '1', streamId: `sse_${sources.length}`, source: s, close: () => s.close() }
      },
      probeStream: async ({ nonce }) => {
        probeCalls++
        if (probeMode === 'dead_server') return { delivered: false }
        if (probeMode === 'pong') {
          const active = sources.at(-1)!
          setTimeout(() => active.emit('pong', { type: 'pong', nonce, serverTime: Date.now() }), 15)
        }
        return { delivered: true }
      },
    })

    stream.start()
    await flush(25)
    assert.equal(stream.state, 'live')
    assert.equal(sources.length, 1)

    // 1) Brief background + OS sleep gap -> resume() fires decisive probe -> pong arrives -> NO reconnect!
    stream.noteBackground()
    wall += 8_000
    mono += 1_000
    stream.resume()
    await flush(220)
    assert.equal(probeCalls, 1, 'resume after sleep gap must trigger active probe')
    assert.equal(sources.length, 1, 'healthy stream answering pong must NOT tear down')
    assert.equal(stream.state, 'live')

    // 2) Interface switch (wifi -> cellular) where server already dropped socket (delivered=false) -> immediate reconnect!
    stream.onNetworkChange({ type: 'wifi' })
    stream.lastActivityAt = Date.now() - 3_000
    probeMode = 'dead_server'
    stream.onNetworkChange({ type: 'cellular' })
    await flush(40)
    assert.equal(probeCalls, 2)
    assert.equal(sources.length, 2, 'delivered=false must reconnect immediately instead of waiting for STALL_MS')
    assert.equal(stream.state, 'live')

    // 3) Black-hole half-open socket (POST succeeds, pong never arrives on dead SSE TCP socket) -> decisive timeout reconnects!
    stream.lastActivityAt = Date.now() - 5_000
    probeMode = 'blackhole'
    stream.resume({ fromSystemWake: true })
    await flush(250)
    assert.equal(probeCalls, 3)
    assert.equal(sources.length, 3, 'decisive wake probe timeout must kill black-hole socket and reconnect')
    assert.equal(stream.state, 'live')

    stream.stop()
  } finally {
    globalThis.window = origWin
    ;(globalThis as Record<string, unknown>).localStorage = origLs
  }
})
