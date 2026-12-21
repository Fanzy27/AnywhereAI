/**
 * Global Command Palette (`Cmd+K` / `Ctrl+K`) body. Loaded lazily and mounted only while the palette is open by the
 * thin `CommandPalette` wrapper, so its live hooks (projects, calendar sync) and item building never run while closed.
 * Combines local filtering (deferred, so typing never waits on it) with debounced (180ms) live
 * `GET /api/v1/search/global` results, scope filters (`types`), recent searches/docs, slow/error feedback, and
 * keyboard-navigable zero-result fallbacks.
 */
import './command.css'
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Activity, AlertTriangle, ArrowRight, Bot, CheckSquare, Clock, Folder, Loader2, Moon, Play, Settings, Sun, Zap } from 'lucide-react'
import { CalendarDays, FileText, MessageCircle, Plus, Radio, RefreshCw, Search, X } from '../../ui/icons'
import type { GoOptions, PageId } from '../../lib/router'
import { useBreakpoint } from '../../lib/router'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { useLiveMode } from '../../lib/api'
import { useDemoMode } from '../../lib/api/hub'
import { BODIES } from '../../kernel/demoDocs'
import { usePluginEnabled, useUiContributions } from '../../kernel/uiRegistry'
import { useLiveProjects } from '../live/useLive'
import { parseSnippetSegments } from '../../lib/api/docBackend'
import { calendarSyncApi, useCalendarSync } from '../../lib/api/calendarSync'
import { openDailyDoc } from '../../lib/dailyDoc'
import { NOW } from '../../lib/clock'
import { docSync } from '../live/docSync'
import { errText } from '../live/errors'
import { findLatestAgentSession, isBot, isBuiltinWorkerBot } from '../chat/botUi'
import { CHIEF_SESSION, prefillDraft } from '../chat/prefill'
import { uniqueDocPath } from '../../kernel/docPrimitives'
import { Kbd, Overlay, cx } from '../../ui'
import {
  COMMAND_SCOPES,
  buildCommandItems,
  clearRecentSearches,
  createImeGuard,
  createLatestSearchGate,
  cycleTheme,
  globalSearch,
  loadRecentDocVisits,
  loadRecentSearches,
  recordRecentDocVisit,
  recordRecentSearch,
  remoteTypesForScope,
  type CommandGroup,
  type CommandItem,
  type CommandScope,
  type GlobalSearchResponse,
} from './commandModel'

function itemIcon(item: CommandItem) {
  if (item.group === 'nav') return <ArrowRight size={15} strokeWidth={1.8} aria-hidden />
  if (item.group === 'settings') return <Settings size={15} strokeWidth={1.8} aria-hidden />
  if (item.group === 'bot') return <Bot size={15} strokeWidth={1.8} aria-hidden />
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
      case 'create_doc': return <Plus size={15} strokeWidth={1.8} aria-hidden />
      case 'ask_chief': return <MessageCircle size={15} strokeWidth={1.8} aria-hidden />
      case 'clear_scope': return <Search size={15} strokeWidth={1.8} aria-hidden />
    }
  }
  return <ArrowRight size={15} strokeWidth={1.8} aria-hidden />
}

export function CommandPaletteBody({ go }: { go: (page: PageId, param?: string, opts?: GoOptions) => void }) {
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
  const demo = useDemoMode()
  const effectiveDocumentBodies = useMemo(
    () => (demo ? { ...BODIES[lang], ...documentBodies } : documentBodies),
    [demo, lang, documentBodies],
  )
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const projects = live ? liveProjects.data : []
  const bp = useBreakpoint()
  const calSync = useCalendarSync()
  const listId = useId()
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<CommandScope>('all')
  const [composing, setComposing] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const [remote, setRemote] = useState<GlobalSearchResponse | null>(null)
  const [searching, setSearching] = useState(false)
  const [slowSearch, setSlowSearch] = useState(false)
  const [remoteError, setRemoteError] = useState<string | null>(null)
  const [retrySeq, setRetrySeq] = useState(0)
  const [recentVisits, setRecentVisits] = useState<Record<string, number>>(() => loadRecentDocVisits())
  const [recentQueries, setRecentQueries] = useState<string[]>(() => loadRecentSearches())
  const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const inputRef = useRef<HTMLInputElement>(null)
  const imeGuardRef = useRef(createImeGuard())
  const searchGateRef = useRef(createLatestSearchGate())

  useEffect(() => {
    if (commandOpen) {
      setQuery('')
      setScope('all')
      setComposing(false)
      setActiveIdx(0)
      setRemote(null)
      setSearching(false)
      setSlowSearch(false)
      setRemoteError(null)
      setRecentVisits(loadRecentDocVisits())
      setRecentQueries(loadRecentSearches())
      searchGateRef.current.reset()
    } else {
      searchGateRef.current.reset()
    }
  }, [commandOpen])

  const remoteTypes = useMemo(() => remoteTypesForScope(scope), [scope])

  // Debounced live hub search (180ms) with AbortController + monotonic latest-wins race guard.
  // Pauses while a Chinese/CJK IME composition is active so intermediate pinyin never spams the server.
  useEffect(() => {
    const trimmed = query.trim()
    if (!commandOpen || !live || trimmed.length === 0 || remoteTypes === null) {
      searchGateRef.current.reset()
      setRemote(null)
      setSearching(false)
      setSlowSearch(false)
      setRemoteError(null)
      return
    }
    if (composing) {
      searchGateRef.current.reset()
      setSearching(false)
      setSlowSearch(false)
      return
    }
    const ctrl = new AbortController()
    const token = searchGateRef.current.begin(`${scope}:${trimmed}`)
    setSearching(true)
    setSlowSearch(false)
    setRemoteError(null)
    const slowTimer = window.setTimeout(() => {
      if (!ctrl.signal.aborted && searchGateRef.current.isCurrent(token, `${scope}:${trimmed}`)) {
        setSlowSearch(true)
      }
    }, 900)
    const timer = window.setTimeout(() => {
      void globalSearch(trimmed, {
        limitPerType: scope === 'all' ? 8 : 16,
        includeArchived: true,
        ...(remoteTypes.length > 0 ? { types: remoteTypes } : {}),
        signal: ctrl.signal,
      })
        .then((res) => {
          if (!ctrl.signal.aborted && searchGateRef.current.isCurrent(token, `${scope}:${trimmed}`)) {
            setRemote(res)
            setSearching(false)
            setSlowSearch(false)
            setRemoteError(null)
          }
        })
        .catch((err) => {
          if (!ctrl.signal.aborted && searchGateRef.current.isCurrent(token, `${scope}:${trimmed}`)) {
            const code = err instanceof Error && 'code' in err ? String((err as { code: unknown }).code) : 'E_NETWORK'
            setRemote(null)
            setSearching(false)
            setSlowSearch(false)
            setRemoteError(code)
          }
        })
    }, 180)
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(slowTimer)
      ctrl.abort()
    }
  }, [commandOpen, live, query, scope, remoteTypes, composing, retrySeq])

  const resolvedTheme: 'light' | 'dark' =
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'

  const uiContrib = useUiContributions()
  const docsEnabled = usePluginEnabled('anywhere.docs')
  const dailyEnabled = usePluginEnabled('anywhere.daily')
  const visibleScopes = useMemo(
    () => COMMAND_SCOPES.filter((sc) => (sc !== 'doc' || docsEnabled) && (sc !== 'todo' || dailyEnabled)),
    [docsEnabled, dailyEnabled],
  )
  useEffect(() => {
    if (!visibleScopes.includes(scope)) setScope('all')
  }, [visibleScopes, scope])
  // Local filtering scans every doc/session/todo; render it from a deferred query so keystrokes paint first.
  const listQuery = useDeferredValue(query)
  const built = useMemo(
    () =>
      buildCommandItems({
        query: listQuery,
        scope,
        lang,
        t,
        live,
        docs,
        documentBodies: effectiveDocumentBodies,
        recentDocVisits: recentVisits,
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
    [listQuery, scope, lang, t, live, docs, effectiveDocumentBodies, recentVisits, sessions, agents, projects, todos, events, sources, resolvedTheme, calSync.accounts.length, remote, uiContrib],
  )

  const trimmedQuery = query.trim()
  const isWaitingRemote = Boolean(live && trimmedQuery && remoteTypes !== null && !composing && searching)

  // Keyboard-navigable fallback items when search finishes with zero hits.
  const fallbackItems = useMemo<CommandItem[]>(() => {
    if (!trimmedQuery || built.items.length > 0 || isWaitingRemote) return []
    const out: CommandItem[] = []
    if (scope !== 'all') {
      out.push({
        id: 'fallback:all-scope',
        group: 'action',
        title: t('cmd.fallback.allScope', { query: trimmedQuery }),
        score: 3,
        exec: { kind: 'action', action: 'clear_scope' },
      })
    }
    if (docsEnabled) {
      out.push({
        id: 'fallback:create-doc',
        group: 'action',
        title: t('cmd.fallback.createDoc', { query: trimmedQuery }),
        subtitle: t('cmd.fallback.createDocSub'),
        score: 2,
        exec: { kind: 'action', action: 'create_doc', payload: trimmedQuery },
      })
    }
    out.push({
      id: 'fallback:ask-chief',
      group: 'action',
      title: t('cmd.fallback.askChief', { query: trimmedQuery }),
      subtitle: t('cmd.fallback.askChiefSub'),
      score: 1,
      exec: { kind: 'action', action: 'ask_chief', payload: trimmedQuery },
    })
    return out
  }, [trimmedQuery, built.items.length, isWaitingRemote, scope, docsEnabled, t])

  const selectableItems = built.items.length > 0 ? built.items : fallbackItems

  useEffect(() => {
    setActiveIdx(0)
  }, [listQuery, scope])

  const safeIdx = selectableItems.length > 0 ? Math.min(activeIdx, selectableItems.length - 1) : -1
  const activeItem = safeIdx >= 0 ? selectableItems[safeIdx] : undefined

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
      if (item.exec.kind === 'action' && item.exec.action === 'clear_scope') {
        setScope('all')
        setActiveIdx(0)
        inputRef.current?.focus()
        return
      }
      if (query.trim()) {
        setRecentQueries(recordRecentSearch(query))
      }
      setCommandOpen(false)
      if (item.exec.kind === 'bot') {
        go('chat', item.exec.sessionId ?? item.exec.agentId)
        return
      }
      if (item.exec.kind === 'nav') {
        if (item.exec.page === 'docs' && item.exec.param) {
          recordRecentDocVisit(item.exec.param)
        }
        go(item.exec.page, item.exec.param, item.exec.query ? { query: item.exec.query } : undefined)
        return
      }
      switch (item.exec.action) {
        case 'new_chat': {
          const def =
            agents.find((a) => !isBuiltinWorkerBot(a) && a.kind === 'super')
            ?? agents.find((a) => !isBuiltinWorkerBot(a) && a.state !== 'offline')
            ?? agents.find((a) => !isBuiltinWorkerBot(a))
          if (!def) go('chat')
          else if (isBot(def)) {
            const s = findLatestAgentSession(def, sessions)
            go('chat', s?.id ?? def.primarySessionId ?? def.id)
          } else go('chat', `new~${def.id}`)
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
        case 'shortcuts':
          window.dispatchEvent(new CustomEvent('anywhereai:open-shortcuts'))
          return
        case 'stop_all':
          stopAll()
          return
        case 'create_doc': {
          const title = (item.exec.payload ?? query).trim() || (lang === 'zh' ? '未命名文档' : 'Untitled')
          const taken = new Set(Object.keys(effectiveDocumentBodies))
          const newPath = uniqueDocPath('inbox', title, taken)
          putDocumentBody(newPath, `# ${title}\n\n`)
          recordRecentDocVisit(newPath)
          go('docs', newPath)
          return
        }
        case 'ask_chief': {
          const prompt = (item.exec.payload ?? query).trim()
          const chief = agents.find((a) => !isBuiltinWorkerBot(a) && a.kind === 'super')
          const chiefSession = chief ? findLatestAgentSession(chief, sessions) : undefined
          const targetSid = live ? (chiefSession?.id ?? chief?.primarySessionId ?? CHIEF_SESSION) : CHIEF_SESSION
          if (prompt) prefillDraft(targetSid, prompt)
          go('chat', targetSid)
          return
        }
      }
    },
    [query, setCommandOpen, go, agents, sessions, setCaptureOpen, live, docs, effectiveDocumentBodies, putDocumentBody, lang, runSyncCalendars, setTheme, theme, resolvedTheme, stopAll],
  )

  const cycleScope = useCallback((dir: 1 | -1) => {
    setScope((cur) => {
      const idx = visibleScopes.indexOf(cur)
      const base = idx >= 0 ? idx : 0
      return visibleScopes[(base + dir + visibleScopes.length) % visibleScopes.length]!
    })
  }, [visibleScopes])

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && imeGuardRef.current.shouldBlockEscape(e)) {
      e.stopPropagation()
      e.nativeEvent.stopPropagation()
      return
    }
    if (imeGuardRef.current.shouldBlockKey(e)) return
    if (e.key === 'Tab') {
      e.preventDefault()
      cycleScope(e.shiftKey ? -1 : 1)
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (selectableItems.length > 0) setActiveIdx((i) => (i + 1) % selectableItems.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (selectableItems.length > 0) setActiveIdx((i) => (i - 1 + selectableItems.length) % selectableItems.length)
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
      <div className="cmd-wrap" data-testid="command-palette">
        <div className="cmd-input-row">
          <Search size={17} strokeWidth={1.8} className="cmd-search-ic" aria-hidden />
          <input
            ref={inputRef}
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
          {isWaitingRemote && <Loader2 size={15} className="cmd-spin" aria-label={t('cmd.searching')} />}
          {query && (
            <button type="button" className="cmd-clear" onClick={() => { setQuery(''); inputRef.current?.focus() }} aria-label={t('common.close')}>
              <X size={15} strokeWidth={1.9} aria-hidden />
            </button>
          )}
          {bp === 'phone' && !query && (
            <button type="button" className="cmd-clear" onClick={() => setCommandOpen(false)} aria-label={t('common.close')}>
              <X size={16} strokeWidth={1.9} aria-hidden />
            </button>
          )}
        </div>

        <div className="cmd-scopes" role="tablist" aria-label={t('cmd.scope.label')}>
          {visibleScopes.map((sc) => {
            const active = scope === sc
            return (
              <button
                key={sc}
                type="button"
                role="tab"
                aria-selected={active}
                className={cx('cmd-scope-pill', active && 'is-active')}
                data-scope={sc}
                onClick={() => { setScope(sc); inputRef.current?.focus() }}
              >
                {t(`cmd.scope.${sc}`)}
              </button>
            )
          })}
        </div>

        {!trimmedQuery && recentQueries.length > 0 && (
          <div className="cmd-recent-bar">
            <span className="cmd-recent-label"><Clock size={12} aria-hidden />{t('cmd.recentSearches')}</span>
            <div className="cmd-recent-chips">
              {recentQueries.map((rq) => (
                <button
                  key={rq}
                  type="button"
                  className="cmd-recent-chip"
                  onClick={() => { setQuery(rq); inputRef.current?.focus() }}
                >
                  {rq}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="cmd-recent-clear"
              onClick={() => { clearRecentSearches(); setRecentQueries([]) }}
            >
              {t('cmd.clearRecent')}
            </button>
          </div>
        )}

        {remoteError && trimmedQuery && (
          <div className="cmd-status-bar is-warn" role="status">
            <AlertTriangle size={13} aria-hidden />
            <span>{t('cmd.searchFailed', { error: errText(t, remoteError) })}</span>
            <button type="button" className="cmd-status-retry" onClick={() => setRetrySeq((n) => n + 1)}>
              {t('cmd.retry')}
            </button>
          </div>
        )}

        {isWaitingRemote && built.items.length > 0 && (
          <div className="cmd-status-bar" role="status">
            <Loader2 size={12} className="cmd-spin" aria-hidden />
            <span>{slowSearch ? t('cmd.searchingSlow') : t('cmd.searchingMore')}</span>
          </div>
        )}

        <div id={listId} className="cmd-list" role="listbox" aria-label={t('cmd.title')}>
          {built.items.length === 0 ? (
            isWaitingRemote ? (
              <div className="cmd-loading" role="status">
                <Loader2 size={18} className="cmd-spin" aria-hidden />
                <span>{slowSearch ? t('cmd.searchingSlow') : t('cmd.searching')}</span>
              </div>
            ) : (
              <div className="cmd-empty-wrap">
                <div className="cmd-empty">
                  {trimmedQuery
                    ? (scope === 'all'
                        ? t('cmd.noneQuery', { query: trimmedQuery })
                        : t('cmd.noneInScope', { scope: t(`cmd.scope.${scope}`), query: trimmedQuery }))
                    : t('cmd.none')}
                </div>
                {fallbackItems.length > 0 && (
                  <div className="cmd-fallbacks">
                    {fallbackItems.map((item, idx) => {
                      const active = idx === safeIdx
                      return (
                        <button
                          key={item.id}
                          id={`cmd-opt-${item.id}`}
                          ref={(el) => { rowRefs.current[item.id] = el }}
                          type="button"
                          role="option"
                          aria-selected={active}
                          className={cx('cmd-row', active && 'is-active')}
                          onMouseEnter={() => setActiveIdx(idx)}
                          onClick={() => execute(item)}
                        >
                          <span className="cmd-row-ic">{itemIcon(item)}</span>
                          <span className="cmd-row-main">
                            <span className="cmd-row-title-line">
                              <span className="cmd-row-title">{item.title}</span>
                            </span>
                            {item.subtitle && <span className="cmd-row-sub">{item.subtitle}</span>}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )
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
          <span><Kbd className="kbd-always">Tab</Kbd> {t('cmd.hint.scope')}</span>
          <span><Kbd className="kbd-always">↵</Kbd> {t('cmd.hint.open')}</span>
          <span><Kbd className="kbd-always">Esc</Kbd> {t('cmd.hint.close')}</span>
        </div>
      </div>
    </Overlay>
  )
}
