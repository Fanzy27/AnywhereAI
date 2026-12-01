import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'
import { foldEvents, type AgentEvent } from '../src/lib/agentEvents.ts'

const here = dirname(fileURLToPath(import.meta.url))
const loadStoreBundle = async (tag: string) => {
  const out = await build({
    stdin: {
      contents: `
        export const __tag = ${JSON.stringify(tag)}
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

function makeTurn(turnIndex: number, baseSeq: number, opts: { repeatMessageId?: boolean; automation?: boolean; compaction?: boolean; errorEnd?: boolean } = {}): AgentEvent[] {
  const at = 1_700_000_000_000 + turnIndex * 60_000
  const evs: AgentEvent[] = []
  let s = baseSeq
  if (opts.compaction) {
    evs.push({ t: 'compaction', status: 'started', at: at - 2000, seq: s++ })
    evs.push({ t: 'compaction', status: 'done', at: at - 1000, seq: s++ })
  }
  evs.push({
    t: 'user',
    id: `u_${turnIndex}`,
    text: opts.automation ? `[hub] wake ${turnIndex}` : `question ${turnIndex}`,
    ...(opts.automation ? { origin: { kind: 'automation', source: 'hub' } } : {}),
    at,
    seq: s++,
  })
  evs.push({ t: 'input.state', inputId: `u_${turnIndex}`, state: 'handled', at: at + 100, seq: s++ })
  evs.push({ t: 'turn.start', turn: turnIndex, at: at + 200, seq: s++ })
  evs.push({ t: 'thought.delta', id: opts.repeatMessageId ? '1:attempt-1' : `th_${turnIndex}`, text: `thinking ${turnIndex}`, at: at + 300, seq: s++ })
  evs.push({ t: 'text.delta', id: opts.repeatMessageId ? '1:attempt-1' : `m_${turnIndex}`, text: `answer ${turnIndex} part1 `, at: at + 400, seq: s++ })
  evs.push({ t: 'text.delta', id: opts.repeatMessageId ? '1:attempt-1' : `m_${turnIndex}`, text: 'part2', at: at + 500, seq: s++ })
  evs.push({ t: 'text.end', id: opts.repeatMessageId ? '1:attempt-1' : `m_${turnIndex}`, at: at + 600, seq: s++ })
  evs.push({
    t: 'turn.end',
    turn: turnIndex,
    reason: opts.errorEnd ? 'error' : 'done',
    ...(opts.errorEnd ? { error: `boom ${turnIndex}` } : {}),
    at: at + 700,
    seq: s++,
  })
  evs.push({ t: 'session.state', state: 'queued', at: at + 800, seq: s++ })
  return evs
}

test('FlatFolder: repeated messageId across turns + compaction/notice/input/session IDs stay 100% invariant on history prepend', () => {
  const older = [
    ...makeTurn(1, 10, { repeatMessageId: true, compaction: true, errorEnd: true }),
    ...makeTurn(2, 30, { repeatMessageId: true, compaction: true }),
  ]
  const newer = [
    ...makeTurn(3, 50, { repeatMessageId: true, compaction: true, errorEnd: true }),
    ...makeTurn(4, 70, { repeatMessageId: true, compaction: true }),
  ]

  const beforePrepend = foldEvents(newer)
  const afterPrepend = foldEvents([...older, ...newer])

  const beforeIds = beforePrepend.nodes.map((n) => `${n.k}:${n.id}`)
  const afterSuffixIds = afterPrepend.nodes.slice(afterPrepend.nodes.length - beforePrepend.nodes.length).map((n) => `${n.k}:${n.id}`)

  assert.deepEqual(
    afterSuffixIds,
    beforeIds,
    'every node in the already-rendered suffix must keep the exact same kind+id after prepending older turns',
  )
  // Verify streaming was cleanly closed by text.end even with `#s${seq}` suffix
  for (const n of afterPrepend.nodes) {
    if (n.k === 'assistant') assert.equal(n.streaming, false, `assistant ${n.id} must not stay streaming after text.end`)
  }

  // Verify `result` event works for BOTH exact suffixed id AND legacy bare nativeId
  const targetAssistant = beforePrepend.nodes.find((n) => n.k === 'assistant')!
  const withExactResult = foldEvents([...newer, { t: 'result', messageId: targetAssistant.id, on: true, at: 1_700_000_999_000, seq: 99 }])
  assert.equal(withExactResult.nodes.find((n) => n.id === targetAssistant.id && n.k === 'assistant')?.result, true)
  const withBareResult = foldEvents([...newer, { t: 'result', messageId: '1:attempt-1', on: true, at: 1_700_000_999_000, seq: 99 }])
  const markedAssistants = withBareResult.nodes.filter((n) => n.k === 'assistant' && n.result)
  assert.equal(markedAssistants.length, 1)
})

test('FlatFolder: automation hub rows arriving after a completed turn stay isolated (turn: 0) before and after prepend', () => {
  const older = makeTurn(1, 10, { automation: true, repeatMessageId: true })
  const newer = makeTurn(2, 30, { automation: true, repeatMessageId: true })

  const beforePrepend = foldEvents(newer)
  const afterPrepend = foldEvents([...older, ...newer])

  const hubBefore = beforePrepend.nodes.find((n) => n.k === 'hub' && n.id === 'u_2')
  const hubAfter = afterPrepend.nodes.find((n) => n.k === 'hub' && n.id === 'u_2')
  assert.ok(hubBefore && hubBefore.k === 'hub')
  assert.ok(hubAfter && hubAfter.k === 'hub')
  assert.equal(hubBefore.turn, 0)
  assert.equal(hubAfter.turn, 0, 'hub row after a completed turn must NOT inherit the previous completed turn number')
})

test('sessionStore.blockStartIndex ignores subagent turn_started and includes user_message past >6 pre-turn meta events', async () => {
  const { store } = await loadStoreBundle('block-start-index')
  const sid = 'ses_cut'
  let seq = 1
  const mk = (kind: string, extra: Record<string, unknown> = {}, agentPath: string[] = []) => ({
    sessionId: sid,
    seq: seq++,
    kind,
    agentPath,
    receivedAt: 1_700_000_000_000 + seq * 100,
    ...extra,
  }) as any

  // Build 7 root turns where Turn 3 (the 5th from the end) has:
  //  - 8 pre-turn meta events between `user_message` and `turn_started`
  //  - a subagent `turn_started` / `turn_ended` in the middle of the root turn
  const events: any[] = []
  const turn3UserIdxMap = new Map<number, number>()
  for (let t = 1; t <= 7; t++) {
    turn3UserIdxMap.set(t, events.length)
    events.push(mk('user_message', { input: `q${t}`, inputId: `u_${t}`, evidence: 'acknowledged' }))
    if (t === 3) {
      events.push(mk('input_queued', { inputId: `u_${t}` }))
      events.push(mk('input_handled', { inputId: `u_${t}` }))
      events.push(mk('state_changed', { state: 'running' }))
      events.push(mk('model', { model: 'claude' }))
      events.push(mk('effort', { effort: 'high' }))
      events.push(mk('commands_updated', { commands: [] }))
      events.push(mk('compaction', { status: 'started' }))
      events.push(mk('compaction', { status: 'done' }))
    }
    events.push(mk('turn_started', { turn: t }))
    events.push(mk('text_delta', { text: `part1-${t}` }))
    // Subagent turn inside root turn
    events.push(mk('turn_started', { turn: 1 }, [`sub_${t}`]))
    events.push(mk('text_delta', { text: `sub-work-${t}` }, [`sub_${t}`]))
    events.push(mk('turn_ended', { turn: 1, outcome: { kind: 'completed' } }, [`sub_${t}`]))
    events.push(mk('text_delta', { text: `part2-${t}` }))
    events.push(mk('turn_ended', { turn: t, outcome: { kind: 'completed' } }))
  }

  const cut = store.blockStartIndex(events, 5)
  assert.equal(cut, turn3UserIdxMap.get(3), 'blockStartIndex must land on Turn 3 root user_message, not subagent turn_started or after meta events')
  assert.equal(events[cut]!.kind, 'user_message')
  assert.equal(events[cut]!.inputId, 'u_3')
  assert.equal(store.startsMidTurn(events.slice(cut)), false)
})

test('sessionStore: revealOlder awaits in-flight prefetchOlder without duplicate /history fetch, and reset discards stale prefetch', async () => {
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
    const sid = 'ses_prefetch_race'
    let s = 1
    const allEvents: any[] = []
    for (let t = 1; t <= 12; t++) {
      allEvents.push({ sessionId: sid, seq: s++, kind: 'user_message', input: `q${t}`, inputId: `u_${t}`, evidence: 'acknowledged', agentPath: [], receivedAt: 1_700_000_000_000 + s * 100 })
      allEvents.push({ sessionId: sid, seq: s++, kind: 'turn_started', turn: t, agentPath: [], receivedAt: 1_700_000_000_000 + s * 100 })
      allEvents.push({ sessionId: sid, seq: s++, kind: 'text_delta', text: `a${t}`, messageId: `m_${t}`, agentPath: [], receivedAt: 1_700_000_000_000 + s * 100 })
      allEvents.push({ sessionId: sid, seq: s++, kind: 'turn_ended', turn: t, outcome: { kind: 'completed' }, agentPath: [], receivedAt: 1_700_000_000_000 + s * 100 })
    }

    let blockHistory = true
    let releaseHistory: (() => void) | null = null
    let historyCalls = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const u = new URL(url)
      if (u.pathname.endsWith('/history')) {
        historyCalls++
        const before = Number(u.searchParams.get('beforeOrderSeq'))
        const limit = Number(u.searchParams.get('limit') ?? '500')
        if (blockHistory) {
          await new Promise<void>((r) => { releaseHistory = r })
        }
        const slice = allEvents.filter((e) => e.seq < before).slice(-limit)
        const hasMore = slice.length > 0 && slice[0]!.seq > allEvents[0]!.seq
        return new Response(JSON.stringify({
          sessionId: sid,
          events: slice,
          hasMore,
          nextBeforeOrderSeq: hasMore ? slice[0]!.seq : null,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const { store, setHub, clearHub, stableHubKey } = await loadStoreBundle('prefetch-race')
    const hub = { url: 'http://hub.local', token: 'tok_prefetch_race' }
    setHub(hub)
    const hk = stableHubKey(hub)

    // Seed store with newest 5 turns (seq 29..48) and hasMoreBefore=true
    const entry = store.storeEnsure(hk, sid)
    store.applySnapshot(entry, {
      session: { id: sid, agentId: 'agent-1', title: 'Race', state: 'idle', startedBy: 'you', writes: true, createdAt: 1_700_000_000_000, lastAt: 1_700_000_010_000, lastSeq: 48 } as any,
      events: allEvents.slice(28),
      asOfSeq: 48,
      cursor: 'seq:48',
      hasMoreBefore: true,
      oldestOrderSeq: 29,
      pendingRequests: [],
    })

    // Start background prefetchOlder (blocks on releaseHistory)
    const pPrefetch = store.prefetchOlder(hk, sid)
    for (let i = 0; i < 50 && releaseHistory === null; i++) await new Promise((r) => setTimeout(r, 15))
    const callsAfterPrefetchStart = historyCalls
    assert.ok(callsAfterPrefetchStart >= 1, 'prefetchOlder started /history request')

    // User immediately triggers revealOlder while prefetchOlder is still in flight
    const pReveal = store.revealOlder(hk, sid)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(historyCalls, callsAfterPrefetchStart, 'revealOlder must await in-flight prefetchOlder instead of issuing duplicate /history requests')

    // Release the single in-flight fetch
    blockHistory = false
    releaseHistory!()
    const [res] = await Promise.all([pReveal, pPrefetch])
    assert.equal(res, 'revealed')
    assert.equal(entry.events[0]!.seq, 9, 'revealed exactly one 5-turn block (turns 3..7, seq 9..28)')
    assert.equal(entry.carry.length, 8, 'older turns 1..2 remain cleanly in carry')

    // Let consumeChunk's background local prefetch from carry settle first, then test stale in-flight prefetch discard
    await new Promise((r) => setTimeout(r, 20))
    entry.chunk = null
    entry.carry = []
    entry.carryHasMore = true
    entry.hasMoreBefore = true
    blockHistory = true
    releaseHistory = null
    const pStale = store.prefetchOlder(hk, sid)
    for (let i = 0; i < 50 && releaseHistory === null; i++) await new Promise((r) => setTimeout(r, 15))
    assert.ok(releaseHistory !== null, 'second prefetchOlder in flight')
    // Simulate cursor moving / reset while prefetchOlder is in flight
    entry.beforeSeq = 1
    blockHistory = false
    releaseHistory!()
    await pStale
    assert.equal(entry.chunk, null, 'stale in-flight prefetchOlder must NOT overwrite entry.chunk after beforeSeq changed')

    store.storeClear()
    clearHub()
  } finally {
    globalThis.fetch = origFetch
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    if (origStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
    else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage })
  }
})

test('sessionStore: LRU eviction re-hydrates full persisted window + carry, and applySnapshot never flips hasMoreBefore=false back to true', async () => {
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
    const sid = 'ses_lru_cache'
    let s = 1
    const allEvents: any[] = []
    for (let t = 1; t <= 12; t++) {
      allEvents.push({ sessionId: sid, seq: s++, kind: 'user_message', input: `q${t}`, inputId: `u_${t}`, evidence: 'acknowledged', agentPath: [], receivedAt: 1_700_000_000_000 + s * 100 })
      allEvents.push({ sessionId: sid, seq: s++, kind: 'turn_started', turn: t, agentPath: [], receivedAt: 1_700_000_000_000 + s * 100 })
      for (let d = 0; d < 50; d++) {
        allEvents.push({ sessionId: sid, seq: s++, kind: 'text_delta', text: 'x', messageId: `m_${t}`, agentPath: [], receivedAt: 1_700_000_000_000 + s * 100 })
      }
      allEvents.push({ sessionId: sid, seq: s++, kind: 'turn_ended', turn: t, outcome: { kind: 'completed' }, agentPath: [], receivedAt: 1_700_000_000_000 + s * 100 })
    }

    let historyCalls = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const u = new URL(url)
      if (u.pathname.endsWith('/snapshot')) {
        const limit = Number(u.searchParams.get('limit') ?? '500')
        const slice = allEvents.slice(-limit)
        return new Response(JSON.stringify({
          session: { id: sid, agentId: 'agent-1', title: 'LRU Cache', state: 'idle', startedBy: 'you', writes: true, createdAt: 1_700_000_000_000, lastAt: 1_700_000_099_000, lastSeq: allEvents[allEvents.length - 1]!.seq },
          events: slice,
          asOfSeq: allEvents[allEvents.length - 1]!.seq,
          cursor: `seq:${allEvents[allEvents.length - 1]!.seq}`,
          hasMoreBefore: slice[0]!.seq > allEvents[0]!.seq,
          oldestOrderSeq: slice[0]!.seq,
          pendingRequests: [],
          serverTime: Date.now(),
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (u.pathname.endsWith('/history')) {
        historyCalls++
        const before = Number(u.searchParams.get('beforeOrderSeq'))
        const limit = Number(u.searchParams.get('limit') ?? '500')
        const slice = allEvents.filter((e) => e.seq < before).slice(-limit)
        const hasMore = slice.length > 0 && slice[0]!.seq > allEvents[0]!.seq
        return new Response(JSON.stringify({
          sessionId: sid,
          events: slice,
          hasMore,
          nextBeforeOrderSeq: hasMore ? slice[0]!.seq : null,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const { store, setHub, clearHub, stableHubKey } = await loadStoreBundle('lru-cache-hydration')
    const hub = { url: 'http://hub.local', token: 'tok_lru_cache' }
    setHub(hub)
    const hk = stableHubKey(hub)

    // 1. Open session and scroll all the way to seq 1 (all 12 turns revealed)
    await store.ensureSnapshot(hk, sid, { history: false })
    while (store.storeGet(hk, sid)!.hasMoreBefore) {
      await store.revealOlder(hk, sid)
    }
    const beforeEvict = store.storeGet(hk, sid)!
    assert.equal(beforeEvict.events[0]!.seq, 1, 'loaded down to seq 1')
    assert.equal(beforeEvict.hasMoreBefore, false)
    assert.equal(beforeEvict.events.length, allEvents.length)

    // 2. Evict `ses_lru_cache` from in-memory LRU by touching > STORE_LRU other sessions
    for (let i = 0; i < store.STORE_LRU + 5; i++) {
      store.storeEnsure(hk, `other_ses_${i}`)
    }
    assert.equal(store.storeGet(hk, sid), undefined, 'session was evicted from memory LRU')

    // 3. Re-enter session: hydrateFromCache MUST restore ALL 12 turns (seq 1..end) and applySnapshot MUST keep hasMoreBefore=false!
    const historyCallsBeforeReopen = historyCalls
    await store.hydrateFromCache(hk, sid)
    const afterHydrate = store.storeGet(hk, sid)!
    assert.equal(afterHydrate.events.length, allEvents.length, 'evicted session must re-hydrate full cached history from local storage')
    assert.equal(afterHydrate.events[0]!.seq, 1)
    assert.equal(afterHydrate.hasMoreBefore, false)

    await store.ensureSnapshot(hk, sid, { history: false })
    const afterRevalidate = store.storeGet(hk, sid)!
    assert.equal(afterRevalidate.events.length, allEvents.length, 'snapshot revalidation must preserve all cached turns')
    assert.equal(afterRevalidate.hasMoreBefore, false, 'snapshot with snap.hasMoreBefore=true must NOT flip cached hasMoreBefore=false back to true')
    assert.equal(historyCalls, historyCallsBeforeReopen, 'reopening a fully cached session must make 0 /history requests')

    store.storeClear()
    clearHub()
  } finally {
    globalThis.fetch = origFetch
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    if (origStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
    else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage })
  }
})

test('sessionStore: first open loads full latest turn query (>3000 events) and revealOlder pages strictly by turns (5 full turns >4000 events)', async () => {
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
    // Session 1: single giant running turn with 3,400 events (query at seq 1, far beyond 4 pages = 2,500 events!)
    const sidHuge = 'ses_huge_latest_turn'
    const hugeEvents: any[] = [
      { sessionId: sidHuge, seq: 1, kind: 'user_message', input: 'HUGE-OPENING-QUERY', inputId: 'u_huge_1', evidence: 'acknowledged', agentPath: [], receivedAt: 1_700_000_000_000 },
      { sessionId: sidHuge, seq: 2, kind: 'turn_started', turn: 1, agentPath: [], receivedAt: 1_700_000_000_100 },
    ]
    for (let seq = 3; seq <= 3400; seq++) {
      hugeEvents.push({ sessionId: sidHuge, seq, kind: 'text_delta', text: 't', messageId: 'm_huge', agentPath: [], receivedAt: 1_700_000_000_000 + seq })
    }

    // Session 2: 12 heavy turns of 850 events each (~10,200 events total; 5 turns = 4,250 events > old 1600/2400 cap!)
    const sidHeavy = 'ses_heavy_turns'
    const heavyEvents: any[] = []
    let seq = 1
    for (let t = 1; t <= 12; t++) {
      heavyEvents.push({ sessionId: sidHeavy, seq: seq++, kind: 'user_message', input: `HEAVY-Q-${t}`, inputId: `uh_${t}`, evidence: 'acknowledged', agentPath: [], receivedAt: 1_700_000_000_000 + seq })
      heavyEvents.push({ sessionId: sidHeavy, seq: seq++, kind: 'turn_started', turn: t, agentPath: [], receivedAt: 1_700_000_000_000 + seq })
      for (let d = 0; d < 847; d++) {
        heavyEvents.push({ sessionId: sidHeavy, seq: seq++, kind: 'text_delta', text: 'w', messageId: `mh_${t}`, agentPath: [], receivedAt: 1_700_000_000_000 + seq })
      }
      heavyEvents.push({ sessionId: sidHeavy, seq: seq++, kind: 'turn_ended', turn: t, outcome: { kind: 'completed' }, agentPath: [], receivedAt: 1_700_000_000_000 + seq })
    }

    // Session 3: snapshot boundary lands right on `turn_started` (1 seq after `user_message` of Turn 6)
    const sidBoundary = 'ses_boundary_query'
    const boundaryEvents: any[] = []
    let bseq = 1
    for (let t = 1; t <= 10; t++) {
      boundaryEvents.push({ sessionId: sidBoundary, seq: bseq++, kind: 'user_message', input: `BOUNDARY-Q-${t}`, inputId: `ub_${t}`, evidence: 'acknowledged', agentPath: [], receivedAt: 1_700_000_000_000 + bseq })
      boundaryEvents.push({ sessionId: sidBoundary, seq: bseq++, kind: 'turn_started', turn: t, agentPath: [], receivedAt: 1_700_000_000_000 + bseq })
      for (let d = 0; d < 97; d++) {
        boundaryEvents.push({ sessionId: sidBoundary, seq: bseq++, kind: 'text_delta', text: 'b', messageId: `mb_${t}`, agentPath: [], receivedAt: 1_700_000_000_000 + bseq })
      }
      boundaryEvents.push({ sessionId: sidBoundary, seq: bseq++, kind: 'turn_ended', turn: t, outcome: { kind: 'completed' }, agentPath: [], receivedAt: 1_700_000_000_000 + bseq })
    }
    // Note: each turn is 100 events (Turn 6: user_message=501, turn_started=502..600; Turn 10 ends at 1000).
    // Add 1 trailing event at seq 1001 so last 500 events are seq 502..1001 — starting right at Turn 6's `turn_started`!
    boundaryEvents.push({ sessionId: sidBoundary, seq: bseq++, kind: 'state_changed', state: 'idle', agentPath: [], receivedAt: 1_700_000_000_000 + bseq })

    const db: Record<string, any[]> = {
      [sidHuge]: hugeEvents,
      [sidHeavy]: heavyEvents,
      [sidBoundary]: boundaryEvents,
    }

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const u = new URL(url)
      const parts = u.pathname.split('/')
      const sid = decodeURIComponent(parts[parts.length - 2] ?? '')
      const all = db[sid] ?? []
      if (u.pathname.endsWith('/snapshot')) {
        const limit = Number(u.searchParams.get('limit') ?? '500')
        const slice = all.slice(-limit)
        return new Response(JSON.stringify({
          session: { id: sid, agentId: 'agent-1', title: sid, state: 'idle', startedBy: 'you', writes: true, createdAt: 1_700_000_000_000, lastAt: 1_700_000_099_000, lastSeq: all[all.length - 1]!.seq },
          events: slice,
          asOfSeq: all[all.length - 1]!.seq,
          cursor: `seq:${all[all.length - 1]!.seq}`,
          hasMoreBefore: slice[0]!.seq > all[0]!.seq,
          oldestOrderSeq: slice[0]!.seq,
          pendingRequests: [],
          serverTime: Date.now(),
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (u.pathname.endsWith('/history')) {
        const before = Number(u.searchParams.get('beforeOrderSeq'))
        const limit = Number(u.searchParams.get('limit') ?? '500')
        const slice = all.filter((e) => e.seq < before).slice(-limit)
        const hasMore = slice.length > 0 && slice[0]!.seq > all[0]!.seq
        return new Response(JSON.stringify({
          sessionId: sid,
          events: slice,
          hasMore,
          nextBeforeOrderSeq: hasMore ? slice[0]!.seq : null,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const { store, setHub, clearHub, stableHubKey } = await loadStoreBundle('turn-based-paging')
    const hub = { url: 'http://hub.local', token: 'tok_turn_based' }
    setHub(hub)
    const hk = stableHubKey(hub)

    // 1. Huge single running turn (3,400 events): opening query MUST be loaded on first open!
    await store.ensureSnapshot(hk, sidHuge, { history: false })
    const hugeEntry = store.storeGet(hk, sidHuge)!
    assert.equal(hugeEntry.events[0]!.seq, 1, 'huge running turn must backfill all the way to seq 1')
    assert.equal(hugeEntry.events[0]!.kind, 'user_message')
    assert.equal((hugeEntry.events[0] as any).input, 'HUGE-OPENING-QUERY')
    assert.equal(hugeEntry.hasMoreBefore, false)

    // 2. Heavy multi-turn session (850 events/turn): opening block = 5 full turns (~4,250 events), and revealOlder loads 5 MORE full turns (~4,250 events)!
    await store.ensureSnapshot(hk, sidHeavy, { history: false })
    const heavyEntry = store.storeGet(hk, sidHeavy)!
    const openUsers = heavyEntry.events.filter((e) => e.kind === 'user_message').map((e) => (e as any).input)
    assert.deepEqual(openUsers, ['HEAVY-Q-8', 'HEAVY-Q-9', 'HEAVY-Q-10', 'HEAVY-Q-11', 'HEAVY-Q-12'], 'opening window must contain 5 complete turns including oldest query')
    assert.equal(heavyEntry.events[0]!.kind, 'user_message')

    const revRes = await store.revealOlder(hk, sidHeavy)
    assert.equal(revRes, 'revealed')
    const afterRevealUsers = heavyEntry.events.filter((e) => e.kind === 'user_message').map((e) => (e as any).input)
    assert.deepEqual(
      afterRevealUsers,
      ['HEAVY-Q-3', 'HEAVY-Q-4', 'HEAVY-Q-5', 'HEAVY-Q-6', 'HEAVY-Q-7', 'HEAVY-Q-8', 'HEAVY-Q-9', 'HEAVY-Q-10', 'HEAVY-Q-11', 'HEAVY-Q-12'],
      'revealOlder must load 5 FULL turns (4,250 events), never stopping at an old 1,600/2,400 event cap',
    )
    assert.equal(heavyEntry.events[0]!.kind, 'user_message')

    // 3. Snapshot boundary right on `turn_started` (1 seq after Turn 6 user_message): first open MUST grab Turn 6 user_message too!
    await store.ensureSnapshot(hk, sidBoundary, { history: false })
    const boundaryEntry = store.storeGet(hk, sidBoundary)!
    assert.equal(boundaryEntry.events[0]!.kind, 'user_message', 'snapshot landing on turn_started must pull 1 probe page to include its preceding user_message')
    assert.equal((boundaryEntry.events[0] as any).input, 'BOUNDARY-Q-6')

    store.storeClear()
    clearHub()
  } finally {
    globalThis.fetch = origFetch
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    if (origStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
    else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage })
  }
})
