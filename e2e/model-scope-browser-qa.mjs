// Two devices offer the SAME agent id (`codex`); the catalogue request must name its device. Own QA (2026-11-22 codex round).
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
import { TestDevice } from '../server/core/test/helpers.ts'

const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST)('playwright-core')
const root = mkdtempSync(join(tmpdir(), 'aa-model-scope-'))
let pg, core, server, browser
const device = (id, models) => ({
  agents: [{ id: 'codex', kind: 'cli', name: 'Codex', state: 'ready', engine: { runtime: 'codex', model: models[0].id }, capabilities: { fork: 'native', ask: ['fork'], steer: true, queue: { supported: true, durable: false }, withdraw: false, discover: true } }],
  catalog: { agentId: 'codex', models, model: models[0].id, effort: models[0].efforts?.[0]?.id, canSwitch: true, source: 'runtime' },
})
try {
  pg = await startEmbedded({ dir: join(root, 'pg') })
  core = await bootCore(loadConfig({ AA_ADMIN_TOKEN: 'qa-' + randomBytes(12).toString('hex'), AA_DATA_DIR: join(root, 'data'), AA_PORT: '0' }), createRootLogger({ level: 'silent' }), new Db(pg.url, createRootLogger({ level: 'silent' })), { tokenizer: false })
  const corePort = core.app.server.address().port
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff': 'font/woff', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
      const up = request({ hostname: '127.0.0.1', port: corePort, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1:' + corePort } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
      up.on('error', () => res.destroy()); res.on('close', () => up.destroy()); req.pipe(up); return
    }
    try { const p = new URL('../web/dist', import.meta.url).pathname + (url.pathname === '/' ? '/index.html' : url.pathname); res.setHeader('content-type', mime[extname(p)] ?? 'application/octet-stream'); res.end(readFileSync(p)) }
    catch { res.writeHead(404); res.end() }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = 'http://127.0.0.1:' + server.address().port
  const pair = async (name) => {
    const c = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'device' })
    return core.auth.pair({ protocolVersions: ['1.0'], pairingCode: c.pairingCode, device: { id: name, name, platform: 'linux', os: { name: 'linux' }, app: { name: 'qa', version: '0' } }, client: { kind: 'node', version: '0' } }, '127.0.0.1')
  }
  const A = device('a', [{ id: 'gpt-6-luna', name: 'GPT-6-Luna', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' }, { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' }])
  const B = device('b', [{ id: 'other-model', name: 'Other' }])
  const pA = await pair('QA A'), pB = await pair('QA B')
  const devA = new TestDevice({ wsUrl: `ws://127.0.0.1:${corePort}/api/v1/link` }, pA.deviceToken, 'QA A')
  const devB = new TestDevice({ wsUrl: `ws://127.0.0.1:${corePort}/api/v1/link` }, pB.deviceToken, 'QA B')
  devA.agents = A.agents; devA.handlers.set('node.agent.catalog', () => A.catalog)
  devB.agents = B.agents; devB.handlers.set('node.agent.catalog', () => B.catalog)
  devA.handlers.set('node.session.open', (p) => ({ session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: 'you', writes: !!p.writes, ...(p.cwd ? { cwd: p.cwd } : {}) } }))
  devA.handlers.set('node.lease.acquire', (q) => ({ lease: { leaseId: 'l', deviceId: pA.deviceId, cwd: q.cwd, sessionId: q.sessionId, acquiredAt: 1 } }))
  await devA.connect(); await devB.connect()
  const tok = 'qa-' + randomBytes(12).toString('hex')
  // a client token for the browser (pair a web client)
  const cc = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'client', scope: 'write' })
  const client = await core.auth.pair({ protocolVersions: ['1.0'], pairingCode: cc.pairingCode, device: { id: 'web', name: 'web', platform: 'linux', os: { name: 'linux' }, app: { name: 'qa', version: '0' } }, client: { kind: 'web', version: '0' } }, '127.0.0.1')
  const r = await fetch(base + '/api/v1/sessions', { method: 'POST', headers: { authorization: 'Bearer ' + client.deviceToken, 'content-type': 'application/json' }, body: JSON.stringify({ deviceId: pA.deviceId, agentId: 'codex', sessionId: 'ses_scope', cwd: join(root, 'w'), writes: false }) })
  assert.equal(r.status, 201, await r.text())

  browser = await chromium.launch({ executablePath: process.env.AA_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-proxy-server'] })
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: 'en-US' })
  await ctx.addInitScript(({ token }) => { localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token })); localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' })) }, { token: client.deviceToken })
  const page = await ctx.newPage(), errors = [], catalogUrls = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('request', (q) => { if (q.url().includes('/catalog')) catalogUrls.push(q.url()) })
  await page.goto(base + '/#/chat/ses_scope', { waitUntil: 'domcontentloaded' })
  const model = page.locator('select[aria-label="Model"]')
  await model.waitFor({ timeout: 30000 })
  const options = await page.locator('select[aria-label="Model"] option').allTextContents()
  assert.ok(options.some((o) => o.includes('GPT-6-Luna')), 'device A catalogue missing: ' + JSON.stringify(options))
  assert.ok(!options.some((o) => o.includes('Other')), 'device B catalogue leaked: ' + JSON.stringify(options))
  assert.ok(catalogUrls.some((u) => u.includes('deviceId=' + encodeURIComponent(pA.deviceId))), 'catalogue request lost its device: ' + JSON.stringify(catalogUrls))
  assert.deepEqual(errors, [])
  console.log('PASS two devices share an agent id: the picker shows only its own device catalogue')
  console.log('PASS catalogue request carries ?deviceId= (' + catalogUrls.length + ' request)')
  for (const d of [devA, devB]) d.close()
} finally {
  try { await browser?.close() } catch {}
  try { await core?.stop() } catch {}
  try { await pg?.stop() } catch {}
  try { await new Promise((r) => server?.close(r) ?? r()) } catch {}
  rmSync(root, { recursive: true, force: true })
}
