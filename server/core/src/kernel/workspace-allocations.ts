/**
 * Microkernel Worktree Allocation Saga & Hardened Device Verb Authorization Service (`0.2.0` Phase 2B).
 *
 * Strictly domain-agnostic microkernel module (`server/core/src/kernel/`):
 *  - Manages durable `workspace_allocations` Saga state machine (`preparing` -> `ready` | `failed` -> `releasing` -> `released`)
 *  - Manages `session_workspace_bindings` (`effective_cwd`, `locked_cwd`, refcount tracking)
 *  - Computes isolated worktree paths strictly under `<AA_HOME>/worktrees/<projectSlug>/<allocationId>`
 *  - Fails closed (`E_DEVICE_OFFLINE` / `E_DEVICE_UPGRADE_REQUIRED`) whenever the host device is offline or
 *    lacks `FEATURES.deviceVerbsGitV1` — NEVER silently falls back to mutating the user's main checkout
 *  - Requires explicit destructive confirmation (`E_APPROVAL_REQUIRED`) before removing a dirty worktree or deleting a branch
 *  - Enforces plugin `device:verbs` + `workspace:allocate` permissions and project device ownership before calling DeviceNode
 */
import { posix as posixPath, win32 as win32Path } from 'node:path'
import {
  DeviceVerbParamsSchema,
  FEATURES,
  ProtocolError,
  isSafeGitRef,
  requiredScopeForDeviceVerb,
  type DeviceVerbParams,
  type DeviceVerbResult,
  type DeviceVerbResultOf,
  type GitVerbName,
  type NodeHello,
} from '@anywhereai/protocol'
import type { Db, SqlRunner, Tx } from '../db/pool.ts'
import { computeConfirmationArgsSha256, consumeBoundHumanApproval } from '../chief/confirmations.ts'
import { newId } from '../util/ids.ts'
import type { Log } from '../util/logger.ts'
import type { KernelOutboxService } from './outbox.ts'
import type { PluginManager } from './plugins/manager.ts'

export type WorkspaceAllocationStatus = 'preparing' | 'ready' | 'failed' | 'releasing' | 'released'
export type WorkspaceForkPolicy = 'clone' | 'share' | 'deny'

export interface WorkspaceAllocationRecord {
  id: string
  projectId: string | null
  deviceId: string
  pluginId: string
  repoRoot: string
  gitCommonDir: string | null
  worktreePath: string
  branchName: string
  baseRef: string
  forkPolicy: WorkspaceForkPolicy
  dirtyForkStashSha: string | null
  refcount: number
  status: WorkspaceAllocationStatus
  errorCode: string | null
  errorMessage: string | null
  meta: Record<string, unknown>
  /** Active (unreleased) session IDs currently bound to this worktree allocation. */
  activeSessionIds?: string[]
  createdAt: number
  updatedAt: number
  releasedAt: number | null
}

export interface SessionWorkspaceBindingRecord {
  sessionId: string
  allocationId: string
  deviceId: string
  effectiveCwd: string
  lockedCwd: boolean
  boundAt: number
  releasedAt: number | null
}

interface AllocationRow {
  id: string
  project_id: string | null
  device_id: string
  plugin_id: string
  repo_root: string
  git_common_dir: string | null
  worktree_path: string
  branch_name: string
  base_ref: string
  fork_policy: WorkspaceForkPolicy
  dirty_fork_stash_sha: string | null
  refcount: number
  status: WorkspaceAllocationStatus
  error_code: string | null
  error_message: string | null
  meta_json: Record<string, unknown>
  created_at: number
  updated_at: number
  released_at: number | null
}

interface BindingRow {
  session_id: string
  allocation_id: string
  device_id: string
  effective_cwd: string
  locked_cwd: boolean
  bound_at: number
  released_at: number | null
}

export interface DeviceVerbTransport {
  isDeviceOnline(deviceId: string): boolean
  deviceHasFeature(deviceId: string, feature: string): boolean
  getDeviceHello(deviceId: string): Promise<NodeHello | undefined>
  callDeviceVerbRaw(deviceId: string, params: DeviceVerbParams, timeoutMs?: number): Promise<DeviceVerbResult>
  emitProvisioningProgress?: (payload: {
    allocationId: string
    sessionId?: string | undefined
    projectId?: string | null | undefined
    deviceId: string
    status: WorkspaceAllocationStatus
    worktreePath?: string | undefined
    branchName?: string | undefined
    errorCode?: string | undefined
  }) => void
}

export interface WorkspaceAllocationServiceDeps {
  db: Db
  plugins: PluginManager
  outbox?: KernelOutboxService | undefined
  transport: DeviceVerbTransport
  log?: Log | undefined
  now?: (() => number) | undefined
}

export interface AllocateWorktreeInput {
  deviceId: string
  projectId?: string | null | undefined
  pluginId: string
  repoRoot?: string | undefined
  projectSlug?: string | undefined
  branchName?: string | undefined
  baseRef?: string | undefined
  /** Attach an existing un-checked-out local branch (e.g. restoring a kept branch) instead of creating a new branch. */
  existingBranch?: boolean | undefined
  forkPolicy?: WorkspaceForkPolicy | undefined
  forkDirty?: boolean | undefined
  /** Bind this existing session immediately upon reaching `ready`. */
  sessionId?: string | undefined
  /** Optional session ID for SSE `workspace_allocation_progress` without prematurely writing `session_workspace_bindings`. */
  progressSessionId?: string | undefined
  meta?: Record<string, unknown> | undefined
}

export interface MergeWorktreeInput {
  allocationId: string
  targetBranch?: string | undefined
  noFf?: boolean | undefined
  message?: string | undefined
  confirmMerge?: boolean | undefined
  humanDecisionId?: string | undefined
}

export interface MergeWorktreeResult {
  ok: true
  allocation: WorkspaceAllocationRecord
  sourceBranch: string
  targetBranch: string
  mergeCommitSha: string
  summary: string
}

export interface ReleaseWorktreeInput {
  allocationId: string
  callerPluginId?: string | undefined
  deleteBranch?: boolean | undefined
  confirmDestructive?: boolean | undefined
  humanDecisionId?: string | undefined
  force?: boolean | undefined
}

export interface ReleaseWorktreeResult {
  ok: true
  allocation: WorkspaceAllocationRecord
  removed: boolean
  branchDeleted: boolean
}

function rowToAllocation(r: AllocationRow): WorkspaceAllocationRecord {
  return {
    id: r.id,
    projectId: r.project_id,
    deviceId: r.device_id,
    pluginId: r.plugin_id,
    repoRoot: r.repo_root,
    gitCommonDir: r.git_common_dir,
    worktreePath: r.worktree_path,
    branchName: r.branch_name,
    baseRef: r.base_ref,
    forkPolicy: r.fork_policy,
    dirtyForkStashSha: r.dirty_fork_stash_sha,
    refcount: Number(r.refcount ?? 0),
    status: r.status,
    errorCode: r.error_code,
    errorMessage: r.error_message,
    meta: r.meta_json && typeof r.meta_json === 'object' ? r.meta_json : {},
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    releasedAt: r.released_at !== null && r.released_at !== undefined ? Number(r.released_at) : null,
  }
}

function rowToBinding(r: BindingRow): SessionWorkspaceBindingRecord {
  return {
    sessionId: r.session_id,
    allocationId: r.allocation_id,
    deviceId: r.device_id,
    effectiveCwd: r.effective_cwd,
    lockedCwd: r.locked_cwd !== false,
    boundAt: Number(r.bound_at),
    releasedAt: r.released_at !== null && r.released_at !== undefined ? Number(r.released_at) : null,
  }
}

export function sanitizeSlugSegment(raw: string | null | undefined, fallback = 'workspace'): string {
  const cleaned = (raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || fallback
}

function normalizePathLoose(p: string): string {
  const trimmed = p.trim()
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return win32Path.normalize(trimmed).replace(/[\\/]+$/, '')
  }
  const n = posixPath.normalize(trimmed.replace(/\\/g, '/'))
  return n === '/' ? '/' : n.replace(/\/+$/, '')
}

function isPathWithinLoose(candidate: string, root: string): boolean {
  const c = normalizePathLoose(candidate)
  const r = normalizePathLoose(root)
  const isWin = /^[A-Za-z]:/.test(r) || /^[A-Za-z]:/.test(c)
  const cc = isWin ? c.toLowerCase() : c
  const rr = isWin ? r.toLowerCase() : r
  if (cc === rr) return true
  const sep = isWin ? '\\' : '/'
  return cc.startsWith(rr.endsWith(sep) ? rr : rr + sep)
}

/**
 * Compute `<AA_HOME>/worktrees/<projectSlug>/<allocationId>` from a device's `node_hello.paths`.
 * Handles both standard local DeviceNodes (`paths.home.path = <AA_HOME>`) and SSH relay virtual devices
 * (where `paths.home.path` is the remote OS home and `paths.shellData.path` is `<remoteHome>/.anywhereai`).
 */
export function computeIsolatedWorktreePath(
  hello: NodeHello | undefined,
  projectSlug: string,
  allocationId: string,
): string {
  const slug = sanitizeSlugSegment(projectSlug, 'workspace')
  const safeId = sanitizeSlugSegment(allocationId, 'wa')
  const homePath = hello?.paths?.home?.path?.trim()
  const shellDataPath = hello?.paths?.shellData?.path?.trim()
  const remoteHome = typeof (hello?.meta as Record<string, unknown> | undefined)?.['remoteHome'] === 'string'
    ? String((hello?.meta as Record<string, unknown>)['remoteHome']).trim()
    : undefined

  let aaHome: string | undefined
  if (remoteHome && shellDataPath) {
    aaHome = shellDataPath
  } else if (homePath) {
    aaHome = homePath
  } else if (shellDataPath) {
    aaHome = shellDataPath
  }
  if (!aaHome || aaHome.includes('..') || /[\r\n\0]/.test(aaHome)) {
    throw new ProtocolError('E_VALIDATION', 'target device did not advertise a valid AA_HOME path for worktree allocation')
  }
  if (/^[A-Za-z]:[\\/]/.test(aaHome)) {
    return win32Path.join(aaHome, 'worktrees', slug, safeId)
  }
  return posixPath.join(aaHome.replace(/\\/g, '/'), 'worktrees', slug, safeId)
}

export class WorkspaceAllocationService {
  private readonly db: Db
  private readonly plugins: PluginManager
  private readonly outbox: KernelOutboxService | undefined
  private readonly transport: DeviceVerbTransport
  private readonly log: Log | undefined
  private readonly now: () => number

  constructor(deps: WorkspaceAllocationServiceDeps) {
    this.db = deps.db
    this.plugins = deps.plugins
    this.outbox = deps.outbox
    this.transport = deps.transport
    this.log = deps.log
    this.now = deps.now ?? Date.now
  }

  /** Verify plugin permissions (`device:verbs` scope and optional `workspace:allocate`). */
  assertPluginPermissions(
    pluginId: string,
    opts: { requiredVerb?: GitVerbName | undefined; requireWorkspaceAllocate?: boolean | undefined },
  ): void {
    if (pluginId === 'kernel') return
    const rec = this.plugins.getPlugin(pluginId)
    if (!rec || !this.plugins.isEnabled(pluginId)) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is disabled or not installed`, { pluginId })
    }
    const perms = rec.manifest.permissions ?? []
    if (opts.requireWorkspaceAllocate) {
      if (!perms.includes('workspace:allocate')) {
        throw new ProtocolError('E_FORBIDDEN', `plugin "${pluginId}" lacks required permission "workspace:allocate"`, {
          pluginId,
          permission: 'workspace:allocate',
        })
      }
    }
    if (opts.requiredVerb) {
      const neededScope = requiredScopeForDeviceVerb(opts.requiredVerb)
      if (!neededScope) {
        throw new ProtocolError('E_FORBIDDEN', `unknown device verb "${opts.requiredVerb}"`, { verb: opts.requiredVerb })
      }
      const allowed = perms.some(
        (p) => typeof p === 'object' && p !== null && p.kind === 'device:verbs' && Array.isArray(p.verbs) && p.verbs.includes(neededScope),
      )
      if (!allowed) {
        throw new ProtocolError(
          'E_FORBIDDEN',
          `plugin "${pluginId}" lacks device:verbs scope "${neededScope}" required for "${opts.requiredVerb}"`,
          { pluginId, verb: opts.requiredVerb, requiredScope: neededScope },
        )
      }
    }
  }

  /** Enforce that a plugin-initiated `git.push` targets only domains declared in the plugin's `network:outbound` permissions. */
  private assertPluginOutboundPushDomain(pluginId: string, remoteUrl: string): void {
    const rec = this.plugins.getPlugin(pluginId)
    if (!rec) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" is not installed`, { pluginId })
    }
    let parsed: URL
    try {
      parsed = new URL(remoteUrl)
    } catch {
      throw new ProtocolError('E_VALIDATION', 'invalid git.push remoteUrl')
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    // Allow explicit HTTP loopback ONLY when testing against local loopback git harness (`isSafeGitRemoteUrl` blocks HTTP in prod).
    if (parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) {
      return
    }
    const declared = new Set<string>()
    for (const p of rec.manifest.permissions ?? []) {
      if (typeof p === 'object' && p !== null && p.kind === 'network:outbound' && Array.isArray(p.domains)) {
        for (const d of p.domains) {
          if (typeof d !== 'string') continue
          const norm = d.trim().toLowerCase()
          if (!norm) continue
          declared.add(norm)
          // `api.github.com` REST permission also pairs with `github.com` HTTPS git smart-HTTP transport.
          if (norm === 'api.github.com') declared.add('github.com')
        }
      }
    }
    const allowed = [...declared].some((dom) => {
      if (dom.startsWith('*.')) {
        const suffix = dom.slice(1) // `.example.com`
        return host.endsWith(suffix) && host.length > suffix.length
      }
      return host === dom
    })
    if (!allowed) {
      throw new ProtocolError(
        'E_FORBIDDEN',
        `git.push remoteUrl host "${host}" is not permitted by plugin "${pluginId}" network:outbound domains`,
        { pluginId, host, allowedDomains: [...declared] },
      )
    }
  }

  /** Fail-closed check: device MUST be online AND advertise `FEATURES.deviceVerbsGitV1`. */
  assertDeviceReadyForGitVerbs(deviceId: string): void {
    if (!this.transport.isDeviceOnline(deviceId)) {
      throw new ProtocolError('E_DEVICE_OFFLINE', `target device "${deviceId}" is offline; git/worktree operations fail closed`, {
        deviceId,
      })
    }
    if (!this.transport.deviceHasFeature(deviceId, FEATURES.deviceVerbsGitV1)) {
      throw new ProtocolError(
        'E_DEVICE_UPGRADE_REQUIRED',
        `target device "${deviceId}" does not support protocol feature "${FEATURES.deviceVerbsGitV1}"`,
        { deviceId, requiredFeature: FEATURES.deviceVerbsGitV1 },
      )
    }
  }

  /** Verify project ownership when `projectId` is supplied, returning project metadata. */
  private async resolveOwnedProject(
    projectId: string,
    deviceId: string,
    q: SqlRunner = this.db,
  ): Promise<{ id: string; slug: string; deviceId: string; rootPath: string }> {
    const row = (await q.query<{ id: string; slug: string; status: string; device_id: string; root_path: string }>(
      `SELECT id, slug, status, device_id, root_path FROM projects WHERE id = $1 LIMIT 1`,
      [projectId],
    )).rows[0]
    if (!row) {
      throw new ProtocolError('E_NOT_FOUND', `project "${projectId}" not found`, { projectId })
    }
    if (row.status === 'archived') {
      throw new ProtocolError('E_CONFLICT', `project "${projectId}" is archived`, { projectId })
    }
    if (row.device_id !== deviceId) {
      throw new ProtocolError('E_FORBIDDEN', `device "${deviceId}" does not own project "${projectId}"`, {
        projectId,
        expectedDeviceId: row.device_id,
        deviceId,
      })
    }
    return { id: row.id, slug: row.slug, deviceId: row.device_id, rootPath: row.root_path }
  }

  /**
   * Core-side authorized invocation of `node.device.verb`:
   *  - Validates strict typed params (`DeviceVerbParamsSchema`)
   *  - Enforces plugin `device:verbs` permission declaration
   *  - Enforces project -> device ownership and repoPath boundary (project root or active allocation worktree)
   *  - Fails closed if target device is offline or lacks `device.verbs.git.v1`
   */
  async callDeviceVerb<V extends GitVerbName>(
    deviceId: string,
    params: Extract<DeviceVerbParams, { verb: V }>,
    opts: {
      pluginId?: string | undefined
      projectId?: string | null | undefined
      allocationId?: string | undefined
      sessionId?: string | undefined
      humanDecisionId?: string | undefined
      bypassStrictConfirm?: boolean | undefined
      timeoutMs?: number | undefined
    } = {},
  ): Promise<DeviceVerbResultOf<V>> {
    const parsed = DeviceVerbParamsSchema.safeParse(params)
    if (!parsed.success) {
      throw new ProtocolError('E_VALIDATION', 'invalid device verb parameters', {
        issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
      })
    }
    const clean = parsed.data
    const isPluginCaller = Boolean(opts.pluginId && opts.pluginId !== 'kernel')
    if (opts.pluginId) {
      this.assertPluginPermissions(opts.pluginId, { requiredVerb: clean.verb })
      if (clean.verb === 'git.push' && opts.pluginId !== 'kernel') {
        this.assertPluginOutboundPushDomain(opts.pluginId, clean.remoteUrl)
      }
    }
    this.assertDeviceReadyForGitVerbs(deviceId)

    if (opts.projectId) {
      const proj = await this.resolveOwnedProject(opts.projectId, deviceId)
      const activeAlloc = await this.getActiveAllocationForCwd(deviceId, clean.repoPath, proj.id)
      if (!activeAlloc && !isPathWithinLoose(clean.repoPath, proj.rootPath)) {
        throw new ProtocolError('E_FORBIDDEN', 'repoPath is outside owned project root and active worktree allocations', {
          projectId: proj.id,
          repoPath: clean.repoPath,
        })
      }
      if (isPluginCaller && activeAlloc && activeAlloc.pluginId !== opts.pluginId) {
        const callerRec = this.plugins.getPlugin(opts.pluginId!)
        if (callerRec?.trustTier !== 'official') {
          throw new ProtocolError('E_FORBIDDEN', `plugin "${opts.pluginId}" does not own worktree allocation "${activeAlloc.id}"`, {
            pluginId: opts.pluginId ?? null,
            allocationId: activeAlloc.id,
          })
        }
      }
    } else if (isPluginCaller) {
      // Fail closed when a non-kernel plugin omits `projectId`: require EITHER an active allocation owned by
      // this plugin OR (when invoked through a session-bound MCP gateway call) the session's kernel-bound worktree.
      const callerRec = this.plugins.getPlugin(opts.pluginId!)
      if (callerRec?.trustTier !== 'official') {
        const ownedAlloc = opts.allocationId
          ? await this.getAllocation(opts.allocationId)
          : await this.getActiveAllocationForCwd(deviceId, clean.repoPath)
        let pathAuthorized = Boolean(
          ownedAlloc
          && ownedAlloc.status === 'ready'
          && ownedAlloc.deviceId === deviceId
          && ownedAlloc.pluginId === opts.pluginId
          && (
            isPathWithinLoose(clean.repoPath, ownedAlloc.worktreePath)
            || isPathWithinLoose(clean.repoPath, ownedAlloc.repoRoot)
          ),
        )
        if (!pathAuthorized && opts.sessionId) {
          const bound = await this.getActiveSessionBinding(opts.sessionId).catch(() => null)
          if (
            bound
            && bound.allocation.status === 'ready'
            && bound.binding.deviceId === deviceId
            && isPathWithinLoose(clean.repoPath, bound.binding.effectiveCwd)
          ) {
            pathAuthorized = true
          }
        }
        if (!pathAuthorized) {
          throw new ProtocolError(
            'E_FORBIDDEN',
            `plugin "${opts.pluginId}" calling device verb "${clean.verb}" without projectId must target an active worktree allocation it owns`,
            { pluginId: opts.pluginId ?? null, verb: clean.verb, repoPath: clean.repoPath },
          )
        }
      }
    }

    // Root strict_confirm enforcement for high-impact Git verbs (`git.push`, `git.merge`, `git.worktree.remove`)
    // so direct sidecar `host.device.callVerb` calls can NEVER bypass human confirmation.
    const isStrictConfirmVerb =
      clean.verb === 'git.push' || clean.verb === 'git.merge' || clean.verb === 'git.worktree.remove'
    if (isPluginCaller && isStrictConfirmVerb && opts.bypassStrictConfirm !== true) {
      const decisionId = opts.humanDecisionId?.trim() ?? ''
      let approved = false
      if (decisionId && opts.sessionId) {
        approved = await consumeBoundHumanApproval(this.db, {
          decisionId,
          sessionId: opts.sessionId,
          actorId: `plugin:${opts.pluginId}`,
          action: 'mcp_tool_call',
          pluginId: opts.pluginId ?? null,
          toolName: clean.verb,
          args: clean as unknown as Record<string, unknown>,
          now: this.now(),
        }).catch(() => false)
      }
      if (!approved) {
        throw new ProtocolError(
          'E_APPROVAL_REQUIRED',
          `device verb "${clean.verb}" requires a verified bound humanDecisionId (strict_confirm)`,
          { pluginId: opts.pluginId ?? null, verb: clean.verb, requiresConfirmation: true },
        )
      }
    }

    const res = await this.transport.callDeviceVerbRaw(deviceId, clean, opts.timeoutMs)
    return res as DeviceVerbResultOf<V>
  }

  /**
   * Execute the Worktree Allocation Saga (`preparing` -> `ready` | `failed`).
   * Optionally performs read-only `git stash create` dirty fork and atomically binds `sessionId`.
   */
  async allocate(input: AllocateWorktreeInput): Promise<{
    allocation: WorkspaceAllocationRecord
    binding?: SessionWorkspaceBindingRecord
  }> {
    this.assertPluginPermissions(input.pluginId, {
      requiredVerb: 'git.worktree.create',
      requireWorkspaceAllocate: true,
    })
    this.assertDeviceReadyForGitVerbs(input.deviceId)

    let projectSlug = input.projectSlug
    let repoRoot = input.repoRoot?.trim()
    if (input.projectId) {
      const proj = await this.resolveOwnedProject(input.projectId, input.deviceId)
      projectSlug = projectSlug ?? proj.slug
      if (!repoRoot) {
        repoRoot = proj.rootPath
      } else if (!isPathWithinLoose(repoRoot, proj.rootPath)) {
        throw new ProtocolError('E_FORBIDDEN', 'repoRoot must be inside project root_path', {
          projectId: proj.id,
          rootPath: proj.rootPath,
          repoRoot,
        })
      }
    }
    if (!repoRoot) {
      throw new ProtocolError('E_VALIDATION', 'repoRoot or projectId is required to allocate a worktree')
    }

    const hello = await this.transport.getDeviceHello(input.deviceId)
    const allocationId = newId('wa')
    const slug = sanitizeSlugSegment(projectSlug ?? posixPath.basename(repoRoot.replace(/\\/g, '/')), 'workspace')
    const worktreePath = computeIsolatedWorktreePath(hello, slug, allocationId)
    const branchName = (input.branchName?.trim() || `aa/${slug}/${allocationId.slice(3, 11)}`).slice(0, 120)
    if (!isSafeGitRef(branchName)) {
      throw new ProtocolError('E_VALIDATION', `invalid branchName "${branchName}"`, { branchName })
    }
    if (input.existingBranch && (branchName === 'main' || branchName === 'master')) {
      throw new ProtocolError('E_FORBIDDEN', `refusing to attach protected default branch "${branchName}" as a worktree`, {
        branchName,
      })
    }
    // Enforce session.privacy === 'sensitive' gate BEFORE creating any disk worktree when sessionId is passed.
    if (input.sessionId && input.pluginId !== 'kernel') {
      const allocPlugin = this.plugins.getPlugin(input.pluginId)
      if (allocPlugin?.trustTier !== 'official') {
        const sRow = (await this.db.query<{ privacy: string | null }>(
          `SELECT privacy FROM sessions WHERE id = $1 LIMIT 1`,
          [input.sessionId],
        )).rows[0]
        if (sRow?.privacy === 'sensitive') {
          throw new ProtocolError('E_FORBIDDEN', `non-official plugin "${input.pluginId}" cannot allocate a worktree for a sensitive session`, {
            pluginId: input.pluginId,
            sessionId: input.sessionId,
            reason: 'sensitive_session_privacy_gate',
          })
        }
      }
    }
    const baseRef = input.baseRef?.trim() || 'HEAD'
    if (!isSafeGitRef(baseRef)) {
      throw new ProtocolError('E_VALIDATION', `invalid baseRef "${baseRef}"`, { baseRef })
    }
    const forkPolicy: WorkspaceForkPolicy = input.forkPolicy ?? 'clone'
    const now = this.now()

    // Saga Step 1: persist durable `preparing` row BEFORE mutating the device filesystem.
    await this.db.query(
      `INSERT INTO workspace_allocations (
         id, project_id, device_id, plugin_id, repo_root, git_common_dir,
         worktree_path, branch_name, base_ref, fork_policy, dirty_fork_stash_sha,
         refcount, status, meta_json, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,$9,NULL,0,'preparing',$10::jsonb,$11,$11)`,
      [
        allocationId,
        input.projectId ?? null,
        input.deviceId,
        input.pluginId,
        repoRoot,
        worktreePath,
        branchName,
        baseRef,
        forkPolicy,
        JSON.stringify({ ...(input.meta ?? {}), forkDirty: Boolean(input.forkDirty), ...(input.existingBranch ? { existingBranch: true } : {}) }),
        now,
      ],
    )
    const progressSid = input.progressSessionId ?? input.sessionId
    this.transport.emitProvisioningProgress?.({
      allocationId,
      sessionId: progressSid,
      projectId: input.projectId,
      deviceId: input.deviceId,
      status: 'preparing',
      worktreePath,
      branchName,
    })

    // Saga Step 2: invoke hardened `git.worktree.create` on target DeviceNode.
    let createdOnDevice: DeviceVerbResultOf<'git.worktree.create'> | undefined
    try {
      const created = await this.transport.callDeviceVerbRaw(
        input.deviceId,
        {
          verb: 'git.worktree.create',
          repoPath: repoRoot,
          worktreePath,
          branchName,
          baseRef,
          ...(input.existingBranch ? { existingBranch: true } : {}),
          ...(input.forkDirty ? { forkDirty: true } : {}),
        },
        45_000,
      ) as DeviceVerbResultOf<'git.worktree.create'>
      createdOnDevice = created

      const readyAt = this.now()
      const mergedMeta = {
        ...(input.meta ?? {}),
        forkDirty: Boolean(input.forkDirty),
        ...(input.existingBranch ? { existingBranch: true } : {}),
        headSha: created.headSha,
        dirtyApplied: created.dirtyApplied,
      }

      const result = await this.db.tx(async (tx: Tx) => {
        const upd = (await tx.query<AllocationRow>(
          `UPDATE workspace_allocations
              SET repo_root = $2,
                  git_common_dir = $3,
                  worktree_path = $4,
                  branch_name = $5,
                  base_ref = $6,
                  dirty_fork_stash_sha = $7,
                  status = 'ready',
                  error_code = NULL,
                  error_message = NULL,
                  meta_json = $8::jsonb,
                  updated_at = $9
            WHERE id = $1
            RETURNING *`,
          [
            allocationId,
            created.repoRoot,
            created.gitCommonDir,
            created.worktreePath,
            created.branchName,
            created.baseRef,
            created.dirtyForkStashSha ?? null,
            JSON.stringify(mergedMeta),
            readyAt,
          ],
        )).rows[0]!

        let binding: SessionWorkspaceBindingRecord | undefined
        if (input.sessionId) {
          binding = await this.bindSessionTx(tx, rowToAllocation(upd), input.sessionId, readyAt)
        }
        const refreshed = (await tx.query<AllocationRow>(
          `SELECT * FROM workspace_allocations WHERE id = $1`,
          [allocationId],
        )).rows[0]!
        return { allocation: rowToAllocation(refreshed), ...(binding ? { binding } : {}) }
      })

      this.transport.emitProvisioningProgress?.({
        allocationId,
        sessionId: progressSid,
        projectId: input.projectId,
        deviceId: input.deviceId,
        status: 'ready',
        worktreePath: result.allocation.worktreePath,
        branchName: result.allocation.branchName,
      })
      return result
    } catch (err) {
      // Compensating Saga cleanup: if DeviceNode created the worktree but DB commit/bind failed,
      // remove the orphan worktree & branch on the device before marking the allocation `failed`.
      if (createdOnDevice && this.transport.isDeviceOnline(input.deviceId)) {
        await this.transport.callDeviceVerbRaw(
          input.deviceId,
          {
            verb: 'git.worktree.remove',
            repoPath: createdOnDevice.repoRoot,
            worktreePath: createdOnDevice.worktreePath,
            force: true,
            // Never delete a pre-existing branch during compensating cleanup!
            deleteBranch: !input.existingBranch,
            branchName: createdOnDevice.branchName,
          },
          30_000,
        ).catch(() => undefined)
      }
      const failAt = this.now()
      const errCode = err instanceof ProtocolError ? err.code : 'E_INTERNAL'
      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 1_500)
      await this.db.query(
        `UPDATE workspace_allocations
            SET status = 'failed',
                error_code = $2,
                error_message = $3,
                updated_at = $4
          WHERE id = $1`,
        [allocationId, errCode, errMsg, failAt],
      ).catch(() => undefined)
      this.transport.emitProvisioningProgress?.({
        allocationId,
        sessionId: progressSid,
        projectId: input.projectId,
        deviceId: input.deviceId,
        status: 'failed',
        worktreePath,
        branchName,
        errorCode: errCode,
      })
      throw err
    }
  }

  private async bindSessionTx(
    tx: Tx,
    allocation: WorkspaceAllocationRecord,
    sessionId: string,
    at: number,
  ): Promise<SessionWorkspaceBindingRecord> {
    if (allocation.status !== 'ready') {
      throw new ProtocolError('E_CONFLICT', `workspace allocation "${allocation.id}" is not ready (status=${allocation.status})`, {
        allocationId: allocation.id,
        status: allocation.status,
      })
    }
    // Verify session exists, is active, respects sensitive privacy gate, and belongs to the same device (and project when both scoped).
    const sessRow = (await tx.query<{ id: string; device_id: string | null; project_id: string | null; state: string; privacy: string | null }>(
      `SELECT id, device_id, project_id, state, privacy FROM sessions WHERE id = $1 LIMIT 1`,
      [sessionId],
    )).rows[0]
    if (!sessRow) {
      throw new ProtocolError('E_NOT_FOUND', `session "${sessionId}" not found`, { sessionId })
    }
    if (sessRow.state === 'archived') {
      throw new ProtocolError('E_CONFLICT', `session "${sessionId}" is archived and cannot bind to a worktree`, { sessionId })
    }
    if (sessRow.privacy === 'sensitive' && allocation.pluginId && allocation.pluginId !== 'kernel') {
      const allocPlugin = this.plugins.getPlugin(allocation.pluginId)
      if (allocPlugin?.trustTier !== 'official') {
        throw new ProtocolError('E_FORBIDDEN', `non-official plugin workspace allocation "${allocation.id}" cannot bind to a sensitive session`, {
          allocationId: allocation.id,
          pluginId: allocation.pluginId,
          sessionId,
          reason: 'sensitive_session_privacy_gate',
        })
      }
    }
    if (sessRow.device_id !== allocation.deviceId) {
      throw new ProtocolError('E_FORBIDDEN', `session "${sessionId}" belongs to a different device than allocation "${allocation.id}"`, {
        sessionId,
        allocationId: allocation.id,
        sessionDeviceId: sessRow.device_id,
        allocationDeviceId: allocation.deviceId,
      })
    }
    if (allocation.projectId && sessRow.project_id && sessRow.project_id !== allocation.projectId) {
      throw new ProtocolError('E_FORBIDDEN', `session "${sessionId}" belongs to a different project than allocation "${allocation.id}"`, {
        sessionId,
        allocationId: allocation.id,
      })
    }

    const existingActive = (await tx.query<BindingRow>(
      `SELECT * FROM session_workspace_bindings WHERE allocation_id = $1 AND released_at IS NULL`,
      [allocation.id],
    )).rows
    const alreadyBound = existingActive.find((b) => b.session_id === sessionId)
    if (alreadyBound) return rowToBinding(alreadyBound)
    if (allocation.forkPolicy === 'deny' && existingActive.length > 0) {
      throw new ProtocolError('E_WORKTREE_BUSY', `workspace allocation "${allocation.id}" does not allow sharing (fork_policy=deny)`, {
        allocationId: allocation.id,
      })
    }

    // Release any prior active binding on this session AND recompute refcount on the previous allocation(s)!
    const prevReleased = (await tx.query<{ allocation_id: string }>(
      `UPDATE session_workspace_bindings
          SET released_at = $2
        WHERE session_id = $1 AND released_at IS NULL AND allocation_id <> $3
        RETURNING allocation_id`,
      [sessionId, at, allocation.id],
    )).rows
    const prevAllocIds = [...new Set(prevReleased.map((r) => r.allocation_id))].sort()
    for (const prevId of prevAllocIds) {
      await tx.query(
        `UPDATE workspace_allocations
            SET refcount = (
                  SELECT COUNT(*)::int FROM session_workspace_bindings
                   WHERE allocation_id = $1 AND released_at IS NULL
                ),
                updated_at = $2
          WHERE id = $1`,
        [prevId, at],
      )
    }

    const ins = (await tx.query<BindingRow>(
      `INSERT INTO session_workspace_bindings (
         session_id, allocation_id, device_id, effective_cwd, locked_cwd, bound_at, released_at
       ) VALUES ($1,$2,$3,$4,TRUE,$5,NULL)
       ON CONFLICT (session_id, allocation_id) DO UPDATE SET
         effective_cwd = EXCLUDED.effective_cwd,
         locked_cwd = TRUE,
         bound_at = EXCLUDED.bound_at,
         released_at = NULL
       RETURNING *`,
      [sessionId, allocation.id, allocation.deviceId, allocation.worktreePath, at],
    )).rows[0]!

    await tx.query(
      `UPDATE workspace_allocations
          SET refcount = (
                SELECT COUNT(*)::int FROM session_workspace_bindings
                 WHERE allocation_id = $1 AND released_at IS NULL
              ),
              updated_at = $2
        WHERE id = $1`,
      [allocation.id, at],
    )
    return rowToBinding(ins)
  }

  async bindSession(allocationId: string, sessionId: string): Promise<{
    allocation: WorkspaceAllocationRecord
    binding: SessionWorkspaceBindingRecord
  }> {
    const at = this.now()
    return this.db.tx(async (tx) => {
      // Lock prior and target allocations in deterministic sorted order to prevent deadlocks & stale refcounts.
      const prevRows = (await tx.query<{ allocation_id: string }>(
        `SELECT allocation_id FROM session_workspace_bindings WHERE session_id = $1 AND released_at IS NULL`,
        [sessionId],
      )).rows
      const lockIds = [...new Set([allocationId, ...prevRows.map((r) => r.allocation_id)])].sort()
      const locked = (await tx.query<AllocationRow>(
        `SELECT * FROM workspace_allocations WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
        [lockIds],
      )).rows
      const row = locked.find((r) => r.id === allocationId)
      if (!row) {
        throw new ProtocolError('E_NOT_FOUND', `workspace allocation "${allocationId}" not found`, { allocationId })
      }
      const binding = await this.bindSessionTx(tx, rowToAllocation(row), sessionId, at)
      const updated = (await tx.query<AllocationRow>(
        `SELECT * FROM workspace_allocations WHERE id = $1`,
        [allocationId],
      )).rows[0]!
      return { allocation: rowToAllocation(updated), binding }
    })
  }

  async unbindSession(sessionId: string): Promise<{ unboundCount: number; allocationIds: string[] }> {
    const at = this.now()
    return this.db.tx(async (tx) => {
      const activeIds = (await tx.query<{ allocation_id: string }>(
        `SELECT DISTINCT allocation_id FROM session_workspace_bindings WHERE session_id = $1 AND released_at IS NULL ORDER BY allocation_id`,
        [sessionId],
      )).rows.map((r) => r.allocation_id)
      if (activeIds.length === 0) return { unboundCount: 0, allocationIds: [] }
      // Acquire allocation row locks in sorted order before mutating bindings/refcounts.
      await tx.query(
        `SELECT id FROM workspace_allocations WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
        [activeIds],
      )
      const rows = (await tx.query<{ allocation_id: string }>(
        `UPDATE session_workspace_bindings
            SET released_at = $2
          WHERE session_id = $1 AND released_at IS NULL
          RETURNING allocation_id`,
        [sessionId, at],
      )).rows
      const allocationIds = [...new Set(rows.map((r) => r.allocation_id))].sort()
      for (const allocId of allocationIds) {
        await tx.query(
          `UPDATE workspace_allocations
              SET refcount = (
                    SELECT COUNT(*)::int FROM session_workspace_bindings
                     WHERE allocation_id = $1 AND released_at IS NULL
                  ),
                  updated_at = $2
            WHERE id = $1`,
          [allocId, at],
        )
      }
      return { unboundCount: rows.length, allocationIds }
    })
  }

  async getAllocation(allocationId: string, q: SqlRunner = this.db): Promise<WorkspaceAllocationRecord | null> {
    const row = (await q.query<AllocationRow>(
      `SELECT * FROM workspace_allocations WHERE id = $1 LIMIT 1`,
      [allocationId],
    )).rows[0]
    return row ? rowToAllocation(row) : null
  }

  async listAllocations(opts: {
    projectId?: string | undefined
    deviceId?: string | undefined
    pluginId?: string | undefined
    sessionId?: string | undefined
    status?: WorkspaceAllocationStatus | undefined
    limit?: number | undefined
  } = {}): Promise<WorkspaceAllocationRecord[]> {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200)
    const where: string[] = []
    const args: unknown[] = []
    const push = (v: unknown) => {
      args.push(v)
      return `$${String(args.length)}`
    }
    if (opts.projectId) where.push(`a.project_id = ${push(opts.projectId)}`)
    if (opts.deviceId) where.push(`a.device_id = ${push(opts.deviceId)}`)
    if (opts.pluginId) where.push(`a.plugin_id = ${push(opts.pluginId)}`)
    if (opts.status) where.push(`a.status = ${push(opts.status)}`)
    if (opts.sessionId) {
      where.push(`EXISTS (SELECT 1 FROM session_workspace_bindings b WHERE b.allocation_id = a.id AND b.session_id = ${push(opts.sessionId)} AND b.released_at IS NULL)`)
    }
    args.push(limit)
    const sql = `SELECT a.* FROM workspace_allocations a ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY a.created_at DESC LIMIT $${String(args.length)}`
    const rows = (await this.db.query<AllocationRow>(sql, args)).rows
    const records = rows.map(rowToAllocation)
    if (records.length > 0) {
      const ids = records.map((r) => r.id)
      const bindings = (await this.db.query<{ allocation_id: string; session_id: string; privacy: string | null }>(
        `SELECT b.allocation_id, b.session_id, s.privacy
           FROM session_workspace_bindings b
           JOIN sessions s ON s.id = b.session_id
          WHERE b.allocation_id = ANY($1::text[]) AND b.released_at IS NULL
          ORDER BY b.bound_at DESC`,
        [ids],
      )).rows
      const byAlloc = new Map<string, string[]>()
      for (const b of bindings) {
        if (b.privacy === 'sensitive') continue
        let arr = byAlloc.get(b.allocation_id)
        if (!arr) {
          arr = []
          byAlloc.set(b.allocation_id, arr)
        }
        arr.push(b.session_id)
      }
      for (const rec of records) {
        rec.activeSessionIds = byAlloc.get(rec.id) ?? []
      }
    }
    return records
  }

  async getActiveSessionBinding(
    sessionId: string,
    q: SqlRunner = this.db,
  ): Promise<{ binding: SessionWorkspaceBindingRecord; allocation: WorkspaceAllocationRecord } | null> {
    const bRow = (await q.query<BindingRow>(
      `SELECT * FROM session_workspace_bindings WHERE session_id = $1 AND released_at IS NULL ORDER BY bound_at DESC LIMIT 1`,
      [sessionId],
    )).rows[0]
    if (!bRow) return null
    const aRow = (await q.query<AllocationRow>(
      `SELECT * FROM workspace_allocations WHERE id = $1 LIMIT 1`,
      [bRow.allocation_id],
    )).rows[0]
    if (!aRow) return null
    return { binding: rowToBinding(bRow), allocation: rowToAllocation(aRow) }
  }

  async getActiveAllocationForCwd(
    deviceId: string,
    cwd: string,
    projectId?: string | null | undefined,
  ): Promise<WorkspaceAllocationRecord | null> {
    const rows = (await this.db.query<AllocationRow>(
      `SELECT * FROM workspace_allocations
        WHERE device_id = $1
          AND status IN ('preparing', 'ready')
          ${projectId ? 'AND project_id = $2' : ''}
        ORDER BY created_at DESC`,
      projectId ? [deviceId, projectId] : [deviceId],
    )).rows
    for (const r of rows) {
      if (isPathWithinLoose(cwd, r.worktree_path)) {
        return rowToAllocation(r)
      }
    }
    return null
  }

  async updateAllocationMeta(
    allocationId: string,
    patch: Record<string, unknown>,
  ): Promise<WorkspaceAllocationRecord> {
    const now = this.now()
    const row = (await this.db.query<AllocationRow>(
      `UPDATE workspace_allocations
          SET meta_json = COALESCE(meta_json, '{}'::jsonb) || $2::jsonb,
              updated_at = $3
        WHERE id = $1
        RETURNING *`,
      [allocationId, JSON.stringify(patch), now],
    )).rows[0]
    if (!row) throw new ProtocolError('E_NOT_FOUND', `workspace allocation "${allocationId}" not found`, { allocationId })
    return rowToAllocation(row)
  }

  /**
   * Safely release a worktree allocation (`ready` -> `releasing` -> `released`) with strict row-level locking.
   *  - Acquires `FOR UPDATE` lock atomically before transitioning `ready|failed -> releasing` so concurrent
   *    `bindSession()` or parallel `release()` calls can NEVER race and delete an active worktree.
   *  - Fails closed (`E_DEVICE_OFFLINE` / `E_DEVICE_UPGRADE_REQUIRED`) if host device is offline.
   *  - Blocks (`E_WORKTREE_BUSY`) if active session bindings remain (unless `force: true`) or if another
   *    state transition (`preparing` / `releasing`) is already in flight.
   *  - Requires explicit destructive confirmation (`confirmDestructive: true` or a verified approved
   *    `session_action_confirmations.id` in `humanDecisionId`) whenever the worktree contains uncommitted
   *    changes OR `deleteBranch: true`, throwing `E_APPROVAL_REQUIRED`.
   */
  async release(input: ReleaseWorktreeInput): Promise<ReleaseWorktreeResult> {
    // Saga Step 3a: atomically claim `releasing` under row-level `FOR UPDATE` lock.
    const claimed = await this.db.tx(async (tx): Promise<
      | { kind: 'already_released'; allocation: WorkspaceAllocationRecord }
      | { kind: 'claimed'; allocation: WorkspaceAllocationRecord; prevStatus: 'ready' | 'failed' }
    > => {
      const row = (await tx.query<AllocationRow>(
        `SELECT * FROM workspace_allocations WHERE id = $1 FOR UPDATE`,
        [input.allocationId],
      )).rows[0]
      if (!row) {
        throw new ProtocolError('E_NOT_FOUND', `workspace allocation "${input.allocationId}" not found`, {
          allocationId: input.allocationId,
        })
      }
      const alloc = rowToAllocation(row)
      if (input.callerPluginId && input.callerPluginId !== 'kernel' && alloc.pluginId !== input.callerPluginId) {
        const callerRec = this.plugins.getPlugin(input.callerPluginId)
        if (callerRec?.trustTier !== 'official') {
          throw new ProtocolError(
            'E_FORBIDDEN',
            `plugin "${input.callerPluginId}" cannot release workspace allocation "${alloc.id}" owned by "${alloc.pluginId}"`,
            { callerPluginId: input.callerPluginId, allocationId: alloc.id },
          )
        }
      }
      if (alloc.status === 'released') {
        return { kind: 'already_released', allocation: alloc }
      }
      if (alloc.status === 'preparing' || alloc.status === 'releasing' || alloc.meta?.['merging'] === true) {
        throw new ProtocolError(
          'E_WORKTREE_BUSY',
          `worktree allocation "${alloc.id}" is already transitioning (status=${alloc.status})`,
          { allocationId: alloc.id, status: alloc.status },
        )
      }

      // Offline fail-closed BEFORE changing status.
      this.assertDeviceReadyForGitVerbs(alloc.deviceId)

      const activeBindings = (await tx.query<{ session_id: string }>(
        `SELECT session_id FROM session_workspace_bindings WHERE allocation_id = $1 AND released_at IS NULL`,
        [alloc.id],
      )).rows
      if (activeBindings.length > 0 && !input.force) {
        throw new ProtocolError(
          'E_WORKTREE_BUSY',
          `worktree allocation "${alloc.id}" is still bound to ${activeBindings.length} active session(s)`,
          { allocationId: alloc.id, activeSessionIds: activeBindings.map((b) => b.session_id) },
        )
      }

      const releasingAt = this.now()
      await tx.query(
        `UPDATE workspace_allocations SET status = 'releasing', updated_at = $2 WHERE id = $1`,
        [alloc.id, releasingAt],
      )
      return { kind: 'claimed', allocation: alloc, prevStatus: alloc.status }
    })

    if (claimed.kind === 'already_released') {
      return { ok: true, allocation: claimed.allocation, removed: false, branchDeleted: false }
    }
    const { allocation: existing, prevStatus } = claimed

    const revertReleasing = async (errCode?: string, errMsg?: string): Promise<void> => {
      const revertAt = this.now()
      await this.db.query(
        `UPDATE workspace_allocations
            SET status = $2,
                error_code = COALESCE($3, error_code),
                error_message = COALESCE($4, error_message),
                updated_at = $5
          WHERE id = $1 AND status = 'releasing'`,
        [existing.id, prevStatus, errCode ?? null, errMsg ?? null, revertAt],
      ).catch(() => undefined)
    }

    // Inspect target worktree for uncommitted changes before performing destructive removal.
    let dirty = false
    let changedFiles: string[] = []
    let worktreePresent = true
    try {
      const st = await this.transport.callDeviceVerbRaw(
        existing.deviceId,
        { verb: 'git.status', repoPath: existing.worktreePath },
        15_000,
      ) as DeviceVerbResultOf<'git.status'>
      dirty = st.dirty
      changedFiles = st.files.map((f) => f.path).slice(0, 50)
    } catch (err) {
      if (err instanceof ProtocolError && (err.code === 'E_NOT_FOUND' || err.code === 'E_VALIDATION')) {
        worktreePresent = false
      } else {
        const errCode = err instanceof ProtocolError ? err.code : 'E_INTERNAL'
        const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 1_500)
        await revertReleasing(errCode, errMsg)
        throw err
      }
    }

    const destructive = dirty || input.deleteBranch === true
    let confirmed = input.confirmDestructive === true
    if (!confirmed && input.humanDecisionId?.trim()) {
      // Strictly verify & atomically consume `humanDecisionId` (approved, recent <15m, unconsumed,
      // bound to an ACTIVE session of THIS allocation, exact action/plugin/tool/args_sha256).
      const minDecidedAt = this.now() - 15 * 60_000
      const cleanDecisionId = input.humanDecisionId.trim()
      const alreadyConsumed = existing.meta?.['consumedDecisionId'] === cleanDecisionId
      if (!alreadyConsumed) {
        const expectedArgsHash = computeConfirmationArgsSha256({
          allocationId: existing.id,
          deleteBranch: input.deleteBranch === true,
          force: input.force === true,
        })
        const decRow = (await this.db.query<{ id: string }>(
          `UPDATE session_action_confirmations c
              SET consumed_at = $4,
                  consumed_by = $5
             FROM session_workspace_bindings b
            WHERE c.id = $1
              AND b.session_id = c.session_id
              AND b.allocation_id = $2
              AND b.released_at IS NULL
              AND c.status = 'approved'
              AND c.consumed_at IS NULL
              AND c.action = 'workspace_destructive'
              AND c.plugin_id IS NOT DISTINCT FROM $6
              AND c.tool_name = 'git.worktree.remove'
              AND c.args_sha256 = $7
              AND COALESCE(c.decided_at, c.created_at) >= $3
            RETURNING c.id`,
          [cleanDecisionId, existing.id, minDecidedAt, this.now(), `workspace:release:${existing.id}`, existing.pluginId, expectedArgsHash],
        )).rows[0]
        confirmed = Boolean(decRow)
      }
    }
    if (destructive && !confirmed) {
      await revertReleasing()
      throw new ProtocolError(
        'E_APPROVAL_REQUIRED',
        dirty
          ? `worktree "${existing.worktreePath}" has ${changedFiles.length} uncommitted change(s); explicit human confirmation is required before removal`
          : `deleting branch "${existing.branchName}" requires explicit human confirmation`,
        {
          allocationId: existing.id,
          worktreePath: existing.worktreePath,
          branchName: existing.branchName,
          dirty,
          deleteBranch: input.deleteBranch === true,
          changedFiles,
          requiresConfirmation: true,
        },
      )
    }

    this.transport.emitProvisioningProgress?.({
      allocationId: existing.id,
      projectId: existing.projectId,
      deviceId: existing.deviceId,
      status: 'releasing',
      worktreePath: existing.worktreePath,
      branchName: existing.branchName,
    })

    let removed = false
    let branchDeleted = false
    try {
      if (worktreePresent) {
        const rm = await this.transport.callDeviceVerbRaw(
          existing.deviceId,
          {
            verb: 'git.worktree.remove',
            repoPath: existing.repoRoot,
            worktreePath: existing.worktreePath,
            force: Boolean(input.force || dirty),
            deleteBranch: Boolean(input.deleteBranch),
            branchName: existing.branchName,
          },
          30_000,
        ) as DeviceVerbResultOf<'git.worktree.remove'>
        removed = rm.removed
        branchDeleted = rm.branchDeleted
      }
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'E_NOT_FOUND') {
        removed = false
      } else {
        const errCode = err instanceof ProtocolError ? err.code : 'E_INTERNAL'
        const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 1_500)
        await revertReleasing(errCode, errMsg)
        throw err
      }
    }

    const releasedAt = this.now()
    const releasedMetaPatch = {
      keptBranch: !branchDeleted,
      branchDeleted,
      releasedAt,
      ...(input.humanDecisionId?.trim() ? { consumedDecisionId: input.humanDecisionId.trim() } : {}),
    }
    const released = await this.db.tx(async (tx) => {
      await tx.query(`SELECT id FROM workspace_allocations WHERE id = $1 FOR UPDATE`, [existing.id])
      await tx.query(
        `UPDATE session_workspace_bindings SET released_at = $2 WHERE allocation_id = $1 AND released_at IS NULL`,
        [existing.id, releasedAt],
      )
      const upd = (await tx.query<AllocationRow>(
        `UPDATE workspace_allocations
            SET status = 'released',
                refcount = 0,
                error_code = NULL,
                error_message = NULL,
                meta_json = COALESCE(meta_json, '{}'::jsonb) || $3::jsonb,
                released_at = $2,
                updated_at = $2
          WHERE id = $1 AND status = 'releasing'
          RETURNING *`,
        [existing.id, releasedAt, JSON.stringify(releasedMetaPatch)],
      )).rows[0]
      if (!upd) {
        const cur = (await tx.query<AllocationRow>(`SELECT * FROM workspace_allocations WHERE id = $1`, [existing.id])).rows[0]!
        return rowToAllocation(cur)
      }
      await this.outbox?.emit(
        'workspace.released',
        {
          allocationId: existing.id,
          projectId: existing.projectId,
          deviceId: existing.deviceId,
          pluginId: existing.pluginId,
          worktreePath: existing.worktreePath,
          branchName: existing.branchName,
          branchDeleted,
        },
        { aggregateKind: 'workspace_allocation', aggregateId: existing.id, now: releasedAt, q: tx },
      )
      return rowToAllocation(upd)
    })
    this.transport.emitProvisioningProgress?.({
      allocationId: existing.id,
      projectId: existing.projectId,
      deviceId: existing.deviceId,
      status: 'released',
      worktreePath: existing.worktreePath,
      branchName: existing.branchName,
    })
    await this.outbox?.drainMatchingConsumers('workspace.released').catch(() => undefined)
    return { ok: true, allocation: released, removed, branchDeleted }
  }

  /**
   * Human-confirmed fail-closed merge of a worktree branch back into its repository's main/target checkout.
   * Acquires `FOR UPDATE` row lock + claims durable `meta_json.merging = true` guard to prevent concurrent
   * `mergeBranch`/`release` races, checks plugin enablement & device readiness, runs hardened `git.merge`,
   * and records merge metadata atomically (reverting the `merging` flag cleanly on any error).
   */
  async mergeBranch(input: MergeWorktreeInput): Promise<MergeWorktreeResult> {
    const claimed = await this.db.tx(async (tx): Promise<WorkspaceAllocationRecord> => {
      const row = (await tx.query<AllocationRow>(
        `SELECT * FROM workspace_allocations WHERE id = $1 FOR UPDATE`,
        [input.allocationId],
      )).rows[0]
      if (!row) {
        throw new ProtocolError('E_NOT_FOUND', `workspace allocation "${input.allocationId}" not found`, {
          allocationId: input.allocationId,
        })
      }
      const existing = rowToAllocation(row)
      if (existing.status !== 'ready') {
        throw new ProtocolError(
          'E_WORKTREE_BUSY',
          `workspace allocation "${existing.id}" must be ready to merge (status=${existing.status})`,
          { allocationId: existing.id, status: existing.status },
        )
      }
      if (existing.meta?.['merging'] === true) {
        throw new ProtocolError('E_WORKTREE_BUSY', `workspace allocation "${existing.id}" is already merging`, {
          allocationId: existing.id,
        })
      }
      if (existing.meta?.['merged'] === true) {
        throw new ProtocolError('E_CONFLICT', `workspace allocation "${existing.id}" has already been merged`, {
          allocationId: existing.id,
        })
      }

      this.assertPluginPermissions(existing.pluginId, { requiredVerb: 'git.merge' })
      this.assertDeviceReadyForGitVerbs(existing.deviceId)
      if (existing.projectId) {
        await this.resolveOwnedProject(existing.projectId, existing.deviceId, tx)
      }

      let confirmed = input.confirmMerge === true
      if (!confirmed && input.humanDecisionId?.trim()) {
        const minDecidedAt = this.now() - 15 * 60_000
        const cleanDecisionId = input.humanDecisionId.trim()
        const alreadyConsumed = existing.meta?.['consumedMergeDecisionId'] === cleanDecisionId
        if (!alreadyConsumed) {
          const expectedArgsHash = computeConfirmationArgsSha256({
            allocationId: existing.id,
            targetBranch: input.targetBranch ?? null,
            noFf: input.noFf !== false,
            message: input.message ?? null,
          })
          const decRow = (await tx.query<{ id: string }>(
            `UPDATE session_action_confirmations c
                SET consumed_at = $4,
                    consumed_by = $5
               FROM session_workspace_bindings b
              WHERE c.id = $1
                AND b.session_id = c.session_id
                AND b.allocation_id = $2
                AND b.released_at IS NULL
                AND c.status = 'approved'
                AND c.consumed_at IS NULL
                AND c.action = 'workspace_destructive'
                AND c.plugin_id IS NOT DISTINCT FROM $6
                AND c.tool_name = 'git.merge'
                AND c.args_sha256 = $7
                AND COALESCE(c.decided_at, c.created_at) >= $3
              RETURNING c.id`,
            [cleanDecisionId, existing.id, minDecidedAt, this.now(), `workspace:merge:${existing.id}`, existing.pluginId, expectedArgsHash],
          )).rows[0]
          confirmed = Boolean(decRow)
        }
      }
      if (!confirmed) {
        throw new ProtocolError(
          'E_APPROVAL_REQUIRED',
          `merging branch "${existing.branchName}" requires explicit human confirmation`,
          {
            allocationId: existing.id,
            sourceBranch: existing.branchName,
            targetBranch: input.targetBranch ?? existing.baseRef,
            requiresConfirmation: true,
          },
        )
      }

      const claimAt = this.now()
      await tx.query(
        `UPDATE workspace_allocations
            SET meta_json = COALESCE(meta_json, '{}'::jsonb) || '{"merging":true}'::jsonb,
                updated_at = $2
          WHERE id = $1`,
        [existing.id, claimAt],
      )
      return existing
    })

    const clearMerging = async (): Promise<void> => {
      await this.db.query(
        `UPDATE workspace_allocations
            SET meta_json = COALESCE(meta_json, '{}'::jsonb) - 'merging',
                updated_at = $2
          WHERE id = $1`,
        [claimed.id, this.now()],
      ).catch(() => undefined)
    }

    let res: DeviceVerbResultOf<'git.merge'>
    try {
      res = await this.transport.callDeviceVerbRaw(
        claimed.deviceId,
        {
          verb: 'git.merge',
          repoPath: claimed.repoRoot,
          sourceBranch: claimed.branchName,
          ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
          noFf: input.noFf !== false,
          ...(input.message ? { message: input.message } : {}),
        },
        45_000,
      ) as DeviceVerbResultOf<'git.merge'>
    } catch (err) {
      await clearMerging()
      throw err
    }

    const mergedAt = this.now()
    const updatedRow = (await this.db.query<AllocationRow>(
      `UPDATE workspace_allocations
          SET meta_json = (COALESCE(meta_json, '{}'::jsonb) - 'merging') || $2::jsonb,
              updated_at = $3
        WHERE id = $1
        RETURNING *`,
      [
        claimed.id,
        JSON.stringify({
          merged: true,
          mergedCommitSha: res.mergeCommitSha,
          mergedTargetBranch: res.targetBranch,
          mergedAt,
          ...(input.humanDecisionId?.trim() ? { consumedMergeDecisionId: input.humanDecisionId.trim() } : {}),
        }),
        mergedAt,
      ],
    )).rows[0]
    if (!updatedRow) {
      throw new ProtocolError('E_NOT_FOUND', `workspace allocation "${claimed.id}" not found`, { allocationId: claimed.id })
    }
    return {
      ok: true,
      allocation: rowToAllocation(updatedRow),
      sourceBranch: res.sourceBranch,
      targetBranch: res.targetBranch,
      mergeCommitSha: res.mergeCommitSha,
      summary: res.summary,
    }
  }
}
