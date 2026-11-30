/**
 * Claude stream-json content projection. Own implementation, informed by the
 * Apache-2.0 OAR shared/stream-json block reconciliation semantics (see NOTICE).
 * Only the latest API message in each agent lane is retained. Completed
 * assistant snapshots fill a missing suffix; they never replay streamed text.
 */
import type { DraftBody } from './emitter.ts'
import { boundText, canonicalizeToolStart, utf8ByteLength } from '@anywhereai/protocol'

const MAX_TOOL_INPUT_BYTES = 700 * 1024

function serializeToolInput(raw: unknown): string {
  const s = JSON.stringify(raw)
  return utf8ByteLength(s) > MAX_TOOL_INPUT_BYTES ? boundText(s, MAX_TOOL_INPUT_BYTES, { mode: 'head-tail' }).text : s
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined

type Block = { type: string; text: string; finalized: boolean; callId?: string }
type Message = { id?: string; blocks: Map<number, Block> }

export class ClaudeStreamProjection {
  private readonly lanes = new Map<string, Message>()
  private readonly announcedTools = new Set<string>()

  reset(): void { this.lanes.clear(); this.announcedTools.clear() }

  project(frame: Record<string, unknown>, path: readonly string[]): DraftBody[] {
    const lane = JSON.stringify(path)
    if (frame.type === 'stream_event') {
      const event = record(frame.event)
      if (event === undefined) return []
      if (event.type === 'message_start') {
        const id = record(event.message)?.id
        this.lanes.set(lane, { ...(typeof id === 'string' ? { id } : {}), blocks: new Map() })
        return []
      }
      if (typeof event.index !== 'number') return []
      let message = this.lanes.get(lane)
      if (message === undefined) { message = { blocks: new Map() }; this.lanes.set(lane, message) }
      const body = record(event.type === 'content_block_start' ? event.content_block : event.type === 'content_block_delta' ? event.delta : undefined)
      if (body === undefined) return []
      if (body.type === 'tool_use' && typeof body.id === 'string') {
        message.blocks.set(event.index, { type: 'tool_use', callId: body.id, text: '', finalized: false })
        return this.startTool(body)
      }
      const previous = message.blocks.get(event.index)
      if (body.type === 'input_json_delta' && typeof body.partial_json === 'string' && previous?.callId !== undefined) {
        return [{ kind: 'tool_call_input_delta', callId: previous.callId, delta: body.partial_json }]
      }
      const type = body.type === 'text' || body.type === 'text_delta' ? 'text' : body.type === 'thinking' || body.type === 'thinking_delta' ? 'thinking' : undefined
      if (type === undefined) return []
      const value = body[type]
      const text = typeof value === 'string' ? value : ''
      message.blocks.set(event.index, { type, text: (event.type === 'content_block_start' ? '' : previous?.text ?? '') + text, finalized: false })
      return text === '' ? [] : [this.text(type, text, message.id)]
    }
    if (frame.type !== 'assistant') return []
    const native = record(frame.message)
    const content = native?.content
    if (!Array.isArray(content)) return []
    const id = typeof native?.id === 'string' ? native.id : undefined
    let message = this.lanes.get(lane)
    if (id !== undefined && message?.id !== id) { message = { id, blocks: new Map() }; this.lanes.set(lane, message) }
    const output: DraftBody[] = []
    content.forEach((raw, index) => {
      const body = record(raw)
      if (body === undefined) return
      if (body.type === 'tool_use') {
        output.push(...this.startTool(body))
        if (typeof body.id === 'string' && body.input !== undefined) output.push({ kind: 'tool_call_input', callId: body.id, input: serializeToolInput(body.input) })
        return
      }
      if (body.type === 'redacted_thinking') { output.push({ kind: 'reasoning', content: { kind: 'redacted' }, ...(id ? { messageId: id } : {}) }); return }
      if (body.type !== 'text' && body.type !== 'thinking') return
      const full = typeof body[body.type] === 'string' ? body[body.type] as string : ''
      // Claude can emit one completed block per assistant frame, sharing the
      // same API message id. Match the first unfinished block of this kind.
      const candidate = content.length === 1
        ? [...message?.blocks.entries() ?? []].find(([, b]) => b.type === body.type && !b.finalized) ?? (message?.blocks.has(index) ? [index, message.blocks.get(index)!] as const : undefined)
        : message?.blocks.has(index) ? [index, message.blocks.get(index)!] as const : undefined
      const prior = candidate?.[1]
      if (prior?.type === body.type) {
        if (prior.finalized) return
        prior.finalized = true
        // A divergent snapshot cannot be represented as an append. Surface
        // the mismatch instead of silently concatenating two conflicting texts.
        if (!full.startsWith(prior.text)) { output.push({ kind: 'notice', tone: 'error', code: 'E_CLAUDE_STREAM_MISMATCH' }); return }
      }
      const suffix = full.slice(prior?.type === body.type ? prior.text.length : 0)
      if (suffix !== '') output.push(this.text(body.type, suffix, id))
      if (message !== undefined) message.blocks.set(candidate?.[0] ?? index, { type: body.type, text: full, finalized: true })
    })
    return output
  }

  /**
   * Announce a tool call. `input` is only attached when the runtime already delivered a NON-EMPTY argument object
   * (a `content_block_start` carries `{}` before the argument deltas): an empty object is never sent as `'{}'`, the
   * complete input arrives later as `tool_call_input`.
   */
  private startTool(body: Record<string, unknown>): DraftBody[] {
    const id = body.id
    if (typeof id !== 'string' || this.announcedTools.has(id)) return []
    this.announcedTools.add(id)
    const raw = body.input
    const hasInput = raw !== undefined && raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length > 0
    const tool = typeof body.name === 'string' ? body.name : 'tool'
    const canon = canonicalizeToolStart(tool, hasInput ? raw : undefined)
    return [{
      kind: 'tool_call_started',
      callId: id,
      tool,
      ...(canon.semantic.category !== 'other' ? { toolKind: canon.toolKind } : {}),
      ...(canon.title ? { title: canon.title } : {}),
      ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
      ...(canon.server ? { server: canon.server } : {}),
      ...(canon.toolName ? { toolName: canon.toolName } : {}),
      ...(hasInput ? { input: serializeToolInput(raw) } : {}),
    }]
  }

  private text(type: string, text: string, id?: string): DraftBody {
    return { ...(type === 'text' ? { kind: 'text_delta', text } : { kind: 'reasoning', content: { kind: 'text', text } }), ...(id ? { messageId: id } : {}) }
  }
}
