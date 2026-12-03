/**
 * Zero-dependency `.zip` archive reader for the Obsidian importer using `node:zlib` (`inflateRawSync`).
 * Supports stored (method 0) and deflate (method 8) entries; rejects encrypted or Zip64 archives cleanly.
 */
import { inflateRawSync } from 'node:zlib'
import { ProtocolError } from '@anywhereai/protocol'
import type { ObsidianFileInput } from './obsidian-types.ts'

const MAX_ZIP_ENTRIES = 5_000
const MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024 // 64 MiB safety cap against zip bombs
const MAX_SINGLE_TEXT_BYTES = 2 * 1024 * 1024       // 2 MiB per text document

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

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

export function readObsidianZip(zipBase64: string): ObsidianFileInput[] {
  let buf: Buffer
  try {
    const clean = zipBase64.replace(/^data:[^;]+;base64,/i, '').trim()
    buf = Buffer.from(clean, 'base64')
  } catch {
    throw new ProtocolError('E_VALIDATION', 'invalid zipBase64 payload')
  }
  if (buf.length < 22) {
    throw new ProtocolError('E_VALIDATION', 'archive is too small to be a valid .zip file')
  }

  // Locate End-of-Central-Directory (search backwards up to 64 KiB + 22 bytes)
  const minOff = Math.max(0, buf.length - 65_557)
  let eocdOff = -1
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) { eocdOff = i; break }
    }
  }
  if (eocdOff < 0) {
    throw new ProtocolError('E_VALIDATION', 'corrupted or unsupported .zip file (missing central directory)')
  }

  const diskNo = buf.readUInt16LE(eocdOff + 4)
  const cdDisk = buf.readUInt16LE(eocdOff + 6)
  const entryCount = buf.readUInt16LE(eocdOff + 10)
  const cdSize = buf.readUInt32LE(eocdOff + 12)
  const cdOffset = buf.readUInt32LE(eocdOff + 16)

  if (diskNo !== 0 || cdDisk !== 0 || entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ProtocolError('E_VALIDATION', 'Zip64 or multi-disk archives are not supported; unzip locally and select the folder')
  }
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new ProtocolError('E_VALIDATION', `archive has too many entries (max ${String(MAX_ZIP_ENTRIES)})`)
  }
  if (cdOffset + cdSize > eocdOff) {
    throw new ProtocolError('E_VALIDATION', 'corrupted .zip central directory bounds')
  }

  const rawEntries: { path: string; isText: boolean; content?: string; sizeBytes: number }[] = []
  let totalUncompressed = 0
  let actualUncompressed = 0
  let ptr = cdOffset

  for (let idx = 0; idx < entryCount; idx++) {
    if (ptr + 46 > cdOffset + cdSize || buf.readUInt32LE(ptr) !== CD_SIG) {
      throw new ProtocolError('E_VALIDATION', 'corrupted .zip central directory entry')
    }
    const flags = buf.readUInt16LE(ptr + 8)
    const method = buf.readUInt16LE(ptr + 10)
    const compSize = buf.readUInt32LE(ptr + 20)
    const uncompSize = buf.readUInt32LE(ptr + 24)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const localHeaderOff = buf.readUInt32LE(ptr + 42)
    const nameStart = ptr + 46
    const nameEnd = nameStart + nameLen
    ptr = nameEnd + extraLen + commentLen

    if ((flags & 1) !== 0) {
      throw new ProtocolError('E_VALIDATION', 'encrypted .zip archives are not supported; unzip locally and select the folder')
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOff === 0xffffffff) {
      throw new ProtocolError('E_VALIDATION', 'Zip64 entries are not supported; unzip locally and select the folder')
    }

    const name = buf.subarray(nameStart, nameEnd).toString('utf8').replace(/\\/g, '/')
    if (name.endsWith('/')) continue // directory entry

    totalUncompressed += uncompSize
    if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new ProtocolError('E_VALIDATION', 'archive uncompressed size exceeds 64 MiB limit')
    }

    const isText = /\.(md|base)$/i.test(name)
    if (!isText) {
      rawEntries.push({ path: name, isText: false, sizeBytes: uncompSize })
      continue
    }

    if (uncompSize > MAX_SINGLE_TEXT_BYTES) {
      throw new ProtocolError('E_VALIDATION', `document "${name}" exceeds 2 MiB size limit`)
    }
    if (localHeaderOff + 30 > buf.length || buf.readUInt32LE(localHeaderOff) !== LFH_SIG) {
      throw new ProtocolError('E_VALIDATION', `corrupted local file header for "${name}"`)
    }
    const lfNameLen = buf.readUInt16LE(localHeaderOff + 26)
    const lfExtraLen = buf.readUInt16LE(localHeaderOff + 28)
    const dataStart = localHeaderOff + 30 + lfNameLen + lfExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buf.length) {
      throw new ProtocolError('E_VALIDATION', `truncated entry data for "${name}"`)
    }
    const compressed = buf.subarray(dataStart, dataEnd)
    let raw: Buffer
    if (method === 0) {
      raw = compressed
    } else if (method === 8) {
      try {
        raw = inflateRawSync(compressed, { maxOutputLength: MAX_SINGLE_TEXT_BYTES })
      } catch {
        throw new ProtocolError('E_VALIDATION', `failed to decompress "${name}"`)
      }
    } else {
      throw new ProtocolError('E_VALIDATION', `unsupported zip compression method (${String(method)}) for "${name}"`)
    }
    actualUncompressed += raw.length
    if (actualUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new ProtocolError('E_VALIDATION', 'archive uncompressed size exceeds 64 MiB limit')
    }
    rawEntries.push({ path: name, isText: true, content: raw.toString('utf8'), sizeBytes: raw.length })
  }

  // Strip a single wrapping vault folder if Finder/zip wrapped everything under `<VaultName>/...`
  const nonEmpty = rawEntries.filter((e) => e.path.includes('/'))
  let stripPrefix = ''
  if (nonEmpty.length === rawEntries.length && rawEntries.length > 0) {
    const firstTop = rawEntries[0]!.path.split('/')[0]!
    if (
      firstTop &&
      !KNOWN_VAULT_ROOTS.has(firstTop.toLowerCase()) &&
      rawEntries.every((e) => e.path.startsWith(firstTop + '/'))
    ) {
      stripPrefix = firstTop + '/'
    }
  }

  return rawEntries.map((e) => ({
    path: stripPrefix ? e.path.slice(stripPrefix.length) : e.path,
    ...(e.content !== undefined ? { content: e.content } : {}),
    sizeBytes: e.sizeBytes,
  }))
}
