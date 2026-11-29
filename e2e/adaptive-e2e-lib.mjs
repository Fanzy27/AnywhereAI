/**
 * Shared real-stack opaque-box E2E harness library for AnywhereAI Adaptive Slash Commands & Attachment Pipeline.
 * Zero-config resolution for playwright-core, Chrome, Electron, and DSH closure; isolated os.tmpdir() trees;
 * real startEmbedded() + bootCore() + DeviceNode + external CLI/DSH fixtures + Playwright Chromium / _electron.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer, request as httpRequest } from 'node:http'
import { fork, execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'

import { bootCore } from '../server/core/src/boot.ts'
import { startEmbedded } from '../server/core/src/db/embedded.ts'
import { Db } from '../server/core/src/db/pool.ts'
import { loadConfig } from '../server/core/src/config.ts'
import { createRootLogger } from '../server/core/src/util/logger.ts'
import { TestDevice } from '../server/core/test/helpers.ts'

import { DeviceNode } from '../node/src/node.ts'
import { DraftEmitter } from '../node/src/adapters/emitter.ts'
import { createClaudeAdapter } from '../node/src/adapters/claude.ts'
import { createCodexAdapter } from '../node/src/adapters/codex.ts'
import { createAcpAdapter } from '../node/src/adapters/acp.ts'
import { fileTokenStore } from '../node/src/link/token-store.ts'
import { HostChannel } from '../agents/runtime/channel.mjs'
import { createDshAdapter } from '../agents/runtime/adapter.mjs'
import { startDshMockLlm } from './fixtures/dsh-mock-llm.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PLATFORM_DIR = resolve(HERE, '..')
export const REPO_ROOT = resolve(PLATFORM_DIR, '..')
export const FIXTURES_DIR = join(HERE, 'fixtures')
export const WEB_DIST_DIR = join(PLATFORM_DIR, 'web', 'dist')
export const DESKTOP_DIR = join(PLATFORM_DIR, 'desktop')
export const MOBILE_DIR = join(PLATFORM_DIR, 'mobile')

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function waitFor(pred, label, timeoutMs = 15_000, intervalMs = 50) {
  const end = Date.now() + timeoutMs
  let lastErr
  while (Date.now() <= end) {
    try {
      const val = await pred()
      if (val) return val
    } catch (e) {
      lastErr = e
    }
    await sleep(intervalMs)
  }
  throw new Error(`timeout (${timeoutMs}ms): ${label}${lastErr ? ` — ${lastErr.message}` : ''}`)
}

// ---------------------------------------------------------------------------
// Zero-Config Dependency & Binary Resolution
// ---------------------------------------------------------------------------

export function resolvePlaywright() {
  const candidates = [
    process.env.AA_BROWSER_TOOLS_MANIFEST,
    join(PLATFORM_DIR, 'package.json'),
    join(PLATFORM_DIR, 'server', 'core', 'package.json'),
    '/tmp/aa-browser-tools/package.json',
  ].filter(Boolean)

  for (const manifest of candidates) {
    if (!existsSync(manifest)) continue
    try {
      const req = createRequire(manifest)
      const pw = req('playwright-core')
      return { pw, manifest, source: manifest }
    } catch {
      try {
        const req = createRequire(manifest)
        const pw = req('playwright')
        return { pw, manifest, source: manifest }
      } catch { /* try next */ }
    }
  }
  throw new Error(`playwright-core not found in any candidate manifest: ${candidates.join(', ')}`)
}

export function resolveChromeBin(pw) {
  const candidates = [
    process.env.AA_CHROME_BIN,
    (() => {
      try {
        return pw?.chromium?.executablePath?.()
      } catch {
        return undefined
      }
    })(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    join(homedir(), 'Library', 'Caches', 'ms-playwright', 'chromium-1255', 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
    join(homedir(), 'Library', 'Caches', 'ms-playwright', 'chromium_headless_shell-1255', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
    join(homedir(), '.cache', 'ms-playwright', 'chromium-1255', 'chrome-linux', 'chrome'),
  ].filter(Boolean)

  for (const bin of candidates) {
    if (existsSync(bin)) return bin
  }
  throw new Error(`No Chrome/Chromium executable found. Checked: ${candidates.join(', ')}`)
}

export function resolveElectronBin() {
  if (process.env.AA_TEST_ELECTRON && existsSync(process.env.AA_TEST_ELECTRON)) {
    return process.env.AA_TEST_ELECTRON
  }
  const desktopPkg = join(DESKTOP_DIR, 'package.json')
  if (!existsSync(desktopPkg)) throw new Error(`Missing ${desktopPkg}`)
  const req = createRequire(desktopPkg)
  const bin = req('electron')
  if (!bin || !existsSync(bin)) throw new Error(`Electron binary missing at ${String(bin)}`)
  return bin
}

export function resolveDshInstall() {
  const candidates = [
    process.env.AA_DSH_INSTALL,
    join(DESKTOP_DIR, 'runtime'),
    join(REPO_ROOT, 'data', 'spike', 'dsh-host'),
  ].filter(Boolean)

  for (const dir of candidates) {
    const nm = join(dir, 'node_modules')
    if (existsSync(join(nm, '@deepseek-ai', 'dsh')) && existsSync(join(nm, 'ds-bot'))) {
      return dir
    }
  }
  throw new Error(`DSH closure (@deepseek-ai/dsh + ds-bot) not found. Checked: ${candidates.join(', ')}`)
}

export function checkPrereqs() {
  const [maj, min] = process.versions.node.split('.').map(Number)
  assert.ok(maj > 24 || (maj === 24 && min >= 9), `Node >= 24.9 required, got ${process.versions.node}`)

  const distDirs = [
    join(PLATFORM_DIR, 'packages', 'protocol', 'dist'),
    join(PLATFORM_DIR, 'server', 'core', 'dist'),
    join(PLATFORM_DIR, 'node', 'dist'),
    join(PLATFORM_DIR, 'agents', 'dist'),
    join(PLATFORM_DIR, 'web', 'dist'),
  ]
  for (const d of distDirs) {
    assert.ok(existsSync(d), `Built dist directory missing: ${d}`)
  }
  assert.ok(existsSync(join(WEB_DIST_DIR, 'index.html')), `Missing ${join(WEB_DIST_DIR, 'index.html')}`)

  const { pw, manifest } = resolvePlaywright()
  const chromeBin = resolveChromeBin(pw)
  const electronBin = resolveElectronBin()
  const dshInstall = resolveDshInstall()

  return {
    nodeVersion: process.versions.node,
    playwrightManifest: manifest,
    chromeBin,
    electronBin,
    dshInstall,
    distDirs,
  }
}

// ---------------------------------------------------------------------------
// Cleanup & Isolation
// ---------------------------------------------------------------------------

export class CleanupStack {
  #tasks = []
  add(label, fn) {
    this.#tasks.push({ label, fn })
  }
  async run() {
    const errors = []
    while (this.#tasks.length > 0) {
      const { label, fn } = this.#tasks.pop()
      try {
        await fn()
      } catch (e) {
        errors.push(`${label}: ${e?.message ?? String(e)}`)
      }
    }
    if (errors.length > 0) {
      throw new Error(`Cleanup errors:\n  ${errors.join('\n  ')}`)
    }
  }
}

export function createIsolatedRoot(prefix = 'aa-adaptive-e2e-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  for (const sub of ['home', 'claude', 'codex', 'dsh', 'vault', 'workspace', 'outside', 'node', 'core-data', 'pg', 'shell', 'logs']) {
    mkdirSync(join(root, sub), { recursive: true })
  }
  return root
}

export function assertNoStrayProcesses(root, baselinePids = new Set()) {
  try {
    const out = execFileSync('ps', ['-eo', 'pid,command'], { encoding: 'utf8' })
    const stray = out
      .split('\n')
      .filter((line) => {
        if (!line.includes(root) || /ps -eo/.test(line)) return false
        const pid = line.trim().match(/^(\d+)\s+/)?.[1]
        return !pid || !baselinePids.has(pid)
      })
    assert.deepEqual(stray, [], `Leaked processes referencing ${root}`)
  } catch (e) {
    if (e instanceof assert.AssertionError) throw e
  }
}

// ---------------------------------------------------------------------------
// Hub & Web Proxy Harnesses
// ---------------------------------------------------------------------------

export async function startHubHarness(root, cleanup) {
  const pg = await startEmbedded({ dir: join(root, 'pg') })
  cleanup.add('pg.stop', () => pg.stop())

  const token = 'test-' + randomBytes(24).toString('hex')
  const logs = []
  const log = createRootLogger({
    level: 'debug',
    destination: {
      write(line) {
        logs.push(line)
        return true
      },
    },
  })

  const cfg = loadConfig({
    AA_ADMIN_TOKEN: token,
    AA_DATA_DIR: join(root, 'core-data'),
    AA_VAULT: join(root, 'vault'),
    AA_HOST: '127.0.0.1',
    AA_PORT: '0',
    AA_RPC_TIMEOUT_MS: '10000',
  })

  const core = await bootCore(cfg, log, new Db(pg.url, log), { tokenizer: false })
  cleanup.add('core.stop', () => core.stop())

  const corePort = core.app.server.address().port
  const baseUrl = `http://127.0.0.1:${corePort}`
  const wsUrl = `ws://127.0.0.1:${corePort}/api/v1/link`

  const http = async (method, path, body, extraHeaders = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
    return { status: res.status, headers: res.headers, body: parsed }
  }

  const uploadAttachment = async ({ buffer, name, mediaType, kind = 'file', sessionId }) => {
    const res = await fetch(`${baseUrl}/api/v1/attachments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': mediaType,
        'x-attachment-name': encodeURIComponent(name),
        'x-attachment-kind': kind,
        ...(sessionId ? { 'x-session-id': sessionId } : {}),
      },
      body: buffer,
    })
    const json = await res.json().catch(() => ({}))
    return { status: res.status, body: json }
  }

  const createPairing = async () => {
    const r = await http('POST', '/api/v1/pairing', { role: 'device', scope: 'write' })
    assert.ok(r.status === 200 || r.status === 201, `pairing failed (${r.status}): ${JSON.stringify(r.body)}`)
    return r.body
  }

  return { pg, core, corePort, baseUrl, wsUrl, token, logs, http, uploadAttachment, createPairing }
}

const MIME_MAP = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.map': 'application/json',
}

export async function startWebProxy(corePort, cleanup, opts = {}) {
  const distDir = opts.distDir ?? WEB_DIST_DIR
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
      if (opts.onApiRequest) {
        const handled = opts.onApiRequest(req, res, url)
        if (handled === true) return
      }
      const up = httpRequest(
        {
          hostname: '127.0.0.1',
          port: corePort,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${corePort}` },
        },
        (r) => {
          res.writeHead(r.statusCode, r.headers)
          r.pipe(res)
        },
      )
      up.on('error', () => res.destroy())
      res.on('close', () => up.destroy())
      req.pipe(up)
      return
    }
    const rel = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)
    const dest = resolve(distDir, `.${rel}`)
    if (!dest.startsWith(distDir)) {
      res.writeHead(403)
      res.end()
      return
    }
    try {
      const buf = readFileSync(dest)
      res.setHeader('content-type', MIME_MAP[extname(dest)] ?? 'application/octet-stream')
      res.end(buf)
    } catch {
      res.writeHead(404)
      res.end()
    }
  })

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  cleanup.add('webProxy.close', () => new Promise((r) => server.close(() => r())))
  const port = server.address().port
  return { server, port, url: `http://127.0.0.1:${port}` }
}

// ---------------------------------------------------------------------------
// Real DeviceNode + External CLI Fixtures + Real DSH Runtime
// ---------------------------------------------------------------------------

export function makeTestSafeStorage(locked = false) {
  const key = Buffer.from('11'.repeat(32), 'hex')
  return {
    isEncryptionAvailable: () => !locked,
    getSelectedStorageBackend: () => 'test',
    encryptString: (s) => {
      const iv = randomBytes(12)
      const c = createCipheriv('aes-256-gcm', key, iv)
      const b = Buffer.concat([c.update(s, 'utf8'), c.final()])
      return Buffer.concat([iv, b, c.getAuthTag()])
    },
    decryptString: (buf) => {
      const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12))
      d.setAuthTag(buf.subarray(buf.length - 16))
      return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8')
    },
  }
}

export async function pairAgentToken(harness, label = 'e2e-dsh-chief', agentId) {
  const pairingRes = await harness.http('POST', '/api/v1/pairing', {
    label,
    role: 'client',
    scope: 'read',
    agent: true,
    ...(agentId ? { agentId } : {}),
  })
  assert.ok(pairingRes.status === 200 || pairingRes.status === 201, `Agent pairing failed: ${JSON.stringify(pairingRes)}`)
  const pairRes = await harness.http('POST', '/api/v1/pair', {
    protocolVersions: ['1.0'],
    pairingCode: pairingRes.body.pairingCode,
    device: {
      id: `local-${label}-${randomBytes(4).toString('hex')}`,
      name: label,
      platform: process.platform === 'darwin' ? 'macos' : 'linux',
      os: { name: process.platform },
      app: { name: 'AnywhereAI-QA', version: '1.0.0' },
    },
    client: { kind: 'web', version: '1.0.0' },
  })
  assert.equal(pairRes.status, 200, `Agent pair exchange failed: ${JSON.stringify(pairRes)}`)
  return pairRes.body.deviceToken
}

export async function startDshRuntime(
  root,
  cleanup,
  { role = 'chief', model = 'native-test', hubUrl, agentToken, monitorBot = '0', reporterBot = '0' } = {},
) {
  const dshInstall = resolveDshInstall()
  const agentsDir = join(PLATFORM_DIR, 'agents')
  const dshRoot = realpathSync(mkdtempSync(join(root, `dsh-run-${role}-`)))
  mkdirSync(join(dshRoot, 'runtime'), { recursive: true })
  cpSync(join(agentsDir, 'runtime'), join(dshRoot, 'runtime'), { recursive: true })
  cpSync(join(agentsDir, 'dist'), join(dshRoot, 'dist'), { recursive: true })
  cpSync(join(agentsDir, 'package.json'), join(dshRoot, 'package.json'))
  if (existsSync(join(agentsDir, 'cordis.patch.yml'))) {
    cpSync(join(agentsDir, 'cordis.patch.yml'), join(dshRoot, 'cordis.patch.yml'))
  }

  const nmDir = join(dshRoot, 'node_modules')
  mkdirSync(nmDir, { recursive: true })
  for (const entry of readdirSync(join(dshInstall, 'node_modules'))) {
    if (entry === '@anywhereai') continue
    symlinkSync(join(dshInstall, 'node_modules', entry), join(nmDir, entry), 'dir')
  }
  const scopeDir = join(nmDir, '@anywhereai')
  mkdirSync(scopeDir, { recursive: true })
  symlinkSync(join(PLATFORM_DIR, 'server', 'core'), join(scopeDir, 'core'), 'dir')
  symlinkSync(join(PLATFORM_DIR, 'packages', 'docs'), join(scopeDir, 'docs'), 'dir')
  symlinkSync(join(PLATFORM_DIR, 'node'), join(scopeDir, 'node'), 'dir')
  symlinkSync(join(PLATFORM_DIR, 'packages', 'protocol'), join(scopeDir, 'protocol'), 'dir')
  const stagedAgentsPkg = join(scopeDir, 'agents')
  mkdirSync(stagedAgentsPkg, { recursive: true })
  cpSync(join(agentsDir, 'package.json'), join(stagedAgentsPkg, 'package.json'))
  cpSync(join(agentsDir, 'dist'), join(stagedAgentsPkg, 'dist'), { recursive: true })
  if (existsSync(join(agentsDir, 'cordis.patch.yml'))) {
    cpSync(join(agentsDir, 'cordis.patch.yml'), join(stagedAgentsPkg, 'cordis.patch.yml'))
  }

  const llm = await startDshMockLlm()
  cleanup.add(`dshMockLlm(${role}).close`, () => llm.close())

  const logs = []
  const messages = []
  const env = {
    PATH: process.env.PATH,
    HOME: join(root, 'home'),
    DSH_HOME: join(root, 'dsh'),
    AA_HOME: dshRoot,
    AA_VAULT: join(root, 'vault'),
    AA_DSH_ROLE: role,
    AA_DSH_INSTALL_ANCHOR: join(dshInstall, 'package.json'),
    AA_MODEL_PROVIDER: 'custom',
    AA_MODEL_ID: model,
    AA_MODEL_PROTOCOL: 'openai-completions',
    AA_MODEL_BASE_URL: llm.baseUrl,
    AA_MODEL_API_KEY: 'mock-only',
    ...(hubUrl ? { ANYWHERE_HUB_URL: hubUrl } : {}),
    ...(agentToken ? { ANYWHERE_AGENT_TOKEN: agentToken } : {}),
    ...(role === 'chief' ? { AA_MONITOR_BOT: monitorBot, AA_REPORTER_BOT: reporterBot } : {}),
  }

  const hostScript = join(dshRoot, 'runtime', 'host.mjs')
  const child = fork(hostScript, [], {
    cwd: join(root, 'workspace'),
    env,
    execArgv: ['--expose-internals'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  child.stdout?.on('data', (c) => logs.push(String(c)))
  child.stderr?.on('data', (c) => logs.push(String(c)))

  const channel = new HostChannel(child, { onMessage: (m) => messages.push(m), bootTimeoutMs: 90_000 })
  cleanup.add(`dshChannel(${role}).dispose`, () => channel.dispose())

  let ready
  try {
    ready = await channel.ready
  } catch (err) {
    await sleep(150)
    const tail = logs.join('').slice(-3000)
    throw new Error(`DSH (${role}) boot failed: ${err?.message ?? String(err)}${tail ? `\n--- host.mjs logs ---\n${tail}` : ''}`)
  }
  return { dshRoot, llm, child, channel, ready, logs, messages }
}

export async function startRealMultiAgentNode(harness, root, cleanup, opts = {}) {
  const enableClaude = opts.claude !== false
  const enableCodex = opts.codex !== false
  const enableAcp = opts.acp !== false
  const enableDshChief = opts.dshChief === true
  const enableDshAgent = opts.dshAgent === true

  const claudeLog = join(root, 'logs', 'claude-wire.jsonl')
  const codexLog = join(root, 'logs', 'codex-wire.jsonl')
  const acpLog = join(root, 'logs', 'acp-wire.jsonl')
  const agents = []

  const claudeEnv = {
    HOME: join(root, 'home'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    AA_CLAUDE_FIXTURE_LOG: claudeLog,
    ...(opts.claudeEnv ?? {}),
  }
  const codexEnv = {
    HOME: join(root, 'home'),
    CODEX_HOME: join(root, 'codex'),
    AA_CODEX_FIXTURE_LOG: codexLog,
    ...(opts.codexEnv ?? {}),
  }
  const acpEnv = {
    HOME: join(root, 'home'),
    AA_ACP_FIXTURE_LOG: acpLog,
    ...(opts.acpImageCap === false ? { AA_ACP_IMAGE_CAP: 'false' } : {}),
    ...(opts.acpCommands ? { AA_ACP_COMMANDS_JSON: JSON.stringify(opts.acpCommands) } : {}),
    ...(opts.acpEnv ?? {}),
  }

  if (enableClaude) {
    agents.push({
      id: opts.claudeId ?? 'claude',
      name: 'Claude Code',
      kind: 'cli',
      adapter: createClaudeAdapter(
        { command: process.execPath, args: [join(FIXTURES_DIR, 'claude-cli-fixture.mjs')], env: claudeEnv },
        { transport: 'stream-json', claudeRoot: join(root, 'claude'), idleReclaimMs: 0 },
      ),
    })
  }
  if (enableCodex) {
    agents.push({
      id: opts.codexId ?? 'codex',
      name: 'Codex',
      kind: 'cli',
      adapter: createCodexAdapter(
        { command: process.execPath, args: [join(FIXTURES_DIR, 'codex-app-fixture.mjs')], env: codexEnv },
        { idleReclaimMs: 0 },
      ),
    })
  }
  if (enableAcp) {
    agents.push({
      id: opts.acpId ?? 'opencode',
      name: 'ACP OpenCode',
      kind: 'cli',
      adapter: createAcpAdapter(
        { command: process.execPath, args: [join(FIXTURES_DIR, 'acp-agent-fixture.mjs')], env: acpEnv },
        { dialectId: 'opencode', defaultCwd: join(root, 'workspace'), idleReclaimMs: 0 },
      ),
    })
  }

  let dshChiefRt
  let dshAgentRt
  let nodeRef

  if (enableDshChief) {
    const chiefToken = await pairAgentToken(harness, 'e2e-dsh-chief')
    dshChiefRt = await startDshRuntime(root, cleanup, {
      role: 'chief',
      hubUrl: harness.baseUrl,
      agentToken: chiefToken,
    })
    const chiefAdapter = createDshAdapter({
      channel: dshChiefRt.channel,
      DraftEmitter,
      role: 'chief',
      model: 'native-test',
      observeVault: async (params) => nodeRef.link.request('core.vault.observe', params),
    })
    agents.push({
      id: 'chief',
      name: 'DSH Chief',
      kind: 'super',
      model: 'native-test',
      adapter: chiefAdapter,
      eagerResume: true,
    })
    if (Array.isArray(dshChiefRt.ready?.bots)) {
      for (const bot of dshChiefRt.ready.bots) {
        if (!bot?.id || bot.id === dshChiefRt.ready.chiefId) continue
        agents.push({
          id: bot.id,
          name: bot.name || bot.id,
          kind: 'server-bot',
          model: bot.model || 'native-test',
          adapter: createDshAdapter({
            channel: dshChiefRt.channel,
            DraftEmitter,
            role: 'chief',
            model: bot.model || 'native-test',
            fixedBotId: bot.id,
          }),
        })
      }
    }
  }

  if (enableDshAgent) {
    dshAgentRt = await startDshRuntime(root, cleanup, { role: 'agent' })
    const dshAdapter = createDshAdapter({
      channel: dshAgentRt.channel,
      DraftEmitter,
      role: 'agent',
      model: 'native-test',
      observeVault: async (params) => nodeRef.link.request('core.vault.observe', params),
    })
    agents.push({
      id: 'dsh-agent',
      name: 'DSH Agent',
      kind: 'cli',
      model: 'native-test',
      adapter: dshAdapter,
    })
  }

  const location = (key) => ({ path: join(root, key), source: 'env' })
  const nodeStateDir = join(root, 'node')

  const botHost = dshChiefRt
    ? {
        async create(input) {
          const created = await dshChiefRt.channel.request('bot.create', input)
          const b = created?.bot ?? created
          const botId = String(b.agentId ?? b.botId ?? b.id)
          const adapter = createDshAdapter({
            channel: dshChiefRt.channel,
            DraftEmitter,
            role: 'chief',
            model: b.model || input.model || 'native-test',
            fixedBotId: botId,
            observeVault: async (params) => nodeRef.link.request('core.vault.observe', params),
          })
          return {
            agent: { id: botId, name: b.name || input.name, kind: 'server-bot', model: b.model || 'native-test', adapter },
          }
        },
        async delete(input) {
          return dshChiefRt.channel.request('bot.delete', input)
        },
      }
    : undefined

  const node = new DeviceNode({
    hubUrl: harness.wsUrl,
    stateDir: nodeStateDir,
    homeDir: join(root, 'home'),
    locations: {
      home: location('home'),
      vault: location('vault'),
      workspace: location('workspace'),
      shellData: location('shell'),
    },
    store: fileTokenStore(join(nodeStateDir, 'token.json')),
    device: {
      name: opts.deviceName ?? 'QA Real Node',
      platform: process.platform === 'darwin' ? 'macos' : 'linux',
      os: { name: process.platform },
      app: { name: 'AnywhereAI-QA', version: '1.0.0' },
    },
    agents,
    ...(botHost ? { botHost } : {}),
    discoveryIntervalMs: 0,
    log: () => {},
  })
  nodeRef = node
  cleanup.add('node.stop', () => node.stop())

  const pairing = await harness.createPairing()
  const paired = await node.link.pair(pairing.pairingCode)
  await node.start()
  await waitFor(() => harness.core.hub.isOnline(paired.deviceId), 'DeviceNode online in hub', 15_000)

  const readJsonl = (filePath) => {
    if (!existsSync(filePath)) return []
    return readFileSync(filePath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  }

  return {
    node,
    paired,
    deviceId: paired.deviceId,
    dshChiefRt,
    dshAgentRt,
    readClaudeWire: () => readJsonl(claudeLog),
    readCodexWire: () => readJsonl(codexLog),
    readAcpWire: () => readJsonl(acpLog),
  }
}

export async function startSelfTestDevice(harness, cleanup) {
  const pairing = await harness.createPairing()
  const paired = await harness.core.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: pairing.pairingCode,
      device: { id: 'selftest-dev', name: 'SelfTest Mac', platform: 'macos', os: { name: 'macos' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  const dev = new TestDevice({ wsUrl: harness.wsUrl }, paired.deviceToken, 'SelfTest Mac')
  dev.agents = [
    {
      id: 'selftest-claude',
      kind: 'cli',
      name: 'SelfTest Claude',
      state: 'ready',
      engine: { runtime: 'claude', model: 'claude-opus-5.5' },
      capabilities: { fork: 'none', ask: [], steer: true, queue: { supported: true, durable: false }, withdraw: false, discover: false },
    },
  ]
  dev.handlers.set('node.agent.catalog', (p) => ({
    agentId: p.agentId,
    models: [{ id: 'claude-opus-5.5', name: 'Opus 5.5' }],
    model: 'claude-opus-5.5',
    canSwitch: true,
    source: 'runtime',
  }))
  dev.handlers.set('node.session.list', () => ({ sessions: [] }))
  dev.handlers.set('node.workspace.list', () => ({ defaultCwd: '/tmp', permissionMode: 'write', recentProjects: [], home: '/tmp' }))
  cleanup.add('selfTestDev.close', () => dev.close())
  await dev.connect()
  return { dev, paired }
}

// ---------------------------------------------------------------------------
// Playwright Browser & Electron Launchers
// ---------------------------------------------------------------------------

export async function launchBrowser(cleanup) {
  const { pw } = resolvePlaywright()
  const executablePath = resolveChromeBin(pw)
  const browser = await pw.chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-proxy-server'],
  })
  cleanup.add('browser.close', () => browser.close())
  return browser
}

export async function openSeededPage(browser, baseUrl, token, cleanup, opts = {}) {
  const viewport = opts.viewport ?? { width: 1280, height: 800 }
  const isPhone = opts.phone === true || viewport.width < 720
  const ctx = await browser.newContext({
    viewport,
    locale: 'en-US',
    ...(isPhone ? { isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' } : {}),
  })
  cleanup.add('browserContext.close', () => ctx.close())

  await ctx.addInitScript(({ token: t }) => {
    localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token: t }))
    localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' }))
  }, { token })

  const page = await ctx.newPage()
  const pageErrors = []
  const consoleErrors = []
  const cspErrors = []

  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.on('console', (msg) => {
    const txt = msg.text()
    if (msg.type() === 'error') consoleErrors.push(txt)
    if (/Refused to|Content Security Policy|E_RENDERER_FAILURE/i.test(txt)) cspErrors.push(txt)
  })

  if (opts.urlPath !== false) {
    await page.goto(`${baseUrl}${opts.urlPath ?? '/#/chat'}`, { waitUntil: 'domcontentloaded' })
  }

  return { ctx, page, pageErrors, consoleErrors, cspErrors }
}

export async function launchElectronApp(root, cleanup, opts = {}) {
  const { pw } = resolvePlaywright()
  const electronBin = resolveElectronBin()
  const entryRoot = realpathSync(mkdtempSync(join(root, 'electron-entry-')))
  const entry = join(entryRoot, 'main.cjs')
  const key = '11'.repeat(32)
  const mainCjs = join(DESKTOP_DIR, 'src', 'main.cjs')

  writeFileSync(
    entry,
    `const Module = require('node:module');
const original = Module._load;
const crypto = require('node:crypto');
const key = Buffer.from(${JSON.stringify(key)}, 'hex');
const fake = {
  isEncryptionAvailable: () => process.env.AA_TEST_STORAGE_LOCKED !== '1',
  getSelectedStorageBackend: () => 'test',
  encryptString: (s) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const b = Buffer.concat([c.update(s), c.final()]);
    return Buffer.concat([iv, b, c.getAuthTag()]);
  },
  decryptString: (b) => {
    const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(b.length - 16));
    return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString();
  },
};
Module._load = function (id, ...args) {
  const m = original.call(this, id, ...args);
  return id === 'electron' ? { ...m, safeStorage: fake } : m;
};
require(${JSON.stringify(mainCjs)});
`,
  )

  const shellDir = join(root, 'shell')
  const env = {
    ...process.env,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    AA_ALLOW_MULTI_INSTANCE: '1',
    HOME: join(root, 'home'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    CODEX_HOME: join(root, 'codex'),
    DSH_HOME: join(root, 'dsh'),
    AA_SHELL_DATA: shellDir,
    AA_HOME: join(root, 'data-home'),
    AA_VAULT: join(root, 'vault'),
    AA_WORKSPACE: join(root, 'workspace'),
    ...(opts.env ?? {}),
  }

  const args = [entry, '--no-sandbox', `--user-data-dir=${shellDir}`, ...(opts.dev ? ['--dev'] : [])]
  const app = await pw._electron.launch({ executablePath: electronBin, args, env })

  const stdoutLogs = []
  const stderrLogs = []
  app.process()?.stdout?.on('data', (d) => stdoutLogs.push(String(d)))
  app.process()?.stderr?.on('data', (d) => stderrLogs.push(String(d)))

  cleanup.add('electron.close', () => app.close())

  const page = await app.firstWindow()
  const pageErrors = []
  const consoleErrors = []
  const cspErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  page.on('console', (msg) => {
    const txt = msg.text()
    if (msg.type() === 'error') consoleErrors.push(txt)
    if (/Refused to|Content Security Policy|E_RENDERER_FAILURE/i.test(txt)) cspErrors.push(txt)
  })

  if (opts.seedHub) {
    await page.waitForLoadState('domcontentloaded')
    const connRes = await page.evaluate(
      async ({ url, token }) => {
        const r = await window.aaSetup.connectRemote({ url, clientToken: token })
        if (!r?.ok) return r
        if (window.aaPreferences?.set) {
          window.aaPreferences.set(JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' }))
        }
        const sameOriginHub = JSON.stringify({ url: window.location.origin, token })
        if (window.aaSecrets?.set) {
          window.aaSecrets.set('aa.hub', sameOriginHub)
        }
        localStorage.setItem('aa.hub', sameOriginHub)
        localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' }))
        return r
      },
      opts.seedHub,
    )
    assert.equal(connRes?.ok, true, `Electron window.aaSetup.connectRemote failed: ${JSON.stringify(connRes)}`)
    await page.reload({ waitUntil: 'domcontentloaded' })
  }

  return {
    app,
    page,
    pageErrors,
    consoleErrors,
    cspErrors,
    stdoutLogs,
    stderrLogs,
    assertNoCspOrRendererErrors() {
      const procErr = [...stdoutLogs, ...stderrLogs].filter((l) => /E_RENDERER_FAILURE|Refused to/i.test(l))
      assert.equal(cspErrors.length, 0, `CSP console errors: ${JSON.stringify(cspErrors)}`)
      assert.equal(procErr.length, 0, `Electron main process renderer errors: ${JSON.stringify(procErr)}`)
      assert.equal(pageErrors.length, 0, `Page errors: ${JSON.stringify(pageErrors)}`)
    },
  }
}

// ---------------------------------------------------------------------------
// File / Byte Fixture Builders
// ---------------------------------------------------------------------------

// Valid 1x1 red PNG (67 bytes)
const VALID_1X1_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
)

export function makePngBytes(label = '') {
  if (!label) return Buffer.from(VALID_1X1_PNG)
  const body = Buffer.concat([Buffer.from('tEXt', 'ascii'), Buffer.from(`Comment\0${label}`, 'utf8')])
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length - 4, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body) >>> 0, 0)
  const iendStart = VALID_1X1_PNG.length - 12
  return Buffer.concat([VALID_1X1_PNG.subarray(0, iendStart), len, body, crc, VALID_1X1_PNG.subarray(iendStart)])
}

export function makeGifBytes(sizeBytes = 64) {
  const header = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary')
  if (sizeBytes <= header.length) return header
  const pad = Buffer.alloc(sizeBytes - header.length, 0x20)
  return Buffer.concat([header.subarray(0, header.length - 1), pad, Buffer.from(';')])
}

export function makeBinaryFile(sizeBytes, fillByte = 0x41) {
  return Buffer.alloc(sizeBytes, fillByte)
}

export function filePayload(name, mimeType, bufferOrText) {
  const buffer = typeof bufferOrText === 'string' ? Buffer.from(bufferOrText, 'utf8') : bufferOrText
  return { name, mimeType, buffer }
}

// ---------------------------------------------------------------------------
// Opaque-Box UI Action & Assertion Helpers
// ---------------------------------------------------------------------------

export async function openDraftInUi(page, baseUrl, agentId, deviceId) {
  const uiId = deviceId && !agentId.includes(':') ? `${deviceId}:${agentId}` : agentId
  await page.goto(`${baseUrl}/#/chat/new~${encodeURIComponent(uiId)}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })
}

export async function selectAgentInSidebar(page, deviceName, agentName) {
  await page.locator('.chat-list').waitFor({ timeout: 15_000 })
  const isPhone = await page.locator('.app-phone').count() > 0
  if (isPhone) {
    const agentRow = page.locator('.ph-agent', { hasText: agentName }).first()
    await agentRow.waitFor({ timeout: 15_000 })
    await agentRow.click()
    await page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })
    return
  }
  const devHead = page.locator('.chat-device-head', { hasText: deviceName }).first()
  await devHead.waitFor({ timeout: 15_000 })
  if ((await devHead.getAttribute('aria-expanded')) !== 'true') {
    await devHead.click()
  }
  const agentRow = page.locator('.chat-agent-row', { hasText: agentName }).first()
  await agentRow.waitFor({ timeout: 15_000 })
  await agentRow.click()
  await page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })
}

export async function openSessionById(page, baseUrl, sessionId) {
  await page.goto(`${baseUrl}/#/chat/${encodeURIComponent(sessionId)}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.chat-composer .chat-input, .cx-readonly').first().waitFor({ timeout: 15_000 })
}

export async function typeAndReadSlashMenu(page, text = '/') {
  const input = page.locator('.chat-composer .chat-input')
  await input.waitFor({ timeout: 10_000 })
  await input.click()
  await input.fill(text)
  const menu = page.locator('ul.cx-slash[role="listbox"]')
  await menu.waitFor({ timeout: 8_000 })
  return menu.locator('li[role="option"]').evaluateAll((items) =>
    items.map((li) => {
      const btn = li.querySelector('button')
      const code = btn?.querySelector('code')?.textContent?.trim() ?? ''
      const label = btn?.querySelector('span')?.textContent?.trim() ?? ''
      return {
        key: code.replace(/^\//, ''),
        code,
        label,
        selected: li.getAttribute('aria-selected') === 'true' || btn?.classList.contains('is-on') === true,
      }
    }),
  )
}

export async function isPlanIndicatorActive(page) {
  return page.evaluate(() => {
    const toggle = document.querySelector('button.cx-toggle[aria-pressed="true"]')
    if (toggle && /plan/i.test(toggle.textContent || '')) return true
    const modeAttr = document.querySelector('[data-plan-mode="true"], [data-mode="plan"], .cx-plan-badge.is-active, .cx-plan-pill')
    if (modeAttr) return true
    const perm = document.querySelector('.aa-permission-label, .cx-mode-badge, .ph-opts-btn')
    if (perm && /plan/i.test(perm.getAttribute('aria-label') || perm.textContent || '')) return true
    return false
  })
}

export async function attachFilesViaInput(page, files) {
  const fileInput = page.locator('.chat-composer input[type="file"]')
  await fileInput.waitFor({ state: 'attached', timeout: 10_000 })
  await fileInput.setInputFiles(files)
}

export async function clickPlusButton(page, isPhone = false, opts = {}) {
  const sel = isPhone ? 'button.ph-round' : '.chat-box-row button[aria-label*="Add attachment"]'
  const btn = page.locator(sel).first()
  await btn.waitFor({ timeout: 10_000 })
  if (isPhone) {
    await btn.tap(opts)
  } else {
    await btn.click(opts)
  }
}

export async function tapDisabledPlusAndAssertNewFeedback(page, plusBtn, { isPhone = true } = {}) {
  await waitFor(async () => (await page.locator('.toasts .toast').count()) === 0, 'prior toasts cleared before disabled + tap', 6_000)
  if (isPhone) await plusBtn.tap({ force: true })
  else await plusBtn.click({ force: true })
  await waitFor(async () => {
    const toasts = await page.locator('.toasts .toast').allTextContents()
    return toasts.some((t) => /offline|unavailable|disabled|attach|reconnect/i.test(t))
  }, 'Tapping disabled + emitted a new .toasts .toast feedback (not pre-existing .chat-note)', 5_000)
}

export async function waitForDraftUploadsReady(page, expectedCount, timeoutMs = 15_000) {
  await waitFor(async () => {
    const chips = page.locator('.cx-att-draft .cx-att-chip')
    if ((await chips.count()) !== expectedCount) return false
    const uploading = await page.locator('.cx-att-draft .cx-att-chip.is-uploading').count()
    const errored = await page.locator('.cx-att-draft .cx-att-chip.is-error').count()
    return uploading === 0 && errored === 0
  }, `draft uploads ready (${expectedCount})`, timeoutMs)
}

export async function clickSend(page) {
  const btn = page.locator('.chat-composer .chat-submit, .chat-composer .ph-send').last()
  await btn.waitFor({ timeout: 10_000 })
  await btn.click()
}

export async function assertAllBlobImagesLoaded(locator, timeoutMs = 10_000) {
  let failureMessage = 'Expected at least 1 blob: image element'
  try {
    await waitFor(
      async () => {
        const count = await locator.count()
        if (count === 0) {
          failureMessage = 'Expected at least 1 blob: image element'
          return false
        }
        for (let i = 0; i < count; i++) {
          const ok = await locator.nth(i).evaluate((img) => {
            return img.src.startsWith('blob:') && img.complete === true && img.naturalWidth > 0
          })
          if (!ok) {
            failureMessage = `Image #${i} blob: failed to load (complete && naturalWidth > 0)`
            return false
          }
        }
        return true
      },
      'all blob: images loaded',
      timeoutMs,
    )
  } catch (err) {
    const count = await locator.count().catch(() => 0)
    assert.ok(count > 0, 'Expected at least 1 blob: image element')
    for (let i = 0; i < count; i++) {
      const ok = await locator
        .nth(i)
        .evaluate((img) => img.src.startsWith('blob:') && img.complete === true && img.naturalWidth > 0)
        .catch(() => false)
      assert.equal(ok, true, `Image #${i} blob: failed to load (complete && naturalWidth > 0)`)
    }
    assert.fail(failureMessage || err?.message || 'blob: images failed to load')
  }
}

export async function assertSingleUserBubble(page, expectedSubstring, { expectAttachmentName, timeoutMs = 8_000 } = {}) {
  await waitFor(async () => {
    const pending = await page.locator('[data-pending-send]').count()
    const real = await page.locator('.chat-msg-you .cx-user-bubble').count()
    return pending === 0 && real >= 1
  }, 'pending bubble resolved to real user bubble', timeoutMs)

  const count = await page.locator('.chat-msg-you .cx-user-bubble').count()
  assert.equal(count, 1, `Expected strictly 1 .chat-msg-you .cx-user-bubble, got ${count}`)

  if (expectedSubstring) {
    const txt = await page.locator('.chat-msg-you .cx-user-bubble').first().textContent()
    assert.ok(txt?.includes(expectedSubstring), `User bubble missing "${expectedSubstring}": ${txt}`)
  }
  if (expectAttachmentName) {
    const chip = page.locator(`.chat-msg-you .cx-user-bubble .cx-att-link[title="${expectAttachmentName}"], .chat-msg-you .cx-user-bubble .cx-att-chip`).filter({ hasText: expectAttachmentName })
    assert.ok((await chip.count()) >= 1, `User bubble missing attachment "${expectAttachmentName}"`)
  }
}

export async function assertNoHorizontalOverflow(page) {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  assert.ok(dims.scrollWidth <= dims.innerWidth, `Horizontal overflow: scrollWidth=${dims.scrollWidth} > innerWidth=${dims.innerWidth}`)
}

export async function assertMinTouchTarget(locator, minPx = 44) {
  const box = await locator.boundingBox()
  assert.ok(box, 'Touch target has no boundingBox')
  assert.ok(box.width >= minPx && box.height >= minPx, `Touch target too small: ${box.width}x${box.height} < ${minPx}x${minPx}`)
}
