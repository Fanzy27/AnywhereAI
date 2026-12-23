/**
 * Unified Multi-Tab Right Sidebar for ALL agents (DSH, Chief, Claude, Codex, 17 ACP) & Inbox.
 *
 * Scheme B (Changes integrated inside Files, no permanent pinned Changes tab):
 * - Single top pill tab strip integrated into the frameless window titlebar slot (`panelTabs`) + `+` button.
 * - Every opened view (Files / File preview / Changes / Terminal / Browser / Subagents / New Tab) is
 *   a top-level tab; eliminates nested secondary pill bars in both Files and Browser.
 * - Clicking `+` opens a lightweight Launcher tab with a smart omnibox (file search / `/path` / URL)
 *   and quick-launch cards to choose what to open inside that tab.
 * - Keeps mounted Terminal PTYs and native Electron Browser WebContentsViews alive while their tabs stay open.
 */
import {
  AlertCircle,
  BookOpen,
  Copy,
  ExternalLink,
  Eye,
  Files,
  FolderOpen,
  FolderSearch,
  GitBranch,
  Loader2,
  Maximize2,
  Minimize2,
  PackageCheck,
  Plus,
  Search,
  Sparkles,
  TerminalSquare,
} from 'lucide-react'
import { Bot, Globe, X } from '../../ui/icons'
import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { useWindowBarPanel, WindowBarContent } from '../../shell/WindowBar'
import { useActivePage } from '../../lib/active'
import { useLang, useT } from '../../lib/i18n'
import { copyText } from '../../lib/clipboard'
import { useFileReveal } from '../../lib/fileReveal'
import { resolveRevealTargetPath } from '../../lib/fileRevealModel'
import { relTime } from '../../lib/format'
import { openExternal } from '../../lib/native'
import { formatShortcut } from '../../lib/platform'
import { useStore } from '../../lib/store'
import { IconButton, cx } from '../../ui'
import type { PageProps } from '../../App'
import type { AgentEvent } from '../../lib/agentEvents'
import { baseName, entryStatus, type FileOpenRequest } from './model'
import { FileTypeIcon } from './fileIcons'
import { FileContextMenu, type FileContextMenuItem, type FileContextMenuState } from './FileContextMenu'
import { buildArtifactMenuDescriptors, buildWorkspaceTabMenuDescriptors } from './fileContextMenuModel'
import { deriveSessionArtifacts, formatArtifactKindLabel } from './sessionArtifacts'
import { formatFileBytes } from './viewers/fileKind'
import { FilesTab } from './FilesTab'
import { SubagentsTab } from './SubagentsTab'
import { AcceptanceTab } from './AcceptanceTab'
import { BotInfoTab, type BotInfoContext } from './BotInfoTab'
import { BrowserTab, type BrowserTabStateUpdate } from './BrowserTab'
import { browserTabLabel, sanitizeBrowserUrl } from './browserTabs'
import {
  readSessionBrowserTabs,
  readSessionInspectorUi,
  readSessionWorkspaceTabs,
  writeSessionWorkspaceTabs,
} from './fileSessionStore'
// xterm (~290 KB) loads only when a terminal tab is first opened, not with every chat page (phones never open it).
const TerminalTab = lazy(() => import('./TerminalTab').then((m) => ({ default: m.TerminalTab })))
import { openFileKey, type InspectorStore, type InspectorTab } from './useInspector'
import {
  MAX_TERMINAL_TABS,
  MAX_WORKSPACE_TABS,
  addLauncherTab,
  canFileGoBack,
  canFileGoForward,
  closeOtherWorkspaceTabs,
  closeWorkspaceTab,
  convertTabTo,
  currentFileEntry,
  inspectorTabOf,
  openBrowserWorkspaceTab,
  openChangesWorkspaceTab,
  openFileWorkspaceTab,
  openFilesHubWorkspaceTab,
  openNewTerminalWorkspaceTab,
  openSingletonWorkspaceTab,
  pruneClosedFileFromWorkspaceTabs,
  pushFileTabEntry,
  sanitizeWorkspaceTabs,
  selectWorkspaceTab,
  setFileTabTreeOpen,
  stepFileTabHistory,
  updateBrowserWorkspaceTab,
  type FileHistoryEntry,
  type WorkspaceTab,
  type WorkspaceTabsState,
} from './workspaceTabs'
import './workbench.css'

const ALL_TABS: readonly InspectorTab[] = ['files', 'changes', 'subagents', 'terminal', 'browser', 'acceptance', 'info']
const URL_HINT_RE = /^(?:https?:\/\/|localhost(?::\d+)?(?:\/|$)|127\.0\.0\.1(?::\d+)?(?:\/|$)|(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/|$))/i

function looksLikePath(raw: string): boolean {
  const s = raw.trim()
  return s.startsWith('/') || s.startsWith('~') || s.startsWith('./') || s.startsWith('../')
}

function looksLikeUrl(raw: string): string | null {
  const s = raw.trim()
  if (!s || looksLikePath(s) || !URL_HINT_RE.test(s)) return null
  return sanitizeBrowserUrl(s)
}

function hydrateSessionWorkspace(
  store: InspectorStore,
  sessionId: string,
  allowedTabs: readonly InspectorTab[],
): WorkspaceTabsState {
  const saved = readSessionWorkspaceTabs(store.cacheKey)
  const activeFile = store.activePath
    ? store.files.find((f) => openFileKey(f) === store.activePath)
    : undefined
  const legacyBrowser = readSessionBrowserTabs(store.cacheKey)?.tabs
  const base = sanitizeWorkspaceTabs(saved, {
    sessionId,
    initialTab: store.tab,
    allowedTabs,
    activeFile: activeFile
      ? { fileKey: openFileKey(activeFile), path: activeFile.path, ...(activeFile.title ? { title: activeFile.title } : {}) }
      : null,
    legacyBrowserTabs: legacyBrowser,
  })
  if (store.tab === 'subagents' && store.subagentReq && allowedTabs.includes('subagents')) {
    return openSingletonWorkspaceTab(base, sessionId, 'subagents').state
  }
  if (store.tab === 'acceptance' && store.acceptanceReq && allowedTabs.includes('acceptance')) {
    return openSingletonWorkspaceTab(base, sessionId, 'acceptance').state
  }
  if (store.tab === 'info' && store.infoReq > 0 && allowedTabs.includes('info')) {
    return openSingletonWorkspaceTab(base, sessionId, 'info').state
  }
  return base
}

interface LauncherMenuTarget {
  path: string
  presentedKey?: string
  deviceId?: string
  deviceName?: string
  attachmentId?: string
  title?: string
}

interface WorkspaceLauncherProps {
  store: InspectorStore
  events: AgentEvent[]
  cwd?: string
  allowFiles: boolean
  allowChanges: boolean
  allowTerminal: boolean
  allowBrowser: boolean
  allowSubagents: boolean
  allowAcceptance: boolean
  pendingAcceptancesCount: number
  runningSubagents: number
  focusTick: number
  fileReveal: ReturnType<typeof useFileReveal>
  onPickFiles: (opts?: { treeOpen?: boolean }) => void
  onPickTerminal: () => void
  onPickBrowser: (url?: string) => void
  onPickSubagents: () => void
  onPickAcceptance: () => void
  onPickFile: (req: FileOpenRequest, opts?: { newTab?: boolean }) => void
  onPickPresented: (keyOrPath: string, opts?: { newTab?: boolean }) => void
  onJumpPath: (path: string) => void
  onOpenArtifactMenu: (item: LauncherMenuTarget, ev: ReactMouseEvent) => void
}

function formatArtifactTimestamp(ts: number | undefined, lang: 'zh' | 'en'): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  try {
    return relTime(new Date(ts).toISOString(), lang)
  } catch {
    return ''
  }
}

function WorkspaceLauncher({
  store,
  events,
  cwd,
  allowFiles,
  allowChanges,
  allowTerminal,
  allowBrowser,
  allowSubagents,
  allowAcceptance,
  pendingAcceptancesCount,
  runningSubagents,
  focusTick,
  fileReveal,
  onPickFiles,
  onPickTerminal,
  onPickBrowser,
  onPickSubagents,
  onPickAcceptance,
  onPickFile,
  onPickPresented,
  onJumpPath,
  onOpenArtifactMenu,
}: WorkspaceLauncherProps) {
  const t = useT()
  const lang = useLang()
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [focusTick])

  const trimmed = query.trim()
  const urlCandidate = allowBrowser ? looksLikeUrl(trimmed) : null
  const isPath = allowFiles && looksLikePath(trimmed)

  const dirCache = readSessionInspectorUi(store.cacheKey).explorer?.dirCache

  const sessionArtifacts = useMemo(
    () => (allowFiles
      ? deriveSessionArtifacts({
          events,
          presented: store.presented,
          changes: store.changes,
          openFiles: store.files,
          dirCache,
          cwd,
        })
      : []),
    [allowFiles, events, store.presented, store.changes, store.files, dirCache, cwd],
  )

  const recentOpenFiles = useMemo(() => {
    if (!allowFiles) return []
    const cleanRoot = cwd && cwd !== '.' && cwd !== '/' ? cwd.replace(/[\\/]+$/, '') : ''
    const relOf = (p: string) => {
      if (!cleanRoot) return p
      return p.startsWith(`${cleanRoot}/`) || p.startsWith(`${cleanRoot}\\`) ? p.slice(cleanRoot.length + 1) : p
    }
    const seen = new Set<string>()
    const out: Array<{
      key: string
      path: string
      absolutePath: string
      name: string
      hint: string
      byteSize?: number
      at: number
      deviceId?: string
      deviceName?: string
      attachmentId?: string
      title?: string
    }> = []
    for (const f of [...store.files].sort((a, b) => b.at - a.at)) {
      const fk = openFileKey(f)
      if (seen.has(fk)) continue
      seen.add(fk)
      const abs = (f.attachmentId && !f.deviceId) ? f.path : (resolveRevealTargetPath(f.path, cwd) || f.path)
      out.push({
        key: fk,
        path: f.path,
        absolutePath: abs,
        name: f.title?.trim() || baseName(f.path),
        hint: f.deviceName ? `${f.deviceName} · ${abs}` : relOf(abs),
        ...(f.byteSize !== undefined && f.byteSize > 0 ? { byteSize: f.byteSize } : {}),
        at: f.at,
        deviceId: f.deviceId,
        deviceName: f.deviceName,
        attachmentId: f.attachmentId,
        title: f.title,
      })
    }
    return out
  }, [allowFiles, cwd, store.files])

  const omniboxFiles = useMemo(() => {
    if (!trimmed || !allowFiles) return []
    const q = trimmed.toLowerCase()
    const out: Array<{
      key: string
      path: string
      name: string
      hint: string
      presentedKey?: string
      status?: 'A' | 'M'
      deviceId?: string
      deviceName?: string
      attachmentId?: string
      title?: string
    }> = []
    const seen = new Set<string>()
    const add = (item: (typeof out)[number]) => {
      if (seen.has(item.key)) return
      seen.add(item.key)
      out.push(item)
    }
    const relOf = (p: string) => {
      const cleanRoot = cwd && cwd !== '.' ? cwd.replace(/\/+$/, '') : ''
      return cleanRoot && p.startsWith(`${cleanRoot}/`) ? p.slice(cleanRoot.length + 1) : p
    }
    for (const art of sessionArtifacts) {
      if (
        art.name.toLowerCase().includes(q)
        || art.absolutePath.toLowerCase().includes(q)
        || art.relativePath.toLowerCase().includes(q)
        || (art.description?.toLowerCase().includes(q) ?? false)
      ) {
        add({
          key: `art:${art.key}`,
          path: art.path,
          name: art.name,
          hint: art.relativePath,
          presentedKey: art.presentedKey,
          status: art.sourceKind === 'created' ? 'A' : art.sourceKind === 'modified' ? 'M' : undefined,
          deviceId: art.deviceId,
          deviceName: art.deviceName,
          attachmentId: art.attachmentId,
          title: art.name,
        })
      }
    }
    for (const f of recentOpenFiles) {
      if (f.name.toLowerCase().includes(q) || f.absolutePath.toLowerCase().includes(q)) {
        add({
          key: `file:${f.absolutePath}`,
          path: f.path,
          name: f.name,
          hint: f.hint,
          deviceId: f.deviceId,
          deviceName: f.deviceName,
          attachmentId: f.attachmentId,
          title: f.title,
        })
      }
    }
    if (dirCache) {
      for (const [dir, entry] of Object.entries(dirCache)) {
        for (const item of entry.entries) {
          if (item.kind !== 'file') continue
          const full = dir && dir !== '.' ? (dir.endsWith('/') ? `${dir}${item.name}` : `${dir}/${item.name}`) : item.name
          if (item.name.toLowerCase().includes(q) || full.toLowerCase().includes(q)) {
            add({ key: `file:${full}`, path: full, name: item.name, hint: relOf(full) })
          }
          if (out.length >= 12) break
        }
        if (out.length >= 12) break
      }
    }
    return out.slice(0, 12)
  }, [trimmed, allowFiles, cwd, sessionArtifacts, recentOpenFiles, dirCache])

  const handleSubmit = (ev: React.FormEvent) => {
    ev.preventDefault()
    if (!trimmed) return
    if (urlCandidate) {
      onPickBrowser(urlCandidate)
      return
    }
    if (isPath) {
      onJumpPath(trimmed)
      return
    }
    const first = omniboxFiles[0]
    if (first) {
      if (first.presentedKey) onPickPresented(first.presentedKey)
      else onPickFile({
        path: first.path,
        ...(first.deviceId ? { deviceId: first.deviceId } : {}),
        ...(first.deviceName ? { deviceName: first.deviceName } : {}),
        ...(first.attachmentId ? { attachmentId: first.attachmentId } : {}),
        ...(first.title ? { title: first.title } : {}),
      })
      return
    }
    if (allowBrowser) {
      const fallbackUrl = sanitizeBrowserUrl(trimmed)
      if (fallbackUrl && trimmed.includes('.')) {
        onPickBrowser(fallbackUrl)
        return
      }
    }
    if (allowFiles) onPickFiles({ treeOpen: true })
  }

  return (
    <div className="aa-launcher" data-testid="workspace-launcher">
      <div className="aa-launcher-inner">
        <form className="aa-hub-search" onSubmit={handleSubmit}>
          <Search size={15} className="aa-hub-search-ic" aria-hidden />
          <input
            ref={inputRef}
            type="text"
            className="aa-hub-search-input"
            data-testid="workspace-omnibox"
            aria-label={t('wb.ws.omniboxLabel')}
            placeholder={t('wb.ws.omniboxPlaceholder')}
            value={query}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="aa-hub-search-clear"
              aria-label={t('wb.fe.clearFilter')}
              onClick={() => setQuery('')}
            >
              <X size={13} aria-hidden />
            </button>
          )}
        </form>

        {trimmed && (
          <div className="aa-launcher-results">
            {urlCandidate && (
              <button
                type="button"
                className="aa-hub-action-row is-highlight"
                onClick={() => onPickBrowser(urlCandidate)}
              >
                <Globe size={15} aria-hidden />
                <span className="aa-hub-row-label">{t('wb.ws.openUrlAction', { url: urlCandidate })}</span>
              </button>
            )}
            {isPath && (
              <button
                type="button"
                className="aa-hub-action-row is-highlight"
                onClick={() => onJumpPath(trimmed)}
              >
                <FolderSearch size={15} aria-hidden />
                <span className="aa-hub-row-label">{t('wb.ws.openPathAction', { path: trimmed })}</span>
              </button>
            )}
            {omniboxFiles.map((item) => (
              <button
                key={item.key}
                type="button"
                className="aa-hub-file-row"
                title={item.path}
                onClick={(ev) => {
                  const newTab = Boolean(ev.metaKey || ev.ctrlKey)
                  if (item.presentedKey) onPickPresented(item.presentedKey, { newTab })
                  else onPickFile({
                    path: item.path,
                    ...(item.deviceId ? { deviceId: item.deviceId } : {}),
                    ...(item.deviceName ? { deviceName: item.deviceName } : {}),
                    ...(item.attachmentId ? { attachmentId: item.attachmentId } : {}),
                    ...(item.title ? { title: item.title } : {}),
                  }, { newTab })
                }}
                onContextMenu={(ev) => onOpenArtifactMenu({
                  path: item.path,
                  presentedKey: item.presentedKey,
                  deviceId: item.deviceId,
                  deviceName: item.deviceName,
                  attachmentId: item.attachmentId,
                  title: item.title,
                }, ev)}
              >
                <FileTypeIcon name={baseName(item.path)} size={14} />
                <span className="aa-hub-file-name">{item.name}</span>
                {item.hint !== item.name && <span className="aa-hub-file-hint">{item.hint}</span>}
                {item.status && (
                  <span className={cx('orca-sc-status', item.status === 'A' ? 'is-added' : 'is-modified')} aria-hidden>
                    {item.status}
                  </span>
                )}
              </button>
            ))}
            {!urlCandidate && !isPath && omniboxFiles.length === 0 && (
              <div className="aa-hub-empty-note">{t('wb.ws.noMatchHint')}</div>
            )}
          </div>
        )}

        {/* Compact Quick-Launch Tool Bar so Session Artifacts stays front-and-center above the fold */}
        <div className="aa-launcher-tools" role="group" aria-label={t('wb.ws.tablist')}>
          {allowFiles && (
            <button
              type="button"
              className="aa-launcher-tool-chip"
              data-testid="launcher-open-files"
              title={t(allowChanges ? 'wb.ws.card.filesDesc' : 'wb.ws.card.filesDescNoChanges')}
              onClick={() => onPickFiles()}
            >
              <Files size={13} strokeWidth={1.75} aria-hidden />
              <span>{t('insp.tab.files')}</span>
              {allowChanges && store.changes.length > 0 && (
                <span className="orca-pane-count">{store.changes.length}</span>
              )}
            </button>
          )}
          {allowTerminal && (
            <button
              type="button"
              className="aa-launcher-tool-chip"
              data-testid="launcher-open-terminal"
              title={`${t('wb.ws.card.terminalDesc')} (${formatShortcut('Ctrl+`')})`}
              onClick={onPickTerminal}
            >
              <TerminalSquare size={13} strokeWidth={1.75} aria-hidden />
              <span>{t('wb.tabs.terminal')}</span>
            </button>
          )}
          {allowBrowser && (
            <button
              type="button"
              className="aa-launcher-tool-chip"
              data-testid="launcher-open-browser"
              title={`${t('wb.ws.card.browserDesc')} (${formatShortcut('Alt+T')})`}
              onClick={() => onPickBrowser()}
            >
              <Globe size={13} strokeWidth={1.75} aria-hidden />
              <span>{t('wb.tabs.browser')}</span>
            </button>
          )}
          {allowSubagents && (
            <button
              type="button"
              className="aa-launcher-tool-chip"
              data-testid="launcher-open-subagents"
              title={t('wb.ws.card.subagentsDesc')}
              onClick={onPickSubagents}
            >
              <Bot size={13} strokeWidth={1.75} aria-hidden />
              <span>{t('insp.tab.subagents')}</span>
              {runningSubagents > 0 ? (
                <span className="orca-agent-dot is-running" aria-hidden />
              ) : store.subagents.length > 0 ? (
                <span className="orca-pane-count">{store.subagents.length}</span>
              ) : null}
            </button>
          )}
          {allowAcceptance && (
            <button
              type="button"
              className="aa-launcher-tool-chip"
              data-testid="launcher-open-acceptance"
              title={t('wb.ws.card.acceptanceDesc')}
              onClick={onPickAcceptance}
            >
              <PackageCheck size={13} strokeWidth={1.75} aria-hidden />
              <span>{t('wb.tabs.acceptance')}</span>
              {pendingAcceptancesCount > 0 && (
                <span className="orca-pane-count is-terra">{pendingAcceptancesCount}</span>
              )}
            </button>
          )}
        </div>

        {/* Primary Section: All output artifacts of the current session with full metadata */}
        {allowFiles && (
          <section className="aa-launcher-section" data-testid="launcher-session-artifacts">
            <div className="aa-launcher-sec-head">
              <span className="aa-launcher-sec-title">{t('wb.ws.artifacts.title')}</span>
              {sessionArtifacts.length > 0 && (
                <span className="orca-pane-count" data-testid="launcher-artifacts-count">
                  {sessionArtifacts.length}
                </span>
              )}
            </div>

            {sessionArtifacts.length === 0 ? (
              <div className="aa-launcher-empty" data-testid="launcher-artifacts-empty">
                <PackageCheck size={18} strokeWidth={1.6} aria-hidden />
                <div className="aa-launcher-empty-title">{t('wb.ws.artifacts.emptyTitle')}</div>
                <p className="aa-launcher-empty-hint">{t('wb.ws.artifacts.emptyHint')}</p>
              </div>
            ) : (
              <div className="aa-artifact-list" role="list">
                {sessionArtifacts.map((art) => {
                  const kindLabel = formatArtifactKindLabel(art.viewerKind, art.ext)
                  const sizeLabel = art.byteSize !== undefined && art.byteSize > 0 ? formatFileBytes(art.byteSize) : ''
                  const timeLabel = formatArtifactTimestamp(art.mtimeMs ?? art.at, lang)
                  const turnLabel = art.turn !== undefined ? t('wb.ws.artifacts.turn', { n: art.turn }) : ''
                  const sourceLabel = t(`wb.ws.artifacts.source.${art.sourceKind}`)
                  const revealOverride = art.deviceId || art.attachmentId
                    ? { deviceId: art.deviceId, attachmentOnly: Boolean(art.attachmentId && !art.deviceId) }
                    : undefined
                  const itemReveal = fileReveal.capabilityFor(revealOverride)
                  const openReq: FileOpenRequest = {
                    path: art.path,
                    ...(art.deviceId ? { deviceId: art.deviceId } : {}),
                    ...(art.deviceName ? { deviceName: art.deviceName } : {}),
                    ...(art.attachmentId ? { attachmentId: art.attachmentId } : {}),
                    ...(art.byteSize !== undefined ? { byteSize: art.byteSize } : {}),
                    ...(art.mtimeMs !== undefined ? { mtimeMs: art.mtimeMs } : {}),
                    ...(art.mimeType ? { mimeType: art.mimeType } : {}),
                    ...(art.name ? { title: art.name } : {}),
                    ...(art.description ? { description: art.description } : {}),
                  }
                  return (
                    <div
                      key={art.key}
                      role="listitem"
                      className="aa-artifact-row-wrap"
                      data-testid="launcher-artifact-row"
                      data-artifact-path={art.absolutePath}
                      data-artifact-source={art.sourceKind}
                      onContextMenu={(ev) => onOpenArtifactMenu({
                        path: art.absolutePath,
                        presentedKey: art.presentedKey,
                        deviceId: art.deviceId,
                        deviceName: art.deviceName,
                        attachmentId: art.attachmentId,
                        title: art.name,
                      }, ev)}
                    >
                      <button
                        type="button"
                        className="aa-artifact-row"
                        title={art.absolutePath}
                        onClick={(ev) => {
                          const newTab = Boolean(ev.metaKey || ev.ctrlKey)
                          if (art.presentedKey) onPickPresented(art.presentedKey, { newTab })
                          else onPickFile(openReq, { newTab })
                        }}
                      >
                        <span className={cx('aa-artifact-ic', art.sourceKind === 'delivered' && 'is-delivered')}>
                          <FileTypeIcon name={baseName(art.path)} size={15} />
                        </span>
                        <span className="aa-artifact-main">
                          <span className="aa-artifact-top">
                            <span className="aa-artifact-name">{art.name}</span>
                            <span className={cx('aa-artifact-src-pill', `is-${art.sourceKind}`)}>
                              {sourceLabel}
                            </span>
                            {(art.added !== undefined || art.removed !== undefined) && ((art.added ?? 0) > 0 || (art.removed ?? 0) > 0) && (
                              <span className="aa-artifact-diff">
                                {(art.added ?? 0) > 0 && <span className="orca-sc-add">+{art.added}</span>}
                                {(art.removed ?? 0) > 0 && <span className="orca-sc-del">−{art.removed}</span>}
                              </span>
                            )}
                          </span>
                          <span className="aa-artifact-path" title={art.absolutePath}>
                            {art.relativePath}
                          </span>
                          {art.description && (
                            <span className="aa-artifact-desc">{art.description}</span>
                          )}
                          <span className="aa-artifact-meta">
                            <span className="aa-artifact-meta-tag">{kindLabel}</span>
                            {sizeLabel && <span>{sizeLabel}</span>}
                            {turnLabel && <span>{turnLabel}</span>}
                            {timeLabel && <span>{timeLabel}</span>}
                            {art.deviceName && <span>{art.deviceName}</span>}
                          </span>
                        </span>
                      </button>
                      <div className="aa-artifact-actions">
                        <button
                          type="button"
                          className="aa-hub-row-ext"
                          data-testid="artifact-copy-path-btn"
                          title={t('wb.reveal.copyAbsolutePath')}
                          aria-label={t('wb.reveal.copyAbsolutePath')}
                          onClick={() => { void fileReveal.copyPath(art.absolutePath) }}
                        >
                          <Copy size={12} aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="aa-hub-row-ext"
                          data-testid="artifact-reveal-btn"
                          title={itemReveal.hint}
                          aria-label={itemReveal.label}
                          onClick={() => { void fileReveal.reveal(art.absolutePath, revealOverride) }}
                        >
                          <FolderOpen size={12} aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="aa-hub-row-ext"
                          data-testid="artifact-newtab-btn"
                          title={t('wb.fe.openInNewTab')}
                          aria-label={t('wb.fe.openInNewTab')}
                          onClick={() => {
                            if (art.presentedKey) onPickPresented(art.presentedKey, { newTab: true })
                            else onPickFile(openReq, { newTab: true })
                          }}
                        >
                          <ExternalLink size={12} aria-hidden />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {/* Secondary Section: Recently Opened Files */}
        {allowFiles && recentOpenFiles.length > 0 && (
          <section className="aa-hub-section aa-launcher-recent" data-testid="launcher-recent-files">
            <div className="aa-launcher-sec-head">
              <span className="aa-launcher-sec-title">{t('wb.ws.artifacts.recentTitle')}</span>
              <span className="orca-pane-count">{recentOpenFiles.length}</span>
            </div>
            <div className="aa-hub-list">
              {recentOpenFiles.map((item) => {
                const revealOverride = item.deviceId || item.attachmentId
                  ? { deviceId: item.deviceId, attachmentOnly: Boolean(item.attachmentId && !item.deviceId) }
                  : undefined
                const itemReveal = fileReveal.capabilityFor(revealOverride)
                const sizeText = item.byteSize ? formatFileBytes(item.byteSize) : ''
                return (
                  <div
                    key={item.key}
                    className="aa-hub-file-wrap"
                    data-testid="launcher-recent-row"
                    onContextMenu={(ev) => onOpenArtifactMenu({
                      path: item.absolutePath,
                      deviceId: item.deviceId,
                      deviceName: item.deviceName,
                      attachmentId: item.attachmentId,
                      title: item.title,
                    }, ev)}
                  >
                    <button
                      type="button"
                      className="aa-hub-file-row"
                      title={item.absolutePath}
                      onClick={(ev) => onPickFile({
                        path: item.path,
                        ...(item.deviceId ? { deviceId: item.deviceId } : {}),
                        ...(item.deviceName ? { deviceName: item.deviceName } : {}),
                        ...(item.attachmentId ? { attachmentId: item.attachmentId } : {}),
                        ...(item.title ? { title: item.title } : {}),
                      }, { newTab: Boolean(ev.metaKey || ev.ctrlKey) })}
                    >
                      <FileTypeIcon name={baseName(item.path)} size={14} />
                      <span className="aa-hub-file-name">{item.name}</span>
                      {item.hint !== item.name && <span className="aa-hub-file-hint">{item.hint}</span>}
                      {sizeText && <span className="aa-launcher-recent-size">{sizeText}</span>}
                    </button>
                    <button
                      type="button"
                      className="aa-hub-row-ext"
                      title={t('wb.reveal.copyAbsolutePath')}
                      aria-label={t('wb.reveal.copyAbsolutePath')}
                      onClick={() => { void fileReveal.copyPath(item.absolutePath) }}
                    >
                      <Copy size={12} aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="aa-hub-row-ext"
                      title={itemReveal.hint}
                      aria-label={itemReveal.label}
                      onClick={() => { void fileReveal.reveal(item.absolutePath, revealOverride) }}
                    >
                      <FolderOpen size={12} aria-hidden />
                    </button>
                  </div>
                )
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}

export const Inspector = memo(function Inspector({
  store,
  sessionId,
  terminalSessionId,
  sessionEngineRef,
  agentId,
  agentName,
  agentResumeCommand,
  deviceId,
  cwd,
  events,
  tabs,
  fullscreenOverlay = false,
  drawerMode = false,
  acceptanceCtx,
  botInfoCtx,
  pendingAcceptancesCount = 0,
  go,
}: {
  store: InspectorStore
  sessionId: string
  /** Optional alternate session id for remote PTY HTTP transport (defaults to `sessionId`). */
  terminalSessionId?: string
  /** Optional caller compatibility; all agents use the unified multi-tab right sidebar natively. */
  engineRef?: string
  sessionEngineRef?: string
  agentId?: string
  agentName?: string
  agentResumeCommand?: string
  deviceId?: string
  cwd?: string
  events: AgentEvent[]
  /** Optional subset of sidebar capabilities to expose (defaults to all 7). */
  tabs?: readonly InspectorTab[]
  /** When true (Inbox right sidebar), expanding fills the entire viewport cleanly with an in-panel exit bar instead of merely widening inside the split pane. */
  fullscreenOverlay?: boolean
  /** When true (narrow desktop/tablet 720px–1099px), renders as a right-edge overlay drawer with its own header bar and Esc dismissal. */
  drawerMode?: boolean
  /** Context for the In-Chat Acceptance tab (session/project/super + jump to work session). */
  acceptanceCtx?: {
    sessionId?: string
    projectId?: string
    isSuper?: boolean
    onOpenWorkSession?: (sessionId: string) => void
  }
  /** Context for the concise Bot & Project Info / Memory tab (opened from the floating Bot pill). */
  botInfoCtx?: BotInfoContext
  /** Pending acceptances badge count shown on the Acceptance workspace tab & launcher card. */
  pendingAcceptancesCount?: number
  go: PageProps['go']
}) {
  const t = useT()
  const { toast } = useStore()
  const activePage = useActivePage()
  const panelRef = useRef<HTMLElement>(null)
  const emptyPanelRef = useRef<HTMLElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const expanded = store.expanded
  const isViewportFullscreen = fullscreenOverlay && expanded && store.visible
  const isDrawerOverlay = drawerMode && store.visible
  useWindowBarPanel(drawerMode ? emptyPanelRef : panelRef, `${store.visible && !drawerMode ? 1 : 0}:${expanded ? 1 : 0}`)

  const allowedTabs = useMemo(
    () => (tabs && tabs.length > 0 ? tabs : ALL_TABS),
    [tabs],
  )
  const hasTab = useCallback((id: InspectorTab) => allowedTabs.includes(id), [allowedTabs])
  const allowFiles = hasTab('files')
  const allowChanges = hasTab('changes')
  const allowSubagents = hasTab('subagents')
  const allowTerminal = hasTab('terminal')
  const allowBrowser = hasTab('browser')
  const allowAcceptance = hasTab('acceptance')
  const allowInfo = Boolean(botInfoCtx) && hasTab('info')

  const [wsState, setWsState] = useState<WorkspaceTabsState>(() =>
    hydrateSessionWorkspace(store, sessionId, allowedTabs),
  )
  const [limitNotice, setLimitNotice] = useState<string | null>(null)
  const [launcherFocusTick, setLauncherFocusTick] = useState(0)
  const [filesSearchTick, setFilesSearchTick] = useState(0)
  const [browserFocusTick, setBrowserFocusTick] = useState(0)
  const [dirJumpReq, setDirJumpReq] = useState<{ id: number; path: string } | null>(null)
  const [wsCtxMenu, setWsCtxMenu] = useState<FileContextMenuState | null>(null)
  const dirJumpSeqRef = useRef(0)
  const fileReveal = useFileReveal({ deviceId, sessionId, baseDir: cwd })
  const fileRevealRef = useRef(fileReveal)
  fileRevealRef.current = fileReveal

  const boundScopeRef = useRef<string>(`${sessionId}\u0000${store.cacheKey ?? ''}`)
  const boundCacheKeyRef = useRef<string | null>(store.cacheKey)
  const hasPersistedWsRef = useRef<boolean>(readSessionWorkspaceTabs(store.cacheKey) !== undefined)

  // Track deep-link request IDs so every signal is consumed exactly once.
  const lastFileReqRef = useRef(store.fileReq?.id ?? 0)
  const lastDiffReqRef = useRef(store.diffReq?.id ?? 0)
  const lastDirReqRef = useRef(store.pendingDir?.id ?? 0)
  const lastUrlReqRef = useRef(store.pendingUrl?.id ?? 0)
  const lastTermReqRef = useRef(store.terminalReq)
  const lastSubReqRef = useRef(store.subagentReq?.id ?? 0)
  const lastAccReqRef = useRef(store.acceptanceReq?.id ?? 0)
  const lastInfoReqRef = useRef(store.infoReq ?? 0)
  const lastClosedFileReqRef = useRef(store.closedFileReq?.id ?? 0)

  // Re-hydrate isolated workspace tabs when switching sessions on a mounted Inspector (e.g. Inbox).
  useEffect(() => {
    const scope = `${sessionId}\u0000${store.cacheKey ?? ''}`
    if (boundScopeRef.current === scope) return
    boundScopeRef.current = scope
    boundCacheKeyRef.current = store.cacheKey
    hasPersistedWsRef.current = readSessionWorkspaceTabs(store.cacheKey) !== undefined
    setLimitNotice(null)
    setWsState(hydrateSessionWorkspace(store, sessionId, allowedTabs))
    lastFileReqRef.current = store.fileReq?.id ?? 0
    lastDiffReqRef.current = store.diffReq?.id ?? 0
    lastDirReqRef.current = store.pendingDir?.id ?? 0
    lastUrlReqRef.current = store.pendingUrl?.id ?? 0
    lastTermReqRef.current = store.terminalReq
    lastSubReqRef.current = store.subagentReq?.id ?? 0
    lastAccReqRef.current = store.acceptanceReq?.id ?? 0
    lastInfoReqRef.current = store.infoReq ?? 0
    lastClosedFileReqRef.current = store.closedFileReq?.id ?? 0
  }, [sessionId, store, allowedTabs])

  // Persist customized workspace tabs per session cleanly without polluting untouched sessions.
  useEffect(() => {
    if (boundCacheKeyRef.current !== store.cacheKey || !store.cacheKey) return
    const first = wsState.tabs[0]
    const isDefaultSingleHub =
      wsState.tabs.length === 1
      && first?.kind === 'files'
      && !first.treeOpen
      && (!first.fileHistory || (first.fileHistory.length === 1 && first.fileHistory[0]?.view === 'hub'))
    if (isDefaultSingleHub && !hasPersistedWsRef.current) return
    if (!isDefaultSingleHub) hasPersistedWsRef.current = true
    writeSessionWorkspaceTabs(store.cacheKey, wsState)
  }, [store.cacheKey, wsState])

  const activeWsTab: WorkspaceTab = useMemo(
    () => wsState.tabs.find((tab) => tab.id === wsState.activeId) ?? wsState.tabs[0]!,
    [wsState],
  )
  const activeInspectorTab: InspectorTab = inspectorTabOf(activeWsTab)

  // Sync descriptive `store.tab` when user switches tabs so panelSessionStore restores the right category.
  // Never overwrite `store.tab` while an unconsumed deep-link request (openSubagent / openFile / etc.) is pending.
  useEffect(() => {
    if (!store.visible) return
    const hasPendingDeepLink =
      (store.fileReq !== null && store.fileReq.id > lastFileReqRef.current)
      || (store.diffReq !== null && store.diffReq.id > lastDiffReqRef.current)
      || (store.pendingDir !== null && store.pendingDir.id > lastDirReqRef.current)
      || (store.pendingUrl !== null && store.pendingUrl.id > lastUrlReqRef.current)
      || store.terminalReq > lastTermReqRef.current
      || (store.subagentReq !== null && store.subagentReq.id > lastSubReqRef.current)
      || (store.acceptanceReq !== null && store.acceptanceReq.id > lastAccReqRef.current)
      || (store.infoReq ?? 0) > lastInfoReqRef.current
    if (hasPendingDeepLink) return
    const mapped = inspectorTabOf(activeWsTab)
    if (hasTab(mapped) && store.tab !== mapped) {
      store.setTab(mapped)
    }
  }, [
    activeWsTab,
    store.visible,
    store.tab,
    store.setTab,
    store.fileReq,
    store.diffReq,
    store.pendingDir,
    store.pendingUrl,
    store.terminalReq,
    store.subagentReq,
    store.acceptanceReq,
    store.infoReq,
    hasTab,
  ])

  // Keep active tab pill scrolled into view when opening or switching tabs.
  useEffect(() => {
    const el = stripRef.current?.querySelector<HTMLElement>(`[data-workspace-tab-id="${wsState.activeId}"]`)
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [wsState.activeId, wsState.tabs.length])

  // Consume deep-link: openFile / openPresented from chat citations or acceptance cards.
  useEffect(() => {
    const req = store.fileReq
    if (!req || req.id <= lastFileReqRef.current) return
    lastFileReqRef.current = req.id
    if (!allowFiles) return
    setLimitNotice(null)
    setWsState((prev) => {
      const res = openFileWorkspaceTab(
        prev,
        { fileKey: req.key, path: req.path, ...(req.title ? { title: req.title } : {}) },
        {
          inCurrentTab: req.inCurrentTab === true,
          reuseExisting: req.forceNewTab !== true,
          forceNewTab: req.forceNewTab === true,
        },
      )
      if (res.limitReached) setLimitNotice(t('wb.ws.tabLimit', { n: MAX_WORKSPACE_TABS }))
      return res.state
    })
  }, [store.fileReq, allowFiles, t])

  // Consume deep-link: openDiff from chat TurnDiffRollup.
  useEffect(() => {
    const req = store.diffReq
    if (!req || req.id <= lastDiffReqRef.current) return
    lastDiffReqRef.current = req.id
    if (!allowFiles || !allowChanges) return
    setLimitNotice(null)
    setWsState((prev) => openChangesWorkspaceTab(prev).state)
  }, [store.diffReq, allowFiles, allowChanges])

  // Consume deep-link: openDirectory from chat or folder citations.
  useEffect(() => {
    const req = store.pendingDir
    if (!req || req.id <= lastDirReqRef.current) return
    lastDirReqRef.current = req.id
    if (!allowFiles) return
    setLimitNotice(null)
    setDirJumpReq({ id: ++dirJumpSeqRef.current, path: req.path })
    setWsState((prev) => openFilesHubWorkspaceTab(prev, { treeOpen: true }).state)
  }, [store.pendingDir, allowFiles])

  // Consume deep-link: openUrl from chat messages, tool rows, or Markdown links.
  useEffect(() => {
    const req = store.pendingUrl
    if (!req || req.id <= lastUrlReqRef.current) return
    lastUrlReqRef.current = req.id
    if (!allowBrowser) return
    setWsState((prev) => {
      const res = openBrowserWorkspaceTab(prev, sessionId, req.url, { reuseExisting: true })
      if (res.browserLimitReached) setLimitNotice(t('browser.error.limit'))
      else if (res.limitReached) setLimitNotice(t('wb.ws.tabLimit', { n: MAX_WORKSPACE_TABS }))
      else setLimitNotice(null)
      return res.state
    })
  }, [store.pendingUrl, allowBrowser, sessionId, t])

  // Consume deep-link: openTerminal from chat.
  useEffect(() => {
    if (store.terminalReq <= lastTermReqRef.current) return
    lastTermReqRef.current = store.terminalReq
    if (!allowTerminal) return
    setLimitNotice(null)
    setWsState((prev) => openSingletonWorkspaceTab(prev, sessionId, 'terminal').state)
  }, [store.terminalReq, allowTerminal, sessionId])

  // Consume deep-link: openSubagent or fresh live subagent spawn.
  useEffect(() => {
    const req = store.subagentReq
    if (!req || req.id <= lastSubReqRef.current) return
    lastSubReqRef.current = req.id
    if (!allowSubagents) return
    setWsState((prev) => {
      const res = openSingletonWorkspaceTab(prev, sessionId, 'subagents')
      if (res.limitReached) setLimitNotice(t('wb.ws.tabLimit', { n: MAX_WORKSPACE_TABS }))
      else setLimitNotice(null)
      return res.state
    })
  }, [store.subagentReq, allowSubagents, sessionId, t])

  // Consume deep-link: openAcceptance from chat pills, header badges, or context bar.
  useEffect(() => {
    const req = store.acceptanceReq
    if (!req || req.id <= lastAccReqRef.current) return
    lastAccReqRef.current = req.id
    if (!allowAcceptance) return
    setLimitNotice(null)
    setWsState((prev) => openSingletonWorkspaceTab(prev, sessionId, 'acceptance').state)
  }, [store.acceptanceReq, allowAcceptance, sessionId])

  // Consume deep-link: openInfo / toggleInfo from the floating Bot/Keeper capsule pill.
  useEffect(() => {
    const req = store.infoReq ?? 0
    if (req <= lastInfoReqRef.current) return
    lastInfoReqRef.current = req
    if (!allowInfo) return
    setLimitNotice(null)
    setWsState((prev) => openSingletonWorkspaceTab(prev, sessionId, 'info').state)
  }, [store.infoReq, allowInfo, sessionId])

  // Prune closed files from file-tab history so closed files never render dead entries.
  useEffect(() => {
    const req = store.closedFileReq
    if (!req || req.id <= lastClosedFileReqRef.current) return
    lastClosedFileReqRef.current = req.id
    setWsState((prev) => pruneClosedFileFromWorkspaceTabs(prev, req.key))
  }, [store.closedFileReq])

  const handleAddTab = useCallback(() => {
    setWsState((prev) => {
      const res = addLauncherTab(prev)
      if (res.limitReached) {
        setLimitNotice(t('wb.ws.tabLimit', { n: MAX_WORKSPACE_TABS }))
      } else {
        setLimitNotice(null)
        setLauncherFocusTick((n) => n + 1)
      }
      return res.state
    })
  }, [t])

  const handleSelectTab = useCallback((id: string) => {
    setLimitNotice(null)
    setWsState((prev) => selectWorkspaceTab(prev, id))
  }, [])

  const handleCloseTab = useCallback((id: string) => {
    setLimitNotice(null)
    setWsState((prev) => closeWorkspaceTab(prev, id))
  }, [])

  const handleCloseOtherTabs = useCallback((keepId: string) => {
    setLimitNotice(null)
    setWsState((prev) => closeOtherWorkspaceTabs(prev, keepId))
  }, [])

  const openArtifactMenu = useCallback((item: LauncherMenuTarget, ev: ReactMouseEvent) => {
    ev.preventDefault()
    ev.stopPropagation()
    const revealOverride = item.deviceId || item.attachmentId
      ? { deviceId: item.deviceId, attachmentOnly: Boolean(item.attachmentId && !item.deviceId) }
      : undefined
    const itemReveal = fileRevealRef.current.capabilityFor(revealOverride)
    const hasAbsolutePath = Boolean(item.path.trim() && !(item.attachmentId && !item.deviceId))
    const openReq: FileOpenRequest = {
      path: item.path,
      ...(item.deviceId ? { deviceId: item.deviceId } : {}),
      ...(item.deviceName ? { deviceName: item.deviceName } : {}),
      ...(item.attachmentId ? { attachmentId: item.attachmentId } : {}),
      ...(item.title ? { title: item.title } : {}),
    }
    const descriptors = buildArtifactMenuDescriptors({
      hasAbsolutePath,
      canOpen: true,
      canOpenNewTab: true,
      revealLabelKey: itemReveal.capability.labelKey,
      revealHint: itemReveal.hint,
      canRevealNative: itemReveal.canRevealNative,
    })
    const items: FileContextMenuItem[] = descriptors.map((d) => {
      if (d.id === 'copy-path') {
        return {
          id: d.id,
          label: t(d.labelKey),
          icon: <Copy size={13} />,
          onSelect: () => { void fileRevealRef.current.copyPath(item.path) },
        }
      }
      if (d.id === 'open') {
        return {
          id: d.id,
          label: t(d.labelKey),
          icon: <Eye size={13} />,
          onSelect: () => {
            if (item.presentedKey) store.openPresented(item.presentedKey, { inCurrentTab: true })
            else store.openFile(openReq, { inCurrentTab: true })
          },
        }
      }
      if (d.id === 'open-newtab') {
        return {
          id: d.id,
          label: t(d.labelKey),
          icon: <ExternalLink size={13} />,
          onSelect: () => {
            if (item.presentedKey) store.openPresented(item.presentedKey, { forceNewTab: true })
            else store.openFile(openReq, { forceNewTab: true })
          },
        }
      }
      return {
        id: d.id,
        label: t(d.labelKey),
        hint: d.hint,
        disabled: d.disabled,
        separatorBefore: d.separatorBefore,
        icon: <FolderOpen size={13} />,
        onSelect: () => { void fileRevealRef.current.reveal(item.path, revealOverride) },
      }
    })
    setWsCtxMenu({ x: ev.clientX, y: ev.clientY, items })
  }, [store, t])

  const openWorkspaceTabMenuAt = useCallback((tab: WorkspaceTab, x: number, y: number) => {
    const entry = tab.kind === 'files' ? currentFileEntry(tab) : undefined
    const openItem = entry?.view === 'file'
      ? store.files.find((f) => openFileKey(f) === entry.fileKey || f.path === entry.path)
      : undefined
    const targetPath = entry?.view === 'file'
      ? entry.path
      : (cwd && cwd !== '.' ? cwd : '')
    const attachmentOnly = Boolean(openItem?.attachmentId && !openItem?.deviceId)
    const revealOverride = openItem?.deviceId || openItem?.attachmentId
      ? { deviceId: openItem.deviceId, attachmentOnly }
      : undefined
    const itemReveal = fileRevealRef.current.capabilityFor(revealOverride)
    const hasConcreteWorkspaceCwd = Boolean(cwd && cwd !== '.')
    const descriptors = buildWorkspaceTabMenuDescriptors({
      tab,
      totalTabs: wsState.tabs.length,
      hasConcreteWorkspaceCwd,
      canCopyPath: Boolean(targetPath && !attachmentOnly),
      revealLabelKey: itemReveal.capability.labelKey,
      revealHint: itemReveal.hint,
      canRevealNative: itemReveal.canRevealNative,
    })
    const items: FileContextMenuItem[] = descriptors.map((d) => {
      if (d.id === 'copy-path') {
        return {
          id: d.id,
          label: t(d.labelKey),
          icon: <Copy size={13} />,
          onSelect: () => { void fileRevealRef.current.copyPath(targetPath) },
        }
      }
      if (d.id === 'reveal') {
        return {
          id: d.id,
          label: t(d.labelKey),
          hint: d.hint,
          disabled: d.disabled,
          icon: <FolderOpen size={13} />,
          onSelect: () => { void fileRevealRef.current.reveal(targetPath, revealOverride) },
        }
      }
      if (d.id === 'open-newtab' && entry?.view === 'file') {
        return {
          id: d.id,
          label: t(d.labelKey),
          icon: <ExternalLink size={13} />,
          onSelect: () => {
            setWsState((prev) => {
              const res = openFileWorkspaceTab(
                prev,
                { fileKey: entry.fileKey, path: entry.path, ...(entry.title ? { title: entry.title } : {}) },
                { inCurrentTab: false, reuseExisting: false, forceNewTab: true },
              )
              if (res.limitReached) setLimitNotice(t('wb.ws.tabLimit', { n: MAX_WORKSPACE_TABS }))
              return res.state
            })
          },
        }
      }
      if (d.id === 'copy-url') {
        const url = (tab.url || tab.initialUrl || '').trim()
        return {
          id: d.id,
          label: t(d.labelKey),
          icon: <Copy size={13} />,
          onSelect: () => {
            if (!url) return
            void copyText(url).then((ok) => {
              toast(t(ok ? 'cx.copied' : 'sources.copyFailed'), ok ? undefined : { tone: 'danger' })
            })
          },
        }
      }
      if (d.id === 'open-external') {
        const url = (tab.url || tab.initialUrl || '').trim()
        return {
          id: d.id,
          label: t(d.labelKey),
          icon: <ExternalLink size={13} />,
          onSelect: () => { if (url) openExternal(url) },
        }
      }
      if (d.id === 'close-others') {
        return {
          id: d.id,
          label: t(d.labelKey),
          disabled: d.disabled,
          icon: <X size={13} />,
          onSelect: () => handleCloseOtherTabs(tab.id),
        }
      }
      return {
        id: d.id,
        label: t(d.labelKey),
        separatorBefore: d.separatorBefore,
        icon: <X size={13} />,
        onSelect: () => handleCloseTab(tab.id),
      }
    })
    setWsCtxMenu({ x, y, items })
  }, [store.files, cwd, wsState.tabs.length, t, toast, handleCloseOtherTabs, handleCloseTab])

  const openWorkspaceTabMenu = useCallback((tab: WorkspaceTab, ev: ReactMouseEvent) => {
    ev.preventDefault()
    ev.stopPropagation()
    openWorkspaceTabMenuAt(tab, ev.clientX, ev.clientY)
  }, [openWorkspaceTabMenuAt])

  // Global sidebar shortcuts when visible: Cmd/Ctrl+P -> Files Hub search, Alt+T -> New Tab (never hijacks browser Cmd+T), Ctrl+` -> Terminal.
  useEffect(() => {
    if (!activePage || !store.visible) return
    const onKey = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (event.key === 'Escape' && isDrawerOverlay) {
        if (document.querySelector('[role=dialog]')) return
        if (target?.closest('.cx-terminal-search, input, textarea')) return
        event.preventDefault()
        store.closePanel()
        return
      }
      if (target?.closest('input,textarea,[contenteditable=true]') || document.querySelector('[role=dialog]')) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        if (event.key.toLowerCase() === 'p' && allowFiles) {
          event.preventDefault()
          setWsState((prev) => openFilesHubWorkspaceTab(prev).state)
          setFilesSearchTick((n) => n + 1)
        }
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === 't') {
        event.preventDefault()
        handleAddTab()
      }
      if (event.ctrlKey && event.key === '`' && allowTerminal) {
        event.preventDefault()
        setWsState((prev) => openSingletonWorkspaceTab(prev, sessionId, 'terminal').state)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activePage, store.visible, isDrawerOverlay, store, allowFiles, allowTerminal, handleAddTab, sessionId])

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

  const handleBrowserStateChange = useCallback((tabId: string, update: BrowserTabStateUpdate) => {
    setWsState((prev) => updateBrowserWorkspaceTab(prev, tabId, update))
  }, [])

  const handleBrowserOpenRequested = useCallback((url: string) => {
    setWsState((prev) => {
      const res = openBrowserWorkspaceTab(prev, sessionId, url, { reuseExisting: false })
      if (res.browserLimitReached) setLimitNotice(t('browser.error.limit'))
      else if (res.limitReached) setLimitNotice(t('wb.ws.tabLimit', { n: MAX_WORKSPACE_TABS }))
      else setLimitNotice(null)
      return res.state
    })
  }, [sessionId, t])

  const handleConvertActive = useCallback((
    target:
      | { kind: 'files'; entry?: FileHistoryEntry; treeOpen?: boolean }
      | { kind: 'terminal' }
      | { kind: 'subagents' }
      | { kind: 'acceptance' }
      | { kind: 'info' }
      | { kind: 'browser'; url?: string },
  ) => {
    setWsState((prev) => {
      const res = convertTabTo(prev, prev.activeId, sessionId, target)
      if (res.browserLimitReached) {
        setLimitNotice(t('browser.error.limit'))
      } else {
        setLimitNotice(null)
        if (target.kind === 'browser' && !target.url) {
          setBrowserFocusTick((n) => n + 1)
        }
      }
      return res.state
    })
  }, [sessionId, t])

  const handleAddTerminalTab = useCallback(() => {
    if (!allowTerminal) return
    setWsState((prev) => {
      const res = openNewTerminalWorkspaceTab(prev, sessionId)
      if (res.terminalLimitReached) setLimitNotice(t('wb.term.maxTabs', { n: MAX_TERMINAL_TABS }))
      else if (res.limitReached) setLimitNotice(t('wb.ws.tabLimit', { n: MAX_WORKSPACE_TABS }))
      else setLimitNotice(null)
      return res.state
    })
  }, [allowTerminal, sessionId, t])

  const terminalTabs = useMemo(
    () => wsState.tabs.filter((tab) => tab.kind === 'terminal'),
    [wsState.tabs],
  )
  const browserTabs = useMemo(
    () => wsState.tabs.filter((tab) => tab.kind === 'browser'),
    [wsState.tabs],
  )

  const tabMetaOf = (tab: WorkspaceTab): { label: string; title: string; badge?: number; live?: boolean } => {
    if (tab.kind === 'launcher') {
      const label = t('wb.ws.newTab')
      return { label, title: label }
    }
    if (tab.kind === 'files') {
      const entry = currentFileEntry(tab)
      if (entry.view === 'changes') {
        const label = t('wb.fe.changesOption')
        return { label, title: label, ...(store.changes.length > 0 ? { badge: store.changes.length } : {}) }
      }
      if (entry.view === 'file') {
        const openItem = store.files.find((f) => openFileKey(f) === entry.fileKey || f.path === entry.path)
        const label = openItem?.title?.trim() || entry.title?.trim() || baseName(entry.path)
        const tip = openItem?.deviceName ? `${openItem.deviceName} · ${entry.path}` : entry.path
        return { label, title: tip }
      }
      const label = t('insp.tab.files')
      return { label, title: label }
    }
    if (tab.kind === 'terminal') {
      const base = t('wb.tabs.terminal')
      const idx = terminalTabs.findIndex((x) => x.id === tab.id)
      const label = terminalTabs.length > 1 && idx >= 0 ? `${base} ${idx + 1}` : base
      return { label, title: label }
    }
    if (tab.kind === 'subagents') {
      const label = t('insp.tab.subagents')
      return {
        label,
        title: label,
        ...(runningSubagents > 0 ? { live: true } : store.subagents.length > 0 ? { badge: store.subagents.length } : {}),
      }
    }
    if (tab.kind === 'acceptance') {
      const label = t('wb.tabs.acceptance')
      return {
        label,
        title: label,
        ...(pendingAcceptancesCount > 0 ? { badge: pendingAcceptancesCount } : {}),
      }
    }
    if (tab.kind === 'info') {
      const label = t('wb.tabs.info')
      return { label, title: botInfoCtx?.agent.name ? `${botInfoCtx.agent.name} · ${label}` : label }
    }
    const label = browserTabLabel(
      { title: tab.browserTitle ?? '', url: tab.url ?? '', initialUrl: tab.initialUrl ?? '' },
      t('wb.tabs.browser'),
    )
    const tip = tab.url && tab.url !== label ? `${label}\n${tab.url}` : label
    return { label, title: tip }
  }

  const renderTabIcon = (tab: WorkspaceTab) => {
    if (tab.kind === 'launcher') return <Sparkles size={13} strokeWidth={1.75} aria-hidden />
    if (tab.kind === 'files') {
      const entry = currentFileEntry(tab)
      if (entry.view === 'changes') return <GitBranch size={13} strokeWidth={1.75} aria-hidden />
      if (entry.view === 'file') return <FileTypeIcon name={baseName(entry.path)} size={13} />
      return <Files size={13} strokeWidth={1.75} aria-hidden />
    }
    if (tab.kind === 'terminal') return <TerminalSquare size={13} strokeWidth={1.75} aria-hidden />
    if (tab.kind === 'subagents') return <Bot size={13} strokeWidth={1.75} aria-hidden />
    if (tab.kind === 'acceptance') return <PackageCheck size={13} strokeWidth={1.75} aria-hidden />
    if (tab.kind === 'info') return <BookOpen size={13} strokeWidth={1.75} aria-hidden />
    if (tab.browserLoading) return <Loader2 size={12} className="cx-spin" aria-hidden />
    if (tab.browserError) return <AlertCircle size={12} className="aa-ws-tab-err-ic" aria-hidden />
    return <Globe size={13} strokeWidth={1.75} aria-hidden />
  }

  const workspaceTabBar = (
    <div className="aa-ws-tabbar no-drag" data-testid="workspace-tabbar">
      <div
        ref={stripRef}
        className="aa-ws-tabs"
        role="tablist"
        aria-label={t('wb.ws.tablist')}
      >
        {wsState.tabs.map((tab, index) => {
          const active = tab.id === activeWsTab.id
          const meta = tabMetaOf(tab)
          return (
            <span
              key={tab.id}
              className={cx('aa-ws-tab', active && 'is-active')}
              data-workspace-tab-id={tab.id}
              data-tab-kind={tab.kind}
              onContextMenu={(ev) => openWorkspaceTabMenu(tab, ev)}
            >
              <button
                type="button"
                role="tab"
                id={isViewportFullscreen ? `aa-fs-ws-tab-${tab.id}` : `aa-ws-tab-${tab.id}`}
                aria-selected={active}
                title={meta.title}
                tabIndex={active ? 0 : -1}
                className="aa-ws-tab-main"
                onClick={() => handleSelectTab(tab.id)}
                onAuxClick={(ev) => {
                  if (ev.button === 1) {
                    ev.preventDefault()
                    handleCloseTab(tab.id)
                  }
                }}
                onKeyDown={(ev) => {
                  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return
                  ev.preventDefault()
                  const nextIdx = ev.key === 'Home' ? 0
                    : ev.key === 'End' ? wsState.tabs.length - 1
                      : (index + (ev.key === 'ArrowRight' ? 1 : -1) + wsState.tabs.length) % wsState.tabs.length
                  const next = wsState.tabs[nextIdx]!
                  handleSelectTab(next.id)
                  document.getElementById(isViewportFullscreen ? `aa-fs-ws-tab-${next.id}` : `aa-ws-tab-${next.id}`)?.focus()
                }}
              >
                <span className="aa-ws-tab-ic">{renderTabIcon(tab)}</span>
                <span className="aa-ws-tab-label">{meta.label}</span>
                {meta.live ? (
                  <span className="aa-ws-tab-dot is-running" aria-hidden />
                ) : meta.badge !== undefined && meta.badge > 0 ? (
                  <span className="aa-ws-tab-badge" aria-hidden>{meta.badge > 99 ? '99+' : meta.badge}</span>
                ) : null}
              </button>
              <button
                type="button"
                className="aa-ws-tab-x"
                data-testid="workspace-tab-close"
                aria-label={t('wb.ws.closeTab', { title: meta.label })}
                title={t('wb.ws.closeTab', { title: meta.label })}
                onClick={(ev) => {
                  ev.stopPropagation()
                  handleCloseTab(tab.id)
                }}
              >
                <X size={11} aria-hidden />
              </button>
            </span>
          )
        })}
        <button
          type="button"
          className="aa-ws-tab-add"
          data-testid="workspace-new-tab"
          aria-label={t('wb.ws.addTab')}
          title={`${t('wb.ws.addTab')} (${formatShortcut('Alt+T')})`}
          onClick={handleAddTab}
        >
          <Plus size={14} strokeWidth={1.9} aria-hidden />
        </button>
      </div>
    </div>
  )

  const activeFileEntry = activeWsTab.kind === 'files' ? currentFileEntry(activeWsTab) : undefined

  return (
    <aside
      ref={panelRef}
      className={cx('cx-inspector orca-sidebar', expanded && 'orca-sidebar-expanded', isViewportFullscreen && 'is-viewport-fullscreen', isDrawerOverlay && 'is-drawer-overlay')}
      data-testid={store.visible ? 'inspector' : undefined}
      data-tab={activeInspectorTab}
      data-expanded={expanded ? 'true' : 'false'}
      data-fullscreen={isViewportFullscreen ? 'true' : 'false'}
      data-drawer={isDrawerOverlay ? 'true' : 'false'}
      aria-label={t('insp.panel.label')}
      aria-hidden={!store.visible || undefined}
      inert={!store.visible}
      style={!store.visible ? { display: 'none' } : undefined}
    >
      {store.visible && !isViewportFullscreen && !isDrawerOverlay && (
        <>
          <WindowBarContent slot="panelTabs">
            {workspaceTabBar}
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

      {(isViewportFullscreen || isDrawerOverlay) && (
        <header className={cx('orca-fs-bar', isDrawerOverlay && 'orca-drawer-bar')} data-testid={isDrawerOverlay ? 'inspector-drawer-bar' : 'inspector-fullscreen-bar'}>
          <div className="orca-fs-tabs">{workspaceTabBar}</div>
          <IconButton
            className="strip-action orca-fs-exit"
            size={15}
            icon={isDrawerOverlay ? X : Minimize2}
            label={t(isDrawerOverlay ? 'common.close' : 'wb.panel.exitFullscreen')}
            aria-pressed={isViewportFullscreen ? true : undefined}
            data-testid={isDrawerOverlay ? 'inspector-drawer-close' : 'inspector-exit-fullscreen'}
            onClick={isDrawerOverlay ? store.closePanel : store.toggleExpanded}
          />
        </header>
      )}

      {limitNotice && (
        <div className="aa-ws-limit-notice" role="status" data-testid="workspace-limit-notice">
          <span>{limitNotice}</span>
          <button
            type="button"
            className="aa-ws-limit-dismiss"
            aria-label={t('common.close')}
            onClick={() => setLimitNotice(null)}
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      )}

      <div className="orca-sidebar-body">
        {/* Launcher pane (New Tab) */}
        {activeWsTab.kind === 'launcher' && (
          <div className="orca-sidebar-pane" role="tabpanel">
            <WorkspaceLauncher
              store={store}
              events={events}
              cwd={cwd}
              allowFiles={allowFiles}
              allowChanges={allowChanges}
              allowTerminal={allowTerminal}
              allowBrowser={allowBrowser}
              allowSubagents={allowSubagents}
              allowAcceptance={allowAcceptance}
              pendingAcceptancesCount={pendingAcceptancesCount}
              runningSubagents={runningSubagents}
              focusTick={launcherFocusTick}
              fileReveal={fileReveal}
              onPickFiles={(opts) => handleConvertActive({ kind: 'files', entry: { view: 'hub' }, treeOpen: opts?.treeOpen })}
              onPickTerminal={() => handleConvertActive({ kind: 'terminal' })}
              onPickBrowser={(url) => handleConvertActive({ kind: 'browser', ...(url ? { url } : {}) })}
              onPickSubagents={() => handleConvertActive({ kind: 'subagents' })}
              onPickAcceptance={() => handleConvertActive({ kind: 'acceptance' })}
              onPickFile={(req, opts) => store.openFile(req, opts?.newTab ? { forceNewTab: true } : { inCurrentTab: true })}
              onPickPresented={(key, opts) => store.openPresented(key, opts?.newTab ? { forceNewTab: true } : { inCurrentTab: true })}
              onJumpPath={(path) => {
                setDirJumpReq({ id: ++dirJumpSeqRef.current, path })
                handleConvertActive({ kind: 'files', entry: { view: 'hub' }, treeOpen: true })
              }}
              onOpenArtifactMenu={openArtifactMenu}
            />
          </div>
        )}

        {/* Files / Integrated Changes / Single-Bar File Preview pane (kept mounted while any files tab exists) */}
        {allowFiles && (activeWsTab.kind === 'files' || wsState.tabs.some((tab) => tab.kind === 'files')) && (
          <div className="orca-sidebar-pane" role="tabpanel" hidden={activeWsTab.kind !== 'files'}>
            <FilesTab
              key={store.cacheKey ?? sessionId}
              store={store}
              cwd={cwd}
              sessionId={sessionId}
              deviceId={deviceId}
              visible={store.visible && activeWsTab.kind === 'files'}
              entry={activeFileEntry ?? { view: 'hub' }}
              canGoBack={activeWsTab.kind === 'files' && canFileGoBack(activeWsTab)}
              canGoForward={activeWsTab.kind === 'files' && canFileGoForward(activeWsTab)}
              treeOpen={activeWsTab.kind === 'files' && Boolean(activeWsTab.treeOpen)}
              allowChanges={allowChanges}
              searchFocusTick={filesSearchTick}
              dirJumpReq={dirJumpReq}
              onNavigate={(next) => {
                if (activeWsTab.kind === 'files') setWsState((prev) => pushFileTabEntry(prev, activeWsTab.id, next))
              }}
              onStepHistory={(delta) => {
                if (activeWsTab.kind === 'files') setWsState((prev) => stepFileTabHistory(prev, activeWsTab.id, delta))
              }}
              onToggleTree={(open) => {
                if (activeWsTab.kind === 'files') setWsState((prev) => setFileTabTreeOpen(prev, activeWsTab.id, open ?? !activeWsTab.treeOpen))
              }}
              onOpenFile={(req, opts) => store.openFile(req, opts?.newTab ? { forceNewTab: true } : { inCurrentTab: true })}
              onOpenPresented={(keyOrPath, opts) => store.openPresented(keyOrPath, opts?.newTab ? { forceNewTab: true } : { inCurrentTab: true })}
              onOpenTabActions={activeWsTab.kind === 'files'
                ? (rect) => openWorkspaceTabMenuAt(activeWsTab, rect.right - 200, rect.bottom + 4)
                : undefined}
            />
          </div>
        )}

        {/* Subagents pane */}
        {allowSubagents && activeWsTab.kind === 'subagents' && (
          <div className="orca-sidebar-pane" role="tabpanel">
            <SubagentsTab store={store} sessionId={sessionId} deviceId={deviceId} cwd={cwd} events={events} go={go} />
          </div>
        )}

        {/* In-Chat Acceptance pane */}
        {allowAcceptance && activeWsTab.kind === 'acceptance' && (
          <div className="orca-sidebar-pane" role="tabpanel">
            <AcceptanceTab
              sessionId={acceptanceCtx?.sessionId ?? sessionId}
              projectId={acceptanceCtx?.projectId}
              isSuper={acceptanceCtx?.isSuper}
              selectedAcceptanceId={store.activeAcceptanceId}
              onSelectAcceptance={(id) => store.selectAcceptance?.(id)}
              go={go}
              onOpenWorkSession={acceptanceCtx?.onOpenWorkSession}
              onOpenFile={allowFiles ? (req, opts) => store.openFile(req, opts?.newTab ? { forceNewTab: true } : undefined) : undefined}
              onOpenUrl={allowBrowser ? (url) => store.openUrl(url) : undefined}
              activeFileKey={store.activePath}
            />
          </div>
        )}

        {/* Concise Bot & Project Info / Memory pane */}
        {allowInfo && botInfoCtx && activeWsTab.kind === 'info' && (
          <div className="orca-sidebar-pane" role="tabpanel">
            <BotInfoTab ctx={botInfoCtx} go={go} />
          </div>
        )}

        {/* Persistent Terminal tabs (kept alive while open so switching tabs never drops PTYs) */}
        {allowTerminal && terminalTabs.map((tab) => {
          const isActive = tab.id === activeWsTab.id
          return (
            <div
              key={tab.terminalKey ?? tab.id}
              className="orca-sidebar-pane"
              role="tabpanel"
              hidden={!isActive}
            >
              <Suspense fallback={null}>
              <TerminalTab
                sessionId={terminalSessionId ?? sessionId}
                deviceId={deviceId}
                cwd={cwd}
                agentId={agentId}
                agentName={agentName}
                agentResumeCommand={agentResumeCommand}
                sessionEngineRef={sessionEngineRef}
                visible={store.visible && isActive}
                onNewTerminal={handleAddTerminalTab}
                canAddTerminal={terminalTabs.length < MAX_TERMINAL_TABS && wsState.tabs.length < MAX_WORKSPACE_TABS}
              />
              </Suspense>
            </div>
          )
        })}

        {/* Persistent Native Browser tabs (each is a top-level tab; no nested browser tab strip) */}
        {allowBrowser && browserTabs.map((tab) => {
          const isActive = tab.id === activeWsTab.id
          const browserId = tab.browserId ?? `b_${tab.id}`
          return (
            <div
              key={browserId}
              className="orca-sidebar-pane"
              role="tabpanel"
              hidden={!isActive}
            >
              <BrowserTab
                id={browserId}
                active={store.visible && isActive}
                initialUrl={tab.initialUrl ?? ''}
                focusAddressTick={isActive ? browserFocusTick : 0}
                onStateChange={(update) => handleBrowserStateChange(tab.id, update)}
                onOpenRequested={handleBrowserOpenRequested}
              />
            </div>
          )
        })}
      </div>
      <FileContextMenu menu={wsCtxMenu} onClose={() => setWsCtxMenu(null)} />
    </aside>
  )
})
