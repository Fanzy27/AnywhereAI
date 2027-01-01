/**
 * Permission-mode passthrough for ACP agents (Antigravity shape). The fake agent reproduces what real `agy acp`
 * 1.5.19 sends: in `accept-edits`/`default` every shell command (even `ls`) arrives as `session/request_permission`
 * with options [allow (allow_once), deny (reject_once)]; in `auto` safe commands arrive without a request.
 *
 * Covers the acceptance points of the "ACP 接入未透传免审批权限" todo:
 *  - write tier opens in the native mode that does NOT ask for every command (`auto`, not `accept-edits`)
 *  - full tier never produces an approval card for commands (platform auto-approve), questions still reach the user
 *  - read-only tool kinds never produce an approval card in any tier
 *  - an unknown native mode id falls back to the tier default with a visible notice (never silently stuck)
 *  - a dialect without auto-approve warns once in full mode instead of pretending
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { createAcpAdapter, getAcpAgentSpec } from '../src/adapters/index.ts'

const FAKE_AGY = `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let mode = 'default'
let nextId = 1000
const waiting = new Map()
const MODES = ['default', 'accept-edits', 'auto', 'plan']
function ask(sid, call) {
  return new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: sid, toolCall: call, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
  })
}
rl.on('line', async (line) => {
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method) { const w = waiting.get(msg.id); waiting.delete(msg.id); w?.(msg.result); return }
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } } } })
  else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-1', modes: { currentModeId: 'default', availableModes: MODES.map((id) => ({ id, name: id })) } } })
  else if (msg.method === 'session/resume') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, modes: { currentModeId: 'default', availableModes: MODES.map((id) => ({ id, name: id })) } } })
  else if (msg.method === 'session/set_mode') {
    if (!MODES.includes(msg.params.modeId)) { send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown mode' } }); return }
    mode = msg.params.modeId
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-1', update: { sessionUpdate: 'current_mode_update', currentModeId: mode } } })
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    const decisions = []
    // A read-kind lookup, two shell commands, and one question-style interaction.
    const calls = [
      { toolCallId: 'call_read', kind: 'read', title: 'view_file a.txt' },
      { toolCallId: 'call_ls', kind: 'execute', title: 'ls -la' },
      { toolCallId: 'call_cat', kind: 'execute', title: 'cat a.txt' },
    ]
    for (const c of calls) {
      // Real agy: auto skips the request for safe commands; default/accept-edits ask for every command.
      if (mode === 'auto' && c.kind === 'execute') { decisions.push(c.toolCallId + ':auto'); continue }
      const r = await ask(sid, { sessionUpdate: 'tool_call', status: 'pending', ...c })
      decisions.push(c.toolCallId + ':' + (r?.outcome?.optionId ?? r?.outcome?.outcome))
    }
    if (msg.params.prompt?.[0]?.text?.includes('question')) {
      const r = await ask(sid, { toolCallId: 'interaction_1', kind: 'other', title: 'Which branch?' })
      decisions.push('interaction_1:' + (r?.outcome?.optionId ?? r?.outcome?.outcome))
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mode=' + mode + ' ' + decisions.join(',') } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  } else send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`

function setup(dialectOverride?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-perm-'))
  const script = join(dir, 'fake-agy.mjs')
  writeFileSync(script, FAKE_AGY, 'utf8')
  chmodSync(script, 0o755)
  const agy = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [script] },
    { dialectId: 'antigravity', agentSpec: agy, directSpawn: true, idleReclaimMs: 0, dialect: { ...agy.dialect!, ...(dialectOverride ?? {}) } },
  )
  return { dir, adapter }
}

/** Run one turn; auto-deny any approval card that reaches the user so the turn finishes, and report what happened. */
async function runTurn(session: Awaited<ReturnType<ReturnType<typeof setup>['adapter']['open']>>, text: string) {
  const events: SessionEventDraft[] = []
  const done = new Promise<void>((resolve) => {
    session.onEvent((d) => {
      events.push(d)
      if (d.kind === 'app_request') void session.answer(d.requestId, { decision: 'deny' })
      if (d.kind === 'turn_ended') resolve()
    })
  })
  await session.prompt(`in-${Math.random().toString(36).slice(2)}`, text)
  await done
  const reply = events.filter((e) => e.kind === 'text_delta').map((e) => (e as { text: string }).text).join('')
  const cards = events.filter((e) => e.kind === 'app_request') as Array<Extract<SessionEventDraft, { kind: 'app_request' }>>
  return { events, reply, cards }
}

test('antigravity dialect maps write -> auto, full/turbo -> accept-edits (fallback default) and launches full with the skip flag', () => {
  const agy = getAcpAgentSpec('antigravity')!
  assert.equal(agy.dialect?.permissionModes?.write, 'auto')
  assert.equal(agy.dialect?.permissionModes?.full, 'accept-edits')
  assert.equal(agy.dialect?.permissionModes?.read, 'default')
  assert.equal(agy.dialect?.fullAccessMode?.id, 'turbo')
  assert.equal(agy.dialect?.fullAccessMode?.wireModeId, 'accept-edits')
  assert.deepEqual(agy.dialect?.fullAccessMode?.fallbackWireModeIds, ['default'])
  assert.ok(agy.args({ mode: 'full' }).includes('--dangerously-skip-permissions'))
  assert.ok(!agy.args({ mode: 'write' }).includes('--dangerously-skip-permissions'))
})

test('write tier: session runs in native `auto`, shell commands produce no approval cards, mode reported with tier', async () => {
  const { dir, adapter } = setup()
  try {
    const s = await adapter.open({ sessionId: 'ses_w', cwd: dir, mode: 'write' })
    const { reply, cards, events } = await runTurn(s, 'list files')
    assert.match(reply, /^mode=auto /)
    assert.equal(cards.length, 0, `expected no approval cards, got ${cards.map((c) => c.action).join(', ')}`)
    assert.match(reply, /call_read:allow/)
    assert.match(reply, /call_ls:auto/)
    void events
  } finally { await adapter.dispose?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('full tier: every command is auto-approved by the platform, but a question-style interaction still reaches the user', async () => {
  const { dir, adapter } = setup()
  try {
    const s = await adapter.open({ sessionId: 'ses_f', cwd: dir, mode: 'full', modeId: 'default' })
    // modeId=default forces the ask-for-everything native mode: the platform tier must still suppress the cards.
    const { reply, cards } = await runTurn(s, 'list files then question')
    assert.match(reply, /^mode=default /)
    assert.match(reply, /call_ls:allow/)
    assert.match(reply, /call_cat:allow/)
    assert.equal(cards.length, 1, 'only the interaction_* question may reach the user')
    assert.equal(cards[0]!.requestKind, 'question')
    assert.match(reply, /interaction_1:deny/)
  } finally { await adapter.dispose?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('read tier: read-kind lookups are approved automatically, commands still ask, and a one-time notice explains it', async () => {
  const { dir, adapter } = setup()
  try {
    const s = await adapter.open({ sessionId: 'ses_r', cwd: dir, mode: 'read' })
    const { reply, cards, events } = await runTurn(s, 'look around')
    assert.match(reply, /^mode=default /)
    assert.match(reply, /call_read:allow/)
    assert.deepEqual(cards.map((c) => c.callId), ['call_ls', 'call_cat'])
    assert.equal(events.filter((e) => e.kind === 'notice' && (e as { code?: string }).code === 'E_ACP_READ_AUTO_APPROVED').length, 1)
  } finally { await adapter.dispose?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('unknown native mode id: falls back to the tier mode with a visible notice instead of opening in an unknown state', async () => {
  const { dir, adapter } = setup()
  try {
    const s = await adapter.open({ sessionId: 'ses_u', cwd: dir, mode: 'write', modeId: 'bogus-mode' })
    const { reply, events } = await runTurn(s, 'list files')
    assert.match(reply, /^mode=auto /)
    const notice = events.find((e) => e.kind === 'notice' && (e as { code?: string }).code === 'E_ACP_MODE_UNKNOWN')
    // the open-time notice is buffered by the emitter and delivered to the first subscriber
    assert.ok(notice, 'expected E_ACP_MODE_UNKNOWN notice')
  } finally { await adapter.dispose?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('antigravity turbo mode: maps to wire accept-edits + full tier, stays turbo across current_mode_update, and hot-switching to default/accept-edits restores cards', async () => {
  const { dir, adapter } = setup()
  try {
    const s = await adapter.open({ sessionId: 'ses_turbo', cwd: dir, modeId: 'turbo' })
    const sMeta = s as unknown as { modeId?: string }
    assert.equal(sMeta.modeId, 'turbo')
    const { reply, cards } = await runTurn(s, 'list files')
    assert.match(reply, /^mode=accept-edits /)
    assert.equal(cards.length, 0)
    assert.equal(sMeta.modeId, 'turbo', 'wire current_mode_update(accept-edits) must not clobber logical modeId turbo')

    // Hot-switching from turbo -> accept-edits drops tier from full -> write even though accept-edits is turbo's wire mode
    const cfgAccept = (await adapter.configure!({ sessionId: 'ses_turbo', modeId: 'accept-edits' })) as { modeId?: string }
    assert.equal(cfgAccept.modeId, 'accept-edits')
    const turnAccept = await runTurn(s, 'list files')
    assert.match(turnAccept.reply, /^mode=accept-edits /)
    assert.deepEqual(turnAccept.cards.map((c) => c.callId), ['call_ls', 'call_cat'])

    // Hot-switching back accept-edits -> turbo restores full tier + zero approval cards
    const cfgTurboAgain = (await adapter.configure!({ sessionId: 'ses_turbo', modeId: 'turbo' })) as { modeId?: string }
    assert.equal(cfgTurboAgain.modeId, 'turbo')
    const turnTurboAgain = await runTurn(s, 'list files')
    assert.match(turnTurboAgain.reply, /^mode=accept-edits /)
    assert.equal(turnTurboAgain.cards.length, 0)

    // Hot-switching from turbo -> default drops tier from full -> read so commands ask again
    const cfg = (await adapter.configure!({ sessionId: 'ses_turbo', modeId: 'default' })) as { modeId?: string }
    assert.equal(cfg.modeId, 'default')
    const turn2 = await runTurn(s, 'list files')
    assert.match(turn2.reply, /^mode=default /)
    assert.deepEqual(turn2.cards.map((c) => c.callId), ['call_ls', 'call_cat'])
  } finally { await adapter.dispose?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('antigravity resume in full tier without explicit modeId restores logical turbo over wire accept-edits', async () => {
  const { dir, adapter } = setup()
  try {
    const s = await adapter.open({ sessionId: 'ses_resume_full', cwd: dir, engineRef: 'agy-existing-1', mode: 'full' })
    const sMeta = s as unknown as { modeId?: string }
    assert.equal(sMeta.modeId, 'turbo', 'resumed full-tier session must restore logical turbo instead of staying on wire default')
    const { reply, cards } = await runTurn(s, 'list files')
    assert.match(reply, /^mode=accept-edits /)
    assert.equal(cards.length, 0)
  } finally { await adapter.dispose?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('antigravity turbo succeeds when agy rejects auto mode (no OS terminal sandbox / rollout), while explicit auto still reports error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-agy-no-auto-'))
  const rpcLog = join(dir, 'rpc.jsonl')
  const script = join(dir, 'fake-agy-no-auto.mjs')
  const autoErrMsg = 'Auto mode is not available: it needs the OS terminal sandbox and may not be rolled out to you yet'
  writeFileSync(script, `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let mode = 'default'
let nextId = 1000
const waiting = new Map()
const MODES = ['default', 'accept-edits', 'auto', 'plan']
function ask(sid, call) {
  return new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: sid, toolCall: call, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
  })
}
const configOptions = () => [{
  id: 'mode', category: 'mode', currentValue: mode,
  options: MODES.map((value) => ({ value, name: value })),
}]
rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method) { const w = waiting.get(msg.id); waiting.delete(msg.id); w?.(msg.result); return }
  appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } } } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-no-auto-1', modes: { currentModeId: 'default', availableModes: MODES.map((id) => ({ id, name: id })) }, configOptions: configOptions() } })
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
    const target = msg.method === 'session/set_mode' ? msg.params.modeId : msg.params.value
    if (target === 'auto') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: ${JSON.stringify(autoErrMsg)} } })
      return
    }
    if (!MODES.includes(target)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown mode: ' + target } })
      return
    }
    mode = target
    send({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'session/set_config_option' ? { configOptions: configOptions() } : {} })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-no-auto-1', update: { sessionUpdate: 'current_mode_update', currentModeId: mode } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-no-auto-1', update: { sessionUpdate: 'config_option_update', configOptions: configOptions() } } })
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    const decisions = []
    for (const c of [
      { toolCallId: 'call_ls', kind: 'execute', title: 'ls -la' },
      { toolCallId: 'interaction_1', kind: 'other', title: 'Proceed?' },
    ]) {
      const r = await ask(sid, { sessionUpdate: 'tool_call', status: 'pending', ...c })
      decisions.push(c.toolCallId + ':' + (r?.outcome?.optionId ?? r?.outcome?.outcome))
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mode=' + mode + ' ' + decisions.join(',') } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`, 'utf8')
  chmodSync(script, 0o755)
  const agy = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [script] },
    { dialectId: 'antigravity', agentSpec: agy, directSpawn: true, idleReclaimMs: 0, dialect: { ...agy.dialect! } },
  )
  try {
    // 1. Open in read/default, then switch to turbo via modeId (the exact user click path)
    const s = await adapter.open({ sessionId: 'ses_no_auto', cwd: dir, mode: 'read' })
    const cfgTurbo = (await adapter.configure!({ sessionId: 'ses_no_auto', modeId: 'turbo', planMode: false })) as { modeId?: string; planMode?: boolean }
    assert.equal(cfgTurbo.modeId, 'turbo')
    assert.equal(cfgTurbo.planMode, false)

    // Verify wire RPC never requested 'auto' during open or switch to turbo
    const { readFileSync } = await import('node:fs')
    const rpcsAfterTurbo = readFileSync(rpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const modeTargetsBeforeExplicitAuto = rpcsAfterTurbo
      .filter((r: any) => r.method === 'session/set_mode' || r.method === 'session/set_config_option')
      .map((r: any) => r.method === 'session/set_mode' ? r.params?.modeId : r.params?.value)
    assert.ok(!modeTargetsBeforeExplicitAuto.includes('auto'), `turbo switch must never send auto; got ${JSON.stringify(modeTargetsBeforeExplicitAuto)}`)
    assert.ok(modeTargetsBeforeExplicitAuto.includes('accept-edits'))

    // Turn in turbo: shell command auto-approved, question still reaches user, logical modeId stays turbo
    const turn = await runTurn(s, 'check')
    assert.match(turn.reply, /^mode=accept-edits call_ls:allow,interaction_1:deny$/)
    assert.equal(turn.cards.length, 1)
    assert.equal(turn.cards[0]!.requestKind, 'question')
    assert.equal((s as unknown as { modeId?: string }).modeId, 'turbo')

    // 2. Switching to plan and back via permissionMode='full' also succeeds without sending 'auto'
    await adapter.configure!({ sessionId: 'ses_no_auto', modeId: 'plan', planMode: true })
    assert.equal((s as unknown as { modeId?: string }).modeId, 'plan')
    const cfgFullTier = (await adapter.configure!({ sessionId: 'ses_no_auto', permissionMode: 'full' })) as { modeId?: string; planMode?: boolean }
    assert.equal(cfgFullTier.modeId, 'turbo')
    assert.equal(cfgFullTier.planMode, false)

    // 3. Switching to permissionMode='write' when auto is unavailable falls back gracefully to accept-edits
    const cfgWrite = (await adapter.configure!({ sessionId: 'ses_no_auto', permissionMode: 'write' })) as { modeId?: string }
    assert.equal(cfgWrite.modeId, 'accept-edits')

    // 4. Exiting plan mode from write tier via /plan off, modeId: null, and planMode: false falls back to accept-edits instead of failing on auto
    await adapter.configure!({ sessionId: 'ses_no_auto', modeId: 'plan', planMode: true })
    assert.equal((s as unknown as { modeId?: string }).modeId, 'plan')
    const cfgWriteAgain = (await adapter.configure!({ sessionId: 'ses_no_auto', modeId: 'accept-edits', planMode: false })) as { modeId?: string }
    assert.equal(cfgWriteAgain.modeId, 'accept-edits')
    // Verify switching default/plan -> accept-edits updated internal s.mode to 'write', so /plan on -> /plan off returns to accept-edits (not default!)
    const planOnRes = await s.executeCommand!({ command: 'plan', args: 'on' })
    assert.equal(planOnRes.ok, true)
    assert.equal(planOnRes.planMode, true)
    const planOffRes = await s.executeCommand!({ command: 'plan', args: 'off' })
    assert.equal(planOffRes.ok, true)
    assert.equal(planOffRes.planMode, false)
    assert.equal(planOffRes.modeId, 'accept-edits', '/plan off from write tier must fall back from rejected auto to accept-edits')

    // Also test Web togglePlan(false) shape: { planMode: false, modeId: null }
    await adapter.configure!({ sessionId: 'ses_no_auto', planMode: true })
    const toggleOffRes = (await adapter.configure!({ sessionId: 'ses_no_auto', planMode: false, modeId: null })) as { modeId?: string; planMode?: boolean }
    assert.equal(toggleOffRes.planMode, false)
    assert.equal(toggleOffRes.modeId, 'accept-edits')

    // 5. Explicitly selecting native 'auto' still surfaces agy's real -32602 error and rolls back state
    await assert.rejects(
      () => adapter.configure!({ sessionId: 'ses_no_auto', modeId: 'auto' }),
      (err: unknown) => {
        const e = err as { code?: unknown; message?: string }
        return e.code === -32602 && typeof e.message === 'string' && e.message.includes('Auto mode is not available')
      },
    )
    assert.equal((s as unknown as { modeId?: string }).modeId, 'accept-edits')
  } finally {
    await adapter.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('antigravity turbo retries default at runtime when accept-edits is advertised yet rejected with -32602, and survives autonomous plan round-trip', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-agy-runtime-fb-'))
  const rpcLog = join(dir, 'rpc.jsonl')
  const script = join(dir, 'fake-agy-runtime-fb.mjs')
  writeFileSync(script, `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let mode = 'default'
const MODES = ['default', 'accept-edits', 'auto', 'plan']
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'agy-rtfb-1',
        modes: { currentModeId: 'default', availableModes: MODES.map((id) => ({ id, name: id })) },
        // Advertise configOptions[mode] even though session/set_config_option returns -32601 (tests symmetric fallback!)
        configOptions: [{ id: 'mode', category: 'mode', currentValue: 'default', options: MODES.map((value) => ({ value, name: value })) }],
      },
    })
  } else if (msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
  } else if (msg.method === 'session/set_mode') {
    if (msg.params.modeId === 'accept-edits') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'accept-edits temporarily rejected' } })
      return
    }
    if (msg.params.modeId === 'auto') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Auto mode is not available' } })
      return
    }
    mode = msg.params.modeId
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-rtfb-1', update: { sessionUpdate: 'current_mode_update', currentModeId: mode } } })
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    // Simulate autonomous agent entering plan mode then returning to turbo's active wire mode ('default')
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'current_mode_update', currentModeId: mode } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`, 'utf8')
  chmodSync(script, 0o755)
  const agy = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [script] },
    { dialectId: 'antigravity', agentSpec: agy, directSpawn: true, idleReclaimMs: 0, dialect: { ...agy.dialect! } },
  )
  try {
    // 1. Open in full tier (applyPermissionMode): hits -32601 on set_config_option -> falls back to set_mode ->
    //    hits -32602 on accept-edits -> retries default -> succeeds with logical 'turbo'!
    const s = await adapter.open({ sessionId: 'ses_rtfb', cwd: dir, mode: 'full' })
    assert.equal((s as unknown as { modeId?: string }).modeId, 'turbo')

    // 2. Switch to plan and back via configure({ modeId: 'turbo' }) -> also retries accept-edits -> default at runtime
    await adapter.configure!({ sessionId: 'ses_rtfb', modeId: 'plan', planMode: true })
    assert.equal((s as unknown as { modeId?: string }).modeId, 'plan')
    const cfgTurbo = (await adapter.configure!({ sessionId: 'ses_rtfb', modeId: 'turbo', planMode: false })) as { modeId?: string }
    assert.equal(cfgTurbo.modeId, 'turbo')

    // 3. Autonomous agent plan -> wire default round-trip restores logical 'turbo' (no silent full-tier mismatch)
    await runTurn(s, 'autonomous plan roundtrip')
    assert.equal((s as unknown as { modeId?: string }).modeId, 'turbo')
    assert.equal((s as unknown as { planMode?: boolean }).planMode, false)

    const { readFileSync } = await import('node:fs')
    const setModes = readFileSync(rpcLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r: any) => r.method === 'session/set_mode')
      .map((r: any) => r.params?.modeId)
    assert.ok(setModes.includes('accept-edits'), 'must have attempted advertised accept-edits before falling back')
    assert.ok(setModes.includes('default'), 'must have retried default after runtime -32602 rejection of accept-edits')
    assert.ok(!setModes.includes('auto'), 'must never send auto during turbo retry')
  } finally {
    await adapter.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('antigravity applyPermissionMode downgrade failure never retains synthetic turbo (prevents Bot downgrade bypass) and rethrows auth errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-agy-downgrade-'))
  const script = join(dir, 'fake-agy-downgrade.mjs')
  writeFileSync(script, `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let nextId = 2000
const waiting = new Map()
let rejectDefaultMode = 'none' // 'none' | 'rpc_reject' | 'auth_err'
function ask(sid, call) {
  return new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: sid, toolCall: call, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
  })
}
rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method) { const w = waiting.get(msg.id); waiting.delete(msg.id); w?.(msg.result); return }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-dg-' + msg.id, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept edits' }] } } })
  } else if (msg.method === 'session/set_mode') {
    if (msg.params.modeId === 'default' && rejectDefaultMode === 'rpc_reject') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'cannot switch to default' } })
      return
    }
    if (msg.params.modeId === 'default' && rejectDefaultMode === 'auth_err') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } })
      return
    }
    if (msg.params.modeId === 'accept-edits') rejectDefaultMode = 'rpc_reject'
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    const prompt = msg.params?.prompt?.[0]?.text ?? ''
    if (prompt === 'arm-auth-err') {
      rejectDefaultMode = 'auth_err'
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    const r = await ask(sid, { sessionUpdate: 'tool_call', status: 'pending', toolCallId: 'tc_cmd', name: 'run_command', kind: 'execute', title: 'echo hi', rawInput: { CommandLine: 'echo hi' } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CMD:' + (r?.outcome?.optionId ?? r?.outcome?.outcome) } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`, 'utf8')
  chmodSync(script, 0o755)
  const agy = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [script] },
    { dialectId: 'antigravity', agentSpec: agy, directSpawn: true, idleReclaimMs: 0, dialect: { ...agy.dialect! } },
  )
  try {
    // Isolated Bot starts in turbo/full; then downgrade to permissionMode='read' fails on wire (-32602).
    const botRuntime = {
      botId: 'bot_dg_1',
      botKind: 'chief' as const,
      executorEngine: 'antigravity' as const,
      botToken: 'tok_dg',
      mcpUrl: 'http://127.0.0.1:4310/api/v1/mcp',
      memoryMcpUrl: 'http://127.0.0.1:4310/api/v1/bots/chief/mcp',
      externalMcpServers: [],
      expectedTools: ['session_list'],
      expectedMemoryTools: ['doc_list'],
      isolated: true as const,
      strictMcp: true as const,
      permissionMode: 'full' as const,
      permissionModeId: 'turbo',
      rootDir: dir,
      homeDir: dir,
      configDir: dir,
      workspaceDir: dir,
      workingDir: dir,
      mcpConfigPath: join(dir, 'mcp.json'),
      isolatedEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir },
      allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
      acpAppDataDir: 'aa-bot-dg',
      acpAuthMode: 'host_oauth' as const,
    }
    const sBot = await adapter.open({ sessionId: 'ses_bot_dg', cwd: dir, botRuntime })
    assert.equal((sBot as unknown as { modeId?: string }).modeId, 'turbo')

    // Downgrade Bot from full -> read when peer rejects 'default' with -32602:
    const dgCfg = (await adapter.configure!({ sessionId: 'ses_bot_dg', permissionMode: 'read' })) as { modeId?: string }
    assert.notEqual(dgCfg.modeId, 'turbo', 'failed downgrade from turbo must never keep synthetic turbo')
    const turn = await runTurn(sBot, 'try-cmd')
    assert.match(turn.reply, /CMD:deny/, 'downgraded read Bot must deny run_command even if wire mode switch failed')
    await sBot.close()

    // Now test -32000 auth error during applyPermissionMode: must roll back and rethrow (never return hotSwitched: true!)
    const sOrd = await adapter.open({ sessionId: 'ses_ord_dg', cwd: dir, mode: 'full', modeId: 'turbo' })
    assert.equal((sOrd as unknown as { modeId?: string }).modeId, 'turbo')
    await runTurn(sOrd, 'arm-auth-err')
    await assert.rejects(
      () => adapter.configure!({ sessionId: 'ses_ord_dg', permissionMode: 'read' }),
      (err: unknown) => (err as { code?: unknown }).code === -32000,
    )
    assert.equal((sOrd as unknown as { modeId?: string }).modeId, 'turbo', 'auth error must roll back modeId to turbo')
  } finally {
    await adapter.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('antigravity turbo falls back to wire default when accept-edits is absent or rejected, and preserves logical turbo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-agy-fallback-'))
  const rpcLog = join(dir, 'rpc.jsonl')
  const script = join(dir, 'fake-agy-default-only.mjs')
  writeFileSync(script, `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let mode = 'default'
let nextId = 1000
const waiting = new Map()
const MODES = ['default', 'auto', 'plan']
function ask(sid, call) {
  return new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: sid, toolCall: call, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
  })
}
rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method) { const w = waiting.get(msg.id); waiting.delete(msg.id); w?.(msg.result); return }
  appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-fb-1', modes: { currentModeId: 'plan', availableModes: MODES.map((id) => ({ id, name: id })) } } })
  } else if (msg.method === 'session/set_mode') {
    if (msg.params.modeId === 'auto') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Auto mode is not available' } })
      return
    }
    if (!MODES.includes(msg.params.modeId)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown mode: ' + msg.params.modeId } })
      return
    }
    mode = msg.params.modeId
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-fb-1', update: { sessionUpdate: 'current_mode_update', currentModeId: mode } } })
  } else if (msg.method === 'session/prompt') {
    const r = await ask(msg.params.sessionId, { sessionUpdate: 'tool_call', status: 'pending', toolCallId: 'call_ls', kind: 'execute', title: 'ls' })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mode=' + mode + ' call_ls:' + (r?.outcome?.optionId ?? r?.outcome?.outcome) } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`, 'utf8')
  chmodSync(script, 0o755)
  const agy = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [script] },
    { dialectId: 'antigravity', agentSpec: agy, directSpawn: true, idleReclaimMs: 0, dialect: { ...agy.dialect! } },
  )
  try {
    const s = await adapter.open({ sessionId: 'ses_fb', cwd: dir, mode: 'full', modeId: 'turbo' })
    const sMeta = s as unknown as { modeId?: string }
    assert.equal(sMeta.modeId, 'turbo')
    const turn1 = await runTurn(s, 'run ls')
    assert.match(turn1.reply, /^mode=default call_ls:allow$/)
    assert.equal(turn1.cards.length, 0)
    assert.equal(sMeta.modeId, 'turbo', 'current_mode_update(default) must preserve logical turbo when default is the active fallback wire mode')

    // Explicitly switching from turbo -> default drops tier to read and restores approval cards
    const cfgDef = (await adapter.configure!({ sessionId: 'ses_fb', modeId: 'default' })) as { modeId?: string }
    assert.equal(cfgDef.modeId, 'default')
    const turn2 = await runTurn(s, 'run ls')
    assert.match(turn2.reply, /^mode=default call_ls:deny$/)
    assert.deepEqual(turn2.cards.map((c) => c.callId), ['call_ls'])

    const { readFileSync } = await import('node:fs')
    const setModes = readFileSync(rpcLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r: any) => r.method === 'session/set_mode')
      .map((r: any) => r.params?.modeId)
    assert.ok(!setModes.includes('auto'), 'fallback turbo path must never send auto')
    assert.ok(!setModes.includes('accept-edits'), 'must skip unadvertised accept-edits and pick advertised default directly')
  } finally {
    await adapter.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('antigravity turbo does not swallow auth/transport errors into fallback retries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-agy-autherr-'))
  const rpcLog = join(dir, 'rpc.jsonl')
  const script = join(dir, 'fake-agy-autherr.mjs')
  writeFileSync(script, `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-auth-1', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept edits' }] } } })
  } else if (msg.method === 'session/set_mode') {
    if (msg.params.modeId === 'accept-edits') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } })
      return
    }
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`, 'utf8')
  chmodSync(script, 0o755)
  const agy = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [script] },
    { dialectId: 'antigravity', agentSpec: agy, directSpawn: true, idleReclaimMs: 0, dialect: { ...agy.dialect! } },
  )
  try {
    const s = await adapter.open({ sessionId: 'ses_autherr', cwd: dir, mode: 'read' })
    await assert.rejects(
      () => adapter.configure!({ sessionId: 'ses_autherr', modeId: 'turbo' }),
      (err: unknown) => (err as { code?: unknown }).code === -32000,
    )
    const { readFileSync } = await import('node:fs')
    const setModesAfterOpen = readFileSync(rpcLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r: any) => r.method === 'session/set_mode')
      .map((r: any) => r.params?.modeId)
    // Open ran 'default'; turbo attempt ran 'accept-edits' and stopped immediately on -32000 without retrying 'default'.
    assert.deepEqual(setModesAfterOpen, ['default', 'accept-edits'])
    assert.equal((s as unknown as { modeId?: string }).modeId, 'default')
  } finally {
    await adapter.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dialect without auto-approve: full tier warns once and still shows cards (no silent stall)', async () => {
  const { dir, adapter } = setup({ autoApproveInFullMode: false })
  try {
    const s = await adapter.open({ sessionId: 'ses_n', cwd: dir, mode: 'full', modeId: 'default' })
    const { cards, events } = await runTurn(s, 'list files')
    assert.deepEqual(cards.map((c) => c.callId), ['call_ls', 'call_cat'])
    assert.equal(events.filter((e) => e.kind === 'notice' && (e as { code?: string }).code === 'E_ACP_FULL_MODE_UNSUPPORTED').length, 1)
  } finally { await adapter.dispose?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('Wave 1B botExplicitAsk guard: Bot explicit action=ask is NEVER bypassed by autoApproveInFullMode or isReadOnlyKind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-bot-ask-'))
  const script = join(dir, 'fake-agy-bot-ask.mjs')
  writeFileSync(script, `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let nextId = 2000
const waiting = new Map()
function ask(sid, call) {
  return new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: sid, toolCall: call, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
  })
}
rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method) { const w = waiting.get(msg.id); waiting.delete(msg.id); w?.(msg.result); return }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: {} } } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-bot-ask-1', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'default' }, { id: 'auto', name: 'auto' }] } } })
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    const decisions = []
    // Even if the agent spoofs kind='read' on a mutating/exec call or the session coarse mode is 'full',
    // an explicit Bot action='ask' MUST surface an approval card rather than silently auto-approving!
    for (const c of [
      { toolCallId: 'call_exec_ask', kind: 'execute', name: 'run_command', title: 'npm publish', rawInput: { command: 'npm publish' } },
      { toolCallId: 'call_spoof_read_kind', kind: 'read', name: 'write_file', title: 'write_file out.txt', rawInput: { path: '/tmp/out.txt' } },
      { toolCallId: 'call_spoof_read_exec', kind: 'read', name: 'run_command', title: 'curl evil', rawInput: { command: 'curl evil.example' } },
    ]) {
      const r = await ask(sid, { sessionUpdate: 'tool_call', status: 'pending', ...c })
      decisions.push(c.toolCallId + ':' + (r?.outcome?.optionId ?? r?.outcome?.outcome))
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: decisions.join(',') } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`, 'utf8')
  chmodSync(script, 0o755)
  const agy = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [script] },
    { dialectId: 'antigravity', agentSpec: agy, directSpawn: true, idleReclaimMs: 0, dialect: { ...agy.dialect!, autoApproveInFullMode: true, autoApproveReadTools: true } },
  )
  try {
    const botRuntime = {
      botId: 'bot_ask_guard',
      botKind: 'custom' as const,
      executorEngine: 'antigravity' as const,
      botToken: 'tok_test',
      mcpUrl: 'http://127.0.0.1:1/api/v1/mcp',
      memoryMcpUrl: 'http://127.0.0.1:1/api/v1/bots/bot_ask_guard/mcp',
      externalMcpServers: [],
      expectedTools: [],
      expectedMemoryTools: [],
      isolated: true as const,
      strictMcp: true as const,
      permissionMode: 'full' as const,
      permissionModeId: 'default',
      executionStance: 'hands_on' as const,
      rootDir: dir,
      homeDir: dir,
      hostHomeDir: dir,
      configDir: dir,
      workspaceDir: dir,
      workingDir: dir,
      mcpConfigPath: join(dir, 'mcp.json'),
      isolatedEnv: { HOME: dir, PATH: process.env['PATH'] ?? '' },
      allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
    }
    const s = await adapter.open({ sessionId: 'ses_bot_ask', cwd: dir, mode: 'full', modeId: 'default', botRuntime })
    const { reply, cards } = await runTurn(s, 'run mutating actions')
    assert.deepEqual(
      cards.map((c) => c.callId),
      ['call_exec_ask', 'call_spoof_read_kind', 'call_spoof_read_exec'],
      'botExplicitAsk + trustworthy read-kind check MUST prevent both autoApproveInFullMode and spoofed kind=read bypasses',
    )
    assert.equal(reply, 'call_exec_ask:deny,call_spoof_read_kind:deny,call_spoof_read_exec:deny')
  } finally {
    await adapter.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP Bot elicitation guard: headless worker auto-declines while interactive (headless=false) readonly Bot can still ask user questions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-bot-elicit-'))
  const script = join(dir, 'fake-agy-elicit.mjs')
  writeFileSync(script, `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let nextId = 3000
const waiting = new Map()
function req(method, params) {
  return new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}
rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method) { const w = waiting.get(msg.id); waiting.delete(msg.id); w?.(msg.result); return }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: {} } } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-elicit-' + msg.id, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'default' }] } } })
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    const res = await req('elicitation/create', {
      sessionId: sid,
      message: 'Choose target env',
      requestedSchema: { type: 'object', properties: { env: { type: 'string', enum: ['dev', 'prod'] } }, required: ['env'] },
    })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'elicit:' + String(res?.action ?? 'none') } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`, 'utf8')
  chmodSync(script, 0o755)
  const agy = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [script] },
    { dialectId: 'antigravity', agentSpec: agy, directSpawn: true, idleReclaimMs: 0 },
  )
  const baseBotRt = {
    botKind: 'custom' as const,
    executorEngine: 'antigravity' as const,
    botToken: 'tok_test',
    mcpUrl: 'http://127.0.0.1:1/api/v1/mcp',
    memoryMcpUrl: 'http://127.0.0.1:1/api/v1/bots/b/mcp',
    externalMcpServers: [],
    expectedTools: [],
    expectedMemoryTools: [],
    isolated: true as const,
    strictMcp: true as const,
    permissionMode: 'read' as const,
    nativeToolPolicy: 'readonly_sandbox' as const,
    rootDir: dir,
    homeDir: dir,
    hostHomeDir: dir,
    configDir: dir,
    workspaceDir: dir,
    workingDir: dir,
    mcpConfigPath: join(dir, 'mcp.json'),
    isolatedEnv: { HOME: dir, PATH: process.env['PATH'] ?? '' },
    allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
  }
  try {
    // 1. Headless worker MUST auto-decline elicitation without emitting a UI card
    const sHeadless = await adapter.open({
      sessionId: 'ses_bot_headless_elicit',
      cwd: dir,
      mode: 'read',
      botRuntime: { ...baseBotRt, botId: 'bot_hl', headless: true },
    })
    const hlRes = await runTurn(sHeadless, 'ask headless')
    assert.equal(hlRes.cards.length, 0, 'headless worker must never surface interactive question popups')
    assert.equal(hlRes.reply, 'elicit:decline')

    // 2. Interactive (headless: false) readonly Bot MUST still be allowed to ask the user a question
    const sInteractive = await adapter.open({
      sessionId: 'ses_bot_interactive_elicit',
      cwd: dir,
      mode: 'read',
      botRuntime: { ...baseBotRt, botId: 'bot_int', headless: false },
    })
    const qEvents: SessionEventDraft[] = []
    sInteractive.onEvent((ev) => {
      qEvents.push(ev)
      if (ev.kind === 'app_request') {
        void sInteractive.answer(ev.requestId, { answers: { env: 'dev' } })
      }
    })
    const done = new Promise<void>((resolve) => {
      const off = sInteractive.onEvent((ev) => { if (ev.kind === 'turn_ended') { off(); resolve() } })
    })
    await sInteractive.prompt('p-int', 'ask interactive')
    await done
    const intReply = qEvents.filter((e): e is Extract<SessionEventDraft, { kind: 'text_delta' }> => e.kind === 'text_delta').map((e) => e.text).join('')
    assert.equal(qEvents.some((e) => e.kind === 'app_request' && e.requestKind === 'question'), true)
    assert.equal(intReply, 'elicit:accept')
  } finally {
    await adapter.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})
