/**
 * Reusable hook managing the Desktop Local -> Remote Server migration inspection,
 * interactive conflict choice modal, progress subscription, and clean cancel/rollback.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { isApiError, type HubConfig } from '../../lib/api'
import {
  setupValue,
  type MigrationInspectionResult,
  type MigrationPlan,
  type MigrationProgressEvent,
  type MigrationReport,
  type SetupBridge,
} from '../../lib/setup'
import { beginDesktopRemoteConnect } from '../../lib/migration'
import {
  hydrateHubAfterMigration,
  initialMigrationProgress,
  mapBackendMigrationProgress,
} from '../../lib/migrationHydrate'
import { errText } from '../live/errors'
import { useT } from '../../lib/i18n'

export interface MigrationCompletedResult {
  hub: HubConfig
  url: string
  deviceId?: string
  report?: MigrationReport | null
  chiefSync?: Record<string, unknown>
  alreadyConnected?: boolean
  /** True when live caches, docs, and priority session histories were already hydrated before completion. */
  hydrated?: boolean
}

export interface UseDesktopRemoteMigrationOptions {
  bridge: SetupBridge | undefined
  onCompleted: (result: MigrationCompletedResult) => void | Promise<void>
}

export function useDesktopRemoteMigration({ bridge, onCompleted }: UseDesktopRemoteMigrationOptions) {
  const t = useT()
  const [inspection, setInspection] = useState<MigrationInspectionResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<MigrationProgressEvent | null>(null)
  const [error, setError] = useState('')
  const onCompletedRef = useRef(onCompleted)
  onCompletedRef.current = onCompleted
  const busyRef = useRef(false)
  const hydratingRef = useRef(false)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  useEffect(() => {
    if (!bridge?.onMigrationProgress) return
    return bridge.onMigrationProgress((evt) => {
      if (hydratingRef.current) return
      setProgress(mapBackendMigrationProgress(evt))
    })
  }, [bridge])

  const openInspection = useCallback((next: MigrationInspectionResult) => {
    setError('')
    setProgress(null)
    setInspection(next)
  }, [])

  const startRemoteConnect = useCallback(
    async (input: {
      url: string
      code?: string
      clientToken?: string
      pairingCode?: string
      deviceName?: string
      allowInsecureHttp?: boolean
    }): Promise<{ prompted: boolean; completed?: MigrationCompletedResult }> => {
      if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
      const outcome = await beginDesktopRemoteConnect(bridge, input)
      if (outcome.kind === 'needs_choice') {
        openInspection(outcome.inspection)
        return { prompted: true }
      }
      await hydrateHubAfterMigration({ hub: outcome.hub }).catch(() => undefined)
      const completed: MigrationCompletedResult = {
        hub: outcome.hub,
        url: input.url,
        ...(outcome.deviceId ? { deviceId: outcome.deviceId } : {}),
        ...(outcome.report !== undefined ? { report: outcome.report } : {}),
        hydrated: true,
      }
      await onCompletedRef.current(completed)
      return { prompted: false, completed }
    },
    [bridge, openInspection],
  )

  const confirmPlan = useCallback(
    async (plan: MigrationPlan) => {
      if (!bridge?.completeRemoteSwitch || !inspection || busyRef.current) return
      busyRef.current = true
      hydratingRef.current = false
      setBusy(true)
      setError('')
      setProgress(initialMigrationProgress(inspection.pendingJoinId, plan.strategy, Boolean(inspection.alreadyConnected)))
      try {
        const res = await setupValue(
          bridge.completeRemoteSwitch({
            pendingJoinId: inspection.pendingJoinId,
            plan,
          }),
        )
        hydratingRef.current = true
        if (res.hub) {
          await hydrateHubAfterMigration({
            hub: res.hub,
            pendingJoinId: inspection.pendingJoinId,
            onProgress: (evt) => {
              if (aliveRef.current) setProgress(evt)
            },
          })
        }
        const completed: MigrationCompletedResult = {
          hub: res.hub,
          url: inspection.url,
          ...(res.deviceId ? { deviceId: res.deviceId } : {}),
          ...(res.report !== undefined ? { report: res.report } : {}),
          ...(res.chiefSync ? { chiefSync: res.chiefSync } : {}),
          ...(res.alreadyConnected ? { alreadyConnected: true } : {}),
          hydrated: true,
        }
        if (aliveRef.current) {
          setInspection(null)
          setProgress(null)
        }
        await onCompletedRef.current(completed)
      } catch (e) {
        if (!aliveRef.current) return
        const code = isApiError(e)
          ? e.code
          : e instanceof Error && /^E_[A-Z_]+$/.test(e.message)
            ? e.message
            : 'E_NETWORK'
        setError(errText(t, code))
      } finally {
        busyRef.current = false
        hydratingRef.current = false
        if (aliveRef.current) setBusy(false)
      }
    },
    [bridge, inspection, t],
  )

  const clearLocal = useCallback(() => {
    // Never close the migration modal prematurely while confirmPlan is finishing client hydration.
    if (busyRef.current) return
    setInspection(null)
    setProgress(null)
    setError('')
  }, [])

  const cancel = useCallback(async () => {
    if (busyRef.current) return
    const pendingId = inspection?.pendingJoinId
    setInspection(null)
    setProgress(null)
    setError('')
    if (pendingId && bridge?.cancelPendingRemoteSwitch) {
      await bridge.cancelPendingRemoteSwitch({ pendingJoinId: pendingId }).catch(() => undefined)
    }
  }, [bridge, inspection])

  return {
    inspection,
    open: inspection !== null,
    busy,
    progress,
    error,
    openInspection,
    startRemoteConnect,
    confirmPlan,
    cancel,
    clearLocal,
  }
}
