/**
 * Transport envelope for the single bidirectional WebSocket per device. Own design (JSON-RPC-like, but with typed
 * `type` tags, idempotency keys and recovery watermarks). One frame = one WebSocket text message.
 *
 *  - request       {type:'request', id, method, params?, idempotencyKey?, asOfSeq?}   expects exactly one response
 *  - response      {type:'response', id, ok:true, result?, asOfSeq?} | {type:'response', id, ok:false, error:{code,message,details?}}
 *  - notification  {type:'notification', method, params?, id?, asOfSeq?}             no response; unknown methods are ignored
 *
 * Method names: `core.*` = device → hub, `node.*` = hub → device. `idempotencyKey`: same key + same params => executed
 * once and the first response is replayed; same key + different params => E_CONFLICT. `asOfSeq` on a response/notification
 * says "this payload reflects session state through that durable seq" (consumers apply only newer events on top).
 */
import { z } from 'zod'
import { looseObject, Id, Seq, type JsonValue } from './common.ts'
import { ErrorObjectSchema } from './errors.ts'

export const MethodNameSchema = z.string().min(3).max(64).regex(/^[a-z][a-z0-9]*(\.[A-Za-z][A-Za-z0-9_]*)+$/, 'namespaced method name expected, e.g. core.hello')
/**
 * Envelope payload slot. Not deep-validated here: a decoded frame came out of JSON.parse (so it is JSON by construction)
 * and every known method/notification validates its own params/result schema afterwards. A recursive `z.json()` walk
 * here cost ~20 ms per 1 MiB frame on both encode and decode, on the hub's (and, in local mode, Electron main's) thread.
 */
const Payload = z.custom<JsonValue>()

export const IdempotencyKey = z.string().min(8).max(128).regex(/^[A-Za-z0-9._:\-]+$/)

export const RequestFrameSchema = looseObject({
  type: z.literal('request'),
  id: Id,
  method: MethodNameSchema,
  params: Payload.optional(),
  idempotencyKey: IdempotencyKey.optional(),
  asOfSeq: Seq.optional(),
})
export const ResponseOkFrameSchema = looseObject({
  type: z.literal('response'),
  id: Id,
  ok: z.literal(true),
  result: Payload.optional(),
  asOfSeq: Seq.optional(),
})
export const ResponseErrorFrameSchema = looseObject({
  type: z.literal('response'),
  id: Id,
  ok: z.literal(false),
  error: ErrorObjectSchema,
})
export const ResponseFrameSchema = z.discriminatedUnion('ok', [ResponseOkFrameSchema, ResponseErrorFrameSchema])
export const NotificationFrameSchema = looseObject({
  type: z.literal('notification'),
  method: MethodNameSchema,
  params: Payload.optional(),
  /** Optional id so a receiver can de-duplicate a redelivered notification. */
  id: Id.optional(),
  asOfSeq: Seq.optional(),
})
export const FrameSchema = z.discriminatedUnion('type', [RequestFrameSchema, ResponseFrameSchema, NotificationFrameSchema])

export type RequestFrame = z.infer<typeof RequestFrameSchema>
export type ResponseOkFrame = z.infer<typeof ResponseOkFrameSchema>
export type ResponseErrorFrame = z.infer<typeof ResponseErrorFrameSchema>
export type ResponseFrame = ResponseOkFrame | ResponseErrorFrame
export type NotificationFrame = z.infer<typeof NotificationFrameSchema>
export type Frame = RequestFrame | ResponseFrame | NotificationFrame
