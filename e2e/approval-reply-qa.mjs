// Approval reply: the inbox approval card (and the in-conversation decision panel, same component) has a reply box.
//  - Claude (fake CLI on a real DeviceNode): a deny + reply goes to the engine as Claude's native deny reason; the
//    timeline records it on app_resolved and the conversation shows "你的回复：…".
//  - an allow + reply is not something Claude's permission answer can carry: the hub sends it as the next user message.
// Desktop inbox, then the 390px phone conversation panel.
// Needs: a temp core (server/core `npm run dev`), the web build served with AA_HUB_PROXY to it, and one paired device with
// the fake Claude CLI (e2e/device-worker.mjs). Never point this at a real hub.
//   AA_WEB_BASE (default http://localhost:5192) · AA_HUB_BASE (http://127.0.0.1:8797) · AA_HUB_TOKEN · AA_WORKSPACE
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST ?? '/nonexistent/package.json')('playwright-core')
const web = process.env.AA_WEB_BASE ?? 'http://localhost:5192'
const hub = process.env.AA_HUB_BASE ?? 'http://127.0.0.1:8797'
const token = process.env.AA_HUB_TOKEN, workspace = process.env.AA_WORKSPACE
if (!token || !workspace) throw new Error('AA_HUB_TOKEN and AA_WORKSPACE are required')
const api = async (method, path, body) => (await fetch(hub + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json()
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 150)) } }
const run = String(Date.now() % 100000)
const results = []
const check = async (name, fn) => { try { const d = await fn(); results.push('PASS ' + name); console.log('PASS', name, d ?? '') } catch (e) { results.push('FAIL ' + name); console.log('FAIL', name, '—', e.message) } }
const events = async (sid) => (await api('GET', `/api/v1/sessions/${encodeURIComponent(sid)}/snapshot`)).events ?? []

const agent = (await api('GET', '/api/v1/agents')).agents.find((a) => a.name === 'Fake Claude')
if (!agent) throw new Error('no Fake Claude agent on the hub')
async function sessionWithApproval(title) {
  const { session } = await api('POST', '/api/v1/sessions', { deviceId: agent.deviceId, agentId: agent.id, mode: 'new', cwd: workspace, writes: true, permissionMode: 'write', title })
  const inputId = crypto.randomUUID()
  await api('POST', `/api/v1/sessions/${encodeURIComponent(session.id)}/messages`, { text: 'NEEDTOOL please', when: 'now', inputId, clientMessageId: 'cm_' + inputId, origin: { kind: 'user' } })
  await until(async () => (await events(session.id)).some((e) => e.kind === 'app_request'))
  return session.id
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
const init = (tok) => { localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'zh' })); localStorage.setItem('aa.lang', 'zh'); localStorage.setItem('aa.hub', JSON.stringify({ url: '', token: tok })) }
try {
  // ---- desktop inbox: deny with a reply
  const denySid = await sessionWithApproval('审批回复 · 拒绝 ' + run)
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } }); await ctx.addInitScript(init, token)
  const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(web + '/#/inbox')
  const card = page.locator(`.cx-decision-panel--inbox`).filter({ hasText: '审批回复 · 拒绝 ' + run })
  await check('inbox approval card shows a reply box', async () => { await card.waitFor({ timeout: 15000 }); await card.locator('.cx-decision-reply-input').waitFor() })
  await check('deny + reply: Claude gets it as the native deny reason; no extra user message', async () => {
    await card.locator('.cx-decision-reply-input').fill('别删这个目录，换成清理 build/')
    await card.getByRole('button', { name: 'Deny' }).click()
    const resolved = await until(async () => (await events(denySid)).find((e) => e.kind === 'app_resolved'))
    if (resolved.message !== '别删这个目录，换成清理 build/') throw new Error(JSON.stringify(resolved))
    const users = (await events(denySid)).filter((e) => e.kind === 'user_message')
    if (users.length !== 1) throw new Error('user messages: ' + users.length)
    return 'app_resolved.message recorded'
  })
  await check('the conversation shows the reply under the resolved approval', async () => {
    await page.goto(web + '/#/chat/' + denySid)
    const row = page.locator('.page-slot[data-active="on"] .cx-approval-reply')
    await row.waitFor({ timeout: 15000 })
    const text = await row.innerText()
    if (!text.includes('你的回复') || !text.includes('换成清理 build/')) throw new Error(text)
  })

  // ---- allow + reply: hub follows up with a user message
  const allowSid = await sessionWithApproval('审批回复 · 允许 ' + run)
  await check('allow + reply: the reply arrives as the next user message of the session', async () => {
    await page.goto(web + '/#/inbox')
    const c = page.locator(`.cx-decision-panel--inbox`).filter({ hasText: '审批回复 · 允许 ' + run }); await c.waitFor({ timeout: 15000 })
    await c.locator('.cx-decision-reply-input').fill('可以，跑完把结果发我')
    await c.getByRole('button', { name: 'Allow' }).click()
    const follow = await until(async () => (await events(allowSid)).filter((e) => e.kind === 'user_message').find((e) => e.input === '可以，跑完把结果发我'))
    const resolved = (await events(allowSid)).find((e) => e.kind === 'app_resolved')
    if (!resolved || resolved.message) throw new Error('allow should not carry a native message: ' + JSON.stringify(resolved))
    return 'user_message seq ' + follow.seq
  })
  await check('no page errors (desktop)', async () => { if (errors.length) throw new Error(errors.join(' | ').slice(0, 300)) })
  await ctx.close()

  // ---- phone: the conversation decision sheet has the same reply box, ≥16px (no iOS zoom), no overflow
  const phoneSid = await sessionWithApproval('审批回复 · 手机 ' + run)
  const pctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' })
  await pctx.addInitScript(init, token)
  const pp = await pctx.newPage()
  await pp.goto(web + '/#/chat/' + phoneSid)
  await check('[phone] the decision sheet offers the reply box and sends it with a deny', async () => {
    const banner = pp.locator('.ph-banner'); await banner.waitFor({ timeout: 15000 }); await banner.click()
    const box = pp.locator('.cx-decision-reply-input').last(); await box.waitFor()
    const size = await box.evaluate((e) => parseFloat(getComputedStyle(e).fontSize))
    if (size < 16) throw new Error('font ' + size)
    const [sw, vw] = await pp.evaluate(() => [document.documentElement.scrollWidth, innerWidth]); if (sw > vw) throw new Error(`overflow ${sw}>${vw}`)
    await box.fill('手机上拒绝：先别动')
    await pp.getByRole('button', { name: 'Deny' }).last().click()
    const resolved = await until(async () => (await events(phoneSid)).find((e) => e.kind === 'app_resolved'))
    if (resolved.message !== '手机上拒绝：先别动') throw new Error(JSON.stringify(resolved))
  })
  await pctx.close()
} finally { await browser.close() }
const failed = results.filter((r) => r.startsWith('FAIL')).length
console.log(`${results.length - failed}/${results.length} PASS`)
if (failed) process.exitCode = 1
