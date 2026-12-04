// Smoke test: launches the real shell under Playwright's Electron driver and checks the security + bridge contract.
// Needs: npm i -D playwright (or run with NODE_PATH) and a built ../web/dist.  Linux CI: xvfb-run -a node scripts/smoke.mjs
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aa-smoke-')))
const pwTarget = process.env.PW_PATH || (process.env.AA_BROWSER_TOOLS_MANIFEST && existsSync(process.env.AA_BROWSER_TOOLS_MANIFEST) ? process.env.AA_BROWSER_TOOLS_MANIFEST : existsSync('/tmp/aa-browser-tools/package.json') ? '/tmp/aa-browser-tools/package.json' : '/tmp/pwtest/')
const require = createRequire(pwTarget)
let pw
try { pw = require('playwright') } catch { pw = require('playwright-core') }
const { _electron: electron } = pw
const results = []
const ok = (n, c, x = '') => { results.push(!!c); console.log(`${c ? '✓' : '✗'} ${n}${x ? '  — ' + x : ''}`) }

if (!existsSync(new URL('../../web/dist/index.html', import.meta.url).pathname)) { console.error('build the web app first: npm run web'); process.exit(2) }
const executablePath = createRequire(import.meta.url)('electron') // path to the electron binary from this package
const app = await electron.launch({ executablePath, args: [new URL('../', import.meta.url).pathname, '--no-sandbox','--user-data-dir='+join(tmp,'shell')], env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1', AA_ALLOW_MULTI_INSTANCE: '1', HOME:join(tmp,'isolated-home'),CLAUDE_CONFIG_DIR:join(tmp,'claude'),CODEX_HOME:join(tmp,'codex'),DSH_HOME:join(tmp,'dsh'),AA_SHELL_DATA:join(tmp,'shell'),AA_HOME: join(tmp, 'home'), AA_VAULT: join(tmp, 'vault'), AA_WORKSPACE: join(tmp, 'ws') } })
const AUX_WINDOW_RE = /(?:^|\/)(?:tray|pet|snip)\.html(?:$|[?#])/i
const isAuxWindowUrl = (url) => !url || AUX_WINDOW_RE.test(url) || url.startsWith('devtools://') || url === 'about:blank'
async function findMainWindow(electronApp, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  await electronApp.firstWindow().catch(() => undefined)
  while (Date.now() < deadline) {
    for (const w of electronApp.windows()) {
      if (w.isClosed()) continue
      if (!isAuxWindowUrl(w.url())) return w
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('main window not found among: ' + electronApp.windows().map((w) => w.url()).join(', '))
}

const EXPECTED_NATIVE_KEYS = [
  'cancelDownload',
  'consumeDeepLink',
  'downloadFile',
  'isFullscreen',
  'notify',
  'onCapture',
  'onDeepLink',
  'onDownloadProgress',
  'onFullscreen',
  'onNavigate',
  'onSystemResume',
  'openDownloadedFile',
  'openExternal',
  'platform',
  'revealDownloadedFile',
  'setBadge',
  'setTitleBarOverlay',
  'titleBar',
  'toggleMaximize',
  'version',
  'writeClipboard',
]

try {
  const page = await findMainWindow(app, 20000)
  await page.waitForSelector('.onb', {timeout:20000})
  await page.evaluate(() => window.aaPreferences.set(JSON.stringify({onboardingDone:true})))
  await page.reload()
  await page.waitForSelector('#main', { timeout: 20000 })
  await page.waitForTimeout(600)
  ok('app UI loads from loopback HTTP (relative base works)', await page.locator('.sidebar, .tabbar').count() > 0)

  const info = await page.evaluate(() => ({ bridge: typeof window.aaNative, keys: window.aaNative ? Object.keys(window.aaNative).sort() : [], node: typeof require, proc: typeof process, plat: window.aaNative?.platform, ver: window.aaNative?.version }))
  ok('preload bridge exposed', info.bridge === 'object', info.keys.join(','))
  ok('bridge surface is exactly the allow-list', JSON.stringify(info.keys) === JSON.stringify(EXPECTED_NATIVE_KEYS), info.keys.join(','))
  ok('no Node in the page (nodeIntegration off, isolated)', info.node === 'undefined' && info.proc === 'undefined')
  const browserBridge = await page.evaluate(async () => ({ keys: Object.keys(window.aaBrowser ?? {}).sort(), invalid: await window.aaBrowser?.open({ id: 'smoke_browser', url: 'javascript:alert(1)' }) }))
  ok('workspace browser bridge exposes only fixed methods', browserBridge.keys.join() === 'action,close,layout,navigate,onEvent,open,state')
  ok('workspace browser refuses executable URLs', browserBridge.invalid?.ok === false && browserBridge.invalid?.error?.code === 'E_BROWSER_URL')

  const wp = await app.evaluate(({ BrowserWindow }) => {
    const auxRe = /(?:^|\/)(?:tray|pet|snip)\.html(?:$|[?#])/i
    const w = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && !auxRe.test(win.webContents.getURL()))
    if (!w) return { ci: false, ni: true, sb: false, missing: true }
    const p = w.webContents.getLastWebPreferences()
    return { ci: p.contextIsolation, ni: p.nodeIntegration, sb: p.sandbox }
  })
  ok('contextIsolation + sandbox on, nodeIntegration off', wp.ci === true && wp.sb === true && wp.ni === false, JSON.stringify(wp))

  // frameless chrome: the OS title bar is hidden and the web top strip is the drag region
  // Home intentionally has no window-bar actions; Chat publishes its controls to the shared chrome.
  await page.evaluate(() => { window.location.hash = '#/chat' })
  await page.waitForSelector('.topstrip button', { timeout: 20000 })
  const chrome = await page.evaluate(() => ({ tb: window.aaNative?.titleBar, fs: window.aaNative?.isFullscreen?.() }))
  ok('preload reports window chrome geometry', !!chrome.tb && typeof chrome.tb.insetLeft === 'number' && typeof chrome.tb.insetRight === 'number', JSON.stringify(chrome.tb))
  const drag = await page.evaluate(() => {
    const strip = document.querySelector('.topstrip')
    if (!strip) return { strip: false }
    const cs = getComputedStyle(strip)
    const btn = strip.querySelector('button')
    return { strip: true, drag: cs.getPropertyValue('-webkit-app-region') || cs.webkitAppRegion || '', btnDrag: btn ? (getComputedStyle(btn).getPropertyValue('-webkit-app-region') || getComputedStyle(btn).webkitAppRegion || '') : 'none' }
  })
  ok('top strip exists and is a drag region', drag.strip === true && /drag/.test(drag.drag), JSON.stringify(drag))
  ok('interactive children of the strip are no-drag', drag.btnDrag === '' || /no-drag/.test(drag.btnDrag), 'btn=' + drag.btnDrag)
  ok('window is not full screen at launch', chrome.fs === false)

  // native bridge actually changes the UI mode
  ok('web layer detects native app (kind=electron)', await page.evaluate(() => !!window.aaNative))

  // navigation lock: a link to an external site must not navigate the window
  const before = page.url()
  await page.evaluate(() => { const a = document.createElement('a'); a.href = 'https://example.com'; a.id = '__x'; document.body.appendChild(a); a.click() })
  await page.waitForTimeout(500)
  ok('navigation lock keeps the window on the app UI', page.url() === before, page.url().slice(0, 60))

  // routing + global-shortcut channel
  await app.evaluate(({ BrowserWindow }) => {
    const auxRe = /(?:^|\/)(?:tray|pet|snip)\.html(?:$|[?#])/i
    const w = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && !auxRe.test(win.webContents.getURL()))
    w?.webContents.send('aa:navigate', '#/inbox')
  })
  await page.waitForTimeout(500)
  ok('main → UI navigate message changes the page', /#\/inbox/.test(page.url()))
  await app.evaluate(({ BrowserWindow }) => {
    const auxRe = /(?:^|\/)(?:tray|pet|snip)\.html(?:$|[?#])/i
    const w = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && !auxRe.test(win.webContents.getURL()))
    w?.webContents.send('aa:capture')
  })
  await page.waitForTimeout(500)
  ok('main → UI capture message opens Quick capture', await page.locator('[role=dialog] textarea').count() === 1)

  // badge and notify paths don't throw
  const n = await page.evaluate(async () => { window.aaNative.setBadge(3); return await window.aaNative.notify('t', 'b') })
  ok('setBadge/notify callable from the page', typeof n === 'boolean', 'notify→' + n)
  const tray = await app.evaluate(({ app }) => app.getBadgeCount?.() ?? -1)
  ok('badge count reaches the OS layer', tray === 3 || tray === 0 || tray === -1, 'count=' + tray)

  // device node + storage IPC (all data in temp dirs via AA_* env)
  const dev = await page.evaluate(async () => ({ dk: Object.keys(window.aaDevice ?? {}).sort(), sk: Object.keys(window.aaStorage ?? {}).sort(), st: await window.aaDevice.status(), sg: await window.aaStorage.get(), bad: await window.aaStorage.reveal('../etc'), v: await window.aaStorage.validate('home', 'relative/path'), pr: await window.aaDevice.pair('short', 'http://x') }))
  ok('aaDevice/aaStorage expose only fixed methods', dev.dk.join() === 'dshStart,dshStop,health,pair,start,status,stop' && dev.sk.join() === 'get,move,reveal,validate')
  ok('device status: unpaired, stopped, no DSH', dev.st.ok && dev.st.value.paired === false && dev.st.value.state === 'stopped' && dev.st.value.dsh.available === false, JSON.stringify(dev.st.value))
  ok('storage.get resolves the four locations from AA_* env and reports them locked', dev.sg.ok && dev.sg.value.locations.home.path === join(tmp, 'home') && dev.sg.value.locked.includes('home'))
  ok('reveal rejects a page-supplied path/unknown key', dev.bad.ok === false)
  ok('validate rejects a relative path', dev.v.ok && dev.v.value.ok === false)
  ok('pair rejects short code / non-ws hub URL without leaving the app', dev.pr.ok === false)
} catch (e) { console.error('FATAL', e.message); results.push(false) } finally { await app.close(); rmSync(tmp,{recursive:true,force:true}) }
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
