/**
 * Frame codec: size limit -> JSON -> schema -> (for known methods) params. Own work.
 * Error objects returned here never echo the offending input (it could hold a token); only schema paths and messages.
 */
import type { z } from 'zod'
import { FrameSchema, type Frame, type RequestFrame, type NotificationFrame } from './frames.ts'
import { METHODS, NOTIFICATIONS, isKnownMethod, isKnownNotification, type MethodName, type NotificationName, type Direction } from './methods.ts'
import { LIMITS, utf8ByteLength } from './limits.ts'
import { makeError, type ErrorObject } from './errors.ts'
import type { Json } from './common.ts'

export type DecodeResult<T> = { ok: true; value: T } | { ok: false; error: ErrorObject }

export interface Issue { path: string; message: string }
export function issuesOf(err: z.ZodError, max = 20): Issue[] {
  return err.issues.slice(0, max).map((i) => ({ path: i.path.map(String).join('.'), message: i.message }))
}
const validation = (message: string, err?: z.ZodError): ErrorObject => makeError('E_VALIDATION', message, err ? { issues: issuesOf(err) as unknown as z.infer<typeof Json> } : undefined)

export function decodeFrame(raw: string, maxBytes: number = LIMITS.maxFrameBytes): DecodeResult<Frame> {
  if (typeof raw !== 'string') return { ok: false, error: validation('frame must be a text message') }
  // cheap pre-check: UTF-16 length * 3 is an upper bound of UTF-8 bytes
  if (raw.length * 3 > maxBytes && utf8ByteLength(raw) > maxBytes) {
    return { ok: false, error: makeError('E_PAYLOAD_TOO_LARGE', 'frame exceeds size limit', { maxBytes }) }
  }
  let json: unknown
  try { json = JSON.parse(raw) } catch { return { ok: false, error: validation('frame is not valid JSON') } }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return { ok: false, error: validation('frame must be a JSON object') }
  const parsed = FrameSchema.safeParse(json)
  if (!parsed.success) return { ok: false, error: validation('malformed frame', parsed.error) }
  return { ok: true, value: parsed.data }
}

/** Serialise a frame, enforcing the size limit (a sender bug must not produce an oversized frame). */
export function encodeFrame(frame: Frame, maxBytes: number = LIMITS.maxFrameBytes): string {
  const parsed = FrameSchema.safeParse(frame)
  if (!parsed.success) throw new TypeError(`invalid frame: ${parsed.error.issues[0]?.message ?? 'unknown'}`)
  const text = JSON.stringify(frame)
  if (utf8ByteLength(text) > maxBytes) throw new RangeError('E_PAYLOAD_TOO_LARGE')
  return text
}

export type ParsedRequest = { [M in MethodName]: { method: M; frame: RequestFrame; params: z.infer<(typeof METHODS)[M]['params']> } }[MethodName]

/**
 * Validate a request's method + params. `from` is who sent it: a `node.*` method sent by a device (or vice versa) is
 * E_FORBIDDEN-class misuse and reported as E_UNSUPPORTED_METHOD to the sender. Unknown method => E_UNSUPPORTED_METHOD.
 */
export function parseRequest(frame: RequestFrame, from: Direction): DecodeResult<ParsedRequest> {
  if (!isKnownMethod(frame.method)) return { ok: false, error: makeError('E_UNSUPPORTED_METHOD', 'unknown method', { method: frame.method }) }
  const spec = METHODS[frame.method]
  if (spec.direction !== from) return { ok: false, error: makeError('E_UNSUPPORTED_METHOD', 'method not allowed in this direction', { method: frame.method }) }
  const r = spec.params.safeParse(frame.params ?? {})
  if (!r.success) return { ok: false, error: validation('invalid params', r.error) }
  return { ok: true, value: { method: frame.method, frame, params: r.data } as ParsedRequest }
}

export function parseResult<M extends MethodName>(method: M, result: unknown): DecodeResult<z.infer<(typeof METHODS)[M]['result']>> {
  const r = METHODS[method].result.safeParse(result ?? {})
  return r.success ? { ok: true, value: r.data as z.infer<(typeof METHODS)[M]['result']> } : { ok: false, error: validation('invalid result', r.error) }
}

/** Notifications of unknown method (or wrong direction) are ignorable: returns `null` instead of an error. */
export function parseNotification(frame: NotificationFrame, from: Direction): DecodeResult<{ method: NotificationName; params: unknown }> | null {
  if (!isKnownNotification(frame.method)) return null
  const spec = NOTIFICATIONS[frame.method]
  if (spec.direction !== from) return null
  const r = spec.params.safeParse(frame.params ?? {})
  return r.success ? { ok: true, value: { method: frame.method, params: r.data } } : { ok: false, error: validation('invalid params', r.error) }
}
