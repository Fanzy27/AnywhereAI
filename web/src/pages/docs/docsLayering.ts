/**
 * E1 Logical Layering & Non-Silent Search helpers for the Docs page.
 *
 * Delegates document audience & display-tier classification directly to `@anywhereai/docs`
 * (`packages/docs/src/docSchemas.ts`) so frontend and backend share a single source of truth:
 *   - `main`:         Human-facing entity/temporal docs (`audience !== 'agent'`), including `calendar`.
 *   - `ai_memory`:    Dedicated entry for `memory.md` (with `vault-atlas` collapsed by default on render).
 *   - `project_log`:  `projects/<slug>/log` folded out of the main sidebar tree and rendered collapsed at
 *                     the bottom of the owning project page.
 *   - `agent_system`: Default-collapsed 「Agent 与系统」 section containing `bots/...`, `handoffs/...`,
 *                     `system/...`, `project-config`, todo-detail notes (`inbox/task-details/...`,
 *                     `projects/<slug>/tasks/...`), and any doc with frontmatter `audience: agent`.
 *
 * Pure, React-free, DOM-free so unit tests can import directly.
 */
import type { DocNode } from '../../data/types'
import {
  classifyDocDisplayTier as classifySchemaDisplayTier,
  isAgentSystemPath,
  parseDocAudience,
  resolveDocAudience as resolveSchemaAudience,
  type DocAudience,
  type DocDisplayTier,
} from '../../../../packages/docs/src/docSchemas.ts'
import { projectDirOf } from '../../lib/docTree'

export { isAgentSystemPath, parseDocAudience, type DocAudience, type DocDisplayTier }

const AGENT_SYSTEM_ROOT_ORDER: readonly string[] = ['bots', 'handoffs', 'system']
const CORE_MAIN_ROOTS = new Set(['inbox', 'journal', 'calendar', 'projects', 'people'])
const PROJECT_LOG_PATH_RE = /^projects\/.+\/log$/i
const PROJECT_CONFIG_PATH_RE = /^projects\/.+\/config$/i

function normPath(raw: string): string {
  return raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '')
}

/** True when a folder path itself belongs exclusively to 「Agent 与系统」. */
export function isAgentSystemFolderPath(path: string): boolean {
  const n = normPath(path).toLowerCase()
  if (isAgentSystemPath(n)) return true
  if (n === 'literature/_items' || n.startsWith('literature/_items/')) return true
  if (n === 'inbox/task-details' || n.startsWith('inbox/task-details/')) return true
  if (/\/task-details(?:\/|$)/.test(n)) return true
  if (/^projects\/.+\/tasks(?:\/|$)/.test(n)) return true
  return false
}

/** True when a document is a project log (`projects/<slug>/log` or `type: project-log`). */
export function isProjectLogDoc(path: string, type?: string): boolean {
  if (type === 'project-log') return true
  return PROJECT_LOG_PATH_RE.test(normPath(path))
}

/** True when a document is a project config (`projects/<slug>/config` or `type: project-config`). */
export function isProjectConfigDoc(path: string, type?: string): boolean {
  if (type === 'project-config') return true
  return PROJECT_CONFIG_PATH_RE.test(normPath(path))
}

/** Resolve the effective audience (`'human' | 'agent'`) of a Vault document via `@anywhereai/docs`. */
export function resolveDocAudience(input: {
  path: string
  type?: string
  body?: string
  zone?: DocNode['zone']
}): DocAudience {
  if (input.zone === 'system') return 'agent'
  return resolveSchemaAudience(input.path, input.type, input.body)
}

/** Classify a document into its E1 display tier via `@anywhereai/docs`. */
export function classifyDocDisplayTier(input: {
  path: string
  type?: string
  body?: string
  zone?: DocNode['zone']
  audience?: DocAudience
  displayTier?: DocDisplayTier
}): DocDisplayTier {
  if (input.zone === 'system') return 'agent_system'
  // When the document body is NOT cached locally (e.g. remote search hit), trust server-provided
  // `displayTier` / `audience` hints; when `body` IS present locally, classify from the live body.
  if (input.body === undefined && input.displayTier === 'agent_system') return 'agent_system'
  return classifySchemaDisplayTier({
    path: input.path,
    type: input.type,
    body: input.body,
    ...(input.body === undefined && input.audience ? { audience: input.audience } : {}),
  })
}

function countLeafDocs(nodes: readonly DocNode[]): number {
  let total = 0
  for (const n of nodes) {
    if (n.type === 'folder') total += countLeafDocs(n.children ?? [])
    else total += 1
  }
  return total
}

export interface PartitionedSidebar {
  mainTreeNodes: DocNode[]
  memoryNode: DocNode | null
  agentSystemTreeNodes: DocNode[]
  agentSystemDocCount: number
}

/**
 * Partition the real-filesystem Docs sidebar tree into:
 *   1. `mainTreeNodes` — human main space (`calendar` INCLUDED, `project-log` folded out, `agent_system` excluded)
 *   2. `memoryNode` — dedicated `memory.md` entry
 *   3. `agentSystemTreeNodes` — deep default-collapsed 「Agent 与系统」 tree
 */
export function partitionSidebarTrees(
  nodes: readonly DocNode[],
  bodyOfPath: (path: string) => string | undefined,
): PartitionedSidebar {
  let memoryNode: DocNode | null = null

  const filterMain = (list: readonly DocNode[]): DocNode[] => {
    const out: DocNode[] = []
    for (const n of list) {
      if (n.zone === 'sealed') continue
      if (n.type !== 'folder') {
        const tier = classifyDocDisplayTier({ path: n.path, type: n.type, body: bodyOfPath(n.path), zone: n.zone })
        if (tier === 'ai_memory') {
          if (!memoryNode) memoryNode = n
          continue
        }
        if (tier === 'main') out.push(n)
        continue
      }
      if (isAgentSystemFolderPath(n.path)) continue
      const origKids = (n.children ?? []).filter((c) => c.zone !== 'sealed')
      const nextKids = filterMain(origKids)
      // Hide folders whose entire contents were demoted to agent_system / project_log (keeps empty user folders & core roots)
      if (origKids.length > 0 && nextKids.length === 0 && !CORE_MAIN_ROOTS.has(n.path)) {
        continue
      }
      out.push({ ...n, children: nextKids })
    }
    return out
  }

  const filterAgentSystem = (list: readonly DocNode[]): DocNode[] => {
    const out: DocNode[] = []
    for (const n of list) {
      if (n.zone === 'sealed') continue
      if (n.type !== 'folder') {
        const tier = classifyDocDisplayTier({ path: n.path, type: n.type, body: bodyOfPath(n.path), zone: n.zone })
        if (tier === 'agent_system') out.push(n)
        continue
      }
      const origKids = (n.children ?? []).filter((c) => c.zone !== 'sealed')
      const nextKids = filterAgentSystem(origKids)
      if (nextKids.length > 0 || (isAgentSystemFolderPath(n.path) && origKids.length === 0)) {
        out.push({ ...n, children: nextKids })
      }
    }
    return out
  }

  const mainTreeNodes = filterMain(nodes)
  const agentSystemTreeNodes = filterAgentSystem(nodes)
  agentSystemTreeNodes.sort((a, b) => {
    const ai = AGENT_SYSTEM_ROOT_ORDER.indexOf(a.path)
    const bi = AGENT_SYSTEM_ROOT_ORDER.indexOf(b.path)
    if (ai !== bi) return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi)
    return a.path.localeCompare(b.path)
  })

  return {
    mainTreeNodes,
    memoryNode,
    agentSystemTreeNodes,
    agentSystemDocCount: countLeafDocs(agentSystemTreeNodes),
  }
}

/**
 * Given a project document path (e.g. `projects/alpha` or `projects/alpha/index`), return the path of
 * its companion `log` document (`projects/alpha/log`) when it exists in `docPaths`.
 */
export function findProjectLogPath(
  projectDocPath: string,
  projectDocType: string | undefined,
  docPaths: ReadonlySet<string>,
): string | null {
  const n = normPath(projectDocPath)
  if (!n.startsWith('projects/')) return null
  if (isProjectLogDoc(n, projectDocType) || isProjectConfigDoc(n, projectDocType)) return null
  const isProjectRoot = projectDocType === 'project' || /^projects\/[^/]+(?:\/index)?$/i.test(n)
  if (!isProjectRoot) return null
  const dir = projectDirOf(n)
  if (!dir) return null
  const candidate = `${dir}/log`
  return docPaths.has(candidate) ? candidate : null
}

export interface RemoteSearchHitMeta {
  audience?: DocAudience
  type?: string
  displayTier?: DocDisplayTier
}

/**
 * Extract optional `audience`, `type`/`docType`, and `displayTier` metadata fields returned on
 * raw `/api/v1/docs-search` hit objects so uncached remote hits are classified accurately even
 * when their full bodies are not loaded in client memory.
 */
export function extractSearchHitMeta(raw: unknown): Map<string, RemoteSearchHitMeta> {
  const map = new Map<string, RemoteSearchHitMeta>()
  if (!raw || typeof raw !== 'object') return map
  const hits = (raw as { hits?: unknown }).hits
  if (!Array.isArray(hits)) return map
  for (const item of hits) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const path = typeof rec.path === 'string' ? rec.path : ''
    if (!path) continue
    const rawAudience = rec.audience
    const audience: DocAudience | undefined = rawAudience === 'human' || rawAudience === 'agent' ? rawAudience : undefined
    const rawType = typeof rec.type === 'string' && rec.type.trim()
      ? rec.type.trim()
      : (typeof rec.docType === 'string' && rec.docType.trim()
          ? rec.docType.trim()
          : (typeof rec.doc_type === 'string' && rec.doc_type.trim() ? rec.doc_type.trim() : undefined))
    const rawTier = rec.displayTier ?? rec.display_tier
    const displayTier: DocDisplayTier | undefined =
      rawTier === 'main' || rawTier === 'ai_memory' || rawTier === 'project_log' || rawTier === 'agent_system'
        ? rawTier
        : undefined
    if (audience || rawType || displayTier) {
      map.set(path, {
        ...(audience ? { audience } : {}),
        ...(rawType ? { type: rawType } : {}),
        ...(displayTier ? { displayTier } : {}),
      })
    }
  }
  return map
}

/**
 * Merge remote search hits with local matches:
 * - Filters out hidden directory guide files (`AGENTS.md`) via `isGuide`.
 * - Preserves ranked remote hits first, then appends any local-only hits not already present
 *   (e.g. unsaved local edits or docs missed beyond remote limit).
 */
export function mergeSearchHits<T extends { path: string }>(
  remoteHits: readonly T[],
  localHits: readonly T[],
  isGuide?: (path: string) => boolean,
): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const h of remoteHits) {
    if (isGuide?.(h.path)) continue
    if (seen.has(h.path)) continue
    seen.add(h.path)
    out.push(h)
  }
  for (const h of localHits) {
    if (isGuide?.(h.path)) continue
    if (seen.has(h.path)) continue
    seen.add(h.path)
    out.push(h)
  }
  return out
}

/**
 * Split search hits into human-space hits (shown by default) and hidden 「Agent 与系统 / 待办详情」 hits
 * (never silently dropped: surfaced via the reveal footer banner).
 */
export function partitionSearchHits<T extends {
  path: string
  type: string
  zone?: DocNode['zone']
  audience?: DocAudience
  displayTier?: DocDisplayTier
}>(
  hits: readonly T[],
  bodyOfPath: (path: string) => string | undefined,
): { humanHits: T[]; hiddenHits: T[] } {
  const humanHits: T[] = []
  const hiddenHits: T[] = []
  for (const h of hits) {
    const tier = classifyDocDisplayTier({
      path: h.path,
      type: h.type,
      body: bodyOfPath(h.path),
      zone: h.zone,
      audience: h.audience,
      displayTier: h.displayTier,
    })
    if (tier === 'agent_system') hiddenHits.push(h)
    else humanHits.push(h)
  }
  return { humanHits, hiddenHits }
}
