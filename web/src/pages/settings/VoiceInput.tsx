/**
 * Settings > Voice Input — opt-in local speech-to-text configuration for both desktop (Electron)
 * and mobile/web (self-hosted AnywhereAI Hub).
 *
 * Opt-in & privacy guarantees:
 * - Disabled by default (`enabled: false`): no model is downloaded and no worker is started until enabled.
 * - Turning OFF immediately unloads the worker and shows the installed model directory + deletion options.
 * - Never calls any paid or third-party cloud speech service; model weights are never bundled in installers.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  CloudOff,
  Cpu,
  Download,
  FolderOpen,
  HardDrive,
  Loader2,
  Mic,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react'
import type { PageProps } from '../../App'
import { Button, Card, ConfirmDialog, Dot, Pill, Progress, SectionHeader, Segmented, Switch, cx } from '../../ui'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useHub, useLiveMode } from '../../lib/api'
import {
  capacitorSpeech,
  nativePlatform,
  type CapacitorSpeechCapabilities,
  type SpeechDirValidation,
  type SpeechDownloadSource,
} from '../../lib/native'
import {
  VoiceBackendError,
  deriveVoicePrepareSteps,
  describeDirValidation,
  describeVoiceError,
  estimateFirstPrepareRange,
  formatSpeechBytes,
  isPreparingVoicePhase,
  mergeBackendStatusToVoicePrefs,
  offlineVoiceStatus,
  reconcileInputDevices,
  resolveVoiceBackendClient,
  startMicLevelPreview,
  suggestAlternateDownloadSource,
  updateVoicePrefs,
  type InputDeviceOption,
  type ManagedVoiceStatus,
  type MicLevelPreviewHandle,
} from '../../lib/voiceSettings'
import {
  getPrefs,
  usePrefs,
  useSaved,
  type VoiceDownloadSource,
  type VoiceInputPrefs,
  type VoiceLanguage,
  type VoiceServiceId,
} from './prefs'

const LEVEL_BARS = 14
const POLL_PREPARING_MS = 450

/** Apply a partial voice preference update optimistically and roll it back if the authoritative backend write fails. */
export async function applyVoicePrefWithRollback<T>(
  patch: Partial<VoiceInputPrefs>,
  persist: () => Promise<T>,
  flashId?: string,
): Promise<T> {
  const prev = getPrefs().voiceInput
  const rollback: Partial<VoiceInputPrefs> = {}
  for (const key of Object.keys(patch) as Array<keyof VoiceInputPrefs>) {
    ;(rollback as Record<string, unknown>)[key] = prev[key]
  }
  updateVoicePrefs(patch, flashId)
  try {
    return await persist()
  } catch (err) {
    updateVoicePrefs(rollback)
    throw err
  }
}

export function shouldRunMicPreview(opts: {
  effectiveEnabled: boolean
  selectedUnavailable: boolean
  micPermission?: string
  meterAttempt: number
  pageHidden: boolean
}): boolean {
  if (!opts.effectiveEnabled || opts.selectedUnavailable || opts.pageHidden) return false
  return opts.micPermission === 'granted' || opts.meterAttempt > 0
}

function sourceDisplayName(src: VoiceDownloadSource, t: (k: string) => string): string {
  if (src === 'huggingface') return t('settings.voice.source.huggingface')
  if (src === 'hf-mirror') return t('settings.voice.source.hfMirror')
  return t('settings.voice.source.auto')
}

export function VoiceInputSettings({ go }: { go: PageProps['go'] }) {
  const t = useT()
  const { toast } = useStore()
  const hub = useHub()
  const live = useLiveMode()
  const { voiceInput } = usePrefs()
  const platform = nativePlatform()
  const isMobileNative = platform === 'android' || platform === 'ios'

  const backend = useMemo(() => resolveVoiceBackendClient(live), [live, hub?.url])
  const [status, setStatus] = useState<ManagedVoiceStatus>(() => offlineVoiceStatus(voiceInput))
  const [loading, setLoading] = useState(Boolean(backend))
  const [busyToggle, setBusyToggle] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [dirInput, setDirInput] = useState(() => voiceInput.modelDir)
  const [dirDirty, setDirDirty] = useState(false)
  const [dirCheck, setDirCheck] = useState<SpeechDirValidation | null>(null)
  const [validatingDir, setValidatingDir] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [stepsOpen, setStepsOpen] = useState(false)
  const dirImeRef = useRef(createImeGuard())

  // Microphone input device list + live level preview
  const [deviceOptions, setDeviceOptions] = useState<InputDeviceOption[]>(() => [
    { deviceId: '', label: t('settings.voice.device.default'), isDefault: true },
  ])
  const [selectedUnavailable, setSelectedUnavailable] = useState(false)
  const [micLevel, setMicLevel] = useState(0)
  const [meterState, setMeterState] = useState<'idle' | 'starting' | 'live' | 'denied' | 'missing' | 'unsupported'>('idle')
  const [meterAttempt, setMeterAttempt] = useState(0)
  const [pageHidden, setPageHidden] = useState(() => (typeof document !== 'undefined' ? Boolean(document.hidden) : false))
  const meterRef = useRef<MicLevelPreviewHandle | null>(null)

  // Capacitor mobile native on-device speech capability probe
  const [capCaps, setCapCaps] = useState<CapacitorSpeechCapabilities | null>(null)

  const savedLang = useSaved('voice-lang')
  const savedSource = useSaved('voice-source')
  const savedDevice = useSaved('voice-device')
  const savedDir = useSaved('voice-dir')
  const savedPrompt = useSaved('voice-prompt')

  const effectiveEnabled = backend ? status.enabled : voiceInput.enabled
  const effectiveSource: VoiceDownloadSource = backend ? status.downloadSource : voiceInput.downloadSource
  const effectiveLanguage: VoiceLanguage = backend ? status.language : voiceInput.language
  const effectiveAutoPrompt = backend ? status.autoPromptDownload : voiceInput.autoPromptDownload
  const effectiveModelDir = backend ? (status.modelDir || status.defaultModelDir) : (voiceInput.modelDir || '')
  const isPreparing = isPreparingVoicePhase(status.phase)

  // Keep preparation steps expanded while actively preparing or failed so progress/errors are clear.
  useEffect(() => {
    if (isPreparing || status.phase === 'failed') setStepsOpen(true)
  }, [isPreparing, status.phase])

  // Load & subscribe to Electron or Hub backend status.
  const refreshStatus = useCallback(async (syncEnabled = false) => {
    if (!backend) {
      setStatus(offlineVoiceStatus(voiceInput))
      setLoading(false)
      return null
    }
    try {
      const next = await backend.status()
      setStatus(next)
      if (!dirDirty) setDirInput(next.modelDir || next.defaultModelDir || '')
      mergeBackendStatusToVoicePrefs(next, { syncEnabled })
      return next
    } catch {
      return null
    } finally {
      setLoading(false)
    }
  }, [backend, dirDirty, voiceInput])

  useEffect(() => {
    let alive = true
    if (!backend) {
      setStatus(offlineVoiceStatus(voiceInput))
      setLoading(false)
      return () => { alive = false }
    }
    setLoading(true)
    void backend.status().then((next) => {
      if (!alive) return
      setStatus(next)
      setDirInput(next.modelDir || next.defaultModelDir || '')
      setDirDirty(false)
      // On desktop Electron, the main process config is authoritative; on Hub, sync enabled too.
      mergeBackendStatusToVoicePrefs(next, { syncEnabled: true })
    }).catch(() => {
      if (!alive) return
      setStatus(offlineVoiceStatus(voiceInput))
    }).finally(() => {
      if (alive) setLoading(false)
    })

    const unsub = backend.onStatus?.((next) => {
      if (!alive) return
      setStatus(next)
      mergeBackendStatusToVoicePrefs(next, { syncEnabled: true })
    })
    return () => {
      alive = false
      unsub?.()
    }
  }, [backend]) // eslint-disable-line react-hooks/exhaustive-deps

  // Poll Hub backend while a download/verification is in flight (Electron pushes live events via onStatus).
  useEffect(() => {
    if (!backend || backend.kind !== 'hub' || !isPreparing) return
    let alive = true
    const timer = window.setInterval(() => {
      void backend.status().then((next) => {
        if (!alive) return
        setStatus(next)
        mergeBackendStatusToVoicePrefs(next, { syncEnabled: true })
      }).catch(() => {})
    }, POLL_PREPARING_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [backend, isPreparing])

  // Probe Capacitor mobile on-device OS speech capabilities when running in native iOS/Android shell.
  useEffect(() => {
    const cap = capacitorSpeech()
    if (!cap) {
      setCapCaps(null)
      return
    }
    let alive = true
    const locale = effectiveLanguage === 'en' ? 'en-US'
      : effectiveLanguage === 'yue' ? 'zh-HK'
      : effectiveLanguage === 'ja' ? 'ja-JP'
      : effectiveLanguage === 'ko' ? 'ko-KR'
      : 'zh-CN'
    void cap.getCapabilities({ language: locale }).then((c) => {
      if (alive) setCapCaps(c)
    }).catch(() => {
      if (alive) setCapCaps(null)
    })
    return () => { alive = false }
  }, [effectiveLanguage])

  // Enumerate audio input devices (and re-run on plug/unplug).
  const refreshDevices = useCallback(async () => {
    const labels = {
      defaultPlain: t('settings.voice.device.default'),
      defaultWithName: (name: string) => t('settings.voice.device.defaultNamed', { name }),
      unnamed: (index: number) => t('settings.voice.device.unnamed', { n: index }),
      unavailable: (name: string) => t('settings.voice.device.unavailable', { name }),
    }
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      const { options, selectedUnavailable: unavail } = reconcileInputDevices([], voiceInput.inputDeviceId, voiceInput.inputDeviceLabel, labels)
      setDeviceOptions(options)
      setSelectedUnavailable(unavail)
      return
    }
    try {
      const list = await navigator.mediaDevices.enumerateDevices()
      const { options, selectedUnavailable: unavail } = reconcileInputDevices(list, voiceInput.inputDeviceId, voiceInput.inputDeviceLabel, labels)
      setDeviceOptions(options)
      setSelectedUnavailable(unavail)
    } catch {
      const { options, selectedUnavailable: unavail } = reconcileInputDevices([], voiceInput.inputDeviceId, voiceInput.inputDeviceLabel, labels)
      setDeviceOptions(options)
      setSelectedUnavailable(unavail)
    }
  }, [t, voiceInput.inputDeviceId, voiceInput.inputDeviceLabel])

  useEffect(() => {
    void refreshDevices()
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.addEventListener) return
    const onChange = () => { void refreshDevices() }
    navigator.mediaDevices.addEventListener('devicechange', onChange)
    return () => navigator.mediaDevices.removeEventListener('devicechange', onChange)
  }, [refreshDevices])

  // Track page visibility so the live mic meter releases immediately on hide and resumes cleanly on return.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onVis = () => setPageHidden(Boolean(document.hidden))
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  // Live microphone level preview while Voice Input is enabled and page is visible.
  // Auto-starts once permission is already granted (or when user clicks "Test microphone");
  // releases tracks & AudioContext immediately on hide, disable, device switch, or unmount.
  useEffect(() => {
    const stopPreview = () => {
      meterRef.current?.stop()
      meterRef.current = null
      setMicLevel(0)
    }
    if (!shouldRunMicPreview({
      effectiveEnabled,
      selectedUnavailable,
      micPermission: status.micPermission,
      meterAttempt,
      pageHidden,
    })) {
      stopPreview()
      setMeterState('idle')
      return
    }
    const handle = startMicLevelPreview({
      deviceId: voiceInput.inputDeviceId,
      onLevel: (lv) => setMicLevel(lv),
      onState: (st) => setMeterState(st),
      onDevicesChanged: () => { void refreshDevices() },
    })
    meterRef.current = handle

    return () => {
      handle.stop()
      if (meterRef.current === handle) meterRef.current = null
    }
  }, [effectiveEnabled, selectedUnavailable, voiceInput.inputDeviceId, status.micPermission, meterAttempt, pageHidden, refreshDevices])

  // ---------------- Actions ----------------

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (busyToggle) return
    setBusyToggle(true)
    try {
      if (!nextEnabled) {
        meterRef.current?.stop()
        meterRef.current = null
        setMicLevel(0)
        setMeterState('idle')
        setMeterAttempt(0)
      }
      if (backend) {
        const snap = await applyVoicePrefWithRollback(
          { enabled: nextEnabled },
          () => backend.configure({ enabled: nextEnabled }),
        )
        setStatus(snap)
        mergeBackendStatusToVoicePrefs(snap, { syncEnabled: true })
        if (!dirDirty) setDirInput(snap.modelDir || snap.defaultModelDir || '')
        if (nextEnabled) {
          toast(
            snap.installed ? t('settings.voice.toast.enabledReady') : t('settings.voice.toast.enabledGuide'),
            { tone: 'ok' },
          )
        } else {
          toast(
            snap.installed || snap.installedBytes > 0
              ? t('settings.voice.toast.disabledKept')
              : t('settings.voice.toast.disabled'),
          )
        }
      } else {
        updateVoicePrefs({ enabled: nextEnabled })
        setStatus((prev) => ({ ...prev, enabled: nextEnabled }))
        toast(nextEnabled ? t('settings.voice.toast.enabledOffline') : t('settings.voice.toast.disabled'))
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('settings.voice.err.saveFailed')
      toast(msg, { tone: 'danger' })
    } finally {
      setBusyToggle(false)
    }
  }

  const handleDeviceChange = async (nextId: string) => {
    const matched = deviceOptions.find((d) => d.deviceId === nextId)
    const nextLabel = nextId ? (matched?.label ?? '') : ''
    updateVoicePrefs({ inputDeviceId: nextId, inputDeviceLabel: nextLabel }, 'voice-device')
    if (backend && backend.kind === 'electron') {
      try {
        const snap = await backend.configure({ inputDeviceId: nextId })
        setStatus(snap)
      } catch { /* local prefs already updated */ }
    }
  }

  const handleServiceChange = (nextService: VoiceServiceId) => {
    updateVoicePrefs({ service: nextService })
    toast(t('settings.saved'), { tone: 'ok' })
  }

  const handleLanguageChange = async (nextLang: VoiceLanguage) => {
    if (backend) {
      try {
        const snap = await applyVoicePrefWithRollback(
          { language: nextLang },
          () => backend.configure({ language: nextLang }),
          'voice-lang',
        )
        setStatus(snap)
      } catch (err) {
        toast(err instanceof Error ? err.message : t('settings.voice.err.saveFailed'), { tone: 'danger' })
      }
    } else {
      updateVoicePrefs({ language: nextLang }, 'voice-lang')
    }
  }

  const handleDownloadSourceChange = async (nextSource: VoiceDownloadSource) => {
    if (isPreparing) return
    if (backend) {
      try {
        const snap = await applyVoicePrefWithRollback(
          { downloadSource: nextSource },
          () => backend.configure({ downloadSource: nextSource }),
          'voice-source',
        )
        setStatus(snap)
      } catch (err) {
        toast(err instanceof Error ? err.message : t('settings.voice.err.saveFailed'), { tone: 'danger' })
      }
    } else {
      updateVoicePrefs({ downloadSource: nextSource }, 'voice-source')
    }
  }

  const handleAutoPromptChange = async (nextVal: boolean) => {
    if (backend) {
      try {
        const snap = await applyVoicePrefWithRollback(
          { autoPromptDownload: nextVal },
          () => backend.configure({ autoPromptDownload: nextVal }),
          'voice-prompt',
        )
        setStatus(snap)
      } catch (err) {
        toast(err instanceof Error ? err.message : t('settings.voice.err.saveFailed'), { tone: 'danger' })
      }
    } else {
      updateVoicePrefs({ autoPromptDownload: nextVal }, 'voice-prompt')
    }
  }

  const handlePickDir = async () => {
    if (!backend?.pickDir || isPreparing || validatingDir) return
    setValidatingDir(true)
    try {
      const picked = await backend.pickDir()
      if (picked.cancelled || !picked.validation) return
      const v = picked.validation
      setDirInput(v.path)
      setDirCheck(v)
      setDirDirty(false)
      if (v.ok) {
        const snap = await backend.configure({ modelDir: v.path })
        setStatus(snap)
        updateVoicePrefs({ modelDir: snap.customModelDir }, 'voice-dir')
        toast(
          v.alreadyInstalled ? t('settings.voice.dir.appliedInstalled') : t('settings.voice.dir.applied'),
          { tone: 'ok' },
        )
      } else {
        const desc = describeDirValidation(v)
        toast(t(desc.key, desc.vars), { tone: 'danger' })
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : t('settings.voice.dir.errInvalid'), { tone: 'danger' })
    } finally {
      setValidatingDir(false)
    }
  }

  const handleValidateAndApplyDir = async (candidateRaw?: string) => {
    const candidate = (candidateRaw ?? dirInput).trim()
    if (!backend) {
      // Offline mode: validate absolute-path format locally and persist draft path
      if (candidate && !/^([a-zA-Z]:[\\/]|\/)/.test(candidate)) {
        setDirCheck({
          ok: false,
          path: candidate,
          exists: false,
          writable: false,
          freeBytes: null,
          requiredBytes: 241 * 1024 * 1024,
          recommendedBytes: 1024 * 1024 * 1024,
          enoughSpace: false,
          alreadyInstalled: false,
          errorCode: 'E_SPEECH_DIR_INVALID',
        })
        return
      }
      setDirCheck(null)
      setDirDirty(false)
      updateVoicePrefs({ modelDir: candidate }, 'voice-dir')
      toast(t('settings.saved'), { tone: 'ok' })
      return
    }
    if (isPreparing || validatingDir) return
    setValidatingDir(true)
    try {
      const target = candidate || status.defaultModelDir
      const v = await backend.validateDir(target)
      setDirCheck(v)
      if (!v.ok) {
        const desc = describeDirValidation(v)
        toast(t(desc.key, desc.vars), { tone: 'danger' })
        return
      }
      const snap = await backend.configure({ modelDir: candidate ? v.path : '' })
      setStatus(snap)
      setDirInput(snap.modelDir || snap.defaultModelDir || '')
      setDirDirty(false)
      updateVoicePrefs({ modelDir: snap.customModelDir }, 'voice-dir')
      toast(
        v.alreadyInstalled ? t('settings.voice.dir.appliedInstalled') : t('settings.voice.dir.applied'),
        { tone: 'ok' },
      )
    } catch (err) {
      const msg = err instanceof VoiceBackendError ? err.message : t('settings.voice.dir.errInvalid')
      toast(msg, { tone: 'danger' })
    } finally {
      setValidatingDir(false)
    }
  }

  const handleResetDefaultDir = async () => {
    if (isPreparing || validatingDir) return
    setDirCheck(null)
    if (!backend) {
      setDirInput('')
      setDirDirty(false)
      updateVoicePrefs({ modelDir: '' }, 'voice-dir')
      toast(t('settings.voice.dir.resetDone'), { tone: 'ok' })
      return
    }
    setValidatingDir(true)
    try {
      const snap = await backend.configure({ modelDir: '' })
      setStatus(snap)
      setDirInput(snap.modelDir || snap.defaultModelDir || '')
      setDirDirty(false)
      updateVoicePrefs({ modelDir: '' }, 'voice-dir')
      toast(t('settings.voice.dir.resetDone'), { tone: 'ok' })
    } catch (err) {
      toast(err instanceof Error ? err.message : t('settings.voice.err.saveFailed'), { tone: 'danger' })
    } finally {
      setValidatingDir(false)
    }
  }

  const handleRevealDir = async () => {
    if (!backend?.revealDir) return
    try {
      await backend.revealDir()
    } catch (err) {
      toast(err instanceof Error ? err.message : t('settings.voice.dir.revealFailed'), { tone: 'danger' })
    }
  }

  const handlePrepare = async (overrideSource?: SpeechDownloadSource) => {
    if (!backend || isPreparing || busyAction) return
    const src = overrideSource ?? effectiveSource
    setBusyAction(true)
    setStepsOpen(true)
    try {
      if (dirDirty) {
        const trimmedDir = dirInput.trim()
        if (trimmedDir) {
          const v = await backend.validateDir(trimmedDir)
          setDirCheck(v)
          if (!v.ok) {
            const desc = describeDirValidation(v)
            toast(t(desc.key, desc.vars), { tone: 'danger' })
            return
          }
          await backend.configure({ modelDir: v.path })
        } else if (status.customModelDir) {
          await backend.configure({ modelDir: '' })
        }
        setDirDirty(false)
      }
      if (overrideSource) {
        updateVoicePrefs({ downloadSource: overrideSource })
      }
      const snap = await backend.prepare({ downloadSource: src })
      setStatus(snap)
      mergeBackendStatusToVoicePrefs(snap, { syncEnabled: true })
      if (snap.installed && (snap.phase === 'standby' || snap.phase === 'ready')) {
        toast(t('settings.voice.toast.prepareDone'), { tone: 'ok' })
      }
    } catch (err) {
      if (err instanceof VoiceBackendError && err.code === 'E_ABORTED') {
        return
      } else {
        await refreshStatus(true)
        toast(err instanceof Error ? err.message : t('settings.voice.err.prepareFailed'), { tone: 'danger' })
      }
    } finally {
      setBusyAction(false)
    }
  }

  const handleCancelPrepare = async () => {
    if (!backend) return
    try {
      const snap = await backend.cancelPrepare()
      setStatus(snap)
      toast(t('settings.voice.toast.prepareCancelled'))
    } catch { /* ignore */ }
  }

  const handleUnloadWorker = async () => {
    if (!backend || busyAction) return
    setBusyAction(true)
    try {
      const snap = await backend.unload()
      setStatus(snap)
      toast(t('settings.voice.toast.unloaded'), { tone: 'ok' })
    } catch (err) {
      toast(err instanceof Error ? err.message : t('settings.voice.err.saveFailed'), { tone: 'danger' })
    } finally {
      setBusyAction(false)
    }
  }

  const handleDeleteModels = async () => {
    if (!backend || busyAction) return
    setBusyAction(true)
    try {
      const snap = await backend.deleteModels()
      setStatus(snap)
      setDirCheck(null)
      toast(t('settings.voice.toast.deleted'), { tone: 'ok' })
    } catch (err) {
      toast(err instanceof Error ? err.message : t('settings.voice.err.deleteFailed'), { tone: 'danger' })
    } finally {
      setBusyAction(false)
    }
  }

  const handleRequestMic = async () => {
    setMeterAttempt((n) => n + 1)
    if (backend?.requestMicPermission) {
      try {
        const res = await backend.requestMicPermission()
        await refreshStatus(false)
        if (!res.granted) {
          toast(t('settings.voice.mic.deniedToast'), { tone: 'danger' })
          return
        }
      } catch { /* fall through to getUserMedia preview */ }
    }
    await refreshDevices()
  }

  // ---------------- Derived display data ----------------

  const prepRange = estimateFirstPrepareRange(status.modelSizeMb)
  const prepareSteps = deriveVoicePrepareSteps(status)
  const dirDesc = dirCheck ? describeDirValidation(dirCheck) : null
  const errDesc = status.phase === 'failed' && status.error ? describeVoiceError(status.error) : null
  const altSource = suggestAlternateDownloadSource(status.error?.source ?? effectiveSource)
  const hasStoredModels = status.installed || status.installedBytes > 0

  const statusPill = (() => {
    if (!effectiveEnabled) return { tone: undefined as undefined, label: t('settings.voice.state.off') }
    if (!backend) return { tone: 'warn' as const, label: t('settings.voice.state.offline') }
    if (!status.available) return { tone: 'warn' as const, label: t('settings.voice.state.unavailable') }
    if (status.phase === 'ready' || status.workerRunning) return { tone: 'ok' as const, label: t('settings.voice.state.running') }
    if (status.phase === 'waking') return { tone: 'info' as const, label: t('settings.voice.state.waking') }
    if (status.phase === 'standby' || status.installed) return { tone: 'ok' as const, label: t('settings.voice.state.ready') }
    if (status.phase === 'downloading') return { tone: 'accent' as const, label: t('settings.voice.state.downloading', { pct: status.progress?.pct ?? 0 }) }
    if (status.phase === 'verifying') return { tone: 'accent' as const, label: t('settings.voice.state.verifying') }
    if (status.phase === 'checking') return { tone: 'info' as const, label: t('settings.voice.state.checking') }
    if (status.phase === 'failed') return { tone: 'danger' as const, label: t('settings.voice.state.failed') }
    return { tone: 'warn' as const, label: t('settings.voice.state.unprepared') }
  })()

  const canPrepare = Boolean(
    effectiveEnabled
    && backend
    && status.available
    && !isPreparing
    && !busyAction
    && !validatingDir
    && (!dirCheck || dirCheck.ok),
  )

  return (
    <div className="settings-stack" data-testid="voice-settings-page" data-voice-enabled={effectiveEnabled ? 'true' : 'false'}>
      {/* 1. Master Opt-in Header Card */}
      <Card className="settings-card">
        <div className="voice-hero-head">
          <span className={cx('voice-hero-icon', effectiveEnabled && 'is-on')} aria-hidden>
            <Mic size={20} strokeWidth={2} />
          </span>
          <div className="stack gap-1 grow" style={{ minWidth: 0 }}>
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong className="voice-hero-title">{t('settings.voice.master.title')}</strong>
              <Pill tone={statusPill.tone}>{statusPill.label}</Pill>
              <Pill>{t('settings.voice.optionalBadge')}</Pill>
            </div>
            <p className="settings-hint" style={{ margin: 0 }}>{t('settings.voice.master.lead')}</p>
          </div>
          <Switch
            checked={effectiveEnabled}
            onChange={(v) => void handleToggleEnabled(v)}
            label={t('settings.voice.master.toggleAria')}
          />
        </div>

        {/* When OFF: zero-footprint message OR explicit notice about kept models + path + deletion */}
        {!effectiveEnabled && (
          hasStoredModels ? (
            <div className="voice-storage-notice" role="status" data-testid="voice-disabled-storage-notice">
              <div className="row gap-2" style={{ alignItems: 'flex-start' }}>
                <HardDrive size={16} strokeWidth={1.9} className="voice-notice-ic" aria-hidden />
                <div className="stack gap-2 grow" style={{ minWidth: 0 }}>
                  <strong>{t('settings.voice.disabledKept.title')}</strong>
                  <p className="settings-hint" style={{ margin: 0 }}>{t('settings.voice.disabledKept.body')}</p>
                  <div className="voice-path-box">
                    <span className="voice-path-label">{t('settings.voice.modelDir.currentLabel')}</span>
                    <code className="voice-path-code">{effectiveModelDir || '—'}</code>
                    <span className="settings-hint">
                      {t('settings.voice.disabledKept.size', { size: formatSpeechBytes(status.installedBytes) })}
                    </span>
                  </div>
                  <p className="settings-hint" style={{ margin: 0 }}>{t('settings.voice.disabledKept.manualDelete')}</p>
                  <div className="row gap-2 wrap">
                    <Button
                      size="sm"
                      variant="danger"
                      icon={Trash2}
                      disabled={busyAction}
                      data-testid="voice-delete-models-btn"
                      onClick={() => setConfirmDelete(true)}
                    >
                      {t('settings.voice.deleteModels')}
                    </Button>
                    {backend?.revealDir && (
                      <Button size="sm" variant="secondary" icon={FolderOpen} onClick={() => void handleRevealDir()}>
                        {t('settings.voice.dir.reveal')}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="voice-off-empty" role="status" data-testid="voice-disabled-clean-notice">
              <ShieldCheck size={16} strokeWidth={1.9} aria-hidden />
              <span>{t('settings.voice.disabledClean')}</span>
            </div>
          )
        )}
      </Card>

      {/* 2. Configuration Flow (shown once user opts in) */}
      {effectiveEnabled && (
        <>
          {/* Honest runtime / connectivity diagnostics */}
          {!backend && (
            <div className="wg-banner is-warn" role="status" data-testid="voice-offline-banner">
              <CloudOff size={16} aria-hidden />
              <div className="stack gap-2 grow">
                <strong>{t('settings.voice.diag.offlineTitle')}</strong>
                <p className="settings-hint">{t('settings.voice.diag.offlineBody')}</p>
                <div>
                  <Button size="sm" variant="secondary" onClick={() => go('settings', 'server')}>
                    {t('settings.voice.diag.goServer')}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {backend && !loading && !status.available && (
            <div className="wg-banner is-warn" role="status" data-testid="voice-unavailable-banner">
              <AlertTriangle size={16} aria-hidden />
              <div className="stack gap-1 grow">
                <strong>
                  {backend.kind === 'electron'
                    ? t('settings.voice.diag.desktopUnavailTitle')
                    : t('settings.voice.diag.hubUnavailTitle')}
                </strong>
                <p className="settings-hint">
                  {backend.kind === 'electron'
                    ? t('settings.voice.diag.desktopUnavailBody')
                    : t('settings.voice.diag.hubUnavailBody')}
                </p>
              </div>
            </div>
          )}

          {/* Card A: Input device (with live level meter), Recognition Service, Recognition Language */}
          <Card className="settings-card">
            <SectionHeader
              title={t('settings.voice.prefs.title')}
              sub={t('settings.voice.prefs.sub')}
            />

            {/* Input device + live level meter */}
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">
                  {t('settings.voice.device.label')}
                  {savedDevice && <span className="settings-saved">{t('settings.saved')}</span>}
                </span>
                <span className="settings-hint">
                  {selectedUnavailable
                    ? t('settings.voice.device.unavailableHint')
                    : t('settings.voice.device.hint')}
                </span>
              </div>
              <div className="settings-row-ctl voice-device-ctl">
                <select
                  className="select voice-device-select"
                  aria-label={t('settings.voice.device.label')}
                  data-testid="voice-input-device-select"
                  value={voiceInput.inputDeviceId}
                  onChange={(e) => void handleDeviceChange(e.target.value)}
                >
                  {deviceOptions.map((opt) => (
                    <option key={opt.deviceId || '__default__'} value={opt.deviceId} disabled={opt.unavailable}>
                      {opt.label}
                    </option>
                  ))}
                </select>

                {/* Real-time input level meter */}
                <div
                  className={cx('voice-meter', meterState === 'live' && 'is-live')}
                  role="meter"
                  aria-label={t('settings.voice.meter.label')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(micLevel * 100)}
                  data-testid="voice-input-meter"
                  data-meter-state={meterState}
                >
                  <div className="voice-meter-bars" aria-hidden>
                    {Array.from({ length: LEVEL_BARS }, (_, idx) => {
                      const threshold = (idx + 1) / LEVEL_BARS
                      const lit = meterState === 'live' && micLevel >= threshold * 0.85
                      const tone = idx >= LEVEL_BARS - 2 ? 'is-hot' : idx >= LEVEL_BARS - 5 ? 'is-mid' : 'is-ok'
                      return <span key={idx} className={cx('voice-meter-bar', lit && 'is-lit', lit && tone)} />
                    })}
                  </div>
                  {meterState === 'live' ? (
                    <span className="voice-meter-tag is-live">{t('settings.voice.meter.live')}</span>
                  ) : meterState === 'denied' ? (
                    <span className="voice-meter-tag is-err">{t('settings.voice.meter.denied')}</span>
                  ) : meterState === 'missing' ? (
                    <span className="voice-meter-tag is-err">{t('settings.voice.meter.missing')}</span>
                  ) : (
                    <button
                      type="button"
                      className="voice-meter-test-btn"
                      data-testid="voice-meter-test-btn"
                      onClick={() => void handleRequestMic()}
                    >
                      {t('settings.voice.meter.test')}
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  className="icon-btn voice-refresh-dev-btn"
                  aria-label={t('settings.voice.device.refresh')}
                  title={t('settings.voice.device.refresh')}
                  onClick={() => void refreshDevices()}
                >
                  <RefreshCw size={15} strokeWidth={1.9} aria-hidden />
                </button>
              </div>
            </div>

            {/* Recognition Service */}
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">{t('settings.voice.service.label')}</span>
                <span className="settings-hint">
                  {voiceInput.service === 'device-native' && isMobileNative
                    ? t('settings.voice.service.deviceNativeHint')
                    : backend?.kind === 'electron'
                      ? t('settings.voice.service.sensevoiceDesktopHint')
                      : t('settings.voice.service.sensevoiceHubHint')}
                </span>
              </div>
              <div className="settings-row-ctl">
                {isMobileNative ? (
                  <select
                    className="select"
                    aria-label={t('settings.voice.service.label')}
                    data-testid="voice-service-select"
                    value={voiceInput.service}
                    onChange={(e) => handleServiceChange(e.target.value as VoiceServiceId)}
                  >
                    <option value="sensevoice-int8">{t('settings.voice.service.sensevoiceInt8Hub')}</option>
                    <option value="device-native">{t('settings.voice.service.deviceNative')}</option>
                  </select>
                ) : (
                  <select
                    className="select"
                    aria-label={t('settings.voice.service.label')}
                    data-testid="voice-service-select"
                    value="sensevoice-int8"
                    onChange={() => {}}
                  >
                    <option value="sensevoice-int8">
                      {backend?.kind === 'electron'
                        ? t('settings.voice.service.sensevoiceInt8')
                        : t('settings.voice.service.sensevoiceInt8Hub')}
                    </option>
                  </select>
                )}
              </div>
            </div>

            {isMobileNative && capCaps && (
              <div className="voice-mobile-cap-line">
                <Dot state={capCaps.onDeviceAvailable ? 'ok' : 'warn'} />
                <span className="settings-hint">
                  {capCaps.onDeviceAvailable
                    ? t('settings.voice.mobileCap.ready', { os: platform.toUpperCase() })
                    : t('settings.voice.mobileCap.missing', { os: platform.toUpperCase() })}
                </span>
              </div>
            )}

            {/* Recognition Language */}
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">
                  {t('settings.voice.lang.label')}
                  {savedLang && <span className="settings-saved">{t('settings.saved')}</span>}
                </span>
                <span className="settings-hint">{t('settings.voice.lang.hint')}</span>
              </div>
              <div className="settings-row-ctl">
                <select
                  className="select"
                  aria-label={t('settings.voice.lang.label')}
                  data-testid="voice-language-select"
                  value={effectiveLanguage}
                  onChange={(e) => void handleLanguageChange(e.target.value as VoiceLanguage)}
                >
                  <option value="auto">{t('settings.voice.lang.auto')}</option>
                  <option value="zh">{t('settings.voice.lang.zh')}</option>
                  <option value="en">{t('settings.voice.lang.en')}</option>
                  <option value="yue">{t('settings.voice.lang.yue')}</option>
                  <option value="ja">{t('settings.voice.lang.ja')}</option>
                  <option value="ko">{t('settings.voice.lang.ko')}</option>
                </select>
              </div>
            </div>

            <p className="voice-explain-box">{t('settings.voice.explain')}</p>
          </Card>

          {/* Card B: Local Model Installation, Estimates, Directory, Download Source & Prepare */}
          <Card className="settings-card" data-testid="voice-model-card">
            <SectionHeader
              title={t('settings.voice.model.title')}
              sub={
                backend?.kind === 'hub'
                  ? t('settings.voice.model.subHub')
                  : t('settings.voice.model.subDesktop')
              }
            />

            {/* Disk / Memory / First-time Prepare Time Estimates */}
            <div className="voice-est-grid" data-testid="voice-estimates">
              <div className="voice-est-item">
                <span className="voice-est-label">{t('settings.voice.est.disk')}</span>
                <strong className="voice-est-val">
                  {t('settings.voice.est.diskVal', { mb: status.modelSizeMb })}
                </strong>
                <span className="settings-hint">
                  {t('settings.voice.est.diskRec', { gb: (status.recommendedDiskMb / 1024).toFixed(0) })}
                </span>
              </div>
              <div className="voice-est-item">
                <span className="voice-est-label">{t('settings.voice.est.ram')}</span>
                <strong className="voice-est-val">
                  {t('settings.voice.est.ramVal', { gb: (status.estimatedRamMb / 1024).toFixed(0) })}
                </strong>
                <span className="settings-hint">{t('settings.voice.est.ramSub')}</span>
              </div>
              <div className="voice-est-item">
                <span className="voice-est-label">{t('settings.voice.est.time')}</span>
                <strong className="voice-est-val">
                  {t('settings.voice.est.timeVal', { min: prepRange.minMinutes, max: prepRange.maxMinutes })}
                </strong>
                <span className="settings-hint">{t('settings.voice.est.timeSub')}</span>
              </div>
            </div>

            {/* "First use requires downloading local recognition model" toggle */}
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">
                  {t('settings.voice.autoPrompt.label')}
                  {savedPrompt && <span className="settings-saved">{t('settings.saved')}</span>}
                </span>
                <span className="settings-hint">{t('settings.voice.autoPrompt.hint')}</span>
              </div>
              <div className="settings-row-ctl">
                <Switch
                  checked={effectiveAutoPrompt}
                  onChange={(v) => void handleAutoPromptChange(v)}
                  label={t('settings.voice.autoPrompt.label')}
                />
              </div>
            </div>

            {/* Model installation directory (selectable + writability & free space validation) */}
            <div className="voice-dir-section">
              <div className="settings-row-text">
                <span className="settings-row-label">
                  {t('settings.voice.dir.label')}
                  {savedDir && <span className="settings-saved">{t('settings.saved')}</span>}
                </span>
                <span className="settings-hint">
                  {backend?.kind === 'hub' ? t('settings.voice.dir.hintHub') : t('settings.voice.dir.hintDesktop')}
                </span>
              </div>

              <div className="voice-dir-controls">
                <input
                  type="text"
                  className="input voice-dir-input"
                  aria-label={t('settings.voice.dir.label')}
                  data-testid="voice-model-dir-input"
                  placeholder={status.defaultModelDir || t('settings.voice.dir.placeholder')}
                  value={dirInput}
                  disabled={isPreparing || validatingDir}
                  onChange={(e) => {
                    setDirInput(e.target.value)
                    setDirDirty(true)
                    if (dirCheck) setDirCheck(null)
                  }}
                  onCompositionStart={(e) => dirImeRef.current.onCompositionStart(e.target)}
                  onCompositionEnd={() => dirImeRef.current.onCompositionEnd()}
                  onBlur={() => dirImeRef.current.reset()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !dirImeRef.current.shouldIgnore(e) && !isImeEvent(e)) {
                      e.preventDefault()
                      void handleValidateAndApplyDir()
                    }
                  }}
                />
                <div className="row gap-2 wrap">
                  {backend?.pickDir && (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={FolderOpen}
                      disabled={isPreparing || validatingDir}
                      data-testid="voice-pick-dir-btn"
                      onClick={() => void handlePickDir()}
                    >
                      {t('settings.voice.dir.browse')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isPreparing || validatingDir}
                    data-testid="voice-validate-dir-btn"
                    onClick={() => void handleValidateAndApplyDir()}
                  >
                    {validatingDir ? t('settings.voice.dir.checking') : t('settings.voice.dir.validateApply')}
                  </Button>
                  {(status.customModelDir || (dirInput && status.defaultModelDir && dirInput !== status.defaultModelDir)) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={RotateCcw}
                      disabled={isPreparing || validatingDir}
                      data-testid="voice-reset-dir-btn"
                      onClick={() => void handleResetDefaultDir()}
                    >
                      {t('settings.voice.dir.resetDefault')}
                    </Button>
                  )}
                  {backend?.revealDir && (
                    <Button size="sm" variant="ghost" onClick={() => void handleRevealDir()}>
                      {t('settings.voice.dir.reveal')}
                    </Button>
                  )}
                </div>
              </div>

              {/* Free space / validation feedback */}
              {dirDesc ? (
                <div
                  className={cx('voice-dir-feedback', dirDesc.tone === 'ok' ? 'is-ok' : 'is-bad')}
                  role={dirDesc.tone === 'danger' ? 'alert' : 'status'}
                  data-testid="voice-dir-validation"
                  data-valid={dirDesc.tone === 'ok' ? 'true' : 'false'}
                >
                  {dirDesc.tone === 'ok' ? <CheckCircle2 size={15} aria-hidden /> : <XCircle size={15} aria-hidden />}
                  <span>{t(dirDesc.key, dirDesc.vars)}</span>
                </div>
              ) : status.freeBytes !== null ? (
                <div className="voice-dir-meta" data-testid="voice-dir-free-space">
                  <HardDrive size={13} aria-hidden />
                  <span>
                    {t('settings.voice.dir.freeSpace', { free: formatSpeechBytes(status.freeBytes) })}
                    {status.installed ? ` · ${t('settings.voice.dir.installedSize', { size: formatSpeechBytes(status.installedBytes) })}` : ''}
                  </span>
                </div>
              ) : null}
            </div>

            {/* Download Source Selector (Auto / Hugging Face / HF-Mirror) */}
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">
                  {t('settings.voice.source.label')}
                  {savedSource && <span className="settings-saved">{t('settings.saved')}</span>}
                </span>
                <span className="settings-hint">
                  {effectiveSource === 'auto'
                    ? t('settings.voice.source.autoHint')
                    : effectiveSource === 'huggingface'
                      ? t('settings.voice.source.huggingfaceHint')
                      : t('settings.voice.source.hfMirrorHint')}
                </span>
              </div>
              <div className={cx('settings-row-ctl', isPreparing && 'voice-ctl-disabled')} data-testid="voice-download-source">
                <Segmented<VoiceDownloadSource>
                  label={t('settings.voice.source.label')}
                  value={effectiveSource}
                  options={[
                    { value: 'auto', label: t('settings.voice.source.auto') },
                    { value: 'huggingface', label: t('settings.voice.source.huggingface') },
                    { value: 'hf-mirror', label: t('settings.voice.source.hfMirror') },
                  ]}
                  onChange={(v) => void handleDownloadSourceChange(v)}
                />
              </div>
            </div>

            {/* Active Download Progress & Cancel */}
            {isPreparing && (
              <div className="voice-progress-box" role="status" aria-live="polite" data-testid="voice-progress-box">
                <div className="row between gap-2" style={{ alignItems: 'center' }}>
                  <div className="row gap-2" style={{ alignItems: 'center', minWidth: 0 }}>
                    <Loader2 size={15} className="spin" aria-hidden />
                    <strong className="clamp-1">
                      {status.phase === 'checking'
                        ? t('settings.voice.prog.checking')
                        : status.phase === 'verifying'
                          ? t('settings.voice.prog.verifying')
                          : t('settings.voice.prog.downloading', {
                              file: status.progress?.resource || 'model.int8.onnx',
                            })}
                    </strong>
                  </div>
                  <span className="voice-progress-pct">
                    {status.phase === 'downloading' ? `${status.progress?.pct ?? 0}%` : status.phase === 'verifying' ? '99%' : '…'}
                  </span>
                </div>
                <Progress
                  value={
                    status.phase === 'verifying'
                      ? 0.99
                      : status.phase === 'downloading'
                        ? Math.max(0.02, (status.progress?.pct ?? 0) / 100)
                        : 0.05
                  }
                />
                <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                  <span className="settings-hint">
                    {status.phase === 'downloading' && status.progress
                      ? t('settings.voice.prog.bytes', {
                          done: formatSpeechBytes(status.progress.completedBytes),
                          total: formatSpeechBytes(status.progress.totalBytes),
                          src: sourceDisplayName(status.progress.source ?? effectiveSource, t),
                        })
                      : t('settings.voice.prog.waitHint')}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid="voice-cancel-prepare-btn"
                    onClick={() => void handleCancelPrepare()}
                  >
                    {t('settings.voice.prog.cancel')}
                  </Button>
                </div>
              </div>
            )}

            {/* Failure Banner with Readable Reason + One-click Switch Source Retry */}
            {errDesc && status.error && (
              <div className="voice-error-box" role="alert" data-testid="voice-prepare-error">
                <div className="row gap-2" style={{ alignItems: 'flex-start' }}>
                  <AlertTriangle size={16} aria-hidden className="voice-err-ic" />
                  <div className="stack gap-2 grow" style={{ minWidth: 0 }}>
                    <strong>{t('settings.voice.err.title')}</strong>
                    <p className="settings-hint" style={{ margin: 0 }}>{t(errDesc.key, errDesc.vars)}</p>
                    <div className="row gap-2 wrap">
                      <Button
                        size="sm"
                        variant="primary"
                        icon={RefreshCw}
                        disabled={!canPrepare}
                        data-testid="voice-retry-btn"
                        onClick={() => void handlePrepare()}
                      >
                        {t('settings.voice.err.retry')}
                      </Button>
                      {errDesc.canSwitchSource && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!canPrepare}
                          data-testid="voice-switch-retry-btn"
                          onClick={() => void handlePrepare(altSource)}
                        >
                          {t('settings.voice.err.switchAndRetry', {
                            src: sourceDisplayName(altSource, t),
                          })}
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Ready Banner OR Primary "Download & Prepare" CTA */}
            {status.installed && !isPreparing ? (
              <div className="voice-ready-box" role="status" data-testid="voice-ready-box">
                <div className="row gap-2" style={{ alignItems: 'flex-start' }}>
                  <CheckCircle2 size={17} className="voice-ok-ic" aria-hidden />
                  <div className="stack gap-2 grow" style={{ minWidth: 0 }}>
                    <strong>{t('settings.voice.ready.title')}</strong>
                    <p className="settings-hint" style={{ margin: 0 }}>
                      {t('settings.voice.ready.sub', {
                        size: formatSpeechBytes(status.installedBytes),
                        dir: effectiveModelDir || '—',
                      })}
                    </p>
                    <div className="row gap-2 wrap">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={RefreshCw}
                        disabled={busyAction}
                        onClick={() => void refreshStatus(false)}
                      >
                        {t('settings.voice.ready.recheck')}
                      </Button>
                      {backend?.revealDir && (
                        <Button size="sm" variant="ghost" icon={FolderOpen} onClick={() => void handleRevealDir()}>
                          {t('settings.voice.dir.reveal')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="danger"
                        icon={Trash2}
                        disabled={busyAction}
                        data-testid="voice-delete-models-btn"
                        onClick={() => setConfirmDelete(true)}
                      >
                        {t('settings.voice.deleteModels')}
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            ) : !isPreparing && !errDesc ? (
              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                <Button
                  variant="primary"
                  icon={Download}
                  disabled={!canPrepare}
                  data-testid="voice-prepare-btn"
                  onClick={() => void handlePrepare()}
                >
                  {t('settings.voice.prepareBtn')}
                </Button>
                <span className="settings-hint">
                  {t('settings.voice.prepareNote', {
                    src: sourceDisplayName(effectiveSource, t),
                  })}
                </span>
              </div>
            ) : null}

            {/* Collapsible 4-step preparation timeline */}
            <details
              className="voice-steps-fold"
              open={stepsOpen}
              onToggle={(e) => setStepsOpen((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary>{t('settings.voice.steps.summary')}</summary>
              <ol className="voice-steps-list">
                {prepareSteps.map((step, i) => (
                  <li key={step.id} className={cx('voice-step-item', `is-${step.state}`)}>
                    <span className="voice-step-badge" aria-hidden>{i + 1}</span>
                    <span>{t(`settings.voice.steps.${step.id}`)}</span>
                  </li>
                ))}
              </ol>
            </details>
          </Card>

          {/* Card C: Component Running Status & Switches */}
          <Card className="settings-card" data-testid="voice-components-card">
            <SectionHeader
              title={t('settings.voice.components.title')}
              sub={t('settings.voice.components.sub')}
            />

            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">
                  <Dot state={effectiveEnabled ? 'ok' : 'offline'} />
                  <span>{t('settings.voice.components.feature')}</span>
                </span>
                <span className="settings-hint">{t('settings.voice.components.featureHint')}</span>
              </div>
              <div className="settings-row-ctl">
                <Switch
                  checked={effectiveEnabled}
                  onChange={(v) => void handleToggleEnabled(v)}
                  label={t('settings.voice.components.feature')}
                />
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">
                  <Dot state={status.installed ? 'ok' : isPreparing ? 'working' : status.phase === 'failed' ? 'danger' : 'warn'} />
                  <span>{t('settings.voice.components.model')}</span>
                </span>
                <span className="settings-hint">
                  {status.installed
                    ? t('settings.voice.components.modelReady', { size: formatSpeechBytes(status.installedBytes) })
                    : isPreparing
                      ? t('settings.voice.components.modelDownloading', { pct: status.progress?.pct ?? 0 })
                      : t('settings.voice.components.modelUnprepared')}
                </span>
              </div>
              <div className="settings-row-ctl">
                <Pill tone={status.installed ? 'ok' : isPreparing ? 'accent' : status.phase === 'failed' ? 'danger' : undefined}>
                  {status.installed
                    ? t('settings.voice.components.verified')
                    : isPreparing
                      ? `${status.progress?.pct ?? 0}%`
                      : t('settings.voice.components.notInstalled')}
                </Pill>
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">
                  <Dot state={status.workerRunning ? 'ok' : status.installed ? 'idle' : 'offline'} />
                  <span>{t('settings.voice.components.worker')}</span>
                </span>
                <span className="settings-hint">
                  {status.workerRunning
                    ? t('settings.voice.components.workerRunning')
                    : status.installed
                      ? t('settings.voice.components.workerStandby')
                      : t('settings.voice.components.workerStopped')}
                </span>
              </div>
              <div className="settings-row-ctl">
                {status.workerRunning && backend ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={Cpu}
                    disabled={busyAction}
                    data-testid="voice-unload-worker-btn"
                    onClick={() => void handleUnloadWorker()}
                  >
                    {t('settings.voice.components.unloadBtn')}
                  </Button>
                ) : (
                  <Pill tone={status.installed ? 'info' : undefined}>
                    {status.installed ? t('settings.voice.components.standbyBadge') : t('settings.voice.components.idleBadge')}
                  </Pill>
                )}
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">
                  <Dot state={status.micPermission === 'granted' || meterState === 'live' ? 'ok' : status.micPermission === 'denied' || meterState === 'denied' ? 'danger' : 'warn'} />
                  <span>{t('settings.voice.components.mic')}</span>
                </span>
                <span className="settings-hint">
                  {status.micPermission === 'granted' || meterState === 'live'
                    ? t('settings.voice.components.micGranted')
                    : status.micPermission === 'denied' || meterState === 'denied'
                      ? t('settings.voice.components.micDenied')
                      : t('settings.voice.components.micPrompt')}
                </span>
              </div>
              <div className="settings-row-ctl">
                {status.micPermission !== 'granted' && meterState !== 'live' && (
                  <Button size="sm" variant="secondary" onClick={() => void handleRequestMic()}>
                    {t('settings.voice.components.micGrantBtn')}
                  </Button>
                )}
              </div>
            </div>

            <div className="voice-privacy-note">
              <ShieldCheck size={15} strokeWidth={1.9} aria-hidden />
              <span>{t('settings.voice.privacyNote')}</span>
            </div>
          </Card>
        </>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title={t('settings.voice.deleteConfirm.title')}
        body={t('settings.voice.deleteConfirm.body', { dir: effectiveModelDir || '—' })}
        confirmLabel={t('settings.voice.deleteConfirm.ok')}
        danger
        onConfirm={() => void handleDeleteModels()}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  )
}
