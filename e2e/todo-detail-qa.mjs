// Todo details + live dispatch: open a Home to-do, edit notes / acceptance / related doc / priority / due / assigned agent,
// save into the Markdown line on the hub, then ▶ Start: a real hub session opens on the device and its first user message
// carries those details. Desktop and 390px phone.
// Needs: a temp core (server/core `npm run dev`), the web build served with AA_HUB_PROXY to it, and one paired device with a
// CLI agent (e2e/device-worker.mjs with the fake Claude CLI). Never point this at a real hub: it rewrites inbox/tasks.
//   AA_WEB_BASE (default http://localhost:5192) · AA_HUB_BASE (http://127.0.0.1:8797) · AA_HUB_TOKEN · AA_WORKSPACE (a dir on that device)
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST ?? '/nonexistent/package.json')('playwright-core')
const web = process.env.AA_WEB_BASE ?? 'http://localhost:5192'
const hub = process.env.AA_HUB_BASE ?? 'http://127.0.0.1:8797'
const token = process.env.AA_HUB_TOKEN, workspace = process.env.AA_WORKSPACE
if (!token || !workspace) throw new Error('AA_HUB_TOKEN and AA_WORKSPACE are required')

const api = async (method, path, body) => (await fetch(hub + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json()
const docOf = async (path) => (await api('GET', '/api/v1/docs/sync')).docs.find((d) => d.path === path)
const commit = async (path, body) => {
  const r = await api('POST', '/api/v1/docs/commit', { session: 'ui', lang: 'zh', writes: [{ path, body, base_revision: (await docOf(path))?.revision ?? 0 }] })
  if (!r.ok) throw new Error('commit failed: ' + JSON.stringify(r).slice(0, 300))
}
const results = []
const check = async (name, fn) => {
  try { const d = await fn(); results.push('PASS ' + name); console.log('PASS', name, d ?? '') } catch (e) { results.push('FAIL ' + name); console.log('FAIL', name, '—', e.message) }
}
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 150)) } }

await commit('projects/paper-b', ['---', 'type: note', 'created: 2026-11-01', '---', '# 论文 B', '', '投稿前的笔记。', ''].join('\n'))
const browser = await chromium.launch({ headless: true, executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
try {
  for (const [label, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
    const text = `整理实验表格 ${label}`
    await commit('inbox/tasks', ['---', 'type: tasks', 'created: 2026-10-15', '---', '# 杂事待办', '', '## 待办', `- [ ] ${text}`, ''].join('\n'))
    const ctx = await browser.newContext({ viewport, ...(label === 'phone' ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' } : {}) })
    await ctx.addInitScript((tok) => {
      localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'zh' }))
      localStorage.setItem('aa.lang', 'zh'); localStorage.setItem('aa.hub', JSON.stringify({ url: '', token: tok }))
    }, token)
    const page = await ctx.newPage()
    const errors = []; page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(web + '/#/today')
    const open = page.locator('.page-slot[data-active="on"] .wb-todo-open', { hasText: text })
    await open.waitFor({ timeout: 15000 })

    await check(`[${label}] clicking the to-do opens the detail sheet`, async () => {
      await open.click()
      await page.getByRole('dialog', { name: '待办详情' }).waitFor()
      const cls = await page.getByRole('dialog').getAttribute('class')
      if (label === 'phone' && cls !== 'sheet') throw new Error('phone should use the bottom sheet, got ' + cls)
      return cls
    })
    await check(`[${label}] edit notes, acceptance, related doc, priority, due, agent and save`, async () => {
      const d = page.getByRole('dialog')
      await d.locator('#td-notes').fill('用 results/ 下 3 个数据集的结果。\n别动原始数据。')
      await d.locator('#td-accept').fill('表格含 3 个数据集\n每列写清单位')
      await d.locator('#td-link').fill('projects/paper-b'); await d.locator('#td-link').press('Enter')
      await d.getByRole('tab', { name: '高' }).click()
      await d.locator('#td-due').click()
      await page.locator('.ui-cal-day[data-date="2026-12-03"]').click()
      await d.locator('#td-agent').click()
      await page.locator('.ui-sel-opt', { hasText: 'Fake Claude' }).first().click()
      if (label === 'phone') {
        const [sw, vw] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth])
        if (sw > vw) throw new Error(`horizontal overflow ${sw} > ${vw}`)
        const small = await d.locator('input, textarea, #td-due, #td-agent').evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().height < 44 && e.type !== 'hidden').map((e) => e.id))
        if (small.length) throw new Error('inputs under 44pt: ' + small.join(','))
      }
      await d.getByRole('button', { name: '保存', exact: true }).click()
      const md = await until(async () => { const b = (await docOf('inbox/tasks'))?.body ?? ''; return b.includes('notes=') && b.includes('accept=') ? b : null })
      const line = md.split('\n').find((l) => l.includes(text))
      for (const want of ['@prio(high)', '@due(2026-12-03)', 'notes=', 'accept=', 'links=', 'projects/paper-b', 'launch=', 'claude-e2e']) if (!line.includes(want)) throw new Error(`missing ${want} in: ${line}`)
      return line.slice(0, 160) + '…'
    })
    await check(`[${label}] detail icon shows on the row; sheet re-opens with saved values`, async () => {
      await page.locator('.page-slot[data-active="on"] .wb-todo-row', { hasText: text }).locator('.wb-todo-detail-ic').waitFor()
      await open.click()
      const d = page.getByRole('dialog', { name: '待办详情' }); await d.waitFor()
      const notes = await d.locator('#td-notes').inputValue()
      const link = await d.locator('.td-link').count()
      if (!notes.includes('3 个数据集') || link !== 1) throw new Error(`notes=${notes} links=${link}`)
      await d.getByRole('button', { name: '取消' }).click()
    })
    await check(`[${label}] ▶ Start: first message preview carries the details and the saved agent is preselected`, async () => {
      await page.locator('.page-slot[data-active="on"] .wb-todo-row', { hasText: text }).locator('.tl-start').click()
      const d = page.getByRole('dialog', { name: '开始待办' }); await d.waitFor()
      const prompt = await d.locator('#tl-prompt').inputValue()
      for (const want of ['背景说明：用 results/', '完成标准：', '- 表格含 3 个数据集', '相关文档：', '[[projects/paper-b]]', '优先级：高', '截止：2026-12-03']) if (!prompt.includes(want)) throw new Error('prompt lacks ' + want + '\n' + prompt)
      const pressed = await d.locator('.tl-agent[aria-pressed="true"]').innerText()
      if (!pressed.includes('Fake Claude')) throw new Error('agent ' + pressed)
      await d.locator('#tl-cwd').fill(workspace)
    })
    let sessionId
    await check(`[${label}] live launch opens a real session and sends that first message`, async () => {
      await page.getByRole('dialog', { name: '开始待办' }).getByRole('button', { name: '开始', exact: true }).click()
      await until(() => page.url().includes('/chat/ses_'))
      sessionId = decodeURIComponent(page.url().split('/chat/')[1])
      const first = await until(async () => {
        const snap = await api('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`)
        const ev = (snap.events ?? []).find((e) => e.kind === 'user_message')
        return ev ? String(ev.input ?? '') : null
      })
      for (const want of ['3 个数据集', 'projects/paper-b', '优先级']) if (!first.includes(want)) throw new Error('first message lacks ' + want)
      return sessionId
    })
    await check(`[${label}] the to-do line is bound to that session`, async () => {
      const line = await until(async () => ((await docOf('inbox/tasks'))?.body ?? '').split('\n').find((l) => l.includes(text) && l.includes(sessionId)))
      if (!/state=launching/.test(line)) throw new Error(line)
    })
    await check(`[${label}] no page errors`, async () => { if (errors.length) throw new Error(errors.join(' | ').slice(0, 300)) })
    await ctx.close()
  }
} finally { await browser.close() }
const failed = results.filter((r) => r.startsWith('FAIL')).length
console.log(`${results.length - failed}/${results.length} PASS`)
if (failed) process.exitCode = 1
