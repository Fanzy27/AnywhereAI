import type { SlashCommandDecl } from '../../lib/api/protocol'
import { EFFORTS, PERMISSIONS } from '../../lib/agentAdapter'
import { SKILLS } from '../../lib/skills'

export interface SlashInvocation {
  command: string
  args: string
  hasArgs: boolean
}

/**
 * Parse a leading slash command (`/cmd` or `/cmd args`).
 * Only matches genuine command tokens (`[A-Za-z0-9][A-Za-z0-9_:-]*`, optionally `:`-namespaced)
 * so Unix filesystem paths (`/data_train/train/...`, `/etc/hosts`, `/tmp/`, `/README.md`, `//comment`)
 * are treated as normal messages rather than slash commands.
 */
export function parseSlashInvocation(text: string): SlashInvocation | null {
  const v = text.trim()
  if (!v.startsWith('/')) return null
  const m = /^\/([A-Za-z0-9][A-Za-z0-9_:-]*)(?:$|[\t\r\n ]([\s\S]*))$/.exec(v)
  if (!m) return null
  const command = m[1]!
  const tail = m[2]
  return {
    command,
    args: (tail ?? '').trim(),
    hasArgs: tail !== undefined,
  }
}

/** Return the first non-empty list so an empty `[]` does not short-circuit fallback sources (e.g. agent-level commands). */
export function pickNonEmptyList<T>(...lists: ReadonlyArray<readonly T[] | null | undefined>): readonly T[] {
  for (const list of lists) {
    if (Array.isArray(list) && list.length > 0) return list
  }
  return []
}

/** True when `argumentHint` contains a required `<arg>` outside optional `[...]` brackets. */
export function commandRequiresArgs(hint?: string): boolean {
  if (!hint) return false
  const stripped = hint.replace(/\[[^\]]*\]/g, '').trim()
  return /<[^>]+>/.test(stripped)
}

export type SlashActionKind =
  | 'plan'
  | 'compact'
  | 'stop'
  | 'new'
  | 'skill'
  | 'docs_skill'
  | 'runtime'
  | 'demo_model'
  | 'demo_effort'
  | 'demo_perm'

export type SlashBadgeKind =
  | 'agent'
  | 'skill'
  | 'project'
  | 'plugin'
  | 'custom'
  | 'platform'
  | 'docs_skill'

export interface SlashEntryDesc {
  key: string
  labelKey: string
  label?: string
  hint?: string
  isSkill?: boolean
  requiresArg?: boolean
  badgeKind?: SlashBadgeKind
  actionKind: SlashActionKind
  payload?: string
  commandDecl?: SlashCommandDecl
}

function badgeKindOf(cmd: SlashCommandDecl): SlashBadgeKind {
  if (cmd.scope === 'plugin') return 'plugin'
  if (cmd.scope === 'project') return 'project'
  if (cmd.source === 'skill') return 'skill'
  if (cmd.source === 'custom') return 'custom'
  if (cmd.source === 'platform') return 'platform'
  return 'agent'
}

function normalizeSlashToken(raw: string): string {
  return raw.replace(/^\/+/, '').trim().toLowerCase()
}

/** Find a declared slash command matching a typed command name or any alias (tolerating optional leading `/`). */
export function findMatchingSlashCommand(
  commands: readonly SlashCommandDecl[] | undefined,
  commandName: string,
): SlashCommandDecl | undefined {
  const lower = normalizeSlashToken(commandName)
  if (!lower || !commands?.length) return undefined
  return commands.find(
    (c) =>
      normalizeSlashToken(c.name) === lower ||
      c.aliases?.some((a) => normalizeSlashToken(a) === lower),
  )
}

/** True when a command or matched alias resolves to `/compact` (with or without explicit `modeAction`). */
export function isCompactSlashCommand(
  commandName: string,
  matched?: Pick<SlashCommandDecl, 'name' | 'modeAction'>,
): boolean {
  const lower = normalizeSlashToken(commandName)
  const matchedName = matched ? normalizeSlashToken(matched.name) : ''
  return lower === 'compact' || matchedName === 'compact' || matched?.modeAction === 'compact'
}

/** Resolve Tab completion for a slash menu entry: always completes into the input rather than executing immediately. */
export function resolveSlashTabCompletion(
  entry: Pick<SlashEntryDesc, 'key' | 'isSkill' | 'hint' | 'requiresArg'>,
): { text: string; execute: boolean } {
  const needsSpace = Boolean(entry.isSkill || entry.hint || entry.requiresArg)
  return { text: needsSpace ? `/${entry.key} ` : `/${entry.key}`, execute: false }
}

function matchRank(entry: SlashEntryDesc, q: string): number {
  const key = entry.key.toLowerCase()
  if (key === q) return 0
  if (key.startsWith(q)) return 1
  const aliases = entry.commandDecl?.aliases?.map(normalizeSlashToken) ?? []
  if (aliases.some((a) => a === q || a.startsWith(q))) return 2
  return -1
}

export function buildSlashEntries(opts: {
  text: string
  runtime: boolean
  cli: boolean
  commands?: readonly SlashCommandDecl[]
  includeDocsSkills?: boolean
  lang: string
  allowCompact: boolean
  allowNew: boolean
  showPlanToggle: boolean
  engineModels: readonly { id: string }[]
  engineEfforts: boolean
}): SlashEntryDesc[] {
  if (!opts.text.startsWith('/')) return []
  if (opts.runtime && /\s/.test(opts.text)) return []
  const q = opts.text.slice(1).toLowerCase()
  const all: SlashEntryDesc[] = []
  const seen = new Set<string>()
  const push = (entry: SlashEntryDesc) => {
    const k = entry.key.toLowerCase()
    if (!k || seen.has(k)) return
    seen.add(k)
    all.push(entry)
  }

  if (opts.runtime) {
    for (const cmd of opts.commands ?? []) {
      const name = cmd.name.replace(/^\/+/, '').trim()
      if (!name) continue
      const lower = name.toLowerCase()
      const isCompact = lower === 'compact' || cmd.modeAction === 'compact'
      if (isCompact && !opts.allowCompact) continue
      const badgeKind = badgeKindOf(cmd)
      const requiresArg = commandRequiresArgs(cmd.argumentHint)
      if (cmd.source === 'skill') {
        push({
          key: name,
          labelKey: '',
          label: cmd.description || name,
          ...(cmd.argumentHint ? { hint: cmd.argumentHint } : {}),
          isSkill: true,
          badgeKind,
          actionKind: 'skill',
          commandDecl: cmd,
        })
      } else if (lower === 'plan' || cmd.modeAction === 'plan') {
        push({
          key: name,
          labelKey: cmd.description ? '' : 'cx.cmd.plan',
          ...(cmd.description ? { label: cmd.description } : {}),
          ...(cmd.argumentHint ? { hint: cmd.argumentHint } : {}),
          badgeKind,
          actionKind: 'plan',
          commandDecl: cmd,
        })
      } else if (isCompact) {
        push({
          key: name,
          labelKey: cmd.description ? '' : 'cx.cmd.compact',
          ...(cmd.description ? { label: cmd.description } : {}),
          ...(cmd.argumentHint ? { hint: cmd.argumentHint } : {}),
          badgeKind,
          actionKind: 'compact',
          commandDecl: cmd,
        })
      } else {
        push({
          key: name,
          labelKey: '',
          label: cmd.description || name,
          ...(cmd.argumentHint ? { hint: cmd.argumentHint } : {}),
          ...(requiresArg ? { requiresArg: true } : {}),
          badgeKind,
          actionKind: 'runtime',
          commandDecl: cmd,
        })
      }
    }
    if (opts.showPlanToggle) push({ key: 'plan', labelKey: 'cx.cmd.plan', badgeKind: 'platform', actionKind: 'plan' })
    if (opts.allowCompact) push({ key: 'compact', labelKey: 'cx.cmd.compact', badgeKind: 'platform', actionKind: 'compact' })
    push({ key: 'stop', labelKey: 'cx.cmd.stop', badgeKind: 'platform', actionKind: 'stop' })
    if (opts.allowNew) push({ key: 'new', labelKey: 'cx.cmd.new', badgeKind: 'platform', actionKind: 'new' })
    if (opts.includeDocsSkills) {
      for (const sk of SKILLS) {
        push({
          key: sk.id,
          labelKey: '',
          label: sk.label[opts.lang as 'zh' | 'en'] ?? sk.label.en,
          isSkill: true,
          badgeKind: 'docs_skill',
          actionKind: 'docs_skill',
        })
      }
    }
  } else {
    push({ key: 'plan', labelKey: 'cx.cmd.plan', badgeKind: 'platform', actionKind: 'plan' })
    if (opts.allowCompact) push({ key: 'compact', labelKey: 'cx.cmd.compact', badgeKind: 'platform', actionKind: 'compact' })
    push({ key: 'stop', labelKey: 'cx.cmd.stop', badgeKind: 'platform', actionKind: 'stop' })
    if (opts.allowNew) push({ key: 'new', labelKey: 'cx.cmd.new', badgeKind: 'platform', actionKind: 'new' })
    for (const sk of SKILLS) {
      push({
        key: sk.id,
        labelKey: '',
        label: sk.label[opts.lang as 'zh' | 'en'] ?? sk.label.en,
        isSkill: true,
        badgeKind: 'docs_skill',
        actionKind: 'docs_skill',
      })
    }
    for (const m of opts.engineModels) {
      push({ key: `model ${m.id}`, labelKey: 'cx.cmd.model', badgeKind: 'platform', actionKind: 'demo_model', payload: m.id })
    }
    if (opts.engineEfforts) {
      for (const x of EFFORTS) {
        push({ key: `effort ${x}`, labelKey: 'cx.cmd.effort', badgeKind: 'platform', actionKind: 'demo_effort', payload: x })
      }
    }
    if (opts.cli) {
      for (const x of PERMISSIONS) {
        push({ key: `permission ${x}`, labelKey: 'cx.cmd.permission', badgeKind: 'platform', actionKind: 'demo_perm', payload: x })
      }
    }
  }

  if (!q) return all
  return all
    .map((entry, idx) => ({ entry, idx, rank: matchRank(entry, q) }))
    .filter((item) => item.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((item) => item.entry)
}
