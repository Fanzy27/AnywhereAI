/**
 * Crash-safe provider process-group ownership journal.
 * Adapted from Orca's `src/main/provider-process/provider-ownership-journal.ts` (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Whenever a supervised agent CLI spawns, we record `{ nonce, bootId, ownerPid, pgid, agentId, createdAt }`
 * atomically in `<stateDir>/provider-processes/<nonce>.json` (`0o600`).
 * On node startup, `recoverOrphanedProviderGroups` scans old records: if the recorded `ownerPid` is dead
 * and the `pgid` is still alive, it reaps `-pgid` (`SIGTERM` -> `SIGKILL`) and removes the journal entry.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'

export interface ProviderOwnershipRecord {
  version: 1
  nonce: string
  hostname: string
  bootId: string
  ownerPid: number
  pgid: number
  agentId: string
  sessionId?: string
  createdAt: number
}

export interface OwnershipHandle {
  readonly record: ProviderOwnershipRecord
  remove(): void
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 2) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function isGroupAlive(pgid: number): boolean {
  if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid < 2) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export class ProviderOwnershipJournal {
  private readonly dir: string
  private readonly bootId: string
  private readonly host = hostname()

  constructor(stateDir: string, bootId: string) {
    this.dir = resolve(join(stateDir, 'provider-processes'))
    this.bootId = bootId
  }

  private ensureDir(): void {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true, mode: 0o700 })
  }

  /** Record a live supervised provider group; returns a handle whose `remove()` deletes the journal file on clean exit. */
  register(opts: { pgid: number; agentId: string; sessionId?: string }): OwnershipHandle {
    const record: ProviderOwnershipRecord = {
      version: 1,
      nonce: randomUUID(),
      hostname: this.host,
      bootId: this.bootId,
      ownerPid: process.pid,
      pgid: opts.pgid,
      agentId: opts.agentId,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      createdAt: Date.now(),
    }
    if (process.platform === 'win32' || !Number.isInteger(opts.pgid) || opts.pgid < 2) {
      return { record, remove: () => undefined }
    }
    this.ensureDir()
    const filePath = join(this.dir, `${record.nonce}.json`)
    const pendingPath = `${filePath}.pending`
    try {
      writeFileSync(pendingPath, JSON.stringify(record), { mode: 0o600 })
      renameSync(pendingPath, filePath)
    } catch {
      try { unlinkSync(pendingPath) } catch { /* ignore */ }
    }
    let removed = false
    return {
      record,
      remove: () => {
        if (removed) return
        removed = true
        try { unlinkSync(filePath) } catch { /* ignore */ }
      },
    }
  }

  /**
   * Reap any process groups left behind by a previously crashed node process on this host.
   * Safe against PID reuse because we only act when `record.bootId !== this.bootId` AND `!isPidAlive(record.ownerPid)`.
   */
  async recoverOrphans(opts: { sigtermGraceMs?: number; pendingStaleMs?: number } = {}): Promise<{ swept: number; cleaned: number }> {
    if (process.platform === 'win32' || !existsSync(this.dir)) return { swept: 0, cleaned: 0 }
    const graceMs = opts.sigtermGraceMs ?? 1_000
    const pendingStaleMs = opts.pendingStaleMs ?? 60_000
    let swept = 0
    let cleaned = 0
    const allEntries = readdirSync(this.dir)
    const now = Date.now()
    for (const name of allEntries) {
      if (!name.endsWith('.json.pending')) continue
      const full = join(this.dir, name)
      try {
        const st = statSync(full)
        if (now - st.mtimeMs >= pendingStaleMs) {
          unlinkSync(full)
          cleaned++
        }
      } catch { /* already gone */ }
    }
    const entries = allEntries.filter((f) => f.endsWith('.json'))
    for (const name of entries) {
      const full = join(this.dir, name)
      let rec: ProviderOwnershipRecord | null = null
      try {
        const raw = JSON.parse(readFileSync(full, 'utf8')) as Partial<ProviderOwnershipRecord>
        if (raw.version === 1 && typeof raw.pgid === 'number' && typeof raw.ownerPid === 'number' && typeof raw.bootId === 'string') {
          rec = raw as ProviderOwnershipRecord
        }
      } catch {
        try { unlinkSync(full) } catch { /* ignore */ }
        cleaned++
        continue
      }
      if (!rec) {
        try { unlinkSync(full) } catch { /* ignore */ }
        cleaned++
        continue
      }
      if (rec.hostname !== this.host) continue
      if (rec.bootId === this.bootId) continue
      // Only reap when the previous owner PID is confirmed gone
      if (isPidAlive(rec.ownerPid)) continue

      // Guard against PID/PGID reuse colliding with our own process or parent process
      const unsafePgid = !Number.isInteger(rec.pgid) || rec.pgid < 2 || rec.pgid === process.pid || rec.pgid === process.ppid
      if (!unsafePgid && isGroupAlive(rec.pgid)) {
        let signalled = true
        try {
          process.kill(-rec.pgid, 'SIGTERM')
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (code === 'EPERM' || code === 'ESRCH') signalled = false
        }
        if (signalled) {
          const deadline = Date.now() + graceMs
          while (Date.now() < deadline && isGroupAlive(rec.pgid)) {
            await new Promise((r) => setTimeout(r, 30))
          }
          if (isGroupAlive(rec.pgid)) {
            try { process.kill(-rec.pgid, 'SIGKILL') } catch { /* ignore */ }
          }
          swept++
        }
      }
      try { unlinkSync(full) } catch { /* ignore */ }
      cleaned++
    }
    return { swept, cleaned }
  }
}
