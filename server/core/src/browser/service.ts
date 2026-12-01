/**
 * Persistent browser profile & cookie bridge for Settings -> Server (`GET /api/v1/browser/status`,
 * `POST /api/v1/browser/cookies`). Own work.
 *
 * The actual headless/headed Chromium automation runs inside DS-Bot's built-in persistent browser plugin
 * (`browserPlugin: 'task' | 'script'`, per-Bot isolated profile under `<DSH_HOME>/bot/browser-profiles/<botId>`).
 * This lightweight bridge reads/writes Chief's `cookies.json` directly (never spawning a duplicate Chromium instance
 * in server/core and never exposing cookie import to the LLM).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

export class BrowserService {
  private readonly dataDir: string
  private readonly log: Log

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
        if (chief?.id) return chief.id
      } catch {
        // Fall through to default profile id when DS-Bot state is missing or mid-write.
      }
    }
    return 'chief'
  }

  private profilePaths(): { profileDir: string; cookieFile: string; plugin: string } {
    const botHome = this.resolveBotHome()
    const chiefBotId = this.resolveChiefBotId(botHome)
    const profileDir = join(botHome, 'browser-profiles', chiefBotId)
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
        Boolean(c && typeof c === 'object' && typeof (c as StoredBrowserCookie).name === 'string' && typeof (c as StoredBrowserCookie).domain === 'string'),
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
    for (const c of cookies) byDomain.set(c.domain, (byDomain.get(c.domain) ?? 0) + 1)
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
    const { profileDir, cookieFile } = this.profilePaths()
    mkdirSync(profileDir, { recursive: true, mode: 0o700 })
    const existing = this.readStoredCookies(cookieFile)
    const byKey = new Map<string, StoredBrowserCookie>()
    const keyOf = (c: StoredBrowserCookie): string => `${c.domain.toLowerCase()}\u0000${c.path ?? '/'}\u0000${c.name}`
    for (const c of existing) byKey.set(keyOf(c), c)
    let imported = 0
    for (const c of cookies) {
      if (!c || typeof c.name !== 'string' || c.name.trim() === '' || typeof c.domain !== 'string' || c.domain.trim() === '') continue
      byKey.set(keyOf(c), {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path ?? '/',
        ...(c.expires !== undefined ? { expires: c.expires } : {}),
        ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
        ...(c.secure !== undefined ? { secure: c.secure } : {}),
        ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
      })
      imported++
    }
    const tmp = `${cookieFile}.tmp.${String(process.pid)}`
    writeFileSync(tmp, JSON.stringify([...byKey.values()]), { mode: 0o600 })
    renameSync(tmp, cookieFile)
    this.log.info({ count: imported, profileDir }, 'imported cookies into DS-Bot persistent browser profile')
    return { imported }
  }

  async close(): Promise<void> {
    // No server-side Chromium process is owned by core; DS-Bot manages its own per-Bot browser lifecycle.
  }
}
