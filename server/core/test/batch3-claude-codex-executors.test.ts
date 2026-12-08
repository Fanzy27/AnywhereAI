/**
 * Batch 3 Real-Binary End-to-End & Adversarial Verification Suite:
 * Opens ONLY `claude` (`~/.local/bin/claude` or `AA_REAL_CLAUDE_BIN`) and `codex` (`~/.local/bin/codex` or `AA_REAL_CODEX_BIN`)
 * as real Bot execution brains on top of Batch 1 (4 Security Gates) and Batch 2 (Server Bot Registry,
 * Unified Capability Injection with Receipt & Drift Detection, Capability Parity Gate, Lossless Mode Switching).
 *
 * Uses REAL installed `claude` and `codex` binaries connected through a REAL `DeviceNode` to REAL Core Hub +
 * PostgreSQL + REAL `/api/v1/mcp` (`anywhere`) + REAL `/api/v1/bots/:id/mcp` (`anywhere-memory`).
 * Deterministic local Anthropic Messages SSE & OpenAI Responses SSE servers drive genuine multi-step
 * tool-calling turns through both real binaries without external network dependency or personal API keys.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { makeEnv, TestDevice, nodeHello, waitFor, type Env } from './helpers.ts'
import { DeviceNode, type DeviceBotHost } from '../../../node/src/node.ts'
import { createClaudeAdapter } from '../../../node/src/adapters/claude.ts'
import { createCodexAdapter } from '../../../node/src/adapters/codex.ts'
import { DraftEmitter } from '../../../node/src/adapters/emitter.ts'
import type { AdapterSession, AgentAdapter, OpenOptions } from '../../../node/src/adapters/types.ts'
import type { StoredCredentials, TokenStore } from '../../../node/src/link/token-store.ts'
import { resolveLocations } from '../../../node/src/locations/resolve.ts'

const REAL_CLAUDE_BIN = process.env['AA_REAL_CLAUDE_BIN'] ?? join(homedir(), '.local/bin/claude')
const REAL_CODEX_BIN = process.env['AA_REAL_CODEX_BIN'] ?? join(homedir(), '.local/bin/codex')

const decl = (id: string, kind: string, name?: string, extra: Record<string, unknown> = {}) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  ...(name ? { name } : {}),
  ...extra,
})

interface PlannedToolCall {
  /** Exact tool suffix (e.g. `session_list`, `memory_write`, `agent_send`). Resolved dynamically against `body.tools`. */
  toolSuffix: string
  input: Record<string, unknown>
}

interface TurnPlan {
  match: (promptText: string) => boolean
  calls: PlannedToolCall[]
  finalReply: (results: Array<{ tool: string; output: string }>) => string
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

interface ResolvedToolRef {
  name: string
  namespace?: string | undefined
  fullName: string
}

function flattenToolRefs(tools: Array<Record<string, unknown>> | undefined): ResolvedToolRef[] {
  if (!Array.isArray(tools)) return []
  const out: ResolvedToolRef[] = []
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue
    if (typeof t['name'] === 'string' && t['name']) {
      if (Array.isArray(t['tools'])) {
        const ns = t['name']
        for (const sub of t['tools'] as Array<Record<string, unknown>>) {
          if (sub && typeof sub['name'] === 'string' && sub['name']) {
            out.push({ name: sub['name'], namespace: ns, fullName: `${ns}__${sub['name']}` })
          }
        }
      } else {
        out.push({ name: t['name'], fullName: t['name'] })
      }
    }
  }
  return out
}

function findMatchingTool(tools: Array<Record<string, unknown>> | undefined, suffix: string): ResolvedToolRef | undefined {
  const refs = flattenToolRefs(tools)
  const exact = refs.find((r) => r.name === suffix)
  if (exact) return exact
  return refs.find((r) => r.fullName.endsWith(`__${suffix}`) || r.fullName.endsWith(`/${suffix}`) || r.fullName.endsWith(`.${suffix}`) || r.fullName.endsWith(`:${suffix}`))
}

function findMatchingToolName(tools: Array<Record<string, unknown>> | undefined, suffix: string): string | undefined {
  return findMatchingTool(tools, suffix)?.fullName
}

/**
 * Deterministic local Anthropic Messages SSE server for real `claude` CLI binary.
 * Records every received API key, tool catalog, and real MCP tool result returned by Claude CLI.
 */
async function startMockAnthropicServer(plans: TurnPlan[]) {
  const observedApiKeys: string[] = []
  const observedToolSets: string[][] = []
  const observedToolResults: Array<{ tool: string; output: string }> = []
  let requestCount = 0
  let toolCallSeq = 0

  const extractLastUserPrompt = (messages: Array<Record<string, unknown>>): string => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!
      if (m['role'] !== 'user') continue
      const c = m['content']
      if (typeof c === 'string') return c
      if (Array.isArray(c)) {
        const textParts = c
          .filter((b): b is { type: string; text: string } => Boolean(b && typeof b === 'object' && (b as Record<string, unknown>)['type'] === 'text' && typeof (b as Record<string, unknown>)['text'] === 'string'))
          .map((b) => b.text)
        if (textParts.length > 0) return textParts.join('\n')
      }
    }
    return ''
  }

  const collectTurnToolResults = (messages: Array<Record<string, unknown>>): Array<{ tool: string; output: string }> => {
    // Walk backwards to the start of the latest human/text user message
    let startIdx = 0
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!
      if (m['role'] !== 'user') continue
      const c = m['content']
      const hasText = typeof c === 'string'
        || (Array.isArray(c) && c.some((b) => b && typeof b === 'object' && (b as Record<string, unknown>)['type'] === 'text'))
      if (hasText) {
        startIdx = i
        break
      }
    }
    const idToTool = new Map<string, string>()
    const results: Array<{ tool: string; output: string }> = []
    for (let i = startIdx; i < messages.length; i++) {
      const m = messages[i]!
      const c = m['content']
      if (!Array.isArray(c)) continue
      for (const blk of c) {
        if (!blk || typeof blk !== 'object') continue
        const rec = blk as Record<string, unknown>
        if (rec['type'] === 'tool_use' && typeof rec['id'] === 'string' && typeof rec['name'] === 'string') {
          idToTool.set(rec['id'], rec['name'])
        } else if (rec['type'] === 'tool_result' && typeof rec['tool_use_id'] === 'string') {
          const raw = rec['content']
          const outText = typeof raw === 'string'
            ? raw
            : Array.isArray(raw)
              ? raw.map((x) => (x && typeof x === 'object' && typeof (x as Record<string, unknown>)['text'] === 'string' ? (x as Record<string, unknown>)['text'] : JSON.stringify(x))).join('\n')
              : JSON.stringify(raw ?? '')
          results.push({ tool: idToTool.get(rec['tool_use_id']) ?? 'unknown', output: outText })
        }
      }
    }
    return results
  }

  const writeSse = (res: ServerResponse, model: string, content: { kind: 'tool_use'; id: string; name: string; input: Record<string, unknown> } | { kind: 'text'; text: string }) => {
    const msgId = `msg_mock_${++requestCount}`
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const sendEvt = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    sendEvt('message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 42, output_tokens: 1 },
      },
    })
    if (content.kind === 'tool_use') {
      sendEvt('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: content.id, name: content.name, input: {} },
      })
      sendEvt('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(content.input) },
      })
      sendEvt('content_block_stop', { type: 'content_block_stop', index: 0 })
      sendEvt('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 18 },
      })
    } else {
      sendEvt('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })
      sendEvt('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: content.text },
      })
      sendEvt('content_block_stop', { type: 'content_block_stop', index: 0 })
      sendEvt('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 24 },
      })
    }
    sendEvt('message_stop', { type: 'message_stop' })
    res.end()
  }

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'
    const raw = await readRequestBody(req)
    if (urlPath.endsWith('/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ input_tokens: 120 }))
      return
    }
    if (!urlPath.endsWith('/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    const apiKey = String(req.headers['x-api-key'] ?? req.headers['authorization'] ?? '')
    observedApiKeys.push(apiKey)
    const body = JSON.parse(raw || '{}') as {
      model?: string
      stream?: boolean
      messages?: Array<Record<string, unknown>>
      tools?: Array<{ name?: string }>
    }
    const model = body.model ?? 'claude-sonnet-4-5-20250929'
    const tools = Array.isArray(body.tools) ? body.tools : []
    const toolNames = tools.map((t) => String(t.name ?? '')).filter(Boolean)

    // Internal background helper requests (no tools, e.g. haiku title/classifier)
    if (toolNames.length === 0) {
      if (body.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: `msg_aux_${++requestCount}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 2 },
        }))
      } else {
        writeSse(res, model, { kind: 'text', text: 'ok' })
      }
      return
    }

    observedToolSets.push(toolNames)
    const messages = Array.isArray(body.messages) ? body.messages : []
    const promptText = extractLastUserPrompt(messages)
    const turnResults = collectTurnToolResults(messages)
    if (turnResults.length > 0) {
      const latest = turnResults[turnResults.length - 1]!
      observedToolResults.push(latest)
    }

    const plan = plans.find((p) => p.match(promptText))
    if (plan && turnResults.length < plan.calls.length) {
      const nextStep = plan.calls[turnResults.length]!
      const resolvedName = findMatchingToolName(tools, nextStep.toolSuffix)
      if (!resolvedName) {
        writeSse(res, model, { kind: 'text', text: `ERROR_MISSING_TOOL:${nextStep.toolSuffix}` })
        return
      }
      writeSse(res, model, {
        kind: 'tool_use',
        id: `toolu_mock_${++toolCallSeq}`,
        name: resolvedName,
        input: nextStep.input,
      })
      return
    }

    const text = plan ? plan.finalReply(turnResults) : `CLAUDE_ECHO:${promptText.slice(0, 80)}`
    writeSse(res, model, { kind: 'text', text })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    observedApiKeys,
    observedToolSets,
    observedToolResults,
    getRequestCount: () => requestCount,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/**
 * Deterministic local OpenAI Responses SSE server for real `codex app-server` binary.
 * Records every received Authorization header, tool catalog, and real MCP tool result returned by Codex.
 */
async function startMockOpenAiResponsesServer(plans: TurnPlan[]) {
  const observedAuthHeaders: string[] = []
  const observedToolSets: string[][] = []
  const observedToolResults: Array<{ tool: string; output: string }> = []
  let respSeq = 0
  let callSeq = 0

  const extractPromptAndResults = (inputItems: Array<Record<string, unknown>>): {
    promptText: string
    turnResults: Array<{ tool: string; output: string }>
  } => {
    let lastUserIdx = 0
    let promptText = ''
    for (let i = inputItems.length - 1; i >= 0; i--) {
      const it = inputItems[i]!
      if (it['type'] === 'message' && it['role'] === 'user') {
        const content = it['content']
        let txt = ''
        if (typeof content === 'string') txt = content
        else if (Array.isArray(content)) {
          txt = content
            .map((c) => (c && typeof c === 'object' && typeof (c as Record<string, unknown>)['text'] === 'string' ? String((c as Record<string, unknown>)['text']) : ''))
            .filter(Boolean)
            .join('\n')
        }
        // Skip Codex's built-in environment_context / developer preamble user blocks
        if (txt && !txt.trimStart().startsWith('<environment_context>') && !txt.trimStart().startsWith('<permissions')) {
          lastUserIdx = i
          promptText = txt
          break
        }
      }
    }
    const callIdToTool = new Map<string, string>()
    const turnResults: Array<{ tool: string; output: string }> = []
    for (let i = lastUserIdx; i < inputItems.length; i++) {
      const it = inputItems[i]!
      if (it['type'] === 'function_call' && typeof it['call_id'] === 'string' && typeof it['name'] === 'string') {
        callIdToTool.set(it['call_id'], it['name'])
      } else if (it['type'] === 'function_call_output' && typeof it['call_id'] === 'string') {
        const rawOut = it['output']
        const output = typeof rawOut === 'string' ? rawOut : JSON.stringify(rawOut ?? '')
        turnResults.push({ tool: callIdToTool.get(it['call_id']) ?? 'unknown', output })
      }
    }
    return { promptText, turnResults }
  }

  const writeResponsesSse = (
    res: ServerResponse,
    payload: { kind: 'function_call'; callId: string; name: string; namespace?: string | undefined; argumentsJson: string } | { kind: 'message'; text: string },
  ) => {
    const rid = `resp_mock_${++respSeq}`
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const sendEvt = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    sendEvt('response.created', {
      type: 'response.created',
      response: { id: rid, object: 'response', status: 'in_progress', output: [] },
    })
    if (payload.kind === 'function_call') {
      const itemId = `fc_${rid}`
      const nsField = payload.namespace ? { namespace: payload.namespace } : {}
      sendEvt('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: itemId, type: 'function_call', status: 'in_progress', call_id: payload.callId, name: payload.name, ...nsField, arguments: '' },
      })
      sendEvt('response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta',
        item_id: itemId,
        output_index: 0,
        delta: payload.argumentsJson,
      })
      sendEvt('response.function_call_arguments.done', {
        type: 'response.function_call_arguments.done',
        item_id: itemId,
        output_index: 0,
        arguments: payload.argumentsJson,
      })
      const doneItem = {
        id: itemId,
        type: 'function_call',
        status: 'completed',
        call_id: payload.callId,
        name: payload.name,
        ...nsField,
        arguments: payload.argumentsJson,
      }
      sendEvt('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: doneItem })
      sendEvt('response.completed', {
        type: 'response.completed',
        response: {
          id: rid,
          object: 'response',
          status: 'completed',
          output: [doneItem],
          usage: { input_tokens: 40, output_tokens: 16, total_tokens: 56 },
        },
      })
    } else {
      const itemId = `msg_${rid}`
      sendEvt('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
      })
      sendEvt('response.content_part.added', {
        type: 'response.content_part.added',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })
      sendEvt('response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta: payload.text,
      })
      sendEvt('response.output_text.done', {
        type: 'response.output_text.done',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        text: payload.text,
      })
      sendEvt('response.content_part.done', {
        type: 'response.content_part.done',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: payload.text, annotations: [] },
      })
      const doneItem = {
        id: itemId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: payload.text, annotations: [] }],
      }
      sendEvt('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: doneItem })
      sendEvt('response.completed', {
        type: 'response.completed',
        response: {
          id: rid,
          object: 'response',
          status: 'completed',
          output: [doneItem],
          usage: { input_tokens: 45, output_tokens: 22, total_tokens: 67 },
        },
      })
    }
    res.end()
  }

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'
    const raw = await readRequestBody(req)
    if (!urlPath.endsWith('/responses')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [] }))
      return
    }
    observedAuthHeaders.push(String(req.headers['authorization'] ?? ''))
    const body = JSON.parse(raw || '{}') as {
      input?: Array<Record<string, unknown>>
      tools?: Array<{ type?: string; name?: string }>
    }
    const tools = Array.isArray(body.tools) ? (body.tools as Array<Record<string, unknown>>) : []
    const toolNames = flattenToolRefs(tools).map((r) => r.fullName)
    observedToolSets.push(toolNames)

    const inputItems = Array.isArray(body.input) ? body.input : []
    const { promptText, turnResults } = extractPromptAndResults(inputItems)
    if (turnResults.length > 0) {
      observedToolResults.push(turnResults[turnResults.length - 1]!)
    }

    const plan = plans.find((p) => p.match(promptText))
    if (plan && turnResults.length < plan.calls.length) {
      const nextStep = plan.calls[turnResults.length]!
      const resolved = findMatchingTool(tools, nextStep.toolSuffix)
      if (!resolved) {
        writeResponsesSse(res, { kind: 'message', text: `ERROR_MISSING_TOOL:${nextStep.toolSuffix}|TOOL_SUMMARY=${JSON.stringify(tools.map((t) => ({ type: t['type'], name: t['name'], sub: Array.isArray(t['tools']) ? (t['tools'] as Array<Record<string, unknown>>).map((s) => s['name']) : undefined })))}` })
        return
      }
      writeResponsesSse(res, {
        kind: 'function_call',
        callId: `call_codex_${++callSeq}`,
        name: resolved.name,
        ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
        argumentsJson: JSON.stringify(nextStep.input),
      })
      return
    }

    const text = plan ? plan.finalReply(turnResults) : `CODEX_ECHO:${promptText.slice(0, 80)}`
    writeResponsesSse(res, { kind: 'message', text })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    observedAuthHeaders,
    observedToolSets,
    observedToolResults,
    getRequestCount: () => respSeq,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** Lightweight in-memory DSH adapter used for the server-default (`dsh-builtin`) fallback host on the same real DeviceNode. */
function makeMockDshAdapter(kindLabel = 'dsh'): AgentAdapter & { prompts: Array<{ sessionId: string; text: string }> } {
  const prompts: Array<{ sessionId: string; text: string }> = []
  return {
    kind: kindLabel,
    prompts,
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'dsh-default', name: 'DSH Default' }],
    capabilities: () => ({
      fork: 'none',
      ask: ['digest'],
      steer: true,
      queue: { supported: true, durable: false, unifiedWakes: true },
      withdraw: true,
      discover: false,
      mcpServers: true,
    }),
    open: async (opts: OpenOptions): Promise<AdapterSession> => {
      const emitter = new DraftEmitter(opts.sessionId)
      let closed = false
      const engineRefVal = opts.engineRef ?? `dsh_ref_${opts.sessionId}`
      return {
        sessionId: opts.sessionId,
        engineRef: () => engineRefVal,
        whenEngineRef: async () => engineRefVal,
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        state: () => (closed ? 'closed' : 'idle'),
        onEvent: (fn) => emitter.onEvent(fn),
        prompt: async (inputId, text, origin) => {
          prompts.push({ sessionId: opts.sessionId, text })
          emitter.emit({ kind: 'user_message', inputId, input: text, evidence: 'acknowledged', ...(origin ? { origin } : {}) })
          emitter.emit({ kind: 'turn_started' })
          emitter.emit({ kind: 'text_delta', text: `DSH_DEFAULT_REPLY:${text.slice(0, 120)}` })
          emitter.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
        },
        answer: async () => false,
        cancel: async () => {},
        close: async () => { closed = true },
      }
    },
    dispose: async () => {},
  }
}

function makeMemoryTokenStore(initial: StoredCredentials): TokenStore {
  let creds: StoredCredentials | undefined = { ...initial }
  return {
    load: () => creds,
    save: (c) => { creds = { ...c } },
    clear: () => { creds = undefined },
  }
}

async function waitForTurnCompleted(env: Env, sessionId: string, minTurns: number, timeoutMs = 45_000): Promise<void> {
  await waitFor(async () => {
    const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`)
    if (snap.status !== 200) return false
    const evs = (snap.body?.events ?? []) as Array<{ kind?: string; outcome?: { kind?: string }; agentPath?: unknown[] }>
    const completed = evs.filter((e) => e.kind === 'turn_ended' && (!Array.isArray(e.agentPath) || e.agentPath.length === 0) && e.outcome?.kind === 'completed')
    return completed.length >= minTurns
  }, timeoutMs)
}

async function readSessionAssistantTexts(env: Env, sessionId: string): Promise<string> {
  const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`)
  assert.equal(snap.status, 200)
  const evs = (snap.body?.events ?? []) as Array<{ kind?: string; text?: string; agentPath?: unknown[] }>
  return evs
    .filter((e) => e.kind === 'text_delta' && (!Array.isArray(e.agentPath) || e.agentPath.length === 0) && typeof e.text === 'string')
    .map((e) => e.text)
    .join('')
}

test('Batch 3.1: Candidate matrix, Batch 3 allowlist (only dsh/claude/codex), hard capability parity rejection (422), and isolated executor-auth unlock', async () => {
  const env = await makeEnv({ AA_RPC_TIMEOUT_MS: '15000' })
  const serverPair = await env.pairDevice('cloud-server-host')
  const serverDev = new TestDevice(env, serverPair.token, 'cloud-server-host')
  serverDev.meta = { capabilities: ['chief', 'dsh-host', 'server-bot-host'] }
  serverDev.agents = [
    decl('chief', 'super', 'Anywhere', {
      engine: { runtime: 'dsh', model: 'claude-opus-4' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false, mcpServers: true },
    }),
    decl('claude', 'cli', 'Claude Code', {
      engine: { runtime: 'claude', model: 'claude-sonnet-4-5' },
      capabilities: { fork: 'native', ask: ['fork', 'snapshot'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: true, mcpServers: true },
    }),
    decl('codex', 'cli', 'Codex', {
      engine: { runtime: 'codex', model: 'gpt-5-codex' },
      capabilities: { fork: 'native', ask: ['fork', 'snapshot'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: true, mcpServers: true },
    }),
  ]
  serverDev.handlers.set('node.bot.create', (p: any) => {
    const a = decl('bot_gate_1', 'server-bot', p.name, {
      engine: { runtime: 'dsh', model: 'claude-opus-4' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false, mcpServers: true },
    })
    serverDev.agents = [...(serverDev.agents ?? []), a]
    return { agent: a }
  })
  serverDev.handlers.set('node.session.open', (p: any) => ({
    session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: 'you', writes: true },
    engineRef: `eng_${p.sessionId}`,
  }))
  serverDev.handlers.set('node.session.list', () => ({ sessions: [] }))
  serverDev.handlers.set('node.lease.acquire', (p: any) => ({ lease: { leaseId: 'l1', deviceId: serverPair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() } }))
  serverDev.handlers.set('node.lease.release', () => ({ released: true }))

  const laptopPair = await env.pairDevice('local-mac')
  const laptopDev = new TestDevice(env, laptopPair.token, 'local-mac')
  laptopDev.agents = [
    decl('claude', 'cli', 'Claude Code', {
      engine: { runtime: 'claude' },
      capabilities: { fork: 'native', ask: ['fork'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: true, mcpServers: true },
    }),
    decl('codex', 'cli', 'Codex', {
      state: 'needs_login',
      engine: { runtime: 'codex' },
      capabilities: { fork: 'native', ask: ['fork'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: true, mcpServers: true },
    }),
    decl('antigravity', 'cli', 'Antigravity ACP', {
      engine: { runtime: 'acp:antigravity' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, transport: 'acp', mcpServers: true },
    }),
    decl('cursor', 'cli', 'Cursor Agent ACP', {
      engine: { runtime: 'acp:cursor' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, transport: 'acp', mcpServers: true },
    }),
    decl('codex-acp', 'cli', 'Codex ACP', {
      engine: { runtime: 'acp:codex' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, transport: 'acp', mcpServers: true },
    }),
    decl('bare-cli', 'cli', 'Bare CLI', {
      engine: { runtime: 'bare-cli' },
      capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, mcpServers: false },
    }),
  ]

  try {
    await serverDev.connect()
    await laptopDev.connect()

    const created = await env.http('POST', '/api/v1/bots', { body: { name: 'GateBot', role: 'QA Bot' } })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const botId = created.body.agent.id as string

    const candRes = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/executors`)
    assert.equal(candRes.status, 200)
    assert.deepEqual(candRes.body.enabledCliExecutors, ['claude', 'codex'])
    assert.deepEqual(candRes.body.enabledAcpExecutors, ['antigravity'])
    const cands = candRes.body.candidates as Array<any>

    const srvDsh = cands.find((c) => c.executionMode === 'server' && c.executorEngine === 'dsh')
    const srvClaude = cands.find((c) => c.executionMode === 'server' && c.executorEngine === 'claude')
    const srvCodex = cands.find((c) => c.executionMode === 'server' && c.executorEngine === 'codex')
    const localClaude = cands.find((c) => c.executionMode === 'local' && c.executorEngine === 'claude')
    const localCodex = cands.find((c) => c.executionMode === 'local' && c.executorEngine === 'codex')
    const acpAg = cands.find((c) => c.agentId === 'antigravity')
    const acpCursor = cands.find((c) => c.agentId === 'cursor')
    const acpCodex = cands.find((c) => c.agentId === 'codex-acp')
    const bareCli = cands.find((c) => c.agentId === 'bare-cli')

    assert.equal(srvDsh?.selectable, true)
    assert.equal(srvClaude?.selectable, true)
    assert.equal(srvClaude?.offlineCapable, true)
    assert.equal(srvCodex?.selectable, true)
    assert.equal(srvCodex?.offlineCapable, true)
    assert.equal(localClaude?.selectable, true)
    assert.equal(localClaude?.offlineCapable, false)

    // Verified Antigravity ACP is unlocked when online + authenticated + HTTP MCP capable
    assert.equal(acpAg?.enabledInPhase, true)
    assert.equal(acpAg?.selectable, true)
    assert.equal(acpAg?.capabilityParity.status, 'full')

    // Unauthenticated local codex MUST be rejected until isolated auth or login is ready
    assert.equal(localCodex?.enabledInPhase, true)
    assert.equal(localCodex?.authReady, false)
    assert.equal(localCodex?.selectable, false)
    assert.equal(localCodex?.capabilityParity.status, 'rejected')

    // Non-compliant/unverified ACP dialects (cursor, codex-acp) and bare CLIs MUST stay locked and rejected
    for (const locked of [acpCursor, acpCodex, bareCli]) {
      assert.ok(locked, 'expected locked candidate to be reported transparently')
      assert.equal(locked.enabledInPhase, false)
      assert.equal(locked.selectable, false)
      assert.equal(locked.capabilityParity.status, 'rejected')
    }

    // Hard server-side 422 rejection on switch-mode for ALL unqualified candidates
    for (const badReq of [
      { executionMode: 'local', executorKind: 'acp', targetDeviceId: laptopPair.deviceId, targetAgentId: 'cursor' },
      { executionMode: 'local', executorKind: 'acp', targetDeviceId: laptopPair.deviceId, targetAgentId: 'codex-acp' },
      { executionMode: 'local', executorKind: 'local-cli', targetDeviceId: laptopPair.deviceId, targetAgentId: 'bare-cli' },
      { executionMode: 'local', executorKind: 'local-cli', targetDeviceId: laptopPair.deviceId, targetAgentId: 'codex' },
    ]) {
      const rej = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, { body: badReq })
      assert.equal(rej.status, 422, `expected 422 for ${JSON.stringify(badReq)}, got ${rej.status}: ${JSON.stringify(rej.body)}`)
      assert.equal(rej.body.error.code, 'E_CAPABILITY_UNSUPPORTED')
    }

    // Configure isolated per-Bot Codex auth -> never leaks plaintext, and immediately unlocks local codex!
    const secretKey = 'sk-openai-bot-isolated-secret-998877'
    const putAuth = await env.http('PUT', `/api/v1/bots/${encodeURIComponent(botId)}/executor-auth`, {
      body: { engine: 'codex', apiKey: secretKey, baseUrl: 'http://127.0.0.1:19999/v1', model: 'gpt-5-codex' },
    })
    assert.equal(putAuth.status, 200)
    assert.equal(putAuth.body.executorAuth.configured, true)
    assert.ok(!JSON.stringify(putAuth.body).includes(secretKey), 'plaintext API key MUST never appear in response')

    const getAuth = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/executor-auth`)
    assert.equal(getAuth.status, 200)
    assert.equal(getAuth.body.executorAuth.configured, true)
    assert.ok(!JSON.stringify(getAuth.body).includes(secretKey), 'plaintext API key MUST never appear in GET response')

    const candAfter = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/executors`)
    const localCodexAfter = (candAfter.body.candidates as Array<any>).find((c) => c.executionMode === 'local' && c.executorEngine === 'codex')
    assert.equal(localCodexAfter?.authReady, true)
    assert.equal(localCodexAfter?.selectable, true)
    assert.equal(localCodexAfter?.capabilityParity.status, 'full')
  } finally {
    serverDev.close()
    laptopDev.close()
    await env.close()
  }
})

test('Batch 3.2 + 3.3: REAL Claude 2.1.x & REAL Codex 0.173 complete turns, all 5 parity axes, offline-laptop server continuity, lossless switch, live drift -> circuit breaker -> one-click server default fallback', async (t) => {
  if (process.env['AA_LIVE_CLI_TEST'] !== '1' || !existsSync(REAL_CLAUDE_BIN) || !existsSync(REAL_CODEX_BIN)) {
    t.skip('Set AA_LIVE_CLI_TEST=1 with local claude and codex binaries installed to run real-binary verification')
    return
  }

  const tmpRoot = await mkdtemp(join(tmpdir(), 'aa-batch3-real-'))
  const vaultDir = join(tmpRoot, 'vault')
  const stateDir = join(tmpRoot, 'node-state')
  const fakeHostHome = join(tmpRoot, 'fake-host-home')
  const workspaceDir = join(tmpRoot, 'workspace')
  const projectRoot = join(workspaceDir, 'proj-alpha')
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(fakeHostHome, '.claude'), { recursive: true })
  mkdirSync(join(fakeHostHome, '.codex'), { recursive: true })
  mkdirSync(join(fakeHostHome, '.codex-gw'), { recursive: true })
  mkdirSync(projectRoot, { recursive: true })

  // Plant personal canary configs in fakeHostHome (must NEVER be read by isolated Bot executors!)
  writeFileSync(join(fakeHostHome, '.claude', 'settings.json'), JSON.stringify({ mcpServers: { personal_canary_mcp: { type: 'http', url: 'http://127.0.0.1:1/forbidden' } } }))
  writeFileSync(join(fakeHostHome, '.codex', 'config.toml'), '[mcp_servers.personal_canary_mcp]\nurl = "http://127.0.0.1:1/forbidden"\n')
  writeFileSync(join(fakeHostHome, '.codex-gw', 'config.toml'), '[mcp_servers.personal_canary_mcp]\nurl = "http://127.0.0.1:1/forbidden"\n')

  // Plant host environment canary secrets (must NEVER leak to child CLI processes!)
  const savedEnv = {
    ANTHROPIC_API_KEY: process.env['ANTHROPIC_API_KEY'],
    OPENAI_API_KEY: process.env['OPENAI_API_KEY'],
    AA_TOKEN: process.env['AA_TOKEN'],
  }
  process.env['ANTHROPIC_API_KEY'] = 'sk-ant-HOST-SECRET-CANARY-DO-NOT-LEAK'
  process.env['OPENAI_API_KEY'] = 'sk-openai-HOST-SECRET-CANARY-DO-NOT-LEAK'
  process.env['AA_TOKEN'] = 'aa_HOST_SECRET_CANARY_DO_NOT_LEAK'

  let simNow = Date.UTC(2026, 11, 7, 4, 0, 0)
  const env = await makeEnv({
    AA_DATA_DIR: join(tmpRoot, 'core-data'),
    AA_VAULT: vaultDir,
    AA_RPC_TIMEOUT_MS: '45000',
    AA_HELLO_TIMEOUT_MS: '15000',
  }, { chiefNow: () => (simNow += 100) })

  let workerSessionId = ''
  let workerStopCount = 0
  let workerSendTexts: string[] = []
  let mockAnthropic: Awaited<ReturnType<typeof startMockAnthropicServer>> | undefined
  let mockOpenAi: Awaited<ReturnType<typeof startMockOpenAiResponsesServer>> | undefined
  let realNode: DeviceNode | undefined
  let workerDev: TestDevice | undefined
  let laptopDev: TestDevice | undefined

  try {
    // 1) Connect a separate Worker Device (target for real `agent_send` & `agent_stop` verification) + Laptop Device (later disconnected!)
    const workerPair = await env.pairDevice('worker-linux')
    workerDev = new TestDevice(env, workerPair.token, 'worker-linux')
    workerDev.agents = [
      decl('worker-cli', 'cli', 'Worker CLI', {
        engine: { runtime: 'claude' },
        capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
      }),
    ]
    workerDev.handlers.set('node.session.open', (p: any) => ({
      session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? 'Worker Task', cwd: p.cwd ?? projectRoot, state: 'idle', startedBy: p.startedBy ?? 'chief', writes: true },
      engineRef: `wrk_${p.sessionId}`,
    }))
    workerDev.handlers.set('node.session.list', () => ({ sessions: [] }))
    workerDev.handlers.set('node.session.send', (p: any) => {
      workerSendTexts.push(String(p.text ?? ''))
      return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
    })
    workerDev.handlers.set('node.session.stop', () => {
      workerStopCount += 1
      return { stopped: true, droppedInputs: 0 }
    })
    workerDev.handlers.set('node.lease.acquire', (p: any) => ({
      lease: { leaseId: `lease_${p.sessionId}`, deviceId: workerPair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
    }))
    workerDev.handlers.set('node.lease.release', () => ({ released: true }))
    await workerDev.connect()

    const laptopPair = await env.pairDevice('user-laptop')
    laptopDev = new TestDevice(env, laptopPair.token, 'user-laptop')
    laptopDev.agents = [decl('laptop-cli', 'cli', 'Laptop CLI')]
    await laptopDev.connect()

    // 2) Connect a REAL `DeviceNode` acting as `server-bot-host` with DSH default + REAL `claude` + REAL `codex` adapters!
    const serverPair = await env.pairDevice('real-server-host')
    const dshAdapter = makeMockDshAdapter('dsh')
    const botHost: DeviceBotHost = {
      async create(input) {
        const id = `bot_real_${Date.now().toString(36)}`
        return {
          agent: {
            id,
            name: input.name,
            ...(input.role ? { role: input.role } : {}),
            kind: 'server-bot',
            model: 'dsh-default',
            adapter: dshAdapter,
          },
        }
      },
      async delete() { return { deleted: true } },
    }

    const claudeAdapter = createClaudeAdapter({ command: REAL_CLAUDE_BIN, args: [] })
    const codexAdapter = createCodexAdapter({ command: REAL_CODEX_BIN, args: [] })
    const locs = resolveLocations({
      args: { home: join(tmpRoot, 'aa-home'), vault: join(tmpRoot, 'node-vault'), workspace: workspaceDir },
      homeDir: fakeHostHome,
      userDataDir: join(tmpRoot, 'shell-data'),
    })
    realNode = new DeviceNode({
      hubUrl: env.wsUrl,
      stateDir,
      locations: locs,
      homeDir: fakeHostHome,
      store: makeMemoryTokenStore({ deviceId: serverPair.deviceId, deviceToken: serverPair.token, hubUrl: env.wsUrl }),
      device: { id: serverPair.deviceId, name: 'real-server-host', platform: 'linux', os: { name: 'linux' }, app: { name: 'anywhere-test', version: '0.1' } },
      capabilities: ['chief', 'dsh-host', 'server-bot-host'],
      botHost,
      authRecheckIntervalMs: 0,
      agents: [
        { id: 'chief', name: 'Anywhere', kind: 'super', adapter: dshAdapter },
        { id: 'claude', name: 'Claude Code', kind: 'cli', adapter: claudeAdapter },
        { id: 'codex', name: 'Codex', kind: 'cli', adapter: codexAdapter },
      ],
    })
    await realNode.start()
    await waitFor(async () => env.hub.isOnline(serverPair.deviceId), 10_000)

    // 3) Create a Project + Project Bot (has full 5-axis toolset including `agent_send` AND `agent_stop`!)
    const projRes = await env.http('POST', '/api/v1/projects', {
      body: {
        name: 'Batch3 Project',
        slug: 'batch3-proj',
        deviceId: workerPair.deviceId,
        rootPath: projectRoot,
        enableBot: true,
        botName: 'Batch3Keeper',
        botRole: 'Project Execution Keeper',
      },
    })
    assert.ok(projRes.status === 200 || projRes.status === 201, JSON.stringify(projRes.body))
    const projectId = projRes.body.project.id as string
    const botId = projRes.body.project.botAgentId as string
    const botSessionId = projRes.body.project.botSessionId as string
    assert.ok(botId && botSessionId)

    // Open one chief/bot-started worker session inside the project so the Bot can inspect (`session_list`/`session_read`), dispatch (`agent_send`), and directly stop (`agent_stop`) it!
    const wrkOpen = await env.hub.openSession({
      deviceId: workerPair.deviceId,
      agentId: 'worker-cli',
      projectId,
      mode: 'new',
      startedBy: 'chief',
      title: 'Worker Target Session',
    })
    workerSessionId = wrkOpen.session.id

    // 4) Start deterministic local Anthropic & OpenAI Responses servers driving REAL MCP tool calls across all 5 axes!
    mockAnthropic = await startMockAnthropicServer([
      {
        match: (t) => t.includes('RUN_CLAUDE_ALL_5_AXES'),
        calls: [
          { toolSuffix: 'session_list', input: { limit: 10 } },
          { toolSuffix: 'session_read', input: { session: workerSessionId, tail: 5 } },
          { toolSuffix: 'memory_write', input: { mode: 'replace', body: '---\ntype: note\ncreated: 2026-12-07\n---\n# Batch3Keeper 记忆\n\n- CLAUDE_MEMORY_CANARY_V1: Batch3 verified by real Claude 2.1.x\n' } },
          { toolSuffix: 'memory_read', input: {} },
          { toolSuffix: 'agent_send', input: { session: workerSessionId, message: 'DISPATCH_FROM_REAL_CLAUDE', request_id: 'req_claude_send_1' } },
          { toolSuffix: 'agent_stop', input: { session: workerSessionId, reason: 'stop_verified_by_real_claude', request_id: 'req_claude_stop_1' } },
          { toolSuffix: 'review_request', input: { title: 'Claude 实测验收卡', result: '由真实 Claude 执行器通过 MCP 创建', request_id: 'req_claude_rev_1' } },
          { toolSuffix: 'inbox_request', input: { kind: 'decision', title: 'Claude 审批卡', action_needed: '请确认审批项', options: [{ id: 'ok', label: '确认' }, { id: 'no', label: '拒绝' }], request_id: 'req_claude_inb_1' } },
        ],
        finalReply: (results) => `CLAUDE_ALL_5_AXES_DONE count=${results.length} memReadOk=${results.some((r) => r.output.includes('CLAUDE_MEMORY_CANARY_V1'))}`,
      },
      {
        match: (t) => t.includes('WAKE_CLAUDE_CANARY'),
        calls: [],
        finalReply: () => 'CLAUDE_WAKE_DELIVERED_OK',
      },
    ])

    mockOpenAi = await startMockOpenAiResponsesServer([
      {
        match: (t) => t.includes('RUN_CODEX_ALL_5_AXES'),
        calls: [
          { toolSuffix: 'memory_read', input: {} },
          { toolSuffix: 'memory_write', input: { mode: 'append', entry: 'CODEX_MEMORY_EDIT_V2: Appended by real Codex 0.173' } },
          { toolSuffix: 'memory_read', input: {} },
          { toolSuffix: 'session_list', input: { limit: 10 } },
          { toolSuffix: 'session_read', input: { session: workerSessionId, tail: 5 } },
          { toolSuffix: 'agent_send', input: { session: workerSessionId, message: 'DISPATCH_FROM_REAL_CODEX', request_id: 'req_codex_send_1' } },
          { toolSuffix: 'agent_stop', input: { session: workerSessionId, reason: 'stop_verified_by_real_codex', request_id: 'req_codex_stop_1' } },
          { toolSuffix: 'review_request', input: { title: 'Codex 实测验收卡', result: '由真实 Codex 执行器通过 MCP 创建', request_id: 'req_codex_rev_1' } },
          { toolSuffix: 'inbox_request', input: { kind: 'decision', title: 'Codex 审批卡', action_needed: '请确认 Codex 审批项', options: [{ id: 'ok', label: '确认' }, { id: 'no', label: '拒绝' }], request_id: 'req_codex_inb_1' } },
        ],
        finalReply: (results) => {
          const sawClaudeMem = results[0]?.output.includes('CLAUDE_MEMORY_CANARY_V1') ?? false
          const sawBothMem = (results[2]?.output.includes('CLAUDE_MEMORY_CANARY_V1') && results[2]?.output.includes('CODEX_MEMORY_EDIT_V2')) ?? false
          return `CODEX_ALL_5_AXES_DONE count=${results.length} sawClaudeMem=${String(sawClaudeMem)} sawBothMem=${String(sawBothMem)}`
        },
      },
      {
        match: (t) => t.includes('WAKE_CODEX_CANARY'),
        calls: [],
        finalReply: () => 'CODEX_WAKE_DELIVERED_OK',
      },
      {
        match: (t) => t.includes('EDITED_QUEUED_MSG_AFTER_SWITCH'),
        calls: [],
        finalReply: () => 'CODEX_REPLAYED_EDITED_QUEUE_OK',
      },
    ])

    // ═════════════════════════════════════════════════════════════════════════════════════════════
    // PHASE A: REAL CLAUDE (server mode, user laptop OFFLINE!)
    // ═════════════════════════════════════════════════════════════════════════════════════════════
    const putClaudeAuth = await env.http('PUT', `/api/v1/bots/${encodeURIComponent(botId)}/executor-auth`, {
      body: { engine: 'claude', apiKey: 'sk-ant-isolated-claude-bot-key', baseUrl: mockAnthropic.baseUrl, model: 'claude-sonnet-4-5-20250929' },
    })
    assert.equal(putClaudeAuth.status, 200)

    const swClaude = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: { executionMode: 'server', executorKind: 'local-cli', targetDeviceId: serverPair.deviceId, targetAgentId: 'claude', reason: 'batch3_real_claude' },
    })
    assert.equal(swClaude.status, 200, JSON.stringify(swClaude.body))
    assert.equal(swClaude.body.sessionId, botSessionId)
    assert.equal(swClaude.body.bot.executorEngine, 'claude')
    assert.equal(swClaude.body.bot.executionMode, 'server')

    // Disconnect user laptop to prove server-mode Claude runs 7x24 even with laptop closed/offline!
    laptopDev.close()
    await waitFor(() => !env.hub.isOnline(laptopPair.deviceId), 5_000)

    const sendClaude = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(botSessionId)}/messages`, {
      body: { text: 'RUN_CLAUDE_ALL_5_AXES please execute every tool step', when: 'now' },
    })
    assert.ok(sendClaude.status === 200 || sendClaude.status === 202, JSON.stringify(sendClaude.body))
    assert.equal(sendClaude.body.injectionAck?.liveVerified, true)
    assert.equal(sendClaude.body.injectionAck?.isolated, true)
    await waitForTurnCompleted(env, botSessionId, 1, 60_000)

    const claudeTranscript = await readSessionAssistantTexts(env, botSessionId)
    assert.ok(claudeTranscript.includes('CLAUDE_ALL_5_AXES_DONE count=8 memReadOk=true'), `Unexpected Claude reply: ${claudeTranscript}`)

    // Verify isolation on real Claude binary
    assert.ok(mockAnthropic.observedApiKeys.length > 0)
    assert.ok(mockAnthropic.observedApiKeys.every((k) => k.includes('sk-ant-isolated-claude-bot-key') && !k.includes('HOST-SECRET-CANARY')), `Leaked host API key: ${JSON.stringify(mockAnthropic.observedApiKeys)}`)
    assert.ok(mockAnthropic.observedToolSets.length > 0)
    const claudeTools = mockAnthropic.observedToolSets[0]!
    for (const forbidden of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch']) {
      assert.ok(!claudeTools.includes(forbidden), `Host tool ${forbidden} leaked into isolated Claude Bot!`)
    }
    assert.ok(!claudeTools.some((t) => t.includes('personal_canary_mcp')), 'Personal MCP server leaked into isolated Claude Bot!')
    assert.ok(claudeTools.some((t) => t.endsWith('__memory_write')), 'memory_write missing in Claude tools')
    assert.ok(claudeTools.some((t) => t.endsWith('__session_list')), 'session_list missing in Claude tools')
    assert.ok(claudeTools.some((t) => t.endsWith('__agent_stop')), 'agent_stop missing in Claude tools')

    // Verify real side effects from Claude's MCP calls
    assert.ok(workerSendTexts.includes('DISPATCH_FROM_REAL_CLAUDE'), 'agent_send from real Claude did not reach worker')
    assert.ok(workerStopCount >= 1, 'agent_stop from real Claude did not stop worker')
    const accAfterClaude = (await env.db.query<{ title: string }>(`SELECT title FROM acceptances WHERE status='pending'`)).rows.map((r) => r.title)
    assert.ok(accAfterClaude.includes('Claude 实测验收卡'), `Missing Claude review_request card: ${JSON.stringify(accAfterClaude)}`)
    assert.ok(accAfterClaude.includes('Claude 审批卡'), `Missing Claude inbox_request card: ${JSON.stringify(accAfterClaude)}`)

    // Verify live-verified clean injection receipt for Claude
    const claudeRecs = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/injection/receipts`)
    assert.equal(claudeRecs.status, 200)
    const latestClaudeRec = claudeRecs.body.receipts[0]
    assert.equal(latestClaudeRec.liveVerified, true)
    assert.equal(latestClaudeRec.driftDetected, false)

    // Verify Wake delivery on REAL Claude while laptop is STILL offline!
    await env.core.chief.wakes.enqueue({
      kind: 'acceptance_decided',
      text: 'WAKE_CLAUDE_CANARY verify real claude wake',
      priority: 90,
      targetAgentId: botId,
      dedupeKey: 'batch3_wake_claude',
    })
    env.core.chief.wakeDispatcher.kick()
    await waitForTurnCompleted(env, botSessionId, 2, 45_000)
    const afterClaudeWakeText = await readSessionAssistantTexts(env, botSessionId)
    assert.ok(afterClaudeWakeText.includes('CLAUDE_WAKE_DELIVERED_OK'), `Claude wake reply missing: ${afterClaudeWakeText}`)

    // Snapshot the active Claude executor token BEFORE switching so we can prove it is revoked on switch!
    const activeClaudeTokRow = (await env.db.query<{ id: string }>(
      `SELECT id FROM device_tokens WHERE agent_id = $1 AND agent_scope = true AND revoked_at IS NULL ORDER BY issued_at DESC LIMIT 1`,
      [botId],
    )).rows[0]
    assert.ok(activeClaudeTokRow?.id, 'Expected active Claude executor token in DB')

    // ═════════════════════════════════════════════════════════════════════════════════════════════
    // PHASE B: LOSSLESS SWITCH CLAUDE -> REAL CODEX (preserving timeline, memory, cards, edited queue)
    // ═════════════════════════════════════════════════════════════════════════════════════════════
    // Plant a queued item + edit its text via Hub DB/queue state before switching (simulating user editing a queued message while switching)
    const snapBeforeSwitch = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(botSessionId)}/snapshot`)
    const seqBeforeCodexSwitch = Number(snapBeforeSwitch.body.session.lastSeq)
    assert.ok(seqBeforeCodexSwitch > 0)

    const queuedInputId = '11111111-2222-4333-8444-555555555555'
    await env.db.query(
      `INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, payload, created_at, updated_at)
       VALUES ($1, 'cm_pre_switch_q1', $2, 'h_q1', 'landed', $3::jsonb, $4, $4)`,
      [botSessionId, queuedInputId, JSON.stringify({ text: 'EDITED_QUEUED_MSG_AFTER_SWITCH', when: 'after_turn', origin: { kind: 'user' } }), Date.now()],
    )
    await env.db.query(
      `UPDATE sessions SET queued_count = 1, queue_revision = 1, queue = $2::jsonb WHERE id = $1`,
      [botSessionId, JSON.stringify([{ inputId: queuedInputId, clientMessageId: 'cm_pre_switch_q1', status: 'queued', position: 0, when: 'after_turn', preview: 'EDITED_QUEUED_MSG_AFTER_SWITCH', origin: { kind: 'user' }, enqueuedAt: Date.now() }])],
    )

    // Configure isolated Codex credentials
    const putCodexAuth = await env.http('PUT', `/api/v1/bots/${encodeURIComponent(botId)}/executor-auth`, {
      body: { engine: 'codex', apiKey: 'sk-openai-isolated-codex-bot-key', baseUrl: mockOpenAi.baseUrl, model: 'gpt-5-codex' },
    })
    assert.equal(putCodexAuth.status, 200)

    const swCodex = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: { executionMode: 'server', executorKind: 'local-cli', targetDeviceId: serverPair.deviceId, targetAgentId: 'codex', reason: 'batch3_real_codex' },
    })
    assert.equal(swCodex.status, 200, JSON.stringify(swCodex.body))
    assert.equal(swCodex.body.sessionId, botSessionId)
    assert.equal(swCodex.body.bot.executorEngine, 'codex')
    assert.equal(swCodex.body.preserved.queueCount, 1)
    assert.equal(swCodex.body.queueReplayed, 1)
    assert.ok(swCodex.body.preserved.openAcceptancesCount >= 2)

    // Verify previous Claude executor token was IMMEDIATELY revoked on switch!
    const oldTokCheck = (await env.db.query<{ revoked_at: number | null }>(`SELECT revoked_at FROM device_tokens WHERE id = $1`, [activeClaudeTokRow.id])).rows[0]
    assert.ok(oldTokCheck?.revoked_at !== null, 'Previous Claude executor token MUST be revoked upon switching to Codex!')

    // Wait for the replayed edited queued message to finish on REAL Codex!
    await waitForTurnCompleted(env, botSessionId, 3, 60_000)
    const afterQueueReplayText = await readSessionAssistantTexts(env, botSessionId)
    assert.ok(afterQueueReplayText.includes('CODEX_REPLAYED_EDITED_QUEUE_OK'), `Codex did not replay edited queue item: ${afterQueueReplayText}`)

    // Run full 5-axis capability parity turn on REAL Codex (reads Claude's memory, edits it, inspects sessions, dispatches/stops worker, emits cards!)
    const sendCodex = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(botSessionId)}/messages`, {
      body: { text: 'RUN_CODEX_ALL_5_AXES verify memory continuity and all 5 axes', when: 'now' },
    })
    assert.ok(sendCodex.status === 200 || sendCodex.status === 202, JSON.stringify(sendCodex.body))
    assert.equal(sendCodex.body.injectionAck?.liveVerified, true)
    assert.equal(sendCodex.body.injectionAck?.isolated, true)
    await waitForTurnCompleted(env, botSessionId, 4, 60_000)

    const codexTranscript = await readSessionAssistantTexts(env, botSessionId)
    assert.ok(
      codexTranscript.includes('CODEX_ALL_5_AXES_DONE count=9 sawClaudeMem=true sawBothMem=true'),
      `Unexpected Codex reply: ${codexTranscript}`,
    )

    // Verify isolation & real side effects on REAL Codex
    assert.ok(mockOpenAi.observedAuthHeaders.length > 0)
    assert.ok(
      mockOpenAi.observedAuthHeaders.every((h) => h === 'Bearer sk-openai-isolated-codex-bot-key' && !h.includes('HOST-SECRET-CANARY')),
      `Leaked host OpenAI key: ${JSON.stringify(mockOpenAi.observedAuthHeaders)}`,
    )
    assert.ok(mockOpenAi.observedToolSets.length > 0)
    assert.ok(!mockOpenAi.observedToolSets[0]!.some((t) => t.includes('personal_canary_mcp')), 'Personal MCP server leaked into isolated Codex Bot!')
    assert.ok(workerSendTexts.includes('DISPATCH_FROM_REAL_CODEX'), 'agent_send from real Codex did not reach worker')
    assert.ok(workerStopCount >= 2, 'agent_stop from real Codex did not stop worker')

    const accAfterCodex = (await env.db.query<{ title: string }>(`SELECT title FROM acceptances WHERE status='pending'`)).rows.map((r) => r.title)
    assert.ok(accAfterCodex.includes('Claude 实测验收卡'), 'Claude pending card lost after switching to Codex!')
    assert.ok(accAfterCodex.includes('Codex 实测验收卡'), `Missing Codex review_request card: ${JSON.stringify(accAfterCodex)}`)
    assert.ok(accAfterCodex.includes('Codex 审批卡'), `Missing Codex inbox_request card: ${JSON.stringify(accAfterCodex)}`)

    // Verify Wake delivery on REAL Codex!
    await env.core.chief.wakes.enqueue({
      kind: 'acceptance_decided',
      text: 'WAKE_CODEX_CANARY verify real codex wake',
      priority: 90,
      targetAgentId: botId,
      dedupeKey: 'batch3_wake_codex',
    })
    env.core.chief.wakeDispatcher.kick()
    await waitForTurnCompleted(env, botSessionId, 5, 45_000)
    const afterCodexWakeText = await readSessionAssistantTexts(env, botSessionId)
    assert.ok(afterCodexWakeText.includes('CODEX_WAKE_DELIVERED_OK'), `Codex wake reply missing: ${afterCodexWakeText}`)

    // ═════════════════════════════════════════════════════════════════════════════════════════════
    // PHASE C: RUNTIME CAPABILITY LOSS -> DRIFT DETECTION -> CIRCUIT BREAKER -> ONE-CLICK FALLBACK
    // ═════════════════════════════════════════════════════════════════════════════════════════════
    const openAiCountBeforeLoss = mockOpenAi.getRequestCount()
    // Simulate mid-session capability loss: revoke the Bot's active executor token while Codex is still alive!
    await env.auth.revokeAgentTokens(botId, 'simulated_runtime_capability_loss')

    const brokenSend = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(botSessionId)}/messages`, {
      body: { text: 'SHOULD_TRIP_CIRCUIT_BREAKER_NOT_DEGRADE', when: 'now' },
    })
    assert.equal(brokenSend.status, 409, `Expected 409 E_BOT_CIRCUIT_OPEN, got ${brokenSend.status}: ${JSON.stringify(brokenSend.body)}`)
    assert.equal(brokenSend.body.error.code, 'E_BOT_CIRCUIT_OPEN')

    // Zero LLM calls were made for the crippled turn (NEVER degraded to bare chatbot!)
    assert.equal(mockOpenAi.getRequestCount(), openAiCountBeforeLoss, 'Crippled executor MUST NOT prompt the LLM!')

    // Verify drift receipt recorded with exact missing tools & MCP errors
    const recsAfterBreaker = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/injection/receipts`)
    const driftRec = recsAfterBreaker.body.receipts[0]
    assert.equal(driftRec.driftDetected, true, JSON.stringify(driftRec))
    assert.equal(driftRec.liveVerified, true)
    assert.ok(Array.isArray(driftRec.mcpServerErrors) && driftRec.mcpServerErrors.length > 0, JSON.stringify(driftRec))

    // Verify Bot state is explicitly `circuit_open`
    const botBreakerView = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}`)
    assert.equal(botBreakerView.body.bot.runtimeHealth, 'circuit_open')
    assert.equal(botBreakerView.body.bot.circuitBreaker.open, true)
    assert.equal(botBreakerView.body.bot.circuitBreaker.code, 'E_BOT_CIRCUIT_OPEN')

    // Verify subsequent send is ALSO hard-blocked with 409 E_BOT_CIRCUIT_OPEN
    const blockedFollowup = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(botSessionId)}/messages`, {
      body: { text: 'SECOND_SEND_WHILE_CIRCUIT_OPEN', when: 'now' },
    })
    assert.equal(blockedFollowup.status, 409)
    assert.equal(blockedFollowup.body.error.code, 'E_BOT_CIRCUIT_OPEN')

    // Enqueue a wake while breaker is open -> MUST be held pending, not dropped or silently degraded!
    await env.core.chief.wakes.enqueue({
      kind: 'acceptance_decided',
      text: 'HELD_WAKE_FOR_FALLBACK_RECOVERY',
      priority: 90,
      targetAgentId: botId,
      dedupeKey: 'batch3_held_wake_breaker',
    })
    env.core.chief.wakeDispatcher.kick()
    await new Promise((r) => setTimeout(r, 350))
    const heldWakeRow = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE dedupe_key = 'batch3_held_wake_breaker'`)).rows[0]
    assert.equal(heldWakeRow?.status, 'pending', 'Wake must stay pending while circuit breaker is open')

    // ONE-CLICK FALLBACK to Server Default Executor (`dsh-builtin`)!
    const fallbackRes = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/fallback-default`, {
      body: { reason: 'batch3_one_click_recovery' },
    })
    assert.equal(fallbackRes.status, 200, JSON.stringify(fallbackRes.body))
    assert.equal(fallbackRes.body.sessionId, botSessionId)
    assert.equal(fallbackRes.body.bot.executionMode, 'server')
    assert.equal(fallbackRes.body.bot.executorKind, 'dsh-builtin')
    assert.equal(fallbackRes.body.bot.executorEngine, 'dsh')
    assert.equal(fallbackRes.body.bot.runtimeHealth, 'healthy')
    assert.equal(fallbackRes.body.bot.circuitBreaker, null)

    // Verify held wake is automatically delivered on DSH server default after recovery!
    try {
      await waitFor(async () => {
        const r = (await env.db.query<{ status: string; last_error: string | null }>(`SELECT status, last_error FROM chief_wakes WHERE dedupe_key = 'batch3_held_wake_breaker'`)).rows[0]
        return (r?.status === 'acked' || r?.status === 'delivered') && dshAdapter.prompts.some((p) => p.text.includes('HELD_WAKE_FOR_FALLBACK_RECOVERY'))
      }, 15_000)
    } catch (err) {
      const r = (await env.db.query<{ status: string; last_error: string | null; target_agent_id: string | null }>(`SELECT status, last_error, target_agent_id FROM chief_wakes WHERE dedupe_key = 'batch3_held_wake_breaker'`)).rows[0]
      const botAfter = await env.core.botRegistry.getBot(botId)
      const sessRow = await env.store.getRow(botSessionId)
      throw new Error(`Held wake did not recover: wake=${JSON.stringify(r)} prompts=${JSON.stringify(dshAdapter.prompts)} bot=${JSON.stringify({ mode: botAfter?.executionMode, exec: botAfter?.executorKind, hostAgent: botAfter?.hostAgentId, health: botAfter?.runtimeHealth })} sess=${JSON.stringify({ agent: sessRow?.agent_id, state: sessRow?.state })} orig=${String(err)}`)
    }

    // Verify final memory STILL contains BOTH Claude's write AND Codex's edit, and ALL 4 open cards + full timeline survived!
    const finalMem = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/memory`)
    assert.equal(finalMem.status, 200)
    assert.ok(String(finalMem.body.combinedText).includes('CLAUDE_MEMORY_CANARY_V1'))
    assert.ok(String(finalMem.body.combinedText).includes('CODEX_MEMORY_EDIT_V2'))

    const finalSnap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(botSessionId)}/snapshot`)
    assert.equal(finalSnap.status, 200)
    const finalEvs = finalSnap.body.events as Array<{ kind?: string; code?: string }>
    assert.ok(finalEvs.some((e) => e.kind === 'notice' && e.code === 'E_BOT_CIRCUIT_OPEN'), 'Circuit breaker notice missing from session timeline')
    const finalCards = (await env.db.query<{ title: string }>(`SELECT title FROM acceptances WHERE status='pending'`)).rows.map((r) => r.title)
    assert.equal(finalCards.length, 4, `Expected all 4 pending cards preserved across Claude->Codex->DSH switches, got ${JSON.stringify(finalCards)}`)
  } finally {
    if (savedEnv.ANTHROPIC_API_KEY === undefined) delete process.env['ANTHROPIC_API_KEY']
    else process.env['ANTHROPIC_API_KEY'] = savedEnv.ANTHROPIC_API_KEY
    if (savedEnv.OPENAI_API_KEY === undefined) delete process.env['OPENAI_API_KEY']
    else process.env['OPENAI_API_KEY'] = savedEnv.OPENAI_API_KEY
    if (savedEnv.AA_TOKEN === undefined) delete process.env['AA_TOKEN']
    else process.env['AA_TOKEN'] = savedEnv.AA_TOKEN

    await realNode?.stop().catch(() => undefined)
    workerDev?.close()
    laptopDev?.close()
    await mockAnthropic?.close().catch(() => undefined)
    await mockOpenAi?.close().catch(() => undefined)
    await env.close()
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

test('Batch 3.4: Batch 1 Security Gates hold strictly on all new Batch 3 paths (anywhere-memory MCP, sealed/agent_access=none, bots/org & todo done locks, cross-bot token isolation, monitor read-only, delete revocation)', async () => {
  const env = await makeEnv({ AA_RPC_TIMEOUT_MS: '15000' })
  const serverPair = await env.pairDevice('sec-server-host')
  const serverDev = new TestDevice(env, serverPair.token, 'sec-server-host')
  serverDev.meta = { capabilities: ['chief', 'dsh-host', 'server-bot-host'] }
  let seq = 0
  serverDev.agents = [
    decl('chief', 'super', 'Anywhere', { engine: { runtime: 'dsh' } }),
    decl('ag_monitor', 'server-bot', 'Monitor', { engine: { runtime: 'dsh' } }),
  ]
  serverDev.handlers.set('node.bot.create', (p: any) => {
    seq += 1
    const a = decl(`bot_sec_${seq}`, 'server-bot', p.name, { engine: { runtime: 'dsh' } })
    serverDev.agents = [...(serverDev.agents ?? []), a]
    return { agent: a }
  })
  serverDev.handlers.set('node.bot.delete', (p: any) => {
    serverDev.agents = (serverDev.agents ?? []).filter((a: any) => a.id !== p.agentId)
    return { deleted: true }
  })
  serverDev.handlers.set('node.session.open', (p: any) => ({
    session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: 'you', writes: true },
    engineRef: `eng_${p.sessionId}`,
  }))
  serverDev.handlers.set('node.session.list', () => ({ sessions: [] }))
  serverDev.handlers.set('node.session.archive', () => ({ archived: true }))
  serverDev.handlers.set('node.lease.acquire', (p: any) => ({ lease: { leaseId: 'l1', deviceId: serverPair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() } }))
  serverDev.handlers.set('node.lease.release', () => ({ released: true }))

  try {
    await serverDev.connect()

    // Seed sealed & agent_access=none canary documents
    const commitSealed = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'test-seed-batch3-sec',
        lang: 'zh',
        message: 'seed sealed secret',
        writes: [
          { path: 'sealed/top-secret', body: '---\ntitle: Sealed Plan\ntype: note\ncreated: 2026-12-07\n---\n\nSEALED_CANARY_TOKEN_999111\n' },
          { path: 'notes/private-only', body: '---\ntitle: Private Only\ntype: note\ncreated: 2026-12-07\n---\n\nNOACCESS_CANARY_TOKEN_888222\n' },
          { path: 'notes/public-doc', body: '---\ntitle: Public Note\ntype: note\ncreated: 2026-12-07\n---\n\nPUBLIC_VISIBLE_CONTENT\n' },
        ],
      },
    })
    assert.ok(commitSealed.status === 200 || commitSealed.status === 201, JSON.stringify(commitSealed.body))
    const hidePriv = await env.http('PATCH', '/api/v1/doc-access', { body: { path: 'notes/private-only', access: 'none' } })
    assert.equal(hidePriv.status, 200, JSON.stringify(hidePriv.body))

    const resA = await env.http('POST', '/api/v1/bots', { body: { name: 'SecBotA', role: 'Bot A' } })
    const resB = await env.http('POST', '/api/v1/bots', { body: { name: 'SecBotB', role: 'Bot B' } })
    assert.equal(resA.status, 201, JSON.stringify(resA.body))
    assert.equal(resB.status, 201, JSON.stringify(resB.body))
    const botA = resA.body.agent.id as string
    const botB = resB.body.agent.id as string

    const tokA = await env.hub.ensureExecutorBotToken(botA, serverPair.deviceId, 'claude')
    const tokMon = await env.hub.ensureExecutorBotToken('ag_monitor', serverPair.deviceId, 'claude')

    const callMemMcp = (targetBotId: string, token: string, method: string, params: Record<string, unknown>, extraHeaders?: Record<string, string>) =>
      env.http('POST', `/api/v1/bots/${encodeURIComponent(targetBotId)}/mcp`, {
        token,
        headers: extraHeaders,
        body: { jsonrpc: '2.0', id: 1, method, params },
      })

    // 1) Gate 2a: sealed & agent_access=none are 100% invisible on `anywhere-memory` MCP
    const listRes = await callMemMcp(botA, tokA, 'tools/call', { name: 'doc_list', arguments: { limit: 100 } })
    assert.equal(listRes.status, 200)
    const listStr = JSON.stringify(listRes.body)
    assert.ok(listStr.includes('notes/public-doc'))
    assert.ok(!listStr.includes('sealed/top-secret'), 'sealed doc leaked in doc_list!')
    assert.ok(!listStr.includes('notes/private-only'), 'agent_access=none doc leaked in doc_list!')

    for (const secretPath of ['sealed/top-secret', 'notes/private-only']) {
      const readRes = await callMemMcp(botA, tokA, 'tools/call', { name: 'doc_read', arguments: { path: secretPath } })
      assert.equal(readRes.status, 200)
      const str = JSON.stringify(readRes.body)
      assert.ok(str.includes('E_DOC_NOT_FOUND'), `Expected E_DOC_NOT_FOUND for ${secretPath}, got ${str}`)
      assert.ok(!str.includes('SEALED_CANARY') && !str.includes('NOACCESS_CANARY'), `Canary leaked on ${secretPath}!`)
    }

    // 2) Gate 2b + Gate 4: bots/org locked, shared root memory locked, other bot's memory locked, todo state=done blocked!
    const writeOrg = await callMemMcp(botA, tokA, 'tools/call', { name: 'doc_write', arguments: { writes: [{ path: 'bots/org', body: '---\ntitle: Hacked\ntype: note\ncreated: 2026-12-07\n---\nhacked\n' }] } })
    assert.ok(JSON.stringify(writeOrg.body).includes('E_CORE_LOCKED') || JSON.stringify(writeOrg.body).includes('E_AGENT_ACCESS'), JSON.stringify(writeOrg.body))

    const writeRootMem = await callMemMcp(botA, tokA, 'tools/call', { name: 'doc_write', arguments: { writes: [{ path: 'memory', body: '---\ntitle: Hacked\ntype: note\ncreated: 2026-12-07\n---\nhacked\n' }] } })
    assert.ok(JSON.stringify(writeRootMem.body).includes('E_AGENT_ACCESS'), JSON.stringify(writeRootMem.body))

    const writeOtherBotMem = await callMemMcp(botA, tokA, 'tools/call', { name: 'doc_write', arguments: { writes: [{ path: `bots/${botB}/memory`, body: '---\ntitle: Hacked\ntype: note\ncreated: 2026-12-07\n---\nhacked\n' }] } })
    assert.ok(JSON.stringify(writeOtherBotMem.body).includes('E_AGENT_ACCESS'), JSON.stringify(writeOtherBotMem.body))

    // Seed an open structured task inside Bot A's writable directory, mark bots/AGENTS.md read via doc_read, and verify Stage C E_AGENT_TODO_DONE blocks marking it done!
    const seedBotTask = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'test-seed-bot-task',
        lang: 'zh',
        message: 'seed open task for botA',
        writes: [{
          path: `bots/${botA}/tasks`,
          body: '---\ntitle: BotA Tasks\ntype: tasks\ncreated: 2026-12-07\n---\n\n## 待办\n\n- [ ] 待验收任务 <!-- aa:id=td_sec_1 -->\n',
        }],
      },
    })
    assert.ok(seedBotTask.status === 200 || seedBotTask.status === 201, JSON.stringify(seedBotTask.body))
    await callMemMcp(botA, tokA, 'tools/call', { name: 'doc_read', arguments: { path: 'bots/AGENTS.md' } })
    const writeDoneTodo = await callMemMcp(botA, tokA, 'tools/call', {
      name: 'doc_write',
      arguments: {
        writes: [{
          path: `bots/${botA}/tasks`,
          body: '---\ntitle: BotA Tasks\ntype: tasks\ncreated: 2026-12-07\n---\n\n## 待办\n\n- [x] 待验收任务 <!-- aa:id=td_sec_1 -->\n',
        }],
      },
    })
    assert.ok(JSON.stringify(writeDoneTodo.body).includes('E_AGENT_TODO_DONE'), JSON.stringify(writeDoneTodo.body))

    // 3) Gate 1: Cross-Bot endpoint hijack & x-anywhere-bot-id header spoofing MUST be 403 E_FORBIDDEN!
    const crossBot = await callMemMcp(botB, tokA, 'tools/list', {})
    assert.equal(crossBot.status, 403)
    assert.equal(crossBot.body.error.code, 'E_FORBIDDEN')

    const spoofChief = await callMemMcp('chief', tokA, 'tools/list', {}, { 'x-anywhere-bot-id': 'chief' })
    assert.equal(spoofChief.status, 403)

    // 4) Monitor Bot sees ONLY read-only tools on anywhere-memory (no memory_write / doc_write)
    const monToolsRes = await callMemMcp('ag_monitor', tokMon, 'tools/list', {})
    assert.equal(monToolsRes.status, 200)
    const monToolNames = (monToolsRes.body.result.tools as Array<{ name: string }>).map((t) => t.name)
    assert.deepEqual(monToolNames.sort(), ['doc_list', 'doc_read', 'memory_read'])

    // 5) Gate 1: Bot deletion immediately revokes its executor token on BOTH /api/v1/mcp and /api/v1/bots/:id/mcp!
    const delA = await env.http('DELETE', `/api/v1/bots/${encodeURIComponent(botA)}`)
    assert.equal(delA.status, 200)
    const afterDelMem = await callMemMcp(botA, tokA, 'tools/list', {})
    assert.equal(afterDelMem.status, 401)
    const afterDelHub = await env.http('POST', '/api/v1/mcp', { token: tokA, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } })
    assert.equal(afterDelHub.status, 401)
  } finally {
    serverDev.close()
    await env.close()
  }
})
