/**
 * API client and shared reactive cache for built-in background bot custom prompt rules (`monitor` / `reporter`).
 * Own work. Ensures edits in Settings > Agents, Settings > Daily, and Sources > MonitorCard stay in sync.
 */
import { useCallback, useEffect, useState } from 'react'
import { hubClient } from './index'
import { getHub, hubKey, useHub } from './hub'

export type BuiltinBotKey = 'monitor' | 'reporter'
export const MAX_BUILTIN_BOT_RULE_CHARS = 8_000

export interface BuiltinBotRule {
  botKey: BuiltinBotKey
  enabled: boolean
  prompt: string
  updatedAt: number | null
  updatedBy: string | null
}

export type BuiltinBotRulesMap = Record<BuiltinBotKey, BuiltinBotRule>

export function defaultBuiltinBotRule(botKey: BuiltinBotKey): BuiltinBotRule {
  return { botKey, enabled: true, prompt: '', updatedAt: null, updatedBy: null }
}

export function defaultBuiltinBotRulesMap(): BuiltinBotRulesMap {
  return {
    monitor: defaultBuiltinBotRule('monitor'),
    reporter: defaultBuiltinBotRule('reporter'),
  }
}

export function isBuiltinBotRuleActive(rule: BuiltinBotRule | null | undefined): boolean {
  return Boolean(rule && rule.enabled && rule.prompt.trim().length > 0)
}

interface CacheState {
  hubId: string
  rules: BuiltinBotRulesMap | null
  loading: boolean
  error: string | null
}

let cache: CacheState = { hubId: '', rules: null, loading: false, error: null }
let inflight: Promise<BuiltinBotRulesMap> | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const fn of listeners) fn()
}

export async function fetchBuiltinBotRules(): Promise<BuiltinBotRulesMap> {
  const res = await hubClient.get<{ rules: BuiltinBotRulesMap }>('/api/v1/builtin-bots/rules')
  const map: BuiltinBotRulesMap = {
    monitor: res.rules?.monitor ?? defaultBuiltinBotRule('monitor'),
    reporter: res.rules?.reporter ?? defaultBuiltinBotRule('reporter'),
  }
  const hub = getHub()
  cache = { hubId: hub ? hubKey(hub) : '', rules: map, loading: false, error: null }
  emit()
  return map
}

export async function saveBuiltinBotRule(
  botKey: BuiltinBotKey,
  patch: { prompt?: string; enabled?: boolean },
): Promise<BuiltinBotRule> {
  const res = await hubClient.put<{ rule: BuiltinBotRule }>(`/api/v1/builtin-bots/${botKey}/rules`, { body: patch })
  const hub = getHub()
  const nextHubId = hub ? hubKey(hub) : ''
  const prev = cache.hubId === nextHubId && cache.rules ? cache.rules : defaultBuiltinBotRulesMap()
  cache = {
    hubId: nextHubId,
    rules: { ...prev, [botKey]: res.rule },
    loading: false,
    error: null,
  }
  emit()
  return res.rule
}

export function useBuiltinBotRules(enabled = true) {
  const hub = useHub()
  const activeHubId = enabled && hub ? hubKey(hub) : ''
  const [, setTick] = useState(0)

  useEffect(() => {
    const on = () => setTick((n) => n + 1)
    listeners.add(on)
    return () => { listeners.delete(on) }
  }, [])

  const refresh = useCallback(async () => {
    if (!activeHubId) return
    if (inflight && cache.hubId === activeHubId) {
      await inflight.catch(() => undefined)
      return
    }
    cache = {
      hubId: activeHubId,
      rules: cache.hubId === activeHubId ? cache.rules : null,
      loading: true,
      error: null,
    }
    emit()
    const run = fetchBuiltinBotRules()
      .catch((err: unknown) => {
        if (cache.hubId === activeHubId) {
          cache = {
            ...cache,
            loading: false,
            error: err instanceof Error ? err.message : 'failed',
          }
          emit()
        }
        throw err
      })
      .finally(() => {
        if (inflight === run) inflight = null
      })
    inflight = run
    await run.catch(() => undefined)
  }, [activeHubId])

  useEffect(() => {
    if (!activeHubId) return
    if (cache.hubId === activeHubId && cache.rules !== null) return
    void refresh()
  }, [activeHubId, refresh])

  const matched = activeHubId !== '' && cache.hubId === activeHubId
  return {
    rules: matched ? cache.rules : null,
    loading: matched ? cache.loading : false,
    error: matched ? cache.error : null,
    refresh,
    save: saveBuiltinBotRule,
  }
}
