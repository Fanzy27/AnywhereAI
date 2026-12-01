// Device-local, append-only JSONL session log (own work). The hub stays the source of truth; this file is the device's
// copy of what it has already seen (DSH keeps a local append-only session log too: packages/session/session-persistence-jsonl).
// One file per hub-space+session, lines are SessionEvents in arrival order (readers sort/dedupe by durable seq). A sidecar
// .meta.json holds the paging watermarks so a reader can continue syncing without re-downloading history.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const MAX_LINES = 20000
const MAX_EVENTS_PER_CALL = 5000

const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || 'x'
const spaceDir = (base, space) => path.join(base, crypto.createHash('sha256').update(String(space)).digest('hex').slice(0, 16))
const fileOf = (base, space, id) => path.join(spaceDir(base, space), `${safe(id)}.jsonl`)
const metaOf = (base, space, id) => path.join(spaceDir(base, space), `${safe(id)}.meta.json`)

function readLines(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try { const e = JSON.parse(line); if (e && typeof e.seq === 'number' && typeof e.kind === 'string') out.push(e) } catch { /* torn last line: ignore */ }
  }
  return out
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function createSessionLog(base) {
  return {
    /** Append events (append-only; readers sort/dedupe by seq, so out-of-order backfill blocks are fine). */
    append(space, id, events) {
      if (typeof space !== 'string' || typeof id !== 'string' || !Array.isArray(events)) throw new Error('E_VALIDATION')
      const list = events.slice(0, MAX_EVENTS_PER_CALL).filter((e) => e && typeof e.seq === 'number' && typeof e.kind === 'string')
      const file = fileOf(base, space, id)
      const meta = this.meta(space, id)
      const from = meta.lastSeq || 0
      const fresh = list.slice().sort((a, b) => a.seq - b.seq)
      if (fresh.length > 0) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.appendFileSync(file, fresh.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 })
      }
      // Compaction is maintenance, not semantics: deduplicate and sort by durable `seq` BEFORE keeping the newest
      // MAX_LINES events so out-of-order backfill/gap-heal appends never evict newer/middle events.
      try {
        const stat = fs.statSync(file)
        if (stat.size > 8 * 1024 * 1024) {
          const bySeq = new Map()
          for (const e of readLines(file)) bySeq.set(e.seq, e)
          const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
          if (sorted.length > MAX_LINES) {
            writeAtomic(file, sorted.slice(sorted.length - MAX_LINES).map((e) => JSON.stringify(e)).join('\n') + '\n')
          }
        }
      } catch { /* no file yet */ }
      const lastSeq = Math.max(from, ...fresh.map((e) => e.seq))
      if (fresh.length > 0) this.setMeta(space, id, { ...meta, lastSeq })
      return { appended: fresh.length, lastSeq }
    },
    /** All events held for this session, ascending seq, unique. */
    read(space, id) {
      if (typeof space !== 'string' || typeof id !== 'string') throw new Error('E_VALIDATION')
      const bySeq = new Map()
      for (const e of readLines(fileOf(base, space, id))) bySeq.set(e.seq, e)
      return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
    },
    meta(space, id) {
      try { return JSON.parse(fs.readFileSync(metaOf(base, space, id), 'utf8')) } catch { return {} }
    },
    setMeta(space, id, meta) {
      const value = {
        beforeSeq: meta?.beforeSeq ?? null,
        windowStartSeq: meta?.windowStartSeq ?? null,
        hasMoreBefore: meta?.hasMoreBefore === true,
        lastSeq: Number(meta?.lastSeq) || 0,
        updatedAt: Number(meta?.updatedAt) || Date.now(),
      }
      writeAtomic(metaOf(base, space, id), JSON.stringify(value))
      return value
    },
    drop(space, id) {
      for (const f of [fileOf(base, space, id), metaOf(base, space, id)]) { try { fs.unlinkSync(f) } catch { /* absent */ } }
      return true
    },
    pathOf(space, id) { return fileOf(base, space, id) },
  }
}

/** IPC: main-window-only, arguments validated again here (the page is the trust boundary's untrusted side). */
function registerSessionLogIpc({ app, ipcMain, trusted }) {
  const base = path.join(process.env.AA_HOME || app.getPath('userData'), 'session-logs')
  const log = createSessionLog(base)
  const handle = (channel, fn) => ipcMain.handle(channel, (e, arg) => {
    try {
      trusted(e)
      const space = typeof arg?.space === 'string' ? arg.space : ''
      const id = typeof arg?.id === 'string' ? arg.id : ''
      if (!space || !id) throw new Error('E_VALIDATION')
      return { ok: true, value: fn(space, id, arg) }
    } catch (err) { return { ok: false, error: String(err && err.message || err).slice(0, 200) } }
  })
  handle('aa:sessionlog:read', (space, id) => log.read(space, id))
  handle('aa:sessionlog:append', (space, id, arg) => log.append(space, id, arg.events))
  handle('aa:sessionlog:meta', (space, id) => log.meta(space, id))
  handle('aa:sessionlog:setmeta', (space, id, arg) => log.setMeta(space, id, arg.meta))
  handle('aa:sessionlog:drop', (space, id) => log.drop(space, id))
  return log
}

module.exports = { createSessionLog, registerSessionLogIpc }
