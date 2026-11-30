/**
 * Codex session discovery from rollout files `<root>/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`. Tolerant of both the
 * older flat records (`{id, timestamp, ...}` first line + `{type:'message', role, content}`) and the newer enveloped
 * records (`{type:'session_meta', payload}`, `{type:'response_item', payload}`, `{type:'event_msg', payload}`).
 * Written against FIXTURES; `root` MUST be passed by the caller (never the real `~/.codex` implicitly). A resumed/forked
 * rollout records `forked_from_id` / `parent_thread_id`, which becomes `parentEngineRef`/`resumedFrom`.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { clip, isObj, readJsonlWindow, str, textOfContent, toMs } from './lines.ts'
import type { DiscoveredSession, RecentMessage, ScanOptions } from './types.ts'
import { TranscriptReadCache } from '../runtime/transcript-cache.ts'

const codexRolloutCache = new TranscriptReadCache<ReturnType<typeof parseCodexRollout>>(1024)

const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i
const NOISE = ['<environment_context>', '<user_instructions>', '# AGENTS.md', '<permissions']

export function parseCodexRollout(file: string, opts: Pick<ScanOptions, 'recentLimit' | 'headBytes' | 'tailBytes'> = {}) {
  const w = readJsonlWindow(file, opts.headBytes, opts.tailBytes)
  let id: string | undefined, cwd: string | undefined, createdAt: number | undefined, lastAt: number | undefined
  let parent: string | undefined, firstUser: string | undefined, format = 'unknown', skipped = w.skipped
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
      parent ??= str(payload.forked_from_id) ?? str(payload.parent_thread_id)
      return
    }
    if (type === undefined && str(rec.id) !== undefined && isHead) { // v1 flat header
      format = 'v1-flat'; id ??= str(rec.id); createdAt ??= toMs(rec.timestamp); cwd ??= str(rec.cwd)
      return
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
    if (role === 'user') firstUser ??= text
    recent.push({ role, text: clip(text, 2_000), ...(at !== undefined ? { at } : {}) })
  }
  for (const r of w.head) take(r, true)
  for (const r of w.tail) take(r, false)
  return { id, cwd, createdAt, lastAt, parent, firstUser, format, skipped, recent: recent.slice(-(opts.recentLimit ?? 6)) }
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
  const files: string[] = []
  walk(dir, files)
  const out: DiscoveredSession[] = []
  for (const file of files.slice(0, opts.maxFiles ?? 5_000)) {
    let mtime: number
    try { mtime = statSync(file).mtimeMs } catch { continue }
    if (opts.modifiedSince !== undefined && mtime < opts.modifiedSince) continue
    const useDefaultWindow = opts.headBytes === undefined && opts.tailBytes === undefined && opts.recentLimit === undefined
    const p = (useDefaultWindow ? codexRolloutCache.getOrParse(file, () => parseCodexRollout(file, opts)) : undefined) ?? parseCodexRollout(file, opts)
    const id = p.id ?? UUID_TAIL.exec(file)?.[1]
    if (id === undefined) continue
    out.push({
      engine: 'codex', engineRef: id, cwd: p.cwd, title: clip((p.firstUser ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200),
      lastAt: p.lastAt ?? Math.round(mtime), createdAt: p.createdAt, startedBy: 'device',
      ...(p.parent !== undefined ? { parentEngineRef: p.parent, resumedFrom: [p.parent] } : {}),
      file, recent: p.recent, skippedLines: p.skipped, format: p.format,
    })
  }
  return out.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
}
