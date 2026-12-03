// Chief startup lifecycle helpers: early pairing before model-standby + atomic status heartbeat file.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

function scrubValue(value, secrets) {
  if (typeof value !== 'string' || !secrets.length) return value
  let out = value
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) out = out.split(s).join('[REDACTED]')
  }
  return out
}

/**
 * Atomically write a payload-free Chief runtime status file (`$AA_HOME/node/status.json`)
 * so installers (`install-server.sh`) and diagnostics (`diagnose_server`) can deterministically
 * verify whether Chief reached `awaiting_model`, `starting`, `online`, or `error`.
 */
export function writeChiefStatus(statusFile, payload, secrets = []) {
  try {
    mkdirSync(dirname(statusFile), { recursive: true, mode: 0o700 })
    const clean = {
      pid: process.pid,
      updatedAt: Date.now(),
      ...payload,
    }
    if (typeof clean.error === 'string') clean.error = scrubValue(clean.error, secrets).slice(0, 400)
    if (typeof clean.message === 'string') clean.message = scrubValue(clean.message, secrets).slice(0, 400)
    const tmp = `${statusFile}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', { mode: 0o640 })
    renameSync(tmp, statusFile)
    return clean
  } catch {
    return null
  }
}

/**
 * Exchange a one-time `AA_PAIR_CODE` for a durable `device-token.json` BEFORE entering
 * the `awaiting_model` standby loop. This prevents the 1-hour pairing code TTL from
 * expiring while Chief waits for the user to sync a Model API from a client.
 */
export async function ensurePairedBeforeStandby({
  hubBase,
  hubWsUrl,
  store,
  pairCode,
  isChief = true,
  hostName = 'anywhereai-chief',
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  isAborted = () => false,
  maxAttempts = 10,
  retryDelayMs = 2000,
}) {
  const existing = store.load()
  if (existing && existing.deviceId && existing.deviceToken) {
    return { paired: 'existing', credentials: existing }
  }
  const code = typeof pairCode === 'string' ? pairCode.trim() : ''
  if (!code) {
    throw Object.assign(
      new Error('AA_PAIR_CODE is required for initial pairing (or pre-provision node/device-token.json)'),
      { code: 'E_PAIRING_REQUIRED' },
    )
  }

  const base = String(hubBase || '').replace(/\/+$/, '')
  const body = JSON.stringify({
    protocolVersions: ['1.0'],
    pairingCode: code,
    device: {
      id: `${isChief ? 'chief' : 'dsh'}-${String(hostName || 'host').slice(0, 80)}`,
      name: isChief ? 'AnywhereAI Super Agent' : 'AnywhereAI DSH',
      platform: process.platform === 'darwin' ? 'macos' : 'linux',
      os: { name: process.platform },
      app: { name: isChief ? 'AnywhereAI Chief' : 'AnywhereAI DSH', version: '0.1.0' },
    },
    client: { kind: 'node', version: '0.1.0' },
  })

  let lastErr
  for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt++) {
    if (isAborted()) {
      throw Object.assign(new Error('Chief pairing aborted during shutdown'), { code: 'E_ABORTED' })
    }
    try {
      const res = await fetchImpl(`${base}/api/v1/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(10_000),
      })
      const parsed = await res.json().catch(() => null)
      if (res.ok && parsed && typeof parsed.deviceId === 'string' && typeof parsed.deviceToken === 'string') {
        const credentials = {
          deviceId: parsed.deviceId,
          deviceToken: parsed.deviceToken,
          ...(typeof parsed.tokenId === 'string' && parsed.tokenId ? { tokenId: parsed.tokenId } : {}),
          hubUrl: hubWsUrl,
        }
        store.save(credentials)
        return { paired: 'fresh', credentials }
      }
      const errCode = typeof parsed?.error?.code === 'string' ? parsed.error.code : `HTTP_${res.status}`
      const errMsg = typeof parsed?.error?.message === 'string' ? parsed.error.message : `pair failed with HTTP ${res.status}`
      // Non-retriable 4xx (e.g. E_PAIRING_INVALID / expired code): fail immediately.
      if (res.status >= 400 && res.status < 500) {
        throw Object.assign(new Error(`${errCode}: ${errMsg}`), { code: errCode })
      }
      lastErr = Object.assign(new Error(`${errCode}: ${errMsg}`), { code: errCode })
    } catch (error) {
      if (error && typeof error === 'object' && typeof error.code === 'string' && /^E_/.test(error.code)) {
        throw error
      }
      lastErr = error
    }
    if (attempt < maxAttempts && !isAborted()) {
      await sleepImpl(retryDelayMs)
    }
  }
  throw lastErr ?? new Error('Chief pairing failed after retries')
}
