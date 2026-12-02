/** ACP adapter: real catalogue from `session/new`, model/effort through config options, rawInput passthrough, updates mapping. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { countDiffLines, SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createAcpAdapter, detectAntigravityErrorText } from '../src/adapters/acp.ts'
const FAKE = fileURLToPath(new URL('./fake/fake-acp.mjs', import.meta.url))
const waitFor = async (pred: () => boolean, ms = 5000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 15)) } }

test('acp adapter: catalogue from session/new, model/effort applied through config options, rawInput passed through', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-')))
  const log = join(d, 'calls.jsonl')
  const a = createAcpAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_ACP_LOG: log } })
  try {
    const s = await a.open({ sessionId: 'acp-1', cwd: d, model: 'acp-small', effort: 'high' })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
    const cat = await a.catalog!()
    assert.equal(cat.source, 'runtime')
    assert.deepEqual(cat.models.map((m) => m.id), ['acp-large', 'acp-small'])
    assert.deepEqual(cat.models[0]!.efforts, ['low', 'high'], 'effort levels come from the thought_level config option')
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: any })
    const sets = calls.filter((c) => c.method === 'session/set_config_option')
    assert.deepEqual(sets.map((c) => [c.params.configId, c.params.value]), [['model', 'acp-small'], ['thought_level', 'high']], 'model+effort really reach the agent')
    await s.prompt('00000000-0000-4000-8000-0000000000a1', 'go')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const started = evs.find((e) => e.kind === 'tool_call_started')!
    assert.equal(JSON.parse((started as any).input).command, 'ls')
    const inputUpdate = evs.find((e) => e.kind === 'tool_call_input')!
    assert.equal(JSON.parse((inputUpdate as any).input).command, 'ls -la', 'tool_call_update rawInput is passed through')
    assert.equal((evs.find((e) => e.kind === 'tool_call_ended') as any).result, 'ok')
    assert.equal((evs.find((e) => e.kind === 'usage') as any).usage.context.tokens, 25)
    assert.equal((evs.find((e) => e.kind === 'effort') as any).effort, 'low', 'the config_option_update read-back is what is reported')
    assert.equal((evs.find((e) => e.kind === 'compaction_ended') as any).outcome, 'completed')
    assert.ok(evs.some((e) => e.kind === 'notice' && (e as any).code === 'E_ACP_UNKNOWN_UPDATE'), 'unknown ACP updates stay visible')
    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
    await s.close()
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})

test('antigravity acp: standalone upstream error banner turns fail instead of completing, while prose quoting it completes', async () => {
  assert.equal(detectAntigravityErrorText('\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n'), 'NOT_FOUND (code 404): Requested entity was not found.')
  assert.equal(detectAntigravityErrorText('Analysis:\n⚠ NOT_FOUND (code 404): Requested entity was not found.\nDone.'), undefined)
  assert.equal(detectAntigravityErrorText('⚠ normal warning message without status code'), undefined)

  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-agy-')))
  const a = createAcpAdapter({ command: process.execPath, args: [FAKE] }, { dialectId: 'antigravity' })
  try {
    const s = await a.open({ sessionId: 'agy-err-1', cwd: d })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))

    // 1. Real upstream 404 banner emitted after tool calls -> turn_ended outcome MUST be failed(provider).
    await s.prompt('00000000-0000-4000-8000-0000000000a2', 'agy-404')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
    const firstEnd = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
    assert.equal(firstEnd.outcome.kind, 'failed')
    if (firstEnd.outcome.kind === 'failed') {
      assert.equal(firstEnd.outcome.failure, 'provider')
      assert.equal(firstEnd.outcome.reason, 'NOT_FOUND (code 404): Requested entity was not found.')
    }

    // 2. Normal assistant prose quoting the same banner -> turn_ended outcome stays completed.
    await s.prompt('00000000-0000-4000-8000-0000000000a3', 'agy-prose-404')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
    const ends = evs.filter((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>[]
    assert.equal(ends[1]!.outcome.kind, 'completed')

    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
    await s.close()
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})

test('acp adapter: live whole-file diff (>100 KiB) is compacted to focused hunks preserving mid-file edits', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-diff-')))
  const a = createAcpAdapter({ command: process.execPath, args: [FAKE] })
  try {
    const s = await a.open({ sessionId: 'acp-diff-1', cwd: d })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
    await s.prompt('00000000-0000-4000-8000-0000000000a4', 'whole-file-diff')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const ended = evs.find((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-big-diff') as {
      diff?: Array<{ path: string; oldText: string | null; newText: string }>
    } | undefined
    assert.ok(ended?.diff && ended.diff.length === 1, 'should emit 1 focused hunk')
    const hunk = ended.diff[0]!
    assert.equal(hunk.path, '/repo/large.ts')
    assert.ok((hunk.oldText?.length ?? 0) < 1_000, 'whole-file diff must be compacted instead of shipping >100 KiB')
    assert.ok(hunk.newText.includes('updated_line_a') && hunk.newText.includes('updated_line_b'), 'mid-file edit must survive compaction')
    assert.deepEqual(countDiffLines(hunk), { added: 2, removed: 1 })
    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
    await s.close()
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})

test('acp adapter: emits E_ACP_RESUME_FALLBACK notice on failed resume/load and auto-closes idle sessions via session/close', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-resume-idle-')))
  const log = join(d, 'rpc.jsonl')
  const script = join(d, 'fake-acp-resume.mjs')
  writeFileSync(script, `
import readline from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = readline.createInterface({ input: process.stdin })
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
let seq = 0
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    write({
      jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      },
    })
    return
  }
  if (msg.method === 'session/resume' || msg.method === 'session/load') {
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Session not found in store' } })
    return
  }
  if (msg.method === 'session/new') {
    write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fresh-' + (++seq) } })
    return
  }
  if (msg.method === 'session/close') {
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  write({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`)
  const a = createAcpAdapter({ command: process.execPath, args: [script] }, { directSpawn: true, idleReclaimMs: 120 })
  try {
    const s = await a.open({ sessionId: 'acp-resume-1', cwd: d, engineRef: 'missing-desktop-id' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    const warn = evs.find((e) => e.kind === 'notice' && (e as { code?: string }).code === 'E_ACP_RESUME_FALLBACK') as
      | { tone: string; text: string; code?: string }
      | undefined
    assert.ok(warn, 'falling back from failed session/resume+session/load to session/new must emit E_ACP_RESUME_FALLBACK notice')
    assert.equal(warn!.tone, 'warn')
    assert.match(warn!.text, /missing-desktop-id/)
    assert.match(warn!.text, /Session not found in store/)
    assert.equal(s.engineRef(), 'fresh-1')
    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)

    // Per-session idle timer closes the session cleanly and invokes `session/close` when advertised.
    await waitFor(() => s.state() === 'closed', 2_000)
    await waitFor(() => readFileSync(log, 'utf8').includes('"session/close"'), 2_000)
    const methods = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { method: string }).method)
    assert.ok(methods.includes('session/resume'))
    assert.ok(methods.includes('session/load'))
    assert.ok(methods.includes('session/new'))
    assert.ok(methods.includes('session/close'))
  } finally {
    await a.dispose()
    rmSync(d, { recursive: true, force: true })
  }
})
