/**
 * Unified native permission & mode resolution for the chat composer.
 * Eliminates duplicate Plan Mode buttons and hardcoded 3-tier permissions by mapping each
 * agent's native `availableModes` (Claude, Codex, DSH/Super Agent, ACP) to a single control.
 */
import type { AgentModeDecl } from '../../lib/api/protocol'
import { nativeModeForTier, type SessionPermissionTier } from '../../../../packages/protocol/src/permission-modes.ts'

export type ModeTone = 'plan' | 'danger' | 'readonly' | 'auto' | 'default'

export interface ComposerModeView {
  hasModes: boolean
  modesIncludePlan: boolean
  activeModeId: string | undefined
  showStandalonePlanToggle: boolean
}

export function resolveComposerModeState(input: {
  hasRuntime: boolean
  modes?: readonly AgentModeDecl[]
  modeId?: string
  planActive: boolean
  showPlanControl: boolean
  permissionTier?: SessionPermissionTier
  engine?: string
}): ComposerModeView {
  const list = input.hasRuntime && input.modes && input.modes.length > 0 ? input.modes : []
  const hasModes = list.length > 0
  const modesIncludePlan = hasModes && list.some((m) => m.id === 'plan')

  let activeModeId: string | undefined
  if (!hasModes) {
    activeModeId = input.planActive ? 'plan' : input.modeId
  } else if (input.planActive && modesIncludePlan) {
    activeModeId = 'plan'
  } else if (input.modeId && list.some((m) => m.id === input.modeId)) {
    activeModeId = input.modeId
  } else if (input.permissionTier && input.permissionTier !== 'full') {
    const mapped = nativeModeForTier(input.engine, input.permissionTier)
    if (mapped && list.some((m) => m.id === mapped)) {
      activeModeId = mapped
    } else if (input.permissionTier === 'read') {
      const readPref = ['read-only', 'readonly', 'plan', 'default', 'ask', 'approve']
      activeModeId = readPref.find((id) => list.some((m) => m.id === id)) ?? list[0]!.id
    } else {
      const writePref = ['auto', 'acceptEdits', 'workspace-write', 'accept-edits', 'autoEdit', 'agent', 'default']
      activeModeId = writePref.find((id) => list.some((m) => m.id === id)) ?? list[0]!.id
    }
  } else {
    const fullPref = ['turbo', 'bypassPermissions', 'danger-full-access', 'yolo', 'fullAccess', 'full_access', 'bypass', 'auto-high', 'session']
    const fullHit = fullPref.find((id) => list.some((m) => m.id === id))
    if (fullHit) {
      activeModeId = fullHit
    } else if (list.some((m) => m.id === 'workspace-write')) {
      activeModeId = 'workspace-write'
    } else if (list.some((m) => m.id === 'acceptEdits')) {
      activeModeId = 'acceptEdits'
    } else if (list.some((m) => m.id === 'accept-edits')) {
      activeModeId = 'accept-edits'
    } else if (list.some((m) => m.id === 'agent')) {
      activeModeId = 'agent'
    } else if (list.some((m) => m.id === 'default')) {
      activeModeId = 'default'
    } else {
      activeModeId = list[0]!.id
    }
  }

  return {
    hasModes,
    modesIncludePlan,
    activeModeId,
    showStandalonePlanToggle: Boolean(input.showPlanControl && !modesIncludePlan),
  }
}

export function modeToneOf(modeId: string | undefined): ModeTone {
  switch (modeId) {
    case 'plan':
      return 'plan'
    case 'turbo':
    case 'danger-full-access':
    case 'bypassPermissions':
    case 'bypass':
    case 'yolo':
    case 'fullAccess':
    case 'full_access':
    case 'auto-high':
    case 'session':
      return 'danger'
    case 'read-only':
    case 'readonly':
    case 'ask':
    case 'approve':
      return 'readonly'
    case 'auto':
    case 'acceptEdits':
    case 'accept-edits':
    case 'autoEdit':
    case 'auto_edit':
    case 'auto-edit':
    case 'smart':
    case 'smart_approve':
    case 'auto-medium':
    case 'workspace_session':
      return 'auto'
    default:
      return 'default'
  }
}

export function modeLabelKeyOf(mode: AgentModeDecl): string | undefined {
  switch (mode.id) {
    case 'plan':
      return 'cx.mode.plan'
    case 'default':
    case 'normal':
      return /ask/i.test(mode.label) || /permission|prompt|before edits/i.test(mode.description ?? '')
        ? 'cx.mode.askBeforeEdits'
        : 'cx.mode.default'
    case 'acceptEdits':
    case 'accept-edits':
    case 'autoEdit':
    case 'auto_edit':
    case 'auto-edit':
    case 'workspace_session':
      return 'cx.mode.acceptEdits'
    case 'turbo':
      return 'cx.mode.turbo'
    case 'bypassPermissions':
    case 'bypass':
      return 'cx.mode.bypassPermissions'
    case 'read-only':
    case 'readonly':
      return 'cx.mode.readOnly'
    case 'workspace-write':
      return 'cx.mode.workspaceWrite'
    case 'danger-full-access':
    case 'yolo':
    case 'fullAccess':
    case 'full_access':
    case 'auto-high':
    case 'session':
      return 'cx.mode.fullAccess'
    case 'auto':
    case 'smart':
    case 'smart_approve':
    case 'auto-medium':
      return 'cx.mode.auto'
    case 'agent':
      return 'cx.mode.agent'
    case 'code':
      return 'cx.mode.code'
    case 'ask':
      return /q&a|no edits|read-only/i.test(mode.description ?? '') ? 'cx.mode.ask' : 'cx.mode.askBeforeEdits'
    case 'approve':
      return 'cx.mode.askBeforeEdits'
    case 'architect':
      return 'cx.mode.architect'
    default:
      return undefined
  }
}

export function modeDescKeyOf(mode: AgentModeDecl): string | undefined {
  switch (mode.id) {
    case 'plan':
      return 'cx.mode.plan.desc'
    case 'default':
    case 'normal':
      return /ask/i.test(mode.label) || /permission|prompt|before edits/i.test(mode.description ?? '')
        ? 'cx.mode.askBeforeEdits.desc'
        : 'cx.mode.default.desc'
    case 'acceptEdits':
    case 'accept-edits':
    case 'autoEdit':
    case 'auto_edit':
    case 'auto-edit':
    case 'workspace_session':
      return 'cx.mode.acceptEdits.desc'
    case 'turbo':
      return 'cx.mode.turbo.desc'
    case 'bypassPermissions':
    case 'bypass':
      return 'cx.mode.bypassPermissions.desc'
    case 'read-only':
    case 'readonly':
      return 'cx.mode.readOnly.desc'
    case 'workspace-write':
      return 'cx.mode.workspaceWrite.desc'
    case 'danger-full-access':
    case 'yolo':
    case 'fullAccess':
    case 'full_access':
    case 'auto-high':
    case 'session':
      return 'cx.mode.fullAccess.desc'
    case 'auto':
    case 'smart':
    case 'smart_approve':
    case 'auto-medium':
      return 'cx.mode.auto.desc'
    case 'agent':
      return 'cx.mode.agent.desc'
    case 'code':
      return 'cx.mode.code.desc'
    case 'ask':
      return /q&a|no edits|read-only/i.test(mode.description ?? '') ? 'cx.mode.ask.desc' : 'cx.mode.askBeforeEdits.desc'
    case 'approve':
      return 'cx.mode.askBeforeEdits.desc'
    case 'architect':
      return 'cx.mode.architect.desc'
    default:
      return undefined
  }
}

export function resolveModeLabel(
  mode: AgentModeDecl,
  t: (k: string) => string,
): string {
  const key = modeLabelKeyOf(mode)
  if (key) {
    const localized = t(key)
    if (localized && localized !== key) return localized
  }
  return mode.label || mode.id
}

export function resolveModeDesc(
  mode: AgentModeDecl,
  t: (k: string) => string,
): string | undefined {
  const key = modeDescKeyOf(mode)
  if (key) {
    const localized = t(key)
    if (localized && localized !== key) return localized
  }
  return mode.description
}

/**
 * Derive initial legacy workspace lease tier (`read | write | full`) when starting a new session
 * from a draft screen that picked a native mode. Preserves the current tier when entering `plan`
 * so leaving plan mode retains the workspace write lease.
 */
export function derivePermissionTierFromModeId(
  modeId: string | undefined,
  current: 'read' | 'write' | 'full',
): 'read' | 'write' | 'full' {
  switch (modeId) {
    case 'read-only':
    case 'readonly':
      return 'read'
    case 'turbo':
    case 'danger-full-access':
    case 'bypassPermissions':
    case 'bypass':
    case 'yolo':
    case 'fullAccess':
    case 'full_access':
    case 'auto-high':
    case 'session':
      return 'full'
    case 'workspace-write':
    case 'acceptEdits':
    case 'accept-edits':
    case 'autoEdit':
    case 'auto_edit':
    case 'auto-edit':
    case 'default':
    case 'normal':
    case 'auto':
    case 'smart':
    case 'smart_approve':
    case 'auto-medium':
    case 'workspace_session':
    case 'code':
      return 'write'
    case 'plan':
    default:
      return current
  }
}
