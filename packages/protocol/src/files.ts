/**
 * Read-only file access for the right-hand inspector (Files tab): the agent's presented files and files the owner opens
 * themselves. The DEVICE performs the read (its workspace scopes apply); the hub only forwards.
 *
 * Chunked binary read (`node.file.stat` + `node.file.read_chunk`) and preview MIME classification adapted from Orca
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.): `src/shared/file-preview/file-preview-kind.ts` and
 * `src/renderer/src/runtime/files/reads/runtime-paged-file-read.ts`.
 */
import { z } from 'zod'
import { looseObject } from './common.ts'

/** 384 KiB raw chunk (multiple of 3 -> unpadded 512 KiB base64, safely under the 1 MiB WS frame limit). */
export const FILE_CHUNK_DEFAULT_BYTES = 393_216
/** Maximum bytes per `node.file.read_chunk` RPC (~699 KiB base64, safely under 1 MiB WS frame limit). */
export const FILE_CHUNK_MAX_BYTES = 524_288
/** Maximum file size streamed whole for inline previews (50 MiB, matching Orca's paged preview cap). */
export const FILE_RAW_MAX_BYTES = 52_428_800
/** Maximum file size streamed for explicit file downloads (100 MiB, covers desktop/mobile installers). */
export const FILE_DOWNLOAD_MAX_BYTES = 104_857_600

export const FILE_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.dib': 'image/bmp',
  '.ico': 'image/x-icon',
  '.cur': 'image/x-icon',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.hif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.jp2': 'image/jp2',
  '.j2k': 'image/jp2',
  '.jxl': 'image/jxl',
})

export const FILE_MEDIA_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
})

const EXTRA_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.ipynb': 'application/x-ipynb+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.geojson': 'application/geo+json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'application/toml; charset=utf-8',
  '.mmd': 'text/plain; charset=utf-8',
  '.mermaid': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.bz2': 'application/x-bzip2',
  '.xz': 'application/x-xz',
  '.rar': 'application/vnd.rar',
  '.dmg': 'application/x-apple-diskimage',
  '.pkg': 'application/x-newton-compatible-pkg',
  '.mpkg': 'application/x-newton-compatible-pkg',
  '.apk': 'application/vnd.android.package-archive',
  '.ipa': 'application/octet-stream',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.msi': 'application/x-msi',
  '.deb': 'application/vnd.debian.binary-package',
  '.rpm': 'application/x-rpm',
  '.appimage': 'application/octet-stream',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
})

/** Extension as `.ext`, lower-cased; bare dotfiles (e.g. `.env`) return `''`. */
export function filePathExtension(filePath: string): string {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

/** MIME type derived from filename extension; falls back to `application/octet-stream`. */
export function fileMimeTypeForPath(filePath: string): string {
  const ext = filePathExtension(filePath)
  if (!ext) return 'application/octet-stream'
  return FILE_IMAGE_MIME_TYPES[ext] ?? FILE_MEDIA_MIME_TYPES[ext] ?? EXTRA_MIME_TYPES[ext] ?? 'application/octet-stream'
}

/** `node.file.read` params. A relative path is rejected by the device (paths are device-absolute or `~/...`). */
export const FileReadParamsSchema = looseObject({
  path: z.string().min(1).max(4_000),
  /** Defaults to the device's own read cap (1 MiB). */
  maxBytes: z.number().int().min(1).max(1_048_576).optional(),
})
export type FileReadParams = z.infer<typeof FileReadParamsSchema>

export const FileReadResultSchema = looseObject({
  path: z.string().max(4_000),
  text: z.string(),
  bytes: z.number().int().nonnegative(),
  /** The file is larger than the returned window (a viewer can say so, never pretend it is complete). */
  truncated: z.boolean(),
})
export type FileReadResult = z.infer<typeof FileReadResultSchema>

/** `node.file.stat` params: inspect file kind, size, and mtime before streaming binary or large previews. */
export const FileStatParamsSchema = looseObject({
  path: z.string().min(1).max(4_000),
})
export type FileStatParams = z.infer<typeof FileStatParamsSchema>

export const FileStatResultSchema = looseObject({
  path: z.string().max(4_000),
  kind: z.enum(['file', 'dir', 'symlink', 'other']),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
  ctimeMs: z.number().nonnegative().optional(),
  mimeType: z.string().max(200).optional(),
})
export type FileStatResult = z.infer<typeof FileStatResultSchema>

/** `node.file.read_chunk` params: read one binary slice `[offset, offset+length)` as base64. */
export const FileReadChunkParamsSchema = looseObject({
  path: z.string().min(1).max(4_000),
  offset: z.number().int().nonnegative(),
  length: z.number().int().min(1).max(FILE_CHUNK_MAX_BYTES).default(FILE_CHUNK_DEFAULT_BYTES),
})
export type FileReadChunkParams = z.infer<typeof FileReadChunkParamsSchema>

export const FileReadChunkResultSchema = looseObject({
  path: z.string().max(4_000),
  offset: z.number().int().nonnegative(),
  bytesRead: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
  eof: z.boolean(),
  contentBase64: z.string(),
})
export type FileReadChunkResult = z.infer<typeof FileReadChunkResultSchema>

/** `node.file.list` params: one directory inside the device workspace/home scopes. */
export const FileListParamsSchema = looseObject({ path: z.string().min(1).max(4_000) })
export type FileListParams = z.infer<typeof FileListParamsSchema>

export const FileEntrySchema = looseObject({
  name: z.string().min(1).max(1_000),
  kind: z.enum(['file', 'dir', 'symlink', 'other']),
  size: z.number().int().nonnegative().optional(),
  mtimeMs: z.number().nonnegative().optional(),
})
export type FileEntry = z.infer<typeof FileEntrySchema>

export const FileListResultSchema = looseObject({
  path: z.string().max(4_000),
  entries: z.array(FileEntrySchema).max(2_000),
  truncated: z.boolean(),
})
export type FileListResult = z.infer<typeof FileListResultSchema>

/** `node.file.reveal` params: reveal one existing file or directory in the device's native OS file manager. */
export const FileRevealParamsSchema = looseObject({
  path: z.string().min(1).max(4_000),
})
export type FileRevealParams = z.infer<typeof FileRevealParamsSchema>

export const FileRevealResultSchema = looseObject({
  path: z.string().max(4_000),
  revealed: z.boolean(),
  platform: z.enum(['darwin', 'win32', 'linux', 'other']),
})
export type FileRevealResult = z.infer<typeof FileRevealResultSchema>
