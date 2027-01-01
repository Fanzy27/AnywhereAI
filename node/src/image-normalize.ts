/**
 * Device-side image magic-byte sniffing and automatic transcoding/normalization to universally supported
 * PNG / JPEG formats (ensuring `mediaType` and binary bytes always match 100% across Antigravity/ACP,
 * Claude, Codex, and DSH, and preventing upstream HTTP 400 / INVALID_ARGUMENT errors). Own work.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import {
  ALL_IMAGE_INPUT_MIMES,
  ATTACHMENT_LIMITS,
  CONVERTIBLE_IMAGE_MIMES,
  MAX_IMAGE_INPUT_PIXELS,
  canonicalizeImageMime,
  exceedsImageExpansionGuard,
  exceedsImagePixelLimits,
  imageMimeFromFileName,
  sniffImageBytes,
  sniffNonImageSignature,
  type AttachmentMediaError,
  type SniffedImageInfo,
} from '@anywhereai/protocol'
import { scrubChildEnv } from './path-guard.ts'

const execFileAsync = promisify(execFile)

const IMAGEMAGICK_INPUT_CODER: Readonly<Record<string, string>> = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
  'image/x-icon': 'ico',
  'image/jp2': 'jp2',
  'image/jxl': 'jxl',
  'image/svg+xml': 'svg',
})

const IMAGEMAGICK_RESOURCE_LIMIT_ARGS: readonly string[] = [
  '-limit', 'area', '256MB',
  '-limit', 'memory', '256MB',
  '-limit', 'map', '512MB',
]

export type ImageExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; encoding?: BufferEncoding; env?: Record<string, string> },
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>

const defaultExecFile: ImageExecFileFn = (file, args, options) =>
  execFileAsync(file, [...args], options) as Promise<{ stdout: string | Buffer; stderr: string | Buffer }>

/** Build hardened ImageMagick args with resource limits and explicit input coder prefix (blocks mvg/msl/ps/pdf delegates). */
export function buildImageMagickTranscodeArgs(opts: {
  filePath: string
  sourceMime: string
  targetFormat: 'png' | 'jpeg'
  maxDimension: number
  quality: number
  tmpOut: string
}): string[] | undefined {
  const coder = IMAGEMAGICK_INPUT_CODER[canonicalizeImageMime(opts.sourceMime) ?? '']
  if (!coder) return undefined
  const srcSpec = `${coder}:${opts.filePath}[0]`
  const args: string[] = [
    ...IMAGEMAGICK_RESOURCE_LIMIT_ARGS,
    srcSpec,
    '-auto-orient',
    '-resize', `${String(opts.maxDimension)}x${String(opts.maxDimension)}>`,
    '-strip',
  ]
  if (opts.targetFormat === 'jpeg') {
    args.push('-background', 'white', '-alpha', 'remove', '-alpha', 'off', '-quality', String(opts.quality))
  }
  args.push(`${opts.targetFormat}:${opts.tmpOut}`)
  return args
}

/** Build hardened ffmpeg single-frame shrink-only args with `-nostdin`. */
export function buildFfmpegTranscodeArgs(opts: {
  filePath: string
  targetFormat: 'png' | 'jpeg'
  maxDimension: number
  quality: number
  tmpOut: string
}): string[] {
  const vf = `scale='min(${String(opts.maxDimension)},iw)':'min(${String(opts.maxDimension)},ih)':force_original_aspect_ratio=decrease`
  const args = ['-nostdin', '-y', '-i', opts.filePath, '-frames:v', '1', '-vf', vf]
  if (opts.targetFormat === 'jpeg') args.push('-q:v', opts.quality >= 82 ? '3' : '5')
  args.push(opts.tmpOut)
  return args
}

const TRANSCODE_TIMEOUT_MS = 10_000
const DEFAULT_MAX_DIMENSION = 2048
/** Keep inline image payloads safely under Anthropic's 5 MiB base64 cap (~3.6 MiB raw -> ~4.8 MiB base64). */
const SAFE_INLINE_RAW_TARGET_BYTES = 3_600_000
/** PNG ceiling before preferring JPEG for large photographic/noisy inputs. */
const PNG_PREFERRED_MAX_BYTES = 2_400_000

type SharpFn = (input: Buffer, opts?: Record<string, unknown>) => {
  metadata(): Promise<{ width?: number; height?: number; hasAlpha?: boolean }>
  resize(opts: Record<string, unknown>): ReturnType<SharpFn>
  flatten(opts: Record<string, unknown>): ReturnType<SharpFn>
  png(opts?: Record<string, unknown>): ReturnType<SharpFn>
  jpeg(opts?: Record<string, unknown>): ReturnType<SharpFn>
  toBuffer(): Promise<Buffer>
}

let sharpProbeDone = false
let cachedSharp: SharpFn | null = null

async function loadOptionalSharp(): Promise<SharpFn | null> {
  if (sharpProbeDone) return cachedSharp
  sharpProbeDone = true
  try {
    const mod = (await import('sharp' as string)) as { default?: SharpFn; cache?: (v: boolean) => void; concurrency?: (n: number) => void }
    const fn = (mod?.default ?? mod) as unknown as (SharpFn & { cache?: (v: boolean) => void; concurrency?: (n: number) => void }) | undefined
    if (typeof fn === 'function') {
      try { fn.cache?.(false) } catch { /* ignore */ }
      try { fn.concurrency?.(1) } catch { /* ignore */ }
      cachedSharp = fn
    }
  } catch {
    cachedSharp = null
  }
  return cachedSharp
}

async function querySipsDimensions(
  filePath: string,
  runExec: ImageExecFileFn = defaultExecFile,
  childEnv: Record<string, string> = scrubChildEnv(process.env),
): Promise<{ width?: number; height?: number; hasAlpha?: boolean }> {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sips')) return {}
  try {
    const { stdout } = await runExec(
      '/usr/bin/sips',
      ['-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'hasAlpha', filePath],
      { timeout: 4_000, encoding: 'utf8', env: childEnv },
    )
    const outStr = typeof stdout === 'string' ? stdout : stdout.toString('utf8')
    const w = /pixelWidth:\s*(\d+)/i.exec(outStr)?.[1]
    const h = /pixelHeight:\s*(\d+)/i.exec(outStr)?.[1]
    const a = /hasAlpha:\s*(yes|no)/i.exec(outStr)?.[1]?.toLowerCase()
    const width = w ? Number.parseInt(w, 10) : undefined
    const height = h ? Number.parseInt(h, 10) : undefined
    return {
      ...(width && width > 0 ? { width } : {}),
      ...(height && height > 0 ? { height } : {}),
      ...(a ? { hasAlpha: a === 'yes' } : {}),
    }
  } catch {
    return {}
  }
}

export interface TranscodeResult {
  readonly data: Buffer
  readonly mediaType: 'image/png' | 'image/jpeg'
  readonly info: SniffedImageInfo
}

/**
 * Best-effort local raster transcoding chain:
 * 1. Optional `sharp` (libvips)
 * 2. macOS built-in `/usr/bin/sips` (never upscales small images)
 * 3. ImageMagick (`magick` / `convert`, first frame `[0]`, shrink-only `>`)
 * 4. `ffmpeg` (single frame, shrink-only)
 * 5. Specialized CLI decoders (`dwebp`, `heif-convert`, `rsvg-convert`)
 */
export async function transcodeImageFile(opts: {
  filePath: string
  data: Buffer
  sourceMime: string
  targetFormat: 'png' | 'jpeg'
  maxDimension?: number
  quality?: number
  knownWidth?: number
  knownHeight?: number
  disableExternalTools?: boolean
  /** Test-only hook for deterministic inspection of external tool args and scrubbed child env. */
  _execFile?: ImageExecFileFn
}): Promise<TranscodeResult | undefined> {
  // Refuse decompression-bomb pixel dimensions before invoking any native or external decoder.
  if (exceedsImagePixelLimits(opts.knownWidth, opts.knownHeight)) {
    return undefined
  }

  const maxDim = opts.maxDimension ?? DEFAULT_MAX_DIMENSION
  const quality = opts.quality ?? 84
  const wantMime: 'image/png' | 'image/jpeg' = opts.targetFormat === 'png' ? 'image/png' : 'image/jpeg'
  const runExec = opts._execFile ?? defaultExecFile
  const childEnv = scrubChildEnv(process.env)

  const acceptOut = (buf: Buffer | undefined): TranscodeResult | undefined => {
    if (!buf || buf.length === 0) return undefined
    const info = sniffImageBytes(buf)
    if (!info || info.mime !== wantMime) return undefined
    return { data: buf, mediaType: wantMime, info }
  }

  // 1) Optional sharp
  if (!opts.disableExternalTools && !opts._execFile) {
    const sharp = await loadOptionalSharp()
    if (sharp) {
      try {
        let pipe = sharp(opts.data, { pages: 1, limitInputPixels: MAX_IMAGE_INPUT_PIXELS })
        pipe = pipe.resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
        if (opts.targetFormat === 'jpeg') {
          pipe = pipe.flatten({ background: '#ffffff' }).jpeg({ quality })
        } else {
          pipe = pipe.png({ compressionLevel: 6 })
        }
        const out = await pipe.toBuffer()
        const valid = acceptOut(out)
        if (valid) return valid
      } catch { /* fall through */ }
    }
  }

  if (opts.disableExternalTools) return undefined

  const ext = opts.targetFormat === 'png' ? 'png' : 'jpg'
  const suffix = randomBytes(6).toString('hex')
  const tmpOut = `${opts.filePath}.tr-${suffix}.${ext}`
  const tmpMid = `${opts.filePath}.mid-${suffix}.png`

  const readTmp = async (p: string): Promise<TranscodeResult | undefined> => {
    if (!existsSync(p)) return undefined
    const buf = await readFile(p).catch(() => undefined)
    return acceptOut(buf)
  }

  try {
    // 2) macOS /usr/bin/sips (fast native ImageIO: supports WebP, HEIC/HEIF, BMP, TIFF, GIF, JP2, PNG, JPEG)
    const sipsUnsupported = opts.sourceMime === 'image/svg+xml' || opts.sourceMime === 'image/x-icon' || opts.sourceMime === 'image/jxl'
    if (!sipsUnsupported && process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
      try {
        let w = opts.knownWidth
        let h = opts.knownHeight
        if (!w || !h) {
          const probed = await querySipsDimensions(opts.filePath, runExec, childEnv)
          w = w ?? probed.width
          h = h ?? probed.height
        }
        if (exceedsImagePixelLimits(w, h)) return undefined
        const needsScale = Boolean(w && h && Math.max(w, h) > maxDim)
        const args: string[] = []
        if (needsScale) args.push('-Z', String(maxDim))
        args.push('-s', 'format', opts.targetFormat)
        if (opts.targetFormat === 'jpeg') {
          args.push('-s', 'formatOptions', String(quality))
        }
        args.push(opts.filePath, '--out', tmpOut)
        await runExec('/usr/bin/sips', args, { timeout: TRANSCODE_TIMEOUT_MS, env: childEnv })
        const valid = await readTmp(tmpOut)
        if (valid) return valid
      } catch { /* fall through */ }
      await unlink(tmpOut).catch(() => undefined)
    }

    // 3) ImageMagick (`magick`, then legacy `convert`) — explicit input coder prefix & resource limits
    const magickArgs = buildImageMagickTranscodeArgs({
      filePath: opts.filePath,
      sourceMime: opts.sourceMime,
      targetFormat: opts.targetFormat,
      maxDimension: maxDim,
      quality,
      tmpOut,
    })
    if (magickArgs) {
      for (const bin of ['magick', 'convert'] as const) {
        try {
          await runExec(bin, magickArgs, { timeout: TRANSCODE_TIMEOUT_MS, env: childEnv })
          const valid = await readTmp(tmpOut)
          if (valid) return valid
        } catch { /* try next */ }
        await unlink(tmpOut).catch(() => undefined)
      }
    }

    // 4) ffmpeg (always `-nostdin` and scrubbed env)
    if (opts.sourceMime !== 'image/svg+xml') {
      try {
        const args = buildFfmpegTranscodeArgs({
          filePath: opts.filePath,
          targetFormat: opts.targetFormat,
          maxDimension: maxDim,
          quality,
          tmpOut,
        })
        await runExec('ffmpeg', args, { timeout: TRANSCODE_TIMEOUT_MS, env: childEnv })
        const valid = await readTmp(tmpOut)
        if (valid) return valid
      } catch { /* try specialized decoders */ }
      await unlink(tmpOut).catch(() => undefined)
    }

    // 5) Specialized format decoders -> PNG (then optional JPEG pass)
    if (opts.sourceMime === 'image/webp') {
      try {
        await runExec('dwebp', [opts.filePath, '-o', tmpMid], { timeout: TRANSCODE_TIMEOUT_MS, env: childEnv })
        if (opts.targetFormat === 'png') {
          const valid = await readTmp(tmpMid)
          if (valid) return valid
        } else if (existsSync(tmpMid)) {
          const midBuf = await readFile(tmpMid)
          const sub = await transcodeImageFile({
            filePath: tmpMid,
            data: midBuf,
            sourceMime: 'image/png',
            targetFormat: 'jpeg',
            maxDimension: maxDim,
            quality,
            ...(opts._execFile ? { _execFile: opts._execFile } : {}),
          })
          if (sub) return sub
        }
      } catch { /* ignore */ }
    } else if (opts.sourceMime === 'image/heic' || opts.sourceMime === 'image/heif' || opts.sourceMime === 'image/avif') {
      try {
        await runExec('heif-convert', ['-q', String(quality), opts.filePath, tmpOut], { timeout: TRANSCODE_TIMEOUT_MS, env: childEnv })
        const valid = await readTmp(tmpOut)
        if (valid) return valid
      } catch { /* ignore */ }
    } else if (opts.sourceMime === 'image/svg+xml') {
      try {
        await runExec('rsvg-convert', ['-a', '-w', String(maxDim), '-h', String(maxDim), '--keep-aspect-ratio', opts.filePath, '-o', tmpMid], { timeout: TRANSCODE_TIMEOUT_MS, env: childEnv })
        if (opts.targetFormat === 'png') {
          const valid = await readTmp(tmpMid)
          if (valid) return valid
        } else if (existsSync(tmpMid)) {
          const midBuf = await readFile(tmpMid)
          const sub = await transcodeImageFile({
            filePath: tmpMid,
            data: midBuf,
            sourceMime: 'image/png',
            targetFormat: 'jpeg',
            maxDimension: maxDim,
            quality,
            ...(opts._execFile ? { _execFile: opts._execFile } : {}),
          })
          if (sub) return sub
        }
      } catch { /* ignore */ }
    }

    return undefined
  } finally {
    await unlink(tmpOut).catch(() => undefined)
    await unlink(tmpMid).catch(() => undefined)
  }
}

/**
 * Re-encode an image buffer/file into a conservative, universally accepted JPEG (`<= 1600px`, q=82 -> 70)
 * used as an automatic fallback when an image hits size/expansion limits or upstream 400 retry.
 */
export async function transcodeImageToSafeJpeg(
  filePath: string,
  data: Buffer,
  sourceMime: string,
  opts?: { maxDimension?: number; quality?: number },
): Promise<TranscodeResult | undefined> {
  const info = sniffImageBytes(data)
  const effectiveSource = info?.mime ?? canonicalizeImageMime(sourceMime) ?? 'image/png'
  let srcPath = filePath
  let tempInput: string | undefined
  if (!srcPath || !existsSync(srcPath)) {
    const tmp = `${filePath || '/tmp/aa-img'}.src-${randomBytes(6).toString('hex')}`
    await writeFile(tmp, data, { mode: 0o600 })
    srcPath = tmp
    tempInput = tmp
  }
  try {
    const first = await transcodeImageFile({
      filePath: srcPath,
      data,
      sourceMime: effectiveSource,
      targetFormat: 'jpeg',
      maxDimension: opts?.maxDimension ?? 1600,
      quality: opts?.quality ?? 82,
      ...(info?.width ? { knownWidth: info.width } : {}),
      ...(info?.height ? { knownHeight: info.height } : {}),
    })
    if (first && first.data.length <= SAFE_INLINE_RAW_TARGET_BYTES) return first
    const second = await transcodeImageFile({
      filePath: srcPath,
      data,
      sourceMime: effectiveSource,
      targetFormat: 'jpeg',
      maxDimension: 1280,
      quality: 70,
      ...(info?.width ? { knownWidth: info.width } : {}),
      ...(info?.height ? { knownHeight: info.height } : {}),
    })
    return second ?? first
  } finally {
    if (tempInput) await unlink(tempInput).catch(() => undefined)
  }
}

async function writeNormalizedSibling(basePath: string, data: Buffer, mimeType: 'image/png' | 'image/jpeg'): Promise<string> {
  const ext = mimeType === 'image/png' ? 'png' : 'jpg'
  const dest = `${basePath}.norm.${ext}`
  const tmp = `${dest}.tmp-${randomBytes(6).toString('hex')}`
  try {
    await writeFile(tmp, data, { mode: 0o600 })
    await rename(tmp, dest)
    return dest
  } catch (err) {
    await unlink(tmp).catch(() => undefined)
    throw err
  }
}

export interface NormalizedImageOutcome {
  /** Normalized image bytes for inline base64 delivery (undefined when unsupported/oversized). */
  readonly data?: Buffer | undefined
  /** Truthful, verified MIME matching `data` bytes (100% aligned). */
  readonly mediaType?: string | undefined
  /** Original declared/sniffed MIME prior to transcoding, if changed. */
  readonly originalMediaType?: string | undefined
  /** Normalized `.png`/`.jpg` path on disk when transcoded or extension-aligned. */
  readonly normalizedLocalPath?: string | undefined
  /** Structured preflight error when an image cannot be safely sent to vision executors. */
  readonly imageError?: AttachmentMediaError | undefined
}

export function isImageAttachmentLike(att: { kind?: string; mediaType?: string; name?: string }): boolean {
  if (att.kind === 'image') return true
  const mt = canonicalizeImageMime(att.mediaType)
  if (mt && (mt.startsWith('image/') || ALL_IMAGE_INPUT_MIMES.has(mt))) return true
  if (!mt || mt === 'application/octet-stream') {
    return imageMimeFromFileName(att.name) !== undefined
  }
  return false
}

/**
 * Sniff true binary bytes of a cached image attachment, automatically normalize wide formats
 * (`webp`, `heic`, `heif`, `avif`, `bmp`, `tiff`, `ico`, `jp2`, `jxl`, safe `svg`) and oversized /
 * high-expansion PNG/JPEGs into universal `image/png` or `image/jpeg`, and report structured
 * `AttachmentMediaError`s whenever an image is corrupted, mismatched, unsafe, or unconvertible.
 */
export async function normalizeImageAttachment(opts: {
  filePath: string
  data: Buffer
  name: string
  kind: 'image' | 'file' | 'paste'
  declaredMediaType?: string | undefined
  maxImageBytes?: number | undefined
  disableExternalTools?: boolean | undefined
}): Promise<NormalizedImageOutcome> {
  const maxBytes = opts.maxImageBytes ?? ATTACHMENT_LIMITS.maxImageBytes
  const declaredMime = canonicalizeImageMime(opts.declaredMediaType) ?? imageMimeFromFileName(opts.name)
  const sniffed = sniffImageBytes(opts.data)
  const nonImg = sniffed ? undefined : sniffNonImageSignature(opts.data)

  // 1) Reject obvious non-image files masquerading as images (e.g. HTML error page saved as image.webp / .png)
  if (!sniffed && nonImg && (opts.kind === 'image' || declaredMime?.startsWith('image/'))) {
    return {
      mediaType: declaredMime,
      imageError: {
        code: 'E_UNSUPPORTED_MEDIA',
        reason: 'mime_mismatch',
        fileName: opts.name,
        ...(declaredMime ? { declaredMediaType: declaredMime } : {}),
        detectedMediaType: nonImg,
      },
    }
  }

  const effectiveMime = sniffed?.mime ?? declaredMime

  // 2) Fail-closed security guard for SVG: block active scripts/XXE/external refs, oversized SVGs, or unrecognized SVG payloads
  if (effectiveMime === 'image/svg+xml' && (!sniffed || sniffed.svgUnsafe)) {
    return {
      mediaType: 'image/svg+xml',
      imageError: {
        code: 'E_UNSUPPORTED_MEDIA',
        reason: 'blocked_svg',
        fileName: opts.name,
        declaredMediaType: declaredMime ?? 'image/svg+xml',
        detectedMediaType: sniffed?.mime ?? 'image/svg+xml',
      },
    }
  }

  // 2.5) Pre-decode pixel dimension & area hard cap (blocks memory DoS / decompression bombs before any transcoder or GIF passthrough)
  if (sniffed && exceedsImagePixelLimits(sniffed.width, sniffed.height)) {
    return {
      mediaType: effectiveMime,
      imageError: {
        code: 'E_UNSUPPORTED_MEDIA',
        reason: 'expansion_limit',
        fileName: opts.name,
        ...(declaredMime ? { declaredMediaType: declaredMime } : {}),
        detectedMediaType: sniffed.mime,
        sizeBytes: opts.data.length,
      },
    }
  }

  // 3) Oversized images (> maxBytes, e.g. > 10 MiB): attempt downscale to safe JPEG before rejecting
  if (opts.data.length > maxBytes) {
    if (sniffed && sniffed.mime !== 'image/gif') {
      const shrunk = await transcodeImageFile({
        filePath: opts.filePath,
        data: opts.data,
        sourceMime: sniffed.mime,
        targetFormat: 'jpeg',
        maxDimension: DEFAULT_MAX_DIMENSION,
        quality: 82,
        ...(sniffed.width ? { knownWidth: sniffed.width } : {}),
        ...(sniffed.height ? { knownHeight: sniffed.height } : {}),
        disableExternalTools: opts.disableExternalTools,
      })
      if (shrunk && shrunk.data.length <= maxBytes) {
        const normalizedLocalPath = await writeNormalizedSibling(opts.filePath, shrunk.data, shrunk.mediaType).catch(() => undefined)
        return {
          data: shrunk.data,
          mediaType: shrunk.mediaType,
          originalMediaType: effectiveMime,
          ...(normalizedLocalPath ? { normalizedLocalPath } : {}),
        }
      }
    }
    return {
      mediaType: effectiveMime,
      // Do not attach imageError for unreadable synthetic buffers > maxBytes unless they had a real image signature,
      // preserving graceful text-path fallback when oversized images are simply referenced by path.
      ...(sniffed ? {
        imageError: {
          code: 'E_UNSUPPORTED_MEDIA',
          reason: 'image_too_large',
          fileName: opts.name,
          ...(effectiveMime ? { declaredMediaType: effectiveMime } : {}),
          sizeBytes: opts.data.length,
          maxBytes,
        },
      } : {}),
    }
  }

  // 4) Wide / non-universal image formats (WebP, HEIC/HEIF, AVIF, BMP, TIFF, ICO, JP2, JXL, SVG) -> ALWAYS normalize to PNG/JPEG
  if (effectiveMime && CONVERTIBLE_IMAGE_MIMES.has(effectiveMime)) {
    // Decide preferred target: PNG for crisp screenshots/alpha/icons/SVG; fall back to JPEG if large or triggers expansion guard.
    const preferPng = effectiveMime === 'image/svg+xml'
      || effectiveMime === 'image/x-icon'
      || effectiveMime === 'image/bmp'
      || effectiveMime === 'image/webp'
      || sniffed?.hasAlpha === true

    let converted: TranscodeResult | undefined
    if (preferPng) {
      const asPng = await transcodeImageFile({
        filePath: opts.filePath,
        data: opts.data,
        sourceMime: effectiveMime,
        targetFormat: 'png',
        maxDimension: DEFAULT_MAX_DIMENSION,
        ...(sniffed?.width ? { knownWidth: sniffed.width } : {}),
        ...(sniffed?.height ? { knownHeight: sniffed.height } : {}),
        disableExternalTools: opts.disableExternalTools,
      })
      if (
        asPng
        && asPng.data.length <= PNG_PREFERRED_MAX_BYTES
        && !exceedsImageExpansionGuard(asPng.info.width, asPng.info.height, asPng.data.length)
      ) {
        converted = asPng
      } else {
        // Large or high-expansion PNG -> re-encode to universal JPEG
        const asJpg = await transcodeImageFile({
          filePath: opts.filePath,
          data: opts.data,
          sourceMime: effectiveMime,
          targetFormat: 'jpeg',
          maxDimension: DEFAULT_MAX_DIMENSION,
          quality: 84,
          ...(sniffed?.width ? { knownWidth: sniffed.width } : {}),
          ...(sniffed?.height ? { knownHeight: sniffed.height } : {}),
          disableExternalTools: opts.disableExternalTools,
        })
        if (asJpg && asJpg.data.length <= SAFE_INLINE_RAW_TARGET_BYTES) {
          converted = asJpg
        } else if (asPng && asPng.data.length <= maxBytes && !exceedsImageExpansionGuard(asPng.info.width, asPng.info.height, asPng.data.length)) {
          converted = asPng
        } else if (asJpg && asJpg.data.length <= maxBytes) {
          converted = asJpg
        }
      }
    } else {
      const asJpg = await transcodeImageFile({
        filePath: opts.filePath,
        data: opts.data,
        sourceMime: effectiveMime,
        targetFormat: 'jpeg',
        maxDimension: DEFAULT_MAX_DIMENSION,
        quality: 84,
        ...(sniffed?.width ? { knownWidth: sniffed.width } : {}),
        ...(sniffed?.height ? { knownHeight: sniffed.height } : {}),
        disableExternalTools: opts.disableExternalTools,
      })
      if (asJpg && asJpg.data.length <= maxBytes) {
        converted = asJpg
      } else {
        const asPng = await transcodeImageFile({
          filePath: opts.filePath,
          data: opts.data,
          sourceMime: effectiveMime,
          targetFormat: 'png',
          maxDimension: DEFAULT_MAX_DIMENSION,
          ...(sniffed?.width ? { knownWidth: sniffed.width } : {}),
          ...(sniffed?.height ? { knownHeight: sniffed.height } : {}),
          disableExternalTools: opts.disableExternalTools,
        })
        if (asPng && asPng.data.length <= maxBytes) converted = asPng
      }
    }

    if (converted) {
      const normalizedLocalPath = await writeNormalizedSibling(opts.filePath, converted.data, converted.mediaType).catch(() => undefined)
      return {
        data: converted.data,
        mediaType: converted.mediaType,
        originalMediaType: effectiveMime,
        ...(normalizedLocalPath ? { normalizedLocalPath } : {}),
      }
    }

    // Conversion failed: fail closed with a clear structured error rather than forwarding raw unsupported/corrupt bytes to upstream 400!
    return {
      mediaType: effectiveMime,
      imageError: {
        code: 'E_UNSUPPORTED_MEDIA',
        reason: sniffed ? 'transcode_unavailable' : 'corrupt_image',
        fileName: opts.name,
        ...(declaredMime ? { declaredMediaType: declaredMime } : {}),
        ...(sniffed?.mime ? { detectedMediaType: sniffed.mime } : {}),
      },
    }
  }

  // 5) GIF: preserve valid GIF bytes (for animated GIFs & existing contract), unless mismatched magic was handled above
  if (effectiveMime === 'image/gif') {
    if (!sniffed) {
      return {
        mediaType: 'image/gif',
        imageError: {
          code: 'E_UNSUPPORTED_MEDIA',
          reason: 'corrupt_image',
          fileName: opts.name,
          declaredMediaType: declaredMime ?? 'image/gif',
        },
      }
    }
    return {
      data: opts.data,
      mediaType: 'image/gif',
      ...(declaredMime && declaredMime !== 'image/gif' ? { originalMediaType: declaredMime } : {}),
    }
  }

  // 6) PNG / JPEG (already universal): compress/resize if oversized, > 2048px, or expansion-ratio risky, and align extension if sniffed MIME differed
  if (effectiveMime === 'image/png' || effectiveMime === 'image/jpeg') {
    const needsResizeOrCompress =
      opts.data.length > SAFE_INLINE_RAW_TARGET_BYTES
      || Boolean(sniffed?.width && sniffed?.height && Math.max(sniffed.width, sniffed.height) > DEFAULT_MAX_DIMENSION)
      || exceedsImageExpansionGuard(sniffed?.width, sniffed?.height, opts.data.length)

    if (needsResizeOrCompress) {
      const compressed = await transcodeImageFile({
        filePath: opts.filePath,
        data: opts.data,
        sourceMime: effectiveMime,
        targetFormat: 'jpeg',
        maxDimension: DEFAULT_MAX_DIMENSION,
        quality: 82,
        ...(sniffed?.width ? { knownWidth: sniffed.width } : {}),
        ...(sniffed?.height ? { knownHeight: sniffed.height } : {}),
        disableExternalTools: opts.disableExternalTools,
      })
      if (compressed && compressed.data.length <= maxBytes && (compressed.data.length < opts.data.length || exceedsImageExpansionGuard(sniffed?.width, sniffed?.height, opts.data.length))) {
        const normalizedLocalPath = await writeNormalizedSibling(opts.filePath, compressed.data, compressed.mediaType).catch(() => undefined)
        return {
          data: compressed.data,
          mediaType: compressed.mediaType,
          originalMediaType: effectiveMime,
          ...(normalizedLocalPath ? { normalizedLocalPath } : {}),
        }
      }
    }

    // If declared extension/MIME disagreed with real PNG/JPEG bytes (e.g. PNG bytes saved as photo.jpg),
    // write a matching-extension sibling so file-path adapters (Codex localImage) see consistent extension & bytes.
    const extMime = imageMimeFromFileName(opts.name)
    let normalizedLocalPath: string | undefined
    if (sniffed && extMime && extMime !== effectiveMime) {
      normalizedLocalPath = await writeNormalizedSibling(opts.filePath, opts.data, effectiveMime).catch(() => undefined)
    }

    return {
      data: opts.data,
      mediaType: effectiveMime,
      ...(declaredMime && declaredMime !== effectiveMime ? { originalMediaType: declaredMime } : {}),
      ...(normalizedLocalPath ? { normalizedLocalPath } : {}),
    }
  }

  // 7) Any other unknown `image/*` MIME (e.g. `image/x-raw`, `image/vnd.adobe.photoshop`) that could not be sniffed or converted
  if (opts.kind === 'image' || declaredMime?.startsWith('image/')) {
    return {
      mediaType: effectiveMime,
      imageError: {
        code: 'E_UNSUPPORTED_MEDIA',
        reason: 'unsupported_format',
        fileName: opts.name,
        ...(declaredMime ? { declaredMediaType: declaredMime } : {}),
        ...(sniffed?.mime ? { detectedMediaType: sniffed.mime } : {}),
      },
    }
  }

  return { mediaType: declaredMime }
}

/**
 * Verify a base64 image payload's leading bytes match `declaredMime`, correcting the MIME when actual
 * magic bytes identify a different image format so adapters NEVER emit mismatched `media_type`/`mimeType`.
 */
export function resolveVerifiedBase64ImageMime(base64: string, declaredMime: string | undefined): string {
  const clean = base64.trim()
  const prefixB64 = clean.slice(0, 64)
  try {
    const head = Buffer.from(prefixB64, 'base64')
    const sniffed = sniffImageBytes(head)
    if (sniffed?.mime) return sniffed.mime
  } catch { /* keep canonicalized declared */ }
  return canonicalizeImageMime(declaredMime) ?? 'image/png'
}
