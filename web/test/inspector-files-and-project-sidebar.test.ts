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
  MAX_INSPECTOR_FILE_SESSIONS,
  clearAllSessionFiles,
  fileSessionKey,
  markSessionFilesIdle,
  pinSessionFiles,
  readSessionFiles,
  setSessionFileBlob,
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

test('Chat desktop view uses unified Inspector (not ProjectInspector) for Project Bot sessions and keeps settings in ProjectContextBar', () => {
  const chatSrc = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')
  const ctxBarSrc = readFileSync(new URL('../src/features/chat/ProjectContextBar.tsx', import.meta.url), 'utf8')

  assert.ok(!chatSrc.includes('<ProjectInspector'), 'Project Bot must render unified Inspector instead of ProjectInspector')
  assert.ok(chatSrc.includes('const hasFileSidebar = inspector.wide && !phone\n'), 'Project Bot must enable file sidebar like normal agents')
  assert.ok(chatSrc.includes('fileSessionId: projectFileSessionId'), 'Project Bot routes file calls to bound project device session when needed')
  assert.ok(chatSrc.includes('cwd={effectiveCwd}'), 'Inspector receives project rootPath as cwd for Project Bot')
  assert.ok(ctxBarSrc.includes('onOpenProjectSettings(botProject)'), 'ProjectContextBar keeps a compact entry to Project Settings')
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
