/**
 * Live event-draft sanitizer enforcing `@anywhereai/protocol` `SessionEventDraftSchema` bounds
 * and WebSocket frame ceilings before drafts enter the outbox.
 *
 * Hot-path friendly: returns the original draft object unchanged (zero allocations) when all
 * fields are already within bounds, and clamps oversized fields (notably `app_request.detail`,
 * `app_request.action`, `task_started.description`, `turn_ended.outcome.reason`, `exited.reason`,
 * and huge tool inputs) so a single oversized field can never cause the hub to reject a batch
 * with `E_VALIDATION` and silently drop approvals or tool arguments.
 */
import { boundText, sanitizePgValue, utf8ByteLength, type SessionEventDraft } from '@anywhereai/protocol'

const MAX_ID = 200
const MAX_SHORT_TEXT = 2_000
const MAX_TURN_REASON = 8_000
const MAX_LONG_TEXT_BYTES = 700 * 1024
const MAX_TOOL_OUTPUT_BYTES = 512 * 1024
const MAX_PATH = 4_096

/** Clamp a string to at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
export function clampChars(s: string, maxChars: number): string {
  if (s.length <= maxChars) return s
  if (maxChars <= 1) return s.slice(0, Math.max(0, maxChars))
  let cut = maxChars - 1
  const code = s.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1
  return `${s.slice(0, Math.max(0, cut))}…`
}

function clampBytes(s: string, maxBytes: number): string {
  // Fast path: max UTF-8 expansion per UTF-16 code unit is 3 bytes (surrogate pairs are 4 bytes / 2 units = 2).
  if (s.length * 3 <= maxBytes) return s
  if (utf8ByteLength(s) <= maxBytes) return s
  return boundText(s, maxBytes, { mode: 'head-tail' }).text
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function cleanOptionalId(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length === 0) return undefined
  return v.length <= MAX_ID ? v : v.slice(0, MAX_ID)
}

function cleanRequiredId(v: unknown, fallback: string): string {
  if (typeof v !== 'string' || v.length === 0) return fallback
  return v.length <= MAX_ID ? v : v.slice(0, MAX_ID)
}

/**
 * Return `draft` unchanged when every field is already within schema limits, or a shallowly cloned
 * sanitized draft guaranteed to stay within `SessionEventDraftSchema` scalar/array caps.
 */
export function sanitizeSessionEventDraft(draft: SessionEventDraft): SessionEventDraft {
  const pgClean = sanitizePgValue(draft)
  const raw = pgClean as unknown as Record<string, unknown>
  let copy: Record<string, unknown> | undefined
  const set = (key: string, value: unknown): void => {
    if (copy === undefined) copy = { ...raw }
    if (value === undefined) delete copy[key]
    else copy[key] = value
  }
  const checkChars = (key: string, max: number): void => {
    const v = raw[key]
    if (typeof v === 'string' && v.length > max) set(key, clampChars(v, max))
  }
  const checkOptionalId = (key: string): void => {
    const v = raw[key]
    if (v === undefined) return
    const cleaned = cleanOptionalId(v)
    if (cleaned !== v) set(key, cleaned)
  }
  const checkRequiredId = (key: string, fallback: string): void => {
    const v = raw[key]
    const cleaned = cleanRequiredId(v, fallback)
    if (cleaned !== v) set(key, cleaned)
  }
  const checkBytes = (key: string, maxBytes: number): void => {
    const v = raw[key]
    if (typeof v !== 'string') return
    const bounded = clampBytes(v, maxBytes)
    if (bounded !== v) set(key, bounded)
  }

  // Envelope checks
  checkRequiredId('sessionId', 'session')
  checkOptionalId('spanId')
  if (Array.isArray(raw['agentPath'])) {
    const ap = raw['agentPath'] as unknown[]
    let dirty = ap.length > 32
    if (!dirty) {
      for (let i = 0; i < ap.length; i++) {
        const item = ap[i]
        if (typeof item !== 'string' || item.length === 0 || item.length > MAX_ID) { dirty = true; break }
      }
    }
    if (dirty) {
      set(
        'agentPath',
        ap
          .filter((x): x is string => typeof x === 'string' && x.length > 0)
          .slice(0, 32)
          .map((x) => (x.length <= MAX_ID ? x : x.slice(0, MAX_ID))),
      )
    }
  }
  if (isObj(raw['source'])) {
    const sid = raw['source']['streamId']
    if (sid !== undefined) {
      const cleaned = cleanOptionalId(sid)
      if (cleaned !== sid) {
        const nextSrc = { ...raw['source'] }
        if (cleaned === undefined) delete nextSrc['streamId']
        else nextSrc['streamId'] = cleaned
        set('source', nextSrc)
      }
    }
  }

  switch (draft.kind) {
    case 'app_request': {
      checkRequiredId('requestId', 'req')
      checkChars('type', 200)
      checkChars('action', MAX_SHORT_TEXT)
      checkChars('detail', MAX_SHORT_TEXT)
      checkOptionalId('callId')
      if (Array.isArray(raw['options'])) {
        const opts = raw['options'] as unknown[]
        let dirty = opts.length > 20
        if (!dirty) {
          for (const o of opts) {
            if (!isObj(o) || typeof o['id'] !== 'string' || o['id'].length === 0 || o['id'].length > MAX_ID
              || typeof o['name'] !== 'string' || o['name'].length > 500
              || (typeof o['nativeKind'] === 'string' && o['nativeKind'].length > 100)) {
              dirty = true
              break
            }
          }
        }
        if (dirty) {
          set(
            'options',
            opts.filter(isObj).slice(0, 20).map((o, idx) => ({
              ...o,
              id: cleanRequiredId(o['id'], `opt_${String(idx)}`),
              name: clampChars(typeof o['name'] === 'string' ? o['name'] : String(o['id'] ?? `Option ${String(idx + 1)}`), 500),
              ...(typeof o['nativeKind'] === 'string' ? { nativeKind: clampChars(o['nativeKind'], 100) } : {}),
            })),
          )
        }
      }
      if (Array.isArray(raw['questions'])) {
        const qs = raw['questions'] as unknown[]
        let dirty = qs.length > 50
        if (!dirty) {
          for (const q of qs) {
            if (!isObj(q) || typeof q['id'] !== 'string' || q['id'].length === 0 || q['id'].length > MAX_ID
              || typeof q['text'] !== 'string' || q['text'].length > 10_000
              || (typeof q['header'] === 'string' && q['header'].length > 500)
              || !Array.isArray(q['options']) || q['options'].length > 100) {
              dirty = true
              break
            }
            for (const o of q['options'] as unknown[]) {
              if (!isObj(o) || typeof o['id'] !== 'string' || o['id'].length === 0 || o['id'].length > MAX_ID
                || typeof o['label'] !== 'string' || o['label'].length > MAX_SHORT_TEXT
                || (typeof o['hint'] === 'string' && o['hint'].length > MAX_SHORT_TEXT)) {
                dirty = true
                break
              }
            }
            if (dirty) break
          }
        }
        if (dirty) {
          set(
            'questions',
            qs.filter(isObj).slice(0, 50).map((q, qi) => ({
              ...q,
              id: cleanRequiredId(q['id'], `q${String(qi)}`),
              text: clampChars(typeof q['text'] === 'string' ? q['text'] : '', 10_000),
              ...(typeof q['header'] === 'string' ? { header: clampChars(q['header'], 500) } : {}),
              options: (Array.isArray(q['options']) ? q['options'] : [])
                .filter(isObj)
                .slice(0, 100)
                .map((o, oi) => ({
                  ...o,
                  id: cleanRequiredId(o['id'], `o${String(oi)}`),
                  label: clampChars(typeof o['label'] === 'string' ? o['label'] : '', MAX_SHORT_TEXT),
                  ...(typeof o['hint'] === 'string' ? { hint: clampChars(o['hint'], MAX_SHORT_TEXT) } : {}),
                })),
            })),
          )
        }
      }
      break
    }
    case 'app_resolved':
      checkRequiredId('requestId', 'req')
      checkOptionalId('optionId')
      checkChars('message', 8_000)
      break
    case 'app_answered':
      checkRequiredId('requestId', 'req')
      checkOptionalId('optionId')
      break
    case 'app_request_cancelled':
      checkRequiredId('requestId', 'req')
      break
    case 'tool_call_started':
      checkRequiredId('callId', 'tc')
      checkChars('tool', 200)
      checkChars('server', 200)
      checkChars('toolName', 200)
      checkChars('title', MAX_SHORT_TEXT)
      checkBytes('input', MAX_LONG_TEXT_BYTES)
      if (Array.isArray(raw['locations'])) {
        const locs = raw['locations'] as unknown[]
        let dirty = locs.length > 100
        if (!dirty) {
          for (const l of locs) {
            if (!isObj(l) || typeof l['path'] !== 'string' || l['path'].length > MAX_PATH) { dirty = true; break }
          }
        }
        if (dirty) {
          set(
            'locations',
            locs
              .filter((l): l is Record<string, unknown> => isObj(l) && typeof l['path'] === 'string')
              .slice(0, 100)
              .map((l) => ({ ...l, path: (l['path'] as string).slice(0, MAX_PATH) })),
          )
        }
      }
      break
    case 'tool_call_input':
      checkRequiredId('callId', 'tc')
      checkBytes('input', MAX_LONG_TEXT_BYTES)
      break
    case 'tool_call_input_delta':
      checkRequiredId('callId', 'tc')
      checkBytes('delta', MAX_LONG_TEXT_BYTES)
      break
    case 'tool_call_progress':
      checkRequiredId('callId', 'tc')
      checkBytes('output', MAX_TOOL_OUTPUT_BYTES)
      checkBytes('outputDelta', MAX_TOOL_OUTPUT_BYTES)
      break
    case 'tool_call_ended':
      checkRequiredId('callId', 'tc')
      if (Array.isArray(raw['content'])) {
        const parts = raw['content'] as unknown[]
        let dirty = parts.length > 500
        if (!dirty) {
          for (const p of parts) {
            if (isObj(p) && p['type'] === 'text' && typeof p['text'] === 'string' && p['text'].length * 3 > MAX_TOOL_OUTPUT_BYTES && utf8ByteLength(p['text']) > MAX_TOOL_OUTPUT_BYTES) {
              dirty = true
              break
            }
          }
        }
        if (dirty) {
          set(
            'content',
            parts.slice(0, 500).map((p) =>
              isObj(p) && p['type'] === 'text' && typeof p['text'] === 'string'
                ? { ...p, text: clampBytes(p['text'], MAX_TOOL_OUTPUT_BYTES) }
                : p,
            ),
          )
        }
      }
      if (Array.isArray(raw['diff'])) {
        const diffs = raw['diff'] as unknown[]
        let dirty = diffs.length > 200
        if (!dirty) {
          for (const d of diffs) {
            if (isObj(d) && typeof d['path'] === 'string' && d['path'].length > MAX_PATH) { dirty = true; break }
          }
        }
        if (dirty) {
          set(
            'diff',
            diffs.slice(0, 200).map((d) =>
              isObj(d) && typeof d['path'] === 'string' && d['path'].length > MAX_PATH
                ? { ...d, path: d['path'].slice(0, MAX_PATH) }
                : d,
            ),
          )
        }
      }
      break
    case 'task_started':
      checkRequiredId('taskId', 'task')
      checkChars('nativeType', 100)
      checkChars('description', MAX_SHORT_TEXT)
      checkOptionalId('toolCallId')
      checkOptionalId('childSessionId')
      checkChars('model', 200)
      checkChars('effort', 60)
      checkChars('cwd', MAX_PATH)
      break
    case 'task_updated':
      checkRequiredId('taskId', 'task')
      checkChars('description', MAX_SHORT_TEXT)
      checkChars('error', MAX_SHORT_TEXT)
      checkChars('model', 200)
      checkChars('effort', 60)
      checkChars('cwd', MAX_PATH)
      break
    case 'task_ended':
      checkRequiredId('taskId', 'task')
      checkBytes('summary', MAX_TOOL_OUTPUT_BYTES)
      checkChars('outputFile', MAX_PATH)
      break
    case 'turn_ended': {
      const outcome = raw['outcome']
      if (isObj(outcome) && outcome['kind'] === 'failed' && typeof outcome['reason'] === 'string' && outcome['reason'].length > MAX_TURN_REASON) {
        set('outcome', { ...outcome, reason: clampChars(outcome['reason'], MAX_TURN_REASON) })
      }
      break
    }
    case 'exited':
      checkChars('reason', MAX_SHORT_TEXT)
      break
    case 'notice':
      checkChars('code', 100)
      checkChars('text', MAX_SHORT_TEXT)
      break
    case 'retry':
      checkChars('reason', MAX_SHORT_TEXT)
      break
    case 'compaction_ended':
      checkChars('trigger', 100)
      checkChars('reason', MAX_SHORT_TEXT)
      checkOptionalId('compactionId')
      checkOptionalId('requestId')
      break
    case 'mode_changed': {
      const mid = raw['modeId']
      if (typeof mid === 'string') {
        if (mid.length === 0) set('modeId', undefined)
        else if (mid.length > 120) set('modeId', mid.slice(0, 120))
      }
      checkChars('reason', MAX_SHORT_TEXT)
      break
    }
    case 'command_result': {
      const cmd = raw['command']
      if (typeof cmd !== 'string' || cmd.length === 0) set('command', 'command')
      else if (cmd.length > 200) set('command', cmd.slice(0, 200))
      checkChars('args', 100_000)
      checkBytes('output', MAX_TOOL_OUTPUT_BYTES)
      checkChars('error', MAX_SHORT_TEXT)
      const mid = raw['modeId']
      if (typeof mid === 'string') {
        if (mid.length === 0) set('modeId', undefined)
        else if (mid.length > 120) set('modeId', mid.slice(0, 120))
      }
      break
    }
    case 'text_delta':
      checkBytes('text', MAX_LONG_TEXT_BYTES)
      checkOptionalId('messageId')
      checkChars('phase', 60)
      break
    case 'reasoning':
      checkOptionalId('messageId')
      if (isObj(raw['content']) && raw['content']['kind'] === 'text' && typeof raw['content']['text'] === 'string') {
        const bounded = clampBytes(raw['content']['text'], MAX_LONG_TEXT_BYTES)
        if (bounded !== raw['content']['text']) set('content', { ...raw['content'], text: bounded })
      }
      break
    case 'user_message':
      checkBytes('input', MAX_LONG_TEXT_BYTES)
      checkOptionalId('inputId')
      checkOptionalId('nativeMessageId')
      checkOptionalId('turnId')
      break
    case 'plan':
      if (Array.isArray(raw['entries'])) {
        const entries = raw['entries'] as unknown[]
        let dirty = entries.length > 200
        if (!dirty) {
          for (const e of entries) {
            if (isObj(e) && typeof e['text'] === 'string' && e['text'].length > MAX_SHORT_TEXT) { dirty = true; break }
          }
        }
        if (dirty) {
          set(
            'entries',
            entries.slice(0, 200).map((e) =>
              isObj(e) && typeof e['text'] === 'string' && e['text'].length > MAX_SHORT_TEXT
                ? { ...e, text: clampChars(e['text'], MAX_SHORT_TEXT) }
                : e,
            ),
          )
        }
      }
      break
    case 'model':
      checkChars('model', 200)
      break
    case 'effort':
      checkChars('effort', 60)
      break
    case 'service_tier':
      checkChars('serviceTier', 60)
      break
    default:
      break
  }

  return (copy ?? raw) as unknown as SessionEventDraft
}
