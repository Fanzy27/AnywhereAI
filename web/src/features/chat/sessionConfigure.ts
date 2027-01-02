import { useCallback } from 'react'
import type { TFn } from '../../lib/i18n'
import { hubClient, hubKey, stableHubKey, useHub } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { mapSession, type MappedSession } from '../../lib/api/mappers'
import type { SessionMeta } from '../../lib/api/protocol'
import { errText, sessionConfigFieldLabel, type SessionConfigField } from '../live/errors'
import { storeBumpModeEpoch, storeSetMeta } from '../live/sessionStore'
import { patchCachedAgentPreferences, patchCachedSessionMeta } from '../live/useLive'

export interface DeferredSessionConfig {
  permissionMode?: 'read' | 'write' | 'full'
  model?: string | null
  effort?: string | null
  cwd?: string | null
  noProject?: boolean
  planMode?: boolean | null
  modeId?: string | null
}

export interface SessionConfigPatch extends DeferredSessionConfig {
  title?: string
  whenIdle?: boolean
}

export interface SessionConfigPatchResult {
  session: MappedSession
  deferred: boolean
  pendingConfig?: DeferredSessionConfig
}

/** Pick the primary user-intended config field for active-turn toast / error display. */
export function primarySessionConfigField(patch?: DeferredSessionConfig | null): SessionConfigField | undefined {
  if (!patch) return undefined
  if (patch.model !== undefined) return 'model'
  if (patch.effort !== undefined) return 'effort'
  if (patch.cwd !== undefined || patch.noProject !== undefined) return 'cwd'
  if (patch.permissionMode !== undefined) return 'permissionMode'
  if (patch.modeId !== undefined && patch.modeId !== null) return 'modeId'
  if (patch.planMode !== undefined) return 'planMode'
  if (patch.modeId === null) return 'modeId'
  return undefined
}

/** User-facing toast message when a mid-turn session setting change is queued for turn end. */
export function deferredConfigToastText(
  t: TFn,
  requestedPatch?: DeferredSessionConfig | null,
  pendingConfig?: DeferredSessionConfig | null,
): string {
  const field = primarySessionConfigField(requestedPatch) ?? primarySessionConfigField(pendingConfig)
  if (field) {
    return t('chat.config.deferred.field', { field: sessionConfigFieldLabel(t, field) })
  }
  return t('chat.config.deferred.generic')
}

/** Format an unknown thrown error (ApiError or network failure) with structured details & message preserved. */
export function apiErrorText(t: TFn, err: unknown): string {
  if (isApiError(err)) {
    return errText(t, err.code, err.details, err.message)
  }
  return errText(t, 'E_NETWORK')
}

/**
 * Patch a session with optional deferred turn-boundary execution (`whenIdle: true`).
 * When the hub queues the change (`deferred: true`), local session meta & cached agent preferences are left
 * untouched until the server emits the applied `meta` SSE frame once the turn finishes.
 */
export function useDeferredSessionPatch(): (id: string, patch: SessionConfigPatch) => Promise<SessionConfigPatchResult> {
  const hub = useHub()
  return useCallback(async (id: string, patch: SessionConfigPatch): Promise<SessionConfigPatchResult> => {
    if (hub && (patch.permissionMode !== undefined || patch.modeId !== undefined || patch.planMode !== undefined)) {
      storeBumpModeEpoch(hubKey(hub), id)
    }
    const r = await hubClient.patch<{
      session: SessionMeta
      deferred?: boolean
      pendingConfig?: DeferredSessionConfig
    }>(`/api/v1/sessions/${encodeURIComponent(id)}`, patch)
    const deferred = r.deferred === true
    if (hub && !deferred) {
      const hk = hubKey(hub)
      storeSetMeta(hk, id, r.session, { authoritative: true })
      patchCachedSessionMeta(hk, r.session, `live:${stableHubKey(hub)}:sessions`)
      if (
        r.session.deviceId
        && (
          patch.permissionMode !== undefined
          || patch.modeId !== undefined
          || patch.planMode !== undefined
          || patch.model !== undefined
          || patch.effort !== undefined
        )
      ) {
        patchCachedAgentPreferences(hk, r.session.deviceId, r.session.agentId, {
          ...(patch.permissionMode !== undefined || patch.modeId !== undefined ? { permissionMode: r.session.permissionMode } : {}),
          ...(patch.modeId !== undefined
            ? { modeId: patch.modeId === null ? null : (r.session.modeId ?? patch.modeId) }
            : (patch.permissionMode !== undefined
              ? { modeId: r.session.modeId ?? null }
              : (patch.planMode !== undefined ? { modeId: patch.planMode === null ? null : (r.session.modeId ?? (patch.planMode ? 'plan' : undefined)) } : {}))),
          ...(patch.model !== undefined ? { model: patch.model === null ? null : (r.session.model ?? patch.model) } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort === null ? null : (r.session.effort ?? patch.effort) } : {}),
        })
      }
    }
    return {
      session: mapSession(r.session),
      deferred,
      ...(r.pendingConfig ? { pendingConfig: r.pendingConfig } : {}),
    }
  }, [hub])
}
