#!/usr/bin/env node
/**
 * Universal local folder / file -> AnywhereAI ingest bridge (zero external dependencies, Node 24+).
 *
 * Syncs locally saved meeting notes, Markdown/TXT transcripts, personal notes, or JSON exports
 * (normalized / ChatLab) from any directory or single file into AnywhereAI's standard open ingest API
 * (`POST /api/v1/ingest/push`).
 *
 * Key capabilities:
 * - Supports `.md`, `.markdown`, `.txt`, and `.json` (normalized or ChatLab exports).
 * - Automatically splits long meeting transcripts along Markdown heading/paragraph boundaries so
 *   every chunk is read losslessly by the Monitor Bot.
 * - Tracks per-file SHA-256 content hashes in `--state`: unchanged files are skipped, and edited
 *   notes emit a clean versioned `externalId` without triggering `409 E_CONFLICT`.
 * - Security: requires HTTPS (or loopback HTTP), reads tokens only from config file or env vars,
 *   and never prints note contents or tokens to logs.
 *
 * Usage:
 *   AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
 *     node bridges/folder-bridge.mjs --path ~/Documents/Meetings --kind meeting [--once] [--interval 30] [--state ~/.anywhereai-folder.json]
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, relative, resolve, sep } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const DEFAULT_EXTS = ['.md', '.markdown', '.txt', '.json']
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_SCAN_DEPTH = 5
const MAX_FILES_PER_SCAN = 500
const DEFAULT_CHUNK_CHARS = 6_000
const MAX_PUSH_BATCH_BYTES = 1_500_000

const VALID_KINDS = new Set(['meeting', 'note', 'message', 'email'])
const VALID_SUBJECT_KINDS = new Set(['meeting', 'feed', 'group', 'person', 'channel', 'mailbox'])
const VALID_GROUP_BY = new Set(['file', 'folder', 'single'])

export function assertValidHubUrl(raw) {
  let u
  try {
    u = new URL(String(raw || ''))
  } catch {
    throw new Error('E_HUB_URL_INVALID')
  }
  const h = u.hostname.toLowerCase()
  const isLoopback = h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
  if (
    !['https:', 'http:'].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (u.protocol === 'http:' && !isLoopback)
  ) {
    throw new Error('E_HTTPS_REQUIRED')
  }
  return u.origin + u.pathname.replace(/\/+$/, '')
}

export function parseArgs(argv, env = process.env) {
  const out = {
    once: false,
    configFile: env.AA_SOURCE_CONFIG_FILE || '',
    targetPath: env.AA_FOLDER_PATH || '',
    kind: env.AA_EVENT_KIND || 'meeting',
    subjectKind: env.AA_SUBJECT_KIND || '',
    groupBy: env.AA_GROUP_BY || 'file',
    subjectId: env.AA_SUBJECT_ID || '',
    subjectLabel: env.AA_SUBJECT_LABEL || '',
    actor: env.AA_DEFAULT_ACTOR || '',
    extensions: env.AA_EXTENSIONS || '',
    chunkChars: Number(env.AA_CHUNK_CHARS || DEFAULT_CHUNK_CHARS),
    intervalSec: Number(env.AA_POLL_SEC || 30),
    stateFile: env.AA_FOLDER_STATE_FILE || '',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--once') out.once = true
    else if (a === '--config' && argv[i + 1]) out.configFile = argv[++i]
    else if ((a === '--path' || a === '--dir' || a === '--file') && argv[i + 1]) out.targetPath = argv[++i]
    else if (a === '--kind' && argv[i + 1]) out.kind = argv[++i]
    else if (a === '--subject-kind' && argv[i + 1]) out.subjectKind = argv[++i]
    else if (a === '--group-by' && argv[i + 1]) out.groupBy = argv[++i]
    else if (a === '--subject-id' && argv[i + 1]) out.subjectId = argv[++i]
    else if (a === '--subject-label' && argv[i + 1]) out.subjectLabel = argv[++i]
    else if (a === '--actor' && argv[i + 1]) out.actor = argv[++i]
    else if (a === '--ext' && argv[i + 1]) out.extensions = argv[++i]
    else if (a === '--chunk-chars' && argv[i + 1]) out.chunkChars = Number(argv[++i])
    else if (a === '--interval' && argv[i + 1]) out.intervalSec = Number(argv[++i])
    else if (a === '--state' && argv[i + 1]) out.stateFile = argv[++i]
    else if (!a.startsWith('--') && !out.targetPath) out.targetPath = a
  }
  return out
}

export function loadBridgeConfig(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv, env)
  let fileCfg = {}
  let configDir = process.cwd()
  if (args.configFile) {
    const p = resolve(args.configFile)
    const info = statSync(p)
    if (!info.isFile() || info.size > 16384) throw new Error('E_SOURCE_CONFIG_INVALID')
    const parsed = JSON.parse(readFileSync(p, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('E_SOURCE_CONFIG_INVALID')
    }
    if (parsed.protocolVersion !== undefined && parsed.protocolVersion !== '1') {
      throw new Error('E_PROTOCOL_UNSUPPORTED')
    }
    fileCfg = parsed
    configDir = dirname(p)
  }
  const rawBaseUrl = env.AA_HUB_URL || env.AA_BASE_URL || fileCfg.hubUrl || ''
  const sourceToken = env.AA_SOURCE_TOKEN || fileCfg.token || ''
  const rawTarget = args.targetPath || fileCfg.path || fileCfg.file || ''
  if (!rawBaseUrl) throw new Error('E_HUB_URL_INVALID')
  if (typeof sourceToken !== 'string' || !sourceToken || sourceToken.length > 256 || /[\r\n]/.test(sourceToken)) {
    throw new Error('E_SOURCE_TOKEN_REQUIRED')
  }
  if (!rawTarget || typeof rawTarget !== 'string') throw new Error('E_PATH_REQUIRED')

  const kind = VALID_KINDS.has(args.kind) ? args.kind : 'meeting'
  const defaultSubjectKind = kind === 'meeting' ? 'meeting' : kind === 'email' ? 'mailbox' : 'feed'
  const subjectKind = VALID_SUBJECT_KINDS.has(args.subjectKind) ? args.subjectKind : defaultSubjectKind
  const groupBy = VALID_GROUP_BY.has(args.groupBy) ? args.groupBy : 'file'
  const extensions = args.extensions
    ? args.extensions
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
        .map((s) => (s.startsWith('.') ? s : `.${s}`))
    : DEFAULT_EXTS
  const chunkChars = Number.isFinite(args.chunkChars) && args.chunkChars >= 500
    ? Math.min(Math.floor(args.chunkChars), 20_000)
    : DEFAULT_CHUNK_CHARS

  return {
    baseUrl: assertValidHubUrl(rawBaseUrl),
    sourceToken,
    targetPath: resolve(args.targetPath ? process.cwd() : configDir, rawTarget),
    kind,
    subjectKind,
    groupBy,
    subjectId: args.subjectId.trim(),
    subjectLabel: args.subjectLabel.trim(),
    actor: args.actor.trim(),
    extensions,
    chunkChars,
    once: args.once,
    intervalSec: Number.isFinite(args.intervalSec) && args.intervalSec >= 5 ? args.intervalSec : 30,
    stateFile: args.stateFile,
  }
}

/** Parse optional YAML frontmatter at top of a Markdown file without external deps. */
export function parseFrontmatter(raw) {
  const normalized = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (!match) return { meta: {}, body: normalized }
  const meta = {}
  for (const line of match[1].split('\n')) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!kv) continue
    let val = kv[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    meta[kv[1].toLowerCase()] = val
  }
  return { meta, body: match[2] }
}

/** Extract a human-readable document title from frontmatter, first Markdown H1, or filename. */
export function extractMarkdownTitle(raw, fallbackName) {
  const { meta, body } = parseFrontmatter(raw)
  if (meta.title && meta.title.trim()) return meta.title.trim().slice(0, 200)
  for (const line of body.split('\n').slice(0, 30)) {
    const h1 = /^#\s+(.+?)\s*#*\s*$/.exec(line.trim())
    if (h1 && h1[1].trim()) return h1[1].trim().slice(0, 200)
  }
  return String(fallbackName || 'Document').replace(/\.[^.]+$/, '').slice(0, 200)
}

function sliceSafeUtf16End(str, start, maxLen) {
  let end = Math.min(start + maxLen, str.length)
  if (end < str.length) {
    const code = str.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1
    }
  }
  if (end <= start) end = Math.min(start + 2, str.length)
  return end
}

/**
 * Split long Markdown/text documents into readable chunks <= `maxChars` along heading, paragraph, or line boundaries.
 * Short documents (<= `maxChars`) are returned as a single chunk untouched.
 */
export function chunkDocumentText(rawBody, maxChars = DEFAULT_CHUNK_CHARS) {
  const text = String(rawBody || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (!text) return []
  if (text.length <= maxChars) return [text]

  // First split by Markdown H1/H2/H3 section headings while keeping each heading attached to its section.
  const sections = []
  let current = []
  for (const line of text.split('\n')) {
    if (/^#{1,3}\s+/.test(line) && current.length > 0) {
      sections.push(current.join('\n').trim())
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) sections.push(current.join('\n').trim())

  const chunks = []
  let buf = ''
  const flushBuf = () => {
    if (buf.trim()) chunks.push(buf.trim())
    buf = ''
  }

  const pushOversizedParagraph = (para) => {
    flushBuf()
    const lines = para.split('\n')
    for (const rawLine of lines) {
      const line = rawLine
      if (line.length <= maxChars) {
        if (!buf) buf = line
        else if (buf.length + 1 + line.length <= maxChars) buf += '\n' + line
        else {
          flushBuf()
          buf = line
        }
      } else {
        flushBuf()
        let i = 0
        while (i < line.length) {
          const end = sliceSafeUtf16End(line, i, maxChars)
          const part = line.slice(i, end).trim()
          if (part) chunks.push(part)
          i = end
        }
      }
    }
    flushBuf()
  }

  const pushPiece = (piece) => {
    if (piece.length <= maxChars) {
      if (!buf) {
        buf = piece
      } else if (buf.length + 2 + piece.length <= maxChars) {
        buf += '\n\n' + piece
      } else {
        flushBuf()
        buf = piece
      }
      return
    }
    // Oversized section: split by paragraphs, then lines, then surrogate-safe hard slice as last resort.
    flushBuf()
    const paragraphs = piece.split(/\n{2,}/)
    for (const para of paragraphs) {
      const p = para.trim()
      if (!p) continue
      if (p.length <= maxChars) {
        if (!buf) buf = p
        else if (buf.length + 2 + p.length <= maxChars) buf += '\n\n' + p
        else { flushBuf(); buf = p }
      } else {
        pushOversizedParagraph(p)
      }
    }
    flushBuf()
  }

  for (const sec of sections) {
    if (sec) pushPiece(sec)
  }
  flushBuf()
  return chunks.filter(Boolean)
}

export function scanDirectoryFiles(targetPath, extensions = DEFAULT_EXTS) {
  const abs = resolve(targetPath)
  const st = statSync(abs)
  if (st.isFile()) {
    if (st.size === 0) return []
    if (st.size > MAX_FILE_BYTES) throw new Error('E_EXPORT_SIZE_LIMIT')
    return [{ absPath: abs, relPath: basename(abs), size: st.size, mtimeMs: st.mtimeMs }]
  }
  if (!st.isDirectory()) throw new Error('E_PATH_INVALID')

  const extSet = new Set(extensions.map((e) => e.toLowerCase()))
  const found = []
  const walk = (dir, depth) => {
    if (depth > MAX_SCAN_DEPTH || found.length >= MAX_FILES_PER_SCAN) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (found.length >= MAX_FILES_PER_SCAN) break
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue
      const full = resolve(dir, ent.name)
      if (ent.isDirectory()) {
        walk(full, depth + 1)
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase()
        if (!extSet.has(ext)) continue
        let info
        try {
          info = statSync(full)
        } catch {
          continue
        }
        if (info.size === 0 || info.size > MAX_FILE_BYTES) continue
        const rel = relative(abs, full).split(sep).join('/')
        found.push({ absPath: full, relPath: rel, size: info.size, mtimeMs: info.mtimeMs })
      }
    }
  }
  walk(abs, 0)
  return found
}

function normalizeSubjectId(prefix, raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_:./-]/gu, '_')
    .slice(0, 220)
  return `${prefix}:${clean || 'default'}`
}

function boundedExternalId(prefix, middle, suffix) {
  const full = `${prefix}${middle}${suffix}`
  if (full.length <= 300) return full
  const digest = createHash('sha256').update(middle).digest('hex').slice(0, 16)
  const avail = Math.max(0, 300 - prefix.length - suffix.length - digest.length - 1)
  return `${prefix}${middle.slice(0, avail)}_${digest}${suffix}`.slice(0, 300)
}

function parseTimestampMs(raw, fallbackMs) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? Math.floor(n) : Math.floor(n * 1000)
    const d = Date.parse(raw)
    if (Number.isFinite(d)) return d
  }
  return fallbackMs || Date.now()
}

function parseOccurredIso(metaDate, fallbackMs) {
  if (metaDate) {
    const t = Date.parse(metaDate)
    if (Number.isFinite(t)) return new Date(t).toISOString()
  }
  return new Date(fallbackMs || Date.now()).toISOString()
}

/** Convert one local file (`.md`, `.txt`, or `.json`) into normalized push events + content hash. */
export function buildEventsForFile(fileEntry, rawContent, opts) {
  const hash = createHash('sha256').update(rawContent).digest('hex')
  const shortHash = hash.slice(0, 12)
  const ext = extname(fileEntry.relPath).toLowerCase()
  const relNoExt = fileEntry.relPath.replace(/\.[^.]+$/, '')

  if (ext === '.json') {
    let parsed
    try {
      parsed = JSON.parse(rawContent)
    } catch {
      return { hash, events: [], subjects: [] }
    }
    // 1) ChatLab JSON export
    if (parsed && typeof parsed === 'object' && parsed.chatlab && parsed.meta && Array.isArray(parsed.messages)) {
      const meta = parsed.meta
      const isGroup = meta.type === 'group'
      const subjId = `${meta.platform || 'chat'}:${isGroup ? 'group' : 'private'}:${meta.groupId || meta.name || relNoExt}`
      const subject = {
        id: subjId.slice(0, 300),
        kind: isGroup ? 'group' : 'person',
        label: String(meta.name || relNoExt).slice(0, 200),
      }
      const events = []
      for (let i = 0; i < parsed.messages.length; i++) {
        const m = parsed.messages[i]
        if (!m || typeof m !== 'object') continue
        const text = String(m.content ?? '').trim()
        if (!text) continue
        const tsMs = parseTimestampMs(m.timestamp, fileEntry.mtimeMs)
        const pid = m.platformMessageId != null && String(m.platformMessageId).trim()
          ? String(m.platformMessageId).trim()
          : `${shortHash}:${i}`
        events.push({
          externalId: boundedExternalId('chatlab:', subjId, `:${pid}`),
          occurredAt: new Date(tsMs).toISOString(),
          kind: 'message',
          actor: String(m.accountName || m.sender || '').slice(0, 300),
          conversation: subject.label,
          title: '',
          text: text.slice(0, 90_000),
          subject,
        })
      }
      return { hash, events, subjects: [subject] }
    }
    // 2) Normalized JSON (`{ events: [...] }` or `[...]`)
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray(parsed.events) ? parsed.events : [])
    if (list.length > 0) {
      const subjectsMap = new Map()
      const events = []
      for (let i = 0; i < list.length; i++) {
        const item = list[i]
        if (!item || typeof item !== 'object') continue
        const text = String(item.text ?? item.content ?? item.body ?? '').trim()
        if (!text) continue
        const subj = item.subject && typeof item.subject === 'object' && item.subject.id
          ? {
              id: String(item.subject.id).slice(0, 300),
              kind: VALID_SUBJECT_KINDS.has(item.subject.kind) ? item.subject.kind : opts.subjectKind,
              label: String(item.subject.label || item.conversation || relNoExt).slice(0, 200),
            }
          : {
              id: opts.subjectId || normalizeSubjectId(opts.subjectKind, relNoExt),
              kind: opts.subjectKind,
              label: (opts.subjectLabel || String(item.conversation || item.title || basename(relNoExt))).slice(0, 200),
            }
        subjectsMap.set(subj.id, subj)
        events.push({
          externalId: String(item.externalId || item.id || boundedExternalId('file:', relNoExt, `:${shortHash}:${i}`)).slice(0, 300),
          occurredAt: item.occurredAt ?? new Date(fileEntry.mtimeMs).toISOString(),
          kind: VALID_KINDS.has(item.kind) ? item.kind : opts.kind,
          actor: String(item.actor ?? item.sender ?? opts.actor ?? '').slice(0, 300),
          conversation: String(item.conversation ?? subj.label).slice(0, 300),
          title: String(item.title ?? '').slice(0, 500),
          text: text.slice(0, 90_000),
          subject: subj,
        })
      }
      return { hash, events, subjects: [...subjectsMap.values()] }
    }
    return { hash, events: [], subjects: [] }
  }

  // Markdown / Plain text document
  const { meta, body } = parseFrontmatter(rawContent)
  const title = extractMarkdownTitle(rawContent, basename(fileEntry.relPath))
  const chunks = chunkDocumentText(body, opts.chunkChars || DEFAULT_CHUNK_CHARS)
  if (chunks.length === 0) return { hash, events: [], subjects: [] }

  let subject
  if (opts.subjectId) {
    subject = {
      id: opts.subjectId.slice(0, 300),
      kind: opts.subjectKind,
      label: (opts.subjectLabel || title).slice(0, 200),
    }
  } else if (opts.groupBy === 'single') {
    const rootLabel = opts.subjectLabel || basename(resolve(opts.targetPath || '.'))
    subject = {
      id: normalizeSubjectId(opts.subjectKind, rootLabel),
      kind: opts.subjectKind,
      label: rootLabel.slice(0, 200),
    }
  } else if (opts.groupBy === 'folder') {
    const dirPart = dirname(fileEntry.relPath)
    const folderKey = dirPart === '.' ? basename(resolve(opts.targetPath || '.')) : dirPart
    subject = {
      id: normalizeSubjectId(opts.subjectKind, folderKey),
      kind: opts.subjectKind,
      label: (opts.subjectLabel || folderKey).slice(0, 200),
    }
  } else {
    subject = {
      id: normalizeSubjectId(opts.subjectKind, relNoExt),
      kind: opts.subjectKind,
      label: title.slice(0, 200),
    }
  }

  const occurredAt = parseOccurredIso(meta.date || meta.occurredat || meta.created, fileEntry.mtimeMs)
  const actor = String(meta.author || meta.speaker || meta.owner || opts.actor || '').slice(0, 300)
  const events = chunks.map((chunkText, idx) => ({
    externalId: boundedExternalId('file:', relNoExt, `:${shortHash}:p${idx + 1}`),
    occurredAt,
    kind: opts.kind,
    actor,
    conversation: subject.label,
    title: chunks.length > 1 ? `${title} (${idx + 1}/${chunks.length})`.slice(0, 500) : title.slice(0, 500),
    text: chunkText,
    subject,
  }))
  return { hash, events, subjects: [subject] }
}

function loadState(file) {
  if (!file || !existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(resolve(file), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function saveState(file, state) {
  if (!file) return
  writeFileSync(resolve(file), JSON.stringify(state, null, 2), { mode: 0o600 })
}

async function aaFetch(baseUrl, token, path, opts = {}, fetchFn = fetch) {
  const res = await fetchFn(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    method: opts.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    signal: AbortSignal.timeout(20_000),
    redirect: 'error',
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const code = typeof data?.error?.code === 'string' && /^E_[A-Z0-9_]+$/.test(data.error.code)
      ? data.error.code
      : ''
    const err = new Error(code || `AnywhereAI ${path} HTTP ${res.status}`)
    throw err
  }
  return data
}

function splitPushBatches(events, maxCount = 500, maxBytes = MAX_PUSH_BATCH_BYTES) {
  const batches = []
  let batch = []
  let bytes = 16 // '{"events":[]}'
  for (const ev of events) {
    const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1
    if (batch.length > 0 && (batch.length >= maxCount || bytes + evBytes > maxBytes)) {
      batches.push(batch)
      batch = []
      bytes = 16
    }
    batch.push(ev)
    bytes += evBytes
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

/** Last catalog posted per (hub, folder) in this process, so an unchanged catalog is re-sent at most every 30 min. */
const postedCatalogs = new Map()
const CATALOG_REFRESH_MS = 30 * 60 * 1000

export async function runFolderSyncCycle({
  baseUrl,
  sourceToken,
  targetPath,
  kind = 'meeting',
  subjectKind = 'meeting',
  groupBy = 'file',
  subjectId = '',
  subjectLabel = '',
  actor = '',
  extensions = DEFAULT_EXTS,
  chunkChars = DEFAULT_CHUNK_CHARS,
  state = {},
  fetchFn = fetch,
}) {
  const cfg = await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/config', {}, fetchFn)
  if (cfg.paused) return { paused: true, scanned: 0, syncedFiles: 0, accepted: 0, duplicates: 0, filtered: 0 }

  const monitoring = cfg.monitoring || { mode: 'all', targets: [] }
  const activeTargets = new Map(
    (monitoring.targets || []).filter((t) => t.enabled).map((t) => [t.id, t.kind]),
  )

  const files = scanDirectoryFiles(targetPath, extensions)
  const discovered = new Map()
  const pendingEvents = []
  const updatedHashes = new Map()
  const refreshed = new Map()
  const scopeKey = JSON.stringify(monitoring)

  for (const f of files) {
    // Unchanged size + mtime + scope: reuse the stored subjects instead of re-reading and re-hashing the file.
    const known = state[f.relPath]
    if (known && known.size === f.size && known.mtimeMs === f.mtimeMs && known.scopeKey === scopeKey && Array.isArray(known.subjects)) {
      for (const s of known.subjects) discovered.set(s.id, s)
      continue
    }
    let raw
    try {
      raw = readFileSync(f.absPath, 'utf8')
    } catch {
      continue
    }
    const { hash, events, subjects } = buildEventsForFile(f, raw, {
      targetPath,
      kind,
      subjectKind,
      groupBy,
      subjectId,
      subjectLabel,
      actor,
      chunkChars,
    })
    for (const s of subjects) discovered.set(s.id, s)

    // Re-evaluate if file content changed OR monitoring scope changed since last sync.
    const prev = state[f.relPath]
    const fileMeta = { size: f.size, mtimeMs: f.mtimeMs, subjects }
    if (prev && prev.hash === hash && prev.scopeKey === scopeKey) {
      refreshed.set(f.relPath, { ...prev, ...fileMeta })
      continue
    }

    const allowedEvents = monitoring.mode === 'all'
      ? events
      : events.filter((e) => activeTargets.get(e.subject.id) === e.subject.kind)

    pendingEvents.push(...allowedEvents)
    updatedHashes.set(f.relPath, { hash, scopeKey, syncedAt: Date.now(), ...fileMeta })
  }
  for (const [rel, entry] of refreshed) state[rel] = entry

  const catalog = [...discovered.values()].slice(0, 2000)
  const catalogKey = `${baseUrl}\u0000${targetPath}`
  const catalogFingerprint = createHash('sha256').update(JSON.stringify(catalog)).digest('hex')
  const lastCatalog = postedCatalogs.get(catalogKey)
  if (discovered.size > 0 && (lastCatalog?.fingerprint !== catalogFingerprint || Date.now() - lastCatalog.at > CATALOG_REFRESH_MS)) {
    await aaFetch(
      baseUrl,
      sourceToken,
      '/api/v1/ingest/catalog',
      { method: 'POST', body: { subjects: catalog } },
      fetchFn,
    )
    postedCatalogs.set(catalogKey, { fingerprint: catalogFingerprint, at: Date.now() })
  }

  let accepted = 0
  let duplicates = 0
  let filtered = 0
  for (const batch of splitPushBatches(pendingEvents)) {
    const r = await aaFetch(
      baseUrl,
      sourceToken,
      '/api/v1/ingest/push',
      { method: 'POST', body: { events: batch } },
      fetchFn,
    )
    accepted += r.accepted || 0
    duplicates += r.duplicates || 0
    filtered += r.filtered || 0
  }

  // Only advance state after server acknowledges ingestion.
  for (const [rel, entry] of updatedHashes) {
    state[rel] = entry
  }

  await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/heartbeat', { method: 'POST', body: { status: 'ok' } }, fetchFn)
  return {
    paused: false,
    scanned: files.length,
    syncedFiles: updatedHashes.size,
    accepted,
    duplicates,
    filtered,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let cfg
  try {
    cfg = loadBridgeConfig(process.argv.slice(2), process.env)
  } catch (err) {
    const code = err instanceof Error && /^E_[A-Z0-9_]+$/.test(err.message) ? err.message : 'E_SOURCE_CONFIG_INVALID'
    console.error(JSON.stringify({
      level: 'error',
      code,
      hint: 'Pass AA_SOURCE_CONFIG_FILE=./anywhereai-source.json (or --config <file>) and --path <dir-or-file>.',
    }))
    process.exit(2)
  }

  const state = loadState(cfg.stateFile)
  let stopping = false
  const stopController = new AbortController()
  const stop = () => {
    stopping = true
    stopController.abort()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  const loop = async () => {
    while (!stopping) {
      try {
        const res = await runFolderSyncCycle({ ...cfg, state })
        saveState(cfg.stateFile, state)
        console.log(JSON.stringify({ ok: true, ...res, at: new Date().toISOString() }))
      } catch (err) {
        if (stopping) break
        const code = err instanceof Error && /^E_[A-Z0-9_]+$/.test(err.message) ? err.message : 'E_BRIDGE_FAILED'
        console.error(JSON.stringify({ ok: false, code, at: new Date().toISOString() }))
        await aaFetch(cfg.baseUrl, cfg.sourceToken, '/api/v1/ingest/heartbeat', {
          method: 'POST',
          body: { status: 'error', errorCode: code },
        }).catch(() => {})
      }
      if (cfg.once || stopping) break
      await pause(Math.max(cfg.intervalSec, 5) * 1000, undefined, { signal: stopController.signal }).catch(() => {})
    }
  }
  try {
    await loop()
  } finally {
    stopController.abort()
  }
}
