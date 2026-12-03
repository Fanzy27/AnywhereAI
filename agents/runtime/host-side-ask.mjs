// Read-only native side-channel ask for DSH sessions (Chief, Project Bots, Subordinate Bots, and ordinary DSH agents).
// Mirrors ds-bot's snapshotOf + trimToolBoundary + no-tools LLM stream pattern:
//   - Reads the live in-memory session snapshot (requestHeader + deriveMessages + toolHistory)
//   - Trims any trailing unbalanced tool-call boundary so in-flight tool execution never causes provider 400s
//   - Calls ctx.get('llm').stream(...) directly with the same route & prompt prefix (cache-friendly)
//   - Never writes to agent.session, never persists <home>/side/*.json, never executes tools, never interrupts the turn.

const SIDE_PROMPT = [
  'anywhere/side-ask',
  'Answer concisely from the conversation so far, based on progress up to this snapshot.',
  'Do not call any tool.',
  'If the answer needs information not present in the conversation, say so clearly.',
  'Never claim to have performed any action or modified any file.',
].join('\n')

const SIDE_RETRY = 'Do not call any tool. Answer in plain text only.'
const TOOL_ERROR = 'The model attempted to call a tool twice during a read-only side question.'
const EMPTY_ERROR = 'The model returned an empty side-question answer.'

function callIdsOf(message) {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return []
  const ids = []
  for (const block of message.content) {
    if (block?.type === 'tool-call' && typeof block.id === 'string') ids.push(block.id)
  }
  return ids
}

/**
 * DSH commits assistant messages with tool calls before tool results exist.
 * Drop a trailing assistant+partial-tool tail if any tool call still owes a result,
 * matching ds-bot/src/host/btw.js `trimToolBoundary`.
 */
export function trimToolBoundary(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  let index = messages.length
  while (index > 0 && messages[index - 1]?.role === 'tool') index -= 1
  const calls = callIdsOf(messages[index - 1])
  if (calls.length === 0) {
    // Strip any orphan trailing tool messages that have no preceding assistant tool-call
    return index < messages.length ? messages.slice(0, index) : messages
  }
  const answered = new Set()
  for (const message of messages.slice(index)) {
    if (typeof message?.toolCallId === 'string') answered.add(message.toolCallId)
  }
  const balanced = calls.every((id) => answered.has(id))
  return balanced ? messages : messages.slice(0, index - 1)
}

export function buildSideAskPrompt(question, retry = false) {
  return [SIDE_PROMPT, ...(retry ? [SIDE_RETRY] : []), String(question ?? '')].join('\n\n')
}

async function resolveBlockAssemblerClass(override) {
  if (override) return override
  const mod = await import('@deepseek-ai/dsh-llm').catch(() => undefined)
  if (mod && typeof mod.BlockAssembler === 'function') return mod.BlockAssembler
  // Minimal compatible fallback when running unit tests outside the packaged DSH runtime.
  return class FallbackBlockAssembler {
    constructor() {
      this._blocks = []
      this.finish = { kind: 'stop' }
    }
    push(chunk) {
      if (!chunk || typeof chunk !== 'object') return
      if (chunk.type === 'text-delta' && typeof chunk.delta === 'string') {
        const prev = this._blocks[this._blocks.length - 1]
        if (prev && prev.type === 'text') prev.text += chunk.delta
        else this._blocks.push({ type: 'text', text: chunk.delta })
      } else if (chunk.type === 'text' && typeof chunk.text === 'string') {
        this._blocks.push({ type: 'text', text: chunk.text })
      } else if (chunk.type === 'tool-call-start' || chunk.type === 'tool-call') {
        this._blocks.push({ type: 'tool-call', id: chunk.id ?? '' })
      } else if (chunk.type === 'finish' && chunk.reason) {
        this.finish = chunk.reason
      }
    }
    blocks() { return this._blocks }
  }
}

async function runSingleAsideAttempt({ llm, BlockAssembler, callOptions }) {
  const assembler = new BlockAssembler()
  const signal = callOptions?.signal
  const iterable = llm.stream(callOptions)
  const iterator = iterable?.[Symbol.asyncIterator]?.()
  if (!iterator || typeof iterator.next !== 'function') {
    throw Object.assign(new Error('llm.stream did not return an async iterable'), { code: 'E_AGENT_UNAVAILABLE' })
  }
  let onAbort
  const abortPromise = signal
    ? new Promise((_resolve, reject) => {
        const rejectAbort = () => reject(signal.reason ?? Object.assign(new Error('DSH side question aborted'), { code: 'E_ASK_TIMEOUT' }))
        if (signal.aborted) { rejectAbort(); return }
        onAbort = rejectAbort
        signal.addEventListener('abort', onAbort, { once: true })
      })
    : undefined
  try {
    while (true) {
      const nextStep = abortPromise ? await Promise.race([iterator.next(), abortPromise]) : await iterator.next()
      if (!nextStep || nextStep.done) break
      assembler.push(nextStep.value)
    }
  } catch (err) {
    if (typeof iterator.return === 'function') {
      await Promise.resolve(iterator.return()).catch(() => undefined)
    }
    throw err
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
  const finish = assembler.finish ?? { kind: 'stop' }
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    return { failed: finish.failure?.message ?? finish.kind, finishKind: finish.kind }
  }
  const blocks = typeof assembler.blocks === 'function' ? assembler.blocks() : []
  const text = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
  if (finish.kind === 'max-tokens') return { text, cutOff: true }
  const toolCalls = finish.kind === 'tool-calls' || blocks.some((b) => b?.type === 'tool-call')
  return { text, toolCalls }
}

export async function askDshSideQuestion({
  ctx,
  sessionId,
  question,
  timeoutMs = 45_000,
  maxReplyChars = 8_000,
  BlockAssemblerClass,
}) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw Object.assign(new Error('DSH session has no native engine session id to inspect'), { code: 'E_NO_ENGINE_REF' })
  }
  const controller = ctx?.get?.('sessionController')
  const llm = ctx?.get?.('llm')
  if (!controller || typeof controller.resolveAgent !== 'function' || !llm || typeof llm.stream !== 'function') {
    throw Object.assign(new Error('DSH runtime does not expose sessionController/llm for side-ask'), { code: 'E_FORK_UNSUPPORTED' })
  }
  const resolved = await controller.resolveAgent(sessionId).catch(() => undefined)
  const agent = resolved && typeof resolved === 'object' && 'agent' in resolved ? resolved.agent : resolved
  const session = agent?.session
  if (!session || typeof session.requestHeader !== 'function' || typeof session.deriveMessages !== 'function') {
    throw Object.assign(new Error('DSH live session is not available for side-ask'), { code: 'E_NO_ENGINE_REF' })
  }

  const header = session.requestHeader()
  const routeConfig = header?.config
  if (!routeConfig || typeof routeConfig !== 'object' || !routeConfig.provider || !routeConfig.model) {
    throw Object.assign(new Error('DSH session has no active model route configured'), { code: 'E_FORK_UNSUPPORTED' })
  }
  const baseMessages = trimToolBoundary(session.deriveMessages())
  const toolHistory = typeof session.toolHistory === 'function' ? session.toolHistory() : undefined
  const tools = Array.isArray(header?.tools) ? [...header.tools] : undefined
  const isRunning = Boolean(
    (typeof agent.isRunning === 'function' ? agent.isRunning() : undefined)
    ?? (typeof agent.state === 'function' ? agent.state() === 'running' : undefined)
    ?? agent.running,
  )

  const BlockAssembler = await resolveBlockAssemblerClass(BlockAssemblerClass)
  const ac = new AbortController()
  let timedOut = false
  const budget = Math.max(1_000, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 45_000)
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort(Object.assign(new Error('DSH side question timed out'), { code: 'E_ASK_TIMEOUT' }))
  }, budget)
  timer.unref?.()

  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (ac.signal.aborted) break
      const messages = [
        ...baseMessages,
        { role: 'user', content: [{ type: 'text', text: buildSideAskPrompt(question, attempt === 1) }] },
      ]
      const callOptions = {
        ...routeConfig,
        messages,
        ...(toolHistory !== undefined ? { toolHistory } : {}),
        ...(tools ? { tools } : {}),
        sessionId: session.id ?? sessionId,
        signal: ac.signal,
      }
      const res = await runSingleAsideAttempt({ llm, BlockAssembler, callOptions })
      if (timedOut) {
        throw Object.assign(new Error('DSH side question timed out'), { code: 'E_ASK_TIMEOUT' })
      }
      if (res.failed !== undefined) {
        throw Object.assign(new Error(String(res.failed).slice(0, 500)), { code: 'E_AGENT_UNAVAILABLE' })
      }
      if (res.cutOff) {
        if (res.text) {
          return { text: res.text.slice(0, maxReplyChars), includesInflight: isRunning }
        }
        throw Object.assign(new Error('DSH side question reached max tokens without text'), { code: 'E_AGENT_UNAVAILABLE' })
      }
      if (res.toolCalls) {
        if (attempt === 0) continue
        throw Object.assign(new Error(TOOL_ERROR), { code: 'E_AGENT_UNAVAILABLE' })
      }
      if (!res.text) {
        throw Object.assign(new Error(EMPTY_ERROR), { code: 'E_AGENT_UNAVAILABLE' })
      }
      return { text: res.text.slice(0, maxReplyChars), includesInflight: isRunning }
    }
    throw Object.assign(new Error('DSH side question timed out'), { code: 'E_ASK_TIMEOUT' })
  } catch (error) {
    if (timedOut || error?.code === 'E_ASK_TIMEOUT' || error?.code === 'TIMEOUT') {
      throw Object.assign(new Error('DSH side question timed out'), { code: 'E_ASK_TIMEOUT' })
    }
    if (typeof error?.code === 'string' && /^E_[A-Z0-9_]+$/.test(error.code)) {
      throw error
    }
    const msg = error instanceof Error && error.message ? error.message.slice(0, 500) : 'DSH side question failed'
    throw Object.assign(new Error(msg), { code: 'E_AGENT_UNAVAILABLE' })
  } finally {
    clearTimeout(timer)
  }
}
