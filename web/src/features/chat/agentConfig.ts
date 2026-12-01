/**
 * Pure resolution helpers for per-agent persisted session defaults (permission / native mode / model / effort).
 * Keeps DraftSession, Conversation, and Project defaults aligned with `packages/protocol/src/permission-modes.ts`.
 */
import type { Agent, ProjectView } from '../../data/types'
import { wireCatalogAgentId } from '../../lib/api/catalog'
import {
  DEFAULT_SESSION_PERMISSION_TIER,
  nativeModeForTier,
  tierForNativeMode,
  type SessionPermissionTier,
} from '../../../../packages/protocol/src/permission-modes.ts'
import { derivePermissionTierFromModeId } from './modeControl'
import { permissionEngineOf } from './permissionLabel'

export interface DraftRetryConfig {
  permissionMode?: SessionPermissionTier
  modeId?: string
  planMode?: boolean
  model?: string
  effort?: string
}

export interface ResolvedDraftConfig {
  permissionMode: SessionPermissionTier
  modeId: string | undefined
  planMode: boolean
  model: string | undefined
  effort: string | undefined
}

/**
 * Derive the session permission tier for a native mode id picked on DraftSession.
 * Preserves the existing write lease when toggling into `plan`, and uses the canonical
 * `permission-modes.ts` engine catalog for every non-plan native mode before falling back.
 */
export function deriveDraftPermissionTier(
  engine: string | undefined,
  modeId: string | undefined,
  current: SessionPermissionTier,
): SessionPermissionTier {
  if (!modeId || modeId === 'plan') return derivePermissionTierFromModeId(modeId, current)
  return tierForNativeMode(engine, modeId) ?? derivePermissionTierFromModeId(modeId, current)
}

/**
 * Resolve initial DraftSession configuration using strict precedence:
 *  1. Retry state (when an open failed and returned to the draft screen)
 *  2. Locked Project defaults (`config.md` / migration 0053)
 *  3. Persisted per-agent preferences (`agent.preferences` from Hub `agent_preferences`)
 *  4. Device/platform defaults (`agent.defaultPermission` -> `DEFAULT_SESSION_PERMISSION_TIER` `'full'`)
 */
export function resolveInitialDraftConfig(input: {
  agent: Pick<Agent, 'id' | 'name' | 'kind' | 'runtime' | 'defaultPermission' | 'preferences'>
  lockedProject?: Pick<ProjectView, 'defaultAgentId' | 'defaultPermission' | 'defaultModeId' | 'defaultModel' | 'defaultEffort'>
  retry?: DraftRetryConfig
}): ResolvedDraftConfig {
  const { agent, lockedProject, retry } = input
  const saved = agent.preferences
  const engine = permissionEngineOf(agent)
  const matchesProjectDefaultAgent = Boolean(
    lockedProject && (!lockedProject.defaultAgentId || wireCatalogAgentId(agent.id) === lockedProject.defaultAgentId),
  )

  const permissionMode: SessionPermissionTier =
    retry?.permissionMode
    ?? lockedProject?.defaultPermission
    ?? saved?.permissionMode
    ?? agent.defaultPermission
    ?? DEFAULT_SESSION_PERMISSION_TIER

  let modeId: string | undefined
  if (retry?.modeId !== undefined) {
    modeId = retry.modeId
  } else if (lockedProject) {
    if (matchesProjectDefaultAgent && lockedProject.defaultModeId) {
      modeId = lockedProject.defaultModeId
    } else if (
      saved?.modeId
      && saved.permissionMode === lockedProject.defaultPermission
      && saved.modeId !== 'plan'
    ) {
      modeId = saved.modeId
    } else {
      modeId = nativeModeForTier(engine, permissionMode)
    }
  } else if (saved?.modeId) {
    modeId = saved.modeId
  } else if (saved?.permissionMode) {
    modeId = nativeModeForTier(engine, saved.permissionMode)
  }

  const planMode = retry?.planMode !== undefined ? retry.planMode : modeId === 'plan'

  const projectModel = matchesProjectDefaultAgent ? lockedProject?.defaultModel ?? undefined : undefined
  const projectEffort = matchesProjectDefaultAgent ? lockedProject?.defaultEffort ?? undefined : undefined
  const model = retry?.model ?? projectModel ?? saved?.model

  const modelChangedFromSaved = Boolean(
    (retry?.model !== undefined || projectModel !== undefined)
    && saved?.model !== undefined
    && (retry?.model ?? projectModel) !== saved.model,
  )
  const effort = retry?.effort ?? projectEffort ?? (modelChangedFromSaved ? undefined : saved?.effort)

  return { permissionMode, modeId, planMode, model, effort }
}
