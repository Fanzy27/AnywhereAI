/**
 * Local on-device speech-to-text manager for Electron desktop shell.
 *
 * Reuses the bundled DSH SenseVoice ONNX + Silero VAD worker
 * (`@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/lib/worker.js`) running inside
 * Electron's own Node mode (`ELECTRON_RUN_AS_NODE=1`) over an authenticated loopback channel.
 *
 * Opt-in & privacy guarantees:
 * - Disabled by default (`enabled: false`): no model is downloaded and no worker is spawned
 *   until the user enables voice input.
 * - Turning voice input OFF immediately kills the worker process to release memory.
 * - Recorded audio NEVER leaves this machine.
 */
'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const http = require('node:http')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { getMicPermissionStatus, requestMicPermission } = require('./microphone-permissions.cjs')

const SUPPORTED_PLATFORMS = new Set(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'])
const DEFAULT_MAX_AUDIO_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_DURATION_SECONDS = 120
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_WORKER_START_TIMEOUT_MS = 45_000
const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 60_000
const DEFAULT_MODEL_ORIGINS = ['https://hf-mirror.com', 'https://huggingface.co']
const ALLOWED_LANGUAGES = new Set(['auto', 'zh', 'en', 'yue', 'ja', 'ko'])
const ALLOWED_DOWNLOAD_SOURCES = new Set(['auto', 'huggingface', 'hf-mirror'])
const RECOMMENDED_FREE_BYTES = 1024 * 1024 * 1024 // 1 GiB recommended free disk space

function normalizeLanguage(lang) {
  if (typeof lang !== 'string' || !lang.trim()) return 'auto'
  const lower = lang.trim().toLowerCase()
  if (ALLOWED_LANGUAGES.has(lower)) return lower
  const head = lower.split(/[-_]/)[0]
  return ALLOWED_LANGUAGES.has(head) ? head : 'auto'
}

function normalizeDownloadSource(source) {
  if (typeof source !== 'string') return 'auto'
  const lower = source.trim().toLowerCase()
  return ALLOWED_DOWNLOAD_SOURCES.has(lower) ? lower : 'auto'
}

function originsForDownloadSource(source, defaultOrigins = DEFAULT_MODEL_ORIGINS, sourceOrigins = null) {
  const norm = normalizeDownloadSource(source)
  if (norm === 'huggingface') {
    const custom = sourceOrigins?.huggingface
    return Array.isArray(custom) && custom.length ? custom : ['https://huggingface.co']
  }
  if (norm === 'hf-mirror') {
    const custom = sourceOrigins?.['hf-mirror']
    return Array.isArray(custom) && custom.length ? custom : ['https://hf-mirror.com']
  }
  const customAuto = sourceOrigins?.auto
  return Array.isArray(customAuto) && customAuto.length ? customAuto : defaultOrigins
}

/** Validate a 16 kHz mono 16-bit PCM RIFF/WAVE payload before sending it to the native worker. */
function validateWavBuffer(buf, maxAudioBytes = DEFAULT_MAX_AUDIO_BYTES, maxDurationSeconds = DEFAULT_MAX_DURATION_SECONDS) {
  if (!Buffer.isBuffer(buf) || buf.length < 46) {
    throw Object.assign(new Error('Audio payload is empty or too short'), { code: 'E_SPEECH_EMPTY' })
  }
  if (buf.length > maxAudioBytes) {
    throw Object.assign(new Error('Audio exceeds maximum allowed byte size'), { code: 'E_SPEECH_TOO_LARGE' })
  }
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE' || buf.toString('ascii', 12, 16) !== 'fmt ') {
    throw Object.assign(new Error('Audio must be a canonical PCM16 WAV file'), { code: 'E_SPEECH_INVALID_AUDIO' })
  }
  const fmtSize = buf.readUInt32LE(16)
  const audioFormat = buf.readUInt16LE(20)
  const channels = buf.readUInt16LE(22)
  const sampleRate = buf.readUInt32LE(24)
  const bitsPerSample = buf.readUInt16LE(34)
  if (fmtSize !== 16 || audioFormat !== 1 || channels !== 1 || sampleRate !== 16000 || bitsPerSample !== 16) {
    throw Object.assign(new Error('Audio must be 16 kHz mono 16-bit PCM WAV'), { code: 'E_SPEECH_INVALID_AUDIO' })
  }
  if (buf.toString('ascii', 36, 40) !== 'data') {
    throw Object.assign(new Error('WAV missing canonical data chunk'), { code: 'E_SPEECH_INVALID_AUDIO' })
  }
  const dataBytes = buf.readUInt32LE(40)
  if (dataBytes <= 0 || dataBytes % 2 !== 0 || 44 + dataBytes !== buf.length) {
    throw Object.assign(new Error('WAV data chunk length mismatch'), { code: 'E_SPEECH_INVALID_AUDIO' })
  }
  const durationSeconds = dataBytes / (16000 * 2)
  if (durationSeconds > maxDurationSeconds + 0.5) {
    throw Object.assign(new Error('Audio exceeds maximum duration'), { code: 'E_SPEECH_TOO_LARGE' })
  }
  return durationSeconds
}

function resolveSenseVoicePackageDir({ isPackaged, resourcesPath, devRoot }) {
  const runtimeBase = isPackaged
    ? path.join(resourcesPath, 'runtime')
    : (devRoot || path.join(__dirname, '..', 'runtime'))
  return path.join(runtimeBase, 'node_modules', '@deepseek-ai', 'dsh-experimental-speech-to-text-sensevoice')
}

function loadAssetsManifest(pkgDir) {
  const manifestPath = path.join(pkgDir, 'runtime', 'assets.json')
  const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  return {
    model: raw.models.int8,
    tokens: raw.tokens,
    vad: raw.vad,
  }
}

async function verifyFile(filePath, asset, signal) {
  signal?.throwIfAborted?.()
  let stat
  try {
    stat = await fsp.stat(filePath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return false
    throw err
  }
  if (!stat.isFile() || stat.size !== asset.bytes) return false
  const hash = crypto.createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath)
    const onAbort = () => { stream.destroy(signal.reason || new Error('Aborted')) }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', (err) => { signal?.removeEventListener?.('abort', onAbort); reject(err) })
    stream.on('end', () => { signal?.removeEventListener?.('abort', onAbort); resolve() })
  })
  return hash.digest('hex') === asset.sha256
}

async function findNearestExistingDir(targetPath) {
  let cur = targetPath
  for (let i = 0; i < 64; i++) {
    try {
      const st = await fsp.stat(cur)
      if (st.isDirectory()) return cur
      return null
    } catch (err) {
      if (err && err.code !== 'ENOENT') return null
      const parent = path.dirname(cur)
      if (parent === cur) return null
      cur = parent
    }
  }
  return null
}

async function probeFreeBytes(dirPath) {
  const existing = await findNearestExistingDir(dirPath)
  if (!existing || typeof fsp.statfs !== 'function') return null
  try {
    const st = await fsp.statfs(existing)
    const free = Number(st.bavail) * Number(st.bsize)
    return Number.isFinite(free) && free >= 0 ? free : null
  } catch {
    return null
  }
}

/**
 * Validate a candidate model installation directory:
 * - absolute path without null bytes
 * - existing path (if any) is a directory
 * - actually writable (via real temp-file create + delete probe)
 * - sufficient free disk space via `statfs` (unless verified model files are already present)
 */
async function validateModelDirectory(rawPath, {
  requiredBytes = 250 * 1024 * 1024,
  recommendedBytes = RECOMMENDED_FREE_BYTES,
  alreadyInstalled = false,
  statfsImpl,
} = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || rawPath.length > 4096) {
    return {
      ok: false,
      path: '',
      exists: false,
      writable: false,
      freeBytes: null,
      requiredBytes,
      recommendedBytes,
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
      requiredBytes,
      recommendedBytes,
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
        requiredBytes,
        recommendedBytes,
        enoughSpace: false,
        alreadyInstalled: false,
        errorCode: 'E_SPEECH_DIR_NOT_DIR',
        message: 'Selected path is a file, not a directory',
      }
    }
    exists = true
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return {
        ok: false,
        path: resolved,
        exists: false,
        writable: false,
        freeBytes: null,
        requiredBytes,
        recommendedBytes,
        enoughSpace: false,
        alreadyInstalled: false,
        errorCode: 'E_SPEECH_DIR_NOT_WRITABLE',
        message: String(err?.message || 'Directory cannot be accessed'),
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
      requiredBytes,
      recommendedBytes,
      enoughSpace: false,
      alreadyInstalled: false,
      errorCode: 'E_SPEECH_DIR_NOT_WRITABLE',
      message: 'Parent directory does not exist or cannot be accessed',
    }
  }

  // Real write probe (more reliable than fs.access on macOS/Windows ACLs)
  const probeFile = path.join(probeDir, `.aa-speech-write-probe-${crypto.randomUUID()}`)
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

  let freeBytes = null
  try {
    const fn = statfsImpl || (typeof fsp.statfs === 'function' ? (p) => fsp.statfs(p) : null)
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
      requiredBytes,
      recommendedBytes,
      enoughSpace: freeBytes === null ? true : freeBytes >= recommendedBytes,
      alreadyInstalled,
      errorCode: 'E_SPEECH_DIR_NOT_WRITABLE',
      message: 'Directory is not writable',
    }
  }

  const enoughSpace = alreadyInstalled || freeBytes === null || freeBytes >= recommendedBytes
  if (!enoughSpace) {
    return {
      ok: false,
      path: resolved,
      exists,
      writable: true,
      freeBytes,
      requiredBytes,
      recommendedBytes,
      enoughSpace: false,
      alreadyInstalled,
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
    requiredBytes,
    recommendedBytes,
    enoughSpace: true,
    alreadyInstalled,
  }
}

async function orderOrigins(assetUrl, origins, fetchImpl, signal) {
  const pathname = new URL(assetUrl).pathname
  const urls = [...new Set(origins.map((origin) => new URL(pathname, origin).href))]
  if (urls.length <= 1 || signal?.aborted) return urls
  const probeAbort = new AbortController()
  const onOuterAbort = () => probeAbort.abort()
  signal?.addEventListener?.('abort', onOuterAbort, { once: true })
  const timer = setTimeout(() => probeAbort.abort(), 3000)
  try {
    const winner = await Promise.any(urls.map(async (url) => {
      const res = await fetchImpl(url, { method: 'HEAD', signal: probeAbort.signal })
      try { await res.body?.cancel?.() } catch { /* ignore */ }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return url
    }))
    return [winner, ...urls.filter((u) => u !== winner)]
  } catch {
    return urls
  } finally {
    clearTimeout(timer)
    probeAbort.abort()
    signal?.removeEventListener?.('abort', onOuterAbort)
  }
}

function safeHostFromUrl(rawUrl) {
  try { return new URL(rawUrl).host } catch { return '' }
}

function classifyDownloadError(err, asset, url) {
  const host = safeHostFromUrl(url)
  const rawCode = String(err?.code || err?.cause?.code || '')
  const syscall = String(err?.syscall || err?.cause?.syscall || '')
  const isNetworkFetch = err?.name === 'TypeError' || syscall === 'connect' || syscall === 'getaddrinfo'
  if (rawCode === 'ENOSPC' && !isNetworkFetch) {
    return Object.assign(new Error(`Insufficient disk space while saving ${asset.name}`), {
      code: 'E_SPEECH_DIR_NO_SPACE', resource: asset.name, host, fatal: true,
    })
  }
  if ((rawCode === 'EACCES' || rawCode === 'EPERM' || rawCode === 'EROFS') && !isNetworkFetch) {
    return Object.assign(new Error(`Model directory is not writable while saving ${asset.name}`), {
      code: 'E_SPEECH_DIR_NOT_WRITABLE', resource: asset.name, host, fatal: true,
    })
  }
  if (err?.code === 'E_SPEECH_INTEGRITY') {
    return Object.assign(new Error(err.message || `Checksum verification failed for ${asset.name}`), {
      code: 'E_SPEECH_INTEGRITY', resource: asset.name, host,
    })
  }
  if (err?.code === 'E_SPEECH_DOWNLOAD_HTTP') {
    return Object.assign(new Error(err.message || `HTTP error downloading ${asset.name}`), {
      code: 'E_SPEECH_DOWNLOAD_HTTP', resource: asset.name, host, httpStatus: err.httpStatus,
    })
  }
  if (rawCode.startsWith('CERT_') || rawCode.startsWith('ERR_TLS_') || rawCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || rawCode === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
    return Object.assign(new Error(`TLS certificate error connecting to ${host || 'download source'} for ${asset.name} (${rawCode})`), {
      code: 'E_SPEECH_DOWNLOAD_TLS', resource: asset.name, host,
    })
  }
  if (rawCode === 'ETIMEDOUT' || rawCode === 'UND_ERR_CONNECT_TIMEOUT' || rawCode === 'UND_ERR_HEADERS_TIMEOUT' || rawCode === 'UND_ERR_BODY_TIMEOUT') {
    return Object.assign(new Error(`Timed out connecting to ${host || 'download source'} for ${asset.name} (${rawCode})`), {
      code: 'E_SPEECH_DOWNLOAD_TIMEOUT', resource: asset.name, host,
    })
  }
  if (
    rawCode === 'ENOTFOUND' || rawCode === 'EAI_AGAIN' || rawCode === 'ECONNREFUSED'
    || rawCode === 'ECONNRESET' || rawCode === 'EHOSTUNREACH' || rawCode === 'ENETUNREACH'
    || rawCode === 'UND_ERR_SOCKET' || err?.name === 'TypeError'
  ) {
    const detail = rawCode ? ` (${rawCode})` : ''
    return Object.assign(new Error(`Network error downloading ${asset.name} from ${host || 'download source'}${detail}`), {
      code: 'E_SPEECH_DOWNLOAD_NETWORK', resource: asset.name, host,
    })
  }
  const msg = String(err?.message || `Failed to download ${asset.name}`).slice(0, 200)
  return Object.assign(new Error(msg), {
    code: typeof err?.code === 'string' && err.code.startsWith('E_') ? err.code : 'E_SPEECH_DOWNLOAD_FAILED',
    resource: asset.name,
    host,
  })
}

async function downloadVerifiedAsset({ asset, destPath, origins, fetchImpl = fetch, signal, onProgress }) {
  signal?.throwIfAborted?.()
  if (await verifyFile(destPath, asset, signal)) return destPath
  try {
    await fsp.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 })
  } catch (err) {
    throw classifyDownloadError(err, asset, asset.url)
  }
  const urls = await orderOrigins(asset.url, origins, fetchImpl, signal)
  let lastError
  for (const url of urls) {
    signal?.throwIfAborted?.()
    const partPath = `${destPath}.${crypto.randomUUID()}.part`
    const host = safeHostFromUrl(url)
    try {
      const res = await fetchImpl(url, { signal })
      if (!res.ok || !res.body) {
        try { await res.body?.cancel?.() } catch { /* ignore */ }
        throw Object.assign(
          new Error(`HTTP ${res.status} downloading ${asset.name} from ${host || 'source'}`),
          { code: 'E_SPEECH_DOWNLOAD_HTTP', httpStatus: res.status, resource: asset.name, host },
        )
      }
      const hash = crypto.createHash('sha256')
      let completedBytes = 0
      let lastEmit = 0
      onProgress?.({ resource: asset.name, completedBytes: 0, totalBytes: asset.bytes })
      const verifier = new Transform({
        transform(chunk, _enc, cb) {
          completedBytes += chunk.length
          if (completedBytes > asset.bytes) {
            cb(Object.assign(new Error(`Downloaded file ${asset.name} exceeded expected size`), { code: 'E_SPEECH_INTEGRITY', resource: asset.name, host }))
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
      await pipeline(res.body, verifier, fs.createWriteStream(partPath, { flags: 'wx', mode: 0o600 }), { signal })
      if (completedBytes !== asset.bytes || hash.digest('hex') !== asset.sha256) {
        throw Object.assign(new Error(`Checksum verification failed for ${asset.name}`), { code: 'E_SPEECH_INTEGRITY', resource: asset.name, host })
      }
      signal?.throwIfAborted?.()
      await fsp.rename(partPath, destPath)
      return destPath
    } catch (err) {
      await fsp.rm(partPath, { force: true }).catch(() => {})
      if (signal?.aborted) throw Object.assign(new Error('Preparation cancelled'), { code: 'E_ABORTED' })
      const classified = classifyDownloadError(err, asset, url)
      if (classified.fatal) throw classified
      lastError = classified
    }
  }
  throw lastError || Object.assign(new Error(`Failed to download ${asset.name}`), { code: 'E_SPEECH_DOWNLOAD_FAILED', resource: asset.name })
}

function readPersistedConfig(configPath, defaultEnabled) {
  const base = {
    enabled: Boolean(defaultEnabled),
    modelDir: '',
    downloadSource: 'auto',
    language: 'auto',
    inputDeviceId: '',
    autoPromptDownload: true,
  }
  if (!configPath) return base
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    if (raw && typeof raw === 'object') {
      if (typeof raw.enabled === 'boolean') base.enabled = raw.enabled
      if (typeof raw.modelDir === 'string' && raw.modelDir.trim() && path.isAbsolute(raw.modelDir.trim())) {
        base.modelDir = path.resolve(raw.modelDir.trim())
      }
      if (typeof raw.downloadSource === 'string') base.downloadSource = normalizeDownloadSource(raw.downloadSource)
      if (typeof raw.language === 'string') base.language = normalizeLanguage(raw.language)
      if (typeof raw.inputDeviceId === 'string') base.inputDeviceId = raw.inputDeviceId.slice(0, 256)
      if (typeof raw.autoPromptDownload === 'boolean') base.autoPromptDownload = raw.autoPromptDownload
    }
  } catch { /* no persisted config yet */ }
  return base
}

function writePersistedConfig(configPath, cfg) {
  if (!configPath) return
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 })
    const tmp = `${configPath}.${crypto.randomUUID()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, configPath)
  } catch { /* best effort */ }
}

function createLocalSpeechManager({
  dataRoot,
  configPath,
  defaultEnabled = false,
  packageDir,
  workerPath,
  assets,
  execPath = process.execPath,
  electronAsNode = Boolean(process.versions.electron),
  platform = process.platform,
  arch = process.arch,
  systemPreferences,
  shell,
  modelOrigins = DEFAULT_MODEL_ORIGINS,
  sourceOrigins = null,
  modelDirOverride = process.env.AA_SPEECH_MODEL_DIR || '',
  vadPathOverride = process.env.AA_SPEECH_VAD_PATH || '',
  minFreeBytes = RECOMMENDED_FREE_BYTES,
  statfsImpl,
  maxAudioBytes = DEFAULT_MAX_AUDIO_BYTES,
  maxDurationSeconds = DEFAULT_MAX_DURATION_SECONDS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  workerStartTimeoutMs = DEFAULT_WORKER_START_TIMEOUT_MS,
  transcribeTimeoutMs = DEFAULT_TRANSCRIBE_TIMEOUT_MS,
  fetchImpl = fetch,
  onStatus,
}) {
  const archSupported = SUPPORTED_PLATFORMS.has(`${platform}-${arch}`)
  const resolvedWorker = workerPath || (packageDir ? path.join(packageDir, 'lib', 'worker.js') : '')
  let manifest = assets || null
  if (!manifest && packageDir) {
    try { manifest = loadAssetsManifest(packageDir) } catch { manifest = null }
  }
  const available = Boolean(archSupported && resolvedWorker && fs.existsSync(resolvedWorker) && manifest)
  const defaultModelDir = path.resolve(dataRoot)

  const totalModelBytes = manifest ? (manifest.model.bytes + manifest.tokens.bytes + manifest.vad.bytes) : 0
  const modelSizeMb = Math.max(1, Math.round(totalModelBytes / (1024 * 1024)))
  const recommendedDiskMb = Math.max(1024, Math.round(minFreeBytes / (1024 * 1024)))

  let config = readPersistedConfig(configPath, defaultEnabled)

  let state = {
    available,
    phase: available ? 'unprepared' : 'unavailable',
    modelSizeMb,
    recommendedDiskMb,
    estimatedRamMb: 1024,
    maxAudioBytes,
    maxDurationSeconds,
    installed: false,
    installedBytes: 0,
    freeBytes: null,
    progress: undefined,
    error: undefined,
  }

  let prepareAbort = null
  let preparePromise = null
  let worker = null // { child, port, token, stderrTail }
  let workerBootPromise = null
  let idleTimer = null
  let activeRequestAbort = null
  let serialTail = Promise.resolve()
  let transcribeGen = 0
  let disposed = false

  const activeBaseDir = () => (config.modelDir ? path.resolve(config.modelDir) : defaultModelDir)

  const resolvePaths = (baseDir = activeBaseDir()) => {
    const modelDir = modelDirOverride || path.join(baseDir, 'sensevoice-onnx')
    const vadPath = vadPathOverride || path.join(baseDir, 'silero', manifest.vad.name)
    return {
      root: baseDir,
      modelDir,
      vadDir: path.dirname(vadPath),
      model: path.join(modelDir, manifest.model.name),
      tokens: path.join(modelDir, manifest.tokens.name),
      vad: vadPath,
    }
  }

  const measureInstalledBytes = async (paths) => {
    if (!manifest || !paths) return 0
    let sum = 0
    for (const p of [paths.model, paths.tokens, paths.vad]) {
      try {
        const st = await fsp.stat(p)
        if (st.isFile()) sum += st.size
      } catch { /* ignore */ }
    }
    return sum
  }

  const inspectCache = async (signal, baseDir = activeBaseDir()) => {
    if (!available) return null
    const paths = resolvePaths(baseDir)
    if (modelDirOverride && vadPathOverride) {
      try {
        await Promise.all([fsp.access(paths.model), fsp.access(paths.tokens), fsp.access(paths.vad)])
        return paths
      } catch {
        return null
      }
    }
    const okModel = modelDirOverride
      ? await fsp.access(paths.model).then(() => true, () => false)
      : await verifyFile(paths.model, manifest.model, signal)
    if (!okModel) return null
    const okTokens = modelDirOverride
      ? await fsp.access(paths.tokens).then(() => true, () => false)
      : await verifyFile(paths.tokens, manifest.tokens, signal)
    if (!okTokens) return null
    const okVad = vadPathOverride
      ? await fsp.access(paths.vad).then(() => true, () => false)
      : await verifyFile(paths.vad, manifest.vad, signal)
    return okVad ? paths : null
  }

  const snapshot = () => ({
    ...state,
    service: 'sensevoice-int8',
    enabled: Boolean(config.enabled),
    workerRunning: Boolean(worker && worker.child && worker.child.exitCode === null),
    language: config.language,
    downloadSource: config.downloadSource,
    inputDeviceId: config.inputDeviceId,
    autoPromptDownload: config.autoPromptDownload,
    modelDir: activeBaseDir(),
    defaultModelDir,
    customModelDir: config.modelDir,
    micPermission: getMicPermissionStatus({ systemPreferences, platform }),
  })

  const emit = () => {
    try { onStatus?.(snapshot()) } catch { /* isolate listener */ }
  }

  const setState = (patch) => {
    state = { ...state, ...patch }
    emit()
  }

  const readFreeBytes = async (dirPath = activeBaseDir()) => {
    if (statfsImpl) {
      const existing = await findNearestExistingDir(dirPath)
      if (!existing) return null
      try {
        const s = await statfsImpl(existing)
        const calc = Number(s.bavail) * Number(s.bsize)
        return Number.isFinite(calc) && calc >= 0 ? calc : null
      } catch {
        return null
      }
    }
    return probeFreeBytes(dirPath)
  }

  const refreshDiskStats = async (signal) => {
    if (!available) return null
    const paths = resolvePaths()
    const [cached, installedBytes, freeBytes] = await Promise.all([
      inspectCache(signal).catch(() => null),
      measureInstalledBytes(paths).catch(() => 0),
      readFreeBytes(activeBaseDir()),
    ])
    const installed = Boolean(cached)
    state = { ...state, installed, installedBytes, freeBytes }
    if (!preparePromise && state.phase !== 'ready' && state.phase !== 'waking') {
      if (installed && (state.phase === 'unprepared' || state.phase === 'failed')) {
        state = { ...state, phase: 'standby', error: undefined, progress: undefined }
      } else if (!installed && state.phase === 'standby') {
        state = { ...state, phase: 'unprepared' }
      }
    }
    return cached
  }

  const killWorker = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    const cur = worker
    worker = null
    if (cur && cur.child && cur.child.exitCode === null && !cur.child.killed) {
      try { cur.child.kill('SIGKILL') } catch { /* ignore */ }
    }
  }

  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer)
    if (idleTimeoutMs <= 0) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      killWorker()
      if (state.phase === 'ready') setState({ phase: 'standby' })
    }, idleTimeoutMs)
    idleTimer.unref?.()
  }

  const ensureWorker = async (paths, signal) => {
    if (signal?.aborted || disposed) {
      throw Object.assign(new Error('Worker start cancelled'), { code: 'E_ABORTED' })
    }
    if (worker && worker.child.exitCode === null) {
      armIdleTimer()
      return worker
    }
    if (workerBootPromise) return workerBootPromise
    setState({ phase: 'waking', error: undefined })
    workerBootPromise = (async () => {
      if (signal?.aborted || disposed) {
        throw Object.assign(new Error('Worker start cancelled'), { code: 'E_ABORTED' })
      }
      const token = crypto.randomBytes(32).toString('hex')
      const workerArg = JSON.stringify({
        model: paths.model,
        tokens: paths.tokens,
        vad: paths.vad,
        maxAudioBytes,
        threads: 2,
      })
      const env = {
        ...process.env,
        DSH_SPEECH_TOKEN: token,
        ...(electronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      }
      const child = spawn(execPath, [resolvedWorker, workerArg], {
        cwd: path.dirname(resolvedWorker),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderrTail = ''
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-4096) })

      const port = await new Promise((resolve, reject) => {
        let out = ''
        let done = false
        const finish = (err, value) => {
          if (done) return
          done = true
          clearTimeout(timer)
          signal?.removeEventListener?.('abort', onAbort)
          child.stdout?.off('data', onData)
          child.off('exit', onExit)
          child.off('error', onErr)
          if (err) {
            if (child.exitCode === null && !child.killed) {
              try { child.kill('SIGKILL') } catch { /* ignore */ }
            }
            reject(err)
          } else {
            resolve(value)
          }
        }
        const onAbort = () => {
          finish(Object.assign(new Error('Worker start cancelled'), { code: 'E_ABORTED' }))
        }
        const onData = (chunk) => {
          out += chunk.toString('utf8')
          if (Buffer.byteLength(out) > 8192) {
            finish(new Error('Speech worker readiness output exceeded limit'))
            return
          }
          const nl = out.indexOf('\n')
          if (nl < 0) return
          try {
            const parsed = JSON.parse(out.slice(0, nl))
            if (!Number.isInteger(parsed?.port) || parsed.port < 1 || parsed.port > 65535) {
              throw new Error('Invalid worker port')
            }
            finish(null, parsed.port)
          } catch (err) {
            finish(new Error(`Invalid speech worker readiness: ${err.message}`))
          }
        }
        const onExit = (code) => finish(new Error(`Speech worker exited (${code}): ${stderrTail.trim() || 'no stderr'}`))
        const onErr = (err) => finish(err)
        const timer = setTimeout(() => {
          finish(Object.assign(new Error('Speech worker startup timed out'), { code: 'E_SPEECH_TIMEOUT' }))
        }, workerStartTimeoutMs)
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener?.('abort', onAbort, { once: true })
        child.stdout?.on('data', onData)
        child.once('exit', onExit)
        child.once('error', onErr)
      })

      const entry = { child, port, token, stderrTail }
      worker = entry
      child.once('exit', () => {
        if (worker === entry) {
          worker = null
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
          if (state.phase === 'ready' || state.phase === 'waking') {
            setState({ phase: state.installed ? 'standby' : 'unprepared' })
          }
        }
      })
      setState({ phase: 'ready', error: undefined })
      armIdleTimer()
      return entry
    })().finally(() => {
      workerBootPromise = null
    })
    return workerBootPromise
  }

  const postWavToWorker = (entry, wavBuf, language, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Transcription cancelled'), { code: 'E_ABORTED' }))
      return
    }
    let settled = false
    const settle = (err, val) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve(val)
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
      const chunks = []
      let total = 0
      res.on('data', (chunk) => {
        total += chunk.length
        if (total > 2 * 1024 * 1024) {
          req.destroy(new Error('Speech worker response exceeded size limit'))
          return
        }
        chunks.push(chunk)
      })
      res.on('aborted', () => {
        settle(Object.assign(new Error('Speech worker response aborted'), { code: 'E_SPEECH_FAILED' }))
      })
      res.on('error', (err) => settle(err))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode !== 200) {
          let errMsg = `Speech worker HTTP ${res.statusCode}`
          try {
            const parsed = JSON.parse(body)
            if (parsed?.error) errMsg = String(parsed.error)
          } catch { /* ignore */ }
          settle(Object.assign(new Error(errMsg), { code: 'E_SPEECH_FAILED' }))
          return
        }
        try {
          const parsed = JSON.parse(body)
          settle(null, {
            text: typeof parsed?.text === 'string' ? parsed.text.trim() : '',
            audioSeconds: Number(parsed?.audioSeconds) || 0,
            inferenceSeconds: Number(parsed?.inferenceSeconds) || 0,
          })
        } catch (err) {
          settle(Object.assign(new Error(`Invalid worker JSON: ${err.message}`), { code: 'E_SPEECH_FAILED' }))
        }
      })
    })
    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error('Transcription timed out'), { code: 'E_SPEECH_TIMEOUT' }))
    }, transcribeTimeoutMs)
    const onAbort = () => {
      req.destroy(Object.assign(new Error('Transcription cancelled'), { code: 'E_ABORTED' }))
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    req.on('error', (err) => settle(err))
    req.end(wavBuf)
  })

  const validateDir = async (dirPath) => {
    const candidate = typeof dirPath === 'string' && dirPath.trim() ? dirPath.trim() : activeBaseDir()
    const resolved = path.isAbsolute(candidate) ? path.resolve(candidate) : candidate
    const alreadyInstalled = path.isAbsolute(resolved)
      ? Boolean(await inspectCache(undefined, resolved).catch(() => null))
      : false
    return validateModelDirectory(candidate, {
      requiredBytes: totalModelBytes || 250 * 1024 * 1024,
      recommendedBytes: minFreeBytes,
      alreadyInstalled,
      statfsImpl,
    })
  }

  const applyConfigure = async (patch = {}, { abortPrepare = true, signal } = {}) => {
    if (!patch || typeof patch !== 'object') return snapshot()
    let hasModelDirPatch = false
    let normalizedModelDir = ''
    if (typeof patch.modelDir === 'string') {
      hasModelDirPatch = true
      const trimmed = patch.modelDir.trim()
      if (!trimmed) {
        normalizedModelDir = ''
      } else {
        const check = await validateDir(trimmed)
        if (!check.ok) {
          throw Object.assign(new Error(check.message || 'Invalid model directory'), { code: check.errorCode || 'E_SPEECH_DIR_INVALID' })
        }
        normalizedModelDir = check.path === defaultModelDir ? '' : check.path
      }
    }
    if (signal?.aborted || disposed) {
      throw Object.assign(new Error('Preparation cancelled'), { code: 'E_ABORTED' })
    }

    const next = { ...config }
    let dirChanged = false
    let disabledNow = false

    if (typeof patch.enabled === 'boolean') {
      if (config.enabled && !patch.enabled) disabledNow = true
      next.enabled = patch.enabled
    }
    if (typeof patch.downloadSource === 'string') {
      next.downloadSource = normalizeDownloadSource(patch.downloadSource)
    }
    if (typeof patch.language === 'string') {
      next.language = normalizeLanguage(patch.language)
    }
    if (typeof patch.inputDeviceId === 'string') {
      next.inputDeviceId = patch.inputDeviceId.slice(0, 256)
    }
    if (typeof patch.autoPromptDownload === 'boolean') {
      next.autoPromptDownload = patch.autoPromptDownload
    }
    if (hasModelDirPatch) {
      if (normalizedModelDir !== config.modelDir) dirChanged = true
      next.modelDir = normalizedModelDir
    }

    config = next
    writePersistedConfig(configPath, config)

    if (disabledNow) {
      transcribeGen += 1
      if (prepareAbort) prepareAbort.abort()
      if (activeRequestAbort) activeRequestAbort.abort()
      killWorker()
      state = { ...state, phase: state.installed ? 'standby' : 'unprepared', progress: undefined, error: undefined }
    } else if (dirChanged) {
      transcribeGen += 1
      if (abortPrepare && prepareAbort) prepareAbort.abort()
      if (activeRequestAbort) activeRequestAbort.abort()
      killWorker()
      state = { ...state, phase: available ? 'unprepared' : 'unavailable', progress: undefined, error: undefined }
    }

    await refreshDiskStats()
    emit()
    return snapshot()
  }

  return {
    async status() {
      await refreshDiskStats()
      return snapshot()
    },

    validateDir,

    configure(patch = {}) {
      return applyConfigure(patch, { abortPrepare: true })
    },

    async requestMicPermission() {
      const res = await requestMicPermission({
        systemPreferences,
        platform,
        shell,
        openSettingsOnDenied: Boolean(shell),
      })
      emit()
      return res
    },

    prepare(opts = {}) {
      if (!available) {
        return Promise.reject(Object.assign(new Error('Local speech runtime is unavailable on this platform'), { code: 'E_SPEECH_UNAVAILABLE' }))
      }
      if (disposed) {
        return Promise.reject(Object.assign(new Error('Preparation cancelled'), { code: 'E_ABORTED' }))
      }
      if (preparePromise) return preparePromise

      const ac = new AbortController()
      prepareAbort = ac
      let activeSource = config.downloadSource
      let targetDir = activeBaseDir()

      preparePromise = (async () => {
        // Apply optional source/dir overrides without aborting this prepare's own controller.
        if (opts && typeof opts === 'object' && (opts.downloadSource !== undefined || opts.modelDir !== undefined)) {
          await applyConfigure({
            ...(opts.downloadSource !== undefined ? { downloadSource: opts.downloadSource } : {}),
            ...(opts.modelDir !== undefined ? { modelDir: opts.modelDir } : {}),
          }, { abortPrepare: false, signal: ac.signal })
        }
        if (ac.signal.aborted || disposed) {
          throw Object.assign(new Error('Preparation cancelled'), { code: 'E_ABORTED' })
        }
        activeSource = config.downloadSource
        targetDir = activeBaseDir()
        const dirCheck = await validateDir(targetDir)
        if (!dirCheck.ok) {
          const errCode = dirCheck.errorCode || 'E_SPEECH_DIR_INVALID'
          const errMsg = dirCheck.message || 'Selected model directory is invalid'
          setState({ phase: 'failed', progress: undefined, error: { code: errCode, message: errMsg, source: activeSource } })
          throw Object.assign(new Error(errMsg), { code: errCode })
        }

        const activeOrigins = originsForDownloadSource(activeSource, modelOrigins, sourceOrigins)
        setState({ phase: 'checking', error: undefined, progress: undefined })
        const existing = await inspectCache(ac.signal)
        if (existing) {
          const bytes = await measureInstalledBytes(existing)
          setState({
            phase: worker ? 'ready' : 'standby',
            installed: true,
            installedBytes: bytes,
            error: undefined,
            progress: undefined,
          })
          return snapshot()
        }
        const paths = resolvePaths()
        let baseDone = 0
        const items = [
          { asset: manifest.model, dest: paths.model, skip: Boolean(modelDirOverride) },
          { asset: manifest.tokens, dest: paths.tokens, skip: Boolean(modelDirOverride) },
          { asset: manifest.vad, dest: paths.vad, skip: Boolean(vadPathOverride) },
        ]
        for (const item of items) {
          if (item.skip) { baseDone += item.asset.bytes; continue }
          await downloadVerifiedAsset({
            asset: item.asset,
            destPath: item.dest,
            origins: activeOrigins,
            fetchImpl,
            signal: ac.signal,
            onProgress: ({ resource, completedBytes }) => {
              const overall = Math.min(totalModelBytes, baseDone + completedBytes)
              const pct = totalModelBytes > 0 ? Math.min(100, Math.round((overall / totalModelBytes) * 100)) : 0
              setState({
                phase: 'downloading',
                progress: { resource, completedBytes: overall, totalBytes: totalModelBytes, pct, source: activeSource },
              })
            },
          })
          baseDone += item.asset.bytes
        }
        setState({ phase: 'verifying', progress: undefined })
        const verified = await inspectCache(ac.signal)
        if (!verified) {
          throw Object.assign(new Error('Downloaded speech model verification failed'), { code: 'E_SPEECH_INTEGRITY' })
        }
        const bytes = await measureInstalledBytes(verified)
        const freeBytes = await readFreeBytes(targetDir)
        setState({
          phase: 'standby',
          installed: true,
          installedBytes: bytes,
          ...(freeBytes !== null ? { freeBytes } : {}),
          error: undefined,
          progress: undefined,
        })
        return snapshot()
      })().catch(async (err) => {
        const curPaths = resolvePaths()
        const [installedBytes, freeBytes] = await Promise.all([
          measureInstalledBytes(curPaths).catch(() => state.installedBytes),
          readFreeBytes(targetDir).catch(() => state.freeBytes),
        ])
        if (ac.signal.aborted || err?.code === 'E_ABORTED') {
          setState({
            phase: state.installed ? 'standby' : 'unprepared',
            installedBytes,
            ...(freeBytes !== null ? { freeBytes } : {}),
            progress: undefined,
            error: undefined,
          })
          throw Object.assign(new Error('Preparation cancelled'), { code: 'E_ABORTED' })
        }
        const code = typeof err?.code === 'string' && err.code.startsWith('E_') ? err.code : 'E_SPEECH_PREPARE_FAILED'
        const message = String(err?.message || 'Failed to prepare local speech model').slice(0, 240)
        setState({
          phase: 'failed',
          installedBytes,
          ...(freeBytes !== null ? { freeBytes } : {}),
          progress: undefined,
          error: {
            code,
            message,
            source: activeSource,
            ...(typeof err?.resource === 'string' && err.resource ? { resource: err.resource } : {}),
            ...(typeof err?.host === 'string' && err.host ? { host: err.host } : {}),
            ...(typeof err?.httpStatus === 'number' ? { httpStatus: err.httpStatus } : {}),
          },
        })
        throw Object.assign(new Error(message), { code })
      }).finally(() => {
        if (prepareAbort === ac) prepareAbort = null
        preparePromise = null
      })
      return preparePromise
    },

    cancelPrepare() {
      if (prepareAbort) prepareAbort.abort()
      return snapshot()
    },

    unloadWorker() {
      killWorker()
      if (state.phase === 'ready' || state.phase === 'waking') {
        setState({ phase: state.installed ? 'standby' : 'unprepared' })
      } else {
        emit()
      }
      return snapshot()
    },

    async deleteModels() {
      transcribeGen += 1
      if (prepareAbort) prepareAbort.abort()
      if (activeRequestAbort) activeRequestAbort.abort()
      killWorker()
      if (manifest) {
        const paths = resolvePaths()
        for (const f of [paths.model, paths.tokens, paths.vad]) {
          await fsp.rm(f, { force: true }).catch(() => {})
        }
        // Clean leftover .part files inside our managed subdirectories only
        for (const sub of [paths.modelDir, paths.vadDir]) {
          try {
            const entries = await fsp.readdir(sub)
            for (const name of entries) {
              if (name.endsWith('.part')) {
                await fsp.rm(path.join(sub, name), { force: true }).catch(() => {})
              }
            }
            const remaining = await fsp.readdir(sub)
            if (remaining.length === 0) await fsp.rmdir(sub).catch(() => {})
          } catch { /* ignore */ }
        }
      }
      const freeBytes = await readFreeBytes(activeBaseDir())
      setState({
        phase: available ? 'unprepared' : 'unavailable',
        installed: false,
        installedBytes: 0,
        ...(freeBytes !== null ? { freeBytes } : {}),
        progress: undefined,
        error: undefined,
      })
      return snapshot()
    },

    transcribe({ audioBase64, language }) {
      if (!available) {
        return Promise.reject(Object.assign(new Error('Local speech runtime is unavailable'), { code: 'E_SPEECH_UNAVAILABLE' }))
      }
      if (!config.enabled) {
        return Promise.reject(Object.assign(new Error('Voice input is disabled in settings'), { code: 'E_SPEECH_DISABLED' }))
      }
      if (typeof audioBase64 !== 'string' || !audioBase64.length) {
        return Promise.reject(Object.assign(new Error('Missing audio payload'), { code: 'E_SPEECH_EMPTY' }))
      }
      if (audioBase64.length > Math.ceil(maxAudioBytes / 3) * 4 + 4) {
        return Promise.reject(Object.assign(new Error('Audio payload exceeds maximum byte limit'), { code: 'E_SPEECH_TOO_LARGE' }))
      }
      const wavBuf = Buffer.from(audioBase64, 'base64')
      try {
        validateWavBuffer(wavBuf, maxAudioBytes, maxDurationSeconds)
      } catch (err) {
        return Promise.reject(err)
      }
      const requestedLang = typeof language === 'string' && language.trim() ? normalizeLanguage(language) : 'auto'
      const normLang = requestedLang !== 'auto' ? requestedLang : config.language
      const myGen = transcribeGen

      const run = serialTail.then(async () => {
        if (disposed || !config.enabled || myGen !== transcribeGen) {
          throw Object.assign(new Error('Transcription cancelled'), { code: !config.enabled ? 'E_SPEECH_DISABLED' : 'E_ABORTED' })
        }
        const ac = new AbortController()
        activeRequestAbort = ac
        try {
          const paths = await inspectCache(ac.signal)
          if (!paths) {
            setState({ phase: 'unprepared', installed: false, error: undefined })
            throw Object.assign(new Error('Local speech model is not downloaded yet'), { code: 'E_SPEECH_UNPREPARED' })
          }
          if (disposed || !config.enabled || myGen !== transcribeGen) {
            throw Object.assign(new Error('Transcription cancelled'), { code: 'E_ABORTED' })
          }
          const entry = await ensureWorker(paths, ac.signal)
          const res = await postWavToWorker(entry, wavBuf, normLang, ac.signal)
          armIdleTimer()
          return res
        } catch (err) {
          if (ac.signal.aborted || err?.code === 'E_ABORTED') {
            killWorker()
            throw Object.assign(new Error('Transcription cancelled'), { code: 'E_ABORTED' })
          }
          if (err?.code !== 'E_SPEECH_INVALID_AUDIO' && err?.code !== 'E_SPEECH_UNPREPARED' && err?.code !== 'E_SPEECH_DISABLED') {
            killWorker()
          }
          throw err
        } finally {
          if (activeRequestAbort === ac) activeRequestAbort = null
        }
      })
      serialTail = run.then(() => {}, () => {})
      return run
    },

    cancelTranscribe() {
      transcribeGen += 1
      if (activeRequestAbort) {
        activeRequestAbort.abort()
        killWorker()
      }
      return { ok: true }
    },

    shutdown() {
      disposed = true
      transcribeGen += 1
      if (prepareAbort) prepareAbort.abort()
      if (activeRequestAbort) activeRequestAbort.abort()
      killWorker()
    },
  }
}

function registerLocalSpeechIpc({ app, ipcMain, dialog, shell, trusted, getWindow, systemPreferences }) {
  const pkgDir = resolveSenseVoicePackageDir({
    isPackaged: Boolean(app.isPackaged),
    resourcesPath: process.resourcesPath,
  })
  const userData = app.getPath('userData')
  const manager = createLocalSpeechManager({
    dataRoot: path.join(userData, 'speech-models'),
    configPath: path.join(userData, 'speech-config.json'),
    defaultEnabled: false,
    packageDir: pkgDir,
    systemPreferences,
    shell,
    onStatus: (snap) => {
      const win = getWindow?.()
      if (win && !win.isDestroyed()) {
        try { win.webContents.send('aa:speech:status', snap) } catch { /* ignore */ }
      }
    },
  })

  const wrap = (channel, fn) => {
    ipcMain.handle(channel, async (e, input) => {
      trusted(e)
      try {
        return { ok: true, value: await fn(input) }
      } catch (err) {
        const code = typeof err?.code === 'string' && /^E_[A-Z0-9_]+$/.test(err.code) ? err.code : 'E_SPEECH_FAILED'
        return { ok: false, error: { code, message: String(err?.message || 'Speech operation failed').slice(0, 240) } }
      }
    })
  }

  wrap('aa:speech:status', () => manager.status())
  wrap('aa:speech:configure', (input) => manager.configure(input && typeof input === 'object' ? input : {}))
  wrap('aa:speech:validate-dir', (input) => manager.validateDir(typeof input?.path === 'string' ? input.path : ''))
  wrap('aa:speech:pick-dir', async () => {
    if (!dialog || typeof dialog.showOpenDialog !== 'function') {
      throw Object.assign(new Error('Folder picker is unavailable'), { code: 'E_SPEECH_UNAVAILABLE' })
    }
    const cur = await manager.status()
    const defaultPath = (await findNearestExistingDir(cur.modelDir)) || app.getPath('home')
    const r = await dialog.showOpenDialog(getWindow?.() ?? undefined, {
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    })
    if (r.canceled || !r.filePaths?.[0]) return { cancelled: true }
    const validation = await manager.validateDir(r.filePaths[0])
    return { cancelled: false, validation }
  })
  wrap('aa:speech:reveal-dir', async () => {
    if (!shell) throw Object.assign(new Error('Shell unavailable'), { code: 'E_SPEECH_UNAVAILABLE' })
    const cur = await manager.status()
    const target = (await findNearestExistingDir(cur.modelDir)) || (await findNearestExistingDir(cur.defaultModelDir))
    if (!target) throw Object.assign(new Error('Model directory does not exist yet'), { code: 'E_SPEECH_DIR_INVALID' })
    if (typeof shell.openPath === 'function') {
      const errStr = await shell.openPath(target)
      if (errStr) shell.showItemInFolder?.(target)
    } else {
      shell.showItemInFolder?.(target)
    }
    return { revealed: true, path: target }
  })
  wrap('aa:speech:delete-models', () => manager.deleteModels())
  wrap('aa:speech:unload', () => manager.unloadWorker())
  wrap('aa:speech:request-mic', () => manager.requestMicPermission())
  wrap('aa:speech:prepare', (input) => manager.prepare(input && typeof input === 'object' ? input : {}))
  wrap('aa:speech:cancel-prepare', () => manager.cancelPrepare())
  wrap('aa:speech:transcribe', (input) => manager.transcribe({
    audioBase64: typeof input?.audioBase64 === 'string' ? input.audioBase64 : '',
    language: typeof input?.language === 'string' ? input.language : 'auto',
  }))
  wrap('aa:speech:cancel-transcribe', () => manager.cancelTranscribe())

  return manager
}

module.exports = {
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_MAX_DURATION_SECONDS,
  RECOMMENDED_FREE_BYTES,
  normalizeLanguage,
  normalizeDownloadSource,
  originsForDownloadSource,
  validateWavBuffer,
  validateModelDirectory,
  resolveSenseVoicePackageDir,
  loadAssetsManifest,
  verifyFile,
  downloadVerifiedAsset,
  createLocalSpeechManager,
  registerLocalSpeechIpc,
}
