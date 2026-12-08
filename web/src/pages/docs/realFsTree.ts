/**
 * Strict 1:1 real-filesystem tree builder for the Docs sidebar.
 *
 * Unlike legacy owner-adoption (`x.md` swallows `x/`), this guarantees:
 *   - Every document (`type !== 'folder'`) is strictly a leaf node (`children: undefined`).
 *   - Every real directory (explicit folder or ancestor of any nested file/folder) is a true
 *     `type: 'folder'` node (`id: 'fsdir:' + path`), even when a document shares the exact same path
 *     (e.g. `projects/AnywhereAI/` folder and `projects/AnywhereAI.md` document coexist side by side).
 *   - Folders sort before documents (matching Finder / Obsidian / VS Code); sharded dirs (`journal`,
 *     `ledger`) retain newest-first Year -> Month grouping.
 */
import type { DocNode, Lang } from '../../data/types'
import { DEFAULT_SHARD_DIRS, MAX_SEGMENTS } from '../../lib/docTree'
import { extractHtmlTitle, isHtmlDocPath } from './docMedia'

export interface RealFsTreeOpts {
  orderOf?: (path: string) => number | undefined
  shardDirs?: readonly string[]
}

const NATURAL = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
const segs = (path: string) => path.split('/').length
const isGuideName = (n: string) => n === 'AGENTS.md' || n === '_module.md'
const isYear = (s: string) => /^\d{4}$/.test(s)
const isMonth = (s: string) => /^(0[1-9]|1[0-2])$/.test(s)
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function frontmatterSlice(body: string | undefined): string {
  if (!body) return ''
  const norm = body.replace(/\r\n?/g, '\n')
  if (!norm.startsWith('---\n') && norm !== '---') return ''
  const lines = norm.split('\n')
  if (lines[0]?.trim() !== '---') return ''
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === '---') return lines.slice(1, i).join('\n')
  }
  return ''
}

function titleFromBody(path: string, body: string | undefined): string {
  return isHtmlDocPath(path)
    ? extractHtmlTitle(body, path)
    : (body?.match(/^#\s+(.+?)\s*$/m)?.[1] ?? nameOf(path))
}

function typeFromBody(path: string, body: string | undefined): string {
  return isHtmlDocPath(path)
    ? 'html'
    : (frontmatterSlice(body).match(/^type:\s*([\w-]+)/m)?.[1] ?? 'note')
}

function zoneFromPathAndBody(path: string, body: string | undefined): DocNode['zone'] {
  const lp = path.toLowerCase()
  if (lp === 'sealed' || lp.startsWith('sealed/')) return 'sealed'
  if (lp === 'system' || lp.startsWith('system/')) return 'system'
  const fmZone = frontmatterSlice(body).match(/^zone:\s*(open|personal|system|sealed)\b/m)?.[1]
  if (fmZone === 'sealed' || fmZone === 'personal' || fmZone === 'system' || fmZone === 'open') return fmZone
  return 'open'
}

interface Dated { year: string; month?: string; review: boolean }

function datedOf(dir: string, n: DocNode): Dated | null {
  const rest = n.path.slice(dir.length + 1).split('/')
  const base = rest[rest.length - 1] ?? ''
  if (isGuideName(base)) return null
  let m = /^(\d{4})-W\d{2}$/.exec(base)
  if (m) return { year: isYear(rest[0] ?? '') && rest.length > 1 ? rest[0]! : m[1]!, review: true }
  m = /^(\d{4})-(\d{2})$/.exec(base)
  if (m && isMonth(m[2]!)) return { year: isYear(rest[0] ?? '') && rest.length > 1 ? rest[0]! : m[1]!, review: true }
  if (rest.length >= 3 && isYear(rest[0] ?? '') && isMonth(rest[1] ?? '')) return { year: rest[0]!, month: rest[1]!, review: false }
  if (rest.length >= 2 && isYear(rest[0] ?? '')) {
    m = /^(\d{4})-(\d{2})-\d{2}/.exec(base)
    return m && m[1] === rest[0] ? { year: rest[0]!, month: m[2]!, review: false } : { year: rest[0]!, review: true }
  }
  m = /^(\d{4})-(\d{2})-\d{2}/.exec(base)
  return m ? { year: m[1]!, month: m[2]!, review: false } : null
}

function groupShards(dir: DocNode, kids: DocNode[], lang: Lang): DocNode[] {
  const leaves: DocNode[] = []
  const rest: DocNode[] = []
  const take = (n: DocNode, top: boolean) => {
    const rel = n.path.slice(dir.path.length + 1)
    if (n.type === 'folder' && /^(\d{4})(\/\d{2})?$/.test(rel)) {
      for (const c of n.children ?? []) take(c, false)
      return
    }
    if (top && !datedOf(dir.path, n)) rest.push(n)
    else if (datedOf(dir.path, n)) leaves.push(n)
    else rest.push(n)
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
  const group = (path: string, title: string, children: DocNode[]): DocNode => ({
    id: `v:${path}`,
    title,
    path,
    type: 'folder',
    zone: dir.zone,
    virtual: true,
    children,
  })
  const years = [...byYear.keys()]
    .sort((a, b) => NATURAL(b, a))
    .map((year) => {
      const y = byYear.get(year)!
      const months = [...y.months.keys()]
        .sort((a, b) => NATURAL(b, a))
        .map((mm) => group(`${dir.path}/${year}/${mm}`, lang === 'zh' ? `${+mm}月` : MONTHS_EN[+mm - 1]!, y.months.get(mm)!.sort(desc)))
      return group(`${dir.path}/${year}`, year, [...months, ...y.reviews.sort(desc)])
    })
  return [...rest, ...years]
}

export function buildRealFilesystemTree(
  baseDocs: readonly DocNode[],
  bodyPaths: readonly string[],
  folderPaths: readonly string[],
  bodyOf: (path: string) => string | undefined,
  lang: Lang,
  opts: RealFsTreeOpts = {},
): DocNode[] {
  const shardDirs = opts.shardDirs ?? DEFAULT_SHARD_DIRS

  const docMap = new Map<string, DocNode>()
  const folderMap = new Map<string, DocNode>()
  const rootOrder: string[] = []
  const seenRoot = new Set<string>()
  const noteRoot = (top: string) => {
    if (top && !seenRoot.has(top)) {
      seenRoot.add(top)
      rootOrder.push(top)
    }
  }

  const ensureFolder = (path: string, seed?: Partial<DocNode>) => {
    if (!path) return
    const parent = parentOf(path)
    if (parent) ensureFolder(parent)
    else noteRoot(path)
    const existing = folderMap.get(path)
    if (existing) {
      if (seed?.title && existing.title === nameOf(path) && seed.title !== nameOf(path)) existing.title = seed.title
      if (seed?.zone && existing.zone === 'open' && seed.zone !== 'open') existing.zone = seed.zone
      return
    }
    folderMap.set(path, {
      id: `fsdir:${path}`,
      title: seed?.title || nameOf(path),
      path,
      type: 'folder',
      zone: seed?.zone ?? zoneFromPathAndBody(path, undefined),
      children: [],
    })
  }

  // 1. Ingest existing tree nodes, stripping any legacy children off non-folder docs into real directories
  const walkBase = (nodes: readonly DocNode[]) => {
    for (const n of nodes) {
      if (!n.path) continue
      const top = n.path.split('/')[0] ?? ''
      noteRoot(top)
      if (n.type === 'folder') {
        if (!n.virtual) ensureFolder(n.path, { title: n.title, zone: n.zone })
      } else {
        const p = parentOf(n.path)
        if (p) ensureFolder(p)
        if (!docMap.has(n.path)) {
          const { children: _ignoredChildren, ...leaf } = n
          docMap.set(n.path, { ...leaf })
        }
      }
      if (n.children?.length) walkBase(n.children)
    }
  }
  walkBase(baseDocs)

  // 2. Ingest all bodyPaths as leaf documents (ensuring all ancestor folders exist as true directories)
  for (const rawPath of bodyPaths) {
    const p = rawPath.trim().replace(/^\/+|\/+$/g, '')
    if (!p) continue
    const top = p.split('/')[0] ?? ''
    noteRoot(top)
    const parent = parentOf(p)
    if (parent) ensureFolder(parent)
    if (!docMap.has(p)) {
      const body = bodyOf(p)
      docMap.set(p, {
        id: `fsdoc:${p}`,
        title: titleFromBody(p, body),
        path: p,
        type: typeFromBody(p, body),
        zone: zoneFromPathAndBody(p, body),
        by: 'human',
      })
    }
  }

  // 3. Ingest explicit folderPaths (including empty directories)
  for (const rawDir of folderPaths) {
    const d = rawDir.trim().replace(/^\/+|\/+$/g, '')
    if (!d) continue
    ensureFolder(d)
  }

  // 4. Attach order metadata to docs and assemble parent -> children lists
  const childrenByDir = new Map<string, DocNode[]>()
  const addChild = (dir: string, node: DocNode) => {
    let list = childrenByDir.get(dir)
    if (!list) { list = []; childrenByDir.set(dir, list) }
    list.push(node)
  }

  for (const folder of folderMap.values()) {
    addChild(parentOf(folder.path), folder)
  }
  for (const doc of docMap.values()) {
    const ord = doc.order ?? opts.orderOf?.(doc.path)
    const leaf: DocNode = ord !== undefined ? { ...doc, order: ord } : { ...doc }
    addChild(parentOf(doc.path), leaf)
  }

  // 5. Recursively finalize each folder: sharding, depth fold, decoration, real-FS sorting (folders first, then docs)
  const finalizeFolder = (folder: DocNode): DocNode => {
    const rawKids = childrenByDir.get(folder.path) ?? []
    let kids = rawKids.map((k) => (k.type === 'folder' ? finalizeFolder(k) : k))

    if (shardDirs.includes(folder.path)) {
      kids = groupShards(folder, kids, lang)
    }

    const deep = kids.filter((n) => segs(n.path) > MAX_SEGMENTS)
    if (deep.length) {
      const deepSet = new Set(deep)
      kids = [
        ...kids.filter((n) => !deepSet.has(n)),
        {
          id: `v:more:${folder.path}`,
          title: lang === 'zh' ? '…更深层' : '… deeper',
          path: `${folder.path}/…`,
          type: 'folder',
          zone: folder.zone,
          virtual: true,
          children: deep,
        },
      ]
    }

    const isShard = shardDirs.includes(folder.path)
    kids = [...kids].sort((a, b) => {
      const ga = isGuideName(nameOf(a.path)), gb = isGuideName(nameOf(b.path))
      if (ga !== gb) return ga ? -1 : 1
      if (a.virtual && b.virtual && /\/…$/.test(a.path) !== /\/…$/.test(b.path)) return /\/…$/.test(a.path) ? 1 : -1
      if (isShard) return NATURAL(nameOf(b.path), nameOf(a.path))
      // Real filesystem: folders first, then files
      const fa = a.type === 'folder', fb = b.type === 'folder'
      if (fa !== fb) return fa ? -1 : 1
      if (!fa && !fb) {
        if ((a.order === undefined) !== (b.order === undefined)) return a.order === undefined ? 1 : -1
        if (a.order !== undefined && b.order !== undefined && a.order !== b.order) return a.order - b.order
      }
      return NATURAL(nameOf(a.path), nameOf(b.path))
    })

    const next: DocNode = { ...folder, children: kids }
    const names = new Map(kids.filter((c) => c.type !== 'folder').map((c) => [nameOf(c.path), c.path]))
    if (names.has('AGENTS.md')) next.guide = names.get('AGENTS.md')
    if (names.has('_module.md')) next.module = names.get('_module.md')
    if (names.has('index')) next.landing = names.get('index')
    return next
  }

  // Preserve caller's top-level ordering (folders before same-name root files if both exist)
  const topNodes = childrenByDir.get('') ?? []
  const rootRank = new Map(rootOrder.map((p, i) => [p, i]))
  const finalized = topNodes.map((n) => (n.type === 'folder' ? finalizeFolder(n) : n))
  finalized.sort((a, b) => {
    const ra = rootRank.get(a.path) ?? Number.MAX_SAFE_INTEGER
    const rb = rootRank.get(b.path) ?? Number.MAX_SAFE_INTEGER
    if (ra !== rb) return ra - rb
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1
    if (a.type !== 'folder' && b.type !== 'folder') {
      if ((a.order === undefined) !== (b.order === undefined)) return a.order === undefined ? 1 : -1
      if (a.order !== undefined && b.order !== undefined && a.order !== b.order) return a.order - b.order
    }
    return NATURAL(a.path, b.path)
  })
  return finalized
}
