import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { AcpJsonRpcPeer } from '../src/adapters/acp-peer.ts'
import { ACP_LAUNCH_SPECS, getAcpAgentSpec } from '../src/adapters/acp-dialects.ts'
import { createAcpAdapter, createDialectAcpAdapter } from '../src/adapters/acp.ts'
import { createRegisteredAdapter, isKnownAgentId, resolveAcpExecutable } from '../src/adapters/registry.ts'

test('AcpJsonRpcPeer: oversized response rejects only that request and keeps peer alive', async () => {
  const fromAgent = new PassThrough()
  const toAgent = new PassThrough()
  const peer = new AcpJsonRpcPeer(fromAgent, toAgent, {}, { maxLineBytes: 128 })

  const p1 = peer.request('huge', {})
  // Feed a response > 128 bytes for id=1
  fromAgent.write(`{"jsonrpc":"2.0","id":1,"result":{"blob":"${'x'.repeat(300)}"}}\n`)
  await assert.rejects(p1, /exceeded max line size/)
  assert.equal(peer.closed, false)

  // Subsequent normal request succeeds on the exact same peer
  const p2 = peer.request<{ ok: boolean }>('ping', {})
  fromAgent.write('{"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n')
  const res = await p2
  assert.deepEqual(res, { ok: true })
  peer.close()
})

test('AcpJsonRpcPeer: $/cancel_request aborts incoming request AbortSignal', async () => {
  const fromAgent = new PassThrough()
  const toAgent = new PassThrough()
  let aborted = false

  const peer = new AcpJsonRpcPeer(fromAgent, toAgent, {
    onRequest: (_method, _params, ctx) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true
          resolve({ cancelled: true })
        })
      }),
  })

  fromAgent.write('{"jsonrpc":"2.0","id":42,"method":"session/request_permission","params":{}}\n')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(aborted, false)

  fromAgent.write('{"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":42}}\n')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(aborted, true)
  peer.close()
})

test('ACP launch registry exposes 17+ coding agents including OpenCode, Grok, Cursor, Kimi, Copilot, Qwen', () => {
  assert.ok(ACP_LAUNCH_SPECS.length >= 16)
  for (const id of ['opencode', 'opencode2', 'grok', 'cursor', 'kimi', 'copilot', 'hermes', 'qwen-code', 'codebuddy', 'kiro', 'goose', 'cline', 'devin', 'droid', 'omp', 'auggie', 'kilo']) {
    const spec = getAcpAgentSpec(id)
    assert.ok(spec, `missing spec for ${id}`)
    assert.equal(isKnownAgentId(id), true)
    assert.ok(spec.args({}).length > 0)
  }
  assert.equal(isKnownAgentId('claude'), true)
  assert.equal(isKnownAgentId('codex'), true)
  assert.equal(isKnownAgentId('nonexistent-agent'), false)
})

test('ACP adapter: OpenCode dialect normalization, fork capability, and elicitation question form', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-dialect-'))
  const fakeBin = join(dir, 'fake-opencode.mjs')
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let formResult = null
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: m.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, resume: {} } },
      },
    })
  } else if (m.method === 'session/new') {
    send({
      jsonrpc: '2.0', id: m.id,
      result: {
        sessionId: 'acp-sess-1',
        models: { availableModels: [{ modelId: 'gpt-5', name: 'GPT-5' }] },
        configOptions: [{ id: 'model', category: 'model', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }] }],
      },
    })
  } else if (m.method === 'session/fork') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'acp-sess-fork-1' } })
  } else if (m.method === 'session/prompt') {
    // Emit an OpenCode-style tool update with rawOutput.metadata.{output,exit} + elicitation form
    send({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'bash', kind: 'execute', rawInput: { cmd: 'ls' } } },
    })
    send({
      jsonrpc: '2.0', method: 'session/update',
      params: {
        sessionId: 'acp-sess-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          rawOutput: { metadata: { output: 'file-a.ts\\nfile-b.ts', exit: 0 } },
        },
      },
    })
    send({
      jsonrpc: '2.0', id: 99, method: 'elicitation/create',
      params: {
        sessionId: 'acp-sess-1',
        message: 'Pick deploy target',
        requestedSchema: { properties: { target: { description: 'Environment', enum: ['staging', 'prod'] } } },
      },
    })
    // Wait for elicitation response before ending turn
    globalThis.__promptId = m.id
  } else if (m.id === 99) {
    formResult = m.result
    send({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Chosen: ' + JSON.stringify(formResult?.content) } } },
    })
    send({ jsonrpc: '2.0', id: globalThis.__promptId, result: { stopReason: 'end_turn' } })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeBin, 0o755)

  const adapter = createDialectAcpAdapter('opencode', { command: fakeBin })
  const events: SessionEventDraft[] = []
  try {
    const session = await adapter.open({ sessionId: 's-acp-1', cwd: dir, mode: 'write' })
    session.onEvent((e) => {
      events.push(e)
      if (e.kind === 'app_request' && e.requestKind === 'question') {
        void session.answer(e.requestId, { answers: { target: 'staging' } })
      }
    })

    const caps = adapter.capabilities()
    assert.equal(caps.fork, 'native')
    assert.equal(caps.resume, true)
    assert.equal(caps.transport, 'acp')
    assert.equal(caps.dialect, 'opencode')

    const forked = await session.fork!('last_turn_end')
    assert.equal(forked.forkRef, 'acp-sess-fork-1')

    await session.prompt('in-1', 'run ls and ask', { kind: 'user', source: 'web' })
    const deadline = Date.now() + 5000
    while (!events.some((e) => e.kind === 'turn_ended') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }

    const toolEnd = events.find((e) => e.kind === 'tool_call_ended')
    assert.ok(toolEnd && toolEnd.kind === 'tool_call_ended')
    assert.equal(toolEnd.exitCode, 0)
    assert.equal(toolEnd.content?.[0]?.type === 'text' ? toolEnd.content[0].text : '', 'file-a.ts\nfile-b.ts')

    const text = events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join('')
    assert.match(text, /staging/)

    const userMsg = events.find((e) => e.kind === 'user_message')
    assert.equal(userMsg && userMsg.kind === 'user_message' ? userMsg.origin?.kind : undefined, 'user')
    assert.equal(userMsg && userMsg.kind === 'user_message' ? userMsg.origin?.source : undefined, 'web')

    await session.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createAcpAdapter remains backward compatible with custom LaunchSpec', async () => {
  const adapter = createAcpAdapter({ command: 'nonexistent-acp-xyz' })
  const d = await adapter.detect()
  assert.equal(d.found, false)
  await adapter.dispose()
})

test('dsh-acp built-in dialect launches `dsh --profile acp`, flattens grouped model configOptions, supports session/resume, and ignores bundled runtime paths', async () => {
  const spec = getAcpAgentSpec('dsh-acp')
  assert.ok(spec, 'dsh-acp must be registered in ACP_LAUNCH_SPECS')
  assert.equal(spec.command, 'dsh')
  assert.deepEqual(spec.args({}), ['--profile', 'acp'])
  assert.equal(isKnownAgentId('dsh-acp'), true)
  assert.throws(() => createRegisteredAdapter('dsh'), /reserved.*dsh-acp/i)

  const dir = mkdtempSync(join(tmpdir(), 'aa-dsh-acp-'))
  const bundledBin = join(dir, 'runtime', 'node_modules', '.bin')
  const userBin = join(dir, 'user-bin')
  mkdirSync(bundledBin, { recursive: true })
  mkdirSync(userBin, { recursive: true })
  const fakeBundledDsh = join(bundledBin, 'dsh')
  const fakeUserDsh = join(userBin, 'dsh')

  const fakeDshScript = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) {
  process.stdout.write('0.2.2-rc.5\\n')
  process.exit(0)
}
const hasProfileAcp = process.argv.includes('--profile') && process.argv.includes('acp')
if (!hasProfileAcp) {
  process.stderr.write('expected --profile acp\\n')
  process.exit(2)
}
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const groupedConfig = (currentModel, currentEffort) => ([
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: currentModel,
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek',
        options: [
          { value: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']), name: 'DeepSeek V4 Flash' },
          { value: JSON.stringify(['deepseek-official', 'deepseek-reasoner']), name: 'DeepSeek Reasoner' },
        ],
      },
      {
        group: 'openai',
        name: 'OpenAI',
        options: [
          { value: JSON.stringify(['openai', 'gpt-5']), name: 'GPT-5' },
        ],
      },
    ],
  },
  {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue: currentEffort,
    options: [
      { value: '', name: 'Provider default' },
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
  },
])
let curModel = JSON.stringify(['deepseek-official', 'deepseek-v4-flash'])
let curEffort = 'low'
let seq = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: m.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'deepseek-harness-acp', version: '0.2.2-rc.5' },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities: { close: {}, list: {}, resume: {} },
        },
        authMethods: [],
      },
    })
  } else if (m.method === 'session/list') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessions: [] } })
  } else if (m.method === 'session/new') {
    seq += 1
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'dsh-sess-' + seq, configOptions: groupedConfig(curModel, curEffort) } })
  } else if (m.method === 'session/resume') {
    send({ jsonrpc: '2.0', id: m.id, result: { configOptions: groupedConfig(curModel, curEffort) } })
  } else if (m.method === 'session/set_config_option') {
    if (m.params.configId === 'model') curModel = m.params.value
    if (m.params.configId === 'reasoning_effort') curEffort = m.params.value
    send({ jsonrpc: '2.0', id: m.id, result: { configOptions: groupedConfig(curModel, curEffort) } })
  } else if (m.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'dsh-acp-ok:' + curModel + ':' + curEffort } } } })
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  } else if (m.method === 'session/close') {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`
  writeFileSync(fakeBundledDsh, fakeDshScript, 'utf8')
  writeFileSync(fakeUserDsh, fakeDshScript, 'utf8')
  chmodSync(fakeBundledDsh, 0o755)
  chmodSync(fakeUserDsh, 0o755)

  const adapter = createRegisteredAdapter('dsh-acp', { command: fakeUserDsh })
  try {
    // resolveAcpExecutable must ignore AnywhereAI's own bundled runtime path even if it appears earlier on PATH.
    assert.equal(
      resolveAcpExecutable(spec, { homeDir: dir, searchPath: bundledBin, includeShellPath: false }),
      undefined,
      'must ignore bundled runtime dsh path',
    )
    const foundUser = resolveAcpExecutable(spec, {
      homeDir: dir,
      searchPath: `${bundledBin}${delimiter}${userBin}`,
      includeShellPath: false,
    })
    assert.equal(foundUser?.path, fakeUserDsh)

    // Catalog discovery must flatten grouped model options AND surface reasoning_effort choices.
    const cat = await adapter.catalog!()
    assert.equal(cat.models.length, 3, `expected 3 flattened grouped models, got ${JSON.stringify(cat.models)}`)
    assert.equal(cat.models[0]?.id, JSON.stringify(['deepseek-official', 'deepseek-v4-flash']))
    assert.equal(cat.models[0]?.name, 'DeepSeek V4 Flash')
    assert.equal(cat.models[2]?.name, 'OpenAI / GPT-5')
    assert.ok((cat.models[0]?.efforts ?? []).includes('low'))
    assert.ok((cat.models[0]?.efforts ?? []).includes('high'))

    // Session open + model/effort selection + prompt + resume works end-to-end.
    const s1 = await adapter.open({
      sessionId: 'ses-dsh-1',
      cwd: dir,
      mode: 'full',
      model: JSON.stringify(['openai', 'gpt-5']),
      effort: 'high',
    })
    const events: SessionEventDraft[] = []
    s1.onEvent((e) => events.push(e))
    await s1.prompt('in-dsh-1', 'hello dsh', { kind: 'user', source: 'web' })
    const deadline = Date.now() + 5_000
    while (!events.some((e) => e.kind === 'turn_ended') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const reply = events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join('')
    assert.match(reply, /dsh-acp-ok:\["openai","gpt-5"\]:high/)
    const ref = s1.engineRef()
    assert.ok(ref, 'dsh-acp session must expose engineRef')
    await s1.close()

    // Reopen via session/resume
    const s2 = await adapter.open({ sessionId: 'ses-dsh-1', cwd: dir, mode: 'full', engineRef: ref })
    assert.equal(s2.engineRef(), ref)
    await s2.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
