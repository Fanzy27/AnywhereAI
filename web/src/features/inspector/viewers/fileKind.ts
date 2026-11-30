/**
 * Multi-format file preview classifier for the Orca Right Sidebar.
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 * `src/shared/file-preview/file-preview-kind.ts`, `image-mime-types.ts`, `media-mime-types.ts`, `binary-buffer.ts`.
 */
import { languageForPath } from '@deepseek-ai/dsh-util-code-language'

export type ViewerKind =
  | 'pdf'
  | 'image'
  | 'svg'
  | 'audio'
  | 'video'
  | 'markdown'
  | 'csv'
  | 'ipynb'
  | 'mermaid'
  | 'html'
  | 'json'
  | 'code'
  | 'text'
  | 'binary'

export const RASTER_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
})

export const AUDIO_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg',
})

export const VIDEO_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
})

const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx', '.mdown', '.mkd'])
const CSV_EXTS = new Set(['.csv', '.tsv'])
const MERMAID_EXTS = new Set(['.mmd', '.mermaid'])
const HTML_EXTS = new Set(['.html', '.htm'])
const JSON_EXTS = new Set(['.json', '.geojson'])
const BINARY_EXTS = new Set([
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp',
  '.exe', '.dll', '.so', '.dylib', '.node', '.wasm', '.pyc', '.pyo', '.class', '.jar',
  '.pt', '.pth', '.ckpt', '.safetensors', '.onnx', '.bin', '.dat', '.db', '.sqlite', '.sqlite3',
  '.parquet', '.arrow', '.feather', '.h5', '.hdf5', '.npz', '.npy', '.pkl', '.pickle',
  '.ttf', '.otf', '.woff', '.woff2', '.eot', '.dmg', '.pkg', '.deb', '.rpm', '.apk', '.ipa',
])

export const BINARY_PROBE_BYTES = 8192

/** Lower-cased `.ext` suffix; bare dotfiles such as `.env` return `''`. */
export function fileExtensionOf(filePath: string): string {
  const clean = filePath.split(/[?#]/)[0] ?? filePath
  const name = clean.slice(Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\')) + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

export function classifyFileKind(filePath: string, hintMime?: string): { kind: ViewerKind; mimeType: string } {
  const ext = fileExtensionOf(filePath)
  const baseMime = (hintMime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''

  if (ext === '.pdf' || baseMime === 'application/pdf') {
    return { kind: 'pdf', mimeType: 'application/pdf' }
  }
  if (ext === '.svg' || baseMime === 'image/svg+xml') {
    return { kind: 'svg', mimeType: 'image/svg+xml' }
  }
  if (RASTER_IMAGE_MIME_TYPES[ext]) {
    return { kind: 'image', mimeType: RASTER_IMAGE_MIME_TYPES[ext]! }
  }
  if (baseMime.startsWith('image/')) {
    return { kind: 'image', mimeType: baseMime }
  }
  if (AUDIO_MIME_TYPES[ext]) {
    return { kind: 'audio', mimeType: AUDIO_MIME_TYPES[ext]! }
  }
  if (baseMime.startsWith('audio/')) {
    return { kind: 'audio', mimeType: baseMime }
  }
  if (VIDEO_MIME_TYPES[ext]) {
    return { kind: 'video', mimeType: VIDEO_MIME_TYPES[ext]! }
  }
  if (baseMime.startsWith('video/')) {
    return { kind: 'video', mimeType: baseMime }
  }
  if (ext === '.ipynb') {
    return { kind: 'ipynb', mimeType: 'application/x-ipynb+json' }
  }
  if (MARKDOWN_EXTS.has(ext)) {
    return { kind: 'markdown', mimeType: 'text/markdown' }
  }
  if (CSV_EXTS.has(ext)) {
    return { kind: 'csv', mimeType: ext === '.tsv' ? 'text/tab-separated-values' : 'text/csv' }
  }
  if (MERMAID_EXTS.has(ext)) {
    return { kind: 'mermaid', mimeType: 'text/plain' }
  }
  if (HTML_EXTS.has(ext)) {
    return { kind: 'html', mimeType: 'text/html' }
  }
  if (JSON_EXTS.has(ext)) {
    return { kind: 'json', mimeType: 'application/json' }
  }
  if (BINARY_EXTS.has(ext)) {
    return { kind: 'binary', mimeType: baseMime || 'application/octet-stream' }
  }
  if (languageForPath(filePath) !== undefined) {
    return { kind: 'code', mimeType: 'text/plain' }
  }
  return { kind: 'text', mimeType: baseMime || 'text/plain' }
}

/** True when the file must be loaded as raw bytes (never decoded as UTF-8 text). */
export function isBinaryViewerKind(kind: ViewerKind): boolean {
  return kind === 'pdf' || kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'binary'
}

/** True when the viewer supports switching between rich Preview and raw Source. */
export function hasSourceToggle(kind: ViewerKind): boolean {
  return (
    kind === 'markdown' ||
    kind === 'svg' ||
    kind === 'csv' ||
    kind === 'ipynb' ||
    kind === 'mermaid' ||
    kind === 'html' ||
    kind === 'json'
  )
}

/** Sniff binary bytes (NUL byte or >5% non-whitespace control bytes in the first 8 KiB). */
export function isBinaryBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, BINARY_PROBE_BYTES)
  if (limit === 0) return false
  let control = 0
  for (let i = 0; i < limit; i++) {
    const b = bytes[i]!
    if (b === 0) return true
    if (b < 32 && b !== 9 && b !== 10 && b !== 13 && b !== 12 && b !== 27) control++
  }
  return control / limit > 0.05
}

export function formatFileBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
