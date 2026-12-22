'use strict';
/**
 * AnywhereAI Desktop Pet Renderer — Scheme A (4-Tab Integrated Panel: 对话 / 审批 / 待办 / 日程)
 * + Compact Persistent Approval/Schedule Alert Card (NO agent-reply notifications!)
 * + 100% Original Q-Style Closed-Eye Edge-Peeking Guardian + Full Finder Drag-and-Drop (even while alerts show!).
 */
;(function () {
  const bridge = window.aaPetWindow || null
  const md = window.aaPetMarkdown || null
  const $ = (id) => document.getElementById(id)
  const lerp = (a, b, t) => a + (b - a) * t
  const damp = (a, b, lam, dt) => lerp(a, b, 1 - Math.exp(-lam * dt))

  const IS_MAC = (bridge?.platform || navigator.platform || '').toLowerCase().includes('mac') || bridge?.platform === 'darwin'
  const PASTE_KEY = IS_MAC ? '⌘V' : 'Ctrl+V'
  const MAX_ATTACHMENTS = 4
  const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

  const TEXT = {
    zh: {
      mood: { idle: '守望中', working: '运行中', thinking: '思考中', waiting: '等你处理', done: '已完成', sleep: '勿扰小憩' },
      tabs: { chat: '对话', inbox: '审批', todos: '待办', schedule: '日程' },
      alertKind: { approval: '待审批', question: '等你回复', schedule: '日程提醒' },
      viewDetail: '详情 ↗',
      clickToInspect: '点击卡片打开 Anywhere 查看详细审批 ↗',
      allowOnce: '允许一次',
      allowAlways: '始终允许',
      approve: '允许',
      deny: '拒绝',
      later: '稍后处理',
      replyNow: '展开对话回复',
      openSchedule: '打开日程',
      emptyInbox: '暂无待审批项，一切顺利',
      emptyTodos: '今日未完成待办已清空',
      emptySchedule: '今天暂无更多日程或提醒',
      addTodoPh: '添加一条待办，回车保存…',
      ongoing: '进行中',
      overdue: '已逾期',
      allDay: '全天',
      reminder: '提醒',
      pasteMenu: `粘贴剪贴板截图 / 文件 (${PASTE_KEY})`,
      resetPos: '回到默认底边',
      hidePet: '暂时隐藏桌宠',
      pinOn: '固定面板（拖入文件不收起）',
      pinOff: '取消固定面板',
      inputPh: `问 Anywhere，拖文件 / ${PASTE_KEY} 贴截图…`,
      welcomeMsg: `嗨，我是 **Anywhere** 总管。可以直接发消息、把文件/图片拖到我身上、按 \`${PASTE_KEY}\` 粘贴截图，或点 ✂ 框选截图问我。`,
      thinking: '正在思考…',
      copyCode: '复制',
      copiedCode: '已复制',
      dropAlertHint: '松手发给 Anywhere 总管',
      dropPanelHint: '松手添加到 Anywhere 对话附件',
      attachedToast: (n) => `已添加 ${n} 个附件`,
      sentDone: '已勾选完成',
      sentTodo: '已加入待办',
      sentAnswer: '已提交处理',
      fileTooLarge: '单个文件需小于 20 MB',
      folderSkipped: '暂不支持直接拖入文件夹，请拖入具体文件',
      dropUnreadable: `无法读取拖入内容，请拖入本地文件或按 ${PASTE_KEY} 粘贴截图`,
      clipboardEmpty: '剪贴板里没有图片或文件',
      snipPermErr: '需要「屏幕录制」权限才能框选截图',
      openSettings: '前往设置 ↗',
      snipFail: '截图失败，请重试',
      windowClosed: '主窗口尚未打开，点击唤起主窗口',
      openMain: '打开主窗口',
      actionFail: '操作未生效，请重试',
    },
    en: {
      mood: { idle: 'Watching', working: 'Working', thinking: 'Thinking', waiting: 'Needs you', done: 'Done', sleep: 'Quiet nap' },
      tabs: { chat: 'Chat', inbox: 'Approvals', todos: 'Todos', schedule: 'Schedule' },
      alertKind: { approval: 'Approval', question: 'Needs Reply', schedule: 'Reminder' },
      viewDetail: 'Details ↗',
      clickToInspect: 'Click card to inspect full approval in AnywhereAI ↗',
      allowOnce: 'Allow once',
      allowAlways: 'Always allow',
      approve: 'Allow',
      deny: 'Deny',
      later: 'Later',
      replyNow: 'Open Chat',
      openSchedule: 'Open Calendar',
      emptyInbox: 'Nothing waiting on you right now',
      emptyTodos: 'No open todos — all caught up',
      emptySchedule: 'No more events or reminders today',
      addTodoPh: 'Add a todo and press Enter…',
      ongoing: 'Now',
      overdue: 'Overdue',
      allDay: 'All day',
      reminder: 'Reminder',
      pasteMenu: `Paste clipboard image / file (${PASTE_KEY})`,
      resetPos: 'Reset to bottom edge',
      hidePet: 'Hide desktop pet',
      pinOn: 'Pin panel open (great for drag & drop)',
      pinOff: 'Unpin panel',
      inputPh: `Ask Anywhere, drop files / ${PASTE_KEY} screenshot…`,
      welcomeMsg: `Hi, I am **Anywhere**. Ask directly, drop files/images onto me, press \`${PASTE_KEY}\` to paste screenshots, or click ✂ to capture a region.`,
      thinking: 'Thinking…',
      copyCode: 'Copy',
      copiedCode: 'Copied',
      dropAlertHint: 'Drop to send to Anywhere',
      dropPanelHint: 'Drop to attach for Anywhere',
      attachedToast: (n) => `Attached ${n} item(s)`,
      sentDone: 'Marked done',
      sentTodo: 'Todo added',
      sentAnswer: 'Response submitted',
      fileTooLarge: 'Each file must be under 20 MB',
      folderSkipped: 'Folders are not supported yet — drop individual files',
      dropUnreadable: `Could not read dropped item — drop local files or press ${PASTE_KEY}`,
      clipboardEmpty: 'No image or file on clipboard',
      snipPermErr: 'Screen Recording permission required for capture',
      openSettings: 'Open Settings ↗',
      snipFail: 'Screen capture failed',
      windowClosed: 'Main window is closed — open it to continue',
      openMain: 'Open window',
      actionFail: 'Action did not complete — please retry',
    },
  }

  let winState = {
    enabled: true,
    dock: 'bottom',
    scale: 'md',
    scaleFactor: 1.0,
    autoSleep: true,
    showProactivePill: true,
    alertsSuppressed: false,
    viewMode: 'idle', // 'idle' | 'alert' | 'panel'
    panelOpen: false,
    panelSide: 'above',
    localX: 60,
    localY: 72,
    winWidth: 128,
    winHeight: 84,
  }

  let snap = {
    lang: 'zh',
    theme: 'light',
    accent: '#d97757',
    accentHi: '#f2a88c',
    live: false,
    petMood: 'idle',
    quietNow: false,
    workingCount: 0,
    waitingCount: 0,
    openTodoCount: 0,
    todayEventCount: 0,
    chiefSessionId: '',
    chiefLabel: 'Anywhere',
    activeReplySessionId: '',
    activeReplyLabel: '',
    upcomingAlert: null,
    waiting: [],
    todos: [],
    events: [],
    reminders: [],
    chiefMessages: [],
  }

  let activeTab = 'chat' // 'chat' | 'inbox' | 'todos' | 'schedule'
  let menuOpen = false
  let panelPinned = false
  let alertCursor = 0
  let pendingAttachments = []
  let isDragging = false
  let dragMoved = false
  let isDragOver = false
  let dragHoverWatchdog = null
  let lastMainPasteAt = 0
  let lastChatRenderKey = ''
  let forceChatScrollBottom = true
  let tempAnim = null
  let tempAnimUntil = 0
  let clickTimer = null
  let toastTimer = null
  let reqSeq = 0
  const optimisticDoneTodos = new Set()
  const dismissedAlerts = new Set()
  const pendingReqCallbacks = new Map()
  let fixedPhase = null

  const rig = {
    y: 0, bodyRot: 0, bodySx: 1, bodySy: 1,
    sx: 1, sy: 1, svx: 0, svy: 0,
    earLRot: 0, earRRot: 0, tailRot: 0, tailSide: 1,
    pawLX: -16, pawLY: 1.5, pawLRot: 0, pawLSc: 1,
    pawRX: 16, pawRY: 1.5, pawRRot: 0, pawRSc: 1,
    orbX: 42, orbY: -16, orbVX: 0, orbVY: 0, orbSc: 1,
    gazeX: 0, gazeY: 0, targetGazeX: 0, targetGazeY: 0,
    nudgeCount: -1, rippleT1: 99, rippleT2: 99,
  }

  const L = () => TEXT[snap.lang === 'en' ? 'en' : 'zh']
  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

  function fmtBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return ''
    if (n < 1024) return `${n} B`
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
    return `${(n / (1024 * 1024)).toFixed(1)} MB`
  }

  function triggerTempAnim(name, durationMs) {
    tempAnim = name
    tempAnimUntil = performance.now() + durationMs
    if (name === 'pet') { rig.sx = 1.16; rig.sy = 0.84 }
    else if (name === 'done') { rig.sx = 0.92; rig.sy = 1.12 }
    else if (name === 'shy_hide') { rig.sx = 1.08; rig.sy = 0.90 }
  }

  // Strictly ONLY pending Approvals, Agent Questions, and Imminent Schedule Reminders — NEVER agent replies!
  function getActiveAlerts() {
    const out = []
    for (const w of snap.waiting) {
      if (w.id && !dismissedAlerts.has(w.id)) {
        out.push({
          id: w.id,
          kind: w.kind === 'question' ? 'question' : 'approval',
          item: w,
        })
      }
    }
    if (snap.upcomingAlert && !dismissedAlerts.has(snap.upcomingAlert.id)) {
      out.push({
        id: snap.upcomingAlert.id,
        kind: 'schedule',
        alert: snap.upcomingAlert,
      })
    }
    return out
  }

  function syncKeepOpen() {
    bridge?.setKeepOpen?.(Boolean(panelPinned || pendingAttachments.length > 0))
  }

  function effectiveAnim() {
    if (isDragOver) return 'done'
    if (tempAnim && performance.now() < tempAnimUntil) return tempAnim
    tempAnim = null
    if (getActiveAlerts().length > 0 || snap.waitingCount > 0) return 'waiting'
    if (snap.petMood === 'sleep' && winState.autoSleep) return 'sleep'
    if (snap.petMood === 'working' || snap.petMood === 'thinking' || snap.petMood === 'done') return snap.petMood
    return 'idle'
  }

  setInterval(() => {
    if (winState.viewMode !== 'idle' || isDragging || tempAnim) return
    if (effectiveAnim() !== 'idle') return
    const r = Math.random()
    if (r < 0.24) triggerTempAnim('yawn', 3400)
    else if (r < 0.44) triggerTempAnim('groom', 2800)
  }, 24000)

  function showToast(msg, opts = {}) {
    const el = $('pp-toast')
    if (!el) return
    if (opts.actionLabel && opts.actionId) {
      el.innerHTML = `${esc(msg)}<button type="button" class="pp-toast-btn" data-toast-act="${esc(opts.actionId)}">${esc(opts.actionLabel)}</button>`
    } else {
      el.textContent = msg
    }
    el.classList.remove('is-hidden')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => el.classList.add('is-hidden'), opts.durationMs || 2400)
  }

  function sendAction(action, opts = {}) {
    const reqId = `pet_${Date.now()}_${++reqSeq}`
    const payload = { ...action, reqId }
    if (opts.onDone) pendingReqCallbacks.set(reqId, opts.onDone)
    if (bridge) {
      bridge.dispatchAction(payload)
    } else if (opts.onDone) {
      opts.onDone({ ok: true, celebrate: true })
    }
  }

  function approvalDeepLink(w) {
    const target = w?.requestId || w?.id || ''
    return target ? `#/inbox/${encodeURIComponent(target)}` : '#/inbox'
  }

  function chatDeepLink() {
    return snap.chiefSessionId ? `#/chat/${encodeURIComponent(snap.chiefSessionId)}` : '#/chat/chief'
  }

  /* =====================================================================
   * View Mode Transitions (`idle` <-> `alert` <-> `panel`)
   * ===================================================================== */
  function setMode(nextMode, focus = false, focusInput = focus) {
    winState.viewMode = nextMode
    winState.panelOpen = nextMode === 'panel'
    if (nextMode !== 'panel') menuOpen = false
    bridge?.setViewMode(nextMode, focus)
    renderUI()
    if (nextMode === 'panel' && focusInput) {
      setTimeout(() => $('pp-input')?.focus(), 70)
    }
  }

  function canShowProactiveAlerts() {
    return winState.showProactivePill !== false && !winState.alertsSuppressed
  }

  function reconcileViewMode() {
    if (isDragging || winState.viewMode === 'panel') return
    const alerts = getActiveAlerts()
    if (canShowProactiveAlerts() && alerts.length > 0) {
      if (winState.viewMode !== 'alert') setMode('alert', false)
    } else if (winState.viewMode === 'alert') {
      setMode('idle', false)
    }
  }

  function openPanel(tab = 'chat', focusInput = true) {
    activeTab = tab
    if (tab === 'chat') forceChatScrollBottom = true
    syncKeepOpen()
    // Always focus the pet window when opening the panel so clicking anywhere outside triggers `blur`
    // and auto-dismisses the popup, while only focusing the chat input when requested on the chat tab.
    setMode('panel', true, Boolean(focusInput) && tab === 'chat')
  }

  function collapsePanel() {
    menuOpen = false
    panelPinned = false
    syncKeepOpen()
    const alerts = getActiveAlerts()
    if (canShowProactiveAlerts() && alerts.length > 0) {
      setMode('alert', false)
    } else {
      setMode('idle', false)
    }
  }

  function snoozeAlert(alertId) {
    if (alertId) dismissedAlerts.add(alertId)
    alertCursor = 0
    const remaining = getActiveAlerts()
    if (remaining.length > 0 && canShowProactiveAlerts()) {
      renderUI()
    } else {
      setMode('idle', false)
    }
  }

  /* =====================================================================
   * Theme (panel/cards only) & 100% Closed-Eye Q-Cat Expressions (NEVER open eyeballs!)
   * The Q-Cat mascot keeps its fixed obsidian/cream/terracotta palette
   * regardless of app light/dark theme or accent color.
   * ===================================================================== */
  const PET_CAT_INK = '#1b1e26'
  const PET_CAT_CUT = '#f3efe5'
  const PET_CAT_ORB = '#d97757'
  const PET_CAT_ORB_HI = '#f2a88c'

  let lastEyeKey = ''

  function applyThemeColors() {
    const dark = snap.theme === 'dark'
    const uiAccent = snap.accent || PET_CAT_ORB
    document.body.dataset.theme = dark ? 'dark' : 'light'
    document.body.dataset.dock = winState.dock
    document.body.dataset.mode = winState.viewMode
    document.documentElement.style.setProperty('--pet-accent', uiAccent)

    ;['cat-dome', 'ear-l-path', 'ear-r-path', 'cat-tail-shape', 'paw-l-shape', 'paw-r-shape'].forEach((id) => {
      $(id)?.setAttribute('fill', PET_CAT_INK)
    })
    $('paw-l-shape')?.setAttribute('stroke', PET_CAT_CUT)
    $('paw-r-shape')?.setAttribute('stroke', PET_CAT_CUT)

    $('orb-core')?.setAttribute('fill', PET_CAT_ORB)
    $('orb-hi')?.setAttribute('fill', PET_CAT_ORB_HI)
    $('orb-halo')?.setAttribute('fill', PET_CAT_ORB)
    $('rip-1')?.setAttribute('stroke', PET_CAT_ORB)
    $('rip-2')?.setAttribute('stroke', PET_CAT_ORB)
    $('th-1')?.setAttribute('fill', PET_CAT_INK)
    $('th-2')?.setAttribute('fill', PET_CAT_INK)
    $('th-3')?.setAttribute('fill', PET_CAT_ORB)
    $('sl-1')?.setAttribute('fill', PET_CAT_INK)
    $('sl-2')?.setAttribute('fill', PET_CAT_ORB)
    $('sl-3')?.setAttribute('fill', PET_CAT_INK)
    $('sp-1')?.setAttribute('fill', PET_CAT_ORB)
    $('sp-2')?.setAttribute('fill', PET_CAT_ORB_HI)
    $('sp-3')?.setAttribute('fill', PET_CAT_ORB)
    $('cat-mouth')?.setAttribute('fill', PET_CAT_ORB)
    $('cat-blush')?.querySelectorAll('ellipse').forEach((e) => e.setAttribute('fill', PET_CAT_ORB))
    const ledgeAccent = $('ledge-accent')
    if (ledgeAccent) ledgeAccent.style.background = uiAccent
  }

  function setClosedEyes(mode, blinkAmt) {
    const cut = PET_CAT_CUT
    const el = $('cat-eyes')
    if (!el) return
    if (blinkAmt > 0.72 || mode === 'sleep') {
      el.innerHTML = `<path d="M -12 -11.5 Q -8.5 -9.0 -5 -11.5" fill="none" stroke="${cut}" stroke-width="2.15" stroke-linecap="round"/><path d="M 5 -11.5 Q 8.5 -9.0 12 -11.5" fill="none" stroke="${cut}" stroke-width="2.15" stroke-linecap="round"/>`
      return
    }
    if (mode === 'happy') {
      el.innerHTML = `<path d="M -13 -13 Q -8.5 -18 -4 -13" fill="none" stroke="${cut}" stroke-width="2.5" stroke-linecap="round"/><path d="M 4 -13 Q 8.5 -18 13 -13" fill="none" stroke="${cut}" stroke-width="2.5" stroke-linecap="round"/>`
      return
    }
    if (mode === 'working') {
      el.innerHTML = `<path d="M -12.5 -13.5 Q -8.5 -15.5 -4.5 -13" fill="none" stroke="${cut}" stroke-width="2.4" stroke-linecap="round"/><path d="M 4.5 -13 Q 8.5 -15.5 12.5 -13.5" fill="none" stroke="${cut}" stroke-width="2.4" stroke-linecap="round"/>`
      return
    }
    if (mode === 'waiting') {
      el.innerHTML = `<path d="M -12.6 -13.2 Q -8.5 -16.4 -4.4 -13.2" fill="none" stroke="${cut}" stroke-width="2.35" stroke-linecap="round"/><path d="M 4.4 -13.2 Q 8.5 -16.4 12.6 -13.2" fill="none" stroke="${cut}" stroke-width="2.35" stroke-linecap="round"/>`
      return
    }
    if (mode === 'thinking') {
      el.innerHTML = `<path d="M -12.2 -12.6 Q -8.5 -15.2 -4.8 -13.8" fill="none" stroke="${cut}" stroke-width="2.25" stroke-linecap="round"/><path d="M 4.8 -13.8 Q 8.5 -15.2 12.2 -12.6" fill="none" stroke="${cut}" stroke-width="2.25" stroke-linecap="round"/>`
      return
    }
    if (mode === 'yawn') {
      el.innerHTML = `<path d="M -12.2 -15.4 L -6.0 -13.2 L -12.2 -11.0" fill="none" stroke="${cut}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M 12.2 -15.4 L 6.0 -13.2 L 12.2 -11.0" fill="none" stroke="${cut}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`
      return
    }
    el.innerHTML = `<path d="M -12.5 -13.8 Q -8.5 -10.4 -4.5 -13.6" fill="none" stroke="${cut}" stroke-width="2.3" stroke-linecap="round"/><path d="M 4.5 -13.6 Q 8.5 -10.4 12.5 -13.8" fill="none" stroke="${cut}" stroke-width="2.3" stroke-linecap="round"/>`
  }

  /* =====================================================================
   * Pixel-Locked Layout Positioning
   * ===================================================================== */
  function positionCard(el, cardW, cardH, gapFromCat) {
    const pad = 10
    const side = winState.panelSide
    el.style.top = ''
    el.style.bottom = ''
    el.style.left = ''
    el.style.right = ''

    if (side === 'right') {
      el.style.left = '62px'
      const topMin = pad - winState.localY
      const topMax = winState.winHeight - pad - cardH - winState.localY
      el.style.top = `${Math.max(topMin, Math.min(topMax, -Math.round(cardH / 2)))}px`
      return
    }
    if (side === 'left') {
      el.style.right = '62px'
      const topMin = pad - winState.localY
      const topMax = winState.winHeight - pad - cardH - winState.localY
      el.style.top = `${Math.max(topMin, Math.min(topMax, -Math.round(cardH / 2)))}px`
      return
    }

    const desiredLeft = -Math.round(cardW / 2)
    const minLeft = pad - winState.localX
    const maxLeft = winState.winWidth - pad - cardW - winState.localX
    el.style.left = `${Math.max(minLeft, Math.min(maxLeft, desiredLeft))}px`

    if (side === 'below') {
      el.style.top = `${winState.dock === 'free' ? 30 : 18}px`
      el.style.maxHeight = `${Math.max(220, winState.winHeight - winState.localY - (winState.dock === 'free' ? 38 : 26))}px`
    } else {
      el.style.bottom = `${gapFromCat}px`
      el.style.maxHeight = `${Math.max(220, winState.localY - gapFromCat - pad)}px`
    }
  }

  function layoutAll() {
    const anchor = $('pet-anchor')
    const orient = $('pet-orient')
    anchor.style.left = `${winState.localX}px`
    anchor.style.top = `${winState.localY}px`

    const deg = winState.dock === 'left' ? 90 : winState.dock === 'right' ? -90 : 0
    const sf = winState.scaleFactor || 1.0
    orient.style.transform = `rotate(${deg}deg) scale(${sf})`
    if (fixedPhase !== null) orient.style.transition = 'none'

    $('pet-ledge').classList.toggle('is-hidden', winState.dock !== 'free')

    // Subtle idle badge ONLY in idle mode when user clicked "稍后处理" on pending approvals
    const badge = $('idle-badge')
    const showBadge = winState.viewMode === 'idle' && snap.waiting.length > 0
    badge.classList.toggle('is-hidden', !showBadge)
    if (showBadge) {
      badge.textContent = String(Math.min(99, snap.waiting.length))
      if (winState.dock === 'left') { badge.style.left = '42px'; badge.style.top = '-34px' }
      else if (winState.dock === 'right') { badge.style.left = '-60px'; badge.style.top = '-34px' }
      else { badge.style.left = '34px'; badge.style.top = '-46px' }
    }

    // Drag-over visual cues (work in idle, alert, AND panel modes without rebuilding DOM!)
    updateDragVisuals()

    positionCard($('pet-alert'), 304, 176, 64)
    positionCard($('pet-panel'), 334, 416, 64)
  }

  function updateDragVisuals() {
    $('pet-drop-halo').classList.toggle('is-hidden', !isDragOver || winState.viewMode === 'panel')
    $('pp-drop-scrim').classList.toggle('is-hidden', !(isDragOver && winState.viewMode === 'panel'))
    $('pp-drop-text').textContent = L().dropPanelHint
    $('pet-alert').classList.toggle('is-drop-hover', isDragOver && winState.viewMode === 'alert')
  }

  /* =====================================================================
   * Render Persistent Auto-Alert Card (`viewMode === 'alert'`)
   * ===================================================================== */
  function renderAlertCard() {
    const el = $('pet-alert')
    const alerts = getActiveAlerts()
    if (winState.viewMode !== 'alert' || !canShowProactiveAlerts() || alerts.length === 0) {
      el.classList.add('is-hidden')
      el.classList.remove('is-drop-hover')
      el.innerHTML = ''
      return
    }
    el.classList.remove('is-hidden')
    el.classList.toggle('is-drop-hover', isDragOver)

    const idx = ((alertCursor % alerts.length) + alerts.length) % alerts.length
    alertCursor = idx
    const cur = alerts[idx]
    const t = L()

    // Always present in DOM and toggled purely via `.pet-alert.is-drop-hover` CSS so dragover never destroys nodes!
    const dropBanner = `<div class="al-drop-banner"><div class="al-drop-pill">${esc(t.dropAlertHint)}</div></div>`

    const pagerHtml = alerts.length > 1
      ? `<span class="al-pager">
          <button type="button" data-al-prev aria-label="Previous">‹</button>
          <span>${idx + 1}/${alerts.length}</span>
          <button type="button" data-al-next aria-label="Next">›</button>
        </span>`
      : ''

    if (cur.kind === 'approval' || cur.kind === 'question') {
      const w = cur.item
      const hash = approvalDeepLink(w)
      const isQ = cur.kind === 'question'
      const allowOpt = !isQ
        ? (w.options.find((o) => o.kind === 'allow_once') || w.options.find((o) => o.kind === 'allow_always') || { id: 'approve', label: t.allowOnce, kind: 'allow_once' })
        : null
      const denyOpt = !isQ
        ? (w.options.find((o) => o.kind === 'deny') || { id: 'reject', label: t.deny, kind: 'deny' })
        : null

      const actionButtons = !isQ
        ? `
          <button type="button" class="btn-pill is-primary" data-al-approve="${esc(w.id)}" data-opt-id="${esc(allowOpt.id)}" data-opt-kind="${esc(allowOpt.kind)}" data-opt-label="${esc(allowOpt.label)}">${esc(allowOpt.label || t.allowOnce)}</button>
          <button type="button" class="btn-pill is-danger" data-al-approve="${esc(w.id)}" data-opt-id="${esc(denyOpt.id)}" data-opt-kind="deny" data-opt-label="${esc(denyOpt.label)}">${esc(denyOpt.label || t.deny)}</button>
        `
        : w.options.length > 0
          ? w.options.slice(0, 2).map((o, oi) =>
              `<button type="button" class="btn-pill ${oi === 0 ? 'is-primary' : 'is-secondary'}" data-al-approve="${esc(w.id)}" data-opt-id="${esc(o.id)}" data-opt-kind="${esc(o.kind)}" data-opt-label="${esc(o.label)}">${esc(o.label)}</button>`
            ).join('')
          : `<button type="button" class="btn-pill is-primary" data-al-open-panel="inbox">${esc(t.replyNow)}</button>`

      el.innerHTML = `
        ${dropBanner}
        <div class="al-head">
          <div class="al-head-left">
            <span class="al-dot"></span>
            <span class="al-kind">${esc(t.alertKind[cur.kind])}</span>
            ${w.agentName ? `<span class="al-agent">${esc(w.agentName)}</span>` : ''}
          </div>
          <div class="al-head-right">
            ${pagerHtml}
            <button type="button" class="al-open-link" data-al-nav="${esc(hash)}" data-al-id="${esc(cur.id)}">${esc(t.viewDetail)}</button>
          </div>
        </div>
        <button type="button" class="al-body" data-al-nav="${esc(hash)}" data-al-id="${esc(cur.id)}">
          <div class="al-title">${esc(w.title || w.questionText)}</div>
          ${w.detail && w.detail !== w.title ? `<div class="al-detail">${esc(w.detail)}</div>` : ''}
          <div class="al-hint">${esc(t.clickToInspect)}</div>
        </button>
        <div class="al-actions">
          <div class="al-btn-group">${actionButtons}</div>
          <button type="button" class="btn-pill is-ghost" data-al-snooze="${esc(cur.id)}">${esc(t.later)}</button>
        </div>`
      return
    }

    // Schedule / Reminder alert
    const a = cur.alert
    el.innerHTML = `
      ${dropBanner}
      <div class="al-head">
        <div class="al-head-left">
          <span class="al-dot"></span>
          <span class="al-kind">${esc(t.alertKind.schedule)}</span>
          ${a.label ? `<span class="al-agent" style="color:var(--pet-accent)">${esc(a.label)}</span>` : ''}
        </div>
        <div class="al-head-right">
          ${pagerHtml}
          <button type="button" class="al-open-link" data-al-nav="#/calendar" data-al-id="${esc(cur.id)}">${esc(t.viewDetail)}</button>
        </div>
      </div>
      <button type="button" class="al-body" data-al-nav="#/calendar" data-al-id="${esc(cur.id)}">
        <div class="al-title">${esc(a.title)}</div>
      </button>
      <div class="al-actions">
        <div class="al-btn-group">
          <button type="button" class="btn-pill is-primary" data-al-nav="#/calendar" data-al-id="${esc(cur.id)}">${esc(t.openSchedule)}</button>
        </div>
        <button type="button" class="btn-pill is-ghost" data-al-snooze="${esc(cur.id)}">${esc(t.later)}</button>
      </div>`
  }

  /* =====================================================================
   * Render Scheme A: 4-Tab Integrated Panel (`viewMode === 'panel'`)
   * ===================================================================== */
  function safePreviewDataUrl(raw) {
    if (typeof raw !== 'string' || !raw) return ''
    if (/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(raw)) return raw
    if (!bridge && /^data:image\/svg\+xml;utf8,[^"<>]+$/.test(raw)) return raw
    return ''
  }

  function renderAttachmentTray() {
    const el = $('pp-atts')
    if (pendingAttachments.length === 0) {
      el.classList.add('is-hidden')
      el.innerHTML = ''
      return
    }
    el.classList.remove('is-hidden')
    el.innerHTML = pendingAttachments.map((a, i) => {
      const safeSrc = a.kind === 'image' ? safePreviewDataUrl(a.previewDataUrl) : ''
      const thumb = safeSrc
        ? `<img class="att-thumb" src="${esc(safeSrc)}" alt="" />`
        : `<span class="att-icon">${a.kind === 'image' ? '🖼' : '📄'}</span>`
      const meta = [
        a.width && a.height ? `${a.width}×${a.height}` : '',
        fmtBytes(a.size),
      ].filter(Boolean).join(' · ')
      return `
        <div class="att-row">
          ${thumb}
          <div class="att-info">
            <div class="att-name">${esc(a.name)}</div>
            ${meta ? `<div class="att-meta">${esc(meta)}</div>` : ''}
          </div>
          <button type="button" class="att-rm" data-rm-att="${i}" aria-label="Remove">✕</button>
        </div>`
    }).join('')
  }

  function renderPanel() {
    const panel = $('pet-panel')
    if (winState.viewMode !== 'panel') {
      panel.classList.add('is-hidden')
      return
    }
    panel.classList.remove('is-hidden')
    const t = L()
    const eff = effectiveAnim()
    const moodKey = t.mood[eff] ? eff : 'idle'

    $('pp-title').textContent = snap.chiefLabel || 'Anywhere'
    $('pp-mood-label').textContent = t.mood[moodKey]
    $('pp-input').placeholder = t.inputPh
    const pinBtn = $('pp-pin')
    if (pinBtn) {
      pinBtn.classList.toggle('is-pinned', panelPinned)
      pinBtn.setAttribute('aria-pressed', String(panelPinned))
      pinBtn.title = panelPinned ? t.pinOff : t.pinOn
    }
    const pasteItem = $('pp-act-paste')
    if (pasteItem) pasteItem.textContent = t.pasteMenu
    $('pp-act-reset').textContent = t.resetPos
    $('pp-act-hide').textContent = t.hidePet
    $('pp-menu').classList.toggle('is-hidden', !menuOpen)

    const openTodos = snap.todos.filter((td) => !optimisticDoneTodos.has(td.id))
    $('pp-tabs').innerHTML = [
      ['chat', t.tabs.chat, 0],
      ['inbox', t.tabs.inbox, snap.waiting.length],
      ['todos', t.tabs.todos, openTodos.length],
      ['schedule', t.tabs.schedule, snap.events.length + snap.reminders.length],
    ].map(([id, label, count]) => `
      <button type="button" role="tab" aria-selected="${activeTab === id}" class="pp-tab ${activeTab === id ? 'is-active' : ''}" data-tab="${id}">
        <span>${esc(label)}</span>
        ${id === 'inbox' && count > 0 ? `<span class="pp-tab-badge">${count}</span>` : ''}
      </button>`).join('')

    const body = $('pp-body')
    if (activeTab === 'chat') {
      const msgs = snap.chiefMessages.length > 0
        ? snap.chiefMessages.slice(-10)
        : [{ id: 'welcome', role: 'agent', text: t.welcomeMsg, streaming: false, attachments: [] }]
      const renderKey = `chat|${snap.lang}|${msgs.map((m) => `${m.id}:${m.role}:${m.streaming ? 1 : 0}:${(m.attachments || []).length}:${m.text}`).join('\u001e')}`
      if (renderKey !== lastChatRenderKey || body.dataset.renderedTab !== 'chat') {
        const wasNearBottom = body.dataset.renderedTab !== 'chat' || (body.scrollHeight - body.scrollTop - body.clientHeight) < 42
        lastChatRenderKey = renderKey
        body.dataset.renderedTab = 'chat'
        body.innerHTML = msgs.map((m) => {
          const isUser = m.role === 'user'
          const attsHtml = Array.isArray(m.attachments) && m.attachments.length > 0
            ? `<div class="chat-atts">${m.attachments.map((a) =>
                `<span class="chat-att-pill">${a.kind === 'image' ? '🖼' : '📄'} ${esc(a.name)}</span>`
              ).join('')}</div>`
            : ''
          let contentHtml = ''
          let useMd = false
          if (!isUser && m.text && md && typeof md.renderMarkdown === 'function') {
            contentHtml = `<div class="chat-md">${md.renderMarkdown(m.text, { streaming: Boolean(m.streaming), copyLabel: t.copyCode })}</div>`
            useMd = true
          } else {
            contentHtml = m.text ? esc(m.text) : (m.streaming ? esc(t.thinking) : '')
          }
          const dots = m.streaming ? `<span class="stream-dots"><i></i><i></i><i></i></span>` : ''
          const userActionsHtml = isUser && m.text
            ? `<div class="chat-user-actions"><button type="button" class="chat-copy-btn" data-chat-copy title="${esc(t.copyCode)}" aria-label="${esc(t.copyCode)}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8.6" y="8.6" width="11" height="11" rx="2.4"/><path d="M15.4 8.6V6.8a2.4 2.4 0 0 0-2.4-2.4H6.8a2.4 2.4 0 0 0-2.4 2.4V13a2.4 2.4 0 0 0 2.4 2.4h1.8"/></svg></button></div>`
            : ''
          return `
            <div class="chat-row ${isUser ? 'is-user' : 'is-agent'}">
              <div class="chat-bubble${useMd ? ' is-md' : ''}">${attsHtml}${contentHtml}${dots}</div>${userActionsHtml}
            </div>`
        }).join('')
        if (wasNearBottom || forceChatScrollBottom) {
          body.scrollTop = body.scrollHeight
        }
        forceChatScrollBottom = false
      }
    } else if (activeTab === 'inbox') {
      body.dataset.renderedTab = 'inbox'
      lastChatRenderKey = ''
      if (snap.waiting.length === 0) {
        body.innerHTML = `<div class="empty-note">${esc(t.emptyInbox)}</div>`
      } else {
        body.innerHTML = snap.waiting.map((w, idx) => {
          const hash = approvalDeepLink(w)
          const isQ = w.kind === 'question'
          const allowOpt = !isQ
            ? (w.options.find((o) => o.kind === 'allow_once') || { id: 'approve', label: t.allowOnce, kind: 'allow_once' })
            : null
          const alwaysOpt = !isQ ? w.options.find((o) => o.kind === 'allow_always') : null
          const denyOpt = !isQ
            ? (w.options.find((o) => o.kind === 'deny') || { id: 'reject', label: t.deny, kind: 'deny' })
            : null

          const btns = !isQ
            ? `
              <button type="button" class="btn-pill is-primary" data-panel-approve="${idx}" data-opt-id="${esc(allowOpt.id)}" data-opt-kind="${esc(allowOpt.kind)}" data-opt-label="${esc(allowOpt.label)}">${esc(allowOpt.label || t.allowOnce)}</button>
              ${alwaysOpt ? `<button type="button" class="btn-pill is-secondary" data-panel-approve="${idx}" data-opt-id="${esc(alwaysOpt.id)}" data-opt-kind="allow_always" data-opt-label="${esc(alwaysOpt.label)}">${esc(alwaysOpt.label || t.allowAlways)}</button>` : ''}
              <button type="button" class="btn-pill is-danger" data-panel-approve="${idx}" data-opt-id="${esc(denyOpt.id)}" data-opt-kind="deny" data-opt-label="${esc(denyOpt.label)}">${esc(denyOpt.label || t.deny)}</button>`
            : w.options.slice(0, 3).map((o, oi) =>
                `<button type="button" class="btn-pill ${oi === 0 ? 'is-primary' : 'is-secondary'}" data-panel-approve="${idx}" data-opt-id="${esc(o.id)}" data-opt-kind="${esc(o.kind)}" data-opt-label="${esc(o.label)}">${esc(o.label)}</button>`
              ).join('')

          return `
            <div class="appr-card">
              <button type="button" class="appr-hit" data-nav="${esc(hash)}" data-dismiss-id="${esc(w.id)}">
                <div class="appr-top">
                  <span class="appr-title">${esc(w.title || w.questionText)}</span>
                  <span class="al-open-link">${esc(t.viewDetail)}</span>
                </div>
                ${w.detail && w.detail !== w.title ? `<div class="appr-detail">${esc(w.detail)}</div>` : ''}
                <div class="appr-hint">${esc(t.clickToInspect)}</div>
              </button>
              ${btns ? `<div class="appr-actions">${btns}</div>` : ''}
            </div>`
        }).join('')
      }
    } else if (activeTab === 'todos') {
      body.dataset.renderedTab = 'todos'
      lastChatRenderKey = ''
      const rows = openTodos.length === 0
        ? `<div class="empty-note">${esc(t.emptyTodos)}</div>`
        : openTodos.slice(0, 8).map((td) => {
            const done = optimisticDoneTodos.has(td.id)
            const navHash = td.docPath ? `#/docs/${encodeURIComponent(td.docPath)}` : '#/today'
            return `
              <div class="todo-row">
                <button type="button" class="todo-check ${done ? 'is-done' : ''}" data-toggle-todo="${esc(td.id)}" aria-label="Done">${done ? '✓' : ''}</button>
                <button type="button" class="todo-main" data-nav="${esc(navHash)}">
                  <div class="todo-text ${done ? 'is-done' : ''}">${esc(td.text)}</div>
                  ${td.due ? `<div class="todo-meta ${td.overdue ? 'is-overdue' : ''}">${td.overdue ? `${esc(t.overdue)} · ` : ''}${esc(td.due)}</div>` : ''}
                </button>
              </div>`
          }).join('')
      body.innerHTML = `
        ${rows}
        <form class="todo-add-form" data-todo-form>
          <input type="text" name="todo" class="todo-add-input" placeholder="${esc(t.addTodoPh)}" maxlength="200" />
          <button type="submit" class="btn-pill is-primary">+</button>
        </form>`
    } else {
      body.dataset.renderedTab = 'schedule'
      lastChatRenderKey = ''
      const items = [
        ...snap.events.slice(0, 6).map((ev) => `
          <button type="button" class="sched-row" data-nav="#/calendar">
            <span class="sched-bar"></span>
            <div style="min-width:0;flex:1">
              <div class="sched-title">${esc(ev.title)}</div>
              <div class="sched-time">
                <span>${esc(ev.allDay ? t.allDay : ev.timeLabel)}</span>
                ${ev.ongoing ? `<span class="sched-cd">${esc(t.ongoing)}</span>` : ev.countdownLabel ? `<span class="sched-cd">${esc(ev.countdownLabel)}</span>` : ''}
              </div>
            </div>
          </button>`),
        ...snap.reminders.slice(0, 4).map((r) => `
          <button type="button" class="sched-row" data-nav="#/calendar">
            <span class="sched-bar"></span>
            <div style="min-width:0;flex:1">
              <div class="sched-title">${esc(r.title)}</div>
              <div class="sched-time"><span>${esc(t.reminder)} · ${esc(r.timeLabel)}</span></div>
            </div>
          </button>`),
      ]
      body.innerHTML = items.length ? items.join('') : `<div class="empty-note">${esc(t.emptySchedule)}</div>`
    }

    renderAttachmentTray()
  }

  function renderUI() {
    applyThemeColors()
    layoutAll()
    renderAlertCard()
    renderPanel()
  }

  /* =====================================================================
   * Attachments (Finder Drops + Picker + Screenshot + Clipboard Paste)
   * ===================================================================== */
  function addAttachments(items) {
    if (!items || !items.length) return
    const next = [...pendingAttachments]
    let added = 0
    for (const item of items) {
      if (next.length >= MAX_ATTACHMENTS) break
      next.push({
        id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: item.name || 'attachment',
        kind: item.kind === 'image' ? 'image' : 'file',
        mediaType: item.mediaType || (item.kind === 'image' ? 'image/png' : 'application/octet-stream'),
        size: item.size || 0,
        dataBase64: item.dataBase64,
        previewDataUrl: item.previewDataUrl || '',
        width: item.width,
        height: item.height,
      })
      added++
    }
    pendingAttachments = next
    syncKeepOpen()
    triggerTempAnim('done', 1000)
    openPanel('chat', true)
    if (added > 0) showToast(L().attachedToast(added))
  }

  function applyAttachmentBatchResult(res, { emptyToast } = {}) {
    if (res && Array.isArray(res.files) && res.files.length > 0) {
      addAttachments(res.files)
      if (res.skippedTooLarge > 0) showToast(L().fileTooLarge)
      else if (res.skippedNonFiles > 0) showToast(L().folderSkipped)
      return true
    }
    if (res?.skippedTooLarge > 0) {
      openPanel('chat', true)
      showToast(L().fileTooLarge)
      return true
    }
    if (res?.skippedNonFiles > 0) {
      openPanel('chat', true)
      showToast(L().folderSkipped)
      return true
    }
    if (emptyToast) showToast(emptyToast)
    return false
  }

  function readBrowserFilesFallback(fileList) {
    const files = Array.from(fileList || []).slice(0, MAX_ATTACHMENTS)
    if (!files.length) return
    const loaded = []
    let remaining = files.length
    let skippedLarge = false

    const finishOne = () => {
      remaining--
      if (remaining === 0) {
        if (loaded.length) {
          addAttachments(loaded)
          if (skippedLarge) showToast(L().fileTooLarge)
        } else if (skippedLarge) {
          openPanel('chat', true)
          showToast(L().fileTooLarge)
        } else {
          openPanel('chat', true)
          showToast(L().dropUnreadable)
        }
      }
    }

    for (const f of files) {
      if (f.size > MAX_ATTACHMENT_BYTES) {
        skippedLarge = true
        finishOne()
        continue
      }
      const reader = new FileReader()
      reader.onload = () => {
        const res = typeof reader.result === 'string' ? reader.result : ''
        const comma = res.indexOf(',')
        if (comma >= 0) {
          const b64 = res.slice(comma + 1)
          const rawType = (f.type || '').trim().toLowerCase()
          const extMatch = /\.([a-z0-9]+)$/i.exec(f.name || '')
          const ext = extMatch ? extMatch[1].toLowerCase() : ''
          const EXT_MIMES = {
            png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg', jfif: 'image/jpeg',
            webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', dib: 'image/bmp',
            heic: 'image/heic', heif: 'image/heif', hif: 'image/heif', avif: 'image/avif',
            tif: 'image/tiff', tiff: 'image/tiff', ico: 'image/x-icon', svg: 'image/svg+xml',
          }
          const mediaType = (rawType && rawType !== 'application/octet-stream')
            ? rawType
            : (EXT_MIMES[ext] || 'application/octet-stream')
          const kind = mediaType === 'image/svg+xml' ? 'file' : (mediaType.startsWith('image/') ? 'image' : 'file')
          const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
          loaded.push({
            name: f.name || (kind === 'image' ? `screenshot-${stamp}.png` : 'file'),
            kind,
            mediaType,
            size: f.size,
            dataBase64: b64,
            previewDataUrl: kind === 'image' && f.size <= 4 * 1024 * 1024 ? res : '',
          })
        }
        finishOne()
      }
      reader.onerror = finishOne
      reader.readAsDataURL(f)
    }
  }

  function extractDroppedPayloadSync(dt) {
    if (!dt) return { files: [], uriPaths: [] }
    // Snapshot into plain Array<File> SYNCHRONOUSLY inside the drop handler before any `await`,
    // because Chromium clears `e.dataTransfer.files` after the synchronous event returns, AND
    // Electron `contextBridge` strips `.length` from raw `FileList` objects!
    let files = dt.files && dt.files.length > 0 ? Array.from(dt.files) : []
    if (files.length === 0 && dt.items && dt.items.length > 0) {
      for (let i = 0; i < dt.items.length; i++) {
        const it = dt.items[i]
        if (it && it.kind === 'file') {
          const f = it.getAsFile()
          if (f) files.push(f)
        }
      }
    }
    const uriPaths = []
    const seenUri = new Set()
    const pushPath = (raw) => {
      if (!raw || typeof raw !== 'string') return
      const t = raw.trim()
      if (!t || seenUri.has(t)) return
      seenUri.add(t)
      uriPaths.push(t)
    }
    if (bridge && typeof bridge.getPathForFile === 'function') {
      for (const f of files) {
        try { pushPath(bridge.getPathForFile(f)) } catch { /* ignore */ }
      }
    }
    const pushUriText = (raw) => {
      if (!raw || typeof raw !== 'string') return
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim()
        if (!t || t.startsWith('#')) continue
        if (/^file:\/\//i.test(t) || t.startsWith('/')) pushPath(t)
      }
    }
    try { pushUriText(dt.getData('text/uri-list')) } catch { /* ignore */ }
    try { pushUriText(dt.getData('public.file-url')) } catch { /* ignore */ }
    return {
      files: files.slice(0, MAX_ATTACHMENTS),
      uriPaths: uriPaths.slice(0, MAX_ATTACHMENTS),
    }
  }

  async function handleDroppedPayload({ files, uriPaths }) {
    if ((!files || files.length === 0) && (!uriPaths || uriPaths.length === 0)) {
      openPanel('chat', true)
      showToast(L().dropUnreadable)
      return
    }
    if (bridge && typeof bridge.readDroppedFiles === 'function') {
      try {
        const res = await bridge.readDroppedFiles(files, uriPaths)
        if (applyAttachmentBatchResult(res)) return
      } catch { /* fallback below */ }
    }
    if (files && files.length > 0) {
      readBrowserFilesFallback(files)
    } else {
      openPanel('chat', true)
      showToast(L().dropUnreadable)
    }
  }

  function sendChatToAnywhere(text) {
    const clean = (text || '').trim()
    const prevPending = [...pendingAttachments]
    const atts = pendingAttachments.map((a) => ({
      name: a.name,
      kind: a.kind,
      mediaType: a.mediaType,
      size: a.size,
      dataBase64: a.dataBase64,
    }))
    if (!clean && atts.length === 0) return
    pendingAttachments = []
    syncKeepOpen()
    $('pp-input').value = ''
    activeTab = 'chat'
    forceChatScrollBottom = true
    renderPanel()
    triggerTempAnim('working', 1400)

    if (!bridge) {
      const now = Date.now()
      snap.chiefMessages = [
        ...snap.chiefMessages.slice(-8),
        { id: `u_${now}`, role: 'user', text: clean || atts[0].name, at: now, attachments: atts.map((a) => ({ name: a.name, kind: a.kind })) },
      ]
      renderPanel()
      return
    }

    sendAction({ type: 'chatAnywhere', text: clean, attachments: atts }, {
      onDone: (res) => {
        if (res?.ok) {
          if (res.celebrate) triggerTempAnim('done', 1400)
        } else {
          if (prevPending.length > 0 && pendingAttachments.length === 0) {
            pendingAttachments = prevPending
            syncKeepOpen()
            renderAttachmentTray()
          }
          if (res?.message) {
            const isWinClosed = res.code === 'window_closed' || res.message === 'window_closed'
            showToast(isWinClosed ? L().windowClosed : res.message, {
              durationMs: 4200,
              ...(isWinClosed ? { actionLabel: L().openMain, onAction: () => sendAction({ type: 'openMain' }) } : {}),
            })
          }
        }
      },
    })
  }

  /* =====================================================================
   * Adaptive Frame-Rate-Independent Q-Cat Choreography Loop
   * (Full 60fps during active interaction; throttled 15–30fps in calm idle/sleep
   * and paused when hidden to avoid unnecessary transparent-window compositing.)
   * ===================================================================== */
  let lastNow = performance.now()
  let lastDrawNow = 0
  let animStart = performance.now()
  let prevAnimId = ''
  let lastPointerMoveAt = 0
  let rafId = 0
  const attrCache = new Map()
  const setAttr = (id, name, val) => {
    const k = `${id}:${name}`
    if (attrCache.get(k) === val) return
    attrCache.set(k, val)
    const el = $(id)
    if (el) el.setAttribute(name, val)
  }

  function scheduleNextFrame() {
    if (document.hidden) {
      rafId = 0
      return
    }
    rafId = requestAnimationFrame(updateFrame)
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !rafId) {
      lastNow = performance.now()
      lastDrawNow = 0
      scheduleNextFrame()
    }
  })

  function minFrameIntervalMs(anim, now) {
    if (fixedPhase !== null) return 0
    if (isDragOver || (now - lastPointerMoveAt) < 1200) return 0
    if (anim === 'pet' || anim === 'play_orb' || anim === 'done' || anim === 'yawn') return 0
    if (anim === 'sleep') return 66 // ~15fps gentle breathing
    if (anim === 'idle' || anim === 'calm') return 50 // ~20fps idle breathing
    return 33 // ~30fps waiting / working / thinking
  }

  function updateFrame(now) {
    rafId = 0
    if (document.hidden) return

    const anim = effectiveAnim()
    const minInterval = minFrameIntervalMs(anim, now)
    if (minInterval > 0 && lastDrawNow > 0 && (now - lastDrawNow) < minInterval) {
      scheduleNextFrame()
      return
    }
    lastDrawNow = now

    const dt = Math.min(0.06, Math.max(0.004, (now - lastNow) / 1000))
    lastNow = now

    if (anim !== prevAnimId) {
      prevAnimId = anim
      animStart = now
      rig.nudgeCount = -1
    }

    const t = fixedPhase !== null ? fixedPhase : (now - animStart) / 1000
    const g = fixedPhase !== null ? fixedPhase : now / 1000
    const snapMode = fixedPhase !== null
    const sm = (a, b, lam) => (snapMode ? b : damp(a, b, lam, dt))

    const blinkPhase = g % 5.4
    const naturalBlink = blinkPhase > 5.22 ? Math.sin(((blinkPhase - 5.22) / 0.18) * Math.PI) : 0
    const twitchL = (g % 5.2) > 4.96 ? -11 * Math.sin(((g % 5.2) - 4.96) / 0.24 * Math.PI) : 0
    const twitchR = (g % 6.1) > 5.88 ? 10 * Math.sin(((g % 6.1) - 5.88) / 0.22 * Math.PI) : 0

    let tY = 0, tBodyRot = 0, tBodySx = 1, tBodySy = 1
    let tEarL = 0, tEarR = 0, tTailRot = 0, tTailSide = 1
    let tPawLX = -16, tPawLY = 1.5, tPawLRot = 0, tPawLSc = 1
    let tPawRX = 16, tPawRY = 1.5, tPawRRot = 0, tPawRSc = 1
    let tOrbX = 42, tOrbY = -16 + Math.sin(g * 2.1) * 3.2, tOrbSc = 1, orbOp = 1, orbHalo = 0
    let eyeMode = 'calm', blink = naturalBlink
    let mouthRx = 0, mouthRy = 0, mouthOp = 0, blushOp = 0
    let showThinking = false, showSleep = false, showSparkles = false
    let ovGX = null, ovGY = null

    if (anim === 'waiting') {
      const cycle = (t % 2.4) / 2.4
      tY = -4.2 + Math.sin(g * 2.0) * 1.0
      const nudging = cycle > 0.06 && cycle < 0.54
      tBodyRot = (nudging ? 6.4 : 3.0) + Math.sin(g * 2.2) * 1.1
      tEarL = -4 + Math.sin(g * 2.4) * 2
      tEarR = 6 + Math.sin(g * 2.4) * 2
      eyeMode = 'waiting'
      blink = naturalBlink * 0.8
      tTailSide = -1
      tTailRot = -6 + Math.sin(g * 2.8) * 10
      ovGX = nudging ? 0.65 : rig.targetGazeX * 0.55
      ovGY = nudging ? 0.15 : -0.15

      let imp = 0
      if (cycle < 0.22) {
        const p = Math.sin((cycle / 0.22) * Math.PI * 0.5)
        tPawRX = lerp(16, 25, p); tPawRY = lerp(1.5, -10.5, p); tPawRRot = lerp(0, -24, p)
      } else if (cycle < 0.44) {
        const p = Math.sin(((cycle - 0.22) / 0.22) * Math.PI)
        tPawRX = 25 + p * 8.0; tPawRY = -10.5 - p * 1.8; tPawRRot = -24 - p * 12
        imp = p
        const idx = Math.floor(t / 2.4)
        if (idx !== rig.nudgeCount && cycle > 0.28) {
          rig.nudgeCount = idx
          rig.orbVX = 3.2; rig.orbVY = -1.1
          rig.rippleT1 = 0.02; rig.rippleT2 = -0.22
        }
      } else if (cycle < 0.72) {
        const p = (cycle - 0.44) / 0.28
        const ease = 1 - Math.pow(1 - p, 2)
        tPawRX = lerp(25, 16, ease); tPawRY = lerp(-10.5, 1.5, ease); tPawRRot = lerp(-24, 0, ease)
      }
      tOrbX = 38; tOrbY = -12 + Math.sin(g * 2.6) * 1.6
      tOrbSc = 1.06 + imp * 0.12
      orbHalo = 0.13 + 0.10 * Math.sin(g * 3.0) + imp * 0.15
    } else if (anim === 'working') {
      tY = -3.4 + Math.sin(g * 7.2) * 0.8
      tBodyRot = Math.sin(g * 3.6) * 2.6
      tEarL = -3; tEarR = 3
      eyeMode = 'working'
      const beat = Math.sin(g * 13.5)
      tPawLY = 1.5 - Math.max(0, beat) * 4.2; tPawLRot = Math.max(0, beat) * -10
      tPawRY = 1.5 - Math.max(0, -beat) * 4.2; tPawRRot = Math.max(0, -beat) * 10
      tOrbX = 42 + Math.sin(g * 2.8) * 8.5; tOrbY = -22 + Math.sin(g * 5.6) * 5.0
      tTailRot = Math.sin(g * 3.8) * 5
    } else if (anim === 'thinking') {
      tY = -3.5; tBodyRot = -6.5 + Math.sin(g * 1.4) * 1.5
      tEarL = -5; tEarR = 3; eyeMode = 'thinking'
      tPawRX = 10.5; tPawRY = -8.5 + Math.sin(g * 2.4) * 1.0; tPawRRot = -36; tPawRSc = 0.94
      tOrbX = 44; tOrbY = -11 + Math.sin(g * 1.5) * 2.0; tOrbSc = 0.94
      tTailSide = -1; tTailRot = Math.sin(g * 1.1) * 5; showThinking = true
    } else if (anim === 'done') {
      const b = Math.abs(Math.sin(g * 5.4))
      tY = -4 - b * 7; tBodySx = 1 - b * 0.05; tBodySy = 1 + b * 0.07; tBodyRot = Math.sin(g * 5.4) * 4
      tEarL = -6; tEarR = 6; eyeMode = 'happy'; blink = 0; blushOp = 0.85
      tPawLX = -17.5; tPawLY = 1.5 - b * 5; tPawLRot = -12 * b
      tPawRX = 17.5; tPawRY = 1.5 - b * 5; tPawRRot = 12 * b
      tOrbX = 42; tOrbY = -22 - b * 6; tOrbSc = 1.10; orbHalo = 0.14
      tTailRot = Math.sin(g * 10.5) * 15; showSparkles = true
    } else if (anim === 'sleep') {
      const br = Math.sin(g * 1.3)
      tY = 6.2 + br * 1.1; tBodySy = 1 + br * 0.032; tBodySx = 1 - br * 0.015; tBodyRot = 2.2
      tEarL = -8; tEarR = 8; eyeMode = 'sleep'; blink = 1
      tPawLX = -8.5; tPawLY = 2.6; tPawLRot = 4; tPawLSc = 0.90
      tPawRX = 8.5; tPawRY = 2.6; tPawRRot = -4; tPawRSc = 0.90
      tOrbX = 42; tOrbY = -10 + br * 1.0; tOrbSc = 0.88; orbOp = 0.62
      tTailSide = -1; tTailRot = -16 + br * 2.5; showSleep = true
    } else if (anim === 'yawn') {
      const c = (t % 3.6) / 3.6
      const open = c > 0.10 && c < 0.72 ? Math.sin(((c - 0.10) / 0.62) * Math.PI) : 0
      tY = -1.5 - open * 5; tBodySy = 1 + open * 0.09; tBodySx = 1 - open * 0.04; tBodyRot = -open * 7.5
      tEarL = -open * 22; tEarR = open * 22; eyeMode = open > 0.2 ? 'yawn' : 'calm'; blink = open > 0.2 ? 0 : naturalBlink
      mouthRx = open * 3.6; mouthRy = open * 4.5; mouthOp = open > 0.08 ? 0.94 : 0
      tPawLX = -16 - open * 7.5; tPawLY = 1.5 + open * 1.2; tPawLRot = -open * 10
      tPawRX = 16 + open * 7.5; tPawRY = 1.5 + open * 1.2; tPawRRot = open * 10
      tTailRot = -open * 12
    } else if (anim === 'groom') {
      const w = g * 4.4
      tY = -2; tBodyRot = 9.5 + Math.sin(w) * 2.6; tEarL = -5; tEarR = 7; eyeMode = 'sleep'; blink = 1
      tPawLX = -11.5 + Math.cos(w) * 4.8; tPawLY = -12.5 + Math.sin(w) * 4.2; tPawLRot = 28 + Math.cos(w) * 14; tPawLSc = 0.94
      tTailRot = Math.sin(g * 1.8) * 7
    } else if (anim === 'play_orb') {
      const p = g * 3.1
      const ox = Math.sin(p) * 27
      tOrbX = ox; tOrbY = -20 - Math.abs(Math.cos(p * 1.5)) * 18; tOrbSc = 1.04
      tY = -5; tBodyRot = ox * 0.30; tEarL = -5; tEarR = 5; eyeMode = 'happy'; blink = 0
      ovGX = Math.max(-1, Math.min(1, ox / 27)); ovGY = -0.55
      if (ox < 0) { const h = Math.max(0, -ox / 27); tPawLX = -16 + ox * 0.25; tPawLY = 1.5 - h * 16; tPawLRot = 24 * h }
      else { const h = Math.max(0, ox / 27); tPawRX = 16 + ox * 0.25; tPawRY = 1.5 - h * 16; tPawRRot = -24 * h }
      tTailRot = Math.sin(g * 8.5) * 14
    } else if (anim === 'pet') {
      tY = 2.0 + Math.sin(g * 26) * 0.45; tBodySx = 1.04; tBodySy = 0.95; tBodyRot = Math.sin(g * 3.5) * 3.2
      tEarL = -24; tEarR = 24; eyeMode = 'happy'; blink = 0; blushOp = 1; showSparkles = true
      tOrbX = 42; tOrbY = -18 + Math.sin(g * 4) * 2.5; tOrbSc = 1.06; tTailRot = Math.sin(g * 8) * 14
    } else if (anim === 'shy_hide') {
      const sc = (t % 2.8) / 2.8
      tY = (sc > 0.55 ? 9.5 : 23.5) + Math.sin(g * 1.8) * 0.8
      tEarL = -2 + twitchL; tEarR = 2 + twitchR
      tPawLX = -14.5; tPawLY = 2.0; tPawLSc = 0.92; tPawRX = 14.5; tPawRY = 2.0; tPawRSc = 0.92
      tOrbX = 41; tOrbY = -10; tOrbSc = 0.88; tTailRot = Math.sin(g * 2.8) * 8
    } else {
      const br = Math.sin(g * 1.45)
      tBodySy = 1 + (br * 0.5 + 0.5) * 0.028; tBodySx = 1 - (br * 0.5 + 0.5) * 0.012
      tY = -(br * 0.5 + 0.5) * 1.2; tEarL = twitchL; tEarR = twitchR; tTailRot = Math.sin(g * 1.55) * 7
    }

    rig.y = sm(rig.y, tY, 11); rig.bodyRot = sm(rig.bodyRot, tBodyRot, 11)
    rig.bodySx = sm(rig.bodySx, tBodySx, 12); rig.bodySy = sm(rig.bodySy, tBodySy, 12)
    rig.earLRot = sm(rig.earLRot, tEarL, 15); rig.earRRot = sm(rig.earRRot, tEarR, 15)
    rig.tailRot = sm(rig.tailRot, tTailRot, 13); rig.tailSide = tTailSide
    rig.pawLX = sm(rig.pawLX, tPawLX, 16); rig.pawLY = sm(rig.pawLY, tPawLY, 16); rig.pawLRot = sm(rig.pawLRot, tPawLRot, 16); rig.pawLSc = sm(rig.pawLSc, tPawLSc, 14)
    rig.pawRX = sm(rig.pawRX, tPawRX, 16); rig.pawRY = sm(rig.pawRY, tPawRY, 16); rig.pawRRot = sm(rig.pawRRot, tPawRRot, 16); rig.pawRSc = sm(rig.pawRSc, tPawRSc, 14)

    const step60 = Math.min(2.5, dt * 60)
    rig.svx = (rig.svx + (1 - rig.sx) * 0.18 * step60) * Math.pow(0.72, step60)
    rig.svy = (rig.svy + (1 - rig.sy) * 0.18 * step60) * Math.pow(0.72, step60)
    rig.sx += rig.svx * step60; rig.sy += rig.svy * step60

    if (snapMode) {
      rig.orbX = tOrbX + (anim === 'waiting' ? 4.5 : 0); rig.orbY = tOrbY; rig.orbSc = tOrbSc
      if (anim === 'waiting') { rig.rippleT1 = 0.36; rig.rippleT2 = 0.14 }
    } else {
      rig.orbVX = (rig.orbVX + (tOrbX - rig.orbX) * 0.14 * step60) * Math.pow(0.76, step60)
      rig.orbVY = (rig.orbVY + (tOrbY - rig.orbY) * 0.14 * step60) * Math.pow(0.76, step60)
      rig.orbX += rig.orbVX * step60; rig.orbY += rig.orbVY * step60
      rig.orbSc = damp(rig.orbSc, tOrbSc, 12, dt)
    }

    const gxT = ovGX !== null ? ovGX : rig.targetGazeX
    const gyT = ovGY !== null ? ovGY : rig.targetGazeY
    rig.gazeX = sm(rig.gazeX, gxT, 10); rig.gazeY = sm(rig.gazeY, gyT, 10)

    setAttr('cat-body-group', 'transform', `translate(0, ${rig.y.toFixed(2)}) rotate(${rig.bodyRot.toFixed(2)}) scale(${(rig.bodySx * rig.sx).toFixed(3)}, ${(rig.bodySy * rig.sy).toFixed(3)})`)
    setAttr('cat-tail-wrap', 'transform', `translate(${rig.tailSide * 31}, 2) scale(${rig.tailSide}, 1) rotate(${rig.tailRot.toFixed(2)})`)
    setAttr('ear-l', 'transform', `translate(-20, -26) rotate(${rig.earLRot.toFixed(2)})`)
    setAttr('ear-r', 'transform', `translate(20, -26) rotate(${rig.earRRot.toFixed(2)})`)
    setAttr('cat-face', 'transform', `translate(${(rig.gazeX * 2.2).toFixed(2)}, ${(rig.gazeY * 1.3).toFixed(2)})`)

    const eyeKey = `${eyeMode}:${blink > 0.72 ? 1 : 0}`
    if (eyeKey !== lastEyeKey) { lastEyeKey = eyeKey; setClosedEyes(eyeMode, blink) }

    setAttr('cat-mouth', 'rx', mouthRx.toFixed(2))
    setAttr('cat-mouth', 'ry', mouthRy.toFixed(2))
    setAttr('cat-mouth', 'opacity', mouthOp.toFixed(2))
    setAttr('cat-blush', 'opacity', blushOp.toFixed(2))

    setAttr('paw-l', 'transform', `translate(${rig.pawLX.toFixed(2)}, ${rig.pawLY.toFixed(2)}) rotate(${rig.pawLRot.toFixed(2)}) scale(${rig.pawLSc.toFixed(2)})`)
    setAttr('paw-r', 'transform', `translate(${rig.pawRX.toFixed(2)}, ${rig.pawRY.toFixed(2)}) rotate(${rig.pawRRot.toFixed(2)}) scale(${rig.pawRSc.toFixed(2)})`)

    setAttr('spirit-orb', 'transform', `translate(${rig.orbX.toFixed(2)}, ${rig.orbY.toFixed(2)}) scale(${rig.orbSc.toFixed(3)})`)
    setAttr('spirit-orb', 'opacity', orbOp.toFixed(2))
    setAttr('orb-halo', 'opacity', orbHalo.toFixed(2))
    const oh = $('orb-hitbox')
    const ohLeft = `${(rig.orbX - 12).toFixed(1)}px`
    const ohTop = `${(rig.orbY - 12).toFixed(1)}px`
    if (oh.style.left !== ohLeft) oh.style.left = ohLeft
    if (oh.style.top !== ohTop) oh.style.top = ohTop

    if (!snapMode) {
      if (rig.rippleT1 < 1.0) rig.rippleT1 += dt * 0.95
      if (rig.rippleT2 < 1.0) rig.rippleT2 += dt * 0.95
    }
    const updRip = (id, p) => {
      if (p <= 0 || p >= 1) { setAttr(id, 'opacity', '0'); return }
      setAttr(id, 'cx', rig.orbX.toFixed(1))
      setAttr(id, 'cy', rig.orbY.toFixed(1))
      setAttr(id, 'r', (5.5 + p * 15).toFixed(1))
      setAttr(id, 'opacity', ((1 - p) * 0.72).toFixed(2))
    }
    updRip('rip-1', rig.rippleT1); updRip('rip-2', rig.rippleT2)

    setAttr('fx-thinking', 'opacity', showThinking ? '1' : '0')
    if (showThinking) {
      const ph = (g * 1.4) % 1
      setAttr('th-1', 'opacity', (0.28 + 0.72 * Math.max(0, Math.sin(ph * Math.PI * 2))).toFixed(2))
      setAttr('th-2', 'opacity', (0.28 + 0.72 * Math.max(0, Math.sin((ph - 0.18) * Math.PI * 2))).toFixed(2))
      setAttr('th-3', 'opacity', (0.28 + 0.72 * Math.max(0, Math.sin((ph - 0.36) * Math.PI * 2))).toFixed(2))
    }

    setAttr('fx-sleep', 'opacity', showSleep ? '1' : '0')
    if (showSleep) {
      const za = (id, bx, by, off) => {
        const p = (g * 0.42 + off) % 1
        setAttr(id, 'x', (bx + p * 10).toFixed(1))
        setAttr(id, 'y', (by - p * 18).toFixed(1))
        setAttr(id, 'opacity', (Math.sin(p * Math.PI) * 0.78).toFixed(2))
      }
      za('sl-1', 21, -22, 0); za('sl-2', 29, -28, 0.33); za('sl-3', 36, -34, 0.66)
    }

    setAttr('fx-sparkles', 'opacity', showSparkles ? '1' : '0')
    if (showSparkles) {
      const sa = (id, bx, by, dx, dy, off) => {
        const p = (g * 0.85 + off) % 1
        setAttr(id, 'transform', `translate(${(bx + dx * p).toFixed(1)}, ${(by + dy * p).toFixed(1)}) scale(${(0.5 + Math.sin(p * Math.PI) * 0.6).toFixed(2)})`)
        setAttr(id, 'opacity', (Math.sin(p * Math.PI) * 0.92).toFixed(2))
      }
      sa('sp-1', -18, -44, -10, -14, 0); sa('sp-2', 19, -43, 11, -15, 0.33); sa('sp-3', 1, -49, 2, -16, 0.65)
    }

    scheduleNextFrame()
  }

  /* =====================================================================
   * Drag-and-Drop (Works in Idle, Alert, AND Panel!), Gaze & Interactions
   * ===================================================================== */
  window.addEventListener('mousemove', (e) => {
    lastPointerMoveAt = performance.now()
    const dx = (e.clientX - winState.localX) / 80
    const dy = (e.clientY - winState.localY) / 80
    rig.targetGazeX = Math.max(-1, Math.min(1, dx))
    rig.targetGazeY = Math.max(-1, Math.min(1, dy))
  })

  window.addEventListener('mouseleave', () => {
    rig.targetGazeX = 0; rig.targetGazeY = 0
  })

  function hasFilePayload(dt) {
    if (!dt) return false
    if (dt.files && dt.files.length > 0) return true
    if (dt.items && dt.items.length > 0) {
      for (let i = 0; i < dt.items.length; i++) {
        if (dt.items[i] && dt.items[i].kind === 'file') return true
      }
    }
    if (dt.types) {
      const types = Array.from(dt.types)
      if (
        types.includes('Files') ||
        types.includes('application/x-moz-file') ||
        types.includes('NSFilenamesPboardType') ||
        types.includes('public.file-url') ||
        types.includes('text/uri-list') ||
        types.some((t) => typeof t === 'string' && t.startsWith('image/'))
      ) {
        return true
      }
    }
    return false
  }

  function setDragOverState(active) {
    clearTimeout(dragHoverWatchdog)
    if (active) {
      dragHoverWatchdog = setTimeout(() => {
        if (isDragOver) {
          isDragOver = false
          updateDragVisuals()
        }
      }, 650)
    }
    if (isDragOver === active) return
    isDragOver = active
    if (active) bridge?.setInteractive(true)
    updateDragVisuals()
  }

  window.addEventListener('dragenter', (e) => {
    if (!hasFilePayload(e.dataTransfer)) return
    e.preventDefault()
    e.stopPropagation()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    setDragOverState(true)
  }, true)

  window.addEventListener('dragover', (e) => {
    if (!hasFilePayload(e.dataTransfer)) return
    e.preventDefault()
    e.stopPropagation()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    setDragOverState(true)
  }, true)

  window.addEventListener('dragleave', (e) => {
    if (e.relatedTarget === null || e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight) {
      setDragOverState(false)
    }
  }, true)

  window.addEventListener('dragend', () => {
    setDragOverState(false)
  }, true)

  window.addEventListener('drop', (e) => {
    const looksLikeFile = hasFilePayload(e.dataTransfer)
    const payload = extractDroppedPayloadSync(e.dataTransfer)
    if (!looksLikeFile && payload.files.length === 0 && payload.uriPaths.length === 0) return
    e.preventDefault()
    e.stopPropagation()
    setDragOverState(false)
    void handleDroppedPayload(payload)
  }, true)

  // Clicking empty transparent space inside the pet window outside the panel collapses the panel
  // (mirrors dsh-pet capture-phase outside-click dismissal, paired with OS window `blur` for clicks outside the window).
  document.addEventListener('mousedown', (e) => {
    if (winState.viewMode !== 'panel' || panelPinned || pendingAttachments.length > 0) return
    const target = e.target
    if (target && typeof target.closest === 'function') {
      if (target.closest('#pet-panel, #pet-hitbox, #orb-hitbox, #pet-alert')) return
    }
    collapsePanel()
  }, true)

  window.addEventListener('paste', (e) => {
    if (Date.now() - lastMainPasteAt < 250) return
    const dt = e.clipboardData
    if (!dt) return
    let files = dt.files && dt.files.length > 0 ? Array.from(dt.files) : []
    if (files.length === 0 && dt.items) {
      for (let i = 0; i < dt.items.length; i++) {
        if (dt.items[i].kind === 'file') {
          const f = dt.items[i].getAsFile()
          if (f) files.push(f)
        }
      }
    }
    if (files.length > 0) {
      e.preventDefault()
      readBrowserFilesFallback(files)
    }
  })

  // Cat drag & click — only invoke `bridge.dragStart` once movement crosses 4px so plain clicks on the cat
  // cleanly toggle the panel closed instead of collapsing on pointerdown and immediately reopening on pointerup.
  const hitbox = $('pet-hitbox')
  let dragOrigin = null
  let dragStarted = false
  let panelOpenOnPointerDown = false
  hitbox.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    isDragging = true
    dragMoved = false
    dragStarted = false
    panelOpenOnPointerDown = winState.viewMode === 'panel'
    dragOrigin = { x: e.screenX, y: e.screenY }
    try { hitbox.setPointerCapture(e.pointerId) } catch { /* ignore */ }
  })

  hitbox.addEventListener('pointermove', (e) => {
    if (!isDragging || !dragOrigin) return
    if (!dragMoved && Math.hypot(e.screenX - dragOrigin.x, e.screenY - dragOrigin.y) > 4) {
      dragMoved = true
      if (!dragStarted) {
        dragStarted = true
        bridge?.dragStart(dragOrigin.x, dragOrigin.y)
      }
    }
    if (dragMoved) bridge?.dragMove(e.screenX, e.screenY)
  })

  const finishDrag = (e) => {
    if (!isDragging) return
    const wasDragging = dragMoved
    const didStartDrag = dragStarted
    const wasPanelOpen = panelOpenOnPointerDown
    isDragging = false
    dragMoved = false
    dragStarted = false
    panelOpenOnPointerDown = false
    dragOrigin = null
    if (didStartDrag) {
      bridge?.dragEnd(e.screenX, e.screenY)
    }
    if (wasDragging) {
      reconcileViewMode()
      return
    }
    clearTimeout(clickTimer)
    clickTimer = setTimeout(() => {
      if (wasPanelOpen || winState.viewMode === 'panel') {
        collapsePanel()
      } else {
        triggerTempAnim('pet', 1200)
        openPanel('chat', true)
      }
    }, 175)
  }
  hitbox.addEventListener('pointerup', finishDrag)
  hitbox.addEventListener('pointercancel', finishDrag)
  window.addEventListener('pointerup', finishDrag)
  window.addEventListener('pointercancel', finishDrag)
  hitbox.addEventListener('lostpointercapture', (e) => {
    if (isDragging && e.buttons === 0) finishDrag(e)
  })
  window.addEventListener('blur', () => {
    clearTimeout(clickTimer)
  })

  hitbox.addEventListener('dblclick', (e) => {
    e.stopPropagation()
    clearTimeout(clickTimer)
    collapsePanel()
    triggerTempAnim('shy_hide', 2600)
  })

  $('orb-hitbox').addEventListener('click', (e) => {
    e.stopPropagation()
    triggerTempAnim('play_orb', 2600)
  })

  $('idle-badge').addEventListener('click', (e) => {
    e.stopPropagation()
    openPanel('inbox', false)
  })

  // Persistent Alert Card interactions
  $('pet-alert').addEventListener('click', (e) => {
    if (e.target.closest('[data-al-prev]')) { alertCursor--; renderAlertCard(); return }
    if (e.target.closest('[data-al-next]')) { alertCursor++; renderAlertCard(); return }

    const snoozeBtn = e.target.closest('[data-al-snooze]')
    if (snoozeBtn) { snoozeAlert(snoozeBtn.dataset.alSnooze); return }

    const openTab = e.target.closest('[data-al-open-panel]')
    if (openTab) { openPanel(openTab.dataset.alOpenPanel || 'chat', true); return }

    const apprBtn = e.target.closest('[data-al-approve]')
    if (apprBtn) {
      const id = apprBtn.dataset.alApprove
      const item = snap.waiting.find((w) => w.id === id)
      if (!item) return
      const optKind = apprBtn.dataset.optKind
      const decision = ['allow_once', 'allow_always', 'deny'].includes(optKind) ? optKind : undefined
      dismissedAlerts.add(id)
      reconcileViewMode()
      sendAction({
        type: 'answerPending',
        id: item.id,
        source: item.source,
        sessionId: item.sessionId,
        requestId: item.requestId,
        ...(decision ? { decision } : {}),
        optionId: apprBtn.dataset.optId || '',
        optionLabel: apprBtn.dataset.optLabel || '',
        questionId: item.questionId || '',
      }, {
        onDone: (res) => { if (res?.ok) triggerTempAnim('done', 1800) },
      })
      return
    }

    const navEl = e.target.closest('[data-al-nav]')
    if (navEl) {
      const hash = navEl.dataset.alNav
      const id = navEl.dataset.alId
      if (id) dismissedAlerts.add(id)
      reconcileViewMode()
      if (hash) sendAction({ type: 'navigate', hash })
    }
  })

  // Scheme A Panel interactions
  $('pp-pin')?.addEventListener('click', (e) => {
    e.stopPropagation()
    panelPinned = !panelPinned
    syncKeepOpen()
    renderPanel()
  })
  $('pp-close').addEventListener('click', () => collapsePanel())
  $('pp-open-main').addEventListener('click', () => {
    const hash = activeTab === 'inbox' ? '#/inbox' : activeTab === 'schedule' ? '#/calendar' : activeTab === 'todos' ? '#/today' : chatDeepLink()
    sendAction({ type: 'navigate', hash })
  })
  $('pp-menu-btn').addEventListener('click', (e) => {
    e.stopPropagation()
    menuOpen = !menuOpen
    $('pp-menu').classList.toggle('is-hidden', !menuOpen)
  })
  $('pp-act-paste')?.addEventListener('click', async (e) => {
    e.stopPropagation()
    menuOpen = false
    $('pp-menu').classList.add('is-hidden')
    if (!bridge || typeof bridge.readClipboard !== 'function') return
    const res = await bridge.readClipboard()
    applyAttachmentBatchResult(res, { emptyToast: L().clipboardEmpty })
  })

  $('pet-panel').addEventListener('click', (e) => {
    if (menuOpen && !e.target.closest('#pp-menu') && !e.target.closest('#pp-menu-btn')) {
      menuOpen = false
      $('pp-menu').classList.add('is-hidden')
    }

    const toastAct = e.target.closest('[data-toast-act]')
    if (toastAct) {
      if (toastAct.dataset.toastAct === 'openScreenPermissions') {
        bridge?.openScreenPermissions?.()
      }
      return
    }

    const chatCopy = e.target.closest('[data-chat-copy]')
    if (chatCopy) {
      const row = chatCopy.closest('.chat-row')
      const bubble = row?.querySelector('.chat-bubble')
      const clone = bubble ? bubble.cloneNode(true) : null
      if (clone) clone.querySelectorAll('.chat-atts, .stream-dots').forEach((el) => el.remove())
      const text = clone ? (clone.textContent || '').trim() : ''
      if (text) {
        if (bridge?.copyText) bridge.copyText(text)
        else navigator.clipboard?.writeText?.(text).catch(() => {})
        chatCopy.classList.add('is-copied')
        chatCopy.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5.4 12.6 4.2 4.2 9-9.2"/></svg>'
        clearTimeout(chatCopy._copyTimer)
        chatCopy._copyTimer = setTimeout(() => {
          chatCopy.classList.remove('is-copied')
          chatCopy.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8.6" y="8.6" width="11" height="11" rx="2.4"/><path d="M15.4 8.6V6.8a2.4 2.4 0 0 0-2.4-2.4H6.8a2.4 2.4 0 0 0-2.4 2.4V13a2.4 2.4 0 0 0 2.4 2.4h1.8"/></svg>'
        }, 1500)
      }
      return
    }

    const mdCopy = e.target.closest('[data-md-copy]')
    if (mdCopy) {
      const codeEl = mdCopy.closest('.md-code-block')?.querySelector('code')
      const text = codeEl ? codeEl.textContent || '' : ''
      if (text) {
        if (bridge?.copyText) bridge.copyText(text)
        else navigator.clipboard?.writeText?.(text).catch(() => {})
        mdCopy.textContent = L().copiedCode
        setTimeout(() => { mdCopy.textContent = L().copyCode }, 1500)
      }
      return
    }

    const extLink = e.target.closest('[data-ext-url]')
    if (extLink) {
      e.preventDefault()
      const url = extLink.dataset.extUrl
      if (url) sendAction({ type: 'openExternal', url })
      return
    }

    const tabBtn = e.target.closest('[data-tab]')
    if (tabBtn) {
      activeTab = tabBtn.dataset.tab
      if (activeTab === 'chat') forceChatScrollBottom = true
      renderPanel()
      return
    }

    const toggleTodo = e.target.closest('[data-toggle-todo]')
    if (toggleTodo) {
      const id = toggleTodo.dataset.toggleTodo
      optimisticDoneTodos.add(id)
      renderPanel()
      sendAction({ type: 'toggleTodo', id }, {
        onDone: (res) => {
          if (res?.ok) {
            triggerTempAnim('done', 1400)
            showToast(L().sentDone)
          } else {
            optimisticDoneTodos.delete(id)
            renderPanel()
            const isWinClosed = res?.code === 'window_closed' || res?.message === 'window_closed'
            showToast(isWinClosed ? L().windowClosed : (res?.message || L().actionFail), {
              durationMs: 4200,
              ...(isWinClosed ? { actionLabel: L().openMain, onAction: () => sendAction({ type: 'openMain' }) } : {}),
            })
          }
        },
      })
      return
    }

    const panelAppr = e.target.closest('[data-panel-approve]')
    if (panelAppr) {
      const item = snap.waiting[Number(panelAppr.dataset.panelApprove)]
      if (!item) return
      const optKind = panelAppr.dataset.optKind
      const decision = ['allow_once', 'allow_always', 'deny'].includes(optKind) ? optKind : undefined
      dismissedAlerts.add(item.id)
      renderPanel()
      sendAction({
        type: 'answerPending',
        id: item.id,
        source: item.source,
        sessionId: item.sessionId,
        requestId: item.requestId,
        ...(decision ? { decision } : {}),
        optionId: panelAppr.dataset.optId || '',
        optionLabel: panelAppr.dataset.optLabel || '',
        questionId: item.questionId || '',
      }, {
        onDone: (res) => {
          if (res?.ok) {
            triggerTempAnim('done', 1800)
            showToast(L().sentAnswer)
          } else {
            dismissedAlerts.delete(item.id)
            renderPanel()
            const isWinClosed = res?.code === 'window_closed' || res?.message === 'window_closed'
            showToast(isWinClosed ? L().windowClosed : (res?.message || L().actionFail), {
              durationMs: 4200,
              ...(isWinClosed ? { actionLabel: L().openMain, onAction: () => sendAction({ type: 'openMain' }) } : {}),
            })
          }
        },
      })
      return
    }

    const rmAtt = e.target.closest('[data-rm-att]')
    if (rmAtt) {
      pendingAttachments.splice(Number(rmAtt.dataset.rmAtt), 1)
      syncKeepOpen()
      renderAttachmentTray()
      return
    }

    const petAct = e.target.closest('[data-pet-act]')
    if (petAct) {
      menuOpen = false
      sendAction({ type: petAct.dataset.petAct })
      if (petAct.dataset.petAct === 'resetPosition') collapsePanel()
      return
    }

    const navEl = e.target.closest('[data-nav]')
    if (navEl) {
      if (navEl.dataset.dismissId) dismissedAlerts.add(navEl.dataset.dismissId)
      sendAction({ type: 'navigate', hash: navEl.dataset.nav })
    }
  })

  $('pet-panel').addEventListener('submit', (e) => {
    const todoForm = e.target.closest('[data-todo-form]')
    if (todoForm) {
      e.preventDefault()
      const inp = todoForm.querySelector('input[name="todo"]')
      const text = inp ? inp.value.trim() : ''
      if (!text) return
      inp.value = ''
      sendAction({ type: 'addTodo', text }, {
        onDone: (res) => {
          if (res?.ok) {
            triggerTempAnim('done', 1300)
            showToast(L().sentTodo)
          } else {
            if (inp && !inp.value) inp.value = text
            const isWinClosed = res?.code === 'window_closed' || res?.message === 'window_closed'
            showToast(isWinClosed ? L().windowClosed : (res?.message || L().actionFail), {
              durationMs: 4200,
              ...(isWinClosed ? { actionLabel: L().openMain, onAction: () => sendAction({ type: 'openMain' }) } : {}),
            })
          }
        },
      })
    }
  })

  $('pp-composer').addEventListener('submit', (e) => {
    e.preventDefault()
    sendChatToAnywhere($('pp-input').value)
  })

  $('pp-snip-btn').addEventListener('click', async () => {
    if (!bridge || typeof bridge.captureScreen !== 'function') return
    const res = await bridge.captureScreen()
    if (res?.ok && res.attachment) {
      addAttachments([res.attachment])
    } else if (!res?.canceled) {
      if (res?.code === 'E_PERMISSION') {
        showToast(L().snipPermErr, {
          durationMs: 5500,
          ...(IS_MAC ? { actionLabel: L().openSettings, actionId: 'openScreenPermissions' } : {}),
        })
      } else {
        showToast(L().snipFail)
      }
    }
  })

  $('pp-file-btn').addEventListener('click', async () => {
    if (!bridge || typeof bridge.pickFiles !== 'function') return
    const res = await bridge.pickFiles()
    if (!res?.canceled) {
      applyAttachmentBatchResult(res)
    }
  })

  function readPetSelectionText() {
    const active = document.activeElement
    if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
      try {
        const s = active.selectionStart
        const en = active.selectionEnd
        if (typeof s === 'number' && typeof en === 'number' && s !== en) {
          return active.value.slice(Math.min(s, en), Math.max(s, en))
        }
      } catch { /* ignore non-selectable input types */ }
    }
    const sel = window.getSelection ? window.getSelection() : null
    return sel && !sel.isCollapsed ? sel.toString() : ''
  }

  function copyPetSelection() {
    const text = readPetSelectionText()
    if (!text) return false
    if (bridge?.copyText) bridge.copyText(text)
    else navigator.clipboard?.writeText?.(text).catch(() => {})
    return true
  }

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && winState.viewMode === 'panel') {
      collapsePanel()
      return
    }
    if (!e.altKey && !e.shiftKey && !e.repeat) {
      const mod = IS_MAC ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey)
      if (mod && (String(e.key || '').toLowerCase() === 'c' || e.code === 'KeyC')) {
        if (copyPetSelection()) {
          e.preventDefault()
        }
      }
    }
  }, true)

  /* =====================================================================
   * Electron IPC Bridge & Standalone Headless Visual QA Support
   * ===================================================================== */
  if (bridge) {
    bridge.onState((next) => {
      if (!next || typeof next !== 'object') return
      const prevMode = winState.viewMode
      const prevSuppressed = Boolean(winState.alertsSuppressed)
      winState = { ...winState, ...next }
      if (!isDragging) {
        if (prevMode === 'panel' && winState.viewMode === 'idle') {
          menuOpen = false
          reconcileViewMode()
        } else if (prevSuppressed !== Boolean(winState.alertsSuppressed)) {
          reconcileViewMode()
        }
      }
      renderUI()
    })
    bridge.onSnapshot((next) => {
      if (!next || typeof next !== 'object') return
      snap = { ...snap, ...next }
      const openIds = new Set(snap.todos.map((td) => td.id))
      for (const id of [...optimisticDoneTodos]) {
        if (!openIds.has(id)) optimisticDoneTodos.delete(id)
      }
      reconcileViewMode()
      renderUI()
    })
    bridge.onResult((res) => {
      if (!res || typeof res !== 'object') return
      if (res.reqId && pendingReqCallbacks.has(res.reqId)) {
        const cb = pendingReqCallbacks.get(res.reqId)
        pendingReqCallbacks.delete(res.reqId)
        try { cb(res) } catch { /* ignore */ }
      } else if (res.celebrate) {
        triggerTempAnim('done', 1600)
      }
    })
    bridge.onClipboardFiles?.((res) => {
      lastMainPasteAt = Date.now()
      applyAttachmentBatchResult(res)
    })
    bridge.onCopySelection?.(() => {
      copyPetSelection()
    })
    bridge.ready()
  } else {
    // Standalone headless Chrome QA mode
    const qp = new URLSearchParams(window.location.search)
    const mode = qp.get('mode') || 'idle'
    const theme = qp.get('theme') === 'dark' ? 'dark' : 'light'
    const dock = ['bottom', 'left', 'right', 'free'].includes(qp.get('dock')) ? qp.get('dock') : 'bottom'
    const tab = ['chat', 'inbox', 'todos', 'schedule'].includes(qp.get('tab')) ? qp.get('tab') : 'chat'
    const wantAtt = qp.get('att') === '1'
    const wantDrop = qp.get('drop') === '1'
    if (qp.get('phase') !== null) fixedPhase = parseFloat(qp.get('phase'))

    const W = window.innerWidth || 500
    const H = window.innerHeight || 560
    const viewMode = mode === 'panel' ? 'panel' : mode === 'alert' ? 'alert' : 'idle'

    winState = {
      ...winState,
      dock,
      viewMode,
      panelOpen: viewMode === 'panel',
      panelSide: dock === 'left' ? 'right' : dock === 'right' ? 'left' : 'above',
      localX: dock === 'left' ? 14 : dock === 'right' ? W - 14 : Math.round(W / 2),
      localY: dock === 'left' || dock === 'right' ? Math.round(H * 0.56) : H - (dock === 'free' ? 46 : 16),
      winWidth: W,
      winHeight: H,
    }

    const demoWaiting = [{
      id: 'w1',
      kind: 'approval',
      source: 'demo',
      sessionId: 's1',
      requestId: 'req_build_1',
      title: '允许执行桌面端构建与单元测试',
      detail: 'npm --prefix platform/desktop test && npm --prefix platform/web run build',
      agentName: 'Claude',
      options: [
        { id: 'allow', label: '允许一次', kind: 'allow_once' },
        { id: 'always', label: '始终允许', kind: 'allow_always' },
        { id: 'deny', label: '拒绝', kind: 'deny' },
      ],
      questionId: '',
      questionText: '',
      allowFreeText: false,
    }]

    snap = {
      ...snap,
      theme,
      petMood: demoWaiting.length ? 'waiting' : 'idle',
      waitingCount: demoWaiting.length,
      waiting: demoWaiting,
      todos: [
        { id: 't1', text: '验收方案 A（4 页签 + 常驻审批卡 + 访达拖入）', due: '今天', overdue: false, project: '', docPath: 'inbox/tasks' },
        { id: 't2', text: '核对桌面端首次安装引导文案', due: '昨天', overdue: true, project: '', docPath: 'inbox/tasks' },
      ],
      events: [
        { id: 'e1', title: '桌宠方案 A 验收', start: '', end: '', timeLabel: '16:30–17:00', countdownLabel: '10 分钟后', minutesUntil: 10, ongoing: false, allDay: false, location: '' },
      ],
      chiefMessages: [
        { id: 'm1', role: 'user', text: '帮我看看这个 TS 报错怎么修？', at: 1, attachments: [{ name: 'screenshot-1630.png', kind: 'image' }] },
        { id: 'm2', role: 'agent', text: '这是 **`TodoItem.doc`** 联合类型导致的：\n\n- 先判断 `typeof td.doc === "string"`\n- 再安全读取 `td.doc?.path`\n\n```ts\nconst docPath = typeof td.doc === \'string\' ? td.doc : td.doc?.path ?? \'\'\n```\n\n要我直接改掉并跑一遍测试吗？', streaming: false, at: 2, attachments: [] },
      ],
    }

    activeTab = tab
    if (wantAtt) {
      pendingAttachments = [{
        id: 'a1',
        name: 'screenshot-1634.png',
        kind: 'image',
        mediaType: 'image/png',
        size: 148200,
        dataBase64: '',
        previewDataUrl: 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="56"><rect width="80" height="56" fill="#1c1e26"/><rect x="8" y="12" width="44" height="5" rx="2" fill="#f87171"/><rect x="8" y="23" width="60" height="4" rx="2" fill="#94a3b8"/><rect x="8" y="33" width="38" height="4" rx="2" fill="#93c5fd"/></svg>'),
        width: 340,
        height: 170,
      }]
    }
    if (wantDrop) isDragOver = true
    if (mode === 'idle' && qp.get('badge') !== '1') {
      snap.waiting = []
      snap.waitingCount = 0
      snap.petMood = 'idle'
    }
    renderUI()
  }

  scheduleNextFrame()
})()
