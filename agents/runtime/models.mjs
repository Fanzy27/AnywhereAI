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

function extractInputModalities(entry) {
  const candidates = [
    entry.input_modalities,
    entry.inputModalities,
    entry.architecture?.input_modalities,
    entry.modalities,
  ]
  for (const raw of candidates) {
    if (!Array.isArray(raw)) continue
    const filtered = [...new Set(raw.filter((m) => m === 'text' || m === 'image'))]
    if (filtered.length > 0) return filtered
  }
  if (entry.capabilities?.vision === true || entry.vision === true) {
    return ['text', 'image']
  }
  return undefined
}

/** Map one provider model entry onto DSH's model config (and our catalogue shape). */
export function mapProviderModel(entry) {
  if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id) return undefined
  const levels = Array.isArray(entry.effort?.supported_levels) ? entry.effort.supported_levels.filter((l) => typeof l === 'string' && l) : []
  const efforts = levels.map((id) => ({ id, name: titleCase(id) }))
  const input = extractInputModalities(entry)
  return {
    id: entry.id,
    name: typeof entry.name === 'string' && entry.name ? entry.name : entry.id,
    ...(Number.isFinite(entry.context_window) ? { contextWindow: entry.context_window } : {}),
    ...(Number.isFinite(entry.max_output_tokens) ? { maxTokens: entry.max_output_tokens } : {}),
    ...(input && input.length ? { input } : {}),
    ...(efforts.length ? { efforts, defaultEffort: typeof entry.effort?.default_level === 'string' && entry.effort.default_level ? entry.effort.default_level : efforts[0].id } : {}),
  }
}

/**
 * Effort levels the operator declares for the configured model (`AA_MODEL_EFFORTS=low,medium,high`, default
 * `AA_MODEL_EFFORT=medium`). Only for providers whose `/models` does not advertise them (e.g. OpenAI); a provider's own
 * levels always win.
 */
export function configuredEfforts(env = process.env) {
  const levels = String(env.AA_MODEL_EFFORTS || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (levels.length === 0) return undefined
  const wanted = String(env.AA_MODEL_EFFORT || '').trim()
  return { efforts: levels.map((id) => ({ id, name: titleCase(id) })), defaultEffort: levels.includes(wanted) ? wanted : levels[0] }
}

/**
 * Optional input modalities declared for the configured model (`AA_MODEL_INPUT_MODALITIES=text,image` or `text`)
 * when a custom gateway omits modality metadata from `/models`.
 */
export function configuredInputModalities(env = process.env) {
  const raw = String(env.AA_MODEL_INPUT_MODALITIES || '').split(',').map((s) => s.trim().toLowerCase()).filter((m) => m === 'text' || m === 'image')
  if (raw.length === 0) return undefined
  return [...new Set(raw)]
}

function withConfiguredEfforts(models, env) {
  const id = env.AA_MODEL_ID || env.AA_CHIEF_MODEL
  const extra = configuredEfforts(env)
  const extraInput = configuredInputModalities(env)
  if (!id || (!extra && !extraInput)) return models
  return models.map((m) => {
    if (m.id !== id) return m
    return {
      ...m,
      ...(extra && !(Array.isArray(m.efforts) && m.efforts.length) ? extra : {}),
      ...(extraInput && !(Array.isArray(m.input) && m.input.length) ? { input: extraInput } : {}),
    }
  })
}

/** Parse an explicit user-selected model list (`AA_MODEL_LIST=a,b,c`) when present. */
export function configuredModelList(env = process.env) {
  const raw = String(env.AA_MODEL_LIST || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (raw.length === 0) return undefined
  const seen = new Set()
  const out = []
  for (const id of raw) {
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out.length ? out : undefined
}

/** The configured model(s), as a catalogue: the honest fallback when the provider cannot be asked. */
export function fallbackCatalogue(env = process.env) {
  const id = env.AA_MODEL_ID || env.AA_CHIEF_MODEL || 'deepseek-flash'
  const selected = configuredModelList(env)
  const ids = selected ? [id, ...selected.filter((x) => x !== id)] : [id]
  return { models: withConfiguredEfforts(ids.map((m) => ({ id: m, name: m })), env), model: id, source: 'static' }
}

/**
 * Discover the provider's real models. Returns `{ models, model, source }`; `models` entries carry `efforts`/`defaultEffort`
 * when the provider advertises them. When `AA_MODEL_LIST` is set, the returned catalogue respects the user's explicit
 * selection while preserving rich metadata from the gateway for matching entries. Never throws.
 */
export async function discoverProviderModels(env = process.env, fetchImpl = globalThis.fetch) {
  const baseUrl = env.AA_MODEL_BASE_URL || env.DEEPSEEK_BASE_URL
  if (!baseUrl || typeof fetchImpl !== 'function') return fallbackCatalogue(env)
  const keyEnv = env.AA_MODEL_KEY_ENV || 'AA_MODEL_API_KEY'
  const apiKey = env[keyEnv] || env.DEEPSEEK_API_KEY
  const configured = env.AA_MODEL_ID || env.AA_CHIEF_MODEL
  const selected = configuredModelList(env)
  const cacheKey = `${baseUrl}\u0000${configured ?? ''}\u0000${selected?.join(',') ?? ''}`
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
      const discovered = withConfiguredEfforts(rows.map(mapProviderModel).filter(Boolean), env)
      if (discovered.length === 0) continue
      let models = discovered
      if (selected) {
        const byId = new Map(discovered.map((m) => [m.id, m]))
        const ordered = configured ? [configured, ...selected.filter((x) => x !== configured)] : selected
        models = withConfiguredEfforts(ordered.map((id) => byId.get(id) ?? { id, name: id }), env)
      }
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
