// Todos as Markdown task lines — the document is the source of truth, the store's `todos` array is a derived index.
// Pure module (no React). Spec: platform/docs/todo-sessions.md §"Markdown 表示".
//
//   - [ ] 补交叉实验 @due(2026-11-20) @prio(high) <!-- todo:t1 state=running sessions=se_cc1 active=se_cc1 task=tk_2 by=agent -->
//
// Human-visible part is plain GFM + @due/@prio/@project tags. The trailing HTML comment carries the stable id and machine fields
// (state, sessions, active, task, by, launch, notes, accept, links, src, sensitive, blocked, result, parent, recur).
// Lines without a comment are still todos (a human typed them): their id is derived from doc path + text and is frozen into a comment the first time the line is patched.
import type { Lang, TodoItem, TodoState } from './types.ts'
import { clean, compact, findTags, flag, formatComment, hash36, isRealDate, listOf, scanLines, stripInlineCode, appendLineAtEnd, editTags, insertLine, removeLine, replaceLine, splitTail, stripTags, strOf, type MdIssue } from './mdCore.ts'
import { extractTodoWikilinks, injectDetailWikilink, normDocRef } from './todoDetail.ts'

export const TODO_STATES: TodoState[] = ['open', 'ready', 'launching', 'running', 'waiting_user', 'review', 'done', 'blocked', 'failed', 'cancelled']
const PRIOS = ['high', 'medium', 'low']
export const TODO_SECTION = ['待办', 'Open tasks', 'Tasks']      // heading variants todos are appended under
const LINE_RE = /^(\s*[-*+]\s+)\[( |x|X)\](\s+)(\S.*)$/

export interface TodoOpts { defaultProject?: string; lang?: Lang }

interface Parsed { item: TodoItem; prefix: string; check: string; gap: string; content: string; marker: string; hasComment: boolean; extra: [string, unknown][] }

const META_ORDER = ['state', 'by', 'sessions', 'active', 'task', 'launch', 'parent', 'recur', 'sensitive', 'blocked', 'notes', 'accept', 'links', 'src', 'result']
const KNOWN_META = new Set(META_ORDER)
/** Machine keys a todo comment may carry (documented in the vault guide AGENTS.md; scripts/check-guides.mjs keeps them in sync). */
export const TODO_META_KEYS: string[] = META_ORDER
export const TODO_PRIOS = PRIOS

function metaEntries(t: TodoItem, done: boolean): [string, unknown][] {
  const e: [string, unknown][] = []
  const state = done ? undefined : t.state === 'open' || t.state === 'done' ? undefined : t.state
  if (state) e.push(['state', state])
  if (t.by === 'agent') e.push(['by', 'agent'])
  if (t.sessionIds?.length) e.push(['sessions', t.sessionIds.every((s) => /^[\w.:~+-]+$/.test(s)) ? t.sessionIds.join(',') : t.sessionIds])
  if (t.activeSessionId) e.push(['active', t.activeSessionId])
  if (t.taskId) e.push(['task', t.taskId])
  if (t.launch && Object.keys(t.launch).length) e.push(['launch', t.launch])
  if (t.parentId) e.push(['parent', t.parentId])
  if (t.recur) e.push(['recur', t.recur])
  if (t.sensitive) e.push(['sensitive', 1])
  if (t.blockedReason) e.push(['blocked', t.blockedReason])
  if (t.notes) e.push(['notes', t.notes])
  if (t.acceptance?.length) e.push(['accept', t.acceptance])
  if (t.links?.length) e.push(['links', t.links])
  if (t.source) e.push(['src', t.source])
  if (t.resultSummary) e.push(['result', t.resultSummary])
  return e
}

const tagsOf = (t: TodoItem, o: TodoOpts): Record<string, string | null> => ({
  due: t.due ?? null, prio: t.priority ?? null, project: t.project && t.project !== o.defaultProject ? t.project : null,
})

/** One todo → one canonical Markdown line (no trailing newline). */
export function serializeTodo(todo: TodoItem, opts: TodoOpts = {}): string {
  const text = clean(todo.text) || '…'
  const tagged = editTags(text, Object.fromEntries(Object.entries(tagsOf(todo, opts)).filter(([, v]) => v !== null)) as Record<string, string>)
  const withDetail = todo.detailDoc ? injectDetailWikilink(tagged, todo.detailDoc, opts.lang ?? 'zh') : tagged
  return `- [${todo.done ? 'x' : ' '}] ${withDetail} ${formatComment('todo', todo.id, metaEntries(todo, todo.done))}`
}

function parseLine(raw: string, docPath: string, line: number, seen: Map<string, number>, opts: TodoOpts): Parsed | null {
  const m = LINE_RE.exec(raw)
  if (!m) return null
  const [, prefix, check, gap, rest] = m
  const { content, comment, marker } = splitTail(rest, 'todo')
  const tags = findTags(content, ['due', 'prio', 'project'])
  const tag = (n: string) => tags.find((x) => x.name === n)?.value
  const rawText = stripTags(content, ['due', 'prio', 'project'])
  if (!rawText) return null
  const { displayText: text, detailDoc: inlineDetail, inlineLinks } = extractTodoWikilinks(rawText)
  if (!text) return null
  const done = check !== ' '
  const f = comment?.fields ?? {}
  let id = comment?.id
  if (!id) {
    const base = 'md_' + hash36(docPath + '|' + text); const n = seen.get(base) ?? 0; seen.set(base, n + 1)
    id = n ? `${base}_${n}` : base
  }
  const due = tag('due')?.trim(), prio = tag('prio')?.trim()
  const by = f.by === 'agent' || (!f.by && !!marker) ? 'agent' : 'human'
  let state: TodoState | undefined = TODO_STATES.includes(f.state as TodoState) ? (f.state as TodoState) : undefined
  if (done) state = 'done'
  else if (state === 'done') state = listOf(f.sessions)?.length ? 'ready' : undefined
  const detailDoc = inlineDetail ?? (strOf(f.detail) ? normDocRef(strOf(f.detail)!) : undefined)
  const mergedLinks = Array.from(new Set([...(listOf(f.links) ?? []), ...inlineLinks])).filter((p) => p !== detailDoc)
  const item: TodoItem = compact({
    id, text, done, by: by as TodoItem['by'],
    due: due && isRealDate(due) ? due : undefined,
    priority: prio && PRIOS.includes(prio) ? (prio as TodoItem['priority']) : undefined,
    project: tag('project') ?? opts.defaultProject,
    state,
    detailDoc,
    notes: strOf(f.notes), acceptance: listOf(f.accept), links: mergedLinks.length ? mergedLinks : undefined,
    source: typeof f.src === 'object' && f.src ? (f.src as TodoItem['source']) : undefined,
    sensitive: flag(f.sensitive) || undefined,
    launch: typeof f.launch === 'object' && f.launch ? (f.launch as TodoItem['launch']) : undefined,
    sessionIds: listOf(f.sessions), activeSessionId: strOf(f.active), taskId: strOf(f.task),
    blockedReason: strOf(f.blocked), resultSummary: strOf(f.result), parentId: strOf(f.parent), recur: strOf(f.recur),
    doc: { path: docPath, line: line + 1 },
  })
  const extra = comment ? comment.order.filter((k) => !KNOWN_META.has(k)).map((k) => [k, f[k]] as [string, unknown]) : []
  return { item, prefix, check, gap, content, marker, hasComment: !!comment, extra }
}

/** Every todo line of a document (outside fences / frontmatter), in document order. `doc.line` is 1-based. */
export function parseTodos(docPath: string, md: string, opts: TodoOpts = {}): TodoItem[] {
  const seen = new Map<string, number>(), out: TodoItem[] = []
  for (const l of scanLines(md)) {
    if (l.inFence || l.inFront) continue
    const p = parseLine(l.raw, docPath, l.i, seen, opts)
    if (p) out.push(p.item)
  }
  return out
}

function locate(md: string, id: string, opts: TodoOpts & { docPath?: string }) {
  const seen = new Map<string, number>()
  for (const l of scanLines(md)) {
    if (l.inFence || l.inFront) continue
    const p = parseLine(l.raw, opts.docPath ?? '', l.i, seen, opts)
    if (p && p.item.id === id) return { ...l, p }
  }
  return null
}

/**
 * Patch one todo (a `undefined` value clears the field). Only that line changes — every other byte of `md` is returned as-is.
 * Unknown text on the line, unknown machine keys, the agent provenance marker and the original bullet / checkbox style survive.
 * Returns `md` unchanged when the id is not found or the patch changes nothing.
 */
export function applyTodoPatch(md: string, id: string, patch: Partial<TodoItem>, opts: TodoOpts & { docPath?: string } = {}): string {
  const hit = locate(md, id, opts)
  if (!hit) return md
  const { p, i } = hit
  const merged: TodoItem = compact({ ...p.item, ...patch, id: p.item.id })
  const same = JSON.stringify(compact({ ...merged, doc: undefined, projectPath: undefined, projectAncestors: undefined })) === JSON.stringify(compact({ ...p.item, doc: undefined, projectPath: undefined, projectAncestors: undefined }))
  if (same) return md
  const textChanged = merged.text !== p.item.text
  const detailChanged = merged.detailDoc !== p.item.detailDoc
  const check = merged.done === p.item.done ? p.check : merged.done ? 'x' : ' '
  let content = p.content
  const tagWant = tagsOf(merged, opts)
  if (textChanged) {
    content = editTags(clean(merged.text) || '…', Object.fromEntries(Object.entries(tagWant).filter(([, v]) => v !== null)) as Record<string, string>)
    if (merged.detailDoc) content = injectDetailWikilink(content, merged.detailDoc, opts.lang ?? 'zh')
  } else {
    // only touch tags whose value actually changed, so e.g. "@prio( high )" spelling survives when prio is untouched
    const cur = tagsOf(p.item, opts), want: Record<string, string | null> = {}
    for (const k of Object.keys(tagWant)) if (tagWant[k] !== cur[k]) want[k] = tagWant[k]
    content = editTags(content, want)
    if (detailChanged || merged.detailDoc) content = injectDetailWikilink(content, merged.detailDoc, opts.lang ?? 'zh')
  }
  let entries = metaEntries(merged, merged.done)
  if (!p.hasComment && p.marker) entries = entries.filter(([k, v]) => !(k === 'by' && v === 'agent'))   // the agent marker already says it
  const keep = p.extra
  const needComment = p.hasComment || entries.length > 0 || textChanged || keep.length > 0
  const comment = needComment ? ' ' + formatComment('todo', merged.id, [...entries, ...keep]) : ''
  return replaceLine(md, i, `${p.prefix}[${check}]${p.gap}${content}${comment}${p.marker}`)
}

/** Delete a todo's line. */
export function removeTodo(md: string, id: string, opts: TodoOpts & { docPath?: string } = {}): string {
  const hit = locate(md, id, opts)
  return hit ? removeLine(md, hit.i) : md
}

/** Heading line index matching any of `variants` (case-insensitive), plus the exclusive end of its section. */
export function findSection(md: string, variants: string[]): { head: number; end: number } | null {
  const ls = scanLines(md).filter((l) => !l.inFence && !l.inFront)
  const want = variants.map((v) => v.toLowerCase())
  const h = ls.find((l) => { const m = /^(#{1,6})\s+(.+?)\s*$/.exec(l.raw); return m && want.includes(m[2].replace(/\s*<!--.*$/, '').trim().toLowerCase()) })
  if (!h) return null
  const level = /^#+/.exec(h.raw)![0].length
  const next = ls.find((l) => l.i > h.i && /^#{1,6}\s/.test(l.raw) && /^#+/.exec(l.raw)![0].length <= level)
  return { head: h.i, end: next ? next.i : md.split('\n').length - (md.endsWith('\n') ? 1 : 0) }
}

/** Add a todo line: after the last task line of the first matching `section` heading, else at the end of the document. */
export function appendTodo(md: string, todo: TodoItem, opts: TodoOpts & { section?: string[] } = {}): string {
  const line = serializeTodo(todo, opts)
  const sec = findSection(md, opts.section ?? TODO_SECTION)
  if (!sec) return appendLineAtEnd(md, line)
  const lines = scanLines(md)
  let at = sec.head + 1
  for (let i = sec.head + 1; i < sec.end; i++) if (lines[i] && !lines[i].inFence && LINE_RE.test(lines[i].raw)) at = i + 1
  if (at === sec.head + 1) { for (let i = sec.end - 1; i > sec.head; i--) if (lines[i].raw.trim()) { at = i + 1; break } }
  return insertLine(md, at, line)
}

/** Structured validation of todo lines (E_TODO_*, E_DATE_FORMAT for @due is handled by validate.ts). */
export function validateTodos(md: string): MdIssue[] {
  const out: MdIssue[] = [], ids = new Map<string, number>()
  for (const l of scanLines(md)) {
    if (l.inFence || l.inFront) continue
    const cleanRaw = stripInlineCode(l.raw)
    if (!LINE_RE.test(l.raw) && !/<!--\s*todo:/.test(cleanRaw)) continue
    const ln = l.i + 1
    const { content, comment } = splitTail(LINE_RE.exec(cleanRaw)?.[4] ?? cleanRaw, 'todo')
    for (const t of findTags(content, ['prio'])) if (!PRIOS.includes(t.value.trim())) out.push({ code: 'E_TODO_PRIO', line: ln, params: { value: t.value }, expected: '@prio(high), @prio(medium) or @prio(low)', fix: `Replace @prio(${t.value}) with one of high / medium / low` })
    if (!comment) { if (/<!--\s*todo:/.test(cleanRaw)) out.push({ code: 'E_TODO_META', line: ln, params: { detail: 'comment is not closed' }, expected: '<!-- todo:ID key=value … --> at the end of the line', fix: 'Close the comment with -->' }); continue }
    for (const e of comment.errors) out.push({ code: 'E_TODO_META', line: ln, params: { detail: e }, expected: 'key=value pairs; values with spaces or quotes are JSON ("…", […], {…})', fix: `Fix or delete the machine comment (${e})` })
    if (!comment.id) out.push({ code: 'E_TODO_META', line: ln, params: { detail: 'missing id' }, expected: '<!-- todo:ID … --> with a non-empty id', fix: 'Add an id after "todo:", e.g. <!-- todo:t9 -->' })
    const st = comment.fields.state
    if (st !== undefined && !TODO_STATES.includes(st as TodoState)) out.push({ code: 'E_TODO_STATE', line: ln, params: { value: String(st), list: TODO_STATES.join(', ') }, expected: `state is one of ${TODO_STATES.join(', ')}`, fix: 'Use a known state or remove state=…' })
    if (comment.id) { const first = ids.get(comment.id); if (first) out.push({ code: 'E_TODO_ID_DUP', line: ln, params: { id: comment.id, first }, expected: 'every todo id is unique within the document', fix: `Rename the id (first used on line ${first})` }); else ids.set(comment.id, ln) }
  }
  return out
}
