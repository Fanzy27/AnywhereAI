import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

function extractMessageText(msg) {
  if (!msg) return ''
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .join(' ')
  }
  return ''
}

function resolveToolName(messages, toolMsg) {
  if (toolMsg?.name) return toolMsg.name
  const callId = toolMsg?.tool_call_id
  if (callId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
        const tc = m.tool_calls.find((c) => c?.id === callId)
        const resolved = tc?.function?.name ?? tc?.name
        if (resolved) return resolved
      }
    }
  }
  return toolMsg?.tool_call_id ?? 'tool'
}

function defaultScript(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const toolNames = (body?.tools ?? []).map((t) => t?.function?.name ?? t?.name).filter(Boolean)
  const lastMsg = messages.at(-1)

  if (lastMsg?.role === 'tool') {
    const toolLabel = resolveToolName(messages, lastMsg)
    return {
      text: `Tool ${toolLabel} returned: ${extractMessageText(lastMsg)}`,
      finishReason: 'stop',
    }
  }

  const turnUsers = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role === 'assistant' || msg?.role === 'tool') break
    if (msg?.role === 'user') turnUsers.unshift(extractMessageText(msg).trim())
  }
  const userText = turnUsers.at(-1) ?? ''

  let m = null
  for (const txt of turnUsers) {
    m = /^调用\s+(\S+)(?:\s+([\s\S]+))?/.exec(txt) ?? /^call_tool:([^:\s]+)(?::([\s\S]+))?/.exec(txt)
    if (m) break
    for (const line of txt.split(/\r?\n/)) {
      const trimmed = line.trim()
      m = /^调用\s+(\S+)(?:\s+([\s\S]+))?/.exec(trimmed) ?? /^call_tool:([^:\s]+)(?::([\s\S]+))?/.exec(trimmed)
      if (m) break
    }
    if (m) break
  }
  if (m) {
    const requestedTool = m[1]
    const rawArgs = (m[2] ?? '').trim()
    let parsedArgs = {}
    if (rawArgs) {
      try {
        parsedArgs = JSON.parse(rawArgs)
      } catch {
        parsedArgs = { input: rawArgs }
      }
    }
    if (toolNames.includes(requestedTool)) {
      return {
        toolCalls: [{ name: requestedTool, arguments: parsedArgs }],
        finishReason: 'tool_calls',
      }
    }
    return {
      text: `Tool ${requestedTool} is not available in my tool list.`,
      finishReason: 'stop',
    }
  }

  return {
    text: `Mock reply: ${userText.slice(0, 80)}`,
    finishReason: 'stop',
  }
}

export async function startMockLlmServer(scriptOrOpts = {}) {
  const opts = typeof scriptOrOpts === 'function' ? { script: scriptOrOpts } : (scriptOrOpts ?? {})
  const host = opts.host ?? '127.0.0.1'
  const requestedPort = opts.port ?? 0
  const delayMs = opts.delayMs ?? 0
  let scriptFn = typeof opts.script === 'function' ? opts.script : null
  const models = opts.models ?? [
    {
      id: 'mock-mcp-model',
      name: 'Mock MCP Model',
      context_window: 128_000,
      max_output_tokens: 16_384,
      input_modalities: ['text'],
      effort: { supported_levels: ['low', 'medium', 'high'], default_level: 'medium' },
    },
  ]

  const calls = []

  const server = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = urlObj.pathname

      if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            object: 'list',
            data: models.map((m) => ({
              id: m.id,
              object: 'model',
              name: m.name ?? m.id,
              context_window: m.context_window ?? 128_000,
              max_output_tokens: m.max_output_tokens ?? 16_384,
              input_modalities: m.input_modalities ?? ['text'],
              effort: m.effort ?? { supported_levels: ['low', 'medium', 'high'], default_level: 'medium' },
            })),
          }),
        )
        return
      }

      if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
        const chunks = []
        for await (const c of req) chunks.push(c)
        let body = {}
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'Invalid JSON body', type: 'invalid_request_error' } }))
          return
        }

        const toolNames = (body.tools ?? []).map((t) => t?.function?.name ?? t?.name).filter(Boolean)
        calls.push({
          timestamp: Date.now(),
          headers: { ...req.headers },
          model: body.model,
          stream: Boolean(body.stream),
          toolNames,
          messages: body.messages ?? [],
        })

        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs))
        }

        const reply = (scriptFn ? await scriptFn(body, req) : null) ?? defaultScript(body)
        if (reply.status && reply.status >= 400) {
          res.writeHead(reply.status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(reply.error ?? { error: { message: reply.text ?? 'Mock LLM error' } }))
          return
        }

        const completionId = `chatcmpl-${randomUUID().replaceAll('-', '').slice(0, 16)}`
        const created = Math.floor(Date.now() / 1000)
        const model = body.model ?? models[0]?.id ?? 'mock-mcp-model'
        const hasToolCalls = Array.isArray(reply.toolCalls) && reply.toolCalls.length > 0
        const finishReason = reply.finishReason ?? (hasToolCalls ? 'tool_calls' : 'stop')

        if (body.stream) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          })

          if (hasToolCalls) {
            const toolCallsDelta = reply.toolCalls.map((tc, index) => ({
              index,
              id: tc.id ?? `call_${completionId}_${index}`,
              type: 'function',
              function: {
                name: tc.name,
                arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
              },
            }))
            res.write(
              `data: ${JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta: { role: 'assistant', tool_calls: toolCallsDelta }, finish_reason: null }],
              })}\n\n`,
            )
          } else {
            res.write(
              `data: ${JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta: { role: 'assistant', content: reply.text ?? '' }, finish_reason: null }],
              })}\n\n`,
            )
          }

          res.write(
            `data: ${JSON.stringify({
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
              usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }

        const message = hasToolCalls
          ? {
              role: 'assistant',
              content: null,
              tool_calls: reply.toolCalls.map((tc, index) => ({
                id: tc.id ?? `call_${completionId}_${index}`,
                type: 'function',
                function: {
                  name: tc.name,
                  arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
                },
              })),
            }
          : {
              role: 'assistant',
              content: reply.text ?? '',
            }

        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: completionId,
            object: 'chat.completion',
            created,
            model,
            choices: [{ index: 0, message, finish_reason: finishReason }],
            usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
          }),
        )
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Not found' } }))
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(err?.message ?? err) } }))
      } else if (!res.writableEnded) {
        res.destroy()
      }
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(requestedPort, host, () => resolve())
  })

  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : requestedPort
  const origin = `http://${host}:${port}`
  const baseUrl = `${origin}/v1`

  return {
    port,
    origin,
    baseUrl,
    calls,
    getRequests() {
      return [...calls]
    },
    clearRequests() {
      calls.length = 0
    },
    setScript(fn) {
      scriptFn = typeof fn === 'function' ? fn : null
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
