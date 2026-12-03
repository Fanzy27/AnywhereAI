// "All files": every document path of the vault, not only what the navigation lists (spec custom-modules.md §3.5, safety net of docOrder in lib/mdIndex.ts).
// Pure functions over the tree + the paths that have a body. No React.
import type { DocNode, Lang } from './types.ts'
import { isMounted, topDir, type NavView } from './navDoc.ts'
import { extractHtmlTitle, isHtmlDocPath } from './htmlDoc.ts'
import { hash36 } from './mdCore.ts'

const flat = (nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => [n, ...(n.children ? flat(n.children) : [])])
const nodeIdFor = (prefix: string, path: string): string => {
  const slug = path.replace(/[^\w]+/g, '_')
  return /^[\w/]+$/.test(path) ? `${prefix}${slug}` : `${prefix}${slug}_${hash36(path)}`
}

/** Return only the inner YAML frontmatter lines (between opening `---` on line 0 and closing `---`), or empty string. */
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

/** Normalise a path coming from outside (Finder, git, sync): no extension `.md` (keeps `.html`/`.htm`), no leading `./` or `/`. null = ignored (hidden, temp, unsupported). */
export function normalizeExternalPath(p: string): string | null {
  const s = p.replace(/\\/g, '/').replace(/^\.?\//, '')
  const parts = s.split('/').filter(Boolean)
  if (!parts.length || parts.some((x) => x.startsWith('.') || x === 'node_modules')) return null
  const last = parts[parts.length - 1]
  if (/\.tmp$/i.test(last) || last.startsWith('~$')) return null
  if (/\.md$/i.test(last)) {
    parts[parts.length - 1] = last.replace(/\.md$/i, '')
    return parts.join('/')
  }
  if (/\.html?$/i.test(last)) {
    return parts.join('/')
  }
  return null
}

const titleOf = (path: string, body: string | undefined) =>
  isHtmlDocPath(path) ? extractHtmlTitle(body, path) : (body?.match(/^#\s+(.+?)\s*$/m)?.[1] ?? path.split('/').pop()!)
const typeOf = (path: string, body: string | undefined) =>
  isHtmlDocPath(path) ? 'html' : (frontmatterSlice(body).match(/^type:\s*([\w-]+)/m)?.[1] ?? 'note')
const zoneOf = (path: string, body: string | undefined): DocNode['zone'] => {
  const lp = path.toLowerCase()
  if (lp === 'sealed' || lp.startsWith('sealed/')) return 'sealed'
  if (lp === 'system' || lp.startsWith('system/')) return 'system'
  const fmZone = frontmatterSlice(body).match(/^zone:\s*(open|personal|system|sealed)\b/m)?.[1]
  if (fmZone === 'sealed' || fmZone === 'personal' || fmZone === 'system' || fmZone === 'open') return fmZone
  return 'open'
}

/**
 * Bodies that have no tree node (user notes, docs created by agents or by an external scan) get a node; missing folders are created.
 * Returns `docs` itself when nothing is missing.
 */
export function withBodyNodes(docs: DocNode[], bodyPaths: readonly string[], bodyOf: (path: string) => string | undefined, lang: Lang): DocNode[] {
  const have = new Set(flat(docs).map((n) => n.path))
  const want = [...new Set(bodyPaths)].filter((p) => !have.has(p)).sort()
  if (!want.length) return docs
  let tree = docs
  const insert = (nodes: DocNode[], node: DocNode, parent: string): DocNode[] => {
    if (!parent) return [...nodes, node]
    if (nodes.some((n) => n.path === parent)) return nodes.map((n) => n.path === parent ? { ...n, children: [...(n.children ?? []), node] } : n)
    return nodes.map((n) => n.children && parent.startsWith(n.path + '/') ? { ...n, children: insert(n.children, node, parent) } : n)
  }
  const folderName = (path: string) => path.split('/').pop()!
  const addFolder = (path: string) => {
    if (have.has(path)) return
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    if (parent) addFolder(parent)
    tree = insert(tree, { id: nodeIdFor('d_ext_', path), title: folderName(path), path, type: 'folder', zone: zoneOf(path, undefined) }, parent); have.add(path)
  }
  for (const p of want) {
    const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''
    if (parent) addFolder(parent)
    const body = bodyOf(p)
    tree = insert(tree, { id: nodeIdFor('d_ext_', p), title: titleOf(p, body), path: p, type: typeOf(p, body), zone: zoneOf(p, body), by: 'human' }, parent); have.add(p)
  }
  void lang
  return tree
}

/**
 * Ensure every real folder path (including empty directories synced from Core/Vault) has a node in the tree.
 * If an owner document already occupies `path`, it is preserved as a document-container node (never overwritten by a pure folder).
 */
export function withFolderNodes(docs: DocNode[], folderPaths: readonly string[]): DocNode[] {
  if (!folderPaths.length) return docs
  const have = new Set(flat(docs).map((n) => n.path))
  const want = [...new Set(folderPaths)].filter((p) => p && !have.has(p)).sort()
  if (!want.length) return docs
  let tree = docs
  const insert = (nodes: DocNode[], node: DocNode, parent: string): DocNode[] => {
    if (!parent) return [...nodes, node]
    if (nodes.some((n) => n.path === parent)) return nodes.map((n) => n.path === parent ? { ...n, children: [...(n.children ?? []), node] } : n)
    return nodes.map((n) => n.children && parent.startsWith(n.path + '/') ? { ...n, children: insert(n.children, node, parent) } : n)
  }
  const addFolder = (path: string) => {
    if (have.has(path)) return
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    if (parent) addFolder(parent)
    const name = path.split('/').pop()!
    tree = insert(tree, { id: nodeIdFor('d_dir_', path), title: name, path, type: 'folder', zone: zoneOf(path, undefined), children: [] }, parent)
    have.add(path)
  }
  for (const p of want) addFolder(p)
  return tree
}

export interface FileRow { path: string; name: string; depth: number; isDir: boolean; title?: string; type?: string; top: string; mounted: boolean }

/** Every directory and document path as a sorted tree-order list (directories first inside a directory is NOT applied: plain path order, like a file manager). */
export function allFileRows(docs: DocNode[], view: NavView): FileRow[] {
  const rows = new Map<string, FileRow>()
  const add = (path: string, isDir: boolean, title?: string, type?: string) => {
    const parts = path.split('/')
    rows.set(path, { path, name: parts[parts.length - 1], depth: parts.length - 1, isDir, title, type, top: parts[0], mounted: isMounted(view, path) })
  }
  const walk = (nodes: DocNode[]) => {
    for (const n of nodes) {
      if (n.zone === 'sealed') continue
      add(n.path, n.type === 'folder', n.title, n.type)
      const parts = n.path.split('/')
      for (let i = 1; i < parts.length; i++) { const d = parts.slice(0, i).join('/'); if (!rows.has(d)) add(d, true) }
      if (n.children) walk(n.children)
    }
  }
  walk(docs)
  // a node with children (a document that owns a folder) is a document, not a directory; plain folders stay directories
  return [...rows.values()].sort((a, b) => a.path.localeCompare(b.path))
}

export const unmountedTopDirs = (rows: FileRow[]) => [...new Set(rows.filter((r) => r.isDir && r.depth === 0 && !r.mounted).map((r) => r.path))]
export { topDir }
