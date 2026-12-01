/**
 * Agent model/effort catalogue (2026-11-22, bugfix round). Own work.
 *
 * The device is the only place that knows which models and reasoning efforts an engine really offers, so the hub pulls a
 * per-agent catalogue instead of hard-coding one in the web app. `source:'runtime'` = read from the engine at run time;
 * `source:'static'` = the adapter's declared fallback (never presented as a live capability).
 *
 * `node.agent.catalog` (hub → device) returns this shape; `node.session.open` / `node.session.configure` accept
 * `model` / `effort` to apply it. Effort is optional per model: an empty/absent list means the engine has no effort knob.
 */
import { z } from 'zod'
import { looseObject, Id, ShortText } from './common.ts'

export const EffortDeclSchema = looseObject({ id: ShortText, name: ShortText.optional() })
export type EffortDecl = z.infer<typeof EffortDeclSchema>

export const ModelDeclSchema = looseObject({
  id: ShortText,
  name: ShortText.optional(),
  /** Provider-advertised context window in tokens, when known. */
  contextWindow: z.number().int().min(1).optional(),
  /** Reasoning levels this model accepts; absent/empty = no effort control. */
  efforts: z.array(EffortDeclSchema).max(24).optional(),
  /** Level chosen when the caller does not pass one. */
  defaultEffort: ShortText.optional(),
})
export type ModelDecl = z.infer<typeof ModelDeclSchema>

export const AgentCatalogSchema = looseObject({
  agentId: Id,
  /** Real models on the device. Empty = the adapter could not read any (the UI degrades, it never invents options). */
  models: z.array(ModelDeclSchema).max(64),
  /** Current model/effort as reported by the runtime (facts, not the user's last UI click). */
  model: ShortText.optional(),
  effort: ShortText.optional(),
  /** false = a change only applies to the next session (the running turn keeps its model). */
  canSwitch: z.boolean(),
  /** runtime = engine truth; static = adapter fallback list. */
  source: z.enum(['runtime', 'static']).optional(),
})
export type AgentCatalog = z.infer<typeof AgentCatalogSchema>
