// Per-turn long-term memory snapshot for ALL interactive Bots (Chief, Project Bots, Custom Subordinate Bots).
// Uses ETag + SHA256 gating so unchanged memory costs zero tokens and preserves the provider's KV prefix cache;
// `forget(sessionId)` is invoked on compaction so the very next turn re-injects fresh memory automatically.
import { createHash } from 'node:crypto'
import type { HubClient } from './hub-client.ts'

export const MEMORY_SOURCE_KIND = 'anywhere-memory'

/** Cut to `max` characters (code points) on a line boundary when possible, with an explicit marker. */
export function boundBotMemory(text: string, max: number): string {
  const clean = text.replace(/\r\n/g, '\n').trim()
  const points = Array.from(clean)
  if (points.length <= max) return clean
  const marker = '\n... [long-term memory truncated: use native read on memory.md / bots/<id>/memory.md for full text]'
  const budget = Math.max(0, max - Array.from(marker).length)
  let cut = points.slice(0, budget).join('')
  const lastBreak = cut.lastIndexOf('\n')
  if (lastBreak > budget * 0.5) cut = cut.slice(0, lastBreak)
  return cut + marker
}

export type BotMemoryDecision =
  | { kind: 'inject'; text: string; reason: 'changed' }
  | { kind: 'skip'; reason: 'unchanged' | 'not-modified' | 'empty' | 'unavailable' }

const digest = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Decides, per Bot session, whether a long-term memory snapshot goes into the next request. */
export class BotMemoryInjector {
  private readonly hub: HubClient
  private readonly maxChars: number
  private readonly state = new Map<string, { botId: string; hash: string | undefined; etag: string | undefined }>()

  constructor(hub: HubClient, maxChars: number) {
    this.hub = hub
    this.maxChars = maxChars
  }

  async next(sessionId: string, botId: string, signal?: AbortSignal): Promise<BotMemoryDecision> {
    if (typeof this.hub.fetchBotMemory !== 'function') return { kind: 'skip', reason: 'unavailable' }
    const cleanBotId = botId.trim() || 'chief'
    const prev = this.state.get(sessionId)
    const held = prev !== undefined && prev.botId === cleanBotId
      ? prev
      : { botId: cleanBotId, hash: undefined, etag: undefined }
    this.state.set(sessionId, held)
    const result = await this.hub.fetchBotMemory(cleanBotId, signal, held.etag)
    if (result.kind === 'unavailable') return { kind: 'skip', reason: 'unavailable' }
    if (result.kind === 'not-modified') return { kind: 'skip', reason: 'not-modified' }
    held.etag = result.etag
    const text = boundBotMemory(result.text, this.maxChars)
    if (text === '') {
      held.hash = ''
      return { kind: 'skip', reason: 'empty' }
    }
    const hash = digest(text)
    if (hash === held.hash) return { kind: 'skip', reason: 'unchanged' }
    held.hash = hash
    return { kind: 'inject', text, reason: 'changed' }
  }

  /** Clear cached hash/etag for a session (e.g. after compaction/handoff) so the next turn re-injects memory. */
  forget(sessionId: string): void {
    this.state.delete(sessionId)
  }
}
