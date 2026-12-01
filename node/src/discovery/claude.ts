/**
 * Claude Code session discovery from the transcript layout `<root>/projects/<encoded-cwd>/<sessionId>.jsonl`
 * (+ sub-agent transcripts `<sessionId>/subagents/agent-<id>.jsonl`, or legacy `agent-<id>.jsonl` with isSidechain=true).
 * Written against FIXTURES that mirror the layout as documented by claude-code-viewer (MIT; read for the layout only, no
 * code copied). Tolerant: unknown/malformed lines are skipped and counted; fields are probed under several names.
 * `root` MUST be passed by the caller; nothing here knows the real `~/.claude`.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { clip, isObj, readJsonlWindow, str, textOfContent, toMs } from './lines.ts'
import type { DiscoveredSession, RecentMessage, ScanOptions } from './types.ts'
import { TranscriptReadCache } from '../runtime/transcript-cache.ts'
import {
  BG_MONITORING_RECENCY_MS,
  classifyClaudeAssistantLifecycle,
  isFreshExternalActivity,
  TRANSCRIPT_RUNNING_RECENCY_MS,
} from './transcript-import.ts'
import { detectBackgroundToolLaunch, detectBackgroundTaskStopCall, extractBackgroundTaskIdFromResult, parseTaskNotificationXml } from '../adapters/background-helpers.ts'

const claudeTranscriptCache = new TranscriptReadCache<FileInfo>(1024)

const SYSTEM_PREFIXES = ['<command-name>', '<local-command-', '<system-reminder>', '<task-notification', 'Caveat:', '[Request interrupted']

function userText(rec: Record<string, unknown>): string | undefined {
  const m = rec.message
  const text = isObj(m) ? textOfContent(m.content) : textOfContent(rec.content)
  if (text === '' || SYSTEM_PREFIXES.some((p) => text.startsWith(p))) return undefined
  return text
}

interface FileInfo {
  sessionId: string | undefined; cwd: string | undefined; title: string | undefined; firstUser: string | undefined
  startedAt: number | undefined; lastAt: number | undefined; parent: string | undefined; sidechain: boolean; agentId: string | undefined
  recent: RecentMessage[]; skipped: number; format: string
  turnLifecycle: 'working' | 'completed' | 'interrupted' | undefined
  hasOpenBgMonitor: boolean
}

export function parseClaudeTranscript(file: string, opts: Pick<ScanOptions, 'recentLimit' | 'headBytes' | 'tailBytes'> = {}): FileInfo {
  const w = readJsonlWindow(file, opts.headBytes, opts.tailBytes)
  const info: FileInfo = {
    sessionId: undefined, cwd: undefined, title: undefined, firstUser: undefined,
    startedAt: undefined, lastAt: undefined, parent: undefined, sidechain: false, agentId: undefined,
    recent: [], skipped: w.skipped, format: 'unknown', turnLifecycle: undefined, hasOpenBgMonitor: false,
  }
  const openBg = new Set<string>()
  const pendingBg = new Map<string, boolean>()
  const pendingStop = new Map<string, string>()
  const consider = (rec: unknown, isHead: boolean): void => {
    if (!isObj(rec)) { info.skipped++; return }
    if (rec.isMeta === true || rec.isSynthetic === true || rec.isCompactSummary === true) return
    const type = str(rec.type)
    info.sessionId ??= str(rec.sessionId) ?? str(rec.session_id)
    info.cwd ??= str(rec.cwd)
    info.agentId ??= str(rec.agentId)
    if (rec.isSidechain === true) info.sidechain = true
    const at = toMs(rec.timestamp)
    if (at !== undefined) { info.lastAt = Math.max(info.lastAt ?? 0, at); if (isHead) info.startedAt = Math.min(info.startedAt ?? at, at) }
    if (type === 'summary' && str(rec.summary) !== undefined) info.title ??= str(rec.summary)
    if (type === 'custom-title' || type === 'ai-title') info.title = str(rec.customTitle) ?? str(rec.title) ?? str(rec.aiTitle) ?? info.title
    if (type === 'api-request') {
      info.turnLifecycle = 'working'
      return
    }
    if (type === 'system') {
      const sub = str(rec.subtype)
      const tid = str(rec.task_id)
      if (sub === 'task_started' && tid && (rec.background === true || rec.is_backgrounded === true || str(rec.task_type) === 'monitor')) {
        if (rec.persistent !== true) openBg.add(tid)
      } else if (sub === 'task_notification' && tid) {
        const st = str(rec.status)?.toLowerCase()
        if (st !== 'running' && st !== 'in_progress' && st !== 'event' && st !== 'update') {
          openBg.delete(tid)
        }
      } else if (sub === 'task_updated' && tid) {
        const st = str(rec.status)?.toLowerCase()
        if (st === 'completed' || st === 'done' || st === 'failed' || st === 'error' || st === 'stopped' || st === 'killed' || st === 'cancelled' || st === 'canceled') {
          openBg.delete(tid)
        }
      }
      return
    }
    if (type === 'user' || type === 'assistant') {
      info.format = isObj(rec.message) ? 'v2-message' : info.format === 'unknown' ? 'v1-flat' : info.format
      if (type === 'user') {
        const msg = isObj(rec.message) ? rec.message : rec
        const content = msg.content
        const hasToolResult = Array.isArray(content) && content.some((item) => isObj(item) && item['type'] === 'tool_result')
        if (Array.isArray(content)) {
          for (const item of content) {
            if (!isObj(item) || item['type'] !== 'tool_result') continue
            const cid = str(item['tool_use_id'])
            if (!cid) continue
            const rawOut = typeof item['content'] === 'string' ? item['content'] : textOfContent(item['content'])
            if (pendingBg.delete(cid) && item['is_error'] !== true) {
              const tid = extractBackgroundTaskIdFromResult(item['content'], rawOut)
              if (tid) openBg.add(tid)
            }
            const stopTid = pendingStop.get(cid)
            pendingStop.delete(cid)
            if (stopTid && item['is_error'] !== true) openBg.delete(stopTid)
          }
        }
        const rawText = textOfContent(content).trim()
        const notif = parseTaskNotificationXml(rawText)
        if (notif) {
          if (notif.status === 'completed' || notif.status === 'failed' || notif.status === 'stopped') {
            openBg.delete(notif.taskId)
          }
          info.turnLifecycle = 'working'
        } else if (rawText.startsWith('[Request interrupted')) {
          info.turnLifecycle = 'interrupted'
        } else if (hasToolResult) {
          info.turnLifecycle = 'working'
        } else if (rawText !== '' && !SYSTEM_PREFIXES.some((p) => rawText.startsWith(p)) && !rawText.startsWith('<bash-input>')) {
          info.turnLifecycle = 'working'
        }
      } else {
        const msg = isObj(rec.message) ? rec.message : rec
        if (Array.isArray(msg.content)) {
          for (const b of msg.content) {
            if (!isObj(b) || b['type'] !== 'tool_use') continue
            const cid = str(b['id'])
            const name = str(b['name'])
            if (!cid || !name) continue
            const hint = detectBackgroundToolLaunch(cid, name, b['input'])
            if (hint && hint.persistent !== true) pendingBg.set(cid, true)
            const stopTid = detectBackgroundTaskStopCall(name, b['input'])
            if (stopTid) pendingStop.set(cid, stopTid)
          }
        }
        const cls = classifyClaudeAssistantLifecycle(msg)
        if (cls !== undefined) info.turnLifecycle = cls
      }
      const text = type === 'user' ? userText(rec) : textOfContent(isObj(rec.message) ? rec.message.content : rec.content)
      if (text !== undefined && text !== '') {
        if (type === 'user') info.firstUser ??= text
        if (!isHead || w.tail.length === 0) info.recent.push({ role: type === 'user' ? 'user' : 'agent', text: clip(text, 2_000), ...(at !== undefined ? { at } : {}) })
      }
    }
  }
  for (const r of w.head) consider(r, true)
  for (const r of w.tail) consider(r, false)
  info.hasOpenBgMonitor = openBg.size > 0
  const limit = opts.recentLimit ?? 6
  info.recent = info.recent.slice(-limit)
  return info
}

function listJsonl(dir: string): string[] {
  try { return readdirSync(dir).filter((n) => n.endsWith('.jsonl')).map((n) => join(dir, n)) } catch { return [] }
}

/** Scan `<root>/projects`. Sub-agent transcripts become sessions with `parentEngineRef` + `agentPath`. */
export function scanClaudeSessions(opts: ScanOptions): DiscoveredSession[] {
  const projects = join(opts.root, 'projects')
  if (!existsSync(projects)) return []
  const out: DiscoveredSession[] = []
  let visited = 0
  const max = opts.maxFiles ?? 5_000
  const add = (file: string, parentRef?: string, agentPath?: string[]): void => {
    if (visited++ >= max) return
    let mtime: number
    try { mtime = statSync(file).mtimeMs } catch { return }
    if (opts.modifiedSince !== undefined && mtime < opts.modifiedSince) return
    const useDefaultWindow = opts.headBytes === undefined && opts.tailBytes === undefined && opts.recentLimit === undefined
    const info = (useDefaultWindow ? claudeTranscriptCache.getOrParse(file, () => parseClaudeTranscript(file, opts)) : undefined) ?? parseClaudeTranscript(file, opts)
    const id = info.sessionId ?? basename(file, '.jsonl')
    const isSub = parentRef !== undefined || info.sidechain
    const engineRef = isSub ? (info.agentId !== undefined ? `${info.sessionId ?? parentRef ?? id}:${info.agentId}` : `${id}:${basename(file, '.jsonl')}`) : id
    const parent = parentRef ?? (info.sidechain ? info.sessionId : undefined)
    const monitoringFresh = info.hasOpenBgMonitor
      && isFreshExternalActivity(Date.now(), BG_MONITORING_RECENCY_MS, mtime, info.lastAt)
    const externalState = (info.turnLifecycle === 'working'
      && isFreshExternalActivity(Date.now(), TRANSCRIPT_RUNNING_RECENCY_MS, mtime, info.lastAt))
      || monitoringFresh
      ? 'running' as const
      : 'idle' as const
    const workingMode = monitoringFresh && info.turnLifecycle !== 'working' ? ('monitoring' as const) : undefined
    out.push({
      engine: 'claude', engineRef, cwd: info.cwd,
      title: clip((info.title ?? info.firstUser ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200),
      lastAt: info.lastAt ?? Math.round(mtime), createdAt: info.startedAt, startedBy: 'device',
      externalState,
      ...(workingMode ? { workingMode } : {}),
      ...(isSub && parent !== undefined && parent !== engineRef ? { parentEngineRef: parent, agentPath: agentPath ?? [info.agentId ?? basename(file, '.jsonl')] } : {}),
      file, recent: info.recent, skippedLines: info.skipped, format: info.format,
    })
  }
  for (const proj of readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const pdir = join(projects, proj.name)
    for (const f of listJsonl(pdir)) {
      const name = basename(f, '.jsonl')
      // legacy sidechain files live next to the session files, named agent-<id>.jsonl
      add(f)
      void name
    }
    // new layout: <session>/subagents/agent-*.jsonl
    for (const sd of readdirSync(pdir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      for (const f of listJsonl(join(pdir, sd.name, 'subagents'))) add(f, sd.name, [basename(f, '.jsonl').replace(/^agent-/, '')])
    }
  }
  return out.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
}
