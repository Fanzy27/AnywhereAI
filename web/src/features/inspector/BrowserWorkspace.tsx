/**
 * Multi-tab Orca-styled Browser Workspace for the Right Sidebar.
 *
 * Keeps all open `BrowserTab` instances mounted so switching tabs detaches/attaches the underlying
 * Electron `WebContentsView` instantaneously without losing page state, scroll position, or login sessions.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, Loader2, Plus } from 'lucide-react'
import { Globe, X } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { BrowserTab, type BrowserTabStateUpdate } from './BrowserTab'
import { readSessionBrowserTabs, writeSessionBrowserTabs } from './fileSessionStore'
import {
  MAX_BROWSER_TABS,
  activeBrowserTabCount,
  addBlankBrowserTab,
  browserTabLabel,
  closeBrowserTab,
  createInitialBrowserTabs,
  openBrowserUrlTab,
  selectBrowserTab,
  updateBrowserTabState,
  type BrowserTabsState,
} from './browserTabs'
import './browser-tab.css'

export interface BrowserWorkspaceProps {
  sessionId: string
  cacheKey?: string | null
  active: boolean
  pendingUrl: { id: number; url: string } | null
  newTabReq?: number
  onTabCountChange?: (count: number) => void
}

function hydrateBrowserTabs(saved: BrowserTabsState | undefined, sessionId: string, initialUrl: string): BrowserTabsState {
  if (!saved || saved.tabs.length === 0) return createInitialBrowserTabs(sessionId, initialUrl)
  const tabs = saved.tabs.map((tab) => ({
    ...tab,
    initialUrl: tab.url || tab.initialUrl,
    loading: false,
    error: null,
  }))
  const activeId = tabs.some((tab) => tab.id === saved.activeId) ? saved.activeId : tabs[0]!.id
  const restored: BrowserTabsState = { ...saved, tabs, activeId }
  if (initialUrl.trim()) {
    return openBrowserUrlTab(restored, sessionId, initialUrl, { reuseExisting: true }).state
  }
  return restored
}

export function BrowserWorkspace({
  sessionId,
  cacheKey = null,
  active,
  pendingUrl,
  newTabReq = 0,
  onTabCountChange,
}: BrowserWorkspaceProps) {
  const t = useT()
  const [tabsState, setTabsState] = useState<BrowserTabsState>(() =>
    hydrateBrowserTabs(readSessionBrowserTabs(cacheKey), sessionId, pendingUrl?.url ?? ''),
  )
  const [limitNotice, setLimitNotice] = useState(false)
  const [focusTick, setFocusTick] = useState(() => {
    const activeTab = tabsState.tabs.find((tab) => tab.id === tabsState.activeId)
    return pendingUrl?.url || activeTab?.url || activeTab?.initialUrl ? 0 : 1
  })
  const lastUrlId = useRef(pendingUrl?.id ?? 0)
  const lastNewTabReq = useRef(newTabReq)
  const stripRef = useRef<HTMLDivElement>(null)
  const hasSavedTabsRef = useRef<boolean>(readSessionBrowserTabs(cacheKey) !== undefined)

  // Report open loaded tab count back to Inspector's top activity bar badge.
  const tabCount = activeBrowserTabCount(tabsState.tabs)
  useEffect(() => {
    onTabCountChange?.(tabCount)
  }, [tabCount, onTabCountChange])

  // Persist non-empty multi-tab state per session so switching sessions or reloading restores browser tabs.
  useEffect(() => {
    if (!cacheKey) return
    if (tabCount === 0 && !hasSavedTabsRef.current) return
    if (tabCount > 0) hasSavedTabsRef.current = true
    writeSessionBrowserTabs(cacheKey, tabCount > 0 ? tabsState : undefined)
  }, [cacheKey, tabsState, tabCount])

  // Open deep-linked URLs from chat messages, tool rows, or Markdown previews in a tab.
  useEffect(() => {
    if (!pendingUrl || pendingUrl.id <= lastUrlId.current) return
    lastUrlId.current = pendingUrl.id
    setTabsState((prev) => {
      const res = openBrowserUrlTab(prev, sessionId, pendingUrl.url, { reuseExisting: true })
      setLimitNotice(res.limitReached)
      return res.state
    })
  }, [pendingUrl, sessionId])

  // External new-tab request (e.g. pressing Cmd/Ctrl+T while already viewing Browser).
  useEffect(() => {
    if (newTabReq <= lastNewTabReq.current) return
    lastNewTabReq.current = newTabReq
    setTabsState((prev) => {
      const res = addBlankBrowserTab(prev, sessionId)
      setLimitNotice(res.limitReached)
      if (!res.limitReached) setFocusTick((n) => n + 1)
      return res.state
    })
  }, [newTabReq, sessionId])

  // Keep the active tab pill scrolled into view when opening or switching tabs.
  useEffect(() => {
    const el = stripRef.current?.querySelector<HTMLElement>(`[data-browser-tab-id="${tabsState.activeId}"]`)
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [tabsState.activeId, tabsState.tabs.length])

  const handleAddTab = useCallback(() => {
    setTabsState((prev) => {
      const res = addBlankBrowserTab(prev, sessionId)
      setLimitNotice(res.limitReached)
      if (!res.limitReached) setFocusTick((n) => n + 1)
      return res.state
    })
  }, [sessionId])

  const handleSelectTab = useCallback((id: string) => {
    setLimitNotice(false)
    setTabsState((prev) => selectBrowserTab(prev, id))
  }, [])

  const handleCloseTab = useCallback((id: string) => {
    setLimitNotice(false)
    setTabsState((prev) => closeBrowserTab(prev, sessionId, id))
  }, [sessionId])

  const handleOpenRequested = useCallback((url: string) => {
    setTabsState((prev) => {
      const res = openBrowserUrlTab(prev, sessionId, url, { reuseExisting: false })
      setLimitNotice(res.limitReached)
      return res.state
    })
  }, [sessionId])

  const handleStateChange = useCallback((id: string, update: BrowserTabStateUpdate) => {
    setTabsState((prev) => updateBrowserTabState(prev, id, update))
  }, [])

  const emptyLabel = t('browser.tab.new')
  const atLimit = tabsState.tabs.length >= MAX_BROWSER_TABS

  return (
    <div className="aa-browser-workspace" data-testid="browser-workspace" data-tab-count={tabsState.tabs.length}>
      <div className="aa-browser-tabbar">
        <div
          ref={stripRef}
          className="aa-browser-tabs"
          role="tablist"
          aria-label={t('browser.tabs.label')}
        >
          {tabsState.tabs.map((tab) => {
            const isActive = tab.id === tabsState.activeId
            const label = browserTabLabel(tab, emptyLabel)
            const tooltip = tab.url && tab.url !== label ? `${label}\n${tab.url}` : label
            return (
              <span
                key={tab.id}
                className={cx('aa-browser-tab-pill', isActive && 'is-active')}
                data-browser-tab-id={tab.id}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  data-testid="browser-tab-item"
                  data-browser-tab-id={tab.id}
                  className="aa-browser-tab-main"
                  title={tooltip}
                  onClick={() => handleSelectTab(tab.id)}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault()
                      handleCloseTab(tab.id)
                    }
                  }}
                >
                  {tab.loading ? (
                    <Loader2 size={12} className="cx-spin aa-browser-tab-ic" aria-hidden />
                  ) : tab.error ? (
                    <AlertCircle size={12} className="aa-browser-tab-ic is-error" aria-hidden />
                  ) : (
                    <Globe size={12} className="aa-browser-tab-ic" aria-hidden />
                  )}
                  <span>{label}</span>
                </button>
                <button
                  type="button"
                  className="aa-browser-tab-x"
                  data-testid="browser-tab-close"
                  aria-label={t('browser.tab.close', { title: label })}
                  title={t('browser.tab.close', { title: label })}
                  onClick={(event) => {
                    event.stopPropagation()
                    handleCloseTab(tab.id)
                  }}
                >
                  <X size={11} aria-hidden />
                </button>
              </span>
            )
          })}
        </div>
        <button
          type="button"
          className={cx('aa-browser-tab-add', atLimit && 'is-limit')}
          data-testid="browser-new-tab"
          aria-label={t('browser.tab.add')}
          title={atLimit ? t('browser.error.limit') : t('browser.tab.add')}
          onClick={handleAddTab}
        >
          <Plus size={14} aria-hidden />
        </button>
      </div>

      {limitNotice && (
        <div className="aa-browser-limit-notice" role="status" data-testid="browser-limit-notice">
          <span>{t('browser.error.limit')}</span>
          <button
            type="button"
            className="aa-browser-limit-dismiss"
            aria-label={t('common.close')}
            onClick={() => setLimitNotice(false)}
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      )}

      <div className="aa-browser-stack">
        {tabsState.tabs.map((tab) => {
          const isActive = tab.id === tabsState.activeId
          return (
            <BrowserTab
              key={tab.id}
              id={tab.id}
              active={active && isActive}
              initialUrl={tab.initialUrl}
              focusAddressTick={isActive ? focusTick : 0}
              onStateChange={(update) => handleStateChange(tab.id, update)}
              onOpenRequested={handleOpenRequested}
            />
          )
        })}
      </div>
    </div>
  )
}

export default BrowserWorkspace
