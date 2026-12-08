'use strict'
/**
 * AnywhereAI macOS Menu Bar (Tray) Notification & Popover Host (Electron main process).
 *
 * Responsibilities:
 *  - Renders an unmistakable indicator on the macOS top menu bar Anywhere icon when unread reminders arrive
 *    (Retina @1x/@2x coral-terracotta dot badge + monospaced unread count, auto-adapted to Light & Dark menu bars).
 *  - Anchors a frameless, transparent floating BrowserWindow directly below the menu bar icon with two modes:
 *      1. `alert`   — non-focus-stealing (`showInactive`) notification box that auto-pops on new reminders
 *                     and auto-dismisses after 8 s (pauses on hover).
 *      2. `popover` — clicked menu bar mini-window featuring a 1-click "菜单栏提醒通知" toggle (persisted across
 *                     restarts), Desktop Pet auto-pause indicator, live unread list (click to jump / mark read),
 *                     and quick actions.
 *  - Automatically suppresses menu bar badges and popups whenever the Desktop Pet (`desktopPet.getConfig().enabled`)
 *    is enabled, preventing duplicate alerts across Desktop Pet and Menu Bar.
 *  - Coordinates with the main window's in-app TopBar Bell via `window.aaTray` so the two never double-pop.
 */
const path = require('node:path')
const fs = require('node:fs')
const zlib = require('node:zlib')

const MAC = process.platform === 'darwin'
const DEFAULT_TRAY_NOTIFY_CONFIG = Object.freeze({ enabled: true })

const ALERT_W = 340
const POPOVER_W = 352
const MIN_H = 124
const MAX_H = 496
const MARGIN = 10
const GAP_Y = 4
const AUTO_DISMISS_MS = 8_000
const HOVER_RESUME_MS = 2_500

const clamp = (v, min, max) => Math.max(min, Math.min(max, v))
const clampCount = (v, max = 999) => {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(max, Math.floor(n))
}
const cutStr = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '')
const isSafeHash = (h) => typeof h === 'string' && /^#\/[^\s\x00-\x1f]{0,480}$/.test(h)

function normalizeTrayNotifyConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_TRAY_NOTIFY_CONFIG.enabled,
  }
}

/**
 * Single source of truth for whether the macOS menu bar indicator & arrival alert box should be active.
 * Desktop Pet ON always suppresses menu bar alerts (while preserving the user's saved manual toggle).
 */
function computeEffectiveTrayState({ config, petEnabled, unreadCount }) {
  const userEnabled = config?.enabled !== false
  const petSuppressed = Boolean(petEnabled)
  const active = userEnabled && !petSuppressed
  const rawCount = clampCount(unreadCount, 999)
  const displayCount = active ? rawCount : 0
  const showBadge = active && displayCount > 0
  const suppressedReason = petSuppressed ? 'pet_enabled' : (!userEnabled ? 'user_disabled' : null)
  const titleText = showBadge ? (displayCount > 99 ? ' 99+' : ` ${displayCount}`) : ''
  return {
    userEnabled,
    petSuppressed,
    active,
    unreadCount: rawCount,
    displayCount,
    showBadge,
    suppressedReason,
    titleText,
  }
}

/**
 * Compute screen-clamped bounds and upward caret offset for the tray window directly beneath the menu bar icon.
 */
function computeTrayWindowBounds({ trayBounds, workArea, mode = 'popover', contentHeight = 320 }) {
  const wa = workArea && typeof workArea.width === 'number' && workArea.width > 0 && typeof workArea.height === 'number' && workArea.height > 0
    ? workArea
    : { x: 0, y: 25, width: 1440, height: 875 }
  const desiredW = mode === 'alert' ? ALERT_W : POPOVER_W
  const width = wa.width >= desiredW + MARGIN * 2
    ? desiredW
    : Math.max(120, Math.min(desiredW, wa.width - (wa.width >= 160 ? MARGIN * 2 : 0)))
  const maxH = Math.min(MAX_H, Math.max(60, wa.height - (wa.height >= 160 ? 20 : 0)))
  const minH = Math.min(MIN_H, maxH)
  const height = clamp(Math.round(Number(contentHeight) || (mode === 'alert' ? 164 : 340)), minH, maxH)

  const hasTrayRect = trayBounds && typeof trayBounds.width === 'number' && trayBounds.width > 0
  const trayCenterX = hasTrayRect
    ? trayBounds.x + trayBounds.width / 2
    : wa.x + wa.width - width / 2 - 20

  const padX = wa.width >= width + MARGIN * 2 ? MARGIN : Math.max(0, Math.floor((wa.width - width) / 2))
  const minX = wa.x + padX
  const maxX = Math.max(minX, wa.x + wa.width - width - padX)
  const x = clamp(Math.round(trayCenterX - width / 2), minX, maxX)

  const trayAtBottom = hasTrayRect && trayBounds.y >= wa.y + wa.height - 2
  const trayBottom = hasTrayRect ? trayBounds.y + trayBounds.height : wa.y
  const idealY = trayAtBottom
    ? trayBounds.y - height - GAP_Y
    : Math.max(wa.y + 2, trayBottom + GAP_Y)
  const minY = wa.y + (wa.height >= height + 4 ? 2 : 0)
  const maxY = Math.max(minY, wa.y + wa.height - height - (wa.height >= height + MARGIN + 2 ? MARGIN : 0))
  const y = clamp(Math.round(idealY), minY, maxY)
  const arrowPad = Math.min(24, Math.floor(width / 2))
  const arrowLeft = clamp(Math.round(trayCenterX - x), arrowPad, Math.max(arrowPad, width - arrowPad))

  return {
    bounds: { x, y, width, height },
    arrowLeft,
  }
}

/* ---------------- Pure-Node RGBA → PNG composer for Retina badged tray icons ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

/** Encode an unpremultiplied RGBA pixel buffer into a valid PNG buffer (ColorType 6, 8-bit). */
function encodeRgbaPng(rgba, width, height) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8  // bit depth
  ihdr[9] = 6  // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowStride = width * 4
  const raw = Buffer.alloc((rowStride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (rowStride + 1)] = 0 // filter: None
    rgba.copy(raw, y * (rowStride + 1) + 1, y * rowStride, (y + 1) * rowStride)
  }
  const idat = zlib.deflateSync(raw, { level: 6 })
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Compose an unpremultiplied RGBA bitmap of the Quiet Cat menu bar icon tinted for Light/Dark menu bar
 * with a crisp transparent separation ring and a vivid coral-terracotta notification dot at upper-right.
 * Works purely on the source alpha channel (`srcPixels[i + 3]`), so it is invariant to BGRA vs RGBA input!
 */
function composeBadgedRgba({ srcPixels, srcWidth, srcHeight, scale = 1, dark = false }) {
  const padTop = Math.round(2 * scale)
  const padRight = Math.round(2 * scale)
  const width = srcWidth + padRight
  const height = srcHeight + padTop
  const out = Buffer.alloc(width * height * 4)

  // Tint cat silhouette to match Apple Light (#161618) / Dark (#ffffff) menu bar iconography,
  // with a subtle opposing 1px edge halo in Light mode so it stays readable even over dark wallpapers.
  const catR = dark ? 255 : 22
  const catG = dark ? 255 : 22
  const catB = dark ? 255 : 24

  if (!dark) {
    const rimRadius = Math.max(1, Math.round(scale))
    for (let y = 0; y < srcHeight; y++) {
      for (let x = 0; x < srcWidth; x++) {
        const a = srcPixels[(y * srcWidth + x) * 4 + 3]
        if (a < 80) continue
        for (let dy = -rimRadius; dy <= rimRadius; dy++) {
          for (let dx = -rimRadius; dx <= rimRadius; dx++) {
            if (dx === 0 && dy === 0) continue
            const nx = x + dx
            const ny = y + dy + padTop
            if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue
            const dstIdx = (ny * width + nx) * 4
            const rimA = Math.round(a * 0.34)
            if (rimA > out[dstIdx + 3]) {
              out[dstIdx] = 255
              out[dstIdx + 1] = 255
              out[dstIdx + 2] = 255
              out[dstIdx + 3] = rimA
            }
          }
        }
      }
    }
  }

  for (let y = 0; y < srcHeight; y++) {
    for (let x = 0; x < srcWidth; x++) {
      const srcIdx = (y * srcWidth + x) * 4
      const a = srcPixels[srcIdx + 3]
      if (a === 0) continue
      const dstIdx = ((y + padTop) * width + x) * 4
      out[dstIdx] = catR
      out[dstIdx + 1] = catG
      out[dstIdx + 2] = catB
      out[dstIdx + 3] = a
    }
  }

  // Vivid coral-terracotta dot (high contrast on both Light white and Dark black menu bars)
  const cx = width - 3.6 * scale
  const cy = 3.6 * scale
  const dotR = 3.05 * scale
  const ringR = 4.15 * scale
  const dotRColor = 239 // #EF533B
  const dotGColor = 83
  const dotBColor = 59

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = (x + 0.5) - cx
      const dy = (y + 0.5) - cy
      const dist = Math.hypot(dx, dy)
      const idx = (y * width + x) * 4

      if (dist <= dotR + 0.65) {
        // Anti-aliased coral notification dot
        const cov = clamp(dotR + 0.5 - dist, 0, 1)
        const alpha = Math.round(cov * 255)
        if (alpha > 0) {
          out[idx] = dotRColor
          out[idx + 1] = dotGColor
          out[idx + 2] = dotBColor
          out[idx + 3] = alpha
        }
      } else if (dist <= ringR) {
        // Crisp transparent separation ring so the dot pops cleanly off the cat's ear
        const fade = clamp((dist - (ringR - 0.8)) / 0.8, 0, 1)
        out[idx + 3] = Math.round(out[idx + 3] * fade)
      }
    }
  }

  return { rgba: out, width, height }
}

const VALID_CATEGORIES = new Set([
  'reminder', 'approval', 'question', 'blocker', 'acceptance', 'reply', 'proposal', 'candidate', 'calendar', 'report', 'notice',
])

function sanitizeInlineParts(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out = []
  let hasLink = false
  for (const part of raw.slice(0, 16)) {
    if (!part || typeof part !== 'object') continue
    const t = cutStr(part.t, 260)
    if (!t) continue
    if (isSafeHash(part.h)) {
      hasLink = true
      out.push({ t, h: part.h })
    } else {
      out.push({ t })
    }
  }
  return hasLink ? out : undefined
}

function sanitizeReminderItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = cutStr(raw.id, 180).trim()
  if (!id) return null
  const hash = isSafeHash(raw.hash) ? raw.hash : '#/inbox'
  const titleParts = sanitizeInlineParts(raw.titleParts)
  const bodyParts = sanitizeInlineParts(raw.bodyParts)
  return {
    id,
    category: VALID_CATEGORIES.has(raw.category) ? raw.category : 'notice',
    title: cutStr(raw.title, 160).trim() || 'AnywhereAI',
    body: cutStr(raw.body, 260).trim(),
    ...(titleParts ? { titleParts } : {}),
    ...(bodyParts ? { bodyParts } : {}),
    meta: cutStr(raw.meta, 80).trim(),
    timeLabel: cutStr(raw.timeLabel, 40).trim(),
    urgent: Boolean(raw.urgent),
    read: Boolean(raw.read),
    hash,
  }
}

function sanitizeTraySyncPayload(raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const items = Array.isArray(s.items)
    ? s.items.slice(0, 20).map(sanitizeReminderItem).filter(Boolean)
    : []
  const unreadCount = clampCount(s.unreadCount, 999)
  const arrivalRaw = s.arrival && typeof s.arrival === 'object' ? s.arrival : null
  const arrivalItems = arrivalRaw && Array.isArray(arrivalRaw.items)
    ? arrivalRaw.items.slice(0, 5).map(sanitizeReminderItem).filter(Boolean)
    : []
  const arrivalSeq = arrivalRaw && Number.isFinite(Number(arrivalRaw.seq)) ? Math.max(0, Math.trunc(Number(arrivalRaw.seq))) : 0
  return {
    lang: s.lang === 'en' ? 'en' : 'zh',
    theme: s.theme === 'dark' ? 'dark' : 'light',
    unreadCount,
    items,
    arrival: arrivalSeq > 0 && arrivalItems.length > 0 ? { seq: arrivalSeq, items: arrivalItems } : null,
  }
}

function sanitizeTrayWindowAction(raw) {
  if (!raw || typeof raw !== 'object') return null
  const type = cutStr(raw.type, 32)
  switch (type) {
    case 'openMain':
    case 'capture':
    case 'markAllRead':
    case 'dismissAlert':
    case 'refresh':
    case 'quit':
      return { type }
    case 'navigate': {
      const hash = isSafeHash(raw.hash) ? raw.hash : '#/today'
      return { type, hash }
    }
    case 'openItem': {
      const id = cutStr(raw.id, 180).trim()
      const hash = isSafeHash(raw.hash) ? raw.hash : '#/inbox'
      return id ? { type, id, hash } : { type: 'navigate', hash }
    }
    case 'markRead': {
      const id = cutStr(raw.id, 180).trim()
      return id ? { type, id } : null
    }
    default:
      return null
  }
}

function createTrayPopoverManager({
  app,
  BrowserWindow,
  Menu,
  Tray,
  clipboard,
  openExternal,
  buildContextMenuTemplate,
  nativeImage,
  nativeTheme,
  screen,
  ipcMain,
  trusted,
  getMainWindow,
  showWindow,
  capture,
  quitApp,
  isPetEnabled,
  togglePet,
  loadBuildImage,
  shortcut,
  getShortcut,
  initialLang,
}) {
  const configFile = () => path.join(app.getPath('userData'), 'menubar-notify.json')

  function loadConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(configFile(), 'utf8'))
      return normalizeTrayNotifyConfig(raw)
    } catch {
      return { ...DEFAULT_TRAY_NOTIFY_CONFIG }
    }
  }

  function saveConfig(cfg) {
    try {
      const file = configFile()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file + '.tmp', JSON.stringify(cfg), { mode: 0o600 })
      fs.renameSync(file + '.tmp', file)
    } catch { /* best effort */ }
  }

  let config = loadConfig()
  let disposed = false
  let tray = null
  let trayWin = null
  let trayReady = false
  let winReadyToShow = false
  let pendingRevealMode = null
  let mode = 'hidden' // 'hidden' | 'alert' | 'popover'
  let lastContentHeight = 320
  let lastBlurHideAt = 0
  let autoDismissTimer = null
  let alertHovering = false
  let lastShownArrivalSeq = 0
  let activeArrival = null // { seq, items } | null
  let latestSync = sanitizeTraySyncPayload({
    ...(initialLang === 'en' || initialLang === 'zh' ? { lang: initialLang } : {}),
  })
  let hasSyncedReminders = false
  let fallbackBadgeCount = 0

  let templateIcon = null
  const badgedIconCache = { light: null, dark: null }

  function ensureBaseIcon() {
    if (templateIcon) return templateIcon
    let img = MAC
      ? loadBuildImage('trayTemplate.png', 'trayTemplate@2x.png')
      : loadBuildImage('tray.png')
    if (img.isEmpty()) img = nativeImage.createEmpty()
    if (MAC) img.setTemplateImage(true)
    templateIcon = img
    return templateIcon
  }

  function buildBadgedIcon(dark) {
    const key = dark ? 'dark' : 'light'
    if (badgedIconCache[key]) return badgedIconCache[key]
    try {
      const img1x = loadBuildImage(MAC ? 'trayTemplate.png' : 'tray.png')
      if (!img1x || img1x.isEmpty()) return ensureBaseIcon()
      const sz1 = img1x.getSize()
      const bmp1 = img1x.toBitmap({ scaleFactor: 1.0 })
      const comp1 = composeBadgedRgba({
        srcPixels: bmp1,
        srcWidth: sz1.width,
        srcHeight: sz1.height,
        scale: 1,
        dark,
      })
      const png1 = encodeRgbaPng(comp1.rgba, comp1.width, comp1.height)
      const out = nativeImage.createFromBuffer(png1, { width: comp1.width, height: comp1.height, scaleFactor: 1.0 })

      if (MAC) {
        const img2x = loadBuildImage('trayTemplate@2x.png')
        if (img2x && !img2x.isEmpty()) {
          const sz2 = img2x.getSize()
          const bmp2 = img2x.toBitmap({ scaleFactor: 1.0 })
          const comp2 = composeBadgedRgba({
            srcPixels: bmp2,
            srcWidth: sz2.width,
            srcHeight: sz2.height,
            scale: 2,
            dark,
          })
          const png2 = encodeRgbaPng(comp2.rgba, comp2.width, comp2.height)
          out.addRepresentation({ scaleFactor: 2.0, width: comp2.width, height: comp2.height, buffer: png2 })
        }
      }
      out.setTemplateImage(false)
      badgedIconCache[key] = out
      return out
    } catch {
      return ensureBaseIcon()
    }
  }

  function currentUnreadCount() {
    return hasSyncedReminders ? latestSync.unreadCount : fallbackBadgeCount
  }

  function effectiveState() {
    return computeEffectiveTrayState({
      config,
      petEnabled: Boolean(isPetEnabled?.()),
      unreadCount: currentUnreadCount(),
    })
  }

  function publicBridgeState() {
    const st = effectiveState()
    return {
      enabled: st.userEnabled,
      petEnabled: st.petSuppressed,
      active: st.active,
      suppressedReason: st.suppressedReason,
      unreadCount: st.unreadCount,
      displayCount: st.displayCount,
      showBadge: st.showBadge,
    }
  }

  function currentOsTheme() {
    try {
      return nativeTheme?.shouldUseDarkColors ? 'dark' : 'light'
    } catch {
      return latestSync.theme || 'light'
    }
  }

  function clearAutoDismiss() {
    if (autoDismissTimer) {
      clearTimeout(autoDismissTimer)
      autoDismissTimer = null
    }
  }

  function scheduleAutoDismiss(ms = AUTO_DISMISS_MS) {
    clearAutoDismiss()
    if (mode !== 'alert' || alertHovering) return
    autoDismissTimer = setTimeout(() => {
      autoDismissTimer = null
      if (mode === 'alert') hideWindow()
    }, ms)
  }

  function updateTrayAppearance() {
    if (!tray || tray.isDestroyed?.()) return
    const st = effectiveState()
    const dark = currentOsTheme() === 'dark'
    try {
      tray.setImage(st.showBadge ? buildBadgedIcon(dark) : ensureBaseIcon())
    } catch { /* ignore */ }
    try {
      tray.setToolTip(st.showBadge ? `AnywhereAI · ${st.displayCount}` : 'AnywhereAI')
    } catch { /* ignore */ }
    if (MAC) {
      try {
        tray.setTitle(st.titleText, { fontType: 'monospacedDigit' })
      } catch {
        try { tray.setTitle(st.titleText) } catch { /* ignore */ }
      }
    }
  }

  function broadcastStateToMain() {
    const mainWin = getMainWindow?.()
    if (!mainWin || mainWin.isDestroyed()) return
    try {
      mainWin.webContents.send('aa:tray:state', publicBridgeState())
    } catch { /* ignore */ }
  }

  function sendCommandToMain(cmd) {
    const mainWin = getMainWindow?.()
    if (!mainWin || mainWin.isDestroyed()) return
    try {
      mainWin.webContents.send('aa:tray:command', cmd)
    } catch { /* ignore */ }
  }

  function getTrayDisplayWorkArea(trayBounds) {
    try {
      if (trayBounds && trayBounds.width > 0 && screen?.getDisplayMatching) {
        return screen.getDisplayMatching(trayBounds).workArea
      }
      return screen.getPrimaryDisplay().workArea
    } catch {
      return { x: 0, y: 25, width: 1440, height: 875 }
    }
  }

  function positionTrayWindow(targetMode = mode, contentHeight = lastContentHeight) {
    if (!trayWin || trayWin.isDestroyed() || targetMode === 'hidden') return null
    let trayBounds = { x: 0, y: 0, width: 0, height: 0 }
    try { if (tray && !tray.isDestroyed?.()) trayBounds = tray.getBounds() } catch { /* ignore */ }
    const workArea = getTrayDisplayWorkArea(trayBounds)
    const layout = computeTrayWindowBounds({ trayBounds, workArea, mode: targetMode, contentHeight })
    try { trayWin.setBounds(layout.bounds, false) } catch { /* ignore */ }
    return layout
  }

  function pushStateToTrayWindow(arrowLeftOverride) {
    if (!trayWin || trayWin.isDestroyed() || !trayReady) return
    const st = effectiveState()
    const payload = {
      mode,
      arrowLeft: typeof arrowLeftOverride === 'number' ? arrowLeftOverride : undefined,
      theme: currentOsTheme(),
      lang: latestSync.lang || 'zh',
      enabled: st.userEnabled,
      petEnabled: st.petSuppressed,
      active: st.active,
      suppressedReason: st.suppressedReason,
      unreadCount: st.unreadCount,
      displayCount: st.displayCount,
      items: latestSync.items,
      arrivalItems: activeArrival?.items || [],
      arrivalSeq: activeArrival?.seq || 0,
      autoDismissMs: AUTO_DISMISS_MS,
    }
    try {
      trayWin.webContents.send('aa:tray-win:state', payload)
    } catch { /* ignore */ }
  }

  function revealTrayWindow(targetMode) {
    if (!trayWin || trayWin.isDestroyed() || mode !== targetMode) return
    pendingRevealMode = null
    const freshLayout = positionTrayWindow(targetMode, lastContentHeight)
    pushStateToTrayWindow(freshLayout?.arrowLeft)
    if (targetMode === 'alert') {
      try { trayWin.showInactive() } catch { trayWin.show() }
      scheduleAutoDismiss(AUTO_DISMISS_MS)
    } else {
      trayWin.show()
      trayWin.focus()
    }
  }

  function ensureTrayWindow() {
    if (disposed) return null
    if (trayWin && !trayWin.isDestroyed()) return trayWin
    trayReady = false
    winReadyToShow = false
    trayWin = new BrowserWindow({
      width: POPOVER_W,
      height: 320,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'tray', 'tray-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    })
    try {
      trayWin.setAlwaysOnTop(true, MAC ? 'pop-up-menu' : 'screen-saver')
      if (MAC) trayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    } catch { /* ignore */ }
    trayWin.webContents.on('will-navigate', (e) => e.preventDefault())
    trayWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    if (Menu && typeof buildContextMenuTemplate === 'function') {
      trayWin.webContents.on('context-menu', (_e, params) => {
        const lang = (latestSync.lang || 'zh') === 'en' ? 'en' : 'zh'
        const tpl = buildContextMenuTemplate(params, {
          mac: MAC,
          lang,
          onCopyText: (txt) => { try { clipboard?.writeText?.(txt) } catch { /* ignore */ } },
          onOpenLink: (url) => { openExternal?.(url) },
          onCopyImage: () => { try { trayWin?.webContents?.copyImageAt?.(params.x, params.y) } catch { /* ignore */ } },
        })
        if (tpl.length > 0) {
          try { Menu.buildFromTemplate(tpl).popup({ window: trayWin }) } catch { /* ignore */ }
        }
      })
    }
    trayWin.webContents.on('before-input-event', (event, input) => {
      if (!input || input.type !== 'keyDown' || input.alt || input.shift) return
      const mod = MAC ? (input.meta && !input.control) : (input.control && !input.meta)
      if (!mod) return
      const key = String(input.key || '').toLowerCase()
      if (key === 'c' || input.code === 'KeyC') {
        event.preventDefault()
        try { trayWin.webContents.copy() } catch { /* ignore */ }
      }
    })
    trayWin.once('ready-to-show', () => {
      winReadyToShow = true
      if (pendingRevealMode && pendingRevealMode === mode) {
        revealTrayWindow(pendingRevealMode)
      }
    })
    trayWin.on('blur', () => {
      if (mode === 'popover') {
        lastBlurHideAt = Date.now()
        hideWindow()
      }
    })
    trayWin.on('closed', () => {
      clearAutoDismiss()
      trayWin = null
      trayReady = false
      winReadyToShow = false
      pendingRevealMode = null
      mode = 'hidden'
    })
    trayWin.loadFile(path.join(__dirname, 'tray', 'tray.html'))
    return trayWin
  }

  function showMode(nextMode) {
    ensureTrayWindow()
    mode = nextMode
    pendingRevealMode = nextMode
    lastBlurHideAt = 0
    alertHovering = false
    clearAutoDismiss()
    const defaultH = nextMode === 'alert' ? 168 : 340
    lastContentHeight = defaultH
    const layout = positionTrayWindow(nextMode, defaultH)
    pushStateToTrayWindow(layout?.arrowLeft)

    if (trayReady || winReadyToShow) {
      revealTrayWindow(nextMode)
    }
  }

  function hideWindow() {
    clearAutoDismiss()
    alertHovering = false
    pendingRevealMode = null
    mode = 'hidden'
    if (trayWin && !trayWin.isDestroyed() && trayWin.isVisible()) {
      try { trayWin.hide() } catch { /* ignore */ }
    }
    pushStateToTrayWindow()
  }

  function togglePopover() {
    if (mode === 'popover' && trayWin && !trayWin.isDestroyed() && trayWin.isVisible()) {
      hideWindow()
      return
    }
    if (Date.now() - lastBlurHideAt < 240) {
      lastBlurHideAt = 0
      return
    }
    activeArrival = null
    showMode('popover')
  }

  function buildContextMenu() {
    const st = effectiveState()
    const isEn = (latestSync.lang || 'zh') === 'en'
    const rawShortcut = typeof getShortcut === 'function' ? getShortcut() : shortcut
    const validShortcut = typeof rawShortcut === 'string' && rawShortcut.trim() && !/[\x00-\x1f\x7f]/.test(rawShortcut)
      ? rawShortcut.trim()
      : undefined
    return Menu.buildFromTemplate([
      { label: isEn ? 'Open AnywhereAI' : '打开 AnywhereAI', click: () => showWindow() },
      { label: isEn ? 'Quick capture' : '快速记录', ...(validShortcut ? { accelerator: validShortcut } : {}), click: capture },
      { type: 'separator' },
      {
        label: st.petSuppressed
          ? (isEn ? 'Menu Bar Alerts (paused while Desktop Pet is on)' : '菜单栏通知（桌宠开启时暂停）')
          : (isEn ? 'Menu Bar Alerts' : '菜单栏提醒通知'),
        type: 'checkbox',
        checked: st.userEnabled,
        click: () => setEnabled(!st.userEnabled),
      },
      {
        label: isEn ? 'Desktop Pet' : '灵猫桌宠',
        type: 'checkbox',
        checked: st.petSuppressed,
        click: () => togglePet?.(),
      },
      { type: 'separator' },
      { label: isEn ? 'Chat' : '对话', click: () => showWindow('#/chat') },
      { label: isEn ? 'Inbox' : '收件箱', click: () => showWindow('#/inbox') },
      { label: isEn ? 'Home' : '今日', click: () => showWindow('#/today') },
      { label: isEn ? 'Docs' : '文档', click: () => showWindow('#/docs') },
      { label: isEn ? 'Console' : '控制台', click: () => showWindow('#/console') },
      { type: 'separator' },
      { label: isEn ? 'Quit' : '退出', click: () => { setImmediate(() => quitApp?.()) } },
    ])
  }

  function createTray() {
    if (disposed) return null
    if (tray && !tray.isDestroyed?.()) return tray
    tray = new Tray(ensureBaseIcon())
    tray.setToolTip('AnywhereAI')
    updateTrayAppearance()
    // Pre-warm hidden tray popover window so first click or first arrival renders instantaneously.
    ensureTrayWindow()
    tray.on('click', () => togglePopover())
    tray.on('right-click', () => {
      hideWindow()
      tray?.popUpContextMenu(buildContextMenu())
    })
    return tray
  }

  function setEnabled(nextEnabled) {
    const next = normalizeTrayNotifyConfig({ enabled: Boolean(nextEnabled) })
    config = next
    saveConfig(config)
    const st = effectiveState()
    if (!st.active && mode === 'alert') hideWindow()
    updateTrayAppearance()
    pushStateToTrayWindow()
    broadcastStateToMain()
    return publicBridgeState()
  }

  function handlePetConfigChange() {
    const st = effectiveState()
    if (!st.active && mode === 'alert') hideWindow()
    updateTrayAppearance()
    pushStateToTrayWindow()
    broadcastStateToMain()
  }

  function setFallbackBadge(n) {
    fallbackBadgeCount = clampCount(n, 999)
    if (hasSyncedReminders) return
    updateTrayAppearance()
    pushStateToTrayWindow()
  }

  function syncReminders(rawPayload) {
    const prevUnread = latestSync.unreadCount
    hasSyncedReminders = true
    latestSync = sanitizeTraySyncPayload(rawPayload)
    // Once renderer syncs reminders, its unread count is authoritative.
    fallbackBadgeCount = latestSync.unreadCount

    const st = effectiveState()
    updateTrayAppearance()

    // Keep active alert list aligned if items were read elsewhere.
    if (activeArrival && mode === 'alert') {
      const unreadIds = new Set(latestSync.items.filter((x) => !x.read).map((x) => x.id))
      const remaining = activeArrival.items.filter((x) => unreadIds.has(x.id))
      if (remaining.length === 0) {
        activeArrival = null
        hideWindow()
      } else {
        activeArrival = { ...activeArrival, items: remaining }
      }
    }

    // Pop anchored arrival alert box on brand-new arrival ONLY when menu bar notifications are active!
    if (latestSync.arrival && latestSync.arrival.seq > lastShownArrivalSeq) {
      lastShownArrivalSeq = latestSync.arrival.seq
      if (st.active) {
        activeArrival = latestSync.arrival
        if (mode !== 'popover') {
          showMode('alert')
        }
      }
    } else if (prevUnread !== latestSync.unreadCount || mode !== 'hidden') {
      pushStateToTrayWindow()
    }
  }

  // ---------- Main-window IPC (`window.aaTray`) ----------
  const registeredHandles = []
  const registeredOns = []
  const addHandle = (ch, fn) => { ipcMain.handle(ch, fn); registeredHandles.push(ch) }
  const addOn = (ch, fn) => { ipcMain.on(ch, fn); registeredOns.push([ch, fn]) }

  addHandle('aa:tray:get-state', (e) => {
    trusted(e)
    return { ok: true, value: publicBridgeState() }
  })

  addHandle('aa:tray:set-enabled', (e, enabled) => {
    trusted(e)
    return { ok: true, value: setEnabled(Boolean(enabled)) }
  })

  addOn('aa:tray:sync', (e, payload) => {
    try { trusted(e) } catch { return }
    syncReminders(payload)
  })

  // ---------- Tray-window IPC (`window.aaTrayWindow`) ----------
  const trustedTray = (e) => {
    if (!trayWin || trayWin.isDestroyed() || e.sender !== trayWin.webContents || e.senderFrame !== trayWin.webContents.mainFrame) {
      throw new Error('forbidden')
    }
  }

  addOn('aa:tray-win:ready', (e) => {
    try { trustedTray(e) } catch { return }
    trayReady = true
    const layout = mode !== 'hidden' ? positionTrayWindow(mode, lastContentHeight) : null
    pushStateToTrayWindow(layout?.arrowLeft)
    if (pendingRevealMode && pendingRevealMode === mode && !trayWin.isVisible()) {
      revealTrayWindow(pendingRevealMode)
    }
  })

  addOn('aa:tray-win:set-enabled', (e, enabled) => {
    try { trustedTray(e) } catch { return }
    setEnabled(Boolean(enabled))
  })

  addOn('aa:tray-win:toggle-pet', (e) => {
    try { trustedTray(e) } catch { return }
    togglePet?.()
  })

  addOn('aa:tray-win:hover', (e, hovering) => {
    try { trustedTray(e) } catch { return }
    alertHovering = Boolean(hovering)
    if (mode === 'alert') {
      if (alertHovering) clearAutoDismiss()
      else scheduleAutoDismiss(HOVER_RESUME_MS)
    }
  })

  addOn('aa:tray-win:resize', (e, height) => {
    try { trustedTray(e) } catch { return }
    const h = Number(height)
    if (!Number.isFinite(h) || h < 60 || h > 700) return
    const rounded = Math.round(h)
    if (Math.abs(rounded - lastContentHeight) <= 1) return
    lastContentHeight = rounded
    if (mode !== 'hidden') {
      const layout = positionTrayWindow(mode, lastContentHeight)
      if (layout) pushStateToTrayWindow(layout.arrowLeft)
    }
  })

  addOn('aa:tray-win:open-popover', (e) => {
    try { trustedTray(e) } catch { return }
    activeArrival = null
    showMode('popover')
  })

  addOn('aa:tray-win:action', (e, rawAction) => {
    try { trustedTray(e) } catch { return }
    const action = sanitizeTrayWindowAction(rawAction)
    if (!action) return
    switch (action.type) {
      case 'dismissAlert':
        activeArrival = null
        hideWindow()
        return
      case 'openMain':
        hideWindow()
        showWindow()
        return
      case 'capture':
        hideWindow()
        capture?.()
        return
      case 'navigate':
        hideWindow()
        showWindow(action.hash)
        return
      case 'openItem':
        activeArrival = null
        hideWindow()
        showWindow(action.hash)
        sendCommandToMain({ type: 'openItem', id: action.id, hash: action.hash })
        return
      case 'markRead':
        sendCommandToMain({ type: 'markRead', id: action.id })
        if (activeArrival) {
          const rest = activeArrival.items.filter((x) => x.id !== action.id)
          activeArrival = rest.length > 0 ? { ...activeArrival, items: rest } : null
          if (mode === 'alert') {
            if (!activeArrival) hideWindow()
            else {
              pushStateToTrayWindow()
              if (!alertHovering) scheduleAutoDismiss(AUTO_DISMISS_MS)
            }
          }
        }
        return
      case 'markAllRead':
        activeArrival = null
        if (mode === 'alert') hideWindow()
        sendCommandToMain({ type: 'markAllRead' })
        return
      case 'refresh':
        sendCommandToMain({ type: 'refresh' })
        return
      case 'quit':
        hideWindow()
        quitApp?.()
        return
    }
  })

  // Keep menu bar icon & popover theme synchronized with macOS Light / Dark mode switches.
  const onThemeUpdated = () => {
    updateTrayAppearance()
    pushStateToTrayWindow()
  }
  try { nativeTheme?.on?.('updated', onThemeUpdated) } catch { /* ignore */ }

  return {
    createTray,
    getTray: () => tray,
    getWindow: () => trayWin,
    getState: publicBridgeState,
    setEnabled,
    setFallbackBadge,
    syncReminders,
    setLang: (nextLang) => {
      if (nextLang !== 'zh' && nextLang !== 'en') return
      if (latestSync.lang === nextLang) return
      latestSync = { ...latestSync, lang: nextLang }
      pushStateToTrayWindow()
    },
    handlePetConfigChange,
    togglePopover,
    hideWindow,
    showMode,
    shutdown: () => {
      disposed = true
      clearAutoDismiss()
      pendingRevealMode = null
      try { nativeTheme?.removeListener?.('updated', onThemeUpdated) } catch { /* ignore */ }
      for (const ch of registeredHandles.splice(0)) {
        try { ipcMain.removeHandler?.(ch) } catch { /* ignore */ }
      }
      for (const [ch, fn] of registeredOns.splice(0)) {
        try { ipcMain.removeListener?.(ch, fn) } catch { /* ignore */ }
      }
      if (trayWin && !trayWin.isDestroyed()) {
        try { trayWin.destroy() } catch { /* ignore */ }
      }
      trayWin = null
      if (tray && !tray.isDestroyed?.()) {
        try { tray.destroy() } catch { /* ignore */ }
      }
      tray = null
    },
  }
}

module.exports = {
  DEFAULT_TRAY_NOTIFY_CONFIG,
  AUTO_DISMISS_MS,
  normalizeTrayNotifyConfig,
  computeEffectiveTrayState,
  computeTrayWindowBounds,
  encodeRgbaPng,
  composeBadgedRgba,
  sanitizeTraySyncPayload,
  sanitizeTrayWindowAction,
  createTrayPopoverManager,
}
