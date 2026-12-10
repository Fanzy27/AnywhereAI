/**
 * Server-side cached proxy for AnywhereAI's `update-manifest.json`.
 *
 * Security & reliability invariants:
 * - Manual redirect handling (`redirect: 'manual'`, max 5 hops) validating every hop via `isSafeManifestUrl`.
 * - Blocks SSRF targets (loopback, RFC1918 private IPs, link-local 169.254.0.0/16, IPv6 ULA/link-local)
 *   unless `allowLoopbackHttp` is explicitly enabled via `AA_UPDATE_FEED_URL`.
 * - Caps response bodies at 2 MB to prevent memory exhaustion.
 * - Enforces a minimum refresh cooldown (default 30s) so `?refresh=1` cannot amplify upstream requests.
 * - Strictly validates manifest schema (`version` semver, non-array object `platforms`, safe HTTPS URLs).
 */
import { Readable } from 'node:stream'

const DEFAULT_GITHUB_REPO = 'Fanzy27/AnywhereAI'
const DEFAULT_MIRROR_FALLBACKS = ['https://ghfast.top/', 'https://gh-proxy.com/']
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000 // 10 minutes
const DEFAULT_MIN_REFRESH_COOLDOWN_MS = 30_000 // 30 seconds
const DEFAULT_FETCH_TIMEOUT_MS = 12_000
const MAX_REDIRECT_HOPS = 5
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024 // 2 MB
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export interface UpdateManifestProxyOptions {
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  cacheTtlMs?: number
  minRefreshCooldownMs?: number
  fetchTimeoutMs?: number
  nowFn?: () => number
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (
    h.includes(':') &&
    (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('::ffff:'))
  ) {
    return true
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (m) {
    const a = Number(m[1])
    const b = Number(m[2])
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true // AWS/cloud metadata link-local
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  }
  // Reject raw numeric / hex / octal IP tricks (e.g., 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true
  return false
}

export function isSafeManifestUrl(rawUrl: string, allowLoopbackHttp = false): boolean {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return false
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    return false
  }
  if (u.username || u.password || !u.hostname) return false
  if (allowLoopbackHttp && u.protocol === 'http:') {
    return isLoopbackHost(u.hostname)
  }
  if (u.protocol !== 'https:') return false
  if (isPrivateOrLocalHost(u.hostname)) return false
  return true
}

export function normalizeMirrorPrefix(raw: string | undefined): string {
  const s = String(raw ?? '').trim()
  if (!s || s.length < 8 || s.length > 512) return ''
  if (!isSafeManifestUrl(s, false)) return ''
  return s.endsWith('/') ? s : `${s}/`
}

export function buildManifestCandidateUrls(rawUrl: string, opts: { mirrorPrefix?: string; mirrorFallbacks?: string[] } = {}): string[] {
  const url = String(rawUrl || '').trim()
  if (!url) return []
  const isGithub = /^https:\/\/(?:github\.com|raw\.githubusercontent\.com|objects\.githubusercontent\.com)\//i.test(url)
  if (!isGithub) return [url]

  const explicit = normalizeMirrorPrefix(opts.mirrorPrefix)
  const fallbacks = (opts.mirrorFallbacks ?? DEFAULT_MIRROR_FALLBACKS)
    .map((m) => normalizeMirrorPrefix(m))
    .filter(Boolean)

  const out: string[] = []
  const push = (u: string) => {
    if (u && !out.includes(u)) out.push(u)
  }
  if (explicit) {
    push(`${explicit}${url}`)
    push(url)
  } else {
    push(url)
    for (const m of fallbacks) push(`${m}${url}`)
  }
  return out
}

function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*([0-9a-fA-F]{64})\s+\*?([^\s].*?)\s*$/.exec(line)
    if (m && m[1] && m[2]) {
      const name = m[2].trim().split(/[\\/]/).pop() || ''
      if (name) map.set(name, m[1].toLowerCase())
    }
  }
  return map
}

function sanitizeValidatedManifest(raw: unknown, allowLoopbackHttp: boolean): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj['schemaVersion'] !== 1) return null
  const version = typeof obj['version'] === 'string' ? obj['version'].trim().replace(/^v/i, '') : ''
  if (!SEMVER_RE.test(version)) return null
  const platforms = obj['platforms']
  if (!platforms || typeof platforms !== 'object' || Array.isArray(platforms)) return null

  // Validate URL fields inside platforms & top-level releaseUrl
  const releaseUrl = typeof obj['releaseUrl'] === 'string' && isSafeManifestUrl(obj['releaseUrl'], allowLoopbackHttp)
    ? obj['releaseUrl']
    : undefined

  const cleanPlatforms: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(platforms as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue
    const rec = { ...(v as Record<string, unknown>) }
    if (typeof rec['url'] === 'string' && !isSafeManifestUrl(rec['url'], allowLoopbackHttp)) {
      continue
    }
    if (typeof rec['fallbackUrl'] === 'string' && !isSafeManifestUrl(rec['fallbackUrl'], allowLoopbackHttp)) {
      delete rec['fallbackUrl']
    }
    if (typeof rec['releaseUrl'] === 'string' && !isSafeManifestUrl(rec['releaseUrl'], allowLoopbackHttp)) {
      delete rec['releaseUrl']
    }
    cleanPlatforms[k] = rec
  }

  let cleanWebBundle: Record<string, unknown> | undefined
  if (obj['webBundle'] && typeof obj['webBundle'] === 'object' && !Array.isArray(obj['webBundle'])) {
    const wb = obj['webBundle'] as Record<string, unknown>
    if (typeof wb['url'] === 'string' && isSafeManifestUrl(wb['url'], allowLoopbackHttp)) {
      cleanWebBundle = wb
    }
  }

  return {
    ...obj,
    version,
    ...(releaseUrl ? { releaseUrl } : {}),
    platforms: cleanPlatforms,
    ...(cleanWebBundle ? { webBundle: cleanWebBundle } : {}),
  }
}

function normalizeGitHubReleasePayload(
  raw: Record<string, unknown>,
  checksums: Map<string, string>,
  repo: string,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> | null {
  const tagName = typeof raw['tag_name'] === 'string' ? raw['tag_name'].trim() : ''
  const assets = Array.isArray(raw['assets']) ? raw['assets'] as Array<Record<string, unknown>> : null
  if (!tagName || !assets) return null
  const version = tagName.replace(/^v/i, '')
  const verParts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!SEMVER_RE.test(version) || !verParts) return null

  const byName = new Map<string, { filename: string; url: string; size: number; sha256: string | null }>()
  for (const a of assets) {
    if (typeof a?.['name'] === 'string' && typeof a?.['browser_download_url'] === 'string') {
      byName.set(a['name'], {
        filename: a['name'],
        url: a['browser_download_url'],
        size: typeof a['size'] === 'number' ? a['size'] : 0,
        sha256: checksums.get(a['name']) ?? null,
      })
    }
  }
  const pick = (name: string, extra: Record<string, unknown> = {}) => {
    const a = byName.get(name)
    return a ? { ...a, ...extra } : null
  }
  const releaseUrl = typeof raw['html_url'] === 'string' && isSafeManifestUrl(raw['html_url'], false)
    ? raw['html_url']
    : `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`

  const platforms: Record<string, unknown> = {}
  const macArmZip = pick('AnywhereAI-mac-arm64.zip', { strategy: 'in-app', installKind: 'swap' })
  const macArmDmg = pick('AnywhereAI-mac-arm64.dmg', { strategy: 'remind' })
  if (macArmZip) platforms['darwin-arm64'] = macArmZip
  else if (macArmDmg) platforms['darwin-arm64'] = macArmDmg

  const macX64Zip = pick('AnywhereAI-mac-x64.zip', { strategy: 'in-app', installKind: 'swap' })
  const macX64Dmg = pick('AnywhereAI-mac-x64.dmg', { strategy: 'remind' })
  if (macX64Zip) platforms['darwin-x64'] = macX64Zip
  else if (macX64Dmg) platforms['darwin-x64'] = macX64Dmg

  const appImg = pick('AnywhereAI-linux-x64.AppImage', { strategy: 'in-app', installKind: 'swap' })
  if (appImg) platforms['linux-x64-appimage'] = appImg
  const deb = pick('AnywhereAI-linux-x64.deb', { strategy: 'remind' })
  if (deb) platforms['linux-x64-deb'] = deb
  const exe = pick('AnywhereAI-win-x64.exe', { strategy: 'in-app', installKind: 'installer', signed: false })
  if (exe) platforms['win32-x64'] = exe
  const apk = pick('AnywhereAI-android.apk', { strategy: 'in-app', installKind: 'apk' })
  if (apk) platforms['android'] = apk

  const rawIos = (env['AA_IOS_TESTFLIGHT_URL'] || '').trim()
  const iosUrl = rawIos && isSafeManifestUrl(rawIos, false) ? rawIos : releaseUrl
  platforms['ios'] = { strategy: 'remind', url: iosUrl, releaseUrl }

  const webBundle = pick('anywhereai-web-bundle.tar.gz', {
    strategy: 'hot-reload',
    webVersion: version,
    minNativeVersion: `${Number(verParts[1])}.${Number(verParts[2])}.0`,
  })

  return {
    schemaVersion: 1,
    version,
    tag: tagName,
    publishedAt: typeof raw['published_at'] === 'string' ? raw['published_at'] : null,
    repo,
    releaseUrl,
    releaseNotes: typeof raw['body'] === 'string' ? raw['body'] : '',
    platforms,
    ...(webBundle ? { webBundle } : {}),
  }
}

async function readBoundedText(res: Response, maxBytes = MAX_MANIFEST_BYTES): Promise<string> {
  if (!res.body) {
    const txt = await res.text()
    if (Buffer.byteLength(txt, 'utf8') > maxBytes) {
      throw new Error('Response exceeds maximum allowed size')
    }
    return txt
  }
  const stream = typeof (res.body as ReadableStream).getReader === 'function'
    ? Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream)
    : (res.body as unknown as NodeJS.ReadableStream)
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.length
    if (total > maxBytes) {
      if ('destroy' in stream && typeof stream.destroy === 'function') stream.destroy()
      throw new Error('Response exceeds maximum allowed size')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function createUpdateManifestProxy(opts: UpdateManifestProxyOptions = {}) {
  const env = opts.env ?? process.env
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  const minRefreshCooldownMs = opts.minRefreshCooldownMs ?? DEFAULT_MIN_REFRESH_COOLDOWN_MS
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const nowFn = opts.nowFn ?? (() => Date.now())

  let cachedManifest: Record<string, unknown> | null = null
  let cachedAt = 0
  let inFlight: Promise<Record<string, unknown>> | null = null

  async function fetchWithSafeRedirects(startUrl: string, allowLoopbackHttp: boolean, headers: Record<string, string> = {}): Promise<Response> {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), fetchTimeoutMs)
    timer.unref?.()
    try {
      let currentUrl = startUrl
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (!isSafeManifestUrl(currentUrl, allowLoopbackHttp)) {
          throw new Error(`Unsafe URL or redirect blocked`)
        }
        const res = await fetchImpl(currentUrl, {
          method: 'GET',
          headers: {
            'user-agent': 'AnywhereAI-Core/manifest-proxy',
            ...headers,
          },
          redirect: 'manual',
          signal: ctl.signal,
        })
        if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) {
          const loc = res.headers?.get?.('location')
          try { await res.body?.cancel?.() } catch { /* ignore */ }
          if (!loc) throw new Error('Redirect missing Location header')
          currentUrl = new URL(loc.trim(), currentUrl).toString()
          continue
        }
        return res
      }
      throw new Error('Too many HTTP redirects')
    } finally {
      clearTimeout(timer)
    }
  }

  async function fetchJson(url: string, allowLoopbackHttp: boolean, headers: Record<string, string> = {}): Promise<unknown> {
    const res = await fetchWithSafeRedirects(url, allowLoopbackHttp, { accept: 'application/json', ...headers })
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`) as Error & { status?: number }
      err.status = res.status
      throw err
    }
    if (res.body) {
      return JSON.parse(await readBoundedText(res, MAX_MANIFEST_BYTES))
    }
    return await res.json()
  }

  async function fetchText(url: string, allowLoopbackHttp: boolean): Promise<string> {
    const res = await fetchWithSafeRedirects(url, allowLoopbackHttp)
    if (!res.ok) return ''
    return await readBoundedText(res, MAX_MANIFEST_BYTES)
  }

  async function loadFresh(): Promise<Record<string, unknown>> {
    const repo = (env['AA_GITHUB_REPO'] || DEFAULT_GITHUB_REPO).trim()
    const customFeedUrl = (env['AA_UPDATE_FEED_URL'] || '').trim()
    const allowLoopbackHttp = Boolean(customFeedUrl)
    const baseManifestUrl = customFeedUrl || `https://github.com/${repo}/releases/latest/download/update-manifest.json`
    const mirrorPrefix = (env['AA_MIRROR_PREFIX'] || '').trim()
    const mirrorFallbacks = (env['AA_MIRROR_FALLBACKS'] || DEFAULT_MIRROR_FALLBACKS.join(','))
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)

    const candidates = buildManifestCandidateUrls(baseManifestUrl, { mirrorPrefix, mirrorFallbacks })
    let lastErr: unknown = null
    for (const url of candidates) {
      if (!isSafeManifestUrl(url, allowLoopbackHttp)) continue
      try {
        const raw = await fetchJson(url, allowLoopbackHttp)
        const validated = sanitizeValidatedManifest(raw, allowLoopbackHttp)
        if (validated) return validated
      } catch (err) {
        lastErr = err
      }
    }

    // Fallback to GitHub Releases API when latest release has not uploaded update-manifest.json
    if (!customFeedUrl) {
      try {
        const ghRaw = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`, false, {
          accept: 'application/vnd.github+json',
        })
        if (ghRaw && typeof ghRaw === 'object' && !Array.isArray(ghRaw)) {
          const rec = ghRaw as Record<string, unknown>
          let checksums = new Map<string, string>()
          const assets = Array.isArray(rec['assets']) ? rec['assets'] as Array<Record<string, unknown>> : []
          const shaAsset = assets.find((a) => a?.['name'] === 'SHA256SUMS.txt' && typeof a['browser_download_url'] === 'string')
          if (shaAsset && typeof shaAsset['browser_download_url'] === 'string') {
            if (isSafeManifestUrl(shaAsset['browser_download_url'], false)) {
              try {
                const txt = await fetchText(shaAsset['browser_download_url'], false)
                if (txt) checksums = parseSha256Sums(txt)
              } catch { /* best-effort */ }
            }
          }
          const normalized = normalizeGitHubReleasePayload(rec, checksums, repo, env)
          if (normalized) return normalized
        }
      } catch (err) {
        lastErr = err
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error('Unable to load update manifest')
  }

  return {
    async getManifest(opts: { refresh?: boolean } = {}): Promise<{ manifest: Record<string, unknown>; cached: boolean; fetchedAt: number }> {
      const now = nowFn()
      const ageMs = now - cachedAt
      if (cachedManifest && ageMs < cacheTtlMs) {
        // Respect minimum refresh cooldown so `?refresh=1` cannot amplify upstream traffic
        if (!opts.refresh || ageMs < minRefreshCooldownMs) {
          return { manifest: cachedManifest, cached: true, fetchedAt: cachedAt }
        }
      }
      if (!inFlight) {
        inFlight = loadFresh()
          .then((m) => {
            cachedManifest = m
            cachedAt = nowFn()
            return m
          })
          .finally(() => {
            inFlight = null
          })
      }
      try {
        const manifest = await inFlight
        return { manifest, cached: false, fetchedAt: cachedAt }
      } catch (err) {
        // Serve stale cached manifest if upstream is transiently unreachable
        if (cachedManifest) {
          return { manifest: cachedManifest, cached: true, fetchedAt: cachedAt }
        }
        throw err
      }
    },
  }
}
