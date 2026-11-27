// Per-turn Vault overview: bound the text, inject only when it changed (append-only context = cache safe).
import { createHash } from 'node:crypto'
import type { HubClient } from './hub-client.ts'

export const VAULT_SOURCE_KIND = 'anywhere-vault'

/** Cut to `max` characters (code points) on a line boundary when possible, with an explicit marker. */
export function boundVaultOverview(text: string, max: number): string {
  const clean = text.replace(/\r\n/g, '\n').trim()
  const points = Array.from(clean)
  if (points.length <= max) return clean
  const marker = '\n... [vault overview truncated: use native read / glob / grep on the local Vault for the rest]'
  const budget = Math.max(0, max - Array.from(marker).length)
  let cut = points.slice(0, budget).join('')
  const lastBreak = cut.lastIndexOf('\n')
  if (lastBreak > budget * 0.5) cut = cut.slice(0, lastBreak)
  return cut + marker
}

export type VaultOverviewDecision =
  | { kind: 'inject'; text: string; reason: 'changed' }
  | { kind: 'skip'; reason: 'unchanged' | 'not-modified' | 'unavailable' }

const digest = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Decides, per Chief session, whether a Vault overview snapshot goes into the next request. */
export class VaultOverviewInjector {
  private readonly hub: HubClient
  private readonly maxChars: number
  private readonly state = new Map<string, { hash: string | undefined; etag: string | undefined }>()

  constructor(hub: HubClient, maxChars: number) {
    this.hub = hub
    this.maxChars = maxChars
  }

  async next(sessionId: string, signal?: AbortSignal): Promise<VaultOverviewDecision> {
    if (typeof this.hub.fetchVaultOverview !== 'function') return { kind: 'skip', reason: 'unavailable' }
    const held = this.state.get(sessionId) ?? { hash: undefined, etag: undefined }
    this.state.set(sessionId, held)
    const result = await this.hub.fetchVaultOverview(signal, held.etag)
    if (result.kind === 'unavailable') return { kind: 'skip', reason: 'unavailable' }
    if (result.kind === 'not-modified') return { kind: 'skip', reason: 'not-modified' }
    held.etag = result.etag
    const text = boundVaultOverview(result.text, this.maxChars)
    if (text === '') return { kind: 'skip', reason: 'unavailable' }
    const hash = digest(text)
    if (hash === held.hash) return { kind: 'skip', reason: 'unchanged' }
    held.hash = hash
    return { kind: 'inject', text, reason: 'changed' }
  }

  forget(sessionId: string): void {
    this.state.delete(sessionId)
  }
}
