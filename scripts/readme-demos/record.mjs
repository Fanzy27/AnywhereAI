// Records the README demo clips from the web client's built-in demo data (no hub, no personal data).
// 1. cd web && npm run dev -- --port 5180      (demo server)
// 2. node scripts/readme-demos/record.mjs <hero|sources> <en|zh>   [CHROME=/path/to/chrome]
// 3. encode the frames (ffmpeg with libwebp_anim + libx264):
//    ffmpeg -f concat -safe 0 -i <frames>/list.txt -vf "fps=15,scale=1600:-2:flags=lanczos" -loop 0 -c:v libwebp_anim -q:v 75 -preset drawing docs/assets/readme/demos/hero-loop-en.webp
//    ffmpeg -f concat -safe 0 -i <frames>/list.txt -vf "fps=30,scale=1920:-2,format=yuv420p" -c:v libx264 -crf 20 -movflags +faststart docs/assets/readme/videos/hero-loop-en.mp4
// Captions and the orange cursor dot are a recording overlay, not app UI.
import { chromium } from 'playwright-core'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const [clip, lang] = process.argv.slice(2)
if (!['hero', 'sources'].includes(clip) || !['en', 'zh'].includes(lang)) { console.error('usage: record.mjs <hero|sources> <en|zh>'); process.exit(2) }
const exe = process.env.CHROME || undefined
const dir = path.join(os.tmpdir(), 'aa-readme-frames', `${clip}-${lang}`); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true })
const L = (en, zh) => lang === 'zh' ? zh : en
const b = await chromium.launch(exe ? { executablePath: exe } : {})
const p = await b.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
await p.addInitScript((lang) => { localStorage.setItem('aa.lang', lang); localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang, theme: 'light' })) }, lang)
const base = (process.env.AA_DEMO_URL ?? 'http://127.0.0.1:5180') + '/?aa-demo'
await p.goto(base + '#/today'); await p.waitForTimeout(2500)
// warm every page so navigation during the take is instant
for (const r of ['inbox', 'calendar', 'chat/se_chief', 'docs/projects/paper-a/log', 'today']) { await p.evaluate(h => location.hash = h, '#/' + r); await p.waitForTimeout(900) }

// recording overlay: cursor + caption bar (annotation only, not app UI)
await p.evaluate(() => {
  const c = document.createElement('div'); c.id = 'rec-cursor'
  c.style.cssText = 'position:fixed;left:720px;top:470px;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:rgba(217,119,87,.28);border:2px solid #d97757;z-index:2147483647;pointer-events:none;transition:left .55s cubic-bezier(.4,0,.2,1),top .55s cubic-bezier(.4,0,.2,1),transform .15s'
  const cap = document.createElement('div'); cap.id = 'rec-cap'
  cap.style.cssText = 'position:fixed;left:50%;bottom:26px;transform:translateX(-50%);padding:10px 22px;border-radius:999px;background:rgba(23,23,23,.86);color:#fff;font:600 17px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;z-index:2147483647;pointer-events:none;opacity:0;transition:opacity .3s;white-space:nowrap'
  document.documentElement.append(c, cap)
})
const caption = (t) => p.evaluate(t => { const c = document.getElementById('rec-cap'); c.style.opacity = t ? '1' : '0'; if (t) c.textContent = t }, t)
const point = async (sel) => {
  const box = await p.locator(sel).first().boundingBox(); if (!box) throw new Error('no box ' + sel)
  await p.evaluate(([x, y]) => { const c = document.getElementById('rec-cursor'); c.style.left = x + 'px'; c.style.top = y + 'px' }, [box.x + box.width / 2, box.y + box.height / 2])
  await p.waitForTimeout(650)
}
const click = async (sel) => {
  await point(sel)
  await p.evaluate(() => document.getElementById('rec-cursor').style.transform = 'scale(.7)'); await p.waitForTimeout(120)
  await p.locator(sel).first().click()
  await p.evaluate(() => document.getElementById('rec-cursor').style.transform = ''); await p.waitForTimeout(150)
}
const go = (h) => p.evaluate(h => location.hash = h, h)
const wait = (ms) => p.waitForTimeout(ms)

// screencast capture with timestamps
const cdp = await p.context().newCDPSession(p)
const frames = []; let n = 0
cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
  const f = `${dir}/${String(n++).padStart(5, '0')}.jpg`; fs.writeFileSync(f, Buffer.from(data, 'base64')); frames.push([f, metadata.timestamp])
  await cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
})
// a 1px ticker keeps frames flowing during static holds
await p.evaluate(() => { const t = document.createElement('div'); t.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;z-index:2147483647;pointer-events:none'; document.documentElement.append(t); let k = 0; setInterval(() => t.style.opacity = (k ^= 1) ? '0.01' : '0.02', 40) })
await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 1 })
await wait(300)

const dentist = L('Dentist', '牙医')
if (clip === 'sources') {
  await go('#/inbox'); await caption(L('Messages from chats, email and SMS arrive as Inbox cards', '群聊、邮件和短信里的事，变成收件箱卡片')); await wait(2200)
  await point(`.inbox-qrow:has-text("${L('Prepare Thursday sync materials', '准备周四 rebuttal 对齐材料')}")`); await wait(300)
  await point(`.inbox-qrow:has-text("${L('Two Thursday 14:00 plans overlap', '周四 14:00 的两个安排冲突')}")`); await wait(300)
  await point(`.inbox-qrow:has-text("${L('Which project does this belong to', '这条信息放到哪个项目')}")`); await wait(300)
  await click(`.inbox-qrow:has-text("${dentist}")`); await wait(500)
  await caption(L('Each card quotes its source and says what it will change', '每张卡片引用原文，并写明会改动什么')); await click('.pc-toggle'); await wait(2600)
  await caption(L('Approve: it goes onto your calendar, with Undo', '批准后写进日历，随时可撤销')); await click('main button.btn-primary:visible'); await wait(1800)
  await go('#/calendar'); await wait(500); await point(`.calendar-ev:has-text("${dentist}")`); await wait(1800)
  await caption(L('Conflicts are flagged before they reach you', '时间冲突会提前标出来')); await point('.calendar-ev.is-conflict'); await wait(2300)
} else {
  await go('#/today'); await caption(L('Your day, in one calm view', '一屏看清你的一天')); await wait(2000)
  await go('#/inbox'); await wait(400); await caption(L('1 · A text from the clinic becomes an Inbox card', '1 · 诊所的短信变成收件箱卡片')); await click(`.inbox-qrow:has-text("${dentist}")`); await wait(1500)
  await caption(L('2 · Approve it — the visit lands on your calendar', '2 · 批准，复诊写进日历')); await click('main button.btn-primary:visible'); await wait(900)
  await go('#/calendar'); await wait(400); await point(`.calendar-ev:has-text("${dentist}")`); await wait(1300)
  await go('#/chat/se_chief'); await wait(400); await caption(L('3 · Chief hands the experiment to Claude Code on your Mac', '3 · 总管把实验交给 Mac 上的 Claude Code')); await point('.chat-line-btn'); await wait(2200)
  await click('.chat-session-row:has-text("' + L('Cross experiment', '交叉实验') + '")'); await wait(600)
  await caption(L('4 · You approve the GPU run, from anywhere', '4 · 你随时随地批准这次 GPU 任务')); await point('main button.btn-primary:visible'); await wait(900); await click('main button.btn-primary:visible'); await wait(1800)
  await go('#/docs/projects/paper-a/log'); await wait(400); await caption(L('5 · Results are written back to your Markdown docs', '5 · 结果写回你的 Markdown 文档')); await wait(2600)
}
await caption(''); await wait(500)
await cdp.send('Page.stopScreencast'); await wait(300)
// concat list with real frame durations
const lines = []
for (let i = 0; i < frames.length; i++) { const d = i + 1 < frames.length ? frames[i + 1][1] - frames[i][1] : 0.04; lines.push(`file '${frames[i][0]}'`, `duration ${Math.max(0.001, d).toFixed(4)}`) }
lines.push(`file '${frames.at(-1)[0]}'`)
fs.writeFileSync(`${dir}/list.txt`, lines.join('\n'))
console.log(clip, lang, frames.length, 'frames', (frames.at(-1)[1] - frames[0][1]).toFixed(1) + 's ->', dir + '/list.txt')
await b.close()
