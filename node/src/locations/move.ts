/**
 * Moving a data directory (data-locations §4). Copy into a hidden sibling staging directory that carries a marker,
 * rename to the final name only when whole, keep the old directory untouched. Modelled on DS-Bot app/src/move-data.mjs +
 * copy-tree.mjs (Apache-2.0); re-written in TypeScript with a small tree walker that re-creates symlinks.
 */
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, rename, rm, rmdir, writeFile, copyFile, readdir, lstat, readlink, symlink, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { APP_MARKER } from './validate.ts'
import { real, within } from './paths.ts'
import { freeBytes } from './store.ts'

const STAGE_MARK = '.anywhereai-moving'

export class MoveError extends Error {
  readonly reason: 'full' | 'permission' | 'inUse' | 'aborted' | 'other'
  constructor(reason: MoveError['reason'], message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'MoveError'
    this.reason = reason
  }
}
const reasonOf = (e: unknown): MoveError['reason'] => {
  const code = (e as { code?: unknown })?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'full'
  if (code === 'EACCES' || code === 'EPERM') return 'permission'
  if (code === 'EBUSY') return 'inUse'
  return 'other'
}

/** Total bytes of regular files under `dir` (symlinks not followed). */
export async function treeSize(dir: string): Promise<number> {
  let total = 0
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) total += await treeSize(p)
    else if (e.isFile()) total += (await lstat(p)).size
  }
  return total
}

export interface CopyOptions { signal?: AbortSignal | undefined; onFile?: ((bytes: number) => void) | undefined; leave?: ((relPath: string) => boolean) | undefined }

async function copyDir(from: string, into: string, roots: readonly string[], finalRoot: string, opts: CopyOptions, base: string): Promise<void> {
  opts.signal?.throwIfAborted()
  await mkdir(into, { recursive: true })
  for (const e of await readdir(from, { withFileTypes: true })) {
    opts.signal?.throwIfAborted()
    const src = join(from, e.name)
    const dst = join(into, e.name)
    const rel = relative(base, src)
    if (opts.leave?.(rel)) continue
    if (e.isSymbolicLink()) {
      // A link inside the copied tree keeps meaning inside the copy; one leading outside stays as it was (absolute).
      const text = await readlink(src)
      const target = resolve(dirname(src), text)
      const root = roots.find((r) => within(target, r))
      const inside = root === undefined ? target : join(finalRoot, relative(root, target))
      const isDir = await stat(src).then((s) => s.isDirectory(), () => false)
      await symlink(root !== undefined && !isAbsolute(text) ? text : inside, dst, isDir ? 'dir' : 'file')
    } else if (e.isDirectory()) await copyDir(src, dst, roots, finalRoot, opts, base)
    else if (e.isFile()) {
      opts.onFile?.((await lstat(src)).size)
      await copyFile(src, dst)
    }
  }
}

export interface MoveOptions {
  signal?: AbortSignal
  /** Reserve this much extra free space beyond the data size (default 64 MiB). */
  reserveBytes?: number
  /** Override for tests. */
  freeBytesFn?: (path: string) => number
  onProgress?: (copied: number, total: number) => void
}
export interface MoveResult { from: string; to: string; bytes: number; oldKept: true }

/**
 * Copy `from` to `to` (new or empty). Never deletes `from`. Throws MoveError('full') BEFORE copying when free space is short.
 * The caller must have validated `to` with validateLocation() and paused the node/sync.
 */
export async function moveData(from: string, to: string, opts: MoveOptions = {}): Promise<MoveResult> {
  const src = real(from)
  const dest = resolve(to)
  const parent = dirname(dest)
  await mkdir(parent, { recursive: true })
  const bytes = existsSync(src) ? await treeSize(src) : 0
  const free = (opts.freeBytesFn ?? freeBytes)(parent)
  if (free < bytes + (opts.reserveBytes ?? 64 * 1024 * 1024)) {
    throw new MoveError('full', `not enough free space: need ${String(bytes)} bytes, have ${String(free)}`)
  }
  // A killed run can leave its staging folder: only ones carrying our mark are removed.
  const stagingName = new RegExp(`^\\.${basename(dest).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.moving-\\d+$`)
  for (const name of readdirSync(parent).filter((n) => stagingName.test(n) && existsSync(join(parent, n, STAGE_MARK)))) {
    await rm(join(parent, name), { recursive: true, force: true, maxRetries: 3 })
  }
  const stage = join(parent, `.${basename(dest)}.moving-${String(Date.now())}`)
  await mkdir(stage)
  let copied = 0
  try {
    await writeFile(join(stage, STAGE_MARK), '')
    if (existsSync(src)) {
      await copyDir(src, stage, [...new Set([resolve(from), src])], dest, {
        signal: opts.signal,
        onFile: (n) => { copied += n; opts.onProgress?.(copied, bytes) },
        leave: (rel) => /^[^/\\]*\.lock$/.test(rel),
      }, src)
    }
    opts.signal?.throwIfAborted()
    await writeFile(join(stage, APP_MARKER), '')
    if (existsSync(dest)) await rmdir(dest) // validated empty-or-ours; rmdir refuses a non-empty directory
    await rename(stage, dest)
  } catch (e) {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 })
    if (opts.signal?.aborted) throw new MoveError('aborted', 'move aborted', { cause: e })
    if (e instanceof MoveError) throw e
    throw new MoveError(reasonOf(e), e instanceof Error ? e.message : String(e), { cause: e })
  }
  await rm(join(dest, STAGE_MARK), { force: true })
  return { from: src, to: dest, bytes, oldKept: true }
}
