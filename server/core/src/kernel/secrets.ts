/**
 * Kernel AES-256-GCM at-rest encryption vault for platform credentials (connector tokens, OAuth secrets,
 * MCP credentials, Bot/model keys, plugin secrets).
 * Master key is derived from `AA_SOURCE_SECRET_KEY` when provided, or lazily generated with mode 0600 inside
 * `${AA_DATA_DIR}/keys/source-secrets.key` (preserved filename for full backward compatibility).
 * Plaintext secrets are never logged or returned over REST.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const PREFIX = 'v1:'

export class SecretVault {
  private readonly key: Buffer

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('SecretVault requires a 32-byte key')
    this.key = key
  }

  static fromDataDir(dataDir: string, envKey?: string): SecretVault {
    if (envKey && envKey.trim().length > 0) {
      return new SecretVault(createHash('sha256').update(envKey.trim()).digest())
    }
    const dir = join(dataDir, 'keys')
    const file = join(dir, 'source-secrets.key')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8').trim()
      const buf = Buffer.from(raw, 'base64')
      if (buf.length === 32) return new SecretVault(buf)
    }
    const fresh = randomBytes(32)
    writeFileSync(file, fresh.toString('base64') + '\n', { mode: 0o600, flag: 'w' })
    try { chmodSync(file, 0o600) } catch { /* best-effort on non-POSIX */ }
    return new SecretVault(fresh)
  }

  static ephemeral(): SecretVault {
    return new SecretVault(randomBytes(32))
  }

  encryptJson(value: Record<string, unknown>): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const pt = Buffer.from(JSON.stringify(value), 'utf8')
    const ct = Buffer.concat([cipher.update(pt), cipher.final()])
    const tag = cipher.getAuthTag()
    return PREFIX + Buffer.concat([iv, tag, ct]).toString('base64')
  }

  decryptJson(ciphertext: string | null | undefined): Record<string, unknown> {
    if (!ciphertext) return {}
    if (!ciphertext.startsWith(PREFIX)) throw new Error('unsupported secret ciphertext format')
    const raw = Buffer.from(ciphertext.slice(PREFIX.length), 'base64')
    if (raw.length < 12 + 16 + 2) throw new Error('corrupted secret ciphertext')
    const iv = raw.subarray(0, 12)
    const tag = raw.subarray(12, 28)
    const ct = raw.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv)
    decipher.setAuthTag(tag)
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
    const parsed = JSON.parse(pt)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, unknown>
  }

  deriveKey(purpose: string): Buffer {
    return createHmac('sha256', this.key).update(purpose).digest()
  }
}
