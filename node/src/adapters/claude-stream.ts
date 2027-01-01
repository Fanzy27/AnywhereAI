/**
 * Claude stream-json content projection. Own implementation, informed by the
 * Apache-2.0 OAR shared/stream-json block reconciliation semantics (see NOTICE).
 * Only the latest API message in each agent lane is retained. Completed
 * assistant snapshots fill a missing suffix; they never replay streamed text.
 */
import type { DraftBody } from './emitter.ts'
import { boundText, canonicalizeToolStart, DEFAULT_TOOL_OUTPUT_MAX_BYTES, utf8ByteLength } from '@anywhereai/protocol'

const MAX_TOOL_INPUT_BYTES = 700 * 1024

function serializeToolInput(raw: unknown): string {
  let s: string
  if (typeof raw === 'string') {
    s = raw
  } else {
    try {
      s = JSON.stringify(raw) ?? ''
    } catch {
      s = String(raw)
    }
  }
  return utf8ByteLength(s) > MAX_TOOL_INPUT_BYTES ? boundText(s, MAX_TOOL_INPUT_BYTES, { mode: 'head-tail' }).text : s
}

function isNonEmptyToolInput(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed !== '' && trimmed !== '{}' && trimmed !== 'null'
  }
  if (Array.isArray(raw)) return raw.length > 0
  if (typeof raw === 'object') return Object.keys(raw as object).length > 0
  return true
}

function parseInputForSemantics(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try { return JSON.parse(raw) } catch { return raw }
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined

const isToolUseBlockType = (type: unknown): boolean =>
  type === 'tool_use' || type === 'server_tool_use' || type === 'mcp_tool_use'

const isInlineToolResultBlockType = (type: unknown): boolean =>
  typeof type === 'string' && type !== 'tool_result' && type.endsWith('_tool_result')

/**
 * True when a streaming `*_tool_result` block already carries non-empty payload (non-empty string,
 * non-empty array, or non-empty object). Streaming `content_block_start` frames frequently carry
 * empty placeholders (`content: []`, `""`, or `{}`) before the finalized `assistant` snapshot delivers
 * the real result; treating placeholders as empty prevents premature finalization and dropped output.
 */
function hasNonEmptyInlineResultContent(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false
  if (typeof raw === 'string') return raw.trim() !== ''
  if (Array.isArray(raw)) return raw.length > 0
  if (typeof raw === 'object') return Object.keys(raw as object).length > 0
  return true
}

function isInlineToolResultErrorItem(raw: unknown): boolean {
  const rec = record(raw)
  if (!rec) return false
  const recType = typeof rec.type === 'string' ? rec.type : ''
  return recType.endsWith('_error') || (typeof rec.return_code === 'number' && rec.return_code !== 0)
}

type Block = { type: string; text: string; finalized: boolean; callId?: string; /** Running UTF-8 byte length of `text` (tool input only). */ bytes?: number }
type Message = { id?: string; blocks: Map<number, Block> }

export class ClaudeStreamProjection {
  private readonly lanes = new Map<string, Message>()
  private readonly announcedTools = new Set<string>()
  private readonly endedTools = new Set<string>()
  private readonly streamedToolInputs = new Map<string, string>()
  private readonly finalizedToolInputs = new Set<string>()

  reset(): void {
    this.lanes.clear()
    this.announcedTools.clear()
    this.endedTools.clear()
    this.streamedToolInputs.clear()
    this.finalizedToolInputs.clear()
  }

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
      if (event.type === 'content_block_stop') {
        const previous = message.blocks.get(event.index)
        if (previous?.type === 'tool_use' && previous.callId !== undefined && !previous.finalized) {
          previous.finalized = true
          const accumulated = previous.text || this.streamedToolInputs.get(previous.callId) || ''
          if (accumulated.trim() !== '') {
            this.finalizedToolInputs.add(previous.callId)
            return [{ kind: 'tool_call_input', callId: previous.callId, input: serializeToolInput(accumulated) }]
          }
        }
        return []
      }
      const body = record(event.type === 'content_block_start' ? event.content_block : event.type === 'content_block_delta' ? event.delta : undefined)
      if (body === undefined) return []
      if (isToolUseBlockType(body.type) && typeof body.id === 'string') {
        message.blocks.set(event.index, { type: 'tool_use', callId: body.id, text: '', finalized: false })
        return this.startTool(body)
      }
      if (event.type === 'content_block_start' && isInlineToolResultBlockType(body.type) && typeof body.tool_use_id === 'string') {
        const hasContent = hasNonEmptyInlineResultContent(body.content)
        message.blocks.set(event.index, { type: 'inline_tool_result', callId: body.tool_use_id, text: '', finalized: hasContent })
        return hasContent ? this.endInlineTool(body) : []
      }
      const previous = message.blocks.get(event.index)
      if (body.type === 'input_json_delta' && typeof body.partial_json === 'string' && previous?.callId !== undefined) {
        // Track the byte length incrementally: measuring the whole growing buffer per delta is O(n²) for large inputs.
        const priorBytes = previous.bytes ?? utf8ByteLength(previous.text)
        if (priorBytes < MAX_TOOL_INPUT_BYTES) {
          previous.text += body.partial_json
          previous.bytes = priorBytes + utf8ByteLength(body.partial_json)
          if (previous.bytes > MAX_TOOL_INPUT_BYTES) {
            previous.text = boundText(previous.text, MAX_TOOL_INPUT_BYTES, { mode: 'head' }).text
            previous.bytes = utf8ByteLength(previous.text)
          }
          this.streamedToolInputs.set(previous.callId, previous.text)
        }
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
      if (isToolUseBlockType(body.type)) {
        output.push(...this.startTool(body))
        if (typeof body.id === 'string') {
          if (isNonEmptyToolInput(body.input)) {
            this.finalizedToolInputs.add(body.id)
            output.push({ kind: 'tool_call_input', callId: body.id, input: serializeToolInput(body.input) })
          } else if (!this.finalizedToolInputs.has(body.id)) {
            const streamed = this.streamedToolInputs.get(body.id)
            if (streamed !== undefined && streamed.trim() !== '') {
              this.finalizedToolInputs.add(body.id)
              output.push({ kind: 'tool_call_input', callId: body.id, input: serializeToolInput(streamed) })
            } else if (body.input !== undefined) {
              output.push({ kind: 'tool_call_input', callId: body.id, input: serializeToolInput(body.input) })
            }
          }
        }
        return
      }
      if (isInlineToolResultBlockType(body.type)) {
        output.push(...this.endInlineTool(body))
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
        // Newer Claude Code / adaptive thinking may finalize a thinking block with empty/omitted
        // `thinking` text (signature-only) after streaming deltas; keep streamed text instead of
        // reporting a false stream mismatch.
        if (body.type === 'thinking' && full === '' && prior.text !== '') {
          if (message !== undefined) message.blocks.set(candidate?.[0] ?? index, { type: 'thinking', text: prior.text, finalized: true })
          return
        }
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
   * or JSON string (a `content_block_start` carries `{}` before the argument deltas): an empty object is never sent as `'{}'`,
   * the complete input arrives later as `tool_call_input`.
   */
  private startTool(body: Record<string, unknown>): DraftBody[] {
    const id = body.id
    if (typeof id !== 'string' || this.announcedTools.has(id)) return []
    this.announcedTools.add(id)
    const raw = body.input
    const hasInput = isNonEmptyToolInput(raw)
    const rawName = typeof body.name === 'string' ? body.name : 'tool'
    const serverName = body.type === 'mcp_tool_use' && typeof body.server_name === 'string' && body.server_name.trim() !== ''
      ? body.server_name.trim()
      : undefined
    const tool = serverName && !rawName.startsWith('mcp__') ? `mcp__${serverName}__${rawName}` : rawName
    const canon = canonicalizeToolStart(tool, hasInput ? parseInputForSemantics(raw) : undefined)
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

  /**
   * Project inline server/MCP tool result blocks (`web_search_tool_result`, `web_fetch_tool_result`,
   * `code_execution_tool_result`, `mcp_tool_result`, etc.) delivered inside `assistant` or `stream_event`
   * frames into `tool_call_ended` (deduplicated per `tool_use_id`).
   */
  private endInlineTool(body: Record<string, unknown>): DraftBody[] {
    const callId = body.tool_use_id
    if (typeof callId !== 'string' || callId === '' || this.endedTools.has(callId)) return []
    this.endedTools.add(callId)
    const isError = body.is_error === true
      || isInlineToolResultErrorItem(body.content)
      || (Array.isArray(body.content) && body.content.some((item) => isInlineToolResultErrorItem(item)))
    const rawContent = body.content
    let rawText: string | undefined
    if (typeof rawContent === 'string') {
      rawText = rawContent
    } else if (Array.isArray(rawContent)) {
      const allTextBlocks = rawContent.length > 0 && rawContent.every((item) => {
        if (typeof item === 'string') return true
        const rec = record(item)
        return rec !== undefined && rec.type === 'text' && typeof rec.text === 'string'
      })
      if (allTextBlocks) {
        rawText = rawContent
          .map((item) => (typeof item === 'string' ? item : String((item as Record<string, unknown>).text)))
          .join('\n')
      } else {
        try { rawText = JSON.stringify(rawContent) } catch { rawText = String(rawContent) }
      }
    } else if (rawContent !== undefined) {
      try { rawText = JSON.stringify(rawContent) } catch { rawText = String(rawContent) }
    }
    const bounded = rawText !== undefined ? boundText(rawText, DEFAULT_TOOL_OUTPUT_MAX_BYTES) : undefined
    return [{
      kind: 'tool_call_ended',
      callId,
      result: isError ? 'failed' : 'ok',
      ...(bounded !== undefined ? { content: [{ type: 'text', text: bounded.text }] } : {}),
    }]
  }

  private text(type: string, text: string, id?: string): DraftBody {
    return { ...(type === 'text' ? { kind: 'text_delta', text } : { kind: 'reasoning', content: { kind: 'text', text } }), ...(id ? { messageId: id } : {}) }
  }
}
