/**
 * Approval tokens for changes that need the user's confirmation (nav / home / validating _module.md, see @anywhereai/docs needsApproval).
 * A token is minted by a trusted caller (the UI after the user confirmed a diff; HTTP: client/admin tokens only), is bound to the session and to the
 * exact (path, body hash) pairs shown to the user, expires, and is single use. In memory on purpose: short-lived, losing it on restart only re-asks.
 */
import { randomBytes } from 'node:crypto'
import { sha256hex } from '../util/ids.ts'

export const DELETED_HASH = 'deleted'
export interface ApprovalNeed { path: string; bodyHash: string }
export interface ApprovalVerifier { take(token: string | undefined, session: string, needs: ApprovalNeed[]): boolean }

interface Entry { session: string; items: Map<string, string>; expiresAt: number }

export class ApprovalStore implements ApprovalVerifier {
  private readonly entries = new Map<string, Entry>()
  private readonly now: () => number
  constructor(now: () => number = Date.now) { this.now = now }

  /** `body: null` approves the deletion of that path. */
  mint(session: string, items: { path: string; body: string | null }[], ttlMs = 600_000): { token: string; expiresAt: number } {
    this.gc()
    if (this.entries.size >= 10_000) throw new Error('too many outstanding approvals')
    const token = 'apv_' + randomBytes(24).toString('base64url')
    const expiresAt = this.now() + ttlMs
    this.entries.set(sha256hex(token), { session, expiresAt, items: new Map(items.map((i) => [i.path, i.body === null ? DELETED_HASH : sha256hex(i.body)])) })
    return { token, expiresAt }
  }

  /** Check and consume in one step: true only if the token is live, belongs to `session` and covers every need exactly. */
  take(token: string | undefined, session: string, needs: ApprovalNeed[]): boolean {
    if (!token) return false
    const key = sha256hex(token)
    const e = this.entries.get(key)
    if (!e || e.expiresAt <= this.now() || e.session !== session) return false
    for (const n of needs) if (e.items.get(n.path) !== n.bodyHash) return false
    this.entries.delete(key)
    return true
  }

  private gc(): void { const t = this.now(); for (const [k, e] of this.entries) if (e.expiresAt <= t) this.entries.delete(k) }
}
