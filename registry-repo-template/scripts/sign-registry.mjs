#!/usr/bin/env node
/**
 * Ed25519 signing & verification CLI for AnywhereAI static registry artifacts (`index.json`, `revoked.json`).
 * Produces signature envelopes `{ keyId, alg: "ed25519", signature, payloadSha256 }` matching Core
 * `verifySignedRegistryPayload()` 1:1.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, timingSafeEqual, verify } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const KEY_ID_RE = /^[A-Za-z0-9._-]{2,64}$/
const SHA256_RE = /^[0-9a-f]{64}$/i

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function generateEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

export function signPayloadBytes(rawBytes, privateKeyPem, keyId) {
  if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId.trim())) {
    throw new Error(`Invalid keyId "${String(keyId)}"`)
  }
  const privKey = createPrivateKey(privateKeyPem)
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Private key must be Ed25519 (got ${String(privKey.asymmetricKeyType)})`)
  }
  const sig = sign(null, rawBytes, privKey)
  return {
    keyId: keyId.trim(),
    alg: 'ed25519',
    signature: sig.toString('base64'),
    payloadSha256: sha256Hex(rawBytes),
  }
}

export function verifyPayloadBytes(rawBytes, envelope, publicKeyPem) {
  if (
    !envelope
    || typeof envelope !== 'object'
    || Array.isArray(envelope)
    || envelope.alg !== 'ed25519'
    || typeof envelope.keyId !== 'string'
    || !KEY_ID_RE.test(envelope.keyId.trim())
    || typeof envelope.signature !== 'string'
    || !envelope.signature.trim()
  ) {
    return { valid: false, reason: 'malformed signature envelope' }
  }
  const actualSha = sha256Hex(rawBytes)
  if (envelope.payloadSha256 !== undefined) {
    if (typeof envelope.payloadSha256 !== 'string' || !SHA256_RE.test(envelope.payloadSha256.trim())) {
      return { valid: false, reason: 'malformed payloadSha256' }
    }
    const a = Buffer.from(actualSha, 'hex')
    const b = Buffer.from(envelope.payloadSha256.trim().toLowerCase(), 'hex')
    if (a.byteLength !== b.byteLength || !timingSafeEqual(a, b)) {
      return { valid: false, reason: 'payloadSha256 mismatch' }
    }
  }
  let pubKey
  try {
    pubKey = createPublicKey(publicKeyPem)
    if (pubKey.asymmetricKeyType !== 'ed25519') {
      return { valid: false, reason: `public key must be Ed25519 (got ${String(pubKey.asymmetricKeyType)})` }
    }
  } catch {
    return { valid: false, reason: 'invalid Ed25519 public key PEM' }
  }
  const sigBuf = Buffer.from(envelope.signature.trim(), 'base64')
  if (sigBuf.byteLength !== 64) {
    return { valid: false, reason: 'Ed25519 signature must be 64 bytes' }
  }
  let ok = false
  try {
    ok = verify(null, rawBytes, pubKey, sigBuf)
  } catch {
    ok = false
  }
  return ok ? { valid: true, keyId: envelope.keyId.trim(), payloadSha256: actualSha } : { valid: false, reason: 'Ed25519 signature invalid' }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2)
  const argVal = (flag) => {
    const i = rest.indexOf(flag)
    return i >= 0 ? rest[i + 1] : undefined
  }
  const hasFlag = (flag) => rest.includes(flag)

  if (cmd === 'keygen') {
    const outDir = resolve(argVal('--out-dir') ?? '.')
    mkdirSync(outDir, { recursive: true })
    const privPath = join(outDir, 'private.pem')
    const pubPath = join(outDir, 'public.pem')
    if (!hasFlag('--force') && (existsSync(privPath) || existsSync(pubPath))) {
      console.error(`[sign-registry] Refusing to overwrite existing key files in ${outDir} (pass --force to overwrite)`)
      process.exit(1)
    }
    const { publicKeyPem, privateKeyPem } = generateEd25519Keypair()
    writeFileSync(privPath, privateKeyPem, { mode: 0o600 })
    chmodSync(privPath, 0o600)
    writeFileSync(pubPath, publicKeyPem, { mode: 0o644 })
    console.log(`[sign-registry] Generated Ed25519 keypair in ${outDir}`)
  } else if (cmd === 'sign') {
    const file = argVal('--file')
    const out = argVal('--out') ?? `${file}.sig`
    const keyPath = argVal('--key')
    const keyPem = keyPath ? readFileSync(keyPath, 'utf8') : (process.env.AA_REGISTRY_SIGN_KEY ?? '')
    const keyId = argVal('--key-id') ?? process.env.AA_REGISTRY_KEY_ID ?? 'aa-reg-2026-v1'
    if (!file || !keyPem) {
      console.error('Usage: sign-registry.mjs sign --file <path> [--out <sig>] [--key <pem> | AA_REGISTRY_SIGN_KEY] [--key-id <id>]')
      process.exit(1)
    }
    const rawBytes = readFileSync(file)
    // Verify JSON payload's internal keyId matches signing keyId when present
    if (file.endsWith('.json')) {
      const parsed = JSON.parse(rawBytes.toString('utf8'))
      if (parsed && typeof parsed.keyId === 'string' && parsed.keyId !== keyId.trim()) {
        console.error(`[sign-registry] Payload keyId "${parsed.keyId}" does not match signing --key-id "${keyId}"`)
        process.exit(1)
      }
    }
    const envelope = signPayloadBytes(rawBytes, keyPem, keyId)
    writeFileSync(out, JSON.stringify(envelope, null, 2) + '\n', 'utf8')
    console.log(`[sign-registry] Signed ${file} -> ${out} (keyId=${keyId})`)
  } else if (cmd === 'verify') {
    const file = argVal('--file')
    const sigFile = argVal('--sig') ?? `${file}.sig`
    const pubPath = argVal('--pub')
    if (!file || !pubPath) {
      console.error('Usage: sign-registry.mjs verify --file <path> --sig <sig> --pub <public.pem>')
      process.exit(1)
    }
    const res = verifyPayloadBytes(
      readFileSync(file),
      JSON.parse(readFileSync(sigFile, 'utf8')),
      readFileSync(pubPath, 'utf8'),
    )
    if (!res.valid) {
      console.error(`[sign-registry] VERIFY FAILED: ${res.reason}`)
      process.exit(1)
    }
    console.log(`[sign-registry] VERIFIED ${file} (keyId=${res.keyId}, sha256=${res.payloadSha256})`)
  } else {
    console.error('Unknown command. Expected: keygen | sign | verify')
    process.exit(1)
  }
}
