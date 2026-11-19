/** Directory write-lease bookkeeping (hub side; the device node remains the final arbiter, lease.ts). Own work. */
import { ProtocolError } from '@anywhereai/protocol'
import type { Tx } from '../db/pool.ts'
import { newId } from '../util/ids.ts'

/** Normalise a device path for lease comparison: collapse duplicate separators, strip trailing ones, drive letters upper-cased. Never resolves `..`. */
export function normalizeCwd(cwd: string): string {
  if (cwd.includes('\0')) throw new ProtocolError('E_VALIDATION', 'NUL in cwd')
  const win = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('\\\\')
  let p = win ? cwd.replace(/\\/g, '/') : cwd
  p = p.replace(/\/{2,}/g, '/')
  if (win) p = p.replace(/^([a-z]):/, (_m, d: string) => d.toUpperCase() + ':')
  while (p.length > 1 && p.endsWith('/') && !/^[A-Za-z]:\/$/.test(p)) p = p.slice(0, -1)
  if (p.split('/').includes('..')) throw new ProtocolError('E_VALIDATION', 'cwd must not contain ".." segments')
  return p
}

export const leases = {
  /** Take (or refresh) the lease mirror for `cwd` on a device. Another active holder => E_WRITE_LEASE_TAKEN {holder}, unless `deviceGranted` (the device already granted it). */
  async acquire(c: Tx, deviceId: string, cwdRaw: string, sessionId: string, _title: string, now = Date.now(), deviceGranted = false): Promise<void> {
    const cwd = normalizeCwd(cwdRaw)
    const held = await c.query<{ id: string; session_id: string; title: string | null }>(
      `SELECT l.id, l.session_id, s.title FROM leases l JOIN sessions s ON s.id=l.session_id WHERE l.device_id=$1 AND l.cwd=$2 AND l.released_at IS NULL FOR UPDATE OF l`, [deviceId, cwd])
    const h = held.rows[0]
    if (h) {
      if (h.session_id === sessionId) return
      // The device is the final arbiter: if it granted the lease, a conflicting hub-side mirror row is stale and is closed instead of blocking.
      if (deviceGranted) await c.query(`UPDATE leases SET released_at=$2, release_reason='reconciled' WHERE id=$1`, [h.id, now])
      else throw new ProtocolError('E_WRITE_LEASE_TAKEN', 'directory already has a writer', { holder: { sessionId: h.session_id, leaseId: h.id, ...(h.title ? { title: h.title } : {}) } })
    }
    // the same session may move directories: drop its previous lease first
    await c.query(`UPDATE leases SET released_at=$2, release_reason='manual' WHERE session_id=$1 AND released_at IS NULL`, [sessionId, now])
    try {
      await c.query(`SAVEPOINT lease_ins`)
      await c.query(`INSERT INTO leases(id, device_id, session_id, cwd, acquired_at) VALUES ($1,$2,$3,$4,$5)`, [newId('lease'), deviceId, sessionId, cwd, now])
    } catch (e) {
      await c.query(`ROLLBACK TO SAVEPOINT lease_ins`)
      if ((e as { code?: string }).code === '23505') throw new ProtocolError('E_WRITE_LEASE_TAKEN', 'directory already has a writer')
      throw e
    }
  },
  async release(c: Tx, sessionId: string, reason: string, now = Date.now()): Promise<void> {
    await c.query(`UPDATE leases SET released_at=$2, release_reason=$3 WHERE session_id=$1 AND released_at IS NULL`, [sessionId, now, reason])
  },
}
