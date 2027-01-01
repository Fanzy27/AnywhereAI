/**
 * Kernel-level pure document path, wikilink, and validation primitives.
 * Shared across `lib/`, `features/`, and `pages/docs/` with zero reverse dependency on `pages/*`.
 */
import { fenceClose, fenceOpen } from '../../../packages/docs/src/mdCore.ts'
export { parseFrontmatter, validate } from '../../../packages/docs/src/validate.ts'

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
  let fence: { char: '`' | '~'; len: number } | null = null
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (fence !== null) {
      if (fenceClose(line, fence.len, fence.char)) fence = null
      continue
    }
    const fo = fenceOpen(line)
    if (fo) { fence = { char: fo.char, len: fo.len }; continue }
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
