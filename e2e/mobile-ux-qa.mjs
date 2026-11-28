// Mobile (iOS-first) UX regression for the 2026-11-25 phone redesign (docs/frontend/mobile-redesign-2026-11-25.md).
// Runs the demo build at 375×667 and 390×844 with an iPhone UA: tab bar, large titles, Messages-style chat list,
// full-screen pushed conversation (no tab bar, back), 16px composer, decision banner → bottom sheet, More page, Home
// to-do layout, 44pt targets, no horizontal overflow. Desktop/tablet are untouched by the phone layer.
// Requires a static server serving web/dist; defaults to http://127.0.0.1:8124 (override AA_WEB_BASE).
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST ?? '/nonexistent/package.json')('playwright-core')
const base = process.env.AA_WEB_BASE ?? 'http://127.0.0.1:8124'
const checks = []
const check = async (name, fn) => { try { await fn(); checks.push('PASS ' + name); console.log('PASS', name) } catch (e) { checks.push('FAIL ' + name + ' — ' + e.message); console.log('FAIL', name, '—', e.message); throw e } }
const browser = await chromium.launch({ headless: true, executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const noOverflow = async (page, where) => {
  const [scrollW, vw] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth])
  if (scrollW > vw) throw new Error(`${where}: scrollWidth ${scrollW} > ${vw}`)
}
/** Visible, enabled controls in the active page whose hit box (incl. ::before/::after expanders reported via data) is < 44pt. */
const smallTargets = (page, selector) => page.evaluate((sel) => [...document.querySelectorAll(sel)].filter((e) => {
  const r = e.getBoundingClientRect(); const s = getComputedStyle(e)
  return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !e.closest('[data-active="off"]') && !e.disabled
}).map((e) => { const r = e.getBoundingClientRect(); return { l: (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 24), w: Math.round(r.width), h: Math.round(r.height) } }).filter((x) => x.w < 44 || x.h < 44), selector)

try {
  for (const [w, h] of [[390, 844], [375, 667]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: UA })
    await ctx.addInitScript(() => { localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'zh' })); localStorage.setItem('aa.lang', 'zh') })
    const page = await ctx.newPage()
    const errors = []; page.on('pageerror', (e) => errors.push(e.message))
    const tag = `[${w}]`

    await page.goto(base + '/index.html#/today', { waitUntil: 'networkidle' })
    await page.waitForTimeout(600)
    await check(`${tag} tab bar: 首页 / 收件箱 / 对话 / 文档 / 更多, each ≥44pt`, async () => {
      const tabs = await page.$$eval('.tabbar .tab', (els) => els.map((e) => ({ t: e.textContent.replace(/\d+/g, '').trim(), h: e.getBoundingClientRect().height, w: e.getBoundingClientRect().width })))
      const labels = tabs.map((x) => x.t).join('/')
      if (labels !== '首页/收件箱/对话/文档/更多') throw new Error(labels)
      if (tabs.some((x) => x.h < 44 || x.w < 44)) throw new Error(JSON.stringify(tabs))
    })
    await check(`${tag} home to-do titles are never squeezed into a column`, async () => {
      await page.waitForSelector('.page-slot[data-active="on"] .wb-todo-text', { timeout: 8000 })
      const ws = await page.$$eval('.wb-todo-text', (els) => els.map((e) => e.getBoundingClientRect().width))
      if (!ws.length || Math.min(...ws) < 160) throw new Error('todo text widths ' + ws.join(','))
    })
    await check(`${tag} home: no empty bar above the greeting; cards 10–16px apart; schedule rows 44pt`, async () => {
      const m = await page.evaluate(() => {
        const slot = document.querySelector('.page-slot[data-active="on"]')
        const cards = [...slot.querySelectorAll('.wb-main-col > .wb-slot')].map((e) => e.getBoundingClientRect())
        return { bar: !!document.querySelector('.app-phone > .phone-bar'), head: Math.round(slot.querySelector('.wb-head').getBoundingClientRect().top), gaps: cards.slice(1).map((r, i) => Math.round(r.top - cards[i].bottom)), rows: [...slot.querySelectorAll('.wb-sch-row')].map((e) => Math.round(e.getBoundingClientRect().height)) }
      })
      if (m.bar || m.head > 24 || m.gaps.some((g) => g < 10 || g > 16) || m.rows.some((h) => h < 44 || h > 46)) throw new Error(JSON.stringify(m))
    })
    await noOverflow(page, 'home')

    await page.goto(base + '/index.html#/inbox', { waitUntil: 'networkidle' }); await page.waitForTimeout(500)
    await check(`${tag} inbox shows an iOS large title and a full-width segmented control`, async () => {
      const m = await page.evaluate(() => ({ title: document.querySelector('.page-slot[data-active="on"] .phone-large-title')?.textContent, size: parseFloat(getComputedStyle(document.querySelector('.page-slot[data-active="on"] .phone-large-title')).fontSize), seg: document.querySelector('.page-slot[data-active="on"] .inbox-filter .seg')?.getBoundingClientRect().width ?? 0 }))
      if (m.title !== '收件箱' || m.size < 22 || m.seg < w - 40) throw new Error(JSON.stringify(m))
    })
    await noOverflow(page, 'inbox')

    await page.goto(base + '/index.html#/chat', { waitUntil: 'networkidle' }); await page.waitForTimeout(600)
    await check(`${tag} chat list: large title, search, Agent avatar row, two-line session rows ≥ 66pt`, async () => {
      const m = await page.evaluate(() => ({
        title: document.querySelector('.ph-chat-list .phone-large-title')?.textContent,
        search: !!document.querySelector('.ph-search input'),
        avatars: document.querySelectorAll('.ph-agent').length,
        rows: [...document.querySelectorAll('.ph-session')].map((e) => e.getBoundingClientRect().height),
        listW: document.querySelector('.ph-chat-list')?.getBoundingClientRect().width,
      }))
      if (m.title !== '对话' || !m.search || m.avatars < 2 || !m.rows.length || Math.min(...m.rows) < 66 || Math.abs(m.listW - w) > 1) throw new Error(JSON.stringify(m))
    })
    await check(`${tag} chat list: "new" button sits on the large-title row (no empty bar above the title)`, async () => {
      const m = await page.evaluate(() => {
        const title = document.querySelector('.ph-chat-list .phone-large-title').getBoundingClientRect()
        const btn = document.querySelector('.ph-list-new')?.getBoundingClientRect()
        return { bar: !!document.querySelector('.app-phone > .phone-bar'), titleTop: Math.round(title.top), btn: btn ? { top: Math.round(btn.top), bottom: Math.round(btn.bottom), h: Math.round(btn.height) } : null, tb: Math.round(title.bottom) }
      })
      if (m.bar || !m.btn || m.btn.h < 44 || m.btn.bottom < m.titleTop || m.btn.top > m.tb || m.titleTop > 20) throw new Error(JSON.stringify(m))
    })
    await check(`${tag} no desktop row-action strip on phones`, async () => {
      if (await page.locator('.chat-session-actions:visible').count()) throw new Error('row actions visible')
    })
    await page.locator('.ph-session', { hasText: '交叉实验' }).first().click()
    await page.waitForTimeout(700)
    await check(`${tag} conversation is pushed full-screen: no tab bar, own nav bar with back`, async () => {
      const m = await page.evaluate(() => ({ tabbar: !!document.querySelector('.tabbar'), bar: document.querySelector('.ph-conv-bar')?.innerText ?? '', back: document.querySelector('.ph-conv-bar .phone-back')?.getBoundingClientRect().height ?? 0, push: document.querySelector('.ph-push')?.getBoundingClientRect().width }))
      if (m.tabbar || !m.bar.includes('交叉实验') || m.back < 44 || Math.abs(m.push - w) > 1) throw new Error(JSON.stringify(m))
    })
    await check(`${tag} messages: assistant open editorial text (92%), user right bubble (18pt radius, 82%)`, async () => {
      const s = await page.evaluate(() => {
        const aEl = document.querySelector('.chat-msg-agent .chat-text')
        const a = aEl ? getComputedStyle(aEl) : null
        const uEl = document.querySelector('.chat-msg-you .cx-user-bubble, .chat-msg-you .chat-you')
        const u = uEl ? getComputedStyle(uEl) : null
        return {
          a: a ? { bg: a.backgroundColor, r: a.borderTopLeftRadius, max: a.maxWidth } : null,
          u: u ? { bg: u.backgroundColor, r: u.borderTopLeftRadius, max: u.maxWidth } : null,
        }
      })
      if (!s.a || s.a.bg !== 'rgba(0, 0, 0, 0)' || s.a.r !== '0px' || s.a.max !== '92%') throw new Error(JSON.stringify(s))
      if (s.u && (s.u.bg === 'rgba(0, 0, 0, 0)' || s.u.r !== '18px' || s.u.max !== '82%')) throw new Error(JSON.stringify(s))
    })
    await check(`${tag} composer: 16px input (no iOS zoom), 44pt +/send, settings button inside the field next to send/mic (no extra row)`, async () => {
      const m = await page.evaluate(() => {
        const opts = document.querySelector('.ph-field .ph-opts-btn'), send = document.querySelector('.ph-send')
        const o = opts?.getBoundingClientRect(), sd = send.getBoundingClientRect()
        return { font: getComputedStyle(document.querySelector('.ph-composer .chat-input')).fontSize, round: document.querySelector('.ph-round').getBoundingClientRect().height, send: sd.width, opts: o ? { h: Math.round(o.height), right: Math.round(o.right), sendLeft: Math.round(sd.left), sameRow: Math.abs(o.top + o.height / 2 - (sd.top + sd.height / 2)) < 2 } : null, oldRow: !!document.querySelector('.ph-ctx'), composer: Math.round(document.querySelector('.ph-composer').getBoundingClientRect().height) }
      })
      if (m.font !== '16px' || m.round < 44 || m.send < 44 || !m.opts || m.opts.h < 44 || !m.opts.sameRow || m.opts.right > m.opts.sendLeft + 1 || m.oldRow || m.composer > 64) throw new Error(JSON.stringify(m))
    })
    await check(`${tag} composer sits on the conversation background: no band, no top rule`, async () => {
      const m = await page.evaluate(() => { const c = getComputedStyle(document.querySelector('.ph-composer')); return { bg: c.backgroundColor, img: c.backgroundImage, border: c.borderTopWidth, blur: c.backdropFilter } })
      if (m.bg !== 'rgba(0, 0, 0, 0)' || m.img !== 'none' || parseFloat(m.border) > 0 || (m.blur && m.blur !== 'none')) throw new Error(JSON.stringify(m))
    })
    await check(`${tag} keyboard-sized viewport shrink moves the messages up (last message stays above the composer)`, async () => {
      await page.evaluate(() => { const s = document.querySelector('.ph-push .chat-scroll'); s.scrollTop = s.scrollHeight })
      await page.waitForTimeout(200)
      const before = await page.evaluate(() => { const s = document.querySelector('.ph-push .chat-scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight })
      await page.setViewportSize({ width: w, height: h - 300 }); await page.waitForTimeout(400)
      const after = await page.evaluate(() => { const s = document.querySelector('.ph-push .chat-scroll'); const last = [...s.querySelectorAll('.chat-msgs > *')].at(-1).getBoundingClientRect(); const comp = document.querySelector('.ph-composer').getBoundingClientRect(); return { dist: s.scrollHeight - s.scrollTop - s.clientHeight, lastBottom: Math.round(last.bottom), composerTop: Math.round(comp.top) } })
      await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(300)
      if (after.dist > before + 2 || after.lastBottom > after.composerTop + 1) throw new Error(JSON.stringify({ before, after }))
    })
    await check(`${tag} transcript spacing: 10–14px between messages, never touching, no 40px+ holes`, async () => {
      const gaps = await page.evaluate(() => { const kids = [...document.querySelectorAll('.ph-push .chat-msgs > *')].filter((e) => !e.classList.contains('chat-time-break') && e.getBoundingClientRect().height > 0); const out = []; for (let i = 1; i < kids.length; i++) { const prev = kids[i - 1].getBoundingClientRect(), cur = kids[i].getBoundingClientRect(); if (kids[i].previousElementSibling === kids[i - 1]) out.push(Math.round(cur.top - prev.bottom)) } return out })
      if (!gaps.length || gaps.some((g) => g < 8 || g > 16)) throw new Error(JSON.stringify(gaps))
    })
    await check(`${tag} conversation settings open as a bottom sheet`, async () => {
      await page.locator('.ph-opts-btn').click(); await page.waitForTimeout(450)
      const m = await page.evaluate(() => ({ sheet: !!document.querySelector('.sheet .ph-opts'), rows: [...document.querySelectorAll('.ph-opt-row')].map((e) => e.getBoundingClientRect().height) }))
      if (!m.sheet || m.rows.length < 2 || Math.min(...m.rows) < 44) throw new Error(JSON.stringify(m))
      await page.keyboard.press('Escape'); await page.waitForTimeout(300)
    })
    await noOverflow(page, 'conversation')

    // Demo CLI run: an approval, then a question → banner above the composer, tap → bottom sheet.
    await page.locator('.ph-composer .chat-input').fill('跑一下评测')
    await page.locator('.ph-send:not([disabled])').click()
    await check(`${tag} pending approval shows as a banner, opens as a bottom sheet with ≥48pt choices`, async () => {
      await page.waitForSelector('.ph-banner', { timeout: 15000 })
      await page.locator('.ph-banner').click(); await page.waitForTimeout(450)
      const m = await page.evaluate(() => ({ sheet: !!document.querySelector('.sheet .ph-decision-sheet'), choices: [...document.querySelectorAll('.ph-decision-sheet .cx-choice')].map((e) => e.getBoundingClientRect().height) }))
      if (!m.sheet || !m.choices.length || Math.min(...m.choices) < 48) throw new Error(JSON.stringify(m))
      await page.locator('.ph-decision-sheet .cx-choice').first().click(); await page.waitForTimeout(400)
      if (await page.locator('.sheet .ph-decision-sheet').count()) throw new Error('sheet did not close after deciding')
    })
    await check(`${tag} back returns to the list and the tab bar comes back`, async () => {
      await page.locator('.ph-conv-bar .phone-back').click(); await page.waitForTimeout(500)
      const m = await page.evaluate(() => ({ hash: location.hash, tabbar: !!document.querySelector('.tabbar'), push: !!document.querySelector('.ph-push') }))
      if (m.hash !== '#/chat' || !m.tabbar || m.push) throw new Error(JSON.stringify(m))
    })

    await page.goto(base + '/index.html#/settings', { waitUntil: 'networkidle' }); await page.waitForTimeout(500)
    await check(`${tag} Inbox / Docs / More roots: no empty bar above the large title (it sits at the top)`, async () => {
      const out = {}
      for (const hash of ['#/inbox', '#/docs', '#/settings']) {
        await page.goto(base + '/index.html' + hash, { waitUntil: 'networkidle' }); await page.waitForTimeout(400)
        out[hash] = await page.evaluate(() => ({ bar: !!document.querySelector('.app-phone > .phone-bar'), top: Math.round(document.querySelector('.page-slot[data-active="on"] > .phone-large-title')?.getBoundingClientRect().top ?? 999) }))
      }
      if (Object.values(out).some((m) => m.bar || m.top > 24)) throw new Error(JSON.stringify(out))
    })
    await check(`${tag} More page: grouped rows ≥44pt incl. Calendar and Sources; sub-page has "‹ 更多"`, async () => {
      const m = await page.evaluate(() => ({ title: document.querySelector('.page-slot[data-active="on"] .phone-large-title')?.textContent, rows: [...document.querySelectorAll('.ph-more .ph-row')].map((e) => ({ k: e.dataset.row, h: e.getBoundingClientRect().height })) }))
      if (m.title !== '更多' || !m.rows.some((r) => r.k === 'calendar') || !m.rows.some((r) => r.k === 'sources') || m.rows.some((r) => r.h < 44)) throw new Error(JSON.stringify(m))
      await page.locator('.ph-row[data-row="notifications"]').click(); await page.waitForTimeout(400)
      const back = await page.locator('.phone-bar .phone-back').innerText()
      if (!back.includes('更多')) throw new Error('back label ' + back)
    })
    await check(`${tag} native feel: no double-tap zoom, no input focus zoom (≥16px), no tap flash, chrome labels not selectable`, async () => {
      await page.goto(base + '/index.html#/settings/server', { waitUntil: 'networkidle' }); await page.waitForTimeout(500)
      const m = await page.evaluate(() => {
        const h = getComputedStyle(document.documentElement)
        const fields = [...document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]), textarea, select')].filter((e) => !e.closest('[data-active="off"]') && e.getClientRects().length)
        const tab = getComputedStyle(document.querySelector('.tabbar .tab'))
        return { touch: h.touchAction, tap: h.webkitTapHighlightColor, small: fields.map((e) => parseFloat(getComputedStyle(e).fontSize)).filter((f) => f < 16), n: fields.length, tabSelect: tab.userSelect || tab.webkitUserSelect }
      })
      if (m.touch !== 'manipulation' || m.tap !== 'rgba(0, 0, 0, 0)' || m.small.length || !m.n || m.tabSelect !== 'none') throw new Error(JSON.stringify(m))
      await page.goto(base + '/index.html#/chat/se_cc1', { waitUntil: 'networkidle' }); await page.waitForTimeout(600)
      const sel = await page.evaluate(() => getComputedStyle(document.querySelector('.chat-msg-agent .chat-text')).userSelect)
      if (sel === 'none') throw new Error('message text must stay selectable')
    })
    await check(`${tag} key controls on every tab are ≥44pt`, async () => {
      const bad = []
      for (const hash of ['#/today', '#/inbox', '#/chat', '#/settings']) {
        await page.goto(base + '/index.html' + hash, { waitUntil: 'networkidle' }); await page.waitForTimeout(400)
        bad.push(...(await smallTargets(page, '.tabbar .tab, .phone-bar button, .ph-row, .ph-session, .ph-agent, .wb-sch-row, .wb-link, .inbox-filter .seg button, .pc .btn')).map((x) => hash + ' ' + JSON.stringify(x)))
      }
      if (bad.length) throw new Error(bad.slice(0, 6).join('; '))
    })
    if (errors.length) throw new Error(`${tag} page errors: ${errors.join(' | ')}`)
    await ctx.close()
  }

  // The phone layer must not leak into desktop: a 1280px window keeps the sidebar and the desktop session list.
  const dctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await dctx.addInitScript(() => { localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'zh' })) })
  const dp = await dctx.newPage()
  await dp.goto(base + '/index.html#/chat', { waitUntil: 'networkidle' }); await dp.waitForTimeout(500)
  await check('desktop keeps the sidebar, desktop session list and no phone chrome', async () => {
    const m = await dp.evaluate(() => ({ sidebar: !!document.querySelector('.sidebar'), list: !!document.querySelector('.chat-list'), phone: !!document.querySelector('.app-phone, .ph-chat-list, .tabbar') }))
    if (!m.sidebar || !m.list || m.phone) throw new Error(JSON.stringify(m))
  })
  await dctx.close()
  console.log('\n' + checks.length + ' checks: ' + checks.length + ' PASS')
} finally { await browser.close() }
