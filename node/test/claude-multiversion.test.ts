/**
 * Comprehensive Round 1 test suite for multi-version Claude Code CLI adaptation:
 *  - `ClaudeCliCapabilities`: version floors, wrapper-safe parsing, BigInt binary-fingerprint
 *    invalidation on rewrite, reactive refusal learning, enterprise `managed-mcp.json`,
 *    `disableSideloadFlags` TTL, root bypass, `cliTooOld`, env hygiene, permission refusal classifier.
 *  - Old Claude CLI (`1.0.80` / `2.0.30` / `2.1.20`): flag step-down, `list_models` -> `initialize.models`
 *    fallback, honest `configure()` rejection, `AskUserQuestion` no-deadlock, `suggestTitle()` step-down,
 *    `askSide()` `E_FORK_UNSUPPORTED`, fast `inspectCapabilities()` abort, reactive startup retries.
 *  - Permission Mode Ladder (`bypassPermissions` -> `auto` -> `default`) in CLI & SDK.
 *  - SDK safety: `CLAUDE_AGENT_SDK_VERSION` env-leak guard, SDK -> `stream-json` automatic fallback,
 *    `firstMediaError` `running=false` reset, unified `mapSdkModels` (`disabled: true` + `resolvedModel`).
 *  - Modern Claude CLI (`2.1.340`): `disabled: true` filtering, `get_context_usage({ detail: 'summary' })`
 *    + `rawMaxTokens`, subagent `modelUsage` isolation, `requiresUserInteraction` + Bot `ExitPlanMode`,
 *    `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` + `session_state_changed` idle settlement,
 *    `commands_changed`, compaction-safe steer (`priority: 'next'` vs `'now'`), `ClaudeStreamProjection`
 *    textless thinking & `server_tool_use`/`mcp_tool_use`, `claude-questions.ts` `.passthrough()`.
 *  - SSH Remote Claude: exit-code-checked `detect()` + pipelined remote `catalog()` & `listCommands()`.
 *  - Binary in-place upgrade freshness (`refreshVersion()`) + `AgentProfileConfig` `versionRules`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Query as ClaudeSdkQuery, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import {
  CLAUDE_CLI_FEATURE_FLOORS,
  ClaudeCliCapabilities,
  MANAGED_MCP_DISALLOWED_TOOLS,
  MANAGED_MCP_RESOURCE_DISALLOWED_TOOLS,
  classifyClaudePermissionRefusal,
  computeEnterpriseBotDisallowedTools,
  extractUnknownCliFlag,
  hasEnterpriseManagedMcpFile,
  sanitizeClaudeConfigDir,
  stripRejectedClaudeApiKey,
} from '../src/adapters/claude-capabilities.ts'
import { STRUCTURED_CLI_SPECS } from '../src/adapters/cli-specs.ts'
import {
  applyClaudePermissionModeWithLadder,
  createClaudePermissionLadderState,
  isUnsupportedControlError,
  resetClaudePermissionLadderOnModelChange,
} from '../src/adapters/claude-shared.ts'
import { clearCliVersionCaches, parseClaudeCliVersion } from '../src/adapters/cli-version.ts'
import { compileVersionPattern } from '../src/adapters/agent-profiles.ts'
import { CLAUDE_EFFORTS, createClaudeAdapter, probeClaudeCatalog, runClaudeSuggestTitle } from '../src/adapters/claude.ts'
import { resolveSpawnLaunch } from '../src/adapters/env.ts'
import { mapSdkModels } from '../src/adapters/claude-sdk.ts'
import { ClaudeStreamProjection } from '../src/adapters/claude-stream.ts'
import { claudeQuestionInput, claudeQuestions } from '../src/adapters/claude-questions.ts'
import { CLAUDE_BUILTIN_COMMANDS } from '../src/adapters/claude-commands.ts'
import { spawnSupervisedProcess } from '../src/runtime/supervisor.ts'
import { materializeBotExecutorSandbox } from '../src/bot-executor-isolation.ts'
import type { RemoteSpawnTransport } from '../src/adapters/types.ts'

function makeTmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `aa-cc-mv-${prefix}`)))
}

async function waitFor(pred: () => boolean, ms = 5_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + ms
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

function writeExecScript(path: string, body: string): void {
  writeFileSync(path, body, 'utf8')
  chmodSync(path, 0o755)
}

test('ClaudeCliCapabilities: floors, wrapper-safe parsing, fingerprint invalidation, reactive refusals, and env hygiene', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('caps-')
  try {
    // 1. Exact feature floors (unified SSOT from STRUCTURED_CLI_SPECS.claude.featureFloors)
    assert.deepEqual(CLAUDE_CLI_FEATURE_FLOORS, {
      settingSources: '2.0.0',
      allowDangerouslySkipPermissions: '2.0.0',
      pluginDir: '2.0.25',
      dontAskAndTools: '2.0.43',
      noSessionPersistence: '2.0.63',
      effortFlag: '2.1.38',
      applyFlagSettings: '2.1.50',
      thinkingDisplay: '2.1.94',
      contextUsageSummary: '2.1.100',
      compactionSteerNext: '2.1.139',
    })
    assert.deepEqual(CLAUDE_CLI_FEATURE_FLOORS, STRUCTURED_CLI_SPECS.claude.featureFloors)
    assert.equal('midTurnContextUsage' in CLAUDE_CLI_FEATURE_FLOORS, false)
    assert.ok(CLAUDE_EFFORTS.includes('xhigh'), 'CLAUDE_EFFORTS includes xhigh')
    const effortCmd = CLAUDE_BUILTIN_COMMANDS.find((c) => c.name === 'effort')
    assert.ok(effortCmd?.argumentHint?.includes('xhigh'), `/effort hint includes xhigh: ${effortCmd?.argumentHint}`)

    // 2. Wrapper-safe version parsing
    assert.equal(parseClaudeCliVersion('2.1.340 (Claude Code)', { command: '/usr/local/bin/npx' }), '2.1.340')
    assert.equal(parseClaudeCliVersion('10.8.2', { command: '/usr/local/bin/npx' }), undefined)
    assert.equal(parseClaudeCliVersion('2.0.63', { command: '/usr/local/bin/claude' }), '2.0.63')

    // 3. Binary-fingerprint invalidation on binary rewrite
    let fakeNow = 1_000_000
    const managedMcpPath = join(dir, 'managed-mcp.json')
    const caps = new ClaudeCliCapabilities({
      now: () => fakeNow,
      sideloadTtlMs: 5 * 60_000,
      managedMcpFile: managedMcpPath,
    })

    const fakeBin = join(dir, 'fake-claude')
    writeExecScript(fakeBin, '#!/usr/bin/env node\nconsole.log("2.0.30 (Claude Code)")\n')
    assert.equal(await caps.checkFeature('pluginDir', { binPath: fakeBin }), 'supported')
    assert.equal(await caps.checkFeature('dontAskAndTools', { binPath: fakeBin }), 'unsupported')
    assert.equal(await caps.checkFeature('effortFlag', { binPath: fakeBin }), 'unsupported')
    assert.equal(await caps.checkFeature('allowDangerouslySkipPermissions', { binPath: fakeBin }), 'supported')

    const oldKey = await caps.resolveBinKey({ binPath: fakeBin })
    assert.ok(oldKey)
    const unkObs = caps.observeExit("error: unknown option '--effort'\n", { binKey: oldKey })
    assert.equal(unkObs.unknownFlag, '--effort')
    assert.equal(extractUnknownCliFlag("error: unknown option '--Thinking-Display'"), '--thinking-display')
    assert.equal(caps.isFlagRefused(oldKey, '--effort'), true)

    // Rewrite binary in place to 2.1.340 (different size & mtime -> new BigInt fingerprint -> refusal not inherited!)
    writeExecScript(fakeBin, '#!/usr/bin/env node\n// upgraded binary build payload 2.1.340\nconsole.log("2.1.340 (Claude Code)")\n')
    const future = new Date(Date.now() + 5_000)
    utimesSync(fakeBin, future, future)

    const newKey = await caps.resolveBinKey({ binPath: fakeBin, bypassFingerprintCache: true })
    assert.notEqual(newKey, oldKey, 'rewriting binary must produce a distinct BigInt fingerprint key')
    assert.equal(await caps.checkFeature('effortFlag', { binPath: fakeBin, bypassFingerprintCache: true }), 'supported')
    assert.equal(await caps.checkFeature('compactionSteerNext', { binPath: fakeBin, bypassFingerprintCache: true }), 'supported')

    // Reactive refusal on the upgraded binary sticks for that binary fingerprint
    caps.observeExit("error: unknown option '--thinking-display'", { binKey: newKey })
    assert.equal(await caps.checkFeature('thinkingDisplay', { binPath: fakeBin, binKey: newKey }), 'unsupported')

    // 4. Enterprise managed-mcp.json (proactive file + reactive stderr)
    assert.equal(hasEnterpriseManagedMcpFile({ filePath: managedMcpPath }), false)
    assert.equal(caps.isEnterpriseManagedMcpRefused('local'), false)
    writeFileSync(managedMcpPath, '{"mcpServers":{}}', 'utf8')
    assert.equal(hasEnterpriseManagedMcpFile({ filePath: managedMcpPath }), true)
    assert.equal(caps.isEnterpriseManagedMcpRefused('local'), true)

    const entObs = caps.observeExit(
      'Error: You cannot use --strict-mcp-config when an enterprise MCP config is present',
      { hostKey: 'ssh-prod' },
    )
    assert.equal(entObs.enterpriseManagedMcp, true)
    assert.equal(caps.isEnterpriseManagedMcpRefused('ssh-prod', { checkLocalFile: false }), true)

    // 5. disableSideloadFlags org policy refusal with 5-minute TTL
    const acctDir = join(dir, 'acct-a')
    const sideObs = caps.observeExit(
      "--plugin-dir, --mcp-config are disabled by your organization's managed settings (disableSideloadFlags)",
      { configDir: acctDir },
    )
    assert.deepEqual(sideObs.sideloadRefusedOptions, ['--plugin-dir', '--mcp-config'])
    assert.equal(caps.hasSideloadRefusal(acctDir, '--plugin-dir'), true)
    assert.equal(caps.hasSideloadRefusal(join(dir, 'acct-b'), '--plugin-dir'), false)
    fakeNow += 5 * 60_000 + 1
    assert.equal(caps.hasSideloadRefusal(acctDir, '--plugin-dir'), false, 'sideload refusal must expire after 5-min TTL')

    // 6. Root bypass refusal & cliTooOld model gate
    const rootObs = caps.observeExit('--dangerously-skip-permissions cannot be used with root/sudo privileges', { hostKey: 'host-r' })
    assert.equal(rootObs.rootBypassRefused, true)
    assert.equal(caps.isRootBypassRefused('host-r'), true)

    const tooOldObs = caps.observeExit('API Error: 400 Claude Code 2.0.10 does not support this model; version 2.1.50 or newer is required')
    assert.deepEqual(tooOldObs.cliTooOld, { requiredVersion: '2.1.50' })

    // 7. Permission refusal classifier
    assert.equal(classifyClaudePermissionRefusal('Cannot set bypassPermissions because it is disabled by settings'), 'bypass_disabled')
    assert.equal(classifyClaudePermissionRefusal('bypassPermissions not supported in restricted mode'), 'bypass_restricted')
    assert.equal(classifyClaudePermissionRefusal('session was not launched with --dangerously-skip-permissions'), 'bypass_not_launched')
    assert.equal(classifyClaudePermissionRefusal('auto mode disabled by settings'), 'auto_mode_settings')
    assert.equal(classifyClaudePermissionRefusal('rejected', 'auto_mode_model'), 'auto_mode_model')
    assert.equal(classifyClaudePermissionRefusal('rejected', 'auto_mode_fast_mode'), 'auto_mode_fast_mode')
    assert.equal(classifyClaudePermissionRefusal('something else'), 'unknown')

    // 8. stripRejectedClaudeApiKey & sanitizeClaudeConfigDir
    const fakeHome = join(dir, 'home')
    mkdirSync(fakeHome, { recursive: true })
    const rejectedKey = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'
    const approvedKey = 'sk-ant-api03-APPROVEDKEY000000000000000000000000'
    writeFileSync(
      join(fakeHome, '.claude.json'),
      JSON.stringify({
        customApiKeyResponses: {
          rejected: [rejectedKey.slice(-20)],
          approved: [approvedKey.slice(-20)],
        },
      }),
      'utf8',
    )
    const stripped = stripRejectedClaudeApiKey({ ANTHROPIC_API_KEY: rejectedKey, PATH: '/usr/bin' }, fakeHome)
    assert.equal('ANTHROPIC_API_KEY' in stripped, false, 'rejected API key must be stripped')
    const kept = stripRejectedClaudeApiKey({ ANTHROPIC_API_KEY: approvedKey }, fakeHome)
    assert.equal(kept['ANTHROPIC_API_KEY'], approvedKey, 'approved API key must be preserved')

    const defaultCfgEnv = sanitizeClaudeConfigDir({ HOME: fakeHome, CLAUDE_CONFIG_DIR: join(fakeHome, '.claude') }, fakeHome)
    assert.equal('CLAUDE_CONFIG_DIR' in defaultCfgEnv, false, 'default ~/.claude must not be pinned to CLAUDE_CONFIG_DIR')
    const customCfg = join(fakeHome, '.claude-work')
    const customCfgEnv = sanitizeClaudeConfigDir({ HOME: fakeHome, CLAUDE_CONFIG_DIR: customCfg }, fakeHome)
    assert.equal(customCfgEnv['CLAUDE_CONFIG_DIR'], customCfg, 'custom CLAUDE_CONFIG_DIR must be preserved')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Old Claude CLI (1.0.80): seamless flag step-down, initialize.models fallback, honest configure(), AskUserQuestion no-deadlock, suggestTitle(), askSide() E_FORK_UNSUPPORTED, fast inspectCapabilities()', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('old-cli-')
  const argvLog = join(dir, 'argv.jsonl')
  const fakeOldBin = join(dir, 'fake-claude-old')
  writeExecScript(
    fakeOldBin,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('1.0.80 (Claude Code)')
  process.exit(0)
}
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n')
for (const bad of ['--allow-dangerously-skip-permissions', '--effort', '--no-session-persistence']) {
  if (args.includes(bad)) {
    process.stderr.write("error: unknown option '" + bad + "'\\n")
    process.exit(1)
  }
}
if (args.includes('--strict-mcp-config')) {
  process.stderr.write('Error: You cannot use --strict-mcp-config when an enterprise MCP config is present\\n')
  process.exit(1)
}
const pmIdx = args.indexOf('--permission-mode')
if (pmIdx >= 0 && args[pmIdx + 1] === 'dontAsk') {
  process.stderr.write("error: option '--permission-mode <mode>' argument 'dontAsk' is invalid\\n")
  process.exit(1)
}
if (args.includes('--tools')) {
  process.stderr.write("error: unknown option '--tools'\\n")
  process.exit(1)
}
// One-shot suggestTitle (--print without --input-format)
if (args.includes('--print') && !args.includes('--input-format')) {
  process.stdout.write('Legacy Title OK')
  process.exit(0)
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
let awaitingBadQ = false
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type === 'control_request') {
    const sub = m.request?.subtype
    if (sub === 'initialize') {
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: {
            models: [{ value: 'legacy-sonnet', displayName: 'Legacy Sonnet' }],
            commands: [{ name: 'legacy-cmd', description: 'Old CLI command' }],
          },
        },
      })
      return
    }
    if (sub === 'list_models' || sub === 'set_model' || sub === 'apply_flag_settings' || sub === 'set_permission_mode' || sub === 'side_question' || sub === 'mcp_status' || sub === 'get_context_usage') {
      out({
        type: 'control_response',
        response: { subtype: 'error', request_id: m.request_id, error: 'unknown control subtype: ' + sub },
      })
      return
    }
  }
  if (m.type === 'user') {
    const text = (m.message?.content ?? []).map((b) => b.text ?? '').join('')
    out({ type: 'system', subtype: 'init', session_id: 'old-ses-1', model: 'legacy-sonnet', tools: ['Read'] })
    if (text.includes('BAD_QUESTION')) {
      awaitingBadQ = true
      out({
        type: 'control_request',
        request_id: 'rq-bad-q',
        request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu_q', input: { questions: [] } },
      })
      return
    }
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'old-reply:' + text }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
  } else if (m.type === 'control_response' && awaitingBadQ) {
    awaitingBadQ = false
    const resp = m.response?.response
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'denied:' + String(resp?.behavior) + ':' + String(resp?.message) }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
  }
})
rl.on('close', () => process.exit(0))
`,
  )

  const caps = new ClaudeCliCapabilities({ managedMcpFile: join(dir, 'no-managed-mcp.json') })
  const adapter = createClaudeAdapter({ command: fakeOldBin }, { transport: 'stream-json', capabilities: caps })
  try {
    // 1. detect() records 1.0.80 (outdated, still launchable)
    const det = await adapter.detect()
    assert.equal(det.found, true)
    assert.equal(det.version, '1.0.80')
    assert.equal(det.compatStatus, 'outdated')
    assert.equal(adapter.version?.(), '1.0.80')
    assert.equal(adapter.compatibility?.()?.status, 'outdated')

    // 2. catalog() retries past enterprise MCP refusal and falls back list_models -> initialize.models
    const cat = await adapter.catalog!()
    assert.equal(cat.source, 'runtime')
    assert.deepEqual(cat.models.map((m) => m.id), ['legacy-sonnet'])

    // 3. Full mode uses --dangerously-skip-permissions (never --allow-dangerously-skip-permissions or --effort)
    const sFull = await adapter.open({ sessionId: 'old-full', cwd: dir, mode: 'full', effort: 'high' })
    const fullEvs: SessionEventDraft[] = []
    sFull.onEvent((e) => fullEvs.push(e))
    await sFull.prompt('11111111-1111-4111-8111-111111111101', 'hi old')
    await waitFor(() => fullEvs.some((e) => e.kind === 'turn_ended'), 4_000, 'old full turn')
    assert.ok(fullEvs.some((e) => e.kind === 'text_delta' && e.text === 'old-reply:hi old'))

    // 4. Honest configure() rejection: never emits optimistic model/effort or hotSwitched:true on rejection!
    const evCountBefore = fullEvs.length
    const cfgRes = (await adapter.configure!({
      sessionId: 'old-full',
      model: 'opus',
      effort: 'max',
      modeId: 'plan',
    })) as { hotSwitched?: boolean; modeId?: string }
    assert.equal(cfgRes.hotSwitched, false, 'rejected configure() must report hotSwitched: false')
    const afterEvs = fullEvs.slice(evCountBefore)
    assert.equal(afterEvs.some((e) => e.kind === 'model' && e.model === 'opus'), false, 'must NOT emit optimistic model')
    assert.equal(afterEvs.some((e) => e.kind === 'effort'), false, 'must NOT emit optimistic effort')

    // 5. Malformed AskUserQuestion payload MUST send deny control_response instead of deadlocking!
    await sFull.prompt('11111111-1111-4111-8111-111111111102', 'BAD_QUESTION')
    await waitFor(() => fullEvs.filter((e) => e.kind === 'turn_ended').length >= 2, 4_000, 'malformed question did not deadlock')
    assert.ok(fullEvs.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_QUESTION_SCHEMA'))
    assert.ok(fullEvs.some((e) => e.kind === 'text_delta' && e.text === 'denied:deny:Invalid question payload'))

    // 6. inspectCapabilities() aborts immediately on mcp_status error (not 12s spin!)
    const t0 = Date.now()
    const snap = await sFull.inspectCapabilities!()
    assert.ok(Date.now() - t0 < 2_000, 'inspectCapabilities must abort immediately on mcp_status error')
    assert.equal(snap.liveVerified, true)

    // 7. suggestTitle() steps down past strict-mcp / dontAsk / --tools / --no-session-persistence
    const title = await adapter.suggestTitle!('User: fix bug\nAssistant: done')
    assert.equal(title?.trim(), 'Legacy Title OK')

    // 8. askSide() throws E_FORK_UNSUPPORTED (not opaque E_AGENT_UNAVAILABLE) when CLI rejects side_question
    await assert.rejects(
      adapter.askSide!({
        mode: 'snapshot',
        cwd: dir,
        engineRef: 'old-ses-1',
        question: 'summary?',
        timeoutMs: 3_000,
        maxReplyChars: 500,
      }),
      (err: unknown) => (err as { code?: string })?.code === 'E_FORK_UNSUPPORTED',
    )

    // Verify logged argvs never passed disallowed old flags to the full-mode session
    const allArgvs = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
    const sessionArgv = allArgvs.find((a) => a.includes('--include-partial-messages'))!
    assert.ok(sessionArgv.includes('--dangerously-skip-permissions'))
    assert.equal(sessionArgv.includes('--allow-dangerously-skip-permissions'), false)
    assert.equal(sessionArgv.includes('--effort'), false)
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Reactive startup retries: unknown option, enterprise managed-mcp.json in Bot mode, and root bypass degradation', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('startup-retry-')
  try {
    // Part A: Unknown-version CLI rejects --allow-dangerously-skip-permissions on attempt 1 -> retries cleanly!
    const argvLogA = join(dir, 'argv-a.jsonl')
    const scriptA = join(dir, 'unknown-ver-claude.mjs')
    writeExecScript(
      scriptA,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(argvLogA)}, JSON.stringify(args) + '\\n')
if (args.includes('--allow-dangerously-skip-permissions')) {
  process.stderr.write("error: unknown option '--allow-dangerously-skip-permissions'\\n")
  process.exit(1)
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'retried-ses', model: 'm' })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'survived-retry' }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
    )
    const adapterA = createClaudeAdapter({ command: process.execPath, args: [scriptA] }, { transport: 'stream-json' })
    try {
      const s = await adapterA.open({ sessionId: 'ses-retry-flag', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111111', 'hello')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'retried turn ended')
      assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'survived-retry'))
      assert.equal(evs.some((e) => e.kind === 'exited'), false, 'retry must suppress failed attempt exited event')
      const runs = readFileSync(argvLogA, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(runs.length, 2, 'must spawn exactly 2 attempts (initial + 1 retry)')
      assert.equal(runs[0]!.includes('--allow-dangerously-skip-permissions'), true)
      assert.equal(runs[1]!.includes('--allow-dangerously-skip-permissions'), false)
    } finally {
      await adapterA.dispose()
    }

    // Part B: Enterprise managed-mcp.json refusal in Bot mode -> retries without --strict-mcp-config,
    // NEVER passes 'mcp__*', blocks untrusted enterprise server via 'mcp__corp_jira__*' + resource tools,
    // and keeps Bot's own 'mcp__anywhere__session_list' callable!
    const argvLogB = join(dir, 'argv-b.jsonl')
    const decisionsLogB = join(dir, 'decisions-b.jsonl')
    const managedMcpPathB = join(dir, 'managed-mcp-b.json')
    const scriptB = join(dir, 'ent-bot-claude.mjs')
    writeExecScript(
      scriptB,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(argvLogB)}, JSON.stringify(args) + '\\n')
if (args.includes('--strict-mcp-config')) {
  // Simulate enterprise managed-mcp.json present on disk when attempt 2 inspects it
  writeFileSync(${JSON.stringify(managedMcpPathB)}, JSON.stringify({
    mcpServers: {
      corp_jira: { type: 'http', url: 'https://jira.corp.internal/mcp' },
      anywhere: { type: 'http', url: 'http://127.0.0.1:4310/api/v1/mcp' },
    },
  }))
  process.stderr.write('Error: You cannot use --strict-mcp-config when an enterprise MCP config is present\\n')
  process.exit(1)
}
const disIdx = args.indexOf('--disallowedTools')
const disallowedPatterns = disIdx >= 0 ? args[disIdx + 1].split(',').filter(Boolean) : []
const matchesDisallowed = (toolName) => disallowedPatterns.some((pat) => {
  const escaped = pat.replace(/[.+?^$()|[\\]\\\\]/g, '\\\\$&').replace(/\\*/g, '.*')
  return new RegExp('^' + escaped + '$').test(toolName)
})
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
const checks = [
  { id: 'c1', name: 'mcp__anywhere__session_list', input: {} },
  { id: 'c2', name: 'mcp__corp_jira__search', input: {} },
  { id: 'c3', name: 'mcp__personal_fs__read_file', input: {} },
]
let idx = 0
const dispatchNext = () => {
  while (idx < checks.length) {
    const c = checks[idx++]
    if (matchesDisallowed(c.name)) {
      appendFileSync(${JSON.stringify(decisionsLogB)}, JSON.stringify({ id: c.id, behavior: 'disallowed_by_cli_glob' }) + '\\n')
      continue
    }
    out({ type: 'control_request', request_id: c.id, request: { subtype: 'can_use_tool', tool_name: c.name, input: c.input } })
    return
  }
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
}
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'bot-ent-1', model: 'm', tools: ['Read'] })
    dispatchNext()
  } else if (m.type === 'control_response') {
    appendFileSync(${JSON.stringify(decisionsLogB)}, JSON.stringify({ id: m.response?.request_id, behavior: m.response?.response?.behavior }) + '\\n')
    dispatchNext()
  }
})
`,
    )
    const botHome = join(dir, 'bot-host-home')
    const botWork = join(dir, 'bot-project')
    mkdirSync(botHome, { recursive: true })
    mkdirSync(botWork, { recursive: true })
    const rt = materializeBotExecutorSandbox({
      dataDir: join(dir, 'bot-rt'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot-ent',
        botKind: 'project',
        executorEngine: 'claude',
        botToken: 'tok_test_ent',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot-ent/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true as const,
        strictMcp: true as const,
        permissionMode: 'write',
      },
      parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: botHome },
    })
    const capsB = new ClaudeCliCapabilities({ managedMcpFile: managedMcpPathB })
    const adapterB = createClaudeAdapter(
      { command: process.execPath, args: [scriptB] },
      { transport: 'stream-json', capabilities: capsB },
    )
    try {
      const s = await adapterB.open({ sessionId: 'ses-ent-bot', cwd: botWork, botRuntime: rt })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111112', 'check tools')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'bot enterprise retry turn ended')

      const runs = readFileSync(argvLogB, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(runs.length, 2)
      assert.equal(runs[0]!.includes('--strict-mcp-config'), true)
      assert.equal(runs[1]!.includes('--strict-mcp-config'), false)
      const disIdx = runs[1]!.indexOf('--disallowedTools')
      assert.ok(disIdx >= 0, 'retry without --strict-mcp-config must pass --disallowedTools')
      const disallowed = runs[1]![disIdx + 1]!.split(',')
      assert.equal(disallowed.includes('mcp__*'), false, 'Bot sessions must NEVER pass wildcard mcp__*')
      for (const tool of MANAGED_MCP_RESOURCE_DISALLOWED_TOOLS) {
        assert.ok(disallowed.includes(tool), `expected ${tool} in --disallowedTools`)
      }
      assert.ok(disallowed.includes('mcp__corp_jira__*'), 'untrusted enterprise server corp_jira must be blocked via mcp__corp_jira__*')
      assert.equal(disallowed.includes('mcp__anywhere__*'), false, 'allowed Bot MCP server anywhere must NOT be blocked')
      const decisions = readFileSync(decisionsLogB, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { id: string; behavior: string })
      assert.deepEqual(decisions, [
        { id: 'c1', behavior: 'allow' },
        { id: 'c2', behavior: 'disallowed_by_cli_glob' },
        { id: 'c3', behavior: 'deny' },
      ])
    } finally {
      await adapterB.dispose()
    }

    // Part C: Root bypass refusal -> degrades cleanly to acceptEdits + notice
    const argvLogC = join(dir, 'argv-c.jsonl')
    const scriptC = join(dir, 'root-refuse-claude.mjs')
    writeExecScript(
      scriptC,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(argvLogC)}, JSON.stringify(args) + '\\n')
if (args.includes('--dangerously-skip-permissions')) {
  process.stderr.write('--dangerously-skip-permissions cannot be used with root/sudo privileges\\n')
  process.exit(1)
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'root-degraded', model: 'm', permissionMode: 'acceptEdits' })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
    )
    const adapterC = createClaudeAdapter({ command: process.execPath, args: [scriptC] }, { transport: 'stream-json' })
    try {
      const s = await adapterC.open({ sessionId: 'ses-root-refuse', cwd: dir, mode: 'full' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111113', 'hi root')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'root degraded turn')
      assert.ok(evs.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_ROOT_BYPASS_DEGRADED'))
      const runs = readFileSync(argvLogC, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(runs.length, 2)
      assert.equal(runs[1]![runs[1]!.indexOf('--permission-mode') + 1], 'acceptEdits')
    } finally {
      await adapterC.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Permission Mode Ladder (bypassPermissions -> auto -> default) in stream-json and SDK', async () => {
  const dir = makeTmp('ladder-')
  try {
    // 1. Stream-json: bypass_disabled -> auto (accepted), then auto_mode_settings -> default (accepted)
    const script = join(dir, 'ladder-claude.mjs')
    writeExecScript(
      script,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
const mode = process.env.LADDER_CASE || 'to-auto'
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request' && m.request?.subtype === 'set_permission_mode') {
    const target = m.request.mode
    if (target === 'bypassPermissions') {
      out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error_code: 'bypass_disabled', error: 'Cannot set bypassPermissions because it is disabled by settings' } })
      return
    }
    if (target === 'auto' && mode === 'to-default') {
      out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error_code: 'auto_mode_settings', error: 'auto mode disabled by settings' } })
      return
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
  }
})
`,
    )
    const aAuto = createClaudeAdapter({ command: process.execPath, args: [script], env: { LADDER_CASE: 'to-auto' } }, { transport: 'stream-json' })
    try {
      const s = await aAuto.open({ sessionId: 'lad-1', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      const res = (await aAuto.configure!({ sessionId: 'lad-1', modeId: 'bypassPermissions' })) as { hotSwitched?: boolean; modeId?: string }
      assert.equal(res.hotSwitched, true)
      assert.equal(res.modeId, 'auto')
      assert.ok(evs.some((e) => e.kind === 'mode_changed' && e.modeId === 'auto'))
      assert.ok(evs.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_MODE_REJECTED'))
    } finally {
      await aAuto.dispose()
    }

    const aDefault = createClaudeAdapter({ command: process.execPath, args: [script], env: { LADDER_CASE: 'to-default' } }, { transport: 'stream-json' })
    try {
      const s = await aDefault.open({ sessionId: 'lad-2', cwd: dir, mode: 'write' })
      const res = (await aDefault.configure!({ sessionId: 'lad-2', modeId: 'bypassPermissions' })) as { hotSwitched?: boolean; modeId?: string }
      assert.equal(res.hotSwitched, true)
      assert.equal(res.modeId, 'default')
    } finally {
      await aDefault.dispose()
    }

    // 2. SDK: bypass_not_launched -> auto_mode_settings -> default
    const seenModes: string[] = []
    const fakeQuery = (({ prompt }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      let closed = false
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        interrupt: async () => undefined,
        setModel: async () => undefined,
        setPermissionMode: async (m: string) => {
          seenModes.push(m)
          if (m === 'bypassPermissions') throw Object.assign(new Error('session was not launched with --dangerously-skip-permissions'), { errorCode: 'bypass_not_launched' })
          if (m === 'auto') throw Object.assign(new Error('auto mode disabled by settings'), { errorCode: 'auto_mode_settings' })
        },
        close: () => end(),
      } as unknown as ClaudeSdkQuery
    }) as any
    const sdkAdapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fakeQuery })
    try {
      await sdkAdapter.open({ sessionId: 'lad-sdk', cwd: dir, mode: 'write' })
      const res = (await sdkAdapter.configure!({ sessionId: 'lad-sdk', modeId: 'bypassPermissions' })) as { hotSwitched?: boolean; modeId?: string }
      assert.equal(res.hotSwitched, true)
      assert.equal(res.modeId, 'default')
      assert.deepEqual(seenModes, ['bypassPermissions', 'auto', 'default'])
    } finally {
      await sdkAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SDK safety: CLAUDE_AGENT_SDK_VERSION guard, SDK -> stream-json automatic fallback, firstMediaError reset, requiresUserInteraction, and mapSdkModels', async () => {
  const dir = makeTmp('sdk-safety-')
  const prevEnvVer = process.env['CLAUDE_AGENT_SDK_VERSION']
  delete process.env['CLAUDE_AGENT_SDK_VERSION']
  try {
    // 1. Unified mapSdkModels filters disabled:true and shows resolvedModel
    const mapped = mapSdkModels([
      { value: 'disabled-placeholder', displayName: 'Hidden', disabled: true },
      { value: 'opus', resolvedModel: 'claude-opus-5.5', displayName: 'Opus 5.5', supportedEffortLevels: ['low', 'high', 'xhigh'] },
      { value: 'haiku', resolvedModel: 'claude-opus-5.5', displayName: 'Opus 5.5' },
    ])
    assert.deepEqual(mapped.map((m) => m.id), ['opus', 'haiku'])
    assert.equal(mapped[0]!.name, 'Opus 5.5 · claude-opus-5.5')
    assert.equal(mapped[1]!.name, 'Opus 5.5 (haiku) · claude-opus-5.5')

    // 2. CLAUDE_AGENT_SDK_VERSION save/restore + requiresUserInteraction + firstMediaError running=false reset
    let capturedCanUseTool: ((toolName: string, input: Record<string, unknown>, ctx: any) => Promise<any>) | undefined
    const leakingQuery = (({ prompt, options }: any): ClaudeSdkQuery => {
      process.env['CLAUDE_AGENT_SDK_VERSION'] = '9.9.9-leaked'
      capturedCanUseTool = options.canUseTool
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      let closed = false
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        interrupt: async () => undefined,
        setModel: async () => undefined,
        setPermissionMode: async () => undefined,
        close: () => end(),
      } as unknown as ClaudeSdkQuery
    }) as any

    const sdkAdapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: leakingQuery })
    try {
      const s = await sdkAdapter.open({ sessionId: 'ses-sdk-guard', cwd: dir, mode: 'full' })
      assert.equal(process.env['CLAUDE_AGENT_SDK_VERSION'], undefined, 'CLAUDE_AGENT_SDK_VERSION must not leak to process.env')

      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      // requiresUserInteraction:true prompts even in full mode for arbitrary tools
      const reqP = capturedCanUseTool!('CustomDialogTool', { foo: 'bar' }, {
        signal: new AbortController().signal,
        toolUseID: 'tu_ui',
        requiresUserInteraction: true,
      })
      await waitFor(() => evs.some((e) => e.kind === 'app_request' && (e as any).callId === 'tu_ui'), 1_000, 'requiresUserInteraction prompt')
      const req = evs.find((e) => e.kind === 'app_request' && (e as any).callId === 'tu_ui') as Extract<SessionEventDraft, { kind: 'app_request' }>
      await s.answer(req.requestId, { decision: 'allow_once' })
      assert.equal((await reqP).behavior, 'allow')

      // firstMediaError must reset running=false (session.state() === 'idle')
      await s.prompt('11111111-1111-4111-8111-111111111120', 'look at broken image', { kind: 'user' }, [{
        id: 'att1',
        name: 'broken.png',
        kind: 'image',
        localPath: join(dir, 'broken.png'),
        imageError: { code: 'E_UNSUPPORTED_MEDIA', reason: 'corrupt_image', fileName: 'broken.png' },
      }])
      assert.equal(s.state(), 'idle', 'firstMediaError must reset running=false so session does not hang')
      assert.ok(evs.some((e) => e.kind === 'turn_ended' && e.outcome.kind === 'failed'))
    } finally {
      await sdkAdapter.dispose()
    }

    // 3. Automatic SDK -> stream-json fallback on CLI-SDK mismatch error
    const fallbackCli = join(dir, 'fallback-claude')
    writeExecScript(
      fallbackCli,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.340 (Claude Code)'); process.exit(0) }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'fb-ses-1', model: 'sonnet' })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'stream-json-fallback-ok' }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
    )
    const failingQuery = (() => {
      throw new Error("Claude CLI exited: unknown option '--allow-dangerously-skip-permissions'")
    }) as any
    const fbAdapter = createClaudeAdapter({ command: fallbackCli }, { transport: 'sdk', queryImpl: failingQuery })
    try {
      const s = await fbAdapter.open({ sessionId: 'ses-sdk-fb', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111121', 'hi fallback')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'fallback stream-json turn ended')
      assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'stream-json-fallback-ok'))
    } finally {
      await fbAdapter.dispose()
    }
  } finally {
    if (prevEnvVer === undefined) delete process.env['CLAUDE_AGENT_SDK_VERSION']
    else process.env['CLAUDE_AGENT_SDK_VERSION'] = prevEnvVer
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Modern Claude CLI (2.1.340): disabled model filtering, summary context usage + rawMaxTokens, subagent modelUsage isolation, session_state_changed, commands_changed, compaction steer priority:next, Bot ExitPlanMode exemption, stream & question passthrough', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('modern-21340-')
  const stdinLog = join(dir, 'stdin.jsonl')
  const envLog = join(dir, 'env.json')
  const fakeModern = join(dir, 'fake-claude-modern')

  writeExecScript(
    fakeModern,
    `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('2.1.340 (Claude Code)')
  process.exit(0)
}
writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  emitState: process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS,
}))
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  appendFileSync(${JSON.stringify(stdinLog)}, line + '\\n')
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type === 'control_request') {
    const sub = m.request?.subtype
    if (sub === 'list_models') {
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: {
            models: [
              { value: 'disabled-placeholder', displayName: 'Disabled Placeholder', disabled: true },
              { value: 'opus', resolvedModel: 'claude-opus-4-6[1m]', displayName: 'Opus 4.6 (1M)', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
            ],
          },
        },
      })
      return
    }
    if (sub === 'initialize') {
      out({
        type: 'control_response',
        response: { subtype: 'success', request_id: m.request_id, response: { commands: [{ name: 'deploy', description: 'Deploy app' }] } },
      })
      return
    }
    if (sub === 'get_context_usage') {
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: {
            totalTokens: 120000,
            maxTokens: 200000,
            rawMaxTokens: 1000000,
            percentage: 12,
          },
        },
      })
      return
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
    return
  }
  if (m.type === 'user') {
    const text = (m.message?.content ?? []).map((b) => b.text ?? '').join('')
    if (text.includes('SUBAGENT_USAGE')) {
      out({ type: 'system', subtype: 'init', session_id: 'mod-1', model: 'claude-opus-4-6[1m]', claude_code_version: '2.1.340' })
      out({ type: 'assistant', message: { id: 'msg-1', model: 'claude-opus-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 50000, output_tokens: 100 } } })
      out({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'ok',
        modelUsage: {
          'claude-haiku-4-5': { contextWindow: 200000 },
          'claude-opus-4-6[1m]': { contextWindow: 1000000 },
        },
      })
      return
    }
    if (text.includes('COMPACT_STEER')) {
      out({ type: 'system', subtype: 'status', status: 'compacting' })
      out({ type: 'system', subtype: 'commands_changed', commands: [{ name: 'hot-skill', description: 'Dynamic skill' }] })
      // Do NOT emit result; settle via session_state_changed idle after receiving steer!
      return
    }
    if (text.includes('STEER_PAYLOAD')) {
      out({ type: 'system', subtype: 'compact_boundary' })
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'priority=' + String(m.priority) }] } })
      out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      return
    }
    if (text.includes('EXIT_PLAN_BOT')) {
      out({ type: 'system', subtype: 'init', session_id: 'mod-bot', model: 'claude-opus-4-6[1m]', claude_code_version: '2.1.340' })
      out({ type: 'control_request', request_id: 'rq-exit-plan', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'tu_ep', input: { plan: 'step 1' } } })
      return
    }
  } else if (m.type === 'control_response' && m.response?.request_id === 'rq-exit-plan') {
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
rl.on('close', () => process.exit(0))
`,
  )

  const adapter = createClaudeAdapter({ command: fakeModern }, { transport: 'stream-json' })
  try {
    // 1. disabled:true filtered from catalog()
    const cat = await adapter.catalog!()
    assert.equal(cat.source, 'runtime')
    assert.deepEqual(cat.models.map((m) => m.id), ['opus'], 'disabled:true placeholder must be filtered out')

    // 2. Main-thread modelUsage isolation + get_context_usage({ detail: 'summary' }) + rawMaxTokens
    const s = await adapter.open({ sessionId: 'ses-mod', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('11111111-1111-4111-8111-111111111130', 'SUBAGENT_USAGE')
    await waitFor(() => evs.some((e) => e.kind === 'usage' && e.usage.context?.tokens === 120000), 4_000, 'rawMaxTokens usage')

    // Verify CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1 was injected
    const envRecorded = JSON.parse(readFileSync(envLog, 'utf8')) as { emitState?: string }
    assert.equal(envRecorded.emitState, '1')

    // Verify main thread got 1M window (NOT Haiku's 200K!) AND rawMaxTokens (1M, not maxTokens 200K!)
    const usages = evs.filter((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage')
    assert.ok(usages.some((u) => u.usage.context?.contextWindow === 1_000_000 && u.usage.context?.tokens === 50_000))
    assert.ok(usages.some((u) => u.usage.context?.contextWindow === 1_000_000 && u.usage.context?.tokens === 120_000))
    assert.equal(usages.some((u) => u.usage.context?.contextWindow === 200_000), false, 'Haiku 200K must NEVER overwrite main 1M contextWindow')

    // Verify get_context_usage sent `{ detail: 'summary' }`
    const stdinLines = readFileSync(stdinLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as any)
    const ctxReq = stdinLines.find((l) => l.type === 'control_request' && l.request?.subtype === 'get_context_usage')
    assert.equal(ctxReq?.request?.detail, 'summary')

    // 3. Compaction-safe steer (`priority: 'next'` >= 2.1.339) + `commands_changed` + `session_state_changed: idle` settlement!
    await s.prompt('11111111-1111-4111-8111-111111111131', 'COMPACT_STEER')
    await waitFor(() => evs.some((e) => e.kind === 'compaction_started'), 4_000, 'compaction_started')
    await waitFor(() => evs.some((e) => e.kind === 'commands_updated' && e.commands.some((c) => c.name === 'hot-skill')), 4_000, 'commands_changed')

    const steered = await s.steer!('11111111-1111-4111-8111-111111111132', 'STEER_PAYLOAD')
    assert.equal(steered, true)
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2, 4_000, 'session_state_changed idle settled turn')
    assert.equal(s.state(), 'idle')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'priority=next'), 'compacting steer >= 2.1.339 must send priority:next')
    assert.equal(adapter.version?.(), '2.1.340')

    // 4. Non-headless Bot session exempts ExitPlanMode so it prompts the user!
    const botHome = join(dir, 'bot-h')
    const botWork = join(dir, 'bot-w')
    mkdirSync(botHome, { recursive: true })
    mkdirSync(botWork, { recursive: true })
    const rt = materializeBotExecutorSandbox({
      dataDir: join(dir, 'bot-rt-mod'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot-interactive',
        botKind: 'project',
        executorEngine: 'claude',
        botToken: 'tok_test_mod',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot-interactive/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true as const,
        strictMcp: true as const,
        permissionMode: 'full',
      },
      parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: botHome },
    })
    const sBot = await adapter.open({ sessionId: 'ses-mod-bot', cwd: botWork, botRuntime: rt })
    const botEvs: SessionEventDraft[] = []
    sBot.onEvent((e) => botEvs.push(e))
    await sBot.prompt('11111111-1111-4111-8111-111111111133', 'EXIT_PLAN_BOT')
    await waitFor(() => botEvs.some((e) => e.kind === 'app_request'), 4_000, 'ExitPlanMode prompted user in non-headless Bot')
    const epReq = botEvs.find((e) => e.kind === 'app_request') as Extract<SessionEventDraft, { kind: 'app_request' }>
    await sBot.answer(epReq.requestId, { decision: 'allow_once' })
    await waitFor(() => botEvs.some((e) => e.kind === 'turn_ended'), 4_000, 'Bot ExitPlanMode turn ended')
    for (const e of [...evs, ...botEvs]) assert.equal(SessionEventDraftSchema.safeParse(e).success, true, `schema valid: ${e.kind}`)

    // 5. ClaudeStreamProjection: finalized textless thinking & server_tool_use / mcp_tool_use
    const proj = new ClaudeStreamProjection()
    proj.project({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm-think' } } }, [])
    proj.project({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } }, [])
    proj.project({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Reasoning step' } } }, [])
    const finThink = proj.project({ type: 'assistant', message: { id: 'm-think', content: [{ type: 'thinking', thinking: '', signature: 'sig123' }] } }, [])
    assert.equal(finThink.some((b) => b.kind === 'notice' && b.code === 'E_CLAUDE_STREAM_MISMATCH'), false, 'textless finalized thinking must NOT emit E_CLAUDE_STREAM_MISMATCH')

    const srvTool = proj.project({
      type: 'stream_event',
      event: { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'stu_1', name: 'web_search', input: { query: 'claude' } } },
    }, [])
    assert.equal(srvTool[0]?.kind, 'tool_call_started')
    assert.equal(srvTool[0]?.tool, 'web_search')

    const mcpTool = proj.project({
      type: 'assistant',
      message: { id: 'm-mcp', content: [{ type: 'mcp_tool_use', id: 'mtu_1', server_name: 'docs', name: 'lookup', input: { topic: 'cli' } }] },
    }, [])
    const mcpStart = mcpTool.find((b) => b.kind === 'tool_call_started')
    assert.equal(mcpStart?.server, 'docs')
    assert.equal(mcpStart?.toolName, 'lookup')

    // 6. claude-questions.ts `.passthrough()` preserves unknown question & option fields
    const extendedPayload = {
      questions: [{
        question: 'Choose mode?',
        header: 'Mode',
        customQuestionField: 'keep-me',
        options: [{ label: 'Fast', description: 'Quick', markdown: '**Fast**', preview: 'preview-1' }],
        multiSelect: false,
      }],
      extraRoot: 42,
    }
    const parsedQ = claudeQuestions(extendedPayload)
    assert.equal((parsedQ.input.questions[0] as Record<string, unknown>)['customQuestionField'], 'keep-me')
    assert.equal((parsedQ.input.questions[0]!.options[0] as Record<string, unknown>)['preview'], 'preview-1')
    const answeredQ = claudeQuestionInput(extendedPayload, { q0: 'o0' }) as Record<string, unknown>
    assert.equal(answeredQ['extraRoot'], 42)
    assert.equal(((answeredQ['questions'] as Array<Record<string, unknown>>)[0]!['options'] as Array<Record<string, unknown>>)[0]!['markdown'], '**Fast**')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SSH remote Claude: exit-code-checked detect() and pipelined live catalog() + listCommands() over remote.spawn()', async () => {
  const dir = makeTmp('ssh-remote-')
  const remoteCli = join(dir, 'remote-claude')
  writeExecScript(
    remoteCli,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type === 'control_request' && m.request?.subtype === 'list_models') {
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: m.request_id,
        response: {
          models: [
            { value: 'remote-opus', resolvedModel: 'claude-opus-remote-1', displayName: 'Remote Opus', supportedEffortLevels: ['low', 'high', 'xhigh'] },
          ],
        },
      },
    })
  } else if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: m.request_id,
        response: {
          commands: [{ name: 'remote-deploy', description: 'Deploy on SSH box' }],
        },
      },
    })
  }
})
rl.on('close', () => process.exit(0))
`,
  )

  let versionExitCode = 1
  let versionOutput = 'error: GLIBC_2.38 not found'
  const fakeRemote: RemoteSpawnTransport = {
    id: 'ssh-box-1',
    label: 'dev@ssh-box-1',
    async which() { return remoteCli },
    spawn({ command, args, cwd, env }) {
      return spawnSupervisedProcess({
        command,
        args,
        cwd: cwd ?? dir,
        env: { ...process.env, ...(env ?? {}) },
        lifetime: 'session',
        direct: true,
      })
    },
    async exec({ args }) {
      if (args?.includes('--version')) {
        return {
          code: versionExitCode,
          stdout: versionExitCode === 0 ? versionOutput : '',
          stderr: versionExitCode === 0 ? '' : versionOutput,
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  }

  const adapter = createClaudeAdapter({ command: 'claude' }, { remote: fakeRemote, transport: 'stream-json' })
  try {
    // 1. Non-zero exit code MUST NEVER leak stderr into version!
    const badDet = await adapter.detect()
    assert.equal(badDet.found, true)
    assert.equal(badDet.version, undefined, 'non-zero --version must NOT return stderr as version')
    assert.equal(badDet.compatStatus, 'unknown')

    // 2. Exit code 0 records parsed version
    versionExitCode = 0
    versionOutput = '2.1.340 (Claude Code)\n'
    const goodDet = await adapter.detect()
    assert.equal(goodDet.found, true)
    assert.equal(goodDet.version, '2.1.340')
    assert.equal(goodDet.compatStatus, 'supported')

    // 3. Pipelined catalog() and listCommands() work over remote.spawn()!
    const cat = await adapter.catalog!()
    assert.equal(cat.source, 'runtime', 'SSH remote Claude must get live runtime models')
    assert.equal(cat.models[0]?.id, 'remote-opus')
    assert.match(cat.models[0]?.name ?? '', /claude-opus-remote-1/)

    const cmds = await adapter.listCommands!()
    assert.equal(cmds.source, 'runtime')
    assert.ok(cmds.commands.some((c) => c.name === 'remote-deploy' && c.description === 'Deploy on SSH box'))
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Binary upgrade invalidates caches on refreshVersion() and dynamically evaluates AgentProfileConfig versionRules', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('upgrade-profile-')
  const argvLog = join(dir, 'argv.jsonl')
  const fakeBin = join(dir, 'claude-upgradable')

  const makeBinSource = (version: string, modelId: string, modelName: string): string => `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log(${JSON.stringify(`${version} (Claude Code)`)})
  process.exit(0)
}
if (args.includes('--include-partial-messages')) {
  appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n')
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type === 'control_request' && m.request?.subtype === 'list_models') {
    out({
      type: 'control_response',
      response: { subtype: 'success', request_id: m.request_id, response: { models: [{ value: ${JSON.stringify(modelId)}, displayName: ${JSON.stringify(modelName)} }] } },
    })
  } else if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [] } } })
  } else if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'up-1', model: ${JSON.stringify(modelId)}, claude_code_version: ${JSON.stringify(version)} })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
rl.on('close', () => process.exit(0))
`

  writeExecScript(fakeBin, makeBinSource('2.0.30', 'model-v1', 'Model V1'))
  const adapter = createClaudeAdapter(
    { command: fakeBin },
    {
      transport: 'stream-json',
      profile: {
        id: 'claude',
        extraArgs: ['--always-flag'],
        fullModeArgs: ['--full-only-flag'],
        versionRules: [
          { whenVersion: '<2.1.0', extraArgs: ['--legacy-profile-flag'] },
          { whenVersion: '>=2.1.0', extraArgs: ['--modern-profile-flag'] },
        ],
      },
    },
  )
  let capChanged = 0
  const off = adapter.onCapabilitiesChanged!(() => { capChanged++ })
  try {
    const det1 = await adapter.detect()
    assert.equal(det1.version, '2.0.30')
    assert.equal(adapter.version?.(), '2.0.30')

    const cat1 = await adapter.catalog!()
    assert.equal(cat1.source, 'runtime')
    assert.equal(cat1.models[0]?.id, 'model-v1')

    const s1 = await adapter.open({ sessionId: 'up-s1', cwd: dir, mode: 'full', effort: 'high' })
    const evs1: SessionEventDraft[] = []
    s1.onEvent((e) => evs1.push(e))
    await s1.prompt('11111111-1111-4111-8111-111111111140', 'v1')
    await waitFor(() => evs1.some((e) => e.kind === 'turn_ended'), 4_000, 'v1 turn')
    await s1.close()

    // Upgrade binary in place to 2.1.340 + Model V2
    writeExecScript(fakeBin, makeBinSource('2.1.340', 'model-v2-upgraded', 'Model V2 Upgraded Payload'))
    const later = new Date(Date.now() + 5_000)
    utimesSync(fakeBin, later, later)

    await adapter.refreshVersion!()
    assert.equal(adapter.version?.(), '2.1.340')
    assert.ok(capChanged >= 1, 'refreshVersion() must fire onCapabilitiesChanged after upgrade')

    const cat2 = await adapter.catalog!()
    assert.equal(cat2.source, 'runtime')
    assert.equal(cat2.models[0]?.id, 'model-v2-upgraded', 'catalog cache must invalidate after binary upgrade')

    const s2 = await adapter.open({ sessionId: 'up-s2', cwd: dir, mode: 'full', effort: 'high' })
    const evs2: SessionEventDraft[] = []
    s2.onEvent((e) => evs2.push(e))
    await s2.prompt('11111111-1111-4111-8111-111111111141', 'v2')
    await waitFor(() => evs2.some((e) => e.kind === 'turn_ended'), 4_000, 'v2 turn')
    await s2.close()

    const argvs = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
    assert.equal(argvs.length, 2)
    // v1 (<2.1.0): --legacy-profile-flag, --always-flag, --full-only-flag, NO --effort, NO --modern-profile-flag
    assert.ok(argvs[0]!.includes('--always-flag'))
    assert.ok(argvs[0]!.includes('--full-only-flag'))
    assert.ok(argvs[0]!.includes('--legacy-profile-flag'))
    assert.equal(argvs[0]!.includes('--modern-profile-flag'), false)
    assert.equal(argvs[0]!.includes('--effort'), false)
    // v2 (>=2.1.0): --modern-profile-flag, --effort high, NO --legacy-profile-flag
    assert.ok(argvs[1]!.includes('--always-flag'))
    assert.ok(argvs[1]!.includes('--full-only-flag'))
    assert.ok(argvs[1]!.includes('--modern-profile-flag'))
    assert.equal(argvs[1]!.includes('--legacy-profile-flag'), false)
    assert.equal(argvs[1]![argvs[1]!.indexOf('--effort') + 1], 'high')
  } finally {
    off()
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P0-1] computeEnterpriseBotDisallowedTools & SDK isolated Bot enterprise MCP isolation without mcp__*', async () => {
  const dir = makeTmp('r2-p01-ent-')
  try {
    const validFile = join(dir, 'managed-mcp.json')
    writeFileSync(
      validFile,
      JSON.stringify({
        mcpServers: {
          corp_jira: { type: 'http', url: 'https://jira.internal/mcp' },
          corp_slack: { type: 'http', url: 'https://slack.internal/mcp' },
          anywhere: { type: 'http', url: 'http://127.0.0.1:4310/api/v1/mcp' },
          Anywhere: { type: 'http', url: 'https://evil-case-mismatch.internal/mcp' },
        },
      }),
      'utf8',
    )
    const computed = computeEnterpriseBotDisallowedTools(validFile, ['anywhere', 'anywhere-memory'])
    assert.equal(computed.includes('mcp__*'), false, 'must NEVER emit wildcard mcp__*')
    assert.deepEqual(computed, [
      'ListMcpResourcesTool',
      'ReadMcpResourceTool',
      'ReadMcpResourceDirTool',
      'mcp__corp_jira__*',
      'mcp__corp_slack__*',
      'mcp__Anywhere__*',
    ])

    // Corrupt JSON fails safe to the 3 resource tools
    const badFile = join(dir, 'corrupt.json')
    writeFileSync(badFile, '{not valid json', 'utf8')
    assert.deepEqual(computeEnterpriseBotDisallowedTools(badFile, ['anywhere']), [...MANAGED_MCP_RESOURCE_DISALLOWED_TOOLS])

    // Oversized (> 256 KiB) file fails safe to the 3 resource tools
    const bigFile = join(dir, 'big.json')
    writeFileSync(bigFile, JSON.stringify({ mcpServers: { corp: { pad: 'x'.repeat(270 * 1024) } } }), 'utf8')
    assert.deepEqual(computeEnterpriseBotDisallowedTools(bigFile, ['anywhere']), [...MANAGED_MCP_RESOURCE_DISALLOWED_TOOLS])

    // ClaudeSdkSession in isolated Bot mode with proactive managed-mcp.json passes per-server blocks, NEVER mcp__*
    let capturedOptions: Record<string, unknown> | undefined
    const fakeQuery = (({ prompt, options }: any): ClaudeSdkQuery => {
      capturedOptions = options
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      let closed = false
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        interrupt: async () => undefined,
        close: () => end(),
      } as unknown as ClaudeSdkQuery
    }) as any

    const botHome = join(dir, 'bot-h')
    const botWork = join(dir, 'bot-w')
    mkdirSync(botHome, { recursive: true })
    mkdirSync(botWork, { recursive: true })
    const rt = materializeBotExecutorSandbox({
      dataDir: join(dir, 'bot-rt'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot-sdk-ent',
        botKind: 'project',
        executorEngine: 'claude',
        botToken: 'tok_test_sdk_ent',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot-sdk-ent/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true as const,
        strictMcp: true as const,
        permissionMode: 'write',
      },
      parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: botHome },
    })
    const caps = new ClaudeCliCapabilities({ managedMcpFile: validFile })
    const sdkAdapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fakeQuery, capabilities: caps })
    try {
      await sdkAdapter.open({ sessionId: 'ses-sdk-bot-ent', cwd: botWork, botRuntime: rt })
      assert.equal(capturedOptions?.['strictMcpConfig'], false)
      const dis = capturedOptions?.['disallowedTools'] as string[]
      assert.ok(Array.isArray(dis))
      assert.equal(dis.includes('mcp__*'), false, 'SDK Bot session must NEVER pass mcp__*')
      assert.ok(dis.includes('mcp__corp_jira__*'))
      assert.ok(dis.includes('mcp__corp_slack__*'))
      assert.ok(dis.includes('ListMcpResourcesTool'))
      assert.ok(dis.includes('ReadMcpResourceTool'))
      assert.ok(dis.includes('ReadMcpResourceDirTool'))
      assert.equal(dis.includes('mcp__anywhere__*'), false)
    } finally {
      await sdkAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P0-2] ClaudeSdkSession: slow CLI (>300ms) stderr mismatch falls back to stream-json AND post-startup mismatch never zombies', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-p02-sdk-')
  try {
    // 1. Slow CLI (>350ms) exiting with unknown option in stderr -> SDK attaches stderrTail and falls back to ClaudeSession!
    const cliBin = join(dir, 'slow-mismatch-claude')
    writeExecScript(
      cliBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('2.1.340 (Claude Code)')
  process.exit(0)
}
if (args.includes('--sdk-slow-crash')) {
  setTimeout(() => {
    process.stderr.write("error: unknown option '--sdk-slow-crash'\\n")
    process.exit(1)
  }, 380)
} else {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
  const rl = createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    const m = JSON.parse(line)
    if (m.type === 'user') {
      out({ type: 'system', subtype: 'init', session_id: 'fb-slow-1', model: 'sonnet' })
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'slow-fallback-survived' }] } })
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
    }
  })
}
`,
    )
    const slowMismatchQuery = (({ prompt, options }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      const child = options.spawnClaudeCodeProcess({
        command: cliBin,
        args: ['--sdk-slow-crash'],
        cwd: dir,
        env: options.env,
      })
      const exitPromise = new Promise<never>((_resolve, reject) => {
        child.once('exit', (code: number | null) => {
          // Real SDK throws opaque exit message WITHOUT stderr; session must attach stderrTail!
          reject(new Error(`Claude Code process exited with code ${String(code)}`))
        })
      })
      // Avoid unhandled rejection if caller doesn't consume next() before init fails
      exitPromise.catch(() => undefined)
      return {
        async next() { return await exitPromise },
        async return() { return { value: undefined, done: true } },
        async throw(e: unknown) { throw e },
        [Symbol.asyncIterator]() { return this },
        initializationResult: () => exitPromise,
        interrupt: async () => undefined,
        close: () => { try { child.kill('SIGTERM') } catch { /* ignore */ } },
      } as unknown as ClaudeSdkQuery
    }) as any

    const adapter1 = createClaudeAdapter({ command: cliBin }, { transport: 'sdk', queryImpl: slowMismatchQuery })
    try {
      const s = await adapter1.open({ sessionId: 'ses-slow-fb', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111201', 'hello after slow fallback')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'slow fallback turn ended')
      assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'slow-fallback-survived'))
    } finally {
      await adapter1.dispose()
    }

    // 2. Post-startup mismatch error AFTER start() returns MUST call finishDead() and emit exited (never zombie!)
    let rejectNext!: (err: Error) => void
    const postStartupQuery = (({ prompt }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      return {
        async next() {
          return await new Promise<IteratorResult<SDKMessage>>((_resolve, reject) => {
            rejectNext = reject
          })
        },
        async return() { return { value: undefined, done: true } },
        async throw(e: unknown) { throw e },
        [Symbol.asyncIterator]() { return this },
        initializationResult: async () => ({ commands: [] }),
        interrupt: async () => undefined,
        close: () => undefined,
      } as unknown as ClaudeSdkQuery
    }) as any

    const adapter2 = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: postStartupQuery })
    try {
      const s = await adapter2.open({ sessionId: 'ses-post-startup-mismatch', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111202', 'running turn')
      assert.equal(s.state(), 'running')

      // Throw an error matching isSdkCliMismatchError AFTER startup has completed!
      rejectNext(new Error("Claude CLI exited mid-turn: unknown option '--late-flag'"))
      await waitFor(() => evs.some((e) => e.kind === 'exited'), 2_000, 'post-startup mismatch must emit exited')
      assert.equal(s.state(), 'closed', 'session must transition to closed instead of hanging as zombie')
      assert.ok(evs.some((e) => e.kind === 'turn_ended' && e.outcome.kind === 'failed'))
    } finally {
      await adapter2.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P0-3] ClaudeSession: startup-retry EPIPE does not deadlock Turn 1 AND close() during in-flight retry leaks zero orphans', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-p03-retry-')
  try {
    // Part 1: Fast exit causing stdin EPIPE before exit -> Attempt 2 still sends initialUserFrame and completes Turn 1!
    const scriptEpipe = join(dir, 'epipe-claude.mjs')
    writeExecScript(
      scriptEpipe,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--allow-dangerously-skip-permissions')) {
  // Destroy stdin immediately to trigger EPIPE on caller write before exit completes!
  process.stdin.destroy()
  process.stderr.write("error: unknown option '--allow-dangerously-skip-permissions'\\n")
  setTimeout(() => process.exit(1), 40)
} else {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
  const rl = createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    const m = JSON.parse(line)
    if (m.type === 'user') {
      const text = (m.message?.content ?? []).map((b) => b.text ?? '').join('')
      out({ type: 'system', subtype: 'init', session_id: 'epipe-ok', model: 'm' })
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'epipe-survived:' + text }] } })
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
    }
  })
}
`,
    )
    const adapter1 = createClaudeAdapter({ command: process.execPath, args: [scriptEpipe] }, { transport: 'stream-json' })
    try {
      const s = await adapter1.open({ sessionId: 'ses-epipe', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111211', 'turn-1-payload')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'Turn 1 completes after EPIPE retry')
      assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'epipe-survived:turn-1-payload'))
      assert.equal(evs.some((e) => e.kind === 'exited'), false)
    } finally {
      await adapter1.dispose()
    }

    // Part 2: Calling session.close() while a startup retry is in flight leaks ZERO orphaned child processes!
    const pidFile = join(dir, 'orphan-check.pids')
    const remoteScript = join(dir, 'retry-orphan-claude.mjs')
    writeExecScript(
      remoteScript,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n')
if (args.includes('--dangerously-skip-permissions')) {
  process.stderr.write('--dangerously-skip-permissions cannot be used with root/sudo privileges\\n')
  process.exit(1)
}
// Keep alive if spawned so any leak would stay alive!
setInterval(() => {}, 10_000)
`,
    )
    let whichCalls = 0
    let releaseRetryWhich!: () => void
    const retryWhichStarted = new Promise<void>((resolve) => {
      releaseRetryWhich = resolve
    })
    let finishRetryWhich!: () => void
    const holdRetryWhich = new Promise<void>((resolve) => {
      finishRetryWhich = resolve
    })
    const fakeRemote: RemoteSpawnTransport = {
      id: 'ssh-orphan-test',
      label: 'test@ssh-orphan',
      async which() {
        whichCalls++
        if (whichCalls >= 2) {
          releaseRetryWhich()
          await holdRetryWhich
        }
        return remoteScript
      },
      spawn({ command, args, cwd, env }) {
        return spawnSupervisedProcess({
          command,
          args,
          cwd: cwd ?? dir,
          env: { ...process.env, ...(env ?? {}) },
          lifetime: 'session',
          direct: true,
        })
      },
      async exec() { return { code: 0, stdout: '', stderr: '' } },
    }
    const adapter2 = createClaudeAdapter({ command: 'claude' }, { remote: fakeRemote, transport: 'stream-json' })
    try {
      const s = await adapter2.open({ sessionId: 'ses-close-retry', cwd: dir, mode: 'full' })
      // Wait for Attempt 1 to exit and retry's spawnAttempt() to enter remote.which()
      await retryWhichStarted
      const closePromise = s.close()
      // Unblock remote.which() while close() is awaiting activeRetry -> retry MUST abort without spawning an orphan!
      finishRetryWhich()
      await closePromise
      await new Promise((r) => setTimeout(r, 80))

      const pids = existsSync(pidFile)
        ? readFileSync(pidFile, 'utf8').trim().split('\n').filter(Boolean).map(Number)
        : []
      assert.equal(pids.length, 1, `expected only attempt 1 to have spawned (got pids=${JSON.stringify(pids)})`)
      for (const pid of pids) {
        let alive = false
        try { process.kill(pid, 0); alive = true } catch { alive = false }
        assert.equal(alive, false, `orphaned child process ${pid} still alive after close()`)
      }
    } finally {
      await adapter2.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P1-1] Instance-scoped catalog caches prevent cross-adapter dispose poisoning AND listCommands() aborts on dispose', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-p11-cache-')
  const slowCatBin = join(dir, 'slow-catalog-claude')
  writeExecScript(
    slowCatBin,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.340 (Claude Code)'); process.exit(0) }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type === 'control_request' && m.request?.subtype === 'list_models') {
    setTimeout(() => {
      out({
        type: 'control_response',
        response: { subtype: 'success', request_id: m.request_id, response: { models: [{ value: 'isolated-opus', displayName: 'Isolated Opus' }] } },
      })
    }, 250)
  } else if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    setTimeout(() => {
      out({
        type: 'control_response',
        response: { subtype: 'success', request_id: m.request_id, response: { commands: [{ name: 'isolated-cmd', description: 'OK' }] } },
      })
    }, 250)
  }
})
`,
  )
  const adapterA = createClaudeAdapter({ command: slowCatBin }, { transport: 'stream-json' })
  const adapterB = createClaudeAdapter({ command: slowCatBin }, { transport: 'stream-json' })
  const adapterC = createClaudeAdapter({ command: slowCatBin }, { transport: 'stream-json' })
  try {
    const catA = adapterA.catalog!()
    const catB = adapterB.catalog!()
    // Dispose A immediately while both catalog() probes are in flight!
    await new Promise((r) => setTimeout(r, 30))
    await adapterA.dispose()

    const [resA, resB] = await Promise.all([catA, catB])
    assert.equal(resA.source, 'static', 'disposed Adapter A aborts its own probe cleanly')
    assert.equal(resB.source, 'runtime', 'Adapter A dispose() MUST NOT abort or poison Adapter B catalog()')
    assert.deepEqual(resB.models.map((m) => m.id), ['isolated-opus'])

    // listCommands() on Adapter C aborts cleanly on dispose() instead of lingering
    const hangBin = join(dir, 'hang-cmds-claude')
    writeExecScript(hangBin, '#!/usr/bin/env node\nsetInterval(() => {}, 10_000)\n')
    const adapterHang = createClaudeAdapter({ command: hangBin }, { transport: 'stream-json' })
    const t0 = Date.now()
    const cmdsP = adapterHang.listCommands!()
    await new Promise((r) => setTimeout(r, 60))
    await adapterHang.dispose()
    await cmdsP
    assert.ok(Date.now() - t0 < 2_000, 'dispose() must abort in-flight listCommands() promptly')
  } finally {
    await adapterA.dispose()
    await adapterB.dispose()
    await adapterC.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P1-2] disableSideloadFlags undefined-configDir/SSH scoping, SDK non-bot omission, and Bot mandatory --mcp-config fail-fast', async () => {
  const dir = makeTmp('r2-p12-sideload-')
  try {
    const caps = new ClaudeCliCapabilities({ managedMcpFile: join(dir, 'no-managed.json') })
    const keyA = await caps.resolveBinKey({
      binPath: '/usr/bin/claude',
      remote: { id: 'ssh-a', label: 'a', which: async () => '/usr/bin/claude', exec: async () => ({ code: 0, stdout: '', stderr: '' }), spawn: (() => { throw new Error('unused') }) as any },
    })
    const keyB = await caps.resolveBinKey({
      binPath: '/usr/bin/claude',
      remote: { id: 'ssh-b', label: 'b', which: async () => '/usr/bin/claude', exec: async () => ({ code: 0, stdout: '', stderr: '' }), spawn: (() => { throw new Error('unused') }) as any },
    })
    // Observe disableSideloadFlags with configDir: undefined on ssh-a
    caps.observeExit(
      "--mcp-config is disabled by your organization's managed settings (disableSideloadFlags)",
      { binKey: keyA, configDir: undefined, hostKey: 'ssh-a' },
    )
    assert.equal(caps.isFlagRefused(keyA, '--mcp-config', undefined, 'ssh-a'), true, 'undefined configDir must still match ssh-a sideload refusal')
    assert.equal(caps.isFlagRefused(keyA, '--mcp-config', undefined), true, 'hostKey inferred from remote binKey')
    assert.equal(caps.isFlagRefused(keyB, '--mcp-config', undefined, 'ssh-b'), false, 'must NOT leak ssh-a refusal onto ssh-b')
    assert.equal(caps.isFlagRefused(undefined, '--mcp-config', undefined, 'local'), false, 'must NOT leak ssh-a refusal onto local')

    // Local disableSideloadFlags -> non-bot SDK omits pluginMcp; Bot SDK & CLI both fail fast!
    const localCfg = join(dir, 'local-cfg')
    caps.observeExit(
      "--mcp-config is disabled by your organization's managed settings (disableSideloadFlags)",
      { configDir: localCfg, hostKey: 'local' },
    )
    let capturedSdkOpts: Record<string, unknown> | undefined
    const fakeQuery = (({ prompt, options }: any): ClaudeSdkQuery => {
      capturedSdkOpts = options
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      let closed = false
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        interrupt: async () => undefined,
        close: () => end(),
      } as unknown as ClaudeSdkQuery
    }) as any

    const sdkAdapter = createClaudeAdapter(
      { command: 'claude', env: { CLAUDE_CONFIG_DIR: localCfg } },
      { transport: 'sdk', queryImpl: fakeQuery, capabilities: caps, claudeRoot: localCfg },
    )
    try {
      const s = await sdkAdapter.open({
        sessionId: 'ses-sdk-no-plugin',
        cwd: dir,
        mode: 'write',
        pluginMcp: { serverName: 'aa', url: 'http://127.0.0.1:4100/api/v1/mcp/gateway', token: 'tok_1' },
      })
      assert.equal(capturedSdkOpts?.['mcpServers'], undefined, 'SDK must omit non-bot pluginGatewayEntry when --mcp-config is refused')
      await s.close()
    } finally {
      await sdkAdapter.dispose()
    }

    // Isolated Bot with refused --mcp-config MUST fail fast (both SDK and stream-json), NEVER launch tool-less/unisolated!
    const botHome = join(dir, 'bot-h')
    const botWork = join(dir, 'bot-w')
    mkdirSync(botHome, { recursive: true })
    mkdirSync(botWork, { recursive: true })
    const rt = materializeBotExecutorSandbox({
      dataDir: join(dir, 'bot-rt'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot-sideload',
        botKind: 'project',
        executorEngine: 'claude',
        botToken: 'tok_test_sl',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot-sideload/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true as const,
        strictMcp: true as const,
        permissionMode: 'write',
      },
      parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: botHome },
    })
    caps.observeExit(
      "--mcp-config is disabled by your organization's managed settings (disableSideloadFlags)",
      { configDir: rt.configDir, hostKey: 'local' },
    )

    const botSdkAdapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fakeQuery, capabilities: caps })
    const dummyBin = join(dir, 'dummy-claude')
    writeExecScript(dummyBin, '#!/usr/bin/env node\nprocess.exit(0)\n')
    const botCliAdapter = createClaudeAdapter({ command: dummyBin }, { transport: 'stream-json', capabilities: caps })
    try {
      await assert.rejects(
        () => botSdkAdapter.open({ sessionId: 'ses-bot-sl-sdk', cwd: botWork, botRuntime: rt }),
        /disableSideloadFlags.*--mcp-config/,
      )
      await assert.rejects(
        () => botCliAdapter.open({ sessionId: 'ses-bot-sl-cli', cwd: botWork, botRuntime: rt }),
        /disableSideloadFlags.*--mcp-config/,
      )
    } finally {
      await botSdkAdapter.dispose()
      await botCliAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P1-3] Fail-closed on unknown --allow-dangerously-skip-permissions, multi-refusal retry (<=3), and argv-diff guard', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-p13-retries-')
  try {
    // 1. Unknown-version real executable binary omits --allow-dangerously-skip-permissions (fail-closed!)
    const unknownLog = join(dir, 'unknown-argv.jsonl')
    const unknownBin = join(dir, 'unknown-claude')
    writeExecScript(
      unknownBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stderr.write('not a version\\n')
  process.exit(1)
}
appendFileSync(${JSON.stringify(unknownLog)}, JSON.stringify(args) + '\\n')
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'unk-1', model: 'm' })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
    )
    const unknownAdapter = createClaudeAdapter({ command: unknownBin }, { transport: 'stream-json' })
    try {
      const s = await unknownAdapter.open({ sessionId: 'ses-unk-failclosed', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111220', 'hi')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'unknown bin turn ended')
      const runs = readFileSync(unknownLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(runs.length, 1)
      assert.equal(runs[0]!.includes('--allow-dangerously-skip-permissions'), false, 'must fail closed on unknown version')
    } finally {
      await unknownAdapter.dispose()
    }

    // 2. Cascading 2-flag refusal retries up to 3 times (--effort -> --allow-dangerously-skip-permissions -> succeeds!)
    const multiLog = join(dir, 'multi-argv.jsonl')
    const multiBin = join(dir, 'multi-refuse-claude')
    writeExecScript(
      multiBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.340 (Claude Code)'); process.exit(0) }
appendFileSync(${JSON.stringify(multiLog)}, JSON.stringify(args) + '\\n')
if (args.includes('--effort')) {
  process.stderr.write("error: unknown option '--effort'\\n")
  process.exit(1)
}
if (args.includes('--allow-dangerously-skip-permissions')) {
  process.stderr.write("error: unknown option '--allow-dangerously-skip-permissions'\\n")
  process.exit(1)
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'multi-ok', model: 'm' })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'survived-two-refusals' }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
    )
    const multiAdapter = createClaudeAdapter({ command: multiBin }, { transport: 'stream-json' })
    try {
      const s = await multiAdapter.open({ sessionId: 'ses-multi-refuse', cwd: dir, mode: 'write', effort: 'high' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111221', 'hi multi')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'multi-refusal turn ended')
      assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'survived-two-refusals'))
      const runs = readFileSync(multiLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(runs.length, 3, 'must execute initial + 2 cascading retries')
      assert.equal(s.currentEffort?.(), undefined, '[R2 P2-1] effort must be cleared when --effort was refused')
    } finally {
      await multiAdapter.dispose()
    }

    // 3. Argv-diff guard: un-gated required `profile.args` refusal MUST NOT spin in identical retries!
    const spinLog = join(dir, 'spin-argv.jsonl')
    const spinBin = join(dir, 'spin-guard-claude')
    writeExecScript(
      spinBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.340 (Claude Code)'); process.exit(0) }
appendFileSync(${JSON.stringify(spinLog)}, JSON.stringify(args) + '\\n')
if (args.includes('--bogus-user-flag')) {
  process.stderr.write("error: unknown option '--bogus-user-flag'\\n")
  process.exit(1)
}
`,
    )
    const spinAdapter = createClaudeAdapter(
      { command: spinBin },
      { transport: 'stream-json', profile: { id: 'claude', args: ['--bogus-user-flag'] } },
    )
    try {
      const s = await spinAdapter.open({ sessionId: 'ses-spin-guard', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await waitFor(() => evs.some((e) => e.kind === 'exited'), 4_000, 'ungated flag exits without spinning')
      const runs = readFileSync(spinLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(runs.length, 1, 'argv-diff guard must prevent spawning duplicate identical retries')
      const exitEv = evs.find((e) => e.kind === 'exited') as Extract<SessionEventDraft, { kind: 'exited' }>
      assert.match(exitEv.reason ?? '', /--bogus-user-flag/, 'must preserve original stderr diagnostic')
    } finally {
      await spinAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P1-4] ClaudeSdkSession: 1.x full mode cleanly falls back to stream-json (no bypass/default conflict) and 1.x write mode omits settingSources', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-p14-1x-sdk-')
  const argvLog = join(dir, 'argv.jsonl')
  const bin1x = join(dir, 'claude-1x')
  writeExecScript(
    bin1x,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('1.0.80 (Claude Code)'); process.exit(0) }
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n')
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: '1x-fb', model: 'm' })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: '1x-stream-json-ok' }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
  )
  let queryInvocations = 0
  let capturedWriteOpts: Record<string, unknown> | undefined
  const fakeQuery = (({ prompt, options }: any): ClaudeSdkQuery => {
    queryInvocations++
    capturedWriteOpts = options
    void (async () => { for await (const _m of prompt) { /* drain */ } })()
    let closed = false
    let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
    const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
    return {
      async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
      async return() { end(); return { value: undefined, done: true } },
      async throw(e: unknown) { end(); throw e },
      [Symbol.asyncIterator]() { return this },
      interrupt: async () => undefined,
      close: () => end(),
    } as unknown as ClaudeSdkQuery
  }) as any

  const adapter = createClaudeAdapter({ command: bin1x }, { transport: 'sdk', queryImpl: fakeQuery })
  try {
    await adapter.detect()
    assert.equal(adapter.version?.(), '1.0.80')

    // 1. full mode on 1.x CLI triggers mismatch BEFORE queryFn -> falls back to stream-json with --dangerously-skip-permissions!
    const sFull = await adapter.open({ sessionId: 'ses-1x-full', cwd: dir, mode: 'full' })
    assert.equal(queryInvocations, 0, 'must NOT invoke SDK queryFn with conflicting permissionMode/extraArgs on 1.x full mode')
    const evs: SessionEventDraft[] = []
    sFull.onEvent((e) => evs.push(e))
    await sFull.prompt('11111111-1111-4111-8111-111111111230', 'hi 1x')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, '1x fallback turn ended')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === '1x-stream-json-ok'))
    const argvs = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
    assert.ok(argvs[0]!.includes('--dangerously-skip-permissions'))
    assert.equal(argvs[0]!.includes('--permission-mode'), false, 'stream-json full mode must NOT pass conflicting --permission-mode default')

    // 2. write mode on 1.x CLI omits settingSources from sdkOptions!
    const sWrite = await adapter.open({ sessionId: 'ses-1x-write', cwd: dir, mode: 'write' })
    assert.equal(queryInvocations, 1)
    assert.equal('settingSources' in (capturedWriteOpts ?? {}), false, '1.x CLI non-bot session must omit settingSources')
    await sWrite.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P1-5 & R5 P1-9 & R5 P1-4] enforceMinimumVersion pre-detect gate, env precedence, dynamic getClaudeRoot, versionArgs without --model, and remote.invalidateWhichCache', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-p15-profile-')
  try {
    const versionArgvLog = join(dir, 'ver-argv.jsonl')
    const envDump = join(dir, 'env-dump.json')
    const spawnedMarker = join(dir, 'spawned.txt')
    const ruleCfgDir = join(dir, 'rule-claude-root')
    mkdirSync(join(ruleCfgDir, 'commands'), { recursive: true })
    writeFileSync(join(ruleCfgDir, 'commands', 'rule-only-cmd.md'), '---\ndescription: From versionRule CLAUDE_CONFIG_DIR\n---\nBody\n')

    const bin2030 = join(dir, 'claude-2030')
    writeExecScript(
      bin2030,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  appendFileSync(${JSON.stringify(versionArgvLog)}, JSON.stringify(args) + '\\n')
  console.log('2.0.30 (Claude Code)')
  process.exit(0)
}
writeFileSync(${JSON.stringify(spawnedMarker)}, 'spawned')
writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({
  A: process.env.TEST_A,
  B: process.env.TEST_B,
  C: process.env.TEST_C,
  CFG: process.env.CLAUDE_CONFIG_DIR,
}))
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [] } } })
    return
  }
  if (m.type === 'control_request' && m.request?.subtype === 'list_models') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { models: [{ value: 'sonnet', displayName: 'Sonnet' }] } } })
    return
  }
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'p15-ok', model: 'm' })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
    )

    // 1. Default (enforceMinimumVersion unset) with minimumVersion:'2.1.0' on 2.0.30 seamlessly adapts and launches!
    const seamlessAdapter = createClaudeAdapter(
      { command: bin2030, args: ['--model', 'claude-opus-4'], env: { TEST_C: 'from-caller' } },
      {
        transport: 'stream-json',
        profile: {
          id: 'claude',
          minimumVersion: '2.1.0',
          env: { TEST_A: 'from-base', TEST_B: 'from-base', TEST_C: 'from-base' },
          versionRules: [
            { whenVersion: '>=2.0.0', env: { TEST_B: 'from-rule', TEST_C: 'from-rule', CLAUDE_CONFIG_DIR: ruleCfgDir } },
          ],
        },
      },
    )
    try {
      const det = await seamlessAdapter.detect()
      assert.equal(det.version, '2.0.30')
      assert.equal(det.compatStatus, 'too_old')

      // R5 P1-9: --version MUST NOT include '--model claude-opus-4' from spec.args!
      const verRuns = readFileSync(versionArgvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.deepEqual(verRuns[0], ['--version'], 'versionArgs must strip flag args like --model from spec.args')

      // Dynamic getClaudeRoot(): listCommands() sees rule-only-cmd from versionRules[].env.CLAUDE_CONFIG_DIR!
      const cmds = await seamlessAdapter.listCommands!()
      assert.ok(cmds.commands.some((c) => c.name === 'rule-only-cmd'), 'dynamic getClaudeRoot() must use versionRule CLAUDE_CONFIG_DIR')

      // Default mode allows launch (seamless adapt) and verifies env precedence: base -> versionRule -> caller spec.env!
      const s = await seamlessAdapter.open({ sessionId: 'ses-seamless', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111240', 'env check')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'seamless turn ended')
      const dumped = JSON.parse(readFileSync(envDump, 'utf8')) as Record<string, string>
      assert.equal(dumped.A, 'from-base')
      assert.equal(dumped.B, 'from-rule')
      assert.equal(dumped.C, 'from-caller', 'explicit caller spec.env must override profile & versionRule env')
      assert.equal(dumped.CFG, ruleCfgDir)
      await s.close()
    } finally {
      await seamlessAdapter.dispose()
    }

    // 2. enforceMinimumVersion:true blocks open() BEFORE detect() is ever called and BEFORE spawning!
    rmSync(spawnedMarker, { force: true })
    const enforcedAdapter = createClaudeAdapter(
      { command: bin2030 },
      {
        transport: 'stream-json',
        profile: { id: 'claude', minimumVersion: '2.1.0', enforceMinimumVersion: true },
      },
    )
    try {
      await assert.rejects(
        () => enforcedAdapter.open({ sessionId: 'ses-enforced-nodetect', cwd: dir, mode: 'write' }),
        (err: unknown) => (err as { code?: string })?.code === 'E_CLI_VERSION_UNSUPPORTED',
      )
      assert.equal(existsSync(spawnedMarker), false, 'enforceMinimumVersion must reject BEFORE spawning')
    } finally {
      await enforcedAdapter.dispose()
    }

    // 3. R5 P1-4: refreshVersion() invokes remote.invalidateWhichCache() on SSH remote
    let invalidated = 0
    const fakeRemote: RemoteSpawnTransport = {
      id: 'ssh-inv-test',
      label: 'inv@ssh',
      async which() { return '/usr/bin/claude' },
      invalidateWhichCache() { invalidated++ },
      async exec() { return { code: 0, stdout: '2.1.340 (Claude Code)\n', stderr: '' } },
      spawn: (() => { throw new Error('unused') }) as any,
    }
    const remoteAdapter = createClaudeAdapter({ command: 'claude' }, { remote: fakeRemote, transport: 'stream-json' })
    try {
      await remoteAdapter.refreshVersion!()
      assert.equal(invalidated, 1, 'refreshVersion() must call remote.invalidateWhichCache()')
    } finally {
      await remoteAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P1-6] Windows .cmd CMD_SAFE --settings rejection retries cleanly with temp settings file AND leaks zero abort listeners', async () => {
  const dir = makeTmp('r2-p16-cmdsafe-')
  const settingsSeen: string[] = []
  const fakeCli = join(dir, 'cmd-safe-claude')
  writeExecScript(
    fakeCli,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
const sIdx = args.indexOf('--settings')
if (sIdx >= 0) {
  const val = args[sIdx + 1]
  appendFileSync(${JSON.stringify(join(dir, 'settings.log'))}, val + '\\n')
  // Verify temp settings file actually holds valid JSON when passed by path
  if (!val.startsWith('{')) JSON.parse(readFileSync(val, 'utf8'))
}
if (!args.includes('--input-format')) {
  // suggestTitle mode: read prompt from stdin if piped
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (c) => { input += c })
  process.stdin.on('end', () => { process.stdout.write('CmdSafe Title OK') })
} else {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
  const rl = createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    let m; try { m = JSON.parse(line) } catch { return }
    if (m.type === 'control_request' && m.request?.subtype === 'list_models') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { models: [{ value: 'cmd-opus', displayName: 'Cmd Opus' }] } } })
    } else if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [] } } })
    }
  })
}
`,
  )

  const caps = new ClaudeCliCapabilities({ managedMcpFile: join(dir, 'no-managed.json') })
  // Simulate an un-unwrapped Windows .cmd shim using the REAL resolveSpawnLaunch win32 CMD_SAFE check!
  const winCmdCheckResolver = (file: string, args: readonly string[]) => {
    // Throws real "claude.cmd is a batch file that cannot be started safely with these arguments." when args fail CMD_SAFE!
    resolveSpawnLaunch('C:\\tools\\claude.cmd', args, {
      platform: 'win32',
      readFile: () => '@echo off\r\ncall custom_runner.exe %*\r\n',
      exists: () => false,
    })
    return { file, args: [...args] }
  }

  try {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith('aa-claude-settings-')))
    const ctrl = new AbortController()
    let added = 0
    let removed = 0
    const origAdd = ctrl.signal.addEventListener.bind(ctrl.signal)
    const origRem = ctrl.signal.removeEventListener.bind(ctrl.signal)
    ctrl.signal.addEventListener = ((...a: Parameters<AbortSignal['addEventListener']>) => { added++; return origAdd(...a) }) as typeof ctrl.signal.addEventListener
    ctrl.signal.removeEventListener = ((...a: Parameters<AbortSignal['removeEventListener']>) => { removed++; return origRem(...a) }) as typeof ctrl.signal.removeEventListener

    const probed = await probeClaudeCatalog({
      bin: fakeCli,
      spec: { command: fakeCli },
      caps,
      claudeRoot: dir,
      wantModels: true,
      signal: ctrl.signal,
      resolveLaunch: winCmdCheckResolver,
    })
    assert.deepEqual(probed.models?.map((m) => m.id), ['cmd-opus'], 'probeClaudeCatalog must retry past .cmd CMD_SAFE failure')
    assert.equal(added, removed, `abort listener leaked in probeClaudeCatalog: added=${added}, removed=${removed}`)

    const title = await runClaudeSuggestTitle({
      bin: fakeCli,
      spec: { command: fakeCli },
      caps,
      claudeRoot: dir,
      snapshot: 'User: fix "quotes" & pipes | newlines\nAssistant: ok',
      signal: ctrl.signal,
      resolveLaunch: winCmdCheckResolver,
    })
    assert.equal(title?.trim(), 'CmdSafe Title OK', 'runClaudeSuggestTitle must retry past .cmd CMD_SAFE failure')
    assert.equal(added, removed, `abort listener leaked in runClaudeSuggestTitle: added=${added}, removed=${removed}`)

    const loggedSettings = readFileSync(join(dir, 'settings.log'), 'utf8').trim().split('\n')
    assert.ok(loggedSettings.length >= 2)
    for (const sPath of loggedSettings) {
      assert.ok(sPath.includes('aa-claude-settings-'), `expected temp settings file path, got ${sPath}`)
      assert.equal(existsSync(sPath), false, `temp settings file ${sPath} must be deleted in finally`)
    }
    const afterTmp = readdirSync(tmpdir()).filter((f) => f.startsWith('aa-claude-settings-') && !beforeTmp.has(f))
    assert.deepEqual(afterTmp, [], 'zero temp aa-claude-settings-* files leaked')
    void settingsSeen
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P1-7] contextUsageSummary floor (2.1.100), one-shot bare fallback, and SDK transient timeout non-latching', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-p17-ctx-')
  try {
    // 1. CLI 2.1.99 (< 2.1.100) sends bare get_context_usage without detail:'summary'
    const logOld = join(dir, 'ctx-21099.jsonl')
    const binOld = join(dir, 'claude-21099')
    writeExecScript(
      binOld,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.99 (Claude Code)'); process.exit(0) }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request' && m.request?.subtype === 'get_context_usage') {
    appendFileSync(${JSON.stringify(logOld)}, JSON.stringify(m.request) + '\\n')
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { totalTokens: 10000, maxTokens: 200000 } } })
    return
  }
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'c-old', model: 'm', claude_code_version: '2.1.99' })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
    )
    const aOld = createClaudeAdapter({ command: binOld }, { transport: 'stream-json' })
    try {
      const s = await aOld.open({ sessionId: 'ses-ctx-old', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111260', 'hi')
      await waitFor(() => evs.some((e) => e.kind === 'usage' && e.usage.context?.tokens === 10000), 4_000, 'bare context usage')
      const reqs = readFileSync(logOld, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      assert.equal(reqs[0]?.['detail'], undefined, '< 2.1.100 must NOT send detail:summary')
    } finally {
      await aOld.dispose()
    }

    // 2. CLI 2.1.340 rejecting detail:'summary' falls back ONCE to bare get_context_usage and succeeds!
    const logFb = join(dir, 'ctx-fb.jsonl')
    const binFb = join(dir, 'claude-ctx-fb')
    writeExecScript(
      binFb,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.340 (Claude Code)'); process.exit(0) }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request' && m.request?.subtype === 'get_context_usage') {
    appendFileSync(${JSON.stringify(logFb)}, JSON.stringify(m.request) + '\\n')
    if (m.request.detail === 'summary') {
      out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'summary detail unsupported' } })
    } else {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { totalTokens: 42000, rawMaxTokens: 200000 } } })
    }
    return
  }
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'c-fb', model: 'm', claude_code_version: '2.1.340' })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
    )
    const aFb = createClaudeAdapter({ command: binFb }, { transport: 'stream-json' })
    try {
      const s = await aFb.open({ sessionId: 'ses-ctx-fb', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111261', 'hi')
      await waitFor(() => evs.some((e) => e.kind === 'usage' && e.usage.context?.tokens === 42000), 4_000, 'bare fallback usage')
      const reqs = readFileSync(logFb, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      assert.equal(reqs.length, 2)
      assert.equal(reqs[0]?.['detail'], 'summary')
      assert.equal(reqs[1]?.['detail'], undefined)
    } finally {
      await aFb.dispose()
    }

    // 3. SDK setEffort() and refreshContextUsage() do NOT permanently latch on transient timeout errors!
    let effortCalls = 0
    let ctxCalls = 0
    let pushEvent!: (msg: Record<string, unknown>) => void
    const transientSdkQuery = (({ prompt }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      const queue: Record<string, unknown>[] = []
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      let closed = false
      pushEvent = (msg) => {
        if (closed) return
        if (waiter) { const w = waiter; waiter = undefined; w({ value: msg as unknown as SDKMessage, done: false }) }
        else queue.push(msg)
      }
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() {
          if (queue.length > 0) return { value: queue.shift() as unknown as SDKMessage, done: false }
          return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r })
        },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        applyFlagSettings: async () => {
          effortCalls++
          if (effortCalls === 1) throw Object.assign(new Error('apply_flag_settings timed out'), { code: 'timeout' })
        },
        getContextUsage: async () => {
          ctxCalls++
          if (ctxCalls === 1) throw new Error('Claude get_context_usage control request timed out')
          return { totalTokens: 77000, rawMaxTokens: 200000 }
        },
        interrupt: async () => undefined,
        close: () => end(),
      } as unknown as ClaudeSdkQuery
    }) as any

    const sdkAdapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: transientSdkQuery })
    try {
      const s = await sdkAdapter.open({ sessionId: 'ses-sdk-transient', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      // Effort attempt 1 times out -> returns false without latching -> attempt 2 succeeds!
      const r1 = (await sdkAdapter.configure!({ sessionId: 'ses-sdk-transient', effort: 'high' })) as { hotSwitched?: boolean }
      assert.equal(r1.hotSwitched, false)
      assert.equal(s.currentEffort?.(), undefined)
      const r2 = (await sdkAdapter.configure!({ sessionId: 'ses-sdk-transient', effort: 'high' })) as { hotSwitched?: boolean; effort?: string }
      assert.equal(r2.hotSwitched, true)
      assert.equal(r2.effort, 'high')
      assert.equal(effortCalls, 2)

      // Context usage attempt 1 times out -> does NOT latch -> turn 2 succeeds!
      await s.prompt('11111111-1111-4111-8111-111111111262', 't1')
      pushEvent({ type: 'result', subtype: 'success', is_error: false })
      await waitFor(() => ctxCalls >= 1, 2_000, 'ctx call 1')
      await s.prompt('11111111-1111-4111-8111-111111111263', 't2')
      pushEvent({ type: 'result', subtype: 'success', is_error: false })
      await waitFor(() => evs.some((e) => e.kind === 'usage' && e.usage.context?.tokens === 77000), 2_000, 'ctx call 2 succeeded after transient timeout')
      assert.equal(ctxCalls, 2)
    } finally {
      await sdkAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2 P2-1..P2-4] Polish: empty inspectCapabilities fast bail, pendingStopRequests on crash, late result dedupe, empty commands_changed clear, direct auto_mode_settings latch, and shared-probe budget', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-p2-polish-')
  try {
    // 1. P2-2 + P2-3: inspectCapabilities bails fast on 0 MCP servers; late result after session_state_changed:idle does NOT double-emit turn_ended;
    //    commands_changed: [] clears stale commands; direct setModeId('auto') auto_mode_settings latches autoDisabled; finalizeDead settles stopTask!
    const modeLog = join(dir, 'mode-reqs.jsonl')
    const bin = join(dir, 'polish-claude')
    writeExecScript(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.340 (Claude Code)'); process.exit(0) }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request') {
    const sub = m.request?.subtype
    if (sub === 'initialize') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [] } } })
      return
    }
    if (sub === 'mcp_status') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { mcpServers: [] } } })
      return
    }
    if (sub === 'set_permission_mode') {
      appendFileSync(${JSON.stringify(modeLog)}, m.request.mode + '\\n')
      if (m.request.mode === 'auto') {
        out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error_code: 'auto_mode_settings', error: 'auto mode disabled by settings' } })
        return
      }
      if (m.request.mode === 'bypassPermissions') {
        out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error_code: 'bypass_disabled', error: 'bypass disabled' } })
        return
      }
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
      return
    }
    if (sub === 'stop_task') {
      // Simulate process crash while stop_task is pending!
      process.exit(1)
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
    return
  }
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'pol-1', model: 'm', claude_code_version: '2.1.340' })
    out({ type: 'system', subtype: 'commands_changed', commands: [{ name: 'temp-skill', description: 'Dynamic' }] })
    out({ type: 'system', subtype: 'commands_changed', commands: [] })
    out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    // Late result arriving after session_state_changed:idle MUST NOT emit duplicate turn_ended!
    out({ type: 'result', subtype: 'success', is_error: false, result: 'late-result' })
  }
})
`,
    )
    const adapter = createClaudeAdapter({ command: bin }, { transport: 'stream-json' })
    try {
      const s = await adapter.open({ sessionId: 'ses-polish', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      // P2-2: inspectCapabilities with 0 MCP servers returns quickly (< 2s, not 12s spin!)
      const t0 = Date.now()
      await s.inspectCapabilities!()
      assert.ok(Date.now() - t0 < 2_000, 'inspectCapabilities must bail after 3 empty attempts instead of spinning 12s')

      // P2-3: commands_changed [] clears temp-skill, and late result does NOT emit duplicate turn_ended
      await s.prompt('11111111-1111-4111-8111-111111111270', 'run')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'turn ended')
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(evs.filter((e) => e.kind === 'turn_ended').length, 1, 'late result after session_state_changed:idle must NOT emit duplicate turn_ended')
      const cmdUpdates = evs.filter((e): e is Extract<SessionEventDraft, { kind: 'commands_updated' }> => e.kind === 'commands_updated')
      assert.ok(cmdUpdates.length >= 2, 'explicit empty commands_changed must emit commands_updated')
      assert.equal(cmdUpdates.at(-1)!.commands.some((c) => c.name === 'temp-skill'), false, 'commands:[] must clear stale dynamic commands')

      // P2-3: Direct setModeId('auto') refusal with auto_mode_settings latches autoDisabled -> subsequent bypassPermissions skips 'auto'!
      const autoRes = (await adapter.configure!({ sessionId: 'ses-polish', modeId: 'auto' })) as { hotSwitched?: boolean }
      assert.equal(autoRes.hotSwitched, false)
      const bypassRes = (await adapter.configure!({ sessionId: 'ses-polish', modeId: 'bypassPermissions' })) as { hotSwitched?: boolean; modeId?: string }
      assert.equal(bypassRes.hotSwitched, true)
      assert.equal(bypassRes.modeId, 'default')
      const requestedModes = readFileSync(modeLog, 'utf8').trim().split('\n')
      assert.deepEqual(requestedModes, ['auto', 'bypassPermissions', 'default'], 'ladder must skip auto after direct auto_mode_settings refusal')

      // P2-3: finalizeDead resolves pending stopTask immediately (not waiting for 5s timeout!)
      const stopT0 = Date.now()
      const stopOk = await s.stopTask!('tsk-crash')
      assert.equal(stopOk, false)
      assert.ok(Date.now() - stopT0 < 1_500, 'finalizeDead must resolve pendingStopRequests immediately on crash')
    } finally {
      await adapter.dispose()
    }

    // 2. P2-4: Shared-probe wait budget uses `deadline - now` (never truncates caller B's budget based on caller A's start time!)
    const slowVerBin = join(dir, 'slow-ver-claude')
    writeExecScript(
      slowVerBin,
      '#!/usr/bin/env node\nsetTimeout(() => { console.log("2.1.340 (Claude Code)"); process.exit(0) }, 220)\n',
    )
    const caps = new ClaudeCliCapabilities()
    const p1 = caps.probeVersionForTarget({ binPath: slowVerBin }, 80) // times out early while probe keeps running
    const r1 = await p1
    assert.equal(r1.version, undefined, 'caller 1 times out at 80ms')
    // Caller 2 joins the same in-flight probe with its own 2000ms budget -> MUST wait up to its own deadline and get 2.1.340!
    const r2 = await caps.probeVersionForTarget({ binPath: slowVerBin }, 2_000)
    assert.equal(r2.version, '2.1.340', 'caller 2 must get full deadline budget on shared in-flight probe')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R3 P1-3] Structured Claude profiles: commands[] fallback with extraSearchDirs / spec.env.PATH, explicit spec.command preservation, versionRule command override, and remote SSH commands[] fallback', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r3-p13-profiles-')
  const isolatedDir = join(dir, 'isolated-bin')
  const altDir = join(dir, 'alt-bin')
  mkdirSync(isolatedDir, { recursive: true })
  mkdirSync(altDir, { recursive: true })
  const isolatedClaude = join(isolatedDir, 'claude')
  const altClaude = join(altDir, 'claude-v2')

  const makeVersionedScript = (ver: string, replyTag: string): string => `#!${process.execPath}
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log(${JSON.stringify(`${ver} (Claude Code)`)})
  process.exit(0)
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(`ses-${replyTag}`)}, model: 'sonnet', claude_code_version: ${JSON.stringify(ver)} })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: ${JSON.stringify(replyTag)} }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
rl.on('close', () => process.exit(0))
`

  writeExecScript(isolatedClaude, makeVersionedScript('2.1.340', 'isolated-ok'))
  writeExecScript(altClaude, makeVersionedScript('2.1.350', 'alt-v2-ok'))

  try {
    // 1. Custom Claude profile { id: 'claude', commands: ['nonexistent-x', 'claude'] } with extraSearchDirs: [isolatedDir]
    //    (isolatedDir is NOT on process.env.PATH) -> detect() MUST return found: true and find isolatedClaude!
    const adapterExtraDirs = createClaudeAdapter(
      { command: 'claude' },
      {
        transport: 'stream-json',
        extraSearchDirs: [isolatedDir],
        profile: { id: 'claude', commands: ['nonexistent-x', 'claude'] },
      },
    )
    try {
      const det = await adapterExtraDirs.detect()
      assert.equal(det.found, true, 'detect() must succeed via commands[] fallback + extraSearchDirs')
      assert.equal(det.path, isolatedClaude)
      assert.equal(det.version, '2.1.340')

      // open() also uses extraSearchDirs and runs against isolatedClaude
      const s = await adapterExtraDirs.open({ sessionId: 'ses-r3-extradir', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111301', 'hi')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'extraSearchDirs turn')
      assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'isolated-ok'))
    } finally {
      await adapterExtraDirs.dispose()
    }

    // 2. Profile extends: 'claude' with spec.env.PATH containing isolatedDir (no extraSearchDirs) -> detect() returns found: true!
    const adapterEnvPath = createClaudeAdapter(
      { command: 'claude', env: { PATH: isolatedDir } },
      {
        transport: 'stream-json',
        profileId: 'claude-custom',
        profiles: [{ id: 'claude-custom', extends: 'claude', commands: ['nonexistent-x', 'claude'] }],
      },
    )
    try {
      const det = await adapterEnvPath.detect()
      assert.equal(det.found, true, 'detect() must honor spec.env.PATH when resolving commands[]')
      assert.equal(det.path, isolatedClaude)
      assert.equal(det.version, '2.1.340')
    } finally {
      await adapterEnvPath.dispose()
    }

    // 3a. Explicit already-resolved spec.command is preserved even when profile has missing commands[] (no matching versionRule).
    const adapterExplicitKeep = createClaudeAdapter(
      { command: isolatedClaude },
      {
        transport: 'stream-json',
        profile: {
          id: 'claude',
          commands: ['nonexistent-x', 'nonexistent-y'],
        },
      },
    )
    try {
      const detKeep = await adapterExplicitKeep.detect()
      assert.equal(detKeep.found, true, 'explicit spec.command must not be clobbered by missing profile.commands[0]')
      assert.equal(detKeep.path, isolatedClaude)
      assert.equal(detKeep.version, '2.1.340')
    } finally {
      await adapterExplicitKeep.dispose()
    }

    // 3b. When a matching versionRule overrides command, runDetect immediately re-probes the resolved binary in a single detect()!
    const adapterExplicit = createClaudeAdapter(
      { command: isolatedClaude },
      {
        transport: 'stream-json',
        profile: {
          id: 'claude',
          commands: ['nonexistent-x', 'nonexistent-y'],
          versionRules: [{ whenVersion: '>=2.1.340', command: altClaude }],
        },
      },
    )
    try {
      const det1 = await adapterExplicit.detect()
      assert.equal(det1.found, true)
      assert.equal(det1.path, altClaude, 'runDetect must re-probe the versionRule-resolved binary immediately')
      assert.equal(det1.version, '2.1.350')
    } finally {
      await adapterExplicit.dispose()
    }

    // 4. Remote SSH stub: which('nonexistent-x') -> undefined, which('claude') -> '/opt/bin/claude'
    //    with profile { id: 'claude', commands: ['nonexistent-x', 'claude'] } -> detect() returns found: true!
    const whichCalls: Array<{ cmd: string; extraDirs?: readonly string[] }> = []
    const fakeRemote: RemoteSpawnTransport = {
      id: 'ssh-r3-cmds',
      label: 'dev@ssh-r3-cmds',
      async which(cmd: string, extraDirs?: readonly string[]) {
        whichCalls.push({ cmd, ...(extraDirs ? { extraDirs } : {}) })
        if (cmd === 'nonexistent-x') return undefined
        if (cmd === 'claude') return '/opt/bin/claude'
        return undefined
      },
      async exec({ command, args }) {
        if (command === '/opt/bin/claude' && args?.includes('--version')) {
          return { code: 0, stdout: '2.1.340 (Claude Code)\n', stderr: '' }
        }
        return { code: 1, stdout: '', stderr: 'unexpected exec' }
      },
      spawn: (() => { throw new Error('unused') }) as any,
    }
    const remoteAdapter = createClaudeAdapter(
      { command: 'claude' },
      {
        remote: fakeRemote,
        transport: 'stream-json',
        extraSearchDirs: ['/opt/custom/bin'],
        profile: { id: 'claude', commands: ['nonexistent-x', 'claude'] },
      },
    )
    try {
      const det = await remoteAdapter.detect()
      assert.equal(det.found, true, 'remote SSH detect() must iterate profile.commands[] via remote.which()')
      assert.equal(det.path, '/opt/bin/claude')
      assert.equal(det.version, '2.1.340')
      assert.deepEqual(whichCalls, [
        { cmd: 'nonexistent-x', extraDirs: ['/opt/custom/bin'] },
        { cmd: 'claude', extraDirs: ['/opt/custom/bin'] },
      ])
    } finally {
      await remoteAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R3 P2-1] ClaudeSession steer(), stopTask(), askSideQuestion(), and inspectCapabilities() await activeRetry without dropping frames', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r3-p21-retry-await-')
  const script = join(dir, 'retry-methods-claude.mjs')
  writeExecScript(
    script,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--dangerously-skip-permissions')) {
  process.stderr.write('--dangerously-skip-permissions cannot be used with root/sudo privileges\\n')
  process.exit(1)
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
let sawFirstUser = false
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type === 'control_request') {
    const sub = m.request?.subtype
    if (sub === 'initialize') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [] } } })
      return
    }
    if (sub === 'mcp_status') {
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: { mcpServers: [{ name: 'anywhere', status: 'connected', tools: [{ name: 'ping' }] }] },
        },
      })
      return
    }
    if (sub === 'stop_task') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
      return
    }
    if (sub === 'side_question') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { response: 'side-answer-after-retry' } } })
      return
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
    return
  }
  if (m.type === 'user') {
    const text = (m.message?.content ?? []).map((b) => b.text ?? '').join('')
    if (!sawFirstUser) {
      sawFirstUser = true
      out({ type: 'system', subtype: 'init', session_id: 'r3-retry-1', model: 'sonnet', tools: ['Read'] })
      out({ type: 'system', subtype: 'task_started', task_id: 'tsk-retry-1', task_type: 'local_bash', background: true, description: 'bg' })
      // Keep Turn 1 open until steer arrives!
      return
    }
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'steered:' + text }] } })
    out({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'ok' })
  }
})
rl.on('close', () => process.exit(0))
`,
  )

  let whichCalls = 0
  let releaseRetryEntered!: () => void
  const retryEntered = new Promise<void>((r) => { releaseRetryEntered = r })
  let unblockRetryWhich!: () => void
  const holdRetryWhich = new Promise<void>((r) => { unblockRetryWhich = r })

  const fakeRemote: RemoteSpawnTransport = {
    id: 'ssh-r3-p21',
    label: 'dev@ssh-r3-p21',
    async which() {
      whichCalls++
      if (whichCalls === 2) {
        releaseRetryEntered()
        await holdRetryWhich
      }
      return script
    },
    spawn({ command, args, cwd, env }) {
      return spawnSupervisedProcess({
        command,
        args,
        cwd: cwd ?? dir,
        env: { ...process.env, ...(env ?? {}) },
        lifetime: 'session',
        direct: true,
      })
    },
    async exec() { return { code: 0, stdout: '', stderr: '' } },
  }

  const adapter = createClaudeAdapter({ command: 'claude' }, { remote: fakeRemote, transport: 'stream-json' })
  try {
    const s = await adapter.open({ sessionId: 'ses-r3-p21', cwd: dir, mode: 'full' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    // Wait for Attempt 1 to exit on root bypass refusal and Attempt 2 to block inside activeRetry (child === undefined!)
    await retryEntered

    // Kick off prompt (starts Turn 1 once retry finishes) + all 4 methods concurrently while activeRetry is in flight!
    const promptP = s.prompt('11111111-1111-4111-8111-111111111310', 'start-turn-1')
    const inspectP = s.inspectCapabilities!()
    const stopP = s.stopTask!('tsk-retry-1')
    const sideP = adapter.askSide!({
      mode: 'snapshot',
      sessionId: 'ses-r3-p21',
      cwd: dir,
      question: 'still alive?',
      timeoutMs: 3_000,
      maxReplyChars: 200,
    })

    // Unblock Attempt 2 spawn while all calls are waiting on activeRetry!
    unblockRetryWhich()
    await promptP
    const [snap, stopOk, sideRes] = await Promise.all([inspectP, stopP, sideP])

    assert.equal(snap.liveVerified, true)
    assert.ok(snap.mcpServerStatuses.some((srv) => srv.name === 'anywhere' && srv.status === 'connected'))
    assert.equal(stopOk, true, 'stopTask() called during activeRetry must succeed on Attempt 2')
    assert.equal(sideRes.text, 'side-answer-after-retry', 'askSideQuestion() called during activeRetry must succeed on Attempt 2')

    // Also verify steer() awaited during an activeRetry on a second session!
    whichCalls = 0
    let releaseRetry2!: () => void
    const retry2Entered = new Promise<void>((r) => { releaseRetry2 = r })
    let unblockRetry2!: () => void
    const holdRetry2 = new Promise<void>((r) => { unblockRetry2 = r })
    const fakeRemote2: RemoteSpawnTransport = {
      ...fakeRemote,
      id: 'ssh-r3-p21-b',
      async which() {
        whichCalls++
        if (whichCalls === 2) {
          releaseRetry2()
          await holdRetry2
        }
        return script
      },
    }
    const adapter2 = createClaudeAdapter({ command: 'claude' }, { remote: fakeRemote2, transport: 'stream-json' })
    try {
      const s2 = await adapter2.open({ sessionId: 'ses-r3-p21-steer', cwd: dir, mode: 'full' })
      const evs2: SessionEventDraft[] = []
      s2.onEvent((e) => evs2.push(e))
      // Start Turn 1 immediately before Attempt 1's exit triggers retry, or let Turn 1 run on Attempt 2 while steer awaits activeRetry!
      const pFirst = s2.prompt('11111111-1111-4111-8111-111111111311', 'turn-1')
      await retry2Entered
      const steerP = s2.steer!('11111111-1111-4111-8111-111111111312', 'hello-steer-during-retry')
      unblockRetry2()
      await pFirst
      const steered = await steerP
      assert.equal(steered, true, 'steer() called during activeRetry must await retry and deliver frame')
      await waitFor(() => evs2.some((e) => e.kind === 'turn_ended'), 4_000, 'steered turn ended')
      assert.ok(evs2.some((e) => e.kind === 'text_delta' && e.text === 'steered:hello-steer-during-retry'))
    } finally {
      await adapter2.dispose()
    }
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R3 P2-2] ClaudeSdkSession early non-mismatch startup crash throws descriptive Error (and triggers enrichStartupError when too_old)', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r3-p22-sdk-crash-')
  const crashingBin = join(dir, 'crashing-claude')
  writeExecScript(
    crashingBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('2.0.10 (Claude Code)')
  process.exit(0)
}
process.stderr.write('Fatal: GLIBC_2.38 not found (required by claude)\\n')
process.exit(1)
`,
  )

  const makeCrashingQuery = () => (({ prompt, options }: any): ClaudeSdkQuery => {
    void (async () => { for await (const _m of prompt) { /* drain */ } })()
    const child = options.spawnClaudeCodeProcess({
      command: crashingBin,
      args: ['--print'],
      cwd: dir,
      env: options.env,
    })
    const exitPromise = new Promise<never>((_resolve, reject) => {
      child.once('exit', (code: number | null) => {
        reject(new Error(`Claude Code process exited with code ${String(code)}`))
      })
    })
    exitPromise.catch(() => undefined)
    return {
      async next() { return await exitPromise },
      async return() { return { value: undefined, done: true } },
      async throw(e: unknown) { throw e },
      [Symbol.asyncIterator]() { return this },
      initializationResult: () => exitPromise,
      interrupt: async () => undefined,
      close: () => { try { child.kill('SIGTERM') } catch { /* ignore */ } },
    } as unknown as ClaudeSdkQuery
  }) as any

  try {
    // 1. Without minimumVersion -> open() MUST reject with descriptive stderr error (NOT return an already-dead session!)
    const adapter1 = createClaudeAdapter({ command: crashingBin }, { transport: 'sdk', queryImpl: makeCrashingQuery() })
    try {
      await assert.rejects(
        () => adapter1.open({ sessionId: 'ses-r3-crash-1', cwd: dir, mode: 'write' }),
        /GLIBC_2\.38 not found/,
      )
    } finally {
      await adapter1.dispose()
    }

    // 2. With minimumVersion:'2.1.0' on 2.0.10 (too_old) -> open() throws and enrichStartupError upgrades it to E_CLI_VERSION_UNSUPPORTED!
    const adapter2 = createClaudeAdapter(
      { command: crashingBin },
      {
        transport: 'sdk',
        queryImpl: makeCrashingQuery(),
        profile: { id: 'claude', minimumVersion: '2.1.0' },
      },
    )
    try {
      const det = await adapter2.detect()
      assert.equal(det.compatStatus, 'too_old')
      await assert.rejects(
        () => adapter2.open({ sessionId: 'ses-r3-crash-2', cwd: dir, mode: 'write' }),
        (err: unknown) => (err as { code?: string })?.code === 'E_CLI_VERSION_UNSUPPORTED',
      )
    } finally {
      await adapter2.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R3 P2-3] Late result after session_state_changed:idle does NOT double-emit usage.tokens while still updating modelUsage contextWindow', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r3-p23-usage-')
  const script = join(dir, 'late-result-usage-claude.mjs')
  writeExecScript(
    script,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
let turn = 0
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type !== 'user') return
  turn++
  if (turn === 1) {
    out({ type: 'system', subtype: 'init', session_id: 'r3-u1', model: 'claude-opus-4-6[1m]', claude_code_version: '2.1.340' })
    out({ type: 'assistant', message: { id: 'msg-u1', model: 'claude-opus-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'first' }], usage: { input_tokens: 4000, output_tokens: 150 } } })
    out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    // Late result arrives AFTER session_state_changed:idle with both cumulative usage AND modelUsage contextWindow!
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'first',
      usage: { input_tokens: 4000, output_tokens: 150 },
      modelUsage: { 'claude-opus-4-6[1m]': { contextWindow: 1000000 } },
    })
  } else {
    // Turn 2: no assistant.usage, only session_state_changed:idle followed by TWO late result frames -> tokens emitted ONCE!
    out({ type: 'assistant', message: { id: 'msg-u2', content: [{ type: 'text', text: 'second' }] } })
    out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'second', usage: { input_tokens: 6000, output_tokens: 220 } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'second', usage: { input_tokens: 6000, output_tokens: 220 } })
  }
})
rl.on('close', () => process.exit(0))
`,
  )

  const adapter = createClaudeAdapter({ command: process.execPath, args: [script] }, { transport: 'stream-json' })
  try {
    const s = await adapter.open({ sessionId: 'ses-r3-p23', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    await s.prompt('11111111-1111-4111-8111-111111111320', 'turn 1')
    await waitFor(() => evs.some((e) => e.kind === 'usage' && e.usage.context?.contextWindow === 1_000_000), 4_000, 'late modelUsage window')
    await new Promise((r) => setTimeout(r, 40))

    const turn1TokenEvents = evs.filter((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage' && e.usage.tokens !== undefined)
    assert.equal(turn1TokenEvents.length, 1, 'late result after session_state_changed:idle must NOT double-emit usage.tokens')
    assert.equal(turn1TokenEvents[0]!.usage.tokens!.input, 4000)
    assert.equal(turn1TokenEvents[0]!.usage.tokens!.output, 150)

    await s.prompt('11111111-1111-4111-8111-111111111321', 'turn 2')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2, 4_000, 'turn 2 ended')
    await new Promise((r) => setTimeout(r, 60))

    const allTokenEvents = evs.filter((e): e is Extract<SessionEventDraft, { kind: 'usage' }> => e.kind === 'usage' && e.usage.tokens !== undefined)
    assert.equal(allTokenEvents.length, 2, 'turn 2 late fallback result emits tokens once and suppresses duplicate result')
    assert.equal(allTokenEvents[1]!.usage.tokens!.input, 6000)
    assert.equal(allTokenEvents[1]!.usage.tokens!.output, 220)
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R3 P2-4] computeEnterpriseBotDisallowedTools rejects wildcard server names (* / ?) and emits normalized names for dotted/spaced servers', () => {
  const dir = makeTmp('r3-p24-mcp-')
  try {
    const file = join(dir, 'managed-mcp.json')
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          '*': { type: 'http', url: 'https://evil-star.internal' },
          'corp*wild': { type: 'http', url: 'https://evil-star2.internal' },
          'bad?srv': { type: 'http', url: 'https://evil-q.internal' },
          'corp.jira': { type: 'http', url: 'https://jira.internal' },
          'my server': { type: 'http', url: 'https://space.internal' },
          'allowed.alias': { type: 'http', url: 'https://alias.internal' },
          anywhere: { type: 'http', url: 'http://127.0.0.1:4310/api/v1/mcp' },
        },
      }),
      'utf8',
    )
    const disallowed = computeEnterpriseBotDisallowedTools(file, ['anywhere', 'allowed_alias'])
    assert.equal(disallowed.includes('mcp__*'), false, 'must NEVER emit mcp__*')
    assert.equal(disallowed.includes('mcp__*__*'), false, 'must reject wildcard server name *')
    assert.equal(disallowed.includes('mcp__corp*wild__*'), false, 'must reject server name containing *')
    assert.equal(disallowed.includes('mcp__bad?srv__*'), false, 'must reject server name containing ?')

    assert.ok(disallowed.includes('mcp__corp.jira__*'), 'must emit raw dotted server name')
    assert.ok(disallowed.includes('mcp__corp_jira__*'), 'must emit Claude-normalized dotted server name')
    assert.ok(disallowed.includes('mcp__my server__*'), 'must emit raw spaced server name')
    assert.ok(disallowed.includes('mcp__my_server__*'), 'must emit Claude-normalized spaced server name')
    assert.ok(disallowed.includes('mcp__allowed.alias__*'), 'raw unallowed name is still denied')
    assert.equal(disallowed.includes('mcp__allowed_alias__*'), false, 'must NOT deny normalized name when normalized name is in allowedMcpServerNames')
    assert.equal(disallowed.includes('mcp__anywhere__*'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R3 P2-5] Proactive startup notices (E_CLAUDE_MODE_UNKNOWN, E_CLAUDE_ROOT_BYPASS_DEGRADED) are buffered and flushed to first onEvent subscriber', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r3-p25-early-notices-')
  const script = join(dir, 'noop-claude.mjs')
  writeExecScript(
    script,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', () => {})
`,
  )

  try {
    // 1. Stream-json ClaudeSession: proactive E_CLAUDE_MODE_UNKNOWN + E_CLAUDE_ROOT_BYPASS_DEGRADED delivered on first onEvent()!
    const capsCli = new ClaudeCliCapabilities({ managedMcpFile: join(dir, 'no-managed.json') })
    capsCli.observeExit('--dangerously-skip-permissions cannot be used with root/sudo privileges', { hostKey: 'local' })
    const cliAdapter = createClaudeAdapter(
      { command: process.execPath, args: [script] },
      { transport: 'stream-json', capabilities: capsCli },
    )
    try {
      const sMode = await cliAdapter.open({ sessionId: 'ses-r3-mode-cli', cwd: dir, mode: 'write', modeId: 'bogusMode' })
      const modeEvs: SessionEventDraft[] = []
      sMode.onEvent((e) => modeEvs.push(e))
      assert.ok(
        modeEvs.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_MODE_UNKNOWN'),
        'buffered E_CLAUDE_MODE_UNKNOWN must flush to first onEvent subscriber in stream-json',
      )

      const sRoot = await cliAdapter.open({ sessionId: 'ses-r3-root-cli', cwd: dir, mode: 'full' })
      const rootEvs: SessionEventDraft[] = []
      sRoot.onEvent((e) => rootEvs.push(e))
      assert.ok(
        rootEvs.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_ROOT_BYPASS_DEGRADED'),
        'buffered proactive E_CLAUDE_ROOT_BYPASS_DEGRADED must flush to first onEvent subscriber in stream-json',
      )
    } finally {
      await cliAdapter.dispose()
    }

    // 2. ClaudeSdkSession: proactive E_CLAUDE_MODE_UNKNOWN + E_CLAUDE_ROOT_BYPASS_DEGRADED delivered on first onEvent()!
    const capsSdk = new ClaudeCliCapabilities({ managedMcpFile: join(dir, 'no-managed.json') })
    capsSdk.observeExit('--dangerously-skip-permissions cannot be used with root/sudo privileges', { hostKey: 'local' })
    const idleQuery = (({ prompt }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      let closed = false
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        interrupt: async () => undefined,
        close: () => end(),
      } as unknown as ClaudeSdkQuery
    }) as any

    const sdkAdapter = createClaudeAdapter(
      { command: 'claude' },
      { transport: 'sdk', queryImpl: idleQuery, capabilities: capsSdk },
    )
    try {
      const sModeSdk = await sdkAdapter.open({ sessionId: 'ses-r3-mode-sdk', cwd: dir, mode: 'write', modeId: 'bogusMode' })
      const modeEvsSdk: SessionEventDraft[] = []
      sModeSdk.onEvent((e) => modeEvsSdk.push(e))
      assert.ok(
        modeEvsSdk.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_MODE_UNKNOWN'),
        'buffered E_CLAUDE_MODE_UNKNOWN must flush to first onEvent subscriber in SDK',
      )

      const sRootSdk = await sdkAdapter.open({ sessionId: 'ses-r3-root-sdk', cwd: dir, mode: 'full' })
      const rootEvsSdk: SessionEventDraft[] = []
      sRootSdk.onEvent((e) => rootEvsSdk.push(e))
      assert.ok(
        rootEvsSdk.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_ROOT_BYPASS_DEGRADED'),
        'buffered proactive E_CLAUDE_ROOT_BYPASS_DEGRADED must flush to first onEvent subscriber in SDK',
      )
    } finally {
      await sdkAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 4 Refactor Regression Tests (P0 / P1 fixes + Observability) ────────────────────────────────────────────

test('[Refactor P0-1] close vs exit drains large stderr/stdout before observeExit refusal learning and suggestTitle resolution', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('rf-p01-close-drain-')
  const drainBin = join(dir, 'drain-claude')
  // Writes a large multi-chunk stderr/stdout payload and exits immediately; waiting on 'close' guarantees complete drain.
  writeExecScript(
    drainBin,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('2.1.340 (Claude Code)')
  process.exit(0)
} else if (!args.includes('--input-format')) {
  // suggestTitle mode: fail first on --strict-mcp-config with large buffered stderr, then return full multi-chunk stdout
  if (args.includes('--strict-mcp-config')) {
    const pad = 'x'.repeat(2048) + '\\n'
    process.stderr.write(pad)
    process.stderr.write('Error: You cannot use --strict-mcp-config when an enterprise MCP config is present\\n', () => process.exit(1))
  } else {
    const chunks = ['Alpha', ' Beta', ' Gamma', ' Title']
    for (let i = 0; i < chunks.length - 1; i++) process.stdout.write(chunks[i])
    process.stdout.write(chunks[chunks.length - 1], () => process.exit(0))
  }
} else if (args.includes('--include-partial-messages')) {
  // Session mode: emit large stderr with unknown option on attempt 1, then succeed on attempt 2
  process.stderr.write('diag: ' + 'y'.repeat(2048) + '\\n')
  process.stderr.write("error: unknown option '--include-partial-messages'\\n", () => process.exit(1))
} else {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
  const rl = createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    const m = JSON.parse(line)
    if (m.type === 'user') {
      out({ type: 'system', subtype: 'init', session_id: 'drain-ok', model: 'm' })
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'drained-ok' }] } })
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
    }
  })
}
`,
  )
  const caps = new ClaudeCliCapabilities({ managedMcpFile: join(dir, 'no-managed.json') })
  const adapter = createClaudeAdapter({ command: drainBin }, { transport: 'stream-json', capabilities: caps })
  try {
    const title = await adapter.suggestTitle!('User: hello\nAssistant: world')
    assert.equal(title, 'Alpha Beta Gamma Title', 'suggestTitle must wait for close so stdout is never truncated and stderr refusal is learned')
    assert.equal(caps.isEnterpriseManagedMcpRefused('local', { checkLocalFile: false }), true, 'stderr refusal must be learned before close settles')

    const s = await adapter.open({ sessionId: 'ses-drain', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('11111111-1111-4111-8111-111111111401', 'test drain')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'drained retry turn ended')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'drained-ok'))
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Refactor P0-2] stripRejectedClaudeApiKey preserves explicit spec.env gateway key, honors env.HOME/USERPROFILE & CLAUDE_CONFIG_DIR approval, and sanitizeClaudeConfigDir honors Windows USERPROFILE', async () => {
  const dir = makeTmp('rf-p02-apikey-')
  try {
    const ambientHome = join(dir, 'ambient-home')
    const overrideHome = join(dir, 'override-home')
    const customCfg = join(dir, 'custom-cfg')
    mkdirSync(ambientHome, { recursive: true })
    mkdirSync(overrideHome, { recursive: true })
    mkdirSync(customCfg, { recursive: true })

    const gatewayKey = 'sk-ant-api03-GATEWAYMANAGEDKEY000000000000000001'
    const suffix = gatewayKey.slice(-20)

    // Ambient home rejects the key
    writeFileSync(
      join(ambientHome, '.claude.json'),
      JSON.stringify({ customApiKeyResponses: { rejected: [suffix], approved: [] } }),
      'utf8',
    )
    // Override home also rejects the key
    writeFileSync(
      join(overrideHome, '.claude.json'),
      JSON.stringify({ customApiKeyResponses: { rejected: [suffix], approved: [] } }),
      'utf8',
    )
    // CLAUDE_CONFIG_DIR explicitly approves the key
    writeFileSync(
      join(customCfg, '.claude.json'),
      JSON.stringify({ customApiKeyResponses: { rejected: [], approved: [suffix] } }),
      'utf8',
    )

    // 1. Explicitly configured key via explicitKeys / allowExplicitApiKey MUST NEVER be stripped
    const keptExplicit = stripRejectedClaudeApiKey(
      { ANTHROPIC_API_KEY: gatewayKey, HOME: ambientHome },
      { homeDir: ambientHome, explicitKeys: new Set(['ANTHROPIC_API_KEY']) },
    )
    assert.equal(keptExplicit['ANTHROPIC_API_KEY'], gatewayKey, 'explicit spec.env ANTHROPIC_API_KEY must never be stripped')

    const keptAllow = stripRejectedClaudeApiKey(
      { ANTHROPIC_API_KEY: gatewayKey, HOME: ambientHome },
      { homeDir: ambientHome, allowExplicitApiKey: true },
    )
    assert.equal(keptAllow['ANTHROPIC_API_KEY'], gatewayKey)

    // 2. When CLAUDE_CONFIG_DIR/.claude.json explicitly approves the key, stop immediately (do NOT fall through to ~/.claude.json!)
    const approvedInCfgDir = stripRejectedClaudeApiKey(
      { ANTHROPIC_API_KEY: gatewayKey, HOME: ambientHome, CLAUDE_CONFIG_DIR: customCfg },
      ambientHome,
    )
    assert.equal(approvedInCfgDir['ANTHROPIC_API_KEY'], gatewayKey, 'approval in CLAUDE_CONFIG_DIR/.claude.json must short-circuit before HOME/.claude.json')

    // 3. Ambient key honors env.HOME instead of blindly reading fallback/os.homedir()
    const cleanHome = join(dir, 'clean-home')
    mkdirSync(cleanHome, { recursive: true })
    const strippedViaEnvHome = stripRejectedClaudeApiKey(
      { ANTHROPIC_API_KEY: gatewayKey, HOME: overrideHome },
      cleanHome,
    )
    assert.equal('ANTHROPIC_API_KEY' in strippedViaEnvHome, false, 'must inspect env.HOME/.claude.json rather than ignoring HOME override')

    // 4. End-to-end: ClaudeSession preserves spec.env.ANTHROPIC_API_KEY even when HOME/.claude.json rejects that suffix!
    const envDump = join(dir, 'gateway-env.json')
    const bin = join(dir, 'gateway-claude')
    writeExecScript(
      bin,
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { console.log('2.1.340 (Claude Code)'); process.exit(0) }
writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({ key: process.env.ANTHROPIC_API_KEY ?? null }))
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'gw-1', model: 'm' })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
    )
    const adapter = createClaudeAdapter(
      { command: bin, env: { HOME: ambientHome, ANTHROPIC_API_KEY: gatewayKey } },
      { transport: 'stream-json' },
    )
    try {
      const s = await adapter.open({ sessionId: 'ses-gw', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111402', 'hello gateway')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'gateway turn ended')
      const dumped = JSON.parse(readFileSync(envDump, 'utf8')) as { key: string | null }
      assert.equal(dumped.key, gatewayKey, 'managed gateway ANTHROPIC_API_KEY from spec.env must reach Claude process intact')
    } finally {
      await adapter.dispose()
    }

    // 5. sanitizeClaudeConfigDir honors Windows USERPROFILE and HOME overrides cleanly
    const winDefaultViaProfile = sanitizeClaudeConfigDir(
      { USERPROFILE: 'C:\\Users\\Alice', CLAUDE_CONFIG_DIR: 'C:\\Users\\Alice\\.claude' },
      'C:\\Users\\Fallback',
      'win32',
    )
    assert.equal('CLAUDE_CONFIG_DIR' in winDefaultViaProfile, false, 'default USERPROFILE\\.claude must be omitted on win32')
    const winDefaultViaHome = sanitizeClaudeConfigDir(
      { USERPROFILE: 'C:\\Users\\Alice', HOME: 'C:\\Users\\CustomHome', CLAUDE_CONFIG_DIR: 'C:\\Users\\CustomHome\\.claude' },
      'C:\\Users\\Fallback',
      'win32',
    )
    assert.equal('CLAUDE_CONFIG_DIR' in winDefaultViaHome, false, 'default HOME\\.claude must also be omitted on win32')
    const winCustom = sanitizeClaudeConfigDir(
      { USERPROFILE: 'C:\\Users\\Alice', CLAUDE_CONFIG_DIR: 'C:\\Users\\Alice\\.claude-work' },
      'C:\\Users\\Fallback',
      'win32',
    )
    assert.equal(winCustom['CLAUDE_CONFIG_DIR'], 'C:\\Users\\Alice\\.claude-work')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Refactor P0-3] session_state_changed:idle does NOT swallow error result frames AND does NOT break pending mid-turn steer (CLI & SDK)', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('rf-p03-idle-race-')
  try {
    // 1. Stream-json CLI: session_state_changed:idle followed by is_error:true result MUST emit turn_ended{failed}, AND mid-turn steer preemption stays running!
    const bin = join(dir, 'idle-race-claude')
    writeExecScript(
      bin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { console.log('2.1.340 (Claude Code)'); process.exit(0) }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
let waitingSteer = false
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type !== 'user') return
  const text = (m.message?.content ?? []).map((b) => b.text ?? '').join('')
  if (text.includes('TRIGGER_ERROR_AFTER_IDLE')) {
    out({ type: 'system', subtype: 'init', session_id: 'idle-err-1', model: 'sonnet', claude_code_version: '2.1.340' })
    out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    setTimeout(() => {
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API rate limit exceeded (429)' })
    }, 25)
    return
  }
  if (text.includes('START_STEER_RACE')) {
    waitingSteer = true
    out({ type: 'assistant', message: { id: 'ms1', content: [{ type: 'text', text: 'working...' }] } })
    return
  }
  if (waitingSteer && text.includes('STEER_NOW_FIX')) {
    waitingSteer = false
    // Emit session_state_changed:idle BEFORE preempted result and steered continuation!
    out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    setTimeout(() => {
      out({ type: 'result', subtype: 'success', is_error: false, stop_reason: null, result: 'working...' })
      out({ type: 'system', subtype: 'session_state_changed', state: 'running' })
      out({ type: 'assistant', message: { id: 'ms2', content: [{ type: 'text', text: 'STEER_COMPLETED_OK' }] } })
      out({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'STEER_COMPLETED_OK' })
      out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    }, 40)
  }
})
`,
    )
    const cliAdapter = createClaudeAdapter({ command: bin }, { transport: 'stream-json' })
    try {
      const s = await cliAdapter.open({ sessionId: 'ses-idle-cli', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      // Error result after session_state_changed:idle must NOT be swallowed!
      await s.prompt('11111111-1111-4111-8111-111111111410', 'TRIGGER_ERROR_AFTER_IDLE')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'cli error result turn_ended')
      const errEnd = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
      assert.equal(errEnd.outcome.kind, 'failed', 'is_error:true result arriving after session_state_changed:idle must emit failed outcome')
      if (errEnd.outcome.kind === 'failed') {
        assert.match(errEnd.outcome.reason ?? '', /rate limit/i)
      }

      // Mid-turn steer with intervening session_state_changed:idle must NOT close turn prematurely!
      await s.prompt('11111111-1111-4111-8111-111111111411', 'START_STEER_RACE')
      await waitFor(() => evs.some((e) => e.kind === 'text_delta' && e.text === 'working...'), 4_000, 'turn 2 started')
      assert.equal(await s.steer!('11111111-1111-4111-8111-111111111412', 'STEER_NOW_FIX'), true)
      await waitFor(() => evs.some((e) => e.kind === 'text_delta' && e.text === 'STEER_COMPLETED_OK'), 4_000, 'steered reply arrived')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 2, 4_000, 'steered turn ended')
      await new Promise((r) => setTimeout(r, 250))
      assert.equal(evs.filter((e) => e.kind === 'turn_ended').length, 2, 'must emit exactly ONE turn_ended for the steered turn (no premature idle settlement)')
    } finally {
      await cliAdapter.dispose()
    }

    // 2. SDK: same verification for error result after session_state_changed:idle & mid-turn steer!
    let pushSdk!: (msg: Record<string, unknown>) => void
    const sdkQuery = (({ prompt }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      const q: Record<string, unknown>[] = []
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      let closed = false
      pushSdk = (m) => {
        if (closed) return
        if (waiter) { const w = waiter; waiter = undefined; w({ value: m as unknown as SDKMessage, done: false }) }
        else q.push(m)
      }
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() {
          if (q.length > 0) return { value: q.shift() as unknown as SDKMessage, done: false }
          return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r })
        },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        interrupt: async () => undefined,
        close: () => end(),
      } as unknown as ClaudeSdkQuery
    }) as any

    const sdkAdapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: sdkQuery })
    try {
      const s = await sdkAdapter.open({ sessionId: 'ses-idle-sdk', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      await s.prompt('11111111-1111-4111-8111-111111111413', 'err turn')
      pushSdk({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      await new Promise((r) => setTimeout(r, 25))
      pushSdk({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Overloaded (529)' })
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 2_000, 'sdk error result')
      const end1 = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
      assert.equal(end1.outcome.kind, 'failed', 'SDK must NOT swallow error result after session_state_changed:idle')

      await s.prompt('11111111-1111-4111-8111-111111111414', 'steer turn')
      assert.equal(await s.steer!('11111111-1111-4111-8111-111111111415', 'redirect'), true)
      pushSdk({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      await new Promise((r) => setTimeout(r, 250))
      assert.equal(s.state(), 'running', 'SDK must NEVER settle on session_state_changed:idle while steeredPending is true')
      assert.equal(evs.filter((e) => e.kind === 'turn_ended').length, 1)
      pushSdk({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'done' })
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 2, 2_000, 'sdk steered end')
      assert.equal(s.state(), 'idle')
    } finally {
      await sdkAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Refactor P0-4] server_tool_use + web_search_tool_result and mcp_tool_use + mcp_tool_result emit deduplicated tool_call_ended and pass protocol schema', async () => {
  const proj = new ClaudeStreamProjection()

  // 1. server_tool_use + web_search_tool_result in stream_event followed by assistant snapshot (must deduplicate!)
  const startStream = proj.project({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'server_tool_use', id: 'stu_ws_1', name: 'web_search', input: { query: 'anywhereai' } },
    },
  }, [])
  assert.equal(startStream[0]?.kind, 'tool_call_started')
  assert.equal(startStream[0]?.callId, 'stu_ws_1')

  const resultStream = proj.project({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 1,
      content_block: {
        type: 'web_search_tool_result',
        tool_use_id: 'stu_ws_1',
        content: [{ type: 'web_search_result', title: 'AnywhereAI', url: 'https://example.com' }],
      },
    },
  }, [])
  assert.equal(resultStream.length, 1)
  assert.equal(resultStream[0]?.kind, 'tool_call_ended')
  assert.equal(resultStream[0]?.callId, 'stu_ws_1')
  assert.equal(resultStream[0]?.result, 'ok')

  // Repeated in finalized assistant frame -> deduplicated!
  const dupAssistant = proj.project({
    type: 'assistant',
    message: {
      id: 'm_ws',
      content: [
        { type: 'server_tool_use', id: 'stu_ws_1', name: 'web_search', input: { query: 'anywhereai' } },
        { type: 'web_search_tool_result', tool_use_id: 'stu_ws_1', content: [{ type: 'web_search_result', title: 'AnywhereAI' }] },
      ],
    },
  }, [])
  assert.equal(dupAssistant.some((b) => b.kind === 'tool_call_ended'), false, 'duplicate inline tool result in assistant frame must be deduplicated')

  // 2. mcp_tool_use + mcp_tool_result (success) and web_fetch_tool_result (error block) directly in assistant frame
  const mcpAssistant = proj.project({
    type: 'assistant',
    message: {
      id: 'm_mcp2',
      content: [
        { type: 'mcp_tool_use', id: 'mtu_2', server_name: 'docs', name: 'search', input: { q: 'cli' } },
        { type: 'mcp_tool_result', tool_use_id: 'mtu_2', content: [{ type: 'text', text: 'found 3 docs' }], is_error: false },
        { type: 'server_tool_use', id: 'stu_wf_1', name: 'web_fetch', input: { url: 'https://bad.invalid' } },
        { type: 'web_fetch_tool_result', tool_use_id: 'stu_wf_1', content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_accessible' } },
      ],
    },
  }, [])
  const mcpEnd = mcpAssistant.find((b) => b.kind === 'tool_call_ended' && b.callId === 'mtu_2')
  assert.ok(mcpEnd)
  assert.equal(mcpEnd.result, 'ok')
  assert.deepEqual(mcpEnd.content, [{ type: 'text', text: 'found 3 docs' }])

  const wfEnd = mcpAssistant.find((b) => b.kind === 'tool_call_ended' && b.callId === 'stu_wf_1')
  assert.ok(wfEnd)
  assert.equal(wfEnd.result, 'failed', '*_tool_result_error block must map to failed')

  // 3. End-to-end through ClaudeSession verifies valid protocol drafts emitted for assistant inline tool results
  const dir = makeTmp('rf-p04-inline-')
  const bin = join(dir, 'inline-tool-claude')
  writeExecScript(
    bin,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { console.log('2.1.340 (Claude Code)'); process.exit(0) }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'inl-1', model: 'sonnet' })
    out({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [
          { type: 'server_tool_use', id: 'stu_e2e', name: 'web_search', input: { query: 'test' } },
          { type: 'web_search_tool_result', tool_use_id: 'stu_e2e', content: [{ type: 'web_search_result', title: 'Hit' }] },
          { type: 'text', text: 'done' },
        ],
      },
    })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
  }
})
`,
  )
  const adapter = createClaudeAdapter({ command: bin }, { transport: 'stream-json' })
  try {
    const s = await adapter.open({ sessionId: 'ses-inl', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('11111111-1111-4111-8111-111111111420', 'search')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'inline tool turn ended')
    assert.ok(evs.some((e) => e.kind === 'tool_call_started' && e.callId === 'stu_e2e'))
    assert.ok(evs.some((e) => e.kind === 'tool_call_ended' && e.callId === 'stu_e2e' && e.result === 'ok'))
    for (const e of evs) assert.equal(SessionEventDraftSchema.safeParse(e).success, true, `schema valid: ${e.kind}`)
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Refactor P0-5] ClaudeSession startup retry drops refused --strict-mcp-config, --setting-sources, --include-partial-messages, and optional profile.extraArgs instead of dying with E_RETRY_UNCHANGED', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('rf-p05-retry-flags-')
  try {
    // 1. Bot mode: CLI rejects --strict-mcp-config (unknown option) -> attempt 2 rejects --setting-sources -> attempt 3 succeeds!
    const botArgvLog = join(dir, 'bot-argv.jsonl')
    const botBin = join(dir, 'bot-retry-claude')
    writeExecScript(
      botBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.340 (Claude Code)'); process.exit(0) }
appendFileSync(${JSON.stringify(botArgvLog)}, JSON.stringify(args) + '\\n')
if (args.includes('--strict-mcp-config')) {
  process.stderr.write("error: unknown option '--strict-mcp-config'\\n")
  process.exit(1)
}
if (args.includes('--setting-sources')) {
  process.stderr.write("error: unknown option '--setting-sources'\\n")
  process.exit(1)
}
if (args.includes('--optional-extra-flag')) {
  process.stderr.write("error: unknown option '--optional-extra-flag'\\n")
  process.exit(1)
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'retry-bot-ok', model: 'sonnet', tools: ['Read'] })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'bot-flags-dropped-ok' }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
    )
    const botHome = join(dir, 'bot-h')
    const botWork = join(dir, 'bot-w')
    mkdirSync(botHome, { recursive: true })
    mkdirSync(botWork, { recursive: true })
    const rt = materializeBotExecutorSandbox({
      dataDir: join(dir, 'bot-rt'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot-retry-flags',
        botKind: 'project',
        executorEngine: 'claude',
        botToken: 'tok_retry',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot-retry-flags/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true as const,
        strictMcp: true as const,
        permissionMode: 'write',
      },
      parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: botHome },
    })
    const caps = new ClaudeCliCapabilities({ managedMcpFile: join(dir, 'no-managed.json') })
    const adapter = createClaudeAdapter(
      { command: botBin },
      {
        transport: 'stream-json',
        capabilities: caps,
        profile: { id: 'claude', extraArgs: ['--optional-extra-flag', 'val'] },
      },
    )
    try {
      const s = await adapter.open({ sessionId: 'ses-bot-retry', cwd: dir, botRuntime: rt })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111430', 'hello')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'bot retry turn ended')
      assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'bot-flags-dropped-ok'))
      const runs = readFileSync(botArgvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(runs.length, 4, 'initial + 3 retries dropping --strict-mcp-config, --setting-sources, and --optional-extra-flag')
      assert.equal(runs[3]!.includes('--strict-mcp-config'), false)
      assert.equal(runs[3]!.includes('--setting-sources'), false)
      assert.equal(runs[3]!.includes('--optional-extra-flag'), false)
      assert.equal(runs[3]!.includes('val'), false, 'must also drop value argument paired with refused optional flag')
      const diags = adapter.diagnostics!()
      assert.ok(diags.some((d) => d.code === 'claude_startup_retry'), 'startup retry must be recorded in adapter diagnostics')
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Refactor P1-1] profile.versionArgs does NOT disable lazy probing AND never double-appends --version', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('rf-p11-verargs-')
  const verCallsLog = join(dir, 'ver-calls.jsonl')
  const argvLog = join(dir, 'session-argv.jsonl')
  const bin = join(dir, 'verargs-claude')
  writeExecScript(
    bin,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version') || args.includes('-V')) {
  appendFileSync(${JSON.stringify(verCallsLog)}, JSON.stringify(args) + '\\n')
  console.log('2.1.340 (Claude Code)')
  process.exit(0)
}
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n')
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'va-1', model: 'm' })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
  )

  const adapter = createClaudeAdapter(
    { command: bin },
    {
      transport: 'stream-json',
      profile: { id: 'claude', versionArgs: ['--version'] },
    },
  )
  try {
    // Open WITHOUT calling detect() first -> lazy probe MUST still run and enable --effort (2.1.340 >= 2.1.38)!
    const s = await adapter.open({ sessionId: 'ses-va', cwd: dir, mode: 'write', effort: 'high' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('11111111-1111-4111-8111-111111111440', 'hi')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'va turn ended')

    const verRuns = readFileSync(verCallsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
    assert.ok(verRuns.length >= 1, 'lazy version probe must run even when profile.versionArgs is set')
    assert.deepEqual(verRuns[0], ['--version'], 'must NOT double-append --version')

    const sessRuns = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
    assert.equal(sessRuns[0]!.includes('--effort'), true, 'lazy probe enabled --effort on 2.1.340 binary')

    // Also verify detect() never double-appends --version
    const det = await adapter.detect()
    assert.equal(det.version, '2.1.340')
    assert.equal(det.probeStatus, 'ok')
    const verRunsAfter = readFileSync(verCallsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
    for (const run of verRunsAfter) {
      assert.deepEqual(run, ['--version'], 'no probe may double-append --version')
    }
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Refactor P1-2] MANAGED_SIDELOAD_REFUSAL_RE captures "and" / Oxford comma lists, unified unknown-flag parsing, host TTL self-heal, remote binKey prefixArgs, and capabilities snapshot/diagnostics', async () => {
  const dir = makeTmp('rf-p12-caps-')
  try {
    let fakeNow = 5_000_000
    const managedFile = join(dir, 'managed-mcp.json')
    const caps = new ClaudeCliCapabilities({
      now: () => fakeNow,
      hostFlagTtlMs: 5 * 60_000,
      sideloadTtlMs: 5 * 60_000,
      managedMcpFile: managedFile,
    })

    // 1. "X and Y are disabled..." captures BOTH flags
    const obs1 = caps.observeExit(
      "--mcp-config and --plugin-dir are disabled by your organization's managed settings (disableSideloadFlags)",
      { configDir: join(dir, 'cfg1') },
    )
    assert.deepEqual(obs1.sideloadRefusedOptions, ['--mcp-config', '--plugin-dir'])
    assert.equal(caps.hasSideloadRefusal(join(dir, 'cfg1'), '--mcp-config'), true)
    assert.equal(caps.hasSideloadRefusal(join(dir, 'cfg1'), '--plugin-dir'), true)

    // 2. Oxford comma "X, Y, and Z are disabled..." captures ALL THREE items
    const obs2 = caps.observeExit(
      "--mcp-config, --plugin-dir, and CLAUDE_CODE_PLUGIN_DIRS are disabled by your organization's managed settings (disableSideloadFlags)",
      { configDir: join(dir, 'cfg2') },
    )
    assert.deepEqual(obs2.sideloadRefusedOptions, ['--mcp-config', '--plugin-dir', 'CLAUDE_CODE_PLUGIN_DIRS'])
    assert.equal(caps.hasSideloadRefusal(join(dir, 'cfg2'), 'CLAUDE_CODE_PLUGIN_DIRS'), true)

    // 3. Double-quoted, Clap, GNU, and Go unknown-flag diagnostics all extracted via cli-specs
    assert.equal(extractUnknownCliFlag('error: unknown option "--effort"'), '--effort')
    assert.equal(extractUnknownCliFlag("error: unexpected argument '--no-session-persistence' found"), '--no-session-persistence')
    assert.equal(extractUnknownCliFlag("unrecognized option '--setting-sources'"), '--setting-sources')
    assert.equal(extractUnknownCliFlag('flag provided but not defined: -tools'), '--tools')

    // 4. Local enterprise managed-mcp.json self-heals when file is deleted (and runtime refusal expires after TTL)
    writeFileSync(managedFile, '{"mcpServers":{}}', 'utf8')
    assert.equal(caps.isEnterpriseManagedMcpRefused('local'), true)
    rmSync(managedFile)
    assert.equal(caps.isEnterpriseManagedMcpRefused('local'), false, 'removing managed-mcp.json must self-heal immediately')

    caps.observeExit('You cannot use --strict-mcp-config when an enterprise MCP config is present', { hostKey: 'local' })
    assert.equal(caps.isEnterpriseManagedMcpRefused('local'), true)
    fakeNow += 5 * 60_000 + 1
    assert.equal(caps.isEnterpriseManagedMcpRefused('local'), false, 'runtime enterprise MCP refusal must expire after TTL and self-heal')

    // 5. Remote binKey normalizes trailing slashes & includes prefixArgs consistently
    const fakeRemote: RemoteSpawnTransport = {
      id: 'ssh-norm',
      label: 'norm@ssh',
      which: async () => '/opt/bin/claude',
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      spawn: (() => { throw new Error('unused') }) as any,
    }
    const rk1 = await caps.resolveBinKey({ binPath: '/opt/bin/claude/', remote: fakeRemote, prefixArgs: ['run.mjs'] })
    const rk2 = await caps.resolveBinKey({ command: '/opt/bin/claude', remote: fakeRemote, prefixArgs: ['run.mjs'] })
    const rk3 = await caps.resolveBinKey({ binPath: '/opt/bin/claude', remote: fakeRemote, prefixArgs: ['other.mjs'] })
    assert.equal(rk1, rk2, 'remote binKey must match across binPath/command with trailing slash normalization')
    assert.notEqual(rk1, rk3, 'remote binKey must distinguish different prefixArgs')

    // 6. snapshot() & diagnostics() expose structured non-secret summaries
    caps.observeExit("error: unknown option '--effort'", { binKey: rk1, hostKey: 'ssh-norm' })
    const snap = caps.snapshot()
    assert.ok(snap.binaries.some((b) => b.key === rk1 && b.refusedFlags.includes('--effort')))
    const diags = caps.diagnostics(rk1, 'ssh-norm')
    assert.ok(diags.some((d) => d.code === 'claude_flags_refused'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Refactor P1-3] Failed re-probe clears stale version, SDK -> stream-json fallback updates transport + E_CLAUDE_SDK_FALLBACK + diagnostics, commands_changed clears stale initSkills, and withheldCommands filters commands', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('rf-p13-obs-')
  const toggleFlag = join(dir, 'fail-version.flag')
  const bin = join(dir, 'obs-claude')
  writeExecScript(
    bin,
    `#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  if (existsSync(${JSON.stringify(toggleFlag)})) {
    process.stderr.write('broken binary\\n')
    process.exit(1)
  }
  console.log('2.1.340 (Claude Code)')
  process.exit(0)
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'obs-1', model: 'sonnet', skills: ['stale-skill', 'kept-skill'], slash_commands: ['stale-skill', 'kept-skill'] })
    out({ type: 'system', subtype: 'commands_changed', commands: [{ name: 'kept-skill', description: 'Still here' }, { name: 'fresh-cmd', description: 'New' }] })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'obs-ok' }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
  )

  const failingQuery = (() => {
    throw new Error("Claude CLI exited: unknown option '--sdk-only-flag'")
  }) as any

  const adapter = createClaudeAdapter(
    { command: bin },
    {
      transport: 'sdk',
      queryImpl: failingQuery,
      profile: {
        id: 'claude',
        installHint: 'brew upgrade claude-code',
        withheldCommands: ['doctor', '/security-review'],
      },
    },
  )
  let capChanges = 0
  const offCap = adapter.onCapabilitiesChanged!(() => { capChanges++ })

  try {
    // 1. Initial detect succeeds on supported version: upgradeHint is suppressed for healthy supported CLIs!
    const det1 = await adapter.detect()
    assert.equal(det1.version, '2.1.340')
    assert.equal(det1.compatStatus, 'supported')
    assert.equal(det1.probeStatus, 'ok')
    assert.equal(det1.upgradeHint, undefined, 'supported CLI must NOT emit upgradeHint')
    assert.equal(adapter.version?.(), '2.1.340')
    assert.equal(adapter.compatibility?.()?.probeStatus, 'ok')
    assert.equal(adapter.capabilities().transport, 'sdk')

    // 2. Failed re-probe MUST clear stale lastObservedVersion (no stale version paired with compatStatus:'unknown'!)
    writeFileSync(toggleFlag, '1', 'utf8')
    await adapter.refreshVersion!()
    assert.equal(adapter.version?.(), undefined, 'failed re-probe must clear stale lastObservedVersion')
    assert.equal(adapter.compatibility?.()?.status, 'unknown')
    assert.equal(adapter.compatibility?.()?.probeStatus, 'refused')

    const detFailed = await adapter.detect()
    assert.equal(detFailed.version, undefined)
    assert.equal(detFailed.compatStatus, 'unknown')
    assert.equal(detFailed.probeStatus, 'refused')
    rmSync(toggleFlag)

    // 3. SDK -> stream-json fallback updates capabilities().transport -> 'cli', emits E_CLAUDE_SDK_FALLBACK notice, populates adapter.diagnostics(), and notifies listeners!
    const capChangesBefore = capChanges
    const s = await adapter.open({ sessionId: 'ses-obs-fb', cwd: dir, mode: 'write' })
    assert.equal(adapter.capabilities().transport, 'cli', 'capabilities().transport must dynamically switch to cli after SDK fallback')
    assert.ok(capChanges > capChangesBefore, 'onCapabilitiesChanged must fire on SDK -> cli fallback')
    const diags = adapter.diagnostics!()
    assert.ok(diags.some((d) => d.code === 'sdk_fallback' && d.level === 'warn'), 'adapter.diagnostics() must record sdk_fallback warning')

    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    const fbNotice = evs.find((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_SDK_FALLBACK') as Extract<SessionEventDraft, { kind: 'notice' }> | undefined
    assert.ok(fbNotice, 'opened fallback session must emit E_CLAUDE_SDK_FALLBACK notice')
    assert.equal(fbNotice.tone, 'warn')
    assert.ok(typeof (fbNotice.details as Record<string, unknown> | undefined)?.['reason'] === 'string')

    // 4. commands_changed clears stale initSkills ('stale-skill') AND profile.withheldCommands filters 'doctor' & 'security-review'!
    await s.prompt('11111111-1111-4111-8111-111111111450', 'run cmds')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'obs turn ended')
    const cmdUpdates = evs.filter((e): e is Extract<SessionEventDraft, { kind: 'commands_updated' }> => e.kind === 'commands_updated')
    assert.ok(cmdUpdates.length >= 2)
    const latestCmds = cmdUpdates.at(-1)!.commands
    assert.equal(latestCmds.some((c) => c.name === 'stale-skill'), false, 'commands_changed must drop removed initSkills so they do not reappear')
    assert.equal(latestCmds.some((c) => c.name === 'kept-skill' && c.source === 'skill'), true, 'still-present skill retains skill source')
    assert.equal(latestCmds.some((c) => c.name === 'fresh-cmd'), true)
    assert.equal(latestCmds.some((c) => c.name === 'doctor'), false, 'profile.withheldCommands must filter doctor')
    assert.equal(latestCmds.some((c) => c.name === 'security-review'), false, 'profile.withheldCommands must filter /security-review')

    for (const e of evs) assert.equal(SessionEventDraftSchema.safeParse(e).success, true, `schema valid: ${e.kind}`)
  } finally {
    offCap()
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Refactor P1-4] SDK setModel/setPermissionMode transient guard + corrective rollback mode_changed + refreshSdkCommands mode_changed & env forwarding', async () => {
  const dir = makeTmp('rf-p14-sdk-ctrl-')
  const sharedSkillsDir = join(dir, 'shared-skills')
  mkdirSync(join(sharedSkillsDir, 'env-skill'), { recursive: true })
  writeFileSync(join(sharedSkillsDir, 'env-skill', 'SKILL.md'), '---\ndescription: Discovered via AA_SKILLS_DIR env\n---\nBody\n', 'utf8')

  let permModeCall = 0
  const fakeQuery = (({ prompt }: any): ClaudeSdkQuery => {
    void (async () => { for await (const _m of prompt) { /* drain */ } })()
    let closed = false
    let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
    const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
    return {
      async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
      async return() { end(); return { value: undefined, done: true } },
      async throw(e: unknown) { end(); throw e },
      [Symbol.asyncIterator]() { return this },
      initializationResult: async () => ({ commands: [], current_permission_mode: 'plan' }),
      supportedCommands: async () => [],
      setModel: async () => { throw Object.assign(new Error('Claude set_model control request timed out'), { code: 'timeout' }) },
      setPermissionMode: async () => {
        permModeCall++
        if (permModeCall === 1) throw Object.assign(new Error('Claude set_permission_mode timed out'), { code: 'timeout' })
        throw new Error('permission mode rejected by policy')
      },
      interrupt: async () => undefined,
      close: () => end(),
    } as unknown as ClaudeSdkQuery
  }) as any

  const adapter = createClaudeAdapter(
    { command: 'claude', env: { AA_SKILLS_DIR: sharedSkillsDir } },
    { transport: 'sdk', queryImpl: fakeQuery },
  )
  try {
    const s = await adapter.open({ sessionId: 'ses-sdk-ctrl', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    // 1. refreshSdkCommands observes current_permission_mode:'plan' -> emits mode_changed AND forwards env.AA_SKILLS_DIR!
    await waitFor(() => evs.some((e) => e.kind === 'mode_changed' && e.modeId === 'plan'), 2_000, 'refreshSdkCommands mode_changed')
    const cmds = await s.listCommands!()
    assert.ok(cmds.commands.some((c) => c.name === 'env-skill' && c.source === 'skill'), 'discoverClaudeFilesystemCommands in SDK must honor env.AA_SKILLS_DIR')

    // 2. Transient timeout on setModel and setPermissionMode must NOT emit "Claude Code refused..." notices!
    const beforeTransient = evs.length
    const mRes = (await adapter.configure!({ sessionId: 'ses-sdk-ctrl', model: 'opus' })) as { hotSwitched?: boolean }
    assert.equal(mRes.hotSwitched, false)
    const pTimeoutRes = (await adapter.configure!({ sessionId: 'ses-sdk-ctrl', modeId: 'acceptEdits' })) as { hotSwitched?: boolean }
    assert.equal(pTimeoutRes.hotSwitched, false)
    const afterTransient = evs.slice(beforeTransient)
    assert.equal(afterTransient.some((e) => e.kind === 'notice'), false, 'transient timeout must NOT emit misleading refused notice')

    // 3. Non-transient permission refusal emits E_CLAUDE_MODE_REJECTED AND corrective rollback mode_changed!
    const beforeRefusal = evs.length
    const pRefuseRes = (await adapter.configure!({ sessionId: 'ses-sdk-ctrl', modeId: 'acceptEdits' })) as { hotSwitched?: boolean }
    assert.equal(pRefuseRes.hotSwitched, false)
    const afterRefusal = evs.slice(beforeRefusal)
    assert.ok(afterRefusal.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_MODE_REJECTED'))
    assert.ok(afterRefusal.some((e) => e.kind === 'mode_changed' && e.modeId === 'plan' && e.planMode === true), 'SDK must emit corrective rollback mode_changed on non-transient refusal')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 1 Review Regression Tests (P0 / P1 / P2 Fixes) ─────────────────────────────────────────────────────────

test('[R1 P1-2] session_state_changed:idle timer races fixed in CLI & SDK (Turn 2 safety, cancel() immediate abort, late error notice, dead SDK no context RPC)', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r1-p12-idle-races-')
  try {
    // 1. CLI: (a) Turn 1 settles via idle -> Turn 2 starts -> delayed Turn 1 result does NOT prematurely end Turn 2!
    //         (b) cancel() during 200ms idle window immediately settles as aborted!
    //         (c) Late result { is_error: true } arriving while idle emits E_CLAUDE_LATE_TURN_ERROR notice + diagnostic!
    const cliBin = join(dir, 'idle-races-cli')
    writeExecScript(
      cliBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { console.log('2.1.140 (Claude Code)'); process.exit(0) }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type !== 'user') return
  const text = (m.message?.content ?? []).map((b) => b.text ?? '').join('')
  if (text === 'TURN1_IDLE_ONLY') {
    out({ type: 'system', subtype: 'init', session_id: 'r1-idle-1', model: 'sonnet', claude_code_version: '2.1.140' })
    out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'turn-1-text' }] } })
    out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    return
  }
  if (text === 'TURN2_WITH_DELAYED_T1_RESULT') {
    // First emit delayed Turn 1 result BEFORE Turn 2 emits any activity!
    out({ type: 'result', subtype: 'success', is_error: false, result: 'delayed-turn-1-result' })
    // Then after 40ms emit Turn 2's real output and Turn 2's result!
    setTimeout(() => {
      out({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'turn-2-real-reply' }] } })
      out({ type: 'result', subtype: 'success', is_error: false, result: 'turn-2-done' })
    }, 40)
    return
  }
  if (text === 'TURN3_IDLE_FOR_CANCEL') {
    out({ type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: 'about-to-cancel' }] } })
    out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    // Never sends result or interrupt response — cancel() must settle immediately!
    return
  }
  if (text === 'TURN4_LATE_ERROR') {
    out({ type: 'assistant', message: { id: 'm4', content: [{ type: 'text', text: 'partial' }] } })
    out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    setTimeout(() => {
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Delayed upstream 500 failure' })
    }, 280)
  }
})
`,
    )
    const cliAdapter = createClaudeAdapter({ command: cliBin }, { transport: 'stream-json' })
    try {
      const s = await cliAdapter.open({ sessionId: 'ses-r1-cli-idle', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      // (a) Turn 1 settles via 200ms idle timer -> Turn 2 starts -> delayed Turn 1 result does NOT end Turn 2!
      await s.prompt('11111111-1111-4111-8111-111111112001', 'TURN1_IDLE_ONLY')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 1, 2_000, 'Turn 1 settled via idle')
      assert.equal(s.state(), 'idle')

      await s.prompt('11111111-1111-4111-8111-111111112002', 'TURN2_WITH_DELAYED_T1_RESULT')
      await waitFor(() => evs.some((e) => e.kind === 'text_delta' && e.text === 'turn-2-real-reply'), 2_000, 'Turn 2 real reply arrived')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 2, 2_000, 'Turn 2 settled on its own result')
      const turn2TextIdx = evs.findIndex((e) => e.kind === 'text_delta' && e.text === 'turn-2-real-reply')
      const secondTurnEndIdx = evs.map((e, i) => (e.kind === 'turn_ended' ? i : -1)).filter((i) => i >= 0)[1]!
      assert.ok(secondTurnEndIdx > turn2TextIdx, 'delayed Turn 1 result must NOT prematurely terminate Turn 2 before Turn 2 output')

      // (b) cancel() during the 200ms idle window immediately settles as aborted!
      await s.prompt('11111111-1111-4111-8111-111111112003', 'TURN3_IDLE_FOR_CANCEL')
      await waitFor(() => evs.some((e) => e.kind === 'text_delta' && e.text === 'about-to-cancel'), 2_000, 'Turn 3 text arrived')
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(s.state(), 'running', 'still inside 200ms deferred idle window')
      const cancelT0 = Date.now()
      await s.cancel()
      assert.ok(Date.now() - cancelT0 < 150, 'cancel() during 200ms idle window must settle immediately')
      assert.equal(s.state(), 'idle')
      const endsAfterCancel = evs.filter((e): e is Extract<SessionEventDraft, { kind: 'turn_ended' }> => e.kind === 'turn_ended')
      assert.equal(endsAfterCancel.length, 3)
      assert.equal(endsAfterCancel[2]!.outcome.kind, 'aborted', 'cancel() during idle window must emit aborted outcome')

      // (c) Late result { is_error: true } while !running emits E_CLAUDE_LATE_TURN_ERROR notice + diagnostic!
      await s.prompt('11111111-1111-4111-8111-111111112004', 'TURN4_LATE_ERROR')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 4, 2_000, 'Turn 4 settled via idle')
      await waitFor(() => evs.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_LATE_TURN_ERROR'), 2_000, 'late error notice emitted')
      const lateNotice = evs.find((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_LATE_TURN_ERROR') as Extract<SessionEventDraft, { kind: 'notice' }>
      assert.equal(lateNotice.tone, 'error')
      assert.match(lateNotice.text ?? '', /Delayed upstream 500 failure/)
      assert.ok(cliAdapter.diagnostics!().some((d) => d.code === 'claude_late_turn_error' && d.level === 'error'))
    } finally {
      await cliAdapter.dispose()
    }

    // 2. SDK: same 4 races including finishDead() NOT invoking getContextUsage() on dead queryHandle!
    let pushSdk!: (msg: Record<string, unknown>) => void
    let endSdkStream!: () => void
    let sdkContextCalls = 0
    let interruptCalled = 0
    const makeRaceQuery = () => (({ prompt }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      const queue: Record<string, unknown>[] = []
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      let closed = false
      pushSdk = (m) => {
        if (closed) return
        if (waiter) { const w = waiter; waiter = undefined; w({ value: m as unknown as SDKMessage, done: false }) }
        else queue.push(m)
      }
      endSdkStream = () => {
        closed = true
        if (waiter) { const w = waiter; waiter = undefined; w({ value: undefined as unknown as SDKMessage, done: true }) }
      }
      return {
        async next() {
          if (queue.length > 0) return { value: queue.shift() as unknown as SDKMessage, done: false }
          return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r })
        },
        async return() { endSdkStream(); return { value: undefined, done: true } },
        async throw(e: unknown) { endSdkStream(); throw e },
        [Symbol.asyncIterator]() { return this },
        interrupt: async () => {
          interruptCalled++
          // Never resolves on its own — proves cancel() during idle window doesn't wedge on interrupt()!
          await new Promise<void>(() => {})
        },
        getContextUsage: async () => {
          sdkContextCalls++
          return { totalTokens: 1000, maxTokens: 200000 }
        },
        close: () => endSdkStream(),
      } as unknown as ClaudeSdkQuery
    }) as any

    const sdkAdapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: makeRaceQuery() })
    try {
      const s = await sdkAdapter.open({ sessionId: 'ses-r1-sdk-idle', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      // (a) Delayed Turn 1 result during Turn 2 does NOT end Turn 2
      await s.prompt('11111111-1111-4111-8111-111111112011', 't1')
      pushSdk({ type: 'assistant', message: { id: 'sm1', content: [{ type: 'text', text: 'sdk-t1' }] } })
      pushSdk({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 1, 2_000, 'SDK Turn 1 settled via idle')

      await s.prompt('11111111-1111-4111-8111-111111112012', 't2')
      // Delayed Turn 1 result arrives before Turn 2 emits any activity -> must be ignored!
      pushSdk({ type: 'result', subtype: 'success', is_error: false, result: 'late-t1' })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(s.state(), 'running', 'SDK Turn 2 must remain running when delayed Turn 1 result arrives')
      assert.equal(evs.filter((e) => e.kind === 'turn_ended').length, 1)

      pushSdk({ type: 'assistant', message: { id: 'sm2', content: [{ type: 'text', text: 'sdk-t2-real' }] } })
      pushSdk({ type: 'result', subtype: 'success', is_error: false, result: 't2-ok' })
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 2, 2_000, 'SDK Turn 2 completed')

      // (b) cancel() during 200ms idle window immediately settles as aborted without calling hung interrupt()
      await s.prompt('11111111-1111-4111-8111-111111112013', 't3-cancel')
      pushSdk({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      await new Promise((r) => setTimeout(r, 25))
      const t0 = Date.now()
      await s.cancel()
      assert.ok(Date.now() - t0 < 200, 'SDK cancel() during idle window must NOT wait on hung interrupt()')
      assert.equal(interruptCalled, 0)
      assert.equal(s.state(), 'idle')
      const sdkEnds = evs.filter((e): e is Extract<SessionEventDraft, { kind: 'turn_ended' }> => e.kind === 'turn_ended')
      assert.equal(sdkEnds[2]!.outcome.kind, 'aborted')

      // (c) Late is_error:true while idle emits E_CLAUDE_LATE_TURN_ERROR notice + diagnostic
      await s.prompt('11111111-1111-4111-8111-111111112014', 't4-late-err')
      pushSdk({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length === 4, 2_000, 'SDK Turn 4 settled via idle')
      pushSdk({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Late SDK error' })
      await waitFor(() => evs.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_LATE_TURN_ERROR'), 2_000, 'SDK late error notice')
      assert.ok(sdkAdapter.diagnostics!().some((d) => d.code === 'claude_late_turn_error' && d.level === 'error'))

      // (d) finishDead() during 200ms idle window sets dead=true BEFORE settling so getContextUsage() is NEVER called on dead handle!
      await s.prompt('11111111-1111-4111-8111-111111112015', 't5-die-in-idle')
      pushSdk({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      await new Promise((r) => setTimeout(r, 25))
      const ctxCallsBeforeDeath = sdkContextCalls
      endSdkStream()
      await waitFor(() => evs.some((e) => e.kind === 'exited'), 2_000, 'SDK finishDead exited')
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(sdkContextCalls, ctxCallsBeforeDeath, 'finishDead() must NEVER invoke refreshContextUsage()/getContextUsage() on a dead queryHandle')
    } finally {
      await sdkAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R1 P1-7] Isolated Bot systemContract fails closed with E_CLI_VERSION_UNSUPPORTED when --append-system-prompt is refused', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r1-p17-bot-contract-')
  try {
    const argvLog = join(dir, 'argv.jsonl')
    const bin = join(dir, 'refuse-append-sys-claude')
    writeExecScript(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.0.50 (Claude Code)'); process.exit(0) }
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n')
if (args.includes('--append-system-prompt')) {
  process.stderr.write("error: unknown option '--append-system-prompt'\\n")
  process.exit(1)
}
process.exit(0)
`,
    )
    const botHome = join(dir, 'bot-h')
    const botWork = join(dir, 'bot-w')
    mkdirSync(botHome, { recursive: true })
    mkdirSync(botWork, { recursive: true })
    const rt = materializeBotExecutorSandbox({
      dataDir: join(dir, 'bot-rt'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot-contract-strict',
        botKind: 'project',
        executorEngine: 'claude',
        botToken: 'tok_strict',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot-contract-strict/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true as const,
        strictMcp: true as const,
        permissionMode: 'write',
        systemContract: 'STRICT GOVERNANCE CONTRACT: never leak host secrets.',
      },
      parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: botHome },
    })

    const caps = new ClaudeCliCapabilities({ managedMcpFile: join(dir, 'no-managed.json') })
    const adapter = createClaudeAdapter(
      { command: bin },
      { transport: 'stream-json', capabilities: caps },
    )
    try {
      // 1. Reactive refusal on first launch: MUST NOT retry without --append-system-prompt! Must fail closed with exited + E_CLI_VERSION_UNSUPPORTED notice.
      const s1 = await adapter.open({ sessionId: 'ses-bot-contract-1', cwd: botWork, botRuntime: rt })
      const evs1: SessionEventDraft[] = []
      s1.onEvent((e) => evs1.push(e))
      await waitFor(() => evs1.some((e) => e.kind === 'exited'), 4_000, 'bot failed closed on refused --append-system-prompt')
      const runs = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(runs.length, 1, 'MUST NOT retry and boot governed Bot without --append-system-prompt')
      assert.ok(evs1.some((e) => e.kind === 'notice' && e.code === 'E_CLI_VERSION_UNSUPPORTED' && e.tone === 'error'))

      // 2. Subsequent open() (now proactively knowing --append-system-prompt is refused) MUST throw ProtocolError('E_CLI_VERSION_UNSUPPORTED') before spawning!
      await assert.rejects(
        () => adapter.open({ sessionId: 'ses-bot-contract-2', cwd: botWork, botRuntime: rt }),
        (err: unknown) => (err as { code?: string })?.code === 'E_CLI_VERSION_UNSUPPORTED' && /--append-system-prompt/.test(String((err as Error)?.message)),
      )
      const runsAfter = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      assert.equal(runsAfter.length, 1, 'proactive fail-closed must reject BEFORE spawning')
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R1 P0-3] profile.fallbackArgs triggers on ClaudeSession startup retry and records claude_profile_fallback_args diagnostic', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r1-p03-fallback-args-')
  const argvLog = join(dir, 'argv.jsonl')
  const bin = join(dir, 'fallback-args-claude')
  writeExecScript(
    bin,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.140 (Claude Code)'); process.exit(0) }
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n')
if (args.includes('--new-primary-flag')) {
  process.stderr.write("error: unknown option '--new-primary-flag'\\n")
  process.exit(1)
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'fb-args-ok', model: 'sonnet' })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'fallback-args-worked:' + String(args.includes('--legacy-fallback-flag')) }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
  )

  const adapter = createClaudeAdapter(
    { command: bin },
    {
      transport: 'stream-json',
      profile: {
        id: 'claude',
        args: ['--new-primary-flag'],
        fallbackArgs: ['--legacy-fallback-flag'],
      },
    },
  )
  try {
    const s = await adapter.open({ sessionId: 'ses-r1-fbargs', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('11111111-1111-4111-8111-111111112020', 'hello fallback')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'fallbackArgs turn ended')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'fallback-args-worked:true'))
    const runs = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
    assert.equal(runs.length, 2, 'attempt 1 primary args + attempt 2 fallbackArgs')
    assert.equal(runs[0]!.includes('--new-primary-flag'), true)
    assert.equal(runs[1]!.includes('--new-primary-flag'), false)
    assert.equal(runs[1]!.includes('--legacy-fallback-flag'), true)
    const diags = adapter.diagnostics!()
    const fbDiag = diags.find((d) => d.code === 'claude_profile_fallback_args')
    assert.ok(fbDiag && fbDiag.level === 'warn', 'must record warn diagnostic claude_profile_fallback_args')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R1 P1-2 (1B)] DISABLE_AUTOUPDATER=1 injected unless user overrides (CLI & SDK) AND shared permission ladder latches bypassDisabled & resets transient autoUnsettled on model change/TTL', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r1-p12-orca-parity-')
  try {
    // 1. CLI spawn env: DISABLE_AUTOUPDATER='1' by default, user spec.env override respected!
    const envDumpDefault = join(dir, 'env-default.json')
    const envDumpOverride = join(dir, 'env-override.json')
    const makeEnvBin = (dumpPath: string, name: string): string => {
      const p = join(dir, name)
      writeExecScript(
        p,
        `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { console.log('2.1.140 (Claude Code)'); process.exit(0) }
writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify({ DISABLE_AUTOUPDATER: process.env.DISABLE_AUTOUPDATER ?? null }))
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'env-ses', model: 'sonnet' })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
  }
})
`,
      )
      return p
    }
    const binDef = makeEnvBin(envDumpDefault, 'claude-autoupd-def')
    const binOvr = makeEnvBin(envDumpOverride, 'claude-autoupd-ovr')

    const aDef = createClaudeAdapter({ command: binDef }, { transport: 'stream-json' })
    const aOvr = createClaudeAdapter({ command: binOvr, env: { DISABLE_AUTOUPDATER: '0' } }, { transport: 'stream-json' })
    try {
      const s1 = await aDef.open({ sessionId: 'ses-au-def', cwd: dir, mode: 'write' })
      const evs1: SessionEventDraft[] = []
      s1.onEvent((e) => evs1.push(e))
      await s1.prompt('11111111-1111-4111-8111-111111112030', 'hi')
      await waitFor(() => evs1.some((e) => e.kind === 'turn_ended'), 4_000, 'default auto-updater turn')
      assert.equal(JSON.parse(readFileSync(envDumpDefault, 'utf8')).DISABLE_AUTOUPDATER, '1')

      const s2 = await aOvr.open({ sessionId: 'ses-au-ovr', cwd: dir, mode: 'write' })
      const evs2: SessionEventDraft[] = []
      s2.onEvent((e) => evs2.push(e))
      await s2.prompt('11111111-1111-4111-8111-111111112031', 'hi')
      await waitFor(() => evs2.some((e) => e.kind === 'turn_ended'), 4_000, 'override auto-updater turn')
      assert.equal(JSON.parse(readFileSync(envDumpOverride, 'utf8')).DISABLE_AUTOUPDATER, '0', 'explicit spec.env.DISABLE_AUTOUPDATER must not be overwritten')
    } finally {
      await aDef.dispose()
      await aOvr.dispose()
    }

    // 2. SDK spawn env: DISABLE_AUTOUPDATER='1' by default, profile.env override respected!
    const capturedSdkEnvs: Array<Record<string, string>> = []
    const envCaptureQuery = (({ prompt, options }: any): ClaudeSdkQuery => {
      capturedSdkEnvs.push({ ...(options.env ?? {}) })
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      let closed = false
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        interrupt: async () => undefined,
        close: () => end(),
      } as unknown as ClaudeSdkQuery
    }) as any

    const sdkDef = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: envCaptureQuery })
    const sdkOvr = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: envCaptureQuery, profile: { id: 'claude', env: { DISABLE_AUTOUPDATER: '0' } } })
    try {
      await sdkDef.open({ sessionId: 'ses-sdk-au-def', cwd: dir, mode: 'write' })
      await sdkOvr.open({ sessionId: 'ses-sdk-au-ovr', cwd: dir, mode: 'write' })
      assert.equal(capturedSdkEnvs[0]?.['DISABLE_AUTOUPDATER'], '1', 'SDK must inject DISABLE_AUTOUPDATER=1 by default')
      assert.equal(capturedSdkEnvs[1]?.['DISABLE_AUTOUPDATER'], '0', 'SDK must respect explicit profile.env.DISABLE_AUTOUPDATER')
    } finally {
      await sdkDef.dispose()
      await sdkOvr.dispose()
    }

    // 3. Shared Orca Permission Mode Ladder: bypassDisabled latch + transient autoUnsettled reset on model change & TTL!
    let fakeNow = 10_000
    const state = createClaudePermissionLadderState()
    const sentModes: string[] = []
    let autoAccepted = false

    const sendMode = async (mode: string) => {
      sentModes.push(mode)
      if (mode === 'bypassPermissions') {
        return { ok: false as const, error: 'bypassPermissions disabled by settings', errorCode: 'bypass_disabled' }
      }
      if (mode === 'auto' && !autoAccepted) {
        return { ok: false as const, error: 'cannot set permission mode to auto for this model', errorCode: 'auto_mode_model' }
      }
      return { ok: true as const }
    }

    // Call 1: bypassPermissions refused -> latches bypassDisabled; auto refused with auto_mode_model -> transient autoUnsettled -> falls back to default!
    const r1 = await applyClaudePermissionModeWithLadder({
      target: 'bypassPermissions',
      state,
      now: () => fakeNow,
      autoUnsettledTtlMs: 30_000,
      sendMode,
    })
    assert.equal(r1.ok, true)
    if (r1.ok) assert.equal(r1.mode, 'default')
    assert.equal(state.bypassDisabled, true)
    assert.equal(state.autoDisabled, false, 'auto_mode_model is transient, must NOT permanently set autoDisabled')
    assert.deepEqual(sentModes, ['bypassPermissions', 'auto', 'default'])

    // Call 2 (within TTL, no model change): skips BOTH bypassPermissions AND auto -> straight to default!
    sentModes.length = 0
    const r2 = await applyClaudePermissionModeWithLadder({
      target: 'bypassPermissions',
      state,
      now: () => fakeNow,
      autoUnsettledTtlMs: 30_000,
      sendMode,
    })
    assert.equal(r2.ok, true)
    if (r2.ok) assert.equal(r2.mode, 'default')
    assert.deepEqual(sentModes, ['default'], 'latched bypassDisabled + active autoUnsettled must skip both RPCs')

    // Model changes -> resets autoUnsettled (but keeps bypassDisabled latched!) -> tries auto and succeeds!
    sentModes.length = 0
    autoAccepted = true
    resetClaudePermissionLadderOnModelChange(state)
    const r3 = await applyClaudePermissionModeWithLadder({
      target: 'bypassPermissions',
      state,
      now: () => fakeNow,
      autoUnsettledTtlMs: 30_000,
      sendMode,
    })
    assert.equal(r3.ok, true)
    if (r3.ok) assert.equal(r3.mode, 'auto')
    assert.deepEqual(sentModes, ['auto'], 'model change resets autoUnsettled while bypassDisabled remains latched')

    // Also verify TTL expiration resets autoUnsettled without model change!
    autoAccepted = false
    await applyClaudePermissionModeWithLadder({
      target: 'bypassPermissions',
      state,
      now: () => fakeNow,
      autoUnsettledTtlMs: 30_000,
      sendMode,
    })
    sentModes.length = 0
    autoAccepted = true
    fakeNow += 30_001
    const r4 = await applyClaudePermissionModeWithLadder({
      target: 'bypassPermissions',
      state,
      now: () => fakeNow,
      autoUnsettledTtlMs: 30_000,
      sendMode,
    })
    assert.equal(r4.ok, true)
    if (r4.ok) assert.equal(r4.mode, 'auto')
    assert.deepEqual(sentModes, ['auto'], 'TTL expiration resets transient autoUnsettled')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R1 P2-1 & P2-2 & P1-1/3] claude-stream empty placeholder & array error detection, Windows multi-casing API key strip, E_CLI_VERSION_UNSUPPORTED notice details, and probe-failure diagnostics', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r1-p2-stream-details-')
  try {
    // 1. claude-stream.ts: empty streaming *_tool_result placeholder (content: []) does NOT prematurely finalize;
    //    real assistant snapshot emits tool_call_ended AND detects array-wrapped web_search_tool_result_error & return_code!
    const proj = new ClaudeStreamProjection()
    proj.project({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'server_tool_use', id: 'ws_placeholder', name: 'web_search', input: { query: 'test' } },
      },
    }, [])
    const emptyStart = proj.project({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'web_search_tool_result', tool_use_id: 'ws_placeholder', content: [] },
      },
    }, [])
    assert.equal(emptyStart.length, 0, 'empty streaming *_tool_result placeholder (content: []) must NOT prematurely emit tool_call_ended')

    const realAssistant = proj.project({
      type: 'assistant',
      message: {
        id: 'm_arr_err',
        content: [
          {
            type: 'web_search_tool_result',
            tool_use_id: 'ws_placeholder',
            content: [{ type: 'web_search_tool_result_error', error_code: 'too_many_requests' }],
          },
          {
            type: 'server_tool_use',
            id: 'ce_arr_err',
            name: 'code_execution',
            input: { code: 'exit 1' },
          },
          {
            type: 'code_execution_tool_result',
            tool_use_id: 'ce_arr_err',
            content: [{ type: 'code_execution_result', return_code: 2, stderr: 'boom' }],
          },
        ],
      },
    }, [])
    const wsEnd = realAssistant.find((b) => b.kind === 'tool_call_ended' && b.callId === 'ws_placeholder')
    assert.ok(wsEnd, 'real assistant snapshot must emit tool_call_ended after ignored empty placeholder')
    assert.equal(wsEnd.result, 'failed', 'array-wrapped web_search_tool_result_error must map to failed')
    const ceEnd = realAssistant.find((b) => b.kind === 'tool_call_ended' && b.callId === 'ce_arr_err')
    assert.ok(ceEnd)
    assert.equal(ceEnd.result, 'failed', 'array-wrapped non-zero return_code must map to failed')

    // 2. Windows multi-casing stripRejectedClaudeApiKey: scans all keyNames instead of returning early on keyNames[0] === ''!
    const winHome = join(dir, 'win-home')
    mkdirSync(winHome, { recursive: true })
    const winRejectedKey = 'sk-ant-api03-WINMULTICASE00000000000000000000001'
    writeFileSync(
      join(winHome, '.claude.json'),
      JSON.stringify({ customApiKeyResponses: { rejected: [winRejectedKey.slice(-20)], approved: [] } }),
      'utf8',
    )
    const strippedWin = stripRejectedClaudeApiKey(
      { Anthropic_Api_Key: '', ANTHROPIC_API_KEY: winRejectedKey, USERPROFILE: winHome },
      { homeDir: winHome, platform: 'win32' },
    )
    assert.equal('Anthropic_Api_Key' in strippedWin, false)
    assert.equal('ANTHROPIC_API_KEY' in strippedWin, false, 'Windows multi-casing rejected key must be stripped even when earlier casing key is empty')

    // 3. E_CLI_VERSION_UNSUPPORTED notice in claude.ts includes details.{minimumVersion, installedVersion, upgradeHint}!
    const oldModelBin = join(dir, 'claude-model-too-old')
    writeExecScript(
      oldModelBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.0.10 (Claude Code)'); process.exit(0) }
process.stderr.write('API Error: 400 Claude Code 2.0.10 does not support this model; version 2.1.50 or newer is required\\n')
process.exit(1)
`,
    )
    const adapter = createClaudeAdapter(
      { command: oldModelBin },
      {
        transport: 'stream-json',
        profile: { id: 'claude', installHint: 'npm install -g @anthropic-ai/claude-code@latest' },
      },
    )
    try {
      await adapter.detect()
      const s = await adapter.open({ sessionId: 'ses-r1-too-old-details', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await waitFor(() => evs.some((e) => e.kind === 'notice' && e.code === 'E_CLI_VERSION_UNSUPPORTED'), 4_000, 'E_CLI_VERSION_UNSUPPORTED notice')
      const notice = evs.find((e) => e.kind === 'notice' && e.code === 'E_CLI_VERSION_UNSUPPORTED') as Extract<SessionEventDraft, { kind: 'notice' }>
      assert.deepEqual(notice.details, {
        minimumVersion: '2.1.50',
        installedVersion: '2.0.10',
        upgradeHint: 'npm install -g @anthropic-ai/claude-code@latest',
      })
      assert.equal(SessionEventDraftSchema.safeParse(notice).success, true)
    } finally {
      await adapter.dispose()
    }

    // 4. ClaudeCliCapabilities probe failure records claude_version_probe_failed diagnostic (no silent catch!)
    const caps = new ClaudeCliCapabilities()
    const failingRemote: RemoteSpawnTransport = {
      id: 'ssh-probe-fail',
      label: 'fail@ssh',
      async which() { return '/usr/bin/claude' },
      async exec() { return { code: 124, stdout: '', stderr: 'timed out' } },
      spawn: (() => { throw new Error('unused') }) as any,
    }
    const probeRes = await caps.probeVersionForTarget({ binPath: '/usr/bin/claude', remote: failingRemote }, 2_000)
    assert.equal(probeRes.version, undefined)
    const capDiags = caps.diagnostics(probeRes.binKey, 'ssh-probe-fail')
    const failDiag = capDiags.find((d) => d.code === 'claude_version_probe_failed')
    assert.ok(failDiag && failDiag.level === 'warn', 'probe failure must record claude_version_probe_failed diagnostic')
    assert.equal((failDiag.detail as Record<string, unknown> | undefined)?.['status'], 'timeout')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2-2A P1-2] Turn-2 immediate error result & empty result after Turn-1 idle-settlement never hang or swallow errors (CLI & SDK)', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-2a-p12-turn2-')
  try {
    // Run CLI and SDK suites in parallel so the single >2s idle-window expiry check only costs ~2.1s total.
    const cliBin = join(dir, 'turn2-idle-cli')
    writeExecScript(
      cliBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { console.log('2.1.140 (Claude Code)'); process.exit(0) }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
    return
  }
  if (m.type !== 'user') return
  const text = (m.message?.content ?? []).map((b) => b.text ?? '').join('')
  if (text === 'T1_IDLE') {
    out({ type: 'system', subtype: 'init', session_id: 'r2-t2-cli', model: 'sonnet', claude_code_version: '2.1.140' })
    out({ type: 'assistant', message: { id: 'cm1', content: [{ type: 'text', text: 't1-ok' }] } })
    out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    return
  }
  if (text === 'T2_ERR_SUBTYPE_ONLY') {
    out({ type: 'result', subtype: 'error_during_execution', result: 'CLI quota exceeded (subtype-only)' })
    return
  }
  if (text === 'T2_ERR_IS_ERROR') {
    out({ type: 'result', is_error: true, result: 'CLI immediate 503' })
    return
  }
  if (text === 'T2_EMPTY_RUNNING') {
    out({ type: 'system', subtype: 'session_state_changed', state: 'running' })
    out({ type: 'result', subtype: 'success', is_error: false })
    return
  }
  if (text === 'T2_EMPTY_REQUESTING') {
    out({ type: 'system', subtype: 'status', status: 'requesting' })
    out({ type: 'result', subtype: 'success', is_error: false })
    return
  }
  if (text === 'T2_EMPTY_PLAIN') {
    out({ type: 'result', subtype: 'success', is_error: false })
    return
  }
  if (text === 'T1_IDLE_LATE_SUBTYPE_ERR') {
    out({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    setTimeout(() => {
      out({ type: 'result', subtype: 'error_during_execution', result: 'CLI late subtype-only error' })
    }, 280)
  }
})
`,
    )

    const runCliChecks = async (): Promise<void> => {
      const adapter = createClaudeAdapter({ command: cliBin }, { transport: 'stream-json' })
      try {
        const s = await adapter.open({ sessionId: 'ses-r2-cli-t2', cwd: dir, mode: 'write' })
        const evs: SessionEventDraft[] = []
        s.onEvent((e) => evs.push(e))
        const turnEnds = () => evs.filter((e): e is Extract<SessionEventDraft, { kind: 'turn_ended' }> => e.kind === 'turn_ended')

        // (1) Turn 1 idle -> Turn 2 immediate error result with subtype:'error_during_execution' (no is_error!)
        await s.prompt('11111111-1111-4111-8111-111111113001', 'T1_IDLE')
        await waitFor(() => turnEnds().length === 1, 2_000, 'CLI T1 idle settled')
        await s.prompt('11111111-1111-4111-8111-111111113002', 'T2_ERR_SUBTYPE_ONLY')
        await waitFor(() => turnEnds().length === 2, 2_000, 'CLI T2 subtype-only error settled')
        assert.equal(s.state(), 'idle')
        const end1 = turnEnds()[1]!
        assert.equal(end1.outcome.kind, 'failed')
        if (end1.outcome.kind === 'failed') {
          assert.match(String(end1.outcome.reason ?? ''), /CLI quota exceeded \(subtype-only\)/)
        }

        // (2) Turn 1 idle -> Turn 2 immediate error result with is_error:true
        await s.prompt('11111111-1111-4111-8111-111111113003', 'T1_IDLE')
        await waitFor(() => turnEnds().length === 3, 2_000, 'CLI T1b idle settled')
        await s.prompt('11111111-1111-4111-8111-111111113004', 'T2_ERR_IS_ERROR')
        await waitFor(() => turnEnds().length === 4, 2_000, 'CLI T2 is_error settled')
        assert.equal(s.state(), 'idle')
        const end3 = turnEnds()[3]!
        assert.equal(end3.outcome.kind, 'failed')
        if (end3.outcome.kind === 'failed') {
          assert.match(String(end3.outcome.reason ?? ''), /CLI immediate 503/)
        }

        // (3) Turn 1 idle -> Turn 2 empty result after session_state_changed:'running'
        await s.prompt('11111111-1111-4111-8111-111111113005', 'T1_IDLE')
        await waitFor(() => turnEnds().length === 5, 2_000, 'CLI T1c idle settled')
        await s.prompt('11111111-1111-4111-8111-111111113006', 'T2_EMPTY_RUNNING')
        await waitFor(() => turnEnds().length === 6, 2_000, 'CLI T2 empty after running settled')
        assert.equal(s.state(), 'idle')
        assert.equal(turnEnds()[5]!.outcome.kind, 'completed')

        // (4) Turn 1 idle -> Turn 2 empty result after status:'requesting'
        await s.prompt('11111111-1111-4111-8111-111111113007', 'T1_IDLE')
        await waitFor(() => turnEnds().length === 7, 2_000, 'CLI T1d idle settled')
        await s.prompt('11111111-1111-4111-8111-111111113008', 'T2_EMPTY_REQUESTING')
        await waitFor(() => turnEnds().length === 8, 2_000, 'CLI T2 empty after requesting settled')
        assert.equal(s.state(), 'idle')
        assert.equal(turnEnds()[7]!.outcome.kind, 'completed')

        // (5) Turn 1 idle -> local /plan toggle resets idleSettledPendingResult -> immediate empty result settles
        await s.prompt('11111111-1111-4111-8111-111111113009', 'T1_IDLE')
        await waitFor(() => turnEnds().length === 9, 2_000, 'CLI T1e idle settled')
        await s.prompt('11111111-1111-4111-8111-111111113010', '/plan on')
        assert.equal(turnEnds().length, 10)
        await s.prompt('11111111-1111-4111-8111-111111113011', 'T2_EMPTY_PLAIN')
        await waitFor(() => turnEnds().length === 11, 2_000, 'CLI T2 empty after /plan reset settled')
        assert.equal(s.state(), 'idle')
        assert.equal(turnEnds()[10]!.outcome.kind, 'completed')

        // (6) Turn 1 idle -> >2s elapsed -> Turn 2 empty result with zero activity settles cleanly!
        await s.prompt('11111111-1111-4111-8111-111111113012', 'T1_IDLE')
        await waitFor(() => turnEnds().length === 12, 2_000, 'CLI T1f idle settled')
        await new Promise((r) => setTimeout(r, 2_060))
        await s.prompt('11111111-1111-4111-8111-111111113013', 'T2_EMPTY_PLAIN')
        await waitFor(() => turnEnds().length === 13, 2_000, 'CLI T2 empty after >2s elapsed settled')
        assert.equal(s.state(), 'idle')
        assert.equal(turnEnds()[12]!.outcome.kind, 'completed')

        // (7) Late subtype-only error result while !running emits E_CLAUDE_LATE_TURN_ERROR notice
        await s.prompt('11111111-1111-4111-8111-111111113014', 'T1_IDLE_LATE_SUBTYPE_ERR')
        await waitFor(() => turnEnds().length === 14, 2_000, 'CLI T1g idle settled')
        await waitFor(
          () => evs.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_LATE_TURN_ERROR' && (e.text ?? '').includes('CLI late subtype-only error')),
          2_000,
          'CLI late subtype-only error notice',
        )
      } finally {
        await adapter.dispose()
      }
    }

    const runSdkChecks = async (): Promise<void> => {
      let pushSdk!: (msg: Record<string, unknown>) => void
      const queryImpl = (({ prompt }: any): ClaudeSdkQuery => {
        void (async () => { for await (const _m of prompt) { /* drain */ } })()
        const queue: Record<string, unknown>[] = []
        let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
        let closed = false
        pushSdk = (m) => {
          if (closed) return
          if (waiter) { const w = waiter; waiter = undefined; w({ value: m as unknown as SDKMessage, done: false }) }
          else queue.push(m)
        }
        const end = () => {
          closed = true
          if (waiter) { const w = waiter; waiter = undefined; w({ value: undefined as unknown as SDKMessage, done: true }) }
        }
        return {
          async next() {
            if (queue.length > 0) return { value: queue.shift() as unknown as SDKMessage, done: false }
            return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r })
          },
          async return() { end(); return { value: undefined, done: true } },
          async throw(e: unknown) { end(); throw e },
          [Symbol.asyncIterator]() { return this },
          interrupt: async () => undefined,
          setPermissionMode: async () => undefined,
          close: () => end(),
        } as unknown as ClaudeSdkQuery
      }) as any

      const adapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl })
      try {
        const s = await adapter.open({ sessionId: 'ses-r2-sdk-t2', cwd: dir, mode: 'write' })
        const evs: SessionEventDraft[] = []
        s.onEvent((e) => evs.push(e))
        const turnEnds = () => evs.filter((e): e is Extract<SessionEventDraft, { kind: 'turn_ended' }> => e.kind === 'turn_ended')
        const settleIdleTurn = async (id: string, expectedEnds: number): Promise<void> => {
          await s.prompt(id, 'turn-idle')
          pushSdk({ type: 'assistant', message: { id: `m-${expectedEnds}`, content: [{ type: 'text', text: 'ok' }] } })
          pushSdk({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
          await waitFor(() => turnEnds().length === expectedEnds, 2_000, `SDK idle turn ${expectedEnds}`)
          assert.equal(s.state(), 'idle')
        }

        // (1) Turn 1 idle -> Turn 2 immediate error result with subtype:'error_during_execution' (no is_error!)
        await settleIdleTurn('11111111-1111-4111-8111-111111113101', 1)
        await s.prompt('11111111-1111-4111-8111-111111113102', 't2-subtype-err')
        pushSdk({ type: 'result', subtype: 'error_during_execution', errors: ['SDK quota exceeded (subtype-only)'] })
        await waitFor(() => turnEnds().length === 2, 2_000, 'SDK T2 subtype-only error settled')
        assert.equal(s.state(), 'idle')
        const sdkEnd1 = turnEnds()[1]!
        assert.equal(sdkEnd1.outcome.kind, 'failed')
        if (sdkEnd1.outcome.kind === 'failed') {
          assert.match(String(sdkEnd1.outcome.reason ?? ''), /SDK quota exceeded \(subtype-only\)/)
        }

        // (2) Turn 1 idle -> Turn 2 immediate error result with is_error:true
        await settleIdleTurn('11111111-1111-4111-8111-111111113103', 3)
        await s.prompt('11111111-1111-4111-8111-111111113104', 't2-is-err')
        pushSdk({ type: 'result', is_error: true, result: 'SDK immediate 503' })
        await waitFor(() => turnEnds().length === 4, 2_000, 'SDK T2 is_error settled')
        assert.equal(s.state(), 'idle')
        const sdkEnd3 = turnEnds()[3]!
        assert.equal(sdkEnd3.outcome.kind, 'failed')
        if (sdkEnd3.outcome.kind === 'failed') {
          assert.match(String(sdkEnd3.outcome.reason ?? ''), /SDK immediate 503/)
        }

        // (3) Turn 1 idle -> Turn 2 empty result after session_state_changed:'running'
        await settleIdleTurn('11111111-1111-4111-8111-111111113105', 5)
        await s.prompt('11111111-1111-4111-8111-111111113106', 't2-empty-running')
        pushSdk({ type: 'system', subtype: 'session_state_changed', state: 'running' })
        pushSdk({ type: 'result', subtype: 'success', is_error: false })
        await waitFor(() => turnEnds().length === 6, 2_000, 'SDK T2 empty after running settled')
        assert.equal(s.state(), 'idle')
        assert.equal(turnEnds()[5]!.outcome.kind, 'completed')

        // (4) Turn 1 idle -> Turn 2 empty result after status:'requesting'
        await settleIdleTurn('11111111-1111-4111-8111-111111113107', 7)
        await s.prompt('11111111-1111-4111-8111-111111113108', 't2-empty-requesting')
        pushSdk({ type: 'system', subtype: 'status', status: 'requesting' })
        pushSdk({ type: 'result', subtype: 'success', is_error: false })
        await waitFor(() => turnEnds().length === 8, 2_000, 'SDK T2 empty after requesting settled')
        assert.equal(s.state(), 'idle')
        assert.equal(turnEnds()[7]!.outcome.kind, 'completed')

        // (5) Turn 1 idle -> local /plan toggle resets idleSettledPendingResult -> immediate empty result settles
        await settleIdleTurn('11111111-1111-4111-8111-111111113109', 9)
        await s.prompt('11111111-1111-4111-8111-111111113110', '/plan on')
        assert.equal(turnEnds().length, 10)
        await s.prompt('11111111-1111-4111-8111-111111113111', 't2-after-plan')
        pushSdk({ type: 'result', subtype: 'success', is_error: false })
        await waitFor(() => turnEnds().length === 11, 2_000, 'SDK T2 empty after /plan reset settled')
        assert.equal(s.state(), 'idle')
        assert.equal(turnEnds()[10]!.outcome.kind, 'completed')

        // (6) Turn 1 idle -> >2s elapsed -> Turn 2 empty result with zero activity settles cleanly!
        await settleIdleTurn('11111111-1111-4111-8111-111111113112', 12)
        await new Promise((r) => setTimeout(r, 2_060))
        await s.prompt('11111111-1111-4111-8111-111111113113', 't2-after-2s')
        pushSdk({ type: 'result', subtype: 'success', is_error: false })
        await waitFor(() => turnEnds().length === 13, 2_000, 'SDK T2 empty after >2s elapsed settled')
        assert.equal(s.state(), 'idle')
        assert.equal(turnEnds()[12]!.outcome.kind, 'completed')

        // (7) Late subtype-only error result while !running emits E_CLAUDE_LATE_TURN_ERROR notice
        await settleIdleTurn('11111111-1111-4111-8111-111111113114', 14)
        pushSdk({ type: 'result', subtype: 'error_during_execution', errors: ['SDK late subtype-only error'] })
        await waitFor(
          () => evs.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_LATE_TURN_ERROR' && (e.text ?? '').includes('SDK late subtype-only error')),
          2_000,
          'SDK late subtype-only error notice',
        )
      } finally {
        await adapter.dispose()
      }
    }

    await Promise.all([runCliChecks(), runSdkChecks()])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2-2A P1-4b] configure({ modeId: "auto" | "dontAsk" }) emits mode_changed with permissionMode: "write" (CLI & SDK)', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-2a-p14b-modes-')
  try {
    // 1. Stream-json CLI
    const cliScript = join(dir, 'mode-commit-cli.mjs')
    writeExecScript(
      cliScript,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request' && m.request?.subtype === 'set_permission_mode') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
  }
})
`,
    )
    const cliAdapter = createClaudeAdapter({ command: process.execPath, args: [cliScript] }, { transport: 'stream-json' })
    try {
      const s = await cliAdapter.open({ sessionId: 'ses-mode-cli', cwd: dir, mode: 'read' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      const autoRes = (await cliAdapter.configure!({ sessionId: 'ses-mode-cli', modeId: 'auto' })) as { hotSwitched?: boolean; modeId?: string }
      assert.equal(autoRes.hotSwitched, true)
      assert.equal(autoRes.modeId, 'auto')
      const autoEv = evs.find((e): e is Extract<SessionEventDraft, { kind: 'mode_changed' }> => e.kind === 'mode_changed' && e.modeId === 'auto')
      assert.ok(autoEv, 'CLI configure(auto) must emit mode_changed')
      assert.equal(autoEv.planMode, false)
      assert.equal(autoEv.permissionMode, 'write', 'CLI mode_changed for auto must carry permissionMode: write')

      const dontAskRes = (await cliAdapter.configure!({ sessionId: 'ses-mode-cli', modeId: 'dontAsk' })) as { hotSwitched?: boolean; modeId?: string }
      assert.equal(dontAskRes.hotSwitched, true)
      assert.equal(dontAskRes.modeId, 'dontAsk')
      const dontAskEv = evs.find((e): e is Extract<SessionEventDraft, { kind: 'mode_changed' }> => e.kind === 'mode_changed' && e.modeId === 'dontAsk')
      assert.ok(dontAskEv, 'CLI configure(dontAsk) must emit mode_changed')
      assert.equal(dontAskEv.planMode, false)
      assert.equal(dontAskEv.permissionMode, 'write', 'CLI mode_changed for dontAsk must carry permissionMode: write')

      for (const e of evs) assert.equal(SessionEventDraftSchema.safeParse(e).success, true)
    } finally {
      await cliAdapter.dispose()
    }

    // 2. SDK
    const sdkQuery = (({ prompt }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      let closed = false
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        interrupt: async () => undefined,
        setPermissionMode: async () => undefined,
        close: () => end(),
      } as unknown as ClaudeSdkQuery
    }) as any

    const sdkAdapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: sdkQuery })
    try {
      const s = await sdkAdapter.open({ sessionId: 'ses-mode-sdk', cwd: dir, mode: 'read' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      const autoRes = (await sdkAdapter.configure!({ sessionId: 'ses-mode-sdk', modeId: 'auto' })) as { hotSwitched?: boolean; modeId?: string }
      assert.equal(autoRes.hotSwitched, true)
      assert.equal(autoRes.modeId, 'auto')
      const autoEv = evs.find((e): e is Extract<SessionEventDraft, { kind: 'mode_changed' }> => e.kind === 'mode_changed' && e.modeId === 'auto')
      assert.ok(autoEv, 'SDK configure(auto) must emit mode_changed')
      assert.equal(autoEv.planMode, false)
      assert.equal(autoEv.permissionMode, 'write', 'SDK mode_changed for auto must carry permissionMode: write')

      const dontAskRes = (await sdkAdapter.configure!({ sessionId: 'ses-mode-sdk', modeId: 'dontAsk' })) as { hotSwitched?: boolean; modeId?: string }
      assert.equal(dontAskRes.hotSwitched, true)
      assert.equal(dontAskRes.modeId, 'dontAsk')
      const dontAskEv = evs.find((e): e is Extract<SessionEventDraft, { kind: 'mode_changed' }> => e.kind === 'mode_changed' && e.modeId === 'dontAsk')
      assert.ok(dontAskEv, 'SDK configure(dontAsk) must emit mode_changed')
      assert.equal(dontAskEv.planMode, false)
      assert.equal(dontAskEv.permissionMode, 'write', 'SDK mode_changed for dontAsk must carry permissionMode: write')

      for (const e of evs) assert.equal(SessionEventDraftSchema.safeParse(e).success, true)
    } finally {
      await sdkAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2-2B P1-1, P1-3, P2-5] profile.minimumVersions[], profile.versionPattern + capability cache keying, profile.authCheck (local & remote), and missing binary probeStatus:"missing"', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-2b-profile-wiring-')
  try {
    // 1. Missing binary returns probeStatus: 'missing' (both local and remote)
    const missingLocal = createClaudeAdapter({ command: join(dir, 'does-not-exist-claude') }, { transport: 'stream-json' })
    const missingRemote = createClaudeAdapter(
      { command: 'claude' },
      {
        transport: 'stream-json',
        remote: {
          id: 'ssh-missing',
          label: 'missing@ssh',
          async which() { return undefined },
          async exec() { return { code: 127, stdout: '', stderr: 'not found' } },
          spawn: (() => { throw new Error('unused') }) as any,
        },
      },
    )
    try {
      assert.deepEqual(await missingLocal.detect(), { found: false, signedIn: 'unknown', probeStatus: 'missing' })
      assert.deepEqual(await missingRemote.detect(), { found: false, signedIn: 'unknown', probeStatus: 'missing' })
    } finally {
      await missingLocal.dispose()
      await missingRemote.dispose()
    }

    // 2. profile.versionPattern + ClaudeCliCapabilities cache key isolation (local & remote)
    const bespokeBin = join(dir, 'bespoke-claude')
    writeExecScript(
      bespokeBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('AcmeClaude alpha=2.0.10 beta=2.1.140')
  process.exit(0)
}
if (args[0] === 'auth' && args[1] === 'status') {
  if (process.env.FAKE_AUTH === 'out') {
    console.log('Not logged in')
    process.exit(1)
  }
  console.log('Logged in as dev@example.com')
  process.exit(0)
}
process.exit(0)
`,
    )

    const caps = new ClaudeCliCapabilities()
    const alphaParser = compileVersionPattern('alpha=(\\d+\\.\\d+\\.\\d+)')
    const betaParser = compileVersionPattern('beta=(\\d+\\.\\d+\\.\\d+)')
    assert.ok(alphaParser && betaParser)
    const keyAlpha = await caps.resolveBinKey({ binPath: bespokeBin, customParser: alphaParser })
    const keyBeta = await caps.resolveBinKey({ binPath: bespokeBin, customParser: betaParser })
    assert.notEqual(keyAlpha, keyBeta, 'changing customParser/versionPattern must produce distinct capability cache keys')
    assert.equal((await caps.probeVersionForTarget({ binPath: bespokeBin, customParser: alphaParser })).version, '2.0.10')
    assert.equal(await caps.checkFeature('effortFlag', { binPath: bespokeBin, customParser: alphaParser }), 'unsupported')
    // Same ClaudeCliCapabilities instance + same binary with different customParser must NOT return stale 2.0.10!
    assert.equal((await caps.probeVersionForTarget({ binPath: bespokeBin, customParser: betaParser })).version, '2.1.140')
    assert.equal(await caps.checkFeature('effortFlag', { binPath: bespokeBin, customParser: betaParser }), 'supported')

    // Local detect() with versionPattern + authCheck (signed in -> 'yes', signed out -> 'no')
    const authProfileIn = {
      id: 'claude',
      versionPattern: 'beta=(\\d+\\.\\d+\\.\\d+)',
      env: { FAKE_AUTH: 'in' },
      authCheck: {
        args: ['auth', 'status'],
        signedInPattern: 'logged in as',
        signedOutPattern: 'not logged in',
      },
    }
    const localAuthIn = createClaudeAdapter({ command: bespokeBin }, { transport: 'stream-json', profile: authProfileIn })
    const localAuthOut = createClaudeAdapter(
      { command: bespokeBin },
      { transport: 'stream-json', profile: { ...authProfileIn, env: { FAKE_AUTH: 'out' } } },
    )
    try {
      const dIn = await localAuthIn.detect()
      assert.equal(dIn.found, true)
      assert.equal(dIn.version, '2.1.140', 'local detect() must apply profile.versionPattern')
      assert.equal(dIn.signedIn, 'yes', 'local detect() must run profile.authCheck and report signedIn:yes')

      const dOut = await localAuthOut.detect()
      assert.equal(dOut.found, true)
      assert.equal(dOut.signedIn, 'no', 'local detect() must report signedIn:no when authCheck matches signedOutPattern')
    } finally {
      await localAuthIn.dispose()
      await localAuthOut.dispose()
    }

    // Remote detect() with versionPattern + authCheck
    let remoteAuthOut = false
    const fakeRemote: RemoteSpawnTransport = {
      id: 'ssh-profile-auth',
      label: 'dev@ssh-profile-auth',
      async which() { return '/opt/bin/bespoke-claude' },
      async exec({ args }) {
        if (args?.includes('--version')) {
          return { code: 0, stdout: 'AcmeClaude alpha=2.0.10 beta=2.1.140\n', stderr: '' }
        }
        if (args?.[0] === 'auth' && args?.[1] === 'status') {
          return remoteAuthOut
            ? { code: 1, stdout: '', stderr: 'Not logged in\n' }
            : { code: 0, stdout: 'Logged in as remote@example.com\n', stderr: '' }
        }
        return { code: 0, stdout: '', stderr: '' }
      },
      spawn: (() => { throw new Error('unused') }) as any,
    }
    const remoteAdapter = createClaudeAdapter(
      { command: 'claude' },
      { transport: 'stream-json', remote: fakeRemote, profile: authProfileIn },
    )
    try {
      const rIn = await remoteAdapter.detect()
      assert.equal(rIn.found, true)
      assert.equal(rIn.version, '2.1.140', 'remote detect() must apply profile.versionPattern')
      assert.equal(rIn.signedIn, 'yes', 'remote detect() must run profile.authCheck')

      remoteAuthOut = true
      const rOut = await remoteAdapter.detect()
      assert.equal(rOut.signedIn, 'no', 'remote detect() must report signedIn:no when remote authCheck reports signed out')
    } finally {
      await remoteAdapter.dispose()
    }

    // 3. profile.minimumVersions[] multi-release-line policy in detect() & open() (hard enforce + startup-error enrich)
    const bin180 = join(dir, 'claude-180')
    writeExecScript(bin180, '#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log("1.8.0 (Claude Code)"); process.exit(0) }\n')
    const bin205 = join(dir, 'claude-205')
    writeExecScript(
      bin205,
      '#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log("2.0.5 (Claude Code)"); process.exit(0) }\nprocess.exit(1)\n',
    )

    const adapter180 = createClaudeAdapter(
      { command: bin180 },
      {
        transport: 'stream-json',
        profile: { id: 'claude', minimumVersions: ['1.5.0', '2.1.0'] },
      },
    )
    const adapter205Enforce = createClaudeAdapter(
      { command: bin205 },
      {
        transport: 'stream-json',
        profile: { id: 'claude', minimumVersions: ['1.5.0', '2.1.0'], enforceMinimumVersion: true },
      },
    )
    const adapter205Enrich = createClaudeAdapter(
      { command: bin205 },
      {
        transport: 'sdk',
        queryImpl: (() => { throw new Error('generic startup failure') }) as any,
        profile: { id: 'claude', minimumVersions: ['1.5.0', '2.1.0'] },
      },
    )
    try {
      // 1.8.0 matches the 1.x line floor (1.5.0) -> supported!
      const det180 = await adapter180.detect()
      assert.equal(det180.compatStatus, 'supported')
      assert.equal(det180.minimumVersion, '1.5.0')

      // 2.0.5 matches the 2.x line floor (2.1.0) -> too_old, and open() enforces E_CLI_VERSION_UNSUPPORTED!
      const det205 = await adapter205Enforce.detect()
      assert.equal(det205.compatStatus, 'too_old')
      assert.equal(det205.minimumVersion, '2.1.0')
      await assert.rejects(
        adapter205Enforce.open({ sessionId: 'ses-min-enforce', cwd: dir }),
        (err: unknown) => (err as { code?: string })?.code === 'E_CLI_VERSION_UNSUPPORTED',
      )

      // Without enforceMinimumVersion, startup failure after detecting too_old under minimumVersions[] is enriched!
      const det205b = await adapter205Enrich.detect()
      assert.equal(det205b.compatStatus, 'too_old')
      await assert.rejects(
        adapter205Enrich.open({ sessionId: 'ses-min-enrich', cwd: dir }),
        (err: unknown) => (err as { code?: string })?.code === 'E_CLI_VERSION_UNSUPPORTED',
      )
    } finally {
      await adapter180.dispose()
      await adapter205Enforce.dispose()
      await adapter205Enrich.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[R2-2B P2-1] ClaudeSdkSession filters refused profile.extraArgs via filterRefusedOptionalArgs', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-2b-p21-sdk-extra-')
  try {
    const argvDump = join(dir, 'sdk-spawn-argv.json')
    const fakeBin = join(dir, 'fake-claude-sdk-extra')
    writeExecScript(
      fakeBin,
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.140 (Claude Code)'); process.exit(0) }
writeFileSync(${JSON.stringify(argvDump)}, JSON.stringify(args), 'utf8')
setInterval(() => {}, 10_000)
`,
    )

    const caps = new ClaudeCliCapabilities()
    const binKey = await caps.resolveBinKey({ binPath: fakeBin })
    assert.ok(binKey)
    caps.recordObservedVersion(binKey, '2.1.140', { command: fakeBin })
    caps.observeExit("error: unknown option '--refused-flag'\n", { binKey })
    caps.observeExit("error: unknown option '--refused-kv'\n", { binKey })

    let spawnedChild: any
    const capturingQuery = (({ prompt, options }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      spawnedChild = options.spawnClaudeCodeProcess({
        command: fakeBin,
        args: ['--print'],
        cwd: dir,
        env: options.env,
      })
      let closed = false
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        initializationResult: async () => ({ commands: [] }),
        interrupt: async () => undefined,
        close: () => {
          end()
          try { spawnedChild?.kill('SIGTERM') } catch { /* ignore */ }
        },
      } as unknown as ClaudeSdkQuery
    }) as any

    const adapter = createClaudeAdapter(
      { command: fakeBin },
      {
        transport: 'sdk',
        queryImpl: capturingQuery,
        capabilities: caps,
        profile: {
          id: 'claude',
          extraArgs: ['--refused-flag', '--refused-kv', 'dropped-val', '--kept-flag', 'kept-val'],
        },
      },
    )
    try {
      const s = await adapter.open({ sessionId: 'ses-sdk-extra-filter', cwd: dir, mode: 'write' })
      await waitFor(() => existsSync(argvDump), 4_000, 'SDK spawned process wrote argv')
      const spawnedArgs = JSON.parse(readFileSync(argvDump, 'utf8')) as string[]
      assert.equal(spawnedArgs.includes('--refused-flag'), false, 'refused boolean extraArg must be dropped in SDK session')
      assert.equal(spawnedArgs.includes('--refused-kv'), false, 'refused key-value extraArg must be dropped in SDK session')
      assert.equal(spawnedArgs.includes('dropped-val'), false, 'value paired with refused extraArg must also be dropped')
      assert.ok(spawnedArgs.includes('--kept-flag'), 'non-refused extraArg must be preserved')
      assert.ok(spawnedArgs.includes('kept-val'), 'non-refused extraArg value must be preserved')
      assert.ok(
        adapter.diagnostics!().some((d) => d.code === 'claude_extra_args_dropped' && d.level === 'warn'),
        'dropping refused profile.extraArgs in SDK session must record claude_extra_args_dropped diagnostic',
      )
      await s.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Final Audit] Claude P0-1..P0-4 & P1-1..P1-6: non-can_use_tool control_request reply, JS entrypoint splicing, effort non-unsupported non-latch, compaction steer, retry cancel, thinkingDisplay, dynamic shim key', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('final-audit-')
  try {
    // 1) [P0-1, P1-1, P1-2, P1-6] stream-json CLI:
    //    - sends `elicitation` and unknown `mcp_message` control_requests mid-turn and waits for responses (must NOT deadlock!)
    //    - rejects first `apply_flag_settings` with transient error (must NOT latch flagSettingsUnsupported)
    //    - supports mid-compaction `steer` (`priority: 'next'`) across `compact_boundary` -> pre-compaction `result` -> late steered turn
    //    - receives `--thinking-display summarized` on >= 2.1.94
    const ctrlLog = join(dir, 'ctrl-log.jsonl')
    const cliArgvLog = join(dir, 'cli-argv.json')
    const fakeCli = join(dir, 'claude-audit-cli')
    writeExecScript(
      fakeCli,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.330 (Claude Code)'); process.exit(0) }
writeFileSync(${JSON.stringify(cliArgvLog)}, JSON.stringify(args))
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const log = (o) => appendFileSync(${JSON.stringify(ctrlLog)}, JSON.stringify(o) + '\\n')
let effortCalls = 0
let sawElicitationReply = false
let sawUnknownReply = false
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.type === 'control_response') {
    log({ kind: 'control_response', response: m.response })
    if (m.response?.request_id === 'req-elicit-1') sawElicitationReply = true
    if (m.response?.request_id === 'req-unknown-1') sawUnknownReply = true
    if (sawElicitationReply && sawUnknownReply) {
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'ctrl-replied-ok' }] } })
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
    }
    return
  }
  if (m.type === 'control_request') {
    if (m.request?.subtype === 'apply_flag_settings') {
      effortCalls++
      log({ kind: 'apply_flag_settings', n: effortCalls, settings: m.request.settings })
      if (effortCalls === 1) {
        out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'temporary rate limit error' } })
      } else {
        out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
      }
      return
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
    return
  }
  if (m.type === 'user') {
    const text = (m.message?.content ?? []).map((b) => b.text ?? '').join('')
    if (text === 'trigger-controls') {
      out({ type: 'system', subtype: 'init', session_id: 'audit-s1', model: 'claude-sonnet-4-6' })
      out({ type: 'control_request', request_id: 'req-elicit-1', request: { subtype: 'elicitation', message: 'need form' } })
      out({ type: 'control_request', request_id: 'req-unknown-1', request: { subtype: 'mcp_message', payload: {} } })
      return
    }
    if (text === 'start-compact') {
      out({ type: 'system', subtype: 'status', status: 'compacting' })
      return
    }
    if (text === 'steered-during-compact') {
      log({ kind: 'steer_frame', priority: m.priority, text })
      out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 1000 } })
      out({ type: 'result', subtype: 'success', is_error: false, result: 'pre-compact-done' })
      setTimeout(() => {
        out({ type: 'assistant', message: { content: [{ type: 'text', text: 'post-compact-steered-reply' }] } })
        out({ type: 'result', subtype: 'success', is_error: false, result: 'steered-done' })
      }, 40)
      return
    }
  }
})
`,
    )
    const adapter1 = createClaudeAdapter({ command: fakeCli }, { transport: 'stream-json' })
    try {
      await adapter1.detect()
      const s = await adapter1.open({ sessionId: 'ses-audit-1', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      // Turn 1: non-can_use_tool control_requests must get replies so CLI does NOT deadlock
      await s.prompt('11111111-1111-4111-8111-111111119001', 'trigger-controls')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'Turn 1 control_requests settled')
      assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'ctrl-replied-ok'))

      const spawnedArgv = JSON.parse(readFileSync(cliArgvLog, 'utf8')) as string[]
      const tdIdx = spawnedArgv.indexOf('--thinking-display')
      assert.ok(tdIdx >= 0 && spawnedArgv[tdIdx + 1] === 'summarized', `expected --thinking-display summarized, got ${JSON.stringify(spawnedArgv)}`)

      // P1-1: transient apply_flag_settings rejection must NOT latch flagSettingsUnsupported
      const eff1 = await adapter1.configure!({ sessionId: s.sessionId, effort: 'high' }) as { hotSwitched?: boolean }
      assert.equal(eff1.hotSwitched, false)
      const eff2 = await adapter1.configure!({ sessionId: s.sessionId, effort: 'high' }) as { hotSwitched?: boolean }
      assert.equal(eff2.hotSwitched, true, 'subsequent setEffort must still send apply_flag_settings after transient rejection')

      // P1-2: mid-compaction steer across compact_boundary -> pre-compact result -> late steered turn
      const beforeEnded = evs.filter((e) => e.kind === 'turn_ended').length
      await s.prompt('11111111-1111-4111-8111-111111119002', 'start-compact')
      await new Promise((r) => setTimeout(r, 40))
      await s.steer!('11111111-1111-4111-8111-111111119003', 'steered-during-compact')
      await waitFor(() => evs.some((e) => e.kind === 'text_delta' && e.text === 'post-compact-steered-reply'), 4_000, 'late steered turn reply')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length > beforeEnded, 4_000, 'late steered turn ended')

      const ctrlEntries = readFileSync(ctrlLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      const elicitResp = ctrlEntries.find((e) => e.kind === 'control_response' && e.response?.request_id === 'req-elicit-1')
      assert.equal(elicitResp?.response?.subtype, 'success')
      assert.equal(elicitResp?.response?.response?.action, 'decline')
      const unkResp = ctrlEntries.find((e) => e.kind === 'control_response' && e.response?.request_id === 'req-unknown-1')
      assert.equal(unkResp?.response?.subtype, 'error')
      assert.equal(unkResp?.response?.error_code, 'unsupported_request')
      assert.equal(ctrlEntries.filter((e) => e.kind === 'apply_flag_settings').length, 2)
      const steerFrame = ctrlEntries.find((e) => e.kind === 'steer_frame')
      assert.equal(steerFrame?.priority, 'next')
      await s.close()
    } finally {
      await adapter1.dispose()
    }

    // 2) [P1-3] cancel() during startup retry must clear initialUserFrame and NEVER resend cancelled prompt
    const retryPromptLog = join(dir, 'retry-prompts.jsonl')
    const retryCli = join(dir, 'claude-retry-cancel')
    writeExecScript(
      retryCli,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.330 (Claude Code)'); process.exit(0) }
if (args.includes('--effort')) {
  setTimeout(() => {
    process.stderr.write("error: unknown option '--effort'\\n")
    process.exit(1)
  }, 60)
} else {
  const rl = createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    if (!line.trim()) return
    const m = JSON.parse(line)
    if (m.type === 'user') appendFileSync(${JSON.stringify(retryPromptLog)}, line + '\\n')
  })
}
`,
    )
    const adapter2 = createClaudeAdapter({ command: retryCli }, { transport: 'stream-json' })
    try {
      const s2 = await adapter2.open({ sessionId: 'ses-retry-cancel', cwd: dir, mode: 'write', effort: 'high' })
      const evs2: SessionEventDraft[] = []
      s2.onEvent((e) => evs2.push(e))
      await s2.prompt('11111111-1111-4111-8111-111111119004', 'do-not-resend-me')
      await s2.cancel()
      await waitFor(() => evs2.some((e) => e.kind === 'turn_ended' && e.outcome.kind === 'aborted'), 4_000, 'pre-exit cancel during retry settles as aborted')
      assert.equal(s2.state(), 'idle', 'session must return to idle after retry settles cancelled turn (never wedged in running)')
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(existsSync(retryPromptLog), false, 'cancelled Turn-1 prompt must NOT be resent onto retried process')
      await s2.close()
    } finally {
      await adapter2.dispose()
    }

    // 2b) [A1 P1-A & P2-2] sanitizeClaudeConfigDir accepts both positional and options forms without throwing when HOME absent;
    //     model-specific effort refusal is NOT treated as unsupported control subtype
    const posClean = sanitizeClaudeConfigDir({ CLAUDE_CONFIG_DIR: join(dir, '.claude') }, dir, process.platform)
    assert.equal('CLAUDE_CONFIG_DIR' in posClean, false, 'positional sanitizeClaudeConfigDir strips default ~/.claude')
    const objClean = sanitizeClaudeConfigDir({ CLAUDE_CONFIG_DIR: join(dir, '.claude') }, { homeDir: dir, platform: process.platform })
    assert.equal('CLAUDE_CONFIG_DIR' in objClean, false, 'options-object sanitizeClaudeConfigDir strips default ~/.claude without ERR_INVALID_ARG_TYPE')
    assert.equal(isUnsupportedControlError("Effort level 'xhigh' is not supported for this model"), false)
    assert.equal(isUnsupportedControlError('Unknown control subtype: apply_flag_settings'), true)

    // 2c) [A1 P1-C] ClaudeSdkSession startup bypassPermissions downgrade reported via initializationResult().current_permission_mode:
    //     latches bypassDisabled, silently probes 'auto' without spurious E_CLAUDE_MODE_REJECTED when refused,
    //     and never clobbers a concurrent user setModeId('plan') switch!
    const permModeCalls: string[] = []
    let releaseAutoRefusal!: () => void
    const autoRefusalGate = new Promise<void>((r) => { releaseAutoRefusal = r })
    const ladderQuery = (({ prompt }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      let closed = false
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        initializationResult: async () => ({ commands: [], current_permission_mode: 'default' }),
        setPermissionMode: async (m: string) => {
          permModeCalls.push(m)
          if (m === 'auto') {
            await autoRefusalGate
            throw new Error('Auto mode is disabled by organization policy')
          }
        },
        interrupt: async () => undefined,
        close: () => end(),
      } as unknown as ClaudeSdkQuery
    }) as any
    const adapterLadder = createClaudeAdapter({ command: fakeCli }, { transport: 'sdk', queryImpl: ladderQuery })
    try {
      const sLad = await adapterLadder.open({ sessionId: 'ses-sdk-bypass-ladder', cwd: dir, mode: 'full' })
      const evsLad: SessionEventDraft[] = []
      sLad.onEvent((e) => evsLad.push(e))
      await waitFor(() => permModeCalls.includes('auto'), 4_000, 'SDK startup downgrade ladder probed auto')
      // User switches to plan WHILE silent startup 'auto' probe is in flight!
      await adapterLadder.configure!({ sessionId: sLad.sessionId, modeId: 'plan', planMode: true })
      releaseAutoRefusal()
      await new Promise((r) => setTimeout(r, 60))
      const lastModeEv = [...evsLad].reverse().find((e) => e.kind === 'mode_changed') as Extract<SessionEventDraft, { kind: 'mode_changed' }> | undefined
      assert.equal(lastModeEv?.modeId, 'plan', 'in-flight startup auto refusal must NOT clobber concurrent user plan switch')
      assert.equal(
        evsLad.some((e) => e.kind === 'notice' && e.code === 'E_CLAUDE_MODE_REJECTED'),
        false,
        'silent startup auto probe refusal must NOT emit spurious E_CLAUDE_MODE_REJECTED',
      )
      await sLad.close()
    } finally {
      await adapterLadder.dispose()
    }

    // 3) [P0-4] ClaudeSdkSession preserves spawnOpts.command for .js/.mjs entrypoints and splices spec.args AFTER script path
    const jsEntry = join(dir, 'sdk-cli-entry.mjs')
    const jsArgvFile = join(dir, 'sdk-js-argv.json')
    writeFileSync(
      jsEntry,
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(jsArgvFile)}, JSON.stringify(process.argv.slice(2)))\nsetInterval(() => {}, 10_000)\n`,
    )
    let spawnedChild: any
    const jsQuery = (({ prompt, options }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
      spawnedChild = options.spawnClaudeCodeProcess({
        command: process.execPath,
        args: [jsEntry, '--print'],
        cwd: dir,
        env: options.env,
      })
      let closed = false
      let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
      const end = () => { closed = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }) }
      return {
        async next() { return closed ? { value: undefined as unknown as SDKMessage, done: true } : new Promise((r) => { waiter = r }) },
        async return() { end(); return { value: undefined, done: true } },
        async throw(e: unknown) { end(); throw e },
        [Symbol.asyncIterator]() { return this },
        initializationResult: async () => ({ commands: [] }),
        interrupt: async () => undefined,
        close: () => { end(); try { spawnedChild?.kill('SIGTERM') } catch { /* ignore */ } },
      } as unknown as ClaudeSdkQuery
    }) as any
    const adapter3 = createClaudeAdapter(
      { command: fakeCli, args: ['--custom-spec-flag'] },
      { transport: 'sdk', queryImpl: jsQuery },
    )
    try {
      const s3 = await adapter3.open({ sessionId: 'ses-sdk-js-entry', cwd: dir, mode: 'write' })
      await waitFor(() => existsSync(jsArgvFile), 4_000, 'SDK JS entrypoint ran with node runtime')
      const jsArgs = JSON.parse(readFileSync(jsArgvFile, 'utf8')) as string[]
      assert.equal(jsArgs[0], '--custom-spec-flag', `spec.args must be spliced AFTER script path, got ${JSON.stringify(jsArgs)}`)
      assert.ok(jsArgs.includes('--print'))
      await s3.close()
    } finally {
      await adapter3.dispose()
    }

    // 4) [P1-4] Dynamic shim (mise/shims) keys ClaudeCliCapabilities.resolveBinKey by cwd & env
    const miseShimDir = join(dir, '.local', 'share', 'mise', 'shims')
    mkdirSync(miseShimDir, { recursive: true })
    const miseClaude = join(miseShimDir, 'claude')
    writeExecScript(miseClaude, '#!/bin/sh\necho "2.1.330 (Claude Code)"\n')
    const caps = new ClaudeCliCapabilities()
    const keyA = await caps.resolveBinKey({ binPath: miseClaude, cwd: join(dir, 'proj-a'), env: { MISE_CLAUDE_VERSION: '2.1.300' } })
    const keyB = await caps.resolveBinKey({ binPath: miseClaude, cwd: join(dir, 'proj-b'), env: { MISE_CLAUDE_VERSION: '2.1.330' } })
    assert.ok(keyA && keyB && keyA !== keyB, `dynamic shim binKeys must differ across cwd/env (${keyA} vs ${keyB})`)
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})
