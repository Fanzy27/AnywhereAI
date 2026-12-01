// Hub events -> Chief wake-up messages. The wire shape of /api/v1/chief/events is owned by the hub
// (being built); this module accepts JSON `{id?, type|kind, text|summary?, session?, agent?, device?, task?}`
// Unknown shapes remain observable, but only explicit routed dispatch receipts
// may start a model turn. Ordinary events merely maintain Core's digest/board.
import type { SseMessage } from './sse.ts'

export const EVENT_SOURCE_KIND = 'anywhere-event'
const QUIET_EVENTS = new Set(['ping', 'heartbeat', 'hello', 'ready', 'open'])
const MAX_EVENT_CHARS = 1200

export interface HubEvent {
  id: string | undefined
  type: string
  text: string
  sessionId?: string | undefined
  receipt?: boolean
  replyTo?: string
  recipientSessionId?: string
  requestId?: string
  deliveryId?: string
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
  const tags = ['session', 'session_id', 'sessionId', 'agent', 'device', 'deviceId', 'task', 'taskId'].map((key) => {
    const value = pick(record as Record<string, unknown>, [key])
    return value === undefined ? undefined : `${key.replace('_id', '')}=${value}`
  }).filter((tag): tag is string => tag !== undefined)
  const details=record['details'] && typeof record['details']==='object' ? record['details'] as Record<string,unknown> : {}
  const reply=pick(record,['replySummary','reply_summary'])
  const text = [tags.join(' '), body,reply].filter((part) => part !== undefined && part !== '').join(' · ')
  return { id: message.id ?? pick(record, ['id', 'event_id']), type, text: clip(text === '' ? raw : text), sessionId: pick(record, ['sessionId', 'session', 'session_id']), ...(details['receipt']===true?{receipt:true}:{}), ...(typeof details['replyTo']==='string'?{replyTo:details['replyTo']}:{}), ...(typeof details['recipientSessionId']==='string'?{recipientSessionId:details['recipientSessionId']}:{}), ...(pick(details,['requestId']) ? {requestId:pick(details,['requestId'])!} : {}), ...(pick(details,['intentId']) ? {deliveryId:pick(details,['intentId'])!} : {}) }
}

/** Positive routing is required: ambiguous deliveries never choose a Chief. */
export function isChiefDelivery(event: HubEvent, ownSessionIds: readonly string[]): boolean {
  return event.type === 'turn_done' && event.receipt === true && event.replyTo === 'chief' &&
    event.requestId !== undefined && event.recipientSessionId !== undefined && ownSessionIds.includes(event.recipientSessionId) &&
    event.sessionId !== undefined && !ownSessionIds.includes(event.sessionId)
}

const clip = (text: string): string => (text.length > MAX_EVENT_CHARS ? `${text.slice(0, MAX_EVENT_CHARS)} ... [clipped]` : text)

/** One model-facing message for a batch of events (ds-bot style: merge unread, do not spam turns). */
export function formatWake(events: HubEvent[]): string {
  const head = events.length === 1 ? '[Anywhere hub event]' : `[Anywhere hub events x${events.length}]`
  const lines = events.map((event) => `- ${event.type}: ${event.text}`)
  return `${head}\n${lines.join('\n')}\nCheck with session_list / agent_list if you need more, then decide what to do. If nothing needs action, say so briefly.`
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
    // A recovered receipt can have a new feed id while retaining the logical
    // request id. Deduplicate delivery identity, not transport identity.
    const key = event.receipt && event.requestId && event.recipientSessionId
      ? JSON.stringify(['receipt',event.deliveryId ?? event.requestId,event.recipientSessionId,event.sessionId])
      : event.id === undefined ? undefined : JSON.stringify(['event',event.id])
    if (key !== undefined) {
      if (this.seenSet.has(key)) return false
      this.seenSet.add(key)
      this.seen.push(key)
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
