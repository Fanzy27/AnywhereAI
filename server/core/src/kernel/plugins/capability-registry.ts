/**
 * Microkernel Capability Registry with Kernel-Stamped `VerifiedCapabilityCallContext` (design-final.md §4.1).
 *
 * Security invariant:
 * - Cross-plugin calls NEVER read each other's tables or trust identity claims in payloads.
 * - Any spoofed `source`, `actor`, `callerActor`, `humanDecisionId`, or `_verifiedContext` fields
 *   inside `payload` are actively stripped before handler dispatch.
 * - Only the kernel's HITL pathway (`invokeAsHumanDecision`) can stamp `callerActor: 'kernel'`
 *   with a verified `humanDecisionId`. Plugin-scoped clients ALWAYS receive `callerActor: 'plugin:<id>'`
 *   with `humanDecisionId: undefined`.
 */
import { posix as posixPath } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import type {
  CapabilityDeclaration,
  CapabilityMethodHandler,
  PluginTrustTier,
  SafeScopedSinkPolicy,
  TaintLevel,
  VerifiedCapabilityCallContext,
  VerifiedSessionBoundScope,
} from './types.ts'

const TOP_LEVEL_SPOOFABLE_KEYS = new Set([
  'source',
  'actor',
])

const RECURSIVE_SPOOFABLE_KEYS = new Set([
  'callerActor',
  'caller_actor',
  'humanDecisionId',
  'human_decision_id',
  '_verifiedContext',
  'boundScope',
  'taintLevel',
  'taintDecision',
  '__proto__',
  'constructor',
  'prototype',
])

interface RegisteredCapability {
  pluginId: string
  declaration: CapabilityDeclaration
  handlers: Map<string, CapabilityMethodHandler>
}

export interface CapabilityClient {
  has(capabilityId: string, versionRange?: string): boolean
  invoke<TReq = unknown, TRes = unknown>(capabilityId: string, method: string, payload: TReq): Promise<TRes>
}

function parseSemver(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

export function satisfiesVersionRange(version: string, range?: string): boolean {
  if (!range || range === '*' || range === 'latest') return true
  const v = parseSemver(version)
  if (!v) return false
  const clean = range.trim()
  if (clean.startsWith('^')) {
    const r = parseSemver(clean.slice(1))
    if (!r) return false
    if (r[0] > 0) return v[0] === r[0] && (v[1] > r[1] || (v[1] === r[1] && v[2] >= r[2]))
    return v[0] === 0 && v[1] === r[1] && v[2] >= r[2]
  }
  if (clean.startsWith('>=')) {
    const r = parseSemver(clean.slice(2))
    if (!r) return false
    if (v[0] !== r[0]) return v[0] > r[0]
    if (v[1] !== r[1]) return v[1] > r[1]
    return v[2] >= r[2]
  }
  const exact = parseSemver(clean)
  if (!exact) return false
  return v[0] === exact[0] && v[1] === exact[1] && v[2] === exact[2]
}

/**
 * Strip spoofable identity/authority keys from incoming plugin/bot payloads so no caller can forge
 * `{ source: 'human' }` or `{ humanDecisionId: '...' }` across capability boundaries.
 * Top-level `source`/`actor` are stripped, and kernel identity keys (`callerActor`, `humanDecisionId`,
 * `_verifiedContext`, prototype keys) are stripped recursively across nested objects and arrays.
 */
export function sanitizeCapabilityPayload(payload: unknown): unknown {
  const seen = new WeakSet<object>()
  const walk = (value: unknown, depth: number): unknown => {
    if (value === null || typeof value !== 'object') return value
    if (depth > 16) {
      throw new ProtocolError('E_VALIDATION', 'capability payload exceeds maximum nesting depth (16)')
    }
    if (seen.has(value)) {
      throw new ProtocolError('E_VALIDATION', 'capability payload contains circular reference')
    }
    seen.add(value)
    if (Array.isArray(value)) {
      return value.map((item) => walk(item, depth + 1))
    }
    const clean: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (RECURSIVE_SPOOFABLE_KEYS.has(k)) continue
      if (depth === 0 && TOP_LEVEL_SPOOFABLE_KEYS.has(k)) continue
      clean[k] = walk(v, depth + 1)
    }
    return clean
  }
  return walk(payload, 0)
}

export function freezeVerifiedContext(ctx: VerifiedCapabilityCallContext): VerifiedCapabilityCallContext {
  const boundScope = ctx.boundScope ? Object.freeze({ ...ctx.boundScope }) : undefined
  const stamped: VerifiedCapabilityCallContext = {
    callerActor: ctx.callerActor,
    ...(ctx.humanDecisionId !== undefined ? { humanDecisionId: ctx.humanDecisionId } : {}),
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.sessionPrivacy !== undefined ? { sessionPrivacy: ctx.sessionPrivacy } : {}),
    ...(ctx.taintLevel !== undefined ? { taintLevel: ctx.taintLevel } : {}),
    ...(boundScope !== undefined ? { boundScope } : {}),
  }
  return Object.freeze(stamped)
}

export interface SafeScopedSinkEvaluation {
  allowed: boolean
  code?: 'E_APPROVAL_REQUIRED' | 'E_FORBIDDEN'
  decision:
    | 'allowed_untainted'
    | 'allowed_scoped_sink'
    | 'allowed_official_scoped_sink'
    | 'blocked_strict_confirm'
    | 'blocked_missing_taint_scope'
    | 'blocked_forbidden_flag'
    | 'blocked_disallowed_verdict'
    | 'blocked_unbound_worktree'
    | 'blocked_path_out_of_scope'
    | 'blocked_branch_out_of_scope'
    | 'blocked_external_url_sink'
    | 'blocked_unbound_pr'
    | 'blocked_repo_out_of_scope'
    | 'blocked_pr_out_of_scope'
    | 'blocked_unbound_project'
    | 'blocked_project_out_of_scope'
    | 'blocked_session_out_of_scope'
  boundary?: SafeScopedSinkPolicy['boundary']
  reason?: string
}

function normalizePosixBound(raw: string): string | null {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return null
  const slash = raw.replace(/\\/g, '/')
  if (slash.split('/').includes('..')) return null
  const norm = posixPath.normalize(slash)
  return norm === '/' ? '/' : norm.replace(/\/+$/, '')
}

function isWithinNormalizedPath(candidate: string, root: string): boolean {
  const c = normalizePosixBound(candidate)
  const r = normalizePosixBound(root)
  if (!c || !r) return false
  return c === r || c.startsWith(`${r}/`)
}

function containsExternalUrl(val: unknown, depth = 0): boolean {
  if (depth > 6 || val === null || val === undefined) return false
  if (typeof val === 'string') return /\bhttps?:\/\/|ssh:\/\/|git@|file:\/\//i.test(val)
  if (Array.isArray(val)) return val.some((x) => containsExternalUrl(x, depth + 1))
  if (typeof val === 'object') {
    return Object.values(val as Record<string, unknown>).some((x) => containsExternalUrl(x, depth + 1))
  }
  return false
}

/**
 * Kernel-enforced `taintPolicy: 'safe_scoped_sink'` evaluator (`0.2.0` Phase 2B, `design-final.md` §3.4 & §7.2).
 *
 * Guarantees:
 *  - Untainted calls pass immediately.
 *  - Under `external_untrusted` taint, `strict_confirm` `act` calls ALWAYS require human confirmation.
 *  - Under `external_untrusted` taint, `safe_scoped_sink` third-party `act` calls are ONLY allowed when
 *    every declared target/scope boundary matches the kernel-derived `boundScope` (active worktree,
 *    bound PR `(repo, prNumber)`, or bound project/session) with zero out-of-scope exfiltration or destructive flags.
 */
export function evaluateSafeScopedSinkPolicy(opts: {
  tier: 'none' | 'read' | 'act'
  taintLevel: TaintLevel
  taintPolicy: 'strict_confirm' | 'safe_scoped_sink'
  taintScope?: SafeScopedSinkPolicy | undefined
  trustTier?: PluginTrustTier | undefined
  args: Record<string, unknown>
  boundScope?: VerifiedSessionBoundScope | null | undefined
}): SafeScopedSinkEvaluation {
  if (opts.tier !== 'act' || opts.taintLevel !== 'external_untrusted') {
    return { allowed: true, decision: 'allowed_untainted' }
  }
  if (opts.taintPolicy !== 'safe_scoped_sink') {
    return {
      allowed: false,
      code: 'E_APPROVAL_REQUIRED',
      decision: 'blocked_strict_confirm',
      reason: 'act tool requires explicit human confirmation while session contains external_untrusted context',
    }
  }
  const scope = opts.taintScope
  if (!scope) {
    if (opts.trustTier === 'official') {
      return { allowed: true, decision: 'allowed_official_scoped_sink' }
    }
    return {
      allowed: false,
      code: 'E_APPROVAL_REQUIRED',
      decision: 'blocked_missing_taint_scope',
      reason: 'safe_scoped_sink requires a declared kernel-enforced taintScope boundary',
    }
  }

  // 1. Forbidden truthy flags (e.g. force, amend, deleteRemote)
  for (const flagKey of scope.forbidTrueArgKeys ?? []) {
    const val = opts.args[flagKey]
    const isTruthyFlag =
      val === true
      || val === 1
      || (typeof val === 'string' && !['', 'false', '0', 'no'].includes(val.trim().toLowerCase()))
      || (typeof val === 'number' && Number.isFinite(val) && val !== 0)
    if (isTruthyFlag) {
      return {
        allowed: false,
        code: 'E_APPROVAL_REQUIRED',
        decision: 'blocked_forbidden_flag',
        boundary: scope.boundary,
        reason: `flag "${flagKey}" is forbidden under safe_scoped_sink while session is tainted`,
      }
    }
  }

  // 2. Explicit verdict / action allowlist (e.g. COMMENT allowed, APPROVE / REQUEST_CHANGES / MERGE blocked!)
  if (scope.verdictArgKey && Array.isArray(scope.allowedVerdicts) && scope.allowedVerdicts.length > 0) {
    const rawVerdict = opts.args[scope.verdictArgKey]
    if (rawVerdict !== undefined && rawVerdict !== null && rawVerdict !== '') {
      if (typeof rawVerdict !== 'string') {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          decision: 'blocked_disallowed_verdict',
          boundary: scope.boundary,
          reason: `verdict argument "${scope.verdictArgKey}" must be a string`,
        }
      }
      const normalized = rawVerdict.trim().toUpperCase()
      const allowedSet = new Set(scope.allowedVerdicts.map((v) => v.trim().toUpperCase()))
      if (!allowedSet.has(normalized)) {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          decision: 'blocked_disallowed_verdict',
          boundary: scope.boundary,
          reason: `verdict "${normalized}" is outside safe_scoped_sink allowlist [${[...allowedSet].join(', ')}]`,
        }
      }
    }
  }

  const SINK_URL_KEYS = ['remoteUrl', 'url', 'endpoint', 'webhookUrl', 'remote', 'targetUrl', 'callbackUrl', 'href', 'pushUrl'] as const

  const bound = opts.boundScope
  switch (scope.boundary) {
    case 'bound_worktree': {
      if (!bound?.worktreePath) {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          decision: 'blocked_unbound_worktree',
          boundary: scope.boundary,
          reason: 'safe_scoped_sink(bound_worktree) requires an active kernel-bound worktree allocation',
        }
      }
      const boundWtNorm = normalizePosixBound(bound.worktreePath)
      if (!boundWtNorm) {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          decision: 'blocked_unbound_worktree',
          boundary: scope.boundary,
          reason: 'kernel-bound worktreePath is invalid',
        }
      }
      const exactRootKeys = new Set(['repoPath', 'worktreePath'])
      const pathKeys = [...new Set([...(scope.pathArgKeys ?? ['repoPath', 'worktreePath', 'path']), 'paths'])]
      for (const pk of pathKeys) {
        const val = opts.args[pk]
        if (val === undefined || val === null) continue
        if (pk === 'paths' && Array.isArray(val)) {
          for (const item of val) {
            if (typeof item !== 'string' || !item.trim() || /[\x00-\x1f\x7f]/.test(item)) {
              return {
                allowed: false,
                code: 'E_FORBIDDEN',
                decision: 'blocked_path_out_of_scope',
                boundary: scope.boundary,
                reason: `argument "paths" contains an invalid path entry`,
              }
            }
            const slash = item.replace(/\\/g, '/')
            if (slash.startsWith('/') || /^[A-Za-z]:/.test(slash) || slash.startsWith('-') || slash.split('/').includes('..')) {
              return {
                allowed: false,
                code: 'E_FORBIDDEN',
                decision: 'blocked_path_out_of_scope',
                boundary: scope.boundary,
                reason: `argument "paths" entry "${item}" escapes kernel-bound worktree "${bound.worktreePath}"`,
              }
            }
          }
          continue
        }
        if (typeof val !== 'string') {
          return {
            allowed: false,
            code: 'E_FORBIDDEN',
            decision: 'blocked_path_out_of_scope',
            boundary: scope.boundary,
            reason: `argument "${pk}" must be a path string`,
          }
        }
        if (!val.trim()) continue
        const normVal = normalizePosixBound(val)
        // For repository/worktree root keys, require EXACT match with bound worktree root to block
        // symlink subdirectories (e.g. `<worktree>/evil-link -> /other-repo`) escaping to another repo!
        const ok = exactRootKeys.has(pk)
          ? normVal === boundWtNorm
          : isWithinNormalizedPath(val, bound.worktreePath)
        if (!ok) {
          return {
            allowed: false,
            code: 'E_FORBIDDEN',
            decision: 'blocked_path_out_of_scope',
            boundary: scope.boundary,
            reason: `argument "${pk}" escapes kernel-bound worktree "${bound.worktreePath}"`,
          }
        }
      }
      const branchKeys = scope.branchArgKeys ?? ['branchName', 'branch', 'headBranch']
      for (const bk of branchKeys) {
        const val = opts.args[bk]
        if (val === undefined || val === null) continue
        if (typeof val !== 'string') {
          return {
            allowed: false,
            code: 'E_FORBIDDEN',
            decision: 'blocked_branch_out_of_scope',
            boundary: scope.boundary,
            reason: `argument "${bk}" must be a branch name string`,
          }
        }
        if (val.trim()) {
          if (!bound.branchName || val.trim() !== bound.branchName) {
            return {
              allowed: false,
              code: 'E_FORBIDDEN',
              decision: 'blocked_branch_out_of_scope',
              boundary: scope.boundary,
              reason: `argument "${bk}" ("${val}") does not match kernel-bound branch "${bound.branchName ?? ''}"`,
            }
          }
        }
      }
      // Prevent tainted calls from redirecting sink to arbitrary remote URLs
      for (const urlKey of SINK_URL_KEYS) {
        if (opts.args[urlKey] !== undefined && containsExternalUrl(opts.args[urlKey])) {
          return {
            allowed: false,
            code: 'E_APPROVAL_REQUIRED',
            decision: 'blocked_external_url_sink',
            boundary: scope.boundary,
            reason: `external URL argument "${urlKey}" is blocked under tainted bound_worktree sink`,
          }
        }
      }
      return { allowed: true, decision: 'allowed_scoped_sink', boundary: scope.boundary }
    }

    case 'bound_pr': {
      if (!bound?.repo || bound.prNumber === undefined) {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          decision: 'blocked_unbound_pr',
          boundary: scope.boundary,
          reason: 'safe_scoped_sink(bound_pr) requires a kernel-bound triggering (repo, prNumber) context',
        }
      }
      const repoKeys = scope.repoArgKeys ?? ['repo', 'repository']
      for (const rk of repoKeys) {
        const val = opts.args[rk]
        if (val === undefined || val === null) continue
        if (typeof val !== 'string') {
          return {
            allowed: false,
            code: 'E_FORBIDDEN',
            decision: 'blocked_repo_out_of_scope',
            boundary: scope.boundary,
            reason: `argument "${rk}" must be a repository string`,
          }
        }
        if (val.trim()) {
          if (val.trim().toLowerCase() !== bound.repo.trim().toLowerCase()) {
            return {
              allowed: false,
              code: 'E_FORBIDDEN',
              decision: 'blocked_repo_out_of_scope',
              boundary: scope.boundary,
              reason: `argument "${rk}" ("${val}") does not match kernel-bound repo "${bound.repo}"`,
            }
          }
        }
      }
      const prKeys = scope.prNumberArgKeys ?? ['prNumber', 'pr_number', 'pullNumber']
      let matchedPr = false
      for (const pk of prKeys) {
        const val = opts.args[pk]
        if (val !== undefined && val !== null) {
          let num: number | null = null
          if (typeof val === 'number' && Number.isInteger(val)) {
            num = val
          } else if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
            num = Number(val.trim())
          }
          if (num === null || num !== bound.prNumber) {
            return {
              allowed: false,
              code: 'E_FORBIDDEN',
              decision: 'blocked_pr_out_of_scope',
              boundary: scope.boundary,
              reason: `argument "${pk}" (${String(val)}) does not match kernel-bound PR #${bound.prNumber}`,
            }
          }
          matchedPr = true
        }
      }
      if (!matchedPr) {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          decision: 'blocked_pr_out_of_scope',
          boundary: scope.boundary,
          reason: 'safe_scoped_sink(bound_pr) requires an explicit prNumber matching the bound PR',
        }
      }
      for (const urlKey of SINK_URL_KEYS) {
        if (opts.args[urlKey] !== undefined && containsExternalUrl(opts.args[urlKey])) {
          return {
            allowed: false,
            code: 'E_APPROVAL_REQUIRED',
            decision: 'blocked_external_url_sink',
            boundary: scope.boundary,
            reason: `external URL argument "${urlKey}" is blocked under tainted bound_pr sink`,
          }
        }
      }
      return { allowed: true, decision: 'allowed_scoped_sink', boundary: scope.boundary }
    }

    case 'project_scope': {
      if (!bound?.projectId) {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          decision: 'blocked_unbound_project',
          boundary: scope.boundary,
          reason: 'safe_scoped_sink(project_scope) requires a kernel-bound projectId',
        }
      }
      if (opts.args['projectId'] !== undefined && opts.args['projectId'] !== null) {
        if (typeof opts.args['projectId'] !== 'string' || opts.args['projectId'] !== bound.projectId) {
          return {
            allowed: false,
            code: 'E_FORBIDDEN',
            decision: 'blocked_project_out_of_scope',
            boundary: scope.boundary,
            reason: `projectId "${String(opts.args['projectId'])}" does not match bound project "${bound.projectId}"`,
          }
        }
      }
      const rootBound = bound.worktreePath ?? bound.repoRoot
      if (rootBound) {
        for (const pk of scope.pathArgKeys ?? ['repoPath', 'path']) {
          const val = opts.args[pk]
          if (val === undefined || val === null) continue
          if (typeof val !== 'string' || (val.trim() && !isWithinNormalizedPath(val, rootBound))) {
            return {
              allowed: false,
              code: 'E_FORBIDDEN',
              decision: 'blocked_path_out_of_scope',
              boundary: scope.boundary,
              reason: `argument "${pk}" escapes bound project directory`,
            }
          }
        }
      }
      if (containsExternalUrl(opts.args)) {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          decision: 'blocked_external_url_sink',
          boundary: scope.boundary,
          reason: 'external URLs are blocked under tainted project_scope sink',
        }
      }
      return { allowed: true, decision: 'allowed_scoped_sink', boundary: scope.boundary }
    }

    case 'session_scope': {
      if (!bound?.sessionId) {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          decision: 'blocked_session_out_of_scope',
          boundary: scope.boundary,
          reason: 'safe_scoped_sink(session_scope) requires a kernel-bound sessionId',
        }
      }
      if (opts.args['sessionId'] !== undefined && opts.args['sessionId'] !== null) {
        if (typeof opts.args['sessionId'] !== 'string' || opts.args['sessionId'] !== bound.sessionId) {
          return {
            allowed: false,
            code: 'E_FORBIDDEN',
            decision: 'blocked_session_out_of_scope',
            boundary: scope.boundary,
            reason: `sessionId "${String(opts.args['sessionId'])}" does not match bound session "${bound.sessionId}"`,
          }
        }
      }
      if (containsExternalUrl(opts.args)) {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          decision: 'blocked_external_url_sink',
          boundary: scope.boundary,
          reason: 'external URLs are blocked under tainted session_scope sink',
        }
      }
      return { allowed: true, decision: 'allowed_scoped_sink', boundary: scope.boundary }
    }
  }
}

export class CapabilityRegistry {
  private readonly providers = new Map<string, RegisteredCapability[]>()
  private readonly isPluginEnabled: (pluginId: string) => boolean
  private readonly isPluginOfficial: ((pluginId: string) => boolean) | undefined
  private readonly hasConsumePermission: ((callerPluginId: string, capabilityId: string) => boolean) | undefined

  constructor(opts: {
    isPluginEnabled: (pluginId: string) => boolean
    isPluginOfficial?: (pluginId: string) => boolean
    hasConsumePermission?: (callerPluginId: string, capabilityId: string) => boolean
  }) {
    this.isPluginEnabled = opts.isPluginEnabled
    this.isPluginOfficial = opts.isPluginOfficial
    this.hasConsumePermission = opts.hasConsumePermission
  }

  register(
    pluginId: string,
    declaration: CapabilityDeclaration,
    handlers: Record<string, CapabilityMethodHandler> = {},
  ): void {
    const list = this.providers.get(declaration.id) ?? []
    const filtered = list.filter((p) => p.pluginId !== pluginId)
    filtered.push({
      pluginId,
      declaration,
      handlers: new Map(Object.entries(handlers)),
    })
    this.providers.set(declaration.id, filtered)
  }

  unregisterPlugin(pluginId: string): void {
    for (const [capId, list] of this.providers.entries()) {
      const next = list.filter((p) => p.pluginId !== pluginId)
      if (next.length === 0) this.providers.delete(capId)
      else this.providers.set(capId, next)
    }
  }

  private resolveActiveProvider(capabilityId: string, versionRange?: string): RegisteredCapability | undefined {
    const list = this.providers.get(capabilityId)
    if (!list || list.length === 0) return undefined
    for (const item of list) {
      if (!this.isPluginEnabled(item.pluginId)) continue
      if (!satisfiesVersionRange(item.declaration.version, versionRange)) continue
      return item
    }
    return undefined
  }

  has(capabilityId: string, versionRange?: string): boolean {
    return this.resolveActiveProvider(capabilityId, versionRange) !== undefined
  }

  listActive(): Array<{ capabilityId: string; version: string; pluginId: string; methods: string[] }> {
    const out: Array<{ capabilityId: string; version: string; pluginId: string; methods: string[] }> = []
    for (const list of this.providers.values()) {
      for (const item of list) {
        if (!this.isPluginEnabled(item.pluginId)) continue
        out.push({
          capabilityId: item.declaration.id,
          version: item.declaration.version,
          pluginId: item.pluginId,
          methods: [...item.declaration.methods],
        })
      }
    }
    return out
  }

  /**
   * Low-level kernel invoke. Callers outside the kernel must use `forPlugin(...)` or `forBot(...)`
   * so `callerActor` and `humanDecisionId` can never be forged.
   */
  async invoke<TReq = unknown, TRes = unknown>(
    capabilityId: string,
    method: string,
    payload: TReq,
    verifiedCtx: VerifiedCapabilityCallContext,
  ): Promise<TRes> {
    const allProviders = this.providers.get(capabilityId)
    if (!allProviders || allProviders.length === 0) {
      throw new ProtocolError('E_NOT_FOUND', `capability "${capabilityId}" is not registered`, { capabilityId, method })
    }
    const active = this.resolveActiveProvider(capabilityId)
    if (!active) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `capability "${capabilityId}" provider is disabled or uninstalled`, {
        capabilityId,
        method,
        providerPluginIds: allProviders.map((p) => p.pluginId),
      })
    }
    if (verifiedCtx.sessionPrivacy === 'sensitive' && !(this.isPluginOfficial?.(active.pluginId) ?? false)) {
      throw new ProtocolError(
        'E_FORBIDDEN',
        `capability "${capabilityId}" provided by non-official plugin "${active.pluginId}" is blocked in sensitive sessions`,
        {
          capabilityId,
          method,
          pluginId: active.pluginId,
          sessionPrivacy: 'sensitive',
          reason: 'sensitive_session_privacy_gate',
        },
      )
    }
    const declaredMethods = active.declaration.methods
    if (Array.isArray(declaredMethods) && declaredMethods.length > 0 && !declaredMethods.includes(method)) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', `capability "${capabilityId}" does not declare method "${method}"`, {
        capabilityId,
        method,
        pluginId: active.pluginId,
      })
    }
    const handler = active.handlers.get(method)
    if (!handler) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', `capability "${capabilityId}" does not implement method "${method}"`, {
        capabilityId,
        method,
        pluginId: active.pluginId,
      })
    }
    const safePayload = sanitizeCapabilityPayload(payload)
    const stampedCtx = freezeVerifiedContext(verifiedCtx)
    return (await handler(safePayload, stampedCtx)) as TRes
  }

  /** Create a kernel-stamped CapabilityClient bound to a plugin (can NEVER stamp `kernel` or `humanDecisionId`). */
  forPlugin(
    pluginId: string,
    sessionCtx?: { sessionId?: string; sessionPrivacy?: 'normal' | 'private' | 'sensitive' },
  ): CapabilityClient {
    return {
      has: (capabilityId, versionRange) => this.has(capabilityId, versionRange),
      invoke: (capabilityId, method, payload) => {
        if (this.hasConsumePermission && !this.hasConsumePermission(pluginId, capabilityId)) {
          return Promise.reject(
            new ProtocolError(
              'E_FORBIDDEN',
              `plugin "${pluginId}" lacks permission to consume capability "${capabilityId}"`,
              { pluginId, capabilityId, method, requiredPermission: `capability:consume:${capabilityId}` },
            ),
          )
        }
        return this.invoke(capabilityId, method, payload, {
          callerActor: `plugin:${pluginId}`,
          ...(sessionCtx?.sessionId ? { sessionId: sessionCtx.sessionId } : {}),
          ...(sessionCtx?.sessionPrivacy ? { sessionPrivacy: sessionCtx.sessionPrivacy } : {}),
        })
      },
    }
  }

  /** Create a kernel-stamped CapabilityClient bound to a Bot (can NEVER stamp `humanDecisionId`). */
  forBot(
    botId: string,
    sessionCtx?: { sessionId?: string; sessionPrivacy?: 'normal' | 'private' | 'sensitive' },
  ): CapabilityClient {
    return {
      has: (capabilityId, versionRange) => this.has(capabilityId, versionRange),
      invoke: (capabilityId, method, payload) =>
        this.invoke(capabilityId, method, payload, {
          callerActor: `bot:${botId}`,
          ...(sessionCtx?.sessionId ? { sessionId: sessionCtx.sessionId } : {}),
          ...(sessionCtx?.sessionPrivacy ? { sessionPrivacy: sessionCtx.sessionPrivacy } : {}),
        }),
    }
  }

  /** Kernel HITL pathway ONLY: stamp a verified `humanDecisionId` (e.g. from human acceptance approval). */
  async invokeAsHumanDecision<TReq = unknown, TRes = unknown>(
    capabilityId: string,
    method: string,
    payload: TReq,
    opts: { humanDecisionId: string; sessionId?: string; sessionPrivacy?: 'normal' | 'private' | 'sensitive' },
  ): Promise<TRes> {
    if (!opts.humanDecisionId || !opts.humanDecisionId.trim()) {
      throw new ProtocolError('E_VALIDATION', 'humanDecisionId is required for kernel human-decision capability invocation')
    }
    return this.invoke<TReq, TRes>(capabilityId, method, payload, {
      callerActor: 'kernel',
      humanDecisionId: opts.humanDecisionId.trim(),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.sessionPrivacy ? { sessionPrivacy: opts.sessionPrivacy } : {}),
    })
  }
}
