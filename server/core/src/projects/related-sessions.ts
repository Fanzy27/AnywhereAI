/**
 * Project-scoped historical session search & exploration-context reuse for Project Bots.
 *
 * Allows a Project Bot (and `project_dispatch` / `agent_send`) to find historical sessions
 * in the same project that touched the same code files, modules, symbols, or pipeline —
 * even when the surface topic/title differs — and extract concise exploration summaries
 * (`files_touched` + `key_conclusions`) either for direct continuation or for injection into
 * a new execution session so agents do not re-explore from scratch.
 */
import type { Db } from '../db/pool.ts'
import { truncateText } from '../digest/summarize.ts'
import { SUPER_AGENT_BRIEF_MAX_CHARS } from '../chief/board.ts'

export type MatchSource = 'files_touched' | 'files_read_hot' | 'turns' | 'summary' | 'title' | 'explicit'
export type ReuseRecommendation = 'continue_session' | 'reuse_context_in_new'

export interface RelatedProjectSession {
  id: string
  agentId: string
  deviceId: string | null
  title: string
  cwd: string | null
  state: string
  writes: boolean
  queuedCount: number
  taskId: string | null
  privacy: string
  startedBy: string
  turnCount: number
  lastAt: number
  digestState: string
  lastTurnAt: number | null
  briefSummary: string | null
  rollingSummary: string | null
  relevanceScore: number
  matchedKeywords: string[]
  matchedIn: MatchSource[]
  filesTouched: string[]
  filesReadHot: string[]
  keyConclusions: string[]
  explorationSummary: string
  recommendedAction: ReuseRecommendation
}

export interface SearchRelatedSessionsOptions {
  projectId: string
  query?: string | undefined
  keywords?: readonly string[] | undefined
  /** Explicitly requested session IDs whose exploration summaries should be hydrated (always scoped to `projectId`). */
  sessionIds?: readonly string[] | undefined
  agent?: string | undefined
  preferredAgent?: string | undefined
  active?: boolean | undefined
  includeArchived?: boolean | undefined
  /** Exclude sessions started by the human user (`started_by = 'you'`). */
  excludeStartedByYou?: boolean | undefined
  excludeSessionIds?: readonly string[] | undefined
  excludeAgents?: readonly string[] | undefined
  limit?: number | undefined
  minScore?: number | undefined
}

const STOPWORDS = new Set([
  // English generic words
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'have', 'been', 'will', 'need', 'please', 'help',
  'fix', 'add', 'update', 'check', 'make', 'use', 'new', 'old', 'code', 'file', 'files', 'bug', 'issue', 'task',
  'todo', 'project', 'session', 'agent', 'bot', 'test', 'tests', 'src', 'ts', 'tsx', 'js', 'mjs', 'json', 'md',
  // Chinese generic filler words
  '一下', '一个', '这个', '那个', '我们', '你们', '帮我', '帮忙', '请帮', '需要', '问题', '修复', '排查', '优化',
  '修改', '新增', '添加', '调整', '处理', '实现', '支持', '相关', '目前', '现在', '已经', '可以', '不要', '没有',
  '进行', '开始', '完成', '项目', '会话', '代码', '文件', '功能', '逻辑', '情况', '任务', '需求', '默认', '模式',
  '校验', '补齐', '新建', '一致性', '微调',
])

const CJK_RUN_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3400-\u4dbf]+/g
const ASCII_TOKEN_RE = /[a-zA-Z0-9][a-zA-Z0-9._/-]{1,63}/g
const CJK_CONNECTOR_SPLIT_RE = /[的了在和与及把将被对给向从到用按以并或且但而再也都要会能可请先再然后]+/g

/**
 * Extract normalized search keywords (code symbols, file basenames/stems, path segments, and CJK domain terms)
 * from a free-text query or explicit keyword list.
 */
export function extractSearchKeywords(input: { query?: string | undefined; keywords?: readonly string[] | undefined }): string[] {
  const rawParts: string[] = []
  if (Array.isArray(input.keywords)) {
    for (const k of input.keywords) {
      if (typeof k === 'string' && k.trim() !== '') rawParts.push(k.trim())
    }
  }
  if (typeof input.query === 'string' && input.query.trim() !== '') {
    rawParts.push(input.query.trim())
  }
  const seen = new Set<string>()
  const out: string[] = []
  const push = (tok: string): void => {
    const clean = tok.trim().toLowerCase()
    if (clean.length < 2 || clean.length > 64) return
    if (STOPWORDS.has(clean)) return
    if (/^\d+$/.test(clean)) return
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }

  for (const part of rawParts) {
    // 1) Split on explicit delimiters first (preserves caller-provided short keywords)
    for (const piece of part.split(/[\s,，、；;|()（）【】[\]<>「」"'`：:]+/)) {
      const p = piece.trim()
      if (!p) continue
      // ASCII paths / filenames / identifiers
      for (const m of p.matchAll(ASCII_TOKEN_RE)) {
        const raw = m[0]
        if (raw.includes('/')) {
          const segs = raw.split('/').filter(Boolean)
          const last = segs[segs.length - 1]
          if (last) {
            push(last)
            const stem = last.replace(/\.[a-z0-9]{1,5}$/i, '')
            if (stem && stem !== last) push(stem)
          }
          for (const seg of segs.slice(-3)) {
            if (seg.length >= 3) push(seg)
          }
        } else {
          push(raw)
          if (raw.includes('.')) {
            const stem = raw.replace(/\.[a-z0-9]{1,5}$/i, '')
            if (stem && stem !== raw) push(stem)
          }
          if (raw.includes('_') || raw.includes('-')) {
            for (const sub of raw.split(/[_-]+/)) {
              if (sub.length >= 3) push(sub)
            }
          }
        }
      }
      // CJK runs -> split on common connectors into meaningful domain phrases + 2-char anchors for long phrases
      for (const m of p.matchAll(CJK_RUN_RE)) {
        const run = m[0]
        if (run.length <= 6) {
          push(run)
        }
        const chunks = run.split(CJK_CONNECTOR_SPLIT_RE).filter((c) => c.length >= 2)
        for (const ch of chunks) {
          if (ch.length <= 6) {
            push(ch)
          } else {
            // Long unsegmented Chinese clause: emit sliding 2-char domain windows (bounded)
            for (let i = 0; i <= ch.length - 2 && out.length < 36; i += 2) {
              push(ch.slice(i, i + 2))
            }
            if (ch.length >= 3) push(ch.slice(-2))
          }
        }
      }
    }
  }

  return out.slice(0, 24)
}

interface SessionCandidateRow {
  id: string
  agent_id: string
  device_id: string | null
  title: string
  cwd: string | null
  state: string
  writes: boolean
  queued_count: number
  task_id: string | null
  privacy: string
  started_by: string
  turn_count: number
  last_at: number
  digest_state: string | null
  last_turn_at: number | null
  brief_summary: string | null
  rolling_summary: string | null
}

interface EntrySnippetRow {
  session_id: string
  turn: number
  query_summary: string | null
  query_text: string | null
  reply_summary: string | null
  reply_text: string | null
  outcome: string
  files_touched: { paths?: string[]; total?: number; readHot?: string[] } | null
  ended_at: number | null
}

function compactLine(s: string | null | undefined, max: number): string {
  if (!s) return ''
  return truncateText(s.replace(/\s+/g, ' ').trim(), max)
}

function fileMatchesKeyword(pathLower: string, kw: string): boolean {
  if (pathLower.includes(kw)) return true
  const base = pathLower.slice(pathLower.lastIndexOf('/') + 1)
  return base.includes(kw)
}

/**
 * Search historical sessions within a single project by keyword / file-chain overlap (or explicit session IDs)
 * and extract structured exploration summaries (`filesTouched` + `keyConclusions` + `recommendedAction`).
 */
export async function searchProjectRelatedSessions(
  db: Db,
  opts: SearchRelatedSessionsOptions,
): Promise<{ keywords: string[]; sessions: RelatedProjectSession[] }> {
  const explicitIds = [...new Set((opts.sessionIds ?? []).map((x) => x.trim()).filter(Boolean))]
  const keywords = extractSearchKeywords({ query: opts.query, keywords: opts.keywords })
  const limit = Math.min(Math.max(1, opts.limit ?? 5), 20)

  if (explicitIds.length === 0 && keywords.length === 0) {
    return { keywords: [], sessions: [] }
  }

  const w = [`s.project_id = $1`, `s.kind = 'normal'`, `s.worker = false`, `s.privacy = 'normal'`]
  const args: unknown[] = [opts.projectId]
  if (explicitIds.length > 0) {
    args.push(explicitIds)
    w.push(`s.id = ANY($${String(args.length)}::text[])`)
  } else {
    if (opts.active === true) w.push(`s.state IN ('running','waiting_user','queued')`)
    else if (opts.active === false) w.push(`s.state = 'idle'`)
    else if (opts.includeArchived !== true) w.push(`s.state <> 'archived'`)
  }
  if (opts.agent) {
    args.push(opts.agent)
    w.push(`s.agent_id = $${String(args.length)}`)
  }
  if (opts.excludeStartedByYou === true) {
    w.push(`s.started_by <> 'you'`)
  }
  if (opts.excludeSessionIds && opts.excludeSessionIds.length > 0) {
    args.push([...opts.excludeSessionIds])
    w.push(`NOT (s.id = ANY($${String(args.length)}::text[]))`)
  }
  if (opts.excludeAgents && opts.excludeAgents.length > 0) {
    args.push([...opts.excludeAgents])
    w.push(`NOT (s.agent_id = ANY($${String(args.length)}::text[]))`)
  }

  const scanCap = explicitIds.length > 0 ? Math.max(explicitIds.length, 20) : 60
  args.push(scanCap)
  const candRows = (await db.query<SessionCandidateRow>(
    `SELECT s.id, s.agent_id, s.device_id, s.title, s.cwd, s.state, s.writes, s.queued_count, s.task_id, s.privacy, s.started_by, s.turn_count, s.last_at,
            h.digest_state, h.last_turn_at, h.brief_summary, h.rolling_summary
       FROM sessions s LEFT JOIN session_digest_head h ON h.session_id = s.id
      WHERE ${w.join(' AND ')}
      ORDER BY COALESCE(h.last_turn_at, s.last_at) DESC, s.id
      LIMIT $${String(args.length)}`,
    args,
  )).rows

  if (candRows.length === 0) return { keywords, sessions: [] }

  const candIds = candRows.map((r) => r.id)
  const entryRows = (await db.query<EntrySnippetRow>(
    `SELECT session_id, turn, query_summary, query_text, reply_summary, reply_text, outcome, files_touched, ended_at
       FROM (
         SELECT session_id, turn, query_summary, query_text, reply_summary, reply_text, outcome, files_touched, ended_at,
                row_number() OVER (PARTITION BY session_id ORDER BY turn DESC) AS rn
           FROM session_digest_entry
          WHERE session_id = ANY($1::text[])
       ) ranked
      WHERE rn <= 12
      ORDER BY session_id, turn DESC`,
    [candIds],
  )).rows

  const entriesBySession = new Map<string, EntrySnippetRow[]>()
  for (const e of entryRows) {
    const list = entriesBySession.get(e.session_id) ?? []
    list.push(e)
    entriesBySession.set(e.session_id, list)
  }

  const minScore = opts.minScore ?? (explicitIds.length > 0 ? 0 : 2)
  const results: RelatedProjectSession[] = []

  for (const r of candRows) {
    const entries = entriesBySession.get(r.id) ?? []
    const allFiles: string[] = []
    const seenFiles = new Set<string>()
    const allReadHot: string[] = []
    const seenReadHot = new Set<string>()
    for (const e of entries) {
      for (const p of e.files_touched?.paths ?? []) {
        if (typeof p === 'string' && p.trim() !== '' && !seenFiles.has(p)) {
          seenFiles.add(p)
          allFiles.push(p)
        }
      }
      for (const p of e.files_touched?.readHot ?? []) {
        if (typeof p === 'string' && p.trim() !== '' && !seenReadHot.has(p)) {
          seenReadHot.add(p)
          allReadHot.push(p)
        }
      }
    }

    const titleLower = (r.title ?? '').toLowerCase()
    const summaryLower = `${r.brief_summary ?? ''}\n${r.rolling_summary ?? ''}`.toLowerCase()
    const matchedKws = new Set<string>()
    const matchedIn = new Set<MatchSource>()
    const matchedFiles = new Set<string>()
    const matchedReadHot = new Set<string>()
    const matchedEntries: Array<{ entry: EntrySnippetRow; hits: number }> = []
    let score = 0

    if (explicitIds.includes(r.id)) {
      matchedIn.add('explicit')
      score += 10
    }

    for (const kw of keywords) {
      let kwHit = false
      // 1) Touched file path match (strongest signal for same code/chain across different topics)
      let touchedHit = false
      for (const fp of allFiles) {
        if (fileMatchesKeyword(fp.toLowerCase(), kw)) {
          matchedFiles.add(fp)
          matchedIn.add('files_touched')
          touchedHit = true
          kwHit = true
        }
      }
      if (touchedHit) score += 5

      // 1b) Hot read file path match (files explored via read/grep/view)
      let readHotHit = false
      for (const fp of allReadHot) {
        if (fileMatchesKeyword(fp.toLowerCase(), kw)) {
          matchedReadHot.add(fp)
          matchedIn.add('files_read_hot')
          readHotHit = true
          kwHit = true
        }
      }
      if (readHotHit && !touchedHit) score += 3

      // 2) Summary match
      if (summaryLower.includes(kw)) {
        matchedIn.add('summary')
        score += 3
        kwHit = true
      }

      // 3) Title match
      if (titleLower.includes(kw)) {
        matchedIn.add('title')
        score += 2
        kwHit = true
      }

      if (kwHit) matchedKws.add(kw)
    }

    // 4) Per-turn text & touched-file matches (extract exact matching turns for conclusions)
    for (const e of entries) {
      const hay = `${e.query_summary ?? ''}\n${e.query_text ?? ''}\n${e.reply_summary ?? ''}\n${e.reply_text ?? ''}`.toLowerCase()
      const entryFiles = [
        ...(e.files_touched?.paths ?? []),
        ...(e.files_touched?.readHot ?? []),
      ].map((p) => p.toLowerCase())
      let hits = 0
      for (const kw of keywords) {
        if (hay.includes(kw) || entryFiles.some((fp) => fileMatchesKeyword(fp, kw))) {
          hits++
          matchedKws.add(kw)
          if (hay.includes(kw)) matchedIn.add('turns')
        }
      }
      if (hits > 0) {
        matchedEntries.push({ entry: e, hits })
        score += Math.min(hits * 2, 6)
      }
    }

    if (score < minScore) continue

    // Small preference for live (non-archived) sessions and sessions on the preferred agent
    const isLive = r.state !== 'archived'
    if (isLive) score += 1
    if (opts.preferredAgent && r.agent_id === opts.preferredAgent && isLive) score += 1.5

    // Prioritize matched files first, then remaining touched/hot-read files
    const orderedFiles = [
      ...allFiles.filter((f) => matchedFiles.has(f)),
      ...allFiles.filter((f) => !matchedFiles.has(f)),
    ].slice(0, 12)
    const orderedReadHot = [
      ...allReadHot.filter((f) => matchedReadHot.has(f)),
      ...allReadHot.filter((f) => !matchedReadHot.has(f)),
    ].slice(0, 10)

    // Build concise conclusions: top matched turns first, else most recent completed turns + rolling summary
    const conclusions: string[] = []
    const seenConclusions = new Set<string>()
    const pushConclusion = (raw: string | null | undefined, max = 220): void => {
      const c = compactLine(raw, max)
      if (!c || c === '(no text reply)' || seenConclusions.has(c)) return
      // Avoid repeating rolling_summary when it merely wraps an already-captured turn conclusion.
      for (const existing of seenConclusions) {
        const probe = existing.slice(0, Math.min(36, existing.length))
        const cProbe = c.slice(0, Math.min(36, c.length))
        if (probe.length >= 12 && (c.includes(probe) || existing.includes(cProbe))) return
      }
      seenConclusions.add(c)
      conclusions.push(c)
    }

    matchedEntries.sort((a, b) => b.hits - a.hits || b.entry.turn - a.entry.turn)
    for (const m of matchedEntries.slice(0, 2)) {
      pushConclusion(m.entry.reply_summary ?? m.entry.reply_text, 220)
    }
    if (conclusions.length === 0) {
      for (const e of entries.slice(0, 2)) {
        pushConclusion(e.reply_summary ?? e.reply_text, 220)
      }
    }
    if (conclusions.length < 2) {
      pushConclusion(r.rolling_summary ?? r.brief_summary, 240)
    }

    const brief = r.brief_summary
      ? truncateText(r.brief_summary, SUPER_AGENT_BRIEF_MAX_CHARS)
      : (r.rolling_summary ? truncateText(r.rolling_summary, SUPER_AGENT_BRIEF_MAX_CHARS) : null)

    const fileSummaryPart = orderedFiles.length > 0
      ? `碰过的文件：${orderedFiles.slice(0, 6).join(', ')}${orderedFiles.length > 6 ? ` 等 ${String(orderedFiles.length)} 个` : ''}`
      : '碰过的文件：（未记录）'
    const conclusionPart = conclusions.length > 0
      ? `已有结论：${conclusions.slice(0, 2).join('；')}`
      : (brief ? `已有结论：${brief}` : '已有结论：（无摘要）')
    const explorationSummary = `会话「${r.title || r.id}」(${r.id}, ${r.state}, ${r.agent_id})｜${fileSummaryPart}｜${conclusionPart}`

    // Recommend continuing the existing session ONLY when it is Bot-started (never `started_by === 'you'`, v4 B1),
    // live, matches preferredAgent (if given), and has strong overlap.
    const agentCompatible = !opts.preferredAgent || r.agent_id === opts.preferredAgent
    const strongOverlap = matchedIn.has('files_touched') || matchedIn.has('files_read_hot') || matchedKws.size >= 2 || score >= 8
    const recommendedAction: ReuseRecommendation = r.started_by !== 'you' && isLive && agentCompatible && strongOverlap
      ? 'continue_session'
      : 'reuse_context_in_new'

    results.push({
      id: r.id,
      agentId: r.agent_id,
      deviceId: r.device_id,
      title: r.title,
      cwd: r.cwd,
      state: r.state,
      writes: r.writes,
      queuedCount: r.queued_count,
      taskId: r.task_id,
      privacy: r.privacy,
      startedBy: r.started_by,
      turnCount: r.turn_count,
      lastAt: Number(r.last_at),
      digestState: r.digest_state ?? 'fresh',
      lastTurnAt: r.last_turn_at !== null ? Number(r.last_turn_at) : null,
      briefSummary: brief,
      rollingSummary: r.rolling_summary ? truncateText(r.rolling_summary, 300) : brief,
      relevanceScore: Math.round(score * 10) / 10,
      matchedKeywords: [...matchedKws],
      matchedIn: [...matchedIn],
      filesTouched: orderedFiles,
      filesReadHot: orderedReadHot,
      keyConclusions: conclusions.slice(0, 3),
      explorationSummary,
      recommendedAction,
    })
  }

  results.sort((a, b) => b.relevanceScore - a.relevanceScore || b.lastAt - a.lastAt)
  return { keywords, sessions: results.slice(0, limit) }
}

/**
 * Format matched historical sessions into a compact, bounded Markdown block suitable for attaching
 * to `project_dispatch` or new-session `agent_send` context so the executing agent reuses prior exploration.
 */
export function formatRelatedExplorationContext(
  sessions: readonly RelatedProjectSession[],
  opts: { heading?: string; maxChars?: number; includeContinueHint?: boolean } = {},
): string {
  if (sessions.length === 0) return ''
  const maxChars = opts.maxChars ?? 1_600
  const lines: string[] = [
    opts.heading ?? '【相关历史探索摘要（复用已有摸排，避免从头探索）】',
  ]
  if (opts.includeContinueHint) {
    lines.push('提示：以下项目历史会话可能碰过同一块代码或业务链路（即使原主题不同）；若存在状态合适且上下文兼容的会话请优先直接续话，否则新开会话时请将相关「碰过的文件 + 已有结论」作为客观背景带入派单上下文（仅作参考，不限制执行 Agent 自行决定做法）。')
  }
  for (const s of sessions.slice(0, 3)) {
    const filesText = s.filesTouched.length > 0 ? s.filesTouched.slice(0, 6).join(', ') : '（未记录）'
    const conclText = s.keyConclusions.length > 0 ? s.keyConclusions.slice(0, 2).join('；') : (s.briefSummary ?? '（无结论摘要）')
    const recTag = s.recommendedAction === 'continue_session' ? '可优先续话' : '建议复用摘要'
    const block = [
      `- **${s.title || s.id}**（\`${s.id}\`，${s.agentId}，${s.state}，${recTag}${s.matchedKeywords.length > 0 ? `，命中：${s.matchedKeywords.slice(0, 5).join('/')}` : ''}）`,
      `  - 碰过的文件：${filesText}`,
      `  - 已有结论：${conclText}`,
    ].join('\n')
    const candidate = `${lines.join('\n')}\n${block}`
    if (candidate.length > maxChars && lines.length > 1) break
    lines.push(block)
  }
  const joined = lines.join('\n')
  return joined.length <= maxChars ? joined : `${joined.slice(0, Math.max(0, maxChars - 1))}…`
}

/**
 * Detect whether a Project Bot's dispatch message already includes prior exploration context
 * (either referencing a matched session ID or containing an explicit exploration summary header).
 */
export function messageAlreadyHasExplorationContext(message: string, sessionIds: readonly string[]): boolean {
  if (!message) return false
  if (/(?:历史探索摘要|相关历史探索|相关探索摘要|碰过的文件|复用.*探索)/.test(message)) return true
  for (const id of sessionIds) {
    if (id && message.includes(id)) return true
  }
  return false
}
