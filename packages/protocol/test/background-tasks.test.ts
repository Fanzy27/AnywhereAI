import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  BackgroundTaskTracker,
  classifyBackgroundTaskKind,
  foldChildWorkLiveness,
  foldFiniteChildWorkLiveness,
  foldPersistentChildWorkLiveness,
  isBackgroundTaskSignal,
  isWorkingTimeAccruing,
  SessionMetaSchema,
  SessionEventDraftSchema,
  AgentEventSchema,
  METHODS,
} from '../src/index.ts'
import { toAgentEvents, fromAgentEvent } from '../src/web-bridge.ts'
import type { SessionEventDraft } from '../src/index.ts'

describe('protocol background tasks & turn_yielded', () => {
  it('classifies canonical background task kinds across agents', () => {
    assert.equal(classifyBackgroundTaskKind('tool', 'monitor'), 'monitor')
    assert.equal(classifyBackgroundTaskKind('other', 'local_bash'), 'shell')
    assert.equal(classifyBackgroundTaskKind('shell'), 'shell')
    assert.equal(classifyBackgroundTaskKind('agent'), 'agent')
    assert.equal(classifyBackgroundTaskKind('other', 'in_process_teammate'), 'agent')
    assert.equal(classifyBackgroundTaskKind('workflow'), 'workflow')
    assert.equal(classifyBackgroundTaskKind('other', 'local_workflow'), 'workflow')
    assert.equal(classifyBackgroundTaskKind('tool'), 'tool')
    assert.equal(classifyBackgroundTaskKind('other'), 'other')
  })

  it('folds child work liveness prioritizing agent work over non-agent monitoring and respecting persistent tasks', () => {
    const monitor = { taskId: 'm1', taskType: 'tool' as const, nativeType: 'monitor', status: 'running' as const }
    const persistentMonitor = { taskId: 'm2', taskType: 'tool' as const, nativeType: 'monitor', status: 'running' as const, persistent: true }
    const subagent = { taskId: 'a1', taskType: 'agent' as const, status: 'running' as const }
    assert.equal(foldChildWorkLiveness([]), null)
    assert.equal(foldChildWorkLiveness([monitor]), 'monitoring')
    assert.equal(foldChildWorkLiveness([monitor, subagent]), 'working')
    assert.equal(foldFiniteChildWorkLiveness([persistentMonitor]), null)
    assert.equal(foldChildWorkLiveness([persistentMonitor]), 'monitoring')
    assert.equal(foldFiniteChildWorkLiveness([persistentMonitor, monitor]), 'monitoring')
    assert.equal(foldPersistentChildWorkLiveness([monitor]), null)
    assert.equal(foldPersistentChildWorkLiveness([subagent]), null)
    assert.equal(foldPersistentChildWorkLiveness([persistentMonitor]), 'monitoring')
    assert.equal(foldPersistentChildWorkLiveness([monitor, persistentMonitor]), 'monitoring')
    assert.equal(isWorkingTimeAccruing('running', undefined), true)
    assert.equal(isWorkingTimeAccruing('running', 'monitoring'), false)
    assert.equal(isWorkingTimeAccruing('idle', undefined), false)
  })

  it('BackgroundTaskTracker tracks promotion, foreground retirement, persistence, and exit clear', () => {
    const tracker = new BackgroundTaskTracker()
    assert.equal(isBackgroundTaskSignal({ background: true, taskType: 'shell' }), true)
    assert.equal(isBackgroundTaskSignal({ taskType: 'tool', nativeType: 'monitor' }), true)
    assert.equal(isBackgroundTaskSignal({ taskType: 'shell' }), false)

    // Foreground task starts, then gets promoted to background via task_updated
    assert.equal(tracker.apply({ kind: 'task_started', taskId: 't1', taskType: 'shell', description: 'npm run dev', receivedAt: 100 }), false)
    assert.equal(tracker.backgroundCount(), 0)
    assert.equal(tracker.apply({ kind: 'task_updated', taskId: 't1', background: true, stoppable: true, receivedAt: 200 }), true)
    assert.equal(tracker.backgroundCount(), 1)
    assert.equal(tracker.finiteBackgroundCount(), 1)
    assert.equal(tracker.liveness(), 'monitoring')

    // Foreground-only task retires on turn_ended, background task survives
    tracker.apply({ kind: 'task_started', taskId: 'fg1', taskType: 'tool', receivedAt: 250 })
    assert.equal(tracker.has('fg1'), true)
    tracker.apply({ kind: 'turn_ended', receivedAt: 300 })
    assert.equal(tracker.has('fg1'), false)
    assert.equal(tracker.has('t1'), true)
    assert.equal(tracker.liveBackgroundTasks()[0]?.stoppable, true)

    // Persistent monitor does not hold finite work
    tracker.apply({ kind: 'task_started', taskId: 'pm1', taskType: 'tool', nativeType: 'monitor', background: true, persistent: true, receivedAt: 350 })
    assert.equal(tracker.backgroundCount(), 2)
    assert.equal(tracker.finiteBackgroundCount(), 1)

    // Completing finite task drops finite count to 0 while persistent remains
    tracker.apply({ kind: 'task_ended', taskId: 't1', status: 'completed', receivedAt: 400 })
    assert.equal(tracker.finiteBackgroundCount(), 0)
    assert.equal(tracker.backgroundCount(), 1)
    assert.equal(tracker.hasFiniteBackgroundWork(), false)
    assert.equal(tracker.liveness(), 'monitoring')

    // Exited clears everything
    tracker.apply({ kind: 'exited', receivedAt: 500 })
    assert.equal(tracker.backgroundCount(), 0)
  })

  it('validates new protocol schemas and RPC method node.session.stop_task', () => {
    const draft = SessionEventDraftSchema.parse({
      sessionId: 'ses_1',
      agentPath: [],
      receivedAt: 1000,
      kind: 'turn_yielded',
      mode: 'monitoring',
      activeTasks: 2,
    })
    assert.equal(draft.kind, 'turn_yielded')

    const meta = SessionMetaSchema.parse({
      id: 'ses_1',
      deviceId: 'dev_1',
      agentId: 'claude',
      engine: 'claude-sdk',
      state: 'running',
      writes: true,
      workingMode: 'monitoring',
      backgroundTasks: [{ taskId: 'mon_1', taskType: 'tool', nativeType: 'monitor', description: 'watch build', status: 'running', stoppable: true }],
      title: 'Monitor test',
      startedBy: 'you',
      turnCount: 0,
      createdAt: 1000,
      lastAt: 1500,
    })
    assert.equal(meta.workingMode, 'monitoring')
    assert.equal(meta.backgroundTasks?.length, 1)

    assert.ok('node.session.stop_task' in METHODS)
    const p = METHODS['node.session.stop_task'].params.parse({ sessionId: 'ses_1', taskId: 'mon_1' })
    assert.equal(p.taskId, 'mon_1')
  })

  it('projects turn_yielded -> turn_active -> turn_ended through web-bridge without splitting the turn', () => {
    const env = { sessionId: 'ses_1', agentPath: [] as string[] }
    const drafts: SessionEventDraft[] = [
      { ...env, receivedAt: 1000, kind: 'turn_started', trigger: 'user' },
      { ...env, receivedAt: 1100, kind: 'text_delta', text: 'Started monitor' },
      { ...env, receivedAt: 1200, kind: 'task_started', taskId: 'm1', taskType: 'tool', nativeType: 'monitor', background: true, stoppable: true, description: 'Watch CI' },
      { ...env, receivedAt: 1300, kind: 'turn_yielded', mode: 'monitoring', activeTasks: 1 },
      { ...env, receivedAt: 5000, kind: 'turn_active' },
      { ...env, receivedAt: 5100, kind: 'text_delta', text: 'CI step 1 green' },
      { ...env, receivedAt: 5200, kind: 'turn_yielded', mode: 'monitoring', activeTasks: 1 },
      { ...env, receivedAt: 9000, kind: 'task_ended', taskId: 'm1', status: 'completed' },
      { ...env, receivedAt: 9100, kind: 'turn_active' },
      { ...env, receivedAt: 9200, kind: 'text_delta', text: 'CI finished!' },
      { ...env, receivedAt: 9300, kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]
    const agentEvents = toAgentEvents(drafts)
    for (const ev of agentEvents) AgentEventSchema.parse(ev)

    assert.equal(agentEvents.filter((e) => e.t === 'turn.start').length, 1)
    assert.equal(agentEvents.filter((e) => e.t === 'turn.end').length, 1)
    assert.equal(agentEvents.filter((e) => e.t === 'turn.yield').length, 2)
    // Yield sets workingMode: 'monitoring', turn_active clears it back to plain running
    const states = agentEvents.filter((e) => e.t === 'state')
    assert.deepEqual(
      states.map((s) => [s.state, s.workingMode]),
      [
        ['running', undefined],
        ['running', 'monitoring'],
        ['running', undefined],
        ['running', 'monitoring'],
        ['running', undefined],
        ['idle', undefined],
      ],
    )
    // Round-trip turn.yield via fromAgentEvent
    const yieldEv = agentEvents.find((e) => e.t === 'turn.yield')!
    const rt = fromAgentEvent(yieldEv, { sessionId: 'ses_1' })
    assert.equal(rt.length, 1)
    assert.equal(rt[0]?.kind, 'turn_yielded')
  })
})
