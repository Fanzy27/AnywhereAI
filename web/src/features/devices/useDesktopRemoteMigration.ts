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
import { errText } from '../live/errors'
import { useT } from '../../lib/i18n'

export interface MigrationCompletedResult {
  hub: HubConfig
  url: string
  deviceId?: string
  report?: MigrationReport | null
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

  useEffect(() => {
    if (!bridge?.onMigrationProgress) return
    return bridge.onMigrationProgress((evt) => {
      setProgress(evt)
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
      const completed: MigrationCompletedResult = {
        hub: outcome.hub,
        url: input.url,
        ...(outcome.deviceId ? { deviceId: outcome.deviceId } : {}),
        ...(outcome.report !== undefined ? { report: outcome.report } : {}),
      }
      await onCompletedRef.current(completed)
      return { prompted: false, completed }
    },
    [bridge, openInspection],
  )

  const confirmPlan = useCallback(
    async (plan: MigrationPlan) => {
      if (!bridge?.completeRemoteSwitch || !inspection || busy) return
      setBusy(true)
      setError('')
      setProgress({ pendingJoinId: inspection.pendingJoinId, step: 'export', percent: 10, messageKey: 'migration.progress.export' })
      try {
        const res = await setupValue(
          bridge.completeRemoteSwitch({
            pendingJoinId: inspection.pendingJoinId,
            plan,
          }),
        )
        const completed: MigrationCompletedResult = {
          hub: res.hub,
          url: inspection.url,
          ...(res.deviceId ? { deviceId: res.deviceId } : {}),
          ...(res.report !== undefined ? { report: res.report } : {}),
        }
        setInspection(null)
        setProgress(null)
        await onCompletedRef.current(completed)
      } catch (e) {
        const code = isApiError(e)
          ? e.code
          : e instanceof Error && /^E_[A-Z_]+$/.test(e.message)
            ? e.message
            : 'E_NETWORK'
        setError(errText(t, code))
      } finally {
        setBusy(false)
      }
    },
    [bridge, inspection, busy, t],
  )

  const cancel = useCallback(async () => {
    if (busy) return
    const pendingId = inspection?.pendingJoinId
    setInspection(null)
    setProgress(null)
    setError('')
    if (pendingId && bridge?.cancelPendingRemoteSwitch) {
      await bridge.cancelPendingRemoteSwitch({ pendingJoinId: pendingId }).catch(() => undefined)
    }
  }, [bridge, inspection, busy])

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
  }
}
