/**
 * 16 kHz mono PCM16 WAV microphone recorder for local on-device (Electron SenseVoice)
 * and self-hosted Hub speech-to-text, modelled on DSH (`client-ui-voice-input`).
 *
 * Audio stays strictly local in-memory and is handed only to the configured local/Hub
 * transcriber; every track and AudioContext is released through one idempotent dispose path.
 */

export const WAV_TARGET_SAMPLE_RATE = 16_000
export const DEFAULT_WAV_MAX_BYTES = 4 * 1024 * 1024

export class AudioCaptureError extends Error {
  readonly code: 'empty' | 'too_large' | 'aborted' | 'failed'
  constructor(code: 'empty' | 'too_large' | 'aborted' | 'failed', message: string) {
    super(message)
    this.name = 'AudioCaptureError'
    this.code = code
  }
}

export interface WavRecordingResult {
  readonly wav: Uint8Array
  readonly base64: string
  readonly durationMs: number
  readonly peakRms: number
}

export interface WavRecorderHandle {
  stop(): Promise<WavRecordingResult>
  cancel(): void
  amplitude(): number
  hasMeter(): boolean
}

export interface StartWavRecordingOptions {
  readonly maxAudioBytes?: number
  readonly deviceId?: string
  readonly signal?: AbortSignal
  readonly onInterrupted?: () => void
  readonly getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i))
  }
}

/** Encode normalized mono float samples in [-1, 1] into a canonical 44-byte-header PCM16 WAV. */
export function encodePcm16Wav(samples: Float32Array, sampleRate = WAV_TARGET_SAMPLE_RATE): Uint8Array {
  const dataBytes = samples.length * 2
  const out = new Uint8Array(44 + dataBytes)
  const view = new DataView(out.buffer)
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true) // PCM fmt chunk size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byteRate
  view.setUint16(32, 2, true) // blockAlign
  view.setUint16(34, 16, true) // bitsPerSample
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataBytes, true)
  let offset = 44
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true)
    offset += 2
  }
  return out
}

/** Encode arbitrary bytes to base64 without blowing the JS call stack on multi-megabyte WAVs. */
export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    const chunkSize = 0x8000
    const parts: string[] = []
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize))
      parts.push(String.fromCharCode(...slice))
    }
    return btoa(parts.join(''))
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  throw new Error('Base64 encoding unavailable')
}

/** Pure linear-interpolation mono resampler (fallback when OfflineAudioContext is unavailable). */
export function resampleMonoLinear(input: Float32Array, fromRate: number, toRate = WAV_TARGET_SAMPLE_RATE): Float32Array {
  if (!input.length || fromRate <= 0 || toRate <= 0) return new Float32Array(0)
  if (fromRate === toRate) return input
  const ratio = fromRate / toRate
  const outLength = Math.max(1, Math.round(input.length / ratio))
  const out = new Float32Array(outLength)
  const last = input.length - 1
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const a = input[Math.min(last, idx)] ?? 0
    const b = input[Math.min(last, idx + 1)] ?? a
    out[i] = a + (b - a) * frac
  }
  return out
}

function mixToMono(buffer: AudioBuffer): Float32Array {
  const channels = buffer.numberOfChannels
  const length = buffer.length
  if (channels <= 1) {
    return new Float32Array(buffer.getChannelData(0))
  }
  const out = new Float32Array(length)
  for (let ch = 0; ch < channels; ch++) {
    const data = buffer.getChannelData(ch)
    for (let i = 0; i < length; i++) {
      out[i] += data[i]! / channels
    }
  }
  return out
}

async function resampleAudioBufferTo16k(buffer: AudioBuffer): Promise<Float32Array> {
  if (buffer.sampleRate === WAV_TARGET_SAMPLE_RATE) {
    return mixToMono(buffer)
  }
  const OfflineCtx = typeof window !== 'undefined'
    ? (window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext)
    : undefined
  if (OfflineCtx) {
    try {
      const targetLength = Math.max(1, Math.ceil(buffer.duration * WAV_TARGET_SAMPLE_RATE))
      const offline = new OfflineCtx(1, targetLength, WAV_TARGET_SAMPLE_RATE)
      const source = offline.createBufferSource()
      source.buffer = buffer
      source.connect(offline.destination)
      source.start(0)
      const rendered = await offline.startRendering()
      return new Float32Array(rendered.getChannelData(0))
    } catch {
      // Fall through to deterministic linear resampler.
    }
  }
  return resampleMonoLinear(mixToMono(buffer), buffer.sampleRate, WAV_TARGET_SAMPLE_RATE)
}

function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ]
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime
    } catch { /* ignore */ }
  }
  return undefined
}

function computeSamplesPeakRms(samples: Float32Array): number {
  if (!samples.length) return 0
  let peak = 0
  const step = 1600 // 100ms windows at 16kHz
  for (let i = 0; i < samples.length; i += step) {
    const end = Math.min(samples.length, i + step)
    let sum = 0
    for (let j = i; j < end; j++) {
      const s = samples[j]!
      sum += s * s
    }
    const rms = Math.sqrt(sum / Math.max(1, end - i))
    if (rms > peak) peak = rms
  }
  return peak
}

function concatFloat32(chunks: Float32Array[]): Float32Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Float32Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

function stopMediaStream(stream: MediaStream | undefined): void {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try { track.stop() } catch { /* ignore */ }
  }
}

export async function startWavRecording(options: StartWavRecordingOptions = {}): Promise<WavRecorderHandle> {
  const maxAudioBytes = options.maxAudioBytes ?? DEFAULT_WAV_MAX_BYTES
  const signal = options.signal
  if (signal?.aborted) {
    throw new AudioCaptureError('aborted', 'Recording cancelled before microphone acquisition')
  }

  const getUserMedia = options.getUserMedia
    ?? (typeof navigator !== 'undefined' && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function'
      ? (c: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(c)
      : undefined)
  if (!getUserMedia) {
    throw Object.assign(new Error('Microphone capture API is unavailable'), { name: 'NotFoundError' })
  }

  const deviceConstraint = options.deviceId?.trim()
    ? { deviceId: { exact: options.deviceId.trim() } }
    : {}

  let stream: MediaStream
  try {
    stream = await getUserMedia({
      audio: { ...deviceConstraint, echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      video: false,
    })
  } catch (err) {
    const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name ?? '') : ''
    if (name === 'OverconstrainedError') {
      // Retry without channelCount constraint while strictly keeping explicit deviceId (never silently switch mics).
      stream = await getUserMedia({
        audio: { ...deviceConstraint, echoCancellation: true, noiseSuppression: true },
        video: false,
      })
    } else {
      throw err
    }
  }

  if (signal?.aborted) {
    stopMediaStream(stream)
    throw new AudioCaptureError('aborted', 'Recording cancelled after microphone acquisition')
  }

  const AudioCtxCtor = typeof window !== 'undefined'
    ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
    : undefined

  let audioCtx: AudioContext | undefined
  let analyser: AnalyserNode | undefined
  let meterSamples: Float32Array<ArrayBuffer> | undefined
  let scriptNode: ScriptProcessorNode | undefined
  let silentGain: GainNode | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  const pcmChunks: Float32Array[] = []
  let pcmSampleRate = 48_000

  let disposed = false
  let stopped = false
  let cancelled = false
  const startedAt = Date.now()
  const trackCleanups: Array<() => void> = []

  const disposeHardware = () => {
    if (disposed) return
    disposed = true
    while (trackCleanups.length) {
      try { trackCleanups.pop()?.() } catch { /* ignore */ }
    }
    try { scriptNode?.disconnect() } catch { /* ignore */ }
    try { silentGain?.disconnect() } catch { /* ignore */ }
    try { sourceNode?.disconnect() } catch { /* ignore */ }
    scriptNode = undefined
    silentGain = undefined
    sourceNode = undefined
    analyser = undefined
    meterSamples = undefined
    stopMediaStream(stream)
    const ctx = audioCtx
    audioCtx = undefined
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => {})
    }
  }

  for (const track of stream.getAudioTracks ? stream.getAudioTracks() : stream.getTracks()) {
    const onEnded = () => {
      if (!stopped && !cancelled && !disposed) {
        options.onInterrupted?.()
      }
    }
    track.addEventListener?.('ended', onEnded, { once: true })
    trackCleanups.push(() => track.removeEventListener?.('ended', onEnded))
  }

  if (AudioCtxCtor) {
    try {
      audioCtx = new AudioCtxCtor()
      pcmSampleRate = audioCtx.sampleRate || 48_000
      void audioCtx.resume?.().catch(() => {})
      sourceNode = audioCtx.createMediaStreamSource(stream)
      analyser = audioCtx.createAnalyser()
      analyser.fftSize = 256
      sourceNode.connect(analyser)
      meterSamples = new Float32Array(new ArrayBuffer(analyser.fftSize * 4))
    } catch {
      analyser = undefined
      meterSamples = undefined
    }
  }

  let recorder: MediaRecorder | undefined
  const encodedChunks: Blob[] = []
  let recorderStoppedPromise: Promise<Blob> | undefined
  let usingPcmFallback = false

  if (typeof MediaRecorder !== 'undefined') {
    try {
      const mimeType = pickRecorderMimeType()
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) encodedChunks.push(ev.data)
      }
      recorderStoppedPromise = new Promise<Blob>((resolve, reject) => {
        if (!recorder) return reject(new AudioCaptureError('failed', 'Recorder missing'))
        recorder.onerror = () => reject(new AudioCaptureError('failed', 'Audio recording failed'))
        recorder.onstop = () => {
          resolve(new Blob(encodedChunks, { type: recorder?.mimeType || mimeType || 'audio/webm' }))
        }
      })
      recorder.start(250)
    } catch {
      recorder = undefined
      recorderStoppedPromise = undefined
    }
  }

  if (!recorder) {
    // Fallback for constrained WebViews without MediaRecorder: capture raw Float32 PCM via WebAudio.
    if (!audioCtx || !sourceNode || typeof audioCtx.createScriptProcessor !== 'function') {
      disposeHardware()
      throw new AudioCaptureError('failed', 'Audio recording is not supported in this environment')
    }
    usingPcmFallback = true
    scriptNode = audioCtx.createScriptProcessor(4096, 1, 1)
    silentGain = audioCtx.createGain()
    silentGain.gain.value = 0
    scriptNode.onaudioprocess = (ev) => {
      if (stopped || cancelled) return
      const input = ev.inputBuffer.getChannelData(0)
      pcmChunks.push(new Float32Array(input))
    }
    sourceNode.connect(scriptNode)
    scriptNode.connect(silentGain)
    silentGain.connect(audioCtx.destination)
  }

  const cancel = () => {
    if (cancelled) return
    cancelled = true
    stopped = true
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.ondataavailable = null
        recorder.onerror = null
        recorder.onstop = null
        recorder.stop()
      } catch { /* ignore */ }
    }
    disposeHardware()
  }

  const onSignalAbort = () => cancel()
  signal?.addEventListener('abort', onSignalAbort, { once: true })

  let stopPromise: Promise<WavRecordingResult> | undefined

  const stop = (): Promise<WavRecordingResult> => {
    if (stopPromise) return stopPromise
    if (cancelled) {
      return Promise.reject(new AudioCaptureError('aborted', 'Recording cancelled'))
    }
    stopped = true
    signal?.removeEventListener('abort', onSignalAbort)
    const durationMs = Math.max(0, Date.now() - startedAt)

    stopPromise = (async () => {
      try {
        let mono16k: Float32Array
        if (usingPcmFallback) {
          const raw = concatFloat32(pcmChunks)
          disposeHardware()
          if (!raw.length) throw new AudioCaptureError('empty', 'No audio captured')
          mono16k = resampleMonoLinear(raw, pcmSampleRate, WAV_TARGET_SAMPLE_RATE)
        } else {
          if (!recorder || !recorderStoppedPromise) {
            throw new AudioCaptureError('failed', 'Recorder is unavailable')
          }
          if (recorder.state !== 'inactive') {
            try { recorder.requestData?.() } catch { /* ignore */ }
            recorder.stop()
          }
          const blob = await recorderStoppedPromise
          if (cancelled) throw new AudioCaptureError('aborted', 'Recording cancelled')
          if (!blob.size) throw new AudioCaptureError('empty', 'No audio captured')
          const rawBuf = await blob.arrayBuffer()
          if (cancelled) throw new AudioCaptureError('aborted', 'Recording cancelled')
          const decodeCtx = audioCtx && audioCtx.state !== 'closed'
            ? audioCtx
            : (AudioCtxCtor ? new AudioCtxCtor() : undefined)
          const ownDecodeCtx = decodeCtx && decodeCtx !== audioCtx
          if (!decodeCtx) {
            throw new AudioCaptureError('failed', 'AudioContext unavailable for decoding')
          }
          try {
            const decoded = await decodeCtx.decodeAudioData(rawBuf.slice(0))
            mono16k = await resampleAudioBufferTo16k(decoded)
          } finally {
            if (ownDecodeCtx && decodeCtx.state !== 'closed') {
              void decodeCtx.close().catch(() => {})
            }
          }
        }

        if (cancelled) throw new AudioCaptureError('aborted', 'Recording cancelled')
        if (!mono16k.length) throw new AudioCaptureError('empty', 'No audio captured')
        const wav = encodePcm16Wav(mono16k, WAV_TARGET_SAMPLE_RATE)
        if (wav.byteLength > maxAudioBytes) {
          throw new AudioCaptureError('too_large', 'Recording exceeded maximum allowed size')
        }
        return {
          wav,
          base64: bytesToBase64(wav),
          durationMs,
          peakRms: computeSamplesPeakRms(mono16k),
        }
      } finally {
        disposeHardware()
      }
    })()

    return stopPromise
  }

  return {
    stop,
    cancel,
    amplitude: () => {
      if (!analyser || !meterSamples || disposed || stopped) return 0
      try {
        analyser.getFloatTimeDomainData(meterSamples)
        let sum = 0
        for (let i = 0; i < meterSamples.length; i++) {
          const s = meterSamples[i]!
          sum += s * s
        }
        return Math.min(1, Math.sqrt(sum / meterSamples.length) * 4)
      } catch {
        return 0
      }
    },
    hasMeter: () => Boolean(analyser && !disposed && !stopped),
  }
}
