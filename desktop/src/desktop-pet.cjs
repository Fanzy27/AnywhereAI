'use strict'
/**
 * AnywhereAI Desktop Pet host (Electron main process).
 *
 * Implements the "1+2 hybrid" Edge-Peeking Guardian Q-Cat with Scheme B (Spotlight) UX:
 *  - Always-on-top transparent frameless BrowserWindow (`visibleOnAllWorkspaces`), stays visible even when
 *    the main AnywhereAI window is minimized or hidden to tray.
 *  - Magnetic edge docking to screen bottom (Dock / taskbar lip) and left/right screen bezels (±90° peek),
 *    plus smooth free-floating placement with an automatic mini frosted ledge (zero OS Accessibility permission).
 *  - Three pixel-locked window modes so idle footprint stays minimal while alerts & chat never clip `workArea`:
 *      1. `idle`      — compact Q-cat only (~160×108 bottom / 112×160 side), click-through outside cat.
 *      2. `alert`     — compact persistent floating card for new Anywhere/Agent messages, approvals, or schedule
 *                       reminders; never steals focus and stays visible until acted upon or snoozed ("稍后处理").
 *      3. `spotlight` — Scheme B floating bubble stream, drag/screenshot Intent Chips, collapsible `☰` tools card
 *                       (审批 / 待办 / 日程), and Spotlight composer directly targeting the Super Agent (Anywhere).
 *  - Native region screenshot capture (`desktopCapturer` + fullscreen crosshair `snip.html`) and native file picker.
 *  - Strict trust boundaries: main renderer uses `trusted(e)` (`aa:pet:*`); pet window uses `trustedPet(e)` (`aa:pet-win:*`).
 */
const path = require('node:path')
const fs = require('node:fs')

const VALID_DOCKS = new Set(['bottom', 'left', 'right', 'free'])
const VALID_SCALES = new Set(['sm', 'md', 'lg'])
const VALID_MODES = new Set(['idle', 'alert', 'spotlight'])
const SCALE_FACTORS = { sm: 0.86, md: 1.0, lg: 1.18 }

const MAX_ATTACHMENTS = 4
const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024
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

// Minimal idle footprint: just the Q-cat peeking (and tiny 13px frosted mini-ledge in free space).
const COMPACT_SIZE = {
  bottom: { width: 160, height: 108, localX: 80, localY: 96 },
  left:   { width: 112, height: 160, localX: 12, localY: 80 },
  right:  { width: 112, height: 160, localX: 100, localY: 80 },
  free:   { width: 160, height: 128, localX: 80, localY: 96 },
}

const ALERT_W = 308
const ALERT_H = 176
const SPOTLIGHT_W = 340
const SPOTLIGHT_H = 448
const MARGIN = 12

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.log': 'text/plain',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.py': 'text/x-python',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
})

const clamp = (v, min, max) => Math.max(min, Math.min(max, v))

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

/** Default resting anchor: lower-right third of the primary display's workArea (above Dock / taskbar). */
function defaultAnchorForWorkArea(wa) {
  return {
    dock: 'bottom',
    anchorX: Math.round(wa.x + wa.width * 0.78),
    anchorY: Math.round(wa.y + wa.height),
  }
}

/**
 * Resolve magnetic docking (1+2 hybrid) for a global screen coordinate against a display's workArea.
 * Snaps cleanly to bottom (Dock/taskbar lip) or left/right screen bezels within threshold; otherwise stays free.
 */
function resolvePetDock(screenX, screenY, wa, opts = {}) {
  const edgeSnap = typeof opts.edgeSnap === 'number' ? opts.edgeSnap : 64
  const bottomSnap = typeof opts.bottomSnap === 'number' ? opts.bottomSnap : 58
  const minX = wa.x + 68
  const maxX = wa.x + wa.width - 68
  const minY = wa.y + 84
  const maxY = wa.y + wa.height - 84

  const dLeft = Math.abs(screenX - wa.x)
  const dRight = Math.abs(wa.x + wa.width - screenX)
  const dBottom = Math.abs(wa.y + wa.height - screenY)

  if (screenX <= wa.x + edgeSnap && dLeft <= dRight && dLeft <= dBottom + 16) {
    return { dock: 'left', anchorX: Math.round(wa.x + 6), anchorY: Math.round(clamp(screenY, minY, maxY)) }
  }
  if (screenX >= wa.x + wa.width - edgeSnap && dRight < dLeft && dRight <= dBottom + 16) {
    return { dock: 'right', anchorX: Math.round(wa.x + wa.width - 6), anchorY: Math.round(clamp(screenY, minY, maxY)) }
  }
  if (screenY >= wa.y + wa.height - bottomSnap) {
    return { dock: 'bottom', anchorX: Math.round(clamp(screenX, minX, maxX)), anchorY: Math.round(wa.y + wa.height) }
  }
  return {
    dock: 'free',
    anchorX: Math.round(clamp(screenX, wa.x + 92, wa.x + wa.width - 92)),
    anchorY: Math.round(clamp(screenY, wa.y + 92, wa.y + wa.height - 40)),
  }
}

/**
 * Compute transparent BrowserWindow bounds + cat local coordinates inside the window so that:
 *  - `bounds.x + localX === anchorX` and `bounds.y + localY === anchorY` (zero visual jump across modes!)
 *  - `viewMode: 'idle'` stays compact; `'alert'` fits the persistent card; `'spotlight'` fits the Scheme B stack
 *    without clipping outside `workArea`.
 *  - Accepts legacy `panelOpen: boolean` as a fallback when `viewMode` is omitted.
 */
function computePetWindowBounds({ dock, anchorX, anchorY, wa, panelOpen, viewMode }) {
  const safeDock = VALID_DOCKS.has(dock) ? dock : 'bottom'
  const mode = VALID_MODES.has(viewMode) ? viewMode : (panelOpen ? 'spotlight' : 'idle')

  // Clamp anchor cleanly onto the target workArea in case monitor resolution changed.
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
      panelSide: safeDock === 'left' ? 'right' : safeDock === 'right' ? 'left' : 'above',
      viewMode: 'idle',
    }
  }

  const cardW = mode === 'alert' ? ALERT_W : SPOTLIGHT_W
  const cardH = mode === 'alert' ? ALERT_H : SPOTLIGHT_H
  const maxWinH = Math.max(220, wa.height - 12)

  if (safeDock === 'left') {
    const width = Math.min(cardW + 96, Math.max(260, wa.width - 12))
    const height = Math.min(Math.max(cardH + 36, mode === 'alert' ? 212 : 480), maxWinH)
    const wx = Math.round(wa.x)
    const wy = Math.round(clamp(ay - Math.round(height / 2), wa.y + 4, Math.max(wa.y + 4, wa.y + wa.height - height - 4)))
    return {
      bounds: { x: wx, y: wy, width, height },
      anchorX: Math.round(ax),
      anchorY: Math.round(ay),
      localX: Math.round(ax - wx),
      localY: Math.round(ay - wy),
      panelSide: 'right',
      viewMode: mode,
    }
  }
  if (safeDock === 'right') {
    const width = Math.min(cardW + 96, Math.max(260, wa.width - 12))
    const height = Math.min(Math.max(cardH + 36, mode === 'alert' ? 212 : 480), maxWinH)
    const wx = Math.round(wa.x + wa.width - width)
    const wy = Math.round(clamp(ay - Math.round(height / 2), wa.y + 4, Math.max(wa.y + 4, wa.y + wa.height - height - 4)))
    return {
      bounds: { x: wx, y: wy, width, height },
      anchorX: Math.round(ax),
      anchorY: Math.round(ay),
      localX: Math.round(ax - wx),
      localY: Math.round(ay - wy),
      panelSide: 'left',
      viewMode: mode,
    }
  }

  // Bottom or Free: expand vertically above (or below if free-floating near top of screen)
  const width = Math.min(cardW + 32, Math.max(260, wa.width - MARGIN * 2))
  const catFoot = safeDock === 'bottom' ? 14 : 44
  const height = Math.min(cardH + 92 + catFoot, maxWinH)
  const openBelow = safeDock === 'free' && (ay - wa.y) < (cardH + 88)
  const wx = Math.round(clamp(ax - Math.round(width / 2), wa.x + MARGIN, Math.max(wa.x + MARGIN, wa.x + wa.width - width - MARGIN)))
  let wy
  if (openBelow) {
    wy = Math.round(clamp(ay - 74, wa.y + 4, Math.max(wa.y + 4, wa.y + wa.height - height - 4)))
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
    panelSide: openBelow ? 'below' : 'above',
    viewMode: mode,
  }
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

  const chiefMessages = Array.isArray(s.chiefMessages) ? s.chiefMessages.slice(-8).map((m) => ({
    id: cutStr(m?.id, 160),
    role: m?.role === 'user' ? 'user' : 'agent',
    text: cutStr(m?.text, 900),
    streaming: Boolean(m?.streaming),
    at: typeof m?.at === 'number' && Number.isFinite(m.at) ? Math.round(m.at) : 0,
    attachments: Array.isArray(m?.attachments)
      ? m.attachments.slice(0, MAX_ATTACHMENTS).map((a) => ({
          name: cutStr(a?.name, 120),
          kind: a?.kind === 'image' ? 'image' : 'file',
        }))
      : [],
  })) : []

  const incomingMessages = Array.isArray(s.incomingMessages) ? s.incomingMessages.slice(0, 6).map((m) => ({
    id: cutStr(m?.id, 160),
    sessionId: cutStr(m?.sessionId, 160),
    agentName: cutStr(m?.agentName, 60),
    text: cutStr(m?.text, 360),
    at: typeof m?.at === 'number' && Number.isFinite(m.at) ? Math.round(m.at) : 0,
    isChief: Boolean(m?.isChief),
  })) : []

  return {
    lang: s.lang === 'en' ? 'en' : 'zh',
    theme: s.theme === 'dark' ? 'dark' : 'light',
    accent: /^#[0-9a-f]{3,8}$/i.test(String(s.accent || '')) ? String(s.accent) : '#d97757',
    accentHi: /^#[0-9a-f]{3,8}$/i.test(String(s.accentHi || '')) ? String(s.accentHi) : '#f2a88c',
    live: Boolean(s.live),
    petMood: moodList.has(s.petMood) ? s.petMood : 'idle',
    quietNow: Boolean(s.quietNow),
    workingCount: Math.max(0, Number(s.workingCount) | 0),
    waitingCount: Math.max(0, Number(s.waitingCount) | 0),
    openTodoCount: Math.max(0, Number(s.openTodoCount) | 0),
    todayEventCount: Math.max(0, Number(s.todayEventCount) | 0),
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
    incomingMessages,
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
    const kind = item.kind === 'image' || mediaType.startsWith('image/') ? 'image' : 'file'
    const size = typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
      ? Math.min(MAX_ATTACHMENT_BYTES, Math.round(item.size))
      : Math.round((dataBase64.length * 3) / 4)
    out.push({ name, kind, mediaType, size, dataBase64 })
  }
  return out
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
    case 'openCapture':
    case 'openMain':
    case 'hidePet':
    case 'resetPosition':
      return { type, reqId }
    default:
      return null
  }
}

function createDesktopPetManager({
  app,
  BrowserWindow,
  screen,
  ipcMain,
  dialog,
  desktopCapturer,
  trusted,
  getMainWindow,
  showWindow,
  capture,
  onConfigChange,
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
  let viewMode = 'idle' // 'idle' | 'alert' | 'spotlight'
  let lastSnapshot = sanitizePetSnapshot({})
  let dragOffset = null
  let lastLayout = null
  let isInteractive = false
  let capturingScreen = false
  let pickingFile = false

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
      viewMode,
      panelOpen: viewMode === 'spotlight',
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
    if (focus) {
      try { petWin.setFocusable(true); petWin.focus() } catch { /* ignore */ }
    }
    pushStateToPet()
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

  function destroySnipWindow() {
    if (snipWin && !snipWin.isDestroyed()) {
      try { snipWin.destroy() } catch { /* ignore */ }
    }
    snipWin = null
  }

  function createPetWindow() {
    if (petWin && !petWin.isDestroyed()) return petWin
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
    isInteractive = false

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
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      type: MAC ? 'panel' : undefined,
      webPreferences: {
        preload: path.join(__dirname, 'pet-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    })

    try {
      petWin.setAlwaysOnTop(true, MAC ? 'floating' : 'screen-saver')
      if (MAC) petWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    } catch { /* platform optional */ }

    // Click-through everywhere transparent until pointer enters cat / alert card / Spotlight bar.
    try { petWin.setIgnoreMouseEvents(true, { forward: true }) } catch { /* ignore */ }

    petWin.webContents.on('will-navigate', (e) => e.preventDefault())
    petWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

    petWin.once('ready-to-show', () => {
      if (!petWin || petWin.isDestroyed() || !config.enabled) return
      try { petWin.showInactive() } catch { petWin.show() }
      pushStateToPet()
      pushSnapshotToPet()
    })

    // Clicking outside Spotlight gracefully collapses Spotlight (never collapses persistent `alert` cards,
    // nor during native region screenshot / OS file picker!).
    petWin.on('blur', () => {
      if (viewMode !== 'spotlight' || dragOffset || capturingScreen || pickingFile) return
      viewMode = 'idle'
      applyLayout()
      setIgnoreMouse(true)
    })

    petWin.on('closed', () => {
      petWin = null
      viewMode = 'idle'
      dragOffset = null
      isInteractive = false
    })

    petWin.loadFile(path.join(__dirname, 'pet', 'pet.html'))
    return petWin
  }

  function destroyPetWindow() {
    destroySnipWindow()
    if (!petWin || petWin.isDestroyed()) { petWin = null; return }
    try { petWin.destroy() } catch { /* ignore */ }
    petWin = null
    viewMode = 'idle'
    dragOffset = null
    isInteractive = false
  }

  function configure(patch) {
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
    if (!config.enabled) return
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
    capturingScreen = true
    const wasVisible = Boolean(petWin && !petWin.isDestroyed() && petWin.isVisible())

    try {
      const cursorPt = screen.getCursorScreenPoint?.() || { x: config.anchorX ?? 0, y: config.anchorY ?? 0 }
      const display = screen.getDisplayNearestPoint(cursorPt) || screen.getPrimaryDisplay()
      const sf = Math.min(2, Math.max(1, display.scaleFactor || 1))
      const rawW = Math.round(display.size.width * sf)
      const rawH = Math.round(display.size.height * sf)
      const ratio = Math.min(1, 3840 / Math.max(1, rawW), 2160 / Math.max(1, rawH))
      const thumbW = Math.max(320, Math.round(rawW * ratio))
      const thumbH = Math.max(200, Math.round(rawH * ratio))

      if (wasVisible && petWin && !petWin.isDestroyed()) {
        try { petWin.hide() } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 95))
      }

      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: thumbW, height: thumbH },
      })
      const chosen = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0]
      if (!chosen || !chosen.thumbnail || chosen.thumbnail.isEmpty()) {
        return { ok: false, code: 'E_PERMISSION' }
      }
      const imageDataUrl = chosen.thumbnail.toDataURL()

      return await new Promise((resolve) => {
        let settled = false
        const finish = (result) => {
          if (settled) return
          settled = true
          ipcMain.removeListener('aa:pet-snip:ready', onReady)
          ipcMain.removeListener('aa:pet-snip:done', onDone)
          ipcMain.removeListener('aa:pet-snip:cancel', onCancel)
          destroySnipWindow()
          resolve(result)
        }

        const trustedSnip = (ev) =>
          Boolean(snipWin && !snipWin.isDestroyed() && ev.sender === snipWin.webContents && ev.senderFrame === snipWin.webContents.mainFrame)

        const onReady = (ev) => {
          if (!trustedSnip(ev)) return
          snipWin.webContents.send('aa:pet-snip:init', {
            imageDataUrl,
            lang: lastSnapshot.lang,
          })
          try { snipWin.show(); snipWin.focus() } catch { /* ignore */ }
        }

        const onDone = (ev, payload) => {
          if (!trustedSnip(ev)) return
          const dataUrl = typeof payload?.dataUrl === 'string' ? payload.dataUrl : ''
          const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
          if (!m || m[1].length > MAX_ATTACHMENT_B64_CHARS) {
            finish({ ok: false, code: 'E_INVALID_IMAGE' })
            return
          }
          const w = Math.max(1, Math.round(Number(payload?.width) || 0))
          const h = Math.max(1, Math.round(Number(payload?.height) || 0))
          const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
          const name = `screenshot-${stamp}.png`
          finish({
            ok: true,
            attachment: {
              name,
              kind: 'image',
              mediaType: 'image/png',
              size: Math.round((m[1].length * 3) / 4),
              dataBase64: m[1],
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
          x: display.bounds.x,
          y: display.bounds.y,
          width: display.bounds.width,
          height: display.bounds.height,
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
          snipWin.setAlwaysOnTop(true, 'screen-saver')
          if (MAC) snipWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
        } catch { /* ignore */ }
        snipWin.webContents.on('will-navigate', (ev) => ev.preventDefault())
        snipWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        snipWin.on('closed', () => finish({ ok: false, canceled: true }))
        snipWin.loadFile(path.join(__dirname, 'pet', 'snip.html'))
      })
    } catch {
      return { ok: false, code: 'E_CAPTURE_FAILED' }
    } finally {
      capturingScreen = false
      if (wasVisible && petWin && !petWin.isDestroyed() && config.enabled) {
        viewMode = 'spotlight'
        applyLayout({ focus: true })
        setIgnoreMouse(false)
        try { petWin.show(); petWin.focus() } catch { /* ignore */ }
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
      const files = []
      let skippedTooLarge = 0
      for (const fp of res.filePaths.slice(0, MAX_ATTACHMENTS)) {
        try {
          const stat = fs.statSync(fp)
          if (!stat.isFile()) continue
          if (stat.size > MAX_ATTACHMENT_BYTES) {
            skippedTooLarge++
            continue
          }
          const buf = fs.readFileSync(fp)
          const name = path.basename(fp).slice(0, 160)
          const mediaType = inferMimeFromName(name)
          const kind = mediaType.startsWith('image/') ? 'image' : 'file'
          const dataBase64 = buf.toString('base64')
          files.push({
            name,
            kind,
            mediaType,
            size: buf.length,
            dataBase64,
            ...(kind === 'image' && buf.length <= 4 * 1024 * 1024 ? { previewDataUrl: `data:${mediaType};base64,${dataBase64}` } : {}),
          })
        } catch { /* skip unreadable file */ }
      }
      return { ok: true, files, skippedTooLarge }
    } catch {
      return { ok: false, code: 'E_PICK_FAILED', files: [] }
    } finally {
      pickingFile = false
      if (petWin && !petWin.isDestroyed() && viewMode === 'spotlight') {
        try { petWin.setFocusable(true); petWin.focus() } catch { /* ignore */ }
      }
    }
  }

  // ---------- Main-window IPC (`window.aaPet`) ----------
  ipcMain.handle('aa:pet:status', (e) => {
    trusted(e)
    return { ok: true, value: { ...config } }
  })

  ipcMain.handle('aa:pet:configure', (e, patch) => {
    trusted(e)
    return { ok: true, value: configure(patch) }
  })

  ipcMain.handle('aa:pet:reset-position', (e) => {
    trusted(e)
    return { ok: true, value: resetPosition() }
  })

  ipcMain.on('aa:pet:sync', (e, rawSnapshot) => {
    try { trusted(e) } catch { return }
    lastSnapshot = sanitizePetSnapshot(rawSnapshot)
    pushSnapshotToPet()
  })

  ipcMain.on('aa:pet:result', (e, rawResult) => {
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
  ipcMain.on('aa:pet-win:ready', (e) => {
    try { trustedPet(e) } catch { return }
    pushStateToPet()
    pushSnapshotToPet()
  })

  ipcMain.on('aa:pet-win:interactive', (e, on) => {
    try { trustedPet(e) } catch { return }
    if (viewMode === 'spotlight' || dragOffset) { setIgnoreMouse(false); return }
    setIgnoreMouse(!on)
  })

  ipcMain.on('aa:pet-win:mode', (e, opts) => {
    try { trustedPet(e) } catch { return }
    const nextMode = VALID_MODES.has(opts?.mode) ? opts.mode : 'idle'
    const wantFocus = Boolean(opts?.focus) && nextMode === 'spotlight'
    if (nextMode !== viewMode) {
      viewMode = nextMode
      applyLayout({ focus: wantFocus })
      // Spotlight stays interactive for smooth typing & dropping; idle & alert use dynamic pointer hit-testing!
      setIgnoreMouse(nextMode !== 'spotlight')
    } else if (wantFocus && petWin && !petWin.isDestroyed()) {
      try { petWin.setFocusable(true); petWin.focus() } catch { /* ignore */ }
    }
  })

  ipcMain.handle('aa:pet-win:capture-screen', async (e) => {
    trustedPet(e)
    return runScreenCapture()
  })

  ipcMain.handle('aa:pet-win:pick-files', async (e) => {
    trustedPet(e)
    return runPickFiles()
  })

  ipcMain.on('aa:pet-win:drag-start', (e, pt) => {
    try { trustedPet(e) } catch { return }
    if (!petWin || petWin.isDestroyed()) return
    const sx = Number(pt?.screenX), sy = Number(pt?.screenY)
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) return
    if (viewMode !== 'idle') {
      viewMode = 'idle'
      applyLayout()
    }
    ensureAnchor()
    dragOffset = { dx: sx - config.anchorX, dy: sy - config.anchorY }
    setIgnoreMouse(false)
  })

  ipcMain.on('aa:pet-win:drag-move', (e, pt) => {
    try { trustedPet(e) } catch { return }
    if (!petWin || petWin.isDestroyed() || !dragOffset) return
    const sx = Number(pt?.screenX), sy = Number(pt?.screenY)
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) return
    const rawAx = sx - dragOffset.dx
    const rawAy = sy - dragOffset.dy
    const wa = getWorkAreaForPoint(sx, sy)
    const preview = resolvePetDock(rawAx, rawAy, wa)
    config = { ...config, dock: preview.dock, anchorX: Math.round(rawAx), anchorY: Math.round(rawAy) }
    const spec = COMPACT_SIZE[preview.dock]
    const wx = Math.round(rawAx - spec.localX)
    const wy = Math.round(rawAy - spec.localY)
    lastLayout = {
      bounds: { x: wx, y: wy, width: spec.width, height: spec.height },
      anchorX: Math.round(rawAx),
      anchorY: Math.round(rawAy),
      localX: spec.localX,
      localY: spec.localY,
      panelSide: preview.dock === 'left' ? 'right' : preview.dock === 'right' ? 'left' : 'above',
      viewMode: 'idle',
    }
    try { petWin.setBounds(lastLayout.bounds, false) } catch { /* ignore */ }
    pushStateToPet()
  })

  ipcMain.on('aa:pet-win:drag-end', (e, pt) => {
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

  ipcMain.on('aa:pet-win:action', (e, rawAction) => {
    try { trustedPet(e) } catch { return }
    const action = sanitizePetAction(rawAction)
    if (!action) return
    if (action.type === 'navigate') {
      if (viewMode === 'spotlight') {
        viewMode = 'idle'
        applyLayout()
        setIgnoreMouse(true)
      }
      showWindow?.(action.hash)
      return
    }
    if (action.type === 'openMain') {
      if (viewMode === 'spotlight') {
        viewMode = 'idle'
        applyLayout()
        setIgnoreMouse(true)
      }
      showWindow?.()
      return
    }
    if (action.type === 'openCapture') {
      if (viewMode === 'spotlight') {
        viewMode = 'idle'
        applyLayout()
        setIgnoreMouse(true)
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
    // Forward data mutations (toggleTodo / addTodo / quickCapture / quickReply / chatAnywhere / answerPending) to main renderer
    const mainWin = getMainWindow?.()
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send('aa:pet:action', action)
    } else if (petWin && !petWin.isDestroyed()) {
      petWin.webContents.send('aa:pet-win:result', { reqId: action.reqId, ok: false, message: 'window_closed' })
    }
  })

  let disposed = false
  let displayListenersAttached = false
  const onDisplayChange = () => {
    if (petWin && !petWin.isDestroyed() && !dragOffset) applyLayout()
  }
  const attachDisplayListeners = () => {
    if (disposed || displayListenersAttached || !screen?.on) return
    displayListenersAttached = true
    screen.on('display-metrics-changed', onDisplayChange)
    screen.on('display-added', onDisplayChange)
    screen.on('display-removed', onDisplayChange)
  }
  if (!app || typeof app.isReady !== 'function' || app.isReady()) {
    attachDisplayListeners()
  } else if (typeof app.whenReady === 'function') {
    void app.whenReady().then(attachDisplayListeners)
  }

  return {
    getConfig: () => ({ ...config }),
    configure,
    toggle: () => configure({ enabled: !config.enabled }),
    resetPosition,
    startIfEnabled,
    shutdown: () => {
      disposed = true
      if (displayListenersAttached && screen?.removeListener) {
        screen.removeListener('display-metrics-changed', onDisplayChange)
        screen.removeListener('display-added', onDisplayChange)
        screen.removeListener('display-removed', onDisplayChange)
        displayListenersAttached = false
      }
      destroyPetWindow()
    },
  }
}

module.exports = {
  DEFAULT_PET_CONFIG,
  SCALE_FACTORS,
  normalizePetConfig,
  defaultAnchorForWorkArea,
  resolvePetDock,
  computePetWindowBounds,
  sanitizePetSnapshot,
  sanitizePetAction,
  createDesktopPetManager,
}
