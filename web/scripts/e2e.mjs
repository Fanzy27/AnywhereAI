// Cross-page flow test. Usage: node scripts/e2e.mjs
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
const require = createRequire('/tmp/pwtest/')
const { chromium } = require('playwright')
process.env.LD_LIBRARY_PATH = ['/tmp/libs/root/usr/lib/aarch64-linux-gnu', '/tmp/libs/root/lib/aarch64-linux-gnu', process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
const port = 5300 + Math.floor(Math.random() * 600)
const srv = spawn('npx', ['vite', '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' })
for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break } catch {} await new Promise((r) => setTimeout(r, 300)) }
const results = []
const ok = (name, cond, extra = '') => { results.push(cond); console.log(`${cond ? '✓' : '✗'} ${name}${extra ? '  — ' + extra : ''}`) }
try {
  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' })
  const page = await ctx.newPage()
  const errs = []; page.on('pageerror', (e) => errs.push(e.message)); page.on('console', (m) => m.type() === 'error' && errs.push(m.text()))
  const url = (r, q = 'lang=zh&theme=light') => `http://127.0.0.1:${port}/?${q}#/${r}`
  const go = async (r) => { await page.evaluate((h) => (location.hash = h), '#/' + r); await page.waitForTimeout(550) }
  await page.goto(url('today')); await page.waitForSelector('#main'); await page.waitForTimeout(700)
  const txt = async (sel = '#main') => (await page.locator(sel).first().innerText()).replace(/\s+/g, ' ')

  // 1. times are not shifted by timezone
  let t = await txt()
  ok('today: 09:30 group meeting shown at 09:30 (no TZ shift)', /09:30/.test(t) && !/01:30/.test(t))
  ok('today: blocking item surfaced in "needs you"', /在 MacBook 上运行训练脚本/.test(t))

  // 2. approve blocking item on Today → disappears; inbox count drops; today pill changes
  const before = await page.locator('.side-item', { hasText: '收件箱' }).innerText()
  await page.locator('#main article button[data-primary]').first().click(); await page.waitForTimeout(500)
  t = await txt()
  ok('today: approving removes the blocking card', !/在 MacBook 上运行训练脚本/.test(t))
  ok('toast with undo appears', (await page.locator('.toast').count()) > 0 && /撤销/.test(await page.locator('.toast').first().innerText()))
  const after = await page.locator('.side-item', { hasText: '收件箱' }).innerText()
  ok('sidebar inbox badge updated', before !== after, `${before.replace(/\s+/g, '')} → ${after.replace(/\s+/g, '')}`)
  await page.locator('.toast button').first().click(); await page.waitForTimeout(400)
  t = await txt(); ok('undo restores the card', /在 MacBook 上运行训练脚本/.test(t))

  // 3. approve a proposal with attached calendar event → event confirmed in calendar
  await go('inbox'); await page.waitForTimeout(500)
  const card = page.locator('article', { hasText: '牙医复诊' }).first()
  await card.locator('button[data-primary]').click(); await page.waitForTimeout(500)
  await go('calendar'); await page.waitForTimeout(500)
  await page.locator('button', { hasText: '日程' }).first().click().catch(() => {})
  t = await txt()
  ok('inbox → calendar: pending dentist event appears (confirmed after approval)', /牙医复诊/.test(t))

  // 4. quick capture via ⌘J appears in Today's recent
  await go('today')
  await page.keyboard.press('Control+j'); await page.waitForTimeout(400)
  await page.locator('[role=dialog] textarea').fill('周四下午两点和张三对 rebuttal')
  const hints = await txt('[role=dialog]')
  ok('capture echoes understanding (Postel): date+time detected', /识别到日期/.test(hints) && /识别到时间/.test(hints))
  await page.keyboard.press('Control+Enter'); await page.waitForTimeout(500)
  t = await txt()
  ok('capture lands in "recently settled" with who/where', /周四下午两点和张三对 rebuttal/.test(t))

  // 5. command palette
  await page.keyboard.press('Control+k'); await page.waitForTimeout(300)
  await page.keyboard.type('日历'); await page.keyboard.press('Enter'); await page.waitForTimeout(600)
  ok('⌘K → "日历" navigates to calendar', /#\/calendar/.test(page.url()))

  // 6. docs: validator rejects bad edit with structured error
  await go('docs/projects/paper-a'); await page.waitForTimeout(700)
  await page.locator('button', { hasText: '编辑' }).first().click(); await page.waitForTimeout(500)
  const ta = page.locator('textarea').first()
  const val = await ta.inputValue()
  await ta.fill(val.replace(/created: \d{4}-\d{2}-\d{2}/, 'created: 11/18/2026'))
  await page.locator('button', { hasText: /^保存/ }).first().click(); await page.waitForTimeout(500)
  t = await txt()
  ok('docs: bad date rejected with error code + line + fix', /E_[A-Z_]+/.test(t) && /11\/18\/2026|YYYY-MM-DD/.test(t))

  // 7. chat: send message, stream reply, stop
  await go('chat/ag_chief'); await page.waitForTimeout(600)
  await page.locator('textarea').last().fill('今天有什么事？'); await page.keyboard.press('Enter'); await page.waitForTimeout(300)
  ok('chat: user message appears immediately (<400ms)', /今天有什么事/.test(await txt()))
  await page.waitForTimeout(2500)
  ok('chat: agent reply streams in', (await page.locator('[class*="chat-msg"], [class*="chat-bubble"]').count()) > 3)

  // 8. console: stop all requires confirm with consequence
  await go('console'); await page.waitForTimeout(500)
  await page.locator('button', { hasText: /全部停止/ }).first().click(); await page.waitForTimeout(400)
  const dlg = await txt('[role=dialog]')
  ok('console: "stop all" confirm explains consequence', /立刻停止/.test(dlg))
  await page.locator('[role=dialog] button', { hasText: /全部停止|停止/ }).last().click(); await page.waitForTimeout(500)
  ok('console: all agents stopped (0 working)', /0 个在工作/.test(await page.locator('.status-strip').innerText()))

  // 9. settings: language switch is immediate and applies everywhere
  await go('settings/appearance'); await page.waitForTimeout(600)
  await page.locator('label, button', { hasText: /^English$/ }).first().click(); await page.waitForTimeout(500)
  ok('settings: language switches to English immediately', /Today|Inbox/.test(await page.locator('.sidebar').innerText()))
  await go('inbox'); await page.waitForTimeout(500)
  ok('English applied on other pages', /Inbox|Needs you|Pending/i.test(await txt()))

  // 10. onboarding opens
  await go('settings/onboarding'); await page.waitForTimeout(700)
  ok('onboarding opens with a single primary button', (await page.locator('.btn-primary:visible').count()) === 1)

  ok('no runtime errors in console', errs.length === 0, errs.slice(0, 2).join(' | '))
  await browser.close()
} catch (e) { console.error('FATAL', e.message); results.push(false) } finally { srv.kill() }
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`)
process.exitCode = results.every(Boolean) ? 0 : 1
