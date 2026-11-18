// Shapes the Docs tree (spec platform/docs/custom-modules.md §5 + §6.3). Pure, node-runnable; no React.
//   - `x.md` owns `x/`: a sibling whose path starts with `x/` is nested under `x`
//   - children sorted: frontmatter `order` ascending, then natural name order; sharded dirs: newest first
//   - sharded dirs (journal, ledger, or listed in `shardDirs`) get virtual year → month group nodes (`virtual: true`, id `v:<path>`)
//   - folders get the optional `guide` / `module` / `landing` fields; paths deeper than MAX_SEGMENTS fold into one virtual "more" node
// Input is never mutated. Top-level order is left to the caller (system/nav).
import type { DocNode, Lang } from '../data/types.ts'

export const MAX_SEGMENTS = 8          // §5.2: path segments incl. the file name
export const MAX_OWNER_DEPTH = 4       // §5.2: a.md → a/b.md → a/b/c.md … (owner nesting)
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
  // 1. owners adopt their same-named directory's content when both sit side by side
  const owners = nodes.filter((n) => n.type !== 'folder')
  const adopt = (n: DocNode) => owners.filter((x) => x !== n && n.path.startsWith(x.path + '/')).sort((a, b) => a.path.length - b.path.length)[0]   // shallowest owner takes the whole subtree; the recursion re-adopts deeper levels
  const mine = new Map<DocNode, DocNode[]>()
  const top: DocNode[] = []
  for (const n of nodes) { const own = adopt(n); if (own) mine.set(own, [...(mine.get(own) ?? []), n]); else top.push(n) }
  // 2. recurse, derive folder fields
  let out = top.map((n) => {
    const kids = [...(n.children ?? []), ...(mine.get(n) ?? [])]
    const next: DocNode = { ...n }
    if (kids.length) next.children = shape(kids, n, lang, o)
    if (n.type === 'folder') {
      const names = new Map((next.children ?? []).map((c) => [nameOf(c.path), c.path]))
      if (names.has('AGENTS.md')) next.guide = names.get('AGENTS.md')
      if (names.has('_module.md')) next.module = names.get('_module.md')
      if (names.has('index') && !nodes.some((x) => x.path === n.path && x.type !== 'folder')) next.landing = names.get('index')
    }
    const ord = n.order ?? o.orderOf?.(n.path)
    if (ord !== undefined) next.order = ord
    return next
  })
  // 3. sharded dir → year/month groups
  if (parent && parent.type === 'folder' && o.shardDirs.includes(parent.path)) out = groupShards(parent, out, lang)
  // 4. depth fold
  const deep = out.filter((n) => segs(n.path) > MAX_SEGMENTS)
  if (deep.length) out = [...out.filter((n) => !deep.includes(n)), { id: 'v:more:' + (parent?.path ?? ''), title: lang === 'zh' ? '…更深层' : '… deeper', path: (parent?.path ?? '') + '/…', type: 'folder', zone: parent?.zone ?? 'open', virtual: true, children: deep }]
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
