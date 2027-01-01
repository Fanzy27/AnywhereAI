/**
 * Regression tests for:
 *  1. Per-session persistence & isolation of Inspector open files + active tab across session switches.
 *  2. Unified Orca right sidebar for Project Bot sessions (no ProjectInspector / "项目会话" / "治理与边界").
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import {
  INSPECTOR_FILES_STORAGE_KEY,
  flushInspectorFilesPersistence,
  MAX_INSPECTOR_FILE_SESSIONS,
  bindSessionPersistKey,
  clearAllSessionFiles,
  fileSessionKey,
  markSessionFilesIdle,
  patchSessionInspectorUi,
  pinSessionFiles,
  readSessionBrowserTabs,
  readSessionFileViewMode,
  readSessionFiles,
  readSessionInspectorUi,
  setSessionFileBlob,
  writeSessionBrowserTabs,
  writeSessionFileViewMode,
  writeSessionFiles,
} from '../src/features/inspector/fileSessionStore.ts'
import type { OpenFile } from '../src/features/inspector/useInspector.ts'

const makeFile = (path: string, extra: Partial<OpenFile> = {}): OpenFile => ({
  path,
  text: `content of ${path}`,
  eof: true,
  at: 1_700_000_000_000,
  source: 'user',
  loading: false,
  ...extra,
})

test('fileSessionStore preserves open files & activePath per session and isolates sessions and hubs', () => {
  clearAllSessionFiles()
  try {
    const keyA = fileSessionKey('hub-1', 'ses_A')
    const keyB = fileSessionKey('hub-1', 'ses_B')
    const keyAOtherHub = fileSessionKey('hub-2', 'ses_A')

    const filesA = [makeFile('/repo/a.ts'), makeFile('/repo/b.md')]
    const filesB = [makeFile('/other/c.py')]

    writeSessionFiles(keyA, filesA, '/repo/b.md')
    writeSessionFiles(keyB, filesB, '/other/c.py')

    // Switching away to B and back to A restores A's exact list and selected tab without overwriting B.
    assert.deepEqual(
      readSessionFiles(keyA).files.map((f) => f.path),
      ['/repo/a.ts', '/repo/b.md'],
    )
    assert.equal(readSessionFiles(keyA).activePath, '/repo/b.md')

    assert.deepEqual(
      readSessionFiles(keyB).files.map((f) => f.path),
      ['/other/c.py'],
    )
    assert.equal(readSessionFiles(keyB).activePath, '/other/c.py')

    // Different hub with same session id stays completely isolated.
    assert.deepEqual(readSessionFiles(keyAOtherHub), { files: [], activePath: null })

    // Returning to Explorer tree (`activePath = null`) preserves open files list and null selection.
    writeSessionFiles(keyA, filesA, null)
    assert.deepEqual(
      readSessionFiles(keyA).files.map((f) => f.path),
      ['/repo/a.ts', '/repo/b.md'],
    )
    assert.equal(readSessionFiles(keyA).activePath, null)

    // Invalid activePath (e.g. removed file) sanitizes cleanly to null.
    writeSessionFiles(keyA, [filesA[0]!], '/repo/b.md')
    assert.equal(readSessionFiles(keyA).activePath, null)
  } finally {
    clearAllSessionFiles()
  }
})

test('fileSessionStore clears transient loading flags on switch-away without revoking cached blob URLs, and revokes on close/eviction', () => {
  clearAllSessionFiles()
  const revoked: string[] = []
  const origRevoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url: string) => { revoked.push(url) }
  try {
    const keyA = fileSessionKey('hub-1', 'ses_img')
    const unpinA = pinSessionFiles(keyA)
    setSessionFileBlob(keyA, '/repo/fig.png', 'blob:fig-v1')
    writeSessionFiles(
      keyA,
      [
        makeFile('/repo/fig.png', { viewerKind: 'image', blobUrl: 'blob:fig-v1' }),
        makeFile('/repo/pending.ts', { text: '', eof: false, loading: true }),
      ],
      '/repo/fig.png',
    )

    // Switch away: aborting in-flight loads marks `pending.ts` idle (eof stays false for re-fetch),
    // while `blob:fig-v1` remains alive for instant restore on return.
    markSessionFilesIdle(keyA)
    assert.deepEqual(revoked, [])
    const restored = readSessionFiles(keyA)
    assert.equal(restored.activePath, '/repo/fig.png')
    assert.equal(restored.files[1]?.loading, false)
    assert.equal(restored.files[1]?.eof, false)

    // Replacing a blob revokes the previous version.
    setSessionFileBlob(keyA, '/repo/fig.png', 'blob:fig-v2')
    assert.deepEqual(revoked, ['blob:fig-v1'])

    // Filling beyond LRU cap keeps pinned session A alive and evicts oldest unpinned session (revoking its blob).
    const keyOld = fileSessionKey('hub-1', 'ses_old')
    setSessionFileBlob(keyOld, '/old/pic.png', 'blob:old-pic')
    writeSessionFiles(keyOld, [makeFile('/old/pic.png', { blobUrl: 'blob:old-pic' })], '/old/pic.png')

    for (let i = 0; i < MAX_INSPECTOR_FILE_SESSIONS + 2; i++) {
      const k = fileSessionKey('hub-1', `ses_fill_${i}`)
      writeSessionFiles(k, [makeFile(`/fill/${i}.ts`)], `/fill/${i}.ts`)
    }
    assert.ok(revoked.includes('blob:old-pic'), 'evicted unpinned session revokes its blob URL')
    assert.equal(readSessionFiles(keyA).files.length, 2, 'pinned active session is never evicted')

    // Closing all files in A clears entry and revokes its remaining blob.
    unpinA()
    writeSessionFiles(keyA, [], null)
    assert.ok(revoked.includes('blob:fig-v2'), 'emptying session revokes remaining blob URL')
  } finally {
    URL.revokeObjectURL = origRevoke
    clearAllSessionFiles()
  }
})

test('Chat desktop view uses unified Inspector (not ProjectInspector) for Project Bot sessions and moves Project Settings into BotInfoTab', () => {
  const chatSrc = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')
  const botInfoSrc = readFileSync(new URL('../src/features/inspector/BotInfoTab.tsx', import.meta.url), 'utf8')

  assert.ok(!chatSrc.includes('<ProjectInspector'), 'Project Bot must render unified Inspector instead of ProjectInspector')
  assert.ok(chatSrc.includes('const hasFileSidebar = inspector.wide && !phone\n'), 'Project Bot must enable file sidebar like normal agents')
  assert.ok(chatSrc.includes('fileSessionId: projectFileSessionId'), 'Project Bot routes file calls to bound project device session when needed')
  assert.ok(chatSrc.includes('cwd={effectiveCwd}'), 'Inspector receives project rootPath as cwd for Project Bot')
  assert.ok(chatSrc.includes('{!phone && !botProject && ownerProject && ('), 'Project Bot omits top ProjectContextBar (0px canvas header)')
  assert.ok(botInfoSrc.includes('onOpenProjectSettings(project)'), 'BotInfoTab keeps a compact header gear entry to Project Settings')
  assert.ok(!botInfoSrc.includes('botinfo-new-session'), 'BotInfoTab omits misleading New Session action')
})

test('Multi-device OpenFile keys isolate identical paths on different devices and Inbox reuses Inspector + OrcaFilePreviewPane', () => {
  clearAllSessionFiles()
  try {
    const key = fileSessionKey('hub-1', 'acc:acc_42')
    const devAFile = makeFile('/tmp/report.md', { id: 'device:dev_a:/tmp/report.md', deviceId: 'dev_a', deviceName: 'Mac' })
    const devBFile = makeFile('/tmp/report.md', { id: 'device:dev_b:/tmp/report.md', deviceId: 'dev_b', deviceName: 'Linux' })
    writeSessionFiles(key, [devAFile, devBFile], devBFile.id!)

    const snap = readSessionFiles(key)
    assert.equal(snap.files.length, 2)
    assert.equal(snap.activePath, 'device:dev_b:/tmp/report.md')

    const inboxSrc = readFileSync(new URL('../src/pages/inbox/index.tsx', import.meta.url), 'utf8')
    assert.ok(inboxSrc.includes('<Inspector'), 'Inbox desktop view reuses the unified Orca Inspector sidebar')
    assert.ok(inboxSrc.includes('<OrcaFilePreviewPane'), 'Inbox mobile preview reuses OrcaFilePreviewPane')
    assert.ok(inboxSrc.includes('<ImageViewer'), 'Inbox image lightbox reuses Orca ImageViewer')
  } finally {
    clearAllSessionFiles()
  }
})

const hereDir = dirname(fileURLToPath(import.meta.url))
async function loadBundledTs<T = Record<string, unknown>>(rel: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(hereDir, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

test('parseAcceptance preserves valid files/links/images, strips unsafe URLs & traversal paths, and fileApiBase routes session vs device', async () => {
  const ex = await loadBundledTs<typeof import('../src/lib/api/extraction.ts')>('../src/lib/api/extraction.ts')
  const loader = await loadBundledTs<typeof import('../src/features/inspector/viewers/fileLoader.ts')>('../src/features/inspector/viewers/fileLoader.ts')

  const parsed = ex.parseAcceptance({
    id: 'acc_art_1',
    status: 'pending',
    title: '报告与截图待验收',
    files: [
      { deviceId: 'dev_mac', deviceName: 'Mac', path: '/Users/dev/report.md', title: '报告' },
      { deviceId: 'dev_mac', path: '/Users/dev/../etc/passwd' },
      { deviceId: 'dev_mac', path: 'relative/path.md' },
    ],
    links: [
      { url: 'http://localhost:3000/app', title: '本地网站' },
      { url: 'javascript:alert(1)', title: 'bad' },
      { url: 'http://user:pass@localhost:3000', title: 'creds' },
    ],
    images: [
      { deviceId: 'dev_mac', path: '/Users/dev/shot.png', caption: '截图' },
      { attachmentId: 'att_1' },
      { url: 'https://example.com/ok.png' },
      { url: 'javascript:alert(1)' },
    ],
    createdAt: 1_700_000_000_000,
  })
  assert.ok(parsed)
  assert.equal(parsed.files?.length, 1)
  assert.equal(parsed.files?.[0]?.path, '/Users/dev/report.md')
  assert.equal(parsed.links?.length, 1)
  assert.equal(parsed.links?.[0]?.url, 'http://localhost:3000/app')
  assert.equal(parsed.images?.length, 3)

  assert.equal(loader.fileApiBase('ses_1'), '/api/v1/sessions/ses_1/files')
  assert.equal(loader.fileApiBase({ kind: 'session', sessionId: 'ses_1' }), '/api/v1/sessions/ses_1/files')
  assert.equal(loader.fileApiBase({ kind: 'device', deviceId: 'dev_mac' }), '/api/v1/devices/dev_mac/files')
})

test('file preview omits provenance pills (由你打开 / Opened by you) and preserves per-session UI state across switches & reload', () => {
  const filesTabSrc = readFileSync(new URL('../src/features/inspector/FilesTab.tsx', import.meta.url), 'utf8')
  const wbCss = readFileSync(new URL('../src/features/inspector/workbench.css', import.meta.url), 'utf8')
  const appSrc = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const shellSrc = readFileSync(new URL('../src/shell/Shell.tsx', import.meta.url), 'utf8')
  const chatSrc = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')
  const hookSrc = readFileSync(new URL('../src/features/inspector/useInspector.ts', import.meta.url), 'utf8')

  // Issue 1: Preview header renders only file metadata, never source pills ("由你打开" / "Agent 展示给你").
  assert.ok(!filesTabSrc.includes('orca-fe-source-pill'), 'FilesTab must not render source pill')
  assert.ok(!filesTabSrc.includes('insp.files.fromUser'), 'FilesTab must not reference fromUser label')
  assert.ok(!filesTabSrc.includes('insp.files.fromAgent'), 'FilesTab must not reference fromAgent label')
  assert.ok(!wbCss.includes('.orca-fe-source-pill'), 'unused source pill CSS removed')

  // Issue 2: Shell/App preserve Chat route param on top-level return, mobile Chat reuses OrcaFilePreviewPane, and useInspector keys panel storage by stableHubKey.
  assert.ok(appSrc.includes('lastParamByPageRef.current.chat'), 'App remembers last Chat route param across page switches')
  assert.ok(shellSrc.includes('onSelectPage'), 'Shell routes top-level nav through onSelectPage')
  assert.match(chatSrc, /<OrcaFilePreviewPane[\s\S]*?store=\{inspector\}[\s\S]*?file=\{modalActiveFile\}[\s\S]*?hideBack\b/, 'Mobile Chat reuses OrcaFilePreviewPane')
  assert.ok(hookSrc.includes('stableHubKey(hub)'), 'useInspector keys persistent storage by stableHubKey')

  // Per-session UI state (Explorer, view mode, subagent, diffs, browser tabs, mobile modal) stays isolated & survives simulated reload.
  const storeMap = new Map<string, string>()
  const fakeStorage: Storage = {
    get length() { return storeMap.size },
    clear() { storeMap.clear() },
    getItem(k: string) { return storeMap.get(k) ?? null },
    key(i: number) { return [...storeMap.keys()][i] ?? null },
    removeItem(k: string) { storeMap.delete(k) },
    setItem(k: string, v: string) { storeMap.set(k, v) },
  }
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage
  Object.defineProperty(globalThis, 'localStorage', { value: fakeStorage, configurable: true, writable: true })
  clearAllSessionFiles()
  try {
    const liveA = fileSessionKey('uuid-1', 'ses_A')
    const liveB = fileSessionKey('uuid-1', 'ses_B')
    const persistA = fileSessionKey('local-app', 'ses_A')
    const persistB = fileSessionKey('local-app', 'ses_B')

    bindSessionPersistKey(liveA, persistA)
    bindSessionPersistKey(liveB, persistB)

    writeSessionFiles(liveA, [makeFile('/repo/readme.md'), makeFile('/repo/app.ts')], '/repo/readme.md')
    writeSessionFileViewMode(liveA, '/repo/readme.md', 'source')
    patchSessionInspectorUi(liveA, {
      selectedSubagentId: 'thr_a',
      activeDiffPath: '/repo/app.ts',
      expandedDiffs: { '/repo/app.ts': true },
      mobileFileOpen: true,
      explorer: {
        viewMode: 'delivered',
        rootPath: '/repo/src',
        filterQuery: 'app',
        showDotfiles: false,
        expandedDirs: ['/repo/src/sub'],
        deliveredOpen: true,
        openEditorsOpen: false,
      },
    })
    writeSessionBrowserTabs(liveA, {
      tabs: [{ id: 'b_ses_A_1', initialUrl: 'https://example.com', url: 'https://example.com/a', title: 'A', loading: false, error: null }],
      activeId: 'b_ses_A_1',
      seq: 1,
    })

    writeSessionFiles(liveB, [makeFile('/other/b.py')], '/other/b.py')
    patchSessionInspectorUi(liveB, { selectedSubagentId: null, mobileFileOpen: false })

    // Strict isolation between A and B.
    assert.equal(readSessionFileViewMode(liveA, '/repo/readme.md'), 'source')
    assert.equal(readSessionFileViewMode(liveB, '/repo/readme.md'), undefined)
    assert.equal(readSessionInspectorUi(liveA).selectedSubagentId, 'thr_a')
    assert.equal(readSessionInspectorUi(liveB).selectedSubagentId, null)
    assert.equal(readSessionInspectorUi(liveA).explorer?.rootPath, '/repo/src')
    assert.equal(readSessionInspectorUi(liveB).explorer, undefined)
    assert.equal(readSessionBrowserTabs(liveA)?.tabs[0]?.url, 'https://example.com/a')
    assert.equal(readSessionBrowserTabs(liveB), undefined)

    // Snapshot raw localStorage before simulating reload (new random hubKey uuid-2).
    flushInspectorFilesPersistence()
    const persistedRaw = fakeStorage.getItem(INSPECTOR_FILES_STORAGE_KEY)
    assert.ok(persistedRaw, 'persisted file/ui metadata saved to localStorage')
    clearAllSessionFiles()
    fakeStorage.setItem(INSPECTOR_FILES_STORAGE_KEY, persistedRaw)

    const reloadedA = fileSessionKey('uuid-2', 'ses_A')
    const reloadedB = fileSessionKey('uuid-2', 'ses_B')
    bindSessionPersistKey(reloadedA, persistA)
    bindSessionPersistKey(reloadedB, persistB)

    const snapA = readSessionFiles(reloadedA)
    assert.deepEqual(snapA.files.map((f) => f.path), ['/repo/readme.md', '/repo/app.ts'])
    assert.equal(snapA.activePath, '/repo/readme.md')
    assert.equal(snapA.files[0]?.eof, false, 'hydrated files mark eof=false so live bytes re-fetch')
    assert.equal(readSessionFileViewMode(reloadedA, '/repo/readme.md'), 'source')
    assert.equal(readSessionInspectorUi(reloadedA).selectedSubagentId, 'thr_a')
    assert.equal(readSessionInspectorUi(reloadedA).activeDiffPath, '/repo/app.ts')
    assert.equal(readSessionInspectorUi(reloadedA).mobileFileOpen, true)
    assert.equal(readSessionInspectorUi(reloadedA).explorer?.viewMode, 'delivered')
    assert.deepEqual(readSessionInspectorUi(reloadedA).explorer?.expandedDirs, ['/repo/src/sub'])
    assert.equal(readSessionBrowserTabs(reloadedA)?.tabs[0]?.initialUrl, 'https://example.com/a')

    const snapB = readSessionFiles(reloadedB)
    assert.deepEqual(snapB.files.map((f) => f.path), ['/other/b.py'])
    assert.equal(snapB.activePath, '/other/b.py')
    assert.equal(readSessionInspectorUi(reloadedB).mobileFileOpen, undefined)
  } finally {
    clearAllSessionFiles()
    if (prevStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage
    else Object.defineProperty(globalThis, 'localStorage', { value: prevStorage, configurable: true, writable: true })
  }
})

test('fileLoader LRU content cache, in-flight raw deduplication, ETag 304, and hover prefetch work without duplicate fetches', async () => {
  const prevStorage = globalThis.localStorage
  const backing = new Map<string, string>([
    ['aa.hub', JSON.stringify({ url: 'http://127.0.0.1:8787', token: 'tok_test' })],
  ])
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, String(v)) },
      removeItem: (k: string) => { backing.delete(k) },
      clear: () => { backing.clear() },
      key: (i: number) => [...backing.keys()][i] ?? null,
      get length() { return backing.size },
    } as Storage,
    configurable: true,
    writable: true,
  })
  const bundled = await build({
    stdin: {
      contents: `export * from './src/features/inspector/viewers/fileLoader.ts';`,
      resolveDir: resolve(hereDir, '..'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  const loader = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0]!.text).toString('base64')) as typeof import('../src/features/inspector/viewers/fileLoader.ts')
  loader.clearFileContentCache()
  const origFetch = globalThis.fetch
  let fetchCount = 0
  let lastIfNoneMatch: string | null = null
  try {
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCount++
      const headers = new Headers(init?.headers)
      lastIfNoneMatch = headers.get('if-none-match')
      if (lastIfNoneMatch === '"f-12-1700000001234"') {
        return new Response(null, {
          status: 304,
          headers: {
            etag: '"f-12-1700000001234"',
            'x-file-size': '12',
            'x-file-mtime': '1700000001234',
            'x-file-path': encodeURIComponent('/repo/app.ts'),
          },
        })
      }
      await new Promise((r) => setTimeout(r, 15))
      return new Response('const x = 1\n', {
        status: 200,
        headers: {
          'content-type': 'text/typescript; charset=utf-8',
          etag: '"f-12-1700000001234"',
          'x-file-size': '12',
          'x-file-mtime': '1700000001234',
          'x-file-path': encodeURIComponent('/repo/app.ts'),
        },
      })
    }) as typeof fetch

    const target = { kind: 'session' as const, sessionId: 'ses_cache_test' }

    // 1. Overlapping hover prefetch + real open share 1 single HTTP fetch
    const pPrefetch = loader.prefetchSessionFile(target, '/repo/app.ts', { byteSize: 12, mtimeMs: 1_700_000_001_234, kind: 'file' })
    const pOpen = loader.fetchSessionFileBytes(target, '/repo/app.ts')
    const [, raw] = await Promise.all([pPrefetch, pOpen])
    assert.equal(fetchCount, 1, 'concurrent prefetch and open must deduplicate into 1 HTTP request')
    assert.equal(raw.mtimeMs, 1_700_000_001_234)
    assert.equal(raw.etag, '"f-12-1700000001234"')
    assert.equal(raw.resolvedPath, '/repo/app.ts')

    // 2. Cache is populated by prefetch and skips redundant prefetch when mtime matches
    const hit = loader.getCachedFileContent(target, '/repo/app.ts')
    assert.ok(hit)
    assert.equal(hit!.text, 'const x = 1\n')
    await loader.prefetchSessionFile(target, '/repo/app.ts', { byteSize: 12, mtimeMs: 1_700_000_001_234, kind: 'file' })
    assert.equal(fetchCount, 1, 'matching mtime in cache must skip duplicate prefetch')

    // 3. Oversized files (> FILE_PREFETCH_MAX_BYTES) are never prefetched
    await loader.prefetchSessionFile(target, '/repo/huge.ts', { byteSize: loader.FILE_PREFETCH_MAX_BYTES + 1, kind: 'file' })
    assert.equal(fetchCount, 1)

    // 4. Conditional If-None-Match returns notModified=true on HTTP 304
    const reval = await loader.fetchSessionFileBytes(target, '/repo/app.ts', undefined, { ifNoneMatch: hit!.etag, deduplicate: false })
    assert.equal(reval.notModified, true)
    assert.equal(lastIfNoneMatch, '"f-12-1700000001234"')

    // 5. Explicit invalidation clears cache entry
    loader.invalidateCachedFileContent(target, '/repo/app.ts')
    assert.equal(loader.getCachedFileContent(target, '/repo/app.ts'), undefined)
  } finally {
    globalThis.fetch = origFetch
    loader.clearFileContentCache()
    if (prevStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage
    else Object.defineProperty(globalThis, 'localStorage', { value: prevStorage, configurable: true, writable: true })
  }
})
