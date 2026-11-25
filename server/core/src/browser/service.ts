/**
 * Server-side browser for the Super Agent (2026-11-24). Headless Chromium with a PERSISTENT profile: cookies,
 * localStorage and IndexedDB survive core restarts, so a site the user signed in once stays signed in.
 * This is not DSH's client-side browser sidebar (that surface is human UI); agents need a browser they can drive.
 * Pages are serialized through one persistent context; every tool result is bounded by the tool router.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserContext, Page } from 'playwright-core'
import { ProtocolError } from '@anywhereai/protocol'
import type { Log } from '../util/logger.ts'

export interface BrowserOpenResult { [key: string]: unknown; tab: string; title: string; url: string; text: string; links: string[] }
export interface BrowserTabInfo { [key: string]: unknown; tab: string; title: string; url: string }

export class BrowserService {
  private readonly profileDir: string
  private readonly screenshotDir: string
  /** Explicit storage snapshot: headless Chromium may exit before flushing its cookie DB; storageState is our persistence.
   *  Contains cookies (0600) and localStorage, never logged. */
  private readonly stateFile: string
  private readonly log: Log
  private context: BrowserContext | undefined
  private starting: Promise<BrowserContext> | undefined
  private readonly pages = new Map<string, Page>()
  private seq = 0

  constructor(o: { dataDir: string; log: Log }) {
    this.profileDir = join(o.dataDir, 'browser', 'profile')
    this.screenshotDir = join(o.dataDir, 'browser', 'screenshots')
    this.stateFile = join(o.dataDir, 'browser', 'state.json')
    this.log = o.log
  }

  private async ensure(): Promise<BrowserContext> {
    if (this.context !== undefined) return this.context
    if (this.starting !== undefined) return this.starting
    this.starting = (async () => {
      mkdirSync(this.profileDir, { recursive: true, mode: 0o700 })
      mkdirSync(this.screenshotDir, { recursive: true, mode: 0o700 })
      try {
        const { chromium } = await import('playwright-core')
        const ctx = await chromium.launchPersistentContext(this.profileDir, {
          headless: true,
          viewport: { width: 1280, height: 900 },
          locale: 'zh-CN',
          args: ['--no-sandbox', '--disable-dev-shm-usage'],
        })
        this.context = ctx
        // Persistent Chromium does not always flush its cookie DB before an abrupt exit; replay our explicit state
        // snapshot (cookies + localStorage) so a signed-in site survives core restarts.
        try {
          const saved = JSON.parse(readFileSync(this.stateFile, 'utf8')) as { cookies?: Parameters<BrowserContext['addCookies']>[0]; origins?: { origin: string; localStorage: { name: string; value: string }[] }[] }
          if (Array.isArray(saved.cookies) && saved.cookies.length > 0) await ctx.addCookies(saved.cookies)
          const origins = Array.isArray(saved.origins) ? saved.origins : []
          if (origins.length > 0) await ctx.addInitScript((rows: { origin: string; localStorage: { name: string; value: string }[] }[]) => {
            const g = globalThis as unknown as { location?: { origin?: string }; localStorage?: { setItem: (k: string, v: string) => void } }
            for (const row of rows) if (g.location?.origin === row.origin) for (const item of row.localStorage) g.localStorage?.setItem(item.name, item.value)
          }, origins)
        } catch { /* first run or corrupt snapshot: start clean */ }
        ctx.on('page', (page) => this.track(page))
        for (const page of ctx.pages()) this.track(page)
        this.log.info({ profileDir: this.profileDir }, 'super-agent browser started (persistent profile)')
        return ctx
      } catch (e) {
        this.starting = undefined
        this.log.warn({ err: e instanceof Error ? e.message : String(e) }, 'super-agent browser unavailable')
        throw new ProtocolError('E_BROWSER_UNAVAILABLE', 'the headless browser is not available on this server')
      }
    })()
    return this.starting
  }

  private track(page: Page): void {
    for (const [id, p] of this.pages) if (p === page) return
    const id = `tab-${++this.seq}`
    this.pages.set(id, page)
    page.on('close', () => { for (const [k, p] of this.pages) if (p === page) this.pages.delete(k) })
  }

  private async pageOf(tab?: string): Promise<{ id: string; page: Page }> {
    const ctx = await this.ensure()
    if (tab !== undefined) {
      const page = this.pages.get(tab)
      if (page === undefined) throw new ProtocolError('E_NOT_FOUND', `unknown browser tab ${tab}`)
      return { id: tab, page }
    }
    const last = [...this.pages.entries()].at(-1)
    if (last !== undefined) return { id: last[0], page: last[1] }
    const page = await ctx.newPage()
    this.track(page)
    const id = [...this.pages.entries()].find(([, p]) => p === page)?.[0] ?? 'tab-1'
    return { id, page }
  }

  private async textOf(page: Page, maxChars: number): Promise<string> {
    const text = await page.evaluate(() => (globalThis as unknown as { document?: { body?: { innerText?: string } } }).document?.body?.innerText ?? '').catch(() => '')
    return text.replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').slice(0, Math.max(200, maxChars))
  }

  async open(url: string, o: { tab?: string; newTab?: boolean; maxChars?: number } = {}): Promise<BrowserOpenResult> {
    const ctx = await this.ensure()
    let id: string
    let page: Page
    if (o.newTab === true || o.tab === undefined) {
      if (o.tab !== undefined) {
        page = this.pages.get(o.tab) ?? await ctx.newPage()
        this.track(page)
        id = [...this.pages.entries()].find(([, p]) => p === page)?.[0] ?? 'tab'
      } else {
        page = await ctx.newPage(); this.track(page)
        id = [...this.pages.entries()].find(([, p]) => p === page)?.[0] ?? 'tab'
      }
    } else {
      const found = await this.pageOf(o.tab); id = found.id; page = found.page
    }
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    const title = await page.title().catch(() => '')
    const text = await this.textOf(page, o.maxChars ?? 6_000)
    const links = await page.locator('a[href]').evaluateAll((els) => els.slice(0, 80).map((e) => { const a = e as unknown as { textContent: string | null; href: string }; return { text: (a.textContent ?? '').trim().slice(0, 80), href: a.href } }))
      .catch(() => [])
    const result = { tab: id, title, url: page.url(), text, links: links.map((l) => `${l.text || '(link)'} -> ${l.href}`) }
    await this.saveState()
    return result
  }

  async read(tab?: string, maxChars = 8_000): Promise<BrowserOpenResult> {
    const { id, page } = await this.pageOf(tab)
    const title = await page.title().catch(() => '')
    const text = await this.textOf(page, maxChars)
    return { tab: id, title, url: page.url(), text, links: [] }
  }

  async click(o: { tab?: string; selector?: string; text?: string; maxChars?: number }): Promise<BrowserOpenResult> {
    const { id, page } = await this.pageOf(o.tab)
    if (o.selector !== undefined) await page.locator(o.selector).first().click({ timeout: 15_000 })
    else if (o.text !== undefined) await page.getByText(o.text, { exact: false }).first().click({ timeout: 15_000 })
    else throw new ProtocolError('E_VALIDATION', 'selector or text is required')
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => undefined)
    await page.waitForTimeout(400)
    const result = { tab: id, title: await page.title().catch(() => ''), url: page.url(), text: await this.textOf(page, o.maxChars ?? 4_000), links: [] }
    await this.saveState()
    return result
  }

  async type(o: { tab?: string; selector: string; text: string; submit?: boolean; maxChars?: number }): Promise<BrowserOpenResult> {
    const { id, page } = await this.pageOf(o.tab)
    await page.locator(o.selector).first().fill(o.text, { timeout: 15_000 })
    if (o.submit === true) await page.locator(o.selector).first().press('Enter')
    await page.waitForTimeout(400)
    const result = { tab: id, title: await page.title().catch(() => ''), url: page.url(), text: await this.textOf(page, o.maxChars ?? 3_000), links: [] }
    await this.saveState()
    return result
  }

  async press(o: { tab?: string; key: string; maxChars?: number }): Promise<BrowserOpenResult> {
    const { id, page } = await this.pageOf(o.tab)
    await page.keyboard.press(o.key)
    await page.waitForTimeout(300)
    return { tab: id, title: await page.title().catch(() => ''), url: page.url(), text: await this.textOf(page, o.maxChars ?? 3_000), links: [] }
  }

  async tabs(): Promise<BrowserTabInfo[]> {
    return Promise.all([...this.pages.entries()].map(async ([tab, page]) => ({ tab, title: await page.title().catch(() => ''), url: page.url() })))
  }

  async closeTab(tab?: string): Promise<{ closed: string[] }> {
    if (tab === undefined) {
      const ids = [...this.pages.keys()]
      await Promise.all([...this.pages.values()].map((p) => p.close().catch(() => undefined)))
      this.pages.clear()
      return { closed: ids }
    }
    const page = this.pages.get(tab)
    if (page === undefined) throw new ProtocolError('E_NOT_FOUND', `unknown browser tab ${tab}`)
    await page.close().catch(() => undefined)
    this.pages.delete(tab)
    return { closed: [tab] }
  }

  async screenshot(o: { tab?: string; fullPage?: boolean } = {}): Promise<{ tab: string; path: string; width: number; height: number }> {
    const { id, page } = await this.pageOf(o.tab)
    mkdirSync(this.screenshotDir, { recursive: true, mode: 0o700 })
    const path = join(this.screenshotDir, `${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
    const buf = await page.screenshot({ path, fullPage: o.fullPage === true, type: 'png' })
    const dims = await page.evaluate(() => { const w = globalThis as unknown as { innerWidth?: number; innerHeight?: number }; return { w: w.innerWidth ?? 0, h: w.innerHeight ?? 0 } }).catch(() => ({ w: 0, h: 0 }))
    return { tab: id, path, width: dims.w || 0, height: dims.h || 0, ...(buf.byteLength > 0 ? {} : {}) }
  }

  /** Login state is the persistent profile itself; report domains/counts only, never cookie values. */
  async loginStatus(): Promise<{ profileDir: string; cookies: { domain: string; count: number }[]; tabs: BrowserTabInfo[] }> {
    const ctx = await this.ensure()
    const cookies = await ctx.cookies().catch(() => [])
    const byDomain = new Map<string, number>()
    for (const c of cookies) byDomain.set(c.domain, (byDomain.get(c.domain) ?? 0) + 1)
    return { profileDir: this.profileDir, cookies: [...byDomain.entries()].map(([domain, count]) => ({ domain, count })).sort((a, b) => b.count - a.count).slice(0, 50), tabs: await this.tabs() }
  }

  /** Import cookies exported from a browser (user-assisted login bootstrap); values are written but never echoed. */
  async importCookies(cookies: { name: string; value: string; domain: string; path?: string; expires?: number; httpOnly?: boolean; secure?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' }[]): Promise<{ imported: number }> {
    const ctx = await this.ensure()
    await ctx.addCookies(cookies.map((c) => ({ ...c, path: c.path ?? '/', ...(c.expires !== undefined ? { expires: c.expires } : {}) })))
    await this.saveState()
    return { imported: cookies.length }
  }

  /** Persist cookies/localStorage now (state.json), so a login survives even an abrupt Chromium exit. */
  async saveState(): Promise<void> {
    const ctx = this.context
    if (ctx === undefined) return
    try {
      const state = await ctx.storageState()
      writeFileSync(this.stateFile, JSON.stringify(state), { mode: 0o600 })
    } catch { /* best effort */ }
  }

  async close(): Promise<void> {
    await this.saveState()
    const ctx = this.context
    this.context = undefined
    this.starting = undefined
    this.pages.clear()
    if (ctx) await ctx.close().catch(() => undefined)
  }
}
