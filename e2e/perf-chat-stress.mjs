/**
 * Real Headless Chromium Browser E2E Stress Benchmark for AnywhereAI Chat:
 *  - Isolated to `/tmp/aa-qa-perf/web` and ports 19876-19878 (`AA_CONNECTORS_AUTOSTART=false`, `AA_EXTRACT_ENABLED=false`).
 *  - Real `startEmbedded` PG16 + `bootCore` + `TestDevice` WS + real SSE + production `web/dist` + Headless Google Chrome.
 *  - Measures:
 *    1) Ultra-long virtualized transcript (>240 groups, 50 historical subagents + 70 tools): DOM node cap & virtualizer engagement
 *    2) Dense streaming + 10 concurrent active subagents: rAF frame times (P50/P95/max), Long Tasks (>50ms), DOM cap & tail pinning
 *    3) Scroll stability & autoscroll yield when user wheels up during dense streaming + 10 concurrent subagents + Jump to latest
 *    4) Hot-switch latency (P50/P95/max ms) across heavy sessions + 57-session LRU eviction soak (> STORE_LRU=48)
 *    5) CDP JSHeapUsedSize, DOM Nodes, and JSEventListeners before vs after soak (post-GC)
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer, request as httpRequest } from 'node:http'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { bootCore } from '../server/core/src/boot.ts'
import { startEmbedded } from '../server/core/src/db/embedded.ts'
import { Db } from '../server/core/src/db/pool.ts'
import { loadConfig } from '../server/core/src/config.ts'
import { createRootLogger } from '../server/core/src/util/logger.ts'
import { TestDevice } from '../server/core/test/helpers.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLATFORM_DIR = resolve(HERE, '..')
const WEB_DIST = join(PLATFORM_DIR, 'web', 'dist')

const SCRATCH_BASE = '/tmp/aa-qa-perf/web'
mkdirSync(SCRATCH_BASE, { recursive: true })
const runId = `run-${Date.now()}-${process.pid}`
const root = join(SCRATCH_BASE, runId)
mkdirSync(root, { recursive: true })

// Isolated ports strictly within 19875-19899
const PG_PORT = 19878
const CORE_PORT = 19876
const WEB_PORT = 19877

function resolvePlaywright() {
  const candidates = [
    process.env.AA_BROWSER_TOOLS_MANIFEST,
    join(PLATFORM_DIR, 'package.json'),
    join(PLATFORM_DIR, 'node_modules', 'playwright-core', 'package.json'),
  ].filter(Boolean)
  for (const manifest of candidates) {
    if (!existsSync(manifest)) continue
    try {
      const req = createRequire(manifest)
      return req('playwright-core')
    } catch { /* try next */ }
  }
  throw new Error(`playwright-core not found in: ${candidates.join(', ')}`)
}

function resolveChrome(pw) {
  const candidates = [
    process.env.AA_CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    (() => { try { return pw.chromium.executablePath() } catch { return undefined } })(),
  ].filter(Boolean)
  for (const bin of candidates) {
    if (existsSync(bin)) return bin
  }
  throw new Error(`No Chrome/Chromium binary found (checked: ${candidates.join(', ')})`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const pct = (arr, q) => {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]
}
const r1 = (n) => Math.round(n * 10) / 10

let pg, core, server, browser, dev
const report = {
  startedAt: new Date().toISOString(),
  ports: { pg: PG_PORT, core: CORE_PORT, web: WEB_PORT },
  checks: [],
  metrics: {},
  pageErrors: [],
}

const check = async (name, fn) => {
  const t0 = Date.now()
  try {
    const data = await fn()
    const ms = Date.now() - t0
    report.checks.push({ name, status: 'PASS', ms, ...(data ? { data } : {}) })
    console.log(`PASS ${name} (${ms}ms)`)
    return data
  } catch (err) {
    const ms = Date.now() - t0
    report.checks.push({ name, status: 'FAIL', ms, error: err?.message ?? String(err) })
    console.error(`FAIL ${name} (${ms}ms): ${err?.message ?? String(err)}`)
    process.exitCode = 1
    return null
  }
}

try {
  assert.ok(existsSync(join(WEB_DIST, 'index.html')), `web/dist missing at ${WEB_DIST}; run web build first`)
  const pw = resolvePlaywright()
  const chromeBin = resolveChrome(pw)
  report.chromeBin = chromeBin

  pg = await startEmbedded({ dir: join(root, 'pg'), port: PG_PORT })
  const token = 'perf-' + randomBytes(24).toString('hex')
  const log = createRootLogger({ level: 'silent' })
  core = await bootCore(
    loadConfig({
      AA_ADMIN_TOKEN: token,
      AA_DATA_DIR: join(root, 'data'),
      AA_HOST: '127.0.0.1',
      AA_PORT: String(CORE_PORT),
      AA_CONNECTORS_AUTOSTART: 'false',
      AA_EXTRACT_ENABLED: 'false',
    }),
    log,
    new Db(pg.url, log),
    { tokenizer: false },
  )

  const mime = {
    '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
  }
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
      const up = httpRequest(
        { hostname: '127.0.0.1', port: CORE_PORT, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${CORE_PORT}` } },
        (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) },
      )
      up.on('error', () => res.destroy())
      res.on('close', () => up.destroy())
      req.pipe(up)
      return
    }
    try {
      const p = join(WEB_DIST, url.pathname === '/' ? 'index.html' : url.pathname)
      res.setHeader('content-type', mime[extname(p)] ?? 'application/octet-stream')
      res.end(readFileSync(p))
    } catch {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((r) => server.listen(WEB_PORT, '127.0.0.1', r))
  const base = `http://127.0.0.1:${WEB_PORT}`

  const code = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'device' })
  const paired = await core.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: 'perf-mac', name: 'Perf Stress Device', platform: 'linux', os: { name: 'linux' }, app: { name: 'perf', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  dev = new TestDevice({ wsUrl: `ws://127.0.0.1:${CORE_PORT}/api/v1/link` }, paired.deviceToken, 'perf-mac')
  dev.agents = [
    {
      id: 'local-claude',
      kind: 'cli',
      name: 'Claude Stress',
      state: 'ready',
      engine: { runtime: 'claude', model: 'claude-sonnet-4' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: false, discover: false },
    },
  ]
  dev.handlers.set('node.session.list', () => ({ sessions: [] }))
  dev.handlers.set('node.workspace.list', () => ({ defaultCwd: join(root, 'ws'), permissionMode: 'write', recentProjects: [join(root, 'ws')] }))
  await dev.connect()

  let srcSeq = 0
  const mkBatch = (sid, items, startAt = Date.now()) =>
    items.map((item, idx) => ({
      ...item,
      sessionId: sid,
      agentPath: item.agentPath ?? [],
      receivedAt: item.receivedAt ?? (startAt + idx * 5),
      source: { streamId: 'perf-stress', seq: ++srcSeq },
    }))

  const appendChunked = async (sid, items, startAt) => {
    const full = mkBatch(sid, items, startAt)
    for (let i = 0; i < full.length; i += 200) {
      await dev.append(sid, full.slice(i, i + 200))
    }
  }

  // 1) Heavy virtualized session `ses_virtual`: mega turn producing >240 renderGroups with 50 historical subagents + 70 tools + 120 assistant steps
  await dev.upsertSession('ses_virtual', { agentId: 'local-claude', title: 'Mega Virtualized Session', startedBy: 'you' })
  {
    const baseAt = Date.now() - 300_000
    const evs = [
      { kind: 'user_message', input: 'Run full codebase audit across 120 modules with 50 subagents', evidence: 'conversation' },
      { kind: 'turn_started', turn: 1 },
    ]
    for (let i = 1; i <= 120; i++) {
      const cid = `v_tool_${i}`
      if (i <= 50) {
        evs.push({ kind: 'task_started', taskId: `v_task_${i}`, taskType: 'agent', toolCallId: cid, description: `Audit worker ${i}`, model: 'claude-sonnet-4' })
        evs.push({ kind: 'tool_call_started', callId: cid, tool: 'Agent', toolKind: 'other', input: JSON.stringify({ description: `Audit worker ${i}` }) })
        evs.push({ kind: 'tool_call_started', callId: `vc_${i}`, tool: 'Read', toolKind: 'read', title: `src/mod_${i}.ts`, input: JSON.stringify({ file_path: `src/mod_${i}.ts` }), agentPath: [cid] })
        evs.push({ kind: 'tool_call_ended', callId: `vc_${i}`, result: 'ok', content: [{ type: 'text', text: `export const m${i} = ${i}\n` }], agentPath: [cid] })
        evs.push({ kind: 'text_delta', messageId: `vm_${i}`, text: `Worker ${i} checked module ${i}.`, agentPath: [cid] })
        evs.push({ kind: 'tool_call_ended', callId: cid, result: 'ok', content: [{ type: 'text', text: 'done' }] })
        evs.push({ kind: 'task_ended', taskId: `v_task_${i}`, status: 'completed', summary: `Worker ${i} ok` })
      } else {
        evs.push({
          kind: 'tool_call_started',
          callId: cid,
          tool: i % 3 === 0 ? 'Edit' : 'Read',
          toolKind: i % 3 === 0 ? 'edit' : 'read',
          title: `src/mod_${i}.ts`,
          input: i % 3 === 0
            ? JSON.stringify({ file_path: `src/mod_${i}.ts`, old_string: `v=${i - 1}`, new_string: `v=${i}` })
            : JSON.stringify({ file_path: `src/mod_${i}.ts` }),
        })
        evs.push({ kind: 'tool_call_ended', callId: cid, result: 'ok', content: [{ type: 'text', text: `module ${i} content` }] })
      }
      // Alternating assistant message breaks ProcessGroup into distinct RenderGroups (120 proc + 120 assistant = 240+ groups!)
      evs.push({
        kind: 'text_delta',
        messageId: `v_note_${i}`,
        text: `Step ${i}: inspected \`src/mod_${i}.ts\` — status OK. Reference [[docs/mod-${i}|Module ${i}]].`,
      })
    }
    evs.push({ kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } })
    await appendChunked('ses_virtual', evs, baseAt)
  }

  // 2) Secondary heavy sessions for hot-switch & LRU eviction heap soak (56 sessions > STORE_LRU=48!)
  const switchIds = []
  const SWITCH_SESSION_COUNT = 56
  for (let s = 1; s <= SWITCH_SESSION_COUNT; s++) {
    const sid = `ses_sw_${s}`
    switchIds.push(sid)
    await dev.upsertSession(sid, { agentId: 'local-claude', title: `Switch Stress #${s}`, startedBy: 'you' })
    const evs = []
    for (let t = 1; t <= 4; t++) {
      evs.push({ kind: 'user_message', input: `Session ${s} Turn ${t}: analyze subsystem ${t}`, evidence: 'conversation' })
      evs.push({ kind: 'turn_started', turn: t })
      evs.push({ kind: 'tool_call_started', callId: `sw_${s}_${t}`, tool: 'Read', toolKind: 'read', title: `src/s${s}_t${t}.ts`, input: JSON.stringify({ file_path: `src/s${s}_t${t}.ts` }) })
      evs.push({ kind: 'tool_call_ended', callId: `sw_${s}_${t}`, result: 'ok', content: [{ type: 'text', text: `line ${s}-${t}\n`.repeat(120) }] })
      evs.push({
        kind: 'text_delta',
        messageId: `swm_${s}_${t}`,
        text: `### Session ${s} Turn ${t}\n\nSummary for subsystem ${t} with code:\n\n\`\`\`ts\nexport const s${s}t${t} = ${s * 10 + t}\n\`\`\`\n\n` + `Detailed log line ${s}-${t}. `.repeat(40),
      })
      evs.push({ kind: 'turn_ended', turn: t, outcome: { kind: 'completed' } })
    }
    await appendChunked(sid, evs, Date.now() - (300_000 - s * 1_000))
  }

  // Launch isolated Headless Chrome with precise memory info & GC exposure
  browser = await pw.chromium.launch({
    executablePath: chromeBin,
    headless: true,
    args: ['--no-proxy-server', '--enable-precise-memory-info', '--js-flags=--expose-gc'],
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
  })
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: 'en-US' })
  await ctx.addInitScript(({ token }) => {
    localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token }))
    localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' }))
    // Install LongTask observer right from page start
    window.__aaPerf = { longTasks: [], rafFrames: [], rafActive: false }
    try {
      const obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__aaPerf.longTasks.push({ start: e.startTime, duration: e.duration })
        }
      })
      obs.observe({ entryTypes: ['longtask'] })
    } catch { /* unsupported */ }
  }, { token })

  const page = await ctx.newPage()
  page.on('pageerror', (e) => report.pageErrors.push(e.message))
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Performance.enable')

  const getCdpStats = async () => {
    await cdp.send('HeapProfiler.collectGarbage').catch(() => {})
    await sleep(60)
    const { metrics } = await cdp.send('Performance.getMetrics')
    const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]))
    const dom = await page.evaluate(() => ({
      totalDomNodes: document.querySelectorAll('*').length,
      chatScrollDomNodes: document.querySelector('.chat-scroll')?.querySelectorAll('*').length ?? 0,
      virtualRows: document.querySelectorAll('.chat-scroll .cx-vrow').length,
      isVirtual: Boolean(document.querySelector('.chat-msgs.is-virtual')),
      usedJSHeapMB: performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100 : null,
    }))
    return {
      jsHeapUsedMB: Math.round(((map.JSHeapUsedSize ?? 0) / 1048576) * 100) / 100,
      cdpNodes: map.Nodes ?? 0,
      cdpListeners: map.JSEventListeners ?? 0,
      ...dom,
    }
  }

  // CHECK 1: Open ultra-long virtualized session (>240 groups) and verify virtualizer + DOM node cap
  const virtStats = await check('ultra-long session engages virtualization and caps DOM rows/nodes', async () => {
    await page.goto(`${base}/#/chat/ses_virtual`)
    await page.locator('.chat-scroll').waitFor({ timeout: 20_000 })
    await page.getByText('Step 120:', { exact: false }).waitFor({ timeout: 20_000 })
    await sleep(300)
    const stats = await getCdpStats()
    console.log('  [virtual]', JSON.stringify(stats))
    assert.equal(stats.isVirtual, true, 'transcript with >160 groups MUST engage virtualization (.chat-msgs.is-virtual)')
    assert.ok(stats.virtualRows > 0 && stats.virtualRows <= 60, `virtualized row count must be capped <= 60 (got ${stats.virtualRows})`)
    assert.ok(stats.chatScrollDomNodes < 2_500, `virtualized chat-scroll DOM nodes must stay < 2,500 (got ${stats.chatScrollDomNodes})`)
    return stats
  })
  report.metrics.virtualized = virtStats

  // Helper to start/stop rAF & LongTask window capture
  const startWindowPerf = () => page.evaluate(() => {
    window.__aaPerf.longTasks = []
    window.__aaPerf.rafFrames = []
    window.__aaPerf.rafActive = true
    const tick = (t) => {
      if (!window.__aaPerf.rafActive) return
      window.__aaPerf.rafFrames.push(t)
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  const stopWindowPerf = () => page.evaluate(() => {
    window.__aaPerf.rafActive = false
    const f = window.__aaPerf.rafFrames
    const deltas = []
    for (let i = 1; i < f.length; i++) deltas.push(f[i] - f[i - 1])
    deltas.sort((a, b) => a - b)
    const pctLocal = (q) => deltas.length ? deltas[Math.min(deltas.length - 1, Math.ceil(q * deltas.length) - 1)] : 0
    const lts = window.__aaPerf.longTasks
    return {
      frames: deltas.length,
      p50FrameMs: Math.round(pctLocal(0.5) * 10) / 10,
      p95FrameMs: Math.round(pctLocal(0.95) * 10) / 10,
      maxFrameMs: deltas.length ? Math.round(Math.max(...deltas) * 10) / 10 : 0,
      jankFramesOver50ms: deltas.filter((d) => d > 50).length,
      longTaskCount: lts.length,
      maxLongTaskMs: lts.length ? Math.round(Math.max(...lts.map((x) => x.duration)) * 10) / 10 : 0,
      totalLongTaskMs: Math.round(lts.reduce((s, x) => s + x.duration, 0) * 10) / 10,
      chatScrollDomNodes: document.querySelector('.chat-scroll')?.querySelectorAll('*').length ?? 0,
      virtualRows: document.querySelectorAll('.chat-scroll .cx-vrow').length,
    }
  })

  // CHECK 2: Dense streaming + 10 concurrent active subagents (following tail)
  const SUBAGENT_COUNT = 10
  const streamFollowStats = await check('dense streaming + 10 concurrent subagents stays responsive while following tail', async () => {
    const startAt = Date.now()
    const setupEvs = [
      { kind: 'user_message', input: 'Stress test: run 10 concurrent subagents while streaming dense markdown report', evidence: 'conversation' },
      { kind: 'turn_started', turn: 2 },
    ]
    for (let s = 1; s <= SUBAGENT_COUNT; s++) {
      const cid = `live_sub_${s}`
      setupEvs.push({ kind: 'task_started', taskId: `lt_${s}`, taskType: 'agent', toolCallId: cid, description: `Parallel Worker ${s}`, model: 'claude-sonnet-4' })
      setupEvs.push({ kind: 'tool_call_started', callId: cid, tool: 'Agent', toolKind: 'other', input: JSON.stringify({ description: `Parallel Worker ${s}` }) })
    }
    await dev.append('ses_virtual', mkBatch('ses_virtual', setupEvs, startAt))
    await sleep(150)

    await startWindowPerf()
    // Emit 100 rapid bursts (each burst = 1 root markdown delta + 2-3 subagent events = ~250 live events over ~1.4s!)
    for (let step = 0; step < 100; step++) {
      const subIdx = (step % SUBAGENT_COUNT) + 1
      const subId = `live_sub_${subIdx}`
      const batch = [
        {
          kind: 'text_delta',
          messageId: 'live_report_1',
          text: step % 10 === 0
            ? `\n\n### Live Section ${step}\n\n\`\`\`ts\nexport const batch_${step} = ${step};\n\`\`\`\n\n| K | V |\n| --- | --- |\n| B | ${step} |\n\n`
            : `Streaming token ${step} with [[docs/perf|Perf Guide]] and https://example.com/p/${step}详情。 `,
        },
        {
          kind: 'text_delta',
          messageId: `sub_live_msg_${subIdx}`,
          text: `Worker ${subIdx} delta ${step}. `,
          agentPath: [subId],
        },
      ]
      if (step % 4 === 0) {
        const tcId = `sub_tc_${subIdx}_${step}`
        batch.push({
          kind: 'tool_call_started',
          callId: tcId,
          tool: 'Grep',
          toolKind: 'search',
          title: `pattern_${step}`,
          input: JSON.stringify({ pattern: `p_${step}` }),
          agentPath: [subId],
        })
      }
      await dev.append('ses_virtual', mkBatch('ses_virtual', batch, Date.now()))
      await sleep(12)
    }
    await sleep(150)
    const perf = await stopWindowPerf()
    const distAtEnd = await page.evaluate(() => {
      const sc = document.querySelector('.chat-scroll')
      return sc ? Math.max(0, sc.scrollHeight - sc.clientHeight - sc.scrollTop) : 999
    })
    console.log('  [stream-follow]', JSON.stringify({ ...perf, distAtEnd }))
    assert.ok(perf.frames >= 30, `expected >= 30 animation frames sampled, got ${perf.frames}`)
    assert.ok(perf.virtualRows <= 70, `virtual rows stayed capped <= 70 (got ${perf.virtualRows})`)
    assert.ok(perf.p95FrameMs < 80, `streaming P95 frame interval must stay < 80ms (got ${perf.p95FrameMs}ms)`)
    assert.ok(distAtEnd <= 80, `following tail must stay pinned to bottom during 10-subagent burst (distAtEnd=${distAtEnd}px)`)
    return { ...perf, distAtEnd }
  })
  report.metrics.streamFollow = streamFollowStats

  // CHECK 3: User scrolls UP while dense streaming + 10 subagents continue -> autoscroll MUST yield & anchor MUST stay stable!
  const streamDetachedStats = await check('scrolling up yields autoscroll and preserves reading position during dense streaming + 10 subagents', async () => {
    // Move pointer over `.chat-scroll` and wheel UP past the expanded active 10-subagent turn into historical turns
    const box = await page.locator('.chat-scroll').boundingBox()
    assert.ok(box, '.chat-scroll bounding box exists')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    for (let w = 0; w < 5; w++) {
      await page.mouse.wheel(0, -900)
      await sleep(100)
    }
    await sleep(150)

    const beforeScroll = await page.evaluate(() => {
      const sc = document.querySelector('.chat-scroll')
      const dist = sc ? Math.max(0, sc.scrollHeight - sc.clientHeight - sc.scrollTop) : 0
      const jumpVisible = Boolean(document.querySelector('.cx-jump[data-shown="true"]'))
      // Pick first visible text row inside scroller
      const scRect = sc.getBoundingClientRect()
      const rows = [...sc.querySelectorAll('[data-orca-key]')]
      const vis = rows.find((el) => {
        const r = el.getBoundingClientRect()
        return r.height > 0 && r.top >= scRect.top - 10 && r.top < scRect.bottom - 20
      })
      return {
        scrollTop: sc.scrollTop,
        distFromBottom: dist,
        jumpVisible,
        anchorKey: vis?.getAttribute('data-orca-key') ?? null,
        anchorTop: vis ? Math.round(vis.getBoundingClientRect().top - scRect.top) : null,
      }
    })
    assert.ok(beforeScroll.distFromBottom > 2500, `expected reader scrolled above active turn (>2500px from bottom), got ${beforeScroll.distFromBottom}px`)
    assert.equal(beforeScroll.jumpVisible, true, 'Jump to latest pill must appear once user scrolls up')

    await startWindowPerf()
    // Blast 100 more dense streaming bursts across root + all 10 active subagents while user stays scrolled up!
    for (let step = 100; step < 200; step++) {
      const subIdx = (step % SUBAGENT_COUNT) + 1
      const subId = `live_sub_${subIdx}`
      await dev.append('ses_virtual', mkBatch('ses_virtual', [
        {
          kind: 'text_delta',
          messageId: 'live_report_1',
          text: step % 8 === 0
            ? `\n\nDetached streaming paragraph ${step}: verifying zero fight-back and zero scroll jank.\n\n`
            : `Detached delta ${step} from root. `,
        },
        {
          kind: 'text_delta',
          messageId: `sub_live_msg_${subIdx}`,
          text: `Worker ${subIdx} detached chunk ${step}. `,
          agentPath: [subId],
        },
      ], Date.now()))
      await sleep(12)
    }

    // Complete all 10 subagents + turn
    const closeEvs = []
    for (let s = 1; s <= SUBAGENT_COUNT; s++) {
      closeEvs.push({ kind: 'tool_call_ended', callId: `live_sub_${s}`, result: 'ok', content: [{ type: 'text', text: `done ${s}` }] })
      closeEvs.push({ kind: 'task_ended', taskId: `lt_${s}`, status: 'completed', summary: `Worker ${s} complete` })
    }
    closeEvs.push({ kind: 'turn_ended', turn: 2, outcome: { kind: 'completed' } })
    await dev.append('ses_virtual', mkBatch('ses_virtual', closeEvs, Date.now()))
    await sleep(250)

    const perf = await stopWindowPerf()
    const afterScroll = await page.evaluate((anchorKey) => {
      const sc = document.querySelector('.chat-scroll')
      const scRect = sc.getBoundingClientRect()
      const dist = Math.max(0, sc.scrollHeight - sc.clientHeight - sc.scrollTop)
      const jumpVisible = Boolean(document.querySelector('.cx-jump[data-shown="true"]'))
      const el = anchorKey ? sc.querySelector(`[data-orca-key="${CSS.escape(anchorKey)}"]`) : null
      return {
        scrollTop: sc.scrollTop,
        distFromBottom: dist,
        jumpVisible,
        anchorTop: el ? Math.round(el.getBoundingClientRect().top - scRect.top) : null,
      }
    }, beforeScroll.anchorKey)

    const scrollTopDrift = Math.abs(afterScroll.scrollTop - beforeScroll.scrollTop)
    const anchorDrift = beforeScroll.anchorTop !== null && afterScroll.anchorTop !== null
      ? Math.abs(afterScroll.anchorTop - beforeScroll.anchorTop)
      : null
    console.log('  [stream-detached]', JSON.stringify({ ...perf, scrollTopDrift, anchorDrift, distBefore: beforeScroll.distFromBottom, distAfter: afterScroll.distFromBottom }))

    assert.equal(afterScroll.jumpVisible, true, 'Jump to latest pill must remain visible (no autoscroll fight-back)')
    assert.ok(afterScroll.distFromBottom > 200, `reader must stay detached from bottom (got ${afterScroll.distFromBottom}px)`)
    assert.ok(scrollTopDrift < 30, `scrollTop must not drift while streaming below viewport (drifted ${scrollTopDrift}px)`)
    if (anchorDrift !== null) {
      assert.ok(anchorDrift <= 12, `visible anchor row must stay locked (drifted ${anchorDrift}px)`)
    }
    assert.ok(perf.p95FrameMs < 80, `detached streaming P95 frame interval must stay < 80ms (got ${perf.p95FrameMs}ms)`)

    // Click Jump to latest -> verify returns cleanly to bottom and hides the pill
    await page.locator('.cx-jump[data-shown="true"]').click()
    await sleep(400)
    const afterJump = await page.evaluate(() => {
      const sc = document.querySelector('.chat-scroll')
      return {
        dist: sc ? Math.max(0, sc.scrollHeight - sc.clientHeight - sc.scrollTop) : 999,
        jumpVisible: Boolean(document.querySelector('.cx-jump[data-shown="true"]')),
      }
    })
    assert.ok(afterJump.dist <= 60, `Jump to latest must return to bottom (dist=${afterJump.dist}px)`)
    assert.equal(afterJump.jumpVisible, false, 'Jump to latest pill must hide once returned to bottom')

    return { ...perf, scrollTopDrift, anchorDrift, distAfterJump: afterJump.dist }
  })
  report.metrics.streamDetached = streamDetachedStats

  // CHECK 4: Session Hot-Switch Latency & CDP JS Heap Growth across 57 sessions (> STORE_LRU=48) + 30 warm hot-switches
  const soakStats = await check('57-session LRU churn + 30 warm hot-switches stay fast with bounded JS heap & DOM nodes', async () => {
    const hotSet = ['ses_virtual', ...switchIds.slice(0, 9)]
    // 1) Warm the hot set first & measure warm hot-switch latency (3 rounds × 10 = 30 switches)
    for (const sid of hotSet) {
      await page.evaluate((id) => { location.hash = '#/chat/' + id }, sid)
      await page.locator('.chat-scroll').waitFor({ timeout: 15_000 })
      await sleep(80)
    }
    const heapBefore = await getCdpStats()
    const switchLatencies = []
    for (let round = 0; round < 3; round++) {
      for (const sid of hotSet) {
        const expectedNeedle = sid === 'ses_virtual' ? 'Detached streaming paragraph' : `Session ${sid.replace('ses_sw_', '')} Turn 4`
        const ms = await page.evaluate(({ id, needle }) => {
          const t0 = performance.now()
          location.hash = '#/chat/' + id
          return new Promise((resolve) => {
            let frames = 0
            const tick = () => {
              const sc = document.querySelector('.chat-scroll')
              if (sc && (sc.textContent ?? '').includes(needle)) {
                resolve(performance.now() - t0)
                return
              }
              if (++frames > 240) { resolve(-1); return }
              requestAnimationFrame(tick)
            }
            requestAnimationFrame(tick)
          })
        }, { id: sid, needle: expectedNeedle })
        assert.ok(ms > 0, `hot-switch to ${sid} timed out waiting for "${expectedNeedle}"`)
        switchLatencies.push(r1(ms))
      }
    }

    // 2) Churn through ALL 56 switch sessions (> STORE_LRU = 48) to force sessionStore eviction + IndexedDB cacheSave!
    for (const sid of switchIds) {
      const n = sid.replace('ses_sw_', '')
      await page.evaluate((id) => { location.hash = '#/chat/' + id }, sid)
      await page.getByText(`Session ${n} Turn 4`, { exact: false }).first().waitFor({ timeout: 15_000 })
    }
    // Wait for debounced cacheSave/eviction flushes to settle, then return to ses_sw_56 and force GC
    await sleep(950)
    const heapAfter = await getCdpStats()
    const heapDeltaMB = Math.round((heapAfter.jsHeapUsedMB - heapBefore.jsHeapUsedMB) * 100) / 100
    const stats = {
      warmSwitches: switchLatencies.length,
      totalSessionsVisited: switchIds.length + 1,
      p50Ms: r1(pct(switchLatencies, 0.5)),
      p95Ms: r1(pct(switchLatencies, 0.95)),
      maxMs: r1(Math.max(...switchLatencies)),
      heapBeforeMB: heapBefore.jsHeapUsedMB,
      heapAfterMB: heapAfter.jsHeapUsedMB,
      heapDeltaMB,
      cdpNodesBefore: heapBefore.cdpNodes,
      cdpNodesAfter: heapAfter.cdpNodes,
      cdpListenersBefore: heapBefore.cdpListeners,
      cdpListenersAfter: heapAfter.cdpListeners,
    }
    console.log('  [hot-switch-soak]', JSON.stringify(stats))
    assert.ok(stats.p95Ms < 150, `hot-switch P95 must stay < 150ms (got ${stats.p95Ms}ms)`)
    assert.ok(stats.heapDeltaMB < 45, `post-GC JS heap growth across ${stats.totalSessionsVisited} sessions must stay < 45 MB (got ${stats.heapDeltaMB} MB)`)
    assert.equal(report.pageErrors.length, 0, `page errors occurred: ${report.pageErrors.join(' | ')}`)
    return stats
  })
  report.metrics.hotSwitchSoak = soakStats

  console.log('\nBROWSER STRESS SUMMARY:', JSON.stringify(report.metrics, null, 2))
} catch (err) {
  console.error('BROWSER STRESS FAILED:', err?.stack ?? err)
  process.exitCode = 1
} finally {
  try { await browser?.close() } catch {}
  try { dev?.close() } catch {}
  try { server?.closeAllConnections?.() } catch {}
  try { if (server) await new Promise((r) => server.close(r)) } catch {}
  try { await core?.stop() } catch {}
  try { await pg?.stop() } catch {}
  try { rmSync(root, { recursive: true, force: true }) } catch {}
  // Verify zero leftover processes referencing this run's temp directory
  try {
    const remains = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => line.includes(root))
    if (remains.length > 0) {
      console.error('WARN leftover processes:', remains)
      process.exitCode = 1
    }
  } catch { /* ignore */ }
}
