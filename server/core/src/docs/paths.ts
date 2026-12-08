/** Core (built-in) document paths and the agent write policy for them. custom-modules.md §1.3, architecture.md §9 #1. */
import { botDirSegment, isGuidePath, parseShardPath, JOURNAL_DIR } from '@anywhereai/docs'

export const CORE_ROOTS: readonly string[] = ['inbox', 'journal', 'calendar', 'projects', 'people', 'system']
export const ROOT_GUIDE = 'AGENTS.md'

export const isSealedPath = (path: string): boolean => {
  const lower = path.toLowerCase()
  return lower === 'sealed' || lower.startsWith('sealed/')
}

export const isOrgDocPath = (path: string): boolean => {
  const lower = path.toLowerCase()
  return lower === 'bots/org' || lower === 'bots/org.md'
}

export const isProjectConfigPath = (path: string): boolean => {
  const lower = path.toLowerCase()
  return lower.startsWith('projects/') && (lower.endsWith('/config') || lower.endsWith('/config.md'))
}

export function isBotOwnPath(path: string, agentId: string | undefined): boolean {
  if (!agentId || agentId.trim() === '') return false
  const seg = botDirSegment(agentId).toLowerCase()
  const lower = path.toLowerCase()
  const prefix = `bots/${seg}/`
  return lower.startsWith(prefix) && !isGuidePath(path) && !lower.endsWith('/agents') && !lower.endsWith('/agents.md')
}

export type DocWriterRole = 'human' | 'system' | 'chief' | 'project_bot' | 'custom_bot' | 'reporter' | 'monitor' | 'device_agent'

export interface DocWriter {
  role: DocWriterRole
  agentId?: string | undefined
  projectDocPath?: string | undefined
  projectDocDir?: string | undefined
  projectConfigDocPath?: string | undefined
  allowedPrefixes?: readonly string[] | undefined
}

export interface WriterScopeIssue {
  code: 'E_CORE_LOCKED' | 'E_AGENT_ACCESS'
  lock?: string
  expected: string
  fix: string
}

function matchesPrefix(lowerPath: string, prefix: string): boolean {
  const clean = prefix.trim().replace(/^\/+|\/+$/g, '').toLowerCase()
  if (!clean) return false
  return lowerPath === clean || lowerPath.startsWith(clean + '/')
}

/**
 * Enforce org-file protection (`bots/org` is Chief + Human only) and per-bot document write scopes.
 * Returns `undefined` when the writer is allowed to modify `path`, or a structured policy denial.
 */
export function checkWriterPathPolicy(path: string, writer: DocWriter): WriterScopeIssue | undefined {
  if (writer.role === 'human' || writer.role === 'system') return undefined
  const lower = path.toLowerCase()

  if (isOrgDocPath(path)) {
    if (writer.role === 'chief') return undefined
    return {
      code: 'E_CORE_LOCKED',
      lock: 'org',
      expected: 'bots/org organization hierarchy is writable only by Chief or the user',
      fix: 'ask Chief or the user to update bots/org.md',
    }
  }

  if (writer.role === 'chief') return undefined

  if (writer.role === 'monitor') {
    return {
      code: 'E_AGENT_ACCESS',
      expected: 'monitor bot is strictly read-only and cannot write Vault documents directly',
      fix: 'submit proposed edits via candidate_write instead of direct document writes',
    }
  }

  if (writer.allowedPrefixes?.some((pref) => matchesPrefix(lower, pref))) {
    return undefined
  }

  if (writer.role === 'reporter') {
    if (lower.startsWith('journal/') || isBotOwnPath(path, writer.agentId)) return undefined
    return {
      code: 'E_AGENT_ACCESS',
      expected: 'reporter bot may only write periodic reports under journal/ and its own memory/profile under bots/<self>/',
      fix: 'write periodic reports under journal/ or update only your own bot memory/profile',
    }
  }

  if (writer.role === 'project_bot') {
    if (isBotOwnPath(path, writer.agentId)) return undefined
    if (writer.projectConfigDocPath && lower === writer.projectConfigDocPath.toLowerCase()) return undefined
    if (writer.projectDocPath && lower === writer.projectDocPath.toLowerCase()) return undefined
    if (writer.projectDocDir && matchesPrefix(lower, writer.projectDocDir)) return undefined
    return {
      code: 'E_AGENT_ACCESS',
      expected: `project bot may only write documents inside its bound project scope (${writer.projectDocDir ?? writer.projectConfigDocPath ?? 'project'}) and its own bots/<self>/ folder`,
      fix: 'write only within your bound project documentation directory or your own bot memory/profile',
    }
  }

  if (writer.role === 'custom_bot') {
    if (isBotOwnPath(path, writer.agentId)) return undefined
    return {
      code: 'E_AGENT_ACCESS',
      expected: 'custom subordinate bot may only write documents within its own bots/<self>/ scope',
      fix: 'write only inside your own bots/<self>/ directory or ask Chief / the user to edit shared documents',
    }
  }

  // device_agent (paired device CLI session or unattributed vault-files / vault-replica disk sync):
  // never allowed to mutate bots/ hierarchy/profiles/memories or projects/*/config.
  if (lower === 'bots' || lower.startsWith('bots/')) {
    return {
      code: 'E_CORE_LOCKED',
      lock: 'bots',
      expected: 'bots/ documents are writable only by Chief, the owning bot, or the user',
      fix: 'edit bots/ documents through the owning bot session, Chief, or an authenticated user client',
    }
  }
  if (isProjectConfigPath(path)) {
    return {
      code: 'E_CORE_LOCKED',
      lock: 'project_config',
      expected: 'project config documents are writable only by the owning project bot, Chief, or the user',
      fix: 'edit project configuration through the project settings UI or the owning project bot',
    }
  }
  return undefined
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
  const lower = path.toLowerCase()
  const base = (path.split('/').pop() ?? '').toLowerCase()
  if (lower === 'bots/agents.md' || lower === 'bots/agents') return 'guide'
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
