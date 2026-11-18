// Seeds the demo documents with the todos / calendar events of data/mock.ts, written as Markdown lines (ids stay stable, so
// todo ⇄ session bindings keep working). The documents are the source of truth; the store parses them back into `todos` / `events`.
// Pure, node-runnable. Called once from pages/docs/data.ts: BODIES = seedMarkdown({ zh, en }).
import type { DocNode, Lang } from './types.ts'
import { buildMock } from './mock.ts'
import { appendEvent, eventDocPath, newCalendarDoc } from '../lib/mdEvents.ts'
import { serializeTodo } from '../lib/mdTodos.ts'
import { journalPathOf } from '../lib/shard.ts'

const flat = (nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => [n, ...(n.children ? flat(n.children) : [])])

export const INBOX_TASKS_PATH = 'inbox/tasks'
export const JOURNAL_TODAY_PATH = journalPathOf('2026-11-18')
const TASK_LINE = /^- \[[ xX]\] (.*)$/

export function seedMarkdown(base: Record<Lang, Record<string, string>>): Record<Lang, Record<string, string>> {
  const out = {} as Record<Lang, Record<string, string>>
  for (const lang of ['zh', 'en'] as Lang[]) {
    const bodies = { ...base[lang] }
    const mock = buildMock(lang)
    const projects = flat(mock.docs).filter((d) => d.type === 'project')
    const L = (zh: string, en: string) => (lang === 'zh' ? zh : en)

    // 1. todos with a project → that project's doc, replacing its live query (the lines themselves are now the list)
    const loose = mock.todos.filter((todo) => !projects.some((p) => p.title === todo.project && bodies[p.path]))
    for (const proj of projects) {
      const mine = mock.todos.filter((t) => t.project === proj.title)
      if (!mine.length || !bodies[proj.path]) continue
      const lines = mine.map((t) => serializeTodo(t, { defaultProject: proj.title })).join('\n')
      const fence = /```query\ntasks project=[^\n]*\n```/
      bodies[proj.path] = fence.test(bodies[proj.path]) ? bodies[proj.path].replace(fence, () => lines) : bodies[proj.path].replace(/\s*$/, '\n' + lines + '\n')
    }

    // 2. everything else → the inbox task doc (default destination of quick capture); its hand-written task lines are replaced
    const looseLines = loose.map((t) => serializeTodo(t))
    const inbox = bodies[INBOX_TASKS_PATH] ?? `---\ntype: tasks\ncreated: 2026-11-01\n---\n# ${L('杂事待办', 'Loose tasks')}\n\n## ${L('待办', 'Tasks')}\n`
    let placed = false
    bodies[INBOX_TASKS_PATH] = inbox.split('\n').flatMap((l) => {
      if (!TASK_LINE.test(l)) return [l]
      if (placed) return []
      placed = true; return looseLines
    }).join('\n')
    if (!placed) bodies[INBOX_TASKS_PATH] = inbox.replace(/\s*$/, '\n' + looseLines.join('\n') + '\n')

    // 3. today's journal listed two of those todos as open task lines: they are the same todos now (the project docs own them), so show a live query instead of a second copy
    const jr = bodies[JOURNAL_TODAY_PATH]
    if (jr) {
      let q = false
      bodies[JOURNAL_TODAY_PATH] = jr.split('\n').flatMap((l) => {
        if (!/^- \[ \] /.test(l)) return [l]
        if (q) return []
        q = true; return ['```query', 'tasks due=today', '```']
      }).join('\n')
    }

    // 4. calendar docs, one per month
    const months = new Map<string, string>()
    for (const ev of [...mock.events].sort((a, b) => a.start.localeCompare(b.start))) {
      const path = eventDocPath(ev), month = path.slice('calendar/'.length)
      months.set(path, appendEvent(months.get(path) ?? newCalendarDoc(month, L(`${month} 日历`, `${month} calendar`), '2026-11-01'), ev, { docPath: path }))
    }
    for (const [path, body] of months) bodies[path] ??= body
    out[lang] = bodies
  }
  return out
}
