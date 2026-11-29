// Shared DSH attachment preparation for host.mjs (Chief/Bots) and ordinary-host.mjs (ordinary DSH).
// Converts AnywhereAI LocalAttachment[] into DSH PromptContentPart[] or CommandSubmitAttachment[],
// staging non-image files and non-raster images via ctx.get('fileUploads') and retrying image
// prompts as file receipts when the active model does not support image modality.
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

function stripDataUrlPrefix(b64) {
  const trimmed = b64.trim()
  const m = /^data:[^,]*;base64,([\s\S]*)$/i.exec(trimmed)
  const payload = m ? m[1] : trimmed
  return payload.replace(/\s+/g, '')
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

export async function resolveRasterImage(att, fsImpl = DEFAULT_FS) {
  const mediaType = inferRasterMime(att)
  if (!mediaType) return undefined
  if (typeof att.base64Image === 'string' && att.base64Image.trim() !== '') {
    const data = stripDataUrlPrefix(att.base64Image)
    if (data !== '') {
      return {
        mediaType,
        data,
        ...(typeof att.name === 'string' && att.name !== '' ? { name: att.name } : {}),
      }
    }
  }
  if (typeof att.localPath === 'string' && att.localPath !== '') {
    try {
      const buf = await fsImpl.readFile(att.localPath)
      if (buf && buf.length > 0) {
        return {
          mediaType,
          data: Buffer.from(buf).toString('base64'),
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

function unavailableAttachmentText(att) {
  const label = att?.kind === 'image' ? 'image' : 'file'
  const name = typeof att?.name === 'string' && att.name !== '' ? att.name : String(att?.id ?? 'attachment')
  return `[Attached ${label}: ${name} (unavailable on host)]`
}

export async function stageFileAttachment({ ctx, sessionId, att, fsImpl = DEFAULT_FS }) {
  const fileUploads = ctx?.get?.('fileUploads')
  const name = typeof att?.name === 'string' && att.name !== '' ? att.name : undefined
  const readable = await isReadableFile(att?.localPath, fsImpl)

  if (fileUploads && typeof fileUploads.uploadStream === 'function') {
    if (readable) {
      const stream = typeof fsImpl.createReadStream === 'function'
        ? fsImpl.createReadStream(att.localPath)
        : [await fsImpl.readFile(att.localPath)]
      const uploaded = await fileUploads.uploadStream({
        sessionId,
        data: stream,
        ...(name !== undefined ? { name } : {}),
      })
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
        return { type: 'file', receiptId: uploaded.receiptId }
      }
    }
  }

  // Secondary staging fallback if a host/test provides `attachments.saveFile` + `fileUploads.stage`.
  const attachmentStore = ctx?.get?.('attachments')
  if (fileUploads && typeof fileUploads.stage === 'function' && attachmentStore && typeof attachmentStore.saveFile === 'function') {
    let bytes
    if (readable) bytes = await fsImpl.readFile(att.localPath)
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
        return { type: 'file', receiptId }
      }
    }
  }

  if (readable) {
    return { type: 'text', text: `[Attached file: ${name ?? att.localPath} at ${att.localPath}]` }
  }
  return { type: 'text', text: unavailableAttachmentText(att) }
}

export async function buildPromptContent({ ctx, sessionId, text, attachments, forceFiles = false, fsImpl = DEFAULT_FS }) {
  const content = []
  if (typeof text === 'string' && text.trim() !== '') {
    content.push({ type: 'text', text })
  }
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att || typeof att !== 'object') continue
    if (!forceFiles) {
      const img = await resolveRasterImage(att, fsImpl)
      if (img) {
        content.push({
          type: 'image',
          mediaType: img.mediaType,
          data: img.data,
          ...(img.name !== undefined ? { name: img.name } : {}),
        })
        continue
      }
    }
    content.push(await stageFileAttachment({ ctx, sessionId, att, fsImpl }))
  }
  if (content.length === 0) {
    content.push({ type: 'text', text: typeof text === 'string' ? text : '' })
  }
  return content
}

export async function buildCommandSubmittedAttachments({ ctx, sessionId, attachments, forceFiles = false, fsImpl = DEFAULT_FS }) {
  const out = []
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att || typeof att !== 'object') continue
    if (!forceFiles) {
      const img = await resolveRasterImage(att, fsImpl)
      if (img) {
        out.push({
          type: 'image',
          mediaType: img.mediaType,
          data: img.data,
          ...(img.name !== undefined ? { name: img.name } : {}),
        })
        continue
      }
    }
    const staged = await stageFileAttachment({ ctx, sessionId, att, fsImpl })
    if (staged.type === 'file') out.push(staged)
  }
  return out
}

export function isUnsupportedImageError(error) {
  if (!error || typeof error !== 'object') return false
  const reason = error?.details?.reason ?? error?.cause?.details?.reason
  if (reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES' || reason === 'UNSUPPORTED_IMAGE_TYPE') return true
  const msg = String(error?.message ?? '')
  return /MODEL_DOES_NOT_SUPPORT_IMAGES|UNSUPPORTED_IMAGE_TYPE|does not support image input|Image type .* is not accepted/i.test(msg)
}

export async function sendPromptWithAttachments({ ctx, controller, sessionId, requestId, text, attachments, signal, fsImpl = DEFAULT_FS }) {
  if (!controller || typeof controller.prompt !== 'function') {
    throw Object.assign(new Error('E_DSH_SESSION_CONTROLLER'), { code: 'E_DSH_SESSION_CONTROLLER' })
  }
  const abortSignal = signal ?? new AbortController().signal
  const content = await buildPromptContent({ ctx, sessionId, text, attachments, forceFiles: false, fsImpl })
  try {
    return await controller.prompt({
      requestId,
      sessionId,
      mode: 'queue',
      content,
    }, abortSignal)
  } catch (error) {
    if (isUnsupportedImageError(error) && Array.isArray(attachments) && attachments.length > 0) {
      const fallbackContent = await buildPromptContent({ ctx, sessionId, text, attachments, forceFiles: true, fsImpl })
      return await controller.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content: fallbackContent,
      }, abortSignal)
    }
    throw error
  }
}
