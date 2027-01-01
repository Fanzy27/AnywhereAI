/**
 * Claude Code slash command & skill discovery and normalization.
 * Supports SDK (`initializationResult().commands` / `supportedCommands()`), `system/init` (`slash_commands` / `skills`),
 * local filesystem (`.claude/commands`, `.claude/skills`), and remote SSH filesystem discovery.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, posix, relative } from 'node:path'
import type { AgentModeDecl, CommandScope, CommandSource, SlashCommandDecl } from '@anywhereai/protocol'
import { shellQuote } from '../remote/ssh-transport.ts'
import type { RemoteSpawnTransport } from './types.ts'

export const CLAUDE_MODES: readonly AgentModeDecl[] = [
  { id: 'default', label: 'Default', description: 'Standard interactive permission prompts' },
  { id: 'acceptEdits', label: 'Accept Edits', description: 'Auto-approve file edits in workspace' },
  { id: 'plan', label: 'Plan Mode', description: 'Read-only planning without modifying files or running edits' },
  { id: 'bypassPermissions', label: 'Bypass Permissions', description: 'Auto-approve tool calls (except questions/plan exit)' },
]

export const CLAUDE_BUILTIN_COMMANDS: readonly SlashCommandDecl[] = [
  { name: 'plan', description: 'Enter or toggle plan mode (read-only planning)', argumentHint: '[on|off|<task>]', source: 'native', scope: 'builtin', modeAction: 'plan' },
  { name: 'compact', description: 'Compact conversation history to free context window', argumentHint: '[focus instructions]', source: 'native', scope: 'builtin', modeAction: 'compact' },
  { name: 'clear', description: 'Clear conversation history and start fresh', source: 'native', scope: 'builtin' },
  { name: 'review', description: 'Review uncommitted changes or a pull request', argumentHint: '[PR or instructions]', source: 'native', scope: 'builtin', aliases: ['code-review'], modeAction: 'review' },
  { name: 'model', description: 'Switch the active Claude model', argumentHint: '<model>', source: 'native', scope: 'builtin' },
  { name: 'effort', description: 'Set reasoning effort level', argumentHint: '<low|medium|high|xhigh|max>', source: 'native', scope: 'builtin' },
  { name: 'context', description: 'Inspect current context window usage', source: 'native', scope: 'builtin' },
  { name: 'usage', description: 'Show session token usage and cost', source: 'native', scope: 'builtin', aliases: ['cost', 'stats'] },
  { name: 'init', description: 'Initialize CLAUDE.md for this repository', source: 'native', scope: 'builtin' },
  { name: 'doctor', description: 'Check Claude Code installation health', source: 'native', scope: 'builtin' },
  { name: 'mcp', description: 'Inspect configured MCP servers', source: 'native', scope: 'builtin' },
  { name: 'rename', description: 'Rename the current session', argumentHint: '<title>', source: 'native', scope: 'builtin' },
  { name: 'security-review', description: 'Run a security review of pending changes', source: 'native', scope: 'builtin' },
]

const BUILTIN_MODE_ACTIONS = new Map<string, string>([
  ['plan', 'plan'],
  ['compact', 'compact'],
  ['review', 'review'],
  ['code-review', 'review'],
])

const BUILTIN_NAMES = new Set(CLAUDE_BUILTIN_COMMANDS.map((c) => c.name))

export interface ParsedFrontmatterCommand {
  name: string
  description: string
  argumentHint?: string | undefined
  aliases?: string[] | undefined
}

function unquoteYaml(val: string): string {
  const s = val.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim()
  }
  return s
}

export function parseClaudeCommandFrontmatter(markdown: string, fallbackName: string): ParsedFrontmatterCommand | null {
  const cleanFallback = fallbackName.trim().replace(/^\/+/, '').slice(0, 120)
  if (!cleanFallback) return null
  let name = cleanFallback
  let description = ''
  let argumentHint: string | undefined
  let aliases: string[] | undefined
  let body = markdown

  const fmMatch = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/.exec(markdown)
  if (fmMatch) {
    const rawFm = fmMatch[1] ?? ''
    body = markdown.slice(fmMatch[0].length)
    for (const line of rawFm.split(/\r?\n/)) {
      const idx = line.indexOf(':')
      if (idx <= 0) continue
      const key = line.slice(0, idx).trim().toLowerCase()
      const val = line.slice(idx + 1).trim()
      if (!val) continue
      if (key === 'user-invocable' || key === 'userinvocable' || key === 'user_invocable') {
        if (unquoteYaml(val).toLowerCase() === 'false') return null
      } else if (key === 'name') {
        const parsed = unquoteYaml(val).replace(/^\/+/, '').slice(0, 120)
        if (parsed) name = parsed
      } else if (key === 'description') {
        description = unquoteYaml(val).slice(0, 2_000)
      } else if (key === 'argument-hint' || key === 'argumenthint' || key === 'argument_hint') {
        const hint = unquoteYaml(val).slice(0, 500)
        if (hint) argumentHint = hint
      } else if (key === 'aliases') {
        const cleaned = unquoteYaml(val).replace(/^\[|\]$/g, '')
        const list = cleaned
          .split(',')
          .map((x) => unquoteYaml(x).replace(/^\/+/, '').slice(0, 120))
          .filter((x) => x !== '' && x !== name)
        if (list.length > 0) aliases = list.slice(0, 20)
      }
    }
  }

  if (!description) {
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l !== '' && !l.startsWith('#') && !l.startsWith('<!--'))
    if (firstLine) description = firstLine.slice(0, 200)
  }

  return {
    name,
    description,
    ...(argumentHint ? { argumentHint } : {}),
    ...(aliases ? { aliases } : {}),
  }
}

function readBoundedPrefix(filePath: string, maxBytes = 16_384): string {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return ''
    const raw = readFileSync(filePath, 'utf8')
    return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw
  } catch {
    return ''
  }
}

function walkLocalCommands(dir: string, scope: CommandScope, out: SlashCommandDecl[], limit: number): void {
  if (!existsSync(dir)) return
  const visited = new Set<string>()
  try { visited.add(realpathSync(dir)) } catch { return }
  const stack: string[] = [dir]
  while (stack.length > 0 && out.length < limit) {
    const cur = stack.pop()!
    let entries
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (out.length >= limit) break
      const full = join(cur, ent.name)
      let st
      try {
        st = ent.isSymbolicLink() ? statSync(full) : undefined
      } catch {
        continue
      }
      const isDir = st ? st.isDirectory() : ent.isDirectory()
      const isFile = st ? st.isFile() : ent.isFile()
      if (isDir) {
        try {
          const real = realpathSync(full)
          if (visited.has(real)) continue
          visited.add(real)
        } catch {
          continue
        }
        stack.push(full)
      } else if (isFile && ent.name.endsWith('.md')) {
        const rel = relative(dir, full).replace(/\\/g, '/').replace(/\.md$/i, '')
        const fallbackName = rel.split('/').filter(Boolean).join(':')
        const parsed = parseClaudeCommandFrontmatter(readBoundedPrefix(full), fallbackName)
        if (!parsed) continue
        out.push({
          name: parsed.name,
          description: parsed.description,
          ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
          ...(parsed.aliases ? { aliases: parsed.aliases } : {}),
          source: 'custom',
          scope,
        })
      }
    }
  }
}

function walkLocalSkills(dir: string, scope: CommandScope, out: SlashCommandDecl[], limit: number): void {
  if (!existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    if (out.length >= limit) break
    const entryPath = join(dir, ent.name)
    let isDir = ent.isDirectory()
    if (!isDir && ent.isSymbolicLink()) {
      try { isDir = statSync(entryPath).isDirectory() } catch { isDir = false }
    }
    if (!isDir) continue
    const skillFile = join(entryPath, 'SKILL.md')
    if (!existsSync(skillFile)) continue
    const parsed = parseClaudeCommandFrontmatter(readBoundedPrefix(skillFile), ent.name)
    if (!parsed) continue
    out.push({
      name: parsed.name,
      description: parsed.description,
      ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
      ...(parsed.aliases ? { aliases: parsed.aliases } : {}),
      source: 'skill',
      scope,
    })
  }
}

export async function discoverClaudeFilesystemCommands(opts: {
  claudeConfigDir?: string | undefined
  sharedSkillsDir?: string | undefined
  cwd?: string | undefined
  remote?: RemoteSpawnTransport | undefined
  env?: Record<string, string> | undefined
}): Promise<SlashCommandDecl[]> {
  const maxFiles = 200
  const envSharedSkillsDir =
    opts.sharedSkillsDir ??
    opts.env?.['AA_SKILLS_DIR']?.trim() ??
    (opts.env?.['AA_HOME']?.trim() ? join(opts.env['AA_HOME'].trim(), 'skills') : undefined)
  if (opts.remote) {
    const qCwd = opts.cwd ? shellQuote(opts.cwd) : ''
    const qCfg = opts.claudeConfigDir ? shellQuote(opts.claudeConfigDir) : '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"'
    const qShared = envSharedSkillsDir ? shellQuote(envSharedSkillsDir) : '"${AA_SKILLS_DIR:-${AA_HOME:-$HOME/.anywhereai}/skills}"'
    const script = [
      `cfg=${qCfg}`,
      `shared=${qShared}`,
      `emit_cmds() { d="$1"; sc="$2"; [ -d "$d" ] || return 0; find "$d" -type f -name '*.md' 2>/dev/null | head -n ${String(maxFiles)} | while IFS= read -r f; do rel="\${f#"$d"/}"; printf '__AA_FILE__\\tcustom\\t%s\\t%s\\n' "$sc" "$rel"; head -c 4096 "$f" 2>/dev/null; printf '\\n__AA_END__\\n'; done; }`,
      `emit_skills() { d="$1"; sc="$2"; [ -d "$d" ] || return 0; find "$d" -maxdepth 2 -type f -name 'SKILL.md' 2>/dev/null | head -n ${String(maxFiles)} | while IFS= read -r f; do rel="\${f#"$d"/}"; printf '__AA_FILE__\\tskill\\t%s\\t%s\\n' "$sc" "$rel"; head -c 4096 "$f" 2>/dev/null; printf '\\n__AA_END__\\n'; done; }`,
      `emit_skills "$shared" user`,
      `emit_cmds "$cfg/commands" user`,
      `emit_skills "$cfg/skills" user`,
      ...(qCwd ? [`emit_cmds ${qCwd}/.claude/commands project`, `emit_skills ${qCwd}/.claude/skills project`] : []),
    ].join('\n')
    try {
      const res = await opts.remote.exec({
        command: 'sh',
        args: ['-c', script],
        ...(opts.env ? { env: opts.env } : {}),
        timeoutMs: 10_000,
      })
      if (res.code !== 0 || !res.stdout) return []
      return parseRemoteDiscoveryOutput(res.stdout)
    } catch {
      return []
    }
  }

  const byName = new Map<string, SlashCommandDecl>()
  const sharedSkillDecls: SlashCommandDecl[] = []
  const userCmdDecls: SlashCommandDecl[] = []
  const userSkillDecls: SlashCommandDecl[] = []
  const projectCmdDecls: SlashCommandDecl[] = []
  const projectSkillDecls: SlashCommandDecl[] = []
  if (envSharedSkillsDir) {
    walkLocalSkills(envSharedSkillsDir, 'user', sharedSkillDecls, maxFiles)
  }
  if (opts.claudeConfigDir) {
    walkLocalCommands(join(opts.claudeConfigDir, 'commands'), 'user', userCmdDecls, maxFiles)
    walkLocalSkills(join(opts.claudeConfigDir, 'skills'), 'user', userSkillDecls, maxFiles)
  }
  if (opts.cwd) {
    walkLocalCommands(join(opts.cwd, '.claude', 'commands'), 'project', projectCmdDecls, maxFiles)
    walkLocalSkills(join(opts.cwd, '.claude', 'skills'), 'project', projectSkillDecls, maxFiles)
  }
  // Project entries override user entries, which override shared device skills of the same name
  for (const d of [...sharedSkillDecls, ...userCmdDecls, ...userSkillDecls, ...projectCmdDecls, ...projectSkillDecls]) {
    byName.set(d.name, d)
  }
  return [...byName.values()]
}

function parseRemoteDiscoveryOutput(stdout: string): SlashCommandDecl[] {
  const byName = new Map<string, SlashCommandDecl>()
  const blocks = stdout.split('\n__AA_END__\n')
  for (const block of blocks) {
    const trimmed = block.startsWith('__AA_FILE__\t') ? block : block.slice(Math.max(0, block.indexOf('__AA_FILE__\t')))
    if (!trimmed.startsWith('__AA_FILE__\t')) continue
    const nl = trimmed.indexOf('\n')
    const header = nl >= 0 ? trimmed.slice(0, nl) : trimmed
    const body = nl >= 0 ? trimmed.slice(nl + 1) : ''
    const parts = header.split('\t')
    if (parts.length < 4) continue
    const kind = parts[1] === 'skill' ? 'skill' : 'custom'
    const scope: CommandScope = parts[2] === 'project' ? 'project' : 'user'
    const rel = parts.slice(3).join('\t').trim()
    if (!rel) continue
    const fallbackName = kind === 'skill'
      ? posix.dirname(rel)
      : rel.replace(/\.md$/i, '').split('/').filter(Boolean).join(':')
    if (!fallbackName || fallbackName === '.') continue
    const parsed = parseClaudeCommandFrontmatter(body, fallbackName)
    if (!parsed) continue
    byName.set(parsed.name, {
      name: parsed.name,
      description: parsed.description,
      ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
      ...(parsed.aliases ? { aliases: parsed.aliases } : {}),
      source: kind,
      scope,
    })
  }
  return [...byName.values()]
}

export interface RawClaudeSdkCommand {
  name?: unknown
  description?: unknown
  argumentHint?: unknown
  argument_hint?: unknown
  builtin?: unknown
  aliases?: unknown
  source?: unknown
  type?: unknown
  isSkill?: unknown
}

/** Normalize a Claude `system:commands_changed` `commands` array (strings or descriptor objects). */
export function parseClaudeCommandsChanged(rawCommands: unknown): {
  sdkCommands: RawClaudeSdkCommand[]
  slashNames: string[]
  skillNames: string[]
} {
  if (!Array.isArray(rawCommands)) return { sdkCommands: [], slashNames: [], skillNames: [] }
  const sdkCommands: RawClaudeSdkCommand[] = []
  const slashNames: string[] = []
  const skillNames: string[] = []
  for (const item of rawCommands) {
    if (typeof item === 'string') {
      const clean = item.trim().replace(/^\/+/, '')
      if (clean) slashNames.push(clean)
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as RawClaudeSdkCommand
      if (typeof rec.name === 'string' && rec.name.trim()) {
        const clean = rec.name.trim().replace(/^\/+/, '')
        sdkCommands.push(rec)
        slashNames.push(clean)
        if (rec.source === 'skill' || rec.type === 'skill' || rec.isSkill === true) {
          skillNames.push(clean)
        }
      }
    }
  }
  return { sdkCommands, slashNames, skillNames }
}

/**
 * Reconcile cached `initSkills` when `system:commands_changed` arrives so removed skills
 * do not keep reappearing via `mergeClaudeCommands`.
 */
export function reconcileClaudeInitSkills(
  prevInitSkills: readonly string[],
  parsed: { slashNames: readonly string[]; skillNames: readonly string[] },
  rawSkills?: unknown,
): string[] {
  if (Array.isArray(rawSkills)) {
    return (rawSkills as unknown[]).filter((x): x is string => typeof x === 'string')
  }
  const activeNames = new Set(parsed.slashNames.map((n) => n.trim().replace(/^\/+/, '')).filter(Boolean))
  const next = new Set<string>()
  for (const prev of prevInitSkills) {
    const clean = prev.trim().replace(/^\/+/, '')
    if (clean && activeNames.has(clean)) next.add(clean)
  }
  for (const skill of parsed.skillNames) {
    const clean = skill.trim().replace(/^\/+/, '')
    if (clean) next.add(clean)
  }
  return [...next]
}

export function mergeClaudeCommands(opts: {
  sdkCommands?: readonly RawClaudeSdkCommand[] | undefined
  initSlashCommands?: readonly string[] | undefined
  initSkills?: readonly string[] | undefined
  fsCommands?: readonly SlashCommandDecl[] | undefined
  withheldCommands?: readonly string[] | undefined
}): SlashCommandDecl[] {
  const skillSet = new Set(
    (opts.initSkills ?? [])
      .map((s) => s.trim().replace(/^\/+/, ''))
      .filter(Boolean),
  )
  const fsMap = new Map<string, SlashCommandDecl>()
  for (const fc of opts.fsCommands ?? []) {
    fsMap.set(fc.name, fc)
  }

  const byName = new Map<string, SlashCommandDecl>()

  const upsert = (decl: SlashCommandDecl): void => {
    const name = decl.name.trim().replace(/^\/+/, '').slice(0, 120)
    if (!name) return
    const existing = byName.get(name)
    const modeAction = decl.modeAction ?? existing?.modeAction ?? BUILTIN_MODE_ACTIONS.get(name)
    if (!existing) {
      byName.set(name, {
        ...decl,
        name,
        ...(modeAction ? { modeAction } : {}),
      })
      return
    }
    byName.set(name, {
      ...existing,
      ...decl,
      name,
      description: decl.description || existing.description,
      ...(decl.argumentHint ?? existing.argumentHint ? { argumentHint: decl.argumentHint ?? existing.argumentHint } : {}),
      ...(decl.aliases ?? existing.aliases ? { aliases: decl.aliases ?? existing.aliases } : {}),
      ...(modeAction ? { modeAction } : {}),
    })
  }

  // 1. Baseline built-ins (ensures `plan` with `modeAction: 'plan'` is always present)
  for (const b of CLAUDE_BUILTIN_COMMANDS) {
    upsert(b)
  }

  // 2. SDK / CLI `initialize` / `supportedCommands()` results
  for (const raw of opts.sdkCommands ?? []) {
    const name = typeof raw.name === 'string' ? raw.name.trim().replace(/^\/+/, '').slice(0, 120) : ''
    if (!name) continue
    const fsMatch = fsMap.get(name)
    const isSkill = skillSet.has(name) || fsMatch?.source === 'skill'
    const isBuiltin = raw.builtin === true || BUILTIN_NAMES.has(name)
    const source: CommandSource = isSkill ? 'skill' : isBuiltin ? 'native' : (fsMatch?.source ?? 'custom')
    const scope: CommandScope | undefined = isBuiltin ? 'builtin' : fsMatch?.scope
    const desc = typeof raw.description === 'string' ? raw.description : (fsMatch?.description ?? '')
    const hint = typeof raw.argumentHint === 'string'
      ? raw.argumentHint
      : typeof raw.argument_hint === 'string'
        ? raw.argument_hint
        : fsMatch?.argumentHint
    const aliases = Array.isArray(raw.aliases)
      ? raw.aliases.filter((a): a is string => typeof a === 'string' && a.trim() !== '').map((a) => a.trim().replace(/^\/+/, ''))
      : fsMatch?.aliases
    upsert({
      name,
      description: desc.slice(0, 2_000),
      ...(hint ? { argumentHint: hint.slice(0, 500) } : {}),
      source,
      ...(scope ? { scope } : {}),
      ...(aliases && aliases.length > 0 ? { aliases: aliases.slice(0, 20) } : {}),
    })
  }

  // 3. Filesystem commands & skills (project overrides user)
  for (const fc of opts.fsCommands ?? []) {
    upsert(fc)
  }

  // 4. `system/init` `slash_commands` and `skills`
  for (const rawName of opts.initSlashCommands ?? []) {
    const name = rawName.trim().replace(/^\/+/, '').slice(0, 120)
    if (!name || byName.has(name)) continue
    const isSkill = skillSet.has(name)
    upsert({
      name,
      description: isSkill ? `Skill: ${name}` : '',
      source: isSkill ? 'skill' : BUILTIN_NAMES.has(name) ? 'native' : 'custom',
      ...(BUILTIN_NAMES.has(name) ? { scope: 'builtin' } : {}),
    })
  }
  for (const skillName of skillSet) {
    if (!byName.has(skillName)) {
      upsert({
        name: skillName,
        description: `Skill: ${skillName}`,
        source: 'skill',
      })
    } else {
      const cur = byName.get(skillName)!
      if (cur.source !== 'skill') {
        byName.set(skillName, { ...cur, source: 'skill' })
      }
    }
  }

  const withheldSet = new Set(
    (opts.withheldCommands ?? [])
      .map((c) => c.trim().replace(/^\/+/, '').toLowerCase())
      .filter(Boolean),
  )
  if (withheldSet.size === 0) return [...byName.values()]
  return [...byName.values()].filter((c) => !withheldSet.has(c.name.toLowerCase()))
}
