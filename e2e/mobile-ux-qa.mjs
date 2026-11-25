// Mobile UX regression: 390px phone shell — full-width chat, touch actions, compact header, bubble text.
// Requires a static server serving web/dist; defaults to http://127.0.0.1:8124 (override AA_WEB_BASE).
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST ?? '/nonexistent/package.json')('playwright-core')
const base = process.env.AA_WEB_BASE ?? 'http://127.0.0.1:8124'
const checks = []
const check = async (name, fn) => { try { await fn(); checks.push('PASS ' + name); console.log('PASS', name) } catch (e) { checks.push('FAIL ' + name + ' — ' + e.message); console.log('FAIL', name, '—', e.message); throw e } }
const browser = await chromium.launch({ headless: true, executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36' })
await ctx.addInitScript(() => { localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'zh' })) })
const page = await ctx.newPage()
try {
  await page.goto(base + '/index.html#/chat', { waitUntil: 'networkidle' })
  await page.waitForTimeout(800)
  await check('phone chat list uses the full viewport width', async () => {
    const m = await page.evaluate(() => ({ w: document.querySelector('.chat-list')?.getBoundingClientRect().width ?? 0, vw: innerWidth }))
    if (Math.abs(m.w - m.vw) > 1) throw new Error(`list width ${m.w}, viewport ${m.vw}`)
  })
  await check('phone session list hides desktop row actions', async () => {
    const display = await page.evaluate(() => getComputedStyle(document.querySelector('.chat-session-actions')).display)
    if (display !== 'none') throw new Error('session action strip display ' + display)
  })
  await page.locator('.chat-session-item').first().click()
  await page.waitForTimeout(700)
  await check('phone conversation has a compact title/agent header', async () => {
    const text = await page.locator('.chat-phone-head').innerText()
    if (!text.trim()) throw new Error('empty phone header')
  })
  await check('assistant text renders as a left bubble on phones', async () => {
    const s = await page.evaluate(() => { const e = document.querySelector('.chat-msg-agent .chat-text'); if (!e) return null; const c = getComputedStyle(e); return { bg: c.backgroundColor, radius: c.borderRadius, max: c.maxWidth } })
    if (!s || s.bg === 'rgba(0, 0, 0, 0)' || !s.radius.includes('16px') || s.max !== '92%') throw new Error(JSON.stringify(s))
  })
  await check('phone composer is compact (not the desktop 200px box)', async () => {
    const m = await page.evaluate(() => ({ c: document.querySelector('.chat-composer')?.getBoundingClientRect().height ?? 0, i: document.querySelector('.chat-input')?.getBoundingClientRect().height ?? 0 }))
    if (m.c > 170 || m.i > 60) throw new Error(JSON.stringify(m))
  })
  await check('phone conversation does not overflow horizontally', async () => {
    const [scrollW, vw] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth])
    if (scrollW > vw) throw new Error(`scrollWidth ${scrollW} > ${vw}`)
  })
  console.log('\n' + checks.length + ' checks: ' + checks.length + ' PASS')
} finally { await browser.close() }
