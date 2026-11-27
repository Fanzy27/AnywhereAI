// The derived index: parse every document body into the `todos` / `events` the UI reads. Pure (no React). The documents are the source of truth.
import type { CalEvent, DocNode, TodoItem } from './types.ts'
import { parseTodos } from './mdTodos.ts'
import { parseEvents } from './mdEvents.ts'
import { parseTodoDetailDoc } from './todoDetail.ts'

export interface DocInfo { path: string; type?: string; title?: string }
const flat = (nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => [n, ...(n.children ? flat(n.children) : [])])

/** Paths in tree order, then any body without a tree node (user notes, docs created by agents). */
export function docOrder(tree: DocNode[], bodyPaths: string[]): DocInfo[] {
  const nodes = flat(tree).filter((n) => n.type !== 'folder')
  const seen = new Set(nodes.map((n) => n.path))
  return [...nodes.map((n) => ({ path: n.path, type: n.type, title: n.title })), ...bodyPaths.filter((p) => !seen.has(p)).sort().map((p) => ({ path: p }))]
}

/** A project document's todos inherit the project (its title) unless a line says `@project(…)`. */
export const defaultProjectOf = (d: DocInfo | undefined) => (d?.type === 'project' ? d.title : undefined)

/** First occurrence of an id wins (a pasted copy of a line must not shadow the original). */
export function buildIndex(docs: DocInfo[], bodyOf: (path: string) => string | undefined): { todos: TodoItem[]; events: CalEvent[] } {
  const todos: TodoItem[] = [], events: CalEvent[] = [], tid = new Set<string>(), eid = new Set<string>()
  for (const d of docs) {
    const md = bodyOf(d.path)
    if (!md) continue
    const defaultProject = defaultProjectOf(d)
    for (const t of parseTodos(d.path, md, { defaultProject })) if (!tid.has(t.id)) { tid.add(t.id); todos.push(t) }
    for (const e of parseEvents(d.path, md, { defaultProject })) if (!eid.has(e.id)) { eid.add(e.id); events.push(e) }
  }
  // Hydrate todo details from companion Markdown detail documents (`[[path|详情]]`) so agent-authored or LiveDoc-edited detail docs are live truth.
  for (const t of todos) {
    if (!t.detailDoc) continue
    const detailMd = bodyOf(t.detailDoc)
    if (!detailMd) continue
    const parsed = parseTodoDetailDoc(detailMd)
    if (parsed.notes !== undefined) t.notes = parsed.notes
    if (parsed.acceptance !== undefined) t.acceptance = parsed.acceptance
    if (parsed.links?.length) {
      const merged = Array.from(new Set([...(t.links ?? []), ...parsed.links])).filter((p) => p !== t.detailDoc && p !== t.doc?.path)
      if (merged.length) t.links = merged
    }
  }
  return { todos, events }
}
