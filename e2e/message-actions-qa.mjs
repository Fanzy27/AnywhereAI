// Assistant-message actions: exactly Copy + Fork, and only while hovering that message.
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
  await page.waitForTimeout(800)
  const msg = page.locator('.chat-msg-agent.cx-msg').first()
  await msg.waitFor({ timeout: 10000 })
  const actions = msg.locator('.cx-actions')
  await check('assistant message actions are hidden until hover', async () => {
    if ((await actions.evaluate((el) => getComputedStyle(el).opacity)) !== '0') throw new Error('actions visible before hover')
  })
  await msg.hover(); await page.waitForTimeout(200)
  await check('hover shows exactly Copy and Fork', async () => {
    assertCount(await actions.locator('button').count(), 2, 'buttons')
    assertCount(await actions.getByLabel('Copy message').count() + await actions.getByLabel('复制').count(), 1, 'copy')
    assertCount(await actions.getByLabel(/Fork|分叉/).count(), 1, 'fork')
  })
  await page.mouse.move(5, 5); await page.waitForTimeout(200)
  await check('moving away hides them again', async () => {
    if ((await actions.evaluate((el) => getComputedStyle(el).opacity)) !== '0') throw new Error('actions stayed visible')
  })
  console.log('\n' + checks.length + ' checks: ' + checks.length + ' PASS')
} finally { await browser.close() }
function assertCount(actual, expected, what) { if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`) }
