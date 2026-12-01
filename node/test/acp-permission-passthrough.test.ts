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

test('antigravity dialect maps write -> auto (not accept-edits) and launches full with the skip flag', () => {
  const agy = getAcpAgentSpec('antigravity')!
  assert.equal(agy.dialect?.permissionModes?.write, 'auto')
  assert.equal(agy.dialect?.permissionModes?.full, 'auto')
  assert.equal(agy.dialect?.permissionModes?.read, 'default')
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

test('antigravity turbo mode: maps to wire auto + full tier, stays turbo across current_mode_update, and hot-switching to default restores cards', async () => {
  const { dir, adapter } = setup()
  try {
    const s = await adapter.open({ sessionId: 'ses_turbo', cwd: dir, mode: 'write', modeId: 'turbo' })
    const sMeta = s as unknown as { modeId?: string }
    assert.equal(sMeta.modeId, 'turbo')
    const { reply, cards } = await runTurn(s, 'list files')
    assert.match(reply, /^mode=auto /)
    assert.equal(cards.length, 0)
    assert.equal(sMeta.modeId, 'turbo', 'wire current_mode_update(auto) must not clobber logical modeId turbo')

    // Hot-switching from turbo -> default drops tier from full -> read so commands ask again
    const cfg = (await adapter.configure!({ sessionId: 'ses_turbo', modeId: 'default' })) as { modeId?: string }
    assert.equal(cfg.modeId, 'default')
    const turn2 = await runTurn(s, 'list files')
    assert.match(turn2.reply, /^mode=default /)
    assert.deepEqual(turn2.cards.map((c) => c.callId), ['call_ls', 'call_cat'])
  } finally { await adapter.dispose?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('antigravity resume in full tier without explicit modeId restores logical turbo over wire default/auto', async () => {
  const { dir, adapter } = setup()
  try {
    const s = await adapter.open({ sessionId: 'ses_resume_full', cwd: dir, engineRef: 'agy-existing-1', mode: 'full' })
    const sMeta = s as unknown as { modeId?: string }
    assert.equal(sMeta.modeId, 'turbo', 'resumed full-tier session must restore logical turbo instead of staying on wire default')
    const { reply, cards } = await runTurn(s, 'list files')
    assert.match(reply, /^mode=auto /)
    assert.equal(cards.length, 0)
  } finally { await adapter.dispose?.(); rmSync(dir, { recursive: true, force: true }) }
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
