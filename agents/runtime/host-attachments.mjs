// Shared DSH attachment preparation for host.mjs (Chief/Bots) and ordinary-host.mjs (ordinary DSH).
// Converts AnywhereAI LocalAttachment[] into DSH PromptContentPart[] or CommandSubmitAttachment[],
// staging non-image files and non-raster images via ctx.get('fileUploads'), always attaching the
// platform host path + Hub attachment_id reference (so even text-only models can inspect or forward
// attachments across devices), and gracefully degrading image -> file -> text-path on any DSH
// admission/storage error so sending an image never collapses into E_INTERNAL.
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'

export const RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

const EXT_TO_RASTER_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
])

const DEFAULT_FS = { readFile, stat, createReadStream }
// Cap inline base64 image payloads so a multi-image prompt never inflates 200+ MB inside host/IPC RAM;
// oversized images degrade cleanly to staged file attachments + host-path references.
const MAX_SINGLE_INLINE_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_TOTAL_INLINE_IMAGE_BYTES = 24 * 1024 * 1024

function cleanSingleLine(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\r\n\u0000-\u001f]+/g, ' ').trim()
}

function stripDataUrlPrefix(b64) {
  const trimmed = b64.trim()
  const m = /^data:[^,]*;base64,([\s\S]*)$/i.exec(trimmed)
  const payload = m ? m[1] : trimmed
  return payload.replace(/\s+/g, '')
}

/** Detect true image MIME from leading magic bytes (wide formats) so mismatched/non-raster bytes never claim a false MIME. */
export function sniffImageMagic(buf) {
  if (!buf || buf.length < 3) return undefined
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) return 'image/gif'
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp'
  if (bytes.length >= 18 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const dib = bytes.readUInt32LE(14)
    if (dib === 12 || dib === 40 || dib === 52 || dib === 56 || dib === 108 || dib === 124) return 'image/bmp'
  }
  if (
    bytes.length >= 4 && (
      (bytes[0] === 0x49 && bytes[1] === 0x49 && (bytes[2] === 0x2a || bytes[2] === 0x2b) && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && (bytes[3] === 0x2a || bytes[3] === 0x2b))
    )
  ) return 'image/tiff'
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const boxEnd = Math.min(bytes.length, Math.max(12, bytes.readUInt32BE(0)))
    const brands = [bytes.subarray(8, 12).toString('ascii')]
    for (let off = 16; off + 4 <= boxEnd && brands.length < 16; off += 4) {
      brands.push(bytes.subarray(off, off + 4).toString('ascii'))
    }
    if (brands.some((b) => b === 'avif' || b === 'avis' || b === 'avio')) return 'image/avif'
    if (brands.some((b) => b === 'heic' || b === 'heix' || b === 'hevc' || b === 'hevx')) return 'image/heic'
    if (brands.some((b) => b === 'mif1' || b === 'msf1' || b === 'heif')) return 'image/heif'
  }
  return undefined
}

/** Detect true raster image MIME from leading magic bytes so extension/header mismatches do not trigger IMAGE_TYPE_MISMATCH. */
export function sniffRasterMime(buf) {
  const magic = sniffImageMagic(buf)
  return magic && RASTER_IMAGE_MIMES.has(magic) ? magic : undefined
}

function inferRasterMime(att) {
  const raw = typeof att?.mediaType === 'string' ? att.mediaType.trim().toLowerCase() : ''
  if (raw !== '') {
    return RASTER_IMAGE_MIMES.has(raw) ? raw : undefined
  }
  if (att?.kind !== 'image') return undefined
  const ext = extname(String(att.name || att.localPath || '')).toLowerCase()
  const mapped = EXT_TO_RASTER_MIME.get(ext)
  if (mapped) return mapped
  // Only default to image/png if raw base64Image was supplied without extension/mediaType.
  return typeof att?.base64Image === 'string' && att.base64Image.length > 0 ? 'image/png' : undefined
}

export async function resolveRasterImage(att, fsImpl = DEFAULT_FS, { maxBytes = MAX_SINGLE_INLINE_IMAGE_BYTES } = {}) {
  if (att?.imageError) return undefined
  const declared = inferRasterMime(att)
  if (!declared) return undefined
  if (typeof att.base64Image === 'string' && att.base64Image.trim() !== '') {
    const data = stripDataUrlPrefix(att.base64Image)
    if (data !== '') {
      const approxBytes = Math.floor((data.length * 3) / 4)
      if (maxBytes > 0 && approxBytes > maxBytes) return undefined
      let mediaType = declared
      try {
        const prefix = Buffer.from(data.slice(0, 64), 'base64')
        const magic = sniffImageMagic(prefix)
        if (magic && !RASTER_IMAGE_MIMES.has(magic)) return undefined
        if (magic) mediaType = magic
      } catch { /* ignore invalid prefix during sniff */ }
      return {
        mediaType,
        data,
        ...(typeof att.name === 'string' && att.name !== '' ? { name: att.name } : {}),
      }
    }
  }
  const effectivePath = (typeof att.normalizedLocalPath === 'string' && att.normalizedLocalPath !== '')
    ? att.normalizedLocalPath
    : att.localPath
  if (typeof effectivePath === 'string' && effectivePath !== '') {
    try {
      if (maxBytes > 0 && typeof fsImpl.stat === 'function') {
        const info = await fsImpl.stat(effectivePath).catch(() => undefined)
        if (info && typeof info.size === 'number' && info.size > maxBytes) return undefined
      }
      const buf = await fsImpl.readFile(effectivePath)
      if (buf && buf.length > 0) {
        if (maxBytes > 0 && buf.length > maxBytes) return undefined
        const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
        const magic = sniffImageMagic(rawBuf)
        if (magic && !RASTER_IMAGE_MIMES.has(magic)) return undefined
        const mediaType = magic ?? declared
        return {
          mediaType,
          data: rawBuf.toString('base64'),
          ...(typeof att.name === 'string' && att.name !== '' ? { name: att.name } : {}),
        }
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

async function isReadableFile(localPath, fsImpl) {
  if (typeof localPath !== 'string' || localPath === '') return false
  try {
    const info = await fsImpl.stat(localPath)
    if (info && typeof info.isFile === 'function' && !info.isFile()) return false
    return true
  } catch {
    return false
  }
}

export const HOST_ATTACHMENT_NOTE_PREFIX = '[Anywhere attachment note:'

function effectiveAttachmentPath(att) {
  if (typeof att?.normalizedLocalPath === 'string' && att.normalizedLocalPath.trim() !== '') {
    return att.normalizedLocalPath
  }
  return typeof att?.localPath === 'string' ? att.localPath : ''
}

export function isModelDoesNotSupportImagesError(error) {
  if (!error || typeof error !== 'object') return false
  const reason = error?.details?.reason ?? error?.cause?.details?.reason
  if (reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES') return true
  const msg = String(error?.message ?? '')
  return /MODEL_DOES_NOT_SUPPORT_IMAGES|does not support image input|does not declare image input/i.test(msg)
}

export function formatModelImageFallbackNote(attachments) {
  const imageIds = []
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att || typeof att !== 'object') continue
    const isImg = att.kind === 'image' || (typeof att.mediaType === 'string' && att.mediaType.toLowerCase().startsWith('image/'))
    if (!isImg) continue
    const id = cleanSingleLine(att.id)
    if (id) imageIds.push(id)
  }
  const forwardHint = imageIds.length > 0
    ? `You can still forward attachment_id (${imageIds.join(', ')}) to a vision-capable execution agent via agent_send/project_dispatch(attachments: [${imageIds.map((id) => JSON.stringify(id)).join(', ')}]).`
    : 'You can still forward the attachment_id to a vision-capable execution agent via agent_send/project_dispatch.'
  return `${HOST_ATTACHMENT_NOTE_PREFIX} The current model does not declare image input capability, so attached image(s) could not be viewed inline by this model (this is a model modality setting, not a security block). ${forwardHint} If this model actually supports vision, ask the user to enable "Image input / 支持图片" for this model in Settings › Agents & models (设置 › Agent 与模型).]`
}

/**
 * Format a single-line, projector-strippable reference describing where the attachment lives on the
 * host and its Hub `attachment_id` so both multimodal and text-only models (e.g. Chief on DeepSeek)
 * can inspect the file or forward it to another device agent via `attachments: ["att_..."]`.
 */
export function formatAttachmentReference(att, { readable = false, inlineDelivered = false, resolvedPath } = {}) {
  const label = att?.kind === 'image' ? 'image' : 'file'
  const id = cleanSingleLine(att?.id)
  const name = cleanSingleLine(att?.name) || id || 'attachment'
  const mediaType = cleanSingleLine(att?.mediaType)
  const localPath = cleanSingleLine(resolvedPath ?? effectiveAttachmentPath(att))
  const metaParts = []
  if (mediaType) metaParts.push(mediaType)
  if (id) metaParts.push(`attachment_id=${id}`)

  if (readable && localPath) {
    const meta = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : ''
    return `[Attached ${label}: ${name}${meta} at ${localPath}]`
  }
  if (inlineDelivered) {
    if (metaParts.length === 0) return undefined
    return `[Attached ${label}: ${name} (${metaParts.join(', ')})]`
  }
  const unavailableParts = [...metaParts, 'unavailable on host']
  return `[Attached ${label}: ${name} (${unavailableParts.join(', ')})]`
}

function logAttachmentFallback(stage, error) {
  try {
    const reason = error?.details?.reason ?? error?.cause?.details?.reason ?? error?.code ?? error?.name ?? 'unknown'
    const msg = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
    console.error(JSON.stringify({ level: 'warn', code: 'W_DSH_ATTACHMENT_FALLBACK', stage, reason: String(reason), message: msg }))
  } catch { /* logging must never break delivery */ }
}

export async function stageFileAttachment({ ctx, sessionId, att, fsImpl = DEFAULT_FS, onAllowedReadPath }) {
  const fileUploads = ctx?.get?.('fileUploads')
  const attachmentStore = ctx?.get?.('attachments')
  const name = typeof att?.name === 'string' && att.name !== '' ? att.name : undefined
  const preferredPath = effectiveAttachmentPath(att)
  const preferredReadable = await isReadableFile(preferredPath, fsImpl)
  const fallbackReadable = !preferredReadable && preferredPath !== att?.localPath ? await isReadableFile(att?.localPath, fsImpl) : false
  const readPath = preferredReadable ? preferredPath : (fallbackReadable ? att.localPath : '')
  const readable = preferredReadable || fallbackReadable

  const notifyStagedHostPath = (fileRef) => {
    if (typeof onAllowedReadPath !== 'function' || !fileRef) return
    try {
      if (typeof attachmentStore?.fileHostPath === 'function') {
        const hostPath = attachmentStore.fileHostPath(fileRef)
        if (typeof hostPath === 'string' && hostPath.trim() !== '') onAllowedReadPath(hostPath, 'staged')
      }
    } catch { /* best-effort host path registration */ }
  }

  if (fileUploads && typeof fileUploads.uploadStream === 'function') {
    try {
      if (readable) {
        const stream = typeof fsImpl.createReadStream === 'function'
          ? fsImpl.createReadStream(readPath)
          : [await fsImpl.readFile(readPath)]
        const uploaded = await fileUploads.uploadStream({
          sessionId,
          data: stream,
          ...(name !== undefined ? { name } : {}),
        })
        notifyStagedHostPath(uploaded?.file)
        return { type: 'file', receiptId: uploaded.receiptId }
      }
      if (typeof att?.base64Image === 'string' && att.base64Image.trim() !== '') {
        const data = stripDataUrlPrefix(att.base64Image)
        if (data !== '') {
          const buf = Buffer.from(data, 'base64')
          const uploaded = await fileUploads.uploadStream({
            sessionId,
            data: [buf],
            ...(name !== undefined ? { name } : {}),
          })
          notifyStagedHostPath(uploaded?.file)
          return { type: 'file', receiptId: uploaded.receiptId }
        }
      }
    } catch (error) {
      logAttachmentFallback('fileUploads.uploadStream', error)
    }
  }

  // Secondary staging fallback if a host/test provides `attachments.saveFile` + `fileUploads.stage`.
  if (fileUploads && typeof fileUploads.stage === 'function' && attachmentStore && typeof attachmentStore.saveFile === 'function') {
    try {
      let bytes
      if (readable) bytes = await fsImpl.readFile(readPath)
      else if (typeof att?.base64Image === 'string' && att.base64Image.trim() !== '') {
        const data = stripDataUrlPrefix(att.base64Image)
        if (data !== '') bytes = Buffer.from(data, 'base64')
      }
      if (bytes) {
        const ref = await attachmentStore.saveFile({ data: bytes, ...(name !== undefined ? { name } : {}) })
        const controller = ctx?.get?.('sessionController')
        const resolved = controller && typeof controller.resolveAgent === 'function'
          ? await controller.resolveAgent(sessionId).catch(() => undefined)
          : undefined
        const agent = resolved && 'agent' in resolved ? resolved.agent : resolved
        if (agent) {
          const receiptId = fileUploads.stage(agent, { type: 'file', attachment: ref })
          notifyStagedHostPath(ref)
          return { type: 'file', receiptId }
        }
      }
    } catch (error) {
      logAttachmentFallback('attachments.saveFile', error)
    }
  }

  return { type: 'text', text: formatAttachmentReference(att, { readable, inlineDelivered: false, resolvedPath: readPath || preferredPath }) }
}

export async function buildPromptContent({ ctx, sessionId, text, attachments, forceFiles = false, forceTextOnly = false, fsImpl = DEFAULT_FS, onAllowedReadPath, fallbackNote }) {
  const content = []
  const trailingRefs = []
  if (typeof text === 'string' && text.trim() !== '') {
    content.push({ type: 'text', text })
  }
  let totalInlineBytes = 0
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att || typeof att !== 'object') continue
    if (typeof onAllowedReadPath === 'function') {
      if (typeof att.localPath === 'string' && att.localPath.trim() !== '') onAllowedReadPath(att.localPath, 'local')
      if (typeof att.normalizedLocalPath === 'string' && att.normalizedLocalPath.trim() !== '') onAllowedReadPath(att.normalizedLocalPath, 'local')
    }
    const preferredPath = effectiveAttachmentPath(att)
    const preferredReadable = await isReadableFile(preferredPath, fsImpl)
    const fallbackReadable = !preferredReadable && preferredPath !== att.localPath ? await isReadableFile(att.localPath, fsImpl) : false
    const resolvedPath = preferredReadable ? preferredPath : (fallbackReadable ? att.localPath : preferredPath)
    const readable = preferredReadable || fallbackReadable
    if (forceTextOnly) {
      trailingRefs.push({ type: 'text', text: formatAttachmentReference(att, { readable, inlineDelivered: false, resolvedPath }) })
      continue
    }
    const remainingBudget = Math.max(0, MAX_TOTAL_INLINE_IMAGE_BYTES - totalInlineBytes)
    if (!forceFiles && remainingBudget > 0) {
      const img = await resolveRasterImage(att, fsImpl, { maxBytes: Math.min(MAX_SINGLE_INLINE_IMAGE_BYTES, remainingBudget) })
      if (img) {
        totalInlineBytes += Math.floor((img.data.length * 3) / 4)
        content.push({
          type: 'image',
          mediaType: img.mediaType,
          data: img.data,
          ...(img.name !== undefined ? { name: img.name } : {}),
        })
        const ref = formatAttachmentReference(att, { readable, inlineDelivered: true, resolvedPath })
        if (ref) trailingRefs.push({ type: 'text', text: ref })
        continue
      }
    }
    const staged = await stageFileAttachment({ ctx, sessionId, att, fsImpl, onAllowedReadPath })
    if (staged.type === 'file') {
      content.push(staged)
      const ref = formatAttachmentReference(att, { readable, inlineDelivered: true, resolvedPath })
      if (ref) trailingRefs.push({ type: 'text', text: ref })
    } else {
      trailingRefs.push(staged)
    }
  }
  content.push(...trailingRefs)
  if (typeof fallbackNote === 'string' && fallbackNote.trim() !== '') {
    content.push({ type: 'text', text: cleanSingleLine(fallbackNote) })
  }
  if (content.length === 0) {
    content.push({ type: 'text', text: typeof text === 'string' ? text : '' })
  }
  return content
}

export async function buildCommandSubmittedAttachments({ ctx, sessionId, attachments, forceFiles = false, fsImpl = DEFAULT_FS, onAllowedReadPath }) {
  const out = []
  let totalInlineBytes = 0
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att || typeof att !== 'object') continue
    if (typeof onAllowedReadPath === 'function') {
      if (typeof att.localPath === 'string' && att.localPath.trim() !== '') onAllowedReadPath(att.localPath, 'local')
      if (typeof att.normalizedLocalPath === 'string' && att.normalizedLocalPath.trim() !== '') onAllowedReadPath(att.normalizedLocalPath, 'local')
    }
    const remainingBudget = Math.max(0, MAX_TOTAL_INLINE_IMAGE_BYTES - totalInlineBytes)
    if (!forceFiles && remainingBudget > 0) {
      const img = await resolveRasterImage(att, fsImpl, { maxBytes: Math.min(MAX_SINGLE_INLINE_IMAGE_BYTES, remainingBudget) })
      if (img) {
        totalInlineBytes += Math.floor((img.data.length * 3) / 4)
        out.push({
          type: 'image',
          mediaType: img.mediaType,
          data: img.data,
          ...(img.name !== undefined ? { name: img.name } : {}),
        })
        continue
      }
    }
    const staged = await stageFileAttachment({ ctx, sessionId, att, fsImpl, onAllowedReadPath })
    if (staged.type === 'file') out.push(staged)
  }
  return out
}

const ATTACHMENT_ERROR_REASONS = new Set([
  'MODEL_DOES_NOT_SUPPORT_IMAGES',
  'UNSUPPORTED_IMAGE_TYPE',
  'IMAGE_TYPE_MISMATCH',
  'INVALID_IMAGE',
  'IMAGE_TOO_LARGE',
  'IMAGE_TOO_MANY_PIXELS',
  'IMAGE_DIMENSION_TOO_LARGE',
  'IMAGE_LIMIT_EXCEEDED',
  'ATTACHMENT_WRITE_FAILED',
  'ATTACHMENT_UNAVAILABLE',
  'FILE_NOT_STAGED',
  'FILE_TOO_LARGE',
  'SUBAGENT_FILE_UNSUPPORTED',
])

const ATTACHMENT_ERROR_CODES = new Set([
  'session/attachment-invalid',
  'subagent/attachment-invalid',
  'attachment/invalid',
  'attachment/write-failed',
])

export function isUnsupportedImageError(error) {
  if (!error || typeof error !== 'object') return false
  const reason = error?.details?.reason ?? error?.cause?.details?.reason
  if (typeof reason === 'string' && ATTACHMENT_ERROR_REASONS.has(reason)) return true
  const code = error?.code ?? error?.cause?.code
  if (typeof code === 'string' && ATTACHMENT_ERROR_CODES.has(code)) return true
  const msg = String(error?.message ?? '')
  return /MODEL_DOES_NOT_SUPPORT_IMAGES|UNSUPPORTED_IMAGE_TYPE|IMAGE_TYPE_MISMATCH|INVALID_IMAGE|IMAGE_TOO_LARGE|IMAGE_TOO_MANY_PIXELS|IMAGE_DIMENSION_TOO_LARGE|ATTACHMENT_WRITE_FAILED|FILE_NOT_STAGED|SUBAGENT_FILE_UNSUPPORTED|E_UNSUPPORTED_MEDIA|does not support image input|Image type .* is not accepted|Could not load the "sharp" module|unsupported image format|Unable to process input image|Could not process image|INVALID_ARGUMENT\s*\(code\s+400\)|Request contains an invalid argument|exceeds \d+x expansion limit|session\/attachment-invalid/i.test(msg)
}

/** Map DSH RemoteError codes onto known AnywhereAI protocol error codes so host failures stay diagnostic instead of opaque E_INTERNAL. */
export function mapDshCommandErrorCode(error, fallbackCode = 'E_CHIEF_COMMAND_FAILED') {
  if (!error || typeof error !== 'object') return fallbackCode
  const rawCode = typeof error.code === 'string' ? error.code : ''
  if (/^E_[A-Z0-9_]+$/.test(rawCode)) return rawCode
  if (rawCode === 'session/not-found') return 'E_SESSION_NOT_FOUND'
  if (rawCode === 'session/attachment-invalid' || rawCode === 'subagent/attachment-invalid' || rawCode === 'gateway/bad-request') {
    return 'E_INPUT_REJECTED'
  }
  return fallbackCode
}

export async function sendPromptWithAttachments({ ctx, controller, sessionId, requestId, text, attachments, signal, fsImpl = DEFAULT_FS, onAllowedReadPath }) {
  if (!controller || typeof controller.prompt !== 'function') {
    throw Object.assign(new Error('E_DSH_SESSION_CONTROLLER'), { code: 'E_DSH_SESSION_CONTROLLER' })
  }
  const abortSignal = signal ?? new AbortController().signal
  const hasAttachments = Array.isArray(attachments) && attachments.length > 0
  const content = await buildPromptContent({ ctx, sessionId, text, attachments, forceFiles: false, forceTextOnly: false, fsImpl, onAllowedReadPath })
  const hasImagePart = content.some((p) => p?.type === 'image')
  const hasFilePart = content.some((p) => p?.type === 'file')
  try {
    return await controller.prompt({
      requestId,
      sessionId,
      mode: 'queue',
      content,
    }, abortSignal)
  } catch (error) {
    if (!hasAttachments || !isUnsupportedImageError(error)) {
      throw error
    }
    const fallbackNote = isModelDoesNotSupportImagesError(error)
      ? formatModelImageFallbackNote(attachments)
      : undefined
    // Tier 2: if images failed admission (text-only model, sharp missing, MIME mismatch, size cap, etc.),
    // degrade to staged file receipts + host path/attachment_id references (+ explicit modality guidance when applicable).
    if (hasImagePart) {
      logAttachmentFallback('prompt.image->file', error)
      const fileContent = await buildPromptContent({ ctx, sessionId, text, attachments, forceFiles: true, forceTextOnly: false, fsImpl, onAllowedReadPath, fallbackNote })
      const fileTierHasFile = fileContent.some((p) => p?.type === 'file')
      try {
        return await controller.prompt({
          requestId,
          sessionId,
          mode: 'queue',
          content: fileContent,
        }, abortSignal)
      } catch (fileErr) {
        if (!fileTierHasFile || !isUnsupportedImageError(fileErr)) throw fileErr
        logAttachmentFallback('prompt.file->text', fileErr)
        const textOnlyContent = await buildPromptContent({ ctx, sessionId, text, attachments, forceFiles: true, forceTextOnly: true, fsImpl, onAllowedReadPath, fallbackNote })
        return await controller.prompt({
          requestId,
          sessionId,
          mode: 'queue',
          content: textOnlyContent,
        }, abortSignal)
      }
    }
    // Tier 3: file receipt admission failed directly -> degrade to pure text with host path + attachment_id.
    if (hasFilePart) {
      logAttachmentFallback('prompt.file->text', error)
      const textOnlyContent = await buildPromptContent({ ctx, sessionId, text, attachments, forceFiles: true, forceTextOnly: true, fsImpl, onAllowedReadPath, fallbackNote })
      return await controller.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content: textOnlyContent,
      }, abortSignal)
    }
    throw error
  }
}
