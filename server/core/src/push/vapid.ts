/**
 * RFC 8292 VAPID ES256 keypair management and JWT signing using Node built-in `node:crypto`. Own work.
 */
import { createPrivateKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'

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
  const pubBuf = Buffer.from(publicKey.trim(), 'base64url')
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
    throw new Error('invalid VAPID public key: expected 65-byte uncompressed P-256 base64url point')
  }
  const x = pubBuf.subarray(1, 33)
  const y = pubBuf.subarray(33, 65)
  const raw = privateKeyRaw.trim()
  let privateKey: KeyObject
  if (raw.startsWith('-----BEGIN')) {
    privateKey = createPrivateKey(raw)
  } else {
    const asUrl = Buffer.from(raw, 'base64url')
    if (asUrl.length === 32) {
      privateKey = createPrivateKey({
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: x.toString('base64url'),
          y: y.toString('base64url'),
          d: asUrl.toString('base64url'),
        },
        format: 'jwk',
      })
    } else {
      const der = Buffer.from(raw, 'base64')
      privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
    }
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

export function createVapidAuthorization(opts: {
  endpoint: string
  subject: string
  publicKey: string
  privateKey: KeyObject
  ttlSec?: number
  nowMs?: number
}): string {
  const aud = new URL(opts.endpoint).origin
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000)
  const exp = nowSec + Math.min(Math.max(opts.ttlSec ?? 43_200, 60), 86_400)
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url')
  const claims = Buffer.from(JSON.stringify({ aud, exp, sub: opts.subject })).toString('base64url')
  const signingInput = `${header}.${claims}`
  const sig = sign('sha256', Buffer.from(signingInput, 'ascii'), {
    key: opts.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
  return `vapid t=${signingInput}.${sig}, k=${opts.publicKey}`
}
