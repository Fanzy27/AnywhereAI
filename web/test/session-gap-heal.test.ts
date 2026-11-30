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
