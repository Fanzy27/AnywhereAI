// Per-turn board: bound the text, inject only when it changed (append-only context = cache safe).
import { createHash } from 'node:crypto'
import type { HubClient, ProjectBoardData } from './hub-client.ts'

export const BOARD_SOURCE_KIND = 'anywhere-digest'
export const UNREACHABLE_NOTICE = '[Anywhere hub unreachable: the session board is unavailable this turn. Use the anywhere tools (agent_list, session_list) once the hub is back; do not guess device or session state.]'
export const PROJECT_UNREACHABLE_NOTICE = '[Anywhere hub unreachable: the project board is unavailable this turn. Use project_board or session_list once the hub is back; do not guess device or session state.]'

/** Cut to `max` characters (code points) on a line boundary when possible, with an explicit marker. */
export function boundBoard(text: string, max: number): string {
  const clean = text.replace(/\r\n/g, '\n').trim()
  const points = Array.from(clean)
  if (points.length <= max) return clean
  const marker = '\n... [board truncated: use session_list for the rest]'
  const budget = Math.max(0, max - Array.from(marker).length)
  let cut = points.slice(0, budget).join('')
  const lastBreak = cut.lastIndexOf('\n')
  if (lastBreak > budget * 0.5) cut = cut.slice(0, lastBreak)
  return cut + marker
}

export type ProjectBoardSession = ProjectBoardData['sessions'][number] & { rollingSummary?: string }
export type ProjectBoardInput = Omit<ProjectBoardData, 'sessions'> & { sessions: ProjectBoardSession[] }

function compactRollingSummary(raw: unknown, maxChars = 80): string {
  if (typeof raw !== 'string') return ''
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (clean === '') return ''
  const points = Array.from(clean)
  if (points.length <= maxChars) return clean
  return points.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd() + '…'
}

/**
 * Format a Core `GET /api/v1/projects/:id/board` JSON payload into deterministic, bounded Markdown text.
 * Omits volatile wall-clock relative ages so SHA-256 hash deduplication keeps the prompt prefix cache intact.
 */
export function formatProjectBoard(board: ProjectBoardInput, maxChars = 2500): string {
  const p = board.project
  const lines: string[] = []
  const deviceLabel = p.deviceName !== undefined && p.deviceName !== '' ? `${p.deviceName} (${p.deviceId})` : p.deviceId
  lines.push(`[Project Board] ${p.name} (id=${p.id}, slug=${p.slug}) · status=${p.status} · device=${deviceLabel} [${board.deviceOnline ? 'online' : 'offline'}] · tier=${board.effectiveTier} · autonomy=${p.autonomyMode ?? 'auto_low_risk'}`)
  const docPath = board.docOverview?.path ?? p.docPath
  const docTag = docPath !== null && docPath !== ''
    ? `${docPath}${board.docOverview?.exists === false ? ' [missing]' : ''}${typeof board.docOverview?.openTodos === 'number' ? ` (openTodos=${board.docOverview.openTodos})` : ''}`
    : '(unbound: edit inbox/tasks with @project)'
  lines.push(`root=${p.rootPath} · doc=${docTag}`)
  if (typeof p.routingHint === 'string' && p.routingHint.trim() !== '') {
    lines.push(`routingHint: ${p.routingHint.trim()}`)
  }
  if (typeof p.statusSummary === 'string' && p.statusSummary.trim() !== '') {
    lines.push(`statusSummary: ${p.statusSummary.trim()}`)
  }
  if (typeof p.statusMeta?.focus === 'string' && p.statusMeta.focus.trim() !== '') {
    lines.push(`focus: ${p.statusMeta.focus.trim()}`)
  }
  if (Array.isArray(p.statusMeta?.blockers) && p.statusMeta.blockers.length > 0) {
    lines.push(`blockers: ${p.statusMeta.blockers.join(' | ')}`)
  }
  if (Array.isArray(board.waitingApprovals) && board.waitingApprovals.length > 0) {
    lines.push(`waitingApprovals (${board.waitingApprovals.length}):`)
    for (const a of board.waitingApprovals) {
      const label = [a.kind, a.title, a.action].filter((x) => typeof x === 'string' && x !== '').join(' · ')
      lines.push(`- ${a.sessionId} req=${a.requestId}: ${label}`)
    }
  }
  if (Array.isArray(board.pendingAcceptances) && board.pendingAcceptances.length > 0) {
    lines.push(`pendingCards (${board.pendingAcceptances.length}) [更新须传原 card="acc_xxx"，严禁另开新卡]:`)
    for (const c of board.pendingAcceptances) {
      const todoTag = Array.isArray(c.todoIds) && c.todoIds.length > 0 ? ` todo=${c.todoIds.slice(0, 2).join(',')}` : ''
      const sessTag = typeof c.sessionId === 'string' && c.sessionId !== '' ? ` ses=${c.sessionId}` : ''
      lines.push(`- ${c.id} [${c.cardKind}/${c.turnState}] "${c.title}"${todoTag}${sessTag}`)
    }
  }
  if (Array.isArray(board.agents) && board.agents.length > 0) {
    lines.push(`deviceAgents (${board.agents.length}): ${board.agents.map((a) => `${a.name ?? a.id}(${a.kind}:${a.state ?? 'unknown'}, id=${a.id})`).join(', ')}`)
  } else {
    lines.push('deviceAgents: none')
  }
  if (Array.isArray(board.sessions) && board.sessions.length > 0) {
    lines.push(`sessions (${board.sessions.length}):`)
    for (const s of board.sessions) {
      const title = s.title !== '' ? s.title : s.id
      const pending = s.pendingCount > 0 ? ` pending=${s.pendingCount}` : ''
      const summary = compactRollingSummary(s.rollingSummary, 80)
      const summarySuffix = summary !== '' ? ` — ${summary}` : ''
      lines.push(`- ${s.id} [${s.state}${pending}] ${s.agentId} "${title}"${s.cwd ? ` cwd=${s.cwd}` : ''}${summarySuffix}`)
    }
  } else {
    lines.push('sessions: none')
  }
  if (typeof board.docOverview?.summary === 'string' && board.docOverview.summary.trim() !== '') {
    lines.push(`docSummary: ${board.docOverview.summary.trim()}`)
  }
  return boundBoard(lines.join('\n'), maxChars)
}

export type BoardDecision =
  | { kind: 'inject'; text: string; reason: 'changed' | 'unreachable' }
  | { kind: 'skip'; reason: 'unchanged' | 'not-modified' | 'still-unreachable' }

const digest = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Decides, per Chief session, whether a board message goes into the next request. */
export class BoardInjector {
  private readonly hub: HubClient
  private readonly maxChars: number
  private readonly state = new Map<string, { hash: string | undefined; etag: string | undefined; unreachable: boolean }>()

  constructor(hub: HubClient, maxChars: number) {
    this.hub = hub
    this.maxChars = maxChars
  }

  async next(sessionId: string, signal?: AbortSignal): Promise<BoardDecision> {
    const held = this.state.get(sessionId) ?? { hash: undefined, etag: undefined, unreachable: false }
    this.state.set(sessionId, held)
    const result = await this.hub.fetchBoard(signal, held.etag)
    if (result.kind === 'unreachable') {
      // One notice per outage, not one per turn: the context only grows when the situation changes.
      if (held.unreachable) return { kind: 'skip', reason: 'still-unreachable' }
      held.unreachable = true
      held.hash = undefined
      held.etag = undefined
      return { kind: 'inject', text: UNREACHABLE_NOTICE, reason: 'unreachable' }
    }
    held.unreachable = false
    if (result.kind === 'not-modified') return { kind: 'skip', reason: 'not-modified' }
    held.etag = result.etag
    const text = boundBoard(result.text, this.maxChars)
    const hash = digest(text)
    if (hash === held.hash) return { kind: 'skip', reason: 'unchanged' }
    held.hash = hash
    return { kind: 'inject', text, reason: 'changed' }
  }

  forget(sessionId: string): void {
    this.state.delete(sessionId)
  }
}

/** Decides, per Project Bot session, whether its scoped project board goes into the next request. */
export class ProjectBoardInjector {
  private readonly hub: HubClient
  private readonly maxChars: number
  private readonly state = new Map<string, { projectId: string; hash: string | undefined; unreachable: boolean }>()

  constructor(hub: HubClient, maxChars: number) {
    this.hub = hub
    this.maxChars = maxChars
  }

  async next(sessionId: string, projectId: string, signal?: AbortSignal): Promise<BoardDecision> {
    if (typeof this.hub.fetchProjectBoard !== 'function') return { kind: 'skip', reason: 'unchanged' }
    let held = this.state.get(sessionId)
    if (held === undefined || held.projectId !== projectId) {
      held = { projectId, hash: undefined, unreachable: false }
      this.state.set(sessionId, held)
    }
    const result = await this.hub.fetchProjectBoard(projectId, signal)
    if (result.kind === 'unreachable') {
      if (held.unreachable) return { kind: 'skip', reason: 'still-unreachable' }
      held.unreachable = true
      held.hash = undefined
      return { kind: 'inject', text: PROJECT_UNREACHABLE_NOTICE, reason: 'unreachable' }
    }
    held.unreachable = false
    if (result.kind === 'not-modified') return { kind: 'skip', reason: 'not-modified' }
    const text = boundBoard(result.text, this.maxChars)
    const hash = digest(text)
    if (hash === held.hash) return { kind: 'skip', reason: 'unchanged' }
    held.hash = hash
    return { kind: 'inject', text, reason: 'changed' }
  }

  forget(sessionId: string): void {
    this.state.delete(sessionId)
  }
}
