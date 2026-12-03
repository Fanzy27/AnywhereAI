/**
 * Pure helpers for `TodoDetailSheet`: built-in worker bot exclusion and link normalization.
 * Zero React dependencies so unit tests exercise the exact runtime logic directly.
 */
import type { Agent, DocNode } from '../../data/types'
import { isBuiltinWorkerBot } from '../chat/botUi'

/** Agents selectable as a todo's assignee: CLIs, device bots, and custom user server-bots (never built-in Monitor/Briefing workers). */
export function filterEligibleTodoAgents<T extends Pick<Agent, 'id' | 'deviceId' | 'kind' | 'name'>>(
  agents: readonly T[],
  monitorAgentId?: string | null,
): T[] {
  return agents.filter(
    (a) => (a.kind === 'cli' || a.kind === 'server-bot' || a.kind === 'device-bot') && !isBuiltinWorkerBot(a, monitorAgentId),
  )
}

/** Normalize a raw user link draft (strip `[[...]]`, resolve exact path or case-insensitive doc title to vault path). */
export function resolveTodoLink(
  raw: string,
  files: readonly Pick<DocNode, 'path' | 'title'>[],
): string | null {
  const v = raw.trim().replace(/^\[\[|\]\]$/g, '').trim()
  if (!v) return null
  const hit = files.find((f) => f.path === v) ?? files.find((f) => f.title.toLowerCase() === v.toLowerCase())
  return hit?.path ?? v
}

/** Merge an unsubmitted `linkDraft` into `links` using the exact same normalization & deduplication as `addLink`. */
export function mergeTodoLinks(
  links: readonly string[],
  linkDraft: string,
  files: readonly Pick<DocNode, 'path' | 'title'>[],
): string[] {
  const resolved = resolveTodoLink(linkDraft, files)
  if (!resolved || links.includes(resolved)) return [...links]
  return [...links, resolved]
}
