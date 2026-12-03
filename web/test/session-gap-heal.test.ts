import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const loadBundle = async () => {
  const out = await build({
    stdin: {
      contents: `
        export * as store from './src/features/live/sessionStore.ts'
        export { cacheSave, cacheLoad } from './src/lib/sessionCache.ts'
        export { setHub, clearHub, stableHubKey } from './src/lib/api/index.ts'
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
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<{
    store: typeof import('../src/features/live/sessionStore.ts')
    cacheSave: typeof import('../src/lib/sessionCache.ts').cacheSave
    cacheLoad: typeof import('../src/lib/sessionCache.ts').cacheLoad
    setHub: (cfg: { url: string; token: string }) => void
    clearHub: () => void
    stableHubKey: (cfg: { url: string; token: string }) => string
  }>
}

test('sessionStore.healInternalGaps heals 4pm->7pm middle gaps even after live SSE jump and trims unbridgeable stale prefixes', async () => {
  const kv = new Map<string, string>()
  const origStorage = (globalThis as { localStorage?: unknown }).localStorage
  const origWindow = (globalThis as { window?: unknown }).window
  const origFetch = globalThis.fetch
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} },
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => { kv.set(k, v) },
      removeItem: (k: string) => { kv.delete(k) },
      clear: () => { kv.clear() },
      key: (i: number) => [...kv.keys()][i] ?? null,
      get length() { return kv.size },
    },
  })

  try {
    const { store, setHub, clearHub, stableHubKey } = await loadBundle()
    const hub = { url: 'http://hub.local', token: 'tok_gap_test' }
    setHub(hub)
    const hubKey = stableHubKey(hub)
    const sid = 'ses_4pm_7pm'
    const mkE = (seq: number, kind: string, extra: Record<string, unknown> = {}) => ({
      sessionId: sid, seq, kind, agentPath: [], receivedAt: 1_700_000_000_000 + seq * 1000, ...extra,
    }) as any

    const allEvents = [
      mkE(1, 'user_message', { input: '4pm q', inputId: 'u4', evidence: 'acknowledged' }),
      mkE(2, 'turn_started', { turn: 1 }),
      mkE(3, 'text_delta', { text: '4pm reply', messageId: 'm4' }),
      mkE(4, 'turn_ended', { turn: 1, outcome: { kind: 'completed' } }),
      mkE(5, 'user_message', { input: '5pm mobile q', inputId: 'u5', evidence: 'acknowledged' }),
      mkE(6, 'turn_started', { turn: 2 }),
      mkE(7, 'text_delta', { text: '5pm mobile reply', messageId: 'm5' }),
      mkE(8, 'turn_ended', { turn: 2, outcome: { kind: 'completed' } }),
      mkE(9, 'user_message', { input: '7pm q', inputId: 'u7', evidence: 'acknowledged' }),
      mkE(10, 'turn_started', { turn: 3 }),
      mkE(11, 'text_delta', { text: '7pm reply', messageId: 'm7' }),
      mkE(12, 'turn_ended', { turn: 3, outcome: { kind: 'completed' } }),
    ]

    let mode: 'full' | 'empty' = 'full'
    const requestedUrls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      requestedUrls.push(url)
      const u = new URL(url)
      if (u.pathname.endsWith('/snapshot')) {
        return new Response(JSON.stringify({
          session: { id: sid, agentId: 'chief', title: 'Anywhere', state: 'idle', startedBy: 'you', writes: true, createdAt: 1_700_000_000_000, lastAt: 1_700_000_012_000, lastSeq: 12 },
          events: allEvents.slice(8),
          asOfSeq: 12,
          cursor: 'seq:12',
          hasMoreBefore: true,
          oldestOrderSeq: 9,
          pendingRequests: [],
          serverTime: 1_700_000_012_500,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (u.pathname.endsWith('/history')) {
        const before = Number(u.searchParams.get('beforeOrderSeq') ?? '0')
        const targetSid = u.pathname.split('/')[4]!
        const slice = mode === 'empty' ? [] : allEvents.filter((e) => e.seq < before)
        return new Response(JSON.stringify({
          sessionId: targetSid,
          events: slice,
          hasMore: false,
          nextBeforeOrderSeq: null,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    // Seed Desktop cache with 4pm [1..4]
    const entry = store.storeEnsure(hubKey, sid)
    store.applySnapshot(entry, {
      session: { id: sid, agentId: 'chief', title: 'Anywhere', state: 'idle', startedBy: 'you', writes: true, queued: 0, lastAt: 1_700_000_004_000 } as any,
      events: allEvents.slice(0, 4),
      asOfSeq: 4,
      hasMoreBefore: false,
      oldestOrderSeq: 1,
      pendingRequests: [],
    })
    entry.hydrated = true

    // Live 7pm SSE frame arrives BEFORE ensureSnapshot (jumping 4 -> 12!)
    store.storeApplyFrame(hubKey, sid, { type: 'event', event: allEvents[11] })
    // Even after ensureSnapshot runs with lastSeq already at 12, healInternalGaps restores ALL of 5pm [5..8] + [9..11]!
    await store.ensureSnapshot(hubKey, sid, { history: false })
    assert.deepEqual(store.findSeqGaps(entry.events), [], 'all missing 5pm events must be healed')
    assert.deepEqual(entry.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    assert.ok(requestedUrls.some((u) => u.includes('/snapshot') && u.includes('limit=500')), 'snapshot requests limit=500 to avoid mid-sentence slicing')

    // Case 2: Unbridgeable gap trims stale disconnected prefix instead of keeping a permanent hole
    mode = 'empty'
    const sid2 = 'ses_unbridgeable'
    const e2 = store.storeEnsure(hubKey, sid2)
    const mk2 = (seq: number, kind: string, extra: Record<string, unknown> = {}) => ({
      sessionId: sid2, seq, kind, agentPath: [], receivedAt: 1000 + seq * 10, ...extra,
    }) as any
    e2.events = [mk2(1, 'turn_started'), mk2(2, 'turn_ended', { outcome: { kind: 'completed' } }), mk2(50000, 'user_message', { input: '7pm', evidence: 'conversation' }), mk2(50001, 'turn_started')]
    e2.lastSeq = 50001
    e2.beforeSeq = 1
    await store.healInternalGaps(hubKey, sid2)
    assert.deepEqual(store.findSeqGaps(e2.events), [])
    assert.deepEqual(e2.events.map((e) => e.seq), [50000, 50001])
    assert.equal(e2.hasMoreBefore, true)
    assert.equal(e2.beforeSeq, 50000)

    clearHub()
    store.__resetStore()
  } finally {
    globalThis.fetch = origFetch
    Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage })
  }
})

test('sessionStore handles coalescedFromSeq streams without false gaps, text duplication on new turns/snapshots, and self-heals corrupted caches', async () => {
  const kv = new Map<string, string>()
  const origStorage = (globalThis as { localStorage?: unknown }).localStorage
  const origWindow = (globalThis as { window?: unknown }).window
  const origFetch = globalThis.fetch
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} },
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => { kv.set(k, v) },
      removeItem: (k: string) => { kv.delete(k) },
      clear: () => { kv.clear() },
      key: (i: number) => [...kv.keys()][i] ?? null,
      get length() { return kv.size },
    },
  })

  try {
    const { store, cacheSave, setHub, clearHub, stableHubKey } = await loadBundle()
    const hub = { url: 'http://hub.coalesce.local', token: 'tok_coalesce_test' }
    setHub(hub)
    const hk = stableHubKey(hub)
    const sid = 'ses_coalesce_turns'
    const mk = (seq: number, kind: string, extra: Record<string, unknown> = {}) => ({
      sessionId: sid, seq, kind, agentPath: [], receivedAt: 1_700_000_000_000 + seq * 100, ...extra,
    }) as any

    const rawDbEvents = [
      mk(1, 'user_message', { input: '你好', inputId: 'u1', evidence: 'acknowledged' }),
      mk(2, 'turn_started', { turn: 1 }),
      mk(3, 'text_delta', { text: '你好', messageId: 'm1' }),
      mk(4, 'text_delta', { text: '，', messageId: 'm1' }),
      mk(5, 'text_delta', { text: '我在', messageId: 'm1' }),
      mk(6, 'text_delta', { text: '。', messageId: 'm1' }),
      mk(7, 'text_delta', { text: '有什么', messageId: 'm1' }),
      mk(8, 'text_delta', { text: '要办的事，直接', messageId: 'm1' }),
      mk(9, 'text_delta', { text: '跟我说', messageId: 'm1' }),
      mk(10, 'text_delta', { text: '就行', messageId: 'm1' }),
      mk(11, 'text_delta', { text: '。', messageId: 'm1' }),
      mk(12, 'turn_ended', { turn: 1, outcome: { kind: 'completed' } }),
    ]
    const expectedTurn1 = '你好，我在。有什么要办的事，直接跟我说就行。'

    let historyCalls = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const u = new URL(url)
      if (u.pathname.endsWith('/history')) {
        historyCalls++
        const before = Number(u.searchParams.get('beforeOrderSeq') ?? '0')
        return new Response(JSON.stringify({
          sessionId: sid,
          events: rawDbEvents.filter((e) => e.seq < before),
          hasMore: false,
          nextBeforeOrderSeq: null,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    // 1) Live coalesced frames from an un-upgraded server must NOT trigger false seq gaps or /history storms,
    //    and sending a new Turn 2 message must NEVER mutate or duplicate Turn 1's assistant reply above.
    const entry = store.storeEnsure(hk, sid)
    entry.hydrated = true
    store.storeApplyEventBatch(hk, sid, [
      rawDbEvents[0]!,
      rawDbEvents[1]!,
      rawDbEvents[2]!, // seq 3: '你好'
      mk(7, 'text_delta', { text: '，我在。有什么', messageId: 'm1', coalescedFromSeq: 4 }),
      mk(9, 'text_delta', { text: '要办的事，直接跟我说', messageId: 'm1', coalescedFromSeq: 8 }),
      mk(11, 'text_delta', { text: '就行。', messageId: 'm1', coalescedFromSeq: 10 }),
      rawDbEvents[11]!, // seq 12: turn_ended
    ])
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(store.findSeqGaps(entry.events), [], 'coalesced frames cover [4..7], [8..9], [10..11] with zero seq gaps')
    assert.equal(entry.hasSeqGap, false)
    assert.equal(historyCalls, 0, 'must not issue spurious /history gap heals for coalesced frames')

    // User starts Turn 2: Turn 1 text above must stay completely clean and unmodified.
    store.storeApplyEventBatch(hk, sid, [
      mk(13, 'user_message', { input: '你重复一下你刚才说的话', inputId: 'u2', evidence: 'acknowledged' }),
      mk(14, 'turn_started', { turn: 2 }),
      mk(15, 'text_delta', { text: expectedTurn1, messageId: 'm2' }),
      mk(16, 'turn_ended', { turn: 2, outcome: { kind: 'completed' } }),
    ])
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(historyCalls, 0)
    const turn1TextAfterNewTurn = entry.events
      .filter((e) => e.kind === 'text_delta' && e.seq <= 11)
      .map((e) => (e as { text: string }).text)
      .join('')
    assert.equal(turn1TextAfterNewTurn, expectedTurn1, 'Turn 1 reply must remain verbatim after Turn 2 arrives')

    // 2) Partial overlap (e.g. /history returning [4, 5, 6] without 7) must never duplicate [4..6] before coalesced 7.
    const partialMerged = store.mergeSessionEvents(entry.events, [rawDbEvents[3]!, rawDbEvents[4]!, rawDbEvents[5]!])
    assert.equal(partialMerged, entry.events, 'partial raw overlap inside existing coalesced span is a no-op')

    // 3) Authoritative full /snapshot cleanly upgrades coalesced [4..7], [8..9], [10..11] to raw DB rows [1..12]
    //    with exact text and zero duplication.
    store.applySnapshot(entry, {
      session: { id: sid, agentId: 'chief', title: 'Test', state: 'idle', startedBy: 'you', writes: true, queued: 0, lastAt: 1_700_000_002_000 } as any,
      events: rawDbEvents,
      asOfSeq: 12,
      hasMoreBefore: false,
      oldestOrderSeq: 1,
      pendingRequests: [],
    })
    assert.deepEqual(entry.events.filter((e) => e.seq <= 12).map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    const upgradedTurn1 = entry.events
      .filter((e) => e.kind === 'text_delta' && e.seq <= 11)
      .map((e) => (e as { text: string }).text)
      .join('')
    assert.equal(upgradedTurn1, expectedTurn1)

    // 4) Already-corrupted local cache (persisted by older build with both raw [4..6] AND coalesced 7[4..7])
    //    self-heals immediately on hydrateFromCache!
    const sidBad = 'ses_corrupted_cache'
    const mkBad = (seq: number, kind: string, extra: Record<string, unknown> = {}) => ({
      sessionId: sidBad, seq, kind, agentPath: [], receivedAt: 1_700_000_000_000 + seq * 100, ...extra,
    }) as any
    await cacheSave({
      hub: hk,
      id: sidBad,
      events: [
        mkBad(1, 'turn_started', { turn: 1 }),
        mkBad(2, 'text_delta', { text: '你好', messageId: 'm1' }),
        mkBad(3, 'text_delta', { text: '，', messageId: 'm1' }),
        mkBad(4, 'text_delta', { text: '我在', messageId: 'm1' }),
        mkBad(5, 'text_delta', { text: '。', messageId: 'm1' }),
        mkBad(6, 'text_delta', { text: '，我在。有什么', messageId: 'm1', coalescedFromSeq: 3 }),
        mkBad(7, 'turn_ended', { turn: 1, outcome: { kind: 'completed' } }),
      ],
      lastSeq: 7,
      beforeSeq: 1,
      windowStartSeq: 1,
      hasMoreBefore: false,
      updatedAt: Date.now(),
    })
    await store.hydrateFromCache(hk, sidBad)
    const healed = store.storeGet(hk, sidBad)!
    const healedText = healed.events
      .filter((e) => e.kind === 'text_delta')
      .map((e) => (e as { text: string }).text)
      .join('')
    assert.equal(healedText, '你好，我在。有什么', 'corrupted local cache must self-heal duplicate coalesced spans on load')
    assert.equal(healed.stale, true, 'healed/coalesced cache must be marked stale so next snapshot upgrades to raw DB rows')

    clearHub()
    store.__resetStore()
  } finally {
    globalThis.fetch = origFetch
    Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage })
  }
})
