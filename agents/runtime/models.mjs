// Real provider model catalogue for the DSH/Super-Agent runtime. Own work (2026-11-22 model-selection round).
//
// The user's DSH agents and the Super Agent run on the same provider their CLI/gateway is configured with. Instead of
// hard-coding one model, ask that provider what it serves (`GET <base>/models`, OpenAI-compatible) and map it onto DSH's
// model metadata: id, display name, context window, output cap, input modalities and — when the provider advertises it —
// the reasoning-effort levels with their default. Failure degrades to the configured single model, never to an invented list.
//
// `AA_MODEL_BASE_URL` may point at an OpenAI-compatible root, at `/v1` or at a protocol sub-path such as `/anthropic`;
// candidates are tried in order and the first JSON answer wins. Cached for 5 minutes per endpoint.

const CACHE_TTL_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 4_000
const cache = new Map()

const titleCase = (id) => id === 'xhigh' ? 'Extra high' : id === 'max' ? 'Max' : id === 'ultra' ? 'Ultra' : id.charAt(0).toUpperCase() + id.slice(1)

/** Candidate URLs for a provider's model list, most specific first. */
export function modelListCandidates(baseUrl) {
  const raw = String(baseUrl || '').trim()
  if (!raw) return []
  const bare = raw.replace(/\/+$/, '')
  const out = [`${bare}/models`]
  const stripped = bare.replace(/\/(anthropic|openai|v1)$/i, '')
  if (stripped !== bare) out.push(`${stripped}/models`, `${stripped}/v1/models`)
  try { out.push(`${new URL(bare).origin}/v1/models`) } catch { /* not an absolute URL */ }
  return [...new Set(out)]
}

/** Map one provider model entry onto DSH's model config (and our catalogue shape). */
export function mapProviderModel(entry) {
  if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id) return undefined
  const levels = Array.isArray(entry.effort?.supported_levels) ? entry.effort.supported_levels.filter((l) => typeof l === 'string' && l) : []
  const efforts = levels.map((id) => ({ id, name: titleCase(id) }))
  const input = Array.isArray(entry.input_modalities) ? entry.input_modalities.filter((m) => m === 'text' || m === 'image') : undefined
  return {
    id: entry.id,
    name: typeof entry.name === 'string' && entry.name ? entry.name : entry.id,
    ...(Number.isFinite(entry.context_window) ? { contextWindow: entry.context_window } : {}),
    ...(Number.isFinite(entry.max_output_tokens) ? { maxTokens: entry.max_output_tokens } : {}),
    ...(input && input.length ? { input } : {}),
    ...(efforts.length ? { efforts, defaultEffort: typeof entry.effort?.default_level === 'string' && entry.effort.default_level ? entry.effort.default_level : efforts[0].id } : {}),
  }
}

/** The configured model, as a one-entry catalogue: the honest fallback when the provider cannot be asked. */
export function fallbackCatalogue(env = process.env) {
  const id = env.AA_MODEL_ID || env.AA_CHIEF_MODEL || 'deepseek-flash'
  return { models: [{ id, name: id }], model: id, source: 'static' }
}

/**
 * Discover the provider's real models. Returns `{ models, model, source }`; `models` entries carry `efforts`/`defaultEffort`
 * when the provider advertises them. Never throws.
 */
export async function discoverProviderModels(env = process.env, fetchImpl = globalThis.fetch) {
  const baseUrl = env.AA_MODEL_BASE_URL || env.DEEPSEEK_BASE_URL
  if (!baseUrl || typeof fetchImpl !== 'function') return fallbackCatalogue(env)
  const keyEnv = env.AA_MODEL_KEY_ENV || 'AA_MODEL_API_KEY'
  const apiKey = env[keyEnv] || env.DEEPSEEK_API_KEY
  const configured = env.AA_MODEL_ID || env.AA_CHIEF_MODEL
  const cacheKey = `${baseUrl}\u0000${configured ?? ''}`
  const hit = cache.get(cacheKey)
  if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return hit.value
  for (const url of modelListCandidates(baseUrl)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const res = await fetchImpl(url, {
        headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        signal: controller.signal,
      })
      if (!res.ok) continue
      const body = await res.json()
      const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : undefined
      if (!rows) continue
      const models = rows.map(mapProviderModel).filter(Boolean)
      if (models.length === 0) continue
      const value = {
        models,
        ...(configured && models.some((m) => m.id === configured) ? { model: configured } : {}),
        source: 'runtime',
      }
      cache.set(cacheKey, { at: Date.now(), value })
      return value
    } catch { /* try the next candidate */ } finally { clearTimeout(timer) }
  }
  const value = fallbackCatalogue(env)
  cache.set(cacheKey, { at: Date.now(), value })
  return value
}

/** Test hook. */
export function __clearProviderModelCache() { cache.clear() }
