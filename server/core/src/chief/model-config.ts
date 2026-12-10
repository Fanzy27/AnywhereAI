/**
 * Encrypted server-side Chief (Super Agent) model configuration store.
 *
 * Allows Desktop/Web clients to push the user's LLM gateway config over HTTPS so `anywhereai-chief`
 * can boot and hot-reload without requiring the user to SSH in and hand-edit `/etc/anywhereai/chief.env`.
 */
import { randomBytes } from 'node:crypto'
import type { Db } from '../db/pool.ts'
import { SecretVault } from '../sources/secrets.ts'
import { ProtocolError } from '@anywhereai/protocol'

export type ChiefModelProtocol = 'anthropic' | 'openai'
export type ChiefWireApi = 'anthropic-messages' | 'openai-responses' | 'openai-completions'
export type ChiefModelInputModality = 'text' | 'image'

export interface ChiefModelCapability {
  input?: ChiefModelInputModality[]
}

export type ChiefModelCapabilitiesMap = Record<string, ChiefModelCapability>

export interface PublicChiefModelConfig {
  configured: boolean
  protocol: ChiefModelProtocol
  wireApi: ChiefWireApi
  baseUrl: string | null
  primaryModel: string | null
  models: string[]
  modelCapabilities: ChiefModelCapabilitiesMap
  hasApiKey: boolean
  apiKeyHint: string | null
  updatedAt: number
  chiefOnline: boolean
}

/** Non-sensitive masked preview of an API key (e.g. `sk-...a8f2`), safe to return to authenticated UI clients. */
export function maskApiKey(raw: string | null | undefined): string | null {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return null
  if (s.length >= 12) return `${s.slice(0, 3)}...${s.slice(-4)}`
  if (s.length >= 6) return `••••${s.slice(-2)}`
  return '••••'
}

export interface RuntimeChiefModelConfig {
  configured: boolean
  protocol: ChiefModelProtocol
  wireApi: ChiefWireApi
  baseUrl: string
  apiKey: string
  primaryModel: string
  models: string[]
  modelCapabilities: ChiefModelCapabilitiesMap
  updatedAt: number
}

export interface ChiefModelUpdateInput {
  protocol: ChiefModelProtocol
  wireApi?: ChiefWireApi | undefined
  baseUrl: string
  apiKey?: string | undefined
  primaryModel: string
  models?: string[] | undefined
  modelCapabilities?: ChiefModelCapabilitiesMap | undefined
}

interface ChiefModelRow {
  protocol: string
  wire_api: string
  base_url: string
  api_key_enc: string | null
  primary_model: string
  models: unknown
  model_capabilities?: unknown
  updated_at: string | number
}

const ENDPOINT_SUFFIX_RE = /\/+(chat\/completions|completions|responses|messages|models)$/i

export function normalizeUrl(raw: string | null | undefined, protocol?: ChiefModelProtocol): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    throw new ProtocolError('E_VALIDATION', 'invalid model gateway URL')
  }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) {
    throw new ProtocolError('E_VALIDATION', 'invalid model gateway URL')
  }
  u.search = ''
  u.hash = ''
  let pathname = u.pathname.replace(/\/+$/, '')
  if (ENDPOINT_SUFFIX_RE.test(pathname)) {
    pathname = pathname.replace(ENDPOINT_SUFFIX_RE, '').replace(/\/+$/, '')
  }
  if (protocol === 'anthropic' && /\/v1$/i.test(pathname)) {
    pathname = pathname.replace(/\/v1$/i, '').replace(/\/+$/, '')
  }
  u.pathname = pathname || '/'
  return u.href.replace(/\/+$/, '')
}

const FORBIDDEN_CAP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function normalizeInputModalities(raw: unknown): ChiefModelInputModality[] | undefined {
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
  // Always ensure `'text'` is present whenever `'image'` is enabled so text prompts never break.
  if (hasImage) return ['text', 'image']
  return ['text']
}

export function normalizeModelCapabilities(
  raw: unknown,
  allowedModels?: readonly string[],
): ChiefModelCapabilitiesMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const allowSet = allowedModels ? new Set(allowedModels) : undefined
  const out: ChiefModelCapabilitiesMap = {}
  let count = 0
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 64) break
    const key = rawKey.trim()
    if (!key || key.length > 200 || FORBIDDEN_CAP_KEYS.has(key)) continue
    if (allowSet && !allowSet.has(key)) continue
    let input: ChiefModelInputModality[] | undefined
    if (Array.isArray(rawVal)) {
      input = normalizeInputModalities(rawVal)
    } else if (rawVal && typeof rawVal === 'object') {
      const rec = rawVal as Record<string, unknown>
      input = normalizeInputModalities(rec['input'] ?? rec['inputModalities'])
    }
    if (!input) continue
    out[key] = { input }
    count += 1
  }
  return out
}

function normalizeModels(raw: unknown, primary?: string | null): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (v: unknown): void => {
    if (typeof v !== 'string') return
    const s = v.trim()
    if (!s || s.length > 200 || seen.has(s)) return
    seen.add(s)
    out.push(s)
  }
  if (primary) push(primary)
  if (Array.isArray(raw)) {
    for (const item of raw) push(item)
  }
  return out.slice(0, 64)
}

function inferWireApi(protocol: ChiefModelProtocol, baseUrl: string, explicit?: string | null): ChiefWireApi {
  if (explicit === 'anthropic-messages' || explicit === 'openai-responses' || explicit === 'openai-completions') {
    return explicit
  }
  if (protocol === 'anthropic') return 'anthropic-messages'
  // Official OpenAI API supports /responses; third-party OpenAI-compatible gateways generally use /chat/completions.
  if (/^https:\/\/api\.openai\.com(\/|$)/i.test(baseUrl)) return 'openai-responses'
  return 'openai-completions'
}

export class ChiefModelConfigStore {
  private readonly db: Db
  private readonly vault: SecretVault
  private readonly now: () => number

  constructor(db: Db, vault: SecretVault | undefined, now: () => number = Date.now) {
    this.db = db
    this.vault = vault ?? new SecretVault(randomBytes(32))
    this.now = now
  }

  private encryptKey(raw: string): string {
    return this.vault.encryptJson({ apiKey: raw })
  }

  private decryptKey(enc: string | null | undefined): string {
    if (!enc) return ''
    try {
      const parsed = this.vault.decryptJson(enc)
      return typeof parsed['apiKey'] === 'string' ? parsed['apiKey'] : ''
    } catch {
      return ''
    }
  }

  private async readRow(): Promise<ChiefModelRow> {
    const r = await this.db.query<ChiefModelRow>(
      `SELECT protocol, wire_api, base_url, api_key_enc, primary_model, models, model_capabilities, updated_at
         FROM chief_model_config WHERE id = 1`,
    )
    if (r.rows[0]) return r.rows[0]
    await this.db.query(`INSERT INTO chief_model_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING`)
    return {
      protocol: 'openai',
      wire_api: 'openai-completions',
      base_url: '',
      api_key_enc: null,
      primary_model: '',
      models: [],
      model_capabilities: {},
      updated_at: 0,
    }
  }

  async getRuntime(): Promise<RuntimeChiefModelConfig> {
    const row = await this.readRow()
    const protocol: ChiefModelProtocol = row.protocol === 'anthropic' ? 'anthropic' : 'openai'
    const rawBaseUrl = String(row.base_url ?? '').trim()
    let baseUrl = rawBaseUrl
    if (rawBaseUrl) {
      try {
        baseUrl = normalizeUrl(rawBaseUrl, protocol)
      } catch {
        baseUrl = rawBaseUrl
      }
    }
    const apiKey = this.decryptKey(row.api_key_enc)
    const primaryModel = String(row.primary_model ?? '').trim()
    const models = normalizeModels(row.models, primaryModel)
    const modelCapabilities = normalizeModelCapabilities(row.model_capabilities)
    const wireApi = inferWireApi(protocol, baseUrl, row.wire_api)
    const configured = Boolean(baseUrl && apiKey && primaryModel)
    return {
      configured,
      protocol,
      wireApi,
      baseUrl,
      apiKey,
      primaryModel,
      models,
      modelCapabilities,
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  async getPublic(chiefOnline: boolean): Promise<PublicChiefModelConfig> {
    const rt = await this.getRuntime()
    return {
      configured: rt.configured,
      protocol: rt.protocol,
      wireApi: rt.wireApi,
      baseUrl: rt.baseUrl || null,
      primaryModel: rt.primaryModel || null,
      models: rt.models,
      modelCapabilities: rt.modelCapabilities,
      hasApiKey: rt.apiKey !== '',
      apiKeyHint: maskApiKey(rt.apiKey),
      updatedAt: rt.updatedAt,
      chiefOnline,
    }
  }

  /**
   * Resolve the API key for gateway discovery/test requests: uses `providedApiKey` when non-empty,
   * otherwise safely reuses the encrypted stored key ONLY when `baseUrl` matches the stored gateway URL.
   */
  async resolveApiKeyForUrl(protocol: ChiefModelProtocol, rawBaseUrl: string, providedApiKey?: string): Promise<{ baseUrl: string; apiKey: string }> {
    const baseUrl = normalizeUrl(rawBaseUrl, protocol)
    if (!baseUrl) throw new ProtocolError('E_VALIDATION', 'baseUrl is required')
    const rawKey = typeof providedApiKey === 'string' ? providedApiKey.trim() : ''
    if (rawKey) {
      if (rawKey.length < 4 || rawKey.length > 1000) {
        throw new ProtocolError('E_VALIDATION', 'invalid API key length')
      }
      return { baseUrl, apiKey: rawKey }
    }
    const rt = await this.getRuntime()
    let storedNorm = rt.baseUrl
    if (rt.baseUrl) {
      try { storedNorm = normalizeUrl(rt.baseUrl, protocol) } catch { storedNorm = rt.baseUrl }
    }
    if (rt.apiKey && storedNorm && storedNorm === baseUrl) {
      return { baseUrl, apiKey: rt.apiKey }
    }
    throw new ProtocolError('E_VALIDATION', 'apiKey is required when testing a new model gateway')
  }

  async update(input: ChiefModelUpdateInput, chiefOnline: boolean): Promise<PublicChiefModelConfig> {
    const cur = await this.readRow()
    const baseUrl = normalizeUrl(input.baseUrl, input.protocol)
    const primaryModel = String(input.primaryModel ?? '').trim()
    if (!baseUrl || !primaryModel || primaryModel.length > 200) {
      throw new ProtocolError('E_VALIDATION', 'baseUrl and primaryModel are required')
    }
    const rawKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    let apiKeyEnc = cur.api_key_enc
    let curBaseUrl = ''
    if (cur.base_url) {
      try {
        curBaseUrl = normalizeUrl(cur.base_url, input.protocol)
      } catch {
        curBaseUrl = String(cur.base_url).trim()
      }
    }
    if (rawKey) {
      if (rawKey.length < 8 || rawKey.length > 1000) {
        throw new ProtocolError('E_VALIDATION', 'invalid API key length')
      }
      apiKeyEnc = this.encryptKey(rawKey)
    } else if (!apiKeyEnc || curBaseUrl !== baseUrl) {
      throw new ProtocolError('E_VALIDATION', 'apiKey is required when configuring a new model gateway')
    }
    const wireApi = inferWireApi(input.protocol, baseUrl, input.wireApi)
    const models = normalizeModels(input.models, primaryModel)
    // When `modelCapabilities` is omitted by older clients on the same gateway, preserve existing
    // declarations for retained models instead of silently wiping them.
    const modelCapabilities = input.modelCapabilities !== undefined
      ? normalizeModelCapabilities(input.modelCapabilities)
      : (curBaseUrl === baseUrl ? normalizeModelCapabilities(cur.model_capabilities, models) : {})
    const updatedAt = Math.max(1, this.now())

    await this.db.query(
      `INSERT INTO chief_model_config (id, protocol, wire_api, base_url, api_key_enc, primary_model, models, model_capabilities, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
       ON CONFLICT (id) DO UPDATE SET
         protocol = EXCLUDED.protocol,
         wire_api = EXCLUDED.wire_api,
         base_url = EXCLUDED.base_url,
         api_key_enc = EXCLUDED.api_key_enc,
         primary_model = EXCLUDED.primary_model,
         models = EXCLUDED.models,
         model_capabilities = EXCLUDED.model_capabilities,
         updated_at = EXCLUDED.updated_at`,
      [input.protocol, wireApi, baseUrl, apiKeyEnc, primaryModel, JSON.stringify(models), JSON.stringify(modelCapabilities), updatedAt],
    )
    return this.getPublic(chiefOnline)
  }
}
