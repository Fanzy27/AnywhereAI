/**
 * Local device read-only file stat and chunked binary reads for the right-hand inspector.
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.)
 * `src/main/filesystem/local-file-io/local-file-range-read.ts` & `src/main/runtime/files/file-reads.ts`.
 */
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import {
  FILE_CHUNK_DEFAULT_BYTES,
  FILE_CHUNK_MAX_BYTES,
  ProtocolError,
  fileMimeTypeForPath,
  type FileReadChunkResult,
  type FileStatResult,
} from '@anywhereai/protocol'
import type { ResolvedLocations } from './locations/resolve.ts'
import { assertDevicePathAllowed, assertLexicalPath } from './path-guard.ts'

function validation(message: string, details?: Record<string, unknown>): ProtocolError {
  return new ProtocolError('E_VALIDATION', message, details as never)
}

/**
 * Trim any incomplete trailing multi-byte UTF-8 sequence when slicing a file mid-stream (`!eof`),
 * so chunked UTF-8 reads never split a 2/3/4-byte character (e.g. CJK) across page boundaries.
 * Always keeps at least 1 byte when `buf.length > 0` so pagination never stalls.
 */
export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf
  let i = buf.length - 1
  const minIdx = Math.max(0, buf.length - 4)
  while (i > minIdx && (buf[i]! & 0xc0) === 0x80) i--
  const lead = buf[i]!
  if (lead < 0x80) return buf
  let expected = 0
  if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  else return buf
  if (buf.length - i < expected && i > 0) {
    return buf.subarray(0, i)
  }
  return buf
}

/** Validate a device file path (absolute or `~/...`, no `..`, no NUL). */
export function resolveDeviceFilePath(raw: unknown, homeDir: string, field = 'path'): string {
  return assertLexicalPath(raw, field, { allowTilde: true, homeDir })
}

/** Stat a local file or directory on this device (blocks sensitive credential/runtime/sealed paths). */
export function statLocalFile(rawPath: string, homeDir: string, locations?: ResolvedLocations): FileStatResult {
  const { lexical: path, canonical } = assertDevicePathAllowed(rawPath, {
    homeDir,
    ...(locations ? { locations } : {}),
    mode: 'read',
    allowTilde: true,
  })
  let st
  try {
    st = statSync(canonical)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ProtocolError('E_NOT_FOUND', 'file does not exist', { path, reason: 'file_not_found' } as never)
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
      throw new ProtocolError('E_FORBIDDEN', 'permission denied', { path, reason: 'permission_denied' } as never)
    }
    throw new ProtocolError('E_INTERNAL', e instanceof Error ? e.message : 'file stat failed', { path } as never)
  }
  const kind = st.isFile() ? 'file' : st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'other'
  const mimeType = kind === 'file' ? fileMimeTypeForPath(path) : undefined
  return {
    path,
    kind,
    size: kind === 'file' ? st.size : 0,
    mtimeMs: Math.floor(st.mtimeMs),
    ctimeMs: Math.floor(st.ctimeMs),
    ...(mimeType ? { mimeType } : {}),
  }
}

/** Read one binary range `[offset, offset + length)` from a local regular file as base64. */
export function readLocalFileChunk(
  rawPath: string,
  homeDir: string,
  offset: number,
  requestedLength?: number,
  locations?: ResolvedLocations,
): FileReadChunkResult {
  const { lexical: path, canonical } = assertDevicePathAllowed(rawPath, {
    homeDir,
    ...(locations ? { locations } : {}),
    mode: 'read',
    allowTilde: true,
  })
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw validation('offset must be a non-negative integer', { field: 'offset' })
  }
  const length = requestedLength === undefined || !Number.isFinite(requestedLength)
    ? FILE_CHUNK_DEFAULT_BYTES
    : Math.min(Math.max(1, Math.floor(requestedLength)), FILE_CHUNK_MAX_BYTES)
  let fd: number
  try {
    fd = openSync(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ProtocolError('E_NOT_FOUND', 'file does not exist', { path, reason: 'file_not_found' } as never)
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
      throw new ProtocolError('E_FORBIDDEN', 'permission denied', { path, reason: 'permission_denied' } as never)
    }
    throw new ProtocolError('E_INTERNAL', e instanceof Error ? e.message : 'file open failed', { path } as never)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) {
      throw validation('path is not a regular file', { path, kind: st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'other' })
    }
    const totalSize = st.size
    const mtimeMs = Math.floor(st.mtimeMs)
    if (offset >= totalSize) {
      return { path, offset, bytesRead: 0, size: totalSize, mtimeMs, eof: true, contentBase64: '' }
    }
    const toRead = Math.min(length, totalSize - offset)
    const buf = Buffer.allocUnsafe(toRead)
    let filled = 0
    while (filled < toRead) {
      const n = readSync(fd, buf, filled, toRead - filled, offset + filled)
      if (n <= 0) break
      filled += n
    }
    const slice = filled === toRead ? buf : buf.subarray(0, filled)
    return {
      path,
      offset,
      bytesRead: filled,
      size: totalSize,
      mtimeMs,
      eof: offset + filled >= totalSize || filled === 0,
      contentBase64: slice.toString('base64'),
    }
  } finally {
    closeSync(fd)
  }
}
