/**
 * RFC 8291 + RFC 8188 (`aes128gcm`) Web Push payload encryption using Node built-in `node:crypto`. Own work.
 */
import { createCipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'

const INFO_WEBPUSH = Buffer.from('WebPush: info\0', 'ascii')
const INFO_CEK = Buffer.from('Content-Encoding: aes128gcm\0', 'ascii')
const INFO_NONCE = Buffer.from('Content-Encoding: nonce\0', 'ascii')
const RECORD_SIZE = 4096

export function decodeSubscriptionKeys(p256dh: string, auth: string): { uaPub: Buffer; authSecret: Buffer } {
  const uaPub = Buffer.from(p256dh, 'base64url')
  if (uaPub.length !== 65 || uaPub[0] !== 0x04) {
    throw new Error('invalid subscription p256dh key: expected 65-byte uncompressed P-256 point')
  }
  const authSecret = Buffer.from(auth, 'base64url')
  if (authSecret.length < 16) {
    throw new Error('invalid subscription auth secret: expected at least 16 bytes')
  }
  return { uaPub, authSecret }
}

export function encryptWebPushPayload(payload: Buffer | string, p256dh: string, auth: string): Buffer {
  const { uaPub, authSecret } = decodeSubscriptionKeys(p256dh, auth)
  const plaintext = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
  if (plaintext.length > RECORD_SIZE - 17) {
    throw new Error(`web push payload too large (${plaintext.length} bytes)`)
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
