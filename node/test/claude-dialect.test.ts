/**
 * Conformance pack pinning the Claude Code stream-json dialect that adapters/claude.ts DEPENDS ON.
 *
 * UNVERIFIED-AGAINST-REAL-CLI: there is no `claude` binary on the development machine, so every expectation below is our
 * documented/ported understanding (DS-Bot local-agents/claude.js, OAR docs/runtimes/claude.md), NOT an observation of the
 * real CLI. The same expectations are meant to be re-checked against a real binary with `node scripts/claude-smoke.mjs`
 * (CLAUDE_BIN=... opt-in, temp HOME) — see README "Claude conformance". When a real run disagrees, fix BOTH the adapter and this pack.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, realpathSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { rewriteClaudeTranscriptForFork } from '../src/adapters/claude-sdk.ts'
import { spawnSupervisedProcess } from '../src/runtime/supervisor.ts'
import type { RemoteSpawnTransport } from '../src/adapters/types.ts'

const REC = fileURLToPath(new URL('./fake/claude-recorder.mjs', import.meta.url))
const waitFor = async (pred: () => boolean, ms = 4000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 15)) } }

async function drive(decision: 'allow_once' | 'deny', openExtra: Record<string, unknown> = {}, message?: string) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cld-'))); const log = join(d, 'log.jsonl')
  const a = createClaudeAdapter({ command: process.execPath, args: [REC], env: { FAKE_CLAUDE_LOG: log } })
  try {
    const s = await a.open({ sessionId: 's', cwd: d, mode: 'write', ...openExtra })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
    await s.prompt('00000000-0000-4000-8000-000000000001', 'hello')
    await waitFor(() => evs.some((e) => e.kind === 'app_request'))
    const req = evs.find((e) => e.kind === 'app_request') as any
    if (message) assert.equal(s.takesAnswerMessage?.(req.requestId, decision === 'deny'), decision === 'deny')
    await s.answer(req.requestId, { decision, ...(message ? { message } : {}) })
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { kind: string; v: any })
    return { evs, req, argv: lines.find((l) => l.kind === 'argv')!.v as string[], stdin: lines.filter((l) => l.kind === 'stdin').map((l) => l.v) }
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
}

test('claude dialect [UNVERIFIED-AGAINST-REAL-CLI]: launch flags', async () => {
  const { argv } = await drive('allow_once', { engineRef: 'abc-123', model: 'opus', system: 'be brief' })
  // print mode + stream-json both ways + verbose are required for the stream-json OUTPUT format
  for (const f of ['--print', '--verbose']) assert.ok(argv.includes(f), f)
  assert.equal(argv[argv.indexOf('--input-format') + 1], 'stream-json'); assert.equal(argv[argv.indexOf('--output-format') + 1], 'stream-json')
  assert.equal(argv[argv.indexOf('--permission-prompt-tool') + 1], 'stdio', 'permission needs arrive as control_request on stdout')
  assert.equal(argv[argv.indexOf('--resume') + 1], 'abc-123')
  assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'acceptEdits'); assert.equal(argv[argv.indexOf('--model') + 1], 'opus')
  assert.equal(argv[argv.indexOf('--append-system-prompt') + 1], 'be brief')
  assert.ok(!argv.includes('--fork-session'), 'the platform session itself never forks')
})

test('claude dialect [UNVERIFIED-AGAINST-REAL-CLI]: stdin user message, control_request can_use_tool in, control_response out', async () => {
  const allow = await drive('allow_once')
  assert.deepEqual(allow.stdin[0], { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } })
  // inbound: {type:'control_request', request_id, request:{subtype:'can_use_tool', tool_name, input, tool_use_id}}
  assert.equal(allow.req.requestId, 'rq1'); assert.equal(allow.req.type, 'can_use_tool'); assert.equal(allow.req.requestKind, 'approval'); assert.equal(allow.req.callId, 'tu1')
  assert.deepEqual(allow.req.options.map((o: any) => o.id), ['allow', 'deny']); assert.equal(allow.req.optionsSource, 'synthesized')
  assert.ok(SessionEventDraftSchema.safeParse(allow.req).success)
  // outbound: {type:'control_response', response:{subtype:'success', request_id, response:{behavior:'allow', updatedInput}}}
  assert.deepEqual(allow.stdin[1], { type: 'control_response', response: { subtype: 'success', request_id: 'rq1', response: { behavior: 'allow', updatedInput: { command: 'ls' } } } })
  const deny = await drive('deny')
  assert.deepEqual(deny.stdin[1], { type: 'control_response', response: { subtype: 'success', request_id: 'rq1', response: { behavior: 'deny', message: 'The user denied this action.' } } })
  // the user's written reply travels as Claude's native deny reason
  const reasoned = await drive('deny', {}, 'use the staging database instead')
  assert.deepEqual(reasoned.stdin[1], { type: 'control_response', response: { subtype: 'success', request_id: 'rq1', response: { behavior: 'deny', message: 'The user denied this action: use the staging database instead' } } })
})

test('claude dialect [UNVERIFIED-AGAINST-REAL-CLI]: stdout events map to protocol events; result ends the turn', async () => {
  const { evs } = await drive('allow_once')
  const kinds = evs.map((e) => e.kind)
  for (const k of ['user_message', 'model', 'tool_call_started', 'app_request', 'tool_call_ended', 'text_delta', 'turn_ended']) assert.ok((kinds as string[]).includes(k), k)
  assert.ok(kinds.indexOf('tool_call_started') < kinds.indexOf('app_request'))
  assert.deepEqual((evs.find((e) => e.kind === 'turn_ended') as any).outcome, { kind: 'completed' })
  for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, String(e.kind))
})

test('claude dialect: interrupt request shape; native fork and snapshot side-ask are advertised', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cld-'))); const log = join(d, 'log.jsonl')
  const a = createClaudeAdapter({ command: process.execPath, args: [REC], env: { FAKE_CLAUDE_LOG: log } })
  try {
    const s = await a.open({ sessionId: 's', cwd: d })
    await s.prompt('00000000-0000-4000-8000-000000000002', 'x'); await s.cancel()
    await waitFor(() => existsSync(log) && readFileSync(log, 'utf8').includes('"interrupt"'))
    const m = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.kind === 'stdin').map((l) => l.v).find((v) => v.request?.subtype === 'interrupt')
    assert.equal(m.type, 'control_request'); assert.match(m.request_id, /^int-/)
    const c = a.capabilities()
    assert.equal(c.fork, 'native'); assert.deepEqual(c.ask, ['snapshot']); assert.equal((c as any).forkProbe, 'verified')
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})


test('claude native fork clones the persisted transcript to a fresh engine id', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cld-fork-')))
  const cfg = join(d, 'claude'); const project = join(cfg, 'projects', '-tmp'); mkdirSync(project, { recursive: true })
  const source = join(project, 'sess-1.jsonl')
  writeFileSync(source, '{"type":"assistant","sessionId":"sess-1","text":"old"}\n')
  const a = createClaudeAdapter({ command: process.execPath, args: [REC], env: { FAKE_CLAUDE_LOG: join(d, 'log'), CLAUDE_CONFIG_DIR: cfg } })
  try {
    const s = await a.open({ sessionId: 's-fork', cwd: d })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
    await s.prompt('00000000-0000-4000-8000-0000000000f1', 'fork me')
    await waitFor(() => evs.some((e) => e.kind === 'app_request'))
    await s.answer((evs.find((e) => e.kind === 'app_request') as any).requestId, { decision: 'allow_once' })
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const { forkRef } = await s.fork!('last_turn_end')
    assert.match(forkRef, /^[0-9a-f-]{36}$/)
    const target = readFileSync(join(project, forkRef + '.jsonl'), 'utf8')
    assert.ok(target.includes('"sessionId":"' + forkRef + '"'))
    assert.ok(!target.includes('"sessionId":"sess-1"'))
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})


test('claude resumed sessions expose their engineRef before system/init (fork must not wait for a prompt)', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cld-resume-')))
  const a = createClaudeAdapter({ command: process.execPath, args: [REC], env: { FAKE_CLAUDE_LOG: join(d, 'log') } })
  try {
    const s = await a.open({ sessionId: 's-resume', cwd: d, engineRef: 'resume-1' })
    assert.equal(s.engineRef(), 'resume-1')
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})

test('claude stream-json: allows bypass switch, clamps oversized approval detail, handles control_cancel_request, and honors modeId with planMode:false', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cld-edge-')))
  const log = join(d, 'log.jsonl')
  const script = join(d, 'fake-claude-edge.mjs')
  writeFileSync(script, `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const log = (kind, v) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, v }) + '\\n')
log('argv', process.argv.slice(2))
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  log('stdin', m)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'sess-edge', model: 'm' })
    const longCmd = 'echo ' + 'Z'.repeat(3000)
    out({ type: 'control_request', request_id: 'rq-long', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: longCmd }, tool_use_id: 'tu-long' } })
    setTimeout(() => {
      out({ type: 'control_cancel_request', request_id: 'rq-long' })
      out({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
    }, 60)
  }
})
`)
  const a = createClaudeAdapter({ command: process.execPath, args: [script] })
  try {
    const s = await a.open({ sessionId: 's-edge', cwd: d, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    await s.prompt('00000000-0000-4000-8000-0000000000e1', 'run long bash')
    await waitFor(() => evs.some((e) => e.kind === 'app_request'))
    const req = evs.find((e) => e.kind === 'app_request') as Extract<SessionEventDraft, { kind: 'app_request' }>
    assert.equal(SessionEventDraftSchema.safeParse(req).success, true)
    assert.ok((req.detail?.length ?? 0) <= 2_000, 'detail must be clamped to <= 2000 chars')

    await waitFor(() => evs.some((e) => e.kind === 'app_request_cancelled' && (e as { requestId?: string }).requestId === 'rq-long'))
    assert.equal(s.pendingRequests(), 0, 'control_cancel_request must clear pending request')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))

    // configure({ modeId: 'bypassPermissions', planMode: false }) must send set_permission_mode: 'bypassPermissions'
    await a.configure!({ sessionId: 's-edge', modeId: 'bypassPermissions', planMode: false })
    await waitFor(() => readFileSync(log, 'utf8').includes('"bypassPermissions"'))
    const entries = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; v: any })
    const argv = entries.find((e) => e.kind === 'argv')!.v as string[]
    assert.ok(argv.includes('--allow-dangerously-skip-permissions'))
    const modeReq = entries.filter((e) => e.kind === 'stdin').map((e) => e.v).find((v) => v.request?.subtype === 'set_permission_mode')
    assert.equal(modeReq?.request?.mode, 'bypassPermissions')
  } finally {
    await a.dispose()
    rmSync(d, { recursive: true, force: true })
  }
})

test('claude transcript fork rewrites UUID chain, skips undo/title/sidechain, slices by upToAt, and supports mid-turn last_turn_end', () => {
  const srcId = '11111111-1111-4111-8111-111111111111'
  const t1 = '2026-12-01T10:00:00.000Z'
  const t2 = '2026-12-01T10:00:05.000Z'
  const t3 = '2026-12-01T10:00:10.000Z'
  const t4 = '2026-12-01T10:00:15.000Z'
  const t5 = '2026-12-01T10:00:20.000Z'
  const lines = [
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: t1, sessionId: srcId }),
    JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: t1, sessionId: srcId, isSidechain: false, message: { role: 'user', content: 'turn 1' } }),
    JSON.stringify({ type: 'file-history-snapshot', uuid: 'snap1', parentUuid: 'u1', timestamp: t1, sessionId: srcId }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'snap1', timestamp: t2, sessionId: srcId, isSidechain: false, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'reply 1' }] } }),
    JSON.stringify({ type: 'custom-title', sessionId: srcId, customTitle: 'Old Title' }),
    JSON.stringify({ type: 'assistant', uuid: 'side1', parentUuid: 'a1', timestamp: t2, sessionId: srcId, isSidechain: true, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'side' }] } }),
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: t3, sessionId: srcId }),
    JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: t3, sessionId: srcId, isSidechain: false, message: { role: 'user', content: 'turn 2' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a2_tool', parentUuid: 'u2', timestamp: t4, sessionId: srcId, isSidechain: false, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }] } }),
    JSON.stringify({ type: 'user', uuid: 'u2_tr', parentUuid: 'a2_tool', timestamp: t5, sessionId: srcId, isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }),
  ].join('\n') + '\n'

  // 1) Message-level fork at turn 1 (upToAt = t1): keeps turn 1 only, drops turn 2 + trailing queue-operation,
  //    remaps UUIDs, repairs parentUuid across skipped file-history-snapshot, drops custom-title & sidechain.
  const sliced = rewriteClaudeTranscriptForFork(lines, srcId, { upToAt: Date.parse(t1) })
  assert.equal(sliced.sliced, true)
  assert.equal(sliced.hasCompletedTurn, true)
  const slicedRows = sliced.rewritten.trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>)
  assert.equal(slicedRows.some((r) => r.type === 'file-history-snapshot'), false)
  assert.equal(slicedRows.some((r) => r.type === 'custom-title'), false)
  assert.equal(slicedRows.some((r) => r.isSidechain === true), false)
  assert.equal(slicedRows.some((r) => r.message?.content === 'turn 2'), false)
  const u1 = slicedRows.find((r) => r.type === 'user')!
  const a1 = slicedRows.find((r) => r.type === 'assistant')!
  assert.equal(u1.sessionId, sliced.forkRef)
  assert.notEqual(u1.uuid, 'u1')
  assert.notEqual(a1.uuid, 'a1')
  assert.equal(a1.parentUuid, u1.uuid, 'parentUuid must skip over removed file-history-snapshot and link to remapped u1')

  // 2) Running mid-turn (`onlyCompletedTurns: true`): turn 2 is still in-flight (no end_turn), so fork immediately
  //    at turn 1 without waiting for turn 2 to complete!
  const midTurn = rewriteClaudeTranscriptForFork(lines, srcId, { onlyCompletedTurns: true })
  assert.equal(midTurn.hasCompletedTurn, true)
  assert.equal(midTurn.sliced, true)
  const midRows = midTurn.rewritten.trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>)
  assert.equal(midRows.some((r) => r.message?.content === 'turn 2'), false)
  assert.equal(midRows.some((r) => r.type === 'assistant' && r.message?.stop_reason === 'end_turn'), true)
})

test('claude fork: empty / unpersisted / custom claudeRoot / running-with-completed-turn never misreport E_FORK_UNSUPPORTED', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cld-fork-err-')))
  const customRoot = join(d, 'custom-claude')
  const project = join(customRoot, 'projects', '-proj')
  mkdirSync(project, { recursive: true })
  const srcId = '22222222-2222-4222-8222-222222222222'
  const a = createClaudeAdapter({ command: process.execPath, args: [REC], env: { FAKE_CLAUDE_LOG: join(d, 'log') } }, { claudeRoot: customRoot })
  try {
    // 1) Brand-new idle session with no engineRef fails immediately with E_NO_ENGINE_REF (never hangs or reports E_FORK_UNSUPPORTED)
    const empty = await a.open({ sessionId: 's-empty', cwd: d })
    const t0 = Date.now()
    await assert.rejects(
      empty.fork!('last_turn_end'),
      (e: any) => e.code === 'E_NO_ENGINE_REF' && e.details?.reason === 'fork_no_engine_ref',
    )
    assert.ok(Date.now() - t0 < 2_000, 'fork on empty session must fail immediately, not hang on whenEngineRef')

    // 2) Resumed session whose JSONL does not exist yet fails with E_NO_ENGINE_REF (not E_FORK_UNSUPPORTED)
    const unpersisted = await a.open({ sessionId: 's-unpersisted', cwd: d, engineRef: '33333333-3333-4333-8333-333333333333' })
    await assert.rejects(
      unpersisted.fork!('last_turn_end'),
      (e: any) => e.code === 'E_NO_ENGINE_REF' && e.details?.reason === 'fork_not_persisted',
    )

    // 3) Custom options.claudeRoot (without spec.env.CLAUDE_CONFIG_DIR) is honored for local fork
    writeFileSync(
      join(project, `${srcId}.jsonl`),
      [
        JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-01T10:00:00.000Z', sessionId: srcId, message: { role: 'user', content: 'hi' } }),
        JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-01T10:00:02.000Z', sessionId: srcId, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hello' }] } }),
      ].join('\n') + '\n',
    )
    const custom = await a.open({ sessionId: 's-custom-root', cwd: d, engineRef: srcId })
    const { forkRef } = await custom.fork!('last_turn_end')
    assert.match(forkRef, /^[0-9a-f-]{36}$/)
    assert.ok(existsSync(join(project, `${forkRef}.jsonl`)), 'fork file must be written under options.claudeRoot')
  } finally {
    await a.dispose()
    rmSync(d, { recursive: true, force: true })
  }
})

test('claude remote SSH adapter advertises native fork and clones remote JSONL atomically', async () => {
  const srcId = '44444444-4444-4444-8444-444444444444'
  const remotePath = `/home/ubuntu/.claude/projects/-app/${srcId}.jsonl`
  const remoteBody = [
    JSON.stringify({ type: 'user', uuid: 'ru1', parentUuid: null, timestamp: '2026-12-01T10:00:00.000Z', sessionId: srcId, message: { role: 'user', content: 'turn 1' } }),
    JSON.stringify({ type: 'assistant', uuid: 'ra1', parentUuid: 'ru1', timestamp: '2026-12-01T10:00:01.000Z', sessionId: srcId, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ans 1' }] } }),
    JSON.stringify({ type: 'user', uuid: 'ru2', parentUuid: 'ra1', timestamp: '2026-12-01T10:00:10.000Z', sessionId: srcId, message: { role: 'user', content: 'turn 2' } }),
    JSON.stringify({ type: 'assistant', uuid: 'ra2', parentUuid: 'ru2', timestamp: '2026-12-01T10:00:11.000Z', sessionId: srcId, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ans 2' }] } }),
  ].join('\n') + '\n'
  const written: Array<{ dir: string; forkRef: string; content: string }> = []
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cld-rem-')))
  const fakeRemote: RemoteSpawnTransport = {
    id: 'ssh_test',
    label: 'test@remote',
    async which() { return process.execPath },
    spawn(opts) {
      return spawnSupervisedProcess({
        command: process.execPath,
        args: [REC, ...opts.args],
        cwd: d,
        env: { ...process.env, FAKE_CLAUDE_LOG: join(d, 'rem-log') },
        lifetime: 'session',
      })
    },
    async exec(opts) {
      const script = opts.args?.[1] ?? ''
      if (script.includes('__AA_PATH__:')) {
        return { code: 0, stdout: `__AA_PATH__:${remotePath}\n${remoteBody}`, stderr: '' }
      }
      if (script.includes('.jsonl.pending')) {
        written.push({ dir: opts.args?.[3] ?? '', forkRef: opts.args?.[4] ?? '', content: opts.stdin ?? '' })
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '2.1.330', stderr: '' }
    },
  }
  const a = createClaudeAdapter({ command: 'claude' }, { remote: fakeRemote, transport: 'stream-json' })
  try {
    const caps = a.capabilities()
    assert.equal(caps.fork, 'native', 'SSH remote Claude must advertise native fork')
    assert.equal((caps as any).forkProbe, 'verified')

    const s = await a.open({ sessionId: 's-rem', cwd: d, engineRef: srcId })
    const { forkRef } = await s.fork!('last_turn_end', { upToAt: Date.parse('2026-12-01T10:00:01.000Z') })
    assert.match(forkRef, /^[0-9a-f-]{36}$/)
    assert.equal(written.length, 1)
    assert.equal(written[0]!.dir, '/home/ubuntu/.claude/projects/-app')
    assert.equal(written[0]!.forkRef, forkRef)
    const rows = written[0]!.content.trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>)
    assert.equal(rows.length, 2, 'upToAt must slice remote Claude transcript to turn 1')
    assert.equal(rows[0]!.sessionId, forkRef)
    assert.notEqual(rows[0]!.uuid, 'ru1')
    assert.equal(rows[1]!.parentUuid, rows[0]!.uuid)
  } finally {
    await a.dispose()
    rmSync(d, { recursive: true, force: true })
  }
})
