/** Own projection of Codex app-server's item delta/final notifications.
 * Native method names were checked against codex 0.167 generated types.
 * Linger was read to confirm the distinction between partial output and final
 * items; no Linger code is incorporated (its licence has extra restrictions).
 */
import { createHash } from 'node:crypto'
import type { DraftBody } from './emitter.ts'

interface Part { text: string; done: boolean; kind: 'text' | 'reasoning' }
const valueText = (v: unknown): string => typeof v === 'string' ? v : v !== null && typeof v === 'object' && typeof (v as { text?: unknown }).text === 'string' ? (v as { text: string }).text : ''

export function extractCodexItemText(item: Record<string, unknown>): string {
  const direct = valueText(item.text)
  if (direct !== '') return direct
  const content = item.content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const t = valueText(block)
    if (t !== '') parts.push(t)
  }
  return parts.join('\n')
}

export class CodexStreamProjection {
  private readonly parts = new Map<string, Part>()
  private turn = ''
  private retainedChars = 0
  begin(turn: string): void { this.turn = turn; this.clear() }
  clear(): void { this.parts.clear(); this.retainedChars = 0 }

  private id(item: string, channel: string): string {
    const native = `${this.turn}:${item}:${channel}`
    return native.length <= 200 ? native : `codex-${createHash('sha256').update(native).digest('hex')}`
  }

  delta(method: string, p: Record<string, unknown>): DraftBody[] {
    if (typeof p.itemId !== 'string' || typeof p.delta !== 'string' || p.delta === '') return []
    const isPlan = method === 'item/plan/delta'
    const reasoning = method !== 'item/agentMessage/delta' && !isPlan
    const index = typeof p.summaryIndex === 'number' ? p.summaryIndex : typeof p.contentIndex === 'number' ? p.contentIndex : 0
    const channel = reasoning
      ? `${method === 'item/reasoning/summaryTextDelta' ? 'summary' : 'raw'}:${index}`
      : isPlan
        ? 'plan'
        : 'text'
    const id = this.id(p.itemId, channel)
    const old = this.parts.get(id)
    if (old?.done) return []
    // One turn is retained for final reconciliation. Fail explicitly rather
    // than dropping old text and later replaying it as a completed snapshot.
    if ((old?.text.length ?? 0) + p.delta.length > 1_000_000 || this.retainedChars + p.delta.length > 2_000_000 || !old && this.parts.size >= 4096) {
      if (old) { this.retainedChars -= old.text.length; this.parts.set(id, { text: '', done: true, kind: old.kind }) }
      return [{ kind: 'notice', tone: 'error', code: 'E_CODEX_STREAM_LIMIT' }]
    }
    this.retainedChars += p.delta.length
    this.parts.set(id, { text: (old?.text ?? '') + p.delta, done: false, kind: reasoning ? 'reasoning' : 'text' })
    return [this.body(id, reasoning ? 'reasoning' : 'text', p.delta, isPlan ? 'plan' : undefined)]
  }

  complete(item: Record<string, unknown>): DraftBody[] {
    if (typeof item.id !== 'string') return []
    if (item.type === 'agentMessage' || item.type === 'agent_message') {
      return this.settle(item.id, 'text', 'text', extractCodexItemText(item), typeof item.phase === 'string' ? item.phase : undefined)
    }
    if (item.type === 'plan') {
      return this.settle(item.id, 'plan', 'text', extractCodexItemText(item), 'plan')
    }
    if (item.type !== 'reasoning') return []
    const summary = Array.isArray(item.summary) ? item.summary : []
    const content = Array.isArray(item.content) ? item.content : typeof item.text === 'string' ? [item.text] : []
    const out: DraftBody[] = []
    // Summary and raw reasoning are separate native parts; never join object
    // blocks with String(), which would display "[object Object]".
    const groups: Array<[string, unknown[]]> = [['summary', summary], ['raw', content]]
    for (const [channel, list] of groups) list.forEach((v, i) => {
      const id = this.id(item.id as string, `${channel}:${i}`)
      if (channel === 'raw' && summary.length > 0 && !this.parts.has(id)) return
      out.push(...this.settle(item.id as string, `${channel}:${i}`, 'reasoning', valueText(v)))
    })
    return out
  }

  private settle(item: string, channel: string, kind: Part['kind'], full: string, phase?: string): DraftBody[] {
    const id = this.id(item, channel)
    const previous = this.parts.get(id)
    if (previous?.done) return []
    if (!previous && this.parts.size >= 4096) return [{ kind: 'notice', tone: 'error', code: 'E_CODEX_STREAM_LIMIT' }]
    this.retainedChars -= previous?.text.length ?? 0
    this.parts.set(id, { text: '', done: true, kind })
    if (full.length > 1_000_000) return [{ kind: 'notice', tone: 'error', code: 'E_CODEX_STREAM_LIMIT' }]
    const partial = previous?.text ?? ''
    if (!full.startsWith(partial)) return [{ kind: 'notice', tone: 'error', code: 'E_CODEX_STREAM_MISMATCH' }]
    const suffix = full.slice(partial.length)
    return suffix ? [this.body(id, kind, suffix, phase)] : []
  }

  private body(id: string, kind: Part['kind'], text: string, phase?: string): DraftBody {
    return kind === 'text' ? { kind: 'text_delta', messageId: id, text, ...(phase ? { phase } : {}) } : { kind: 'reasoning', messageId: id, content: { kind: 'text', text } }
  }
}
