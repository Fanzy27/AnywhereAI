/**
 * Lossless full-transcript importers and on-disk native store scanners for bidirectional session interoperability.
 *
 * Converts Claude Code JSONL, Codex rollout JSONL (v1 flat & v2 envelope), and native ACP agent stores into
 * deterministic, idempotent `SessionEventDraft[]` batches with `source: { streamId: 'import:<engineRef>', seq, index }`.
 * Because `SessionStore.append()` deduplicates on `(source_stream, source_seq, source_index)`, both initial import
 * and incremental catch-up (`afterSourceSeq`) are 100% idempotent.
 */
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BackgroundTaskTracker,
  boundText,
  canonicalizeToolStart,
  compactDiffToHunks,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  deriveDiffs,
  LIMITS,
  sanitizePgText,
  sanitizePgValue,
  utf8ByteLength,
  type SessionEventDraft,
} from '@anywhereai/protocol'
import { clip, isObj, readJsonlWindow, readPossiblyZstText, str, textOfContent, toMs } from './lines.ts'
import type { DiscoveredSession } from './types.ts'
import type { ExternalRunState, ImportedHistoryBatch } from '../adapters/types.ts'
import {
  detectBackgroundToolLaunch,
  detectBackgroundTaskStopCall,
  extractBackgroundTaskIdFromResult,
  parseTaskNotificationXml,
  type BackgroundToolHint,
} from '../adapters/background-helpers.ts'

const MAX_IMPORT_FILE_BYTES = 24 * 1024 * 1024 // 24 MiB safety ceiling per transcript
const MAX_IMPORT_LONG_TEXT = 180_000
const MAX_IMPORT_TOOL_INPUT = 32_768
const MAX_IMPORT_TOOL_PART_TEXT = 64_000
const MAX_IMPORT_TOOL_TOTAL_TEXT = 160_000
const MAX_IMPORT_DIFF_SIDE = 48_000
const MAX_IMPORT_DIFF_TOTAL = 160_000
const MAX_IMPORT_DIFF_FILES = 200
const MAX_IMPORT_PAGE_BYTES = 700_000
const CLAUDE_SYSTEM_PREFIXES = ['<command-name>', '<local-command-', '<system-reminder>', '<task-notification', 'Caveat:', '[Request interrupted']
const CODEX_NOISE_PREFIXES = ['<environment_context>', '<user_instructions>', '# AGENTS.md', '<permissions']

/** Recency ceilings guarding against crashed/abandoned external processes without terminal markers (Orca pattern). */
export const TRANSCRIPT_RUNNING_RECENCY_MS = 5 * 60_000
export const BG_MONITORING_RECENCY_MS = 30 * 60_000
export const CODEX_TASK_RUNNING_RECENCY_MS = 10 * 60_000
export const ANTIGRAVITY_DB_RUNNING_RECENCY_MS = 15 * 60_000
export const CLAUDE_TERMINAL_STOP_REASONS = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'refusal'])

function safeStatMtimeMs(file: string): number | undefined {
  try { return statSync(file).mtimeMs } catch { return undefined }
}

/** True when both the file modification time and the latest transcript timestamp fall within `maxAgeMs` of `now`. */
export function isFreshExternalActivity(
  now: number,
  maxAgeMs: number,
  fileMtimeMs: number | undefined,
  lastAt: number | undefined,
): boolean {
  if (fileMtimeMs !== undefined && now - fileMtimeMs > maxAgeMs) return false
  if (lastAt !== undefined && now - lastAt > maxAgeMs) return false
  return fileMtimeMs !== undefined || lastAt !== undefined
}

/** Resolve live Antigravity run state from `conversation_summaries.db` columns, guarded by recency against crashed apps. */
export function resolveAntigravityDbState(input: {
  status?: string | undefined
  notFullyIdle?: unknown
  killed?: unknown
  dbLastAt?: number | undefined
  transcriptAt?: number | undefined
  now?: number | undefined
}): ExternalRunState | undefined {
  const killed = input.killed === true || input.killed === 1 || input.killed === '1'
  if (killed) return 'idle'
  const st = (input.status ?? '').trim().toUpperCase()
  const notFullyIdle = input.notFullyIdle === true || input.notFullyIdle === 1 || input.notFullyIdle === '1'
  const now = input.now ?? Date.now()
  const freshness = Math.max(input.dbLastAt ?? 0, input.transcriptAt ?? 0)
  const fresh = freshness > 0 && now - freshness <= ANTIGRAVITY_DB_RUNNING_RECENCY_MS
  if (st.includes('WAITING')) return fresh ? 'waiting_user' : 'idle'
  // Antigravity sets `status = 'CASCADE_RUN_STATUS_IDLE'` while keeping `not_fully_idle = 1`
  // whenever the LLM yields its turn to wait for a running background task or subagent wakeup.
  if (st === 'CASCADE_RUN_STATUS_RUNNING' || st.includes('RUNNING') || notFullyIdle) {
    return fresh ? 'running' : 'idle'
  }
  if (st === 'CASCADE_RUN_STATUS_IDLE' || st === 'IDLE') return 'idle'
  return undefined
}

/** True when a finalized event sequence ends with an unclosed root `turn_started`. */
export function hasOpenRootTurn(events: readonly SessionEventDraft[]): boolean {
  let open = false
  for (const ev of events) {
    if (Array.isArray(ev.agentPath) && ev.agentPath.length > 0) continue
    if (ev.kind === 'turn_started' || ev.kind === 'turn_yielded') open = true
    else if (ev.kind === 'turn_ended') open = false
  }
  return open
}

/** Classify a Claude assistant record's turn lifecycle following Orca's `decodeClaudeTurnLifecycle` rules. */
export function classifyClaudeAssistantLifecycle(msg: Record<string, unknown>): 'working' | 'completed' | undefined {
  const stopReason = str(msg['stop_reason'])
  const content = msg['content']
  let hasToolUse = false
  let hasText = false
  let hasRenderable = false
  if (typeof content === 'string') {
    if (content.trim().length > 0) { hasText = true; hasRenderable = true }
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (!isObj(item)) continue
      const bType = str(item['type'])
      if (bType === 'tool_use') hasToolUse = true
      else if (bType === 'text' && typeof item['text'] === 'string' && item['text'].trim().length > 0) {
        hasText = true
        hasRenderable = true
      } else if (bType === 'thinking' || bType === 'redacted_thinking') {
        hasRenderable = true
      }
    }
  }
  if (hasToolUse || stopReason === 'tool_use') return 'working'
  if (stopReason !== undefined && CLAUDE_TERMINAL_STOP_REASONS.has(stopReason)) {
    // Claude often emits a `thinking` line and sibling `text` line both stamped `stop_reason: 'end_turn'`.
    // Only treat the message as turn-complete once renderable content is present (or non-thinking stop).
    return hasText || hasRenderable ? 'completed' : undefined
  }
  if (msg['stop_reason'] == null && hasRenderable && !hasToolUse) return 'completed'
  return undefined
}

/**
 * Normalize an imported working directory path: resolves `file://` URIs, strips trailing slashes
 * (preserving `/` and Windows drive roots like `C:/`), and rejects empty strings.
 */
export function normalizeImportedCwd(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  let s = raw.trim()
  if (!s) return undefined
  if (s.startsWith('file://')) {
    try { s = fileURLToPath(s) } catch { return undefined }
  }
  if (!s.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(s)) return undefined
  while (s.length > 1 && !/^[A-Za-z]:[\\/]$/.test(s) && (s.endsWith('/') || s.endsWith('\\'))) {
    s = s.slice(0, -1)
  }
  return s || undefined
}

/** True when a path is just the filesystem root (`/` or `C:/`) and should lose to any concrete workspace path. */
export function isRootLikeCwd(p: string | undefined): boolean {
  if (!p) return true
  const s = p.trim()
  return s === '' || s === '/' || /^[A-Za-z]:[\\/]?$/.test(s)
}

/**
 * Enforce all `@anywhereai/protocol` `SessionEventDraftSchema` scalar/array bounds AND WebSocket frame safety
 * ceilings on an imported event so `node.session.import_history` and `GET /sessions/:id/snapshot` never fail
 * Zod validation or `E_PAYLOAD_TOO_LARGE` on huge diffs, long tool commands, or oversize outputs.
 */
export function sanitizeImportedEvent(ev: SessionEventDraft): SessionEventDraft {
  // Use `Object.entries` rather than object spread so no non-JSON Symbol keys can ever leak into wire frames.
  const raw: Record<string, unknown> = Object.fromEntries(Object.entries(ev as unknown as Record<string, unknown>))
  const clamp = (v: unknown, maxBytes: number): string | undefined => {
    if (typeof v !== 'string') return undefined
    return utf8ByteLength(v) <= maxBytes ? v : boundText(v, maxBytes, { mode: 'head-tail' }).text
  }
  if (typeof raw['sessionId'] === 'string') raw['sessionId'] = raw['sessionId'].slice(0, 200)
  if (isObj(raw['source']) && typeof raw['source']['streamId'] === 'string') {
    raw['source'] = { ...raw['source'], streamId: raw['source']['streamId'].slice(0, 200) }
  }
  switch (raw['kind']) {
    case 'user_message':
      if (typeof raw['input'] === 'string') raw['input'] = clamp(raw['input'], MAX_IMPORT_LONG_TEXT) ?? ''
      break
    case 'text_delta':
      if (typeof raw['text'] === 'string') raw['text'] = clamp(raw['text'], MAX_IMPORT_LONG_TEXT) ?? ''
      break
    case 'reasoning':
      if (isObj(raw['content']) && raw['content']['kind'] === 'text' && typeof raw['content']['text'] === 'string') {
        raw['content'] = { ...raw['content'], text: clamp(raw['content']['text'], MAX_IMPORT_LONG_TEXT) ?? '' }
      }
      break
    case 'tool_call_started':
      raw['callId'] = (typeof raw['callId'] === 'string' && raw['callId'].trim() ? raw['callId'].trim() : 'tc').slice(0, 200)
      raw['tool'] = (typeof raw['tool'] === 'string' && raw['tool'].trim() ? raw['tool'].replace(/[\r\n]+/g, ' ').trim() : 'tool').slice(0, 200)
      if (typeof raw['server'] === 'string') raw['server'] = raw['server'].slice(0, 200)
      if (typeof raw['toolName'] === 'string') raw['toolName'] = raw['toolName'].slice(0, 200)
      if (typeof raw['title'] === 'string') raw['title'] = raw['title'].slice(0, 2_000)
      if (typeof raw['input'] === 'string') raw['input'] = clamp(raw['input'], MAX_IMPORT_TOOL_INPUT)
      if (Array.isArray(raw['locations'])) {
        raw['locations'] = (raw['locations'] as unknown[])
          .filter((l): l is Record<string, unknown> => isObj(l) && typeof l['path'] === 'string')
          .slice(0, 100)
          .map((l) => ({ ...l, path: String(l['path']).slice(0, 4_096) }))
      }
      break
    case 'tool_call_progress':
      raw['callId'] = (typeof raw['callId'] === 'string' && raw['callId'].trim() ? raw['callId'].trim() : 'tc').slice(0, 200)
      if (typeof raw['output'] === 'string') raw['output'] = clamp(raw['output'], MAX_IMPORT_TOOL_PART_TEXT) ?? ''
      if (typeof raw['outputDelta'] === 'string') raw['outputDelta'] = clamp(raw['outputDelta'], MAX_IMPORT_TOOL_PART_TEXT) ?? ''
      break
    case 'tool_call_ended':
      raw['callId'] = (typeof raw['callId'] === 'string' && raw['callId'].trim() ? raw['callId'].trim() : 'tc').slice(0, 200)
      if (Array.isArray(raw['content'])) {
        let remaining = MAX_IMPORT_TOOL_TOTAL_TEXT
        const parts: Record<string, unknown>[] = []
        for (const p of (raw['content'] as unknown[]).filter(isObj).slice(0, 200)) {
          if (p['type'] === 'text' && typeof p['text'] === 'string') {
            if (remaining <= 0) continue
            const limit = Math.min(MAX_IMPORT_TOOL_PART_TEXT, remaining)
            const txt = clamp(p['text'], limit) ?? ''
            remaining -= utf8ByteLength(txt)
            parts.push({ ...p, text: txt })
          } else {
            parts.push(p)
          }
        }
        raw['content'] = parts
      }
      if (Array.isArray(raw['diff'])) {
        const compacted: Array<{ path: string; oldText: string | null; newText: string }> = []
        for (const d of (raw['diff'] as unknown[])
          .filter((x): x is Record<string, unknown> => isObj(x) && typeof x['path'] === 'string' && typeof x['newText'] === 'string')) {
          if (compacted.length >= MAX_IMPORT_DIFF_FILES) break
          const path = String(d['path']).slice(0, 4_096)
          const rawOld = typeof d['oldText'] === 'string' ? d['oldText'] : null
          const rawNew = String(d['newText'])
          for (const h of compactDiffToHunks({ path, oldText: rawOld, newText: rawNew })) {
            if (compacted.length >= MAX_IMPORT_DIFF_FILES) break
            compacted.push(h)
          }
        }
        let remaining = MAX_IMPORT_DIFF_TOTAL
        const diffs: Array<{ path: string; oldText: string | null; newText: string }> = []
        for (const d of compacted) {
          const oldBudget = Math.min(MAX_IMPORT_DIFF_SIDE, Math.max(0, Math.floor(remaining / 2)))
          const oldText = d.oldText !== null
            ? (oldBudget > 0 ? clamp(d.oldText, oldBudget) ?? '' : '')
            : null
          if (oldText !== null) remaining -= utf8ByteLength(oldText)
          const newBudget = Math.min(MAX_IMPORT_DIFF_SIDE, Math.max(0, remaining))
          const newText = newBudget > 0 ? clamp(d.newText, newBudget) ?? '' : ''
          remaining -= utf8ByteLength(newText)
          diffs.push({ path: d.path, oldText, newText })
        }
        raw['diff'] = diffs
      }
      break
    case 'plan':
      if (Array.isArray(raw['entries'])) {
        raw['entries'] = (raw['entries'] as unknown[])
          .filter(isObj)
          .slice(0, 200)
          .map((e) => ({ ...e, text: String(e['text'] ?? '').slice(0, 2_000) }))
      }
      break
    case 'model':
      if (typeof raw['model'] === 'string') raw['model'] = raw['model'].slice(0, 200)
      break
    case 'effort':
      if (typeof raw['effort'] === 'string') raw['effort'] = raw['effort'].slice(0, 60)
      break
    default:
      break
  }
  return raw as unknown as SessionEventDraft
}

/**
 * Side-table marker for synthetic/asynchronous completion events (e.g. Antigravity background-task
 * `SYSTEM_MESSAGE` completions) so `finalizeImportedEvents()` attaches them to `(lastRealSeq, index: 1..k)`
 * without shifting `nextRealSeq` for subsequent real transcript steps — and without attaching any Symbol
 * property onto the event object (Zod v4's `z.record(z.string(), ...)` in `encodeFrame` rejects Symbol keys!).
 */
const attachToPrevSeqEvents = new WeakSet<object>()

/**
 * Guarantee structural completeness on an imported event timeline across every agent/store:
 * - Every real transcript event gets strictly monotonic `(source.seq, index: 0)`.
 * - Synthetic closing events (closing dangling `tool_call_started` or `turn_started` before a subsequent
 *   `user_message` or at EOF when `!keepOpenTurn`) and `ATTACH_TO_PREV_SEQ` completions attach to
 *   `(lastRealSeq, index: 1..k)` so live mid-turn tailing -> turn completion -> subsequent turns preserve
 *   100% invariant `(streamId, seq, index)` identities.
 * - When `keepOpenTurn` is `true` (actively running external session), the trailing open root turn and its
 *   in-flight tool calls stay open at EOF so Hub/UI reflect genuine live running state.
 */
export function finalizeImportedEvents(
  rawEvents: readonly SessionEventDraft[],
  opts: {
    sessionId: string
    streamId: string
    fallbackAt?: number | undefined
    keepOpenTurn?: boolean | undefined
    /** Terminal outcome used when closing an unclosed trailing root turn at EOF (default `completed`). */
    eofOutcome?: { kind: 'completed' } | { kind: 'aborted' } | { kind: 'failed'; failure: 'runtime_exited'; reason: string } | undefined
    closeCallPayload?: ((callId: string) => Record<string, unknown> | undefined) | undefined
  },
): SessionEventDraft[] {
  const out: SessionEventDraft[] = []
  const openCalls = new Map<string, number>()
  let openTurn = false
  const fallbackTs = opts.fallbackAt ?? Date.now()
  let lastEventAt = 0
  let nextRealSeq = 0
  let lastRealSeq = -1
  let nextSyntheticIndex = 1

  const currentTs = (): number => (lastEventAt > 0 ? lastEventAt : fallbackTs)

  const pushReal = (ev: SessionEventDraft): void => {
    const seq = nextRealSeq++
    lastRealSeq = seq
    nextSyntheticIndex = 1
    const receivedAt = typeof ev.receivedAt === 'number' && Number.isFinite(ev.receivedAt) && ev.receivedAt > 0 ? ev.receivedAt : currentTs()
    lastEventAt = Math.max(lastEventAt, receivedAt)
    out.push(sanitizeImportedEvent({
      ...ev,
      sessionId: opts.sessionId,
      agentPath: Array.isArray(ev.agentPath) ? ev.agentPath : [],
      receivedAt,
      source: { streamId: opts.streamId, seq, index: 0 },
    } as SessionEventDraft))
  }

  const pushSyntheticClose = (ev: SessionEventDraft): void => {
    const seq = lastRealSeq >= 0 ? lastRealSeq : nextRealSeq++
    const index = lastRealSeq >= 0 ? nextSyntheticIndex++ : 0
    if (lastRealSeq < 0) lastRealSeq = seq
    const receivedAt = typeof ev.receivedAt === 'number' && Number.isFinite(ev.receivedAt) && ev.receivedAt > 0 ? ev.receivedAt : currentTs()
    lastEventAt = Math.max(lastEventAt, receivedAt)
    out.push(sanitizeImportedEvent({
      ...ev,
      sessionId: opts.sessionId,
      agentPath: Array.isArray(ev.agentPath) ? ev.agentPath : [],
      receivedAt,
      source: { streamId: opts.streamId, seq, index },
    } as SessionEventDraft))
  }

  const closeOpenCalls = (at: number, result: 'ok' | 'failed' = 'ok'): void => {
    for (const [callId, startedAt] of openCalls) {
      const extra = opts.closeCallPayload?.(callId)
      pushSyntheticClose({
        kind: 'tool_call_ended',
        callId,
        result,
        ...(extra ?? {}),
        sessionId: opts.sessionId,
        agentPath: [],
        receivedAt: Math.max(at, startedAt),
      } as unknown as SessionEventDraft)
    }
    openCalls.clear()
  }

  for (const ev of rawEvents) {
    const isRoot = !Array.isArray(ev.agentPath) || ev.agentPath.length === 0
    const evAt = typeof ev.receivedAt === 'number' && Number.isFinite(ev.receivedAt) && ev.receivedAt > 0 ? ev.receivedAt : currentTs()
    const attachPrev = attachToPrevSeqEvents.has(ev)
    if (attachPrev) {
      if (isRoot && ev.kind === 'tool_call_ended') {
        const sanitized = sanitizeImportedEvent(ev)
        const cid = String((sanitized as { callId?: unknown }).callId ?? 'tc')
        openCalls.delete(cid)
        pushSyntheticClose(sanitized)
        continue
      }
      pushSyntheticClose(ev)
      continue
    }
    if (isRoot && ev.kind === 'user_message') {
      const prevAt = currentTs()
      if (openCalls.size > 0) closeOpenCalls(prevAt)
      if (openTurn) {
        pushSyntheticClose({
          kind: 'turn_ended',
          outcome: { kind: 'completed' },
          sessionId: opts.sessionId,
          agentPath: [],
          receivedAt: prevAt,
        } as unknown as SessionEventDraft)
        openTurn = false
      }
      pushReal(ev)
      continue
    }
    if (isRoot && ev.kind === 'turn_ended') {
      if (openCalls.size > 0) closeOpenCalls(evAt)
      if (openTurn) {
        pushReal(ev)
        openTurn = false
      }
      continue
    }
    if (isRoot && ev.kind === 'turn_started') {
      if (openTurn) continue
      openTurn = true
      pushReal(ev)
      continue
    }
    if (isRoot && ev.kind === 'turn_yielded') {
      if (!openTurn) openTurn = true
      pushReal(ev)
      continue
    }
    if (isRoot && ev.kind === 'tool_call_started') {
      const sanitized = sanitizeImportedEvent(ev)
      const cid = String((sanitized as { callId?: unknown }).callId ?? 'tc')
      if (!openTurn) {
        openTurn = true
        pushReal({
          kind: 'turn_started',
          sessionId: opts.sessionId,
          agentPath: [],
          receivedAt: evAt,
        } as unknown as SessionEventDraft)
      }
      openCalls.set(cid, evAt)
      pushReal(sanitized)
      continue
    }
    if (isRoot && ev.kind === 'tool_call_ended') {
      const sanitized = sanitizeImportedEvent(ev)
      const cid = String((sanitized as { callId?: unknown }).callId ?? 'tc')
      openCalls.delete(cid)
      pushReal(sanitized)
      continue
    }
    pushReal(ev)
  }

  if (!opts.keepOpenTurn) {
    const eofAt = currentTs()
    const outcome = opts.eofOutcome ?? { kind: 'completed' as const }
    const callRes: 'ok' | 'failed' = outcome.kind === 'completed' ? 'ok' : 'failed'
    if (openCalls.size > 0) closeOpenCalls(eofAt, callRes)
    if (openTurn) {
      pushSyntheticClose({
        kind: 'turn_ended',
        outcome,
        sessionId: opts.sessionId,
        agentPath: [],
        receivedAt: eofAt,
      } as unknown as SessionEventDraft)
    }
  }
  return out
}

/** Sanitize every event and metadata field in an `ImportedHistoryBatch` before wire transport. */
export function sanitizeImportedBatch(batch: ImportedHistoryBatch): ImportedHistoryBatch {
  const normCwd = normalizeImportedCwd(batch.cwd)
  return {
    ...batch,
    ...(typeof batch.title === 'string' ? { title: sanitizePgText(batch.title).slice(0, 500) } : {}),
    ...(normCwd ? { cwd: sanitizePgText(normCwd).slice(0, 4_096) } : {}),
    ...(typeof batch.model === 'string' ? { model: sanitizePgText(batch.model).slice(0, 200) } : {}),
    events: batch.events.map((ev) => sanitizePgValue(sanitizeImportedEvent(ev))),
  }
}

interface SyncSqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>
  get(...params: unknown[]): Record<string, unknown> | undefined
}
interface SyncSqliteDb {
  exec(sql: string): void
  prepare(sql: string): SyncSqliteStatement
  close(): void
}
type SyncSqliteCtor = new (path: string, opts?: { readOnly?: boolean }) => SyncSqliteDb

let cachedSyncSqlite: SyncSqliteCtor | null | undefined

function getSyncSqlite(): SyncSqliteCtor | null {
  if (cachedSyncSqlite !== undefined) return cachedSyncSqlite
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite') as { DatabaseSync?: SyncSqliteCtor }
    cachedSyncSqlite = typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null
  } catch {
    cachedSyncSqlite = null
  }
  return cachedSyncSqlite
}

function sqliteColumns(db: SyncSqliteDb, table: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all()
    return new Set(rows.map((r) => String(r['name'] ?? '')).filter(Boolean))
  } catch {
    return new Set()
  }
}

function sqliteHasTable(db: SyncSqliteDb, table: string): boolean {
  try {
    const row = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(table)
    return Boolean(row)
  } catch {
    return false
  }
}

function parseTimestampMs(v: unknown): number | undefined {
  if (typeof v === 'string') {
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(v) ? v.replace(' ', 'T') : v
    const t = Date.parse(normalized)
    if (!Number.isNaN(t)) return t
  }
  return toMs(v)
}

function parseWorkspaceUris(raw: unknown): string | undefined {
  let arr: unknown[] | undefined
  if (Array.isArray(raw)) {
    arr = raw
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) arr = parsed
    } catch {
      if (raw.startsWith('file://') || raw.startsWith('/')) arr = [raw]
    }
  }
  if (!arr) return undefined
  let rootFallback: string | undefined
  for (const item of arr) {
    const p = normalizeImportedCwd(item)
    if (!p) continue
    if (!isRootLikeCwd(p)) return p
    rootFallback ??= p
  }
  return rootFallback
}

export interface AntigravitySummaryMeta {
  cwd?: string
  title?: string
  lastAt?: number
  status?: string
  notFullyIdle?: unknown
  killed?: unknown
  externalState?: ExternalRunState
}

function lookupAntigravitySummaryMeta(
  storeDir: string,
  engineRef: string,
  now = Date.now(),
): AntigravitySummaryMeta | undefined {
  if (!storeDir || !engineRef) return undefined
  const dbPath = join(storeDir, 'conversation_summaries.db')
  const DbCtor = existsSync(dbPath) ? getSyncSqlite() : null
  if (!DbCtor || !existsSync(dbPath)) return undefined
  let db: SyncSqliteDb | undefined
  try {
    db = new DbCtor(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 3000')
    if (!sqliteHasTable(db, 'conversation_summaries')) return undefined
    const cols = sqliteColumns(db, 'conversation_summaries')
    if (!cols.has('conversation_id')) return undefined
    const sel = [
      'title', 'preview', 'workspace_uris', 'last_modified_time', 'last_user_input_time',
      'status', 'not_fully_idle', 'killed',
    ].filter((c) => cols.has(c))
    if (sel.length === 0) return undefined
    const row = db.prepare(`SELECT ${sel.join(', ')} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`).get(engineRef)
    if (!row) return undefined
    const cwd = parseWorkspaceUris(row['workspace_uris'])
    const rawTitle = str(row['title']) ?? str(row['preview'])
    const title = rawTitle ? clip(rawTitle.replace(/\s+/g, ' ').trim(), 200) : undefined
    const lastAt = parseTimestampMs(row['last_modified_time']) ?? parseTimestampMs(row['last_user_input_time'])
    const status = typeof row['status'] === 'string' ? row['status'] : undefined
    const notFullyIdle = row['not_fully_idle']
    const killed = row['killed']
    const externalState = resolveAntigravityDbState({ status, notFullyIdle, killed, dbLastAt: lastAt, now })
    return {
      ...(cwd ? { cwd } : {}),
      ...(title ? { title } : {}),
      ...(lastAt !== undefined ? { lastAt } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(notFullyIdle !== undefined ? { notFullyIdle } : {}),
      ...(killed !== undefined ? { killed } : {}),
      ...(externalState !== undefined ? { externalState } : {}),
    }
  } catch {
    return undefined
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

/** Look up authoritative Antigravity session metadata (`cwd`, `title`, `lastAt`, `externalState`) from local `conversation_summaries.db`. */
export function lookupAntigravitySessionMeta(
  homeDir: string,
  engineRef: string,
  sourceStore?: string,
  now = Date.now(),
): AntigravitySummaryMeta | undefined {
  if (!homeDir || !engineRef || engineRef.includes('/') || engineRef.includes('\\') || engineRef.includes('\0')) return undefined
  const stores = sourceStore === 'antigravity-cli'
    ? ['antigravity-cli', 'antigravity']
    : ['antigravity', 'antigravity-cli']
  for (const appData of stores) {
    const hit = lookupAntigravitySummaryMeta(join(homeDir, '.gemini', appData), engineRef, now)
    if (hit && (hit.cwd || hit.title || hit.externalState)) return hit
  }
  return undefined
}

/** Extract working directory from Antigravity transcript metadata (`Command Working Directory:` / `Active Workspaces:`). */
function extractCwdFromAntigravityText(text: string): string | undefined {
  if (!text) return undefined
  const cmdCwd = /Command Working Directory:\s*([^\r\n]+)/i.exec(text)?.[1]
  const normCmd = normalizeImportedCwd(cmdCwd)
  if (normCmd && !isRootLikeCwd(normCmd)) return normCmd
  const activeBlock = /Active Workspaces:\s*\r?\n((?:\s*-\s+[^\r\n]+\r?\n?)+)/i.exec(text)?.[1]
  if (activeBlock) {
    for (const line of activeBlock.split(/\r?\n/)) {
      const m = /^\s*-\s+(.+)$/.exec(line)
      const norm = normalizeImportedCwd(m?.[1])
      if (norm && !isRootLikeCwd(norm)) return norm
    }
  }
  return undefined
}

function inferAntigravityStoreDir(transcriptFile: string): string | undefined {
  // `<storeDir>/brain/<conversationId>/.system_generated/logs/transcript[_full].jsonl`
  const logsDir = dirname(transcriptFile)
  if (basename(logsDir) !== 'logs') return undefined
  const sysDir = dirname(logsDir)
  if (basename(sysDir) !== '.system_generated') return undefined
  const convDir = dirname(sysDir)
  const brainDir = dirname(convDir)
  if (basename(brainDir) !== 'brain') return undefined
  return dirname(brainDir)
}

export interface TranscriptImportOptions {
  sessionId: string
  engineRef: string
  afterSourceSeq?: number | undefined
  maxEvents?: number | undefined
  maxBytes?: number | undefined
  /**
   * Internal in-process full-file read mode (bypasses per-page wire caps in `paginateDrafts`).
   * Used exclusively by `DeviceNode.probeLocalTranscriptStatus` so >550 KB transcripts are never truncated at page 1.
   */
  includeAll?: boolean | undefined
  /** Explicit external run state override (e.g. queried from remote SQLite over SSH). */
  externalState?: ExternalRunState | undefined
  /** Original file mtime in epoch ms (critical for remote temp-file copies so local write time does not spoof freshness). */
  fileMtimeMs?: number | undefined
  /** Optional clock override for deterministic tests. */
  now?: number | undefined
}

function readBoundedLines(file: string): { lines: string[]; fileTruncated: boolean } {
  if (file.toLowerCase().endsWith('.zst')) {
    const { text, truncated } = readPossiblyZstText(file, MAX_IMPORT_FILE_BYTES)
    const lines = text.split(/\r?\n/)
    if (truncated) lines.shift()
    return { lines, fileTruncated: truncated }
  }
  const st = statSync(file)
  if (st.size <= MAX_IMPORT_FILE_BYTES) {
    return { lines: readFileSync(file, 'utf8').split(/\r?\n/), fileTruncated: false }
  }
  // Keep the most recent tail if a transcript exceeds 24 MiB
  const buf = readFileSync(file)
  const slice = buf.subarray(buf.length - MAX_IMPORT_FILE_BYTES).toString('utf8')
  const lines = slice.split(/\r?\n/)
  lines.shift() // drop partial first line
  return { lines, fileTruncated: true }
}

function paginateDrafts(
  allEvents: SessionEventDraft[],
  opts: TranscriptImportOptions,
  fileTruncated: boolean,
): Pick<ImportedHistoryBatch, 'events' | 'nextSourceSeq' | 'hasMore' | 'truncated' | 'totalMessages'> {
  const after = opts.afterSourceSeq ?? -1
  const maxEvents = Math.min(opts.maxEvents ?? 300, LIMITS.maxBatchEvents)
  const maxBytes = Math.min(opts.maxBytes ?? 550_000, MAX_IMPORT_PAGE_BYTES)
  // Include all events strictly after `after`, PLUS synthetic closing events (`index > 0`) attached
  // to `seq === after` so an active turn that transitions to completed with 0 new transcript lines
  // (or before a new Turn 2 arrives) delivers its closing `tool_call_ended` / `turn_ended` cleanly.
  const filtered = allEvents.filter((e) => {
    const seq = e.source?.seq ?? 0
    if (seq > after) return true
    return after >= 0 && seq === after && (e.source?.index ?? 0) > 0
  })
  if (opts.includeAll === true) {
    const nextSourceSeq = filtered.length > 0
      ? (filtered[filtered.length - 1]!.source?.seq ?? Math.max(0, after))
      : Math.max(0, after)
    const totalMessages = allEvents.filter((e) => e.kind === 'user_message').length
    return {
      events: filtered,
      nextSourceSeq,
      hasMore: false,
      truncated: fileTruncated,
      totalMessages,
    }
  }
  // Group contiguous events sharing the same `source.seq` so a page boundary never splits
  // `(seq, index=0)` from its synthetic closing `(seq, index=1..k)`.
  const groups: Array<{ seq: number; items: SessionEventDraft[]; bytes: number }> = []
  for (const ev of filtered) {
    const seq = ev.source?.seq ?? 0
    const sz = utf8ByteLength(JSON.stringify(ev)) + 2
    const last = groups[groups.length - 1]
    if (last && last.seq === seq) {
      last.items.push(ev)
      last.bytes += sz
    } else {
      groups.push({ seq, items: [ev], bytes: sz })
    }
  }
  const page: SessionEventDraft[] = []
  let bytes = 0
  let hasMore = false
  let lastAddedSeq = -1
  for (const g of groups) {
    const wouldExceedHardCap = page.length > 0 && page.length + g.items.length > LIMITS.maxBatchEvents
    const wouldExceedCount = page.length > 0 && page.length + g.items.length > maxEvents
    const wouldExceedBytes = page.length > 0 && bytes + g.bytes > maxBytes
    const onlyAtAfterSoFar = page.length > 0 && lastAddedSeq === after && g.seq > after
    if (wouldExceedHardCap || ((wouldExceedCount || wouldExceedBytes) && !onlyAtAfterSoFar)) {
      hasMore = true
      break
    }
    page.push(...g.items)
    bytes += g.bytes
    lastAddedSeq = g.seq
  }
  const nextSourceSeq = page.length > 0
    ? (page[page.length - 1]!.source?.seq ?? Math.max(0, after))
    : Math.max(0, after)
  const totalMessages = allEvents.filter((e) => e.kind === 'user_message').length
  return {
    events: page,
    nextSourceSeq,
    hasMore,
    truncated: fileTruncated || hasMore,
    totalMessages,
  }
}

/** Locate a Claude Code JSONL transcript file under `<claudeRoot>/projects`. */
export function findClaudeTranscriptFile(claudeRoot: string, engineRef: string): string | undefined {
  if (!claudeRoot || !engineRef || engineRef.includes('/') || engineRef.includes('\\') || engineRef.includes('\0')) return undefined
  const projects = join(claudeRoot, 'projects')
  if (!existsSync(projects)) return undefined
  const targetName = `${engineRef}.jsonl`
  let entries
  try { entries = readdirSync(projects, { withFileTypes: true }) } catch { return undefined }
  for (const proj of entries) {
    if (!proj.isDirectory()) continue
    const candidate = join(projects, proj.name, targetName)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** Locate a Codex rollout JSONL (or `.jsonl.zst` archived) file under `<codexRoot>/sessions`. */
export function findCodexRolloutFile(codexRoot: string, engineRef: string): string | undefined {
  if (!codexRoot || !engineRef || engineRef.includes('\0')) return undefined
  const sessionsDir = join(codexRoot, 'sessions')
  if (!existsSync(sessionsDir)) return undefined
  const plainSuffix = `${engineRef}.jsonl`
  const zstSuffix = `${engineRef}.jsonl.zst`
  let zstFallback: string | undefined
  const stack: Array<{ dir: string; depth: number }> = [{ dir: sessionsDir, depth: 0 }]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (cur.depth > 5) continue
    let entries
    try { entries = readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const full = join(cur.dir, e.name)
      if (e.isDirectory()) {
        stack.push({ dir: full, depth: cur.depth + 1 })
      } else if (e.isFile()) {
        if (e.name.endsWith(plainSuffix)) return full
        if (!zstFallback && e.name.endsWith(zstSuffix)) zstFallback = full
      }
    }
  }
  return zstFallback
}

/** Parse a full Claude Code JSONL transcript into idempotent `SessionEventDraft`s. */
/** Parse a full Claude Code JSONL transcript into idempotent `SessionEventDraft`s with live turn-lifecycle detection. */
export function importClaudeTranscript(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  const { lines, fileTruncated } = readBoundedLines(file)
  const streamId = `import:${opts.engineRef}`
  let seq = 0
  let title: string | undefined
  let firstUser: string | undefined
  let cwd: string | undefined
  let model: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let openTurn = false
  let turnLifecycle: 'working' | 'completed' | 'interrupted' | undefined
  let yieldedMonitoring = false
  const bgTracker = new BackgroundTaskTracker()
  const pendingBgTools = new Map<string, BackgroundToolHint>()
  const toolUseToTaskId = new Map<string, string>()
  const pendingStopTools = new Map<string, string>()
  const events: SessionEventDraft[] = []

  const emit = (body: Record<string, unknown>, at?: number): void => {
    events.push({
      ...body,
      sessionId: opts.sessionId,
      agentPath: [],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft)
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue
    if (rec['isSidechain'] === true) continue
    if (rec['isMeta'] === true || rec['isSynthetic'] === true || rec['isCompactSummary'] === true) continue

    const type = str(rec['type'])
    cwd ??= str(rec['cwd'])
    const at = toMs(rec['timestamp'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }

    if (type === 'summary' && str(rec['summary'])) {
      title ??= str(rec['summary'])
      continue
    }
    if (type === 'custom-title' || type === 'ai-title') {
      title = str(rec['customTitle']) ?? str(rec['title']) ?? str(rec['aiTitle']) ?? title
      continue
    }
    if (type === 'api-request') {
      if (openTurn) {
        turnLifecycle = 'working'
        yieldedMonitoring = false
      }
      continue
    }
    if (type === 'system') {
      const sub = str(rec['subtype'])
      if (sub === 'task_started' && str(rec['task_id'])) {
        const taskId = str(rec['task_id'])!
        const rawType = str(rec['task_type'])
        const toolUseId = str(rec['tool_use_id'])
        const hint = toolUseId ? pendingBgTools.get(toolUseId) : undefined
        if (toolUseId) {
          pendingBgTools.delete(toolUseId)
          const prevFallbackId = toolUseToTaskId.get(toolUseId)
          if (prevFallbackId && prevFallbackId !== taskId && bgTracker.has(prevFallbackId)) {
            const retireEv = { kind: 'task_ended', taskId: prevFallbackId, status: 'stopped' as const }
            bgTracker.apply({ ...retireEv, receivedAt: at })
            emit(retireEv, at)
          }
          toolUseToTaskId.set(toolUseId, taskId)
        }
        const taskType = rawType === 'monitor' || rawType === 'tool'
          ? 'tool'
          : rawType === 'workflow' || rawType === 'local_workflow'
            ? 'workflow'
            : rawType === 'local_bash' || rawType === 'bash' || rawType === 'shell' || rawType === 'background_shell'
              ? 'shell'
              : rawType && rawType.includes('agent')
                ? 'agent'
                : (hint?.taskType ?? 'other')
        const isBg = rec['background'] === true || rec['is_backgrounded'] === true || rawType === 'monitor' || taskType === 'workflow' || hint !== undefined
        const persistent = rec['persistent'] === true || hint?.persistent === true
        const desc = str(rec['description']) ?? hint?.description
        const ev = {
          kind: 'task_started',
          taskId,
          taskType,
          ...(rawType ? { nativeType: rawType.slice(0, 100) } : hint?.nativeType ? { nativeType: hint.nativeType } : {}),
          ...(desc ? { description: desc.slice(0, 2_000) } : {}),
          ...(toolUseId ? { toolCallId: toolUseId } : {}),
          background: isBg,
          ...(persistent ? { persistent: true } : {}),
        }
        bgTracker.apply({ ...ev, receivedAt: at })
        emit(ev, at)
      } else if (sub === 'task_notification' && str(rec['task_id'])) {
        const taskId = str(rec['task_id'])!
        const st = str(rec['status'])?.toLowerCase()
        if (st === 'running' || st === 'in_progress' || st === 'event' || st === 'update') {
          const desc = str(rec['description']) ?? str(rec['summary'])
          const ev = {
            kind: 'task_updated',
            taskId,
            status: 'running',
            ...(desc ? { description: desc } : {}),
          }
          bgTracker.apply({ ...ev, receivedAt: at })
          emit(ev, at)
        } else {
          const finalStatus = st === 'completed' || st === 'done'
            ? 'completed'
            : st === 'stopped' || st === 'killed' || st === 'cancelled' || st === 'canceled'
              ? 'stopped'
              : 'failed'
          const ev = { kind: 'task_ended', taskId, status: finalStatus, ...(str(rec['summary']) ? { summary: str(rec['summary']) } : {}) }
          bgTracker.apply({ ...ev, receivedAt: at })
          emit(ev, at)
        }
      } else if (sub === 'task_updated' && str(rec['task_id'])) {
        const taskId = str(rec['task_id'])!
        const st = str(rec['status'])?.toLowerCase()
        if (st === 'completed' || st === 'done' || st === 'failed' || st === 'error' || st === 'stopped' || st === 'killed' || st === 'cancelled' || st === 'canceled') {
          const finalStatus = st === 'completed' || st === 'done'
            ? 'completed'
            : st === 'failed' || st === 'error'
              ? 'failed'
              : 'stopped'
          const ev = { kind: 'task_ended', taskId, status: finalStatus, ...(str(rec['summary']) ? { summary: str(rec['summary']) } : {}) }
          bgTracker.apply({ ...ev, receivedAt: at })
          emit(ev, at)
        } else {
          const desc = str(rec['description']) ?? str(rec['summary'])
          const ev = {
            kind: 'task_updated',
            taskId,
            ...(st ? { status: st } : {}),
            ...(desc ? { description: desc } : {}),
            ...(rec['background'] === true || rec['is_backgrounded'] === true ? { background: true } : {}),
            ...(rec['persistent'] === true ? { persistent: true } : {}),
          }
          bgTracker.apply({ ...ev, receivedAt: at })
          emit(ev, at)
        }
      }
      continue
    }

    if (type === 'user') {
      const msg = isObj(rec['message']) ? rec['message'] : rec
      const content = msg['content']
      const toolResults: Array<Record<string, unknown>> = []
      const textParts: string[] = []
      if (typeof content === 'string') {
        textParts.push(content)
      } else if (Array.isArray(content)) {
        for (const item of content) {
          if (!isObj(item)) continue
          if (item['type'] === 'tool_result') toolResults.push(item)
          else if (item['type'] === 'text' && typeof item['text'] === 'string') textParts.push(item['text'])
        }
      }
      for (const tr of toolResults) {
        const callId = String(tr['tool_use_id'] ?? `tr-${seq}`)
        const rawOut = typeof tr['content'] === 'string'
          ? tr['content']
          : Array.isArray(tr['content'])
            ? textOfContent(tr['content'])
            : JSON.stringify(tr['content'] ?? '')
        const bounded = rawOut ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
        emit({
          kind: 'tool_call_ended',
          callId,
          result: tr['is_error'] === true ? 'failed' : 'ok',
          ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
        }, at)
        const bgHint = pendingBgTools.get(callId)
        if (tr['is_error'] === true) {
          pendingBgTools.delete(callId)
        } else if (bgHint) {
          const parsedTid = extractBackgroundTaskIdFromResult(tr['content'], rawOut)
          if (parsedTid && !bgTracker.has(parsedTid) && !toolUseToTaskId.has(callId)) {
            toolUseToTaskId.set(callId, parsedTid)
            const ev = {
              kind: 'task_started',
              taskId: parsedTid,
              taskType: bgHint.taskType,
              ...(bgHint.nativeType ? { nativeType: bgHint.nativeType } : {}),
              ...(bgHint.description ? { description: bgHint.description } : {}),
              toolCallId: callId,
              background: true,
              ...(bgHint.persistent ? { persistent: true } : {}),
            }
            bgTracker.apply({ ...ev, receivedAt: at })
            emit(ev, at)
          }
        }
        const stopTarget = pendingStopTools.get(callId)
        pendingStopTools.delete(callId)
        if (stopTarget && tr['is_error'] !== true && bgTracker.has(stopTarget)) {
          const ev = { kind: 'task_ended', taskId: stopTarget, status: 'stopped' as const }
          bgTracker.apply({ ...ev, receivedAt: at })
          emit(ev, at)
        }
        turnLifecycle = 'working'
        yieldedMonitoring = false
      }
      const userText = textParts.join('\n').trim()
      if (userText.startsWith('[Request interrupted')) {
        if (openTurn) {
          emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } }, at)
          openTurn = false
        }
        turnLifecycle = 'interrupted'
        yieldedMonitoring = false
        continue
      }
      const taskNotif = parseTaskNotificationXml(userText)
      if (taskNotif) {
        if (taskNotif.status === 'completed' || taskNotif.status === 'failed' || taskNotif.status === 'stopped') {
          const ev = {
            kind: 'task_ended',
            taskId: taskNotif.taskId,
            status: taskNotif.status,
            ...(taskNotif.summary ? { summary: taskNotif.summary } : {}),
          }
          bgTracker.apply({ ...ev, receivedAt: at })
          emit(ev, at)
        }
        if (openTurn) {
          emit({ kind: 'turn_active' }, at)
        } else {
          emit({ kind: 'turn_started', trigger: 'task_notification' }, at)
          openTurn = true
        }
        turnLifecycle = 'working'
        yieldedMonitoring = false
        continue
      }
      if (
        userText
        && toolResults.length === 0
        && !CLAUDE_SYSTEM_PREFIXES.some((p) => userText.startsWith(p))
        && !userText.startsWith('<bash-input>')
      ) {
        firstUser ??= userText
        emit({ kind: 'user_message', input: userText, evidence: 'conversation' }, at)
        emit({ kind: 'turn_started', trigger: 'user' }, at)
        openTurn = true
        turnLifecycle = 'working'
        yieldedMonitoring = false
      }
      continue
    }

    if (type === 'assistant') {
      const msg = isObj(rec['message']) ? rec['message'] : rec
      const msgModel = str(msg['model'])
      if (msgModel && msgModel !== model) {
        model = msgModel
        emit({ kind: 'model', model: msgModel }, at)
      }
      if (!openTurn) {
        emit({ kind: 'turn_started' }, at)
        openTurn = true
      }
      const content = msg['content']
      if (typeof content === 'string' && content) {
        emit({ kind: 'text_delta', text: content }, at)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObj(block)) continue
          const bType = str(block['type'])
          if (bType === 'thinking' && typeof block['thinking'] === 'string' && block['thinking']) {
            emit({ kind: 'reasoning', content: { kind: 'text', text: block['thinking'] } }, at)
          } else if (bType === 'text' && typeof block['text'] === 'string' && block['text']) {
            emit({ kind: 'text_delta', text: block['text'] }, at)
          } else if (bType === 'tool_use') {
            const callId = String(block['id'] ?? `tu-${seq}`)
            const toolName = String(block['name'] ?? 'tool')
            const inputObj = block['input']
            const bgHint = detectBackgroundToolLaunch(callId, toolName, inputObj)
            if (bgHint) pendingBgTools.set(callId, bgHint)
            const stopTarget = detectBackgroundTaskStopCall(toolName, inputObj)
            if (stopTarget) pendingStopTools.set(callId, stopTarget)
            const canon = canonicalizeToolStart(toolName, inputObj)
            const inputStr = inputObj !== undefined && inputObj !== null ? JSON.stringify(inputObj) : undefined
            emit({
              kind: 'tool_call_started',
              callId,
              tool: toolName,
              toolKind: canon.toolKind,
              ...(canon.title ? { title: canon.title } : {}),
              ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
              ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
            }, at)
          }
        }
      }
      const rawUsage = isObj(msg['usage']) ? msg['usage'] : undefined
      if (rawUsage) {
        const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0)
        const inp = num(rawUsage['input_tokens'])
        const out = num(rawUsage['output_tokens'])
        const cacheCreate = num(rawUsage['cache_creation_input_tokens'])
        const cacheRead = num(rawUsage['cache_read_input_tokens'])
        const ctxTokens = inp + cacheCreate + cacheRead
        if (ctxTokens > 0) {
          emit({
            kind: 'usage',
            usage: {
              context: { tokens: ctxTokens, contextWindow: null, percent: null },
              tokens: {
                input: ctxTokens,
                output: out,
                ...(cacheRead > 0 ? { cacheRead } : {}),
                ...(cacheCreate > 0 ? { cacheWrite: cacheCreate } : {}),
              },
            },
          }, at)
        }
      }
      const cls = classifyClaudeAssistantLifecycle(msg)
      if (cls === 'completed' && bgTracker.hasFiniteBackgroundWork()) {
        const yieldMode = bgTracker.finiteLiveness() === 'working' ? 'background_agent' : 'monitoring'
        emit({ kind: 'turn_yielded', mode: yieldMode, activeTasks: bgTracker.finiteBackgroundCount() }, at)
        yieldedMonitoring = yieldMode === 'monitoring'
        turnLifecycle = 'working'
      } else if (cls !== undefined) {
        yieldedMonitoring = false
        turnLifecycle = cls
      }
    }
  }

  const now = opts.now ?? Date.now()
  const fileMtimeMs = opts.fileMtimeMs ?? safeStatMtimeMs(file)
  const hasBgMonitor = bgTracker.hasFiniteBackgroundWork()
  const recencyWindow = hasBgMonitor ? BG_MONITORING_RECENCY_MS : TRANSCRIPT_RUNNING_RECENCY_MS
  const isRecent = isFreshExternalActivity(now, recencyWindow, fileMtimeMs, lastAt)
  const keepOpen = opts.externalState === 'running'
    || opts.externalState === 'waiting_user'
    || (opts.externalState === undefined && (turnLifecycle === 'working' || hasBgMonitor) && openTurn && isRecent)

  const abnormalEof = !keepOpen && openTurn && turnLifecycle === 'working' && !isRecent
  const finalized = finalizeImportedEvents(events, {
    sessionId: opts.sessionId,
    streamId,
    fallbackAt: lastAt,
    keepOpenTurn: keepOpen,
    ...(abnormalEof ? { eofOutcome: { kind: 'aborted' as const } } : {}),
  })
  const inProgress = keepOpen && hasOpenRootTurn(finalized)
  const externalState: ExternalRunState = inProgress
    ? (opts.externalState === 'waiting_user' ? 'waiting_user' : 'running')
    : 'idle'
  const workingMode = inProgress && yieldedMonitoring && bgTracker.finiteLiveness() === 'monitoring'
    ? ('monitoring' as const)
    : undefined
  const finalTitle = clip((title ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const normCwd = normalizeImportedCwd(cwd)
  const paged = paginateDrafts(finalized, opts, fileTruncated)
  return {
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    inProgress,
    externalState,
    ...(workingMode ? { workingMode } : {}),
    ...paged,
  }
}

/** Parse a full Codex rollout JSONL file (v1 flat or v2 envelope) into idempotent `SessionEventDraft`s with live turn-lifecycle detection. */
export function importCodexRollout(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  const { lines, fileTruncated } = readBoundedLines(file)
  const streamId = `import:${opts.engineRef}`
  let seq = 0
  let title: string | undefined
  let firstUser: string | undefined
  let cwd: string | undefined
  let model: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let openTurn = false
  let lastUserEmitted = ''
  let lastAgentEmitted = ''
  let hasExplicitLifecycle = false
  let turnLifecycle: 'working' | 'completed' | 'interrupted' | undefined
  let openToolCalls = 0
  const events: SessionEventDraft[] = []

  const emit = (body: Record<string, unknown>, at?: number): void => {
    events.push({
      ...body,
      sessionId: opts.sessionId,
      agentPath: [],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft)
  }

  const emitUser = (text: string, at?: number): void => {
    const clean = text.trim()
    if (!clean || CODEX_NOISE_PREFIXES.some((n) => clean.startsWith(n))) return
    if (clean === lastUserEmitted && openTurn && lastAgentEmitted === '') return
    firstUser ??= clean
    lastUserEmitted = clean
    lastAgentEmitted = ''
    openToolCalls = 0
    emit({ kind: 'user_message', input: clean, evidence: 'conversation' }, at)
    emit({ kind: 'turn_started' }, at)
    openTurn = true
    turnLifecycle = 'working'
  }

  const emitAgent = (text: string, at?: number): void => {
    if (!text.trim()) return
    if (text === lastAgentEmitted) return
    if (!openTurn) {
      emit({ kind: 'turn_started' }, at)
      openTurn = true
    }
    lastAgentEmitted = text
    emit({ kind: 'text_delta', text }, at)
    if (!hasExplicitLifecycle && openToolCalls <= 0) {
      turnLifecycle = 'completed'
    }
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue

    const type = str(rec['type'])
    const payload = isObj(rec['payload']) ? rec['payload'] : undefined
    const at = toMs(rec['timestamp'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }

    if (type === 'session_meta' && payload) {
      cwd ??= str(payload['cwd'])
      model ??= str(payload['model'])
      const metaCreated = toMs(payload['timestamp'])
      if (metaCreated !== undefined) createdAt = createdAt === undefined ? metaCreated : Math.min(createdAt, metaCreated)
      title ??= str(payload['title']) ?? str(payload['name'])
      continue
    }
    if (type === undefined && str(rec['id'])) {
      cwd ??= str(rec['cwd'])
      const metaCreated = toMs(rec['timestamp'])
      if (metaCreated !== undefined) createdAt = createdAt === undefined ? metaCreated : Math.min(createdAt, metaCreated)
      continue
    }
    if (type === 'turn_context' && payload) {
      cwd ??= str(payload['cwd'])
      const m = str(payload['model'])
      if (m && m !== model) {
        model = m
        emit({ kind: 'model', model: m }, at)
      }
      continue
    }

    if (type === 'response_item' && payload) {
      const pType = str(payload['type'])
      if (pType === 'message') {
        const role = str(payload['role'])
        const text = textOfContent(payload['content'])
        if (role === 'user') emitUser(text, at)
        else if (role === 'assistant') emitAgent(text, at)
      } else if (pType === 'reasoning') {
        const summary = Array.isArray(payload['summary'])
          ? (payload['summary'] as unknown[]).filter(isObj).map((s) => str(s['text']) ?? '').filter(Boolean).join('\n')
          : textOfContent(payload['content'])
        if (summary) {
          if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
          emit({ kind: 'reasoning', content: { kind: 'text', text: summary } }, at)
          turnLifecycle = 'working'
        }
      } else if (pType === 'function_call' || pType === 'custom_tool_call' || pType === 'local_shell_call') {
        if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
        openToolCalls++
        turnLifecycle = 'working'
        const callId = str(payload['call_id']) ?? str(payload['id']) ?? `cx-${seq}`
        const toolName = str(payload['name']) ?? (pType === 'local_shell_call' ? 'shell' : 'tool')
        const rawArgs = payload['arguments'] ?? payload['input'] ?? payload['action']
        let parsedArgs: unknown = rawArgs
        if (typeof rawArgs === 'string') {
          try { parsedArgs = JSON.parse(rawArgs) } catch { parsedArgs = rawArgs }
        }
        const canon = canonicalizeToolStart(toolName, parsedArgs)
        const inputStr = typeof rawArgs === 'string' ? rawArgs : rawArgs !== undefined ? JSON.stringify(rawArgs) : undefined
        emit({
          kind: 'tool_call_started',
          callId,
          tool: toolName,
          toolKind: canon.toolKind,
          ...(canon.title ? { title: canon.title } : {}),
          ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
          ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
        }, at)
      } else if (pType === 'function_call_output' || pType === 'custom_tool_call_output' || pType === 'local_shell_call_output') {
        openToolCalls = Math.max(0, openToolCalls - 1)
        turnLifecycle = 'working'
        const callId = str(payload['call_id']) ?? str(payload['id']) ?? `cx-${seq}`
        const rawOut = typeof payload['output'] === 'string' ? payload['output'] : JSON.stringify(payload['output'] ?? '')
        const bounded = rawOut ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
        emit({
          kind: 'tool_call_ended',
          callId,
          result: payload['is_error'] === true ? 'failed' : 'ok',
          ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
        }, at)
      }
      continue
    }

    if (type === 'event_msg' && payload) {
      const pType = str(payload['type'])
      if (pType === 'task_started') {
        hasExplicitLifecycle = true
        turnLifecycle = 'working'
      } else if (pType === 'task_complete') {
        hasExplicitLifecycle = true
        turnLifecycle = 'completed'
        if (openTurn) {
          const err = payload['error']
          emit({
            kind: 'turn_ended',
            outcome: err != null
              ? { kind: 'failed', message: String(typeof err === 'string' ? err : JSON.stringify(err)).slice(0, 500) }
              : { kind: 'completed' },
          }, at)
          openTurn = false
          openToolCalls = 0
        }
      } else if (pType === 'turn_aborted') {
        hasExplicitLifecycle = true
        turnLifecycle = 'interrupted'
        if (openTurn) {
          emit({ kind: 'turn_ended', outcome: { kind: 'interrupted' } }, at)
          openTurn = false
          openToolCalls = 0
        }
      } else if (pType === 'user_message') emitUser(str(payload['message']) ?? '', at)
      else if (pType === 'agent_message') emitAgent(str(payload['message']) ?? '', at)
      else if (pType === 'agent_reasoning') {
        const txt = str(payload['text']) ?? str(payload['message'])
        if (txt) {
          if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
          emit({ kind: 'reasoning', content: { kind: 'text', text: txt } }, at)
          turnLifecycle = 'working'
        }
      } else if (pType === 'token_count') {
        const info = isObj(payload['info']) ? payload['info'] : undefined
        const lastUsage = info && isObj(info['last_token_usage'])
          ? info['last_token_usage']
          : info && isObj(info['total_token_usage'])
            ? info['total_token_usage']
            : undefined
        if (lastUsage) {
          const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined)
          const input = num(lastUsage['input_tokens']) ?? 0
          const output = num(lastUsage['output_tokens']) ?? 0
          const cached = num(lastUsage['cached_input_tokens'])
          const total = num(lastUsage['total_tokens']) ?? (input + output > 0 ? input + output : undefined)
          const win = num(info?.['model_context_window']) ?? null
          if (total !== undefined && total > 0) {
            const pct = win !== null && win > 0 ? Math.round((total / win) * 1000) / 10 : null
            emit({
              kind: 'usage',
              usage: {
                tokens: { input, output, ...(cached && cached > 0 ? { cached } : {}) },
                context: { tokens: total, contextWindow: win, percent: pct },
              },
            }, at)
          }
        }
      }
      continue
    }

    if (type === 'message') {
      const role = str(rec['role'])
      const text = textOfContent(rec['content'])
      if (role === 'user') emitUser(text, at)
      else if (role === 'assistant') emitAgent(text, at)
    }
  }

  const now = opts.now ?? Date.now()
  const fileMtimeMs = opts.fileMtimeMs ?? safeStatMtimeMs(file)
  const maxAgeMs = hasExplicitLifecycle ? CODEX_TASK_RUNNING_RECENCY_MS : TRANSCRIPT_RUNNING_RECENCY_MS
  const isRecent = isFreshExternalActivity(now, maxAgeMs, fileMtimeMs, lastAt)
  const keepOpen = opts.externalState === 'running'
    || opts.externalState === 'waiting_user'
    || (opts.externalState === undefined && turnLifecycle === 'working' && openTurn && isRecent)

  const abnormalEof = !keepOpen && openTurn && (turnLifecycle === 'interrupted' || (turnLifecycle === 'working' && !isRecent))
  const finalized = finalizeImportedEvents(events, {
    sessionId: opts.sessionId,
    streamId,
    fallbackAt: lastAt,
    keepOpenTurn: keepOpen,
    ...(abnormalEof ? { eofOutcome: { kind: 'aborted' as const } } : {}),
  })
  const inProgress = keepOpen && hasOpenRootTurn(finalized)
  const externalState: ExternalRunState = inProgress
    ? (opts.externalState === 'waiting_user' ? 'waiting_user' : 'running')
    : 'idle'
  const finalTitle = clip((title ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const normCwd = normalizeImportedCwd(cwd)
  const paged = paginateDrafts(finalized, opts, fileTruncated)
  return {
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    inProgress,
    externalState,
    ...paged,
  }
}

function extractAntigravityUserRequest(content: string): string {
  const opener = '<USER_REQUEST>'
  const start = content.indexOf(opener)
  if (start === -1) return content.trim()
  const bodyStart = start + opener.length
  const end = content.indexOf('</USER_REQUEST>', bodyStart)
  return (end === -1 ? content.slice(bodyStart) : content.slice(bodyStart, end)).trim()
}

/** Locate an Antigravity `transcript_full.jsonl` or `transcript.jsonl` file across Desktop & CLI stores. */
export function findAntigravityTranscriptFile(
  homeDir: string,
  engineRef: string,
  sourceStore?: string,
): string | undefined {
  if (!homeDir || !engineRef || engineRef.includes('/') || engineRef.includes('\\') || engineRef.includes('\0')) return undefined
  const stores = sourceStore === 'antigravity-cli'
    ? ['antigravity-cli', 'antigravity']
    : ['antigravity', 'antigravity-cli']
  for (const appData of stores) {
    const logsDir = join(homeDir, '.gemini', appData, 'brain', engineRef, '.system_generated', 'logs')
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const candidate = join(logsDir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

const AGY_BG_TASK_START_RE = /background task with task id:\s*([^\s\n]+)/gi
const AGY_BG_TASK_SENDER_RE = /sender=([^\s\]]+)/g
const AGY_BG_TASK_DONE_RE = /Task id "([^"]+)" finished/g

function extractAntigravityBgTaskIds(content: string): string[] {
  const out: string[] = []
  for (const m of content.matchAll(AGY_BG_TASK_START_RE)) {
    const id = m[1]?.trim()
    if (id) out.push(id)
  }
  return out
}

function extractAntigravityCompletedBgTaskIds(content: string): string[] {
  const seen = new Set<string>()
  for (const m of content.matchAll(AGY_BG_TASK_SENDER_RE)) {
    const id = m[1]?.trim()
    if (id) seen.add(id)
  }
  for (const m of content.matchAll(AGY_BG_TASK_DONE_RE)) {
    const id = m[1]?.trim()
    if (id) seen.add(id)
  }
  return [...seen]
}

function isAntigravityTaskFailure(content: string): boolean {
  const exitMatch = /Command exited with code\s+(\d+)/i.exec(content)
  if (exitMatch && Number(exitMatch[1]) !== 0) return true
  if (/failed with error|Tool execution failed/i.test(content)) return true
  return false
}

/**
 * Lightweight tail probe of an Antigravity `transcript*.jsonl` file used when `conversation_summaries.db`
 * lags behind recent writes to `transcript_full.jsonl`.
 */
function probeAntigravityTranscriptWorking(file: string): {
  working: boolean
  hasOpenBgTasks: boolean
  lastUserAt?: number
  lastAt?: number
} {
  try {
    const w = readJsonlWindow(file, 8_192, 65_536)
    const recs = w.tail.length > 0 ? w.tail : w.head
    let lastAt: number | undefined
    let lastUserAt: number | undefined
    let working = false
    const openBg = new Set<string>()
    for (const rec of recs) {
      if (!isObj(rec)) continue
      const src = str(rec['source'])
      const typ = str(rec['type'])
      const recStatus = (str(rec['status']) ?? '').toUpperCase()
      const at = parseTimestampMs(rec['created_at'])
      if (at !== undefined) lastAt = Math.max(lastAt ?? 0, at)
      const content = str(rec['content']) ?? str(rec['response']) ?? ''
      if ((src === 'USER_EXPLICIT' || src === 'USER') && (typ === 'USER_INPUT' || typ === 'REQUEST')) {
        openBg.clear()
        if (at !== undefined) lastUserAt = Math.max(lastUserAt ?? 0, at)
        working = true
      } else if (src === 'SYSTEM' && typ === 'SYSTEM_MESSAGE') {
        const doneIds = extractAntigravityCompletedBgTaskIds(content)
        for (const tid of doneIds) openBg.delete(tid)
        if (doneIds.length > 0) working = true
      } else if (src === 'MODEL' && typ === 'GENERIC') {
        working = true
        if (recStatus === 'RUNNING') {
          for (const tid of extractAntigravityBgTaskIds(content)) openBg.add(tid)
        }
      } else if (src === 'MODEL' && typ === 'PLANNER_RESPONSE') {
        const toolCalls = Array.isArray(rec['tool_calls']) ? rec['tool_calls'].filter(isObj) : []
        for (const tc of toolCalls) {
          if (str(tc['name']) === 'manage_task' && isObj(tc['args']) && str(tc['args']['Action']) === 'kill') {
            const target = str(tc['args']['TaskId'])
            if (target) {
              for (const tid of [...openBg]) {
                if (tid === target || tid.endsWith(`/${target}`)) openBg.delete(tid)
              }
            }
          }
        }
        if (toolCalls.length > 0 || recStatus === 'RUNNING' || openBg.size > 0) {
          working = true
        } else if (content.trim().length > 0) {
          working = false
        }
      }
    }
    return {
      working: working || openBg.size > 0,
      hasOpenBgTasks: openBg.size > 0,
      ...(lastUserAt !== undefined ? { lastUserAt } : {}),
      ...(lastAt !== undefined ? { lastAt } : {}),
    }
  } catch {
    return { working: false, hasOpenBgTasks: false }
  }
}

/** Parse an Antigravity `transcript.jsonl` / `transcript_full.jsonl` into deterministic `SessionEventDraft`s with live run-state detection. */
export function importAntigravityTranscript(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  const { lines, fileTruncated } = readBoundedLines(file)
  const streamId = `import:${opts.engineRef}`
  const now = opts.now ?? Date.now()
  const storeDir = inferAntigravityStoreDir(file)
  const summaryMeta = storeDir ? lookupAntigravitySummaryMeta(storeDir, opts.engineRef, now) : undefined
  let seq = 0
  let firstUser: string | undefined
  let cwd: string | undefined = summaryMeta?.cwd
  let model: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let lastUserAt: number | undefined
  let openTurn = false
  let transcriptWorking = false
  let hasFinalReplyAfterTools = false
  const pendingCalls: Array<{ callId: string; toolName: string; argsObj: unknown; isDaemon: boolean }> = []
  const openBgTasks = new Map<string, { callId: string; toolName: string; argsObj: unknown }>()
  const callMeta = new Map<string, { toolName: string; argsObj: unknown }>()
  const events: SessionEventDraft[] = []

  const emit = (body: Record<string, unknown>, at?: number): void => {
    events.push({
      ...body,
      sessionId: opts.sessionId,
      agentPath: [],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft)
  }

  const emitAttached = (body: Record<string, unknown>, at?: number): void => {
    const ev = {
      ...body,
      sessionId: opts.sessionId,
      agentPath: [],
      receivedAt: at ?? lastAt ?? Date.now(),
    } as unknown as SessionEventDraft
    attachToPrevSeqEvents.add(ev)
    events.push(ev)
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue

    const source = str(rec['source'])
    const type = str(rec['type'])
    const recStatus = (str(rec['status']) ?? '').toUpperCase()
    const at = parseTimestampMs(rec['created_at'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }

    if (!cwd || isRootLikeCwd(cwd)) {
      const recCwd = normalizeImportedCwd(rec['cwd'] ?? rec['workspace'])
        ?? (typeof rec['content'] === 'string' ? extractCwdFromAntigravityText(rec['content']) : undefined)
      if (recCwd && !isRootLikeCwd(recCwd)) cwd = recCwd
    }

    if ((source === 'USER_EXPLICIT' || source === 'USER') && (type === 'USER_INPUT' || type === 'REQUEST')) {
      const text = extractAntigravityUserRequest(str(rec['content']) ?? '')
      if (!text) continue
      // Drop any unmatched prior-turn pending calls / background tasks so the new turn's GENERIC steps cannot bind to them;
      // finalizeImportedEvents closes those prior calls cleanly at `(lastRealSeq, index: 1..k)` with derived diffs.
      pendingCalls.length = 0
      openBgTasks.clear()
      if (at !== undefined) lastUserAt = Math.max(lastUserAt ?? 0, at)
      firstUser ??= text
      emit({ kind: 'user_message', input: text, evidence: 'conversation' }, at)
      emit({ kind: 'turn_started' }, at)
      openTurn = true
      transcriptWorking = true
      hasFinalReplyAfterTools = false
      continue
    }

    if (source === 'SYSTEM' && type === 'SYSTEM_MESSAGE') {
      const content = str(rec['content']) ?? ''
      const completedIds = extractAntigravityCompletedBgTaskIds(content)
      if (completedIds.length > 0) {
        transcriptWorking = true
        const failed = isAntigravityTaskFailure(content)
        const bounded = content ? boundText(content, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
        for (const tid of completedIds) {
          const info = openBgTasks.get(tid)
          if (!info) continue
          openBgTasks.delete(tid)
          callMeta.delete(info.callId)
          const diffs = deriveDiffs(info.toolName, info.argsObj)
          emitAttached({
            kind: 'tool_call_ended',
            callId: info.callId,
            result: failed ? 'failed' : 'ok',
            ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
            ...(diffs.length > 0 ? { diff: diffs } : {}),
          }, at)
          emitAttached({
            kind: 'task_ended',
            taskId: tid,
            status: failed ? 'failed' : 'completed',
          }, at)
        }
      }
      continue
    }

    if (source === 'MODEL' && type === 'PLANNER_RESPONSE') {
      const recModel = str(rec['model'])
      if (recModel && recModel !== model) {
        model = recModel
        emit({ kind: 'model', model: recModel }, at)
      }
      if (!openTurn) {
        emit({ kind: 'turn_started' }, at)
        openTurn = true
      }
      const thinking = str(rec['thinking'])
      if (thinking) {
        emit({ kind: 'reasoning', content: { kind: 'text', text: thinking } }, at)
      }
      const content = str(rec['content']) ?? str(rec['response'])
      if (content) {
        emit({ kind: 'text_delta', text: content }, at)
      }
      const toolCalls = Array.isArray(rec['tool_calls']) ? rec['tool_calls'].filter(isObj) : []
      for (const rawCall of toolCalls) {
        const toolName = str(rawCall['name']) ?? 'tool'
        const callId = str(rawCall['id']) ?? `agy-${seq}`
        const argsObj = rawCall['args']
        const isDaemon = isObj(argsObj) && argsObj['IsDaemon'] === true
        if (toolName === 'manage_task' && isObj(argsObj) && str(argsObj['Action']) === 'kill') {
          const target = str(argsObj['TaskId'])
          if (target) {
            for (const [tid, info] of [...openBgTasks.entries()]) {
              if (tid === target || tid.endsWith(`/${target}`)) {
                openBgTasks.delete(tid)
                callMeta.delete(info.callId)
                emitAttached({ kind: 'tool_call_ended', callId: info.callId, result: 'ok' }, at)
              }
            }
          }
        }
        const canon = canonicalizeToolStart(toolName, argsObj)
        const inputStr = argsObj !== undefined && argsObj !== null ? JSON.stringify(argsObj) : undefined
        const meta = { toolName, argsObj }
        pendingCalls.push({ callId, ...meta, isDaemon })
        callMeta.set(callId, meta)
        emit({
          kind: 'tool_call_started',
          callId,
          tool: toolName,
          toolKind: canon.toolKind,
          ...(canon.title ? { title: canon.title } : {}),
          ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
          ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
        }, at)
      }
      if (toolCalls.length > 0 || recStatus === 'RUNNING') {
        transcriptWorking = true
        hasFinalReplyAfterTools = false
      } else if (content && content.trim().length > 0) {
        hasFinalReplyAfterTools = true
        transcriptWorking = openBgTasks.size > 0
      } else if (openBgTasks.size > 0) {
        transcriptWorking = true
      }
      continue
    }

    if (source === 'MODEL' && type === 'GENERIC') {
      transcriptWorking = true
      hasFinalReplyAfterTools = false
      if (pendingCalls.length > 0) {
        const pending = pendingCalls.shift()!
        const rawOut = str(rec['content']) ?? ''
        const bounded = rawOut ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
        const bgIds = recStatus === 'RUNNING' ? extractAntigravityBgTaskIds(rawOut) : []
        if (bgIds.length > 0 && !pending.isDaemon) {
          // Keep the tool open as `running` while the background task executes; `SYSTEM_MESSAGE` completion
          // will attach `tool_call_ended` at `(lastRealSeq, index: 1..k)` without shifting `nextRealSeq`.
          openBgTasks.set(bgIds[0]!, { callId: pending.callId, toolName: pending.toolName, argsObj: pending.argsObj })
          emit({
            kind: 'task_started',
            taskId: bgIds[0]!,
            taskType: 'shell',
            nativeType: 'background_shell',
            description: pending.toolName,
            toolCallId: pending.callId,
            background: true,
          }, at)
          emit({
            kind: 'tool_call_progress',
            callId: pending.callId,
            ...(bounded ? { output: bounded } : {}),
          }, at)
        } else {
          callMeta.delete(pending.callId)
          const diffs = deriveDiffs(pending.toolName, pending.argsObj)
          emit({
            kind: 'tool_call_ended',
            callId: pending.callId,
            result: recStatus === 'ERROR' ? 'failed' : 'ok',
            ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
            ...(diffs.length > 0 ? { diff: diffs } : {}),
          }, at)
        }
      }
    }
  }

  const fileMtimeMs = opts.fileMtimeMs ?? safeStatMtimeMs(file)
  const dbKilled = summaryMeta?.killed === true || summaryMeta?.killed === 1 || summaryMeta?.killed === '1'
  const dbState = summaryMeta
    ? resolveAntigravityDbState({
        status: summaryMeta.status,
        notFullyIdle: summaryMeta.notFullyIdle,
        killed: summaryMeta.killed,
        dbLastAt: summaryMeta.lastAt,
        transcriptAt: lastAt ?? fileMtimeMs,
        now,
      })
    : undefined
  const recentTranscript = isFreshExternalActivity(now, openBgTasks.size > 0 ? BG_MONITORING_RECENCY_MS : TRANSCRIPT_RUNNING_RECENCY_MS, fileMtimeMs, lastAt)
  const newTurnAfterDb = lastUserAt !== undefined && summaryMeta?.lastAt !== undefined && lastUserAt > summaryMeta.lastAt + 1_000
  const transcriptActiveNow = (transcriptWorking || pendingCalls.length > 0 || openBgTasks.size > 0) && openTurn && recentTranscript
  const resolvedState: ExternalRunState = opts.externalState
    ?? (dbKilled
      ? 'idle'
      : dbState === 'running' || dbState === 'waiting_user'
        ? dbState
        : (openBgTasks.size > 0 && openTurn && recentTranscript)
          ? 'running'
          : (newTurnAfterDb && transcriptActiveNow)
            ? 'running'
            : dbState ?? (transcriptActiveNow ? 'running' : 'idle'))
  const keepOpen = resolvedState === 'running' || resolvedState === 'waiting_user'

  const dbClaimedRunning = summaryMeta !== undefined && (
    (summaryMeta.status ?? '').toUpperCase().includes('RUNNING')
    || summaryMeta.notFullyIdle === true
    || summaryMeta.notFullyIdle === 1
    || summaryMeta.notFullyIdle === '1'
  )
  const abnormalEof = !keepOpen && openTurn && (
    dbKilled
    || (!hasFinalReplyAfterTools && (
      (dbClaimedRunning && dbState === 'idle')
      || ((transcriptWorking || pendingCalls.length > 0 || openBgTasks.size > 0) && !recentTranscript)
    ))
  )
  const finalized = finalizeImportedEvents(events, {
    sessionId: opts.sessionId,
    streamId,
    fallbackAt: lastAt,
    keepOpenTurn: keepOpen,
    ...(abnormalEof ? { eofOutcome: { kind: 'aborted' as const } } : {}),
    closeCallPayload: (callId) => {
      const info = callMeta.get(callId)
      if (!info) return undefined
      const diffs = deriveDiffs(info.toolName, info.argsObj)
      return diffs.length > 0 ? { diff: diffs } : undefined
    },
  })
  const inProgress = keepOpen && hasOpenRootTurn(finalized)
  const externalState: ExternalRunState = inProgress
    ? (resolvedState === 'waiting_user' ? 'waiting_user' : 'running')
    : 'idle'
  const finalTitle = clip(((summaryMeta?.title && summaryMeta.title !== '(untitled)' ? summaryMeta.title : undefined) ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const normCwd = normalizeImportedCwd(cwd)
  const paged = paginateDrafts(finalized, opts, fileTruncated)
  const effectiveLastAt = Math.max(lastAt ?? 0, summaryMeta?.lastAt ?? 0) || undefined
  const workingMode = inProgress && openBgTasks.size > 0 && hasFinalReplyAfterTools ? ('monitoring' as const) : undefined
  return {
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(effectiveLastAt !== undefined ? { lastAt: effectiveLastAt } : {}),
    inProgress,
    externalState,
    ...(workingMode ? { workingMode } : {}),
    ...paged,
  }
}

/** Locate a Gemini CLI `session-*.json` chat file under `~/.gemini/tmp/<hash>/chats`. */
export function findGeminiTranscriptFile(homeDir: string, engineRef: string): string | undefined {
  if (!homeDir || !engineRef || engineRef.includes('\0')) return undefined
  const tmpRoot = join(homeDir, '.gemini', 'tmp')
  if (!existsSync(tmpRoot)) return undefined
  let projDirs
  try { projDirs = readdirSync(tmpRoot, { withFileTypes: true }) } catch { return undefined }
  for (const proj of projDirs) {
    if (!proj.isDirectory()) continue
    const chatsDir = join(tmpRoot, proj.name, 'chats')
    if (!existsSync(chatsDir)) continue
    let files
    try { files = readdirSync(chatsDir).filter((f) => f.endsWith('.json')) } catch { continue }
    for (const f of files) {
      const full = join(chatsDir, f)
      if (basename(f, '.json') === engineRef || f.includes(engineRef)) return full
      try {
        const raw = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>
        if (str(raw['sessionId']) === engineRef) return full
      } catch { /* ignore */ }
    }
  }
  return undefined
}

/** Parse a Gemini CLI JSON session (`~/.gemini/tmp/<hash>/chats/session-*.json`) into `SessionEventDraft`s. */
export function importGeminiTranscript(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  let raw: Record<string, unknown>
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!isObj(parsed)) return { events: [], nextSourceSeq: Math.max(0, opts.afterSourceSeq ?? 0), hasMore: false, truncated: false }
    raw = parsed
  } catch {
    return { events: [], nextSourceSeq: Math.max(0, opts.afterSourceSeq ?? 0), hasMore: false, truncated: false }
  }

  const streamId = `import:${opts.engineRef}`
  let seq = 0
  let firstUser: string | undefined
  let model: string | undefined
  let createdAt = parseTimestampMs(raw['startTime'])
  let lastAt = parseTimestampMs(raw['lastUpdated'])
  let cwd: string | undefined
  try {
    const rootMarker = join(dirname(dirname(file)), '.project_root')
    if (existsSync(rootMarker)) {
      const p = readFileSync(rootMarker, 'utf8').trim()
      if (p) cwd = p
    }
  } catch { /* ignore */ }

  const events: SessionEventDraft[] = []
  let openTurn = false
  const emit = (body: Record<string, unknown>, at?: number): void => {
    events.push({
      ...body,
      sessionId: opts.sessionId,
      agentPath: [],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft)
  }

  const messages = Array.isArray(raw['messages']) ? raw['messages'] : []
  for (const item of messages) {
    if (!isObj(item)) continue
    const mType = str(item['type']) ?? str(item['role'])
    const at = parseTimestampMs(item['timestamp'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }
    const text = typeof item['content'] === 'string'
      ? item['content'].trim()
      : textOfContent(item['content']).trim()

    if (mType === 'user') {
      if (!text) continue
      if (openTurn) {
        emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, at)
        openTurn = false
      }
      firstUser ??= text
      emit({ kind: 'user_message', input: text, evidence: 'conversation' }, at)
      emit({ kind: 'turn_started' }, at)
      openTurn = true
      continue
    }

    if (mType === 'gemini' || mType === 'assistant' || mType === 'model') {
      const recModel = str(item['model'])
      if (recModel && recModel !== model) {
        model = recModel
        emit({ kind: 'model', model: recModel }, at)
      }
      if (!openTurn) {
        emit({ kind: 'turn_started' }, at)
        openTurn = true
      }
      if (Array.isArray(item['thoughts'])) {
        const thoughtText = (item['thoughts'] as unknown[])
          .map((th) => isObj(th) ? [str(th['subject']), str(th['description'])].filter(Boolean).join(': ') : typeof th === 'string' ? th : '')
          .filter(Boolean)
          .join('\n')
        if (thoughtText) emit({ kind: 'reasoning', content: { kind: 'text', text: thoughtText } }, at)
      }
      if (Array.isArray(item['toolCalls'])) {
        for (const tc of item['toolCalls']) {
          if (!isObj(tc)) continue
          const callId = str(tc['id']) ?? `gem-${seq}`
          const toolName = str(tc['name']) ?? 'tool'
          const argsObj = tc['args']
          const canon = canonicalizeToolStart(toolName, argsObj)
          const inputStr = argsObj !== undefined && argsObj !== null ? JSON.stringify(argsObj) : undefined
          emit({
            kind: 'tool_call_started',
            callId,
            tool: toolName,
            toolKind: canon.toolKind,
            ...(canon.title ? { title: canon.title } : {}),
            ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
            ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
          }, at)
          const rawRes = tc['resultDisplay'] ?? tc['result']
          const outText = typeof rawRes === 'string' ? rawRes : rawRes !== undefined ? JSON.stringify(rawRes) : ''
          const bounded = outText ? boundText(outText, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
          emit({
            kind: 'tool_call_ended',
            callId,
            result: str(tc['status']) === 'error' ? 'failed' : 'ok',
            ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
          }, at)
        }
      }
      if (text) emit({ kind: 'text_delta', text }, at)
    }
  }

  if (openTurn) emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, lastAt)
  const finalized = finalizeImportedEvents(events, { sessionId: opts.sessionId, streamId, fallbackAt: lastAt })
  const title = clip((str(raw['title']) ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const normCwd = normalizeImportedCwd(cwd)
  const paged = paginateDrafts(finalized, opts, false)
  return {
    ...(title ? { title } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    ...paged,
  }
}

/**
 * Parse a generic role-based JSONL transcript (Cursor `agent-transcripts`, Factory Droid, Copilot, OMP/Pi)
 * into deterministic `SessionEventDraft`s.
 */
export function importSimpleRoleJsonlTranscript(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  const { lines, fileTruncated } = readBoundedLines(file)
  const streamId = `import:${opts.engineRef}`
  let seq = 0
  let title: string | undefined
  let firstUser: string | undefined
  let cwd: string | undefined
  let model: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let openTurn = false
  const events: SessionEventDraft[] = []

  const emit = (body: Record<string, unknown>, at?: number): void => {
    events.push({
      ...body,
      sessionId: opts.sessionId,
      agentPath: [],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft)
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue

    cwd ??= str(rec['cwd']) ?? str(rec['workingDirectory']) ?? str(rec['directory'])
    title ??= str(rec['title']) ?? str(rec['summary'])
    const at = parseTimestampMs(rec['timestamp'] ?? rec['createdAt'] ?? rec['created_at'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }

    const msgObj = isObj(rec['message']) ? rec['message'] : isObj(rec['data']) ? rec['data'] : rec
    const role = str(msgObj['role']) ?? str(rec['role']) ?? (str(rec['type']) === 'user' || str(rec['type']) === 'assistant' ? str(rec['type']) : undefined)
    const text = textOfContent(msgObj['content'] ?? rec['content'] ?? msgObj['text'] ?? rec['text']).trim()
    if (!role || !text) continue

    if (role === 'user') {
      if (openTurn) {
        emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, at)
        openTurn = false
      }
      firstUser ??= text
      emit({ kind: 'user_message', input: text, evidence: 'conversation' }, at)
      emit({ kind: 'turn_started' }, at)
      openTurn = true
    } else if (role === 'assistant' || role === 'model') {
      const m = str(msgObj['model']) ?? str(rec['model'])
      if (m && m !== model) {
        model = m
        emit({ kind: 'model', model: m }, at)
      }
      if (!openTurn) {
        emit({ kind: 'turn_started' }, at)
        openTurn = true
      }
      emit({ kind: 'text_delta', text }, at)
    }
  }

  if (openTurn) emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, lastAt)
  const finalized = finalizeImportedEvents(events, { sessionId: opts.sessionId, streamId, fallbackAt: lastAt })
  const finalTitle = clip((title ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const normCwd = normalizeImportedCwd(cwd)
  const paged = paginateDrafts(finalized, opts, fileTruncated)
  return {
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    ...paged,
  }
}

/** Import an OpenCode / Kilo / MiMo session from on-disk v1 JSON (`storage/message` + `storage/part`) or v2 SQLite (`opencode.db`). */
export function importOpenCodeStoreTranscript(
  shareDir: string,
  engineRef: string,
  opts: TranscriptImportOptions,
): ImportedHistoryBatch | undefined {
  if (!shareDir || !engineRef || !existsSync(shareDir)) return undefined

  const streamId = `import:${opts.engineRef}`
  let seq = 0
  let title: string | undefined
  let cwd: string | undefined
  let model: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let openTurn = false
  const events: SessionEventDraft[] = []

  const emit = (body: Record<string, unknown>, at?: number): void => {
    events.push({
      ...body,
      sessionId: opts.sessionId,
      agentPath: [],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft)
  }

  // 1. Try SQLite (`opencode.db` / `kilo.db`) first if present
  const DbCtor = getSyncSqlite()
  for (const dbName of ['opencode.db', 'kilo.db']) {
    const dbPath = join(shareDir, dbName)
    if (!DbCtor || !existsSync(dbPath)) continue
    let db: SyncSqliteDb | undefined
    try {
      db = new DbCtor(dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 3000')
      for (const sessTable of ['session_v2', 'session']) {
        if (!sqliteHasTable(db, sessTable)) continue
        const sCols = sqliteColumns(db, sessTable)
        if (!sCols.has('id')) continue
        const sRow = db.prepare(`SELECT * FROM ${sessTable} WHERE id = ?`).get(engineRef)
        if (!sRow) continue
        title ??= str(sRow['title'])
        cwd ??= str(sRow['directory'])
        createdAt ??= parseTimestampMs(sRow['time_created'])
        lastAt ??= parseTimestampMs(sRow['time_updated'])
      }
      if (sqliteHasTable(db, 'message') && sqliteHasTable(db, 'part')) {
        const msgRows = db.prepare(`SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC`).all(engineRef)
        if (msgRows.length > 0) {
          const partStmt = db.prepare(`SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC`)
          for (const mr of msgRows) {
            const msgId = str(mr['id'])
            if (!msgId) continue
            const at = parseTimestampMs(mr['time_created'])
            let mData: Record<string, unknown> = {}
            try { const p = JSON.parse(String(mr['data'] ?? '{}')); if (isObj(p)) mData = p } catch { /* ignore */ }
            const role = str(mData['role'])
            const pRows = partStmt.all(msgId)
            const texts: string[] = []
            for (const pr of pRows) {
              try {
                const pd = JSON.parse(String(pr['data'] ?? '{}'))
                if (isObj(pd) && pd['type'] === 'text' && typeof pd['text'] === 'string' && pd['text'].trim()) {
                  texts.push(pd['text'])
                }
              } catch { /* ignore */ }
            }
            const joined = texts.join('\n').trim()
            if (!joined) continue
            if (role === 'user') {
              if (openTurn) { emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, at); openTurn = false }
              emit({ kind: 'user_message', input: joined, evidence: 'conversation' }, at)
              emit({ kind: 'turn_started' }, at)
              openTurn = true
            } else if (role === 'assistant') {
              const m = str(mData['modelID']) ?? str(mData['model'])
              if (m && m !== model) { model = m; emit({ kind: 'model', model: m }, at) }
              if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
              emit({ kind: 'text_delta', text: joined }, at)
            }
          }
          if (openTurn) emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, lastAt)
          const finalized = finalizeImportedEvents(events, { sessionId: opts.sessionId, streamId, fallbackAt: lastAt })
          const normCwd = normalizeImportedCwd(cwd)
          return {
            ...(title ? { title } : {}),
            ...(normCwd ? { cwd: normCwd } : {}),
            ...(model ? { model } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
            ...(lastAt !== undefined ? { lastAt } : {}),
            ...paginateDrafts(finalized, opts, false),
          }
        }
      }
    } catch { /* fall back to JSON store */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  // 2. Try v1 JSON message/part directories
  const msgDir = join(shareDir, 'storage', 'message', engineRef)
  if (!existsSync(msgDir)) return undefined
  let msgFiles: string[]
  try { msgFiles = readdirSync(msgDir).filter((f) => f.endsWith('.json')) } catch { return undefined }
  const msgs: Array<{ id: string; role?: string; createdAt?: number; model?: string }> = []
  for (const f of msgFiles) {
    try {
      const raw = JSON.parse(readFileSync(join(msgDir, f), 'utf8')) as unknown
      if (!isObj(raw)) continue
      const id = str(raw['id']) ?? basename(f, '.json')
      const time = isObj(raw['time']) ? raw['time'] : undefined
      msgs.push({
        id,
        role: str(raw['role']),
        createdAt: parseTimestampMs(time?.['created'] ?? raw['createdAt']),
        model: str(raw['modelID']) ?? str(raw['model']),
      })
    } catch { /* ignore */ }
  }
  msgs.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  for (const m of msgs) {
    const partDir = join(shareDir, 'storage', 'part', m.id)
    const texts: string[] = []
    if (existsSync(partDir)) {
      let partFiles: string[] = []
      try { partFiles = readdirSync(partDir).filter((f) => f.endsWith('.json')).sort() } catch { /* ignore */ }
      for (const pf of partFiles) {
        try {
          const pd = JSON.parse(readFileSync(join(partDir, pf), 'utf8')) as unknown
          if (isObj(pd) && pd['type'] === 'text' && typeof pd['text'] === 'string' && pd['text'].trim()) {
            texts.push(pd['text'])
          }
        } catch { /* ignore */ }
      }
    }
    const joined = texts.join('\n').trim()
    if (!joined) continue
    if (m.createdAt !== undefined) {
      createdAt = createdAt === undefined ? m.createdAt : Math.min(createdAt, m.createdAt)
      lastAt = lastAt === undefined ? m.createdAt : Math.max(lastAt, m.createdAt)
    }
    if (m.role === 'user') {
      if (openTurn) { emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, m.createdAt); openTurn = false }
      emit({ kind: 'user_message', input: joined, evidence: 'conversation' }, m.createdAt)
      emit({ kind: 'turn_started' }, m.createdAt)
      openTurn = true
    } else if (m.role === 'assistant') {
      if (m.model && m.model !== model) { model = m.model; emit({ kind: 'model', model: m.model }, m.createdAt) }
      if (!openTurn) { emit({ kind: 'turn_started' }, m.createdAt); openTurn = true }
      emit({ kind: 'text_delta', text: joined }, m.createdAt)
    }
  }
  if (events.length === 0) return undefined
  if (openTurn) emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, lastAt)
  const finalized = finalizeImportedEvents(events, { sessionId: opts.sessionId, streamId, fallbackAt: lastAt })
  const normCwd = normalizeImportedCwd(cwd)
  return {
    ...(title ? { title } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    ...paginateDrafts(finalized, opts, false),
  }
}

function scanAntigravityAppDataStore(
  storeDir: string,
  sourceStore: string,
  sourceLabel: string,
  maxItems: number,
): DiscoveredSession[] {
  if (!existsSync(storeDir)) return []
  const byId = new Map<string, DiscoveredSession>()
  const convDir = join(storeDir, 'conversations')
  const brainDir = join(storeDir, 'brain')

  const hasLocalData = (id: string): { hasDb: boolean; transcriptFile?: string } => {
    const hasDb = existsSync(join(convDir, `${id}.db`))
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const tf = join(brainDir, id, '.system_generated', 'logs', name)
      if (existsSync(tf)) return { hasDb, transcriptFile: tf }
    }
    return { hasDb }
  }

  // 1. Read-only query on `conversation_summaries.db`
  const dbPath = join(storeDir, 'conversation_summaries.db')
  const DbCtor = existsSync(dbPath) ? getSyncSqlite() : null
  if (DbCtor && existsSync(dbPath)) {
    let db: SyncSqliteDb | undefined
    try {
      db = new DbCtor(dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 3000')
      if (sqliteHasTable(db, 'conversation_summaries')) {
        const cols = sqliteColumns(db, 'conversation_summaries')
        if (cols.has('conversation_id')) {
          const sel = [
            'conversation_id', 'title', 'preview', 'step_count', 'last_modified_time',
            'workspace_uris', 'parent_conversation_id', 'nesting_depth', 'last_user_input_time',
            'created_time', 'created_at', 'start_time',
            'status', 'not_fully_idle', 'killed',
          ].filter((c) => cols.has(c))
          const wheres: string[] = []
          if (cols.has('parent_conversation_id')) wheres.push(`COALESCE(parent_conversation_id, '') = ''`)
          if (cols.has('nesting_depth')) wheres.push(`COALESCE(nesting_depth, 0) = 0`)
          if (cols.has('step_count')) wheres.push(`COALESCE(step_count, 0) > 0`)
          const whereSql = wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : ''
          const orderCol = cols.has('last_modified_time') ? 'last_modified_time' : 'rowid'
          const rows = db.prepare(`SELECT ${sel.join(', ')} FROM conversation_summaries ${whereSql} ORDER BY ${orderCol} DESC LIMIT ?`).all(maxItems * 2)
          const now = Date.now()
          for (const r of rows) {
            const id = str(r['conversation_id'])
            if (!id) continue
            const local = hasLocalData(id)
            // Only emit sessions whose actual conversation DB or transcript lives in this app-data-dir
            // (prevents antigravity-cli synced summary index from duplicating Desktop-only sessions).
            if (!local.hasDb && !local.transcriptFile) continue
            const rawTitle = str(r['title']) ?? str(r['preview']) ?? '(untitled)'
            const cwd = parseWorkspaceUris(r['workspace_uris'])
            const dbCreatedAt = parseTimestampMs(r['created_time']) ?? parseTimestampMs(r['created_at']) ?? parseTimestampMs(r['start_time'])
            const dbLastAt = parseTimestampMs(r['last_modified_time']) ?? parseTimestampMs(r['last_user_input_time'])
            const tfMtime = local.transcriptFile ? safeStatMtimeMs(local.transcriptFile) : undefined
            const killed = r['killed'] === true || r['killed'] === 1 || r['killed'] === '1'
            let externalState = resolveAntigravityDbState({
              status: typeof r['status'] === 'string' ? r['status'] : undefined,
              notFullyIdle: r['not_fully_idle'],
              killed: r['killed'],
              dbLastAt,
              transcriptAt: tfMtime,
              now,
            })
            let probedLastAt: number | undefined
            // When a transcript file was modified recently (within 5 min), probe its tail so lagging
            // `conversation_summaries.db` rows never hide open background tasks or a newly-started Turn 2.
            if (
              !killed
              && externalState !== 'running'
              && externalState !== 'waiting_user'
              && local.transcriptFile
              && tfMtime !== undefined
              && now - tfMtime <= TRANSCRIPT_RUNNING_RECENCY_MS
            ) {
              const probed = probeAntigravityTranscriptWorking(local.transcriptFile)
              probedLastAt = probed.lastAt
              const newTurnAfterDb = probed.lastUserAt !== undefined
                && (dbLastAt === undefined || probed.lastUserAt > dbLastAt + 1_000)
              if (
                (probed.hasOpenBgTasks || (newTurnAfterDb && probed.working))
                && isFreshExternalActivity(now, TRANSCRIPT_RUNNING_RECENCY_MS, tfMtime, probed.lastAt)
              ) {
                externalState = 'running'
              }
            }
            const lastAt = Math.max(
              dbLastAt ?? 0,
              tfMtime !== undefined ? Math.round(tfMtime) : 0,
              probedLastAt ?? 0,
            ) || undefined
            byId.set(id, {
              engine: 'antigravity',
              engineRef: id,
              ...(cwd ? { cwd } : {}),
              title: clip(rawTitle.replace(/\s+/g, ' ').trim(), 200),
              ...(dbCreatedAt !== undefined ? { createdAt: dbCreatedAt } : {}),
              ...(lastAt !== undefined ? { lastAt } : {}),
              ...(externalState !== undefined ? { externalState } : {}),
              startedBy: 'device',
              file: local.transcriptFile ?? join(convDir, `${id}.db`),
              recent: [],
              skippedLines: 0,
              format: 'antigravity-sqlite',
              sourceStore,
              sourceLabel,
              canImportHistory: true,
            })
          }
        }
      }
    } catch { /* fallback to brain/ scan below */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  // 2. Fallback / supplement from `brain/<id>/.system_generated/logs/transcript*.jsonl` when DB is absent
  if (byId.size === 0 && existsSync(brainDir)) {
    let entries: Dirent[] = []
    try { entries = readdirSync(brainDir, { withFileTypes: true }) } catch { entries = [] }
    for (const e of entries) {
      if (!e.isDirectory() || byId.size >= maxItems * 2) continue
      const id = e.name
      const logsDir = join(brainDir, id, '.system_generated', 'logs')
      const tf = existsSync(join(logsDir, 'transcript_full.jsonl'))
        ? join(logsDir, 'transcript_full.jsonl')
        : existsSync(join(logsDir, 'transcript.jsonl'))
          ? join(logsDir, 'transcript.jsonl')
          : undefined
      if (!tf) continue
      try {
        const st = statSync(tf)
        const w = readJsonlWindow(tf, 32_768, 8_192)
        let firstUser: string | undefined
        let cwd: string | undefined
        let parsedCreatedAt: number | undefined
        let parsedLastAt: number | undefined
        let transcriptWorking = false
        for (const rec of w.head) {
          if (!isObj(rec)) continue
          if (!cwd || isRootLikeCwd(cwd)) {
            const c = normalizeImportedCwd(rec['cwd'] ?? rec['workspace'])
              ?? (typeof rec['content'] === 'string' ? extractCwdFromAntigravityText(rec['content']) : undefined)
            if (c && !isRootLikeCwd(c)) cwd = c
          }
          const src = str(rec['source'])
          const typ = str(rec['type'])
          const at = parseTimestampMs(rec['created_at'])
          if (at !== undefined) {
            parsedCreatedAt = parsedCreatedAt === undefined ? at : Math.min(parsedCreatedAt, at)
            parsedLastAt = Math.max(parsedLastAt ?? 0, at)
          }
          if (!firstUser && (src === 'USER_EXPLICIT' || src === 'USER') && (typ === 'USER_INPUT' || typ === 'REQUEST')) {
            const text = extractAntigravityUserRequest(str(rec['content']) ?? '')
            if (text) firstUser = text
          }
        }
        const probed = probeAntigravityTranscriptWorking(tf)
        if (probed.lastAt !== undefined) parsedLastAt = Math.max(parsedLastAt ?? 0, probed.lastAt)
        transcriptWorking = probed.working
        if (!firstUser) continue
        const lastAt = Math.max(parsedLastAt ?? 0, Math.round(st.mtimeMs)) || Math.round(st.mtimeMs)
        const externalState: ExternalRunState = transcriptWorking
          && isFreshExternalActivity(Date.now(), TRANSCRIPT_RUNNING_RECENCY_MS, st.mtimeMs, parsedLastAt)
          ? 'running'
          : 'idle'
        byId.set(id, {
          engine: 'antigravity',
          engineRef: id,
          ...(cwd ? { cwd } : {}),
          title: clip(firstUser.replace(/\s+/g, ' ').trim(), 200),
          ...(parsedCreatedAt !== undefined ? { createdAt: parsedCreatedAt } : {}),
          lastAt,
          externalState,
          startedBy: 'device',
          file: tf,
          recent: [],
          skippedLines: 0,
          format: 'antigravity-jsonl',
          sourceStore,
          sourceLabel,
          canImportHistory: true,
        })
      } catch { /* skip unreadable */ }
    }
  }

  return [...byId.values()]
    .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
    .slice(0, maxItems)
}

function scanOpenCodeLikeStore(opts: {
  shareDir: string
  engines: readonly string[]
  sourceStore: string
  sourceLabel: string
  dbFiles?: readonly string[]
  maxPerAgent: number
}): DiscoveredSession[] {
  if (!existsSync(opts.shareDir)) return []
  const byId = new Map<string, Omit<DiscoveredSession, 'engine'>>()

  // 1. SQLite store (`opencode.db`, `kilo.db` — supports both OpenCode v1 `session` and v2 `session_v2`)
  const DbCtor = getSyncSqlite()
  for (const dbName of opts.dbFiles ?? []) {
    const dbPath = join(opts.shareDir, dbName)
    if (!DbCtor || !existsSync(dbPath)) continue
    let db: SyncSqliteDb | undefined
    try {
      db = new DbCtor(dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 3000')
      for (const table of ['session_v2', 'session']) {
        if (!sqliteHasTable(db, table)) continue
        const cols = sqliteColumns(db, table)
        if (!cols.has('id')) continue
        const sel = ['id', 'title', 'directory', 'time_created', 'time_updated'].filter((c) => cols.has(c))
        const wheres: string[] = []
        if (cols.has('parent_id')) wheres.push('parent_id IS NULL')
        if (cols.has('time_archived')) wheres.push('time_archived IS NULL')
        const whereSql = wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : ''
        const orderCol = cols.has('time_updated') ? 'time_updated' : cols.has('time_created') ? 'time_created' : 'rowid'
        const rows = db.prepare(`SELECT ${sel.join(', ')} FROM ${table} ${whereSql} ORDER BY ${orderCol} DESC LIMIT ?`).all(opts.maxPerAgent)
        for (const r of rows) {
          const id = str(r['id'])
          if (!id || byId.has(id)) continue
          const createdAt = parseTimestampMs(r['time_created'])
          const lastAt = parseTimestampMs(r['time_updated']) ?? createdAt
          const cwd = str(r['directory'])
          const title = clip((str(r['title']) ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
          byId.set(id, {
            engineRef: id,
            ...(cwd ? { cwd } : {}),
            title,
            ...(createdAt !== undefined ? { createdAt } : {}),
            ...(lastAt !== undefined ? { lastAt } : {}),
            startedBy: 'device',
            file: dbPath,
            recent: [],
            skippedLines: 0,
            format: 'opencode-sqlite',
            sourceStore: opts.sourceStore,
            sourceLabel: opts.sourceLabel,
            canImportHistory: true,
          })
        }
      }
    } catch { /* fall through to JSON */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  // 2. JSON session store (`storage/session/<project>/<ses_...>.json`)
  const sessRoot = join(opts.shareDir, 'storage', 'session')
  if (existsSync(sessRoot)) {
    const walk = (dir: string, depth: number): void => {
      if (depth > 3 || byId.size >= opts.maxPerAgent * 2) return
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const full = join(dir, e.name)
        if (e.isDirectory()) walk(full, depth + 1)
        else if (e.isFile() && e.name.endsWith('.json')) {
          try {
            const raw = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>
            if (raw['parentID'] || raw['parent_id']) continue
            const id = str(raw['id']) ?? basename(full, '.json')
            if (byId.has(id)) continue
            const time = isObj(raw['time']) ? raw['time'] : undefined
            const createdAt = toMs(time?.['created'] ?? raw['createdAt'])
            const lastAt = toMs(time?.['updated'] ?? raw['updatedAt']) ?? Math.round(statSync(full).mtimeMs)
            const title = clip((str(raw['title']) ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
            const cwd = str(raw['directory']) ?? str(raw['cwd'])
            byId.set(id, {
              engineRef: id,
              ...(cwd ? { cwd } : {}),
              title,
              ...(createdAt !== undefined ? { createdAt } : {}),
              lastAt,
              startedBy: 'device',
              file: full,
              recent: [],
              skippedLines: 0,
              format: 'opencode-json',
              sourceStore: opts.sourceStore,
              sourceLabel: opts.sourceLabel,
              canImportHistory: true,
            })
          } catch { /* skip corrupt entry */ }
        }
      }
    }
    walk(sessRoot, 0)
  }

  const sorted = [...byId.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, opts.maxPerAgent)
  const out: DiscoveredSession[] = []
  for (const engine of opts.engines) {
    for (const s of sorted) out.push({ ...s, engine })
  }
  return out
}

function scanSimpleJsonlFiles(opts: {
  engine: string
  files: readonly string[]
  sourceStore: string
  sourceLabel: string
  maxPerAgent: number
}): DiscoveredSession[] {
  const withStat = opts.files
    .map((file) => {
      try { return { file, mtimeMs: statSync(file).mtimeMs } } catch { return undefined }
    })
    .filter((x): x is { file: string; mtimeMs: number } => x !== undefined)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, opts.maxPerAgent)

  const out: DiscoveredSession[] = []
  for (const { file, mtimeMs } of withStat) {
    try {
      const w = readJsonlWindow(file, 32_768, 8_192)
      let id: string | undefined
      let cwd: string | undefined
      let title: string | undefined
      let firstUser: string | undefined
      let createdAt: number | undefined
      let lastAt: number | undefined
      for (const rec of [...w.head, ...w.tail]) {
        if (!isObj(rec)) continue
        id ??= str(rec['sessionId']) ?? str(rec['session_id']) ?? str(rec['id'])
        cwd ??= str(rec['cwd']) ?? str(rec['workingDirectory']) ?? str(rec['directory'])
        const at = parseTimestampMs(rec['timestamp'] ?? rec['createdAt'] ?? rec['created_at'])
        if (at !== undefined) {
          createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
          lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
        }
        if (str(rec['type']) === 'summary' && str(rec['summary'])) title ??= str(rec['summary'])
        if (str(rec['title'])) title ??= str(rec['title'])
        const msgObj = isObj(rec['message']) ? rec['message'] : isObj(rec['data']) ? rec['data'] : rec
        const role = str(msgObj['role']) ?? str(rec['role']) ?? (str(rec['type']) === 'user' ? 'user' : undefined)
        if (role === 'user' && !firstUser) {
          const text = textOfContent(msgObj['content'] ?? rec['content'] ?? msgObj['text'] ?? rec['text']).trim()
          if (text && !CLAUDE_SYSTEM_PREFIXES.some((p) => text.startsWith(p))) firstUser = text
        }
      }
      const engineRef = id ?? basename(file, '.jsonl')
      out.push({
        engine: opts.engine,
        engineRef,
        ...(cwd ? { cwd } : {}),
        title: clip((title ?? firstUser ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200),
        ...(createdAt !== undefined ? { createdAt } : {}),
        lastAt: lastAt ?? Math.round(mtimeMs),
        startedBy: 'device',
        file,
        recent: [],
        skippedLines: w.skipped,
        format: 'simple-jsonl',
        sourceStore: opts.sourceStore,
        sourceLabel: opts.sourceLabel,
        canImportHistory: true,
      })
    } catch { /* skip unreadable */ }
  }
  return out
}

/** Locate an on-disk transcript file for native ACP stores when ACP `session/load` is unavailable or fails. */
export function findNativeAcpTranscriptFile(
  homeDir: string,
  agentId: string,
  engineRef: string,
  sourceStore?: string,
): { file: string; kind: 'claude' | 'antigravity' | 'gemini' | 'opencode-dir' | 'simple-jsonl' } | undefined {
  if (!homeDir || !engineRef || engineRef.includes('\0')) return undefined
  if (agentId === 'antigravity') {
    const f = findAntigravityTranscriptFile(homeDir, engineRef, sourceStore)
    return f ? { file: f, kind: 'antigravity' } : undefined
  }
  if (agentId === 'codebuddy' || agentId === 'qwen-code' || agentId === 'qoder') {
    const dirName = agentId === 'codebuddy' ? '.codebuddy' : agentId === 'qwen-code' ? '.qwen' : '.qoder'
    const f = findClaudeTranscriptFile(join(homeDir, dirName), engineRef)
    return f ? { file: f, kind: 'claude' } : undefined
  }
  if (agentId === 'gemini') {
    const f = findGeminiTranscriptFile(homeDir, engineRef)
    return f ? { file: f, kind: 'gemini' } : undefined
  }
  if (agentId === 'opencode' || agentId === 'opencode2') {
    const d = join(homeDir, '.local', 'share', 'opencode')
    return existsSync(d) ? { file: d, kind: 'opencode-dir' } : undefined
  }
  if (agentId === 'kilo') {
    const d = join(homeDir, '.local', 'share', 'kilo')
    return existsSync(d) ? { file: d, kind: 'opencode-dir' } : undefined
  }
  if (agentId === 'mimo') {
    const d = join(homeDir, '.local', 'share', 'mimocode')
    return existsSync(d) ? { file: d, kind: 'opencode-dir' } : undefined
  }
  const simpleRoots: Record<string, string[]> = {
    cursor: [join(homeDir, '.cursor', 'projects')],
    droid: [join(homeDir, '.factory', 'sessions'), join(homeDir, '.factory', 'projects')],
    copilot: [join(homeDir, '.copilot', 'session-state')],
    omp: [join(homeDir, '.omp', 'agent', 'sessions'), join(homeDir, '.pi', 'agent', 'sessions')],
  }
  const roots = simpleRoots[agentId]
  if (roots) {
    const target = `${engineRef}.jsonl`
    for (const root of roots) {
      if (!existsSync(root)) continue
      const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
      while (stack.length > 0) {
        const cur = stack.pop()!
        if (cur.depth > 4) continue
        let entries
        try { entries = readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
        for (const e of entries) {
          const full = join(cur.dir, e.name)
          if (e.isDirectory()) stack.push({ dir: full, depth: cur.depth + 1 })
          else if (e.isFile() && (e.name === target || (e.name.endsWith('.jsonl') && e.name.includes(engineRef)))) {
            return { file: full, kind: 'simple-jsonl' }
          }
        }
      }
    }
  }
  return undefined
}

/**
 * Scan native on-disk session stores across all supported ACP agents (Antigravity Desktop & CLI, OpenCode/OpenCode 2,
 * Kilo, MiMo, CodeBuddy, Qwen Code, Qoder, Gemini CLI, Kimi CLI, Cursor, Droid, Copilot, Cline, Kiro, Devin, Grok,
 * Hermes, Goose, Oh My Pi). Strictly read-only and best-effort; never throws on missing or unreadable stores.
 */
export function scanNativeAcpStores(homeDir: string, opts: { maxPerAgent?: number } = {}): DiscoveredSession[] {
  const maxPerAgent = opts.maxPerAgent ?? 100
  const out: DiscoveredSession[] = []

  // 1. Antigravity Desktop (`~/.gemini/antigravity`) + Antigravity CLI (`~/.gemini/antigravity-cli`)
  out.push(
    ...scanAntigravityAppDataStore(
      join(homeDir, '.gemini', 'antigravity'),
      'antigravity-desktop',
      'Antigravity Desktop',
      maxPerAgent,
    ),
  )
  out.push(
    ...scanAntigravityAppDataStore(
      join(homeDir, '.gemini', 'antigravity-cli'),
      'antigravity-cli',
      'Antigravity CLI',
      maxPerAgent,
    ),
  )

  // 2. OpenCode / OpenCode 2 (`~/.local/share/opencode`), Kilo (`~/.local/share/kilo`), MiMo (`~/.local/share/mimocode`)
  out.push(
    ...scanOpenCodeLikeStore({
      shareDir: join(homeDir, '.local', 'share', 'opencode'),
      engines: ['opencode', 'opencode2'],
      sourceStore: 'opencode',
      sourceLabel: 'OpenCode',
      dbFiles: ['opencode.db'],
      maxPerAgent,
    }),
  )
  out.push(
    ...scanOpenCodeLikeStore({
      shareDir: join(homeDir, '.local', 'share', 'kilo'),
      engines: ['kilo'],
      sourceStore: 'kilo',
      sourceLabel: 'Kilo Code',
      dbFiles: ['kilo.db'],
      maxPerAgent,
    }),
  )
  out.push(
    ...scanOpenCodeLikeStore({
      shareDir: join(homeDir, '.local', 'share', 'mimocode'),
      engines: ['mimo'],
      sourceStore: 'mimo',
      sourceLabel: 'MiMo Code',
      maxPerAgent,
    }),
  )

  // 3. Claude-compatible JSONL stores: CodeBuddy (`~/.codebuddy/projects`), Qwen Code (`~/.qwen/projects`), Qoder (`~/.qoder/projects`)
  const claudeCompatAgents: Array<{ engine: string; root: string; store: string; label: string }> = [
    { engine: 'codebuddy', root: join(homeDir, '.codebuddy'), store: 'codebuddy', label: 'CodeBuddy (~/.codebuddy)' },
    { engine: 'qwen-code', root: join(homeDir, '.qwen'), store: 'qwen-code', label: 'Qwen Code (~/.qwen)' },
    { engine: 'qoder', root: join(homeDir, '.qoder'), store: 'qoder', label: 'Qoder (~/.qoder)' },
  ]
  for (const entry of claudeCompatAgents) {
    const projects = join(entry.root, 'projects')
    if (!existsSync(projects)) continue
    const found: DiscoveredSession[] = []
    let dirs
    try { dirs = readdirSync(projects, { withFileTypes: true }) } catch { continue }
    for (const proj of dirs) {
      if (!proj.isDirectory()) continue
      const pdir = join(projects, proj.name)
      let files
      try { files = readdirSync(pdir).filter((f) => f.endsWith('.jsonl') && !f.startsWith('agent-')) } catch { continue }
      for (const f of files) {
        if (found.length >= maxPerAgent * 2) break
        const full = join(pdir, f)
        try {
          const st = statSync(full)
          const id = basename(f, '.jsonl')
          const imported = importClaudeTranscript(full, { sessionId: 'probe', engineRef: id, maxEvents: 1 })
          found.push({
            engine: entry.engine,
            engineRef: id,
            ...(imported.cwd ? { cwd: imported.cwd } : {}),
            title: imported.title ?? '(untitled)',
            ...(imported.createdAt !== undefined ? { createdAt: imported.createdAt } : {}),
            lastAt: imported.lastAt ?? Math.round(st.mtimeMs),
            startedBy: 'device',
            file: full,
            recent: [],
            skippedLines: 0,
            format: 'claude-compat-jsonl',
            sourceStore: entry.store,
            sourceLabel: entry.label,
            canImportHistory: true,
          })
        } catch { /* skip unreadable */ }
      }
    }
    out.push(...found.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, maxPerAgent))
  }

  // 4. Gemini CLI (`~/.gemini/tmp/<projectHash>/chats/session-*.json`)
  const geminiTmp = join(homeDir, '.gemini', 'tmp')
  if (existsSync(geminiTmp)) {
    const found: DiscoveredSession[] = []
    let projDirs: Dirent[] = []
    try { projDirs = readdirSync(geminiTmp, { withFileTypes: true }) } catch { projDirs = [] }
    for (const proj of projDirs) {
      if (!proj.isDirectory()) continue
      const chatsDir = join(geminiTmp, proj.name, 'chats')
      if (!existsSync(chatsDir)) continue
      let projCwd: string | undefined
      try {
        const marker = join(geminiTmp, proj.name, '.project_root')
        if (existsSync(marker)) projCwd = readFileSync(marker, 'utf8').trim() || undefined
      } catch { /* ignore */ }
      let files
      try { files = readdirSync(chatsDir).filter((f) => f.startsWith('session-') && f.endsWith('.json')) } catch { continue }
      for (const f of files) {
        if (found.length >= maxPerAgent * 2) break
        const full = join(chatsDir, f)
        try {
          const raw = JSON.parse(readFileSync(full, 'utf8')) as unknown
          if (!isObj(raw)) continue
          const id = str(raw['sessionId']) ?? basename(f, '.json')
          const msgs = Array.isArray(raw['messages']) ? raw['messages'] : []
          let firstUser: string | undefined
          for (const m of msgs) {
            if (isObj(m) && (m['type'] === 'user' || m['role'] === 'user')) {
              const t = typeof m['content'] === 'string' ? m['content'].trim() : textOfContent(m['content']).trim()
              if (t) { firstUser = t; break }
            }
          }
          const createdAt = parseTimestampMs(raw['startTime'])
          const lastAt = parseTimestampMs(raw['lastUpdated']) ?? Math.round(statSync(full).mtimeMs)
          found.push({
            engine: 'gemini',
            engineRef: id,
            ...(projCwd ? { cwd: projCwd } : {}),
            title: clip((str(raw['title']) ?? firstUser ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200),
            ...(createdAt !== undefined ? { createdAt } : {}),
            lastAt,
            startedBy: 'device',
            file: full,
            recent: [],
            skippedLines: 0,
            format: 'gemini-json',
            sourceStore: 'gemini-cli',
            sourceLabel: 'Gemini CLI',
            canImportHistory: true,
          })
        } catch { /* skip corrupt */ }
      }
    }
    out.push(...found.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, maxPerAgent))
  }

  // 5. Kimi CLI (`~/.kimi-code/sessions/session_*/state.json` & `~/.kimi/sessions/*`)
  const kimiFound: DiscoveredSession[] = []
  const kimiSeen = new Set<string>()
  for (const kimiRoot of [join(homeDir, '.kimi-code', 'sessions'), join(homeDir, '.kimi', 'sessions')]) {
    if (!existsSync(kimiRoot)) continue
    let dirs
    try { dirs = readdirSync(kimiRoot, { withFileTypes: true }) } catch { continue }
    for (const d of dirs) {
      if (!d.isDirectory() || kimiFound.length >= maxPerAgent * 2) continue
      const stateFile = join(kimiRoot, d.name, 'state.json')
      if (!existsSync(stateFile)) continue
      try {
        const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as unknown
        if (!isObj(raw)) continue
        const id = str(raw['session_id']) ?? str(raw['id']) ?? d.name
        if (kimiSeen.has(id)) continue
        kimiSeen.add(id)
        const cwd = str(raw['work_dir']) ?? str(raw['cwd']) ?? str(raw['directory'])
        const title = clip((str(raw['title']) ?? str(raw['name']) ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
        const createdAt = parseTimestampMs(raw['created_at'] ?? raw['createdAt'])
        const lastAt = parseTimestampMs(raw['updated_at'] ?? raw['updatedAt']) ?? Math.round(statSync(stateFile).mtimeMs)
        kimiFound.push({
          engine: 'kimi',
          engineRef: id,
          ...(cwd ? { cwd } : {}),
          title,
          ...(createdAt !== undefined ? { createdAt } : {}),
          lastAt,
          startedBy: 'device',
          file: stateFile,
          recent: [],
          skippedLines: 0,
          format: 'kimi-json',
          sourceStore: 'kimi',
          sourceLabel: 'Kimi CLI',
          canImportHistory: true,
        })
      } catch { /* skip */ }
    }
  }
  if (kimiFound.length > 0) {
    out.push(...kimiFound.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, maxPerAgent))
  }

  // 6. Role-based JSONL stores: Cursor, Factory Droid, GitHub Copilot, Oh My Pi (OMP)
  const collectJsonlFiles = (roots: readonly string[], predicate?: (fullPath: string) => boolean): string[] => {
    const files: string[] = []
    for (const root of roots) {
      if (!existsSync(root)) continue
      const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
      while (stack.length > 0 && files.length < maxPerAgent * 4) {
        const cur = stack.pop()!
        if (cur.depth > 4) continue
        let entries
        try { entries = readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
        for (const e of entries) {
          const full = join(cur.dir, e.name)
          if (e.isDirectory()) stack.push({ dir: full, depth: cur.depth + 1 })
          else if (e.isFile() && e.name.endsWith('.jsonl') && (!predicate || predicate(full))) files.push(full)
        }
      }
    }
    return files
  }

  const cursorFiles = collectJsonlFiles([join(homeDir, '.cursor', 'projects')], (p) => p.includes('agent-transcripts'))
  if (cursorFiles.length > 0) {
    out.push(...scanSimpleJsonlFiles({ engine: 'cursor', files: cursorFiles, sourceStore: 'cursor', sourceLabel: 'Cursor Agent', maxPerAgent }))
  }
  // Cursor ACP persisted sessions (`~/.cursor/acp-sessions/<uuid>/{meta.json,store.db}`), loaded via ACP `session/load`.
  const cursorAcpRoot = join(homeDir, '.cursor', 'acp-sessions')
  if (existsSync(cursorAcpRoot)) {
    const cursorAcpFound: DiscoveredSession[] = []
    let dirs: Dirent[] = []
    try { dirs = readdirSync(cursorAcpRoot, { withFileTypes: true }) } catch { dirs = [] }
    for (const d of dirs) {
      if (!d.isDirectory() || cursorAcpFound.length >= maxPerAgent * 2) continue
      const metaPath = join(cursorAcpRoot, d.name, 'meta.json')
      const dbPath = join(cursorAcpRoot, d.name, 'store.db')
      if (!existsSync(metaPath) || !existsSync(dbPath)) continue
      try {
        const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown
        if (!isObj(raw)) continue
        const cwd = str(raw['cwd'])
        const title = clip((str(raw['title']) ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
        const st = statSync(dbPath)
        cursorAcpFound.push({
          engine: 'cursor',
          engineRef: d.name,
          ...(cwd ? { cwd } : {}),
          title,
          lastAt: Math.round(st.mtimeMs),
          startedBy: 'device',
          file: dbPath,
          recent: [],
          skippedLines: 0,
          format: 'cursor-acp-sqlite',
          sourceStore: 'cursor-acp',
          sourceLabel: 'Cursor Agent',
          canImportHistory: true,
        })
      } catch { /* skip unreadable */ }
    }
    if (cursorAcpFound.length > 0) {
      out.push(...cursorAcpFound.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, maxPerAgent))
    }
  }
  const droidFiles = collectJsonlFiles([join(homeDir, '.factory', 'sessions'), join(homeDir, '.factory', 'projects')])
  if (droidFiles.length > 0) {
    out.push(...scanSimpleJsonlFiles({ engine: 'droid', files: droidFiles, sourceStore: 'droid', sourceLabel: 'Factory Droid', maxPerAgent }))
  }
  const copilotFiles = collectJsonlFiles([join(homeDir, '.copilot', 'session-state')])
  if (copilotFiles.length > 0) {
    out.push(...scanSimpleJsonlFiles({ engine: 'copilot', files: copilotFiles, sourceStore: 'copilot', sourceLabel: 'GitHub Copilot CLI', maxPerAgent }))
  }
  const ompFiles = collectJsonlFiles([join(homeDir, '.omp', 'agent', 'sessions'), join(homeDir, '.pi', 'agent', 'sessions')])
  if (ompFiles.length > 0) {
    out.push(...scanSimpleJsonlFiles({ engine: 'omp', files: ompFiles, sourceStore: 'omp', sourceLabel: 'Oh My Pi', maxPerAgent }))
  }

  // 7. JSON metadata stores: Cline, Kiro, Grok, Devin
  const scanJsonMetaStore = (spec: {
    engine: string
    roots: readonly string[]
    sourceStore: string
    sourceLabel: string
    fileFilter?: (name: string) => boolean
  }): void => {
    const found: DiscoveredSession[] = []
    for (const root of spec.roots) {
      if (!existsSync(root)) continue
      const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
      while (stack.length > 0 && found.length < maxPerAgent * 2) {
        const cur = stack.pop()!
        if (cur.depth > 2) continue
        let entries
        try { entries = readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
        for (const e of entries) {
          const full = join(cur.dir, e.name)
          if (e.isDirectory()) stack.push({ dir: full, depth: cur.depth + 1 })
          else if (e.isFile() && e.name.endsWith('.json') && (!spec.fileFilter || spec.fileFilter(e.name))) {
            try {
              const raw = JSON.parse(readFileSync(full, 'utf8')) as unknown
              if (!isObj(raw)) continue
              const id = str(raw['session_id']) ?? str(raw['sessionId']) ?? str(raw['id']) ?? basename(full, '.json')
              const cwd = str(raw['cwd']) ?? str(raw['working_directory']) ?? str(raw['workspace']) ?? str(raw['directory'])
              const title = clip(
                (str(raw['title']) ?? str(raw['name']) ?? str(raw['summary']) ?? str(raw['first_prompt']) ?? '(untitled)').replace(/\s+/g, ' ').trim(),
                200,
              )
              const createdAt = parseTimestampMs(raw['created_at'] ?? raw['createdAt'] ?? raw['timestamp'])
              const lastAt = parseTimestampMs(raw['updated_at'] ?? raw['updatedAt'] ?? raw['last_modified']) ?? Math.round(statSync(full).mtimeMs)
              found.push({
                engine: spec.engine,
                engineRef: id,
                ...(cwd ? { cwd } : {}),
                title,
                ...(createdAt !== undefined ? { createdAt } : {}),
                lastAt,
                startedBy: 'device',
                file: full,
                recent: [],
                skippedLines: 0,
                format: `${spec.engine}-json`,
                sourceStore: spec.sourceStore,
                sourceLabel: spec.sourceLabel,
                canImportHistory: true,
              })
            } catch { /* skip corrupt */ }
          }
        }
      }
    }
    if (found.length > 0) {
      out.push(...found.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, maxPerAgent))
    }
  }

  scanJsonMetaStore({
    engine: 'cline',
    roots: [join(homeDir, '.cline', 'data', 'sessions')],
    sourceStore: 'cline',
    sourceLabel: 'Cline',
  })
  scanJsonMetaStore({
    engine: 'kiro',
    roots: [join(homeDir, '.kiro', 'sessions', 'cli')],
    sourceStore: 'kiro',
    sourceLabel: 'Kiro',
  })
  scanJsonMetaStore({
    engine: 'grok',
    roots: [join(homeDir, '.grok', 'sessions'), join(homeDir, '.config', 'grok', 'sessions')],
    sourceStore: 'grok',
    sourceLabel: 'Grok CLI',
    fileFilter: (n) => n === 'summary.json',
  })
  scanJsonMetaStore({
    engine: 'devin',
    roots: [
      join(homeDir, '.local', 'share', 'devin', 'cli', 'transcripts'),
      join(homeDir, '.local', 'share', 'devin', 'cli', 'agent_logs'),
    ],
    sourceStore: 'devin',
    sourceLabel: 'Devin CLI',
  })

  // 8. SQLite session stores: Hermes (`~/.hermes/state.db`) & Goose (`~/.local/share/goose/sessions/sessions.db`)
  const DbCtor = getSyncSqlite()
  const sqliteStores: Array<{ engine: string; dbPath: string; sourceStore: string; sourceLabel: string }> = [
    { engine: 'hermes', dbPath: join(homeDir, '.hermes', 'state.db'), sourceStore: 'hermes', sourceLabel: 'Hermes' },
    { engine: 'goose', dbPath: join(homeDir, '.local', 'share', 'goose', 'sessions', 'sessions.db'), sourceStore: 'goose', sourceLabel: 'Goose' },
  ]
  for (const st of sqliteStores) {
    if (!DbCtor || !existsSync(st.dbPath)) continue
    let db: SyncSqliteDb | undefined
    try {
      db = new DbCtor(st.dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 3000')
      if (!sqliteHasTable(db, 'sessions')) continue
      const cols = sqliteColumns(db, 'sessions')
      if (!cols.has('id')) continue
      const sel = ['id', 'title', 'name', 'description', 'cwd', 'working_dir', 'created_at', 'started_at', 'updated_at', 'last_activity_at'].filter((c) => cols.has(c))
      const orderCol = ['last_activity_at', 'updated_at', 'started_at', 'created_at'].find((c) => cols.has(c)) ?? 'rowid'
      const wheres: string[] = []
      if (cols.has('parent_session_id')) wheres.push(`COALESCE(parent_session_id, '') = ''`)
      const whereSql = wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : ''
      const rows = db.prepare(`SELECT ${sel.join(', ')} FROM sessions ${whereSql} ORDER BY ${orderCol} DESC LIMIT ?`).all(maxPerAgent)
      for (const r of rows) {
        const id = str(r['id'])
        if (!id) continue
        const cwd = str(r['cwd']) ?? str(r['working_dir'])
        const title = clip((str(r['title']) ?? str(r['name']) ?? str(r['description']) ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
        const createdAt = parseTimestampMs(r['created_at'] ?? r['started_at'])
        const lastAt = parseTimestampMs(r['last_activity_at'] ?? r['updated_at']) ?? createdAt
        out.push({
          engine: st.engine,
          engineRef: id,
          ...(cwd ? { cwd } : {}),
          title,
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(lastAt !== undefined ? { lastAt } : {}),
          startedBy: 'device',
          file: st.dbPath,
          recent: [],
          skippedLines: 0,
          format: `${st.engine}-sqlite`,
          sourceStore: st.sourceStore,
          sourceLabel: st.sourceLabel,
          canImportHistory: true,
        })
      }
    } catch { /* ignore unreadable sqlite */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  return out
}
