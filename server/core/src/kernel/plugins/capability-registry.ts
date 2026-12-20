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
import { ProtocolError } from '@anywhereai/protocol'
import type { CapabilityDeclaration, CapabilityMethodHandler, VerifiedCapabilityCallContext } from './types.ts'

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
    if (depth > 16 || seen.has(value)) return value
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
  const stamped: VerifiedCapabilityCallContext = {
    callerActor: ctx.callerActor,
    ...(ctx.humanDecisionId !== undefined ? { humanDecisionId: ctx.humanDecisionId } : {}),
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.sessionPrivacy !== undefined ? { sessionPrivacy: ctx.sessionPrivacy } : {}),
  }
  return Object.freeze(stamped)
}

export class CapabilityRegistry {
  private readonly providers = new Map<string, RegisteredCapability[]>()
  private readonly isPluginEnabled: (pluginId: string) => boolean

  constructor(opts: { isPluginEnabled: (pluginId: string) => boolean }) {
    this.isPluginEnabled = opts.isPluginEnabled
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
      invoke: (capabilityId, method, payload) =>
        this.invoke(capabilityId, method, payload, {
          callerActor: `plugin:${pluginId}`,
          ...(sessionCtx?.sessionId ? { sessionId: sessionCtx.sessionId } : {}),
          ...(sessionCtx?.sessionPrivacy ? { sessionPrivacy: sessionCtx.sessionPrivacy } : {}),
        }),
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
