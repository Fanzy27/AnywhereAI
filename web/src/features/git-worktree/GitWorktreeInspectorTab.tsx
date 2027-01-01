/**
 * Anchor 3 · Right `.topstrip` Unified Multi-Tab Inspector `[⎇ Git]` Workbench (Scheme C).
 *
 * Replaces Core `Changes` (`replacesCoreTab: "changes"`) when the `Git & Worktree` plugin is enabled
 * in a non-sensitive session, and seamlessly hands back to Core `Changes` when disabled/uninstalled.
 *
 * Three native sub-views:
 *  1. 变更 Diff: Unified diff with open-in-sibling-File-tab (`↗`), cross-worktree overlap tags,
 *     click-line inline review annotations + 1-click feedback into Agent chat, and quick commit.
 *  2. 分支图: Real Git data-driven inline SVG multi-branch DAG commit graph + commit detail drawer +
 *     "New Worktree from Commit".
 *  3. Worktrees: Cross-worktree same-file conflict alerts, new isolated Worktree creation,
 *     Ship-or-Delete closure (Merge / PR / Safe Cleanup preserving unmerged branches),
 *     and Kept Branches re-mount.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import {
  AlertTriangle,
  Archive,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderOpen,
  GitBranch,
  GitCommit,
  GitFork,
  GitMerge,
  GitPullRequest,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Trash2,
} from 'lucide-react'
import type { Agent, ProjectView, Session } from '../../data/types'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useFileReveal } from '../../lib/fileReveal'
import { useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import { requestChatInsertRef } from '../../kernel/selectionRevealBus'
import { prefillDraft } from '../chat/prefill'
import { Button, Overlay, cx } from '../../ui'
import { FileContextMenu, type FileContextMenuState } from '../inspector/FileContextMenu'
import {
  allocateWorktree,
  commitGitWorktree,
  fetchGitBranches,
  fetchGitDiff,
  fetchGitLog,
  fetchGitStatus,
  inspectWorktreeLiveMetrics,
  mergeWorktree,
  notifyAllocationsMutated,
  patchWorktreeMeta,
  prepareGitPr,
  pushGitBranch,
  recordRepoGitProbe,
  releaseWorktree,
  updateAllocationMetricsSnapshot,
  useWorkspaceAllocationsStore,
  type GitBranchesView,
  type GitPrPrepareView,
  type GitStatusView,
  type WorkspaceAllocationView,
  type WorktreeLiveMetrics,
} from './api'
import {
  GIT_WORKTREE_PLUGIN_ID,
  consumeLatestGitInspectorNav,
  getLatestGitInspectorNav,
  subscribeGitInspectorNav,
  type GitInspectorSubTab,
} from './constants'
import {
  buildDagEdgePath,
  computeCommitDagLayout,
  type DagCommitInput,
} from './dagLayout'
import {
  buildReviewFeedbackMessage,
  computeCrossWorktreeConflicts,
  parseUnifiedDiff,
  summarizeDiffStats,
  type DiffReviewAnnotation,
  type ParsedDiffFile,
  type ParsedDiffLine,
} from './diffParser'
import './git-worktree.css'

export interface GitWorktreeInspectorTabProps {
  sessionId: string
  deviceId?: string
  projectId?: string
  project?: ProjectView
  cwd?: string
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  availableAgents?: readonly Agent[]
  sessions?: readonly Session[]
  onOpenFile?: (req: { path: string; line?: number }) => void
  onOpenSession?: (sessionId: string) => void
  onSendChatFeedback?: (text: string) => void
}

const DAG_ROW_H = 42
const DAG_LANE_W = 16
const DAG_PAD_L = 14
const EMPTY_ANNOTATIONS: DiffReviewAnnotation[] = []

function joinRepoPath(repoRoot: string, relPath: string): string {
  if (!relPath) return repoRoot
  if (relPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relPath)) return relPath
  const cleanRoot = repoRoot.replace(/\/+$/, '')
  const cleanRel = relPath.replace(/^\/+/, '')
  return cleanRoot ? `${cleanRoot}/${cleanRel}` : cleanRel
}

function splitFilePath(p: string): { name: string; dir: string } {
  const idx = p.lastIndexOf('/')
  if (idx < 0) return { name: p, dir: '' }
  return { name: p.slice(idx + 1), dir: p.slice(0, idx) }
}

function relIsoTime(iso: string, lang: 'zh' | 'en'): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60_000))
  if (diffMin < 1) return lang === 'zh' ? '刚刚' : 'now'
  if (diffMin < 60) return lang === 'zh' ? `${diffMin} 分钟前` : `${diffMin}m`
  const h = Math.round(diffMin / 60)
  if (h < 24) return lang === 'zh' ? `${h} 小时前` : `${h}h`
  const d = Math.round(h / 24)
  return lang === 'zh' ? `${d} 天前` : `${d}d`
}

export function GitWorktreeInspectorTab({
  sessionId,
  deviceId,
  projectId,
  project,
  cwd,
  sessionPrivacy = 'normal',
  sessions = [],
  onOpenFile,
  onOpenSession,
  onSendChatFeedback,
}: GitWorktreeInspectorTabProps) {
  const t = useT()
  const lang = useLang()
  const liveOn = useLiveMode()
  const { toast } = useStore()

  const effectiveDeviceId = deviceId ?? project?.deviceId
  const effectiveProjectId = projectId ?? project?.id
  const { allocations, refresh: refreshAllocations } = useWorkspaceAllocationsStore({
    projectId: effectiveProjectId ?? null,
    sessionPrivacy,
  })

  const [subTab, setSubTab] = useState<GitInspectorSubTab>('diff')
  const [focusedAllocId, setFocusedAllocId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // Live Git inspection states
  const [status, setStatus] = useState<GitStatusView | null>(null)
  const [diffFiles, setDiffFiles] = useState<ParsedDiffFile[]>([])
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set())
  const [commits, setCommits] = useState<DagCommitInput[]>([])
  const [branchesData, setBranchesData] = useState<GitBranchesView | null>(null)
  const [graphScope, setGraphScope] = useState<'all' | 'current'>('all')
  const [selectedCommitSha, setSelectedCommitSha] = useState<string | null>(null)
  const [metricsByAlloc, setMetricsByAlloc] = useState<Map<string, WorktreeLiveMetrics>>(() => new Map())

  // Inline diff review annotations (bucketed per inspected worktree/cwd so notes never bleed across branches)
  const [editingLineKey, setEditingLineKey] = useState<string | null>(null)
  const [editingLineDraft, setEditingLineDraft] = useState('')
  const [annotationsByScope, setAnnotationsByScope] = useState<Record<string, DiffReviewAnnotation[]>>({})

  // Quick commit input
  const [commitMsg, setCommitMsg] = useState('')
  const [committing, setCommitting] = useState(false)

  // Modals (Ship-or-Delete + Create)
  const [mergeTarget, setMergeTarget] = useState<WorkspaceAllocationView | null>(null)
  const [mergeAck, setMergeAck] = useState(false)
  const [prTarget, setPrTarget] = useState<WorkspaceAllocationView | null>(null)
  const [prPrepared, setPrPrepared] = useState<GitPrPrepareView | null>(null)
  const [prTitle, setPrTitle] = useState('')
  const [prBaseRef, setPrBaseRef] = useState('main')
  const [prBody, setPrBody] = useState('')
  const [prRemoteUrl, setPrRemoteUrl] = useState('')
  const [prAck, setPrAck] = useState(false)
  const [cleanTarget, setCleanTarget] = useState<WorkspaceAllocationView | null>(null)
  const [cleanDeleteBranch, setCleanDeleteBranch] = useState(false)
  const [cleanAck, setCleanAck] = useState(false)

  const [createModalOpen, setCreateModalOpen] = useState(false)
  const [dispatchBaseRef, setDispatchBaseRef] = useState('main')
  const [dispatchBranch, setDispatchBranch] = useState('')
  const [dispatchForkDirty, setDispatchForkDirty] = useState(false)
  const [modalBusy, setModalBusy] = useState(false)

  const loadSeqRef = useRef(0)
  const lastConsumedIntentIdRef = useRef(0)
  const prSeqRef = useRef(0)
  const prDirtyRef = useRef<{ title: boolean; body: boolean }>({ title: false, body: false })
  const prPushedAllocIdRef = useRef<string | null>(null)

  const activeWorktrees = useMemo(
    () => allocations.filter((a) => a.status === 'ready' || a.status === 'preparing'),
    [allocations],
  )
  const keptBranchAllocs = useMemo(() => {
    const activeBranches = new Set(activeWorktrees.map((a) => a.branchName))
    const localBranchSet = branchesData ? new Set(branchesData.branches.filter((b) => !b.remote).map((b) => b.name)) : null
    const seen = new Set<string>()
    const out: WorkspaceAllocationView[] = []
    for (const a of allocations) {
      if (a.status !== 'released') continue
      if (a.meta?.['keptBranch'] !== true) continue
      if (activeBranches.has(a.branchName) || seen.has(a.branchName)) continue
      if (localBranchSet && !localBranchSet.has(a.branchName)) continue
      seen.add(a.branchName)
      out.push(a)
    }
    return out
  }, [allocations, activeWorktrees, branchesData])

  // Determine the focused worktree allocation (explicitly picked -> bound to current session -> null for main checkout).
  const sessionBoundAlloc = useMemo(() => {
    const byBind = activeWorktrees.find((a) => a.activeSessionIds?.includes(sessionId))
    if (byBind) return byBind
    if (cwd) {
      const norm = cwd.replace(/\/+$/, '')
      const byCwd = activeWorktrees.find((a) => a.worktreePath.replace(/\/+$/, '') === norm)
      if (byCwd) return byCwd
    }
    return null
  }, [activeWorktrees, sessionId, cwd])

  const focusedAlloc = useMemo(() => {
    if (focusedAllocId) {
      const found = activeWorktrees.find((a) => a.id === focusedAllocId)
      if (found) return found
    }
    return sessionBoundAlloc
  }, [focusedAllocId, activeWorktrees, sessionBoundAlloc])

  const inspectedRepoPath = focusedAlloc?.worktreePath ?? cwd ?? project?.rootPath
  const mainRepoRoot = focusedAlloc?.repoRoot ?? project?.rootPath ?? cwd
  const annotationScopeKey = focusedAlloc?.id ?? (inspectedRepoPath ? `cwd:${inspectedRepoPath.replace(/\/+$/, '')}` : 'main')
  const annotations = annotationsByScope[annotationScopeKey] ?? EMPTY_ANNOTATIONS
  const fileReveal = useFileReveal({ deviceId: effectiveDeviceId, sessionId, baseDir: inspectedRepoPath })
  const [ctxMenu, setCtxMenu] = useState<FileContextMenuState | null>(null)

  const openDiffFileMenu = useCallback((relPath: string, ev: MouseEvent) => {
    if (!inspectedRepoPath) return
    ev.preventDefault()
    ev.stopPropagation()
    const fullPath = joinRepoPath(inspectedRepoPath, relPath)
    setCtxMenu({
      x: ev.clientX,
      y: ev.clientY,
      items: [
        ...(onOpenFile
          ? [{
              id: 'open',
              label: t('gitWt.diff.openFileTab'),
              icon: <ArrowUpRight size={13} />,
              onSelect: () => onOpenFile({ path: fullPath }),
            }]
          : []),
        {
          id: 'reveal',
          label: fileReveal.label,
          hint: fileReveal.hint,
          disabled: !fileReveal.canRevealNative,
          icon: <FolderOpen size={13} />,
          separatorBefore: Boolean(onOpenFile),
          onSelect: () => { void fileReveal.reveal(fullPath) },
        },
        {
          id: 'copy-path',
          label: t('wb.reveal.fallbackCopy'),
          icon: <Copy size={13} />,
          onSelect: () => { void fileReveal.copyPath(fullPath) },
        },
      ],
    })
  }, [inspectedRepoPath, onOpenFile, t, fileReveal])

  const formatErr = useCallback(
    (e: unknown) => (isApiError(e) ? errText(t, e.code, e.details, e.message) : e instanceof Error ? e.message : t('live.err.E_NETWORK')),
    [t],
  )

  // Reset per-session/project transient workbench state when switching sessions or projects.
  useEffect(() => {
    loadSeqRef.current += 1
    prSeqRef.current += 1
    prPushedAllocIdRef.current = null
    setFocusedAllocId(null)
    setAnnotationsByScope({})
    setEditingLineKey(null)
    setEditingLineDraft('')
    setCommitMsg('')
    setCollapsedFiles(new Set())
    setSelectedCommitSha(null)
    setStatus(null)
    setDiffFiles([])
    setCommits([])
    setBranchesData(null)
    setErrorMsg(null)
    setMergeTarget(null)
    setPrTarget(null)
    setPrPrepared(null)
    setCleanTarget(null)
    setCreateModalOpen(false)
  }, [sessionId, effectiveProjectId])

  useEffect(() => {
    setEditingLineKey(null)
    setEditingLineDraft('')
  }, [focusedAlloc?.id])

  // Consume navigation intents from left rail micro-tags or header pills (strictly once per intent ID).
  const applyNavIntent = useCallback((intent: ReturnType<typeof getLatestGitInspectorNav>) => {
    if (!intent) return
    if (intent.sessionId && intent.sessionId !== sessionId) return
    if (intent.id <= lastConsumedIntentIdRef.current) return
    lastConsumedIntentIdRef.current = intent.id
    consumeLatestGitInspectorNav(intent.id)
    setSubTab(intent.subTab)
    if (intent.allocationId) setFocusedAllocId(intent.allocationId)
    if (intent.openModal === 'create') {
      setCreateModalOpen(true)
    }
  }, [sessionId])

  useEffect(() => {
    const latest = getLatestGitInspectorNav()
    if (latest && (!latest.sessionId || latest.sessionId === sessionId)) {
      applyNavIntent(latest)
    }
    return subscribeGitInspectorNav((intent) => applyNavIntent(intent))
  }, [sessionId, applyNavIntent])

  const activeWorktreesRef = useRef(activeWorktrees)
  activeWorktreesRef.current = activeWorktrees
  const activeWorktreesSig = useMemo(
    () => activeWorktrees.map((a) => `${a.id}:${a.status}:${a.branchName}:${a.worktreePath}:${a.updatedAt}`).join('|'),
    [activeWorktrees],
  )
  const focusedAllocBranch = focusedAlloc?.branchName ?? null

  // Load real Git status, diff, branches, DAG log, and active worktree metrics for conflict detection.
  const loadGitData = useCallback(async () => {
    if (!liveOn || sessionPrivacy === 'sensitive' || !effectiveDeviceId || !inspectedRepoPath) return
    const seq = ++loadSeqRef.current
    setLoading(true)
    setErrorMsg(null)
    try {
      const repoForGraph = mainRepoRoot ?? inspectedRepoPath
      let st: GitStatusView
      try {
        st = await fetchGitStatus(effectiveDeviceId, inspectedRepoPath, effectiveProjectId)
        recordRepoGitProbe(effectiveDeviceId, inspectedRepoPath, 'git')
        if (mainRepoRoot && mainRepoRoot !== inspectedRepoPath) {
          recordRepoGitProbe(effectiveDeviceId, mainRepoRoot, 'git')
        }
      } catch (err) {
        if (
          !focusedAlloc
          && isApiError(err)
          && (err.code === 'E_VALIDATION' || err.code === 'E_NOT_FOUND')
        ) {
          recordRepoGitProbe(effectiveDeviceId, inspectedRepoPath, 'not_git')
        }
        throw err
      }
      const [diffRes, brRes, logRes] = await Promise.all([
        fetchGitDiff(effectiveDeviceId, inspectedRepoPath, {
          ...(st.headSha ? { baseRef: 'HEAD' } : {}),
          projectId: effectiveProjectId,
          maxBytes: 262_144,
        }),
        fetchGitBranches(effectiveDeviceId, repoForGraph, effectiveProjectId),
        fetchGitLog(effectiveDeviceId, repoForGraph, {
          allBranches: graphScope === 'all',
          ref: graphScope === 'current' ? (focusedAllocBranch ?? undefined) : undefined,
          includeStat: true,
          limit: 40,
          projectId: effectiveProjectId,
        }).catch(() => ({ verb: 'git.log' as const, repoRoot: repoForGraph, commits: [] as DagCommitInput[] })),
      ])
      if (seq !== loadSeqRef.current) return
      const parsedFiles = parseUnifiedDiff(diffRes.diff, st.files)
      setStatus(st)
      setDiffFiles(parsedFiles)
      setBranchesData(brRes)
      setCommits(logRes.commits)
      if (logRes.commits.length > 0) {
        setSelectedCommitSha((cur) => (cur && logRes.commits.some((c) => c.sha === cur) ? cur : logRes.commits[0]!.sha))
      } else {
        setSelectedCommitSha(null)
      }

      const localNames = brRes.branches.filter((b) => !b.remote).map((b) => b.name)
      const resolvedMainBranch = localNames.includes('main')
        ? 'main'
        : localNames.includes('master')
          ? 'master'
          : (brRes.currentBranch ?? 'main')

      // Inspect active ready worktrees in parallel (bounded to 8) covering both uncommitted and committed branch changes.
      const inspectTargets = activeWorktreesRef.current.filter((a) => a.status === 'ready').slice(0, 8)
      const nextMetrics = new Map<string, WorktreeLiveMetrics>()
      await Promise.all(
        inspectTargets.map(async (wt) => {
          try {
            const metrics = await inspectWorktreeLiveMetrics(effectiveDeviceId, wt, {
              projectId: effectiveProjectId,
              defaultBaseBranch: resolvedMainBranch,
            })
            nextMetrics.set(wt.id, metrics)
          } catch {
            // Skip unreadable individual worktree without failing the whole panel.
          }
        }),
      )
      if (seq !== loadSeqRef.current) return
      setMetricsByAlloc(nextMetrics)
      updateAllocationMetricsSnapshot(nextMetrics, effectiveProjectId)
    } catch (e) {
      if (seq !== loadSeqRef.current) return
      setErrorMsg(formatErr(e))
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [liveOn, sessionPrivacy, effectiveDeviceId, inspectedRepoPath, mainRepoRoot, effectiveProjectId, graphScope, focusedAlloc, focusedAllocBranch, activeWorktreesSig, formatErr])

  useEffect(() => {
    void loadGitData()
  }, [loadGitData])

  const conflicts = useMemo(
    () =>
      computeCrossWorktreeConflicts(
        activeWorktrees.map((wt) => ({
          id: wt.id,
          branchName: wt.branchName,
          status: wt.status,
          merged: wt.meta?.['merged'] === true,
          files: metricsByAlloc.get(wt.id)?.filePaths ?? [],
        })),
      ),
    [activeWorktrees, metricsByAlloc],
  )
  const conflictByFile = useMemo(
    () => new Map(conflicts.map((c) => [c.file, c])),
    [conflicts],
  )

  const defaultMainBranch = useMemo(() => {
    const locals = branchesData?.branches.filter((b) => !b.remote).map((b) => b.name) ?? []
    if (locals.includes('main')) return 'main'
    if (locals.includes('master')) return 'master'
    return branchesData?.currentBranch ?? 'main'
  }, [branchesData])

  const dagLayout = useMemo(
    () => computeCommitDagLayout(commits, { defaultBranch: defaultMainBranch, currentBranch: status?.branch ?? null }),
    [commits, defaultMainBranch, status?.branch],
  )

  const selectedCommit = useMemo(
    () => commits.find((c) => c.sha === selectedCommitSha) ?? commits[0] ?? null,
    [commits, selectedCommitSha],
  )

  const activeBranchName = status
    ? (status.branch ?? (status.headSha ? `HEAD@${status.headSha.slice(0, 7)}` : '(detached)'))
    : (focusedAlloc?.branchName ?? defaultMainBranch)
  const diffStats = useMemo(() => summarizeDiffStats(diffFiles), [diffFiles])

  const findSessionForAlloc = useCallback(
    (wt: WorkspaceAllocationView): Session | undefined => {
      const sid = wt.activeSessionIds?.[0]
      if (sid) {
        const hit = sessions.find((s) => s.id === sid)
        if (hit) return hit
      }
      const norm = wt.worktreePath.replace(/\/+$/, '')
      return sessions.find((s) => s.cwd && s.cwd.replace(/\/+$/, '') === norm)
    },
    [sessions],
  )

  // ── Inline Review Annotations Actions ──────────────────────────────────────────────────────────

  const handleSaveAnnotation = (file: ParsedDiffFile, line: ParsedDiffLine) => {
    const comment = editingLineDraft.trim()
    if (!comment) return
    const next: DiffReviewAnnotation = {
      id: `ann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      filePath: file.path,
      lineNo: line.newLine ?? line.oldLine,
      lineKind: line.kind,
      codeLine: line.text,
      comment,
      createdAt: Date.now(),
    }
    setAnnotationsByScope((cur) => ({
      ...cur,
      [annotationScopeKey]: [...(cur[annotationScopeKey] ?? []), next],
    }))
    setEditingLineKey(null)
    setEditingLineDraft('')
  }

  const clearCurrentScopeAnnotations = () => {
    setAnnotationsByScope((cur) => {
      if (!cur[annotationScopeKey]) return cur
      const next = { ...cur }
      delete next[annotationScopeKey]
      return next
    })
  }

  const handleSendAnnotationsToAgent = () => {
    if (annotations.length === 0) return
    const payloadText = buildReviewFeedbackMessage(activeBranchName, annotations, lang)
    // When inspecting a different worktree that owns its own session, route the prefilled review directly to that session!
    if (focusedAlloc && sessionBoundAlloc?.id !== focusedAlloc.id) {
      const targetSess = findSessionForAlloc(focusedAlloc)
      if (targetSess && targetSess.id !== sessionId && onOpenSession) {
        prefillDraft(targetSess.id, payloadText)
        onOpenSession(targetSess.id)
        toast(t('gitWt.diff.sentToast', { count: annotations.length }), { tone: 'ok' })
        clearCurrentScopeAnnotations()
        return
      }
    }
    if (onSendChatFeedback) {
      onSendChatFeedback(payloadText)
    } else {
      requestChatInsertRef(
        {
          kind: 'worktree',
          pluginId: GIT_WORKTREE_PLUGIN_ID,
          trustTier: 'community_local',
          resourceId: focusedAlloc?.id ?? sessionId,
          label: `${activeBranchName} (${annotations.length})`,
          quote: payloadText,
          sessionId,
        },
        { sessionPrivacy },
      )
    }
    toast(t('gitWt.diff.sentToast', { count: annotations.length }), { tone: 'ok' })
    clearCurrentScopeAnnotations()
  }

  // ── Quick Commit ───────────────────────────────────────────────────────────────────────────────

  const handleQuickCommit = async () => {
    const msg = commitMsg.trim()
    if (!msg || !effectiveDeviceId || !inspectedRepoPath || committing) return
    setCommitting(true)
    try {
      const res = await commitGitWorktree(effectiveDeviceId, inspectedRepoPath, msg, {
        stageAll: true,
        projectId: effectiveProjectId,
      })
      setCommitMsg('')
      toast(t('gitWt.diff.committedToast', { branch: res.branch ?? activeBranchName, sha: res.commitSha.slice(0, 7) }), { tone: 'ok' })
      await loadGitData()
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setCommitting(false)
    }
  }

  // ── Ship-or-Delete Actions (Strict Human Confirmation) ─────────────────────────────────────────

  const handleConfirmMerge = async () => {
    if (!mergeTarget || !mergeAck || modalBusy) return
    setModalBusy(true)
    try {
      const res = await mergeWorktree(mergeTarget.id, {
        targetBranch: defaultMainBranch,
        noFf: true,
        confirmMerge: true,
      })
      toast(
        t('gitWt.modal.mergedToast', {
          source: res.sourceBranch,
          target: res.targetBranch,
          sha: res.mergeCommitSha.slice(0, 7),
        }),
        { tone: 'ok' },
      )
      setMergeTarget(null)
      setMergeAck(false)
      notifyAllocationsMutated()
      await Promise.all([refreshAllocations(), loadGitData()])
      setSubTab('graph')
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setModalBusy(false)
    }
  }

  const openPrModal = async (wt: WorkspaceAllocationView) => {
    const seq = ++prSeqRef.current
    const resolvedBase = wt.baseRef && wt.baseRef !== 'HEAD' ? wt.baseRef : defaultMainBranch
    prDirtyRef.current = { title: false, body: false }
    prPushedAllocIdRef.current = null
    setPrTarget(wt)
    setPrBaseRef(resolvedBase)
    setPrTitle(typeof wt.meta?.['prTitle'] === 'string' ? wt.meta['prTitle'] : `feat: ${wt.branchName}`)
    setPrBody('')
    setPrRemoteUrl('')
    setPrAck(false)
    setPrPrepared(null)
    if (!effectiveDeviceId) return
    try {
      const prep = await prepareGitPr(effectiveDeviceId, wt.worktreePath, resolvedBase, {
        headBranch: wt.branchName,
        projectId: effectiveProjectId,
      })
      if (seq !== prSeqRef.current) return
      setPrPrepared(prep)
      if (prep.commits.length > 0) {
        if (!prDirtyRef.current.title) setPrTitle(prep.commits[0]!.subject)
        if (!prDirtyRef.current.body) {
          setPrBody(
            [
              `### Commits (${prep.commits.length})`,
              ...prep.commits.slice(0, 10).map((c) => `- \`${c.shortSha}\` ${c.subject}`),
              prep.stat ? `\n### Diffstat\n\`\`\`\n${prep.stat}\n\`\`\`` : '',
            ].filter(Boolean).join('\n'),
          )
        }
      }
    } catch {
      // Allow manual PR summary even when commit history is sparse
    }
  }

  const handleConfirmPr = async () => {
    if (!prTarget || !prAck || !prTitle.trim() || modalBusy) return
    setModalBusy(true)
    try {
      const targetId = prTarget.id
      if (prRemoteUrl.trim() && effectiveDeviceId && prPushedAllocIdRef.current !== targetId) {
        await pushGitBranch(effectiveDeviceId, prTarget.worktreePath, {
          remoteUrl: prRemoteUrl.trim(),
          branchName: prTarget.branchName,
          setUpstream: true,
          projectId: effectiveProjectId,
        })
        prPushedAllocIdRef.current = targetId
      }
      await patchWorktreeMeta(targetId, {
        prTitle: prTitle.trim().slice(0, 240),
        prBaseRef: prBaseRef.trim() || defaultMainBranch,
      })
      toast(t('gitWt.modal.prCreatedToast', { title: prTitle.trim() }), { tone: 'ok' })
      prPushedAllocIdRef.current = null
      setPrTarget(null)
      notifyAllocationsMutated()
      await refreshAllocations()
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setModalBusy(false)
    }
  }

  const handleConfirmClean = async () => {
    if (!cleanTarget || !cleanAck || modalBusy) return
    setModalBusy(true)
    try {
      const m = metricsByAlloc.get(cleanTarget.id)
      const res = await releaseWorktree(cleanTarget.id, {
        deleteBranch: cleanDeleteBranch,
        confirmDestructive: true,
        force: Boolean(m?.dirty || (cleanTarget.activeSessionIds?.length ?? 0) > 0),
      })
      toast(
        t(res.branchDeleted ? 'gitWt.modal.cleanedDelToast' : 'gitWt.modal.cleanedKeepToast', {
          branch: cleanTarget.branchName,
        }),
        { tone: 'ok' },
      )
      if (focusedAllocId === cleanTarget.id) setFocusedAllocId(null)
      setCleanTarget(null)
      setCleanAck(false)
      setCleanDeleteBranch(false)
      notifyAllocationsMutated()
      await Promise.all([refreshAllocations(), loadGitData()])
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setModalBusy(false)
    }
  }

  const handleRemountKeptBranch = async (kept: WorkspaceAllocationView) => {
    if (!effectiveDeviceId || !mainRepoRoot || modalBusy) return
    setModalBusy(true)
    try {
      const res = await allocateWorktree({
        deviceId: effectiveDeviceId,
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        repoRoot: mainRepoRoot,
        branchName: kept.branchName,
        baseRef: kept.baseRef || defaultMainBranch,
        existingBranch: true,
        meta: { remountedFrom: kept.id },
      })
      toast(t('gitWt.wt.remountedToast', { branch: res.allocation.branchName }), { tone: 'ok' })
      setFocusedAllocId(res.allocation.id)
      notifyAllocationsMutated()
      await Promise.all([refreshAllocations(), loadGitData()])
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setModalBusy(false)
    }
  }

  // ── Create Isolated Worktree ───────────────────────────────────────────────────────────────────

  const openCreateModal = (baseRefOverride?: string) => {
    setCreateModalOpen(true)
    setDispatchBaseRef(baseRefOverride ?? defaultMainBranch)
    setDispatchBranch('')
    setDispatchForkDirty(false)
  }

  const handleCreateWorktreeModal = async () => {
    if (!createModalOpen || !effectiveDeviceId || !mainRepoRoot || modalBusy) return
    setModalBusy(true)
    try {
      const res = await allocateWorktree({
        deviceId: effectiveDeviceId,
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        repoRoot: mainRepoRoot,
        ...(dispatchBranch.trim() ? { branchName: dispatchBranch.trim() } : {}),
        baseRef: dispatchBaseRef.trim() || defaultMainBranch,
        forkDirty: dispatchForkDirty,
        meta: { requestedFrom: 'git_inspector' },
      })
      toast(t('gitWt.env.createdToast', { branch: res.allocation.branchName }), { tone: 'ok' })
      setFocusedAllocId(res.allocation.id)
      setCreateModalOpen(false)
      notifyAllocationsMutated()
      await Promise.all([refreshAllocations(), loadGitData()])
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setModalBusy(false)
    }
  }

  // ── Render ─────────────────────────────────────────────────────────────────────────────────────

  const dagLaneW = dagLayout.laneCount > 8 ? 11 : dagLayout.laneCount > 5 ? 13 : DAG_LANE_W
  const graphPadLeft = DAG_PAD_L + Math.max(1, dagLayout.laneCount) * dagLaneW + 8
  const svgHeight = Math.max(DAG_ROW_H, dagLayout.nodes.length * DAG_ROW_H)

  return (
    <div className="gw-insp" data-testid="git-worktree-inspector">
      {/* Slim Secondary Sub-Toolbar */}
      <div className="gw-subbar">
        <div className="gw-subtabs" role="tablist" aria-label={t('gitWt.tab.git')}>
          <button
            type="button"
            role="tab"
            className={cx('gw-subtab', subTab === 'diff' && 'is-on')}
            aria-selected={subTab === 'diff'}
            data-testid="gw-subtab-diff"
            onClick={() => setSubTab('diff')}
          >
            <span>{t('gitWt.sub.diff')}</span>
            {diffFiles.length > 0 && <span className="gw-cnt">{diffFiles.length}</span>}
          </button>
          <button
            type="button"
            role="tab"
            className={cx('gw-subtab', subTab === 'graph' && 'is-on')}
            aria-selected={subTab === 'graph'}
            data-testid="gw-subtab-graph"
            onClick={() => setSubTab('graph')}
          >
            <span>{t('gitWt.sub.graph')}</span>
          </button>
          <button
            type="button"
            role="tab"
            className={cx('gw-subtab', subTab === 'worktrees' && 'is-on')}
            aria-selected={subTab === 'worktrees'}
            data-testid="gw-subtab-worktrees"
            onClick={() => setSubTab('worktrees')}
          >
            <span>{t('gitWt.sub.worktrees')}</span>
            {activeWorktrees.length > 0 && <span className="gw-cnt">{activeWorktrees.length}</span>}
            {conflicts.length > 0 && <span className="gw-warn-dot" aria-label={t('gitWt.ctx.conflictShort', { count: conflicts.length })} />}
          </button>
        </div>

        <button
          type="button"
          className="gw-file-open"
          data-testid="gw-refresh-btn"
          title={t('common.refresh')}
          aria-label={t('common.refresh')}
          disabled={loading}
          onClick={() => {
            void refreshAllocations()
            void loadGitData()
          }}
        >
          <RefreshCw size={13.5} className={loading ? 'cx-spin' : undefined} aria-hidden />
        </button>
      </div>

      {errorMsg && (
        <div className="gw-alert-box" role="alert" data-testid="gw-inspector-error">
          <AlertTriangle size={13} style={{ verticalAlign: '-2px', marginRight: 6 }} aria-hidden />
          {errorMsg}
        </div>
      )}

      {/* ── Sub-view 1: Diff & Inline Annotations ── */}
      {subTab === 'diff' && (
        <>
          <div className="gw-diff-bar">
            <div className="gw-diff-branch">
              <GitBranch size={13} aria-hidden />
              <code>{activeBranchName}</code>
              {diffStats.fileCount > 0 && (
                <span className="gw-rail-stat">
                  <span className="gw-c-add">+{diffStats.added}</span>
                  <span className="gw-c-del">-{diffStats.removed}</span>
                </span>
              )}
            </div>
            <span className="gw-diff-hint">{t('gitWt.diff.clickLineHint')}</span>
          </div>

          <div className="gw-body">
            {diffFiles.length === 0 ? (
              <div className="gw-empty" data-testid="gw-diff-empty">
                <GitBranch size={20} strokeWidth={1.6} aria-hidden />
                <strong>{t('gitWt.diff.emptyTitle')}</strong>
                <span>{t('gitWt.diff.emptySub')}</span>
              </div>
            ) : (
              <div className="gw-diff-files" data-testid="gw-diff-files">
                {diffFiles.map((file) => {
                  const isOpen = !collapsedFiles.has(file.path)
                  const { name, dir } = splitFilePath(file.path)
                  const conflict = conflictByFile.get(file.path)
                  return (
                    <section key={file.path} className={cx('gw-file-card', isOpen && 'is-open')} data-diff-file={file.path}>
                      <div className="gw-file-row" onContextMenu={(e) => openDiffFileMenu(file.path, e)}>
                        <button
                          type="button"
                          className="gw-file-head"
                          aria-expanded={isOpen}
                          onClick={() => {
                            setCollapsedFiles((cur) => {
                              const next = new Set(cur)
                              if (next.has(file.path)) next.delete(file.path)
                              else next.add(file.path)
                              return next
                            })
                          }}
                        >
                          {isOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
                          <span className={cx('gw-status-char', `is-${file.status}`)}>{file.status}</span>
                          <span className="gw-file-name">{name}</span>
                          {dir && <span className="gw-file-dir" title={file.path}>{dir}</span>}
                          {conflict && (
                            <span className="gw-conflict-chip" title={conflict.branches.join(', ')}>
                              <AlertTriangle size={10} aria-hidden />
                              {t('gitWt.diff.conflictTag')}
                            </span>
                          )}
                          <span className="gw-rail-stat">
                            {file.added > 0 && <span className="gw-c-add">+{file.added}</span>}
                            {file.removed > 0 && <span className="gw-c-del">-{file.removed}</span>}
                          </span>
                        </button>
                        {inspectedRepoPath && (
                          <button
                            type="button"
                            className="gw-file-open"
                            data-testid={`gw-reveal-file-${file.path}`}
                            title={fileReveal.hint}
                            aria-label={fileReveal.label}
                            onClick={() => { void fileReveal.reveal(joinRepoPath(inspectedRepoPath, file.path)) }}
                          >
                            <FolderOpen size={13} aria-hidden />
                          </button>
                        )}
                        {onOpenFile && inspectedRepoPath && (
                          <button
                            type="button"
                            className="gw-file-open"
                            data-testid={`gw-open-file-${file.path}`}
                            title={t('gitWt.diff.openFileTab')}
                            aria-label={t('gitWt.diff.openFileTab')}
                            onClick={() => onOpenFile({ path: joinRepoPath(inspectedRepoPath, file.path) })}
                          >
                            <ArrowUpRight size={13.5} aria-hidden />
                          </button>
                        )}
                      </div>

                      {isOpen && file.lines.length > 0 && (
                        <div className="gw-diff-code">
                          {file.lines.map((ln) => {
                            const lineKey = `${file.path}:${ln.id}`
                            const isEditing = editingLineKey === lineKey
                            const lineAnns = annotations.filter(
                              (a) =>
                                a.filePath === file.path
                                && a.lineKind === ln.kind
                                && a.lineNo === (ln.newLine ?? ln.oldLine)
                                && a.codeLine === ln.text,
                            )
                            const lnoText = ln.newLine !== null ? String(ln.newLine) : ln.oldLine !== null ? String(ln.oldLine) : ''
                            const sign = ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ln.kind === 'hunk' ? '@@' : ' '
                            return (
                              <div key={ln.id}>
                                <div
                                  className={cx('gw-diff-line', `is-${ln.kind}`, isEditing && 'is-editing')}
                                  data-testid={ln.kind !== 'hunk' ? 'gw-diff-code-line' : undefined}
                                  onClick={() => {
                                    if (ln.kind === 'hunk') return
                                    setEditingLineKey(isEditing ? null : lineKey)
                                    setEditingLineDraft('')
                                  }}
                                >
                                  <span className="gw-lno">{lnoText}</span>
                                  <span className="gw-sign">{ln.kind === 'hunk' ? '' : sign}</span>
                                  <span className="gw-txt">{ln.text}</span>
                                  {ln.kind !== 'hunk' && <span className="gw-add-note" aria-hidden>+</span>}
                                </div>

                                {isEditing && (
                                  <div className="gw-annot-editor" data-testid="gw-annot-editor">
                                    <div className="gw-annot-chips">
                                      {[t('gitWt.diff.presetTests'), t('gitWt.diff.presetErrors'), t('gitWt.diff.presetSimplify')].map((preset) => (
                                        <button
                                          key={preset}
                                          type="button"
                                          className="gw-annot-chip"
                                          onClick={() => setEditingLineDraft(preset)}
                                        >
                                          {preset}
                                        </button>
                                      ))}
                                    </div>
                                    <textarea
                                      className="gw-annot-ta"
                                      data-testid="gw-annot-textarea"
                                      autoFocus
                                      placeholder={t('gitWt.diff.notePh')}
                                      value={editingLineDraft}
                                      onChange={(e) => setEditingLineDraft(e.target.value)}
                                    />
                                    <div className="gw-annot-actions">
                                      <Button size="sm" variant="ghost" onClick={() => setEditingLineKey(null)}>
                                        {t('common.cancel')}
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="primary"
                                        data-testid="gw-annot-save"
                                        disabled={!editingLineDraft.trim()}
                                        onClick={() => handleSaveAnnotation(file, ln)}
                                      >
                                        {t('gitWt.diff.saveNote')}
                                      </Button>
                                    </div>
                                  </div>
                                )}

                                {lineAnns.map((ann) => (
                                  <div key={ann.id} className="gw-annot-saved" data-testid="gw-annot-saved">
                                    <MessageSquarePlus size={13} style={{ color: 'var(--agent)', marginTop: 2, flex: 'none' }} aria-hidden />
                                    <div className="gw-annot-saved-body">
                                      <div className="gw-annot-saved-meta">{ann.filePath}:{ann.lineNo ?? 'L'}</div>
                                      <div className="gw-annot-saved-text">{ann.comment}</div>
                                    </div>
                                    <button
                                      type="button"
                                      className="gw-file-open"
                                      aria-label={t('common.delete')}
                                      onClick={() =>
                                        setAnnotationsByScope((cur) => ({
                                          ...cur,
                                          [annotationScopeKey]: (cur[annotationScopeKey] ?? []).filter((x) => x.id !== ann.id),
                                        }))
                                      }
                                    >
                                      <Trash2 size={12} aria-hidden />
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </section>
                  )
                })}
              </div>
            )}
          </div>

          {annotations.length > 0 && (
            <div className="gw-review-dock" data-testid="gw-review-dock">
              <div className="gw-review-info">
                <span className="gw-review-cnt">{annotations.length}</span>
                <span>{t('gitWt.diff.pendingNotes')}</span>
              </div>
              <Button
                size="sm"
                variant="primary"
                icon={Send}
                data-testid="gw-send-annotations"
                onClick={handleSendAnnotationsToAgent}
              >
                {t('gitWt.diff.sendToAgent')}
              </Button>
            </div>
          )}

          {diffFiles.length > 0 && (
            <form
              className="gw-commit-bar"
              onSubmit={(e) => {
                e.preventDefault()
                void handleQuickCommit()
              }}
            >
              <input
                className="gw-commit-input"
                data-testid="gw-quick-commit-input"
                value={commitMsg}
                placeholder={t('gitWt.diff.commitPh')}
                onChange={(e) => setCommitMsg(e.target.value)}
              />
              <Button
                size="sm"
                variant="secondary"
                type="submit"
                data-testid="gw-quick-commit-btn"
                disabled={!commitMsg.trim() || committing}
              >
                {t('gitWt.diff.commitBtn')}
              </Button>
            </form>
          )}
        </>
      )}

      {/* ── Sub-view 2: Inline SVG Multi-Branch Commit DAG ── */}
      {subTab === 'graph' && (
        <>
          <div className="gw-dag-head">
            <div className="gw-dag-head-row">
              <div className="gw-dag-legend">
                {dagLayout.legend.slice(0, 6).map((leg) => (
                  <span key={leg.name} className="gw-leg-pill">
                    <span className="gw-leg-dot" style={{ background: leg.colorVar }} />
                    <span>{leg.name}</span>
                  </span>
                ))}
              </div>
              <div className="gw-subtabs">
                <button
                  type="button"
                  className={cx('gw-subtab', graphScope === 'all' && 'is-on')}
                  onClick={() => setGraphScope('all')}
                >
                  {t('gitWt.graph.allBranches')}
                </button>
                <button
                  type="button"
                  className={cx('gw-subtab', graphScope === 'current' && 'is-on')}
                  onClick={() => setGraphScope('current')}
                >
                  {t('gitWt.graph.currentOnly')}
                </button>
              </div>
            </div>
          </div>

          <div className="gw-dag-wrap" data-testid="gw-dag-graph">
            {dagLayout.nodes.length === 0 ? (
              <div className="gw-empty">
                <GitCommit size={20} strokeWidth={1.6} aria-hidden />
                <span>{t('gitWt.graph.empty')}</span>
              </div>
            ) : (
              <div className="gw-dag-canvas" style={{ minHeight: svgHeight, minWidth: graphPadLeft + 190 }}>
                <svg
                  className="gw-dag-svg"
                  width={graphPadLeft}
                  height={svgHeight}
                  viewBox={`0 0 ${graphPadLeft} ${svgHeight}`}
                  aria-hidden
                >
                  {dagLayout.edges.map((e, idx) => {
                    const x1 = DAG_PAD_L + e.fromLane * dagLaneW
                    const y1 = e.fromRow * DAG_ROW_H + DAG_ROW_H / 2
                    const x2 = DAG_PAD_L + e.toLane * dagLaneW
                    const y2 = e.toRow * DAG_ROW_H + DAG_ROW_H / 2
                    return (
                      <path
                        key={`${e.fromSha}:${e.toSha}:${idx}`}
                        d={buildDagEdgePath(x1, y1, x2, y2)}
                        fill="none"
                        stroke={e.colorVar}
                        strokeWidth={e.isMergeEdge ? 1.85 : 2}
                        strokeLinecap="round"
                        strokeOpacity={e.isMergeEdge ? 0.85 : 0.92}
                      />
                    )
                  })}
                  {dagLayout.nodes.map((n) => {
                    const cxPos = DAG_PAD_L + n.lane * dagLaneW
                    const cyPos = n.row * DAG_ROW_H + DAG_ROW_H / 2
                    return (
                      <g key={n.commit.sha}>
                        {n.isHead && (
                          <circle
                            cx={cxPos}
                            cy={cyPos}
                            r={7.5}
                            fill="none"
                            stroke={n.colorVar}
                            strokeWidth={1.5}
                            strokeOpacity={0.42}
                          />
                        )}
                        {n.isMerge ? (
                          <>
                            <circle cx={cxPos} cy={cyPos} r={5} fill="var(--surface-card)" stroke={n.colorVar} strokeWidth={2.2} />
                            <circle cx={cxPos} cy={cyPos} r={2} fill={n.colorVar} />
                          </>
                        ) : (
                          <circle cx={cxPos} cy={cyPos} r={4.2} fill={n.colorVar} stroke="var(--surface)" strokeWidth={1.5} />
                        )}
                      </g>
                    )
                  })}
                </svg>

                <div className="gw-dag-rows">
                  {dagLayout.nodes.map((n) => {
                    const sel = selectedCommit?.sha === n.commit.sha
                    return (
                      <button
                        key={n.commit.sha}
                        type="button"
                        className={cx('gw-dag-row', sel && 'is-sel')}
                        style={{ paddingLeft: graphPadLeft }}
                        data-testid={`gw-dag-commit-${n.commit.shortSha}`}
                        onClick={() => setSelectedCommitSha(n.commit.sha)}
                      >
                        <div className="gw-dag-copy">
                          <div className="gw-dag-top">
                            <span className="gw-dag-msg">{n.commit.subject}</span>
                            {n.isMerge && (
                              <span className="gw-dag-ref" style={{ background: 'var(--agent-soft)', color: 'var(--agent)' }}>
                                {t('gitWt.graph.mergeBadge')}
                              </span>
                            )}
                            {n.branchRefs.slice(0, 2).map((ref) => (
                              <span
                                key={ref}
                                className="gw-dag-ref"
                                style={{
                                  background: `color-mix(in srgb, ${n.colorVar} 16%, transparent)`,
                                  color: n.colorVar,
                                }}
                              >
                                {ref}
                              </span>
                            ))}
                          </div>
                          <div className="gw-dag-meta">
                            <span className="gw-dag-sha">{n.commit.shortSha}</span>
                            <span>{n.commit.authorName}</span>
                            <span>{relIsoTime(n.commit.authoredAt, lang)}</span>
                          </div>
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </div>

          {selectedCommit && (
            <div className="gw-commit-detail" data-testid="gw-commit-detail">
              <div className="gw-cd-top">
                <div className="gw-cd-title">{selectedCommit.subject}</div>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={GitFork}
                  onClick={() => openCreateModal(selectedCommit.shortSha)}
                >
                  {t('gitWt.graph.branchFromCommit')}
                </Button>
              </div>
              <div className="gw-cd-meta">
                <code>{selectedCommit.shortSha}</code>
                <span>{selectedCommit.authorName}</span>
                <span>{relIsoTime(selectedCommit.authoredAt, lang)}</span>
              </div>
              {selectedCommit.files && selectedCommit.files.length > 0 && (
                <div className="gw-cd-files">
                  {selectedCommit.files.slice(0, 12).map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      className="gw-cd-file"
                      onClick={() => {
                        if (onOpenFile && mainRepoRoot) onOpenFile({ path: joinRepoPath(mainRepoRoot, f.path) })
                      }}
                    >
                      <span>{f.path}</span>
                      <span className="gw-rail-stat">
                        <span className="gw-c-add">+{f.added}</span>
                        <span className="gw-c-del">-{f.removed}</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* ── Sub-view 3: Worktrees & Cross-Branch Conflict Closure ── */}
      {subTab === 'worktrees' && (
        <div className="gw-body">
          <div className="gw-wt-panel" data-testid="gw-worktrees-panel">
            {conflicts.length > 0 && (
              <div className="gw-conflict-banner" role="alert" data-testid="gw-conflict-banner">
                <div className="gw-conflict-head">
                  <AlertTriangle size={14} aria-hidden />
                  <span>{t('gitWt.wt.conflictTitle', { count: conflicts.length })}</span>
                </div>
                <div>{t('gitWt.wt.conflictDesc')}</div>
                {conflicts.map((c) => (
                  <div key={c.file} className="gw-conflict-file">
                    <code>{c.file}</code>
                    <span>{c.branches.join(' · ')}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="gw-wt-actions">
              <Button size="sm" variant="primary" icon={Plus} data-testid="gw-new-wt-btn" onClick={() => openCreateModal()}>
                {t('gitWt.wt.newWorktree')}
              </Button>
            </div>

            {activeWorktrees.length === 0 ? (
              <div className="gw-empty" data-testid="gw-worktrees-empty">
                <GitFork size={20} strokeWidth={1.6} aria-hidden />
                <strong>{t('gitWt.wt.emptyTitle')}</strong>
                <span>{t('gitWt.wt.emptySub')}</span>
              </div>
            ) : (
              activeWorktrees.map((wt) => {
                const m = metricsByAlloc.get(wt.id)
                const isMerged = wt.meta?.['merged'] === true
                const prNum = typeof wt.meta?.['prNumber'] === 'number' ? wt.meta['prNumber'] : null
                const prTitleMeta = typeof wt.meta?.['prTitle'] === 'string' && wt.meta['prTitle'].trim() ? wt.meta['prTitle'].trim() : null
                const isCurrent = focusedAlloc?.id === wt.id
                const sess = findSessionForAlloc(wt)
                const agName = typeof wt.meta?.['agentName'] === 'string' ? wt.meta['agentName'] : undefined
                const wtConflicts = conflicts.filter((c) => c.worktreeIds.includes(wt.id))
                return (
                  <article key={wt.id} className={cx('gw-wt-card', isCurrent && 'is-current')} data-testid={`gw-wt-card-${wt.id}`}>
                    <div className="gw-wt-top">
                      <div className="gw-wt-branch" title={wt.branchName}>
                        <span className={cx('gw-dot', isMerged ? 'is-merged' : `is-${wt.status}`)} />
                        <span>{wt.branchName}</span>
                      </div>
                      <span className={cx('gw-wt-status', isMerged ? 'is-merged' : `is-${wt.status}`)}>
                        {isMerged ? t('gitWt.wt.status.merged') : t(`gitWt.wt.status.${wt.status}`)}
                      </span>
                    </div>
                    <div className="gw-wt-meta">
                      {agName && <span>{agName}</span>}
                      <span>← {wt.baseRef}</span>
                      {m && (
                        <span className="gw-rail-stat">
                          <span className="gw-c-add">+{m.added}</span>
                          <span className="gw-c-del">-{m.removed}</span>
                        </span>
                      )}
                      {prNum ? <span>PR #{prNum}</span> : prTitleMeta ? <span title={prTitleMeta}>PR</span> : null}
                      {wtConflicts.length > 0 && (
                        <span className="gw-conflict-chip">
                          <AlertTriangle size={10} aria-hidden />
                          {t('gitWt.ctx.conflictShort', { count: wtConflicts.length })}
                        </span>
                      )}
                    </div>
                    <div className="gw-wt-path" title={wt.worktreePath}>{wt.worktreePath}</div>
                    <div className="gw-wt-ops">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={FolderOpen}
                        data-testid={`gw-wt-reveal-${wt.id}`}
                        title={fileReveal.hint}
                        onClick={() => { void fileReveal.reveal(wt.worktreePath) }}
                      >
                        {fileReveal.label}
                      </Button>
                      {sess && onOpenSession && (
                        <Button size="sm" variant="ghost" onClick={() => onOpenSession(sess.id)}>
                          {t('gitWt.wt.openChat')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setFocusedAllocId(wt.id)
                          setSubTab('diff')
                        }}
                      >
                        {t('gitWt.wt.viewDiff')}
                      </Button>
                      {!isMerged && wt.status === 'ready' && (
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={GitMerge}
                          data-testid={`gw-wt-merge-${wt.id}`}
                          onClick={() => { setMergeTarget(wt); setMergeAck(false) }}
                        >
                          {t('gitWt.wt.mergeBtn')}
                        </Button>
                      )}
                      {wt.status === 'ready' && (
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={GitPullRequest}
                          data-testid={`gw-wt-pr-${wt.id}`}
                          onClick={() => void openPrModal(wt)}
                        >
                          {t('gitWt.wt.prBtn')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Trash2}
                        data-testid={`gw-wt-clean-${wt.id}`}
                        onClick={() => {
                          setCleanTarget(wt)
                          setCleanDeleteBranch(Boolean(wt.meta?.['merged'] === true))
                          setCleanAck(false)
                        }}
                      >
                        {t('gitWt.wt.cleanBtn')}
                      </Button>
                    </div>
                  </article>
                )
              })
            )}

            {keptBranchAllocs.length > 0 && (
              <section className="gw-kept-sec" data-testid="gw-kept-branches">
                <div className="gw-kept-title">
                  <Archive size={12.5} aria-hidden />
                  <span>{t('gitWt.wt.keptTitle')}</span>
                </div>
                {keptBranchAllocs.map((kept) => (
                  <div key={kept.id} className="gw-kept-row" data-testid={`gw-kept-${kept.branchName}`}>
                    <span className="gw-wt-branch">
                      <GitBranch size={12.5} aria-hidden />
                      <span>{kept.branchName}</span>
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={RotateCcw}
                      disabled={modalBusy}
                      onClick={() => void handleRemountKeptBranch(kept)}
                    >
                      {t('gitWt.wt.remountBtn')}
                    </Button>
                  </div>
                ))}
              </section>
            )}
          </div>
        </div>
      )}

      {/* ── Strict-Confirm Merge Modal ── */}
      <Overlay
        open={mergeTarget !== null}
        onClose={() => { if (!modalBusy) setMergeTarget(null) }}
        title={t('gitWt.modal.mergeTitle', { target: defaultMainBranch })}
      >
        {mergeTarget && (
          <div className="gw-modal-stack" data-testid="gw-merge-modal">
            <div className="gw-modal-note">
              {t('gitWt.modal.mergeBody', { source: mergeTarget.branchName, target: defaultMainBranch })}
            </div>
            <label className="gw-modal-check">
              <input type="checkbox" checked={mergeAck} onChange={(e) => setMergeAck(e.target.checked)} data-testid="gw-merge-ack" />
              <span>{t('gitWt.modal.mergeAck')}</span>
            </label>
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
              <Button size="sm" variant="ghost" disabled={modalBusy} onClick={() => setMergeTarget(null)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" variant="primary" icon={GitMerge} disabled={!mergeAck || modalBusy} data-testid="gw-merge-confirm" onClick={() => void handleConfirmMerge()}>
                {t('gitWt.modal.mergeConfirm')}
              </Button>
            </div>
          </div>
        )}
      </Overlay>

      {/* ── Strict-Confirm Create PR Modal ── */}
      <Overlay
        open={prTarget !== null}
        onClose={() => { if (!modalBusy) setPrTarget(null) }}
        title={prTarget ? t('gitWt.modal.prTitle', { branch: prTarget.branchName }) : ''}
      >
        {prTarget && (
          <div className="gw-modal-stack" data-testid="gw-pr-modal">
            {prPrepared && (
              <div className="gw-modal-note">
                <code>{prPrepared.headBranch}</code> → <code>{prPrepared.baseRef}</code> · +{prPrepared.ahead} / -{prPrepared.behind} · {prPrepared.commits.length} commit(s)
              </div>
            )}
            <div className="gw-pop-field">
              <label>{t('gitWt.modal.prTitleLabel')}</label>
              <input
                className="gw-pop-input"
                value={prTitle}
                onChange={(e) => {
                  prDirtyRef.current.title = true
                  setPrTitle(e.target.value)
                }}
              />
            </div>
            <div className="gw-pop-field">
              <label>{t('gitWt.modal.prBaseLabel')}</label>
              <input className="gw-pop-input" value={prBaseRef} onChange={(e) => setPrBaseRef(e.target.value)} />
            </div>
            <div className="gw-pop-field">
              <label>{t('gitWt.modal.prBodyLabel')}</label>
              <textarea
                className="gw-annot-ta"
                style={{ minHeight: 84 }}
                value={prBody}
                onChange={(e) => {
                  prDirtyRef.current.body = true
                  setPrBody(e.target.value)
                }}
              />
            </div>
            <div className="gw-pop-field">
              <label>{t('gitWt.modal.prRemoteLabel')}</label>
              <input className="gw-pop-input" value={prRemoteUrl} placeholder={t('gitWt.modal.prRemotePh')} onChange={(e) => setPrRemoteUrl(e.target.value)} />
            </div>
            <label className="gw-modal-check">
              <input type="checkbox" checked={prAck} onChange={(e) => setPrAck(e.target.checked)} />
              <span>{t('gitWt.modal.prConfirmAck')}</span>
            </label>
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
              <Button size="sm" variant="ghost" disabled={modalBusy} onClick={() => setPrTarget(null)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" variant="primary" icon={GitPullRequest} disabled={!prAck || !prTitle.trim() || modalBusy} onClick={() => void handleConfirmPr()}>
                {t('gitWt.modal.prSubmit')}
              </Button>
            </div>
          </div>
        )}
      </Overlay>

      {/* ── Safe Cleanup Modal (Preserves Unmerged Branch by Default!) ── */}
      <Overlay
        open={cleanTarget !== null}
        onClose={() => { if (!modalBusy) setCleanTarget(null) }}
        title={cleanTarget ? t('gitWt.modal.cleanTitle', { branch: cleanTarget.branchName }) : ''}
      >
        {cleanTarget && (
          <div className="gw-modal-stack" data-testid="gw-clean-modal">
            {cleanTarget.meta?.['merged'] !== true && (
              <div className="gw-modal-note">{t('gitWt.modal.cleanSafeHint')}</div>
            )}
            {metricsByAlloc.get(cleanTarget.id)?.dirty && (
              <div className="gw-modal-note is-warn">{t('gitWt.modal.cleanDirtyWarn')}</div>
            )}
            <label className="gw-modal-check">
              <input
                type="checkbox"
                checked={cleanDeleteBranch}
                data-testid="gw-clean-delete-branch"
                onChange={(e) => setCleanDeleteBranch(e.target.checked)}
              />
              <span>{t('gitWt.modal.cleanDeleteBranch')}</span>
            </label>
            <label className="gw-modal-check">
              <input
                type="checkbox"
                checked={cleanAck}
                data-testid="gw-clean-ack"
                onChange={(e) => setCleanAck(e.target.checked)}
              />
              <span>{t('gitWt.modal.cleanConfirmAck')}</span>
            </label>
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
              <Button size="sm" variant="ghost" disabled={modalBusy} onClick={() => setCleanTarget(null)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" variant="danger" icon={Trash2} disabled={!cleanAck || modalBusy} data-testid="gw-clean-confirm" onClick={() => void handleConfirmClean()}>
                {t('gitWt.modal.cleanSubmit')}
              </Button>
            </div>
          </div>
        )}
      </Overlay>

      {/* ── Create Isolated Worktree Modal ── */}
      <Overlay
        open={createModalOpen}
        onClose={() => { if (!modalBusy) setCreateModalOpen(false) }}
        title={t('gitWt.wt.newWorktree')}
      >
        {createModalOpen && (
          <div className="gw-modal-stack" data-testid="gw-dispatch-modal-create">
            <div className="gw-pop-field">
              <label>{t('gitWt.env.branchNameLabel')}</label>
              <input
                className="gw-pop-input"
                value={dispatchBranch}
                placeholder={t('gitWt.env.branchNamePh')}
                onChange={(e) => setDispatchBranch(e.target.value)}
              />
            </div>
            <div className="gw-pop-field">
              <label>{t('gitWt.env.baseRefLabel')}</label>
              <input
                className="gw-pop-input"
                value={dispatchBaseRef}
                onChange={(e) => setDispatchBaseRef(e.target.value)}
              />
            </div>
            <label className="gw-pop-checkrow">
              <input type="checkbox" checked={dispatchForkDirty} onChange={(e) => setDispatchForkDirty(e.target.checked)} />
              <span>{t('gitWt.env.forkDirty')}</span>
            </label>
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
              <Button size="sm" variant="ghost" disabled={modalBusy} onClick={() => setCreateModalOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={modalBusy}
                onClick={() => void handleCreateWorktreeModal()}
              >
                {t('gitWt.env.createAction')}
              </Button>
            </div>
          </div>
        )}
      </Overlay>
      <FileContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />
    </div>
  )
}
