/**
 * Optional self-hosted Hub local speech-to-text service (SenseVoice ONNX + Silero VAD).
 *
 * Uses the same DSH SenseVoice worker (`@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/lib/worker.js`)
 * when installed on the Hub host (e.g. desktop local mode or self-hosted server with DSH runtime).
 * Never calls any external/paid cloud transcription service; opt-in disabled by default so zero
 * models are downloaded and zero worker memory is consumed until enabled by the user.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, type ChildProcess } from 'node:child_process'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const HUB_SPEECH_MAX_AUDIO_BYTES = 4 * 1024 * 1024
export const HUB_SPEECH_MAX_DURATION_SECONDS = 120
export const HUB_SPEECH_RECOMMENDED_FREE_BYTES = 1024 * 1024 * 1024
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_WORKER_START_TIMEOUT_MS = 45_000
const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 60_000
const DEFAULT_MODEL_ORIGINS = ['https://hf-mirror.com', 'https://huggingface.co']
const SUPPORTED_PLATFORMS = new Set(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'])
const ALLOWED_LANGUAGES = new Set(['auto', 'zh', 'en', 'yue', 'ja', 'ko'])
const ALLOWED_DOWNLOAD_SOURCES = new Set(['auto', 'huggingface', 'hf-mirror'])

export type HubSpeechDownloadSource = 'auto' | 'huggingface' | 'hf-mirror'

export type HubSpeechPhase =
  | 'unavailable'
  | 'unprepared'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'standby'
  | 'waking'
  | 'ready'
  | 'failed'

export interface HubSpeechProgress {
  readonly resource: string
  readonly completedBytes: number
  readonly totalBytes: number
  readonly pct: number
  readonly source?: HubSpeechDownloadSource
}

export interface HubSpeechDirValidation {
  readonly ok: boolean
  readonly path: string
  readonly exists: boolean
  readonly writable: boolean
  readonly freeBytes: number | null
  readonly requiredBytes: number
  readonly recommendedBytes: number
  readonly enoughSpace: boolean
  readonly alreadyInstalled: boolean
  readonly errorCode?: string
  readonly message?: string
}

export interface HubSpeechStatus {
  readonly available: boolean
  readonly enabled: boolean
  readonly workerRunning: boolean
  readonly service: 'sensevoice-int8'
  readonly phase: HubSpeechPhase
  readonly language: string
  readonly downloadSource: HubSpeechDownloadSource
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
  readonly progress?: HubSpeechProgress
  readonly error?: {
    readonly code: string
    readonly message: string
    readonly source?: HubSpeechDownloadSource
    readonly resource?: string
    readonly host?: string
    readonly httpStatus?: number
  }
}

export interface HubSpeechConfigPatch {
  readonly enabled?: boolean
  readonly language?: string
  readonly downloadSource?: HubSpeechDownloadSource | string
  readonly modelDir?: string
  readonly autoPromptDownload?: boolean
}

export interface HubSpeechTranscript {
  readonly text: string
  readonly audioSeconds: number
  readonly inferenceSeconds: number
}

export interface SpeechAssetSpec {
  readonly name: string
  readonly url: string
  readonly bytes: number
  readonly sha256: string
}

export interface SpeechAssetsManifest {
  readonly model: SpeechAssetSpec
  readonly tokens: SpeechAssetSpec
  readonly vad: SpeechAssetSpec
}

interface PersistedSpeechConfig {
  enabled: boolean
  modelDir: string
  downloadSource: HubSpeechDownloadSource
  language: string
  autoPromptDownload: boolean
}

export class HubSpeechError extends Error {
  readonly code: string
  readonly httpStatus: number
  readonly resource?: string
  readonly host?: string
  readonly upstreamStatus?: number
  readonly fatal?: boolean
  constructor(
    code: string,
    message: string,
    httpStatus = 400,
    meta?: { resource?: string; host?: string; upstreamStatus?: number; fatal?: boolean },
  ) {
    super(message)
    this.name = 'HubSpeechError'
    this.code = code
    this.httpStatus = httpStatus
    if (meta?.resource) this.resource = meta.resource
    if (meta?.host) this.host = meta.host
    if (meta?.upstreamStatus !== undefined) this.upstreamStatus = meta.upstreamStatus
    if (meta?.fatal) this.fatal = true
  }
}

export function normalizeSpeechLanguage(lang?: string): string {
  if (typeof lang !== 'string' || !lang.trim()) return 'auto'
  const lower = lang.trim().toLowerCase()
  if (ALLOWED_LANGUAGES.has(lower)) return lower
  const head = lower.split(/[-_]/)[0] ?? ''
  return ALLOWED_LANGUAGES.has(head) ? head : 'auto'
}

export function normalizeDownloadSource(source?: string): HubSpeechDownloadSource {
  if (typeof source !== 'string') return 'auto'
  const lower = source.trim().toLowerCase()
  return ALLOWED_DOWNLOAD_SOURCES.has(lower) ? (lower as HubSpeechDownloadSource) : 'auto'
}

function originsForSource(
  source: HubSpeechDownloadSource,
  defaultOrigins: readonly string[],
  sourceOrigins?: Partial<Record<HubSpeechDownloadSource, readonly string[]>>,
): readonly string[] {
  if (source === 'huggingface') return sourceOrigins?.huggingface?.length ? sourceOrigins.huggingface : ['https://huggingface.co']
  if (source === 'hf-mirror') return sourceOrigins?.['hf-mirror']?.length ? sourceOrigins['hf-mirror'] : ['https://hf-mirror.com']
  return sourceOrigins?.auto?.length ? sourceOrigins.auto : defaultOrigins
}

export function validateHubWavBuffer(
  buf: Buffer,
  maxAudioBytes = HUB_SPEECH_MAX_AUDIO_BYTES,
  maxDurationSeconds = HUB_SPEECH_MAX_DURATION_SECONDS,
): number {
  if (buf.length < 46) throw new HubSpeechError('E_SPEECH_EMPTY', 'Audio payload is empty or too short', 400)
  if (buf.length > maxAudioBytes) throw new HubSpeechError('E_SPEECH_TOO_LARGE', 'Audio exceeds maximum allowed size', 413)
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE' || buf.toString('ascii', 12, 16) !== 'fmt ') {
    throw new HubSpeechError('E_SPEECH_INVALID_AUDIO', 'Audio must be a canonical PCM16 WAV file', 400)
  }
  const fmtSize = buf.readUInt32LE(16)
  const audioFormat = buf.readUInt16LE(20)
  const channels = buf.readUInt16LE(22)
  const sampleRate = buf.readUInt32LE(24)
  const bitsPerSample = buf.readUInt16LE(34)
  if (fmtSize !== 16 || audioFormat !== 1 || channels !== 1 || sampleRate !== 16000 || bitsPerSample !== 16) {
    throw new HubSpeechError('E_SPEECH_INVALID_AUDIO', 'Audio must be 16 kHz mono 16-bit PCM WAV', 400)
  }
  if (buf.toString('ascii', 36, 40) !== 'data') {
    throw new HubSpeechError('E_SPEECH_INVALID_AUDIO', 'WAV missing canonical data chunk', 400)
  }
  const dataBytes = buf.readUInt32LE(40)
  if (dataBytes <= 0 || dataBytes % 2 !== 0 || 44 + dataBytes !== buf.length) {
    throw new HubSpeechError('E_SPEECH_INVALID_AUDIO', 'WAV data chunk length mismatch', 400)
  }
  const durationSeconds = dataBytes / (16000 * 2)
  if (durationSeconds > maxDurationSeconds + 0.5) {
    throw new HubSpeechError('E_SPEECH_TOO_LARGE', 'Audio exceeds maximum duration', 413)
  }
  return durationSeconds
}

async function findNearestExistingDir(targetPath: string): Promise<string | null> {
  let cur = targetPath
  for (let i = 0; i < 64; i++) {
    try {
      const st = await fsp.stat(cur)
      return st.isDirectory() ? cur : null
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return null
      const parent = path.dirname(cur)
      if (parent === cur) return null
      cur = parent
    }
  }
  return null
}

async function validateModelDirectory(
  rawPath: string,
  opts: {
    requiredBytes: number
    recommendedBytes: number
    alreadyInstalled: boolean
    statfsImpl?: (p: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>
  },
): Promise<HubSpeechDirValidation> {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || rawPath.length > 4096) {
    return {
      ok: false,
      path: '',
      exists: false,
      writable: false,
      freeBytes: null,
      requiredBytes: opts.requiredBytes,
      recommendedBytes: opts.recommendedBytes,
      enoughSpace: false,
      alreadyInstalled: false,
      errorCode: 'E_SPEECH_DIR_INVALID',
      message: 'Model directory must be a valid absolute path',
    }
  }
  const trimmed = rawPath.trim()
  if (!path.isAbsolute(trimmed)) {
    return {
      ok: false,
      path: trimmed,
      exists: false,
      writable: false,
      freeBytes: null,
      requiredBytes: opts.requiredBytes,
      recommendedBytes: opts.recommendedBytes,
      enoughSpace: false,
      alreadyInstalled: false,
      errorCode: 'E_SPEECH_DIR_INVALID',
      message: 'Model directory must be an absolute path',
    }
  }
  const resolved = path.resolve(trimmed)
  let exists = false
  try {
    const st = await fsp.stat(resolved)
    if (!st.isDirectory()) {
      return {
        ok: false,
        path: resolved,
        exists: true,
        writable: false,
        freeBytes: null,
        requiredBytes: opts.requiredBytes,
        recommendedBytes: opts.recommendedBytes,
        enoughSpace: false,
        alreadyInstalled: false,
        errorCode: 'E_SPEECH_DIR_NOT_DIR',
        message: 'Selected path is a file, not a directory',
      }
    }
    exists = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return {
        ok: false,
        path: resolved,
        exists: false,
        writable: false,
        freeBytes: null,
        requiredBytes: opts.requiredBytes,
        recommendedBytes: opts.recommendedBytes,
        enoughSpace: false,
        alreadyInstalled: false,
        errorCode: 'E_SPEECH_DIR_NOT_WRITABLE',
        message: err instanceof Error ? err.message : 'Directory cannot be accessed',
      }
    }
  }

  const probeDir = exists ? resolved : await findNearestExistingDir(path.dirname(resolved))
  if (!probeDir) {
    return {
      ok: false,
      path: resolved,
      exists,
      writable: false,
      freeBytes: null,
      requiredBytes: opts.requiredBytes,
      recommendedBytes: opts.recommendedBytes,
      enoughSpace: false,
      alreadyInstalled: false,
      errorCode: 'E_SPEECH_DIR_NOT_WRITABLE',
      message: 'Parent directory does not exist or cannot be accessed',
    }
  }

  const probeFile = path.join(probeDir, `.aa-speech-probe-${crypto.randomUUID()}`)
  let writable = false
  try {
    const fh = await fsp.open(probeFile, 'wx', 0o600)
    await fh.close()
    await fsp.rm(probeFile, { force: true }).catch(() => {})
    writable = true
  } catch {
    await fsp.rm(probeFile, { force: true }).catch(() => {})
    writable = false
  }

  let freeBytes: number | null = null
  try {
    const fn = opts.statfsImpl ?? (typeof fsp.statfs === 'function' ? (p: string) => fsp.statfs(p) : undefined)
    if (fn) {
      const st = await fn(probeDir)
      const calc = Number(st.bavail) * Number(st.bsize)
      if (Number.isFinite(calc) && calc >= 0) freeBytes = calc
    }
  } catch {
    freeBytes = null
  }

  if (!writable) {
    return {
      ok: false,
      path: resolved,
      exists,
      writable: false,
      freeBytes,
      requiredBytes: opts.requiredBytes,
      recommendedBytes: opts.recommendedBytes,
      enoughSpace: freeBytes === null ? true : freeBytes >= opts.recommendedBytes,
      alreadyInstalled: opts.alreadyInstalled,
      errorCode: 'E_SPEECH_DIR_NOT_WRITABLE',
      message: 'Directory is not writable',
    }
  }

  const enoughSpace = opts.alreadyInstalled || freeBytes === null || freeBytes >= opts.recommendedBytes
  if (!enoughSpace) {
    return {
      ok: false,
      path: resolved,
      exists,
      writable: true,
      freeBytes,
      requiredBytes: opts.requiredBytes,
      recommendedBytes: opts.recommendedBytes,
      enoughSpace: false,
      alreadyInstalled: opts.alreadyInstalled,
      errorCode: 'E_SPEECH_DIR_NO_SPACE',
      message: 'Not enough free disk space in the selected directory',
    }
  }

  return {
    ok: true,
    path: resolved,
    exists,
    writable: true,
    freeBytes,
    requiredBytes: opts.requiredBytes,
    recommendedBytes: opts.recommendedBytes,
    enoughSpace: true,
    alreadyInstalled: opts.alreadyInstalled,
  }
}

function discoverSenseVoicePackageDir(): string | undefined {
  const fromEnv = process.env['AA_SPEECH_PACKAGE_DIR']?.trim()
  if (fromEnv && fs.existsSync(path.join(fromEnv, 'lib', 'worker.js'))) return fromEnv
  try {
    const req = createRequire(import.meta.url)
    const pkgJson = req.resolve('@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/package.json')
    const dir = path.dirname(pkgJson)
    if (fs.existsSync(path.join(dir, 'lib', 'worker.js'))) return dir
  } catch { /* optional dependency not in node_modules */ }
  const candidates = [
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../desktop/runtime/node_modules/@deepseek-ai/dsh-experimental-speech-to-text-sensevoice'),
    path.resolve(process.cwd(), 'desktop/runtime/node_modules/@deepseek-ai/dsh-experimental-speech-to-text-sensevoice'),
  ]
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'lib', 'worker.js'))) return dir
  }
  return undefined
}

function loadAssetsManifest(pkgDir: string): SpeechAssetsManifest | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pkgDir, 'runtime', 'assets.json'), 'utf8')) as {
      models: { int8: SpeechAssetSpec }
      tokens: SpeechAssetSpec
      vad: SpeechAssetSpec
    }
    return { model: raw.models.int8, tokens: raw.tokens, vad: raw.vad }
  } catch {
    return undefined
  }
}

async function verifyFile(filePath: string, asset: SpeechAssetSpec, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  let stat: fs.Stats
  try {
    stat = await fsp.stat(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false
    throw err
  }
  if (!stat.isFile() || stat.size !== asset.bytes) return false
  const hash = crypto.createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath)
    const onAbort = () => stream.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })
    stream.on('data', (chunk) => hash.update(chunk as Buffer))
    stream.on('error', (err) => { signal?.removeEventListener('abort', onAbort); reject(err) })
    stream.on('end', () => { signal?.removeEventListener('abort', onAbort); resolve() })
  })
  return hash.digest('hex') === asset.sha256
}

async function orderOrigins(assetUrl: string, origins: readonly string[], fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string[]> {
  const pathname = new URL(assetUrl).pathname
  const urls = [...new Set(origins.map((origin) => new URL(pathname, origin).href))]
  if (urls.length <= 1) return urls
  const probeAbort = new AbortController()
  const onOuter = () => probeAbort.abort()
  signal?.addEventListener('abort', onOuter, { once: true })
  const timer = setTimeout(() => probeAbort.abort(), 3000)
  try {
    const winner = await Promise.any(urls.map(async (url) => {
      const res = await fetchImpl(url, { method: 'HEAD', signal: probeAbort.signal })
      try { await res.body?.cancel() } catch { /* ignore */ }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return url
    }))
    return [winner, ...urls.filter((u) => u !== winner)]
  } catch {
    return urls
  } finally {
    clearTimeout(timer)
    probeAbort.abort()
    signal?.removeEventListener('abort', onOuter)
  }
}

function safeHostFromUrl(rawUrl: string): string {
  try { return new URL(rawUrl).host } catch { return '' }
}

function classifyHubDownloadError(err: unknown, asset: SpeechAssetSpec, url: string): HubSpeechError {
  const host = safeHostFromUrl(url)
  if (err instanceof HubSpeechError) {
    return new HubSpeechError(err.code, err.message, err.httpStatus, {
      resource: err.resource ?? asset.name,
      host: err.host ?? host,
      ...(err.upstreamStatus !== undefined ? { upstreamStatus: err.upstreamStatus } : {}),
      ...(err.fatal ? { fatal: true } : {}),
    })
  }
  const e = err as { code?: unknown; syscall?: unknown; name?: unknown; message?: unknown; cause?: { code?: unknown; syscall?: unknown } } | null
  const rawCode = String(e?.code || e?.cause?.code || '')
  const syscall = String(e?.syscall || e?.cause?.syscall || '')
  const isNetworkFetch = e?.name === 'TypeError' || syscall === 'connect' || syscall === 'getaddrinfo'
  if (rawCode === 'ENOSPC' && !isNetworkFetch) {
    return new HubSpeechError('E_SPEECH_DIR_NO_SPACE', `Insufficient disk space while saving ${asset.name}`, 507, { resource: asset.name, host, fatal: true })
  }
  if ((rawCode === 'EACCES' || rawCode === 'EPERM' || rawCode === 'EROFS') && !isNetworkFetch) {
    return new HubSpeechError('E_SPEECH_DIR_NOT_WRITABLE', `Model directory is not writable while saving ${asset.name}`, 400, { resource: asset.name, host, fatal: true })
  }
  if (rawCode.startsWith('CERT_') || rawCode.startsWith('ERR_TLS_') || rawCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || rawCode === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
    return new HubSpeechError('E_SPEECH_DOWNLOAD_TLS', `TLS certificate error connecting to ${host || 'download source'} for ${asset.name} (${rawCode})`, 502, { resource: asset.name, host })
  }
  if (rawCode === 'ETIMEDOUT' || rawCode === 'UND_ERR_CONNECT_TIMEOUT' || rawCode === 'UND_ERR_HEADERS_TIMEOUT' || rawCode === 'UND_ERR_BODY_TIMEOUT') {
    return new HubSpeechError('E_SPEECH_DOWNLOAD_TIMEOUT', `Timed out connecting to ${host || 'download source'} for ${asset.name} (${rawCode})`, 504, { resource: asset.name, host })
  }
  if (
    rawCode === 'ENOTFOUND' || rawCode === 'EAI_AGAIN' || rawCode === 'ECONNREFUSED'
    || rawCode === 'ECONNRESET' || rawCode === 'EHOSTUNREACH' || rawCode === 'ENETUNREACH'
    || rawCode === 'UND_ERR_SOCKET' || e?.name === 'TypeError'
  ) {
    const detail = rawCode ? ` (${rawCode})` : ''
    return new HubSpeechError('E_SPEECH_DOWNLOAD_NETWORK', `Network error downloading ${asset.name} from ${host || 'download source'}${detail}`, 502, { resource: asset.name, host })
  }
  const msg = e?.message ? String(e.message).slice(0, 200) : `Failed to download ${asset.name}`
  return new HubSpeechError('E_SPEECH_DOWNLOAD_FAILED', msg, 502, { resource: asset.name, host })
}

async function downloadVerifiedAsset(opts: {
  asset: SpeechAssetSpec
  destPath: string
  origins: readonly string[]
  fetchImpl: typeof fetch
  signal?: AbortSignal
  onProgress?: (p: { resource: string; completedBytes: number; totalBytes: number }) => void
}): Promise<string> {
  const { asset, destPath, origins, fetchImpl, signal, onProgress } = opts
  signal?.throwIfAborted()
  if (await verifyFile(destPath, asset, signal)) return destPath
  try {
    await fsp.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 })
  } catch (err) {
    throw classifyHubDownloadError(err, asset, asset.url)
  }
  const urls = await orderOrigins(asset.url, origins, fetchImpl, signal)
  let lastErr: HubSpeechError | undefined
  for (const url of urls) {
    signal?.throwIfAborted()
    const partPath = `${destPath}.${crypto.randomUUID()}.part`
    const host = safeHostFromUrl(url)
    try {
      const res = await fetchImpl(url, { ...(signal ? { signal } : {}) })
      if (!res.ok || !res.body) {
        try { await res.body?.cancel() } catch { /* ignore */ }
        throw new HubSpeechError('E_SPEECH_DOWNLOAD_HTTP', `HTTP ${res.status} downloading ${asset.name} from ${host || 'source'}`, 502, {
          resource: asset.name,
          host,
          upstreamStatus: res.status,
        })
      }
      const hash = crypto.createHash('sha256')
      let completedBytes = 0
      let lastEmit = 0
      onProgress?.({ resource: asset.name, completedBytes: 0, totalBytes: asset.bytes })
      const verifier = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          completedBytes += chunk.length
          if (completedBytes > asset.bytes) {
            cb(new HubSpeechError('E_SPEECH_INTEGRITY', `Downloaded ${asset.name} exceeded expected size`, 502, { resource: asset.name, host }))
            return
          }
          hash.update(chunk)
          const now = Date.now()
          if (now - lastEmit >= 120 || completedBytes === asset.bytes) {
            lastEmit = now
            onProgress?.({ resource: asset.name, completedBytes, totalBytes: asset.bytes })
          }
          cb(null, chunk)
        },
      })
      await pipeline(res.body as unknown as NodeJS.ReadableStream, verifier, fs.createWriteStream(partPath, { flags: 'wx', mode: 0o600 }), ...(signal ? [{ signal }] : []))
      if (completedBytes !== asset.bytes || hash.digest('hex') !== asset.sha256) {
        throw new HubSpeechError('E_SPEECH_INTEGRITY', `Checksum verification failed for ${asset.name}`, 502, { resource: asset.name, host })
      }
      signal?.throwIfAborted()
      await fsp.rename(partPath, destPath)
      return destPath
    } catch (err) {
      await fsp.rm(partPath, { force: true }).catch(() => {})
      if (signal?.aborted) throw new HubSpeechError('E_ABORTED', 'Preparation cancelled', 499)
      const classified = classifyHubDownloadError(err, asset, url)
      if (classified.fatal) throw classified
      lastErr = classified
    }
  }
  throw lastErr ?? new HubSpeechError('E_SPEECH_DOWNLOAD_FAILED', `Failed to download ${asset.name}`, 502, { resource: asset.name })
}

function readConfig(configPath: string, defaultEnabled: boolean): PersistedSpeechConfig {
  const cfg: PersistedSpeechConfig = {
    enabled: defaultEnabled,
    modelDir: '',
    downloadSource: 'auto',
    language: 'auto',
    autoPromptDownload: true,
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Partial<PersistedSpeechConfig>
    if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled
    if (typeof raw.modelDir === 'string' && raw.modelDir.trim() && path.isAbsolute(raw.modelDir.trim())) {
      cfg.modelDir = path.resolve(raw.modelDir.trim())
    }
    if (typeof raw.downloadSource === 'string') cfg.downloadSource = normalizeDownloadSource(raw.downloadSource)
    if (typeof raw.language === 'string') cfg.language = normalizeSpeechLanguage(raw.language)
    if (typeof raw.autoPromptDownload === 'boolean') cfg.autoPromptDownload = raw.autoPromptDownload
  } catch { /* no persisted config */ }
  return cfg
}

function writeConfig(configPath: string, cfg: PersistedSpeechConfig): void {
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 })
    const tmp = `${configPath}.${crypto.randomUUID()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, configPath)
  } catch { /* best effort */ }
}

export interface HubSpeechServiceOptions {
  readonly dataDir: string
  readonly defaultEnabled?: boolean
  readonly packageDir?: string
  readonly workerPath?: string
  readonly assets?: SpeechAssetsManifest
  readonly execPath?: string
  readonly electronAsNode?: boolean
  readonly platform?: string
  readonly arch?: string
  readonly modelOrigins?: readonly string[]
  readonly sourceOrigins?: Partial<Record<HubSpeechDownloadSource, readonly string[]>>
  readonly modelDirOverride?: string
  readonly vadPathOverride?: string
  readonly minFreeBytes?: number
  readonly statfsImpl?: (p: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>
  readonly maxAudioBytes?: number
  readonly maxDurationSeconds?: number
  readonly idleTimeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

export class HubSpeechService {
  private readonly defaultModelDir: string
  private readonly configPath: string
  private readonly resolvedWorker: string
  private readonly manifest: SpeechAssetsManifest | undefined
  private readonly available: boolean
  private readonly totalModelBytes: number
  private readonly modelSizeMb: number
  private readonly recommendedDiskMb: number
  private readonly minFreeBytes: number
  private readonly statfsImpl?: (p: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>
  private readonly execPath: string
  private readonly electronAsNode: boolean
  private readonly modelOrigins: readonly string[]
  private readonly sourceOrigins?: Partial<Record<HubSpeechDownloadSource, readonly string[]>>
  private readonly modelDirOverride: string
  private readonly vadPathOverride: string
  private readonly maxAudioBytes: number
  private readonly maxDurationSeconds: number
  private readonly idleTimeoutMs: number
  private readonly fetchImpl: typeof fetch

  private config: PersistedSpeechConfig
  private phase: HubSpeechPhase
  private installed = false
  private installedBytes = 0
  private freeBytes: number | null = null
  private progress?: HubSpeechProgress
  private error?: {
    readonly code: string
    readonly message: string
    readonly source?: HubSpeechDownloadSource
    readonly resource?: string
    readonly host?: string
    readonly httpStatus?: number
  }
  private prepareAbort: AbortController | null = null
  private preparePromise: Promise<void> | null = null
  private prepareStarting = false
  private worker: { child: ChildProcess; port: number; token: string } | null = null
  private bootingWorker: ChildProcess | null = null
  private workerEpoch = 0
  private workerBootPromise: Promise<{ child: ChildProcess; port: number; token: string }> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private serialTail: Promise<void> = Promise.resolve()

  constructor(opts: HubSpeechServiceOptions) {
    this.defaultModelDir = path.resolve(path.join(opts.dataDir, 'speech-models'))
    this.configPath = path.join(opts.dataDir, 'speech-config.json')
    this.execPath = opts.execPath ?? process.execPath
    this.electronAsNode = opts.electronAsNode ?? Boolean(process.versions.electron)
    this.modelOrigins = opts.modelOrigins ?? DEFAULT_MODEL_ORIGINS
    this.sourceOrigins = opts.sourceOrigins
    this.modelDirOverride = opts.modelDirOverride ?? (process.env['AA_SPEECH_MODEL_DIR']?.trim() || '')
    this.vadPathOverride = opts.vadPathOverride ?? (process.env['AA_SPEECH_VAD_PATH']?.trim() || '')
    this.minFreeBytes = opts.minFreeBytes ?? HUB_SPEECH_RECOMMENDED_FREE_BYTES
    this.statfsImpl = opts.statfsImpl
    this.maxAudioBytes = opts.maxAudioBytes ?? HUB_SPEECH_MAX_AUDIO_BYTES
    this.maxDurationSeconds = opts.maxDurationSeconds ?? HUB_SPEECH_MAX_DURATION_SECONDS
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.fetchImpl = opts.fetchImpl ?? fetch

    const plat = opts.platform ?? process.platform
    const arch = opts.arch ?? process.arch
    const archOk = SUPPORTED_PLATFORMS.has(`${plat}-${arch}`)
    const pkgDir = opts.packageDir ?? discoverSenseVoicePackageDir()
    this.resolvedWorker = opts.workerPath ?? (pkgDir ? path.join(pkgDir, 'lib', 'worker.js') : '')
    this.manifest = opts.assets ?? (pkgDir ? loadAssetsManifest(pkgDir) : undefined)
    this.available = Boolean(archOk && this.resolvedWorker && fs.existsSync(this.resolvedWorker) && this.manifest)
    this.totalModelBytes = this.manifest ? (this.manifest.model.bytes + this.manifest.tokens.bytes + this.manifest.vad.bytes) : 0
    this.modelSizeMb = Math.max(1, Math.round(this.totalModelBytes / (1024 * 1024)))
    this.recommendedDiskMb = Math.max(1024, Math.round(this.minFreeBytes / (1024 * 1024)))
    this.config = readConfig(this.configPath, opts.defaultEnabled ?? false)
    this.phase = this.available ? 'unprepared' : 'unavailable'
  }

  private activeBaseDir(): string {
    return this.config.modelDir ? path.resolve(this.config.modelDir) : this.defaultModelDir
  }

  private resolvePaths(baseDir = this.activeBaseDir()) {
    if (!this.manifest) throw new HubSpeechError('E_SPEECH_UNAVAILABLE', 'Hub local speech is unavailable', 503)
    const modelDir = this.modelDirOverride || path.join(baseDir, 'sensevoice-onnx')
    const vadPath = this.vadPathOverride || path.join(baseDir, 'silero', this.manifest.vad.name)
    return {
      root: baseDir,
      modelDir,
      vadDir: path.dirname(vadPath),
      model: path.join(modelDir, this.manifest.model.name),
      tokens: path.join(modelDir, this.manifest.tokens.name),
      vad: vadPath,
    }
  }

  private snapshot(): HubSpeechStatus {
    return {
      available: this.available,
      enabled: this.config.enabled,
      workerRunning: Boolean(this.worker && this.worker.child.exitCode === null),
      service: 'sensevoice-int8',
      phase: this.phase,
      language: this.config.language,
      downloadSource: this.config.downloadSource,
      autoPromptDownload: this.config.autoPromptDownload,
      modelDir: this.activeBaseDir(),
      defaultModelDir: this.defaultModelDir,
      customModelDir: this.config.modelDir,
      installed: this.installed,
      installedBytes: this.installedBytes,
      freeBytes: this.freeBytes,
      modelSizeMb: this.modelSizeMb,
      recommendedDiskMb: this.recommendedDiskMb,
      estimatedRamMb: 1024,
      maxAudioBytes: this.maxAudioBytes,
      maxDurationSeconds: this.maxDurationSeconds,
      ...(this.progress ? { progress: this.progress } : {}),
      ...(this.error ? { error: this.error } : {}),
    }
  }

  private async measureInstalledBytes(baseDir = this.activeBaseDir()): Promise<number> {
    if (!this.manifest) return 0
    const paths = this.resolvePaths(baseDir)
    let sum = 0
    for (const f of [paths.model, paths.tokens, paths.vad]) {
      try {
        const st = await fsp.stat(f)
        if (st.isFile()) sum += st.size
      } catch { /* ignore */ }
    }
    return sum
  }

  private async inspectCache(signal?: AbortSignal, baseDir = this.activeBaseDir()) {
    if (!this.available || !this.manifest) return null
    const paths = this.resolvePaths(baseDir)
    const check = async (filePath: string, asset: SpeechAssetSpec, skipHash: boolean) => {
      if (skipHash) return fsp.access(filePath).then(() => true, () => false)
      return verifyFile(filePath, asset, signal)
    }
    if (!await check(paths.model, this.manifest.model, Boolean(this.modelDirOverride))) return null
    if (!await check(paths.tokens, this.manifest.tokens, Boolean(this.modelDirOverride))) return null
    if (!await check(paths.vad, this.manifest.vad, Boolean(this.vadPathOverride))) return null
    return paths
  }

  private async refreshDiskStats(signal?: AbortSignal): Promise<void> {
    if (!this.available) return
    const baseDir = this.activeBaseDir()
    const [cached, bytes, probeDir] = await Promise.all([
      this.inspectCache(signal, baseDir).catch(() => null),
      this.measureInstalledBytes(baseDir).catch(() => 0),
      findNearestExistingDir(baseDir),
    ])
    this.installed = Boolean(cached)
    this.installedBytes = bytes
    if (probeDir) {
      try {
        const fn = this.statfsImpl ?? (typeof fsp.statfs === 'function' ? (p: string) => fsp.statfs(p) : undefined)
        if (fn) {
          const st = await fn(probeDir)
          const calc = Number(st.bavail) * Number(st.bsize)
          this.freeBytes = Number.isFinite(calc) && calc >= 0 ? calc : null
        }
      } catch {
        this.freeBytes = null
      }
    }
    if (!this.preparePromise && this.phase !== 'ready' && this.phase !== 'waking') {
      if (this.installed && (this.phase === 'unprepared' || this.phase === 'failed')) {
        this.phase = 'standby'
        this.error = undefined
        this.progress = undefined
      } else if (!this.installed && this.phase === 'standby') {
        this.phase = 'unprepared'
      }
    }
  }

  async status(): Promise<HubSpeechStatus> {
    await this.refreshDiskStats()
    return this.snapshot()
  }

  async validateDir(dirPath: string): Promise<HubSpeechDirValidation> {
    const candidate = dirPath.trim() || this.activeBaseDir()
    const alreadyInstalled = path.isAbsolute(candidate)
      ? Boolean(await this.inspectCache(undefined, path.resolve(candidate)).catch(() => null))
      : false
    return validateModelDirectory(candidate, {
      requiredBytes: this.totalModelBytes || 250 * 1024 * 1024,
      recommendedBytes: this.minFreeBytes,
      alreadyInstalled,
      ...(this.statfsImpl ? { statfsImpl: this.statfsImpl } : {}),
    })
  }

  async configure(patch: HubSpeechConfigPatch): Promise<HubSpeechStatus> {
    const next: PersistedSpeechConfig = { ...this.config }
    let disabledNow = false
    let dirChanged = false

    if (typeof patch.enabled === 'boolean') {
      if (this.config.enabled && !patch.enabled) disabledNow = true
      next.enabled = patch.enabled
    }
    if (typeof patch.downloadSource === 'string') {
      next.downloadSource = normalizeDownloadSource(patch.downloadSource)
    }
    if (typeof patch.language === 'string') {
      next.language = normalizeSpeechLanguage(patch.language)
    }
    if (typeof patch.autoPromptDownload === 'boolean') {
      next.autoPromptDownload = patch.autoPromptDownload
    }
    if (typeof patch.modelDir === 'string') {
      const trimmed = patch.modelDir.trim()
      if (!trimmed) {
        if (this.config.modelDir !== '') dirChanged = true
        next.modelDir = ''
      } else {
        const check = await this.validateDir(trimmed)
        if (!check.ok) {
          throw new HubSpeechError(check.errorCode || 'E_SPEECH_DIR_INVALID', check.message || 'Invalid model directory', 400)
        }
        const normalized = check.path === this.defaultModelDir ? '' : check.path
        if (normalized !== this.config.modelDir) dirChanged = true
        next.modelDir = normalized
      }
    }

    this.config = next
    writeConfig(this.configPath, this.config)

    if (disabledNow) {
      const inflight = this.preparePromise
      this.prepareAbort?.abort()
      this.killWorker()
      if (inflight) await inflight.catch(() => {})
      this.phase = this.installed ? 'standby' : 'unprepared'
      this.progress = undefined
      this.error = undefined
    } else if (dirChanged) {
      const inflight = this.preparePromise
      this.prepareAbort?.abort()
      this.killWorker()
      if (inflight) await inflight.catch(() => {})
      this.phase = this.available ? 'unprepared' : 'unavailable'
      this.progress = undefined
      this.error = undefined
    }

    await this.refreshDiskStats()
    return this.snapshot()
  }

  async startPrepare(opts?: { downloadSource?: string; modelDir?: string }): Promise<HubSpeechStatus> {
    if (!this.available || !this.manifest) {
      throw new HubSpeechError('E_SPEECH_UNAVAILABLE', 'Hub local speech runtime is unavailable', 503)
    }
    if (this.preparePromise || this.prepareStarting) return this.snapshot()
    this.prepareStarting = true
    try {
      if (opts && (opts.downloadSource !== undefined || opts.modelDir !== undefined)) {
        await this.configure({
          ...(opts.downloadSource !== undefined ? { downloadSource: opts.downloadSource } : {}),
          ...(opts.modelDir !== undefined ? { modelDir: opts.modelDir } : {}),
        })
      }

      const activeSource = this.config.downloadSource
      const dirCheck = await this.validateDir(this.activeBaseDir())
      if (!dirCheck.ok) {
        const code = dirCheck.errorCode || 'E_SPEECH_DIR_INVALID'
        const msg = dirCheck.message || 'Selected model directory is invalid'
        this.phase = 'failed'
        this.progress = undefined
        this.error = { code, message: msg, source: activeSource }
        throw new HubSpeechError(code, msg, 400)
      }

      const activeOrigins = originsForSource(activeSource, this.modelOrigins, this.sourceOrigins)
      const ac = new AbortController()
      this.prepareAbort = ac
      const manifest = this.manifest
      this.phase = 'checking'
      this.progress = undefined
      this.error = undefined

      this.preparePromise = (async () => {
        const existing = await this.inspectCache(ac.signal)
        if (existing) {
          this.installed = true
          this.installedBytes = await this.measureInstalledBytes()
          this.phase = this.worker ? 'ready' : 'standby'
          this.progress = undefined
          this.error = undefined
          return
        }
        const paths = this.resolvePaths()
        let baseDone = 0
        const items = [
          { asset: manifest.model, dest: paths.model, skip: Boolean(this.modelDirOverride) },
          { asset: manifest.tokens, dest: paths.tokens, skip: Boolean(this.modelDirOverride) },
          { asset: manifest.vad, dest: paths.vad, skip: Boolean(this.vadPathOverride) },
        ]
        for (const item of items) {
          if (item.skip) { baseDone += item.asset.bytes; continue }
          await downloadVerifiedAsset({
            asset: item.asset,
            destPath: item.dest,
            origins: activeOrigins,
            fetchImpl: this.fetchImpl,
            signal: ac.signal,
            onProgress: ({ resource, completedBytes }) => {
              const overall = Math.min(this.totalModelBytes, baseDone + completedBytes)
              const pct = this.totalModelBytes > 0 ? Math.min(100, Math.round((overall / this.totalModelBytes) * 100)) : 0
              this.phase = 'downloading'
              this.progress = { resource, completedBytes: overall, totalBytes: this.totalModelBytes, pct, source: activeSource }
            },
          })
          baseDone += item.asset.bytes
        }
        this.phase = 'verifying'
        this.progress = undefined
        const ok = await this.inspectCache(ac.signal)
        if (!ok) throw new HubSpeechError('E_SPEECH_INTEGRITY', 'Model verification failed', 502)
        this.installed = true
        this.installedBytes = await this.measureInstalledBytes()
        this.phase = 'standby'
        this.error = undefined
        await this.refreshDiskStats()
      })().catch(async (err: unknown) => {
        if (ac.signal.aborted) {
          this.phase = this.installed ? 'standby' : 'unprepared'
          this.progress = undefined
          this.error = undefined
          await this.refreshDiskStats().catch(() => {})
          return
        }
        const code = err instanceof HubSpeechError ? err.code : 'E_SPEECH_PREPARE_FAILED'
        const message = err instanceof Error ? err.message.slice(0, 240) : 'Failed to prepare Hub speech model'
        this.phase = 'failed'
        this.progress = undefined
        this.error = {
          code,
          message,
          source: activeSource,
          ...(err instanceof HubSpeechError && err.resource ? { resource: err.resource } : {}),
          ...(err instanceof HubSpeechError && err.host ? { host: err.host } : {}),
          ...(err instanceof HubSpeechError && err.upstreamStatus !== undefined ? { httpStatus: err.upstreamStatus } : {}),
        }
        await this.refreshDiskStats().catch(() => {})
      }).finally(() => {
        if (this.prepareAbort === ac) this.prepareAbort = null
        this.preparePromise = null
      })
      return this.snapshot()
    } finally {
      this.prepareStarting = false
    }
  }

  cancelPrepare(): HubSpeechStatus {
    this.prepareAbort?.abort()
    return this.snapshot()
  }

  unloadWorker(): HubSpeechStatus {
    this.killWorker()
    if (this.phase === 'ready' || this.phase === 'waking') {
      this.phase = this.installed ? 'standby' : 'unprepared'
    }
    return this.snapshot()
  }

  async deleteModels(): Promise<HubSpeechStatus> {
    const inflight = this.preparePromise
    this.prepareAbort?.abort()
    this.killWorker()
    if (inflight) await inflight.catch(() => {})
    if (this.manifest) {
      const paths = this.resolvePaths()
      for (const f of [paths.model, paths.tokens, paths.vad]) {
        await fsp.rm(f, { force: true }).catch(() => {})
      }
      for (const sub of [paths.modelDir, paths.vadDir]) {
        try {
          const entries = await fsp.readdir(sub)
          for (const name of entries) {
            if (name.endsWith('.part')) await fsp.rm(path.join(sub, name), { force: true }).catch(() => {})
          }
          const left = await fsp.readdir(sub)
          if (left.length === 0) await fsp.rmdir(sub).catch(() => {})
        } catch { /* ignore */ }
      }
    }
    this.installed = false
    this.installedBytes = 0
    this.phase = this.available ? 'unprepared' : 'unavailable'
    this.progress = undefined
    this.error = undefined
    await this.refreshDiskStats()
    return this.snapshot()
  }

  private killWorker(): void {
    this.workerEpoch++
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
    const cur = this.worker
    this.worker = null
    if (cur && cur.child.exitCode === null && !cur.child.killed) {
      try { cur.child.kill('SIGKILL') } catch { /* ignore */ }
    }
    const booting = this.bootingWorker
    this.bootingWorker = null
    if (booting && booting.exitCode === null && !booting.killed) {
      try { booting.kill('SIGKILL') } catch { /* ignore */ }
    }
  }

  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.idleTimeoutMs <= 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.killWorker()
      if (this.phase === 'ready') {
        this.phase = this.installed ? 'standby' : 'unprepared'
      }
    }, this.idleTimeoutMs)
    this.idleTimer.unref?.()
  }

  private async ensureWorker(paths: { model: string; tokens: string; vad: string }) {
    if (this.worker && this.worker.child.exitCode === null) {
      this.armIdleTimer()
      return this.worker
    }
    if (this.workerBootPromise) return this.workerBootPromise
    const epoch = this.workerEpoch
    this.phase = 'waking'
    this.workerBootPromise = (async () => {
      const token = crypto.randomBytes(32).toString('hex')
      const arg = JSON.stringify({ model: paths.model, tokens: paths.tokens, vad: paths.vad, maxAudioBytes: this.maxAudioBytes, threads: 2 })
      const child = spawn(this.execPath, [this.resolvedWorker, arg], {
        cwd: path.dirname(this.resolvedWorker),
        env: { ...process.env, DSH_SPEECH_TOKEN: token, ...(this.electronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      this.bootingWorker = child
      let stderrTail = ''
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (c: string) => { stderrTail = (stderrTail + c).slice(-4096) })
      let port: number
      try {
        port = await new Promise<number>((resolve, reject) => {
          let out = ''
          let settled = false
          const done = (err: Error | null, p?: number) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            child.stdout?.off('data', onData)
            child.off('exit', onExit)
            child.off('error', onErr)
            if (err) {
              if (child.exitCode === null && !child.killed) {
                try { child.kill('SIGKILL') } catch { /* ignore */ }
              }
              reject(err)
            } else {
              resolve(p!)
            }
          }
          const onData = (chunk: Buffer) => {
            out += chunk.toString('utf8')
            const nl = out.indexOf('\n')
            if (nl < 0) return
            try {
              const parsed = JSON.parse(out.slice(0, nl)) as { port?: unknown }
              if (typeof parsed.port !== 'number' || !Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) throw new Error('Invalid port')
              done(null, parsed.port)
            } catch (e) {
              done(new HubSpeechError('E_SPEECH_FAILED', `Invalid worker readiness: ${e instanceof Error ? e.message : String(e)}`, 502))
            }
          }
          const onExit = (code: number | null) => done(new HubSpeechError('E_SPEECH_FAILED', `Speech worker exited (${String(code)}): ${stderrTail.trim()}`, 502))
          const onErr = (err: Error) => done(err)
          const timer = setTimeout(() => {
            done(new HubSpeechError('E_SPEECH_TIMEOUT', 'Speech worker startup timed out', 504))
          }, DEFAULT_WORKER_START_TIMEOUT_MS)
          child.stdout?.on('data', onData)
          child.once('exit', onExit)
          child.once('error', onErr)
        })
      } catch (err) {
        if (this.bootingWorker === child) this.bootingWorker = null
        if (this.phase === 'waking') {
          this.phase = this.installed ? 'standby' : 'unprepared'
        }
        throw err
      }
      if (this.bootingWorker === child) this.bootingWorker = null
      if (epoch !== this.workerEpoch || !this.config.enabled) {
        if (child.exitCode === null && !child.killed) {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }
        if (this.phase === 'waking') {
          this.phase = this.installed ? 'standby' : 'unprepared'
        }
        throw new HubSpeechError('E_SPEECH_DISABLED', 'Speech worker boot cancelled', 409)
      }
      const entry = { child, port, token }
      this.worker = entry
      child.once('exit', () => {
        if (this.worker === entry) {
          this.worker = null
          if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
          if (this.phase === 'ready' || this.phase === 'waking') {
            this.phase = this.installed ? 'standby' : 'unprepared'
          }
        }
      })
      this.phase = 'ready'
      this.armIdleTimer()
      return entry
    })().finally(() => {
      this.workerBootPromise = null
    })
    return this.workerBootPromise
  }

  private postWav(entry: { port: number; token: string }, wavBuf: Buffer, language: string): Promise<HubSpeechTranscript> {
    return new Promise((resolve, reject) => {
      let settled = false
      let ended = false
      const settle = (err: unknown, val?: HubSpeechTranscript) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(val!)
      }
      const req = http.request({
        hostname: '127.0.0.1',
        port: entry.port,
        path: `/transcribe?language=${encodeURIComponent(language)}`,
        method: 'POST',
        headers: {
          authorization: `Bearer ${entry.token}`,
          'content-type': 'audio/wav',
          'content-length': String(wavBuf.length),
        },
      }, (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > 2 * 1024 * 1024) { req.destroy(new HubSpeechError('E_SPEECH_FAILED', 'Worker reply too large', 502)); return }
          chunks.push(chunk)
        })
        res.on('error', (err) => settle(err instanceof HubSpeechError ? err : new HubSpeechError('E_SPEECH_FAILED', `Speech worker error: ${err.message}`, 502)))
        res.on('close', () => {
          if (!ended) settle(new HubSpeechError('E_SPEECH_FAILED', 'Speech worker disconnected before completing response', 502))
        })
        res.on('end', () => {
          ended = true
          let parsed: { text?: unknown; audioSeconds?: unknown; inferenceSeconds?: unknown; error?: unknown; code?: unknown }
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsed }
          catch { settle(new HubSpeechError('E_SPEECH_FAILED', 'Malformed worker reply', 502)); return }
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300 && typeof parsed.text === 'string') {
            settle(null, {
              text: parsed.text.trim(),
              audioSeconds: Number(parsed.audioSeconds) || 0,
              inferenceSeconds: Number(parsed.inferenceSeconds) || 0,
            })
            return
          }
          settle(new HubSpeechError(
            parsed.code === 'invalid-input' ? 'E_SPEECH_INVALID_AUDIO' : 'E_SPEECH_FAILED',
            typeof parsed.error === 'string' ? parsed.error : `Worker HTTP ${String(res.statusCode)}`,
            parsed.code === 'invalid-input' ? 400 : 502,
          ))
        })
      })
      const timer = setTimeout(() => req.destroy(new HubSpeechError('E_SPEECH_TIMEOUT', 'Transcription timed out', 504)), DEFAULT_TRANSCRIBE_TIMEOUT_MS)
      req.on('error', (err) => settle(err instanceof HubSpeechError ? err : new HubSpeechError('E_SPEECH_FAILED', `Speech worker request error: ${err.message}`, 502)))
      req.end(wavBuf)
    })
  }

  transcribe(input: { audioBase64: string; language?: string }): Promise<HubSpeechTranscript> {
    if (!this.available) {
      return Promise.reject(new HubSpeechError('E_SPEECH_UNAVAILABLE', 'Hub local speech runtime is unavailable', 503))
    }
    if (!this.config.enabled) {
      return Promise.reject(new HubSpeechError('E_SPEECH_DISABLED', 'Hub voice input is disabled in settings', 409))
    }
    const encoded = input.audioBase64.replace(/\s+/g, '')
    if (!encoded) return Promise.reject(new HubSpeechError('E_SPEECH_EMPTY', 'Missing audio payload', 400))
    if (encoded.length > Math.ceil(this.maxAudioBytes / 3) * 4 + 4) {
      return Promise.reject(new HubSpeechError('E_SPEECH_TOO_LARGE', 'Audio payload exceeds maximum byte limit', 413))
    }
    if (encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      return Promise.reject(new HubSpeechError('E_SPEECH_INVALID_AUDIO', 'Audio payload is not valid base64', 400))
    }
    const wavBuf = Buffer.from(encoded, 'base64')
    try {
      validateHubWavBuffer(wavBuf, this.maxAudioBytes, this.maxDurationSeconds)
    } catch (err) {
      return Promise.reject(err)
    }
    const reqLang = normalizeSpeechLanguage(input.language)
    const run = this.serialTail.then(async () => {
      if (!this.config.enabled) {
        throw new HubSpeechError('E_SPEECH_DISABLED', 'Hub voice input is disabled in settings', 409)
      }
      const language = reqLang !== 'auto' ? reqLang : this.config.language
      const paths = await this.inspectCache()
      if (!paths) {
        this.installed = false
        this.phase = 'unprepared'
        throw new HubSpeechError('E_SPEECH_UNPREPARED', 'Hub local speech model is not downloaded yet', 409)
      }
      try {
        const entry = await this.ensureWorker(paths)
        const out = await this.postWav(entry, wavBuf, language)
        this.armIdleTimer()
        return out
      } catch (err) {
        if (!(err instanceof HubSpeechError) || (err.code !== 'E_SPEECH_INVALID_AUDIO' && err.code !== 'E_SPEECH_UNPREPARED' && err.code !== 'E_SPEECH_DISABLED')) {
          this.killWorker()
        }
        throw err
      }
    })
    this.serialTail = run.then(() => {}, () => {})
    return run
  }

  stop(): void {
    this.prepareAbort?.abort()
    this.killWorker()
  }
}
