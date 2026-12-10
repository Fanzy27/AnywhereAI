'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const {
  sanitizeString,
  sanitizeValue,
  parseElectronConsoleMessageArgs,
  extractRemoteDebuggingPort,
  createRotatingFileWriter,
  createRotatingPinoDestination,
  createDiagnosticsManager,
  registerDiagnosticsIpc,
} = require('../src/diagnostics.cjs')
const { buildAppMenuTemplate } = require('../src/main.cjs')
const { createCoreProcess } = require('../src/core-process.cjs')

test('diagnostics: sanitizeString & sanitizeValue redact tokens, query secrets, PEM keys, and sensitive keys', () => {
  const raw = [
    'Authorization: Bearer super_secret_jwt_123456',
    'aa-admin-abcdef1234567890',
    'sk-ant-api03-verysecretvalue12345',
    'https://hub.example.com/api/v1/stream?ticket=one-shot-ticket-999&after=seq:4&token=abc123',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nTOPSECRETBODY\n-----END OPENSSH PRIVATE KEY-----',
  ].join(' | ')

  const clean = sanitizeString(raw, 4000)
  assert.ok(!clean.includes('super_secret_jwt_123456'))
  assert.ok(!clean.includes('aa-admin-abcdef1234567890'))
  assert.ok(!clean.includes('sk-ant-api03-verysecretvalue12345'))
  assert.ok(!clean.includes('one-shot-ticket-999'))
  assert.ok(!clean.includes('abc123'))
  assert.ok(!clean.includes('TOPSECRETBODY'))
  assert.ok(clean.includes('after=seq:4'))
  assert.ok(clean.includes('[redacted]'))
  assert.ok(clean.includes('[redacted-private-key]'))

  const cyclic = { ok: true, apiKey: 'raw-key', nested: { deviceToken: 'tok-xyz', safe: 'visible' } }
  cyclic.self = cyclic
  const out = sanitizeValue(cyclic)
  assert.equal(out.ok, true)
  assert.equal(out.apiKey, '[redacted]')
  assert.equal(out.nested.deviceToken, '[redacted]')
  assert.equal(out.nested.safe, 'visible')
  assert.equal(out.self, '[truncated]')
})

test('diagnostics: parseElectronConsoleMessageArgs supports legacy positional and Electron 35+ event object shapes', () => {
  const legacy = parseElectronConsoleMessageArgs({}, 3, 'Uncaught TypeError: boom', 42, 'http://127.0.0.1:9999/assets/app.js')
  assert.deepEqual(legacy, {
    level: 'error',
    message: 'Uncaught TypeError: boom',
    line: 42,
    sourceId: 'http://127.0.0.1:9999/assets/app.js',
  })

  const modern = parseElectronConsoleMessageArgs({
    level: 'warning',
    message: 'Deprecated call',
    lineNumber: 17,
    sourceId: 'http://127.0.0.1:9999/assets/main.js',
  })
  assert.deepEqual(modern, {
    level: 'warn',
    message: 'Deprecated call',
    line: 17,
    sourceId: 'http://127.0.0.1:9999/assets/main.js',
  })
})

test('diagnostics: extractRemoteDebuggingPort parses valid ports and ignores invalid values', () => {
  assert.equal(extractRemoteDebuggingPort(['electron', '--remote-debugging-port=9222']), 9222)
  assert.equal(extractRemoteDebuggingPort(['electron', '--remote-debugging-port', '9333']), 9333)
  assert.equal(extractRemoteDebuggingPort(['electron', '--remote-debugging-port=99999']), null)
  assert.equal(extractRemoteDebuggingPort(['electron', '--dev']), null)
})

test('diagnostics: rotating writer and pino destination rotate at maxBytes and scrub secrets', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-diag-rot-'))
  try {
    const file = path.join(tmp, 'logs', 'core.log')
    const writer = createRotatingFileWriter(file, { maxBytes: 180 })
    writer.writeLine('line-1 Bearer secretToken1234567890')
    writer.writeLine('line-2 ' + 'x'.repeat(120))
    writer.writeLine('line-3 ' + 'y'.repeat(120))
    assert.ok(fs.existsSync(file))
    assert.ok(fs.existsSync(`${file}.1`), 'rotated .1 backup file must be created')
    const combined = fs.readFileSync(`${file}.1`, 'utf8') + fs.readFileSync(file, 'utf8')
    assert.ok(!combined.includes('secretToken1234567890'))

    const pinoFile = path.join(tmp, 'logs', 'pino.log')
    const dest = createRotatingPinoDestination(pinoFile, { maxBytes: 4096 })
    await new Promise((resolve) => {
      dest.write('{"level":40,"msg":"token aa-dev-9988776655443322"}\n', () => dest.end(resolve))
    })
    const pinoOut = fs.readFileSync(pinoFile, 'utf8')
    assert.ok(!pinoOut.includes('aa-dev-9988776655443322'))
    assert.ok(pinoOut.includes('[redacted]'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('diagnostics: manager logs warn/error by default, persists verbose toggle, notifies listeners, tails and clears', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-diag-mgr-'))
  try {
    const mgr = createDiagnosticsManager({
      userDataDir: tmp,
      appVersion: '0.1.2',
      argv: ['AnywhereAI', '--remote-debugging-port=9222'],
      env: {},
    })
    assert.equal(mgr.isVerbose(), false)
    assert.equal(mgr.coreLogLevel(), 'warn')
    assert.equal(mgr.log('main', 'info', 'ignored_info'), false)
    assert.equal(mgr.log('main', 'warn', 'kept_warn', { secret: 'hide-me', ok: 1 }), true)

    const changes = []
    const off = mgr.onVerboseChange((c) => changes.push(c))
    mgr.setVerbose(true)
    assert.equal(mgr.isVerbose(), true)
    assert.equal(mgr.coreLogLevel(), 'info')
    assert.deepEqual(changes, [{ verbose: true, coreLevel: 'info' }])
    assert.equal(mgr.log('main', 'info', 'now_recorded'), true)

    const nodeLog = mgr.createNodeLogger('node')
    nodeLog('error', 'connect failed', { token: 'aa-dev-1234567890abcdef', code: 'E_NETWORK' })

    // Persisted verbose flag survives restart
    const mgr2 = createDiagnosticsManager({ userDataDir: tmp, appVersion: '0.1.2', argv: [], env: {} })
    assert.equal(mgr2.isVerbose(), true)

    const info = mgr.getInfo({ devToolsOpen: true })
    assert.equal(info.remoteDebuggingPort, 9222)
    assert.equal(info.devToolsOpen, true)
    assert.equal(info.files.length, 3)

    const recent = mgr.getRecentLogs({ maxLines: 20 })
    assert.ok(recent.channels.main.some((l) => l.includes('kept_warn') && !l.includes('hide-me')))
    assert.ok(recent.channels.node.some((l) => l.includes('E_NETWORK') && !l.includes('aa-dev-1234567890abcdef')))

    // Rate limit on reportRendererError
    let accepted = 0
    for (let i = 0; i < 65; i++) {
      const r = mgr.reportRendererError({ kind: 'error', message: `err-${i}` })
      if (r.accepted) accepted += 1
    }
    assert.equal(accepted, 60)

    const cleared = mgr.clearLogs()
    assert.equal(cleared.cleared, true)
    assert.equal(mgr.getRecentLogs().channels.main.length, 0)
    assert.equal(mgr.getRecentLogs().channels.node.length, 0)
    off()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('diagnostics: registerDiagnosticsIpc enforces trusted() and handles DevTools, log dir, and verbose IPC', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-diag-ipc-'))
  try {
    const handlers = new Map()
    const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) }
    let openedPath = null
    const shell = { openPath: async (p) => { openedPath = p; return '' } }
    let devToolsOpen = false
    const win = {
      isDestroyed: () => false,
      webContents: {
        isDevToolsOpened: () => devToolsOpen,
        openDevTools: () => { devToolsOpen = true },
        closeDevTools: () => { devToolsOpen = false },
      },
    }
    const diagnostics = createDiagnosticsManager({ userDataDir: tmp, appVersion: '0.1.2', argv: [], env: {} })
    const trusted = (e) => { if (!e?.ok) throw new Error('forbidden') }

    registerDiagnosticsIpc({ ipcMain, shell, trusted, getWindow: () => win, diagnostics })

    const untrustedRes = await handlers.get('aa:diagnostics:info')({ ok: false })
    assert.equal(untrustedRes.ok, false)
    assert.equal(untrustedRes.error.code, 'E_FORBIDDEN')

    const toggle1 = await handlers.get('aa:diagnostics:toggle-devtools')({ ok: true })
    assert.deepEqual(toggle1, { ok: true, value: { open: true } })
    const toggle2 = await handlers.get('aa:diagnostics:toggle-devtools')({ ok: true })
    assert.deepEqual(toggle2, { ok: true, value: { open: false } })

    const openDirRes = await handlers.get('aa:diagnostics:open-log-dir')({ ok: true })
    assert.equal(openDirRes.ok, true)
    assert.equal(openedPath, diagnostics.logDir)
    assert.ok(fs.existsSync(diagnostics.logDir))

    const verboseRes = await handlers.get('aa:diagnostics:set-verbose')({ ok: true }, { verbose: true })
    assert.equal(verboseRes.ok, true)
    assert.equal(verboseRes.value.verbose, true)
    assert.equal(verboseRes.value.coreLevel, 'info')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('menu: production buildAppMenuTemplate (dev=false) exposes Toggle Developer Tools, Diagnostics, and Open Logs Folder', () => {
  for (const lang of ['zh', 'en']) {
    const called = []
    const tpl = buildAppMenuTemplate({
      mac: true,
      lang,
      dev: false,
      actions: {
        openDiagnostics: () => called.push('diagnostics'),
        openLogs: () => called.push('logs'),
      },
    })
    const items = tpl.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : []))
    const devToolsItem = items.find((i) => i.role === 'toggleDevTools')
    assert.ok(devToolsItem, `${lang} production menu must include toggleDevTools`)

    const diagLabel = lang === 'zh' ? '诊断与开发者工具' : 'Diagnostics & DevTools'
    const logsLabel = lang === 'zh' ? '打开日志目录' : 'Open Logs Folder'
    const diagItem = items.find((i) => i.label === diagLabel)
    const logsItem = items.find((i) => i.label === logsLabel)
    assert.ok(diagItem && logsItem, `${lang} Help menu must include Diagnostics and Open Logs items`)
    diagItem.click()
    logsItem.click()
    assert.deepEqual(called, ['diagnostics', 'logs'])
  }
})

test('core-process: forwards logFile/logLevel on start and supports dynamic setLogLevel', async () => {
  const forks = []
  const utilityProcess = {
    fork(modulePath, args, opts) {
      const child = new EventEmitter()
      child.pid = 7777
      child.sent = []
      child.kill = () => true
      child.postMessage = (msg) => {
        child.sent.push(msg)
        setImmediate(() => {
          if (msg.type === 'start') child.emit('message', { id: msg.id, ok: true, port: 44444, pgDataDir: '/tmp/pg' })
          else child.emit('message', { id: msg.id, ok: true, level: msg.level })
        })
      }
      forks.push({ child, modulePath, args, opts })
      return child
    },
  }
  const cp = createCoreProcess({ utilityProcess })
  await cp.start({ root: '/r', base: '/b', adminToken: 't', vault: '/v', logFile: '/tmp/core.log', logLevel: 'warn' })
  await cp.setLogLevel('info')
  assert.equal(forks[0].child.sent[0].logFile, '/tmp/core.log')
  assert.equal(forks[0].child.sent[0].logLevel, 'warn')
  assert.equal(forks[0].child.sent[1].type, 'setLogLevel')
  assert.equal(forks[0].child.sent[1].level, 'info')
})
