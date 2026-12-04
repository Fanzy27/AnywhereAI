// Captures crisp high-DPI screenshots of the LATEST production Web UI (web/dist)
// against an ephemeral @anywhereai/core Hub for the redesigned hero promo trailer.
// Usage: node scripts/readme-demos/capture-promo-ui.ts --lang zh|en
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createServer as createNetServer } from 'node:net'
import { chromium } from 'playwright-core'
import { WebSocket } from 'ws'
import { packDocs, requiredGuides } from '@anywhereai/docs'
import { createRootLogger } from '../../server/core/src/util/logger.ts'
import { startEmbedded } from '../../server/core/src/db/embedded.ts'
import { Db } from '../../server/core/src/db/pool.ts'
import { bootCore } from '../../server/core/src/boot.ts'
import { loadConfig } from '../../server/core/src/config.ts'
import { commit } from '../../server/core/src/docs/commit.ts'
import { buildWindows, claimWindow } from '../../server/core/src/extract/windows.ts'
import {
  buildVaultBodies,
  makeBenchmarkChartHtml,
  type DemoLang,
} from './studio-content.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(__dirname, '../..')
const WEB_DIST = path.join(REPO, 'web/dist')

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

const OUT_DIR = path.join('/tmp', 'aa-promo-ui', lang)
fs.rmSync(OUT_DIR, { recursive: true, force: true })
fs.mkdirSync(OUT_DIR, { recursive: true })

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
        else p.rej(new Error(`${f.error?.code ?? 'ERR'}: ${f.error?.message ?? 'rpc failed'}`))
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
        res: (v) => { clearTimeout(t); res(v) },
        rej: (e) => { clearTimeout(t); rej(e) },
      })
      this.ws.send(JSON.stringify({ type: 'request', id, method, params }))
    })
  }

  close() {
    try { this.ws.close() } catch { /* ignore */ }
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
    base, token, 'POST', '/api/v1/mcp',
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    extraHeaders,
  )
  if (body?.result?.structuredContent !== undefined) return body.result.structuredContent
  const text = body?.result?.content?.[0]?.text
  return typeof text === 'string' ? JSON.parse(text) : body
}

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

async function main() {
  const corePort = await freePort()
  const uiPort = await freePort()
  const tmpData = await fsp.mkdtemp(path.join(os.tmpdir(), `aa-promo-${lang}-`))
  const adminToken = 'aa-admin-' + randomBytes(20).toString('base64url')
  const coreBase = `http://127.0.0.1:${corePort}`
  const uiBase = `http://127.0.0.1:${uiPort}`

  console.log(`[capture:${lang}] booting ephemeral core :${corePort}, ui :${uiPort}`)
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
    // 1. Render crisp Benchmark Chart PNG
    const chartPage = await browser.newPage({ viewport: { width: 1120, height: 580 }, deviceScaleFactor: 2 })
    await chartPage.setContent(makeBenchmarkChartHtml(lang))
    await chartPage.waitForTimeout(150)
    const chartPng = await chartPage.screenshot({ type: 'png' })
    fs.writeFileSync(path.join(OUT_DIR, 'chart-benchmark.png'), chartPng)
    await chartPage.close()

    // 2. Pair roles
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

    const webClient = await pairRole('client', 'promo-web', 'macos')
    const monPair = await pairRole('client', 'monitor-agent', 'linux', { agent: true, agentId: 'bot_monitor' })
    const hubDevPair = await pairRole('device', 'hub-server', 'linux')
    const macDevPair = await pairRole('device', 'macbook-pro', 'macos')
    const pcDevPair = await pairRole('device', 'office-pc', 'windows')

    // 3. Seed Vault docs (crisp & clean!)
    const v = buildVaultBodies(lang)
    const pack = packDocs('researcher', lang)
    const docDeps = {
      db: core.db,
      log,
      emit: () => {},
      approvals: undefined as any,
      tokenize: (s: string) => s.split(/\s+/).filter(Boolean),
    }

    const commitDocs = async (session: string, summary: string, writes: Array<{ path: string; body: string }>) => {
      const appr = await api(coreBase, adminToken, 'POST', '/api/v1/docs/approvals', {
        session,
        items: writes.map((w) => ({ path: w.path, body: w.body })),
      })
      await api(coreBase, adminToken, 'POST', '/api/v1/docs/commit', {
        session, lang, summary, writes, approvalToken: appr.token,
      })
    }

    await commitDocs('system', 'Apply researcher starter pack', pack.map((d) => ({ path: d.path, body: d.body })))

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

    await commitDocs('ui', 'Seed workspace docs', [
      { path: `calendar/${v.mKey}`, body: v.calendarMd },
      { path: 'inbox/tasks', body: v.tasksMd },
      { path: 'projects/paper-a', body: v.paperAMd },
      { path: 'projects/eval-infra', body: v.evalInfraMd },
      { path: 'people/alex', body: v.personMd },
      { path: 'knowledge/reading-list', body: v.readingMd },
      { path: 'sealed/personal-notes', body: v.sealedMd },
      { path: 'projects/paper-a/cross-exp-report.html', body: v.reportHtml },
    ])

    // Agent-authored log so Undo & AI badge show cleanly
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
        summary: L('写入交叉实验对比图表与结论', 'Logged cross-experiment chart & findings'),
        writes: [{ path: 'projects/paper-a/log', body: v.paperALogMd }],
      },
      docDeps,
    )
    if (!logRes.ok) {
      await commitDocs('ui', 'Log results', [{ path: 'projects/paper-a/log', body: v.paperALogMd }])
    }

    // 4. Connect simulated Device Nodes with FULL file RPC handlers so NEW Workspace Inspector works!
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
    hubNode.handlers.set('node.bot.create', (p: any) => ({
      agent: {
        id: createdProjectBotId,
        name: p.name ?? L('论文项目 A 管家', 'Paper-A Bot'),
        kind: 'server-bot',
        engine: { runtime: 'dsh', model: 'deepseek-v4' },
        state: 'ready',
        capabilities: baseCaps,
      },
    }))
    hubNode.handlers.set('node.session.open', (p: any) => ({
      session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'you', writes: Boolean(p.writes) },
    }))
    hubNode.handlers.set('node.session.list', () => ({ sessions: [] }))
    hubNode.handlers.set('node.subagent.list', () => ({ supported: false, subagents: [] }))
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

    // MacBook Pro node with full file handlers for Scheme-B Workspace Inspector!
    const macNode = await SimDevice.connect(corePort)
    devices.push(macNode)
    const nowMs = Date.now()
    macNode.handlers.set('node.workspace.list', () => ({
      workspaces: [
        { path: '/Users/dev/code/paper-a', name: 'paper-a' },
        { path: '/Users/dev/code/eval-infra', name: 'eval-infra' },
      ],
    }))
    macNode.handlers.set('node.workspace.browse', (p: any) => ({
      path: p.path ?? '/Users/dev/code/paper-a',
      parent: '/Users/dev/code',
      entries: [
        { name: 'configs', path: '/Users/dev/code/paper-a/configs', isDir: true },
        { name: 'eval', path: '/Users/dev/code/paper-a/eval', isDir: true },
        { name: 'tests', path: '/Users/dev/code/paper-a/tests', isDir: true },
        { name: 'run_cross.sh', path: '/Users/dev/code/paper-a/run_cross.sh', isDir: false, size: 280 },
        { name: 'README.md', path: '/Users/dev/code/paper-a/README.md', isDir: false, size: 120 },
      ],
    }))
    macNode.handlers.set('node.file.list', (p: any) => {
      const dirPath = p.path ?? '/Users/dev/code/paper-a'
      if (dirPath.endsWith('/configs')) {
        return {
          path: dirPath,
          entries: [{ name: 'cross.yaml', kind: 'file', size: 186, mtimeMs: nowMs }],
          truncated: false,
        }
      }
      if (dirPath.endsWith('/eval')) {
        return {
          path: dirPath,
          entries: [
            { name: 'runner.py', kind: 'file', size: 4210, mtimeMs: nowMs },
            { name: 'metrics.py', kind: 'file', size: 2180, mtimeMs: nowMs },
          ],
          truncated: false,
        }
      }
      return {
        path: dirPath,
        entries: [
          { name: 'configs', kind: 'dir', mtimeMs: nowMs },
          { name: 'eval', kind: 'dir', mtimeMs: nowMs },
          { name: 'tests', kind: 'dir', mtimeMs: nowMs },
          { name: 'run_cross.sh', kind: 'file', size: VIRTUAL_FILES['/Users/dev/code/paper-a/run_cross.sh'].length, mtimeMs: nowMs },
          { name: 'README.md', kind: 'file', size: VIRTUAL_FILES['/Users/dev/code/paper-a/README.md'].length, mtimeMs: nowMs },
        ],
        truncated: false,
      }
    })
    macNode.handlers.set('node.file.stat', (p: any) => {
      const fpath = p.path?.startsWith('/') ? p.path : `/Users/dev/code/paper-a/${p.path}`
      const text = VIRTUAL_FILES[fpath] ?? VIRTUAL_FILES['/Users/dev/code/paper-a/run_cross.sh']
      return { path: fpath, kind: 'file', size: Buffer.byteLength(text, 'utf8'), mtimeMs: nowMs, mimeType: 'text/plain' }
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
        mtimeMs: nowMs,
        eof: off + slice.length >= buf.length,
        contentBase64: slice.toString('base64'),
      }
    })
    macNode.handlers.set('node.agent.catalog', (p: any) => {
      if (p.agentId === 'ag_mac_claude') {
        return {
          agentId: p.agentId,
          models: [
            { id: 'claude-opus-4-5', name: 'Claude Opus 4.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
            { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
          ],
          defaultModel: 'claude-sonnet-4-5',
          modes: [
            { id: 'default', name: L('默认', 'Default') },
            { id: 'plan', name: L('规划模式', 'Plan') },
            { id: 'acceptEdits', name: L('自动编辑', 'Accept Edits') },
          ],
          defaultModeId: 'acceptEdits',
          commands: [
            { name: 'review', description: L('审查当前改动', 'Review changes') },
            { name: 'compact', description: L('压缩上下文', 'Compact context') },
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
    macNode.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
    macNode.handlers.set('node.session.list', () => ({ sessions: [] }))
    macNode.handlers.set('node.subagent.list', () => ({ supported: false, subagents: [] }))
    macNode.handlers.set('node.session.configure', () => ({ ok: true }))

    await macNode.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: macDevPair.deviceToken,
      client: { kind: 'node', version: '0.1.0' },
      node: {
        device: { id: macDevPair.deviceId, name: L('MacBook Pro', 'MacBook Pro'), platform: 'macos', os: { name: 'macos' }, app: { name: 'AnywhereAI', version: '0.1.0' } },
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

    // Office Windows PC node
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
    pcNode.handlers.set('node.subagent.list', () => ({ supported: false, subagents: [] }))
    pcNode.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
    await pcNode.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: pcDevPair.deviceToken,
      client: { kind: 'node', version: '0.1.0' },
      node: {
        device: { id: pcDevPair.deviceId, name: L('办公室 PC', 'Office PC'), platform: 'windows', os: { name: 'windows' }, app: { name: 'AnywhereAI', version: '0.1.0' } },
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

    // 5. Create Managed Project "Paper-A" with Project Bot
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
        device: { id: hubDevPair.deviceId, name: L('7×24 云端服务端', '24/7 Server'), platform: 'linux', os: { name: 'linux' }, app: { name: 'AnywhereAI', version: '0.1.0' } },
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

    // 6. Seed crisp, scannable sessions (NO walls of text! IDLE state so new Composer shows!)
    const now = Date.now()
    const makeEvents = (sid: string, list: Array<Record<string, unknown>>) =>
      list.map((ev, i) => ({
        sessionId: sid,
        agentPath: [],
        receivedAt: now - (list.length - i) * 30_000,
        source: { streamId: sid, seq: i + 1, index: 0 },
        ...ev,
      }))

    // Session 1: Paper-A Bot (crisp & punchy!)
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
          input: L('跑一下审稿人 2 的交叉实验并生成对比报告。', 'Run the cross experiment for Reviewer 2 and build a comparison report.'),
          inputId: 'u_pb_1',
          evidence: 'conversation',
        },
        {
          kind: 'tool_call_started',
          callId: 'tc_pb_1',
          tool: 'session_list',
          toolKind: 'search',
          title: L('匹配历史会话 · paper-a/eval', 'Match past session · paper-a/eval'),
        },
        {
          kind: 'tool_call_ended',
          callId: 'tc_pb_1',
          result: 'ok',
          content: [{ type: 'text', text: 'eval/runner.py · configs/cross.yaml' }],
        },
        {
          kind: 'tool_call_started',
          callId: 'tc_pb_2',
          tool: 'agent_send',
          toolKind: 'other',
          title: L('派单 MacBook Pro · Claude Code', 'Dispatch MacBook Pro · Claude Code'),
        },
        {
          kind: 'tool_call_ended',
          callId: 'tc_pb_2',
          result: 'ok',
          content: [{ type: 'text', text: 'ses_mac_cc_cross' }],
        },
        {
          kind: 'text_delta',
          messageId: 'm_pb_1',
          text: L(
            '实验已跑完并送进**收件箱**验收：\n\n- **平均通过率**：**76.3%**（+4.8%）\n- **P95 延迟**：**1.42s**（-18%）\n- **校验**：14/14 全部通过',
            'Finished and sent to **Inbox** for review:\n\n- **Pass rate**: **76.3%** (+4.8%)\n- **P95 latency**: **1.42s** (-18%)\n- **Checks**: 14/14 passed',
          ),
        },
        { kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } },
      ]),
    })

    // Session 2: MacBook Pro · Claude Code (IDLE so the BRAND-NEW compact Composer + Scheme-B Inspector BOTH shine!)
    await macNode.rpc('core.session.upsert', {
      session: {
        id: 'ses_mac_cc_cross',
        agentId: 'ag_mac_claude',
        title: L('交叉实验与延迟验证', 'Cross experiment & latency'),
        cwd: '/Users/dev/code/paper-a',
        state: 'idle',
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
            '运行 200 样本/组交叉实验（seed=42），验证 P95 延迟并输出 HTML 对比报告。',
            'Run 200-sample cross experiment (seed=42), verify P95 latency, and emit HTML report.',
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
          locations: [{ path: '/Users/dev/code/paper-a/run_cross.sh', line: 4 }],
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
          content: [{ type: 'text', text: '14 passed in 4.21s · Pass rate 76.3% (+4.8%) · P95 1.42s (-18%)' }],
        },
        {
          kind: 'text_delta',
          messageId: 'm_cc_1',
          text: L(
            '已完成 4 组交叉实验与延迟复核：\n\n- **通过率**：76.3%（**+4.8%** vs Baseline）\n- **P95 延迟**：1.42s（**-18%**）\n- 交互式报告与对比图已交给项目管家送进**收件箱**。',
            'Completed all 4 cross-experiment splits:\n\n- **Pass rate**: 76.3% (**+4.8%** vs Baseline)\n- **P95 latency**: 1.42s (**-18%**)\n- Interactive report & chart delivered to **Inbox** via Paper-A Bot.',
          ),
        },
        {
          kind: 'usage',
          usage: { context: { tokens: 38400, contextWindow: 200000, percent: 19.2 } },
        },
        { kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } },
      ]),
    })

    // Session 3: Office PC · OpenAI Codex
    await pcNode.rpc('core.session.upsert', {
      session: {
        id: 'ses_pc_codex_base',
        agentId: 'ag_pc_codex',
        title: L('Baseline v1 对照回归', 'Baseline v1 regression'),
        cwd: 'D:\\repos\\paper-a',
        state: 'idle',
        startedBy: 'chief',
        writes: true,
      },
    })
    await api(coreBase, adminToken, 'PATCH', '/api/v1/sessions/ses_pc_codex_base/project', { project_id: projectId }).catch(() => {})

    // 7. Create REAL Inbox Acceptance Card (crisp, scannable, chart + HTML report!)
    await mcpCall(
      coreBase,
      projectBotPair.deviceToken,
      'review_request',
      {
        todo: 'td_cross_exp',
        title: L('交叉实验验证报告已就绪', 'Cross-experiment report ready'),
        context: L(
          'MacBook Pro · Claude Code 与办公室 PC · Codex 已完成 4 组对比。',
          'MacBook Pro · Claude Code & Office PC · Codex completed all 4 splits.',
        ),
        criteria: [
          L('平均通过率 76.3%（+4.8%）', 'Mean pass rate 76.3% (+4.8%)'),
          L('P95 延迟 1.42s（-18%）· 14/14 通过', 'P95 latency 1.42s (-18%) · 14/14 pass'),
        ],
        result: L(
          '全部 14 项检查通过。可直接预览交互式 HTML 报告与对比图，点「接受通过」自动完成待办。',
          'All 14 checks passed. Preview the HTML report & chart below, then click Accept.',
        ),
        session: 'ses_mac_cc_cross',
        docs: [{ path: 'projects/paper-a/cross-exp-report.html', title: L('Paper-A 交叉实验验证报告 (HTML)', 'Paper-A Cross-Experiment Report (HTML)') }],
        images: [{ attachment_id: chartAttId, caption: L('Baseline v1 vs Cross-Exp v2', 'Baseline v1 vs Cross-Exp v2') }],
        request_id: 'promo-acc-cross-01',
      },
      { 'x-anywhere-bot-id': projectBotId },
    )

    // 8. Seed a clean Clinic SMS candidate so Inbox list looks alive & balanced
    for (const toolName of ['source_window_get', 'source_query', 'source_windows_list', 'candidate_write', 'window_skip', 'notify_anywhere']) {
      await core.db.query(
        `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ('bot_monitor', $1, true, $2) ON CONFLICT (agent_id, tool) DO UPDATE SET allowed = true`,
        [toolName, Date.now()],
      )
    }
    const clinicTarget = { id: 'sms_clinic', kind: 'person' as const, label: L('仁和口腔', 'City Dental') }
    const srcClinic = await api(coreBase, adminToken, 'POST', '/api/v1/sources', {
      name: L('短信 · 口腔诊所', 'SMS · Dental Clinic'),
      kind: 'webhook',
      placement: 'bridge',
      cloudAnalysis: true,
      monitoring: { mode: 'selected', targets: [{ ...clinicTarget, enabled: true, note: '' }] },
    })
    await api(coreBase, srcClinic.token, 'POST', '/api/v1/ingest/events', {
      events: [{
        externalId: 'sms_1',
        occurredAt: new Date(Date.now() - 3600_000).toISOString(),
        kind: 'message',
        actor: clinicTarget.label,
        conversation: L('诊所通知', 'Clinic SMS'),
        subject: clinicTarget,
        text: L(`提醒：牙科复诊时间 ${v.d2} 10:00。`, `Reminder: dental follow-up ${v.d2} at 10:00.`),
      }],
    })
    await buildWindows(core.db, { idleMinutes: 10 }, Date.now())
    const win = await claimWindow(core.db, Date.now())
    if (win) {
      const got = await mcpCall(coreBase, monPair.deviceToken, 'source_window_get', { window: win.id }, { 'x-anywhere-bot-id': 'bot_monitor' })
      const ev0 = got?.events?.[0]
      if (ev0) {
        const calDoc = await core.db.query<{ revision: number }>(`SELECT revision FROM documents WHERE path = $1`, [`calendar/${v.mKey}`])
        await mcpCall(
          coreBase, monPair.deviceToken, 'candidate_write',
          {
            window: win.id,
            candidates: [{
              kind: 'doc_patch',
              title: L(`${v.d2} 10:00 牙医复诊写入日历`, `Add Dentist (${v.d2} 10:00) to Calendar`),
              confidence: 0.95,
              why: L('诊所短信确认，无日程冲突', 'Confirmed via SMS, no overlap'),
              target: { path: `calendar/${v.mKey}`, section: L('## 日程', '## Events'), base_revision: calDoc.rows[0]?.revision ?? 1 },
              patch: { op: 'append', text: L(`- ${v.d2} 10:00-11:00 牙医复诊`, `- ${v.d2} 10:00-11:00 Dentist follow-up`) },
              evidence: [{ sourceId: srcClinic.source.id, externalId: ev0.id, quote: ev0.text }],
            }],
          },
          { 'x-anywhere-bot-id': 'bot_monitor' },
        )
      }
    }

    // Helper: open authenticated page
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
      await page.waitForTimeout(2200)
      return { ctx, page }
    }

    // === A. LIGHT DESKTOP CAPTURES (1320 x 820 @2x — ideal crisp framing!) ===
    const { ctx: lCtx, page: lPage } = await openAppPage({ width: 1320, height: 820, dpr: 2, theme: 'light' })

    // 1. Today (dismiss the transient toast so the sleek new week calendar strip is 100% unobstructed)
    await lPage.evaluate(() => { location.hash = '#/today' })
    await lPage.waitForTimeout(1400)
    const markReadBtn = lPage.locator(`button:visible:has-text("${L('标为已读', 'Mark read')}"), button:visible:has-text("×")`).first()
    if (await markReadBtn.count()) {
      await markReadBtn.click({ timeout: 2500 }).catch(() => {})
      await lPage.waitForTimeout(450)
    }
    await lPage.screenshot({ path: path.join(OUT_DIR, 'ui-today-light.png') })

    // 2. Inbox Acceptance Card
    await lPage.evaluate(() => { location.hash = '#/inbox' })
    await lPage.waitForTimeout(1400)
    const accRow = lPage.locator(`.inbox-qrow:visible:has-text("${L('交叉实验', 'Cross-experiment')}")`).first()
    if (await accRow.count()) {
      await accRow.click({ timeout: 5000 }).catch(() => {})
      await lPage.waitForTimeout(900)
    }
    await lPage.screenshot({ path: path.join(OUT_DIR, 'ui-inbox-acceptance.png') })

    // 3. Inbox with Inline HTML Report open!
    const htmlBtn = lPage.locator(`button:visible:has-text("HTML"), button:visible:has-text("${L('验证报告 (HTML)', 'Report (HTML)')}")`).first()
    if (await htmlBtn.count()) {
      await htmlBtn.click({ timeout: 5000 }).catch(() => {})
      await lPage.waitForTimeout(1400)
      await lPage.screenshot({ path: path.join(OUT_DIR, 'ui-inbox-html.png') })
    }

    // 4. Docs Markdown Vault (with embedded chart + AI Undo!)
    await lPage.evaluate(() => { location.hash = '#/docs/projects/paper-a/log' })
    await lPage.waitForTimeout(1400)
    await lPage.screenshot({ path: path.join(OUT_DIR, 'ui-docs-vault.png') })

    await lCtx.close()

    // === B. DARK DESKTOP WORKBENCH (LATEST NEW COMPOSER + NEW SCHEME-B MULTI-TAB INSPECTOR!) ===
    const { ctx: dCtx, page: dPage } = await openAppPage({ width: 1440, height: 860, dpr: 2, theme: 'dark' })
    await dPage.evaluate(() => { location.hash = '#/chat/ses_mac_cc_cross' })
    await dPage.waitForTimeout(1800)

    // Dismiss any top-right notification toast
    const dToast = dPage.locator('.notif-toast button, [class*="toast"] button').first()
    if (await dToast.count()) await dToast.click({ timeout: 1500 }).catch(() => {})

    // Open the NEW multi-tab Workspace Inspector via inline `+3 -3` diff card (auto-expands run_cross.sh colored diff!)
    const diffSummary = dPage.locator(`button:visible:has-text("${L('个文件改动', 'file changed')}"), button:visible:has-text("+3")`).first()
    if (await diffSummary.count()) {
      await diffSummary.click({ timeout: 4000 }).catch(() => {})
      await dPage.waitForTimeout(900)
    }
    // Ensure diff is expanded (only click if aria-expanded="false")
    const collapsedDiff = dPage.locator('[data-testid="inspector-changes"] button[aria-expanded="false"]').first()
    if (await collapsedDiff.count()) {
      await collapsedDiff.click({ timeout: 3000 }).catch(() => {})
      await dPage.waitForTimeout(700)
    }
    await dPage.screenshot({ path: path.join(OUT_DIR, 'ui-chat-dark-workbench.png') })
    await dCtx.close()

    // === C. MOBILE COMPANION (LATEST 2-ROW PHONE COMPOSER & INBOX!) ===
    const { ctx: mLCtx, page: mLPage } = await openAppPage({ width: 390, height: 844, dpr: 3, theme: 'light', isMobile: true })
    await mLPage.evaluate(() => { location.hash = '#/inbox' })
    await mLPage.waitForTimeout(1400)
    await mLPage.screenshot({ path: path.join(OUT_DIR, 'ui-mobile-inbox.png') })
    const mAcc = mLPage.locator(`:visible:has-text("${L('交叉实验验证报告', 'Cross-experiment report')}")`).last()
    if (await mAcc.count()) {
      await mAcc.click({ timeout: 4000 }).catch(() => {})
      await mLPage.waitForTimeout(1100)
      await mLPage.screenshot({ path: path.join(OUT_DIR, 'ui-mobile-acceptance.png') })
    }
    await mLCtx.close()

    const { ctx: mDCtx, page: mDPage } = await openAppPage({ width: 390, height: 844, dpr: 3, theme: 'dark', isMobile: true })
    await mDPage.evaluate(() => { location.hash = '#/chat/ses_pbot_pa' })
    await mDPage.waitForTimeout(1400)
    await mDPage.screenshot({ path: path.join(OUT_DIR, 'ui-mobile-chat-dark.png') })
    await mDCtx.close()

    // === D. DESKTOP TRAY POPOVER ===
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
                  snippet: langVal === 'zh' ? '论文项目 A 管家 · HTML 报告' : 'Paper-A Bot · HTML report',
                  createdAt: Date.now() - 180_000,
                  read: false,
                  urgent: false,
                },
                {
                  id: 'n2',
                  category: 'approval',
                  title: langVal === 'zh' ? '确认牙医复诊日程' : 'Confirm dentist follow-up',
                  snippet: langVal === 'zh' ? '信息源监控员 · 无时间冲突' : 'Monitor Bot · No conflict',
                  createdAt: Date.now() - 600_000,
                  read: false,
                  urgent: false,
                },
              ],
            })
          }, 50)
        },
        openMain: () => {}, openRoute: () => {}, setNotifyEnabled: () => {}, togglePet: () => {},
        markRead: () => {}, markAllRead: () => {}, refresh: () => {}, dismissAlert: () => {}, quit: () => {},
      }
    }, lang)
    await trayPage.goto(`file://${path.join(REPO, 'desktop/src/tray/tray.html')}`)
    await trayPage.waitForTimeout(450)
    const trayPng = await trayPage.locator('#popover-card').screenshot({ omitBackground: true })
    fs.writeFileSync(path.join(OUT_DIR, 'ui-desktop-tray.png'), trayPng)
    await trayPage.close()

    console.log(`[capture:${lang}] done! saved assets to ${OUT_DIR}`)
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
  console.error('[capture fatal]', err)
  process.exit(1)
})
