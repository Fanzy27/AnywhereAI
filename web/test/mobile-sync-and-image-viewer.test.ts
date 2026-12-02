import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'

async function loadTs<T>(relPath: string, suffix = ''): Promise<T> {
  const res = await build({
    entryPoints: [new URL(relPath, import.meta.url).pathname],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-i18n',
      setup(b) {
        b.onLoad({ filter: /src\/lib\/i18n\.tsx?$/ }, () => ({
          contents: `export const useT = () => (k) => k; export const useLang = () => 'zh';`,
        }))
      },
    }],
  })
  const code = res.outputFiles[0]!.text + '\n' + suffix
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`) as Promise<T>
}

function makeFakeSource() {
  const listeners = new Map<string, ((ev: { data?: string; lastEventId?: string }) => void)[]>()
  return {
    onopen: null as ((ev: unknown) => void) | null,
    onerror: null as ((ev: unknown) => void) | null,
    addEventListener(type: string, cb: (ev: { data?: string; lastEventId?: string }) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), cb])
    },
    emit(type: string, data: unknown, id = '') {
      for (const cb of listeners.get(type) ?? []) cb({ data: JSON.stringify(data), lastEventId: id })
    },
    close() {},
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 25))

test('ImageViewer geometry: fits large/small images cleanly and strictly clamps pan within viewport edges', async () => {
  const { computeFittedSize, clampImagePan, zoomImageAtPoint, MIN_IMAGE_ZOOM, MAX_IMAGE_ZOOM } = await loadTs<typeof import('../src/features/inspector/viewers/ImageViewer.tsx')>(
    '../src/features/inspector/viewers/ImageViewer.tsx',
    '/* test-image-viewer-math */',
  )
  // Large 1600x1200 photo inside 432x632 sidebar (padding 32 -> 400x600) => fitted 400x300
  const fit = computeFittedSize(1600, 1200, 432, 632, 32)
  assert.equal(Math.round(fit.w), 400)
  assert.equal(Math.round(fit.h), 300)

  // Small 120x80 icon never upscales in fit mode
  const small = computeFittedSize(120, 80, 432, 632, 32)
  assert.equal(small.w, 120)
  assert.equal(small.h, 80)

  // At scale 1 (fit), pan is strictly locked at (0, 0) so image stays centered
  const atFit = clampImagePan(250, -180, 1, 400, 300, 432, 632)
  assert.equal(atFit.tx, 0)
  assert.equal(atFit.ty, 0)
  assert.equal(atFit.maxTx, 0)
  assert.equal(atFit.maxTy, 0)

  // At scale 2.5 => rendered 1000x750 inside 432x632 => maxTx = (1000-432)/2 = 284, maxTy = (750-632)/2 = 59
  const zoomed = clampImagePan(999, -999, 2.5, 400, 300, 432, 632)
  assert.equal(zoomed.maxTx, 284)
  assert.equal(zoomed.maxTy, 59)
  assert.equal(zoomed.tx, 284)
  assert.equal(zoomed.ty, -59)

  // Focal-point zoom keeps cursor anchored while clamping scale & pan bounds
  const focal = zoomImageAtPoint({
    prevScale: 1,
    nextScale: 3,
    prevTx: 0,
    prevTy: 0,
    offsetX: 100,
    offsetY: -50,
    fitW: 400,
    fitH: 300,
    stageW: 432,
    stageH: 632,
  })
  assert.equal(focal.scale, 3)
  assert.ok(focal.tx < 0, `zooming toward right side (+100) should shift image left, got ${focal.tx}`)
  assert.ok(focal.ty > 0, `zooming toward top side (-50) should shift image down, got ${focal.ty}`)

  // Respects min/max zoom clamps
  const over = zoomImageAtPoint({ prevScale: 2, nextScale: 99, prevTx: 0, prevTy: 0, offsetX: 0, offsetY: 0, fitW: 400, fitH: 300, stageW: 432, stageH: 632 })
  assert.equal(over.scale, MAX_IMAGE_ZOOM)
  const under = zoomImageAtPoint({ prevScale: 1, nextScale: 0.01, prevTx: 0, prevTy: 0, offsetX: 0, offsetY: 0, fitW: 400, fitH: 300, stageW: 432, stageH: 632 })
  assert.equal(under.scale, MIN_IMAGE_ZOOM)
})

test('ImageViewer source: removes single-click zoom toggle and isolates touch gestures from parent containers', () => {
  const src = readFileSync(new URL('../src/features/inspector/viewers/ImageViewer.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/features/inspector/workbench.css', import.meta.url), 'utf8')
  assert.ok(!src.includes("onClick={() => setZoom"), 'single click must never toggle zoom')
  assert.ok(src.includes('onDoubleClick={onDoubleClick}'), 'double click should toggle zoom')
  assert.ok(src.includes('draggable={false}'), 'image must disable native browser drag ghost')
  assert.ok(src.includes('e.stopPropagation()'), 'pointer/touch events must stop propagation to prevent sheet/swipe dismiss')
  assert.ok(css.includes('touch-action: none'), 'interactive image stage must disable browser default touch gestures')
})

test('ClientEventStream adopts initial x-sse-cursor, persists cursor across restarts, and tracks cursor-backed delta replay', async () => {
  const origWin = globalThis.window
  const origLs = globalThis.localStorage
  const ls = new Map<string, string>()
  try {
    ls.set('aa.hub', JSON.stringify({ url: 'http://hub.mobile-sync.test', token: 'tok-sync' }))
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
      '/* test-mobile-sync-cursor */',
    )

    const urls: string[] = []
    let firstSrc = makeFakeSource()
    const s1 = new ClientEventStream({
      openSse: async (url) => {
        urls.push(url)
        firstSrc = makeFakeSource()
        return { ok: true, status: 200, cursor: '75', source: firstSrc, close: () => firstSrc.close() }
      },
    })

    // Initial connect adopts server `x-sse-cursor: 75` even before any events arrive, and persists it.
    s1.start()
    await flush()
    assert.equal(urls[0], 'http://hub.mobile-sync.test/api/v1/client/events')
    assert.equal(s1.cursor, '75')
    assert.equal(s1.lastConnectUsedCursor, false)

    // Pausing (app background) and resuming (foreground) reconnects with `?after=75` -> cursor-backed delta replay!
    s1.pause()
    s1.resume()
    await flush()
    assert.equal(urls[1], 'http://hub.mobile-sync.test/api/v1/client/events?after=75')
    assert.equal(s1.lastConnectUsedCursor, true)

    // Receiving a replayed frame updates the persisted cursor to 78.
    firstSrc.emit('inbox_changed', { type: 'inbox_changed', at: 1234 }, '78')
    await flush()
    assert.equal(s1.cursor, '78')
    s1.stop()

    // Cold WebView restart (brand-new ClientEventStream instance) automatically resumes from persisted cursor `78`!
    const s2 = new ClientEventStream({
      openSse: async (url) => {
        urls.push(url)
        const src = makeFakeSource()
        return { ok: true, status: 200, source: src, close: () => src.close() }
      },
    })
    s2.start()
    await flush()
    assert.equal(urls[2], 'http://hub.mobile-sync.test/api/v1/client/events?after=78')
    assert.equal(s2.lastConnectUsedCursor, true)
    s2.stop()
  } finally {
    globalThis.window = origWin
    ;(globalThis as Record<string, unknown>).localStorage = origLs
  }
})

test('patchCachedSessionMeta upserts new desktop sessions and patchCachedSessionLifecycle flips running -> idle immediately', async () => {
  const res = await build({
    stdin: {
      contents: `
        import assert from 'node:assert/strict'
        import { put, snapshot } from './src/lib/cache'
        import { patchCachedSessionMeta, patchCachedSessionLifecycle } from './src/features/live/useLive'

        const hk = 'hub-sync-test'
        const key = 'live:' + hk + ':sessions'
        put(key, [
          { id: 'ses_run_1', agentId: 'dev1:claude', deviceId: 'dev1', title: 'Desktop Task 1', state: 'running', startedBy: 'you', writes: true, lastAt: 1000, createdAt: 900 },
          { id: 'ses_mon_2', agentId: 'dev1:codex', deviceId: 'dev1', title: 'Monitor Task', state: 'idle', workingMode: 'monitoring', startedBy: 'you', writes: true, lastAt: 950, createdAt: 800 },
        ])

        // 1) Lifecycle turn_ended flips normal running session to idle immediately, without overriding monitoring mode
        assert.equal(patchCachedSessionLifecycle(hk, { sessionId: 'ses_run_1', seq: 2, agentPath: [], receivedAt: 2000, kind: 'turn_ended', turn: 1 }), true)
        assert.equal(patchCachedSessionLifecycle(hk, { sessionId: 'ses_mon_2', seq: 2, agentPath: [], receivedAt: 2000, kind: 'turn_ended', turn: 1 }), true)
        let list = snapshot(key).value
        assert.equal(list.find((s) => s.id === 'ses_run_1').state, 'idle')
        assert.equal(list.find((s) => s.id === 'ses_mon_2').workingMode, 'monitoring')

        // 2) Brand-new desktop session arriving via SSE meta is upserted at the top
        assert.equal(patchCachedSessionMeta(hk, { id: 'ses_new_3', agentId: 'dev1:claude', deviceId: 'dev1', title: 'New Desktop Session', state: 'idle', startedBy: 'you', writes: true, lastAt: 3000, createdAt: 2900 }), true)
        list = snapshot(key).value
        assert.equal(list[0].id, 'ses_new_3')
        assert.equal(list.length, 3)

        // 3) Newly archived session updates state to archived in-place so UI immediately hides it from active list
        assert.equal(patchCachedSessionMeta(hk, { id: 'ses_new_3', agentId: 'dev1:claude', deviceId: 'dev1', title: 'New Desktop Session', state: 'archived', startedBy: 'you', writes: true, lastAt: 3100, createdAt: 2900 }), true)
        list = snapshot(key).value
        assert.equal(list.find((s) => s.id === 'ses_new_3').state, 'archived')
      `,
      resolveDir: new URL('..', import.meta.url).pathname,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
  })
  await import(`data:text/javascript;base64,${Buffer.from(res.outputFiles[0]!.text).toString('base64')}`)
})
