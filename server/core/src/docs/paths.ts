/** Core (built-in) document paths and the agent write policy for them. custom-modules.md §1.3, architecture.md §9 #1. */
import { isGuidePath, parseShardPath, JOURNAL_DIR } from '@anywhereai/docs'

export const CORE_ROOTS: readonly string[] = ['inbox', 'journal', 'calendar', 'projects', 'people', 'system']
export const ROOT_GUIDE = 'AGENTS.md'

export const isSealedPath = (path: string): boolean => {
  const lower = path.toLowerCase()
  return lower === 'sealed' || lower.startsWith('sealed/')
}

export const coreRootOf = (path: string): string | undefined => {
  const lower = path.toLowerCase()
  if (lower === 'agents.md' || lower === 'agents') return ROOT_GUIDE
  const first = lower.split('/')[0] ?? ''
  return CORE_ROOTS.includes(first) ? first : undefined
}
export const isCorePath = (path: string): boolean => coreRootOf(path) !== undefined

/**
 * Core-dir policy for agents: STRUCTURE is locked, CONTENT is writable.
 *  - `system`: everything under `system/` is read-only for agents (changes go through the system session / the user, with approval for home + nav)
 *  - `guide` : any `AGENTS.md` inside a core directory (and the vault root one) is read-only for agents; bare `AGENTS` or wrong-case `agents.md`
 *              that would collide with `AGENTS.md` on disk are also locked
 * Everything else inside a core dir may be created / modified by agents; they still cannot delete (E_AGENT_DELETE), cannot change a document's
 * `type`, and `journal/` paths must be sharded (see `shardIssueOf`). undefined = not locked.
 */
export type CoreLock = 'system' | 'guide'
export function agentLockOf(path: string): CoreLock | undefined {
  const root = coreRootOf(path)
  const base = (path.split('/').pop() ?? '').toLowerCase()
  if (root === undefined) {
    if (base === 'agents' || (base === 'agents.md' && !isGuidePath(path))) return 'guide'
    return undefined
  }
  if (root === 'system') return 'system'
  if (isGuidePath(path) || base === 'agents.md' || base === 'agents') return 'guide'
  return undefined
}

export interface ShardProblem { expected: string; kind: string; legacy: boolean }
/**
 * Core `journal/` is sharded by code (custom-modules.md §6): daily `journal/YYYY/MM/YYYY-MM-DD`, week `journal/YYYY/YYYY-Www`, month `journal/YYYY/YYYY-MM`.
 * Returns the problem of an agent write to `path`, or undefined when the path is fine / not a journal date path. The legacy flat path
 * (`journal/2026-11-18`) is accepted for reads and redirects only, never for a new write. `AGENTS.md` / `_module.md` are not date documents.
 */
export function shardIssueOf(path: string): ShardProblem | undefined {
  if (!path.startsWith(JOURNAL_DIR + '/')) return undefined
  const base = path.split('/').pop() ?? ''
  if (base === 'AGENTS.md' || base === '_module.md') return undefined
  const info = parseShardPath(path)
  if (info === null) return /^\d{4}/.test(base) ? { expected: 'journal/YYYY/MM/YYYY-MM-DD | journal/YYYY/YYYY-Www | journal/YYYY/YYYY-MM', kind: 'invalid', legacy: false } : undefined   // date-looking but not a real date / week
  if (info.ok) return undefined
  return { expected: info.expected, kind: info.kind, legacy: info.legacy === true }
}
