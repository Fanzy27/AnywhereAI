import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { BackgroundTurnGate } from '../src/background-turn-gate.ts'
import { SessionQueue } from '../src/queue.ts'
import type { AdapterSession } from '../src/adapters/types.ts'
import { extractToolCallDescription } from '../src/adapters/background-helpers.ts'
import { importClaudeTranscript } from '../src/discovery/transcript-import.ts'
import { parseClaudeTranscript } from '../src/discovery/claude.ts'

const env = { sessionId: 'ses_test', agentPath: [] as string[] }

describe('universal BackgroundTurnGate (all agents)', () => {
  it('holds turn_ended as turn_yielded during finite monitoring, keeps multiple wakeups in ONE turn, and settles when finished', () => {
    const deferred: SessionEventDraft[] = []
    const gate = new BackgroundTurnGate({
      sessionId: 'ses_test',
      settleGraceMs: 50,
      onDeferredEvent: (d) => deferred.push(d),
    })

    const all: SessionEventDraft[] = []
    const feed = (d: Record<string, unknown>, at = 1000) => {
      const out = gate.process({ ...env, receivedAt: at, ...d } as unknown as SessionEventDraft)
      all.push(...out)
      return out
    }

    feed({ kind: 'user_message', input: 'Monitor CI pipeline', evidence: 'acknowledged' }, 100)
    feed({ kind: 'turn_started', trigger: 'user' }, 110)
    feed({ kind: 'text_delta', text: 'Started monitor' }, 120)
    feed({ kind: 'task_started', taskId: 'mon_1', taskType: 'tool', nativeType: 'monitor', background: true, stoppable: true, description: 'Watch CI' }, 130)

    // Foreground turn finishes -> MUST be held as turn_yielded(monitoring), NOT turn_ended!
    const y1 = feed({ kind: 'turn_ended', outcome: { kind: 'completed' } }, 140)
    assert.equal(y1.length, 1)
    assert.equal(y1[0]?.kind, 'turn_yielded')
    assert.equal((y1[0] as any).mode, 'monitoring')
    assert.equal(gate.isHeld(), true)
    assert.equal(gate.workingMode(), 'monitoring')

    // Wakeup pulse #1 (adapter emits text_delta directly, like Claude SDK)
    const w1 = feed({ kind: 'text_delta', text: 'Step 1 running...' }, 2000)
    assert.equal(w1.map((e) => e.kind).join(','), 'turn_active,text_delta')
    assert.equal(gate.isHeld(), false)
    const y2 = feed({ kind: 'turn_ended', outcome: { kind: 'completed' } }, 2100)
    assert.equal(y2[0]?.kind, 'turn_yielded')

    // Wakeup pulse #2 (adapter emits turn_started, like ACP/Codex/CLI) -> converted to turn_active!
    const w2 = feed({ kind: 'turn_started' }, 4000)
    assert.equal(w2.length, 1)
    assert.equal(w2[0]?.kind, 'turn_active')
    feed({ kind: 'text_delta', text: 'Step 2 running...' }, 4050)
    const y3 = feed({ kind: 'turn_ended', outcome: { kind: 'completed' } }, 4100)
    assert.equal(y3[0]?.kind, 'turn_yielded')

    // Monitor ends, engine wakes up with final summary and closes cleanly
    feed({ kind: 'task_ended', taskId: 'mon_1', status: 'completed' }, 6000)
    const w3 = feed({ kind: 'text_delta', text: 'All checks passed!' }, 6010)
    assert.equal(w3[0]?.kind, 'turn_active')
    const finalEnd = feed({ kind: 'turn_ended', outcome: { kind: 'completed' } }, 6020)
    assert.equal(finalEnd.length, 1)
    assert.equal(finalEnd[0]?.kind, 'turn_ended')
    assert.equal(gate.isHeld(), false)
    assert.equal(gate.workingMode(), undefined)

    // Entire multi-wakeup sequence had exactly ONE turn_started and ONE turn_ended!
    assert.equal(all.filter((e) => e.kind === 'turn_started').length, 1)
    assert.equal(all.filter((e) => e.kind === 'turn_ended').length, 1)
    assert.equal(all.filter((e) => e.kind === 'turn_yielded').length, 3)
    assert.equal(deferred.length, 0)
    gate.dispose()
  })

  it('settles silently ended finite background task after owed-settle grace timer', async () => {
    const deferred: SessionEventDraft[] = []
    const gate = new BackgroundTurnGate({
      sessionId: 'ses_test',
      settleGraceMs: 25,
      onDeferredEvent: (d) => deferred.push(d),
    })
    const feed = (d: Record<string, unknown>, at = 1000) =>
      gate.process({ ...env, receivedAt: at, ...d } as unknown as SessionEventDraft)

    feed({ kind: 'turn_started' }, 100)
    feed({ kind: 'task_started', taskId: 'sh_1', taskType: 'shell', background: true }, 110)
    const y = feed({ kind: 'turn_ended', outcome: { kind: 'completed' } }, 120)
    assert.equal(y[0]?.kind, 'turn_yielded')

    // Shell finishes silently with no further model reply
    feed({ kind: 'task_ended', taskId: 'sh_1', status: 'completed' }, 200)
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(deferred.length, 1)
    assert.equal(deferred[0]?.kind, 'turn_ended')
    assert.equal((deferred[0] as any).outcome?.kind, 'completed')
    assert.equal(gate.isHeld(), false)
    gate.dispose()
  })

  it('handles persistent monitors without holding the finite turn, and tags later wakeups with trigger=task_notification', () => {
    const gate = new BackgroundTurnGate({ sessionId: 'ses_test', onDeferredEvent: () => undefined })
    const feed = (d: Record<string, unknown>, at = 1000) =>
      gate.process({ ...env, receivedAt: at, ...d } as unknown as SessionEventDraft)

    feed({ kind: 'turn_started', trigger: 'user' }, 100)
    feed({ kind: 'task_started', taskId: 'pm_1', taskType: 'tool', nativeType: 'monitor', background: true, persistent: true }, 110)
    const end1 = feed({ kind: 'turn_ended', outcome: { kind: 'completed' } }, 120)
    // Persistent monitor does NOT hold finite turn open
    assert.equal(end1[0]?.kind, 'turn_ended')
    assert.equal(gate.isHeld(), false)
    // But monitoring sub-mode remains visible while persistent monitor lives!
    assert.equal(gate.workingMode(), 'monitoring')

    // Later wakeup arrives spontaneously while idle -> standalone turn with trigger='task_notification'
    const wakeup = feed({ kind: 'text_delta', text: 'Prod alert fired!' }, 9000)
    assert.equal(wakeup.length, 2)
    assert.equal(wakeup[0]?.kind, 'turn_started')
    assert.equal((wakeup[0] as any).trigger, 'task_notification')
    gate.dispose()
  })

  it('closes prior monitored turn cleanly when human sends a new user_message mid-monitoring (keeping live tasks visible)', () => {
    const gate = new BackgroundTurnGate({ sessionId: 'ses_test', onDeferredEvent: () => undefined })
    const feed = (d: Record<string, unknown>, at = 1000) =>
      gate.process({ ...env, receivedAt: at, ...d } as unknown as SessionEventDraft)

    feed({ kind: 'turn_started' }, 100)
    feed({ kind: 'task_started', taskId: 'm1', taskType: 'tool', nativeType: 'monitor', background: true }, 110)
    feed({ kind: 'turn_ended', outcome: { kind: 'completed' } }, 120)
    assert.equal(gate.isHeld(), true)

    const next = feed({ kind: 'user_message', input: 'Also check logs', evidence: 'acknowledged' }, 500)
    assert.equal(next.map((e) => e.kind).join(','), 'turn_ended,user_message')
    assert.equal(gate.isHeld(), false)
    assert.equal(gate.backgroundTasks().length, 1)
    assert.equal(gate.backgroundTasks()[0]?.taskId, 'm1')
    gate.dispose()
  })

  it('never holds failed or aborted turns, transitions background_agent -> monitoring, and supports settleAborted', () => {
    const deferred: SessionEventDraft[] = []
    const gate = new BackgroundTurnGate({ sessionId: 'ses_test', onDeferredEvent: (d) => deferred.push(d) })
    const feed = (d: Record<string, unknown>, at = 1000) =>
      gate.process({ ...env, receivedAt: at, ...d } as unknown as SessionEventDraft)

    feed({ kind: 'turn_started' }, 100)
    feed({ kind: 'task_started', taskId: 'ag_1', taskType: 'agent', background: true }, 110)
    feed({ kind: 'task_started', taskId: 'mon_1', taskType: 'tool', nativeType: 'monitor', background: true }, 115)
    const y1 = feed({ kind: 'turn_ended', outcome: { kind: 'completed' } }, 120)
    assert.equal((y1[0] as any).mode, 'background_agent')

    // Agent ends -> remaining task is monitor -> transitions to monitoring!
    const tEnd = feed({ kind: 'task_ended', taskId: 'ag_1', status: 'completed' }, 200)
    assert.equal(tEnd.length, 2)
    assert.equal(tEnd[1]?.kind, 'turn_yielded')
    assert.equal((tEnd[1] as any).mode, 'monitoring')

    // User clicks Stop -> settleAborted emits task_ended(stopped) + turn_ended(aborted)
    assert.equal(gate.settleAborted(true), true)
    assert.equal(deferred.some((e) => e.kind === 'task_ended' && (e as any).taskId === 'mon_1'), true)
    assert.equal(deferred.some((e) => e.kind === 'turn_ended' && (e as any).outcome?.kind === 'aborted'), true)
    assert.equal(gate.isHeld(), false)

    // Failed turn passes through immediately even if background task is open
    feed({ kind: 'turn_started' }, 300)
    feed({ kind: 'task_started', taskId: 'mon_2', taskType: 'tool', nativeType: 'monitor', background: true }, 310)
    const failed = feed({ kind: 'turn_ended', outcome: { kind: 'failed', failure: 'rate_limited', reason: '429' } }, 320)
    assert.equal(failed[0]?.kind, 'turn_ended')
    gate.dispose()
  })

  it('does not report monitoring after a failed turn that left a finite background task behind (provider 404 wedge)', () => {
    // Reproduces ses_DoKpMRIZmK4AZ8Eq turn 9 (2026-12-02 11:21–11:26): two finite shell tasks registered, then the
    // engine failed with a provider 404. The failed turn_ended passes through, but the session must read as idle,
    // not `idle + monitoring` (the UI shows that as still working and nothing ever settles it).
    const gate = new BackgroundTurnGate({ sessionId: 'ses_test', onDeferredEvent: () => undefined })
    const feed = (d: Record<string, unknown>, at = 1000) =>
      gate.process({ ...env, receivedAt: at, ...d } as unknown as SessionEventDraft)
    feed({ kind: 'turn_started' }, 100)
    feed({ kind: 'task_started', taskId: 'e.taskId', taskType: 'shell', nativeType: 'local_bash', background: true }, 110)
    feed({ kind: 'task_started', taskId: 's.task_id', taskType: 'shell', nativeType: 'local_bash', background: true }, 120)
    const out = feed({ kind: 'turn_ended', outcome: { kind: 'failed', failure: 'provider', reason: 'NOT_FOUND (code 404): Requested entity was not found.' } }, 200)
    assert.equal(out[0]?.kind, 'turn_ended')
    assert.equal(gate.isTurnOpen(), false)
    assert.equal(gate.workingMode(), undefined, 'finite leftovers after a closed turn are not "monitoring"')
    assert.equal(gate.backgroundTasks().length, 2, 'tasks stay visible / stoppable')

    // A persistent monitor still reports monitoring after the turn closes (it can wake the session later).
    feed({ kind: 'task_started', taskId: 'mon_p', taskType: 'tool', nativeType: 'monitor', background: true, persistent: true }, 300)
    assert.equal(gate.workingMode(), 'monitoring')
    gate.dispose()
  })

  it('never prematurely marks a >10-minute authoritative background task completed; waits until authoritative task_ended or explicit manual stop', async () => {
    // Hard invariant: NO idle timer may ever settle an open finite background task as `completed`,
    // even across long silent runs (> 10 min, > 2 h). If the runtime never sends `task_ended`, the turn
    // stays explicitly held waiting and only settles on manual user stop (`settleAborted` -> `aborted`).
    let clock = 1_000_000
    const deferred: SessionEventDraft[] = []
    const gate = new BackgroundTurnGate({
      sessionId: 'ses_long_task',
      settleGraceMs: 20,
      now: () => clock,
      onDeferredEvent: (d) => deferred.push(d),
    })
    const feed = (d: Record<string, unknown>, at = clock) =>
      gate.process({ ...env, receivedAt: at, ...d } as unknown as SessionEventDraft)

    feed({ kind: 'turn_started', trigger: 'user' }, clock)
    feed({ kind: 'task_started', taskId: 'train_gpu_1', taskType: 'shell', nativeType: 'local_bash', background: true, description: 'Train model (45m)' }, clock + 10)
    const y = feed({ kind: 'turn_ended', outcome: { kind: 'completed' } }, clock + 20)
    assert.equal(y[0]?.kind, 'turn_yielded')
    assert.equal((y[0] as any).mode, 'monitoring')
    assert.equal(gate.isHeld(), true)
    assert.equal(gate.workingMode(), 'monitoring')

    // Simulate > 30 minutes of silent execution + real timer ticks: MUST NEVER auto-complete!
    clock += 35 * 60_000
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(gate.isHeld(), true, 'real >10m background task must remain held waiting')
    assert.equal(gate.isTurnOpen(), true)
    assert.equal(gate.workingMode(), 'monitoring')
    assert.equal(gate.backgroundTasks().length, 1)
    assert.equal(deferred.length, 0, 'no synthetic turn_ended while finite background task is still running')

    // Another 2 hours pass -> still waiting, NEVER completed!
    clock += 120 * 60_000
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(gate.isHeld(), true)
    assert.equal(deferred.some((e) => e.kind === 'turn_ended'), false)

    // Case A: Authoritative task_ended finally arrives after 2.5 hours -> now settles cleanly as completed
    feed({ kind: 'task_ended', taskId: 'train_gpu_1', status: 'completed' }, clock)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(gate.isHeld(), false)
    assert.equal(deferred.filter((e) => e.kind === 'turn_ended').length, 1)
    assert.equal((deferred.find((e) => e.kind === 'turn_ended') as any)?.outcome?.kind, 'completed')
    gate.dispose()

    // Case B: Runtime declares a finite task (`background_agent`) and NEVER emits `task_ended` ->
    // stays waiting (NEVER completed) until user manually stops via `settleAborted` -> settles as `aborted`.
    const deferredStuck: SessionEventDraft[] = []
    const gateStuck = new BackgroundTurnGate({
      sessionId: 'ses_stuck_task',
      settleGraceMs: 20,
      onDeferredEvent: (d) => deferredStuck.push(d),
    })
    const feedStuck = (d: Record<string, unknown>, at = 1000) =>
      gateStuck.process({ ...env, receivedAt: at, ...d } as unknown as SessionEventDraft)
    feedStuck({ kind: 'turn_started', trigger: 'user' }, 100)
    feedStuck({ kind: 'task_started', taskId: 'sub_silent', taskType: 'agent', background: true, stoppable: false, description: 'Silent subagent' }, 110)
    const ys = feedStuck({ kind: 'turn_ended', outcome: { kind: 'completed' } }, 120)
    assert.equal(ys[0]?.kind, 'turn_yielded')
    assert.equal((ys[0] as any).mode, 'background_agent')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(gateStuck.isHeld(), true)
    assert.equal(deferredStuck.length, 0)

    // Explicit manual end -> task_ended(stopped) + turn_ended(aborted), NEVER completed
    assert.equal(gateStuck.settleAborted(true, false), true)
    assert.equal(gateStuck.isHeld(), false)
    assert.equal(gateStuck.backgroundTasks().length, 0)
    assert.ok(deferredStuck.some((e) => e.kind === 'task_ended' && (e as any).taskId === 'sub_silent' && (e as any).status === 'stopped'))
    const manualEnd = deferredStuck.find((e) => e.kind === 'turn_ended') as any
    assert.ok(manualEnd)
    assert.equal(manualEnd.outcome?.kind, 'aborted', 'manual end must record aborted, never fabricated completed')
    gateStuck.dispose()
  })
})

describe('SessionQueue with held monitoring turns', () => {
  it('delivers when=now immediately during monitoring while holding when=after_turn until released', async () => {
    const prompts: string[] = []
    let held = true
    const fakeSession = {
      sessionId: 's1',
      engineRef: () => 'e1',
      whenEngineRef: async () => 'e1',
      state: () => 'idle' as const,
      canSteer: () => false,
      activeTasks: () => (held ? 1 : 0),
      pendingRequests: () => 0,
      onEvent: () => () => undefined,
      prompt: async (_id: string, text: string) => { prompts.push(text) },
      cancel: async () => undefined,
      answer: async () => false,
      close: async () => undefined,
    } satisfies AdapterSession

    const q = new SessionQueue()
    const d1 = await q.deliver({ text: 'follow up after monitor', when: 'after_turn' }, fakeSession, undefined, { isTurnHeld: () => held })
    assert.equal(d1.landed, 'queue')
    assert.equal(prompts.length, 0)

    const d2 = await q.deliver({ text: 'urgent check now', when: 'now' }, fakeSession, undefined, { isTurnHeld: () => held })
    assert.equal(d2.landed, 'prompt')
    assert.deepEqual(prompts, ['urgent check now'])

    // Flush while still held does NOT drain after_turn item
    const f1 = await q.flush(fakeSession, undefined, { isTurnHeld: () => held })
    assert.equal(f1, 0)

    // Release held turn -> flush drains after_turn item
    held = false
    const f2 = await q.flush(fakeSession, undefined, { isTurnHeld: () => held })
    assert.equal(f2, 1)
    assert.deepEqual(prompts, ['urgent check now', 'follow up after monitor'])
  })
})

describe('authoritative-only background tracking & Claude JSONL monitoring importer', () => {
  it('extractToolCallDescription extracts display label only without inferring background task lifecycle', () => {
    assert.equal(extractToolCallDescription({ description: 'Watch build', persistent: true }), 'Watch build')
    assert.equal(extractToolCallDescription({ command: 'npm run dev', run_in_background: true }), 'npm run dev')
    assert.equal(extractToolCallDescription({ CommandLine: 'pytest', WaitMsBeforeAsync: 5000 }), 'pytest')
    assert.equal(extractToolCallDescription(JSON.stringify({ prompt: 'Audit security' })), 'Audit security')
    assert.equal(extractToolCallDescription('not json'), undefined)
    assert.equal(extractToolCallDescription({}), undefined)
  })

  it('importClaudeTranscript & parseClaudeTranscript track authoritative system task events and NEVER infer tasks from tool_result or XML text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-claude-mon-'))
    try {
      // 1) Authoritative system:task_started keeps multi-wakeup Monitor session in ONE turn with workingMode=monitoring
      const file = join(dir, 'mon-session.jsonl')
      const now = Date.now()
      const lines = [
        { type: 'user', timestamp: new Date(now - 60_000).toISOString(), cwd: '/tmp/proj', message: { role: 'user', content: 'Monitor build job' } },
        {
          type: 'assistant', timestamp: new Date(now - 59_000).toISOString(),
          message: {
            role: 'assistant', stop_reason: 'tool_use',
            content: [
              { type: 'text', text: 'Launching monitor now.' },
              { type: 'tool_use', id: 'tu_mon_1', name: 'Monitor', input: { description: 'Watch CI build' } },
            ],
          },
        },
        {
          type: 'user', timestamp: new Date(now - 58_000).toISOString(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_mon_1', content: 'Monitor started (id: phantom_from_stdout)' }] },
        },
        {
          type: 'system', subtype: 'task_started', timestamp: new Date(now - 57_500).toISOString(),
          task_id: 'mon_ci_1', tool_use_id: 'tu_mon_1', task_type: 'monitor', background: true,
        },
        {
          type: 'assistant', timestamp: new Date(now - 57_000).toISOString(),
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Monitor is running, will update you.' }] },
        },
        {
          type: 'user', timestamp: new Date(now - 30_000).toISOString(),
          message: { role: 'user', content: '<task-notification><task-id>mon_ci_1</task-id><status>completed</status><summary>Text XML must NOT end authoritative task</summary></task-notification>' },
        },
        {
          type: 'assistant', timestamp: new Date(now - 29_000).toISOString(),
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Update: build step 1 succeeded.' }] },
        },
      ]
      writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')

      const batch = importClaudeTranscript(file, { sessionId: 'ses_imp_1', engineRef: 'mon-session', now, fileMtimeMs: now - 29_000 })
      assert.equal(batch.inProgress, true)
      assert.equal(batch.externalState, 'running')
      assert.equal(batch.workingMode, 'monitoring')
      // Only 1 real user_message, 1 turn_started, 0 premature turn_ended, and 2 turn_yielded!
      assert.equal(batch.events.filter((e) => e.kind === 'user_message').length, 1)
      assert.equal(batch.events.filter((e) => e.kind === 'turn_started').length, 1)
      assert.equal(batch.events.filter((e) => e.kind === 'turn_ended').length, 0)
      assert.equal(batch.events.filter((e) => e.kind === 'turn_yielded').length, 2)
      assert.equal(batch.events.filter((e) => e.kind === 'task_started' && (e as any).taskId === 'mon_ci_1').length, 1)
      // Fallback display description attached to authoritative task_started, while stdout phantom ID was NEVER created!
      assert.equal((batch.events.find((e) => e.kind === 'task_started' && (e as any).taskId === 'mon_ci_1') as any)?.description, 'Watch CI build')
      assert.equal(batch.events.some((e) => e.kind === 'task_started' && (e as any).taskId === 'phantom_from_stdout'), false)
      // Text XML `<task-notification>` did NOT terminate authoritative task `mon_ci_1`
      assert.equal(batch.events.some((e) => e.kind === 'task_ended' && (e as any).taskId === 'mon_ci_1'), false)

      const parsed = parseClaudeTranscript(file)
      assert.equal(parsed.hasOpenBgMonitor, true)
      assert.equal(parsed.firstUser, 'Monitor build job')

      // 2) Counterexample: tool_result with taskId/Monitor text and NO system:task_started produces ZERO tasks and settles idle!
      const noSysFile = join(dir, 'no-sys-session.jsonl')
      const noSysLines = [
        { type: 'user', timestamp: new Date(now - 20_000).toISOString(), cwd: '/tmp/proj', message: { role: 'user', content: 'Grep codebase' } },
        {
          type: 'assistant', timestamp: new Date(now - 19_000).toISOString(),
          message: {
            role: 'assistant', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu_bash_1', name: 'Bash', input: { command: 'grep taskId src/', run_in_background: true } }],
          },
        },
        {
          type: 'user', timestamp: new Date(now - 18_000).toISOString(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_bash_1', content: 'src/events.ts:54: { taskId: e.taskId }\ntest.ts: Monitor started (id: mon_1)\nTool is running as a background task with task id: fake/task-9' }] },
        },
        {
          type: 'assistant', timestamp: new Date(now - 17_000).toISOString(),
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Found 3 matches.' }] },
        },
      ]
      writeFileSync(noSysFile, noSysLines.map((l) => JSON.stringify(l)).join('\n') + '\n')

      const noSysBatch = importClaudeTranscript(noSysFile, { sessionId: 'ses_imp_2', engineRef: 'no-sys-session', now, fileMtimeMs: now - 17_000 })
      assert.equal(noSysBatch.inProgress, false)
      assert.equal(noSysBatch.externalState, 'idle')
      assert.equal(noSysBatch.workingMode, undefined)
      assert.equal(noSysBatch.events.filter((e) => e.kind === 'task_started').length, 0)
      assert.equal(noSysBatch.events.filter((e) => e.kind === 'turn_ended').length, 1)
      assert.equal(parseClaudeTranscript(noSysFile).hasOpenBgMonitor, false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
