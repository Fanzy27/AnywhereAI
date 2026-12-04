/**
 * Zero-dependency browser `.zip` & directory reader for Obsidian vault imports.
 * Uses `DataView` for Central Directory / Local File Header parsing and native
 * `DecompressionStream('deflate-raw')` (method 8) + raw slice (method 0).
 */

export type ZipErrorCode =
  | 'E_ZIP_INVALID'
  | 'E_ZIP_ENCRYPTED'
  | 'E_ZIP_ZIP64'
  | 'E_ZIP_UNSUPPORTED_METHOD'
  | 'E_ZIP_UNSUPPORTED_RUNTIME'
  | 'E_ZIP_LIMIT'

export const MAX_ZIP_ARCHIVE_BYTES = 25 * 1024 * 1024      // 25 MiB archive payload cap (matches server obsidian-zip.ts)
export const MAX_ZIP_ENTRIES = 5_000                       // 5,000 entries cap
export const MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024 // 64 MiB cumulative uncompressed cap
export const MAX_ZIP_BOMB_RATIO = 100                      // reject >100:1 expansion on large entries/archives
export const MIN_RATIO_CHECK_ENTRY_BYTES = 256 * 1024
export const MIN_RATIO_CHECK_TOTAL_BYTES = 1024 * 1024

export interface ZipParseLimits {
  maxArchiveBytes?: number
  maxEntries?: number
  maxUncompressedBytes?: number
  maxCompressionRatio?: number
  minRatioCheckEntryBytes?: number
  minRatioCheckTotalBytes?: number
}

const KNOWN_VAULT_ROOTS = new Set([
  'daily', 'journal', '10_journal', '日记', '日志',
  'projects', 'project', '20_projects', '项目',
  'people', 'contacts', '人物', '联系人',
  'inbox', 'tasks', '00_inbox', '收集箱', '待办',
  'papers', 'literature', '文献', '论文',
  'areas', '40_areas', '领域',
  'research', 'knowledge', '30_research', 'notes', '知识库', '研究',
  '_private', 'private', 'sealed', '.obsidian',
])

export class ZipError extends Error {
  readonly code: ZipErrorCode
  constructor(code: ZipErrorCode, message: string) {
    super(message)
    this.name = 'ZipError'
    this.code = code
  }
}

export interface ZipEntry {
  path: string
  bytes: Uint8Array
  method: number
  uncompressedSize: number
  mtimeMs?: number
}

export interface VaultTextFile {
  path: string
  content: string
  sizeBytes: number
  mtimeMs?: number
}

export interface VaultBinaryFile {
  path: string
  bytes: Uint8Array
  mediaType: string
  sizeBytes: number
  mtimeMs?: number
}

export interface ParsedVault {
  textFiles: VaultTextFile[]
  binaryFiles: VaultBinaryFile[]
  ignoredCount: number
}

const EOCD_SIG = 0x06054b50
const ZIP64_LOCATOR_SIG = 0x07064b50
const CD_SIG = 0x02014b50
const LH_SIG = 0x04034b50

const IGNORED_DIRS = new Set(['.obsidian', '.git', '.trash', 'node_modules', '__MACOSX'])
const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  csv: 'text/csv',
  json: 'application/json',
  txt: 'text/plain',
}

function dosDateTimeToMs(time: number, date: number): number | undefined {
  if (!time && !date) return undefined
  const sec = (time & 0x1f) * 2
  const min = (time >> 5) & 0x3f
  const hour = (time >> 11) & 0x1f
  const day = date & 0x1f
  const month = ((date >> 5) & 0x0f) - 1
  const year = ((date >> 9) & 0x7f) + 1980
  if (day < 1 || month < 0 || month > 11) return undefined
  return Date.UTC(year, month, day, hour, min, sec)
}

function toBytes(input: ArrayBuffer | Uint8Array): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input)
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
}

async function inflateRaw(
  compressed: Uint8Array,
  budget: { maxBytes: number; maxRatio: number; minRatioEntryBytes: number },
): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new ZipError('E_ZIP_UNSUPPORTED_RUNTIME', 'DecompressionStream is unavailable in this environment')
  }
  const ds = new DecompressionStream('deflate-raw')
  const copy = new Uint8Array(compressed.byteLength)
  copy.set(compressed)
  const stream = new Blob([copy]).stream().pipeThrough(ds)
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > budget.maxBytes) {
          try { await reader.cancel('decompression size limit exceeded') } catch { /* ignore */ }
          throw new ZipError('E_ZIP_LIMIT', 'Archive uncompressed size exceeds limit')
        }
        if (
          budget.maxRatio > 0
          && compressed.byteLength > 0
          && total > budget.minRatioEntryBytes
          && total / compressed.byteLength > budget.maxRatio
        ) {
          try { await reader.cancel('compression ratio limit exceeded') } catch { /* ignore */ }
          throw new ZipError('E_ZIP_LIMIT', 'Zip entry exceeds compression ratio limit (possible zip bomb)')
        }
        chunks.push(value)
      }
    }
  } catch (e) {
    try { await reader.cancel() } catch { /* ignore */ }
    if (e instanceof ZipError) throw e
    throw new ZipError('E_ZIP_INVALID', e instanceof Error ? e.message : 'Failed to inflate zip entry')
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

/**
 * Parse a standard PKZIP archive supporting method 0 (store) and method 8 (deflate-raw).
 * Rejects encrypted archives, Zip64 archives, unsupported compression methods, and zip bombs explicitly.
 */
export async function parseZip(input: ArrayBuffer | Uint8Array, limits: ZipParseLimits = {}): Promise<ZipEntry[]> {
  const maxArchiveBytes = limits.maxArchiveBytes ?? MAX_ZIP_ARCHIVE_BYTES
  const maxEntries = limits.maxEntries ?? MAX_ZIP_ENTRIES
  const maxUncompressedBytes = limits.maxUncompressedBytes ?? MAX_ZIP_UNCOMPRESSED_BYTES
  const maxRatio = limits.maxCompressionRatio ?? MAX_ZIP_BOMB_RATIO
  const minRatioEntryBytes = limits.minRatioCheckEntryBytes ?? MIN_RATIO_CHECK_ENTRY_BYTES
  const minRatioTotalBytes = limits.minRatioCheckTotalBytes ?? MIN_RATIO_CHECK_TOTAL_BYTES

  const bytes = toBytes(input)
  if (bytes.byteLength < 22) {
    throw new ZipError('E_ZIP_INVALID', 'File is too small to be a .zip archive')
  }
  if (bytes.byteLength > maxArchiveBytes) {
    throw new ZipError('E_ZIP_LIMIT', `Archive exceeds ${Math.round(maxArchiveBytes / (1024 * 1024))} MiB size limit`)
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  const minEocd = Math.max(0, bytes.byteLength - 65_557)
  let eocd = -1
  for (let i = bytes.byteLength - 22; i >= minEocd; i--) {
    if (dv.getUint32(i, true) === EOCD_SIG) {
      const commentLen = dv.getUint16(i + 20, true)
      if (i + 22 + commentLen === bytes.byteLength) {
        eocd = i
        break
      }
      if (eocd < 0) eocd = i
    }
  }
  if (eocd < 0) {
    throw new ZipError('E_ZIP_INVALID', 'Missing zip End of Central Directory')
  }

  if (eocd >= 20 && dv.getUint32(eocd - 20, true) === ZIP64_LOCATOR_SIG) {
    throw new ZipError('E_ZIP_ZIP64', 'Zip64 archives are not supported')
  }

  const diskNum = dv.getUint16(eocd + 4, true)
  const cdDisk = dv.getUint16(eocd + 6, true)
  const diskEntries = dv.getUint16(eocd + 8, true)
  const totalEntries = dv.getUint16(eocd + 10, true)
  const cdSize = dv.getUint32(eocd + 12, true)
  const cdOffset = dv.getUint32(eocd + 16, true)

  if (
    diskNum === 0xffff || cdDisk === 0xffff || diskEntries === 0xffff || totalEntries === 0xffff
    || cdSize === 0xffffffff || cdOffset === 0xffffffff
  ) {
    throw new ZipError('E_ZIP_ZIP64', 'Zip64 archives are not supported')
  }
  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new ZipError('E_ZIP_INVALID', 'Multi-disk zip archives are not supported')
  }
  if (totalEntries > maxEntries) {
    throw new ZipError('E_ZIP_LIMIT', `Archive has too many entries (max ${maxEntries})`)
  }
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new ZipError('E_ZIP_INVALID', 'Corrupted zip central directory bounds')
  }

  const decoder = new TextDecoder('utf-8', { fatal: false })
  const entries: ZipEntry[] = []
  let totalUncompressed = 0
  let totalCompressed = 0
  let pos = cdOffset

  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > bytes.byteLength || dv.getUint32(pos, true) !== CD_SIG) {
      throw new ZipError('E_ZIP_INVALID', `Invalid central directory header at entry ${idx}`)
    }
    const flags = dv.getUint16(pos + 8, true)
    const method = dv.getUint16(pos + 10, true)
    const modTime = dv.getUint16(pos + 12, true)
    const modDate = dv.getUint16(pos + 14, true)
    const compSize = dv.getUint32(pos + 20, true)
    const uncompSize = dv.getUint32(pos + 24, true)
    const nameLen = dv.getUint16(pos + 28, true)
    const extraLen = dv.getUint16(pos + 30, true)
    const commentLen = dv.getUint16(pos + 32, true)
    const localOffset = dv.getUint32(pos + 42, true)

    if (pos + 46 + nameLen + extraLen + commentLen > bytes.byteLength) {
      throw new ZipError('E_ZIP_INVALID', 'Truncated central directory entry')
    }
    const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLen)
    const rawName = decoder.decode(nameBytes)
    pos += 46 + nameLen + extraLen + commentLen

    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError('E_ZIP_ZIP64', 'Zip64 entries are not supported')
    }
    if ((flags & 0x1) !== 0) {
      throw new ZipError('E_ZIP_ENCRYPTED', 'Encrypted .zip archives are not supported')
    }

    // Skip directory entries
    if (rawName.endsWith('/')) continue

    if (method !== 0 && method !== 8) {
      throw new ZipError('E_ZIP_UNSUPPORTED_METHOD', `Unsupported zip compression method ${method}`)
    }

    if (localOffset + 30 > bytes.byteLength || dv.getUint32(localOffset, true) !== LH_SIG) {
      throw new ZipError('E_ZIP_INVALID', `Invalid local file header for ${rawName}`)
    }
    const lhNameLen = dv.getUint16(localOffset + 26, true)
    const lhExtraLen = dv.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > bytes.byteLength) {
      throw new ZipError('E_ZIP_INVALID', `Truncated file payload for ${rawName}`)
    }

    const remainingBudget = maxUncompressedBytes - totalUncompressed
    if (remainingBudget < 0 || uncompSize > remainingBudget) {
      throw new ZipError('E_ZIP_LIMIT', 'Archive uncompressed size exceeds 64 MiB limit')
    }
    if (method === 0 && compSize !== uncompSize) {
      throw new ZipError('E_ZIP_INVALID', `Corrupted stored entry size mismatch for ${rawName}`)
    }
    if (maxRatio > 0 && compSize > 0 && uncompSize > minRatioEntryBytes && uncompSize / compSize > maxRatio) {
      throw new ZipError('E_ZIP_LIMIT', `Zip entry "${rawName}" exceeds compression ratio limit (possible zip bomb)`)
    }

    const compSlice = bytes.subarray(dataStart, dataEnd)
    let data: Uint8Array
    if (method === 0) {
      if (compSlice.byteLength > remainingBudget) {
        throw new ZipError('E_ZIP_LIMIT', 'Archive uncompressed size exceeds 64 MiB limit')
      }
      data = new Uint8Array(compSlice)
    } else {
      data = await inflateRaw(compSlice, {
        maxBytes: remainingBudget,
        maxRatio,
        minRatioEntryBytes,
      })
      if (uncompSize > 0 && data.byteLength !== uncompSize) {
        throw new ZipError('E_ZIP_INVALID', `Decompressed size mismatch for ${rawName}`)
      }
    }

    if (maxRatio > 0 && compSize > 0 && data.byteLength > minRatioEntryBytes && data.byteLength / compSize > maxRatio) {
      throw new ZipError('E_ZIP_LIMIT', `Zip entry "${rawName}" exceeds compression ratio limit (possible zip bomb)`)
    }
    totalUncompressed += data.byteLength
    totalCompressed += compSize
    if (totalUncompressed > maxUncompressedBytes) {
      throw new ZipError('E_ZIP_LIMIT', 'Archive uncompressed size exceeds 64 MiB limit')
    }
    if (maxRatio > 0 && totalCompressed > 0 && totalUncompressed > minRatioTotalBytes && totalUncompressed / totalCompressed > maxRatio) {
      throw new ZipError('E_ZIP_LIMIT', 'Archive exceeds compression ratio limit (possible zip bomb)')
    }

    entries.push({
      path: normalizeRelPath(rawName),
      bytes: data,
      method,
      uncompressedSize: data.byteLength,
      mtimeMs: dosDateTimeToMs(modTime, modDate),
    })
  }

  return entries
}

export function isIgnoredVaultPath(rawPath: string): boolean {
  const path = normalizeRelPath(rawPath)
  if (!path) return true
  const segs = path.split('/').filter(Boolean)
  if (segs.length === 0) return true
  for (const seg of segs) {
    if (seg === '.' || seg === '..') return true
    if (IGNORED_DIRS.has(seg)) return true
    if (seg.startsWith('.')) return true
  }
  const base = segs[segs.length - 1]!
  if (IGNORED_FILES.has(base)) return true
  if (base.startsWith('~$') || /\.tmp$/i.test(base)) return true
  return false
}

export function mediaTypeForPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

export function isVaultTextPath(path: string): boolean {
  return /\.(md|base)$/i.test(path)
}

/**
 * Detect a single non-canonical top-level wrapper folder (ignoring `__MACOSX/` and OS metadata files),
 * matching server-side `obsidian-zip.ts` regardless of whether `.obsidian/` is present.
 */
export function stripSingleObsidianRoot(paths: readonly string[]): string | null {
  const roots = new Set<string>()
  for (const raw of paths) {
    const p = normalizeRelPath(raw)
    if (!p) continue
    const segs = p.split('/').filter(Boolean)
    if (segs.length === 0) continue
    if (segs.some((s) => s === '__MACOSX')) continue
    const base = segs[segs.length - 1]!
    if (IGNORED_FILES.has(base) || base.startsWith('._')) continue
    if (segs.length < 2) return null
    roots.add(segs[0]!)
    if (roots.size > 1) return null
  }
  if (roots.size !== 1) return null
  const onlyRoot = [...roots][0]!
  if (KNOWN_VAULT_ROOTS.has(onlyRoot.toLowerCase())) return null
  return onlyRoot
}

function classifyEntries(
  items: { path: string; bytes: () => Promise<Uint8Array> | Uint8Array; mtimeMs?: number }[],
): Promise<ParsedVault> {
  return (async () => {
    const textDecoder = new TextDecoder('utf-8', { fatal: false })
    const textFiles: VaultTextFile[] = []
    const binaryFiles: VaultBinaryFile[] = []
    let ignoredCount = 0

    for (const item of items) {
      const path = normalizeRelPath(item.path)
      if (isIgnoredVaultPath(path)) {
        ignoredCount++
        continue
      }
      const bytes = await item.bytes()
      if (isVaultTextPath(path)) {
        textFiles.push({
          path,
          content: textDecoder.decode(bytes),
          sizeBytes: bytes.byteLength,
          ...(item.mtimeMs !== undefined ? { mtimeMs: item.mtimeMs } : {}),
        })
      } else {
        binaryFiles.push({
          path,
          bytes,
          mediaType: mediaTypeForPath(path),
          sizeBytes: bytes.byteLength,
          ...(item.mtimeMs !== undefined ? { mtimeMs: item.mtimeMs } : {}),
        })
      }
    }

    textFiles.sort((a, b) => a.path.localeCompare(b.path))
    binaryFiles.sort((a, b) => a.path.localeCompare(b.path))
    return { textFiles, binaryFiles, ignoredCount }
  })()
}

/** Read an Obsidian `.zip` archive into filtered Markdown/`.base` text files and binary attachments. */
export async function readZipVault(input: ArrayBuffer | Uint8Array, limits?: ZipParseLimits): Promise<ParsedVault> {
  const entries = await parseZip(input, limits)
  const wrapper = stripSingleObsidianRoot(entries.map((e) => e.path))
  return classifyEntries(
    entries.map((e) => ({
      path: wrapper && e.path.startsWith(wrapper + '/') ? e.path.slice(wrapper.length + 1) : e.path,
      bytes: () => e.bytes,
      mtimeMs: e.mtimeMs,
    })),
  )
}

/** Read files selected from `<input type="file" webkitdirectory multiple />`. */
export async function readFileListVault(files: FileList | readonly File[]): Promise<ParsedVault> {
  const list = Array.from(files)
  const hasRelative = list.some((f) => Boolean(f.webkitRelativePath))
  return classifyEntries(
    list.map((f) => {
      let rel = f.webkitRelativePath || f.name
      if (hasRelative && rel.includes('/')) {
        rel = rel.slice(rel.indexOf('/') + 1)
      }
      return {
        path: rel,
        bytes: async () => new Uint8Array(await f.arrayBuffer()),
        mtimeMs: f.lastModified || undefined,
      }
    }),
  )
}

interface FsEntry {
  isFile: boolean
  isDirectory: boolean
  name: string
  fullPath?: string
}
interface FsFileEntry extends FsEntry {
  file(cb: (f: File) => void, err?: (e: unknown) => void): void
}
interface FsDirReader {
  readEntries(cb: (entries: FsEntry[]) => void, err?: (e: unknown) => void): void
}
interface FsDirEntry extends FsEntry {
  createReader(): FsDirReader
}

async function readEntryFiles(entry: FsEntry, prefix: string, out: { path: string; file: File }[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FsFileEntry).file(resolve, reject))
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    out.push({ path, file })
    return
  }
  if (entry.isDirectory) {
    if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) return
    const reader = (entry as FsDirEntry).createReader()
    const children: FsEntry[] = []
    for (;;) {
      const batch = await new Promise<FsEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
      if (!batch.length) break
      children.push(...batch)
    }
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
    for (const child of children) {
      await readEntryFiles(child, nextPrefix, out)
    }
  }
}

/** Read a dropped `.zip` file or dropped vault folder via `DataTransfer`. */
export async function readDataTransferVault(dt: DataTransfer): Promise<ParsedVault> {
  const items = dt.items ? Array.from(dt.items) : []
  const entries: FsEntry[] = []
  for (const it of items) {
    const raw = (it as DataTransferItem & { webkitGetAsEntry?: () => unknown }).webkitGetAsEntry?.() as FsEntry | null | undefined
    if (raw) entries.push(raw)
  }

  if (entries.length === 1 && entries[0]!.isDirectory) {
    const collected: { path: string; file: File }[] = []
    const root = entries[0]! as FsDirEntry
    const reader = root.createReader()
    const children: FsEntry[] = []
    for (;;) {
      const batch = await new Promise<FsEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
      if (!batch.length) break
      children.push(...batch)
    }
    for (const child of children) {
      await readEntryFiles(child, '', collected)
    }
    return classifyEntries(
      collected.map((c) => ({
        path: c.path,
        bytes: async () => new Uint8Array(await c.file.arrayBuffer()),
        mtimeMs: c.file.lastModified || undefined,
      })),
    )
  }

  if (entries.length > 0 && entries.some((e) => e.isDirectory)) {
    const collected: { path: string; file: File }[] = []
    for (const e of entries) await readEntryFiles(e, '', collected)
    return classifyEntries(
      collected.map((c) => ({
        path: c.path,
        bytes: async () => new Uint8Array(await c.file.arrayBuffer()),
        mtimeMs: c.file.lastModified || undefined,
      })),
    )
  }

  const files = Array.from(dt.files ?? [])
  if (files.length === 1 && /\.zip$/i.test(files[0]!.name)) {
    return readZipVault(await files[0]!.arrayBuffer())
  }
  return readFileListVault(files)
}

const EMBED_WIKILINK_RE = /!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g
const MD_LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

function extractAttachmentTargets(content: string): string[] {
  const targets: string[] = []
  for (const m of content.matchAll(EMBED_WIKILINK_RE)) {
    const raw = m[1]?.trim()
    if (raw) targets.push(raw)
  }
  for (const m of content.matchAll(MD_LINK_RE)) {
    const raw = m[1]?.trim()
    if (!raw || /^(https?:|mailto:|data:|#)/i.test(raw)) continue
    try {
      targets.push(decodeURIComponent(raw.split('#')[0] ?? raw))
    } catch {
      targets.push(raw.split('#')[0] ?? raw)
    }
  }
  return targets
}

/** Filter binary files to images/PDFs/attachments referenced from `.md` notes. */
export function findReferencedAttachments(
  textFiles: readonly VaultTextFile[],
  binaryFiles: readonly VaultBinaryFile[],
): VaultBinaryFile[] {
  if (!binaryFiles.length || !textFiles.length) return []
  const byLowerPath = new Map<string, VaultBinaryFile>()
  const byLowerBase = new Map<string, VaultBinaryFile[]>()
  for (const bf of binaryFiles) {
    const lc = bf.path.toLowerCase()
    byLowerPath.set(lc, bf)
    const base = lc.split('/').pop() ?? lc
    const arr = byLowerBase.get(base) ?? []
    arr.push(bf)
    byLowerBase.set(base, arr)
  }

  const matched = new Set<VaultBinaryFile>()
  for (const tf of textFiles) {
    if (!/\.md$/i.test(tf.path)) continue
    const dir = tf.path.includes('/') ? tf.path.slice(0, tf.path.lastIndexOf('/')) : ''
    for (const rawTarget of extractAttachmentTargets(tf.content)) {
      const clean = normalizeRelPath(rawTarget).toLowerCase()
      if (!clean) continue
      const direct = byLowerPath.get(clean)
      if (direct) { matched.add(direct); continue }
      if (dir) {
        const rel = byLowerPath.get(`${dir.toLowerCase()}/${clean}`)
        if (rel) { matched.add(rel); continue }
      }
      const base = clean.split('/').pop() ?? clean
      const candidates = byLowerBase.get(base)
      if (candidates && candidates.length === 1) {
        matched.add(candidates[0]!)
      }
    }
  }

  return [...matched].sort((a, b) => a.path.localeCompare(b.path))
}
