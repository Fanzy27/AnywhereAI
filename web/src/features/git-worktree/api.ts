/**
 * Typed frontend API & reactive store for `Git & Worktree` backed by hardened kernel endpoints
 * (`/api/v1/workspaces/allocations*` & `/api/v1/devices/:id/verbs` gated by `pluginId: 'community.git-worktree'`).
 *
 * Strictly zero direct domain persistence in Core — every call fails closed when the plugin is
 * disabled/uninstalled (`E_PLUGIN_DISABLED`) or device is offline/unupgraded.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { hubClient, useLiveMode } from '../../lib/api'
import { onHubChange } from '../../lib/api/hub'
import { clientStream } from '../../lib/api/clientStream'
import { openLiveSession } from '../live/useLive'
import { GIT_WORKTREE_PLUGIN_ID, useGitWorktreeActive } from './constants'
import {
  computeCrossWorktreeConflicts,
  parseUnifiedDiff,
  summarizeDiffStats,
  type CrossWorktreeConflict,
} from './diffParser'
import type { DagCommitInput } from './dagLayout'

export type WorkspaceAllocationStatus = 'preparing' | 'ready' | 'failed' | 'releasing' | 'released'

export interface WorkspaceAllocationView {
  id: string
  projectId: string | null
  deviceId: string
  pluginId: string
  repoRoot: string
  gitCommonDir: string | null
  worktreePath: string
  branchName: string
  baseRef: string
  forkPolicy: 'clone' | 'share' | 'deny'
  dirtyForkStashSha: string | null
  refcount: number
  status: WorkspaceAllocationStatus
  errorCode: string | null
  errorMessage: string | null
  meta: Record<string, unknown>
  activeSessionIds?: string[]
  createdAt: number
  updatedAt: number
  releasedAt: number | null
}

export interface GitStatusView {
  verb: 'git.status'
  repoRoot: string
  gitCommonDir: string
  gitVersion: string
  branch: string | null
  headSha: string | null
  upstream?: string | null
  ahead: number
  behind: number
  dirty: boolean
  files: Array<{ path: string; indexStatus: string; worktreeStatus: string; origPath?: string }>
}

export interface GitDiffView {
  verb: 'git.diff'
  repoRoot: string
  diff: string
  stat: string
  truncated: boolean
  bytes: number
}

export interface GitLogView {
  verb: 'git.log'
  repoRoot: string
  commits: DagCommitInput[]
}

export interface GitBranchesView {
  verb: 'git.branches'
  repoRoot: string
  currentBranch: string | null
  branches: Array<{ name: string; current: boolean; remote: boolean; headSha: string; upstream?: string | null }>
}

export interface GitPrPrepareView {
  verb: 'git.pr.prepare'
  repoRoot: string
  baseRef: string
  headBranch: string
  headSha: string
  ahead: number
  behind: number
  dirty: boolean
  commits: DagCommitInput[]
  stat: string
  diff: string
  diffTruncated: boolean
}

export interface GitCommitResultView {
  verb: 'git.commit'
  repoRoot: string
  branch: string | null
  commitSha: string
  summary: string
}

export interface GitPushResultView {
  verb: 'git.push'
  repoRoot: string
  branchName: string
  remoteBranch: string
  pushed: boolean
  summary: string
}

export interface MergeAllocationResultView {
  ok: true
  allocation: WorkspaceAllocationView
  sourceBranch: string
  targetBranch: string
  mergeCommitSha: string
  summary: string
}

export interface WorktreeLiveMetrics {
  branch: string | null
  dirty: boolean
  ahead: number
  behind: number
  filePaths: string[]
  fileCount: number
  added: number
  removed: number
}

// ── Low-level typed HTTP helpers ─────────────────────────────────────────────────────────────────

export async function fetchWorkspaceAllocations(opts: {
  projectId?: string
  deviceId?: string
  status?: WorkspaceAllocationStatus
  limit?: number
} = {}): Promise<WorkspaceAllocationView[]> {
  const query: Record<string, string> = {}
  if (opts.projectId) query['projectId'] = opts.projectId
  if (opts.deviceId) query['deviceId'] = opts.deviceId
  if (opts.status) query['status'] = opts.status
  if (opts.limit) query['limit'] = String(opts.limit)
  const res = await hubClient.get<{ allocations?: WorkspaceAllocationView[] }>('/api/v1/workspaces/allocations', { query })
  return Array.isArray(res?.allocations) ? res.allocations : []
}

export async function allocateWorktree(input: {
  deviceId: string
  projectId?: string
  repoRoot?: string
  branchName?: string
  baseRef?: string
  existingBranch?: boolean
  forkDirty?: boolean
  sessionId?: string
  meta?: Record<string, unknown>
}): Promise<{ ok: true; allocation: WorkspaceAllocationView }> {
  return hubClient.post<{ ok: true; allocation: WorkspaceAllocationView }>(
    '/api/v1/workspaces/allocations',
    {
      ...input,
      pluginId: GIT_WORKTREE_PLUGIN_ID,
      forkPolicy: 'clone',
    },
    { timeoutMs: 45_000 },
  )
}

export async function bindWorktreeSession(allocationId: string, sessionId: string): Promise<{ ok: true; allocation: WorkspaceAllocationView }> {
  return hubClient.post<{ ok: true; allocation: WorkspaceAllocationView }>(
    `/api/v1/workspaces/allocations/${encodeURIComponent(allocationId)}/bind`,
    { sessionId },
  )
}

export async function releaseWorktree(
  allocationId: string,
  opts: { deleteBranch?: boolean; confirmDestructive?: boolean; force?: boolean } = {},
): Promise<{ ok: true; allocation: WorkspaceAllocationView; removed: boolean; branchDeleted: boolean }> {
  return hubClient.post<{ ok: true; allocation: WorkspaceAllocationView; removed: boolean; branchDeleted: boolean }>(
    `/api/v1/workspaces/allocations/${encodeURIComponent(allocationId)}/release`,
    opts,
    { timeoutMs: 35_000 },
  )
}

export async function mergeWorktree(
  allocationId: string,
  opts: { targetBranch?: string; noFf?: boolean; message?: string; confirmMerge: boolean },
): Promise<MergeAllocationResultView> {
  return hubClient.post<MergeAllocationResultView>(
    `/api/v1/workspaces/allocations/${encodeURIComponent(allocationId)}/merge`,
    opts,
    { timeoutMs: 45_000 },
  )
}

export async function patchWorktreeMeta(
  allocationId: string,
  patch: Record<string, unknown>,
): Promise<{ ok: true; allocation: WorkspaceAllocationView }> {
  return hubClient.patch<{ ok: true; allocation: WorkspaceAllocationView }>(
    `/api/v1/workspaces/allocations/${encodeURIComponent(allocationId)}/meta`,
    patch,
  )
}

export async function callGitVerb<T>(
  deviceId: string,
  params: Record<string, unknown>,
  projectId?: string,
  timeoutMs = 25_000,
): Promise<T> {
  const res = await hubClient.post<{ ok: boolean; result: T }>(
    `/api/v1/devices/${encodeURIComponent(deviceId)}/verbs`,
    {
      pluginId: GIT_WORKTREE_PLUGIN_ID,
      ...(projectId ? { projectId } : {}),
      params,
    },
    { timeoutMs },
  )
  return res.result
}

export function fetchGitStatus(deviceId: string, repoPath: string, projectId?: string): Promise<GitStatusView> {
  return callGitVerb<GitStatusView>(deviceId, { verb: 'git.status', repoPath }, projectId)
}

export function fetchGitDiff(
  deviceId: string,
  repoPath: string,
  opts: { baseRef?: string; staged?: boolean; maxBytes?: number; projectId?: string } = {},
): Promise<GitDiffView> {
  return callGitVerb<GitDiffView>(
    deviceId,
    {
      verb: 'git.diff',
      repoPath,
      ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
      ...(opts.staged !== undefined ? { staged: opts.staged } : {}),
      maxBytes: opts.maxBytes ?? 262_144,
    },
    opts.projectId,
  )
}

export function fetchGitLog(
  deviceId: string,
  repoPath: string,
  opts: { ref?: string; baseRef?: string; allBranches?: boolean; includeStat?: boolean; limit?: number; projectId?: string } = {},
): Promise<GitLogView> {
  return callGitVerb<GitLogView>(
    deviceId,
    {
      verb: 'git.log',
      repoPath,
      ...(opts.ref ? { ref: opts.ref } : {}),
      ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
      ...(opts.allBranches ? { allBranches: true } : {}),
      ...(opts.includeStat ? { includeStat: true } : {}),
      limit: opts.limit ?? 40,
    },
    opts.projectId,
  )
}

export function fetchGitBranches(deviceId: string, repoPath: string, projectId?: string): Promise<GitBranchesView> {
  return callGitVerb<GitBranchesView>(deviceId, { verb: 'git.branches', repoPath }, projectId)
}

export function commitGitWorktree(
  deviceId: string,
  repoPath: string,
  message: string,
  opts: { stageAll?: boolean; projectId?: string } = {},
): Promise<GitCommitResultView> {
  return callGitVerb<GitCommitResultView>(
    deviceId,
    {
      verb: 'git.commit',
      repoPath,
      message,
      stageAll: opts.stageAll !== false,
    },
    opts.projectId,
  )
}

export function prepareGitPr(
  deviceId: string,
  repoPath: string,
  baseRef: string,
  opts: { headBranch?: string; projectId?: string } = {},
): Promise<GitPrPrepareView> {
  return callGitVerb<GitPrPrepareView>(
    deviceId,
    {
      verb: 'git.pr.prepare',
      repoPath,
      baseRef,
      ...(opts.headBranch ? { headBranch: opts.headBranch } : {}),
    },
    opts.projectId,
  )
}

export function pushGitBranch(
  deviceId: string,
  repoPath: string,
  opts: { remoteUrl: string; branchName: string; remoteBranch?: string; setUpstream?: boolean; projectId?: string },
): Promise<GitPushResultView> {
  return callGitVerb<GitPushResultView>(
    deviceId,
    {
      verb: 'git.push',
      repoPath,
      remoteUrl: opts.remoteUrl,
      branchName: opts.branchName,
      ...(opts.remoteBranch ? { remoteBranch: opts.remoteBranch } : {}),
      ...(opts.setUpstream ? { setUpstream: true } : {}),
    },
    opts.projectId,
    60_000,
  )
}

/**
 * Allocate an isolated Worktree and open a new live Agent session bound to it.
 * Optionally dispatches an initial task message immediately.
 */
export async function launchWorktreeAgentSession(input: {
  deviceId: string
  projectId?: string
  repoRoot: string
  agentId: string
  agentName?: string
  branchName?: string
  baseRef?: string
  existingBranch?: boolean
  forkDirty?: boolean
  prompt?: string
  title?: string
  permissionMode?: 'read' | 'write' | 'full'
  meta?: Record<string, unknown>
}): Promise<{ allocation: WorkspaceAllocationView; sessionId: string }> {
  const { allocation } = await allocateWorktree({
    deviceId: input.deviceId,
    projectId: input.projectId,
    repoRoot: input.repoRoot,
    branchName: input.branchName,
    baseRef: input.baseRef,
    existingBranch: input.existingBranch,
    forkDirty: input.forkDirty,
    meta: {
      ...(input.meta ?? {}),
      agentId: input.agentId,
      ...(input.agentName ? { agentName: input.agentName } : {}),
    },
  })
  let session: Awaited<ReturnType<typeof openLiveSession>>
  try {
    session = await openLiveSession({
      deviceId: input.deviceId,
      agentId: input.agentId,
      cwd: allocation.worktreePath,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      allocationId: allocation.id,
      permissionMode: input.permissionMode ?? 'write',
      ...(input.title ? { title: input.title } : {}),
    })
  } catch (err) {
    // Release orphan worktree cleanly ONLY if opening the live session itself failed
    // (never deleting a pre-existing kept branch, and never destroying a worktree already bound to a live session).
    await releaseWorktree(allocation.id, {
      force: true,
      deleteBranch: !input.existingBranch,
      confirmDestructive: true,
    }).catch(() => undefined)
    throw err
  }
  notifyAllocationsMutated()
  const promptText = input.prompt?.trim()
  if (promptText) {
    const inputId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `wt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    await hubClient.post(`/api/v1/sessions/${encodeURIComponent(session.id)}/messages`, {
      text: promptText,
      when: 'now',
      inputId,
      clientMessageId: `cm_${inputId}`,
      origin: { kind: 'user' },
    })
  }
  return { allocation, sessionId: session.id }
}

// ── Shared reactive allocation & lightweight metrics cache (prevents N+1 across sidebar & inspector) ──

type CacheListener = () => void
const cacheListeners = new Set<CacheListener>()
const EMPTY_ALLOCATIONS: WorkspaceAllocationView[] = []
const EMPTY_METRICS_MAP: ReadonlyMap<string, WorktreeLiveMetrics> = new Map()
const EMPTY_CONFLICTS_MAP: ReadonlyMap<string, CrossWorktreeConflict[]> = new Map()

export type RepoGitProbeState = 'git' | 'not_git'

const EMPTY_WORKSPACE_HINTS: readonly string[] = []
const GIT_WORKSPACE_HINTS: readonly string[] = ['.git']

let globalAllocations: WorkspaceAllocationView[] = []
let globalMetricsByAllocId = new Map<string, WorktreeLiveMetrics>()
let globalMetricsHydratedStamp = new Map<string, number>()
let globalConflictsByProject = new Map<string, CrossWorktreeConflict[]>()
let globalRepoGitProbe = new Map<string, RepoGitProbeState>()
let globalRepoProbeInFlight = new Set<string>()
let globalLoaded = false
let globalLoading = false
let globalHydratingMetrics = false
let lastFetchAt = 0
let cacheEpoch = 0
let fetchSeq = 0
let globalVersion = 0

function serializeConflicts(list: readonly CrossWorktreeConflict[] | undefined): string {
  if (!list || list.length === 0) return ''
  return list.map((c) => `${c.file}\u001f${c.worktreeIds.join(',')}\u001f${c.branches.join(',')}`).join('\u001e')
}

function emitCacheChange(): void {
  globalVersion += 1
  for (const fn of cacheListeners) {
    try { fn() } catch { /* ignore */ }
  }
}

export function resetWorkspaceAllocationsCache(): void {
  cacheEpoch += 1
  fetchSeq += 1
  globalAllocations = []
  globalMetricsByAllocId = new Map()
  globalMetricsHydratedStamp = new Map()
  globalConflictsByProject = new Map()
  globalRepoGitProbe = new Map()
  globalRepoProbeInFlight = new Set()
  globalLoaded = false
  globalLoading = false
  globalHydratingMetrics = false
  lastFetchAt = 0
  emitCacheChange()
}

if (typeof window !== 'undefined') {
  onHubChange(() => {
    resetWorkspaceAllocationsCache()
  })
}

export function notifyAllocationsMutated(): void {
  lastFetchAt = 0
  void refreshAllWorkspaceAllocations(true)
}

export function updateAllocationMetricsSnapshot(
  metricsMap: ReadonlyMap<string, WorktreeLiveMetrics>,
  projectId?: string | null,
): void {
  let changed = false
  for (const [id, m] of metricsMap.entries()) {
    const prev = globalMetricsByAllocId.get(id)
    if (
      !prev
      || prev.branch !== m.branch
      || prev.dirty !== m.dirty
      || prev.ahead !== m.ahead
      || prev.behind !== m.behind
      || prev.fileCount !== m.fileCount
      || prev.added !== m.added
      || prev.removed !== m.removed
      || prev.filePaths.join('\0') !== m.filePaths.join('\0')
    ) {
      globalMetricsByAllocId.set(id, m)
      changed = true
    }
  }
  if (projectId) {
    const projAllocs = globalAllocations.filter((a) => a.projectId === projectId && a.status === 'ready')
    const conflicts = computeCrossWorktreeConflicts(
      projAllocs.map((a) => ({
        id: a.id,
        branchName: a.branchName,
        status: a.status,
        merged: a.meta?.['merged'] === true,
        files: globalMetricsByAllocId.get(a.id)?.filePaths ?? [],
      })),
    )
    const prevSer = serializeConflicts(globalConflictsByProject.get(projectId))
    const nextSer = serializeConflicts(conflicts)
    if (prevSer !== nextSer) {
      if (conflicts.length === 0) globalConflictsByProject.delete(projectId)
      else globalConflictsByProject.set(projectId, conflicts)
      changed = true
    }
  }
  if (changed) emitCacheChange()
}

/**
 * Inspect a worktree's live metrics covering BOTH uncommitted (staged + unstaged vs `HEAD`) AND
 * committed unmerged branch changes (`baseRef`), so cross-worktree conflict alerts stay active even after `git commit`.
 */
export async function inspectWorktreeLiveMetrics(
  deviceId: string,
  wt: { worktreePath: string; baseRef?: string | null },
  opts: { projectId?: string | undefined; defaultBaseBranch?: string | undefined } = {},
): Promise<WorktreeLiveMetrics> {
  const wSt = await fetchGitStatus(deviceId, wt.worktreePath, opts.projectId)
  const resolvedBase = wt.baseRef && wt.baseRef !== 'HEAD' ? wt.baseRef : (opts.defaultBaseBranch || 'main')
  const [wHeadDiff, wBaseDiff] = await Promise.all([
    fetchGitDiff(deviceId, wt.worktreePath, {
      ...(wSt.headSha ? { baseRef: 'HEAD' } : {}),
      projectId: opts.projectId,
      maxBytes: 131_072,
    }),
    wSt.headSha
      ? fetchGitDiff(deviceId, wt.worktreePath, {
          baseRef: resolvedBase,
          projectId: opts.projectId,
          maxBytes: 131_072,
        }).catch(() => null)
      : Promise.resolve(null),
  ])
  const uncommittedParsed = parseUnifiedDiff(wHeadDiff.diff, wSt.files)
  const branchParsed = wBaseDiff ? parseUnifiedDiff(wBaseDiff.diff) : uncommittedParsed
  const summarySource = uncommittedParsed.length > 0 ? uncommittedParsed : branchParsed
  const summary = summarizeDiffStats(summarySource)
  const allChangedFiles = [...new Set([...uncommittedParsed.map((f) => f.path), ...branchParsed.map((f) => f.path)])]
  return {
    branch: wSt.branch,
    dirty: wSt.dirty,
    ahead: wSt.ahead,
    behind: wSt.behind,
    filePaths: allChangedFiles,
    fileCount: allChangedFiles.length,
    added: summary.added,
    removed: summary.removed,
  }
}

async function hydrateReadyWorktreeMetricsInBackground(
  list: readonly WorkspaceAllocationView[],
  epochAtStart: number,
): Promise<void> {
  if (globalHydratingMetrics) return
  const readyTargets = list
    .filter((a) => a.status === 'ready' && a.meta?.['merged'] !== true)
    .filter((a) => globalMetricsHydratedStamp.get(a.id) !== a.updatedAt || !globalMetricsByAllocId.has(a.id))
    .slice(0, 8)
  if (readyTargets.length === 0) return
  globalHydratingMetrics = true
  try {
    const byProject = new Map<string | null, Map<string, WorktreeLiveMetrics>>()
    await Promise.all(
      readyTargets.map(async (wt) => {
        try {
          const metrics = await inspectWorktreeLiveMetrics(wt.deviceId, wt, {
            projectId: wt.projectId ?? undefined,
          })
          if (epochAtStart !== cacheEpoch) return
          globalMetricsHydratedStamp.set(wt.id, wt.updatedAt)
          const pid = wt.projectId ?? null
          let bucket = byProject.get(pid)
          if (!bucket) {
            bucket = new Map()
            byProject.set(pid, bucket)
          }
          bucket.set(wt.id, metrics)
        } catch {
          // Device offline or worktree unreadable — skip silently without disrupting store.
        }
      }),
    )
    if (epochAtStart !== cacheEpoch) return
    for (const [pid, map] of byProject.entries()) {
      updateAllocationMetricsSnapshot(map, pid)
    }
  } finally {
    if (epochAtStart === cacheEpoch) {
      globalHydratingMetrics = false
    }
  }
}

export async function refreshAllWorkspaceAllocations(force = false): Promise<WorkspaceAllocationView[]> {
  if (globalLoading && !force) return globalAllocations
  if (!force && globalLoaded && Date.now() - lastFetchAt < 4_000) return globalAllocations
  const myEpoch = cacheEpoch
  const mySeq = ++fetchSeq
  globalLoading = true
  try {
    const list = await fetchWorkspaceAllocations({ limit: 200 })
    // Discard stale responses from an earlier Hub or superseded concurrent refresh.
    if (myEpoch !== cacheEpoch || mySeq !== fetchSeq) return globalAllocations
    globalAllocations = list
    globalLoaded = true
    lastFetchAt = Date.now()

    // Prune metrics for allocations that are no longer active and recompute affected project conflicts.
    const activeIds = new Set(list.filter((a) => a.status === 'ready' || a.status === 'preparing').map((a) => a.id))
    for (const id of [...globalMetricsByAllocId.keys()]) {
      if (!activeIds.has(id)) {
        globalMetricsByAllocId.delete(id)
        globalMetricsHydratedStamp.delete(id)
      }
    }
    const knownProjects = new Set(list.map((a) => a.projectId).filter((p): p is string => Boolean(p)))
    for (const pid of [...globalConflictsByProject.keys()]) {
      if (!knownProjects.has(pid)) {
        globalConflictsByProject.delete(pid)
      } else {
        const projAllocs = list.filter((a) => a.projectId === pid && a.status === 'ready')
        const conflicts = computeCrossWorktreeConflicts(
          projAllocs.map((a) => ({
            id: a.id,
            branchName: a.branchName,
            status: a.status,
            merged: a.meta?.['merged'] === true,
            files: globalMetricsByAllocId.get(a.id)?.filePaths ?? [],
          })),
        )
        if (conflicts.length === 0) globalConflictsByProject.delete(pid)
        else globalConflictsByProject.set(pid, conflicts)
      }
    }

    emitCacheChange()
    void hydrateReadyWorktreeMetricsInBackground(list, myEpoch)
    return list
  } catch {
    return globalAllocations
  } finally {
    if (myEpoch === cacheEpoch && mySeq === fetchSeq) {
      globalLoading = false
    }
  }
}

function normalizePathCompact(p?: string | null): string {
  if (!p) return ''
  return p.trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

function makeRepoProbeKey(deviceId: string, repoPath: string): string {
  return `${deviceId}\u0000${normalizePathCompact(repoPath)}`
}

export function recordRepoGitProbe(
  deviceId: string | null | undefined,
  repoPath: string | null | undefined,
  state: RepoGitProbeState,
): void {
  if (!deviceId || !repoPath) return
  const norm = normalizePathCompact(repoPath)
  if (!norm) return
  const key = makeRepoProbeKey(deviceId, norm)
  if (globalRepoGitProbe.get(key) === state) return
  globalRepoGitProbe.set(key, state)
  emitCacheChange()
}

export function getRepoGitProbe(
  deviceId: string | null | undefined,
  repoPath: string | null | undefined,
): RepoGitProbeState | undefined {
  if (!deviceId || !repoPath) return undefined
  const norm = normalizePathCompact(repoPath)
  if (!norm) return undefined
  return globalRepoGitProbe.get(makeRepoProbeKey(deviceId, norm))
}

/**
 * Reactive workspace-hints resolver for `when.workspaceContains: [".git"]` gates (`Inspector` & `PhoneFilesDrawer`).
 *  - Returns `undefined` when offline/demo so static unit tests keep default behavior.
 *  - Returns `[]` when live session has no working directory OR probe confirmed `'not_git'` (restoring Core `Changes`!).
 *  - Returns `['.git']` when directory is a Git repository (or while initial probe is still in flight).
 */
export function useRepoGitWorkspaceHints(opts: {
  deviceId?: string | null
  repoPath?: string | null
  projectId?: string | null
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
}): readonly string[] | undefined {
  const liveOn = useLiveMode()
  const gitActive = useGitWorktreeActive(opts.sessionPrivacy ?? 'normal')
  const [version, setVersion] = useState(globalVersion)

  const deviceId = opts.deviceId ?? undefined
  const repoPath = opts.repoPath ?? undefined
  const projectId = opts.projectId ?? undefined

  useEffect(() => {
    if (!liveOn || !gitActive) return
    const bump = () => setVersion(globalVersion)
    cacheListeners.add(bump)
    setVersion(globalVersion)
    return () => {
      cacheListeners.delete(bump)
    }
  }, [liveOn, gitActive])

  useEffect(() => {
    if (!liveOn || !gitActive || !deviceId || !repoPath) return
    const key = makeRepoProbeKey(deviceId, repoPath)
    if (globalRepoGitProbe.has(key) || globalRepoProbeInFlight.has(key)) return
    const myEpoch = cacheEpoch
    globalRepoProbeInFlight.add(key)
    void fetchGitBranches(deviceId, repoPath, projectId)
      .then(() => {
        if (myEpoch !== cacheEpoch) return
        recordRepoGitProbe(deviceId, repoPath, 'git')
      })
      .catch((err: unknown) => {
        if (myEpoch !== cacheEpoch) return
        const code = (err as { code?: unknown } | null)?.code
        if (code === 'E_VALIDATION' || code === 'E_NOT_FOUND') {
          recordRepoGitProbe(deviceId, repoPath, 'not_git')
        }
      })
      .finally(() => {
        globalRepoProbeInFlight.delete(key)
      })
  }, [liveOn, gitActive, deviceId, repoPath, projectId])

  return useMemo(() => {
    void version
    if (!liveOn || !gitActive) return undefined
    if (!deviceId || !repoPath) return EMPTY_WORKSPACE_HINTS
    const cached = getRepoGitProbe(deviceId, repoPath)
    return cached === 'not_git' ? EMPTY_WORKSPACE_HINTS : GIT_WORKSPACE_HINTS
  }, [liveOn, gitActive, deviceId, repoPath, version])
}

/** Find the active worktree allocation matching a session (by binding first, then exact worktree path). */
export function findSessionAllocation(
  allocations: readonly WorkspaceAllocationView[],
  session: { id: string; cwd?: string | null; projectId?: string | null },
): WorkspaceAllocationView | null {
  const byBind = allocations.find(
    (a) => (a.status === 'ready' || a.status === 'preparing') && Array.isArray(a.activeSessionIds) && a.activeSessionIds.includes(session.id),
  )
  if (byBind) return byBind
  const cwdNorm = normalizePathCompact(session.cwd)
  if (!cwdNorm) return null
  return allocations.find(
    (a) => (a.status === 'ready' || a.status === 'preparing') && normalizePathCompact(a.worktreePath) === cwdNorm,
  ) ?? null
}

/**
 * Subscribe to workspace allocations across all projects (only active when Git & Worktree plugin is enabled).
 * Returns stable empty collections immediately when the plugin is disabled or session is sensitive.
 */
export function useWorkspaceAllocationsStore(opts: { projectId?: string | null; sessionPrivacy?: 'normal' | 'private' | 'sensitive' } = {}): {
  allocations: WorkspaceAllocationView[]
  metricsByAllocId: ReadonlyMap<string, WorktreeLiveMetrics>
  conflictsByProject: ReadonlyMap<string, CrossWorktreeConflict[]>
  refresh: () => Promise<void>
} {
  const liveOn = useLiveMode()
  const gitActive = useGitWorktreeActive(opts.sessionPrivacy ?? 'normal')
  const [version, setVersion] = useState(globalVersion)

  useEffect(() => {
    if (!liveOn || !gitActive) return
    const bump = () => setVersion(globalVersion)
    cacheListeners.add(bump)
    setVersion(globalVersion)
    void refreshAllWorkspaceAllocations(false)
    const offAlloc = clientStream().subscribeWorkspaceAllocations(() => {
      void refreshAllWorkspaceAllocations(true)
    })
    const offPlugins = clientStream().subscribePlugins(() => {
      void refreshAllWorkspaceAllocations(true)
    })
    return () => {
      cacheListeners.delete(bump)
      offAlloc()
      offPlugins()
    }
  }, [liveOn, gitActive])

  const refresh = useCallback(async () => {
    if (!liveOn || !gitActive) return
    await refreshAllWorkspaceAllocations(true)
  }, [liveOn, gitActive])

  const projectId = opts.projectId ?? null
  const allocations = useMemo(() => {
    if (!liveOn || !gitActive) return EMPTY_ALLOCATIONS
    // `version` intentionally invalidates memo when global cache mutates.
    void version
    return projectId
      ? globalAllocations.filter((a) => a.projectId === projectId)
      : globalAllocations
  }, [liveOn, gitActive, version, projectId])

  if (!liveOn || !gitActive) {
    return {
      allocations: EMPTY_ALLOCATIONS,
      metricsByAllocId: EMPTY_METRICS_MAP,
      conflictsByProject: EMPTY_CONFLICTS_MAP,
      refresh,
    }
  }

  return {
    allocations,
    metricsByAllocId: globalMetricsByAllocId,
    conflictsByProject: globalConflictsByProject,
    refresh,
  }
}
