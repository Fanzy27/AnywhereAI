#!/usr/bin/env node
/**
 * Standalone WeFlow -> AnywhereAI ingest bridge (zero external dependencies, Node 24+).
 * For users who run WeFlow on a machine without the AnywhereAI Desktop App.
 *
 * Licensing boundary: WeFlow (CC BY-NC-SA 4.0) is installed and run independently by the user.
 * This bridge only speaks HTTP/SSE to WeFlow's local API (loopback only, default http://127.0.0.1:5031)
 * and forwards only the targets explicitly enabled in AnywhereAI's `/api/v1/ingest/config`.
 *
 * Usage:
 *   AA_BASE_URL=https://hub.example.com AA_SOURCE_TOKEN=aai_... WEFLOW_TOKEN=... \
 *     node bridges/weflow-bridge.mjs [--once] [--weflow-url http://127.0.0.1:5031] [--interval 20] [--state ~/.anywhereai-weflow.json]
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

function parseArgs(argv) {
  const out = {
    once: false,
    weflowUrl: process.env.WEFLOW_URL || 'http://127.0.0.1:5031',
    intervalSec: Number(process.env.WEFLOW_POLL_SEC || 20),
    stateFile: process.env.WEFLOW_STATE_FILE || '',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--once') out.once = true
    else if (a === '--weflow-url' && argv[i + 1]) out.weflowUrl = argv[++i]
    else if (a === '--interval' && argv[i + 1]) out.intervalSec = Number(argv[++i])
    else if (a === '--state' && argv[i + 1]) out.stateFile = argv[++i]
  }
  return out
}

function assertLoopback(raw) {
  const u = new URL(raw)
  const h = u.hostname.toLowerCase()
  if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') {
    throw new Error('WeFlow URL must be a loopback address (127.0.0.1 / localhost)')
  }
  return u.origin + u.pathname.replace(/\/+$/, '')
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

async function aaFetch(baseUrl, token, path, opts = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    method: opts.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`AnywhereAI ${path} HTTP ${res.status}`)
  return res.json()
}

export async function runWeFlowSyncCycle({ baseUrl, sourceToken, weflowUrl, weflowToken, cursors, fetchFn = fetch }) {
  const wfBase = assertLoopback(weflowUrl)
  const wfHeaders = weflowToken ? { Authorization: `Bearer ${weflowToken}` } : {}
  const cfg = await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/config')
  if (cfg.paused) return { paused: true, discovered: 0, accepted: 0 }

  const sessRes = await fetchFn(`${wfBase}/api/v1/sessions`, { headers: wfHeaders, signal: AbortSignal.timeout(10_000) })
  if (!sessRes.ok) throw new Error(`WeFlow /api/v1/sessions HTTP ${sessRes.status}`)
  const rawSessions = extractArray(await sessRes.json(), ['sessions', 'items', 'list', 'data'])
  const subjects = []
  for (const s of rawSessions) {
    const talker = String(s.talker ?? s.username ?? s.wxid ?? s.id ?? '').trim()
    if (!talker) continue
    const isGroup = Boolean(s.isGroup || s.isChatRoom) || s.type === 'group' || talker.endsWith('@chatroom')
    const label = String(s.remark || s.displayName || s.nickName || s.name || talker).trim().slice(0, 200)
    subjects.push({ id: `${isGroup ? 'wechat:group' : 'wechat:private'}:${talker}`, kind: isGroup ? 'group' : 'person', label })
  }

  if (subjects.length > 0) {
    await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/catalog', { method: 'POST', body: { subjects } })
  }

  const monitoring = cfg.monitoring || { mode: 'selected', targets: [] }
  const targets = monitoring.mode === 'all'
    ? subjects
    : (monitoring.targets || []).filter((t) => t.enabled)

  const defaultStartSec = Math.floor((Date.now() - 24 * 3600_000) / 1000)
  const events = []
  for (const target of targets) {
    const talker = target.id.replace(/^wechat:(group|private):/, '')
    const prevSec = Number(cursors[target.id] || 0)
    const startSec = prevSec > 0 ? Math.max(prevSec - 1, 0) : defaultStartSec
    const qs = new URLSearchParams({ talker, limit: '100', offset: '0', start: String(startSec) })
    const msgRes = await fetchFn(`${wfBase}/api/v1/messages?${qs}`, { headers: wfHeaders, signal: AbortSignal.timeout(15_000) })
    if (!msgRes.ok) continue
    const list = extractArray(await msgRes.json(), ['messages', 'items', 'data'])
    let maxSec = prevSec
    for (const m of list) {
      const rawTs = Number(m.createTime ?? m.timestamp ?? 0)
      const tsMs = rawTs > 1e12 ? Math.floor(rawTs) : rawTs > 0 ? Math.floor(rawTs * 1000) : Date.now()
      const tsSec = Math.floor(tsMs / 1000)
      if (tsSec > maxSec) maxSec = tsSec
      const text = String(m.parsedContent || m.content || m.text || '').trim().slice(0, 90_000)
      if (!text) continue
      const rawId = m.serverId ?? m.platformMessageId ?? m.localId ?? m.id
      const extId = rawId != null && String(rawId).trim()
        ? `weflow:${talker}:${String(rawId).trim()}`
        : `weflow:${talker}:h_${createHash('sha256').update(`${talker}:${tsMs}:${text}`).digest('hex').slice(0, 24)}`
      const actor = (m.isSend === true || m.isSend === 1)
        ? '我'
        : String(m.senderName || m.sender || m.senderUsername || target.label).trim().slice(0, 300)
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
    if (maxSec > 0) cursors[target.id] = String(maxSec)
  }

  let accepted = 0
  for (let i = 0; i < events.length; i += 500) {
    const r = await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/events', {
      method: 'POST',
      body: { events: events.slice(i, i + 500) },
    })
    accepted += r.accepted || 0
  }
  await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/heartbeat', { method: 'POST', body: { status: 'ok' } })
  return { paused: false, discovered: subjects.length, accepted }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2))
  const baseUrl = process.env.AA_BASE_URL || ''
  const sourceToken = process.env.AA_SOURCE_TOKEN || ''
  const weflowToken = process.env.WEFLOW_TOKEN || ''
  if (!baseUrl || !sourceToken) {
    console.error('AA_BASE_URL and AA_SOURCE_TOKEN are required')
    process.exit(2)
  }
  const cursors = loadCursors(args.stateFile)
  let stopping = false
  process.on('SIGINT', () => { stopping = true })
  process.on('SIGTERM', () => { stopping = true })

  const loop = async () => {
    while (!stopping) {
      try {
        const res = await runWeFlowSyncCycle({ baseUrl, sourceToken, weflowUrl: args.weflowUrl, weflowToken, cursors })
        saveCursors(args.stateFile, cursors)
        console.log(JSON.stringify({ ok: true, ...res, at: new Date().toISOString() }))
      } catch (err) {
        console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
        await aaFetch(baseUrl, sourceToken, '/api/v1/ingest/heartbeat', {
          method: 'POST',
          body: { status: 'error', errorCode: 'E_CONNECTOR_UNAVAILABLE' },
        }).catch(() => {})
      }
      if (args.once || stopping) break
      await new Promise((r) => setTimeout(r, Math.max(args.intervalSec, 3) * 1000))
    }
  }
  await loop()
}
