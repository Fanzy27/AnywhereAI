/**
 * Safe filesystem watcher for the Markdown Vault workspace. Own work.
 *
 * On macOS and Windows, `fs.watch(root, { recursive: true })` delegates to native OS recursive
 * monitoring (FSEvents / ReadDirectoryChangesW).
 *
 * On Linux, Node emulates `{ recursive: true }` in JS (`node:internal/fs/recursive_watch`) by
 * attaching an inotify watcher to every newly created subdirectory — including transient `0700`
 * dot-prefixed temp directories created by another service user during atomic writes. When
 * `inotify_add_watch` returns `EACCES`, Node's internal recursive watcher throws synchronously
 * inside `FSWatcher._handle.onchange`, bypassing `watcher.on('error')` and crashing the process.
 *
 * On non-native platforms, `startVaultWatcher` manages per-directory non-recursive `fs.watch`
 * handles directly:
 *   - Skips dot-prefixed / temporary segments (`.` / `~$`) and symlinks.
 *   - Safely ignores transient subdirectory permission/race errors (`EACCES`, `EPERM`, `ENOENT`,
 *     `ENOTDIR`, `ELOOP`).
 *   - Caps watched directory count and falls back cleanly to polling on root or resource-limit
 *     errors (`ENOSPC`, `EMFILE`, `ENFILE`).
 */
import { watch, type Dirent, type FSWatcher } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

const IGNORED_SUBDIR_CODES = new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'ELOOP'])
const LIMIT_ERROR_CODES = new Set(['ENOSPC', 'EMFILE', 'ENFILE'])
const DEFAULT_MAX_WATCHED_DIRS = 4_096

export function isIgnoredVaultSegment(seg: string): boolean {
  return seg.startsWith('.') || seg.startsWith('~$')
}

export function ignoredFsEvent(name: string | null): boolean {
  return name !== null && name.split(/[\\/]/).some(isIgnoredVaultSegment)
}

function errCodeOf(e: unknown): string | undefined {
  if (!e || typeof e !== 'object') return undefined
  const code = (e as NodeJS.ErrnoException).code
  return typeof code === 'string' ? code : undefined
}

export interface VaultWatcherHandle {
  readonly mode: 'native' | 'per-dir'
  /** Number of active FSWatcher handles (1 in native mode, watched dir count in per-dir mode). */
  watchedCount(): number
  /** Reconcile watched directories against a freshly walked set of non-hidden directory paths. */
  reconcileDirs(dirs: ReadonlySet<string>): void
  close(): void
}

export interface StartVaultWatcherOptions {
  onChange: () => void
  onFallback: (error: unknown) => void
  /** Override platform detection (tests). Default: `'auto'` (native on darwin/win32, per-dir on Linux/other). */
  mode?: 'auto' | 'native' | 'per-dir'
  platform?: NodeJS.Platform
  maxDirs?: number
  watchFn?: typeof watch
}

export async function startVaultWatcher(
  root: string,
  opts: StartVaultWatcherOptions,
): Promise<VaultWatcherHandle | undefined> {
  const platform = opts.platform ?? process.platform
  const resolvedMode: 'native' | 'per-dir' =
    opts.mode === 'native' || opts.mode === 'per-dir'
      ? opts.mode
      : platform === 'darwin' || platform === 'win32'
        ? 'native'
        : 'per-dir'
  const watchFn = opts.watchFn ?? watch

  if (resolvedMode === 'native') {
    let closed = false
    let failed = false
    let w: FSWatcher
    try {
      w = watchFn(root, { recursive: true, persistent: false }, (_ev, rawName) => {
        if (closed) return
        const name = typeof rawName === 'string' ? rawName : rawName === null || rawName === undefined ? null : String(rawName)
        if (ignoredFsEvent(name)) return
        opts.onChange()
      })
    } catch (e) {
      opts.onFallback(e)
      return undefined
    }
    w.on('error', (e) => {
      if (closed || failed) return
      failed = true
      closed = true
      try { w.close() } catch { /* already closed */ }
      opts.onFallback(e)
    })
    return {
      mode: 'native',
      watchedCount: () => (closed ? 0 : 1),
      reconcileDirs: () => {},
      close() {
        if (closed) return
        closed = true
        try { w.close() } catch { /* already closed */ }
      },
    }
  }

  const maxDirs = Math.max(1, opts.maxDirs ?? DEFAULT_MAX_WATCHED_DIRS)
  const watchers = new Map<string, FSWatcher>()
  let closed = false
  let fellBack = false

  const closeAll = (): void => {
    closed = true
    for (const [, w] of watchers) {
      try { w.close() } catch { /* already closed */ }
    }
    watchers.clear()
  }

  const failToFallback = (error: unknown): void => {
    if (closed || fellBack) return
    fellBack = true
    closeAll()
    opts.onFallback(error)
  }

  const pruneSubtree = (prefix: string): void => {
    const sub = prefix.endsWith(sep) ? prefix : prefix + sep
    for (const [watchedPath, w] of [...watchers]) {
      if (watchedPath === prefix || watchedPath.startsWith(sub)) {
        watchers.delete(watchedPath)
        try { w.close() } catch { /* already closed */ }
      }
    }
  }

  const inspectChild = async (child: string): Promise<void> => {
    if (closed) return
    try {
      const st = await lstat(child)
      if (closed) return
      if (st.isSymbolicLink() || !st.isDirectory()) {
        if (watchers.has(child)) pruneSubtree(child)
        return
      }
      if (!watchers.has(child)) {
        await syncTree(child, false)
        // Re-signal once after attaching in case files landed inside the new dir before the watch attached.
        if (!closed) opts.onChange()
      }
    } catch (e) {
      const code = errCodeOf(e)
      if (code === 'ENOENT') pruneSubtree(child)
      // EACCES / EPERM / ENOTDIR / ELOOP are ignored without disturbing the vault watcher.
    }
  }

  const watchDir = (dir: string, isRoot: boolean): boolean => {
    if (closed) return false
    if (watchers.has(dir)) return true
    if (!isRoot && watchers.size >= maxDirs) return false

    let w: FSWatcher
    try {
      w = watchFn(dir, { persistent: false }, (_ev, rawName) => {
        if (closed) return
        const name = typeof rawName === 'string' ? rawName : rawName === null || rawName === undefined ? null : String(rawName)
        if (ignoredFsEvent(name)) return
        opts.onChange()
        if (name && !name.includes('/') && !name.includes('\\')) {
          void inspectChild(join(dir, name))
        }
      })
    } catch (e) {
      const code = errCodeOf(e)
      if (isRoot || (code !== undefined && LIMIT_ERROR_CODES.has(code))) {
        failToFallback(e)
        return false
      }
      if (code !== undefined && IGNORED_SUBDIR_CODES.has(code)) {
        return false
      }
      return false
    }

    w.on('error', (e) => {
      if (watchers.get(dir) === w) watchers.delete(dir)
      try { w.close() } catch { /* already closed */ }
      if (closed) return
      const code = errCodeOf(e)
      if (isRoot || (code !== undefined && LIMIT_ERROR_CODES.has(code))) {
        failToFallback(e)
      }
    })

    watchers.set(dir, w)
    return true
  }

  const syncTree = async (dir: string, isRoot: boolean): Promise<void> => {
    if (closed) return
    if (!watchDir(dir, isRoot)) return
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (e) {
      const code = errCodeOf(e)
      if (code === 'ENOENT' && !isRoot) pruneSubtree(dir)
      return
    }
    for (const ent of entries) {
      if (closed) return
      if (isIgnoredVaultSegment(ent.name)) continue
      if (ent.isSymbolicLink() || !ent.isDirectory()) continue
      await syncTree(join(dir, ent.name), false)
    }
  }

  await syncTree(root, true)
  if (closed || fellBack || !watchers.has(root)) return undefined

  return {
    mode: 'per-dir',
    watchedCount: () => watchers.size,
    reconcileDirs(dirs: ReadonlySet<string>) {
      if (closed) return
      for (const watchedPath of [...watchers.keys()]) {
        if (watchedPath !== root && !dirs.has(watchedPath)) {
          const w = watchers.get(watchedPath)
          watchers.delete(watchedPath)
          try { w?.close() } catch { /* already closed */ }
        }
      }
      for (const dir of dirs) {
        if (closed) return
        if (dir === root || watchers.has(dir)) continue
        const rel = relative(root, dir)
        if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || ignoredFsEvent(rel)) continue
        watchDir(dir, false)
      }
    },
    close() {
      if (closed) return
      closeAll()
    },
  }
}
