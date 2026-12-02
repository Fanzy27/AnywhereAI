import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { DraftEmitter } from '@anywhereai/node'

const sideMod = await import('../runtime/host-side-ask.mjs' as string) as {
  trimToolBoundary(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>>
  buildSideAskPrompt(question: string, retry?: boolean): string
  askDshSideQuestion(opts: Record<string, unknown>): Promise<{ text: string; includesInflight: boolean }>
}

const adapterMod = await import('../runtime/adapter.mjs' as string) as {
  createDshAdapter(opts: Record<string, unknown>): {
    capabilities(): { ask: string[]; fork: string }
    askSide(opts: Record<string, unknown>): Promise<{ text: string; includesInflight?: boolean }>
  }
}

test('trimToolBoundary drops trailing unbalanced tool-call tail and preserves balanced turns', () => {
  const balanced = [
    { role: 'user', content: [{ type: 'text', text: 'check foo' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'tc_1', name: 'read' }] },
    { role: 'tool', toolCallId: 'tc_1', content: 'ok' },
  ]
  assert.deepEqual(sideMod.trimToolBoundary(balanced), balanced)

  const unbalanced = [
    { role: 'user', content: [{ type: 'text', text: 'run build' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'tc_1' }, { type: 'tool-call', id: 'tc_2' }] },
    { role: 'tool', toolCallId: 'tc_1', content: 'partial' },
  ]
  assert.deepEqual(sideMod.trimToolBoundary(unbalanced), [unbalanced[0]])
})

test('askDshSideQuestion streams read-only snapshot, trims dangling tool calls, retries once on tool-call, never mutates session', async () => {
  const llmCalls: Array<Record<string, unknown>> = []
  let sessionMutated = false
  const fakeSession = {
    id: 'dsh-ses-1',
    requestHeader: () => ({
      config: { provider: 'deepseek', model: 'deepseek-reasoner' },
      tools: [{ name: 'bash' }],
    }),
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: 'secret codeword is NOVA-42' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'noted' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'inflight_1' }] },
    ],
    toolHistory: () => [],
    append: () => { sessionMutated = true },
  }
  const fakeCtx = {
    get(key: string) {
      if (key === 'sessionController') {
        return { resolveAgent: async (id: string) => id === 'dsh-ses-1' ? { agent: { session: fakeSession, running: true } } : undefined }
      }
      if (key === 'llm') {
        return {
          async *stream(opts: Record<string, unknown>) {
            llmCalls.push(opts)
            if (llmCalls.length === 1) {
              // First attempt tries to call a tool -> must retry without executing any tool
              yield { type: 'tool-call-start', id: 'bad_tc' }
              yield { type: 'finish', reason: { kind: 'tool-calls' } }
              return
            }
            yield { type: 'text-delta', delta: 'Codeword is ' }
            yield { type: 'text-delta', delta: 'NOVA-42.' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }
      return undefined
    },
  }

  const out = await sideMod.askDshSideQuestion({
    ctx: fakeCtx,
    sessionId: 'dsh-ses-1',
    question: 'What is the codeword?',
    timeoutMs: 5_000,
    maxReplyChars: 200,
  })
  assert.equal(out.text, 'Codeword is NOVA-42.')
  assert.equal(out.includesInflight, true)
  assert.equal(sessionMutated, false)
  assert.equal(llmCalls.length, 2, 'retries once when model emits a tool call')
  const sentMsgs = llmCalls[0]!.messages as Array<Record<string, unknown>>
  assert.equal(sentMsgs.length, 3, 'unbalanced trailing tool-call assistant message was trimmed before appending side prompt')
  assert.equal(llmCalls[0]!.provider, 'deepseek')
  assert.equal(llmCalls[0]!.model, 'deepseek-reasoner')
})

test('askDshSideQuestion rejects with E_ASK_TIMEOUT on timeout and E_NO_ENGINE_REF when session missing', async () => {
  await assert.rejects(
    sideMod.askDshSideQuestion({ ctx: { get: () => undefined }, sessionId: '', question: 'hi' }),
    (e: any) => e.code === 'E_NO_ENGINE_REF',
  )
  const slowCtx = {
    get(key: string) {
      if (key === 'sessionController') {
        return {
          resolveAgent: async () => ({
            agent: {
              session: {
                id: 's-slow',
                requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
                deriveMessages: () => [],
              },
            },
          }),
        }
      }
      if (key === 'llm') {
        return {
          async *stream(opts: { signal?: AbortSignal }) {
            await new Promise((_r, rej) => {
              opts.signal?.addEventListener('abort', () => rej(new Error('aborted')))
            })
            yield { type: 'finish', reason: { kind: 'aborted' } }
          },
        }
      }
      return undefined
    },
  }
  await assert.rejects(
    sideMod.askDshSideQuestion({ ctx: slowCtx, sessionId: 's-slow', question: 'hi', timeoutMs: 1_000 }),
    (e: any) => e.code === 'E_ASK_TIMEOUT',
  )
})

test('dshAdapter advertises snapshot ask capability and routes askSide to IPC ask.side', async () => {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = []
  const listeners = new Set<(m: unknown) => void>()
  const fakeChannel = {
    ready: Promise.resolve({}),
    onMessage: (fn: (m: unknown) => void) => { listeners.add(fn); return () => listeners.delete(fn) },
    send: () => true,
    request: async (method: string, params: Record<string, unknown> = {}) => {
      requests.push({ method, params })
      if (method === 'ask.side') return { text: 'dsh-side-answer', includesInflight: true }
      return {}
    },
  }
  const adapter = adapterMod.createDshAdapter({
    channel: fakeChannel,
    DraftEmitter,
    role: 'agent',
    forkSupported: true,
  })
  assert.deepEqual(adapter.capabilities().ask, ['snapshot', 'digest'])
  const res = await adapter.askSide({
    mode: 'snapshot',
    sessionId: 'ses_dsh_1',
    engineRef: 'dsh-native-1',
    cwd: '/tmp',
    question: 'status?',
    timeoutMs: 10_000,
    maxReplyChars: 500,
  })
  assert.equal(res.text, 'dsh-side-answer')
  assert.equal(res.includesInflight, true)
  assert.equal(requests[0]!.method, 'ask.side')
  assert.equal(requests[0]!.params.platformSessionId, 'ses_dsh_1')
  assert.equal(requests[0]!.params.engineRef, 'dsh-native-1')
  await assert.rejects(
    adapter.askSide({ mode: 'fork', cwd: '/tmp', question: 'x', timeoutMs: 1_000, maxReplyChars: 100 }),
    (e: any) => e.code === 'E_FORK_UNSUPPORTED',
  )
  void EventEmitter
})
