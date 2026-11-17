// JS ↔ native contract test for the mobile shell. Loads the UI in a phone-sized Chromium with a fake `window.Capacitor`
// that records every plugin call, and asserts the UI uses the native layer the way the real plugins expect.
// (It cannot prove the iOS/Android binaries work — that needs a device — but it pins the contract from the web side.)
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
const require = createRequire('/tmp/pwtest/')
const { chromium } = require('playwright')
process.env.LD_LIBRARY_PATH = ['/tmp/libs/root/usr/lib/aarch64-linux-gnu', '/tmp/libs/root/lib/aarch64-linux-gnu', process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
const port = 5300 + Math.floor(Math.random() * 600)
const srv = spawn('npx', ['vite', '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' })
for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break } catch {} await new Promise((r) => setTimeout(r, 300)) }
const results = []; const ok = (n, c, x = '') => { results.push(!!c); console.log(`${c ? '✓' : '✗'} ${n}${x ? '  — ' + x : ''}`) }

const stub = (platform) => `
  window.__calls = []; window.__listeners = {};
  const rec = (n, fn) => (...a) => { window.__calls.push([n, JSON.parse(JSON.stringify(a))]); return fn ? fn(...a) : Promise.resolve() };
  let pending = [];
  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => '${platform}', Plugins: {
    LocalNotifications: {
      checkPermissions: rec('LN.check', () => Promise.resolve({ display: 'granted' })),
      requestPermissions: rec('LN.request', () => Promise.resolve({ display: 'granted' })),
      getPending: rec('LN.getPending', () => Promise.resolve({ notifications: pending })),
      cancel: rec('LN.cancel', () => { pending = []; return Promise.resolve() }),
      schedule: rec('LN.schedule', (o) => { pending = pending.concat(o.notifications.map((n) => ({ id: n.id }))); return Promise.resolve({ notifications: o.notifications }) }),
    },
    StatusBar: { setStyle: rec('SB.setStyle') },
    App: { addListener: rec('App.addListener', (ev, cb) => { window.__listeners[ev] = cb; return Promise.resolve({ remove() {} }) }), minimizeApp: rec('App.minimize') },
  } };`
try {
  const browser = await chromium.launch()
  for (const platform of ['ios', 'android']) {
    console.log(`\n— simulated ${platform} shell —`)
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' })
    await ctx.addInitScript(stub(platform))
    const page = await ctx.newPage(); const errs = []; page.on('pageerror', (e) => errs.push(e.message))
    await page.goto(`http://127.0.0.1:${port}/?lang=zh&theme=light#/today`); await page.waitForSelector('#main'); await page.waitForTimeout(900)
    const calls = () => page.evaluate(() => window.__calls)
    let c = await calls()
    const sched = c.filter(([n]) => n === 'LN.schedule')
    ok('UI pre-schedules reminders as local notifications', sched.length >= 1, `${sched.length} schedule call(s)`)
    const list = sched.at(-1)?.[1][0].notifications ?? []
    ok('≤60 pending (iOS keeps max 64)', list.length > 0 && list.length <= 60, `${list.length} notifications`)
    ok('reminders sorted by time, ids stable (1000+)', list.every((n, i) => i === 0 || new Date(list[i - 1].schedule.at) <= new Date(n.schedule.at)) && list[0].id === 1000)
    ok('previous schedule is cancelled before re-scheduling (idempotent)', c.findIndex(([n]) => n === 'LN.cancel') === -1 || c.findIndex(([n]) => n === 'LN.cancel') < c.findIndex(([n]) => n === 'LN.schedule'))
    ok('every reminder has a title, none are in the past', list.every((n) => n.title && new Date(n.schedule.at).getTime() > Date.now()))
    ok('status bar style set for light theme', c.some(([n, a]) => n === 'SB.setStyle' && a[0].style === 'LIGHT'))
    ok('back-button listener registered', c.some(([n, a]) => n === 'App.addListener' && a[0] === 'backButton'))

    // test-notification button in settings
    await page.evaluate(() => (location.hash = '#/settings/notifications')); await page.waitForTimeout(700)
    await page.evaluate(() => { window.__calls.length = 0 })
    await page.locator('button', { hasText: '测试通知' }).first().click(); await page.waitForTimeout(500)
    c = await calls()
    const test = c.find(([n, a]) => n === 'LN.schedule' && a[0].notifications?.[0]?.title === 'AnywhereAI')
    ok('"Test notification" goes through the native plugin', !!test)

    // Back button semantics
    await page.evaluate(() => (location.hash = '#/inbox')); await page.waitForTimeout(300)
    await page.keyboard.press('Control+j').catch(() => {}); await page.evaluate(() => document.querySelector('.tab-capture')?.click()); await page.waitForTimeout(400)
    ok('capture sheet opened (phone)', await page.locator('[role=dialog]').count() === 1)
    await page.evaluate(() => window.__listeners.backButton()); await page.waitForTimeout(400)
    ok('Back closes the open sheet first (does not exit)', await page.locator('[role=dialog]').count() === 0 && /#\/inbox/.test(page.url()))
    await page.evaluate(() => { window.__calls.length = 0; window.__listeners.backButton() }); await page.waitForTimeout(400)
    ok('Back then returns to the previous page', !/#\/inbox/.test(page.url()), page.url().split('#')[1])
    await page.evaluate(() => (location.hash = '#/today')); await page.waitForTimeout(300); await page.evaluate(() => { window.__calls.length = 0; window.__listeners.backButton() }); await page.waitForTimeout(200)
    c = await calls(); ok('Back on the home page minimises the app', c.some(([n]) => n === 'App.minimize'))

    // dark theme → light status-bar icons
    await page.goto(`http://127.0.0.1:${port}/?lang=en&theme=dark#/today`); await page.waitForSelector('#main'); await page.waitForTimeout(600)
    c = await calls(); ok('dark theme sets DARK status-bar style', c.some(([n, a]) => n === 'SB.setStyle' && a[0].style === 'DARK'))
    ok('no runtime errors', errs.length === 0, errs[0] || '')
    await ctx.close()
  }
  await browser.close()
} catch (e) { console.error('FATAL', e.message); results.push(false) } finally { srv.kill() }
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`); process.exitCode = results.every(Boolean) ? 0 : 1
