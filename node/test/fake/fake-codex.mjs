#!/usr/bin/env node
// Fake codex app-server: speaks JSON-RPC over stdio. Scenario driven by input.
import { createInterface } from 'node:readline'
import { appendFileSync, readFileSync } from 'node:fs'
// Request log (FAKE_CODEX_LOG=<file>) so tests can prove what the node did and did not send to the engine.
const LOG = process.env.FAKE_CODEX_LOG
const logCall = (method, params) => { if (LOG) appendFileSync(LOG, `${JSON.stringify({ method, params })}\n`) }
logCall('argv', { args: process.argv.slice(2) })
const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
let nextId = 100
const peer = { pending: new Map() }
const send = (method, params, timeout = 30000) => new Promise((resolve, reject) => {
  const id = ++nextId; peer.pending.set(id, { resolve, reject })
  write({ jsonrpc: '2.0', id, method, params }); setTimeout(() => { if (peer.pending.delete(id)) reject(new Error('timeout')) }, timeout)
})
const notify = (method, params) => write({ jsonrpc: '2.0', method, params })
let threadSeq = 0
const threads = new Map()
rl.on('line', async (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) { const c = peer.pending.get(m.id); if (c) { peer.pending.delete(m.id); m.error ? c.reject(Object.assign(new Error(m.error.message), m.error)) : c.resolve(m.result) } return }
  if (typeof m.method !== 'string') return
  logCall(m.method, m.params)
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  const refuse = (c, msg) => write({ jsonrpc: '2.0', id: m.id, error: { code: c, message: msg } })
  if (m.method === 'initialize') { respond({ userAgent: 'fake-codex/0.1', codexHome: '/tmp/fake', platformFamily: 'unix', platformOs: 'macos' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start') {
    const id = `thread-${++threadSeq}`; const ephemeral = m.params?.ephemeral === true
    threads.set(id, { cwd: m.params?.cwd, turn: null, ephemeral, preview: '', createdAt: 1795109035 })
    // Real codex app-server pushes `thread/started` BEFORE the `thread/start` RPC response resolves!
    notify('thread/started', { thread: { id, ephemeral, cwd: m.params?.cwd ?? '/w', source: 'appServer', status: { type: 'idle' } } })
    respond({ thread: { id, ephemeral } });
    if (!ephemeral) notify('thread/name/updated', { threadId: id, threadName: 'Fake Thread Name' }); return
  }
  if (m.method === 'thread/fork') {
    const src = threads.get(m.params?.threadId)
    if (!src) { refuse(-32600, `no rollout found for thread id ${String(m.params?.threadId)}`); return }
    if (m.params?.ephemeral && m.params?.excludeTurns !== true) { refuse(-32600, 'ephemeral paginated thread/fork requires `excludeTurns: true`'); return }
    const id = `fork-${++threadSeq}`; threads.set(id, { cwd: m.params?.cwd ?? src.cwd, turn: null, ephemeral: true, forkedFrom: m.params.threadId, preview: '' })
    notify('thread/started', { thread: { id, forkedFromId: m.params.threadId, ephemeral: true, cwd: m.params?.cwd ?? src.cwd, source: 'appServer', status: { type: 'idle' } } })
    respond({ thread: { id, forkedFromId: m.params.threadId, ephemeral: true, path: null, turns: [] } }); return
  }
  if (m.method === 'thread/unsubscribe') { respond({}); return }
  if (m.method === 'thread/resume') { respond({}); return }
  if (m.method === 'thread/list' && process.env.FAKE_CODEX_LIST_FIXTURE) { respond(JSON.parse(readFileSync(process.env.FAKE_CODEX_LIST_FIXTURE, 'utf8'))); return }
  if (m.method === 'thread/list' && process.env.FAKE_CODEX_PAGES) {
    const n = Number(process.env.FAKE_CODEX_PAGES); const at = Number(m.params?.cursor ?? 0)
    respond({ data: [{ id: `p${at}`, cwd: '/w', preview: `page ${at}`, updatedAt: 1, createdAt: 1 }], nextCursor: at + 1 < n ? String(at + 1) : null, backwardsCursor: null }); return
  }
  // The real app-server exposes the *effective* config (what the user's CLI is actually configured with).
  if (m.method === 'config/read') {
    respond({ config: { model: 'gpt-mini', model_provider: 'custom', model_reasoning_effort: 'high', model_catalog_json: '/tmp/models.json' } }); return
  }
  if (m.method === 'model/list') {
    respond({ data: [
      { model: 'gpt-6.1-sol', displayName: 'GPT 6.1 Sol', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'low' },
      { model: 'gpt-mini', displayName: 'GPT Mini', supportedReasoningEfforts: [] },
    ] }); return
  }
  if (m.method === 'thread/list') { respond({ data: [...threads.entries()].filter(([, t]) => !t.ephemeral && t.preview !== '').map(([id, t]) => ({ id, cwd: t.cwd, preview: t.preview, updatedAt: 1795109039, createdAt: t.createdAt, parentThreadId: null, forkedFromId: null })), nextCursor: null, backwardsCursor: null }); return }
  if (m.method === 'turn/start') {
    const tid = m.params?.threadId; const text = (m.params?.input ?? []).map(b => b.text ?? '').join('')
    const turnId = `turn-${String(Date.now())}-${String(++threadSeq)}`; const thread = threads.get(tid) ?? {}; thread.turn = turnId; if (!thread.preview && !thread.ephemeral) thread.preview = text.slice(0, 80)
    respond({ turn: { id: turnId } })
    notify('turn/started', { threadId: tid, turn: { id: turnId } })
    if (text.includes('NEEDAPPROVAL')) {
      const r = await send('item/commandExecution/requestApproval', { kind: 'command', threadId: tid, turnId, reason: `run: ${text}`, command: 'dangerous-cmd', itemId: 'item-1', startedAtMs: 1, environmentId: null })
      logCall('response:item/commandExecution/requestApproval', r)
      if (r?.decision === 'accept') {
        notify('item/started', { threadId: tid, item: { type: 'commandExecution', id: 'item-1' } })
        notify('item/completed', { threadId: tid, item: { type: 'commandExecution', id: 'item-1', aggregatedOutput: 'done' } })
      }
    }
    for (const [tag, method, params] of [
      ['LEGACYAPPROVAL', 'execCommandApproval', { conversationId: tid, callId: 'call-7', approvalId: null, command: ['rm', '-rf', 'x'], cwd: '/w', reason: null, parsedCmd: [] }],
      ['FILEAPPROVAL', 'item/fileChange/requestApproval', { threadId: tid, turnId, itemId: 'fc-1', startedAtMs: 1, reason: 'write outside', grantRoot: '/w' }],
      ['PERMSAPPROVAL', 'item/permissions/requestApproval', { threadId: tid, turnId, itemId: 'pm-1', environmentId: null, startedAtMs: 1, cwd: '/w', reason: 'net', permissions: { network: { enabled: true }, fileSystem: null } }],
      ['ASKUSER', 'item/tool/requestUserInput', { threadId: tid, turnId, itemId: 'qi-1', isBlocking: true, autoResolutionMs: null, questions: [{ id: 'color', header: 'Pick', question: 'Which color?', isOther: true, isSecret: false, options: [{ label: 'red', description: 'warm' }] }] }],
      ['ASKSTRICT', 'item/tool/requestUserInput', { threadId: tid, turnId, itemId: 'qi-2', isBlocking: true, autoResolutionMs: null, questions: [{ id: 'db', header: 'DB', question: 'Which database?', isOther: false, isSecret: false, options: [{ label: 'Postgres', description: 'pg' }, { label: 'SQLite', description: 'file' }] }] }],
      ['ELICIT', 'mcpServer/elicitation/request', { threadId: tid, turnId, serverName: 'probe', environmentId: null, mode: 'form', _meta: null, message: 'MCP wants input', requestedSchema: { type: 'object', properties: { token: { type: 'string' } } } }],
      ['DYNAMICTOOL', 'item/tool/call', { threadId: tid, turnId, callId: 'dyn-1', namespace: null, tool: 'host_tool', arguments: {} }],
    ]) {
      if (text.includes(tag)) { const r = await send(method, params); logCall(`response:${method}`, r) }
    }
    if (text.includes('ASYNCUSER')) {
      const item = { type: 'agentMessage', id: 'am-async-1', text: '这是提问工具测试：你希望我接下来用哪种语言回复？', phase: 'final_answer', memoryCitation: null, delivery: 'async', questions: [{ title: '这是提问工具测试：你希望我接下来用哪种语言回复？', options: ['中文', 'English'] }], startedAtMs: Date.now(), completedAtMs: null }
      notify('item/started', { threadId: tid, turnId, item: { ...item, completedAtMs: null } })
      notify('item/completed', { threadId: tid, turnId, item: { ...item, completedAtMs: Date.now() } })
      notify('item/completed', { threadId: tid, turnId, item: { type: 'agentMessage', id: 'am-async-2', text: '已发出一个测试问题，你可以选择“中文”或“English”，也可以直接输入文字。' } })
    }
    if (text.includes('MCPTOOL')) {
      const mcp = { type: 'mcpToolCall', id: 'mcp-1', server: 'github', tool: 'create_issue', arguments: { title: 'bug' }, status: 'inProgress' }
      notify('item/started', { threadId: tid, turnId, item: mcp })
      notify('item/completed', { threadId: tid, turnId, item: { ...mcp, status: 'completed' } })
      const web = { type: 'webSearch', id: 'web-1', query: 'node test runner' }
      notify('item/started', { threadId: tid, turnId, item: web })
      notify('item/completed', { threadId: tid, turnId, item: web })
    }
    if (text.includes('SUBSPAWN')) {
      // real app-server shape (generated TS): subAgentActivity + collabAgentToolCall with senderThreadId/receiverThreadIds/agentsStates
      notify('item/started', { threadId: tid, turnId, item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'kid-1', agentPath: '/root/reviewer', model: 'gpt-mini', reasoningEffort: 'low' } })
      notify('item/completed', { threadId: tid, turnId, item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'kid-1', agentPath: '/root/reviewer', model: 'gpt-mini', reasoningEffort: 'low' } })
      const w = { type: 'collabAgentToolCall', id: 'wait-1', tool: 'wait', status: 'inProgress', senderThreadId: tid, receiverThreadIds: [], prompt: null, model: null, reasoningEffort: null, agentsStates: {} }
      notify('item/started', { threadId: tid, turnId, item: w })
      notify('item/completed', { threadId: tid, turnId, item: { ...w, status: 'completed', agentsStates: { 'kid-1': { status: 'completed', message: 'ok' } } } })
      // A finished child reports its own completion (real app-server: kind 'completed').
      for (const m of ['item/started', 'item/completed']) notify(m, { threadId: tid, turnId, item: { type: 'subAgentActivity', id: 'sa-2', kind: 'completed', agentThreadId: 'kid-1', agentPath: '/root/reviewer', model: 'gpt-mini', reasoningEffort: 'low' } })
    }
    if (text.includes('SLOW')) await new Promise((r) => setTimeout(r, 700))
    if (text.includes('CHILD')) {
      const child = 'child-thread-1'
      notify('thread/started', { thread: { id: child, parentThreadId: tid, preview: 'child work', cwd: '/w', source: { subAgent: { thread_spawn: { parent_thread_id: tid, depth: 1, agent_path: '/root/worker', agent_nickname: 'Worker', agent_role: 'explorer' } } } } })
      notify('turn/started', { threadId: child, turn: { id: `child-turn-${threadSeq}` } })
      notify('item/started', { threadId: child, item: { type: 'agentMessage', id: 'child-am1' } })
      notify('item/completed', { threadId: child, item: { type: 'agentMessage', id: 'child-am1', text: 'child says hi' } })
      notify('item/started', { threadId: child, item: { type: 'commandExecution', id: 'child-cx1', command: 'echo child', cwd: '/w' } })
      notify('item/completed', { threadId: child, item: { type: 'commandExecution', id: 'child-cx1', command: 'echo child', aggregatedOutput: 'child', exitCode: 0 } })
      notify('turn/completed', { threadId: child, turn: { id: `child-turn-${threadSeq}`, status: 'completed' } })
      notify('thread/closed', { threadId: child })
    }
    if (text.includes('INTERNAL_NOISE')) {
      // Internal Codex utility threads & root-self activity & notFound collab receiver — NONE of these may become subagents.
      notify('thread/started', { thread: { id: 'thr-compact', ephemeral: true, source: { subAgent: 'compact' }, cwd: '/w' } })
      notify('thread/started', { thread: { id: 'thr-review', source: { subAgent: 'review' }, cwd: '/w' } })
      notify('thread/started', { thread: { id: 'thr-mem', source: { subAgent: 'memory_consolidation' }, cwd: '/w' } })
      notify('thread/started', { thread: { id: 'thr-other', source: { subAgent: { other: 'title_gen' } }, cwd: '/w' } })
      notify('thread/started', { thread: { id: 'thr-orphan', source: 'appServer', cwd: '/w' } })
      notify('item/completed', { threadId: 'thr-orphan', item: { type: 'agentMessage', id: 'am-orphan', text: 'unrelated session' } })
      notify('item/started', { threadId: tid, turnId, item: { type: 'subAgentActivity', id: 'sa-root', kind: 'started', agentThreadId: tid, agentPath: '/root' } })
      notify('item/completed', { threadId: tid, turnId, item: { type: 'subAgentActivity', id: 'sa-root-path', kind: 'started', agentThreadId: 'thr-root-alias', agentPath: '/root' } })
      notify('item/completed', { threadId: tid, turnId, item: { type: 'collabAgentToolCall', id: 'collab-nf', tool: 'wait', status: 'completed', senderThreadId: tid, receiverThreadIds: ['thr-missing'], agentsStates: { 'thr-missing': { status: 'notFound', message: null } } } })
    }
    if (text.includes('NESTED_CHILD')) {
      // Depth-1 child spawned via thread_spawn, then depth-2 grandchild whose frames race before subAgentActivity announces it.
      const c1 = 'nested-c1'
      const c2 = 'nested-c2'
      notify('thread/started', { thread: { id: c1, cwd: '/w', source: { subAgent: { thread_spawn: { parent_thread_id: tid, depth: 1, agent_path: '/root/lead', agent_nickname: 'Lead', agent_role: null } } } } })
      notify('turn/started', { threadId: c1, turn: { id: `c1-turn-${threadSeq}` } })
      // Early out-of-order grandchild delta arrives BEFORE grandchild is announced under c1.
      notify('item/agentMessage/delta', { threadId: c2, itemId: 'c2-am1', delta: 'early-grandchild-text' })
      notify('thread/started', { thread: { id: c2, cwd: '/w', source: { subAgent: { thread_spawn: { parent_thread_id: c1, depth: 2, agent_path: '/root/lead/leaf', agent_nickname: 'Leaf', agent_role: null } } } } })
      notify('turn/completed', { threadId: c2, turn: { id: `c2-turn-${threadSeq}`, status: 'completed' } })
      notify('turn/completed', { threadId: c1, turn: { id: `c1-turn-${threadSeq}`, status: 'completed' } })
    }
    if (text.includes('TOOLTHEN')) {
      notify('item/started', { threadId: tid, item: { type: 'agentMessage', id: 'am0' } })
      notify('item/completed', { threadId: tid, item: { type: 'agentMessage', id: 'am0', text: 'thinking out loud' } })
      notify('item/started', { threadId: tid, item: { type: 'commandExecution', id: 'cx9', command: 'echo hi', cwd: '/w' } })
      notify('item/completed', { threadId: tid, item: { type: 'commandExecution', id: 'cx9', command: 'echo hi', cwd: '/w', aggregatedOutput: 'hi', exitCode: 0 } })
    }
    const side = thread.ephemeral ? `side(${thread.forkedFrom ?? 'snapshot'}):${text.includes('Conversation snapshot') ? 'with-snapshot:' : ''}${text.split('Question: ')[1]?.split('\n')[0] ?? text}` : `echo:${text}`
    notify('item/started', { threadId: tid, item: { type: 'agentMessage', id: 'am1' } })
    notify('item/completed', { threadId: tid, item: { type: 'agentMessage', id: 'am1', text: side } })
    notify('turn/completed', { threadId: tid, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (m.method === 'turn/interrupt') { notify('turn/completed', { threadId: m.params?.threadId, turn: { id: m.params?.turnId, status: 'interrupted' } }); respond({}); return }
  if (m.method === 'turn/steer') { respond({}); return }
  refuse(-32601, `unknown method: ${m.method}`)
})
rl.on('close', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
