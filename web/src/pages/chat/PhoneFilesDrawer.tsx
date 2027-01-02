/**
 * Lightweight mobile read-only Files & Changes Diff drawer (Batch 4 · H2 / §6.3).
 *
 * Intentionally omits multi-tab Terminal & embedded Browser on 390px phone screens,
 * giving mobile users clean read-only file browsing, file preview, and change diffs.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Files, GitBranch, Maximize2, Minimize2 } from 'lucide-react'
import type { Agent, ProjectView, Session } from '../../data/types'
import { useLiveMode } from '../../lib/api'
import { useActivePage } from '../../lib/active'
import { useTrueFullscreen } from '../../lib/fullscreen'
import { useT } from '../../lib/i18n'
import { IconButton, Overlay, Segmented, cx } from '../../ui'
import { FilesTab } from '../../features/inspector/FilesTab'
import { ChangesTab } from '../../features/inspector/ChangesTab'
import { openFileKey, type InspectorStore } from '../../features/inspector/useInspector'
import type { FileHistoryEntry } from '../../features/inspector/workspaceTabs'
import {
  GitWorktreeInspectorTab,
  useGitWorktreeActive,
  useRepoGitWorkspaceHints,
} from '../../features/git-worktree'

export type PhoneFilesDrawerTab = 'files' | 'changes'

export function PhoneFilesDrawer({
  open,
  initialTab = 'files',
  store,
  sessionId,
  deviceId,
  projectId,
  project,
  cwd,
  sessionPrivacy = 'normal',
  availableAgents,
  sessions,
  onOpenSession,
  onSendChatFeedback,
  onClose,
}: {
  open: boolean
  initialTab?: PhoneFilesDrawerTab
  store: InspectorStore
  sessionId: string
  deviceId?: string
  projectId?: string
  project?: ProjectView
  cwd?: string
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  availableAgents?: readonly Agent[]
  sessions?: readonly Session[]
  onOpenSession?: (sessionId: string) => void
  onSendChatFeedback?: (text: string) => void
  onClose: () => void
}) {
  const t = useT()
  const activePage = useActivePage()
  const liveOn = useLiveMode()
  const gitActive = useGitWorktreeActive(sessionPrivacy)
  const effectiveDeviceId = deviceId ?? project?.deviceId
  const effectiveRepoPath = cwd ?? project?.rootPath
  const workspaceHints = useRepoGitWorkspaceHints({
    deviceId: effectiveDeviceId,
    repoPath: effectiveRepoPath,
    projectId: projectId ?? project?.id,
    sessionPrivacy,
  })
  const isGitWorkspace = workspaceHints === undefined ? true : workspaceHints.includes('.git')
  const useGitWorkbench = liveOn && gitActive && isGitWorkspace && Boolean(effectiveDeviceId) && Boolean(effectiveRepoPath)
  const [tab, setTab] = useState<PhoneFilesDrawerTab>(initialTab)
  const [fileHistory, setFileHistory] = useState<{ stack: FileHistoryEntry[]; index: number }>({
    stack: [{ view: 'hub' }],
    index: 0,
  })
  const [treeOpen, setTreeOpen] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const prevOpenRef = useRef(false)
  const prevSessionRef = useRef(sessionId)

  const entry: FileHistoryEntry = fileHistory.stack[fileHistory.index] ?? { view: 'hub' }

  const pushEntry = useCallback((next: FileHistoryEntry) => {
    setFileHistory((prev) => {
      const cur = prev.stack[prev.index]
      const same = Boolean(
        cur
        && cur.view === next.view
        && (next.view !== 'file' || (cur.view === 'file' && cur.fileKey === next.fileKey)),
      )
      if (same) return prev
      const nextStack = [...prev.stack.slice(0, prev.index + 1), next].slice(-40)
      return { stack: nextStack, index: nextStack.length - 1 }
    })
  }, [])

  const stepHistory = useCallback((delta: -1 | 1) => {
    setFileHistory((prev) => {
      const nextIdx = prev.index + delta
      if (nextIdx < 0 || nextIdx >= prev.stack.length) return prev
      return { stack: prev.stack, index: nextIdx }
    })
  }, [])

  useEffect(() => {
    if (prevSessionRef.current !== sessionId) {
      prevSessionRef.current = sessionId
      setFileHistory({ stack: [{ view: 'hub' }], index: 0 })
      setTreeOpen(false)
    }
  }, [sessionId])

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!open) {
      setFullscreen(false)
      return
    }
    if (!justOpened) return
    setTab(initialTab)
    if (initialTab === 'files' && store.activePath) {
      const f = store.files.find((x) => openFileKey(x) === store.activePath)
      const nextFile: FileHistoryEntry = {
        view: 'file',
        fileKey: store.activePath,
        path: f?.path ?? store.activePath,
        ...(f?.title ? { title: f.title } : {}),
      }
      setFileHistory({ stack: [{ view: 'hub' }, nextFile], index: 1 })
    } else if (initialTab === 'files') {
      setFileHistory({ stack: [{ view: 'hub' }], index: 0 })
    }
  }, [open, initialTab, store.activePath, store.files])

  const closeDrawer = useCallback(() => {
    setFullscreen(false)
    onClose()
  }, [onClose])

  const canFullscreen = tab === 'files' && entry.view === 'file'

  useEffect(() => {
    if (!canFullscreen) setFullscreen(false)
  }, [canFullscreen])

  const drawerFs = useTrueFullscreen({
    active: fullscreen && open && canFullscreen,
    onChange: setFullscreen,
    enabled: activePage,
    // On a real mobile device (`screen.width < 720`), allow native fullscreen; on a shrunk desktop window (<720px on a >=720px screen),
    // stay in CSS viewport fullscreen so native fullscreen expansion doesn't cross the 720px breakpoint and unmount PhoneChat.
    allowNative: typeof window === 'undefined' || window.screen.width < 720,
    ownDialogSelector: '[role="dialog"]:has([data-testid="phone-files-drawer"])',
  })

  if (!open) return null

  const changesCount = store.changes.length

  return (
    <Overlay
      open
      wide
      draggable={!fullscreen}
      title={t('wb.tabs.files')}
      headerActions={canFullscreen ? (
        <IconButton
          icon={fullscreen ? Minimize2 : Maximize2}
          size={16}
          label={t(fullscreen ? 'wb.panel.exitFullscreen' : 'wb.panel.fullscreen')}
          aria-pressed={fullscreen}
          data-testid="phone-files-fullscreen"
          onClick={drawerFs.toggle}
        />
      ) : undefined}
      className={cx('orca-preview-overlay', fullscreen && 'is-fullscreen')}
      onClose={closeDrawer}
    >
      <div className="ph-files-drawer" data-testid="phone-files-drawer">
        <div className="ph-files-drawer-seg">
          <Segmented<PhoneFilesDrawerTab>
            label={t('wb.tabs.files')}
            value={tab}
            onChange={(next) => setTab(next)}
            options={[
              {
                value: 'files',
                label: (
                  <span className="row gap-1" style={{ alignItems: 'center' }}>
                    <Files size={13} aria-hidden />
                    <span>{t('wb.tabs.files')}</span>
                  </span>
                ),
              },
              {
                value: 'changes',
                label: (
                  <span className="row gap-1" style={{ alignItems: 'center' }}>
                    <GitBranch size={13} aria-hidden />
                    <span>
                      {useGitWorkbench ? t('gitWt.tab.git') : t('wb.tabs.changes')}
                      {!useGitWorkbench && changesCount > 0 ? ` (${changesCount})` : ''}
                    </span>
                  </span>
                ),
              },
            ]}
          />
        </div>
        <div className="ph-files-drawer-body">
          {tab === 'files' ? (
            <FilesTab
              store={store}
              cwd={cwd}
              projectRoot={effectiveRepoPath}
              deviceId={deviceId}
              sessionId={sessionId}
              visible={open}
              entry={entry}
              canGoBack={fileHistory.index > 0}
              canGoForward={fileHistory.index < fileHistory.stack.length - 1}
              treeOpen={treeOpen}
              allowChanges={false}
              onNavigate={pushEntry}
              onStepHistory={stepHistory}
              onToggleTree={(v) => setTreeOpen((cur) => (v === undefined ? !cur : v))}
              onOpenFile={(req) => {
                store.openFile(req)
                pushEntry({ view: 'file', fileKey: openFileKey(req), path: req.path, title: req.title })
              }}
              onOpenPresented={(keyOrPath) => {
                store.openPresented(keyOrPath)
                const found = store.files.find((x) => openFileKey(x) === keyOrPath || x.path === keyOrPath)
                pushEntry({ view: 'file', fileKey: found ? openFileKey(found) : keyOrPath, path: found?.path ?? keyOrPath, title: found?.title })
              }}
            />
          ) : useGitWorkbench ? (
            <GitWorktreeInspectorTab
              sessionId={sessionId}
              deviceId={deviceId}
              projectId={projectId}
              project={project}
              cwd={cwd}
              sessionPrivacy={sessionPrivacy}
              availableAgents={availableAgents}
              sessions={sessions}
              onOpenFile={(req) => {
                store.openFile(req)
                pushEntry({ view: 'file', fileKey: openFileKey(req), path: req.path })
                setTab('files')
              }}
              onOpenSession={(sid) => {
                onClose()
                onOpenSession?.(sid)
              }}
              onSendChatFeedback={(text) => {
                onClose()
                onSendChatFeedback?.(text)
              }}
            />
          ) : (
            <ChangesTab
              store={store}
              deviceId={deviceId}
              sessionId={sessionId}
              cwd={cwd}
              onOpenFile={(path) => {
                store.openFile({ path })
                pushEntry({ view: 'file', fileKey: openFileKey({ path }), path })
                setTab('files')
              }}
            />
          )}
        </div>
      </div>
    </Overlay>
  )
}
