// Live OpenAI-compatible multi-turn tool-calling driver for Monitor Bot, Super Agent (Chief), and Managed Project Bots.
// Calls the real DeepSeek API (no mock stubs), preserves reasoning_content across multi-turn tool calls,
// retries transient 429/5xx/network errors with jittered backoff, and records exact per-step telemetry.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function chatCompletionWithRetry({ baseUrl, apiKey, body, timeoutMs = 120_000, maxRetries = 4 }) {
  let lastErr
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    const t0 = Date.now()
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      })
      clearTimeout(timer)
      const latencyMs = Date.now() - t0
      if (res.ok) {
        const json = await res.json()
        return { json, latencyMs, attempts: attempt + 1 }
      }
      const errText = await res.text().catch(() => '')
      const retryable = res.status === 429 || res.status >= 500
      lastErr = new Error(`LLM HTTP ${res.status}: ${errText.slice(0, 400)}`)
      lastErr.status = res.status
      lastErr.retryable = retryable
      if (!retryable || attempt === maxRetries) throw lastErr
    } catch (err) {
      clearTimeout(timer)
      const isAbort = err?.name === 'AbortError'
      const retryable = isAbort || err?.retryable !== false
      lastErr = isAbort ? new Error(`LLM timeout after ${timeoutMs}ms`) : err
      if (!retryable || attempt === maxRetries) throw lastErr
    }
    const backoff = Math.min(20_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 500)
    await sleep(backoff)
  }
  throw lastErr
}

function safeParseArgs(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return { __raw: raw }
  }
}

export async function runAgentLoop({
  actor,
  creds,
  systemPrompt,
  contextMessages = [],
  userPrompt,
  tools,
  executeTool,
  maxSteps = 10,
  maxTokens = 4096,
  temperature = 0.1,
  stopCondition,
  onIdleNudge,
}) {
  const messages = [
    { role: 'system', content: systemPrompt },
    ...contextMessages,
    { role: 'user', content: userPrompt },
  ]

  const trace = {
    actor,
    model: creds.model,
    steps: [],
    toolCalls: [],
    finalReply: '',
    finishReason: null,
    nudged: false,
    tokensIn: 0,
    tokensOut: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    llmLatencyMs: 0,
    totalMs: 0,
    error: null,
  }

  const startedAt = Date.now()
  let nudgedOnce = false

  try {
    for (let step = 1; step <= maxSteps; step++) {
      const reqBody = {
        model: creds.model,
        messages,
        tools,
        tool_choice: 'auto',
        temperature,
        max_tokens: maxTokens,
      }
      const { json, latencyMs, attempts } = await chatCompletionWithRetry({
        baseUrl: creds.baseUrl,
        apiKey: creds.apiKey,
        body: reqBody,
      })

      const usage = json?.usage ?? {}
      const tin = Number(usage.prompt_tokens ?? 0) || 0
      const tout = Number(usage.completion_tokens ?? 0) || 0
      const rtok = Number(usage.completion_tokens_details?.reasoning_tokens ?? 0) || 0
      const ctok = Number(usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0) || 0
      trace.tokensIn += tin
      trace.tokensOut += tout
      trace.reasoningTokens += rtok
      trace.cachedTokens += ctok
      trace.llmLatencyMs += latencyMs

      const choice = json?.choices?.[0]
      const msg = choice?.message
      if (!msg) throw new Error('LLM reply missing choices[0].message')

      const assistantMsg = {
        role: 'assistant',
        content: msg.content ?? '',
        ...(msg.reasoning_content !== undefined ? { reasoning_content: msg.reasoning_content } : {}),
        ...(Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 ? { tool_calls: msg.tool_calls } : {}),
      }
      messages.push(assistantMsg)

      const stepRec = {
        step,
        latencyMs,
        attempts,
        finishReason: choice?.finish_reason ?? null,
        tokensIn: tin,
        tokensOut: tout,
        assistantText: typeof msg.content === 'string' ? msg.content.slice(0, 2000) : '',
        toolCalls: [],
      }
      trace.steps.push(stepRec)

      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
      if (calls.length === 0) {
        if (onIdleNudge && !nudgedOnce && step < maxSteps && (!stopCondition || !(await stopCondition({ step, trace })))) {
          const nudgeText = await onIdleNudge({ step, trace })
          if (typeof nudgeText === 'string' && nudgeText.trim() !== '') {
            nudgedOnce = true
            trace.nudged = true
            messages.push({ role: 'user', content: nudgeText })
            continue
          }
        }
        trace.finalReply = typeof msg.content === 'string' ? msg.content : ''
        trace.finishReason = choice?.finish_reason ?? 'stop'
        break
      }

      for (const tc of calls) {
        const fnName = tc?.function?.name ?? 'unknown'
        const fnArgs = safeParseArgs(tc?.function?.arguments)
        const tTool = Date.now()
        let result
        try {
          result = await executeTool(fnName, fnArgs)
        } catch (err) {
          result = {
            ok: false,
            isError: true,
            content: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
          }
        }
        const toolMs = Date.now() - tTool
        const contentStr = typeof result?.content === 'string' ? result.content : JSON.stringify(result ?? {})
        const clipped = contentStr.length > 24_000 ? contentStr.slice(0, 24_000) + '\n...[truncated]' : contentStr

        const callRec = {
          step,
          id: tc.id,
          name: fnName,
          args: fnArgs,
          ok: result?.isError !== true,
          isError: result?.isError === true,
          durationMs: toolMs,
          resultPreview: clipped.slice(0, 1000),
        }
        stepRec.toolCalls.push(callRec)
        trace.toolCalls.push(callRec)

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: clipped,
        })
      }

      if (stopCondition && (await stopCondition({ step, trace }))) {
        trace.finishReason = 'stop_condition'
        break
      }

      if (step === maxSteps) {
        trace.finishReason = 'max_steps'
      }
    }
  } catch (err) {
    trace.error = err instanceof Error ? err.message : String(err)
    trace.finishReason = 'error'
  }

  trace.totalMs = Date.now() - startedAt
  return trace
}
