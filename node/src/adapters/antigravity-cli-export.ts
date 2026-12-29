/**
 * Safe atomic export of forked Antigravity (`agy acp`) conversations into `~/.gemini/antigravity-cli`
 * so `agy --conversation <forkRef>` opens cleanly in any terminal even while the platform session
 * continues running in `~/.gemini/antigravity` (zero lock conflicts, zero hidden flags, zero Desktop pollution).
 *
 * Atomic snapshot-staging strategy adapted from Orca's `stageAntigravitySessionMigration`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 */
import { randomUUID } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join, resolve } from 'node:path'

const SAFE_AGY_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/
const SAFE_APP_DATA_DIR = /^[A-Za-z0-9._-]+$/
const DB_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const
const DEFAULT_CLI_APP_DATA_DIR = 'antigravity-cli'
const BUSY_ERR = 'Antigravity conversation files were modified concurrently while exporting; retry handoff'

export function isSafeAntigravityConversationId(id: string | undefined): id is string {
  return typeof id === 'string' && SAFE_AGY_ID.test(id)
}

export function isSafeAntigravityAppDataDir(dir: string | undefined): dir is string {
  return typeof dir === 'string' && dir !== '.' && dir !== '..' && SAFE_APP_DATA_DIR.test(dir)
}

function isFileMissing(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : ''
  return code === 'ENOENT' || code === 'ENOTDIR'
}

async function lstatSafe(path: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fs.lstat(path)
  } catch (err) {
    if (isFileMissing(err)) return null
    throw err
  }
}

async function lstatBigIntSafe(path: string): Promise<import('node:fs').BigIntStats | null> {
  try {
    return await fs.lstat(path, { bigint: true })
  } catch (err) {
    if (isFileMissing(err)) return null
    throw err
  }
}

async function assertNotSymlinkDir(dir: string, label: string): Promise<void> {
  const st = await lstatSafe(dir)
  if (!st) return
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Object.assign(new Error(`Refusing to access non-directory or symlink ${label}`), { code: 'E_VALIDATION' })
  }
}

async function snapDb(storeDir: string, conversationId: string): Promise<string> {
  const parts = await Promise.all(
    DB_SUFFIXES.map(async (sfx) => {
      const st = await lstatBigIntSafe(join(storeDir, 'conversations', `${conversationId}.db${sfx}`))
      return st?.isFile() ? `${sfx}:${st.size}:${st.mtimeNs}:${st.ino}` : `${sfx}:-`
    }),
  )
  return parts.join('|')
}

async function snapTree(dir: string): Promise<string | null> {
  const rootStat = await lstatSafe(dir)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null
  const lines: string[] = []
  const walk = async (cur: string, rel: string): Promise<void> => {
    const entries = (await fs.readdir(cur, { withFileTypes: true }).catch(() => []))
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(cur, entry.name)
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name
      const st = await lstatBigIntSafe(full)
      if (!st || st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        lines.push(`d:${nextRel}`)
        await walk(full, nextRel)
      } else if (st.isFile()) {
        lines.push(`f:${nextRel}:${st.size}:${st.mtimeNs}:${st.ino}`)
      }
    }
  }
  await walk(dir, '')
  return lines.join('\n')
}

async function copyDirNoSymlinks(srcDir: string, dstDir: string): Promise<void> {
  await fs.mkdir(dstDir, { recursive: true, mode: 0o700 })
  const entries = await fs.readdir(srcDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const src = join(srcDir, entry.name)
    const dst = join(dstDir, entry.name)
    const st = await lstatSafe(src)
    if (!st || st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      await copyDirNoSymlinks(src, dst)
    } else if (st.isFile()) {
      await fs.copyFile(src, dst, constants.COPYFILE_EXCL)
    }
  }
}

async function collectChildBrainIds(brainRoot: string, conversationId: string): Promise<string[]> {
  const childIds = new Set<string>()
  const subagentsDir = join(brainRoot, conversationId, '.system_generated', 'subagents')
  const subEntries = await fs.readdir(subagentsDir, { withFileTypes: true }).catch(() => [])
  for (const entry of subEntries) {
    if (entry.isFile() && entry.name.endsWith('.json')) {
      const id = entry.name.slice(0, -5)
      if (id !== conversationId && isSafeAntigravityConversationId(id)) childIds.add(id)
    }
  }
  const swarmFile = join(brainRoot, conversationId, '.system_generated', 'swarm', 'members.json')
  try {
    const st = await lstatSafe(swarmFile)
    if (st?.isFile() && !st.isSymbolicLink() && st.size <= 2 * 1024 * 1024) {
      const parsed = JSON.parse(await fs.readFile(swarmFile, 'utf8')) as unknown
      const members =
        parsed && typeof parsed === 'object' && Array.isArray((parsed as { members?: unknown }).members)
          ? (parsed as { members: unknown[] }).members
          : []
      for (const m of members) {
        const id = m && typeof m === 'object' ? (m as { id?: unknown }).id : undefined
        if (typeof id === 'string' && id !== conversationId && isSafeAntigravityConversationId(id)) {
          childIds.add(id)
        }
      }
    }
  } catch { /* ignore unreadable/absent swarm members */ }
  return [...childIds]
}

async function copyBrainDirAtomically(srcBrainRoot: string, dstBrainRoot: string, id: string): Promise<boolean> {
  const srcBrain = join(srcBrainRoot, id)
  const dstBrain = join(dstBrainRoot, id)
  const srcStat = await lstatSafe(srcBrain)
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isDirectory()) return false

  await fs.mkdir(dstBrainRoot, { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await snapTree(srcBrain)
    if (before === null) {
      if (attempt === 0) return false
      throw new Error(BUSY_ERR)
    }
    const tmpBrain = join(dstBrainRoot, `.${id}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`)
    try {
      await copyDirNoSymlinks(srcBrain, tmpBrain)
      if ((await snapTree(srcBrain)) === before) {
        const existingDst = await lstatSafe(dstBrain)
        if (existingDst?.isSymbolicLink()) {
          throw Object.assign(new Error('Refusing to overwrite symlink brain directory'), { code: 'E_VALIDATION' })
        }
        if (existingDst) {
          await fs.rm(dstBrain, { recursive: true, force: true })
        }
        await fs.rename(tmpBrain, dstBrain)
        return true
      }
    } catch (err) {
      await fs.rm(tmpBrain, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }
    await fs.rm(tmpBrain, { recursive: true, force: true }).catch(() => undefined)
  }
  throw new Error(BUSY_ERR)
}

/** Detect which local Antigravity app-data-dir holds `conversations/<conversationId>.db`. */
export async function detectAntigravityConversationStore(
  homeDir: string,
  conversationId: string,
  preferredAppDataDir?: string,
): Promise<string | undefined> {
  if (!homeDir || !isSafeAntigravityConversationId(conversationId)) return undefined
  const candidates = [...new Set(
    [preferredAppDataDir, 'antigravity', DEFAULT_CLI_APP_DATA_DIR].filter(isSafeAntigravityAppDataDir),
  )]
  for (const dirName of candidates) {
    const dbPath = join(homeDir, '.gemini', dirName, 'conversations', `${conversationId}.db`)
    const st = await lstatSafe(dbPath).catch(() => null)
    if (st?.isFile() && !st.isSymbolicLink()) return dirName
  }
  return undefined
}

export interface AntigravityCliExportOptions {
  homeDir: string
  sourceAppDataDir: string
  conversationId: string
  targetAppDataDir?: string | undefined
  platform?: NodeJS.Platform | undefined
}

export interface AntigravityCliExportResult {
  copied: boolean
  sameStore: boolean
  targetDbPath: string
  copiedBrainIds: string[]
  copiedAnnotations: boolean
}

/**
 * Atomically copy one forked Antigravity conversation (`conversations/<id>.db*`, `brain/<id>`, child brains,
 * and optional `annotations/<id>.pbtxt`) from `sourceAppDataDir` into `targetAppDataDir` (default `antigravity-cli`).
 */
export async function exportAntigravityConversationToCliStore(
  opts: AntigravityCliExportOptions,
): Promise<AntigravityCliExportResult> {
  const targetAppDataDir = opts.targetAppDataDir ?? DEFAULT_CLI_APP_DATA_DIR
  const platform = opts.platform ?? process.platform
  if (!opts.homeDir?.trim()) {
    throw Object.assign(new Error('Missing home directory for Antigravity CLI export'), { code: 'E_VALIDATION' })
  }
  if (!isSafeAntigravityConversationId(opts.conversationId)) {
    throw Object.assign(new Error('Invalid Antigravity conversation id'), { code: 'E_VALIDATION' })
  }
  if (!isSafeAntigravityAppDataDir(opts.sourceAppDataDir) || !isSafeAntigravityAppDataDir(targetAppDataDir)) {
    throw Object.assign(new Error('Invalid Antigravity app-data-dir'), { code: 'E_VALIDATION' })
  }

  const geminiDir = resolve(join(opts.homeDir, '.gemini'))
  const srcDir = resolve(join(geminiDir, opts.sourceAppDataDir))
  const dstDir = resolve(join(geminiDir, targetAppDataDir))
  const targetDbPath = join(dstDir, 'conversations', `${opts.conversationId}.db`)

  if (srcDir === dstDir) {
    const st = await lstatSafe(targetDbPath)
    if (!st?.isFile() || st.isSymbolicLink()) {
      throw Object.assign(new Error(`Forked conversation ${opts.conversationId} not found in ${targetAppDataDir}`), {
        code: 'E_NOT_FOUND',
      })
    }
    return {
      copied: false,
      sameStore: true,
      targetDbPath,
      copiedBrainIds: [],
      copiedAnnotations: false,
    }
  }

  await assertNotSymlinkDir(geminiDir, '.gemini')
  await assertNotSymlinkDir(srcDir, opts.sourceAppDataDir)
  await assertNotSymlinkDir(join(srcDir, 'conversations'), `${opts.sourceAppDataDir}/conversations`)
  await assertNotSymlinkDir(join(srcDir, 'brain'), `${opts.sourceAppDataDir}/brain`)
  await assertNotSymlinkDir(dstDir, targetAppDataDir)
  await assertNotSymlinkDir(join(dstDir, 'conversations'), `${targetAppDataDir}/conversations`)
  await assertNotSymlinkDir(join(dstDir, 'brain'), `${targetAppDataDir}/brain`)

  const srcDb = join(srcDir, 'conversations', `${opts.conversationId}.db`)
  const srcDbStat = await lstatSafe(srcDb)
  if (!srcDbStat?.isFile() || srcDbStat.isSymbolicLink()) {
    throw Object.assign(new Error(`Forked conversation ${opts.conversationId} not found in ${opts.sourceAppDataDir}`), {
      code: 'E_NOT_FOUND',
    })
  }

  await fs.mkdir(join(dstDir, 'conversations'), { recursive: true, mode: 0o700 })

  // 1. Copy brain/<id> and any subagent/swarm child brains (without ever touching source child brains).
  const copiedBrainIds: string[] = []
  const srcBrainRoot = join(srcDir, 'brain')
  const dstBrainRoot = join(dstDir, 'brain')
  if (await copyBrainDirAtomically(srcBrainRoot, dstBrainRoot, opts.conversationId)) {
    copiedBrainIds.push(opts.conversationId)
    for (const childId of await collectChildBrainIds(srcBrainRoot, opts.conversationId)) {
      if (await copyBrainDirAtomically(srcBrainRoot, dstBrainRoot, childId)) {
        copiedBrainIds.push(childId)
      }
    }
  }

  // 2. Copy optional annotations/<id>.pbtxt atomically.
  let copiedAnnotations = false
  const srcAnnot = join(srcDir, 'annotations', `${opts.conversationId}.pbtxt`)
  const annotStat = await lstatSafe(srcAnnot)
  if (annotStat?.isFile() && !annotStat.isSymbolicLink()) {
    const dstAnnotDir = join(dstDir, 'annotations')
    await assertNotSymlinkDir(dstAnnotDir, `${targetAppDataDir}/annotations`)
    await fs.mkdir(dstAnnotDir, { recursive: true, mode: 0o700 })
    const dstAnnot = join(dstAnnotDir, `${opts.conversationId}.pbtxt`)
    const tmpAnnot = `${dstAnnot}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`
    try {
      await fs.copyFile(srcAnnot, tmpAnnot, constants.COPYFILE_EXCL)
      if (platform !== 'win32') await fs.chmod(tmpAnnot, 0o600)
      await fs.rename(tmpAnnot, dstAnnot)
      copiedAnnotations = true
    } catch (err) {
      await fs.rm(tmpAnnot, { force: true }).catch(() => undefined)
      throw err
    }
  }

  // 3. Copy conversations/<id>.db + SQLite sidecars atomically under snapshot consistency.
  const dstConvDir = join(dstDir, 'conversations')
  const chmodPrivate = (p: string) => (platform === 'win32' ? Promise.resolve() : fs.chmod(p, 0o600))
  let dbCopied = false
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await snapDb(srcDir, opts.conversationId)
    const st = await lstatSafe(srcDb)
    if (!st?.isFile() || st.isSymbolicLink()) {
      throw Object.assign(new Error(`Forked conversation ${opts.conversationId} disappeared during export`), {
        code: 'E_NOT_FOUND',
      })
    }
    const tag = `${process.pid}-${randomUUID().slice(0, 8)}.tmp`
    const staged: Array<{ sfx: (typeof DB_SUFFIXES)[number]; tmp: string; dst: string }> = []
    let gone = false
    try {
      for (const sfx of DB_SUFFIXES) {
        const src = `${srcDb}${sfx}`
        const sStat = await lstatSafe(src)
        if (sfx !== '' && (!sStat?.isFile() || sStat.isSymbolicLink())) continue
        if (sfx === '' && (!sStat?.isFile() || sStat.isSymbolicLink())) {
          gone = true
          break
        }
        const tmp = join(dstConvDir, `${opts.conversationId}.db${sfx}.${tag}`)
        try {
          await fs.copyFile(src, tmp, constants.COPYFILE_EXCL)
        } catch (err) {
          if (isFileMissing(err)) {
            gone = true
            break
          }
          throw err
        }
        await chmodPrivate(tmp)
        if (sfx === '') {
          await fs.utimes(tmp, st.atime, st.mtime)
        }
        staged.push({ sfx, tmp, dst: `${targetDbPath}${sfx}` })
      }
      if (!gone && (await snapDb(srcDir, opts.conversationId)) === before) {
        const present = new Set(staged.map((f) => f.sfx))
        for (const sfx of DB_SUFFIXES) {
          if (sfx !== '' && !present.has(sfx)) {
            await fs.rm(`${targetDbPath}${sfx}`, { force: true })
          }
        }
        for (const f of staged) {
          if (f.sfx !== '') await fs.rename(f.tmp, f.dst)
        }
        const main = staged.find((f) => f.sfx === '')
        if (main) await fs.rename(main.tmp, main.dst)
        dbCopied = true
        break
      }
    } catch (err) {
      await Promise.all(staged.map((f) => fs.rm(f.tmp, { force: true }).catch(() => undefined)))
      throw err
    }
    await Promise.all(staged.map((f) => fs.rm(f.tmp, { force: true }).catch(() => undefined)))
  }

  if (!dbCopied) {
    throw new Error(BUSY_ERR)
  }

  return {
    copied: true,
    sameStore: false,
    targetDbPath,
    copiedBrainIds,
    copiedAnnotations,
  }
}

interface SqliteStatement {
  run(...params: unknown[]): unknown
  all(...params: unknown[]): Array<Record<string, unknown>>
}

interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
}

type DatabaseSyncCtor = new (path: string) => SqliteDatabase

let cachedDbCtor: DatabaseSyncCtor | null | undefined

async function getDatabaseSync(): Promise<DatabaseSyncCtor | null> {
  if (cachedDbCtor !== undefined) return cachedDbCtor
  try {
    const mod = (await import('node:sqlite')) as { DatabaseSync?: DatabaseSyncCtor }
    cachedDbCtor = typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null
  } catch {
    cachedDbCtor = null
  }
  return cachedDbCtor
}

/**
 * Best-effort cleanup of the temporary forked conversation inside `sourceAppDataDir` after it has been
 * committed to `antigravity-cli`, so Antigravity Desktop's sidebar stays free of terminal-only forks.
 * Never deletes `protectedParentId`, never deletes `targetAppDataDir`, and never deletes child brain folders.
 */
export async function cleanupAntigravitySourceFork(opts: {
  homeDir: string
  sourceAppDataDir: string
  conversationId: string
  protectedParentId: string
  targetAppDataDir?: string | undefined
}): Promise<void> {
  const targetAppDataDir = opts.targetAppDataDir ?? DEFAULT_CLI_APP_DATA_DIR
  if (!opts.homeDir?.trim()) return
  if (!isSafeAntigravityConversationId(opts.conversationId)) return
  if (opts.conversationId === opts.protectedParentId) return
  if (!isSafeAntigravityAppDataDir(opts.sourceAppDataDir) || !isSafeAntigravityAppDataDir(targetAppDataDir)) return

  const srcDir = resolve(join(opts.homeDir, '.gemini', opts.sourceAppDataDir))
  const dstDir = resolve(join(opts.homeDir, '.gemini', targetAppDataDir))
  if (srcDir === dstDir) return

  const base = join(srcDir, 'conversations', `${opts.conversationId}.db`)
  await Promise.all([
    ...DB_SUFFIXES.map((sfx) => fs.rm(`${base}${sfx}`, { force: true }).catch(() => undefined)),
    fs.rm(join(srcDir, 'brain', opts.conversationId), { recursive: true, force: true }).catch(() => undefined),
    fs.rm(join(srcDir, 'annotations', `${opts.conversationId}.pbtxt`), { force: true }).catch(() => undefined),
  ])

  const sumPath = join(srcDir, 'conversation_summaries.db')
  if (!existsSync(sumPath)) return
  const DbCtor = await getDatabaseSync()
  if (!DbCtor) return
  let db: SqliteDatabase | undefined
  try {
    db = new DbCtor(sumPath)
    db.exec('PRAGMA busy_timeout = 3000')
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_summaries'`).all()
    if (tables.length > 0) {
      db.prepare(`DELETE FROM conversation_summaries WHERE conversation_id = ?`).run(opts.conversationId)
    }
  } catch { /* best-effort cleanup */ } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

function shellQuotePath(dir: string): string {
  if (dir === '~') return '"$HOME"'
  if (dir.startsWith('~/')) return `"$HOME"/${shellQuote(dir.slice(2))}`
  return shellQuote(dir)
}

/** Build the shell-safe terminal command to open a forked Antigravity conversation in `agy` CLI. */
export function buildAntigravityForkTerminalCommand(opts: {
  forkRef: string
  cwd?: string | undefined
  resumeCommand?: string | undefined
}): string {
  const cleanResume = opts.resumeCommand?.trim()
  const cliCmd = cleanResume && !/[\r\n\0]/.test(cleanResume) && cleanResume.includes('{{sessionId}}')
    ? cleanResume.replaceAll('{{sessionId}}', shellQuote(opts.forkRef))
    : `agy --conversation ${shellQuote(opts.forkRef)}`
  const cwd = opts.cwd?.trim()
  if (cwd && !/[\r\n\0]/.test(cwd)) {
    return `cd ${shellQuotePath(cwd)} && ${cliCmd}`
  }
  return cliCmd
}

/** Export a forked Antigravity conversation on a remote SSH host when `sourceAppDataDir !== 'antigravity-cli'`. */
export async function exportAntigravityConversationRemote(opts: {
  exec: (req: { command: string; args: string[]; env?: Record<string, string>; timeoutMs?: number }) => Promise<{ code: number | null; stdout: string; stderr: string }>
  sourceAppDataDir: string
  conversationId: string
  protectedParentId: string
  env?: Record<string, string> | undefined
  targetAppDataDir?: string | undefined
}): Promise<void> {
  const targetAppDataDir = opts.targetAppDataDir ?? DEFAULT_CLI_APP_DATA_DIR
  if (!isSafeAntigravityConversationId(opts.conversationId)) {
    throw Object.assign(new Error('Invalid Antigravity conversation id'), { code: 'E_VALIDATION' })
  }
  if (!isSafeAntigravityAppDataDir(opts.sourceAppDataDir) || !isSafeAntigravityAppDataDir(targetAppDataDir)) {
    throw Object.assign(new Error('Invalid Antigravity app-data-dir'), { code: 'E_VALIDATION' })
  }
  if (opts.sourceAppDataDir === targetAppDataDir) return
  const id = opts.conversationId
  const src = `"$HOME/.gemini/${opts.sourceAppDataDir}"`
  const dst = `"$HOME/.gemini/${targetAppDataDir}"`
  const cleanupPart = opts.conversationId !== opts.protectedParentId
    ? `rm -rf ${src}/conversations/${id}.db ${src}/conversations/${id}.db-wal ${src}/conversations/${id}.db-shm ${src}/conversations/${id}.db-journal ${src}/brain/${id} ${src}/annotations/${id}.pbtxt`
    : ':'
  const script = [
    'set -eu',
    `[ -f ${src}/conversations/${id}.db ]`,
    `mkdir -p ${dst}/conversations ${dst}/brain ${dst}/annotations`,
    `if [ -d ${src}/brain/${id} ]; then rm -rf ${dst}/brain/${id} && cp -R ${src}/brain/${id} ${dst}/brain/${id}; fi`,
    `if [ -f ${src}/annotations/${id}.pbtxt ]; then cp ${src}/annotations/${id}.pbtxt ${dst}/annotations/${id}.pbtxt; fi`,
    `for s in '' -wal -shm -journal; do if [ -f ${src}/conversations/${id}.db"$s" ]; then cp ${src}/conversations/${id}.db"$s" ${dst}/conversations/${id}.db"$s".tmp.$$; else rm -f ${dst}/conversations/${id}.db"$s"; fi; done`,
    `for s in -wal -shm -journal ''; do if [ -f ${dst}/conversations/${id}.db"$s".tmp.$$ ]; then mv ${dst}/conversations/${id}.db"$s".tmp.$$ ${dst}/conversations/${id}.db"$s"; fi; done`,
    cleanupPart,
  ].join(' && ')
  const res = await opts.exec({
    command: '/bin/sh',
    args: ['-c', script],
    ...(opts.env ? { env: opts.env } : {}),
    timeoutMs: 20_000,
  })
  if (res.code !== 0) {
    throw new Error(`Remote Antigravity CLI export failed: ${(res.stderr || res.stdout || `exit ${String(res.code)}`).trim().slice(0, 300)}`)
  }
}
