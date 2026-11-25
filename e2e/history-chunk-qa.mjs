// Real Core/embedded PG + production Web dist in isolated Chrome: paged history must load one chunk at a time,
// reveal the prefetched chunk on a top scroll and keep the reading position anchored. Own QA.
import { createRequire } from 'node:module'
import { createServer, request } from 'node:http'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { bootCore } from '../server/core/src/boot.ts'
import { startEmbedded } from '../server/core/src/db/embedded.ts'
import { Db } from '../server/core/src/db/pool.ts'
import { loadConfig } from '../server/core/src/config.ts'
import { createRootLogger } from '../server/core/src/util/logger.ts'
import { TestDevice, ev } from '../server/core/test/helpers.ts'

const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST ?? '/nonexistent/package.json')('playwright-core')
const root = mkdtempSync(join(tmpdir(), 'aa-history-qa-')), started = Date.now(), checks = []
const check = async (name, fn) => { const t = Date.now(); try { await fn(); checks.push({ name, status: 'PASS', ms: Date.now() - t }) } catch (e) { checks.push({ name, status: 'FAIL', ms: Date.now() - t, error: e.message }); throw e } finally { const r = checks.at(-1); if (r.name === name) console.log(r.status, name, '(' + r.ms + 'ms)') } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, label, ms = 15000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error('timeout: ' + label); await sleep(100) } }
let pg, core, server, browser, dev, base
try {
  pg = await startEmbedded({ dir: join(root, 'pg') })
  const token = 'test-' + randomBytes(24).toString('hex'), log = createRootLogger({ level: 'silent' })
  core = await bootCore(loadConfig({ AA_ADMIN_TOKEN: token, AA_DATA_DIR: join(root, 'data'), AA_PORT: '0' }), log, new Db(pg.url, log), { tokenizer: false })
  const corePort = core.app.server.address().port
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
      const up = request({ hostname: '127.0.0.1', port: corePort, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1:' + corePort } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
      up.on('error', () => res.destroy()); res.on('close', () => up.destroy()); req.pipe(up); return
    }
    try { const path = new URL('../web/dist', import.meta.url).pathname + (url.pathname === '/' ? '/index.html' : url.pathname); res.setHeader('content-type', mime[extname(path)] ?? 'application/octet-stream'); res.end(readFileSync(path)) }
    catch { res.writeHead(404); res.end() }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = 'http://127.0.0.1:' + server.address().port
  const code = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'device' })
  const paired = await core.auth.pair({ protocolVersions: ['1.0'], pairingCode: code.pairingCode, device: { id: 'qa-hist', name: 'History QA', platform: 'linux', os: { name: 'linux' }, app: { name: 'qa', version: '0' } }, client: { kind: 'node', version: '0' } }, '127.0.0.1')
  dev = new TestDevice({ wsUrl: `ws://127.0.0.1:${corePort}/api/v1/link` }, paired.deviceToken, 'qa-hist')
  await dev.connect()
  await dev.upsertSession('ses_hist', { title: 'History QA', startedBy: 'you' })
  // 40 real turns (turn_started + answer text + turn_ended). A block must be 5 completed turns, not N events.
  const TURNS = 40
  let srcSeq = 0
  for (let t = 1; t <= TURNS; t++) {
    await dev.append('ses_hist', [
      ev('ses_hist', 'turn_started', ++srcSeq, { turn: t }, 0, 'hist'),
      ev('ses_hist', 'text_delta', ++srcSeq, { messageId: 'ans-' + t, text: 'answer-' + t }, 0, 'hist'),
      ev('ses_hist', 'text_end', ++srcSeq, { id: 'ans-' + t }, 0, 'hist'),
      ev('ses_hist', 'turn_ended', ++srcSeq, { turn: t, outcome: { kind: 'completed' } }, 0, 'hist'),
    ])
  }

  // A second session (no cache entry yet) is used for the slow-network spinner assertion.
  await dev.upsertSession('ses_hist_spin', { title: 'History QA spinner', startedBy: 'you' })
  // Larger turns: the 100-event snapshot only covers the last few turns, so older blocks genuinely need the network.
  for (let t = 1; t <= 40; t++) {
    const bodies = [ev('ses_hist_spin', 'turn_started', ++srcSeq, { turn: t }, 0, 'hist')]
    for (let d = 0; d < 28; d++) bodies.push(ev('ses_hist_spin', 'text_delta', ++srcSeq, { messageId: 'spin-' + t, text: 'x' }, 0, 'hist'))
    bodies.push(ev('ses_hist_spin', 'turn_ended', ++srcSeq, { turn: t, outcome: { kind: 'completed' } }, 0, 'hist'))
    await dev.append('ses_hist_spin', bodies)
  }
  // One long turn started by the Chief: the opening message sits beyond one 100-event snapshot page.
  await dev.upsertSession('ses_hist_open', { title: 'History QA open', startedBy: 'chief' })
  {
    const bodies = [ev('ses_hist_open', 'user_message', ++srcSeq, { input: '请测试一下你的问答工具，问我一个问题。', evidence: 'conversation' }, 0, 'hist')]
    bodies.push(ev('ses_hist_open', 'turn_started', ++srcSeq, { turn: 1 }, 0, 'hist'))
    for (let d = 0; d < 300; d++) bodies.push(ev('ses_hist_open', 'text_delta', ++srcSeq, { messageId: 'open-1', text: 'x' }, 0, 'hist'))
    bodies.push(ev('ses_hist_open', 'turn_ended', ++srcSeq, { turn: 1, outcome: { kind: 'completed' } }, 0, 'hist'))
    await dev.append('ses_hist_open', bodies)
  }

  browser = await chromium.launch({ executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-proxy-server'], env: { PATH: process.env.PATH, HOME: root, TMPDIR: root } })
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, locale: 'en-US' })
  await ctx.addInitScript(({ token }) => { localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token })); localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' })) }, { token })
  const page = await ctx.newPage(), errors = []
  page.on('pageerror', (e) => { errors.push(e.message); console.log('PAGEERROR', e.message) })
  page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text().slice(0, 200)) })
  const rows = () => page.evaluate(() => document.querySelectorAll('.chat-scroll .cx-notice').length)
  const scrollTop = () => page.evaluate(() => document.querySelector('.chat-scroll')?.scrollTop ?? 0)
  const headText = () => page.evaluate(() => (document.querySelector('.chat-scroll')?.innerText || '').slice(0, 300))

  const headerCount = () => page.evaluate(() => document.querySelectorAll('.chat-scroll .cx-turn-header').length)
  const historyCalls = []
  page.on('request', (r) => { if (r.url().includes('/history')) historyCalls.push(r.url()) })

  await check('a cold open renders ONE block: the newest 5 completed turns', async () => {
    await page.goto(base + '/#/chat/ses_hist')
    await page.locator('.chat-scroll').waitFor({ timeout: 15000 })
    await waitFor(async () => (await headerCount()) >= 4, 'first block headers')
    const n = await headerCount()
    assert.ok(n >= 4 && n <= 7, 'expected one 5-turn block, got ' + n + ' headers')
    assert.equal(await page.locator('.cx-history-more').count(), 0, 'there is no manual "load earlier" control')
    const text = await page.locator('.chat-scroll').innerText()
    assert.ok(text.includes('answer-40'))
    assert.ok(!text.includes('answer-1\n'), 'older blocks must not be loaded yet')
  })
  await check('revealing a block adds ~5 more completed turns', async () => {
    const before = await headerCount()
    const callsBefore = historyCalls.length
    await page.evaluate(() => { const s = document.querySelector('.chat-scroll'); if (s) { s.scrollTop = 0; s.dispatchEvent(new Event('scroll', { bubbles: true })) } })
    await waitFor(async () => (await headerCount()) > before, 'block revealed')
    const after = await headerCount()
    const grew = after - before
    assert.ok(grew >= 4 && grew <= 7, 'one block must add about five turns, added ' + grew)
    assert.ok((await page.locator('.chat-scroll').innerText()).includes('answer-39'), 'the adjacent older turns are now visible')
    // The events came from the snapshot/carry already on the device: no history round trip for the first blocks.
    assert.equal(historyCalls.length, callsBefore, 'the first reveal must use locally cached events')
  })
  await check('reopening the session paints the revealed blocks from the local cache (no history refetch)', async () => {
    const cachedHeaders = await headerCount()
    const callsBefore = historyCalls.length
    await page.waitForTimeout(1400)   // let the debounced IndexedDB write land
    await page.reload()
    await page.locator('.chat-scroll').waitFor({ timeout: 15000 })
    await waitFor(async () => (await headerCount()) >= cachedHeaders, 'cache hydrate', 15000)
    assert.ok((await headerCount()) >= cachedHeaders, 'the device cache must restore the revealed blocks')
    assert.equal(historyCalls.length, callsBefore, 'a cached reopen must not fetch history again')
  })
  await check('a fast top scroll before the next block arrives shows the loading spinner', async () => {
    await page.route('**/api/v1/sessions/ses_hist_spin/history*', async (route) => { await sleep(1500); await route.continue().catch(() => undefined) })
    await page.goto(base + '/#/chat/ses_hist_spin')
    await page.locator('.chat-scroll').waitFor({ timeout: 15000 })
    // Auto-fill keeps pulling blocks until the transcript scrolls; each network block is delayed, so the spinner shows.
    await page.locator('.cx-history-loading').waitFor({ timeout: 12000 })
    const label = (await page.locator('.cx-history-loading').innerText()).trim()
    assert.ok(/Loading/i.test(label), 'spinner row text: ' + label)
    await page.unroute('**/api/v1/sessions/ses_hist_spin/history*')
  })
  await check('a Chief-assigned session shows its opening message in the first paint (one long turn, beyond one page)', async () => {
    await page.goto(base + '/#/chat/ses_hist_open')
    await page.locator('.chat-scroll').waitFor({ timeout: 15000 })
    await waitFor(async () => (await page.locator('.chat-scroll').innerText()).includes('请测试一下你的问答工具'), 'opening message loaded', 15000)
    assert.equal(await page.locator('.chat-msg-chief').count(), 1, 'the kickoff is the Chief\'s bubble, not the owner\'s')
    assert.equal(await page.locator('.chat-msg-you').count(), 0)
  })
  console.log('\n' + checks.filter((c) => c.status === 'PASS').length + '/' + checks.length + ' PASS, ' + (Date.now() - started) + 'ms')
  if (checks.some((c) => c.status === 'FAIL')) process.exitCode = 1
} catch (e) {
  console.error('QA ABORTED:', e?.stack ?? e)
  process.exitCode = 1
} finally {
  try { await browser?.close() } catch {}
  try { dev?.close() } catch {}
  try { await core?.stop() } catch {}
  try { await pg?.stop() } catch {}
  try { await new Promise((r) => server?.close(r) ?? r()) } catch {}
  try { rmSync(root, { recursive: true, force: true }) } catch {}
}
