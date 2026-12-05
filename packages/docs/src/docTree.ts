// Shapes the Docs tree (spec platform/docs/custom-modules.md §5 + §6.3). Pure, node-runnable; no React.
//   - `x.md` owns `x/`: a sibling whose path starts with `x/` is nested under `x`
//   - children sorted: frontmatter `order` ascending, then natural name order; sharded dirs: newest first
//   - sharded dirs (journal, ledger, or listed in `shardDirs`) get virtual year → month group nodes (`virtual: true`, id `v:<path>`)
//   - folders get the optional `guide` / `module` / `landing` fields; paths deeper than MAX_SEGMENTS fold into one virtual "more" node
// Input is never mutated. Top-level order is left to the caller (system/nav).
import type { DocNode, Lang } from './types.ts'

export const MAX_SEGMENTS = 8          // §5.2: path segments incl. the file name
export const MAX_OWNER_DEPTH = 4       // §5.2: a.md → a/b.md → a/b/c.md … (owner nesting)
export const MAX_PROJECT_NESTING = 3   // top-level project → sub-project → level-3 sub-project
export const MAX_PATH_LEN = 200
export const DEFAULT_SHARD_DIRS: readonly string[] = ['journal', 'ledger']

export interface ShapeOpts {
  /** `order` frontmatter of a document, if known */
  orderOf?: (path: string) => number | undefined
  shardDirs?: readonly string[]
}

const NATURAL = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const segs = (path: string) => path.split('/').length
const isGuideName = (n: string) => n === 'AGENTS.md' || n === '_module.md'
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `order: 10` in the frontmatter of a Markdown body. */
export function orderFromBody(md: string | undefined): number | undefined {
  if (!md || !md.startsWith('---')) return undefined
  const end = md.indexOf('\n---', 3); if (end < 0) return undefined
  const m = /^order:\s*(-?\d+)\s*$/m.exec(md.slice(0, end))
  return m ? Number(m[1]) : undefined
}

/** Path rules of §5.2 (Agent writes → E_*; external files only warn). `paths` = every path in the vault, used for the owner-depth count. */
export function pathIssues(path: string, paths?: ReadonlySet<string>): string[] {
  const out: string[] = []
  if (segs(path) > MAX_SEGMENTS) out.push('E_TREE_DEPTH')
  if (path.length > MAX_PATH_LEN) out.push('E_TREE_PATH_LEN')
  if (paths) {
    let depth = 1, p = path
    while (p.includes('/')) { p = p.slice(0, p.lastIndexOf('/')); if (paths.has(p)) depth++ }
    if (depth > MAX_OWNER_DEPTH) out.push('E_TREE_OWNER_DEPTH')
  }
  return out
}

const isYear = (s: string) => /^\d{4}$/.test(s), isMonth = (s: string) => /^(0[1-9]|1[0-2])$/.test(s)
interface Dated { year: string; month?: string; review: boolean }
/** Where a document of a sharded dir belongs: from its folders first (`dir/2026/11/…`), else from the date in its name (flat legacy files). */
function datedOf(dir: string, n: DocNode): Dated | null {
  const rest = n.path.slice(dir.length + 1).split('/')
  const base = rest[rest.length - 1]
  if (isGuideName(base)) return null
  let m = /^(\d{4})-W\d{2}$/.exec(base)
  if (m) return { year: isYear(rest[0]) && rest.length > 1 ? rest[0] : m[1], review: true }
  m = /^(\d{4})-(\d{2})$/.exec(base)
  if (m && isMonth(m[2])) return { year: isYear(rest[0]) && rest.length > 1 ? rest[0] : m[1], review: true }
  if (rest.length >= 3 && isYear(rest[0]) && isMonth(rest[1])) return { year: rest[0], month: rest[1], review: false }
  if (rest.length >= 2 && isYear(rest[0])) {                       // ledger/2026/<name>
    m = /^(\d{4})-(\d{2})-\d{2}/.exec(base)
    return m && m[1] === rest[0] ? { year: rest[0], month: m[2], review: false } : { year: rest[0], review: true }
  }
  m = /^(\d{4})-(\d{2})-\d{2}/.exec(base)                          // flat legacy: journal/2026-11-17
  return m ? { year: m[1], month: m[2], review: false } : null
}

function groupShards(dir: DocNode, kids: DocNode[], lang: Lang): DocNode[] {
  // pull the leaves out of any real/virtual year-month folders so regrouping is idempotent
  const leaves: DocNode[] = [], rest: DocNode[] = []
  const take = (n: DocNode, top: boolean) => {
    const rel = n.path.slice(dir.path.length + 1)
    if (n.type === 'folder' && /^(\d{4})(\/\d{2})?$/.test(rel)) { for (const c of n.children ?? []) take(c, false); return }
    if (top && !datedOf(dir.path, n)) rest.push(n); else if (datedOf(dir.path, n)) leaves.push(n); else rest.push(n)
  }
  for (const k of kids) take(k, true)
  if (!leaves.length) return kids
  const byYear = new Map<string, { months: Map<string, DocNode[]>; reviews: DocNode[] }>()
  for (const n of leaves) {
    const d = datedOf(dir.path, n)!
    const y = byYear.get(d.year) ?? { months: new Map<string, DocNode[]>(), reviews: [] as DocNode[] }
    byYear.set(d.year, y)
    if (d.month && !d.review) y.months.set(d.month, [...(y.months.get(d.month) ?? []), n])
    else y.reviews.push(n)
  }
  const desc = (a: DocNode, b: DocNode) => NATURAL(nameOf(b.path), nameOf(a.path))
  const group = (path: string, title: string, children: DocNode[]): DocNode => ({ id: 'v:' + path, title, path, type: 'folder', zone: dir.zone, virtual: true, children })
  const years = [...byYear.keys()].sort((a, b) => NATURAL(b, a)).map((year) => {
    const y = byYear.get(year)!
    const months = [...y.months.keys()].sort((a, b) => NATURAL(b, a)).map((mm) =>
      group(`${dir.path}/${year}/${mm}`, lang === 'zh' ? `${+mm}月` : MONTHS_EN[+mm - 1], y.months.get(mm)!.sort(desc)))
    return group(`${dir.path}/${year}`, year, [...months, ...y.reviews.sort(desc)])
  })
  return [...rest, ...years]
}

function shape(nodes: DocNode[], parent: DocNode | null, lang: Lang, o: Required<Pick<ShapeOpts, 'shardDirs'>> & ShapeOpts): DocNode[] {
  // 1. owners adopt their same-named directory's content when both sit side by side (including coalescing a real folder with the exact same path)
  const ownerByPath = new Map<string, DocNode>()
  for (const n of nodes) if (n.type !== 'folder') ownerByPath.set(n.path, n)
  // Walk ancestor prefixes left-to-right (O(depth) instead of O(N)): the first match is the shallowest owner,
  // which takes the whole subtree and lets recursion re-adopt deeper levels.
  const adopt = (n: DocNode): DocNode | undefined => {
    let idx = n.path.indexOf('/')
    while (idx >= 0) {
      const own = ownerByPath.get(n.path.slice(0, idx))
      if (own && own !== n) return own
      idx = n.path.indexOf('/', idx + 1)
    }
    return undefined
  }
  const mine = new Map<DocNode, DocNode[]>()
  const top: DocNode[] = []
  for (const n of nodes) {
    if (n.type === 'folder' && ownerByPath.has(n.path)) {
      const own = ownerByPath.get(n.path)!
      if (n.children?.length) {
        const list = mine.get(own)
        if (list) list.push(...n.children)
        else mine.set(own, [...n.children])
      }
      continue
    }
    const own = adopt(n)
    if (own) {
      const list = mine.get(own)
      if (list) list.push(n)
      else mine.set(own, [n])
    } else top.push(n)
  }
  // 2. recurse, derive folder fields
  let out = top.map((n) => {
    const adopted = mine.get(n)
    const kids = n.children?.length && adopted?.length
      ? [...n.children, ...adopted]
      : (n.children?.length ? n.children : adopted)
    const next: DocNode = { ...n }
    if (kids && kids.length) next.children = shape(kids, n, lang, o)
    if (n.type === 'folder') {
      const names = new Map((next.children ?? []).map((c) => [nameOf(c.path), c.path]))
      if (names.has('AGENTS.md')) next.guide = names.get('AGENTS.md')
      if (names.has('_module.md')) next.module = names.get('_module.md')
      if (names.has('index') && !ownerByPath.has(n.path)) next.landing = names.get('index')
    }
    const ord = n.order ?? o.orderOf?.(n.path)
    if (ord !== undefined) next.order = ord
    return next
  })
  // 3. sharded dir → year/month groups
  if (parent && parent.type === 'folder' && o.shardDirs.includes(parent.path)) out = groupShards(parent, out, lang)
  // 4. depth fold
  const deep = out.filter((n) => segs(n.path) > MAX_SEGMENTS)
  if (deep.length) {
    const deepSet = new Set(deep)
    out = [...out.filter((n) => !deepSet.has(n)), { id: 'v:more:' + (parent?.path ?? ''), title: lang === 'zh' ? '…更深层' : '… deeper', path: (parent?.path ?? '') + '/…', type: 'folder', zone: parent?.zone ?? 'open', virtual: true, children: deep }]
  }
  // 5. order
  if (parent) {
    const shard = o.shardDirs.includes(parent.path)
    out = [...out].sort((a, b) => {
      const ga = isGuideName(nameOf(a.path)), gb = isGuideName(nameOf(b.path))
      if (ga !== gb) return ga ? -1 : 1
      if (a.virtual && b.virtual && /\/…$/.test(a.path) !== /\/…$/.test(b.path)) return /\/…$/.test(a.path) ? 1 : -1
      if (shard) return NATURAL(nameOf(b.path), nameOf(a.path))
      if ((a.order === undefined) !== (b.order === undefined)) return a.order === undefined ? 1 : -1
      if (a.order !== undefined && b.order !== undefined && a.order !== b.order) return a.order - b.order
      return NATURAL(nameOf(a.path), nameOf(b.path))
    })
  }
  return out
}

/** The tree the Docs page shows. `docs` is the store's flat-ish tree (roots stay in the order given). */
export function shapeTree(docs: DocNode[], lang: Lang, opts: ShapeOpts = {}): DocNode[] {
  const o = { ...opts, shardDirs: opts.shardDirs ?? DEFAULT_SHARD_DIRS }
  return docs.map((root) => {
    if (!root.children?.length) return root
    return { ...root, children: shape(root.children, root, lang, o) }
  }).map((r) => (r.type === 'folder' ? decorate(r) : r))
}
// roots themselves can carry guide/module/landing too
function decorate(r: DocNode): DocNode {
  const names = new Map((r.children ?? []).map((c) => [nameOf(c.path), c.path]))
  const out = { ...r }
  if (names.has('AGENTS.md')) out.guide = names.get('AGENTS.md')
  if (names.has('_module.md')) out.module = names.get('_module.md')
  if (names.has('index')) out.landing = names.get('index')
  return out
}

/** Paths to expand by default: for every sharded dir the newest year and that year's newest month (§6.3). */
export function defaultOpenPaths(tree: DocNode[]): string[] {
  const out: string[] = []
  const walk = (n: DocNode) => {
    const years = (n.children ?? []).filter((c) => c.virtual && /^\d{4}$/.test(nameOf(c.path)))
    if (years.length) {
      out.push(years[0].path)
      const month = (years[0].children ?? []).find((c) => c.virtual && /^\d{2}$/.test(nameOf(c.path)))
      if (month) out.push(month.path)
    }
    for (const c of n.children ?? []) walk(c)
  }
  tree.forEach(walk)
  return out
}

/* ------------------------------------------------------------------ Project hierarchy helpers */

const CLOSED_PROJECT_STATUSES = new Set(['done', 'completed', 'archived', 'cancelled', 'canceled', '已完成', '已取消', '已归档'])
const PAUSED_PROJECT_STATUSES = new Set(['paused', 'hold', 'blocked', 'on-hold', '暂停', '搁置'])
const ACTIVE_PROJECT_STATUSES = new Set(['active', 'in_progress', 'in-progress', 'doing', '进行中'])

export function isClosedProjectStatus(status: string | undefined): boolean {
  return !!status && CLOSED_PROJECT_STATUSES.has(status.trim().toLowerCase())
}

export function isPausedProjectStatus(status: string | undefined): boolean {
  return !!status && PAUSED_PROJECT_STATUSES.has(status.trim().toLowerCase())
}

export function projectStatusRank(status: string | undefined): number {
  const s = (status ?? '').trim().toLowerCase()
  if (ACTIVE_PROJECT_STATUSES.has(s)) return 0
  if (PAUSED_PROJECT_STATUSES.has(s)) return 1
  if (CLOSED_PROJECT_STATUSES.has(s)) return 3
  return 2
}

/**
 * Directory prefix representing a project's home folder.
 * - Folder-based project `projects/alpha/index` -> `projects/alpha`
 * - Legacy flat project `projects/alpha` -> `projects/alpha`
 * - Nested folder-based sub-project `projects/alpha/sub/index` -> `projects/alpha/sub`
 */
export function projectDirOf(docPath: string): string {
  const norm = docPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.md$/i, '')
  if (!norm) return ''
  return norm.endsWith('/index') ? norm.slice(0, -'/index'.length) : norm
}

type TypeLookup = ReadonlyMap<string, string> | ((path: string) => string | undefined)
const lookupType = (t: TypeLookup, path: string): string | undefined => (typeof t === 'function' ? t(path) : t.get(path))

/** All ancestor paths above `path` whose document type is `'project'`, ordered nearest-first. Supports both folder-based (`projects/<slug>/index`) and legacy flat (`projects/<slug>`) projects. */
export function projectAncestorsOf(path: string, typeByPath: TypeLookup): string[] {
  const out: string[] = []
  const selfIsProject = lookupType(typeByPath, path) === 'project'
  let p = path
  while (p.includes('/')) {
    p = p.slice(0, p.lastIndexOf('/'))
    const folderIndex = `${p}/index`
    if (folderIndex !== path && lookupType(typeByPath, folderIndex) === 'project') {
      out.push(folderIndex)
    } else if (!(selfIsProject && path === folderIndex) && lookupType(typeByPath, p) === 'project') {
      out.push(p)
    }
  }
  return out
}

/** Nearest owning project path for `path` (`path` itself if it is a `'project'`, else its closest `'project'` ancestor). */
export function nearestProjectOf(path: string, typeByPath: TypeLookup): string | undefined {
  if (lookupType(typeByPath, path) === 'project') return path
  return projectAncestorsOf(path, typeByPath)[0]
}

/** True iff `path` is a top-level project (type === `'project'` and has no `'project'` ancestor). */
export function isTopLevelProject(path: string, typeByPath: TypeLookup): boolean {
  return lookupType(typeByPath, path) === 'project' && projectAncestorsOf(path, typeByPath).length === 0
}

/** 1-based project nesting depth (1 = top-level project, 2 = sub-project, 3 = level-3 sub-project; 0 if not a project). */
export function projectNestingDepth(path: string, typeByPath: TypeLookup): number {
  if (lookupType(typeByPath, path) !== 'project') return 0
  return projectAncestorsOf(path, typeByPath).length + 1
}

export interface ProjectTreeNode<T extends { path: string; type: string; status?: string; order?: number; parent?: string }> {
  doc: T
  /** 0 = top-level project, 1 = direct sub-project, 2 = level-3 sub-project (clamped to MAX_PROJECT_NESTING - 1). */
  depth: number
  parentPath?: string
  subprojects: ProjectTreeNode<T>[]
  /** Direct non-project child documents (log, decisions, experiments, task detail notes, etc.). */
  subdocs: T[]
}

const normProjectRef = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined
  const s = raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '')
  return s || undefined
}

/**
 * Build a recursive forest of all `type === 'project'` documents and attach direct sub-projects and non-project sub-docs.
 * Enforces `MAX_PROJECT_NESTING` (clamping L4+ projects to depth `MAX_PROJECT_NESTING - 1`), rejects self/multi-hop parent cycles,
 * and falls back safely on orphaned `parent` references.
 * Shared single source of truth for homepage WidgetProjects, Memory Atlas, and Vault overview.
 */
export function buildProjectTree<T extends { path: string; type: string; status?: string; order?: number; parent?: string }>(docs: readonly T[]): ProjectTreeNode<T>[] {
  const typeByPath = new Map<string, string>()
  for (const d of docs) typeByPath.set(d.path, d.type)

  const nodeByPath = new Map<string, ProjectTreeNode<T>>()
  for (const d of docs) {
    if (d.type !== 'project') continue
    nodeByPath.set(d.path, {
      doc: d,
      depth: 0,
      subprojects: [],
      subdocs: [],
    })
  }

  // 1. Resolve raw parent pointer per project (explicit valid project `parent` if present, else nearest path-based project ancestor).
  const rawParent = new Map<string, string | undefined>()
  for (const [path, node] of nodeByPath) {
    const explicit = normProjectRef(node.doc.parent)
    const explicitIndex = explicit ? `${explicit}/index` : undefined
    if (explicit && explicit !== path && nodeByPath.has(explicit)) {
      rawParent.set(path, explicit)
    } else if (explicitIndex && explicitIndex !== path && nodeByPath.has(explicitIndex)) {
      rawParent.set(path, explicitIndex)
    } else {
      const pathAnc = projectAncestorsOf(path, typeByPath)[0]
      rawParent.set(path, pathAnc && pathAnc !== path && nodeByPath.has(pathAnc) ? pathAnc : undefined)
    }
  }

  // 2. Break any multi-hop cycles (e.g. A -> B -> A) deterministically so every project remains reachable.
  const state = new Map<string, 1 | 2>() // 1 = visiting, 2 = done
  for (const start of [...nodeByPath.keys()].sort((a, b) => NATURAL(a, b))) {
    if (state.get(start) === 2) continue
    const chain: string[] = []
    let cur: string | undefined = start
    while (cur !== undefined && state.get(cur) !== 2) {
      if (state.get(cur) === 1) {
        // Cycle detected: detach the edge entering `cur` from the previous node in the walk.
        const breaker = chain[chain.length - 1]
        if (breaker !== undefined) rawParent.set(breaker, undefined)
        break
      }
      state.set(cur, 1)
      chain.push(cur)
      cur = rawParent.get(cur)
    }
    for (const p of chain) state.set(p, 2)
  }

  // 3. Enforce MAX_PROJECT_NESTING (0 = L1, 1 = L2, 2 = L3): clamp L4+ under the L2 ancestor so tree depth never exceeds MAX_PROJECT_NESTING.
  const maxDepth = MAX_PROJECT_NESTING - 1
  const roots: ProjectTreeNode<T>[] = []
  for (const [path, node] of nodeByPath) {
    const ancestorsTopDown: string[] = []
    let p = rawParent.get(path)
    while (p !== undefined && ancestorsTopDown.length <= nodeByPath.size) {
      ancestorsTopDown.unshift(p)
      p = rawParent.get(p)
    }
    if (ancestorsTopDown.length === 0) {
      node.depth = 0
      delete node.parentPath
      roots.push(node)
    } else {
      const clampedDepth = Math.min(ancestorsTopDown.length, maxDepth)
      const effectiveParent = ancestorsTopDown[clampedDepth - 1]!
      node.depth = clampedDepth
      node.parentPath = effectiveParent
      nodeByPath.get(effectiveParent)!.subprojects.push(node)
    }
  }

  // Attach non-project descendants to their nearest project owner
  for (const d of docs) {
    if (d.type === 'project') continue
    const owner = projectAncestorsOf(d.path, typeByPath)[0]
    if (owner && nodeByPath.has(owner)) nodeByPath.get(owner)!.subdocs.push(d)
  }

  const cmpNode = (a: ProjectTreeNode<T>, b: ProjectTreeNode<T>) => {
    const sr = projectStatusRank(a.doc.status) - projectStatusRank(b.doc.status)
    if (sr !== 0) return sr
    const ao = a.doc.order, bo = b.doc.order
    if ((ao === undefined) !== (bo === undefined)) return ao === undefined ? 1 : -1
    if (ao !== undefined && bo !== undefined && ao !== bo) return ao - bo
    return NATURAL(a.doc.path, b.doc.path)
  }
  const sortTree = (list: ProjectTreeNode<T>[]) => {
    list.sort(cmpNode)
    for (const n of list) {
      n.subdocs.sort((a, b) => NATURAL(a.path, b.path))
      sortTree(n.subprojects)
    }
  }
  sortTree(roots)
  return roots
}

/** Count descendant sub-projects under `node` (optionally excluding closed ones). */
export function countSubtreeProjects<T extends { path: string; type: string; status?: string; order?: number; parent?: string }>(
  node: ProjectTreeNode<T>,
  opts: { activeOnly?: boolean } = {},
): number {
  let n = 0
  for (const sub of node.subprojects) {
    if (!opts.activeOnly || !isClosedProjectStatus(sub.doc.status)) n++
    n += countSubtreeProjects(sub, opts)
  }
  return n
}

/** Latest `updatedAt` ISO/timestamp string across a project and all its sub-projects & sub-docs. */
export function latestSubtreeUpdatedAt<T extends { path: string; type: string; status?: string; order?: number; parent?: string }>(
  node: ProjectTreeNode<T>,
  getUpdatedAt: (doc: T) => string | undefined,
): string {
  let latest = getUpdatedAt(node.doc) ?? ''
  for (const sd of node.subdocs) {
    const u = getUpdatedAt(sd) ?? ''
    if (u > latest) latest = u
  }
  for (const sub of node.subprojects) {
    const u = latestSubtreeUpdatedAt(sub, getUpdatedAt)
    if (u > latest) latest = u
  }
  return latest
}
