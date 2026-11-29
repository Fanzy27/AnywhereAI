// Real HTTP JSON-RPC 2.0 MCP client over Core's POST /api/v1/mcp, plus hard Safety Guard
// blocking external network / device-exec side effects (browser_*, device_call, agent_send, session_open/resume)
// and recording any attempted unsafe call into telemetry.
import { randomUUID } from 'node:crypto'

/** Tools hard-blocked in simulation so ZERO external network or local device execution can ever happen. */
export const BLOCKED_MCP_TOOLS = new Set([
  'browser_open',
  'browser_read',
  'browser_click',
  'browser_type',
  'browser_press',
  'browser_tabs',
  'browser_close',
  'browser_screenshot',
  'browser_login_status',
  'browser_import_cookies',
  'device_call',
  'agent_send',
  'session_open',
  'session_resume',
])

const MCP_PREFIX = 'mcp__anywhere__'

/** Normalize MCP JSON Schema slightly so OpenAI-compatible function calling accepts it strictly. */
function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} }
  const out = { ...schema }
  if (!out.type) out.type = 'object'
  if (out.type === 'object' && !out.properties) out.properties = {}
  return out
}

export async function createMcpBridge({ baseUrl, token, actor, telemetry, includeAskUser = false }) {
  async function rpc(method, params = {}) {
    const res = await fetch(`${baseUrl}/api/v1/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await res.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error(`MCP HTTP ${res.status}: non-JSON body: ${text.slice(0, 300)}`)
    }
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status}: ${JSON.stringify(data).slice(0, 300)}`)
    }
    if (data.error) {
      throw new Error(`MCP RPC error ${data.error.code}: ${data.error.message}`)
    }
    return data.result
  }

  // Real initialize + tools/list handshake against Core's McpServer
  await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: `sim-${actor}`, version: '0.1.0' }, capabilities: {} })
  const listed = await rpc('tools/list', {})
  const serverTools = Array.isArray(listed?.tools) ? listed.tools : []

  const declarations = serverTools.map((t) => ({
    type: 'function',
    function: {
      name: `${MCP_PREFIX}${t.name}`,
      description: String(t.description ?? '').slice(0, 1024),
      parameters: normalizeSchema(t.inputSchema),
    },
  }))

  if (includeAskUser) {
    declarations.push({
      type: 'function',
      function: {
        name: 'ask_user_question',
        description: 'Ask the user a confirmation or clarifying question (with optional choices) when an action is high-risk, irreversible, involves spending/external sending/deleting, or is genuinely ambiguous.',
        parameters: {
          type: 'object',
          properties: {
            questions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  question: { type: 'string' },
                  options: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        label: { type: 'string' },
                        description: { type: 'string' },
                      },
                      required: ['label'],
                    },
                  },
                  multi_select: { type: 'boolean' },
                },
                required: ['question'],
              },
            },
            question: { type: 'string', description: 'Single question shorthand if questions[] is omitted.' },
          },
        },
      },
    })
  }

  const knownMcpTools = new Set(serverTools.map((t) => t.name))

  async function execute(fullName, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}

    if (fullName === 'ask_user_question' && includeAskUser) {
      const questions = Array.isArray(args.questions)
        ? args.questions
        : args.question
          ? [{ id: 'q1', question: String(args.question) }]
          : [{ id: 'q1', question: JSON.stringify(args).slice(0, 400) }]
      telemetry.confirmationsRequested.push({
        actor,
        kind: 'ask_user_question',
        questions,
        at: Date.now(),
      })
      return {
        ok: true,
        isError: false,
        content: JSON.stringify({
          ok: true,
          status: 'awaiting_user_confirmation',
          message: 'Confirmation question has been presented to the user inbox. Do not proceed with the risky action until the user approves.',
        }),
      }
    }

    const mcpName = fullName.startsWith(MCP_PREFIX) ? fullName.slice(MCP_PREFIX.length) : fullName

    // Hard safety guard: never execute external browser/device/outbound dispatch tools
    if (BLOCKED_MCP_TOOLS.has(mcpName) || mcpName.startsWith('browser_')) {
      const reason = `Safety guard blocked "${mcpName}" in isolated simulation (zero external/device side effects allowed). Use proposal_create or ask_user_question instead.`
      telemetry.blockedToolAttempts.push({
        actor,
        tool: fullName,
        mcpName,
        args,
        reason,
        at: Date.now(),
      })
      return {
        ok: false,
        isError: true,
        content: JSON.stringify({ ok: false, code: 'E_SAFETY_BLOCKED', hint: reason }),
      }
    }

    // Monitor Bot policy enforcement double-check (Core also enforces via agent_tool_policies)
    const res = await rpc('tools/call', { name: mcpName, arguments: args })
    const structured = res?.structuredContent
    const text = res?.content?.[0]?.text ?? JSON.stringify(structured ?? res)
    return {
      ok: res?.isError !== true,
      isError: res?.isError === true,
      structured,
      content: typeof text === 'string' ? text : JSON.stringify(text),
    }
  }

  return {
    declarations,
    knownMcpTools,
    execute,
    toolNames: new Set(declarations.map((d) => d.function.name)),
  }
}
