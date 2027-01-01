/**
 * Kernel model / reasoning-effort selection for dispatched work (proposals, agent_send, session_open).
 *
 * The device is the only place that knows what an engine really offers (`node.agent.catalog`), so a requested model or effort is
 * checked against that live catalogue. Nothing is ever invented: an unknown value, an effort the model does not accept, or an agent
 * that published no model list is a validation error that names the real options, so the caller (the Super Agent or the UI) can retry.
 */
import { ProtocolError, type AgentCatalog } from '@anywhereai/protocol'
import type { Hub } from '../hub/hub.ts'

export interface ModelEffort { model?: string; effort?: string }

/** Compact, JSON-friendly catalogue for tool output: `[{id, name?, efforts:[ids], default_effort?}]`. */
export function catalogOptions(cat: AgentCatalog): { current_model: string | null; current_effort: string | null; can_switch: boolean; source: string; models: { id: string; name?: string; efforts: string[]; default_effort?: string }[] } {
  return {
    current_model: cat.model ?? null, current_effort: cat.effort ?? null, can_switch: cat.canSwitch, source: cat.source ?? 'static',
    models: cat.models.map((m) => ({ id: m.id, ...(m.name ? { name: m.name } : {}), efforts: (m.efforts ?? []).map((e) => e.id), ...(m.defaultEffort ? { default_effort: m.defaultEffort } : {}) })),
  }
}

/** Validate against an already fetched catalogue (pure; unit-testable). */
export function checkModelEffort(cat: AgentCatalog, model: string | undefined, effort: string | undefined): ModelEffort {
  if (model === undefined && effort === undefined) return {}
  if (cat.models.length === 0) {
    throw new ProtocolError('E_VALIDATION', 'this agent did not publish a model list, so model / effort cannot be chosen; omit them to use the agent default', { agent: cat.agentId })
  }
  const target = model !== undefined ? cat.models.find((m) => m.id === model) : (cat.model !== undefined ? cat.models.find((m) => m.id === cat.model) : undefined) ?? cat.models[0]
  if (model !== undefined && target === undefined) {
    throw new ProtocolError('E_VALIDATION', `unknown model "${model}" for this agent`, { models: cat.models.map((m) => m.id) })
  }
  if (effort !== undefined) {
    const allowed = (target?.efforts ?? []).map((e) => e.id)
    if (!allowed.includes(effort)) {
      throw new ProtocolError('E_VALIDATION', allowed.length === 0 ? `model "${target?.id ?? ''}" has no reasoning-effort control; omit effort` : `effort "${effort}" is not supported by model "${target?.id ?? ''}"`, { model: target?.id ?? null, efforts: allowed })
    }
  }
  return { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) }
}

/** Fetch the device catalogue (60 s cache in the hub) and validate. An offline device cannot be verified, so it fails with E_DEVICE_OFFLINE. */
export async function resolveModelEffort(hub: Hub, deviceId: string, agentId: string, model: string | undefined, effort: string | undefined): Promise<ModelEffort> {
  if (model === undefined && effort === undefined) return {}
  return checkModelEffort(await hub.agentCatalog(agentId, deviceId), model, effort)
}
