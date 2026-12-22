/**
 * Lightweight mobile read-only Files & Changes Diff drawer (Batch 4 · H2 / §6.3).
 *
 * Intentionally omits multi-tab Terminal & embedded Browser on 390px phone screens,
 * giving mobile users clean read-only file browsing, file preview, and change diffs.
 */
import { useEffect, useState } from 'react'
import { Files, GitBranch } from 'lucide-react'
import type { Agent, ProjectView, Session } from '../../data/types'
import { useLiveMode } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { Overlay, Segmented } from '../../ui'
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
  const [entry, setEntry] = useState<FileHistoryEntry>({ view: 'hub' })
  const [treeOpen, setTreeOpen] = useState(false)

  useEffect(() => {
    if (!open) return
    setTab(initialTab)
    if (initialTab === 'files' && store.activePath) {
      const f = store.files.find((x) => openFileKey(x) === store.activePath)
      setEntry({ view: 'file', fileKey: store.activePath, path: f?.path ?? store.activePath, title: f?.title })
    } else if (initialTab === 'files') {
      setEntry({ view: 'hub' })
    }
  }, [open, initialTab, store.activePath, store.files])

  if (!open) return null

  const changesCount = store.changes.length

  return (
    <Overlay
      open
      wide
      title={t('wb.tabs.files')}
      onClose={onClose}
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
              deviceId={deviceId}
              sessionId={sessionId}
              visible={open}
              entry={entry}
              treeOpen={treeOpen}
              allowChanges={false}
              onNavigate={(next) => setEntry(next)}
              onToggleTree={(v) => setTreeOpen((cur) => (v === undefined ? !cur : v))}
              onOpenFile={(req) => {
                store.openFile(req)
                setEntry({ view: 'file', fileKey: openFileKey(req), path: req.path, title: req.title })
              }}
              onOpenPresented={(keyOrPath) => {
                store.openPresented(keyOrPath)
                const found = store.files.find((x) => openFileKey(x) === keyOrPath || x.path === keyOrPath)
                setEntry({ view: 'file', fileKey: found ? openFileKey(found) : keyOrPath, path: found?.path ?? keyOrPath, title: found?.title })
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
                setEntry({ view: 'file', fileKey: openFileKey(req), path: req.path })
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
                setEntry({ view: 'file', fileKey: openFileKey({ path }), path })
                setTab('files')
              }}
            />
          )}
        </div>
      </div>
    </Overlay>
  )
}
