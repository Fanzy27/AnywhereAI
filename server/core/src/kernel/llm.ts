/**
 * Minimal OpenAI-compatible JSON chat client shared by kernel and plugin workers (extraction, memory AI, etc.).
 * No SDK dependency: one POST /chat/completions, JSON-only replies, bounded time and size. When no model is
 * configured the client reports `configured: false` instead of pretending to analyse.
 */
export type LlmFetch = typeof fetch

export interface LlmOptions {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs?: number
  maxTokens?: number
  fetch?: LlmFetch
}

export interface LlmMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface LlmReply { json: unknown; tokensIn: number; tokensOut: number; model: string }

export class LlmError extends Error {
  readonly code: string
  readonly retryable: boolean
  constructor(code: string, message: string, retryable: boolean) { super(message); this.name = 'LlmError'; this.code = code; this.retryable = retryable }
}

const stripOuterFence = (s: string): string => {
  const trimmed = s.trim()
  const m = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed)
  return m?.[1] !== undefined ? m[1].trim() : trimmed
}

/** First balanced JSON object/array inside arbitrary text (models occasionally add a sentence around the JSON). */
export function extractJson(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed === '') throw new LlmError('E_INTERNAL', 'model reply contains no JSON', true)
  // Try raw JSON first so markdown code fences (` ``` `) embedded inside JSON string values are never mangled.
  try { return JSON.parse(trimmed) } catch { /* fall through */ }
  const s = stripOuterFence(trimmed)
  if (s !== trimmed) {
    try { return JSON.parse(s) } catch { /* fall through */ }
  }
  const start = s.search(/[[{]/)
  if (start < 0) throw new LlmError('E_INTERNAL', 'model reply contains no JSON', true)
  const open = s[start] as string
  const close = open === '{' ? '}' : ']'
  let depth = 0, inStr = false, esc = false
  for (let i = start; i < s.length; i++) {
    const ch = s[i] as string
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue }
    if (ch === '"') { inStr = true; continue }
    if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1))
        } catch (e) {
          throw new LlmError('E_INTERNAL', `invalid JSON in model reply: ${(e as Error).message}`, true)
        }
      }
    }
  }
  throw new LlmError('E_INTERNAL', 'unterminated JSON in model reply', true)
}

export class LlmClient {
  readonly model: string
  readonly configured: boolean
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly timeoutMs: number
  private readonly maxTokens: number
  private readonly f: LlmFetch

  constructor(o: LlmOptions) {
    this.baseUrl = o.baseUrl.replace(/\/+$/, '')
    this.apiKey = o.apiKey
    this.model = o.model
    this.timeoutMs = o.timeoutMs ?? 120_000
    this.maxTokens = o.maxTokens ?? 4_000
    this.f = o.fetch ?? fetch
    this.configured = this.baseUrl !== '' && this.apiKey !== '' && this.model !== ''
  }

  /** One JSON-returning completion. Throws `LlmError` (retryable when the failure can plausibly succeed later). */
  async json(messages: LlmMessage[], o: { model?: string; maxTokens?: number; temperature?: number } = {}): Promise<LlmReply> {
    if (!this.configured) throw new LlmError('E_ANALYSIS_UNAVAILABLE', 'no model configured', false)
    const model = o.model ?? this.model
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), this.timeoutMs)
    let payload: { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[]; usage?: { prompt_tokens?: number; completion_tokens?: number }; model?: string } | null
    try {
      let res: Response
      try {
        res = await this.f(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify({
            model, messages, temperature: o.temperature ?? 0.1, max_tokens: o.maxTokens ?? this.maxTokens,
            response_format: { type: 'json_object' },
          }),
          signal: ac.signal,
        })
      } catch (e) {
        const aborted = (e as Error).name === 'AbortError' || ac.signal.aborted
        throw new LlmError(aborted ? 'E_TIMEOUT' : 'E_ANALYSIS_UNAVAILABLE', aborted ? 'model call timed out' : `model transport failed: ${(e as Error).message}`, true)
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        throw new LlmError('E_ANALYSIS_UNAVAILABLE', `model HTTP ${String(res.status)}${body ? ': ' + body.slice(0, 300) : ''}`, res.status === 408 || res.status === 429 || res.status >= 500)
      }
      try {
        payload = (await res.json()) as { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[]; usage?: { prompt_tokens?: number; completion_tokens?: number }; model?: string } | null
      } catch (e) {
        const aborted = (e as Error).name === 'AbortError' || ac.signal.aborted
        if (aborted) throw new LlmError('E_TIMEOUT', 'model call timed out while reading response body', true)
        payload = null
      }
    } finally {
      clearTimeout(timer)
    }
    const choice = payload?.choices?.[0]
    const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined
    const content = choice?.message?.content
    if (typeof content !== 'string' || content.trim() === '') {
      if (finishReason === 'length') throw new LlmError('E_INTERNAL', 'model reply truncated (finish_reason=length)', true)
      throw new LlmError('E_INTERNAL', 'model reply has no content', true)
    }
    let json: unknown
    try {
      json = extractJson(content)
    } catch (e) {
      if (finishReason === 'length' && e instanceof LlmError) {
        throw new LlmError('E_INTERNAL', 'model reply truncated before closing JSON (finish_reason=length)', true)
      }
      throw e
    }
    return {
      json,
      tokensIn: Number(payload?.usage?.prompt_tokens ?? 0) || 0,
      tokensOut: Number(payload?.usage?.completion_tokens ?? 0) || 0,
      model: payload?.model ?? model,
    }
  }

  /** Plain-text completion helper for lightweight plugin AI assist (`host.ai.assist`). */
  async text(
    messages: LlmMessage[],
    o: { model?: string; maxTokens?: number; temperature?: number } = {},
  ): Promise<{ text: string; tokensIn: number; tokensOut: number; model: string }> {
    if (!this.configured) throw new LlmError('E_ANALYSIS_UNAVAILABLE', 'no model configured', false)
    const model = o.model ?? this.model
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), this.timeoutMs)
    let payload: { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[]; usage?: { prompt_tokens?: number; completion_tokens?: number }; model?: string } | null
    try {
      let res: Response
      try {
        res = await this.f(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify({
            model,
            messages,
            temperature: o.temperature ?? 0.2,
            max_tokens: o.maxTokens ?? this.maxTokens,
          }),
          signal: ac.signal,
        })
      } catch (e) {
        const aborted = (e as Error).name === 'AbortError' || ac.signal.aborted
        throw new LlmError(aborted ? 'E_TIMEOUT' : 'E_ANALYSIS_UNAVAILABLE', aborted ? 'model call timed out' : `model transport failed: ${(e as Error).message}`, true)
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        throw new LlmError('E_ANALYSIS_UNAVAILABLE', `model HTTP ${String(res.status)}${body ? ': ' + body.slice(0, 300) : ''}`, res.status === 408 || res.status === 429 || res.status >= 500)
      }
      payload = (await res.json().catch(() => null)) as typeof payload
    } finally {
      clearTimeout(timer)
    }
    const content = payload?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || content.trim() === '') {
      throw new LlmError('E_INTERNAL', 'model reply has no content', true)
    }
    return {
      text: content,
      tokensIn: Number(payload?.usage?.prompt_tokens ?? 0) || 0,
      tokensOut: Number(payload?.usage?.completion_tokens ?? 0) || 0,
      model: payload?.model ?? model,
    }
  }
}
