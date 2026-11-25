// Composer model/effort controls: hover grey, no persistent focus ring/border after click (2026-11-24).
// Requires a static server for web/dist; default http://127.0.0.1:8124.
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST ?? '/nonexistent/package.json')('playwright-core')
const base = process.env.AA_WEB_BASE ?? 'http://127.0.0.1:8124'
const checks = []
const check = async (name, fn) => { try { await fn(); checks.push('PASS ' + name); console.log('PASS', name) } catch (e) { checks.push('FAIL ' + name + ' — ' + e.message); console.log('FAIL', name, '—', e.message); throw e } }
const browser = await chromium.launch({ headless: true, executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
await ctx.addInitScript(() => { localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'zh' })) })
const page = await ctx.newPage()
try {
  await page.goto(base + '/index.html#/chat', { waitUntil: 'networkidle' })
  await page.waitForTimeout(600)
  await page.locator('.chat-session-item').first().click()
  await page.waitForTimeout(500)
  const sel = page.locator('.cx-select-model').first()
  await sel.waitFor()
  const css = () => sel.evaluate((e) => { const s = getComputedStyle(e); return { bg: s.backgroundColor, outline: s.outlineStyle, shadow: s.boxShadow } })
  const box = () => page.locator('.chat-box').evaluate((e) => { const s = getComputedStyle(e); return { border: s.borderColor, shadow: s.boxShadow } })
  const baseBox = await box()
  const initial = await css()
  await check('model selector has no initial focus ring', async () => { if (initial.outline !== 'none' || initial.shadow !== 'none') throw new Error(JSON.stringify(initial)) })
  await sel.hover(); await page.waitForTimeout(150)
  await check('hovering the whole model control turns it grey', async () => { const x = await css(); const alpha = x.bg.startsWith('rgba(') ? Number(x.bg.slice(-2, -1)) : 1; if (alpha === 0) throw new Error(JSON.stringify(x)) })
  await sel.click(); await page.waitForTimeout(150)
  const clicked = await css(); const clickedBox = await box()
  await check('clicking does not leave a black focus ring', async () => { if (clicked.outline !== 'none' || clicked.shadow !== 'none') throw new Error(JSON.stringify(clicked)) })
  await check('clicking the selector does not focus the whole composer', async () => { if (clickedBox.border !== baseBox.border || clickedBox.shadow !== baseBox.shadow) throw new Error(JSON.stringify({ baseBox, clickedBox })) })
  await page.mouse.move(8, 8); await page.waitForTimeout(150)
  await check('moving away restores the transparent control', async () => { const x = await css(); const alpha = x.bg.startsWith('rgba(') ? Number(x.bg.slice(-2, -1)) : 1; if (alpha !== 0) throw new Error(JSON.stringify(x)) })
  console.log('\n' + checks.length + ' checks: ' + checks.length + ' PASS')
} finally { await browser.close() }
