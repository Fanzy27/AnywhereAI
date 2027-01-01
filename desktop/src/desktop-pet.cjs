'use strict'
/**
 * AnywhereAI Desktop Pet host (Electron main process).
 *
 * Implements the "1+2 hybrid" Edge-Peeking Guardian Q-Cat with Scheme A (4-Tab Integrated Panel):
 *  - Always-on-top (`floating` on macOS so Finder `kCGDraggingWindowLevel` drops land cleanly & screenshot
 *    tools stay above it; `screen-saver` on Windows/Linux) un-minimizable transparent BrowserWindow
 *    (`visibleOnAllWorkspaces`, including macOS Fullscreen Spaces); stays permanently on top even when
 *    AnywhereAI is minimized or hidden.
 *  - Three pixel-locked window modes so idle footprint stays tiny while alerts & panel never clip `workArea`:
 *      1. `idle`  — snug Q-cat only (124×82 bottom / 82×124 side / 124×98 free), always ready to catch OS
 *                   Finder file drops cleanly without falling through to Finder behind the cat!
 *      2. `alert` — compact persistent floating card for pending Approvals, Questions, or imminent Schedule
 *                   reminders (NEVER for ordinary agent replies); never steals focus and stays visible until
 *                   acted upon or snoozed ("稍后处理"), while still accepting Finder drops onto cat or card!
 *      3. `panel` — Scheme A 4-tab integrated panel (对话 / 审批 / 待办 / 日程) directly targeting the Super
 *                   Agent (Anywhere), with file/image drag-drop attachment bar and native region screenshot.
 *  - Main-process `screen.getCursorScreenPoint()` hit-tester (works even during active macOS Finder
 *    `NSDraggingSession` drags where renderer `mousemove` is suppressed!).
 */
const path = require('node:path')
const fs = require('node:fs')
const { fileURLToPath } = require('node:url')

const VALID_DOCKS = new Set(['bottom', 'left', 'right', 'free'])
const VALID_SCALES = new Set(['sm', 'md', 'lg'])
const VALID_MODES = new Set(['idle', 'alert', 'panel'])
const SCALE_FACTORS = { sm: 0.86, md: 1.0, lg: 1.18 }

const MAX_ATTACHMENTS = 4
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_ATTACHMENT_B64_CHARS = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 64

const DEFAULT_PET_CONFIG = Object.freeze({
  enabled: false,
  configured: false,
  dock: 'bottom',
  scale: 'md',
  autoSleep: true,
  showProactivePill: true,
  anchorX: null,
  anchorY: null,
})

// Ultra-snug idle footprint hugging the Q-cat + spirit orb so idle window never steals desktop space
// AND keeps `ignoresMouseEvents = false` so Finder drops land on the cat on the very first pixel!
const COMPACT_SIZE = {
  bottom: { width: 128, height: 84,  localX: 60, localY: 72 },
  left:   { width: 84,  height: 128, localX: 12, localY: 60 },
  right:  { width: 84,  height: 128, localX: 72, localY: 68 },
  free:   { width: 128, height: 102, localX: 60, localY: 72 },
}

const ALERT_W = 308
const ALERT_H = 180
const PANEL_W = 336
const PANEL_H = 420
const MARGIN = 12

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.xml': 'application/xml',
  '.csv': 'text/csv',
  '.log': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.go': 'text/plain',
  '.rs': 'text/plain',
  '.java': 'text/plain',
  '.c': 'text/plain',
  '.cpp': 'text/plain',
  '.h': 'text/plain',
  '.swift': 'text/plain',
  '.sh': 'text/x-shellscript',
  '.sql': 'text/plain',
  '.svg': 'image/svg+xml',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
})

const clamp = (v, min, max) => Math.max(min, Math.min(max, v))
const clampCount = (v, max = 999999) => {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(max, Math.floor(n))
}

/**
 * Resolve the always-on-top window level for the desktop pet.
 * On macOS, `screen-saver` (level 1000) sits ABOVE `kCGDraggingWindowLevel` (500), which causes
 * Finder's dragged file proxy to slide behind the pet and macOS CoreDrag to skip the pet window
 * completely as a drag destination. Using `floating` (level 3, matching dsh-pet) keeps the pet
 * above normal & fullscreen app windows (with `visibleOnFullScreen`) while natively accepting
 * Finder file drops and yielding to system menus & screenshot overlays.
 */
function resolvePetAlwaysOnTopLevel(platform = process.platform) {
  return platform === 'darwin' ? 'floating' : 'screen-saver'
}

/**
 * True when AnywhereAI's main window is currently visible, unminimized, and focused in the foreground.
 * Proactive desktop pet alert cards are suppressed while the user is actively looking at the main UI.
 */
function isMainWindowActive(mainWin) {
  if (!mainWin || typeof mainWin.isDestroyed !== 'function' || mainWin.isDestroyed()) return false
  try {
    if (typeof mainWin.isMinimized === 'function' && mainWin.isMinimized()) return false
    if (typeof mainWin.isVisible === 'function' && !mainWin.isVisible()) return false
    return typeof mainWin.isFocused === 'function' ? Boolean(mainWin.isFocused()) : false
  } catch {
    return false
  }
}

function inferMimeFromName(name) {
  const ext = path.extname(String(name || '')).toLowerCase()
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

function normalizePetConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_PET_CONFIG.enabled,
    configured: typeof src.configured === 'boolean' ? src.configured : DEFAULT_PET_CONFIG.configured,
    dock: VALID_DOCKS.has(src.dock) ? src.dock : DEFAULT_PET_CONFIG.dock,
    scale: VALID_SCALES.has(src.scale) ? src.scale : DEFAULT_PET_CONFIG.scale,
    autoSleep: typeof src.autoSleep === 'boolean' ? src.autoSleep : DEFAULT_PET_CONFIG.autoSleep,
    showProactivePill: typeof src.showProactivePill === 'boolean' ? src.showProactivePill : DEFAULT_PET_CONFIG.showProactivePill,
    anchorX: typeof src.anchorX === 'number' && Number.isFinite(src.anchorX) ? Math.round(src.anchorX) : null,
    anchorY: typeof src.anchorY === 'number' && Number.isFinite(src.anchorY) ? Math.round(src.anchorY) : null,
  }
}

function defaultAnchorForWorkArea(wa) {
  return {
    dock: 'bottom',
    anchorX: Math.round(wa.x + wa.width * 0.78),
    anchorY: Math.round(wa.y + wa.height),
  }
}

function resolvePetDock(screenX, screenY, wa, opts = {}) {
  const edgeSnap = typeof opts.edgeSnap === 'number' ? opts.edgeSnap : 64
  const bottomSnap = typeof opts.bottomSnap === 'number' ? opts.bottomSnap : 58
  const padX = Math.min(68, Math.floor(wa.width / 2))
  const padY = Math.min(84, Math.floor(wa.height / 2))
  const minX = wa.x + padX
  const maxX = Math.max(minX, wa.x + wa.width - padX)
  const minY = wa.y + padY
  const maxY = Math.max(minY, wa.y + wa.height - padY)

  const dLeft = Math.abs(screenX - wa.x)
  const dRight = Math.abs(wa.x + wa.width - screenX)
  const dBottom = Math.abs(wa.y + wa.height - screenY)

  if (screenX <= wa.x + edgeSnap && dLeft <= dRight && dLeft <= dBottom + 16) {
    return { dock: 'left', anchorX: Math.round(wa.x + Math.min(6, Math.floor(wa.width / 2))), anchorY: Math.round(clamp(screenY, minY, maxY)) }
  }
  if (screenX >= wa.x + wa.width - edgeSnap && dRight < dLeft && dRight <= dBottom + 16) {
    return { dock: 'right', anchorX: Math.round(wa.x + wa.width - Math.min(6, Math.floor(wa.width / 2))), anchorY: Math.round(clamp(screenY, minY, maxY)) }
  }
  if (screenY >= wa.y + wa.height - bottomSnap) {
    return { dock: 'bottom', anchorX: Math.round(clamp(screenX, minX, maxX)), anchorY: Math.round(wa.y + wa.height) }
  }
  const freePadX = Math.min(92, Math.floor(wa.width / 2))
  const freeMinX = wa.x + freePadX
  const freeMaxX = Math.max(freeMinX, wa.x + wa.width - freePadX)
  const freeTopPad = Math.min(92, Math.floor(wa.height / 2))
  const freeBotPad = Math.min(40, Math.floor(wa.height / 2))
  const freeMinY = wa.y + freeTopPad
  const freeMaxY = Math.max(freeMinY, wa.y + wa.height - freeBotPad)
  return {
    dock: 'free',
    anchorX: Math.round(clamp(screenX, freeMinX, freeMaxX)),
    anchorY: Math.round(clamp(screenY, freeMinY, freeMaxY)),
  }
}

/**
 * Compute pixel-locked transparent BrowserWindow bounds + local cat anchor across `idle`, `alert`, and `panel` modes.
 * Also accepts legacy `panelOpen` / `'spotlight'` alias cleanly.
 */
function computePetWindowBounds({ dock, anchorX, anchorY, wa, panelOpen, viewMode }) {
  const safeDock = VALID_DOCKS.has(dock) ? dock : 'bottom'
  const normMode = viewMode === 'spotlight' ? 'panel' : viewMode
  const mode = VALID_MODES.has(normMode) ? normMode : (panelOpen ? 'panel' : 'idle')

  let ax = anchorX
  let ay = anchorY
  if (safeDock === 'bottom') {
    ax = clamp(ax, wa.x + 76, wa.x + wa.width - 76)
    ay = wa.y + wa.height
  } else if (safeDock === 'left') {
    ax = wa.x + 6
    ay = clamp(ay, wa.y + 88, wa.y + wa.height - 88)
  } else if (safeDock === 'right') {
    ax = wa.x + wa.width - 6
    ay = clamp(ay, wa.y + 88, wa.y + wa.height - 88)
  } else {
    ax = clamp(ax, wa.x + 92, wa.x + wa.width - 92)
    ay = clamp(ay, wa.y + 92, wa.y + wa.height - 40)
  }

  if (mode === 'idle') {
    const spec = COMPACT_SIZE[safeDock]
    let wx = Math.round(ax - spec.localX)
    let wy = Math.round(ay - spec.localY)
    if (safeDock === 'bottom' || safeDock === 'free') {
      wx = clamp(wx, wa.x, Math.max(wa.x, wa.x + wa.width - spec.width))
    }
    if (safeDock === 'left') wx = Math.round(wa.x)
    if (safeDock === 'right') wx = Math.round(wa.x + wa.width - spec.width)
    if (safeDock === 'left' || safeDock === 'right' || safeDock === 'free') {
      wy = clamp(wy, wa.y, Math.max(wa.y, wa.y + wa.height - spec.height))
    }
    return {
      bounds: { x: wx, y: wy, width: spec.width, height: spec.height },
      anchorX: Math.round(ax),
      anchorY: Math.round(ay),
      localX: Math.round(ax - wx),
      localY: Math.round(ay - wy),
      dock: safeDock,
      panelSide: safeDock === 'left' ? 'right' : safeDock === 'right' ? 'left' : 'above',
      viewMode: 'idle',
    }
  }

  const cardW = mode === 'alert' ? ALERT_W : PANEL_W
  const cardH = mode === 'alert' ? ALERT_H : PANEL_H
  const maxWinH = Math.max(220, wa.height - 12)

  if (safeDock === 'left') {
    const width = Math.min(cardW + 92, Math.max(260, wa.width - 12))
    const height = Math.min(Math.max(cardH + 32, mode === 'alert' ? 212 : 454), maxWinH)
    const wx = Math.round(wa.x)
    const wy = Math.round(clamp(ay - Math.round(height / 2), wa.y + 4, Math.max(wa.y + 4, wa.y + wa.height - height - 4)))
    return {
      bounds: { x: wx, y: wy, width, height },
      anchorX: Math.round(ax),
      anchorY: Math.round(ay),
      localX: Math.round(ax - wx),
      localY: Math.round(ay - wy),
      dock: safeDock,
      panelSide: 'right',
      viewMode: mode,
    }
  }
  if (safeDock === 'right') {
    const width = Math.min(cardW + 92, Math.max(260, wa.width - 12))
    const height = Math.min(Math.max(cardH + 32, mode === 'alert' ? 212 : 454), maxWinH)
    const wx = Math.round(wa.x + wa.width - width)
    const wy = Math.round(clamp(ay - Math.round(height / 2), wa.y + 4, Math.max(wa.y + 4, wa.y + wa.height - height - 4)))
    return {
      bounds: { x: wx, y: wy, width, height },
      anchorX: Math.round(ax),
      anchorY: Math.round(ay),
      localX: Math.round(ax - wx),
      localY: Math.round(ay - wy),
      dock: safeDock,
      panelSide: 'left',
      viewMode: mode,
    }
  }

  const width = Math.min(cardW + 28, Math.max(260, wa.width - MARGIN * 2))
  const catFoot = safeDock === 'bottom' ? 14 : 42
  const height = Math.min(cardH + 98 + catFoot, maxWinH)
  const openBelow = safeDock === 'free' && (ay - wa.y) < (cardH + 84)
  const wx = Math.round(clamp(ax - Math.round(width / 2), wa.x + MARGIN, Math.max(wa.x + MARGIN, wa.x + wa.width - width - MARGIN)))
  let wy
  if (openBelow) {
    wy = Math.round(clamp(ay - 72, wa.y + 4, Math.max(wa.y + 4, wa.y + wa.height - height - 4)))
  } else {
    wy = Math.round(ay - (height - catFoot))
    if (wy < wa.y + 4) wy = Math.round(wa.y + 4)
  }
  return {
    bounds: { x: wx, y: wy, width, height },
    anchorX: Math.round(ax),
    anchorY: Math.round(ay),
    localX: Math.round(ax - wx),
    localY: Math.round(ay - wy),
    dock: safeDock,
    panelSide: openBelow ? 'below' : 'above',
    viewMode: mode,
  }
}

/**
 * Pure global-screen hit-test used by the main-process cursor poller so Finder drag-and-drop
 * flips `setIgnoreMouseEvents(false)` BEFORE the dragged file lands on the cat or persistent alert card!
 */
function isCursorInPetZone(pt, layout, pad = 20) {
  if (!pt || !layout || !layout.bounds) return false
  const x = Number(pt.x), y = Number(pt.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false

  // Idle & Panel windows snugly bound their interactive UI: keep interactive inside/near window!
  if (layout.viewMode === 'idle' || layout.viewMode === 'panel') {
    return true
  }

  // In `alert` mode, make the cat, the alert card, and the connecting corridor interactive (with magnetic halo),
  // while keeping transparent side corners outside the cat click-through to Finder/VS Code!
  const b = layout.bounds
  const inBox = (rx, ry, rw, rh) => x >= rx - pad && x <= rx + rw + pad && y >= ry - pad && y <= ry + rh + pad

  const dock = layout.dock || 'bottom'
  const ax = layout.anchorX
  const ay = layout.anchorY

  // 1. Cat zone
  if (dock === 'left') {
    if (inBox(ax - 8, ay - 56, 72, 118)) return true
  } else if (dock === 'right') {
    if (inBox(ax - 64, ay - 62, 72, 118)) return true
  } else {
    if (inBox(ax - 54, ay - 64, 114, dock === 'free' ? 86 : 74)) return true
  }

  // 2. Alert card zone (matches pet-renderer.js placement cleanly)
  if (layout.panelSide === 'right') {
    return inBox(ax + 54, b.y + 8, ALERT_W + 10, b.height - 16)
  }
  if (layout.panelSide === 'left') {
    return inBox(b.x + 8, b.y + 8, ALERT_W + 10, b.height - 16)
  }
  if (layout.panelSide === 'below') {
    return inBox(b.x + 10, ay + 16, b.width - 20, ALERT_H + 16)
  }
  // Default: card sits directly above cat
  return inBox(b.x + 10, b.y + 8, b.width - 20, Math.max(ALERT_H, ay - 56 - b.y))
}

const cutStr = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '')

function sanitizePetSnapshot(raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const moodList = new Set(['idle', 'working', 'thinking', 'waiting', 'done', 'sleep'])
  const waiting = Array.isArray(s.waiting) ? s.waiting.slice(0, 12).map((w) => ({
    id: cutStr(w?.id, 160),
    kind: w?.kind === 'approval' || w?.kind === 'question' ? w.kind : 'item',
    source: w?.source === 'demo' ? 'demo' : 'live',
    sessionId: cutStr(w?.sessionId, 160),
    requestId: cutStr(w?.requestId, 160),
    title: cutStr(w?.title, 140),
    detail: cutStr(w?.detail, 220),
    agentName: cutStr(w?.agentName, 60),
    options: Array.isArray(w?.options)
      ? w.options.slice(0, 6).map((o) => ({
          id: cutStr(o?.id, 80),
          label: cutStr(o?.label, 60),
          kind: cutStr(o?.kind, 32),
        }))
      : [],
    questionId: cutStr(w?.questionId, 80),
    questionText: cutStr(w?.questionText, 180),
    allowFreeText: Boolean(w?.allowFreeText),
  })) : []

  const todos = Array.isArray(s.todos) ? s.todos.slice(0, 12).map((td) => ({
    id: cutStr(td?.id, 160),
    text: cutStr(td?.text, 160),
    due: cutStr(td?.due, 32),
    overdue: Boolean(td?.overdue),
    priority: td?.priority === 'high' || td?.priority === 'medium' || td?.priority === 'low' ? td.priority : undefined,
    project: cutStr(td?.project, 60),
    docPath: cutStr(td?.docPath, 240),
  })) : []

  const events = Array.isArray(s.events) ? s.events.slice(0, 10).map((ev) => ({
    id: cutStr(ev?.id, 160),
    title: cutStr(ev?.title, 140),
    start: cutStr(ev?.start, 40),
    end: cutStr(ev?.end, 40),
    timeLabel: cutStr(ev?.timeLabel, 40),
    countdownLabel: cutStr(ev?.countdownLabel, 48),
    minutesUntil: typeof ev?.minutesUntil === 'number' && Number.isFinite(ev.minutesUntil) ? Math.round(ev.minutesUntil) : null,
    ongoing: Boolean(ev?.ongoing),
    allDay: Boolean(ev?.allDay),
    location: cutStr(ev?.location, 80),
  })) : []

  const reminders = Array.isArray(s.reminders) ? s.reminders.slice(0, 8).map((r) => ({
    id: cutStr(r?.id, 160),
    title: cutStr(r?.title, 140),
    body: cutStr(r?.body, 180),
    timeLabel: cutStr(r?.timeLabel, 48),
    dueSoon: Boolean(r?.dueSoon),
  })) : []

  const chiefMessages = Array.isArray(s.chiefMessages) ? s.chiefMessages.slice(-10).map((m) => ({
    id: cutStr(m?.id, 160),
    role: m?.role === 'user' ? 'user' : 'agent',
    text: cutStr(m?.text, 4200),
    streaming: Boolean(m?.streaming),
    at: typeof m?.at === 'number' && Number.isFinite(m.at) ? Math.round(m.at) : 0,
    attachments: Array.isArray(m?.attachments)
      ? m.attachments.slice(0, MAX_ATTACHMENTS).map((a) => ({
          name: cutStr(a?.name, 120),
          kind: a?.kind === 'image' ? 'image' : 'file',
        }))
      : [],
  })) : []

  return {
    lang: s.lang === 'en' ? 'en' : 'zh',
    theme: s.theme === 'dark' ? 'dark' : 'light',
    accent: /^#[0-9a-f]{3,8}$/i.test(String(s.accent || '')) ? String(s.accent) : '#d97757',
    accentHi: /^#[0-9a-f]{3,8}$/i.test(String(s.accentHi || '')) ? String(s.accentHi) : '#f2a88c',
    live: Boolean(s.live),
    petMood: moodList.has(s.petMood) ? s.petMood : 'idle',
    quietNow: Boolean(s.quietNow),
    workingCount: clampCount(s.workingCount),
    waitingCount: clampCount(s.waitingCount),
    openTodoCount: clampCount(s.openTodoCount),
    todayEventCount: clampCount(s.todayEventCount),
    chiefSessionId: cutStr(s.chiefSessionId, 160),
    chiefLabel: cutStr(s.chiefLabel, 60) || 'Anywhere',
    activeReplySessionId: cutStr(s.activeReplySessionId, 160),
    activeReplyLabel: cutStr(s.activeReplyLabel, 60),
    upcomingAlert: s.upcomingAlert && typeof s.upcomingAlert === 'object' ? {
      id: cutStr(s.upcomingAlert.id, 160),
      title: cutStr(s.upcomingAlert.title, 120),
      label: cutStr(s.upcomingAlert.label, 48),
      kind: s.upcomingAlert.kind === 'reminder' ? 'reminder' : 'event',
    } : null,
    waiting,
    todos,
    events,
    reminders,
    chiefMessages,
  }
}

function sanitizeIncomingAttachments(rawList) {
  if (!Array.isArray(rawList)) return []
  const out = []
  for (const item of rawList.slice(0, MAX_ATTACHMENTS)) {
    if (!item || typeof item !== 'object') continue
    const dataBase64 = typeof item.dataBase64 === 'string' ? item.dataBase64.trim() : ''
    if (!dataBase64 || dataBase64.length > MAX_ATTACHMENT_B64_CHARS) continue
    if (!/^[A-Za-z0-9+/=\s]+$/.test(dataBase64)) continue
    const name = cutStr(item.name, 160).trim() || 'attachment'
    const mediaType = cutStr(item.mediaType, 100).trim() || inferMimeFromName(name)
    const kind = mediaType === 'image/svg+xml'
      ? 'file'
      : (item.kind === 'image' || mediaType.startsWith('image/') ? 'image' : 'file')
    const size = typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
      ? Math.min(MAX_ATTACHMENT_BYTES, Math.round(item.size))
      : Math.round((dataBase64.length * 3) / 4)
    out.push({ name, kind, mediaType, size, dataBase64 })
  }
  return out
}

function sanitizeSafeExternalUrl(raw) {
  const s = cutStr(raw, 2048).trim()
  if (!s || /[\x00-\x1f\s]/.test(s)) return ''
  try {
    const u = new URL(s)
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') {
      return u.href
    }
  } catch { /* invalid URL */ }
  return ''
}

function sanitizePetAction(raw) {
  if (!raw || typeof raw !== 'object') return null
  const type = cutStr(raw.type, 40)
  const reqId = cutStr(raw.reqId, 64)
  switch (type) {
    case 'toggleTodo': {
      const id = cutStr(raw.id, 160)
      return id ? { type, reqId, id } : null
    }
    case 'addTodo':
    case 'quickCapture': {
      const text = cutStr(raw.text, 500).trim()
      return text ? { type, reqId, text } : null
    }
    case 'quickReply': {
      const text = cutStr(raw.text, 2000).trim()
      const sessionId = cutStr(raw.sessionId, 160)
      return text ? { type, reqId, text, ...(sessionId ? { sessionId } : {}) } : null
    }
    case 'chatAnywhere': {
      const text = cutStr(raw.text, 4000).trim()
      const attachments = sanitizeIncomingAttachments(raw.attachments)
      if (!text && attachments.length === 0) return null
      return {
        type,
        reqId,
        text,
        ...(attachments.length ? { attachments } : {}),
      }
    }
    case 'answerPending': {
      const id = cutStr(raw.id, 160)
      const source = raw.source === 'demo' ? 'demo' : 'live'
      const sessionId = cutStr(raw.sessionId, 160)
      const requestId = cutStr(raw.requestId, 160)
      const decision = ['allow_once', 'allow_always', 'deny'].includes(raw.decision) ? raw.decision : undefined
      const optionId = cutStr(raw.optionId, 80)
      const optionLabel = cutStr(raw.optionLabel, 120)
      const questionId = cutStr(raw.questionId, 80)
      const message = cutStr(raw.message, 1000).trim()
      if (!id && !requestId) return null
      return {
        type, reqId, id, source, sessionId, requestId,
        ...(decision ? { decision } : {}),
        ...(optionId ? { optionId } : {}),
        ...(optionLabel ? { optionLabel } : {}),
        ...(questionId ? { questionId } : {}),
        ...(message ? { message } : {}),
      }
    }
    case 'navigate': {
      const hash = cutStr(raw.hash, 480)
      return /^#\/[^\s\x00-\x1f]{0,460}$/.test(hash) ? { type, reqId, hash } : null
    }
    case 'openExternal': {
      const url = sanitizeSafeExternalUrl(raw.url)
      return url ? { type, reqId, url } : null
    }
    case 'openCapture':
    case 'openMain':
    case 'hidePet':
    case 'resetPosition':
      return { type, reqId }
    default:
      return null
  }
}

function decodeXmlEntities(s) {
  return String(s || '').replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_m, ent) => {
    const low = ent.toLowerCase()
    if (low === 'amp') return '&'
    if (low === 'lt') return '<'
    if (low === 'gt') return '>'
    if (low === 'quot') return '"'
    if (low === 'apos') return "'"
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16)
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10)
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    }
    return ''
  })
}

function decodeFileUriToPath(raw) {
  if (typeof raw !== 'string') return ''
  const s = raw.replace(/\0+$/g, '').trim()
  if (!s) return ''
  if (path.isAbsolute(s)) return s
  if (!/^file:\/\//i.test(s)) return ''
  // Ignore macOS unresolvable file-reference bookmark URLs (e.g. file:///.file/id=...)
  if (/^file:\/\/\/\.file\/id=/i.test(s)) return ''
  try {
    const fp = fileURLToPath(s)
    return path.isAbsolute(fp) ? fp : ''
  } catch {
    return ''
  }
}

function parseMacFilenamesPlist(xmlText) {
  const s = String(xmlText || '')
  if (!s || !s.includes('<string>')) return []
  const out = []
  const re = /<string>([\s\S]*?)<\/string>/gi
  let m
  while ((m = re.exec(s)) !== null && out.length < MAX_ATTACHMENTS * 2) {
    const decoded = decodeXmlEntities(m[1]).trim()
    if (decoded && path.isAbsolute(decoded)) out.push(decoded)
  }
  return out
}

function extractPathsFromUriList(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const fp = decodeFileUriToPath(t)
    if (fp) out.push(fp)
  }
  return out
}

function buildPreviewForImage(buf, mediaType, dataBase64, nativeImage) {
  let width
  let height
  let previewDataUrl = ''
  const inlineSafe = mediaType === 'image/png' || mediaType === 'image/jpeg' || mediaType === 'image/webp' || mediaType === 'image/gif'
  if (nativeImage && typeof nativeImage.createFromBuffer === 'function') {
    try {
      const img = nativeImage.createFromBuffer(buf)
      if (img && !img.isEmpty()) {
        const sz = img.getSize()
        if (sz && sz.width > 0 && sz.height > 0) {
          width = sz.width
          height = sz.height
        }
        if (!inlineSafe || buf.length > 4 * 1024 * 1024) {
          const thumb = sz && sz.width > 180 ? img.resize({ width: 180 }) : img
          previewDataUrl = thumb.toDataURL()
        }
      }
    } catch { /* fallback below */ }
  }
  if (!previewDataUrl && inlineSafe && buf.length <= 4 * 1024 * 1024) {
    previewDataUrl = `data:${mediaType};base64,${dataBase64}`
  }
  return { width, height, previewDataUrl }
}

function readLocalFilesSafe(filePaths, opts = {}) {
  const nativeImage = opts.nativeImage || null
  const files = []
  const seen = new Set()
  let skippedTooLarge = 0
  let skippedNonFiles = 0
  for (const rawEntry of Array.isArray(filePaths) ? filePaths : []) {
    if (files.length >= MAX_ATTACHMENTS) break
    const resolved = decodeFileUriToPath(rawEntry)
    if (!resolved || seen.has(resolved)) continue
    seen.add(resolved)
    try {
      const stat = fs.statSync(resolved)
      if (!stat.isFile()) {
        skippedNonFiles++
        continue
      }
      if (stat.size > MAX_ATTACHMENT_BYTES) {
        skippedTooLarge++
        continue
      }
      const buf = fs.readFileSync(resolved)
      const name = path.basename(resolved).slice(0, 160)
      const mediaType = inferMimeFromName(name)
      const kind = mediaType === 'image/svg+xml'
        ? 'file'
        : (mediaType.startsWith('image/') ? 'image' : 'file')
      const dataBase64 = buf.toString('base64')
      const imgMeta = kind === 'image' ? buildPreviewForImage(buf, mediaType, dataBase64, nativeImage) : {}
      files.push({
        name,
        kind,
        mediaType,
        size: buf.length,
        dataBase64,
        ...(imgMeta.previewDataUrl ? { previewDataUrl: imgMeta.previewDataUrl } : {}),
        ...(imgMeta.width ? { width: imgMeta.width } : {}),
        ...(imgMeta.height ? { height: imgMeta.height } : {}),
      })
    } catch { /* skip unreadable file */ }
  }
  return { files, skippedTooLarge, skippedNonFiles }
}

function clipboardExtForMime(mime) {
  if (mime === 'image/jpeg') return 'jpg'
  if (mime === 'image/webp') return 'webp'
  if (mime === 'image/gif') return 'gif'
  return 'png'
}

function sniffPetImageMime(buf) {
  if (!buf || buf.length < 3) return null
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return 'image/gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp'
  if (buf.length >= 4 && ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))) return 'image/tiff'
  return null
}

function buildImageAttachmentFromBuffer(rawBuf, rawMime, nativeImage) {
  if (!rawBuf || rawBuf.length === 0) return { attachment: null, skippedTooLarge: 0 }
  let buf = rawBuf
  let mediaType = sniffPetImageMime(rawBuf) || rawMime
  let width
  let height
  let img = null
  const universalNative = mediaType === 'image/png' || mediaType === 'image/jpeg' || mediaType === 'image/gif'

  if (nativeImage && typeof nativeImage.createFromBuffer === 'function') {
    try {
      img = nativeImage.createFromBuffer(rawBuf)
      if (img && !img.isEmpty()) {
        const sz = img.getSize()
        if (sz && sz.width > 0 && sz.height > 0) {
          width = sz.width
          height = sz.height
        }
        if (!universalNative) {
          const png = img.toPNG()
          if (png && png.length > 0) {
            buf = png
            mediaType = 'image/png'
          }
        }
      }
    } catch { /* keep raw buffer if valid */ }
  }

  if (buf.length > MAX_ATTACHMENT_BYTES && img && !img.isEmpty() && typeof img.toJPEG === 'function') {
    try {
      const jpg = img.toJPEG(88)
      if (jpg && jpg.length > 0 && jpg.length <= MAX_ATTACHMENT_BYTES) {
        buf = jpg
        mediaType = 'image/jpeg'
      }
    } catch { /* ignore */ }
  }

  if (buf.length > MAX_ATTACHMENT_BYTES) {
    return { attachment: null, skippedTooLarge: 1 }
  }
  if (!mediaType.startsWith('image/')) mediaType = 'image/png'

  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
  const ext = clipboardExtForMime(mediaType)
  const dataBase64 = buf.toString('base64')
  const preview = buildPreviewForImage(buf, mediaType, dataBase64, nativeImage)
  return {
    attachment: {
      name: `screenshot-${stamp}.${ext}`,
      kind: 'image',
      mediaType,
      size: buf.length,
      dataBase64,
      ...(preview.previewDataUrl ? { previewDataUrl: preview.previewDataUrl } : {}),
      ...(width || preview.width ? { width: width || preview.width } : {}),
      ...(height || preview.height ? { height: height || preview.height } : {}),
    },
    skippedTooLarge: 0,
  }
}

async function readClipboardAttachments({ clipboard, nativeImage } = {}) {
  if (!clipboard) return { files: [], skippedTooLarge: 0, skippedNonFiles: 0 }

  // Modern Electron 44+ async W3C ClipboardItem[] API (`clipboard.read()`)
  if (typeof clipboard.read === 'function') {
    try {
      const items = await clipboard.read()
      if (Array.isArray(items) && items.length > 0) {
        // Pass 1: Copied OS files take priority over Finder file-icon images on macOS!
        const filePaths = []
        for (const item of items) {
          const types = Array.isArray(item?.types) ? item.types : []
          const readBlobBuf = async (t) => {
            try {
              const blob = await item.getType(t)
              if (blob && typeof blob.arrayBuffer === 'function') {
                return Buffer.from(await blob.arrayBuffer())
              }
            } catch { /* ignore unreadable type */ }
            return null
          }

          const plistType = types.find((t) => t === 'electron application/osclipboard;format="NSFilenamesPboardType"')
          if (plistType) {
            const b = await readBlobBuf(plistType)
            if (b) filePaths.push(...parseMacFilenamesPlist(b.toString('utf8')))
          }

          const fileUrlType = types.find((t) => t === 'electron application/osclipboard;format="public.file-url"')
          if (fileUrlType && filePaths.length === 0) {
            const b = await readBlobBuf(fileUrlType)
            if (b) {
              const fp = decodeFileUriToPath(b.toString('utf8'))
              if (fp) filePaths.push(fp)
            }
          }

          const uriListType = types.find((t) => t === 'text/uri-list')
          if (uriListType && filePaths.length === 0) {
            const b = await readBlobBuf(uriListType)
            if (b) filePaths.push(...extractPathsFromUriList(b.toString('utf8')))
          }

          const winFileType = types.find((t) => t === 'electron application/osclipboard;format="FileNameW"')
          if (winFileType && filePaths.length === 0) {
            const b = await readBlobBuf(winFileType)
            if (b) {
              const fp = b.toString('utf16le').replace(/\0+$/g, '').trim()
              if (fp && path.isAbsolute(fp)) filePaths.push(fp)
            }
          }
        }
        if (filePaths.length > 0) {
          return readLocalFilesSafe(filePaths, { nativeImage })
        }

        // Pass 2: Clipboard images (screenshots from Cmd+Ctrl+Shift+4, Snipaste, WeChat, browser copy image, etc.)
        const imageTypeOrder = [
          ['image/png', 'image/png'],
          ['image/jpeg', 'image/jpeg'],
          ['image/webp', 'image/webp'],
          ['image/gif', 'image/gif'],
          ['image/bmp', 'image/bmp'],
          ['image/tiff', 'image/tiff'],
          ['electron application/osclipboard;format="public.png"', 'image/png'],
          ['electron application/osclipboard;format="public.tiff"', 'image/tiff'],
        ]
        const imageFiles = []
        let skippedTooLarge = 0
        for (const item of items) {
          if (imageFiles.length >= MAX_ATTACHMENTS) break
          const types = Array.isArray(item?.types) ? item.types : []
          for (const [clipType, mime] of imageTypeOrder) {
            if (!types.includes(clipType)) continue
            try {
              const blob = await item.getType(clipType)
              if (!blob || typeof blob.arrayBuffer !== 'function') continue
              const rawBuf = Buffer.from(await blob.arrayBuffer())
              const built = buildImageAttachmentFromBuffer(rawBuf, mime, nativeImage)
              skippedTooLarge += built.skippedTooLarge
              if (built.attachment) {
                imageFiles.push(built.attachment)
                break
              }
            } catch { /* try next format */ }
          }
        }
        if (imageFiles.length > 0 || skippedTooLarge > 0) {
          return { files: imageFiles, skippedTooLarge, skippedNonFiles: 0 }
        }
      }
    } catch { /* fall through to legacy fallback */ }
  }

  // Legacy Electron clipboard fallback (readBuffer / readImage)
  try {
    if (typeof clipboard.readBuffer === 'function') {
      const plistBuf = clipboard.readBuffer('NSFilenamesPboardType')
      if (plistBuf && plistBuf.length > 0) {
        const paths = parseMacFilenamesPlist(plistBuf.toString('utf8'))
        if (paths.length > 0) return readLocalFilesSafe(paths, { nativeImage })
      }
      const urlBuf = clipboard.readBuffer('public.file-url')
      if (urlBuf && urlBuf.length > 0) {
        const fp = decodeFileUriToPath(urlBuf.toString('utf8'))
        if (fp) return readLocalFilesSafe([fp], { nativeImage })
      }
    }
    if (typeof clipboard.readImage === 'function') {
      const img = clipboard.readImage()
      if (img && !img.isEmpty()) {
        const png = img.toPNG()
        const built = buildImageAttachmentFromBuffer(png, 'image/png', nativeImage)
        if (built.attachment || built.skippedTooLarge > 0) {
          return { files: built.attachment ? [built.attachment] : [], skippedTooLarge: built.skippedTooLarge, skippedNonFiles: 0 }
        }
      }
    }
  } catch { /* ignore */ }

  return { files: [], skippedTooLarge: 0, skippedNonFiles: 0 }
}

function createDesktopPetManager({
  app,
  BrowserWindow,
  Menu,
  screen,
  ipcMain,
  dialog,
  desktopCapturer,
  clipboard,
  nativeImage,
  systemPreferences,
  shell,
  openExternal,
  buildContextMenuTemplate,
  trusted,
  getMainWindow,
  showWindow,
  capture,
  onConfigChange,
  initialLang,
}) {
  const MAC = process.platform === 'darwin'
  const petStateFile = () => path.join(app.getPath('userData'), 'pet-state.json')
  const prefsFile = () => path.join(app.getPath('userData'), 'preferences.json')

  function readSavedConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(petStateFile(), 'utf8'))
      return normalizePetConfig(raw)
    } catch {
      try {
        const prefs = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'))
        if (prefs?.desktopPet && typeof prefs.desktopPet === 'object') {
          return normalizePetConfig(prefs.desktopPet)
        }
      } catch { /* ignore */ }
      return { ...DEFAULT_PET_CONFIG }
    }
  }

  function saveConfig(next) {
    try {
      const file = petStateFile()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file + '.tmp', JSON.stringify(next, null, 2), { mode: 0o600 })
      fs.renameSync(file + '.tmp', file)
    } catch { /* best effort */ }
  }

  let config = readSavedConfig()
  let petWin = null
  let snipWin = null
  let viewMode = 'idle' // 'idle' | 'alert' | 'panel'
  let lastSnapshot = sanitizePetSnapshot({
    ...(initialLang === 'en' || initialLang === 'zh' ? { lang: initialLang } : {}),
  })
  let dragOffset = null
  let lastLayout = null
  let isInteractive = true
  let capturingScreen = false
  let pickingFile = false
  let keepPanelOpen = false
  let panelFocusGraceUntil = 0
  let blurRecheckTimer = null
  let alertsSuppressed = isMainWindowActive(getMainWindow?.())
  let alertUnsuppressTimer = null
  let destroyingPet = false
  let cursorPollTimer = null
  let disposed = false

  function clearAlertUnsuppressTimer() {
    if (alertUnsuppressTimer) {
      clearTimeout(alertUnsuppressTimer)
      alertUnsuppressTimer = null
    }
  }

  function isPetWindowFocused() {
    if (!petWin || petWin.isDestroyed()) return false
    try {
      return typeof petWin.isFocused === 'function' ? Boolean(petWin.isFocused()) : false
    } catch {
      return false
    }
  }

  function syncMainWindowFocus({ immediateUnsuppress = false } = {}) {
    const mainActive = isMainWindowActive(getMainWindow?.())
    if (mainActive) {
      clearAlertUnsuppressTimer()
      const changed = !alertsSuppressed
      alertsSuppressed = true
      if (viewMode === 'alert') {
        viewMode = 'idle'
        applyLayout()
        return
      }
      if (changed) pushStateToPet()
      return
    }
    if (!alertsSuppressed) return

    // Moving focus from the main window directly to the pet window (e.g., clicking or dragging the cat
    // while the main window is open) should NOT flash a proactive alert card until the user leaves the app.
    if (isPetWindowFocused() && !immediateUnsuppress) return

    const releaseSuppression = () => {
      clearAlertUnsuppressTimer()
      if (isMainWindowActive(getMainWindow?.())) return
      if (isPetWindowFocused() && !immediateUnsuppress) return
      if (!alertsSuppressed) return
      alertsSuppressed = false
      pushStateToPet()
    }

    if (immediateUnsuppress) {
      releaseSuppression()
      return
    }
    clearAlertUnsuppressTimer()
    alertUnsuppressTimer = setTimeout(releaseSuppression, 140)
  }

  function clearBlurRecheck() {
    if (blurRecheckTimer) {
      clearTimeout(blurRecheckTimer)
      blurRecheckTimer = null
    }
  }

  function collapsePanelIfStillUnfocused() {
    clearBlurRecheck()
    if (!petWin || petWin.isDestroyed()) return
    if (viewMode !== 'panel' || dragOffset || capturingScreen || pickingFile || keepPanelOpen) return
    try {
      if (typeof petWin.isFocused === 'function' && petWin.isFocused()) return
    } catch { /* ignore */ }
    viewMode = 'idle'
    applyLayout()
  }

  function focusPetWindow() {
    if (!petWin || petWin.isDestroyed()) return
    try {
      petWin.setFocusable(true)
      if (typeof petWin.show === 'function') petWin.show()
      petWin.focus()
      petWin.webContents?.focus?.()
    } catch { /* ignore */ }
  }

  function getWorkAreaForPoint(x, y) {
    try {
      const display = Number.isFinite(x) && Number.isFinite(y)
        ? screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) })
        : screen.getPrimaryDisplay()
      return display.workArea
    } catch {
      return { x: 0, y: 24, width: 1440, height: 840 }
    }
  }

  function ensureAnchor() {
    const displays = screen.getAllDisplays()
    const hasPoint = typeof config.anchorX === 'number' && typeof config.anchorY === 'number'
    const pointValid = hasPoint && displays.some(({ workArea: a }) =>
      config.anchorX >= a.x - 12 && config.anchorX <= a.x + a.width + 12 &&
      config.anchorY >= a.y - 12 && config.anchorY <= a.y + a.height + 12)
    if (!pointValid) {
      const def = defaultAnchorForWorkArea(screen.getPrimaryDisplay().workArea)
      config = { ...config, ...def }
      saveConfig(config)
    }
  }

  function pinPetOnTop({ showIfHidden = true } = {}) {
    if (!petWin || petWin.isDestroyed() || destroyingPet || capturingScreen || !config.enabled) return
    try {
      if (petWin.isMinimized()) petWin.restore()
      petWin.setAlwaysOnTop(true, resolvePetAlwaysOnTopLevel(), MAC ? 0 : 1)
      if (showIfHidden && !petWin.isVisible()) {
        try { petWin.showInactive() } catch { petWin.show() }
      }
    } catch { /* best effort */ }
  }

  function setIgnoreMouse(ignore) {
    if (!petWin || petWin.isDestroyed()) return
    const nextInteractive = !ignore
    if (nextInteractive === isInteractive) return
    isInteractive = nextInteractive
    try {
      petWin.setIgnoreMouseEvents(ignore, { forward: true })
    } catch { /* ignore */ }
  }

  // Main-process 32ms cursor-proximity poller: only runs in `alert` mode (transparent click-through card),
  // so idle/panel modes incur zero continuous main-process polling overhead.
  function startCursorPoller() {
    if (viewMode !== 'alert') {
      stopCursorPoller()
      return
    }
    if (cursorPollTimer) return
    cursorPollTimer = setInterval(() => {
      if (!petWin || petWin.isDestroyed() || capturingScreen || destroyingPet) return
      if (viewMode !== 'alert' || dragOffset) {
        setIgnoreMouse(false)
        if (viewMode !== 'alert') stopCursorPoller()
        return
      }
      // In `alert` mode, flip interactive ON whenever cursor (or dragged Finder file) enters cat or alert card!
      try {
        const pt = screen.getCursorScreenPoint()
        const hit = isCursorInPetZone(pt, lastLayout, 36)
        setIgnoreMouse(!hit)
      } catch { /* ignore */ }
    }, 32)
  }

  function stopCursorPoller() {
    if (cursorPollTimer) {
      clearInterval(cursorPollTimer)
      cursorPollTimer = null
    }
  }

  function pushStateToPet() {
    if (!petWin || petWin.isDestroyed()) return
    const layout = lastLayout || computePetWindowBounds({
      dock: config.dock,
      anchorX: config.anchorX ?? 0,
      anchorY: config.anchorY ?? 0,
      wa: getWorkAreaForPoint(config.anchorX, config.anchorY),
      viewMode,
    })
    petWin.webContents.send('aa:pet-win:state', {
      enabled: config.enabled,
      dock: config.dock,
      scale: config.scale,
      scaleFactor: SCALE_FACTORS[config.scale] || 1.0,
      autoSleep: config.autoSleep,
      showProactivePill: config.showProactivePill,
      alertsSuppressed,
      viewMode,
      panelOpen: viewMode === 'panel',
      panelSide: layout.panelSide,
      localX: layout.localX,
      localY: layout.localY,
      winWidth: layout.bounds.width,
      winHeight: layout.bounds.height,
    })
  }

  function pushSnapshotToPet() {
    if (!petWin || petWin.isDestroyed()) return
    petWin.webContents.send('aa:pet-win:snapshot', lastSnapshot)
  }

  function broadcastConfigToMain() {
    try {
      const mainWin = getMainWindow?.()
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('aa:pet:config', { ...config })
      }
    } catch { /* ignore */ }
    try { onConfigChange?.({ ...config }) } catch { /* ignore */ }
  }

  function applyLayout({ focus = false } = {}) {
    if (!petWin || petWin.isDestroyed()) return
    ensureAnchor()
    const wa = getWorkAreaForPoint(config.anchorX, config.anchorY)
    const layout = computePetWindowBounds({
      dock: config.dock,
      anchorX: config.anchorX,
      anchorY: config.anchorY,
      wa,
      viewMode,
    })
    lastLayout = layout
    config = { ...config, anchorX: layout.anchorX, anchorY: layout.anchorY }
    try {
      petWin.setBounds(layout.bounds, false)
    } catch { /* ignore */ }
    pinPetOnTop({ showIfHidden: !capturingScreen })
    if (viewMode === 'alert') {
      startCursorPoller()
    } else {
      stopCursorPoller()
      setIgnoreMouse(false)
    }
    if (focus) {
      focusPetWindow()
    }
    pushStateToPet()
  }

  function destroySnipWindow() {
    if (snipWin && !snipWin.isDestroyed()) {
      try { snipWin.destroy() } catch { /* ignore */ }
    }
    snipWin = null
  }

  function createPetWindow() {
    if (disposed) return null
    if (petWin && !petWin.isDestroyed()) return petWin
    destroyingPet = false
    ensureAnchor()
    const wa = getWorkAreaForPoint(config.anchorX, config.anchorY)
    const layout = computePetWindowBounds({
      dock: config.dock,
      anchorX: config.anchorX,
      anchorY: config.anchorY,
      wa,
      viewMode: 'idle',
    })
    lastLayout = layout
    viewMode = 'idle'
    isInteractive = true
    alertsSuppressed = isMainWindowActive(getMainWindow?.())
    clearAlertUnsuppressTimer()

    petWin = new BrowserWindow({
      x: layout.bounds.x,
      y: layout.bounds.y,
      width: layout.bounds.width,
      height: layout.bounds.height,
      transparent: true,
      backgroundColor: '#00000000',
      frame: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      closable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: true,
      enableLargerThanScreen: true,
      hiddenInMissionControl: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'pet-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        navigateOnDragDrop: false,
      },
    })

    // Pin above normal & macOS Fullscreen Spaces BEFORE showing, using `floating` on macOS so
    // Finder drags (`kCGDraggingWindowLevel`) and standard window focus/blur work natively.
    try {
      if (MAC) petWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
      petWin.setAlwaysOnTop(true, resolvePetAlwaysOnTopLevel(), MAC ? 0 : 1)
      petWin.webContents.setBackgroundThrottling?.(false)
      // In snug `idle` mode, keep mouse events ON so Finder drops land immediately on the Q-cat!
      petWin.setIgnoreMouseEvents(false)
    } catch { /* platform optional */ }

    petWin.webContents.on('will-navigate', (e) => e.preventDefault())
    petWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    if (Menu && typeof buildContextMenuTemplate === 'function') {
      petWin.webContents.on('context-menu', (_e, params) => {
        const lang = (lastSnapshot?.lang || initialLang || 'zh') === 'en' ? 'en' : 'zh'
        const isEn = lang === 'en'
        const base = buildContextMenuTemplate(params, {
          mac: MAC,
          lang,
          onCopyText: (txt) => { try { clipboard?.writeText?.(txt) } catch { /* ignore */ } },
          onOpenLink: (url) => { openExternal?.(url) },
          onCopyImage: () => { try { petWin?.webContents?.copyImageAt?.(params.x, params.y) } catch { /* ignore */ } },
        })
        const petExtras = [
          ...(base.length > 0 ? [{ type: 'separator' }] : []),
          { label: isEn ? 'Open AnywhereAI' : '打开主窗口', click: () => showWindow?.() },
          { label: isEn ? 'Hide Desktop Pet' : '隐藏灵猫桌宠', click: () => { setEnabled(false) } },
        ]
        try {
          Menu.buildFromTemplate([...base, ...petExtras]).popup({ window: petWin })
        } catch { /* ignore */ }
      })
    }

    // Intercept standard edit shortcuts so Cmd+V pastes screenshots/copied files cleanly AND plain text pastes work!
    petWin.webContents.on('before-input-event', (event, input) => {
      if (!input || input.type !== 'keyDown' || input.alt) return
      const mod = MAC ? (input.meta && !input.control) : (input.control && !input.meta)
      if (!mod) return
      const key = String(input.key || '').toLowerCase()
      const code = String(input.code || '')
      if (key === 'v' && !input.shift) {
        event.preventDefault()
        void handlePetPasteShortcut()
      } else if ((key === 'c' || code === 'KeyC') && !input.shift) {
        event.preventDefault()
        try { petWin.webContents.copy() } catch { /* ignore */ }
        try { petWin.webContents.send('aa:pet-win:copy-selection') } catch { /* ignore */ }
      } else if (MAC && key === 'x' && !input.shift) {
        event.preventDefault()
        try { petWin.webContents.cut() } catch { /* ignore */ }
      } else if (MAC && key === 'a' && !input.shift) {
        event.preventDefault()
        try { petWin.webContents.selectAll() } catch { /* ignore */ }
      } else if (MAC && key === 'z') {
        event.preventDefault()
        try {
          if (input.shift) petWin.webContents.redo()
          else petWin.webContents.undo()
        } catch { /* ignore */ }
      }
    })

    petWin.once('ready-to-show', () => {
      if (!petWin || petWin.isDestroyed() || !config.enabled) return
      pinPetOnTop({ showIfHidden: true })
      if (viewMode === 'alert') startCursorPoller()
      else setIgnoreMouse(false)
      pushStateToPet()
      pushSnapshotToPet()
    })

    // Never allow OS/shortcut minimize or accidental hide while enabled!
    petWin.on('minimize', (e) => {
      e.preventDefault()
      pinPetOnTop({ showIfHidden: true })
    })
    petWin.on('close', (e) => {
      if (!destroyingPet && !disposed && config.enabled) e.preventDefault()
    })
    petWin.on('hide', () => {
      if (!capturingScreen && !destroyingPet && !disposed && config.enabled) {
        setTimeout(() => pinPetOnTop({ showIfHidden: true }), 45)
      }
    })

    petWin.on('focus', () => {
      clearBlurRecheck()
    })

    // Clicking outside an open Scheme A panel collapses the panel (NEVER collapses persistent `alert` cards,
    // pinned panels, panels with pending unsent attachments, nor during region screenshot / OS file picker / post-drop focus handoff!).
    petWin.on('blur', () => {
      if (viewMode === 'panel' && !dragOffset && !capturingScreen && !pickingFile && !keepPanelOpen) {
        const remaining = panelFocusGraceUntil - Date.now()
        if (remaining > 0) {
          // Never permanently drop a blur that fired during brief focus handoff:
          // re-check right after the grace window ends and collapse if still unfocused.
          clearBlurRecheck()
          blurRecheckTimer = setTimeout(collapsePanelIfStillUnfocused, remaining + 24)
        } else {
          clearBlurRecheck()
          viewMode = 'idle'
          applyLayout()
        }
      }
      // If alerts stayed suppressed only while focus sat on the pet window (from mainWin -> petWin),
      // leaving the pet for another app should cleanly release suppression.
      syncMainWindowFocus()
    })

    petWin.on('closed', () => {
      stopCursorPoller()
      clearBlurRecheck()
      clearAlertUnsuppressTimer()
      petWin = null
      viewMode = 'idle'
      dragOffset = null
      keepPanelOpen = false
      panelFocusGraceUntil = 0
      isInteractive = true
    })

    petWin.loadFile(path.join(__dirname, 'pet', 'pet.html'))
    return petWin
  }

  async function handlePetPasteShortcut() {
    if (!petWin || petWin.isDestroyed()) return
    const res = await readClipboardAttachments({ clipboard, nativeImage })
    if (!petWin || petWin.isDestroyed()) return
    if (res.files.length > 0 || res.skippedTooLarge > 0 || res.skippedNonFiles > 0) {
      panelFocusGraceUntil = Math.max(panelFocusGraceUntil, Date.now() + 700)
      if (viewMode !== 'panel') {
        viewMode = 'panel'
        applyLayout({ focus: true })
        setIgnoreMouse(false)
      }
      petWin.webContents.send('aa:pet-win:clipboard-files', res)
      return
    }
    try { petWin.webContents.paste() } catch { /* ignore */ }
  }

  function destroyPetWindow() {
    destroyingPet = true
    stopCursorPoller()
    clearBlurRecheck()
    clearAlertUnsuppressTimer()
    destroySnipWindow()
    if (!petWin || petWin.isDestroyed()) { petWin = null; destroyingPet = false; return }
    try { petWin.destroy() } catch { /* ignore */ }
    petWin = null
    viewMode = 'idle'
    dragOffset = null
    isInteractive = true
    destroyingPet = false
  }

  function configure(patch) {
    if (disposed) return { ...config }
    const p = patch && typeof patch === 'object' ? patch : {}
    const next = normalizePetConfig({ ...config, ...p, configured: true })
    const wasEnabled = config.enabled
    config = next
    saveConfig(config)

    if (config.enabled) {
      if (!petWin || petWin.isDestroyed()) createPetWindow()
      else applyLayout()
    } else if (wasEnabled || petWin) {
      destroyPetWindow()
    }
    broadcastConfigToMain()
    return { ...config }
  }

  function resetPosition() {
    const def = defaultAnchorForWorkArea(screen.getPrimaryDisplay().workArea)
    config = { ...config, ...def }
    saveConfig(config)
    viewMode = 'idle'
    if (petWin && !petWin.isDestroyed()) applyLayout()
    broadcastConfigToMain()
    return { ...config }
  }

  function startIfEnabled() {
    if (disposed || !config.enabled) return
    createPetWindow()
  }

  const trustedPet = (e) => {
    if (!petWin || petWin.isDestroyed() || e.sender !== petWin.webContents || e.senderFrame !== petWin.webContents.mainFrame) {
      throw new Error('forbidden')
    }
  }

  // ---------- Native Region Screenshot Capture ----------
  async function runScreenCapture() {
    if (!desktopCapturer || typeof desktopCapturer.getSources !== 'function') {
      return { ok: false, code: 'E_UNSUPPORTED' }
    }
    if (capturingScreen) return { ok: false, code: 'E_BUSY' }
    if (MAC && typeof systemPreferences?.getMediaAccessStatus === 'function') {
      try {
        const perm = systemPreferences.getMediaAccessStatus('screen')
        if (perm === 'denied' || perm === 'restricted') {
          return { ok: false, code: 'E_PERMISSION' }
        }
      } catch { /* continue */ }
    }
    capturingScreen = true
    const wasVisible = Boolean(petWin && !petWin.isDestroyed() && petWin.isVisible())

    try {
      const cursorPt = screen.getCursorScreenPoint?.() || { x: config.anchorX ?? 0, y: config.anchorY ?? 0 }
      const display = screen.getDisplayNearestPoint(cursorPt) || screen.getPrimaryDisplay()
      const dispSize = display.size || display.bounds || { width: 1440, height: 900 }
      const dispBounds = display.bounds || { x: 0, y: 0, width: dispSize.width, height: dispSize.height }
      const sf = Math.min(2, Math.max(1, display.scaleFactor || 1))
      const rawW = Math.round(dispSize.width * sf)
      const rawH = Math.round(dispSize.height * sf)
      const ratio = Math.min(1, 3840 / Math.max(1, rawW), 2160 / Math.max(1, rawH))
      const thumbW = Math.max(320, Math.round(rawW * ratio))
      const thumbH = Math.max(200, Math.round(rawH * ratio))

      if (wasVisible && petWin && !petWin.isDestroyed()) {
        try { petWin.hide() } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 95))
      }

      let sources
      try {
        sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: thumbW, height: thumbH },
        })
      } catch {
        const perm = MAC && typeof systemPreferences?.getMediaAccessStatus === 'function'
          ? systemPreferences.getMediaAccessStatus('screen')
          : 'granted'
        return { ok: false, code: perm !== 'granted' ? 'E_PERMISSION' : 'E_CAPTURE_FAILED' }
      }
      const chosen = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0]
      if (!chosen || !chosen.thumbnail || chosen.thumbnail.isEmpty()) {
        return { ok: false, code: 'E_PERMISSION' }
      }
      const imageDataUrl = chosen.thumbnail.toDataURL()

      return await new Promise((resolve) => {
        let settled = false
        let readySent = false
        const readyTimer = setTimeout(() => {
          finish({ ok: false, code: 'E_CAPTURE_FAILED' })
        }, 10_000)
        readyTimer.unref?.()

        const finish = (result) => {
          if (settled) return
          settled = true
          clearTimeout(readyTimer)
          ipcMain.removeListener('aa:pet-snip:ready', onReady)
          ipcMain.removeListener('aa:pet-snip:done', onDone)
          ipcMain.removeListener('aa:pet-snip:cancel', onCancel)
          destroySnipWindow()
          resolve(result)
        }

        const trustedSnip = (ev) =>
          Boolean(snipWin && !snipWin.isDestroyed() && ev.sender === snipWin.webContents && ev.senderFrame === snipWin.webContents.mainFrame)

        const onReady = (ev) => {
          if (!trustedSnip(ev) || readySent) return
          readySent = true
          clearTimeout(readyTimer)
          snipWin.webContents.send('aa:pet-snip:init', {
            imageDataUrl,
            lang: lastSnapshot.lang,
          })
          try { snipWin.show(); snipWin.focus() } catch { /* ignore */ }
        }

        const onDone = (ev, payload) => {
          if (!trustedSnip(ev)) return
          const dataUrl = typeof payload?.dataUrl === 'string' ? payload.dataUrl : ''
          const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
          if (!m || m[2].length > MAX_ATTACHMENT_B64_CHARS) {
            finish({ ok: false, code: 'E_INVALID_IMAGE' })
            return
          }
          const mediaType = m[1]
          const b64 = m[2]
          const ext = clipboardExtForMime(mediaType)
          const w = Math.max(1, Math.round(Number(payload?.width) || 0))
          const h = Math.max(1, Math.round(Number(payload?.height) || 0))
          const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
          const name = `screenshot-${stamp}.${ext}`
          finish({
            ok: true,
            attachment: {
              name,
              kind: 'image',
              mediaType,
              size: Math.round((b64.length * 3) / 4),
              dataBase64: b64,
              previewDataUrl: dataUrl,
              width: w,
              height: h,
            },
          })
        }

        const onCancel = (ev) => {
          if (!trustedSnip(ev)) return
          finish({ ok: false, canceled: true })
        }

        ipcMain.on('aa:pet-snip:ready', onReady)
        ipcMain.on('aa:pet-snip:done', onDone)
        ipcMain.on('aa:pet-snip:cancel', onCancel)

        snipWin = new BrowserWindow({
          x: dispBounds.x,
          y: dispBounds.y,
          width: dispBounds.width,
          height: dispBounds.height,
          frame: false,
          transparent: false,
          backgroundColor: '#0f1118',
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          skipTaskbar: true,
          hasShadow: false,
          alwaysOnTop: true,
          enableLargerThanScreen: true,
          show: false,
          webPreferences: {
            preload: path.join(__dirname, 'pet', 'snip-preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
          },
        })
        try {
          if (MAC) snipWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
          snipWin.setAlwaysOnTop(true, 'screen-saver', 2)
          snipWin.setBounds(dispBounds, false)
        } catch { /* ignore */ }
        snipWin.webContents.on('will-navigate', (ev) => ev.preventDefault())
        snipWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        snipWin.webContents.once('did-fail-load', () => finish({ ok: false, code: 'E_CAPTURE_FAILED' }))
        snipWin.webContents.once('render-process-gone', () => finish({ ok: false, code: 'E_CAPTURE_FAILED' }))
        snipWin.on('closed', () => finish({ ok: false, canceled: true }))
        snipWin.loadFile(path.join(__dirname, 'pet', 'snip.html'))
      })
    } catch {
      const perm = MAC && typeof systemPreferences?.getMediaAccessStatus === 'function'
        ? systemPreferences.getMediaAccessStatus('screen')
        : 'granted'
      return { ok: false, code: perm !== 'granted' ? 'E_PERMISSION' : 'E_CAPTURE_FAILED' }
    } finally {
      capturingScreen = false
      if (wasVisible && petWin && !petWin.isDestroyed() && config.enabled) {
        panelFocusGraceUntil = Math.max(panelFocusGraceUntil, Date.now() + 700)
        viewMode = 'panel'
        applyLayout({ focus: true })
        setIgnoreMouse(false)
      }
    }
  }

  // ---------- Native OS File Picker ----------
  async function runPickFiles() {
    if (!dialog || typeof dialog.showOpenDialog !== 'function') {
      return { ok: false, code: 'E_UNSUPPORTED', files: [] }
    }
    if (pickingFile) return { ok: false, code: 'E_BUSY', files: [] }
    pickingFile = true
    try {
      const res = await dialog.showOpenDialog(petWin && !petWin.isDestroyed() ? petWin : undefined, {
        title: lastSnapshot.lang === 'en' ? 'Attach files or images for Anywhere' : '选择发给 Anywhere 的图片或文件',
        properties: ['openFile', 'multiSelections'],
      })
      if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
        return { ok: true, canceled: true, files: [] }
      }
      const { files, skippedTooLarge, skippedNonFiles } = readLocalFilesSafe(res.filePaths, { nativeImage })
      return { ok: true, files, skippedTooLarge, skippedNonFiles }
    } catch {
      return { ok: false, code: 'E_PICK_FAILED', files: [] }
    } finally {
      pickingFile = false
      panelFocusGraceUntil = Math.max(panelFocusGraceUntil, Date.now() + 700)
      if (petWin && !petWin.isDestroyed() && viewMode === 'panel') {
        focusPetWindow()
      }
    }
  }

  // ---------- Main-window IPC (`window.aaPet`) ----------
  const registeredHandles = []
  const registeredOns = []
  const addHandle = (ch, fn) => { ipcMain.handle(ch, fn); registeredHandles.push(ch) }
  const addOn = (ch, fn) => { ipcMain.on(ch, fn); registeredOns.push([ch, fn]) }

  addHandle('aa:pet:status', (e) => {
    trusted(e)
    return { ok: true, value: { ...config } }
  })

  addHandle('aa:pet:configure', (e, patch) => {
    trusted(e)
    return { ok: true, value: configure(patch) }
  })

  addHandle('aa:pet:reset-position', (e) => {
    trusted(e)
    return { ok: true, value: resetPosition() }
  })

  addOn('aa:pet:sync', (e, rawSnapshot) => {
    try { trusted(e) } catch { return }
    lastSnapshot = sanitizePetSnapshot(rawSnapshot)
    pushSnapshotToPet()
  })

  addOn('aa:pet:result', (e, rawResult) => {
    try { trusted(e) } catch { return }
    if (!petWin || petWin.isDestroyed()) return
    const res = rawResult && typeof rawResult === 'object' ? {
      reqId: cutStr(rawResult.reqId, 64),
      ok: Boolean(rawResult.ok),
      message: cutStr(rawResult.message, 120),
      celebrate: Boolean(rawResult.celebrate),
    } : null
    if (res) petWin.webContents.send('aa:pet-win:result', res)
  })

  // ---------- Pet-window IPC (`window.aaPetWindow`) ----------
  addOn('aa:pet-win:ready', (e) => {
    try { trustedPet(e) } catch { return }
    if (isMainWindowActive(getMainWindow?.())) {
      clearAlertUnsuppressTimer()
      alertsSuppressed = true
    }
    pushStateToPet()
    pushSnapshotToPet()
  })

  addOn('aa:pet-win:interactive', (e, on) => {
    try { trustedPet(e) } catch { return }
    if (viewMode === 'idle' || viewMode === 'panel' || dragOffset) { setIgnoreMouse(false); return }
    setIgnoreMouse(!on)
  })

  addOn('aa:pet-win:keep-open', (e, keep) => {
    try { trustedPet(e) } catch { return }
    keepPanelOpen = Boolean(keep)
  })

  addOn('aa:pet-win:mode', (e, opts) => {
    try { trustedPet(e) } catch { return }
    const raw = opts?.mode === 'spotlight' ? 'panel' : opts?.mode
    let nextMode = VALID_MODES.has(raw) ? raw : 'idle'
    const suppressedAlert = nextMode === 'alert' && (alertsSuppressed || isMainWindowActive(getMainWindow?.()))
    if (suppressedAlert) {
      clearAlertUnsuppressTimer()
      alertsSuppressed = true
      nextMode = 'idle'
    }
    const wantFocus = nextMode === 'panel' && opts?.focus !== false
    if (nextMode === 'panel') {
      panelFocusGraceUntil = Math.max(panelFocusGraceUntil, Date.now() + 150)
    } else {
      clearBlurRecheck()
    }
    if (nextMode !== viewMode) {
      viewMode = nextMode
      applyLayout({ focus: wantFocus })
      if (nextMode === 'alert') {
        try {
          const pt = screen.getCursorScreenPoint()
          setIgnoreMouse(!isCursorInPetZone(pt, lastLayout, 36))
        } catch {
          setIgnoreMouse(false)
        }
      } else {
        setIgnoreMouse(false)
      }
    } else if (suppressedAlert) {
      pushStateToPet()
    } else if (wantFocus && petWin && !petWin.isDestroyed()) {
      focusPetWindow()
    }
  })

  addHandle('aa:pet-win:capture-screen', async (e) => {
    trustedPet(e)
    return runScreenCapture()
  })

  addOn('aa:pet-win:open-screen-permissions', (e) => {
    try { trustedPet(e) } catch { return }
    if (MAC && shell && typeof shell.openExternal === 'function') {
      try { void shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture') } catch { /* ignore */ }
    }
  })

  addHandle('aa:pet-win:pick-files', async (e) => {
    trustedPet(e)
    return runPickFiles()
  })

  addHandle('aa:pet-win:read-clipboard', async (e) => {
    trustedPet(e)
    panelFocusGraceUntil = Math.max(panelFocusGraceUntil, Date.now() + 600)
    const res = await readClipboardAttachments({ clipboard, nativeImage })
    return {
      ok: res.files.length > 0 || res.skippedTooLarge > 0 || res.skippedNonFiles > 0,
      ...res,
    }
  })

  addOn('aa:pet-win:copy-text', (e, text) => {
    try { trustedPet(e) } catch { return }
    if (typeof text === 'string' && text.length > 0 && text.length <= 2000000 && clipboard?.writeText) {
      try { void clipboard.writeText(text) } catch { /* ignore */ }
    }
  })

  addHandle('aa:pet-win:read-dropped-files', (e, payload) => {
    trustedPet(e)
    panelFocusGraceUntil = Math.max(panelFocusGraceUntil, Date.now() + 800)
    const { files, skippedTooLarge, skippedNonFiles } = readLocalFilesSafe(payload?.paths, { nativeImage })
    return { ok: files.length > 0 || skippedTooLarge > 0 || skippedNonFiles > 0, files, skippedTooLarge, skippedNonFiles }
  })

  addOn('aa:pet-win:drag-start', (e, pt) => {
    try { trustedPet(e) } catch { return }
    if (!petWin || petWin.isDestroyed()) return
    const sx = Number(pt?.screenX), sy = Number(pt?.screenY)
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) return
    clearBlurRecheck()
    if (viewMode !== 'idle') {
      viewMode = 'idle'
      applyLayout()
    }
    ensureAnchor()
    dragOffset = { dx: sx - config.anchorX, dy: sy - config.anchorY }
    setIgnoreMouse(false)
  })

  addOn('aa:pet-win:drag-move', (e, pt) => {
    try { trustedPet(e) } catch { return }
    if (!petWin || petWin.isDestroyed() || !dragOffset) return
    const sx = Number(pt?.screenX), sy = Number(pt?.screenY)
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) return
    const rawAx = sx - dragOffset.dx
    const rawAy = sy - dragOffset.dy
    const wa = getWorkAreaForPoint(sx, sy)
    const clampedAx = clamp(rawAx, wa.x, wa.x + wa.width)
    const clampedAy = clamp(rawAy, wa.y, wa.y + wa.height)
    const preview = resolvePetDock(clampedAx, clampedAy, wa)
    config = { ...config, dock: preview.dock, anchorX: Math.round(clampedAx), anchorY: Math.round(clampedAy) }
    const spec = COMPACT_SIZE[preview.dock]
    const wx = clamp(Math.round(clampedAx - spec.localX), wa.x, Math.max(wa.x, wa.x + wa.width - spec.width))
    const wy = clamp(Math.round(clampedAy - spec.localY), wa.y, Math.max(wa.y, wa.y + wa.height - spec.height + 12))
    lastLayout = {
      bounds: { x: wx, y: wy, width: spec.width, height: spec.height },
      anchorX: Math.round(clampedAx),
      anchorY: Math.round(clampedAy),
      localX: Math.round(clampedAx - wx),
      localY: Math.round(clampedAy - wy),
      dock: preview.dock,
      panelSide: preview.dock === 'left' ? 'right' : preview.dock === 'right' ? 'left' : 'above',
      viewMode: 'idle',
    }
    try { petWin.setBounds(lastLayout.bounds, false) } catch { /* ignore */ }
    pushStateToPet()
  })

  addOn('aa:pet-win:drag-end', (e, pt) => {
    try { trustedPet(e) } catch { return }
    if (!dragOffset) return
    const sx = Number(pt?.screenX), sy = Number(pt?.screenY)
    const rawAx = Number.isFinite(sx) ? sx - dragOffset.dx : config.anchorX
    const rawAy = Number.isFinite(sy) ? sy - dragOffset.dy : config.anchorY
    dragOffset = null
    const wa = getWorkAreaForPoint(rawAx, rawAy)
    const snapped = resolvePetDock(rawAx, rawAy, wa)
    config = { ...config, dock: snapped.dock, anchorX: snapped.anchorX, anchorY: snapped.anchorY }
    saveConfig(config)
    applyLayout()
    broadcastConfigToMain()
  })

  addOn('aa:pet-win:action', (e, rawAction) => {
    try { trustedPet(e) } catch { return }
    const action = sanitizePetAction(rawAction)
    if (!action) return
    if (action.type === 'navigate') {
      if ((viewMode === 'panel' && !keepPanelOpen) || viewMode === 'alert') {
        viewMode = 'idle'
        applyLayout()
      }
      showWindow?.(action.hash)
      return
    }
    if (action.type === 'openExternal') {
      if (typeof openExternal === 'function') openExternal(action.url)
      else if (shell && typeof shell.openExternal === 'function') {
        try { void shell.openExternal(action.url) } catch { /* ignore */ }
      }
      return
    }
    if (action.type === 'openMain') {
      if (viewMode === 'panel' || viewMode === 'alert') {
        viewMode = 'idle'
        applyLayout()
      }
      showWindow?.()
      return
    }
    if (action.type === 'openCapture') {
      if (viewMode === 'panel') {
        viewMode = 'idle'
        applyLayout()
      }
      capture?.()
      return
    }
    if (action.type === 'hidePet') {
      configure({ enabled: false })
      return
    }
    if (action.type === 'resetPosition') {
      resetPosition()
      return
    }
    const mainWin = getMainWindow?.()
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send('aa:pet:action', action)
    } else if (petWin && !petWin.isDestroyed()) {
      const msg = lastSnapshot.lang === 'en'
        ? 'Main window is not open. Click Open to wake AnywhereAI.'
        : '主窗口尚未打开，请先唤起主窗口后再试'
      petWin.webContents.send('aa:pet-win:result', { reqId: action.reqId, ok: false, code: 'window_closed', message: msg })
    }
  })

  let displayListenersAttached = false
  let appFocusListenersAttached = false
  const onDisplayChange = () => {
    if (petWin && !petWin.isDestroyed() && !dragOffset) applyLayout()
  }
  const onBrowserWindowFocusChange = () => {
    if (!disposed) syncMainWindowFocus()
  }
  const attachRuntimeListeners = () => {
    if (disposed) return
    if (!displayListenersAttached && screen?.on) {
      displayListenersAttached = true
      screen.on('display-metrics-changed', onDisplayChange)
      screen.on('display-added', onDisplayChange)
      screen.on('display-removed', onDisplayChange)
    }
    if (!appFocusListenersAttached && app?.on) {
      appFocusListenersAttached = true
      app.on('browser-window-focus', onBrowserWindowFocusChange)
      app.on('browser-window-blur', onBrowserWindowFocusChange)
    }
  }
  if (!app || typeof app.isReady !== 'function' || app.isReady()) {
    attachRuntimeListeners()
  } else if (typeof app.whenReady === 'function') {
    void app.whenReady().then(attachRuntimeListeners)
  }

  return {
    getConfig: () => ({ ...config }),
    configure,
    toggle: () => configure({ enabled: !config.enabled }),
    ensureOnTop: () => pinPetOnTop({ showIfHidden: true }),
    syncMainWindowFocus,
    setLang: (nextLang) => {
      if (nextLang !== 'zh' && nextLang !== 'en') return
      if (lastSnapshot.lang === nextLang) return
      lastSnapshot = { ...lastSnapshot, lang: nextLang }
      pushSnapshotToPet()
    },
    resetPosition,
    startIfEnabled,
    shutdown: () => {
      disposed = true
      clearAlertUnsuppressTimer()
      for (const ch of registeredHandles.splice(0)) {
        try { ipcMain.removeHandler?.(ch) } catch { /* ignore */ }
      }
      for (const [ch, fn] of registeredOns.splice(0)) {
        try { ipcMain.removeListener?.(ch, fn) } catch { /* ignore */ }
      }
      if (displayListenersAttached && screen?.removeListener) {
        screen.removeListener('display-metrics-changed', onDisplayChange)
        screen.removeListener('display-added', onDisplayChange)
        screen.removeListener('display-removed', onDisplayChange)
        displayListenersAttached = false
      }
      if (appFocusListenersAttached && app?.removeListener) {
        app.removeListener('browser-window-focus', onBrowserWindowFocusChange)
        app.removeListener('browser-window-blur', onBrowserWindowFocusChange)
        appFocusListenersAttached = false
      }
      destroyPetWindow()
    },
  }
}

module.exports = {
  DEFAULT_PET_CONFIG,
  SCALE_FACTORS,
  resolvePetAlwaysOnTopLevel,
  isMainWindowActive,
  normalizePetConfig,
  defaultAnchorForWorkArea,
  resolvePetDock,
  computePetWindowBounds,
  isCursorInPetZone,
  sanitizePetSnapshot,
  sanitizePetAction,
  decodeFileUriToPath,
  parseMacFilenamesPlist,
  extractPathsFromUriList,
  readLocalFilesSafe,
  readClipboardAttachments,
  createDesktopPetManager,
}
