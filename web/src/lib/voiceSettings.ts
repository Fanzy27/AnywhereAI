/**
 * Unified voice input configuration controller & pure helpers for desktop (Electron `window.aaSpeech`)
 * and mobile/web (self-hosted AnywhereAI Hub `/api/v1/speech/*` + local `prefs.ts`).
 *
 * Guarantees:
 * - Opt-in disabled by default (`enabled: false`): no model download or worker boot until enabled.
 * - Zero paid or third-party cloud speech services are ever referenced or called.
 * - Live microphone level preview uses Web Audio AnalyserNode only and releases every track &
 *   AudioContext immediately on device change, hide, disable, or unmount.
 */
import { getHub, hubClient, isApiError } from './api'
import {
  electronSpeech,
  type ElectronSpeechBridge,
  type ElectronSpeechStatus,
  type LocalSpeechError,
  type LocalSpeechPhase,
  type LocalSpeechProgress,
  type SpeechConfigPatch,
  type SpeechDirValidation,
  type SpeechDownloadSource,
} from './native'
import {
  DEFAULT_VOICE_INPUT_PREFS,
  VOICE_DOWNLOAD_SOURCES,
  VOICE_LANGUAGES,
  getPrefs,
  setPrefs,
  type VoiceDownloadSource,
  type VoiceInputPrefs,
  type VoiceLanguage,
} from '../pages/settings/prefs'

export type VoiceBackendKind = 'electron' | 'hub' | 'none'

export interface ManagedVoiceStatus {
  readonly backend: VoiceBackendKind
  readonly available: boolean
  readonly enabled: boolean
  readonly workerRunning: boolean
  readonly service: 'sensevoice-int8'
  readonly phase: LocalSpeechPhase
  readonly language: VoiceLanguage
  readonly downloadSource: VoiceDownloadSource
  readonly inputDeviceId: string
  readonly autoPromptDownload: boolean
  readonly modelDir: string
  readonly defaultModelDir: string
  readonly customModelDir: string
  readonly installed: boolean
  readonly installedBytes: number
  readonly freeBytes: number | null
  readonly modelSizeMb: number
  readonly recommendedDiskMb: number
  readonly estimatedRamMb: number
  readonly maxAudioBytes: number
  readonly maxDurationSeconds: number
  readonly micPermission?: 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'
  readonly progress?: LocalSpeechProgress
  readonly error?: LocalSpeechError
}

export interface VoiceBackendClient {
  readonly kind: VoiceBackendKind
  status(signal?: AbortSignal): Promise<ManagedVoiceStatus>
  configure(patch: SpeechConfigPatch): Promise<ManagedVoiceStatus>
  validateDir(dirPath: string): Promise<SpeechDirValidation>
  pickDir?(): Promise<{ cancelled: boolean; validation?: SpeechDirValidation }>
  revealDir?(): Promise<{ revealed: boolean; path: string }>
  requestMicPermission?(): Promise<{ granted: boolean; status: string }>
  prepare(opts?: { downloadSource?: SpeechDownloadSource; modelDir?: string }): Promise<ManagedVoiceStatus>
  cancelPrepare(): Promise<ManagedVoiceStatus>
  unload(): Promise<ManagedVoiceStatus>
  deleteModels(): Promise<ManagedVoiceStatus>
  onStatus?(cb: (status: ManagedVoiceStatus) => void): () => void
}

export interface InputDeviceOption {
  readonly deviceId: string
  readonly label: string
  readonly isDefault?: boolean
  readonly unavailable?: boolean
}

export interface VoicePrepareStepItem {
  readonly id: 'check' | 'download' | 'verify' | 'ready'
  readonly state: 'pending' | 'active' | 'done' | 'error'
}

export class VoiceBackendError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'VoiceBackendError'
    this.code = code
  }
}

function normLang(raw?: string): VoiceLanguage {
  if (!raw) return 'auto'
  const lower = raw.trim().toLowerCase()
  if ((VOICE_LANGUAGES as readonly string[]).includes(lower)) return lower as VoiceLanguage
  const head = lower.split(/[-_]/)[0] ?? ''
  return (VOICE_LANGUAGES as readonly string[]).includes(head) ? (head as VoiceLanguage) : 'auto'
}

function normSource(raw?: string): VoiceDownloadSource {
  if (!raw) return 'auto'
  const lower = raw.trim().toLowerCase()
  return (VOICE_DOWNLOAD_SOURCES as readonly string[]).includes(lower) ? (lower as VoiceDownloadSource) : 'auto'
}

export function normalizeBackendStatus(
  raw: Partial<ElectronSpeechStatus> & { available: boolean; phase: LocalSpeechPhase; modelSizeMb: number },
  backend: VoiceBackendKind,
  fallbackPrefs: VoiceInputPrefs = getPrefs().voiceInput,
): ManagedVoiceStatus {
  return {
    backend,
    available: Boolean(raw.available),
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : fallbackPrefs.enabled,
    workerRunning: Boolean(raw.workerRunning),
    service: 'sensevoice-int8',
    phase: raw.phase,
    language: normLang(raw.language ?? fallbackPrefs.language),
    downloadSource: normSource(raw.downloadSource ?? fallbackPrefs.downloadSource),
    inputDeviceId: typeof raw.inputDeviceId === 'string' ? raw.inputDeviceId : fallbackPrefs.inputDeviceId,
    autoPromptDownload: typeof raw.autoPromptDownload === 'boolean' ? raw.autoPromptDownload : fallbackPrefs.autoPromptDownload,
    modelDir: typeof raw.modelDir === 'string' ? raw.modelDir : fallbackPrefs.modelDir,
    defaultModelDir: typeof raw.defaultModelDir === 'string' ? raw.defaultModelDir : '',
    customModelDir: typeof raw.customModelDir === 'string' ? raw.customModelDir : '',
    installed: Boolean(raw.installed),
    installedBytes: typeof raw.installedBytes === 'number' && Number.isFinite(raw.installedBytes) ? raw.installedBytes : 0,
    freeBytes: typeof raw.freeBytes === 'number' && Number.isFinite(raw.freeBytes) ? raw.freeBytes : null,
    modelSizeMb: typeof raw.modelSizeMb === 'number' && raw.modelSizeMb > 0 ? raw.modelSizeMb : 241,
    recommendedDiskMb: typeof raw.recommendedDiskMb === 'number' && raw.recommendedDiskMb > 0 ? raw.recommendedDiskMb : 1024,
    estimatedRamMb: typeof raw.estimatedRamMb === 'number' && raw.estimatedRamMb > 0 ? raw.estimatedRamMb : 1024,
    maxAudioBytes: typeof raw.maxAudioBytes === 'number' && raw.maxAudioBytes > 0 ? raw.maxAudioBytes : 4 * 1024 * 1024,
    maxDurationSeconds: typeof raw.maxDurationSeconds === 'number' && raw.maxDurationSeconds > 0 ? raw.maxDurationSeconds : 120,
    ...(raw.micPermission ? { micPermission: raw.micPermission } : {}),
    ...(raw.progress ? { progress: raw.progress } : {}),
    ...(raw.error ? { error: raw.error } : {}),
  }
}

export function offlineVoiceStatus(prefs: VoiceInputPrefs = getPrefs().voiceInput): ManagedVoiceStatus {
  return {
    backend: 'none',
    available: false,
    enabled: prefs.enabled,
    workerRunning: false,
    service: 'sensevoice-int8',
    phase: 'unavailable',
    language: prefs.language,
    downloadSource: prefs.downloadSource,
    inputDeviceId: prefs.inputDeviceId,
    autoPromptDownload: prefs.autoPromptDownload,
    modelDir: prefs.modelDir,
    defaultModelDir: '',
    customModelDir: prefs.modelDir,
    installed: false,
    installedBytes: 0,
    freeBytes: null,
    modelSizeMb: 241,
    recommendedDiskMb: 1024,
    estimatedRamMb: 1024,
    maxAudioBytes: 4 * 1024 * 1024,
    maxDurationSeconds: 120,
  }
}

/** Persist partial updates into `prefs.voiceInput` without touching unrelated user preferences. */
export function updateVoicePrefs(patch: Partial<VoiceInputPrefs>, flashId?: string): VoiceInputPrefs {
  const prev = getPrefs().voiceInput ?? DEFAULT_VOICE_INPUT_PREFS
  const next: VoiceInputPrefs = { ...prev, ...patch }
  setPrefs({ voiceInput: next }, flashId)
  return next
}

/** Merge authoritative Electron / Hub speech status back into local `prefs.voiceInput` (preserving client mic/service). */
export function mergeBackendStatusToVoicePrefs(
  status: ManagedVoiceStatus,
  opts?: { syncEnabled?: boolean },
): VoiceInputPrefs {
  const prev = getPrefs().voiceInput ?? DEFAULT_VOICE_INPUT_PREFS
  const patch: Partial<VoiceInputPrefs> = {
    language: status.language,
    downloadSource: status.downloadSource,
    modelDir: status.customModelDir,
    autoPromptDownload: status.autoPromptDownload,
  }
  if (opts?.syncEnabled !== false) {
    patch.enabled = status.enabled
  }
  if (status.backend === 'electron' && status.inputDeviceId && !prev.inputDeviceId) {
    patch.inputDeviceId = status.inputDeviceId
  }
  return updateVoicePrefs(patch)
}

function unwrapIpc<T>(res: { ok: true; value: T } | { ok: false; error: { code: string; message?: string } }): T {
  if (res.ok) return res.value
  throw new VoiceBackendError(res.error.code || 'E_SPEECH_FAILED', res.error.message || 'Speech operation failed')
}

export function createElectronVoiceBackendClient(bridge: ElectronSpeechBridge): VoiceBackendClient {
  return {
    kind: 'electron',
    async status() {
      return normalizeBackendStatus(unwrapIpc(await bridge.status()), 'electron')
    },
    async configure(patch) {
      if (!bridge.configure) throw new VoiceBackendError('E_SPEECH_UNAVAILABLE', 'Speech configuration IPC unavailable')
      return normalizeBackendStatus(unwrapIpc(await bridge.configure(patch)), 'electron')
    },
    async validateDir(dirPath) {
      if (!bridge.validateDir) throw new VoiceBackendError('E_SPEECH_UNAVAILABLE', 'Directory validation IPC unavailable')
      return unwrapIpc(await bridge.validateDir(dirPath))
    },
    async pickDir() {
      if (!bridge.pickDir) throw new VoiceBackendError('E_SPEECH_UNAVAILABLE', 'Folder picker IPC unavailable')
      return unwrapIpc(await bridge.pickDir())
    },
    async revealDir() {
      if (!bridge.revealDir) throw new VoiceBackendError('E_SPEECH_UNAVAILABLE', 'Reveal directory IPC unavailable')
      return unwrapIpc(await bridge.revealDir())
    },
    async requestMicPermission() {
      return unwrapIpc(await bridge.requestMicPermission())
    },
    async prepare(opts) {
      return normalizeBackendStatus(unwrapIpc(await bridge.prepare(opts)), 'electron')
    },
    async cancelPrepare() {
      return normalizeBackendStatus(unwrapIpc(await bridge.cancelPrepare()), 'electron')
    },
    async unload() {
      if (!bridge.unload) throw new VoiceBackendError('E_SPEECH_UNAVAILABLE', 'Unload worker IPC unavailable')
      return normalizeBackendStatus(unwrapIpc(await bridge.unload()), 'electron')
    },
    async deleteModels() {
      if (!bridge.deleteModels) throw new VoiceBackendError('E_SPEECH_UNAVAILABLE', 'Delete models IPC unavailable')
      return normalizeBackendStatus(unwrapIpc(await bridge.deleteModels()), 'electron')
    },
    onStatus(cb) {
      return bridge.onStatus((raw) => cb(normalizeBackendStatus(raw, 'electron')))
    },
  }
}

export function createHubVoiceBackendClient(): VoiceBackendClient {
  const wrap = async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (err) {
      if (isApiError(err)) throw new VoiceBackendError(err.code, err.message)
      throw new VoiceBackendError('E_NETWORK', err instanceof Error ? err.message : 'Network error')
    }
  }
  return {
    kind: 'hub',
    status: (signal) => wrap(async () => normalizeBackendStatus(
      await hubClient.request<ElectronSpeechStatus>('GET', '/api/v1/speech/status', { signal, retries: 0, timeoutMs: 8_000 }),
      'hub',
    )),
    configure: (patch) => wrap(async () => normalizeBackendStatus(
      await hubClient.request<ElectronSpeechStatus>('POST', '/api/v1/speech/config', {
        body: {
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.language !== undefined ? { language: patch.language } : {}),
          ...(patch.downloadSource !== undefined ? { downloadSource: patch.downloadSource } : {}),
          ...(patch.modelDir !== undefined ? { modelDir: patch.modelDir } : {}),
          ...(patch.autoPromptDownload !== undefined ? { autoPromptDownload: patch.autoPromptDownload } : {}),
        },
        timeoutMs: 10_000,
      }),
      'hub',
    )),
    validateDir: (dirPath) => wrap(() =>
      hubClient.request<SpeechDirValidation>('POST', '/api/v1/speech/validate-dir', { body: { path: dirPath }, timeoutMs: 8_000 }),
    ),
    prepare: (opts) => wrap(async () => normalizeBackendStatus(
      await hubClient.request<ElectronSpeechStatus>('POST', '/api/v1/speech/prepare', {
        body: opts ? {
          ...(opts.downloadSource !== undefined ? { downloadSource: opts.downloadSource } : {}),
          ...(opts.modelDir !== undefined ? { modelDir: opts.modelDir } : {}),
        } : {},
        timeoutMs: 12_000,
      }),
      'hub',
    )),
    cancelPrepare: () => wrap(async () => normalizeBackendStatus(
      await hubClient.request<ElectronSpeechStatus>('POST', '/api/v1/speech/cancel-prepare', { timeoutMs: 6_000 }),
      'hub',
    )),
    unload: () => wrap(async () => normalizeBackendStatus(
      await hubClient.request<ElectronSpeechStatus>('POST', '/api/v1/speech/unload', { timeoutMs: 6_000 }),
      'hub',
    )),
    deleteModels: () => wrap(async () => normalizeBackendStatus(
      await hubClient.request<ElectronSpeechStatus>('POST', '/api/v1/speech/delete-models', { timeoutMs: 12_000 }),
      'hub',
    )),
  }
}

export function resolveVoiceBackendClient(live: boolean): VoiceBackendClient | null {
  const bridge = electronSpeech()
  if (bridge && typeof bridge.configure === 'function') {
    return createElectronVoiceBackendClient(bridge)
  }
  if (live && getHub()) {
    return createHubVoiceBackendClient()
  }
  return null
}

/** Human-readable storage size (MB / GB) for disk space & download progress. */
export function formatSpeechBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes === 0) return '0 MB'
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1) return `${gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)} GB`
  const mb = bytes / (1024 * 1024)
  if (mb >= 0.1) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`
  const kb = bytes / 1024
  return `${Math.max(1, Math.round(kb))} KB`
}

/** Estimate first-time model preparation window from model size (pure deterministic helper). */
export function estimateFirstPrepareRange(modelSizeMb: number): { minMinutes: number; maxMinutes: number } {
  const mb = Math.max(100, modelSizeMb || 241)
  if (mb <= 320) return { minMinutes: 1, maxMinutes: 3 }
  if (mb <= 700) return { minMinutes: 2, maxMinutes: 6 }
  return { minMinutes: 4, maxMinutes: 12 }
}

/** Derive the 4 preparation pipeline steps from the current status phase. */
export function deriveVoicePrepareSteps(status: Pick<ManagedVoiceStatus, 'phase' | 'installed' | 'error'>): VoicePrepareStepItem[] {
  const { phase, installed, error } = status
  if (phase === 'standby' || phase === 'waking' || phase === 'ready' || installed) {
    return [
      { id: 'check', state: 'done' },
      { id: 'download', state: 'done' },
      { id: 'verify', state: 'done' },
      { id: 'ready', state: 'done' },
    ]
  }
  if (phase === 'checking') {
    return [
      { id: 'check', state: 'active' },
      { id: 'download', state: 'pending' },
      { id: 'verify', state: 'pending' },
      { id: 'ready', state: 'pending' },
    ]
  }
  if (phase === 'downloading') {
    return [
      { id: 'check', state: 'done' },
      { id: 'download', state: 'active' },
      { id: 'verify', state: 'pending' },
      { id: 'ready', state: 'pending' },
    ]
  }
  if (phase === 'verifying') {
    return [
      { id: 'check', state: 'done' },
      { id: 'download', state: 'done' },
      { id: 'verify', state: 'active' },
      { id: 'ready', state: 'pending' },
    ]
  }
  if (phase === 'failed') {
    const code = error?.code ?? ''
    if (code.startsWith('E_SPEECH_DIR_')) {
      return [
        { id: 'check', state: 'error' },
        { id: 'download', state: 'pending' },
        { id: 'verify', state: 'pending' },
        { id: 'ready', state: 'pending' },
      ]
    }
    if (code === 'E_SPEECH_INTEGRITY') {
      return [
        { id: 'check', state: 'done' },
        { id: 'download', state: 'done' },
        { id: 'verify', state: 'error' },
        { id: 'ready', state: 'pending' },
      ]
    }
    return [
      { id: 'check', state: 'done' },
      { id: 'download', state: 'error' },
      { id: 'verify', state: 'pending' },
      { id: 'ready', state: 'pending' },
    ]
  }
  return [
    { id: 'check', state: 'pending' },
    { id: 'download', state: 'pending' },
    { id: 'verify', state: 'pending' },
    { id: 'ready', state: 'pending' },
  ]
}

export function isPreparingVoicePhase(phase: LocalSpeechPhase): boolean {
  return phase === 'checking' || phase === 'downloading' || phase === 'verifying'
}

export function suggestAlternateDownloadSource(current?: SpeechDownloadSource): SpeechDownloadSource {
  if (current === 'huggingface') return 'hf-mirror'
  if (current === 'hf-mirror') return 'huggingface'
  return 'hf-mirror'
}

/**
 * Reconcile browser-enumerated audio input devices with the user's saved selection:
 * - Always places System Default first (showing active default hardware label if available).
 * - Preserves a disconnected saved device as a disabled "(Unavailable)" option so selection never vanishes silently.
 */
export function reconcileInputDevices(
  rawDevices: ReadonlyArray<{ kind: string; deviceId: string; label?: string }>,
  selectedDeviceId: string,
  lastKnownLabel: string,
  labels: {
    defaultPlain: string
    defaultWithName: (name: string) => string
    unnamed: (index: number) => string
    unavailable: (name: string) => string
  },
): { options: InputDeviceOption[]; selectedUnavailable: boolean } {
  const inputs = rawDevices.filter((d) => d.kind === 'audioinput')
  const defaultEntry = inputs.find((d) => d.deviceId === 'default')
  const cleanDefaultName = defaultEntry?.label
    ? defaultEntry.label.replace(/^Default\s*-\s*/i, '').replace(/^默认\s*-\s*/, '').trim()
    : ''

  const options: InputDeviceOption[] = [
    {
      deviceId: '',
      label: cleanDefaultName ? labels.defaultWithName(cleanDefaultName) : labels.defaultPlain,
      isDefault: true,
    },
  ]

  const seen = new Set<string>(['', 'default', 'communications'])
  let idx = 0
  for (const d of inputs) {
    if (!d.deviceId || seen.has(d.deviceId)) continue
    seen.add(d.deviceId)
    idx += 1
    options.push({
      deviceId: d.deviceId,
      label: d.label?.trim() || labels.unnamed(idx),
    })
  }

  let selectedUnavailable = false
  if (selectedDeviceId && !options.some((o) => o.deviceId === selectedDeviceId)) {
    selectedUnavailable = true
    options.push({
      deviceId: selectedDeviceId,
      label: labels.unavailable(lastKnownLabel || selectedDeviceId.slice(0, 16)),
      unavailable: true,
    })
  }
  return { options, selectedUnavailable }
}

/** Map a backend directory validation result to an i18n key + params for clean UI rendering. */
export function describeDirValidation(
  val: SpeechDirValidation,
): { tone: 'ok' | 'danger'; key: string; vars?: Record<string, string | number> } {
  if (val.ok) {
    if (val.alreadyInstalled) {
      return {
        tone: 'ok',
        key: 'settings.voice.dir.okInstalled',
        vars: { free: formatSpeechBytes(val.freeBytes) },
      }
    }
    return {
      tone: 'ok',
      key: 'settings.voice.dir.okWritable',
      vars: {
        free: formatSpeechBytes(val.freeBytes),
        rec: formatSpeechBytes(val.recommendedBytes),
      },
    }
  }
  switch (val.errorCode) {
    case 'E_SPEECH_DIR_NOT_DIR':
      return { tone: 'danger', key: 'settings.voice.dir.errNotDir' }
    case 'E_SPEECH_DIR_NOT_WRITABLE':
      return { tone: 'danger', key: 'settings.voice.dir.errNotWritable' }
    case 'E_SPEECH_DIR_NO_SPACE':
      return {
        tone: 'danger',
        key: 'settings.voice.dir.errNoSpace',
        vars: {
          free: formatSpeechBytes(val.freeBytes),
          rec: formatSpeechBytes(val.recommendedBytes),
        },
      }
    default:
      return { tone: 'danger', key: 'settings.voice.dir.errInvalid' }
  }
}

/** Map a structured LocalSpeechError to a localized i18n key + interpolation vars. */
export function describeVoiceError(
  err: LocalSpeechError,
): { key: string; vars: Record<string, string | number>; canSwitchSource: boolean } {
  const file = err.resource || 'SenseVoice'
  const host = err.host || (err.source === 'huggingface' ? 'huggingface.co' : err.source === 'hf-mirror' ? 'hf-mirror.com' : '')
  const status = err.httpStatus ?? ''
  switch (err.code) {
    case 'E_SPEECH_DIR_INVALID':
      return { key: 'settings.voice.err.dirInvalid', vars: {}, canSwitchSource: false }
    case 'E_SPEECH_DIR_NOT_DIR':
      return { key: 'settings.voice.err.dirNotDir', vars: {}, canSwitchSource: false }
    case 'E_SPEECH_DIR_NOT_WRITABLE':
      return { key: 'settings.voice.err.dirNotWritable', vars: {}, canSwitchSource: false }
    case 'E_SPEECH_DIR_NO_SPACE':
      return { key: 'settings.voice.err.dirNoSpace', vars: {}, canSwitchSource: false }
    case 'E_SPEECH_INTEGRITY':
      return { key: 'settings.voice.err.integrity', vars: { file, host }, canSwitchSource: true }
    case 'E_SPEECH_DOWNLOAD_HTTP':
      return { key: 'settings.voice.err.http', vars: { file, host, status: status || 'HTTP' }, canSwitchSource: true }
    case 'E_SPEECH_DOWNLOAD_TIMEOUT':
      return { key: 'settings.voice.err.timeout', vars: { file, host }, canSwitchSource: true }
    case 'E_SPEECH_DOWNLOAD_TLS':
      return { key: 'settings.voice.err.tls', vars: { file, host }, canSwitchSource: true }
    case 'E_SPEECH_DOWNLOAD_NETWORK':
      return { key: 'settings.voice.err.network', vars: { file, host }, canSwitchSource: true }
    case 'E_SPEECH_UNAVAILABLE':
      return { key: 'settings.voice.err.unavailable', vars: {}, canSwitchSource: false }
    default:
      return { key: 'settings.voice.err.generic', vars: { detail: err.message || err.code }, canSwitchSource: true }
  }
}

export interface MicLevelPreviewHandle {
  stop(): void
}

/**
 * Live Web Audio microphone level preview for the Voice Input settings panel.
 * Releases microphone tracks and AudioContext deterministically on stop, even if `getUserMedia` resolves late.
 */
export function startMicLevelPreview(opts: {
  readonly deviceId: string
  readonly onLevel: (level: number) => void
  readonly onState: (state: 'starting' | 'live' | 'denied' | 'missing' | 'unsupported') => void
  readonly onDevicesChanged?: () => void
}): MicLevelPreviewHandle {
  if (
    typeof navigator === 'undefined'
    || !navigator.mediaDevices
    || typeof navigator.mediaDevices.getUserMedia !== 'function'
  ) {
    opts.onState('unsupported')
    return { stop: () => {} }
  }

  let disposed = false
  let stream: MediaStream | undefined
  let ctx: AudioContext | undefined
  let rafId = 0

  const stop = () => {
    if (disposed) return
    disposed = true
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop() } catch { /* ignore */ }
      }
      stream = undefined
    }
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => {})
      ctx = undefined
    }
    opts.onLevel(0)
  }

  opts.onState('starting')
  const audioConstraint: MediaTrackConstraints = opts.deviceId
    ? { deviceId: { exact: opts.deviceId }, echoCancellation: true, noiseSuppression: true }
    : { echoCancellation: true, noiseSuppression: true }

  void navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: false }).then((acquired) => {
    if (disposed) {
      for (const track of acquired.getTracks()) {
        try { track.stop() } catch { /* ignore */ }
      }
      return
    }
    stream = acquired
    opts.onDevicesChanged?.()
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) {
      opts.onState('live')
      return
    }
    try {
      ctx = new AudioCtx()
      void ctx.resume?.().catch(() => {})
      const source = ctx.createMediaStreamSource(acquired)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      const buf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4))
      let lastTick = 0
      opts.onState('live')
      const tick = (now: number) => {
        if (disposed) return
        if (now - lastTick >= 50) {
          lastTick = now
          try {
            analyser.getFloatTimeDomainData(buf)
            let sum = 0
            for (let i = 0; i < buf.length; i++) {
              const s = buf[i]!
              sum += s * s
            }
            const rms = Math.min(1, Math.sqrt(sum / buf.length) * 4.2)
            opts.onLevel(rms)
          } catch {
            opts.onLevel(0)
          }
        }
        rafId = requestAnimationFrame(tick)
      }
      rafId = requestAnimationFrame(tick)
    } catch {
      opts.onState('live')
    }
  }).catch((err: unknown) => {
    if (disposed) return
    const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name ?? '') : ''
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      opts.onState('denied')
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
      opts.onState('missing')
    } else {
      opts.onState('unsupported')
    }
  })

  return { stop }
}
