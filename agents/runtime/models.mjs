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
const MAX_CATALOG_MODELS = 64
const MAX_PAGINATION_PAGES = 5
const ANTHROPIC_VERSION = '2023-06-01'
const cache = new Map()

const titleCase = (id) => id === 'xhigh' ? 'Extra high' : id === 'max' ? 'Max' : id === 'ultra' ? 'Ultra' : id.charAt(0).toUpperCase() + id.slice(1)

/** Candidate URLs for a provider's model list, most specific first. */
export function modelListCandidates(baseUrl, protocol) {
  const raw = String(baseUrl || '').trim()
  if (!raw) return []
  const bare = raw.replace(/\/+$/, '').replace(/\/(chat\/completions|completions|responses|messages|models)$/i, '').replace(/\/+$/, '')
  const out = []
  const push = (u) => { if (u && !out.includes(u)) out.push(u) }
  const isAnthropic = protocol === 'anthropic-messages' || protocol === 'anthropic'
  let pathname = ''
  let origin = ''
  try {
    const parsed = new URL(bare)
    pathname = parsed.pathname.replace(/\/+$/, '')
    origin = parsed.origin
  } catch { /* not an absolute URL */ }
  const versioned = /\/(v\d+[a-z0-9_-]*|openai)$/i.test(pathname)

  if (isAnthropic && !versioned) {
    push(`${bare}/v1/models`)
    push(`${bare}/models`)
  } else {
    push(`${bare}/models`)
  }

  // Iteratively strip trailing protocol/version sub-paths (e.g. `/anthropic/v1`, `/anthropic`, `/openai`, `/v1`).
  let cur = bare
  for (let i = 0; i < 4; i++) {
    const stripped = cur.replace(/\/(anthropic|openai|v\d+[a-z0-9_-]*)$/i, '')
    if (!stripped || stripped === cur) break
    cur = stripped
    push(`${cur}/models`)
    push(`${cur}/v1/models`)
  }
  if (!isAnthropic && !versioned) {
    push(`${bare}/v1/models`)
  }
  if (origin) {
    push(`${origin}/v1/models`)
    push(`${origin}/models`)
  }
  return out
}

const FORBIDDEN_CAPABILITY_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Normalize a raw modality list into canonical `['text']` or `['text', 'image']` (always keeping `'text'` when `'image'` is present). */
export function normalizeModalitiesList(raw) {
  if (!Array.isArray(raw)) return undefined
  let hasText = false
  let hasImage = false
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const v = item.trim().toLowerCase()
    if (v === 'text') hasText = true
    else if (v === 'image') hasImage = true
  }
  if (!hasText && !hasImage) return undefined
  return hasImage ? ['text', 'image'] : ['text']
}

export function extractInputModalities(entry) {
  if (!entry || typeof entry !== 'object') return undefined
  const candidates = [
    entry.input_modalities,
    entry.inputModalities,
    entry.architecture?.input_modalities,
    entry.architecture?.inputModalities,
    entry.capabilities?.input_modalities,
    entry.capabilities?.inputModalities,
    entry.capabilities?.modalities,
    entry.modalities,
    entry.model_info?.input_modalities,
  ]
  for (const raw of candidates) {
    const normalized = normalizeModalitiesList(raw)
    if (normalized) return normalized
  }
  // OpenRouter-style `architecture.modality: "text+image->text"`
  if (typeof entry.architecture?.modality === 'string' && entry.architecture.modality.trim() !== '') {
    const inputSide = entry.architecture.modality.split('->')[0] ?? ''
    const tokens = inputSide.split(/[+,\s/]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
    const normalized = normalizeModalitiesList(tokens)
    if (normalized) return normalized
  }
  if (
    entry.capabilities?.vision === true
    || entry.capabilities?.image === true
    || entry.capabilities?.images === true
    || entry.capabilities?.image_input === true
    || entry.capabilities?.multimodal === true
    || entry.vision === true
    || entry.supports_vision === true
    || entry.supportsVision === true
    || entry.supports_image_input === true
    || entry.supportsImageInput === true
    || entry.supports_images === true
    || entry.multimodal === true
    || entry.model_info?.supports_vision === true
    || entry.model_info?.supports_image_input === true
  ) {
    return ['text', 'image']
  }
  return undefined
}

/** Map one provider model entry onto DSH's model config (and our catalogue shape). */
export function mapProviderModel(entry) {
  if (typeof entry === 'string') {
    const id = entry.trim()
    return id && id.length <= 200 ? { id, name: id } : undefined
  }
  if (!entry || typeof entry !== 'object') return undefined
  const rawId = typeof entry.id === 'string' && entry.id.trim()
    ? entry.id.trim()
    : typeof entry.model === 'string' && entry.model.trim()
      ? entry.model.trim()
      : typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : ''
  if (!rawId || rawId.length > 200) return undefined
  const levels = Array.isArray(entry.effort?.supported_levels) ? entry.effort.supported_levels.filter((l) => typeof l === 'string' && l) : []
  const efforts = levels.map((id) => ({ id, name: titleCase(id) }))
  const input = extractInputModalities(entry)
  const displayName = typeof entry.display_name === 'string' && entry.display_name.trim()
    ? entry.display_name.trim()
    : typeof entry.displayName === 'string' && entry.displayName.trim()
      ? entry.displayName.trim()
      : typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : rawId
  const ctxWin = Number.isFinite(entry.context_window)
    ? entry.context_window
    : Number.isFinite(entry.context_length)
      ? entry.context_length
      : undefined
  const maxOut = Number.isFinite(entry.max_output_tokens)
    ? entry.max_output_tokens
    : Number.isFinite(entry.max_tokens)
      ? entry.max_tokens
      : Number.isFinite(entry.top_provider?.max_completion_tokens)
        ? entry.top_provider.max_completion_tokens
        : undefined
  return {
    id: rawId,
    name: displayName,
    ...(ctxWin !== undefined ? { contextWindow: ctxWin } : {}),
    ...(maxOut !== undefined ? { maxTokens: maxOut } : {}),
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
 * Optional input modalities declared for the primary configured model (`AA_MODEL_INPUT_MODALITIES=text,image` or `text`)
 * when a custom gateway omits or misreports modality metadata in `/models`.
 */
export function configuredInputModalities(env = process.env) {
  const raw = String(env.AA_MODEL_INPUT_MODALITIES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  return normalizeModalitiesList(raw)
}

/**
 * Per-model input modality overrides declared via `AA_MODEL_CAPABILITIES` JSON map:
 * `{ "<modelId>": { "input": ["text", "image"] } }` or `{ "<modelId>": ["text", "image"] }`.
 * Explicit user declarations take priority over gateway `/models` metadata.
 */
export function configuredModelCapabilities(env = process.env) {
  const raw = env?.AA_MODEL_CAPABILITIES
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const out = {}
  let count = 0
  for (const [rawKey, rawVal] of Object.entries(parsed)) {
    if (count >= MAX_CATALOG_MODELS) break
    const key = rawKey.trim()
    if (!key || key.length > 200 || FORBIDDEN_CAPABILITY_KEYS.has(key)) continue
    let input
    if (Array.isArray(rawVal)) {
      input = normalizeModalitiesList(rawVal)
    } else if (rawVal && typeof rawVal === 'object') {
      input = normalizeModalitiesList(rawVal.input ?? rawVal.inputModalities)
    }
    if (!input) continue
    out[key] = { input }
    count += 1
  }
  return count > 0 ? out : undefined
}

/**
 * Apply explicit per-model (`AA_MODEL_CAPABILITIES`) and primary-model (`AA_MODEL_INPUT_MODALITIES`)
 * input modality declarations onto a model list. Explicit user declarations take highest precedence
 * over gateway `/models` metadata.
 */
export function applyConfiguredModelCapabilities(models, env = process.env) {
  if (!Array.isArray(models) || models.length === 0) return models
  const id = env?.AA_MODEL_ID || env?.AA_CHIEF_MODEL
  const perModel = configuredModelCapabilities(env)
  const primaryInput = configuredInputModalities(env)
  if (!perModel && !primaryInput) return models
  return models.map((m) => {
    if (!m || typeof m !== 'object') return m
    const modelId = String(m.id ?? '')
    const explicitInput = perModel?.[modelId]?.input ?? (id && modelId === id ? primaryInput : undefined)
    if (!explicitInput) return m
    return { ...m, input: [...explicitInput] }
  })
}

function withConfiguredEfforts(models, env) {
  const id = env.AA_MODEL_ID || env.AA_CHIEF_MODEL
  const extra = configuredEfforts(env)
  const withCaps = applyConfiguredModelCapabilities(models, env)
  if (!id || !extra) return withCaps
  return withCaps.map((m) => {
    if (m.id !== id) return m
    return {
      ...m,
      ...(extra && !(Array.isArray(m.efforts) && m.efforts.length) ? extra : {}),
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
  const ids = (selected ? [id, ...selected.filter((x) => x !== id)] : [id]).slice(0, MAX_CATALOG_MODELS)
  return { models: withConfiguredEfforts(ids.map((m) => ({ id: m, name: m })), env), model: id, source: 'static' }
}

function boundCatalogModels(models, configured) {
  const seen = new Set()
  const deduped = []
  for (const m of models) {
    if (!m || !m.id || seen.has(m.id)) continue
    seen.add(m.id)
    deduped.push(m)
  }
  if (deduped.length <= MAX_CATALOG_MODELS) return deduped
  if (configured) {
    const primary = deduped.find((m) => m.id === configured)
    if (primary) {
      return [primary, ...deduped.filter((m) => m.id !== configured)].slice(0, MAX_CATALOG_MODELS)
    }
  }
  return deduped.slice(0, MAX_CATALOG_MODELS)
}

function originOf(rawUrl) {
  try {
    return new URL(rawUrl).origin
  } catch {
    return ''
  }
}

/**
 * Resolve the next page URL for paginated `/models` endpoints (aligned with `desktop/src/model-gateway.cjs`):
 * supports `has_more` + `last_id`/`after_id`/`next_cursor`, same-origin `next_page` (absolute URL, relative path,
 * or page token), Gemini `nextPageToken`, and standalone `next_cursor`, while rejecting cross-origin or
 * credential-bearing pagination links to prevent API-key SSRF leaks.
 */
export function resolveNextPageUrl(endpoint, curBody) {
  if (!curBody || typeof curBody !== 'object' || Array.isArray(curBody)) return null
  const baseOrigin = originOf(endpoint)

  if (curBody.has_more === true) {
    const afterId =
      (typeof curBody.last_id === 'string' && curBody.last_id.trim()) ||
      (typeof curBody.after_id === 'string' && curBody.after_id.trim()) ||
      ''
    if (afterId) {
      try {
        const u = new URL(endpoint)
        u.searchParams.set('after_id', afterId)
        return u.toString()
      } catch {
        const sep = endpoint.includes('?') ? '&' : '?'
        return `${endpoint}${sep}after_id=${encodeURIComponent(afterId)}`
      }
    }
    const cursor = typeof curBody.next_cursor === 'string' ? curBody.next_cursor.trim() : ''
    if (cursor) {
      try {
        const u = new URL(endpoint)
        u.searchParams.set('cursor', cursor)
        return u.toString()
      } catch {
        const sep = endpoint.includes('?') ? '&' : '?'
        return `${endpoint}${sep}cursor=${encodeURIComponent(cursor)}`
      }
    }
  }

  if (typeof curBody.next_page === 'string' || typeof curBody.next_page === 'number') {
    const raw = String(curBody.next_page).trim()
    if (raw) {
      if (/^https?:\/\//i.test(raw)) {
        try {
          const parsed = new URL(raw)
          // Security: never send gateway API keys to a different origin via pagination links.
          if (!baseOrigin || parsed.origin !== baseOrigin || parsed.username || parsed.password) return null
          return parsed.toString()
        } catch {
          return null
        }
      }
      if (raw.startsWith('/')) {
        if (!baseOrigin || raw.startsWith('//')) return null
        try {
          const parsed = new URL(raw, baseOrigin)
          if (parsed.origin !== baseOrigin || parsed.username || parsed.password) return null
          return parsed.toString()
        } catch {
          return null
        }
      }
      try {
        const u = new URL(endpoint)
        u.searchParams.set('page', raw)
        return u.toString()
      } catch {
        const sep = endpoint.includes('?') ? '&' : '?'
        return `${endpoint}${sep}page=${encodeURIComponent(raw)}`
      }
    }
  }

  if (typeof curBody.nextPageToken === 'string' && curBody.nextPageToken.trim()) {
    try {
      const u = new URL(endpoint)
      u.searchParams.set('pageToken', curBody.nextPageToken.trim())
      return u.toString()
    } catch {
      const sep = endpoint.includes('?') ? '&' : '?'
      return `${endpoint}${sep}pageToken=${encodeURIComponent(curBody.nextPageToken.trim())}`
    }
  }

  if (typeof curBody.next_cursor === 'string' && curBody.next_cursor.trim()) {
    try {
      const u = new URL(endpoint)
      u.searchParams.set('cursor', curBody.next_cursor.trim())
      return u.toString()
    } catch {
      const sep = endpoint.includes('?') ? '&' : '?'
      return `${endpoint}${sep}cursor=${encodeURIComponent(curBody.next_cursor.trim())}`
    }
  }

  return null
}

function buildDiscoveryHeaderVariants(isAnthropic, apiKey) {
  if (!apiKey) return [{ accept: 'application/json' }]
  if (isAnthropic) {
    return [
      { accept: 'application/json', 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      { accept: 'application/json', authorization: `Bearer ${apiKey}`, 'anthropic-version': ANTHROPIC_VERSION },
    ]
  }
  return [{ accept: 'application/json', authorization: `Bearer ${apiKey}` }]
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
  const protocol = env.AA_MODEL_PROTOCOL
  const configured = env.AA_MODEL_ID || env.AA_CHIEF_MODEL
  const selected = configuredModelList(env)
  const cacheKey = `${baseUrl}\u0000${protocol ?? ''}\u0000${configured ?? ''}\u0000${selected?.join(',') ?? ''}\u0000${env.AA_MODEL_CAPABILITIES ?? ''}\u0000${env.AA_MODEL_INPUT_MODALITIES ?? ''}\u0000${env.AA_MODEL_EFFORTS ?? ''}\u0000${env.AA_MODEL_EFFORT ?? ''}`
  const hit = cache.get(cacheKey)
  if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return hit.value
  const isAnthropic = protocol === 'anthropic-messages'
    || protocol === 'anthropic'
    || /^https:\/\/api\.anthropic\.com(\/|$)/i.test(baseUrl)
    || /\/anthropic(\/|$)/i.test(baseUrl)
  const headerVariants = buildDiscoveryHeaderVariants(isAnthropic, apiKey)
  for (const url of modelListCandidates(baseUrl, protocol)) {
    for (const headers of headerVariants) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      let res
      try {
        res = await fetchImpl(url, { headers, redirect: 'error', signal: controller.signal })
      } catch {
        clearTimeout(timer)
        break
      }
      clearTimeout(timer)
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel?.().catch(() => {})
        continue
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {})
        break
      }
      let body
      try { body = await res.json() } catch { break }
      const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : Array.isArray(body) ? body : undefined
      if (!rows) {
        const rawCode = body?.code ?? body?.status ?? body?.error?.code ?? body?.error?.status
        const codeNum = typeof rawCode === 'number' ? rawCode : (typeof rawCode === 'string' ? Number(rawCode.trim()) : NaN)
        if (codeNum === 401 || codeNum === 403) continue
        break
      }
      const seenIds = new Set()
      const collected = []
      const collectRows = (list) => {
        for (const item of list) {
          const mapped = mapProviderModel(item)
          if (!mapped || seenIds.has(mapped.id)) continue
          seenIds.add(mapped.id)
          collected.push(mapped)
        }
      }
      collectRows(rows)

      // Follow cursor / page pagination with cycle and same-origin guards.
      const visitedUrls = new Set([url])
      try { visitedUrls.add(new URL(url).toString()) } catch { /* ignore non-URL */ }
      let page = 1
      let curBody = body
      while (page < MAX_PAGINATION_PAGES && collected.length < 500) {
        const nextUrl = resolveNextPageUrl(url, curBody)
        if (!nextUrl || visitedUrls.has(nextUrl)) break
        visitedUrls.add(nextUrl)
        page += 1
        const nextCtl = new AbortController()
        const nextTimer = setTimeout(() => nextCtl.abort(), REQUEST_TIMEOUT_MS)
        let nextRes
        try {
          nextRes = await fetchImpl(nextUrl, { headers, redirect: 'error', signal: nextCtl.signal })
        } catch {
          clearTimeout(nextTimer)
          break
        }
        clearTimeout(nextTimer)
        if (!nextRes.ok) {
          await nextRes.body?.cancel?.().catch(() => {})
          break
        }
        let nextBody
        try { nextBody = await nextRes.json() } catch { break }
        const nextRows = Array.isArray(nextBody?.data)
          ? nextBody.data
          : Array.isArray(nextBody?.models)
            ? nextBody.models
            : Array.isArray(nextBody)
              ? nextBody
              : undefined
        if (!nextRows || nextRows.length === 0) break
        const before = collected.length
        collectRows(nextRows)
        if (collected.length === before) break
        curBody = nextBody
      }

      const discovered = withConfiguredEfforts(collected, env)
      if (discovered.length === 0) break
      let models = discovered
      if (selected) {
        const byId = new Map(discovered.map((m) => [m.id, m]))
        const ordered = configured ? [configured, ...selected.filter((x) => x !== configured)] : selected
        models = withConfiguredEfforts(ordered.map((id) => byId.get(id) ?? { id, name: id }), env)
      }
      models = boundCatalogModels(models, configured)
      const value = {
        models,
        ...(configured && models.some((m) => m.id === configured) ? { model: configured } : {}),
        source: 'runtime',
      }
      cache.set(cacheKey, { at: Date.now(), value })
      return value
    }
  }
  const value = fallbackCatalogue(env)
  cache.set(cacheKey, { at: Date.now(), value })
  return value
}

/** Test hook. */
export function __clearProviderModelCache() { cache.clear() }
