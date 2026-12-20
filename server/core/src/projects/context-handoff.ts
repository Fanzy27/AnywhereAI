/**
 * On-demand Verbatim-Quote Context Transfer Packet (≤2,000 tokens, v4 C2)
 * AND explicit execution-agent Deliverable Manifest Parser (v4 D & A3 90s fallback).
 *
 * Design invariants:
 *  1) Human quotes are ALWAYS verbatim from DB (`acceptances.replies` where `by='user'` or
 *     `session_events` `user_message` with user origin) paired with explicit source anchors
 *     (`acceptance_reply:<cardId>:<replyId>` / `chat_turn:<sessionId>#<seq>`). NEVER LLM-paraphrased.
 *  2) System-summarized findings & ruled-out approaches are explicitly labeled
 *     `"由系统摘要生成，仅供参考"`.
 *  3) Private/sensitive sessions (`privacy !== 'normal'`) NEVER leak text or file paths.
 *  4) Strict ≤2,000 token hard cap (priority-ordered: Goal+DoneWhen & Verbatim Human Quotes
 *     preserved first; Code Anchors & Artifacts next; System Summaries trimmed first).
 *  5) `extractDeclaredDeliverables(replyText, cwd)` ONLY parses explicit deliverable declarations
 *     (never blindly scrapes arbitrary file paths from prose/logs) and normalizes relative paths against `cwd`.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { nativeQuestionReply } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import { scrubText } from '../util/scrub.ts'
import { truncateText } from '../digest/summarize.ts'

export const MAX_CONTEXT_TRANSFER_TOKENS = 2_000
export const SYSTEM_SUMMARY_DISCLAIMER = '由系统摘要生成，仅供参考'

export interface VerbatimHumanQuote {
  /** Exact verbatim quote from the human user (never paraphrased by an LLM). */
  quote: string
  /** Structured traceability anchor (`acceptance_reply` | `acceptance_decision` | `chat_turn` | `explicit`). */
  anchor:
    | { kind: 'acceptance_reply'; acceptanceId: string; replyId: string; createdAt?: number | undefined }
    | { kind: 'acceptance_decision'; acceptanceId: string; action?: string | undefined; createdAt?: number | undefined }
    | { kind: 'chat_turn'; sessionId: string; seq: number; createdAt?: number | undefined }
    | { kind: 'explicit'; ref: string }
  /** Formatted short anchor tag for Markdown rendering. */
  anchorLabel: string
  createdAt?: number | undefined
}

export interface SystemFindingItem {
  sessionId: string
  turn?: number | undefined
  kind: 'verified_finding' | 'ruled_out'
  text: string
  /** Explicit provenance label mandated by v4 C2. */
  disclaimer: typeof SYSTEM_SUMMARY_DISCLAIMER
}

export interface ContextTransferPacketParams {
  taskId?: string | null | undefined
  cardId?: string | null | undefined
  projectId?: string | null | undefined
  /** Origin chat session ID where the user initiated the ticket (for verbatim chat quotes). */
  originSessionId?: string | null | undefined
  /** Prior execution session IDs to pull findings, code anchors (`filesEdited` + `filesReadHot`), and artifacts from. */
  sourceSessionIds?: readonly string[] | undefined
  /** Optional working directory for normalizing relative declared deliverable paths. */
  cwd?: string | null | undefined
  /** Optional explicit overrides/additions when ticket is being created in-flight. */
  title?: string | undefined
  goal?: string | undefined
  doneWhen?: readonly string[] | undefined
  extraHumanQuotes?: readonly { quote: string; ref: string; createdAt?: number }[] | undefined
  extraArtifactPaths?: readonly string[] | undefined
  /** Hard token budget (default and upper cap: 2,000). */
  maxTokens?: number | undefined
}

export interface ContextTransferPacket {
  ticket: {
    taskId?: string | undefined
    title: string
    goal: string
    doneWhen: string[]
  }
  /** Verbatim human quotes + source anchors (never LLM-paraphrased). */
  humanQuotes: VerbatimHumanQuote[]
  /** System-summarized verified findings (explicitly labeled "由系统摘要生成，仅供参考"). */
  verifiedFindings: SystemFindingItem[]
  /** System-summarized failed/ruled-out approaches (explicitly labeled "由系统摘要生成，仅供参考"). */
  ruledOutApproaches: SystemFindingItem[]
  /** Code anchors from TurnFold (`filesEdited` + `filesReadHot`). */
  codeAnchors: {
    filesEdited: string[]
    filesReadHot: string[]
  }
  /** Known deliverable / artifact file paths. */
  artifactPaths: string[]
  /** Compact Markdown packet ready to inject into a new execution session, strictly ≤ maxTokens. */
  rendered: string
  estimatedTokens: number
  truncated: boolean
}

export interface DeclaredDeliverable {
  /** Normalized path (resolved against `cwd` when relative and `cwd` is provided). */
  path: string
  /** Original path token as declared by the execution agent. */
  rawPath: string
  /** Relative path from `cwd` when the deliverable lives inside `cwd`. */
  relativePath?: string | undefined
  /** Human-readable title extracted from Markdown link or bold label, if present. */
  title?: string | undefined
  /** Short description extracted after dash/colon on the same bullet line, if present. */
  description?: string | undefined
}

// ── Token estimation (conservative upper bound for CJK + ASCII) ─────────────────────────────────────────────

const CJK_CHAR_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]/g

/**
 * Conservative deterministic token estimator (zero external dependencies):
 * counts CJK characters at ~0.75 tokens/char and ASCII/other characters at ~0.28 tokens/char
 * so real model tokenizers (tiktoken / SentencePiece) stay strictly under the 2,000-token ceiling.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  const cjkMatches = text.match(CJK_CHAR_RE)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const otherCount = Math.max(0, text.length - cjkCount)
  return Math.ceil(cjkCount * 0.75 + otherCount * 0.28)
}

function stripPreTurnWrapper(text: string): string {
  return text.replace(/^\s*\[Anywhere Pre-Turn Context\]\r?\n[\s\S]*?\r?\n\[\/Anywhere Pre-Turn Context\](?:\r?\n)*/g, '').trim()
}

function capVerbatimQuote(raw: string, maxChars = 420): string {
  const clean = raw.replace(/\r\n/g, '\n').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars - 8).trimEnd()}…[原文截断]`
}

function formatAnchor(anchor: VerbatimHumanQuote['anchor']): string {
  switch (anchor.kind) {
    case 'acceptance_reply':
      return `验收卡 ${anchor.acceptanceId} 回复 #${anchor.replyId}`
    case 'acceptance_decision':
      return `验收卡 ${anchor.acceptanceId}${anchor.action ? ` (${anchor.action})` : ''}`
    case 'chat_turn':
      return `对话 ${anchor.sessionId} #seq:${String(anchor.seq)}`
    case 'explicit':
      return anchor.ref
  }
}

// ── Explicit Execution-Agent Deliverable Manifest Parser (v4 D & A3) ────────────────────────────────────────

const DELIVERABLE_SECTION_HEADER_RE = /^(?:#{1,6}\s*|\*{1,2})?(?:最终)?(?:交付物|交付清单|交付产物|交付文件|产出文件|产出清单|产出物|生成文件|产物清单|报告路径|Deliverables?|Final Deliverables?|Output Files?|Generated Files?|Artifacts?)(?:\*{1,2})?\s*(?:[（(][^）)\n]{1,40}[）)])?\s*[：:]?\s*(.*)$/i
const NEXT_SECTION_HEADER_RE = /^#{1,6}\s+\S/
const FENCE_RE = /^\s*(?:`{3,}|~{3,})/
const NOISE_DELIVERABLE_PATH_RE = /(?:^|[\\/])(?:node_modules|\.git|dist|build|coverage|lcov-report|__pycache__|\.venv|\.next|\.nuxt|\.pytest_cache|\.cache|\.DS_Store|Thumbs\.db|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)(?:[\\/]|$)|\.(?:tmp|temp|bak|swp|swo|log|orig|pyc|pyo|class|o|obj)$/i
const URL_SCHEME_RE = /^(?:https?|mailto|data|javascript|tel|ftp):/i
const PLACEHOLDER_PATH_RE = /<[^>]+>|\{\{[^}]+\}\}|^\.\.\.$|^(?:无|none|n\/a|暂无|略)$/i

const MARKDOWN_LINK_RE = /\[([^\]]{1,160})\]\(\s*<?([^)\s>][^)>]*?)>?\s*\)/
const BACKTICK_PATH_RE = /`([^`\r\n]{2,400})`/g
const BARE_PATH_RE = /(?:file:\/\/\/[^\s"'`<>()[\]，。；：！？]+|(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/]|[A-Za-z0-9._-]+\/)[A-Za-z0-9._\-\u4e00-\u9fff\\/]+\.[A-Za-z0-9]{1,10}(?:#L\d+(?:-L?\d+)?)?)/g

function cleanCandidatePath(raw: string): string | null {
  let s = raw.trim()
  if (!s) return null
  s = s.replace(/^['"`<([{「『]+/, '').replace(/['"`>)\]}」』.,;:!?，。；：！？]+$/, '').trim()
  if (!s || URL_SCHEME_RE.test(s) || s.startsWith('#') || PLACEHOLDER_PATH_RE.test(s)) return null
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '')
    try { s = decodeURIComponent(s) } catch { /* keep raw */ }
  } else if (/:\/\//.test(s)) {
    return null
  }
  // Strip trailing line anchor (`#L10-L20` or `:42` or `:42:10`)
  s = s.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '')
  if (!s || s.length > 4_096 || s.includes('\0') || /[\r\n]/.test(s)) return null
  if (s === '.' || s === '..' || s === '/' || s === '\\' || s.endsWith('/') || s.endsWith('\\')) return null
  // Require at least one path separator OR a plausible filename with extension
  const base = s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1)
  if (!base || !/\.[A-Za-z0-9]{1,10}$/.test(base)) return null
  if (NOISE_DELIVERABLE_PATH_RE.test(s)) return null
  return s
}

function normalizeDeliverablePath(rawPath: string, cwd?: string | null): { path: string; relativePath?: string } {
  const cleanCwd = typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : null
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return { path: rawPath }
  }
  if (/^[A-Za-z]:[\\/]/.test(rawPath) || isAbsolute(rawPath)) {
    const abs = /^[A-Za-z]:[\\/]/.test(rawPath) ? rawPath : resolve(rawPath)
    if (cleanCwd && isAbsolute(cleanCwd) && !/^[A-Za-z]:[\\/]/.test(rawPath)) {
      const rel = relative(resolve(cleanCwd), abs)
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        return { path: abs, relativePath: rel.split(sep).join('/') }
      }
    }
    return { path: abs }
  }
  const strippedRel = rawPath.replace(/^\.\//, '')
  if (cleanCwd) {
    const joined = resolve(cleanCwd, strippedRel)
    const rel = relative(resolve(cleanCwd), joined)
    return {
      path: joined,
      ...(rel && !rel.startsWith('..') && !isAbsolute(rel) ? { relativePath: rel.split(sep).join('/') } : {}),
    }
  }
  return { path: strippedRel, relativePath: strippedRel.replace(/\\/g, '/') }
}

function parseDeliverableLine(line: string, cwd?: string | null): DeclaredDeliverable[] {
  const stripped = line.replace(/^\s*(?:[-*+•]|\d+[.)、])\s*/, '').trim()
  if (!stripped || PLACEHOLDER_PATH_RE.test(stripped)) return []

  const results: DeclaredDeliverable[] = []
  const pushItem = (rawToken: string, title?: string, description?: string): void => {
    const cleaned = cleanCandidatePath(rawToken)
    if (!cleaned) return
    const norm = normalizeDeliverablePath(cleaned, cwd)
    const cleanTitle = title?.trim().replace(/^\*+|\*+$/g, '').trim()
    const cleanDesc = description?.trim().replace(/^[-—–:：|·\s]+/, '').trim()
    results.push({
      path: norm.path,
      rawPath: cleaned,
      ...(norm.relativePath ? { relativePath: norm.relativePath } : {}),
      ...(cleanTitle && cleanTitle !== cleaned && cleanTitle !== norm.path ? { title: cleanTitle.slice(0, 160) } : {}),
      ...(cleanDesc && cleanDesc !== cleanTitle ? { description: cleanDesc.slice(0, 300) } : {}),
    })
  }

  // 1) Markdown link `[Title](path)`
  const linkMatch = MARKDOWN_LINK_RE.exec(stripped)
  if (linkMatch) {
    const target = linkMatch[2]!.trim()
    if (URL_SCHEME_RE.test(target) || target.startsWith('#')) return []
    const after = stripped.slice(linkMatch.index + linkMatch[0].length)
    pushItem(target, linkMatch[1]!, after)
    if (results.length > 0) return results
  }

  // 2) Backtick-wrapped path(s), with optional bold/text label before or description after
  const backticks = [...stripped.matchAll(BACKTICK_PATH_RE)]
  if (backticks.length > 0) {
    for (let i = 0; i < backticks.length; i++) {
      const m = backticks[i]!
      const token = m[1]!
      const before = i === 0 ? stripped.slice(0, m.index).replace(/[:：\-—–\s]+$/, '').trim() : ''
      const nextStart = i + 1 < backticks.length ? backticks[i + 1]!.index! : stripped.length
      const after = stripped.slice(m.index! + m[0].length, nextStart).replace(/^[\s（(]+|[）)\s]+$/g, '').trim()
      pushItem(token, before || undefined, after || undefined)
    }
    if (results.length > 0) return results
  }

  // 3) Bare path token on bullet line (strip non-file URLs first so `https://` never mis-matches drive-letter pattern)
  const bareScan = stripped.replace(/(?:https?|mailto|ftp|data):\/\/[^\s)>\]"'`]+/gi, ' ')
  const bareMatches = [...bareScan.matchAll(BARE_PATH_RE)]
  for (let i = 0; i < bareMatches.length; i++) {
    const m = bareMatches[i]!
    const token = m[0]!
    const before = i === 0 ? bareScan.slice(0, m.index).replace(/[:：\-—–\s]+$/, '').trim() : ''
    const nextStart = i + 1 < bareMatches.length ? bareMatches[i + 1]!.index! : bareScan.length
    const after = bareScan.slice(m.index! + token.length, nextStart).trim()
    pushItem(token, before || undefined, after || undefined)
  }
  return results
}

/**
 * Parse explicit deliverable declarations from an execution agent's reply text.
 * - ONLY extracts items explicitly listed under a deliverable heading/label (e.g. `## 交付物`, `交付清单：`, `Deliverables:`).
 * - Normalizes relative paths against `cwd`, strips line anchors / `file://`, and ignores build/coverage/temp noise.
 * - Returns `[]` when the reply has no explicit deliverable declaration (never blindly scrapes prose).
 */
export function extractDeclaredDeliverables(
  replyText: string | null | undefined,
  cwd?: string | null | undefined,
): DeclaredDeliverable[] {
  if (typeof replyText !== 'string' || replyText.trim() === '') return []

  const lines = replyText.replace(/\r\n/g, '\n').split('\n')
  const out: DeclaredDeliverable[] = []
  const seen = new Set<string>()
  let inFence = false
  let inDeliverableSection = false
  let blankStreak = 0

  const add = (items: readonly DeclaredDeliverable[]): void => {
    for (const item of items) {
      const key = item.path.toLowerCase()
      if (seen.has(key) || out.length >= 20) continue
      seen.add(key)
      out.push(item)
    }
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (FENCE_RE.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    const headerMatch = DELIVERABLE_SECTION_HEADER_RE.exec(trimmed)
    if (headerMatch) {
      inDeliverableSection = true
      blankStreak = 0
      const inlineRest = (headerMatch[1] ?? '').trim()
      if (inlineRest) {
        add(parseDeliverableLine(inlineRest, cwd))
        // If it was a plain single-line `交付物：path` (not a heading) and we already parsed items, keep scanning only if next lines are bullets.
      }
      continue
    }

    if (!inDeliverableSection) continue

    if (trimmed === '') {
      blankStreak++
      if (blankStreak >= 2) inDeliverableSection = false
      continue
    }
    blankStreak = 0

    if (NEXT_SECTION_HEADER_RE.test(trimmed)) {
      inDeliverableSection = false
      continue
    }

    // Inside a deliverable section, parse bullet / numbered lines or standalone path lines.
    const isListLine = /^\s*(?:[-*+•]|\d+[.)、])\s+/.test(rawLine)
    const parsed = parseDeliverableLine(trimmed, cwd)
    if (parsed.length > 0) {
      add(parsed)
    } else if (!isListLine) {
      // Non-bullet prose without any path ends the deliverable block.
      inDeliverableSection = false
    }
  }

  return out
}

// ── Context Transfer Packet Builder (v4 C2) ─────────────────────────────────────────────────────────────────

interface TaskBriefRow {
  id: string
  title: string
  goal: string
  done_when: unknown
  session_ids: unknown
  origin_session_id: string | null
  project_id: string | null
}

interface AcceptanceContextRow {
  id: string
  task_id: string | null
  session_id: string | null
  status: string
  title: string | null
  summary: string | null
  reason: string | null
  decision_note: string | null
  decided_by: string | null
  decided_at: number | string | null
  replies: unknown
  files: unknown
  docs: unknown
  images: unknown
}

interface ChatUserEventRow {
  session_id: string
  seq: number | string
  payload: Record<string, unknown>
  received_at: number | string
}

interface DigestContextRow {
  session_id: string
  turn: number
  query_summary: string | null
  reply_summary: string | null
  reply_text: string | null
  outcome: string
  files_touched: { paths?: string[]; total?: number; readHot?: string[] } | null
  ended_at: number | string | null
}

function renderPacketMarkdown(packet: {
  ticket: ContextTransferPacket['ticket']
  humanQuotes: readonly VerbatimHumanQuote[]
  verifiedFindings: readonly SystemFindingItem[]
  ruledOutApproaches: readonly SystemFindingItem[]
  codeAnchors: ContextTransferPacket['codeAnchors']
  artifactPaths: readonly string[]
}): string {
  const sections: string[] = ['## 任务交接上下文包（Context Transfer Packet）']

  // 1. Ticket goal & done-when
  const goalLines = [`### 1. 工单目标与完成标准`]
  if (packet.ticket.taskId || packet.ticket.title) {
    goalLines.push(`- **任务**：${packet.ticket.title || packet.ticket.taskId}${packet.ticket.taskId && packet.ticket.title ? `（\`${packet.ticket.taskId}\`）` : ''}`)
  }
  if (packet.ticket.goal && packet.ticket.goal !== packet.ticket.title) {
    goalLines.push(`- **目标**：${packet.ticket.goal}`)
  }
  if (packet.ticket.doneWhen.length > 0) {
    goalLines.push(`- **完成标准**：`)
    for (const item of packet.ticket.doneWhen) goalLines.push(`  - ${item}`)
  }
  sections.push(goalLines.join('\n'))

  // 2. Verbatim human quotes + source anchors
  if (packet.humanQuotes.length > 0) {
    const qLines = [`### 2. 用户原话与决策出处（逐字原文，严禁偏离）`]
    for (const q of packet.humanQuotes) {
      const quotedBody = q.quote.split('\n').map((l) => `> ${l}`).join('\n')
      qLines.push(`- 出处：**${q.anchorLabel}**\n${quotedBody}`)
    }
    sections.push(qLines.join('\n'))
  }

  // 3. System-summarized verified findings & ruled-out approaches
  if (packet.verifiedFindings.length > 0 || packet.ruledOutApproaches.length > 0) {
    const fLines = [`### 3. 历史探索发现与已排除方案（${SYSTEM_SUMMARY_DISCLAIMER}）`]
    if (packet.verifiedFindings.length > 0) {
      fLines.push(`- **已确认发现（${SYSTEM_SUMMARY_DISCLAIMER}）**：`)
      for (const f of packet.verifiedFindings) {
        fLines.push(`  - [${f.sessionId}${f.turn !== undefined ? ` T${String(f.turn)}` : ''}] ${f.text}`)
      }
    }
    if (packet.ruledOutApproaches.length > 0) {
      fLines.push(`- **已排除 / 失败尝试（${SYSTEM_SUMMARY_DISCLAIMER}）**：`)
      for (const r of packet.ruledOutApproaches) {
        fLines.push(`  - [${r.sessionId}${r.turn !== undefined ? ` T${String(r.turn)}` : ''}] ${r.text}`)
      }
    }
    sections.push(fLines.join('\n'))
  }

  // 4. Code anchors (`filesEdited` + `filesReadHot`)
  if (packet.codeAnchors.filesEdited.length > 0 || packet.codeAnchors.filesReadHot.length > 0) {
    const cLines = [`### 4. 代码锚点`]
    if (packet.codeAnchors.filesEdited.length > 0) {
      cLines.push(`- **已修改文件（filesEdited）**：${packet.codeAnchors.filesEdited.map((p) => `\`${p}\``).join('、')}`)
    }
    if (packet.codeAnchors.filesReadHot.length > 0) {
      cLines.push(`- **高频阅读文件（filesReadHot）**：${packet.codeAnchors.filesReadHot.map((p) => `\`${p}\``).join('、')}`)
    }
    sections.push(cLines.join('\n'))
  }

  // 5. Artifact file paths
  if (packet.artifactPaths.length > 0) {
    const aLines = [`### 5. 已有产物路径`]
    for (const p of packet.artifactPaths) aLines.push(`- \`${p}\``)
    sections.push(aLines.join('\n'))
  }

  return sections.join('\n\n')
}

export async function buildContextTransferPacket(
  db: Db,
  params: ContextTransferPacketParams,
): Promise<ContextTransferPacket> {
  const maxTokens = Math.min(Math.max(200, params.maxTokens ?? MAX_CONTEXT_TRANSFER_TOKENS), MAX_CONTEXT_TRANSFER_TOKENS)
  const taskId = params.taskId?.trim() || undefined
  const cardId = params.cardId?.trim() || undefined

  // 1) Ticket goal & done-when
  let taskRow: TaskBriefRow | undefined
  if (taskId) {
    taskRow = (await db.query<TaskBriefRow>(
      `SELECT id, title, goal, done_when, session_ids, origin_session_id, project_id FROM tasks WHERE id = $1 LIMIT 1`,
      [taskId],
    )).rows[0]
  }

  const doneWhen: string[] = []
  const rawDone = params.doneWhen ?? (Array.isArray(taskRow?.done_when) ? taskRow.done_when : [])
  for (const d of rawDone) {
    if (typeof d === 'string' && d.trim() !== '' && !doneWhen.includes(d.trim())) {
      doneWhen.push(truncateText(d.trim(), 240))
    }
  }

  const ticket: ContextTransferPacket['ticket'] = {
    ...(taskId ? { taskId } : {}),
    title: truncateText((params.title ?? taskRow?.title ?? '').trim(), 200),
    goal: truncateText((params.goal ?? taskRow?.goal ?? params.title ?? taskRow?.title ?? '').trim(), 600),
    doneWhen: doneWhen.slice(0, 10),
  }

  // Resolve source sessions & origin session
  const sourceSessionSet = new Set<string>()
  for (const sid of params.sourceSessionIds ?? []) {
    if (typeof sid === 'string' && sid.trim() !== '') sourceSessionSet.add(sid.trim())
  }
  if (Array.isArray(taskRow?.session_ids)) {
    for (const sid of taskRow.session_ids) {
      if (typeof sid === 'string' && sid.trim() !== '') sourceSessionSet.add(sid.trim())
    }
  }
  const originSessionId = params.originSessionId?.trim() || taskRow?.origin_session_id?.trim() || undefined

  // Privacy filter: ONLY pull text/paths from `privacy = 'normal'` sessions!
  const candidateSessionIds = [...new Set([...sourceSessionSet, ...(originSessionId ? [originSessionId] : [])])]
  const normalSessions = new Set<string>()
  const cwdBySession = new Map<string, string>()
  if (candidateSessionIds.length > 0) {
    const sRows = (await db.query<{ id: string; privacy: string; cwd: string | null }>(
      `SELECT id, privacy, cwd FROM sessions WHERE id = ANY($1::text[])`,
      [candidateSessionIds],
    )).rows
    for (const r of sRows) {
      if (r.privacy === 'normal') normalSessions.add(r.id)
      if (r.cwd) cwdBySession.set(r.id, r.cwd)
    }
  }
  const normalSourceIds = [...sourceSessionSet].filter((id) => normalSessions.has(id))

  // 2) Verbatim human quotes + source anchors + acceptance artifacts
  const humanQuotes: VerbatimHumanQuote[] = []
  const seenQuotes = new Set<string>()
  const pushHumanQuote = (quote: string, anchor: VerbatimHumanQuote['anchor'], createdAt?: number): void => {
    const verbatim = capVerbatimQuote(scrubText(quote).text)
    if (!verbatim) return
    const key = `${anchor.kind}:${verbatim}`
    if (seenQuotes.has(key)) return
    seenQuotes.add(key)
    humanQuotes.push({
      quote: verbatim,
      anchor,
      anchorLabel: formatAnchor(anchor),
      ...(createdAt !== undefined ? { createdAt } : {}),
    })
  }

  for (const extra of params.extraHumanQuotes ?? []) {
    if (typeof extra.quote === 'string' && extra.quote.trim() !== '') {
      pushHumanQuote(extra.quote, { kind: 'explicit', ref: extra.ref }, extra.createdAt)
    }
  }

  const artifactSet = new Set<string>()
  const pushArtifact = (raw: unknown): void => {
    if (typeof raw !== 'string') return
    const clean = raw.trim()
    if (clean !== '' && clean.length <= 4_096 && !artifactSet.has(clean)) {
      artifactSet.add(clean)
    }
  }
  for (const p of params.extraArtifactPaths ?? []) pushArtifact(p)

  const ruledOutApproaches: SystemFindingItem[] = []
  const verifiedFindings: SystemFindingItem[] = []
  const seenFindings = new Set<string>()

  // Load related acceptance cards (for verbatim user replies, rejection decisions, and artifacts)
  // Privacy gate: never leak acceptances belonging to non-'normal' (e.g. private) sessions into CTP.
  const accClauses: string[] = []
  const accArgs: unknown[] = []
  if (cardId) {
    accArgs.push(cardId)
    accClauses.push(`a.id = $${String(accArgs.length)}`)
  }
  if (taskId) {
    accArgs.push(taskId)
    accClauses.push(`a.task_id = $${String(accArgs.length)}`)
  }
  if (normalSourceIds.length > 0) {
    accArgs.push(normalSourceIds)
    accClauses.push(`a.session_id = ANY($${String(accArgs.length)}::text[])`)
  }

  if (accClauses.length > 0) {
    const inboxRow = (await db.query<{ enabled: boolean; data_state: string }>(
      `SELECT enabled, data_state FROM installed_plugins WHERE plugin_id = 'anywhere.inbox' LIMIT 1`,
    ).catch(() => ({ rows: [] as Array<{ enabled: boolean; data_state: string }> }))).rows[0]
    const inboxActive = !inboxRow || (inboxRow.enabled === true && inboxRow.data_state === 'active')
    const accRows = inboxActive
      ? (await db.query<AcceptanceContextRow>(
          `SELECT a.id, a.task_id, a.session_id, a.status, a.title, a.summary, a.reason, a.decision_note, a.decided_by, a.decided_at,
                  a.replies, a.files, a.docs, a.images
             FROM acceptances a
             LEFT JOIN sessions s ON s.id = a.session_id
            WHERE (${accClauses.join(' OR ')})
              AND (a.session_id IS NULL OR s.privacy = 'normal')
            ORDER BY COALESCE(a.updated_at, a.created_at) DESC
            LIMIT 6`,
          accArgs,
        )).rows
      : []

    for (const card of accRows) {
      // Verbatim user replies on acceptance card
      if (Array.isArray(card.replies)) {
        for (const r of card.replies) {
          if (!r || typeof r !== 'object') continue
          const rec = r as Record<string, unknown>
          if (rec['by'] !== 'user' || typeof rec['text'] !== 'string' || rec['text'].trim() === '') continue
          const replyId = typeof rec['id'] === 'string' && rec['id'].trim() !== '' ? rec['id'].trim() : 'unknown'
          const createdAt = typeof rec['createdAt'] === 'number' ? rec['createdAt'] : undefined
          pushHumanQuote(
            rec['text'],
            { kind: 'acceptance_reply', acceptanceId: card.id, replyId, createdAt },
            createdAt,
          )
        }
      }
      // Verbatim human decision note / rejection reason
      const decisionText = (card.decision_note ?? card.reason ?? '').trim()
      if (card.decided_by === 'user' && decisionText) {
        const createdAt = card.decided_at !== null ? Number(card.decided_at) : undefined
        pushHumanQuote(
          decisionText,
          { kind: 'acceptance_decision', acceptanceId: card.id, action: card.status, createdAt },
          createdAt,
        )
      }
      if (card.status === 'rejected' && card.summary?.trim()) {
        const txt = truncateText(`历史方案「${card.title ?? card.id}」被用户放弃：${scrubText(card.summary).text.replace(/\s+/g, ' ').trim()}`, 200)
        if (!seenFindings.has(txt)) {
          seenFindings.add(txt)
          ruledOutApproaches.push({
            sessionId: card.session_id ?? card.id,
            kind: 'ruled_out',
            text: txt,
            disclaimer: SYSTEM_SUMMARY_DISCLAIMER,
          })
        }
      }
      // Artifacts already attached to cards
      if (Array.isArray(card.files)) {
        for (const f of card.files) {
          if (f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string') {
            pushArtifact((f as { path: string }).path)
          }
        }
      }
      if (Array.isArray(card.docs)) {
        for (const d of card.docs) {
          if (d && typeof d === 'object' && typeof (d as { path?: unknown }).path === 'string') {
            pushArtifact((d as { path: string }).path)
          }
        }
      }
      if (Array.isArray(card.images)) {
        for (const img of card.images) {
          if (img && typeof img === 'object' && typeof (img as { path?: unknown }).path === 'string') {
            pushArtifact((img as { path: string }).path)
          }
        }
      }
    }
  }

  // Load verbatim human chat turns from originSessionId + normal source sessions (user-origin root `user_message` only)
  const quoteSessionIds = [...new Set([
    ...(originSessionId && normalSessions.has(originSessionId) ? [originSessionId] : []),
    ...normalSourceIds,
  ])]
  if (quoteSessionIds.length > 0) {
    const evRows = (await db.query<ChatUserEventRow>(
      `SELECT session_id, seq, payload, received_at
         FROM (
           SELECT session_id, seq, payload, received_at,
                  row_number() OVER (PARTITION BY session_id ORDER BY seq DESC) AS rn
             FROM session_events
            WHERE session_id = ANY($1::text[])
              AND agent_path = '[]'::jsonb
              AND kind = 'user_message'
              AND (payload->'origin'->>'kind' IS NULL OR payload->'origin'->>'kind' = 'user')
         ) ranked
        WHERE rn <= 6
        ORDER BY received_at DESC, seq DESC
        LIMIT 12`,
      [quoteSessionIds],
    )).rows
    for (const ev of evRows) {
      const rawInput = typeof ev.payload['input'] === 'string' ? ev.payload['input'] : ''
      const stripped = stripPreTurnWrapper(rawInput)
      if (!stripped || nativeQuestionReply(stripped)) continue
      const seqNum = Number(ev.seq)
      const createdAt = Number(ev.received_at)
      pushHumanQuote(
        stripped,
        { kind: 'chat_turn', sessionId: ev.session_id, seq: seqNum, createdAt },
        createdAt,
      )
    }
  }

  // Sort human quotes newest first, keeping up to 8 initially before token budgeting.
  humanQuotes.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  const selectedQuotes = humanQuotes.slice(0, 8)

  // 3 & 4) Load digest entries & receipts from normalSourceIds for findings, ruled-out approaches, code anchors, and artifacts
  const filesEdited: string[] = []
  const seenEdited = new Set<string>()
  const readHotCounts = new Map<string, { count: number; order: number }>()
  let readHotOrder = 0

  if (normalSourceIds.length > 0) {
    const [digestRes, receiptDelivRes] = await Promise.all([
      db.query<DigestContextRow>(
        `SELECT session_id, turn, query_summary, reply_summary, reply_text, outcome, files_touched, ended_at
           FROM (
             SELECT session_id, turn, query_summary, reply_summary, reply_text, outcome, files_touched, ended_at,
                    row_number() OVER (PARTITION BY session_id ORDER BY turn DESC) AS rn
               FROM session_digest_entry
              WHERE session_id = ANY($1::text[])
           ) ranked
          WHERE rn <= 8
          ORDER BY COALESCE(ended_at, 0) DESC, turn DESC`,
        [normalSourceIds],
      ),
      db.query<{ deliverables_json: unknown }>(
        `SELECT deliverables_json
           FROM agent_dispatch_receipts
          WHERE session_id = ANY($1::text[]) AND deliverables_json IS NOT NULL
          ORDER BY created_at DESC
          LIMIT 10`,
        [normalSourceIds],
      ),
    ])

    const pushDeliverableItems = (items: unknown): void => {
      if (!Array.isArray(items)) return
      for (const item of items) {
        if (typeof item === 'string') pushArtifact(item)
        else if (item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string') {
          pushArtifact((item as { path: string }).path)
        }
      }
    }

    for (const r of receiptDelivRes.rows) {
      let raw: unknown = r.deliverables_json
      if (typeof raw === 'string') {
        try { raw = JSON.parse(raw) } catch { continue }
      }
      if (Array.isArray(raw)) {
        // Legacy array format
        pushDeliverableItems(raw)
      } else if (raw && typeof raw === 'object') {
        // Structured format `{ declared?: string[], otherCandidates?: string[] }` from receipts.ts:
        // ONLY promote explicitly declared deliverables; never promote uncurated `otherCandidates`.
        pushDeliverableItems((raw as { declared?: unknown }).declared)
      }
    }

    for (const row of digestRes.rows) {
      // Code anchors: filesEdited + filesReadHot
      for (const p of row.files_touched?.paths ?? []) {
        if (typeof p === 'string' && p.trim() !== '' && !seenEdited.has(p)) {
          seenEdited.add(p)
          filesEdited.push(p)
        }
      }
      for (const p of row.files_touched?.readHot ?? []) {
        if (typeof p === 'string' && p.trim() !== '') {
          const prev = readHotCounts.get(p)
          if (prev) prev.count++
          else readHotCounts.set(p, { count: 1, order: ++readHotOrder })
        }
      }

      // Declared deliverables from latest turn reply
      if (row.reply_text) {
        const declared = extractDeclaredDeliverables(row.reply_text, params.cwd ?? cwdBySession.get(row.session_id))
        for (const d of declared) pushArtifact(d.path)
      }

      // System-summarized findings & ruled-out approaches
      const summary = (row.reply_summary ?? '').replace(/\s+/g, ' ').trim()
      if (!summary || summary === '(no text reply)') continue
      const cleanSummary = truncateText(scrubText(summary).text, 220)
      if (seenFindings.has(cleanSummary)) continue
      seenFindings.add(cleanSummary)

      if (row.outcome === 'failed' || row.outcome === 'stopped' || row.outcome === 'interrupted') {
        const qPart = row.query_summary ? `尝试「${truncateText(scrubText(row.query_summary).text.replace(/\s+/g, ' ').trim(), 80)}」未完成（${row.outcome}）：` : `尝试未完成（${row.outcome}）：`
        if (ruledOutApproaches.length < 4) {
          ruledOutApproaches.push({
            sessionId: row.session_id,
            turn: row.turn,
            kind: 'ruled_out',
            text: `${qPart}${cleanSummary}`,
            disclaimer: SYSTEM_SUMMARY_DISCLAIMER,
          })
        }
      } else if (verifiedFindings.length < 5) {
        verifiedFindings.push({
          sessionId: row.session_id,
          turn: row.turn,
          kind: 'verified_finding',
          text: cleanSummary,
          disclaimer: SYSTEM_SUMMARY_DISCLAIMER,
        })
      }
    }
  }

  const filesReadHot = [...readHotCounts.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].order - b[1].order)
    .slice(0, 10)
    .map(([p]) => p)

  // 5) Enforce strict ≤ maxTokens (≤ 2,000 tokens) via priority-ordered trimming:
  //    Drop system summaries first -> shrink code anchors / artifacts -> drop oldest human quotes last.
  const trimmedFindings = [...verifiedFindings]
  const trimmedRuledOut = [...ruledOutApproaches]
  const trimmedEdited = filesEdited.slice(0, 16)
  const trimmedReadHot = filesReadHot.slice(0, 10)
  const trimmedArtifacts = [...artifactSet].slice(0, 12)
  const trimmedQuotes = [...selectedQuotes]
  let truncated = false

  const buildRendered = (): string => renderPacketMarkdown({
    ticket,
    humanQuotes: trimmedQuotes,
    verifiedFindings: trimmedFindings,
    ruledOutApproaches: trimmedRuledOut,
    codeAnchors: { filesEdited: trimmedEdited, filesReadHot: trimmedReadHot },
    artifactPaths: trimmedArtifacts,
  })

  let rendered = buildRendered()
  while (estimateTokens(rendered) > maxTokens) {
    truncated = true
    if (trimmedFindings.length > 0) {
      trimmedFindings.pop()
    } else if (trimmedRuledOut.length > 0) {
      trimmedRuledOut.pop()
    } else if (trimmedReadHot.length > 4) {
      trimmedReadHot.pop()
    } else if (trimmedEdited.length > 6) {
      trimmedEdited.pop()
    } else if (trimmedArtifacts.length > 4) {
      trimmedArtifacts.pop()
    } else if (trimmedQuotes.length > 1) {
      trimmedQuotes.pop()
    } else {
      // Final hard character trim via convergent binary search so dense CJK prefixes still satisfy <= maxTokens.
      const suffix = '\n…'
      if (maxTokens <= estimateTokens(suffix)) {
        rendered = ''
        break
      }
      let lo = 0
      let hi = rendered.length
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        const cand = `${rendered.slice(0, mid).trimEnd()}${suffix}`
        if (estimateTokens(cand) <= maxTokens) lo = mid
        else hi = mid - 1
      }
      rendered = lo > 0 ? `${rendered.slice(0, lo).trimEnd()}${suffix}` : ''
      break
    }
    rendered = buildRendered()
  }

  return {
    ticket,
    humanQuotes: trimmedQuotes,
    verifiedFindings: trimmedFindings,
    ruledOutApproaches: trimmedRuledOut,
    codeAnchors: {
      filesEdited: trimmedEdited,
      filesReadHot: trimmedReadHot,
    },
    artifactPaths: trimmedArtifacts,
    rendered,
    estimatedTokens: estimateTokens(rendered),
    truncated,
  }
}
