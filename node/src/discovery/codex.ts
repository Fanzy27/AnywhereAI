/**
 * Codex session discovery from rollout files `<root>/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`. Tolerant of both the
 * older flat records (`{id, timestamp, ...}` first line + `{type:'message', role, content}`) and the newer enveloped
 * records (`{type:'session_meta', payload}`, `{type:'response_item', payload}`, `{type:'event_msg', payload}`).
 * Written against FIXTURES; `root` MUST be passed by the caller (never the real `~/.codex` implicitly). A resumed/forked
 * rollout records `forked_from_id` / `parent_thread_id`, which becomes `parentEngineRef`/`resumedFrom`.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { deriveSessionTitle } from '@anywhereai/protocol'
import { clip, isObj, readJsonlWindow, str, textOfContent, toMs } from './lines.ts'
import type { DiscoveredSession, RecentMessage, ScanOptions } from './types.ts'
import { TranscriptReadCache } from '../runtime/transcript-cache.ts'
import {
  CODEX_TASK_RUNNING_RECENCY_MS,
  isFreshExternalActivity,
  TRANSCRIPT_RUNNING_RECENCY_MS,
} from './transcript-import.ts'

const codexRolloutCache = new TranscriptReadCache<ReturnType<typeof parseCodexRollout>>(1024)

const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i
const NOISE = ['<environment_context>', '<user_instructions>', '# AGENTS.md', '<permissions']

export function isCodexSubagentSource(source: unknown): boolean {
  if (typeof source === 'string') {
    const lower = source.trim().toLowerCase()
    return lower.includes('subagent') || lower === 'internal'
  }
  if (isObj(source)) {
    for (const key of Object.keys(source)) {
      const lower = key.toLowerCase()
      if (lower.includes('subagent') || lower === 'internal') return true
    }
    const nested = source['subagent'] ?? source['subAgent']
    if (nested !== undefined && nested !== null) return true
  }
  return false
}

export function parseCodexRollout(file: string, opts: Pick<ScanOptions, 'recentLimit' | 'headBytes' | 'tailBytes'> = {}) {
  const w = readJsonlWindow(file, opts.headBytes, opts.tailBytes)
  let id: string | undefined, cwd: string | undefined, createdAt: number | undefined, lastAt: number | undefined
  let parent: string | undefined, isSubagent = false, firstUser: string | undefined, format = 'unknown', skipped = w.skipped
  let hasExplicitLifecycle = false
  let turnLifecycle: 'working' | 'completed' | 'interrupted' | undefined
  let openToolCalls = 0
  const recent: RecentMessage[] = []
  const take = (rec: unknown, isHead: boolean): void => {
    if (!isObj(rec)) { skipped++; return }
    const type = str(rec.type)
    const payload = isObj(rec.payload) ? rec.payload : undefined
    const at = toMs(rec.timestamp)
    if (at !== undefined) lastAt = Math.max(lastAt ?? 0, at)
    if (type === 'session_meta' && payload) {
      format = 'v2-envelope'
      id ??= str(payload.id); cwd ??= str(payload.cwd); createdAt ??= toMs(payload.timestamp) ?? at
      if (isCodexSubagentSource(payload.source)) isSubagent = true
      const subObj = isObj(payload.source)
        ? (isObj(payload.source['subagent']) ? payload.source['subagent'] : isObj(payload.source['subAgent']) ? payload.source['subAgent'] : undefined)
        : undefined
      const spawnObj = subObj && isObj(subObj['thread_spawn']) ? subObj['thread_spawn'] : undefined
      parent ??= str(payload.forked_from_id) ?? str(payload.parent_thread_id) ?? str(spawnObj?.['parent_thread_id'])
      return
    }
    if (type === undefined && str(rec.id) !== undefined && isHead) { // v1 flat header
      format = 'v1-flat'; id ??= str(rec.id); createdAt ??= toMs(rec.timestamp); cwd ??= str(rec.cwd)
      return
    }
    if (type === 'event_msg' && payload) {
      const pType = str(payload.type)
      if (pType === 'task_started') {
        hasExplicitLifecycle = true
        turnLifecycle = 'working'
        return
      }
      if (pType === 'task_complete') {
        hasExplicitLifecycle = true
        turnLifecycle = 'completed'
        openToolCalls = 0
        return
      }
      if (pType === 'turn_aborted') {
        hasExplicitLifecycle = true
        turnLifecycle = 'interrupted'
        openToolCalls = 0
        return
      }
      if (pType === 'agent_reasoning') {
        turnLifecycle = 'working'
        return
      }
    }
    if (type === 'response_item' && payload) {
      const pType = str(payload.type)
      if (pType === 'function_call' || pType === 'custom_tool_call' || pType === 'local_shell_call') {
        openToolCalls++
        turnLifecycle = 'working'
        return
      }
      if (pType === 'function_call_output' || pType === 'custom_tool_call_output' || pType === 'local_shell_call_output') {
        openToolCalls = Math.max(0, openToolCalls - 1)
        turnLifecycle = 'working'
        return
      }
      if (pType === 'reasoning') {
        turnLifecycle = 'working'
        return
      }
    }
    let role: 'user' | 'agent' | undefined, text = ''
    if (type === 'response_item' && payload && payload.type === 'message') {
      role = payload.role === 'user' ? 'user' : payload.role === 'assistant' ? 'agent' : undefined
      text = textOfContent(payload.content)
    } else if (type === 'event_msg' && payload && (payload.type === 'user_message' || payload.type === 'agent_message')) {
      role = payload.type === 'user_message' ? 'user' : 'agent'
      text = str(payload.message) ?? ''
    } else if (type === 'message') { // v1
      role = rec.role === 'user' ? 'user' : rec.role === 'assistant' ? 'agent' : undefined
      text = textOfContent(rec.content)
    } else if (type === 'turn_context' && payload) cwd ??= str(payload.cwd)
    if (role === undefined || text === '' || (role === 'user' && NOISE.some((n) => text.startsWith(n)))) return
    if (role === 'user') {
      firstUser ??= text
      openToolCalls = 0
      turnLifecycle = 'working'
    } else if (!hasExplicitLifecycle && openToolCalls <= 0) {
      turnLifecycle = 'completed'
    }
    recent.push({ role, text: clip(text, 2_000), ...(at !== undefined ? { at } : {}) })
  }
  for (const r of w.head) take(r, true)
  for (const r of w.tail) take(r, false)
  return { id, cwd, createdAt, lastAt, parent, isSubagent, firstUser, format, skipped, turnLifecycle, hasExplicitLifecycle, recent: recent.slice(-(opts.recentLimit ?? 6)) }
}

function walk(dir: string, out: string[], depth = 0): void {
  if (depth > 5) return
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out, depth + 1)
    else if (e.isFile() && e.name.startsWith('rollout-') && (e.name.endsWith('.jsonl') || e.name.endsWith('.jsonl.zst'))) out.push(p)
  }
}

export function scanCodexSessions(opts: ScanOptions): DiscoveredSession[] {
  const dir = join(opts.root, 'sessions')
  if (!existsSync(dir)) return []
  const includeSubagents = opts.includeSubagents !== false
  const rawFiles: string[] = []
  if (opts.files !== undefined) rawFiles.push(...opts.files)
  else walk(dir, rawFiles)
  // Stat and sort by mtime descending BEFORE slicing to `maxFiles` so older `sessions/YYYY/MM/DD` folders never drop newer threads.
  const candidates: Array<{ file: string; mtime: number }> = []
  for (const file of rawFiles) {
    let mtime: number
    try { mtime = statSync(file).mtimeMs } catch { continue }
    if (opts.modifiedSince !== undefined && mtime < opts.modifiedSince) continue
    candidates.push({ file, mtime })
  }
  candidates.sort((a, b) => b.mtime - a.mtime)

  const out: DiscoveredSession[] = []
  const max = opts.maxFiles ?? 5_000
  const useDefaultWindow = opts.headBytes === undefined && opts.tailBytes === undefined && opts.recentLimit === undefined
  for (const { file, mtime } of candidates) {
    if (out.length >= max) break
    const p = (useDefaultWindow ? codexRolloutCache.getOrParse(file, () => parseCodexRollout(file, opts)) : undefined) ?? parseCodexRollout(file, opts)
    const id = p.id ?? UUID_TAIL.exec(file)?.[1]
    if (id === undefined) continue
    if (!includeSubagents && p.isSubagent) continue
    const maxAgeMs = p.hasExplicitLifecycle ? CODEX_TASK_RUNNING_RECENCY_MS : TRANSCRIPT_RUNNING_RECENCY_MS
    const externalState = p.turnLifecycle === 'working'
      && isFreshExternalActivity(Date.now(), maxAgeMs, mtime, p.lastAt)
      ? 'running' as const
      : 'idle' as const
    const derivedTitle = deriveSessionTitle(p.firstUser ?? '')
    out.push({
      engine: 'codex', engineRef: id, cwd: p.cwd, title: derivedTitle || '(untitled)', ...(derivedTitle ? { titleFromPrompt: true } : {}),
      lastAt: p.lastAt ?? Math.round(mtime), createdAt: p.createdAt, startedBy: 'device',
      externalState,
      ...(p.isSubagent ? { isSubagent: true } : {}),
      ...(p.parent !== undefined ? { parentEngineRef: p.parent, resumedFrom: [p.parent] } : {}),
      file, recent: p.recent, skippedLines: p.skipped, format: p.format,
    })
  }
  return out.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
}
