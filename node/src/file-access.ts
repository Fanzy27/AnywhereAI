/**
 * Local device read-only file stat and chunked binary reads for the right-hand inspector.
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.)
 * `src/main/filesystem/local-file-io/local-file-range-read.ts` & `src/main/runtime/files/file-reads.ts`.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { isAbsolute, normalize } from 'node:path'
import {
  FILE_CHUNK_DEFAULT_BYTES,
  FILE_CHUNK_MAX_BYTES,
  ProtocolError,
  fileMimeTypeForPath,
  type FileReadChunkResult,
  type FileStatResult,
} from '@anywhereai/protocol'
import { expandTilde } from './locations/paths.ts'

function validation(message: string, details?: Record<string, unknown>): ProtocolError {
  return new ProtocolError('E_VALIDATION', message, details as never)
}

/** Validate a device file path (absolute or `~/...`, no `..`, no NUL). */
export function resolveDeviceFilePath(raw: unknown, homeDir: string, field = 'path'): string {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0') || /[\r\n]/.test(raw)) {
    throw validation(`${field} must be a non-empty path`, { field })
  }
  if (raw.split(/[\\/]+/).includes('..')) {
    throw validation(`${field} must not contain '..'`, { field })
  }
  const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
    ? expandTilde(raw, homeDir)
    : raw
  if (!isAbsolute(expanded)) {
    throw validation(`${field} must be an absolute path`, { field })
  }
  if (expanded.split(/[\\/]+/).includes('..')) {
    throw validation(`${field} must not contain '..'`, { field })
  }
  return normalize(expanded)
}

/** Stat a local file or directory on this device (follows symlinks like `fs.read`). */
export function statLocalFile(rawPath: string, homeDir: string): FileStatResult {
  const path = resolveDeviceFilePath(rawPath, homeDir)
  let st
  try {
    st = statSync(path)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ProtocolError('E_NOT_FOUND', 'file does not exist', { path } as never)
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new ProtocolError('E_FORBIDDEN', 'permission denied', { path } as never)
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
): FileReadChunkResult {
  const path = resolveDeviceFilePath(rawPath, homeDir)
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw validation('offset must be a non-negative integer', { field: 'offset' })
  }
  const length = requestedLength === undefined || !Number.isFinite(requestedLength)
    ? FILE_CHUNK_DEFAULT_BYTES
    : Math.min(Math.max(1, Math.floor(requestedLength)), FILE_CHUNK_MAX_BYTES)
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ProtocolError('E_NOT_FOUND', 'file does not exist', { path } as never)
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new ProtocolError('E_FORBIDDEN', 'permission denied', { path } as never)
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
