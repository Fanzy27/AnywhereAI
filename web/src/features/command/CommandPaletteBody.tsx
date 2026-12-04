/**
 * Global Command Palette (`Cmd+K` / `Ctrl+K`) body. Loaded lazily and mounted only while the palette is open by the
 * thin `CommandPalette` wrapper, so its live hooks (projects, calendar sync) and item building never run while closed.
 * Combines local filtering (deferred, so typing never waits on it) with debounced (180ms) live
 * `GET /api/v1/search/global` results.
 */
import './command.css'
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Activity, ArrowRight, CheckSquare, Folder, Loader2, Moon, Play, Sun, Zap } from 'lucide-react'
import { CalendarDays, FileText, MessageCircle, Plus, Radio, RefreshCw, Search, X } from '../../ui/icons'
import type { PageId } from '../../lib/router'
import { useBreakpoint } from '../../lib/router'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { useLiveMode } from '../../lib/api'
import { useLiveProjects } from '../live/useLive'
import { parseSnippetSegments } from '../../lib/api/docBackend'
import { calendarSyncApi, useCalendarSync } from '../../lib/api/calendarSync'
import { openDailyDoc } from '../../lib/dailyDoc'
import { NOW } from '../../lib/clock'
import { docSync } from '../live/docSync'
import { errText } from '../live/errors'
import { isBot, isBuiltinWorkerBot } from '../chat/botUi'
import { Kbd, Overlay, cx } from '../../ui'
import {
  buildCommandItems,
  createImeGuard,
  createLatestSearchGate,
  cycleTheme,
  globalSearch,
  type CommandGroup,
  type CommandItem,
  type GlobalSearchResponse,
} from './commandModel'

function itemIcon(item: CommandItem) {
  if (item.group === 'nav') return <ArrowRight size={15} strokeWidth={1.8} aria-hidden />
  if (item.group === 'project') return <Folder size={15} strokeWidth={1.8} aria-hidden />
  if (item.group === 'session') return <MessageCircle size={15} strokeWidth={1.8} aria-hidden />
  if (item.group === 'doc') return <FileText size={15} strokeWidth={1.8} aria-hidden />
  if (item.group === 'task') return <Activity size={15} strokeWidth={1.8} aria-hidden />
  if (item.group === 'todo') return <CheckSquare size={15} strokeWidth={1.8} aria-hidden />
  if (item.group === 'event') return <CalendarDays size={15} strokeWidth={1.8} aria-hidden />
  if (item.group === 'source') return <Radio size={15} strokeWidth={1.8} aria-hidden />
  if (item.exec.kind === 'action') {
    switch (item.exec.action) {
      case 'new_chat': return <Plus size={15} strokeWidth={1.8} aria-hidden />
      case 'capture': return <Zap size={15} strokeWidth={1.8} aria-hidden />
      case 'today_journal': return <FileText size={15} strokeWidth={1.8} aria-hidden />
      case 'sync_calendars': return <RefreshCw size={15} strokeWidth={1.8} aria-hidden />
      case 'toggle_theme': return document.documentElement.dataset.theme === 'dark'
        ? <Sun size={15} strokeWidth={1.8} aria-hidden />
        : <Moon size={15} strokeWidth={1.8} aria-hidden />
      case 'stop_all': return <Play size={15} strokeWidth={1.8} aria-hidden />
    }
  }
  return <ArrowRight size={15} strokeWidth={1.8} aria-hidden />
}

export function CommandPaletteBody({ go }: { go: (page: PageId, param?: string) => void }) {
  const {
    commandOpen,
    setCommandOpen,
    setCaptureOpen,
    docs,
    documentBodies,
    putDocumentBody,
    sessions,
    agents,
    todos,
    events,
    sources,
    theme,
    setTheme,
    stopAll,
    toast,
  } = useStore()
  const t = useT()
  const lang = useLang()
  const live = useLiveMode()
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const projects = live ? liveProjects.data : []
  const bp = useBreakpoint()
  const calSync = useCalendarSync()
  const listId = useId()
  const [query, setQuery] = useState('')
  const [composing, setComposing] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const [remote, setRemote] = useState<GlobalSearchResponse | null>(null)
  const [searching, setSearching] = useState(false)
  const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const imeGuardRef = useRef(createImeGuard())
  const searchGateRef = useRef(createLatestSearchGate())

  useEffect(() => {
    if (commandOpen) {
      setQuery('')
      setComposing(false)
      setActiveIdx(0)
      setRemote(null)
      setSearching(false)
      searchGateRef.current.reset()
    } else {
      searchGateRef.current.reset()
    }
  }, [commandOpen])

  // Debounced live hub search (180ms) with AbortController + monotonic latest-wins race guard.
  // Pauses while a Chinese/CJK IME composition is active so intermediate pinyin never spams the server.
  useEffect(() => {
    const trimmed = query.trim()
    if (!commandOpen || !live || trimmed.length === 0) {
      searchGateRef.current.reset()
      setRemote(null)
      setSearching(false)
      return
    }
    if (composing) {
      searchGateRef.current.reset()
      setSearching(false)
      return
    }
    const ctrl = new AbortController()
    const token = searchGateRef.current.begin(trimmed)
    setSearching(true)
    const timer = window.setTimeout(() => {
      void globalSearch(trimmed, { limitPerType: 8, includeArchived: true, signal: ctrl.signal })
        .then((res) => {
          if (!ctrl.signal.aborted && searchGateRef.current.isCurrent(token, trimmed)) {
            setRemote(res)
            setSearching(false)
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted && searchGateRef.current.isCurrent(token, trimmed)) {
            setRemote(null)
            setSearching(false)
          }
        })
    }, 180)
    return () => {
      window.clearTimeout(timer)
      ctrl.abort()
    }
  }, [commandOpen, live, query, composing])

  const resolvedTheme: 'light' | 'dark' =
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'

  // Local filtering scans every doc/session/todo; render it from a deferred query so keystrokes paint first.
  const listQuery = useDeferredValue(query)
  const built = useMemo(
    () =>
      buildCommandItems({
        query: listQuery,
        lang,
        t,
        live,
        docs,
        documentBodies,
        sessions,
        agents,
        projects,
        todos,
        events,
        sources,
        resolvedTheme,
        calendarAccountCount: calSync.accounts.length,
        remote,
      }),
    [listQuery, lang, t, live, docs, documentBodies, sessions, agents, projects, todos, events, sources, resolvedTheme, calSync.accounts.length, remote],
  )

  useEffect(() => {
    setActiveIdx(0)
  }, [listQuery])

  const safeIdx = built.items.length > 0 ? Math.min(activeIdx, built.items.length - 1) : -1
  const activeItem = safeIdx >= 0 ? built.items[safeIdx] : undefined

  useEffect(() => {
    if (!activeItem) return
    rowRefs.current[activeItem.id]?.scrollIntoView({ block: 'nearest' })
  }, [activeItem])

  const runSyncCalendars = useCallback(async () => {
    if (!live) {
      go('calendar', 'sync')
      return
    }
    const activeAccounts = calSync.accounts.filter((a) => !a.paused)
    if (activeAccounts.length === 0) {
      toast(t('cmd.syncNone'))
      go('calendar', 'sync')
      return
    }
    let added = 0
    let updated = 0
    try {
      for (const acc of activeAccounts) {
        const res = await calendarSyncApi.syncNow(acc.id)
        added += res.created
        updated += res.updated
      }
      toast(t('cmd.syncDone', { n: activeAccounts.length, added, updated }), { tone: 'ok' })
    } catch (e) {
      const code = e instanceof Error && 'code' in e ? String((e as { code: unknown }).code) : 'E_NETWORK'
      toast(t('cmd.syncFailed', { error: errText(t, code) }), { tone: 'danger' })
    } finally {
      await Promise.allSettled([calSync.refresh(), docSync.hydrate()])
    }
  }, [live, calSync, go, toast, t])

  const execute = useCallback(
    (item: CommandItem) => {
      setCommandOpen(false)
      if (item.exec.kind === 'nav') {
        go(item.exec.page, item.exec.param)
        return
      }
      switch (item.exec.action) {
        case 'new_chat': {
          const def =
            agents.find((a) => !isBuiltinWorkerBot(a) && a.kind === 'super')
            ?? agents.find((a) => !isBuiltinWorkerBot(a) && a.state !== 'offline')
            ?? agents.find((a) => !isBuiltinWorkerBot(a))
          if (!def) go('chat')
          else if (isBot(def)) go('chat', def.id)
          else go('chat', `new~${def.id}`)
          return
        }
        case 'capture':
          setCaptureOpen(true)
          return
        case 'today_journal':
          openDailyDoc(live ? new Date() : NOW, { docs, putDocumentBody, go, lang })
          return
        case 'sync_calendars':
          void runSyncCalendars()
          return
        case 'toggle_theme':
          setTheme(cycleTheme(theme, resolvedTheme))
          return
        case 'stop_all':
          stopAll()
          return
      }
    },
    [setCommandOpen, go, agents, setCaptureOpen, live, docs, putDocumentBody, lang, runSyncCalendars, setTheme, theme, resolvedTheme, stopAll],
  )

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && imeGuardRef.current.shouldBlockEscape(e)) {
      e.stopPropagation()
      e.nativeEvent.stopPropagation()
      return
    }
    if (imeGuardRef.current.shouldBlockKey(e)) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (built.items.length > 0) setActiveIdx((i) => (i + 1) % built.items.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (built.items.length > 0) setActiveIdx((i) => (i - 1 + built.items.length) % built.items.length)
    } else if (e.key === 'Enter') {
      if (!activeItem) return
      e.preventDefault()
      execute(activeItem)
    }
  }

  const grouped = useMemo(() => {
    const byGroup = new Map<CommandGroup, { item: CommandItem; flatIdx: number }[]>()
    built.items.forEach((item, flatIdx) => {
      const list = byGroup.get(item.group) ?? []
      list.push({ item, flatIdx })
      byGroup.set(item.group, list)
    })
    return built.groups.map((g) => ({ group: g, rows: byGroup.get(g) ?? [] }))
  }, [built])

  return (
    <Overlay open={commandOpen} onClose={() => setCommandOpen(false)} wide ariaLabel={t('cmd.title')}>
      <div className="cmd-wrap">
        <div className="cmd-input-row">
          <Search size={17} strokeWidth={1.8} className="cmd-search-ic" aria-hidden />
          <input
            data-autofocus
            className="cmd-input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeItem ? `cmd-opt-${activeItem.id}` : undefined}
            aria-label={t('shell.search')}
            placeholder={t('cmd.placeholder')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={() => { imeGuardRef.current.onCompositionStart(); setComposing(true) }}
            onCompositionEnd={() => { imeGuardRef.current.onCompositionEnd(); setComposing(false) }}
            onKeyDown={onInputKeyDown}
          />
          {searching && <Loader2 size={15} className="cmd-spin" aria-label={t('cmd.searching')} />}
          {query && (
            <button type="button" className="cmd-clear" onClick={() => setQuery('')} aria-label={t('common.close')}>
              <X size={15} strokeWidth={1.9} aria-hidden />
            </button>
          )}
          {bp === 'phone' && !query && (
            <button type="button" className="cmd-clear" onClick={() => setCommandOpen(false)} aria-label={t('common.close')}>
              <X size={16} strokeWidth={1.9} aria-hidden />
            </button>
          )}
        </div>

        <div id={listId} className="cmd-list" role="listbox" aria-label={t('cmd.title')}>
          {built.items.length === 0 ? (
            <div className="cmd-empty">{t('cmd.none')}</div>
          ) : (
            grouped.map(({ group, rows }) => (
              <div key={group} className="cmd-group" role="group" aria-label={t(`cmd.group.${group}`)}>
                <div className="cmd-group-h">
                  <span>{t(`cmd.group.${group}`)}</span>
                  {group === 'doc' && built.docsMode && listQuery.trim() && (
                    <span className="cmd-mode-pill">{t(`cmd.mode.${built.docsMode}`)}</span>
                  )}
                </div>
                {rows.map(({ item, flatIdx }) => {
                  const active = flatIdx === safeIdx
                  const segs = item.snippet ? parseSnippetSegments(item.snippet, listQuery) : []
                  return (
                    <button
                      key={item.id}
                      id={`cmd-opt-${item.id}`}
                      ref={(el) => { rowRefs.current[item.id] = el }}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={cx('cmd-row', active && 'is-active')}
                      onMouseEnter={() => setActiveIdx(flatIdx)}
                      onClick={() => execute(item)}
                    >
                      <span className="cmd-row-ic">{itemIcon(item)}</span>
                      <span className="cmd-row-main">
                        <span className="cmd-row-title-line">
                          <span className="cmd-row-title">{item.title}</span>
                          {item.badge && <span className="cmd-row-badge">{item.badge}</span>}
                        </span>
                        {item.subtitle && <span className="cmd-row-sub">{item.subtitle}</span>}
                        {segs.length > 0 && (
                          <span className="cmd-row-snippet">
                            {segs.map((s, i) => (s.hit ? <mark key={i} className="cmd-hl">{s.text}</mark> : <span key={i}>{s.text}</span>))}
                          </span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>

        <div className="cmd-foot" aria-hidden>
          <span><Kbd className="kbd-always">↑↓</Kbd> {t('cmd.hint.navigate')}</span>
          <span><Kbd className="kbd-always">↵</Kbd> {t('cmd.hint.open')}</span>
          <span><Kbd className="kbd-always">Esc</Kbd> {t('cmd.hint.close')}</span>
        </div>
      </div>
    </Overlay>
  )
}
