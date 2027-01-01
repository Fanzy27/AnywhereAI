// Local-mode Core host: runs embedded PostgreSQL + @anywhereai/core inside an Electron utility process so hub work
// (document commits, search, extraction, SSE fanout, frame codec) never blocks the main process (window drag, menus,
// tray, pet, terminal IPC). Own work. The main process talks to it only through `process.parentPort` messages:
//   → { id, type: 'start', root, base, adminToken, vault, port }   ← { id, ok: true, port, pgDataDir }
//   → { id, type: 'setPublicUrl', url }                            ← { id, ok: true, publicUrl }
//   → { id, type: 'stopCore' }                                     ← { id, ok: true }
//   → { id, type: 'stopPg' }                                       ← { id, ok: true }
// Errors come back as { id, ok: false, error: { message, code? } }. The process exits on its own once both are stopped
// or when the parent port closes.
'use strict'
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createRotatingPinoDestination } = require('./diagnostics.cjs')

const port = process.parentPort
let core
let pg
let starting
let coreLog
let coreLogDest

const VALID_LOG_LEVELS = new Set(['silent', 'fatal', 'error', 'warn', 'info', 'debug'])

async function start(msg) {
  if (core) return { port: core.app.server.address().port, pgDataDir: path.join(msg.base, 'pg', 'data') }
  if (starting) return starting
  starting = (async () => {
    const [B, E, D, C, L] = await Promise.all(
      ['boot', 'db/embedded', 'db/pool', 'config', 'util/logger'].map((p) => import(pathToFileURL(path.join(msg.root, p + '.js')).href)),
    )
    pg = await E.startEmbedded({ dir: path.join(msg.base, 'pg'), keep: true })
    const logLevel = typeof msg.logLevel === 'string' && VALID_LOG_LEVELS.has(msg.logLevel) ? msg.logLevel : (msg.logFile ? 'warn' : 'silent')
    if (typeof msg.logFile === 'string' && msg.logFile.trim()) {
      coreLogDest = createRotatingPinoDestination(msg.logFile.trim())
      coreLog = L.createRootLogger({ level: logLevel, destination: coreLogDest })
    } else {
      coreLog = L.createRootLogger({ level: 'silent' })
    }
    const log = coreLog
    const boot = (p) => B.bootCore(
      C.loadConfig({ AA_DATA_DIR: msg.base, AA_ADMIN_TOKEN: msg.adminToken, AA_VAULT: msg.vault, AA_PORT: String(p) }),
      log,
      new D.Db(pg.url, log),
      { tokenizer: false },
    )
    try {
      // A restart after a crash asks for the previous port so the device link and renderer gateway keep their target.
      try { core = await boot(msg.port || 0) } catch (e) {
        if (!msg.port || !/EADDRINUSE/.test(String(e && (e.code || e.message)))) throw e
        core = await boot(0)
      }
    } catch (e) {
      const p = pg
      pg = undefined
      await p?.stop().catch(() => undefined)
      throw e
    }
    return { port: core.app.server.address().port, pgDataDir: path.join(msg.base, 'pg', 'data') }
  })().finally(() => { starting = undefined })
  return starting
}

async function stopCore() {
  await starting?.catch(() => undefined)
  const c = core
  core = undefined
  await c?.stop()
}

async function stopPg() {
  await starting?.catch(() => undefined)
  const p = pg
  pg = undefined
  await p?.stop()
}

async function stopAll() {
  await stopCore().catch(() => undefined)
  await stopPg().catch(() => undefined)
}

async function setLogLevel(msg) {
  const next = typeof msg.level === 'string' && VALID_LOG_LEVELS.has(msg.level) ? msg.level : 'warn'
  if (coreLog) coreLog.level = next
  return { level: next }
}

async function setPublicUrl(msg) {
  const raw = msg.url === null || msg.url === undefined || msg.url === '' ? null : String(msg.url)
  const publicUrl = core?.setPublicUrl ? core.setPublicUrl(raw) : null
  return { publicUrl }
}

port.on('message', (e) => {
  const msg = e && e.data
  if (!msg || typeof msg !== 'object' || typeof msg.id !== 'number') return
  const reply = (body) => { try { port.postMessage({ id: msg.id, ...body }) } catch { /* parent gone */ } }
  const run = msg.type === 'start' ? () => start(msg)
    : msg.type === 'stopCore' ? stopCore
      : msg.type === 'stopPg' ? stopPg
        : msg.type === 'setLogLevel' ? () => setLogLevel(msg)
          : msg.type === 'setPublicUrl' ? () => setPublicUrl(msg)
            : async () => { throw new Error('unknown request ' + String(msg.type)) }
  Promise.resolve().then(run).then(
    (value) => {
      reply({ ok: true, ...(value && typeof value === 'object' ? value : {}) })
      if (msg.type === 'stopPg' && !core) setImmediate(() => process.exit(0))
    },
    (err) => reply({ ok: false, error: { message: String(err && err.message ? err.message : err).slice(0, 2000), ...(err && err.code ? { code: String(err.code) } : {}) } }),
  )
})

// The parent closing (main process exited or killed us) must never orphan PostgreSQL.
let exiting = false
const shutdownAndExit = () => {
  if (exiting) return
  exiting = true
  const t = setTimeout(() => process.exit(0), 8_000)
  t.unref?.()
  void stopAll().finally(() => process.exit(0))
}
port.on('close', shutdownAndExit)
process.on('SIGTERM', shutdownAndExit)
process.on('SIGINT', shutdownAndExit)
