// Home page live document sync: how long after a hub-side document commit the Home to-do widget shows it, and whether the
// page flashes (empty/skeleton frame, widgets remounted) while it updates. Also measures a cold reload of Home.
// Needs a running core (server/core `npm run dev`) and the web dev server proxied to it (AA_HUB_PROXY=… npx vite).
//   AA_WEB_BASE   web origin (default http://127.0.0.1:5191)
//   AA_HUB_BASE   core origin for the direct commits (default http://127.0.0.1:8797)
//   AA_HUB_TOKEN  a full/write token for that core (the dev server prints its admin token)
// Temp core only: never point this at a real hub, it rewrites inbox/tasks.
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST ?? '/nonexistent/package.json')('playwright-core')
const web = process.env.AA_WEB_BASE ?? 'http://127.0.0.1:5191'
const hub = process.env.AA_HUB_BASE ?? 'http://127.0.0.1:8797'
const token = process.env.AA_HUB_TOKEN
if (!token) throw new Error('AA_HUB_TOKEN is required')
const budgetMs = Number(process.env.AA_SYNC_BUDGET_MS ?? 2000)

const api = async (method, path, body) => {
  const r = await fetch(hub + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return r.json()
}
const revisionOf = async (path) => (await api('GET', '/api/v1/docs/sync')).docs.find((d) => d.path === path)?.revision ?? 0
const tasks = (lines) => ['---', 'type: tasks', 'created: 2026-10-15', '---', '# 杂事待办', '', '## 待办', ...lines, ''].join('\n')
const commit = async (path, body) => {
  const r = await api('POST', '/api/v1/docs/commit', { session: 'ui', lang: 'zh', writes: [{ path, body, base_revision: await revisionOf(path) }] })
  if (!r.ok) throw new Error('commit failed: ' + JSON.stringify(r).slice(0, 300))
}

const results = []
const check = (name, ok, detail) => { results.push({ check: name, result: ok ? 'PASS' : 'FAIL', detail }); console.log(ok ? 'PASS' : 'FAIL', name, detail ?? '') }

const base = ['- [ ] 第一项 @due(2026-11-28)', '- [ ] 第二项']
await commit('inbox/tasks', tasks(base))

const browser = await chromium.launch({ headless: true, executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
try {
  for (const [label, viewport] of [['desktop', { width: 1280, height: 860 }], ['phone', { width: 390, height: 844 }]]) {
    const ctx = await browser.newContext({ viewport, ...(label === 'phone' ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) })
    await ctx.addInitScript((tok) => {
      localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'zh' }))
      localStorage.setItem('aa.lang', 'zh')
      localStorage.setItem('aa.hub', JSON.stringify({ url: '', token: tok }))
    }, token)
    const page = await ctx.newPage()
    const errors = []; page.on('pageerror', (e) => errors.push(e.message))

    // ---- cold load: first paint of the real to-dos, and whether an empty to-do widget showed first
    const t0 = Date.now()
    await page.goto(web + '/#/today')
    await page.evaluate(() => {
      window.__frames = []; const gen = window.__gen = (window.__gen ?? 0) + 1
      const sample = () => {
        if (gen !== window.__gen) return
        const slot = document.querySelector('.page-slot[data-active="on"]') ?? document
        window.__frames.push({ t: performance.now(), rows: slot.querySelectorAll('.wb-todo-row').length, empty: !!slot.querySelector('.wb-todos .wb-empty, [data-widget="todos"] .wb-empty'), skel: slot.querySelectorAll('.skeleton, .skel').length })
        if (window.__frames.length < 2000) requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    })
    await page.waitForFunction(() => [...document.querySelectorAll('.wb-todo-text')].some((e) => e.textContent.includes('第一项')), null, { timeout: 15000 })
    const cold = Date.now() - t0
    check(`[${label}] cold load shows hub to-dos`, cold < 6000, `${cold}ms`)
    await page.waitForTimeout(400)

    // ---- live change: commit on the hub, time until the row appears; watch for flashes
    const marker = `实时 ${label} ${Date.now() % 100000}`
    await page.evaluate(() => {
      window.__frames = []; window.__removed = []; const gen = window.__gen = (window.__gen ?? 0) + 1
      const grid = document.querySelector('.page-slot[data-active="on"] .wb-grid') ?? document.querySelector('.wb-grid')
      window.__grid = grid
      window.__mo = new MutationObserver((ms) => { for (const m of ms) for (const n of m.removedNodes) if (n.nodeType === 1) window.__removed.push(n.className || n.tagName) })
      window.__mo.observe(grid, { childList: true, subtree: true })
      window.__keep = [...grid.querySelectorAll('.wb-widget')]
      const sample = () => {
        if (gen !== window.__gen) return
        const g = document.querySelector('.page-slot[data-active="on"] .wb-grid') ?? document.querySelector('.wb-grid')
        window.__frames.push({ t: performance.now(), rows: g ? g.querySelectorAll('.wb-todo-row').length : -1, same: window.__grid.isConnected })
        if (window.__frames.length < 600) requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    })
    const c0 = Date.now()
    await commit('inbox/tasks', tasks([...base, `- [ ] ${marker}`]))
    const committed = Date.now() - c0
    await page.waitForFunction((m) => [...document.querySelectorAll('.wb-todo-text')].some((e) => e.textContent.includes(m)), marker, { timeout: 20000 })
    const seen = Date.now() - c0
    await page.waitForTimeout(300)
    const after = await page.evaluate(() => {
      window.__mo.disconnect()
      const g = window.__grid
      const kept = window.__keep.filter((w) => g.contains(w)).length
      const minRows = Math.min(...window.__frames.map((f) => f.rows))
      return { kept, total: window.__keep.length, minRows, gridSwapped: window.__frames.some((f) => !f.same), removed: window.__removed.filter((c) => !/wb-todo-row|wb-todo-due|wb-todo-text|tl-session/.test(String(c))).slice(0, 8) }
    })
    check(`[${label}] new to-do appears within ${budgetMs}ms of the hub commit`, seen <= budgetMs, `${seen}ms (commit HTTP ${committed}ms)`)
    check(`[${label}] no widget remounted, grid kept`, after.kept === after.total && !after.gridSwapped, JSON.stringify(after))
    check(`[${label}] to-do list never empties during the update`, after.minRows >= base.length, `min rows ${after.minRows}`)

    // ---- reload over a slow link (~700ms RTT, like a phone to the cloud hub): the to-dos must not first paint empty and then pop in
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 700, downloadThroughput: 200_000, uploadThroughput: 100_000 })
    await page.reload({ waitUntil: 'commit' })
    const r0 = Date.now()
    await page.evaluate(() => {
      window.__frames = []
      const sample = () => { window.__frames.push({ t: performance.now(), rows: document.querySelectorAll('.wb-todo-row').length, home: !!document.querySelector('.wb-grid') }); if (window.__frames.length < 3000) requestAnimationFrame(sample) }
      requestAnimationFrame(sample)
    }).catch(() => {})
    await page.waitForFunction((m) => [...document.querySelectorAll('.wb-todo-text')].some((e) => e.textContent.includes(m)), marker, { timeout: 30000 })
    const reloadMs = Date.now() - r0
    const emptyFrames = await page.evaluate(() => window.__frames.filter((f) => f.home && f.rows === 0).length).catch(() => -1)
    check(`[${label}] slow-link reload: Home never shows an empty to-do list first`, emptyFrames === 0, `${emptyFrames} empty frames; to-dos after ${reloadMs}ms`)

    // ---- network drop: offline 12s, back online, then a hub change must arrive within the budget (no 10s backoff wait)
    await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    await page.evaluate(() => window.dispatchEvent(new Event('offline')))
    await page.waitForTimeout(12000)
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    const marker2 = `恢复 ${label} ${Date.now() % 100000}`
    const o0 = Date.now()
    await commit('inbox/tasks', tasks([...base, `- [ ] ${marker2}`]))
    await page.waitForFunction((m) => [...document.querySelectorAll('.wb-todo-text')].some((e) => e.textContent.includes(m)), marker2, { timeout: 30000 })
    const recover = Date.now() - o0
    check(`[${label}] after reconnecting, a hub change shows within ${budgetMs}ms`, recover <= budgetMs, `${recover}ms`)
    check(`[${label}] no page errors`, errors.length === 0, errors.join(' | ').slice(0, 200))
    await ctx.close()
  }
} finally {
  await commit('inbox/tasks', tasks(base)).catch(() => {})
  await browser.close()
}
const failed = results.filter((r) => r.result === 'FAIL').length
console.log(`${results.length - failed}/${results.length} PASS`)
if (failed) process.exitCode = 1
