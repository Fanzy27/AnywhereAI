// Hub events -> Chief wake-up messages. The wire shape of /api/v1/chief/events is owned by the hub
// (being built); this module accepts JSON `{id?, type|kind, text|summary?, session?, agent?, device?, task?}`
// and degrades to the raw data string, so a field rename on the hub side never silences a wake-up.
import type { SseMessage } from './sse.ts'

export const EVENT_SOURCE_KIND = 'anywhere-event'
const QUIET_EVENTS = new Set(['ping', 'heartbeat', 'hello', 'ready', 'open'])
const MAX_EVENT_CHARS = 1200

export interface HubEvent {
  id: string | undefined
  type: string
  text: string
}

const pick = (record: Record<string, unknown>, keys: string[]): string | undefined => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number') return String(value)
  }
  return undefined
}

/** `undefined` for keep-alives and empty frames. */
export function parseHubEvent(message: SseMessage): HubEvent | undefined {
  const named = message.event === 'message' ? undefined : message.event
  if (named !== undefined && QUIET_EVENTS.has(named)) return undefined
  const raw = message.data.trim()
  if (raw === '') return undefined
  let record: Record<string, unknown> | undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) record = parsed as Record<string, unknown>
  } catch { /* plain text data */ }
  if (record === undefined) return { id: message.id, type: named ?? 'event', text: clip(raw) }
  const type = pick(record, ['type', 'kind', 'event']) ?? named ?? 'event'
  if (QUIET_EVENTS.has(type)) return undefined
  const body = pick(record, ['text', 'summary', 'message', 'reply_summary'])
  const tags = ['session', 'session_id', 'agent', 'device', 'task'].map((key) => {
    const value = pick(record as Record<string, unknown>, [key])
    return value === undefined ? undefined : `${key.replace('_id', '')}=${value}`
  }).filter((tag): tag is string => tag !== undefined)
  const text = [tags.join(' '), body].filter((part) => part !== undefined && part !== '').join(' · ')
  return { id: message.id ?? pick(record, ['id', 'event_id']), type, text: clip(text === '' ? raw : text) }
}

const clip = (text: string): string => (text.length > MAX_EVENT_CHARS ? `${text.slice(0, MAX_EVENT_CHARS)} ... [clipped]` : text)

/** One model-facing message for a batch of events (ds-bot style: merge unread, do not spam turns). */
export function formatWake(events: HubEvent[]): string {
  const head = events.length === 1 ? '[Anywhere hub event]' : `[Anywhere hub events x${events.length}]`
  const lines = events.map((event) => `- ${event.type}: ${event.text}`)
  return `${head}\n${lines.join('\n')}\nCheck with agent_digest / agent_list if you need more, then decide what to do. If nothing needs action, say so briefly.`
}

/** Batches events inside a short window, dedupes by id, and hands one message to `deliver`. */
export class WakeQueue {
  private readonly windowMs: number
  private readonly deliver: (text: string, events: HubEvent[]) => void
  private pending: HubEvent[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly seen: string[] = []
  private readonly seenSet = new Set<string>()

  constructor(windowMs: number, deliver: (text: string, events: HubEvent[]) => void) {
    this.windowMs = windowMs
    this.deliver = deliver
  }

  add(event: HubEvent): boolean {
    if (event.id !== undefined) {
      if (this.seenSet.has(event.id)) return false
      this.seenSet.add(event.id)
      this.seen.push(event.id)
      if (this.seen.length > 512) this.seenSet.delete(this.seen.shift() as string)
    }
    this.pending.push(event)
    this.timer ??= setTimeout(() => this.flush(), this.windowMs)
    return true
  }

  flush(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    const events = this.pending
    this.pending = []
    if (events.length > 0) this.deliver(formatWake(events), events)
  }

  dispose(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.pending = []
  }
}
