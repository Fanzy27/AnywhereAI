/**
 * Global host for persisted post-connect Local -> Remote migration conflicts.
 *
 * When Desktop connects to a remote server while Local Edition holds existing data,
 * Desktop immediately switches to Remote Mode (so the user is truly connected right away)
 * and persists `pendingMigration` on disk. If the user closes SetupAgentModal without
 * picking a migration strategy—or restarts the app—this host automatically surfaces
 * `MigrationConflictModal` in the main client window until the conflict is resolved.
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { getHub, isApiError } from '../../lib/api'
import { invalidateAllCatalogs } from '../../lib/api/catalog'
import {
  setupValue,
  type MigrationInspectionResult,
  type MigrationPlan,
  type MigrationProgressEvent,
} from '../../lib/setup'
import { formatMigrationReportToast } from '../../lib/migration'
import {
  hydrateHubAfterMigration,
  initialMigrationProgress,
  mapBackendMigrationProgress,
} from '../../lib/migrationHydrate'
import { errText } from '../live/errors'
import { MigrationConflictModal } from './MigrationConflictModal'

type HostSignal = 'owner-changed' | 'owner-released' | 'reopen'
const listeners = new Set<(signal: HostSignal) => void>()
let setupModalOwners = 0

function notifyHost(signal: HostSignal): void {
  for (const fn of listeners) {
    try { fn(signal) } catch { /* ignore */ }
  }
}

/** Register whether a foreground SetupAgentModal is currently hosting the migration modal. */
export function setSetupModalOwnsMigration(owned: boolean): void {
  const prev = setupModalOwners
  setupModalOwners = Math.max(0, setupModalOwners + (owned ? 1 : -1))
  if (prev > 0 && setupModalOwners === 0) {
    notifyHost('owner-released')
  } else if (prev !== setupModalOwners) {
    notifyHost('owner-changed')
  }
}

/** Re-open the global migration conflict modal (e.g. from bottom-left ServerModeDock badge). */
export function reopenPendingMigrationModal(): void {
  notifyHost('reopen')
}

export function PendingMigrationHost(): JSX.Element | null {
  const t = useT()
  const { toast } = useStore()
  const bridge = typeof window !== 'undefined' ? window.aaSetup : undefined

  const [pending, setPending] = useState<MigrationInspectionResult | null>(null)
  const [ownerActive, setOwnerActive] = useState(() => setupModalOwners > 0)
  const [deferredId, setDeferredId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<MigrationProgressEvent | null>(null)
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const hydratingRef = useRef(false)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  useEffect(() => {
    const onSignal = (sig: HostSignal) => {
      setOwnerActive(setupModalOwners > 0)
      if (sig === 'owner-released' || sig === 'reopen') {
        // Closing SetupAgentModal with an unresolved conflict (or clicking the dock badge)
        // must immediately pop up the conflict modal in the main client window.
        setDeferredId(null)
        setError('')
      }
    }
    listeners.add(onSignal)
    return () => { listeners.delete(onSignal) }
  }, [])

  useEffect(() => {
    if (!bridge) return
    let alive = true
    void bridge.status().then((r) => {
      if (!alive || !r.ok || busyRef.current) return
      setPending(r.value.pendingMigration ?? null)
    }).catch(() => undefined)

    const offPending = bridge.onPendingMigrationChanged?.((next) => {
      if (!alive) return
      // Keep MigrationConflictModal open while `handleConfirm` is finishing backend apply + client hydration;
      // `completeRemoteSwitch` fires `pendingMigration = null` right before returning.
      if (busyRef.current && !next) return
      setPending(next ?? null)
      setError('')
      if (!next) {
        setDeferredId(null)
        setProgress(null)
        // If resolved outside this host (e.g. SetupAgentModal chat tool), warm-hydrate the active hub
        // when no foreground modal is already hydrating it.
        if (setupModalOwners === 0) {
          const curHub = getHub()
          if (curHub) {
            void hydrateHubAfterMigration({ hub: curHub }).catch(() => undefined)
          } else {
            invalidateAllCatalogs()
          }
        }
      }
    })

    const offProgress = bridge.onMigrationProgress?.((evt) => {
      if (!alive || hydratingRef.current) return
      setProgress(mapBackendMigrationProgress(evt))
    })

    return () => {
      alive = false
      offPending?.()
      offProgress?.()
    }
  }, [bridge])

  const handleConfirm = useCallback(async (plan: MigrationPlan) => {
    if (!bridge?.completeRemoteSwitch || !pending || busyRef.current) return
    busyRef.current = true
    hydratingRef.current = false
    setBusy(true)
    setError('')
    setProgress(initialMigrationProgress(pending.pendingJoinId, plan.strategy, Boolean(pending.alreadyConnected)))
    try {
      const res = await setupValue(
        bridge.completeRemoteSwitch({
          pendingJoinId: pending.pendingJoinId,
          plan,
        }),
      )
      hydratingRef.current = true
      const targetHub = res.hub ?? getHub()
      if (targetHub) {
        await hydrateHubAfterMigration({
          hub: targetHub,
          pendingJoinId: pending.pendingJoinId,
          onProgress: (evt) => {
            if (aliveRef.current) setProgress(evt)
          },
        })
      }
      if (!aliveRef.current) return
      setPending(null)
      setDeferredId(null)
      setProgress(null)
      const msg = res.report ? formatMigrationReportToast(t, res.report) : t('migration.toast.resolved')
      toast(msg, { tone: 'ok' })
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
  }, [bridge, pending, t, toast])

  const handleDefer = useCallback(() => {
    if (busy || !pending) return
    setDeferredId(pending.pendingJoinId)
  }, [busy, pending])

  const shown = Boolean(pending && !ownerActive && deferredId !== pending.pendingJoinId)
  if (!shown || !pending) return null

  return (
    <MigrationConflictModal
      open={shown}
      inspection={pending}
      busy={busy}
      progress={progress}
      error={error}
      onConfirm={handleConfirm}
      onCancel={handleDefer}
    />
  )
}
