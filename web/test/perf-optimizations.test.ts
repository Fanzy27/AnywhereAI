import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const platformDir = resolve(webDir, '..')

async function loadTs<T = Record<string, any>>(rel: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(webDir, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

function makeFakeLocalStorage() {
  const map = new Map<string, string>()
  let setCount = 0
  let removeCount = 0
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { setCount++; map.set(k, String(v)) },
    removeItem: (k: string) => { removeCount++; map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const proxy = new Proxy(storage, {
    ownKeys: () => [...map.keys()],
    getOwnPropertyDescriptor: (_t, prop) => (
      typeof prop === 'string' && map.has(prop)
        ? { enumerable: true, configurable: true, value: map.get(prop) }
        : Reflect.getOwnPropertyDescriptor(storage, prop)
    ),
  })
  return {
    storage: proxy as unknown as Storage,
    map,
    stats: () => ({ setCount, removeCount }),
    resetStats: () => { setCount = 0; removeCount = 0 },
  }
}

test('mdIndex.buildIndex caches unchanged documents and isolates cloned todo/event mutations', async () => {
  const { buildIndex } = await loadTs<typeof import('../../packages/docs/src/mdIndex.ts')>('../packages/docs/src/mdIndex.ts')

  const bodies: Record<string, string> = {
    'projects/alpha': '---\ntype: project\n---\n# Alpha\n- [ ] Ship v1 <!-- todo:t1 -->\n',
    'notes/todo': '# Notes\n- [ ] Write docs [[notes/detail|详情]] <!-- todo:t2 -->\n',
    'notes/detail': '# Detail\n\n## Notes\nInitial detail note\n',
  }
  const docs = Object.keys(bodies).map((path) => ({ path }))

  const idx1 = buildIndex(docs, (p) => bodies[p])
  assert.equal(idx1.todos.length, 2)
  assert.equal(idx1.todos.find((t) => t.id === 't1')?.projectPath, 'projects/alpha')
  assert.equal(idx1.todos.find((t) => t.id === 't2')?.notes, 'Initial detail note')

  // Mutate returned objects externally and update only one companion detail doc.
  idx1.todos[0]!.text = 'MUTATED'
  bodies['notes/detail'] = '# Detail\n\n## Notes\nUpdated detail note\n'

  const idx2 = buildIndex(docs, (p) => bodies[p])
  assert.equal(idx2.todos.find((t) => t.id === 't1')?.text, 'Ship v1', 'cached parse entry must not be polluted by caller mutations')
  assert.equal(idx2.todos.find((t) => t.id === 't2')?.notes, 'Updated detail note')
})

test('cache.put coalesces localStorage bursts while updating memory immediately and respecting budget', async () => {
  const g = globalThis as Record<string, any>
  const prevLS = g.localStorage
  const prevWin = g.window
  const fake = makeFakeLocalStorage()
  g.localStorage = fake.storage
  g.window = { addEventListener: () => {}, removeEventListener: () => {} }
  try {
    const cache = await loadTs<typeof import('../src/lib/cache.ts')>('src/lib/cache.ts')
    for (let i = 0; i < 20; i++) {
      cache.put('sessions:live', { rev: i, items: Array.from({ length: 10 }, (_, j) => j) }, true)
    }
    // Immediate in-memory visibility with zero synchronous localStorage storm during the burst.
    assert.equal(cache.snapshot<{ rev: number }>('sessions:live')?.value.rev, 19)
    assert.equal(fake.stats().setCount, 0, 'burst put(..., true) must coalesce instead of writing synchronously on every call')

    // Budget setter forces flush + trim cleanly.
    cache.__setSnapshotBudget(512_000)
    assert.equal(fake.stats().setCount, 1, '20 writes to the same key must coalesce into 1 localStorage.setItem')
    const raw = fake.map.get('aa.cache.sessions:live')
    assert.ok(raw && JSON.parse(raw).value.rev === 19)
  } finally {
    g.localStorage = prevLS
    g.window = prevWin
  }
})

test('ClientEventStream throttles SSE cursor localStorage writes and flushes immediately on pause/stop', async () => {
  const g = globalThis as Record<string, any>
  const prevLS = g.localStorage
  const prevWin = g.window
  const fake = makeFakeLocalStorage()
  g.localStorage = fake.storage
  const memSecrets = new Map<string, string>([
    ['aa.hub', JSON.stringify({ url: 'http://hub.test', token: 'tok-perf' })],
  ])
  g.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    aaSecrets: {
      get: (k: string) => memSecrets.get(k) ?? null,
      set: (k: string, v: string) => memSecrets.set(k, v),
      remove: (k: string) => memSecrets.delete(k),
    },
  }
  try {
    const { ClientEventStream } = await loadTs<typeof import('../src/lib/api/clientStream.ts')>('src/lib/api/clientStream.ts')
    const listeners = new Map<string, Set<(ev: any) => void>>()
    const src = {
      onopen: null as any,
      onerror: null as any,
      addEventListener(type: string, fn: (ev: any) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      close() {},
      emit(type: string, payload: unknown, id: string) {
        for (const fn of listeners.get(type) ?? []) fn({ data: JSON.stringify(payload), lastEventId: id })
      },
    }
    const stream = new ClientEventStream({
      openSse: async () => ({ ok: true as const, status: 200, source: src as any, close: () => {} }),
    })
    stream.start()
    await new Promise((r) => setTimeout(r, 15))
    fake.resetStats()

    // Burst of 25 SSE frames: cursor advances in memory immediately, without 25 synchronous localStorage writes.
    for (let i = 1; i <= 25; i++) {
      src.emit('inbox_changed', { type: 'inbox_changed', at: 1000 + i }, String(i))
    }
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(stream.cursor, '25')
    assert.equal(fake.stats().setCount, 0, 'SSE frame burst must not write localStorage synchronously on every frame')

    // Pausing flushes the latest cursor immediately in a single write.
    stream.pause()
    assert.equal(fake.stats().setCount, 1, 'pause() must flush pending cursor in one write')
    const cursorKey = [...fake.map.keys()].find((k) => k.startsWith('aa.sse-cursor.v1:'))
    assert.ok(cursorKey)
    assert.equal(fake.map.get(cursorKey!), '25')
    stream.stop()
  } finally {
    g.localStorage = prevLS
    g.window = prevWin
  }
})

test('Electron preload/pet and Web performance guardrails stay intact', () => {
  const preload = readFileSync(resolve(platformDir, 'desktop/src/preload.cjs'), 'utf8')
  const petMain = readFileSync(resolve(platformDir, 'desktop/src/desktop-pet.cjs'), 'utf8')
  const appTsx = readFileSync(resolve(webDir, 'src/App.tsx'), 'utf8')
  const phoneChatCss = readFileSync(resolve(webDir, 'src/pages/chat/phone-chat.css'), 'utf8')

  assert.match(preload, /aa:secrets:changed/, 'preload must invalidate cached secrets when main process updates setup secrets')
  assert.match(preload, /cachedFullscreen/, 'preload must cache fullscreen state to avoid sendSync on every render')
  assert.match(petMain, /if \(viewMode !== 'alert'\)/, 'desktop pet cursor poller must only run in alert mode')
  assert.doesNotMatch(appTsx, /^import\s+\{\s*ReportWorkerDrawer\s*\}\s+from\s+'/m, 'ReportWorkerDrawer must stay lazy-loaded out of entry bundle')
  assert.match(phoneChatCss, /\.ph-push\.is-entering,\s*\.app-phone\s+\.ph-push\.is-dragging\s*\{\s*will-change:\s*transform;/, 'will-change: transform on mobile ph-push must be scoped to active transitions/drags')
})
