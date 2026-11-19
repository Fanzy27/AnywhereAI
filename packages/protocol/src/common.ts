/** Shared scalar schemas. Own work. */
import { z } from 'zod'

/** Wire objects are *loose*: unknown fields are preserved on parse (add-only compatibility, see version.ts). */
export const looseObject = z.looseObject

export const Id = z.string().min(1).max(200)
export const ShortText = z.string().max(2_000)
export const LongText = z.string().max(1_000_000)
/** Non-negative integer that is safe in JSON/JS (<= 2^53-1). */
export const Seq = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
/** Unix epoch milliseconds. */
export const EpochMs = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
/** ISO-8601 instant (UTC offset required). */
export const IsoInstant = z.iso.datetime({ offset: true })
/** Sub-agent lineage inside a session; `[]` is the root agent (OAR `agentPath`). */
export const AgentPath = z.array(Id).max(32)
/** JSON value (zod's recursive JSON schema). */
export const Json = z.json()
export type JsonValue = z.infer<typeof Json>
export const JsonObject = z.record(z.string(), Json)

/** Opaque secret string (device token, pairing code). Never log it: use `redact()` from ./redact.ts before logging a frame. */
export const SecretString = z.string().min(8).max(512)

/** Cursor string used by recovery: `seq:<n>` (adapted from Agents-Anywhere protocol 1.1 `cursor`). */
export const Cursor = z.string().regex(/^seq:(0|[1-9][0-9]*)$/, 'cursor must look like seq:<n>')
export type Cursor = z.infer<typeof Cursor>

export function formatCursor(seq: number): Cursor {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError('seq must be a non-negative safe integer')
  return `seq:${String(seq)}`
}
export function parseCursor(cursor: string): number {
  const m = /^seq:(0|[1-9][0-9]*)$/.exec(cursor)
  if (!m || m[1] === undefined) throw new RangeError('invalid cursor')
  const n = Number(m[1])
  if (!Number.isSafeInteger(n)) throw new RangeError('cursor out of range')
  return n
}

/** UUID (OAR requires `inputId` to be a UUID; retries of one logical input reuse it). */
export const Uuid = z.uuid()
