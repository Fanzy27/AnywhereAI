/**
 * Configurable async LLM rolling summarizer, encrypted runtime settings store, and hybrid vector retrieval
 * (native pgvector `<=>` when available + portable `DOUBLE PRECISION[]` cosine fallback for embedded-postgres).
 * Own work. Zero external SDK dependencies: uses native `fetch` with `AbortController`.
 */
import { createHash } from 'node:crypto'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { SecretVault } from '../kernel/secrets.ts'
import { extractJson } from '../kernel/llm.ts'
import { OpenAiEmbeddingClient, vectorLiteral, type EmbeddingClient } from '../docs/embeddings.ts'
import { scrubText } from '../util/scrub.ts'
import { truncateText } from './summarize.ts'
import { SUPER_AGENT_BRIEF_MAX_CHARS } from '../chief/board.ts'
import { maskApiKey } from '../chief/model-config.ts'

export type DigestLlmProtocol = 'openai' | 'anthropic'

export interface PublicDigestAiSettings {
  llmEnabled: boolean
  llmProtocol: DigestLlmProtocol
  llmBaseUrl: string | null
  llmHasApiKey: boolean
  llmApiKeyHint?: string | null
  llmModel: string | null
  availableModels: string[]
  embeddingEnabled: boolean
  embeddingBaseUrl: string | null
  embeddingHasApiKey: boolean
  embeddingApiKeyHint?: string | null
  embeddingModel: string | null
  /** True when hybrid vector retrieval has a runnable OpenAI-compatible embedding endpoint + model. */
  embeddingConfigured: boolean
  /** 'pgvector' when pgvector extension & `session_digest_entry.embedding` exist; otherwise 'builtin'. */
  vectorEngine: 'pgvector' | 'builtin'
  /** False until the user explicitly saves settings; gateway auto-sync respects user choices once true. */
  userConfigured: boolean
  updatedAt: number
}

export interface ResolvedDigestAiConfig {
  llmEnabled: boolean
  llmProtocol: DigestLlmProtocol
  llmBaseUrl: string
  llmApiKey: string
  llmModel: string
  availableModels: string[]
  embeddingEnabled: boolean
  embeddingBaseUrl: string
  embeddingApiKey: string
  embeddingModel: string
  userConfigured: boolean
  updatedAt: number
}

export interface DigestSettingsPatch {
  llmEnabled?: boolean | undefined
  llmProtocol?: DigestLlmProtocol | undefined
  llmBaseUrl?: string | null | undefined
  llmApiKey?: string | null | undefined
  llmModel?: string | null | undefined
  availableModels?: string[] | undefined
  embeddingEnabled?: boolean | undefined
  embeddingBaseUrl?: string | null | undefined
  embeddingApiKey?: string | null | undefined
  embeddingModel?: string | null | undefined
}

export interface GatewaySyncInput {
  protocol: DigestLlmProtocol
  baseUrl: string
  apiKey?: string | undefined
  primaryModel?: string | undefined
  models?: string[] | undefined
}

interface DigestSettingsRow {
  llm_enabled: boolean
  llm_protocol: string
  llm_base_url: string | null
  llm_api_key_enc: string | null
  llm_model: string | null
  available_models: unknown
  embedding_enabled: boolean
  embedding_base_url: string | null
  embedding_api_key_enc: string | null
  embedding_model: string | null
  updated_at: string | number
}

function normalizeUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed === '' ? null : trimmed
}

function normalizeModel(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed === '' ? null : trimmed.slice(0, 200)
}

function normalizeModelList(models: unknown, extra?: string | null): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (m: unknown): void => {
    if (typeof m !== 'string') return
    const clean = m.trim()
    if (!clean || clean.length > 200 || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  if (Array.isArray(models)) {
    for (const m of models) push(m)
  }
  if (extra) push(extra)
  return out.slice(0, 128)
}

/**
 * Pick the cheapest / fastest suitable summarization model strictly from the user's own configured gateway models.
 * Never invents or hardcodes a model ID that is absent from `models` / `primaryModel`.
 */
export function pickDefaultCheapModel(models: readonly string[], primaryModel?: string | null): string | null {
  const candidates = normalizeModelList(models, primaryModel)
  if (candidates.length === 0) return null

  // 1. DeepSeek explicitly fast/flash/lite non-reasoner models (e.g. deepseek-v4.1-flash)
  const dsFlash = candidates.find((m) => /deepseek/i.test(m) && !/reasoner|r1|thinking/i.test(m) && /(flash|lite|mini|nano|fast|small|turbo)/i.test(m))
  if (dsFlash) return dsFlash
  // 2. DeepSeek chat / general non-reasoner models (e.g. deepseek-chat, deepseek-v3, deepseek-v4)
  const dsChat = candidates.find((m) => /deepseek/i.test(m) && !/reasoner|r1|thinking/i.test(m) && /(chat|v3|v4)/i.test(m))
  if (dsChat) return dsChat
  const dsNonReasoner = candidates.find((m) => /deepseek/i.test(m) && !/reasoner|r1|thinking/i.test(m))
  if (dsNonReasoner) return dsNonReasoner

  // 2. Fast/economical tier from any provider (flash, mini, haiku, nano, lite, turbo)
  const fastTier = candidates.find((m) => !/reasoner|thinking/i.test(m) && /(flash|mini|haiku|nano|lite|turbo|fast|small)/i.test(m))
  if (fastTier) return fastTier

  // 3. Any DeepSeek model
  const anyDs = candidates.find((m) => /deepseek/i.test(m))
  if (anyDs) return anyDs

  // 4. Primary configured model, else first model in gateway list
  const primary = normalizeModel(primaryModel)
  if (primary && candidates.includes(primary)) return primary
  return candidates[0] ?? null
}

/** Probe whether the pgvector extension is active AND `session_digest_entry.embedding` column exists. */
export async function detectDigestPgvectorReady(db: Db): Promise<boolean> {
  try {
    const ext = await db.query(`SELECT 1 FROM pg_extension WHERE extname = 'vector' LIMIT 1`)
    if ((ext.rowCount ?? 0) === 0) return false
    const col = await db.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'session_digest_entry' AND column_name = 'embedding' LIMIT 1`,
    )
    return (col.rowCount ?? 0) > 0
  } catch {
    return false
  }
}

export class DigestAiSettingsStore {
  private readonly db: Db
  private readonly vault: SecretVault
  private readonly cfg: Partial<Config> | undefined
  private readonly pgvectorEnabled: boolean
  private readonly now: () => number
  private cachedPgvectorReady: boolean | undefined

  constructor(opts: {
    db: Db
    vault?: SecretVault | undefined
    cfg?: Partial<Config> | undefined
    pgvectorEnabled?: boolean | undefined
    now?: (() => number) | undefined
  }) {
    this.db = opts.db
    this.vault = opts.vault ?? SecretVault.ephemeral()
    this.cfg = opts.cfg
    this.pgvectorEnabled = opts.pgvectorEnabled ?? Boolean(opts.cfg?.AA_PGVECTOR)
    this.now = opts.now ?? Date.now
  }

  private decryptKey(enc: string | null | undefined): string {
    if (!enc) return ''
    try {
      const obj = this.vault.decryptJson(enc)
      return typeof obj['apiKey'] === 'string' ? obj['apiKey'] : ''
    } catch {
      return ''
    }
  }

  private encryptKey(raw: string): string {
    return this.vault.encryptJson({ apiKey: raw })
  }

  private async readRow(): Promise<DigestSettingsRow> {
    const r = await this.db.query<DigestSettingsRow>(
      `SELECT llm_enabled, llm_protocol, llm_base_url, llm_api_key_enc, llm_model, available_models,
              embedding_enabled, embedding_base_url, embedding_api_key_enc, embedding_model, updated_at
         FROM digest_settings WHERE id = 1`,
    )
    if (r.rows[0]) return r.rows[0]
    await this.db.query(`INSERT INTO digest_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`)
    return {
      llm_enabled: false,
      llm_protocol: 'openai',
      llm_base_url: null,
      llm_api_key_enc: null,
      llm_model: null,
      available_models: [],
      embedding_enabled: false,
      embedding_base_url: null,
      embedding_api_key_enc: null,
      embedding_model: null,
      updated_at: 0,
    }
  }

  async isPgvectorReady(): Promise<boolean> {
    if (!this.pgvectorEnabled) return false
    if (this.cachedPgvectorReady !== undefined) return this.cachedPgvectorReady
    this.cachedPgvectorReady = await detectDigestPgvectorReady(this.db)
    return this.cachedPgvectorReady
  }

  async resolve(): Promise<ResolvedDigestAiConfig> {
    const row = await this.readRow()
    const updatedAt = Number(row.updated_at) || 0
    const protocol: DigestLlmProtocol = row.llm_protocol === 'anthropic' ? 'anthropic' : 'openai'

    const dbLlmUrl = normalizeUrl(row.llm_base_url)
    const dbLlmKey = this.decryptKey(row.llm_api_key_enc)
    const dbLlmModel = normalizeModel(row.llm_model)
    const envLlmUrl = normalizeUrl(this.cfg?.AA_LLM_BASE_URL)
    const envLlmKey = (this.cfg?.AA_LLM_API_KEY ?? '').trim()
    const envLlmModel = envLlmUrl && envLlmKey ? normalizeModel(this.cfg?.AA_LLM_MODEL) : null

    const llmBaseUrl = dbLlmUrl ?? envLlmUrl ?? ''
    const llmApiKey = dbLlmKey || envLlmKey
    const llmModel = dbLlmModel ?? envLlmModel ?? ''
    const availableModels = normalizeModelList(row.available_models, llmModel || null)

    const dbEmbedUrl = normalizeUrl(row.embedding_base_url)
    const dbEmbedKey = this.decryptKey(row.embedding_api_key_enc)
    const dbEmbedModel = normalizeModel(row.embedding_model)
    const envEmbedUrl = normalizeUrl(this.cfg?.AA_EMBED_URL)
    const envEmbedKey = (this.cfg?.AA_EMBED_API_KEY ?? '').trim()
    const envEmbedModel = normalizeModel(this.cfg?.AA_EMBED_MODEL)

    // For OpenAI-compatible gateways, fall back to the main gateway URL/key when dedicated embedding credentials are omitted.
    const fallbackEmbedUrl = protocol === 'openai' ? llmBaseUrl : (envLlmUrl ?? '')
    const fallbackEmbedKey = protocol === 'openai' ? llmApiKey : envLlmKey

    const embeddingBaseUrl = dbEmbedUrl ?? envEmbedUrl ?? fallbackEmbedUrl
    const embeddingApiKey = dbEmbedKey || envEmbedKey || fallbackEmbedKey
    const embeddingModel = dbEmbedModel ?? envEmbedModel ?? ''

    // If user hasn't explicitly configured settings yet, honor explicit AA_EMBED_URL + AA_EMBED_MODEL env configuration.
    const envEmbedAuto = updatedAt === 0 && Boolean(envEmbedUrl && (envEmbedKey || envLlmKey) && envEmbedModel)
    const embeddingEnabled = row.embedding_enabled || envEmbedAuto

    return {
      llmEnabled: row.llm_enabled,
      llmProtocol: protocol,
      llmBaseUrl,
      llmApiKey,
      llmModel,
      availableModels,
      embeddingEnabled,
      embeddingBaseUrl,
      embeddingApiKey,
      embeddingModel,
      userConfigured: updatedAt > 0,
      updatedAt,
    }
  }

  async getPublic(hasExternalEmbedder = false): Promise<PublicDigestAiSettings> {
    const resolved = await this.resolve()
    const row = await this.readRow()
    const pgReady = await this.isPgvectorReady()
    const embeddingConfigured = hasExternalEmbedder || Boolean(resolved.embeddingBaseUrl && resolved.embeddingApiKey && resolved.embeddingModel)
    return {
      llmEnabled: resolved.llmEnabled,
      llmProtocol: resolved.llmProtocol,
      llmBaseUrl: resolved.llmBaseUrl || null,
      llmHasApiKey: resolved.llmApiKey !== '',
      llmApiKeyHint: maskApiKey(resolved.llmApiKey),
      llmModel: resolved.llmModel || null,
      availableModels: resolved.availableModels,
      embeddingEnabled: resolved.embeddingEnabled,
      embeddingBaseUrl: normalizeUrl(row.embedding_base_url) ?? normalizeUrl(this.cfg?.AA_EMBED_URL) ?? null,
      embeddingHasApiKey: Boolean(this.decryptKey(row.embedding_api_key_enc) || this.cfg?.AA_EMBED_API_KEY || (resolved.llmProtocol === 'openai' && resolved.llmApiKey)),
      embeddingApiKeyHint: maskApiKey(this.decryptKey(row.embedding_api_key_enc) || this.cfg?.AA_EMBED_API_KEY || (resolved.llmProtocol === 'openai' ? resolved.llmApiKey : '')),
      embeddingModel: resolved.embeddingModel || null,
      embeddingConfigured,
      vectorEngine: pgReady ? 'pgvector' : 'builtin',
      userConfigured: resolved.userConfigured,
      updatedAt: resolved.updatedAt,
    }
  }

  async update(patch: DigestSettingsPatch, hasExternalEmbedder = false): Promise<PublicDigestAiSettings> {
    const cur = await this.readRow()
    const llmEnabled = patch.llmEnabled !== undefined ? patch.llmEnabled : cur.llm_enabled
    const llmProtocol: DigestLlmProtocol = patch.llmProtocol !== undefined
      ? patch.llmProtocol
      : (cur.llm_protocol === 'anthropic' ? 'anthropic' : 'openai')
    const llmBaseUrl = patch.llmBaseUrl !== undefined ? normalizeUrl(patch.llmBaseUrl) : cur.llm_base_url
    const llmApiKeyEnc = patch.llmApiKey === undefined
      ? cur.llm_api_key_enc
      : (patch.llmApiKey === null || patch.llmApiKey.trim() === '' ? null : this.encryptKey(patch.llmApiKey.trim()))
    const llmModel = patch.llmModel !== undefined ? normalizeModel(patch.llmModel) : cur.llm_model
    const availableModels = patch.availableModels !== undefined
      ? normalizeModelList(patch.availableModels, llmModel)
      : normalizeModelList(cur.available_models, llmModel)

    const embeddingEnabled = patch.embeddingEnabled !== undefined ? patch.embeddingEnabled : cur.embedding_enabled
    const embeddingBaseUrl = patch.embeddingBaseUrl !== undefined ? normalizeUrl(patch.embeddingBaseUrl) : cur.embedding_base_url
    const embeddingApiKeyEnc = patch.embeddingApiKey === undefined
      ? cur.embedding_api_key_enc
      : (patch.embeddingApiKey === null || patch.embeddingApiKey.trim() === '' ? null : this.encryptKey(patch.embeddingApiKey.trim()))
    const embeddingModel = patch.embeddingModel !== undefined ? normalizeModel(patch.embeddingModel) : cur.embedding_model

    const updatedAt = Math.max(1, this.now())
    await this.db.query(
      `INSERT INTO digest_settings (
         id, llm_enabled, llm_protocol, llm_base_url, llm_api_key_enc, llm_model, available_models,
         embedding_enabled, embedding_base_url, embedding_api_key_enc, embedding_model, updated_at
       ) VALUES (1, $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         llm_enabled = EXCLUDED.llm_enabled,
         llm_protocol = EXCLUDED.llm_protocol,
         llm_base_url = EXCLUDED.llm_base_url,
         llm_api_key_enc = EXCLUDED.llm_api_key_enc,
         llm_model = EXCLUDED.llm_model,
         available_models = EXCLUDED.available_models,
         embedding_enabled = EXCLUDED.embedding_enabled,
         embedding_base_url = EXCLUDED.embedding_base_url,
         embedding_api_key_enc = EXCLUDED.embedding_api_key_enc,
         embedding_model = EXCLUDED.embedding_model,
         updated_at = EXCLUDED.updated_at`,
      [
        llmEnabled,
        llmProtocol,
        llmBaseUrl,
        llmApiKeyEnc,
        llmModel,
        JSON.stringify(availableModels),
        embeddingEnabled,
        embeddingBaseUrl,
        embeddingApiKeyEnc,
        embeddingModel,
        updatedAt,
      ],
    )
    return this.getPublic(hasExternalEmbedder)
  }

  /**
   * Sync the user's configured model gateway (from Desktop setup or admin config) into `digest_settings`.
   * - Before any explicit manual save (`updated_at === 0`): populates gateway URL/protocol/key/models,
   *   auto-selects a cheap/fast model from the user's gateway model list, and enables async AI summarization
   *   when credentials + model are present, while leaving `updated_at = 0`.
   * - After the user has explicitly saved settings (`updated_at > 0`): NEVER overrides `llm_enabled` or a
   *   user-selected `llm_model`, only refreshes `available_models` and keeps matching gateway credentials fresh.
   */
  async syncFromGateway(input: GatewaySyncInput, hasExternalEmbedder = false): Promise<PublicDigestAiSettings> {
    const cur = await this.readRow()
    const updatedAt = Number(cur.updated_at) || 0
    const userConfigured = updatedAt > 0
    const cleanUrl = normalizeUrl(input.baseUrl)
    const cleanKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    const cleanModels = normalizeModelList(input.models, input.primaryModel)

    let nextProtocol: DigestLlmProtocol = cur.llm_protocol === 'anthropic' ? 'anthropic' : 'openai'
    let nextUrl = cur.llm_base_url
    let nextKeyEnc = cur.llm_api_key_enc
    let nextModel = cur.llm_model
    let nextEnabled = cur.llm_enabled

    if (!userConfigured) {
      nextProtocol = input.protocol
      if (cleanUrl) nextUrl = cleanUrl
      if (cleanKey) nextKeyEnc = this.encryptKey(cleanKey)
      const picked = pickDefaultCheapModel(cleanModels, input.primaryModel)
      if (nextModel && cleanModels.includes(nextModel)) {
        // Keep previously synced choice if still present in gateway models
      } else if (picked) {
        nextModel = picked
      }
      const hasEffectiveKey = Boolean(cleanKey || this.decryptKey(nextKeyEnc))
      nextEnabled = Boolean(nextUrl && hasEffectiveKey && nextModel)
    } else {
      // User already saved preferences: preserve `llm_enabled` and explicit `llm_model`.
      const curUrlNorm = normalizeUrl(cur.llm_base_url)
      if (!curUrlNorm && cleanUrl) {
        nextUrl = cleanUrl
        nextProtocol = input.protocol
      }
      if (cleanKey && (!cur.llm_api_key_enc || !curUrlNorm || curUrlNorm === cleanUrl)) {
        nextKeyEnc = this.encryptKey(cleanKey)
        if (!curUrlNorm || curUrlNorm === cleanUrl) nextProtocol = input.protocol
      }
      if (!nextModel) {
        nextModel = pickDefaultCheapModel(cleanModels, input.primaryModel)
      }
    }

    const mergedModels = cleanModels.length > 0
      ? normalizeModelList(cleanModels, nextModel)
      : normalizeModelList(cur.available_models, nextModel)

    await this.db.query(
      `INSERT INTO digest_settings (
         id, llm_enabled, llm_protocol, llm_base_url, llm_api_key_enc, llm_model, available_models,
         embedding_enabled, embedding_base_url, embedding_api_key_enc, embedding_model, updated_at
       ) VALUES (1, $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         llm_enabled = EXCLUDED.llm_enabled,
         llm_protocol = EXCLUDED.llm_protocol,
         llm_base_url = EXCLUDED.llm_base_url,
         llm_api_key_enc = EXCLUDED.llm_api_key_enc,
         llm_model = EXCLUDED.llm_model,
         available_models = EXCLUDED.available_models`,
      [
        nextEnabled,
        nextProtocol,
        nextUrl,
        nextKeyEnc,
        nextModel,
        JSON.stringify(mergedModels),
        cur.embedding_enabled,
        cur.embedding_base_url,
        cur.embedding_api_key_enc,
        cur.embedding_model,
        updatedAt,
      ],
    )
    return this.getPublic(hasExternalEmbedder)
  }
}

// ── Multi-protocol Gateway Summary Client (OpenAI + Anthropic) ──────────────────────────────────────────────

export interface SummaryTurnInput {
  turn: number
  querySummary: string | null
  replySummary: string | null
  outcome: string
  files?: string[] | undefined
}

export interface SessionSummaryInput {
  title: string | null
  existingRollingSummary: string | null
  compressedPrefix: string | null
  recentTurns: SummaryTurnInput[]
  totalTurns: number
}

export interface SessionSummaryResult {
  briefSummary: string
  rollingSummary: string
  model: string
}

export interface GatewaySummaryUsage {
  model: string
  tokensIn: number
  tokensOut: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
}

export interface GatewaySummaryOptions {
  protocol: DigestLlmProtocol
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs?: number | undefined
  fetch?: typeof fetch | undefined
  onUsage?: ((usage: GatewaySummaryUsage) => void | Promise<void>) | undefined
}

const SUMMARY_SYSTEM_PROMPT = [
  'You maintain compact memory summaries for an AI coding assistant session.',
  'Reply with ONE strict JSON object and nothing else: {"briefSummary": string, "rollingSummary": string}.',
  `Rules:`,
  `- briefSummary: <= ${String(SUPER_AGENT_BRIEF_MAX_CHARS)} chars, single concise line summarizing the main goal + latest status/outcome. No markdown headers or newlines.`,
  `- rollingSummary: <= 1400 chars, compact structured text covering: Goal / Key Decisions & Progress / Modified Files (if any) / Current Status & Next Step.`,
  `- Match the primary language used in the session (Chinese or English).`,
  `- Never invent facts or include secrets/tokens.`,
].join('\n')

function extractResponsesApiText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return ''
  const p = payload as { output_text?: unknown; output?: unknown[] }
  if (typeof p.output_text === 'string' && p.output_text.trim()) return p.output_text
  if (!Array.isArray(p.output)) return ''
  const chunks: string[] = []
  for (const item of p.output) {
    if (!item || typeof item !== 'object') continue
    const content = (item as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const text = (part as { text?: unknown }).text
      if (typeof text === 'string' && text.trim()) chunks.push(text)
    }
  }
  return chunks.join('\n')
}

export class GatewaySummaryClient {
  readonly configured: boolean
  readonly protocol: DigestLlmProtocol
  readonly model: string
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly timeoutMs: number
  private readonly f: typeof fetch
  private readonly onUsage: ((usage: GatewaySummaryUsage) => void | Promise<void>) | undefined

  constructor(opts: GatewaySummaryOptions) {
    this.protocol = opts.protocol
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '')
    this.apiKey = opts.apiKey
    this.model = opts.model
    this.timeoutMs = opts.timeoutMs ?? 20_000
    this.f = opts.fetch ?? fetch
    this.onUsage = opts.onUsage
    this.configured = this.baseUrl !== '' && this.apiKey !== '' && this.model !== ''
  }

  private emitUsage(usage: GatewaySummaryUsage): void {
    if (!this.onUsage) return
    if (usage.tokensIn + usage.tokensOut + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) <= 0) return
    try {
      void Promise.resolve(this.onUsage(usage)).catch(() => undefined)
    } catch {
      // Fail-open
    }
  }

  async completePrompt(systemPrompt: string, userPrompt: string, maxTokens = 1200): Promise<{ text: string; model: string }> {
    return this.completeText(systemPrompt, userPrompt, Math.max(128, Math.min(4000, Math.floor(maxTokens))))
  }

  private async completeText(systemPrompt: string, userPrompt: string, maxTokens: number): Promise<{ text: string; model: string }> {
    if (!this.configured) throw new Error('summary model is not configured')
    if (this.protocol === 'anthropic') {
      return this.completeAnthropic(systemPrompt, userPrompt, maxTokens)
    }
    return this.completeOpenAi(systemPrompt, userPrompt, maxTokens)
  }

  private async completeAnthropic(systemPrompt: string, userPrompt: string, maxTokens: number): Promise<{ text: string; model: string }> {
    const endpoint = /\/v\d+$/i.test(this.baseUrl) ? `${this.baseUrl}/messages` : `${this.baseUrl}/v1/messages`
    const payload = JSON.stringify({
      model: this.model,
      max_tokens: maxTokens,
      temperature: 0.1,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    })
    const headerVariants: Record<string, string>[] = [
      { 'content-type': 'application/json', 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' },
      { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}`, 'anthropic-version': '2023-06-01' },
    ]
    let res!: Response
    for (let idx = 0; idx < headerVariants.length; idx++) {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), this.timeoutMs)
      try {
        res = await this.f(endpoint, {
          method: 'POST',
          headers: headerVariants[idx]!,
          body: payload,
          signal: ac.signal,
        })
      } catch (e) {
        clearTimeout(timer)
        const aborted = (e as Error).name === 'AbortError'
        throw new Error(aborted ? 'summary model timed out' : `summary model transport failed: ${(e as Error).message}`)
      }
      clearTimeout(timer)
      if ((res.status === 401 || res.status === 403) && idx < headerVariants.length - 1) {
        await res.body?.cancel().catch(() => {})
        continue
      }
      break
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`summary model HTTP ${String(res.status)}${body ? ': ' + body.slice(0, 200) : ''}`)
    }
    const payloadJson = (await res.json().catch(() => null)) as {
      content?: { type?: string; text?: string }[]
      model?: string
      usage?: {
        input_tokens?: number
        output_tokens?: number
        cache_read_input_tokens?: number
        cache_creation_input_tokens?: number
      }
    } | null
    const text = Array.isArray(payloadJson?.content)
      ? payloadJson.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('\n').trim()
      : ''
    if (!text) throw new Error('anthropic summary response contained no text')
    const resolvedModel = typeof payloadJson?.model === 'string' && payloadJson.model ? payloadJson.model : this.model
    if (payloadJson?.usage) {
      const u = payloadJson.usage
      const cacheRead = Number(u.cache_read_input_tokens ?? 0) || 0
      const cacheWrite = Number(u.cache_creation_input_tokens ?? 0) || 0
      const rawIn = Number(u.input_tokens ?? 0) || 0
      const rawOut = Number(u.output_tokens ?? 0) || 0
      this.emitUsage({
        model: resolvedModel,
        tokensIn: rawIn + cacheRead + cacheWrite,
        tokensOut: rawOut,
        ...(cacheRead > 0 ? { cacheRead } : {}),
        ...(cacheWrite > 0 ? { cacheWrite } : {}),
      })
    }
    return { text, model: resolvedModel }
  }

  private async completeOpenAi(systemPrompt: string, userPrompt: string, maxTokens: number): Promise<{ text: string; model: string }> {
    let chatRes = await this.postOpenAi(`${this.baseUrl}/chat/completions`, {
      model: this.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.1,
      max_tokens: maxTokens,
    })

    if (chatRes.status === 400) {
      const errBody = await chatRes.text().catch(() => '')
      if (/max_completion_tokens|max_tokens|temperature/i.test(errBody)) {
        chatRes = await this.postOpenAi(`${this.baseUrl}/chat/completions`, {
          model: this.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          max_completion_tokens: maxTokens,
        })
      } else {
        throw new Error(`summary model HTTP 400${errBody ? ': ' + errBody.slice(0, 200) : ''}`)
      }
    }

    if (chatRes.status === 404 || chatRes.status === 405 || chatRes.status === 501) {
      // Fallback for Responses-API-only OpenAI gateways (matching desktop setup.cjs /responses check).
      const respRes = await this.postOpenAi(`${this.baseUrl}/responses`, {
        model: this.model,
        instructions: systemPrompt,
        input: userPrompt,
        max_output_tokens: maxTokens,
      })
      if (!respRes.ok) {
        const body = await respRes.text().catch(() => '')
        throw new Error(`summary model HTTP ${String(respRes.status)}${body ? ': ' + body.slice(0, 200) : ''}`)
      }
      const payload = (await respRes.json().catch(() => null)) as {
        model?: string
        usage?: {
          input_tokens?: number
          output_tokens?: number
          input_tokens_details?: { cached_tokens?: number }
          output_tokens_details?: { reasoning_tokens?: number }
        }
      } | null
      const text = extractResponsesApiText(payload).trim()
      if (!text) throw new Error('openai responses reply contained no text')
      const resolvedModel = typeof payload?.model === 'string' && payload.model ? payload.model : this.model
      if (payload?.usage) {
        const u = payload.usage
        const cacheRead = Number(u.input_tokens_details?.cached_tokens ?? 0) || 0
        const reasoning = Number(u.output_tokens_details?.reasoning_tokens ?? 0) || 0
        this.emitUsage({
          model: resolvedModel,
          tokensIn: Number(u.input_tokens ?? 0) || 0,
          tokensOut: Number(u.output_tokens ?? 0) || 0,
          ...(cacheRead > 0 ? { cacheRead } : {}),
          ...(reasoning > 0 ? { reasoning } : {}),
        })
      }
      return { text, model: resolvedModel }
    }

    if (!chatRes.ok) {
      const body = await chatRes.text().catch(() => '')
      throw new Error(`summary model HTTP ${String(chatRes.status)}${body ? ': ' + body.slice(0, 200) : ''}`)
    }
    const payload = (await chatRes.json().catch(() => null)) as {
      choices?: { message?: { content?: unknown } }[]
      model?: string
      usage?: {
        prompt_tokens?: number
        completion_tokens?: number
        prompt_tokens_details?: { cached_tokens?: number }
        completion_tokens_details?: { reasoning_tokens?: number }
      }
    } | null
    const content = payload?.choices?.[0]?.message?.content
    const text = typeof content === 'string' ? content.trim() : ''
    if (!text) throw new Error('openai chat reply contained no text')
    const resolvedModel = typeof payload?.model === 'string' && payload.model ? payload.model : this.model
    if (payload?.usage) {
      const u = payload.usage
      const cacheRead = Number(u.prompt_tokens_details?.cached_tokens ?? 0) || 0
      const reasoning = Number(u.completion_tokens_details?.reasoning_tokens ?? 0) || 0
      this.emitUsage({
        model: resolvedModel,
        tokensIn: Number(u.prompt_tokens ?? 0) || 0,
        tokensOut: Number(u.completion_tokens ?? 0) || 0,
        ...(cacheRead > 0 ? { cacheRead } : {}),
        ...(reasoning > 0 ? { reasoning } : {}),
      })
    }
    return { text, model: resolvedModel }
  }

  private async postOpenAi(url: string, body: Record<string, unknown>): Promise<Response> {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), this.timeoutMs)
    try {
      const res = await this.f(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      })
      clearTimeout(timer)
      return res
    } catch (e) {
      clearTimeout(timer)
      const aborted = (e as Error).name === 'AbortError'
      throw new Error(aborted ? 'summary model timed out' : `summary model transport failed: ${(e as Error).message}`)
    }
  }

  async completeJson(systemPrompt: string, userPrompt: string, maxTokens = 1_200): Promise<{ json: Record<string, unknown>; model: string }> {
    const { text, model } = await this.completeText(systemPrompt, userPrompt, maxTokens)
    const parsed = extractJson(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('summary model did not return a JSON object')
    }
    return { json: parsed as Record<string, unknown>, model }
  }

  async summarizeSession(input: SessionSummaryInput): Promise<SessionSummaryResult> {
    const lines: string[] = []
    if (input.title) lines.push(`Title: ${scrubText(input.title).text.slice(0, 200)}`)
    lines.push(`Total turns: ${String(input.totalTurns)}`)
    if (input.compressedPrefix) {
      lines.push(`Earlier compacted turns:\n${scrubText(input.compressedPrefix).text.slice(0, 1200)}`)
    } else if (input.existingRollingSummary) {
      lines.push(`Previous rolling summary:\n${scrubText(input.existingRollingSummary).text.slice(0, 1200)}`)
    }
    lines.push('Recent turns:')
    for (const t of input.recentTurns.slice(-8)) {
      const q = t.querySummary ? scrubText(t.querySummary).text.slice(0, 280) : '(none)'
      const r = t.replySummary ? scrubText(t.replySummary).text.slice(0, 420) : '(none)'
      const files = t.files && t.files.length > 0 ? ` [files: ${t.files.slice(0, 6).map((f) => scrubText(f).text).join(', ')}]` : ''
      lines.push(`- Turn #${String(t.turn + 1)} (${t.outcome}): User="${q}" -> Assistant="${r}"${files}`)
    }

    const userPrompt = lines.join('\n').slice(0, 6_000)
    const { text, model } = await this.completeText(SUMMARY_SYSTEM_PROMPT, userPrompt, 700)
    const parsed = extractJson(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('summary model did not return a JSON object')
    }
    const rec = parsed as Record<string, unknown>
    const rawBrief = typeof rec['briefSummary'] === 'string' ? rec['briefSummary'] : ''
    const rawRolling = typeof rec['rollingSummary'] === 'string' ? rec['rollingSummary'] : ''
    const cleanBrief = truncateText(scrubText(rawBrief).text.replace(/\s+/g, ' ').trim(), SUPER_AGENT_BRIEF_MAX_CHARS)
    const cleanRolling = truncateText(scrubText(rawRolling).text.trim(), 1_800)
    if (!cleanBrief && !cleanRolling) {
      throw new Error('summary model returned empty summaries')
    }
    return {
      briefSummary: cleanBrief || truncateText(cleanRolling.replace(/\s+/g, ' '), SUPER_AGENT_BRIEF_MAX_CHARS),
      rollingSummary: cleanRolling || cleanBrief,
      model,
    }
  }

  async testConnection(): Promise<{ ok: true; latencyMs: number; model: string; sample: string }> {
    const started = Date.now()
    const { text, model } = await this.completeText(
      'You are a concise health-check responder. Reply with JSON: {"ok":true,"note":"ready"}',
      'Ping',
      64,
    )
    return {
      ok: true,
      latencyMs: Date.now() - started,
      model,
      sample: truncateText(text.replace(/\s+/g, ' ').trim(), 120),
    }
  }
}

// ── Hybrid Vector Index & Search (pgvector + portable DOUBLE PRECISION[] cosine) ────────────────────────────

const MIN_VECTOR_SIMILARITY = 0.2

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!
    const bv = b[i]!
    dot += av * bv
    normA += av * av
    normB += bv * bv
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (!Number.isFinite(denom) || denom <= 0) return 0
  return dot / denom
}

export function hashEmbeddingText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32)
}

export function createEmbeddingClientFromConfig(
  cfg: ResolvedDigestAiConfig,
  fetchImpl?: typeof fetch,
  timeoutMs = 15_000,
): OpenAiEmbeddingClient {
  return new OpenAiEmbeddingClient({
    baseUrl: cfg.embeddingBaseUrl,
    apiKey: cfg.embeddingApiKey,
    model: cfg.embeddingModel,
    timeoutMs,
    fetch: fetchImpl,
  })
}

export interface VectorCandidateRow {
  id: number
  session_id: string
  turn: number
  turn_ref?: unknown
  query_origin: string | null
  query_text: string | null
  query_summary: string | null
  reply_text: string | null
  reply_summary: string | null
  reply_len: number
  reply_truncated: boolean
  outcome: string
  files_touched: { paths: string[]; total: number } | null
  tools_used: Record<string, number> | null
  started_at: number | null
  ended_at: number | null
  redacted: boolean
  source: string
  snippet?: string
  rank?: number
}

export interface DigestVectorIndexOpts {
  db: Db
  embedder: EmbeddingClient
  pgvectorReady: boolean
  log?: Log | undefined
}

/**
 * Index the head summary and recent un-embedded entries of a `normal`-privacy session.
 * Writes `embedding_vec` (portable DOUBLE PRECISION[]) always, and also `embedding` (`vector`) when pgvector is active.
 */
export async function indexSessionEmbeddings(sessionId: string, opts: DigestVectorIndexOpts): Promise<number> {
  if (!opts.embedder.configured) return 0
  const head = (await opts.db.query<{
    session_id: string
    privacy: string
    title: string | null
    brief_summary: string | null
    rolling_summary: string | null
    topics: string[] | null
    embedding_model: string | null
    embedding_hash: string | null
  }>(
    `SELECT session_id, privacy, title, brief_summary, rolling_summary, topics, embedding_model, embedding_hash
       FROM session_digest_head WHERE session_id = $1`,
    [sessionId],
  )).rows[0]
  if (!head || head.privacy !== 'normal') return 0

  const entries = (await opts.db.query<{
    id: number
    turn: number
    query_summary: string | null
    query_text: string | null
    reply_summary: string | null
    reply_text: string | null
    embedding_model: string | null
    embedding_hash: string | null
  }>(
    `SELECT id, turn, query_summary, query_text, reply_summary, reply_text, embedding_model, embedding_hash
       FROM session_digest_entry
      WHERE session_id = $1
      ORDER BY turn DESC
      LIMIT 16`,
    [sessionId],
  )).rows

  type PendingItem =
    | { kind: 'head'; text: string; hash: string }
    | { kind: 'entry'; id: number; text: string; hash: string }

  const pending: PendingItem[] = []

  const headParts = [
    head.title ? `Title: ${head.title}` : '',
    head.brief_summary ?? '',
    head.rolling_summary ?? '',
    Array.isArray(head.topics) && head.topics.length > 0 ? `Topics: ${head.topics.join(', ')}` : '',
  ].filter(Boolean)
  const headText = scrubText(headParts.join('\n')).text.trim().slice(0, 4_000)
  if (headText) {
    const hash = hashEmbeddingText(headText)
    if (head.embedding_hash !== hash || head.embedding_model !== opts.embedder.model) {
      pending.push({ kind: 'head', text: headText, hash })
    }
  }

  for (const e of entries) {
    const qPart = e.query_summary || e.query_text || ''
    const rPart = e.reply_summary || e.reply_text || ''
    const text = scrubText(`${qPart}\n${rPart}`).text.trim().slice(0, 4_000)
    if (!text) continue
    const hash = hashEmbeddingText(text)
    if (e.embedding_hash !== hash || e.embedding_model !== opts.embedder.model) {
      pending.push({ kind: 'entry', id: Number(e.id), text, hash })
    }
  }

  if (pending.length === 0) return 0
  const batch = pending.slice(0, 16)
  const vectors = await opts.embedder.embed(batch.map((b) => b.text))
  if (vectors.length !== batch.length) return 0

  let written = 0
  for (let i = 0; i < batch.length; i++) {
    const item = batch[i]!
    const vec = vectors[i]
    if (!vec || vec.length === 0) continue
    if (item.kind === 'head') {
      await opts.db.query(
        `UPDATE session_digest_head
            SET embedding_vec = $2::double precision[], embedding_model = $3, embedding_hash = $4
          WHERE session_id = $1 AND privacy = 'normal'`,
        [sessionId, vec, opts.embedder.model, item.hash],
      )
      written++
    } else if (opts.pgvectorReady) {
      const lit = vectorLiteral(vec)
      await opts.db.query(
        `UPDATE session_digest_entry
            SET embedding_vec = $2::double precision[], embedding = $3::vector, embedding_model = $4, embedding_hash = $5
          WHERE id = $1`,
        [item.id, vec, lit, opts.embedder.model, item.hash],
      )
      written++
    } else {
      await opts.db.query(
        `UPDATE session_digest_entry
            SET embedding_vec = $2::double precision[], embedding_model = $3, embedding_hash = $4
          WHERE id = $1`,
        [item.id, vec, opts.embedder.model, item.hash],
      )
      written++
    }
  }
  return written
}

/**
 * Run vector similarity search over `session_digest_entry` (native pgvector `<=>` when ready, else portable
 * `DOUBLE PRECISION[]` cosine similarity). Caller passes `whereSql` / `whereArgs` already enforcing privacy & scope.
 */
export async function searchDigestVectors(opts: {
  db: Db
  embedder: EmbeddingClient
  pgvectorReady: boolean
  queryText: string
  entryCols: string
  whereSql: string
  whereArgs: unknown[]
  since?: number | undefined
  limit: number
}): Promise<{ row: VectorCandidateRow; score: number }[]> {
  if (!opts.embedder.configured) return []
  const vecs = await opts.embedder.embed([opts.queryText.slice(0, 2_000)])
  const queryVec = vecs[0]
  if (!queryVec || queryVec.length === 0) return []

  const maxCandidates = Math.max(opts.limit * 10, 40)

  if (opts.pgvectorReady) {
    const args = [...opts.whereArgs]
    const lit = vectorLiteral(queryVec)
    args.push(lit)
    const vecParam = `$${String(args.length)}`
    let extra = ''
    if (opts.since !== undefined) {
      args.push(opts.since)
      extra = ` AND COALESCE(e.ended_at, 0) >= $${String(args.length)}`
    }
    args.push(maxCandidates)
    const limParam = `$${String(args.length)}`
    const rows = (await opts.db.query<VectorCandidateRow & { sim: number }>(
      `SELECT ${opts.entryCols}, (1 - (e.embedding <=> ${vecParam}::vector))::float8 AS sim
         FROM session_digest_entry e
         JOIN session_digest_head h ON h.session_id = e.session_id
         JOIN sessions s ON s.id = e.session_id
        WHERE e.embedding IS NOT NULL AND ${opts.whereSql}${extra}
        ORDER BY e.embedding <=> ${vecParam}::vector ASC, e.ended_at DESC NULLS LAST
        LIMIT ${limParam}`,
      args,
    )).rows
    const hits = rows
      .filter((r) => Number.isFinite(r.sim) && r.sim >= MIN_VECTOR_SIMILARITY)
      .map((r) => ({ row: r, score: Number(r.sim) }))
    if (hits.length > 0) return hits
  }

  // Portable DOUBLE PRECISION[] cosine search (works on embedded-postgres and any PG without pgvector)
  const args = [...opts.whereArgs]
  let extra = ''
  if (opts.since !== undefined) {
    args.push(opts.since)
    extra = ` AND COALESCE(e.ended_at, 0) >= $${String(args.length)}`
  }
  args.push(800)
  const limParam = `$${String(args.length)}`
  const rows = (await opts.db.query<VectorCandidateRow & { embedding_vec: number[] | null }>(
    `SELECT ${opts.entryCols}, e.embedding_vec
       FROM session_digest_entry e
       JOIN session_digest_head h ON h.session_id = e.session_id
       JOIN sessions s ON s.id = e.session_id
      WHERE e.embedding_vec IS NOT NULL AND ${opts.whereSql}${extra}
      ORDER BY e.ended_at DESC NULLS LAST
      LIMIT ${limParam}`,
    args,
  )).rows

  const scored: { row: VectorCandidateRow; score: number }[] = []
  for (const r of rows) {
    if (!Array.isArray(r.embedding_vec) || r.embedding_vec.length !== queryVec.length) continue
    const sim = cosineSimilarity(queryVec, r.embedding_vec)
    if (sim >= MIN_VECTOR_SIMILARITY) {
      const { embedding_vec: _drop, ...cleanRow } = r
      scored.push({ row: cleanRow, score: sim })
    }
  }
  scored.sort((a, b) => b.score - a.score || (Number(b.row.ended_at ?? 0) - Number(a.row.ended_at ?? 0)))
  return scored.slice(0, maxCandidates)
}

/** Reciprocal Rank Fusion (RRF) across ranked candidate lists (e.g. FTS + vector semantic hits). */
export function fuseRrf<T>(lists: readonly (readonly { key: string; item: T }[])[], k = 60): { item: T; score: number }[] {
  const scores = new Map<string, { item: T; score: number }>()
  for (const list of lists) {
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!
      const contrib = 1 / (k + i + 1)
      const prev = scores.get(entry.key)
      if (prev) prev.score += contrib
      else scores.set(entry.key, { item: entry.item, score: contrib })
    }
  }
  return [...scores.values()].sort((a, b) => b.score - a.score)
}
