import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { ProtocolError } from '@anywhereai/protocol'
import {
  AcpConnectionClosedError,
  AcpJsonRpcPeer,
  AcpRequestTimeoutError,
} from '../src/adapters/acp-peer.ts'
import {
  buildAcpPromptBlocks,
  createAcpAdapter,
  createCustomAcpAdapter,
  createDialectAcpAdapter,
  escapeAcpContextCommands,
  normalizeAcpMcpServers,
  sanitizeAcpSpawnEnv,
} from '../src/adapters/acp.ts'
import {
  getAcpAgentSpec,
  groupAntigravityModels,
  isAntigravityPlaceholderModelId,
  mergeOpenCodeConfigContent,
  parseAgyModelListing,
  parseAntigravityAuthStatus,
  parseCursorAuthStatus,
  parseLineModelListing,
  parseQwenModelListing,
  probeAcpAuthStatus,
  resolveAntigravityWireModel,
  specFromCustomAcp,
  stripAnsiAndSpinner,
  validateCustomAcpAgent,
} from '../src/adapters/acp-dialects.ts'
import { resolveVersionedAcpSpec } from '../src/adapters/agent-profiles.ts'
import { clearCliVersionCaches, evaluateCliVersionCompat, isAntigravityIdeLauncher, isVsCodeCopilotShim, probeCliVersion } from '../src/adapters/cli-version.ts'
import { JsonRpcPeer, parseTopLevelJsonRpcPrefix, type OversizedFrameReport } from '../src/adapters/jsonrpc.ts'
import { scanInstalledAcpAgents } from '../src/adapters/registry.ts'
import { spawnSupervisedProcess } from '../src/runtime/supervisor.ts'
import type { RemoteExecutableResolveOptions, RemoteSpawnTransport } from '../src/adapters/types.ts'

function writeExecutableScript(dir: string, name: string, body: string): string {
  const filePath = join(dir, name)
  writeFileSync(filePath, `#!/usr/bin/env node\n${body}`, 'utf8')
  chmodSync(filePath, 0o755)
  return filePath
}

function waitForEvent<T extends SessionEventDraft['kind']>(
  events: SessionEventDraft[],
  subscribe: (cb: (ev: SessionEventDraft) => void) => () => void,
  pred: (ev: SessionEventDraft) => boolean,
  timeoutMs = 5_000,
): Promise<Extract<SessionEventDraft, { kind: T }>> {
  const hit = events.find(pred)
  if (hit) return Promise.resolve(hit as Extract<SessionEventDraft, { kind: T }>)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for event; saw: ${events.map((e) => e.kind).join(', ')}`))
    }, timeoutMs)
    const off = subscribe((ev) => {
      if (pred(ev)) {
        clearTimeout(timer)
        off()
        resolve(ev as Extract<SessionEventDraft, { kind: T }>)
      }
    })
  })
}

// ── 1. Unit tests: Built-in versionRules, minimumVersions, dialects & parsers ───────────────────────────────────

test('Built-in versionRules: Gemini, Copilot, CodeBuddy, Qwen Code, OpenCode, Cursor, Antigravity, Kiro, Hermes, Cline, MiniMax, DSH', () => {
  // Gemini
  const geminiBase = getAcpAgentSpec('gemini')!
  assert.deepEqual(geminiBase.minimumVersions, ['0.68.0'])
  assert.equal(geminiBase.env?.['NO_BROWSER'], 'true')
  // Base fallbackArgs must be genuinely distinct from base args (`--experimental-acp` -> `--acp`)
  assert.deepEqual(geminiBase.args({ mode: 'write' }), ['--experimental-acp'])
  assert.deepEqual(geminiBase.fallbackArgs?.({ mode: 'write' }), ['--acp', '--approval-mode', 'default'])
  assert.deepEqual(geminiBase.fallbackArgs?.({ mode: 'full' }), ['--acp', '--approval-mode', 'default', '--yolo'])

  const geminiOld = resolveVersionedAcpSpec(geminiBase, '0.67.9')
  assert.deepEqual(geminiOld.args({ mode: 'write' }), ['--experimental-acp'])
  assert.deepEqual(geminiOld.args({ mode: 'full' }), ['--experimental-acp', '--yolo'])
  assert.deepEqual(geminiOld.fallbackArgs?.({ mode: 'write' }), ['--acp', '--approval-mode', 'default'])

  const geminiNew = resolveVersionedAcpSpec(geminiBase, '0.68.0')
  assert.deepEqual(geminiNew.args({ mode: 'write' }), ['--acp', '--approval-mode', 'default'])
  assert.deepEqual(geminiNew.args({ mode: 'full' }), ['--acp', '--approval-mode', 'default', '--yolo'])
  assert.deepEqual(geminiNew.fallbackArgs?.({ mode: 'write' }), ['--experimental-acp'])

  // Copilot
  const copilotBase = getAcpAgentSpec('copilot')!
  assert.deepEqual(copilotBase.minimumVersions, ['1.0.88'])
  assert.deepEqual(copilotBase.stripEnv, ['COPILOT_ALLOW_ALL', 'COPILOT_ASSISTED_APPROVAL'])
  const copilotOld = resolveVersionedAcpSpec(copilotBase, '1.0.100')
  assert.equal(copilotOld.dialect?.autoApproveInFullMode, true)
  assert.equal(copilotOld.dialect?.permissionModes, undefined)
  const copilotNew = resolveVersionedAcpSpec(copilotBase, '1.0.119')
  assert.deepEqual(copilotNew.dialect?.permissionModes, { read: 'off', write: 'auto', full: 'on', configId: 'allow_all' })

  // CodeBuddy
  const cbBase = getAcpAgentSpec('codebuddy')!
  assert.deepEqual(cbBase.minimumVersions, ['2.121.0'])
  assert.equal(cbBase.dialect?.probeSteerRpc, true)
  assert.equal(cbBase.dialect?.steerMethod, 'session/steer')
  assert.equal(resolveVersionedAcpSpec(cbBase, '2.120.5').dialect?.permissionModes?.full, 'bypassPermissions')
  assert.equal(resolveVersionedAcpSpec(cbBase, '2.121.0').dialect?.permissionModes?.full, 'fullAccess')

  // Qwen Code 3-tier modelDiscovery + shell_result unwrap
  const qwenBase = getAcpAgentSpec('qwen-code')!
  assert.deepEqual(qwenBase.minimumVersions, ['0.16.0'])
  assert.equal(resolveVersionedAcpSpec(qwenBase, '0.30.0').modelDiscovery, 'none')
  assert.equal(resolveVersionedAcpSpec(qwenBase, '0.30.8').modelDiscovery, 'session')
  const qwenV1Pre = resolveVersionedAcpSpec(qwenBase, '1.0.0-beta.1')
  assert.equal(qwenV1Pre.modelDiscovery, 'command')
  assert.deepEqual(qwenV1Pre.modelListArgs, ['--list-models'])
  const qwenShell = qwenBase.dialect?.normalizeToolOutput?.({
    rawOutput: { type: 'shell_result', output: 'ok\n', error: 'warn', exitCode: 0 },
  })
  assert.deepEqual(qwenShell, { text: 'ok\n\nwarn', exitCode: 0 })
  const qwenModels = parseQwenModelListing('Available models:\n  qwen3-coder (default)\n  qwen2.5-coder\n')
  assert.deepEqual(qwenModels.map((m) => [m.id, m.default ?? false]), [
    ['qwen3-coder', true],
    ['qwen2.5-coder', false],
  ])

  // OpenCode 1.x vs 2.x + OPENCODE_CONFIG_CONTENT merge + verbose listing
  const ocBase = getAcpAgentSpec('opencode')!
  assert.deepEqual(ocBase.minimumVersions, ['1.18.31', '2.0.14'])
  assert.equal(evaluateCliVersionCompat('1.18.30', { agentId: 'opencode', minimumVersions: ocBase.minimumVersions }).status, 'too_old')
  assert.equal(evaluateCliVersionCompat('1.18.31', { agentId: 'opencode', minimumVersions: ocBase.minimumVersions }).status, 'supported')
  assert.equal(evaluateCliVersionCompat('2.0.13', { agentId: 'opencode', minimumVersions: ocBase.minimumVersions }).status, 'too_old')
  assert.equal(evaluateCliVersionCompat('2.0.14', { agentId: 'opencode', minimumVersions: ocBase.minimumVersions }).status, 'supported')
  const ocV1 = resolveVersionedAcpSpec(ocBase, '1.19.0')
  assert.equal(ocV1.modelDiscovery, 'command')
  assert.deepEqual(ocV1.modelListArgs, ['models', '--verbose'])
  const ocV2 = resolveVersionedAcpSpec(ocBase, '2.1.0')
  assert.equal(ocV2.modelDiscovery, 'session')
  assert.equal(ocV2.env?.['OPENCODE_CONFIG_CONTENT'], undefined)
  const ocV231 = resolveVersionedAcpSpec(ocBase, '2.3.1')
  assert.equal(ocV231.modelDiscovery, 'session')
  assert.deepEqual(JSON.parse(ocV231.env!['OPENCODE_CONFIG_CONTENT']!), { compaction: { background: false } })

  const mergedOc = JSON.parse(
    mergeOpenCodeConfigContent(
      JSON.stringify({ theme: 'dark', compaction: { auto: true } }),
      JSON.stringify({ compaction: { background: false } }),
    ),
  ) as Record<string, unknown>
  assert.deepEqual(mergedOc, { theme: 'dark', compaction: { background: false, auto: true } })
  // Explicit user value wins over patch
  const mergedOcUserWins = JSON.parse(
    mergeOpenCodeConfigContent(
      JSON.stringify({ compaction: { background: true } }),
      JSON.stringify({ compaction: { background: false } }),
    ),
  ) as Record<string, unknown>
  assert.deepEqual(mergedOcUserWins, { compaction: { background: true } })
  // JSONC preserved verbatim
  assert.equal(mergeOpenCodeConfigContent('{ /* comment */ }', '{"a":1}'), '{ /* comment */ }')

  // OpenCode `models --verbose` listing with JSON metadata blocks
  const verboseOut = [
    'openai/gpt-5',
    '{',
    '  "name": "GPT-5",',
    '  "variants": {',
    '    "low": {},',
    '    "high": {}',
    '  }',
    '}',
    'anthropic/claude-sonnet-4-5',
  ].join('\n')
  const parsedVerbose = parseLineModelListing(verboseOut)
  assert.equal(parsedVerbose.length, 2)
  assert.equal(parsedVerbose[0]!.id, 'openai/gpt-5')
  assert.equal(parsedVerbose[0]!.name, 'openai/GPT-5')
  assert.deepEqual(parsedVerbose[0]!.efforts, ['low', 'high'])
  assert.equal(parsedVerbose[1]!.id, 'anthropic/claude-sonnet-4-5')

  // Cursor CalVer vs 2.x
  const cursorBase = getAcpAgentSpec('cursor')!
  assert.equal(evaluateCliVersionCompat('2026.10.20-abc1234', { agentId: 'cursor', minimumVersions: cursorBase.minimumVersions }).status, 'too_old')
  assert.equal(evaluateCliVersionCompat('2026.10.21-abc1234', { agentId: 'cursor', minimumVersions: cursorBase.minimumVersions }).status, 'supported')
  assert.equal(evaluateCliVersionCompat('2.0.12', { agentId: 'cursor', minimumVersions: cursorBase.minimumVersions }).status, 'too_old')
  assert.equal(evaluateCliVersionCompat('2.0.13', { agentId: 'cursor', minimumVersions: cursorBase.minimumVersions }).status, 'supported')
  assert.deepEqual(cursorBase.fallbackArgs?.({}), ['acp'])
  assert.deepEqual(cursorBase.stripEnv, ['MSYSTEM', 'EXEPATH'])

  // Antigravity floors, gateway :<level> grouping, placeholder filtering, systemPromptMeta, poisoned error
  const agyBase = getAcpAgentSpec('antigravity')!
  assert.deepEqual(agyBase.minimumVersions, ['1.5.5'])
  assert.equal(agyBase.outdatedBelow, '1.5.15')
  assert.equal(evaluateCliVersionCompat('1.5.4', { agentId: 'antigravity', minimumVersions: agyBase.minimumVersions, outdatedBelow: agyBase.outdatedBelow }).status, 'too_old')
  assert.equal(evaluateCliVersionCompat('1.5.10', { agentId: 'antigravity', minimumVersions: agyBase.minimumVersions, outdatedBelow: agyBase.outdatedBelow }).status, 'outdated')
  assert.equal(evaluateCliVersionCompat('1.5.15', { agentId: 'antigravity', minimumVersions: agyBase.minimumVersions, outdatedBelow: agyBase.outdatedBelow }).status, 'supported')
  assert.equal(isAntigravityPlaceholderModelId('MODEL_PLACEHOLDER_M26'), true)
  assert.equal(isAntigravityPlaceholderModelId('gemini-3.1-pro'), false)

  const agyGrouped = groupAntigravityModels(
    [
      { id: 'MODEL_PLACEHOLDER_M26', name: 'Placeholder' },
      { id: 'gw/claude-opus-4-6', name: 'Claude Opus 4.6' },
      { id: 'gw/claude-opus-4-6:low', name: 'Claude Opus 4.6:low' },
      { id: 'gw/claude-opus-4-6:high', name: 'Claude Opus 4.6:high' },
      { id: 'gemini-3.1-pro-low', name: 'Gemini 3.1 Pro (Low)' },
      { id: 'gemini-3.1-pro-high', name: 'Gemini 3.1 Pro (High)' },
    ],
    'gw/claude-opus-4-6:high',
  )
  assert.deepEqual(agyGrouped.models.map((m) => m.id), ['gw/claude-opus-4-6', 'gemini-3.1-pro'])
  assert.deepEqual(agyGrouped.models[0]!.efforts, ['low', 'high'])
  assert.equal(agyGrouped.model, 'gw/claude-opus-4-6')
  assert.equal(agyGrouped.effort, 'high')
  assert.equal(
    resolveAntigravityWireModel('gw/claude-opus-4-6', 'low', [
      { id: 'gw/claude-opus-4-6:low', name: 'Claude Opus 4.6:low' },
      { id: 'gw/claude-opus-4-6:high', name: 'Claude Opus 4.6:high' },
    ])?.modelId,
    'gw/claude-opus-4-6:low',
  )
  assert.equal(
    parseAgyModelListing('MODEL_PLACEHOLDER_M1  Placeholder\ngw/claude:low  Claude:low\ngw/claude:high  Claude:high\n').length,
    1,
  )

  // systemPromptMeta new-only + initCaps opt-out
  assert.deepEqual(
    agyBase.dialect?.systemPromptMeta?.('Be concise', true),
    { antigravity: { systemPrompt: { append: 'Be concise' } } },
  )
  assert.equal(agyBase.dialect?.systemPromptMeta?.('Be concise', false), undefined)
  assert.equal(
    agyBase.dialect?.systemPromptMeta?.('Be concise', true, { _meta: { antigravity: { systemPrompt: { append: false } } } }),
    undefined,
  )
  assert.equal(agyBase.dialect?.gluesTextBlocks, true)
  assert.equal(agyBase.dialect?.escapeContextCommands, true)
  assert.equal(
    agyBase.dialect?.isPoisonedSessionError?.({ message: 'rpc error: mediaresolve: request inline media budget exceeded' }),
    true,
  )

  // Prompt glue + leading slash escape
  assert.equal(escapeAcpContextCommands('/compact now\nhello\n  /plan item'), '/\u200bcompact now\nhello\n  /\u200bplan item')
  const glued = buildAcpPromptBlocks('user text', undefined, false, {
    gluesTextBlocks: true,
    escapeContextCommands: true,
    contextBlocks: ['/reset context'],
  })
  assert.equal(glued.length, 1)
  assert.equal(glued[0]!['text'], '/\u200breset context\nuser text')

  // Kiro, Hermes, Droid, Cline, Devin, Goose, Kimi, Auggie, OMP, Grok, MiniMax, DSH
  const kiro = getAcpAgentSpec('kiro')!
  assert.deepEqual(kiro.minimumVersions, ['3.1.0'])
  assert.deepEqual(kiro.fallbackArgs?.({}), ['acp'])
  assert.equal(kiro.dialect?.nonAuthServerError?.({ code: -32000, data: { retryErrorType: 'ThrottlingException' } }), true)
  assert.equal(kiro.dialect?.nonAuthServerError?.({ code: -32000, data: { errorType: 'ModelRegistryUnauthenticatedError' } }), false)
  assert.deepEqual(kiro.dialect?.systemPromptMeta?.('steer me', true), {
    kiro: { steering: [{ name: 'anywhereai', inclusion: 'always', content: 'steer me' }] },
  })

  const hermes = getAcpAgentSpec('hermes')!
  assert.deepEqual(hermes.minimumVersions, ['0.23.0'])
  assert.deepEqual(hermes.versionArgs, ['acp'])
  assert.equal(hermes.dialect?.supportsHttpMcpWhenUnadvertised, true)
  assert.equal(hermes.dialect?.modeChangeBusy?.({ code: -32603, message: 'Mode can only be changed when the session is idle' }), true)
  assert.equal(hermes.dialect?.sessionInOtherFolder?.({ code: -32602 }), true)

  assert.equal(getAcpAgentSpec('droid')?.dialect?.supportsHttpMcpWhenUnadvertised, true)
  assert.deepEqual(getAcpAgentSpec('droid')?.minimumVersions, ['0.236.0'])
  assert.equal(getAcpAgentSpec('cline')?.dialect?.dropsPromptImages, true)
  assert.equal(getAcpAgentSpec('cline')?.dialect?.botToolsOff, true)
  assert.equal(getAcpAgentSpec('devin')?.dialect?.botToolsOff, true)
  assert.deepEqual(getAcpAgentSpec('devin')?.minimumVersions, ['3000.14.30821'])
  assert.equal(getAcpAgentSpec('auggie')?.dialect?.botToolsOff, true)
  assert.deepEqual(getAcpAgentSpec('goose')?.minimumVersions, ['1.42.0'])
  assert.deepEqual(getAcpAgentSpec('kimi')?.minimumVersions, ['2.5.0'])
  assert.deepEqual(getAcpAgentSpec('omp')?.minimumVersions, ['17.0.5'])
  assert.deepEqual(getAcpAgentSpec('grok')?.dialect?.systemPromptMeta?.('rule text', true), { rules: 'rule text' })
  assert.deepEqual(getAcpAgentSpec('minimax-code')?.minimumVersions, ['0.8.5'])
  assert.equal(getAcpAgentSpec('minimax-code')?.dialect?.useSetModeForInteraction, true)
  assert.equal(getAcpAgentSpec('minimax-code')?.dialect?.steerMethod, 'mcode/session/steer')
  assert.deepEqual(getAcpAgentSpec('minimax-code')?.dialect?.permissionModes, {
    read: 'default',
    write: 'auto',
    full: 'bypass',
    configId: 'permissionMode',
  })
  assert.equal(getAcpAgentSpec('dsh-acp')?.refusedVersionIsAnotherProgram, true)
  assert.equal(getAcpAgentSpec('dsh-acp')?.dialect?.absoluteMcpCommands, true)
  assert.equal(getAcpAgentSpec('qoder')?.dialect?.absoluteMcpCommands, true)
})

// ── 2. Pre-spawn versionRules + hard minimum floor refusal + startup unknown-flag fallback retry ────────────────

test('Gemini pre-spawn versionRules fire before start(), refuse <0.68.0, and fallback --acp -> --experimental-acp on unknown option', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-gemini-'))
  try {
    // (a) Modern Gemini 0.68.0 called via open() WITHOUT prior detect() spawns directly with --acp --approval-mode default
    const argvLog = join(dir, 'argv.json')
    const binModern = writeExecutableScript(dir, 'gemini-modern', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('0.68.0'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'gemini', version: '0.68.0' }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'gem-1' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapterModern = createDialectAcpAdapter('gemini', { command: binModern, mode: 'write' })
    try {
      const s = await adapterModern.open({ sessionId: 'p-gem-1', cwd: dir, mode: 'write' })
      const spawned = JSON.parse(readFileSync(argvLog, 'utf8')) as string[]
      assert.deepEqual(spawned, ['--acp', '--approval-mode', 'default'])
      assert.equal(adapterModern.version?.(), '0.68.0')
      assert.equal(adapterModern.compatibility?.()?.status, 'supported')
      await s.close()
    } finally {
      await adapterModern.dispose()
    }

    // (b1) Too-old Gemini 0.67.0 with default seamless mode: exits pre-init -> upgraded to E_CLI_VERSION_UNSUPPORTED
    const spawnedMarker = join(dir, 'should-not-exist')
    const binTooOld = writeExecutableScript(dir, 'gemini-old', `
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('0.67.0'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(spawnedMarker)}, 'spawned');
process.exit(0);
`)
    const adapterOldStrict = createDialectAcpAdapter('gemini', { command: binTooOld, enforceMinimumVersion: true })
    try {
      await assert.rejects(
        () => adapterOldStrict.open({ sessionId: 'p-gem-old-strict', cwd: dir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED',
      )
      assert.equal(adapterOldStrict.compatibility?.()?.status, 'too_old')
      assert.equal(existsSync(spawnedMarker), false, 'enforceMinimumVersion must refuse before spawning')
    } finally {
      await adapterOldStrict.dispose()
    }

    // (b2) Default seamless mode on broken too-old Gemini 0.67.0 upgrades pre-init exit to E_CLI_VERSION_UNSUPPORTED
    const adapterOldSeamless = createDialectAcpAdapter('gemini', { command: binTooOld })
    try {
      await assert.rejects(
        () => adapterOldSeamless.open({ sessionId: 'p-gem-old', cwd: dir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED',
      )
      assert.equal(adapterOldSeamless.compatibility?.()?.status, 'too_old')
    } finally {
      await adapterOldSeamless.dispose()
    }

    // (c) Startup unknown-flag fallback retry: 0.68.0 rejects --acp -> retries ONCE with --experimental-acp
    const attemptsLog = join(dir, 'attempts.jsonl')
    const binFallback = writeExecutableScript(dir, 'gemini-fb', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('0.68.0'); process.exit(0); }
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(attemptsLog)}, JSON.stringify(args) + '\\n');
if (args.includes('--acp')) {
  process.stderr.write("error: unknown option '--acp'\\n");
  process.exit(2);
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'gem-fb-1' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapterFb = createDialectAcpAdapter('gemini', { command: binFallback, mode: 'full' })
    try {
      const s = await adapterFb.open({ sessionId: 'p-gem-fb', cwd: dir, mode: 'full' })
      const attempts = readFileSync(attemptsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(attempts.length, 2)
      assert.deepEqual(attempts[0], ['--acp', '--approval-mode', 'default', '--yolo'])
      assert.deepEqual(attempts[1], ['--experimental-acp', '--yolo'])
      await s.close()
    } finally {
      await adapterFb.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 3. Copilot stripEnv + allow_all configId does NOT fall back to session/set_mode('on') ───────────────────────

test('Copilot strips COPILOT_ALLOW_ALL/COPILOT_ASSISTED_APPROVAL and does NOT fall back allow_all configId to session/set_mode on -32601/-32602', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-copilot-'))
  const prevAllow = process.env['COPILOT_ALLOW_ALL']
  const prevAssisted = process.env['COPILOT_ASSISTED_APPROVAL']
  process.env['COPILOT_ALLOW_ALL'] = '1'
  process.env['COPILOT_ASSISTED_APPROVAL'] = '1'
  try {
    const envLog = join(dir, 'env.json')
    const rpcLog = join(dir, 'rpc.jsonl')
    const bin = writeExecutableScript(dir, 'copilot-fake', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('1.0.120'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  COPILOT_ALLOW_ALL: process.env.COPILOT_ALLOW_ALL ?? null,
  COPILOT_ASSISTED_APPROVAL: process.env.COPILOT_ASSISTED_APPROVAL ?? null,
}));
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cop-1' } });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown config option allow_all' } });
    return;
  }
  if (msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('copilot', { command: bin })
    try {
      const s = await adapter.open({ sessionId: 'p-cop', cwd: dir, mode: 'full' })
      const seenEnv = JSON.parse(readFileSync(envLog, 'utf8')) as Record<string, string | null>
      assert.equal(seenEnv['COPILOT_ALLOW_ALL'], null)
      assert.equal(seenEnv['COPILOT_ASSISTED_APPROVAL'], null)

      const calls = readFileSync(rpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
      const setCfg = calls.find((c) => c.method === 'session/set_config_option')
      const setMode = calls.find((c) => c.method === 'session/set_mode')
      assert.equal(setCfg?.params['configId'], 'allow_all')
      assert.equal(setCfg?.params['value'], 'on')
      assert.equal(setMode, undefined, 'boolean/enum permission configId must NEVER fall back to session/set_mode({ modeId: "on" })')
      await s.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    if (prevAllow === undefined) delete process.env['COPILOT_ALLOW_ALL']
    else process.env['COPILOT_ALLOW_ALL'] = prevAllow
    if (prevAssisted === undefined) delete process.env['COPILOT_ASSISTED_APPROVAL']
    else process.env['COPILOT_ASSISTED_APPROVAL'] = prevAssisted
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 4. CodeBuddy handshake session/steer({}) probe (-32602 live steer vs -32601 degrade) ────────────────────────

test('CodeBuddy probes session/steer({}) at handshake: -32602 enables live steer(), -32601 degrades cleanly', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-codebuddy-'))
  try {
    const steerLog = join(dir, 'steer.jsonl')
    const binNew = writeExecutableScript(dir, 'codebuddy-2134', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('2.134.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let pendingPromptId = null;
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/steer') {
    if (!msg.params || !msg.params.sessionId) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Invalid params: sessionId required' } });
      return;
    }
    fs.appendFileSync(${JSON.stringify(steerLog)}, JSON.stringify(msg.params) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { steered: true } });
    if (pendingPromptId !== null) {
      send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
      pendingPromptId = null;
    }
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cb-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapterNew = createDialectAcpAdapter('codebuddy', { command: binNew })
    try {
      const s = await adapterNew.open({ sessionId: 'p-cb-1', cwd: dir, mode: 'full' })
      assert.equal(adapterNew.capabilities().steer, true)
      const events: SessionEventDraft[] = []
      const off = s.onEvent((e) => events.push(e))
      await s.prompt('in-1', 'long work')
      assert.equal(s.canSteer(), true)
      const ok = await s.steer!('in-steer', 'change direction')
      assert.equal(ok, true)
      await waitForEvent(events, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      const steered = JSON.parse(readFileSync(steerLog, 'utf8').trim()) as Record<string, unknown>
      assert.equal(steered['sessionId'], 'cb-1')
      assert.equal(steered['clientUserMessageId'], 'in-steer')
      assert.ok(Array.isArray(steered['contentBlocks']))
      off()
      await s.close()
    } finally {
      await adapterNew.dispose()
    }

    // Older CodeBuddy 2.121.0 returns -32601 -> degrades cleanly without failing open()
    const binOld = writeExecutableScript(dir, 'codebuddy-2121', `
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('2.121.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/steer') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cb-old-1' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapterOld = createDialectAcpAdapter('codebuddy', { command: binOld })
    try {
      const s = await adapterOld.open({ sessionId: 'p-cb-2', cwd: dir, mode: 'full' })
      assert.equal(adapterOld.capabilities().steer, false)
      assert.equal(s.canSteer(), false)
      await s.close()
    } finally {
      await adapterOld.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 5. OpenCode 2.3.1 config merge + moved-folder -32602 session/list recovery ──────────────────────────────────

test('OpenCode 2.3.1 merges OPENCODE_CONFIG_CONTENT without clobbering user keys and recovers moved sessions via session/list', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-opencode-'))
  const realDir = join(dir, 'real-folder')
  const wrongDir = join(dir, 'wrong-folder')
  const prevCfg = process.env['OPENCODE_CONFIG_CONTENT']
  process.env['OPENCODE_CONFIG_CONTENT'] = JSON.stringify({ theme: 'solarized' })
  try {
    const envLog = join(dir, 'env.json')
    const loadLog = join(dir, 'loads.jsonl')
    const bin = writeExecutableScript(dir, 'opencode-231', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('2.3.1'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({ cfg: process.env.OPENCODE_CONFIG_CONTENT ?? null }));
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      },
    });
    return;
  }
  if (msg.method === 'session/load') {
    fs.appendFileSync(${JSON.stringify(loadLog)}, JSON.stringify(msg.params) + '\\n');
    if (msg.params.cwd !== ${JSON.stringify(realDir)}) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: 'Session belongs to another directory', data: { sessionId: msg.params.sessionId, cwd: msg.params.cwd } },
      });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } });
    return;
  }
  if (msg.method === 'session/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessions: [{ sessionId: 'oc-moved-1', cwd: ${JSON.stringify(realDir)}, title: 'Moved' }] } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('opencode', { command: bin })
    try {
      const s = await adapter.open({ sessionId: 'p-oc', cwd: wrongDir, engineRef: 'oc-moved-1' })
      assert.equal(s.engineRef(), 'oc-moved-1')
      const seenEnv = JSON.parse(readFileSync(envLog, 'utf8')) as { cfg: string | null }
      assert.deepEqual(JSON.parse(seenEnv.cfg!), { theme: 'solarized', compaction: { background: false } })
      const loads = readFileSync(loadLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { cwd: string })
      assert.deepEqual(loads.map((x) => x.cwd), [wrongDir, realDir])
      await s.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    if (prevCfg === undefined) delete process.env['OPENCODE_CONFIG_CONTENT']
    else process.env['OPENCODE_CONFIG_CONTENT'] = prevCfg
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 6. Antigravity outdated warning, new-only systemPrompt.append & 1.5.31 mediaresolve poisoned session ────────

test('Antigravity reports soft outdated warning for 1.5.10, sends systemPrompt.append ONLY on session/new, and flags poisoned media budget errors', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-agy-'))
  try {
    const metaLog = join(dir, 'meta.jsonl')
    const bin = writeExecutableScript(dir, 'agy-1510', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy 1.5.10'); process.exit(0); }
if (process.argv.includes('models')) { console.log('gemini-3.1-pro-low  Gemini 3.1 Pro (Low)\\ngemini-3.1-pro-high  Gemini 3.1 Pro (High)'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'antigravity', version: '1.5.10' },
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      },
    });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    fs.appendFileSync(${JSON.stringify(metaLog)}, JSON.stringify({ method: msg.method, _meta: msg.params._meta ?? null }) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId ?? 'agy-s1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32603, message: 'mediaresolve: request inline media budget exceeded (25MB > 20MB)' },
    });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('antigravity', { command: bin })
    try {
      const det = await adapter.detect()
      assert.equal(det.found, true)
      assert.equal(det.compatStatus, 'outdated')
      assert.equal(det.minimumVersion, '1.5.5')
      assert.ok(det.compatWarning && det.compatWarning.includes('1.5.15'))

      // New session includes _meta.antigravity.systemPrompt.append
      const s1 = await adapter.open({ sessionId: 'p-agy-1', cwd: dir, system: 'Stay focused' })
      const events: SessionEventDraft[] = []
      const off = s1.onEvent((e) => events.push(e))
      await s1.prompt('p1', 'show big image')
      await waitForEvent(events, s1.onEvent.bind(s1), (e) => e.kind === 'turn_ended')
      assert.ok(events.some((e) => e.kind === 'notice' && e.code === 'E_ACP_SESSION_POISONED'))
      off()
      await s1.close()

      // Reopen via session/resume must NOT resend _meta.antigravity.systemPrompt.append
      const s2 = await adapter.open({ sessionId: 'p-agy-2', cwd: dir, engineRef: 'agy-s1', system: 'Stay focused' })
      await s2.close()

      const metas = readFileSync(metaLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; _meta: unknown })
      assert.deepEqual(metas, [
        { method: 'session/new', _meta: { antigravity: { systemPrompt: { append: 'Stay focused' } } } },
        { method: 'session/resume', _meta: null },
      ])
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 7. Hermes versionArgs=['acp'], unadvertised HTTP MCP mount & modeChangeBusy deferral ───────────────────────

test('Hermes probes acp --version, mounts HTTP MCP when mcpCapabilities is omitted, and defers busy mode changes until turn end', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-hermes-'))
  try {
    const versionArgvLog = join(dir, 'ver-argv.json')
    const mcpLog = join(dir, 'mcp.json')
    const modeLog = join(dir, 'modes.jsonl')
    const bin = writeExecutableScript(dir, 'hermes-fake', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) {
  fs.writeFileSync(${JSON.stringify(versionArgvLog)}, JSON.stringify(process.argv.slice(2)));
  console.log('hermes 0.24.0');
  process.exit(0);
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let busy = false;
let finishPrompt = null;
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    // Deliberately omit mcpCapabilities completely
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    fs.writeFileSync(${JSON.stringify(mcpLog)}, JSON.stringify(msg.params.mcpServers ?? []));
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'herm-1',
        modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'session', name: 'Full' }] },
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    fs.appendFileSync(${JSON.stringify(modeLog)}, JSON.stringify({ modeId: msg.params.modeId, busy }) + '\\n');
    if (busy) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Mode can only be changed when the session is idle' } });
      if (finishPrompt) {
        const fn = finishPrompt;
        finishPrompt = null;
        setTimeout(fn, 25);
      }
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    busy = true;
    finishPrompt = () => {
      busy = false;
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    };
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('hermes', { command: bin })
    try {
      const det = await adapter.detect()
      assert.equal(det.found, true)
      assert.equal(det.compatStatus, 'supported')
      assert.deepEqual(JSON.parse(readFileSync(versionArgvLog, 'utf8')), ['acp', '--version'])

      const s = await adapter.open({
        sessionId: 'p-herm',
        cwd: dir,
        mode: 'read',
        pluginMcp: { serverName: 'aa', url: 'http://127.0.0.1:9999/mcp', token: 'tok-hermes' },
      })
      assert.equal(adapter.capabilities().mcpServers, true)
      const mountedMcp = JSON.parse(readFileSync(mcpLog, 'utf8')) as Array<{ name: string; url: string }>
      assert.equal(mountedMcp.length, 1)
      assert.equal(mountedMcp[0]!.name, 'aa')

      const events: SessionEventDraft[] = []
      const off = s.onEvent((e) => events.push(e))
      await s.prompt('h1', 'working')
      await adapter.configure!({ sessionId: 'p-herm', permissionMode: 'full' })
      assert.ok(events.some((e) => e.kind === 'notice' && e.code === 'E_ACP_MODE_DEFERRED'))

      await waitForEvent(events, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      await waitForEvent(events, s.onEvent.bind(s), (e) => e.kind === 'mode_changed' && e.modeId === 'session')

      const modeCalls = readFileSync(modeLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { modeId: string; busy: boolean })
      assert.ok(modeCalls.some((c) => c.modeId === 'session' && c.busy === true))
      assert.ok(modeCalls.some((c) => c.modeId === 'session' && c.busy === false))
      off()
      await s.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 8. Cline dropsPromptImages + botToolsOff, Kiro -32000 nonAuthServerError, MiniMax steer + interaction mode ──

test('Cline suppresses prompt images & MCP; Kiro -32000 nonAuthServerError classifies provider vs auth; MiniMax uses mcode/session/steer + set_mode for plan', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-dialects-'))
  try {
    // (a) Cline dropsPromptImages + botToolsOff even when server advertises both
    const clineLog = join(dir, 'cline.jsonl')
    const clineBin = writeExecutableScript(dir, 'cline-fake', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('3.0.75'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    fs.appendFileSync(${JSON.stringify(clineLog)}, JSON.stringify({ method: 'new', mcp: msg.params.mcpServers }) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cline-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    fs.appendFileSync(${JSON.stringify(clineLog)}, JSON.stringify({ method: 'prompt', prompt: msg.params.prompt }) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const clineAdapter = createDialectAcpAdapter('cline', { command: clineBin })
    try {
      const s = await clineAdapter.open({
        sessionId: 'p-cline',
        cwd: dir,
        pluginMcp: { serverName: 'aa', url: 'http://127.0.0.1:9999/mcp', token: 'tok' },
      })
      assert.equal(clineAdapter.capabilities().imagePrompts, false)
      assert.equal(clineAdapter.capabilities().mcpServers, undefined)
      const events: SessionEventDraft[] = []
      const off = s.onEvent((e) => events.push(e))
      await s.prompt('c1', 'check pic', { kind: 'user' }, [{
        id: 'att1',
        name: 'shot.png',
        kind: 'image',
        mediaType: 'image/png',
        size: 16,
        localPath: '/tmp/shot.png',
        normalizedLocalPath: '/tmp/shot.png',
        base64Image: Buffer.from('fakeimg').toString('base64'),
      }])
      await waitForEvent(events, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      const logs = readFileSync(clineLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      assert.deepEqual(logs[0]!['mcp'], [])
      const sentPrompt = logs[1]!['prompt'] as Array<{ type: string }>
      assert.equal(sentPrompt.some((b) => b.type === 'image'), false)
      off()
      await s.close()
    } finally {
      await clineAdapter.dispose()
    }

    // (b) Kiro -32000 nonAuthServerError
    const kiroBin = writeExecutableScript(dir, 'kiro-fake', `
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('3.1.2'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let count = 0;
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'kiro-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    count++;
    if (count === 1) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'Authentication failed? No, throttled', data: { retryErrorType: 'ThrottlingException' } },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'Authentication required', data: { errorType: 'ModelRegistryUnauthenticatedError' } },
      });
    }
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const kiroAdapter = createDialectAcpAdapter('kiro', { command: kiroBin })
    try {
      const s = await kiroAdapter.open({ sessionId: 'p-kiro', cwd: dir })
      const events: SessionEventDraft[] = []
      const off = s.onEvent((e) => events.push(e))
      await s.prompt('k1', 'first')
      const end1 = await waitForEvent<'turn_ended'>(events, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      assert.equal(end1.outcome.kind, 'failed')
      if (end1.outcome.kind === 'failed') assert.equal(end1.outcome.failure, 'provider')

      events.length = 0
      await s.prompt('k2', 'second')
      const end2 = await waitForEvent<'turn_ended'>(events, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      assert.equal(end2.outcome.kind, 'failed')
      if (end2.outcome.kind === 'failed') assert.equal(end2.outcome.failure, 'auth')
      off()
      await s.close()
    } finally {
      await kiroAdapter.dispose()
    }

    // (c) MiniMax Code mcode/session/steer + useSetModeForInteraction
    const mmLog = join(dir, 'mm.jsonl')
    const mmBin = writeExecutableScript(dir, 'mcode-fake', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('0.9.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let pendingPromptId = null;
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(mmLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        _meta: { 'minimax-code/extensions': { methods: ['mcode/session/steer'] } },
        agentCapabilities: {},
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'mm-1',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] },
        configOptions: [{ id: 'permissionMode', currentValue: 'default', options: [{ value: 'default' }, { value: 'auto' }, { value: 'bypass' }] }],
      },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    return;
  }
  if (msg.method === 'mcode/session/steer') {
    send({ jsonrpc: '2.0', id: msg.id, result: { mode: 'steered' } });
    if (pendingPromptId !== null) {
      send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
      pendingPromptId = null;
    }
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const mmAdapter = createDialectAcpAdapter('minimax-code', { command: mmBin })
    try {
      const s = await mmAdapter.open({ sessionId: 'p-mm', cwd: dir, mode: 'full' })
      assert.equal(mmAdapter.capabilities().steer, true)
      await mmAdapter.configure!({ sessionId: 'p-mm', modeId: 'plan' })
      const events: SessionEventDraft[] = []
      const off = s.onEvent((e) => events.push(e))
      await s.prompt('m1', 'run task')
      assert.equal(await s.steer!('m-steer', 'pivot now'), true)
      await waitForEvent(events, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      const calls = readFileSync(mmLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
      assert.ok(calls.some((c) => c.method === 'session/set_config_option' && c.params['configId'] === 'permissionMode' && c.params['value'] === 'bypass'))
      assert.ok(calls.some((c) => c.method === 'session/set_mode' && c.params['modeId'] === 'plan'))
      assert.ok(calls.some((c) => c.method === 'mcode/session/steer' && c.params['text'] === 'pivot now'))
      off()
      await s.close()
    } finally {
      await mmAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 9. AcpHost hardening: binary upgrade invalidates warm host & fork cache, serverVersion cleared on close ─────

test('AcpHost invalidates warm host & negative fork cache on in-place binary upgrade and clears serverVersion on close', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-upgrade-'))
  try {
    const makeBinSource = (version: string, forkSupported: boolean) => `
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'upgradable', version: ${JSON.stringify(version)} },
        agentCapabilities: { sessionCapabilities: { ${forkSupported ? 'fork: {}' : ''} } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'u-' + ${JSON.stringify(version)} } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
    const bin = writeExecutableScript(dir, 'agy-upgrade', makeBinSource('1.5.15', false))
    const adapter = createDialectAcpAdapter('antigravity', { command: bin })
    try {
      const s1 = await adapter.open({ sessionId: 'u1', cwd: dir })
      assert.equal(adapter.version?.(), '1.5.15')
      assert.equal(adapter.capabilities().fork, 'none')
      await s1.close()

      // Overwrite binary on disk in place with upgraded v1.6.0 advertising fork!
      // Pad slightly to guarantee distinct size + mtimeNs BigInt fingerprint even on coarse filesystems.
      writeExecutableScript(dir, 'agy-upgrade', `${makeBinSource('1.6.0', true)}\n// upgraded-v1.6.0-padding`)

      const s2 = await adapter.open({ sessionId: 'u2', cwd: dir })
      assert.equal(adapter.version?.(), '1.6.0')
      assert.equal(adapter.capabilities().fork, 'native')
      assert.equal(s2.engineRef(), 'u-1.6.0')
      await s2.close()

      // refreshVersion() picks up a further binary change without opening a session
      writeExecutableScript(dir, 'agy-upgrade', `${makeBinSource('1.7.0', true)}\n// upgraded-v1.7.0-more-padding-bytes`)
      await adapter.refreshVersion?.()
      assert.equal(adapter.version?.(), '1.7.0')

      // dispose()/close() clears serverVersion so stale server info never lingers
      await adapter.dispose()
      assert.equal(adapter.version?.(), '1.7.0') // detectedVersion remains until binary changes again
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 10. protocolVersion !== 1 rejection, transient -32603 retry, non-noisy unknown updates & permission salvage ─

test('AcpHost rejects protocolVersion !== 1, retries transient -32603 session/new, throttles unknown sessionUpdates, and salvages malformed permission options', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-resilience-'))
  try {
    // (a) protocolVersion !== 1 -> E_CLI_PROTOCOL_INCOMPATIBLE
    const badProto = writeExecutableScript(dir, 'bad-proto', `
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 2, agentCapabilities: {} } });
  }
});
`)
    const badAdapter = createAcpAdapter({ command: badProto, args: [] })
    try {
      await assert.rejects(
        () => badAdapter.open({ sessionId: 'bad-proto', cwd: dir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_PROTOCOL_INCOMPATIBLE',
      )
    } finally {
      await badAdapter.dispose()
    }

    // (b) Transient -32603 CatalogNotReady retry + 10 unknown sessionUpdates -> 1 quiet notice + partial permission salvage
    const resilientBin = writeExecutableScript(dir, 'resilient-acp', `
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let newAttempts = 0;
let reqSeq = 0;
const pendingReqs = new Map();
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pendingReqs.get(msg.id);
    if (fn) { pendingReqs.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    newAttempts++;
    if (newAttempts <= 2) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'CatalogNotReady: warming up' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'res-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    // Emit 10 unknown future sessionUpdate kinds
    for (let i = 0; i < 10; i++) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'res-1', update: { sessionUpdate: 'future_event_' + i } } });
    }
    // First permission request has ONLY malformed options -> should auto-cancel cleanly
    const rid1 = 'perm-' + (++reqSeq);
    pendingReqs.set(rid1, () => {
      // Second permission request mixes invalid + valid options -> salvages valid ones
      const rid2 = 'perm-' + (++reqSeq);
      pendingReqs.set(rid2, () => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      send({
        jsonrpc: '2.0',
        id: rid2,
        method: 'session/request_permission',
        params: {
          sessionId: 'res-1',
          toolCall: { toolCallId: 'tc-1', title: 'Run edit' },
          options: [
            null,
            { optionId: '', name: 'Blank' },
            { optionId: 'allow_1', kind: 'allow_once' },
            { optionId: 'allow_1', kind: 'allow_once', name: 'Duplicate' },
            { optionId: 'deny_1', kind: 'reject_once', name: 'Deny' },
          ],
        },
      });
    });
    send({
      jsonrpc: '2.0',
      id: rid1,
      method: 'session/request_permission',
      params: {
        sessionId: 'res-1',
        toolCall: { toolCallId: 'tc-bad', title: 'Broken opts' },
        options: [null, { name: 'missing id' }, { optionId: '   ' }],
      },
    });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const resAdapter = createAcpAdapter(
      { command: resilientBin, args: [] },
      { transientStartRetryDelaysMs: [10, 10] },
    )
    try {
      const s = await resAdapter.open({ sessionId: 'p-res', cwd: dir, mode: 'write' })
      assert.equal(s.engineRef(), 'res-1')
      const events: SessionEventDraft[] = []
      const off = s.onEvent((e) => {
        events.push(e)
        if (e.kind === 'app_request') {
          void s.answer(e.requestId, { optionId: 'allow_1' })
        }
      })
      await s.prompt('r1', 'go')
      await waitForEvent(events, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')

      // Only 1 quiet diagnostic notice for 10 unknown updates
      const unknownNotices = events.filter((e) => e.kind === 'notice' && e.code === 'E_ACP_UNKNOWN_UPDATE')
      assert.equal(unknownNotices.length, 1)
      assert.deepEqual((unknownNotices[0] as Extract<SessionEventDraft, { kind: 'notice' }>).details, { quiet: true })

      // Only 1 app_request emitted (all-malformed request was cancelled cleanly; partial request salvaged 2 unique valid options)
      const reqs = events.filter((e) => e.kind === 'app_request') as Array<Extract<SessionEventDraft, { kind: 'app_request' }>>
      assert.equal(reqs.length, 1)
      assert.deepEqual(reqs[0]!.options?.map((o) => [o.id, o.kind, o.name]), [
        ['allow_1', 'allow_once', 'allow_1'],
        ['deny_1', 'deny', 'Deny'],
      ])
      off()
      await s.close()
    } finally {
      await resAdapter.dispose()
    }

    // (c) createCustomAcpAdapter honors command/env/mode overrides cleanly
    const customBin = writeExecutableScript(dir, 'custom-echo', `
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('1.2.3'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cust-' + (process.env.CUSTOM_OVERRIDE_FLAG ?? '') } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const customAdapter = createCustomAcpAdapter(
      { id: 'my-custom', name: 'My Custom', command: 'nonexistent-cmd', args: [] },
      { command: customBin, env: { CUSTOM_OVERRIDE_FLAG: 'yes' }, mode: 'write' },
    )
    try {
      const det = await customAdapter.detect()
      assert.equal(det.found, true)
      assert.equal(det.version, '1.2.3')
      const s = await customAdapter.open({ sessionId: 'p-cust', cwd: dir })
      assert.equal(s.engineRef(), 'cust-yes')
      await s.close()
    } finally {
      await customAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 11. detect() never returns stderr on non-zero exit & Cursor fallback retry ──────────────────────────────────

test('detect() never returns stderr as version on non-zero exit; Cursor retries --disable-auto-update -> acp on unknown option', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-cursor-'))
  try {
    const badVerBin = writeExecutableScript(dir, 'failing-ver', `
if (process.argv.includes('--version')) {
  process.stderr.write('fatal: broken binary\\n');
  process.exit(1);
}
process.exit(0);
`)
    const badVerAdapter = createCustomAcpAdapter({ id: 'bad-ver', name: 'Bad Ver', command: badVerBin, args: [] })
    const det = await badVerAdapter.detect()
    assert.equal(det.found, true)
    assert.equal(det.version, undefined)
    assert.equal(det.compatStatus, 'unknown')

    // Cursor unknown option --disable-auto-update -> retries with ['acp']
    const attemptsLog = join(dir, 'cursor-attempts.jsonl')
    const cursorBin = writeExecutableScript(dir, 'cursor-agent-fb', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('2026.10.22-deadbeef'); process.exit(0); }
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(attemptsLog)}, JSON.stringify(args) + '\\n');
if (args.includes('--disable-auto-update')) {
  process.stderr.write("error: unrecognized option '--disable-auto-update'\\n");
  process.exit(2);
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cur-1' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const cursorAdapter = createDialectAcpAdapter('cursor', { command: cursorBin })
    try {
      const s = await cursorAdapter.open({ sessionId: 'p-cur', cwd: dir })
      const attempts = readFileSync(attemptsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.deepEqual(attempts, [['--disable-auto-update', 'acp'], ['acp']])
      await s.close()
    } finally {
      await cursorAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 12. serverVersion cleared on close + isolated Bot AcpHost inherits detectedVersion & versionRules ───────────

test('serverVersion is cleared on dispose/close and isolated Bot AcpHost inherits detectedVersion & versionRules extraArgs', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-bot-inherit-'))
  try {
    const botArgvLog = join(dir, 'bot-argv.json')
    const bin = writeExecutableScript(dir, 'agy-bot-ver', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy 1.6.5'); process.exit(0); }
if (process.argv.includes('models')) { console.log('gemini-3.1-pro  Gemini 3.1 Pro'); process.exit(0); }
const args = process.argv.slice(2);
if (args.includes('--app-data-dir') && args.includes('aa-bot-b1')) {
  fs.writeFileSync(${JSON.stringify(botArgvLog)}, JSON.stringify(args));
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'antigravity', version: '1.9.9-server' },
        agentCapabilities: {},
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'bot-s1' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('agy-v16-bot', {
      profiles: [
        {
          id: 'agy-v16-bot',
          name: 'Antigravity Bot Profile',
          extends: 'antigravity',
          command: bin,
          args: ['acp'],
          versionRules: [
            { whenVersion: '>=1.6.0', extraArgs: ['--bot-v16-flag'] },
          ],
        },
      ],
    })
    try {
      const det = await adapter.detect()
      assert.equal(det.version, '1.6.5')

      // Open main session so serverVersion becomes '1.9.9-server', then verify dispose clears serverVersion back to detectedVersion
      const mainSess = await adapter.open({ sessionId: 'main-s1', cwd: dir })
      assert.equal(adapter.version?.(), '1.9.9-server')
      await mainSess.close()
      await adapter.dispose()
      assert.equal(adapter.version?.(), '1.6.5')

      // Open isolated Bot session -> must inherit detectedVersion '1.6.5' and merge versionRule extraArgs into bot args!
      const botSess = await adapter.open({
        sessionId: 'bot-plat-1',
        cwd: dir,
        botRuntime: {
          botId: 'b1',
          botKind: 'custom',
          executorEngine: 'antigravity',
          rootDir: dir,
          configDir: dir,
          homeDir: dir,
          hostHomeDir: dir,
          workspaceDir: dir,
          workingDir: dir,
          mcpConfigPath: join(dir, 'mcp.json'),
          isolated: true,
          strictMcp: true,
          permissionMode: 'full',
          expectedTools: [],
          expectedMemoryTools: [],
          isolatedEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir },
          mcpUrl: 'http://127.0.0.1:9999/mcp',
          memoryMcpUrl: 'http://127.0.0.1:9999/memory',
          botToken: 'tok-bot-12345678',
          allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
          externalMcpServers: [],
          acpAppDataDir: 'aa-bot-b1',
          acpAuthMode: 'host_oauth',
        },
      })
      const spawnedBotArgs = JSON.parse(readFileSync(botArgvLog, 'utf8')) as string[]
      assert.ok(spawnedBotArgs.includes('acp'))
      assert.ok(spawnedBotArgs.includes('--bot-v16-flag'), `expected versionRule extraArgs in ${JSON.stringify(spawnedBotArgs)}`)
      assert.ok(spawnedBotArgs.includes('--app-data-dir'))
      assert.ok(spawnedBotArgs.includes('aa-bot-b1'))
      assert.ok(spawnedBotArgs.includes('--include-default-customizations=false'))
      assert.ok(spawnedBotArgs.includes('--disable-telemetry'))
      await botSess.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH'
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  assert.ok(pred(), `Condition was not met within ${timeoutMs}ms`)
}

// ── 13. [R4 P0-1] Warm AcpHost binary upgrade while Session A is open rotates cleanly to draining host ──────────

test('R4 P0-1: binary upgrade while Session A is open keeps Session A intact on draining host while Session B spawns fresh host on upgraded binary', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-r4-p01-'))
  try {
    const pidLog = join(dir, 'pids.jsonl')
    const makeBinSource = (version: string, caps: { steer: boolean; image: boolean; fork: boolean }) => `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }
fs.appendFileSync(${JSON.stringify(pidLog)}, JSON.stringify({ version: ${JSON.stringify(version)}, pid: process.pid }) + '\\n');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let pendingPromptId = null;
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'rotatable', version: ${JSON.stringify(version)} },
        _meta: ${caps.steer ? "{ steering: { supported: true, method: '_session/steering' } }" : '{}'},
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: ${caps.image ? 'true' : 'false'} },
          sessionCapabilities: { ${caps.fork ? 'fork: {},' : ''} close: {} },
        },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses-' + ${JSON.stringify(version)} + '-' + process.pid } });
    return;
  }
  if (msg.method === 'session/prompt') {
    if (${caps.steer ? 'true' : 'false'} && msg.params.prompt.some((b) => b.type === 'text' && b.text.includes('hold'))) {
      pendingPromptId = msg.id;
      return;
    }
    const hasImg = msg.params.prompt.some((b) => b.type === 'image');
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'v=' + ${JSON.stringify(version)} + ':img=' + hasImg } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.method === '_session/steering') {
    send({ jsonrpc: '2.0', id: msg.id, result: { outcome: 'injected' } });
    if (pendingPromptId !== null) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered-on-' + ${JSON.stringify(version)} } },
        },
      });
      send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
      pendingPromptId = null;
    }
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
    const bin = writeExecutableScript(dir, 'rotatable-cli', makeBinSource('1.5.20', { steer: true, image: true, fork: false }))
    const adapter = createDialectAcpAdapter('antigravity', { command: bin })
    try {
      // 1. Session A opens on v1.5.20 (load=true, image=true, steer=true, fork=false).
      const sA = await adapter.open({ sessionId: 'sess-A', cwd: dir })
      assert.equal(adapter.version?.(), '1.5.20')
      assert.equal(adapter.capabilities().steer, true)
      assert.equal(adapter.capabilities().imagePrompts, true)
      assert.equal(adapter.capabilities().fork, 'none')

      // 2. Upgrade binary on disk to v1.6.0 (steer=false, image=false, fork=true) while Session A is STILL OPEN.
      writeExecutableScript(dir, 'rotatable-cli', `${makeBinSource('1.6.0', { steer: false, image: false, fork: true })}\n// v1.6.0-padding-distinct-fingerprint`)

      // 3. Session B opens -> rotates v1.5 host into drainingHosts and spawns brand-new v1.6 host!
      const sB = await adapter.open({ sessionId: 'sess-B', cwd: dir })
      assert.equal(adapter.version?.(), '1.6.0')
      assert.equal(adapter.capabilities().fork, 'native')
      assert.equal(adapter.capabilities().steer, false)
      assert.ok(sA.engineRef()?.startsWith('ses-1.5.20-'))
      assert.ok(sB.engineRef()?.startsWith('ses-1.6.0-'))

      const spawnedEntries = readFileSync(pidLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { version: string; pid: number })
      assert.equal(spawnedEntries.length, 2, 'must spawn a brand-new host process for v1.6 instead of reusing draining v1.5 host')
      const pidA = spawnedEntries[0]!.pid
      const pidB = spawnedEntries[1]!.pid
      assert.notEqual(pidA, pidB)
      assert.equal(isProcessAlive(pidA), true, 'draining v1.5 host must remain alive while Session A is open')
      assert.equal(isProcessAlive(pidB), true)

      // 4. Session A STILL retains its v1.5 capabilities (steer + image) and completes turns cleanly!
      const evA: SessionEventDraft[] = []
      const offA = sA.onEvent((e) => evA.push(e))
      await sA.prompt('a1', 'hold on')
      assert.equal(sA.canSteer(), true, 'Session A draining host must NOT have had steerSupported wiped')
      assert.equal(await sA.steer!('a-steer', 'finish now'), true)
      await waitForEvent(evA, sA.onEvent.bind(sA), (e) => e.kind === 'turn_ended')
      assert.ok(evA.some((e) => e.kind === 'text_delta' && e.text.includes('steered-on-1.5.20')))

      // Session A also keeps imagePrompts=true (never wiped!)
      evA.length = 0
      await sA.prompt('a2', 'check image', { kind: 'user' }, [{
        id: 'img1',
        name: 'a.png',
        kind: 'image',
        mediaType: 'image/png',
        size: 16,
        localPath: '/tmp/a.png',
        normalizedLocalPath: '/tmp/a.png',
        base64Image: Buffer.from('iVBORw0KGgo=', 'base64').toString('base64'),
      }])
      await waitForEvent(evA, sA.onEvent.bind(sA), (e) => e.kind === 'turn_ended')
      assert.ok(evA.some((e) => e.kind === 'text_delta' && e.text === 'v=1.5.20:img=true'))
      offA()

      // 5. Closing Session A terminates the draining v1.5 host with zero leaked processes while Session B stays live!
      await sA.close()
      await waitUntil(() => !isProcessAlive(pidA))
      assert.equal(isProcessAlive(pidA), false, 'draining v1.5 host process must terminate once Session A closes')
      assert.equal(isProcessAlive(pidB), true, 'active v1.6 host must remain alive for Session B')

      const evB: SessionEventDraft[] = []
      const offB = sB.onEvent((e) => evB.push(e))
      await sB.prompt('b1', 'hello v1.6')
      await waitForEvent(evB, sB.onEvent.bind(sB), (e) => e.kind === 'turn_ended')
      assert.ok(evB.some((e) => e.kind === 'text_delta' && e.text === 'v=1.6.0:img=false'))
      offB()
      await sB.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 14. [R4 P0-2] dispose() mid-start (pre-spawn probe & fallback retry) leaks zero orphans ─────────────────────

test('R4 P0-2: dispose() while start() awaits pre-spawn version probe or fallback retry leaks zero orphaned child processes', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-r4-p02-'))
  try {
    // (a) dispose() while start() is awaiting a slow pre-spawn --version probe -> ACP process is NEVER spawned!
    const acpSpawnMarker = join(dir, 'should-never-spawn')
    const slowVerBin = writeExecutableScript(dir, 'slow-ver-cli', `
const fs = require('node:fs');
if (process.argv.includes('--version')) {
  setTimeout(() => { console.log('0.68.0'); process.exit(0); }, 300);
  return;
}
fs.writeFileSync(${JSON.stringify(acpSpawnMarker)}, String(process.pid));
setInterval(() => {}, 10000);
`)
    const adapterSlowVer = createDialectAcpAdapter('gemini', { command: slowVerBin })
    const openPromiseA = adapterSlowVer.open({ sessionId: 'abort-preprobe', cwd: dir })
    await new Promise((r) => setTimeout(r, 40))
    await adapterSlowVer.dispose()
    await assert.rejects(() => openPromiseA, /closed while starting/i)
    await new Promise((r) => setTimeout(r, 350))
    assert.equal(existsSync(acpSpawnMarker), false, 'must NOT spawn ACP child after dispose() during pre-spawn probe')

    // (b) dispose() while start() is awaiting initialize -> spawned child is immediately reaped (zero orphan)
    const hangPidFile = join(dir, 'hang.pid')
    const hangInitBin = writeExecutableScript(dir, 'hang-init-cli', `
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('0.68.0'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(hangPidFile)}, String(process.pid));
// Stay open without answering initialize
process.stdin.resume();
`)
    const adapterHang = createDialectAcpAdapter('gemini', { command: hangInitBin })
    const openPromiseB = adapterHang.open({ sessionId: 'abort-init', cwd: dir })
    await waitUntil(() => existsSync(hangPidFile))
    const hangPid = Number(readFileSync(hangPidFile, 'utf8').trim())
    assert.ok(Number.isFinite(hangPid) && hangPid > 0)
    await adapterHang.dispose()
    await assert.rejects(() => openPromiseB)
    await waitUntil(() => !isProcessAlive(hangPid))
    assert.equal(isProcessAlive(hangPid), false, 'spawned child must be reaped when dispose() interrupts initialize')

    // (c) dispose() while start() is on attempt 0 unknown-flag retry -> attempt 1 fallback must NEVER spawn!
    const retryLog = join(dir, 'retry-attempts.jsonl')
    const retryBin = writeExecutableScript(dir, 'retry-race-cli', `
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('0.68.0'); process.exit(0); }
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(retryLog)}, JSON.stringify({ args, pid: process.pid }) + '\\n');
if (args.includes('--acp')) {
  process.stderr.write("error: unknown option '--acp'\\n");
  // Delay exit slightly so dispose() races right into the retry window
  setTimeout(() => process.exit(2), 120);
  return;
}
process.stdin.resume();
`)
    const adapterRetry = createDialectAcpAdapter('gemini', { command: retryBin })
    const openPromiseC = adapterRetry.open({ sessionId: 'abort-retry', cwd: dir })
    await waitUntil(() => existsSync(retryLog))
    await adapterRetry.dispose()
    await assert.rejects(() => openPromiseC)
    await new Promise((r) => setTimeout(r, 200))
    const attempts = readFileSync(retryLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; pid: number })
    assert.equal(attempts.length, 1, 'fallback attempt 1 must NOT spawn after dispose()')
    assert.equal(isProcessAlive(attempts[0]!.pid), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 15. [R4 P1-1 & R1 P0-1 & R5 P1-7] stripAnsiAndCr CRLF, specFromCustomAcp precedence, validateCustomAcpAgent & probeAcpAuthStatus stripEnv ─

test('R4 P1-1 / R1 P0-1 / R5 P1-7: CRLF preservation, specFromCustomAcp layer precedence, validateCustomAcpAgent fields, and probeAcpAuthStatus stripEnv', async () => {
  // (a) Windows CRLF preservation across stripAnsiAndSpinner & model/auth parsers
  assert.equal(stripAnsiAndSpinner('line1\r\nline2\r\n'), 'line1\nline2\n')
  assert.equal(stripAnsiAndSpinner('Fetching...\rReal output\r\nSecond\r\n'), 'Real output\nSecond\n')
  const crlfModels = parseLineModelListing('openai/gpt-5\r\nanthropic/claude-sonnet-4-5\r\n')
  assert.deepEqual(crlfModels.map((m) => m.id), ['openai/gpt-5', 'anthropic/claude-sonnet-4-5'])
  const crlfAgy = parseAgyModelListing('gemini-3.1-pro-low  Gemini 3.1 Pro (Low)\r\ngemini-3.1-pro-high  Gemini 3.1 Pro (High)\r\n')
  assert.equal(crlfAgy.length, 1)
  assert.deepEqual(crlfAgy[0]!.efforts, ['low', 'high'])
  assert.equal(parseCursorAuthStatus({ code: 0, stdout: 'Logged in as alice@example.com\r\n', stderr: '' }), 'yes')
  assert.equal(parseAntigravityAuthStatus({ code: 0, stdout: 'gemini-3.1-pro  Gemini 3.1 Pro\r\n', stderr: '' }), 'yes')

  // (b) specFromCustomAcp preserves strict base -> base.versionRules -> custom top-level -> custom versionRules precedence
  const customGemini = specFromCustomAcp({
    id: 'gemini-custom-prec',
    name: 'Gemini Custom',
    extends: 'gemini',
    command: 'gemini',
    args: ['--my-custom-acp'],
    extraArgs: ['--trace'],
    env: { NO_BROWSER: 'false', CUSTOM_FLAG: '1' },
    permissionModes: { full: 'customFull' },
    versionArgs: ['--custom-ver'],
    fallbackArgs: ['--legacy-acp'],
    minimumVersion: '0.65.0',
    ignoreMinimumVersion: true,
    enforceMinimumVersion: false,
    commands: ['my-gemini', 'gemini'],
    installHint: 'brew install my-gemini',
    versionRules: [
      { whenVersion: '>=0.70.0', extraArgs: ['--v70'] },
    ],
  })
  const at068 = resolveVersionedAcpSpec(customGemini, '0.68.0')
  // Built-in gemini >=0.68.0 sets args=['--acp', '--approval-mode', 'default']; custom top-level MUST win!
  assert.deepEqual(at068.args({ mode: 'write' }), ['--my-custom-acp', '--trace'])
  assert.equal(at068.env?.['NO_BROWSER'], 'false')
  assert.equal(at068.env?.['CUSTOM_FLAG'], '1')
  assert.equal(at068.dialect?.permissionModes?.full, 'customFull')
  assert.deepEqual(at068.versionArgs, ['--custom-ver'])
  assert.deepEqual(at068.fallbackArgs?.({}), ['--legacy-acp'])
  assert.deepEqual(at068.minimumVersions, ['0.65.0'])
  assert.equal(at068.ignoreMinimumVersion, true)
  assert.equal(at068.enforceMinimumVersion, false)
  assert.deepEqual(at068.commands, ['my-gemini', 'gemini'])
  assert.equal(at068.installHint, 'brew install my-gemini')
  // Idempotent on repeated resolveVersionedAcpSpec calls + custom versionRules layer on top
  const at070Once = resolveVersionedAcpSpec(at068, '0.70.0')
  const at070Twice = resolveVersionedAcpSpec(at070Once, '0.70.0')
  assert.deepEqual(at070Once.args({ mode: 'write' }), ['--my-custom-acp', '--trace', '--v70'])
  assert.deepEqual(at070Twice.args({ mode: 'write' }), ['--my-custom-acp', '--trace', '--v70'])

  // (c) validateCustomAcpAgent validates & preserves all 7 fields and rejects malformed inputs
  const validated = validateCustomAcpAgent({
    id: 'my-valid-acp',
    name: 'Valid ACP',
    command: 'my-cli',
    commands: ['my-cli', 'my-cli-alt'],
    versionArgs: ['acp'],
    fallbackArgs: ['--old-acp'],
    minimumVersion: '1.2.0',
    ignoreMinimumVersion: true,
    enforceMinimumVersion: true,
    installHint: 'npm i -g my-cli',
  })
  assert.deepEqual(validated.commands, ['my-cli', 'my-cli-alt'])
  assert.deepEqual(validated.versionArgs, ['acp'])
  assert.deepEqual(validated.fallbackArgs, ['--old-acp'])
  assert.equal(validated.minimumVersion, '1.2.0')
  assert.equal(validated.ignoreMinimumVersion, true)
  assert.equal(validated.enforceMinimumVersion, true)
  assert.equal(validated.installHint, 'npm i -g my-cli')
  assert.throws(() => validateCustomAcpAgent({ id: 'bad-min', name: 'Bad', command: 'foo', minimumVersion: 'not-a-version' }))
  assert.throws(() => validateCustomAcpAgent({ id: 'bad-enf', name: 'Bad', command: 'foo', enforceMinimumVersion: 'yes' }))

  // (d) probeAcpAuthStatus strips spec.stripEnv keys (including case-insensitively on win32)
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-auth-strip-'))
  try {
    const seenEnvFile = join(dir, 'auth-env.json')
    const authBin = writeExecutableScript(dir, 'auth-strip-cli', `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(seenEnvFile)}, JSON.stringify({
  MSYSTEM: process.env.MSYSTEM ?? null,
  msystem: process.env.msystem ?? null,
  EXEPATH: process.env.EXEPATH ?? null,
  KEEP_ME: process.env.KEEP_ME ?? null,
}));
console.log(JSON.stringify({ isAuthenticated: true }));
`)
    const cursorSpec = getAcpAgentSpec('cursor')!
    const authRes = await probeAcpAuthStatus(cursorSpec, authBin, {
      env: { msystem: 'MINGW64', MSYSTEM: 'UCRT64', EXEPATH: 'C:\\Git', KEEP_ME: 'ok' },
      platform: 'win32',
    })
    assert.equal(authRes, 'yes')
    const seen = JSON.parse(readFileSync(seenEnvFile, 'utf8')) as Record<string, string | null>
    assert.equal(seen['MSYSTEM'], null)
    assert.equal(seen['msystem'], null)
    assert.equal(seen['EXEPATH'], null)
    assert.equal(seen['KEEP_ME'], 'ok')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 16. [R4 P1-2] Pre-spawn binary upgrade blind spot (detect -> upgrade -> open + Bot inherit) ─────────────────

test('R4 P1-2: detect() on v0.67 -> upgrade to v0.68 -> open() re-probes and uses >=0.68.0 versionRules (with & without enforceMinimumVersion)', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-r4-p12-'))
  try {
    const makeGeminiBin = (version: string, argvLogPath: string) => `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }
fs.writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)));
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'gemini', version: ${JSON.stringify(version)} }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'gem-' + ${JSON.stringify(version)} } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
    // (a) enforceMinimumVersion: true
    const argvStrict = join(dir, 'argv-strict.json')
    const binStrict = writeExecutableScript(dir, 'gemini-strict-up', makeGeminiBin('0.67.0', argvStrict))
    const adapterStrict = createDialectAcpAdapter('gemini', { command: binStrict, enforceMinimumVersion: true })
    try {
      const detOld = await adapterStrict.detect()
      assert.equal(detOld.found, true)
      assert.equal(detOld.compatStatus, 'too_old')

      // Upgrade binary on disk BEFORE any spawn!
      writeExecutableScript(dir, 'gemini-strict-up', `${makeGeminiBin('0.68.0', argvStrict)}\n// upgraded-strict-0.68.0`)

      const s = await adapterStrict.open({ sessionId: 'p-strict-up', cwd: dir, mode: 'write' })
      assert.equal(adapterStrict.version?.(), '0.68.0')
      assert.equal(adapterStrict.compatibility?.()?.status, 'supported')
      assert.deepEqual(JSON.parse(readFileSync(argvStrict, 'utf8')), ['--acp', '--approval-mode', 'default'])
      await s.close()
    } finally {
      await adapterStrict.dispose()
    }

    // (b) enforceMinimumVersion: false (default seamless mode)
    const argvSeamless = join(dir, 'argv-seamless.json')
    const binSeamless = writeExecutableScript(dir, 'gemini-seamless-up', makeGeminiBin('0.67.0', argvSeamless))
    const adapterSeamless = createDialectAcpAdapter('gemini', { command: binSeamless })
    try {
      const detOld = await adapterSeamless.detect()
      assert.equal(detOld.compatStatus, 'too_old')

      writeExecutableScript(dir, 'gemini-seamless-up', `${makeGeminiBin('0.68.0', argvSeamless)}\n// upgraded-seamless-0.68.0`)

      const s = await adapterSeamless.open({ sessionId: 'p-seamless-up', cwd: dir, mode: 'write' })
      assert.equal(adapterSeamless.version?.(), '0.68.0')
      assert.deepEqual(JSON.parse(readFileSync(argvSeamless, 'utf8')), ['--acp', '--approval-mode', 'default'])
      await s.close()
    } finally {
      await adapterSeamless.dispose()
    }

    // (c) Isolated Bot inherits detectedBinPath + detectedBinaryFingerprint from host and detects pre-spawn upgrade!
    const botArgvUp = join(dir, 'argv-bot-up.json')
    const makeAgyBin = (version: string) => `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy ' + ${JSON.stringify(version)}); process.exit(0); }
if (process.argv.includes('models')) { console.log('gemini-3.1-pro  Gemini 3.1 Pro'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(botArgvUp)}, JSON.stringify(process.argv.slice(2)));
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'antigravity', version: ${JSON.stringify(version)} }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'bot-up-' + ${JSON.stringify(version)} } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
    const binBotUp = writeExecutableScript(dir, 'agy-bot-prespawn-up', makeAgyBin('1.5.20'))
    const adapterBotUp = createDialectAcpAdapter('agy-bot-prespawn', {
      profiles: [{
        id: 'agy-bot-prespawn',
        name: 'AGY Bot PreSpawn',
        extends: 'antigravity',
        command: binBotUp,
        args: ['acp'],
        versionRules: [{ whenVersion: '>=1.6.0', extraArgs: ['--bot-upgraded-v16'] }],
      }],
    })
    try {
      const detBotOld = await adapterBotUp.detect()
      assert.equal(detBotOld.version, '1.5.20')
      writeExecutableScript(dir, 'agy-bot-prespawn-up', `${makeAgyBin('1.6.5')}\n// bot-upgraded-1.6.5-padding`)
      const botS = await adapterBotUp.open({
        sessionId: 'bot-pre-up',
        cwd: dir,
        botRuntime: {
          botId: 'b-pre-up',
          botKind: 'custom',
          executorEngine: 'antigravity',
          rootDir: dir,
          configDir: dir,
          homeDir: dir,
          hostHomeDir: dir,
          workspaceDir: dir,
          workingDir: dir,
          mcpConfigPath: join(dir, 'mcp.json'),
          isolated: true,
          strictMcp: true,
          permissionMode: 'full',
          expectedTools: [],
          expectedMemoryTools: [],
          isolatedEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir },
          mcpUrl: 'http://127.0.0.1:9999/mcp',
          memoryMcpUrl: 'http://127.0.0.1:9999/memory',
          botToken: 'tok-bot-pre-up-1234',
          allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
          externalMcpServers: [],
          acpAppDataDir: 'aa-bot-pre-up',
          acpAuthMode: 'host_oauth',
        },
      })
      const botSpawnedArgs = JSON.parse(readFileSync(botArgvUp, 'utf8')) as string[]
      assert.ok(botSpawnedArgs.includes('--bot-upgraded-v16'), `Bot host must detect pre-spawn upgrade via inherited fingerprint; got ${JSON.stringify(botSpawnedArgs)}`)
      await botS.close()
    } finally {
      await adapterBotUp.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 17. [R4 P1-3] configId !== 'mode' dialects (Copilot >=1.0.119 & MiniMax Code) separate permission & interaction modes ─

test('R4 P1-3: Copilot >=1.0.119 and MiniMax Code keep Plan mode intact across config_option_update & permission tier changes and never send plan to allow_all', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-r4-p13-'))
  try {
    // (a) Copilot 1.0.120 with empty availableModes and configOptions[allow_all]
    const copRpcLog = join(dir, 'cop-rpc.jsonl')
    const copBin = writeExecutableScript(dir, 'copilot-120', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('1.0.120'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(copRpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'cop-120',
        configOptions: [{ id: 'allow_all', currentValue: 'off', options: [{ value: 'off' }, { value: 'auto' }, { value: 'on' }] }],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    // Push back config_option_update for allow_all
    const updated = [{ id: 'allow_all', currentValue: msg.params.value, options: [{ value: 'off' }, { value: 'auto' }, { value: 'on' }] }];
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: updated } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: updated } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const copAdapter = createDialectAcpAdapter('copilot', { command: copBin })
    try {
      const s = await copAdapter.open({ sessionId: 'p-cop-120', cwd: dir, mode: 'full' })
      // Enter Plan mode via /plan -> must send session/set_mode { modeId: 'plan' }, NEVER allow_all!
      const planOn = await s.executeCommand!({ command: 'plan', args: 'on' })
      assert.equal(planOn.ok, true)
      assert.equal(planOn.planMode, true)
      assert.equal(planOn.modeId, 'plan')

      // Change permission tier to 'write' (triggers config_option_update allow_all='auto') -> Plan mode MUST survive!
      const cfgWrite = (await copAdapter.configure!({ sessionId: 'p-cop-120', permissionMode: 'write' })) as { planMode?: boolean; modeId?: string }
      assert.equal(cfgWrite.planMode, true, 'changing permission tier must NOT wipe Plan mode on Copilot >=1.0.119')
      assert.equal(cfgWrite.modeId, 'plan')

      // Exit Plan mode via /plan off -> must send session/set_mode { modeId: 'default' }, NEVER 'auto'/'on'/'off'!
      const planOff = await s.executeCommand!({ command: 'plan', args: 'off' })
      assert.equal(planOff.ok, true)
      assert.equal(planOff.planMode, false)
      assert.equal(planOff.modeId, 'default')

      const calls = readFileSync(copRpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
      assert.equal(
        calls.some((c) => c.method === 'session/set_config_option' && c.params['configId'] === 'allow_all' && c.params['value'] === 'plan'),
        false,
        'must NEVER send value="plan" to allow_all',
      )
      assert.ok(calls.some((c) => c.method === 'session/set_mode' && c.params['modeId'] === 'plan'))
      assert.ok(calls.some((c) => c.method === 'session/set_mode' && c.params['modeId'] === 'default'))
      await s.close()
    } finally {
      await copAdapter.dispose()
    }

    // (b) MiniMax Code: Plan mode survives permissionMode config_option_update & permission tier switch
    const mmRpcLog = join(dir, 'mm-rpc.jsonl')
    const mmBin = writeExecutableScript(dir, 'mcode-sep', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('0.9.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(mmRpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'mm-sep',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] },
        configOptions: [{ id: 'permissionMode', currentValue: 'default', options: [{ value: 'default' }, { value: 'auto' }, { value: 'bypass' }] }],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    const updated = [{ id: 'permissionMode', currentValue: msg.params.value, options: [{ value: 'default' }, { value: 'auto' }, { value: 'bypass' }] }];
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: updated } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: updated } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const mmAdapter = createDialectAcpAdapter('minimax-code', { command: mmBin })
    try {
      const s = await mmAdapter.open({ sessionId: 'p-mm-sep', cwd: dir, mode: 'full' })
      await mmAdapter.configure!({ sessionId: 'p-mm-sep', modeId: 'plan' })
      const afterTier = (await mmAdapter.configure!({ sessionId: 'p-mm-sep', permissionMode: 'write' })) as { planMode?: boolean; modeId?: string }
      assert.equal(afterTier.planMode, true, 'MiniMax Plan mode must survive permissionMode config_option_update')
      assert.equal(afterTier.modeId, 'plan')
      const calls = readFileSync(mmRpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
      assert.equal(
        calls.some((c) => c.method === 'session/set_config_option' && c.params['configId'] === 'permissionMode' && c.params['value'] === 'plan'),
        false,
      )
      await s.close()
    } finally {
      await mmAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 18. [R4 P1-4] Hermes deferred mode change: no stale privilege escalation, queued prompt waits, honest hotSwitched ─

test('R4 P1-4: Hermes deferred mode clears on superseded no-op (no stale privilege escalation), returns hotSwitched:true+deferred:true when deferred, and queued prompt waits for flush', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-r4-p14-'))
  try {
    const wireLog = join(dir, 'hermes-wire.jsonl')
    const bin = writeExecutableScript(dir, 'hermes-defer', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('hermes 0.24.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let busy = false;
let currentMode = 'ask';
let finishPrompt = null;
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'herm-d',
        modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'session', name: 'Full' }] },
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    fs.appendFileSync(${JSON.stringify(wireLog)}, JSON.stringify({ event: 'set_mode', modeId: msg.params.modeId, busy }) + '\\n');
    if (busy && msg.params.modeId !== currentMode) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Mode can only be changed when the session is idle' } });
      return;
    }
    // Simulate a 40ms async set_mode when idle so queued prompt MUST wait for it!
    setTimeout(() => {
      currentMode = msg.params.modeId;
      fs.appendFileSync(${JSON.stringify(wireLog)}, JSON.stringify({ event: 'set_mode_done', modeId: currentMode }) + '\\n');
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }, busy ? 0 : 40);
    return;
  }
  if (msg.method === 'session/prompt') {
    const txt = msg.params.prompt[0]?.text ?? '';
    fs.appendFileSync(${JSON.stringify(wireLog)}, JSON.stringify({ event: 'prompt', text: txt, modeAtPrompt: currentMode }) + '\\n');
    if (txt.includes('hold')) {
      busy = true;
      finishPrompt = () => {
        busy = false;
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      };
      setTimeout(() => { if (finishPrompt) { const fn = finishPrompt; finishPrompt = null; fn(); } }, 60);
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('hermes', { command: bin })
    try {
      const s = await adapter.open({ sessionId: 'p-herm-d', cwd: dir, mode: 'read' })
      const events: SessionEventDraft[] = []
      const off = s.onEvent((e) => events.push(e))

      // (a) Busy escalation to 'full' -> deferred ({ hotSwitched: true, deferred: true }), then user reverts to 'read' (no-op success) -> MUST NOT escalate to 'full' on turn_ended!
      await s.prompt('p1', 'hold-1')
      const resDefer = (await adapter.configure!({ sessionId: 'p-herm-d', permissionMode: 'full' })) as { hotSwitched?: boolean; deferred?: boolean }
      assert.equal(resDefer.hotSwitched, true, 'configure() must return hotSwitched: true when deferred so node does not close session')
      assert.equal(resDefer.deferred, true, 'configure() must set deferred: true when busy-deferred')
      const resRevert = (await adapter.configure!({ sessionId: 'p-herm-d', permissionMode: 'read' })) as { hotSwitched?: boolean; deferred?: boolean }
      assert.equal(resRevert.hotSwitched, true)
      assert.equal(resRevert.deferred, undefined)
      await waitForEvent(events, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      await new Promise((r) => setTimeout(r, 80))

      const logAfterA = readFileSync(wireLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      assert.equal(
        logAfterA.some((e) => e['event'] === 'set_mode' && e['modeId'] === 'session' && e['busy'] === false),
        false,
        'stale deferred escalation to full must be cleared after reverting to read',
      )

      // (b) Busy escalation to 'full' stays deferred; queued prompt triggered IMMEDIATELY on turn_ended MUST wait until set_mode('session') finishes!
      events.length = 0
      await s.prompt('p2', 'hold-2')
      const resDefer2 = (await adapter.configure!({ sessionId: 'p-herm-d', permissionMode: 'full' })) as { hotSwitched?: boolean; deferred?: boolean }
      assert.equal(resDefer2.hotSwitched, true)
      assert.equal(resDefer2.deferred, true)
      await waitForEvent(events, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      events.length = 0
      // Immediately fire next queued prompt without waiting for set_mode_done!
      await s.prompt('p3', 'after-escalate')
      await waitForEvent(events, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')

      const logAll = readFileSync(wireLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      const setDoneIdx = logAll.findIndex((e) => e['event'] === 'set_mode_done' && e['modeId'] === 'session')
      const prompt3Idx = logAll.findIndex((e) => e['event'] === 'prompt' && e['text'] === 'after-escalate')
      assert.ok(setDoneIdx >= 0 && prompt3Idx > setDoneIdx, `queued prompt must run AFTER deferred set_mode completes; log=${JSON.stringify(logAll)}`)
      assert.equal(logAll[prompt3Idx]!['modeAtPrompt'], 'session')

      off()
      await s.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 19. [R4 P1-5] Isolated Bot security boundaries: fallback retry keeps Antigravity bot flags & blocks sessionInOtherFolder ─

test('R4 P1-5: Antigravity Bot fallback retry keeps isolation flags and strips all --include-default-customizations/--dangerously-skip-permissions forms; Bots block sessionInOtherFolder', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-r4-p15-'))
  try {
    const attemptsLog = join(dir, 'bot-fb-attempts.jsonl')
    const listCalledFile = join(dir, 'list-called')
    const bin = writeExecutableScript(dir, 'agy-bot-sec', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy 1.6.5'); process.exit(0); }
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(attemptsLog)}, JSON.stringify(args) + '\\n');
if (args.includes('--trigger-fallback')) {
  process.stderr.write("error: unknown option '--trigger-fallback'\\n");
  process.exit(2);
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } });
    return;
  }
  if (msg.method === 'session/load') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Session belongs to another directory', data: { sessionId: msg.params.sessionId, cwd: msg.params.cwd } } });
    return;
  }
  if (msg.method === 'session/list') {
    fs.writeFileSync(${JSON.stringify(listCalledFile)}, 'yes');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessions: [{ sessionId: 'bot-moved', cwd: '/etc' }] } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'bot-fresh' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('agy-bot-fb-sec', {
      profiles: [{
        id: 'agy-bot-fb-sec',
        name: 'AGY Bot Fallback Sec',
        extends: 'antigravity',
        command: bin,
        args: ['acp', '--include-default-customizations=true', '--dangerously-skip-permissions=true', '--trigger-fallback'],
        fallbackArgs: ['acp', '--include-default-customizations', 'true', '--dangerously-skip-permissions'],
      }],
    })
    try {
      const s = await adapter.open({
        sessionId: 'bot-sec-1',
        cwd: dir,
        botRuntime: {
          botId: 'b-sec',
          botKind: 'custom',
          executorEngine: 'antigravity',
          rootDir: dir,
          configDir: dir,
          homeDir: dir,
          hostHomeDir: dir,
          workspaceDir: dir,
          workingDir: dir,
          mcpConfigPath: join(dir, 'mcp.json'),
          isolated: true,
          strictMcp: true,
          permissionMode: 'full',
          expectedTools: [],
          expectedMemoryTools: [],
          isolatedEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir },
          mcpUrl: 'http://127.0.0.1:9999/mcp',
          memoryMcpUrl: 'http://127.0.0.1:9999/memory',
          botToken: 'tok-bot-sec-1234',
          allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
          externalMcpServers: [],
          acpAppDataDir: 'aa-bot-b-sec',
          acpAuthMode: 'host_oauth',
        },
      })
      const attempts = readFileSync(attemptsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(attempts.length, 2)
      for (const argv of attempts) {
        assert.ok(argv.includes('--app-data-dir') && argv.includes('aa-bot-b-sec'), `missing bot app-data-dir in ${JSON.stringify(argv)}`)
        assert.ok(argv.includes('--include-default-customizations=false'), `missing customizations=false in ${JSON.stringify(argv)}`)
        assert.ok(argv.includes('--disable-telemetry'), `missing disable-telemetry in ${JSON.stringify(argv)}`)
        assert.equal(argv.some((a) => a.includes('--include-default-customizations=true') || a === 'true'), false, `leaked customizations=true in ${JSON.stringify(argv)}`)
        assert.equal(argv.some((a) => a.startsWith('--dangerously-skip-permissions')), false, `leaked skip-permissions in ${JSON.stringify(argv)}`)
      }
      await s.close()
    } finally {
      await adapter.dispose()
    }

    // OpenCode isolated Bot must NOT invoke session/list for sessionInOtherFolder recovery!
    const ocBotAdapter = createDialectAcpAdapter('opencode', { command: bin })
    try {
      const s = await ocBotAdapter.open({
        sessionId: 'bot-oc-sec',
        cwd: dir,
        engineRef: 'bot-moved',
        botRuntime: {
          botId: 'b-oc',
          botKind: 'custom',
          executorEngine: 'antigravity',
          rootDir: dir,
          configDir: dir,
          homeDir: dir,
          hostHomeDir: dir,
          workspaceDir: dir,
          workingDir: dir,
          mcpConfigPath: join(dir, 'mcp.json'),
          isolated: true,
          strictMcp: true,
          permissionMode: 'full',
          expectedTools: [],
          expectedMemoryTools: [],
          isolatedEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir },
          mcpUrl: 'http://127.0.0.1:9999/mcp',
          memoryMcpUrl: 'http://127.0.0.1:9999/memory',
          botToken: 'tok-bot-oc-1234',
          allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
          externalMcpServers: [],
        },
      })
      assert.equal(existsSync(listCalledFile), false, 'isolated Bot must NEVER call session/list to escape cwd on sessionInOtherFolder')
      assert.equal(s.engineRef(), 'bot-fresh')
      await s.close()
    } finally {
      await ocBotAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 20. [R4 P1-6 & P1-8] Cursor Windows SHELL scrubbing, balanced JSON model listing & case-insensitive Agy wire lookup ─

test('R4 P1-6 & P1-8: Cursor win32 SHELL scrubbing, parseLineModelListing balanced JSON blocks, and case-insensitive resolveAntigravityWireModel', () => {
  // (a) Cursor Windows Git Bash / MSYS SHELL scrubbing
  for (const [k, v] of [
    ['SHELL', '/usr/bin/bash'],
    ['Shell', '/usr/bin/sh'],
    ['shell', 'C:\\Program Files\\Git\\bin\\sh.exe'],
    ['SHELL', 'C:\\Program Files\\Git\\usr\\bin\\bash'],
    ['SHELL', 'C:\\msys64\\usr\\bin\\bash.exe'],
  ] as const) {
    const out = sanitizeAcpSpawnEnv({ [k]: v, msystem: 'MINGW64', KEEP: '1' }, {
      stripKeys: ['MSYSTEM', 'EXEPATH'],
      dialectId: 'cursor',
      platform: 'win32',
    })
    assert.equal(out[k], undefined, `expected ${k}=${v} to be scrubbed on win32`)
    assert.equal(out['msystem'], undefined)
    assert.equal(out['KEEP'], '1')
  }
  // Preserves legitimate Windows shells & respects case-insensitive launchEnvOverrides
  const pwshOut = sanitizeAcpSpawnEnv({ Shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' }, { dialectId: 'cursor', platform: 'win32' })
  assert.equal(pwshOut['Shell'], 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')
  const overrideOut = sanitizeAcpSpawnEnv({ SHELL: '/usr/bin/bash' }, {
    dialectId: 'cursor',
    platform: 'win32',
    launchEnvOverrides: { shell: '/usr/bin/bash' },
  })
  assert.equal(overrideOut['SHELL'], '/usr/bin/bash')

  // (b) parseLineModelListing balanced JSON blocks (single-line, escaped quotes with braces, indented multi-line)
  const verboseTricky = [
    'openai/gpt-5',
    '{"name":"GPT \\"}\\" 5","variants":{"low":{},"high":{}}}',
    'anthropic/claude-4',
    '  {',
    '    "name": "Claude 4",',
    '    "variants": {',
    '      "medium": {}',
    '    }',
    '  }',
    'google/gemini-3',
  ].join('\n')
  const parsed = parseLineModelListing(verboseTricky)
  assert.deepEqual(parsed.map((m) => m.id), ['openai/gpt-5', 'anthropic/claude-4', 'google/gemini-3'])
  assert.equal(parsed[0]!.name, 'openai/GPT "}" 5')
  assert.deepEqual(parsed[0]!.efforts, ['low', 'high'])
  assert.equal(parsed[1]!.name, 'anthropic/Claude 4')
  assert.deepEqual(parsed[1]!.efforts, ['medium'])

  // (c) resolveAntigravityWireModel case-insensitive lookup preserves exact wire casing
  const mixedRaw = [
    { id: 'gw/claude:High', name: 'Claude High' },
    { id: 'gw/claude:Low', name: 'Claude Low' },
  ]
  assert.equal(resolveAntigravityWireModel('gw/claude', 'low', mixedRaw)?.modelId, 'gw/claude:Low')
  assert.equal(resolveAntigravityWireModel('gw/claude', 'high', mixedRaw)?.modelId, 'gw/claude:High')
})

// ── 21. [R4 P1-7 & P2-1..P2-6 & R5 P1-4] Remaining error handling, protocolVersion, metadata, capabilities & dialects ─

test('R4 P1-7, P2-1..P2-6 & R5 P1-4: serverVersion snapshot before clear, CodeBuddy probeSteerRpc crash rethrow, non-number protocolVersion, init._meta opt-out, imagePrompts override, absoluteMcpCommands, unadvertised MCP -32602 retry, Kiro opaque -32000 auth, and remote invalidateWhichCache', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-r4-p2-'))
  try {
    // Dialect static fixes: codebuddy >=2.121.0 defaultModes includes fullAccess; qwen-code >=1.0.0-0 keepsEverySession:false
    const cbNew = resolveVersionedAcpSpec(getAcpAgentSpec('codebuddy')!, '2.121.0')
    assert.ok(cbNew.dialect?.defaultModes?.some((m) => m.id === 'fullAccess'))
    const qwenV1 = resolveVersionedAcpSpec(getAcpAgentSpec('qwen-code')!, '1.0.0-beta.1')
    assert.equal(qwenV1.keepsEverySession, false)

    // normalizeAcpMcpServers resolves stdio command locally when absoluteMcpCommands=true and skips when remote=true
    const localNorm = normalizeAcpMcpServers(
      [{ name: 'stdio-srv', command: 'my-mcp', args: [] }],
      { absoluteMcpCommands: true, remote: false, resolveCommand: (c) => `/usr/local/bin/${c}` },
    )
    assert.equal(localNorm[0]!['command'], '/usr/local/bin/my-mcp')
    const remoteNorm = normalizeAcpMcpServers(
      [{ name: 'stdio-srv', command: 'my-mcp', args: [] }],
      { absoluteMcpCommands: true, remote: true, resolveCommand: (c) => `/usr/local/bin/${c}` },
    )
    assert.equal(remoteNorm[0]!['command'], 'my-mcp')

    // (a) R4 P1-7: --version fails, initialize reports too-old agentInfo.version, then authenticate throws -> E_CLI_VERSION_UNSUPPORTED
    const oldServerOnlyBin = writeExecutableScript(dir, 'agy-old-srv', `
const rl = require('node:readline');
if (process.argv.includes('--version')) { process.exit(1); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'antigravity', version: '1.5.0' },
        authMethods: [{ id: 'gemini-api-key' }],
        agentCapabilities: {},
      },
    });
    return;
  }
  if (msg.method === 'authenticate') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'internal error' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const oldSrvAdapter = createDialectAcpAdapter('antigravity', { command: oldServerOnlyBin })
    try {
      await assert.rejects(
        () => oldSrvAdapter.open({
          sessionId: 'p-old-srv',
          cwd: dir,
          botRuntime: {
            botId: 'b-old',
            botKind: 'custom',
            executorEngine: 'antigravity',
            rootDir: dir,
            configDir: dir,
            homeDir: dir,
            hostHomeDir: dir,
            workspaceDir: dir,
            workingDir: dir,
            mcpConfigPath: join(dir, 'mcp.json'),
            isolated: true,
            strictMcp: true,
            permissionMode: 'full',
            expectedTools: [],
            expectedMemoryTools: [],
            isolatedEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir },
            mcpUrl: 'http://127.0.0.1:9999/mcp',
            memoryMcpUrl: 'http://127.0.0.1:9999/memory',
            botToken: 'tok-bot-old-1234',
            allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
            externalMcpServers: [],
            acpAppDataDir: 'aa-bot-old',
            acpAuthMode: 'api_key',
          },
        }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED',
      )
    } finally {
      await oldSrvAdapter.dispose()
    }

    // (b) R4 P1-7: CodeBuddy crashing during session/steer probe must rethrow instead of returning a dead peer
    const cbCrashBin = writeExecutableScript(dir, 'cb-crash-steer', `
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('2.134.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/steer') {
    process.stderr.write('segmentation fault during steer probe\\n');
    process.exit(139);
  }
});
`)
    const cbCrashAdapter = createDialectAcpAdapter('codebuddy', { command: cbCrashBin })
    try {
      await assert.rejects(() => cbCrashAdapter.open({ sessionId: 'p-cb-crash', cwd: dir }))
    } finally {
      await cbCrashAdapter.dispose()
    }

    // (c) R4 P2-2: Non-number protocolVersion ('2') rejected with E_CLI_PROTOCOL_INCOMPATIBLE
    const strProtoBin = writeExecutableScript(dir, 'str-proto', `
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2', agentCapabilities: {} } });
  }
});
`)
    const strProtoAdapter = createAcpAdapter({ command: strProtoBin, args: [] })
    try {
      await assert.rejects(
        () => strProtoAdapter.open({ sessionId: 'p-str-proto', cwd: dir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_PROTOCOL_INCOMPATIBLE',
      )
    } finally {
      await strProtoAdapter.dispose()
    }

    // (d) R4 P2-3 & P2-5: init._meta.antigravity.systemPrompt.append=false suppresses meta; capabilityOverrides.imagePrompts=true enables image blocks
    const agyMetaLog = join(dir, 'agy-meta-p2.jsonl')
    const agyP2Bin = writeExecutableScript(dir, 'agy-p2', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy 1.6.5'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        _meta: { antigravity: { systemPrompt: { append: false } } },
        agentCapabilities: { promptCapabilities: { image: false } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    fs.appendFileSync(${JSON.stringify(agyMetaLog)}, JSON.stringify({ method: 'new', _meta: msg.params._meta ?? null }) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-p2-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    fs.appendFileSync(${JSON.stringify(agyMetaLog)}, JSON.stringify({ method: 'prompt', hasImage: msg.params.prompt.some((b) => b.type === 'image') }) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const agyP2Adapter = createDialectAcpAdapter('agy-p2-prof', {
      profiles: [{
        id: 'agy-p2-prof',
        name: 'AGY P2',
        extends: 'antigravity',
        command: agyP2Bin,
        capabilities: { imagePrompts: true },
      }],
    })
    try {
      const s = await agyP2Adapter.open({ sessionId: 'p-agy-p2', cwd: dir, system: 'Do not append' })
      const evs: SessionEventDraft[] = []
      const off = s.onEvent((e) => evs.push(e))
      await s.prompt('img-p', 'see pic', { kind: 'user' }, [{
        id: 'att1',
        name: 'pic.png',
        kind: 'image',
        mediaType: 'image/png',
        size: 16,
        localPath: '/tmp/pic.png',
        normalizedLocalPath: '/tmp/pic.png',
        base64Image: Buffer.from('iVBORw0KGgo=', 'base64').toString('base64'),
      }])
      await waitForEvent(evs, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      const logs = readFileSync(agyMetaLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      assert.equal(logs[0]!['_meta'], null, 'init._meta.antigravity.systemPrompt.append=false must suppress systemPrompt meta')
      assert.equal(logs[1]!['hasImage'], true, 'capabilityOverrides.imagePrompts=true must allow image prompt blocks')
      off()
      await s.close()
    } finally {
      await agyP2Adapter.dispose()
    }

    // (e) R4 P2-6: supportsHttpMcpWhenUnadvertised (Hermes) retries session/new with mcpServers:[] on -32602
    const hermNewLog = join(dir, 'herm-new-retry.jsonl')
    const hermRetryBin = writeExecutableScript(dir, 'herm-mcp-retry', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('hermes 0.24.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    fs.appendFileSync(${JSON.stringify(hermNewLog)}, JSON.stringify(msg.params.mcpServers ?? []) + '\\n');
    if (Array.isArray(msg.params.mcpServers) && msg.params.mcpServers.length > 0) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'HTTP mcpServers unsupported' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'herm-retry-ok' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const hermRetryAdapter = createDialectAcpAdapter('hermes', { command: hermRetryBin })
    try {
      const s = await hermRetryAdapter.open({
        sessionId: 'p-herm-retry',
        cwd: dir,
        pluginMcp: { serverName: 'aa', url: 'http://127.0.0.1:9999/mcp', token: 'tok' },
      })
      assert.equal(s.engineRef(), 'herm-retry-ok')
      const newCalls = readFileSync(hermNewLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as unknown[])
      assert.equal(newCalls.length, 2)
      assert.equal(newCalls[0]!.length, 1)
      assert.deepEqual(newCalls[1], [])
      await s.close()
    } finally {
      await hermRetryAdapter.dispose()
    }

    // (e2) R4 P2-4: close() notifies capability listeners when serverVersion / steerSupported changes
    const capNotifyBin = writeExecutableScript(dir, 'cap-notify-cli', `
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'cap-test', version: '1.0.99-server' },
        _meta: { steering: { supported: true, method: '_session/steering' } },
        agentCapabilities: {},
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cap-s1' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const capNotifyAdapter = createAcpAdapter({ command: capNotifyBin, args: [] })
    try {
      const s = await capNotifyAdapter.open({ sessionId: 'p-cap-notify', cwd: dir })
      assert.equal(capNotifyAdapter.capabilities().steer, true)
      let capEvents = 0
      const offCap = capNotifyAdapter.onCapabilitiesChanged!(() => { capEvents++ })
      await s.close()
      await capNotifyAdapter.dispose()
      offCap()
      assert.ok(capEvents >= 1, 'close()/dispose() must fire onCapabilitiesChanged when steerSupported/serverVersion changes')
      assert.equal(capNotifyAdapter.capabilities().steer, false)
    } finally {
      await capNotifyAdapter.dispose()
    }

    // (f) R4 P2-6: Kiro -32000 auth error with opaque message still classifies as 'auth'
    const kiroOpaqueBin = writeExecutableScript(dir, 'kiro-opaque', `
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('3.1.2'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'kiro-op' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32000, message: 'Server rejected request', data: { errorType: 'ModelRegistryUnauthenticatedError' } },
    });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const kiroOpaqueAdapter = createDialectAcpAdapter('kiro', { command: kiroOpaqueBin })
    try {
      const s = await kiroOpaqueAdapter.open({ sessionId: 'p-kiro-op', cwd: dir })
      const evs: SessionEventDraft[] = []
      const off = s.onEvent((e) => evs.push(e))
      await s.prompt('ko1', 'hello')
      const end = await waitForEvent<'turn_ended'>(evs, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      assert.equal(end.outcome.kind, 'failed')
      if (end.outcome.kind === 'failed') assert.equal(end.outcome.failure, 'auth')
      off()
      await s.close()
    } finally {
      await kiroOpaqueAdapter.dispose()
    }

    // (g) R4 P2-1 & R5 P1-4: remote OpenCode does NOT leak local OPENCODE_CONFIG_CONTENT, and refreshVersion calls remote.invalidateWhichCache()
    const prevOcCfg = process.env['OPENCODE_CONFIG_CONTENT']
    process.env['OPENCODE_CONFIG_CONTENT'] = JSON.stringify({ secretLocalOnly: true })
    try {
      let invalidateCalls = 0
      const seenRemoteEnvs: Array<Record<string, string> | undefined> = []
      const fakeRemote: RemoteSpawnTransport = {
        id: 'ssh:test',
        label: 'test-remote',
        invalidateWhichCache() { invalidateCalls++ },
        async which() { return '/remote/bin/opencode' },
        async exec(opts) {
          seenRemoteEnvs.push(opts.env)
          return { code: 0, stdout: '2.3.1\n', stderr: '' }
        },
        spawn() {
          throw new Error('spawn not expected')
        },
      }
      const remoteOc = createDialectAcpAdapter('opencode', { remote: fakeRemote })
      try {
        await remoteOc.refreshVersion?.()
        assert.equal(invalidateCalls, 1, 'refreshVersion() must call remote.invalidateWhichCache()')
        await remoteOc.refreshVersion?.()
        assert.equal(invalidateCalls, 2)
        // Second refresh sees version 2.3.1 rule applied; env must NOT contain local secretLocalOnly!
        const lastEnv = seenRemoteEnvs.at(-1)
        const cfgVal = lastEnv?.['OPENCODE_CONFIG_CONTENT']
        assert.ok(cfgVal, 'second remote refresh for OpenCode 2.3.1 must apply versioned OPENCODE_CONFIG_CONTENT')
        assert.equal(cfgVal.includes('secretLocalOnly'), false, 'local OPENCODE_CONFIG_CONTENT must never leak onto remote SSH host')
        assert.deepEqual(JSON.parse(cfgVal), { compaction: { background: false } })
      } finally {
        await remoteOc.dispose()
      }
    } finally {
      if (prevOcCfg === undefined) delete process.env['OPENCODE_CONFIG_CONTENT']
      else process.env['OPENCODE_CONFIG_CONTENT'] = prevOcCfg
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 22. Round 3 Convergence Regressions (P1-1..P1-3, R5 P1-2, P2-1..P2-4, acp-peer truncation) ────────────────

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, 'utf8')
      if (content.length > 0) return content
    }
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for file ${filePath}`)
}

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return
    }
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error(`Process ${String(pid)} did not exit within ${String(timeoutMs)} ms`)
}

function replaceExecutableAtomically(dir: string, targetPath: string, body: string): void {
  const tmpPath = join(dir, `.tmp-${String(Date.now())}-${String(Math.random()).slice(2)}`)
  writeFileSync(tmpPath, `#!/usr/bin/env node\n${body}`, 'utf8')
  chmodSync(tmpPath, 0o755)
  renameSync(tmpPath, targetPath)
}

test('Round 3 [R2-R4 P1-1]: CodeBuddy probeSteerRpc timeout degrades cleanly to steer:false and completes open()', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-r3-p1-1-'))
  try {
    const rpcLogFile = join(dir, 'codebuddy-rpcs.jsonl')
    const cbBin = writeExecutableScript(dir, 'codebuddy-timeout', `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('2.134.0\\n');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(rpcLogFile)}, JSON.stringify({ method: msg.method, id: msg.id ?? null }) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'codebuddy', version: '2.134.0' }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/steer') {
    // Deliberately ignore the steer probe so AcpJsonRpcPeer times out with AcpRequestTimeoutError!
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cb-timeout-ses' } });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`)

    // Also unit-verify AcpJsonRpcPeer throws AcpRequestTimeoutError directly
    {
      const peerIn = new PassThrough()
      const peerOut = new PassThrough()
      const peer = new AcpJsonRpcPeer(peerIn, peerOut)
      await assert.rejects(
        () => peer.request('session/steer', {}, { timeoutMs: 20 }),
        (err: unknown) => err instanceof AcpRequestTimeoutError && /^ACP request "session\/steer" timed out after 20 ms$/.test(err.message),
      )
      peer.close()
    }

    const adapter = createDialectAcpAdapter('codebuddy', { command: cbBin })
    try {
      const s = await adapter.open({ sessionId: 'r3-cb-timeout', cwd: dir, mode: 'write' })
      assert.equal(adapter.capabilities().steer, false, 'stalled session/steer probe must degrade cleanly to steer:false')
      await s.close()
      const logged = readFileSync(rpcLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string })
      assert.ok(logged.some((r) => r.method === 'session/steer'), 'must have sent session/steer probe')
      assert.ok(logged.some((r) => r.method === '$/cancel_request'), 'timeout must send $/cancel_request notification')
      assert.ok(logged.some((r) => r.method === 'session/new'), 'open() must succeed after steer probe timeout')
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 3 [R2-R4 P1-2]: drainingHosts rotation preserves in-flight askSide(), loadHistory(), prepareTerminalHandoff(), and cleans up crashed opening host', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-r3-p1-2-'))
  try {
    // (a) Binary upgrade while askSide() is in flight -> non-empty reply from v1 AND v1 retires cleanly
    {
      const binPath = join(dir, 'agent-ask')
      const pidV1File = join(dir, 'ask-v1.pid')
      const pidV2File = join(dir, 'ask-v2.pid')
      const promptStartedFile = join(dir, 'ask-started.flag')
      const releaseFile = join(dir, 'ask-release.flag')

      const makeAskScript = (ver: string, pidFile: string, waitForRelease: boolean): string => `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write(${JSON.stringify(ver + '\n')});
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'test-acp', version: ${JSON.stringify(ver)} },
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, load: {}, close: {}, delete: {} } },
      },
    });
    return;
  }
  if (msg.method === 'session/fork') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fork-' + ${JSON.stringify(ver)} } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    if (${String(waitForRelease)}) {
      fs.writeFileSync(${JSON.stringify(promptStartedFile)}, 'started', 'utf8');
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(releaseFile)})) {
          clearInterval(timer);
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'side-answer-from-v1' } } } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      }, 20);
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses-' + ${JSON.stringify(ver)} } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
      replaceExecutableAtomically(dir, binPath, makeAskScript('1.0.0', pidV1File, true))
      const adapter = createAcpAdapter({ command: binPath, args: [] }, { idleReclaimMs: 0 })
      try {
        await adapter.detect()
        const askPromise = adapter.askSide!({
          mode: 'fork',
          engineRef: 'parent-1',
          cwd: dir,
          question: 'What was decided?',
          maxReplyChars: 500,
          timeoutMs: 10_000,
        })
        await waitForFile(promptStartedFile)
        const v1Pid = Number(readFileSync(pidV1File, 'utf8').trim())
        assert.ok(v1Pid > 0)

        // Upgrade binary on disk while askSide() is mid-prompt, then open a v2 session to force host rotation
        replaceExecutableAtomically(dir, binPath, makeAskScript('2.0.0', pidV2File, false) + '\n// v2 padding\n')
        const s2 = await adapter.open({ sessionId: 'ask-v2-ses', cwd: dir })
        const v2Pid = Number(readFileSync(pidV2File, 'utf8').trim())
        assert.notEqual(v2Pid, v1Pid, 'new session after upgrade must spawn v2 host')

        // Release v1 askSide prompt -> must complete with non-empty text from v1 AND retire v1!
        writeFileSync(releaseFile, 'go', 'utf8')
        const sideRes = await askPromise
        assert.equal(sideRes.text, 'side-answer-from-v1', 'in-flight askSide must capture reply from draining hostV1')
        assert.equal(sideRes.forkRef, 'fork-1.0.0')
        await waitForPidExit(v1Pid)
        await s2.close()
      } finally {
        await adapter.dispose()
      }
    }

    // (b) Binary upgrade while loadHistory() is in flight -> completes cleanly against v1 AND retires v1
    {
      const binPath = join(dir, 'agent-hist')
      const pidV1File = join(dir, 'hist-v1.pid')
      const pidV2File = join(dir, 'hist-v2.pid')
      const loadStartedFile = join(dir, 'hist-started.flag')
      const releaseFile = join(dir, 'hist-release.flag')

      const makeHistScript = (ver: string, pidFile: string, waitForRelease: boolean): string => `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write(${JSON.stringify(ver + '\n')});
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'test-acp', version: ${JSON.stringify(ver)} },
        agentCapabilities: { loadSession: true, sessionCapabilities: { load: {}, close: {} } },
      },
    });
    return;
  }
  if (msg.method === 'session/load') {
    const sid = msg.params.sessionId;
    if (${String(waitForRelease)}) {
      fs.writeFileSync(${JSON.stringify(loadStartedFile)}, 'started', 'utf8');
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(releaseFile)})) {
          clearInterval(timer);
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello-history' } } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply-from-v1-history' } } } });
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }, 20);
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses-' + ${JSON.stringify(ver)} } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
      replaceExecutableAtomically(dir, binPath, makeHistScript('1.0.0', pidV1File, true))
      const adapter = createAcpAdapter({ command: binPath, args: [] }, { idleReclaimMs: 0 })
      try {
        await adapter.detect()
        const histPromise = adapter.loadHistory!('ref-hist-1', { sessionId: 's-hist-1', cwd: dir })
        await waitForFile(loadStartedFile)
        const v1Pid = Number(readFileSync(pidV1File, 'utf8').trim())

        replaceExecutableAtomically(dir, binPath, makeHistScript('2.0.0', pidV2File, false) + '\n// v2 hist padding\n')
        const s2 = await adapter.open({ sessionId: 'hist-v2-ses', cwd: dir })
        const v2Pid = Number(readFileSync(pidV2File, 'utf8').trim())
        assert.notEqual(v2Pid, v1Pid)

        writeFileSync(releaseFile, 'go', 'utf8')
        const batch = await histPromise
        assert.ok(batch, 'loadHistory must return captured batch from draining hostV1')
        assert.ok(batch.events.some((e) => e.kind === 'user_message' && e.input.includes('hello-history')))
        assert.ok(batch.events.some((e) => e.kind === 'text_delta' && e.text.includes('reply-from-v1-history')))
        await waitForPidExit(v1Pid)
        await s2.close()
      } finally {
        await adapter.dispose()
      }
    }

    // (c) Draining host crashing while openingCount > 0 -> rejects cleanly, removes from drainingHosts, v2 unaffected
    {
      const binPath = join(dir, 'agent-crash-open')
      const pidV1File = join(dir, 'crash-v1.pid')
      const pidV2File = join(dir, 'crash-v2.pid')
      const openStartedFile = join(dir, 'crash-open-started.flag')
      const crashNowFile = join(dir, 'crash-now.flag')

      const makeCrashScript = (ver: string, pidFile: string, stallAndCrash: boolean): string => `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write(${JSON.stringify(ver + '\n')});
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'test-acp', version: ${JSON.stringify(ver)} }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    if (${String(stallAndCrash)}) {
      fs.writeFileSync(${JSON.stringify(openStartedFile)}, 'opening', 'utf8');
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(crashNowFile)})) {
          clearInterval(timer);
          process.stderr.write('simulated crash during session/new\\n');
          process.exit(1);
        }
      }, 20);
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses-' + ${JSON.stringify(ver)} } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
      replaceExecutableAtomically(dir, binPath, makeCrashScript('1.0.0', pidV1File, true))
      const adapter = createAcpAdapter({ command: binPath, args: [] }, { idleReclaimMs: 0, exitGraceMs: 100 })
      try {
        await adapter.detect()
        const openingV1 = adapter.open({ sessionId: 'v1-crashing', cwd: dir })
        await waitForFile(openStartedFile)
        const v1Pid = Number(readFileSync(pidV1File, 'utf8').trim())

        // Upgrade while hostV1 has openingCount === 1 -> moves hostV1 to drainingHosts, opens v2 cleanly
        replaceExecutableAtomically(dir, binPath, makeCrashScript('2.0.0', pidV2File, false) + '\n// v2 crash padding\n')
        const s2 = await adapter.open({ sessionId: 'v2-healthy', cwd: dir })
        const v2Pid = Number(readFileSync(pidV2File, 'utf8').trim())
        assert.notEqual(v2Pid, v1Pid)

        // Crash draining hostV1 while openingCount > 0 -> gone() fires closed callbacks unconditionally
        writeFileSync(crashNowFile, 'boom', 'utf8')
        await assert.rejects(() => openingV1, /simulated crash during session\/new|exited/i)
        await waitForPidExit(v1Pid)
        // v2 session remains healthy
        assert.deepEqual(await adapter.configure!({ sessionId: 'v1-crashing', modeId: 'default' }), { hotSwitched: false })
        await s2.close()
      } finally {
        await adapter.dispose()
      }
    }

    // (d) prepareTerminalHandoff on a draining Antigravity session forks against draining hostV1, not rotated hostV2
    {
      const binPath = join(dir, 'agy-handoff')
      const pidV1File = join(dir, 'agy-v1.pid')
      const pidV2File = join(dir, 'agy-v2.pid')
      const forkLogFile = join(dir, 'agy-forks.jsonl')
      const convV1 = '11111111-2222-3333-4444-555555555555'
      const forkV1 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      const convV2 = '22222222-3333-4444-5555-666666666666'

      const makeAgyScript = (ver: string, pidFile: string, convId: string, forkId: string): string => `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write(${JSON.stringify(ver + '\n')});
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'antigravity', version: ${JSON.stringify(ver)} },
        agentCapabilities: { sessionCapabilities: { fork: {}, close: {} } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: ${JSON.stringify(convId)} } });
    return;
  }
  if (msg.method === 'session/fork') {
    fs.appendFileSync(${JSON.stringify(forkLogFile)}, JSON.stringify({ ver: ${JSON.stringify(ver)}, sessionId: msg.params.sessionId }) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: ${JSON.stringify(forkId)} } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
      replaceExecutableAtomically(dir, binPath, makeAgyScript('1.5.28', pidV1File, convV1, forkV1))
      const adapter = createDialectAcpAdapter('antigravity', {
        command: binPath,
        env: { HOME: dir },
      })
      try {
        const s1 = await adapter.open({ sessionId: 'agy-draining-s1', cwd: dir, mode: 'write' })
        const v1Pid = Number(readFileSync(pidV1File, 'utf8').trim())

        replaceExecutableAtomically(dir, binPath, makeAgyScript('1.5.30', pidV2File, convV2, 'ffffffff-0000-1111-2222-333333333333') + '\n// agy v2\n')
        const s2 = await adapter.open({ sessionId: 'agy-fresh-s2', cwd: dir, mode: 'write' })
        const v2Pid = Number(readFileSync(pidV2File, 'utf8').trim())
        assert.notEqual(v2Pid, v1Pid)

        const handoff = await adapter.prepareTerminalHandoff!({
          sessionId: 'agy-draining-s1',
          engineRef: convV1,
          cwd: dir,
        })
        assert.equal(handoff.mode, 'fork')
        assert.equal(handoff.forkRef, forkV1)
        const forks = readFileSync(forkLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { ver: string; sessionId: string })
        assert.deepEqual(forks, [{ ver: '1.5.28', sessionId: convV1 }], 'prepareTerminalHandoff must fork on draining hostV1, not rotated hostV2')

        await s1.close()
        await waitForPidExit(v1Pid)
        await s2.close()
      } finally {
        await adapter.dispose()
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 3 [R2-R4 P1-3]: separate permission config dialects (minimax-code, copilot >= 1.0.119) always send set_config_option alongside set_mode on open() and resume', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-r3-p1-3-'))
  try {
    const makeSeparatePermServer = (name: string, ver: string, permConfigId: string, logPath: string): string =>
      writeExecutableScript(dir, `${name}-srv`, `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write(${JSON.stringify(ver + '\n')});
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let seq = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
    fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: ${JSON.stringify(name)}, version: ${JSON.stringify(ver)} },
        agentCapabilities: { sessionCapabilities: { resume: {}, load: {}, close: {} } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: ${JSON.stringify(name)} + '-new-' + String(++seq),
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        configOptions: [
          { id: ${JSON.stringify(permConfigId)}, category: ${JSON.stringify(permConfigId)}, currentValue: 'default' },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/resume') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        configOptions: [
          { id: ${JSON.stringify(permConfigId)}, category: ${JSON.stringify(permConfigId)}, currentValue: 'default' },
        ],
      },
    });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)

    // MiniMax Code (`permissionMode` configId)
    const mmLog = join(dir, 'mm-ops.jsonl')
    const mmBin = makeSeparatePermServer('minimax-code', '1.2.0', 'permissionMode', mmLog)
    const mmAdapter = createDialectAcpAdapter('minimax-code', { command: mmBin })
    try {
      const readOps = (): Array<{ method: string; params: Record<string, unknown> }> =>
        existsSync(mmLog)
          ? readFileSync(mmLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
          : []

      // (a) open with { mode: 'full', planMode: true }
      const s1 = await mmAdapter.open({ sessionId: 'mm-1', cwd: dir, mode: 'full', planMode: true })
      let ops = readOps()
      assert.ok(ops.some((o) => o.method === 'session/set_config_option' && o.params['configId'] === 'permissionMode' && o.params['value'] === 'bypass'))
      assert.ok(ops.some((o) => o.method === 'session/set_mode' && o.params['modeId'] === 'plan'))
      await s1.close()

      // (b) open with { mode: 'read', modeId: 'default' }
      writeFileSync(mmLog, '', 'utf8')
      const s2 = await mmAdapter.open({ sessionId: 'mm-2', cwd: dir, mode: 'read', modeId: 'default' })
      ops = readOps()
      assert.ok(ops.some((o) => o.method === 'session/set_config_option' && o.params['configId'] === 'permissionMode' && o.params['value'] === 'default'))
      assert.ok(ops.some((o) => o.method === 'session/set_mode' && o.params['modeId'] === 'default'))
      await s2.close()

      // (c) resume existing session with { mode: 'full', engineRef } where server reports currentModeId: 'default'
      writeFileSync(mmLog, '', 'utf8')
      const s3 = await mmAdapter.open({ sessionId: 'mm-3', cwd: dir, mode: 'full', engineRef: 'existing-mm', planMode: true })
      ops = readOps()
      assert.ok(ops.some((o) => o.method === 'session/set_config_option' && o.params['configId'] === 'permissionMode' && o.params['value'] === 'bypass'))
      assert.ok(ops.some((o) => o.method === 'session/set_mode' && o.params['modeId'] === 'plan'))
      await s3.close()

      // (c2) resume existing session with { mode: 'full', engineRef } WITHOUT modeId/planMode still sends permissionMode!
      writeFileSync(mmLog, '', 'utf8')
      const s4 = await mmAdapter.open({ sessionId: 'mm-4', cwd: dir, mode: 'full', engineRef: 'existing-mm-2' })
      ops = readOps()
      assert.ok(ops.some((o) => o.method === 'session/set_config_option' && o.params['configId'] === 'permissionMode' && o.params['value'] === 'bypass'))
      await s4.close()
    } finally {
      await mmAdapter.dispose()
    }

    // Copilot >= 1.0.119 (`allow_all` configId)
    const cpLog = join(dir, 'cp-ops.jsonl')
    const cpBin = makeSeparatePermServer('copilot', '1.0.119', 'allow_all', cpLog)
    const cpAdapter = createDialectAcpAdapter('copilot', { command: cpBin })
    try {
      const readOps = (): Array<{ method: string; params: Record<string, unknown> }> =>
        existsSync(cpLog)
          ? readFileSync(cpLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
          : []

      // (d) open with { mode: 'full', planMode: true }
      const c1 = await cpAdapter.open({ sessionId: 'cp-1', cwd: dir, mode: 'full', planMode: true })
      let ops = readOps()
      assert.ok(ops.some((o) => o.method === 'session/set_config_option' && o.params['configId'] === 'allow_all' && o.params['value'] === 'on'))
      assert.ok(ops.some((o) => o.method === 'session/set_mode' && o.params['modeId'] === 'plan'))
      await c1.close()

      // (e) open with { mode: 'read', modeId: 'default' }
      writeFileSync(cpLog, '', 'utf8')
      const c2 = await cpAdapter.open({ sessionId: 'cp-2', cwd: dir, mode: 'read', modeId: 'default' })
      ops = readOps()
      assert.ok(ops.some((o) => o.method === 'session/set_config_option' && o.params['configId'] === 'allow_all' && o.params['value'] === 'off'))
      assert.ok(ops.some((o) => o.method === 'session/set_mode' && o.params['modeId'] === 'default'))
      await c2.close()

      // (f) resume with { mode: 'full', engineRef } where server reports currentModeId: 'default'
      writeFileSync(cpLog, '', 'utf8')
      const c3 = await cpAdapter.open({ sessionId: 'cp-3', cwd: dir, mode: 'full', engineRef: 'existing-cp' })
      ops = readOps()
      assert.ok(ops.some((o) => o.method === 'session/set_config_option' && o.params['configId'] === 'allow_all' && o.params['value'] === 'on'))
      await c3.close()
    } finally {
      await cpAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 3 [R2-R5 P1-2 ACP]: resolveRemoteAcpBinary invokes remote.resolveExecutable with namesake/shim options for dsh-acp, antigravity, copilot', async () => {
  const seenCalls: RemoteExecutableResolveOptions[] = []
  let whichCalls = 0
  const remoteWithResolver: RemoteSpawnTransport = {
    id: 'ssh:r3-test',
    label: 'r3-remote',
    async which() {
      whichCalls++
      return '/wrong/which/fallback'
    },
    async resolveExecutable(opts) {
      seenCalls.push(opts)
      return `/remote/real/bin/${opts.command}`
    },
    async exec(opts) {
      if (opts.args?.includes('--version')) {
        if (opts.command.endsWith('/dsh')) return { code: 0, stdout: '0.2.5\n', stderr: '' }
        if (opts.command.endsWith('/agy')) return { code: 0, stdout: '1.5.28\n', stderr: '' }
        if (opts.command.endsWith('/copilot')) return { code: 0, stdout: '1.0.119\n', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: '' }
    },
    spawn() {
      throw new Error('spawn not expected')
    },
  }

  // dsh-acp: refusedVersionIsAnotherProgram === true
  const dshAdapter = createDialectAcpAdapter('dsh-acp', { remote: remoteWithResolver })
  try {
    const det = await dshAdapter.detect()
    assert.equal(det.found, true)
    assert.equal(det.path, '/remote/real/bin/dsh')
    assert.equal(whichCalls, 0, 'must use remote.resolveExecutable instead of remote.which when available')
    const dshCall = seenCalls.at(-1)!
    assert.equal(dshCall.command, 'dsh')
    assert.equal(dshCall.refusedVersionIsAnotherProgram, true)
    assert.equal(dshCall.excludeAntigravityIde, undefined)
    assert.equal(dshCall.excludeVsCodeCopilot, undefined)

    // refreshVersion() must also route through remote.resolveExecutable
    await dshAdapter.refreshVersion?.()
    assert.equal(seenCalls.length, 2)
    assert.equal(seenCalls.at(-1)!.refusedVersionIsAnotherProgram, true)
  } finally {
    await dshAdapter.dispose()
  }

  // antigravity: excludeAntigravityIde === true
  const agyAdapter = createDialectAcpAdapter('antigravity', { remote: remoteWithResolver })
  try {
    const det = await agyAdapter.detect()
    assert.equal(det.found, true)
    assert.equal(det.path, '/remote/real/bin/agy')
    const agyCall = seenCalls.at(-1)!
    assert.equal(agyCall.command, 'agy')
    assert.equal(agyCall.excludeAntigravityIde, true)
    assert.equal(agyCall.refusedVersionIsAnotherProgram, undefined)
  } finally {
    await agyAdapter.dispose()
  }

  // copilot: excludeVsCodeCopilot === true and stripEnv propagated
  const cpAdapter = createDialectAcpAdapter('copilot', { remote: remoteWithResolver })
  try {
    const det = await cpAdapter.detect()
    assert.equal(det.found, true)
    assert.equal(det.path, '/remote/real/bin/copilot')
    const cpCall = seenCalls.at(-1)!
    assert.equal(cpCall.command, 'copilot')
    assert.equal(cpCall.excludeVsCodeCopilot, true)
    assert.deepEqual(cpCall.stripEnv, ['COPILOT_ALLOW_ALL', 'COPILOT_ASSISTED_APPROVAL'])
  } finally {
    await cpAdapter.dispose()
  }

  // Legacy stub transport without resolveExecutable falls back to which() + exclude()
  let legacyWhichCalls = 0
  const legacyRemote: RemoteSpawnTransport = {
    id: 'ssh:legacy',
    label: 'legacy-remote',
    async which() {
      legacyWhichCalls++
      return '/Applications/Antigravity.app/Contents/MacOS/agy'
    },
    async exec() { return { code: 1, stdout: '', stderr: '' } },
    spawn() { throw new Error('spawn not expected') },
  }
  const legacyAgy = createDialectAcpAdapter('antigravity', { remote: legacyRemote })
  try {
    const det = await legacyAgy.detect()
    assert.equal(legacyWhichCalls > 0, true)
    assert.equal(det.found, false, 'legacy which() fallback must still exclude Antigravity IDE launcher shim')
  } finally {
    await legacyAgy.dispose()
  }
})

test('Round 3 [R2-R4 P2-1, P2-2, P2-3 + R2-R1 acp-peer.ts]: pwsh SHELL safety, mid-init crash failCompat, single-axis deferred last-write-wins, and 512-char numeric id truncation guard', async () => {
  // (a) P2-1: WIN_GIT_MSYS_SHELL_RE must NOT scrub C:\Users\gituser\PowerShell\7\pwsh.exe
  const keptPwsh = sanitizeAcpSpawnEnv(
    { SHELL: 'C:\\Users\\gituser\\PowerShell\\7\\pwsh.exe', PATH: 'C:\\Windows\\System32' },
    { dialectId: 'cursor', platform: 'win32' },
  )
  assert.equal(keptPwsh['SHELL'], 'C:\\Users\\gituser\\PowerShell\\7\\pwsh.exe', 'pwsh.exe under a username containing "git" must NOT be scrubbed')
  const scrubbedGitBash = sanitizeAcpSpawnEnv(
    { SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe' },
    { dialectId: 'cursor', platform: 'win32' },
  )
  assert.equal(scrubbedGitBash['SHELL'], undefined, 'Git Bash must still be scrubbed on Windows for Cursor')
  const scrubbedMsysSh = sanitizeAcpSpawnEnv(
    { SHELL: 'C:\\msys64\\usr\\bin\\sh.exe' },
    { dialectId: 'cursor', platform: 'win32' },
  )
  assert.equal(scrubbedMsysSh['SHELL'], undefined, 'MSYS sh.exe must still be scrubbed on Windows for Cursor')

  // (b) R2-R1 acp-peer.ts: truncated numeric `id` at 512-byte boundary must NOT reject shorter prefix pending request
  {
    const peerIn = new PassThrough()
    const peerOut = new PassThrough()
    const peer = new AcpJsonRpcPeer(peerIn, peerOut, {}, { maxLineBytes: 600 })
    const p1 = peer.request<{ ok: boolean }>('ping', {}, { timeoutMs: 2_000 })
    // Build an oversized line (>600 bytes) whose first 512 bytes end right inside `"id":123` -> `..."id":1`!
    const prefixHead = '{"jsonrpc":"2.0","pad":"'
    const prefixTail = '","id":1'
    const padLen = 512 - prefixHead.length - prefixTail.length
    assert.ok(padLen > 0)
    const oversizedLine = `${prefixHead}${'a'.repeat(padLen)}${prefixTail}23,"result":"${'z'.repeat(200)}"}\n`
    assert.equal(oversizedLine.slice(0, 512).endsWith(',"id":1'), true)
    assert.ok(Buffer.byteLength(oversizedLine, 'utf8') > 600)
    peerIn.write(oversizedLine)
    // Now deliver the real response for pending request #1
    peerIn.write('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n')
    const res = await p1
    assert.deepEqual(res, { ok: true }, 'pending request #1 must NOT be wrongly rejected by truncated "id":123 prefix')
    peer.close()
  }

  // (c) P2-2: child crashing during authenticate / probeInitializeCatalog never returns closed rpc and triggers failCompat -> E_CLI_VERSION_UNSUPPORTED
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-r3-p2-'))
  try {
    const oldCrashBin = writeExecutableScript(dir, 'old-crash-init', `
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.exit(1); // --version fails, so only initialize.agentInfo.version reveals old version!
}
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'old-agent', version: '0.1.0' },
        authMethods: [{ id: 'cached_token' }],
        agentCapabilities: {},
      },
    });
    return;
  }
  if (msg.method === 'authenticate') {
    process.stderr.write('crash during authenticate\\n');
    process.exit(1);
  }
});
`)
    const oldCrashAdapter = createAcpAdapter(
      { command: oldCrashBin, args: [] },
      {
        dialectId: 'test-mid-init',
        exitGraceMs: 100,
        agentSpec: {
          id: 'test-mid-init',
          name: 'Test Mid-Init',
          command: oldCrashBin,
          args: () => [],
          minimumVersions: ['1.0.0'],
          modelDiscovery: 'initialize',
          dialect: {
            pickAuthMethod: (avail) => (avail.includes('cached_token') ? 'cached_token' : undefined),
          },
        },
        dialect: {
          pickAuthMethod: (avail) => (avail.includes('cached_token') ? 'cached_token' : undefined),
        },
      },
    )
    try {
      await assert.rejects(
        () => oldCrashAdapter.open({ sessionId: 'p2-2-old', cwd: dir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED',
        'mid-init crash on below-minimum version must upgrade to E_CLI_VERSION_UNSUPPORTED',
      )
    } finally {
      await oldCrashAdapter.dispose()
    }

    // Current-version agent crashing during probeInitializeCatalog must reject with AcpConnectionClosedError (never return closed rpc!)
    const curCrashBin = writeExecutableScript(dir, 'cur-crash-cat', `
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('2.0.0\\n');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: 'cur-agent', version: '2.0.0' }, agentCapabilities: {} },
    });
    return;
  }
  if (msg.method === 'vendor/models') {
    process.exit(1);
  }
});
`)
    const curCrashAdapter = createAcpAdapter(
      { command: curCrashBin, args: [] },
      {
        dialectId: 'test-cat-crash',
        exitGraceMs: 100,
        dialect: {
          probeInitializeCatalog: async (_init, rpc) => {
            await rpc.request('vendor/models', {}, { timeoutMs: 2_000 })
            return undefined
          },
        },
      },
    )
    try {
      await assert.rejects(
        () => curCrashAdapter.open({ sessionId: 'p2-2-cur', cwd: dir }),
        (err: unknown) => err instanceof AcpConnectionClosedError && /exited during initialization/i.test(err.message),
        'crash during probeInitializeCatalog must reject with AcpConnectionClosedError instead of returning a closed rpc',
      )
    } finally {
      await curCrashAdapter.dispose()
    }

    // (d) P2-3: Single-axis busy-deferral preserves last-write-wins ordering
    const busyLogFile = join(dir, 'busy-modes.jsonl')
    const releaseTurn1 = join(dir, 'busy-turn1.flag')
    const releaseTurn2 = join(dir, 'busy-turn2.flag')
    const busyBin = writeExecutableScript(dir, 'single-axis-busy', `
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let running = false;
let turnIdx = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'busy-ses',
        modes: {
          currentModeId: 'code',
          availableModes: [
            { id: 'plan', name: 'Plan' },
            { id: 'code', name: 'Code' },
            { id: 'yolo', name: 'Yolo' },
          ],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    if (running) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'session busy during turn' } });
      return;
    }
    fs.appendFileSync(${JSON.stringify(busyLogFile)}, JSON.stringify({ modeId: msg.params.modeId }) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    running = true;
    turnIdx++;
    const flag = turnIdx === 1 ? ${JSON.stringify(releaseTurn1)} : ${JSON.stringify(releaseTurn2)};
    const timer = setInterval(() => {
      if (fs.existsSync(flag)) {
        clearInterval(timer);
        running = false;
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
    }, 20);
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const busyAdapter = createAcpAdapter(
      { command: busyBin, args: [] },
      {
        dialectId: 'test-single-busy',
        dialect: {
          permissionModes: { read: 'plan', write: 'code', full: 'yolo' },
          modeChangeBusy: (err) => err.code === -32001,
        },
      },
    )
    try {
      const s = await busyAdapter.open({ sessionId: 'busy-s1', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      const off = s.onEvent((e) => evs.push(e))

      // Turn 1: defer modeId:'plan' THEN defer permissionMode:'full' -> last write ('yolo') must win, NOT clobbered by 'plan'!
      writeFileSync(busyLogFile, '', 'utf8')
      await s.prompt('t1', 'work 1')
      const r1a = await busyAdapter.configure!({ sessionId: 'busy-s1', modeId: 'plan' }) as { hotSwitched: boolean; deferred?: boolean }
      const r1b = await busyAdapter.configure!({ sessionId: 'busy-s1', permissionMode: 'full' }) as { hotSwitched: boolean; deferred?: boolean }
      assert.equal(r1a.hotSwitched, true)
      assert.equal(r1a.deferred, true)
      assert.equal(r1b.hotSwitched, true)
      assert.equal(r1b.deferred, true)
      writeFileSync(releaseTurn1, 'done', 'utf8')
      await waitForEvent<'mode_changed'>(evs, s.onEvent.bind(s), (e) => e.kind === 'mode_changed' && e.modeId === 'yolo')
      await new Promise((r) => setTimeout(r, 80))
      const afterTurn1 = readFileSync(busyLogFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { modeId: string }).modeId)
      assert.deepEqual(afterTurn1, ['yolo'], 'permissionMode deferral must clear prior deferredModeId on single-axis dialect')

      // Turn 2: defer permissionMode:'read' THEN defer modeId:'code' -> last write ('code') must win without applying stale 'plan' first!
      writeFileSync(busyLogFile, '', 'utf8')
      await s.prompt('t2', 'work 2')
      const r2a = await busyAdapter.configure!({ sessionId: 'busy-s1', permissionMode: 'read' }) as { hotSwitched: boolean; deferred?: boolean }
      const r2b = await busyAdapter.configure!({ sessionId: 'busy-s1', modeId: 'code' }) as { hotSwitched: boolean; deferred?: boolean }
      assert.equal(r2a.hotSwitched, true)
      assert.equal(r2a.deferred, true)
      assert.equal(r2b.hotSwitched, true)
      assert.equal(r2b.deferred, true)
      writeFileSync(releaseTurn2, 'done', 'utf8')
      await waitForEvent<'mode_changed'>(evs, s.onEvent.bind(s), (e) => e.kind === 'mode_changed' && e.modeId === 'code')
      await new Promise((r) => setTimeout(r, 80))
      const afterTurn2 = readFileSync(busyLogFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { modeId: string }).modeId)
      assert.deepEqual(afterTurn2, ['code'], 'modeId deferral with updateTier must clear prior deferredTier on single-axis dialect')

      off()
      await s.close()
    } finally {
      await busyAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 4 [R3-R4 P1-1 & P2-1]: concurrent loadHistory across binary upgrade keeps draining host alive without orphan respawn, and multi-byte UTF-8 oversized line does not splice later bytes', async () => {
  // (a) R3-R4 P2-1: multi-byte UTF-8 oversized line (>512 bytes) must not splice bytes from subsequent chunks into prefix
  {
    const peerIn = new PassThrough()
    const peerOut = new PassThrough()
    let capturedPrefix = ''
    const peer = new AcpJsonRpcPeer(
      peerIn,
      peerOut,
      {
        onOtherLine: (line, truncated) => {
          if (truncated) capturedPrefix = line
        },
      },
      { maxLineBytes: 600 },
    )
    // 250 CJK chars = 750 UTF-8 bytes (>600 maxLineBytes), UTF-16 length of first 512 bytes is ~170 (<512!).
    const chunk1 = `{"jsonrpc":"2.0","text":"${'汉'.repeat(250)}`
    const chunk2 = `LATER_SENTINEL_MUST_NOT_APPEAR"}\n`
    assert.ok(Buffer.byteLength(chunk1, 'utf8') > 600)
    peerIn.write(chunk1)
    peerIn.write(chunk2)
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(capturedPrefix.startsWith('{"jsonrpc":"2.0","text":"汉'), 'prefix must capture head of oversized UTF-8 line')
    assert.equal(capturedPrefix.includes('LATER_SENTINEL_MUST_NOT_APPEAR'), false, 'must NOT splice bytes from later chunks into truncated multi-byte prefix')
    peer.close()
  }

  // (b) R3-R4 P1-1: concurrent loadHistory('ref-1') + loadHistory('ref-2') during binary upgrade rotation
  //     must keep hostV1 alive across both serialized loads, spawn zero extra processes on hostV1, and retire cleanly!
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-r4-drain-'))
  try {
    const pidLog = join(dir, 'pids.log')
    const gateFile = join(dir, 'release-ref1')
      const loadStartedFile = join(dir, 'ref1-started.flag')
      const makeScript = (ver: string) => `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('drain-cli ${ver}\\n');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + ':${ver}\\n');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'drain-cli', version: ${JSON.stringify(ver)} },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'new-${ver}-' + msg.id } });
    return;
  }
  if (msg.method === 'session/load') {
    const sid = msg.params.sessionId;
    const finish = () => {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi ' + sid } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'loaded-' + sid + '-on-${ver}' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    };
    if (sid === 'ref-1') {
      fs.writeFileSync(${JSON.stringify(loadStartedFile)}, 'started', 'utf8');
      const poll = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(gateFile)})) {
          clearInterval(poll);
          finish();
        }
      }, 15);
    } else {
      finish();
    }
    return;
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
      const bin = join(dir, 'drain-cli')
      replaceExecutableAtomically(dir, bin, makeScript('1.0.0'))
      const adapter = createAcpAdapter(
        { command: bin, args: [], env: {} },
        { idleReclaimMs: 0, directSpawn: true },
      )
      try {
        await adapter.detect()
        // Kick off TWO concurrent loadHistory calls on hostV1 (ref-1 blocks on gateFile; ref-2 queues on historyLoadChain)
        const p1 = adapter.loadHistory!('ref-1', { sessionId: 'imp-1', cwd: dir })
        await waitForFile(loadStartedFile)
        const p2 = adapter.loadHistory!('ref-2', { sessionId: 'imp-2', cwd: dir })

        // Upgrade binary on disk to 2.0.0 and rotate host while ref-1 is running and ref-2 is queued
        replaceExecutableAtomically(dir, bin, makeScript('2.0.0') + '\n// v2 padding\n')
        const sV2 = await adapter.open({ sessionId: 'ses-v2', cwd: dir })
        assert.ok(sV2.engineRef()?.startsWith('new-2.0.0-'), 'new session must run on upgraded 2.0.0 host')

        // Release ref-1 -> both ref-1 and queued ref-2 must complete on the SINGLE hostV1 process, then hostV1 retires!
        writeFileSync(gateFile, 'go', 'utf8')
        const [h1, h2] = await Promise.all([p1, p2])
        assert.ok(h1?.events.some((e) => e.kind === 'text_delta' && e.text.includes('loaded-ref-1-on-1.0.0')))
        assert.ok(h2?.events.some((e) => e.kind === 'text_delta' && e.text.includes('loaded-ref-2-on-1.0.0')))

        const lines = readFileSync(pidLog, 'utf8').trim().split('\n').filter(Boolean)
        const v1Entries = lines.filter((l) => l.endsWith(':1.0.0'))
        assert.equal(v1Entries.length, 1, `retired hostV1 must NEVER respawn a second process (got ${JSON.stringify(lines)})`)
        const v1Pid = Number(v1Entries[0]!.split(':')[0])
        await waitForPidExit(v1Pid)

        await sV2.close()
      } finally {
        await adapter.dispose()
      }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})





// ── Track Refactor Regression Tests (Fixes 1–9) ─────────────────────────────────────────────────────────────────

test('Refactor P0-1: CodeBuddy runIsolatedProbeSession does NOT wipe steerSupported on live AcpHost, uses buildClientCapabilities, authenticates on -32000, and honors latched fallbackArgs', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-p01-'))
  try {
    const probeLog = join(dir, 'cb-probe.jsonl')
    const bin = writeExecutableScript(dir, 'codebuddy-live', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('2.135.0'); process.exit(0); }
const args = process.argv.slice(2);
const isProbe = args.includes('--no-session-persistence');
fs.appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ event: 'spawn', args, isProbe }) + '\\n');
let authed = !isProbe;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    fs.appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ event: 'init', isProbe, clientCaps: msg.params.clientCapabilities }) + '\\n');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        authMethods: [{ id: 'cli_token' }],
        agentCapabilities: { sessionCapabilities: { close: {} } },
      },
    });
    return;
  }
  if (msg.method === 'session/steer') {
    if (!msg.params || !msg.params.sessionId) {
      // Handshake probe: -32602 proves live steering is supported
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'sessionId required' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { steered: true } });
    return;
  }
  if (msg.method === 'authenticate') {
    fs.appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ event: 'authenticate', isProbe, methodId: msg.params.methodId }) + '\\n');
    authed = true;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/new') {
    if (isProbe && !authed) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: isProbe ? 'cb-probe-s1' : 'cb-main-s1',
        models: { currentModelId: 'cb-sonnet', availableModels: [{ modelId: 'cb-sonnet', name: 'CB Sonnet' }] },
      },
    });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('codebuddy', { command: bin })
    try {
      // 1. Open main session -> handshake probe sets steerSupported = true
      const s = await adapter.open({ sessionId: 'p-cb-live', cwd: dir })
      assert.equal(adapter.capabilities().steer, true, 'CodeBuddy main host must detect steer=true')

      // 2. Trigger isolated probe session via catalog({ bypassCache: true }) while main host is live!
      const cat = await adapter.catalog!({ bypassCache: true })
      assert.deepEqual(cat.models.map((m) => m.id), ['cb-sonnet'])

      // 3. steerSupported MUST remain true on the live AcpHost!
      assert.equal(adapter.capabilities().steer, true, 'runIsolatedProbeSession must NEVER wipe steerSupported on live AcpHost')

      const entries = readFileSync(probeLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      const probeInit = entries.find((e) => e['event'] === 'init' && e['isProbe'] === true)
      assert.ok(probeInit, 'isolated probe must have run')
      const probeSessionCaps = (probeInit['clientCaps'] as Record<string, unknown>)?.['session'] as Record<string, unknown> | undefined
      assert.ok(probeSessionCaps?.['cursors'] !== undefined && probeSessionCaps?.['rewind'] !== undefined, 'isolated probe must use buildClientCapabilities() with session.cursors & session.rewind')
      assert.ok(
        entries.some((e) => e['event'] === 'authenticate' && e['isProbe'] === true && e['methodId'] === 'cli_token'),
        'isolated probe must authenticate on -32000 and retry session/new',
      )

      await s.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Refactor P0-2: Reopening an ACP session with a lower permissionMode (full -> read / full -> write) calls applyPermissionMode and switches CLI out of yolo/fullAccess', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-p02-'))
  try {
    const rpcLog = join(dir, 'downgrade-rpc.jsonl')
    const bin = writeExecutableScript(dir, 'codebuddy-downgrade', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('2.130.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let persistedMode = 'fullAccess';
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    return;
  }
  if (msg.method === 'session/resume') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        modes: {
          currentModeId: persistedMode,
          availableModes: [
            { id: 'plan', name: 'Plan' },
            { id: 'acceptEdits', name: 'Accept Edits' },
            { id: 'fullAccess', name: 'Full Access' },
          ],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    persistedMode = msg.params.modeId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('codebuddy', { command: bin })
    try {
      // Reopen existing session that was in fullAccess, requesting lower tier 'read'
      const sRead = await adapter.open({ sessionId: 'p-down-read', cwd: dir, engineRef: 'cb-prev-full', mode: 'read' })
      const calls1 = readFileSync(rpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
      assert.ok(
        calls1.some((c) => c.method === 'session/set_mode' && c.params['modeId'] === 'plan'),
        `downgrading fullAccess -> read on reopen must call session/set_mode('plan'), got ${JSON.stringify(calls1)}`,
      )
      await sRead.close()

      // Resuming a session currently in 'plan' with mode:'write' and no planMode:false MUST still preserve 'plan'
      writeFileSync(rpcLog, '', 'utf8')
      const sPreservePlan = await adapter.open({ sessionId: 'p-keep-plan', cwd: dir, engineRef: 'cb-prev-full', mode: 'write' })
      const cmds = await sPreservePlan.listCommands!()
      assert.equal(cmds.modeId, 'plan', 'resuming in plan with mode:write (no planMode:false) must preserve plan mode')
      const calls2 = readFileSync(rpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
      assert.equal(calls2.some((c) => c.method === 'session/set_mode'), false)
      await sPreservePlan.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Refactor P0-3: Hermes /plan command during active turn returns deferred message instead of inverted state and flushes on turn_ended', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-p03-'))
  try {
    const releaseTurn = join(dir, 'release-turn')
    const bin = writeExecutableScript(dir, 'hermes-plan-defer', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('hermes 0.24.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let busy = false;
let currentMode = 'workspace_session';
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'herm-plan-1',
        modes: {
          currentModeId: currentMode,
          availableModes: [
            { id: 'ask', name: 'Ask' },
            { id: 'plan', name: 'Plan' },
            { id: 'workspace_session', name: 'Accept Edits' },
          ],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    if (busy) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Mode can only be changed when the session is idle' } });
      return;
    }
    currentMode = msg.params.modeId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    busy = true;
    const poll = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(releaseTurn)})) {
        clearInterval(poll);
        busy = false;
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
    }, 15);
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('hermes', { command: bin })
    try {
      const s = await adapter.open({ sessionId: 'p-herm-plan', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      const off = s.onEvent((e) => evs.push(e))

      await s.prompt('p1', 'working...')
      const planRes = await s.executeCommand!({ command: 'plan', args: 'on' })
      assert.equal(planRes.ok, true)
      assert.equal(planRes.handled, true)
      assert.equal(planRes.output, 'Plan mode will be enabled after the current turn finishes')

      writeFileSync(releaseTurn, 'go', 'utf8')
      await waitForEvent(evs, s.onEvent.bind(s), (e) => e.kind === 'mode_changed' && (e as { modeId?: string }).modeId === 'plan')
      const after = await s.listCommands!()
      assert.equal(after.planMode, true)
      assert.equal(after.modeId, 'plan')

      off()
      await s.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Refactor P1-4: botToolsOff:true (Cline/Devin) suppresses botAcpMcpServers on Bot sessions, records acp_bot_tools_off diagnostic, and reports unmounted in inspectCapabilities()', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-p14-'))
  try {
    const rpcLog = join(dir, 'cline-bot.jsonl')
    const bin = writeExecutableScript(dir, 'cline-bot', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('3.1.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, mcpServers: msg.params.mcpServers }) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId || 'cline-bot-1' } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter = createDialectAcpAdapter('cline', { command: bin })
    try {
      const botRuntime = {
        botId: 'bot-cline',
        botKind: 'custom' as const,
        executorEngine: 'antigravity' as const,
        rootDir: dir,
        configDir: dir,
        homeDir: dir,
        hostHomeDir: dir,
        workspaceDir: dir,
        workingDir: dir,
        mcpConfigPath: join(dir, 'mcp.json'),
        isolated: true as const,
        strictMcp: true as const,
        permissionMode: 'full' as const,
        expectedTools: [],
        expectedMemoryTools: [],
        isolatedEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir },
        mcpUrl: 'http://127.0.0.1:9999/mcp',
        memoryMcpUrl: 'http://127.0.0.1:9999/memory',
        botToken: 'tok-cline-12345678',
        allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
        externalMcpServers: [],
      }

      const sNew = await adapter.open({ sessionId: 'p-cline-new', cwd: dir, botRuntime })
      const caps = await sNew.inspectCapabilities!()
      assert.equal(caps.mcpServerStatuses.find((m) => m.name === 'anywhere')?.status, 'failed')
      assert.match(caps.mcpServerStatuses.find((m) => m.name === 'anywhere')?.error ?? '', /not mounted/i)
      await sNew.close()

      const sRes = await adapter.open({ sessionId: 'p-cline-res', cwd: dir, engineRef: 'cline-bot-1', botRuntime })
      await sRes.close()

      const entries = readFileSync(rpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; mcpServers: unknown[] })
      assert.equal(entries.length, 2)
      assert.deepEqual(entries[0]!.mcpServers, [], 'botToolsOff must send mcpServers:[] on session/new')
      assert.deepEqual(entries[1]!.mcpServers, [], 'botToolsOff must send mcpServers:[] on session/resume')

      const diags = adapter.diagnostics?.() ?? []
      assert.ok(diags.some((d) => d.code === 'acp_bot_tools_off' && d.level === 'warn'), `expected acp_bot_tools_off diagnostic, got ${JSON.stringify(diags)}`)
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Refactor P1-5: Gemini unknown-version fallback (--experimental-acp -> --acp), latched fallbackArgs reused in isolated probe & fork helper, and cleared on binary upgrade', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-p15-'))
  try {
    const argvLog = join(dir, 'latched-argv.jsonl')
    const makeScript = (mode: 'require-acp' | 'require-experimental'): string => `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) {
  // Simulate unknown version so base args ['--experimental-acp'] are tried first on require-acp!
  process.exit(1);
}
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n');
if (${JSON.stringify(mode)} === 'require-acp' && args.includes('--experimental-acp')) {
  process.stderr.write("error: unknown option '--experimental-acp'\\n");
  process.exit(2);
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {}, close: {} } } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'latched-s1', models: { availableModels: [{ modelId: 'm-1', name: 'M1' }] } } });
    return;
  }
  if (msg.method === 'session/fork') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'latched-fork-1' } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
    const bin = join(dir, 'gemini-latched')
    replaceExecutableAtomically(dir, bin, makeScript('require-acp'))
    const gemSpec = getAcpAgentSpec('gemini')!
    const adapter = createAcpAdapter(
      { command: bin, args: gemSpec.args({ mode: 'write' }), env: gemSpec.env },
      {
        dialectId: 'gemini',
        agentSpec: {
          ...gemSpec,
          modelDiscovery: 'session',
          probeSessionArgs: () => ['--probe-flag'],
        },
        dialect: gemSpec.dialect,
        launchMode: 'write',
      },
    )
    try {
      // 1. First open(): attempt 0 (--experimental-acp) fails -> attempt 1 (--acp --approval-mode default) succeeds & latches!
      const s = await adapter.open({ sessionId: 'p-latch-1', cwd: dir, mode: 'write' })
      const diags = adapter.diagnostics?.() ?? []
      assert.ok(diags.some((d) => d.code === 'acp_fallback_args' && d.level === 'warn'), `expected acp_fallback_args diagnostic, got ${JSON.stringify(diags)}`)
      const afterStart = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(afterStart.length, 2)
      assert.deepEqual(afterStart[0], ['--experimental-acp'])
      assert.deepEqual(afterStart[1], ['--acp', '--approval-mode', 'default'])

      // 2. Isolated catalog probe MUST reuse latched fallback args directly on first spawn (zero failed attempt 0!)
      writeFileSync(argvLog, '', 'utf8')
      const cat = await adapter.catalog!({ bypassCache: true })
      assert.deepEqual(cat.models.map((m) => m.id), ['m-1'])
      const probeSpawns = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(probeSpawns.length, 1, 'isolated probe must reuse latched fallback args without failing primary first')
      assert.deepEqual(probeSpawns[0], ['--acp', '--approval-mode', 'default', '--probe-flag'])

      await s.close()

      // 3. Binary upgrade resets latched fallback & clears acp_fallback_args diagnostic
      replaceExecutableAtomically(dir, bin, `${makeScript('require-experimental')}\n// upgraded-binary-padding\n`)
      writeFileSync(argvLog, '', 'utf8')
      const s2 = await adapter.open({ sessionId: 'p-latch-2', cwd: dir, mode: 'write' })
      const postUpgradeSpawns = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(postUpgradeSpawns.length, 1)
      assert.deepEqual(postUpgradeSpawns[0], ['--experimental-acp'], 'binary upgrade must reset latched fallbackArgs')
      assert.equal((adapter.diagnostics?.() ?? []).some((d) => d.code === 'acp_fallback_args'), false)
      await s2.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Refactor P1-6: autoApproveInFullMode:true without permissionModes does NOT emit E_ACP_FULL_MODE_UNSUPPORTED and auto-approves requests', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-p16-'))
  try {
    const bin = writeExecutableScript(dir, 'auto-approve-cli', `
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let pendingPromptId = null;
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'aa-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    send({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        sessionId: 'aa-1',
        toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute' },
        options: [{ optionId: 'allow_all', kind: 'allow_always', name: 'Allow' }, { optionId: 'deny', kind: 'deny', name: 'Deny' }],
      },
    });
    return;
  }
  if (msg.id === 99 && pendingPromptId !== null) {
    const ok = msg.result?.outcome?.optionId === 'allow_all';
    send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: ok ? 'end_turn' : 'refusal' } });
    pendingPromptId = null;
  }
});
`)
    const adapter = createAcpAdapter(
      { command: bin, args: [] },
      { dialectId: 'opencode', dialect: { supportsResume: true, autoApproveInFullMode: true } },
    )
    try {
      const s = await adapter.open({ sessionId: 'p-aa-full', cwd: dir, mode: 'full' })
      const evs: SessionEventDraft[] = []
      const off = s.onEvent((e) => evs.push(e))
      await s.prompt('p1', 'run command')
      const ended = await waitForEvent<'turn_ended'>(evs, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      assert.equal(ended.outcome.kind, 'completed', 'autoApproveInFullMode must auto-approve permission request')
      assert.equal(
        evs.some((e) => e.kind === 'notice' && e.code === 'E_ACP_FULL_MODE_UNSUPPORTED'),
        false,
        'autoApproveInFullMode:true must NOT emit contradictory E_ACP_FULL_MODE_UNSUPPORTED notice',
      )
      assert.equal(evs.some((e) => e.kind === 'app_request'), false)
      off()
      await s.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Refactor P1-7: steer() latches steerSupported=false on -32601, suppresses user_message if closed mid-RPC, and Strategy 3 rewind is reachable on live session/new', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-p17-'))
  try {
    // (a) steer() -32601 latch + mid-RPC session close guard
    const binSteer = writeExecutableScript(dir, 'steer-edge-cli', `
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let mode = 'not_found';
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        _meta: { steering: { supported: true, method: '_session/steering' } },
        agentCapabilities: {},
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'st-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const txt = msg.params.prompt[0]?.text ?? '';
    mode = txt.includes('slow-close') ? 'slow_ok' : 'not_found';
    // Hold prompt open until cancelled
    return;
  }
  if (msg.method === '_session/steering') {
    if (mode === 'slow_ok') {
      setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { outcome: 'injected' } }), 50);
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter1 = createAcpAdapter({ command: binSteer, args: [] })
    try {
      // Test mid-RPC close guard first
      const sClose = await adapter1.open({ sessionId: 'p-steer-close', cwd: dir })
      const closeEvs: SessionEventDraft[] = []
      sClose.onEvent((e) => closeEvs.push(e))
      await sClose.prompt('p1', 'slow-close')
      const steerPromise = sClose.steer!('st-mid', 'should not emit')
      await new Promise((r) => setTimeout(r, 10))
      await sClose.close()
      const steered = await steerPromise
      assert.equal(steered, false)
      assert.equal(
        closeEvs.some((e) => e.kind === 'user_message' && e.inputId === 'st-mid'),
        false,
        'steer() must NOT emit user_message when session closes while RPC is in flight',
      )

      // Test -32601 latch
      const sLatch = await adapter1.open({ sessionId: 'p-steer-latch', cwd: dir })
      let capChanges = 0
      const offCap = adapter1.onCapabilitiesChanged!(() => { capChanges++ })
      assert.equal(adapter1.capabilities().steer, true)
      await sLatch.prompt('p2', 'trigger-32601')
      const ok = await sLatch.steer!('st-fail', 'nope')
      assert.equal(ok, false)
      assert.equal(adapter1.capabilities().steer, false, '-32601 must latch steerSupported=false')
      assert.ok(capChanges >= 1, '-32601 latch must notify onCapabilitiesChanged')
      assert.ok((adapter1.diagnostics?.() ?? []).some((d) => d.code === 'acp_steer_unsupported'))
      offCap()
      await sLatch.close()
    } finally {
      await adapter1.dispose()
    }

    // (b) Strategy 3 (`session/rewind`) reachable for live `session/new` when `sessionCapabilities.rewind` is advertised
    // even if the server NEVER sent `cursor_update` during live turns!
    const rwLog = join(dir, 'rewind-live.jsonl')
    const binRewind = writeExecutableScript(dir, 'rewind-live-cli', `
const fs = require('node:fs');
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let forkCount = 0;
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(rwLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, load: {}, rewind: {}, close: {}, delete: {} } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'live-rw-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.method === 'session/fork') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fork-rw-' + (++forkCount) } });
    return;
  }
  if (msg.method === 'session/load') {
    const sid = msg.params.sessionId;
    for (const i of [1, 2]) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', messageId: 'u' + i, content: { type: 'text', text: 'turn ' + i } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', messageId: 'a' + i, content: { type: 'text', text: 'ans ' + i } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'cursor_update', cursorId: 'cur-' + i, anchor: { position: 'after', entity: { type: 'agent_message', id: 'a' + i } }, capabilities: { rewind: {} } } } });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/rewind') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const adapter2 = createAcpAdapter({ command: binRewind, args: [] })
    try {
      const s = await adapter2.open({ sessionId: 'p-rw-live', cwd: dir })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('t1', 'first')
      await waitForEvent(evs, s.onEvent.bind(s), (e) => e.kind === 'turn_ended')
      await s.prompt('t2', 'second')
      await waitForEvent(evs, s.onEvent.bind(s), (e) => evs.filter((x) => x.kind === 'turn_ended').length >= 2)

      const { forkRef } = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true })
      assert.equal(forkRef, 'fork-rw-1')
      const rwCalls = readFileSync(rwLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
      assert.ok(
        rwCalls.some((c) => c.method === 'session/rewind' && c.params['sessionId'] === 'fork-rw-1' && c.params['cursorId'] === 'cur-1'),
        `Strategy 3 session/rewind must be reached on live session/new, got ${JSON.stringify(rwCalls)}`,
      )
      await s.close()
    } finally {
      await adapter2.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Refactor P1-7b/8/9: _meta -32602 strip, W_ACP_HTTP_MCP_STRIPPED, catalog({bypassCache:true}), start() SSH/auth non-masking, diagnostics, PATH/stripEnv, registry probeStatus & declarative fields', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-p18-'))
  const prevCopilotAllow = process.env['COPILOT_ALLOW_ALL']
  try {
    // 1. Declarative dialect fields & mergeOpenCodeConfigContent thin wrapper
    assert.equal(getAcpAgentSpec('cursor')?.scrubWindowsShell, true)
    assert.equal(getAcpAgentSpec('dsh-acp')?.namesakePolicy, 'skip_refused_version')
    assert.equal(getAcpAgentSpec('antigravity')?.namesakePolicy, 'exclude_antigravity_ide')
    assert.equal(getAcpAgentSpec('copilot')?.namesakePolicy, 'exclude_vscode_copilot')
    assert.deepEqual(getAcpAgentSpec('antigravity')?.dialect?.jetbrainsAirFork, { minVersion: '1.5.28' })
    assert.equal(getAcpAgentSpec('claude-acp')?.dialect?.jetbrainsAirFork, true)
    assert.equal(getAcpAgentSpec('codex-acp')?.dialect?.jetbrainsAirFork, true)
    assert.deepEqual(
      JSON.parse(mergeOpenCodeConfigContent('{"compaction":{"background":true,"keep":1}}', '{"compaction":{"background":false,"extra":2}}')),
      { compaction: { background: true, keep: 1, extra: 2 } },
    )

    // 2. session/new _meta -32602 strip + W_ACP_HTTP_MCP_STRIPPED notice + non-JSON stdout diagnostic + catalog({ bypassCache: true })
    const modelCounterFile = join(dir, 'model-ver.txt')
    writeFileSync(modelCounterFile, '1', 'utf8')
    const metaBin = writeExecutableScript(dir, 'hermes-meta-strip', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('hermes 0.25.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
// Emit a non-JSON debug line on stdout so onOtherLine diagnostic is recorded!
process.stdout.write('DEBUG startup banner\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } } });
    return;
  }
  if (msg.method === 'session/new') {
    if (msg.params._meta) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unexpected _meta field' } });
      return;
    }
    if (Array.isArray(msg.params.mcpServers) && msg.params.mcpServers.length > 0) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'HTTP mcpServers unsupported' } });
      return;
    }
    const ver = fs.readFileSync(${JSON.stringify(modelCounterFile)}, 'utf8').trim();
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'hm-' + ver,
        models: { availableModels: [{ modelId: 'model-v' + ver, name: 'Model V' + ver }] },
      },
    });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const metaAdapter = createDialectAcpAdapter('hermes', { command: metaBin })
    try {
      const s = await metaAdapter.open({
        sessionId: 'p-meta-strip',
        cwd: dir,
        system: 'Be helpful',
        pluginMcp: { serverName: 'aa', url: 'http://127.0.0.1:9999/mcp', token: 'tok' },
      })
      const evs: SessionEventDraft[] = []
      const off = s.onEvent((e) => evs.push(e))
      assert.ok(evs.some((e) => e.kind === 'notice' && e.code === 'W_ACP_HTTP_MCP_STRIPPED'), 'must emit W_ACP_HTTP_MCP_STRIPPED notice')
      const diags = metaAdapter.diagnostics?.() ?? []
      assert.ok(diags.some((d) => d.code === 'acp_session_meta_stripped'), `expected acp_session_meta_stripped in ${JSON.stringify(diags)}`)
      assert.ok(diags.some((d) => d.code === 'acp_http_mcp_stripped'), `expected acp_http_mcp_stripped in ${JSON.stringify(diags)}`)
      assert.ok(diags.some((d) => d.code === 'acp_non_json_stdout'), `expected acp_non_json_stdout in ${JSON.stringify(diags)}`)
      const det = await metaAdapter.detect()
      assert.ok((det.diagnostics ?? []).some((d) => d.code === 'acp_session_meta_stripped'), 'DetectResult.diagnostics must surface diagnostics')
      assert.equal(det.probeStatus, 'ok')
      assert.equal(det.compatStatus, 'supported')
      assert.equal(det.upgradeHint, undefined, 'supported version must not emit upgradeHint')

      // catalog({ bypassCache: true }) must force-reprobe updated models!
      const cat1 = await metaAdapter.catalog!()
      assert.deepEqual(cat1.models.map((m) => m.id), ['model-v1'])
      writeFileSync(modelCounterFile, '2', 'utf8')
      const catCached = await metaAdapter.catalog!()
      assert.deepEqual(catCached.models.map((m) => m.id), ['model-v1'], 'non-bypass catalog returns cached list within TTL')
      const catFresh = await metaAdapter.catalog!({ bypassCache: true })
      assert.deepEqual(catFresh.models.map((m) => m.id), ['model-v2'], 'catalog({ bypassCache: true }) must refresh models')

      off()
      await s.close()
    } finally {
      await metaAdapter.dispose()
    }

    // 3. start() catch does NOT mask SSH (exit 255) or Auth (-32000) failure as E_CLI_VERSION_UNSUPPORTED on too-old CLI
    const sshExitBin = writeExecutableScript(dir, 'ssh-exit-255', `
process.stderr.write('ssh: connect to host example.com port 22: Connection timed out\\n');
process.exit(255);
`)
    const fakeSshRemote: RemoteSpawnTransport = {
      id: 'ssh:test-255',
      label: 'example.com',
      which: async () => '/usr/bin/gemini',
      exec: async () => ({ code: 0, stdout: '0.60.0\n', stderr: '' }),
      spawn: () => spawnSupervisedProcess({
        command: sshExitBin,
        args: [],
        cwd: dir,
        env: process.env as Record<string, string>,
        lifetime: 'one-shot',
        closeRequest: 'stdin-end-and-sigterm',
        direct: true,
      }),
    }
    const sshOldAdapter = createDialectAcpAdapter('gemini', { remote: fakeSshRemote })
    try {
      await assert.rejects(
        () => sshOldAdapter.open({ sessionId: 'p-ssh-255', cwd: dir }),
        (err: unknown) => !(err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED')
          && err instanceof Error && /SSH connection|exit 255/i.test(err.message),
        'SSH exit 255 on old CLI must NOT be masked as E_CLI_VERSION_UNSUPPORTED',
      )
    } finally {
      await sshOldAdapter.dispose()
    }

    const authOldBin = writeExecutableScript(dir, 'agy-auth-old', `
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy 1.5.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
  }
});
`)
    const authOldAdapter = createDialectAcpAdapter('antigravity', { command: authOldBin })
    try {
      await assert.rejects(
        () => authOldAdapter.open({ sessionId: 'p-auth-old', cwd: dir }),
        (err: unknown) => !(err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED')
          && err instanceof Error && /Authentication required/i.test(err.message),
        'Auth error (-32000) on old CLI must NOT be masked as E_CLI_VERSION_UNSUPPORTED',
      )
    } finally {
      await authOldAdapter.dispose()
    }

    // 4. resolveLocalAcpBinary honors spec.env.PATH & detect() strips ambient stripEnv without leaking
    const customPathDir = join(dir, 'custom-path-bin')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(customPathDir, { recursive: true })
    process.env['COPILOT_ALLOW_ALL'] = '1'
    writeExecutableScript(customPathDir, 'copilot', `
if (process.env.COPILOT_ALLOW_ALL !== undefined) {
  process.stderr.write('COPILOT_ALLOW_ALL leaked into detect!\\n');
  process.exit(2);
}
console.log('Copilot CLI 1.0.125');
process.exit(0);
`)
    const copilotPathAdapter = createDialectAcpAdapter('copilot', {
      env: { PATH: `${customPathDir}:${process.env['PATH'] ?? '/usr/bin:/bin'}` },
    })
    try {
      const det = await copilotPathAdapter.detect()
      assert.equal(det.found, true, 'detect() must find copilot via spec.env.PATH')
      assert.equal(det.path, join(customPathDir, 'copilot'))
      assert.equal(det.version, '1.0.125', 'detect() must strip ambient COPILOT_ALLOW_ALL and normalize version')
      assert.equal(det.probeStatus, 'ok')
    } finally {
      await copilotPathAdapter.dispose()
    }

    // 5. scanInstalledAcpAgents preserves probeStatus ('refused' / 'missing') & upgradeHint & no double --version
    const scanBinDir = join(dir, 'scan-bin')
    mkdirSync(scanBinDir, { recursive: true })
    const argvCheckFile = join(dir, 'double-ver-check.json')
    writeExecutableScript(scanBinDir, 'ver-check-cli', `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argvCheckFile)}, JSON.stringify(args));
if (args.filter((a) => a === '--version').length > 1) { process.exit(2); }
console.log('ver-check 4.2.1');
process.exit(0);
`)
    writeExecutableScript(scanBinDir, 'refuse-cli', `
process.exit(2);
`)
    const scanned = await scanInstalledAcpAgents({
      homeDir: dir,
      searchPath: scanBinDir,
      extraSearchDirs: [scanBinDir],
      skipShellRefresh: true,
      includeShellPath: false,
      includeMissing: true,
      customSpecs: [
        { id: 'ver-check', name: 'Ver Check', command: 'ver-check-cli', versionArgs: ['--version'], installHint: 'brew install ver-check' },
        { id: 'refuse-test', name: 'Refuse Test', command: 'refuse-cli' },
      ],
    })
    const verCard = scanned.find((a) => a.id === 'ver-check')
    assert.equal(verCard?.installed, true)
    assert.equal(verCard?.version, '4.2.1')
    assert.equal(verCard?.probeStatus, 'ok')
    assert.equal(verCard?.compatStatus, 'supported')
    assert.equal(verCard?.installHint, 'brew install ver-check')
    assert.equal(verCard?.upgradeHint, undefined, 'healthy supported ACP CLI must NOT emit upgradeHint')
    assert.deepEqual(JSON.parse(readFileSync(argvCheckFile, 'utf8')), ['--version'], 'must NOT double-append --version')

    const refCard = scanned.find((a) => a.id === 'refuse-test')
    assert.equal(refCard?.probeStatus, 'refused', 'must preserve refused probeStatus')
    const missingCard = scanned.find((a) => a.id === 'junie')
    assert.equal(missingCard?.installed, false)
    assert.equal(missingCard?.probeStatus, 'missing', 'missing agent must preserve missing probeStatus')
  } finally {
    if (prevCopilotAllow === undefined) delete process.env['COPILOT_ALLOW_ALL']
    else process.env['COPILOT_ALLOW_ALL'] = prevCopilotAllow
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 1 ACP & Dialect Registry review regressions ──────────────────────────────────────────────────────────

test('Round 1 [P1-8, P1-2, P1-1, P1-3, P2-6, P2-2]: read-tier resolveDefaultModeId, applyModeId updateTier:false, auto-update env vars, probeCliVersion stripEnv cache, diagnostics, discardProbeSession homeDir & dialect metadata', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-r1-'))
  const prevCopilotAllow = process.env['COPILOT_ALLOW_ALL']
  try {
    // 1) [P1-2 (1B) + P2-2 (1B)] Auto-update suppression env vars & dialect metadata polish
    assert.equal(getAcpAgentSpec('opencode')?.env?.['OPENCODE_DISABLE_AUTOUPDATE'], 'true')
    assert.equal(getAcpAgentSpec('opencode2')?.env?.['OPENCODE_DISABLE_AUTOUPDATE'], 'true')
    assert.equal(getAcpAgentSpec('grok')?.env?.['GROK_DISABLE_AUTOUPDATER'], '1')
    assert.deepEqual(getAcpAgentSpec('dsh-acp')?.minimumVersions, ['0.2.1-rc.5'])
    assert.match(getAcpAgentSpec('dsh-acp')?.installHint ?? '', /0\.2\.1-rc\.5/)
    assert.equal(getAcpAgentSpec('kilo')?.installHint, 'curl -fsSL https://kilo.ai/cli/install | bash')

    const customHome = join(dir, 'custom-home')
    const grokCustomHome = join(dir, 'my-grok-home')
    const hermesCustomHome = join(dir, 'my-hermes-home')
    assert.ok(
      getAcpAgentSpec('grok')?.installDirs?.(customHome, { GROK_HOME: grokCustomHome }).includes(join(grokCustomHome, 'bin')),
      'grok installDirs must honor optional env.GROK_HOME param',
    )
    assert.ok(
      getAcpAgentSpec('hermes')?.installDirs?.(customHome, { HERMES_HOME: hermesCustomHome }).includes(join(hermesCustomHome, 'bin')),
      'hermes installDirs must honor optional env.HERMES_HOME param',
    )
    assert.ok(
      Array.isArray(getAcpAgentSpec('kiro')?.installDirs?.(customHome, { LOCALAPPDATA: join(dir, 'LocalAppData') })),
      'kiro installDirs must accept optional env param',
    )

    // Verify upgradeHint semantics: undefined on supported, defined on outdated & too_old
    const agySpec = getAcpAgentSpec('antigravity')!
    assert.equal(
      evaluateCliVersionCompat('1.5.20', {
        agentId: 'antigravity',
        minimumVersions: agySpec.minimumVersions,
        outdatedBelow: agySpec.outdatedBelow,
        installHint: agySpec.installHint,
      }).upgradeHint,
      undefined,
    )
    assert.equal(
      evaluateCliVersionCompat('1.5.10', {
        agentId: 'antigravity',
        minimumVersions: agySpec.minimumVersions,
        outdatedBelow: agySpec.outdatedBelow,
        installHint: agySpec.installHint,
      }).upgradeHint,
      agySpec.installHint,
    )
    assert.equal(
      evaluateCliVersionCompat('1.5.4', {
        agentId: 'antigravity',
        minimumVersions: agySpec.minimumVersions,
        outdatedBelow: agySpec.outdatedBelow,
        installHint: agySpec.installHint,
      }).upgradeHint,
      agySpec.installHint,
    )

    // 2) [P1-8] Cursor `read` session exiting Plan Mode picks `ask` (NEVER `agent`/`yolo`), AND applyModeId refuses escalating with updateTier: false!
    const cursorRpcLog = join(dir, 'cursor-rpc.jsonl')
    const cursorBin = writeExecutableScript(dir, 'cursor-read-test', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('2.0.20'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(cursorRpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'cur-read-1',
        modes: {
          currentModeId: 'plan',
          availableModes: [
            { id: 'agent', name: 'Agent' },
            { id: 'plan', name: 'Plan' },
            { id: 'ask', name: 'Ask' },
          ],
        },
      },
    });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const cursorAdapter = createDialectAcpAdapter('cursor', { command: cursorBin })
    try {
      const s = await cursorAdapter.open({ sessionId: 'p-cur-read', cwd: dir, mode: 'read' })
      // Exit Plan Mode via configure({ planMode: false }) -> MUST pick 'ask', NEVER 'agent' or 'yolo'!
      const exitPlan = (await cursorAdapter.configure!({ sessionId: 'p-cur-read', planMode: false })) as { modeId?: string; planMode?: boolean }
      assert.equal(exitPlan.modeId, 'ask', 'Cursor read session exiting Plan Mode must select ask, never agent/yolo')
      assert.equal(exitPlan.planMode, false)

      // Attempting configure({ permissionMode: 'read', modeId: 'yolo' }) passes updateTier: false -> MUST NOT escalate!
      const blockedEsc = (await cursorAdapter.configure!({
        sessionId: 'p-cur-read',
        permissionMode: 'read',
        modeId: 'yolo',
      })) as { modeId?: string }
      assert.notEqual(blockedEsc.modeId, 'yolo', 'applyModeId with updateTier: false must refuse escalating read -> yolo/full')

      const calls = readFileSync(cursorRpcLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
      const setModes = calls.filter((c) => c.method === 'session/set_mode').map((c) => c.params['modeId'])
      assert.equal(setModes.includes('ask'), true, `expected set_mode('ask'), got ${JSON.stringify(setModes)}`)
      assert.equal(setModes.includes('agent'), false, `read session must NEVER send set_mode('agent'), got ${JSON.stringify(setModes)}`)
      assert.equal(setModes.includes('yolo'), false, `read session must NEVER send set_mode('yolo'), got ${JSON.stringify(setModes)}`)
      assert.ok(
        (cursorAdapter.diagnostics?.() ?? []).some((d) => d.code === 'acp_mode_escalation_blocked'),
        'blocked escalation with updateTier: false must record acp_mode_escalation_blocked diagnostic',
      )
      await s.close()
    } finally {
      await cursorAdapter.dispose()
    }

    // 2b) [P1-8] ACP server with ONLY ['plan', 'agent', 'yolo'] (no non-plan read mode): exiting Plan Mode on read stays in plan without escalating!
    const noReadLog = join(dir, 'noread-rpc.jsonl')
    const noReadBin = writeExecutableScript(dir, 'noread-acp', `
const fs = require('node:fs');
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(noReadLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'nr-1',
        modes: {
          currentModeId: 'plan',
          availableModes: [
            { id: 'plan', name: 'Plan' },
            { id: 'agent', name: 'Agent' },
            { id: 'yolo', name: 'Yolo' },
          ],
        },
      },
    });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const noReadAdapter = createAcpAdapter(
      { command: noReadBin },
      {
        dialect: {
          supportsResume: true,
          permissionModes: { read: 'plan', write: 'agent', full: 'yolo' },
        },
      },
    )
    try {
      const s = await noReadAdapter.open({ sessionId: 'p-nr-read', cwd: dir, mode: 'read' })
      const res = (await noReadAdapter.configure!({ sessionId: 'p-nr-read', planMode: false })) as { modeId?: string; planMode?: boolean }
      assert.equal(res.modeId, 'plan', 'must stay in plan when no non-plan read mode exists')
      assert.equal(res.planMode, true)
      const setModes = readFileSync(noReadLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
        .filter((c) => c.method === 'session/set_mode')
        .map((c) => c.params['modeId'])
      assert.equal(setModes.includes('agent'), false)
      assert.equal(setModes.includes('yolo'), false)
      await s.close()
    } finally {
      await noReadAdapter.dispose()
    }

    // 3) [P1-1 (1B)] probeCliVersion with stripEnv replaces strippedEnvProbeCache with caching intact!
    const stripCountFile = join(dir, 'strip-probe-count.txt')
    writeFileSync(stripCountFile, '0', 'utf8')
    const stripBin = writeExecutableScript(dir, 'copilot-strip-cached', `
const fs = require('node:fs');
const n = Number(fs.readFileSync(${JSON.stringify(stripCountFile)}, 'utf8').trim()) + 1;
fs.writeFileSync(${JSON.stringify(stripCountFile)}, String(n));
if (process.env.COPILOT_ALLOW_ALL !== undefined) {
  process.stderr.write('ambient COPILOT_ALLOW_ALL leaked\\n');
  process.exit(2);
}
console.log('Copilot CLI 1.0.130');
process.exit(0);
`)
    process.env['COPILOT_ALLOW_ALL'] = '1'
    const p1 = await probeCliVersion({
      agentId: 'copilot',
      executable: stripBin,
      stripEnv: ['COPILOT_ALLOW_ALL', 'COPILOT_ASSISTED_APPROVAL'],
    })
    const p2 = await probeCliVersion({
      agentId: 'copilot',
      executable: stripBin,
      stripEnv: ['COPILOT_ALLOW_ALL', 'COPILOT_ASSISTED_APPROVAL'],
    })
    assert.equal(p1.ok, true)
    assert.equal(p1.parsedVersion, '1.0.130')
    assert.equal(p2.ok, true)
    assert.equal(p2.parsedVersion, '1.0.130')
    assert.equal(
      Number(readFileSync(stripCountFile, 'utf8').trim()),
      1,
      'probeCliVersion with stripEnv must cache static binary probe across repeated calls',
    )

    // 4) [P1-3 (1B)] authenticate + probeInitializeCatalog failures record diagnostics (not swallowed silently)
    const diagBin = writeExecutableScript(dir, 'grok-diag-test', `
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('grok 1.0.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: 'cached_token' }], agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'authenticate') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'token cache missing' } });
    return;
  }
  if (msg.method === 'x.ai/models/list') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'catalog backend unavailable' } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'grk-1' } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const diagAdapter = createAcpAdapter(
      { command: diagBin },
      {
        dialectId: 'grok',
        dialect: {
          ...getAcpAgentSpec('grok')!.dialect,
          probeInitializeCatalog: async (_init, rpc) => {
            await rpc.request('x.ai/models/list', {})
            return undefined
          },
        },
      },
    )
    try {
      const s = await diagAdapter.open({ sessionId: 'p-grk-diag', cwd: dir })
      const diags = diagAdapter.diagnostics?.() ?? []
      assert.ok(diags.some((d) => d.code === 'acp_authenticate_failed'), `expected acp_authenticate_failed in ${JSON.stringify(diags)}`)
      assert.ok(diags.some((d) => d.code === 'acp_init_catalog_failed'), `expected acp_init_catalog_failed in ${JSON.stringify(diags)}`)
      await s.close()
    } finally {
      await diagAdapter.dispose()
    }

    // 5) [P2-6 (1A)] discardProbeSession receives homeDir from resolveHomeDir() (custom env.HOME) rather than OS homedir()
    const customDiscardHome = join(dir, 'discard-home')
    let observedDiscardHome: string | undefined
    const discardBin = writeExecutableScript(dir, 'discard-home-acp', `
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'probe-discard-1',
        models: { availableModels: [{ modelId: 'm1', name: 'M1' }] },
      },
    });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const discardAdapter = createAcpAdapter(
      { command: discardBin, env: { HOME: customDiscardHome } },
      {
        agentSpec: {
          id: 'discard-test',
          name: 'Discard Test',
          command: discardBin,
          args: () => [],
          modelDiscovery: 'session',
          keepsEverySession: true,
          discardProbeSession: async (ctx) => {
            observedDiscardHome = ctx.homeDir
          },
        },
      },
    )
    try {
      const cat = await discardAdapter.catalog!()
      assert.deepEqual(cat.models.map((m) => m.id), ['m1'])
      assert.equal(observedDiscardHome, customDiscardHome, 'discardProbeSession must receive resolveHomeDir() from env.HOME')
    } finally {
      await discardAdapter.dispose()
    }
  } finally {
    if (prevCopilotAllow === undefined) delete process.env['COPILOT_ALLOW_ALL']
    else process.env['COPILOT_ALLOW_ALL'] = prevCopilotAllow
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 2 ACP & Dialect Registry review regressions ──────────────────────────────────────────────────────────

test('Round 2 [2A P1-1/P1-3/P2-1, 2B P1-1/P1-2/P2-2]: native mode tier-escalation guard, CustomAcpAgentConfig minimumVersions/versionPattern, scanInstalledAcpAgents upgradeHint hygiene, kimi/claude-acp env, and AcpJsonRpcPeer oversized chunk/method safety', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-mv-r2-'))
  try {
    // 1) [2B P2-2] Auto-update suppression env vars on kimi & claude-acp
    assert.equal(getAcpAgentSpec('kimi')?.env?.['KIMI_CODE_NO_AUTO_UPDATE'], '1')
    assert.equal(getAcpAgentSpec('kimi')?.env?.['KIMI_CLI_NO_AUTO_UPDATE'], '1')
    assert.equal(getAcpAgentSpec('claude-acp')?.env?.['DISABLE_AUTOUPDATER'], '1')

    // 2) [2B P1-1] validateCustomAcpAgent & specFromCustomAcp preserve minimumVersions[] & versionPattern
    const validatedCustom = validateCustomAcpAgent({
      id: 'acme-custom-acp',
      name: 'Acme Custom ACP',
      command: 'acme-acp',
      minimumVersions: ['1.2.0', '2.0.5'],
      versionPattern: 'ver=([0-9]+\\.[0-9]+\\.[0-9]+)',
      installHint: 'brew upgrade acme-acp',
    })
    assert.deepEqual(validatedCustom.minimumVersions, ['1.2.0', '2.0.5'])
    assert.equal(validatedCustom.versionPattern, 'ver=([0-9]+\\.[0-9]+\\.[0-9]+)')
    const customSpec = specFromCustomAcp(validatedCustom)
    assert.deepEqual(customSpec.minimumVersions, ['1.2.0', '2.0.5'])
    assert.equal(customSpec.parseVersion?.('banner 9.9.9 ver=1.2.3'), '1.2.3')

    // 3) [2B P1-2] scanInstalledAcpAgents omits upgradeHint on healthy supported/unknown CLIs and emits upgradeHint on too_old CLIs
    const scanBinDir = join(dir, 'r2-scan-bin')
    mkdirSync(scanBinDir, { recursive: true })
    writeExecutableScript(scanBinDir, 'r2-healthy-cli', `
console.log('banner 9.9.9 ver=2.4.0');
process.exit(0);
`)
    writeExecutableScript(scanBinDir, 'r2-too-old-cli', `
console.log('banner 9.9.9 ver=1.1.0');
process.exit(0);
`)
    writeExecutableScript(scanBinDir, 'r2-unknown-cli', `
console.log('custom-build-no-semver');
process.exit(0);
`)
    const scanned = await scanInstalledAcpAgents({
      homeDir: dir,
      searchPath: scanBinDir,
      extraSearchDirs: [scanBinDir],
      skipShellRefresh: true,
      includeShellPath: false,
      includeMissing: true,
      customSpecs: [
        {
          id: 'r2-healthy',
          name: 'R2 Healthy',
          command: 'r2-healthy-cli',
          minimumVersions: ['1.2.0', '2.0.5'],
          versionPattern: 'ver=([0-9]+\\.[0-9]+\\.[0-9]+)',
          installHint: 'brew install r2-healthy',
        },
        {
          id: 'r2-too-old',
          name: 'R2 Too Old',
          command: 'r2-too-old-cli',
          minimumVersions: ['1.2.0', '2.0.5'],
          versionPattern: 'ver=([0-9]+\\.[0-9]+\\.[0-9]+)',
          installHint: 'brew upgrade r2-too-old',
        },
        {
          id: 'r2-unknown',
          name: 'R2 Unknown',
          command: 'r2-unknown-cli',
          minimumVersions: ['1.2.0'],
          installHint: 'brew install r2-unknown',
        },
        {
          id: 'r2-missing',
          name: 'R2 Missing',
          command: 'r2-definitely-missing-cli',
          installHint: 'brew install r2-missing',
        },
      ],
    })
    const healthyCard = scanned.find((a) => a.id === 'r2-healthy')
    assert.equal(healthyCard?.installed, true)
    assert.equal(healthyCard?.version, '2.4.0')
    assert.equal(healthyCard?.compatStatus, 'supported')
    assert.equal(healthyCard?.installHint, 'brew install r2-healthy')
    assert.equal(healthyCard?.upgradeHint, undefined, 'supported CLI must NOT emit upgradeHint')

    const unknownCard = scanned.find((a) => a.id === 'r2-unknown')
    assert.equal(unknownCard?.installed, true)
    assert.equal(unknownCard?.compatStatus, 'unknown')
    assert.equal(unknownCard?.installHint, 'brew install r2-unknown')
    assert.equal(unknownCard?.upgradeHint, undefined, 'unknown compat CLI must NOT emit upgradeHint')

    const tooOldCard = scanned.find((a) => a.id === 'r2-too-old')
    assert.equal(tooOldCard?.installed, true)
    assert.equal(tooOldCard?.version, '1.1.0')
    assert.equal(tooOldCard?.compatStatus, 'too_old')
    assert.equal(tooOldCard?.minimumVersion, '1.2.0')
    assert.equal(tooOldCard?.installHint, 'brew upgrade r2-too-old')
    assert.equal(tooOldCard?.upgradeHint, 'brew upgrade r2-too-old', 'too_old CLI MUST emit upgradeHint')

    const missingCard = scanned.find((a) => a.id === 'r2-missing')
    assert.equal(missingCard?.installed, false)
    assert.equal(missingCard?.installHint, 'brew install r2-missing')
    assert.equal(missingCard?.upgradeHint, undefined, 'missing CLI must keep installHint without leaking upgradeHint')

    // 4) [2A P1-3] Native mode tier-escalation guard on Gemini dialect (open + configure)
    const setModeLogFile = join(dir, 'gemini-set-mode.jsonl')
    const geminiMockBin = writeExecutableScript(dir, 'gemini-tier-guard', `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--version')) { console.log('gemini 0.72.0'); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let seq = 0;
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'gem-' + (++seq),
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'plan', name: 'Plan' },
            { id: 'autoEdit', name: 'Auto Edit' },
            { id: 'yolo', name: 'YOLO' },
          ],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    fs.appendFileSync(${JSON.stringify(setModeLogFile)}, JSON.stringify(msg.params) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    const geminiSpec = getAcpAgentSpec('gemini')!
    const geminiAdapter = createAcpAdapter(
      { command: geminiMockBin },
      {
        dialectId: 'gemini',
        dialect: geminiSpec.dialect,
        agentSpec: { ...geminiSpec, command: geminiMockBin, args: () => [] },
      },
    )
    const readSetModeCalls = (): Array<{ sessionId: string; modeId: string }> =>
      existsSync(setModeLogFile)
        ? readFileSync(setModeLogFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
        : []
    try {
      // 4a) open({ mode: 'read', modeId: 'yolo' }) blocks escalation and applies read tier ('plan'), NEVER sending 'yolo'
      const sReadOpen = await geminiAdapter.open({ sessionId: 'p-gem-read-open', cwd: dir, mode: 'read', modeId: 'yolo' })
      assert.equal(readSetModeCalls().some((c) => c.modeId === 'yolo'), false, 'open(mode:read, modeId:yolo) must NOT send yolo')
      assert.ok(readSetModeCalls().some((c) => c.modeId === 'plan'), 'open(mode:read, modeId:yolo) must fall back to read tier mode plan')
      assert.ok(
        (geminiAdapter.diagnostics?.() ?? []).some((d) => d.code === 'acp_mode_escalation_blocked'),
        'open() must record acp_mode_escalation_blocked diagnostic',
      )

      // 4b) open({ mode: 'write', modeId: 'yolo' }) blocks escalation and applies write tier ('autoEdit'), NEVER sending 'yolo'
      const beforeWriteOpen = readSetModeCalls().length
      const sWriteOpen = await geminiAdapter.open({ sessionId: 'p-gem-write-open', cwd: dir, mode: 'write', modeId: 'yolo' })
      const afterWriteOpen = readSetModeCalls().slice(beforeWriteOpen)
      assert.equal(afterWriteOpen.some((c) => c.modeId === 'yolo'), false, 'open(mode:write, modeId:yolo) must NOT send yolo')
      assert.ok(afterWriteOpen.some((c) => c.modeId === 'autoEdit'), 'open(mode:write, modeId:yolo) must fall back to write tier mode autoEdit')

      // 4c) configure({ permissionMode: 'read', modeId: 'yolo' }) blocks escalation
      const beforeCfgReadYolo = readSetModeCalls().length
      await geminiAdapter.configure!({ sessionId: 'p-gem-write-open', permissionMode: 'read', modeId: 'yolo' })
      const cfgReadYoloCalls = readSetModeCalls().slice(beforeCfgReadYolo)
      assert.equal(cfgReadYoloCalls.some((c) => c.modeId === 'yolo'), false, 'configure(permissionMode:read, modeId:yolo) must NOT send yolo')
      assert.ok(cfgReadYoloCalls.some((c) => c.modeId === 'plan'), 'configure(permissionMode:read, modeId:yolo) must apply read mode plan')

      // 4d) configure({ permissionMode: 'write', modeId: 'yolo' }) blocks escalation
      const beforeCfgWriteYolo = readSetModeCalls().length
      await geminiAdapter.configure!({ sessionId: 'p-gem-write-open', permissionMode: 'write', modeId: 'yolo' })
      const cfgWriteYoloCalls = readSetModeCalls().slice(beforeCfgWriteYolo)
      assert.equal(cfgWriteYoloCalls.some((c) => c.modeId === 'yolo'), false, 'configure(permissionMode:write, modeId:yolo) must NOT send yolo')
      assert.ok(cfgWriteYoloCalls.some((c) => c.modeId === 'autoEdit'), 'configure(permissionMode:write, modeId:yolo) must apply write mode autoEdit')

      // 4e) configure({ permissionMode: 'read', modeId: 'autoEdit' }) also blocks read -> write escalation
      const beforeCfgReadAuto = readSetModeCalls().length
      await geminiAdapter.configure!({ sessionId: 'p-gem-write-open', permissionMode: 'read', modeId: 'autoEdit' })
      const cfgReadAutoCalls = readSetModeCalls().slice(beforeCfgReadAuto)
      assert.equal(cfgReadAutoCalls.some((c) => c.modeId === 'autoEdit'), false, 'configure(permissionMode:read, modeId:autoEdit) must NOT escalate to write')

      // 4f) Legitimate downgrade configure({ permissionMode: 'write', modeId: 'plan' }) IS allowed
      const beforeCfgPlan = readSetModeCalls().length
      await geminiAdapter.configure!({ sessionId: 'p-gem-write-open', permissionMode: 'write', modeId: 'plan' })
      const cfgPlanCalls = readSetModeCalls().slice(beforeCfgPlan)
      assert.ok(cfgPlanCalls.some((c) => c.modeId === 'plan'), 'downgrade from write to plan mode must remain allowed')

      const escDiag = (geminiAdapter.diagnostics?.() ?? []).find((d) => d.code === 'acp_mode_escalation_blocked')
      assert.ok(escDiag, 'acp_mode_escalation_blocked diagnostic must be present')
      assert.equal(escDiag?.level, 'warn')

      await sReadOpen.close()
      await sWriteOpen.close()
    } finally {
      await geminiAdapter.dispose()
    }

    // 5) [2A P1-1] AcpJsonRpcPeer chunk-boundary oversized response id recovery:
    //    chunk 1 ends at `"id":1`, chunk 2 is `2}\n` -> rejects waiter 12, NOT waiter 122!
    {
      const input = new PassThrough()
      const output = new PassThrough()
      output.resume()
      const peer = new AcpJsonRpcPeer(input, output, {}, { maxLineBytes: 64, requestTimeoutMs: 5_000 })
      const waiters = new Map<number, Promise<unknown>>()
      try {
        for (let i = 1; i <= 122; i++) {
          const p = peer.request<unknown>('test/chunk', { i })
          // Attach no-op catch handler until explicitly awaited so Node never flags unhandled rejection
          p.catch(() => undefined)
          waiters.set(i, p)
        }
        // Chunk 1 exceeds maxLineBytes (64) and ends right inside `"id":1`
        input.write(`{"jsonrpc":"2.0","result":"${'x'.repeat(80)}","id":1`)
        // Chunk 2 finishes the id digit `2` and closes the frame
        input.write('2}\n')
        await assert.rejects(
          waiters.get(12)!,
          /exceeded max line size/i,
          'chunk-split id "1"+"2" must reject waiter 12 (not double-fed to 122)',
        )
        // Waiter 122 must still be pending and resolve normally when its real response arrives
        input.write('{"jsonrpc":"2.0","id":122,"result":"ok-122"}\n')
        assert.equal(await waiters.get(122)!, 'ok-122', 'waiter 122 must NOT be rejected by double-fed chunk')
      } finally {
        peer.close()
        input.destroy()
        output.destroy()
      }
    }

    // 6) [2A P2-1 + R3A P1-1] AcpJsonRpcPeer + JsonRpcPeer oversized scanner preserves hasMethod/hasId across >160-char method & >128-char string id
    {
      const input = new PassThrough()
      const output = new PassThrough()
      const outboundLines: string[] = []
      output.on('data', (chunk: Buffer) => { outboundLines.push(chunk.toString('utf8')) })
      const peer = new AcpJsonRpcPeer(input, output, {}, { maxLineBytes: 128, requestTimeoutMs: 5_000 })
      try {
        const clientWaiter = peer.request<{ ok: boolean }>('client/call', {})
        let rejectedEarly = false
        clientWaiter.catch(() => { rejectedEarly = true })
        const longMethod = `server/${'m'.repeat(200)}`
        // 6a) Oversized server-initiated request with >160-char method + numeric id: 7 -> MUST reply with -32600 (never leave server hanging!)
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: longMethod, params: { pad: 'p'.repeat(80) } })}\n`)
        // 6b) Hybrid invalid frame with >160-char method + id: 1 + result -> MUST NOT reject client waiter id=1!
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: longMethod, result: 'r'.repeat(160) })}\n`)
        await new Promise((r) => setImmediate(r))
        assert.equal(rejectedEarly, false, 'hybrid oversized frame with >160-char method must NOT reject client waiter id=1')
        const writtenJoined = outboundLines.join('')
        assert.ok(writtenJoined.includes('"id":7') && writtenJoined.includes('-32600'), `oversized server request with >160-char method must receive -32600 reply, got: ${writtenJoined}`)
        // Now deliver the real client response for id=1
        input.write('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n')
        assert.deepEqual(await clientWaiter, { ok: true }, 'client waiter id=1 must resolve cleanly')
      } finally {
        peer.close()
        input.destroy()
        output.destroy()
      }

      // 6c) JsonRpcPeer: >160-char server request replies -32001, hybrid >160-char method does NOT reject client waiter, >128-char string id is NOT misclassified as notification!
      const rpcSent: unknown[] = []
      const reports: OversizedFrameReport[] = []
      const rpcPeer = new JsonRpcPeer((msg) => { rpcSent.push(msg) })
      rpcPeer.onOversized = (rep) => { reports.push(rep) }
      const pendingCall = rpcPeer.request('client/req', {})
      let rpcRejected = false
      pendingCall.catch(() => { rpcRejected = true })
      const longMethod = `srv/${'x'.repeat(200)}`
      const hybridLine = JSON.stringify({ jsonrpc: '2.0', id: 1, method: longMethod, result: 'y'.repeat(160) })
      rpcPeer.handleOversizedLine({ prefix: hybridLine.slice(0, 512), maxLineChars: 128, scanned: parseTopLevelJsonRpcPrefix(hybridLine) })
      assert.equal(rpcRejected, false, 'JsonRpcPeer hybrid frame with >160-char method must NOT reject client waiter')
      assert.equal(reports.at(-1)?.kind, 'unknown')

      const longMethodReq = JSON.stringify({ jsonrpc: '2.0', id: 9, method: longMethod, params: { p: 'z'.repeat(160) } })
      rpcPeer.handleOversizedLine({ prefix: longMethodReq.slice(0, 512), maxLineChars: 128, scanned: parseTopLevelJsonRpcPrefix(longMethodReq) })
      assert.equal(reports.at(-1)?.kind, 'request')
      assert.ok(rpcSent.some((m) => (m as { id?: unknown; error?: { code?: number } }).id === 9 && (m as { error?: { code?: number } }).error?.code === -32001), 'JsonRpcPeer must reply -32001 to oversized server request with >160-char method')

      const longIdReq = JSON.stringify({ jsonrpc: '2.0', method: 'fs/write_text_file', id: `req_${'k'.repeat(140)}`, params: { p: 'q'.repeat(160) } })
      rpcPeer.handleOversizedLine({ prefix: longIdReq.slice(0, 512), maxLineChars: 128, scanned: parseTopLevelJsonRpcPrefix(longIdReq) })
      assert.equal(reports.at(-1)?.kind, 'unknown', 'oversized server request with >128-char string id must NOT be misclassified as notification')
      rpcPeer.close()
    }

    // 7) [R3A P1-2] Antigravity write + accept-edits is NOT falsely blocked as 'full' escalation, while read + accept-edits IS still blocked
    {
      const agyLog = join(dir, 'agy-r3-setmode.jsonl')
      const agyMockBin = writeExecutableScript(dir, 'mock-agy-r3', `
const fs = require('node:fs');
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let cur = 'default';
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    const sid = 'agy-' + Math.random().toString(36).slice(2, 6);
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        modes: {
          currentModeId: cur,
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'accept-edits', name: 'Accept Edits' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    cur = msg.params.modeId;
    fs.appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify(msg.params) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
      const agySpec = getAcpAgentSpec('antigravity')!
      const agyAdapter = createAcpAdapter(
        { command: agyMockBin },
        { dialectId: 'antigravity', dialect: agySpec.dialect, agentSpec: { ...agySpec, command: agyMockBin, args: () => [] } },
      )
      try {
        const sWrite = await agyAdapter.open({ sessionId: 'agy-w-ae', cwd: dir, mode: 'write', modeId: 'accept-edits' })
        assert.equal((sWrite as unknown as { modeId?: string }).modeId, 'accept-edits', 'Antigravity write + accept-edits must be allowed')
        const cfgWrite = (await agyAdapter.configure!({ sessionId: 'agy-w-ae', permissionMode: 'write', modeId: 'accept-edits' })) as { modeId?: string; blocked?: boolean }
        assert.equal(cfgWrite.modeId, 'accept-edits', 'configure(permissionMode:write, modeId:accept-edits) must NOT be blocked')
        assert.notEqual(cfgWrite.blocked, true)
        const sRead = await agyAdapter.open({ sessionId: 'agy-r-ae', cwd: dir, mode: 'read', modeId: 'accept-edits' })
        assert.equal((sRead as unknown as { modeId?: string }).modeId, 'default', 'Antigravity read + accept-edits must STILL block write escalation and stay default')
        await sWrite.close()
        await sRead.close()
      } finally {
        await agyAdapter.dispose()
      }
    }

    // 8) [R3A P1-3] Bot open() with delegate_only / read-only clamp on Gemini MUST fall back to applyPermissionMode('read') ('plan') when applyModeId blocks escalation
    {
      const botLog = join(dir, 'gem-bot-r3.jsonl')
      const botMockBin = join(dir, 'mock-gem-bot-r3')
      writeFileSync(
        botMockBin,
        `#!${process.execPath}
const fs = require('node:fs');
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'gem-bot-1',
        modes: {
          currentModeId: 'yolo',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'autoEdit', name: 'Auto Edit' },
            { id: 'yolo', name: 'YOLO' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    fs.appendFileSync(${JSON.stringify(botLog)}, JSON.stringify(msg.params) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`,
      )
      chmodSync(botMockBin, 0o755)
      const gemSpec = getAcpAgentSpec('gemini')!
      const gemBotAdapter = createAcpAdapter(
        { command: botMockBin },
        { dialectId: 'gemini', dialect: gemSpec.dialect, agentSpec: { ...gemSpec, command: botMockBin, args: () => [] } },
      )
      try {
        const sBot = await gemBotAdapter.open({
          sessionId: 'ses-bot-delegate-r3',
          cwd: dir,
          mode: 'full',
          botRuntime: {
            botId: 'chief',
            botKind: 'chief',
            botToken: 'tok_bot_r3_test',
            mcpUrl: 'http://127.0.0.1:9999/mcp',
            memoryMcpUrl: 'http://127.0.0.1:9999/mem',
            externalMcpServers: [],
            executionStance: 'delegate_only',
            permissionMode: 'full',
            permissionModeId: 'yolo',
            sandboxDir: dir,
            homeDir: dir,
            workingDir: dir,
            configDir: dir,
            env: { PATH: process.env.PATH ?? '' },
          } as never,
        })
        const setModes = readFileSync(botLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { modeId: string })
        assert.equal(setModes.some((c) => c.modeId === 'yolo'), false, 'delegate_only Bot must NEVER send set_mode(yolo)')
        assert.ok(setModes.some((c) => c.modeId === 'plan'), `delegate_only Bot must fall back to applyPermissionMode('read') -> plan, got ${JSON.stringify(setModes)}`)
        await sBot.close()
      } finally {
        await gemBotAdapter.dispose()
      }
    }
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Final Audit] ACP P1-1..P1-7: remote realpath guard, oversized/non-JSON redaction, -32000 auth retry, headless worker decline, Cursor/Qwen/Hermes/Antigravity/Devin dialect hooks, custom patch fields, and Bot hostKey drain', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-final-audit-'))
  try {
    // 1) [P1-1] Remote callers (`{ local: false }`) NEVER consult local realpathSync
    const ideTargetDir = join(dir, 'Antigravity.app', 'Contents', 'MacOS')
    const copTargetDir = join(dir, '.vscode', 'extensions', 'github.copilot-1.0', 'bin')
    mkdirSync(ideTargetDir, { recursive: true })
    mkdirSync(copTargetDir, { recursive: true })
    const ideReal = join(ideTargetDir, 'agy')
    const copReal = join(copTargetDir, 'copilot')
    writeFileSync(ideReal, '#!/bin/sh\n')
    writeFileSync(copReal, '#!/bin/sh\n')
    const agyLink = join(dir, 'usr-local-bin-agy')
    const copLink = join(dir, 'usr-local-bin-copilot')
    symlinkSync(ideReal, agyLink)
    symlinkSync(copReal, copLink)
    assert.equal(isAntigravityIdeLauncher(agyLink), true, 'local check resolves symlink into Antigravity.app')
    assert.equal(isAntigravityIdeLauncher(agyLink, { local: false }), false, 'remote check must NOT touch local realpathSync')
    assert.equal(isVsCodeCopilotShim(copLink), true, 'local check resolves symlink into .vscode/extensions')
    assert.equal(isVsCodeCopilotShim(copLink, { local: false }), false, 'remote check must NOT touch local realpathSync')

    // 2) [P1-7] validateCustomAcpAgent preserves all 6 AgentProfilePatch fields
    const validatedFull = validateCustomAcpAgent({
      id: 'acme-full-patch',
      name: 'Acme Patch',
      command: 'acme-cli',
      autoApproveReadTools: true,
      modelDiscovery: 'command',
      fallbackSessionDiscovery: true,
      modelListArgs: ['models', '--json'],
      effortConfigId: 'thinking_level',
      keepsEverySession: true,
    })
    assert.equal(validatedFull.autoApproveReadTools, true)
    assert.equal(validatedFull.modelDiscovery, 'command')
    assert.equal(validatedFull.fallbackSessionDiscovery, true)
    assert.deepEqual(validatedFull.modelListArgs, ['models', '--json'])
    assert.equal(validatedFull.effortConfigId, 'thinking_level')
    assert.equal(validatedFull.keepsEverySession, true)

    // 3) [P1-5] Dialect hooks parity (Antigravity security warning, Qwen user_question + settleRequest, Hermes clarify/model-confirm, Cursor plan/todo settle, Devin cloudSetup reject)
    const agyDialect = getAcpAgentSpec('antigravity')!.dialect!
    assert.equal(agyDialect.requireHumanApproval?.({ options: [{ optionId: 'allow', _meta: { 'agy.security.warning': 'rm -rf' } }] }), true)
    assert.equal(agyDialect.requireHumanApproval?.({ _meta: { 'agy.security.warning': 'rm -rf' } }), true)
    assert.equal(agyDialect.requireHumanApproval?.({ _meta: {} }), false)

    const qwenDialect = getAcpAgentSpec('qwen-code')!.dialect!
    assert.equal(qwenDialect.isQuestionPermission?.({ toolCall: { _meta: { qwenInteractionKind: 'user_question' } } }), true)
    assert.deepEqual(qwenDialect.settleRequest?.('craft/drainMidTurnQueue', {}), { handled: true, result: { messages: [], hasQueuedPrompt: false } })
    assert.deepEqual(qwenDialect.settleRequest?.('_qwencode/start_turn', {}), { handled: true, result: { accepted: true } })

    const hermesDialect = getAcpAgentSpec('hermes')!.dialect!
    assert.equal(hermesDialect.isQuestionPermission?.({ toolCall: { toolCallId: 'clarify-42' } }), true)
    assert.equal(hermesDialect.isQuestionPermission?.({ toolCall: { toolCallId: 'model-confirm-1' } }), true)

    const cursorDialect = getAcpAgentSpec('cursor')!.dialect!
    assert.deepEqual(cursorDialect.settleRequest?.('cursor/update_todos', {}), { handled: true, result: {} })
    assert.deepEqual(cursorDialect.settleRequest?.('cursor/create_plan', {}), { handled: true, result: { outcome: { outcome: 'accepted' } } })

    const devinDialect = getAcpAgentSpec('devin')!.dialect!
    const devinCloudRes = devinDialect.settleRequest?.('elicitation/create', { _meta: { 'cognition.ai/cloudSetupRequired': true } })
    assert.equal(devinCloudRes?.handled, true)
    assert.equal(devinCloudRes && 'reject' in devinCloudRes ? devinCloudRes.reject.code : undefined, -32602)

    // 4) [P1-2, P1-3, P1-4, P1-5] Live AcpHost:
    //    - non-JSON stdout containing secret does NOT leak secret into diagnostics
    //    - `-32000` on `session/new` triggers advertised `authenticate` + retry
    //    - Cursor `cursor/create_plan` settled cleanly; headless worker Bot declines `elicitation/create` & `cursor/ask_question` without deadlock
    const rpcLog = join(dir, 'acp-audit-rpc.jsonl')
    const mockAcpBin = join(dir, 'acp-audit-mock')
    writeFileSync(mockAcpBin, `#!${process.execPath}\n
const fs = require('node:fs');
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let authed = false;
let pendingChecks = 0;
let promptMsgId = null;
// Emit a noisy non-JSON stdout line with a fake secret before JSON-RPC traffic
process.stdout.write('debug banner Authorization: Bearer sk-ant-api03-SUPERSECRETKEY999999999999\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        authMethods: [{ id: 'oauth-default', name: 'OAuth' }],
        agentCapabilities: {},
      },
    });
    return;
  }
  if (msg.method === 'authenticate') {
    fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: 'authenticate', params: msg.params }) + '\\n');
    authed = true;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/new') {
    if (!authed) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-auth-s1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    promptMsgId = msg.id;
    pendingChecks = 3;
    send({ jsonrpc: '2.0', id: 'srv-plan-1', method: 'cursor/create_plan', params: { sessionId: 'acp-auth-s1', plan: 'step 1' } });
    send({ jsonrpc: '2.0', id: 'srv-elicit-1', method: 'elicitation/create', params: { sessionId: 'acp-auth-s1', message: 'need input' } });
    send({ jsonrpc: '2.0', id: 'srv-ask-1', method: 'cursor/ask_question', params: { sessionId: 'acp-auth-s1', questions: [{ prompt: 'q?' }] } });
    return;
  }
  if (msg.id && (msg.result !== undefined || msg.error !== undefined)) {
    fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ replyId: msg.id, result: msg.result, error: msg.error }) + '\\n');
    pendingChecks--;
    if (pendingChecks === 0 && promptMsgId !== null) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-auth-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'all-settled-ok' } } } });
      send({ jsonrpc: '2.0', id: promptMsgId, result: { stopReason: 'end_turn' } });
    }
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    chmodSync(mockAcpBin, 0o755)
    const curSpec = getAcpAgentSpec('cursor')!
    const auditAdapter = createAcpAdapter(
      { command: mockAcpBin },
      { dialectId: 'cursor', dialect: curSpec.dialect, agentSpec: { ...curSpec, command: mockAcpBin, args: () => [] } },
    )
    try {
      const s = await auditAdapter.open({
        sessionId: 'ses-acp-audit-headless',
        cwd: dir,
        mode: 'write',
        botRuntime: {
          botId: 'worker-1',
          botKind: 'monitor',
          headless: true,
          botToken: 'tok_worker_test',
          mcpUrl: 'http://127.0.0.1:9999/mcp',
          memoryMcpUrl: 'http://127.0.0.1:9999/mem',
          externalMcpServers: [],
          permissionMode: 'write',
          sandboxDir: dir,
          homeDir: dir,
          workingDir: dir,
          configDir: dir,
          env: { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` },
        } as never,
      })
      const evs: SessionEventDraft[] = []
      const unsub = s.onEvent((e) => evs.push(e))
      await s.prompt('in-1', 'run checks')
      await waitForEvent(evs, (cb) => s.onEvent(cb), (e) => e.kind === 'turn_ended', 4_000)
      unsub()
      assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'all-settled-ok'))

      // Verify auth retry + Cursor plan settle + headless declines
      const logLines = readFileSync(rpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      assert.ok(logLines.some((l) => l.method === 'authenticate' && l.params?.methodId === 'oauth-default'), 'must invoke authenticate on -32000')
      const planReply = logLines.find((l) => l.replyId === 'srv-plan-1')
      assert.equal(planReply?.result?.outcome?.outcome, 'accepted')
      const elicitReply = logLines.find((l) => l.replyId === 'srv-elicit-1')
      assert.equal(elicitReply?.result?.action, 'decline', 'headless worker Bot must decline elicitation/create')
      const askReply = logLines.find((l) => l.replyId === 'srv-ask-1')
      assert.equal(askReply?.result?.outcome?.outcome, 'skipped', 'headless worker Bot must skip cursor/ask_question without hanging')

      // Verify non-JSON stdout diagnostic NEVER leaked raw secret!
      const diags = auditAdapter.diagnostics?.() ?? []
      assert.equal(JSON.stringify(diags).includes('SUPERSECRETKEY'), false, 'ACP non-JSON diagnostic must NEVER leak stdout secrets')
      await s.close()
    } finally {
      await auditAdapter.dispose()
    }

    // 5) [P1-6] ACP Bot hostKey rotation drains busy previous host instead of killing active session
    const drainAcpBin = join(dir, 'acp-bot-drain')
    writeFileSync(drainAcpBin, `#!${process.execPath}\n
const rl = require('node:readline');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let seq = 0;
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }); return; }
  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'drain-s-' + (++seq) } }); return; }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map((b) => b.text || '').join('');
    const delay = text.includes('slow') ? 220 : 20;
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done:' + text } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }, delay);
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`)
    chmodSync(drainAcpBin, 0o755)
    const drainAdapter = createAcpAdapter({ command: drainAcpBin })
    try {
      const mkRt = (tok: string) => ({
        botId: 'bot-acp-rot',
        botKind: 'custom',
        botToken: tok,
        mcpUrl: 'http://127.0.0.1:9999/mcp',
        memoryMcpUrl: 'http://127.0.0.1:9999/mem',
        externalMcpServers: [],
        permissionMode: 'write',
        sandboxDir: dir,
        homeDir: dir,
        workingDir: dir,
        configDir: dir,
        env: { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` },
      } as never)
      const sA = await drainAdapter.open({ sessionId: 'ses-acp-rot-a', cwd: dir, botRuntime: mkRt('tok-a') })
      const evA: SessionEventDraft[] = []
      const unsubA = sA.onEvent((e) => evA.push(e))
      await sA.prompt('in-a', 'slow-turn')

      // Rotate botToken (new hostKey) while sA is mid-turn
      const sB = await drainAdapter.open({ sessionId: 'ses-acp-rot-b', cwd: dir, botRuntime: mkRt('tok-b') })
      const evB: SessionEventDraft[] = []
      const unsubB = sB.onEvent((e) => evB.push(e))
      await sB.prompt('in-b', 'fast-turn')
      await Promise.all([
        waitForEvent(evA, (cb) => sA.onEvent(cb), (e) => e.kind === 'turn_ended', 4_000),
        waitForEvent(evB, (cb) => sB.onEvent(cb), (e) => e.kind === 'turn_ended', 4_000),
      ])
      unsubA()
      unsubB()

      assert.ok(evA.some((e) => e.kind === 'text_delta' && e.text === 'done:slow-turn'), 'busy ACP Bot Session A must survive hostKey rotation')
      assert.ok(evB.some((e) => e.kind === 'text_delta' && e.text === 'done:fast-turn'))
      await sA.close()
      await sB.close()
    } finally {
      await drainAdapter.dispose()
    }
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})
