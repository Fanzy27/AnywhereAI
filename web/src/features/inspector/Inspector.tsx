/**
 * Pure Orca Right Sidebar for ALL agents (DSH, Chief, Claude, Codex, 17 ACP).
 *
 * Adapted from Orca (MIT, Lovecast Inc.) right-sidebar/RightSidebar & activity-bar/right-sidebar-top-activity-bar:
 * ONE clean top activity bar integrated into the frameless window titlebar slot (Explorer / Changes / Subagents /
 * Terminal / Browser), zero duplicate tab bars, zero legacy DSH Start/WindowBar dock.
 */
import { Files, GitBranch, Maximize2, Minimize2, TerminalSquare, type LucideIcon } from 'lucide-react'
import { Bot, Globe } from '../../ui/icons'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWindowBarPanel, WindowBarContent } from '../../shell/WindowBar'
import { useActivePage } from '../../lib/active'
import { useT } from '../../lib/i18n'
import { IconButton, cx } from '../../ui'
import type { PageProps } from '../../App'
import type { AgentEvent } from '../../lib/agentEvents'
import { entryStatus } from './model'
import { ChangesTab } from './ChangesTab'
import { FilesTab } from './FilesTab'
import { SubagentsTab } from './SubagentsTab'
import { BrowserWorkspace } from './BrowserWorkspace'
import { activeBrowserTabCount } from './browserTabs'
import { readSessionBrowserTabs } from './fileSessionStore'
import { TerminalTab } from './TerminalTab'
import type { InspectorStore, InspectorTab } from './useInspector'
import './workbench.css'

interface ActivitySpec {
  id: InspectorTab
  icon: LucideIcon
  labelKey: string
  shortcut?: string
}

const ACTIVITIES: readonly ActivitySpec[] = [
  { id: 'files', icon: Files, labelKey: 'wb.act.explorer', shortcut: '⌘P' },
  { id: 'changes', icon: GitBranch, labelKey: 'wb.tabs.changes' },
  { id: 'subagents', icon: Bot, labelKey: 'insp.tab.subagents' },
  { id: 'terminal', icon: TerminalSquare, labelKey: 'wb.tabs.terminal', shortcut: '⌃`' },
  { id: 'browser', icon: Globe, labelKey: 'wb.tabs.browser', shortcut: '⌘T' },
]

export const Inspector = memo(function Inspector({ store, sessionId, terminalSessionId, sessionEngineRef, agentId, deviceId, cwd, events, tabs, fullscreenOverlay = false, go }: {
  store: InspectorStore
  sessionId: string
  /** Optional alternate session id for remote PTY HTTP transport (defaults to `sessionId`). */
  terminalSessionId?: string
  /** Optional caller compatibility; all agents use the unified Orca right sidebar natively. */
  engineRef?: string
  sessionEngineRef?: string
  agentId?: string
  deviceId?: string
  cwd?: string
  events: AgentEvent[]
  /** Optional subset of sidebar tabs to expose (defaults to all 5 Orca tabs). */
  tabs?: readonly InspectorTab[]
  /** When true (Inbox right sidebar), expanding fills the entire viewport cleanly with an in-panel exit bar instead of merely widening inside the split pane. */
  fullscreenOverlay?: boolean
  go: PageProps['go']
}) {
  const t = useT()
  const activePage = useActivePage()
  const panelRef = useRef<HTMLElement>(null)
  const expanded = store.expanded
  const isViewportFullscreen = fullscreenOverlay && expanded && store.visible
  useWindowBarPanel(panelRef, `${store.visible ? 1 : 0}:${expanded ? 1 : 0}`)
  const [terminalMountedFor, setTerminalMountedFor] = useState<string | null>(null)
  const [browserMountedFor, setBrowserMountedFor] = useState<string | null>(null)
  const [browserNewTabReq, setBrowserNewTabReq] = useState(0)
  const [browserTabCount, setBrowserTabCount] = useState(() => {
    const saved = readSessionBrowserTabs(store.cacheKey)
    return saved ? activeBrowserTabCount(saved.tabs) : 0
  })

  const visibleActivities = useMemo(
    () => (tabs && tabs.length > 0 ? ACTIVITIES.filter((a) => tabs.includes(a.id)) : ACTIVITIES),
    [tabs],
  )
  const hasTab = useCallback((id: InspectorTab) => visibleActivities.some((a) => a.id === id), [visibleActivities])
  const activeTab: InspectorTab = hasTab(store.tab) ? store.tab : (visibleActivities[0]?.id ?? 'files')

  const terminalMounted = hasTab('terminal') && (terminalMountedFor === sessionId || (store.visible && activeTab === 'terminal'))
  const browserMounted = hasTab('browser') && (browserMountedFor === sessionId || (store.visible && activeTab === 'browser') || Boolean(store.pendingUrl))

  // Remember mounted heavy views for the current session so switching tabs keeps PTY / browser tabs alive.
  useEffect(() => {
    if (terminalMounted && terminalMountedFor !== sessionId) setTerminalMountedFor(sessionId)
    if (browserMounted && browserMountedFor !== sessionId) setBrowserMountedFor(sessionId)
  }, [sessionId, terminalMounted, terminalMountedFor, browserMounted, browserMountedFor])

  // Restore per-session browser badge count when switching conversations.
  useEffect(() => {
    const saved = readSessionBrowserTabs(store.cacheKey)
    setBrowserTabCount(saved ? activeBrowserTabCount(saved.tabs) : 0)
  }, [sessionId, store.cacheKey])

  const selectActivity = useCallback((id: InspectorTab) => {
    if (!hasTab(id)) return
    store.setTab(id)
    if (id === 'terminal') setTerminalMountedFor(sessionId)
    if (id === 'browser') setBrowserMountedFor(sessionId)
  }, [hasTab, store, sessionId])

  useEffect(() => {
    if (!activePage || !store.visible) return
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('input,textarea,[contenteditable=true]') || document.querySelector('[role=dialog]')) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        if (event.key.toLowerCase() === 'p' && hasTab('files')) {
          event.preventDefault()
          store.setActiveFile(null)
          selectActivity('files')
          window.requestAnimationFrame(() => {
            panelRef.current?.querySelector<HTMLInputElement>('[data-explorer-query-input="files"]')?.focus()
          })
        } else if (event.key.toLowerCase() === 't' && hasTab('browser')) {
          event.preventDefault()
          if (activeTab === 'browser' && browserMounted) {
            setBrowserNewTabReq((n) => n + 1)
          } else {
            selectActivity('browser')
          }
        }
      }
      if (event.ctrlKey && event.key === '`' && hasTab('terminal')) {
        event.preventDefault()
        selectActivity('terminal')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activePage, store, activeTab, hasTab, selectActivity, browserMounted])

  useEffect(() => {
    if (!activePage || !isViewportFullscreen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (document.querySelector('[role=dialog]')) return
      event.preventDefault()
      store.toggleExpanded()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activePage, isViewportFullscreen, store])

  const runningSubagents = useMemo(
    () => store.subagents.filter((entry) => entryStatus(entry) === 'running').length,
    [store.subagents],
  )

  const badgeOf = (id: InspectorTab): { count?: number; status?: 'running' } => {
    if (id === 'changes' && store.changes.length > 0) return { count: store.changes.length }
    if (id === 'subagents') {
      return {
        ...(store.subagents.length > 0 ? { count: store.subagents.length } : {}),
        ...(runningSubagents > 0 ? { status: 'running' } : {}),
      }
    }
    if (id === 'files' && store.presented.length > 0) return { count: store.presented.length }
    if (id === 'browser' && browserTabCount > 0) return { count: browserTabCount }
    return {}
  }

  const activityTabList = (
    <div className="orca-actbar" role="tablist" aria-label={t('wb.orca.rail')}>
      {visibleActivities.map((item, index) => {
        const Icon = item.icon
        const active = activeTab === item.id
        const label = t(item.labelKey)
        const badge = badgeOf(item.id)
        const title = item.shortcut ? `${label} (${item.shortcut})` : label
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={isViewportFullscreen ? `orca-fs-act-${item.id}` : `orca-act-${item.id}`}
            data-activity-item-id={item.id}
            aria-selected={active}
            aria-controls={`orca-panel-${item.id}`}
            aria-label={label}
            title={title}
            tabIndex={active ? 0 : -1}
            className={cx('orca-act-btn', active && 'is-active')}
            onClick={() => selectActivity(item.id)}
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const nextIndex = event.key === 'Home' ? 0
                : event.key === 'End' ? visibleActivities.length - 1
                  : (index + (event.key === 'ArrowRight' ? 1 : -1) + visibleActivities.length) % visibleActivities.length
              const next = visibleActivities[nextIndex]!
              selectActivity(next.id)
              document.getElementById(isViewportFullscreen ? `orca-fs-act-${next.id}` : `orca-act-${next.id}`)?.focus()
            }}
          >
            <Icon size={16} strokeWidth={1.75} aria-hidden />
            {badge.count !== undefined && badge.count > 0 && !active ? (
              <span className={cx('orca-act-count', badge.status === 'running' && 'is-running')} aria-hidden>
                {badge.count > 99 ? '99+' : badge.count}
              </span>
            ) : badge.status === 'running' ? (
              <span className="orca-act-status is-running" aria-hidden />
            ) : null}
            {active && <span className="orca-act-indicator" aria-hidden />}
          </button>
        )
      })}
    </div>
  )

  return (
    <aside
      ref={panelRef}
      className={cx('cx-inspector orca-sidebar', expanded && 'orca-sidebar-expanded', isViewportFullscreen && 'is-viewport-fullscreen')}
      data-testid={store.visible ? 'inspector' : undefined}
      data-tab={activeTab}
      data-expanded={expanded ? 'true' : 'false'}
      data-fullscreen={isViewportFullscreen ? 'true' : 'false'}
      aria-label={t('insp.panel.label')}
      aria-hidden={!store.visible || undefined}
      inert={!store.visible}
      style={!store.visible ? { display: 'none' } : undefined}
    >
      {store.visible && !isViewportFullscreen && (
        <>
          <WindowBarContent slot="panelTabs">
            {activityTabList}
          </WindowBarContent>
          <WindowBarContent slot="panelTools">
            <IconButton
              className="strip-action"
              size={15}
              icon={expanded ? Minimize2 : Maximize2}
              label={t(fullscreenOverlay ? (expanded ? 'wb.panel.exitFullscreen' : 'wb.panel.fullscreen') : (expanded ? 'wb.panel.restore' : 'wb.panel.expand'))}
              aria-pressed={expanded}
              data-testid="inspector-expand"
              onClick={store.toggleExpanded}
            />
          </WindowBarContent>
        </>
      )}

      {isViewportFullscreen && (
        <header className="orca-fs-bar" data-testid="inspector-fullscreen-bar">
          <div className="orca-fs-tabs">{activityTabList}</div>
          <IconButton
            className="strip-action orca-fs-exit"
            size={15}
            icon={Minimize2}
            label={t('wb.panel.exitFullscreen')}
            aria-pressed={true}
            data-testid="inspector-exit-fullscreen"
            onClick={store.toggleExpanded}
          />
        </header>
      )}

      <div className="orca-sidebar-body">
        {hasTab('files') && (
          <div
            id="orca-panel-files"
            role="tabpanel"
            aria-labelledby="orca-act-files"
            className="orca-sidebar-pane"
            hidden={activeTab !== 'files'}
          >
            {activeTab === 'files' && <FilesTab key={store.cacheKey ?? sessionId} store={store} cwd={cwd} sessionId={sessionId} visible={store.visible} />}
          </div>
        )}

        {hasTab('changes') && (
          <div
            id="orca-panel-changes"
            role="tabpanel"
            aria-labelledby="orca-act-changes"
            className="orca-sidebar-pane"
            hidden={activeTab !== 'changes'}
          >
            {activeTab === 'changes' && <ChangesTab key={store.cacheKey ?? sessionId} store={store} />}
          </div>
        )}

        {hasTab('subagents') && (
          <div
            id="orca-panel-subagents"
            role="tabpanel"
            aria-labelledby="orca-act-subagents"
            className="orca-sidebar-pane"
            hidden={activeTab !== 'subagents'}
          >
            {activeTab === 'subagents' && (
              <SubagentsTab store={store} sessionId={sessionId} cwd={cwd} events={events} go={go} />
            )}
          </div>
        )}

        {terminalMounted && (
          <div
            id="orca-panel-terminal"
            role="tabpanel"
            aria-labelledby="orca-act-terminal"
            className="orca-sidebar-pane"
            hidden={activeTab !== 'terminal'}
          >
            <TerminalTab
              key={sessionId}
              sessionId={terminalSessionId ?? sessionId}
              deviceId={deviceId}
              cwd={cwd}
              agentId={agentId}
              sessionEngineRef={sessionEngineRef}
              visible={store.visible && activeTab === 'terminal'}
            />
          </div>
        )}

        {browserMounted && (
          <div
            id="orca-panel-browser"
            role="tabpanel"
            aria-labelledby="orca-act-browser"
            className="orca-sidebar-pane"
            hidden={activeTab !== 'browser'}
          >
            <BrowserWorkspace
              key={store.cacheKey ?? sessionId}
              sessionId={sessionId}
              cacheKey={store.cacheKey}
              active={store.visible && activeTab === 'browser'}
              pendingUrl={store.pendingUrl}
              newTabReq={browserNewTabReq}
              onTabCountChange={setBrowserTabCount}
            />
          </div>
        )}
      </div>
    </aside>
  )
})
