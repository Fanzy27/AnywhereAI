import type { SlashCommandDecl } from '../../lib/api/protocol'
import { EFFORTS, PERMISSIONS } from '../../lib/agentAdapter'
import { SKILLS } from '../../lib/skills'

export interface SlashInvocation {
  command: string
  args: string
  hasArgs: boolean
}

export function parseSlashInvocation(text: string): SlashInvocation | null {
  const v = text.trim()
  if (!v.startsWith('/')) return null
  const m = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(v)
  if (!m) return null
  const command = m[1]!.trim()
  if (!command) return null
  return {
    command,
    args: (m[2] ?? '').trim(),
    hasArgs: /\s/.test(v),
  }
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

export interface SlashEntryDesc {
  key: string
  labelKey: string
  label?: string
  hint?: string
  isSkill?: boolean
  actionKind: SlashActionKind
  payload?: string
  commandDecl?: SlashCommandDecl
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
      if (cmd.source === 'skill') {
        push({
          key: name,
          labelKey: '',
          label: cmd.description || name,
          ...(cmd.argumentHint ? { hint: cmd.argumentHint } : {}),
          isSkill: true,
          actionKind: 'skill',
          commandDecl: cmd,
        })
      } else if (lower === 'plan' || cmd.modeAction === 'plan') {
        push({
          key: name,
          labelKey: cmd.description ? '' : 'cx.cmd.plan',
          ...(cmd.description ? { label: cmd.description } : {}),
          ...(cmd.argumentHint ? { hint: cmd.argumentHint } : {}),
          actionKind: 'plan',
          commandDecl: cmd,
        })
      } else if (isCompact) {
        push({
          key: name,
          labelKey: cmd.description ? '' : 'cx.cmd.compact',
          ...(cmd.description ? { label: cmd.description } : {}),
          ...(cmd.argumentHint ? { hint: cmd.argumentHint } : {}),
          actionKind: 'compact',
          commandDecl: cmd,
        })
      } else {
        push({
          key: name,
          labelKey: '',
          label: cmd.description || name,
          ...(cmd.argumentHint ? { hint: cmd.argumentHint } : {}),
          actionKind: 'runtime',
          commandDecl: cmd,
        })
      }
    }
    if (opts.showPlanToggle) push({ key: 'plan', labelKey: 'cx.cmd.plan', actionKind: 'plan' })
    if (opts.allowCompact) push({ key: 'compact', labelKey: 'cx.cmd.compact', actionKind: 'compact' })
    push({ key: 'stop', labelKey: 'cx.cmd.stop', actionKind: 'stop' })
    if (opts.allowNew) push({ key: 'new', labelKey: 'cx.cmd.new', actionKind: 'new' })
    if (opts.includeDocsSkills) {
      for (const sk of SKILLS) {
        push({
          key: sk.id,
          labelKey: '',
          label: sk.label[opts.lang as 'zh' | 'en'] ?? sk.label.en,
          isSkill: true,
          actionKind: 'docs_skill',
        })
      }
    }
  } else {
    push({ key: 'plan', labelKey: 'cx.cmd.plan', actionKind: 'plan' })
    if (opts.allowCompact) push({ key: 'compact', labelKey: 'cx.cmd.compact', actionKind: 'compact' })
    push({ key: 'stop', labelKey: 'cx.cmd.stop', actionKind: 'stop' })
    if (opts.allowNew) push({ key: 'new', labelKey: 'cx.cmd.new', actionKind: 'new' })
    for (const sk of SKILLS) {
      push({
        key: sk.id,
        labelKey: '',
        label: sk.label[opts.lang as 'zh' | 'en'] ?? sk.label.en,
        isSkill: true,
        actionKind: 'docs_skill',
      })
    }
    for (const m of opts.engineModels) {
      push({ key: `model ${m.id}`, labelKey: 'cx.cmd.model', actionKind: 'demo_model', payload: m.id })
    }
    if (opts.engineEfforts) {
      for (const x of EFFORTS) {
        push({ key: `effort ${x}`, labelKey: 'cx.cmd.effort', actionKind: 'demo_effort', payload: x })
      }
    }
    if (opts.cli) {
      for (const x of PERMISSIONS) {
        push({ key: `permission ${x}`, labelKey: 'cx.cmd.permission', actionKind: 'demo_perm', payload: x })
      }
    }
  }

  return all.filter((c) => c.key.toLowerCase().startsWith(q))
}
