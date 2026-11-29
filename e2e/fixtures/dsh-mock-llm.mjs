/**
 * Local mock OpenAI-completions HTTP provider for driving real `@anywhereai/agents` DSH hosts (`host.mjs` / `ordinary-host.mjs`).
 * Records every request payload (`messages`, `tools`, `model`, `stream`) so E2E tests can assert attachment delivery
 * (image_url / file text) and command/plan execution without mocking the DSH runtime itself.
 */
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'

async function waitSlowGate() {
  const unblockFile = process.env.AA_SLOW_UNBLOCK_FILE
  if (!unblockFile) {
    await new Promise((r) => setTimeout(r, 2500))
    return
  }
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline && !existsSync(unblockFile)) {
    await new Promise((r) => setTimeout(r, 50))
  }
}

export async function startDshMockLlm() {
  const requests = []
  let seq = 0

  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    let body = {}
    try {
      body = JSON.parse(raw || '{}')
    } catch { /* ignore */ }
    requests.push({ ts: Date.now(), url: req.url, body })

    const msgs = Array.isArray(body.messages) ? body.messages : []
    const serialized = JSON.stringify(msgs)
    let replyText = 'DSH mock completed.'
    if (serialized.includes('SLOW')) {
      await waitSlowGate()
    }

    const lastUser = [...msgs].reverse().find((m) => m?.role === 'user')
    const userContent = lastUser?.content
    const hasImagePart = Array.isArray(userContent) && userContent.some((p) => p?.type === 'image_url' || p?.type === 'image')
    const userText = Array.isArray(userContent)
      ? userContent.filter((p) => p?.type === 'text').map((p) => p.text ?? '').join(' ')
      : String(userContent ?? '')

    replyText = `[dsh-llm:img=${hasImagePart}] ${userText.slice(0, 180)}`

    const message = { role: 'assistant', content: replyText }
    const id = `dsh-cmp-${++seq}`
    const data = {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model || 'native-test',
      choices: [{ index: 0, message, finish_reason: 'stop' }],
      usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 },
    }

    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`)
      res.end(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: data.usage })}\n\ndata: [DONE]\n\n`)
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
