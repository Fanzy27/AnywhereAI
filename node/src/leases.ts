/**
 * Directory write leases: per-cwd single writer, node is the final arbiter, persisted across restart.
 * Released on archive / stop / disconnect-timeout. `E_WRITE_LEASE_TAKEN` with holder info (never pre-empt).
 * Own work. Persisted map lives in `<home>/leases.json`.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ProtocolError, type Lease } from '@anywhereai/protocol'
import { readJsonFile, writeFileAtomic } from './fsutil.ts'

const FileSchema = z.object({ version: z.literal(1), leases: z.record(z.string(), z.object({ leaseId: z.string(), deviceId: z.string(), sessionId: z.string(), acquiredAt: z.number(), expiresAt: z.number().optional(), title: z.string().optional() })) })
type StoredLease = z.infer<typeof FileSchema>['leases'][string]

export class LeaseStore {
  private map = new Map<string, StoredLease>()
  private readonly file: string | undefined
  private readonly deviceId: string
  constructor(deviceId: string, file?: string) {
    this.deviceId = deviceId
    this.file = file
    if (file !== undefined) {
      const p = FileSchema.safeParse(readJsonFile(file))
      if (p.success) for (const [cwd, l] of Object.entries(p.data.leases)) this.map.set(cwd, l)
    }
    this.pruneExpired()
  }

  /** Acquire a lease for `cwd`. Throws `E_WRITE_LEASE_TAKEN` if already held by another session. */
  acquire(cwd: string, sessionId: string, ttlMs?: number): Lease {
    this.pruneExpired()
    const existing = this.map.get(cwd)
    if (existing !== undefined && existing.sessionId !== sessionId) {
      throw new ProtocolError('E_WRITE_LEASE_TAKEN', `directory already has a writer: ${cwd}`, { holder: { sessionId: existing.sessionId, leaseId: existing.leaseId, ...(existing.title !== undefined ? { title: existing.title } : {}) } } as never)
    }
    const leaseId = existing?.leaseId ?? randomUUID()
    const acquiredAt = existing?.acquiredAt ?? Date.now()
    const stored: StoredLease = { leaseId, deviceId: this.deviceId, sessionId, acquiredAt, ...(ttlMs !== undefined ? { expiresAt: Date.now() + ttlMs } : {}) }
    this.map.set(cwd, stored)
    this.save()
    return { leaseId, deviceId: this.deviceId, cwd, sessionId, acquiredAt, ...(stored.expiresAt !== undefined ? { expiresAt: stored.expiresAt } : {}) }
  }

  release(opts: { leaseId?: string; sessionId?: string; reason: string }): boolean {
    const entries = [...this.map.entries()]
    const target = opts.leaseId !== undefined
      ? entries.find(([, l]) => l.leaseId === opts.leaseId)
      : opts.sessionId !== undefined
        ? entries.find(([, l]) => l.sessionId === opts.sessionId)
        : undefined
    if (target === undefined) return false
    this.map.delete(target[0])
    this.save()
    return true
  }

  releaseBySession(sessionId: string): number {
    let count = 0
    for (const [cwd, l] of [...this.map.entries()]) { if (l.sessionId === sessionId) { this.map.delete(cwd); count++ } }
    if (count > 0) this.save()
    return count
  }

  get(cwd: string): Lease | undefined {
    const l = this.map.get(cwd)
    if (l === undefined) return undefined
    return { leaseId: l.leaseId, deviceId: this.deviceId, cwd, sessionId: l.sessionId, acquiredAt: l.acquiredAt, ...(l.expiresAt !== undefined ? { expiresAt: l.expiresAt } : {}) }
  }

  all(): Lease[] { return [...this.map.entries()].map(([cwd, l]) => ({ leaseId: l.leaseId, deviceId: this.deviceId, cwd, sessionId: l.sessionId, acquiredAt: l.acquiredAt, ...(l.expiresAt !== undefined ? { expiresAt: l.expiresAt } : {}) })) }

  private pruneExpired(): void {
    const now = Date.now()
    for (const [cwd, l] of [...this.map.entries()]) { if (l.expiresAt !== undefined && l.expiresAt <= now) this.map.delete(cwd) }
  }

  private save(): void {
    if (this.file === undefined) return
    writeFileAtomic(this.file, JSON.stringify({ version: 1, leases: Object.fromEntries(this.map) }))
  }
}
