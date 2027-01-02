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
const COMPACT_BYTES = 8 * 1024 * 1024
/** After a compaction pass the file must grow by this much before the next full read/parse/dedupe is attempted, so a
 * session whose newest MAX_LINES events still exceed COMPACT_BYTES no longer re-parses the whole file on every append. */
const COMPACT_REGROW_BYTES = 4 * 1024 * 1024
/** Line-count slack over MAX_LINES before trimming again (5%), so a full log trims once per ~1000 events, not per append. */
const LINE_SLACK = Math.ceil(MAX_LINES / 20)
const posInt = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : undefined }
const compactDue = (size, meta) => {
  if (size <= COMPACT_BYTES) return false
  const last = posInt(meta && meta.compactedBytes)
  const lines = posInt(meta && meta.lines)
  if (last === undefined || lines === undefined) return true
  return lines > MAX_LINES + LINE_SLACK || size > last + COMPACT_REGROW_BYTES
}
const compactedText = (raw, sorted) => {
  const keep = sorted.length > MAX_LINES ? sorted.slice(sorted.length - MAX_LINES) : sorted
  return { lines: keep.length, text: keep.length < raw ? keep.map((e) => JSON.stringify(e)).join('\n') + '\n' : null }
}
/** Carry the compaction bookkeeping (not part of the renderer-visible paging watermarks) across setMeta calls. */
const bookkeeping = (m) => ({
  ...(posInt(m && m.compactedBytes) !== undefined ? { compactedBytes: posInt(m.compactedBytes) } : {}),
  ...(posInt(m && m.lines) !== undefined ? { lines: posInt(m.lines) } : {}),
})

const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || 'x'
const spaceDir = (base, space) => path.join(base, crypto.createHash('sha256').update(String(space)).digest('hex').slice(0, 16))
const fileOf = (base, space, id) => path.join(spaceDir(base, space), `${safe(id)}.jsonl`)
const metaOf = (base, space, id) => path.join(spaceDir(base, space), `${safe(id)}.meta.json`)

function eventStartSeq(e) {
  const from = e && e.coalescedFromSeq
  return typeof from === 'number' && Number.isInteger(from) && from >= 0 && from < e.seq ? from : e.seq
}

function dedupeEvents(lines) {
  const rawBySeq = new Map()
  const coalesced = []
  for (const e of lines) {
    if (eventStartSeq(e) < e.seq) coalesced.push(e)
    else rawBySeq.set(e.seq, e)
  }
  if (coalesced.length === 0) {
    return [...rawBySeq.values()].sort((a, b) => a.seq - b.seq)
  }
  const uniqCoalesced = new Map()
  for (const c of coalesced) {
    uniqCoalesced.set(`${eventStartSeq(c)}:${c.seq}`, c)
  }
  const ordered = [...uniqCoalesced.values()].sort((a, b) => {
    const spanDiff = (b.seq - eventStartSeq(b)) - (a.seq - eventStartSeq(a))
    return spanDiff !== 0 ? spanDiff : eventStartSeq(a) - eventStartSeq(b)
  })
  const accepted = []
  for (const c of ordered) {
    const start = eventStartSeq(c)
    const end = c.seq
    const span = end - start + 1
    let fullyCoveredByRaw = rawBySeq.size >= span
    if (fullyCoveredByRaw) {
      for (let s = start; s <= end; s++) {
        if (!rawBySeq.has(s)) { fullyCoveredByRaw = false; break }
      }
    }
    if (fullyCoveredByRaw) continue
    if (accepted.some((a) => start <= a.end && end >= a.start)) continue
    accepted.push({ start, end, event: c })
    if (rawBySeq.size < span) {
      for (const s of [...rawBySeq.keys()]) {
        if (s >= start && s <= end) rawBySeq.delete(s)
      }
    } else {
      for (let s = start; s <= end; s++) rawBySeq.delete(s)
    }
  }
  return [...rawBySeq.values(), ...accepted.map((a) => a.event)].sort((a, b) => a.seq - b.seq)
}

const isValidSeq = (seq) => typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0

function parseLinesText(text) {
  const out = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try { const e = JSON.parse(line); if (e && isValidSeq(e.seq) && typeof e.kind === 'string') out.push(e) } catch { /* torn last line: ignore */ }
  }
  return out
}

function readLines(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
  return parseLinesText(text)
}

async function readLinesAsync(file) {
  let text
  try { text = await fs.promises.readFile(file, 'utf8') } catch { return [] }
  return parseLinesText(text)
}

let atomicTmpSeq = 0

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${++atomicTmpSeq}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

async function writeAtomicAsync(file, text) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${++atomicTmpSeq}.tmp`
  await fs.promises.writeFile(tmp, text, { mode: 0o600 })
  await fs.promises.rename(tmp, file)
}

function normalizeMeta(meta) {
  const rawLast = Number(meta?.lastSeq)
  const rawRev = Number(meta?.timelineRev)
  const rawUpdated = Number(meta?.updatedAt)
  return {
    beforeSeq: meta?.beforeSeq ?? null,
    windowStartSeq: meta?.windowStartSeq ?? null,
    hasMoreBefore: meta?.hasMoreBefore === true,
    lastSeq: Number.isSafeInteger(rawLast) && rawLast >= 0 ? rawLast : 0,
    ...(Number.isSafeInteger(rawRev) && rawRev >= 0 ? { timelineRev: rawRev } : {}),
    updatedAt: Number.isFinite(rawUpdated) && rawUpdated > 0 ? rawUpdated : Date.now(),
    ...bookkeeping(meta),
  }
}

function createSessionLog(base) {
  // Serialize async file operations per canonical resolved file path so colliding sanitized IDs stay strictly ordered
  // while keeping the Electron main process event loop non-blocking.
  const queues = new Map()
  const enqueue = (space, id, task) => {
    const key = fileOf(base, space, id)
    const prev = queues.get(key) || Promise.resolve()
    const run = prev.catch(() => undefined).then(task)
    const cleanup = run.finally(() => {
      if (queues.get(key) === cleanup) queues.delete(key)
    })
    queues.set(key, cleanup)
    return run
  }

  return {
    /** Append events (append-only; readers sort/dedupe by seq, so out-of-order backfill blocks are fine). */
    append(space, id, events) {
      if (typeof space !== 'string' || typeof id !== 'string' || !Array.isArray(events)) throw new Error('E_VALIDATION')
      const list = events.slice(0, MAX_EVENTS_PER_CALL).filter((e) => e && isValidSeq(e.seq) && typeof e.kind === 'string')
      const file = fileOf(base, space, id)
      const meta = this.meta(space, id)
      const from = isValidSeq(meta.lastSeq) ? meta.lastSeq : 0
      const fresh = list.slice().sort((a, b) => a.seq - b.seq)
      if (fresh.length > 0) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.appendFileSync(file, fresh.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 })
      }
      // Compaction is maintenance, not semantics: deduplicate and sort by durable `seq` BEFORE keeping the newest
      // MAX_LINES events so out-of-order backfill/gap-heal appends never evict newer/middle events.
      let compactedBytes = meta.compactedBytes
      let lines = posInt(meta.lines) !== undefined ? posInt(meta.lines) + fresh.length : undefined
      try {
        const stat = fs.statSync(file)
        if (compactDue(stat.size, { ...meta, lines })) {
          const raw = readLines(file)
          const c = compactedText(raw.length, dedupeEvents(raw))
          if (c.text !== null) writeAtomic(file, c.text)
          compactedBytes = c.text !== null ? Buffer.byteLength(c.text) : stat.size
          lines = c.lines
        }
      } catch { /* no file yet */ }
      const lastSeq = Math.max(from, ...fresh.map((e) => e.seq))
      if (fresh.length > 0) writeAtomic(metaOf(base, space, id), JSON.stringify(normalizeMeta({ ...meta, lastSeq, compactedBytes, lines })))
      return { appended: fresh.length, lastSeq }
    },
    /** Non-blocking async variant used by Electron IPC handlers so multi-MB JSONL I/O never stalls the main process. */
    appendAsync(space, id, events) {
      if (typeof space !== 'string' || typeof id !== 'string' || !Array.isArray(events)) {
        return Promise.reject(new Error('E_VALIDATION'))
      }
      const list = events.slice(0, MAX_EVENTS_PER_CALL).filter((e) => e && isValidSeq(e.seq) && typeof e.kind === 'string')
      return enqueue(space, id, async () => {
        const file = fileOf(base, space, id)
        let meta = {}
        try { meta = JSON.parse(await fs.promises.readFile(metaOf(base, space, id), 'utf8')) } catch { meta = {} }
        const from = isValidSeq(meta.lastSeq) ? meta.lastSeq : 0
        const fresh = list.slice().sort((a, b) => a.seq - b.seq)
        if (fresh.length > 0) {
          await fs.promises.mkdir(path.dirname(file), { recursive: true })
          await fs.promises.appendFile(file, fresh.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 })
        }
        let compactedBytes = meta.compactedBytes
        let lines = posInt(meta.lines) !== undefined ? posInt(meta.lines) + fresh.length : undefined
        try {
          const stat = await fs.promises.stat(file)
          if (compactDue(stat.size, { ...meta, lines })) {
            const raw = await readLinesAsync(file)
            const c = compactedText(raw.length, dedupeEvents(raw))
            if (c.text !== null) await writeAtomicAsync(file, c.text)
            compactedBytes = c.text !== null ? Buffer.byteLength(c.text) : stat.size
            lines = c.lines
          }
        } catch { /* no file yet */ }
        const lastSeq = Math.max(from, ...fresh.map((e) => e.seq))
        if (fresh.length > 0) {
          await writeAtomicAsync(metaOf(base, space, id), JSON.stringify(normalizeMeta({ ...meta, lastSeq, compactedBytes, lines })))
        }
        return { appended: fresh.length, lastSeq }
      })
    },
    /** All events held for this session, ascending seq, unique (reconciling any overlapping coalesced ranges). */
    read(space, id) {
      if (typeof space !== 'string' || typeof id !== 'string') throw new Error('E_VALIDATION')
      return dedupeEvents(readLines(fileOf(base, space, id)))
    },
    readAsync(space, id) {
      if (typeof space !== 'string' || typeof id !== 'string') return Promise.reject(new Error('E_VALIDATION'))
      return enqueue(space, id, async () => dedupeEvents(await readLinesAsync(fileOf(base, space, id))))
    },
    meta(space, id) {
      try { return JSON.parse(fs.readFileSync(metaOf(base, space, id), 'utf8')) } catch { return {} }
    },
    metaAsync(space, id) {
      if (typeof space !== 'string' || typeof id !== 'string') return Promise.reject(new Error('E_VALIDATION'))
      return enqueue(space, id, async () => {
        try { return JSON.parse(await fs.promises.readFile(metaOf(base, space, id), 'utf8')) } catch { return {} }
      })
    },
    setMeta(space, id, meta) {
      const value = normalizeMeta({ ...meta, ...bookkeeping(this.meta(space, id)) })
      writeAtomic(metaOf(base, space, id), JSON.stringify(value))
      return value
    },
    setMetaAsync(space, id, meta) {
      if (typeof space !== 'string' || typeof id !== 'string') return Promise.reject(new Error('E_VALIDATION'))
      return enqueue(space, id, async () => {
        let prev = {}
        try { prev = JSON.parse(await fs.promises.readFile(metaOf(base, space, id), 'utf8')) } catch { prev = {} }
        const value = normalizeMeta({ ...meta, ...bookkeeping(prev) })
        await writeAtomicAsync(metaOf(base, space, id), JSON.stringify(value))
        return value
      })
    },
    drop(space, id) {
      for (const f of [fileOf(base, space, id), metaOf(base, space, id)]) { try { fs.unlinkSync(f) } catch { /* absent */ } }
      return true
    },
    dropAsync(space, id) {
      if (typeof space !== 'string' || typeof id !== 'string') return Promise.reject(new Error('E_VALIDATION'))
      return enqueue(space, id, async () => {
        for (const f of [fileOf(base, space, id), metaOf(base, space, id)]) {
          try { await fs.promises.unlink(f) } catch { /* absent */ }
        }
        return true
      })
    },
    pathOf(space, id) { return fileOf(base, space, id) },
  }
}

/** IPC: main-window-only, arguments validated again here (the page is the trust boundary's untrusted side). */
function registerSessionLogIpc({ app, ipcMain, trusted }) {
  const base = path.join(process.env.AA_HOME || app.getPath('userData'), 'session-logs')
  const log = createSessionLog(base)
  const handle = (channel, fn) => ipcMain.handle(channel, async (e, arg) => {
    try {
      trusted(e)
      const space = typeof arg?.space === 'string' ? arg.space : ''
      const id = typeof arg?.id === 'string' ? arg.id : ''
      if (!space || !id) throw new Error('E_VALIDATION')
      return { ok: true, value: await fn(space, id, arg) }
    } catch (err) { return { ok: false, error: String(err && err.message || err).slice(0, 200) } }
  })
  handle('aa:sessionlog:read', (space, id) => log.readAsync(space, id))
  handle('aa:sessionlog:append', (space, id, arg) => log.appendAsync(space, id, arg.events))
  handle('aa:sessionlog:meta', (space, id) => log.metaAsync(space, id))
  handle('aa:sessionlog:setmeta', (space, id, arg) => log.setMetaAsync(space, id, arg.meta))
  handle('aa:sessionlog:drop', (space, id) => log.dropAsync(space, id))
  return log
}

module.exports = { createSessionLog, registerSessionLogIpc }
