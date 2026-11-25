/**
 * Parse the platform's hub-event injections (agents/src/events.ts `formatWake`) for display.
 *
 * The Chief receives these as an automation `user_message` (origin.kind='automation'):
 *   [Anywhere hub event]
 *   - turn_done: sessionId=ses_… deviceId=dev_… · Delivery … completed (done) · <reply summary>
 *   Check with agent_digest / agent_list if you need more, then decide what to do. If nothing needs action, say so briefly.
 *
 * The text is written for the model, not the owner: the transcript shows one quiet activity row with the event type and
 * the conversation it belongs to ("和「文档整理」的会话"), and keeps the raw payload + instruction expandable.
 * Pure functions only (unit-tested by web/scripts/live-api.mjs).
 */

export interface HubEventItem {
  /** Hub event type, e.g. turn_done / task_done / agent_stuck. */
  type: string
  /** Human-meaningful remainder after the `key=value` tags. */
  text: string
  /** `session`, `sessionId` tag — the conversation the event is about. */
  sessionId?: string
  deviceId?: string
  agent?: string
  taskId?: string
}

export interface ParsedHubEvent {
  /** `[Anywhere hub events xN]` count (1 for a single event). */
  count: number
  items: HubEventItem[]
  /** The model-facing instruction tail; shown only when expanded, never as the row title. */
  hint?: string
}

const HEAD = /^\[Anywhere hub events?(?: x(\d+))?\]\s*/
const TAGS = ['sessionId', 'session', 'deviceId', 'device', 'agent', 'taskId', 'task']

/** `key=value` tags lead each bullet, separated by spaces, then ` · ` and the human text. */
function splitTags(rest: string): { tags: Record<string, string>; text: string } {
  const tags: Record<string, string> = {}
  let cursor = 0
  while (cursor < rest.length) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=([^\s·]+)(?:\s+|$)/.exec(rest.slice(cursor))
    if (match === null || !TAGS.includes(match[1]!)) break
    tags[match[1]!] = match[2]!
    cursor += match[0].length
  }
  const text = rest.slice(cursor).replace(/^\s*·\s*/, '').trim()
  return { tags, text }
}

/**
 * Parse a hub-event injection into displayable items. Returns `undefined` for an ordinary message, so the caller keeps
 * rendering human text as before (only the platform's own batch format takes this path).
 */
export function parseHubEvent(text: string): ParsedHubEvent | undefined {
  const head = HEAD.exec(text)
  if (head === null) return undefined
  const body = text.slice(head[0].length)
  const items: HubEventItem[] = []
  const tail: string[] = []
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trimEnd()
    if (line.startsWith('- ')) {
      const bullet = line.slice(2)
      const colon = bullet.indexOf(': ')
      const type = (colon >= 0 ? bullet.slice(0, colon) : bullet).trim() || 'event'
      const { tags, text: itemText } = splitTags(colon >= 0 ? bullet.slice(colon + 2) : '')
      items.push({
        type: type.slice(0, 120),
        text: itemText.slice(0, 4_000),
        ...(tags['sessionId'] ?? tags['session'] ? { sessionId: tags['sessionId'] ?? tags['session'] } : {}),
        ...(tags['deviceId'] ?? tags['device'] ? { deviceId: tags['deviceId'] ?? tags['device'] } : {}),
        ...(tags['agent'] ? { agent: tags['agent'] } : {}),
        ...(tags['taskId'] ?? tags['task'] ? { taskId: tags['taskId'] ?? tags['task'] } : {}),
      })
    } else if (line.trim() !== '') tail.push(line.trim())
  }
  if (items.length === 0) return undefined
  return { count: head[1] !== undefined ? Number(head[1]) : items.length, items, ...(tail.length > 0 ? { hint: tail.join('\n') } : {}) }
}

/** The conversation a parsed batch refers to (first event that names one). */
export function hubSessionId(parsed: ParsedHubEvent): string | undefined {
  for (const item of parsed.items) if (item.sessionId !== undefined) return item.sessionId
  return undefined
}
