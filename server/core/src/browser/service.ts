/**
 * Persistent browser profile & cookie bridge for Settings -> Server (`GET /api/v1/browser/status`,
 * `POST /api/v1/browser/cookies`). Own work.
 *
 * The actual headless/headed Chromium automation runs inside DS-Bot's built-in persistent browser plugin
 * (`browserPlugin: 'task' | 'script'`, per-Bot isolated profile under `<DSH_HOME>/bot/browser-profiles/<botId>`).
 * This lightweight bridge reads/writes Chief's `cookies.json` directly (never spawning a duplicate Chromium instance
 * in server/core and never exposing cookie import to the LLM).
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join, resolve, sep } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import { isLoopbackHost, isLoopbackIp, isMetadataIp } from '../util/ssrf.ts'
import type { Log } from '../util/logger.ts'

export interface BrowserTabInfo { [key: string]: unknown; tab: string; title: string; url: string }

export interface StoredBrowserCookie {
  name: string
  value: string
  domain: string
  path?: string
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
}

const SAFE_BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const COOKIE_NAME_FORBIDDEN_RE = /[\x00-\x1f\x7f\s;,"\\()<>@:/[\]?={}]/
const CONTROL_OR_NEWLINE_RE = /[\x00-\x1f\x7f\r\n]/
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const VALID_SAME_SITE = new Set(['Strict', 'Lax', 'None'])
const MAX_STORED_COOKIES = 5_000

function isSafeBotId(id: string): boolean {
  return id !== '.' && id !== '..' && SAFE_BOT_ID_RE.test(id)
}

function normalizeAndValidateCookieDomain(rawDomain: string): string {
  const trimmed = rawDomain.trim().toLowerCase()
  if (!trimmed || trimmed.length > 300) {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie domain')
  }
  // Reject schemes (javascript:, file:, data:, http://, etc.), paths, ports, credentials, whitespace, control chars
  if (
    CONTROL_OR_NEWLINE_RE.test(trimmed) ||
    /[\s:/\\?#@[\]%]/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed === '.' ||
    trimmed.endsWith('.')
  ) {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie domain: schemes, paths, ports, and control characters are not allowed')
  }

  const host = trimmed.startsWith('.') ? trimmed.slice(1) : trimmed
  if (!host || host.length > 253) {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie domain')
  }

  if (isLoopbackHost(host)) {
    throw new ProtocolError('E_VALIDATION', 'loopback cookie domains are not allowed')
  }

  const ipKind = isIP(host)
  if (ipKind !== 0) {
    if (ipKind === 6 || isLoopbackIp(host) || isMetadataIp(host) || host.startsWith('0.')) {
      throw new ProtocolError('E_VALIDATION', 'loopback, unspecified, metadata, and IPv6 literal cookie domains are not allowed')
    }
    return trimmed
  }

  const labels = host.split('.')
  if (labels.some((label) => !DNS_LABEL_RE.test(label))) {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie domain format')
  }
  return trimmed
}

function validateAndNormalizeCookie(c: StoredBrowserCookie): StoredBrowserCookie {
  const name = c.name.trim()
  if (name.length === 0 || name.length > 200 || COOKIE_NAME_FORBIDDEN_RE.test(name)) {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie name')
  }
  if (typeof c.value !== 'string' || c.value.length > 20_000 || CONTROL_OR_NEWLINE_RE.test(c.value)) {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie value')
  }
  const domain = normalizeAndValidateCookieDomain(c.domain)
  const path = c.path === undefined ? '/' : c.path
  if (typeof path !== 'string' || path.length === 0 || path.length > 500 || !path.startsWith('/') || CONTROL_OR_NEWLINE_RE.test(path)) {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie path: must start with "/" and contain no control characters')
  }
  if (c.expires !== undefined && (typeof c.expires !== 'number' || !Number.isFinite(c.expires))) {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie expires timestamp')
  }
  if (c.httpOnly !== undefined && typeof c.httpOnly !== 'boolean') {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie httpOnly flag')
  }
  if (c.secure !== undefined && typeof c.secure !== 'boolean') {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie secure flag')
  }
  if (c.sameSite !== undefined && (typeof c.sameSite !== 'string' || !VALID_SAME_SITE.has(c.sameSite))) {
    throw new ProtocolError('E_VALIDATION', 'invalid cookie sameSite value')
  }

  return {
    name,
    value: c.value,
    domain,
    path,
    ...(c.expires !== undefined ? { expires: c.expires } : {}),
    ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
    ...(c.secure !== undefined ? { secure: c.secure } : {}),
    ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
  }
}

export class BrowserService {
  private readonly dataDir: string
  private readonly log: Log
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(o: { dataDir: string; log: Log }) {
    this.dataDir = o.dataDir
    this.log = o.log
  }

  private resolveBotHome(): string {
    const dshHome = process.env['DSH_HOME']?.trim()
    return join(dshHome && dshHome !== '' ? dshHome : join(this.dataDir, 'dsh'), 'bot')
  }

  private resolveChiefBotId(botHome: string): string {
    const statePath = join(botHome, 'state.json')
    if (existsSync(statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as {
          bots?: Record<string, { id?: string; name?: string; role?: string; main?: boolean }> | Array<{ id?: string; name?: string; role?: string; main?: boolean }>
        }
        const bots = Array.isArray(parsed.bots)
          ? parsed.bots
          : (parsed.bots && typeof parsed.bots === 'object' ? Object.values(parsed.bots) : [])
        const chief = bots.find((b) => (b?.name === 'Chief' || b?.name === 'Anywhere' || b?.role === 'main' || b?.main === true) && typeof b.id === 'string' && b.id !== '')
        if (chief?.id && isSafeBotId(chief.id)) return chief.id
      } catch {
        // Fall through to default profile id when DS-Bot state is missing or mid-write.
      }
    }
    return 'chief'
  }

  private profilePaths(): { profileDir: string; cookieFile: string; plugin: string } {
    const botHome = this.resolveBotHome()
    const profilesRoot = resolve(join(botHome, 'browser-profiles'))
    const chiefBotId = this.resolveChiefBotId(botHome)
    let profileDir = resolve(join(profilesRoot, chiefBotId))
    if (!profileDir.startsWith(profilesRoot + sep)) {
      profileDir = join(profilesRoot, 'chief')
    }
    const cookieFile = join(profileDir, 'cookies.json')
    const rawPlugin = (process.env['AA_BROWSER_PLUGIN'] ?? '').trim().toLowerCase()
    const plugin = rawPlugin === 'off' || rawPlugin === 'none' || rawPlugin === '0' || rawPlugin === 'false'
      ? 'off'
      : rawPlugin === 'script'
        ? 'script'
        : 'task'
    return { profileDir, cookieFile, plugin }
  }

  private readStoredCookies(cookieFile: string): StoredBrowserCookie[] {
    if (!existsSync(cookieFile)) return []
    try {
      const parsed = JSON.parse(readFileSync(cookieFile, 'utf8')) as unknown
      if (!Array.isArray(parsed)) return []
      return parsed.filter((c): c is StoredBrowserCookie =>
        Boolean(
          c &&
          typeof c === 'object' &&
          typeof (c as StoredBrowserCookie).name === 'string' &&
          typeof (c as StoredBrowserCookie).value === 'string' &&
          typeof (c as StoredBrowserCookie).domain === 'string',
        ),
      )
    } catch {
      return []
    }
  }

  /** Report Chief's persistent DS-Bot browser profile & cookie counts by domain (never cookie values). */
  async loginStatus(): Promise<{ profileDir: string; cookies: { domain: string; count: number }[]; tabs: BrowserTabInfo[]; engine: 'ds-bot'; plugin: string }> {
    const { profileDir, cookieFile, plugin } = this.profilePaths()
    const cookies = this.readStoredCookies(cookieFile)
    const byDomain = new Map<string, number>()
    for (const c of cookies) {
      const domain = c.domain.trim().toLowerCase()
      if (!domain) continue
      byDomain.set(domain, (byDomain.get(domain) ?? 0) + 1)
    }
    return {
      profileDir,
      cookies: [...byDomain.entries()].map(([domain, count]) => ({ domain, count })).sort((a, b) => b.count - a.count).slice(0, 50),
      tabs: [],
      engine: 'ds-bot',
      plugin,
    }
  }

  /**
   * Import cookies exported from a signed-in browser into Chief's DS-Bot persistent profile (`cookies.json`).
   * Values are stored with 0600 permissions and never echoed or logged.
   */
  async importCookies(cookies: StoredBrowserCookie[]): Promise<{ imported: number }> {
    if (!Array.isArray(cookies)) {
      throw new ProtocolError('E_VALIDATION', 'cookies must be an array')
    }
    // Pre-validate all non-blank cookies before touching disk or entering the write queue
    const validated: StoredBrowserCookie[] = []
    for (const c of cookies) {
      if (!c || typeof c !== 'object') continue
      if (typeof c.name !== 'string' || c.name.trim() === '' || typeof c.domain !== 'string' || c.domain.trim() === '') {
        continue
      }
      validated.push(validateAndNormalizeCookie(c))
    }

    const op = async (): Promise<{ imported: number }> => {
      const { profileDir, cookieFile } = this.profilePaths()
      mkdirSync(profileDir, { recursive: true, mode: 0o700 })
      try { chmodSync(profileDir, 0o700) } catch { /* best-effort on non-POSIX */ }

      const existing = this.readStoredCookies(cookieFile)
      const byKey = new Map<string, StoredBrowserCookie>()
      const keyOf = (c: StoredBrowserCookie): string => `${c.domain.trim().toLowerCase()}\u0000${c.path ?? '/'}\u0000${c.name}`
      for (const c of existing) byKey.set(keyOf(c), c)

      let imported = 0
      for (const c of validated) {
        const key = keyOf(c)
        if (!byKey.has(key) && byKey.size >= MAX_STORED_COOKIES) {
          const oldest = byKey.keys().next().value
          if (oldest !== undefined) byKey.delete(oldest)
        }
        byKey.set(key, c)
        imported++
      }

      const tmp = `${cookieFile}.tmp.${String(process.pid)}.${randomBytes(6).toString('hex')}`
      try {
        writeFileSync(tmp, JSON.stringify([...byKey.values()]), { mode: 0o600 })
        try { chmodSync(tmp, 0o600) } catch { /* best-effort on non-POSIX */ }
        renameSync(tmp, cookieFile)
      } catch (err) {
        try { unlinkSync(tmp) } catch { /* best-effort cleanup */ }
        throw err
      }
      this.log.info({ count: imported, profileDir }, 'imported cookies into DS-Bot persistent browser profile')
      return { imported }
    }

    const run = this.writeQueue.then(op, op)
    this.writeQueue = run.catch(() => undefined)
    return run
  }

  async close(): Promise<void> {
    await this.writeQueue.catch(() => undefined)
    // No server-side Chromium process is owned by core; DS-Bot manages its own per-Bot browser lifecycle.
  }
}
