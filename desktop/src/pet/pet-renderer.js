'use strict';
/**
 * AnywhereAI Desktop Pet Renderer — Scheme B (Spotlight Floating Bubble Stream + Intent Chips)
 * + Compact Persistent Auto-Alert Card + 100% Original Q-Style Closed-Eye Edge-Peeking Guardian.
 *
 * Zero external dependencies, strict CSP compliant, 60/120fps frame-rate-independent rAF.
 */
;(function () {
  const bridge = window.aaPetWindow || null
  const $ = (id) => document.getElementById(id)
  const lerp = (a, b, t) => a + (b - a) * t
  const damp = (a, b, lam, dt) => lerp(a, b, 1 - Math.exp(-lam * dt))

  const MAX_ATTACHMENTS = 4
  const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024

  const TEXT = {
    zh: {
      chiefTitle: 'Anywhere 总管',
      chiefSub: '直连对话',
      openMain: '主窗 ↗',
      close: '收起',
      dropHint: '松手交给 Anywhere',
      alertKind: {
        approval: '待审批',
        question: '等你回复',
        message: '新消息',
        schedule: '日程提醒',
      },
      viewDetail: '详情 ↗',
      clickToInspect: '点击卡片打开 Anywhere 查看详细审批 ↗',
      clickToOpenChat: '点击卡片前往主窗查看完整对话 ↗',
      approve: '允许',
      allowOnce: '允许一次',
      deny: '拒绝',
      quickReply: '快捷回复',
      later: '稍后处理',
      openSchedule: '打开日程',
      tabs: { inbox: '审批', todos: '待办', schedule: '日程' },
      emptyInbox: '暂无待审批项，一切顺利',
      emptyTodos: '今日未完成待办已清空',
      emptySchedule: '今天暂无更多日程或提醒',
      addTodoPh: '添加一条待办，回车保存…',
      ongoing: '进行中',
      overdue: '已逾期',
      allDay: '全天',
      reminder: '提醒',
      resetPos: '回默认底边',
      hidePet: '隐藏桌宠',
      inputPh: '随时问 Anywhere…',
      welcomeMsg: '嗨，我是 Anywhere 总管。可以直接发消息、把文件或图片拖到我身上，或点 ✂ 框选截图问我。',
      thinking: '正在思考…',
      sentDone: '已勾选完成',
      sentTodo: '已加入待办',
      sentAnswer: '已提交处理',
      sentChat: '已发给 Anywhere',
      snoozed: '已稍后处理',
      fileTooLarge: '单个文件需小于 12 MB',
      snipPermErr: '请在「系统设置 › 隐私 › 屏幕录制」中允许 AnywhereAI 截图',
      snipFail: '截图失败，请重试',
      intentsImage: [
        { label: '🔍 解释报错', prompt: '请帮我解释这张截图/图片里的报错或问题，并给出修复建议', primary: true },
        { label: '📝 提取文字', prompt: '请提取这张图片里的全部文字和关键信息' },
        { label: '✨ 总结内容', prompt: '请帮我总结这张图片的核心内容和要点' },
      ],
      intentsFile: [
        { label: '✨ 总结要点', prompt: '请帮我通读这份文件并提炼核心要点', primary: true },
        { label: '✅ 提取待办', prompt: '请从这份文件中提取可执行待办清单' },
        { label: '💬 帮我分析', prompt: '请帮我分析这份文件的内容并指出关键风险或建议' },
      ],
    },
    en: {
      chiefTitle: 'Anywhere',
      chiefSub: 'Super Agent',
      openMain: 'Open ↗',
      close: 'Close',
      dropHint: 'Drop to send to Anywhere',
      alertKind: {
        approval: 'Approval',
        question: 'Needs Reply',
        message: 'New Message',
        schedule: 'Reminder',
      },
      viewDetail: 'Details ↗',
      clickToInspect: 'Click card to inspect full approval in AnywhereAI ↗',
      clickToOpenChat: 'Click card to open full thread in AnywhereAI ↗',
      approve: 'Allow',
      allowOnce: 'Allow once',
      deny: 'Deny',
      quickReply: 'Quick Reply',
      later: 'Later',
      openSchedule: 'Open Calendar',
      tabs: { inbox: 'Approvals', todos: 'Todos', schedule: 'Schedule' },
      emptyInbox: 'Nothing waiting on you right now',
      emptyTodos: 'No open todos — all caught up',
      emptySchedule: 'No more events or reminders today',
      addTodoPh: 'Add a todo and press Enter…',
      ongoing: 'Now',
      overdue: 'Overdue',
      allDay: 'All day',
      reminder: 'Reminder',
      resetPos: 'Reset dock',
      hidePet: 'Hide pet',
      inputPh: 'Ask Anywhere…',
      welcomeMsg: 'Hi, I am Anywhere. Ask me directly, drop files/images onto me, or click ✂ to capture a region.',
      thinking: 'Thinking…',
      sentDone: 'Marked done',
      sentTodo: 'Todo added',
      sentAnswer: 'Response submitted',
      sentChat: 'Sent to Anywhere',
      snoozed: 'Snoozed for later',
      fileTooLarge: 'Each file must be under 12 MB',
      snipPermErr: 'Grant Screen Recording permission in System Settings to capture',
      snipFail: 'Screen capture failed',
      intentsImage: [
        { label: '🔍 Explain Error', prompt: 'Explain the error or issue shown in this screenshot and suggest a fix', primary: true },
        { label: '📝 Extract Text', prompt: 'Extract all text and key details from this image' },
        { label: '✨ Summarize', prompt: 'Summarize the key content shown in this image' },
      ],
      intentsFile: [
        { label: '✨ Summarize', prompt: 'Read this file and summarize the key takeaways', primary: true },
        { label: '✅ Action Items', prompt: 'Extract actionable todos from this file' },
        { label: '💬 Analyze', prompt: 'Analyze this file and highlight key risks or next steps' },
      ],
    },
  }

  let winState = {
    enabled: true,
    dock: 'bottom',
    scale: 'md',
    scaleFactor: 1.0,
    autoSleep: true,
    showProactivePill: true,
    viewMode: 'idle', // 'idle' | 'alert' | 'spotlight'
    panelOpen: false,
    panelSide: 'above',
    localX: 80,
    localY: 96,
    winWidth: 160,
    winHeight: 108,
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
    incomingMessages: [],
  }

  let toolsOpen = false
  let activeToolTab = 'inbox' // 'inbox' | 'todos' | 'schedule'
  let alertCursor = 0
  let pendingAttachments = [] // [{ id, name, kind, mediaType, size, dataBase64, previewDataUrl, width?, height? }]
  let isDragging = false
  let dragMoved = false
  let dragFileDepth = 0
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
    for (const m of snap.incomingMessages) {
      if (m.id && !dismissedAlerts.has(m.id)) {
        out.push({
          id: m.id,
          kind: 'message',
          msg: m,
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

  function effectiveAnim() {
    if (dragFileDepth > 0) return 'done'
    if (tempAnim && performance.now() < tempAnimUntil) return tempAnim
    tempAnim = null
    if (getActiveAlerts().length > 0 || snap.waitingCount > 0) return 'waiting'
    if (snap.petMood === 'sleep' && winState.autoSleep) return 'sleep'
    if (snap.petMood === 'working' || snap.petMood === 'thinking' || snap.petMood === 'done') return snap.petMood
    return 'idle'
  }

  // Occasional subtle life Easter eggs during calm idle
  setInterval(() => {
    if (winState.viewMode !== 'idle' || isDragging || tempAnim) return
    if (effectiveAnim() !== 'idle') return
    const r = Math.random()
    if (r < 0.24) triggerTempAnim('yawn', 3400)
    else if (r < 0.44) triggerTempAnim('groom', 2800)
  }, 24000)

  function showToast(msg) {
    const el = $('sp-toast')
    if (!el) return
    el.textContent = msg
    el.classList.remove('is-hidden')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => el.classList.add('is-hidden'), 2200)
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

  function chatDeepLink(sessionId) {
    if (sessionId) return `#/chat/${encodeURIComponent(sessionId)}`
    if (snap.chiefSessionId) return `#/chat/${encodeURIComponent(snap.chiefSessionId)}`
    return '#/chat/chief'
  }

  /* =====================================================================
   * View Mode Transitions (`idle` <-> `alert` <-> `spotlight`)
   * ===================================================================== */
  function setMode(nextMode, focus = false) {
    winState.viewMode = nextMode
    winState.panelOpen = nextMode === 'spotlight'
    if (nextMode === 'spotlight') {
      // Mark currently visible incoming messages as seen so closing Spotlight won't re-pop them.
      for (const m of snap.incomingMessages) {
        if (m.id) dismissedAlerts.add(m.id)
      }
    }
    bridge?.setViewMode(nextMode, focus)
    renderUI()
    if (nextMode === 'spotlight' && focus) {
      setTimeout(() => $('sp-input')?.focus(), 70)
    }
  }

  function reconcileViewMode() {
    if (isDragging) return
    if (winState.viewMode === 'spotlight') {
      for (const m of snap.incomingMessages) {
        if (m.id) dismissedAlerts.add(m.id)
      }
      return
    }
    const alerts = getActiveAlerts()
    if (winState.showProactivePill !== false && alerts.length > 0) {
      if (winState.viewMode !== 'alert') {
        setMode('alert', false)
      }
    } else if (winState.viewMode === 'alert') {
      setMode('idle', false)
    }
  }

  function openSpotlight({ openTools = false, toolTab = null, focusInput = true } = {}) {
    if (openTools) {
      toolsOpen = true
      if (toolTab) activeToolTab = toolTab
    }
    setMode('spotlight', focusInput)
  }

  function collapseSpotlight() {
    toolsOpen = false
    const alerts = getActiveAlerts()
    if (winState.showProactivePill !== false && alerts.length > 0) {
      setMode('alert', false)
    } else {
      setMode('idle', false)
    }
  }

  function snoozeAlert(alertId) {
    if (alertId) dismissedAlerts.add(alertId)
    alertCursor = 0
    const remaining = getActiveAlerts()
    if (remaining.length > 0 && winState.showProactivePill !== false) {
      renderUI()
    } else {
      setMode('idle', false)
    }
  }

  /* =====================================================================
   * Theme & 100% Closed-Eye Q-Cat Expressions (NEVER open eyeballs!)
   * ===================================================================== */
  let lastEyeKey = ''

  function applyThemeColors() {
    const dark = snap.theme === 'dark'
    document.body.dataset.theme = dark ? 'dark' : 'light'
    document.body.dataset.dock = winState.dock
    document.body.dataset.mode = winState.viewMode
    document.documentElement.style.setProperty('--pet-accent', snap.accent || '#d97757')

    const ink = dark ? '#ece7dd' : '#1b1e26'
    const cut = dark ? '#14171e' : '#f3efe5'
    const dot = snap.accent || '#d97757'
    const dotHi = snap.accentHi || '#f2a88c'

    ;['cat-dome', 'ear-l-path', 'ear-r-path', 'cat-tail-shape', 'paw-l-shape', 'paw-r-shape'].forEach((id) => {
      $(id)?.setAttribute('fill', ink)
    })
    $('paw-l-shape')?.setAttribute('stroke', cut)
    $('paw-r-shape')?.setAttribute('stroke', cut)

    $('orb-core')?.setAttribute('fill', dot)
    $('orb-hi')?.setAttribute('fill', dotHi)
    $('orb-halo')?.setAttribute('fill', dot)
    $('rip-1')?.setAttribute('stroke', dot)
    $('rip-2')?.setAttribute('stroke', dot)
    $('th-1')?.setAttribute('fill', ink)
    $('th-2')?.setAttribute('fill', ink)
    $('th-3')?.setAttribute('fill', dot)
    $('sl-1')?.setAttribute('fill', ink)
    $('sl-2')?.setAttribute('fill', dot)
    $('sl-3')?.setAttribute('fill', ink)
    $('sp-1')?.setAttribute('fill', dot)
    $('sp-2')?.setAttribute('fill', dotHi)
    $('sp-3')?.setAttribute('fill', dot)
    $('cat-mouth')?.setAttribute('fill', dot)
    $('cat-blush')?.querySelectorAll('ellipse').forEach((e) => e.setAttribute('fill', dot))
    $('ledge-accent').style.background = dot
    lastEyeKey = ''
  }

  function setClosedEyes(mode, blinkAmt) {
    const cut = snap.theme === 'dark' ? '#14171e' : '#f3efe5'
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
   * Pixel-Locked Layout Positioning for Cat, Mini-Ledge, Alert & Spotlight
   * ===================================================================== */
  function positionFloatingCard(el, cardW, gapFromCat) {
    const pad = 10
    const side = winState.panelSide
    el.style.top = ''
    el.style.bottom = ''
    el.style.left = ''
    el.style.right = ''
    el.style.transform = ''

    if (side === 'right') {
      const left = 64
      const clampedTop = Math.max(pad - winState.localY, Math.min(winState.winHeight - pad - 180 - winState.localY, -90))
      el.style.left = `${left}px`
      if (winState.viewMode === 'spotlight') {
        el.style.bottom = `${Math.min(0, winState.localY - winState.winHeight + pad)}px`
      } else {
        el.style.top = `${clampedTop}px`
      }
      return
    }
    if (side === 'left') {
      el.style.right = '64px'
      if (winState.viewMode === 'spotlight') {
        el.style.bottom = `${Math.min(0, winState.localY - winState.winHeight + pad)}px`
      } else {
        el.style.top = `${Math.max(pad - winState.localY, Math.min(winState.winHeight - pad - 180 - winState.localY, -90))}px`
      }
      return
    }

    // Bottom or Free: center horizontally around cat anchor, clamped cleanly within window bounds
    const desiredLeft = -Math.round(cardW / 2)
    const minLeft = pad - winState.localX
    const maxLeft = winState.winWidth - pad - cardW - winState.localX
    const clampedLeft = Math.max(minLeft, Math.min(maxLeft, desiredLeft))
    el.style.left = `${clampedLeft}px`

    if (side === 'below') {
      el.style.top = `${winState.dock === 'free' ? 32 : 20}px`
    } else {
      el.style.bottom = `${gapFromCat}px`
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

    // Slim mini-ledge only when floating in free space
    $('pet-ledge').classList.toggle('is-hidden', winState.dock !== 'free')

    // Subtle idle badge ONLY in idle mode when user has snoozed pending approvals/items
    const badge = $('idle-badge')
    const showBadge = winState.viewMode === 'idle' && snap.waiting.length > 0
    badge.classList.toggle('is-hidden', !showBadge)
    if (showBadge) {
      badge.textContent = String(Math.min(99, snap.waiting.length))
      if (winState.dock === 'left') {
        badge.style.left = '44px'; badge.style.top = '-34px'
      } else if (winState.dock === 'right') {
        badge.style.left = '-62px'; badge.style.top = '-34px'
      } else {
        badge.style.left = '34px'; badge.style.top = '-46px'
      }
    }

    // Drop halo
    $('pet-drop-halo').classList.toggle('is-hidden', dragFileDepth <= 0)
    $('pet-drop-hint').textContent = L().dropHint

    // Position Persistent Alert Card & Spotlight Stack
    positionFloatingCard($('pet-alert'), 300, 66)
    positionFloatingCard($('pet-spotlight'), 332, 68)
  }

  /* =====================================================================
   * Render Persistent Auto-Alert Card (`viewMode === 'alert'`)
   * ===================================================================== */
  function renderAlertCard() {
    const el = $('pet-alert')
    const alerts = getActiveAlerts()
    if (winState.viewMode !== 'alert' || alerts.length === 0) {
      el.classList.add('is-hidden')
      el.innerHTML = ''
      return
    }
    el.classList.remove('is-hidden')
    const idx = ((alertCursor % alerts.length) + alerts.length) % alerts.length
    alertCursor = idx
    const cur = alerts[idx]
    const t = L()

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
          : `<button type="button" class="btn-pill is-primary" data-al-open-chat="${esc(cur.id)}">${esc(t.quickReply)}</button>`

      el.innerHTML = `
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
          ${w.detail && w.detail !== w.title ? `<div class="al-detail is-mono">${esc(w.detail)}</div>` : ''}
          <div class="al-hint">${esc(t.clickToInspect)}</div>
        </button>
        <div class="al-actions">
          <div class="al-btn-group">${actionButtons}</div>
          <button type="button" class="btn-pill is-ghost" data-al-snooze="${esc(cur.id)}">${esc(t.later)}</button>
        </div>`
      return
    }

    if (cur.kind === 'message') {
      const m = cur.msg
      const hash = chatDeepLink(m.sessionId)
      el.innerHTML = `
        <div class="al-head">
          <div class="al-head-left">
            <span class="al-dot"></span>
            <span class="al-kind">${esc(t.alertKind.message)}</span>
            <span class="al-agent">${esc(m.agentName || snap.chiefLabel || 'Anywhere')}</span>
          </div>
          <div class="al-head-right">
            ${pagerHtml}
            <button type="button" class="al-open-link" data-al-nav="${esc(hash)}" data-al-id="${esc(cur.id)}">${esc(t.openMain)}</button>
          </div>
        </div>
        <button type="button" class="al-body" data-al-nav="${esc(hash)}" data-al-id="${esc(cur.id)}">
          <div class="al-detail" style="color:var(--pet-fg);-webkit-line-clamp:3">${esc(m.text)}</div>
          <div class="al-hint">${esc(t.clickToOpenChat)}</div>
        </button>
        <div class="al-actions">
          <div class="al-btn-group">
            <button type="button" class="btn-pill is-primary" data-al-open-chat="${esc(cur.id)}">${esc(t.quickReply)}</button>
          </div>
          <button type="button" class="btn-pill is-ghost" data-al-snooze="${esc(cur.id)}">${esc(t.later)}</button>
        </div>`
      return
    }

    // Schedule / Reminder alert
    const a = cur.alert
    el.innerHTML = `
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
   * Render Scheme B Spotlight Stack (`viewMode === 'spotlight'`)
   * ===================================================================== */
  function renderToolsDrawer() {
    const el = $('sp-tools')
    const btn = $('sp-tools-btn')
    const dot = $('sp-tools-dot')
    btn.classList.toggle('is-active', toolsOpen)
    dot.classList.toggle('is-hidden', snap.waiting.length === 0)

    if (!toolsOpen) {
      el.classList.add('is-hidden')
      el.innerHTML = ''
      return
    }
    el.classList.remove('is-hidden')
    const t = L()
    const openTodos = snap.todos.filter((td) => !optimisticDoneTodos.has(td.id))

    const tabsHtml = [
      ['inbox', t.tabs.inbox, snap.waiting.length],
      ['todos', t.tabs.todos, openTodos.length],
      ['schedule', t.tabs.schedule, snap.events.length + snap.reminders.length],
    ].map(([id, label, count]) => `
      <button type="button" class="sp-tab ${activeToolTab === id ? 'is-active' : ''}" data-tool-tab="${id}">
        <span>${esc(label)}</span>
        ${id === 'inbox' && count > 0 ? `<span class="sp-tab-badge">${count}</span>` : ''}
      </button>`).join('')

    let bodyHtml = ''
    if (activeToolTab === 'inbox') {
      if (snap.waiting.length === 0) {
        bodyHtml = `<div class="empty-note">${esc(t.emptyInbox)}</div>`
      } else {
        bodyHtml = snap.waiting.map((w, idx) => {
          const hash = approvalDeepLink(w)
          const isQ = w.kind === 'question'
          const allowOpt = !isQ
            ? (w.options.find((o) => o.kind === 'allow_once') || w.options.find((o) => o.kind === 'allow_always') || { id: 'approve', label: t.allowOnce, kind: 'allow_once' })
            : null
          const denyOpt = !isQ
            ? (w.options.find((o) => o.kind === 'deny') || { id: 'reject', label: t.deny, kind: 'deny' })
            : null
          const btns = !isQ
            ? `
              <button type="button" class="btn-pill is-primary" data-tool-approve="${idx}" data-opt-id="${esc(allowOpt.id)}" data-opt-kind="${esc(allowOpt.kind)}" data-opt-label="${esc(allowOpt.label)}">${esc(allowOpt.label || t.approve)}</button>
              <button type="button" class="btn-pill is-danger" data-tool-approve="${idx}" data-opt-id="${esc(denyOpt.id)}" data-opt-kind="deny" data-opt-label="${esc(denyOpt.label)}">${esc(denyOpt.label || t.deny)}</button>`
            : w.options.slice(0, 2).map((o, oi) =>
                `<button type="button" class="btn-pill ${oi === 0 ? 'is-primary' : 'is-secondary'}" data-tool-approve="${idx}" data-opt-id="${esc(o.id)}" data-opt-kind="${esc(o.kind)}" data-opt-label="${esc(o.label)}">${esc(o.label)}</button>`
              ).join('')

          return `
            <div class="tool-card">
              <button type="button" class="tool-card-hit" data-nav="${esc(hash)}" title="${esc(t.clickToInspect)}">
                <div class="tool-card-top">
                  <span class="tool-card-title">${esc(w.title || w.questionText)}</span>
                  <span class="al-open-link">${esc(t.viewDetail)}</span>
                </div>
                ${w.detail && w.detail !== w.title ? `<div class="tool-card-detail">${esc(w.detail)}</div>` : ''}
              </button>
              ${btns ? `<div class="tool-card-actions">${btns}</div>` : ''}
            </div>`
        }).join('')
      }
    } else if (activeToolTab === 'todos') {
      const listHtml = openTodos.length === 0
        ? `<div class="empty-note">${esc(t.emptyTodos)}</div>`
        : openTodos.slice(0, 6).map((td) => {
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
      bodyHtml = `
        ${listHtml}
        <form class="todo-quick-form" data-todo-form>
          <input type="text" name="todo" class="todo-quick-input" placeholder="${esc(t.addTodoPh)}" maxlength="200" />
          <button type="submit" class="btn-pill is-primary">+</button>
        </form>`
    } else {
      const items = [
        ...snap.events.slice(0, 5).map((ev) => `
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
        ...snap.reminders.slice(0, 3).map((r) => `
          <button type="button" class="sched-row" data-nav="#/calendar">
            <span class="sched-bar"></span>
            <div style="min-width:0;flex:1">
              <div class="sched-title">${esc(r.title)}</div>
              <div class="sched-time">
                <span>${esc(t.reminder)} · ${esc(r.timeLabel)}</span>
              </div>
            </div>
          </button>`),
      ]
      bodyHtml = items.length ? items.join('') : `<div class="empty-note">${esc(t.emptySchedule)}</div>`
    }

    el.innerHTML = `
      <div class="sp-tools-head">
        <div class="sp-tabs">${tabsHtml}</div>
        <button type="button" class="sp-mini-btn" data-close-tools>${esc(t.close)}</button>
      </div>
      <div class="sp-tools-body">${bodyHtml}</div>
      <div class="sp-tools-foot">
        <button type="button" class="sp-mini-btn" data-pet-act="resetPosition">${esc(t.resetPos)}</button>
        <button type="button" class="sp-mini-btn" data-pet-act="hidePet">${esc(t.hidePet)}</button>
      </div>`
  }

  function renderSpotlightBubbles() {
    const el = $('sp-bubbles')
    const t = L()
    const msgs = snap.chiefMessages.length > 0
      ? snap.chiefMessages.slice(-4)
      : [{ id: 'welcome', role: 'agent', text: t.welcomeMsg, streaming: false, at: 0, attachments: [] }]

    const listHtml = msgs.map((m) => {
      const isUser = m.role === 'user'
      const attsHtml = Array.isArray(m.attachments) && m.attachments.length > 0
        ? `<div class="sp-bubble-atts">${m.attachments.map((a) =>
            `<span class="sp-bubble-att">${a.kind === 'image' ? '🖼' : '📄'} ${esc(a.name)}</span>`
          ).join('')}</div>`
        : ''
      const bodyText = m.text ? esc(m.text) : (m.streaming ? esc(t.thinking) : '')
      const streamDots = m.streaming ? `<span class="sp-stream-dots"><i></i><i></i><i></i></span>` : ''
      return `
        <div class="sp-row ${isUser ? 'is-user' : 'is-agent'}">
          <div class="sp-bubble">${attsHtml}${bodyText}${streamDots}</div>
        </div>`
    }).join('')

    el.innerHTML = `
      <div class="sp-chat-bar">
        <div class="sp-chat-brand">
          <span class="al-dot"></span>
          <span>${esc(snap.chiefLabel || t.chiefTitle)}</span>
          <span class="sp-chat-sub">${esc(t.chiefSub)}</span>
        </div>
        <div class="sp-chat-bar-actions">
          <button type="button" class="sp-mini-btn" data-nav="${esc(chatDeepLink(snap.chiefSessionId))}">${esc(t.openMain)}</button>
          <button type="button" class="sp-mini-btn" data-sp-close title="${esc(t.close)}">✕</button>
        </div>
      </div>
      <div class="sp-bubble-list" id="sp-bubble-list">${listHtml}</div>`

    const scroll = $('sp-bubble-list')
    if (scroll) scroll.scrollTop = scroll.scrollHeight
  }

  function renderIntentCard() {
    const el = $('sp-intent')
    if (pendingAttachments.length === 0) {
      el.classList.add('is-hidden')
      el.innerHTML = ''
      return
    }
    el.classList.remove('is-hidden')
    const t = L()
    const hasImage = pendingAttachments.some((a) => a.kind === 'image')
    const chips = hasImage ? t.intentsImage : t.intentsFile

    const attsHtml = pendingAttachments.map((a, i) => {
      const thumb = a.kind === 'image' && a.previewDataUrl
        ? `<img class="sp-att-thumb" src="${a.previewDataUrl}" alt="" />`
        : `<span class="sp-att-icon">${a.kind === 'image' ? '🖼' : '📄'}</span>`
      const meta = [
        a.width && a.height ? `${a.width}×${a.height}` : '',
        fmtBytes(a.size),
      ].filter(Boolean).join(' · ')
      return `
        <div class="sp-att-item">
          ${thumb}
          <div class="sp-att-meta">
            <div class="sp-att-name">${esc(a.name)}</div>
            ${meta ? `<div class="sp-att-size">${esc(meta)}</div>` : ''}
          </div>
          <button type="button" class="sp-att-rm" data-rm-att="${i}" aria-label="Remove">✕</button>
        </div>`
    }).join('')

    const chipsHtml = chips.map((c, idx) =>
      `<button type="button" class="sp-chip ${c.primary ? 'is-primary' : ''}" data-intent-idx="${idx}">${esc(c.label)}</button>`
    ).join('')

    el.innerHTML = `
      <div class="sp-att-list">${attsHtml}</div>
      <div class="sp-chips">${chipsHtml}</div>`
  }

  function renderSpotlight() {
    const sp = $('pet-spotlight')
    if (winState.viewMode !== 'spotlight') {
      sp.classList.add('is-hidden')
      return
    }
    sp.classList.remove('is-hidden')
    $('sp-input').placeholder = L().inputPh
    renderToolsDrawer()
    renderSpotlightBubbles()
    renderIntentCard()
  }

  function renderUI() {
    applyThemeColors()
    layoutAll()
    renderAlertCard()
    renderSpotlight()
  }

  /* =====================================================================
   * Attachments & Direct Anywhere Super-Agent Chat
   * ===================================================================== */
  function addAttachments(items) {
    if (!items || !items.length) return
    const next = [...pendingAttachments]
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
    }
    pendingAttachments = next
    triggerTempAnim('done', 1000)
    openSpotlight({ focusInput: true })
  }

  function readBrowserFiles(fileList) {
    const files = Array.from(fileList || []).slice(0, MAX_ATTACHMENTS)
    if (!files.length) return
    const loaded = []
    let remaining = files.length
    let skippedLarge = false

    const finishOne = () => {
      remaining--
      if (remaining === 0) {
        if (skippedLarge) showToast(L().fileTooLarge)
        if (loaded.length) addAttachments(loaded)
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
          const mediaType = f.type || (/\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name) ? 'image/png' : 'application/octet-stream')
          const kind = mediaType.startsWith('image/') ? 'image' : 'file'
          loaded.push({
            name: f.name || (kind === 'image' ? `pasted-${Date.now()}.png` : 'file'),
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

  function sendChatToAnywhere(text) {
    const clean = (text || '').trim()
    const atts = pendingAttachments.map((a) => ({
      name: a.name,
      kind: a.kind,
      mediaType: a.mediaType,
      size: a.size,
      dataBase64: a.dataBase64,
    }))
    if (!clean && atts.length === 0) return
    pendingAttachments = []
    $('sp-input').value = ''
    renderIntentCard()
    triggerTempAnim('working', 1400)

    if (!bridge) {
      // Local QA / browser preview fallback
      const now = Date.now()
      snap.chiefMessages = [
        ...snap.chiefMessages.slice(-6),
        { id: `u_${now}`, role: 'user', text: clean || atts[0].name, at: now, attachments: atts.map((a) => ({ name: a.name, kind: a.kind })) },
        { id: `a_${now}`, role: 'agent', text: L().sentChat, streaming: false, at: now + 1, attachments: [] },
      ]
      renderSpotlightBubbles()
      return
    }

    sendAction({ type: 'chatAnywhere', text: clean, attachments: atts }, {
      onDone: (res) => {
        if (res?.ok) {
          if (res.celebrate) triggerTempAnim('done', 1400)
        } else if (res?.message) {
          showToast(res.message)
        }
      },
    })
  }

  /* =====================================================================
   * 60/120fps Frame-Rate-Independent Q-Cat Choreography Loop
   * (100% Original Closed-Eye Version B Q-Cat Physics!)
   * ===================================================================== */
  let lastNow = performance.now()
  let animStart = performance.now()
  let prevAnimId = ''

  function updateFrame(now) {
    const dt = Math.min(0.05, Math.max(0.004, (now - lastNow) / 1000))
    lastNow = now

    const anim = effectiveAnim()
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

    const step60 = dt * 60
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

    $('cat-body-group').setAttribute('transform', `translate(0, ${rig.y.toFixed(2)}) rotate(${rig.bodyRot.toFixed(2)}) scale(${(rig.bodySx * rig.sx).toFixed(3)}, ${(rig.bodySy * rig.sy).toFixed(3)})`)
    $('cat-tail-wrap').setAttribute('transform', `translate(${rig.tailSide * 31}, 2) scale(${rig.tailSide}, 1) rotate(${rig.tailRot.toFixed(2)})`)
    $('ear-l').setAttribute('transform', `translate(-20, -26) rotate(${rig.earLRot.toFixed(2)})`)
    $('ear-r').setAttribute('transform', `translate(20, -26) rotate(${rig.earRRot.toFixed(2)})`)
    $('cat-face').setAttribute('transform', `translate(${(rig.gazeX * 2.2).toFixed(2)}, ${(rig.gazeY * 1.3).toFixed(2)})`)

    const eyeKey = `${eyeMode}:${blink > 0.72 ? 1 : 0}:${snap.theme}`
    if (eyeKey !== lastEyeKey) { lastEyeKey = eyeKey; setClosedEyes(eyeMode, blink) }

    $('cat-mouth').setAttribute('rx', mouthRx.toFixed(2))
    $('cat-mouth').setAttribute('ry', mouthRy.toFixed(2))
    $('cat-mouth').setAttribute('opacity', mouthOp.toFixed(2))
    $('cat-blush').setAttribute('opacity', blushOp.toFixed(2))

    $('paw-l').setAttribute('transform', `translate(${rig.pawLX.toFixed(2)}, ${rig.pawLY.toFixed(2)}) rotate(${rig.pawLRot.toFixed(2)}) scale(${rig.pawLSc.toFixed(2)})`)
    $('paw-r').setAttribute('transform', `translate(${rig.pawRX.toFixed(2)}, ${rig.pawRY.toFixed(2)}) rotate(${rig.pawRRot.toFixed(2)}) scale(${rig.pawRSc.toFixed(2)})`)

    $('spirit-orb').setAttribute('transform', `translate(${rig.orbX.toFixed(2)}, ${rig.orbY.toFixed(2)}) scale(${rig.orbSc.toFixed(3)})`)
    $('spirit-orb').setAttribute('opacity', orbOp.toFixed(2))
    $('orb-halo').setAttribute('opacity', orbHalo.toFixed(2))
    const oh = $('orb-hitbox')
    oh.style.left = `${(rig.orbX - 12).toFixed(1)}px`
    oh.style.top = `${(rig.orbY - 12).toFixed(1)}px`

    if (!snapMode) {
      if (rig.rippleT1 < 1.0) rig.rippleT1 += dt * 0.95
      if (rig.rippleT2 < 1.0) rig.rippleT2 += dt * 0.95
    }
    const updRip = (id, p) => {
      const el = $(id)
      if (p <= 0 || p >= 1) { el.setAttribute('opacity', '0'); return }
      el.setAttribute('cx', rig.orbX.toFixed(1))
      el.setAttribute('cy', rig.orbY.toFixed(1))
      el.setAttribute('r', (5.5 + p * 15).toFixed(1))
      el.setAttribute('opacity', ((1 - p) * 0.72).toFixed(2))
    }
    updRip('rip-1', rig.rippleT1); updRip('rip-2', rig.rippleT2)

    $('fx-thinking').setAttribute('opacity', showThinking ? '1' : '0')
    if (showThinking) {
      const ph = (g * 1.4) % 1
      $('th-1').setAttribute('opacity', (0.28 + 0.72 * Math.max(0, Math.sin(ph * Math.PI * 2))).toFixed(2))
      $('th-2').setAttribute('opacity', (0.28 + 0.72 * Math.max(0, Math.sin((ph - 0.18) * Math.PI * 2))).toFixed(2))
      $('th-3').setAttribute('opacity', (0.28 + 0.72 * Math.max(0, Math.sin((ph - 0.36) * Math.PI * 2))).toFixed(2))
    }

    $('fx-sleep').setAttribute('opacity', showSleep ? '1' : '0')
    if (showSleep) {
      const za = (id, bx, by, off) => {
        const p = (g * 0.42 + off) % 1
        const el = $(id)
        el.setAttribute('x', (bx + p * 10).toFixed(1))
        el.setAttribute('y', (by - p * 18).toFixed(1))
        el.setAttribute('opacity', (Math.sin(p * Math.PI) * 0.78).toFixed(2))
      }
      za('sl-1', 21, -22, 0); za('sl-2', 29, -28, 0.33); za('sl-3', 36, -34, 0.66)
    }

    $('fx-sparkles').setAttribute('opacity', showSparkles ? '1' : '0')
    if (showSparkles) {
      const sa = (id, bx, by, dx, dy, off) => {
        const p = (g * 0.85 + off) % 1
        const el = $(id)
        el.setAttribute('transform', `translate(${(bx + dx * p).toFixed(1)}, ${(by + dy * p).toFixed(1)}) scale(${(0.5 + Math.sin(p * Math.PI) * 0.6).toFixed(2)})`)
        el.setAttribute('opacity', (Math.sin(p * Math.PI) * 0.92).toFixed(2))
      }
      sa('sp-1', -18, -44, -10, -14, 0); sa('sp-2', 19, -43, 11, -15, 0.33); sa('sp-3', 1, -49, 2, -16, 0.65)
    }

    requestAnimationFrame(updateFrame)
  }

  /* =====================================================================
   * Dynamic Mouse Pass-Through, Cat Drag, File Drop & Interactions
   * ===================================================================== */
  let lastInteractiveSent = null
  function syncMousePassThrough(clientX, clientY) {
    if (!bridge) return
    if (winState.viewMode === 'spotlight' || isDragging || dragFileDepth > 0) {
      if (lastInteractiveSent !== true) { lastInteractiveSent = true; bridge.setInteractive(true) }
      return
    }
    const el = document.elementFromPoint(clientX, clientY)
    const hit = Boolean(el && el.closest && el.closest('.pet-interactive'))
    if (hit !== lastInteractiveSent) {
      lastInteractiveSent = hit
      bridge.setInteractive(hit)
    }
  }

  window.addEventListener('mousemove', (e) => {
    syncMousePassThrough(e.clientX, e.clientY)
    const dx = (e.clientX - winState.localX) / 80
    const dy = (e.clientY - winState.localY) / 80
    rig.targetGazeX = Math.max(-1, Math.min(1, dx))
    rig.targetGazeY = Math.max(-1, Math.min(1, dy))
  })

  window.addEventListener('mouseleave', () => {
    rig.targetGazeX = 0; rig.targetGazeY = 0
    if (!isDragging && winState.viewMode !== 'spotlight' && dragFileDepth === 0) {
      if (bridge && lastInteractiveSent !== false) { lastInteractiveSent = false; bridge.setInteractive(false) }
    }
  })

  // Native OS file / image drag-and-drop directly onto the Q-Cat or Spotlight!
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
    dragFileDepth++
    bridge?.setInteractive(true)
    layoutAll()
  })

  window.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  })

  window.addEventListener('dragleave', () => {
    if (dragFileDepth > 0) dragFileDepth--
    if (dragFileDepth === 0) layoutAll()
  })

  window.addEventListener('drop', (e) => {
    e.preventDefault()
    dragFileDepth = 0
    layoutAll()
    if (e.dataTransfer?.files?.length) {
      readBrowserFiles(e.dataTransfer.files)
    }
  })

  // Paste image / screenshot directly via Cmd+V / Ctrl+V inside Spotlight
  window.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items
    if (!items) return
    const files = []
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === 'file') {
        const f = items[i].getAsFile()
        if (f) files.push(f)
      }
    }
    if (files.length > 0) {
      e.preventDefault()
      readBrowserFiles(files)
    }
  })

  // Cat drag & click
  const hitbox = $('pet-hitbox')
  let dragOrigin = null
  hitbox.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    isDragging = true
    dragMoved = false
    dragOrigin = { x: e.screenX, y: e.screenY }
    hitbox.setPointerCapture(e.pointerId)
    bridge?.dragStart(e.screenX, e.screenY)
  })

  hitbox.addEventListener('pointermove', (e) => {
    if (!isDragging || !dragOrigin) return
    if (!dragMoved && Math.hypot(e.screenX - dragOrigin.x, e.screenY - dragOrigin.y) > 4) {
      dragMoved = true
    }
    if (dragMoved) bridge?.dragMove(e.screenX, e.screenY)
  })

  const finishDrag = (e) => {
    if (!isDragging) return
    isDragging = false
    dragOrigin = null
    bridge?.dragEnd(e.screenX, e.screenY)
    if (dragMoved) {
      reconcileViewMode()
      return
    }
    clearTimeout(clickTimer)
    clickTimer = setTimeout(() => {
      if (winState.viewMode === 'spotlight') {
        collapseSpotlight()
      } else {
        triggerTempAnim('pet', 1200)
        openSpotlight({ focusInput: true })
      }
    }, 175)
  }
  hitbox.addEventListener('pointerup', finishDrag)
  hitbox.addEventListener('pointercancel', finishDrag)

  hitbox.addEventListener('dblclick', (e) => {
    e.stopPropagation()
    clearTimeout(clickTimer)
    collapseSpotlight()
    triggerTempAnim('shy_hide', 2600)
  })

  $('orb-hitbox').addEventListener('click', (e) => {
    e.stopPropagation()
    triggerTempAnim('play_orb', 2600)
  })

  $('idle-badge').addEventListener('click', (e) => {
    e.stopPropagation()
    openSpotlight({ openTools: true, toolTab: 'inbox', focusInput: false })
  })

  // Persistent Auto-Alert Card interactions
  $('pet-alert').addEventListener('click', (e) => {
    if (e.target.closest('[data-al-prev]')) { alertCursor--; renderAlertCard(); return }
    if (e.target.closest('[data-al-next]')) { alertCursor++; renderAlertCard(); return }

    const snoozeBtn = e.target.closest('[data-al-snooze]')
    if (snoozeBtn) {
      snoozeAlert(snoozeBtn.dataset.alSnooze)
      return
    }

    const openChatBtn = e.target.closest('[data-al-open-chat]')
    if (openChatBtn) {
      if (openChatBtn.dataset.alOpenChat) dismissedAlerts.add(openChatBtn.dataset.alOpenChat)
      openSpotlight({ focusInput: true })
      return
    }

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
        onDone: (res) => {
          if (res?.ok) triggerTempAnim('done', 1800)
        },
      })
      return
    }

    const navEl = e.target.closest('[data-al-nav]')
    if (navEl) {
      const hash = navEl.dataset.alNav
      const id = navEl.dataset.alId
      // Clicking an approval/message card body opens AnywhereAI directly to its details!
      if (id) dismissedAlerts.add(id)
      reconcileViewMode()
      if (hash) sendAction({ type: 'navigate', hash })
    }
  })

  // Spotlight Stack delegated clicks
  $('pet-spotlight').addEventListener('click', (e) => {
    if (e.target.closest('[data-sp-close]')) { collapseSpotlight(); return }
    if (e.target.closest('[data-close-tools]')) { toolsOpen = false; renderToolsDrawer(); return }

    const tabBtn = e.target.closest('[data-tool-tab]')
    if (tabBtn) { activeToolTab = tabBtn.dataset.toolTab; renderToolsDrawer(); return }

    const toggleTodo = e.target.closest('[data-toggle-todo]')
    if (toggleTodo) {
      const id = toggleTodo.dataset.toggleTodo
      optimisticDoneTodos.add(id)
      renderToolsDrawer()
      triggerTempAnim('done', 1400)
      showToast(L().sentDone)
      sendAction({ type: 'toggleTodo', id })
      return
    }

    const toolAppr = e.target.closest('[data-tool-approve]')
    if (toolAppr) {
      const item = snap.waiting[Number(toolAppr.dataset.toolApprove)]
      if (!item) return
      const optKind = toolAppr.dataset.optKind
      const decision = ['allow_once', 'allow_always', 'deny'].includes(optKind) ? optKind : undefined
      dismissedAlerts.add(item.id)
      sendAction({
        type: 'answerPending',
        id: item.id,
        source: item.source,
        sessionId: item.sessionId,
        requestId: item.requestId,
        ...(decision ? { decision } : {}),
        optionId: toolAppr.dataset.optId || '',
        optionLabel: toolAppr.dataset.optLabel || '',
        questionId: item.questionId || '',
      }, {
        onDone: (res) => {
          if (res?.ok) { triggerTempAnim('done', 1800); showToast(L().sentAnswer) }
        },
      })
      return
    }

    const rmAtt = e.target.closest('[data-rm-att]')
    if (rmAtt) {
      pendingAttachments.splice(Number(rmAtt.dataset.rmAtt), 1)
      renderIntentCard()
      return
    }

    const intentBtn = e.target.closest('[data-intent-idx]')
    if (intentBtn) {
      const t = L()
      const chips = pendingAttachments.some((a) => a.kind === 'image') ? t.intentsImage : t.intentsFile
      const chosen = chips[Number(intentBtn.dataset.intentIdx)]
      if (chosen) sendChatToAnywhere(chosen.prompt)
      return
    }

    const petAct = e.target.closest('[data-pet-act]')
    if (petAct) {
      sendAction({ type: petAct.dataset.petAct })
      if (petAct.dataset.petAct === 'resetPosition') collapseSpotlight()
      return
    }

    const navEl = e.target.closest('[data-nav]')
    if (navEl) {
      sendAction({ type: 'navigate', hash: navEl.dataset.nav })
    }
  })

  // Quick add todo form inside ☰ Tools Card
  $('pet-spotlight').addEventListener('submit', (e) => {
    const todoForm = e.target.closest('[data-todo-form]')
    if (todoForm) {
      e.preventDefault()
      const inp = todoForm.querySelector('input[name="todo"]')
      const text = inp ? inp.value.trim() : ''
      if (!text) return
      inp.value = ''
      triggerTempAnim('done', 1300)
      showToast(L().sentTodo)
      sendAction({ type: 'addTodo', text })
    }
  })

  // Spotlight Pill Composer controls
  $('sp-composer').addEventListener('submit', (e) => {
    e.preventDefault()
    sendChatToAnywhere($('sp-input').value)
  })

  $('sp-tools-btn').addEventListener('click', () => {
    toolsOpen = !toolsOpen
    if (toolsOpen && snap.waiting.length > 0) activeToolTab = 'inbox'
    else if (toolsOpen && activeToolTab === 'inbox' && snap.waiting.length === 0) activeToolTab = 'todos'
    renderToolsDrawer()
  })

  $('sp-snip-btn').addEventListener('click', async () => {
    if (!bridge || typeof bridge.captureScreen !== 'function') return
    const res = await bridge.captureScreen()
    if (res?.ok && res.attachment) {
      addAttachments([res.attachment])
    } else if (!res?.canceled) {
      showToast(res?.code === 'E_PERMISSION' ? L().snipPermErr : L().snipFail)
    }
  })

  $('sp-file-btn').addEventListener('click', async () => {
    if (!bridge || typeof bridge.pickFiles !== 'function') return
    const res = await bridge.pickFiles()
    if (res?.ok && Array.isArray(res.files) && res.files.length > 0) {
      addAttachments(res.files)
    }
    if (res?.skippedTooLarge > 0) showToast(L().fileTooLarge)
  })

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && winState.viewMode === 'spotlight') {
      collapseSpotlight()
    }
  })

  /* =====================================================================
   * Electron IPC Bridge & Standalone Headless Visual QA Support
   * ===================================================================== */
  if (bridge) {
    bridge.onState((next) => {
      if (!next || typeof next !== 'object') return
      const prevMode = winState.viewMode
      winState = { ...winState, ...next }
      if (!isDragging && prevMode === 'spotlight' && winState.viewMode === 'idle') {
        toolsOpen = false
        reconcileViewMode()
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
    bridge.ready()
  } else {
    // Standalone browser / headless Chrome QA mode
    const qp = new URLSearchParams(window.location.search)
    const mode = qp.get('mode') || 'idle'
    const theme = qp.get('theme') === 'dark' ? 'dark' : 'light'
    const dock = ['bottom', 'left', 'right', 'free'].includes(qp.get('dock')) ? qp.get('dock') : 'bottom'
    const wantTools = qp.get('tools') === '1'
    const wantAtt = qp.get('att') === '1'
    const wantDrop = qp.get('drop') === '1'
    const wantMsg = qp.get('msg') === '1'
    if (qp.get('phase') !== null) fixedPhase = parseFloat(qp.get('phase'))

    const W = window.innerWidth || 500
    const H = window.innerHeight || 560
    const viewMode = mode === 'spotlight' ? 'spotlight' : mode === 'alert' ? 'alert' : 'idle'

    winState = {
      ...winState,
      dock,
      viewMode,
      panelOpen: viewMode === 'spotlight',
      panelSide: dock === 'left' ? 'right' : dock === 'right' ? 'left' : 'above',
      localX: dock === 'left' ? 14 : dock === 'right' ? W - 14 : Math.round(W / 2),
      localY: dock === 'left' || dock === 'right' ? Math.round(H * 0.56) : H - (dock === 'free' ? 46 : 16),
      winWidth: W,
      winHeight: H,
    }

    const demoWaiting = wantMsg ? [] : [{
      id: 'w1',
      kind: 'approval',
      source: 'demo',
      sessionId: 's1',
      requestId: 'req_build_1',
      title: '允许执行桌面构建与测试',
      detail: 'npm run build && npm test',
      agentName: 'Claude',
      options: [
        { id: 'allow', label: '允许一次', kind: 'allow_once' },
        { id: 'deny', label: '拒绝', kind: 'deny' },
      ],
      questionId: '',
      questionText: '',
      allowFreeText: false,
    }]

    const demoIncoming = wantMsg ? [{
      id: 'msg_demo_1',
      sessionId: 's_chief',
      agentName: 'Anywhere 总管',
      text: '已定位到 desktopPet.ts:289 的类型不匹配问题并生成修复方案，点击卡片可直达查看详情，或直接在这里快捷回复我。',
      at: Date.now(),
      isChief: true,
    }] : []

    snap = {
      ...snap,
      theme,
      petMood: demoWaiting.length ? 'waiting' : 'idle',
      waitingCount: demoWaiting.length,
      waiting: demoWaiting,
      incomingMessages: demoIncoming,
      todos: [
        { id: 't1', text: '验收窗沿灵猫 Scheme B 对话与截图', due: '今天', overdue: false, project: '', docPath: 'inbox/tasks' },
        { id: 't2', text: '核对桌面端首次安装引导文案', due: '昨天', overdue: true, project: '', docPath: 'inbox/tasks' },
      ],
      events: [
        { id: 'e1', title: '桌宠交互评审', start: '', end: '', timeLabel: '15:00–15:45', countdownLabel: '12 分钟后', minutesUntil: 12, ongoing: false, allDay: false, location: '' },
      ],
      chiefMessages: [
        { id: 'm1', role: 'user', text: '帮我看看这个 TS 报错怎么修？', at: 1, attachments: [{ name: 'screenshot-1456.png', kind: 'image' }] },
        { id: 'm2', role: 'agent', text: '这是 TodoItem.doc 联合类型导致的：建议先判断 typeof td.doc === "string" 再取 path。要我直接改掉并跑一遍测试吗？', streaming: false, at: 2, attachments: [] },
      ],
    }

    if (wantTools) { toolsOpen = true; activeToolTab = 'inbox' }
    if (wantAtt) {
      pendingAttachments = [{
        id: 'a1',
        name: 'screenshot-1502.png',
        kind: 'image',
        mediaType: 'image/png',
        size: 148200,
        dataBase64: '',
        previewDataUrl: 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="56"><rect width="80" height="56" fill="#1c1e26"/><rect x="8" y="12" width="44" height="5" rx="2" fill="#f87171"/><rect x="8" y="23" width="60" height="4" rx="2" fill="#94a3b8"/><rect x="8" y="33" width="38" height="4" rx="2" fill="#93c5fd"/></svg>'),
        width: 340,
        height: 170,
      }]
    }
    if (wantDrop) dragFileDepth = 1
    if (mode === 'idle') {
      // Simulate minimal idle state with snoozed badge if ?badge=1
      if (qp.get('badge') !== '1') { snap.waiting = []; snap.waitingCount = 0; snap.petMood = 'idle' }
    }
    renderUI()
  }

  requestAnimationFrame(updateFrame)
})()
