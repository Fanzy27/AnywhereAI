/**
 * RFC 8292 VAPID ES256 keypair management and JWT signing using Node built-in `node:crypto`. Own work.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'

const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/

export interface VapidKeys {
  publicKey: string
  privateKey: KeyObject
  subject: string
}

export function generateVapidKeyPair(): { publicKey: string; privateKeyPkcs8Base64: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string; y?: string }
  if (!jwk.x || !jwk.y) throw new Error('failed to export generated P-256 public key')
  const x = Buffer.from(jwk.x, 'base64url')
  const y = Buffer.from(jwk.y, 'base64url')
  if (x.length !== 32 || y.length !== 32) throw new Error('unexpected P-256 coordinate length')
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y])
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
  return {
    publicKey: uncompressed.toString('base64url'),
    privateKeyPkcs8Base64: pkcs8.toString('base64'),
  }
}

export function parseVapidKeyPair(publicKey: string, privateKeyRaw: string, subject: string): VapidKeys {
  const pubTrimmed = publicKey.trim()
  if (!BASE64URL_RE.test(pubTrimmed)) {
    throw new Error('invalid VAPID public key: expected base64url-encoded P-256 uncompressed point')
  }
  const pubBuf = Buffer.from(pubTrimmed, 'base64url')
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
    throw new Error('invalid VAPID public key: expected 65-byte uncompressed P-256 base64url point')
  }
  const x = pubBuf.subarray(1, 33)
  const y = pubBuf.subarray(33, 65)
  const xB64 = x.toString('base64url')
  const yB64 = y.toString('base64url')
  // Verify the public key coordinates form a valid point on the P-256 curve
  try {
    createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: xB64, y: yB64 }, format: 'jwk' })
  } catch {
    throw new Error('invalid VAPID public key: point is not valid on P-256 curve')
  }
  const raw = privateKeyRaw.trim()
  let privateKey: KeyObject
  if (raw.startsWith('-----BEGIN')) {
    privateKey = createPrivateKey(raw)
  } else {
    const asUrl = BASE64URL_RE.test(raw) ? Buffer.from(raw, 'base64url') : Buffer.alloc(0)
    if (asUrl.length === 32) {
      privateKey = createPrivateKey({
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: xB64,
          y: yB64,
          d: asUrl.toString('base64url'),
        },
        format: 'jwk',
      })
    } else {
      const der = Buffer.from(raw, 'base64')
      privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
    }
  }
  if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('invalid VAPID private key: expected EC P-256 (prime256v1) key')
  }
  const derivedJwk = createPublicKey(privateKey).export({ format: 'jwk' }) as { x?: string; y?: string }
  if (derivedJwk.x !== xB64 || derivedJwk.y !== yB64) {
    throw new Error('VAPID public/private key mismatch: keys do not correspond')
  }
  return { publicKey: pubBuf.toString('base64url'), privateKey, subject }
}

export async function loadOrInitVapidKeys(db: Db, cfg: Config, now = Date.now()): Promise<VapidKeys> {
  const subject = cfg.AA_VAPID_SUBJECT || 'mailto:noreply@anywhereai.local'
  if (cfg.AA_VAPID_PUBLIC_KEY && cfg.AA_VAPID_PRIVATE_KEY) {
    return parseVapidKeyPair(cfg.AA_VAPID_PUBLIC_KEY, cfg.AA_VAPID_PRIVATE_KEY, subject)
  }
  const existing = (await db.query<{ vapid_public_key: string; vapid_private_key: string; subject: string }>(
    `SELECT vapid_public_key, vapid_private_key, subject FROM push_config WHERE id='default'`,
  )).rows[0]
  if (existing) {
    return parseVapidKeyPair(existing.vapid_public_key, existing.vapid_private_key, cfg.AA_VAPID_SUBJECT || existing.subject)
  }
  const generated = generateVapidKeyPair()
  await db.query(
    `INSERT INTO push_config(id, vapid_public_key, vapid_private_key, subject, created_at)
     VALUES ('default', $1, $2, $3, $4)
     ON CONFLICT (id) DO NOTHING`,
    [generated.publicKey, generated.privateKeyPkcs8Base64, subject, now],
  )
  const stored = (await db.query<{ vapid_public_key: string; vapid_private_key: string; subject: string }>(
    `SELECT vapid_public_key, vapid_private_key, subject FROM push_config WHERE id='default'`,
  )).rows[0]
  if (!stored) throw new Error('failed to persist generated VAPID keys')
  return parseVapidKeyPair(stored.vapid_public_key, stored.vapid_private_key, cfg.AA_VAPID_SUBJECT || stored.subject)
}

function validateVapidSubject(subject: string): string {
  const trimmed = subject.trim()
  if (trimmed.startsWith('mailto:') && trimmed.length > 'mailto:'.length && !/\s/.test(trimmed)) {
    return trimmed
  }
  try {
    const u = new URL(trimmed)
    if (u.protocol === 'https:' && u.hostname) return trimmed
  } catch { /* fall through */ }
  throw new Error('invalid VAPID subject: expected mailto: or https:// URI')
}

export function createVapidAuthorization(opts: {
  endpoint: string
  subject: string
  publicKey: string
  privateKey: KeyObject
  ttlSec?: number
  nowMs?: number
}): string {
  const parsedUrl = new URL(opts.endpoint)
  if ((parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') || !parsedUrl.origin || parsedUrl.origin === 'null') {
    throw new Error('invalid VAPID endpoint URL: expected http:// or https:// origin')
  }
  const aud = parsedUrl.origin
  const sub = validateVapidSubject(opts.subject)
  const rawNowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const nowSec = Math.floor(rawNowMs / 1000)
  const rawTtl = typeof opts.ttlSec === 'number' && Number.isFinite(opts.ttlSec) ? opts.ttlSec : 43_200
  const exp = nowSec + Math.min(Math.max(Math.floor(rawTtl), 60), 86_400)
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url')
  const claims = Buffer.from(JSON.stringify({ aud, exp, sub })).toString('base64url')
  const signingInput = `${header}.${claims}`
  const sig = sign('sha256', Buffer.from(signingInput, 'ascii'), {
    key: opts.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
  return `vapid t=${signingInput}.${sig}, k=${opts.publicKey}`
}
