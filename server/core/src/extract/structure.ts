/**
 * Document-structure index for the extraction pipeline (design §5.1). Own work.
 * The monitor must decide *where* a finding belongs before writing anything, so it gets:
 *   nav + core dirs, per-directory guides/modules, the document tree (path/type/title/revision),
 *   todo-bearing documents (type 'tasks' or a `## 待办` section) and keyword hits with snippets.
 * Everything is bounded: the prompt never receives whole documents.
 */
import type { DocQ } from '../docs/types.ts'
import { fmValue } from '../docs/module.ts'
import { searchDocs, type SearchHit } from '../docs/query.ts'

export const TODO_SECTIONS = ['## 待办', '## Open tasks', '## Tasks'] as const
const CORE_DIRS = ['inbox', 'journal', 'calendar', 'projects', 'people', 'system'] as const

export interface StructureDoc { path: string; type: string; title: string; revision: number; updatedAt: number; zone: string }
export interface TodoDoc { path: string; section: string; revision: number }
export interface DocStructure {
  coreDirs: readonly string[]
  mounted: { path: string; label: string }[]
  docs: StructureDoc[]
  todoDocs: TodoDoc[]
  guides: Record<string, string>
  modules: Record<string, string>
}

/** Zone of a path for policy purposes (design §12.2). */
export function zoneOf(path: string): 'journal' | 'knowledge' | 'inbox' | 'project' | 'people' | 'other' | 'system' {
  const root = path.split('/')[0] ?? ''
  if (root === 'system' || path === 'AGENTS.md') return 'system'
  if (root === 'journal') return 'journal'
  if (root === 'knowledge') return 'knowledge'
  if (root === 'inbox') return 'inbox'
  if (root === 'projects') return 'project'
  if (root === 'people') return 'people'
  return 'other'
}

const titleOf = (body: string): string => {
  const h1 = /^#\s+(.+)$/m.exec(body)?.[1]?.trim()
  if (h1) return h1.slice(0, 200)
  const fm = /^title:\s*(.+)$/m.exec(body)?.[1]?.trim()
  return fm ? fm.slice(0, 200) : ''
}

/** Load the bounded structure index. `limit` caps the number of documents scanned (newest first). */
export async function loadStructure(q: DocQ, opts: { limit?: number; maxGuideChars?: number } = {}): Promise<DocStructure> {
  const limit = Math.min(Math.max(opts.limit ?? 400, 1), 2_000)
  const maxGuideChars = opts.maxGuideChars ?? 1_200
  const rows = (await q.query<{ path: string; revision: number; updated_at: number; head: string }>(
    `SELECT path, revision, updated_at, left(body, 4000) AS head FROM documents ORDER BY updated_at DESC, path LIMIT $1`, [limit])).rows

  const docs: StructureDoc[] = []
  const todoDocs: TodoDoc[] = []
  for (const r of rows) {
    const type = fmValue(r.head, 'type') ?? 'note'
    const zone = zoneOf(r.path)
    docs.push({ path: r.path, type, title: titleOf(r.head), revision: r.revision, updatedAt: r.updated_at, zone })
    if (!r.path.endsWith('/AGENTS.md') && r.path !== 'AGENTS.md') {
      const section = TODO_SECTIONS.find((s) => r.head.includes('\n' + s) || r.head.startsWith(s))
      if (section !== undefined) todoDocs.push({ path: r.path, section, revision: r.revision })
      else if (type === 'tasks') todoDocs.push({ path: r.path, section: TODO_SECTIONS[0], revision: r.revision })
    }
  }

  const navRow = (await q.query<{ body: string }>(`SELECT body FROM documents WHERE path = 'system/nav'`)).rows[0]
  const mounted: { path: string; label: string }[] = []
  if (navRow) {
    let inMounted = false
    for (const line of navRow.body.split(/\r?\n/)) {
      if (/^##\s+mounted/i.test(line)) { inMounted = true; continue }
      if (/^##\s+/.test(line)) { inMounted = false; continue }
      if (!inMounted) continue
      const m = /^-\s+([^\{]+?)\s*(?:\{(.*)\})?\s*$/.exec(line.trim())
      if (!m || m[1] === undefined) continue
      const label = /label:\s*([^,}]+)/.exec(m[2] ?? '')?.[1] ?? m[1]
      mounted.push({ path: m[1].trim(), label: label.trim() })
    }
  }

  const guides: Record<string, string> = {}
  const modules: Record<string, string> = {}
  for (const r of rows) {
    if (r.path === 'AGENTS.md' || r.path.endsWith('/AGENTS.md')) guides[r.path] = r.head.slice(0, maxGuideChars)
    else if (r.path.endsWith('/_module.md')) modules[r.path] = r.head.slice(0, maxGuideChars)
  }
  return { coreDirs: CORE_DIRS, mounted, docs, todoDocs, guides, modules }
}

/** Compact, prompt-friendly rendering (bounded by `maxChars`). */
export function structureText(s: DocStructure, maxChars = 4_000): string {
  const lines: string[] = []
  lines.push(`导航核心目录：${s.coreDirs.join(', ')}`)
  if (s.mounted.length > 0) lines.push(`自定义目录：${s.mounted.map((m) => `${m.path}(${m.label})`).join(', ')}`)
  const guideDirs = Object.keys(s.guides).filter((p) => p !== 'AGENTS.md').map((p) => p.replace(/\/AGENTS\.md$/, ''))
  if (guideDirs.length > 0) lines.push(`有 AGENTS.md 常驻规则的目录：${guideDirs.slice(0, 20).join(', ')}`)
  const todoDocs = s.todoDocs.map((t) => t.path)
  lines.push(todoDocs.length ? `待办文档（可追加 \`- [ ]\` 行）：${todoDocs.slice(0, 20).join(', ')}` : '待办文档：无（可新建 type: tasks 文档，或退回 inbox/tasks）')
  lines.push('文档树（路径 · 类型 · 标题）：')
  let used = 0
  for (const d of s.docs) {
    if (d.path === 'system/nav' || d.path === 'system/home' || d.path === 'system/home.mobile') continue
    const line = `- ${d.path} · ${d.type}${d.title ? ' · ' + d.title : ''}`
    if (used + line.length > maxChars - 400) { lines.push('- …（其余文档省略）'); break }
    lines.push(line)
    used += line.length
  }
  return lines.join('\n')
}

/** Keyword hits for target selection / dedupe. */
export async function searchTargets(q: DocQ, text: string, o: { limit?: number; tokenize?: ((t: string) => string) | undefined } = {}): Promise<{ mode: 'fts' | 'substring'; hits: SearchHit[] }> {
  const clean = text.replace(/\s+/g, ' ').trim().slice(0, 200)
  if (clean === '') return { mode: 'substring', hits: [] }
  return searchDocs(q, clean, { limit: o.limit ?? 8, ...(o.tokenize ? { tokenize: o.tokenize } : {}) })
}

/** Pick the todo document for a candidate: project-scoped first, then the generic tasks document. */
export function pickTodoDoc(s: DocStructure, hint: { project?: string | undefined; path?: string | undefined } = {}): TodoDoc | undefined {
  if (hint.path !== undefined) {
    const exact = s.todoDocs.find((t) => t.path === hint.path)
    if (exact) return exact
    const byPrefix = s.todoDocs.find((t) => t.path.startsWith(hint.path + '/'))
    if (byPrefix) return byPrefix
  }
  if (hint.project !== undefined && hint.project !== '') {
    const p = hint.project.toLowerCase()
    const hit = s.todoDocs.find((t) => t.path.toLowerCase().includes(p.split('/')[0] ?? '') || (s.docs.find((d) => d.path === t.path)?.title ?? '').toLowerCase().includes(p))
    if (hit) return hit
  }
  return s.todoDocs.find((t) => t.path === 'inbox/tasks') ?? s.todoDocs[0]
}
