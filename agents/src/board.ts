// Per-turn board: bound the text, inject only when it changed (append-only context = cache safe).
import { createHash } from 'node:crypto'
import type { HubClient } from './hub-client.ts'

export const BOARD_SOURCE_KIND = 'anywhere-digest'
export const UNREACHABLE_NOTICE = '[Anywhere hub unreachable: the session board is unavailable this turn. Use the anywhere tools (agent_list, agent_digest) once the hub is back; do not guess device or session state.]'

/** Cut to `max` characters (code points) on a line boundary when possible, with an explicit marker. */
export function boundBoard(text: string, max: number): string {
  const clean = text.replace(/\r\n/g, '\n').trim()
  const points = Array.from(clean)
  if (points.length <= max) return clean
  const marker = '\n... [board truncated: use agent_digest for the rest]'
  const budget = Math.max(0, max - Array.from(marker).length)
  let cut = points.slice(0, budget).join('')
  const lastBreak = cut.lastIndexOf('\n')
  if (lastBreak > budget * 0.5) cut = cut.slice(0, lastBreak)
  return cut + marker
}

export type BoardDecision =
  | { kind: 'inject'; text: string; reason: 'changed' | 'unreachable' }
  | { kind: 'skip'; reason: 'unchanged' | 'not-modified' | 'still-unreachable' }

const digest = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Decides, per Chief session, whether a board message goes into the next request. */
export class BoardInjector {
  private readonly hub: HubClient
  private readonly maxChars: number
  private readonly state = new Map<string, { hash: string | undefined; etag: string | undefined; unreachable: boolean }>()

  constructor(hub: HubClient, maxChars: number) {
    this.hub = hub
    this.maxChars = maxChars
  }

  async next(sessionId: string, signal?: AbortSignal): Promise<BoardDecision> {
    const held = this.state.get(sessionId) ?? { hash: undefined, etag: undefined, unreachable: false }
    this.state.set(sessionId, held)
    const result = await this.hub.fetchBoard(signal, held.etag)
    if (result.kind === 'unreachable') {
      // One notice per outage, not one per turn: the context only grows when the situation changes.
      if (held.unreachable) return { kind: 'skip', reason: 'still-unreachable' }
      held.unreachable = true
      held.hash = undefined
      held.etag = undefined
      return { kind: 'inject', text: UNREACHABLE_NOTICE, reason: 'unreachable' }
    }
    held.unreachable = false
    if (result.kind === 'not-modified') return { kind: 'skip', reason: 'not-modified' }
    held.etag = result.etag
    const text = boundBoard(result.text, this.maxChars)
    const hash = digest(text)
    if (hash === held.hash) return { kind: 'skip', reason: 'unchanged' }
    held.hash = hash
    return { kind: 'inject', text, reason: 'changed' }
  }

  forget(sessionId: string): void {
    this.state.delete(sessionId)
  }
}
