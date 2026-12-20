/**
 * Regression tests for BUG 1:
 *  - Codex ACP (and similar ACP dialects) composite model IDs (`model[effort]` / `model/effort`) + separate
 *    `reasoning_effort` config option during `session/new`, initial config, and mid-session `configure`.
 *  - Exact error-code preservation (`E_MODEL_UNSUPPORTED`, `E_EFFORT_UNSUPPORTED`, `E_VALIDATION`) across
 *    ACP adapter -> `DeviceNode` (`node.session.open` & `node.session.configure`) without collapsing into
 *    `E_AGENT_UNAVAILABLE`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDialectAcpAdapter, parseCompositeModelEffort } from '../src/adapters/acp.ts'
import type { ConfigureSessionResult } from '../src/adapters/types.ts'
import { DeviceNode } from '../src/node.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

function writeStrictCodexAcpScript(dir: string, opts: { compositeInConfigOptions?: boolean; crashOnValue?: string; authFailOnValue?: string } = {}): string {
  const scriptPath = join(dir, 'fake-codex-acp.mjs')
  const modeFlag = opts.compositeInConfigOptions ? 'true' : 'false'
  const crashVal = JSON.stringify(opts.crashOnValue ?? '')
  const authFailVal = JSON.stringify(opts.authFailOnValue ?? '')
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const compositeInConfig = ${modeFlag}
const crashOnValue = ${crashVal}
const authFailOnValue = ${authFailVal}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const EFFORTS_BY_MODEL = {
  'gpt-5.4': ['low', 'medium', 'high', 'xhigh', 'ultra'],
  'gpt-5.3-codex': ['low', 'high'],
}
const MODELS = ['gpt-5.4', 'gpt-5.3-codex']
const sessions = new Map()
let seq = 0

function makeConfigOptions(st) {
  const efforts = EFFORTS_BY_MODEL[st.model] || ['low', 'high']
  return [
    {
      id: 'model',
      category: 'model',
      currentValue: compositeInConfig ? st.model + '[' + st.effort + ']' : st.model,
      options: compositeInConfig
        ? [
            { value: 'gpt-5.4[high]', name: 'gpt-5.4 (high)' },
            { value: 'gpt-5.4[xhigh]', name: 'gpt-5.4 (xhigh)' },
            { value: 'gpt-5.3-codex[high]', name: 'gpt-5.3-codex (high)' },
          ]
        : [
            { value: 'gpt-5.4', name: 'GPT-5.4' },
            { value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
          ],
    },
    {
      // Deliberately omit category:'thought_level' to prove reasoning_effort id lookup works!
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      currentValue: st.effort,
      options: efforts.map((e) => ({ value: e, name: e })),
    },
  ]
}

function makeLegacyModels(st) {
  const availableModels = []
  for (const m of MODELS) {
    for (const e of EFFORTS_BY_MODEL[m]) {
      availableModels.push({ modelId: m + '[' + e + ']', name: m + ' [' + e + ']' })
    }
  }
  return {
    currentModelId: st.model + '[' + st.effort + ']',
    availableModels,
  }
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (!m.id) return
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'codex-acp', version: '2.14.1' },
        agentCapabilities: { sessionCapabilities: { close: {} } },
      },
    })
    return
  }
  if (m.method === 'session/new') {
    const sid = 'codex-acp-s-' + (++seq)
    const st = { model: 'gpt-5.4', effort: 'high', calls: [] }
    sessions.set(sid, st)
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        sessionId: sid,
        models: makeLegacyModels(st),
        configOptions: makeConfigOptions(st),
      },
    })
    return
  }
  if (m.method === 'session/set_config_option') {
    const st = sessions.get(m.params?.sessionId)
    if (!st) {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid params: unknown session' } })
      return
    }
    const cid = m.params?.configId
    const val = m.params?.value
    if (crashOnValue && val === crashOnValue) {
      process.stderr.write('fatal crash in codex-acp\\n')
      process.exit(1)
    }
    if (authFailOnValue && val === authFailOnValue) {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } })
      return
    }
    st.calls.push({ configId: cid, value: val })
    if (cid === 'model') {
      if (!MODELS.includes(val)) {
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid params: unsupported model ' + String(val) } })
        return
      }
      st.model = val
      // Simulate codex-acp resetting reasoning effort to model default when model changes
      st.effort = 'high'
      send({ jsonrpc: '2.0', id: m.id, result: { configOptions: makeConfigOptions(st) } })
      return
    }
    if (cid === 'reasoning_effort') {
      const allowed = EFFORTS_BY_MODEL[st.model] || []
      if (!allowed.includes(val)) {
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid params: unsupported reasoning_effort ' + String(val) + ' for ' + st.model } })
        return
      }
      st.effort = val
      send({ jsonrpc: '2.0', id: m.id, result: { configOptions: makeConfigOptions(st) } })
      return
    }
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid params: unknown configId ' + String(cid) } })
    return
  }
  if (m.method === 'session/prompt') {
    const st = sessions.get(m.params?.sessionId)
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: m.params?.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'STATE:' + st.model + ':' + st.effort + ':' + JSON.stringify(st.calls) },
        },
      },
    })
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    return
  }
  if (m.method === 'session/close') {
    sessions.delete(m.params?.sessionId)
    send({ jsonrpc: '2.0', id: m.id, result: {} })
    return
  }
  send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found: ' + m.method } })
})
`,
    'utf8',
  )
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

test('parseCompositeModelEffort splits composite model[effort] and model/effort safely without mangling unrelated IDs', () => {
  const codexConfig = [
    { id: 'model', category: 'model', currentValue: 'gpt-5.4', options: [{ value: 'gpt-5.4' }, { value: 'gpt-5.3-codex' }] },
    { id: 'reasoning_effort', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }, { value: 'ultra' }] },
  ]
  assert.deepEqual(parseCompositeModelEffort('gpt-5.4[xhigh]', codexConfig), { baseModel: 'gpt-5.4', effort: 'xhigh' })
  assert.deepEqual(parseCompositeModelEffort('gpt-5.4[ultra]', codexConfig), { baseModel: 'gpt-5.4', effort: 'ultra' })
  assert.deepEqual(parseCompositeModelEffort('gpt-5.4/xhigh', codexConfig), { baseModel: 'gpt-5.4', effort: 'xhigh' })
  assert.deepEqual(parseCompositeModelEffort('openai/gpt-5.4/xhigh', codexConfig), { baseModel: 'openai/gpt-5.4', effort: 'xhigh' })

  // Unrelated model IDs & legitimate provider/model IDs must NEVER be split
  assert.equal(parseCompositeModelEffort('claude-opus-4-6[1m]', codexConfig), undefined)
  assert.equal(parseCompositeModelEffort('anthropic/claude-sonnet-4-5', codexConfig), undefined)
  assert.equal(parseCompositeModelEffort('qwen/max', codexConfig), undefined)
  assert.equal(parseCompositeModelEffort('google/ultra', codexConfig), undefined)
  assert.equal(parseCompositeModelEffort('qwen/max', [], { allowWithoutConfig: true }), undefined)
  const autoEffortConfig = [
    { id: 'model', category: 'model', options: [{ value: 'anthropic/claude-sonnet-4' }] },
    { id: 'thought_level', options: [{ value: 'auto' }, { value: 'low' }, { value: 'high' }] },
  ]
  assert.equal(parseCompositeModelEffort('openrouter/auto', autoEffortConfig), undefined)
  assert.equal(parseCompositeModelEffort('openai/gpt-5/auto', autoEffortConfig), undefined)
  assert.equal(parseCompositeModelEffort('gemini-4-neon-xhigh', codexConfig), undefined)
  assert.equal(parseCompositeModelEffort('gpt-5.4', codexConfig), undefined)
  // Legacy agent without configOptions must NOT split so session/set_model receives the exact wire ID
  assert.equal(parseCompositeModelEffort('gpt-5.4/xhigh', []), undefined)
  // Exact advertised value in configOptions[model] must NOT split unless ignoreExactModelOption is set
  const literalCompositeConfig = [
    { id: 'model', category: 'model', options: [{ value: 'gpt-5.4[xhigh]' }] },
    { id: 'reasoning_effort', options: [{ value: 'xhigh' }] },
  ]
  assert.equal(parseCompositeModelEffort('gpt-5.4[xhigh]', literalCompositeConfig), undefined)
  assert.deepEqual(
    parseCompositeModelEffort('gpt-5.4[xhigh]', literalCompositeConfig, { ignoreExactModelOption: true }),
    { baseModel: 'gpt-5.4', effort: 'xhigh' },
  )
})

test('Codex ACP 2.14.1: catalog exposes base models + per-model efforts, open/configure with xhigh/ultra & stale composite IDs succeed via reasoning_effort', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-codex-acp-effort-')))
  const fakeBin = writeStrictCodexAcpScript(dir)
  const adapter = createDialectAcpAdapter('codex-acp', { command: fakeBin })
  try {
    // 1. Catalog prefers canonical configOptions[model] base IDs over legacy composite models.availableModels
    //    and derives accurate per-model effort lists from legacy variants!
    const cat = await adapter.catalog!()
    assert.deepEqual(cat.models.map((m) => m.id), ['gpt-5.4', 'gpt-5.3-codex'])
    assert.equal(cat.model, 'gpt-5.4')
    assert.equal(cat.effort, 'high')
    assert.deepEqual(cat.models[0]?.efforts, ['low', 'medium', 'high', 'xhigh', 'ultra'])
    assert.deepEqual(cat.models[1]?.efforts, ['low', 'high'])

    const runAndRead = async (s: Awaited<ReturnType<typeof adapter.open>>) => {
      let text = ''
      let ended = false
      const off = s.onEvent((e) => {
        if (e.kind === 'text_delta') text += e.text
        if (e.kind === 'turn_ended') ended = true
      })
      await s.prompt('in-1', 'check', { kind: 'user' })
      const deadline = Date.now() + 5_000
      while (!ended && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15))
      off()
      return text
    }

    // 2. New session with non-default effort `xhigh` and `ultra` succeeds via `reasoning_effort`
    for (const effort of ['xhigh', 'ultra'] as const) {
      const s = await adapter.open({ sessionId: `ses-${effort}`, cwd: dir, mode: 'full', model: 'gpt-5.4', effort })
      const out = await runAndRead(s)
      assert.ok(out.startsWith(`STATE:gpt-5.4:${effort}:`), `unexpected state for ${effort}: ${out}`)
      assert.ok(out.includes(`"configId":"reasoning_effort","value":"${effort}"`), `expected reasoning_effort RPC: ${out}`)
      await s.close()
    }

    // 3. Stale 0.1.7 composite model ID (`gpt-5.4[high]` + effort `xhigh`, and `gpt-5.3-codex[low]` without separate effort)
    const sStale1 = await adapter.open({
      sessionId: 'ses-stale-1',
      cwd: dir,
      mode: 'full',
      model: 'gpt-5.4[high]',
      effort: 'xhigh',
    })
    const outStale1 = await runAndRead(sStale1)
    assert.ok(outStale1.startsWith('STATE:gpt-5.4:xhigh:'), `expected stale composite model to normalize: ${outStale1}`)
    await sStale1.close()

    const sStale2 = await adapter.open({
      sessionId: 'ses-stale-2',
      cwd: dir,
      mode: 'full',
      model: 'gpt-5.3-codex[low]',
    })
    const outStale2 = await runAndRead(sStale2)
    assert.ok(outStale2.startsWith('STATE:gpt-5.3-codex:low:'), `expected composite model+effort split on switch: ${outStale2}`)

    // 4. Mid-session configure switching model + effort syncs post-model-switch effort reset!
    const cfgRes = (await adapter.configure!({ sessionId: 'ses-stale-2', model: 'gpt-5.4', effort: 'xhigh' })) as ConfigureSessionResult
    assert.equal(cfgRes.hotSwitched, true)
    assert.equal(cfgRes.model, 'gpt-5.4')
    assert.equal(cfgRes.effort, 'xhigh')
    const outAfterCfg = await runAndRead(sStale2)
    assert.ok(outAfterCfg.startsWith('STATE:gpt-5.4:xhigh:'), `expected post-configure model+effort: ${outAfterCfg}`)
    await sStale2.close()

    // 5. Unsupported effort and unsupported model raise exact E_EFFORT_UNSUPPORTED / E_MODEL_UNSUPPORTED codes
    await assert.rejects(
      adapter.open({ sessionId: 'ses-bad-effort', cwd: dir, mode: 'full', model: 'gpt-5.3-codex', effort: 'ultra' }),
      (e: any) => e?.code === 'E_EFFORT_UNSUPPORTED' && e?.details?.effort === 'ultra' && e?.details?.model === 'gpt-5.3-codex',
    )
    await assert.rejects(
      adapter.open({ sessionId: 'ses-bad-model', cwd: dir, mode: 'full', model: 'no-such-model', effort: 'high' }),
      (e: any) => e?.code === 'E_MODEL_UNSUPPORTED' && e?.details?.model === 'no-such-model',
    )
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Codex ACP fallback splits composite model[effort] even when agent advertised composite values inside configOptions[model]', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-codex-acp-fallback-')))
  const fakeBin = writeStrictCodexAcpScript(dir, { compositeInConfigOptions: true })
  const adapter = createDialectAcpAdapter('codex-acp', { command: fakeBin })
  try {
    const s = await adapter.open({
      sessionId: 'ses-fallback-1',
      cwd: dir,
      mode: 'full',
      model: 'gpt-5.4[xhigh]',
      effort: 'xhigh',
    })
    let text = ''
    let ended = false
    s.onEvent((e) => {
      if (e.kind === 'text_delta') text += e.text
      if (e.kind === 'turn_ended') ended = true
    })
    await s.prompt('in-fb', 'check', { kind: 'user' })
    const deadline = Date.now() + 5_000
    while (!ended && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15))
    assert.ok(text.startsWith('STATE:gpt-5.4:xhigh:'), `expected fallback split to succeed, got: ${text}`)
    assert.equal(s.currentModel?.(), 'gpt-5.4', 's.model must normalize to canonical base model after fallback split')
    assert.equal(s.currentEffort?.(), 'xhigh')
    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode preserves E_MODEL_UNSUPPORTED and E_EFFORT_UNSUPPORTED across node.session.open and node.session.configure (never E_AGENT_UNAVAILABLE)', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-codex-err-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const fakeBin = writeStrictCodexAcpScript(root)
  const adapter = createDialectAcpAdapter('codex-acp', { command: fakeBin })
  const hub = await FakeHub.start()
  const locations = resolveLocations({
    homeDir,
    userDataDir: join(root, 'shell'),
    args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace },
  })
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir: join(root, 'state'),
    locations,
    homeDir,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'win-box', platform: 'windows', os: { name: 'win32' }, app: { name: 't', version: '0.1.8' } },
    agents: [{ id: 'codex-acp', name: 'Codex (ACP)', kind: 'cli', adapter }],
    authRecheckIntervalMs: 0,
    backoff: { baseMs: 20, capMs: 100 },
  })
  try {
    hub.pairCodes.add('codex-err-code-1234')
    await node.link.pair('codex-err-code-1234')
    await node.start()
    await waitFor(() => hub.hellos.length > 0, 5_000, 'hello')

    // 1. Opening with xhigh / ultra on gpt-5.4 succeeds over RPC!
    const okSid = randomUUID()
    const opened = await hub.call('node.session.open', {
      sessionId: okSid,
      agentId: 'codex-acp',
      mode: 'new',
      cwd: workspace,
      writes: true,
      permissionMode: 'write',
      model: 'gpt-5.4[high]',
      effort: 'xhigh',
    })
    assert.equal(opened.session.id, okSid)
    assert.equal(opened.session.model, 'gpt-5.4', 'node.session.open must normalize composite model ID in returned session meta')
    assert.equal(opened.session.effort, 'xhigh')

    // 2. Opening with unsupported effort (`ultra` on `gpt-5.3-codex`) preserves E_EFFORT_UNSUPPORTED (NOT E_AGENT_UNAVAILABLE!)
    const badEffSid = randomUUID()
    await assert.rejects(
      hub.call('node.session.open', {
        sessionId: badEffSid,
        agentId: 'codex-acp',
        mode: 'new',
        cwd: workspace,
        writes: true,
        permissionMode: 'write',
        model: 'gpt-5.3-codex',
        effort: 'ultra',
      }),
      (e: any) => e?.code === 'E_EFFORT_UNSUPPORTED' && e?.details?.effort === 'ultra' && e?.details?.model === 'gpt-5.3-codex',
    )
    assert.equal(node.sessionMeta(badEffSid), undefined, 'failed open must not leave dangling session record')

    // 3. Opening with unsupported model preserves E_MODEL_UNSUPPORTED (NOT E_AGENT_UNAVAILABLE!)
    const badModSid = randomUUID()
    await assert.rejects(
      hub.call('node.session.open', {
        sessionId: badModSid,
        agentId: 'codex-acp',
        mode: 'new',
        cwd: workspace,
        writes: false,
        permissionMode: 'read',
        model: 'does-not-exist',
      }),
      (e: any) => e?.code === 'E_MODEL_UNSUPPORTED' && e?.details?.model === 'does-not-exist',
    )

    // 4. Mid-session configure with unsupported model or effort preserves exact code and keeps existing meta intact
    await assert.rejects(
      hub.call('node.session.configure', { sessionId: okSid, model: 'does-not-exist' }),
      (e: any) => e?.code === 'E_MODEL_UNSUPPORTED' && e?.details?.model === 'does-not-exist',
    )
    await assert.rejects(
      hub.call('node.session.configure', { sessionId: okSid, model: 'gpt-5.3-codex', effort: 'ultra' }),
      (e: any) => e?.code === 'E_EFFORT_UNSUPPORTED' && e?.details?.effort === 'ultra',
    )
    // 5. Valid configure switching model & effort in-place succeeds and normalizes base model ID
    const cfgOk = await hub.call('node.session.configure', { sessionId: okSid, model: 'gpt-5.4[high]', effort: 'ultra' })
    assert.equal(cfgOk.session.model, 'gpt-5.4')
    assert.equal(cfgOk.session.effort, 'ultra')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('ACP process crash and auth failure during model/effort switch return E_AGENT_UNAVAILABLE / E_UNAUTHENTICATED (never E_MODEL_UNSUPPORTED)', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-codex-crash-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const fakeBin = writeStrictCodexAcpScript(root, { crashOnValue: 'crash-model', authFailOnValue: 'auth-effort' })
  const adapter = createDialectAcpAdapter('codex-acp', { command: fakeBin })
  const hub = await FakeHub.start()
  const locations = resolveLocations({
    homeDir,
    userDataDir: join(root, 'shell'),
    args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace },
  })
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir: join(root, 'state'),
    locations,
    homeDir,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'win-box', platform: 'windows', os: { name: 'win32' }, app: { name: 't', version: '0.1.8' } },
    agents: [{ id: 'codex-acp', name: 'Codex (ACP)', kind: 'cli', adapter }],
    authRecheckIntervalMs: 0,
    backoff: { baseMs: 20, capMs: 100 },
  })
  try {
    hub.pairCodes.add('codex-crash-code-1234')
    await node.link.pair('codex-crash-code-1234')
    await node.start()
    await waitFor(() => hub.hellos.length > 0, 5_000, 'hello')

    // 1. Auth error (-32000) during effort switch -> E_UNAUTHENTICATED (never E_EFFORT_UNSUPPORTED)
    const authSid = randomUUID()
    await assert.rejects(
      hub.call('node.session.open', {
        sessionId: authSid,
        agentId: 'codex-acp',
        mode: 'new',
        cwd: workspace,
        writes: false,
        permissionMode: 'read',
        model: 'gpt-5.4',
        effort: 'auth-effort',
      }),
      (e: any) => e?.code === 'E_UNAUTHENTICATED',
    )

    // 2. Process crash during open model switch -> E_AGENT_UNAVAILABLE (never E_MODEL_UNSUPPORTED)
    const crashOpenSid = randomUUID()
    await assert.rejects(
      hub.call('node.session.open', {
        sessionId: crashOpenSid,
        agentId: 'codex-acp',
        mode: 'new',
        cwd: workspace,
        writes: false,
        permissionMode: 'read',
        model: 'crash-model',
      }),
      (e: any) => e?.code === 'E_AGENT_UNAVAILABLE',
    )

    // 3. Process crash during mid-session configure -> E_AGENT_UNAVAILABLE (never E_MODEL_UNSUPPORTED / E_INTERNAL)
    const liveSid = randomUUID()
    await hub.call('node.session.open', {
      sessionId: liveSid,
      agentId: 'codex-acp',
      mode: 'new',
      cwd: workspace,
      writes: false,
      permissionMode: 'read',
      model: 'gpt-5.4',
      effort: 'high',
    })
    await assert.rejects(
      hub.call('node.session.configure', { sessionId: liveSid, model: 'crash-model' }),
      (e: any) => e?.code === 'E_AGENT_UNAVAILABLE',
    )
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
