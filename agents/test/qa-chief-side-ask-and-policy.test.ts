/**
 * Deep adversarial regression tests for agents/ side-channel ask (`host-side-ask`,
 * `HostChannel`, `dshAdapter.askSide`), `policy-core` LLM tool filtering without
 * optional `@deepseek-ai/dsh-llm`, and built-in worker bot deletion guards.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { DraftEmitter } from '@anywhereai/node'

const sideMod = await import('../runtime/host-side-ask.mjs' as string) as {
  trimToolBoundary(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>>
  askDshSideQuestion(opts: Record<string, unknown>): Promise<{ text: string; includesInflight: boolean }>
}

const channelMod = await import('../runtime/channel.mjs' as string) as {
  HostChannel: new (child: EventEmitter & { connected: boolean; send: (...a: any[]) => boolean; kill: (sig?: string) => void }, opts?: Record<string, unknown>) => {
    ready: Promise<unknown>
    request(method: string, params?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<any>
    fail(code: string): void
  }
}

const adapterMod = await import('../runtime/adapter.mjs' as string) as {
  createDshAdapter(opts: Record<string, unknown>): {
    askSide(opts: Record<string, unknown>): Promise<{ text: string; includesInflight?: boolean }>
  }
}

const policyMod = await import('../runtime/policy-core.mjs' as string) as {
  registerSessionLlmToolFilter(agent: unknown, predicate: (name: string) => boolean, label?: string): void
}

test('trimToolBoundary drops orphan trailing role=tool messages with no preceding assistant tool-call', () => {
  const orphanAfterUser = [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'tool', toolCallId: 'orphan_1', content: 'stale tool output' },
  ]
  assert.deepEqual(
    sideMod.trimToolBoundary(orphanAfterUser),
    [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    'orphan tool result after user message must be stripped to prevent provider HTTP 400',
  )

  const onlyOrphans = [
    { role: 'tool', toolCallId: 'orphan_a', content: 'x' },
    { role: 'tool', toolCallId: 'orphan_b', content: 'y' },
  ]
  assert.deepEqual(sideMod.trimToolBoundary(onlyOrphans), [])

  const assistantWithoutCallsThenOrphanTool = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'plain reply' }] },
    { role: 'tool', toolCallId: 'orphan_c', content: 'z' },
  ]
  assert.deepEqual(
    sideMod.trimToolBoundary(assistantWithoutCallsThenOrphanTool),
    assistantWithoutCallsThenOrphanTool.slice(0, 2),
  )
})

test('askDshSideQuestion enforces hard timeout & iterator.return() even when llm.stream ignores AbortSignal', { timeout: 3500 }, async () => {
  let returnCalled = false
  let sessionMutated = false
  const hangingCtx = {
    get(key: string) {
      if (key === 'sessionController') {
        return {
          resolveAgent: async () => ({
            agent: {
              running: true,
              session: {
                id: 's-hang-1',
                requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }),
                deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'working' }] }],
                append: () => { sessionMutated = true },
              },
            },
          }),
        }
      }
      if (key === 'llm') {
        return {
          stream() {
            // Deliberately ignores opts.signal and never resolves next()
            return {
              [Symbol.asyncIterator]() { return this },
              next() { return new Promise(() => {}) },
              async return() {
                returnCalled = true
                return { value: undefined, done: true }
              },
            }
          },
        }
      }
      return undefined
    },
  }

  const startedAt = Date.now()
  await assert.rejects(
    sideMod.askDshSideQuestion({ ctx: hangingCtx, sessionId: 's-hang-1', question: 'status?', timeoutMs: 1_000 }),
    (err: any) => err?.code === 'E_ASK_TIMEOUT',
    'must reject with E_ASK_TIMEOUT even if upstream stream ignores AbortSignal',
  )
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 2_500, `hard timeout should fire promptly near 1000ms, took ${elapsed}ms`)
  assert.equal(returnCalled, true, 'must call iterator.return() to release hung stream resources')
  assert.equal(sessionMutated, false)
})

test('askDshSideQuestion wraps uncoded upstream provider errors as E_AGENT_UNAVAILABLE while preserving coded E_* errors', async () => {
  const mkCtx = (errToThrow: Error) => ({
    get(key: string) {
      if (key === 'sessionController') {
        return {
          resolveAgent: async () => ({
            agent: {
              session: {
                id: 's-err-1',
                requestHeader: () => ({ config: { provider: 'openai', model: 'gpt-5' } }),
                deriveMessages: () => [],
              },
            },
          }),
        }
      }
      if (key === 'llm') {
        return {
          async *stream() {
            throw errToThrow
          },
        }
      }
      return undefined
    },
  })

  // Raw provider HTTP 500 error without code -> E_AGENT_UNAVAILABLE
  await assert.rejects(
    sideMod.askDshSideQuestion({ ctx: mkCtx(new Error('HTTP 502 Bad Gateway from upstream')), sessionId: 's-err-1', question: 'q?' }),
    (err: any) => err?.code === 'E_AGENT_UNAVAILABLE' && /502/.test(err?.message ?? ''),
  )

  // Explicit platform code (e.g. E_FORK_UNSUPPORTED) preserved verbatim
  const coded = Object.assign(new Error('unsupported route'), { code: 'E_FORK_UNSUPPORTED' })
  await assert.rejects(
    sideMod.askDshSideQuestion({ ctx: mkCtx(coded), sessionId: 's-err-1', question: 'q?' }),
    (err: any) => err?.code === 'E_FORK_UNSUPPORTED',
  )
})

test('HostChannel.request honors per-call timeoutMs override and dshAdapter.askSide passes extended timeout for long side-asks', async () => {
  // 1) HostChannel.request with short default callTimeoutMs=40ms MUST succeed when caller passes { timeoutMs: 400 }
  const child = Object.assign(new EventEmitter(), {
    connected: true,
    kill() {},
    send(msg: any, cb?: () => void) {
      cb?.()
      if (msg?.type === 'request' && msg.method === 'ask.side') {
        setTimeout(() => {
          child.emit('message', { type: 'response', id: msg.id, value: { text: 'late but within per-call timeout', includesInflight: false } })
        }, 120)
      }
      return true
    },
  })
  const ch = new channelMod.HostChannel(child, { callTimeoutMs: 40, bootTimeoutMs: 5_000 })
  child.emit('message', { type: 'ready' })

  const reply = await ch.request('ask.side', { question: 'hi', timeoutMs: 300 }, { timeoutMs: 400 })
  assert.equal(reply.text, 'late but within per-call timeout')
  ch.fail('E_TEST_DONE')

  // 2) dshAdapter.askSide forwards { timeoutMs } > 60_000 to channel.request when opts.timeoutMs is 90_000 (Core default!)
  const seenOpts: Array<{ method: string; opts?: { timeoutMs?: number } }> = []
  const fakeChannel = {
    ready: Promise.resolve({}),
    onMessage: () => () => {},
    send: () => true,
    request: async (method: string, _params: Record<string, unknown> = {}, opts?: { timeoutMs?: number }) => {
      seenOpts.push({ method, opts })
      return { text: 'ok-90s', includesInflight: true }
    },
  }
  const adapter = adapterMod.createDshAdapter({ channel: fakeChannel, DraftEmitter, role: 'chief' })
  const res = await adapter.askSide({
    sessionId: 'ses_90s',
    engineRef: 'dsh_90s',
    question: 'deep analysis?',
    mode: 'snapshot',
    timeoutMs: 90_000,
    maxReplyChars: 4_000,
  })
  assert.equal(res.text, 'ok-90s')
  assert.equal(seenOpts.length, 1)
  assert.equal(seenOpts[0]!.method, 'ask.side')
  assert.ok(
    typeof seenOpts[0]!.opts?.timeoutMs === 'number' && seenOpts[0]!.opts.timeoutMs >= 95_000,
    `askSide must pass channel timeoutMs >= timeoutMs+5000 (got ${JSON.stringify(seenOpts[0]!.opts)})`,
  )
})

test('policy-core registerSessionLlmToolFilter preserves sync/async return values when @deepseek-ai/dsh-llm is absent', async () => {
  const handlers: Array<(opts: any, next: () => any) => any> = []
  const seenCalls: any[] = []
  const llm = {
    stream(opts: any) {
      seenCalls.push(opts)
      if (seenCalls.length === 1) {
        return handlers[0]!(opts, () => ({ streamed: (opts.tools ?? []).map((t: any) => t.name) }))
      }
      return { streamed: (opts.tools ?? []).map((t: any) => t.name) }
    },
  }
  const rootCtx = {
    get: (k: string) => (k === 'llm' ? llm : undefined),
    on: (ev: string, fn: any) => { if (ev === 'llm/stream') handlers.push(fn); return () => {} },
  }
  const agent = {
    id: 'ag_qa_filter',
    session: { id: 'sess_qa_filter' },
    ctx: { root: rootCtx, effect: (fn: () => any) => { fn() } },
  }

  policyMod.registerSessionLlmToolFilter(agent, (name) => name === 'read' || name === 'mcp__anywhere__project_board')
  const out = await llm.stream({
    sessionId: 'sess_qa_filter',
    tools: [{ name: 'read' }, { name: 'bash' }, { name: 'mcp__anywhere__project_board' }, { name: 'mcp__evil__rm' }],
  })
  assert.deepEqual(out?.streamed, ['read', 'mcp__anywhere__project_board'])
})

test('host.mjs bot.delete looks up latestBotsById before checking isMonitorBot / isReporterBot', () => {
  const src = readFileSync(new URL('../runtime/host.mjs', import.meta.url), 'utf8')
  const delIdx = src.indexOf("message.method==='bot.delete'")
  assert.ok(delIdx > 0, 'bot.delete handler must exist in host.mjs')
  const delBlock = src.slice(delIdx, delIdx + 600)
  assert.ok(
    delBlock.includes('latestBotsById.get(agentId)'),
    `bot.delete must look up latestBotsById.get(agentId) so dynamically discovered 信息源Bot/简报Bot cannot be deleted when env IDs are unset:\n${delBlock}`,
  )
})

test('host.mjs, device.mjs, and desktop setup.cjs guard runtime-state syncs with deletedBotIds so deleted bots are never resurrected', () => {
  const hostSrc = readFileSync(new URL('../runtime/host.mjs', import.meta.url), 'utf8')
  const deviceSrc = readFileSync(new URL('../runtime/device.mjs', import.meta.url), 'utf8')
  const setupSrc = readFileSync(new URL('../../desktop/src/setup.cjs', import.meta.url), 'utf8')

  assert.ok(hostSrc.includes('const deletedBotIds=new Set()'), 'host.mjs must track deletedBotIds')
  assert.ok(hostSrc.includes('state.bots=filterDeletedBots(state.bots)'), 'host.mjs refresh() must strip deletedBotIds before emitting runtime-state')
  assert.ok(deviceSrc.includes('const deletedBotIds = new Set()'), 'device.mjs must track deletedBotIds')
  assert.ok(deviceSrc.includes('!deletedBotIds.has(bot.id)'), 'device.mjs applyBots() must filter deletedBotIds')
  assert.ok(setupSrc.includes('const deletedBotIds = new Set();'), 'desktop/src/setup.cjs must track deletedBotIds')
  assert.ok(setupSrc.includes('!deletedBotIds.has(bot.id)'), 'desktop/src/setup.cjs applyRuntimeBots() must filter deletedBotIds')
  assert.ok(setupSrc.includes('dsh.latestRuntimeBots'), 'desktop/src/setup.cjs adapters() must prefer latestRuntimeBots over stale boot ready.bots')
})
