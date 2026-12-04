import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const CACHE_ROOT = join(webDir, 'node_modules', '.cache', 'phase2-web-core-test')
const EXTERNAL_PKGS = ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'esbuild', 'qrcode']

function ensureBaseShims(): void {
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
    g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  }
  if (!g.navigator) {
    Object.defineProperty(g, 'navigator', {
      value: { language: 'zh-CN', languages: ['zh-CN'], onLine: true, userAgent: 'Mozilla/5.0' },
      configurable: true,
    })
  }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage,
      matchMedia: g.matchMedia,
      navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/', href: 'https://app.example.com/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    }
  }
  if (!g.document) {
    g.document = {
      body: {},
      documentElement: { dataset: {}, lang: 'zh-CN', style: { setProperty: () => {}, removeProperty: () => {} } },
      activeElement: null,
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
    }
  }
}
ensureBaseShims()

function makeTestPlugin(): Plugin {
  return {
    name: 'phase2-web-core-shims',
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
        const namespaces = [
          'browser', 'calendar', 'chat', 'common', 'console', 'docs',
          'firstRun', 'inbox', 'live', 'mcp', 'onboarding', 'projects',
          'settings', 'sources', 'today', 'todoLaunch', 'workbench',
        ]
        const buildDictBlock = (lang: 'zh' | 'en', varName: string) =>
          namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
          + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
          + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
          + `\n}`
        src = buildDictBlock('zh', 'zhFiles') + '\n' + buildDictBlock('en', 'enFiles') + '\n' + src
        src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// zhFiles inlined')
        src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// enFiles inlined')
        return { contents: src, loader: 'tsx' }
      })
      b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]pagePreload\.ts$/ }, () => ({
        contents: 'export function loadPage(){return ()=>null} export function prefetchPage(){} export function preloadAllPages(){}',
        loader: 'ts',
      }))
    },
  }
}

async function bundleInline<T = Record<string, any>>(contents: string, loader: 'ts' | 'tsx' = 'ts'): Promise<T> {
  mkdirSync(CACHE_ROOT, { recursive: true })
  const dir = mkdtempSync(join(CACHE_ROOT, 'mod-'))
  const out = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webDir, loader, sourcefile: `phase2-inline.${loader}` },
      outfile: out,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      external: EXTERNAL_PKGS,
      logLevel: 'silent',
      plugins: [makeTestPlugin()],
      define: { 'import.meta.env': '{}' },
    })
    return (await import(pathToFileURL(out).href)) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function buildZip(
  entries: Array<{ name: string; data: Buffer | string; method?: 0 | 8; flags?: number; uncompSizeOverride?: number }>,
  opts: { entryCountOverride?: number } = {},
): Uint8Array {
  const localChunks: Buffer[] = []
  const cdChunks: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const raw = typeof e.data === 'string' ? Buffer.from(e.data, 'utf8') : e.data
    const method = e.method ?? 0
    const comp = method === 8 ? deflateRawSync(raw) : raw
    const flags = e.flags ?? 0x0800
    const uncompSize = e.uncompSizeOverride ?? raw.length

    const lh = Buffer.alloc(30 + nameBuf.length)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(flags, 6)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt32LE(comp.length, 18)
    lh.writeUInt32LE(uncompSize, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(lh, 30)
    localChunks.push(lh, comp)

    const cd = Buffer.alloc(46 + nameBuf.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(comp.length, 20)
    cd.writeUInt32LE(uncompSize, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    nameBuf.copy(cd, 46)
    cdChunks.push(cd)

    offset += lh.length + comp.length
  }
  const cdBuf = Buffer.concat(cdChunks)
  const count = opts.entryCountOverride ?? entries.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(count, 8)
  eocd.writeUInt16LE(count, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...localChunks, cdBuf, eocd]))
}

/* ============================================================================
 * 1. CT-13 [store]: in-flight lock/state for stopAgent, stopSession, stopAll
 * ========================================================================== */

test('CT-13 [store]: createStopFlightController deduplicates concurrent stops and releases on settle/error', async () => {
  const mod = await bundleInline<{
    createStopFlightController: typeof import('../src/lib/store.tsx').createStopFlightController
  }>(`export { createStopFlightController } from './src/lib/store.tsx'`, 'tsx')

  const snaps: Array<{ agents: string[]; sessions: string[]; all: boolean }> = []
  const ctrl = mod.createStopFlightController((s) => {
    snaps.push({ agents: [...s.stoppingAgentIds], sessions: [...s.stoppingSessionIds], all: s.stoppingAll })
  })

  let resolveA1!: () => void
  let a1Calls = 0
  const p1 = ctrl.runAgent('dev1:claude', () => new Promise<void>((r) => { a1Calls++; resolveA1 = r }))
  assert.ok(p1, 'first stopAgent must start')
  assert.equal(ctrl.snapshot().stoppingAgentIds.has('dev1:claude'), true)
  // Duplicate concurrent click for same agent must be ignored
  const p1Dup = ctrl.runAgent('dev1:claude', async () => { a1Calls++ })
  assert.equal(p1Dup, null)
  assert.equal(a1Calls, 1)

  // Independent agent runs concurrently without blocking
  let a2Calls = 0
  const p2 = ctrl.runAgent('dev1:codex', async () => { a2Calls++; throw new Error('network') })
  assert.ok(p2)
  await assert.rejects(p2, /network/)
  assert.equal(a2Calls, 1)
  assert.equal(ctrl.snapshot().stoppingAgentIds.has('dev1:codex'), false, 'failed stopAgent must release lock')
  assert.equal(ctrl.snapshot().stoppingAgentIds.has('dev1:claude'), true)

  resolveA1()
  await p1
  assert.equal(ctrl.snapshot().stoppingAgentIds.has('dev1:claude'), false)

  // Session lock
  let resolveS1!: () => void
  let s1Calls = 0
  const ps1 = ctrl.runSession('ses_1', () => new Promise<void>((r) => { s1Calls++; resolveS1 = r }))
  assert.ok(ps1)
  assert.equal(ctrl.snapshot().stoppingSessionIds.has('ses_1'), true)
  assert.equal(ctrl.runSession('ses_1', async () => { s1Calls++ }), null)
  resolveS1()
  await ps1
  assert.equal(s1Calls, 1)
  assert.equal(ctrl.snapshot().stoppingSessionIds.has('ses_1'), false)

  // stopAll lock suppresses duplicate stopAll and individual stops while in flight
  let resolveAll!: () => void
  let allCalls = 0
  const pAll = ctrl.runAll(() => new Promise<void>((r) => { allCalls++; resolveAll = r }))
  assert.ok(pAll)
  assert.equal(ctrl.snapshot().stoppingAll, true)
  assert.equal(ctrl.runAll(async () => { allCalls++ }), null)
  assert.equal(ctrl.runAgent('dev1:claude', async () => { a1Calls++ }), null)
  assert.equal(ctrl.runSession('ses_1', async () => { s1Calls++ }), null)
  resolveAll()
  await pAll
  assert.equal(allCalls, 1)
  assert.equal(ctrl.snapshot().stoppingAll, false)
  assert.ok(snaps.length >= 6)

  // Verify StoreContextValue contract in store.tsx
  const storeSrc = readFileSync(resolve(webDir, 'src/lib/store.tsx'), 'utf8')
  assert.match(storeSrc, /stoppingAgentIds:\s*ReadonlySet<string>/)
  assert.match(storeSrc, /stoppingSessionIds:\s*ReadonlySet<string>/)
  assert.match(storeSrc, /stoppingAll:\s*boolean/)
})

/* ============================================================================
 * 2. CUX-01: clock.ts never mutates shared DEMO_NOW
 * ========================================================================== */

test('CUX-01: clock.ts currentTime() and ymd() return fresh copies without mutating DEMO_NOW', async () => {
  const mod = await bundleInline<{
    currentTime: () => Date
    NOW: Date
    ymd: (offset: number) => string
    DEMO_NOW: Date
    clearHub: () => void
  }>(`
    export { currentTime, NOW, ymd } from './src/lib/clock.ts'
    export { NOW as DEMO_NOW } from './src/data/mock.ts'
    export { clearHub } from './src/lib/api/hub.ts'
  `)

  mod.clearHub()
  const initialMs = mod.DEMO_NOW.getTime()
  const day0 = mod.ymd(0)
  const dayMinus7 = mod.ymd(-7)
  const dayPlus3 = mod.ymd(3)

  assert.notEqual(dayMinus7, day0)
  assert.notEqual(dayPlus3, day0)
  assert.equal(mod.ymd(0), day0, 'repeated ymd(0) must stay stable after non-zero offsets')
  assert.equal(mod.DEMO_NOW.getTime(), initialMs, 'DEMO_NOW singleton must never be mutated')

  const copy = mod.currentTime()
  assert.notEqual(copy, mod.DEMO_NOW, 'currentTime() must return a fresh Date instance')
  copy.setFullYear(1999)
  assert.equal(mod.DEMO_NOW.getTime(), initialMs, 'mutating returned Date must not mutate DEMO_NOW')
  assert.equal(mod.NOW.getTime(), initialMs)
})

/* ============================================================================
 * 3. CUX-03: unified native deep-link consumption in StoreProvider only
 * ========================================================================== */

test('CUX-03: StoreProvider is the single native deep-link consumer and dispatches both widget and connect URLs', async () => {
  const mod = await bundleInline<{
    dispatchIncomingDeepLink: typeof import('../src/lib/store.tsx').dispatchIncomingDeepLink
  }>(`export { dispatchIncomingDeepLink } from './src/lib/store.tsx'`, 'tsx')

  let hash = '#/today'
  const widgetResult = mod.dispatchIncomingDeepLink('anywhereai://open?page=docs&param=projects%2Falpha', {
    currentHref: 'https://app.example.com/#/today',
    currentHash: hash,
    onboardingDone: true,
    setHash: (h) => { hash = h },
  })
  assert.equal(widgetResult, 'widget')
  assert.equal(hash, '#/docs/projects/alpha')

  let receivedCode = ''
  let replacedUrl = ''
  const connectResult = mod.dispatchIncomingDeepLink('anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=ABCD-1234', {
    currentHref: 'https://app.example.com/?connect=old#/today',
    currentHash: '#/today',
    onboardingDone: true,
    setHash: (h) => { hash = h },
    replaceUrl: (u) => { replacedUrl = u },
    onConnectCode: (c) => { receivedCode = c },
  })
  assert.equal(connectResult, 'connect')
  assert.equal(receivedCode, 'anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=ABCD-1234')
  assert.equal(replacedUrl, '/#/today')
  assert.equal(hash, '#/settings/server')

  // Verify App.tsx has no duplicate cold-start consumeNativeDeepLink / onNativeDeepLink listener
  const appSrc = readFileSync(resolve(webDir, 'src/App.tsx'), 'utf8')
  assert.doesNotMatch(appSrc, /consumeNativeDeepLink\s*\(/, 'App.tsx must not double-consume cold-start deep links')
  assert.doesNotMatch(appSrc, /onNativeDeepLink\s*\(/, 'App.tsx must not register a duplicate onNativeDeepLink listener')
  assert.match(appSrc, /subscribePendingConnectCode/, 'App.tsx should react via subscribePendingConnectCode')
})

/* ============================================================================
 * 4. DVS-2.1: docSync.updateHeldDraft + docSync.move awaiting in-flight chains
 * ========================================================================== */

test('DVS-2.1: updateHeldDraft keeps dismissed conflict edits in local draft without commit; move() awaits in-flight chains', async () => {
  const mod = await bundleInline<{
    docSync: typeof import('../src/features/live/docSync.ts').docSync
    setHub: typeof import('../src/lib/api/hub.ts').setHub
    clearHub: typeof import('../src/lib/api/hub.ts').clearHub
  }>(`
    export { docSync } from './src/features/live/docSync.ts'
    export { setHub, clearHub } from './src/lib/api/hub.ts'
  `)

  const origFetch = globalThis.fetch
  const local = new Map<string, string>()
  const eventLog: string[] = []
  let commitCalls = 0
  let releasePush!: () => void
  let hubBody = 'server-v2'
  let hubRev = 2

  try {
    mod.setHub({ url: 'http://hub.local', token: 'tok_dvs21' })
    mod.docSync.reset()
    mod.docSync.attach({
      putLocal: (p, b) => { if (b === undefined) local.delete(p); else local.set(p, b) },
      bodyOf: (p) => local.get(p),
      paths: () => [...local.keys()],
      lang: () => 'en',
      toast: () => {},
      t: (k) => k,
    })

    // Mock fetch: /docs/commit (can block for move test), /docs/move, /docs/sync
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const jsonRes = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

      if (url.endsWith('/api/v1/docs/commit')) {
        commitCalls++
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { writes?: Array<{ path: string; body: string | null }> }
        const w = parsed.writes?.[0]
        if (w?.path === 'folder/a') {
          eventLog.push('push:start:folder/a')
          await new Promise<void>((r) => { releasePush = r })
          eventLog.push('push:done:folder/a')
          return jsonRes({ ok: true, changesetId: 'cs_1', revisions: [{ path: w.path, revision: 3 }] })
        }
        if (w?.path === 'notes/conflict') {
          hubBody = String(w.body ?? '')
          hubRev = 3
          return jsonRes({ ok: true, changesetId: 'cs_2', revisions: [{ path: w.path, revision: hubRev }] })
        }
      }
      if (url.endsWith('/api/v1/docs/move')) {
        eventLog.push('move:start')
        return jsonRes({ ok: true, moved: [{ from: 'folder/a', to: 'dest/a' }], movedFolders: [], updatedLinks: [], folders: ['dest'] })
      }
      if (url.endsWith('/api/v1/docs/sync')) {
        return jsonRes({
          asOfSeq: 5,
          docs: [{ path: 'notes/conflict', body: hubBody, revision: hubRev }],
          folders: [],
          redirects: {},
        })
      }
      return jsonRes({ ok: true })
    }) as typeof fetch

    // Part A: holdConflict -> dismiss -> updateHeldDraft (must NOT commit) -> reopenConflicts -> upload
    mod.docSync.holdConflict('notes/conflict', 'mine-v1', 'server-v2')
    assert.equal(local.get('notes/conflict'), 'mine-v1')
    assert.equal(mod.docSync.state.conflicts?.length, 1)
    mod.docSync.dismissConflicts()
    assert.equal(mod.docSync.state.conflicts, null)
    assert.equal(mod.docSync.state.unsyncedConflicts.includes('notes/conflict'), true)

    mod.docSync.updateHeldDraft('notes/conflict', 'mine-v2-after-dismiss')
    assert.equal(local.get('notes/conflict'), 'mine-v2-after-dismiss')
    assert.equal(commitCalls, 0, 'updateHeldDraft must NOT trigger a hub commit')

    await mod.docSync.reopenConflicts()
    assert.equal(mod.docSync.state.conflicts?.some((c) => c.path === 'notes/conflict'), true)
    assert.equal(local.get('notes/conflict'), 'mine-v2-after-dismiss', 'hydrate/reopen must preserve updated local draft')

    await mod.docSync.resolveConflicts({ 'notes/conflict': 'upload' })
    assert.equal(hubBody, 'mine-v2-after-dismiss', 'resolving with upload must send the post-dismiss draft')

    // Part B: docSync.move('folder', 'dest') must wait for in-flight push on 'folder/a'
    local.set('folder/a', 'new text')
    mod.docSync.push('folder/a', 'new text')
    // Yield once so doCommit enters fetch and sets releasePush
    await new Promise((r) => setTimeout(r, 10))
    const movePromise = mod.docSync.move('folder', 'dest', 'folder')
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(eventLog, ['push:start:folder/a'], 'move() must NOT send HTTP move while folder/* push is in flight')
    releasePush()
    const moveRes = await movePromise
    assert.equal(moveRes.ok, true)
    assert.deepEqual(eventLog, ['push:start:folder/a', 'push:done:folder/a', 'move:start'])

    // Verify LiveDoc.tsx calls docSync.updateHeldDraft while holding conflict
    const liveDocSrc = readFileSync(resolve(webDir, 'src/pages/docs/LiveDoc.tsx'), 'utf8')
    assert.match(liveDocSrc, /docSync\.updateHeldDraft\(pathRef\.current,\s*next\)/)
  } finally {
    mod.docSync.reset()
    mod.clearHub()
    globalThis.fetch = origFetch
  }
})

/* ============================================================================
 * 5. DVS-2.2: zipReader streaming decompression limits & unified root strip
 * ========================================================================== */

test('DVS-2.2: zipReader enforces 25 MiB / 5000 entries / 64 MiB / 100:1 ratio limits and unifies stripSingleObsidianRoot', async () => {
  const ZIP = await bundleInline<typeof import('../src/lib/zipReader.ts')>(`
    export * from './src/lib/zipReader.ts'
  `)

  assert.equal(ZIP.MAX_ZIP_ARCHIVE_BYTES, 25 * 1024 * 1024)
  assert.equal(ZIP.MAX_ZIP_ENTRIES, 5_000)
  assert.equal(ZIP.MAX_ZIP_UNCOMPRESSED_BYTES, 64 * 1024 * 1024)
  assert.equal(ZIP.MAX_ZIP_BOMB_RATIO, 100)

  // 1) Archive size limit
  const smallZip = buildZip([{ name: 'a.md', data: 'hello' }])
  await assert.rejects(
    ZIP.parseZip(smallZip, { maxArchiveBytes: 24 }),
    (e: unknown) => e instanceof ZIP.ZipError && e.code === 'E_ZIP_LIMIT',
  )

  // 2) Entry count limit (>5000)
  const manyEntriesZip = buildZip([{ name: 'a.md', data: 'x' }], { entryCountOverride: 5_001 })
  await assert.rejects(
    ZIP.parseZip(manyEntriesZip),
    (e: unknown) => e instanceof ZIP.ZipError && e.code === 'E_ZIP_LIMIT',
  )

  // 3) Compression ratio zip bomb (>100:1 on >256 KiB deflated zeroes)
  const bombPayload = Buffer.alloc(400 * 1024, 0x41) // compresses to ~450 bytes (~900:1 ratio)
  const bombZip = buildZip([{ name: 'bomb.md', data: bombPayload, method: 8 }])
  await assert.rejects(
    ZIP.parseZip(bombZip),
    (e: unknown) => e instanceof ZIP.ZipError && e.code === 'E_ZIP_LIMIT',
  )

  // 4) Forged header uncompSize=0 streaming budget breach: reader.cancel() stops inflation on breach
  const forgedStreamBomb = buildZip([{ name: 'forged.md', data: bombPayload, method: 8, uncompSizeOverride: 0 }])
  await assert.rejects(
    ZIP.parseZip(forgedStreamBomb, { maxUncompressedBytes: 32 * 1024, maxCompressionRatio: 0 }),
    (e: unknown) => e instanceof ZIP.ZipError && e.code === 'E_ZIP_LIMIT',
  )

  // 5) Unified stripSingleObsidianRoot (no .obsidian required; ignores __MACOSX & .DS_Store; keeps canonical roots)
  assert.equal(
    ZIP.stripSingleObsidianRoot([
      'MyNotes/guide.md',
      'MyNotes/sub/a.md',
      '__MACOSX/MyNotes/._guide.md',
      '.DS_Store',
    ]),
    'MyNotes',
    'single non-canonical wrapper root must be stripped even without .obsidian/',
  )
  assert.equal(
    ZIP.stripSingleObsidianRoot(['projects/a.md', 'projects/b.md']),
    null,
    'canonical root `projects` must NOT be stripped',
  )
  assert.equal(
    ZIP.stripSingleObsidianRoot(['daily/2026-12-01.md', 'notes/x.md']),
    null,
    'multiple roots must NOT be stripped',
  )

  // End-to-end readZipVault without .obsidian/
  const plainVaultZip = buildZip([
    { name: 'ExportedNotes/notes/hello.md', data: '# Hello', method: 8 },
    { name: '__MACOSX/ExportedNotes/._hello.md', data: 'junk', method: 0 },
  ])
  const parsed = await ZIP.readZipVault(plainVaultZip)
  assert.deepEqual(parsed.textFiles.map((f) => f.path), ['notes/hello.md'])
})

/* ============================================================================
 * 6. CUX-04: scheduleReminders ID isolation + extra.hash + Shell quiet-hours filter
 * ========================================================================== */

test('CUX-04: scheduleReminders cancels only 1000..1059, writes validated extra.hash, and Shell filters via shouldSilenceInQuietHours', async () => {
  const mod = await bundleInline<{
    scheduleReminders: typeof import('../src/lib/native.ts').scheduleReminders
    buildScheduledReminders: typeof import('../src/shell/Shell.tsx').buildScheduledReminders
  }>(`
    export { scheduleReminders } from './src/lib/native.ts'
    export { buildScheduledReminders } from './src/shell/Shell.tsx'
  `, 'tsx')

  const origWin = globalThis.window
  const cancelledIds: number[] = []
  const scheduled: Array<{ id: number; title: string; extra?: { hash?: string } }> = []
  try {
    ;(globalThis as unknown as { window: unknown }).window = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          LocalNotifications: {
            checkPermissions: async () => ({ display: 'granted' }),
            getPending: async () => ({
              notifications: [
                { id: 1000 },
                { id: 1059 },
                { id: 1060 },          // outside reminder band
                { id: 150_123 },       // notifyNow() ID -> must NOT be cancelled
              ],
            }),
            cancel: async (arg: { notifications: Array<{ id: number }> }) => {
              cancelledIds.push(...arg.notifications.map((n) => n.id))
            },
            schedule: async (arg: { notifications: Array<{ id: number; title: string; extra?: { hash?: string } }> }) => {
              scheduled.push(...arg.notifications)
            },
          },
        },
      },
    }

    const future = new Date(Date.now() + 60_000)
    const count = await mod.scheduleReminders([
      { id: 'r1', at: future, title: 'Valid', hash: '#/calendar' },
      { id: 'r2', at: new Date(future.getTime() + 1000), title: 'BadHash', hash: '#//evil.com/phish' },
      { id: 'r3', at: new Date(future.getTime() + 2000), title: 'Chat', hash: '#/chat/ses_123' },
    ])
    assert.equal(count, 3)
    assert.deepEqual(cancelledIds, [1000, 1059], 'must only cancel reminder band 1000..1059, never notifyNow IDs')
    assert.deepEqual(scheduled[0]?.extra, { hash: '#/calendar' })
    assert.equal(scheduled[1]?.extra, undefined, 'unsafe hash must be stripped')
    assert.deepEqual(scheduled[2]?.extra, { hash: '#/chat/ses_123' })
  } finally {
    ;(globalThis as unknown as { window: unknown }).window = origWin
  }

  // Test Shell.tsx buildScheduledReminders quiet-hours filtering & hash assignment
  const nowMs = Date.parse('2026-12-04T00:00:00Z')
  const quietCfg = {
    enabled: true,
    start: '22:00',
    end: '08:00',
    timezone: 'UTC',
    categories: { reports: true, proactive: true, approval: false, urgent: false },
  }
  const rem = mod.buildScheduledReminders({
    events: [
      { id: 'ev_quiet', title: 'Midnight call', start: '2026-12-04T23:30:00Z' }, // 23:15 UTC -> inside quiet hours
      { id: 'ev_day', title: 'Standup', start: '2026-12-04T10:00:00Z' },         // 09:45 UTC -> outside quiet hours
    ],
    todos: [],
    serverReminders: [
      { id: 'sr_quiet', title: 'Late ping', dueAt: Date.parse('2026-12-04T02:00:00Z'), sessionId: 'ses_1' },
      { id: 'sr_day', title: 'Noon ping', dueAt: Date.parse('2026-12-04T12:00:00Z'), sessionId: 'ses_2' },
    ],
    nowMs,
    quietCfg,
    labels: { soon: 'soon', due: 'due' },
  })
  assert.deepEqual(rem.map((r) => [r.id, r.hash]), [
    ['ev_day', '#/calendar'],
    ['sr_day', '#/chat/ses_2'],
  ])
})

/* ============================================================================
 * 7. CUX-05: webPush native shell checks, Notification check, VAPID rotation
 * ========================================================================== */

test('CUX-05: webPush blocks aaDevice/aaShell, avoids Notification-in-window false positive, and resubscribes on VAPID key rotation', async () => {
  const mod = await bundleInline<{
    isWebPushSupported: typeof import('../src/lib/webPush.ts').isWebPushSupported
    isIosSafariInstallRequired: typeof import('../src/lib/webPush.ts').isIosSafariInstallRequired
    subscribeWebPush: typeof import('../src/lib/webPush.ts').subscribeWebPush
    urlBase64ToUint8Array: typeof import('../src/lib/webPush.ts').urlBase64ToUint8Array
    setHub: typeof import('../src/lib/api/hub.ts').setHub
    clearHub: typeof import('../src/lib/api/hub.ts').clearHub
  }>(`
    export { isWebPushSupported, isIosSafariInstallRequired, subscribeWebPush, urlBase64ToUint8Array } from './src/lib/webPush.ts'
    export { setHub, clearHub } from './src/lib/api/hub.ts'
  `)

  const origWin = globalThis.window
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const origNotifDesc = Object.getOwnPropertyDescriptor(globalThis, 'Notification')
  const origFetch = globalThis.fetch
  try {
    const setNav = (nav: unknown) => Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true })
    setNav({ serviceWorker: {}, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' })

    // aaDevice & aaShell must disable Web Push & iOS install guide
    ;(globalThis as unknown as { window: unknown }).window = { aaDevice: {}, PushManager: function () {}, Notification: {} }
    assert.equal(mod.isWebPushSupported(), false, 'aaDevice shell must disable Web Push')
    assert.equal(mod.isIosSafariInstallRequired(), false, 'aaDevice shell must suppress iOS install prompt')

    ;(globalThis as unknown as { window: unknown }).window = { aaShell: {}, PushManager: function () {}, Notification: {} }
    assert.equal(mod.isWebPushSupported(), false, 'aaShell must disable Web Push')
    assert.equal(mod.isIosSafariInstallRequired(), false, 'aaShell must suppress iOS install prompt')

    // window.Notification = undefined (key exists, value undefined) must return false
    delete (globalThis as Record<string, unknown>).Notification
    ;(globalThis as unknown as { window: unknown }).window = { PushManager: function () {}, Notification: undefined }
    assert.equal(mod.isWebPushSupported(), false, 'Notification: undefined on window must not pass support check')

    // VAPID key rotation check in subscribeWebPush()
    const oldVapid = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U'
    const newVapid = 'BOz9a8t3j2k4l5m6n7o8p9q0r1s2t3u4v5w6x7y8z9A0B1C2D3E4F5G6H7I8J9K0L1M2N3O4P5Q6R7S8T9U0V1W'
    let unsubscribed = 0
    let subscribedKeys: Uint8Array[] = []
    const makeSub = (endpoint: string, keyB64: string) => ({
      endpoint,
      options: { userVisibleOnly: true, applicationServerKey: mod.urlBase64ToUint8Array(keyB64).buffer },
      getKey: (k: string) => new Uint8Array(k === 'p256dh' ? [1, 2, 3, 4] : [5, 6, 7, 8]).buffer,
      unsubscribe: async () => { unsubscribed++; return true },
    })

    let currentSub = makeSub('https://push.example.com/old', oldVapid)
    const reg = {
      pushManager: {
        getSubscription: async () => currentSub,
        subscribe: async (opts: { applicationServerKey: Uint8Array }) => {
          subscribedKeys.push(opts.applicationServerKey)
          currentSub = makeSub('https://push.example.com/new', newVapid)
          return currentSub
        },
      },
    }
    const NotifStub = { permission: 'granted', requestPermission: async () => 'granted' }
    Object.defineProperty(globalThis, 'Notification', { value: NotifStub, configurable: true })
    ;(globalThis as unknown as { window: unknown }).window = {
      PushManager: function () {},
      Notification: NotifStub,
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    setNav({
      userAgent: 'Mozilla/5.0 (Macintosh) Chrome/130.0',
      serviceWorker: {
        register: async () => reg,
        ready: Promise.resolve(reg),
      },
    })

    let activeServerVapid = oldVapid
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/api/v1/push/vapid-public-key')) {
        return new Response(JSON.stringify({ publicKey: activeServerVapid }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        subscription: { id: 'sub_1', endpointOrigin: 'https://push.example.com', endpointHash: 'h1', label: 'Mac', enabled: true, kinds: {}, quietOverride: null, lastPushedAt: null, lastError: null, failureCount: 0, createdAt: 1 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    mod.setHub({ url: 'http://hub.local', token: 'tok_push' })

    // 1) Same VAPID key -> reuses existing subscription without unsubscribing
    await mod.subscribeWebPush()
    assert.equal(unsubscribed, 0)
    assert.equal(subscribedKeys.length, 0)

    // 2) Rotated VAPID key -> unsubscribes old sub and resubscribes with new key
    activeServerVapid = newVapid
    await mod.subscribeWebPush()
    assert.equal(unsubscribed, 1, 'must unsubscribe stale subscription when Hub VAPID key rotated')
    assert.equal(subscribedKeys.length, 1, 'must subscribe with rotated applicationServerKey')
  } finally {
    mod.clearHub()
    globalThis.fetch = origFetch
    ;(globalThis as unknown as { window: unknown }).window = origWin
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc)
    if (origNotifDesc) Object.defineProperty(globalThis, 'Notification', origNotifDesc)
    else delete (globalThis as Record<string, unknown>).Notification
  }
})

/* ============================================================================
 * 8. CUX-08: setStatusBarDark(dark, color?) + no hardcoded theme-color in store.tsx
 * ========================================================================== */

test('CUX-08: setStatusBarDark passes computed palette hex on Android and store.tsx has no duplicate hardcoded theme-color writes', async () => {
  const mod = await bundleInline<{
    setStatusBarDark: typeof import('../src/lib/native.ts').setStatusBarDark
    readThemeChromeColor: typeof import('../src/lib/native.ts').readThemeChromeColor
  }>(`export { setStatusBarDark, readThemeChromeColor } from './src/lib/native.ts'`)

  const origWin = globalThis.window
  const origDoc = globalThis.document
  const bgCalls: Array<{ color: string }> = []
  const styleCalls: Array<{ style: string }> = []
  let cssBg = '#eae6e0'
  let cssSurface = '#070606'
  try {
    ;(globalThis as unknown as { document: unknown }).document = { documentElement: {} }
    ;(globalThis as unknown as { window: unknown }).window = {
      matchMedia: (q: string) => ({ matches: q.includes('719px') }),
      getComputedStyle: () => ({
        getPropertyValue: (name: string) => (name === '--bg' ? cssBg : name === '--surface' ? cssSurface : ''),
      }),
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          StatusBar: {
            setStyle: (o: { style: string }) => { styleCalls.push(o) },
            setBackgroundColor: (o: { color: string }) => { bgCalls.push(o) },
          },
        },
      },
    }

    // Explicit hex across palettes (e.g. terracotta light, sage dark, rgb conversion)
    mod.setStatusBarDark(false, '#eae6e0')
    mod.setStatusBarDark(true, '#060807')
    mod.setStatusBarDark(false, 'rgb(229, 233, 240)')
    // Computed fallback when omitted or invalid
    cssBg = '#e8e6f0'
    cssSurface = '#070709'
    mod.setStatusBarDark(false)
    mod.setStatusBarDark(true, 'not-a-color')

    assert.deepEqual(bgCalls.map((c) => c.color), [
      '#eae6e0',
      '#060807',
      '#e5e9f0',
      '#e8e6f0',
      '#070709',
    ])
    assert.deepEqual(styleCalls.map((s) => s.style), ['LIGHT', 'DARK', 'LIGHT', 'LIGHT', 'DARK'])
  } finally {
    ;(globalThis as unknown as { window: unknown }).window = origWin
    ;(globalThis as unknown as { document: unknown }).document = origDoc
  }

  // Verify store.tsx no longer writes hardcoded meta[name="theme-color"]
  const storeSrc = readFileSync(resolve(webDir, 'src/lib/store.tsx'), 'utf8')
  assert.doesNotMatch(storeSrc, /meta\[name="theme-color"\]/, 'store.tsx must not duplicate hardcoded theme-color meta writes')
})

/* ============================================================================
 * 9 & 10. CT-08 & CT-09: submitAnswer fail-fast 503 + reply delivery propagation
 * ========================================================================== */

test('CT-08 & CT-09: submitAnswer fails fast on 503 E_DEVICE_OFFLINE and propagates reply delivery through useInboxAnswers', async () => {
  const mod = await bundleInline<{
    submitAnswer: typeof import('../src/lib/api/answers.ts').submitAnswer
    HubClient: typeof import('../src/lib/api/client.ts').HubClient
    createInboxAnswerController: typeof import('../src/lib/api/inbox.ts').createInboxAnswerController
  }>(`
    export { submitAnswer } from './src/lib/api/answers.ts'
    export { HubClient } from './src/lib/api/client.ts'
    export { createInboxAnswerController } from './src/lib/api/inbox.ts'
  `)

  // CT-08: 503 E_DEVICE_OFFLINE must call fetch strictly ONCE
  let offlineCalls = 0
  const offlineClient = new mod.HubClient({
    hub: () => ({ url: 'http://hub.local', token: 'tok' }),
    fetch: (async () => {
      offlineCalls++
      return new Response(JSON.stringify({ error: { code: 'E_DEVICE_OFFLINE', message: 'offline' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch,
  })
  await assert.rejects(
    mod.submitAnswer(offlineClient, 'ses_1', 'rq_1', { decision: 'allow_once' }, 'ans_key_503_1'),
    (e: { code?: string }) => e.code === 'E_DEVICE_OFFLINE',
  )
  assert.equal(offlineCalls, 1, '503 E_DEVICE_OFFLINE must NOT be retried')

  // CT-09: preserve reply: 'native' | 'message' | 'failed'
  const mkReplyClient = (reply: string | undefined) => new mod.HubClient({
    hub: () => ({ url: 'http://hub.local', token: 'tok' }),
    fetch: (async () => new Response(JSON.stringify({ accepted: true, ...(reply ? { reply } : {}) }), {
      status: 202,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch,
  })

  assert.equal((await mod.submitAnswer(mkReplyClient('native'), 's', 'r', { decision: 'deny', message: 'no' }, 'ans_key_rep1')).reply, 'native')
  assert.equal((await mod.submitAnswer(mkReplyClient('message'), 's', 'r', { decision: 'allow_once', message: 'ok' }, 'ans_key_rep2')).reply, 'message')
  assert.equal((await mod.submitAnswer(mkReplyClient('failed'), 's', 'r', { decision: 'allow_once', message: 'extra' }, 'ans_key_rep3')).reply, 'failed')

  // Propagate through createInboxAnswerController (backing useInboxAnswers)
  const received: Array<{ id: string; reply?: string }> = []
  const item = {
    sessionId: 'ses_9',
    agentId: 'claude',
    requestId: 'rq_9',
    kind: 'approval' as const,
    at: 1000,
    options: [{ id: 'o1', kind: 'allow_once', name: 'Allow' }],
  }
  const ctrl = mod.createInboxAnswerController({
    client: mkReplyClient('failed'),
    onAnswered: (it, meta) => { received.push({ id: it.requestId, reply: meta?.reply }) },
  })
  const res = await ctrl.submit(item, { decision: 'allow_once', optionId: 'o1', message: 'please run tests' })
  assert.equal(res?.accepted, true)
  assert.equal(res?.reply, 'failed')
  assert.deepEqual(received, [{ id: 'rq_9', reply: 'failed' }])
  assert.equal(ctrl.stateOf(item).phase, 'acked')
  assert.equal(ctrl.stateOf(item).reply, 'failed')
})

/* ============================================================================
 * 11. CT-11: visibleSession excludes worker === true and ask-fork
 * ========================================================================== */

test('CT-11: visibleSession excludes both ask-fork and worker === true sessions', async () => {
  const mod = await bundleInline<{
    visibleSession: typeof import('../src/lib/api/mappers.ts').visibleSession
  }>(`export { visibleSession } from './src/lib/api/mappers.ts'`)

  const base = { id: 's1', deviceId: 'd1', agentId: 'a1', state: 'idle', startedBy: 'user', writes: false, createdAt: 1, lastAt: 1 } as any
  assert.equal(mod.visibleSession({ ...base, kind: 'normal' }), true)
  assert.equal(mod.visibleSession({ ...base, kind: 'normal', worker: false }), true)
  assert.equal(mod.visibleSession({ ...base, kind: 'normal', worker: true }), false)
  assert.equal(mod.visibleSession({ ...base, kind: 'ask-fork' }), false)
  assert.equal(mod.visibleSession({ ...base, kind: 'ask-fork', worker: true }), false)
})

/* ============================================================================
 * 12. KI-11 & KI-12: policyPresetOf exact preset match & providerOf unknown
 * ========================================================================== */

test('KI-11 & KI-12: policyPresetOf rejects mixed/custom rules and calendarSync preserves unknown providers', async () => {
  const mod = await bundleInline<{
    policyPresetOf: typeof import('../src/lib/api/extraction.ts').policyPresetOf
    providerOf: typeof import('../src/lib/api/calendarSync.ts').providerOf
    parseCalendarAccount: typeof import('../src/lib/api/calendarSync.ts').parseCalendarAccount
    parseCalendarConflict: typeof import('../src/lib/api/calendarSync.ts').parseCalendarConflict
  }>(`
    export { policyPresetOf } from './src/lib/api/extraction.ts'
    export { providerOf, parseCalendarAccount, parseCalendarConflict } from './src/lib/api/calendarSync.ts'
  `)

  const mkPolicy = (defaultLevel: any, rules: any[]) => ({ sourceId: 's1', defaultLevel, rules, dailyCap: 20 })
  assert.equal(mod.policyPresetOf(mkPolicy('approve', [])), 'conservative')
  assert.equal(
    mod.policyPresetOf(mkPolicy('approve', [
      { zone: 'journal', level: 'auto_append', threshold: 0.85, dailyCap: 20 },
      { zone: 'knowledge', level: 'auto_append', threshold: 0.85, dailyCap: 20 },
      { zone: 'inbox', level: 'auto_append', threshold: 0.85, dailyCap: 20 },
      { zone: 'calendar', level: 'auto_append', threshold: 0.85, dailyCap: 20 },
      { zone: 'areas', level: 'auto_append', threshold: 0.85, dailyCap: 20 },
    ])),
    'daily',
  )
  assert.equal(mod.policyPresetOf(mkPolicy('auto_all', [{ zone: 'any', level: 'auto_all', threshold: 0.9, dailyCap: 20 }])), 'hands_off')

  // Mixed / custom rules MUST return undefined
  assert.equal(
    mod.policyPresetOf(mkPolicy('approve', [
      { zone: 'journal', level: 'auto_append', threshold: 0.85, dailyCap: 20 },
      { zone: 'projects', level: 'auto_all', threshold: 0.7, dailyCap: 50 },
    ])),
    undefined,
    'mixed auto_append + auto_all must return undefined',
  )
  assert.equal(
    mod.policyPresetOf(mkPolicy('approve', [
      { zone: 'journal', level: 'auto_append', threshold: 0.85, dailyCap: 20 },
      { zone: 'inbox', level: 'off', threshold: 0.85, dailyCap: 20 },
    ])),
    undefined,
    'mixed auto_append + off must return undefined',
  )
  assert.equal(
    mod.policyPresetOf(mkPolicy('approve', [
      { zone: 'journal', level: 'auto_append', candidateKind: 'todo', threshold: 0.85, dailyCap: 20 },
    ])),
    undefined,
    'candidateKind-scoped custom rule must return undefined',
  )
  assert.equal(
    mod.policyPresetOf(mkPolicy('auto_all', [
      { zone: 'projects', level: 'approve', threshold: 0.85, dailyCap: 20 },
    ])),
    undefined,
    'auto_all with custom override rules must return undefined',
  )

  // KI-12: unknown provider -> 'unknown' + rawProvider preserved (never misclassified as 'ics')
  assert.equal(mod.providerOf('ics'), 'ics')
  assert.equal(mod.providerOf('caldav'), 'caldav')
  assert.equal(mod.providerOf('feishu'), 'feishu')
  assert.equal(mod.providerOf('lark'), 'lark')
  assert.equal(mod.providerOf('google'), 'unknown')
  assert.equal(mod.providerOf(undefined), 'unknown')

  const acc = mod.parseCalendarAccount({ id: 'acc_g', name: 'Google Work', provider: 'google', direction: 'bidirectional' })
  assert.equal(acc?.provider, 'unknown')
  assert.equal(acc?.rawProvider, 'google')

  const conf = mod.parseCalendarConflict({
    id: 'cf_1',
    accountId: 'acc_g',
    provider: 'outlook',
    eventId: 'ev_1',
    docPath: 'calendar/2026-12',
    local: { title: 'A', start: '2026-12-04T10:00:00', end: '2026-12-04T11:00:00' },
    remote: { title: 'B', start: '2026-12-04T10:00:00', end: '2026-12-04T11:00:00' },
  })
  assert.equal(conf?.provider, 'unknown')
  assert.equal(conf?.rawProvider, 'outlook')
})

/* ============================================================================
 * 13. RP-2.8: docAssets cacheEpoch, canonical dedupe, and demoAssets LRU
 * ========================================================================== */

test('RP-2.8: docAssets enforces cacheEpoch on clear, deduplicates by canonical x-doc-asset-path, and caps demoAssets LRU', async () => {
  const mod = await bundleInline<{
    fetchDocAssetBlobUrl: typeof import('../src/lib/api/docAssets.ts').fetchDocAssetBlobUrl
    fetchDocAssetDataUrl: typeof import('../src/lib/api/docAssets.ts').fetchDocAssetDataUrl
    uploadDocAsset: typeof import('../src/lib/api/docAssets.ts').uploadDocAsset
    clearDocAssetCache: typeof import('../src/lib/api/docAssets.ts').clearDocAssetCache
    getDocAssetCacheStats: typeof import('../src/lib/api/docAssets.ts').getDocAssetCacheStats
    setHub: typeof import('../src/lib/api/hub.ts').setHub
    clearHub: typeof import('../src/lib/api/hub.ts').clearHub
  }>(`
    export * from './src/lib/api/docAssets.ts'
    export { setHub, clearHub } from './src/lib/api/hub.ts'
  `)

  const origFetch = globalThis.fetch
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const origFileReader = (globalThis as Record<string, unknown>).FileReader
  const liveBlobs = new Set<string>()
  let nextBlobId = 0
  let totalCreated = 0

  try {
    URL.createObjectURL = () => {
      totalCreated++
      const u = `blob:test/${++nextBlobId}`
      liveBlobs.add(u)
      return u
    }
    URL.revokeObjectURL = (u: string) => { liveBlobs.delete(u) }
    ;(globalThis as Record<string, unknown>).FileReader = class MockFileReader {
      result: string | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsDataURL(blob: Blob) {
        void blob.arrayBuffer().then((buf) => {
          this.result = `data:${blob.type || 'image/png'};base64,${Buffer.from(buf).toString('base64')}`
          this.onload?.()
        })
      }
    }

    mod.clearDocAssetCache()
    mod.setHub({ url: 'http://hub.local', token: 'tok_asset' })
    const fakeClient = {
      connection: () => ({ url: 'http://hub.local', token: 'tok_asset' }),
      urlOf: (p: string, q?: Record<string, string | undefined>) =>
        `http://hub.local${p}${q?.from ? `?from=${encodeURIComponent(q.from)}` : ''}`,
    }

    // 1) Canonical deduplication across 20 docs referencing the same canonical asset
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    globalThis.fetch = (async () => new Response(pngBytes, {
      status: 200,
      headers: { 'content-type': 'image/png', 'x-doc-asset-path': encodeURIComponent('assets/shared-logo.png') },
    })) as typeof fetch

    const urls = await Promise.all(
      Array.from({ length: 20 }, (_, i) => mod.fetchDocAssetBlobUrl('../assets/shared-logo.png', `docs/doc-${i}.md`, fakeClient)),
    )
    assert.equal(new Set(urls).size, 1, 'all 20 docs referencing same canonical asset must share 1 blob: URL')
    assert.equal(totalCreated, 1, 'must allocate strictly 1 blob: URL for 20 docs referencing same canonical asset')
    assert.equal(mod.getDocAssetCacheStats().blobSize, 1)

    // Data URL dedupe across docs
    const d1 = await mod.fetchDocAssetDataUrl('../assets/shared-logo.png', 'docs/a.md', fakeClient)
    const d2 = await mod.fetchDocAssetDataUrl('assets/shared-logo.png', 'docs/b.md', fakeClient)
    assert.ok(d1?.startsWith('data:image/png;base64,'))
    assert.equal(d1, d2)
    assert.equal(mod.getDocAssetCacheStats().dataUrlSize, 1)

    // 2) cacheEpoch guard against clearDocAssetCache() mid-flight
    mod.clearDocAssetCache()
    assert.equal(liveBlobs.size, 0)
    const releases: Array<() => void> = []
    globalThis.fetch = (async () => {
      await new Promise<void>((r) => { releases.push(r) })
      return new Response(pngBytes, {
        status: 200,
        headers: { 'content-type': 'image/png', 'x-doc-asset-path': 'assets/stale.png' },
      })
    }) as typeof fetch

    const inflightBlob = mod.fetchDocAssetBlobUrl('assets/stale.png', 'docs/x.md', fakeClient)
    const inflightData = mod.fetchDocAssetDataUrl('assets/stale.png', 'docs/x.md', fakeClient)
    await new Promise((r) => setTimeout(r, 10))
    mod.clearDocAssetCache()
    for (const r of releases) r()
    await assert.rejects(inflightBlob, (e: { code?: string }) => e.code === 'E_ABORTED')
    assert.equal(await inflightData, null)
    assert.equal(mod.getDocAssetCacheStats().blobSize, 0, 'in-flight fetch must not repopulate cleared blobCache')
    assert.equal(mod.getDocAssetCacheStats().dataUrlSize, 0, 'in-flight fetch must not repopulate cleared dataUrlCache')
    assert.equal(liveBlobs.size, 0, 'zero leaked blob URLs after mid-flight clear')

    // 3) Demo mode LRU cap (120) + URL.revokeObjectURL on overwrite & eviction
    mod.clearHub()
    const makePngFile = (name: string) => new File([pngBytes], name, { type: 'image/png' })
    await mod.uploadDocAsset(makePngFile('dup.png'), { assetPath: 'assets/dup.png' })
    const afterFirst = liveBlobs.size
    await mod.uploadDocAsset(makePngFile('dup.png'), { assetPath: 'assets/dup.png' })
    assert.equal(liveBlobs.size, afterFirst, 'overwriting same demo asset path must revoke previous blobUrl')

    for (let i = 0; i < 200; i++) {
      await mod.uploadDocAsset(makePngFile(`img-${i}.png`), { assetPath: `assets/img-${i}.png` })
    }
    assert.ok(mod.getDocAssetCacheStats().demoSize <= 120, `demoAssets LRU cap exceeded: ${mod.getDocAssetCacheStats().demoSize}`)
    assert.ok(liveBlobs.size <= 120, `live demo blob URLs exceeded cap: ${liveBlobs.size}`)

    mod.clearDocAssetCache()
    assert.equal(mod.getDocAssetCacheStats().demoSize, 0)
    assert.equal(liveBlobs.size, 0, 'clearDocAssetCache() must revoke all demo blob URLs')
  } finally {
    mod.clearDocAssetCache()
    mod.clearHub()
    globalThis.fetch = origFetch
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
    if (origFileReader !== undefined) (globalThis as Record<string, unknown>).FileReader = origFileReader
    else delete (globalThis as Record<string, unknown>).FileReader
  }
})

/* ============================================================================
 * 14. CT-10: useAnswerLatch / createAnswerLatch unlocks on throw / reject / early return
 * ========================================================================== */

test('CT-10: createAnswerLatch unlocks on sync throw, async rejection, and early return when busy stays false', async () => {
  const mod = await bundleInline<{
    createAnswerLatch: typeof import('../src/features/chat/decisionCards.tsx').createAnswerLatch
  }>(`export { createAnswerLatch } from './src/features/chat/decisionCards.tsx'`, 'tsx')

  let busy = false
  let sentState = false
  const pendingChecks: Array<() => void> = []
  const latch = mod.createAnswerLatch({
    isBusy: () => busy,
    onStateChange: (v) => { sentState = v },
    scheduleCheck: (fn) => {
      pendingChecks.push(fn)
      return () => {
        const idx = pendingChecks.indexOf(fn)
        if (idx >= 0) pendingChecks.splice(idx, 1)
      }
    },
  })

  // 1) Sync throw -> immediately unlocked
  const okSync = latch.send(() => { throw new Error('sync boom') })
  assert.equal(okSync, false)
  assert.equal(latch.isLocked(), false)
  assert.equal(sentState, false)

  // 2) Async rejection -> unlocked once promise rejects
  latch.send(() => Promise.reject(new Error('async boom')))
  assert.equal(latch.isLocked(), true)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(latch.isLocked(), false, 'rejected async action must unlock latch')
  assert.equal(sentState, false)

  // 3) Early return while ui.busy stays false -> unlocked on scheduled idle check
  latch.send(() => { /* guard returned early without setting busy=true */ })
  assert.equal(latch.isLocked(), true)
  assert.equal(pendingChecks.length, 1)
  pendingChecks.shift()!()
  assert.equal(latch.isLocked(), false, 'early return with busy=false must unlock latch')
  assert.equal(sentState, false)

  // 4) Normal live flow where ui.busy transitions to true -> stays locked until busy returns to false
  latch.send(() => { busy = true })
  assert.equal(latch.isLocked(), true)
  if (pendingChecks.length) pendingChecks.shift()!()
  assert.equal(latch.isLocked(), true, 'must stay locked while ui.busy === true')
  busy = false
  latch.syncFromUi()
  assert.equal(latch.isLocked(), false, 'must unlock once ui.busy becomes false')
  assert.equal(sentState, false)
})

/* ============================================================================
 * 15. CT-12: ProjectReceiptRow renders degradationNotice + warning tone on snapshot+degraded
 * ========================================================================== */

test('CT-12: AgentAskReceiptRow renders degradationNotice and warning tone (not is-ok) on snapshot + degraded', async () => {
  const mod = await bundleInline<{
    renderAsk: (output: Record<string, unknown>) => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n.tsx'
    import { ProjectReceiptRow, ProjectTranscriptContext, parseProjectToolReceipt } from './src/features/orca-chat/projectReceipts.tsx'

    export function renderAsk(output: Record<string, unknown>): string {
      const node = {
        id: 't_ask_1',
        k: 'tool' as const,
        name: 'mcp__anywhere__agent_ask',
        status: 'done' as const,
        input: JSON.stringify({ session: 'ses_1', question: 'status?' }),
        output: JSON.stringify(output),
      }
      const parsed = parseProjectToolReceipt(node)!
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <ProjectTranscriptContext.Provider value={{ sessions: [{ id: 'ses_1', agentId: 'dev1:claude', title: 'Backend' } as any], agents: [{ id: 'dev1:claude', name: 'Claude', deviceId: 'dev1' } as any], devices: [], projects: [] }}>
            <ProjectReceiptRow n={node} parsed={parsed} />
          </ProjectTranscriptContext.Provider>
        </I18nProvider>
      )
    }
  `, 'tsx')

  const degradedSnapHtml = mod.renderAsk({
    ok: true,
    session_id: 'ses_1',
    agent_id: 'claude',
    mode_used: 'snapshot',
    requested_mode: 'fork',
    available_modes: ['fork', 'snapshot', 'digest'],
    model_asked: true,
    degraded: true,
    degradation_reason: 'fork_failed',
    degradation_notice: '原分叉旁路失败，已回退到无工具快照模式并向模型提问。',
    answer: '正在修复测试',
  })

  assert.match(degradedSnapHtml, /class="aa-receipt is-terra"/, 'snapshot+degraded must use warning tone, not green is-ok')
  assert.doesNotMatch(degradedSnapHtml, /class="aa-receipt is-ok"/, 'snapshot+degraded must NOT render is-ok')
  assert.match(degradedSnapHtml, /data-testid="agent-ask-degradation-notice"/, 'snapshot+degraded must render degradation notice')
  assert.match(degradedSnapHtml, /原分叉旁路失败，已回退到无工具快照模式并向模型提问。/)
  assert.match(degradedSnapHtml, /aa-receipt-terra/)

  // Non-degraded live fork still renders green is-ok without degradation notice
  const liveOkHtml = mod.renderAsk({
    ok: true,
    session_id: 'ses_1',
    agent_id: 'claude',
    mode_used: 'fork',
    requested_mode: 'auto',
    available_modes: ['fork', 'snapshot', 'digest'],
    model_asked: true,
    degraded: false,
    answer: '一切正常',
  })
  assert.match(liveOkHtml, /class="aa-receipt is-ok"/)
  assert.doesNotMatch(liveOkHtml, /data-testid="agent-ask-degradation-notice"/)
})
