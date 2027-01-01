// Shared DSH command, skill, and plan-mode orchestration for host.mjs (Chief/Bots) and ordinary-host.mjs.
// Resolves preset-isolated services via agentPresets.serviceFor(agent, name) and cold preset scopes via
// agentPresets.acquireScope(undefined) with deterministic disposal.
import { buildCommandSubmittedAttachments } from './host-attachments.mjs'
import { BLOCKED_DS_BOT_SKILLS } from './bot-host.mjs'

export const DEFAULT_DSH_MODES = Object.freeze([
  { id: 'default', label: 'Default', description: 'Standard execution mode' },
  { id: 'plan', label: 'Plan', description: 'Read-only exploration and planning mode' },
])

const PRESET_FALLBACK_DESC = Object.freeze({
  'read-only': 'Read-only sandbox; file edits and shell mutations are blocked',
  'workspace-write': 'Write inside the workspace; wider actions require approval',
  'danger-full-access': 'Full file access without approval prompts',
  auto: 'Automatic review per action',
})

export const MAX_COMMANDS = 500
export const MAX_MODES = 50
export const MAX_COMMAND_NAME = 120
export const MAX_COMMAND_DESCRIPTION = 2_000
export const MAX_COMMAND_ARGUMENT_HINT = 500
export const MAX_COMMAND_ALIASES = 20
export const MAX_MODE_ACTION = 60
export const MAX_MODE_ID = 120
export const MAX_MODE_LABEL = 200
export const MAX_COMMAND_OUTPUT = 1_000_000
export const MAX_COMMAND_ERROR = 2_000
export const MAX_COMMAND_ARGS = 100_000

const VALID_COMMAND_SOURCES = new Set(['native', 'skill', 'custom', 'platform'])
const VALID_COMMAND_SCOPES = new Set(['builtin', 'user', 'project', 'plugin'])

export function clipText(str, max) {
  if (typeof str !== 'string') return ''
  if (str.length <= max) return str
  const end = max > 0 && str.charCodeAt(max - 1) >= 0xd800 && str.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max
  return str.slice(0, end)
}

export function cleanModeId(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return clipText(trimmed, MAX_MODE_ID)
}

export function sanitizeSlashCommandDecl(c) {
  if (!c || typeof c !== 'object') return undefined
  const name = typeof c.name === 'string' ? clipText(c.name.replace(/^\/+/, '').trim(), MAX_COMMAND_NAME) : ''
  if (!name) return undefined
  const description = typeof c.description === 'string' ? clipText(c.description.trim(), MAX_COMMAND_DESCRIPTION) : ''
  const argumentHint = typeof c.argumentHint === 'string' && c.argumentHint.trim() !== ''
    ? clipText(c.argumentHint.trim(), MAX_COMMAND_ARGUMENT_HINT)
    : undefined
  const source = VALID_COMMAND_SOURCES.has(c.source) ? c.source : 'native'
  const scope = VALID_COMMAND_SCOPES.has(c.scope) ? c.scope : undefined
  const aliases = Array.isArray(c.aliases)
    ? (() => {
        const out = []
        const seen = new Set([name.toLowerCase()])
        for (const a of c.aliases) {
          if (typeof a !== 'string') continue
          const clean = clipText(a.replace(/^\/+/, '').trim(), MAX_COMMAND_NAME)
          if (!clean) continue
          const key = clean.toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          out.push(clean)
          if (out.length >= MAX_COMMAND_ALIASES) break
        }
        return out.length > 0 ? out : undefined
      })()
    : undefined
  const modeAction = typeof c.modeAction === 'string' && c.modeAction.trim() !== ''
    ? clipText(c.modeAction.trim(), MAX_MODE_ACTION)
    : undefined
  return {
    name,
    description,
    ...(argumentHint !== undefined ? { argumentHint } : {}),
    source,
    ...(scope !== undefined ? { scope } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
    ...(typeof c.acceptsAttachments === 'boolean' ? { acceptsAttachments: c.acceptsAttachments } : {}),
    ...(modeAction !== undefined ? { modeAction } : {}),
  }
}

export function sanitizeSlashCommands(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const c of raw) {
    const mapped = sanitizeSlashCommandDecl(c)
    if (!mapped) continue
    const key = mapped.name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(mapped)
    if (out.length >= MAX_COMMANDS) break
  }
  return out
}

export function sanitizeAgentModes(raw) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  const seen = new Set()
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue
    const id = cleanModeId(m.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const label = typeof m.label === 'string' && m.label.trim() !== ''
      ? clipText(m.label.trim(), MAX_MODE_LABEL)
      : clipText(id, MAX_MODE_LABEL)
    const description = typeof m.description === 'string' && m.description.trim() !== ''
      ? clipText(m.description.trim(), MAX_COMMAND_DESCRIPTION)
      : undefined
    out.push({
      id,
      label,
      ...(description !== undefined ? { description } : {}),
    })
    if (out.length >= MAX_MODES) break
  }
  return out.length > 0 ? out : undefined
}

export function resolveConfigureTargetSessionId({ bindings, platformSessionId, selectedBot, chiefId } = {}) {
  const held = typeof platformSessionId === 'string' && platformSessionId !== ''
    ? bindings?.get?.(platformSessionId)
    : undefined
  if (held?.pinned === true && typeof held.sessionId === 'string' && held.sessionId !== '') {
    return held.sessionId
  }
  if (typeof selectedBot?.sessionId === 'string' && selectedBot.sessionId !== '') {
    return selectedBot.sessionId
  }
  if (typeof held?.sessionId === 'string' && held.sessionId !== '') {
    return held.sessionId
  }
  if (typeof selectedBot?.id === 'string' && selectedBot.id !== '') {
    return selectedBot.id
  }
  return chiefId
}

export function resolvePresetService(ctx, agent, name) {
  const presets = ctx?.get?.('agentPresets')
  if (agent && presets && typeof presets.serviceFor === 'function') {
    const scoped = presets.serviceFor(agent, name)
    if (scoped !== undefined) return scoped
  }
  return ctx?.get?.(name)
}

export async function resolveLiveAgent(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const direct = ctx?.get?.('agents')?.get?.(sessionId)
  if (direct) return direct
  const controller = ctx?.get?.('sessionController')
  if (controller && typeof controller.resolveAgent === 'function') {
    const resolved = await controller.resolveAgent(sessionId)
    if (resolved && typeof resolved === 'object') {
      if ('agent' in resolved && resolved.agent) return resolved.agent
      if ('session' in resolved) return resolved
    }
  }
  return undefined
}

export function parseSlashInput(text) {
  if (typeof text !== 'string') return undefined
  const match = /^\/([a-z0-9][a-z0-9_-]*)(?=$|[\t\n\r ])([\s\S]*)$/u.exec(text)
  if (!match) return undefined
  return { name: match[1], rawInput: match[2] ?? '' }
}

export function mapDshCommandToDecl(desc) {
  const name = typeof desc?.name === 'string' ? clipText(desc.name.replace(/^\/+/, '').trim(), MAX_COMMAND_NAME) : ''
  if (!name) return undefined
  const description = typeof desc?.description === 'string' && desc.description.trim() !== ''
    ? clipText(desc.description.trim(), MAX_COMMAND_DESCRIPTION)
    : clipText(`Run /${name}`, MAX_COMMAND_DESCRIPTION)
  const argumentHint = typeof desc?.input?.hint === 'string' && desc.input.hint.trim() !== ''
    ? clipText(desc.input.hint.trim(), MAX_COMMAND_ARGUMENT_HINT)
    : undefined
  const acceptsAttachments = typeof desc?.input?.attachments === 'boolean' ? desc.input.attachments : undefined
  const modeAction = name === 'plan' ? 'plan' : name === 'compact' ? 'compact' : name === 'review' ? 'review' : undefined
  const scope = typeof desc?.definitionId === 'string' && desc.definitionId.startsWith('@deepseek-ai/dsh-')
    ? 'builtin'
    : (desc?.definitionId ? 'plugin' : 'builtin')
  return sanitizeSlashCommandDecl({
    name,
    description,
    ...(argumentHint !== undefined ? { argumentHint } : {}),
    source: 'native',
    scope,
    ...(Array.isArray(desc?.aliases) ? { aliases: desc.aliases } : {}),
    ...(acceptsAttachments !== undefined ? { acceptsAttachments } : {}),
    ...(modeAction !== undefined ? { modeAction } : {}),
  })
}

export function mapSkillScope(skillSource) {
  switch (skillSource) {
    case 'project-dsh':
    case 'project-agents':
      return 'project'
    case 'bundled':
    case 'runtime':
      return 'builtin'
    case 'plugin':
      return 'plugin'
    case 'user-dsh':
    case 'user-agents':
    case 'custom':
    default:
      return 'user'
  }
}

export function mapSkillToCommandDecl(skill) {
  const name = typeof skill?.name === 'string' ? clipText(skill.name.replace(/^\/+/, '').trim(), MAX_COMMAND_NAME) : ''
  if (!name) return undefined
  const description = typeof skill?.description === 'string' && skill.description.trim() !== ''
    ? clipText(skill.description.trim(), MAX_COMMAND_DESCRIPTION)
    : clipText(`Invoke skill /${name}`, MAX_COMMAND_DESCRIPTION)
  return sanitizeSlashCommandDecl({
    name,
    description,
    source: 'skill',
    scope: mapSkillScope(skill?.source),
  })
}

export function readPlanState(ctx, agent) {
  const pm = resolvePresetService(ctx, agent, 'planMode')
  if (!pm || typeof pm.get !== 'function') return undefined
  const state = pm.get(agent)
  if (!state || typeof state !== 'object') return undefined
  const active = Boolean(state.pending ?? state.active)
  return {
    active,
    loggedActive: Boolean(state.active),
    ...(state.pending !== undefined ? { pending: Boolean(state.pending) } : {}),
    modeId: active ? 'plan' : 'default',
  }
}

export function setPlanState(ctx, agent, active) {
  const pm = resolvePresetService(ctx, agent, 'planMode')
  if (!pm || typeof pm.set !== 'function') return undefined
  const status = pm.set(agent, Boolean(active))
  const state = readPlanState(ctx, agent)
  const effective = state ? state.active : Boolean(active)
  return {
    status,
    active: effective,
    modeId: effective ? 'plan' : 'default',
    ...(state?.pending !== undefined ? { pending: state.pending } : {}),
  }
}

export function readDshPermissionPresets(ctx, agent) {
  const svc = resolvePresetService(ctx, agent, 'permissionPresets')
  if (!svc || typeof svc.catalog !== 'function') return undefined
  return svc
}

export function readDshCurrentPreset(ctx, agent) {
  const svc = readDshPermissionPresets(ctx, agent)
  if (!svc || !agent?.session || typeof svc.current !== 'function') return undefined
  try {
    const cur = svc.current(agent.session)
    if (typeof cur === 'string' && cur.trim() !== '' && cur.trim() !== 'custom') {
      return cleanModeId(cur)
    }
  } catch {}
  return undefined
}

export function readDshModes(ctx, agent, { lockPermissions = false } = {}) {
  if (lockPermissions) return sanitizeAgentModes(DEFAULT_DSH_MODES) ?? DEFAULT_DSH_MODES
  const svc = readDshPermissionPresets(ctx, agent)
  if (!svc) return sanitizeAgentModes(DEFAULT_DSH_MODES) ?? DEFAULT_DSH_MODES
  try {
    const cat = svc.catalog()
    const options = Array.isArray(cat?.options) ? cat.options : []
    const out = []
    for (const opt of options) {
      const id = cleanModeId(opt?.value)
      if (!id || id === 'custom' || id === 'plan') continue
      const label = typeof opt?.name === 'string' && opt.name.trim() !== '' ? opt.name.trim() : id
      const description = typeof opt?.description === 'string' && opt.description.trim() !== ''
        ? opt.description.trim()
        : PRESET_FALLBACK_DESC[id]
      out.push({ id, label, ...(description ? { description } : {}) })
    }
    if (out.length === 0) return sanitizeAgentModes(DEFAULT_DSH_MODES) ?? DEFAULT_DSH_MODES
    out.push({ id: 'plan', label: 'Plan', description: 'Read-only exploration and planning mode' })
    return sanitizeAgentModes(out) ?? DEFAULT_DSH_MODES
  } catch {
    return sanitizeAgentModes(DEFAULT_DSH_MODES) ?? DEFAULT_DSH_MODES
  }
}

export function readDshModeState(ctx, agent, { lockPermissions = false } = {}) {
  const planState = agent ? readPlanState(ctx, agent) : undefined
  const preset = !lockPermissions && agent ? readDshCurrentPreset(ctx, agent) : undefined
  if (planState === undefined && preset === undefined) return undefined
  const active = Boolean(planState?.active)
  const modeId = active ? 'plan' : (preset ?? 'default')
  return {
    active,
    ...(planState?.loggedActive !== undefined ? { loggedActive: planState.loggedActive } : {}),
    ...(planState?.pending !== undefined ? { pending: planState.pending } : {}),
    ...(preset !== undefined ? { preset } : {}),
    modeId,
  }
}

export function dshPresetForPermissionMode(permissionMode) {
  if (permissionMode === 'read') return 'read-only'
  if (permissionMode === 'write') return 'workspace-write'
  if (permissionMode === 'full') return 'danger-full-access'
  return undefined
}

export function permissionModeForDshPreset(preset) {
  if (preset === 'read-only' || preset === 'plan') return 'read'
  if (preset === 'workspace-write' || preset === 'auto') return 'write'
  if (preset === 'danger-full-access') return 'full'
  return undefined
}

export function hasModeIntent(p = {}) {
  return p.planMode !== undefined || p.modeId !== undefined
}

export function applyDshMode(ctx, agent, p = {}, { lockPermissions = false } = {}) {
  const permPreset = p.modeId === undefined && p.planMode === undefined ? dshPresetForPermissionMode(p.permissionMode) : undefined
  if (!agent || (!hasModeIntent(p) && permPreset === undefined)) return undefined
  const rawModeId = cleanModeId(p.modeId) ?? permPreset
  const svc = readDshPermissionPresets(ctx, agent)
  const presetNames = svc && Array.isArray(svc.names) ? svc.names : []

  // Explicit plan-on request
  if (rawModeId === 'plan' || p.planMode === true) {
    const applied = setPlanState(ctx, agent, true)
    const st = readDshModeState(ctx, agent, { lockPermissions })
    if (applied === undefined && st === undefined) return undefined
    const active = st?.active ?? true
    return {
      active,
      planMode: active,
      modeId: active ? 'plan' : (st?.modeId ?? 'default'),
      ...(applied?.pending !== undefined ? { pending: applied.pending } : {}),
      hotSwitched: true,
    }
  }

  // Native DSH permission preset switch (e.g. read-only / workspace-write / danger-full-access / auto)
  if (rawModeId && presetNames.includes(rawModeId)) {
    if (lockPermissions) {
      throw Object.assign(new Error('E_DSH_PERMISSION_LOCKED'), { code: 'E_FORBIDDEN' })
    }
    setPlanState(ctx, agent, false)
    const approval = resolvePresetService(ctx, agent, 'approval')
    if (typeof svc.apply === 'function' && approval && typeof approval.setPolicy === 'function') {
      svc.apply(agent.session, rawModeId, (policy) => {
        approval.setPolicy(agent, policy)
      })
    } else if (typeof svc.set === 'function') {
      svc.set(agent.session, rawModeId)
    }
    const st = readDshModeState(ctx, agent, { lockPermissions })
    const active = st?.active ?? false
    const effectiveModeId = st?.modeId ?? rawModeId
    const effectivePerm = permissionModeForDshPreset(effectiveModeId)
    return {
      active,
      planMode: active,
      modeId: effectiveModeId,
      ...(effectivePerm ? { permissionMode: effectivePerm } : {}),
      hotSwitched: true,
    }
  }

  // Plan-off / default / clear
  if (rawModeId === 'default' || p.planMode === false || p.planMode === null || p.modeId === null) {
    const applied = setPlanState(ctx, agent, false)
    const st = readDshModeState(ctx, agent, { lockPermissions })
    if (applied === undefined && st === undefined) return undefined
    const active = st?.active ?? false
    return {
      active,
      planMode: active,
      modeId: st?.modeId ?? 'default',
      ...(applied?.pending !== undefined ? { pending: applied.pending } : {}),
      hotSwitched: true,
    }
  }

  // Unrecognized modeId: fall back to leaving plan mode cleanly
  const applied = setPlanState(ctx, agent, false)
  const st = readDshModeState(ctx, agent, { lockPermissions })
  if (applied === undefined && st === undefined) return undefined
  const active = st?.active ?? false
  return {
    active,
    planMode: active,
    modeId: st?.modeId ?? 'default',
    ...(applied?.pending !== undefined ? { pending: applied.pending } : {}),
    hotSwitched: true,
  }
}

export function targetPlanFromParams(p = {}) {
  if (p.planMode === null || p.modeId === null) return false
  if (typeof p.planMode === 'boolean') return p.planMode
  if (typeof p.modeId === 'string' && p.modeId.trim() !== '') return p.modeId.trim() === 'plan'
  return undefined
}

async function withScopeOrAgent({ ctx, sessionId }, fn) {
  const agent = sessionId ? await resolveLiveAgent(ctx, sessionId).catch(() => undefined) : undefined
  const presets = ctx?.get?.('agentPresets')
  const lease = !agent && presets && typeof presets.acquireScope === 'function'
    ? await presets.acquireScope(undefined).catch(() => undefined)
    : undefined
  try {
    return await fn({ agent, scopeOrAgent: agent ?? lease?.key })
  } finally {
    await lease?.[Symbol.asyncDispose]?.()
  }
}

export async function listDshCommands({ ctx, sessionId, cwd, isBotChat = false, lockPermissions = false } = {}) {
  return withScopeOrAgent({ ctx, sessionId }, async ({ agent, scopeOrAgent }) => {
    const cmdService = resolvePresetService(ctx, agent, 'commands')
    const rawCmds = cmdService && typeof cmdService.list === 'function' ? cmdService.list(scopeOrAgent) : []
    const commands = []
    const seen = new Set()
    for (const desc of Array.isArray(rawCmds) ? rawCmds : []) {
      if (commands.length >= MAX_COMMANDS) break
      if (isBotChat && desc?.name === 'goal') continue
      if (lockPermissions && desc?.name === 'permission') continue
      const mapped = mapDshCommandToDecl(desc)
      if (!mapped) continue
      const key = mapped.name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      commands.push(mapped)
    }

    const skillService = resolvePresetService(ctx, agent, 'skills')
    const effectiveCwd = cwd ?? agent?.cwd ?? agent?.session?.header?.cwd
    const rawSkills = skillService && typeof skillService.list === 'function'
      ? await skillService.list({
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(scopeOrAgent !== undefined ? { scope: scopeOrAgent } : {}),
        }).catch(() => [])
      : []
    for (const skill of Array.isArray(rawSkills) ? rawSkills : []) {
      if (commands.length >= MAX_COMMANDS) break
      if (!skill || skill.invocation?.userInvocable === false || BLOCKED_DS_BOT_SKILLS.has(skill.name)) continue
      const mapped = mapSkillToCommandDecl(skill)
      if (!mapped) continue
      const key = mapped.name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      commands.push(mapped)
    }

    const modeState = agent ? readDshModeState(ctx, agent, { lockPermissions }) : undefined
    const modeId = modeState !== undefined ? cleanModeId(modeState.modeId) : undefined
    const modes = readDshModes(ctx, agent, { lockPermissions })
    return {
      commands: sanitizeSlashCommands(commands),
      modes,
      ...(modeState !== undefined ? { planMode: modeState.active, ...(modeId !== undefined ? { modeId } : {}) } : {}),
    }
  })
}

export async function listDshSkills({ ctx, sessionId, cwd } = {}) {
  return withScopeOrAgent({ ctx, sessionId }, async ({ agent, scopeOrAgent }) => {
    const skillService = resolvePresetService(ctx, agent, 'skills')
    const effectiveCwd = cwd ?? agent?.cwd ?? agent?.session?.header?.cwd
    const rawSkills = skillService && typeof skillService.list === 'function'
      ? await skillService.list({
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(scopeOrAgent !== undefined ? { scope: scopeOrAgent } : {}),
        }).catch(() => [])
      : []
    const skills = []
    for (const skill of Array.isArray(rawSkills) ? rawSkills : []) {
      if (!skill || skill.invocation?.userInvocable === false || BLOCKED_DS_BOT_SKILLS.has(skill.name)) continue
      const mapped = mapSkillToCommandDecl(skill)
      if (!mapped) continue
      skills.push({
        ...mapped,
        userInvocable: skill.invocation?.userInvocable !== false,
        ...(typeof skill.path === 'string' && skill.path !== '' ? { path: skill.path } : {}),
        ...(typeof skill.whenToUse === 'string' && skill.whenToUse !== '' ? { whenToUse: skill.whenToUse } : {}),
      })
    }
    return { skills }
  })
}

export async function executeDshCommand({
  ctx,
  agent,
  sessionId,
  command,
  args,
  attachments,
  cwd,
  isBotChat = false,
  lockPermissions = false,
  dispatchPrompt,
  onAllowedReadPath,
  signal,
  fsImpl,
}) {
  const cmd = clipText(String(command ?? '').replace(/^\/+/, '').trim(), MAX_COMMAND_NAME)
  if (!cmd) return { ok: false, handled: false, error: 'Command name is required' }
  const argStr = typeof args === 'string' ? clipText(args.trim(), MAX_COMMAND_ARGS) : ''
  const line = argStr !== '' ? `/${cmd} ${argStr}` : `/${cmd}`

  if (isBotChat && cmd === 'goal') {
    return { ok: false, handled: true, command: cmd, error: '/goal is not available in Bot chats' }
  }
  if (lockPermissions && cmd === 'permission') {
    return { ok: false, handled: true, command: cmd, error: '/permission is locked for this bot' }
  }
  if (!agent) {
    throw Object.assign(new Error('E_DSH_SESSION_NOT_FOUND'), { code: 'E_DSH_SESSION_NOT_FOUND' })
  }

  const cmdService = resolvePresetService(ctx, agent, 'commands')
  const found = cmdService && typeof cmdService.find === 'function' ? cmdService.find(agent, cmd) : undefined
  if (found) {
    const submittedAttachments = await buildCommandSubmittedAttachments({
      ctx,
      sessionId: sessionId ?? agent?.session?.id,
      attachments,
      fsImpl,
      onAllowedReadPath,
    })
    const res = await cmdService.execute(agent, line, submittedAttachments, signal ?? new AbortController().signal)
    if (res === undefined) {
      return { ok: false, handled: false, command: cmd, error: clipText(`Unknown command: /${cmd}`, MAX_COMMAND_ERROR) }
    }
    const modeState = readDshModeState(ctx, agent, { lockPermissions })
    const modeId = modeState !== undefined ? cleanModeId(modeState.modeId) : undefined
    const ok = res?.result?.kind !== 'error'
    const text = typeof res?.result?.text === 'string' ? res.result.text : undefined
    return {
      ok,
      handled: true,
      command: cmd,
      ...(res?.commandId ? { commandId: res.commandId } : {}),
      ...(ok && text !== undefined ? { output: clipText(text, MAX_COMMAND_OUTPUT) } : {}),
      ...(!ok ? { error: clipText(text && text.trim() !== '' ? text : `Command /${cmd} failed`, MAX_COMMAND_ERROR) } : {}),
      ...(modeState !== undefined ? { planMode: modeState.active, ...(modeId !== undefined ? { modeId } : {}) } : {}),
      ...(modeState !== undefined ? { stateDelta: { planMode: modeState.active, ...(modeId !== undefined ? { modeId } : {}) } } : {}),
    }
  }

  // Skills are not registered in ctx.commands; route user-invocable skills as a normal user prompt
  // so dsh-tool-skill's agent/pre-step hook injects <skill_content>.
  const skillService = resolvePresetService(ctx, agent, 'skills')
  const effectiveCwd = cwd ?? agent?.cwd ?? agent?.session?.header?.cwd ?? process.cwd()
  const rawSkills = skillService && typeof skillService.list === 'function'
    ? await skillService.list({ cwd: effectiveCwd, scope: agent }).catch(() => [])
    : []
  const matchedSkill = Array.isArray(rawSkills)
    ? rawSkills.find((s) => s && typeof s.name === 'string' && clipText(s.name.replace(/^\/+/, '').trim(), MAX_COMMAND_NAME) === cmd && s.invocation?.userInvocable !== false)
    : undefined
  if (matchedSkill) {
    if (typeof dispatchPrompt !== 'function') {
      throw Object.assign(new Error('E_DSH_PROMPT_DISPATCH_UNAVAILABLE'), { code: 'E_DSH_PROMPT_DISPATCH_UNAVAILABLE' })
    }
    await dispatchPrompt(line, attachments)
    return {
      ok: true,
      handled: true,
      routedAsPrompt: true,
      command: cmd,
      output: `Invoked skill /${cmd}`,
    }
  }

  return { ok: false, handled: false, command: cmd, error: `Unknown command: /${cmd}` }
}
