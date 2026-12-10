// Own configuration seam over official DSH provider plugins. Secrets remain env-only.
// The model list comes from the REAL provider catalogue (models.mjs): the runtime must be able to serve every model the
// user's own gateway/API advertises, including its reasoning-effort levels, not just the one id in the env.
import { createHash } from 'node:crypto'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
  applyConfiguredModelCapabilities,
  configuredInputModalities,
  configuredModelCapabilities,
  fallbackCatalogue,
  normalizeModalitiesList,
} from './models.mjs'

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
  const rawList=(Array.isArray(models)&&models.length?models:undefined) ?? fallbackCatalogue(env).models
  const list=applyConfiguredModelCapabilities(rawList, env)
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

const FORBIDDEN_PATCH_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const PATCH_MANAGED_BANNER = '# Managed by AnywhereAI Chief runtime'
const PATCH_SHA_RE = /^#\s*anywhere-generated-sha256:\s*([a-f0-9]{64})\s*$/i
const PATCH_MANUAL_RE = /^#\s*anywhere-manual-modalities:\s*(.+)\s*$/i

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

function splitManagedPatchHeader(yamlText) {
  if (typeof yamlText !== 'string' || yamlText.trim() === '') {
    return { hasHeader: false, recordedSha: undefined, recordedManual: undefined, body: '' }
  }
  const normalized = yamlText.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  let idx = 0
  let hasHeader = false
  let recordedSha
  let recordedManual
  while (idx < lines.length) {
    const line = lines[idx].replace(/\r$/, '')
    if (line === PATCH_MANAGED_BANNER) {
      hasHeader = true
      idx += 1
      continue
    }
    const shaMatch = PATCH_SHA_RE.exec(line)
    if (shaMatch) {
      hasHeader = true
      recordedSha = shaMatch[1].toLowerCase()
      idx += 1
      continue
    }
    const manualMatch = PATCH_MANUAL_RE.exec(line)
    if (manualMatch) {
      hasHeader = true
      try {
        const parsed = JSON.parse(manualMatch[1])
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const byModel = {}
          const rawByModel = parsed.byModel && typeof parsed.byModel === 'object' && !Array.isArray(parsed.byModel)
            ? parsed.byModel
            : parsed
          for (const [k, v] of Object.entries(rawByModel)) {
            if (k === 'defaultInput' || k === 'byModel' || FORBIDDEN_PATCH_KEYS.has(k)) continue
            const id = k.trim()
            if (!id || id.length > 200) continue
            const mod = normalizeModalitiesList(v)
            if (mod) byModel[id] = mod
          }
          const defaultInput = normalizeModalitiesList(parsed.defaultInput)
          recordedManual = { byModel, ...(defaultInput ? { defaultInput } : {}) }
        }
      } catch { /* ignore malformed comment metadata */ }
      idx += 1
      continue
    }
    break
  }
  return { hasHeader, recordedSha, recordedManual, body: lines.slice(idx).join('\n') }
}

/**
 * Inspect an existing `anywhere-chief.patch.yml` YAML string and extract per-model `input` / `inputModalities`
 * (and `modelOverrides` / `defaultInput`) declared on `llm-pi-ai` or `llm-deepseek`. Never throws.
 */
export function extractManualPatchInputModalities(yamlText) {
  const byModel = {}
  let defaultInput
  if (typeof yamlText !== 'string' || yamlText.trim() === '') {
    return { byModel, defaultInput }
  }
  let parsed
  try {
    parsed = parseYaml(yamlText)
  } catch {
    return { byModel, defaultInput }
  }
  if (!Array.isArray(parsed)) return { byModel, defaultInput }

  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.id === 'llm-pi-ai' && entry.config?.providers && typeof entry.config.providers === 'object') {
      for (const prov of Object.values(entry.config.providers)) {
        if (!prov || typeof prov !== 'object') continue
        const defMod = normalizeModalitiesList(prov.defaultInput)
        if (defMod) defaultInput = defMod
        if (Array.isArray(prov.models)) {
          for (const m of prov.models) {
            if (!m || typeof m !== 'object' || typeof m.id !== 'string') continue
            const id = m.id.trim()
            if (!id || id.length > 200 || FORBIDDEN_PATCH_KEYS.has(id)) continue
            const mod = normalizeModalitiesList(m.input ?? m.inputModalities)
            if (mod) byModel[id] = mod
          }
        }
        if (prov.modelOverrides && typeof prov.modelOverrides === 'object' && !Array.isArray(prov.modelOverrides)) {
          for (const [rawId, ov] of Object.entries(prov.modelOverrides)) {
            const id = rawId.trim()
            if (!id || id.length > 200 || FORBIDDEN_PATCH_KEYS.has(id) || !ov || typeof ov !== 'object') continue
            const mod = normalizeModalitiesList(ov.input ?? ov.inputModalities)
            if (mod) byModel[id] = mod
          }
        }
      }
    } else if (entry.id === 'llm-deepseek' && Array.isArray(entry.config?.models)) {
      for (const m of entry.config.models) {
        if (!m || typeof m !== 'object' || typeof m.id !== 'string') continue
        const id = m.id.trim()
        if (!id || id.length > 200 || FORBIDDEN_PATCH_KEYS.has(id)) continue
        const mod = normalizeModalitiesList(m.inputModalities ?? m.input)
        if (mod) byModel[id] = mod
      }
    }
  }

  return { byModel, defaultInput }
}

const sameModalities = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])

/**
 * Merge manual `input` / `inputModalities` edits from an existing `anywhere-chief.patch.yml` into the
 * freshly generated provider plugin config so manual edits are never silently wiped on Chief restart,
 * while ensuring explicit managed declarations (`AA_MODEL_CAPABILITIES` / `AA_MODEL_INPUT_MODALITIES`)
 * always take precedence and disabling an earlier managed setting is not stuck by prior auto-generated output.
 */
export function mergePreservedPatchModalities(providerPlugin, existingPatchYaml, env = process.env) {
  if (!providerPlugin || typeof providerPlugin !== 'object' || typeof existingPatchYaml !== 'string' || existingPatchYaml.trim() === '') {
    return { plugin: providerPlugin, preservedModels: [], manualState: undefined }
  }

  const primaryId = env?.AA_MODEL_ID || env?.AA_CHIEF_MODEL
  const managedPerModel = configuredModelCapabilities(env) ?? {}
  const managedPrimaryInput = configuredInputModalities(env)
  const isManagedModel = (id) => Boolean(managedPerModel[id]?.input || (primaryId && id === primaryId && managedPrimaryInput))

  const { hasHeader, recordedSha, recordedManual, body } = splitManagedPatchHeader(existingPatchYaml)
  const fileWasHandEdited = !hasHeader || !recordedSha || sha256Hex(body) !== recordedSha

  const candidateByModel = {}
  let candidateDefaultInput

  if (fileWasHandEdited) {
    const extracted = extractManualPatchInputModalities(existingPatchYaml)
    if (hasHeader) {
      // File had our managed header and the user manually modified it: honor all manual modality edits.
      for (const [id, mod] of Object.entries(extracted.byModel)) {
        if (!isManagedModel(id)) candidateByModel[id] = mod
      }
      if (extracted.defaultInput) candidateDefaultInput = extracted.defaultInput
    } else {
      // Pre-upgrade unheadered patch file: preserve manual image-input additions without locking in
      // old auto-generated text-only defaults.
      for (const [id, mod] of Object.entries(extracted.byModel)) {
        if (!isManagedModel(id) && mod.includes('image')) candidateByModel[id] = mod
      }
      if (extracted.defaultInput?.includes('image')) candidateDefaultInput = extracted.defaultInput
    }
  } else if (recordedManual) {
    for (const [id, mod] of Object.entries(recordedManual.byModel ?? {})) {
      if (!isManagedModel(id)) candidateByModel[id] = mod
    }
    if (recordedManual.defaultInput) candidateDefaultInput = recordedManual.defaultInput
  }

  const nextPlugin = structuredClone(providerPlugin)
  const preservedModels = []
  const nextManualByModel = {}
  const seenInCurrentModels = new Set()
  let nextManualDefaultInput

  if (nextPlugin.id === 'llm-pi-ai' && nextPlugin.config?.providers?.['anywhere-user']) {
    const prov = nextPlugin.config.providers['anywhere-user']
    if (Array.isArray(prov.models)) {
      prov.models = prov.models.map((m) => {
        const id = String(m.id ?? '')
        if (id) seenInCurrentModels.add(id)
        if (!id || isManagedModel(id)) return m
        const override = candidateByModel[id]
        const currentMod = normalizeModalitiesList(m.input)
        if (override && !sameModalities(currentMod, override)) {
          nextManualByModel[id] = [...override]
          preservedModels.push(id)
          return { ...m, input: [...override] }
        }
        if (override && recordedManual?.byModel?.[id]) {
          nextManualByModel[id] = [...override]
        }
        return m
      })
    }
    if (candidateDefaultInput && !sameModalities(normalizeModalitiesList(prov.defaultInput), candidateDefaultInput)) {
      prov.defaultInput = [...candidateDefaultInput]
      nextManualDefaultInput = [...candidateDefaultInput]
      if (preservedModels.length === 0) preservedModels.push('*')
    }
  } else if (nextPlugin.id === 'llm-deepseek' && Array.isArray(nextPlugin.config?.models)) {
    nextPlugin.config.models = nextPlugin.config.models.map((m) => {
      const id = String(m.id ?? '')
      if (id) seenInCurrentModels.add(id)
      if (!id || isManagedModel(id)) return m
      const override = candidateByModel[id]
      const currentMod = normalizeModalitiesList(m.inputModalities)
      if (override && !sameModalities(currentMod, override)) {
        nextManualByModel[id] = [...override]
        preservedModels.push(id)
        return { ...m, inputModalities: [...override] }
      }
      if (override && recordedManual?.byModel?.[id]) {
        nextManualByModel[id] = [...override]
      }
      return m
    })
  }

  // Carry forward any manual overrides for models not in the current list if still unmanaged.
  for (const [id, mod] of Object.entries(candidateByModel)) {
    if (seenInCurrentModels.has(id) || nextManualByModel[id] || isManagedModel(id)) continue
    if (recordedManual?.byModel?.[id] || (fileWasHandEdited && mod.includes('image'))) {
      nextManualByModel[id] = [...mod]
    }
  }

  const hasManualState = Object.keys(nextManualByModel).length > 0 || Boolean(nextManualDefaultInput)
  return {
    plugin: nextPlugin,
    preservedModels,
    manualState: hasManualState
      ? {
          byModel: nextManualByModel,
          ...(nextManualDefaultInput ? { defaultInput: nextManualDefaultInput } : {}),
        }
      : undefined,
  }
}

/** Serialize `anywhere-chief.patch.yml` with an integrity comment so manual edits can be distinguished from auto-generated output. */
export function serializeManagedPatchYaml(entries, manualState) {
  const body = stringifyYaml(entries)
  const headers = [PATCH_MANAGED_BANNER]
  if (manualState && ((manualState.byModel && Object.keys(manualState.byModel).length > 0) || manualState.defaultInput)) {
    headers.push(`# anywhere-manual-modalities: ${JSON.stringify(manualState)}`)
  }
  headers.push(`# anywhere-generated-sha256: ${sha256Hex(body)}`)
  return `${headers.join('\n')}\n${body}`
}

const IMAGE_INPUT_UNDECLARED_RE = /(?:does not declare image input|to declare image input|does not support image input)/i
const IMAGE_INPUT_CAPABILITY_HINT =
  'Hint: if this model supports image/vision input behind a custom gateway whose /v1/models omits multimodal metadata, enable "Image input / 支持图片" for this model in Settings › Agents & models (设置 › Agent 与模型) and save; existing sessions may need a new session or Chief reload to apply.'

export function appendImageInputCapabilityHint(text) {
  if (typeof text !== 'string' || !IMAGE_INPUT_UNDECLARED_RE.test(text) || text.includes('Settings › Agents & models')) {
    return text
  }
  return `${text}\n${IMAGE_INPUT_CAPABILITY_HINT}`
}

export function enrichImageInputCapabilityError(error) {
  if (!(error instanceof Error)) return error
  const nextMessage = appendImageInputCapabilityHint(error.message)
  if (nextMessage === error.message) return error
  const enriched = new Error(nextMessage)
  enriched.name = error.name
  if (error.stack) enriched.stack = error.stack
  for (const key of ['code', 'details', 'cause']) {
    if (key in error && error[key] !== undefined) enriched[key] = error[key]
  }
  return enriched
}

export function enrichImageInputToolResult(result) {
  if (!result || typeof result !== 'object' || result.isError !== true) return result
  let changed = false
  let nextContent = result.content
  if (typeof result.content === 'string') {
    const updated = appendImageInputCapabilityHint(result.content)
    if (updated !== result.content) {
      nextContent = updated
      changed = true
    }
  } else if (Array.isArray(result.content)) {
    nextContent = result.content.map((part) => {
      if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
        const updated = appendImageInputCapabilityHint(part.text)
        if (updated !== part.text) {
          changed = true
          return { ...part, text: updated }
        }
      }
      return part
    })
  }
  let nextError = result.error
  if (result.error && typeof result.error === 'object' && typeof result.error.message === 'string') {
    const updated = appendImageInputCapabilityHint(result.error.message)
    if (updated !== result.error.message) {
      nextError = { ...result.error, message: updated }
      changed = true
    }
  }
  if (!changed) return result
  return { ...result, content: nextContent, ...(nextError !== result.error ? { error: nextError } : {}) }
}
