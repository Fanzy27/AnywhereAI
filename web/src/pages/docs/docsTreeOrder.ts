/**
 * Pure helpers for Batch 4 Docs parity & drag-and-drop:
 * 1. Minimal-write sibling reorder (never rewrites untouched siblings' frontmatter; supports `.html` files via folder order index).
 * 2. Phone in-docs reading history stack (doc A -> wikilink doc B -> back pops to A -> back goes home).
 * 3. Markdown file export helper.
 */

export const DOCS_FOLDER_ORDER_KEY = 'aa.docs.folderOrder'

export type FolderOrderMap = Record<string, string[]>

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

export function loadFolderOrderMap(storage?: StorageLike | null): FolderOrderMap {
  const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!s) return {}
  try {
    const raw = s.getItem(DOCS_FOLDER_ORDER_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: FolderOrderMap = {}
    for (const [dir, list] of Object.entries(parsed)) {
      if (Array.isArray(list)) {
        const clean = list.filter((x): x is string => typeof x === 'string' && x.length > 0)
        if (clean.length > 0) out[dir] = clean
      }
    }
    return out
  } catch {
    return {}
  }
}

export function saveFolderOrderMap(map: FolderOrderMap, storage?: StorageLike | null): void {
  const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!s) return
  try {
    s.setItem(DOCS_FOLDER_ORDER_KEY, JSON.stringify(map))
  } catch { /* quota / private mode */ }
}

export interface SiblingOrderEntry {
  path: string
  isHtml: boolean
  frontmatterOrder?: number
}

export interface MinimalReorderResult {
  /** Complete ordered sibling paths for the folder's local order index (covers both .md and .html). */
  folderOrder: string[]
  /**
   * Optional single-document frontmatter `order:` update — writes AT MOST the single moved `.md` doc
   * so untouched siblings never suffer revision churn.
   */
  singleFrontmatterWrite: { path: string; order: number } | null
}

/**
 * Computes a clean folder order index plus at most one frontmatter `order:` write for the moved Markdown doc.
 * Untouched siblings are NEVER rewritten.
 */
export function computeMinimalSiblingOrder(
  ordered: readonly SiblingOrderEntry[],
  movedPath: string,
): MinimalReorderResult {
  const folderOrder = ordered.map((e) => e.path)
  const idx = ordered.findIndex((e) => e.path === movedPath)
  if (idx < 0) return { folderOrder, singleFrontmatterWrite: null }
  const moved = ordered[idx]!
  if (moved.isHtml) {
    // HTML docs do not carry YAML frontmatter; ordering is persisted via folderOrder index.
    return { folderOrder, singleFrontmatterWrite: null }
  }

  // Find nearest Markdown neighbors that already carry a frontmatter `order`
  let prevOrder: number | undefined
  for (let i = idx - 1; i >= 0; i--) {
    if (!ordered[i]!.isHtml && ordered[i]!.frontmatterOrder !== undefined) {
      prevOrder = ordered[i]!.frontmatterOrder
      break
    }
  }
  let nextOrder: number | undefined
  for (let i = idx + 1; i < ordered.length; i++) {
    if (!ordered[i]!.isHtml && ordered[i]!.frontmatterOrder !== undefined) {
      nextOrder = ordered[i]!.frontmatterOrder
      break
    }
  }

  let nextVal: number | null = null
  if (prevOrder !== undefined && nextOrder !== undefined) {
    if (nextOrder - prevOrder >= 2) {
      nextVal = Math.floor((prevOrder + nextOrder) / 2)
    }
  } else if (prevOrder !== undefined) {
    nextVal = prevOrder + 10
  } else if (nextOrder !== undefined) {
    nextVal = nextOrder - 10
  } else {
    // Neither neighbor has frontmatter `order`; assign a clean positional order ONLY to the moved file
    // if moving to the very top, otherwise keep frontmatter clean and let folderOrder handle it.
    if (idx === 0) nextVal = 5
  }

  if (nextVal !== null && moved.frontmatterOrder !== nextVal) {
    return { folderOrder, singleFrontmatterWrite: { path: moved.path, order: nextVal } }
  }
  return { folderOrder, singleFrontmatterWrite: null }
}

/** Resolve effective numeric sort order from folderOrder index first, falling back to frontmatter order. */
export function resolveEffectiveDocOrder(
  path: string,
  folderOrderMap: FolderOrderMap,
  frontmatterOrderOf: (path: string) => number | undefined,
): number | undefined {
  const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
  const custom = folderOrderMap[parent]
  if (custom) {
    const idx = custom.indexOf(path)
    if (idx >= 0) return idx * 10
  }
  return frontmatterOrderOf(path)
}

/* ---------- Mobile in-docs reading history stack ---------- */

export function pushPhoneDocStack(
  stack: readonly string[],
  prevPath: string | undefined,
  nextPath: string,
  maxDepth = 30,
): string[] {
  if (!prevPath || prevPath === nextPath) return [...stack]
  const next = [...stack, prevPath]
  return next.length > maxDepth ? next.slice(next.length - maxDepth) : next
}

export function popPhoneDocStack(
  stack: readonly string[],
): { target: string | null; rest: string[] } {
  if (stack.length === 0) return { target: null, rest: [] }
  const target = stack[stack.length - 1]!
  return { target, rest: stack.slice(0, -1) }
}

/* ---------- Markdown export ---------- */

export function exportMarkdownFilename(path: string, title?: string): string {
  const raw = (title?.trim() || (path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path) || 'document')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
  if (/\.md$/i.test(raw)) return raw
  return `${raw}.md`
}

export function downloadMarkdownFile(filename: string, content: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') return false
  try {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    return true
  } catch {
    return false
  }
}
