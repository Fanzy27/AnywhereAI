/**
 * Frontend-only user documents/folders for the docs tree.
 *
 * The vault itself is server-owned, but the owner can create notes/folders from the UI before any backend write exists:
 * they live in localStorage (`aa.docs.user.v1`) and are merged into the tree at render time (path + title + body).
 * Nothing here talks to the hub.
 */
import type { DocNode } from '../../data/types'
import { isFenceClose, parseFenceOpen } from './liveEdit'

export interface LocalDoc {
  path: string
  title: string
  /** `DocNode.type`; `folder` = a directory row that only groups children. */
  type: string
  parent?: string
  body: string
  createdAt: string
}

const KEY = 'aa.docs.user.v1'

export function loadLocalDocs(): LocalDoc[] {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) || '[]') as unknown
    if (!Array.isArray(value)) return []
    return value.filter((x): x is LocalDoc => {
      const r = x as Partial<LocalDoc> | null
      return !!r && typeof r.path === 'string' && r.path !== '' && typeof r.title === 'string' && typeof r.type === 'string' && typeof r.body === 'string'
    })
  } catch { return [] }
}

export function saveLocalDocs(docs: LocalDoc[]): void {
  try { localStorage.setItem(KEY, JSON.stringify(docs)) } catch { /* storage blocked: the session still shows them */ }
}

/** Readable UTF-8 path segment from a title (preserves Chinese/Unicode, strips filesystem-unsafe chars). */
export function readableSegment(title: string, fallback = 'untitled'): string {
  const clean = title
    .trim()
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|#^\[\]]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
  return clean && clean !== '.' && clean !== '..' ? clean : fallback
}

/** Unique in-place path under `parent` using readable UTF-8 naming (`未命名`, `未命名-2`, …). */
export function uniqueDocPath(parent: string, title: string, taken: ReadonlySet<string>, fallback = 'untitled'): string {
  const prefix = parent.trim().replace(/^\/+|\/+$/g, '')
  const seg = readableSegment(title, fallback)
  const base = prefix ? `${prefix}/${seg}` : seg
  if (!taken.has(base)) return base
  for (let i = 2; i < 1_000; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`
  return `${base}-${Date.now().toString(36)}`
}

/** Rewrite `[[old]]`, `[[old|alias]]`, `[[old#sec]]`, `![[old#sec]]` outside fenced code blocks (demo-mode mirror of server/core move.ts). */
export function rewriteWikilinks(body: string, rewrites: ReadonlyMap<string, string>): string {
  if (rewrites.size === 0 || !body.includes('[[')) return body
  const lines = body.split('\n')
  let fence: { ch: '`' | '~'; len: number } | null = null
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (fence !== null) {
      if (isFenceClose(line, fence.ch, fence.len)) fence = null
      continue
    }
    const fo = parseFenceOpen(line)
    if (fo) { fence = { ch: fo.ch, len: fo.len }; continue }
    if (!line.includes('[[')) continue
    const next = line.replace(/(!?\[\[)([^\]#|]+?)((?:#[^\]|]*)?)((?:\|[^\]]*)?)(\]\])/g, (full, open: string, rawTarget: string, sec: string, alias: string, close: string) => {
      const mapped = rewrites.get(rawTarget.trim())
      if (!mapped) return full
      changed = true
      return `${open}${mapped}${sec}${alias}${close}`
    })
    if (next !== line) lines[i] = next
  }
  return changed ? lines.join('\n') : body
}

/** ASCII path segment from a title; CJK and punctuation fall back to a timestamp. */
export function pathSegment(title: string): string {
  const slug = title.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return slug !== '' ? slug : Date.now().toString(36)
}

/** A path that does not collide with existing docs (server tree + local docs). */
export function newDocPath(parent: string | undefined, title: string, taken: ReadonlySet<string>): string {
  const base = `${parent ? parent.replace(/\/+$/, '') + '/' : ''}${pathSegment(title) || 'note'}`
  if (!taken.has(base)) return base
  for (let i = 2; i < 1_000; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`
  return `${base}-${Date.now().toString(36)}`
}

const cloneNode = (n: DocNode): DocNode => ({ ...n, ...(n.children ? { children: n.children.map(cloneNode) } : {}) })

const findNode = (nodes: DocNode[], path: string): DocNode | undefined => {
  for (const n of nodes) {
    if (n.path === path) return n
    const hit = n.children ? findNode(n.children, path) : undefined
    if (hit) return hit
  }
  return undefined
}

/**
 * Merge local documents/folders into the server tree (returns a new tree; the input is never mutated).
 * A local doc whose parent folder is missing gets a virtual folder at that path so the tree stays consistent.
 */
export function mergeLocalDocs(nodes: DocNode[], locals: LocalDoc[]): { nodes: DocNode[]; bodies: Record<string, string> } {
  if (locals.length === 0) return { nodes, bodies: {} }
  const root = nodes.map(cloneNode)
  const bodies: Record<string, string> = {}
  const sorted = [...locals].sort((a, b) => a.path.localeCompare(b.path))
  for (const local of sorted) {
    if (local.type !== 'folder') bodies[local.path] = local.body
    const node: DocNode = {
      id: `user:${local.path}`,
      title: local.title,
      path: local.path,
      type: local.type === 'folder' ? 'folder' : local.type,
      zone: 'open',
      ...(local.createdAt ? { updatedAt: local.createdAt, by: 'human' as const } : {}),
      ...(local.type === 'folder' ? { children: existingChildren(local.path, locals) } : {}),
    }
    const parent = local.parent
    if (!parent) { if (!findNode(root, local.path)) root.push(node); continue }
    let parentNode = findNode(root, parent)
    if (!parentNode) {
      parentNode = { id: `user:${parent}`, title: parent.split('/').pop() ?? parent, path: parent, type: 'folder', zone: 'open', children: [] }
      root.push(parentNode)
    }
    if (parentNode.type !== 'folder') parentNode.type = 'folder'
    parentNode.children ??= []
    if (!parentNode.children.some((c) => c.path === local.path)) parentNode.children.push(node)
  }
  return { nodes: root, bodies }
}

/** Placeholder children for a local folder are filled by the loop itself; a folder row must own no leaf nodes yet. */
const existingChildren = (path: string, locals: LocalDoc[]): DocNode[] | undefined => {
  const kids = locals.filter((d) => d.parent === path)
  return kids.length ? [] : undefined
}
