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

test('sessionStore.ensureSnapshot sends ?prefetch=1 for prefetches and falls back to /sync-external for empty external sessions on real open', async () => {
  const kv = new Map<string, string>()
  const origStorage = (globalThis as { localStorage?: unknown }).localStorage
  const origWindow = (globalThis as { window?: unknown }).window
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
    },
  })

  const { store, setHub, clearHub, stableHubKey } = await loadBundle()
  store.__resetStore()

  const calls: Array<{ method: string; url: string }> = []
  let synced = false
  const sid = 'dev:antigravity:e73f4d58-c6fa-4168-8af8-40d3df447316'
  const baseSession = {
    id: sid,
    agentId: 'antigravity',
    deviceId: 'dev_1',
    title: 'Agent指令功能与UI反馈',
    engineRef: 'e73f4d58-c6fa-4168-8af8-40d3df447316',
    state: 'idle',
    startedBy: 'device',
    writes: false,
    lastSeq: 0,
    lastAt: Date.now(),
    createdAt: Date.now() - 10_000,
  }

  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method ?? 'GET'
    calls.push({ method, url })
    if (method === 'POST' && url.includes('/sync-external')) {
      synced = true
      return new Response(JSON.stringify({ session: baseSession, importedEvents: 2, duplicates: 0, truncated: false, project: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/snapshot')) {
      const events = synced
        ? [
            { seq: 1, sessionId: sid, agentPath: [], kind: 'user_message', input: 'Hello from Antigravity', evidence: 'conversation', receivedAt: Date.now() },
            { seq: 2, sessionId: sid, agentPath: [], kind: 'text_delta', text: 'History loaded!', receivedAt: Date.now() + 1 },
          ]
        : []
      return new Response(
        JSON.stringify({
          session: { ...baseSession, lastSeq: events.length },
          asOfSeq: events.length,
          cursor: `seq:${String(events.length)}`,
          events,
          hasMoreBefore: false,
          oldestOrderSeq: events.length > 0 ? 1 : null,
          pendingRequests: [],
          serverTime: Date.now(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  try {
    const cfg = { url: 'http://127.0.0.1:19999', token: 'tok_test_12345678' }
    setHub(cfg)
    const hub = stableHubKey(cfg)

    // 1. Background prefetch must pass ?prefetch=1 and MUST NOT call /sync-external
    await store.ensureSnapshot(hub, sid, { prefetch: true })
    assert.equal(calls.length, 1)
    assert.ok(calls[0]!.url.includes('prefetch=1'), `expected prefetch=1 in ${calls[0]!.url}`)
    assert.equal(store.storeGet(hub, sid)?.events.length ?? 0, 0)

    // 2. Real open (no prefetch) on empty external session falls back to POST /sync-external and populates events
    await store.ensureSnapshot(hub, sid, { force: true })
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('/sync-external')), 'empty external session must fall back to /sync-external')
    assert.equal(store.storeGet(hub, sid)?.events.length, 2, 'session events must populate after sync-external fallback')
  } finally {
    globalThis.fetch = origFetch
    clearHub()
    store.__resetStore()
    if (origStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage
    } else {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage })
    }
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    }
  }
})
