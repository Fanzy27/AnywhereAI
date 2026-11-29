import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, realpathSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createCodexAdapter, codexSubagentMetaFromThread, isCodexRootAgentPath } from '../src/adapters/codex.ts'
const FAKE = fileURLToPath(new URL('./fake/fake-codex.mjs', import.meta.url))
const cwd = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-cx-')))
const spec = { command: process.execPath, args: [FAKE] }
const waitFor = async (pred: () => boolean, ms = 4000, label = 'timeout') => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error(label); await new Promise((r) => setTimeout(r, 15)) } }

test('codex adapter: prompt -> events validate; discovery', async () => {
  const a = createCodexAdapter(spec)
  const s = await a.open({ sessionId: 's1', cwd: cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  await s.prompt('00000000-0000-4000-8000-000000000001', 'hello')
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
  for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
  assert.ok(evs.some((e) => e.kind === 'text_delta'), 'has text_delta')
  assert.ok(evs.some((e) => e.kind === 'turn_ended'), 'has turn_ended')
  // Codex auto-names the thread (thread/name/updated): the draft carries the ENGINE's name, not the first query.
  assert.ok(evs.some((e) => e.kind === 'session_title' && (e as { title?: string }).title === 'Fake Thread Name'), 'engine title event')
  // The platform may ask the engine's own model for a title when it did not name the session itself.
  const suggested = await a.suggestTitle?.('User: hi\nAssistant: hello')
  assert.ok(typeof suggested === 'string' && suggested.includes('with-snapshot'), 'engine-model title suggestion: ' + String(suggested))
  const list = await a.listSessions?.()
  assert.equal(list?.length, 1)
  await a.dispose()
})

test('codex adapter: approval round trip', async () => {
  const a = createCodexAdapter(spec)
  const s = await a.open({ sessionId: 's2', cwd: cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  const promptP = s.prompt('00000000-0000-4000-8000-000000000002', 'NEEDAPPROVAL')
  await waitFor(() => evs.some((e) => e.kind === 'app_request'))
  const req = evs.find((e) => e.kind === 'app_request')!
  assert.ok(SessionEventDraftSchema.safeParse(req).success)
  assert.ok(req.kind === 'app_request' && req.optionsSource === 'synthesized', 'the real schema has no availableDecisions: options are synthesised')
  await s.answer(req.kind === 'app_request' ? req.requestId : '', { decision: 'allow_once' })
  await promptP
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
  assert.ok(evs.some((e) => e.kind === 'tool_call_started'))
  await a.dispose()
})

test('codex adapter: real model catalogue (efforts/default), model+effort reach the engine, real tool arguments', async () => {
  const d = cwd(); const log = join(d, 'calls.jsonl')
  const a = createCodexAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_CODEX_LOG: log } })
  try {
    const cat = await a.catalog!()
    assert.equal(cat.source, 'runtime')
    assert.deepEqual(cat.models.map((m) => m.id), ['gpt-6.1-sol', 'gpt-mini'])
    assert.deepEqual(cat.models[0]!.efforts, ['low', 'high'])
    assert.equal(cat.models[0]!.defaultEffort, 'low')
    assert.equal(cat.model, 'gpt-mini', "the engine's own config decides the current model (real codex settings)")
    assert.equal(cat.effort, 'high', 'the engine config reasoning effort is reported as the current effort')
    const s = await a.open({ sessionId: 'cat-1', cwd: d, model: 'gpt-mini', effort: 'high' })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
    await s.prompt('00000000-0000-4000-8000-0000000000c1', 'TOOLTHEN')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: any })
    assert.equal(calls.find((c) => c.method === 'thread/start')!.params.model, 'gpt-mini', 'model is a thread launch option')
    assert.equal(calls.find((c) => c.method === 'turn/start')!.params.effort, 'high', 'effort is a per-turn option in the real TurnStartParams')
    assert.equal(evs.find((e) => e.kind === 'effort' ), undefined, 'effort is echoed only when the engine reports thread/settings/updated')
    const started = evs.find((e) => e.kind === 'tool_call_started')!
    assert.ok(started.kind === 'tool_call_started' && started.input !== undefined)
    const input = JSON.parse((started as any).input)
    assert.equal(input.command, 'echo hi', 'only the item arguments, never the whole item')
    assert.equal(JSON.stringify(input).includes('"type":'), false)
    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})

test('codex adapter: a native sub-agent thread becomes a child lane (session_linked + task_*), not a dropped notice', async () => {
  const a = createCodexAdapter(spec)
  const s = await a.open({ sessionId: 'child-1', cwd: cwd() })
  const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
  await s.prompt('00000000-0000-4000-8000-0000000000c2', 'CHILD')
  await waitFor(() => evs.some((e) => e.kind === 'task_ended'), 6000)
  const link = evs.find((e) => e.kind === 'session_linked')!
  assert.ok(link.kind === 'session_linked' && link.child === 'child-thread-1' && link.parent === 'child-1')
  assert.ok(evs.some((e) => e.kind === 'task_started' && e.taskId === 'child-thread-1'))
  assert.ok(evs.some((e) => e.kind === 'task_ended' && e.taskId === 'child-thread-1'))
  const childText = evs.find((e) => e.kind === 'text_delta' && e.agentPath.length === 1)
  assert.deepEqual((childText as any).agentPath, ['child-thread-1'])
  assert.ok(evs.some((e) => e.kind === 'tool_call_started' && e.agentPath.length === 1))
  for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
  await a.dispose()
})

test('codex adapter: native question round trip (requestUserInput -> options -> answers by label)', async () => {
  const d = cwd(); const log = join(d, 'calls.jsonl')
  const a = createCodexAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_CODEX_LOG: log } })
  try {
    const s = await a.open({ sessionId: 's-q', cwd: d })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    const promptP = s.prompt('00000000-0000-4000-8000-0000000000a1', 'ASKUSER')
    await waitFor(() => evs.some((e) => e.kind === 'app_request'))
    const req = evs.find((e) => e.kind === 'app_request')!
    assert.equal(SessionEventDraftSchema.safeParse(req).success, true)
    if (req.kind !== 'app_request') throw new Error('not app_request')
    assert.equal(req.requestKind, 'question')
    const q = req.questions?.[0]
    assert.ok(q, 'real questions must reach the platform: ' + JSON.stringify(req))
    assert.equal(q.id, 'color')
    assert.equal(q.text, 'Which color?')
    assert.deepEqual(q.options.map((o) => [o.id, o.label, o.hint]), [['red', 'red', 'warm']])
    assert.equal(q.allowOther, true)
    // The web sends the option id; the adapter must hand Codex the option LABEL (its own wire contract).
    assert.equal(await s.answer(req.requestId, { decision: 'allow_once', answers: { color: 'red' } }), true)
    await promptP
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const wire = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: any })
    assert.deepEqual(wire.find((c) => c.method === 'response:item/tool/requestUserInput')?.params, { answers: { color: { answers: ['red'] } } })
  } finally { await a.dispose() }
})

test('codex adapter: strict question (isOther=false) has no free-text escape; the ask-user feature flag is enabled', async () => {
  const d = cwd(); const log = join(d, 'calls.jsonl')
  const a = createCodexAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_CODEX_LOG: log } })
  try {
    const s = await a.open({ sessionId: 's-strict', cwd: d })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    void s.prompt('00000000-0000-4000-8000-0000000000b1', 'ASKSTRICT').catch(() => undefined)
    await waitFor(() => evs.some((e) => e.kind === 'app_request'))
    const req = evs.find((e) => e.kind === 'app_request') as Extract<SessionEventDraft, { kind: 'app_request' }>
    const q = req.questions?.[0]
    assert.equal(q?.allowOther, false, 'isOther=false must not offer a free-text answer')
    assert.deepEqual(q?.options.map((o) => [o.id, o.label]), [['Postgres', 'Postgres'], ['SQLite', 'SQLite']])
    const argv = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: any }).find((c) => c.method === 'argv')
    assert.ok(argv, 'fake received argv')
    assert.ok(JSON.stringify(argv.params.args).includes('features.default_mode_request_user_input=true'), 'request_user_input feature must be enabled: ' + JSON.stringify(argv.params.args))
    await s.answer(req.requestId, { decision: 'allow_once', answers: { db: 'SQLite' } })
  } finally { await a.dispose() }
})

test('codex adapter: MCP elicitation is declined; dynamic tool calls fail without hanging the turn', async () => {
  const d = cwd(); const log = join(d, 'calls.jsonl')
  const a = createCodexAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_CODEX_LOG: log } })
  try {
    const s = await a.open({ sessionId: 's-elicit', cwd: d })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('00000000-0000-4000-8000-0000000000c1', 'ELICIT DYNAMICTOOL')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: any })
    const elicit = calls.find((c) => c.method === 'response:mcpServer/elicitation/request')
    assert.deepEqual(elicit?.params, { action: 'decline', content: null, _meta: null })
    const dyn = calls.find((c) => c.method === 'response:item/tool/call')
    assert.equal(dyn?.params?.success, false)
    assert.equal(evs.filter((e) => e.kind === 'turn_ended').length, 1)
  } finally { await a.dispose() }
})

test('codex adapter: request_user_input_async (questions on the agentMessage item) becomes an app_request and the answer is sent as the next user message', async () => {
  const d = cwd(); const log = join(d, 'calls.jsonl')
  const a = createCodexAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_CODEX_LOG: log } })
  try {
    const s = await a.open({ sessionId: 's-async', cwd: d })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('00000000-0000-4000-8000-0000000000d1', 'ASYNCUSER')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const req = evs.find((e) => e.kind === 'app_request') as Extract<SessionEventDraft, { kind: 'app_request' }> | undefined
    assert.ok(req, 'the async question must reach the platform (attached to the agentMessage item, not a JSON-RPC request)')
    assert.equal(req.requestKind, 'question')
    const q = req.questions?.[0]
    assert.equal(q?.text, '这是提问工具测试：你希望我接下来用哪种语言回复？')
    assert.deepEqual(q?.options.map((o) => o.label), ['中文', 'English'])
    assert.equal(q?.allowOther, true)
    // Answering is a normal next user message in the same thread (that is how Codex's async tool is settled).
    assert.equal(await s.answer(req.requestId, { decision: 'allow_once', answers: { [q!.id]: 'English' } }), true)
    await waitFor(() => readFileSync(log, 'utf8').includes('English'), 5000, 'answer delivered as a user message')
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: any })
    const turn = calls.filter((c) => c.method === 'turn/start').at(-1)
    assert.equal(JSON.stringify(turn?.params?.input ?? '').includes('English'), true, 'the chosen label must be sent to Codex as the next input: ' + JSON.stringify(turn?.params?.input))
  } finally { await a.dispose() }
})

test('codex adapter: mcpToolCall keeps server/tool, webSearch is web, shell stays run', async () => {
  const a = createCodexAdapter(spec)
  const s = await a.open({ sessionId: 's-sem', cwd: cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  await s.prompt('00000000-0000-4000-8000-0000000000aa', 'MCPTOOL')
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
  const started = evs.filter((e) => e.kind === 'tool_call_started') as Array<Extract<SessionEventDraft, { kind: 'tool_call_started' }>>
  const mcp = started.find((e) => e.callId === 'mcp-1')!
  assert.equal(mcp.server, 'github'); assert.equal(mcp.tool, 'create_issue'); assert.equal(mcp.toolKind, 'other')
  assert.ok(SessionEventDraftSchema.safeParse(mcp).success)
  const web = started.find((e) => e.callId === 'web-1')!
  assert.equal(web.toolKind, 'web')
  await a.dispose()
})

test('codex adapter: subAgentActivity registers the child with model/effort; empty-receiver wait names the live child', async () => {
  const a = createCodexAdapter(spec)
  const s = await a.open({ sessionId: 's-sub', cwd: cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  await s.prompt('00000000-0000-4000-8000-0000000000bb', 'SUBSPAWN')
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
  for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
  const spawn = evs.find((e) => e.kind === 'tool_call_started' && e.tool === 'subagent.spawn')
  assert.ok(spawn, 'a visible spawn row exists')
  const upd = evs.find((e) => e.kind === 'task_updated' && e.taskId === 'kid-1' && e.model === 'gpt-mini') as { effort?: string; description?: string } | undefined
  assert.ok(upd, 'child task carries model'); assert.equal(upd!.effort, 'low'); assert.equal(upd!.description, '/root/reviewer')
  const wait = evs.find((e) => e.kind === 'tool_call_started' && e.callId === 'wait-1') as { input?: string } | undefined
  assert.deepEqual(JSON.parse(wait!.input!).receivers, ['kid-1'])
  // Inspector catalog: local children only, never opening a child session.
  const cat = await s.listSubagents!()
  assert.equal(cat.supported, true)
  assert.deepEqual(cat.subagents.map((x) => [x.id, x.name, x.activity]), [['kid-1', '/root/reviewer', 'inactive']])
  await a.dispose()
})

test('codex adapter: suggestTitle / fork / second root session on shared app-server NEVER become phantom subagents', async () => {
  const a = createCodexAdapter(spec)
  const d = cwd()
  try {
    const s1 = await a.open({ sessionId: 's-no-phantom-1', cwd: d })
    const evs1: SessionEventDraft[] = []
    s1.onEvent((e) => evs1.push(e))
    await s1.prompt('00000000-0000-4000-8000-0000000000e1', '你可以打开网页吗')
    await waitFor(() => evs1.some((e) => e.kind === 'turn_ended'))

    // Trigger the exact post-turn title generation (`askSide` -> `thread/start { ephemeral: true }`) that previously
    // raced `thread/started` ahead of the RPC response and hijacked the ephemeral thread as a phantom subagent.
    const title = await a.suggestTitle?.('User: 你可以打开网页吗\nAssistant: 可以。')
    assert.ok(typeof title === 'string' && title.length > 0)

    // Also open a second independent root session AND run a forked side-ask (`thread/fork`) on the SAME shared app-server.
    const s2 = await a.open({ sessionId: 's-no-phantom-2', cwd: d })
    const evs2: SessionEventDraft[] = []
    s2.onEvent((e) => evs2.push(e))
    const sideFork = await a.askSide!({ mode: 'fork', engineRef: s1.engineRef()!, cwd: d, question: 'what did we talk about?', timeoutMs: 10_000, maxReplyChars: 500 })
    assert.ok(typeof sideFork.text === 'string' && sideFork.text.length > 0, 'forked side-ask succeeded: ' + JSON.stringify(sideFork))
    await s2.prompt('00000000-0000-4000-8000-0000000000e2', 'hello from session 2')
    await waitFor(() => evs2.some((e) => e.kind === 'turn_ended'))
    await new Promise((r) => setTimeout(r, 60))

    const subagentKinds = new Set(['session_linked', 'task_started', 'task_updated', 'task_ended'])
    const leaked1 = evs1.filter((e) => subagentKinds.has(e.kind) || (e.kind === 'tool_call_started' && e.tool === 'subagent.spawn') || e.agentPath.length > 0)
    const leaked2 = evs2.filter((e) => subagentKinds.has(e.kind) || (e.kind === 'tool_call_started' && e.tool === 'subagent.spawn') || e.agentPath.length > 0)
    assert.deepEqual(leaked1, [], 's1 must NEVER receive phantom subagent events from suggestTitle/s2/fork')
    assert.deepEqual(leaked2, [], 's2 must NEVER receive phantom subagent events')
    assert.deepEqual(await s1.listSubagents!(), { supported: false, subagents: [] })
    assert.deepEqual(await s2.listSubagents!(), { supported: false, subagents: [] })
  } finally { await a.dispose() }
})

test('codex adapter: internal utility threads (compact/review/memory_consolidation/other), root /root subAgentActivity, and notFound collab receivers are ignored', async () => {
  assert.equal(isCodexRootAgentPath('/root'), true)
  assert.equal(isCodexRootAgentPath('root'), true)
  assert.equal(isCodexRootAgentPath('/root/worker'), false)
  assert.equal(codexSubagentMetaFromThread({ id: 'x', ephemeral: true, source: { subAgent: { thread_spawn: { parent_thread_id: 'p1' } } } }), undefined)
  assert.equal(codexSubagentMetaFromThread({ id: 'x', forkedFromId: 'p1', source: { subAgent: { thread_spawn: { parent_thread_id: 'p1' } } } }), undefined)
  assert.equal(codexSubagentMetaFromThread({ id: 'x', source: { subAgent: 'compact' } }), undefined)
  assert.equal(codexSubagentMetaFromThread({ id: 'x', source: { subAgent: 'review' } }), undefined)
  assert.equal(codexSubagentMetaFromThread({ id: 'x', source: { subAgent: 'memory_consolidation' } }), undefined)
  assert.equal(codexSubagentMetaFromThread({ id: 'x', source: { subAgent: { other: 'title' } } }), undefined)
  assert.deepEqual(
    codexSubagentMetaFromThread({ id: 'c1', source: { subAgent: { thread_spawn: { parent_thread_id: 'p1', agent_path: '/root/w', agent_nickname: 'W' } } } }),
    { parentThreadId: 'p1', name: '/root/w' },
  )

  const a = createCodexAdapter(spec)
  const s = await a.open({ sessionId: 's-noise', cwd: cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  await s.prompt('00000000-0000-4000-8000-0000000000e3', 'INTERNAL_NOISE')
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
  await new Promise((r) => setTimeout(r, 40))

  const leaked = evs.filter((e) =>
    e.kind === 'session_linked' || e.kind === 'task_started' || e.kind === 'task_ended' ||
    (e.kind === 'tool_call_started' && e.tool === 'subagent.spawn') || e.agentPath.length > 0,
  )
  assert.deepEqual(leaked, [], 'internal/orphan/root/notFound frames must never produce subagent events')
  assert.deepEqual(await s.listSubagents!(), { supported: false, subagents: [] })
  await a.dispose()
})

test('codex adapter: nested depth-2 thread_spawn preserves full agentPath, replays early frames, and settles catalog on turn/completed', async () => {
  const a = createCodexAdapter(spec)
  const s = await a.open({ sessionId: 's-nested', cwd: cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  await s.prompt('00000000-0000-4000-8000-0000000000e4', 'NESTED_CHILD')
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended' && e.agentPath.length === 0))
  for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)

  // Early out-of-order grandchild delta must be replayed on the nested depth-2 path ['nested-c1', 'nested-c2']!
  const earlyDelta = evs.find((e) => e.kind === 'text_delta' && e.text === 'early-grandchild-text')
  assert.ok(earlyDelta, 'early out-of-order grandchild frame was buffered and replayed')
  assert.deepEqual(earlyDelta.agentPath, ['nested-c1', 'nested-c2'])

  // task_started emitted on parent path so toolCallId aligns with parent spawn tool call at every depth
  const c1Task = evs.find((e) => e.kind === 'task_started' && e.taskId === 'nested-c1')
  const c2Task = evs.find((e) => e.kind === 'task_started' && e.taskId === 'nested-c2')
  assert.deepEqual(c1Task?.agentPath, [])
  assert.deepEqual(c2Task?.agentPath, ['nested-c1'])

  const cat = await s.listSubagents!()
  assert.equal(cat.supported, true)
  const c1 = cat.subagents.find((x) => x.id === 'nested-c1')
  const c2 = cat.subagents.find((x) => x.id === 'nested-c2')
  assert.ok(c1 && c2)
  assert.equal(c1.depth, 1)
  assert.equal(c1.hasChildren, true)
  assert.equal(c1.activity, 'inactive', 'turn/completed must settle child status to inactive')
  assert.equal(c2.depth, 2)
  assert.equal(c2.parentId, 'nested-c1')
  assert.equal(c2.hasChildren, false)
  assert.equal(c2.activity, 'inactive')
  await a.dispose()
})
