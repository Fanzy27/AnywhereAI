import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createAcpAdapter,
  createDialectAcpAdapter,
  discardAgyListingSession,
  getAcpAgentSpec,
  groupAntigravityModels,
  parseAgyModelListing,
  parseKiroModelListing,
  readCursorModelCatalog,
  readGrokModelCatalog,
  resolveAntigravityWireModel,
  stripAnsiAndSpinner,
} from '../src/adapters/index.ts'

test('stripAnsiAndSpinner and parseAgyModelListing parse agy models output and group efforts cleanly', () => {
  const raw = [
    '\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)',
    'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
    'gemini-4-neon-medium           Gemini 4 Neon (Medium)',
    'gemini-4-neon-low              Gemini 4 Neon (Low)',
    'claude-opus-5-5-low            Claude Opus 5.5 (Low)',
    'claude-opus-5-5-high           Claude Opus 5.5 (High)',
    'gemini-pro-orchestrator-neon   Orchestrator (Neon)',
    'gpt-oss-120b-medium            GPT-OSS 120B (Medium)',
  ].join('\n')

  assert.ok(!stripAnsiAndSpinner(raw).includes('Fetching'))
  const models = parseAgyModelListing(raw)
  const byId = new Map(models.map((m) => [m.id, m]))

  assert.equal(byId.get('gemini-4-neon')?.name, 'Gemini 4 Neon')
  assert.deepEqual(byId.get('gemini-4-neon')?.efforts, ['low', 'medium', 'high', 'xhigh'])
  assert.equal(byId.get('claude-opus-5-5')?.name, 'Claude Opus 5.5')
  assert.deepEqual(byId.get('claude-opus-5-5')?.efforts, ['low', 'high'])
  // Single-level or non-level models remain standalone
  assert.equal(byId.get('gpt-oss-120b-medium')?.name, 'GPT-OSS 120B (Medium)')
  assert.equal(byId.get('gpt-oss-120b-medium')?.efforts, undefined)
  assert.equal(byId.get('gemini-pro-orchestrator-neon')?.name, 'Orchestrator (Neon)')
})

test('groupAntigravityModels and resolveAntigravityWireModel round-trip family + effort selections', () => {
  const raw = [
    { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
    { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  ]
  const grouped = groupAntigravityModels(raw, 'gemini-4-neon-high')
  assert.equal(grouped.model, 'gemini-4-neon')
  assert.equal(grouped.effort, 'high')
  assert.deepEqual(resolveAntigravityWireModel('gemini-4-neon', 'xhigh', raw), {
    modelId: 'gemini-4-neon-xhigh',
    separateEffort: false,
  })
  assert.deepEqual(resolveAntigravityWireModel('gpt-oss-120b-medium', undefined, raw), {
    modelId: 'gpt-oss-120b-medium',
    separateEffort: false,
  })
})

test('parseKiroModelListing, readCursorModelCatalog, and readGrokModelCatalog parse Orca vendor formats', async () => {
  const kiro = parseKiroModelListing(JSON.stringify({
    models: [
      { model_id: 'auto', model_name: 'auto' },
      { model_id: 'claude-sonnet-4', model_name: 'Claude Sonnet 4' },
    ],
    default_model: 'auto',
  }))
  assert.deepEqual(kiro.map((m) => [m.id, m.name]), [
    ['auto', 'auto'],
    ['claude-sonnet-4', 'Claude Sonnet 4'],
  ])

  const cursor = await readCursorModelCatalog(undefined, {
    request: async (method) => {
      assert.equal(method, 'cursor/list_available_models')
      return {
        models: [
          {
            value: 'claude-4.6-opus',
            name: 'Claude 4.6 Opus',
            configOptions: [
              { id: 'reasoning', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
            ],
          },
        ],
      }
    },
  })
  assert.equal(cursor?.models[0]?.id, 'claude-4.6-opus')
  assert.deepEqual(cursor?.models[0]?.efforts, ['low', 'high'])
  assert.equal(cursor?.models[0]?.defaultEffort, 'high')

  const grok = await readGrokModelCatalog(undefined, {
    request: async (method) => {
      assert.equal(method, 'x.ai/models/list')
      return {
        result: {
          availableModels: [
            {
              modelId: 'grok-4',
              name: 'Grok 4',
              _meta: { supportsReasoningEffort: true, reasoningEffort: 'high', reasoningEfforts: ['low', 'medium', 'high'] },
            },
          ],
        },
      }
    },
  })
  assert.equal(grok?.models[0]?.id, 'grok-4')
  assert.deepEqual(grok?.models[0]?.efforts, ['low', 'medium', 'high'])
  assert.equal(grok?.models[0]?.defaultEffort, 'high')
})

test('discardAgyListingSession cleans only the matching UUID conversation files', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aa-agy-discard-'))
  const sid = 'f6d82dbf-1cfe-4d02-9861-2486ebbb32e4'
  const keepSid = '11111111-1111-4111-8111-111111111111'
  try {
    const appData = join(home, '.gemini', 'antigravity-cli')
    mkdirSync(join(appData, 'conversations'), { recursive: true })
    mkdirSync(join(appData, 'brain', sid), { recursive: true })
    mkdirSync(join(appData, 'annotations'), { recursive: true })
    writeFileSync(join(appData, 'conversations', `${sid}.db`), 'x')
    writeFileSync(join(appData, 'conversations', `${sid}.db-wal`), 'x')
    writeFileSync(join(appData, 'conversations', `${keepSid}.db`), 'keep')
    writeFileSync(join(appData, 'annotations', `${sid}.pbtxt`), 'x')

    await discardAgyListingSession({ sessionId: sid, homeDir: home, env: {} })
    assert.equal(existsSync(join(appData, 'conversations', `${sid}.db`)), false)
    assert.equal(existsSync(join(appData, 'conversations', `${sid}.db-wal`)), false)
    assert.equal(existsSync(join(appData, 'brain', sid)), false)
    assert.equal(existsSync(join(appData, 'annotations', `${sid}.pbtxt`)), false)
    assert.equal(existsSync(join(appData, 'conversations', `${keepSid}.db`)), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Antigravity ACP dialect: deduplicated session probe, grouped models/efforts, withheld logout, wire model switching, and interaction_ question guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-agy-e2e-'))
  const fakeAgy = join(dir, 'fake-agy.mjs')
  const logFile = join(dir, 'rpc.jsonl')
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import readline from 'node:readline'
if (process.argv.includes('--version')) { console.log('1.5.19'); process.exit(0) }
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let seq = 0
rl.on('line', (line) => {
  appendFileSync(${JSON.stringify(logFile)}, line + '\\n')
  const m = JSON.parse(line)
  if (!m.id) return
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {}, list: {} } },
      }
    })
  } else if (m.method === 'session/new') {
    const sid = '00000000-0000-4000-8000-00000000000' + (++seq)
    send({
      jsonrpc: '2.0', id: m.id, result: {
        sessionId: sid,
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
            { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
          ],
        },
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'accept-edits', name: 'Accept edits' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'gemini-4-neon-high', options: [
            { value: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { value: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { value: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
          ]},
        ],
      }
    })
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'goal', description: 'Run until goal completes' },
            { name: 'plan', description: 'Plan mode' },
            { name: 'compact', description: 'Compact history' },
            { name: 'logout', description: 'Log out' },
          ],
        },
      }
    })
  } else if (m.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: m.id, result: { configOptions: [{ id: m.params.configId, category: m.params.configId, currentValue: m.params.value }] } })
  } else if (m.method === 'session/prompt') {
    const sid = m.params.sessionId
    send({
      jsonrpc: '2.0', id: 500, method: 'session/request_permission', params: {
        sessionId: sid,
        toolCall: { toolCallId: 'interaction_q1', title: 'Which color?' },
        options: [{ optionId: 'blue', kind: 'allow_once', name: 'Blue' }, { optionId: 'red', kind: 'allow_once', name: 'Red' }],
      }
    })
  } else if (m.method === 'session/close') {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  } else {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeAgy, 0o755)

  const agySpec = getAcpAgentSpec('antigravity')!
  let discardedId: string | undefined
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [fakeAgy] },
    {
      dialectId: 'antigravity',
      agentSpec: {
        ...agySpec,
        discardProbeSession: async (ctx) => { discardedId = ctx.sessionId },
      },
      dialect: agySpec.dialect,
      directSpawn: true,
      idleReclaimMs: 0,
    },
  )

  try {
    // Parallel catalog() + listCommands() share ONE disposable session probe
    const [cat, cmds] = await Promise.all([adapter.catalog!(), adapter.listCommands!({ cwd: dir })])
    assert.equal(cat.source, 'runtime')
    assert.equal(cat.model, 'gemini-4-neon')
    assert.equal(cat.effort, 'high')
    assert.deepEqual(cat.models.map((m) => m.id), ['gemini-4-neon', 'gpt-oss-120b-medium'])
    assert.deepEqual(cat.models[0]?.efforts, ['low', 'high', 'xhigh'])
    assert.ok(cmds.commands.some((c) => c.name === 'goal'))
    assert.ok(!cmds.commands.some((c) => c.name === 'logout'), 'logout must be withheld')
    assert.deepEqual(cmds.modes?.map((m) => m.id), ['default', 'accept-edits', 'auto', 'plan', 'turbo'])
    assert.equal(discardedId, '00000000-0000-4000-8000-000000000001')

    // Opening with grouped model + effort translates to wire model ID `gemini-4-neon-xhigh`
    const s = await adapter.open({ sessionId: 's1', cwd: dir, mode: 'full', model: 'gemini-4-neon', effort: 'xhigh' })
    const sMeta = s as unknown as { model?: string; effort?: string }
    assert.equal(sMeta.model, 'gemini-4-neon')
    assert.equal(sMeta.effort, 'xhigh')

    // Hot-switching effort translates to `gemini-4-neon-low` without calling `thought_level`
    const cfg = (await adapter.configure!({ sessionId: 's1', effort: 'low' })) as { model?: string; effort?: string }
    assert.equal(cfg.model, 'gemini-4-neon')
    assert.equal(cfg.effort, 'low')

    // `interaction_` permission is NEVER auto-approved even in mode === 'full'
    const asked = new Promise<{ requestKind?: string; requestId: string }>((resolve) => {
      s.onEvent((e) => {
        if (e.kind === 'app_request') resolve({ requestKind: e.requestKind, requestId: e.requestId })
      })
    })
    await s.prompt('in-1', 'ask me')
    const req = await asked
    assert.equal(req.requestKind, 'question')
    await s.answer(req.requestId, { decision: 'allow_once', optionId: 'blue' })
    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createDialectAcpAdapter exposes Orca defaultModes & modelDiscovery across built-in specs', () => {
  assert.equal(getAcpAgentSpec('antigravity')?.modelDiscovery, 'session')
  assert.equal(getAcpAgentSpec('kiro')?.modelDiscovery, 'command')
  assert.equal(getAcpAgentSpec('kilo')?.modelDiscovery, 'command')
  assert.equal(getAcpAgentSpec('devin')?.modelDiscovery, 'session')
  assert.equal(getAcpAgentSpec('hermes')?.modelDiscovery, 'session')
  assert.equal(getAcpAgentSpec('auggie')?.modelDiscovery, 'session')
  assert.ok(getAcpAgentSpec('antigravity')?.dialect?.defaultModes?.some((m) => m.id === 'plan'))
  assert.ok(createDialectAcpAdapter('antigravity'))
})
