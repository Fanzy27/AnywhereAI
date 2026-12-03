import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Query as ClaudeSdkQuery, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { classifyClaudeTaskFrame } from '../src/adapters/claude-sdk.ts'
import { CodexSharedServerPool } from '../src/adapters/codex-pool.ts'
import { createCodexAdapter } from '../src/adapters/codex.ts'

test('ClaudeSdkSession: canUseTool enforces AskUserQuestion even in full mode, handles subagents, usage, steer, and live setModel', async () => {
  const receivedModels: Array<string | undefined> = []
  const receivedPrompts: unknown[] = []
  let capturedCanUseTool: ((toolName: string, input: Record<string, unknown>, ctx: any) => Promise<any>) | undefined
  let pushEvent!: (msg: Record<string, unknown>) => void
  let endStream!: () => void

  const fakeQueryImpl = (({ prompt, options }: any): ClaudeSdkQuery => {
    capturedCanUseTool = options.canUseTool
    // Drain user prompts asynchronously
    void (async () => {
      for await (const m of prompt) receivedPrompts.push(m)
    })()

    const queue: Record<string, unknown>[] = []
    let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
    let closed = false
    pushEvent = (msg) => {
      if (closed) return
      if (waiter) { const w = waiter; waiter = undefined; w({ value: msg as unknown as SDKMessage, done: false }) }
      else queue.push(msg)
    }
    endStream = () => {
      closed = true
      if (waiter) { const w = waiter; waiter = undefined; w({ value: undefined as unknown as SDKMessage, done: true }) }
    }

    const gen = {
      async next(): Promise<IteratorResult<SDKMessage>> {
        if (queue.length > 0) return { value: queue.shift() as unknown as SDKMessage, done: false }
        if (closed) return { value: undefined as unknown as SDKMessage, done: true }
        return new Promise((resolve) => { waiter = resolve })
      },
      async return() { endStream(); return { value: undefined, done: true } },
      async throw(e: unknown) { endStream(); throw e },
      [Symbol.asyncIterator]() { return this },
      interrupt: async () => undefined,
      setModel: async (m?: string) => { receivedModels.push(m) },
      setPermissionMode: async () => undefined,
      supportedModels: async () => [{ value: 'claude-opus-4-6', displayName: 'Opus 4.6', supportedEffortLevels: ['low', 'medium', 'high', 'max'] }],
      getContextUsage: async () => ({ totalTokens: 12000, maxTokens: 200000, percentage: 6 }),
      close: () => endStream(),
    }
    return gen as unknown as ClaudeSdkQuery
  }) as any

  const adapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fakeQueryImpl })
  assert.equal(adapter.capabilities().transport, 'sdk')
  assert.equal(adapter.capabilities().subagents, true)
  assert.equal(adapter.capabilities().contextUsage, true)

  const session = await adapter.open({ sessionId: 'ses_sdk_1', cwd: tmpdir(), mode: 'full' })
  const events: SessionEventDraft[] = []
  session.onEvent((e) => events.push(e))

  pushEvent({ type: 'system', subtype: 'init', session_id: 'eng_sdk_1', model: 'claude-opus-4-6' })
  assert.equal(await session.whenEngineRef(), 'eng_sdk_1')

  // Live catalog queries active SDK session
  const cat = await adapter.catalog!()
  assert.equal(cat.source, 'runtime')
  assert.equal(cat.models[0]?.id, 'claude-opus-4-6')

  // Live hot-switch model without restarting
  await adapter.configure!({ sessionId: 'ses_sdk_1', model: 'claude-sonnet-4-6' })
  assert.deepEqual(receivedModels, ['claude-sonnet-4-6'])

  await session.prompt('11111111-1111-4111-8111-111111111111', 'hello sdk', { kind: 'user' })
  assert.equal(session.state(), 'running')

  // Steer while running carries origin
  const steered = await session.steer!('22222222-2222-4222-8222-222222222222', 'focus on tests', { kind: 'automation', source: 'chief' })
  assert.equal(steered, true)
  assert.ok(events.some((e) => e.kind === 'user_message' && (e as any).origin?.source === 'chief'))

  // Even in mode='full', Read is auto-allowed, but AskUserQuestion MUST prompt the user!
  assert.ok(capturedCanUseTool)
  const autoRead = await capturedCanUseTool!('Read', { file_path: '/tmp/a' }, { signal: new AbortController().signal, toolUseID: 'tu_read' })
  assert.equal(autoRead.behavior, 'allow')

  const askPromise = capturedCanUseTool!('AskUserQuestion', {
    questions: [{ question: 'Pick a target?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
  }, { signal: new AbortController().signal, toolUseID: 'tu_ask' })

  const askReq = events.find((e) => e.kind === 'app_request' && (e as any).requestKind === 'question') as any
  assert.ok(askReq, 'AskUserQuestion must emit app_request even in full mode')
  assert.equal(session.pendingRequests(), 1)
  const answered = await session.answer(askReq.requestId, { answers: { q0: 'o0' } })
  assert.equal(answered, true)
  const askRes = await askPromise
  assert.equal(askRes.behavior, 'allow')
  assert.deepEqual(askRes.updatedInput.answers, { 'Pick a target?': 'Alpha' })

  // Sub-agent lifecycle (`local_agent`) vs background shell (`local_bash`) vs ambient housekeeping
  assert.deepEqual(classifyClaudeTaskFrame({ subtype: 'task_started', task_type: 'local_agent' }), { taskType: 'agent', nativeType: 'local_agent', isSubagent: true, suppressed: false })
  assert.deepEqual(classifyClaudeTaskFrame({ subtype: 'task_started', task_type: 'local_bash' }), { taskType: 'shell', nativeType: 'local_bash', isSubagent: false, suppressed: false })
  assert.deepEqual(classifyClaudeTaskFrame({ subtype: 'task_started', task_type: 'local_agent', ambient: true }), { taskType: 'agent', nativeType: 'local_agent', isSubagent: false, suppressed: true })
  assert.deepEqual(classifyClaudeTaskFrame({ subtype: 'task_started', task_type: 'local_agent', is_backgrounded: false, spawn_depth: 1, description: '/review' }), { taskType: 'agent', nativeType: 'local_agent', isSubagent: true, suppressed: false })

  // Genuine subagent (`local_agent` -> normalized taskType: 'agent', session_linked, childSessionId, listSubagents)
  pushEvent({ type: 'system', subtype: 'task_started', task_id: 'tsk_1', task_type: 'local_agent', tool_use_id: 'tu_agent', description: 'Explore repo' })
  // Background shell (`local_bash` -> normalized taskType: 'shell', NO session_linked, NO childSessionId, NOT in listSubagents)
  pushEvent({ type: 'system', subtype: 'task_started', task_id: 'tsk_bash', task_type: 'local_bash', tool_use_id: 'tu_bash', description: 'npm test', background: true })
  // Ambient housekeeping task -> suppressed completely
  pushEvent({ type: 'system', subtype: 'task_started', task_id: 'tsk_amb', task_type: 'local_agent', ambient: true, description: 'memory' })
  pushEvent({ type: 'system', subtype: 'task_progress', task_id: 'tsk_1', description: 'Reading files', last_tool_name: 'Read' })
  pushEvent({ type: 'system', subtype: 'task_progress', task_id: 'tsk_amb', description: 'ignored' })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(session.activeTasks(), 2)
  const midCatalog = await session.listSubagents!()
  assert.equal(midCatalog.supported, true)
  assert.deepEqual(midCatalog.subagents.map((x) => [x.id, x.name, x.activity]), [['tu_agent', 'Explore repo', 'running']])

  pushEvent({ type: 'system', subtype: 'task_notification', task_id: 'tsk_1', status: 'completed', summary: 'found 3 files' })
  pushEvent({ type: 'system', subtype: 'task_notification', task_id: 'tsk_bash', status: 'completed', summary: 'passed' })
  pushEvent({ type: 'system', subtype: 'task_notification', task_id: 'tsk_amb', status: 'completed' })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(session.activeTasks(), 0)
  const doneCatalog = await session.listSubagents!()
  assert.deepEqual(doneCatalog.subagents.map((x) => [x.id, x.activity]), [['tu_agent', 'inactive']])

  // Verify every emitted event satisfies the strict protocol schema (no raw 'local_agent' / 'Read' leaking into enum fields!)
  for (const e of events) assert.equal(SessionEventDraftSchema.safeParse(e).success, true, `invalid schema: ${JSON.stringify(e)}`)
  assert.equal(events.filter((e) => e.kind === 'session_linked').length, 1, 'only genuine subagent emits session_linked, never local_bash or ambient')
  const bashStart = events.find((e) => e.kind === 'task_started' && e.taskId === 'tsk_bash') as Extract<SessionEventDraft, { kind: 'task_started' }> | undefined
  assert.equal(bashStart?.taskType, 'shell')
  assert.equal(bashStart?.nativeType, 'local_bash')
  assert.equal(bashStart?.childSessionId, undefined)
  assert.equal(events.some((e) => (e.kind === 'task_started' || e.kind === 'task_updated' || e.kind === 'task_ended') && e.taskId === 'tsk_amb'), false)

  pushEvent({
    type: 'result',
    subtype: 'success',
    is_error: false,
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500 },
    modelUsage: { 'claude-opus-4-6': { contextWindow: 200000 } },
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(session.state(), 'idle')
  assert.ok(events.some((e) => e.kind === 'usage' && (e as any).usage?.context?.contextWindow === 200000))
  assert.ok(events.some((e) => e.kind === 'turn_ended' && (e as any).outcome?.kind === 'completed'))

  await adapter.dispose()
})

test('CodexSharedServerPool shares one app-server across sessions and reaps after idleStopMs', async () => {
  const fakeCodex = fileURLToPath(new URL('./fake/fake-codex.mjs', import.meta.url))
  const pool = new CodexSharedServerPool({ idleStopMs: 80 })
  const adapter = createCodexAdapter({ command: process.execPath, args: [fakeCodex] }, { pool })

  const s1 = await adapter.open({ sessionId: 'ses_pool_1', cwd: tmpdir() })
  const s2 = await adapter.open({ sessionId: 'ses_pool_2', cwd: tmpdir() })
  assert.equal(pool.activeServerCount, 1, 'both sessions must share a single codex app-server')

  await s1.close()
  assert.equal(pool.activeServerCount, 1, 'server stays alive while s2 holds a lease')

  await s2.close()
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(pool.activeServerCount, 0, 'idle server must be reaped once all leases close')

  await adapter.dispose()
})

test('ClaudeSdkSession: clamps oversized Bash approval detail, enables allowDangerouslySkipPermissions, and honors modeId with planMode:false', async () => {
  let capturedOptions: Record<string, unknown> | undefined
  let capturedCanUseTool: ((toolName: string, input: Record<string, unknown>, ctx: any) => Promise<any>) | undefined
  const permCalls: string[] = []
  let endStream!: () => void

  const fakeQueryImpl = (({ prompt, options }: any): ClaudeSdkQuery => {
    capturedOptions = options
    capturedCanUseTool = options.canUseTool
    void (async () => { for await (const _m of prompt) { /* drain */ } })()
    let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
    let closed = false
    endStream = () => {
      closed = true
      if (waiter) { const w = waiter; waiter = undefined; w({ value: undefined as unknown as SDKMessage, done: true }) }
    }
    return {
      async next() {
        if (closed) return { value: undefined as unknown as SDKMessage, done: true }
        return new Promise((resolve) => { waiter = resolve })
      },
      async return() { endStream(); return { value: undefined, done: true } },
      async throw(e: unknown) { endStream(); throw e },
      [Symbol.asyncIterator]() { return this },
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setPermissionMode: async (m: string) => { permCalls.push(m) },
      close: () => endStream(),
    } as unknown as ClaudeSdkQuery
  }) as any

  const adapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fakeQueryImpl })
  try {
    const session = await adapter.open({ sessionId: 'ses_long_bash', cwd: tmpdir(), mode: 'write' })
    const events: SessionEventDraft[] = []
    session.onEvent((e) => events.push(e))

    // Even in mode='write' (acceptEdits), allowDangerouslySkipPermissions must be enabled so live switching works
    assert.equal(capturedOptions?.['permissionMode'], 'acceptEdits')
    assert.equal(capturedOptions?.['allowDangerouslySkipPermissions'], true)

    // Long Bash command (> 2,000 chars) must produce a schema-valid app_request AND still deliver full command on allow
    const longCmd = `node - <<'EOF'\n${'console.log("x");\n'.repeat(200)}EOF`
    assert.ok(longCmd.length > 2_000)
    const pendingPromise = capturedCanUseTool!('Bash', { command: longCmd }, { signal: new AbortController().signal, toolUseID: 'tu_long' })
    const req = events.find((e) => e.kind === 'app_request' && (e as any).callId === 'tu_long') as Extract<SessionEventDraft, { kind: 'app_request' }> | undefined
    assert.ok(req, 'app_request emitted for long Bash command')
    assert.equal(SessionEventDraftSchema.safeParse(req).success, true, 'oversized Bash command must not fail ShortText schema')
    assert.ok((req.detail?.length ?? 0) <= 2_000)
    assert.ok((req.action?.length ?? 0) <= 2_000)

    await session.answer(req.requestId, { decision: 'allow_once' })
    const res = await pendingPromise
    assert.equal(res.behavior, 'allow')
    assert.equal(res.updatedInput.command, longCmd, 'full un-truncated command returned to SDK')

    // Frontend always sends { modeId, planMode: modeId === 'plan' } -> modeId must take precedence over planMode:false
    const cfg = (await adapter.configure!({ sessionId: 'ses_long_bash', modeId: 'bypassPermissions', planMode: false })) as { hotSwitched?: boolean; modeId?: string; planMode?: boolean }
    assert.equal(cfg.hotSwitched, true)
    assert.equal(cfg.modeId, 'bypassPermissions')
    assert.equal(cfg.planMode, false)
    assert.equal(permCalls.at(-1), 'bypassPermissions')
    const modeEv = [...events].reverse().find((e) => e.kind === 'mode_changed') as Extract<SessionEventDraft, { kind: 'mode_changed' }> | undefined
    assert.equal(modeEv?.modeId, 'bypassPermissions')
    assert.equal(modeEv?.permissionMode, 'full')

    // After switching to bypassPermissions, Bash is now auto-approved without emitting app_request
    const countBefore = events.filter((e) => e.kind === 'app_request').length
    const autoRes = await capturedCanUseTool!('Bash', { command: 'echo auto-ok' }, { signal: new AbortController().signal, toolUseID: 'tu_auto' })
    assert.equal(autoRes.behavior, 'allow')
    assert.equal(events.filter((e) => e.kind === 'app_request').length, countBefore)

    // Opening directly with mode='write', modeId='bypassPermissions' syncs internal tier to 'full'
    const session2 = await adapter.open({ sessionId: 'ses_start_bypass', cwd: tmpdir(), mode: 'write', modeId: 'bypassPermissions' })
    const autoRes2 = await capturedCanUseTool!('Bash', { command: 'echo start-bypass' }, { signal: new AbortController().signal, toolUseID: 'tu_start_bypass' })
    assert.equal(autoRes2.behavior, 'allow')
    await session2.close()
  } finally {
    await adapter.dispose()
  }
})

test('ClaudeSdkSession.fork clones completed turn immediately while a later turn is actively running', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-sdk-fork-'))
  const projDir = join(root, 'projects', '-work')
  mkdirSync(projDir, { recursive: true })
  const srcId = '55555555-5555-4555-8555-555555555555'
  writeFileSync(
    join(projDir, `${srcId}.jsonl`),
    [
      JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-01T12:00:00.000Z', sessionId: srcId, message: { role: 'user', content: 'first prompt' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-01T12:00:02.000Z', sessionId: srcId, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'first reply' }] } }),
      JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-12-01T12:00:10.000Z', sessionId: srcId, message: { role: 'user', content: 'in-flight second prompt' } }),
    ].join('\n') + '\n',
  )

  const fakeQueryImpl = (({ prompt }: any): ClaudeSdkQuery => {
    void (async () => { for await (const _m of prompt) { /* hold open */ } })()
    let closed = false
    let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
    const endStream = () => {
      closed = true
      if (waiter) { const w = waiter; waiter = undefined; w({ value: undefined as unknown as SDKMessage, done: true }) }
    }
    return {
      async next(): Promise<IteratorResult<SDKMessage>> {
        if (closed) return { value: undefined as unknown as SDKMessage, done: true }
        return new Promise((resolve) => { waiter = resolve })
      },
      async return() { endStream(); return { value: undefined, done: true } },
      async throw(e: unknown) { endStream(); throw e },
      [Symbol.asyncIterator]() { return this },
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setPermissionMode: async () => undefined,
      close: () => endStream(),
    } as unknown as ClaudeSdkQuery
  }) as any

  const adapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fakeQueryImpl, claudeRoot: root })
  try {
    const session = await adapter.open({ sessionId: 'ses_sdk_fork_running', cwd: tmpdir(), engineRef: srcId, mode: 'full' })
    // Start a long-running second turn that never finishes during this test
    await session.prompt('11111111-1111-4111-8111-111111111112', 'in-flight second prompt', { kind: 'user' })
    assert.equal(session.state(), 'running')

    const t0 = Date.now()
    const { forkRef } = await session.fork!('last_turn_end')
    assert.ok(Date.now() - t0 < 2_000, 'mid-turn fork must complete immediately from the last completed turn')
    assert.match(forkRef, /^[0-9a-f-]{36}$/)
    const rows = readFileSync(join(projDir, `${forkRef}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>)
    assert.equal(rows.length, 2, 'only completed turn 1 is cloned; in-flight turn 2 is excluded')
    assert.equal(rows[0]!.sessionId, forkRef)
    assert.equal(rows[1]!.parentUuid, rows[0]!.uuid)
    assert.equal(session.state(), 'running', 'target session remains undisturbed')
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
