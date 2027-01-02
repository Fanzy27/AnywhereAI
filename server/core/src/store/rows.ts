/** Row <-> protocol object mapping for sessions and events. Own work. */
import {
  cleanSessionTitle,
  DEFAULT_SESSION_TITLE_MAX_WIDTH,
  deriveSessionTitle,
  isUntitledPlaceholder,
  type DeriveSessionTitleOptions,
  type SessionEvent,
  type SessionEventDraft,
  type SessionMeta,
  type SessionState,
  type EventSource,
  type AgentModeDecl,
  type SlashCommandDecl,
  type WorkingMode,
  type BackgroundTaskSummary,
} from '@anywhereai/protocol'

export type TitleSource = 'default' | 'auto' | 'user' | 'engine'

const SILENT_NO_REPLY_RE = /^\[(?:NO_REPLY|PASS)\](?:[^\s\p{P}\p{S}]?[\s\p{P}\p{S}]*)$/iu
const SILENT_NO_REPLY_TOKENS = ['[NO_REPLY]', '[PASS]'] as const
const SILENT_DEGENERATE_MAX_CHARS = 320
const SILENT_FENCE_LANGS = ['text', 'txt', 'plain', 'plaintext', 'md', 'markdown', 'log', 'thought', 'thinking'] as const
const SILENT_SEP_RE = /[\s.:–—\-*_>]+|```(?:(?:text|txt|plain|plaintext|md|markdown|log|thought|thinking)(?=\s|$)|(?=\s|$))|`+/iy
const SILENT_TOKEN_AT_RE = /`?\[(?:NO_REPLY|PASS)\]`?/iy
const SILENT_CONTROL_WORDS = [
  'advance', 'continue', 'silent', 'silence', 'noop', 'no_op', 'suppress', 'suppressed', 'eos', 'eot',
] as const
const SILENT_CONTROL_WORD_RE = new RegExp(`(?:${SILENT_CONTROL_WORDS.join('|')})(?![a-z0-9_-])`, 'iy')
const SILENT_THOUGHT_CLAUSE_RE = /(?:(?:inside|internal)\s+thought|thought|thinking|internal|meta)\s*(?:[:–—\-]+\s*|\s+)(?:(?:must|should|will|need\s+to)\s+)?(?:(?:emit|output|return|respond|reply|send|print)\s+(?:strictly|only|just|exact(?:ly)?)|(?:strictly|only|just)\s+(?:emit|output|return|respond|reply|send|print))\s+[`"']*\[?(?:N[O0]_REPLY|PASS)\]?(?![a-z0-9_])[`"']*[.!?]*/iy
const SILENT_THOUGHT_SILENT_CLAUSE_RE = /(?:inside|internal)\s+thought\s*(?:[:–—\-]+\s*|\s+)(?:(?:stay\s+)?silent|no\s+reply(?:\s+needed)?|nothing\s+to\s+(?:reply|report|say)|suppress(?:ed)?|skip(?:ped)?)(?![a-z0-9_-])[.!?]*/iy
const OPEN_THOUGHT_ALLOWED_CHARS_RE = /^[a-z0-9_\s:–—\-`"'[\].!?]+$/i
const OPEN_THOUGHT_VERBS = ['emit', 'output', 'return', 'respond', 'reply', 'send', 'print'] as const
const OPEN_THOUGHT_ADVS = ['strictly', 'only', 'just', 'exact', 'exactly'] as const
const OPEN_THOUGHT_PRE_ADVS = ['strictly', 'only', 'just'] as const
const OPEN_THOUGHT_MARKERS = ['[no_reply]', '[n0_reply]', '[pass]', 'no_reply', 'n0_reply', 'pass'] as const
const OPEN_THOUGHT_SILENT_SEQUENCES: readonly (readonly (readonly string[])[])[] = [
  [['stay'], ['silent']],
  [['silent']],
  [['no'], ['reply'], ['needed']],
  [['nothing'], ['to'], ['reply', 'report', 'say']],
  [['suppress', 'suppressed', 'skip', 'skipped']],
]
const PUNCT_ONLY_PREVIEW_RE = /^[\s\[\](){}<>`_#*~|/:;,.!?'"\\\-–—…·•「」『』【】《》〈〉（）［］｛｝、。，！？：；\u200b-\u200d\ufeff]+$/u

function stripOuterBackticks(s: string): string {
  const t = s.trim()
  let start = 0
  let end = t.length
  while (start < end && t.charCodeAt(start) === 96) start++
  while (end > start && t.charCodeAt(end - 1) === 96) end--
  return start === 0 && end === t.length ? t : t.slice(start, end).trim()
}

function trimTrailingSilentMarks(s: string): string {
  let end = s.length
  while (end > 0) {
    const ch = s.charCodeAt(end - 1)
    if (ch === 96 || ch === 42 || ch === 95) end-- // ` * _
    else break
  }
  return end === s.length ? s : s.slice(0, end)
}

function matchWordSlot(tokens: readonly string[], idx: number, choices: readonly string[]): boolean {
  const w = tokens[idx]
  if (!w) return false
  return idx === tokens.length - 1 ? choices.some((c) => c.startsWith(w)) : choices.includes(w)
}

function matchesSequencePrefix(tokens: readonly string[], start: number, seq: readonly (readonly string[])[]): boolean {
  const remLen = tokens.length - start
  if (remLen <= 0 || remLen > seq.length) return false
  for (let i = 0; i < remLen; i++) {
    if (!matchWordSlot(tokens, start + i, seq[i]!)) return false
  }
  return true
}

/** True when `rem` is an in-flight streaming prefix of an explicit degenerate internal-thought silent clause. */
function isOpenThoughtPrefix(rem: string): boolean {
  if (!rem || rem.length > 120 || !OPEN_THOUGHT_ALLOWED_CHARS_RE.test(rem)) return false
  const tokens = rem
    .toLowerCase()
    .replace(/[:–—\-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^[`"']+/, '').replace(/[`"'.!?]+$/, ''))
    .filter(Boolean)
  if (tokens.length === 0) return true

  let pos = 0
  let hasInsideThought = false
  if (matchWordSlot(tokens, pos, ['inside', 'internal'])) {
    if (pos === tokens.length - 1) return true
    const lead = tokens[pos]!
    pos += 1
    if (matchWordSlot(tokens, pos, ['thought'])) {
      hasInsideThought = true
      if (pos === tokens.length - 1) return true
      pos += 1
    } else if (lead === 'inside') {
      return false
    }
  } else if (matchWordSlot(tokens, pos, ['thought', 'thinking', 'meta'])) {
    if (pos === tokens.length - 1) return true
    pos += 1
  } else {
    return false
  }

  if (hasInsideThought && OPEN_THOUGHT_SILENT_SEQUENCES.some((seq) => matchesSequencePrefix(tokens, pos, seq))) {
    return true
  }

  if (matchWordSlot(tokens, pos, ['must', 'should', 'will'])) {
    if (pos === tokens.length - 1) return true
    pos += 1
  } else if (matchWordSlot(tokens, pos, ['need'])) {
    if (pos === tokens.length - 1) return true
    pos += 1
    if (!matchWordSlot(tokens, pos, ['to'])) return false
    if (pos === tokens.length - 1) return true
    pos += 1
  }

  return (
    matchesSequencePrefix(tokens, pos, [OPEN_THOUGHT_VERBS, OPEN_THOUGHT_ADVS, OPEN_THOUGHT_MARKERS])
    || matchesSequencePrefix(tokens, pos, [OPEN_THOUGHT_PRE_ADVS, OPEN_THOUGHT_VERBS, OPEN_THOUGHT_MARKERS])
  )
}

function matchAt(re: RegExp, s: string, pos: number): RegExpExecArray | null {
  re.lastIndex = pos
  return re.exec(s)
}

function consumeSilentSeps(s: string, pos: number, inFence: boolean): { next: number; inFence: boolean } {
  let next = pos
  let fence = inFence
  while (next < s.length) {
    const m = matchAt(SILENT_SEP_RE, s, next)
    if (!m || m[0].length === 0) break
    if (m[0].startsWith('```')) fence = !fence
    next += m[0].length
  }
  return { next, inFence: fence }
}

/**
 * Matches degenerate multi-token `[NO_REPLY]` / `[PASS]` outputs where a model repeats silent markers
 * or leaks short control/internal-thought residue (e.g. `[NO_REPLY]advance [NO_REPLY]` + `Inside thought – emit strictly [NO_REPLY].` + `[NO_REPLY]`).
 * Strictly requires opening & closing silent markers (`markerCount >= 2`) unless `allowOpenPrefix` is set for mid-stream preview filtering,
 * and rejects any unrecognized prose/business content or code blocks so real replies are never swallowed.
 */
function isDegenerateSilentNoReply(raw: string, allowOpenPrefix = false): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > SILENT_DEGENERATE_MAX_CHARS) return false
  const lead = consumeSilentSeps(trimmed, 0, false)
  let pos = lead.next
  let inFence = lead.inFence
  const firstTok = matchAt(SILENT_TOKEN_AT_RE, trimmed, pos)
  if (!firstTok) return false
  pos += firstTok[0].length

  let markerCount = 1
  let lastWasMarker = true
  let hasThoughtClause = false
  let hasSpacedCtrl = false
  let ctrlRun = 0
  while (pos < trimmed.length) {
    const sepStart = pos
    const sep = consumeSilentSeps(trimmed, pos, inFence)
    pos = sep.next
    inFence = sep.inFence
    if (pos >= trimmed.length) break

    const tok = matchAt(SILENT_TOKEN_AT_RE, trimmed, pos)
    if (tok) {
      pos += tok[0].length
      markerCount += 1
      lastWasMarker = true
      ctrlRun = 0
      continue
    }
    const thoughtEmit = matchAt(SILENT_THOUGHT_CLAUSE_RE, trimmed, pos)
    if (thoughtEmit) {
      pos += thoughtEmit[0].length
      lastWasMarker = false
      hasThoughtClause = true
      ctrlRun = 0
      continue
    }
    const thoughtSilent = matchAt(SILENT_THOUGHT_SILENT_CLAUSE_RE, trimmed, pos)
    if (thoughtSilent) {
      pos += thoughtSilent[0].length
      lastWasMarker = false
      hasThoughtClause = true
      ctrlRun = 0
      continue
    }
    if (allowOpenPrefix) {
      const rem = trimTrailingSilentMarks(trimmed.slice(pos)).trim()
      if (rem === '') return !hasSpacedCtrl || hasThoughtClause
      if (isOpenThoughtPrefix(rem)) return true
      if (
        (!hasSpacedCtrl || hasThoughtClause)
        && trimmed.slice(0, pos).endsWith('```')
        && /^[a-z]+$/i.test(rem)
        && SILENT_FENCE_LANGS.some((l) => l.startsWith(rem.toLowerCase()))
      ) {
        return true
      }
    }
    if (!inFence && ctrlRun < 1) {
      const ctrl = matchAt(SILENT_CONTROL_WORD_RE, trimmed, pos)
      if (ctrl) {
        const gluedToMarker = lastWasMarker && pos === sepStart
        if (!gluedToMarker) hasSpacedCtrl = true
        pos += ctrl[0].length
        lastWasMarker = false
        ctrlRun += 1
        continue
      }
    }
    if (lastWasMarker && !allowOpenPrefix && pos === sepStart) {
      const tail = trimTrailingSilentMarks(trimmed.slice(pos).trimEnd()).trimEnd()
      if (/^[^\s\p{P}\p{S}][\s\p{P}\p{S}]*$/u.test(tail)) {
        pos = trimmed.length
        break
      }
    }
    if (allowOpenPrefix) {
      const rem = trimTrailingSilentMarks(trimmed.slice(pos)).trim()
      const upperRem = rem.toUpperCase()
      if ((!hasSpacedCtrl || hasThoughtClause) && SILENT_NO_REPLY_TOKENS.some((t) => t.startsWith(upperRem))) return true
      if (
        !inFence
        && ctrlRun < 1
        && lastWasMarker
        && pos === sepStart
        && /^[a-z_]+$/i.test(rem)
        && SILENT_CONTROL_WORDS.some((w) => w.startsWith(rem.toLowerCase()))
      ) {
        return true
      }
    }
    return false
  }

  if (allowOpenPrefix) return !hasSpacedCtrl || hasThoughtClause
  return markerCount >= 2 && lastWasMarker && (!hasSpacedCtrl || hasThoughtClause)
}

function isAsciiFenceLangChar(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 45
}

function isAsciiWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11
}

function stripSilentWrapper(s: string): string {
  const t = s.trim()
  let pos = 0
  const len = t.length
  while (pos < len) {
    const ch = t.charCodeAt(pos)
    if (ch === 96 && pos + 2 < len && t.charCodeAt(pos + 1) === 96 && t.charCodeAt(pos + 2) === 96) {
      let btEnd = pos + 3
      while (btEnd < len && t.charCodeAt(btEnd) === 96) btEnd++
      let j = btEnd
      while (j < len && isAsciiFenceLangChar(t.charCodeAt(j))) j++
      if (j === len) {
        if (j === btEnd) {
          pos = len
          break
        }
        const lang = t.slice(btEnd, j).toLowerCase()
        if (SILENT_FENCE_LANGS.some((l) => l.startsWith(lang))) {
          pos = len
          break
        }
        pos = btEnd
        continue
      }
      if (isAsciiWs(t.charCodeAt(j)) || /\s/.test(t[j]!)) {
        while (j < len && (isAsciiWs(t.charCodeAt(j)) || /\s/.test(t[j]!))) j++
        pos = j
        continue
      }
      pos = btEnd
      continue
    }
    if (ch === 96 || ch === 42 || ch === 62 || ch === 35 || ch === 95 || ch === 45) { // ` * > # _ -
      pos++
      continue
    }
    break
  }
  while (pos < len && (isAsciiWs(t.charCodeAt(pos)) || /\s/.test(t[pos]!))) pos++
  let end = len
  while (end > pos) {
    const ch = t.charCodeAt(end - 1)
    if (ch === 96 || ch === 42 || ch === 95) end-- // ` * _
    else break
  }
  return t.slice(pos, end).trim()
}

/** True when assistant text is an intentional silent-absorption marker (`[NO_REPLY]` / `[PASS]`, tolerating a 1-char/punctuation EOS artifact or degenerate bookended silent-token/thought-leak residue). */
export function isSilentNoReplyText(s: string): boolean {
  if (typeof s !== 'string') return false
  const clean = stripOuterBackticks(s)
  if (SILENT_NO_REPLY_RE.test(clean)) return true
  return isDegenerateSilentNoReply(s, false)
}

/**
 * True when a streamed assistant prefix could still complete into `[NO_REPLY]` or `[PASS]`
 * (e.g. ``"`"``, `"["`, `"[N"`, `"[NO"`, `"[NO_REPLY"`, `"[PA"`, `"[PASS"`, `"**["`).
 */
export function isSilentNoReplyPrefix(s: string): boolean {
  if (typeof s !== 'string') return false
  const raw = s.trim()
  if (raw === '') return false
  if (/^`+$/.test(raw)) return true
  const clean = stripSilentWrapper(raw)
  if (clean === '') return true
  const upper = clean.toUpperCase()
  return SILENT_NO_REPLY_TOKENS.some((tok) => tok.startsWith(upper))
}

/** True when a session preview string is a silent marker, truncated streaming prefix of one (`[`, `[NO`, `**[NO_REPLY]**`), degenerate silent residue, or bare punctuation/markdown. */
export function isSilentPreviewArtifact(s: string): boolean {
  if (typeof s !== 'string') return false
  const raw = s.trim()
  if (raw === '') return false
  if (isSilentNoReplyText(raw) || isSilentNoReplyPrefix(raw) || PUNCT_ONLY_PREVIEW_RE.test(raw)) return true
  if (isDegenerateSilentNoReply(raw, true)) return true
  const unwrapped = stripSilentWrapper(raw)
  return unwrapped === '' || isSilentNoReplyText(unwrapped)
}

export interface SessionRow {
  id: string; agent_id: string; device_id: string | null; title: string; cwd: string | null; engine_ref: string | null
  title_source?: TitleSource; model?: string | null; effort?: string | null
  no_project?: boolean; permission_mode?: 'read'|'write'|'full'; state: SessionState; started_by: 'you' | 'chief' | 'device'; writes: boolean; task_id: string | null; queued_count: number
  privacy: 'normal' | 'private' | 'sensitive'; kind: 'normal' | 'ask-fork'; parent_session_id: string | null
  /** An EXTRA conversation of a single-session Bot (monitor worker round); never its permanent one. */
  worker?: boolean
  turn_count: number; turn_active: boolean; last_seq: number; reset_seq: number; timeline_rev?: number | null; pending_rewind_context?: string | null; last_source: EventSource | null
  pending_requests: string[]; queue: unknown[]; queue_revision: number; created_at: number; last_at: number; last_read_at?: number; last_unread_at?: number
  /** Subquery column: latest turn_ended reason (not a real sessions column). */
  last_turn_reason?: string | null
  /** Collapsed last visible message preview (only stored/exposed when privacy === 'normal'). */
  last_preview?: string | null
  plan_mode?: boolean | null
  mode_id?: string | null
  available_modes?: AgentModeDecl[] | null
  commands?: SlashCommandDecl[] | null
  project_id?: string | null
  project_pin?: 'auto' | 'manual' | 'detached'
  working_mode?: WorkingMode | null
  background_tasks?: BackgroundTaskSummary[] | null
  bot_id?: string | null
  execution_mode?: 'server' | 'local' | null
  executor_kind?: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp' | 'custom' | null
  rebound_at?: number | null
  rebound_switch_id?: string | null
  last_human_turn_at?: number | null
  human_lease_until?: number | null
  human_presence_mode?: 'observer' | 'active' | null
  last_human_stopped_at?: number | null
  git_common_dir?: string | null
}

export function rowToMeta(r: SessionRow): SessionMeta {
  const m: SessionMeta = {
    id: r.id, agentId: r.agent_id, deviceId: r.device_id, title: r.title, state: r.state, startedBy: r.started_by, writes: r.writes,
    noProject:r.no_project??false, permissionMode:r.permission_mode??(r.writes?'write':'read'), queued: r.queued_count, privacy: r.privacy, kind: r.kind, createdAt: r.created_at, lastAt: r.last_at, lastSeq: r.last_seq, turnCount: r.turn_count,
    titleSource: r.title_source ?? 'default', pendingCount: Array.isArray(r.pending_requests) ? r.pending_requests.length : 0,
    projectId: r.project_id ?? null,
    projectPin: r.project_pin ?? 'auto',
  }
  if (r.timeline_rev !== undefined && r.timeline_rev !== null) {
    const rev = Number(r.timeline_rev)
    if (Number.isFinite(rev) && rev >= 0) m.timelineRev = Math.trunc(rev)
  }
  if (typeof r.last_read_at === 'number' && r.last_read_at > 0) m.lastReadAt = r.last_read_at
  if (r.last_unread_at !== undefined && r.last_unread_at !== null) {
    const u = Number(r.last_unread_at)
    if (Number.isFinite(u) && u >= 0) m.lastUnreadAt = Math.trunc(u)
  }
  if (r.cwd !== null) m.cwd = r.cwd
  if (r.engine_ref !== null) m.engineRef = r.engine_ref
  if (r.task_id !== null) m.taskId = r.task_id
  if (r.parent_session_id !== null) m.parentSessionId = r.parent_session_id
  if (r.model !== null && r.model !== undefined) m.model = r.model
  if (r.effort !== null && r.effort !== undefined) m.effort = r.effort
  if (r.worker === true) m.worker = true
  if (r.last_turn_reason === 'done' || r.last_turn_reason === 'cancelled' || r.last_turn_reason === 'error' || r.last_turn_reason === 'overflow') m.lastTurnReason = r.last_turn_reason
  if (r.privacy === 'normal' && typeof r.last_preview === 'string' && r.last_preview !== '' && !isSilentPreviewArtifact(r.last_preview)) {
    m.lastPreview = r.last_preview
  }
  if (typeof r.plan_mode === 'boolean') m.planMode = r.plan_mode
  if (typeof r.mode_id === 'string' && r.mode_id !== '') m.modeId = r.mode_id
  if (Array.isArray(r.available_modes)) m.availableModes = r.available_modes
  if (Array.isArray(r.commands)) m.commands = r.commands
  if (r.working_mode === 'monitoring') m.workingMode = 'monitoring'
  if (Array.isArray(r.background_tasks) && r.background_tasks.length > 0) m.backgroundTasks = r.background_tasks
  if (r.bot_id !== undefined && r.bot_id !== null) m.botId = r.bot_id
  if (r.execution_mode === 'server' || r.execution_mode === 'local') m.executionMode = r.execution_mode
  if (r.executor_kind) m.executorKind = r.executor_kind
  if (typeof r.rebound_at === 'number' && r.rebound_at > 0) m.reboundAt = Number(r.rebound_at)
  if (typeof r.last_human_turn_at === 'number' && r.last_human_turn_at > 0) m.lastHumanTurnAt = Number(r.last_human_turn_at)
  if (typeof r.human_lease_until === 'number' && r.human_lease_until > 0) m.humanLeaseUntil = Number(r.human_lease_until)
  if (r.human_presence_mode === 'observer' || r.human_presence_mode === 'active') m.humanPresenceMode = r.human_presence_mode
  if (typeof r.last_human_stopped_at === 'number' && r.last_human_stopped_at > 0) m.lastHumanStoppedAt = Number(r.last_human_stopped_at)
  if (typeof r.git_common_dir === 'string' && r.git_common_dir !== '') m.gitCommonDir = r.git_common_dir
  return m
}

/** Title any device/engine may claim; a session title is only taken when it is not the user's (bugfix-contract §3.7). */
export function isEngineTitle(title: string | undefined): title is string {
  return typeof title === 'string' && !isUntitledPlaceholder(title)
}

/** Distill a concise single-line session title from raw user prompt text (cleaning context envelopes, Markdown, code, URLs, and long paths). */
export function autoTitleOf(text: string, maxOrOpts?: number | DeriveSessionTitleOptions): string {
  if (typeof maxOrOpts === 'number') {
    return deriveSessionTitle(text, { maxWidth: maxOrOpts })
  }
  return deriveSessionTitle(text, { maxWidth: DEFAULT_SESSION_TITLE_MAX_WIDTH, ...maxOrOpts })
}

/** Normalize an engine/auto-proposed title without touching user-renamed titles. */
export function normalizeEngineTitle(title: string | undefined): string | undefined {
  if (!isEngineTitle(title)) return undefined
  return cleanSessionTitle(title, { fromModel: true })
}

export interface EventRow { seq: number; agent_path: string[]; payload: Record<string, unknown>; source: EventSource | null; received_at: number }

/** Envelope fields live in columns; everything else (kind + body + spanId/elided + unknown fields) stays in `payload`. */
export function splitDraft(d: SessionEventDraft): { payload: Record<string, unknown>; source: EventSource | undefined } {
  const { sessionId: _s, agentPath: _a, receivedAt: _r, source, ...rest } = d as SessionEventDraft & { seq?: number }
  delete (rest as { seq?: number }).seq
  return { payload: rest as Record<string, unknown>, source }
}

export function rowToEvent(sessionId: string, r: EventRow): SessionEvent {
  const e: Record<string, unknown> = { ...r.payload, sessionId, agentPath: r.agent_path, receivedAt: r.received_at, seq: r.seq }
  if (r.source) e['source'] = r.source
  return e as unknown as SessionEvent
}

/** Dedup key of a source: (stream '', seq, index 0) when the draft carries a source, otherwise null (hub-generated). */
export function sourceKey(s: EventSource | undefined): { stream: string; seq: number; index: number } | null {
  return s ? { stream: s.streamId ?? '', seq: s.seq, index: s.index ?? 0 } : null
}
