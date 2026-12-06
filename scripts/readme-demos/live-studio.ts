// Captures genuine latest-UI screenshots, 4 focused micro-demo clips, all-devices showcase,
// and 35s bilingual promo video frames against a real ephemeral @anywhereai/core Hub.
// Zero personal data, zero edits to user files or production web code.
// Usage: node scripts/readme-demos/live-studio.ts --lang zh|en
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createServer as createNetServer } from 'node:net'
import { chromium, type Page } from 'playwright-core'
import { WebSocket } from 'ws'
import { packDocs, requiredGuides } from '@anywhereai/docs'
import { createRootLogger } from '../../server/core/src/util/logger.ts'
import { startEmbedded } from '../../server/core/src/db/embedded.ts'
import { Db } from '../../server/core/src/db/pool.ts'
import { bootCore } from '../../server/core/src/boot.ts'
import { loadConfig } from '../../server/core/src/config.ts'
import { commit } from '../../server/core/src/docs/commit.ts'
import { markGuideRead } from '../../server/core/src/docs/guides.ts'
import { buildWindows, claimWindow } from '../../server/core/src/extract/windows.ts'
import {
  buildVaultBodies,
  makeBenchmarkChartHtml,
  type DemoLang,
} from './studio-content.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(__dirname, '../..')
const WEB_DIST = path.join(REPO, 'web/dist')
const ASSETS_OUT = path.join(REPO, 'docs/assets/readme')
const SHOTS_OUT = path.join(ASSETS_OUT, 'screenshots')
const DEMOS_OUT = path.join(ASSETS_OUT, 'demos')
const VIDEOS_OUT = path.join(ASSETS_OUT, 'videos')

const argLang = process.argv.includes('--lang')
  ? (process.argv[process.argv.indexOf('--lang') + 1] as DemoLang)
  : 'zh'
const lang: DemoLang = argLang === 'en' ? 'en' : 'zh'
const zh = lang === 'zh'
const L = (z: string, e: string) => (zh ? z : e)

const CHROME_PATH =
  process.env.CHROME ||
  (fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : undefined)

const FRAME_ROOT = path.join(os.tmpdir(), 'aa-studio-frames', lang)
fs.rmSync(FRAME_ROOT, { recursive: true, force: true })
fs.mkdirSync(FRAME_ROOT, { recursive: true })
fs.mkdirSync(SHOTS_OUT, { recursive: true })
fs.mkdirSync(DEMOS_OUT, { recursive: true })
fs.mkdirSync(VIDEOS_OUT, { recursive: true })

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createNetServer()
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const p = typeof addr === 'object' && addr ? addr.port : 0
      s.close(() => res(p))
    })
    s.on('error', rej)
  })
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

/** Tiny same-origin static server for web/dist that proxies /api/* and /healthz to the ephemeral Hub. */
function startWebProxy(corePort: number, uiPort: number): Promise<http.Server> {
  const srv = http.createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'
    if (urlPath.startsWith('/api/') || urlPath === '/healthz') {
      const proxy = http.request(
        {
          hostname: '127.0.0.1',
          port: corePort,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${corePort}` },
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers)
          up.pipe(res)
        },
      )
      proxy.on('error', () => {
        if (!res.headersSent) res.writeHead(502)
        res.end()
      })
      req.pipe(proxy)
      return
    }
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
    let file = path.join(WEB_DIST, rel)
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(WEB_DIST, 'index.html')
    }
    const ext = path.extname(file).toLowerCase()
    res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': 'no-cache' })
    fs.createReadStream(file).pipe(res)
  })
  return new Promise((res, rej) => {
    srv.on('error', rej)
    srv.listen(uiPort, '127.0.0.1', () => res(srv))
  })
}

/** Connects a simulated real Device Node over WebSocket (core.hello) and answers node.* RPCs. */
class SimDevice {
  ws: WebSocket
  private seq = 1
  private pend = new Map<string, { res: (v: any) => void; rej: (e: Error) => void }>()
  handlers = new Map<string, (params: any) => any>()

  constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (raw) => {
      const f = JSON.parse(String(raw))
      if (f.type === 'response') {
        const p = this.pend.get(f.id)
        if (!p) return
        this.pend.delete(f.id)
        if (f.ok) p.res(f.result)
        else p.rej(new Error(`${f.error?.code ?? 'ERR'}: ${f.error?.message ?? 'rpc failed'} ${JSON.stringify(f.error?.details ?? '')}`))
        return
      }
      if (f.type === 'request') {
        const fn = this.handlers.get(f.method)
        Promise.resolve()
          .then(() => (fn ? fn(f.params) : { ok: true }))
          .then((result) => ws.send(JSON.stringify({ type: 'response', id: f.id, ok: true, result })))
          .catch((err) =>
            ws.send(
              JSON.stringify({
                type: 'response',
                id: f.id,
                ok: false,
                error: { code: 'E_INTERNAL', message: String(err?.message ?? err) },
              }),
            ),
          )
      }
    })
  }

  static async connect(corePort: number): Promise<SimDevice> {
    const ws = new WebSocket(`ws://127.0.0.1:${corePort}/api/v1/link`)
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res())
      ws.once('error', rej)
    })
    return new SimDevice(ws)
  }

  rpc(method: string, params: Record<string, unknown>): Promise<any> {
    const id = `rpc_${this.seq++}`
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        this.pend.delete(id)
        rej(new Error(`RPC timeout: ${method}`))
      }, 15_000)
      this.pend.set(id, {
        res: (v) => {
          clearTimeout(t)
          res(v)
        },
        rej: (e) => {
          clearTimeout(t)
          rej(e)
        },
      })
      this.ws.send(JSON.stringify({ type: 'request', id, method, params }))
    })
  }

  close() {
    try {
      this.ws.close()
    } catch { /* ignore */ }
  }
}

async function api(base: string, token: string, method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
  })
  const txt = await res.text()
  let parsed: any = txt
  try { parsed = JSON.parse(txt) } catch { /* raw */ }
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${txt.slice(0, 400)}`)
  return parsed
}

async function mcpCall(base: string, token: string, name: string, args: Record<string, unknown>, extraHeaders: Record<string, string> = {}) {
  const body = await api(
    base,
    token,
    'POST',
    '/api/v1/mcp',
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    extraHeaders,
  )
  if (body?.result?.structuredContent !== undefined) return body.result.structuredContent
  const text = body?.result?.content?.[0]?.text
  return typeof text === 'string' ? JSON.parse(text) : body
}

async function main() {
  const corePort = await freePort()
  const uiPort = await freePort()
  const tmpData = await fsp.mkdtemp(path.join(os.tmpdir(), `aa-studio-${lang}-`))
  const adminToken = 'aa-admin-' + randomBytes(20).toString('base64url')
  const coreBase = `http://127.0.0.1:${corePort}`
  const uiBase = `http://127.0.0.1:${uiPort}`

  console.log(`[studio:${lang}] booting ephemeral core on :${corePort}, ui on :${uiPort}`)
  const cfg = loadConfig({
    ...process.env,
    AA_DATA_DIR: tmpData,
    AA_ADMIN_TOKEN: adminToken,
    AA_HOST: '127.0.0.1',
    AA_PORT: String(corePort),
    AA_LOG_LEVEL: 'error',
  })
  const log = createRootLogger({ level: 'error' })
  const pg = await startEmbedded({ dir: path.join(tmpData, 'pg') })
  const core = await bootCore(cfg, log, new Db(pg.url, log))
  const webProxy = await startWebProxy(corePort, uiPort)

  const browser = await chromium.launch({
    ...(CHROME_PATH ? { executablePath: CHROME_PATH } : {}),
    args: ['--font-render-hinting=none'],
  })

  const devices: SimDevice[] = []

  try {
    // 1. Render crisp benchmark chart PNG first (so we can upload it as a real Vault image + attachment!)
    const chartPage = await browser.newPage({ viewport: { width: 1120, height: 580 }, deviceScaleFactor: 2 })
    await chartPage.setContent(makeBenchmarkChartHtml(lang))
    await chartPage.waitForTimeout(150)
    const chartPng = await chartPage.screenshot({ type: 'png' })
    await chartPage.close()

    // 2. Pair tokens: web client token, chief agent token, monitor bot token, 3 device nodes
    const pairRole = async (role: 'client' | 'device', name: string, platform: 'macos' | 'windows' | 'linux', extra: Record<string, unknown> = {}) => {
      const code = await api(coreBase, adminToken, 'POST', '/api/v1/pairing', { role, label: name, ...extra })
      const paired = await api(coreBase, '', 'POST', '/api/v1/pair', {
        protocolVersions: ['1.0'],
        pairingCode: code.pairingCode,
        device: { id: `dev_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`, name, platform, os: { name: platform }, app: { name: 'AnywhereAI', version: '0.1.0' } },
        client: { kind: role === 'client' ? 'web' : 'node', version: '0.1.0' },
      })
      return paired as { deviceId: string; deviceToken: string }
    }

    const webClient = await pairRole('client', 'studio-web', 'macos')
    const chiefPair = await pairRole('client', 'chief-agent', 'linux', { agent: true })
    const monPair = await pairRole('client', 'monitor-agent', 'linux', { agent: true, agentId: 'bot_monitor' })
    const hubDevPair = await pairRole('device', 'hub-server', 'linux')
    const macDevPair = await pairRole('device', 'macbook-pro', 'macos')
    const pcDevPair = await pairRole('device', 'office-pc', 'windows')

    // 3. Seed real Vault documents (starter pack + custom Paper-A project + embedded image + interactive HTML report + sealed doc!)
    const v = buildVaultBodies(lang)
    const pack = packDocs('researcher', lang)
    const docDeps = {
      db: core.db,
      log,
      emit: () => {},
      approvals: undefined as any,
      tokenize: (s: string) => s.split(/\s+/).filter(Boolean),
    }

    // Helper: commit docs cleanly via REST API, automatically obtaining an approvalToken for protected paths (system/home, system/nav, guides)
    const commitDocs = async (session: string, summary: string, writes: Array<{ path: string; body: string }>) => {
      const appr = await api(coreBase, adminToken, 'POST', '/api/v1/docs/approvals', {
        session,
        items: writes.map((w) => ({ path: w.path, body: w.body })),
      })
      await api(coreBase, adminToken, 'POST', '/api/v1/docs/commit', {
        session,
        lang,
        summary,
        writes,
        approvalToken: appr.token,
      })
    }

    // Commit starter pack first via REST API (human source)
    await commitDocs('system', 'Apply researcher starter pack', pack.map((d) => ({ path: d.path, body: d.body })))

    // Upload real PNG chart to Vault assets + Hub attachments
    await api(coreBase, adminToken, 'POST', '/api/v1/docs/assets', chartPng, {
      'content-type': 'image/png',
      'x-asset-path': 'projects/paper-a/assets/cross-exp-chart.png',
      'x-doc-path': 'projects/paper-a/log',
      'x-asset-name': 'cross-exp-chart.png',
    })
    const attUpload = await api(coreBase, adminToken, 'POST', '/api/v1/attachments', chartPng, {
      'content-type': 'image/png',
      'x-attachment-kind': 'image',
      'x-attachment-name': 'cross-exp-chart.png',
    })
    const chartAttId = attUpload.attachment.id as string

    // Commit curated Markdown + HTML docs
    const vaultWrites = [
      { path: `calendar/${v.mKey}`, body: v.calendarMd },
      { path: 'inbox/tasks', body: v.tasksMd },
      { path: 'projects/paper-a', body: v.paperAMd },
      { path: 'projects/eval-infra', body: v.evalInfraMd },
      { path: 'people/alex', body: v.personMd },
      { path: 'knowledge/reading-list', body: v.readingMd },
      { path: 'sealed/personal-notes', body: v.sealedMd },
      { path: 'projects/paper-a/cross-exp-report.html', body: v.reportHtml },
    ]
    await commitDocs('ui', 'Seed workspace docs', vaultWrites)

    // Commit Paper-A log as agent-authored so it shows real AI attribution + Undo!
    for (const g of requiredGuides('projects/paper-a/log')) {
      await api(coreBase, adminToken, 'POST', '/api/v1/docs/guides/mark-read', {
        sessionId: 'agent:bot_paper_a',
        session: 'agent:bot_paper_a',
        guidePath: g,
      }).catch(() => {})
    }
    const logRes = await commit(
      {
        session: 'agent:bot_paper_a',
        source: 'agent',
        lang,
        docScope: [],
        summary: L('记录交叉实验结果与对比图表', 'Logged cross-experiment results and comparison chart'),
        writes: [{ path: 'projects/paper-a/log', body: v.paperALogMd }],
      },
      docDeps,
    )
    if (!logRes.ok) {
      await commitDocs('ui', L('记录交叉实验结果与对比图表', 'Logged cross-experiment results and comparison chart'), [
        { path: 'projects/paper-a/log', body: v.paperALogMd },
      ])
    }

    // 4. Connect the 3 simulated Device Nodes with exact 6 tested Work Agents + Chief + Monitor + Project Bot support
    const baseCaps = {
      fork: 'native',
      ask: ['fork', 'digest'],
      steer: true,
      queue: { supported: true, durable: true },
      withdraw: true,
      discover: false,
    }

    const hubNode = await SimDevice.connect(corePort)
    devices.push(hubNode)
    let createdProjectBotId = 'bot_paper_a'
    hubNode.handlers.set('node.bot.create', (p: any) => {
      createdProjectBotId = 'bot_paper_a'
      return {
        agent: {
          id: createdProjectBotId,
          name: p.name ?? L('论文项目 A 管家', 'Paper-A Bot'),
          kind: 'server-bot',
          engine: { runtime: 'dsh', model: 'deepseek-v4' },
          state: 'ready',
          capabilities: baseCaps,
        },
      }
    })
    hubNode.handlers.set('node.session.open', (p: any) => ({
      session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'you', writes: Boolean(p.writes) },
    }))
    hubNode.handlers.set('node.session.list', () => ({ sessions: [] }))
    hubNode.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
    hubNode.handlers.set('node.agent.catalog', (p: any) => ({
      agentId: p.agentId,
      models: [
        { id: 'deepseek-v4', name: 'DeepSeek V4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      ],
      defaultModel: 'deepseek-v4',
      modes: [
        { id: 'default', name: L('默认', 'Default') },
        { id: 'plan', name: L('规划模式', 'Plan') },
      ],
      defaultModeId: 'default',
    }))

    await hubNode.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: hubDevPair.deviceToken,
      client: { kind: 'node', version: '0.1.0' },
      node: {
        device: { id: hubDevPair.deviceId, name: L('云端 7×24 服务端', '24/7 Cloud Server'), platform: 'linux', os: { name: 'linux' }, app: { name: 'AnywhereAI', version: '0.1.0' } },
        presence: { state: 'online' },
        tools: [],
        revision: 1,
        agents: [
          { id: 'chief', name: 'Anywhere', kind: 'super', engine: { runtime: 'dsh', model: 'deepseek-v4' }, state: 'ready', capabilities: baseCaps },
          { id: 'bot_monitor', name: L('信息源监控员', 'Monitor Bot'), kind: 'server-bot', engine: { runtime: 'dsh', model: 'deepseek-v4' }, state: 'ready', capabilities: baseCaps },
        ],
        paths: { home: { path: '/opt/anywhereai', source: 'default' }, vault: { path: path.join(tmpData, 'vault'), source: 'default' }, workspace: { path: '/opt/anywhereai', source: 'default' }, denied: [] },
      },
    })

    // MacBook Pro node: Claude Code, Cursor, Antigravity, DeepSeek Harness (DSH)
    // Includes full virtual file RPC handlers so the Scheme-B multi-tab Workspace Inspector works live!
    const VIRTUAL_FILES: Record<string, string> = {
      '/Users/dev/code/paper-a/run_cross.sh': [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        '',
        'SAMPLES=200',
        'WANDB_MODE=disabled',
        'SEED=42',
        '',
        'python eval/runner.py \\',
        '  --config configs/cross.yaml \\',
        '  --samples "$SAMPLES" \\',
        '  --seed "$SEED" \\',
        '  --report projects/paper-a/cross-exp-report.html',
      ].join('\n'),
      '/Users/dev/code/paper-a/configs/cross.yaml': [
        'experiment: paper-a-cross-v2',
        'seed: 42',
        'splits:',
        '  - long_horizon',
        '  - multi_file_edit',
        '  - regression_fix',
        '  - tool_recovery',
        'latency_budget_ms: 1500',
      ].join('\n'),
      '/Users/dev/code/paper-a/README.md': '# Paper-A\n\nCross-experiment evaluation suite.\n',
    }
    const nowFileMs = Date.now()
    const macNode = await SimDevice.connect(corePort)
    devices.push(macNode)
    const macFiles = [
      { name: 'configs', path: '/Users/dev/code/paper-a/configs', isDir: true },
      { name: 'eval', path: '/Users/dev/code/paper-a/eval', isDir: true },
      { name: 'tests', path: '/Users/dev/code/paper-a/tests', isDir: true },
      { name: 'run_cross.sh', path: '/Users/dev/code/paper-a/run_cross.sh', isDir: false, size: 1842 },
      { name: 'README.md', path: '/Users/dev/code/paper-a/README.md', isDir: false, size: 4120 },
    ]
    macNode.handlers.set('node.workspace.list', () => ({ workspaces: [{ path: '/Users/dev/code/paper-a', name: 'paper-a' }, { path: '/Users/dev/code/eval-infra', name: 'eval-infra' }] }))
    macNode.handlers.set('node.workspace.browse', (p: any) => ({
      path: p.path ?? '/Users/dev/code/paper-a',
      parent: '/Users/dev/code',
      entries: macFiles,
    }))
    macNode.handlers.set('node.file.list', (p: any) => {
      const dirPath = p.path ?? '/Users/dev/code/paper-a'
      if (dirPath.endsWith('/configs')) {
        return { path: dirPath, entries: [{ name: 'cross.yaml', kind: 'file', size: 186, mtimeMs: nowFileMs }], truncated: false }
      }
      if (dirPath.endsWith('/eval')) {
        return {
          path: dirPath,
          entries: [
            { name: 'runner.py', kind: 'file', size: 4210, mtimeMs: nowFileMs },
            { name: 'metrics.py', kind: 'file', size: 2180, mtimeMs: nowFileMs },
          ],
          truncated: false,
        }
      }
      return {
        path: dirPath,
        entries: [
          { name: 'configs', kind: 'dir', mtimeMs: nowFileMs },
          { name: 'eval', kind: 'dir', mtimeMs: nowFileMs },
          { name: 'tests', kind: 'dir', mtimeMs: nowFileMs },
          { name: 'run_cross.sh', kind: 'file', size: VIRTUAL_FILES['/Users/dev/code/paper-a/run_cross.sh'].length, mtimeMs: nowFileMs },
          { name: 'README.md', kind: 'file', size: VIRTUAL_FILES['/Users/dev/code/paper-a/README.md'].length, mtimeMs: nowFileMs },
        ],
        truncated: false,
      }
    })
    macNode.handlers.set('node.file.stat', (p: any) => {
      const fpath = p.path?.startsWith('/') ? p.path : `/Users/dev/code/paper-a/${p.path}`
      const text = VIRTUAL_FILES[fpath] ?? VIRTUAL_FILES['/Users/dev/code/paper-a/run_cross.sh']
      return { path: fpath, kind: 'file', size: Buffer.byteLength(text, 'utf8'), mtimeMs: nowFileMs, mimeType: 'text/plain' }
    })
    macNode.handlers.set('node.file.read', (p: any) => {
      const fpath = p.path?.startsWith('/') ? p.path : `/Users/dev/code/paper-a/${p.path}`
      const text = VIRTUAL_FILES[fpath] ?? VIRTUAL_FILES['/Users/dev/code/paper-a/run_cross.sh']
      return { path: fpath, text, bytes: Buffer.byteLength(text, 'utf8'), truncated: false }
    })
    macNode.handlers.set('node.file.read_chunk', (p: any) => {
      const fpath = p.path?.startsWith('/') ? p.path : `/Users/dev/code/paper-a/${p.path}`
      const buf = Buffer.from(VIRTUAL_FILES[fpath] ?? VIRTUAL_FILES['/Users/dev/code/paper-a/run_cross.sh'], 'utf8')
      const off = p.offset ?? 0
      const len = p.length ?? 65536
      const slice = buf.subarray(off, off + len)
      return {
        path: fpath,
        offset: off,
        bytesRead: slice.length,
        size: buf.length,
        mtimeMs: nowFileMs,
        eof: off + slice.length >= buf.length,
        contentBase64: slice.toString('base64'),
      }
    })
    macNode.handlers.set('node.subagent.list', () => ({ supported: false, subagents: [] }))
    macNode.handlers.set('node.agent.catalog', (p: any) => {
      if (p.agentId === 'ag_mac_claude') {
        return {
          agentId: p.agentId,
          models: [
            { id: 'claude-opus-4-5', name: 'Claude Opus 4.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
            { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
          ],
          defaultModel: 'claude-sonnet-4-5',
          modes: [
            { id: 'default', name: L('默认', 'Default') },
            { id: 'plan', name: L('规划模式', 'Plan') },
            { id: 'acceptEdits', name: L('自动编辑', 'Accept Edits') },
          ],
          defaultModeId: 'acceptEdits',
          commands: [
            { name: 'review', description: L('审查当前分支改动', 'Review current branch changes') },
            { name: 'compact', description: L('压缩会话上下文', 'Compact conversation context') },
          ],
        }
      }
      return {
        agentId: p.agentId,
        models: [{ id: 'default', name: 'Default', efforts: ['medium', 'high'], defaultEffort: 'medium' }],
        defaultModel: 'default',
        modes: [{ id: 'default', name: L('默认', 'Default') }],
        defaultModeId: 'default',
      }
    })
    macNode.handlers.set('node.session.answer', (p: any) => {
      void macNode.rpc('core.events.append', {
        sessionId: p.sessionId,
        events: [
          {
            sessionId: p.sessionId,
            agentPath: [],
            receivedAt: Date.now(),
            source: { streamId: 'ans', seq: 900, index: 0 },
            kind: 'app_resolved',
            requestId: p.requestId,
            by: p.by,
            ...(p.decision ? { decision: p.decision } : {}),
            ...(p.optionId ? { optionId: p.optionId } : {}),
          },
        ],
      })
      return { accepted: true }
    })
    macNode.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
    macNode.handlers.set('node.session.list', () => ({ sessions: [] }))
    macNode.handlers.set('node.session.configure', () => ({ ok: true }))

    await macNode.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: macDevPair.deviceToken,
      client: { kind: 'node', version: '0.1.0' },
      node: {
        device: { id: macDevPair.deviceId, name: L('我的 MacBook Pro', 'My MacBook Pro'), platform: 'macos', os: { name: 'macos' }, app: { name: 'AnywhereAI', version: '0.1.0' } },
        presence: { state: 'online' },
        tools: [
          { name: 'fs.read', tier: 'read', schema: {}, scope: 'workspace' },
          { name: 'fs.write', tier: 'act', schema: {}, scope: 'workspace' },
        ],
        revision: 1,
        agents: [
          { id: 'ag_mac_claude', name: 'Claude Code', kind: 'cli', engine: { runtime: 'claude', model: 'claude-sonnet-4-5' }, state: 'ready', capabilities: baseCaps },
          { id: 'ag_mac_cursor', name: 'Cursor', kind: 'cli', engine: { runtime: 'cursor' }, state: 'ready', capabilities: baseCaps },
          { id: 'ag_mac_ag', name: 'Antigravity', kind: 'cli', engine: { runtime: 'antigravity' }, state: 'ready', capabilities: baseCaps },
          { id: 'ag_mac_dsh', name: 'DeepSeek Harness', kind: 'cli', engine: { runtime: 'dsh', model: 'deepseek-v4' }, state: 'ready', capabilities: baseCaps },
        ],
        paths: { home: { path: '/Users/dev', source: 'default' }, vault: { path: '/Users/dev/AnywhereAI', source: 'default' }, workspace: { path: '/Users/dev/code/paper-a', source: 'default' }, denied: [] },
      },
    })

    // Office Windows PC node: OpenAI Codex, CodeBuddy
    const pcNode = await SimDevice.connect(corePort)
    devices.push(pcNode)
    pcNode.handlers.set('node.agent.catalog', (p: any) => ({
      agentId: p.agentId,
      models: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }],
      defaultModel: 'gpt-5.3-codex',
      modes: [{ id: 'default', name: L('默认', 'Default') }],
      defaultModeId: 'default',
    }))
    pcNode.handlers.set('node.session.list', () => ({ sessions: [] }))
    pcNode.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
    await pcNode.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: pcDevPair.deviceToken,
      client: { kind: 'node', version: '0.1.0' },
      node: {
        device: { id: pcDevPair.deviceId, name: L('办公室 Windows 台式机', 'Office Windows PC'), platform: 'windows', os: { name: 'windows' }, app: { name: 'AnywhereAI', version: '0.1.0' } },
        presence: { state: 'online' },
        tools: [{ name: 'fs.read', tier: 'read', schema: {}, scope: 'workspace' }],
        revision: 1,
        agents: [
          { id: 'ag_pc_codex', name: 'OpenAI Codex', kind: 'cli', engine: { runtime: 'codex', model: 'gpt-5.3-codex' }, state: 'ready', capabilities: baseCaps },
          { id: 'ag_pc_cb', name: 'CodeBuddy', kind: 'cli', engine: { runtime: 'codebuddy' }, state: 'ready', capabilities: baseCaps },
        ],
        paths: { home: { path: 'C:\\Users\\dev', source: 'default' }, vault: { path: 'C:\\Users\\dev\\AnywhereAI', source: 'default' }, workspace: { path: 'D:\\repos\\paper-a', source: 'default' }, denied: [] },
      },
    })

    // 5. Create real Managed Project "Paper-A" with its Project Bot!
    const createdProj = await api(coreBase, adminToken, 'POST', '/api/v1/projects', {
      name: L('论文项目 A', 'Paper-A'),
      slug: 'paper-a',
      device_id: macDevPair.deviceId,
      root_path: '/Users/dev/code/paper-a',
      doc_mode: 'existing',
      doc_path: 'projects/paper-a',
      default_agent_id: 'ag_mac_claude',
      default_model: 'claude-sonnet-4-5',
      default_effort: 'high',
      default_permission: 'full',
      autonomy_mode: 'auto_low_risk',
      enable_bot: true,
      bot_name: L('论文项目 A 管家', 'Paper-A Bot'),
      bot_color: '#6855a6',
    })
    const projectId = createdProj.project.id as string
    const projectBotId = (createdProj.project.bot_agent_id ?? createdProjectBotId) as string
    const projectBotPair = await pairRole('client', 'project-bot', 'linux', { agent: true, agentId: projectBotId })

    // Reconnect hubNode so Project Bot appears live & online alongside Chief
    hubNode.close()
    await new Promise((r) => setTimeout(r, 150))
    const hubNode2 = await SimDevice.connect(corePort)
    devices.push(hubNode2)
    for (const [k, fn] of hubNode.handlers) hubNode2.handlers.set(k, fn)
    await hubNode2.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: hubDevPair.deviceToken,
      client: { kind: 'node', version: '0.1.0' },
      node: {
        device: { id: hubDevPair.deviceId, name: L('云端 7×24 服务端', '24/7 Cloud Server'), platform: 'linux', os: { name: 'linux' }, app: { name: 'AnywhereAI', version: '0.1.0' } },
        presence: { state: 'online' },
        tools: [],
        revision: 2,
        agents: [
          { id: 'chief', name: 'Anywhere', kind: 'super', engine: { runtime: 'dsh', model: 'deepseek-v4' }, state: 'ready', capabilities: baseCaps },
          { id: projectBotId, name: L('论文项目 A 管家', 'Paper-A Bot'), kind: 'server-bot', engine: { runtime: 'dsh', model: 'deepseek-v4' }, state: 'ready', capabilities: baseCaps },
          { id: 'bot_monitor', name: L('信息源监控员', 'Monitor Bot'), kind: 'server-bot', engine: { runtime: 'dsh', model: 'deepseek-v4' }, state: 'ready', capabilities: baseCaps },
        ],
        paths: { home: { path: '/opt/anywhereai', source: 'default' }, vault: { path: path.join(tmpData, 'vault'), source: 'default' }, workspace: { path: '/opt/anywhereai', source: 'default' }, denied: [] },
      },
    })

    // 6. Seed rich real Sessions & Orca timeline events!
    const now = Date.now()
    const makeEvents = (sid: string, list: Array<Record<string, unknown>>) =>
      list.map((ev, i) => ({
        sessionId: sid,
        agentPath: [],
        receivedAt: now - (list.length - i) * 30_000,
        source: { streamId: sid, seq: i + 1, index: 0 },
        ...ev,
      }))

    // Session 1: Chief (Anywhere)
    await hubNode2.rpc('core.session.upsert', {
      session: { id: 'ses_chief_main', agentId: 'chief', title: 'Anywhere', state: 'idle', startedBy: 'you', writes: true },
    })
    await hubNode2.rpc('core.events.append', {
      sessionId: 'ses_chief_main',
      events: makeEvents('ses_chief_main', [
        { kind: 'turn_started', turn: 1 },
        {
          kind: 'user_message',
          input: L('审稿人 2 在飞书群里提了交叉实验和延迟验证，帮我安排跑一下，另外确认下本周四的安排有没有冲突。', 'Reviewer 2 asked for a cross experiment and latency check in Feishu. Please dispatch it and check if my Thursday schedule has any conflict.'),
          inputId: 'u_ch_1',
          evidence: 'conversation',
        },
        {
          kind: 'tool_call_started',
          callId: 'tc_ch_1',
          tool: 'project_dispatch',
          toolKind: 'other',
          title: L('转交「论文项目 A 管家」处理交叉实验', 'Dispatch cross experiment to Paper-A Bot'),
        },
        {
          kind: 'tool_call_ended',
          callId: 'tc_ch_1',
          result: 'ok',
          content: [{ type: 'text', text: L('已路由至论文项目 A 管家（自动承接项目上下文）', 'Routed to Paper-A Bot with project context') }],
        },
        {
          kind: 'text_delta',
          messageId: 'm_ch_1',
          text: L(
            '已安排好两件事：\n\n1. **交叉实验已转交给「论文项目 A 管家」**：它复用你之前在 Mac 上跑评测的历史会话，派给 MacBook 上的 Claude Code 与办公室 PC 上的 Codex 并行执行。做完后会带着可视化报告发到你的**收件箱**验收。\n2. **周四 14:00 有日程冲突**：飞书群里的「Rebuttal 提纲对齐」和原有「实验室例会」重叠，已在日历与收件箱标出，等你拍板改期。',
            'Both are handled:\n\n1. **Routed to Paper-A Bot**: It reused context from your previous eval session and dispatched MacBook Pro · Claude Code alongside Office PC · Codex. When finished, it will send the HTML report to your **Inbox** for review.\n2. **Thursday 14:00 overlap flagged**: The Feishu *Rebuttal outline sync* overlaps with your *Lab meeting* — marked in Calendar and Inbox for your call.',
          ),
        },
        { kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } },
      ]),
    })

    // Session 2: Paper-A Project Bot (shows history lookup + context carry + sending Acceptance Card!)
    await hubNode2.rpc('core.session.upsert', {
      session: { id: 'ses_pbot_pa', agentId: projectBotId, title: L('论文项目 A 管家', 'Paper-A Bot'), state: 'idle', startedBy: 'you', writes: true },
    })
    await api(coreBase, adminToken, 'PATCH', '/api/v1/sessions/ses_pbot_pa/project', { project_id: projectId }).catch(() => {})
    await hubNode2.rpc('core.events.append', {
      sessionId: 'ses_pbot_pa',
      events: makeEvents('ses_pbot_pa', [
        { kind: 'turn_started', turn: 1 },
        {
          kind: 'user_message',
          input: L('按审稿人 2 的要求补跑每组 200 样本的交叉实验，顺手验证 P95 延迟，做完给我出一份能直接看结果的报告。', 'Run the 200-sample cross experiment for Reviewer 2, check P95 latency, and give me a visual report to review.'),
          inputId: 'u_pb_1',
          evidence: 'conversation',
        },
        {
          kind: 'tool_call_started',
          callId: 'tc_pb_1',
          tool: 'session_list',
          toolKind: 'search',
          title: L('检索历史会话（paper-a / eval / cross）', 'Search past sessions (paper-a / eval / cross)'),
        },
        {
          kind: 'tool_call_ended',
          callId: 'tc_pb_1',
          result: 'ok',
          content: [{ type: 'text', text: L('命中历史探索：eval/runner.py、configs/cross.yaml（已提取文件路径与已有结论）', 'Found prior exploration: eval/runner.py, configs/cross.yaml (reusing touched files & conclusions)') }],
        },
        {
          kind: 'tool_call_started',
          callId: 'tc_pb_2',
          tool: 'agent_send',
          toolKind: 'other',
          title: L('派单 MacBook Pro · Claude Code（带入历史上下文）', 'Dispatch to MacBook Pro · Claude Code (with carried context)'),
        },
        {
          kind: 'tool_call_ended',
          callId: 'tc_pb_2',
          result: 'ok',
          content: [{ type: 'text', text: L('已派发至会话 ses_mac_cc_cross', 'Dispatched to session ses_mac_cc_cross') }],
        },
        {
          kind: 'tool_call_started',
          callId: 'tc_pb_3',
          tool: 'review_request',
          toolKind: 'other',
          title: L('打包 HTML 报告与对比图发送至收件箱验收', 'Send Inbox acceptance card with HTML report & chart'),
        },
        {
          kind: 'tool_call_ended',
          callId: 'tc_pb_3',
          result: 'ok',
          content: [{ type: 'text', text: L('已送达收件箱（绑定待办 td_cross_exp）', 'Delivered to Inbox (linked to td_cross_exp)') }],
        },
        {
          kind: 'text_delta',
          messageId: 'm_pb_1',
          text: L(
            '小规模交叉实验和基线回归已经全部跑完：\n\n- **平均通过率**：76.3%（较 Baseline v1 提升 **+4.8%**）\n- **P95 延迟**：1.42s（下降 **18%**），14/14 回归用例通过\n- **验收材料已送进收件箱**：包含交互式 HTML 报告和指标对比图。你去收件箱看完直接点「通过」，对应待办会自动完成；如果有要改的地方，在原卡片里回复我就行。',
            'Both the small-scale cross experiment and baseline regressions have finished:\n\n- **Mean pass rate**: 76.3% (**+4.8%** vs. Baseline v1)\n- **P95 latency**: 1.42s (**-18%**), 14/14 checks passed\n- **Sent to your Inbox for review**: Includes the interactive HTML report and comparison chart. Click **Approve** in Inbox to auto-complete the to-do, or reply on the same card if you want adjustments.',
          ),
        },
        { kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } },
      ]),
    })

    // Session 3: MacBook Pro · Claude Code (shows Project Bot -> carried context, real file Edit diff, bash test pass, and blocking GPU confirmation!)
    await macNode.rpc('core.session.upsert', {
      session: {
        id: 'ses_mac_cc_cross',
        agentId: 'ag_mac_claude',
        title: L('交叉实验与延迟验证（小规模）', 'Cross experiment & latency check'),
        cwd: '/Users/dev/code/paper-a',
        state: 'waiting_user',
        startedBy: 'chief',
        writes: true,
      },
    })
    await api(coreBase, adminToken, 'PATCH', '/api/v1/sessions/ses_mac_cc_cross/project', { project_id: projectId }).catch(() => {})
    await macNode.rpc('core.events.append', {
      sessionId: 'ses_mac_cc_cross',
      events: makeEvents('ses_mac_cc_cross', [
        { kind: 'turn_started', turn: 1 },
        {
          kind: 'user_message',
          input: L(
            '目标：在 /Users/dev/code/paper-a 运行 200 样本/组的交叉实验并验证 P95 延迟，产出 HTML 对比报告。\n背景线索（自动从历史会话搬运）：eval/runner.py 已支持 --seed 42；configs/cross.yaml 已配置 4 组划分；勿修改 main 分支外的文件。',
            'Goal: Run the 200-sample/group cross experiment in /Users/dev/code/paper-a, measure P95 latency, and emit an HTML comparison report.\nCarried context (from prior session): eval/runner.py already supports --seed 42; configs/cross.yaml defines the 4 splits; keep changes scoped to this repo.',
          ),
          inputId: 'u_cc_1',
          evidence: 'conversation',
          origin: { kind: 'automation', source: 'chief' },
        },
        {
          kind: 'tool_call_started',
          callId: 'tc_cc_1',
          tool: 'Edit',
          toolKind: 'edit',
          title: 'run_cross.sh',
          locations: [{ path: '/Users/dev/code/paper-a/run_cross.sh', line: 18 }],
        },
        {
          kind: 'tool_call_ended',
          callId: 'tc_cc_1',
          result: 'ok',
          diff: [
            {
              path: 'run_cross.sh',
              oldText: 'SAMPLES=1000\nWANDB_MODE=online\npython eval/runner.py --config configs/cross.yaml',
              newText: 'SAMPLES=200\nWANDB_MODE=disabled\npython eval/runner.py --config configs/cross.yaml --seed 42 --report html',
            },
          ],
        },
        {
          kind: 'tool_call_started',
          callId: 'tc_cc_2',
          tool: 'Bash',
          toolKind: 'run',
          title: 'pytest tests/test_cross.py -q && bash run_cross.sh',
        },
        {
          kind: 'tool_call_ended',
          callId: 'tc_cc_2',
          result: 'ok',
          exitCode: 0,
          content: [{ type: 'text', text: '14 passed in 4.21s\nMean pass rate: 76.3% (+4.8%)\nP95 latency: 1.42s (-18.0%)\nWrote projects/paper-a/cross-exp-report.html' }],
        },
        {
          kind: 'text_delta',
          messageId: 'm_cc_1',
          text: L(
            '小规模 200 样本交叉实验已跑通，14/14 回归校验通过，交互式报告与图表已交给项目管家发到收件箱。\n\n全量 2,000 样本训练脚本 `run_full_train.sh` 也已就绪（预计占用本机 GPU 约 40 分钟），确认后即可启动。',
            'The 200-sample cross experiment finished cleanly with 14/14 checks passing, and the HTML report + chart have been sent to your Inbox via Paper-A Bot.\n\nThe full 2,000-sample script `run_full_train.sh` is ready (~40 min GPU time) whenever you approve it.',
          ),
        },
        {
          kind: 'usage',
          usage: { context: { tokens: 38400, contextWindow: 200000, percent: 19.2 } },
        },
        {
          kind: 'app_request',
          requestId: 'req_gpu_run',
          type: 'bash.execute',
          requestKind: 'approval',
          action: L('在 MacBook Pro 上运行全量训练脚本 run_full_train.sh', 'Run full training script run_full_train.sh on MacBook Pro'),
          detail: L('预计占用 GPU 约 40 分钟 · 仅写入 ~/code/paper-a/outputs', 'Uses GPU for ~40 min · writes only to ~/code/paper-a/outputs'),
          options: [
            { id: 'opt_allow', kind: 'allow_once', name: L('批准运行', 'Approve run') },
            { id: 'opt_deny', kind: 'deny', name: L('暂不运行', 'Deny') },
          ],
        },
      ]),
    })

    // Session 4: Office PC · OpenAI Codex
    await pcNode.rpc('core.session.upsert', {
      session: {
        id: 'ses_pc_codex_base',
        agentId: 'ag_pc_codex',
        title: L('Baseline v1 回归对照测试', 'Baseline v1 regression check'),
        cwd: 'D:\\repos\\paper-a',
        state: 'idle',
        startedBy: 'chief',
        writes: true,
      },
    })
    await api(coreBase, adminToken, 'PATCH', '/api/v1/sessions/ses_pc_codex_base/project', { project_id: projectId }).catch(() => {})
    await pcNode.rpc('core.events.append', {
      sessionId: 'ses_pc_codex_base',
      events: makeEvents('ses_pc_codex_base', [
        { kind: 'turn_started', turn: 1 },
        {
          kind: 'user_message',
          input: L('核对 Baseline v1 在相同 seed=42 下的 4 组基准指标，输出对照表。', 'Verify Baseline v1 metrics under seed=42 across all 4 splits and produce a comparison table.'),
          inputId: 'u_cx_1',
          evidence: 'conversation',
          origin: { kind: 'automation', source: 'chief' },
        },
        {
          kind: 'text_delta',
          messageId: 'm_cx_1',
          text: L('已完成 4 组 Baseline v1 复现（平均 70.8%，方差 ±1.4%），结果已回传项目管家并合入验收报告。', 'Reproduced Baseline v1 across all 4 splits (70.8% mean, ±1.4% std) and sent results back to Paper-A Bot for the acceptance report.'),
        },
        { kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } },
      ]),
    })

    // Session 5: MacBook Pro · Cursor (lightweight idle session so sidebar looks rich)
    await macNode.rpc('core.session.upsert', {
      session: {
        id: 'ses_mac_cursor_ui',
        agentId: 'ag_mac_cursor',
        title: L('整理图表配色与导出脚本', 'Tidy chart palette & export script'),
        cwd: '/Users/dev/code/paper-a',
        state: 'idle',
        startedBy: 'you',
        writes: false,
      },
    })

    // 7. Issue REAL Inbox Acceptance Card via MCP `review_request` (bound to td_cross_exp, attaching interactive HTML report + chart image!)
    const revRes = await mcpCall(
      coreBase,
      projectBotPair.deviceToken,
      'review_request',
      {
        todo: 'td_cross_exp',
        title: L('交叉实验验证报告与对比图已就绪', 'Cross-experiment report & chart ready for review'),
        context: L(
          '已由 MacBook Pro 上的 Claude Code 完成 200 样本/组小规模交叉实验，办公室 PC 上的 Codex 完成 Baseline v1 复现对照，结果已合并生成交互式报告。',
          'MacBook Pro · Claude Code finished the 200-sample cross experiment and Office PC · Codex reproduced Baseline v1; both are merged into the interactive report below.',
        ),
        criteria: [
          L('4 组交叉实验均优于 Baseline v1（平均 +4.8%）', 'All 4 splits beat Baseline v1 (+4.8% mean)'),
          L('验证集划分零泄漏，14/14 回归测试通过', 'Zero split leakage; 14/14 regression checks pass'),
          L('P95 推理延迟下降至 1.42s（-18%）', 'P95 latency reduced to 1.42s (-18%)'),
        ],
        result: L(
          '全部 14 项检查通过。下方可直接展开预览完整的 **交互式 HTML 验证报告** 与对比图；确认无误点击「通过」后，待办将自动勾选完成并同步项目文档。',
          'All 14 checks passed. Preview the **interactive HTML report** and benchmark chart directly below; click **Approve** to auto-complete the linked to-do and update project docs.',
        ),
        session: 'ses_mac_cc_cross',
        docs: [{ path: 'projects/paper-a/cross-exp-report.html', title: L('Paper-A 交叉实验验证报告 (HTML)', 'Paper-A Cross-Experiment Report (HTML)') }],
        images: [{ attachment_id: chartAttId, caption: L('Baseline v1 vs Cross-Exp v2 指标对比图', 'Baseline v1 vs Cross-Exp v2 comparison chart') }],
        request_id: 'studio-acc-cross-01',
      },
      { 'x-anywhere-bot-id': projectBotId },
    )
    console.log(`[studio:${lang}] created real acceptance card:`, revRes?.acceptance_id ?? revRes)

    // 8. Seed REAL External Sources + Real Candidate Cards (Feishu group & Clinic SMS!)
    for (const toolName of ['source_window_get', 'source_query', 'source_windows_list', 'candidate_write', 'window_skip', 'notify_anywhere']) {
      await core.db.query(
        `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ('bot_monitor', $1, true, $2) ON CONFLICT (agent_id, tool) DO UPDATE SET allowed = true`,
        [toolName, Date.now()],
      )
    }

    const createSrc = async (name: string, kind: string, target: { id: string; kind: 'group' | 'person' | 'mailbox'; label: string }) => {
      const r = await api(coreBase, adminToken, 'POST', '/api/v1/sources', {
        name,
        kind,
        placement: 'bridge',
        cloudAnalysis: true,
        monitoring: { mode: 'selected', targets: [{ ...target, enabled: true, note: '' }] },
      })
      return r as { source: { id: string }; token: string }
    }

    const feishuTarget = { id: 'grp_paper_a', kind: 'group' as const, label: L('论文推进群', 'Paper-A Group') }
    const clinicTarget = { id: 'sms_clinic', kind: 'person' as const, label: L('仁和口腔诊所', 'City Dental Clinic') }
    await createSrc(L('Gmail 邮箱（只读）', 'Gmail (Read-only)'), 'email', { id: 'mb_inbox', kind: 'mailbox', label: 'Inbox' }).catch(() => {})
    await createSrc(L('微信 · 实验室群（ClawBot）', 'WeChat · Lab Group (ClawBot)'), 'wechat', { id: 'wx_lab', kind: 'group', label: L('实验室群', 'Lab Group') }).catch(() => {})
    const srcClinic = await createSrc(L('短信 · 口腔诊所', 'SMS · Dental Clinic'), 'webhook', clinicTarget)
    const srcFeishu = await createSrc(L('飞书 · 论文推进群', 'Feishu · Paper-A Group'), 'feishu', feishuTarget)

    const tOld = Date.now() - 3600_000 * 2
    await api(coreBase, srcFeishu.token, 'POST', '/api/v1/ingest/events', {
      events: [
        {
          externalId: 'fs_msg_1',
          occurredAt: new Date(tOld).toISOString(),
          kind: 'message',
          actor: L('导师 · 张教授', 'Prof. Zhang'),
          conversation: feishuTarget.label,
          subject: feishuTarget,
          text: L('周五前把交叉实验结果和审稿人 2 的回复提纲发我，明天下午两点我们先对一下。', 'Send me the cross-experiment results and Reviewer 2 outline by Friday; let us sync tomorrow at 14:00.'),
        },
      ],
    })
    await api(coreBase, srcClinic.token, 'POST', '/api/v1/ingest/events', {
      events: [
        {
          externalId: 'sms_msg_1',
          occurredAt: new Date(tOld + 60_000).toISOString(),
          kind: 'message',
          actor: clinicTarget.label,
          conversation: L('诊所通知', 'Clinic SMS'),
          subject: clinicTarget,
          text: L(`提醒：您预约的牙科复诊时间为 ${v.d2} 10:00，请提前 10 分钟到达。`, `Reminder: your dental follow-up is scheduled for ${v.d2} at 10:00. Please arrive 10 minutes early.`),
        },
      ],
    })

    await buildWindows(core.db, { idleMinutes: 10 }, Date.now())

    // Claim windows & call real candidate_write via Monitor Bot MCP!
    for (let i = 0; i < 4; i++) {
      const win = await claimWindow(core.db, Date.now())
      if (!win) break
      const got = await mcpCall(coreBase, monPair.deviceToken, 'source_window_get', { window: win.id }, { 'x-anywhere-bot-id': 'bot_monitor' })
      const ev0 = got?.events?.[0]
      if (!ev0) continue
      if (win.source_id === srcFeishu.source.id) {
        const cw = await mcpCall(
          coreBase,
          monPair.deviceToken,
          'candidate_write',
          {
            window: win.id,
            candidates: [
              {
                kind: 'task',
                title: L('周四 14:00 对齐 Rebuttal 提纲并提交交叉实验', 'Sync Rebuttal outline Thu 14:00 & send cross-exp'),
                project: 'paper-a',
                urgency: 'normal',
                confidence: 0.92,
                goal: L('整理审稿人 2 的回复提纲并附上交叉实验报告，明天 14:00 与导师对齐（注意与实验室例会冲突）。', 'Prepare Reviewer 2 outline with cross-experiment report for tomorrow 14:00 sync (check overlap with Lab meeting).'),
                doneWhen: [L('生成审稿人 2 回复提纲并附上交叉实验结果', 'Reviewer 2 outline ready with cross-experiment results'), L('确认周四 14:00 与实验室例会冲突的改期方案', 'Resolve Thursday 14:00 overlap with Lab meeting')],
                why: L('导师在飞书群明确要求周五前提交并约了明天 14:00 对齐', 'Advisor requested results by Friday and proposed syncing tomorrow at 14:00'),
                evidence: [{ sourceId: srcFeishu.source.id, externalId: ev0.id, quote: ev0.text }],
              },
            ],
          },
          { 'x-anywhere-bot-id': 'bot_monitor' },
        )
        console.log(`[studio:${lang}] feishu candidate:`, cw?.ok, cw?.accepted ?? cw)
      } else if (win.source_id === srcClinic.source.id) {
        const calDoc = await core.db.query<{ revision: number }>(`SELECT revision FROM documents WHERE path = $1`, [`calendar/${v.mKey}`])
        const cw = await mcpCall(
          coreBase,
          monPair.deviceToken,
          'candidate_write',
          {
            window: win.id,
            candidates: [
              {
                kind: 'doc_patch',
                title: L(`${v.d2} 10:00 牙医复诊写入日历`, `Add Dentist follow-up (${v.d2} 10:00) to Calendar`),
                confidence: 0.95,
                why: L('诊所短信确认复诊时间，与当日已有日程无冲突', 'Clinic SMS confirmed follow-up time with no schedule conflict'),
                target: { path: `calendar/${v.mKey}`, section: L('## 日程', '## Events'), base_revision: calDoc.rows[0]?.revision ?? 1 },
                patch: {
                  op: 'append',
                  text: L(`- ${v.d2} 10:00-11:00 牙医复诊（仁和口腔） <!-- event:ev_dent status=confirmed by=agent -->`, `- ${v.d2} 10:00-11:00 Dentist follow-up (City Dental) <!-- event:ev_dent status=confirmed by=agent -->`),
                },
                evidence: [{ sourceId: srcClinic.source.id, externalId: ev0.id, quote: ev0.text }],
              },
            ],
          },
          { 'x-anywhere-bot-id': 'bot_monitor' },
        )
        console.log(`[studio:${lang}] clinic candidate:`, cw?.ok, cw?.accepted ?? cw)
      }
    }

    // 9. Helper to open a live authenticated Playwright page
    const openAppPage = async (opts: { width: number; height: number; dpr?: number; theme?: 'light' | 'dark'; isMobile?: boolean }) => {
      const ctx = await browser.newContext({
        viewport: { width: opts.width, height: opts.height },
        deviceScaleFactor: opts.dpr ?? 2,
        ...(opts.isMobile ? { isMobile: true, hasTouch: true } : {}),
      })
      const page = await ctx.newPage()
      await page.addInitScript(
        ({ token, langVal, themeVal }) => {
          localStorage.setItem('aa.hub', JSON.stringify({ url: '', token }))
          localStorage.setItem('aa.lang', langVal)
          localStorage.setItem(
            'aa.settings.v1',
            JSON.stringify({
              onboardingDone: true,
              guideDone: true,
              packApplied: true,
              pack: 'researcher',
              lang: langVal,
              theme: themeVal,
            }),
          )
        },
        { token: webClient.deviceToken, langVal: lang, themeVal: opts.theme ?? 'light' },
      )
      await page.goto(`${uiBase}/#/today`, { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(2400)
      return { ctx, page }
    }

    // Helper: inject ONLY the subtle cursor dot inside the app (captions are rendered in a dedicated
    // studio footer bar BELOW the app frame during encoding so they NEVER cover Accept/Reject or Composer!)
    const installOverlay = async (page: Page) => {
      await page.evaluate(() => {
        if (document.getElementById('rec-cursor')) return
        const c = document.createElement('div')
        c.id = 'rec-cursor'
        c.style.cssText =
          'position:fixed;left:720px;top:420px;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:rgba(217,119,87,.24);border:2px solid #d97757;z-index:2147483647;pointer-events:none;opacity:0;transition:left .52s cubic-bezier(.4,0,.2,1),top .52s cubic-bezier(.4,0,.2,1),transform .15s,opacity .25s'
        document.documentElement.append(c)
        const tick = document.createElement('div')
        tick.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;z-index:2147483647;pointer-events:none'
        document.documentElement.append(tick)
        let k = 0
        setInterval(() => { tick.style.opacity = (k ^= 1) ? '0.01' : '0.02' }, 40)
      })
    }

    let activeCaption = ''
    const setCaption = async (_page: Page, text: string) => {
      activeCaption = text
    }

    const hideCursor = (page: Page) =>
      page.evaluate(() => {
        const c = document.getElementById('rec-cursor')
        if (c) c.style.opacity = '0'
      })

    const pointAt = async (page: Page, sel: string, fallbackPos?: [number, number]) => {
      let x = fallbackPos?.[0] ?? 720
      let y = fallbackPos?.[1] ?? 420
      try {
        const loc = page.locator(sel).first()
        const box = await loc.boundingBox({ timeout: 2500 })
        if (box) {
          x = box.x + box.width / 2
          y = box.y + box.height / 2
        }
      } catch { /* fallback */ }
      await page.evaluate(
        ([px, py]) => {
          const c = document.getElementById('rec-cursor')
          if (!c) return
          c.style.opacity = '1'
          c.style.left = `${px}px`
          c.style.top = `${py}px`
        },
        [x, y],
      )
      await page.waitForTimeout(580)
    }

    const clickAt = async (page: Page, sel: string) => {
      await pointAt(page, sel)
      await page.evaluate(() => {
        const c = document.getElementById('rec-cursor')
        if (c) c.style.transform = 'scale(.72)'
      })
      await page.waitForTimeout(110)
      await page.locator(sel).first().click({ timeout: 3000 }).catch(() => {})
      await page.evaluate(() => {
        const c = document.getElementById('rec-cursor')
        if (c) c.style.transform = ''
      })
      await page.waitForTimeout(220)
    }

    const recordClip = async (page: Page, name: string, theme: 'light' | 'dark', initialCaption: string, fn: () => Promise<void>) => {
      const dir = path.join(FRAME_ROOT, name)
      fs.rmSync(dir, { recursive: true, force: true })
      fs.mkdirSync(dir, { recursive: true })
      const cdp = await page.context().newCDPSession(page)
      const frames: Array<{ file: string; ts: number; caption: string }> = []
      let idx = 0
      activeCaption = initialCaption
      cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }: any) => {
        const f = path.join(dir, `${String(idx++).padStart(5, '0')}.jpg`)
        fs.writeFileSync(f, Buffer.from(data, 'base64'))
        frames.push({ file: f, ts: metadata.timestamp, caption: activeCaption })
        await cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
      })
      await installOverlay(page)
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 1 })
      await page.waitForTimeout(260)
      await fn()
      await hideCursor(page)
      await page.waitForTimeout(300)
      await cdp.send('Page.stopScreencast')
      await page.waitForTimeout(200)
      await cdp.detach().catch(() => {})
      const manifest = frames.map((fr, i) => ({
        file: fr.file,
        duration: Number(Math.max(0.01, Math.min(i + 1 < frames.length ? frames[i + 1].ts - fr.ts : 0.05, 1.5)).toFixed(4)),
        caption: fr.caption,
      }))
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ theme, lang, frames: manifest }, null, 2))
      const lines: string[] = []
      for (const m of manifest) {
        lines.push(`file '${m.file}'`, `duration ${m.duration.toFixed(4)}`)
      }
      if (manifest.length) lines.push(`file '${manifest[manifest.length - 1].file}'`)
      fs.writeFileSync(path.join(dir, 'list.txt'), lines.join('\n'))
      if (frames.length) {
        const posterIdx = Math.min(frames.length - 1, Math.floor(frames.length * 0.45))
        fs.copyFileSync(frames[posterIdx].file, path.join(dir, 'poster.jpg'))
      }
      const dur = frames.length > 1 ? frames[frames.length - 1].ts - frames[0].ts : 0
      console.log(`[studio:${lang}] recorded ${name}: ${frames.length} frames (${dur.toFixed(1)}s)`)
    }

    // =========================================================================
    // A. DESKTOP LIGHT SESSION: Fresh screenshots + Clips 1, 2, 4
    // =========================================================================
    const { ctx: dLightCtx, page: dLight } = await openAppPage({ width: 1440, height: 846, dpr: 2, theme: 'light' })

    // Warm all pages first so switching is instantaneous
    for (const h of ['#/today', '#/inbox', '#/calendar', '#/chat/ses_pbot_pa', '#/docs/projects/paper-a/log', '#/sources', '#/today']) {
      await dLight.evaluate((hash) => { location.hash = hash }, h)
      await dLight.waitForTimeout(750)
    }

    // Save clean static screenshots (no cursor/caption, dismiss transient notification toasts!)
    const dismissToast = async (p: Page) => {
      const toastBtn = p.locator(`button:visible:has-text("${L('标为已读', 'Mark read')}"), .notif-toast button:visible, [class*="toast"] button:visible`).first()
      if (await toastBtn.count()) {
        await toastBtn.click({ timeout: 1500 }).catch(() => {})
        await p.waitForTimeout(350)
      }
    }

    await dLight.evaluate(() => { location.hash = '#/today' })
    await dLight.waitForTimeout(1000)
    await dismissToast(dLight)
    await dLight.screenshot({ path: path.join(FRAME_ROOT, 'shot-today-light.jpg'), type: 'jpeg', quality: 92 })

    await dLight.evaluate(() => { location.hash = '#/calendar' })
    await dLight.waitForTimeout(900)
    await dLight.screenshot({ path: path.join(FRAME_ROOT, 'shot-calendar-light.jpg'), type: 'jpeg', quality: 92 })

    await dLight.evaluate(() => { location.hash = '#/docs/projects/paper-a/log' })
    await dLight.waitForTimeout(1100)
    await dLight.screenshot({ path: path.join(FRAME_ROOT, 'shot-docs-light.jpg'), type: 'jpeg', quality: 92 })

    await dLight.evaluate(() => { location.hash = '#/docs/projects/paper-a/cross-exp-report.html' })
    await dLight.waitForTimeout(1100)
    await dLight.screenshot({ path: path.join(FRAME_ROOT, 'shot-docs-html-light.jpg'), type: 'jpeg', quality: 92 })

    await dLight.evaluate(() => { location.hash = '#/inbox' })
    await dLight.waitForTimeout(1100)
    // Click our acceptance card in Inbox to verify and capture clean screenshot
    const accRowSel = `.inbox-qrow:has-text("${L('交叉实验验证报告', 'Cross-experiment report')}")`
    if (await dLight.locator(accRowSel).count()) {
      await dLight.locator(accRowSel).first().click()
      await dLight.waitForTimeout(900)
    }
    await dLight.screenshot({ path: path.join(FRAME_ROOT, 'shot-inbox-light.jpg'), type: 'jpeg', quality: 92 })

    // --- CLIP 4: Markdown Vault (before we mutate anything!) ---
    await dLight.evaluate(() => { location.hash = '#/docs/projects/paper-a' })
    await dLight.waitForTimeout(700)
    await recordClip(dLight, 'markdown-vault', 'light', L('项目、待办、日程与知识，全部是可同步的 Markdown 文件', 'Projects, to-dos, calendar, and notes — all synced plain Markdown'), async () => {
      await dLight.waitForTimeout(2200)
      await setCaption(dLight, L('支持内嵌图片、AI 修改标记与一键撤销', 'Embedded images, AI edit attribution, and one-click Undo'))
      await clickAt(dLight, `text=${L('论文项目 A · 实验日志', 'Paper-A · Experiment Log')}`)
      await dLight.evaluate(() => { location.hash = '#/docs/projects/paper-a/log' })
      await dLight.waitForTimeout(1200)
      await dLight.evaluate(() => {
        const sc = document.querySelector('.docs-main, .doc-body, main')
        if (sc) sc.scrollBy({ top: 240, behavior: 'smooth' })
      })
      await dLight.waitForTimeout(2500)
      await setCaption(dLight, L('交互式 HTML 报告也能直接在文档库沙箱预览', 'Interactive HTML reports preview right inside the Vault sandbox'))
      await dLight.evaluate(() => { location.hash = '#/docs/projects/paper-a/cross-exp-report.html' })
      await dLight.waitForTimeout(2900)
    })

    // --- CLIP 2: Source Monitoring ---
    await dLight.evaluate(() => { location.hash = '#/sources' })
    await dLight.waitForTimeout(900)
    // Ensure top of Sources page is visible cleanly without scrolling sidebar off-screen
    await dLight.evaluate(() => {
      for (const el of document.querySelectorAll('main, aside, .sources-side, .sources-main, .sources-list')) {
        ;(el as HTMLElement).scrollTop = 0
      }
    })
    await dLight.waitForTimeout(200)
    await recordClip(dLight, 'source-monitoring', 'light', L('只读接入你勾选的邮箱、飞书、微信与日历', 'Read-only connectors for the email, chats, and calendars you pick'), async () => {
      await dLight.waitForTimeout(2300)
      await setCaption(dLight, L('群聊需求与诊所短信自动整理成待确认卡片并附原文', 'Group requests and clinic texts arrive as cards quoting the source'))
      await dLight.evaluate(() => { location.hash = '#/inbox' })
      await dLight.waitForTimeout(700)
      const clRow = `.inbox-qrow:has-text("${L('牙医复诊', 'Dentist follow-up')}")`
      if (await dLight.locator(clRow).count()) {
        await clickAt(dLight, clRow)
        await dLight.waitForTimeout(1900)
        await setCaption(dLight, L('确认后自动写进日历，并提前标出时间冲突', 'Approve to write onto Calendar; overlapping events are flagged early'))
        await clickAt(dLight, 'main button.btn-primary:visible')
        await dLight.waitForTimeout(1000)
      }
      await dLight.evaluate(() => { location.hash = '#/calendar' })
      await dLight.waitForTimeout(2400)
    })

    // --- CLIP 1: Tiered Routing & Centralized Inbox Acceptance ---
    await dLight.evaluate(() => { location.hash = '#/chat/ses_pbot_pa' })
    // Let the previous clip's "Approved — the document is updated" toast auto-dismiss cleanly before starting
    await dLight.waitForTimeout(4200)
    await recordClip(dLight, 'routing-and-acceptance', 'light', L('推进具体项目时，只跟专属项目管家说清目标', 'For focused projects, just tell your Project Bot the goal'), async () => {
      await dLight.waitForTimeout(2200)
      await setCaption(dLight, L('管家自动检索历史会话、搬运上下文，派给本机 Agent 执行', 'It searches past sessions, carries context forward, and dispatches'))
      await dLight.evaluate(() => { location.hash = '#/chat/ses_mac_cc_cross' })
      await dLight.waitForTimeout(2400)
      await setCaption(dLight, L('任务做完带着 HTML 报告与图表送进收件箱，不用翻窗口', 'Finished work arrives in Inbox with HTML reports and charts'))
      await dLight.evaluate(() => { location.hash = '#/inbox' })
      await dLight.waitForTimeout(800)
      if (await dLight.locator(accRowSel).count()) {
        await clickAt(dLight, accRowSel)
        await dLight.waitForTimeout(1100)
      }
      // Click the HTML deliverable pill so the real sandboxed HTML report previews right inside Inbox!
      const htmlPill = `button:visible:has-text("(HTML)"), button:visible:has-text("${L('交叉实验验证报告 (HTML)', 'Cross-Experiment Report (HTML)')}")`
      if (await dLight.locator(htmlPill).count()) {
        await clickAt(dLight, htmlPill)
        await dLight.waitForTimeout(2400)
        // Close the HTML preview modal cleanly before clicking Accept on the Inbox card
        await dLight.keyboard.press('Escape').catch(() => {})
        await dLight.waitForTimeout(450)
      }
      await setCaption(dLight, L('原地预览确认无误后点击「接受通过」，待办自动勾选完成', 'Preview inline and click Accept — the linked to-do auto-completes'))
      const approveBtn = `button.btn-primary:visible:has-text("${L('接受通过', 'Accept')}"), button.btn-primary:visible:has-text("${L('通过', 'Approve')}"), main button.btn-primary:visible`
      await clickAt(dLight, approveBtn)
      await dLight.waitForTimeout(1700)
    })

    await dLightCtx.close()

    // =========================================================================
    // B. DESKTOP DARK SESSION: Clip 3 (Multi-Agent & Multi-Device + Scheme-B Inspector)
    // =========================================================================
    const { ctx: dDarkCtx, page: dDark } = await openAppPage({ width: 1440, height: 846, dpr: 2, theme: 'dark' })
    await dDark.evaluate(() => { location.hash = '#/chat/ses_mac_cc_cross' })
    await dDark.waitForTimeout(1500)
    await dismissToast(dDark)

    // Record Clip 3 starting cleanly with Inspector closed, then smoothly opening Scheme-B multi-tab Inspector!
    const diffBtnSel = `button:visible:has-text("${L('个文件改动', 'file changed')}"), button:visible:has-text("+3")`
    await recordClip(dDark, 'multi-agent-devices', 'dark', L('把多台电脑上的主力 Agent 收进同一个界面统一使用与调度', 'Use and dispatch your agents across machines from one place'), async () => {
      await dDark.waitForTimeout(2200)
      await setCaption(dDark, L('保留原生模型、思考强度与权限模式，并附右侧文件/终端检查器', 'Native model, effort, and permission controls plus a side Inspector'))
      if (await dDark.locator(diffBtnSel).count()) {
        await clickAt(dDark, diffBtnSel)
        await dDark.waitForTimeout(750)
        const collapsedDiff = dDark.locator('[data-testid="inspector-changes"] button[aria-expanded="false"]').first()
        if (await collapsedDiff.count()) {
          await collapsedDiff.click({ timeout: 2500 }).catch(() => {})
        }
        await dDark.waitForTimeout(2100)
      }
      await setCaption(dDark, L('跨电脑无缝切换：MacBook 上的 Claude Code 与办公室 PC 的 Codex', 'Switch seamlessly between MacBook Claude Code and Office PC Codex'))
      await dDark.evaluate(() => { location.hash = '#/chat/ses_pc_codex_base' })
      await dDark.waitForTimeout(2200)
      await dDark.evaluate(() => { location.hash = '#/chat/ses_mac_cc_cross' })
      await dDark.waitForTimeout(2000)
    })

    // Save crisp dark chat screenshot with Scheme-B Workspace Inspector + colored diff open (cursor hidden)
    await hideCursor(dDark)
    await dDark.waitForTimeout(350)
    await dDark.screenshot({ path: path.join(FRAME_ROOT, 'shot-chat-dark.jpg'), type: 'jpeg', quality: 92 })
    await dDarkCtx.close()

    // =========================================================================
    // C. MOBILE COMPANION CAPTURES (iPhone 390x844 @3x, Light + Dark)
    // =========================================================================
    const { ctx: mLightCtx, page: mLight } = await openAppPage({ width: 390, height: 844, dpr: 3, theme: 'light', isMobile: true })
    await mLight.evaluate(() => { location.hash = '#/today' })
    await mLight.waitForTimeout(1200)
    await mLight.screenshot({ path: path.join(FRAME_ROOT, 'mobile-today-light.png') })

    await mLight.evaluate(() => { location.hash = '#/inbox' })
    await mLight.waitForTimeout(1200)
    await mLight.screenshot({ path: path.join(FRAME_ROOT, 'mobile-inbox-light.png') })
    await mLightCtx.close()

    const { ctx: mDarkCtx, page: mDark } = await openAppPage({ width: 390, height: 844, dpr: 3, theme: 'dark', isMobile: true })
    await mDark.evaluate(() => { location.hash = '#/chat/ses_pbot_pa' })
    await mDark.waitForTimeout(1200)
    await mDark.screenshot({ path: path.join(FRAME_ROOT, 'mobile-chat-dark.png') })
    await mDarkCtx.close()

    // =========================================================================
    // D. REAL DESKTOP TRAY POPOVER + REAL DESKTOP PET CAPTURES
    // =========================================================================
    const trayPage = await browser.newPage({ viewport: { width: 380, height: 470 }, deviceScaleFactor: 2 })
    await trayPage.addInitScript((langVal) => {
      let stateCb: any = null
      ;(window as any).aaTrayWindow = {
        onState: (cb: any) => { stateCb = cb; return () => {} },
        ready: () => {
          setTimeout(() => {
            stateCb?.({
              mode: 'popover',
              theme: 'light',
              lang: langVal,
              enabled: true,
              notifyEnabled: true,
              petEnabled: false,
              unreadCount: 2,
              items: [
                {
                  id: 'n1',
                  category: 'acceptance',
                  title: langVal === 'zh' ? '交叉实验验证报告已就绪' : 'Cross-experiment report ready',
                  snippet: langVal === 'zh' ? '论文项目 A 管家 · 含 HTML 报告与对比图' : 'Paper-A Bot · HTML report & chart',
                  createdAt: Date.now() - 180_000,
                  read: false,
                  urgent: false,
                },
                {
                  id: 'n2',
                  category: 'approval',
                  title: langVal === 'zh' ? '批准运行全量训练脚本' : 'Approve full training script',
                  snippet: langVal === 'zh' ? 'MacBook Pro · Claude Code · GPU 约 40 分钟' : 'MacBook Pro · Claude Code · ~40m GPU',
                  createdAt: Date.now() - 600_000,
                  read: false,
                  urgent: true,
                },
              ],
            })
          }, 50)
        },
        openMain: () => {},
        openRoute: () => {},
        setNotifyEnabled: () => {},
        togglePet: () => {},
        markRead: () => {},
        markAllRead: () => {},
        refresh: () => {},
        dismissAlert: () => {},
        quit: () => {},
      }
    }, lang)
    await trayPage.goto(`file://${path.join(REPO, 'desktop/src/tray/tray.html')}`)
    await trayPage.waitForTimeout(450)
    const trayPng = await trayPage.locator('#popover-card').screenshot({ omitBackground: true })
    fs.writeFileSync(path.join(FRAME_ROOT, 'desktop-tray.png'), trayPng)
    await trayPage.close()

    // Real Guardian Cat Desktop Pet SVG extracted cleanly
    const petHtml = fs.readFileSync(path.join(REPO, 'desktop/src/pet/pet.html'), 'utf8')
    const petSvgMatch = petHtml.match(/<svg id="pet-svg"[\s\S]*?<\/svg>/)
    const petSvgRaw = (petSvgMatch?.[0] ?? '').replace(
      '<g id="cat-eyes"></g>',
      '<path d="M -12 -15 Q -8.5 -18.5 -5 -15 M 5 -15 Q 8.5 -18.5 12 -15" fill="none" stroke="#f3efe5" stroke-width="2.1" stroke-linecap="round"/>',
    )

    // =========================================================================
    // E. COMPOSE EDITORIAL ALL-DEVICES SHOWCASE + VIDEO INTRO/OUTRO SLATES
    // =========================================================================
    const b64 = (p: string, mime = 'image/png') => `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`
    const logoB64 = b64(path.join(ASSETS_OUT, 'logo.png'))
    const brandB64 = (file: string) => b64(path.join(REPO, 'web/src/ui/brands', file), 'image/svg+xml')

    // 1. All-Devices Showcase (2400x1320 @1x -> super crisp JPG)
    const widgetInboxB64 = b64(path.join(REPO, 'mobile/android/app/src/main/res/drawable-nodpi/widget_preview_inbox.png'))
    const widgetSchedB64 = b64(path.join(REPO, 'mobile/android/app/src/main/res/drawable-nodpi/widget_preview_schedule.png'))
    const showcasePage = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1.5 })
    await showcasePage.setContent(`<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1600px; height: 900px; overflow: hidden; position: relative;
    background: radial-gradient(1200px 700px at 18% 12%, #fffcf8 0%, #f4efe6 60%, #ece5da 100%);
    font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif;
    color: #171717;
  }
  .mac {
    position: absolute; left: 36px; top: 44px; width: 956px; height: 650px;
    border-radius: 16px; background: #fff; overflow: hidden;
    box-shadow: 0 28px 70px rgba(23,23,23,.14), 0 0 0 1px rgba(23,23,23,.09);
  }
  .mac-bar {
    height: 30px; background: #f6f4ef; border-bottom: 1px solid #e6e1d8;
    display: flex; align-items: center; padding: 0 13px; gap: 7px;
  }
  .dot { width: 10px; height: 10px; border-radius: 50%; }
  .mac img { width: 100%; height: 620px; object-fit: cover; object-position: top left; display: block; }
  .tray {
    position: absolute; left: 660px; top: 24px; width: 312px;
    filter: drop-shadow(0 22px 44px rgba(23,23,23,.18));
    border-radius: 14px; overflow: hidden;
  }
  .tray img { width: 100%; display: block; }
  .phone {
    position: absolute; right: 34px; top: 54px; width: 280px; height: 582px;
    border-radius: 38px; background: #171717; padding: 9px;
    box-shadow: 0 30px 70px rgba(23,23,23,.24), 0 0 0 1px rgba(255,255,255,.12) inset;
  }
  .phone img { width: 100%; height: 100%; border-radius: 30px; object-fit: cover; object-position: top; display: block; }
  .phone-dark {
    position: absolute; right: 332px; top: 186px; width: 266px; height: 552px;
    border-radius: 36px; background: #141414; padding: 9px;
    box-shadow: 0 28px 65px rgba(23,23,23,.28), 0 0 0 1px rgba(255,255,255,.12) inset;
  }
  .phone-dark img { width: 100%; height: 100%; border-radius: 28px; object-fit: cover; object-position: top; display: block; }
  .widget-strip {
    position: absolute; left: 42px; bottom: 32px; display: flex; gap: 18px; align-items: flex-end;
  }
  .wcard {
    background: rgba(255,255,255,.94); border: 1px solid #dfd9ce; border-radius: 16px;
    box-shadow: 0 14px 32px rgba(23,23,23,.09); overflow: hidden; width: 268px;
  }
  .wcard img { width: 100%; display: block; }
  .w-en {
    padding: 14px 16px; font-size: 12.5px; color: #333;
  }
  .w-en h4 { font-size: 13.5px; font-weight: 600; margin-bottom: 8px; display: flex; align-items: center; gap: 7px; }
  .w-badge { background: #171717; color: #fff; font-size: 10.5px; border-radius: 999px; padding: 1px 7px; }
  .w-row { padding: 5px 0; border-top: 1px solid #efebe3; display: flex; align-items: center; gap: 8px; }
  .w-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
  .pet-card {
    background: rgba(255,255,255,.92); border: 1px solid #dfd9ce; border-radius: 16px;
    box-shadow: 0 14px 32px rgba(23,23,23,.08); padding: 12px 18px 8px; display: flex; align-items: center; gap: 14px;
    height: 124px;
  }
  .pet-copy h4 { font-size: 13.5px; font-weight: 600; margin-bottom: 4px; }
  .pet-copy p { font-size: 12px; color: #6f6c66; line-height: 1.45; max-width: 205px; }
  .cap-tag {
    position: absolute; right: 54px; bottom: 34px; text-align: right;
  }
  .cap-tag .t1 { font-size: 15px; font-weight: 600; color: #171717; }
  .cap-tag .t2 { font-size: 12.5px; color: #6f6c66; margin-top: 3px; }
</style></head>
<body>
  <div class="mac">
    <div class="mac-bar"><span class="dot" style="background:#ff5f57"></span><span class="dot" style="background:#febc2e"></span><span class="dot" style="background:#28c840"></span></div>
    <img src="${b64(path.join(FRAME_ROOT, 'shot-today-light.jpg'), 'image/jpeg')}" />
  </div>
  <div class="tray"><img src="${b64(path.join(FRAME_ROOT, 'desktop-tray.png'))}" /></div>
  <div class="phone-dark"><img src="${b64(path.join(FRAME_ROOT, 'mobile-chat-dark.png'))}" /></div>
  <div class="phone"><img src="${b64(path.join(FRAME_ROOT, 'mobile-inbox-light.png'))}" /></div>
  <div class="widget-strip">
    ${zh ? `
    <div class="wcard"><img src="${widgetInboxB64}" /></div>
    <div class="wcard"><img src="${widgetSchedB64}" /></div>
    ` : `
    <div class="wcard"><div class="w-en"><h4>Inbox <span class="w-badge">3</span></h4>
      <div class="w-row"><span class="w-dot" style="background:#d97757"></span><span>Review: Cross-experiment report</span></div>
      <div class="w-row"><span class="w-dot" style="background:#d97757"></span><span>Approve: run_full_train.sh (40m)</span></div>
      <div class="w-row"><span class="w-dot" style="background:#2e5f7a"></span><span>Confirm: Dentist follow-up 10:00</span></div>
    </div></div>
    <div class="wcard"><div class="w-en"><h4>Schedule <span class="w-badge">3</span></h4>
      <div class="w-row"><span class="w-dot" style="background:#266b44"></span><span>09:30 Group meeting · Paper-A</span></div>
      <div class="w-row"><span class="w-dot" style="background:#d97757"></span><span>14:00 Rebuttal sync (overlap)</span></div>
      <div class="w-row"><span class="w-dot" style="background:#73706a"></span><span>15:00 Eval environment check</span></div>
    </div></div>
    `}
    <div class="pet-card">
      <div style="width:94px;overflow:hidden;margin-top:8px">${petSvgRaw}</div>
      <div class="pet-copy">
        <h4>${L('桌面菜单栏与灵猫桌宠', 'Menu Bar & Desktop Pet')}</h4>
        <p>${L('轻量提醒角标、全局速记快捷键（⌘⇧Space）与低打扰桌宠陪伴', 'Quiet tray alerts, global Quick Capture (⌘⇧Space), and an edge-peeking pet')}</p>
      </div>
    </div>
  </div>
  <div class="cap-tag">
    <div class="t1">${L('桌面端 · 手机客户端 · 桌面小组件 · 7×24 服务端', 'Desktop · iOS & Android · Home Widgets · 24/7 Server')}</div>
    <div class="t2">${L('macOS / Windows / Linux / iOS / Android 正式打包 · 浅色与深色主题', 'Official installers across every platform · Light & dark themes')}</div>
  </div>
</body></html>`)
    await showcasePage.waitForTimeout(250)
    await showcasePage.screenshot({ path: path.join(SHOTS_OUT, `all-devices-showcase-${lang}.jpg`), type: 'jpeg', quality: 91 })
    await showcasePage.close()

    // 2. Promo Video Intro & Outro Slates (1920x1080 @1x -> PNGs for FFmpeg promo stitcher)
    const slatePage = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 })
    await slatePage.setContent(`<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1920px; height: 1080px; background: #faf8f5;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif; color: #171717;
  }
  .logo-row { display: flex; align-items: center; gap: 22px; margin-bottom: 28px; }
  .logo-row img { width: 88px; height: 88px; border-radius: 22px; box-shadow: 0 14px 36px rgba(23,23,23,.12); }
  .logo-row span { font-size: 60px; font-weight: 600; letter-spacing: -0.03em; }
  h2 { font-size: 38px; font-weight: 500; color: #2b2a28; margin-bottom: 18px; letter-spacing: -0.015em; }
  p { font-size: 22px; color: #6f6c66; max-width: 1100px; text-align: center; line-height: 1.6; }
  .pills { display: flex; gap: 14px; margin-top: 38px; }
  .pill { padding: 10px 20px; border-radius: 999px; background: #fff; border: 1px solid #dfd9ce; font-size: 17px; color: #4a4845; box-shadow: 0 4px 14px rgba(0,0,0,.04); }
</style></head>
<body>
  <div class="logo-row"><img src="${logoB64}" /><span>AnywhereAI</span></div>
  <h2>${L('不用再一个个盯 AI 窗口了——你的个人 AI 总管', 'Stop juggling AI tabs. Meet your personal AI chief.')}</h2>
  <p>${L('把日常信息源、分级项目会话、多台设备上的 Work Agents 与 Markdown 文档库收进同一个开源自托管平台', 'External sources, tiered project sessions, your local work agents, and a synced Markdown vault — in one open-source, self-hosted place.')}</p>
  <div class="pills">
    <span class="pill">${L('分级路由 × 收件箱验收', 'Tiered Routing & Inbox Review')}</span>
    <span class="pill">${L('7×24 外部信源监控', '24/7 Source Monitoring')}</span>
    <span class="pill">${L('多端 Work Agents', 'Multi-Device Work Agents')}</span>
    <span class="pill">${L('多端 Markdown 文档库', 'Synced Markdown Vault')}</span>
  </div>
</body></html>`)
    await slatePage.waitForTimeout(200)
    await slatePage.screenshot({ path: path.join(FRAME_ROOT, 'slate-intro.png') })

    await slatePage.setContent(`<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1920px; height: 1080px; background: #141414;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif; color: #f2f1ee;
  }
  .logo-row { display: flex; align-items: center; gap: 20px; margin-bottom: 24px; }
  .logo-row img { width: 76px; height: 76px; border-radius: 18px; }
  .logo-row span { font-size: 52px; font-weight: 600; letter-spacing: -0.025em; }
  .sub { font-size: 24px; color: #a7a49e; margin-bottom: 42px; }
  .agents { display: flex; flex-wrap: wrap; justify-content: center; gap: 14px; max-width: 1220px; margin-bottom: 18px; }
  .ag {
    display: flex; align-items: center; gap: 10px; padding: 12px 20px; border-radius: 12px;
    background: #1f1f22; border: 1px solid #34343a; font-size: 18px; font-weight: 500;
  }
  .ag img { width: 22px; height: 22px; }
  .acp { font-size: 16px; color: #8c8982; margin-bottom: 44px; }
  .arch {
    display: flex; gap: 24px; margin-bottom: 44px;
  }
  .box {
    padding: 18px 28px; border-radius: 14px; background: #1b1b1e; border: 1px solid #34343a; text-align: left; width: 420px;
  }
  .box b { color: #e08364; font-size: 17px; display: block; margin-bottom: 6px; }
  .box span { font-size: 15.5px; color: #c4c2bd; line-height: 1.5; }
  .dl { font-size: 20px; color: #f2f1ee; padding: 12px 28px; border-radius: 999px; background: #d97757; font-weight: 600; }
</style></head>
<body>
  <div class="logo-row"><img src="${logoB64}" /><span>AnywhereAI</span></div>
  <div class="sub">${L('开源 · 自托管 · Apache 2.0', 'Open-Source · Self-Hosted · Apache 2.0')}</div>
  <div class="agents">
    <div class="ag"><img src="${brandB64('claude-color.svg')}" />Claude Code</div>
    <div class="ag"><img src="${brandB64('codex-color.svg')}" />OpenAI Codex</div>
    <div class="ag"><img src="${brandB64('cursor.svg')}" style="filter:invert(1)" />Cursor</div>
    <div class="ag"><img src="${brandB64('antigravity-color.svg')}" />Antigravity</div>
    <div class="ag"><img src="${brandB64('deepseek-color.svg')}" />DeepSeek Harness</div>
    <div class="ag"><img src="${brandB64('codebuddy-color.svg')}" />CodeBuddy</div>
  </div>
  <div class="acp">${L('以上 6 款已完成实测接入 · 其他支持 ACP 协议的 Agent 理论兼容', '6 tested work agents · other ACP CLI agents compatible in theory')}</div>
  <div class="arch">
    <div class="box"><b>${L('7×24 服务端（推荐部署在 Linux 服务器）', '24/7 Server (Recommended on Linux)')}</b><span>${L('常驻运行总管、项目管家、外部信源监控与多端 Markdown 文档库', 'Runs Chief, Project Bots, source monitors & synced Markdown vault')}</span></div>
    <div class="box"><b>${L('全端客户端（macOS · Win · Linux · iOS · Android）', 'Clients (macOS · Win · Linux · iOS · Android)')}</b><span>${L('既是交互前端，也是把各电脑上的 Work Agents 接入服务端的节点', 'Your UI everywhere + the local node connecting your Work Agents')}</span></div>
  </div>
  <div class="dl">github.com/Fanzy27/AnywhereAI/releases</div>
</body></html>`)
    await slatePage.waitForTimeout(200)
    await slatePage.screenshot({ path: path.join(FRAME_ROOT, 'slate-outro.png') })
    await slatePage.close()

    // 3. Copy fresh primary screenshots (use EN for default screenshots/ and keep mobile-showcase updated!)
    if (lang === 'en') {
      for (const [src, dst] of [
        ['shot-today-light.jpg', 'today-light.jpg'],
        ['shot-inbox-light.jpg', 'inbox-light.jpg'],
        ['shot-chat-dark.jpg', 'chat-dark.jpg'],
        ['shot-docs-light.jpg', 'docs-light.jpg'],
        ['shot-calendar-light.jpg', 'calendar-light.jpg'],
      ]) {
        fs.copyFileSync(path.join(FRAME_ROOT, src), path.join(SHOTS_OUT, dst))
      }
    }
    // Also copy clean poster images for each clip directly into docs/assets/readme/demos/
    for (const clip of ['routing-and-acceptance', 'source-monitoring', 'multi-agent-devices', 'markdown-vault']) {
      const pSrc = path.join(FRAME_ROOT, clip, 'poster.jpg')
      if (fs.existsSync(pSrc)) {
        fs.copyFileSync(pSrc, path.join(DEMOS_OUT, `${clip}-${lang}.poster.jpg`))
      }
    }
    // Preserve the newer audio hero promo poster generated by render-hero-promo.mjs unless --with-hero is passed.
    if (process.argv.includes('--with-hero')) {
      fs.copyFileSync(path.join(FRAME_ROOT, 'shot-inbox-light.jpg'), path.join(DEMOS_OUT, `hero-loop-${lang}.poster.jpg`))
    }

    console.log(`[studio:${lang}] capture complete! Frames in ${FRAME_ROOT}`)
  } finally {
    for (const d of devices) d.close()
    await browser.close().catch(() => {})
    await new Promise<void>((r) => webProxy.close(() => r()))
    await core.stop().catch(() => {})
    await pg.stop().catch(() => {})
    await fsp.rm(tmpData, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch((err) => {
  console.error('[studio fatal]', err)
  process.exit(1)
})
