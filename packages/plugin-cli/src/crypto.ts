/**
 * Ed25519 key generation, artifact signing, and signature verification (`@anywhereai/plugin-cli`).
 * Envelope format & verification rules match AnywhereAI Core `registry.ts` & `registry-repo-template/scripts/sign-registry.mjs` 1:1:
 * `{ keyId, alg: "ed25519", signature, payloadSha256 }`.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, timingSafeEqual, verify } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'

const KEY_ID_RE = /^[A-Za-z0-9._-]{2,64}$/
const SHA256_RE = /^[0-9a-f]{64}$/i

export interface SignatureEnvelope {
  keyId: string
  alg: 'ed25519'
  signature: string
  payloadSha256: string
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export function generateEd25519KeypairToDir(
  outDir: string,
  opts: { force?: boolean | undefined } = {},
): {
  dir: string
  privateKeyPath: string
  publicKeyPath: string
  publicKeyPem: string
  privateKeyPem: string
} {
  const dir = resolve(outDir)
  mkdirSync(dir, { recursive: true })
  const privateKeyPath = join(dir, 'private.pem')
  const publicKeyPath = join(dir, 'public.pem')
  if (opts.force !== true && (existsSync(privateKeyPath) || existsSync(publicKeyPath))) {
    throw new ProtocolError('E_CONFLICT', `refusing to overwrite existing Ed25519 keys in "${dir}" (pass --force to overwrite)`)
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  writeFileSync(privateKeyPath, privateKeyPem, { mode: 0o600 })
  chmodSync(privateKeyPath, 0o600)
  writeFileSync(publicKeyPath, publicKeyPem, { mode: 0o644 })
  return { dir, privateKeyPath, publicKeyPath, publicKeyPem, privateKeyPem }
}

export function signArtifactFile(opts: {
  filePath: string
  outSigPath?: string | undefined
  privateKeyPem: string
  keyId: string
}): { sigPath: string; envelope: SignatureEnvelope } {
  const absFile = resolve(opts.filePath)
  const raw = readFileSync(absFile)
  if (!opts.keyId || !KEY_ID_RE.test(opts.keyId.trim())) {
    throw new ProtocolError('E_VALIDATION', `invalid keyId "${opts.keyId}"`)
  }
  let privKey
  try {
    privKey = createPrivateKey(opts.privateKeyPem)
  } catch {
    throw new ProtocolError('E_VALIDATION', 'invalid Ed25519 private key PEM')
  }
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new ProtocolError('E_VALIDATION', `private key must use Ed25519 algorithm (got ${String(privKey.asymmetricKeyType)})`)
  }
  const sigBuf = sign(null, raw, privKey)
  const envelope: SignatureEnvelope = {
    keyId: opts.keyId.trim(),
    alg: 'ed25519',
    signature: sigBuf.toString('base64'),
    payloadSha256: sha256Hex(raw),
  }
  const sigPath = resolve(opts.outSigPath ?? `${absFile}.sig`)
  mkdirSync(dirname(sigPath), { recursive: true })
  writeFileSync(sigPath, JSON.stringify(envelope, null, 2) + '\n', 'utf8')
  return { sigPath, envelope }
}

export function verifyArtifactSignature(opts: {
  filePath: string
  sigPath: string
  publicKeyPem: string
}): { valid: boolean; keyId?: string | undefined; payloadSha256: string; reason?: string | undefined } {
  const raw = readFileSync(resolve(opts.filePath))
  const actualSha = sha256Hex(raw)
  let envelope: Partial<SignatureEnvelope>
  try {
    const parsed = JSON.parse(readFileSync(resolve(opts.sigPath), 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { valid: false, payloadSha256: actualSha, reason: 'signature file must contain a JSON object' }
    }
    envelope = parsed as Partial<SignatureEnvelope>
  } catch {
    return { valid: false, payloadSha256: actualSha, reason: 'signature file is not valid JSON' }
  }
  if (
    envelope.alg !== 'ed25519'
    || typeof envelope.signature !== 'string'
    || !envelope.signature.trim()
    || typeof envelope.keyId !== 'string'
    || !KEY_ID_RE.test(envelope.keyId.trim())
  ) {
    return { valid: false, payloadSha256: actualSha, reason: 'malformed Ed25519 signature envelope' }
  }
  const keyId = envelope.keyId.trim()
  let keyObj
  try {
    keyObj = createPublicKey(opts.publicKeyPem)
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      return { valid: false, keyId, payloadSha256: actualSha, reason: 'public key is not Ed25519' }
    }
  } catch {
    return { valid: false, keyId, payloadSha256: actualSha, reason: 'invalid SPKI public key PEM' }
  }
  if (envelope.payloadSha256 !== undefined) {
    if (typeof envelope.payloadSha256 !== 'string' || !SHA256_RE.test(envelope.payloadSha256.trim())) {
      return { valid: false, keyId, payloadSha256: actualSha, reason: 'malformed payloadSha256' }
    }
    const a = Buffer.from(actualSha, 'hex')
    const b = Buffer.from(envelope.payloadSha256.trim().toLowerCase(), 'hex')
    if (a.byteLength !== b.byteLength || !timingSafeEqual(a, b)) {
      return { valid: false, keyId, payloadSha256: actualSha, reason: 'payloadSha256 mismatch' }
    }
  }
  const sigBuf = Buffer.from(envelope.signature.trim(), 'base64')
  let ok = false
  try {
    ok = sigBuf.byteLength === 64 && verify(null, raw, keyObj, sigBuf)
  } catch {
    ok = false
  }
  return ok
    ? { valid: true, keyId, payloadSha256: actualSha }
    : { valid: false, keyId, payloadSha256: actualSha, reason: 'Ed25519 signature verification failed' }
}
