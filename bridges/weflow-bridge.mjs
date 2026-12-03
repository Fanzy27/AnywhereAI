#!/usr/bin/env node
/**
 * Standalone WeFlow -> AnywhereAI ingest bridge (zero external dependencies, Node 24+).
 * For users who run WeFlow on a machine without the AnywhereAI Desktop App.
 *
 * Licensing boundary: WeFlow (CC BY-NC-SA 4.0) is installed and run independently by the user.
 * This bridge only speaks HTTP to WeFlow's local API (loopback only, default http://127.0.0.1:5031)
 * and forwards only the targets explicitly enabled in AnywhereAI's `/api/v1/ingest/config`.
 *
 * Usage (recommended — using the `anywhereai-source.json` downloaded from AnywhereAI):
 *   AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
 *     node bridges/weflow-bridge.mjs [--once] [--weflow-url http://127.0.0.1:5031] [--interval 20] [--state ~/.anywhereai-weflow.json]
 *
 * Or via explicit environment variables:
 *   AA_HUB_URL=https://hub.example.com AA_SOURCE_TOKEN=aai_... [WEFLOW_API_TOKEN=...] \
 *     node bridges/weflow-bridge.mjs [--config ./anywhereai-source.json] [--once]
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

export function parseArgs(argv, env = process.env) {
  const out = {
    once: false,
    configFile: env.AA_SOURCE_CONFIG_FILE || '',
    weflowUrl: env.WEFLOW_URL || 'http://127.0.0.1:5031',
    intervalSec: Number(env.WEFLOW_POLL_SEC || 20),
    stateFile: env.WEFLOW_STATE_FILE || '',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--once') out.once = true
    else if (a === '--config' && argv[i + 1]) out.configFile = argv[++i]
    else if (a === '--weflow-url' && argv[i + 1]) out.weflowUrl = argv[++i]
    else if (a === '--interval' && argv[i + 1]) out.intervalSec = Number(argv[++i])
    else if (a === '--state' && argv[i + 1]) out.stateFile = argv[++i]
  }
  return out
}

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

export function loadBridgeConfig(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv, env)
  let fileCfg = {}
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
  }
  const rawBaseUrl = env.AA_HUB_URL || env.AA_BASE_URL || fileCfg.hubUrl || ''
  const sourceToken = env.AA_SOURCE_TOKEN || fileCfg.token || ''
  const weflowToken = env.WEFLOW_API_TOKEN || env.WEFLOW_TOKEN || fileCfg.weflowToken || ''
  if (!rawBaseUrl) throw new Error('E_HUB_URL_INVALID')
  if (typeof sourceToken !== 'string' || !sourceToken || sourceToken.length > 256 || /[\r\n]/.test(sourceToken)) {
    throw new Error('E_SOURCE_TOKEN_REQUIRED')
  }
  return {
    baseUrl: assertValidHubUrl(rawBaseUrl),
    sourceToken,
    weflowUrl: assertLoopback(args.weflowUrl),
    weflowToken: typeof weflowToken === 'string' ? weflowToken : '',
    once: args.once,
    intervalSec: Number.isFinite(args.intervalSec) && args.intervalSec >= 3 ? args.intervalSec : 20,
    stateFile: args.stateFile,
  }
}

function assertLoopback(raw) {
  let u
  try {
    u = new URL(String(raw || ''))
  } catch {
    throw new Error('E_CONNECTOR_CONFIG')
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error('WeFlow URL must use http or https on a loopback address')
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error('WeFlow URL must not contain credentials, query, or fragment')
  }
  const h = u.hostname.toLowerCase()
  if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') {
    throw new Error('WeFlow URL must be a loopback address (127.0.0.1 / localhost)')
  }
  return u.origin + u.pathname.replace(/\/+$/, '')
}

function decodeXmlEntities(raw) {
  return String(raw || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&amp;/g, '&')
    .trim()
}

function extractXmlTag(xml, tag) {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(xml)
  return m ? decodeXmlEntities(m[1]) : ''
}

function formatWeFlowText(m) {
  let quoteSender = ''
  let quoteBody = ''
  let mainText = String(m.parsedContent || m.content || m.text || '').trim()

  if (typeof m.replyToContent === 'string' && m.replyToContent.trim()) {
    quoteBody = m.replyToContent.trim()
    quoteSender = String(m.replyToSender || m.replyToName || '').trim()
  } else if (m.quote && typeof m.quote === 'object' && typeof m.quote.content === 'string' && m.quote.content.trim()) {
    quoteBody = m.quote.content.trim()
    quoteSender = String(m.quote.accountName || m.quote.senderName || m.quote.sender || '').trim()
  }

  // Parse WeChat XML <refermsg> / <appmsg> when raw XML is returned in content/parsedContent.
  if (mainText.includes('<refermsg>') || mainText.includes('<appmsg')) {
    const referBlock = /<refermsg(?:\s[^>]*)?>([\s\S]*?)<\/refermsg>/i.exec(mainText)?.[1] ?? ''
    if (referBlock) {
      const refContent = extractXmlTag(referBlock, 'content')
      const refSender = extractXmlTag(referBlock, 'displayname')
      if (!quoteBody && refContent) {
        quoteBody = refContent
        if (!quoteSender && refSender) quoteSender = refSender
      }
      const withoutRefer = mainText.replace(/<refermsg(?:\s[^>]*)?>[\s\S]*?<\/refermsg>/gi, '')
      const appTitle = extractXmlTag(withoutRefer, 'title')
      if (appTitle) mainText = appTitle
    }
  }

  const parts = []
  if (quoteBody) {
    const cleanQuote = quoteBody.replace(/\s*\r?\n\s*/g, ' ').trim()
    const prefix = quoteSender ? `${quoteSender}: ` : ''
    parts.push(`> ${(prefix + cleanQuote).slice(0, 160)}`)
  }
  if (mainText) parts.push(mainText)
  else if (m.mediaType) parts.push(`[${m.mediaType}]`)
  return parts.join('\n').trim().slice(0, 90_000)
}

function boundedWeFlowExternalId(talker, suffix) {
  const full = `weflow:${talker}:${suffix}`
  if (full.length <= 300) return full
  const h = createHash('sha256').update(talker).digest('hex').slice(0, 16)
  const avail = Math.max(0, 300 - 'weflow:'.length - suffix.length - h.length - 2)
  return `weflow:${talker.slice(0, avail)}_${h}:${suffix}`.slice(0, 300)
}

function loadCursors(file) {
  if (!file || !existsSync(file)) return {}
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} }
}

function saveCursors(file, cursors) {
  if (!file) return
  writeFileSync(resolve(file), JSON.stringify(cursors, null, 2), { mode: 0o600 })
}

function extractArray(body, keys) {
  if (Array.isArray(body)) return body
  if (body && typeof body === 'object') {
    for (const k of keys) if (Array.isArray(body[k])) return body[k]
    if (body.data && typeof body.data === 'object') {
      for (const k of keys) if (Array.isArray(body.data[k])) return body.data[k]
    }
  }
  return []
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
  if (!res.ok) throw new Error(`AnywhereAI ${path} HTTP ${res.status}`)
  return res.json()
}

export async function runWeFlowSyncCycle({ baseUrl, sourceToken, weflowUrl, weflowToken, cursors, fetchFn = fetch }) {
  const wfBase = assertLoopback(weflowUrl)
  const wfHeaders = weflowToken ? { Authorization: `Bearer ${weflowToken}` } : {}
  const cfg = await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/config', {}, fetchFn)
  if (cfg.paused) return { paused: true, discovered: 0, accepted: 0 }

  const sessRes = await fetchFn(`${wfBase}/api/v1/sessions?limit=500`, {
    headers: wfHeaders,
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  })
  if (sessRes.status === 401 || sessRes.status === 403) throw new Error('E_CONNECTOR_AUTH')
  if (!sessRes.ok) throw new Error(`WeFlow /api/v1/sessions HTTP ${sessRes.status}`)
  const rawSessions = extractArray(await sessRes.json(), ['sessions', 'items', 'list', 'data'])
  const subjects = []
  for (const s of rawSessions) {
    const talker = String(s.talker ?? s.username ?? s.wxid ?? s.id ?? '').trim()
    if (!talker) continue
    const isGroup = Boolean(s.isGroup || s.isChatRoom) || s.type === 'group' || s.sessionType === 'group' || s.chatType === 'group' || talker.endsWith('@chatroom')
    const label = String(s.remark || s.displayName || s.nickName || s.name || talker).trim().slice(0, 200)
    subjects.push({ id: `${isGroup ? 'wechat:group' : 'wechat:private'}:${talker}`, kind: isGroup ? 'group' : 'person', label })
  }

  if (subjects.length > 0) {
    await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/catalog', { method: 'POST', body: { subjects: subjects.slice(0, 2000) } }, fetchFn)
  }

  const monitoring = cfg.monitoring || { mode: 'selected', targets: [] }
  const targets = monitoring.mode === 'all'
    ? subjects
    : (monitoring.targets || []).filter((t) => t.enabled)

  const defaultStartSec = Math.floor((Date.now() - 24 * 3600_000) / 1000)
  const events = []
  const nextCursors = new Map()
  const nonZeroId = (v) => {
    if (v === undefined || v === null) return ''
    const s = String(v).trim()
    return s && !/^0+$/.test(s) ? s : ''
  }
  for (const target of targets) {
    const talker = target.id.replace(/^wechat:(group|private):/, '')
    const prevSec = Number(cursors[target.id] || 0)
    const startSec = prevSec > 0 ? Math.max(prevSec - 1, 0) : defaultStartSec
    const pageLimit = 100
    let offset = 0
    let maxSec = prevSec
    const seenIds = new Set()
    let targetTruncated = false
    for (let page = 0; page < 5; page++) {
      const qs = new URLSearchParams({ talker, limit: String(pageLimit), offset: String(offset), start: String(startSec) })
      const msgRes = await fetchFn(`${wfBase}/api/v1/messages?${qs}`, {
        headers: wfHeaders,
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      })
      if (msgRes.status === 401 || msgRes.status === 403) throw new Error('E_CONNECTOR_AUTH')
      if (!msgRes.ok) {
        targetTruncated = true
        break
      }
      const msgBody = await msgRes.json()
      const list = extractArray(msgBody, ['messages', 'items', 'data'])
      if (list.length === 0) break
      for (const m of list) {
        const rawTs = Number(m.createTime ?? m.timestamp ?? 0)
        const tsMs = rawTs > 1e12 ? Math.floor(rawTs) : rawTs > 0 ? Math.floor(rawTs * 1000) : Date.now()
        const tsSec = Math.floor(tsMs / 1000)
        if (tsSec > maxSec) maxSec = tsSec
        const text = formatWeFlowText(m)
        if (!text) continue
        const isSelf = m.isSend === true || m.isSend === 1 || m.isSend === '1' || m.isSend === 'true' || m.isSelf === true
        const senderKey = String(
          m.senderUsername ||
          m.sender ||
          m.senderDisplayName ||
          m.senderName ||
          m.accountName ||
          (isSelf ? '__self__' : ''),
        )
        const stableId = nonZeroId(m.serverId) || nonZeroId(m.platformMessageId) || nonZeroId(m.localId) || nonZeroId(m.id)
        const idSuffix = stableId
          ? stableId
          : `h_${createHash('sha256').update(`${talker}:${tsMs}:${senderKey}:${text}`).digest('hex').slice(0, 24)}`
        const extId = boundedWeFlowExternalId(talker, idSuffix)
        if (seenIds.has(extId)) continue
        seenIds.add(extId)
        const actor = isSelf
          ? '我'
          : String(m.senderDisplayName || m.senderName || m.accountName || m.nickName || m.sender || m.senderUsername || target.label).trim().slice(0, 300)
        events.push({
          externalId: extId,
          occurredAt: new Date(tsMs).toISOString(),
          kind: 'message',
          actor,
          conversation: target.label,
          title: '',
          text,
          subject: { id: target.id, kind: target.kind, label: target.label },
        })
      }
      if (!msgBody?.hasMore || list.length < pageLimit) break
      offset += list.length
      if (page === 4) targetTruncated = true
    }
    if (maxSec > 0 && !targetTruncated) nextCursors.set(target.id, String(maxSec))
  }

  let accepted = 0
  for (let i = 0; i < events.length; i += 500) {
    const r = await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/events', {
      method: 'POST',
      body: { events: events.slice(i, i + 500) },
    }, fetchFn)
    accepted += r.accepted || 0
  }
  // Only commit cursor advancement AFTER AnywhereAI acknowledges all event batches.
  for (const [k, v] of nextCursors) {
    cursors[k] = v
  }
  await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/heartbeat', { method: 'POST', body: { status: 'ok' } }, fetchFn)
  return { paused: false, discovered: subjects.length, accepted }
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
      hint: 'Pass AA_SOURCE_CONFIG_FILE=./anywhereai-source.json (or --config <file>) or set AA_HUB_URL + AA_SOURCE_TOKEN.',
    }))
    process.exit(2)
  }
  const cursors = loadCursors(cfg.stateFile)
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
        const res = await runWeFlowSyncCycle({
          baseUrl: cfg.baseUrl,
          sourceToken: cfg.sourceToken,
          weflowUrl: cfg.weflowUrl,
          weflowToken: cfg.weflowToken,
          cursors,
        })
        saveCursors(cfg.stateFile, cursors)
        console.log(JSON.stringify({ ok: true, ...res, at: new Date().toISOString() }))
      } catch (err) {
        if (stopping) break
        const code = err instanceof Error && /^E_[A-Z0-9_]+$/.test(err.message) ? err.message : 'E_CONNECTOR_UNAVAILABLE'
        console.error(JSON.stringify({ ok: false, code, at: new Date().toISOString() }))
        await aaFetch(cfg.baseUrl, cfg.sourceToken, '/api/v1/ingest/heartbeat', {
          method: 'POST',
          body: { status: 'error', errorCode: code },
        }).catch(() => {})
      }
      if (cfg.once || stopping) break
      await pause(Math.max(cfg.intervalSec, 3) * 1000, undefined, { signal: stopController.signal }).catch(() => {})
    }
  }
  try {
    await loop()
  } finally {
    stopController.abort()
  }
}
