'use strict'
;(function () {
  const api = window.aaTrayWindow
  if (!api) return

  const I18N = {
    zh: {
      view: '查看 ›',
      markRead: '标为已读',
      markAllRead: '全部已读',
      refresh: '刷新提醒',
      allCount: (n) => `全部 ${n} 条`,
      tabUnread: (n) => `未读 (${n})`,
      tabAll: (n) => `全部 (${n})`,
      showAll: (n) => `查看全部 ${n} 条`,
      openMain: '打开窗口',
      toggleLabel: '菜单栏提醒通知',
      toggleOnSub: '有新提醒时在菜单栏显示角标与通知框',
      toggleOffSub: '已关闭，不再在菜单栏弹出提醒',
      petPaused: '灵猫桌宠已开启，菜单栏提醒已自动暂停',
      petDisable: '关闭桌宠',
      emptyTitle: '暂无未读提醒',
      emptyAllTitle: '暂无提醒记录',
      emptyHintActive: '有新提醒时会在这里和菜单栏图标提示',
      emptyHintMuted: '菜单栏提醒已关闭，可随时开启上方开关',
      emptyHintPet: '当前由灵猫桌宠统一承接桌面提醒',
      inbox: '收件箱',
      settings: '通知设置',
      petOn: '桌宠 · 已开',
      petOff: '开启桌宠',
      quit: '退出',
      cats: {
        reminder: '到期提醒',
        approval: '需要审批',
        question: 'Agent 提问',
        blocker: '待处理卡点',
        acceptance: '交付验收',
        reply: '收到新回复',
        proposal: '任务提案',
        candidate: '待确认整理',
        calendar: '日程提醒',
        report: '定期报告',
        notice: '新通知',
      },
    },
    en: {
      view: 'Open ›',
      markRead: 'Mark read',
      markAllRead: 'Read all',
      refresh: 'Refresh',
      allCount: (n) => `All ${n}`,
      tabUnread: (n) => `Unread (${n})`,
      tabAll: (n) => `All (${n})`,
      showAll: (n) => `View all ${n}`,
      openMain: 'Open app',
      toggleLabel: 'Menu bar alerts',
      toggleOnSub: 'Show badge & alert card under this icon',
      toggleOffSub: 'Off — menu bar will stay quiet',
      petPaused: 'Desktop Pet is on — menu bar alerts paused',
      petDisable: 'Turn off pet',
      emptyTitle: 'No unread reminders',
      emptyAllTitle: 'No reminders yet',
      emptyHintActive: 'New reminders will pop up right under this icon',
      emptyHintMuted: 'Menu bar alerts are turned off',
      emptyHintPet: 'Desktop Pet handles desktop alerts while active',
      inbox: 'Inbox',
      settings: 'Settings',
      petOn: 'Pet · On',
      petOff: 'Enable Pet',
      quit: 'Quit',
      cats: {
        reminder: 'Reminder',
        approval: 'Approval needed',
        question: 'Agent question',
        blocker: 'Blocker',
        acceptance: 'Delivery review',
        reply: 'New reply',
        proposal: 'Proposal',
        candidate: 'Suggested update',
        calendar: 'Calendar alert',
        report: 'Report',
        notice: 'Notification',
      },
    },
  }

  const root = document.getElementById('tray-root')
  const alertCard = document.getElementById('alert-card')
  const alertDot = document.getElementById('alert-dot')
  const alertCat = document.getElementById('alert-cat')
  const alertTime = document.getElementById('alert-time')
  const alertMorePill = document.getElementById('alert-more-pill')
  const alertClose = document.getElementById('alert-close')
  const alertBody = document.getElementById('alert-body')
  const alertTitle = document.getElementById('alert-title')
  const alertSnippet = document.getElementById('alert-snippet')
  const alertMeta = document.getElementById('alert-meta')
  const alertView = document.getElementById('alert-view')
  const alertRead = document.getElementById('alert-read')
  const alertAll = document.getElementById('alert-all')
  const alertProgressBar = document.getElementById('alert-progress-bar')

  const popoverCard = document.getElementById('popover-card')
  const popCount = document.getElementById('pop-count')
  const popReadAll = document.getElementById('pop-read-all')
  const popRefresh = document.getElementById('pop-refresh')
  const popOpenMain = document.getElementById('pop-open-main')
  const toggleLabel = document.getElementById('toggle-label')
  const toggleSub = document.getElementById('toggle-sub')
  const toggleSwitch = document.getElementById('toggle-switch')
  const petNotice = document.getElementById('pet-notice')
  const petNoticeText = document.getElementById('pet-notice-text')
  const petNoticeBtn = document.getElementById('pet-notice-btn')
  const tabUnread = document.getElementById('tab-unread')
  const tabAll = document.getElementById('tab-all')
  const popList = document.getElementById('pop-list')
  const footInbox = document.getElementById('foot-inbox')
  const footSettings = document.getElementById('foot-settings')
  const footPet = document.getElementById('foot-pet')
  const footQuit = document.getElementById('foot-quit')

  let currentState = null
  let lastArrivalSeq = 0
  let prevMode = 'hidden'
  let activeFilter = 'unread'

  function reportHeight() {
    if (!root || !currentState || currentState.mode === 'hidden') return
    requestAnimationFrame(() => {
      const h = Math.ceil(root.getBoundingClientRect().height)
      if (h > 40) api.resizeHeight(h)
    })
  }

  const SAFE_HASH_RE = /^#\/[^\s\x00-\x1f]{0,480}$/

  function renderRichInline(container, fallbackText, parts, itemId) {
    if (!Array.isArray(parts) || parts.length === 0) {
      container.textContent = fallbackText || ''
      return
    }
    container.replaceChildren()
    for (const part of parts) {
      if (!part || typeof part.t !== 'string' || !part.t) continue
      if (typeof part.h === 'string' && SAFE_HASH_RE.test(part.h)) {
        const a = document.createElement('a')
        a.className = 'inline-doc-link'
        a.href = part.h
        a.dataset.docHash = part.h
        a.textContent = part.t
        a.addEventListener('click', (ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          api.dispatch({ type: 'openItem', id: itemId, hash: part.h })
        })
        container.appendChild(a)
      } else {
        container.appendChild(document.createTextNode(part.t))
      }
    }
  }

  function render(st) {
    currentState = st
    const nextMode = st.mode || 'hidden'
    const dict = I18N[st.lang === 'en' ? 'en' : 'zh']
    document.body.dataset.theme = st.theme === 'dark' ? 'dark' : 'light'
    document.body.dataset.mode = nextMode

    if (typeof st.arrowLeft === 'number') {
      // Caret sits inside .tray-card which has 10px left padding in .tray-root
      const rel = Math.max(16, st.arrowLeft - 10)
      alertCard.style.setProperty('--arrow-x', `${rel}px`)
      popoverCard.style.setProperty('--arrow-x', `${rel}px`)
    }

    if (nextMode === 'alert' && Array.isArray(st.arrivalItems) && st.arrivalItems.length > 0) {
      prevMode = 'alert'
      popoverCard.classList.add('is-hidden')
      alertCard.classList.remove('is-hidden')
      const item = st.arrivalItems[0]
      const extra = Math.max(0, st.arrivalItems.length - 1)

      alertDot.classList.toggle('is-urgent', Boolean(item.urgent))
      alertCat.textContent = dict.cats[item.category] || dict.cats.notice
      alertTime.textContent = item.timeLabel || ''
      if (extra > 0) {
        alertMorePill.textContent = `+${extra}`
        alertMorePill.classList.remove('is-hidden')
      } else {
        alertMorePill.classList.add('is-hidden')
      }
      const hasBody = Boolean(item.body || (Array.isArray(item.bodyParts) && item.bodyParts.length > 0))
      renderRichInline(alertTitle, item.title || 'AnywhereAI', item.titleParts, item.id)
      renderRichInline(alertSnippet, item.body || '', item.bodyParts, item.id)
      alertSnippet.classList.toggle('is-hidden', !hasBody)
      alertMeta.textContent = item.meta || ''
      alertMeta.classList.toggle('is-hidden', !item.meta)

      alertView.textContent = dict.view
      alertRead.textContent = dict.markRead
      if (st.unreadCount > 1) {
        alertAll.textContent = dict.allCount(st.unreadCount)
        alertAll.classList.remove('is-hidden')
      } else {
        alertAll.classList.add('is-hidden')
      }

      if (st.arrivalSeq && st.arrivalSeq !== lastArrivalSeq) {
        lastArrivalSeq = st.arrivalSeq
        alertProgressBar.style.setProperty('--dismiss-ms', `${st.autoDismissMs || 8000}ms`)
        alertProgressBar.classList.remove('is-running')
        void alertProgressBar.offsetWidth
        alertProgressBar.classList.add('is-running')
      }
      reportHeight()
      return
    }

    if (nextMode === 'popover') {
      alertCard.classList.add('is-hidden')
      popoverCard.classList.remove('is-hidden')

      const allItems = Array.isArray(st.items) ? st.items : []
      const unreadItems = allItems.filter((x) => !x.read)
      const count = st.unreadCount || unreadItems.length

      if (prevMode !== 'popover') {
        activeFilter = 'unread'
      }
      prevMode = 'popover'

      if (count > 0) {
        popCount.textContent = count > 99 ? '99+' : String(count)
        popCount.classList.remove('is-hidden')
        popReadAll.textContent = dict.markAllRead
        popReadAll.classList.remove('is-hidden')
      } else {
        popCount.classList.add('is-hidden')
        popReadAll.classList.add('is-hidden')
      }
      popRefresh.title = dict.refresh
      popRefresh.setAttribute('aria-label', dict.refresh)
      popOpenMain.textContent = dict.openMain

      toggleLabel.textContent = dict.toggleLabel
      toggleSub.textContent = st.enabled ? dict.toggleOnSub : dict.toggleOffSub
      toggleSwitch.setAttribute('aria-checked', st.enabled ? 'true' : 'false')
      toggleSwitch.setAttribute('aria-label', dict.toggleLabel)

      if (st.petEnabled) {
        petNoticeText.textContent = dict.petPaused
        petNoticeBtn.textContent = dict.petDisable
        petNotice.classList.remove('is-hidden')
      } else {
        petNotice.classList.add('is-hidden')
      }

      tabUnread.textContent = dict.tabUnread(unreadItems.length)
      tabAll.textContent = dict.tabAll(allItems.length)
      tabUnread.classList.toggle('is-active', activeFilter === 'unread')
      tabAll.classList.toggle('is-active', activeFilter === 'all')
      tabUnread.setAttribute('aria-selected', activeFilter === 'unread' ? 'true' : 'false')
      tabAll.setAttribute('aria-selected', activeFilter === 'all' ? 'true' : 'false')

      const displayedItems = activeFilter === 'unread' ? unreadItems : allItems

      // Render unread / all reminder list safely with DOM nodes
      popList.replaceChildren()
      if (displayedItems.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'pop-empty'
        empty.dataset.testid = 'tray-reminder-empty'
        const titleEl = document.createElement('div')
        titleEl.className = 'pop-empty-title'
        titleEl.textContent = activeFilter === 'unread' ? dict.emptyTitle : dict.emptyAllTitle
        const hintEl = document.createElement('div')
        hintEl.className = 'pop-empty-hint'
        hintEl.textContent = st.petEnabled
          ? dict.emptyHintPet
          : st.enabled
            ? dict.emptyHintActive
            : dict.emptyHintMuted
        empty.append(titleEl, hintEl)
        if (activeFilter === 'unread' && allItems.length > 0) {
          const showAllBtn = document.createElement('button')
          showAllBtn.type = 'button'
          showAllBtn.className = 'pop-empty-btn'
          showAllBtn.dataset.testid = 'tray-show-all-btn'
          showAllBtn.textContent = dict.showAll(allItems.length)
          showAllBtn.addEventListener('click', () => {
            activeFilter = 'all'
            if (currentState) render(currentState)
          })
          empty.appendChild(showAllBtn)
        }
        popList.appendChild(empty)
      } else {
        for (const item of displayedItems.slice(0, 20)) {
          const isRead = Boolean(item.read)
          const row = document.createElement('div')
          row.className = `pop-item ${isRead ? 'is-read' : 'is-unread'}`
          row.dataset.testid = 'tray-reminder-item'
          row.dataset.itemId = item.id
          row.dataset.read = isRead ? 'true' : 'false'

          const mainBtn = document.createElement('div')
          mainBtn.setAttribute('role', 'button')
          mainBtn.tabIndex = 0
          mainBtn.className = 'pop-item-main'
          mainBtn.addEventListener('click', (ev) => {
            if (ev.target && ev.target.closest && ev.target.closest('a.inline-doc-link')) return
            api.dispatch({ type: 'openItem', id: item.id, hash: item.hash })
          })
          mainBtn.addEventListener('keydown', (ev) => {
            if (ev.target && ev.target.closest && ev.target.closest('a.inline-doc-link')) return
            if (ev.key === 'Enter' || ev.key === ' ') {
              ev.preventDefault()
              api.dispatch({ type: 'openItem', id: item.id, hash: item.hash })
            }
          })

          const dot = document.createElement('span')
          dot.className = isRead ? 'row-dot' : 'row-dot is-on'
          dot.setAttribute('aria-hidden', 'true')

          const content = document.createElement('div')
          content.className = 'row-content'

          const metaRow = document.createElement('div')
          metaRow.className = 'row-meta'
          const catEl = document.createElement('span')
          catEl.className = 'cat-label'
          catEl.textContent = dict.cats[item.category] || dict.cats.notice
          metaRow.appendChild(catEl)
          if (item.timeLabel) {
            const tm = document.createElement('span')
            tm.className = 'time-label'
            tm.textContent = item.timeLabel
            metaRow.appendChild(tm)
          }

          const titleEl = document.createElement('div')
          titleEl.className = 'item-title clamp-2'
          renderRichInline(titleEl, item.title || 'AnywhereAI', item.titleParts, item.id)
          content.append(metaRow, titleEl)

          if (item.body || (Array.isArray(item.bodyParts) && item.bodyParts.length > 0)) {
            const snip = document.createElement('div')
            snip.className = 'item-snippet clamp-2'
            renderRichInline(snip, item.body || '', item.bodyParts, item.id)
            content.appendChild(snip)
          }

          mainBtn.append(dot, content)
          row.appendChild(mainBtn)

          if (!isRead) {
            const readBtn = document.createElement('button')
            readBtn.type = 'button'
            readBtn.className = 'row-read-btn'
            readBtn.dataset.testid = 'tray-item-read'
            readBtn.title = dict.markRead
            readBtn.setAttribute('aria-label', dict.markRead)
            readBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>'
            readBtn.addEventListener('click', (ev) => {
              ev.stopPropagation()
              api.dispatch({ type: 'markRead', id: item.id })
            })
            row.appendChild(readBtn)
          }

          popList.appendChild(row)
        }
      }

      footInbox.textContent = dict.inbox
      footSettings.textContent = dict.settings
      footPet.textContent = st.petEnabled ? dict.petOn : dict.petOff
      footPet.classList.toggle('is-active', Boolean(st.petEnabled))
      footQuit.textContent = dict.quit

      reportHeight()
      return
    }

    prevMode = 'hidden'
    alertCard.classList.add('is-hidden')
    popoverCard.classList.add('is-hidden')
  }

  // Event bindings
  alertCard.addEventListener('mouseenter', () => {
    alertCard.classList.add('is-hovered')
    api.setHover(true)
  })
  alertCard.addEventListener('mouseleave', () => {
    alertCard.classList.remove('is-hovered')
    api.setHover(false)
  })
  alertClose.addEventListener('click', () => api.dispatch({ type: 'dismissAlert' }))
  alertBody.addEventListener('click', (ev) => {
    if (ev.target && ev.target.closest && ev.target.closest('a.inline-doc-link')) return
    const item = currentState?.arrivalItems?.[0]
    if (item) api.dispatch({ type: 'openItem', id: item.id, hash: item.hash })
  })
  alertBody.addEventListener('keydown', (ev) => {
    if (ev.target && ev.target.closest && ev.target.closest('a.inline-doc-link')) return
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault()
      const item = currentState?.arrivalItems?.[0]
      if (item) api.dispatch({ type: 'openItem', id: item.id, hash: item.hash })
    }
  })
  alertView.addEventListener('click', () => {
    const item = currentState?.arrivalItems?.[0]
    if (item) api.dispatch({ type: 'openItem', id: item.id, hash: item.hash })
  })
  alertRead.addEventListener('click', () => {
    const item = currentState?.arrivalItems?.[0]
    if (item) api.dispatch({ type: 'markRead', id: item.id })
  })
  alertAll.addEventListener('click', () => api.openPopover())

  toggleSwitch.addEventListener('click', () => {
    if (!currentState) return
    api.setEnabled(!currentState.enabled)
  })
  petNoticeBtn.addEventListener('click', () => api.togglePet())
  popReadAll.addEventListener('click', () => api.dispatch({ type: 'markAllRead' }))
  popRefresh.addEventListener('click', () => api.dispatch({ type: 'refresh' }))
  popOpenMain.addEventListener('click', () => api.dispatch({ type: 'openMain' }))
  tabUnread.addEventListener('click', () => {
    activeFilter = 'unread'
    if (currentState) render(currentState)
  })
  tabAll.addEventListener('click', () => {
    activeFilter = 'all'
    if (currentState) render(currentState)
  })
  footInbox.addEventListener('click', () => api.dispatch({ type: 'navigate', hash: '#/inbox' }))
  footSettings.addEventListener('click', () => api.dispatch({ type: 'navigate', hash: '#/settings/notifications' }))
  footPet.addEventListener('click', () => api.togglePet())
  footQuit.addEventListener('click', () => api.dispatch({ type: 'quit' }))

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      api.dispatch({ type: 'dismissAlert' })
    }
  })

  api.onState(render)
  api.ready()
})()
