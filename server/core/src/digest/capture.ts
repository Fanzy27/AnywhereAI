/**
 * Fold one turn's root-agent events into the facts a digest entry needs (super-agent-tools §3.3). Own work. Pure (no I/O): `TurnFold`.
 *  - query    = the first root `user_message` of the turn (fallback: `turn_started.input`)
 *  - reply    = the LAST assistant text block of the root agent, and only if it came after the last root tool call (text before a tool call is narration);
 *               phase `commentary` blocks (Codex) never win over a non-commentary block; intermediate blocks are never kept
 *  - tools    = counts per tool name; files = distinct paths of root edit tools (cap 20 stored, total counted)
 *  - sub-agent (agentPath non-empty) events are ignored entirely: sub-agent turns are not part of the root digest
 */
import { LIMITS, nativeQuestionReply } from '@anywhereai/protocol'
import { headTail } from './summarize.ts'

export interface TurnEvent { seq: number; kind: string; payload: Record<string, unknown>; agentPath: string[]; receivedAt: number }

/** Keeps a text's first `HEAD` chars, last `TAIL` chars and total length: enough to build "first 3000 + last 800" without holding a huge reply. */
class TextCollector {
  len = 0
  private head = ''
  private tail = ''
  static readonly HEAD = LIMITS.digest.replyText
  static readonly TAIL = 3_200
  add(s: string): void {
    this.len += s.length
    if (this.head.length < TextCollector.HEAD) this.head += s.slice(0, TextCollector.HEAD - this.head.length)
    this.tail = (this.tail + s).slice(-TextCollector.TAIL)
  }
  /** The text capped at `max` characters (first 75% + `…` + last part when longer). */
  value(max: number): { text: string; truncated: boolean } {
    if (this.len <= TextCollector.HEAD) return headTail(this.head, max)
    const keepTail = Math.min(TextCollector.TAIL, Math.floor((max - 1) * 0.2))
    const keepHead = max - 1 - keepTail
    return { text: this.head.slice(0, keepHead) + '…' + this.tail.slice(this.tail.length - keepTail), truncated: true }
  }
}

interface Block { id: string | undefined; phase: string | undefined; text: TextCollector; toolsBefore: number }

export interface TurnFacts {
  queryText: string
  queryOrigin: string
  /** True iff this turn contained a root `user_message` (excluding `nativeQuestionReply`) or a `turn_started.input`. */
  hasUserQuery: boolean
  startedAt: number | undefined
  endedAt: number | undefined
  reply: { text: string; len: number; truncated: boolean } | null
  outcome: 'done' | 'stopped' | 'failed' | 'interrupted' | 'waiting_user'
  /** Optional concise error detail carried by `turn_ended.outcome` when `outcome === 'failed'`. */
  outcomeDetail: string | undefined
  toolsUsed: Record<string, number>
  files: { paths: string[]; total: number }
  /** the window held at least one root event that is part of a turn (not just a bare `turn_ended`) */
  hasContent: boolean
  explicitTurn: number | undefined
  turnRef: { fromSeq: number | undefined; toSeq: number | undefined; engineTurnId: string | undefined }
}

export function originLabel(o: unknown): string {
  const origin = (o ?? {}) as { kind?: string; source?: string }
  if (origin.kind === 'automation') return origin.source === 'chief' ? 'chief' : origin.source ? `automation:${origin.source.slice(0, 80)}` : 'automation'
  if (origin.kind === 'notification') return 'notification'
  return 'you'
}

const EDIT_INPUT_PATH_KEYS = ['path', 'Path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'filename', 'file'] as const

function extractEditPathsFromToolInput(raw: unknown): string[] {
  let obj: Record<string, unknown> | undefined
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('{') || trimmed.length > 65_536) return []
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>
    } catch {
      return []
    }
  }
  if (!obj) return []
  const out: string[] = []
  for (const key of EDIT_INPUT_PATH_KEYS) {
    const v = obj[key]
    if (typeof v === 'string') {
      const s = v.trim()
      if (s !== '' && s.length <= 4_096 && !out.includes(s)) out.push(s)
    }
  }
  return out
}

export class TurnFold {
  private query: string | undefined
  private queryFromTurnStarted: string | undefined
  private origin = 'you'
  private startedAt: number | undefined
  private cur: Block | undefined
  private lastFinalish: Block | undefined
  private lastAny: Block | undefined
  private toolCount = 0
  private tools: Record<string, number> = {}
  private editCallIds = new Set<string>()
  private files = new Set<string>()
  private content = false
  private end: TurnEvent | undefined
  private released = false
  private firstSeq: number | undefined
  private lastSeq: number | undefined
  private lastReceivedAt: number | undefined

  feed(e: TurnEvent): void {
    if (e.agentPath.length > 0) return
    const p = e.payload
    this.firstSeq ??= e.seq
    this.lastSeq = e.seq
    this.lastReceivedAt = e.receivedAt
    switch (e.kind) {
      case 'user_message': {
        const rawInput = typeof p['input'] === 'string'
          ? p['input'].replace(/^\s*\[Anywhere Pre-Turn Context\]\r?\n[\s\S]*?\r?\n\[\/Anywhere Pre-Turn Context\](?:\r?\n)*/g, '')
          : undefined
        if (rawInput !== undefined && nativeQuestionReply(rawInput)) break
        this.content = true; this.closeBlock()
        if (this.query === undefined && rawInput !== undefined) { this.query = rawInput; this.origin = originLabel(p['origin']) }
        break
      }
      case 'turn_started': {
        this.content = true; this.closeBlock()
        this.startedAt ??= e.receivedAt
        if (typeof p['input'] === 'string' && this.queryFromTurnStarted === undefined) this.queryFromTurnStarted = p['input']
        if (this.query === undefined && p['trigger'] === 'task_notification') this.origin = 'notification'
        break
      }
      case 'turn_yielded': {
        this.content = true; this.closeBlock()
        break
      }
      case 'text_delta': {
        this.content = true
        const id = typeof p['messageId'] === 'string' ? p['messageId'] : undefined
        const phase = typeof p['phase'] === 'string' ? p['phase'] : undefined
        if (!this.cur || this.cur.id !== id) { this.closeBlock(); this.cur = { id, phase, text: new TextCollector(), toolsBefore: 0 } }
        this.cur.text.add(String(p['text'] ?? ''))
        break
      }
      case 'message': {
        if (p['role'] !== 'agent') { if (p['role'] === 'user') this.content = true; break }
        this.content = true; this.closeBlock()
        const b: Block = { id: typeof p['id'] === 'string' ? p['id'] : undefined, phase: undefined, text: new TextCollector(), toolsBefore: 0 }
        b.text.add(String(p['text'] ?? ''))
        this.cur = b; this.closeBlock()
        break
      }
      case 'text_end': this.closeBlock(); break
      case 'tool_call_started': {
        this.content = true
        // a message with an id keeps accumulating across tool calls only if more deltas with that id arrive; the text so far is narration
        this.closeBlock()
        this.toolCount++
        const name = String(p['toolName'] ?? p['tool'] ?? 'tool').slice(0, 100)
        this.tools[name] = (this.tools[name] ?? 0) + 1
        const callId = typeof p['callId'] === 'string' && p['callId'] !== '' ? p['callId'] : undefined
        if (p['toolKind'] === 'edit') {
          if (callId && this.editCallIds.size < 1_000) this.editCallIds.add(callId)
          if (Array.isArray(p['locations'])) {
            for (const l of p['locations'] as { path?: unknown }[]) if (typeof l?.path === 'string' && l.path.trim() !== '' && this.files.size < 1_000) this.files.add(l.path)
          }
          for (const path of extractEditPathsFromToolInput(p['input'])) {
            if (this.files.size < 1_000) this.files.add(path)
          }
        }
        break
      }
      case 'tool_call_input': {
        const callId = typeof p['callId'] === 'string' ? p['callId'] : ''
        if (callId && this.editCallIds.has(callId)) {
          for (const path of extractEditPathsFromToolInput(p['input'])) {
            if (this.files.size < 1_000) this.files.add(path)
          }
        }
        break
      }
      case 'tool_call_ended': {
        if (Array.isArray(p['diff'])) {
          for (const d of p['diff'] as { path?: unknown }[]) {
            if (typeof d?.path === 'string' && d.path.trim() !== '' && this.files.size < 1_000) this.files.add(d.path)
          }
        }
        break
      }
      case 'doc_written': {
        if (typeof p['path'] === 'string' && p['path'].trim() !== '' && this.files.size < 1_000) {
          this.content = true
          this.files.add(p['path'])
        }
        break
      }
      case 'released': this.released = true; break
      case 'turn_ended': this.closeBlock(); this.end = e; break
      default: break
    }
  }

  private closeBlock(): void {
    const b = this.cur
    if (!b) return
    this.cur = undefined
    if (b.text.len === 0) return
    b.toolsBefore = this.toolCount
    this.lastAny = b
    if (b.phase !== 'commentary') this.lastFinalish = b
  }

  result(maxReply = LIMITS.digest.replyText, opts?: { allowUnclosed?: boolean }): TurnFacts | undefined {
    if (!this.end && opts?.allowUnclosed !== true) return undefined
    this.closeBlock()
    const best = this.lastFinalish ?? this.lastAny
    // text that precedes the turn's last tool call is narration, not a reply
    const reply = best && best.toolsBefore === this.toolCount ? best : undefined
    const out = this.end?.payload['outcome'] as { kind?: string; failure?: unknown; reason?: unknown; message?: unknown } | undefined
    const outcome: TurnFacts['outcome'] = out?.kind === 'aborted' ? (this.released ? 'interrupted' : 'stopped') : out?.kind === 'failed' ? 'failed' : 'done'
    let outcomeDetail: string | undefined
    if (outcome === 'failed' && out) {
      const reason = typeof out.reason === 'string' && out.reason.trim() !== '' ? out.reason.trim() : undefined
      const message = typeof out.message === 'string' && out.message.trim() !== '' ? out.message.trim() : undefined
      const failure = typeof out.failure === 'string' && out.failure.trim() !== '' ? out.failure.trim() : undefined
      const parts = [failure, reason ?? message].filter((x, i, arr): x is string => Boolean(x) && arr.indexOf(x) === i)
      if (parts.length > 0) outcomeDetail = parts.join(': ').slice(0, 240)
    }
    const v = reply?.text.value(maxReply)
    const paths = [...this.files]
    return {
      queryText: this.query ?? this.queryFromTurnStarted ?? '',
      queryOrigin: this.origin,
      hasUserQuery: this.query !== undefined || this.queryFromTurnStarted !== undefined,
      startedAt: this.startedAt,
      endedAt: this.end?.receivedAt ?? this.lastReceivedAt,
      reply: reply && v ? { text: v.text, len: reply.text.len, truncated: v.truncated } : null,
      outcome,
      outcomeDetail,
      toolsUsed: this.tools,
      files: { paths: paths.slice(0, 20), total: paths.length },
      hasContent: this.content,
      explicitTurn: typeof this.end?.payload['turn'] === 'number' ? (this.end.payload['turn'] as number) : undefined,
      turnRef: {
        fromSeq: this.firstSeq,
        toSeq: this.end?.seq ?? this.lastSeq,
        engineTurnId: typeof this.end?.payload['inputId'] === 'string' ? (this.end.payload['inputId'] as string) : undefined,
      },
    }
  }
}
