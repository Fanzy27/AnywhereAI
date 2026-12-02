// Shared clean document templates and strict template-placeholder detection/cleanup helpers.
// Pure TypeScript, zero React/Node dependencies; imported by web templates, server core, and cleanup CLI.
//
// Invariant: NO document template may instantiate fake Markdown todos (`- [ ]` / `- [x]`), fake calendar events,
// broken wikilinks (`[[]]`), or fake list items. Any optional usage hint must be a blockquote (`> ...`) so it is
// displayed strictly as guidance and never indexed as a real todo, event, or actionable item.
import type { Lang } from './types.ts'
import { findTags, scanLines, splitTail, stripTags } from './mdCore.ts'

const TODO_LINE_RE = /^(\s*[-*+]\s+)\[( |x|X)\](\s+)(\S.*)$/

/** Render a clean `type: project` Markdown template with zero fake todos or placeholder list items. */
export function renderProjectTemplateDoc(title: string, date: string, lang: Lang = 'zh'): string {
  const safeTitle = title.replace(/\s+/g, ' ').trim().slice(0, 120) || (lang === 'zh' ? '未命名项目' : 'Untitled project')
  if (lang === 'en') {
    return [
      '---',
      'type: project',
      `created: ${date}`,
      'status: active',
      'summary: ',
      '---',
      `# ${safeTitle}`,
      '',
      '## Goal',
      '',
      '> Describe the context, core problem, and success criteria in 1–3 sentences.',
      '',
      '## Key ideas & challenges',
      '',
      '## Next steps',
      '',
      '> List 1–3 concrete immediate actions here.',
      '',
      '## Open tasks',
      '',
      '> Add real tasks below as `- [ ] Task title @prio(high)`, or create them via the Tasks panel / Project Bot.',
      '',
      '```query',
      'tasks project=self',
      '```',
      '',
      '## Recent log',
      '',
      `- ${date}: Project created.`,
      '',
    ].join('\n')
  }
  return [
    '---',
    'type: project',
    `created: ${date}`,
    'status: 进行中',
    'summary: ',
    '---',
    `# ${safeTitle}`,
    '',
    '## 目标',
    '',
    '> 用 1–3 句话说明场景、核心问题与成功标准。',
    '',
    '## 关键思路与难点',
    '',
    '## 下一步',
    '',
    '> 写下当下最具体的 1–3 步动作。',
    '',
    '## 待办',
    '',
    '> 在下方按 `- [ ] 任务标题 @prio(high)` 添加真实待办，或通过待办面板 / 项目管家创建。',
    '',
    '```query',
    'tasks project=self',
    '```',
    '',
    '## 近期日志',
    '',
    `- ${date}：立项。`,
    '',
  ].join('\n')
}

export interface PlaceholderTodoRule {
  id: string
  /** Exact normalized todo text (case-insensitive for English) produced by a historical template. */
  exactText: string
  /** Allowed `@tag` key=value pairs from the original template (any other tag disqualifies cleanup). */
  allowedTags: Readonly<Record<string, readonly string[]>>
  /** Human-readable provenance explaining which template produced this placeholder line. */
  origin: string
}

/**
 * Exact allowlist of historical hardcoded template placeholder task lines.
 * Only lines matching one of these rules verbatim (with zero user-added details/links/sessions/notes)
 * are eligible for automated cleanup; anything ambiguous is preserved untouched.
 */
export const TEMPLATE_PLACEHOLDER_TODO_RULES: readonly PlaceholderTodoRule[] = [
  {
    id: 'project-first-task-zh',
    exactText: '第一项具体任务',
    allowedTags: { prio: ['high'] },
    origin: '历史项目模板硬编码占位行（server/core/src/projects/service.ts & web/src/pages/docs/templates.ts）',
  },
  {
    id: 'daily-important-thing-zh',
    exactText: '今天最重要的一件事',
    allowedTags: {},
    origin: '历史每日日记模板硬编码占位行（web/src/lib/dailyDoc.ts, commit 77ad17b）',
  },
  {
    id: 'daily-important-thing-en',
    exactText: 'The one thing that matters today',
    allowedTags: {},
    origin: 'Historical English daily journal template placeholder (web/src/lib/dailyDoc.ts, commit 77ad17b)',
  },
  {
    id: 'person-followup-zh',
    exactText: '下次沟通要跟进的事',
    allowedTags: {},
    origin: '历史人物模板硬编码占位行（web/src/pages/docs/templates.ts）',
  },
]

const SUBSTANTIVE_META_KEYS = new Set([
  'sessions',
  'active',
  'task',
  'launch',
  'parent',
  'recur',
  'sensitive',
  'blocked',
  'notes',
  'accept',
  'links',
  'src',
  'result',
  'detail',
])

export interface PlaceholderTodoMatch {
  ruleId: string
  origin: string
  line: number
  done: boolean
  raw: string
  text: string
}

/**
 * Check whether a single raw Markdown line is an unmodified historical template placeholder todo.
 * Returns `null` for any real user todo, any customized placeholder, or any todo carrying details/links/sessions.
 */
export function matchTemplatePlaceholderTodoLine(raw: string, lineNumber = 1): PlaceholderTodoMatch | null {
  const m = TODO_LINE_RE.exec(raw)
  if (!m) return null
  const done = m[2] !== ' '
  const rest = m[4]
  const { content, comment, marker } = splitTail(rest, 'todo')
  // Any agent provenance marker indicates a real agent-authored entry, never a static human template line.
  if (marker) return null
  // Any wikilink (e.g. detail doc) or markdown link indicates real user/agent content.
  if (content.includes('[[') || /\]\([^)]+\)/.test(content)) return null
  // Any substantive machine metadata (notes, acceptance, sessions, task, result, etc.) disqualifies cleanup.
  if (comment) {
    for (const k of comment.order) {
      if (SUBSTANTIVE_META_KEYS.has(k)) return null
      if (k === 'by' && comment.fields[k] === 'agent') return null
    }
  }
  const tags = findTags(content, ['due', 'prio', 'project'])
  const plainText = stripTags(content, ['due', 'prio', 'project']).trim()
  if (!plainText) return null
  const lower = plainText.toLowerCase()

  for (const rule of TEMPLATE_PLACEHOLDER_TODO_RULES) {
    if (lower !== rule.exactText.toLowerCase()) continue
    let tagsOk = true
    for (const tag of tags) {
      const allowed = rule.allowedTags[tag.name]
      if (!allowed || !allowed.includes(tag.value.trim().toLowerCase())) {
        tagsOk = false
        break
      }
    }
    if (!tagsOk) continue
    return {
      ruleId: rule.id,
      origin: rule.origin,
      line: lineNumber,
      done,
      raw,
      text: plainText,
    }
  }
  return null
}

/**
 * Inspect a Markdown document (ignoring frontmatter, code fences, and `AGENTS.md` guides) and strip
 * ONLY strict template-placeholder todo lines. Preserves every real todo and every section heading.
 */
export function stripTemplatePlaceholderTodos(
  md: string,
  docPath = '',
): { body: string; removed: PlaceholderTodoMatch[] } {
  const normPath = docPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (normPath === 'AGENTS.md' || normPath.endsWith('/AGENTS.md')) {
    return { body: md, removed: [] }
  }
  const scanned = scanLines(md)
  const removeIndices = new Set<number>()
  const removed: PlaceholderTodoMatch[] = []
  for (const l of scanned) {
    if (l.inFront || l.inFence) continue
    const hit = matchTemplatePlaceholderTodoLine(l.raw, l.i + 1)
    if (hit) {
      removeIndices.add(l.i)
      removed.push(hit)
    }
  }
  if (removed.length === 0) return { body: md, removed: [] }

  const kept: string[] = []
  let consecutiveBlank = 0
  for (let i = 0; i < scanned.length; i++) {
    if (removeIndices.has(i)) continue
    const line = scanned[i]!.raw + scanned[i]!.eol
    const isBlank = scanned[i]!.raw.trim() === ''
    if (isBlank) {
      consecutiveBlank++
      // Collapse excess blank lines created when removing a line between blank lines,
      // while preserving a single blank line separation.
      const prevWasRemoved = i > 0 && removeIndices.has(i - 1)
      const nextIsRemoved = i + 1 < scanned.length && removeIndices.has(i + 1)
      if (consecutiveBlank >= 2 && (prevWasRemoved || nextIsRemoved)) continue
    } else {
      consecutiveBlank = 0
    }
    kept.push(line)
  }
  return { body: kept.join('\n'), removed }
}

const KNOWN_PLACEHOLDER_TEXTS = new Set([
  '今天最重要的一件事',
  '今天最核心的一件事',
  '今天最核心的一件事（严格 ≤ 3 条）',
  'the single most important thing today',
  'the one thing that matters today',
  'highest-leverage outcome today',
  '写下第一个具体的下一步。',
  '写下第一个具体的下一步',
  '写下最具体的第一步（≤ 3 条）。',
  '写下最具体的第一步（≤ 3 条）',
  'write down the first concrete next step (<= 3 items).',
  'write down the first concrete next step (<= 3 items)',
  '当下最具体的第一步（≤ 3 条）',
  '当下最具体的第一步',
  '最具体、可立即动手的下一步',
  '第一项具体任务',
  '下次沟通要跟进的事',
  '核心假设与主要难点写在这里。',
  'core hypotheses and key challenges live here.',
  '写清这篇论文要回答的问题和截止日期。',
  'state the question this paper answers and its deadline.',
  '写清要交付什么、给谁用、什么时候算完成。',
  'state what ships, for whom, and when it counts as done.',
  '一句话描述项目目标与交付物。',
  'one-line project goal and deliverable.',
  '一句摘要。',
  'one-line summary.',
  '角色与合作关系一句话。',
  'role and relationship in one line.',
  '一句话核心贡献。',
  'one-line core contribution.',
])

const PARENTHETICAL_HINT_RE = /^[（(][^）)]{4,80}[）)]$/
const EMPTY_KEY_LABEL_RE = /^[^：:]{1,24}[：:]\s*$/

/**
 * True when an extracted single-line summary / next-step candidate is purely unfilled template guidance
 * rather than user-authored content (e.g. `（1–3 句话说明场景…）`, `当下最具体的第一步（≤ 3 条）`, `核心难点：`).
 */
export function isTemplatePlaceholderText(raw: string): boolean {
  const clean = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:[-*+]\s+|\d+[.)、]\s+)+/, '')
    .trim()
  if (!clean) return true
  const lower = clean.toLowerCase()
  if (KNOWN_PLACEHOLDER_TEXTS.has(lower)) return true
  if (EMPTY_KEY_LABEL_RE.test(clean)) return true
  if (PARENTHETICAL_HINT_RE.test(clean) && /(?:说明|写清|填写|可选|一句话|3\s*行内|1[–-]3|describe|optional|one-line|write\s)/i.test(clean)) {
    return true
  }
  return false
}
