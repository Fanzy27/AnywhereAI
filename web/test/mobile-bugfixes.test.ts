import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'mobile-bugfixes-test')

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

const loadInlineTsx = async <T = Record<string, unknown>>(code: string): Promise<T> => {
  const g = globalThis as Record<string, unknown>
  if (!g.localStorage) {
    const map = new Map<string, string>()
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
      removeItem: (k: string) => { map.delete(k) },
      clear: () => { map.clear() },
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
    }
  }
  if (!g.matchMedia) {
    g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  }
  if (!g.navigator) {
    g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage,
      matchMedia: g.matchMedia,
      navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    }
  }
  if (!g.document) {
    g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({
              contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"',
              loader: 'js',
            }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'todoLaunch']
              const block = (lang: 'zh' | 'en', varName: string) =>
                namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
                + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
                + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
                + '\n}'
              src = block('zh', 'zhFiles') + '\n' + block('en', 'enFiles') + '\n' + src
              src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// inlined')
              src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// inlined')
              return { contents: src, loader: 'tsx' }
            })
            b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
              const src = readFileSync(args.path, 'utf8')
              if (!src.includes('useSyncExternalStore')) return undefined
              const patched = src.replace(
                /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                "import {$1useSyncExternalStore as __mbOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __mbOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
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
    close() { this.closed = true },
  }
}

test('Bug #1: ClientEventStream sets connectTimeoutMs, auto-recovers stalled sockets, and wakes on notifyReachable/onNetworkChange', async () => {
  const origWin = globalThis.window
  const mem = new Map<string, string>()
  try {
    mem.set('aa.hub', JSON.stringify({ url: 'http://hub.test', token: 'tok-mobile' }))
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      aaSecrets: {
        get: (k: string) => mem.get(k) ?? null,
        set: (k: string, v: string) => mem.set(k, v),
        remove: (k: string) => mem.delete(k),
      },
    } as unknown as Window & typeof globalThis

    const { ClientEventStream } = await loadTs<typeof import('../src/lib/api/clientStream.ts')>(
      '../src/lib/api/clientStream.ts',
      '/* mobile-bug1-stream */',
    )

    let failMode = false
    const seenOpts: { url: string; headers?: Record<string, string>; connectTimeoutMs?: number }[] = []
    const stream = new ClientEventStream({
      connectTimeoutMs: 12_000,
      staleTimeoutMs: 60,
      openSse: async (url, opts) => {
        seenOpts.push({ url, headers: opts?.headers, connectTimeoutMs: opts?.connectTimeoutMs })
        const src = makeFakeSource(url)
        if (failMode) return { ok: false, status: 0, source: src, close: () => src.close() }
        return { ok: true, status: 200, source: src, close: () => src.close() }
      },
    })

    stream.start()
    await flush(25)
    assert.equal(stream.state, 'live')
    assert.equal(seenOpts[0]?.connectTimeoutMs, 12_000, 'connectTimeoutMs must be forwarded to openSse')

    // Stall watchdog fires when no bytes/heartbeats arrive for staleTimeoutMs -> reconnects automatically
    await flush(90)
    assert.ok(seenOpts.length >= 2, `expected stall watchdog to reopen SSE (attempts=${seenOpts.length})`)
    assert.equal(stream.state, 'live')

    // Simulate network drop -> notifyReachable wakes stream out of reconnecting backoff immediately
    failMode = true
    stream.onNetworkChange()
    stream.kick()
    await flush(25)
    assert.equal(stream.state, 'reconnecting')
    const attemptsBeforeWake = seenOpts.length
    failMode = false
    stream.notifyReachable()
    await flush(25)
    assert.ok(seenOpts.length > attemptsBeforeWake, 'notifyReachable should trigger an immediate reconnect')
    assert.equal(stream.state, 'live')

    stream.stop()
  } finally {
    globalThis.window = origWin
  }
})

test('Bug #1: openFetchSse reads via getReader() without Symbol.asyncIterator and delivers early EOF to onerror', async () => {
  const { openFetchSse } = await loadTs<typeof import('../src/lib/api/stream.ts')>('../src/lib/api/stream.ts')

  const chunks = [new TextEncoder().encode('event: meta\nid: 7\ndata: {"ok":true}\n\n')]
  let idx = 0
  const bodyWithoutAsyncIterator = {
    getReader() {
      return {
        async read() {
          if (idx < chunks.length) return { value: chunks[idx++]!, done: false }
          return { value: undefined, done: true }
        },
        releaseLock() {},
      }
    },
  }

  const fakeFetch = (async () => ({
    ok: true,
    status: 200,
    body: bodyWithoutAsyncIterator,
  })) as unknown as typeof fetch

  const h = await openFetchSse('http://hub.test/api/v1/client/events', { fetchFn: fakeFetch })
  assert.equal(h.ok, true)

  const received: { data?: string; lastEventId?: string }[] = []
  let errored = false
  h.source.addEventListener('meta', (ev) => received.push(ev))
  h.source.onerror = () => { errored = true }

  await flush(30)
  assert.equal(received.length, 1, 'frame delivered even when attached synchronously after openFetchSse resolves')
  assert.equal(received[0]?.lastEventId, '7')
  assert.equal(errored, true, 'EOF triggers onerror attached after openFetchSse resolves')
  h.close()
})

test('Bug #1: HubClient.onReachable fires on HTTP 2xx/4xx responses and stays silent on network/5xx errors', async () => {
  const { HubClient } = await loadTs<typeof import('../src/lib/api/client.ts')>('../src/lib/api/client.ts')
  let calls = 0
  let nextStatus = 200
  const client = new HubClient({
    hub: () => ({ url: 'http://hub.test', token: 'tok' }),
    retries: 0,
    fetch: (async () => ({
      ok: nextStatus >= 200 && nextStatus < 300,
      status: nextStatus,
      text: async () => '{}',
    })) as unknown as typeof fetch,
  })
  const off = client.onReachable(() => { calls++ })
  await client.raw('GET', '/healthz')
  assert.equal(calls, 1)
  nextStatus = 502
  await client.raw('GET', '/healthz')
  assert.equal(calls, 1, '5xx proxy failure must not count as reachable')
  off()
})

test('Bug #2 & #3: mobile CSS provides high-contrast sheet controls, sticky todo footer, and no stale immersive list top padding', () => {
  const phoneCss = readFileSync(resolve(webDir, 'src/styles/phone.css'), 'utf8')
  const todoCss = readFileSync(resolve(webDir, 'src/features/todo-launch/todo-launch.css'), 'utf8')
  const phoneChatCss = readFileSync(resolve(webDir, 'src/pages/chat/phone-chat.css'), 'utf8')

  assert.ok(phoneCss.includes('--ph-field:'), 'phone.css defines --ph-field contrast token for bottom sheets')
  assert.ok(phoneCss.includes('.sheet .btn-secondary'), 'phone.css styles secondary buttons inside mobile sheets')
  assert.ok(todoCss.includes('.sheet .tl-foot') && todoCss.includes('position: sticky'), 'todo-launch.css pins footer sticky on mobile')
  assert.equal(
    phoneChatCss.includes('.app-phone.is-immersive .ph-chat-list { padding-top: var(--ph-top); }'),
    false,
    'stale .is-immersive padding-top on .ph-chat-list must be removed to avoid sticky-header float bug',
  )
  const serverSrc = readFileSync(resolve(webDir, '../server/core/src/http/server.ts'), 'utf8')
  assert.ok(serverSrc.includes('last-event-id'), 'server CORS allows last-event-id header for cross-origin mobile/desktop clients')
})

test('Bug #4: computeNativeKeyboardViewport avoids double-subtracting keyboardHeight when Android resizes WebView', async () => {
  const { computeNativeKeyboardViewport } = await loadTs<typeof import('../src/shell/phone.ts')>('../src/shell/phone.ts')

  // Closed keyboard
  assert.deepEqual(computeNativeKeyboardViewport({ innerHeight: 850, baseHeight: 850, keyboardHeight: 0 }), {
    viewportHeight: 850,
    extraInset: 0,
    open: false,
  })

  // iOS (resize: "none"): window.innerHeight stays 850 -> subtract full keyboardHeight
  assert.deepEqual(computeNativeKeyboardViewport({ innerHeight: 850, baseHeight: 850, keyboardHeight: 320 }), {
    viewportHeight: 530,
    extraInset: 320,
    open: true,
  })

  // Android after OS/resizeOnFullScreen shrinks WebView from 850 -> 530: MUST NOT subtract 320 again!
  assert.deepEqual(computeNativeKeyboardViewport({ innerHeight: 530, baseHeight: 850, keyboardHeight: 320 }), {
    viewportHeight: 530,
    extraInset: 0,
    open: true,
  })

  // Android 15 edge-to-edge (gesture bar included in imeHeight 320 while innerHeight shrunk by 296 -> 554): 0px gap!
  assert.deepEqual(computeNativeKeyboardViewport({ innerHeight: 554, baseHeight: 850, keyboardHeight: 320 }), {
    viewportHeight: 554,
    extraInset: 0,
    open: true,
  })
})

test('Bug #5 & #3: PhoneChatList distinguishes agents on different devices in rail, session rows, search, and renders error banner cleanly', async () => {
  const pp = await loadTs<typeof import('../src/features/chat/phoneProjects.ts')>('../src/features/chat/phoneProjects.ts')

  const devices = [
    { id: 'dev_mac', name: 'my-mac' },
    { id: 'dev_srv', name: 'aliyun-server' },
  ]
  const agents = [
    { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super' as const, deviceId: null, state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '*' as const, write: '*' as const } },
    { id: 'dev_srv:claude', name: 'Claude Code', role: 'CLI', kind: 'cli' as const, deviceId: 'dev_srv', deviceName: 'aliyun-server', state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '*' as const, write: '*' as const } },
    { id: 'dev_mac:claude', name: 'Claude Code', role: 'CLI', kind: 'cli' as const, deviceId: 'dev_mac', deviceName: 'my-mac', state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '*' as const, write: '*' as const } },
    { id: 'dev_srv:codex', name: 'Codex', role: 'CLI', kind: 'cli' as const, deviceId: 'dev_srv', deviceName: 'aliyun-server', state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '*' as const, write: '*' as const } },
    { id: 'dev_mac:codex', name: 'Codex', role: 'CLI', kind: 'cli' as const, deviceId: 'dev_mac', deviceName: 'my-mac', state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '*' as const, write: '*' as const } },
  ]
  const sessions = [
    { id: 's_mac', agentId: 'dev_mac:claude', title: '打个招呼', state: 'idle' as const, startedBy: 'you' as const, writes: true, lastAt: '2026-11-30T10:00:00Z' },
    { id: 's_srv', agentId: 'dev_srv:codex', title: '打个招呼', state: 'idle' as const, startedBy: 'you' as const, writes: true, lastAt: '2026-11-30T09:00:00Z' },
  ]

  assert.equal(pp.agentDeviceLabel(agents[0]!, devices), '')
  assert.equal(pp.agentDeviceLabel(agents[2]!, devices), 'my-mac')
  assert.equal(pp.agentDeviceLabel(agents[1]!, devices), 'aliyun-server')

  // Grouping in rail keeps same-device agents adjacent
  const sorted = pp.sortPhoneRailAgents(agents)
  assert.equal(sorted[0]?.kind, 'super')
  assert.deepEqual(sorted.slice(1).map((a) => a.deviceId), ['dev_srv', 'dev_srv', 'dev_mac', 'dev_mac'])

  // Searching by device name matches standalone sessions on that device
  const filtered = pp.computePhoneChatListModel({
    projects: [],
    sessions,
    agents,
    devices,
    filter: 'all',
    query: 'my-mac',
    previews: {},
    translateTitle: (s) => s,
  })
  assert.deepEqual(filtered.standaloneRows.map((s) => s.id), ['s_mac'])

  // SSR render verifies device labels on top rail, standalone rows, and network error banner
  const ui = await loadInlineTsx<{ render: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { PhoneChatList } from './src/pages/chat/PhoneChat.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const agents = ${JSON.stringify(agents)}
    const sessions = ${JSON.stringify(sessions)}

    export function render() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <PhoneChatList
              agents={agents as never}
              allAgents={agents as never}
              sessions={sessions as never}
              unread={{}}
              previews={{ s_mac: '你好', s_srv: 'OK' }}
              liveOn={true}
              online={false}
              sessionsError="中枢响应超时"
              onRetrySessions={() => {}}
              onPick={() => {}}
              onPickAgent={() => {}}
              onAddBot={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)

  const html = ui.render()
  assert.ok(html.includes('class="ph-agent-device">my-mac</span>'), 'rail shows device name under Mac agents')
  assert.ok(html.includes('class="ph-agent-device">aliyun-server</span>'), 'rail shows device name under Server agents')
  assert.ok(html.includes('class="ph-session-meta">Claude Code · my-mac</span>'), 'session row shows agent + Mac device')
  assert.ok(html.includes('class="ph-session-meta">Codex · aliyun-server</span>'), 'session row shows agent + Server device')
  assert.ok(html.includes('class="ph-list-conn"') && html.includes('中枢响应超时'), 'list shows inline network error banner with retry')
})

test('MobileOnboarding: single style bar on connect screen only & inherits desktop/server daily digest when server already initialized', async () => {
  const src = readFileSync(resolve(webDir, 'src/pages/settings/MobileOnboarding.tsx'), 'utf8')
  const onbSrc = readFileSync(resolve(webDir, 'src/pages/settings/Onboarding.tsx'), 'utf8')
  const zhSettings = readFileSync(resolve(webDir, 'src/i18n/zh/settings.ts'), 'utf8')
  const enSettings = readFileSync(resolve(webDir, 'src/i18n/en/settings.ts'), 'utf8')

  const { shouldSkipMobileDailySetup } = await loadInlineTsx<{
    shouldSkipMobileDailySetup: (checked: { documents: number; devices: number }) => boolean
  }>(`
    export { shouldSkipMobileDailySetup } from './src/pages/settings/MobileOnboarding.tsx'
  `)

  assert.equal(shouldSkipMobileDailySetup({ documents: 0, devices: 1 }), false, 'virgin server still offers initial daily setup')
  assert.equal(shouldSkipMobileDailySetup({ documents: 1, devices: 1 }), true, 'existing workspace skips duplicate mobile daily setup')
  assert.equal(shouldSkipMobileDailySetup({ documents: 8, devices: 2 }), true, 'desktop-configured server skips duplicate mobile daily setup')

  // `.mobile-look-bar` must be strictly inside the `stage === 'connect'` branch (never repeated after connecting)
  const connectIdx = src.indexOf("stage === 'connect' ?")
  const lookBarIdx = src.indexOf('className="mobile-look-bar"')
  const secondLookBarIdx = src.indexOf('className="mobile-look-bar"', lookBarIdx + 1)
  const elseIdx = src.indexOf(') : (', connectIdx)
  assert.ok(connectIdx > 0 && lookBarIdx > connectIdx && lookBarIdx < elseIdx, 'mobile-look-bar must render inside stage === connect only')
  assert.equal(secondLookBarIdx, -1, 'mobile-look-bar must appear only once in MobileOnboarding')

  // Desktop/web Onboarding must also avoid clobbering existing server daily digest when untouched
  assert.ok(
    onbSrc.includes('if (checked.documents === 0 || dailyTouchedRef.current) await saveDailySchedule(checked.hub)'),
    'Onboarding.finish must not overwrite existing server daily digest unless touched',
  )
  assert.ok(zhSettings.includes('"mobileSetup.connectedSynced"'), 'zh settings i18n defines mobileSetup.connectedSynced')
  assert.ok(enSettings.includes('"mobileSetup.connectedSynced"'), 'en settings i18n defines mobileSetup.connectedSynced')
})
