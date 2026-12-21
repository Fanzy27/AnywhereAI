/**
 * Zero-dependency hardened `.aaplug` (`.tar.gz`) archive packer, inspector, and extractor
 * (`0.2.0` Phase 5, `marketplace-ecosystem.md` §2.2–§2.3).
 *
 * Security invariants:
 *  - Archive compressed byte limit: 50 MiB (`MAX_AAPLUG_ARCHIVE_BYTES`).
 *  - Streaming bounded gunzip: aborts immediately if decompressed bytes exceed 100 MiB
 *    (`MAX_AAPLUG_EXTRACTED_BYTES`), preventing gzip decompression-bomb OOM attacks.
 *  - File entry count cap: 2,000 files (`MAX_AAPLUG_MAX_FILES`) and 4,000 total tar headers.
 *  - Compression ratio bomb check on large payloads (> 1 MiB decompressed & ratio > 100:1).
 *  - Rejects zip-slip / path traversal (`..`, leading `/`, backslashes, colons/drive prefixes,
 *    NUL/control/BiDi chars, Windows trailing dots/spaces, case-insensitive `.git/`).
 *  - Rejects ALL symlinks, hardlinks, FIFOs, character/block devices, PAX `size`/`linkpath`/`GNU.sparse.*`,
 *    trailing non-zero blocks after tar EOF zero blocks, case/Unicode NFC collisions (`Manifest.json` vs
 *    `manifest.json`), and file-vs-directory path collisions.
 *  - Strict UTF-8 byte-offset POSIX PAX parser (prevents UTF-16 vs UTF-8 length desync).
 *  - Caps `manifest.json` size (512 KiB), blocks prototype-pollution keys & excessive nesting,
 *    and rejects external spoofing of `anywhere.*` or `distribution.builtin: true`.
 *  - Atomic extraction via `mkdtempSync` staging dir, `lstatOrNull` dangling-symlink checks,
 *    and exclusive `flag: 'wx'` writes.
 */
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { createGunzip, gzipSync } from 'node:zlib'
import { ProtocolError } from '@anywhereai/protocol'
import { isStrictSemverVersion } from './semver.ts'
import { PLUGIN_ID_RE, type PluginManifest } from './types.ts'

export const MAX_AAPLUG_ARCHIVE_BYTES = 50 * 1024 * 1024 // 50 MiB compressed
export const MAX_AAPLUG_EXTRACTED_BYTES = 100 * 1024 * 1024 // 100 MiB decompressed
export const MAX_AAPLUG_MAX_FILES = 2_000
export const MAX_AAPLUG_MAX_HEADERS = 4_000
export const MAX_AAPLUG_SINGLE_FILE_BYTES = 50 * 1024 * 1024 // 50 MiB per file
export const MAX_AAPLUG_MANIFEST_BYTES = 512 * 1024 // 512 KiB manifest.json cap
export const MAX_AAPLUG_PAX_PAYLOAD_BYTES = 64 * 1024 // 64 KiB metadata header cap
export const MAX_AAPLUG_DECOMPRESSION_RATIO = 100
const RATIO_CHECK_MIN_EXTRACTED_BYTES = 1 * 1024 * 1024 // 1 MiB
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const BIDI_OR_CONTROL_RE = /[\x00-\x1f\x7f\\\u200e\u200f\u202a-\u202e\u2066-\u2069]/

export interface AaplugFileEntry {
  path: string
  mode: number
  size: number
  data: Buffer
}

export interface InspectedAaplugArchive {
  archiveSha256: string
  manifestSha256: string
  manifest: PluginManifest
  files: AaplugFileEntry[]
  totalExtractedBytes: number
  fileCount: number
}

export interface PackedAaplugResult {
  buffer: Buffer
  sha256: string
  manifestSha256: string
  fileCount: number
  totalBytes: number
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function lstatOrNull(p: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(p)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
}

function foldCasePath(p: string): string {
  return p.normalize('NFC').toLowerCase()
}

function assertSafeJsonStructure(val: unknown, depth = 0): void {
  if (depth > 24) {
    throw new ProtocolError('E_VALIDATION', 'manifest.json exceeds maximum nesting depth (24)')
  }
  if (!val || typeof val !== 'object') return
  if (Array.isArray(val)) {
    for (const item of val) assertSafeJsonStructure(item, depth + 1)
    return
  }
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new ProtocolError('E_FORBIDDEN', `manifest.json contains forbidden key "${key}"`)
    }
    assertSafeJsonStructure((val as Record<string, unknown>)[key], depth + 1)
  }
}

/**
 * Strictly validate and normalize an archive entry path.
 * Blocks absolute paths, `..`, backslashes, colons/drive prefixes/URI schemes,
 * NUL/control/BiDi chars, Windows trailing dots/spaces, and case-insensitive `.git/`.
 */
export function normalizeSafeArchivePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new ProtocolError('E_VALIDATION', 'archive entry has empty path')
  }
  if (BIDI_OR_CONTROL_RE.test(rawPath)) {
    throw new ProtocolError('E_FORBIDDEN', `archive entry path contains forbidden characters: "${rawPath.slice(0, 64)}"`)
  }
  if (rawPath.startsWith('/')) {
    throw new ProtocolError('E_FORBIDDEN', `archive entry must not use absolute path: "${rawPath}"`)
  }
  let stripped = rawPath
  while (stripped.startsWith('./')) stripped = stripped.slice(2)
  stripped = stripped.replace(/\/+$/, '')
  if (!stripped || stripped === '.') return ''
  // Reject colons everywhere (blocks Windows drive letters after `./`, NTFS ADS, and URI schemes like `http:...`)
  if (stripped.includes(':') || stripped.startsWith('/')) {
    throw new ProtocolError('E_FORBIDDEN', `archive entry path contains forbidden prefix or colon: "${rawPath}"`)
  }
  const segments = stripped.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new ProtocolError('E_FORBIDDEN', `archive entry path traversal rejected: "${rawPath}"`)
    }
    if (seg.toLowerCase() === '.git') {
      throw new ProtocolError('E_FORBIDDEN', `archive entry must not contain .git metadata: "${rawPath}"`)
    }
    if (/[. ]$/.test(seg)) {
      throw new ProtocolError('E_FORBIDDEN', `archive entry segment must not end with dot or space: "${rawPath}"`)
    }
  }
  const normalized = posix.normalize(segments.join('/'))
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.startsWith('/')) {
    throw new ProtocolError('E_FORBIDDEN', `archive entry escaped root: "${rawPath}"`)
  }
  if (normalized.length > 512) {
    throw new ProtocolError('E_VALIDATION', 'archive entry path exceeds 512 characters')
  }
  return normalized
}

/** Bounded streaming gunzip to defeat decompression bombs before parsing tar headers. */
export async function gunzipBounded(
  compressed: Buffer,
  opts: { maxOutputBytes?: number; maxRatio?: number } = {},
): Promise<Buffer> {
  const maxOut = opts.maxOutputBytes ?? MAX_AAPLUG_EXTRACTED_BYTES
  const maxRatio = opts.maxRatio ?? MAX_AAPLUG_DECOMPRESSION_RATIO
  if (compressed.byteLength === 0) {
    throw new ProtocolError('E_VALIDATION', 'archive is empty')
  }
  if (compressed.byteLength > MAX_AAPLUG_ARCHIVE_BYTES) {
    throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `archive exceeds maximum size of ${MAX_AAPLUG_ARCHIVE_BYTES} bytes`)
  }
  // Check gzip magic bytes (0x1f 0x8b); also reject raw ZIP (PK\x03\x04) cleanly with clear diagnostic.
  if (compressed.byteLength >= 4 && compressed[0] === 0x50 && compressed[1] === 0x4b) {
    throw new ProtocolError('E_VALIDATION', 'unsupported archive format: .aaplug must be a gzip-compressed tar (.tar.gz), not ZIP')
  }
  if (compressed.byteLength < 2 || compressed[0] !== 0x1f || compressed[1] !== 0x8b) {
    throw new ProtocolError('E_VALIDATION', 'invalid .aaplug archive: missing gzip header')
  }

  return new Promise<Buffer>((resolveBuf, rejectBuf) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      chunks.length = 0
      gunzip.destroy()
      src.destroy()
      rejectBuf(err)
    }

    const src = Readable.from(compressed)
    const gunzip = createGunzip({ chunkSize: 16 * 1024, maxOutputLength: maxOut })
    src.on('error', (err) => fail(new ProtocolError('E_VALIDATION', `archive stream error: ${err.message}`)))
    gunzip.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(err.message)) {
        fail(new ProtocolError('E_PAYLOAD_TOO_LARGE', `decompressed archive exceeds limit of ${maxOut} bytes`))
        return
      }
      fail(new ProtocolError('E_VALIDATION', `invalid gzip archive: ${err.message}`))
    })
    gunzip.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.byteLength
      if (total > maxOut) {
        fail(new ProtocolError('E_PAYLOAD_TOO_LARGE', `decompressed archive exceeds limit of ${maxOut} bytes`))
        return
      }
      if (total >= RATIO_CHECK_MIN_EXTRACTED_BYTES && total / Math.max(1, compressed.byteLength) > maxRatio) {
        fail(new ProtocolError('E_FORBIDDEN', `archive decompression ratio exceeds security threshold (${maxRatio}:1)`))
        return
      }
      chunks.push(chunk)
    })
    gunzip.on('end', () => {
      if (settled) return
      settled = true
      resolveBuf(Buffer.concat(chunks, total))
    })
    src.pipe(gunzip)
  })
}

function readTarString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len)
  const nul = slice.indexOf(0)
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8')
}

function readTarOctal(buf: Buffer, start: number, len: number): number {
  // Reject GNU base-256 binary sizes/fields (high bit set on first byte) to prevent parser differentials
  if ((buf[start]! & 0x80) !== 0) {
    throw new ProtocolError('E_VALIDATION', 'non-octal binary tar header field is not permitted')
  }
  const raw = readTarString(buf, start, len).trim()
  if (!raw) return 0
  if (!/^[0-7]+$/.test(raw)) {
    throw new ProtocolError('E_VALIDATION', `invalid tar octal field "${raw}"`)
  }
  const value = parseInt(raw, 8)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolError('E_VALIDATION', `tar octal field overflow "${raw}"`)
  }
  return value
}

function verifyTarHeaderChecksum(header: Buffer): boolean {
  const expected = readTarOctal(header, 148, 8)
  let unsignedSum = 0
  for (let i = 0; i < 512; i++) {
    unsignedSum += i >= 148 && i < 156 ? 32 : header[i]!
  }
  return unsignedSum === expected
}

/**
 * Strict POSIX PAX extended header parser operating purely on UTF-8 byte offsets.
 * Fails closed (`E_VALIDATION`) on any malformed record or prototype-pollution key.
 */
function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  let bytePos = 0
  while (bytePos < data.byteLength) {
    const sp = data.indexOf(0x20, bytePos) // ASCII space
    if (sp <= bytePos) {
      throw new ProtocolError('E_VALIDATION', 'malformed PAX header record: missing length delimiter')
    }
    const lenStr = data.subarray(bytePos, sp).toString('ascii')
    if (!/^[1-9]\d*$/.test(lenStr)) {
      throw new ProtocolError('E_VALIDATION', `malformed PAX header record length "${lenStr}"`)
    }
    const len = Number(lenStr)
    const endPos = bytePos + len
    if (!Number.isSafeInteger(len) || endPos > data.byteLength || endPos <= sp + 1) {
      throw new ProtocolError('E_VALIDATION', 'malformed PAX header record: out-of-bounds length')
    }
    if (data[endPos - 1] !== 0x0a) {
      throw new ProtocolError('E_VALIDATION', 'malformed PAX header record: missing trailing newline')
    }
    const body = data.subarray(sp + 1, endPos - 1)
    const eq = body.indexOf(0x3d) // '='
    if (eq <= 0) {
      throw new ProtocolError('E_VALIDATION', 'malformed PAX header record: missing key=value')
    }
    const key = body.subarray(0, eq).toString('utf8')
    const value = body.subarray(eq + 1).toString('utf8')
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new ProtocolError('E_FORBIDDEN', `forbidden PAX header key "${key}"`)
    }
    out[key] = value
    bytePos = endPos
  }
  return out
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i++) {
    if (buf[offset + i] !== 0) return false
  }
  return true
}

function registerParentDirs(pathStr: string, seenDirFolded: Set<string>, seenFileFolded: Set<string>): void {
  const parts = pathStr.split('/')
  let cur = ''
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur ? `${cur}/${parts[i]!}` : parts[i]!
    const folded = foldCasePath(cur)
    if (seenFileFolded.has(folded)) {
      throw new ProtocolError('E_FORBIDDEN', `archive path collision between file and directory: "${cur}"`)
    }
    seenDirFolded.add(folded)
  }
}

/** Parse a USTAR/PAX tar buffer with strict security validation. */
export function parseTarBuffer(tarBuf: Buffer): AaplugFileEntry[] {
  if (tarBuf.byteLength === 0 || tarBuf.byteLength % 512 !== 0) {
    throw new ProtocolError('E_VALIDATION', 'invalid tar archive: length is not a 512-byte multiple')
  }
  const files: AaplugFileEntry[] = []
  const seenFoldedFiles = new Set<string>()
  const seenFoldedDirs = new Set<string>()
  let totalFileBytes = 0
  let headerCount = 0
  let offset = 0
  let sawEofZeroBlock = false
  let nextPaxPath: string | undefined
  let nextGnuLongName: string | undefined

  while (offset + 512 <= tarBuf.byteLength) {
    if (isZeroBlock(tarBuf, offset)) {
      sawEofZeroBlock = true
      offset += 512
      continue
    }
    // Tar EOF smuggling defense: once zero EOF blocks start, no non-zero entries may follow!
    if (sawEofZeroBlock) {
      throw new ProtocolError('E_VALIDATION', 'invalid tar archive: unexpected trailing data after EOF zero block')
    }
    headerCount++
    if (headerCount > MAX_AAPLUG_MAX_HEADERS) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `archive exceeds maximum tar header count (${MAX_AAPLUG_MAX_HEADERS})`)
    }
    const header = tarBuf.subarray(offset, offset + 512)
    if (!verifyTarHeaderChecksum(header)) {
      throw new ProtocolError('E_VALIDATION', 'invalid tar header checksum')
    }

    const nameField = readTarString(header, 0, 100)
    const mode = readTarOctal(header, 100, 8) & 0o777
    const size = readTarOctal(header, 124, 12)
    const typeFlag = String.fromCharCode(header[156]!)
    const prefix = readTarString(header, 345, 155)
    offset += 512

    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_AAPLUG_SINGLE_FILE_BYTES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `tar entry size ${size} exceeds limit`)
    }
    const paddedSize = Math.ceil(size / 512) * 512
    if (offset + paddedSize > tarBuf.byteLength) {
      throw new ProtocolError('E_VALIDATION', 'truncated tar entry payload')
    }
    const payload = tarBuf.subarray(offset, offset + size)
    offset += paddedSize

    if (typeFlag === 'x' || typeFlag === 'g') {
      if (size > MAX_AAPLUG_PAX_PAYLOAD_BYTES) {
        throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'PAX metadata header exceeds 64 KiB limit')
      }
      const pax = parsePaxRecords(payload)
      for (const k of Object.keys(pax)) {
        if (k === 'linkpath' || k === 'size' || k.startsWith('GNU.sparse')) {
          throw new ProtocolError('E_FORBIDDEN', `unsupported/dangerous PAX header key "${k}" is forbidden`)
        }
        if (typeFlag === 'g' && k === 'path') {
          throw new ProtocolError('E_FORBIDDEN', 'global PAX header setting "path" is forbidden')
        }
      }
      if (typeFlag === 'x') {
        if (pax['path'] !== undefined) {
          if (nextPaxPath !== undefined || nextGnuLongName !== undefined) {
            throw new ProtocolError('E_VALIDATION', 'stacked PAX/GNU LongLink path headers are forbidden')
          }
          nextPaxPath = pax['path']
        }
      }
      continue
    }
    if (typeFlag === 'L') {
      if (size > MAX_AAPLUG_PAX_PAYLOAD_BYTES) {
        throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'GNU LongLink header exceeds 64 KiB limit')
      }
      if (nextPaxPath !== undefined || nextGnuLongName !== undefined) {
        throw new ProtocolError('E_VALIDATION', 'stacked PAX/GNU LongLink path headers are forbidden')
      }
      const nul = payload.indexOf(0)
      nextGnuLongName = (nul >= 0 ? payload.subarray(0, nul) : payload).toString('utf8')
      continue
    }

    const rawPath = nextPaxPath ?? nextGnuLongName ?? (prefix ? `${prefix}/${nameField}` : nameField)
    nextPaxPath = undefined
    nextGnuLongName = undefined

    // Directory entry: require size === 0, validate path safety & file/dir collision
    if (typeFlag === '5') {
      if (size !== 0) {
        throw new ProtocolError('E_VALIDATION', `tar directory entry "${rawPath}" must have zero size`)
      }
      const safeDir = normalizeSafeArchivePath(rawPath)
      if (safeDir) {
        const foldedDir = foldCasePath(safeDir)
        if (seenFoldedFiles.has(foldedDir)) {
          throw new ProtocolError('E_FORBIDDEN', `archive path collision between file and directory: "${safeDir}"`)
        }
        registerParentDirs(safeDir, seenFoldedDirs, seenFoldedFiles)
        seenFoldedDirs.add(foldedDir)
      }
      continue
    }

    // Only regular files ('0' or '\0') are permitted; symlinks ('2'), hardlinks ('1'), devices ('3','4'), FIFOs ('6'), GNU LongLink target ('K') are strictly forbidden!
    if (typeFlag !== '0' && typeFlag !== '\0') {
      throw new ProtocolError('E_FORBIDDEN', `forbidden tar entry type "${typeFlag}" for "${rawPath}" (symlinks, hardlinks, and special files are prohibited)`)
    }

    const safePath = normalizeSafeArchivePath(rawPath)
    if (!safePath) {
      throw new ProtocolError('E_VALIDATION', 'regular tar file resolved to empty path')
    }
    const folded = foldCasePath(safePath)
    if (seenFoldedFiles.has(folded)) {
      throw new ProtocolError('E_FORBIDDEN', `duplicate or case/Unicode-colliding file path in archive: "${safePath}"`)
    }
    if (seenFoldedDirs.has(folded)) {
      throw new ProtocolError('E_FORBIDDEN', `archive path collision between file and directory: "${safePath}"`)
    }
    registerParentDirs(safePath, seenFoldedDirs, seenFoldedFiles)
    seenFoldedFiles.add(folded)

    if (files.length >= MAX_AAPLUG_MAX_FILES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `archive exceeds maximum file count (${MAX_AAPLUG_MAX_FILES})`)
    }
    totalFileBytes += size
    if (totalFileBytes > MAX_AAPLUG_EXTRACTED_BYTES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `extracted archive payload exceeds limit of ${MAX_AAPLUG_EXTRACTED_BYTES} bytes`)
    }

    files.push({
      path: safePath,
      mode: mode || 0o644,
      size,
      data: Buffer.from(payload),
    })
  }

  if (nextPaxPath !== undefined || nextGnuLongName !== undefined) {
    throw new ProtocolError('E_VALIDATION', 'orphaned PAX/GNU LongLink header at end of archive')
  }

  return files
}

function writeTarOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const oct = Math.max(0, Math.trunc(value)).toString(8)
  const padded = oct.padStart(length - 1, '0').slice(-(length - 1))
  buf.write(padded, offset, length - 1, 'ascii')
  buf[offset + length - 1] = 0
}

/** Truncate a UTF-8 string cleanly on character boundaries so `Buffer.byteLength(out, 'utf8') <= maxBytes`. */
function truncateUtf8Bytes(str: string, maxBytes: number): string {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let out = ''
  let bytes = 0
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}

function buildTarHeader(entryPath: string, size: number, mode: number, typeFlag: '0' | 'x'): Buffer {
  const header = Buffer.alloc(512, 0)
  let name = entryPath
  let prefix = ''
  if (Buffer.byteLength(entryPath, 'utf8') > 100) {
    let splitIdx = -1
    for (let i = entryPath.lastIndexOf('/'); i > 0; i = entryPath.lastIndexOf('/', i - 1)) {
      const pfx = entryPath.slice(0, i)
      const nm = entryPath.slice(i + 1)
      if (Buffer.byteLength(pfx, 'utf8') <= 155 && Buffer.byteLength(nm, 'utf8') <= 100) {
        splitIdx = i
        break
      }
    }
    if (splitIdx > 0) {
      prefix = entryPath.slice(0, splitIdx)
      name = entryPath.slice(splitIdx + 1)
    } else {
      name = truncateUtf8Bytes(entryPath, 100)
    }
  }
  const nameBytes = Buffer.from(name, 'utf8')
  nameBytes.copy(header, 0, 0, Math.min(100, nameBytes.byteLength))
  writeTarOctal(header, 100, 8, mode & 0o777)
  writeTarOctal(header, 108, 8, 0) // uid
  writeTarOctal(header, 116, 8, 0) // gid
  writeTarOctal(header, 124, 12, size)
  writeTarOctal(header, 136, 12, 0) // deterministic mtime=0
  header.fill(32, 148, 156) // checksum spaces
  header[156] = typeFlag.charCodeAt(0)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  if (prefix) {
    const pfxBytes = Buffer.from(prefix, 'utf8')
    pfxBytes.copy(header, 345, 0, Math.min(155, pfxBytes.byteLength))
  }
  let sum = 0
  for (let i = 0; i < 512; i++) sum += header[i]!
  const chk = sum.toString(8).padStart(6, '0')
  header.write(chk, 148, 6, 'ascii')
  header[154] = 0
  header[155] = 32
  return header
}

function encodePaxPathHeader(entryPath: string, seqIndex: number): Buffer[] {
  const bodySuffix = ` path=${entryPath}\n`
  let totalLen = Buffer.byteLength(bodySuffix, 'utf8') + 1
  while (true) {
    const rec = `${totalLen}${bodySuffix}`
    const actual = Buffer.byteLength(rec, 'utf8')
    if (actual === totalLen) {
      const payload = Buffer.from(rec, 'utf8')
      // Deterministic ASCII-only PAX header name guaranteed <= 100 UTF-8 bytes
      const hdr = buildTarHeader(`PaxHeaders/entry-${seqIndex}`, payload.byteLength, 0o644, 'x')
      const pad = (512 - (payload.byteLength % 512)) % 512
      return pad > 0 ? [hdr, payload, Buffer.alloc(pad, 0)] : [hdr, payload]
    }
    totalLen = actual
  }
}

/** Deterministically create a `.tar.gz` (`.aaplug`) buffer from an in-memory file list. */
export function createDeterministicAaplugBuffer(entries: readonly { path: string; data: Buffer; mode?: number }[]): Buffer {
  const normalized = entries.map((e) => ({
    path: normalizeSafeArchivePath(e.path),
    data: e.data,
    mode: e.mode ?? 0o644,
  }))
  normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const parts: Buffer[] = []
  const seenFolded = new Set<string>()
  const seenDirs = new Set<string>()
  let idx = 0
  for (const item of normalized) {
    if (!item.path) throw new ProtocolError('E_VALIDATION', 'empty path in archive input')
    const folded = foldCasePath(item.path)
    if (seenFolded.has(folded)) throw new ProtocolError('E_FORBIDDEN', `duplicate or case-colliding path "${item.path}"`)
    if (seenDirs.has(folded)) throw new ProtocolError('E_FORBIDDEN', `file/directory collision "${item.path}"`)
    registerParentDirs(item.path, seenDirs, seenFolded)
    seenFolded.add(folded)
    if (Buffer.byteLength(item.path, 'utf8') > 100) {
      parts.push(...encodePaxPathHeader(item.path, idx))
    }
    parts.push(buildTarHeader(item.path, item.data.byteLength, item.mode, '0'))
    parts.push(item.data)
    const rem = item.data.byteLength % 512
    if (rem > 0) parts.push(Buffer.alloc(512 - rem, 0))
    idx++
  }
  // Two 512-byte zero blocks terminate tar archive
  parts.push(Buffer.alloc(1024, 0))
  const tarBuf = Buffer.concat(parts)
  // Deterministic gzip (level 9, zero mtime in OS header)
  const gz = gzipSync(tarBuf, { level: 9 })
  // Zero out gzip header MTIME bytes 4..7 and OS byte 9 for cross-platform bit-exact determinism
  if (gz.byteLength >= 10) {
    gz[4] = 0
    gz[5] = 0
    gz[6] = 0
    gz[7] = 0
    gz[9] = 3 // Unix
  }
  return gz
}

/**
 * Deterministically pack a local plugin directory into a `.aaplug` archive.
 * Rejects symlinks, `.git`, `node_modules` (optional exclusion), and missing `manifest.json`.
 */
export function packDirectoryToAaplug(
  sourceDir: string,
  opts: { excludeDirs?: readonly string[] } = {},
): PackedAaplugResult {
  const absRoot = realpathSync(resolve(sourceDir))
  const exclude = new Set(opts.excludeDirs ?? ['.git', '.DS_Store', 'node_modules', 'test', 'tests'])
  const collected: Array<{ path: string; data: Buffer; mode: number }> = []
  let totalBytes = 0

  const walk = (dir: string, relPrefix: string): void => {
    const names = readdirSync(dir).sort()
    for (const name of names) {
      if (exclude.has(name) || name === '.DS_Store' || name.endsWith('.aaplug') || name.endsWith('.aaplug.sig') || name === 'SHA256SUMS.txt') continue
      const full = join(dir, name)
      const lst = lstatSync(full)
      if (lst.isSymbolicLink()) {
        throw new ProtocolError('E_FORBIDDEN', `symlinks are forbidden when packing .aaplug: "${join(relPrefix, name)}"`)
      }
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name
      if (lst.isDirectory()) {
        walk(full, relPosix)
      } else if (lst.isFile()) {
        const safePath = normalizeSafeArchivePath(relPosix)
        const data = readFileSync(full)
        if (data.byteLength > MAX_AAPLUG_SINGLE_FILE_BYTES) {
          throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `file "${safePath}" exceeds single-file limit of ${MAX_AAPLUG_SINGLE_FILE_BYTES} bytes`)
        }
        totalBytes += data.byteLength
        if (totalBytes > MAX_AAPLUG_EXTRACTED_BYTES) {
          throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `plugin source exceeds ${MAX_AAPLUG_EXTRACTED_BYTES} bytes`)
        }
        if (collected.length >= MAX_AAPLUG_MAX_FILES) {
          throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `plugin source exceeds ${MAX_AAPLUG_MAX_FILES} files`)
        }
        const execBit = (lst.mode & 0o111) !== 0
        collected.push({ path: safePath, data, mode: execBit ? 0o755 : 0o644 })
      }
    }
  }

  walk(absRoot, '')
  const manifestEntry = collected.find((f) => f.path === 'manifest.json')
  if (!manifestEntry) {
    throw new ProtocolError('E_VALIDATION', 'plugin directory must contain a top-level manifest.json')
  }
  const buffer = createDeterministicAaplugBuffer(collected)
  if (buffer.byteLength > MAX_AAPLUG_ARCHIVE_BYTES) {
    throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `packed .aaplug exceeds maximum archive size of ${MAX_AAPLUG_ARCHIVE_BYTES} bytes`)
  }
  return {
    buffer,
    sha256: sha256Hex(buffer),
    manifestSha256: sha256Hex(manifestEntry.data),
    fileCount: collected.length,
    totalBytes,
  }
}

/**
 * Inspect a `.aaplug` buffer safely in memory without touching disk.
 * Verifies archive integrity, extracts `manifest.json`, and rejects reserved/builtin spoofing.
 */
export async function inspectAaplugArchive(
  archiveBytes: Buffer,
  opts: { allowOfficialNamespace?: boolean } = {},
): Promise<InspectedAaplugArchive> {
  const archiveSha256 = sha256Hex(archiveBytes)
  const tarBuf = await gunzipBounded(archiveBytes)
  const files = parseTarBuffer(tarBuf)
  const manifestEntry = files.find((f) => f.path === 'manifest.json')
  if (!manifestEntry) {
    throw new ProtocolError('E_VALIDATION', '.aaplug archive is missing top-level manifest.json')
  }
  if (manifestEntry.size > MAX_AAPLUG_MANIFEST_BYTES) {
    throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `manifest.json exceeds maximum allowed size (${MAX_AAPLUG_MANIFEST_BYTES} bytes)`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(manifestEntry.data.toString('utf8'))
  } catch (err) {
    throw new ProtocolError('E_VALIDATION', `invalid manifest.json in .aaplug archive: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProtocolError('E_VALIDATION', 'manifest.json in .aaplug archive must be a JSON object')
  }
  assertSafeJsonStructure(parsed)
  const manifest = parsed as PluginManifest
  if (typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id) || manifest.id.includes('..')) {
    throw new ProtocolError('E_VALIDATION', `manifest.json in .aaplug archive has invalid plugin id "${String(manifest.id)}"`)
  }
  if (typeof manifest.version !== 'string' || !isStrictSemverVersion(manifest.version)) {
    throw new ProtocolError('E_VALIDATION', `manifest.json in .aaplug archive has invalid SemVer version "${String(manifest.version)}"`)
  }
  if (!opts.allowOfficialNamespace) {
    const normId = typeof manifest.id === 'string' ? manifest.id.trim().toLowerCase() : ''
    if (normId === 'anywhere' || normId.startsWith('anywhere.')) {
      throw new ProtocolError('E_FORBIDDEN', `external .aaplug archive may not impersonate reserved "anywhere.*" namespace ("${manifest.id}")`)
    }
    if (manifest.distribution?.builtin === true) {
      throw new ProtocolError('E_FORBIDDEN', `external .aaplug archive may not claim distribution.builtin=true ("${String(manifest.id)}")`)
    }
  }
  const totalExtractedBytes = files.reduce((acc, f) => acc + f.size, 0)
  return {
    archiveSha256,
    manifestSha256: sha256Hex(manifestEntry.data),
    manifest,
    files,
    totalExtractedBytes,
    fileCount: files.length,
  }
}

/**
 * Safely extract an already-inspected `.aaplug` archive into `destDir` atomically.
 * Verifies every written file resolves strictly inside `destDir` with zero symlink escapes.
 */
export function extractInspectedAaplugToDir(inspected: InspectedAaplugArchive, destDir: string): string {
  const absDest = resolve(destDir)
  const parentDir = dirname(absDest)
  mkdirSync(parentDir, { recursive: true })
  const parentLst = lstatOrNull(parentDir)
  if (!parentLst || parentLst.isSymbolicLink() || !parentLst.isDirectory()) {
    throw new ProtocolError('E_FORBIDDEN', 'plugin installation parent directory must not be a symlink')
  }
  const existingDestLst = lstatOrNull(absDest)
  if (existingDestLst?.isSymbolicLink()) {
    throw new ProtocolError('E_FORBIDDEN', 'plugin installation destination must not be a symlink')
  }
  const realParentRoot = realpathSync(parentDir)
  const stageDir = mkdtempSync(join(realParentRoot, '.stage-'))
  try {
    const realStage = realpathSync(stageDir)
    for (const file of inspected.files) {
      const safeRel = normalizeSafeArchivePath(file.path)
      const targetPath = resolve(realStage, safeRel)
      const rel = relative(realStage, targetPath)
      if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolute(rel)) {
        throw new ProtocolError('E_FORBIDDEN', `extracted path escaped staging root: "${safeRel}"`)
      }
      const targetParent = dirname(targetPath)
      mkdirSync(targetParent, { recursive: true })
      const realParent = realpathSync(targetParent)
      const parentRel = relative(realStage, realParent)
      if (realParent !== realStage && (parentRel.startsWith('..') || parentRel.includes(`..${sep}`) || isAbsolute(parentRel))) {
        throw new ProtocolError('E_FORBIDDEN', `extracted parent symlink escaped staging root: "${safeRel}"`)
      }
      const mode = (file.mode & 0o100) !== 0 ? 0o755 : 0o644
      writeFileSync(targetPath, file.data, { flag: 'wx', mode })
    }
    // Atomic replacement of destination directory
    const targetDest = join(realParentRoot, posix.basename(absDest.replace(/\\/g, '/')))
    const curDestLst = lstatOrNull(targetDest)
    if (curDestLst) {
      if (curDestLst.isSymbolicLink()) {
        throw new ProtocolError('E_FORBIDDEN', 'plugin installation destination must not be a symlink')
      }
      const backupDir = `${targetDest}.old-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      renameSync(targetDest, backupDir)
      try {
        renameSync(stageDir, targetDest)
        rmSync(backupDir, { recursive: true, force: true })
      } catch (err) {
        if (!lstatOrNull(targetDest) && lstatOrNull(backupDir)) {
          try { renameSync(backupDir, targetDest) } catch { /* ignore */ }
        }
        throw err
      }
    } else {
      renameSync(stageDir, targetDest)
    }
    return realpathSync(targetDest)
  } catch (err) {
    try { rmSync(stageDir, { recursive: true, force: true }) } catch { /* ignore */ }
    throw err
  }
}

export function resolveSafeSubdirInPluginRoot(pluginRoot: string, relSubdir: string): string | undefined {
  const trimmed = relSubdir.trim()
  if (!trimmed) return undefined
  if (trimmed.includes('\0') || trimmed.includes('\\') || isAbsolute(trimmed)) {
    throw new ProtocolError('E_FORBIDDEN', `plugin subdirectory must be relative: "${relSubdir}"`)
  }
  const realRoot = realpathSync(resolve(pluginRoot))
  const candidate = resolve(realRoot, trimmed)
  const lexicalRel = relative(realRoot, candidate)
  if (!lexicalRel || lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
    throw new ProtocolError('E_FORBIDDEN', `plugin subdirectory escaped plugin root: "${relSubdir}"`)
  }
  const lst = lstatOrNull(candidate)
  if (!lst) return undefined
  if (lst.isSymbolicLink()) {
    throw new ProtocolError('E_FORBIDDEN', `plugin subdirectory must not be a symlink: "${relSubdir}"`)
  }
  const realCandidate = realpathSync(candidate)
  const realRel = relative(realRoot, realCandidate)
  if (!realRel || realRel.startsWith('..') || isAbsolute(realRel) || !statSync(realCandidate).isDirectory()) {
    throw new ProtocolError('E_FORBIDDEN', `plugin subdirectory realpath escaped plugin root: "${relSubdir}"`)
  }
  return realCandidate
}
