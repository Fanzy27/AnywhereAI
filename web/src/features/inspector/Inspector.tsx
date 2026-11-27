/**
 * DSH-style right workbench: one tab strip in the shared window chrome, a Start doorway, real tool tabs.
 * Layout reference: deepseek-harness ui-sidebar-right/tabs/guide + ui-dockkit (MIT, Copyright 2026 DeepSeek).
 * Platform retains device routing and ownership. See DSH-UI-LICENSE.txt and NOTICE.
 */
import { Compass, FolderOpen, Maximize, Minimize, TerminalSquare, Users, type LucideIcon } from 'lucide-react'
import { FileText, Globe, Plus, X } from '../../ui/icons'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWindowBarPanel, WindowBarContent } from '../../shell/WindowBar'
import { useActivePage } from '../../lib/active'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { IconButton, cx } from '../../ui'
import type { PageProps } from '../../App'
import type { AgentEvent } from '../../lib/agentEvents'
import { baseName } from './model'
import { FileBrowser, FileDocument, FilesTab } from './FilesTab'
import { SubagentsTab } from './SubagentsTab'
import { StartTab, type WorkbenchKind } from './StartTab'
import { BrowserTab } from './BrowserTab'
import { TerminalTab } from './TerminalTab'
import { DshSidebar } from './DshSidebar'
import type { InspectorStore } from './useInspector'
import './workbench.css'

type Tab = { id: string; kind: 'start' | WorkbenchKind | 'file'; path?: string; title?: string; url?: string }
const iconOf: Record<Tab['kind'], LucideIcon> = { start: Compass, workspace: FolderOpen, file: FileText, files: FolderOpen, subagents: Users, terminal: TerminalSquare, browser: Globe }
const initialTab = (store: InspectorStore): Tab => store.tab === 'subagents' ? { id: 'subagents', kind: 'subagents' }
  : store.tab === 'files' ? { id: 'files', kind: 'files' } : { id: 'start', kind: 'start' }
const MAX_TABS = 24

export function Inspector({ store, sessionId, engineRef, deviceId, cwd, events, go }: {
  store: InspectorStore; sessionId: string; engineRef?: string; deviceId?: string; cwd?: string; events: AgentEvent[]; go: PageProps['go']
}) {
  const t = useT(), { toast } = useStore()
  const activePage = useActivePage()
  const panelRef = useRef<HTMLElement>(null)
  useWindowBarPanel(panelRef)
  const [tabs, setTabs] = useState<Tab[]>(() => [initialTab(store)])
  const [activeId, setActiveId] = useState(() => initialTab(store).id)
  const [expanded, setExpanded] = useState(false)
  const titleOf = (tab: Tab) => tab.title ?? (tab.kind === 'start' ? t('wb.start.title') : tab.kind === 'workspace' ? t('wb.start.files')
    : tab.kind === 'subagents' ? t('insp.tab.subagents') : tab.kind === 'files' ? t('wb.start.deliverables')
      : tab.kind === 'file' ? baseName(tab.path ?? '') : t(`wb.tabs.${tab.kind}`))
  const activeTab = tabs.find((tab) => tab.id === activeId) ?? tabs[0]
  const tabStateRef = useRef(tabs)
  const activeIdRef = useRef(activeId)
  tabStateRef.current = tabs
  activeIdRef.current = activeId

  const reveal = useCallback((tab: Tab) => {
    const current = tabStateRef.current
    if (!current.some((entry) => entry.id === tab.id) && current.length >= MAX_TABS) { toast(t('wb.tabs.limit')); return }
    setTabs((all) => all.some((entry) => entry.id === tab.id) ? all : [...all, tab])
    setActiveId(tab.id)
  }, [t, toast])
  const openStart = useCallback(() => { reveal({ id: 'start', kind: 'start' }); store.setTab('start') }, [reveal, store.setTab])
  const open = useCallback((kind: WorkbenchKind) => {
    const id = kind === 'browser' || kind === 'terminal' ? `${kind}-${crypto.randomUUID()}` : kind
    if (tabStateRef.current.length >= MAX_TABS && !tabStateRef.current.some((tab) => tab.id === id)) { toast(t('wb.tabs.limit')); return }
    // DSH's Start tab is a doorway: picking a tool replaces that Start, preserving all other resources.
    if (activeIdRef.current === 'start') {
      setTabs((all) => all.some((tab) => tab.id === id) ? all.filter((tab) => tab.id !== 'start')
        : all.map((tab) => tab.id === 'start' ? { id, kind } : tab))
      setActiveId(id)
    } else reveal({ id, kind })
    if (kind === 'workspace') store.openBrowser()
    store.setTab(kind === 'files' ? 'deliveries' : kind)
  }, [reveal, store.openBrowser, store.setTab, t, toast])

  // File and child-agent discoveries still use the existing owner-aware store. Each opened file becomes one tab.
  useEffect(() => {
    if (store.tab === 'subagents') reveal({ id: 'subagents', kind: 'subagents' })
    else if (store.tab === 'start') reveal({ id: 'start', kind: 'start' })
    else if (store.tab === 'workspace') reveal({ id: 'workspace', kind: 'workspace' })
    else if (store.tab === 'deliveries') reveal({ id: 'files', kind: 'files' })
    else if (store.tab === 'files' && store.activePath) reveal({ id: `file:${store.activePath}`, kind: 'file', path: store.activePath })
    else if (store.tab === 'files') reveal({ id: 'files', kind: 'files' })
  }, [store.tab, store.activePath, reveal]) // browser loading updates must not steal focus from another tab
  useEffect(() => {
    setTabs((all) => all.filter((tab) => tab.kind !== 'file' || store.files.some((file) => file.path === tab.path)))
  }, [store.files])

  const select = (tab: Tab) => {
    setActiveId(tab.id)
    if (tab.kind === 'file' && tab.path) store.setActiveFile(tab.path)
    else if (tab.kind !== 'file') store.setTab(tab.kind === 'files' ? 'deliveries' : tab.kind)
  }
  const close = (tab: Tab) => {
    const remaining = tabs.filter((entry) => entry.id !== tab.id)
    if (tab.kind === 'file' && tab.path) store.closeFile(tab.path)
    if (remaining.length === 0) { setTabs([{ id: 'start', kind: 'start' }]); setActiveId('start'); store.setTab('start'); return }
    setTabs(remaining)
    if (activeId === tab.id) {
      const next = remaining[Math.min(Math.max(0, tabs.findIndex((entry) => entry.id === tab.id) - 1), remaining.length - 1)]!
      select(next)
    }
  }
  const setTitle = useCallback((id: string, title: string) => {
    const safe = title.trim().slice(0, 100)
    if (safe) setTabs((all) => all.map((tab) => tab.id === id && tab.title !== safe ? { ...tab, title: safe } : tab))
  }, [])
  useEffect(() => {
    const label = document.getElementById(`wb-tab-${activeId}`)
    label?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId, store.visible])
  useEffect(() => {
    if (!activePage || !store.visible) return
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('input,textarea,[contenteditable=true]') || document.querySelector('[role=dialog]')) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        if (event.key.toLowerCase() === 'p') { event.preventDefault(); open('workspace') }
        else if (event.key.toLowerCase() === 't') { event.preventDefault(); open('browser') }
      }
      if (event.ctrlKey && event.key === '`') { event.preventDefault(); open('terminal') }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activePage, store.visible, open])

  const fileByPath = useMemo(() => new Map(store.files.map((file) => [file.path, file])), [store.files])
  if (engineRef !== undefined && engineRef !== '') {
    return <aside ref={panelRef} className={cx('cx-inspector wb-panel', expanded && 'wb-expanded')} data-testid="inspector-dsh-host"
      aria-label={t('insp.panel.label')} aria-hidden={!store.visible || undefined} inert={!store.visible}
      style={!store.visible ? { display: 'none' } : undefined}>
      <DshSidebar engineRef={engineRef} visible={store.visible} />
    </aside>
  }
  return <aside ref={panelRef} className={cx('cx-inspector wb-panel', expanded && 'wb-expanded')}
    data-testid={store.visible ? 'inspector' : undefined} data-tab={activeTab?.kind === 'file' || activeTab?.kind === 'workspace' ? 'files' : activeTab?.kind}
    aria-label={t('insp.panel.label')} aria-hidden={!store.visible || undefined} inert={!store.visible}
    style={!store.visible ? { display: 'none' } : undefined}>
    {store.visible && <>
      <WindowBarContent slot="panelTabs"><div className="wb-tabbar" role="tablist" aria-label={t('wb.tabs.label')}>
        {tabs.map((tab, index) => { const Icon = iconOf[tab.kind], title = titleOf(tab), selected = tab.id === activeTab?.id
          return <span key={tab.id} className={cx('wb-tab', selected && 'is-on')}>
            <button type="button" role="tab" id={`wb-tab-${tab.id}`} aria-selected={selected} aria-controls={`wb-body-${tab.id}`}
              tabIndex={selected ? 0 : -1} title={tab.path ?? title} className="wb-tab-label" onClick={() => select(tab)}
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
                select(tabs[next]!); document.getElementById(`wb-tab-${tabs[next]!.id}`)?.focus()
              }}><Icon size={15} aria-hidden /><span>{title}</span></button>
            <button type="button" className="wb-tab-close" title={t('wb.tabs.close', { name: title })} aria-label={t('wb.tabs.close', { name: title })} onClick={() => close(tab)}><X size={12} aria-hidden /></button>
          </span>
        })}
      </div></WindowBarContent>
      <WindowBarContent slot="panelTools">
        {!tabs.some((tab) => tab.kind === 'start') && <IconButton className="strip-action" size={16} icon={Plus} label={t('wb.tabs.new')} onClick={openStart} />}
        <IconButton className="strip-action wb-expand" size={16} icon={expanded ? Minimize : Maximize}
          label={t(expanded ? 'wb.panel.restore' : 'wb.panel.expand')} onClick={() => setExpanded((value) => !value)} />
      </WindowBarContent>
    </>}
    <div className="cx-inspector-body wb-body">
      {tabs.map((tab) => {
        const selected = tab.id === activeTab?.id
        const active = selected && activePage && store.visible
        const file = tab.path ? fileByPath.get(tab.path) : undefined
        return <div key={tab.id} id={`wb-body-${tab.id}`} role="tabpanel" aria-labelledby={`wb-tab-${tab.id}`} className="wb-tab-body"
          hidden={!selected} inert={!active} data-kind={tab.kind}>
          {tab.kind === 'start' ? <StartTab onOpen={open} />
            : tab.kind === 'workspace' ? <><p className="wb-workspace-note">{t('wb.workspace.hint')}</p><FileBrowser store={store} /></>
              : tab.kind === 'subagents' ? <SubagentsTab store={store} sessionId={sessionId} events={events} go={go} />
                : tab.kind === 'files' ? <FilesTab store={store} />
                  : tab.kind === 'file' ? file ? <FileDocument file={file} /> : null
                    : tab.kind === 'browser' ? <BrowserTab id={tab.id} active={active} initialUrl={tab.url} onTitle={(title) => setTitle(tab.id, title)}
                      onOpenRequested={(url) => reveal({ id: `browser-${crypto.randomUUID()}`, kind: 'browser', url })} />
                      : <TerminalTab sessionId={sessionId} deviceId={deviceId} cwd={cwd} visible={active} />}
        </div>
      })}
    </div>
  </aside>
}

export default Inspector
