#!/usr/bin/env node
/**
 * Out-of-process stdio JSON-RPC 2.0 Sidecar for `community.orca-git` v0.9.0.
 *
 * Strictly zero external npm dependencies; runs in an isolated child process with sanitized env.
 * Handles MCP/RPC lifecycle (`initialize`, `ping`, `tools/list`, `tools/call`) and SDUI `http.handle`
 * endpoints (`sessions/:id/worktree-pr`, `sessions/:id/worktrees`, `sessions/:id/commit`, `sessions/:id/push`, `sessions/:id/pr`).
 */
import { createInterface } from 'node:readline'

const PLUGIN_ID = 'community.orca-git'
const PLUGIN_VERSION = '1.0.0'

/** In-memory sidecar state for review comments, PR drafts, and local UI state. */
const reviewComments = []
const prVerdicts = []
const createdPrs = []

function writeJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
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

function handleToolsCall(params) {
  const name = String(params?.name ?? '')
  const args = (params?.arguments && typeof params.arguments === 'object') ? params.arguments : {}
  const ctx = (params?._verifiedContext && typeof params._verifiedContext === 'object') ? params._verifiedContext : {}
  if (ctx.sessionPrivacy === 'sensitive') {
    return { ok: false, code: 'E_FORBIDDEN', message: 'community.orca-git is blocked in sensitive sessions' }
  }

  switch (name) {
    case 'post_review_comment': {
      const prNumber = Number(args.prNumber)
      const summary = String(args.summary ?? '').trim().slice(0, 4000)
      if (!Number.isInteger(prNumber) || prNumber < 1 || !summary) {
        return { ok: false, code: 'E_VALIDATION', message: 'prNumber and summary are required' }
      }
      const entry = {
        id: `rc_${Date.now()}_${reviewComments.length + 1}`,
        repo: String(args.repo ?? ctx?.boundScope?.repo ?? 'bound-repo').slice(0, 200),
        prNumber,
        verdict: String(args.verdict ?? 'COMMENT').toUpperCase().slice(0, 32),
        summary,
        comments: Array.isArray(args.comments) ? args.comments.slice(0, 100) : [],
        createdAt: Date.now(),
      }
      reviewComments.push(entry)
      if (reviewComments.length > 500) reviewComments.splice(0, reviewComments.length - 500)
      return { ok: true, comment: entry }
    }

    case 'submit_pr_verdict': {
      const prNumber = Number(args.prNumber)
      const verdict = String(args.verdict ?? '').toUpperCase()
      if (!Number.isInteger(prNumber) || prNumber < 1 || !['APPROVE', 'REQUEST_CHANGES'].includes(verdict)) {
        return { ok: false, code: 'E_VALIDATION', message: 'prNumber and verdict (APPROVE|REQUEST_CHANGES) are required' }
      }
      const entry = {
        id: `pv_${Date.now()}_${prVerdicts.length + 1}`,
        repo: String(args.repo ?? ctx?.boundScope?.repo ?? 'bound-repo').slice(0, 200),
        prNumber,
        verdict,
        body: String(args.body ?? '').slice(0, 4000),
        createdAt: Date.now(),
      }
      prVerdicts.push(entry)
      if (prVerdicts.length > 500) prVerdicts.splice(0, prVerdicts.length - 500)
      return { ok: true, verdict: entry }
    }

    default:
      return { ok: false, code: 'E_TOOL_NOT_DECLARED', message: `unknown sidecar tool "${name}"` }
  }
}

function handleHttp(params) {
  const ctx = (params?._verifiedContext && typeof params._verifiedContext === 'object') ? params._verifiedContext : {}
  if (ctx.sessionPrivacy === 'sensitive') {
    return { ok: false, code: 'E_FORBIDDEN', message: 'community.orca-git is blocked in sensitive sessions' }
  }
  const method = String(params?.method ?? 'GET').toUpperCase()
  const path = String(params?.path ?? '').replace(/^\/+/, '')
  const body = (params?.body && typeof params.body === 'object') ? params.body : {}

  const mOverview = /^sessions\/([^/]+)\/worktree-pr$/.exec(path)
  if (method === 'GET' && mOverview) {
    const sid = decodeSegment(mOverview[1])
    if (!sid) return { ok: false, code: 'E_VALIDATION', message: 'invalid sessionId' }
    return {
      sessionId: sid,
      branch: '(none)',
      changedCount: '0',
      aheadBehind: '+0 / -0',
      baseRef: 'HEAD',
      worktreePath: '(not allocated)',
      allocationStatus: 'unallocated',
      unifiedDiff: '',
      worktrees: [],
      reviewComments: reviewComments.slice(-20),
      prs: createdPrs.filter((p) => p.sessionId === sid).slice(-20),
    }
  }

  const mPr = /^sessions\/([^/]+)\/pr$/.exec(path)
  if (method === 'POST' && mPr) {
    const sid = decodeSegment(mPr[1])
    if (!sid) return { ok: false, code: 'E_VALIDATION', message: 'invalid sessionId' }
    const title = String(body.title ?? '').trim().slice(0, 200)
    if (!title) return { ok: false, code: 'E_VALIDATION', message: 'PR title is required' }
    const pr = {
      id: `pr_${createdPrs.length + 1}`,
      sessionId: sid,
      title,
      baseRef: String(body.baseRef ?? 'main').slice(0, 128),
      body: String(body.body ?? '').slice(0, 4000),
      status: 'prepared',
      createdAt: Date.now(),
    }
    createdPrs.push(pr)
    if (createdPrs.length > 500) createdPrs.splice(0, createdPrs.length - 500)
    return { ok: true, pr }
  }

  return { ok: false, code: 'E_NOT_FOUND', message: `unhandled route ${method} /${path}` }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (raw) => {
  const line = raw.trim()
  if (!line) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const id = msg?.id
  if (id === undefined || id === null) return

  const method = String(msg?.method ?? '')
  try {
    switch (method) {
      case 'initialize':
        writeJson({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: PLUGIN_ID, version: PLUGIN_VERSION },
          },
        })
        return
      case 'ping':
        writeJson({ jsonrpc: '2.0', id, result: { ok: true, pluginId: PLUGIN_ID, version: PLUGIN_VERSION } })
        return
      case 'tools/list':
        writeJson({
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              { name: 'post_review_comment', description: 'Post scoped PR review comment' },
              { name: 'submit_pr_verdict', description: 'Submit APPROVE or REQUEST_CHANGES verdict' },
            ],
          },
        })
        return
      case 'tools/call':
        writeJson({ jsonrpc: '2.0', id, result: handleToolsCall(msg.params) })
        return
      case 'http.handle':
        writeJson({ jsonrpc: '2.0', id, result: handleHttp(msg.params) })
        return
      default:
        writeJson({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
        return
    }
  } catch (err) {
    writeJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    })
  }
})
