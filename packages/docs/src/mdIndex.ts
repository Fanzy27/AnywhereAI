// The derived index: parse every document body into the `todos` / `events` the UI reads. Pure (no React). The documents are the source of truth.
import type { CalEvent, DocNode, TodoItem } from './types.ts'
import { parseTodos } from './mdTodos.ts'
import { parseEvents } from './mdEvents.ts'
import { parseTodoDetailDoc } from './todoDetail.ts'
import { nearestProjectOf, projectAncestorsOf, projectDirOf } from './docTree.ts'
import { extractHtmlTitle, isHtmlDocPath } from './htmlDoc.ts'

export interface DocInfo { path: string; type?: string; title?: string }
const flat = (nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => [n, ...(n.children ? flat(n.children) : [])])

const bodyType = (path: string, md: string | undefined): string | undefined =>
  isHtmlDocPath(path) ? 'html' : md?.match(/^\uFEFF?---\r?\n[\s\S]*?^type:\s*["']?([\w-]+)["']?/m)?.[1]
const bodyTitle = (path: string, md: string | undefined): string | undefined => {
  if (isHtmlDocPath(path)) return extractHtmlTitle(md, path)
  const h1 = md?.match(/^#\s+(.+?)\s*$/m)?.[1]
  if (h1) return h1
  const clean = path.endsWith('/index') ? path.slice(0, -'/index'.length) : path
  return clean.split('/').pop()
}

/** Paths in tree order, then any body without a tree node (user notes, docs created by agents). */
export function docOrder(tree: DocNode[], bodyPaths: string[]): DocInfo[] {
  const nodes = flat(tree).filter((n) => n.type !== 'folder')
  const seen = new Set(nodes.map((n) => n.path))
  return [...nodes.map((n) => ({ path: n.path, type: n.type, title: n.title })), ...bodyPaths.filter((p) => !seen.has(p)).sort().map((p) => ({ path: p }))]
}

/** A project document's todos inherit the project (its title) unless a line says `@project(…)`. */
export const defaultProjectOf = (d: DocInfo | undefined) => (d?.type === 'project' ? d.title : undefined)

// Per-document LRU parse cache so saving a single document doesn't synchronously re-parse every unchanged doc in the Vault,
// and large Vaults (>2,000 docs) never thrash via whole-cache clears.
const MAX_CACHE_ENTRIES = 8_192
const docParseCache = new Map<string, { md: string; defaultProject: string | undefined; todos: readonly TodoItem[]; events: readonly CalEvent[] }>()
const detailDocCache = new Map<string, { md: string; parsed: ReturnType<typeof parseTodoDetailDoc> }>()

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V): void {
  if (cache.has(key)) cache.delete(key)
  else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

function parseDocCached(path: string, md: string, defaultProject: string | undefined) {
  const hit = docParseCache.get(path)
  if (hit && hit.md === md && hit.defaultProject === defaultProject) {
    docParseCache.delete(path)
    docParseCache.set(path, hit)
    return hit
  }
  const entry = {
    md,
    defaultProject,
    todos: parseTodos(path, md, { defaultProject }),
    events: parseEvents(path, md, { defaultProject }),
  }
  lruSet(docParseCache, path, entry)
  return entry
}

function parseDetailCached(path: string, md: string) {
  const hit = detailDocCache.get(path)
  if (hit && hit.md === md) {
    detailDocCache.delete(path)
    detailDocCache.set(path, hit)
    return hit.parsed
  }
  const parsed = parseTodoDetailDoc(md)
  lruSet(detailDocCache, path, { md, parsed })
  return parsed
}

/** First occurrence of an id wins (a pasted copy of a line must not shadow the original). */
export function buildIndex(docs: DocInfo[], bodyOf: (path: string) => string | undefined): { todos: TodoItem[]; events: CalEvent[] } {
  const todos: TodoItem[] = [], events: CalEvent[] = [], tid = new Set<string>(), eid = new Set<string>()
  const typeByPath = new Map<string, string>()
  const titleByPath = new Map<string, string>()
  const projectPathByTitle = new Map<string, string>()
  const projectPathBySlug = new Map<string, string>()
  const slugAmbiguous = new Set<string>()
  const normalizeDocPath = (raw: string): string => raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '')
  for (const d of docs) {
    const md = bodyOf(d.path)
    const type = d.type ?? bodyType(d.path, md) ?? 'note'
    const title = d.title ?? bodyTitle(d.path, md) ?? d.path
    typeByPath.set(d.path, type)
    titleByPath.set(d.path, title)
    if (type === 'project') {
      projectPathByTitle.set(title.toLowerCase(), d.path)
      const normDir = projectDirOf(d.path)
      const segs = normDir.split('/').filter(Boolean)
      const slug = (segs[segs.length - 1] ?? '').toLowerCase()
      if (slug) {
        const isTopLevel = segs.length === 2 && segs[0] === 'projects'
        const prev = projectPathBySlug.get(slug)
        if (!prev) {
          projectPathBySlug.set(slug, d.path)
        } else if (isTopLevel) {
          // Canonical top-level `projects/<slug>/index` or legacy `projects/<slug>` wins over nested sub-projects sharing a basename
          projectPathBySlug.set(slug, d.path)
          slugAmbiguous.delete(slug)
        } else {
          const prevSegs = projectDirOf(prev).split('/').filter(Boolean)
          const prevIsTopLevel = prevSegs.length === 2 && prevSegs[0] === 'projects'
          if (!prevIsTopLevel) slugAmbiguous.add(slug)
        }
      }
    }
  }

  for (const d of docs) {
    if (isHtmlDocPath(d.path)) continue
    const md = bodyOf(d.path)
    if (!md) continue
    const ownProjectPath = nearestProjectOf(d.path, typeByPath)
    const ownAncestors = ownProjectPath ? projectAncestorsOf(ownProjectPath, typeByPath) : []
    const defaultProject = ownProjectPath ? titleByPath.get(ownProjectPath) : defaultProjectOf(d)
    const parsedDoc = parseDocCached(d.path, md, defaultProject)
    for (const rawT of parsedDoc.todos) {
      if (tid.has(rawT.id)) continue
      tid.add(rawT.id)
      const t: TodoItem = { ...rawT, ...(rawT.links ? { links: [...rawT.links] } : {}) }
      // Resolve derived project hierarchy for subtree queries & homepage rollups.
      let projPath: string | undefined
      if (t.project) {
        const rawProj = t.project.trim()
        const normProj = normalizeDocPath(rawProj)
        const lowerProj = rawProj.toLowerCase()
        if (ownProjectPath && titleByPath.get(ownProjectPath) === rawProj) projPath = ownProjectPath
        else if (typeByPath.get(normProj) === 'project') projPath = normProj
        else if (typeByPath.get(`${normProj}/index`) === 'project') projPath = `${normProj}/index`
        else if (typeByPath.get(`projects/${lowerProj}/index`) === 'project') projPath = `projects/${lowerProj}/index`
        else if (typeByPath.get(`projects/${lowerProj}`) === 'project') projPath = `projects/${lowerProj}`
        else if (projectPathByTitle.has(lowerProj)) projPath = projectPathByTitle.get(lowerProj)
        else if (!slugAmbiguous.has(lowerProj)) projPath = projectPathBySlug.get(lowerProj)
      }
      if (projPath) {
        t.projectPath = projPath
        const anc = projPath === ownProjectPath ? ownAncestors : projectAncestorsOf(projPath, typeByPath)
        if (anc.length) t.projectAncestors = anc
      }
      todos.push(t)
    }
    for (const rawE of parsedDoc.events) if (!eid.has(rawE.id)) { eid.add(rawE.id); events.push({ ...rawE }) }
  }
  // Hydrate todo details from companion Markdown detail documents (`[[path|详情]]`) so agent-authored or LiveDoc-edited detail docs are live truth.
  for (const t of todos) {
    if (!t.detailDoc) continue
    const detailMd = bodyOf(t.detailDoc)
    if (!detailMd) continue
    const parsed = parseDetailCached(t.detailDoc, detailMd)
    if (parsed.notes !== undefined) t.notes = parsed.notes
    if (parsed.acceptance !== undefined) t.acceptance = parsed.acceptance
    if (parsed.links?.length) {
      const merged = Array.from(new Set([...(t.links ?? []), ...parsed.links])).filter((p) => p !== t.detailDoc && p !== t.doc?.path)
      if (merged.length) t.links = merged
    }
  }
  return { todos, events }
}
