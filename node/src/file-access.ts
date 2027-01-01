/**
 * Local device read-only file stat and chunked binary reads for the right-hand inspector.
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.)
 * `src/main/filesystem/local-file-io/local-file-range-read.ts` & `src/main/runtime/files/file-reads.ts`.
 */
import { execFile as nodeExecFile } from 'node:child_process'
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, win32 as win32Path } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  FILE_CHUNK_DEFAULT_BYTES,
  FILE_CHUNK_MAX_BYTES,
  ProtocolError,
  fileMimeTypeForPath,
  type FileReadChunkResult,
  type FileRevealResult,
  type FileStatResult,
} from '@anywhereai/protocol'
import type { ResolvedLocations } from './locations/resolve.ts'
import { assertDevicePathAllowed, assertLexicalPath, scrubChildEnv } from './path-guard.ts'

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

const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/

export type RevealPlatform = 'darwin' | 'win32' | 'linux' | 'other'

export function normalizeRevealPlatform(raw: string = process.platform): RevealPlatform {
  if (raw === 'darwin' || raw === 'win32' || raw === 'linux') return raw
  return 'other'
}

/** True when this OS/session can open a graphical desktop file manager (Finder / Explorer / File Manager). */
export function isGraphicalDesktopAvailable(
  platform: string = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (platform === 'darwin' || platform === 'win32') return true
  if (platform === 'linux') {
    const display = typeof env.DISPLAY === 'string' && env.DISPLAY.trim().length > 0
    const wayland = typeof env.WAYLAND_DISPLAY === 'string' && env.WAYLAND_DISPLAY.trim().length > 0
    return display || wayland
  }
  return false
}

const UNC_OR_DEVICE_PREFIX_RE = /^[\\/]{2}/
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/

export interface RevealCommandSpec {
  bin: string
  args: string[]
  /** Windows `explorer.exe /select,"<path>"` needs raw verbatim argument passing so commas/spaces stay inside the single switch. */
  windowsVerbatimArguments?: boolean
  /** Windows `explorer.exe /select,` frequently returns exit code 1 even when Explorer succeeded. */
  ignoreExitCode1?: boolean
  /** Optional Linux D-Bus FileManager1 primary command that highlights the exact item before falling back to `xdg-open`. */
  primary?: { bin: string; args: string[] }
}

/**
 * Build a strictly argv-based (zero-shell) file manager reveal command for macOS, Windows, or Linux.
 * Rejects control characters, UNC/device namespaces, and double quotes on Windows so arguments can never be misinterpreted.
 */
export function buildRevealCommand(
  canonicalPath: string,
  isDirectory: boolean,
  platform: string = process.platform,
): RevealCommandSpec {
  if (typeof canonicalPath !== 'string' || canonicalPath.length === 0 || ASCII_CONTROL_RE.test(canonicalPath)) {
    throw validation('path contains invalid control characters', { field: 'path' })
  }
  if (UNC_OR_DEVICE_PREFIX_RE.test(canonicalPath)) {
    throw validation('UNC and device namespace paths are not allowed', { field: 'path' })
  }
  if (platform === 'darwin') {
    return { bin: 'open', args: ['-R', canonicalPath] }
  }
  if (platform === 'win32') {
    if (!WIN_DRIVE_ABS_RE.test(canonicalPath)) {
      throw validation('Windows path must be a drive-letter absolute path', { field: 'path' })
    }
    if (canonicalPath.includes('"')) {
      throw validation('path contains invalid characters for Windows Explorer', { field: 'path' })
    }
    const normalizedWin = win32Path.normalize(canonicalPath)
    if (UNC_OR_DEVICE_PREFIX_RE.test(normalizedWin) || !WIN_DRIVE_ABS_RE.test(normalizedWin)) {
      throw validation('Windows path must be a drive-letter absolute path', { field: 'path' })
    }
    // Pass `/select,"<path>"` with `windowsVerbatimArguments: true` and `shell: false` so paths containing
    // spaces OR commas (`,`) are handled verbatim by `explorer.exe` without shell parsing.
    return {
      bin: 'explorer.exe',
      args: [`/select,"${normalizedWin}"`],
      windowsVerbatimArguments: true,
      ignoreExitCode1: true,
    }
  }
  if (platform === 'linux') {
    const parentTarget = isDirectory ? canonicalPath : dirname(canonicalPath)
    let fileUri: string | undefined
    try {
      fileUri = pathToFileURL(canonicalPath).href
    } catch {
      fileUri = undefined
    }
    return {
      bin: 'xdg-open',
      args: [parentTarget],
      ...(fileUri
        ? {
            primary: {
              bin: 'dbus-send',
              args: [
                '--session',
                '--dest=org.freedesktop.FileManager1',
                '--type=method_call',
                '/org/freedesktop/FileManager1',
                'org.freedesktop.FileManager1.ShowItems',
                `array:string:${fileUri}`,
                'string:',
              ],
            },
          }
        : {}),
    }
  }
  throw new ProtocolError('E_UNSUPPORTED_METHOD', 'reveal in file manager is not supported on this platform', {
    platform,
    reason: 'unsupported_platform',
  } as never)
}

export interface RevealLocalFileOptions {
  platform?: string
  env?: Readonly<Record<string, string | undefined>>
  execFileImpl?: (
    bin: string,
    args: readonly string[],
    opts: {
      shell: false
      timeout: number
      windowsHide: boolean
      windowsVerbatimArguments?: boolean
      env: Record<string, string>
    },
  ) => Promise<void>
}

function runExecFileSafe(
  bin: string,
  args: readonly string[],
  opts: {
    shell: false
    timeout: number
    windowsHide: boolean
    windowsVerbatimArguments?: boolean
    ignoreExitCode1?: boolean
    env: Record<string, string>
  },
): Promise<void> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      bin,
      [...args],
      {
        shell: false,
        timeout: opts.timeout,
        windowsHide: opts.windowsHide,
        ...(opts.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        env: opts.env,
      },
      (err) => {
        if (!err) {
          resolve()
          return
        }
        const errCode = (err as { code?: unknown }).code
        if (opts.ignoreExitCode1 && (errCode === 1 || errCode === '1')) {
          resolve()
          return
        }
        reject(err)
      },
    )
  })
}

/**
 * Reveal an existing local file or directory in the OS file manager (Finder / File Explorer / Linux File Manager).
 * Enforces the exact same path security boundary as `fs.read` / `fs.list` and never invokes a shell.
 */
export async function revealLocalFile(
  rawPath: string,
  homeDir: string,
  locations?: ResolvedLocations,
  opts: RevealLocalFileOptions = {},
): Promise<FileRevealResult> {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || ASCII_CONTROL_RE.test(rawPath)) {
    throw validation('path must be a non-empty path without control characters', { field: 'path' })
  }
  const trimmedRaw = rawPath.trim()
  if (UNC_OR_DEVICE_PREFIX_RE.test(trimmedRaw)) {
    throw validation('UNC and device namespace paths are not allowed', { field: 'path' })
  }
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  if (!isGraphicalDesktopAvailable(platform, env)) {
    throw new ProtocolError('E_UNSUPPORTED_METHOD', 'reveal in file manager requires a desktop session on this device', {
      platform,
      reason: 'headless_device',
    } as never)
  }
  const { lexical: path, canonical } = assertDevicePathAllowed(trimmedRaw, {
    homeDir,
    ...(locations ? { locations } : {}),
    mode: 'read',
    allowTilde: true,
  })
  if (ASCII_CONTROL_RE.test(canonical) || UNC_OR_DEVICE_PREFIX_RE.test(canonical)) {
    throw validation('path contains invalid control characters or unsupported UNC prefix', { field: 'path' })
  }
  if (platform === 'win32' && !WIN_DRIVE_ABS_RE.test(canonical)) {
    throw validation('Windows path must be a drive-letter absolute path', { field: 'path' })
  }
  let st
  try {
    st = statSync(canonical)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ProtocolError('E_NOT_FOUND', 'file or directory does not exist', { path, reason: 'file_not_found' } as never)
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
      throw new ProtocolError('E_FORBIDDEN', 'permission denied', { path, reason: 'permission_denied' } as never)
    }
    throw new ProtocolError('E_INTERNAL', e instanceof Error ? e.message : 'file stat failed', { path } as never)
  }

  const spec = buildRevealCommand(canonical, st.isDirectory(), platform)
  const safeEnv = scrubChildEnv(env)
  const runCmd = async (
    bin: string,
    args: readonly string[],
    runOpts?: { ignoreExitCode1?: boolean; windowsVerbatimArguments?: boolean },
  ) => {
    const baseOpts = {
      shell: false as const,
      timeout: 10_000,
      windowsHide: false,
      ...(runOpts?.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      env: safeEnv,
    }
    if (opts.execFileImpl) {
      await opts.execFileImpl(bin, args, baseOpts)
      return
    }
    await runExecFileSafe(bin, args, { ...baseOpts, ignoreExitCode1: runOpts?.ignoreExitCode1 })
  }

  if (spec.primary) {
    try {
      await runCmd(spec.primary.bin, spec.primary.args)
      return { path, revealed: true, platform: normalizeRevealPlatform(platform) }
    } catch {
      // Fall through to `xdg-open` parent directory when D-Bus FileManager1 is unavailable.
    }
  }
  try {
    await runCmd(spec.bin, spec.args, {
      ignoreExitCode1: spec.ignoreExitCode1,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    })
  } catch (e) {
    throw new ProtocolError('E_INTERNAL', e instanceof Error ? e.message : 'failed to launch OS file manager', {
      path,
      platform,
      reason: 'reveal_failed',
    } as never)
  }
  return { path, revealed: true, platform: normalizeRevealPlatform(platform) }
}
