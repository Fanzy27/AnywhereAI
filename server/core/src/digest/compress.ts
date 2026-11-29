/**
 * Lossless 4-tier budgeted compression for periodic report briefings (daily / weekly / monthly)
 * and section-aware Markdown folding. Pure, deterministic, zero LLM cost.
 *
 * Design invariant: NEVER drop trailing agents, sessions, or latest user notes via a hard `.slice()`.
 * Instead, step down per-session detail smoothly across tiers (Tier 0 → Tier 1 → Tier 2 → Tier 3)
 * while guaranteeing 100% session coverage and emitting explicit `sessionId` drill-down hints so
 * the Report Worker can call `session_outline` / `session_read` / `session_grep` on anything compressed.
 */
import { compressText } from './summarize.ts'

export interface DigestSessionInput {
  sessionId: string
  agentId: string
  title: string
  privacy: string
  turnCount: number
  rollingSummary: string | null
  createdAt: number | null
  lastAt: number | null
  cwd?: string | null
  projectId?: string | null | undefined
  projectName?: string | null | undefined
  projectTag?: string | null | undefined
  entries: DigestTurnInput[]
}

export interface DigestManagedProjectGroup {
  projectId: string
  name: string
  slug: string
  deviceName?: string | null | undefined
  rootPath: string
  docPath?: string | null | undefined
  botAgentId: string
  botSessionId?: string | null | undefined
  statusSummary?: string | null | undefined
  statusMeta?: Record<string, unknown> | undefined
  botSession?: DigestSessionInput | undefined
  childSessions: DigestSessionInput[]
}

export interface DigestTurnInput {
  turn: number
  query: string
  reply: string
  outcome: string
  files: string[]
  tools: Record<string, number>
  endedAt: number | null
}

export interface CompressedBriefingResult {
  text: string
  tier: 0 | 1 | 2 | 3
  sessionsTotal: number
  sessionsIncluded: number
  compressedSessionIds: string[]
  chars: number
}

const fmtTools = (tools: Record<string, number>, max = 5): string => {
  const entries = Object.entries(tools).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
  if (entries.length === 0) return ''
  const head = entries.slice(0, max).map(([k, v]) => `${k}×${String(v)}`).join('、')
  return entries.length > max ? `${head} 等${String(entries.length)}种` : head
}

const mergeTools = (turns: readonly DigestTurnInput[]): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const t of turns) {
    for (const [k, v] of Object.entries(t.tools)) out[k] = (out[k] ?? 0) + v
  }
  return out
}

const mergeFiles = (turns: readonly DigestTurnInput[]): string[] => {
  const set = new Set<string>()
  for (const t of turns) for (const f of t.files) if (f) set.add(f)
  return [...set]
}

const shortPath = (p: string): string => {
  const parts = p.split(/[\\/]+/).filter(Boolean)
  return parts.length <= 2 ? p : '…/' + parts.slice(-2).join('/')
}

const isMilestone = (t: DigestTurnInput): boolean =>
  t.files.length > 0 || t.outcome === 'failed' || t.outcome === 'stopped' || t.outcome === 'interrupted'

/** Interleave sessions fairly across agents (newest first within each agent) so no single noisy agent starves others. */
function fairOrder(sessions: readonly DigestSessionInput[]): DigestSessionInput[] {
  const byAgent = new Map<string, DigestSessionInput[]>()
  for (const s of sessions) {
    const list = byAgent.get(s.agentId) ?? []
    list.push(s)
    byAgent.set(s.agentId, list)
  }
  const queues = [...byAgent.values()].map((list) =>
    [...list].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)),
  ).sort((a, b) => ((b[0]?.lastAt ?? 0) - (a[0]?.lastAt ?? 0)))
  const out: DigestSessionInput[] = []
  let progressed = true
  while (progressed) {
    progressed = false
    for (const q of queues) {
      const next = q.shift()
      if (next !== undefined) { out.push(next); progressed = true }
    }
  }
  return out
}

function renderSession(
  s: DigestSessionInput,
  tier: 0 | 1 | 2 | 3,
  fmtTime: (ms: number | null) => string,
  limits: { q: number; r: number; tailTurns: number; maxMilestones: number },
): { block: string; compressed: boolean } {
  const agentLabel = s.agentId === 'chief' ? 'Anywhere（总管）' : s.agentId
  const priv = s.privacy !== 'normal'
  const title = priv ? '隐私会话' : (s.title.trim() || '未命名会话')
  const first = fmtTime(s.createdAt)
  const last = fmtTime(s.lastAt)
  const span = first && last && first !== last ? `${first}–${last}` : (last || first || '')
  const cwdTag = !priv && s.cwd ? ` · ${shortPath(s.cwd)}` : ''
  const projSuffix = s.projectTag ? ` · ${s.projectTag}` : ''

  if (tier === 3) {
    if (priv) return { block: `- [${s.sessionId}] ${agentLabel} · 「${title}」${projSuffix} · ${String(s.turnCount)} 轮${span ? ' · ' + span : ''} · （隐私会话，仅元数据）`, compressed: false }
    const lastTurn = s.entries[s.entries.length - 1]
    const allFiles = mergeFiles(s.entries)
    const outcome = lastTurn ? compressText(lastTurn.reply || s.rollingSummary || '', limits.r, 0.55) : compressText(s.rollingSummary ?? '', limits.r, 0.55)
    const fileNote = allFiles.length > 0 ? ` · 改${String(allFiles.length)}文件(${allFiles.slice(0, 2).map(shortPath).join('、')})` : ''
    return {
      block: `- [${s.sessionId}] ${agentLabel} · 「${title}」${projSuffix} · ${String(s.turnCount)}轮${span ? ' · ' + span : ''}${fileNote}${outcome ? `｜${outcome}` : ''}`,
      compressed: s.entries.length > 0,
    }
  }

  const lines: string[] = [
    `- 会话「${title}」 [sessionId=${s.sessionId}] · ${agentLabel}${cwdTag}${projSuffix} · ${String(s.turnCount)} 轮${span ? ' · ' + span : ''} · ${priv ? '隐私' : '普通'}`,
  ]
  if (priv) {
    lines.push('  - （隐私会话，仅保留元数据）')
    return { block: lines.join('\n'), compressed: false }
  }

  if (tier === 2) {
    const firstTurn = s.entries[0]
    const lastTurn = s.entries[s.entries.length - 1]
    const allFiles = mergeFiles(s.entries)
    const allTools = fmtTools(mergeTools(s.entries), 4)
    const fails = s.entries.filter((t) => t.outcome === 'failed' || t.outcome === 'stopped' || t.outcome === 'interrupted').length
    if (s.rollingSummary?.trim()) {
      lines.push(`  - 会话滚动摘要：${compressText(s.rollingSummary, limits.r, 0.5)}`)
    } else {
      if (firstTurn) lines.push(`  - 初始意图：${compressText(firstTurn.query, limits.q, 0.4)}`)
      if (lastTurn) lines.push(`  - 最新结果（${lastTurn.outcome}）：${compressText(lastTurn.reply, limits.r, 0.5)}`)
    }
    const meta: string[] = []
    if (allFiles.length > 0) meta.push(`改动文件(${String(allFiles.length)})：${allFiles.slice(0, 6).map(shortPath).join('、')}${allFiles.length > 6 ? ' 等' : ''}`)
    if (allTools) meta.push(`工具：${allTools}`)
    if (fails > 0) meta.push(`异常/中断 ${String(fails)} 轮`)
    if (meta.length > 0) lines.push(`  - ${meta.join('；')}`)
    if (s.entries.length > 1) lines.push(`  - [已压缩 ${String(s.entries.length)} 轮；需细节可用 session_outline / session_read(session="${s.sessionId}")]`)
    return { block: lines.join('\n'), compressed: s.entries.length > 1 }
  }

  // Tier 0 (all turns) or Tier 1 (head + milestones + tail, middle turns aggregated)
  let compressed = false
  if (s.rollingSummary?.trim()) {
    lines.push(`  - 会话滚动摘要：${compressText(s.rollingSummary, tier === 0 ? 600 : 320, 0.5)}`)
  }
  const es = s.entries
  let selectedIndices: number[]
  if (tier === 0 || es.length <= limits.tailTurns + 2) {
    selectedIndices = es.map((_, i) => i)
  } else {
    const keep = new Set<number>()
    keep.add(0) // first turn = intent
    for (let i = Math.max(0, es.length - limits.tailTurns); i < es.length; i++) keep.add(i)
    let milestonesAdded = 0
    for (let i = 1; i < es.length - limits.tailTurns && milestonesAdded < limits.maxMilestones; i++) {
      if (isMilestone(es[i]!)) { keep.add(i); milestonesAdded++ }
    }
    selectedIndices = [...keep].sort((a, b) => a - b)
    if (selectedIndices.length < es.length) compressed = true
  }

  let prevIdx = -1
  for (const idx of selectedIndices) {
    if (prevIdx >= 0 && idx > prevIdx + 1) {
      const folded = es.slice(prevIdx + 1, idx)
      const fFiles = mergeFiles(folded)
      const fTools = fmtTools(mergeTools(folded), 4)
      const fFails = folded.filter((x) => x.outcome === 'failed' || x.outcome === 'stopped').length
      const parts = [
        `中间 ${String(folded.length)} 轮已折叠汇总（turn ${String(folded[0]!.turn)}–${String(folded[folded.length - 1]!.turn)}）`,
        ...(fFiles.length > 0 ? [`编辑 ${fFiles.slice(0, 4).map(shortPath).join('、')}${fFiles.length > 4 ? ` 等${String(fFiles.length)}文件` : ''}`] : []),
        ...(fTools ? [`工具 ${fTools}`] : []),
        ...(fFails > 0 ? [`异常 ${String(fFails)} 轮`] : []),
      ]
      lines.push(`  - ⋯ ${parts.join('；')}（可用 session_read(session="${s.sessionId}", turns=[${String(folded[0]!.turn)},${String(folded[folded.length - 1]!.turn)}]) 展开）`)
    }
    const e = es[idx]!
    const q = compressText(e.query || '—', limits.q, 0.45)
    const r = compressText(e.reply || '—', limits.r, 0.5)
    if ((e.query?.length ?? 0) > limits.q || (e.reply?.length ?? 0) > limits.r) compressed = true
    const t = fmtTime(e.endedAt)
    lines.push(`  - [turn ${String(e.turn)}] ${t ? t + ' · ' : ''}${e.outcome}｜意图：${q}`)
    lines.push(`    结果：${r}`)
    const files = e.files.slice(0, 5).map(shortPath)
    const tools = fmtTools(e.tools, 4)
    if (files.length > 0 || tools !== '') {
      lines.push(`    ${files.length ? '文件：' + files.join('、') + (e.files.length > files.length ? ` 等${String(e.files.length)}个` : '') : '文件：无'}${tools ? '；工具：' + tools : ''}`)
    }
    prevIdx = idx
  }
  return { block: lines.join('\n'), compressed }
}

function renderManagedGroup(
  g: DigestManagedProjectGroup,
  level: 0 | 1 | 2 | 3,
  fmtTime: (ms: number | null) => string,
): { block: string; sessionIds: string[] } {
  const sessionIds: string[] = []
  const lines: string[] = [
    `### [托管折叠] ${g.name}（${g.deviceName ?? '?'}:${shortPath(g.rootPath)} · 管家 ${g.botAgentId}${g.docPath ? ` · [[${g.docPath}]]` : ''}）`,
  ]
  if (g.statusSummary?.trim()) {
    lines.push(`- 最新状态：${compressText(g.statusSummary.trim(), level === 0 ? 300 : level === 1 ? 180 : 90, 0.5)}`)
  }
  if (level <= 1 && g.statusMeta) {
    const focus = typeof g.statusMeta['focus'] === 'string' ? g.statusMeta['focus'].trim() : ''
    const blockers = Array.isArray(g.statusMeta['blockers']) ? (g.statusMeta['blockers'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []
    const nextSteps = Array.isArray(g.statusMeta['nextSteps']) ? (g.statusMeta['nextSteps'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []
    if (focus) lines.push(`- 当前焦点：${compressText(focus, 120, 0.5)}`)
    if (blockers.length > 0) lines.push(`- 阻塞：${blockers.slice(0, 3).join('；')}`)
    if (nextSteps.length > 0) lines.push(`- 下一步：${nextSteps.slice(0, 3).join('；')}`)
  }
  if (g.botSession) {
    sessionIds.push(g.botSession.sessionId)
    const priv = g.botSession.privacy !== 'normal'
    const lastReply = g.botSession.entries.at(-1)?.reply || g.botSession.rollingSummary || ''
    const botText = priv
      ? '（隐私管家会话，仅元数据）'
      : lastReply
        ? compressText(lastReply, level === 0 ? 360 : level === 1 ? 200 : 80, 0.5)
        : '（本周期有管家交互）'
    lines.push(`- 项目管家摘要 [sessionId=${g.botSession.sessionId}]（${String(g.botSession.turnCount)} 轮）：${botText}`)
  } else if (g.botSessionId) {
    lines.push(`- 项目管家会话：${g.botSessionId}（本周期无新轮次）`)
  }
  if (g.childSessions.length === 0) {
    lines.push('- 本周期无活跃子会话')
  } else {
    lines.push(`- 子会话清单（共 ${String(g.childSessions.length)} 个，按需用 session_outline / session_read / session_grep 下钻）：`)
    for (const s of g.childSessions) {
      sessionIds.push(s.sessionId)
      const priv = s.privacy !== 'normal'
      const title = priv ? '隐私会话' : (s.title.trim() || '未命名会话')
      const first = fmtTime(s.createdAt)
      const last = fmtTime(s.lastAt)
      const span = first && last && first !== last ? `${first}–${last}` : (last || first || '')
      if (priv) {
        lines.push(`  - [${s.sessionId}] ${s.agentId} · 「隐私会话」· ${String(s.turnCount)}轮${span ? ' · ' + span : ''} · 隐私（内容已隐藏）`)
      } else if (level >= 2) {
        lines.push(`  - [${s.sessionId}] ${s.agentId} · 「${title}」(${String(s.turnCount)}轮)`)
      } else {
        const summary = s.entries.at(-1)?.reply || s.rollingSummary || ''
        const note = summary ? `｜${compressText(summary, level === 0 ? 140 : 72, 0.5)}` : ''
        lines.push(`  - [${s.sessionId}] ${s.agentId} · 「${title}」· ${String(s.turnCount)}轮${span ? ' · ' + span : ''}${note}`)
      }
    }
  }
  return { block: lines.join('\n'), sessionIds }
}

function compressNormalSessions(
  sessions: readonly DigestSessionInput[],
  opts: { maxChars: number; fmtTime: (ms: number | null) => string; periodLabel?: string },
): CompressedBriefingResult {
  const maxChars = Math.max(1_200, opts.maxChars)
  const ordered = fairOrder(sessions)
  if (ordered.length === 0) {
    return {
      text: `（${opts.periodLabel ?? '本周期'}没有会话记录。）`,
      tier: 0,
      sessionsTotal: 0,
      sessionsIncluded: 0,
      compressedSessionIds: [],
      chars: 0,
    }
  }

  const tierConfigs: Array<{ tier: 0 | 1 | 2 | 3; q: number; r: number; tailTurns: number; maxMilestones: number }> = [
    { tier: 0, q: 400, r: 950, tailTurns: 999, maxMilestones: 999 },
    { tier: 1, q: 220, r: 460, tailTurns: 3, maxMilestones: 4 },
    { tier: 1, q: 140, r: 280, tailTurns: 2, maxMilestones: 2 },
    { tier: 2, q: 160, r: 360, tailTurns: 1, maxMilestones: 0 },
    { tier: 2, q: 100, r: 180, tailTurns: 1, maxMilestones: 0 },
    { tier: 3, q: 80, r: 160, tailTurns: 1, maxMilestones: 0 },
    { tier: 3, q: 50, r: 72, tailTurns: 1, maxMilestones: 0 },
  ]

  let chosen: CompressedBriefingResult | undefined
  for (const cfg of tierConfigs) {
    const blocks: string[] = []
    const compressedIds: string[] = []
    for (const s of ordered) {
      const rendered = renderSession(s, cfg.tier, opts.fmtTime, cfg)
      blocks.push(rendered.block)
      if (rendered.compressed) compressedIds.push(s.sessionId)
    }
    const header = [
      `共 ${String(ordered.length)} 个活跃会话（压缩层级 Tier ${String(cfg.tier)}，已覆盖全部 Agent 与全部会话，无丢弃）。`,
      ...(compressedIds.length > 0
        ? ['对任意标注压缩或关键的会话，可随时调用 `session_outline` / `session_read` / `session_grep` 下钻查阅完整原文与工具记录。']
        : []),
      '',
    ].join('\n')
    const text = header + blocks.join('\n')
    const result: CompressedBriefingResult = {
      text,
      tier: cfg.tier,
      sessionsTotal: ordered.length,
      sessionsIncluded: ordered.length,
      compressedSessionIds: compressedIds,
      chars: text.length,
    }
    chosen = result
    if (text.length <= maxChars) return result
  }

  // Ultra-extreme case (e.g. 500+ sessions in one month): adapt per-line budget dynamically so EVERY session still gets a line.
  const perLine = Math.max(48, Math.floor((maxChars - 400) / Math.max(1, ordered.length)))
  const lines = [
    `共 ${String(ordered.length)} 个活跃会话（压缩层级 Tier 3 极简全量索引，已覆盖全部会话无丢弃；请按需用 session_grep / session_outline / session_read 深入查阅）。`,
    '',
  ]
  const compressedIds: string[] = []
  for (const s of ordered) {
    const agent = s.agentId === 'chief' ? 'Anywhere' : s.agentId
    const projSuffix = s.projectTag ? ` · ${s.projectTag}` : ''
    const title = s.privacy !== 'normal' ? '隐私会话' : (s.title.trim() || '未命名')
    const raw = `- [${s.sessionId}] ${agent} · ${title}${projSuffix} (${String(s.turnCount)}轮)`
    lines.push(raw.length <= perLine ? raw : compressText(raw, perLine, 0.35))
    compressedIds.push(s.sessionId)
  }
  const text = lines.join('\n')
  return {
    ...(chosen ?? { tier: 3 as const, sessionsTotal: ordered.length, sessionsIncluded: ordered.length, compressedSessionIds: compressedIds }),
    text,
    tier: 3,
    sessionsTotal: ordered.length,
    sessionsIncluded: ordered.length,
    compressedSessionIds: compressedIds,
    chars: text.length,
  }
}

/**
 * Render all sessions within `maxChars` using 4 progressive compression tiers (with optional Managed Project folding).
 * Never drops an agent or session silently; shrinks per-session verbosity uniformly until every session fits.
 */
export function buildCompressedSessionsBriefing(
  sessions: readonly DigestSessionInput[],
  opts: {
    maxChars?: number
    fmtTime: (ms: number | null) => string
    periodLabel?: string
    managedProjects?: readonly DigestManagedProjectGroup[]
  },
): CompressedBriefingResult {
  const maxChars = Math.max(2_000, opts.maxChars ?? 28_000)
  const managedProjects = (opts.managedProjects ?? []).filter((g) => g.botSession !== undefined || g.childSessions.length > 0)
  if (managedProjects.length === 0) {
    return compressNormalSessions(sessions, {
      maxChars,
      fmtTime: opts.fmtTime,
      ...(opts.periodLabel ? { periodLabel: opts.periodLabel } : {}),
    })
  }

  const managedBudget = sessions.length === 0 ? maxChars : Math.max(1_200, Math.floor(maxChars * 0.55))
  let managedText = ''
  let managedIds: string[] = []
  for (const level of [0, 1, 2, 3] as const) {
    const parts: string[] = []
    const ids: string[] = []
    for (const g of managedProjects) {
      const rendered = renderManagedGroup(g, level, opts.fmtTime)
      parts.push(rendered.block)
      ids.push(...rendered.sessionIds)
    }
    const header = `## 托管项目（默认折叠：管家摘要 + 最新状态 + 1 行/会话清单，已覆盖全部子会话）\n\n`
    managedText = header + parts.join('\n\n')
    managedIds = ids
    if (managedText.length <= managedBudget) break
  }

  const managedTotalSessions = managedIds.length
  if (sessions.length === 0) {
    return {
      text: managedText,
      tier: 1,
      sessionsTotal: managedTotalSessions,
      sessionsIncluded: managedTotalSessions,
      compressedSessionIds: managedIds,
      chars: managedText.length,
    }
  }

  const remainingBudget = Math.max(1_200, maxChars - managedText.length - 60)
  const normal = compressNormalSessions(sessions, {
    maxChars: remainingBudget,
    fmtTime: opts.fmtTime,
    ...(opts.periodLabel ? { periodLabel: opts.periodLabel } : {}),
  })
  const text = `${managedText}\n\n## 其他会话（纯目录项目不折叠 + 散会话）\n${normal.text}`
  const totalSessions = managedTotalSessions + normal.sessionsTotal
  return {
    text,
    tier: normal.tier,
    sessionsTotal: totalSessions,
    sessionsIncluded: totalSessions,
    compressedSessionIds: [...managedIds, ...normal.compressedSessionIds],
    chars: text.length,
  }
}

/**
 * Section-aware Markdown folding: preserves frontmatter, EVERY heading (`#`..`###`), and the newest trailing lines
 * of each section. Only older middle content inside over-long sections is folded with an explicit native-read hint.
 */
export function compressMarkdownDoc(body: string, maxChars: number): { text: string; folded: boolean } {
  const trimmed = body.trim()
  if (trimmed === '' || trimmed.length <= maxChars) return { text: trimmed, folded: false }

  const lines = trimmed.split(/\r?\n/)
  let idx = 0
  const frontmatter: string[] = []
  if (lines[0]?.trim() === '---') {
    frontmatter.push(lines[0]!)
    idx = 1
    while (idx < lines.length) {
      frontmatter.push(lines[idx]!)
      const done = lines[idx]!.trim() === '---'
      idx++
      if (done) break
    }
  }

  interface Section { heading: string | null; bodyLines: string[] }
  const sections: Section[] = []
  let current: Section = { heading: null, bodyLines: [] }
  for (; idx < lines.length; idx++) {
    const line = lines[idx]!
    if (/^#{1,3}\s+/.test(line)) {
      if (current.heading !== null || current.bodyLines.length > 0) sections.push(current)
      current = { heading: line, bodyLines: [] }
    } else {
      current.bodyLines.push(line)
    }
  }
  if (current.heading !== null || current.bodyLines.length > 0) sections.push(current)

  const fmText = frontmatter.join('\n')
  const headingsLen = sections.reduce((acc, s) => acc + (s.heading ? s.heading.length + 1 : 0), 0)
  const overhead = fmText.length + headingsLen + sections.length * 48 + 80
  const bodyBudget = Math.max(300, maxChars - overhead)
  const totalBodyChars = sections.reduce((acc, s) => acc + s.bodyLines.join('\n').length, 0)

  const out: string[] = []
  if (fmText) out.push(fmText)
  let folded = false
  for (const sec of sections) {
    if (sec.heading !== null) out.push(sec.heading)
    const rawBody = sec.bodyLines.join('\n').trim()
    if (!rawBody) continue
    const share = totalBodyChars > 0 ? Math.max(160, Math.floor(bodyBudget * (rawBody.length / totalBodyChars))) : bodyBudget
    if (rawBody.length <= share) {
      out.push(rawBody)
      continue
    }
    folded = true
    // Keep opening 25% + newest trailing 75% (latest journal entries are usually appended at the bottom of a section).
    const secLines = sec.bodyLines.filter((l) => l.trim() !== '')
    const headBudget = Math.floor(share * 0.25)
    const tailBudget = Math.max(80, share - headBudget)
    const headKept: string[] = []
    let hUsed = 0
    for (const l of secLines) {
      if (hUsed + l.length + 1 > headBudget) break
      headKept.push(l); hUsed += l.length + 1
    }
    const tailKept: string[] = []
    let tUsed = 0
    for (let i = secLines.length - 1; i >= headKept.length; i--) {
      const l = secLines[i]!
      if (tUsed + l.length + 1 > tailBudget) break
      tailKept.unshift(l); tUsed += l.length + 1
    }
    const omittedCount = Math.max(0, secLines.length - headKept.length - tailKept.length)
    const omittedChars = Math.max(0, rawBody.length - hUsed - tUsed)
    if (headKept.length > 0) out.push(headKept.join('\n'))
    if (omittedCount > 0 || omittedChars > 0) {
      out.push(`…（本节中间已折叠 ${String(omittedCount)} 行 / 约 ${String(omittedChars)} 字；完整正文请用原生 read 读取）`)
    }
    if (tailKept.length > 0) out.push(tailKept.join('\n'))
    else if (headKept.length === 0) out.push(compressText(rawBody, share, 0.7))
  }
  return { text: out.join('\n'), folded }
}
