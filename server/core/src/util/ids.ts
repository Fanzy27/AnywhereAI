import { randomBytes, randomInt, createHash, timingSafeEqual, randomUUID } from 'node:crypto'

export const newId = (prefix: string): string => `${prefix}_${randomBytes(12).toString('base64url')}`
export const uuid = (): string => randomUUID()
export const sha256hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')

/** Constant-time equality of two hex/utf8 strings of any length (hashes both first so length is not leaked). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest()
  const hb = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(ha, hb)
}

// Crockford base32 without I L O U: unambiguous, typeable pairing codes.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export function randomCode(len: number): string {
  let s = ''
  for (let i = 0; i < len; i++) s += ALPHABET[randomInt(ALPHABET.length)]
  return s
}
/** Upper-case, drop separators, map the confusable letters like Crockford does. */
export function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0').replace(/U/g, 'V')
}
export const formatCode = (c: string): string => `${c.slice(0, 5)}-${c.slice(5)}`
