import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ACP_LAUNCH_SPECS,
  BUILTIN_ACP_AGENT_IDS,
  createAcpAdapter,
  createCustomAcpAdapter,
  getAcpAgentSpec,
  parseLineModelListing,
  validateCustomAcpAgent,
} from '../src/adapters/index.ts'

test('ACP launch registry exposes 22 built-in specs including gemini, antigravity, mimo, claude-acp, codex-acp', () => {
  assert.ok(ACP_LAUNCH_SPECS.length >= 22)
  for (const id of ['gemini', 'antigravity', 'mimo', 'claude-acp', 'codex-acp', 'opencode', 'kimi', 'codebuddy', 'qwen-code', 'goose', 'cursor']) {
    const spec = getAcpAgentSpec(id)
    assert.ok(spec, `missing spec ${id}`)
    assert.ok(BUILTIN_ACP_AGENT_IDS.includes(id))
  }
  const agyFullArgs = getAcpAgentSpec('antigravity')!.args({ mode: 'full' })
  assert.equal(agyFullArgs[0], 'acp')
  assert.equal(agyFullArgs[agyFullArgs.length - 1], '--dangerously-skip-permissions')
  assert.deepEqual(getAcpAgentSpec('antigravity')!.args({ mode: 'full', remote: true }), ['acp', '--dangerously-skip-permissions'])
  assert.equal(getAcpAgentSpec('kimi')!.dialect?.permissionModes?.full, 'auto')
  assert.equal(getAcpAgentSpec('kimi')!.dialect?.permissionModes?.write, 'yolo')
  assert.equal(getAcpAgentSpec('codebuddy')!.dialect?.permissionModes?.full, 'bypassPermissions')
  assert.equal(getAcpAgentSpec('qwen-code')!.dialect?.permissionModes?.full, 'yolo')
})

test('validateCustomAcpAgent enforces id, command, args, and env safety', () => {
  const valid = validateCustomAcpAgent({
    id: 'My_Custom-1',
    name: 'My Custom ACP',
    command: '/usr/local/bin/my-acp',
    args: ['acp', '--stdio'],
    env: { MY_VAR: '1' },
    loginHint: 'Run my-acp login',
  })
  assert.equal(valid.id, 'my_custom-1')
  assert.deepEqual(valid.args, ['acp', '--stdio'])

  assert.throws(() => validateCustomAcpAgent({ id: 'claude', name: 'Shadow', command: 'claude', args: [] }))
  assert.throws(() => validateCustomAcpAgent({ id: 'opencode', name: 'Shadow', command: 'opencode', args: [] }))
  assert.throws(() => validateCustomAcpAgent({ id: 'custom-a', name: 'Bad Cmd', command: '-rf', args: [] }))
  assert.throws(() => validateCustomAcpAgent({ id: 'custom-b', name: 'Bad Env', command: 'foo', args: [], env: { 'BAD-KEY': '1' } }))
})

test('parseLineModelListing extracts clean provider/model entries', () => {
  const parsed = parseLineModelListing('# header\nopenai/gpt-5.2\nanthropic/claude-sonnet-4  default\nopenai/gpt-5.2\n')
  assert.deepEqual(parsed.map((m) => m.id), ['openai/gpt-5.2', 'anthropic/claude-sonnet-4'])
})

test('ACP adapter supports pre-session catalog, permission mode, listSessions, loadHistory, replay suppression, and fork askSide', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-expanded-'))
  const fakeScript = join(dir, 'fake-acp.mjs')
  writeFileSync(
    fakeScript,
    `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('fake-acp 1.0.0'); process.exit(0) }
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
let seq = 0
let lastModeSet = null
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (!msg.id) return
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { fork: {}, list: {}, delete: {} }
        },
        models: { availableModels: [{ modelId: 'm-alpha', name: 'Model Alpha' }, { modelId: 'm-beta', name: 'Model Beta' }] }
      }
    })
  } else if (msg.method === 'session/new') {
    const id = 'acp-s-' + (++seq)
    send({
      jsonrpc: '2.0', id: msg.id, result: {
        sessionId: id,
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'm-alpha', options: [{ value: 'm-alpha', name: 'Model Alpha' }, { value: 'm-beta', name: 'Model Beta' }] },
          { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'auto' }, { value: 'fullAccess' }] }
        ]
      }
    })
  } else if (msg.method === 'session/set_config_option') {
    if (msg.params.configId === 'mode') lastModeSet = msg.params.value
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: msg.params.configId, category: msg.params.configId, currentValue: msg.params.value }] } })
  } else if (msg.method === 'session/list') {
    send({
      jsonrpc: '2.0', id: msg.id, result: {
        sessions: [
          { sessionId: 'ext-1', title: 'External ACP Thread', cwd: '${dir.replace(/\\/g, '\\\\')}', updatedAt: 1700000000 }
        ]
      }
    })
  } else if (msg.method === 'session/load') {
    const sid = msg.params.sessionId
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'session_info_update', title: 'Loaded Title' } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'First question' } } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking...' } } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Read file', kind: 'read', rawInput: { path: '/tmp/a.txt' } } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'text', text: 'file contents' }] } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First answer' } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })
  } else if (msg.method === 'session/fork') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fork-1' } })
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    if (sid === 'fork-1') {
      // Request a tool permission that must be auto-declined on read-only fork
      send({ jsonrpc: '2.0', id: 999, method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 'bad-tool', title: 'rm -rf' }, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'deny', name: 'Deny' }] } })
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fork summary answer (mode=' + String(lastModeSet) + ')' } } } })
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    } else {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mode=' + String(lastModeSet) } } } })
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    }
  } else if (msg.method === 'session/delete') {
    send({ jsonrpc: '2.0', id: msg.id, result: { deleted: true } })
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeScript, 0o755)

  const adapter = createAcpAdapter(
    { command: process.execPath, args: [fakeScript] },
    {
      dialectId: 'test-acp',
      directSpawn: true,
      idleReclaimMs: 0,
      dialect: {
        supportsResume: true,
        autoApproveInFullMode: true,
        permissionModes: { read: 'default', write: 'auto', full: 'fullAccess' },
      },
    },
  )

  try {
    // 1. Pre-session model catalog probe via `initialize`
    const cat = await adapter.catalog!()
    assert.equal(cat.source, 'runtime')
    assert.deepEqual(cat.models.map((m) => m.id), ['m-alpha', 'm-beta'])
    assert.equal(adapter.capabilities().discover, true)
    assert.deepEqual(adapter.capabilities().ask, ['fork'])

    // 2. listSessions via session/list
    const listed = await adapter.listSessions!()
    assert.equal(listed.length, 1)
    assert.equal(listed[0]!.engineRef, 'ext-1')
    assert.equal(listed[0]!.canImportHistory, true)

    // 3. loadHistory via session/load
    const hist = await adapter.loadHistory!('ext-1', { sessionId: 'ses_hist', cwd: dir })
    assert.ok(hist)
    assert.equal(hist.title, 'Loaded Title')
    assert.ok(hist.events.some((e) => e.kind === 'user_message' && e.input === 'First question'))
    assert.ok(hist.events.some((e) => e.kind === 'reasoning'))
    assert.ok(hist.events.some((e) => e.kind === 'tool_call_started' && e.callId === 'c1'))
    assert.ok(hist.events.some((e) => e.kind === 'tool_call_ended' && e.callId === 'c1'))
    assert.ok(hist.events.some((e) => e.kind === 'text_delta' && e.text === 'First answer'))
    assert.equal(hist.events[0]!.source?.streamId, 'import:ext-1')

    // 4. Open with permission mode + verify replay suppression during session/load resume
    const resumed = await adapter.open({ sessionId: 'ses_live', cwd: dir, engineRef: 'ext-1', mode: 'full' })
    const liveEvents: string[] = []
    const modeEvents: Array<{ modeId?: string; permissionMode?: string }> = []
    resumed.onEvent((d) => { liveEvents.push(d.kind); if (d.kind === 'mode_changed') modeEvents.push(d) })
    // Replay during session/load must NOT leak transcript events into liveEvents; the only live event allowed is the
    // permission-mode report for the tier this open applied (full -> native `fullAccess`).
    assert.deepEqual(liveEvents.filter((k) => k !== 'mode_changed'), [])
    assert.deepEqual(modeEvents.map((e) => [e.modeId, e.permissionMode]), [['fullAccess', 'full']])

    const turnDone = new Promise<void>((resolve) => {
      resumed.onEvent((d) => { if (d.kind === 'turn_ended') resolve() })
    })
    await resumed.prompt('in-1', 'check mode')
    await turnDone
    assert.ok(liveEvents.includes('text_delta'))

    // 5. askSide via ephemeral fork (permission request auto-declined)
    const side = await adapter.askSide!({
      mode: 'fork',
      cwd: dir,
      engineRef: 'ext-1',
      question: 'Summarize',
      timeoutMs: 10_000,
      maxReplyChars: 500,
    })
    assert.equal(side.forkRef, 'fork-1')
    assert.match(side.text, /Fork summary answer/)

    // 6. Custom ACP adapter smoke test
    const custom = createCustomAcpAdapter({
      id: 'my-custom-acp',
      name: 'My Custom ACP',
      command: fakeScript,
      args: [],
    })
    const det = await custom.detect()
    assert.equal(det.found, true)
    await custom.dispose()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
