/**
 * Structured parser for Chief / Project Bot dispatch prompts (`project_dispatch`, `agent_send`, etc.).
 *
 * Turns raw server-formatted task envelopes such as:
 *   `[Anywhere 转发任务 · AnywhereAI (prj_xxx) · intent=execute]`
 * into clean human-readable sections (goal, intent badge, merge notice, background context,
 * acceptance criteria, task ticket id, and collapsible system protocol boilerplate),
 * while falling back gracefully to clean Markdown summary extraction for unstructured dispatches.
 */
import { stripWikilinksForPreview } from '../chat/wikilinks'

export type DispatchIntent = 'execute' | 'sync' | 'query' | 'other'

export interface ParsedDispatchPrompt {
  /** True when the prompt matches the structured `[Anywhere 转发任务 · ...]` envelope. */
  structured: boolean
  projectName?: string
  projectId?: string
  rawIntent?: string
  intent?: DispatchIntent
  merged: boolean
  mergeNotice?: string
  readOnlyNotice?: string
  permissionNote?: string
  /** Primary goal body (for structured prompts) or clean summary text (for unstructured prompts). */
  goal: string
  /** Concise single/two-line collapsed preview; guaranteed never to expose the raw protocol bracket header. */
  summary: string
  criteria: string[]
  context?: string
  relatedHistory?: string
  taskId?: string
  extraBody?: string
  /** Raw header + automated system routing/receipt reminders tucked behind a secondary toggle. */
  protocolNotes: string[]
}

const DISPATCH_HEADER_RE = /^\[Anywhere 转发任务\s*·\s*([^·\]]+?)(?:\s*\(([^)]+)\))?(?:\s*·\s*([^\]]+))?\]$/

function normalizeIntent(raw?: string): DispatchIntent | undefined {
  if (!raw) return undefined
  const lower = raw.trim().toLowerCase()
  if (!lower) return undefined
  if (lower === 'execute' || lower === 'exec' || lower === 'act' || lower === 'run') return 'execute'
  if (lower === 'sync' || lower === 'notify' || lower === 'update') return 'sync'
  if (lower === 'query' || lower === 'ask' || lower === 'explore' || lower === 'discuss' || lower === 'consult' || lower === 'read') return 'query'
  return 'other'
}

export function cleanPreviewLine(line: string): string {
  return stripWikilinksForPreview(line)
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s?/, '')
    .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function fallbackDispatchSummary(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let inFence = false
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const clean = cleanPreviewLine(line)
    if (clean) return clean.length > 140 ? `${clean.slice(0, 139)}…` : clean
  }
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 140 ? `${flat.slice(0, 139)}…` : flat
}

type SectionKey =
  | 'none'
  | 'goal'
  | 'criteria'
  | 'context'
  | 'related'
  | 'protocol'
  | 'merge'
  | 'readonly'

function trimLines(lines: string[]): string {
  return lines.join('\n').replace(/^\n+|\n+$/g, '').trim()
}

/**
 * Parse a dispatch message into clean visual sections.
 * Never throws and never drops unrecognized user-written lines.
 */
export function parseDispatchPrompt(rawText: string): ParsedDispatchPrompt {
  const normalized = rawText.replace(/\r\n/g, '\n').trim()
  if (!normalized) {
    return { structured: false, merged: false, goal: '', summary: '', criteria: [], protocolNotes: [] }
  }

  const lines = normalized.split('\n')
  const firstLine = (lines[0] ?? '').trim()
  const headerMatch = DISPATCH_HEADER_RE.exec(firstLine)

  if (!headerMatch) {
    const summary = fallbackDispatchSummary(normalized)
    return {
      structured: false,
      merged: false,
      goal: summary,
      summary,
      criteria: [],
      protocolNotes: [],
    }
  }

  const projectName = headerMatch[1]?.trim() || undefined
  const projectId = headerMatch[2]?.trim() || undefined
  const metaTail = headerMatch[3]?.trim() ?? ''
  const intentMatch = /\bintent\s*=\s*([a-zA-Z0-9_-]+)/i.exec(metaTail)
  const rawIntent = intentMatch?.[1]?.trim()
  let intent = normalizeIntent(rawIntent)

  const goalLines: string[] = []
  const criteriaLines: string[] = []
  const contextLines: string[] = []
  const relatedLines: string[] = []
  const mergeLines: string[] = []
  const readOnlyLines: string[] = []
  const permissionLines: string[] = []
  const extraLines: string[] = []
  const protocolNotes: string[] = [firstLine]

  let active: SectionKey = 'none'
  let activeProtocolBuf: string[] = []
  let taskId: string | undefined
  let merged = false

  const flushProtocol = (): void => {
    const text = trimLines(activeProtocolBuf)
    if (text) protocolNotes.push(text)
    activeProtocolBuf = []
  }

  const pushToActive = (line: string): void => {
    switch (active) {
      case 'goal': goalLines.push(line); break
      case 'criteria': criteriaLines.push(line); break
      case 'context': contextLines.push(line); break
      case 'related': relatedLines.push(line); break
      case 'merge': mergeLines.push(line); break
      case 'readonly': readOnlyLines.push(line); break
      case 'protocol': activeProtocolBuf.push(line); break
      case 'none':
        extraLines.push(line)
        break
    }
  }

  for (let i = 1; i < lines.length; i++) {
    const raw = lines[i]!
    const trimmed = raw.trim()

    if (!trimmed) {
      // Preserve paragraph breaks inside active multi-line sections
      if (active === 'goal' || active === 'context' || active === 'related') {
        pushToActive('')
      } else if (active === 'none' && extraLines.length > 0) {
        extraLines.push('')
      } else if (active === 'protocol') {
        flushProtocol()
        active = 'none'
      } else if (active === 'merge' || active === 'readonly') {
        active = 'none'
      }
      continue
    }

    // Detect known structured envelope headers
    if (trimmed.startsWith('[权限提示]')) {
      flushProtocol()
      active = 'readonly'
      readOnlyLines.push(trimmed.replace(/^\[权限提示\]\s*/, ''))
      continue
    }
    if (trimmed.startsWith('[工单去重增量合并]')) {
      flushProtocol()
      merged = true
      active = 'merge'
      mergeLines.push(trimmed.replace(/^\[工单去重增量合并\]\s*/, ''))
      continue
    }
    if (trimmed.startsWith('任务内容：') || trimmed.startsWith('任务内容:')) {
      flushProtocol()
      active = 'goal'
      const rest = trimmed.replace(/^任务内容[：:]\s*/, '')
      if (rest) goalLines.push(rest)
      continue
    }
    if (trimmed.startsWith('用户/来源明确给出的验收标准：') || trimmed.startsWith('用户/来源明确给出的验收标准:')) {
      flushProtocol()
      active = 'criteria'
      const rest = trimmed.replace(/^用户\/来源明确给出的验收标准[：:]\s*/, '')
      if (rest) criteriaLines.push(rest)
      continue
    }
    if (trimmed.startsWith('说明：上游仅转发原始任务诉求') || trimmed.startsWith('说明: 上游仅转发原始任务诉求')) {
      flushProtocol()
      active = 'protocol'
      activeProtocolBuf.push(trimmed)
      continue
    }
    if (trimmed.startsWith('背景线索：') || trimmed.startsWith('背景线索:')) {
      flushProtocol()
      active = 'context'
      const rest = trimmed.replace(/^背景线索[：:]\s*/, '')
      if (rest) contextLines.push(rest)
      continue
    }
    if (trimmed.startsWith('【相关历史探索摘要') || trimmed.startsWith('【项目历史相关探索摘要')) {
      flushProtocol()
      active = 'related'
      relatedLines.push(trimmed)
      continue
    }
    if (trimmed.startsWith('关联任务：') || trimmed.startsWith('关联任务:')) {
      flushProtocol()
      const rest = trimmed.replace(/^关联任务[：:]\s*/, '')
      const idMatch = /^([^\s（(]+)/.exec(rest)
      if (idMatch?.[1]) taskId = idMatch[1].trim()
      active = 'protocol'
      activeProtocolBuf.push(trimmed)
      continue
    }
    if (trimmed.startsWith('权限要求：') || trimmed.startsWith('权限要求:')) {
      flushProtocol()
      permissionLines.push(trimmed.replace(/^权限要求[：:]\s*/, ''))
      active = 'protocol'
      activeProtocolBuf.push(trimmed)
      continue
    }
    if (
      trimmed.startsWith('待办与验收提示：')
      || trimmed.startsWith('待办与验收提示:')
      || trimmed.startsWith('[回执提示]')
      || trimmed.startsWith('[单向同步')
    ) {
      flushProtocol()
      if (trimmed.startsWith('[单向同步') && !intent) intent = 'sync'
      active = 'protocol'
      activeProtocolBuf.push(trimmed)
      continue
    }

    pushToActive(raw)
  }
  flushProtocol()

  const goal = trimLines(goalLines)
  const context = trimLines(contextLines) || undefined
  const relatedHistory = trimLines(relatedLines) || undefined
  const mergeNotice = trimLines(mergeLines) || undefined
  const readOnlyNotice = trimLines(readOnlyLines) || undefined
  const permissionNote = trimLines(permissionLines) || undefined
  const extraBody = trimLines(extraLines) || undefined

  const criteria = criteriaLines
    .map((l) => l.trim().replace(/^[-*+]\s+/, '').trim())
    .filter(Boolean)

  const summarySource = goal || context || mergeNotice || extraBody || projectName || ''
  const summary = fallbackDispatchSummary(summarySource)

  return {
    structured: true,
    ...(projectName ? { projectName } : {}),
    ...(projectId ? { projectId } : {}),
    ...(rawIntent ? { rawIntent } : {}),
    ...(intent ? { intent } : {}),
    merged,
    ...(mergeNotice ? { mergeNotice } : {}),
    ...(readOnlyNotice ? { readOnlyNotice } : {}),
    ...(permissionNote ? { permissionNote } : {}),
    goal: goal || (!context && !mergeNotice && !readOnlyNotice && !extraBody ? summary : ''),
    summary,
    criteria,
    ...(context ? { context } : {}),
    ...(relatedHistory ? { relatedHistory } : {}),
    ...(taskId ? { taskId } : {}),
    ...(extraBody ? { extraBody } : {}),
    protocolNotes,
  }
}
