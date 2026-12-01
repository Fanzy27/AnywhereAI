import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { BackgroundTurnGate } from '../src/background-turn-gate.ts'
import { SessionQueue } from '../src/queue.ts'
import type { AdapterSession } from '../src/adapters/types.ts'
import {
  detectBackgroundToolLaunch,
  detectBackgroundTaskStopCall,
  detectBackgroundTaskPollCall,
  extractBackgroundTaskIdFromResult,
  extractTerminalStatusFromPollResult,
  parseTaskNotificationXml,
} from '../src/adapters/background-helpers.ts'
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

describe('cross-agent background-helpers & Claude JSONL monitoring importer', () => {
  it('detects launches, stops, polls, task IDs, and <task-notification> status before summary', () => {
    const mon = detectBackgroundToolLaunch('c1', 'Monitor', { description: 'Watch build', persistent: true })
    assert.equal(mon?.nativeType, 'monitor')
    assert.equal(mon?.persistent, true)

    const bgBash = detectBackgroundToolLaunch('c2', 'Bash', { command: 'npm run dev', run_in_background: true })
    assert.equal(bgBash?.taskType, 'shell')

    const agyAsync = detectBackgroundToolLaunch('c3', 'run_command', { CommandLine: 'pytest', WaitMsBeforeAsync: 5000 })
    assert.equal(agyAsync?.taskType, 'shell')

    assert.equal(detectBackgroundTaskStopCall('TaskStop', { task_id: 'mon_9' }), 'mon_9')
    assert.equal(detectBackgroundTaskStopCall('send_command_input', { CommandId: 'cmd_4', Terminate: true }), 'cmd_4')
    assert.equal(detectBackgroundTaskPollCall('command_status', { CommandId: 'cmd_4' }), 'cmd_4')

    assert.equal(extractBackgroundTaskIdFromResult(undefined, 'Monitor started (id: mon_abc123)'), 'mon_abc123')
    assert.equal(extractBackgroundTaskIdFromResult({ commandId: 'cmd_77' }), 'cmd_77')
    assert.equal(extractTerminalStatusFromPollResult(undefined, 'Status: DONE\nExit code: 0'), 'completed')

    // <status> MUST be read strictly before <summary> even if summary says "failed"!
    const parsed = parseTaskNotificationXml(
      '<task-notification><task-id>m_42</task-id><status>running</status><summary>0 tests failed so far</summary></task-notification>',
    )
    assert.equal(parsed?.taskId, 'm_42')
    assert.equal(parsed?.status, 'running')
    assert.equal(parsed?.summary, '0 tests failed so far')
  })

  it('importClaudeTranscript & parseClaudeTranscript keep multi-wakeup Monitor session in ONE turn with workingMode=monitoring', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-claude-mon-'))
    try {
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
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_mon_1', content: 'Monitor started (id: mon_ci_1)' }] },
        },
        {
          type: 'assistant', timestamp: new Date(now - 57_000).toISOString(),
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Monitor is running, will update you.' }] },
        },
        {
          type: 'user', timestamp: new Date(now - 30_000).toISOString(),
          message: { role: 'user', content: '<task-notification><task-id>mon_ci_1</task-id><status>running</status><summary>Build step 1 done</summary></task-notification>' },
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

      const parsed = parseClaudeTranscript(file)
      assert.equal(parsed.hasOpenBgMonitor, true)
      assert.equal(parsed.firstUser, 'Monitor build job')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
