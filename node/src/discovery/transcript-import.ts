/**
 * Lossless full-transcript importers and on-disk native store scanners for bidirectional session interoperability.
 *
 * Converts Claude Code JSONL, Codex rollout JSONL (v1 flat & v2 envelope), and native ACP agent stores into
 * deterministic, idempotent `SessionEventDraft[]` batches with `source: { streamId: 'import:<engineRef>', seq, index }`.
 * Because `SessionStore.append()` deduplicates on `(source_stream, source_seq, source_index)`, both initial import
 * and incremental catch-up (`afterSourceSeq`) are 100% idempotent.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  boundText,
  canonicalizeToolStart,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  utf8ByteLength,
  type SessionEventDraft,
} from '@anywhereai/protocol'
import { clip, isObj, str, textOfContent, toMs } from './lines.ts'
import type { DiscoveredSession } from './types.ts'
import type { ImportedHistoryBatch } from '../adapters/types.ts'

const MAX_IMPORT_FILE_BYTES = 24 * 1024 * 1024 // 24 MiB safety ceiling per transcript
const CLAUDE_SYSTEM_PREFIXES = ['<command-name>', '<local-command-', '<system-reminder>', 'Caveat:', '[Request interrupted']
const CODEX_NOISE_PREFIXES = ['<environment_context>', '<user_instructions>', '# AGENTS.md', '<permissions']

export interface TranscriptImportOptions {
  sessionId: string
  engineRef: string
  afterSourceSeq?: number | undefined
  maxEvents?: number | undefined
  maxBytes?: number | undefined
}

function readBoundedLines(file: string): { lines: string[]; fileTruncated: boolean } {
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
  const maxEvents = opts.maxEvents ?? 300
  const maxBytes = opts.maxBytes ?? 550_000
  const filtered = allEvents.filter((e) => (e.source?.seq ?? 0) > after)
  const page: SessionEventDraft[] = []
  let bytes = 0
  let hasMore = false
  for (const ev of filtered) {
    const sz = utf8ByteLength(JSON.stringify(ev)) + 2
    if (page.length >= maxEvents || (page.length > 0 && bytes + sz > maxBytes)) {
      hasMore = true
      break
    }
    page.push(ev)
    bytes += sz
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

/** Locate a Codex rollout JSONL file under `<codexRoot>/sessions`. */
export function findCodexRolloutFile(codexRoot: string, engineRef: string): string | undefined {
  if (!codexRoot || !engineRef || engineRef.includes('\0')) return undefined
  const sessionsDir = join(codexRoot, 'sessions')
  if (!existsSync(sessionsDir)) return undefined
  const suffix = `${engineRef}.jsonl`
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
      } else if (e.isFile() && e.name.endsWith(suffix)) {
        return full
      }
    }
  }
  return undefined
}

/** Parse a full Claude Code JSONL transcript into idempotent `SessionEventDraft`s. */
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
      }
      const userText = textParts.join('\n').trim()
      if (userText && !CLAUDE_SYSTEM_PREFIXES.some((p) => userText.startsWith(p))) {
        if (openTurn) {
          emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, at)
          openTurn = false
        }
        firstUser ??= userText
        emit({ kind: 'user_message', input: userText, evidence: 'conversation' }, at)
        emit({ kind: 'turn_started' }, at)
        openTurn = true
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
    }
  }

  if (openTurn) {
    emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, lastAt)
  }

  const finalTitle = clip((title ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const paged = paginateDrafts(events, opts, fileTruncated)
  return {
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    ...paged,
  }
}

/** Parse a full Codex rollout JSONL file (v1 flat or v2 envelope) into idempotent `SessionEventDraft`s. */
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
    if (openTurn) {
      emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, at)
      openTurn = false
    }
    firstUser ??= clean
    lastUserEmitted = clean
    lastAgentEmitted = ''
    emit({ kind: 'user_message', input: clean, evidence: 'conversation' }, at)
    emit({ kind: 'turn_started' }, at)
    openTurn = true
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
        }
      } else if (pType === 'function_call' || pType === 'custom_tool_call' || pType === 'local_shell_call') {
        if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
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
      if (pType === 'user_message') emitUser(str(payload['message']) ?? '', at)
      else if (pType === 'agent_message') emitAgent(str(payload['message']) ?? '', at)
      else if (pType === 'agent_reasoning') {
        const txt = str(payload['text']) ?? str(payload['message'])
        if (txt) {
          if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
          emit({ kind: 'reasoning', content: { kind: 'text', text: txt } }, at)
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

  if (openTurn) {
    emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, lastAt)
  }

  const finalTitle = clip((title ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const paged = paginateDrafts(events, opts, fileTruncated)
  return {
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    ...paged,
  }
}

/**
 * Scan native on-disk session stores for popular ACP CLIs (OpenCode, CodeBuddy, Qwen Code, Kimi) when present.
 * Strictly read-only and best-effort; never throws on missing or unreadable stores.
 */
export function scanNativeAcpStores(homeDir: string, opts: { maxPerAgent?: number } = {}): DiscoveredSession[] {
  const maxPerAgent = opts.maxPerAgent ?? 100
  const out: DiscoveredSession[] = []

  // 1. OpenCode JSON session store (`~/.local/share/opencode/storage/session/<project>/<ses_...>.json`)
  const openCodeRoot = join(homeDir, '.local', 'share', 'opencode', 'storage', 'session')
  if (existsSync(openCodeRoot)) {
    const found: DiscoveredSession[] = []
    const walkOpenCode = (dir: string, depth: number): void => {
      if (depth > 3 || found.length >= maxPerAgent * 2) return
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const full = join(dir, e.name)
        if (e.isDirectory()) walkOpenCode(full, depth + 1)
        else if (e.isFile() && e.name.endsWith('.json')) {
          try {
            const raw = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>
            const id = str(raw['id']) ?? basename(full, '.json')
            const time = isObj(raw['time']) ? raw['time'] : undefined
            const createdAt = toMs(time?.['created'] ?? raw['createdAt'])
            const lastAt = toMs(time?.['updated'] ?? raw['updatedAt']) ?? Math.round(statSync(full).mtimeMs)
            const title = clip((str(raw['title']) ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
            const cwd = str(raw['directory']) ?? str(raw['cwd'])
            found.push({
              engine: 'opencode',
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
              sourceStore: 'opencode',
              sourceLabel: 'OpenCode',
              canImportHistory: true,
            })
          } catch { /* skip corrupt entry */ }
        }
      }
    }
    walkOpenCode(openCodeRoot, 0)
    out.push(...found.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, maxPerAgent))
  }

  // 2. Claude-compatible JSONL stores for CodeBuddy (`~/.codebuddy/projects`) and Qwen Code (`~/.qwen/projects`)
  const jsonlAgents: Array<{ engine: string; root: string; store: string; label: string }> = [
    { engine: 'codebuddy', root: join(homeDir, '.codebuddy'), store: 'codebuddy', label: 'CodeBuddy (~/.codebuddy)' },
    { engine: 'qwen-code', root: join(homeDir, '.qwen'), store: 'qwen-code', label: 'Qwen Code (~/.qwen)' },
  ]
  for (const entry of jsonlAgents) {
    const projects = join(entry.root, 'projects')
    if (!existsSync(projects)) continue
    const found: DiscoveredSession[] = []
    let dirs
    try { dirs = readdirSync(projects, { withFileTypes: true }) } catch { continue }
    for (const proj of dirs) {
      if (!proj.isDirectory()) continue
      const pdir = join(projects, proj.name)
      let files
      try { files = readdirSync(pdir).filter((f) => f.endsWith('.jsonl')) } catch { continue }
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

  return out
}
