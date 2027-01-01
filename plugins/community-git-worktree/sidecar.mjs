#!/usr/bin/env node
/**
 * Out-of-process stdio JSON-RPC 2.0 Sidecar for `community.git-worktree` v1.0.0.
 *
 * Strictly zero external npm dependencies; runs in an isolated child process with sanitized env.
 * Uses bidirectional Core Host RPC (`AA_PLUGIN_HOST_BRIDGE=1`) to:
 *  - Query real session workspace bindings, worktree allocations, and hardened `git.*` device verbs
 *  - Persist review comments, PR verdicts, and prepared PRs durably in Core `plugin_collections`
 * Falls back gracefully to in-memory state when invoked standalone outside Core.
 */
import { createInterface } from 'node:readline'

const PLUGIN_ID = 'community.git-worktree'
const PLUGIN_VERSION = '1.0.0'
const HOST_BRIDGE = process.env['AA_PLUGIN_HOST_BRIDGE'] === '1'

/** Fallback in-memory sidecar state when run standalone (without Host RPC bridge). */
const memReviewComments = []
const memPrVerdicts = []
const memCreatedPrs = []

let hostSeq = 0
const pendingHostRpc = new Map()

function writeJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function callHost(method, params = {}, timeoutMs = 25000) {
  if (!HOST_BRIDGE) {
    return Promise.reject(new Error(`Host RPC bridge inactive (${method})`))
  }
  const id = `host_${++hostSeq}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingHostRpc.delete(id)
      reject(new Error(`Host RPC "${method}" timed out`))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    pendingHostRpc.set(id, { resolve, reject, timer })
    writeJson({ jsonrpc: '2.0', id, method, params })
  })
}

async function listCollection(name, memFallback) {
  if (!HOST_BRIDGE) return memFallback.map((x) => ({ ...x }))
  try {
    const res = await callHost('host.storage.collections.query', { collection: name, limit: 500 })
    const items = Array.isArray(res?.items) ? res.items : []
    return items.map((it) => ({ ...(it.doc || {}) })).sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))
  } catch {
    return memFallback.map((x) => ({ ...x }))
  }
}

async function putCollectionItem(name, docId, doc, memFallback) {
  const existingIdx = memFallback.findIndex((x) => x.id === docId)
  if (existingIdx >= 0) memFallback[existingIdx] = doc
  else {
    memFallback.push(doc)
    if (memFallback.length > 500) memFallback.splice(0, memFallback.length - 500)
  }
  if (!HOST_BRIDGE) return
  await callHost('host.storage.collections.put', { collection: name, docId, doc, sensitivity: 'public' }).catch(() => {})
}

async function clearCollection(name, memFallback) {
  if (HOST_BRIDGE) {
    const existing = await listCollection(name, memFallback)
    for (const item of existing) {
      if (item && typeof item.id === 'string') {
        await callHost('host.storage.collections.delete', { collection: name, docId: item.id }).catch(() => {})
      }
    }
  }
  memFallback.length = 0
}

function decodeSegment(raw) {
  try {
    const decoded = decodeURIComponent(raw)
    if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) return null
    return decoded
  } catch {
    return null
  }
}

async function handleToolsCall(params) {
  const name = String(params?.name ?? '')
  const args = (params?.arguments && typeof params.arguments === 'object') ? params.arguments : {}
  const ctx = (params?._verifiedContext && typeof params._verifiedContext === 'object')
    ? params._verifiedContext
    : (params?._meta && typeof params._meta === 'object' ? params._meta : {})
  if (ctx.sessionPrivacy === 'sensitive') {
    return { ok: false, code: 'E_FORBIDDEN', message: 'community.git-worktree is blocked in sensitive sessions' }
  }

  switch (name) {
    case 'post_review_comment': {
      const prNumber = Number(args.prNumber)
      const summary = String(args.summary ?? '').trim().slice(0, 4000)
      if (!Number.isInteger(prNumber) || prNumber < 1 || !summary) {
        return { ok: false, code: 'E_VALIDATION', message: 'prNumber and summary are required' }
      }
      const existing = await listCollection('review_comments', memReviewComments)
      const entry = {
        id: `rc_${Date.now()}_${existing.length + 1}`,
        repo: String(args.repo ?? ctx?.boundScope?.repo ?? 'bound-repo').slice(0, 200),
        prNumber,
        verdict: String(args.verdict ?? 'COMMENT').toUpperCase().slice(0, 32),
        summary,
        comments: Array.isArray(args.comments) ? args.comments.slice(0, 100) : [],
        createdAt: Date.now(),
      }
      await putCollectionItem('review_comments', entry.id, entry, memReviewComments)
      return { ok: true, comment: entry }
    }

    case 'submit_pr_verdict': {
      if (String(ctx?.callerActor ?? '').startsWith('bot:') && !ctx?.humanDecisionId) {
        return { ok: false, code: 'E_APPROVAL_REQUIRED', message: 'submit_pr_verdict requires explicit human confirmation (strict_confirm)' }
      }
      const prNumber = Number(args.prNumber)
      const verdict = String(args.verdict ?? '').toUpperCase()
      if (!Number.isInteger(prNumber) || prNumber < 1 || !['APPROVE', 'REQUEST_CHANGES'].includes(verdict)) {
        return { ok: false, code: 'E_VALIDATION', message: 'prNumber and verdict (APPROVE|REQUEST_CHANGES) are required' }
      }
      const existing = await listCollection('pr_verdicts', memPrVerdicts)
      const entry = {
        id: `pv_${Date.now()}_${existing.length + 1}`,
        repo: String(args.repo ?? ctx?.boundScope?.repo ?? 'bound-repo').slice(0, 200),
        prNumber,
        verdict,
        body: String(args.body ?? '').slice(0, 4000),
        createdAt: Date.now(),
      }
      await putCollectionItem('pr_verdicts', entry.id, entry, memPrVerdicts)
      return { ok: true, verdict: entry }
    }

    default:
      return { ok: false, code: 'E_TOOL_NOT_DECLARED', message: `unknown sidecar tool "${name}"` }
  }
}

async function handleHttp(params) {
  const ctx = (params?._verifiedContext && typeof params._verifiedContext === 'object')
    ? params._verifiedContext
    : (params?._meta && typeof params._meta === 'object' ? params._meta : {})
  if (ctx.sessionPrivacy === 'sensitive') {
    return { ok: false, code: 'E_FORBIDDEN', message: 'community.git-worktree is blocked in sensitive sessions' }
  }
  const method = String(params?.method ?? 'GET').toUpperCase()
  const path = String(params?.path ?? '').replace(/^\/+/, '')
  const body = (params?.body && typeof params.body === 'object') ? params.body : {}

  const mOverview = /^sessions\/([^/]+)\/worktree-pr$/.exec(path)
  if (method === 'GET' && mOverview) {
    const sid = decodeSegment(mOverview[1])
    if (!sid) return { ok: false, code: 'E_VALIDATION', message: 'invalid sessionId' }
    const [reviewComments, createdPrs] = await Promise.all([
      listCollection('review_comments', memReviewComments),
      listCollection('created_prs', memCreatedPrs),
    ])

    let branch = '(none)'
    let changedCount = '0'
    let aheadBehind = '+0 / -0'
    let baseRef = 'HEAD'
    let worktreePath = '(not allocated)'
    let allocationStatus = 'unallocated'
    let unifiedDiff = ''
    let worktrees = []

    if (HOST_BRIDGE) {
      const binding = await callHost('host.workspaces.getSessionBinding', { sessionId: sid }).catch(() => null)
      const alloc = binding?.allocation || null
      if (alloc) {
        branch = String(alloc.branchName || branch)
        baseRef = String(alloc.baseRef || baseRef)
        worktreePath = String(alloc.worktreePath || worktreePath)
        allocationStatus = String(alloc.status || 'ready')
      } else if (binding?.cwd) {
        worktreePath = String(binding.cwd)
      }
      const listFilter = binding?.projectId
        ? { projectId: binding.projectId, limit: 30 }
        : binding?.deviceId
          ? { deviceId: binding.deviceId, limit: 30 }
          : { sessionId: sid, limit: 30 }
      const allocListRes = await callHost('host.workspaces.listAllocations', listFilter).catch(() => null)
      const sessionRepoRoot = alloc?.repoRoot || binding?.cwd || ''
      if (Array.isArray(allocListRes?.allocations)) {
        worktrees = allocListRes.allocations
          .filter((a) => {
            if (!a || a.status === 'released') return false
            if (binding?.projectId) return a.projectId === binding.projectId || (alloc?.id && a.id === alloc.id)
            // Projectless sessions may ONLY view allocations matching their own allocation or repository root!
            return (alloc?.id && a.id === alloc.id) || (sessionRepoRoot && a.repoRoot === sessionRepoRoot)
          })
          .map((a) => ({
            id: a.id,
            allocationId: a.id,
            branch: a.branchName,
            branchName: a.branchName,
            worktreePath: a.worktreePath,
            status: a.status,
            baseRef: a.baseRef,
            refcount: a.refcount,
            dirty: Boolean(a.meta?.dirty),
          }))
      }
      const inspectDevice = binding?.deviceId || alloc?.deviceId
      const inspectCwd = alloc?.worktreePath || binding?.cwd
      if (inspectDevice && inspectCwd) {
        const inspected = await callHost('host.device.callVerb', {
          deviceId: inspectDevice,
          projectId: binding?.projectId ?? null,
          ...(alloc?.id ? { allocationId: alloc.id } : {}),
          params: { verb: 'git.status', repoPath: inspectCwd },
        }).catch(() => null)
        if (inspected && typeof inspected === 'object') {
          if (typeof inspected.branch === 'string' && inspected.branch) branch = inspected.branch
          if (Array.isArray(inspected.files)) changedCount = String(inspected.files.length)
          else if (Array.isArray(inspected.changedFiles)) changedCount = String(inspected.changedFiles.length)
          else if (typeof inspected.changedCount === 'number') changedCount = String(inspected.changedCount)
          if (typeof inspected.ahead === 'number' || typeof inspected.behind === 'number') {
            aheadBehind = `+${Number(inspected.ahead || 0)} / -${Number(inspected.behind || 0)}`
          }
        }
        const diffRes = await callHost('host.device.callVerb', {
          deviceId: inspectDevice,
          projectId: binding?.projectId ?? null,
          ...(alloc?.id ? { allocationId: alloc.id } : {}),
          params: { verb: 'git.diff', repoPath: inspectCwd },
        }).catch(() => null)
        if (diffRes && typeof diffRes.diff === 'string') {
          unifiedDiff = diffRes.diff
        } else if (diffRes && typeof diffRes.patch === 'string') {
          unifiedDiff = diffRes.patch
        }
      }
    }

    return {
      sessionId: sid,
      branch,
      changedCount,
      aheadBehind,
      baseRef,
      worktreePath,
      allocationStatus,
      unifiedDiff,
      worktrees,
      reviewComments: reviewComments.slice(-20),
      prs: createdPrs.filter((p) => p.sessionId === sid).slice(-20),
    }
  }

  const mCreateWt = /^sessions\/([^/]+)\/worktrees$/.exec(path)
  if (method === 'POST' && mCreateWt) {
    const sid = decodeSegment(mCreateWt[1])
    if (!sid) return { ok: false, code: 'E_VALIDATION', message: 'invalid sessionId' }
    if (!HOST_BRIDGE) return { ok: false, code: 'E_UNSUPPORTED_METHOD', message: 'workspace allocation requires Core Host RPC bridge' }
    const binding = await callHost('host.workspaces.getSessionBinding', { sessionId: sid })
    if (!binding?.deviceId) return { ok: false, code: 'E_VALIDATION', message: 'session has no bound device' }
    const repoRoot = binding.allocation?.repoRoot || binding.cwd || body.repoRoot
    const out = await callHost('host.workspaces.allocate', {
      deviceId: binding.deviceId,
      projectId: binding.projectId ?? null,
      repoRoot,
      sessionId: sid,
      ...(typeof body.branchName === 'string' && body.branchName.trim() ? { branchName: body.branchName.trim() } : {}),
      ...(typeof body.baseRef === 'string' && body.baseRef.trim() ? { baseRef: body.baseRef.trim() } : {}),
      ...(body.forkDirty === true ? { forkDirty: true } : {}),
    })
    return { ok: true, ...out }
  }

  const mRemoveWt = /^sessions\/([^/]+)\/worktrees\/([^/]+)\/remove$/.exec(path)
  if (method === 'POST' && mRemoveWt) {
    const sid = decodeSegment(mRemoveWt[1])
    const allocId = decodeSegment(mRemoveWt[2])
    if (!sid || !allocId) return { ok: false, code: 'E_VALIDATION', message: 'invalid sessionId or allocationId' }
    if (!HOST_BRIDGE) return { ok: false, code: 'E_UNSUPPORTED_METHOD', message: 'workspace release requires Core Host RPC bridge' }
    const binding = await callHost('host.workspaces.getSessionBinding', { sessionId: sid }).catch(() => null)
    if (!binding?.deviceId) return { ok: false, code: 'E_FORBIDDEN', message: 'session has no active device binding' }
    const ownedList = await callHost('host.workspaces.listAllocations', {
      deviceId: binding.deviceId,
      ...(binding.projectId ? { projectId: binding.projectId } : {}),
      limit: 100,
    }).catch(() => null)
    const sessionRepoRoot = binding.allocation?.repoRoot || binding.cwd || ''
    const ownedAlloc = Array.isArray(ownedList?.allocations)
      ? ownedList.allocations.find((a) => {
          if (!a || a.id !== allocId) return false
          if (binding.projectId) return a.projectId === binding.projectId || (binding.allocation?.id && a.id === binding.allocation.id)
          return (binding.allocation?.id && a.id === binding.allocation.id) || (sessionRepoRoot && a.repoRoot === sessionRepoRoot)
        })
      : undefined
    if (!ownedAlloc) {
      return { ok: false, code: 'E_FORBIDDEN', message: `worktree allocation "${allocId}" does not belong to this session's project/device` }
    }
    const out = await callHost('host.workspaces.release', {
      allocationId: allocId,
      deleteBranch: body.deleteBranch === true,
      force: body.force === true,
      ...(typeof body.humanDecisionId === 'string' && body.humanDecisionId.trim()
        ? { humanDecisionId: body.humanDecisionId.trim() }
        : {}),
    })
    return { ok: true, ...out }
  }

  const mCommit = /^sessions\/([^/]+)\/commit$/.exec(path)
  if (method === 'POST' && mCommit) {
    const sid = decodeSegment(mCommit[1])
    if (!sid) return { ok: false, code: 'E_VALIDATION', message: 'invalid sessionId' }
    if (!HOST_BRIDGE) return { ok: false, code: 'E_UNSUPPORTED_METHOD', message: 'git.commit requires Core Host RPC bridge' }
    const message = String(body.message ?? '').trim()
    if (!message) return { ok: false, code: 'E_VALIDATION', message: 'commit message is required' }
    const binding = await callHost('host.workspaces.getSessionBinding', { sessionId: sid })
    const cwd = binding?.allocation?.worktreePath || binding?.cwd
    if (!binding?.deviceId || !cwd) return { ok: false, code: 'E_VALIDATION', message: 'session has no active workspace' }
    return callHost('host.device.callVerb', {
      deviceId: binding.deviceId,
      projectId: binding.projectId ?? null,
      ...(binding.allocation?.id ? { allocationId: binding.allocation.id } : {}),
      params: {
        verb: 'git.commit',
        repoPath: cwd,
        message,
        stageAll: body.stageAll !== false,
        ...(Array.isArray(body.paths) ? { paths: body.paths } : {}),
      },
    })
  }

  const mPush = /^sessions\/([^/]+)\/push$/.exec(path)
  if (method === 'POST' && mPush) {
    const sid = decodeSegment(mPush[1])
    if (!sid) return { ok: false, code: 'E_VALIDATION', message: 'invalid sessionId' }
    if (!HOST_BRIDGE) return { ok: false, code: 'E_UNSUPPORTED_METHOD', message: 'git.push requires Core Host RPC bridge' }
    const binding = await callHost('host.workspaces.getSessionBinding', { sessionId: sid })
    const cwd = binding?.allocation?.worktreePath || binding?.cwd
    if (!binding?.deviceId || !cwd) return { ok: false, code: 'E_VALIDATION', message: 'session has no active workspace' }
    const remoteUrl = typeof body.remoteUrl === 'string' ? body.remoteUrl.trim() : ''
    const branchName = typeof body.branchName === 'string' && body.branchName.trim()
      ? body.branchName.trim()
      : String(binding.allocation?.branchName ?? '').trim()
    if (!remoteUrl || !branchName) {
      return { ok: false, code: 'E_VALIDATION', message: 'remoteUrl and branchName are required to push' }
    }
    if (binding.allocation?.branchName && branchName !== binding.allocation.branchName) {
      return { ok: false, code: 'E_FORBIDDEN', message: `push branch "${branchName}" does not match bound worktree branch "${binding.allocation.branchName}"` }
    }
    return callHost('host.device.callVerb', {
      deviceId: binding.deviceId,
      projectId: binding.projectId ?? null,
      ...(binding.allocation?.id ? { allocationId: binding.allocation.id } : {}),
      sessionId: sid,
      ...(typeof body.humanDecisionId === 'string' && body.humanDecisionId.trim()
        ? { humanDecisionId: body.humanDecisionId.trim() }
        : {}),
      params: {
        verb: 'git.push',
        repoPath: cwd,
        remoteUrl,
        branchName,
        ...(typeof body.remoteBranch === 'string' && body.remoteBranch.trim() ? { remoteBranch: body.remoteBranch.trim() } : {}),
        setUpstream: body.setUpstream === true,
      },
    })
  }

  const mPr = /^sessions\/([^/]+)\/pr$/.exec(path)
  if (method === 'POST' && mPr) {
    const sid = decodeSegment(mPr[1])
    if (!sid) return { ok: false, code: 'E_VALIDATION', message: 'invalid sessionId' }
    const title = String(body.title ?? '').trim().slice(0, 200)
    if (!title) return { ok: false, code: 'E_VALIDATION', message: 'PR title is required' }
    const baseRef = String(body.baseRef ?? 'main').trim().slice(0, 128) || 'main'
    let prepared = null
    if (HOST_BRIDGE) {
      const binding = await callHost('host.workspaces.getSessionBinding', { sessionId: sid }).catch(() => null)
      const cwd = binding?.allocation?.worktreePath || binding?.cwd
      if (binding?.deviceId && cwd) {
        prepared = await callHost('host.device.callVerb', {
          deviceId: binding.deviceId,
          projectId: binding.projectId ?? null,
          ...(binding.allocation?.id ? { allocationId: binding.allocation.id } : {}),
          params: {
            verb: 'git.pr.prepare',
            repoPath: cwd,
            baseRef,
            ...(binding.allocation?.branchName ? { headBranch: binding.allocation.branchName } : {}),
          },
        }).catch(() => null)
      }
    }
    const existing = await listCollection('created_prs', memCreatedPrs)
    const pr = {
      id: `pr_${Date.now()}_${existing.length + 1}`,
      sessionId: sid,
      title,
      baseRef: prepared?.baseRef || baseRef,
      ...(prepared?.headBranch ? { headBranch: prepared.headBranch } : {}),
      ...(prepared?.headSha ? { headSha: prepared.headSha } : {}),
      ...(typeof prepared?.ahead === 'number' ? { ahead: prepared.ahead } : {}),
      ...(typeof prepared?.behind === 'number' ? { behind: prepared.behind } : {}),
      ...(prepared?.stat ? { stat: prepared.stat } : {}),
      body: String(body.body ?? '').slice(0, 4000),
      status: 'prepared',
      createdAt: Date.now(),
    }
    await putCollectionItem('created_prs', pr.id, pr, memCreatedPrs)
    return { ok: true, pr, ...(prepared ? { prepared } : {}) }
  }

  return { ok: false, code: 'E_NOT_FOUND', message: `unhandled route ${method} /${path}` }
}

async function handleMigrationExport() {
  const [reviewComments, prVerdicts, createdPrs] = await Promise.all([
    listCollection('review_comments', memReviewComments),
    listCollection('pr_verdicts', memPrVerdicts),
    listCollection('created_prs', memCreatedPrs),
  ])
  return {
    payload: { reviewComments, prVerdicts, createdPrs },
    counts: {
      reviewComments: reviewComments.length,
      prVerdicts: prVerdicts.length,
      createdPrs: createdPrs.length,
    },
  }
}

async function handleMigrationImport(params) {
  const mode = params?.mode === 'replace' ? 'replace' : 'merge'
  const dryRun = params?.dryRun === true
  const payload = (params?.payload && typeof params.payload === 'object' && !Array.isArray(params.payload)) ? params.payload : {}
  const inComments = Array.isArray(payload.reviewComments)
    ? payload.reviewComments.filter((c) => c && typeof c === 'object' && typeof c.id === 'string').slice(0, 500)
    : []
  const inVerdicts = Array.isArray(payload.prVerdicts)
    ? payload.prVerdicts.filter((v) => v && typeof v === 'object' && typeof v.id === 'string').slice(0, 500)
    : []
  const inPrs = Array.isArray(payload.createdPrs)
    ? payload.createdPrs.filter((p) => p && typeof p === 'object' && typeof p.id === 'string').slice(0, 500)
    : []
  if (!dryRun) {
    if (mode === 'replace') {
      await clearCollection('review_comments', memReviewComments)
      await clearCollection('pr_verdicts', memPrVerdicts)
      await clearCollection('created_prs', memCreatedPrs)
    }
    for (const item of inComments) await putCollectionItem('review_comments', item.id, { ...item }, memReviewComments)
    for (const item of inVerdicts) await putCollectionItem('pr_verdicts', item.id, { ...item }, memPrVerdicts)
    for (const item of inPrs) await putCollectionItem('created_prs', item.id, { ...item }, memCreatedPrs)
  }
  return {
    imported: {
      reviewComments: inComments.length,
      prVerdicts: inVerdicts.length,
      createdPrs: inPrs.length,
    },
  }
}

async function handleMigrationFullResync() {
  const [reviewComments, prVerdicts, createdPrs] = await Promise.all([
    listCollection('review_comments', memReviewComments),
    listCollection('pr_verdicts', memPrVerdicts),
    listCollection('created_prs', memCreatedPrs),
  ])
  return {
    ok: true,
    resynced: {
      reviewComments: reviewComments.length,
      prVerdicts: prVerdicts.length,
      createdPrs: createdPrs.length,
    },
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('close', () => {
  for (const [key, entry] of pendingHostRpc.entries()) {
    clearTimeout(entry.timer)
    entry.reject(new Error('stdin closed'))
    pendingHostRpc.delete(key)
  }
})

rl.on('line', (raw) => {
  const line = raw.trim()
  if (!line) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }

  // Handle reverse Host RPC response frames synchronously
  if (typeof msg?.method !== 'string' && msg?.id !== undefined && msg?.id !== null) {
    const key = String(msg.id)
    const waiter = pendingHostRpc.get(key)
    if (waiter) {
      pendingHostRpc.delete(key)
      clearTimeout(waiter.timer)
      if (msg.error) waiter.reject(new Error(msg.error.message || 'Host RPC error'))
      else waiter.resolve(msg.result)
    }
    return
  }

  const id = msg?.id
  const method = String(msg?.method ?? '')
  if (method === 'lifecycle.capabilitiesUpdated') {
    if (id !== undefined && id !== null) writeJson({ jsonrpc: '2.0', id, result: { ok: true } })
    return
  }
  if (id === undefined || id === null) return

  Promise.resolve()
    .then(async () => {
      switch (method) {
        case 'initialize':
          return {
            protocolVersion: '2025-11-25',
            capabilities: { tools: { listChanged: false }, hostBridge: HOST_BRIDGE },
            serverInfo: { name: PLUGIN_ID, version: PLUGIN_VERSION },
          }
        case 'ping':
          return { ok: true, pluginId: PLUGIN_ID, version: PLUGIN_VERSION }
        case 'lifecycle.enable':
        case 'lifecycle.disable':
        case 'lifecycle.configUpdated':
          return { ok: true }
        case 'tools/list':
          return {
            tools: [
              { name: 'post_review_comment', description: 'Post scoped PR review comment' },
              { name: 'submit_pr_verdict', description: 'Submit APPROVE or REQUEST_CHANGES verdict' },
            ],
          }
        case 'tools/call':
          return await handleToolsCall(msg.params)
        case 'http.handle':
          return await handleHttp(msg.params)
        case 'capabilities/invoke': {
          const cp = msg.params && typeof msg.params === 'object' ? msg.params : {}
          const capId = String(cp.capabilityId ?? '')
          const capMethod = String(cp.method ?? '')
          const payload = cp.payload && typeof cp.payload === 'object' ? cp.payload : {}
          if (capId !== 'git.devops') {
            throw Object.assign(new Error(`Unknown capability: ${capId}`), { rpcCode: -32601 })
          }
          if (!HOST_BRIDGE) return { ok: false, code: 'E_UNSUPPORTED_METHOD', message: 'Host bridge unavailable' }
          if (capMethod === 'listWorktrees') {
            const res = await callHost('host.workspaces.listAllocations', {
              ...(typeof payload.projectId === 'string' ? { projectId: payload.projectId } : {}),
              ...(typeof payload.deviceId === 'string' ? { deviceId: payload.deviceId } : {}),
              limit: 50,
            })
            return { worktrees: Array.isArray(res?.allocations) ? res.allocations.filter((a) => a.status !== 'released') : [] }
          }
          if (capMethod === 'getSessionBranch') {
            const sid = String(payload.sessionId ?? cp._verifiedContext?.sessionId ?? '').trim()
            if (!sid) throw new Error('sessionId is required')
            const binding = await callHost('host.workspaces.getSessionBinding', { sessionId: sid })
            return {
              sessionId: sid,
              branchName: binding?.allocation?.branchName ?? null,
              worktreePath: binding?.allocation?.worktreePath ?? binding?.cwd ?? null,
              allocationId: binding?.allocation?.id ?? null,
            }
          }
          if (capMethod === 'preparePr') {
            const sid = String(payload.sessionId ?? cp._verifiedContext?.sessionId ?? '').trim()
            if (!sid) throw new Error('sessionId is required')
            const binding = await callHost('host.workspaces.getSessionBinding', { sessionId: sid })
            const cwd = binding?.allocation?.worktreePath || binding?.cwd
            if (!binding?.deviceId || !cwd) throw new Error('session has no bound workspace')
            return callHost('host.device.callVerb', {
              deviceId: binding.deviceId,
              projectId: binding.projectId ?? null,
              ...(binding.allocation?.id ? { allocationId: binding.allocation.id } : {}),
              params: {
                verb: 'git.pr.prepare',
                repoPath: cwd,
                baseRef: typeof payload.baseRef === 'string' && payload.baseRef.trim() ? payload.baseRef.trim() : 'main',
                ...(binding.allocation?.branchName ? { headBranch: binding.allocation.branchName } : {}),
              },
            })
          }
          throw Object.assign(new Error(`Unknown capability method: ${capId}.${capMethod}`), { rpcCode: -32601 })
        }
        case 'session.beforeOpen': {
          const p = msg.params && typeof msg.params === 'object' ? msg.params : {}
          const opts = p.options && typeof p.options === 'object' ? p.options : {}
          if (opts.useWorktree !== true || !HOST_BRIDGE) return {}
          const allocated = await callHost('host.workspaces.allocate', {
            deviceId: String(p.deviceId ?? ''),
            projectId: p.projectId ?? null,
            repoRoot: typeof p.cwd === 'string' ? p.cwd : undefined,
            ...(typeof opts.branchName === 'string' && opts.branchName.trim() ? { branchName: opts.branchName.trim() } : {}),
            ...(typeof opts.baseRef === 'string' && opts.baseRef.trim() ? { baseRef: opts.baseRef.trim() } : {}),
            ...(opts.forkDirty === true ? { forkDirty: true } : {}),
            meta: { requestedFrom: 'draft_session_options' },
          })
          const allocId = allocated?.allocation?.id
          return typeof allocId === 'string' && allocId ? { workspaceAllocationId: allocId } : {}
        }
        case 'migration.export':
          return await handleMigrationExport()
        case 'migration.import':
          return await handleMigrationImport(msg.params)
        case 'migration.fullResync':
          return await handleMigrationFullResync()
        default:
          throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 })
      }
    })
    .then((result) => writeJson({ jsonrpc: '2.0', id, result }))
    .catch((err) => {
      writeJson({
        jsonrpc: '2.0',
        id,
        error: {
          code: typeof err?.rpcCode === 'number' ? err.rpcCode : -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      })
    })
})
