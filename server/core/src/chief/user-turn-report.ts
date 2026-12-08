/**
 * User-initiated turn completion reporting for execution Agent sessions inside a Project.
 *
 * Complements Bot dispatch receipts (`chief/receipts.ts`) without altering them:
 * when a human user chats directly with an execution Agent session belonging to a
 * non-archived Project, each finished turn — whether completed normally, stopped by
 * the user, failed, or interrupted — enqueues a single `user_turn_report` wake for
 * that project's supervisor:
 *   - Managed Project execution Agent -> that project's Project Bot (`projects.bot_agent_id`)
 *   - Plain Project execution Agent   -> Chief (`null`)
 *   - Project Bot's own session / custom subordinate Bots / Chief / built-in workers /
 *     standalone non-project sessions / archived or private sessions -> skipped
 *
 * Does NOT consult `bots/org.md` for intermediate supervisor routing.
 */
import { CHIEF_BOT_ID } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import type { EntryEvent } from '../digest/service.ts'
import { compressText, safeSlice, truncateText } from '../digest/summarize.ts'
import { scrubText } from '../digest/scrub.ts'
import { isBuiltinWorkerBotName } from '@anywhereai/protocol'
import { resolveMonitorBot } from '../extract/worker.ts'
import { resolveReporterBot } from '../reports/runner.ts'
import type { ChiefWakes, EnqueueResult } from './wakes.ts'

export const USER_TURN_REPORT_KIND = 'user_turn_report'
export const USER_TURN_REPORT_PRIORITY = 76
export const USER_TURN_QUERY_MAX_CHARS = 320
export const USER_TURN_REPLY_MAX_CHARS = 800

export type SubordinateRole = 'project_agent'

export interface UserTurnSupervisor {
  /** `null` means built-in Chief (`Anywhere`, for Plain Projects); non-null means the Managed Project's `bot_agent_id`. */
  targetAgentId: string | null
  subordinateRole: SubordinateRole
  agentName?: string | undefined
  project: {
    id: string
    name: string
    slug: string
  }
}

export interface SessionContextRow {
  id: string
  agent_id: string
  device_id: string | null
  title: string
  kind: string
  worker: boolean
  state: string
  privacy: string
  project_id: string | null
}

const SENTENCE_BREAK_RE = /[。！？.!?；;\n]/
const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g
const CONCLUSION_LINE_RE =
  /^(?:#{1,4}\s*(?:核心结论|最终结论|排查结论|修复结果|最终结果|关键结论|总结|结论|汇总|Summary|Conclusion|Key\s+Takeaways?|TL;?DR|Final\s+Result|Results?)\b[^\n]*|(?:\*\*|【)?(?:核心结论|最终结论|排查结论|修复结果|最终结果|关键结论|总结|结论|Summary|Conclusion|TL;?DR)(?:\*\*|】)?\s*[:：][^\n]*)/i
const HEADING_LINE_RE = /^(#{1,6})\s+/

function collapseLargeCodeBlocks(text: string): { text: string; collapsed: boolean } {
  let collapsed = false
  const next = text.replace(FENCED_CODE_BLOCK_RE, (block) => {
    if (block.length <= 160) return block
    collapsed = true
    return '[代码块已省略]'
  })
  return { text: next, collapsed }
}

function snapHeadSentence(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  if (maxChars <= 24) return truncateText(flat, maxChars)
  let end = maxChars
  const minEnd = Math.floor(maxChars * 0.65)
  for (let i = maxChars; i >= minEnd; i--) {
    if (SENTENCE_BREAK_RE.test(flat[i] ?? '')) {
      end = i + 1
      break
    }
  }
  return safeSlice(flat, 0, end).trimEnd()
}

function extractLastConclusionSection(text: string): { before: string; conclusion: string } | undefined {
  const lines = text.split('\n')
  let matchIdx = -1
  let headingLevel: number | undefined
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) continue
    if (CONCLUSION_LINE_RE.test(trimmed)) {
      matchIdx = i
      const hm = HEADING_LINE_RE.exec(trimmed)
      headingLevel = hm ? hm[1]!.length : undefined
    }
  }
  if (matchIdx < 0) return undefined

  let endIdx = lines.length
  if (headingLevel !== undefined) {
    for (let i = matchIdx + 1; i < lines.length; i++) {
      const hm = HEADING_LINE_RE.exec(lines[i]!.trim())
      if (hm && hm[1]!.length <= headingLevel) {
        endIdx = i
        break
      }
    }
  } else {
    let sawBlankAfterContent = false
    for (let i = matchIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i]!.trim()
      if (HEADING_LINE_RE.test(trimmed)) {
        endIdx = i
        break
      }
      if (trimmed === '') {
        if (sawBlankAfterContent) {
          endIdx = i
          break
        }
        sawBlankAfterContent = true
        continue
      }
      const isListContinuation = /^([-*+•]|\d+[.)、])\s*/.test(trimmed)
      if (sawBlankAfterContent && !isListContinuation) {
        endIdx = i
        break
      }
      sawBlankAfterContent = false
    }
  }

  const conclusion = lines.slice(matchIdx, endIdx).join('\n').trim()
  if (conclusion === '') return undefined
  const before = lines.slice(0, matchIdx).join('\n').trim()
  return { before, conclusion }
}

/** Human-readable + machine-readable outcome label for every terminal turn state. */
export function formatOutcomeLabel(outcome: string, detail?: string | null): string {
  const cleanDetail = typeof detail === 'string' && detail.trim() !== ''
    ? truncateText(scrubText(detail).text, 160)
    : undefined
  switch (outcome) {
    case 'done':
      return '正常完成 (done)'
    case 'stopped':
      return '被用户停止 (stopped)'
    case 'failed':
      return cleanDetail ? `执行失败 (failed：${cleanDetail})` : '执行失败 (failed)'
    case 'interrupted':
      return cleanDetail ? `异常中断 (interrupted：${cleanDetail})` : '异常中断 (interrupted)'
    case 'waiting_user':
      return '等待用户输入 (waiting_user)'
    default:
      return cleanDetail ? `${outcome} (${cleanDetail})` : outcome
  }
}

/** Bound user query while preserving opening intent and closing ask. */
export function summarizeUserTurnQuery(raw: string | null | undefined, maxChars = USER_TURN_QUERY_MAX_CHARS): string {
  const clean = typeof raw === 'string' ? scrubText(raw).text.replace(/\s+/g, ' ').trim() : ''
  if (clean === '') return '(无文字提问)'
  if (clean.length <= maxChars) return clean
  return compressText(clean, maxChars, 0.35)
}

/**
 * Bound a potentially long agent reply while preserving key conclusions:
 * - Short replies stay intact (scrubbed, normalized).
 * - Long replies collapse oversized fenced code blocks, prioritize explicit conclusion sections
 *   (not drowned out by trailing appendices), and otherwise apply sentence-boundary head+tail
 *   compression with a 55% tail share so final conclusions and verification results survive.
 */
export function summarizeUserTurnReply(
  raw: string | null | undefined,
  opts: { totalLen?: number | undefined; maxChars?: number | undefined } = {},
): { text: string; truncated: boolean; totalLen: number } {
  const maxChars = opts.maxChars ?? USER_TURN_REPLY_MAX_CHARS
  const rawStr = typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n') : ''
  const scrubbed = scrubText(rawStr).text.trim()
  const totalLen = Math.max(opts.totalLen ?? 0, rawStr.trim().length, scrubbed.length)

  if (scrubbed === '' || scrubbed === '(no text reply)') {
    return { text: '(无文本回复)', truncated: false, totalLen: 0 }
  }
  if (scrubbed.length <= maxChars && totalLen <= maxChars) {
    const clean = scrubbed.replace(/\n{3,}/g, '\n\n')
    return { text: clean, truncated: false, totalLen }
  }

  const { text: withoutBigCode } = collapseLargeCodeBlocks(scrubbed)
  if (withoutBigCode.length <= maxChars) {
    return { text: withoutBigCode.replace(/\n{3,}/g, '\n\n').trim(), truncated: true, totalLen }
  }

  const extracted = extractLastConclusionSection(withoutBigCode)
  if (extracted) {
    const sep = ' … '
    if (extracted.before.length < 40) {
      // Conclusion is already at the top: keep top conclusion + closing wrap-up.
      const compressed = compressText(withoutBigCode, maxChars, 0.35)
      return { text: compressed, truncated: true, totalLen }
    }
    const avail = Math.max(40, maxChars - sep.length)
    const headBudget = Math.max(24, Math.floor(avail * 0.35))
    const conclBudget = Math.max(40, avail - headBudget)
    const headPart = snapHeadSentence(extracted.before, headBudget)
    const conclPart = compressText(extracted.conclusion, conclBudget, 0.5)
    const joined = headPart ? `${headPart}${sep}${conclPart}` : conclPart
    const finalText = joined.length <= maxChars ? joined : truncateText(joined, maxChars)
    return { text: finalText, truncated: true, totalLen }
  }

  return {
    text: compressText(withoutBigCode, maxChars, 0.55),
    truncated: true,
    totalLen,
  }
}

/** True iff this specific `(sessionId, turn)` already matched an `agent_dispatch_receipts` row. */
export async function hasMatchingDispatchReceipt(db: Db, event: EntryEvent): Promise<boolean> {
  const fromSeq = event.fromSeq ?? 0
  const toSeq = event.toSeq ?? Number.MAX_SAFE_INTEGER
  const row = (await db.query<{ ok: number }>(
    `SELECT 1 AS ok
       FROM agent_dispatch_receipts r
      WHERE r.session_id = $1
        AND (
          r.completed_turn = $2
          OR (
            r.completed_at IS NULL
            AND EXISTS (
              SELECT 1 FROM session_events se
               WHERE se.session_id = $1
                 AND se.seq >= $3 AND se.seq <= $4
                 AND se.kind = 'user_message'
                 AND se.payload->>'inputId' = r.input_id
            )
          )
        )
      LIMIT 1`,
    [event.sessionId, event.turn, fromSeq, toSeq],
  )).rows[0]
  return row !== undefined
}

/**
 * Resolve the project supervisor for a user-initiated execution Agent turn, or `null` if ineligible.
 * Only execution Agent sessions belonging to a non-archived Project report upward:
 *   - Managed Project (`bot_agent_id IS NOT NULL`) -> `proj.bot_agent_id`
 *   - Plain Project (`bot_agent_id IS NULL`)       -> Chief (`null`)
 * Project Bot sessions, custom subordinate Bots, Chief, built-in workers, and standalone sessions return `null`.
 */
export async function resolveUserTurnSupervisor(
  hub: Hub,
  session: SessionContextRow,
): Promise<UserTurnSupervisor | null> {
  if (
    session.kind !== 'normal'
    || session.worker === true
    || session.state === 'archived'
    || session.privacy !== 'normal'
    || !session.project_id
  ) {
    return null
  }
  const agentId = session.agent_id.trim()
  if (agentId === '' || agentId === CHIEF_BOT_ID) return null

  const agentDecl = (await hub.db.query<{ kind: string | null; name: string | null }>(
    `SELECT ag->>'kind' AS kind, ag->>'name' AS name
       FROM devices d,
            jsonb_array_elements(COALESCE(d.node_hello->'agents', '[]'::jsonb)) ag
      WHERE d.revoked_at IS NULL
        AND d.node_hello IS NOT NULL
        AND ag->>'id' = $1
      LIMIT 1`,
    [agentId],
  )).rows[0]

  // Only execution Agents report via this path; Chief (`super`), Project Bots, custom Bots, and built-in workers (`server-bot`) do not.
  if (agentDecl?.kind === 'super' || agentDecl?.kind === 'server-bot') return null
  if (isBuiltinWorkerBotName(agentDecl?.name)) return null

  // Exclude any Project Bot session even if `node_hello` was not yet announced for that agent.
  const isProjectBot = (await hub.db.query<{ id: string }>(
    `SELECT id
       FROM projects
      WHERE status <> 'archived'
        AND bot_agent_id IS NOT NULL
        AND (bot_session_id = $1 OR bot_agent_id = $2)
      LIMIT 1`,
    [session.id, agentId],
  )).rows[0]
  if (isProjectBot) return null

  // Defensive check against built-in worker bots (Monitor / Reporter) when `node_hello` lacks `server-bot`.
  const [mon, rep] = await Promise.all([
    resolveMonitorBot(hub.db, hub, hub.cfg).catch(() => null),
    resolveReporterBot(hub.db, hub, hub.cfg).catch(() => null),
  ])
  if (agentId === mon?.agentId || agentId === rep?.agentId) return null

  const proj = (await hub.db.query<{
    id: string; name: string; slug: string; bot_agent_id: string | null; bot_session_id: string | null
  }>(
    `SELECT id, name, slug, bot_agent_id, bot_session_id
       FROM projects
      WHERE id = $1 AND status <> 'archived'
      LIMIT 1`,
    [session.project_id],
  )).rows[0]
  if (!proj) return null

  if (proj.bot_agent_id) {
    if (proj.bot_agent_id === agentId || proj.bot_session_id === session.id) return null
    return {
      targetAgentId: proj.bot_agent_id,
      subordinateRole: 'project_agent',
      agentName: agentDecl?.name ?? agentId,
      project: { id: proj.id, name: proj.name, slug: proj.slug },
    }
  }

  return {
    targetAgentId: null,
    subordinateRole: 'project_agent',
    agentName: agentDecl?.name ?? agentId,
    project: { id: proj.id, name: proj.name, slug: proj.slug },
  }
}

export function formatUserTurnReportText(input: {
  supervisor: UserTurnSupervisor
  sessionId: string
  sessionTitle: string
  agentId: string
  turn: number
  outcome: string
  outcomeDetail?: string | null | undefined
  query: string
  reply: string
  replyTruncated: boolean
  replyTotalLen: number
  filesTouched?: string[] | undefined
  toolsUsed?: Record<string, number> | undefined
}): string {
  const outcomeLabel = formatOutcomeLabel(input.outcome, input.outcomeDetail)
  const agentDisplay = input.supervisor.agentName && input.supervisor.agentName !== input.agentId
    ? `${input.supervisor.agentName} (${input.agentId})`
    : input.agentId
  const scopeTag = `项目「${input.supervisor.project.name}」· ${agentDisplay}`
  const titleTag = input.sessionTitle.trim() !== '' ? `「${truncateText(input.sessionTitle, 48)}」(${input.sessionId})` : input.sessionId

  const lines: string[] = [
    `[用户直接会话汇报 · ${scopeTag} · 第 ${String(input.turn + 1)} 轮 · ${outcomeLabel}]`,
    `会话：${titleTag}｜发起方：用户直接发起（非 Bot 派发）`,
    `结束方式：${outcomeLabel}`,
    `用户提问：${input.query}`,
    `回复摘要：${input.reply}${input.replyTruncated ? `（已截断，原回复约 ${String(input.replyTotalLen)} 字，如需细节请用 session_outline / session_read 查看）` : ''}`,
  ]

  if (input.filesTouched && input.filesTouched.length > 0) {
    const shown = input.filesTouched.slice(0, 8)
    lines.push(`涉及文件：${shown.join('、')}${input.filesTouched.length > shown.length ? ` 等 ${String(input.filesTouched.length)} 个` : ''}`)
    const htmlPaths = input.filesTouched.filter((p) => /\.html?$/i.test(p) && !/(?:^|[\\/])(?:node_modules|dist|test|tests)(?:[\\/]|$)/i.test(p)).slice(0, 4)
    if (htmlPaths.length > 0) {
      lines.push(`可交互 HTML 产物：${htmlPaths.join('、')}（若发收件箱验收卡请直接附在 review_request(files=[...])，勿仅发截图替代）`)
    }
  } else if (input.reply === '(无文本回复)' && input.toolsUsed && Object.keys(input.toolsUsed).length > 0) {
    const tools = Object.entries(input.toolsUsed).slice(0, 6).map(([k, v]) => `${k}×${String(v)}`).join('、')
    lines.push(`回合工具调用：${tools}`)
  }

  const interruptedNote = input.outcome === 'stopped' || input.outcome === 'failed' || input.outcome === 'interrupted'
    ? '本轮未正常结束，请留意是否有未完成改动或阻塞需要跟进。'
    : '若无后续动作或用户已拿到明确结论，简短记录即可，勿重复派单或无故打扰用户。'
  const roleHint = input.supervisor.targetAgentId !== null
    ? `提示：这是用户直接与本项目执行 Agent 进行的会话（非你派发）。请将其纳入项目上下文，按需同步项目状态/文档；${interruptedNote}`
    : `提示：这是用户直接与纯目录项目执行 Agent 进行的会话（非你派发）。请将其纳入全局上下文，按需跟进或协调；${interruptedNote}`
  lines.push(roleHint)

  return lines.join('\n')
}

/**
 * Evaluate a newly committed digest turn and, if it was directly initiated by the user
 * on an execution Agent session inside an active Project (without an existing Bot dispatch receipt),
 * enqueue one deduplicated `user_turn_report` wake for that project's supervisor.
 */
export async function reportUserTurnToSupervisor(
  hub: Hub,
  event: EntryEvent,
  wakes: ChiefWakes,
  opts: { matchedDispatchReceipt?: boolean | undefined; chiefTaskNotified?: boolean | undefined } = {},
): Promise<EnqueueResult | undefined> {
  if (event.privacy !== 'normal') return undefined
  if (opts.matchedDispatchReceipt === true) return undefined
  if (event.queryOrigin !== 'you') return undefined
  if (event.hasUserQuery === false) return undefined

  // Defense in depth: re-check receipt matching if caller didn't pre-verify.
  if (opts.matchedDispatchReceipt === undefined && await hasMatchingDispatchReceipt(hub.db, event)) {
    return undefined
  }

  const session = (await hub.db.query<SessionContextRow>(
    `SELECT id, agent_id, device_id, title, kind, worker, state, privacy, project_id
       FROM sessions
      WHERE id = $1`,
    [event.sessionId],
  )).rows[0]
  if (!session) return undefined

  const supervisor = await resolveUserTurnSupervisor(hub, session)
  if (!supervisor) return undefined

  // Avoid double-waking Chief when Chief's own bound task (e.g. direct proposal without receipt)
  // already emitted a `task_review`/`task_failed` wake for this exact turn.
  if (supervisor.targetAgentId === null && opts.chiefTaskNotified === true) {
    return undefined
  }

  // Load persisted raw query/reply from session_digest_entry so smart conclusion-preserving
  // truncation sees Markdown headings & code blocks (falling back to event summaries if absent).
  const entryRow = (await hub.db.query<{
    query_text: string | null
    query_summary: string | null
    reply_text: string | null
    reply_summary: string | null
    reply_len: number | null
    files_touched: { paths?: string[]; total?: number } | null
    tools_used: Record<string, number> | null
  }>(
    `SELECT query_text, query_summary, reply_text, reply_summary, reply_len, files_touched, tools_used
       FROM session_digest_entry
      WHERE session_id = $1 AND turn = $2
      LIMIT 1`,
    [event.sessionId, event.turn],
  )).rows[0]

  const rawQuery = entryRow?.query_text ?? entryRow?.query_summary ?? event.querySummary ?? ''
  const rawReply = (entryRow?.reply_text && entryRow.reply_text.trim() !== '' ? entryRow.reply_text : undefined)
    ?? entryRow?.reply_summary
    ?? event.replySummary
    ?? ''
  const queryExcerpt = summarizeUserTurnQuery(rawQuery)
  const replySummary = summarizeUserTurnReply(rawReply, {
    totalLen: entryRow?.reply_len ?? undefined,
  })
  const filesTouched = Array.isArray(entryRow?.files_touched?.paths)
    ? entryRow!.files_touched!.paths!.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    : undefined
  const toolsUsed = entryRow?.tools_used ?? undefined

  const text = formatUserTurnReportText({
    supervisor,
    sessionId: event.sessionId,
    sessionTitle: session.title ?? '',
    agentId: event.agentId,
    turn: event.turn,
    outcome: event.outcome,
    outcomeDetail: event.outcomeDetail,
    query: queryExcerpt,
    reply: replySummary.text,
    replyTruncated: replySummary.truncated,
    replyTotalLen: replySummary.totalLen,
    filesTouched,
    toolsUsed,
  })

  return wakes.enqueueWithResult({
    kind: USER_TURN_REPORT_KIND,
    priority: USER_TURN_REPORT_PRIORITY,
    dedupeKey: `${USER_TURN_REPORT_KIND}:${event.sessionId}:${String(event.turn)}`,
    targetAgentId: supervisor.targetAgentId,
    text,
    payload: {
      source: 'user_direct',
      initiator: 'user',
      subordinateRole: supervisor.subordinateRole,
      sessionId: event.sessionId,
      sessionTitle: session.title ?? '',
      agentId: event.agentId,
      ...(supervisor.agentName ? { agentName: supervisor.agentName } : {}),
      deviceId: event.deviceId,
      turn: event.turn,
      outcome: event.outcome,
      ...(event.outcomeDetail ? { outcomeDetail: event.outcomeDetail } : {}),
      query: queryExcerpt,
      reply: replySummary.text,
      replyLen: replySummary.totalLen,
      replyTruncated: replySummary.truncated,
      projectId: supervisor.project.id,
      projectName: supervisor.project.name,
      projectSlug: supervisor.project.slug,
      ...(filesTouched && filesTouched.length > 0 ? { filesTouched: filesTouched.slice(0, 10) } : {}),
    },
  })
}
