/**
 * Optional Core Integration Bridge for the flagship community plugin `community.git-worktree` v1.0.0.
 *
 * IMPORTANT: `community.git-worktree` is a THIRD-PARTY COMMUNITY PLUGIN (`trustTier: 'community_local'`,
 * `builtin: false`) — NEVER auto-installed as a Tier 0 official built-in plugin.
 *
 * This module provides:
 *  - `installGitWorktreePlugin(hub, opts?)`: installs `community.git-worktree` v1.0.0 via the standard
 *    `PluginManager.installPlugin()` pathway with `trustTier: 'community_local'` and connects its
 *    `sdui/1` + sandboxed Webview `Worktree & PR` endpoints (`GET/POST /api/v1/plugins/community.git-worktree/api/sessions/:id/...`)
 *    directly to the kernel's `WorkspaceAllocationService` and six-layer hardened Git Verbs!
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import {
  ProtocolError,
  type DeviceVerbResultOf,
} from '@anywhereai/protocol'
import type { Hub } from '../../hub/hub.ts'
import { resolveFeaturedPluginDir } from '../../kernel/plugins/registry.ts'
import type { InstalledPluginRecord, PluginManifest } from '../../kernel/plugins/types.ts'

export const GIT_WORKTREE_PLUGIN_ID = 'community.git-worktree' as const
export const GIT_WORKTREE_PLUGIN_SLUG = 'gitwt' as const
export const GIT_WORKTREE_VERSION = '1.0.0' as const
export const GIT_WORKTREE_REVIEWER_TEMPLATE_ID = `${GIT_WORKTREE_PLUGIN_ID}:reviewer` as const

/** Resolve the bundled `plugins/community-git-worktree` directory across monorepo, server bundle, and Desktop runtime layouts. */
export function resolveGitWorktreePluginDir(): string {
  const here = fileURLToPath(new URL('.', import.meta.url))
  const { resolvedDir } = resolveFeaturedPluginDir('community-git-worktree', { moduleDir: resolve(here, '../..') })
  if (resolvedDir) return resolvedDir
  return resolve(process.cwd(), 'plugins/community-git-worktree')
}

/** Load the validated `community.git-worktree` v1.0.0 manifest emitted by `@anywhereai/plugin-sdk` `definePlugin()`. */
export function loadGitWorktreeManifest(pluginDir = resolveGitWorktreePluginDir()): PluginManifest {
  const manifestPath = resolve(pluginDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new ProtocolError('E_NOT_FOUND', `community.git-worktree manifest.json not found at ${manifestPath}`)
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as PluginManifest
}

export interface GitWorktreeReviewCommentRecord {
  id: string
  repo: string
  prNumber: number
  verdict: string
  summary: string
  comments: unknown[]
  sessionId?: string
  createdAt: number
}

export interface GitWorktreePrRecord {
  id: string
  sessionId: string
  title: string
  baseRef: string
  headBranch: string
  headSha: string
  ahead: number
  behind: number
  body: string
  stat: string
  createdAt: number
}

export interface GitWorktreeBridgeState {
  reviewComments: GitWorktreeReviewCommentRecord[]
  prVerdicts: Array<{ id: string; repo: string; prNumber: number; verdict: string; body: string; createdAt: number }>
  prs: GitWorktreePrRecord[]
}

/**
 * Install `community.git-worktree` v1.0.0 as a `community_local` plugin and wire its
 * `Worktree & PR` panel endpoints + scoped review handlers onto `hub.plugins`.
 * Disabling or uninstalling `community.git-worktree` cleanly gates all endpoints and tools with `E_PLUGIN_DISABLED`.
 */
export async function installGitWorktreePlugin(
  hub: Hub,
  opts: { enabled?: boolean; config?: Record<string, unknown>; manifest?: PluginManifest } = {},
): Promise<{ record: InstalledPluginRecord; state: GitWorktreeBridgeState }> {
  const manifest = opts.manifest ?? loadGitWorktreeManifest()
  if (manifest.id !== GIT_WORKTREE_PLUGIN_ID || manifest.distribution?.builtin === true) {
    throw new ProtocolError('E_FORBIDDEN', 'community.git-worktree must remain a non-builtin community plugin')
  }
  const state: GitWorktreeBridgeState = {
    reviewComments: [],
    prVerdicts: [],
    prs: [],
  }

  const decodeSegment = (raw: string, field: string): string => {
    try {
      const decoded = decodeURIComponent(raw)
      if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) {
        throw new ProtocolError('E_VALIDATION', `invalid ${field} path segment`)
      }
      return decoded
    } catch (err) {
      if (err instanceof ProtocolError) throw err
      throw new ProtocolError('E_VALIDATION', `malformed URI encoding in ${field}`)
    }
  }

  const resolveSessionGitTarget = async (sessionId: string): Promise<{
    deviceId: string
    projectId: string | null
    repoPath: string
    repoRoot: string
    allocationId: string | null
    allocationStatus: string
    baseRef: string
    branchName: string | null
  }> => {
    const row = await hub.store.getRow(sessionId)
    if (!row) throw new ProtocolError('E_NOT_FOUND', `session "${sessionId}" not found`, { sessionId })
    if (!row.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no attached device')
    const bound = await hub.workspaces.getActiveSessionBinding(sessionId)
    const repoPath = bound?.binding.effectiveCwd ?? row.cwd ?? undefined
    if (!repoPath) throw new ProtocolError('E_VALIDATION', 'session has no working directory')
    return {
      deviceId: row.device_id,
      projectId: bound?.allocation.projectId ?? row.project_id ?? null,
      repoPath,
      repoRoot: bound?.allocation.repoRoot ?? repoPath,
      allocationId: bound?.allocation.id ?? null,
      allocationStatus: bound?.allocation.status ?? 'main_checkout',
      baseRef: bound?.allocation.baseRef ?? 'HEAD',
      branchName: bound?.allocation.branchName ?? null,
    }
  }

  const record = await hub.plugins.installPlugin({
    manifest,
    trustTier: 'community_local',
    enabled: opts.enabled !== false,
    webAssetsDir: resolve(resolveGitWorktreePluginDir(), 'web-dist'),
    ...(opts.config ? { config: opts.config } : {}),
    onSessionBeforeOpen: async (before) => {
      if (before.options['useWorktree'] !== true) return
      const allocOut = await hub.workspaces.allocate({
        deviceId: before.deviceId,
        projectId: before.projectId,
        pluginId: GIT_WORKTREE_PLUGIN_ID,
        repoRoot: before.cwd,
        progressSessionId: before.sessionId,
        ...(typeof before.options['branchName'] === 'string' && before.options['branchName'].trim()
          ? { branchName: before.options['branchName'].trim() }
          : {}),
        ...(typeof before.options['baseRef'] === 'string' && before.options['baseRef'].trim()
          ? { baseRef: before.options['baseRef'].trim() }
          : {}),
        ...(before.options['forkDirty'] === true ? { forkDirty: true } : {}),
        meta: { requestedFrom: 'draft_session_options' },
      })
      return { workspaceAllocationId: allocOut.allocation.id }
    },
    toolHandlers: {
      post_review_comment: async (args, ctx) => {
        if (ctx.sessionPrivacy === 'sensitive') {
          throw new ProtocolError('E_FORBIDDEN', 'community.git-worktree is blocked in sensitive sessions')
        }
        const prNumber = Number(args['prNumber'])
        const summary = typeof args['summary'] === 'string' ? args['summary'].trim().slice(0, 4_000) : ''
        if (!Number.isInteger(prNumber) || prNumber < 1 || !summary) {
          throw new ProtocolError('E_VALIDATION', 'prNumber and summary are required')
        }
        const entry: GitWorktreeReviewCommentRecord = {
          id: `rc_${Date.now()}_${state.reviewComments.length + 1}`,
          repo: typeof args['repo'] === 'string' && args['repo'].trim()
            ? args['repo'].trim().slice(0, 200)
            : (ctx.boundScope?.repo ?? 'bound-repo'),
          prNumber,
          verdict: typeof args['verdict'] === 'string' && args['verdict'].trim()
            ? args['verdict'].trim().toUpperCase().slice(0, 32)
            : 'COMMENT',
          summary,
          comments: Array.isArray(args['comments']) ? args['comments'].slice(0, 100) : [],
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          createdAt: Date.now(),
        }
        state.reviewComments.push(entry)
        if (state.reviewComments.length > 500) state.reviewComments.splice(0, state.reviewComments.length - 500)
        return { ok: true, comment: entry }
      },

      submit_pr_verdict: async (args, ctx) => {
        if (ctx.sessionPrivacy === 'sensitive') {
          throw new ProtocolError('E_FORBIDDEN', 'community.git-worktree is blocked in sensitive sessions')
        }
        if (String(ctx.callerActor ?? '').startsWith('bot:') && !ctx.humanDecisionId) {
          throw new ProtocolError('E_APPROVAL_REQUIRED', 'submit_pr_verdict requires explicit human confirmation (strict_confirm)')
        }
        const prNumber = Number(args['prNumber'])
        const verdict = typeof args['verdict'] === 'string' ? args['verdict'].trim().toUpperCase() : ''
        if (!Number.isInteger(prNumber) || prNumber < 1 || !['APPROVE', 'REQUEST_CHANGES'].includes(verdict)) {
          throw new ProtocolError('E_VALIDATION', 'prNumber and verdict (APPROVE|REQUEST_CHANGES) are required')
        }
        const entry = {
          id: `pv_${Date.now()}_${state.prVerdicts.length + 1}`,
          repo: typeof args['repo'] === 'string' && args['repo'].trim()
            ? args['repo'].trim().slice(0, 200)
            : (ctx.boundScope?.repo ?? 'bound-repo'),
          prNumber,
          verdict,
          body: typeof args['body'] === 'string' ? args['body'].slice(0, 4_000) : '',
          createdAt: Date.now(),
        }
        state.prVerdicts.push(entry)
        if (state.prVerdicts.length > 500) state.prVerdicts.splice(0, state.prVerdicts.length - 500)
        return { ok: true, verdict: entry }
      },

      'http:*': async (args, ctx) => {
        if (ctx.sessionPrivacy === 'sensitive') {
          throw new ProtocolError('E_FORBIDDEN', 'community.git-worktree is blocked in sensitive sessions')
        }
        const method = String(args['method'] ?? 'GET').toUpperCase()
        const path = String(args['path'] ?? '').replace(/^\/+/, '')
        const body = (args['body'] && typeof args['body'] === 'object' ? args['body'] : {}) as Record<string, unknown>

        // GET sessions/:sessionId/worktree-pr -> feeds the pure sdui/1 Inspector tab
        const overviewMatch = /^sessions\/([^/]+)\/worktree-pr$/.exec(path)
        if (method === 'GET' && overviewMatch) {
          const sessionId = decodeSegment(overviewMatch[1]!, 'sessionId')
          const target = await resolveSessionGitTarget(sessionId)
          const [status, diff, allocations] = await Promise.all([
            hub.workspaces.callDeviceVerb(target.deviceId, { verb: 'git.status', repoPath: target.repoPath }, {
              pluginId: GIT_WORKTREE_PLUGIN_ID,
              projectId: target.projectId,
            }) as Promise<DeviceVerbResultOf<'git.status'>>,
            hub.workspaces.callDeviceVerb(target.deviceId, { verb: 'git.diff', repoPath: target.repoPath, maxBytes: 131_072 }, {
              pluginId: GIT_WORKTREE_PLUGIN_ID,
              projectId: target.projectId,
            }) as Promise<DeviceVerbResultOf<'git.diff'>>,
            hub.workspaces.listAllocations({
              deviceId: target.deviceId,
              ...(target.projectId ? { projectId: target.projectId } : {}),
            }),
          ])
          // When session has no projectId, never leak worktrees belonging to unrelated repos on the same device.
          const scopedAllocations = allocations.filter((a) => {
            if (a.status === 'released') return false
            if (target.projectId) return a.projectId === target.projectId
            return a.id === target.allocationId || a.repoRoot === target.repoRoot || a.repoRoot === status.repoRoot
          })
          return {
            sessionId,
            branch: status.branch ?? '(detached)',
            changedCount: String(status.files.length),
            aheadBehind: `+${status.ahead} / -${status.behind}`,
            baseRef: target.baseRef,
            worktreePath: target.repoPath,
            allocationId: target.allocationId,
            allocationStatus: target.allocationStatus,
            dirty: status.dirty,
            unifiedDiff: diff.diff || diff.stat || '',
            worktrees: scopedAllocations.map((a) => ({
              id: a.id,
              branch: a.branchName,
              worktreePath: a.worktreePath,
              status: a.status,
              baseRef: a.baseRef,
            })),
            prs: state.prs.filter((p) => p.sessionId === sessionId),
          }
        }

        // POST sessions/:sessionId/worktrees -> create isolated worktree via Saga
        const createWtMatch = /^sessions\/([^/]+)\/worktrees$/.exec(path)
        if (method === 'POST' && createWtMatch) {
          const sessionId = decodeSegment(createWtMatch[1]!, 'sessionId')
          const target = await resolveSessionGitTarget(sessionId)
          const alloc = await hub.workspaces.allocate({
            deviceId: target.deviceId,
            projectId: target.projectId,
            pluginId: GIT_WORKTREE_PLUGIN_ID,
            repoRoot: target.repoRoot,
            sessionId,
            ...(typeof body['branchName'] === 'string' && body['branchName'].trim() ? { branchName: body['branchName'].trim() } : {}),
            ...(typeof body['baseRef'] === 'string' && body['baseRef'].trim() ? { baseRef: body['baseRef'].trim() } : {}),
            forkDirty: body['forkDirty'] === true,
          })
          return { ok: true, allocation: alloc.allocation }
        }

        // POST sessions/:sessionId/worktrees/:allocId/remove -> release worktree via Saga (strictly scoped to session's device/project/repo!)
        const removeWtMatch = /^sessions\/([^/]+)\/worktrees\/([^/]+)\/remove$/.exec(path)
        if (method === 'POST' && removeWtMatch) {
          const sessionId = decodeSegment(removeWtMatch[1]!, 'sessionId')
          const allocId = decodeSegment(removeWtMatch[2]!, 'allocationId')
          const target = await resolveSessionGitTarget(sessionId)
          const alloc = await hub.workspaces.getAllocation(allocId)
          if (!alloc) {
            throw new ProtocolError('E_NOT_FOUND', `workspace allocation "${allocId}" not found`, { allocationId: allocId })
          }
          if (alloc.deviceId !== target.deviceId) {
            throw new ProtocolError('E_FORBIDDEN', 'workspace allocation belongs to a different device than this session', {
              allocationId: allocId,
              sessionId,
            })
          }
          if (target.projectId) {
            if (alloc.projectId !== target.projectId) {
              throw new ProtocolError('E_FORBIDDEN', 'workspace allocation belongs to a different project than this session', {
                allocationId: allocId,
                sessionId,
              })
            }
          } else if (alloc.id !== target.allocationId && alloc.repoRoot !== target.repoRoot) {
            throw new ProtocolError('E_FORBIDDEN', 'workspace allocation belongs to a different repository than this session', {
              allocationId: allocId,
              sessionId,
            })
          }
          const res = await hub.workspaces.release({
            allocationId: allocId,
            deleteBranch: body['deleteBranch'] === true,
            confirmDestructive: body['confirmDestructive'] === true,
            force: body['force'] === true,
            ...(typeof body['humanDecisionId'] === 'string' && body['humanDecisionId'].trim()
              ? { humanDecisionId: body['humanDecisionId'].trim() }
              : {}),
          })
          return { ...res }
        }

        // POST sessions/:sessionId/commit -> hardened git.commit
        const commitMatch = /^sessions\/([^/]+)\/commit$/.exec(path)
        if (method === 'POST' && commitMatch) {
          const sessionId = decodeSegment(commitMatch[1]!, 'sessionId')
          const target = await resolveSessionGitTarget(sessionId)
          const message = typeof body['message'] === 'string' ? body['message'].trim() : ''
          if (!message) throw new ProtocolError('E_VALIDATION', 'commit message is required')
          const paths = Array.isArray(body['paths'])
            ? (body['paths'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
            : undefined
          const res = await hub.workspaces.callDeviceVerb(target.deviceId, {
            verb: 'git.commit',
            repoPath: target.repoPath,
            message,
            stageAll: body['stageAll'] !== false,
            ...(paths && paths.length > 0 ? { paths } : {}),
          }, {
            pluginId: GIT_WORKTREE_PLUGIN_ID,
            projectId: target.projectId,
            ...(target.allocationId ? { allocationId: target.allocationId } : {}),
          })
          return { ok: true, commit: res }
        }

        // POST sessions/:sessionId/push -> hardened git.push
        const pushMatch = /^sessions\/([^/]+)\/push$/.exec(path)
        if (method === 'POST' && pushMatch) {
          const sessionId = decodeSegment(pushMatch[1]!, 'sessionId')
          const target = await resolveSessionGitTarget(sessionId)
          const remoteUrl = typeof body['remoteUrl'] === 'string' ? body['remoteUrl'].trim() : ''
          const branchName = typeof body['branchName'] === 'string' && body['branchName'].trim()
            ? body['branchName'].trim()
            : (target.branchName ?? '')
          if (!remoteUrl || !branchName) {
            throw new ProtocolError('E_VALIDATION', 'remoteUrl and branchName are required to push')
          }
          if (target.branchName && branchName !== target.branchName) {
            throw new ProtocolError('E_FORBIDDEN', `push branch "${branchName}" does not match bound worktree branch "${target.branchName}"`)
          }
          const humanDecisionId = typeof body['humanDecisionId'] === 'string' && body['humanDecisionId'].trim()
            ? body['humanDecisionId'].trim()
            : undefined
          const res = await hub.workspaces.callDeviceVerb(target.deviceId, {
            verb: 'git.push',
            repoPath: target.repoPath,
            remoteUrl,
            branchName,
            ...(typeof body['remoteBranch'] === 'string' && body['remoteBranch'].trim() ? { remoteBranch: body['remoteBranch'].trim() } : {}),
            setUpstream: body['setUpstream'] === true,
          }, {
            pluginId: GIT_WORKTREE_PLUGIN_ID,
            projectId: target.projectId,
            sessionId,
            ...(target.allocationId ? { allocationId: target.allocationId } : {}),
            ...(humanDecisionId ? { humanDecisionId } : {}),
          })
          return { ok: true, push: res }
        }

        // POST sessions/:sessionId/pr -> prepare PR via hardened git.pr.prepare
        const prMatch = /^sessions\/([^/]+)\/pr$/.exec(path)
        if (method === 'POST' && prMatch) {
          const sessionId = decodeSegment(prMatch[1]!, 'sessionId')
          const target = await resolveSessionGitTarget(sessionId)
          const title = typeof body['title'] === 'string' ? body['title'].trim() : ''
          const baseRef = typeof body['baseRef'] === 'string' && body['baseRef'].trim()
            ? body['baseRef'].trim()
            : target.baseRef
          if (!title) throw new ProtocolError('E_VALIDATION', 'PR title is required')
          const prepared = await hub.workspaces.callDeviceVerb(target.deviceId, {
            verb: 'git.pr.prepare',
            repoPath: target.repoPath,
            baseRef,
            ...(target.branchName ? { headBranch: target.branchName } : {}),
          }, {
            pluginId: GIT_WORKTREE_PLUGIN_ID,
            projectId: target.projectId,
          }) as DeviceVerbResultOf<'git.pr.prepare'>
          const pr: GitWorktreePrRecord = {
            id: `pr_${state.prs.length + 1}`,
            sessionId,
            title,
            baseRef: prepared.baseRef,
            headBranch: prepared.headBranch,
            headSha: prepared.headSha,
            ahead: prepared.ahead,
            behind: prepared.behind,
            body: typeof body['body'] === 'string' ? body['body'] : '',
            stat: prepared.stat,
            createdAt: Date.now(),
          }
          state.prs.push(pr)
          if (state.prs.length > 500) state.prs.splice(0, state.prs.length - 500)
          return { ok: true, pr, prepared }
        }

        throw new ProtocolError('E_NOT_FOUND', `unhandled community.git-worktree route ${method} /${path}`)
      },
    },
  })

  return { record, state }
}
