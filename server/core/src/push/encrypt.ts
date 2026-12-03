/**
 * RFC 8291 + RFC 8188 (`aes128gcm`) Web Push payload encryption using Node built-in `node:crypto`. Own work.
 */
import { createCipheriv, createECDH, createPublicKey, hkdfSync, randomBytes } from 'node:crypto'

const INFO_WEBPUSH = Buffer.from('WebPush: info\0', 'ascii')
const INFO_CEK = Buffer.from('Content-Encoding: aes128gcm\0', 'ascii')
const INFO_NONCE = Buffer.from('Content-Encoding: nonce\0', 'ascii')
const RECORD_SIZE = 4096
/** RFC 8291 §4: salt(16) + rs(4) + idlen(1) + keyid(65) = 86B header; + 1B delimiter + 16B GCM tag = 103B overhead => 3993B max plaintext for <=4096B body. */
const HEADER_SIZE = 16 + 4 + 1 + 65
export const MAX_WEB_PUSH_PLAINTEXT_BYTES = RECORD_SIZE - HEADER_SIZE - 17
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/

export function decodeSubscriptionKeys(p256dh: string, auth: string): { uaPub: Buffer; authSecret: Buffer } {
  const p256Trim = p256dh.trim()
  const authTrim = auth.trim()
  if (!BASE64URL_RE.test(p256Trim)) {
    throw new Error('invalid subscription p256dh key: expected base64url encoding')
  }
  if (!BASE64URL_RE.test(authTrim)) {
    throw new Error('invalid subscription auth secret: expected base64url encoding')
  }
  const uaPub = Buffer.from(p256Trim, 'base64url')
  if (uaPub.length !== 65 || uaPub[0] !== 0x04) {
    throw new Error('invalid subscription p256dh key: expected 65-byte uncompressed P-256 point')
  }
  try {
    createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: uaPub.subarray(1, 33).toString('base64url'),
        y: uaPub.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    })
  } catch {
    throw new Error('invalid subscription p256dh key: point is not on the P-256 curve')
  }
  const authSecret = Buffer.from(authTrim, 'base64url')
  if (authSecret.length < 16) {
    throw new Error('invalid subscription auth secret: expected at least 16 bytes')
  }
  return { uaPub, authSecret }
}

export function encryptWebPushPayload(payload: Buffer | string, p256dh: string, auth: string): Buffer {
  const { uaPub, authSecret } = decodeSubscriptionKeys(p256dh, auth)
  const plaintext = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
  if (plaintext.length > MAX_WEB_PUSH_PLAINTEXT_BYTES) {
    throw new Error(`web push payload too large (${plaintext.length} bytes; max ${MAX_WEB_PUSH_PLAINTEXT_BYTES})`)
  }

  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const asPub = ecdh.getPublicKey()
  const sharedSecret = ecdh.computeSecret(uaPub)

  const keyInfo = Buffer.concat([INFO_WEBPUSH, uaPub, asPub])
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32))

  const salt = randomBytes(16)
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, INFO_CEK, 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, INFO_NONCE, 12))

  const padded = Buffer.concat([plaintext, Buffer.from([0x02])])
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()])
  const authTag = cipher.getAuthTag()

  const rs = Buffer.alloc(4)
  rs.writeUInt32BE(RECORD_SIZE, 0)
  const idlen = Buffer.from([asPub.length])

  return Buffer.concat([salt, rs, idlen, asPub, encrypted, authTag])
}
