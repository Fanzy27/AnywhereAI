// Own configuration seam over official DSH provider plugins. Secrets remain env-only.
// The model list comes from the REAL provider catalogue (models.mjs): the runtime must be able to serve every model the
// user's own gateway/API advertises, including its reasoning-effort levels, not just the one id in the env.
import { fallbackCatalogue } from './models.mjs'

// DSH thinking levels a model may declare (pi-ai gate: off|minimal|low|medium|high|xhigh|max).
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
// `@deepseek-ai/dsh-llm-deepseek` validates `reasoningEffort` against these four levels only.
const DEEPSEEK_EFFORTS = new Set(['off', 'low', 'high', 'max'])
const OFFICIAL_DEEPSEEK_ANTHROPIC_URL = 'https://api.deepseek.com/anthropic'
const OFFICIAL_DEEPSEEK_PATHS = new Set(['', '/v1', '/anthropic', '/anthropic/v1'])
// Legacy model IDs outside DSH's built-in DeepSeek catalog (`deepseek-flash`, `deepseek-v4-pro`). Passing explicit
// `models` prevents `dsh-llm-deepseek` from refusing them if the official `/models` listing omits Anthropic metadata.
const LEGACY_UNLISTED_DEEPSEEK_MODELS = new Set(['deepseek-chat', 'deepseek-reasoner'])

/** True when `rawUrl` targets the official DeepSeek public API (`https://api.deepseek.com[/v1|/anthropic|/anthropic/v1]`). */
export function isOfficialDeepSeekUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return false
  try {
    const u = new URL(rawUrl.trim())
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return false
    if (u.hostname.toLowerCase() !== 'api.deepseek.com') return false
    if (u.port !== '' && u.port !== '443') return false
    const pathname = u.pathname.replace(/\/+$/, '').toLowerCase()
    return OFFICIAL_DEEPSEEK_PATHS.has(pathname)
  } catch {
    return false
  }
}

const dshModel = (m, isDeepSeek = false) => {
  const levels = (Array.isArray(m.efforts) ? m.efforts : []).map((e) => String(e.id ?? e)).filter((id) => THINKING_LEVELS.has(id))
  const modalities = Array.isArray(m.input) && m.input.length ? m.input : undefined
  return {
    id: String(m.id),
    name: String(m.name ?? m.id),
    ...(Number.isFinite(m.contextWindow) ? { contextWindow: m.contextWindow } : {}),
    ...(Number.isFinite(m.maxTokens) ? { maxTokens: m.maxTokens } : {}),
    ...(modalities ? { [isDeepSeek ? 'inputModalities' : 'input']: modalities } : {}),
    // pi-ai wants the wire value per DSH thinking level; dsh-llm-deepseek manages efforts itself.
    ...(!isDeepSeek && levels.length ? { reasoningEfforts: Object.fromEntries(levels.map((id) => [id, id])) } : {}),
  }
}

/**
 * Build the DSH provider plugin config. `models` is the discovered catalogue (models.mjs); absent/empty falls back to the
 * configured single model, so an unreachable provider degrades honestly instead of inventing names.
 */
export function providerConfig(env=process.env, models) {
  const model=env.AA_MODEL_ID || env.AA_CHIEF_MODEL || 'deepseek-flash'
  const list=(Array.isArray(models)&&models.length?models:undefined) ?? fallbackCatalogue(env).models
  const rawBaseUrl = env.AA_MODEL_BASE_URL || env.DEEPSEEK_BASE_URL || ''
  const officialDeepSeek = isOfficialDeepSeekUrl(rawBaseUrl)
  const isDeepSeek = !env.AA_MODEL_PROVIDER || env.AA_MODEL_PROVIDER === 'deepseek' || officialDeepSeek
  // `@deepseek-ai/dsh-llm-deepseek` validates `inputModalities` (defaulting to ["text"] when omitted),
  // whereas `@deepseek-ai/dsh-llm-pi-ai` reads `input`.
  const catalogue=list.map((m) => dshModel(m, isDeepSeek))
  const defaultModel=catalogue.some(m=>m.id===model)?model:catalogue[0].id
  const defaultEffort=(list.find(m=>String(m.id)===defaultModel)?.defaultEffort)
  if (isDeepSeek) {
    // The official DeepSeek plugin follows the official `/models` listing itself and carries the effort metadata from its
    // built-in model info; forcing an explicit model list would disable that. Only override when the catalogue is custom
    // or includes legacy model IDs (`deepseek-chat` / `deepseek-reasoner`).
    const custom = Boolean(rawBaseUrl) && !officialDeepSeek
    const needsExplicitModels = custom || catalogue.some((m) => LEGACY_UNLISTED_DEEPSEEK_MODELS.has(m.id))
    // `@deepseek-ai/dsh-llm-deepseek-api-key` speaks Anthropic Messages (`/v1/messages`), so official DeepSeek endpoints
    // (`/`, `/v1`, `/anthropic`, `/anthropic/v1`) normalize to `https://api.deepseek.com/anthropic`.
    const baseURL = officialDeepSeek ? OFFICIAL_DEEPSEEK_ANTHROPIC_URL : (rawBaseUrl || undefined)
    const deepseekEffort = DEEPSEEK_EFFORTS.has(defaultEffort) ? defaultEffort : undefined
    return {
      provider: 'deepseek-official',
      model: defaultModel,
      plugin: {
        id: 'llm-deepseek',
        name: '@deepseek-ai/dsh-llm-deepseek-api-key',
        config: {
          apiKeyEnv: env.AA_MODEL_KEY_ENV || 'DEEPSEEK_API_KEY',
          ...(baseURL ? { baseURL } : {}),
          ...(needsExplicitModels ? { maxTokens: 16384, models: catalogue } : {}),
          ...(deepseekEffort ? { reasoningEffort: deepseekEffort } : {}),
        },
      },
    }
  }
  const api=env.AA_MODEL_PROTOCOL || 'openai-completions'
  if (!['anthropic-messages','openai-completions','openai-responses'].includes(api)) throw new Error('E_DSH_PROVIDER_PROTOCOL')
  const endpoint=new URL(env.AA_MODEL_BASE_URL)
  if (!['http:','https:'].includes(endpoint.protocol)||endpoint.username||endpoint.password) throw new Error('E_DSH_PROVIDER_ENDPOINT')
  return { provider:'anywhere-user',model:defaultModel,plugin:{id:'llm-pi-ai',name:'@deepseek-ai/dsh-llm-pi-ai',config:{providers:{'anywhere-user':{displayName:env.AA_MODEL_PROVIDER,api,baseURL:endpoint.toString(),apiKeyEnv:env.AA_MODEL_KEY_ENV||'AA_MODEL_API_KEY',models:catalogue,...(defaultEffort?{reasoning:defaultEffort}:{})}}}} }
}

/**
 * Build DSH `cordis.patch.yml` entries for `web_search` / `web_fetch`.
 *
 * For official DeepSeek endpoints, override `ds-bot`'s `searchProvider: auto` back to DSH's native DeepSeek search
 * provider (`deepseek-official`, or `deepseek-search-api` when `AA_WEB_SEARCH_PROVIDER=deepseek-search-api`) and wire
 * `apiKeyEnv` to the active model key env (`AA_MODEL_API_KEY` or `DEEPSEEK_API_KEY`). Non-DeepSeek gateways return `[]`
 * so `ds-bot`'s protocol-probing `auto` search provider (with keyless Bing/DuckDuckGo fallback) remains untouched.
 */
export function webSearchPatchEntries(env = process.env) {
  const rawBaseUrl = env.AA_MODEL_BASE_URL || env.DEEPSEEK_BASE_URL || ''
  const officialDeepSeek = isOfficialDeepSeekUrl(rawBaseUrl)
  const defaultOfficialDeepSeek = (!env.AA_MODEL_PROVIDER || env.AA_MODEL_PROVIDER === 'deepseek') && !rawBaseUrl
  if (!officialDeepSeek && !defaultOfficialDeepSeek) return []

  const apiKeyEnv = env.AA_MODEL_KEY_ENV || 'DEEPSEEK_API_KEY'
  const rawChoice = typeof env.AA_WEB_SEARCH_PROVIDER === 'string' ? env.AA_WEB_SEARCH_PROVIDER.trim().toLowerCase() : ''
  if (rawChoice === 'auto') return []

  const useSearchApi = rawChoice === 'deepseek-search-api'
  return [
    {
      id: 'web',
      name: '@deepseek-ai/dsh-web',
      config: {
        searchProvider: useSearchApi ? 'deepseek-search-api' : 'deepseek-official',
        fetchProvider: useSearchApi ? 'deepseek-fetch-api' : 'http',
      },
    },
    {
      id: 'web-search-deepseek',
      name: '@deepseek-ai/dsh-web-search-deepseek',
      config: { apiKeyEnv },
    },
    {
      id: 'web-deepseek-api',
      name: '@deepseek-ai/dsh-web-deepseek-api',
      config: { apiKeyEnv },
    },
  ]
}
