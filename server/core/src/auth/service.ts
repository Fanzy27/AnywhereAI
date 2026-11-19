/**
 * Device/client auth: pairing codes -> device tokens, token verification, revocation, audit. Own work.
 *  - tokens and pairing codes: 256 / 50 bit random, only SHA-256 hex stored (tokens are high-entropy so an unsalted hash is fine; the short
 *    pairing code relies on single-use + TTL + the failure limiter, not on hash strength).
 *  - lookups are by hash (unique index), then a constant-time compare of the stored and computed digests.
 *  - failures per IP and globally are rate limited; unknown/revoked/expired are distinguishable only for revoked tokens (E_TOKEN_REVOKED).
 */
import { ProtocolError, negotiateVersion, type PairParams, type PairResult } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { FailureLimiter } from '../util/ratelimit.ts'
import { newId, sha256hex, safeEqual, randomCode, normalizeCode, formatCode } from '../util/ids.ts'

export type Role = 'device' | 'client'
export type Principal =
  | { kind: 'admin' }
  | { kind: 'token'; role: Role; deviceId: string; tokenId: string }

export interface AuthConfig {
  adminToken?: string | undefined
  pairingCodeTtlSec: number
  serverVersion: string
  now?: () => number
}

export interface DeviceRow { id: string; name: string; platform: string; revoked_at: number | null; created_at: number; node_hello: unknown; node_rev: number; info: unknown }

type RevokeListener = (deviceId: string, reason: 'revoked' | 'device_removed') => void

export class AuthService {
  readonly failures: FailureLimiter
  private readonly listeners = new Set<RevokeListener>()
  private readonly now: () => number
  private readonly adminHash: string | undefined
  private lastUsedWrite = new Map<string, number>()

  private readonly db: Db
  private readonly log: Log
  private readonly cfg: AuthConfig
  constructor(db: Db, log: Log, cfg: AuthConfig) {
    this.db = db; this.log = log; this.cfg = cfg
    this.now = cfg.now ?? Date.now
    this.adminHash = cfg.adminToken ? sha256hex(cfg.adminToken) : undefined
    this.failures = new FailureLimiter({ maxFailures: 8, windowMs: 60_000, lockMs: 5 * 60_000, globalMaxFailures: 200, now: this.now })
  }

  onRevoked(fn: RevokeListener): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn) }

  // ── pairing ────────────────────────────────────────────────────────────────────────────────────────────────
  /** Issue a one-time pairing code. Authorisation (device/admin/client) is the caller's job. */
  async createPairingCode(by: Principal, opts: { label?: string | undefined; ttlSeconds?: number | undefined; role?: Role | undefined }): Promise<{ pairingCode: string; expiresAt: number }> {
    const ttl = Math.min(3_600, Math.max(30, opts.ttlSeconds ?? this.cfg.pairingCodeTtlSec))
    const code = randomCode(10)
    const t = this.now()
    const createdBy = by.kind === 'token' ? by.deviceId : null
    await this.db.query(
      `INSERT INTO pairing_codes(id, hash, role, prefix, created_by, created_at, expires_at, label) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [newId('pc'), sha256hex(code), opts.role ?? 'device', code.slice(0, 4), createdBy, t, t + ttl * 1000, opts.label ?? null],
    )
    await this.audit(by, 'pairing.create', 'pairing_code', code.slice(0, 4), { role: opts.role ?? 'device', ttl })
    return { pairingCode: formatCode(code), expiresAt: t + ttl * 1000 }
  }

  /** Exchange a code for a device token. Single use is enforced by one atomic UPDATE. */
  async pair(params: PairParams, ip: string): Promise<PairResult & { role: Role }> {
    this.failures.check('pair:' + ip)
    const selected = negotiateVersion(params.protocolVersions)
    if (selected === null) throw new ProtocolError('E_UNSUPPORTED_VERSION', 'no common protocol version')
    const hash = sha256hex(normalizeCode(params.pairingCode))
    const t = this.now()
    const out = await this.db.tx(async (c) => {
      const u = await c.query<{ role: Role; id: string }>(
        `UPDATE pairing_codes SET used_at=$2 WHERE hash=$1 AND used_at IS NULL AND expires_at > $2 RETURNING role, id`, [hash, t])
      const row = u.rows[0]
      if (!row) return null
      const deviceId = newId('dev')
      await c.query(
        `INSERT INTO devices(id, name, platform, info, created_at) VALUES ($1,$2,$3,$4,$5)`,
        [deviceId, params.device.name, params.device.platform, JSON.stringify({ os: params.device.os, app: params.device.app, client: params.client }), t])
      await c.query(`UPDATE pairing_codes SET used_by_device=$2 WHERE id=$1`, [row.id, deviceId])
      const tok = this.mintToken()
      const tokenId = newId('tok')
      await c.query(`INSERT INTO device_tokens(id, device_id, role, hash, prefix, issued_at) VALUES ($1,$2,$3,$4,$5,$6)`, [tokenId, deviceId, row.role, tok.hash, tok.prefix, t])
      return { deviceId, tokenId, token: tok.raw, role: row.role }
    })
    if (!out) {
      this.failures.fail('pair:' + ip)
      this.log.warn({ ip }, 'pairing failed')
      await this.audit({ kind: 'admin' }, 'pair.failed', 'pairing_code', null, { ip }, 'system')
      throw new ProtocolError('E_PAIRING_INVALID', 'pairing code is invalid, expired or already used')
    }
    this.failures.ok('pair:' + ip)
    await this.audit({ kind: 'token', role: out.role, deviceId: out.deviceId, tokenId: out.tokenId }, 'pair.ok', 'device', out.deviceId, { role: out.role })
    this.log.info({ deviceId: out.deviceId, role: out.role }, 'device paired')
    return { selectedVersion: selected, deviceId: out.deviceId, deviceToken: out.token, tokenId: out.tokenId, issuedAt: t, role: out.role }
  }

  // ── token verification ──────────────────────────────────────────────────────────────────────────────────────
  private mintToken(): { raw: string; hash: string; prefix: string } {
    const raw = 'aat_' + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
    return { raw, hash: sha256hex(raw), prefix: raw.slice(0, 8) }
  }

  /** Verify a bearer secret: admin token or device/client token. Rate limited on failure per `ip`. */
  async authenticate(secret: string | undefined, ip: string): Promise<Principal> {
    this.failures.check('auth:' + ip)
    if (!secret || secret.length > 512) { this.failures.fail('auth:' + ip); throw new ProtocolError('E_UNAUTHENTICATED', 'missing or malformed credentials') }
    const h = sha256hex(secret)
    if (this.adminHash !== undefined && safeEqual(h, this.adminHash)) { this.failures.ok('auth:' + ip); return { kind: 'admin' } }
    const r = await this.db.query<{ id: string; device_id: string; role: Role; hash: string; expires_at: number | null; revoked_at: number | null; dev_revoked: number | null }>(
      `SELECT t.id, t.device_id, t.role, t.hash, t.expires_at, t.revoked_at, d.revoked_at AS dev_revoked
         FROM device_tokens t JOIN devices d ON d.id = t.device_id WHERE t.hash = $1`, [h])
    const row = r.rows[0]
    if (!row || !safeEqual(row.hash, h)) { this.failures.fail('auth:' + ip); throw new ProtocolError('E_UNAUTHENTICATED', 'invalid token') }
    if (row.revoked_at !== null || row.dev_revoked !== null) { this.failures.fail('auth:' + ip); throw new ProtocolError('E_TOKEN_REVOKED', 'token was revoked') }
    if (row.expires_at !== null && row.expires_at < this.now()) { this.failures.fail('auth:' + ip); throw new ProtocolError('E_UNAUTHENTICATED', 'token expired') }
    this.failures.ok('auth:' + ip)
    this.touch(row.id)
    return { kind: 'token', role: row.role, deviceId: row.device_id, tokenId: row.id }
  }

  /** last_used_at is best-effort and written at most once a minute per token. */
  private touch(tokenId: string): void {
    const t = this.now()
    if ((this.lastUsedWrite.get(tokenId) ?? 0) > t - 60_000) return
    this.lastUsedWrite.set(tokenId, t)
    this.db.query(`UPDATE device_tokens SET last_used_at=$2 WHERE id=$1`, [tokenId, t]).catch((e: Error) => this.log.warn({ err: e.message }, 'last_used update failed'))
  }

  // ── devices / revoke ───────────────────────────────────────────────────────────────────────────────────────
  async getDevice(id: string): Promise<DeviceRow | undefined> {
    return (await this.db.query<DeviceRow>(`SELECT id, name, platform, revoked_at, created_at, node_hello, node_rev, info FROM devices WHERE id=$1`, [id])).rows[0]
  }

  /** Revoke every token of a device and notify listeners (the link layer closes live sockets with `node.auth.revoked`). */
  async revokeDevice(by: Principal, deviceId: string, reason = 'revoked by user'): Promise<boolean> {
    const t = this.now()
    const r = await this.db.tx(async (c) => {
      const d = await c.query(`UPDATE devices SET revoked_at=$2, revoked_reason=$3 WHERE id=$1 AND revoked_at IS NULL`, [deviceId, t, reason])
      await c.query(`UPDATE device_tokens SET revoked_at=$2, revoked_reason=$3 WHERE device_id=$1 AND revoked_at IS NULL`, [deviceId, t, reason])
      await c.query(`UPDATE leases SET released_at=$2, release_reason='revoked' WHERE device_id=$1 AND released_at IS NULL`, [deviceId, t])
      return (d.rowCount ?? 0) > 0
    })
    await this.audit(by, 'device.revoke', 'device', deviceId, { reason })
    this.log.info({ deviceId, changed: r }, 'device revoked')
    for (const l of this.listeners) { try { l(deviceId, 'revoked') } catch (e) { this.log.error({ err: (e as Error).message }, 'revoke listener failed') } }
    return r
  }

  async audit(by: Principal, action: string, targetKind: string | null, targetId: string | null, details: Record<string, unknown> = {}, forceKind?: 'system'): Promise<void> {
    const kind = forceKind ?? (by.kind === 'admin' ? 'admin' : 'device')
    try {
      await this.db.query(
        `INSERT INTO audit_log(at, actor_kind, actor_id, action, target_kind, target_id, details) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [this.now(), kind, by.kind === 'token' ? by.deviceId : null, action, targetKind, targetId, JSON.stringify(details)])
    } catch (e) { this.log.error({ err: (e as Error).message, action }, 'audit write failed') }
  }

  async purgeExpired(): Promise<void> {
    const t = this.now()
    await this.db.query(`DELETE FROM pairing_codes WHERE expires_at < $1`, [t - 24 * 3600_000])
  }
}
