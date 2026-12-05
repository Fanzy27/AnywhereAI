// Companion Markdown detail documents for todos: path convention (dedicated subdirectories:
// `inbox/task-details/<slug>`, `projects/<id>/tasks/<slug>`, `<dir>/tasks/<slug>`),
// inline `[[path|详情]]` wikilink extraction/injection on `- [ ]` lines, and clean two-way Markdown <-> TodoItem detail sync.
// Pure module (no React, Node-runnable).
import type { Lang, SourceRef, TodoItem } from './types.ts'
import { findTags, hash36 } from './mdCore.ts'
import { projectDirOf } from './docTree.ts'

const DETAIL_LABELS_RE = /^(?:详情|详细|详细说明|详细文档|详情文档|details?)$/i
const DETAIL_BADGE_RE = /[（(]?\s*\[\[([^\]|\n#]+?)(?:\.md)?(?:#[^\]|\n]*)?\|\s*(详情|详细|详细说明|详细文档|详情文档|[Dd]etails?)\s*\]\]\s*[）)]?/g
const WHOLE_WIKILINK_RE = /^\[\[([^\]|\n#]+?)(?:\.md)?(?:#[^\]|\n]*)?(?:\|([^\]\n]+))?\]\]$/
const INLINE_WIKILINK_RE = /\[\[([^\]|\n#]+?)(?:\.md)?(?:#[^\]|\n]*)?(?:\|([^\]\n]+))?\]\]/g

export function normDocRef(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\.md$/i, '').trim()
}

/** Extract `detailDoc` (from `[[path|详情]]` or a whole-line `[[path|title]]`) and clean display text + inline `[[links]]`. */
export function extractTodoWikilinks(rawText: string): { displayText: string; detailDoc?: string; inlineLinks: string[] } {
  const trimmed = rawText.trim()
  if (!trimmed.includes('[[')) return { displayText: trimmed, inlineLinks: [] }

  // Case 1: whole todo text is a single wikilink `- [ ] [[inbox/tasks/foo|Title]]`
  const whole = WHOLE_WIKILINK_RE.exec(trimmed)
  if (whole) {
    const target = normDocRef(whole[1] ?? '')
    const label = (whole[2] ?? target.slice(target.lastIndexOf('/') + 1)).trim()
    if (target && !DETAIL_LABELS_RE.test(label)) {
      return { displayText: label || target, detailDoc: target, inlineLinks: [] }
    }
  }

  let detailDoc: string | undefined
  let working = trimmed.replace(DETAIL_BADGE_RE, (_m, targetRaw: string) => {
    const target = normDocRef(targetRaw)
    if (target && !detailDoc) detailDoc = target
    return ' '
  }).replace(/\s+/g, ' ').trim()

  const inlineLinks: string[] = []
  working = working.replace(INLINE_WIKILINK_RE, (_m, targetRaw: string, alias?: string) => {
    const target = normDocRef(targetRaw)
    if (target && target !== detailDoc && !inlineLinks.includes(target)) inlineLinks.push(target)
    return (alias ?? target.slice(target.lastIndexOf('/') + 1)).trim()
  }).replace(/\s+/g, ' ').trim()

  return {
    displayText: working || trimmed,
    ...(detailDoc ? { detailDoc } : {}),
    inlineLinks,
  }
}

/** Ensure `[[detailDoc|详情]]` is present (before `@due/@prio/@project` tags) or removed when `detailDoc` is cleared. */
export function injectDetailWikilink(content: string, detailDoc: string | undefined, lang: Lang = 'zh'): string {
  const want = detailDoc ? normDocRef(detailDoc) : undefined
  // If already linking to `want` anywhere on the line (either as badge or whole-title link), keep existing spelling untouched.
  if (want) {
    for (const m of content.matchAll(INLINE_WIKILINK_RE)) {
      if (normDocRef(m[1] ?? '') === want) return content
    }
  }
  // Remove any stale detail badge first
  const stripped = content.replace(DETAIL_BADGE_RE, ' ').replace(/\s+/g, ' ').trim()
  if (!want) return stripped
  const badge = `[[${want}|${lang === 'en' ? 'Details' : '详情'}]]`
  const tags = findTags(stripped, ['due', 'prio', 'project'])
  if (!tags.length) return `${stripped} ${badge}`.trim()
  const firstAt = tags[0]!.index
  const head = stripped.slice(0, firstAt).trimEnd()
  const tail = stripped.slice(firstAt).trimStart()
  return `${head} ${badge} ${tail}`.trim()
}

/**
 * Dedicated subdirectory for a todo's detail doc (never collides with a document path):
 * - `inbox/*` / `journal/*` / root docs -> `inbox/task-details`
 * - `projects/<slug>` or `projects/<slug>/index` or `projects/<slug>/*` -> `projects/<slug>/tasks`
 * - nested folder-based project `projects/<slug>/sub/index` -> `projects/<slug>/sub/tasks`
 * - other directories (e.g. `courses/assignments`, `life/routines`) -> `<dir>/tasks`
 */
export function todoDetailOwnerDir(todoDocPath: string): string {
  const cleanPath = normDocRef(todoDocPath || 'inbox/tasks')
  const parts = cleanPath.split('/').filter(Boolean)
  if (parts.length === 0) return 'inbox/task-details'
  const root = parts[0]!
  if (root === 'inbox' || root === 'journal') return 'inbox/task-details'
  if (root === 'projects') {
    if (parts.length === 1) return 'projects/tasks'
    if (cleanPath.endsWith('/index') && parts.length <= 5) {
      const dir = projectDirOf(cleanPath)
      return dir.endsWith('/tasks') ? dir : `${dir}/tasks`
    }
    return `${parts.slice(0, 2).join('/')}/tasks`
  }
  if (parts.length === 1) return 'inbox/task-details'
  if (cleanPath.endsWith('/index') && parts.length <= 5) {
    const dir = projectDirOf(cleanPath)
    return dir.endsWith('/tasks') ? dir : `${dir}/tasks`
  }
  return `${root}/tasks`
}

/** Deterministic,AGENTS.md-compliant lowercase kebab-case path `<ownerDir>/<slug>` for a todo's detail Markdown document. */
export function todoDetailPath(todoDocPath: string, title: string, todoId: string, existingPaths?: Iterable<string>): string {
  const owner = todoDetailOwnerDir(todoDocPath)
  const ascii = title
    .toLowerCase()
    .replace(/\[\[[^\]]*\]\]/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '')
  const rawId = todoId.replace(/^md_/, '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 8) || hash36(`${owner}|${title}`)
  const baseSlug = ascii && ascii.length >= 2 ? `${ascii}-${rawId.slice(0, 6)}` : `todo-${rawId}`
  const base = `${owner}/${baseSlug}`
  if (!existingPaths) return base
  const taken = new Set(Array.from(existingPaths, normDocRef))
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}

const NOTES_HEADS = new Set(['背景与说明', '说明', '背景', '备注', '详细说明', 'background', 'notes', 'context', 'details'])
const ACCEPT_HEADS = new Set(['验收条件', '验收标准', '完成标准', '交付标准', 'acceptance', 'acceptance criteria', 'done when'])
const LINKS_HEADS = new Set(['关联文档', '关联资料', '相关文档', '参考资料', 'related', 'related documents', 'links'])
const MANAGED_HEADS = new Set([...NOTES_HEADS, ...ACCEPT_HEADS, ...LINKS_HEADS])

const normHead = (h: string) => h.replace(/\s*<!--.*$/, '').trim().toLowerCase()

export interface ParsedTodoDetail {
  notes?: string
  acceptance?: string[]
  links?: string[]
}

/** Parse a companion todo detail Markdown document back into structured fields for `TodoItem` / `TodoDetailSheet` / `buildFirstPrompt`. */
export function parseTodoDetailDoc(md: string): ParsedTodoDetail {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  let i = 0
  if (lines[0]?.trim() === '---') {
    i = 1
    while (i < lines.length && lines[i]?.trim() !== '---') i++
    if (i < lines.length) i++
  }
  const sections: { name: string; rawHead: string; body: string[] }[] = []
  const lead: string[] = []
  let cur: { name: string; rawHead: string; body: string[] } | null = null
  let inFence = false
  for (; i < lines.length; i++) {
    const line = lines[i]!
    if (/^\s*```/.test(line)) { inFence = !inFence; if (cur) cur.body.push(line); else lead.push(line); continue }
    if (!inFence) {
      if (/^#\s+/.test(line) && !cur && sections.length === 0) continue
      // Skip the auto-generated metadata blockquote right under H1 (`> 所属待办清单：...` / `> Parent list:...`)
      if (!cur && sections.length === 0 && /^>\s*(?:所属待办|来源待办|Parent list|Todo list)/i.test(line)) continue
      const hm = /^##\s+(.+?)\s*$/.exec(line)
      if (hm) {
        cur = { name: normHead(hm[1]!), rawHead: line, body: [] }
        sections.push(cur)
        continue
      }
    }
    if (cur) cur.body.push(line)
    else lead.push(line)
  }

  let notes: string | undefined
  let acceptance: string[] | undefined
  let links: string[] | undefined

  const notesSec = sections.find((s) => NOTES_HEADS.has(s.name))
  if (notesSec) {
    const txt = notesSec.body.join('\n').trim()
    if (txt && txt !== '—' && txt !== '（待补充）' && txt !== '(TBD)') notes = txt
  } else {
    // Fallback for free-form agent-authored detail notes without exact section names
    const fallbackParts = [
      lead.join('\n').trim(),
      ...sections.filter((s) => !ACCEPT_HEADS.has(s.name) && !LINKS_HEADS.has(s.name)).map((s) => `${s.rawHead}\n${s.body.join('\n').trim()}`.trim()),
    ].filter(Boolean)
    const joined = fallbackParts.join('\n\n').trim()
    if (joined) notes = joined
  }

  const acceptSec = sections.find((s) => ACCEPT_HEADS.has(s.name))
  if (acceptSec) {
    const items = acceptSec.body
      .map((l) => l.trim())
      .filter((l) => /^[-*+]\s+/.test(l) || /^\d+[.)]\s+/.test(l))
      .map((l) => l.replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '').trim())
      .filter((l) => l && l !== '—' && l !== '（待补充）' && l !== '(TBD)')
    if (items.length) acceptance = items
  }

  const linkSec = sections.find((s) => LINKS_HEADS.has(s.name))
  if (linkSec) {
    const found: string[] = []
    for (const l of linkSec.body) {
      for (const m of l.matchAll(INLINE_WIKILINK_RE)) {
        const p = normDocRef(m[1] ?? '')
        if (p && !found.includes(p)) found.push(p)
      }
      const urlMatch = l.match(/https?:\/\/\S+/)
      if (urlMatch && !found.includes(urlMatch[0])) found.push(urlMatch[0])
    }
    if (found.length) links = found
  }

  return {
    ...(notes !== undefined ? { notes } : {}),
    ...(acceptance !== undefined ? { acceptance } : {}),
    ...(links !== undefined ? { links } : {}),
  }
}

export interface TodoDetailDocInput {
  title: string
  todoDocPath: string
  due?: string | undefined
  priority?: TodoItem['priority'] | undefined
  project?: string | undefined
  notes?: string | undefined
  acceptance?: string[] | undefined
  links?: string[] | undefined
  source?: SourceRef | undefined
  created?: string | undefined
  lang?: Lang | undefined
  existingBody?: string | undefined
}

const PRIO_ZH: Record<string, string> = { high: '高', medium: '中', low: '低' }

/** Create or update a companion `type: note` Markdown detail document, preserving `created` and any extra `##` sections. */
export function serializeTodoDetailDoc(input: TodoDetailDocInput): string {
  const zh = (input.lang ?? 'zh') === 'zh'
  const existing = input.existingBody?.replace(/\r\n/g, '\n')
  const existingCreated = existing?.match(/^---\n[\s\S]*?^created:\s*(\d{4}-\d{2}-\d{2})\s*$/m)?.[1]
  const created = existingCreated ?? input.created ?? new Date().toISOString().slice(0, 10)
  const cleanTitle = input.title.replace(/\s+/g, ' ').trim() || (zh ? '待办详情' : 'Todo details')
  const firstNoteLine = input.notes?.split('\n').map((s) => s.trim()).find(Boolean) ?? ''
  const rawSummary = (firstNoteLine ? `${cleanTitle} — ${firstNoteLine}` : cleanTitle).replace(/["\n\r]/g, ' ').slice(0, 120)

  // Preserve extra non-managed `##` sections from `existingBody` (e.g. `## 执行记录`)
  const extraSections: string[] = []
  if (existing) {
    const ls = existing.split('\n')
    let idx = 0
    if (ls[0]?.trim() === '---') { idx = 1; while (idx < ls.length && ls[idx]?.trim() !== '---') idx++; idx++ }
    let curHead: string | null = null
    let curBuf: string[] = []
    let inFence = false
    const flush = () => {
      if (curHead && !MANAGED_HEADS.has(normHead(curHead.replace(/^##\s+/, '')))) {
        extraSections.push([curHead, ...curBuf].join('\n').trimEnd())
      }
    }
    for (; idx < ls.length; idx++) {
      const l = ls[idx]!
      if (/^\s*```/.test(l)) { inFence = !inFence; if (curHead) curBuf.push(l); continue }
      if (!inFence && /^##\s+/.test(l)) { flush(); curHead = l; curBuf = []; continue }
      if (curHead) curBuf.push(l)
    }
    flush()
  }

  const parentPath = normDocRef(input.todoDocPath || 'inbox/tasks')
  const metaParts = [
    zh ? `所属待办清单：[[${parentPath}]]` : `Parent list: [[${parentPath}]]`,
    ...(input.project ? [zh ? `项目：${input.project}` : `Project: ${input.project}`] : []),
    ...(input.priority ? [zh ? `优先级：${PRIO_ZH[input.priority] ?? input.priority}` : `Priority: ${input.priority}`] : []),
    ...(input.due ? [zh ? `截止：${input.due}` : `Due: ${input.due}`] : []),
  ]

  const notesBody = input.notes?.trim()
    ? input.notes.trim()
    : input.source
      ? (zh ? `来源（${input.source.source}）：${input.source.quote}` : `Source (${input.source.source}): ${input.source.quote}`)
      : (zh ? '（待补充）' : '(TBD)')

  // Plain `- ` bullets (never `- [ ]`, so mdIndex will not double-count acceptance criteria as standalone todos)
  const acceptLines = input.acceptance?.length
    ? input.acceptance.map((a) => `- ${a.replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/, '').trim()}`).filter((l) => l !== '-')
    : []

  const linkItems = (input.links ?? []).map((p) => {
    const trimmed = p.trim()
    if (!trimmed) return ''
    if (/^https?:\/\//.test(trimmed)) return `- ${trimmed}`
    return `- [[${normDocRef(trimmed.replace(/^\[\[|\]\]$/g, ''))}]]`
  }).filter(Boolean)

  const out: string[] = [
    '---',
    'type: note',
    `created: ${created}`,
    `summary: "${rawSummary}"`,
    '---',
    `# ${cleanTitle}`,
    '',
    `> ${metaParts.join(' · ')}`,
    '',
    zh ? '## 背景与说明' : '## Background & notes',
    '',
    notesBody,
    '',
  ]

  if (acceptLines.length) {
    out.push(zh ? '## 验收条件' : '## Acceptance criteria', '', ...acceptLines, '')
  }

  if (linkItems.length) {
    out.push(zh ? '## 关联文档' : '## Related documents', '', ...linkItems, '')
  }

  for (const extra of extraSections) {
    out.push(extra, '')
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}
