/**
 * Composer voice input controller, modelled on DSH (`client-ui-voice-input`) and DS-Bot (`composer.js`).
 *
 * Lifecycle:
 *   idle -> (preparing ->) requesting -> recording -> transcribing -> idle | feedback
 *
 * Privacy & routing:
 * - Zero paid or third-party cloud speech services are ever called.
 * - Desktop App (Electron): uses bundled local SenseVoice ONNX + Silero VAD via `window.aaSpeech`
 *   over authenticated loopback. Audio NEVER leaves the computer.
 * - Mobile App (Capacitor iOS/Android):
 *   1. Priority 1: native OS strictly on-device recognizer via `AnywhereSpeech` plugin
 *      (iOS `requiresOnDeviceRecognition = true`; Android 13+ `createOnDeviceSpeechRecognizer`).
 *      Audio NEVER leaves the phone.
 *   2. Priority 2: when the phone lacks an offline OS speech pack, falls back to user's own
 *      self-hosted AnywhereAI Hub (`/api/v1/speech/*`) if the Hub has local SenseVoice enabled.
 *      Audio only goes to user's own Hub, never to third-party clouds.
 *   3. Otherwise refuses third-party cloud fallback and displays an actionable hint.
 * - Web Browser: keeps built-in `SpeechRecognition` (preferring Chrome `processLocally` when
 *   available); if the browser lacks Web Speech and user's own Hub has local SenseVoice, uses Hub.
 * - All resources (tracks, AudioContext, timers, native listeners, worker requests) are released
 *   through one idempotent disposal path on stop, cancel, session switch, tab hide, Escape, or unmount.
 */
import { getHub, hubClient, isApiError } from '../../lib/api'
import {
  capacitorSpeech,
  electronSpeech,
  kind as runtimeKindOf,
  type CapacitorSpeechPlugin,
  type ElectronSpeechBridge,
  type ElectronSpeechStatus,
  type LocalSpeechPhase,
} from '../../lib/native'
import {
  AudioCaptureError,
  startWavRecording,
  type StartWavRecordingOptions,
  type WavRecorderHandle,
} from './audioCapture'

export type VoicePhase = 'idle' | 'preparing' | 'requesting' | 'recording' | 'transcribing' | 'feedback'

export type VoiceFailureKind =
  | 'disabled'
  | 'insecure_context'
  | 'unsupported'
  | 'capacitor_unsupported'
  | 'electron_unavailable'
  | 'model_unprepared'
  | 'on_device_unavailable'
  | 'too_large'
  | 'permission'
  | 'device_missing'
  | 'silent'
  | 'interrupted'
  | 'network'
  | 'language_unsupported'
  | 'failed'

export interface VoiceFailure {
  readonly kind: VoiceFailureKind
  readonly detail?: string
  readonly retryable: boolean
  readonly prepareTarget?: 'electron' | 'hub'
  readonly modelSizeMb?: number
  readonly autoPromptDownload?: boolean
}

export interface VoicePrepareProgress {
  readonly target: 'electron' | 'hub'
  readonly phase: 'checking' | 'downloading' | 'verifying' | 'waking'
  readonly pct?: number
}

export interface VoiceInsertionSpan {
  readonly baseText: string
  readonly start: number
  readonly end: number
}

export type VoiceInsertResult =
  | { readonly ok: true; readonly text: string; readonly caret: number }
  | { readonly ok: false; readonly pending: string }

export interface VoiceSessionCallbacks {
  onPhase(phase: Exclude<VoicePhase, 'idle'>): void
  onInterim(text: string): void
  onComplete(text: string): void
  onFailure(failure: VoiceFailure): void
  onPrepareProgress?(progress: VoicePrepareProgress): void
}

export interface VoiceSessionController {
  /** Finish capture, flush final transcript, and release resources. */
  stop(): void
  /** Abort capture immediately without inserting any text. */
  cancel(): void
  /** Live measured RMS microphone level in [0, 1], or 0 when metering is not active. */
  amplitude(): number
  /** True when live microphone level metering is attached. */
  hasMeter(): boolean
}

export interface VoiceStartOptions {
  readonly lang: 'zh' | 'en'
  readonly mobile: boolean
  readonly callbacks: VoiceSessionCallbacks
  readonly env?: Partial<VoiceRuntimeEnv>
  /** Explicit opt-in flag from user settings; when false, refuses recording/model loading immediately. */
  readonly enabled?: boolean
  /** Chosen recognition service ('sensevoice-int8' or mobile on-device 'device-native'). */
  readonly service?: 'sensevoice-int8' | 'device-native'
  /** Explicit recognition language hint ('auto' | 'zh' | 'en' | 'yue' | 'ja' | 'ko'). */
  readonly speechLanguage?: string
  /** Explicit microphone deviceId (empty = system default). */
  readonly inputDeviceId?: string
  /** When true in web mode, forbids falling back to third-party cloud Web Speech API. */
  readonly strictLocalOnly?: boolean
}

export interface SpeechRecognitionAlternativeLike {
  readonly transcript?: string
}

export interface SpeechRecognitionResultLike {
  readonly isFinal?: boolean
  readonly length: number
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined
}

export interface SpeechRecognitionEventLike {
  readonly resultIndex?: number
  readonly results: ArrayLike<SpeechRecognitionResultLike>
}

export interface SpeechRecognitionErrorEventLike {
  readonly error?: string
  readonly message?: string
}

export interface SpeechRecognitionLike {
  lang: string
  interimResults: boolean
  continuous: boolean
  maxAlternatives?: number
  processLocally?: boolean
  onstart: (() => void) | null
  onsoundstart?: (() => void) | null
  onspeechstart?: (() => void) | null
  onresult: ((e: SpeechRecognitionEventLike) => void) | null
  onerror: ((e: SpeechRecognitionErrorEventLike) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

export interface SpeechRecognitionCtor {
  new (): SpeechRecognitionLike
  available?(options: { langs: string[]; processLocally?: boolean }): Promise<string>
}

export interface MediaTrackLike {
  stop(): void
  addEventListener?(type: string, listener: () => void, options?: { once?: boolean }): void
  removeEventListener?(type: string, listener: () => void): void
}

export interface MediaStreamLike {
  getTracks(): MediaTrackLike[]
  getAudioTracks?(): MediaTrackLike[]
}

export interface AnalyserLike {
  fftSize: number
  getFloatTimeDomainData(array: Float32Array<ArrayBuffer>): void
}

export interface AudioContextLike {
  state?: string
  createAnalyser(): AnalyserLike
  createMediaStreamSource(stream: MediaStreamLike): { connect(node: AnalyserLike): void }
  resume?(): Promise<void>
  close(): Promise<void>
}

export interface HubSpeechStatus {
  readonly available: boolean
  readonly enabled?: boolean
  readonly autoPromptDownload?: boolean
  readonly language?: string
  readonly phase: LocalSpeechPhase
  readonly modelSizeMb: number
  readonly maxAudioBytes: number
  readonly maxDurationSeconds: number
  readonly progress?: {
    readonly resource: string
    readonly completedBytes: number
    readonly totalBytes: number
    readonly pct: number
  }
  readonly error?: { readonly code: string; readonly message: string }
}

export interface HubSpeechTransport {
  status(signal?: AbortSignal): Promise<HubSpeechStatus>
  prepare(signal?: AbortSignal): Promise<HubSpeechStatus>
  cancelPrepare(): Promise<HubSpeechStatus>
  transcribe(
    input: { audioBase64: string; language?: string },
    signal?: AbortSignal,
  ): Promise<{ text: string; audioSeconds: number; inferenceSeconds: number }>
}

export interface VoiceRuntimeEnv {
  readonly isSecureContext: boolean
  readonly runtimeKind: 'electron' | 'capacitor' | 'web'
  readonly speechCtor?: SpeechRecognitionCtor
  readonly mediaDevices?: { getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStreamLike> }
  readonly createAudioContext?: () => AudioContextLike
  readonly electronSpeech?: ElectronSpeechBridge
  readonly capacitorSpeech?: CapacitorSpeechPlugin
  readonly hubSpeech?: HubSpeechTransport
  readonly startWavRecording?: (opts: StartWavRecordingOptions) => Promise<WavRecorderHandle>
  readonly maxDurationMs: number
  readonly stopFlushTimeoutMs: number
  readonly hubPollIntervalMs?: number
}

/** Optional external/local STT provider hook. */
export interface VoiceEngineProvider {
  readonly id: string
  start(options: VoiceStartOptions): VoiceSessionController
}

let customEngine: VoiceEngineProvider | null = null

/** Register (or clear with null) a custom speech recognition engine that takes precedence over built-in engines. */
export function registerVoiceEngine(engine: VoiceEngineProvider | null): void {
  customEngine = engine
}

export function getRegisteredVoiceEngine(): VoiceEngineProvider | null {
  return customEngine
}

export const DEFAULT_MAX_VOICE_DURATION_MS = 120_000
export const DEFAULT_STOP_FLUSH_TIMEOUT_MS = 2_500
const DEFAULT_HUB_POLL_INTERVAL_MS = 500

export function resolveSpeechCtor(win: unknown = typeof window === 'undefined' ? undefined : window): SpeechRecognitionCtor | undefined {
  if (!win || typeof win !== 'object') return undefined
  const w = win as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition
}

export function defaultHubSpeechTransport(): HubSpeechTransport | undefined {
  if (!getHub()) return undefined
  return {
    status: (signal) => hubClient.request<HubSpeechStatus>('GET', '/api/v1/speech/status', { signal, retries: 0, timeoutMs: 5_000 }),
    prepare: (signal) => hubClient.request<HubSpeechStatus>('POST', '/api/v1/speech/prepare', { signal, timeoutMs: 10_000 }),
    cancelPrepare: () => hubClient.request<HubSpeechStatus>('POST', '/api/v1/speech/cancel-prepare', { timeoutMs: 5_000 }),
    transcribe: (input, signal) => hubClient.request<{ text: string; audioSeconds: number; inferenceSeconds: number }>('POST', '/api/v1/speech/transcribe', { body: input, signal, timeoutMs: 65_000 }),
  }
}

export function defaultVoiceRuntimeEnv(): VoiceRuntimeEnv {
  const hasWindow = typeof window !== 'undefined'
  const hasNav = typeof navigator !== 'undefined'
  const AudioCtx = hasWindow
    ? ((window as unknown as { AudioContext?: new () => AudioContextLike; webkitAudioContext?: new () => AudioContextLike }).AudioContext
      ?? (window as unknown as { webkitAudioContext?: new () => AudioContextLike }).webkitAudioContext)
    : undefined
  return {
    isSecureContext: hasWindow ? window.isSecureContext !== false : true,
    runtimeKind: hasWindow ? runtimeKindOf() : 'web',
    speechCtor: resolveSpeechCtor(),
    mediaDevices: hasNav && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function'
      ? { getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c) as unknown as Promise<MediaStreamLike> }
      : undefined,
    createAudioContext: AudioCtx ? () => new AudioCtx() : undefined,
    electronSpeech: electronSpeech(),
    capacitorSpeech: capacitorSpeech(),
    hubSpeech: defaultHubSpeechTransport(),
    startWavRecording,
    maxDurationMs: DEFAULT_MAX_VOICE_DURATION_MS,
    stopFlushTimeoutMs: DEFAULT_STOP_FLUSH_TIMEOUT_MS,
    hubPollIntervalMs: DEFAULT_HUB_POLL_INTERVAL_MS,
  }
}

export function voiceFailureKey(kind: VoiceFailureKind): string {
  switch (kind) {
    case 'disabled': return 'cx.voice.err.disabled'
    case 'insecure_context': return 'cx.voice.err.insecure'
    case 'unsupported': return 'cx.voice.err.unsupported'
    case 'capacitor_unsupported': return 'cx.voice.err.capacitorUnsupported'
    case 'electron_unavailable': return 'cx.voice.err.electronUnavailable'
    case 'model_unprepared': return 'cx.voice.err.modelUnprepared'
    case 'on_device_unavailable': return 'cx.voice.err.onDeviceUnavailable'
    case 'too_large': return 'cx.voice.err.tooLarge'
    case 'permission': return 'cx.voice.err.permission'
    case 'device_missing': return 'cx.voice.err.deviceMissing'
    case 'silent': return 'cx.voice.err.silent'
    case 'interrupted': return 'cx.voice.err.interrupted'
    case 'network': return 'cx.voice.err.network'
    case 'language_unsupported': return 'cx.voice.err.language'
    case 'failed': return 'cx.voice.err.failed'
  }
}

export function classifyMediaError(
  error: unknown,
  runtimeKind: 'electron' | 'capacitor' | 'web',
  opts?: { localSpeechEnabled?: boolean },
): VoiceFailure {
  const name = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name ?? '') : ''
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    if (runtimeKind === 'electron' && !opts?.localSpeechEnabled) {
      return { kind: 'electron_unavailable', detail: message || name, retryable: false }
    }
    return { kind: 'permission', detail: message || name, retryable: true }
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return { kind: 'device_missing', detail: message || name, retryable: true }
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return { kind: 'interrupted', detail: message || name, retryable: true }
  }
  return { kind: 'failed', detail: message || name || undefined, retryable: true }
}

export function classifySpeechError(errorCode: string, runtimeKind: 'electron' | 'capacitor' | 'web', message?: string): VoiceFailure {
  const code = (errorCode || '').toLowerCase()
  switch (code) {
    case 'no-speech':
    case 'silent':
      return { kind: 'silent', retryable: true }
    case 'not-allowed':
    case 'permission':
      return runtimeKind === 'electron'
        ? { kind: 'electron_unavailable', detail: message || code, retryable: false }
        : { kind: 'permission', detail: message || code, retryable: true }
    case 'service-not-allowed':
      return runtimeKind === 'electron'
        ? { kind: 'electron_unavailable', detail: message || code, retryable: false }
        : { kind: 'permission', detail: message || code, retryable: true }
    case 'audio-capture':
    case 'device_missing':
      return { kind: 'device_missing', detail: message || code, retryable: true }
    case 'network':
      return runtimeKind === 'electron'
        ? { kind: 'electron_unavailable', detail: message || code, retryable: false }
        : { kind: 'network', detail: message || code, retryable: true }
    case 'language-not-supported':
    case 'language_unsupported':
      return { kind: 'language_unsupported', detail: message || code, retryable: false }
    case 'on_device_unavailable':
      return { kind: 'on_device_unavailable', detail: message || code, retryable: false }
    case 'aborted':
    case 'interrupted':
      return { kind: 'interrupted', detail: message || code, retryable: true }
    default:
      return { kind: 'failed', detail: message || code || undefined, retryable: true }
  }
}

function mapBackendSpeechError(
  code: string | undefined,
  message: string | undefined,
  target: 'electron' | 'hub',
  modelSizeMb?: number,
): VoiceFailure {
  switch (code) {
    case 'E_SPEECH_DISABLED':
      return { kind: 'disabled', detail: message, retryable: false }
    case 'E_SPEECH_UNPREPARED':
      return { kind: 'model_unprepared', prepareTarget: target, modelSizeMb, detail: message, retryable: false }
    case 'E_SPEECH_EMPTY':
      return { kind: 'silent', detail: message, retryable: true }
    case 'E_SPEECH_TOO_LARGE':
      return { kind: 'too_large', detail: message, retryable: true }
    case 'E_SPEECH_UNAVAILABLE':
      return { kind: target === 'electron' ? 'electron_unavailable' : 'on_device_unavailable', detail: message, retryable: false }
    case 'E_ABORTED':
      return { kind: 'interrupted', detail: message, retryable: true }
    case 'E_NETWORK':
    case 'E_TIMEOUT':
    case 'E_OUTCOME_UNKNOWN':
      return { kind: 'network', detail: message, retryable: true }
    default:
      return { kind: 'failed', detail: message || code, retryable: true }
  }
}

function extractPluginErrorCode(err: unknown): { code: string; message?: string } {
  if (!err || typeof err !== 'object') return { code: 'failed', message: typeof err === 'string' ? err : undefined }
  const obj = err as { code?: unknown; message?: unknown }
  const code = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim().toLowerCase() : 'failed'
  const message = typeof obj.message === 'string' && obj.message.trim() ? obj.message.trim() : undefined
  return { code, message }
}

const ASCII_WORD_TAIL = /[A-Za-z0-9]$/
const ASCII_WORD_HEAD = /^[A-Za-z0-9]/

function smartGlue(left: string, right: string): string {
  if (!left || !right) return ''
  if (/\s$/.test(left) || /^\s/.test(right)) return ''
  if (ASCII_WORD_TAIL.test(left) && ASCII_WORD_HEAD.test(right)) return ' '
  return ''
}

export function joinSpeechSegments(segments: readonly string[]): string {
  let out = ''
  for (const raw of segments) {
    const piece = raw.trim()
    if (!piece) continue
    out += smartGlue(out, piece) + piece
  }
  return out
}

/**
 * Rebuild cumulative final and interim transcript from a SpeechRecognitionResultList.
 * Rebuilding from 0..length avoids missed `resultIndex` jumps and guards against
 * duplicate trailing segments emitted by some mobile Chromium builds.
 */
export function collectRecognitionTranscript(results: ArrayLike<SpeechRecognitionResultLike>): {
  finalText: string
  interimText: string
  combined: string
} {
  const finals: string[] = []
  const interims: string[] = []
  for (let i = 0; i < results.length; i++) {
    const item = results[i]
    const raw = item?.[0]?.transcript ?? ''
    const piece = raw.trim()
    if (!piece) continue
    if (item?.isFinal) {
      const prev = finals[finals.length - 1]
      if (prev && piece === prev) continue
      finals.push(piece)
    } else {
      interims.push(piece)
    }
  }
  const finalText = joinSpeechSegments(finals)
  const interimText = joinSpeechSegments(interims)
  const combined = joinSpeechSegments(interimText && !finalText.endsWith(interimText) ? [finalText, interimText] : [finalText])
  return { finalText, interimText, combined }
}

/**
 * Insert a completed transcript into the composer draft.
 * Mirrors DSH's draft-conflict protection: if the user edited the draft while recording or transcribing,
 * the transcript is kept as `pending` instead of overwriting their edits (unless `forceInsert` is true).
 */
export function insertVoiceTranscript(
  currentText: string,
  span: VoiceInsertionSpan,
  transcript: string,
  forceInsert = false,
): VoiceInsertResult {
  const clean = transcript.trim()
  if (!clean) return { ok: false, pending: '' }
  if (!forceInsert && currentText !== span.baseText) {
    return { ok: false, pending: clean }
  }
  const start = Math.max(0, Math.min(currentText.length, span.start))
  const end = Math.max(start, Math.min(currentText.length, span.end))
  const before = currentText.slice(0, start)
  const after = currentText.slice(end)
  const lead = smartGlue(before, clean)
  const trail = smartGlue(clean, after)
  const next = before + lead + clean + trail + after
  const caret = before.length + lead.length + clean.length
  return { ok: true, text: next, caret }
}

export function formatVoiceElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return `${min}:${sec < 10 ? '0' : ''}${sec}`
}

const NOOP_CONTROLLER: VoiceSessionController = {
  stop: () => {},
  cancel: () => {},
  amplitude: () => 0,
  hasMeter: () => false,
}

function isPreparingPhase(phase: LocalSpeechPhase): phase is 'checking' | 'downloading' | 'verifying' {
  return phase === 'checking' || phase === 'downloading' || phase === 'verifying'
}

function isReadyPhase(phase: LocalSpeechPhase): boolean {
  return phase === 'standby' || phase === 'waking' || phase === 'ready'
}

export interface VoicePrepareController {
  cancel(): void
}

/**
 * Download and verify the local SenseVoice ONNX model either inside Electron desktop
 * or on the user's own self-hosted AnywhereAI Hub.
 */
export function prepareVoiceModel(options: {
  readonly target: 'electron' | 'hub'
  readonly onProgress: (progress: VoicePrepareProgress) => void
  readonly onReady: () => void
  readonly onFailure: (failure: VoiceFailure) => void
  readonly env?: Partial<VoiceRuntimeEnv>
}): VoicePrepareController {
  const env: VoiceRuntimeEnv = { ...defaultVoiceRuntimeEnv(), ...(options.env ?? {}) }
  let cancelled = false
  let settled = false
  let unsub: (() => void) | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  const ac = new AbortController()

  const cleanup = () => {
    if (pollTimer !== undefined) { clearTimeout(pollTimer); pollTimer = undefined }
    if (unsub) { try { unsub() } catch { /* ignore */ } unsub = undefined }
  }

  const finishReady = () => {
    if (settled || cancelled) return
    settled = true
    cleanup()
    options.onReady()
  }

  const finishFailure = (failure: VoiceFailure) => {
    if (settled || cancelled) return
    settled = true
    cleanup()
    options.onFailure(failure)
  }

  if (options.target === 'electron') {
    const bridge = env.electronSpeech
    if (!bridge) {
      finishFailure({ kind: 'electron_unavailable', retryable: false })
      return { cancel: () => {} }
    }
    options.onProgress({ target: 'electron', phase: 'checking' })
    unsub = bridge.onStatus((snap) => {
      if (cancelled || settled) return
      if (isPreparingPhase(snap.phase)) {
        options.onProgress({ target: 'electron', phase: snap.phase, pct: snap.progress?.pct })
      } else if (snap.phase === 'waking') {
        options.onProgress({ target: 'electron', phase: 'waking' })
      }
    })
    void bridge.prepare().then((res) => {
      if (cancelled || settled) return
      if (res.ok && isReadyPhase(res.value.phase)) {
        finishReady()
        return
      }
      if (!res.ok) {
        if (res.error.code === 'E_ABORTED') return
        finishFailure(mapBackendSpeechError(res.error.code, res.error.message, 'electron'))
        return
      }
      finishFailure({ kind: 'failed', detail: res.value.error?.message, retryable: true })
    }).catch((err) => {
      if (cancelled || settled) return
      finishFailure({ kind: 'failed', detail: err instanceof Error ? err.message : String(err), retryable: true })
    })
    return {
      cancel: () => {
        if (cancelled) return
        cancelled = true
        settled = true
        cleanup()
        void bridge.cancelPrepare().catch(() => {})
      },
    }
  }

  // target === 'hub'
  const hub = env.hubSpeech
  if (!hub) {
    finishFailure({ kind: 'on_device_unavailable', retryable: false })
    return { cancel: () => {} }
  }
  const pollMs = env.hubPollIntervalMs ?? DEFAULT_HUB_POLL_INTERVAL_MS
  options.onProgress({ target: 'hub', phase: 'checking' })

  const pollHub = async () => {
    if (cancelled || settled) return
    try {
      const st = await hub.status(ac.signal)
      if (cancelled || settled) return
      if (!st.available) {
        finishFailure({ kind: 'on_device_unavailable', retryable: false })
        return
      }
      if (isReadyPhase(st.phase)) {
        finishReady()
        return
      }
      if (isPreparingPhase(st.phase)) {
        options.onProgress({ target: 'hub', phase: st.phase, pct: st.progress?.pct })
        pollTimer = setTimeout(() => { void pollHub() }, pollMs)
        return
      }
      if (st.phase === 'failed') {
        finishFailure(mapBackendSpeechError(st.error?.code, st.error?.message, 'hub', st.modelSizeMb))
        return
      }
      // Cancelled / reverted to unprepared
      finishFailure({ kind: 'interrupted', retryable: true })
    } catch (err) {
      if (cancelled || settled) return
      if (isApiError(err)) {
        finishFailure(mapBackendSpeechError(err.code, err.message, 'hub'))
        return
      }
      finishFailure({ kind: 'network', detail: err instanceof Error ? err.message : String(err), retryable: true })
    }
  }

  void hub.prepare(ac.signal).then((st) => {
    if (cancelled || settled) return
    if (!st.available) {
      finishFailure({ kind: 'on_device_unavailable', retryable: false })
      return
    }
    if (isReadyPhase(st.phase)) {
      finishReady()
      return
    }
    if (isPreparingPhase(st.phase)) {
      options.onProgress({ target: 'hub', phase: st.phase, pct: st.progress?.pct })
      pollTimer = setTimeout(() => { void pollHub() }, pollMs)
      return
    }
    finishFailure(mapBackendSpeechError(st.error?.code, st.error?.message, 'hub', st.modelSizeMb))
  }).catch((err) => {
    if (cancelled || settled) return
    if (isApiError(err)) {
      finishFailure(mapBackendSpeechError(err.code, err.message, 'hub'))
      return
    }
    finishFailure({ kind: 'network', detail: err instanceof Error ? err.message : String(err), retryable: true })
  })

  return {
    cancel: () => {
      if (cancelled) return
      cancelled = true
      settled = true
      ac.abort()
      cleanup()
      void hub.cancelPrepare().catch(() => {})
    },
  }
}

/**
 * Electron desktop local on-device voice session (`window.aaSpeech` + SenseVoice ONNX).
 * Recorded audio never leaves this machine.
 */
export function startElectronLocalVoiceSession(
  options: VoiceStartOptions,
  envInput?: VoiceRuntimeEnv,
): VoiceSessionController {
  const env: VoiceRuntimeEnv = envInput ?? { ...defaultVoiceRuntimeEnv(), ...(options.env ?? {}) }
  const { callbacks, lang } = options
  const bridge = env.electronSpeech
  if (!bridge) {
    callbacks.onFailure({ kind: 'electron_unavailable', retryable: false })
    return NOOP_CONTROLLER
  }

  let cancelled = false
  let settled = false
  let inPreparing = false
  let inTranscribing = false
  let userStopped = false
  let recorder: WavRecorderHandle | undefined
  let maxTimer: ReturnType<typeof setTimeout> | undefined
  let unsubStatus: (() => void) | undefined
  let knownModelSizeMb: number | undefined
  const ac = new AbortController()

  const clearTimers = () => {
    if (maxTimer !== undefined) { clearTimeout(maxTimer); maxTimer = undefined }
    if (unsubStatus) { try { unsubStatus() } catch { /* ignore */ } unsubStatus = undefined }
  }

  const settleFailure = (failure: VoiceFailure) => {
    if (settled || cancelled) return
    settled = true
    clearTimers()
    const rec = recorder
    recorder = undefined
    rec?.cancel()
    callbacks.onFailure(failure)
  }

  const finishRecordingAndTranscribe = async () => {
    if (settled || cancelled || userStopped) return
    userStopped = true
    clearTimers()
    const rec = recorder
    recorder = undefined
    if (!rec) {
      cancelled = true
      settled = true
      ac.abort()
      return
    }
    callbacks.onPhase('transcribing')
    inTranscribing = true
    let captured
    try {
      captured = await rec.stop()
    } catch (err) {
      inTranscribing = false
      if (cancelled || settled) return
      if (err instanceof AudioCaptureError) {
        if (err.code === 'aborted') return
        if (err.code === 'empty') { settleFailure({ kind: 'silent', retryable: true }); return }
        if (err.code === 'too_large') { settleFailure({ kind: 'too_large', retryable: true }); return }
      }
      settleFailure({ kind: 'failed', detail: err instanceof Error ? err.message : String(err), retryable: true })
      return
    }
    if (cancelled || settled) return
    const effectiveLang = options.speechLanguage ? options.speechLanguage : lang
    try {
      const tr = await bridge.transcribe({ audioBase64: captured.base64, language: effectiveLang })
      inTranscribing = false
      if (cancelled || settled) return
      if (!tr.ok) {
        if (tr.error.code === 'E_ABORTED') return
        settleFailure(mapBackendSpeechError(tr.error.code, tr.error.message, 'electron', knownModelSizeMb))
        return
      }
      const text = (tr.value.text ?? '').trim()
      if (!text) {
        settleFailure({ kind: 'silent', retryable: true })
        return
      }
      settled = true
      callbacks.onComplete(text)
    } catch (err) {
      inTranscribing = false
      if (cancelled || settled) return
      settleFailure({ kind: 'failed', detail: err instanceof Error ? err.message : String(err), retryable: true })
    }
  }

  const cancel = () => {
    if (cancelled) return
    cancelled = true
    settled = true
    ac.abort()
    clearTimers()
    const rec = recorder
    recorder = undefined
    rec?.cancel()
    if (inPreparing) void bridge.cancelPrepare().catch(() => {})
    if (inTranscribing) void bridge.cancelTranscribe().catch(() => {})
  }

  callbacks.onPhase('requesting')

  const launch = async () => {
    let st: ElectronSpeechStatus
    try {
      const res = await bridge.status()
      if (cancelled || settled) return
      if (!res.ok) {
        settleFailure(mapBackendSpeechError(res.error.code, res.error.message, 'electron'))
        return
      }
      st = res.value
    } catch (err) {
      if (cancelled || settled) return
      settleFailure({ kind: 'electron_unavailable', detail: err instanceof Error ? err.message : String(err), retryable: false })
      return
    }

    knownModelSizeMb = st.modelSizeMb
    if (st.enabled === false) {
      settleFailure({ kind: 'disabled', retryable: false })
      return
    }
    if (!st.available || st.phase === 'unavailable') {
      settleFailure({ kind: 'electron_unavailable', retryable: false })
      return
    }

    if (st.phase === 'unprepared' || st.phase === 'failed') {
      settleFailure({
        kind: 'model_unprepared',
        prepareTarget: 'electron',
        modelSizeMb: st.modelSizeMb,
        autoPromptDownload: st.autoPromptDownload !== false,
        detail: st.error?.message,
        retryable: false,
      })
      return
    }

    // If a download is already in flight, attach cleanly to its progress stream and continue once ready.
    if (isPreparingPhase(st.phase)) {
      inPreparing = true
      callbacks.onPhase('preparing')
      callbacks.onPrepareProgress?.({ target: 'electron', phase: st.phase, pct: st.progress?.pct })
      const readySnap = await new Promise<ElectronSpeechStatus | null>((resolve) => {
        unsubStatus = bridge.onStatus((snap) => {
          if (cancelled || settled) { resolve(null); return }
          if (isPreparingPhase(snap.phase)) {
            callbacks.onPrepareProgress?.({ target: 'electron', phase: snap.phase, pct: snap.progress?.pct })
            return
          }
          clearTimers()
          resolve(snap)
        })
      })
      inPreparing = false
      if (cancelled || settled || !readySnap) return
      if (!isReadyPhase(readySnap.phase)) {
        settleFailure(mapBackendSpeechError(readySnap.error?.code, readySnap.error?.message, 'electron', readySnap.modelSizeMb))
        return
      }
      st = readySnap
      callbacks.onPhase('requesting')
    }

    if (st.micPermission === 'denied' || st.micPermission === 'restricted') {
      settleFailure({ kind: 'permission', retryable: true })
      return
    }
    if (st.micPermission === 'not-determined' || st.micPermission === 'unknown') {
      try {
        const perm = await bridge.requestMicPermission()
        if (cancelled || settled) return
        if (!perm.ok || !perm.value.granted) {
          settleFailure({ kind: 'permission', retryable: true })
          return
        }
      } catch {
        if (cancelled || settled) return
        settleFailure({ kind: 'permission', retryable: true })
        return
      }
    }

    const startWav = env.startWavRecording ?? startWavRecording
    const chosenDeviceId = options.inputDeviceId || st.inputDeviceId || undefined
    let handle: WavRecorderHandle
    try {
      handle = await startWav({
        maxAudioBytes: st.maxAudioBytes,
        ...(chosenDeviceId ? { deviceId: chosenDeviceId } : {}),
        signal: ac.signal,
        onInterrupted: () => settleFailure({ kind: 'interrupted', retryable: true }),
      })
    } catch (err) {
      if (cancelled || settled) return
      if (err instanceof AudioCaptureError && err.code === 'aborted') return
      settleFailure(classifyMediaError(err, 'electron', { localSpeechEnabled: true }))
      return
    }
    if (cancelled || settled) {
      handle.cancel()
      return
    }
    recorder = handle
    callbacks.onPhase('recording')
    const limitMs = Math.min(env.maxDurationMs, Math.max(5_000, st.maxDurationSeconds * 1000))
    maxTimer = setTimeout(() => {
      maxTimer = undefined
      void finishRecordingAndTranscribe()
    }, limitMs)
  }

  void launch()

  return {
    stop: () => { void finishRecordingAndTranscribe() },
    cancel,
    amplitude: () => recorder?.amplitude() ?? 0,
    hasMeter: () => recorder?.hasMeter() ?? false,
  }
}

/**
 * Self-hosted AnywhereAI Hub local SenseVoice session (`/api/v1/speech/*`).
 * Audio is transmitted ONLY to the user's own Hub over authenticated HTTPS, never to third-party clouds.
 */
export function startHubVoiceSession(
  options: VoiceStartOptions,
  envInput?: VoiceRuntimeEnv,
  extras?: {
    fallbackKind?: 'on_device_unavailable' | 'unsupported' | 'capacitor_unsupported'
    ensureMicPermission?: () => Promise<boolean>
    skipInitialPhase?: boolean
  },
): VoiceSessionController {
  const env: VoiceRuntimeEnv = envInput ?? { ...defaultVoiceRuntimeEnv(), ...(options.env ?? {}) }
  const { callbacks, lang } = options
  const hub = env.hubSpeech
  const fallbackKind = extras?.fallbackKind ?? 'on_device_unavailable'
  if (!hub) {
    callbacks.onFailure({ kind: fallbackKind, retryable: false })
    return NOOP_CONTROLLER
  }
  if (!env.isSecureContext && env.runtimeKind === 'web') {
    callbacks.onFailure({ kind: 'insecure_context', retryable: false })
    return NOOP_CONTROLLER
  }

  let cancelled = false
  let settled = false
  let inPreparing = false
  let userStopped = false
  let recorder: WavRecorderHandle | undefined
  let maxTimer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let knownModelSizeMb: number | undefined
  const ac = new AbortController()

  const clearTimers = () => {
    if (maxTimer !== undefined) { clearTimeout(maxTimer); maxTimer = undefined }
    if (pollTimer !== undefined) { clearTimeout(pollTimer); pollTimer = undefined }
  }

  const settleFailure = (failure: VoiceFailure) => {
    if (settled || cancelled) return
    settled = true
    clearTimers()
    const rec = recorder
    recorder = undefined
    rec?.cancel()
    callbacks.onFailure(failure)
  }

  const finishRecordingAndTranscribe = async () => {
    if (settled || cancelled || userStopped) return
    userStopped = true
    clearTimers()
    const rec = recorder
    recorder = undefined
    if (!rec) {
      cancelled = true
      settled = true
      ac.abort()
      return
    }
    callbacks.onPhase('transcribing')
    let captured
    try {
      captured = await rec.stop()
    } catch (err) {
      if (cancelled || settled) return
      if (err instanceof AudioCaptureError) {
        if (err.code === 'aborted') return
        if (err.code === 'empty') { settleFailure({ kind: 'silent', retryable: true }); return }
        if (err.code === 'too_large') { settleFailure({ kind: 'too_large', retryable: true }); return }
      }
      settleFailure({ kind: 'failed', detail: err instanceof Error ? err.message : String(err), retryable: true })
      return
    }
    if (cancelled || settled) return
    const effectiveLang = options.speechLanguage ? options.speechLanguage : lang
    try {
      const tr = await hub.transcribe({ audioBase64: captured.base64, language: effectiveLang }, ac.signal)
      if (cancelled || settled) return
      const text = (tr.text ?? '').trim()
      if (!text) {
        settleFailure({ kind: 'silent', retryable: true })
        return
      }
      settled = true
      callbacks.onComplete(text)
    } catch (err) {
      if (cancelled || settled) return
      if (isApiError(err)) {
        if (err.code === 'E_ABORTED') return
        settleFailure(mapBackendSpeechError(err.code, err.message, 'hub', knownModelSizeMb))
        return
      }
      settleFailure({ kind: 'network', detail: err instanceof Error ? err.message : String(err), retryable: true })
    }
  }

  const cancel = () => {
    if (cancelled) return
    cancelled = true
    settled = true
    ac.abort()
    clearTimers()
    const rec = recorder
    recorder = undefined
    rec?.cancel()
    if (inPreparing) void hub.cancelPrepare().catch(() => {})
  }

  if (!extras?.skipInitialPhase) callbacks.onPhase('requesting')

  const launch = async () => {
    let st: HubSpeechStatus
    try {
      st = await hub.status(ac.signal)
    } catch {
      if (cancelled || settled) return
      settleFailure({ kind: fallbackKind, retryable: false })
      return
    }
    if (cancelled || settled) return
    knownModelSizeMb = st.modelSizeMb
    if (st.enabled === false) {
      settleFailure({ kind: 'disabled', retryable: false })
      return
    }
    if (!st.available || st.phase === 'unavailable') {
      settleFailure({ kind: fallbackKind, retryable: false })
      return
    }
    if (st.phase === 'unprepared' || st.phase === 'failed') {
      settleFailure({
        kind: 'model_unprepared',
        prepareTarget: 'hub',
        modelSizeMb: st.modelSizeMb,
        autoPromptDownload: st.autoPromptDownload !== false,
        detail: st.error?.message,
        retryable: false,
      })
      return
    }

    if (isPreparingPhase(st.phase)) {
      inPreparing = true
      callbacks.onPhase('preparing')
      callbacks.onPrepareProgress?.({ target: 'hub', phase: st.phase, pct: st.progress?.pct })
      const pollMs = env.hubPollIntervalMs ?? DEFAULT_HUB_POLL_INTERVAL_MS
      while (!cancelled && !settled && isPreparingPhase(st.phase)) {
        await new Promise<void>((r) => { pollTimer = setTimeout(r, pollMs) })
        pollTimer = undefined
        if (cancelled || settled) return
        try {
          st = await hub.status(ac.signal)
        } catch (err) {
          inPreparing = false
          if (cancelled || settled) return
          settleFailure({ kind: 'network', detail: err instanceof Error ? err.message : String(err), retryable: true })
          return
        }
        if (isPreparingPhase(st.phase)) {
          callbacks.onPrepareProgress?.({ target: 'hub', phase: st.phase, pct: st.progress?.pct })
        }
      }
      inPreparing = false
      if (cancelled || settled) return
      if (!isReadyPhase(st.phase)) {
        settleFailure(mapBackendSpeechError(st.error?.code, st.error?.message, 'hub', st.modelSizeMb))
        return
      }
      callbacks.onPhase('requesting')
    }

    if (extras?.ensureMicPermission) {
      try {
        const granted = await extras.ensureMicPermission()
        if (cancelled || settled) return
        if (!granted) {
          settleFailure({ kind: 'permission', retryable: true })
          return
        }
      } catch (err) {
        if (cancelled || settled) return
        const { code, message } = extractPluginErrorCode(err)
        settleFailure(classifySpeechError(code === 'failed' ? 'permission' : code, env.runtimeKind, message))
        return
      }
    }

    const startWav = env.startWavRecording ?? startWavRecording
    const chosenDeviceId = options.inputDeviceId || undefined
    let handle: WavRecorderHandle
    try {
      handle = await startWav({
        maxAudioBytes: st.maxAudioBytes,
        ...(chosenDeviceId ? { deviceId: chosenDeviceId } : {}),
        signal: ac.signal,
        onInterrupted: () => settleFailure({ kind: 'interrupted', retryable: true }),
      })
    } catch (err) {
      if (cancelled || settled) return
      if (err instanceof AudioCaptureError && err.code === 'aborted') return
      settleFailure(classifyMediaError(err, env.runtimeKind, { localSpeechEnabled: true }))
      return
    }
    if (cancelled || settled) {
      handle.cancel()
      return
    }
    recorder = handle
    callbacks.onPhase('recording')
    const limitMs = Math.min(env.maxDurationMs, Math.max(5_000, st.maxDurationSeconds * 1000))
    maxTimer = setTimeout(() => {
      maxTimer = undefined
      void finishRecordingAndTranscribe()
    }, limitMs)
  }

  void launch()

  return {
    stop: () => { void finishRecordingAndTranscribe() },
    cancel,
    amplitude: () => recorder?.amplitude() ?? 0,
    hasMeter: () => recorder?.hasMeter() ?? false,
  }
}

/**
 * Capacitor mobile App voice session:
 * 1. Native on-device OS recognizer (`AnywhereSpeech` plugin) — audio never leaves the phone.
 * 2. Fallback to user's own self-hosted AnywhereAI Hub when OS lacks an offline speech pack.
 * 3. Never calls third-party cloud speech services.
 */
export function startCapacitorVoiceSession(
  options: VoiceStartOptions,
  envInput?: VoiceRuntimeEnv,
): VoiceSessionController {
  const env: VoiceRuntimeEnv = envInput ?? { ...defaultVoiceRuntimeEnv(), ...(options.env ?? {}) }
  const { callbacks, lang } = options
  const plugin = env.capacitorSpeech

  if (!plugin) {
    if (env.hubSpeech) {
      return startHubVoiceSession(options, env, { fallbackKind: 'capacitor_unsupported' })
    }
    callbacks.onFailure({ kind: 'capacitor_unsupported', retryable: false })
    return NOOP_CONTROLLER
  }

  let cancelled = false
  let settled = false
  let started = false
  let userStopped = false
  let latestPartial = ''
  let latestLevel = 0
  let hasNativeMeter = false
  let maxTimer: ReturnType<typeof setTimeout> | undefined
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let delegatedHubCtrl: VoiceSessionController | undefined
  const listenerHandles: Array<Promise<{ remove: () => void | Promise<void> }>> = []

  const clearTimers = () => {
    if (maxTimer !== undefined) { clearTimeout(maxTimer); maxTimer = undefined }
    if (flushTimer !== undefined) { clearTimeout(flushTimer); flushTimer = undefined }
  }

  const removeListeners = () => {
    while (listenerHandles.length) {
      const h = listenerHandles.pop()
      void h?.then((sub) => sub?.remove?.()).catch(() => {})
    }
  }

  const settleFailure = (failure: VoiceFailure) => {
    if (settled || cancelled) return
    settled = true
    clearTimers()
    removeListeners()
    callbacks.onFailure(failure)
  }

  const settleComplete = (raw: string) => {
    if (settled || cancelled) return
    const text = raw.trim()
    if (!text) {
      settleFailure({ kind: 'silent', retryable: true })
      return
    }
    settled = true
    clearTimers()
    removeListeners()
    callbacks.onComplete(text)
  }

  const fallbackToOwnHub = () => {
    if (settled || cancelled) return
    clearTimers()
    removeListeners()
    if (!env.hubSpeech) {
      settleFailure({ kind: 'on_device_unavailable', retryable: false })
      return
    }
    delegatedHubCtrl = startHubVoiceSession(options, env, {
      fallbackKind: 'on_device_unavailable',
      skipInitialPhase: true,
      ensureMicPermission: async () => {
        const res = await plugin.requestMicrophonePermission()
        return Boolean(res?.granted)
      },
    })
  }

  const requestStop = () => {
    if (delegatedHubCtrl) { delegatedHubCtrl.stop(); return }
    if (settled || cancelled || userStopped) return
    userStopped = true
    if (maxTimer !== undefined) { clearTimeout(maxTimer); maxTimer = undefined }
    if (!started) {
      cancelled = true
      settled = true
      removeListeners()
      void plugin.cancel().catch(() => {})
      return
    }
    callbacks.onPhase('transcribing')
    void plugin.stop().catch(() => {})
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      if (latestPartial.trim()) settleComplete(latestPartial)
      else settleFailure({ kind: 'silent', retryable: true })
    }, env.stopFlushTimeoutMs)
  }

  const cancel = () => {
    if (delegatedHubCtrl) { delegatedHubCtrl.cancel(); delegatedHubCtrl = undefined }
    if (cancelled) return
    cancelled = true
    settled = true
    clearTimers()
    removeListeners()
    void plugin.cancel().catch(() => {})
  }

  callbacks.onPhase('requesting')

  const launch = async () => {
    const recLang = resolveBcp47Locale(lang, options.speechLanguage)
    let caps
    try {
      caps = await plugin.getCapabilities({ language: recLang })
    } catch {
      if (cancelled || settled) return
      fallbackToOwnHub()
      return
    }
    if (cancelled || settled) return

    if (caps && caps.hasMicrophone === false) {
      settleFailure({ kind: 'device_missing', retryable: true })
      return
    }

    if (!caps?.onDeviceAvailable) {
      fallbackToOwnHub()
      return
    }

    const markStarted = () => {
      if (started || cancelled || settled) return
      started = true
      callbacks.onPhase('recording')
      maxTimer = setTimeout(() => {
        maxTimer = undefined
        requestStop()
      }, env.maxDurationMs)
    }

    try {
      listenerHandles.push(Promise.resolve(plugin.addListener('speechReady', () => {
        if (!cancelled && !settled) markStarted()
      })))
      listenerHandles.push(Promise.resolve(plugin.addListener('speechLevel', (ev: { level?: number }) => {
        if (cancelled || settled) return
        const v = typeof ev?.level === 'number' && Number.isFinite(ev.level) ? ev.level : 0
        latestLevel = Math.max(0, Math.min(1, v))
        hasNativeMeter = true
      })))
      listenerHandles.push(Promise.resolve(plugin.addListener('speechPartial', (ev: { text?: string }) => {
        if (cancelled || settled) return
        markStarted()
        const piece = typeof ev?.text === 'string' ? ev.text.trim() : ''
        if (piece) {
          latestPartial = piece
          callbacks.onInterim(piece)
        }
      })))
      listenerHandles.push(Promise.resolve(plugin.addListener('speechResult', (ev: { text?: string }) => {
        if (cancelled || settled) return
        const piece = typeof ev?.text === 'string' ? ev.text.trim() : ''
        settleComplete(piece || latestPartial)
      })))
      listenerHandles.push(Promise.resolve(plugin.addListener('speechError', (ev: { code?: string; message?: string }) => {
        if (cancelled || settled) return
        const code = String(ev?.code ?? 'failed').toLowerCase()
        if (code === 'on_device_unavailable' && !latestPartial.trim()) {
          fallbackToOwnHub()
          return
        }
        if (code === 'silent' && latestPartial.trim()) {
          settleComplete(latestPartial)
          return
        }
        settleFailure(classifySpeechError(code, 'capacitor', ev?.message))
      })))
    } catch {
      fallbackToOwnHub()
      return
    }

    try {
      await plugin.start({ language: recLang })
      if (cancelled || settled) {
        void plugin.cancel().catch(() => {})
        return
      }
      markStarted()
    } catch (err) {
      if (cancelled || settled) return
      const { code, message } = extractPluginErrorCode(err)
      if (code === 'on_device_unavailable') {
        fallbackToOwnHub()
        return
      }
      settleFailure(classifySpeechError(code, 'capacitor', message))
    }
  }

  void launch()

  return {
    stop: requestStop,
    cancel,
    amplitude: () => (delegatedHubCtrl ? delegatedHubCtrl.amplitude() : latestLevel),
    hasMeter: () => (delegatedHubCtrl ? delegatedHubCtrl.hasMeter() : hasNativeMeter),
  }
}

function resolveBcp47Locale(lang: 'zh' | 'en', speechLanguage?: string): string {
  switch ((speechLanguage || '').toLowerCase()) {
    case 'zh': return 'zh-CN'
    case 'en': return 'en-US'
    case 'yue': return 'zh-HK'
    case 'ja': return 'ja-JP'
    case 'ko': return 'ko-KR'
    default: return lang === 'zh' ? 'zh-CN' : 'en-US'
  }
}

/**
 * Start one voice dictation session.
 * Automatically routes to the best privacy-preserving engine for the current runtime:
 * opt-in check -> custom provider -> Electron local SenseVoice -> Capacitor on-device / own-Hub -> own-Hub SenseVoice (or strictly-local browser SpeechRecognition).
 * Never sends audio to any paid or third-party cloud speech service.
 */
export function startVoiceSession(options: VoiceStartOptions): VoiceSessionController {
  if (options.enabled === false) {
    options.callbacks.onFailure({ kind: 'disabled', retryable: false })
    return NOOP_CONTROLLER
  }
  if (customEngine) return customEngine.start(options)
  const env: VoiceRuntimeEnv = { ...defaultVoiceRuntimeEnv(), ...(options.env ?? {}) }

  if (env.electronSpeech) {
    return startElectronLocalVoiceSession(options, env)
  }
  if (env.capacitorSpeech || env.runtimeKind === 'capacitor') {
    if (options.service === 'sensevoice-int8' && env.hubSpeech) {
      const plugin = env.capacitorSpeech
      return startHubVoiceSession(options, env, {
        fallbackKind: 'on_device_unavailable',
        ...(plugin ? {
          ensureMicPermission: async () => Boolean((await plugin.requestMicrophonePermission())?.granted),
        } : {}),
      })
    }
    return startCapacitorVoiceSession(options, env)
  }
  if (env.isSecureContext && env.hubSpeech) {
    return startHubVoiceSession(options, env, { fallbackKind: 'on_device_unavailable' })
  }
  if (!env.speechCtor && env.isSecureContext && env.hubSpeech) {
    return startHubVoiceSession(options, env, { fallbackKind: 'unsupported' })
  }
  return startBrowserVoiceSession(options)
}

export function startBrowserVoiceSession(options: VoiceStartOptions): VoiceSessionController {
  const env: VoiceRuntimeEnv = { ...defaultVoiceRuntimeEnv(), ...(options.env ?? {}) }
  const { callbacks, lang, mobile } = options

  if (!env.isSecureContext) {
    callbacks.onFailure({ kind: 'insecure_context', retryable: false })
    return NOOP_CONTROLLER
  }

  const Ctor = env.speechCtor
  if (!Ctor) {
    callbacks.onFailure({
      kind: env.runtimeKind === 'capacitor' ? 'capacitor_unsupported' : 'unsupported',
      retryable: false,
    })
    return NOOP_CONTROLLER
  }

  let disposed = false
  let settled = false
  let userStopped = false
  let cancelled = false
  let started = false
  let stream: MediaStreamLike | undefined
  let audioCtx: AudioContextLike | undefined
  let analyser: AnalyserLike | undefined
  let samples: Float32Array<ArrayBuffer> | undefined
  let recognition: SpeechRecognitionLike | undefined
  let maxTimer: ReturnType<typeof setTimeout> | undefined
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  const trackCleanups: Array<() => void> = []

  let latestFinal = ''
  let latestInterim = ''
  let pendingSoftError: VoiceFailure | undefined

  const stopTracks = (s: MediaStreamLike | undefined) => {
    if (!s) return
    for (const track of s.getTracks()) {
      try { track.stop() } catch { /* ignore */ }
    }
  }

  const cleanupResources = () => {
    if (disposed) return
    disposed = true
    if (maxTimer !== undefined) { clearTimeout(maxTimer); maxTimer = undefined }
    if (flushTimer !== undefined) { clearTimeout(flushTimer); flushTimer = undefined }
    while (trackCleanups.length) {
      const fn = trackCleanups.pop()
      try { fn?.() } catch { /* ignore */ }
    }
    stopTracks(stream)
    stream = undefined
    analyser = undefined
    samples = undefined
    const ctx = audioCtx
    audioCtx = undefined
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => {})
    }
  }

  const settleFailure = (failure: VoiceFailure) => {
    if (settled || cancelled) return
    settled = true
    cleanupResources()
    const rec = recognition
    recognition = undefined
    if (rec) {
      rec.onstart = null
      rec.onresult = null
      rec.onerror = null
      rec.onend = null
      try { rec.abort() } catch { /* ignore */ }
    }
    callbacks.onFailure(failure)
  }

  const settleComplete = () => {
    if (settled || cancelled) return
    const text = joinSpeechSegments(
      latestInterim && !latestFinal.endsWith(latestInterim)
        ? [latestFinal, latestInterim]
        : [latestFinal],
    ).trim()
    if (!text) {
      settleFailure(pendingSoftError ?? { kind: 'silent', retryable: true })
      return
    }
    settled = true
    cleanupResources()
    const rec = recognition
    recognition = undefined
    if (rec) {
      rec.onstart = null
      rec.onresult = null
      rec.onerror = null
      rec.onend = null
    }
    callbacks.onComplete(text)
  }

  const requestStop = () => {
    if (settled || cancelled || userStopped) return
    userStopped = true
    if (maxTimer !== undefined) { clearTimeout(maxTimer); maxTimer = undefined }
    if (!started || !recognition) {
      cancelled = true
      cleanupResources()
      return
    }
    while (trackCleanups.length) {
      const fn = trackCleanups.pop()
      try { fn?.() } catch { /* ignore */ }
    }
    stopTracks(stream)
    stream = undefined
    analyser = undefined
    callbacks.onPhase('transcribing')
    try {
      recognition.stop()
    } catch {
      settleComplete()
      return
    }
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      settleComplete()
    }, env.stopFlushTimeoutMs)
  }

  const cancel = () => {
    if (cancelled) return
    cancelled = true
    settled = true
    cleanupResources()
    const rec = recognition
    recognition = undefined
    if (rec) {
      rec.onstart = null
      rec.onresult = null
      rec.onerror = null
      rec.onend = null
      try { rec.abort() } catch { /* ignore */ }
    }
  }

  callbacks.onPhase('requesting')

  const launch = async () => {
    let acquiredStream: MediaStreamLike | undefined
    if (env.mediaDevices) {
      const devConstraint = options.inputDeviceId?.trim()
        ? { deviceId: { exact: options.inputDeviceId.trim() } }
        : {}
      try {
        acquiredStream = await env.mediaDevices.getUserMedia({
          audio: { ...devConstraint, echoCancellation: true, noiseSuppression: true },
          video: false,
        })
      } catch (err) {
        if (cancelled) return
        settleFailure(classifyMediaError(err, env.runtimeKind))
        return
      }
      if (cancelled || settled) {
        stopTracks(acquiredStream)
        return
      }
      if (mobile) {
        stopTracks(acquiredStream)
      } else {
        stream = acquiredStream
        const audioTracks = acquiredStream.getAudioTracks ? acquiredStream.getAudioTracks() : acquiredStream.getTracks()
        for (const track of audioTracks) {
          if (typeof track.addEventListener === 'function') {
            const onEnded = () => {
              if (!userStopped && !cancelled && !settled) {
                settleFailure({ kind: 'interrupted', retryable: true })
              }
            }
            track.addEventListener('ended', onEnded, { once: true })
            trackCleanups.push(() => track.removeEventListener?.('ended', onEnded))
          }
        }
        if (env.createAudioContext) {
          try {
            const ctx = env.createAudioContext()
            audioCtx = ctx
            void ctx.resume?.().catch(() => {})
            const node = ctx.createAnalyser()
            node.fftSize = 256
            ctx.createMediaStreamSource(acquiredStream).connect(node)
            analyser = node
            samples = new Float32Array(new ArrayBuffer(node.fftSize * 4))
          } catch {
            analyser = undefined
            samples = undefined
          }
        }
      }
    }

    if (cancelled || settled) return

    const recLang = resolveBcp47Locale(lang, options.speechLanguage)
    let rec: SpeechRecognitionLike
    try {
      rec = new Ctor()
    } catch (err) {
      settleFailure({ kind: 'failed', detail: err instanceof Error ? err.message : String(err), retryable: true })
      return
    }
    rec.lang = recLang
    rec.interimResults = true
    rec.continuous = !mobile
    if ('maxAlternatives' in rec) {
      try { rec.maxAlternatives = 1 } catch { /* read-only in some engines */ }
    }

    let localOk = false
    if (typeof Ctor.available === 'function') {
      try {
        const status = await Ctor.available({ langs: [recLang], processLocally: true })
        if (cancelled || settled) return
        if (status === 'available') {
          localOk = true
          try { rec.processLocally = true } catch { /* ignore */ }
        }
      } catch {
        // Not all browsers support processLocally availability checks; fall through cleanly.
      }
    }
    if (options.strictLocalOnly && !localOk) {
      settleFailure({ kind: 'on_device_unavailable', retryable: false })
      return
    }

    if (cancelled || settled) return
    recognition = rec

    const markStarted = () => {
      if (started || cancelled || settled) return
      started = true
      callbacks.onPhase('recording')
      maxTimer = setTimeout(() => {
        maxTimer = undefined
        requestStop()
      }, env.maxDurationMs)
    }

    rec.onstart = () => {
      markStarted()
    }

    rec.onresult = (event) => {
      if (cancelled || settled) return
      markStarted()
      const { finalText, interimText, combined } = collectRecognitionTranscript(event.results)
      latestFinal = finalText
      latestInterim = interimText
      if (combined) callbacks.onInterim(combined)
    }

    rec.onerror = (event) => {
      if (cancelled || settled) return
      const code = String(event?.error ?? '').toLowerCase()
      if (code === 'aborted' && userStopped) {
        settleComplete()
        return
      }
      const failure = classifySpeechError(code, env.runtimeKind, event?.message)
      if (failure.kind === 'silent') {
        pendingSoftError = failure
        return
      }
      settleFailure(failure)
    }

    rec.onend = () => {
      if (cancelled || settled) return
      settleComplete()
    }

    try {
      rec.start()
      if (acquiredStream) markStarted()
    } catch (err) {
      settleFailure({
        kind: 'failed',
        detail: err instanceof Error ? err.message : String(err),
        retryable: true,
      })
    }
  }

  void launch()

  return {
    stop: requestStop,
    cancel,
    amplitude: () => {
      if (!analyser || !samples || disposed) return 0
      try {
        analyser.getFloatTimeDomainData(samples)
        let sum = 0
        for (let i = 0; i < samples.length; i++) {
          const s = samples[i]!
          sum += s * s
        }
        return Math.min(1, Math.sqrt(sum / samples.length) * 4)
      } catch {
        return 0
      }
    },
    hasMeter: () => Boolean(analyser && !disposed),
  }
}
