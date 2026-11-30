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
