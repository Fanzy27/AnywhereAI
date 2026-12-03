import type { Agent } from '../../data/types'
import type { AgentCatalog } from '../../lib/api/catalog'

type CatalogModel = AgentCatalog['models'][number]
type CatalogEffort = NonNullable<CatalogModel['efforts']>[number]

export type InheritedModelSource =
  | 'override'
  | 'preference'
  | 'agent_default'
  | 'loading'
  | 'offline'
  | 'native_fallback'

export interface ResolvedProjectModelDisplay {
  source: InheritedModelSource
  /** Concrete model label currently taking effect (empty if unknown). */
  modelLabel: string
  /** Concrete reasoning effort label currently taking effect (empty if unknown). */
  effortLabel: string
  /** Combined display string (e.g. "Claude 4.5 Sonnet · Medium"), or empty when unknown. */
  summary: string
  /** Whether the user explicitly configured a project-level model or effort override. */
  isOverride: boolean
  /** Baseline inherited model label (ignoring project override), for "Follow default (X)" labels. */
  inheritedModelLabel: string
  /** Baseline inherited effort label (ignoring project override), for "Follow default (X)" labels. */
  inheritedEffortLabel: string
  /** Active model id used to look up available reasoning efforts. */
  effectiveModelId: string | undefined
}

function catalogModelOf(catalog: AgentCatalog | undefined, id: string | undefined): CatalogModel | undefined {
  if (!catalog || !catalog.models.length) return undefined
  return catalog.models.find((m) => m.id === (id ?? catalog.model)) ?? catalog.models[0]
}

function catalogEffortsOf(catalog: AgentCatalog | undefined, modelId: string | undefined): CatalogEffort[] {
  return catalogModelOf(catalog, modelId)?.efforts ?? []
}

function modelLabelOf(catalog: AgentCatalog | undefined, id: string | undefined): string {
  if (!id) return ''
  return catalog?.models.find((m) => m.id === id)?.name ?? id
}

function effortLabelOf(catalog: AgentCatalog | undefined, modelId: string | undefined, effortId: string | undefined): string {
  if (!effortId) return ''
  const match = catalogEffortsOf(catalog, modelId).find((e) => e.id === effortId)
  return match?.name ?? effortId
}

/**
 * Resolves the effective model & reasoning effort for a project's default execution agent.
 * Mirrors hub.ts & agentConfig.ts precedence without any platform-hardcoded model names:
 *   1. Explicit project override (`overrideModel` / `overrideEffort`, synced to `config.md`)
 *   2. User's persisted preference for this (device, agent) (`agent.preferences`)
 *   3. Live default published by the device's agent catalog (`catalog.model` / `defaultEffort`)
 */
export function resolveProjectModelDisplay(input: {
  agent?: Pick<Agent, 'name' | 'preferences'>
  catalog?: AgentCatalog
  loading?: boolean
  deviceOnline?: boolean
  overrideModel?: string
  overrideEffort?: string
}): ResolvedProjectModelDisplay {
  const { agent, catalog, loading = false, deviceOnline = true } = input
  const overrideModel = input.overrideModel?.trim() || ''
  const overrideEffort = input.overrideEffort?.trim() || ''

  const prefModel = agent?.preferences?.model?.trim() || ''
  const prefEffort = agent?.preferences?.effort?.trim() || ''
  const catalogDefaultModel = catalog?.model?.trim() || ''

  const hasPref = Boolean(prefModel || prefEffort)
  const inheritedModelId = prefModel || catalogDefaultModel || undefined
  const inheritedCatalogEntry = catalogModelOf(catalog, inheritedModelId)
  const inheritedEffortId = prefEffort || inheritedCatalogEntry?.defaultEffort?.trim() || undefined

  const inheritedModelLabel = modelLabelOf(catalog, inheritedModelId)
  const inheritedEffortLabel = effortLabelOf(catalog, inheritedModelId, inheritedEffortId)

  const isOverride = Boolean(overrideModel || overrideEffort)
  if (isOverride) {
    const effectiveModelId = overrideModel || inheritedModelId
    const modelChangedFromPref = Boolean(overrideModel && prefModel && overrideModel !== prefModel)
    const effectiveEffortId = overrideEffort
      || (!modelChangedFromPref && !overrideModel ? prefEffort : '')
      || catalogModelOf(catalog, effectiveModelId)?.defaultEffort?.trim()
      || undefined
    const modelLabel = modelLabelOf(catalog, effectiveModelId)
    const effortLabel = effortLabelOf(catalog, effectiveModelId, effectiveEffortId)
    return {
      source: 'override',
      modelLabel,
      effortLabel,
      summary: [modelLabel, effortLabel].filter(Boolean).join(' · '),
      isOverride: true,
      inheritedModelLabel,
      inheritedEffortLabel,
      effectiveModelId,
    }
  }

  if (hasPref) {
    return {
      source: 'preference',
      modelLabel: inheritedModelLabel,
      effortLabel: inheritedEffortLabel,
      summary: [inheritedModelLabel, inheritedEffortLabel].filter(Boolean).join(' · '),
      isOverride: false,
      inheritedModelLabel,
      inheritedEffortLabel,
      effectiveModelId: inheritedModelId,
    }
  }

  if (catalogDefaultModel) {
    return {
      source: 'agent_default',
      modelLabel: inheritedModelLabel,
      effortLabel: inheritedEffortLabel,
      summary: [inheritedModelLabel, inheritedEffortLabel].filter(Boolean).join(' · '),
      isOverride: false,
      inheritedModelLabel,
      inheritedEffortLabel,
      effectiveModelId: inheritedModelId,
    }
  }

  if (!deviceOnline) {
    return {
      source: 'offline',
      modelLabel: '',
      effortLabel: '',
      summary: '',
      isOverride: false,
      inheritedModelLabel: '',
      inheritedEffortLabel: '',
      effectiveModelId: undefined,
    }
  }

  if (loading) {
    return {
      source: 'loading',
      modelLabel: '',
      effortLabel: '',
      summary: '',
      isOverride: false,
      inheritedModelLabel: '',
      inheritedEffortLabel: '',
      effectiveModelId: undefined,
    }
  }

  return {
    source: 'native_fallback',
    modelLabel: '',
    effortLabel: '',
    summary: '',
    isOverride: false,
    inheritedModelLabel: '',
    inheritedEffortLabel: '',
    effectiveModelId: undefined,
  }
}
