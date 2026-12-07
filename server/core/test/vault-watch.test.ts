/** Regression tests for Linux per-directory Vault watcher (Issue #18). Own work. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { watch, type FSWatcher } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { ignoredFsEvent, startVaultWatcher } from '../src/docs/vault-watch.ts'

async function waitFor(pred: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(pred(), `condition not met within ${String(timeoutMs)}ms`)
}

test('per-dir watcher skips hidden transient .tmpdir directories and survives EACCES on unreadable subdirectories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-vault-watch-'))
  const inboxDir = join(root, 'inbox')
  const blockedDir = join(root, 'restricted')
  await mkdir(inboxDir, { recursive: true })
  await mkdir(blockedDir, { recursive: true })

  const watchedPaths: string[] = []
  let changes = 0
  let fallbacks = 0

  const wrappedWatch = ((path: Parameters<typeof watch>[0], options: unknown, listener?: unknown) => {
    const p = String(path)
    watchedPaths.push(p)
    if (basename(p).startsWith('.') || p === blockedDir) {
      const err = Object.assign(new Error(`EACCES: permission denied, watch '${p}'`), { code: 'EACCES', errno: -13, syscall: 'watch', path: p })
      throw err
    }
    return watch(path, options as never, listener as never)
  }) as typeof watch

  const handle = await startVaultWatcher(root, {
    mode: 'per-dir',
    watchFn: wrappedWatch,
    onChange: () => { changes++ },
    onFallback: () => { fallbacks++ },
  })
  try {
    assert.ok(handle, 'watcher should start even when a non-root subdirectory raises EACCES')
    assert.equal(handle.mode, 'per-dir')
    assert.equal(fallbacks, 0, 'subdirectory EACCES must not trigger polling fallback')
    assert.ok(watchedPaths.includes(root))
    assert.ok(watchedPaths.includes(inboxDir))

    // Simulate cross-user DSH atomic write creating a transient 0700 dot-prefixed .tmpdir inside inbox/
    const tmpDir = join(inboxDir, '.sample-note.md.12345.deadbeef.tmpdir')
    await mkdir(tmpDir, { mode: 0o700 })
    await new Promise((r) => setTimeout(r, 80))
    await rm(tmpDir, { recursive: true, force: true })
    await new Promise((r) => setTimeout(r, 80))

    assert.equal(
      watchedPaths.some((p) => basename(p).startsWith('.')),
      false,
      'dot-prefixed transient .tmpdir must never be passed to fs.watch',
    )
    assert.equal(ignoredFsEvent('.sample-note.md.12345.deadbeef.tmpdir'), true)
    assert.equal(fallbacks, 0)

    // Subsequent real file write in inbox/ still triggers onChange cleanly
    const beforeRealWrite = changes
    await writeFile(join(inboxDir, 'real-note.md'), '# hello\n')
    await waitFor(() => changes > beforeRealWrite)

    // Newly created nested directory is picked up automatically and deleted directories are pruned via reconcileDirs
    const nestedDir = join(inboxDir, 'sub')
    await mkdir(nestedDir)
    await waitFor(() => watchedPaths.includes(nestedDir))
    const countWithNested = handle.watchedCount()
    assert.ok(countWithNested >= 3)

    await rm(nestedDir, { recursive: true, force: true })
    handle.reconcileDirs(new Set([root, inboxDir]))
    assert.equal(handle.watchedCount(), 2, 'removed directory watcher should be pruned on reconcile')
  } finally {
    handle?.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('per-dir watcher skips symlinked directories and falls back cleanly on ENOSPC', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-vault-watch-sym-'))
  const outside = await mkdtemp(join(tmpdir(), 'aa-vault-watch-out-'))
  await symlink(outside, join(root, 'escape'))

  const watchedPaths: string[] = []
  let fallbacks = 0
  const wrappedWatch = ((path: Parameters<typeof watch>[0], options: unknown, listener?: unknown) => {
    const p = String(path)
    watchedPaths.push(p)
    return watch(path, options as never, listener as never)
  }) as typeof watch

  const handle = await startVaultWatcher(root, {
    mode: 'per-dir',
    watchFn: wrappedWatch,
    onChange: () => {},
    onFallback: () => { fallbacks++ },
  })
  try {
    assert.ok(handle)
    assert.equal(watchedPaths.some((p) => p.endsWith('escape')), false, 'symlink directories must not be watched')
    assert.equal(fallbacks, 0)
  } finally {
    handle?.close()
  }

  // Simulate ENOSPC on subdirectory watch -> must close all watchers and invoke onFallback once
  const sub = join(root, 'projects')
  await mkdir(sub)
  let closedRoot = false
  let fallbackErr: unknown
  const fakeWatch = ((path: Parameters<typeof watch>[0]) => {
    const p = String(path)
    if (p === sub) {
      throw Object.assign(new Error('ENOSPC: System limit for number of file watchers reached'), { code: 'ENOSPC' })
    }
    const ee = new EventEmitter() as unknown as FSWatcher & { close(): void }
    ee.close = () => { closedRoot = true }
    return ee
  }) as unknown as typeof watch

  const enospcHandle = await startVaultWatcher(root, {
    mode: 'per-dir',
    watchFn: fakeWatch,
    onChange: () => {},
    onFallback: (e) => { fallbackErr = e },
  })
  assert.equal(enospcHandle, undefined)
  assert.equal(closedRoot, true, 'root watcher must be closed when falling back after ENOSPC')
  assert.equal((fallbackErr as NodeJS.ErrnoException)?.code, 'ENOSPC')

  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

test('auto mode uses per-dir watcher on linux and native recursive watcher on darwin/win32', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-vault-watch-plat-'))
  const seenOpts: Array<{ recursive?: boolean }> = []
  const fakeWatch = ((_path: Parameters<typeof watch>[0], options?: unknown) => {
    seenOpts.push((options ?? {}) as { recursive?: boolean })
    const ee = new EventEmitter() as unknown as FSWatcher & { close(): void }
    ee.close = () => {}
    return ee
  }) as unknown as typeof watch

  try {
    const linuxHandle = await startVaultWatcher(root, { platform: 'linux', watchFn: fakeWatch, onChange: () => {}, onFallback: () => {} })
    assert.equal(linuxHandle?.mode, 'per-dir')
    assert.equal(seenOpts[0]?.recursive, undefined, 'linux must never pass recursive:true to fs.watch')
    linuxHandle?.close()

    const macHandle = await startVaultWatcher(root, { platform: 'darwin', watchFn: fakeWatch, onChange: () => {}, onFallback: () => {} })
    assert.equal(macHandle?.mode, 'native')
    assert.equal(seenOpts[1]?.recursive, true)
    macHandle?.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('per-dir watcher ignores dot-prefixed inotify events without calling onChange or descending', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-vault-watch-inotify-'))
  const listeners = new Map<string, (ev: string, name: string | null) => void>()
  const watchedPaths: string[] = []
  let changes = 0

  const fakeWatch = ((path: Parameters<typeof watch>[0], _options?: unknown, cb?: (ev: string, name: string | null) => void) => {
    const p = String(path)
    watchedPaths.push(p)
    const ee = new EventEmitter() as unknown as FSWatcher & { close(): void }
    ee.close = () => {}
    if (cb) listeners.set(p, cb)
    return ee
  }) as unknown as typeof watch

  try {
    const handle = await startVaultWatcher(root, {
      platform: 'linux',
      watchFn: fakeWatch,
      onChange: () => { changes++ },
      onFallback: () => { assert.fail('unexpected fallback') },
    })
    assert.ok(handle)
    const rootCb = listeners.get(root)
    assert.ok(rootCb)

    // Linux inotify event for a transient dot-prefixed .tmpdir must be dropped immediately
    rootCb('rename', '.sample-doc.md.12345.deadbeef.tmpdir')
    rootCb('change', '~$lock.md')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(changes, 0)
    assert.deepEqual(watchedPaths, [root])

    // Normal document filename triggers onChange
    rootCb('change', 'tasks.md')
    assert.equal(changes, 1)
    handle.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
