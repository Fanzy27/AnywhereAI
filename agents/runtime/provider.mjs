// Own configuration seam over official DSH provider plugins. Secrets remain env-only.
// The model list comes from the REAL provider catalogue (models.mjs): the runtime must be able to serve every model the
// user's own gateway/API advertises, including its reasoning-effort levels, not just the one id in the env.
import { fallbackCatalogue } from './models.mjs'

// DSH thinking levels a model may declare (pi-ai gate: off|minimal|low|medium|high|xhigh|max).
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

const dshModel = (m, modalityKey = 'input') => {
  const levels = (Array.isArray(m.efforts) ? m.efforts : []).map((e) => String(e.id ?? e)).filter((id) => THINKING_LEVELS.has(id))
  const modalities = Array.isArray(m.input) && m.input.length ? m.input : undefined
  return {
    id: String(m.id),
    name: String(m.name ?? m.id),
    ...(Number.isFinite(m.contextWindow) ? { contextWindow: m.contextWindow } : {}),
    ...(Number.isFinite(m.maxTokens) ? { maxTokens: m.maxTokens } : {}),
    ...(modalities ? { [modalityKey]: modalities } : {}),
    // pi-ai wants the wire value per DSH thinking level; the provider advertises level ids, which are exactly what it accepts.
    ...(levels.length ? { reasoningEfforts: Object.fromEntries(levels.map((id) => [id, id])) } : {}),
  }
}

/**
 * Build the DSH provider plugin config. `models` is the discovered catalogue (models.mjs); absent/empty falls back to the
 * configured single model, so an unreachable provider degrades honestly instead of inventing names.
 */
export function providerConfig(env=process.env, models) {
  const model=env.AA_MODEL_ID || env.AA_CHIEF_MODEL || 'deepseek-flash'
  const list=(Array.isArray(models)&&models.length?models:undefined) ?? fallbackCatalogue(env).models
  const isDeepSeek = !env.AA_MODEL_PROVIDER || env.AA_MODEL_PROVIDER === 'deepseek'
  // `@deepseek-ai/dsh-llm-deepseek` validates `inputModalities` (defaulting to ["text"] when omitted),
  // whereas `@deepseek-ai/dsh-llm-pi-ai` reads `input`.
  const catalogue=list.map((m) => dshModel(m, isDeepSeek ? 'inputModalities' : 'input'))
  const defaultModel=catalogue.some(m=>m.id===model)?model:catalogue[0].id
  const defaultEffort=(list.find(m=>String(m.id)===defaultModel)?.defaultEffort)
  if (isDeepSeek) {
    // The official DeepSeek plugin follows the official `/models` listing itself and carries the effort metadata from its
    // built-in model info; forcing an explicit model list would disable that. Only override when the catalogue is custom.
    const custom=(env.AA_MODEL_BASE_URL||env.DEEPSEEK_BASE_URL||'') && !/^https:\/\/api\.deepseek\.com/i.test(env.AA_MODEL_BASE_URL||env.DEEPSEEK_BASE_URL||'')
    return { provider:'deepseek-official',model:defaultModel,plugin:{id:'llm-deepseek',name:'@deepseek-ai/dsh-llm-deepseek-api-key',config:{apiKeyEnv:env.AA_MODEL_KEY_ENV||'DEEPSEEK_API_KEY',baseURL:env.AA_MODEL_BASE_URL||env.DEEPSEEK_BASE_URL,maxTokens:16384,...(custom?{models:catalogue}:{}),...(defaultEffort?{reasoningEffort:defaultEffort}:{})}} }
  }
  const api=env.AA_MODEL_PROTOCOL || 'openai-completions'
  if (!['anthropic-messages','openai-completions','openai-responses'].includes(api)) throw new Error('E_DSH_PROVIDER_PROTOCOL')
  const endpoint=new URL(env.AA_MODEL_BASE_URL)
  if (!['http:','https:'].includes(endpoint.protocol)||endpoint.username||endpoint.password) throw new Error('E_DSH_PROVIDER_ENDPOINT')
  return { provider:'anywhere-user',model:defaultModel,plugin:{id:'llm-pi-ai',name:'@deepseek-ai/dsh-llm-pi-ai',config:{providers:{'anywhere-user':{displayName:env.AA_MODEL_PROVIDER,api,baseURL:endpoint.toString(),apiKeyEnv:env.AA_MODEL_KEY_ENV||'AA_MODEL_API_KEY',models:catalogue,...(defaultEffort?{reasoning:defaultEffort}:{})}}}} }
}
