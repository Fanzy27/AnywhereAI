/**
 * Anchor 1 · Unified Directory & Branch Context Bar directly above the Chat Composer (Scheme 1).
 *
 * Consolidates workspace directory selection and Git branch/Worktree controls into one clean strip
 * above the composer (`📁 Project / Directory ⌄ | ⎇ main ⌄`) without repeating the device name or
 * duplicating the directory selector inside the composer bottom toolbar.
 *
 * Pure microkernel degradation: when the Git & Worktree plugin is disabled/uninstalled or
 * `sessionPrivacy === 'sensitive'`, this bar disappears completely and the composer seamlessly
 * restores the native bottom `WorkspaceControl`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  GitBranch,
  GitFork,
  Loader2,
} from 'lucide-react'
import type { Agent, Device, ProjectView } from '../../data/types'
import { useT } from '../../lib/i18n'
import { useFileReveal } from '../../lib/fileReveal'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import { Button, cx } from '../../ui'
import {
  allocateWorktree,
  fetchGitBranches,
  getRepoGitProbe,
  launchWorktreeAgentSession,
  notifyAllocationsMutated,
  recordRepoGitProbe,
  releaseWorktree,
  useWorkspaceAllocationsStore,
  type WorkspaceAllocationView,
} from './api'
import { GIT_WORKTREE_PLUGIN_ID, useGitWorktreeActive } from './constants'
import type { DraftPluginOptionsMap } from '../plugins/DraftSessionOptionsSlot'
import './git-worktree.css'

export interface GitWorktreeContextBarProps {
  mode: 'draft' | 'session'
  device?: Device
  deviceId?: string
  deviceOnline: boolean
  project?: ProjectView
  /** Available projects on the same device (draft mode lets user switch project inline). */
  projects?: readonly ProjectView[]
  cwd?: string
  agent?: Agent
  sessionId?: string
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  /** Draft mode: currently selected pluginOptions map (`community.git-worktree`). */
  draftPluginOptions?: DraftPluginOptionsMap
  /** Draft mode: update pluginOptions map (sets `useWorktree`, `baseRef`, `branchName`, `forkDirty`). */
  onChangeDraftPluginOptions?: (next: DraftPluginOptionsMap) => void
  /** Draft mode: optional callback when a worktree was pre-allocated asynchronously in background. */
  preAllocatedWorktree?: WorkspaceAllocationView | null
  onPreAllocatedWorktree?: (alloc: WorkspaceAllocationView | null, ownedByDraft?: boolean) => void
  /** Draft mode: switch matched project root directory. */
  onSelectProjectCwd?: (cwd: string) => void
  /** Native `WorkspaceControl` hoisted above the composer (eliminates bottom toolbar duplication). */
  workspaceControl?: ReactNode
  /** Session mode: currently bound worktree allocation (if this session runs in a worktree). */
  activeAllocation?: WorkspaceAllocationView | null
  /** Session mode: jump to a session bound to another worktree or newly created worktree session. */
  onOpenSession?: (sessionId: string) => void
  /** Session mode: open the right `[⎇ Git]` Inspector tab. */
  onOpenGitInspector?: (allocationId?: string) => void
}

function shortBaseName(p?: string | null): string {
  if (!p) return ''
  const clean = p.replace(/[\\/]+$/, '')
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return idx >= 0 ? clean.slice(idx + 1) : clean
}

function shortPathHint(p?: string | null): string {
  if (!p) return ''
  const norm = p.replace(/^\/(?:Users|home)\/[^/]+/, '~')
  return norm.length > 26 ? `…/${norm.split('/').filter(Boolean).slice(-2).join('/')}` : norm
}

export function GitWorktreeContextBar({
  mode,
  device,
  deviceId,
  deviceOnline,
  project,
  projects,
  cwd,
  agent,
  sessionId,
  sessionPrivacy = 'normal',
  draftPluginOptions,
  onChangeDraftPluginOptions,
  preAllocatedWorktree,
  onPreAllocatedWorktree,
  onSelectProjectCwd,
  workspaceControl,
  activeAllocation,
  onOpenSession,
  onOpenGitInspector,
}: GitWorktreeContextBarProps) {
  const t = useT()
  const liveOn = useLiveMode()
  const { toast } = useStore()
  const gitActive = useGitWorktreeActive(sessionPrivacy)

  const effectiveDeviceId = deviceId ?? device?.id ?? project?.deviceId ?? agent?.deviceId
  const repoPath = activeAllocation?.repoRoot ?? project?.rootPath ?? cwd
  const activeRevealDir = activeAllocation?.worktreePath ?? repoPath
  const dirReveal = useFileReveal({ deviceId: effectiveDeviceId, sessionId, baseDir: activeRevealDir })
  const { allocations } = useWorkspaceAllocationsStore({
    projectId: project?.id ?? null,
    sessionPrivacy,
  })

  const readyWorktrees = useMemo(
    () => allocations.filter((a) => a.status === 'ready' || a.status === 'preparing'),
    [allocations],
  )

  const [openMenu, setOpenMenu] = useState<'project' | 'branch' | null>(null)
  const [createExpanded, setCreateExpanded] = useState(false)
  const [branchInput, setBranchInput] = useState('')
  const [baseRefInput, setBaseRefInput] = useState('HEAD')
  const [forkDirty, setForkDirty] = useState(false)
  const [creating, setCreating] = useState(false)

  const [currentMainBranch, setCurrentMainBranch] = useState<string | null>(null)
  const [branches, setBranches] = useState<string[]>([])
  const [probeState, setProbeState] = useState<'idle' | 'probing' | 'git' | 'not_git' | 'error'>(() =>
    getRepoGitProbe(effectiveDeviceId, repoPath) === 'not_git' ? 'not_git' : 'idle',
  )
  const [gitProbeError, setGitProbeError] = useState<string | null>(null)
  const [loadingBranches, setLoadingBranches] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const probeSeqRef = useRef(0)
  const draftCreatedAllocIdRef = useRef<string | null>(null)

  const closeMenu = useCallback(() => {
    setOpenMenu(null)
    setCreateExpanded(false)
  }, [])

  useEffect(() => {
    if (!openMenu) return
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) closeMenu()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenu()
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [openMenu, closeMenu])

  // Load current repository branch when repo/device changes or when opening branch menu.
  const loadBranches = useCallback(async () => {
    if (!liveOn || !gitActive || !effectiveDeviceId || !repoPath) return
    if (!deviceOnline) {
      setProbeState('error')
      setGitProbeError(t('gitWt.env.offlineFailClosed'))
      return
    }
    const seq = ++probeSeqRef.current
    setLoadingBranches(true)
    setProbeState((cur) => (cur === 'git' ? 'git' : 'probing'))
    setGitProbeError(null)
    try {
      const res = await fetchGitBranches(effectiveDeviceId, repoPath, project?.id)
      if (seq !== probeSeqRef.current) return
      const localNames = res.branches.filter((b) => !b.remote).map((b) => b.name)
      // Preserve `null` when main checkout is on detached HEAD (never impersonate `localNames[0]`).
      const mainBr = res.currentBranch ?? (localNames.length === 0 ? 'main' : null)
      recordRepoGitProbe(effectiveDeviceId, repoPath, 'git')
      setProbeState('git')
      setCurrentMainBranch(mainBr)
      setBranches(localNames)
      setBaseRefInput((cur) => (cur === 'HEAD' && (mainBr || localNames[0]) ? (mainBr ?? localNames[0]!) : cur))
    } catch (e) {
      if (seq !== probeSeqRef.current) return
      if (isApiError(e) && (e.code === 'E_DEVICE_OFFLINE' || e.code === 'E_DEVICE_UPGRADE_REQUIRED')) {
        setProbeState('error')
        setGitProbeError(t('gitWt.env.offlineFailClosed'))
      } else if (isApiError(e) && (e.code === 'E_VALIDATION' || e.code === 'E_NOT_FOUND')) {
        recordRepoGitProbe(effectiveDeviceId, repoPath, 'not_git')
        setProbeState('not_git')
        setCurrentMainBranch(null)
        setBranches([])
        setGitProbeError(t('gitWt.env.notGitRepo'))
      } else {
        setProbeState('error')
        setGitProbeError(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('gitWt.env.notGitRepo'))
      }
    } finally {
      if (seq === probeSeqRef.current) setLoadingBranches(false)
    }
  }, [liveOn, gitActive, effectiveDeviceId, repoPath, deviceOnline, project?.id, t])

  useEffect(() => {
    probeSeqRef.current += 1
    const cachedProbe = getRepoGitProbe(effectiveDeviceId, repoPath)
    setCurrentMainBranch(null)
    setBranches([])
    setBaseRefInput('HEAD')
    setBranchInput('')
    setForkDirty(false)
    setProbeState(cachedProbe === 'not_git' ? 'not_git' : 'idle')
    setGitProbeError(cachedProbe === 'not_git' ? t('gitWt.env.notGitRepo') : null)
    setOpenMenu(null)
    setCreateExpanded(false)
    if (liveOn && gitActive && effectiveDeviceId && repoPath && deviceOnline) {
      void loadBranches()
    }
    return () => {
      probeSeqRef.current += 1
    }
  }, [liveOn, gitActive, effectiveDeviceId, repoPath, deviceOnline, loadBranches, t])

  // Pure microkernel degradation: when Git & Worktree plugin is disabled/uninstalled or session is sensitive,
  // render zero extra context chrome in both active sessions and drafts (DraftSession already provides WorkspaceControl).
  if (!gitActive || !liveOn || !effectiveDeviceId) return null
  if (mode === 'session' && !repoPath) return null

  const draftGitOpts = (draftPluginOptions?.[GIT_WORKTREE_PLUGIN_ID] ?? {}) as Record<string, unknown>
  const draftUsesWorktree = mode === 'draft' && (Boolean(preAllocatedWorktree) || draftGitOpts['useWorktree'] === true)

  const projectLabel = project?.name ?? (cwd ? shortBaseName(cwd) : t('chat.workspace.default'))

  const displayedBranch = (() => {
    if (creating) return t('gitWt.env.preparing')
    if (mode === 'session' && activeAllocation) return activeAllocation.branchName
    if (mode === 'draft' && preAllocatedWorktree) return preAllocatedWorktree.branchName
    if (mode === 'draft' && draftUsesWorktree) {
      const customBr = typeof draftGitOpts['branchName'] === 'string' && draftGitOpts['branchName'].trim()
      return customBr ? customBr : t('gitWt.env.worktreeBadge')
    }
    if (probeState === 'git') return currentMainBranch ?? '(detached)'
    if (probeState === 'error') return t('gitWt.tab.git')
    return currentMainBranch ?? 'HEAD'
  })()

  const isWorktreePill = Boolean(
    (mode === 'session' && activeAllocation)
    || (mode === 'draft' && draftUsesWorktree),
  )

  // Clean degradation on non-Git directories: never display a fake `| ⎇ main ⌄` pill when the chosen directory is not a Git repository!
  const showBranchPill = Boolean(
    gitActive
    && repoPath
    && (isWorktreePill || (probeState !== 'not_git' && (probeState === 'git' || probeState === 'error' || loadingBranches))),
  )

  const handleSelectMainCheckout = () => {
    if (mode === 'draft') {
      // Best-effort cleanup of an unsubmitted clean worktree newly created in this draft bar.
      if (preAllocatedWorktree && draftCreatedAllocIdRef.current === preAllocatedWorktree.id && preAllocatedWorktree.refcount === 0) {
        const orphanId = preAllocatedWorktree.id
        draftCreatedAllocIdRef.current = null
        void releaseWorktree(orphanId, {
          force: true,
          deleteBranch: true,
          confirmDestructive: true,
        }).then(() => notifyAllocationsMutated()).catch(() => undefined)
      }
      onPreAllocatedWorktree?.(null, false)
      if (onChangeDraftPluginOptions) {
        const next = { ...(draftPluginOptions ?? {}) }
        next[GIT_WORKTREE_PLUGIN_ID] = {
          ...(next[GIT_WORKTREE_PLUGIN_ID] ?? {}),
          useWorktree: false,
        }
        onChangeDraftPluginOptions(next)
      }
      closeMenu()
      return
    }
    closeMenu()
    onOpenGitInspector?.()
  }

  const handleCreateWorktree = async () => {
    if (!effectiveDeviceId || !repoPath || creating) return
    if (!deviceOnline) {
      toast(t('gitWt.env.offlineFailClosed'), { tone: 'danger' })
      return
    }
    const cleanBranch = branchInput.trim() || undefined
    const cleanBase = baseRefInput.trim() || currentMainBranch || 'HEAD'

    setCreating(true)
    closeMenu()
    try {
      if (mode === 'draft') {
        // Asynchronous background creation while user keeps composing!
        const res = await allocateWorktree({
          deviceId: effectiveDeviceId,
          ...(project?.id ? { projectId: project.id } : {}),
          repoRoot: repoPath,
          ...(cleanBranch ? { branchName: cleanBranch } : {}),
          baseRef: cleanBase,
          forkDirty,
          meta: {
            requestedFrom: 'composer_context_bar',
            ...(agent ? { agentId: agent.id, agentName: agent.name } : {}),
          },
        })
        notifyAllocationsMutated()
        draftCreatedAllocIdRef.current = res.allocation.id
        onPreAllocatedWorktree?.(res.allocation, true)
        if (onChangeDraftPluginOptions) {
          onChangeDraftPluginOptions({
            ...(draftPluginOptions ?? {}),
            [GIT_WORKTREE_PLUGIN_ID]: {
              useWorktree: false, // Already allocated via allocationId — avoid double allocation on POST /sessions
              baseRef: cleanBase,
              branchName: res.allocation.branchName,
              forkDirty,
            },
          })
        }
        setBranchInput('')
        toast(t('gitWt.env.createdToast', { branch: res.allocation.branchName }), { tone: 'ok' })
      } else if (agent) {
        // Active session: create isolated worktree + new session in background without blocking main checkout
        const launched = await launchWorktreeAgentSession({
          deviceId: effectiveDeviceId,
          ...(project?.id ? { projectId: project.id } : {}),
          repoRoot: repoPath,
          agentId: agent.id,
          agentName: agent.name,
          ...(cleanBranch ? { branchName: cleanBranch } : {}),
          baseRef: cleanBase,
          forkDirty,
          meta: { requestedFrom: 'composer_context_bar', fromSessionId: sessionId },
        })
        setBranchInput('')
        toast(t('gitWt.env.createdToast', { branch: launched.allocation.branchName }), { tone: 'ok' })
        onOpenSession?.(launched.sessionId)
      }
    } catch (e) {
      toast(
        isApiError(e) ? errText(t, e.code, e.details, e.message) : t('gitWt.env.offlineFailClosed'),
        { tone: 'danger' },
      )
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="gw-env-wrap" ref={rootRef} data-testid="git-worktree-context-bar" data-mode={mode}>
      <div className="gw-env-bar" role="toolbar" aria-label={t('gitWt.env.selectBranch')}>
        {workspaceControl ? (
          <div className="gw-env-ws-slot" data-testid="gw-env-project">
            {workspaceControl}
          </div>
        ) : mode === 'draft' && projects && projects.length > 0 && onSelectProjectCwd ? (
          <button
            type="button"
            className={cx('gw-env-seg', openMenu === 'project' && 'is-open')}
            data-testid="gw-env-project"
            aria-expanded={openMenu === 'project'}
            aria-haspopup="menu"
            onClick={() => setOpenMenu((m) => (m === 'project' ? null : 'project'))}
          >
            <Folder size={13} strokeWidth={1.75} aria-hidden />
            <span className="gw-env-seg-label">{projectLabel}</span>
            <ChevronDown size={11.5} className="gw-env-chev" aria-hidden />
          </button>
        ) : (
          <span className="gw-env-seg" title={repoPath ?? projectLabel} data-testid="gw-env-project">
            <Folder size={13} strokeWidth={1.75} aria-hidden />
            <span className="gw-env-seg-label">{projectLabel}</span>
          </span>
        )}

        {showBranchPill && (
          <>
            <span className="gw-env-seg-sep" aria-hidden />
            <button
              type="button"
              className={cx(
                'gw-env-seg is-branch',
                isWorktreePill && 'is-worktree',
                creating && 'is-preparing',
                openMenu === 'branch' && 'is-open',
              )}
              data-testid="gw-env-branch-trigger"
              aria-expanded={openMenu === 'branch'}
              aria-haspopup="dialog"
              disabled={creating}
              onClick={() => {
                setOpenMenu((m) => {
                  const next = m === 'branch' ? null : 'branch'
                  if (next === 'branch') void loadBranches()
                  return next
                })
              }}
            >
              {creating ? (
                <Loader2 size={12.5} className="cx-spin" aria-hidden />
              ) : isWorktreePill ? (
                <GitFork size={12.5} strokeWidth={1.85} aria-hidden />
              ) : (
                <GitBranch size={12.5} strokeWidth={1.85} aria-hidden />
              )}
              <span className="gw-env-seg-label">{displayedBranch}</span>
              <ChevronDown size={11.5} className="gw-env-chev" aria-hidden />
            </button>
          </>
        )}
      </div>

      {/* Project quick-picker popover (Draft mode) */}
      {openMenu === 'project' && projects && onSelectProjectCwd && (
        <div className="gw-popover" role="menu" data-testid="gw-project-popover">
          {projects.map((p) => {
            const active = p.id === project?.id
            return (
              <button
                key={p.id}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={cx('gw-pop-item', active && 'is-selected')}
                onClick={() => {
                  onSelectProjectCwd(p.rootPath)
                  closeMenu()
                }}
              >
                <span className="gw-pop-ic"><Folder size={14} aria-hidden /></span>
                <span className="gw-pop-copy">
                  <span className="gw-pop-label">{p.name}</span>
                  <span className="gw-pop-sub">{shortPathHint(p.rootPath)}</span>
                </span>
                {active && <Check size={14} className="gw-pop-check" aria-hidden />}
              </button>
            )
          })}
        </div>
      )}

      {/* Minimalist Branch & New Worktree Popover (Matches Reference Screenshot) */}
      {openMenu === 'branch' && showBranchPill && (
        <div className="gw-popover" role="dialog" aria-label={t('gitWt.env.selectBranch')} data-testid="gw-branch-popover">
          <div className="gw-pop-proj">
            <Folder size={14} strokeWidth={1.75} aria-hidden />
            <span>{projectLabel}</span>
            {repoPath && <span className="gw-pop-proj-path" title={repoPath}>{shortPathHint(repoPath)}</span>}
            {activeRevealDir && (
              <button
                type="button"
                className="orca-icon-btn"
                data-testid="gw-pop-reveal-dir"
                title={dirReveal.hint}
                aria-label={dirReveal.label}
                onClick={() => {
                  closeMenu()
                  void dirReveal.reveal(activeRevealDir)
                }}
              >
                <FolderOpen size={12.5} aria-hidden />
              </button>
            )}
          </div>

          {probeState === 'git' && (
            <button
              type="button"
              className={cx('gw-pop-item', !isWorktreePill && 'is-selected')}
              data-testid="gw-pop-main-branch"
              onClick={handleSelectMainCheckout}
            >
              <span className="gw-pop-ic"><GitBranch size={14} aria-hidden /></span>
              <span className="gw-pop-copy">
                <span className="gw-pop-label">{currentMainBranch ?? '(detached)'}</span>
                <span className="gw-pop-sub">{t('gitWt.env.currentBranch')}</span>
              </span>
              {!isWorktreePill && <Check size={14} className="gw-pop-check" aria-hidden />}
            </button>
          )}

          {readyWorktrees.length > 0 && (
            <>
              <div className="gw-pop-sec">{t('gitWt.env.activeWorktrees')} ({readyWorktrees.length})</div>
              {readyWorktrees.slice(0, 5).map((wt) => {
                const isCurrent =
                  (mode === 'session' && activeAllocation?.id === wt.id)
                  || (mode === 'draft' && preAllocatedWorktree?.id === wt.id)
                const boundSid = wt.activeSessionIds?.[0]
                const agentLabel = typeof wt.meta?.['agentName'] === 'string' ? wt.meta['agentName'] : ''
                return (
                  <button
                    key={wt.id}
                    type="button"
                    className={cx('gw-pop-item', isCurrent && 'is-selected')}
                    data-testid={`gw-pop-wt-${wt.id}`}
                    onClick={() => {
                      if (mode === 'draft') {
                        draftCreatedAllocIdRef.current = null
                        onPreAllocatedWorktree?.(wt, false)
                        closeMenu()
                      } else if (boundSid && boundSid !== sessionId && onOpenSession) {
                        onOpenSession(boundSid)
                        closeMenu()
                      } else {
                        onOpenGitInspector?.(wt.id)
                        closeMenu()
                      }
                    }}
                  >
                    <span className="gw-pop-ic"><GitFork size={13.5} aria-hidden /></span>
                    <span className="gw-pop-copy">
                      <span className="gw-pop-label">{wt.branchName}</span>
                      <span className="gw-pop-sub">
                        {wt.status === 'preparing'
                          ? t('gitWt.env.preparing')
                          : [agentLabel, wt.baseRef ? `← ${wt.baseRef}` : ''].filter(Boolean).join(' · ') || t('gitWt.wt.status.ready')}
                      </span>
                    </span>
                    {isCurrent && <Check size={14} className="gw-pop-check" aria-hidden />}
                  </button>
                )
              })}
            </>
          )}

          <div className="gw-pop-sep" />

          {gitProbeError && (
            <div className="gw-pop-warn" role="alert" data-testid="gw-pop-error">
              <AlertTriangle size={12.5} style={{ verticalAlign: '-2px', marginRight: 5 }} aria-hidden />
              {gitProbeError}
            </div>
          )}

          <button
            type="button"
            className="gw-pop-item"
            data-testid="gw-pop-new-worktree-btn"
            disabled={Boolean(gitProbeError) || !deviceOnline || loadingBranches}
            onClick={() => setCreateExpanded((v) => !v)}
          >
            <span className="gw-pop-ic"><GitFork size={14} aria-hidden /></span>
            <span className="gw-pop-copy">
              <span className="gw-pop-label">{t('gitWt.env.newWorktree')}</span>
              <span className="gw-pop-sub">{t('gitWt.env.newWorktreeSub')}</span>
            </span>
          </button>

          {createExpanded && !gitProbeError && (
            <div className="gw-pop-create" data-testid="gw-pop-create-form">
              <div className="gw-pop-field">
                <label htmlFor="gw-new-branch-input">{t('gitWt.env.branchNameLabel')}</label>
                <input
                  id="gw-new-branch-input"
                  className="gw-pop-input"
                  data-testid="gw-new-branch-input"
                  value={branchInput}
                  placeholder={t('gitWt.env.branchNamePh')}
                  autoFocus
                  onChange={(e) => setBranchInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void handleCreateWorktree()
                    }
                  }}
                />
              </div>
              <div className="gw-pop-field">
                <label htmlFor="gw-new-base-select">{t('gitWt.env.baseRefLabel')}</label>
                {branches.length > 0 ? (
                  <select
                    id="gw-new-base-select"
                    className="gw-pop-select"
                    value={baseRefInput}
                    onChange={(e) => setBaseRefInput(e.target.value)}
                  >
                    {branches.map((b) => (
                      <option key={b} value={b}>{b}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="gw-new-base-select"
                    className="gw-pop-input"
                    value={baseRefInput}
                    onChange={(e) => setBaseRefInput(e.target.value)}
                  />
                )}
              </div>
              <label className="gw-pop-checkrow">
                <input
                  type="checkbox"
                  checked={forkDirty}
                  onChange={(e) => setForkDirty(e.target.checked)}
                />
                <span>{t('gitWt.env.forkDirty')}</span>
              </label>
              <div className="gw-pop-actions">
                <Button size="sm" variant="ghost" onClick={() => setCreateExpanded(false)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  data-testid="gw-pop-create-submit"
                  disabled={creating || !deviceOnline}
                  onClick={() => void handleCreateWorktree()}
                >
                  {t('gitWt.env.createAction')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
