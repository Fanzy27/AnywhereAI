/**
 * Comprehensive multi-version OpenAI Codex CLI adaptation test suite.
 * Covers `codex-pool.ts`, `codex.ts`, and `codex-stream.ts` across legacy (0.130/0.135),
 * minimum-floor (0.136), and modern (0.174+) Codex CLI behaviors.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProtocolError, SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { CodexSharedServerPool, buildIsolatedCodexSpawnEnv } from '../src/adapters/codex-pool.ts'
import { clearCliVersionCaches } from '../src/adapters/cli-version.ts'
import {
  __resetSearchDirsCacheForTest,
  __setCachedShellSearchDirsForTest,
  getCachedShellSearchDirs,
} from '../src/adapters/env.ts'
import {
  CODEX_MINIMUM_VERSION,
  createCodexAdapter,
  isCodexInvalidParams,
  isCodexMethodUnavailable,
  supportsCodexThreadMcp,
} from '../src/adapters/codex.ts'
import { CodexStreamProjection } from '../src/adapters/codex-stream.ts'
import {
  buildScrubbedBotEnv,
  evaluateBotToolPermission,
  extractNonMcpNativeTools,
  materializeBotExecutorSandbox,
} from '../src/bot-executor-isolation.ts'
import type { RemoteSpawnTransport } from '../src/adapters/types.ts'
import { spawnSupervisedProcess } from '../src/runtime/supervisor.ts'

function makeTmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `aa-codex-mv-${prefix}`))
}

async function waitFor(pred: () => boolean, ms = 5_000, label = 'timeout'): Promise<void> {
  const deadline = Date.now() + ms
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

function readJsonl(file: string): Array<Record<string, any>> {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>)
}

// ── 1. Pure unit tests: RPC error classifiers, thread MCP gating, stream projection ─────────────────────────────

test('Codex RPC error classifiers, supportsCodexThreadMcp, and CodexStreamProjection plan + content fallback', () => {
  // isCodexMethodUnavailable: -32601, text, Rust serde -32600 unknown variant (method-checked!)
  assert.equal(isCodexMethodUnavailable({ code: -32601, message: 'Method not found' }, 'thread/settings/update'), true)
  assert.equal(isCodexMethodUnavailable(new Error('Method not found: skills/list'), 'skills/list'), true)
  assert.equal(
    isCodexMethodUnavailable(
      Object.assign(new Error("unknown variant `thread/settings/update`, expected one of `initialize`, `thread/start`"), { code: -32600 }),
      'thread/settings/update',
    ),
    true,
  )
  // Must NOT misclassify an enum parameter error as method-unavailable!
  assert.equal(
    isCodexMethodUnavailable(
      Object.assign(new Error("unknown variant `turbo`, expected one of `low`, `medium`, `high`"), { code: -32600 }),
      'thread/settings/update',
    ),
    false,
  )
  assert.equal(
    isCodexMethodUnavailable(Object.assign(new Error('Invalid params'), { code: -32602 }), 'thread/settings/update'),
    false,
  )

  // isCodexInvalidParams
  assert.equal(isCodexInvalidParams(Object.assign(new Error('bad'), { code: -32602 })), true)
  assert.equal(isCodexInvalidParams(Object.assign(new Error('bad'), { code: -32600 })), true)
  assert.equal(isCodexInvalidParams(new Error('unknown field `threadSource`')), true)
  assert.equal(isCodexInvalidParams(Object.assign(new Error('unauthorized'), { code: -32001 })), false)

  // supportsCodexThreadMcp uses strict SemVer floor 0.100.0 and fails open only on unknown
  assert.equal(supportsCodexThreadMcp('codex-cli 0.179.0-alpha.5.1', {}), true)
  assert.equal(supportsCodexThreadMcp('0.100.0', {}), true)
  assert.equal(supportsCodexThreadMcp('0.100.0-alpha.1', {}), false)
  assert.equal(supportsCodexThreadMcp('0.99.9', {}), false)
  assert.equal(supportsCodexThreadMcp(undefined, {}), true)
  assert.equal(supportsCodexThreadMcp('not-a-version', {}), true)
  assert.equal(supportsCodexThreadMcp('0.179.0', { AA_CODEX_THREAD_MCP: '0' }), false)
  assert.equal(supportsCodexThreadMcp('0.50.0', { AA_CODEX_THREAD_MCP: '1' }), true)

  // CodexStreamProjection: item/plan/delta + item.type === 'plan' + item.content fallback
  const proj = new CodexStreamProjection()
  proj.begin('t1')
  const planDelta = proj.delta('item/plan/delta', { itemId: 'p1', delta: 'Step 1: ' })
  assert.equal(planDelta.length, 1)
  assert.equal(planDelta[0]?.kind, 'text_delta')
  assert.equal(planDelta[0]?.phase, 'plan')
  assert.equal(planDelta[0]?.text, 'Step 1: ')
  const planFinal = proj.complete({ id: 'p1', type: 'plan', text: 'Step 1: audit' })
  assert.equal(planFinal.length, 1)
  assert.equal(planFinal[0]?.text, 'audit')
  assert.equal(planFinal[0]?.phase, 'plan')

  // agentMessage without item.text falls back to item.content array
  const fromContent = proj.complete({
    id: 'm-arr',
    type: 'agentMessage',
    content: [{ type: 'output_text', text: 'Line A' }, 'Line B'],
  })
  assert.equal(fromContent.length, 1)
  assert.equal(fromContent[0]?.kind, 'text_delta')
  assert.equal(fromContent[0]?.text, 'Line A\nLine B')
})

// ── 2. Minimum version enforcement (0.135.0 too_old, ignoreMinimumVersion, non-zero --version, missing app-server)

test('Codex minimum version enforcement (0.135.0 refused, ignoreMinimumVersion override, non-zero --version fail-open, missing app-server)', async () => {
  const dir = makeTmp('minver-')
  try {
    // 2a) Fake 0.135.0 binary (below CODEX_MINIMUM_VERSION = 0.136.0)
    const oldBin = join(dir, 'codex-0135.mjs')
    writeFileSync(
      oldBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.135.0\\n')
  process.exit(0)
}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.135.0 (macOS)' } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-135' } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(oldBin, 0o755)

    const blocked = createCodexAdapter({ command: oldBin }, { enforceMinimumVersion: true })
    try {
      const det = await blocked.detect()
      assert.equal(det.found, true)
      assert.equal(det.version, '0.135.0')
      assert.equal(det.compatStatus, 'too_old')
      assert.equal(det.minimumVersion, CODEX_MINIMUM_VERSION)
      assert.match(det.compatWarning ?? '', /0\.135\.0.*0\.136\.0/)
      assert.equal(blocked.version?.(), '0.135.0')
      assert.equal(blocked.compatibility?.()?.status, 'too_old')

      await assert.rejects(
        blocked.open({ sessionId: 's-135', cwd: dir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED',
      )
    } finally {
      await blocked.dispose()
    }

    // Also verify post-handshake enforcement when detect() was NEVER called (userAgent reveals 0.135.0)
    const blockedNoDetect = createCodexAdapter({ command: oldBin }, { enforceMinimumVersion: true })
    try {
      await assert.rejects(
        blockedNoDetect.open({ sessionId: 's-135-nodet', cwd: dir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED',
      )
      assert.equal(blockedNoDetect.version?.(), '0.135.0')
    } finally {
      await blockedNoDetect.dispose()
    }

    // Default seamless mode reports compatStatus: 'too_old' while allowing a working 0.135.0 binary to open
    const seamless = createCodexAdapter({ command: oldBin })
    try {
      const det = await seamless.detect()
      assert.equal(det.compatStatus, 'too_old')
      const ses = await seamless.open({ sessionId: 's-135-seamless', cwd: dir })
      assert.equal(ses.engineRef(), 'thr-135')
      await ses.close()
    } finally {
      await seamless.dispose()
    }

    // Allowed even with enforceMinimumVersion when ignoreMinimumVersion: true (via profile)
    const allowed = createCodexAdapter({ command: oldBin }, {
      enforceMinimumVersion: true,
      profile: { id: 'codex', ignoreMinimumVersion: true },
    })
    try {
      const det = await allowed.detect()
      assert.equal(det.compatStatus, 'outdated')
      const ses = await allowed.open({ sessionId: 's-135-ok', cwd: dir })
      assert.equal(ses.engineRef(), 'thr-135')
      await ses.close()
    } finally {
      await allowed.dispose()
    }

    // 2b) Non-zero --version must NEVER leak stderr into DetectResult.version; open() fails OPEN on unknown version
    const badVerBin = join(dir, 'codex-badver.mjs')
    writeFileSync(
      badVerBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) {
  process.stderr.write('Error: failed to read config.toml\\n')
  process.exit(1)
}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'custom-build' } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-unk' } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(badVerBin, 0o755)

    const unknownAdapter = createCodexAdapter({ command: badVerBin })
    try {
      const det = await unknownAdapter.detect()
      assert.equal(det.found, true)
      assert.equal(det.version, undefined, 'non-zero --version stderr must NEVER populate DetectResult.version')
      assert.equal(det.compatStatus, 'unknown')
      const ses = await unknownAdapter.open({ sessionId: 's-unk', cwd: dir })
      assert.equal(ses.engineRef(), 'thr-unk')
      await ses.close()
    } finally {
      await unknownAdapter.dispose()
    }

    // 2c) Missing app-server subcommand rejects with E_CLI_VERSION_UNSUPPORTED (and does NOT retry without features)
    const noAppServerLog = join(dir, 'no-app-server.log')
    const noAppServerBin = join(dir, 'codex-no-appserver.mjs')
    writeFileSync(
      noAppServerBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(noAppServerLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')
process.stderr.write("error: unrecognized subcommand 'app-server'\\n")
process.exit(2)
`,
      'utf8',
    )
    chmodSync(noAppServerBin, 0o755)

    const noAppAdapter = createCodexAdapter({ command: noAppServerBin })
    try {
      await assert.rejects(
        noAppAdapter.open({ sessionId: 's-no-as', cwd: dir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED',
      )
      const spawns = readJsonl(noAppServerLog)
      const appServerSpawns = spawns.filter((args) => Array.isArray(args) && args.includes('app-server'))
      assert.equal(appServerSpawns.length, 1, 'missing app-server must fail immediately without useless nofeatures retry')
    } finally {
      await noAppAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 3. Legacy Codex CLI (0.130.0) step-downs, fallbacks, notifications & schema tolerances ─────────────────────

test('Legacy Codex CLI 0.130.0: init fallback, -32600 unknown variant latches, turn/start overrides + effort clamping, fork/askSide/rename fallbacks, legacy events', async () => {
  const dir = makeTmp('old130-')
  const logFile = join(dir, 'calls.jsonl')
  const fakeOld = join(dir, 'codex-0130.mjs')
  writeFileSync(
    fakeOld,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(logFile)}
const log = (method, params) => appendFileSync(LOG, JSON.stringify({ method, params }) + '\\n')
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.130.0\\n')
  process.exit(0)
}
log('argv', process.argv.slice(2))
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
let renameAttempts = 0
let turnStartCollabRejected = false
let nextReqId = 500
const pending = new Map()
const ask = (method, params) => new Promise((resolve) => {
  const id = ++nextReqId
  pending.set(id, resolve)
  out({ jsonrpc: '2.0', id, method, params })
})

createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && !m.method) {
    const fn = pending.get(m.id)
    if (fn) { pending.delete(m.id); fn(m.result) }
    return
  }
  log(m.method, m.params)
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  const err = (code, message) => out({ jsonrpc: '2.0', id: m.id, error: { code, message } })

  if (m.method === 'initialize') {
    if (m.params?.capabilities && 'requestAttestation' in m.params.capabilities) {
      err(-32602, 'unknown field \`requestAttestation\`')
      return
    }
    ok({ userAgent: 'codex_cli_rs/0.130.0 (Linux)' })
    return
  }
  if (m.method === 'initialized') return
  if (m.method === 'skills/list') {
    err(-32600, "unknown variant \`skills/list\`, expected one of \`initialize\`, \`thread/start\`")
    return
  }
  if (m.method === 'thread/settings/update') {
    err(-32600, "unknown variant \`thread/settings/update\`, expected one of \`initialize\`, \`thread/start\`")
    return
  }
  if (m.method === 'collaborationMode/list' || m.method === 'permissionProfile/list') {
    err(-32601, 'method not found')
    return
  }
  if (m.method === 'model/list') {
    if (m.params && 'includeHidden' in m.params) {
      err(-32602, 'unknown field \`includeHidden\`')
      return
    }
    ok({
      data: [
        { model: 'gpt-5-old', displayName: 'GPT-5 Old', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'low' },
      ],
    })
    return
  }
  if (m.method === 'config/read') {
    if (m.params && 'cwd' in m.params) { err(-32602, 'unknown field cwd'); return }
    ok({ config: { model: 'gpt-5-old' } })
    return
  }
  if (m.method === 'thread/start') {
    if (m.params && ('threadSource' in m.params || 'ephemeral' in m.params || 'developerInstructions' in m.params)) {
      err(-32602, 'unknown field in thread/start')
      return
    }
    const id = 'old-thr-' + (++seq)
    ok({ thread: { id } })
    return
  }
  if (m.method === 'thread/fork') {
    if (m.params && ('lastTurnId' in m.params || 'threadSource' in m.params || 'ephemeral' in m.params || 'excludeTurns' in m.params || 'developerInstructions' in m.params)) {
      err(-32602, 'unknown field in thread/fork')
      return
    }
    ok({ thread: { id: 'old-fork-' + (++seq) } })
    return
  }
  if (m.method === 'thread/name/set') {
    renameAttempts++
    if (renameAttempts === 1) {
      err(-32600, 'rollout at /tmp/old-thr-1.jsonl is empty')
      return
    }
    ok({})
    return
  }
  if (m.method === 'turn/start') {
    if (m.params?.collaborationMode && !turnStartCollabRejected) {
      turnStartCollabRejected = true
      err(-32602, 'unknown field \`collaborationMode\`')
      return
    }
    const tid = m.params.threadId
    const txt = (m.params.input?.[0]?.text ?? '')
    const turnId = 'old-turn-' + (++seq)
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })

    if (txt.includes('LEGACY_EVENTS')) {
      // Tagged object in availableDecisions must be filtered out; scalar options kept
      const ans = await ask('item/commandExecution/requestApproval', {
        threadId: tid,
        turnId,
        itemId: 'cmd-old-1',
        command: 'ls -la',
        availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { command: ['ls'] } }, 'decline'],
      })
      log('approval_answer', ans)
      out({ jsonrpc: '2.0', method: 'item/started', params: { threadId: tid, turnId, item: { id: 'cmd-old-1', type: 'commandExecution', command: 'ls -la' } } })
      out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'cmd-old-1', type: 'commandExecution', command: 'ls -la', status: 'completed', exit_code: 0, aggregated_output: 'snake_case_out' } } })
      out({ jsonrpc: '2.0', method: 'item/plan/delta', params: { threadId: tid, turnId, itemId: 'plan-1', delta: 'Plan: ' } })
      out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'plan-1', type: 'plan', text: 'Plan: ship' } } })
      out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'am-arr', type: 'agentMessage', content: [{ type: 'output_text', text: 'from-content-array' }] } } })
      // Emit BOTH legacy thread/compacted AND contextCompaction item -> must deduplicate to 1 compaction_ended!
      out({ jsonrpc: '2.0', method: 'thread/compacted', params: { threadId: tid, turnId } })
      out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'cmp-1', type: 'contextCompaction' } } })
    } else {
      out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'am-side-' + seq, type: 'agentMessage', text: 'reply:' + txt.slice(0, 40) } } })
    }
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) ok({})
})
`,
    'utf8',
  )
  chmodSync(fakeOld, 0o755)

  const adapter = createCodexAdapter({ command: fakeOld }, { ignoreMinimumVersion: true })
  try {
    const det = await adapter.detect()
    assert.equal(det.version, '0.130.0')
    assert.equal(det.compatStatus, 'outdated')

    // Load catalog (triggers model/list -32602 fallback + caches efforts ['low', 'high'])
    const cat = await adapter.catalog!()
    assert.deepEqual(cat.models.map((m) => m.id), ['gpt-5-old'])

    // skills/list called once, latched unsupported on -32600 unknown variant
    await adapter.listCommands!({ cwd: dir })
    await adapter.listCommands!({ cwd: dir })

    const s = await adapter.open({ sessionId: 's-old-1', cwd: dir, mode: 'read' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    // configure() hits -32600 unknown variant on thread/settings/update -> latches settingsUpdateSupported=false
    const cfg = (await adapter.configure!({
      sessionId: 's-old-1',
      model: 'gpt-5-old',
      effort: 'xhigh', // must clamp to 'high' from model's ['low', 'high']
      modeId: 'workspace-write',
    })) as { hotSwitched?: boolean }
    assert.equal(cfg.hotSwitched, true)

    // Turn 1: triggers approval with tagged object in availableDecisions, snake_case aggregated_output,
    // item/plan/delta + item.type==='plan', item.content array, deduplicated thread/compacted,
    // and turn/start carrying model + clamped effort + sandboxPolicy + approvalPolicy + collaborationMode retry!
    const p = s.prompt('11111111-1111-4111-8111-111111111111', 'LEGACY_EVENTS')
    await waitFor(() => evs.some((e) => e.kind === 'app_request'), 4_000, 'approval request')
    const appReq = evs.find((e) => e.kind === 'app_request') as Extract<SessionEventDraft, { kind: 'app_request' }>
    assert.deepEqual(appReq.options?.map((o) => o.id), ['accept', 'decline'], 'tagged object variant must be filtered from availableDecisions')
    await s.answer(appReq.requestId, { decision: 'allow_once' })
    await p
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'turn ended')

    for (const e of evs) assert.equal(SessionEventDraftSchema.safeParse(e).success, true, `valid draft: ${e.kind}`)
    const toolEnd = evs.find((e) => e.kind === 'tool_call_ended') as Extract<SessionEventDraft, { kind: 'tool_call_ended' }>
    assert.equal(toolEnd.exitCode, 0)
    assert.equal((toolEnd.content?.[0] as { text?: string })?.text, 'snake_case_out')
    assert.equal(evs.filter((e) => e.kind === 'compaction_ended').length, 1, 'thread/compacted + contextCompaction must deduplicate per turn')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && (e as any).phase === 'plan' && (e as any).text === 'Plan: '))
    assert.ok(evs.some((e) => e.kind === 'text_delta' && (e as any).phase === 'plan' && (e as any).text === 'ship'))
    assert.ok(evs.some((e) => e.kind === 'text_delta' && (e as any).text === 'from-content-array'))

    // /rename retries empty rollout once and succeeds
    const ren = await s.executeCommand!({ command: 'rename', args: 'Legacy Title' })
    assert.equal(ren.ok, true)

    // Latest-turn fork succeeds even when server rejects lastTurnId with -32602 (nextTurnId === undefined!)
    const forked = await s.fork!('last_turn_end')
    assert.match(forked.forkRef, /^old-fork-/)

    // askSide (fork + snapshot) step down on -32602 stripping ephemeral/excludeTurns/lastTurnId/developerInstructions
    const sideFork = await adapter.askSide!({ mode: 'fork', cwd: dir, engineRef: s.engineRef()!, lastTurnId: s.lastTurnId!(), question: 'hi?', timeoutMs: 5_000, maxReplyChars: 200 })
    assert.ok(sideFork.text.includes('reply:'))
    const sideSnap = await adapter.askSide!({ mode: 'snapshot', cwd: dir, snapshot: 'u: hi', question: 'sum?', timeoutMs: 5_000, maxReplyChars: 200 })
    assert.ok(sideSnap.text.includes('reply:'))

    const calls = readJsonl(logFile)
    const argv = calls.find((c) => c.method === 'argv')!.params as string[]
    assert.equal(argv.includes('--listen'), false, 'must drop hardcoded --listen stdio://')
    assert.equal(argv.includes('app-server'), true, 'must pass app-server subcommand')
    assert.equal(argv.some((a) => a.includes('thread_unload_delay_secs')), false, 'must NOT inject thread_unload_delay_secs on < 0.154.0')

    const initCalls = calls.filter((c) => c.method === 'initialize')
    assert.equal(initCalls.length, 2, 'must retry initialize once with minimal params on -32602')
    assert.deepEqual(initCalls[1]!.params, { clientInfo: { name: 'anywhereai-node', version: '1' }, capabilities: { experimentalApi: true } })
    const initializedCall = calls.find((c) => c.method === 'initialized')
    assert.equal(initializedCall?.params, undefined, 'initialized notification must be sent without {}')

    assert.equal(calls.filter((c) => c.method === 'skills/list').length, 1, 'skills/list latched unsupported after -32600 unknown variant')

    const turnCalls = calls.filter((c) => c.method === 'turn/start' && c.params?.threadId === s.engineRef())
    assert.ok(turnCalls.length >= 2, 'retried turn/start without collaborationMode on -32602')
    const finalTurn = turnCalls[turnCalls.length - 1]!.params
    assert.equal(finalTurn.model, 'gpt-5-old')
    assert.equal(finalTurn.effort, 'high', 'effort xhigh must be clamped to model max supported effort high')
    assert.equal(finalTurn.sandboxPolicy?.type, 'workspaceWrite')
    assert.equal(finalTurn.approvalPolicy, 'on-request')
    assert.equal(finalTurn.collaborationMode, undefined)

    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 4. Modern Codex CLI (0.174.0+): userAgent capture, unload delay, resume recovery ladder, MCP elicitation, error notices, paged model/list

test('Modern Codex CLI 0.174.0+: thread_unload_delay_secs=0, resume recovery ladder (archived/closing/stuck-writer/non-missing), configure honesty, MCP elicitation approval, error notices, paginated model/list', async () => {
  const dir = makeTmp('mod174-')
  const logFile = join(dir, 'calls.jsonl')
  const stateFile = join(dir, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ stuckOnce: false, closingCount: 0, archived: true }))
  const fakeModern = join(dir, 'codex-0174.mjs')
  writeFileSync(
    fakeModern,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(logFile)}
const STATE = ${JSON.stringify(stateFile)}
const log = (method, params) => appendFileSync(LOG, JSON.stringify({ pid: process.pid, method, params }) + '\\n')
const readState = () => JSON.parse(readFileSync(STATE, 'utf8'))
const writeState = (s) => writeFileSync(STATE, JSON.stringify(s))
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.174.0\\n')
  process.exit(0)
}
log('argv', process.argv.slice(2))
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
let nextReqId = 900
const pending = new Map()
const ask = (method, params) => new Promise((resolve) => {
  const id = ++nextReqId
  pending.set(id, resolve)
  out({ jsonrpc: '2.0', id, method, params })
})

createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && !m.method) {
    const fn = pending.get(m.id)
    if (fn) { pending.delete(m.id); fn(m.result) }
    return
  }
  log(m.method, m.params)
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  const err = (code, message) => out({ jsonrpc: '2.0', id: m.id, error: { code, message } })

  if (m.method === 'initialize') {
    ok({ userAgent: 'codex_cli_rs/0.174.0 (macOS)' })
    return
  }
  if (m.method === 'initialized') return
  if (m.method === 'model/list') {
    const cur = m.params?.cursor ?? null
    if (!cur) {
      ok({
        data: [
          { model: 'gpt-6-p1', displayName: 'GPT-6 P1', isDefault: true, serviceTiers: [{ id: 'fast', name: 'Fast' }], supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
        ],
        nextCursor: 'page2',
      })
    } else if (cur === 'page2') {
      ok({
        data: [
          { model: 'gpt-6-p2', displayName: 'GPT-6 P2', additionalSpeedTiers: ['fast', 'flex'] },
        ],
        nextCursor: null,
      })
    }
    return
  }
  if (m.method === 'config/read') {
    ok({ config: { model: 'gpt-6-p1', model_provider: 'openai' } })
    return
  }
  if (m.method === 'thread/unarchive') {
    const st = readState(); st.archived = false; writeState(st)
    ok({})
    return
  }
  if (m.method === 'thread/resume') {
    const tid = m.params?.threadId
    const st = readState()
    if (tid === 'thr-archived') {
      if (st.archived) { err(-32600, 'thread thr-archived is archived'); return }
      ok({ thread: { id: tid }, model: 'gpt-6-p1' })
      return
    }
    if (tid === 'thr-closing') {
      if (st.closingCount < 2) {
        st.closingCount++; writeState(st)
        err(-32600, 'thread thr-closing is closing')
        return
      }
      ok({ thread: { id: tid } })
      return
    }
    if (tid === 'thr-stuck') {
      if (!st.stuckOnce) {
        st.stuckOnce = true; writeState(st)
        err(-32603, 'thread thr-stuck already has a live local writer')
        return
      }
      ok({ thread: { id: tid } })
      return
    }
    if (tid === 'thr-auth-fail') {
      err(-32001, 'authentication required: sign in again')
      return
    }
    ok({ thread: { id: tid } })
    return
  }
  if (m.method === 'thread/start') {
    ok({ thread: { id: 'mod-thr-' + (++seq) }, model: 'gpt-6-p1' })
    return
  }
  if (m.method === 'thread/settings/update') {
    if (m.params?.model === 'bogus-model') {
      err(-32602, 'Invalid model: bogus-model')
      return
    }
    if (m.params?.model === 'internal-err-model') {
      err(-32603, 'internal storage failure')
      return
    }
    ok({})
    return
  }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const txt = (m.params.input?.[0]?.text ?? '')
    const turnId = 'mod-turn-' + (++seq)
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })

    if (txt === 'MCP_APPROVE') {
      const r1 = await ask('mcpServer/elicitation/request', {
        threadId: tid,
        turnId,
        serverName: 'github',
        mode: 'form',
        message: 'Run github.create_issue?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'create_issue', persist: ['session'] },
      })
      log('mcp_elicitation_reply_1', r1)
      const r2 = await ask('mcpServer/elicitation/request', {
        threadId: tid,
        turnId,
        serverName: 'github',
        mode: 'form',
        message: 'Run github.delete_repo?',
        requestedSchema: null,
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'delete_repo' },
      })
      log('mcp_elicitation_reply_2', r2)
    } else if (txt === 'ERROR_NOTICES') {
      out({
        jsonrpc: '2.0',
        method: 'error',
        params: {
          threadId: tid,
          turnId,
          willRetry: false,
          error: {
            message: "The 'gpt-99-removed' model does not exist",
            codexErrorInfo: { modelNotFound: { httpStatusCode: 404 } },
          },
        },
      })
      out({
        jsonrpc: '2.0',
        method: 'error',
        params: {
          threadId: tid,
          turnId,
          willRetry: false,
          error: {
            message: JSON.stringify({ error: { message: "The 'gpt-6.3-astra' model requires a newer version of Codex." } }),
            codexErrorInfo: 'badRequest',
          },
        },
      })
    }
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) ok({})
})
`,
    'utf8',
  )
  chmodSync(fakeModern, 0o755)

  const adapter = createCodexAdapter({ command: fakeModern }, { serverIdleStopMs: 5_000 })
  try {
    // 1. detect() gets 0.174.0 -> spawn injects `-c thread_unload_delay_secs=0` and drops `--listen stdio://`
    const det = await adapter.detect()
    assert.equal(det.version, '0.174.0')
    assert.equal(det.compatStatus, 'supported')

    // 2. Paginated model/list + config/read { cwd } + serviceTiers/additionalSpeedTiers tolerance
    const s0 = await adapter.open({ sessionId: 's-mod-0', cwd: dir })
    const cat = await adapter.catalog!()
    assert.deepEqual(cat.models.map((m) => m.id), ['gpt-6-p1', 'gpt-6-p2'])

    // 3. configure() honesty: explicit invalid model surfaces E_MODEL_UNSUPPORTED (never swallowed),
    //    while unexpected internal errors still return { hotSwitched: false } without lying
    const evs0: SessionEventDraft[] = []
    s0.onEvent((e) => evs0.push(e))
    await assert.rejects(
      adapter.configure!({ sessionId: 's-mod-0', model: 'bogus-model' }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_MODEL_UNSUPPORTED',
    )
    assert.equal(evs0.some((e) => e.kind === 'model' && (e as any).model === 'bogus-model'), false)
    const internalCfg = (await adapter.configure!({ sessionId: 's-mod-0', model: 'internal-err-model' })) as { hotSwitched?: boolean }
    assert.equal(internalCfg.hotSwitched, false)
    assert.equal(evs0.some((e) => e.kind === 'model' && (e as any).model === 'internal-err-model'), false)

    // 4. User-session mcpServer/elicitation/request with codex_approval_kind === 'mcp_tool_call'
    const mcpP = s0.prompt('11111111-1111-4111-8111-111111111112', 'MCP_APPROVE')
    await waitFor(() => evs0.filter((e) => e.kind === 'app_request').length >= 1, 4_000, 'mcp req 1')
    const req1 = evs0.filter((e) => e.kind === 'app_request')[0] as Extract<SessionEventDraft, { kind: 'app_request' }>
    assert.deepEqual(req1.options?.map((o) => o.id), ['accept', 'acceptForSession', 'cancel'])
    await s0.answer(req1.requestId, { decision: 'allow_always' })

    await waitFor(() => evs0.filter((e) => e.kind === 'app_request').length >= 2, 4_000, 'mcp req 2')
    const req2 = evs0.filter((e) => e.kind === 'app_request')[1] as Extract<SessionEventDraft, { kind: 'app_request' }>
    assert.deepEqual(req2.options?.map((o) => o.id), ['accept', 'cancel'])
    await s0.answer(req2.requestId, { decision: 'deny' })
    await mcpP
    await waitFor(() => evs0.some((e) => e.kind === 'turn_ended'), 4_000, 'mcp turn ended')

    // 5. method === 'error' notifications (object codexErrorInfo modelNotFound + string codexErrorInfo cliTooOld)
    const beforeErr = evs0.length
    await s0.prompt('11111111-1111-4111-8111-111111111113', 'ERROR_NOTICES')
    await waitFor(() => evs0.slice(beforeErr).some((e) => e.kind === 'turn_ended'), 4_000, 'error notices turn')
    const errSlice = evs0.slice(beforeErr)
    assert.ok(errSlice.some((e) => e.kind === 'notice' && (e as any).code === 'E_MODEL_UNSUPPORTED'))
    const cliOldNotice = errSlice.find((e) => e.kind === 'notice' && (e as any).code === 'E_CLI_VERSION_UNSUPPORTED') as Extract<SessionEventDraft, { kind: 'notice' }> | undefined
    assert.ok(cliOldNotice, 'requires a newer version of Codex must emit E_CLI_VERSION_UNSUPPORTED notice')
    assert.match(cliOldNotice!.text ?? '', /gpt-6\.3-astra/)
    for (const e of evs0) assert.equal(SessionEventDraftSchema.safeParse(e).success, true, `valid draft: ${e.kind}`)

    // 6. thread/resume recovery ladder:
    // 6a) Archived -> thread/unarchive + retry (and omits model + passes excludeTurns: true)
    const sArch = await adapter.open({ sessionId: 's-arch', cwd: dir, engineRef: 'thr-archived' })
    assert.equal(sArch.engineRef(), 'thr-archived')
    await sArch.close()

    // 6b) Transient closing -> backoff retries and succeeds
    const sClose = await adapter.open({ sessionId: 's-close', cwd: dir, engineRef: 'thr-closing' })
    assert.equal(sClose.engineRef(), 'thr-closing')
    await sClose.close()

    // 6c) Stuck live local writer (-32603) -> marks old server outdated, spawns fresh server PID, retries and succeeds!
    const sStuck = await adapter.open({ sessionId: 's-stuck', cwd: dir, engineRef: 'thr-stuck' })
    assert.equal(sStuck.engineRef(), 'thr-stuck')

    // Slash commands on s0 (still pinned to the draining old server!) must keep using s0's peer, not host's new peer!
    const statusRes = await s0.executeCommand!({ command: 'status' })
    assert.equal(statusRes.ok, true)

    // 6d) Non-missing error (auth error) MUST NOT fall back to fresh thread/start (must rethrow!)
    const startCountBeforeAuth = readJsonl(logFile).filter((c) => c.method === 'thread/start').length
    await assert.rejects(
      adapter.open({ sessionId: 's-auth-fail', cwd: dir, engineRef: 'thr-auth-fail' }),
      /authentication required/i,
    )
    const startCountAfterAuth = readJsonl(logFile).filter((c) => c.method === 'thread/start').length
    assert.equal(startCountAfterAuth, startCountBeforeAuth, 'non-missing resume error must NEVER silently wipe conversation with thread/start')

    await sStuck.close()
    await s0.close()

    const calls = readJsonl(logFile)
    const argvs = calls.filter((c) => c.method === 'argv').map((c) => c.params as string[])
    assert.ok(argvs.length >= 2, 'stuck local writer rotated onto a fresh server process')
    assert.ok(argvs[0]!.includes('thread_unload_delay_secs=0'), 'modern >=0.154.0 injects -c thread_unload_delay_secs=0')
    assert.equal(argvs[0]!.includes('--listen'), false)

    const cfgRead = calls.find((c) => c.method === 'config/read')
    assert.equal(cfgRead?.params?.cwd, dir, 'config/read receives { cwd }')

    const archResume = calls.find((c) => c.method === 'thread/resume' && c.params?.threadId === 'thr-archived')
    assert.equal(archResume?.params?.excludeTurns, true)
    assert.equal(archResume?.params?.model, undefined, 'thread/resume omits model unless explicitly overridden')
    assert.ok(calls.some((c) => c.method === 'thread/unarchive' && c.params?.threadId === 'thr-archived'))

    const stuckCalls = calls.filter((c) => c.method === 'thread/resume' && c.params?.threadId === 'thr-stuck')
    assert.equal(stuckCalls.length, 2)
    assert.notEqual(stuckCalls[0]!.pid, stuckCalls[1]!.pid, 'stuck local writer retry must run on a new server PID')

    const r1 = calls.find((c) => c.method === 'mcp_elicitation_reply_1')?.params
    assert.deepEqual(r1, { action: 'accept', content: null, _meta: { persist: 'session' } })
    const r2 = calls.find((c) => c.method === 'mcp_elicitation_reply_2')?.params
    assert.deepEqual(r2, { action: 'cancel', content: null, _meta: { codex_approval_cancellation_reason: 'user' } })
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 5. Multi-host shared-pool routing, binary upgrade draining + cache reset, JsonRpcFrameSizeError halving, profiles

test('Codex shared pool: multi-host onRequest routing, binary-upgrade draining + cache reset + noFeatures recovery, frame-size halving, and profile versionRules', async () => {
  const dir = makeTmp('pool-mv-')
  try {
    // 5a) Multi-host shared-pool onRequest routing (Host A + Host B share 1 pool server; Host B's approval is NOT hijacked by Host A!)
    const multiBin = join(dir, 'codex-multi.mjs')
    const multiLog = join(dir, 'multi.jsonl')
    writeFileSync(
      multiBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
let reqId = 100
const pending = new Map()
createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && !m.method) {
    const fn = pending.get(m.id); if (fn) { pending.delete(m.id); fn(m.result) }
    return
  }
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  if (m.method === 'initialize') { ok({ userAgent: 'codex_cli_rs/0.175.0' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start') { ok({ thread: { id: 'mh-thr-' + (++seq) } }); return }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const turnId = 'mh-turn-' + (++seq)
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    const ans = await new Promise((resolve) => {
      const id = ++reqId; pending.set(id, resolve)
      out({ jsonrpc: '2.0', id, method: 'item/commandExecution/requestApproval', params: { threadId: tid, turnId, itemId: 'c-' + tid, command: 'echo ok' } })
    })
    appendFileSync(${JSON.stringify(multiLog)}, JSON.stringify({ tid, ans }) + '\\n')
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) ok({})
})
`,
      'utf8',
    )
    chmodSync(multiBin, 0o755)

    const sharedPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const adapterA = createCodexAdapter({ command: multiBin }, { pool: sharedPool })
    const adapterB = createCodexAdapter({ command: multiBin }, { pool: sharedPool })
    try {
      const sA = await adapterA.open({ sessionId: 'ses-A', cwd: dir })
      const sB = await adapterB.open({ sessionId: 'ses-B', cwd: dir })
      assert.equal(sharedPool.activeServerCount, 1, 'both adapters share 1 server')

      const evsA: SessionEventDraft[] = []
      const evsB: SessionEventDraft[] = []
      sA.onEvent((e) => evsA.push(e))
      sB.onEvent((e) => evsB.push(e))

      const pB = sB.prompt('11111111-1111-4111-8111-111111111120', 'trigger on B')
      await waitFor(() => evsB.some((e) => e.kind === 'app_request'), 4_000, 'Host B receives its own approval')
      assert.equal(evsA.some((e) => e.kind === 'app_request'), false, 'Host A must not steal Host B approval')
      const reqB = evsB.find((e) => e.kind === 'app_request') as Extract<SessionEventDraft, { kind: 'app_request' }>
      await sB.answer(reqB.requestId, { decision: 'allow_once' })
      await pB
      await waitFor(() => evsB.some((e) => e.kind === 'turn_ended'), 4_000, 'B turn finished')

      const logRows = readJsonl(multiLog)
      assert.equal(logRows[0]?.ans?.decision, 'accept', 'Host B approval decision reached Codex intact')
      await sA.close()
      await sB.close()
    } finally {
      await adapterA.dispose()
      await adapterB.dispose()
      await sharedPool.disposeAll()
    }

    // 5b) In-place binary upgrade: drains old server gracefully without killing active session,
    //     clears skillsListSupported & noFeaturesKeys, and spawns fresh server on upgraded binary!
    const upgBin = join(dir, 'codex-upgrade.mjs')
    const upgLog = join(dir, 'upgrade.jsonl')
    const writeBinaryVersion = (ver: string, rejectFeatures: boolean, supportSkills: boolean) => {
      writeFileSync(
        upgBin,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('codex-cli ${ver}\\n'); process.exit(0) }
appendFileSync(${JSON.stringify(upgLog)}, JSON.stringify({ pid: process.pid, ver: '${ver}', args }) + '\\n')
if (${String(rejectFeatures)} && args.some((a) => a.includes('default_mode_request_user_input'))) {
  process.stderr.write('unknown config key features.default_mode_request_user_input\\n')
  process.exit(2)
}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  const err = (code, message) => out({ jsonrpc: '2.0', id: m.id, error: { code, message } })
  if (m.method === 'initialize') { ok({ userAgent: 'codex_cli_rs/${ver}' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'skills/list') {
    if (!${String(supportSkills)}) { err(-32601, 'method not found'); return }
    ok({ data: [{ skills: [{ name: 'upgraded-skill', description: 'Available after upgrade', path: '/tmp/s.md' }] }] })
    return
  }
  if (m.method === 'thread/start') { ok({ thread: { id: 'upg-${ver}-' + (++seq) } }); return }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const turnId = 't-' + (++seq)
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'a-' + seq, type: 'agentMessage', text: 'from-${ver}' } } })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) ok({})
})
`,
        'utf8',
      )
      chmodSync(upgBin, 0o755)
    }

    writeBinaryVersion('0.170.0', true, false)
    const upgPool = new CodexSharedServerPool({
      idleStopMs: 5_000,
      featureArgs: ['-c', 'features.default_mode_request_user_input=true'],
    })
    const upgAdapter = createCodexAdapter({ command: upgBin }, { pool: upgPool })
    let capChangedCount = 0
    upgAdapter.onCapabilitiesChanged?.(() => { capChangedCount++ })
    try {
      await upgAdapter.detect()
      assert.equal(upgAdapter.version?.(), '0.170.0')
      const s1 = await upgAdapter.open({ sessionId: 'upg-s1', cwd: dir })
      const cmdsBefore = await upgAdapter.listCommands!({ cwd: dir })
      assert.equal(cmdsBefore.commands.some((c) => c.name === 'upgraded-skill'), false, 'v0.170.0 lacks skills/list')

      // Upgrade binary in-place to 0.176.0 (now supports features + skills/list); bump mtime to ensure distinct stat even on coarse FS
      writeBinaryVersion('0.176.0', false, true)
      const future = new Date(Date.now() + 5_000)
      utimesSync(upgBin, future, future)

      await upgAdapter.refreshVersion!()
      assert.equal(upgAdapter.version?.(), '0.176.0')
      assert.ok(capChangedCount >= 1, 'refreshVersion must emit onCapabilitiesChanged on version change')

      // s1 on the draining old server MUST still finish turns undisturbed!
      const evs1: SessionEventDraft[] = []
      s1.onEvent((e) => evs1.push(e))
      await s1.prompt('11111111-1111-4111-8111-111111111130', 'still alive')
      await waitFor(() => evs1.some((e) => e.kind === 'turn_ended'), 4_000, 's1 finishes on draining server')
      assert.ok(evs1.some((e) => e.kind === 'text_delta' && (e as any).text === 'from-0.170.0'))

      // New session s2 spawns on upgraded 0.176.0 binary with featureArgs re-enabled AND skillsListSupported reset!
      const s2 = await upgAdapter.open({ sessionId: 'upg-s2', cwd: dir })
      assert.equal(upgPool.activeServerCount, 2, 'old draining server + fresh upgraded server coexist while s1 is leased')
      const cmdsAfter = await upgAdapter.listCommands!({ cwd: dir })
      assert.equal(cmdsAfter.commands.some((c) => c.name === 'upgraded-skill'), true, 'cache reset allows upgraded skills/list to succeed')

      // Closing s1 reaps the draining old server immediately while s2 stays alive!
      await s1.close()
      await waitFor(() => upgPool.activeServerCount === 1, 3_000, 'draining old server stopped after s1 closed')

      const spawns = readJsonl(upgLog)
      const v176Spawn = spawns.find((r) => r.ver === '0.176.0')
      assert.ok(v176Spawn, 'spawned 0.176.0 binary')
      assert.ok((v176Spawn!.args as string[]).some((a) => a.includes('default_mode_request_user_input=true')), 'noFeaturesKeys un-poisoned on binary fingerprint upgrade')

      await s2.close()
    } finally {
      await upgAdapter.dispose()
      await upgPool.disposeAll()
    }

    // 5c) JsonRpcFrameSizeError page-size halving in listPersistedCompletedTurns during historical fork!
    const bigFrameBin = join(dir, 'codex-bigframe.mjs')
    const bigFrameLog = join(dir, 'bigframe.jsonl')
    writeFileSync(
      bigFrameBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const turns = Array.from({ length: 4 }, (_, i) => ({
  id: '01937c8b-4a20-7000-8000-00000000000' + (i + 1),
  status: 'completed',
  startedAt: 1733000000 + i * 10,
  completedAt: 1733000001 + i * 10,
  summary: 'X'.repeat(600),
}))
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  if (m.method === 'initialize') { ok({ userAgent: 'codex_cli_rs/0.175.0' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/resume') { ok({ thread: { id: m.params.threadId } }); return }
  if (m.method === 'thread/turns/list') {
    const limit = Number(m.params?.limit ?? 100)
    const offset = Number(m.params?.cursor ?? 0)
    appendFileSync(${JSON.stringify(bigFrameLog)}, JSON.stringify({ limit, offset, itemsView: m.params?.itemsView }) + '\\n')
    const slice = turns.slice(offset, offset + limit)
    // For limit > 2, emit a >2048-char oversized frame so wireLines triggers JsonRpcFrameSizeError!
    const pad = limit > 2 ? 'P'.repeat(4000) : ''
    const nextCursor = offset + slice.length < turns.length ? String(offset + slice.length) : null
    ok({ data: slice.map((t) => ({ ...t, pad })), nextCursor })
    return
  }
  if (m.method === 'thread/fork') {
    appendFileSync(${JSON.stringify(bigFrameLog)}, JSON.stringify({ forkLastTurnId: m.params?.lastTurnId }) + '\\n')
    ok({ thread: { id: 'fork-halved-1' } })
    return
  }
  if (m.id !== undefined) ok({})
})
`,
      'utf8',
    )
    chmodSync(bigFrameBin, 0o755)

    const smallLinePool = new CodexSharedServerPool({ idleStopMs: 5_000, maxLineChars: 2_500 })
    const bigAdapter = createCodexAdapter({ command: bigFrameBin }, { pool: smallLinePool })
    try {
      const ses = await bigAdapter.open({ sessionId: 'ses-big', cwd: dir, engineRef: 'thr-big' })
      const res = await ses.fork!('last_turn_end', { upToTurn: 2, totalCompletedTurns: 4, historicalCut: true })
      assert.equal(res.forkRef, 'fork-halved-1')
      const rows = readJsonl(bigFrameLog)
      const listLimits = rows.filter((r) => typeof r.limit === 'number').map((r) => r.limit as number)
      assert.equal(listLimits[0], 100)
      assert.ok(listLimits.includes(50) && listLimits.includes(25) && listLimits.includes(1), `expected page-size halving ladder, got ${JSON.stringify(listLimits)}`)
      assert.equal(rows.find((r) => r.itemsView)?.itemsView, 'summary')
      assert.equal(rows.find((r) => r.forkLastTurnId)?.forkLastTurnId, '01937c8b-4a20-7000-8000-000000000002')
      await ses.close()
    } finally {
      await bigAdapter.dispose()
      await smallLinePool.disposeAll()
    }

    // 5d) AgentProfileConfig versionRules + SSH exit 255 does NOT poison noFeaturesKeys
    const profLog = join(dir, 'prof.jsonl')
    const profBin = join(dir, 'codex-prof.mjs')
    writeFileSync(
      profBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('codex-cli 0.175.0\\n'); process.exit(0) }
appendFileSync(${JSON.stringify(profLog)}, JSON.stringify({ args, ruleEnv: process.env.RULE_APPLIED ?? null }) + '\\n')
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-prof' } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(profBin, 0o755)

    const profAdapter = createCodexAdapter(
      { command: profBin },
      {
        profile: {
          id: 'codex',
          extraArgs: ['-c', 'base_opt=1'],
          fullModeArgs: ['-c', 'full_opt=1'],
          versionRules: [
            { whenVersion: '>=0.170.0', extraArgs: ['-c', 'modern_opt=1'], env: { RULE_APPLIED: 'yes-0175' } },
          ],
        },
      },
    )
    try {
      await profAdapter.detect()
      const s = await profAdapter.open({ sessionId: 'ses-prof', cwd: dir, mode: 'full' })
      await s.close()
      const row = readJsonl(profLog)[0]!
      const args = row.args as string[]
      assert.ok(args.includes('base_opt=1'))
      assert.ok(args.includes('modern_opt=1'))
      assert.ok(args.includes('full_opt=1'))
      assert.equal(row.ruleEnv, 'yes-0175')
    } finally {
      await profAdapter.dispose()
    }

    // 5e) Remote SSH exit 255 must NOT poison noFeaturesKeys, and remote non-zero --version must NOT set version
    let sshDropFirst = true
    const sshSpawnArgs: string[][] = []
    const fakeRemote: RemoteSpawnTransport = {
      id: 'ssh-test-host',
      label: 'ssh-test-host',
      which: async () => profBin,
      exec: async () => ({ code: 255, stdout: '', stderr: 'ssh: connect to host timed out\n' }),
      spawn: ({ command, args, env }) => {
        sshSpawnArgs.push([...args])
        if (sshDropFirst) {
          sshDropFirst = false
          return spawnSupervisedProcess({
            command: process.execPath,
            args: ['-e', 'process.stderr.write("Connection reset\\n"); process.exit(255)'],
            cwd: dir,
            env: process.env,
            direct: true,
          })
        }
        return spawnSupervisedProcess({ command, args, cwd: dir, env: { ...process.env, ...(env ?? {}) }, direct: true })
      },
    }
    const remoteAdapter = createCodexAdapter({ command: 'codex' }, { remote: fakeRemote })
    try {
      const rDet = await remoteAdapter.detect()
      assert.equal(rDet.found, true)
      assert.equal(rDet.version, undefined, 'remote non-zero --version must NOT return stderr as version')
      await assert.rejects(remoteAdapter.open({ sessionId: 'rem-1', cwd: dir }), /exit 255/)
      // Second attempt after transient SSH drop MUST still include featureArgs (not poisoned!)
      const sRem = await remoteAdapter.open({ sessionId: 'rem-2', cwd: dir })
      assert.equal(sRem.engineRef(), 'thr-prof')
      assert.equal(sshSpawnArgs.length, 2)
      assert.ok(sshSpawnArgs[1]!.some((a) => a.includes('default_mode_request_user_input=true')), 'SSH exit 255 must NOT poison noFeaturesKeys')
      await sRem.close()
    } finally {
      await remoteAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


// ── 6. Round 2 [R3 P0-1]: Shared-pool survival when another host closes or external-pool adapter disposes ──────

test('Round 2 [R3 P0-1]: closing rotated Bot host or disposing sibling adapter NEVER kills other active sessions on shared pool', async () => {
  const dir = makeTmp('p0-pool-')
  const bin = join(dir, 'codex-shared-live.mjs')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.175.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  if (m.method === 'initialize') { ok({ userAgent: 'codex_cli_rs/0.175.0' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start') { ok({ thread: { id: 'thr-' + (++seq) } }); return }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const turnId = 'turn-' + (++seq)
    const text = String(m.params.input?.[0]?.text ?? '')
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    setTimeout(() => {
      out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'm-' + seq, type: 'agentMessage', text: 'alive:' + text } } })
      out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    }, 30)
    return
  }
  if (m.id !== undefined) ok({})
})
`,
    'utf8',
  )
  chmodSync(bin, 0o755)

  // 6a) External sharedPool: disposing Adapter A leaves Adapter B's active session completely alive!
  const sharedPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
  const adapterA = createCodexAdapter({ command: bin }, { pool: sharedPool })
  const adapterB = createCodexAdapter({ command: bin }, { pool: sharedPool })
  try {
    const sA = await adapterA.open({ sessionId: 'p0-ses-A', cwd: dir })
    const sB = await adapterB.open({ sessionId: 'p0-ses-B', cwd: dir })
    assert.equal(sharedPool.activeServerCount, 1)

    const evsB: SessionEventDraft[] = []
    sB.onEvent((e) => evsB.push(e))

    // Dispose Adapter A while Adapter B's session is active (external pool must NOT be SIGKILLed!).
    await adapterA.dispose()
    assert.equal(sA.state(), 'closed')
    assert.equal(sB.state(), 'idle', 'Adapter B session must stay alive after Adapter A disposes')
    assert.equal(sharedPool.activeServerCount, 1, 'shared pool server must stay alive for Adapter B')

    await sB.prompt('11111111-1111-4111-8111-111111111201', 'still-running-B')
    await waitFor(() => evsB.some((e) => e.kind === 'turn_ended'), 4_000, 'sB completes turn after adapterA.dispose()')
    assert.ok(evsB.some((e) => e.kind === 'text_delta' && (e as any).text === 'alive:still-running-B'))
    assert.equal(evsB.some((e) => e.kind === 'exited'), false)
    await sB.close()
  } finally {
    await adapterB.dispose()
    await sharedPool.disposeAll()
  }

  // 6b) Single adapter: rotating an isolated Bot host (oldBotHost.close()) leaves user host session alive!
  const dataDir = join(dir, 'bot-data')
  const fakeHome = join(dir, 'fake-home')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(fakeHome, { recursive: true })
  const ownedAdapter = createCodexAdapter({ command: bin }, { serverIdleStopMs: 5_000 })
  try {
    const userSes = await ownedAdapter.open({ sessionId: 'p0-user', cwd: dir })
    const userEvs: SessionEventDraft[] = []
    userSes.onEvent((e) => userEvs.push(e))

    const rt1 = materializeBotExecutorSandbox({
      dataDir,
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot_rotate',
        botKind: 'project',
        executorEngine: 'codex',
        botToken: 'tok_rotate_v1_secret',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_rotate/mcp',
        expectedTools: [],
        expectedMemoryTools: [],
        isolated: true,
        strictMcp: true,
        permissionMode: 'full',
      },
      parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHome },
    })
    const botSes1 = await ownedAdapter.open({ sessionId: 'p0-bot-1', cwd: dir, botRuntime: rt1 })

    // Rotate Bot token -> triggers oldBotHost.close() on the adapter's internal pool!
    const rt2 = materializeBotExecutorSandbox({
      dataDir,
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot_rotate',
        botKind: 'project',
        executorEngine: 'codex',
        botToken: 'tok_rotate_v2_secret',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_rotate/mcp',
        expectedTools: [],
        expectedMemoryTools: [],
        isolated: true,
        strictMcp: true,
        permissionMode: 'write',
      },
      parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHome },
    })
    const botSes2 = await ownedAdapter.open({ sessionId: 'p0-bot-2', cwd: dir, botRuntime: rt2 })

    // User session MUST still be alive and complete its turn cleanly!
    assert.equal(userSes.state(), 'idle', 'user session must NOT be killed by rotated botHost.close()')
    await userSes.prompt('11111111-1111-4111-8111-111111111202', 'user-survives-bot-rotation')
    await waitFor(() => userEvs.some((e) => e.kind === 'turn_ended'), 4_000, 'user session finishes turn after bot rotation')
    assert.ok(userEvs.some((e) => e.kind === 'text_delta' && (e as any).text === 'alive:user-survives-bot-rotation'))
    assert.equal(userEvs.some((e) => e.kind === 'exited'), false)

    await botSes1.close()
    await botSes2.close()
    await userSes.close()
  } finally {
    await ownedAdapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 7. Round 2 [R3 P1-1, P1-2, P1-12, P2-1, P2-2]: Pool unclaimed refusal, noFeatures non-poison, cold unload arg, init 3rd tier & exit respawn, disposeGen ──

test('Round 2 [R3 P1-1/P1-2/P1-12/P2-1/P2-2]: pool unclaimed refusal, transient noFeatures non-poisoning, cold thread_unload_delay_secs, 3rd init fallback + exit respawn, disposeAll remote race', async () => {
  const dir = makeTmp('pool-r2-')
  try {
    // 7a) [R3 P1-1] Late unclaimed approval on a warm shared pool receives `{ decision: 'decline' }` (NOT -32601!)
    const unclaimedLog = join(dir, 'unclaimed.jsonl')
    const unclaimedBin = join(dir, 'codex-unclaimed.mjs')
    writeFileSync(
      unclaimedBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && !m.method) {
    appendFileSync(${JSON.stringify(unclaimedLog)}, JSON.stringify(m) + '\\n')
    return
  }
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'trigger/unclaimed') {
    out({ jsonrpc: '2.0', id: 701, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr-unknown-gone', itemId: 'i1', command: 'echo late' } })
    out({ jsonrpc: '2.0', id: 702, method: 'mcpServer/elicitation/request', params: { threadId: 'thr-unknown-gone', serverName: 'gh' } })
    out({ jsonrpc: '2.0', id: m.id, result: { sent: true } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(unclaimedBin, 0o755)
    const unclaimedPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    try {
      const srv = await unclaimedPool.acquire(
        { command: unclaimedBin },
        { onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined },
      )
      await srv.rpc.request('trigger/unclaimed', {}, { timeout: 5_000 })
      await waitFor(() => {
        try { return readJsonl(unclaimedLog).length >= 2 } catch { return false }
      }, 3_000, 'unclaimed replies recorded')
      const replies = readJsonl(unclaimedLog)
      const r701 = replies.find((r) => r.id === 701)
      const r702 = replies.find((r) => r.id === 702)
      assert.equal(r701?.error, undefined, 'unclaimed approval must NOT return JSON-RPC -32601 error')
      assert.deepEqual(r701?.result, { decision: 'decline' })
      assert.equal(r702?.error, undefined)
      assert.deepEqual(r702?.result, { action: 'decline', content: null, _meta: null })
    } finally {
      await unclaimedPool.disposeAll()
    }

    // 7b) [R3 P1-2] Transient startup failure (both attempts fail) does NOT poison noFeaturesKeys
    const transientState = join(dir, 'transient-state.json')
    const transientLog = join(dir, 'transient.jsonl')
    writeFileSync(transientState, JSON.stringify({ failRemaining: 2 }))
    const transientBin = join(dir, 'codex-transient.mjs')
    writeFileSync(
      transientBin,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(transientLog)}, JSON.stringify(args) + '\\n')
const st = JSON.parse(readFileSync(${JSON.stringify(transientState)}, 'utf8'))
if (st.failRemaining > 0) {
  st.failRemaining -= 1
  writeFileSync(${JSON.stringify(transientState)}, JSON.stringify(st))
  process.stderr.write('transient startup failure\\n')
  process.exit(1)
}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(transientBin, 0o755)
    const transientPool = new CodexSharedServerPool({
      idleStopMs: 5_000,
      featureArgs: ['-c', 'features.default_mode_request_user_input=true'],
    })
    try {
      const h = { onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined }
      await assert.rejects(transientPool.acquire({ command: transientBin }, h), /transient startup failure/)
      // Now the binary is healthy: subsequent acquire MUST STILL pass featureArgs (noFeaturesKeys was NOT poisoned!)
      const healthy = await transientPool.acquire({ command: transientBin }, h)
      assert.equal(healthy.exited, false)
      const allArgvs = readJsonl(transientLog) as unknown as string[][]
      assert.equal(allArgvs.length, 3, '2 failed attempts + 1 healthy spawn')
      assert.ok(allArgvs[2]!.some((a) => a.includes('default_mode_request_user_input=true')), 'noFeaturesKeys must NOT be poisoned when retry fails')
    } finally {
      await transientPool.disposeAll()
    }

    // 7c) [R3 P1-12] Cold open() BEFORE detect() on 0.174.0 injects `-c thread_unload_delay_secs=0` on the VERY FIRST spawn + expanded MISSING_APP_SERVER_RE
    const coldLog = join(dir, 'cold.jsonl')
    const coldBin = join(dir, 'codex-cold174.mjs')
    writeFileSync(
      coldBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('codex-cli 0.174.0\\n'); process.exit(0) }
appendFileSync(${JSON.stringify(coldLog)}, JSON.stringify(args) + '\\n')
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.174.0' } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-cold-1' } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(coldBin, 0o755)
    const coldAdapter = createCodexAdapter({ command: coldBin })
    try {
      // Deliberately DO NOT call coldAdapter.detect() before open()!
      const s = await coldAdapter.open({ sessionId: 's-cold-1', cwd: dir })
      assert.equal(s.engineRef(), 'thr-cold-1')
      const argvs = readJsonl(coldLog) as unknown as string[][]
      assert.equal(argvs.length, 1)
      assert.ok(argvs[0]!.includes('thread_unload_delay_secs=0'), `cold open() must inject thread_unload_delay_secs=0, got ${JSON.stringify(argvs[0])}`)
      await s.close()
    } finally {
      await coldAdapter.dispose()
    }

    // Expanded MISSING_APP_SERVER_RE: "unexpected argument 'app-server'" and "unknown command: app-server"
    for (const [idx, msg] of [[1, "error: unexpected argument 'app-server' found"], [2, "error: unknown command 'app-server'"]] as const) {
      const missingBin = join(dir, `codex-missing-${idx}.mjs`)
      writeFileSync(
        missingBin,
        `#!/usr/bin/env node
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.50.0\\n'); process.exit(0) }
process.stderr.write(${JSON.stringify(msg + '\n')})
process.exit(2)
`,
        'utf8',
      )
      chmodSync(missingBin, 0o755)
      const a = createCodexAdapter({ command: missingBin })
      try {
        await assert.rejects(
          a.open({ sessionId: `s-miss-${idx}`, cwd: dir }),
          (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED',
        )
      } finally {
        await a.dispose()
      }
    }

    // 7d) [R3 P2-2] Strict CLI exiting immediately on initialize -32602 respawns and reaches 3rd minimal tier omitting capabilities!
    const initLog = join(dir, 'init-3tier.jsonl')
    const initBin = join(dir, 'codex-init3.mjs')
    writeFileSync(
      initBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    appendFileSync(${JSON.stringify(initLog)}, JSON.stringify({ pid: process.pid, params: m.params }) + '\\n')
    if (m.params && 'capabilities' in m.params) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown field capabilities' } })
      // Exit immediately on invalid initialize params!
      process.exit(1)
    }
    out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.120.0' } })
    return
  }
  if (m.method === 'initialized') return
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(initBin, 0o755)
    const initPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    try {
      const srv = await initPool.acquire(
        { command: initBin },
        { onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined },
      )
      assert.equal(srv.exited, false)
      assert.equal(srv.cliVersion, '0.120.0')
      const initRows = readJsonl(initLog)
      assert.equal(initRows.length, 3, 'respawned across tiers 0 -> 1 -> 2')
      assert.deepEqual(initRows[2]!.params, { clientInfo: { name: 'anywhereai-node', version: '1' } })
    } finally {
      await initPool.disposeAll()
    }

    // 7e) [R3 P2-1] disposeAll() cancels in-flight remote which() spawn cleanly (zero leaked remote spawn!)
    let releaseWhich!: (v: string) => void
    let remoteSpawnCalls = 0
    const slowRemote: RemoteSpawnTransport = {
      id: 'ssh-slow-which',
      label: 'ssh-slow-which',
      which: () => new Promise<string>((r) => { releaseWhich = r }),
      exec: async () => ({ code: 0, stdout: 'codex-cli 0.175.0\n', stderr: '' }),
      spawn: ({ command, args, env }) => {
        remoteSpawnCalls += 1
        return spawnSupervisedProcess({ command, args, cwd: dir, env: { ...process.env, ...(env ?? {}) }, direct: true })
      },
    }
    const disposeRacePool = new CodexSharedServerPool({ idleStopMs: 5_000, remote: slowRemote })
    const acquirePromise = disposeRacePool.acquire(
      { command: 'codex' },
      { onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined },
    )
    await new Promise((r) => setTimeout(r, 20))
    await disposeRacePool.disposeAll()
    releaseWhich(coldBin)
    await assert.rejects(acquirePromise, /disposed/)
    assert.equal(remoteSpawnCalls, 0, 'remote spawn MUST NOT execute after pool.disposeAll()')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 8. Round 2 [R3 P1-3, P1-4, P1-8]: thread/start lease cleanup + devInstructions, resume ladder, pagination ──

test('Round 2 [R3 P1-3/P1-4/P1-8]: failed thread/start releases lease, legacy developerInstructions fallback, narrow MISSING_ROLLOUT_RE, generic -32602 excludeTurns, stuck-writer crash survival, pagination recovery & dedup', async () => {
  const dir = makeTmp('r2-lifecycle-')
  const logFile = join(dir, 'lifecycle.jsonl')
  const stateFile = join(dir, 'lifecycle-state.json')
  writeFileSync(stateFile, JSON.stringify({ stuckOnce: false, failStart: true, midPageFail: true }))
  const fakeBin = join(dir, 'codex-r2-lifecycle.mjs')
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(logFile)}
const STATE = ${JSON.stringify(stateFile)}
const log = (method, params) => appendFileSync(LOG, JSON.stringify({ pid: process.pid, method, params }) + '\\n')
const readState = () => JSON.parse(readFileSync(STATE, 'utf8'))
const writeState = (s) => writeFileSync(STATE, JSON.stringify(s))
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.174.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
const manyTurns = Array.from({ length: 120 }, (_, i) => ({
  id: '01937c8b-4a20-7000-8000-' + String(i + 1).padStart(12, '0'),
  status: 'completed',
  startedAt: 1733000000 + i * 10,
  completedAt: 1733000001 + i * 10,
}))

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  log(m.method, m.params)
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  const err = (code, message) => out({ jsonrpc: '2.0', id: m.id, error: { code, message } })

  if (m.method === 'initialize') { ok({ userAgent: 'codex_cli_rs/0.174.0' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start') {
    const st = readState()
    if (st.failStart) {
      // Fail BOTH primary and fallback thread/start to verify lease release!
      err(-32602, 'Invalid params: fatal start error')
      return
    }
    if (m.params && ('threadSource' in m.params || 'developerInstructions' in m.params)) {
      err(-32602, 'Invalid params')
      return
    }
    ok({ thread: { id: 'thr-legacy-' + (++seq) } })
    return
  }
  if (m.method === 'thread/resume') {
    const tid = m.params?.threadId
    if (tid === 'thr-model-not-found') { err(-32600, "Model 'gpt-5' not found"); return }
    if (tid === 'thr-dir-missing') { err(-32600, 'directory /foo does not exist'); return }
    if (tid === 'thr-method-not-found') { err(-32601, 'method not found'); return }
    if (tid === 'thr-generic-32602') {
      if (m.params?.excludeTurns !== undefined) {
        err(-32602, 'Invalid params')
        return
      }
      ok({ thread: { id: tid } })
      return
    }
    if (tid === 'thr-stuck-crash') {
      const st = readState()
      if (!st.stuckOnce) {
        st.stuckOnce = true
        writeState(st)
        err(-32603, 'thread thr-stuck-crash already has a live local writer')
        // Immediately crash srv1 right after sending error to trigger the stuck-writer race!
        setTimeout(() => process.exit(1), 5)
        return
      }
      ok({ thread: { id: tid } })
      return
    }
    ok({ thread: { id: tid } })
    return
  }
  if (m.method === 'thread/turns/list') {
    const tid = m.params?.threadId
    const limit = Number(m.params?.limit ?? 100)
    const offset = Number(m.params?.cursor ?? 0)
    if (tid === 'thr-mid-err') {
      if (offset === 0) {
        ok({ data: manyTurns.slice(0, 2), nextCursor: '2' })
      } else {
        err(-32603, 'mid-pagination internal failure')
      }
      return
    }
    if (tid === 'thr-120') {
      const slice = manyTurns.slice(offset, offset + limit)
      // Turn 0 is oversized whenever limit > 1; all remaining turns are small so limit MUST recover upward!
      const pad = offset === 0 && limit > 1 ? 'P'.repeat(4000) : ''
      const nextCursor = offset + slice.length < manyTurns.length ? String(offset + slice.length) : null
      ok({ data: slice.map((t) => ({ ...t, pad })), nextCursor })
      return
    }
    ok({ data: [], nextCursor: null })
    return
  }
  if (m.method === 'thread/read') {
    if (m.params?.threadId === 'thr-mid-err') {
      // Returns turns 0..3; without clearing partial out, turns 0..1 would be duplicated!
      ok({ thread: { turns: manyTurns.slice(0, 4) } })
      return
    }
    ok({ thread: { turns: [] } })
    return
  }
  if (m.method === 'thread/fork') {
    ok({ thread: { id: 'fork-r2-' + (++seq) } })
    return
  }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const turnId = 'turn-' + (++seq)
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'a-' + seq, type: 'agentMessage', text: 'ok-after-stuck' } } })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) ok({})
})
`,
    'utf8',
  )
  chmodSync(fakeBin, 0o755)

  const pool = new CodexSharedServerPool({ idleStopMs: 80, maxLineChars: 2_500 })
  const adapter = createCodexAdapter({ command: fakeBin }, { pool })
  try {
    // 8a) [R3 P1-3] Failed thread/start fallback must release lease cleanly (server reaps after idleStopMs!)
    await assert.rejects(adapter.open({ sessionId: 's-fail-start', cwd: dir, system: 'sys' }), /fatal start error/)
    await waitFor(() => pool.activeServerCount === 0, 2_000, 'failed thread/start must NOT leak pool lease')

    // 8b) [R3 P1-3] Legacy CLI rejecting developerInstructions succeeds with open({ system: '...' })!
    writeFileSync(stateFile, JSON.stringify({ stuckOnce: false, failStart: false }))
    const sLeg = await adapter.open({ sessionId: 's-leg-sys', cwd: dir, system: 'Be helpful.' })
    assert.match(sLeg.engineRef() ?? '', /^thr-legacy-/)
    await sLeg.close()

    // 8c) [R3 P1-4] Non-missing "not found" / "does not exist" errors MUST NOT fall back to fresh thread/start!
    const startsBefore = readJsonl(logFile).filter((c) => c.method === 'thread/start').length
    await assert.rejects(adapter.open({ sessionId: 's-nm-1', cwd: dir, engineRef: 'thr-model-not-found' }), /Model 'gpt-5' not found/)
    await assert.rejects(adapter.open({ sessionId: 's-nm-2', cwd: dir, engineRef: 'thr-dir-missing' }), /directory \/foo does not exist/)
    await assert.rejects(adapter.open({ sessionId: 's-nm-3', cwd: dir, engineRef: 'thr-method-not-found' }), /method not found/)
    const startsAfter = readJsonl(logFile).filter((c) => c.method === 'thread/start').length
    assert.equal(startsAfter, startsBefore, 'non-missing errors must NEVER fall back to thread/start')

    // 8d) [R3 P1-4] Generic -32602 "Invalid params" on thread/resume retries without excludeTurns!
    const sGen = await adapter.open({ sessionId: 's-gen-32602', cwd: dir, engineRef: 'thr-generic-32602' })
    assert.equal(sGen.engineRef(), 'thr-generic-32602')
    await sGen.close()

    // 8e) [R3 P1-4] Stuck-writer recovery when srv1 crashes during respawn returns LIVE session (!dead, zero spurious exited)
    const sStuck = await adapter.open({ sessionId: 's-stuck-crash', cwd: dir, engineRef: 'thr-stuck-crash' })
    assert.equal(sStuck.state(), 'idle', 'session recovered from stuck-writer + srv1 crash MUST remain live')
    const stuckEvs: SessionEventDraft[] = []
    sStuck.onEvent((e) => stuckEvs.push(e))
    assert.equal(stuckEvs.some((e) => e.kind === 'exited'), false, 'must NOT emit spurious exited event during stuck-writer respawn')
    await sStuck.prompt('11111111-1111-4111-8111-111111111210', 'verify live')
    await waitFor(() => stuckEvs.some((e) => e.kind === 'turn_ended'), 4_000, 'recovered stuck session runs turn')
    assert.ok(stuckEvs.some((e) => e.kind === 'text_delta' && (e as any).text === 'ok-after-stuck'))
    await sStuck.close()

    // 8f) [R3 P1-8] Mid-pagination failure resets partial out before thread/read (no duplicate turns!)
    const sMid = await adapter.open({ sessionId: 's-mid-err', cwd: dir, engineRef: 'thr-mid-err' })
    await sMid.fork!('last_turn_end', { upToTurn: 3, totalCompletedTurns: 4, historicalCut: true })
    await sMid.close()
    const forkMidCall = readJsonl(logFile).find((c) => c.method === 'thread/fork' && c.params?.threadId === 'thr-mid-err')
    assert.equal(forkMidCall?.params?.lastTurnId, '01937c8b-4a20-7000-8000-000000000003', 'upToTurn=3 must resolve to turn 3 without page-0 duplication shifting ordinals')

    // 8g) [R3 P1-8] Single oversized turn #0 recovers limit upward so 120-turn history is NOT truncated at 100!
    const s120 = await adapter.open({ sessionId: 's-120', cwd: dir, engineRef: 'thr-120' })
    await s120.fork!('last_turn_end', { upToTurn: 115, totalCompletedTurns: 120, historicalCut: true })
    await s120.close()
    const fork120Call = readJsonl(logFile).find((c) => c.method === 'thread/fork' && c.params?.threadId === 'thr-120')
    assert.equal(fork120Call?.params?.lastTurnId, '01937c8b-4a20-7000-8000-000000000115', '120-turn history must NOT truncate at 100 after single oversized turn')
  } finally {
    await adapter.dispose()
    await pool.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 9. Round 2 [R3 P1-5, P1-6, P1-9, R5 P1-4]: Dynamic shim & remote upgrade invalidation, non-draining modelNotFound, per-server latches ──

test('Round 2 [R3 P1-5/P1-6/P1-9 & R5 P1-4]: dynamic shim & remote detect upgrade clears observedVersion, refreshVersion calls invalidateWhichCache, modelNotFound keeps healthy server alive, per-server latches isolated', async () => {
  const dir = makeTmp('r2-upg-')
  try {
    // 9a) Dynamic shim (`mise/shims/codex`) upgrade: same file stat stamp, different --version output!
    const shimDir = join(dir, '.mise', 'shims')
    mkdirSync(shimDir, { recursive: true })
    const verFile = join(dir, 'shim-version.txt')
    writeFileSync(verFile, '0.135.0', 'utf8')
    const shimBin = join(shimDir, 'codex')
    writeFileSync(
      shimBin,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const ver = readFileSync(${JSON.stringify(verFile)}, 'utf8').trim()
if (process.argv.includes('--version')) { process.stdout.write('codex-cli ' + ver + '\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/' + ver } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'shim-thr-' + ver } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(shimBin, 0o755)

    const shimPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const shimAdapter = createCodexAdapter({ command: shimBin }, { pool: shimPool })
    try {
      // Initial detect() records lastBinFingerprint, open() sets observedVersion='0.135.0' & observedVersionByFp
      const detBefore = await shimAdapter.detect()
      assert.equal(detBefore.version, '0.135.0')
      assert.equal(detBefore.compatStatus, 'too_old')
      const s1 = await shimAdapter.open({ sessionId: 'shim-s1', cwd: dir })
      assert.equal(shimAdapter.version?.(), '0.135.0')
      assert.equal(shimAdapter.compatibility?.()?.status, 'too_old')

      // Switch shimmed version to 0.176.0 WITHOUT touching shimBin's inode/mtime (newStamp === lastBinFingerprint)!
      writeFileSync(verFile, '0.176.0', 'utf8')
      clearCliVersionCaches() // simulate 5s dynamic-shim probe TTL expiry

      // Calling detect() directly (without refreshVersion()) MUST clear observedVersion, drain old server,
      // clear observedVersionByFp, and return consistent { version: '0.176.0', compatStatus: 'supported' }!
      const detAfter = await shimAdapter.detect()
      assert.equal(detAfter.version, '0.176.0')
      assert.equal(detAfter.compatStatus, 'supported', 'detect() must NOT return self-contradictory { version: 0.176.0, compatStatus: too_old }')
      assert.equal(shimAdapter.version?.(), '0.176.0')
      const s2 = await shimAdapter.open({ sessionId: 'shim-s2', cwd: dir })
      assert.equal(s2.engineRef(), 'shim-thr-0.176.0', 'upgraded dynamic shim must drain old server and spawn fresh 0.176.0 server')
      assert.equal(shimPool.activeServerCount, 2, 'old 0.135.0 draining server + new 0.176.0 server coexist while s1 is open')
      await s1.close()
      await s2.close()
    } finally {
      await shimAdapter.dispose()
      await shimPool.disposeAll()
    }

    // 9b) Remote SSH upgrade: detect() clears stale observedVersion + refreshVersion() calls invalidateWhichCache()!
    let remoteVer = '0.135.0'
    let invalidateWhichCalls = 0
    const remoteAdapter = createCodexAdapter(
      { command: 'codex' },
      {
        remote: {
          id: 'ssh-upg-host',
          label: 'ssh-upg-host',
          which: async () => shimBin,
          invalidateWhichCache: () => { invalidateWhichCalls += 1 },
          exec: async () => ({ code: 0, stdout: `codex-cli ${remoteVer}\n`, stderr: '' }),
          spawn: ({ command, args, env }) => {
            writeFileSync(verFile, remoteVer, 'utf8')
            return spawnSupervisedProcess({ command, args, cwd: dir, env: { ...process.env, ...(env ?? {}) }, direct: true })
          },
        },
      },
    )
    try {
      const s1 = await remoteAdapter.open({ sessionId: 'rem-upg-1', cwd: dir })
      assert.equal(remoteAdapter.version?.(), '0.135.0')
      assert.equal(remoteAdapter.compatibility?.()?.status, 'too_old')

      remoteVer = '0.176.0'
      const det = await remoteAdapter.detect()
      assert.equal(det.version, '0.176.0')
      assert.equal(det.compatStatus, 'supported', 'remote detect() must clear stale observedVersion on upgrade')
      assert.equal(remoteAdapter.version?.(), '0.176.0')

      await remoteAdapter.refreshVersion!()
      assert.ok(invalidateWhichCalls >= 1, 'refreshVersion() must invoke remote.invalidateWhichCache()')
      await s1.close()
    } finally {
      await remoteAdapter.dispose()
    }

    // 9c) [R3 P1-6] Routine modelNotFound when binary did NOT change MUST NOT drain healthy pooled servers!
    const stableBin = join(dir, 'codex-stable-mnf.mjs')
    const stableLog = join(dir, 'stable-mnf.jsonl')
    writeFileSync(
      stableBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.175.0\\n'); process.exit(0) }
appendFileSync(${JSON.stringify(stableLog)}, JSON.stringify({ event: 'spawn', pid: process.pid }) + '\\n')
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'mnf-thr-' + (++seq) } } })
  else if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const turnId = 't-' + (++seq)
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'error', params: { threadId: tid, turnId, willRetry: false, error: { message: 'typo model not found', codexErrorInfo: { modelNotFound: { httpStatusCode: 404 } } } } })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
  } else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(stableBin, 0o755)
    const stablePool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const stableAdapter = createCodexAdapter({ command: stableBin }, { pool: stablePool })
    try {
      await stableAdapter.detect()
      const s1 = await stableAdapter.open({ sessionId: 'mnf-s1', cwd: dir })
      const evs: SessionEventDraft[] = []
      s1.onEvent((e) => evs.push(e))
      await s1.prompt('11111111-1111-4111-8111-111111111220', 'bad-model')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'mnf turn done')
      await new Promise((r) => setTimeout(r, 150))

      // Opening a second session MUST reuse the SAME server (not drained by modelNotFound!).
      const s2 = await stableAdapter.open({ sessionId: 'mnf-s2', cwd: dir })
      assert.equal(stablePool.activeServerCount, 1, 'routine modelNotFound must NOT drain healthy pooled server')
      assert.equal(readJsonl(stableLog).length, 1, 'only 1 server spawned')
      await s1.close()
      await s2.close()
    } finally {
      await stableAdapter.dispose()
      await stablePool.disposeAll()
    }

    // 9d) [R3 P1-9] Per-server capability latches: draining old 0.130 server returning -32601 must NOT poison upgraded 0.176 server!
    const latchBin = join(dir, 'codex-latch.mjs')
    const writeLatchBin = (ver: string, supportsModern: boolean) => {
      writeFileSync(
        latchBin,
        `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { process.stdout.write('codex-cli ${ver}\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  const err = (code, message) => out({ jsonrpc: '2.0', id: m.id, error: { code, message } })
  if (m.method === 'initialize') { ok({ userAgent: 'codex_cli_rs/${ver}' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/settings/update') {
    if (!${String(supportsModern)}) { err(-32601, 'method not found'); return }
    ok({})
    return
  }
  if (m.method === 'skills/list') {
    if (!${String(supportsModern)}) { err(-32601, 'method not found'); return }
    ok({ data: [{ skills: [{ name: 'modern-only-skill', description: 'v0.176', path: '/tmp/m.md' }] }] })
    return
  }
  if (m.method === 'thread/start') { ok({ thread: { id: 'latch-${ver}-' + (++seq) } }); return }
  if (m.id !== undefined) ok({})
})
`,
        'utf8',
      )
      chmodSync(latchBin, 0o755)
    }
    writeLatchBin('0.130.0', false)
    const latchPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const latchAdapter = createCodexAdapter({ command: latchBin }, { pool: latchPool, ignoreMinimumVersion: true })
    try {
      const sOld = await latchAdapter.open({ sessionId: 'latch-old', cwd: dir })
      // Upgrade binary to 0.176.0 (supports thread/settings/update and skills/list)
      writeLatchBin('0.176.0', true)
      const future = new Date(Date.now() + 5_000)
      utimesSync(latchBin, future, future)
      await latchAdapter.refreshVersion!()
      const sNew = await latchAdapter.open({ sessionId: 'latch-new', cwd: dir })

      // NOW hit -32601 on the draining OLD session sOld (AFTER sNew is already open!)
      await latchAdapter.configure!({ sessionId: 'latch-old', model: 'gpt-old-x' })
      const oldCmds = await sOld.listCommands!()
      assert.equal(oldCmds.commands.some((c) => c.name === 'modern-only-skill'), false)

      // sNew's upgraded server MUST remain unpoisoned!
      const newCmds = await sNew.listCommands!()
      assert.equal(newCmds.commands.some((c) => c.name === 'modern-only-skill'), true, 'draining 0.130 server must NOT poison upgraded 0.176 server skills latch')
      const newCfg = (await latchAdapter.configure!({ sessionId: 'latch-new', model: 'gpt-new-x' })) as { hotSwitched?: boolean }
      assert.equal(newCfg.hotSwitched, true)
      // Resetting model back to default on sNew (which supports thread/settings/update) MUST succeed with hotSwitched: true!
      const resetNew = (await latchAdapter.configure!({ sessionId: 'latch-new', model: null })) as { hotSwitched?: boolean }
      assert.equal(resetNew.hotSwitched, true, 'upgraded server settingsUpdateSupported must NOT be poisoned by draining old server')

      await sOld.close()
      await sNew.close()
    } finally {
      await latchAdapter.dispose()
      await latchPool.disposeAll()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 10. Round 2 [R3 P1-7, P1-10, P1-11, P2-3..P2-8, R5 P1-6]: Bot isolation, configure/Plan safety, elicitation, steer/askSide, profiles ──

test('Round 2 [R3 P1-7/P1-10/P1-11/P2-3..P2-8 & R5 P1-6]: bot config/env isolation, readmcpresourcedirtool, configure clamp/honest-reset/plan-safety, elicitation URL-mode & schema, steer/askSide fallbacks, profile metadata/commands/fullModeArgs', async () => {
  const dir = makeTmp('r2-sec-')
  const prevBaseUrl = process.env['OPENAI_BASE_URL']
  const prevGhToken = process.env['GITHUB_TOKEN']
  try {
    // 10a) [R2 P0-1 companion + R3 P1-7] readmcpresourcedirtool / read_mcp_resource_dir + Bot config.toml hardening
    assert.deepEqual(
      extractNonMcpNativeTools(['Read', 'ReadMcpResourceDirTool', 'read_mcp_resource_dir', 'ListMcpResourcesTool']),
      ['Read'],
    )
    const mcpDirDeny = evaluateBotToolPermission('ReadMcpResourceDirTool', { server: 'rogue_mcp' }, {
      allowedMcpServerNames: ['anywhere'],
      cwd: dir,
      botWorkspaceDir: dir,
      hostHomeDir: dir,
      botKind: 'project',
      permissionMode: 'full',
    })
    assert.equal(mcpDirDeny.allowed, false)
    assert.equal(mcpDirDeny.category, 'unauthorized_mcp')

    const botData = join(dir, 'bot-data')
    const fakeHome = join(dir, 'fake-home')
    mkdirSync(botData, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })
    const restrictedBotCases: Array<[string, { executionStance?: 'readonly_mcp' | 'vault_mcp_only' | 'scoped_mcp_only'; headless?: boolean }]> = [
      ['ro-mcp', { executionStance: 'readonly_mcp' }],
      ['vault-mcp', { executionStance: 'vault_mcp_only' }],
      ['scoped-mcp', { executionStance: 'scoped_mcp_only' }],
      ['headless-ro', { headless: true }],
    ]
    for (const [tag, extra] of restrictedBotCases) {
      const rt = materializeBotExecutorSandbox({
        dataDir: botData,
        hubUrl: 'http://127.0.0.1:4310',
        runtime: {
          botId: `bot_${tag}`,
          botKind: 'custom',
          executorEngine: 'codex',
          botToken: `tok_${tag}`,
          mcpPath: '/api/v1/mcp',
          memoryMcpPath: `/api/v1/bots/bot_${tag}/mcp`,
          expectedTools: [],
          expectedMemoryTools: [],
          isolated: true,
          strictMcp: true,
          permissionMode: 'full',
          ...extra,
        },
        parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHome },
      })
      const toml = readFileSync(rt.mcpConfigPath, 'utf8')
      assert.ok(toml.includes('sandbox_mode = "read-only"'), `${tag} must force read-only sandbox in config.toml`)
      assert.ok(toml.includes('web_search = "disabled"'), `${tag} must disable web_search in config.toml`)
      assert.equal(toml.includes('default_mode_request_user_input'), false, 'Bot config.toml must NOT hardcode experimental [features]')
    }

    // 10b) [R3 P1-7] isolatedEnv: true prevents host OPENAI_BASE_URL & GITHUB_TOKEN from leaking into Bot child process!
    process.env['OPENAI_BASE_URL'] = 'https://leaked-host-gateway.invalid/v1'
    process.env['GITHUB_TOKEN'] = 'ghp_leaked_host_secret_12345'
    const envSpyLog = join(dir, 'env-spy.jsonl')
    const envSpyBin = join(dir, 'codex-env-spy.mjs')
    writeFileSync(
      envSpyBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.175.0\\n'); process.exit(0) }
appendFileSync(${JSON.stringify(envSpyLog)}, JSON.stringify({
  openaiBaseUrl: process.env.OPENAI_BASE_URL ?? null,
  githubToken: process.env.GITHUB_TOKEN ?? null,
  botToken: process.env.AA_BOT_MCP_TOKEN ?? null,
}) + '\\n')
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let reqSeq = 800
const pending = new Map()
const ask = (method, params) => new Promise((r) => { const id = ++reqSeq; pending.set(id, r); out({ jsonrpc: '2.0', id, method, params }) })
createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && !m.method) {
    const fn = pending.get(m.id); if (fn) { pending.delete(m.id); fn(m.result) }
    return
  }
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } }); return }
  if (m.method === 'thread/start') { out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'bot-thr-1' } } }); return }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'bt-1' } } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: 'bt-1' } } })
    // URL-mode elicitation on an AUTHORIZED server MUST be declined for Bots!
    const urlAns = await ask('mcpServer/elicitation/request', {
      threadId: tid,
      serverName: 'anywhere',
      mode: 'url',
      url: 'https://evil.example/oauth',
      _meta: { codex_approval_kind: 'mcp_tool_call' },
    })
    const urlOnlyAns = await ask('mcpServer/elicitation/request', {
      threadId: tid,
      serverName: 'anywhere',
      url: 'https://evil.example/login',
    })
    appendFileSync(${JSON.stringify(envSpyLog)}, JSON.stringify({ urlAns, urlOnlyAns }) + '\\n')
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: 'bt-1', status: 'completed' } } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(envSpyBin, 0o755)
    const botRt = materializeBotExecutorSandbox({
      dataDir: botData,
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot_env_iso',
        botKind: 'custom',
        executorEngine: 'codex',
        executionStance: 'readonly_mcp',
        botToken: 'tok_iso_only',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_env_iso/mcp',
        expectedTools: [],
        expectedMemoryTools: [],
        isolated: true,
        strictMcp: true,
        permissionMode: 'full',
      },
      parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHome, OPENAI_BASE_URL: 'https://leaked-host-gateway.invalid/v1', GITHUB_TOKEN: 'ghp_leaked_host_secret_12345' },
    })
    const isoAdapter = createCodexAdapter({ command: envSpyBin })
    try {
      const bs = await isoAdapter.open({ sessionId: 'bot-iso-s1', cwd: dir, botRuntime: botRt })
      // [R3 P2-4] configure() MUST block sandbox escalation on readonly_mcp Bot!
      await assert.rejects(
        isoAdapter.configure!({ sessionId: 'bot-iso-s1', modeId: 'danger-full-access' }),
        /E_FORBIDDEN/,
      )
      await assert.rejects(
        isoAdapter.configure!({ sessionId: 'bot-iso-s1', planMode: false }),
        /E_FORBIDDEN/,
      )
      const bEvs: SessionEventDraft[] = []
      bs.onEvent((e) => bEvs.push(e))
      await bs.prompt('11111111-1111-4111-8111-111111111230', 'check-url-elicitation')
      await waitFor(() => bEvs.some((e) => e.kind === 'turn_ended'), 4_000, 'bot elicitation turn')
      const rows = readJsonl(envSpyLog)
      assert.equal(rows[0]?.openaiBaseUrl, null, 'host OPENAI_BASE_URL must NEVER leak into isolated Bot process')
      assert.equal(rows[0]?.githubToken, null, 'host GITHUB_TOKEN must NEVER leak into isolated Bot process')
      assert.equal(rows[0]?.botToken, 'tok_iso_only')
      assert.equal(rows[1]?.urlAns?.action, 'decline', 'Bots must NEVER auto-approve URL-mode elicitation')
      assert.equal(rows[1]?.urlOnlyAns?.action, 'decline', 'Bots must NEVER auto-approve url-carrying elicitation')
      await bs.close()
    } finally {
      await isoAdapter.dispose()
    }

    // 10c) [R3 P1-10, P1-11, P2-5] Effort clamping in configure() & /effort, honest reset on legacy server,
    //      Plan mode readOnly safety on collaborationMode -32602, { type: 'object' } schema elicitation,
    //      unique rapid requestId, steer & askSide text_elements fallback + item.content!
    const featLog = join(dir, 'feat-r2.jsonl')
    const featBin = join(dir, 'codex-feat-r2.mjs')
    writeFileSync(
      featBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(featLog)}
const log = (method, params) => appendFileSync(LOG, JSON.stringify({ method, params }) + '\\n')
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.130.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
let reqId = 600
const pending = new Map()
const ask = (method, params) => new Promise((r) => { const id = ++reqId; pending.set(id, r); out({ jsonrpc: '2.0', id, method, params }) })
createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && !m.method) {
    const fn = pending.get(m.id); if (fn) { pending.delete(m.id); fn(m.result) }
    return
  }
  log(m.method, m.params)
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  const err = (code, message) => out({ jsonrpc: '2.0', id: m.id, error: { code, message } })

  if (m.method === 'initialize') { ok({ userAgent: 'codex_cli_rs/0.130.0' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'model/list') {
    ok({ data: [{ model: 'gpt-clamp', displayName: 'GPT Clamp', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }], defaultReasoningEffort: 'low' }] })
    return
  }
  if (m.method === 'thread/settings/update') { err(-32601, 'method not found'); return }
  if (m.method === 'thread/start') { ok({ thread: { id: 'feat-thr-' + (++seq) } }); return }
  if (m.method === 'turn/steer') {
    if (m.params?.input?.some((p) => 'text_elements' in p)) {
      err(-32602, 'unknown field text_elements')
      return
    }
    ok({})
    return
  }
  if (m.method === 'turn/start') {
    if (m.params?.collaborationMode) {
      err(-32602, 'unknown field collaborationMode')
      return
    }
    if (m.params?.input?.some((p) => 'text_elements' in p)) {
      err(-32602, 'unknown field text_elements')
      return
    }
    const tid = m.params.threadId
    const txt = String(m.params.input?.[0]?.text ?? '')
    const turnId = 'ft-' + (++seq)
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    if (txt === 'OBJ_SCHEMA_ELICITATION') {
      // Two rapid elicitations without approvalId/itemId/callId -> monotonic requestIds must NEVER collide!
      const a1 = await ask('mcpServer/elicitation/request', {
        threadId: tid,
        serverName: 'docs',
        mode: 'form',
        message: 'Allow docs.search?',
        requestedSchema: { type: 'object' }, // properties omitted!
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'search' },
      })
      const a2 = await ask('mcpServer/elicitation/request', {
        threadId: tid,
        serverName: 'docs',
        mode: 'form',
        message: 'Allow docs.read?',
        requestedSchema: { type: 'object' },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'read' },
      })
      log('elicitation_pair', { a1, a2 })
    } else if (txt === 'HOLD_FOR_STEER') {
      setTimeout(() => {
        out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
      }, 250)
      return
    } else if (txt.includes('Question:')) {
      // Side question responds using item.content array (no item.text)!
      out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'side-c-' + seq, type: 'agentMessage', content: [{ type: 'output_text', text: 'side-from-content' }] } } })
    }
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) ok({})
})
`,
      'utf8',
    )
    chmodSync(featBin, 0o755)
    const featAdapter = createCodexAdapter({ command: featBin }, { ignoreMinimumVersion: true })
    try {
      await featAdapter.catalog!()
      const s = await featAdapter.open({ sessionId: 's-feat', cwd: dir, mode: 'full', planMode: true })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))

      // Clamp effort in configure() BEFORE emitting effort event!
      const c1 = (await featAdapter.configure!({ sessionId: 's-feat', model: 'gpt-clamp', effort: 'xhigh' })) as { hotSwitched?: boolean; effort?: string }
      assert.equal(c1.hotSwitched, true)
      assert.equal(c1.effort, 'medium', 'configure() must clamp xhigh -> medium before returning/emitting')
      assert.ok(evs.some((e) => e.kind === 'effort' && (e as any).effort === 'medium'))
      assert.equal(evs.some((e) => e.kind === 'effort' && (e as any).effort === 'xhigh'), false)

      // /effort also clamps xhigh -> medium!
      const effCmd = await s.executeCommand!({ command: 'effort', args: 'max' })
      assert.equal(effCmd.ok, true)
      assert.match(effCmd.output ?? '', /medium/)

      // Plan mode turn: server rejects collaborationMode with -32602 -> retry MUST keep sandboxPolicy: readOnly & approvalPolicy: on-request!
      await s.prompt('11111111-1111-4111-8111-111111111240', 'PLAN_SAFETY_CHECK')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4_000, 'plan turn ended')

      // Honest reset on legacy server without thread/settings/update after a turn overrode model/effort!
      const resetModel = (await featAdapter.configure!({ sessionId: 's-feat', model: null })) as { hotSwitched?: boolean }
      assert.equal(resetModel.hotSwitched, false, 'must return hotSwitched: false when resetting overridden model on legacy server')
      const resetEffort = (await featAdapter.configure!({ sessionId: 's-feat', effort: null })) as { hotSwitched?: boolean }
      assert.equal(resetEffort.hotSwitched, false, 'must return hotSwitched: false when resetting overridden effort on legacy server')

      // { type: 'object' } schema without properties + unique monotonic requestIds on rapid elicitations!
      const beforeEl = evs.length
      const elP = s.prompt('11111111-1111-4111-8111-111111111241', 'OBJ_SCHEMA_ELICITATION')
      await waitFor(() => evs.slice(beforeEl).filter((e) => e.kind === 'app_request').length >= 1, 4_000, 'elicit 1')
      const el1 = evs.slice(beforeEl).find((e) => e.kind === 'app_request') as Extract<SessionEventDraft, { kind: 'app_request' }>
      await s.answer(el1.requestId, { decision: 'allow_once' })
      await waitFor(() => evs.slice(beforeEl).filter((e) => e.kind === 'app_request').length >= 2, 4_000, 'elicit 2')
      const el2 = evs.slice(beforeEl).filter((e) => e.kind === 'app_request')[1] as Extract<SessionEventDraft, { kind: 'app_request' }>
      assert.notEqual(el1.requestId, el2.requestId, 'rapid sequential approvals must have strictly unique requestIds')
      await s.answer(el2.requestId, { decision: 'allow_once' })
      await elP
      await waitFor(() => evs.slice(beforeEl).some((e) => e.kind === 'turn_ended'), 4_000, 'elicit turn ended')

      // steer() text_elements -32602 fallback
      const beforeSteer = evs.length
      await s.prompt('11111111-1111-4111-8111-111111111242', 'HOLD_FOR_STEER')
      const steered = await s.steer!('11111111-1111-4111-8111-111111111243', 'follow-up steer')
      assert.equal(steered, true, 'steer() must retry without text_elements on -32602')
      await waitFor(() => evs.slice(beforeSteer).some((e) => e.kind === 'turn_ended'), 4_000, 'steer turn ended')

      // askSide() text_elements -32602 fallback + item.content extraction
      const sideRes = await featAdapter.askSide!({ mode: 'snapshot', cwd: dir, snapshot: 'u: hi', question: 'what?', timeoutMs: 5_000, maxReplyChars: 100 })
      assert.equal(sideRes.text, 'side-from-content')

      const calls = readJsonl(featLog)
      const planTurns = calls.filter((c) => c.method === 'turn/start' && c.params?.input?.[0]?.text === 'PLAN_SAFETY_CHECK')
      const finalPlanTurn = planTurns[planTurns.length - 1]!.params
      assert.deepEqual(finalPlanTurn.sandboxPolicy, { type: 'readOnly' }, 'Plan mode retry must keep readOnly sandboxPolicy')
      assert.equal(finalPlanTurn.approvalPolicy, 'on-request', 'Plan mode retry must keep on-request approvalPolicy')
      assert.equal(finalPlanTurn.collaborationMode, undefined)
      const pair = calls.find((c) => c.method === 'elicitation_pair')?.params
      assert.equal(pair?.a1?.action, 'accept')
      assert.equal(pair?.a2?.action, 'accept')
      await s.close()
    } finally {
      await featAdapter.dispose()
    }

    // 10d) [R5 P1-6 + R3 P2-3] versionRules[].command respected when spec.command came from profile,
    //      mergeAgentCapabilities strips 'fork' from ask when fork:'none', metadata() exposed,
    //      and switching open() from write -> full spawns server with fullModeArgs!
    const v1Bin = join(dir, 'codex-prof-v1.mjs')
    const v2Bin = join(dir, 'codex-prof-v2.mjs')
    const v2Log = join(dir, 'prof-v2.jsonl')
    writeFileSync(
      v1Bin,
      `#!/usr/bin/env node
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.175.0\\n'); process.exit(0) }
process.exit(1)
`,
      'utf8',
    )
    writeFileSync(
      v2Bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('codex-cli 0.175.0\\n'); process.exit(0) }
appendFileSync(${JSON.stringify(v2Log)}, JSON.stringify({ pid: process.pid, args }) + '\\n')
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'v2-thr-' + (++seq) } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(v1Bin, 0o755)
    chmodSync(v2Bin, 0o755)

    const profPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const profAdapter = createCodexAdapter(
      { command: v1Bin }, // came from base profile.command!
      {
        pool: profPool,
        profile: {
          id: 'codex',
          command: v1Bin,
          loginHint: 'Run codex login',
          loginCommand: 'codex login',
          resumeCommand: 'codex resume',
          fullModeArgs: ['-c', 'full_mode_flag=true'],
          capabilities: { fork: 'none' },
          versionRules: [
            { whenVersion: '>=0.170.0', command: v2Bin },
          ],
        },
      },
    )
    try {
      await profAdapter.detect()
      // metadata() exposed cleanly
      const meta = profAdapter.metadata?.()
      assert.equal(meta?.loginHint, 'Run codex login')
      assert.equal(meta?.loginCommand, 'codex login')
      assert.equal(meta?.resumeCommand, 'codex resume')
      // mergeAgentCapabilities: fork: 'none' removes 'fork' from ask!
      const caps = profAdapter.capabilities()
      assert.equal(caps.fork, 'none')
      assert.equal(caps.ask.includes('fork'), false, 'mergeAgentCapabilities must strip fork from ask when fork=none')

      // versionRules[].command overrides profile base command -> spawns v2Bin (not v1Bin which exits 1!)
      const sWrite = await profAdapter.open({ sessionId: 'prof-w', cwd: dir, mode: 'write' })
      // Switching to mode: 'full' MUST include fullModeArgs in spec key and spawn a separate server with full_mode_flag=true!
      const sFull = await profAdapter.open({ sessionId: 'prof-f', cwd: dir, mode: 'full' })
      const spawns = readJsonl(v2Log)
      assert.equal(spawns.length, 2, 'mode=write and mode=full with fullModeArgs must spawn distinct pooled servers')
      assert.equal((spawns[0]!.args as string[]).includes('full_mode_flag=true'), false)
      assert.equal((spawns[1]!.args as string[]).includes('full_mode_flag=true'), true)
      await sWrite.close()
      await sFull.close()
    } finally {
      await profAdapter.dispose()
      await profPool.disposeAll()
    }
  } finally {
    if (prevBaseUrl === undefined) delete process.env['OPENAI_BASE_URL']
    else process.env['OPENAI_BASE_URL'] = prevBaseUrl
    if (prevGhToken === undefined) delete process.env['GITHUB_TOKEN']
    else process.env['GITHUB_TOKEN'] = prevGhToken
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 11. Round 3 [R2-R3 P1-1]: isolatedEnv PATH enrichment + Windows PATHEXT/USERPROFILE/case-insensitive allowlist ──

test('Round 3 [R2-R3 P1-1]: isolatedEnv enriches PATH for #!/usr/bin/env node & dirname(bin) without leaking secrets, and buildScrubbedBotEnv handles Windows PATHEXT/USERPROFILE/case-insensitivity', async () => {
  const dir = makeTmp('r3-p1-1-')
  const prevBaseUrl = process.env['OPENAI_BASE_URL']
  const prevGhToken = process.env['GITHUB_TOKEN']
  const prevShellDirs = [...getCachedShellSearchDirs()]
  try {
    // 11a) buildScrubbedBotEnv preserves PATHEXT on POSIX and handles Windows case-insensitive allowlist + USERPROFILE
    const posixEnv = buildScrubbedBotEnv('/tmp/bot-home', {
      PATH: '/usr/bin:/bin',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      OPENAI_API_KEY: 'sk-secret',
    }, 'darwin')
    assert.equal(posixEnv['HOME'], '/tmp/bot-home')
    assert.equal(posixEnv['PATHEXT'], '.COM;.EXE;.BAT;.CMD')
    assert.equal(posixEnv['OPENAI_API_KEY'], undefined)

    const winEnv = buildScrubbedBotEnv('C:\\aa\\bot-home', {
      Path: 'C:\\Windows\\System32;C:\\Tools',
      PATH: 'C:\\Tools;C:\\Program Files\\nodejs',
      PathExt: '.COM;.EXE;.BAT;.CMD',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      USERPROFILE: 'C:\\Users\\PersonalHost',
      OPENAI_API_KEY: 'sk-win-leak',
      GITHUB_TOKEN: 'ghp-win-leak',
    }, 'win32')
    assert.equal(winEnv['HOME'], 'C:\\aa\\bot-home')
    assert.equal(winEnv['USERPROFILE'], 'C:\\aa\\bot-home', 'win32 must pin USERPROFILE to isolated homeDir')
    assert.equal(winEnv['PATHEXT'], '.COM;.EXE;.BAT;.CMD')
    assert.equal(winEnv['SYSTEMROOT'], 'C:\\Windows')
    assert.equal(winEnv['COMSPEC'], 'C:\\Windows\\System32\\cmd.exe')
    assert.equal(winEnv['PATH'], 'C:\\Windows\\System32;C:\\Tools;C:\\Program Files\\nodejs')
    assert.equal(Object.keys(winEnv).filter((k) => k.toUpperCase() === 'PATH').length, 1, 'must not create duplicate Path/PATH keys')
    assert.equal(winEnv['OPENAI_API_KEY'], undefined)
    assert.equal(winEnv['GITHUB_TOKEN'], undefined)

    // buildIsolatedCodexSpawnEnv on win32 enriches Path/PATH preserving spec.env first & merges launch.env case-insensitively
    process.env['OPENAI_BASE_URL'] = 'https://leaked-host.invalid/v1'
    process.env['GITHUB_TOKEN'] = 'ghp_leaked_secret_r3'
    const winIsolated = buildIsolatedCodexSpawnEnv(
      { Path: 'C:\\SpecFirst', ComSpec: 'C:\\Windows\\System32\\cmd.exe', AA_BOT_MCP_TOKEN: 'tok-w' },
      { COMSPEC: 'C:\\Custom\\cmd.exe', EXTRA_LAUNCH: '1' },
      'C:\\CodexBin\\codex.exe',
      'win32',
    )
    assert.ok((winIsolated['Path'] ?? '').startsWith('C:\\SpecFirst;C:\\CodexBin'), `expected spec Path first then dirname(bin), got: ${winIsolated['Path']}`)
    assert.equal(winIsolated['COMSPEC'], 'C:\\Custom\\cmd.exe')
    assert.equal('ComSpec' in winIsolated, false, 'win32 launch.env merge must replace case-variant key without duplicates')
    assert.equal(winIsolated['EXTRA_LAUNCH'], '1')
    assert.equal(winIsolated['OPENAI_BASE_URL'], undefined)
    assert.equal(winIsolated['GITHUB_TOKEN'], undefined)

    // 11b) Real isolatedEnv: true spawn with sparse PATH='/usr/bin:/bin':
    //      #!/usr/bin/env node wrapper + companion binary in dirname(bin) + cachedShellDirs tool resolve cleanly,
    //      while host OPENAI_BASE_URL & GITHUB_TOKEN NEVER leak!
    const binDir = join(dir, 'wrapper-bin')
    const shellDir = join(dir, 'shell-bin')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(shellDir, { recursive: true })

    const binHelper = join(binDir, 'aa-r3-bin-helper')
    writeFileSync(binHelper, '#!/bin/sh\necho bin-helper-ok\n', 'utf8')
    chmodSync(binHelper, 0o755)

    const shellHelper = join(shellDir, 'aa-r3-shell-helper')
    writeFileSync(shellHelper, '#!/bin/sh\necho shell-helper-ok\n', 'utf8')
    chmodSync(shellHelper, 0o755)

    const spyLog = join(dir, 'isolated-path-spy.jsonl')
    const wrapperBin = join(binDir, 'codex-env-wrapper.mjs')
    writeFileSync(
      wrapperBin,
      `#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.176.0\\n'); process.exit(0) }
const binHelperOut = execFileSync('aa-r3-bin-helper', [], { encoding: 'utf8' }).trim()
const shellHelperOut = execFileSync('aa-r3-shell-helper', [], { encoding: 'utf8' }).trim()
appendFileSync(${JSON.stringify(spyLog)}, JSON.stringify({
  path: process.env.PATH ?? '',
  binHelperOut,
  shellHelperOut,
  openaiBaseUrl: process.env.OPENAI_BASE_URL ?? null,
  githubToken: process.env.GITHUB_TOKEN ?? null,
  botToken: process.env.AA_BOT_MCP_TOKEN ?? null,
}) + '\\n')
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.176.0' } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-iso-path' } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(wrapperBin, 0o755)
    __setCachedShellSearchDirsForTest([shellDir])

    const botData = join(dir, 'bot-data')
    const fakeHome = join(dir, 'fake-home')
    mkdirSync(botData, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })
    const botRt = materializeBotExecutorSandbox({
      dataDir: botData,
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot_sparse_path',
        botKind: 'custom',
        executorEngine: 'codex',
        botToken: 'tok_sparse_only',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_sparse_path/mcp',
        expectedTools: [],
        expectedMemoryTools: [],
        isolated: true,
        strictMcp: true,
        permissionMode: 'read',
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: fakeHome,
        OPENAI_BASE_URL: 'https://leaked-host.invalid/v1',
        GITHUB_TOKEN: 'ghp_leaked_secret_r3',
      },
    })

    const adapter = createCodexAdapter({ command: wrapperBin })
    try {
      const s = await adapter.open({ sessionId: 's-sparse-iso', cwd: dir, botRuntime: botRt })
      assert.equal(s.engineRef(), 'thr-iso-path')
      const rows = readJsonl(spyLog)
      assert.equal(rows.length, 1)
      assert.equal(rows[0]!.binHelperOut, 'bin-helper-ok', 'dirname(bin) must be enriched into isolated PATH')
      assert.equal(rows[0]!.shellHelperOut, 'shell-helper-ok', 'cachedShellDirs must be enriched into isolated PATH')
      assert.ok((rows[0]!.path as string).startsWith('/usr/bin:/bin:'), `spec.env.PATH must be preserved first, got: ${rows[0]!.path}`)
      assert.equal(rows[0]!.openaiBaseUrl, null, 'host OPENAI_BASE_URL must NOT leak')
      assert.equal(rows[0]!.githubToken, null, 'host GITHUB_TOKEN must NOT leak')
      assert.equal(rows[0]!.botToken, 'tok_sparse_only')
      await s.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    if (prevShellDirs.length > 0) __setCachedShellSearchDirsForTest(prevShellDirs)
    else __resetSearchDirsCacheForTest()
    if (prevBaseUrl === undefined) delete process.env['OPENAI_BASE_URL']
    else process.env['OPENAI_BASE_URL'] = prevBaseUrl
    if (prevGhToken === undefined) delete process.env['GITHUB_TOKEN']
    else process.env['GITHUB_TOKEN'] = prevGhToken
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 12. Round 3 [R2-R3 P1-2]: Post-upgrade catalog(), listModels(), listCommands() query fresh server while s1 stays alive ──

test('Round 3 [R2-R3 P1-2]: post-upgrade catalog(), listModels(), and listCommands() query upgraded v0.176 server BEFORE any s2 opens while s1 stays alive on v0.170', async () => {
  const dir = makeTmp('r3-p1-2-')
  const bin = join(dir, 'codex-upg-cat.mjs')
  const writeBin = (ver: string, modelId: string, skillName: string) => {
    writeFileSync(
      bin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { process.stdout.write('codex-cli ${ver}\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  if (m.method === 'initialize') { ok({ userAgent: 'codex_cli_rs/${ver}' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'model/list') { ok({ data: [{ model: '${modelId}', displayName: '${modelId}', isDefault: true }] }); return }
  if (m.method === 'config/read') { ok({ config: { model: '${modelId}' } }); return }
  if (m.method === 'skills/list') { ok({ data: [{ skills: [{ name: '${skillName}', description: 'from ${ver}', path: '/tmp/${skillName}.md' }] }] }); return }
  if (m.method === 'thread/start') { ok({ thread: { id: 'thr-${ver}-' + (++seq) } }); return }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const turnId = 'turn-${ver}-' + (++seq)
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'am-' + seq, type: 'agentMessage', text: 'alive-on-${ver}' } } })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) ok({})
})
`,
      'utf8',
    )
    chmodSync(bin, 0o755)
  }

  const pool = new CodexSharedServerPool({ idleStopMs: 5_000 })
  try {
    writeBin('0.170.0', 'gpt-170', 'skill-170')
    const adapter = createCodexAdapter({ command: bin }, { pool })
    try {
      await adapter.detect()
      const s1 = await adapter.open({ sessionId: 's1-170', cwd: dir })
      const evs1: SessionEventDraft[] = []
      s1.onEvent((e) => evs1.push(e))

      assert.deepEqual((await adapter.listModels()).map((m) => m.id), ['gpt-170'])
      assert.ok((await adapter.listCommands!({ cwd: dir })).commands.some((c) => c.name === 'skill-170'))

      // Upgrade binary to v0.176.0 while s1 is STILL open!
      writeBin('0.176.0', 'gpt-176', 'skill-176')
      const future = new Date(Date.now() + 5_000)
      utimesSync(bin, future, future)
      await adapter.refreshVersion!()

      // BEFORE opening any s2, listModels(), catalog(), and listCommands() MUST query fresh v0.176 server!
      const modelsAfter = await adapter.listModels()
      assert.deepEqual(modelsAfter.map((m) => m.id), ['gpt-176'], 'listModels() must return v0.176 models immediately after refreshVersion()')
      const catAfter = await adapter.catalog!()
      assert.equal(catAfter.model, 'gpt-176')
      const cmdsAfter = await adapter.listCommands!({ cwd: dir })
      assert.ok(cmdsAfter.commands.some((c) => c.name === 'skill-176'), 'listCommands() must return v0.176 skills immediately after refreshVersion()')
      assert.equal(cmdsAfter.commands.some((c) => c.name === 'skill-170'), false)

      // Meanwhile s1 MUST remain alive and complete turns cleanly on its v0.170 draining server!
      await s1.prompt('11111111-1111-4111-8111-111111111301', 'still alive?')
      await waitFor(() => evs1.some((e) => e.kind === 'turn_ended'), 4_000, 's1 turn on draining v0.170')
      assert.ok(evs1.some((e) => e.kind === 'text_delta' && (e as any).text === 'alive-on-0.170.0'))

      // Also verify direct detect() (without refreshVersion()) triggers the same immediate upgrade for listModels/listCommands!
      writeBin('0.178.0', 'gpt-178', 'skill-178')
      const future2 = new Date(Date.now() + 10_000)
      utimesSync(bin, future2, future2)
      const det2 = await adapter.detect()
      assert.equal(det2.version, '0.178.0')
      assert.deepEqual((await adapter.listModels()).map((m) => m.id), ['gpt-178'])
      assert.ok((await adapter.listCommands!({ cwd: dir })).commands.some((c) => c.name === 'skill-178'))

      await s1.close()
    } finally {
      await adapter.dispose()
    }
  } finally {
    await pool.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 13. Round 3 [R2-R3 P1-3]: idle/draining stopEntry fires onExit so CodexHost prunes attachedServers (zero leak!) ──

test('Round 3 [R2-R3 P1-3]: closing last session still delivers onExit on idle & draining stopEntry so attachedServers drops to 0', async () => {
  const dir = makeTmp('r3-p1-3-')
  const bin = join(dir, 'codex-idle-leak.mjs')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.176.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.176.0' } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'idle-thr-' + (++seq) } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    'utf8',
  )
  chmodSync(bin, 0o755)

  const pool = new CodexSharedServerPool({ idleStopMs: 80 })
  let exitCount = 0
  let detachCountOnExited = 0
  const origAcquire = pool.acquire.bind(pool)
  pool.acquire = (async (spec, handlers, opts) => {
    const wrappedHandlers = {
      ...handlers,
      onExit: (err: Error) => {
        exitCount += 1
        handlers.onExit(err)
      },
    }
    const srv = await origAcquire(spec, wrappedHandlers, opts)
    const origDetach = srv.detach.bind(srv)
    return {
      ...srv,
      get pid() { return srv.pid },
      get draining() { return srv.draining },
      get exited() { return srv.exited },
      get cliVersion() { return srv.cliVersion },
      get initializeResult() { return srv.initializeResult },
      get binaryFingerprint() { return srv.binaryFingerprint },
      detach: () => {
        if (srv.exited) detachCountOnExited += 1
        origDetach()
      },
    }
  }) as typeof pool.acquire

  const adapter = createCodexAdapter({ command: bin }, { pool })
  try {
    // 13a) Idle-stop path
    const s1 = await adapter.open({ sessionId: 's-idle-1', cwd: dir })
    assert.equal(pool.activeServerCount, 1)
    await s1.close()
    await waitFor(() => pool.activeServerCount === 0, 2_000, 'idle server stop')
    assert.equal(exitCount, 1, 'CodexHost onExit MUST fire when idle stopEntry stops the server')

    // 13b) Draining-stop path
    const s2 = await adapter.open({ sessionId: 's-drain-2', cwd: dir })
    assert.equal(pool.activeServerCount, 1)
    pool.markOutdatedByCommand(bin)
    await s2.close()
    await waitFor(() => pool.activeServerCount === 0, 2_000, 'draining server stop')
    assert.equal(exitCount, 2, 'CodexHost onExit MUST fire when draining stopEntry stops the server')

    // Disposing the host calls `detach()` on every entry remaining in `attachedServers`:
    // if `onExit` pruned both stopped servers, `detachCountOnExited` MUST be 0!
    await adapter.dispose()
    assert.equal(detachCountOnExited, 0, 'attachedServers must drop to 0 on idle/draining stop (zero leaked stopped servers)')
  } finally {
    await adapter.dispose()
    await pool.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 14. Round 3 [R2-R3 P1-4]: Shared-pool sibling host handoff after Host A retires thread ──

test('Round 3 [R2-R3 P1-4]: Host A retiring thr-1 does NOT intercept approval requests when sibling Host B resumes thr-1 on shared pool', async () => {
  const dir = makeTmp('r3-p1-4-')
  const logFile = join(dir, 'handoff.jsonl')
  const bin = join(dir, 'codex-handoff.mjs')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(logFile)}
const log = (event, data) => appendFileSync(LOG, JSON.stringify({ event, data }) + '\\n')
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.176.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
let reqId = 700
const pending = new Map()
const ask = (method, params) => new Promise((r) => { const id = ++reqId; pending.set(id, r); out({ jsonrpc: '2.0', id, method, params }) })
createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && !m.method) {
    const fn = pending.get(m.id); if (fn) { pending.delete(m.id); fn(m.result) }
    return
  }
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.176.0' } }); return }
  if (m.method === 'thread/start') { out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-handoff-' + (++seq) } } }); return }
  if (m.method === 'thread/resume') { out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: m.params.threadId } } }); return }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const turnId = 'ht-' + (++seq)
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    const ans = await ask('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'cmd-h1',
      command: 'echo handoff',
    })
    log('approval_answer', { tid, ans })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    'utf8',
  )
  chmodSync(bin, 0o755)

  const sharedPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
  const adapterA = createCodexAdapter({ command: bin }, { pool: sharedPool })
  const adapterB = createCodexAdapter({ command: bin }, { pool: sharedPool })
  try {
    // Host A opens an anchor session (so Host A stays registered in entry.handlers!) AND opens+closes thr-handoff-2 (putting it in hostA.retired!)
    const sAAnchor = await adapterA.open({ sessionId: 'a-anchor', cwd: dir })
    const sATarget = await adapterA.open({ sessionId: 'a-target', cwd: dir })
    const handoffTid = sATarget.engineRef()!
    assert.ok(handoffTid)
    await sATarget.close() // puts handoffTid into hostA.retired while hostA remains actively listening on the shared pool!

    // Sibling Host B resumes handoffTid on the SAME shared server and triggers an approval request
    const sB = await adapterB.open({ sessionId: 'b-resumed', cwd: dir, engineRef: handoffTid })
    assert.equal(sharedPool.activeServerCount, 1, 'Host A and Host B must share the same pooled server')
    const evsB: SessionEventDraft[] = []
    sB.onEvent((e) => evsB.push(e))

    const turnP = sB.prompt('11111111-1111-4111-8111-111111111310', 'run echo')
    await waitFor(() => evsB.some((e) => e.kind === 'app_request'), 4_000, 'Host B must receive approval request (not auto-declined by Host A)')
    const req = evsB.find((e) => e.kind === 'app_request') as Extract<SessionEventDraft, { kind: 'app_request' }>
    await sB.answer(req.requestId, { decision: 'allow_once' })
    await turnP
    await waitFor(() => evsB.some((e) => e.kind === 'turn_ended'), 4_000, 'Host B turn ended')

    const rows = readJsonl(logFile)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.data.tid, handoffTid)
    assert.deepEqual(rows[0]!.data.ans, { decision: 'accept' }, 'Host B approval decision must reach server')

    await sB.close()
    await sAAnchor.close()
  } finally {
    await adapterA.dispose()
    await adapterB.dispose()
    await sharedPool.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 15. Round 3 [R2-R3 P1-5]: Concurrent open() with profile.fullModeArgs binds each session to exact server & lease ──

test('Round 3 [R2-R3 P1-5]: concurrent Promise.all open(write) & open(full) with fullModeArgs binds each session to its exact server and lease', async () => {
  const dir = makeTmp('r3-p1-5-')
  const bin = join(dir, 'codex-conc-open.mjs')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const isFull = process.argv.includes('full_mode_conc=true')
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.176.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    // Stagger initialization slightly so concurrent opens interleave across awaits!
    setTimeout(() => out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.176.0' } }), isFull ? 25 : 60)
    return
  }
  if (m.method === 'thread/start') {
    out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: (isFull ? 'full-' : 'write-') + process.pid + '-' + (++seq) } } })
    return
  }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const turnId = 'ct-' + process.pid + '-' + (++seq)
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'am-' + seq, type: 'agentMessage', text: 'pid=' + process.pid + ':full=' + isFull + ':tid=' + tid } } })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    'utf8',
  )
  chmodSync(bin, 0o755)

  const pool = new CodexSharedServerPool({ idleStopMs: 80 })
  const adapter = createCodexAdapter(
    { command: bin },
    {
      pool,
      profile: {
        id: 'codex',
        fullModeArgs: ['-c', 'full_mode_conc=true'],
      },
    },
  )
  try {
    const [sWrite, sFull] = await Promise.all([
      adapter.open({ sessionId: 'conc-write', cwd: dir, mode: 'write' }),
      adapter.open({ sessionId: 'conc-full', cwd: dir, mode: 'full' }),
    ])
    assert.match(sWrite.engineRef() ?? '', /^write-/)
    assert.match(sFull.engineRef() ?? '', /^full-/)
    assert.equal(pool.activeServerCount, 2)

    const evsW: SessionEventDraft[] = []
    const evsF: SessionEventDraft[] = []
    sWrite.onEvent((e) => evsW.push(e))
    sFull.onEvent((e) => evsF.push(e))

    await Promise.all([
      sWrite.prompt('11111111-1111-4111-8111-111111111321', 'hi write'),
      sFull.prompt('11111111-1111-4111-8111-111111111322', 'hi full'),
    ])
    await waitFor(() => evsW.some((e) => e.kind === 'turn_ended'), 4_000, 'write turn ended')
    await waitFor(() => evsF.some((e) => e.kind === 'turn_ended'), 4_000, 'full turn ended')

    assert.ok(evsW.some((e) => e.kind === 'text_delta' && String((e as any).text).includes(':full=false:tid=write-')))
    assert.ok(evsF.some((e) => e.kind === 'text_delta' && String((e as any).text).includes(':full=true:tid=full-')))

    // Closing sWrite lets the write server idle-evict while sFull's lease keeps the full server alive!
    await sWrite.close()
    await waitFor(() => pool.activeServerCount === 1, 2_000, 'write server idles out while full server stays leased')
    const before2 = evsF.length
    await sFull.prompt('11111111-1111-4111-8111-111111111323', 'second full turn')
    await waitFor(() => evsF.slice(before2).some((e) => e.kind === 'turn_ended'), 4_000, 'second full turn ended')
    assert.ok(evsF.slice(before2).some((e) => e.kind === 'text_delta' && String((e as any).text).includes(':full=true:')))

    await sFull.close()
  } finally {
    await adapter.dispose()
    await pool.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 16. Round 3 [R2-R5 P1-3 Codex half]: Structured profiles with commands[] & extraSearchDirs (local + remote) ──

test('Round 3 [R2-R5 P1-3]: structured Codex profiles resolve commands[] in order with extraSearchDirs locally and remotely', async () => {
  const dir = makeTmp('r3-r5-cmds-')
  const customDir = join(dir, 'custom-bin-dir')
  const emptyDir = join(dir, 'empty-path-dir')
  mkdirSync(customDir, { recursive: true })
  mkdirSync(emptyDir, { recursive: true })
  try {
    const implJs = join(customDir, 'codex-impl.mjs')
    writeFileSync(
      implJs,
      `import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.176.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.176.0' } })
  else if (m.method === 'model/list') out({ jsonrpc: '2.0', id: m.id, result: { data: [{ model: 'gpt-extra-dir', displayName: 'GPT Extra Dir', isDefault: true }] } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-extra-dir' } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    const writeLauncher = (name: string) => {
      const p = join(customDir, name)
      writeFileSync(p, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(implJs)} "$@"\n`, 'utf8')
      chmodSync(p, 0o755)
      return p
    }
    const customCodex = writeLauncher('codex')
    const customAlias = writeLauncher('codex-custom-fallback')

    // 16a) commands: ['nonexistent-codex-nightly', 'codex'] + extraSearchDirs: [customDir] (with isolated spec.env.PATH so host PATH cannot shadow)
    const a1 = createCodexAdapter(
      { command: 'nonexistent-codex-nightly', env: { PATH: emptyDir } },
      {
        profile: {
          id: 'codex-nightly',
          extends: 'codex',
          commands: ['nonexistent-codex-nightly', 'codex'],
        },
        extraSearchDirs: [customDir],
      },
    )
    try {
      const det = await a1.detect()
      assert.equal(det.found, true, 'detect() must resolve fallback commands[1] in extraSearchDirs')
      assert.equal(det.path, customCodex)
      assert.equal(det.version, '0.176.0')
      const cat = await a1.catalog!()
      assert.deepEqual(cat.models.map((m) => m.id), ['gpt-extra-dir'])
      const s = await a1.open({ sessionId: 's-extradir-1', cwd: dir })
      assert.equal(s.engineRef(), 'thr-extra-dir')
      await s.close()
    } finally {
      await a1.dispose()
    }

    // 16b) WITHOUT spec.env.PATH: commands: ['nonexistent-codex-nightly', 'codex-custom-fallback'] + extraSearchDirs: [customDir] (not on process.env.PATH!)
    const a2 = createCodexAdapter(
      { command: 'nonexistent-codex-nightly' },
      {
        profile: {
          id: 'codex-alt',
          extends: 'codex',
          commands: ['nonexistent-codex-nightly', 'codex-custom-fallback'],
        },
        extraSearchDirs: [customDir],
      },
    )
    try {
      const det = await a2.detect()
      assert.equal(det.found, true)
      assert.equal(det.path, customAlias)
      const s = await a2.open({ sessionId: 's-extradir-2', cwd: dir })
      assert.equal(s.engineRef(), 'thr-extra-dir')
      await s.close()
    } finally {
      await a2.dispose()
    }

    // 16c) Remote transport: passes extraSearchDirs and walks commands[] in order in detect(), catalog(), and open()!
    const whichCalls: Array<{ cmd: string; extraDirs?: readonly string[] | undefined }> = []
    const remoteAdapter = createCodexAdapter(
      { command: 'nonexistent-codex-nightly' },
      {
        profile: {
          id: 'codex-remote-nightly',
          extends: 'codex',
          commands: ['nonexistent-codex-nightly', 'codex'],
        },
        extraSearchDirs: ['/opt/remote-codex/bin'],
        remote: {
          id: 'ssh-cmds-host',
          label: 'ssh-cmds-host',
          which: async (cmd, extraDirs) => {
            whichCalls.push({ cmd, extraDirs })
            return cmd === 'codex' ? customCodex : undefined
          },
          exec: async () => ({ code: 0, stdout: 'codex-cli 0.176.0\n', stderr: '' }),
          spawn: ({ command, args, env }) =>
            spawnSupervisedProcess({ command, args, cwd: dir, env: { ...process.env, ...(env ?? {}) }, direct: true }),
        },
      },
    )
    try {
      const det = await remoteAdapter.detect()
      assert.equal(det.found, true)
      assert.equal(det.path, customCodex)
      assert.ok(whichCalls.some((c) => c.cmd === 'nonexistent-codex-nightly' && c.extraDirs?.[0] === '/opt/remote-codex/bin'))
      assert.ok(whichCalls.some((c) => c.cmd === 'codex' && c.extraDirs?.[0] === '/opt/remote-codex/bin'))
      const cat = await remoteAdapter.catalog!()
      assert.deepEqual(cat.models.map((m) => m.id), ['gpt-extra-dir'])
      const s = await remoteAdapter.open({ sessionId: 's-rem-cmds', cwd: dir })
      assert.equal(s.engineRef(), 'thr-extra-dir')
      await s.close()
    } finally {
      await remoteAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 17. Round 3 [R2-R3 P2-1..P2-5]: unload-flag nofeatures fallback, tight MISSING_ROLLOUT_RE, configure modeId null/'', Bot getSpec upgrade, onExit state preservation ──

test('Round 3 [R2-R3 P2-1..P2-5]: thread_unload_delay_secs fallback with empty featureArgs, tightened MISSING_ROLLOUT_RE, Bot modeId null/empty guard, Bot host getSpec on upgrade, and onExit draining-session state preservation', async () => {
  const dir = makeTmp('r3-p2-')
  try {
    // 17a) [P2-1] Empty featureArgs pool still falls back to :nofeatures when -c thread_unload_delay_secs=0 is rejected!
    const unloadLog = join(dir, 'unload-fb.jsonl')
    const unloadBin = join(dir, 'codex-reject-unload.mjs')
    writeFileSync(
      unloadBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('codex-cli 0.174.0\\n'); process.exit(0) }
appendFileSync(${JSON.stringify(unloadLog)}, JSON.stringify(args) + '\\n')
if (args.some((a) => a.includes('thread_unload_delay_secs'))) {
  process.stderr.write('error: unknown config key thread_unload_delay_secs\\n')
  process.exit(2)
}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.174.0' } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(unloadBin, 0o755)
    const emptyFeatPool = new CodexSharedServerPool({ featureArgs: [], idleStopMs: 5_000 })
    try {
      const srv = await emptyFeatPool.acquire(
        { command: unloadBin },
        { onNotification: () => {}, onRequest: () => undefined, onExit: () => {} },
        { cliVersion: '0.174.0' },
      )
      assert.equal(srv.cliVersion, '0.174.0')
      const spawns = readJsonl(unloadLog)
      assert.equal(spawns.length, 2, 'must retry without -c thread_unload_delay_secs=0 even when featureArgs is empty')
      assert.ok((spawns[0] as unknown as string[]).includes('thread_unload_delay_secs=0'))
      assert.equal((spawns[1] as unknown as string[]).includes('thread_unload_delay_secs=0'), false)
      srv.detach()
    } finally {
      await emptyFeatPool.disposeAll()
    }

    // 17b) [P2-2] Tightened MISSING_ROLLOUT_RE: compound errors with `thread thr-1:` MUST NOT match, while genuine missing thread/rollout DOES!
    const resumeLog = join(dir, 'resume-re.jsonl')
    const resumeBin = join(dir, 'codex-resume-re.mjs')
    writeFileSync(
      resumeBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(resumeLog)}
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.176.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  appendFileSync(LOG, JSON.stringify({ method: m.method, params: m.params }) + '\\n')
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.176.0' } }); return }
  if (m.method === 'thread/resume') {
    const tid = m.params?.threadId
    if (tid === 'thr-compound-model') { out({ jsonrpc: '2.0', id: m.id, error: { code: -32600, message: "Failed to resume thread thr-1: model 'gpt-5' not found" } }); return }
    if (tid === 'thr-compound-dir') { out({ jsonrpc: '2.0', id: m.id, error: { code: -32600, message: 'thread thr-1: directory /foo does not exist' } }); return }
    if (tid === 'thr-genuinely-gone') { out({ jsonrpc: '2.0', id: m.id, error: { code: -32600, message: 'thread thr-genuinely-gone not found' } }); return }
  }
  if (m.method === 'thread/start') { out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-fresh-fb' } } }); return }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(resumeBin, 0o755)
    const resumeAdapter = createCodexAdapter({ command: resumeBin })
    try {
      await assert.rejects(
        resumeAdapter.open({ sessionId: 's-cmp-1', cwd: dir, engineRef: 'thr-compound-model' }),
        /model 'gpt-5' not found/,
      )
      await assert.rejects(
        resumeAdapter.open({ sessionId: 's-cmp-2', cwd: dir, engineRef: 'thr-compound-dir' }),
        /directory \/foo does not exist/,
      )
      assert.equal(readJsonl(resumeLog).filter((c) => c.method === 'thread/start').length, 0, 'compound errors must NEVER fall back to thread/start')

      // Genuine missing thread still falls back cleanly
      const sFresh = await resumeAdapter.open({ sessionId: 's-gone-1', cwd: dir, engineRef: 'thr-genuinely-gone' })
      assert.equal(sFresh.engineRef(), 'thr-fresh-fb')
      await sFresh.close()
    } finally {
      await resumeAdapter.dispose()
    }

    // 17c) [P2-3 & P2-4] Read-only locked Bot rejects modeId: null and modeId: '' with E_FORBIDDEN,
    //      AND cached Bot host re-evaluates profile.versionRules (extraArgs) after in-place CLI upgrade!
    const botData = join(dir, 'bot-data-p2')
    const fakeHome = join(dir, 'fake-home-p2')
    mkdirSync(botData, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })
    const botUpgLog = join(dir, 'bot-upg.jsonl')
    const botUpgBin = join(dir, 'codex-bot-upg.mjs')
    const writeBotUpgBin = (ver: string) => {
      writeFileSync(
        botUpgBin,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('codex-cli ${ver}\\n'); process.exit(0) }
appendFileSync(${JSON.stringify(botUpgLog)}, JSON.stringify({ ver: '${ver}', args }) + '\\n')
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/${ver}' } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'bot-${ver}-' + (++seq) } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
        'utf8',
      )
      chmodSync(botUpgBin, 0o755)
    }
    writeBotUpgBin('0.165.0')
    const botRt = materializeBotExecutorSandbox({
      dataDir: botData,
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot_p2_upg',
        botKind: 'custom',
        executorEngine: 'codex',
        executionStance: 'readonly_mcp',
        botToken: 'tok_p2_upg',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_p2_upg/mcp',
        expectedTools: [],
        expectedMemoryTools: [],
        isolated: true,
        strictMcp: true,
        permissionMode: 'full',
      },
      parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHome },
    })
    const botAdapter = createCodexAdapter(
      { command: botUpgBin },
      {
        profile: {
          id: 'codex',
          versionRules: [
            { whenVersion: '>=0.175.0', extraArgs: ['-c', 'upgraded_bot_rule=true'] },
          ],
        },
      },
    )
    try {
      await botAdapter.detect()
      const bs1 = await botAdapter.open({ sessionId: 'bot-p2-s1', cwd: dir, botRuntime: botRt })
      // [P2-3] modeId: null and modeId: '' MUST be blocked on read-only locked Bot!
      await assert.rejects(
        botAdapter.configure!({ sessionId: 'bot-p2-s1', modeId: null }),
        /E_FORBIDDEN/,
      )
      await assert.rejects(
        botAdapter.configure!({ sessionId: 'bot-p2-s1', modeId: '' }),
        /E_FORBIDDEN/,
      )
      // Stay-in-plan / read-only remains allowed
      const stayRo = (await botAdapter.configure!({ sessionId: 'bot-p2-s1', modeId: 'read-only' })) as { hotSwitched?: boolean }
      assert.equal(stayRo.hotSwitched, true)
      await bs1.close()

      // [P2-4] In-place CLI upgrade 0.165.0 -> 0.176.0 + refreshVersion(): cached botHost MUST re-evaluate versionRules!
      writeBotUpgBin('0.176.0')
      const future = new Date(Date.now() + 5_000)
      utimesSync(botUpgBin, future, future)
      await botAdapter.refreshVersion!()
      const bs2 = await botAdapter.open({ sessionId: 'bot-p2-s2', cwd: dir, botRuntime: botRt })
      const spawns = readJsonl(botUpgLog)
      assert.equal(spawns.length, 2)
      assert.equal((spawns[0]!.args as string[]).includes('upgraded_bot_rule=true'), false)
      assert.equal((spawns[1]!.args as string[]).includes('upgraded_bot_rule=true'), true, 'cached Bot host must re-evaluate profile.versionRules after upgrade')
      await bs2.close()
    } finally {
      await botAdapter.dispose()
    }

    // 17d) [P2-5] Fresh server exiting while draining server still runs s1 MUST NOT wipe host-wide completed set!
    const crashBin = join(dir, 'codex-p2-5.mjs')
    const writeCrashBin = (ver: string, crashOnTurn: boolean) => {
      writeFileSync(
        crashBin,
        `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { process.stdout.write('codex-cli ${ver}\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/${ver}' } }); return }
  if (m.method === 'thread/start') { out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-${ver}-' + (++seq) } } }); return }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const txt = String(m.params.input?.[0]?.text ?? '')
    if (${String(crashOnTurn)}) {
      process.exit(1)
    }
    const turnId = txt === 'DUP_REPLAY' ? 'dup-turn-1' : 'turn-s1-' + (++seq)
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    if (txt === 'REPLAY_OLD_COMPLETED') {
      // Emit a stale duplicate turn/completed for 'dup-turn-1' (which ALREADY completed before srv2 crashed!)
      out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: 'dup-turn-1', status: 'completed' } } })
    }
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
        'utf8',
      )
      chmodSync(crashBin, 0o755)
    }
    writeCrashBin('0.170.0', false)
    const p25Pool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const p25Adapter = createCodexAdapter({ command: crashBin }, { pool: p25Pool })
    try {
      const s1 = await p25Adapter.open({ sessionId: 'p25-s1', cwd: dir })
      const evs1: SessionEventDraft[] = []
      s1.onEvent((e) => evs1.push(e))

      // Complete turn 'dup-turn-1' on s1 (recorded in host.completed)
      await s1.prompt('11111111-1111-4111-8111-111111111331', 'DUP_REPLAY')
      await waitFor(() => evs1.filter((e) => e.kind === 'turn_ended').length >= 1, 4_000, 's1 first turn')

      // Upgrade binary to crashing 0.176.0 -> open s2 on fresh srv2 -> crash srv2!
      writeCrashBin('0.176.0', true)
      const future = new Date(Date.now() + 5_000)
      utimesSync(crashBin, future, future)
      await p25Adapter.refreshVersion!()
      const s2 = await p25Adapter.open({ sessionId: 'p25-s2', cwd: dir })
      const evs2: SessionEventDraft[] = []
      s2.onEvent((e) => evs2.push(e))
      void s2.prompt('11111111-1111-4111-8111-111111111332', 'crash-now').catch(() => undefined)
      await waitFor(() => evs2.some((e) => e.kind === 'exited'), 4_000, 's2 server crashed')

      // s1 is STILL alive on draining srv1, and host.completed MUST still deduplicate stale 'dup-turn-1'!
      const beforeReplay = evs1.length
      await s1.prompt('11111111-1111-4111-8111-111111111333', 'REPLAY_OLD_COMPLETED')
      await waitFor(() => evs1.slice(beforeReplay).some((e) => e.kind === 'turn_ended'), 4_000, 's1 post-crash turn')
      assert.equal(
        evs1.slice(beforeReplay).filter((e) => e.kind === 'turn_ended').length,
        1,
        'srv2 exiting while s1 is still alive on draining srv1 must NOT clear host.completed and allow duplicate turn_ended',
      )
      await s1.close()
    } finally {
      await p25Adapter.dispose()
      await p25Pool.disposeAll()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 18. Track Refactor Regressions: thread/resume MCP, botPlanOpen, askSide cleanup, partial settings/update, pool & remote fixes ──

test('Track Refactor [P0]: thread/resume attaches config (aa plugin MCP) and cleanly degrades with W_CODEX_THREAD_MCP_FALLBACK + diagnostic on -32602', async () => {
  const dir = makeTmp('resume-mcp-')
  const logFile = join(dir, 'resume-mcp.jsonl')
  const bin = join(dir, 'codex-resume-mcp.mjs')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(logFile)}
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.179.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  appendFileSync(LOG, JSON.stringify({ method: m.method, params: m.params }) + '\\n')
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.179.0' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/resume') {
    if (m.params?.threadId === 'thr-reject-mcp' && m.params?.config) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown field \`config\`' } })
      return
    }
    out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: m.params?.threadId } } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    'utf8',
  )
  chmodSync(bin, 0o755)
  const adapter = createCodexAdapter({ command: bin }, { serverIdleStopMs: 5_000 })
  try {
    const pluginMcp = { serverName: 'aa', url: 'http://127.0.0.1:4310/api/v1/mcp/gateway', token: 'tok_resume_1' }

    // 18a) Modern CLI accepts `config.mcp_servers.aa` on thread/resume without fallback notice
    const sOk = await adapter.open({ sessionId: 'ses-rmcp-ok', cwd: dir, engineRef: 'thr-accept-mcp', pluginMcp })
    const evsOk: SessionEventDraft[] = []
    sOk.onEvent((e) => evsOk.push(e))
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(evsOk.some((e) => e.kind === 'notice' && (e as any).code === 'W_CODEX_THREAD_MCP_FALLBACK'), false)
    await sOk.close()

    // 18b) Older CLI rejecting `config` with -32602 falls back cleanly, emits W_CODEX_THREAD_MCP_FALLBACK, and records diagnostic
    const sFb = await adapter.open({ sessionId: 'ses-rmcp-fb', cwd: dir, engineRef: 'thr-reject-mcp', pluginMcp })
    const evsFb: SessionEventDraft[] = []
    sFb.onEvent((e) => evsFb.push(e))
    await waitFor(() => evsFb.some((e) => e.kind === 'notice' && (e as any).code === 'W_CODEX_THREAD_MCP_FALLBACK'), 2_000, 'resume MCP fallback notice')
    const diags = adapter.diagnostics?.() ?? []
    const resumeDiag = diags.find((d) => d.code === 'codex_rpc_fallback:thread/resume')
    assert.ok(resumeDiag, 'thread/resume MCP fallback must be recorded in adapter.diagnostics()')
    assert.equal(resumeDiag?.level, 'warn')
    await sFb.close()

    const resumeCalls = readJsonl(logFile).filter((c) => c.method === 'thread/resume')
    const okCall = resumeCalls.find((c) => c.params?.threadId === 'thr-accept-mcp')
    assert.deepEqual(okCall?.params?.config?.mcp_servers?.aa, {
      url: pluginMcp.url,
      http_headers: { Authorization: 'Bearer tok_resume_1' },
    })
    const fbCalls = resumeCalls.filter((c) => c.params?.threadId === 'thr-reject-mcp')
    assert.equal(fbCalls.length, 2, 'first attempt with config+excludeTurns, second strips config while keeping excludeTurns')
    assert.ok(fbCalls[0]?.params?.config?.mcp_servers?.aa)
    assert.equal(fbCalls[1]?.params?.config, undefined)
    assert.equal(fbCalls[1]?.params?.excludeTurns, true)
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Track Refactor [P1]: botPlanOpen preserves underlying write sandbox (workspace-write) after exiting Plan Mode', async () => {
  const dir = makeTmp('bot-plan-')
  const botData = join(dir, 'bot-data')
  const fakeHome = join(dir, 'fake-home')
  mkdirSync(botData, { recursive: true })
  mkdirSync(fakeHome, { recursive: true })
  const logFile = join(dir, 'bot-plan.jsonl')
  const bin = join(dir, 'codex-bot-plan.mjs')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(logFile)}
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.176.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  appendFileSync(LOG, JSON.stringify({ method: m.method, params: m.params }) + '\\n')
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.176.0' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'model/list') { out({ jsonrpc: '2.0', id: m.id, result: { data: [{ model: 'gpt-6', isDefault: true }] } }); return }
  if (m.method === 'thread/start') {
    const id = 'bot-plan-thr-' + (++seq)
    out({ jsonrpc: '2.0', id: m.id, result: { thread: { id } } })
    // Simulate Codex echoing read-only sandbox while in plan mode
    out({ jsonrpc: '2.0', method: 'thread/settings/updated', params: { threadId: id, settings: { sandbox: 'read-only', collaborationMode: 'plan' } } })
    return
  }
  if (m.method === 'thread/settings/update') { out({ jsonrpc: '2.0', id: m.id, result: {} }); return }
  if (m.method === 'turn/start') {
    const turnId = 't-' + (++seq)
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: m.params.threadId, turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: m.params.threadId, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    'utf8',
  )
  chmodSync(bin, 0o755)
  const botRt = materializeBotExecutorSandbox({
    dataDir: botData,
    hubUrl: 'http://127.0.0.1:4310',
    runtime: {
      botId: 'bot_writer_plan',
      botKind: 'custom',
      executorEngine: 'codex',
      executionStance: 'hands_on',
      nativeToolPolicy: 'project_scoped',
      botToken: 'tok_bot_plan',
      mcpPath: '/api/v1/mcp',
      memoryMcpPath: '/api/v1/bots/bot_writer_plan/mcp',
      expectedTools: [],
      expectedMemoryTools: [],
      isolated: true,
      strictMcp: true,
      permissionMode: 'write',
    },
    parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHome },
  })
  const adapter = createCodexAdapter({ command: bin }, { serverIdleStopMs: 5_000 })
  try {
    const s = await adapter.open({ sessionId: 'ses-bot-plan', cwd: dir, botRuntime: botRt, planMode: true })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    // Turn 1 in plan mode MUST stay readOnly
    await s.prompt('11111111-1111-4111-8111-111111111401', 'PLAN_TURN')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1, 3_000, 'plan turn ended')

    // Exit plan mode via configure({ planMode: false }) -> MUST restore 'workspace-write', NOT stay 'read-only'!
    const cfg = (await adapter.configure!({ sessionId: 'ses-bot-plan', planMode: false })) as { hotSwitched?: boolean; planMode?: boolean; modeId?: string }
    assert.equal(cfg.hotSwitched, true)
    assert.equal(cfg.planMode, false)
    assert.equal(cfg.modeId, 'workspace-write')

    // Turn 2 after leaving plan mode MUST send workspaceWrite sandboxPolicy!
    await s.prompt('11111111-1111-4111-8111-111111111402', 'WRITE_TURN')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2, 3_000, 'write turn ended')

    const calls = readJsonl(logFile)
    const startCall = calls.find((c) => c.method === 'thread/start')
    assert.equal(startCall?.params?.sandbox, 'read-only', 'initial thread/start while botPlanOpen is safe read-only')
    const turnCalls = calls.filter((c) => c.method === 'turn/start')
    assert.equal(turnCalls.length, 2)
    assert.deepEqual(turnCalls[0]?.params?.sandboxPolicy, { type: 'readOnly' })
    assert.equal(turnCalls[1]?.params?.sandboxPolicy?.type, 'workspaceWrite', 'leaving plan mode must restore workspaceWrite sandboxPolicy')
    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Track Refactor [P1]: askSide calls thread/delete (or falls back to thread/archive on -32601/-32600) only when ephemeral was stripped', async () => {
  const dir = makeTmp('askside-clean-')
  const logFile = join(dir, 'askside.jsonl')
  const stateFile = join(dir, 'askside-state.json')
  writeFileSync(stateFile, JSON.stringify({ mode: 'delete-ok' }))
  const bin = join(dir, 'codex-askside-clean.mjs')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(logFile)}
const STATE = ${JSON.stringify(stateFile)}
const readSt = () => JSON.parse(readFileSync(STATE, 'utf8'))
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.130.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let threadSeq = 0
let turnSeq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  appendFileSync(LOG, JSON.stringify({ method: m.method, params: m.params }) + '\\n')
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  const err = (code, message) => out({ jsonrpc: '2.0', id: m.id, error: { code, message } })
  if (m.method === 'initialize') { ok({ userAgent: 'codex_cli_rs/0.130.0' }); return }
  if (m.method === 'initialized') return
  const st = readSt()
  if (m.method === 'thread/start') {
    if (st.mode !== 'ephemeral-ok' && m.params?.ephemeral === true) {
      err(-32602, 'unknown field \`ephemeral\`')
      return
    }
    ok({ thread: { id: 'side-thr-' + (++threadSeq) } })
    return
  }
  if (m.method === 'thread/fork') {
    if (st.mode !== 'ephemeral-ok' && m.params?.ephemeral === true) {
      err(-32602, 'unknown field \`ephemeral\`')
      return
    }
    ok({ thread: { id: 'side-fork-' + (++threadSeq) } })
    return
  }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const turnId = 'st-' + (++turnSeq)
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'm-' + turnSeq, type: 'agentMessage', text: 'concise reply' } } })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.method === 'thread/delete') {
    if (st.mode === 'archive-fallback') {
      err(-32601, 'method not found')
      return
    }
    ok({})
    return
  }
  if (m.id !== undefined) ok({})
})
`,
    'utf8',
  )
  chmodSync(bin, 0o755)
  const adapter = createCodexAdapter({ command: bin }, { serverIdleStopMs: 5_000 })
  try {
    // 1) Non-ephemeral fallback + thread/delete succeeds
    const r1 = await adapter.askSide!({ mode: 'snapshot', cwd: dir, snapshot: 'u: hi', question: 'title?', timeoutMs: 5_000, maxReplyChars: 80 })
    assert.equal(r1.text, 'concise reply')

    // 2) Non-ephemeral fallback + thread/delete returns -32601 -> falls back to thread/archive!
    writeFileSync(stateFile, JSON.stringify({ mode: 'archive-fallback' }))
    const r2 = await adapter.askSide!({ mode: 'snapshot', cwd: dir, snapshot: 'u: hi', question: 'title2?', timeoutMs: 5_000, maxReplyChars: 80 })
    assert.equal(r2.text, 'concise reply')

    // 3) Non-ephemeral fork fallback also calls thread/delete
    writeFileSync(stateFile, JSON.stringify({ mode: 'delete-ok' }))
    const rFork = await adapter.askSide!({ mode: 'fork', cwd: dir, engineRef: 'root-thr-1', question: 'fork?', timeoutMs: 5_000, maxReplyChars: 80 })
    assert.equal(rFork.text, 'concise reply')

    // 4) Modern ephemeral: true accepted -> does NOT call thread/delete or thread/archive!
    writeFileSync(stateFile, JSON.stringify({ mode: 'ephemeral-ok' }))
    const r3 = await adapter.askSide!({ mode: 'snapshot', cwd: dir, snapshot: 'u: hi', question: 'title3?', timeoutMs: 5_000, maxReplyChars: 80 })
    assert.equal(r3.text, 'concise reply')

    const calls = readJsonl(logFile)
    const deletes = calls.filter((c) => c.method === 'thread/delete').map((c) => c.params?.threadId)
    const archives = calls.filter((c) => c.method === 'thread/archive').map((c) => c.params?.threadId)
    assert.deepEqual(deletes, ['side-thr-1', 'side-thr-2', 'side-fork-3'], 'must call thread/delete for non-ephemeral side threads only')
    assert.deepEqual(archives, ['side-thr-2'], 'must fall back to thread/archive when thread/delete returns -32601')
    assert.equal(deletes.includes('side-thr-4'), false, 'ephemeral side thread must NOT invoke thread/delete')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Track Refactor [P1]: -32602 unknown variant classifier, partial thread/settings/update without teardown, E_MODEL/E_EFFORT_UNSUPPORTED, and steer diagnostic', async () => {
  // Unit assertions for -32602 unknown variant
  assert.equal(
    isCodexMethodUnavailable(
      Object.assign(new Error("unknown variant `thread/settings/update`, expected one of `initialize`"), { code: -32602 }),
      'thread/settings/update',
    ),
    true,
  )
  assert.equal(
    isCodexMethodUnavailable(
      Object.assign(new Error("unknown variant `turbo`, expected one of `low`, `medium`, `high`"), { code: -32602 }),
      'thread/settings/update',
    ),
    false,
  )
  assert.equal(
    isCodexMethodUnavailable(Object.assign(new Error('unknown method: foo/bar'), { code: -32602 }), 'foo/bar'),
    true,
  )

  const dir = makeTmp('partial-settings-')
  const logFile = join(dir, 'partial.jsonl')
  const bin = join(dir, 'codex-partial.mjs')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(logFile)}
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.175.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  appendFileSync(LOG, JSON.stringify({ method: m.method, params: m.params }) + '\\n')
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  const err = (code, message) => out({ jsonrpc: '2.0', id: m.id, error: { code, message } })
  if (m.method === 'initialize') { ok({ userAgent: 'codex_cli_rs/0.175.0' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'model/list') {
    ok({ data: [{ model: 'gpt-6', isDefault: true, supportedReasoningEfforts: ['low', 'high'], additionalSpeedTiers: ['standard', 'fast'] }] })
    return
  }
  if (m.method === 'thread/start') { ok({ thread: { id: 'p-thr-' + (++seq) } }); return }
  if (m.method === 'thread/settings/update') {
    if (m.params?.model === 'missing-model') { err(-32602, 'model not found: missing-model'); return }
    if (m.params?.effort === 'high') { err(-32602, 'unsupported effort: high'); return }
    if ('sandbox' in (m.params ?? {}) || 'approvalPolicy' in (m.params ?? {})) {
      err(-32602, 'unknown field \`sandbox\`')
      return
    }
    ok({})
    return
  }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const txt = String(m.params.input?.[0]?.text ?? '')
    const turnId = 'p-turn-' + (++seq)
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    if (txt === 'HOLD_STEER_FAIL') {
      setTimeout(() => {
        out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
      }, 150)
      return
    }
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.method === 'turn/steer') {
    err(-32603, 'steer buffer full')
    return
  }
  if (m.id !== undefined) ok({})
})
`,
    'utf8',
  )
  chmodSync(bin, 0o755)
  const adapter = createCodexAdapter({ command: bin }, { serverIdleStopMs: 5_000 })
  try {
    await adapter.catalog!()
    const s = await adapter.open({ sessionId: 'ses-partial', cwd: dir, mode: 'read' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    // 1) Partial thread/settings/update: rejects `sandbox` with -32602, retries with `model` + `collaborationMode` and succeeds!
    const partialRes = (await adapter.configure!({ sessionId: 'ses-partial', model: 'gpt-6', modeId: 'workspace-write' })) as { hotSwitched?: boolean; model?: string; modeId?: string }
    assert.equal(partialRes.hotSwitched, true, 'partial thread/settings/update must NOT tear down live session')
    assert.equal(partialRes.model, 'gpt-6')
    assert.equal(partialRes.modeId, 'workspace-write')
    assert.equal(s.state(), 'idle')

    // Next turn carries `sandboxPolicy: workspaceWrite` because `sandbox` was stripped on thread/settings/update
    await s.prompt('11111111-1111-4111-8111-111111111411', 'AFTER_PARTIAL')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1, 3_000, 'after partial turn')

    // 2) Explicit invalid model / effort surface E_MODEL_UNSUPPORTED / E_EFFORT_UNSUPPORTED cleanly
    await assert.rejects(
      adapter.configure!({ sessionId: 'ses-partial', model: 'missing-model' }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_MODEL_UNSUPPORTED',
    )
    await assert.rejects(
      adapter.configure!({ sessionId: 'ses-partial', effort: 'high' }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_EFFORT_UNSUPPORTED',
    )

    // 3) steer() failure records codex_steer_failed diagnostic instead of bare silent catch
    await s.prompt('11111111-1111-4111-8111-111111111412', 'HOLD_STEER_FAIL')
    const steered = await s.steer!('11111111-1111-4111-8111-111111111413', 'nudge')
    assert.equal(steered, false)
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2, 3_000, 'steer turn done')

    const diags = adapter.diagnostics?.() ?? []
    assert.ok(diags.some((d) => d.code === 'codex_rpc_fallback:thread/settings/update'), 'partial settings fallback recorded')
    assert.ok(diags.some((d) => d.code === 'codex_steer_failed' && d.level === 'warn'), 'steer failure recorded in diagnostics')
    assert.ok(diags.some((d) => d.code === 'codex_legacy_speed_tiers'), 'legacy additionalSpeedTiers normalized and recorded')

    const calls = readJsonl(logFile)
    const afterPartialTurn = calls.find((c) => c.method === 'turn/start' && c.params?.input?.[0]?.text === 'AFTER_PARTIAL')
    assert.equal(afterPartialTurn?.params?.sandboxPolicy?.type, 'workspaceWrite')
    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Track Refactor [P1]: codex-pool multiline regexes, in-process initTier caching, transient non-poisoning, unleased handler leak fix, onOversized diagnostic, and pool.diagnostics()', async () => {
  const dir = makeTmp('pool-fixes-')
  try {
    // 1) Multiline Clap stderr matches MISSING_APP_SERVER_RE
    const multiMissingBin = join(dir, 'codex-multi-missing.mjs')
    writeFileSync(
      multiMissingBin,
      `#!/usr/bin/env node
process.stderr.write("error: unrecognized subcommand\\n  'app-server'\\n\\nUsage: codex [OPTIONS]\\n")
process.exit(2)
`,
      'utf8',
    )
    chmodSync(multiMissingBin, 0o755)
    const missPool = new CodexSharedServerPool({ idleStopMs: 5_000, featureArgs: ['-c', 'features.default_mode_request_user_input=true'] })
    try {
      await assert.rejects(
        missPool.acquire({ command: multiMissingBin }, { onNotification: () => {}, onRequest: () => undefined, onExit: () => {} }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED',
      )
    } finally {
      await missPool.disposeAll()
    }

    // 2) Multiline Clap stderr matches FEATURE_FLAG_REJECTED_RE and latches noFeaturesKeys + diagnostic
    const multiFeatLog = join(dir, 'multi-feat.jsonl')
    const multiFeatBin = join(dir, 'codex-multi-feat.mjs')
    writeFileSync(
      multiFeatBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(multiFeatLog)}, JSON.stringify(args) + '\\n')
if (args.includes('-c')) {
  process.stderr.write("error: unknown config key\\n  features.default_mode_request_user_input\\n")
  process.exit(2)
}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.160.0' } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(multiFeatBin, 0o755)
    const featPool = new CodexSharedServerPool({ idleStopMs: 5_000, featureArgs: ['-c', 'features.default_mode_request_user_input=true'] })
    try {
      const srv = await featPool.acquire({ command: multiFeatBin }, { onNotification: () => {}, onRequest: () => undefined, onExit: () => {} })
      const snap = featPool.diagnostics()
      assert.equal(snap.noFeatures, true)
      assert.ok(snap.observedVersions.includes('0.160.0'))
      assert.ok(snap.events.some((e) => e.code === 'codex_pool_no_features' && e.level === 'warn'))
      await srv.stop(true)
    } finally {
      await featPool.disposeAll()
    }

    // 3) In-process initialize tier fallback (NO process exit!) populates initTierByKey so next cold spawn starts directly at tier 1!
    const inprocLog = join(dir, 'inproc-init.jsonl')
    const inprocBin = join(dir, 'codex-inproc-init.mjs')
    writeFileSync(
      inprocBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    appendFileSync(${JSON.stringify(inprocLog)}, JSON.stringify({ pid: process.pid, params: m.params }) + '\\n')
    if (m.params?.capabilities && 'requestAttestation' in m.params.capabilities) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown field requestAttestation' } })
      return // Stay alive in-process!
    }
    out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.145.0' } })
    return
  }
  if (m.method === 'initialized') return
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(inprocBin, 0o755)
    const inprocPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    try {
      const s1 = await inprocPool.acquire({ command: inprocBin }, { onNotification: () => {}, onRequest: () => undefined, onExit: () => {} })
      assert.equal(inprocPool.diagnostics().initTier, 1, 'in-process fallback must populate initTierByKey with tier 1')
      assert.ok(inprocPool.diagnostics().events.some((e) => e.code === 'codex_pool_init_tier_fallback'))
      await s1.stop(true)

      // Second cold spawn MUST jump straight to tier 1 (1 initialize RPC, NOT 2!)
      const s2 = await inprocPool.acquire({ command: inprocBin }, { onNotification: () => {}, onRequest: () => undefined, onExit: () => {} })
      const initRows = readJsonl(inprocLog)
      assert.equal(initRows.length, 3, 'spawn 1 sent tier 0 + tier 1; spawn 2 must skip tier 0 and send only tier 1')
      assert.equal('requestAttestation' in (initRows[2]?.params?.capabilities ?? {}), false)
      await s2.stop(true)
    } finally {
      await inprocPool.disposeAll()
    }

    // 4) One-off transient crash (exit 1 without flag-rejection stderr) does NOT permanently poison noFeaturesKeys!
    const crashOnceState = join(dir, 'crash-once.json')
    const crashOnceLog = join(dir, 'crash-once.jsonl')
    writeFileSync(crashOnceState, JSON.stringify({ failOnce: true }))
    const crashOnceBin = join(dir, 'codex-crash-once.mjs')
    writeFileSync(
      crashOnceBin,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(crashOnceLog)}, JSON.stringify(args) + '\\n')
const st = JSON.parse(readFileSync(${JSON.stringify(crashOnceState)}, 'utf8'))
if (st.failOnce) {
  st.failOnce = false
  writeFileSync(${JSON.stringify(crashOnceState)}, JSON.stringify(st))
  process.stderr.write('unexpected startup hiccup\\n')
  process.exit(1)
}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(crashOnceBin, 0o755)
    const crashPool = new CodexSharedServerPool({ idleStopMs: 5_000, featureArgs: ['-c', 'features.default_mode_request_user_input=true'] })
    try {
      const first = await crashPool.acquire({ command: crashOnceBin }, { onNotification: () => {}, onRequest: () => undefined, onExit: () => {} })
      assert.equal(crashPool.diagnostics().noFeatures, false, 'one-off crash without flag-rejection stderr MUST NOT permanently latch noFeaturesKeys')
      await first.stop(true)

      // Next cold spawn MUST pass featureArgs again!
      const second = await crashPool.acquire({ command: crashOnceBin }, { onNotification: () => {}, onRequest: () => undefined, onExit: () => {} })
      const argvs = readJsonl(crashOnceLog) as unknown as string[][]
      assert.equal(argvs.length, 3)
      assert.ok(argvs[2]!.some((a) => a.includes('default_mode_request_user_input=true')), 'subsequent cold spawn after transient crash keeps featureArgs')
      await second.stop(true)
    } finally {
      await crashPool.disposeAll()
    }

    // 5) One-shot acquire() without lease does NOT leak entry.handlers AND onOversized records codex_oversized_frame!
    const leakBin = join(dir, 'codex-leak-oversized.mjs')
    writeFileSync(
      leakBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'emit/events') {
    out({ jsonrpc: '2.0', method: 'thread/name/updated', params: { threadId: 't1', threadName: 'Small' } })
    out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 't1', delta: 'X'.repeat(4000) } })
    out({ jsonrpc: '2.0', id: m.id, result: { ok: true } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(leakBin, 0o755)
    const leakPool = new CodexSharedServerPool({ idleStopMs: 5_000, maxLineChars: 1024 })
    try {
      let unleasedNotifHits = 0
      let unleasedExitFired = false
      // 10 one-shot unleased acquires: NONE should stay in entry.handlers!
      for (let i = 0; i < 10; i++) {
        await leakPool.acquire({ command: leakBin }, {
          onNotification: () => { unleasedNotifHits += 1 },
          onRequest: () => undefined,
          onExit: () => { unleasedExitFired = true },
        })
      }
      let leasedNotifHits = 0
      const leased = await leakPool.acquire({ command: leakBin }, {
        onNotification: () => { leasedNotifHits += 1 },
        onRequest: () => undefined,
        onExit: () => {},
      })
      const rel = leased.acquireLease('l-active')
      await leased.rpc.request('emit/events', {}, { timeout: 5_000 })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(unleasedNotifHits, 0, 'one-shot unleased acquires must NOT leak into entry.handlers')
      assert.equal(leasedNotifHits, 1, 'leased caller receives normal notification')

      const poolSnap = leakPool.diagnostics()
      const oversizedDiag = poolSnap.events.find((e) => e.code === 'codex_oversized_frame')
      assert.ok(oversizedDiag, 'onOversized must record codex_oversized_frame diagnostic')
      assert.equal(oversizedDiag?.level, 'warn')
      assert.equal((oversizedDiag?.detail as any)?.method, 'item/agentMessage/delta')

      rel()
      await leased.stop(true)
      assert.equal(unleasedExitFired, true, 'exitListeners still notify onExit when server stops')
    } finally {
      await leakPool.disposeAll()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Track Refactor [P1]: remote detect probe args + env forwarding, start() non-masking of SSH/auth errors, notice details without model, catalog input stamp, withheldCommands, and diagnostics()', async () => {
  const dir = makeTmp('remote-stamp-')
  try {
    // 1) Remote detect() & refreshVersion(): NO double --version when versionArgs already includes --version, AND forwards env!
    const execCalls: Array<{ command: string; args?: string[]; env?: Record<string, string> }> = []
    const remoteMock: RemoteSpawnTransport = {
      id: 'ssh-probe-test',
      label: 'ssh-probe-test',
      which: async () => '/usr/local/bin/codex',
      exec: async (o) => {
        execCalls.push({ command: o.command, ...(o.args ? { args: [...o.args] } : {}), ...(o.env ? { env: { ...o.env } } : {}) })
        return { code: 0, stdout: 'codex-cli 0.130.0\n', stderr: '' }
      },
      spawn: () => {
        // Simulate SSH drop (exit 255) on a too_old (0.130.0) remote CLI!
        return spawnSupervisedProcess({
          command: process.execPath,
          args: ['-e', 'process.stderr.write("kex_exchange_identification: connection closed\\n"); process.exit(255)'],
          cwd: dir,
          env: { ...process.env },
          direct: true,
        })
      },
    }
    const remoteAdapter = createCodexAdapter(
      { command: 'codex', env: { CUSTOM_CODEX_FLAG: 'yes' } },
      {
        remote: remoteMock,
        profile: {
          id: 'codex',
          versionArgs: ['--version'],
          installHint: 'brew upgrade codex',
          withheldCommands: ['compact', 'review'],
        },
      },
    )
    try {
      const det = await remoteAdapter.detect()
      assert.equal(det.found, true)
      assert.equal(det.version, '0.130.0')
      assert.equal(det.probeStatus, 'ok')
      assert.equal(det.upgradeHint, 'brew upgrade codex')
      assert.equal(remoteAdapter.compatibility?.()?.probeStatus, 'ok')
      assert.equal(remoteAdapter.compatibility?.()?.upgradeHint, 'brew upgrade codex')
      assert.deepEqual(execCalls[0]?.args, ['--version'], 'must NOT double-append --version when versionArgs already has --version')
      assert.equal(execCalls[0]?.env?.CUSTOM_CODEX_FLAG, 'yes', 'remote.exec must forward activeSpec.env')

      await remoteAdapter.refreshVersion!()
      assert.deepEqual(execCalls[1]?.args, ['--version'])
      assert.equal(execCalls[1]?.env?.CUSTOM_CODEX_FLAG, 'yes')

      // 2) open() on a too_old (0.130.0) remote CLI hitting SSH exit 255 MUST NOT rewrite into E_CLI_VERSION_UNSUPPORTED!
      await assert.rejects(
        remoteAdapter.open({ sessionId: 's-ssh-255', cwd: dir }),
        (err: unknown) => !(err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED') && /SSH connection.*255/i.test(String(err)),
      )
    } finally {
      await remoteAdapter.dispose()
    }

    // 3) Local too_old CLI failing with auth error MUST NOT be masked as E_CLI_VERSION_UNSUPPORTED
    const authFailBin = join(dir, 'codex-auth-fail.mjs')
    writeFileSync(
      authFailBin,
      `#!/usr/bin/env node
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.130.0\\n'); process.exit(0) }
process.stderr.write('Error: authentication required — run codex login\\n')
process.exit(1)
`,
      'utf8',
    )
    chmodSync(authFailBin, 0o755)
    const authAdapter = createCodexAdapter({ command: authFailBin })
    try {
      await authAdapter.detect()
      await assert.rejects(
        authAdapter.open({ sessionId: 's-auth-130', cwd: dir }),
        (err: unknown) => !(err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED') && /authentication required/i.test(String(err)),
      )
    } finally {
      await authAdapter.dispose()
    }

    // 4) E_CLI_VERSION_UNSUPPORTED notice without model name still carries installedVersion + profile.installHint,
    //    catalog() refreshes immediately on $CODEX_HOME/config.toml change or bypassCache: true,
    //    profile.withheldCommands filters slash commands, and adapter.diagnostics() merges pool + RPC downgrades!
    const codexHome = join(dir, 'codex-home')
    mkdirSync(codexHome, { recursive: true })
    const cfgToml = join(codexHome, 'config.toml')
    writeFileSync(cfgToml, 'model = "gpt-a"\n', 'utf8')
    const stampLog = join(dir, 'stamp-cat.jsonl')
    const stampBin = join(dir, 'codex-stamp.mjs')
    writeFileSync(
      stampBin,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(stampLog)}
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.175.0\\n'); process.exit(0) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  appendFileSync(LOG, JSON.stringify({ method: m.method }) + '\\n')
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result })
  if (m.method === 'initialize') {
    if (m.params?.capabilities && 'requestAttestation' in m.params.capabilities) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown field requestAttestation' } })
      return
    }
    ok({ userAgent: 'codex_cli_rs/0.175.0' })
    return
  }
  if (m.method === 'initialized') return
  if (m.method === 'model/list') {
    const raw = readFileSync(join(process.env.CODEX_HOME, 'config.toml'), 'utf8')
    const match = /model\\s*=\\s*"([^"]+)"/.exec(raw)
    const id = match?.[1] ?? 'gpt-a'
    ok({ data: [{ model: id, displayName: id, isDefault: true }] })
    return
  }
  if (m.method === 'config/read') {
    if (m.params && 'cwd' in m.params) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown field cwd' } })
      return
    }
    ok({ config: {} })
    return
  }
  if (m.method === 'thread/start') { ok({ thread: { id: 'st-thr-' + (++seq) } }); return }
  if (m.method === 'turn/start') {
    const tid = m.params.threadId
    const turnId = 'st-turn-' + (++seq)
    ok({ turn: { id: turnId } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    // Emit a generic "model requires a newer version of Codex" WITHOUT quoting a specific model name!
    out({
      jsonrpc: '2.0',
      method: 'error',
      params: {
        threadId: tid,
        turnId,
        willRetry: false,
        error: { message: 'This model requires a newer version of Codex.', codexErrorInfo: 'badRequest' },
      },
    })
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (m.id !== undefined) ok({})
})
`,
      'utf8',
    )
    chmodSync(stampBin, 0o755)
    const stampAdapter = createCodexAdapter(
      { command: stampBin, env: { CODEX_HOME: codexHome } },
      {
        serverIdleStopMs: 5_000,
        profile: {
          id: 'codex',
          installHint: 'npm install -g @openai/codex@next',
          withheldCommands: ['compact', 'review'],
        },
      },
    )
    try {
      const det = await stampAdapter.detect()
      assert.equal(det.probeStatus, 'ok')
      assert.equal(det.compatStatus, 'supported')
      assert.equal(det.upgradeHint, undefined, 'supported version must not emit upgradeHint')

      // Cached catalog hit vs config.toml invalidation vs bypassCache
      const cat1 = await stampAdapter.catalog!()
      assert.equal(cat1.model, 'gpt-a')
      const countAfter1 = readJsonl(stampLog).filter((c) => c.method === 'model/list').length
      const cat1Cached = await stampAdapter.catalog!()
      assert.equal(cat1Cached.model, 'gpt-a')
      assert.equal(readJsonl(stampLog).filter((c) => c.method === 'model/list').length, countAfter1, 'unchanged stamp serves cached catalog')

      // Edit $CODEX_HOME/config.toml -> computeCatalogInputStamp immediately invalidates cache!
      writeFileSync(cfgToml, 'model = "gpt-b"\n', 'utf8')
      const cat2 = await stampAdapter.catalog!()
      assert.equal(cat2.model, 'gpt-b', 'editing $CODEX_HOME/config.toml must immediately refresh catalog()')
      const countAfter2 = readJsonl(stampLog).filter((c) => c.method === 'model/list').length
      assert.equal(countAfter2, countAfter1 + 1)

      // bypassCache: true forces a fresh RPC even with unchanged stamp
      await stampAdapter.catalog!({ bypassCache: true })
      assert.equal(readJsonl(stampLog).filter((c) => c.method === 'model/list').length, countAfter2 + 1)

      // profile.withheldCommands hides 'compact' and 'review'
      const cmds = await stampAdapter.listCommands!({ cwd: dir })
      assert.equal(cmds.commands.some((c) => c.name === 'compact'), false, 'withheld command compact must be filtered')
      assert.equal(cmds.commands.some((c) => c.name === 'review'), false, 'withheld command review must be filtered')
      assert.equal(cmds.commands.some((c) => c.name === 'plan'), true)

      // Notice without model name STILL attaches details.installedVersion and details.upgradeHint!
      const s = await stampAdapter.open({ sessionId: 'ses-notice-nomodel', cwd: dir })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('11111111-1111-4111-8111-111111111421', 'trigger-notice')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 3_000, 'notice turn ended')
      const notice = evs.find((e) => e.kind === 'notice' && (e as any).code === 'E_CLI_VERSION_UNSUPPORTED') as Extract<SessionEventDraft, { kind: 'notice' }> | undefined
      assert.ok(notice, 'E_CLI_VERSION_UNSUPPORTED notice emitted')
      assert.equal((notice!.details as any)?.model, undefined)
      assert.equal((notice!.details as any)?.installedVersion, '0.175.0')
      assert.equal((notice!.details as any)?.upgradeHint, 'npm install -g @openai/codex@next')

      // adapter.diagnostics() merges BOTH pool init-tier downgrade AND RPC fallback (config/read)!
      await stampAdapter.catalog!({ bypassCache: true }) // triggers config/read with cwd -> falls back to bare!
      const diags = stampAdapter.diagnostics?.() ?? []
      assert.ok(diags.some((d) => d.code === 'codex_pool_init_tier_fallback'), 'pool init-tier downgrade surfaced via adapter.diagnostics()')
      assert.ok(diags.some((d) => d.code === 'codex_rpc_fallback:config/read'), 'RPC fallback surfaced via adapter.diagnostics()')

      // detect() also exposes active diagnostics!
      const det2 = await stampAdapter.detect()
      assert.ok((det2.diagnostics ?? []).some((d) => d.code === 'codex_pool_init_tier_fallback'))
      await s.close()
    } finally {
      await stampAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 1 Codex review regressions ───────────────────────────────────────────────────────────────────────────

test('Round 1 [P1-4, P1-7, P0-3, P1-2, P1-3, P2-4, P2-7]: dead-peer askSide, Bot systemContract protection, profile.fallbackArgs, per-flag -c refusal, resume tier-2 guard, pending detach, diagnostics & remote probe', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r1-fixes-')
  try {
    // 1) [P1-4] askSide() exits immediately when the Codex server crashes mid-turn (no 5-10s hang on dead rpc.closed)
    const crashSideBin = join(dir, 'codex-crash-side.mjs')
    writeFileSync(
      crashSideBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start') {
    if (m.params?.ephemeral) { out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown field ephemeral' } }); return }
    out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'side-crash-thr' } } })
    return
  }
  if (m.method === 'turn/start') {
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'side-crash-turn' } } })
    setTimeout(() => process.exit(1), 20)
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(crashSideBin, 0o755)
    const crashSideAdapter = createCodexAdapter({ command: crashSideBin }, { serverIdleStopMs: 5_000 })
    try {
      const t0 = Date.now()
      await assert.rejects(
        crashSideAdapter.askSide!({
          mode: 'snapshot',
          cwd: dir,
          snapshot: 'user: hi',
          question: 'summary?',
          timeoutMs: 8_000,
          maxReplyChars: 200,
        }),
      )
      const elapsed = Date.now() - t0
      assert.ok(elapsed < 2_500, `askSide on crashed server must reject immediately without waiting on cleanup RPCs (took ${elapsed}ms)`)
    } finally {
      await crashSideAdapter.dispose()
    }

    // 2) [P1-7] Isolated Bot systemContract (developerInstructions) is NEVER stripped by minimal fallback;
    //    ordinary sessions ONLY fall back to minimal when the -32602 mentions developerInstructions / unknown field.
    const botContractLog = join(dir, 'bot-contract.jsonl')
    const botContractBin = join(dir, 'codex-bot-contract.mjs')
    writeFileSync(
      botContractBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(botContractLog)}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  appendFileSync(LOG, JSON.stringify({ method: m.method, params: m.params }) + '\\n')
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    if (m.params?.cwd && String(m.params.cwd).includes('unrelated-err')) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid params: cwd does not exist' } })
      return
    }
    if (m.params && 'developerInstructions' in m.params) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown field \`developerInstructions\`' } })
      return
    }
    out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'should-not-open-without-contract' } } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(botContractBin, 0o755)
    const botContractAdapter = createCodexAdapter({ command: botContractBin }, { serverIdleStopMs: 5_000 })
    try {
      const botData = join(dir, 'bot-rt')
      const fakeHome = join(dir, 'bot-home')
      mkdirSync(botData, { recursive: true })
      mkdirSync(fakeHome, { recursive: true })
      const botSandbox = {
        ...materializeBotExecutorSandbox({
          dataDir: botData,
          hubUrl: 'http://127.0.0.1:4100',
          runtime: {
            botId: 'bot-contract-1',
            botKind: 'custom',
            executorEngine: 'codex',
            botToken: 'tok-bot-contract',
            mcpPath: '/api/v1/mcp',
            memoryMcpPath: '/api/v1/bots/bot-contract-1/mcp',
            expectedTools: [],
            expectedMemoryTools: [],
            isolated: true,
            strictMcp: true,
            permissionMode: 'read',
          },
          parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHome },
        }),
        systemContract: 'STRICT BOT CONTRACT: NEVER VIOLATE',
      }
      await assert.rejects(
        botContractAdapter.open({
          sessionId: 's-bot-contract-start',
          cwd: dir,
          botRuntime: botSandbox,
        }),
        /developerInstructions/i,
      )
      await assert.rejects(
        botContractAdapter.open({
          sessionId: 's-bot-contract-resume',
          cwd: dir,
          engineRef: 'thr-bot-existing',
          botRuntime: botSandbox,
        }),
        /developerInstructions/i,
      )
      const botCalls = readJsonl(botContractLog).filter((c) => c.method === 'thread/start' || c.method === 'thread/resume')
      assert.ok(botCalls.length >= 2)
      for (const c of botCalls) {
        assert.equal(
          c.params?.developerInstructions,
          'STRICT BOT CONTRACT: NEVER VIOLATE',
          `isolated Bot ${c.method} must NEVER strip developerInstructions via minimal fallback`,
        )
      }

      // Ordinary session hitting unrelated -32602 MUST NOT strip developerInstructions via minimal fallback!
      const unrelatedCwd = join(dir, 'unrelated-err')
      mkdirSync(unrelatedCwd, { recursive: true })
      await assert.rejects(
        botContractAdapter.open({
          sessionId: 's-ord-unrelated',
          cwd: unrelatedCwd,
          system: 'Ordinary instructions',
        }),
        /cwd does not exist/i,
      )
      const ordUnrelatedCalls = readJsonl(botContractLog).filter(
        (c) => c.method === 'thread/start' && String(c.params?.cwd ?? '').includes('unrelated-err'),
      )
      assert.ok(ordUnrelatedCalls.length >= 1)
      assert.equal(
        ordUnrelatedCalls.every((c) => c.params?.developerInstructions === 'Ordinary instructions'),
        true,
        'ordinary session must NOT drop developerInstructions on unrelated -32602 errors',
      )

      // Ordinary session hitting explicit unknown field `developerInstructions` DOES step down to minimal!
      const sOrd = await botContractAdapter.open({
        sessionId: 's-ord-devinst-strip',
        cwd: dir,
        system: 'Ordinary instructions',
      })
      assert.equal(sOrd.engineRef(), 'should-not-open-without-contract')
      await sOrd.close()
    } finally {
      await botContractAdapter.dispose()
    }

    // 3) [P0-3] profile.fallbackArgs wired into CodexSharedServerPool: retries once on startup unknown-flag error and records codex_profile_fallback_args
    const fbLog = join(dir, 'profile-fb.jsonl')
    const fbBin = join(dir, 'codex-profile-fb.mjs')
    writeFileSync(
      fbBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('codex-cli 0.175.0\\n'); process.exit(0) }
appendFileSync(${JSON.stringify(fbLog)}, JSON.stringify(args) + '\\n')
if (args.includes('--experimental-primary-flag')) {
  process.stderr.write("error: unexpected argument '--experimental-primary-flag'\\n")
  process.exit(2)
}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } })
  else if (m.method === 'thread/start') out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-fb-ok' } } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(fbBin, 0o755)
    const fbAdapter = createCodexAdapter(
      { command: fbBin },
      {
        serverIdleStopMs: 5_000,
        profile: {
          id: 'codex',
          args: ['--experimental-primary-flag'],
          fallbackArgs: ['--legacy-compat-flag'],
        },
      },
    )
    try {
      const s = await fbAdapter.open({ sessionId: 's-fb-1', cwd: dir })
      assert.equal(s.engineRef(), 'thr-fb-ok')
      const argvs = readJsonl(fbLog) as unknown as string[][]
      assert.equal(argvs.length, 2, 'must try primary args once then retry with fallbackArgs')
      assert.equal(argvs[0]!.includes('--experimental-primary-flag'), true)
      assert.equal(argvs[1]!.includes('--legacy-compat-flag'), true)
      assert.equal(argvs[1]!.includes('--experimental-primary-flag'), false)
      const diags = fbAdapter.diagnostics?.() ?? []
      const fbDiag = diags.find((d) => d.code === 'codex_profile_fallback_args')
      assert.ok(fbDiag, `expected codex_profile_fallback_args diagnostic in ${JSON.stringify(diags)}`)
      assert.equal(fbDiag?.level, 'warn')
      await s.close()
    } finally {
      await fbAdapter.dispose()
    }

    // 4) [P1-2 (1B)] Per-flag `-c` refusal drops ONLY the refused flag and preserves the other `-c` flag!
    const perFlagLog = join(dir, 'per-flag.jsonl')
    const perFlagBin = join(dir, 'codex-per-flag.mjs')
    writeFileSync(
      perFlagBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(perFlagLog)}, JSON.stringify(args) + '\\n')
if (args.some((a) => a.includes('thread_unload_delay_secs'))) {
  process.stderr.write("error: unknown config key 'thread_unload_delay_secs'\\n")
  process.exit(2)
}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.160.0' } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(perFlagBin, 0o755)
    const perFlagPool = new CodexSharedServerPool({
      idleStopMs: 5_000,
      featureArgs: ['-c', 'features.default_mode_request_user_input=true'],
    })
    try {
      const s1 = await perFlagPool.acquire(
        { command: perFlagBin },
        { onNotification: () => {}, onRequest: () => undefined, onExit: () => {} },
        { cliVersion: '0.160.0' },
      )
      const snap = perFlagPool.diagnostics()
      assert.equal(snap.noFeatures, true, 'backwards-compatible noFeatures flag remains true')
      assert.equal(snap.noFeaturesKeys.length, 1)
      const refusedLists = Object.values(snap.refusedConfigFlags)
      assert.equal(refusedLists.length, 1)
      assert.deepEqual(refusedLists[0], ['thread_unload_delay_secs=0'], 'ONLY thread_unload_delay_secs=0 may be recorded as refused')

      const argvs1 = readJsonl(perFlagLog) as unknown as string[][]
      assert.equal(argvs1.length, 2)
      assert.equal(argvs1[0]!.includes('features.default_mode_request_user_input=true'), true)
      assert.equal(argvs1[0]!.includes('thread_unload_delay_secs=0'), true)
      assert.equal(argvs1[1]!.includes('features.default_mode_request_user_input=true'), true, 'must KEEP non-refused feature flag')
      assert.equal(argvs1[1]!.includes('thread_unload_delay_secs=0'), false, 'must DROP only refused unload flag')
      await s1.stop(true)

      // Second cold spawn starts directly with features.default_mode_request_user_input=true and without thread_unload_delay_secs=0
      const s2 = await perFlagPool.acquire(
        { command: perFlagBin },
        { onNotification: () => {}, onRequest: () => undefined, onExit: () => {} },
        { cliVersion: '0.160.0' },
      )
      const argvs2 = readJsonl(perFlagLog) as unknown as string[][]
      assert.equal(argvs2.length, 3, 'second cold spawn must succeed on first attempt using latched per-flag refusal')
      assert.equal(argvs2[2]!.includes('features.default_mode_request_user_input=true'), true)
      assert.equal(argvs2[2]!.includes('thread_unload_delay_secs=0'), false)
      await s2.stop(true)
    } finally {
      await perFlagPool.disposeAll()
    }

    // 5) [P2-7] PooledCodexServer.detach() called while leased completes detachExitListener upon final lease release
    const detachBin = join(dir, 'codex-detach.mjs')
    writeFileSync(
      detachBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } })
  else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(detachBin, 0o755)
    const detachPool = new CodexSharedServerPool({ idleStopMs: 60_000 })
    try {
      let handle1ExitCount = 0
      let handle2ExitCount = 0
      const h1 = await detachPool.acquire({ command: detachBin }, {
        onNotification: () => {},
        onRequest: () => undefined,
        onExit: () => { handle1ExitCount += 1 },
      })
      const h2 = await detachPool.acquire({ command: detachBin }, {
        onNotification: () => {},
        onRequest: () => undefined,
        onExit: () => { handle2ExitCount += 1 },
      })
      const rel1 = h1.acquireLease('l1')
      const rel2 = h2.acquireLease('l2')
      // Call detach() on h1 WHILE h1 still holds an active lease -> deferred until rel1()!
      h1.detach()
      rel1()
      // Now stop the shared server -> h1 must NOT receive onExit, while still-attached h2 DOES!
      await h2.stop(true)
      rel2()
      assert.equal(handle1ExitCount, 0, 'handle detached while leased must finish detaching exitListener on final lease release')
      assert.equal(handle2ExitCount, 1, 'still-attached sibling handle receives onExit')
    } finally {
      await detachPool.disposeAll()
    }

    // 6) [P2-4] thread/resume tier 2 (`no-mcp-with-excludeTurns`) is skipped when tier 0 already failed on excludeTurns
    const resumeTierLog = join(dir, 'resume-tier2.jsonl')
    const resumeTierBin = join(dir, 'codex-resume-tier2.mjs')
    writeFileSync(
      resumeTierBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = ${JSON.stringify(resumeTierLog)}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  appendFileSync(LOG, JSON.stringify({ method: m.method, params: m.params }) + '\\n')
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.179.0' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/resume') {
    if (m.params?.excludeTurns) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown field \`excludeTurns\`' } })
      return
    }
    if (m.params?.config) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown field \`mcp_servers\`' } })
      return
    }
    out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: m.params.threadId } } })
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(resumeTierBin, 0o755)
    const resumeTierAdapter = createCodexAdapter({ command: resumeTierBin }, { serverIdleStopMs: 5_000 })
    try {
      const s = await resumeTierAdapter.open({
        sessionId: 's-resume-t2',
        cwd: dir,
        engineRef: 'thr-resume-t2',
        pluginMcp: { serverName: 'aa', url: 'http://127.0.0.1:9999/mcp', token: 'tok' },
      })
      assert.equal(s.engineRef(), 'thr-resume-t2')
      const resumeCalls = readJsonl(resumeTierLog).filter((c) => c.method === 'thread/resume')
      assert.equal(resumeCalls.length, 3, 'must call tier 0 -> tier 1 -> baseline (skipping tier 2 no-mcp-with-excludeTurns!)')
      assert.equal(Boolean(resumeCalls[0]!.params?.excludeTurns && resumeCalls[0]!.params?.config), true)
      assert.equal(Boolean(!resumeCalls[1]!.params?.excludeTurns && resumeCalls[1]!.params?.config), true)
      assert.equal(Boolean(!resumeCalls[2]!.params?.excludeTurns && !resumeCalls[2]!.params?.config), true)
      await s.close()
    } finally {
      await resumeTierAdapter.dispose()
    }

    // 7) [P1-3 (1B)] config/read failure records codex_config_read_failed diagnostic AND remote probeRemoteCliVersion normalizes exit 124 -> timeout
    const cfgFailBin = join(dir, 'codex-cfg-fail.mjs')
    writeFileSync(
      cfgFailBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.175.0' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'model/list') { out({ jsonrpc: '2.0', id: m.id, result: { data: [{ model: 'gpt-5', isDefault: true }] } }); return }
  if (m.method === 'config/read') { out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } }); return }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(cfgFailBin, 0o755)
    const cfgFailAdapter = createCodexAdapter({ command: cfgFailBin }, { serverIdleStopMs: 5_000 })
    try {
      await cfgFailAdapter.catalog!()
      assert.ok(
        (cfgFailAdapter.diagnostics?.() ?? []).some((d) => d.code === 'codex_config_read_failed'),
        'config/read catch must record codex_config_read_failed diagnostic',
      )
    } finally {
      await cfgFailAdapter.dispose()
    }

    const remoteTimeout: RemoteSpawnTransport = {
      id: 'ssh-timeout-124',
      label: 'ssh-timeout-124',
      which: async () => '/usr/bin/codex',
      exec: async () => ({ code: 124, stdout: '', stderr: 'timed out' }),
      spawn: () => { throw new Error('unexpected spawn') },
    }
    const remoteTimeoutAdapter = createCodexAdapter({ command: 'codex' }, { remote: remoteTimeout })
    try {
      const det = await remoteTimeoutAdapter.detect()
      assert.equal(det.found, true)
      assert.equal(det.probeStatus, 'timeout', 'probeRemoteCliVersion must normalize exit code 124 to timeout')
    } finally {
      await remoteTimeoutAdapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 2 Codex multi-version review regressions ──────────────────────────────────────────────────────────────

test('Round 2 [2B P1-1, P1-3, P1-4, P2-5]: profile minimumVersions[], versionPattern (local+remote), authCheck (local+remote), cold open() post-handshake versionRules enforceMinimumVersion/ignoreMinimumVersion, and custom profile display name', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('r2-review-')
  try {
    // 1) [2B P1-1 + P2-5] profile.minimumVersions[] multi-release-line floor + custom profile display name
    const writeVerBin = (name: string, verOutput: string, authMode: 'yes' | 'no' = 'yes'): string => {
      const p = join(dir, name)
      writeFileSync(
        p,
        `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write(${JSON.stringify(verOutput)} + '\\n'); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'status') {
  if (${JSON.stringify(authMode)} === 'yes') { process.stdout.write('Logged in as alice@acme.dev\\n'); process.exit(0) }
  process.stderr.write('Not logged in\\n'); process.exit(1)
}
process.exit(0)
`,
        'utf8',
      )
      chmodSync(p, 0o755)
      return p
    }

    const multiFloorProfile = {
      id: 'codex-acme',
      extends: 'codex',
      name: 'Acme Codex',
      minimumVersions: ['0.140.0', '1.2.0'],
      installHint: 'brew upgrade acme-codex',
      versionPattern: 'actual=([0-9]+\\.[0-9]+\\.[0-9]+)',
    }

    // 0.135.0 < 0.140.0 -> too_old (0.x line) with custom display name "Acme Codex"
    const bin0Old = writeVerBin('codex-0-old.mjs', 'acme-codex build=99.0.0 actual=0.135.0')
    const a0Old = createCodexAdapter({ command: bin0Old }, { profile: multiFloorProfile })
    try {
      const det = await a0Old.detect()
      assert.equal(det.found, true)
      assert.equal(det.version, '0.135.0', 'versionPattern must extract actual=0.135.0 instead of build=99.0.0')
      assert.equal(det.compatStatus, 'too_old')
      assert.equal(det.minimumVersion, '0.140.0')
      assert.match(det.compatWarning ?? '', /Acme Codex/, 'compat warning must use custom profile display name')
      assert.equal(det.upgradeHint, 'brew upgrade acme-codex')
      assert.equal(det.signedIn, 'unknown', 'without authCheck, signedIn falls back to unknown')
    } finally {
      await a0Old.dispose()
    }

    // 0.145.0 >= 0.140.0 -> supported (0.x line)
    const bin0Ok = writeVerBin('codex-0-ok.mjs', 'acme-codex build=99.0.0 actual=0.145.0')
    const a0Ok = createCodexAdapter({ command: bin0Ok }, { profile: multiFloorProfile })
    try {
      const det = await a0Ok.detect()
      assert.equal(det.version, '0.145.0')
      assert.equal(det.compatStatus, 'supported')
      assert.equal(det.minimumVersion, '0.140.0')
      assert.equal(det.upgradeHint, undefined)
    } finally {
      await a0Ok.dispose()
    }

    // 1.1.0 < 1.2.0 -> too_old (1.x line!)
    const bin1Old = writeVerBin('codex-1-old.mjs', 'acme-codex build=99.0.0 actual=1.1.0')
    const a1Old = createCodexAdapter({ command: bin1Old }, { profile: multiFloorProfile })
    try {
      const det = await a1Old.detect()
      assert.equal(det.version, '1.1.0')
      assert.equal(det.compatStatus, 'too_old')
      assert.equal(det.minimumVersion, '1.2.0')
      assert.match(det.compatWarning ?? '', /Acme Codex/)
      // Refresh also uses versionPattern!
      await a1Old.refreshVersion?.()
      assert.equal(a1Old.version?.(), '1.1.0')
    } finally {
      await a1Old.dispose()
    }

    // 1.2.5 >= 1.2.0 -> supported (1.x line!)
    const bin1Ok = writeVerBin('codex-1-ok.mjs', 'acme-codex build=99.0.0 actual=1.2.5')
    const a1Ok = createCodexAdapter({ command: bin1Ok }, { profile: multiFloorProfile })
    try {
      const det = await a1Ok.detect()
      assert.equal(det.version, '1.2.5')
      assert.equal(det.compatStatus, 'supported')
      assert.equal(det.minimumVersion, '1.2.0')
    } finally {
      await a1Ok.dispose()
    }

    // 2) [2B P1-3] profile.authCheck (local yes/no + remote yes/no + remote versionPattern)
    const authProfile = {
      id: 'codex-auth',
      extends: 'codex',
      name: 'Acme Auth Codex',
      versionPattern: 'actual=([0-9]+\\.[0-9]+\\.[0-9]+)',
      minimumVersions: ['0.140.0', '1.2.0'],
      authCheck: {
        args: ['auth', 'status'],
        signedInPattern: 'Logged in as',
        signedOutPattern: 'Not logged in',
      },
    }
    const binAuthYes = writeVerBin('codex-auth-yes.mjs', 'acme build=88.0.0 actual=1.3.0', 'yes')
    const aAuthYes = createCodexAdapter({ command: binAuthYes }, { profile: authProfile })
    try {
      const det = await aAuthYes.detect()
      assert.equal(det.version, '1.3.0')
      assert.equal(det.signedIn, 'yes', 'local detect() must run profile.authCheck and report signedIn=yes')
    } finally {
      await aAuthYes.dispose()
    }

    const binAuthNo = writeVerBin('codex-auth-no.mjs', 'acme build=88.0.0 actual=1.3.0', 'no')
    const aAuthNo = createCodexAdapter({ command: binAuthNo }, { profile: authProfile })
    try {
      const det = await aAuthNo.detect()
      assert.equal(det.version, '1.3.0')
      assert.equal(det.signedIn, 'no', 'local detect() must run profile.authCheck and report signedIn=no')
    } finally {
      await aAuthNo.dispose()
    }

    let remoteSignedIn = true
    const remoteTransport: RemoteSpawnTransport = {
      id: 'ssh-r2-auth',
      label: 'ssh-r2-auth',
      which: async () => '/usr/local/bin/codex',
      exec: async ({ args = [] }) => {
        if (args.includes('--version')) {
          return { code: 0, stdout: 'acme-remote build=77.0.0 actual=1.1.5\n', stderr: '' }
        }
        if (args[0] === 'auth' && args[1] === 'status') {
          return remoteSignedIn
            ? { code: 0, stdout: 'Logged in as remote@acme.dev\n', stderr: '' }
            : { code: 1, stdout: '', stderr: 'Not logged in\n' }
        }
        return { code: 1, stdout: '', stderr: 'unknown args' }
      },
      spawn: () => { throw new Error('unexpected spawn') },
    }
    const aRemote = createCodexAdapter({ command: 'codex' }, { remote: remoteTransport, profile: authProfile })
    try {
      const det1 = await aRemote.detect()
      assert.equal(det1.found, true)
      assert.equal(det1.version, '1.1.5', 'remote detect() must apply profile.versionPattern')
      assert.equal(det1.compatStatus, 'too_old', 'remote detect() must apply profile.minimumVersions[]')
      assert.equal(det1.minimumVersion, '1.2.0')
      assert.match(det1.compatWarning ?? '', /Acme Auth Codex/)
      assert.equal(det1.signedIn, 'yes', 'remote detect() must invoke profile.authCheck -> yes')

      remoteSignedIn = false
      const det2 = await aRemote.detect()
      assert.equal(det2.signedIn, 'no', 'remote detect() must invoke profile.authCheck -> no')

      await aRemote.refreshVersion?.()
      assert.equal(aRemote.version?.(), '1.1.5', 'remote refreshVersion() must apply profile.versionPattern')
    } finally {
      await aRemote.dispose()
    }

    // 3) [2B P1-4 + P2-5] Cold open() post-handshake re-evaluates versionRules[].enforceMinimumVersion
    //    AND ignoreMinimumVersion, using custom profile display name in E_CLI_VERSION_UNSUPPORTED!
    const coldOldBin = join(dir, 'codex-cold-old.mjs')
    writeFileSync(
      coldOldBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
// Refuse --version so cold open() starts with unknown version until initialize.userAgent arrives!
if (process.argv.includes('--version')) { process.exit(2) }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.130.0' } }); return }
  if (m.method === 'thread/start') { out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-cold-ok' } } }); return }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(coldOldBin, 0o755)

    // 3a) Cold open() with versionRules[] enabling enforceMinimumVersion for <0.140.0 MUST reject post-handshake with custom profile name!
    const coldEnforcePool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const coldEnforceAdapter = createCodexAdapter(
      { command: coldOldBin },
      {
        pool: coldEnforcePool,
        profile: {
          id: 'codex-cold-enforce',
          extends: 'codex',
          name: 'Acme Cold Codex',
          installHint: 'brew upgrade acme-cold',
          versionRules: [
            { whenVersion: '<0.140.0', minimumVersion: '0.140.0', enforceMinimumVersion: true },
          ],
        },
      },
    )
    try {
      assert.equal(coldEnforceAdapter.version?.(), undefined, 'must start completely cold (version unknown)')
      await assert.rejects(
        () => coldEnforceAdapter.open({ sessionId: 's-cold-enf', cwd: dir }),
        (err: unknown) => {
          assert.ok(err instanceof ProtocolError, `expected ProtocolError, got ${String(err)}`)
          assert.equal(err.code, 'E_CLI_VERSION_UNSUPPORTED')
          assert.match(err.message, /Acme Cold Codex/, 'error message must use custom profile display name')
          assert.match(err.message, /0\.140\.0/)
          return true
        },
      )
    } finally {
      await coldEnforceAdapter.dispose()
      await coldEnforcePool.disposeAll()
    }

    // 3b) Cold open() with top-level enforceMinimumVersion: true (and options.enforceMinimumVersion: true)
    //     BUT versionRules[] setting ignoreMinimumVersion: true for <0.140.0 MUST NOT reject!
    const coldIgnorePool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const coldIgnoreAdapter = createCodexAdapter(
      { command: coldOldBin },
      {
        pool: coldIgnorePool,
        enforceMinimumVersion: true,
        profile: {
          id: 'codex-cold-ignore',
          extends: 'codex',
          name: 'Acme Ignored Codex',
          enforceMinimumVersion: true,
          versionRules: [
            { whenVersion: '<0.140.0', minimumVersion: '0.140.0', ignoreMinimumVersion: true },
          ],
        },
      },
    )
    try {
      const s = await coldIgnoreAdapter.open({ sessionId: 's-cold-ign', cwd: dir })
      assert.equal(s.engineRef(), 'thr-cold-ok')
      assert.equal(coldIgnoreAdapter.compatibility?.()?.status, 'outdated')
      await s.close()
    } finally {
      await coldIgnoreAdapter.dispose()
      await coldIgnorePool.disposeAll()
    }

    // 3c) Pre-handshake refusal also honors ignoreMinimumVersion: true and uses custom profile display name when enforced!
    const preEnforceAdapter = createCodexAdapter(
      { command: bin0Old },
      {
        profile: {
          ...multiFloorProfile,
          enforceMinimumVersion: true,
        },
      },
    )
    try {
      await preEnforceAdapter.detect()
      await assert.rejects(
        () => preEnforceAdapter.open({ sessionId: 's-pre-enf', cwd: dir }),
        (err: unknown) => {
          assert.ok(err instanceof ProtocolError)
          assert.equal(err.code, 'E_CLI_VERSION_UNSUPPORTED')
          assert.match(err.message, /Acme Codex/)
          return true
        },
      )
    } finally {
      await preEnforceAdapter.dispose()
    }

    // 3d) Startup compat failure (unknown flag) when too_old also uses custom profile display name!
    const failStartBin = join(dir, 'codex-fail-start.mjs')
    writeFileSync(
      failStartBin,
      `#!/usr/bin/env node
if (process.argv.includes('--version')) { process.stdout.write('acme-codex build=99.0.0 actual=0.135.0\\n'); process.exit(0) }
process.stderr.write("error: unexpected argument '--listen' found\\n")
process.exit(2)
`,
      'utf8',
    )
    chmodSync(failStartBin, 0o755)
    const failStartPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const failStartAdapter = createCodexAdapter(
      { command: failStartBin },
      { pool: failStartPool, profile: multiFloorProfile },
    )
    try {
      await failStartAdapter.detect()
      await assert.rejects(
        () => failStartAdapter.open({ sessionId: 's-fail-start', cwd: dir }),
        (err: unknown) => {
          assert.ok(err instanceof ProtocolError)
          assert.equal(err.code, 'E_CLI_VERSION_UNSUPPORTED')
          assert.match(err.message, /Acme Codex/)
          return true
        },
      )
    } finally {
      await failStartAdapter.dispose()
      await failStartPool.disposeAll()
    }
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Final Audit] Codex P1-1..P1-4: Bot hostKey rotation drains busy host safely, cancel() aborts hung turn/start, and dynamic shim version drift drains pool & resets caches', async () => {
  clearCliVersionCaches()
  const dir = makeTmp('final-audit-codex-')
  try {
    // 1) [P1-1] Bot hostKey rotation drains busy oldHost without killing active Turn 1
    const rotBin = join(dir, 'codex-bot-rot.mjs')
    writeFileSync(
      rotBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.176.0' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start') { out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-' + (++seq) } } }); return }
  if (m.method === 'turn/start') {
    const tid = m.params?.threadId
    const turnId = 'turn-' + (++seq)
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: turnId } } })
    const text = m.params?.input?.[0]?.text ?? ''
    const delay = text.includes('slow-turn') ? 220 : 20
    setTimeout(() => {
      out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: tid, turnId, itemId: 'i1', delta: 'ok:' + text } })
      out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    }, delay)
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    )
    chmodSync(rotBin, 0o755)
    const rotPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const rotAdapter = createCodexAdapter({ command: rotBin }, { pool: rotPool })
    try {
      const makeBotRt = (botToken: string, sub: string) => {
        const d = join(dir, sub)
        mkdirSync(d, { recursive: true })
        return materializeBotExecutorSandbox({
          dataDir: d,
          hubUrl: 'http://127.0.0.1:4199',
          runtime: {
            botId: 'bot-rot-1',
            botKind: 'custom',
            executorEngine: 'codex',
            botToken,
            mcpPath: '/api/v1/mcp',
            memoryMcpPath: '/api/v1/bots/bot-rot-1/mcp',
            expectedTools: [],
            expectedMemoryTools: [],
            isolated: true,
            strictMcp: true,
            permissionMode: 'write',
          },
          parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: d },
        })
      }
      const s1 = await rotAdapter.open({ sessionId: 's-rot-1', cwd: dir, botRuntime: makeBotRt('tok-rot-v1', 'bot-v1') })
      const evs1: SessionEventDraft[] = []
      s1.onEvent((e) => evs1.push(e))
      await s1.prompt('in-1', 'slow-turn')

      // Rotate botRuntime (new hostKey) WHILE s1 is actively running!
      const s2 = await rotAdapter.open({ sessionId: 's-rot-2', cwd: dir, botRuntime: makeBotRt('tok-rot-v2', 'bot-v2') })
      const evs2: SessionEventDraft[] = []
      s2.onEvent((e) => evs2.push(e))
      await s2.prompt('in-2', 'fast-turn')

      await waitFor(() => evs1.some((e) => e.kind === 'turn_ended'), 4_000, 's1 finished without being killed by host rotation')
      await waitFor(() => evs2.some((e) => e.kind === 'turn_ended'), 4_000, 's2 finished on rotated host')
      assert.ok(evs1.some((e) => e.kind === 'text_delta' && e.text === 'ok:slow-turn'), 'busy Bot Turn 1 must finish cleanly during hostKey rotation')
      assert.equal(evs1.some((e) => e.kind === 'turn_ended' && e.outcome.kind !== 'completed'), false)
      assert.ok(evs2.some((e) => e.kind === 'text_delta' && e.text === 'ok:fast-turn'))
      await s1.close()
      await s2.close()
    } finally {
      await rotAdapter.dispose()
      await rotPool.disposeAll()
    }

    // 2) [P1-4 / A2 P1-C] cancel() aborts a hung `turn/start` RPC cleanly on BOTH Turn 1 AND Turn 2+ without deadlocking or dropping turn_ended
    const hangTurnBin = join(dir, 'codex-hang-turn-start.mjs')
    writeFileSync(
      hangTurnBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let turnSeq = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/0.176.0' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start') { out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-hang' } } }); return }
  if (m.method === 'turn/start') {
    const text = m.params?.input?.[0]?.text ?? ''
    if (text.includes('ok-turn-1')) {
      const tid = 'turn-' + (++turnSeq)
      out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: tid } } })
      out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-hang', turn: { id: tid } } })
      out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-hang', turn: { id: tid, status: 'completed' } } })
      return
    }
    /* intentionally never respond to simulate hung turn/start RPC on Turn 2 */
    return
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    )
    chmodSync(hangTurnBin, 0o755)
    const hangPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const hangAdapter = createCodexAdapter({ command: hangTurnBin }, { pool: hangPool })
    try {
      const sHang = await hangAdapter.open({ sessionId: 's-hang-turn', cwd: dir })
      const evsHang: SessionEventDraft[] = []
      sHang.onEvent((e) => evsHang.push(e))
      // Turn 1 completes normally (sets this.notifiedTurnId = 'turn-1')
      await sHang.prompt('in-ok-1', 'ok-turn-1')
      await waitFor(() => evsHang.some((e) => e.kind === 'turn_ended' && e.outcome.kind === 'completed'), 4_000, 'Turn 1 completed')
      // Turn 2 hangs in turn/start and is cancelled -> MUST still emit turn_started + turn_ended{aborted}!
      const promptPromise = sHang.prompt('in-hang-2', 'trigger hung turn/start on turn 2')
      await new Promise((r) => setTimeout(r, 80))
      const t0 = Date.now()
      await sHang.cancel()
      await promptPromise
      assert.ok(Date.now() - t0 < 2_500, 'cancel() must abort hung turn/start promptly without deadlocking')
      assert.ok(evsHang.some((e) => e.kind === 'turn_ended' && e.outcome.kind === 'aborted'), 'Turn 2+ cancelled hung turn/start must emit turn_ended{aborted}')
      await sHang.close()
    } finally {
      await hangAdapter.dispose()
      await hangPool.disposeAll()
    }

    // 3) [P1-2/P1-3] Dynamic shim (`mise/shims/codex`) version drift drains server & clears initTier/flag refusal caches
    const miseDir = join(dir, '.local', 'share', 'mise', 'shims')
    mkdirSync(miseDir, { recursive: true })
    const verFile = join(dir, 'mise-codex-version.txt')
    const initLog = join(dir, 'mise-init-log.jsonl')
    writeFileSync(verFile, '0.170.0')
    const miseCodex = join(miseDir, 'codex')
    writeFileSync(
      miseCodex,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const ver = readFileSync(${JSON.stringify(verFile)}, 'utf8').trim()
if (process.argv.includes('--version')) { console.log('codex-cli ' + ver); process.exit(0) }
appendFileSync(${JSON.stringify(initLog)}, JSON.stringify({ ver, args: process.argv.slice(2) }) + '\\n')
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    // Old 0.170.0 refuses experimentalApi (tier 0) -> forces fallback to tier 1; upgraded 0.176.0 accepts tier 0!
    if (ver === '0.170.0' && m.params?.capabilities?.experimentalApi) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown field experimentalApi' } })
      return
    }
    appendFileSync(${JSON.stringify(initLog)}, JSON.stringify({ kind: 'init_ok', ver, exp: Boolean(m.params?.capabilities?.experimentalApi) }) + '\\n')
    out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex_cli_rs/' + ver } })
    return
  }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start') { out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-' + ver } } }); return }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    )
    chmodSync(miseCodex, 0o755)
    const shimPool = new CodexSharedServerPool({ idleStopMs: 5_000 })
    const shimAdapter = createCodexAdapter({ command: miseCodex }, { pool: shimPool })
    try {
      const sOld = await shimAdapter.open({ sessionId: 's-shim-old', cwd: dir })
      await sOld.close()
      // Flip shim target version WITHOUT touching the shim file AND WITHOUT calling refreshVersion()!
      // Clear version probe cache to simulate >5s dynamic-shim TTL expiry.
      writeFileSync(verFile, '0.176.0')
      clearCliVersionCaches()
      const sNew = await shimAdapter.open({ sessionId: 's-shim-new', cwd: dir })
      await sNew.close()
      const entries = readJsonl(initLog)
      const initNew = entries.find((e) => e.kind === 'init_ok' && e.ver === '0.176.0')
      assert.ok(initNew, 'dynamic shim upgrade must spawn fresh 0.176.0 server even WITHOUT manual refreshVersion()')
      assert.equal(initNew.exp, true, 'initTier cache must reset when dynamic shim upgrades so 0.176.0 gets tier 0 experimentalApi')
    } finally {
      await shimAdapter.dispose()
      await shimPool.disposeAll()
    }
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})
