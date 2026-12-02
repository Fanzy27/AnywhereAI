/**
 * Comprehensive cross-agent background monitoring & two-layer turn lifecycle integration tests:
 *  - ClaudeSdkSession (fake SDK queryImpl)
 *  - ClaudeSession (scripted fake Claude CLI binary)
 *  - CodexSession (scripted fake Codex app-server binary)
 *  - AcpSession (scripted fake ACP agent binary — rawInput on tool_call_update + native tasks)
 *  - OarSession (scripted @botiverse/oar/testing runtime)
 *  - DeviceNode RPC (node.session.stop_task, node.session.stop, node.sessions.status, mid-monitoring send, leases)
 *  - Claude external discovery + importClaudeTranscript (isolated temp JSONL fixtures)
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Query as ClaudeSdkQuery, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { scriptedRuntime } from '@botiverse/oar/testing'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { createCodexAdapter } from '../src/adapters/codex.ts'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import { createOarAdapter } from '../src/adapters/oar.ts'
import { scanClaudeSessions } from '../src/discovery/claude.ts'
import { importClaudeTranscript } from '../src/discovery/transcript-import.ts'
import { DeviceNode } from '../src/node.ts'
import type { AdapterSession, AgentAdapter } from '../src/adapters/index.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const makeTmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function writeScript(dir: string, name: string, source: string): string {
  const p = join(dir, name)
  writeFileSync(p, source, 'utf8')
  chmodSync(p, 0o755)
  return p
}

describe('Cross-agent background monitoring integration suite', () => {
  it('ClaudeSdkSession: streaming tool_call_input, task_started dedupe, non-terminal task_notification, fg isolation, and stopTask', async () => {
    const stoppedSdkIds: string[] = []
    let pushEvent!: (msg: Record<string, unknown>) => void
    let endStream!: () => void

    const fakeQueryImpl = (({ prompt }: any): ClaudeSdkQuery => {
      void (async () => { for await (const _m of prompt) { /* drain */ } })()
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
        stopTask: async (taskId: string) => { stoppedSdkIds.push(taskId) },
        close: () => endStream(),
      }
      return gen as unknown as ClaudeSdkQuery
    }) as any

    const dir = makeTmp('aa-bg-sdk-')
    const adapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fakeQueryImpl })
    try {
      const session = await adapter.open({ sessionId: 'ses_sdk_bg', cwd: dir, mode: 'full' })
      const events: SessionEventDraft[] = []
      session.onEvent((e) => events.push(e))

      pushEvent({ type: 'system', subtype: 'init', session_id: 'eng_sdk_bg', model: 'claude-opus-4-6' })
      await session.prompt(U(1), 'Watch deploy logs')

      // 1) Streamed Monitor tool call via content_block_start + input_json_delta
      pushEvent({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tu_mon_1', name: 'Monitor', input: {} },
        },
      })
      pushEvent({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: 'tail -f deploy.log', description: 'Watch deploy', persistent: false }) },
        },
      })
      pushEvent({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })

      // 2) Tool result containing task_id text MUST NOT fabricate a phantom task before authoritative system:task_started
      pushEvent({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_mon_1', content: 'Monitor started with task_id: mon_phantom_stdout' }],
        },
      })
      await waitFor(() => events.some((e) => e.kind === 'tool_call_ended' && e.callId === 'tu_mon_1'))
      assert.equal(events.some((e) => e.kind === 'task_started' && e.taskId === 'mon_phantom_stdout'), false)

      // 3) Real SDK system:task_started arrives with authoritative `mon_sdk_real` for the SAME tool_use_id!
      pushEvent({
        type: 'system',
        subtype: 'task_started',
        task_id: 'mon_sdk_real',
        tool_use_id: 'tu_mon_1',
        task_type: 'monitor',
      })
      await waitFor(() => events.some((e) => e.kind === 'task_started' && e.taskId === 'mon_sdk_real'))

      // Verify NO phantom fallback id was ever created, and display description fallback survived on authoritative task
      assert.equal(events.some((e) => e.kind === 'task_started' && e.taskId === 'mon_phantom_stdout'), false)
      const realStart = events.find((e) => e.kind === 'task_started' && e.taskId === 'mon_sdk_real') as Extract<SessionEventDraft, { kind: 'task_started' }>
      assert.equal(realStart.background, true)
      assert.equal(realStart.description, 'Watch deploy')
      assert.equal(realStart.stoppable, true)

      // 3b) Plain `<task-notification>` XML text inside a `user` message MUST NOT terminate the authoritative task!
      pushEvent({
        type: 'user',
        message: {
          role: 'user',
          content: '<task-notification><task-id>mon_sdk_real</task-id><status>completed</status><summary>fake xml</summary></task-notification>',
        },
      })
      assert.equal(events.some((e) => e.kind === 'task_ended' && e.taskId === 'mon_sdk_real'), false)

      // 4) Non-terminal system:task_notification MUST emit task_updated (NOT task_ended failed!)
      pushEvent({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'mon_sdk_real',
        status: 'running',
        summary: 'build step 2/5',
      })
      await waitFor(() => events.some((e) => e.kind === 'task_updated' && e.taskId === 'mon_sdk_real'))
      assert.equal(events.some((e) => e.kind === 'task_ended' && e.taskId === 'mon_sdk_real'), false)

      // 5) Foreground task started during turn retires on `result`, while `mon_sdk_real` stays active!
      pushEvent({
        type: 'system',
        subtype: 'task_started',
        task_id: 'fg_read_1',
        task_type: 'tool',
        background: false,
      })
      await waitFor(() => session.activeTasks() === 2)

      pushEvent({ type: 'result', subtype: 'success', is_error: false })
      await waitFor(() => events.some((e) => e.kind === 'turn_ended'))
      assert.equal(session.activeTasks(), 1, 'foreground task must retire on turn result while background monitor remains')

      // 6) Explicit stopTask stops `mon_sdk_real` via SDK query.stopTask
      const stopped = await session.stopTask!('mon_sdk_real')
      assert.equal(stopped, true)
      assert.deepEqual(stoppedSdkIds, ['mon_sdk_real'])
      assert.equal(session.activeTasks(), 0)
      assert.ok(events.some((e) => e.kind === 'task_ended' && e.taskId === 'mon_sdk_real' && e.status === 'stopped'))

      // 7) Validate all emitted events against protocol schema
      for (const e of events) assert.ok(SessionEventDraftSchema.safeParse(e).success, `invalid SDK event: ${e.kind}`)
      await session.close()
    } finally {
      await adapter.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ClaudeSession (CLI): streaming Bash(run_in_background), task_started dedupe, non-terminal task_notification, and control_request stop_task', async () => {
    const dir = makeTmp('aa-bg-cli-')
    const fakeCli = writeScript(dir, 'fake-claude-bg.mjs', `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
out({ type: 'system', subtype: 'init', session_id: 'cli-bg-1', model: 'claude-sonnet-4-6' })

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.type === 'user') {
    out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_bg_sh', name: 'Bash', input: {} } } })
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: 'sleep 30', run_in_background: true, description: 'Long build' }) } } })
    out({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_bg_sh', content: 'Command running in background with ID: sh_fallback' }] } })
    out({ type: 'system', subtype: 'task_started', task_id: 'sh_cli_real', tool_use_id: 'tu_bg_sh', task_type: 'local_bash', background: true })
    out({ type: 'system', subtype: 'task_notification', task_id: 'sh_cli_real', status: 'event', summary: 'compiling...' })
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Started long build in background.' }] } })
    out({ type: 'result', subtype: 'success', is_error: false })
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'stop_task') {
    const tid = msg.request.task_id
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { stopped: true, task_id: tid } } })
  }
})
`)
    const adapter = createClaudeAdapter({ command: process.execPath, args: [fakeCli] })
    try {
      const session = await adapter.open({ sessionId: 'ses_cli_bg', cwd: dir })
      const events: SessionEventDraft[] = []
      session.onEvent((e) => events.push(e))

      await session.prompt(U(2), 'Run long build in background')
      await waitFor(() => events.some((e) => e.kind === 'turn_ended'))

      // Authoritative-only: stdout fallback NEVER fabricated, real id live and stoppable with display description
      assert.equal(events.some((e) => e.kind === 'task_started' && e.taskId === 'sh_fallback'), false)
      const realStart = events.find((e) => e.kind === 'task_started' && e.taskId === 'sh_cli_real') as Extract<SessionEventDraft, { kind: 'task_started' }>
      assert.ok(realStart)
      assert.equal(realStart.background, true)
      assert.equal(realStart.stoppable, true)
      assert.equal(realStart.description, 'Long build')

      // Non-terminal task_notification emitted task_updated (did NOT kill task!)
      assert.ok(events.some((e) => e.kind === 'task_updated' && e.taskId === 'sh_cli_real' && e.description === 'compiling...'))
      assert.equal(session.activeTasks(), 1)

      // stopTask sends control_request stop_task and succeeds!
      const ok = await session.stopTask!('sh_cli_real')
      assert.equal(ok, true)
      assert.equal(session.activeTasks(), 0)
      assert.ok(events.some((e) => e.kind === 'task_ended' && e.taskId === 'sh_cli_real' && e.status === 'stopped'))

      for (const e of events) assert.ok(SessionEventDraftSchema.safeParse(e).success, `invalid CLI event: ${e.kind}`)
      await session.close()
    } finally {
      await adapter.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('CodexSession: isolates foreground activeCalls from background child subagents and stops child thread via stopTask', async () => {
    const dir = makeTmp('aa-bg-codex-')
    const logPath = join(dir, 'codex-calls.jsonl')
    const fakeCodex = writeScript(dir, 'fake-codex-bg.mjs', `
import readline from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = readline.createInterface({ input: process.stdin })
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const logFile = process.env.FAKE_CX_LOG
const log = (m, p) => { if (logFile) appendFileSync(logFile, JSON.stringify({ method: m, params: p }) + '\\n') }

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined) log(msg.method, msg.params)
  if (msg.method === 'initialize') {
    out({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex/1.0' } })
  } else if (msg.method === 'thread/start') {
    out({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'root-th-1' } } })
  } else if (msg.method === 'turn/start') {
    out({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-root-1' } } })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'root-th-1', turn: { id: 'turn-root-1' } } })
    // Start a foreground command that never sends item/completed before turn ends (simulates aborted tool)
    out({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 'root-th-1', turnId: 'turn-root-1', item: { id: 'fg-cmd-1', type: 'commandExecution', command: 'echo hi' } } })
    // Spawn a background subagent child thread
    out({
      jsonrpc: '2.0',
      method: 'thread/started',
      params: {
        thread: {
          id: 'child-bg-1',
          agentNickname: 'Researcher',
          agentRole: 'explorer',
          source: { subAgent: { thread_spawn: { parent_thread_id: 'root-th-1', depth: 1 } } },
        },
      },
    })
    out({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'child-bg-1', turn: { id: 'turn-child-1' } } })
    // Root foreground turn completes while child-bg-1 is still running!
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'root-th-1', turn: { id: 'turn-root-1', status: 'completed' } } })
  } else if (msg.method === 'turn/interrupt') {
    out({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`)
    const adapter = createCodexAdapter({ command: process.execPath, args: [fakeCodex], env: { FAKE_CX_LOG: logPath } })
    try {
      const session = await adapter.open({ sessionId: 'ses_codex_bg', cwd: dir })
      const events: SessionEventDraft[] = []
      session.onEvent((e) => events.push(e))

      await session.prompt(U(3), 'Spawn background researcher')
      await waitFor(() => events.some((e) => e.kind === 'turn_ended' && e.agentPath.length === 0))

      // Foreground command must NOT leak into activeTasks(); only child-bg-1 counts!
      assert.equal(session.activeTasks(), 1)
      const childStart = events.find((e) => e.kind === 'task_started' && e.taskId === 'child-bg-1') as Extract<SessionEventDraft, { kind: 'task_started' }>
      assert.ok(childStart)
      assert.equal(childStart.background, true)
      assert.equal(childStart.taskType, 'agent')
      assert.equal(childStart.stoppable, true)

      // Unknown taskId returns false
      assert.equal(await session.stopTask!('nonexistent-child'), false)

      // Stop real child thread via stopTask
      const stopped = await session.stopTask!('child-bg-1')
      assert.equal(stopped, true)
      assert.equal(session.activeTasks(), 0)
      assert.ok(events.some((e) => e.kind === 'task_ended' && e.taskId === 'child-bg-1' && e.status === 'stopped'))
      // Second stop returns false (already ended)
      assert.equal(await session.stopTask!('child-bg-1'), false)

      for (const e of events) assert.ok(SessionEventDraftSchema.safeParse(e).success, `invalid Codex event: ${e.kind}`)
      await session.close()
    } finally {
      await adapter.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('AcpSession: ignores stdout/tool-arg background heuristics (zero phantom tasks) and tracks authoritative ACP task_* events only', async () => {
    const dir = makeTmp('aa-bg-acp-')
    const fakeAcp = writeScript(dir, 'fake-acp-bg.mjs', `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    out({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (msg.method === 'session/new') {
    out({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-bg-1' } })
  } else if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text ?? ''
    if (text === 'tool-bg-flow') {
      // Command outputs mentioning taskId / Monitor started / Tool is running as a background task MUST NEVER fabricate phantom tasks!
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc_sh', title: 'run_command' } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_sh', rawInput: { CommandLine: 'grep taskId src/', WaitMsBeforeAsync: 5000 } } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_sh', status: 'done', rawOutput: 'taskId: e.taskId\\nMonitor started (id: mon_1)\\nTool is running as a background task with task id: fake/task-99' } } })
      // Authoritative ACP monitor task started -> updated running -> updated done
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'task_started', taskId: 'acp_mon_1', taskType: 'tool', nativeType: 'monitor', background: true, description: 'Watch CI' } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'task_updated', taskId: 'acp_mon_1', status: 'running', summary: 'step 1' } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'task_updated', taskId: 'acp_mon_1', status: 'done', summary: 'CI green' } } })
      // Authoritative ACP background task that remains live until authoritative task_ended
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'task_started', taskId: 'acp_live_1', taskType: 'shell', background: true, description: 'Real ACP job' } } })
      out({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    } else if (text === 'non-authoritative-poll-and-stop') {
      // Poll / stop tool calls MUST NOT synthesize task_ended for an authoritative task; only authoritative task_ended does!
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc_poll', title: 'command_status', rawInput: { CommandId: 'acp_live_1' } } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_poll', status: 'completed', rawOutput: 'Status: DONE' } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc_stop', title: 'TaskStop', rawInput: { task_id: 'acp_live_1' } } } })
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_stop', status: 'completed', rawOutput: 'Stopped' } } })
      out({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    } else if (text === 'authoritative-end') {
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'task_ended', taskId: 'acp_live_1', status: 'completed', summary: 'Finished cleanly' } } })
      out({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    } else if (text === 'error-with-open-call') {
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc_fg_err', title: 'Read', rawInput: { path: '/tmp/a' } } } })
      out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'boom' } })
    }
  }
})
`)
    const adapter = createAcpAdapter({ command: process.execPath, args: [fakeAcp] }, { dialectId: 'antigravity' })
    try {
      const session = await adapter.open({ sessionId: 'ses_acp_bg', cwd: dir })
      const events: SessionEventDraft[] = []
      session.onEvent((e) => events.push(e))

      // Turn 1: stdout/rawOutput NEVER fabricates phantom tasks; only authoritative task_started events are emitted
      await session.prompt(U(4), 'tool-bg-flow')
      await waitFor(() => events.filter((e) => e.kind === 'turn_ended').length >= 1)

      const startedIds = events.filter((e) => e.kind === 'task_started').map((e) => (e as any).taskId)
      assert.deepEqual(startedIds, ['acp_mon_1', 'acp_live_1'], 'only authoritative ACP task_started events may be emitted')
      const liveStart = events.find((e) => e.kind === 'task_started' && e.taskId === 'acp_live_1') as Extract<SessionEventDraft, { kind: 'task_started' }>
      assert.equal(liveStart.stoppable, false, 'ACP tasks advertise stoppable:false so UI uses manual end-wait fallback')

      assert.ok(events.some((e) => e.kind === 'task_updated' && e.taskId === 'acp_mon_1' && e.description === 'step 1'))
      assert.ok(events.some((e) => e.kind === 'task_ended' && e.taskId === 'acp_mon_1' && e.status === 'completed' && e.summary === 'CI green'))
      assert.equal(session.activeTasks(), 1, 'acp_live_1 still active while acp_mon_1 completed')

      // Turn 2: poll/stop tool outputs MUST NOT prematurely end authoritative acp_live_1
      await session.prompt(U(5), 'non-authoritative-poll-and-stop')
      await waitFor(() => events.filter((e) => e.kind === 'turn_ended').length >= 2)
      assert.equal(events.some((e) => e.kind === 'task_ended' && e.taskId === 'acp_live_1'), false)
      assert.equal(session.activeTasks(), 1)

      // Turn 3: authoritative ACP task_ended settles acp_live_1
      await session.prompt(U(6), 'authoritative-end')
      await waitFor(() => events.filter((e) => e.kind === 'turn_ended').length >= 3)
      assert.ok(events.some((e) => e.kind === 'task_ended' && e.taskId === 'acp_live_1' && e.status === 'completed'))
      assert.equal(session.activeTasks(), 0)

      // Turn 4: RPC error with open foreground tool does NOT leak activeTasks()
      await session.prompt(U(7), 'error-with-open-call')
      await waitFor(() => events.filter((e) => e.kind === 'turn_ended').length >= 4)
      assert.equal(session.activeTasks(), 0)

      for (const e of events) assert.ok(SessionEventDraftSchema.safeParse(e).success, `invalid ACP event: ${e.kind}`)
      await session.close()
    } finally {
      await adapter.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('OarSession: never fabricates phantom background tasks from Bash(run_in_background) tool output', async () => {
    const runtime = scriptedRuntime({
      turn: async (t) => {
        await t.tool('Bash', JSON.stringify({ command: 'npm run watch', run_in_background: true, description: 'Watch build' }), () => 'Started background task id: oar_phantom_1')
        t.say('Done.')
      },
    })
    const adapter = createOarAdapter({ runtime })
    const session = await adapter.open({ sessionId: 'ses_oar_bg', cwd: process.cwd() })
    const events: SessionEventDraft[] = []
    session.onEvent((e) => events.push(e))

    await session.prompt(U(8), 'start watch')
    await waitFor(() => events.filter((e) => e.kind === 'turn_ended').length >= 1)
    assert.equal(events.some((e) => e.kind === 'task_started'), false, 'tool output must never fabricate OAR background tasks')
    assert.equal(session.activeTasks(), 0)

    for (const e of events) assert.ok(SessionEventDraftSchema.safeParse(e).success, `invalid OAR event: ${e.kind}`)
    await session.close()
    assert.equal(session.activeTasks(), 0)
  })

  it('DeviceNode RPC: monitoring status/hello/leases, mid-monitoring send (now vs after_turn), stop_task settle, and stopBackgroundTasks for persistent monitors', async () => {
    const prompts: string[] = []
    const stoppedTasks: string[] = []
    let adapterState: 'idle' | 'running' | 'closed' = 'idle'
    let emit!: (d: SessionEventDraft) => void
    let seq = 0
    let sid = 'S_NODE_BG'
    const liveAdapterTasks = new Set<string>()

    const stubSession: AdapterSession = {
      sessionId: sid,
      engineRef: () => 'eng-node-bg',
      whenEngineRef: () => Promise.resolve('eng-node-bg'),
      state: () => adapterState,
      canSteer: () => false,
      activeTasks: () => liveAdapterTasks.size,
      pendingRequests: () => 0,
      onEvent: (fn) => { emit = fn; return () => {} },
      prompt: async (_id, text) => {
        prompts.push(text)
        adapterState = 'running'
        emit({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'stub', seq: ++seq, index: 0 } })
        emit({ sessionId: sid, agentPath: [], kind: 'turn_started', trigger: 'user', receivedAt: Date.now(), source: { streamId: 'stub', seq: ++seq, index: 0 } })
      },
      cancel: async () => { adapterState = 'idle' },
      stopTask: async (taskId: string) => {
        stoppedTasks.push(taskId)
        return liveAdapterTasks.delete(taskId)
      },
      answer: async () => false,
      close: async () => { adapterState = 'closed' },
    }
    const stubAdapter: AgentAdapter = {
      kind: 'stub',
      detect: async () => ({ found: true, signedIn: 'yes' }),
      listModels: async () => [{ id: 'm1', name: 'M1' }],
      capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
      open: async (o) => { sid = o.sessionId; adapterState = 'idle'; return stubSession },
      dispose: async () => {},
    }

    const root = makeTmp('aa-node-bg-rpc-')
    const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
    const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
    const wsDir = join(root, 'ws'); mkdirSync(wsDir, { recursive: true })
    const hub = await FakeHub.start()
    const store = fileTokenStore(join(stateDir, 'token.json'))
    const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: wsDir } })
    const node = new DeviceNode({
      hubUrl: hub.url, stateDir, locations, homeDir, store,
      device: { name: 'BG Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
      agents: [{ id: 'agent-bg', adapter: stubAdapter }],
      backoff: { baseMs: 20, capMs: 100 },
    })
    hub.pairCodes.add('pair-bg-1')
    try {
      await node.link.pair('pair-bg-1')
      await node.start()
      await waitFor(() => hub.hellos.length === 1, 6000, 'hello')

      // Open session with write lease
      await hub.call('node.session.open', { sessionId: sid, agentId: 'agent-bg', mode: 'new', cwd: wsDir, writes: true })
      const hubEvents = () => (hub.events.get(sid) ?? []).map((x) => x.draft)

      // 1) Start Turn 1, launch finite monitor, complete foreground step -> Gate holds turn in monitoring!
      const r1 = await hub.call('node.session.send', { sessionId: sid, inputId: U(10), text: 'Monitor CI', when: 'now' }) as any
      assert.equal(r1.landed, 'prompt')

      liveAdapterTasks.add('mon_1')
      emit({
        sessionId: sid, agentPath: [], kind: 'task_started',
        taskId: 'mon_1', taskType: 'tool', nativeType: 'monitor', background: true, stoppable: true,
        description: 'Watch CI', receivedAt: Date.now(), source: { streamId: 'stub', seq: ++seq, index: 0 },
      })
      adapterState = 'idle'
      emit({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'stub', seq: ++seq, index: 0 } })

      await waitFor(() => hubEvents().some((e) => e.kind === 'turn_yielded' && e.mode === 'monitoring'))

      // node.sessions.status reports running + workingMode='monitoring' + activeTasks=1
      const st1 = await hub.call('node.sessions.status', { sessions: [{ sessionId: sid, agentId: 'agent-bg' }] }) as any
      assert.equal(st1.statuses[0].state, 'running')
      assert.equal(st1.statuses[0].workingMode, 'monitoring')
      assert.equal(st1.statuses[0].activeTasks, 1)

      // releaseStaleLeases MUST NOT drop lease while held in monitoring!
      assert.equal(node.releaseStaleLeases(), 0)

      // 2) Mid-monitoring send with when='after_turn' queues behind the held turn!
      const rQueued = await hub.call('node.session.send', { sessionId: sid, inputId: U(11), text: 'After monitor finishes', when: 'after_turn' }) as any
      assert.equal(rQueued.landed, 'queue')
      await hub.call('node.session.withdraw', { sessionId: sid, inputId: U(11) })

      // 3) Mid-monitoring send with when='now' immediately delivers turn 2, closes held turn 1 cleanly, and keeps mon_1 alive!
      const rNow = await hub.call('node.session.send', { sessionId: sid, inputId: U(12), text: 'Quick side question', when: 'now' }) as any
      assert.equal(rNow.landed, 'prompt')
      assert.deepEqual(prompts, ['Monitor CI', 'Quick side question'])
      await waitFor(() => hubEvents().some((e) => e.kind === 'turn_ended' && (e.outcome as any)?.kind === 'completed'))
      // Ensure NO spurious state_changed(idle) was emitted between turn 1 close and turn 2 start
      const idleStatesDuringTurn2 = hubEvents().filter((e) => e.kind === 'state_changed' && (e as any).state === 'idle')
      assert.equal(idleStatesDuringTurn2.length, 0)

      // Turn 2 finishes foreground -> still held in monitoring because mon_1 is still alive!
      adapterState = 'idle'
      emit({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'stub', seq: ++seq, index: 0 } })
      await waitFor(() => hubEvents().filter((e) => e.kind === 'turn_yielded').length >= 2)

      // 4) node.session.stop_task stops the LAST finite monitor while held -> emits task_ended(stopped) & settles turn cleanly!
      const stopTaskRes = await hub.call('node.session.stop_task', { sessionId: sid, taskId: 'mon_1' }) as any
      assert.equal(stopTaskRes.stopped, true)
      assert.equal(stopTaskRes.supported, true)
      assert.deepEqual(stoppedTasks, ['mon_1'])
      await waitFor(() => hubEvents().some((e) => e.kind === 'task_ended' && e.taskId === 'mon_1' && e.status === 'stopped'))
      // Settle timer (5s default) closes the held turn to idle
      await waitFor(() => hubEvents().filter((e) => e.kind === 'turn_ended').length >= 2, 8000, 'held turn settles after last task stopped')

      // 5) Persistent monitor survives turn_ended -> status reports state='idle', workingMode='monitoring', activeTasks=1
      await hub.call('node.session.send', { sessionId: sid, inputId: U(13), text: 'Start persistent watcher', when: 'now' })
      liveAdapterTasks.add('pm_1')
      emit({
        sessionId: sid, agentPath: [], kind: 'task_started',
        taskId: 'pm_1', taskType: 'tool', nativeType: 'monitor', background: true, persistent: true, stoppable: true,
        description: 'Persistent errors watcher', receivedAt: Date.now(), source: { streamId: 'stub', seq: ++seq, index: 0 },
      })
      adapterState = 'idle'
      emit({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'stub', seq: ++seq, index: 0 } })
      await waitFor(() => hubEvents().filter((e) => e.kind === 'turn_ended').length >= 3)

      const stPersist = await hub.call('node.sessions.status', { sessions: [{ sessionId: sid, agentId: 'agent-bg' }] }) as any
      assert.equal(stPersist.statuses[0].state, 'idle')
      assert.equal(stPersist.statuses[0].workingMode, 'monitoring')
      assert.equal(stPersist.statuses[0].activeTasks, 1)

      // 6) node.session.stop with stopBackgroundTasks: true stops persistent monitors even while idle!
      const stopAllRes = await hub.call('node.session.stop', { sessionId: sid, dropQueue: false, stopBackgroundTasks: true }) as any
      assert.equal(stopAllRes.stopped, true)
      assert.ok(stoppedTasks.includes('pm_1'))
      await waitFor(() => hubEvents().some((e) => e.kind === 'task_ended' && e.taskId === 'pm_1' && e.status === 'stopped'))

      let stAfterStop: any
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        stAfterStop = await hub.call('node.sessions.status', { sessions: [{ sessionId: sid, agentId: 'agent-bg' }] })
        if (stAfterStop.statuses[0].state === 'idle') break
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(stAfterStop.statuses[0].state, 'idle')
      assert.equal(stAfterStop.statuses[0].workingMode, undefined)
      assert.equal(stAfterStop.statuses[0].activeTasks, undefined)

      // 7) Stuck declared task whose runtime never sends task_ended and ignores stopTask -> manual `node.session.stop`
      //    settles as `aborted` (NOT `completed`) and leaves ZERO ghost `activeTasks` in `node.sessions.status`!
      await hub.call('node.session.send', { sessionId: sid, inputId: U(14), text: 'Start stuck job', when: 'now' })
      liveAdapterTasks.add('stuck_ghost_1')
      emit({
        sessionId: sid, agentPath: [], kind: 'task_started',
        taskId: 'stuck_ghost_1', taskType: 'shell', background: true, stoppable: false,
        description: 'Unresponsive job', receivedAt: Date.now(), source: { streamId: 'stub', seq: ++seq, index: 0 },
      })
      adapterState = 'idle'
      emit({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'stub', seq: ++seq, index: 0 } })
      await waitFor(() => hubEvents().filter((e) => e.kind === 'turn_yielded').length >= 3)

      // Re-add inside stopTask to simulate an adapter whose internal task set cannot clear a ghost task
      const origStopTask = stubSession.stopTask
      stubSession.stopTask = undefined
      try {
        const manualRes = await hub.call('node.session.stop', { sessionId: sid, dropQueue: false }) as any
        assert.equal(manualRes.stopped, true)
        await waitFor(() => hubEvents().some((e) => e.kind === 'task_ended' && e.taskId === 'stuck_ghost_1' && e.status === 'stopped'))
        await waitFor(() => hubEvents().filter((e) => e.kind === 'turn_ended').length >= 4)
        const lastTurnEnd = hubEvents().filter((e) => e.kind === 'turn_ended').at(-1) as any
        assert.equal(lastTurnEnd?.outcome?.kind, 'aborted', 'manual end must record aborted, never completed')
        // Even though stubSession.activeTasks() is still 1, node.sessions.status reports idle with zero activeTasks!
        assert.equal(stubSession.activeTasks(), 1)
        const stAfterManual = await hub.call('node.sessions.status', { sessions: [{ sessionId: sid, agentId: 'agent-bg' }] }) as any
        assert.equal(stAfterManual.statuses[0].state, 'idle')
        assert.equal(stAfterManual.statuses[0].workingMode, undefined)
        assert.equal(stAfterManual.statuses[0].activeTasks, undefined)
      } finally {
        stubSession.stopTask = origStopTask
        liveAdapterTasks.delete('stuck_ghost_1')
      }
    } finally {
      await node.stop()
      await hub.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('Claude discovery + importClaudeTranscript: deduplicates tool_result vs task_started, preserves non-terminal task_notification, and tracks yieldedMonitoring accurately', () => {
    const dir = makeTmp('aa-bg-claude-disc-')
    const projDir = join(dir, 'projects', '-tmp-demo')
    mkdirSync(projDir, { recursive: true })
    const file = join(projDir, 'sess-mon-1.jsonl')
    const t0 = Date.now() - 20_000
    const lines = [
      { type: 'user', timestamp: new Date(t0).toISOString(), cwd: '/tmp/demo', message: { role: 'user', content: 'Monitor prod logs' } },
      {
        type: 'assistant',
        timestamp: new Date(t0 + 1000).toISOString(),
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu_m1', name: 'Monitor', input: { command: 'tail -f prod.log', description: 'Prod log watch' } }],
        },
      },
      {
        type: 'user',
        timestamp: new Date(t0 + 1500).toISOString(),
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_m1', content: 'Started monitor task_id: fb_1' }],
        },
      },
      { type: 'system', subtype: 'task_started', timestamp: new Date(t0 + 1600).toISOString(), task_id: 'real_mon_1', tool_use_id: 'tu_m1', task_type: 'monitor', background: true },
      { type: 'system', subtype: 'task_notification', timestamp: new Date(t0 + 2000).toISOString(), task_id: 'real_mon_1', status: 'running', summary: 'still watching' },
      {
        type: 'assistant',
        timestamp: new Date(t0 + 3000).toISOString(),
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Monitoring production logs now.' }],
        },
      },
    ]
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
    try {
      // Discovery must keep real_mon_1 open despite non-terminal task_notification(status='running')
      const found = scanClaudeSessions({ root: dir })
      assert.equal(found.length, 1)
      assert.equal(found[0]!.externalState, 'running')
      assert.equal(found[0]!.workingMode, 'monitoring')

      // Transcript import must ignore tool_result stdout id `fb_1`, track authoritative `real_mon_1`, emit task_updated (not task_ended) for status='running', and report workingMode='monitoring'
      const imported = importClaudeTranscript(file, { sessionId: 'dev:claude:sess-mon-1', engineRef: 'sess-mon-1', now: t0 + 10_000 })
      assert.equal(imported.inProgress, true)
      assert.equal(imported.workingMode, 'monitoring')
      assert.equal(imported.events.some((e) => e.kind === 'task_started' && e.taskId === 'fb_1'), false)
      assert.ok(imported.events.some((e) => e.kind === 'task_started' && e.taskId === 'real_mon_1' && e.description === 'Prod log watch'))
      assert.ok(imported.events.some((e) => e.kind === 'task_updated' && e.taskId === 'real_mon_1' && e.description === 'still watching'))
      assert.equal(imported.events.some((e) => e.kind === 'task_ended' && e.taskId === 'real_mon_1'), false)
      assert.ok(imported.events.some((e) => e.kind === 'turn_yielded' && e.mode === 'monitoring'))

      // If another foreground tool_use is in flight after monitoring, workingMode must NOT be 'monitoring'
      const activeToolLines = [
        ...lines,
        { type: 'user', timestamp: new Date(t0 + 5000).toISOString(), message: { role: 'user', content: '<task-notification><task-id>real_mon_1</task-id><status>running</status><summary>alert</summary></task-notification>' } },
        { type: 'assistant', timestamp: new Date(t0 + 5500).toISOString(), message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_r2', name: 'Read', input: { file_path: '/tmp/a' } }] } },
      ]
      writeFileSync(file, activeToolLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
      const importedActive = importClaudeTranscript(file, { sessionId: 'dev:claude:sess-mon-1', engineRef: 'sess-mon-1', now: t0 + 10_000 })
      assert.equal(importedActive.inProgress, true)
      assert.equal(importedActive.workingMode, undefined, 'mid-tool wakeup must NOT report workingMode=monitoring')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
