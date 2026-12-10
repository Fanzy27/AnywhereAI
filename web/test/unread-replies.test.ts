/**
 * Tests for OrcaTranscript's unread reply counter (`unreadReplies.ts`).
 *
 * Ensures the Jump-to-Latest badge counts ONLY completed user-facing agent replies — never
 * raw mid-turn events (thoughts, tools, subagents, streaming chunks, intermediate commentary,
 * doc writes, notices), silent `[NO_REPLY]` turns, cancelled/errored turns, initial hydration,
 * or prepended older history.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { foldEvents, TranscriptFolder, type AgentEvent } from '../src/lib/agentEvents.ts'
import {
  collectCompletedAgentReplies,
  createUnreadReplyTrackerState,
  stepUnreadReplies,
} from '../src/features/orca-chat/unreadReplies.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')

test('mid-turn events (thought, tool, subagent, commentary, streaming text) never increment unread count until turn finishes', () => {
  const folder = new TranscriptFolder()
  folder.pushAll([
    { t: 'user', id: 'u1', text: 'Help me debug this', at: 1000 },
    { t: 'turn.start', turn: 1, at: 1010 },
    { t: 'text.delta', id: 'a1', text: 'Sure, let me inspect.', at: 1200 },
    { t: 'text.end', id: 'a1', at: 1250 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 1300 },
  ])

  let snap = folder.snapshot()
  let state = createUnreadReplyTrackerState(snap.nodes, snap.turns, false)

  // User scrolled up while turn 2 runs a long sequence of internal events
  const midTurnEvents: AgentEvent[] = [
    { t: 'user', id: 'u2', text: 'Run checks', from: 'chief', at: 2000 },
    { t: 'turn.start', turn: 2, at: 2010 },
    { t: 'thought.delta', id: 'th1', text: 'Let me think...', at: 2050 },
    { t: 'tool.start', callId: 'c1', name: 'Read', kind: 'read', at: 2100 },
    { t: 'tool.update', callId: 'c1', status: 'done', output: 'ok', at: 2200 },
    { t: 'text.delta', id: 'a2_mid', text: 'Checking test files now...', at: 2300 },
    { t: 'text.end', id: 'a2_mid', at: 2350 },
    { t: 'tool.start', callId: 'c2', name: 'Bash', kind: 'run', at: 2400 },
    { t: 'tool.start', callId: 'sub_t1', name: 'Read', kind: 'read', at: 2450, agentPath: ['c2'] },
    { t: 'tool.update', callId: 'c2', status: 'done', output: 'pass', at: 2500 },
    { t: 'plan', entries: [{ text: 'Step 1', status: 'done' }], at: 2520 },
    { t: 'doc.write', path: 'notes.md', revision: 1, changesetId: 'cs1', change: 'update', at: 2550 },
    { t: 'notice', tone: 'info', text: 'Working', at: 2560 },
    { t: 'text.delta', id: 'a2_final', text: 'All checks passed!', at: 2600 },
    { t: 'text.end', id: 'a2_final', at: 2650 },
  ]

  let unread = 0
  for (const ev of midTurnEvents) {
    folder.push(ev)
    snap = folder.snapshot()
    const res = stepUnreadReplies(state, {
      nodes: snap.nodes,
      turns: snap.turns,
      running: true,
      following: false,
    })
    state = res.next
    unread += res.delta
    assert.equal(res.delta, 0, `mid-turn event ${ev.t} must not increment unread count`)
  }
  assert.equal(unread, 0, 'unread count must stay 0 before turn.end even after streaming finishes')

  // Now turn.end arrives — nodes.length does NOT change, yet unread MUST increment by exactly 1
  const prevLen = snap.nodes.length
  folder.push({ t: 'turn.end', turn: 2, reason: 'done', at: 2700 })
  snap = folder.snapshot()
  assert.equal(snap.nodes.length, prevLen, 'turn.end does not append a new TNode')

  const doneRes = stepUnreadReplies(state, {
    nodes: snap.nodes,
    turns: snap.turns,
    running: false,
    following: false,
  })
  state = doneRes.next
  unread += doneRes.delta
  assert.equal(doneRes.delta, 1, 'completing turn 2 increments unread by exactly 1')
  assert.equal(unread, 1)

  // Subsequent re-renders / non-reply events do not double-count turn 2
  const repeatRes = stepUnreadReplies(state, {
    nodes: snap.nodes,
    turns: snap.turns,
    running: false,
    following: false,
  })
  assert.equal(repeatRes.delta, 0)
})

test('multiple finished turns accumulate exact reply count, skipping [NO_REPLY], tool-only, cancelled, and error turns', () => {
  const folder = new TranscriptFolder()
  folder.pushAll([
    { t: 'user', id: 'u1', text: 'Start', at: 1000 },
    { t: 'turn.start', turn: 1, at: 1010 },
    { t: 'text.delta', id: 'a1', text: 'Ready.', at: 1100 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 1200 },
  ])
  let snap = folder.snapshot()
  let state = createUnreadReplyTrackerState(snap.nodes, snap.turns, false)
  let unread = 0

  const step = (evs: AgentEvent[], running: boolean) => {
    folder.pushAll(evs)
    snap = folder.snapshot()
    const res = stepUnreadReplies(state, {
      nodes: snap.nodes,
      turns: snap.turns,
      running,
      following: false,
    })
    state = res.next
    unread += res.delta
    return res.delta
  }

  // Turn 2: silent [NO_REPLY] absorption -> 0
  assert.equal(
    step([
      { t: 'turn.start', turn: 2, at: 2000 },
      { t: 'tool.start', callId: 'c2', name: 'Read', kind: 'read', at: 2050 },
      { t: 'text.delta', id: 'a2', text: '[NO_REPLY]', at: 2100 },
      { t: 'turn.end', turn: 2, reason: 'done', at: 2200 },
    ], false),
    0,
  )

  // Turn 3: tool-only turn with intermediate commentary before tool, no final answer -> 0
  assert.equal(
    step([
      { t: 'turn.start', turn: 3, at: 3000 },
      { t: 'text.delta', id: 'a3_mid', text: 'Running cleanup...', at: 3050 },
      { t: 'tool.start', callId: 'c3', name: 'Bash', kind: 'run', at: 3100 },
      { t: 'tool.update', callId: 'c3', status: 'done', at: 3150 },
      { t: 'turn.end', turn: 3, reason: 'done', at: 3200 },
    ], false),
    0,
  )

  // Turn 4: cancelled mid-stream -> 0
  assert.equal(
    step([
      { t: 'turn.start', turn: 4, at: 4000 },
      { t: 'text.delta', id: 'a4', text: 'Partial stopped text...', at: 4050 },
      { t: 'turn.end', turn: 4, reason: 'cancelled', at: 4100 },
    ], false),
    0,
  )

  // Turn 5: errored turn -> 0
  assert.equal(
    step([
      { t: 'turn.start', turn: 5, at: 5000 },
      { t: 'text.delta', id: 'a5', text: 'Partial before crash', at: 5050 },
      { t: 'turn.end', turn: 5, reason: 'error', error: 'timeout', at: 5100 },
    ], false),
    0,
  )

  // Turn 6: real completed reply -> +1
  assert.equal(
    step([
      { t: 'turn.start', turn: 6, at: 6000 },
      { t: 'tool.start', callId: 'c6', name: 'Read', kind: 'read', at: 6050 },
      { t: 'text.delta', id: 'a6', text: 'Here is update #1.', at: 6100 },
      { t: 'turn.end', turn: 6, reason: 'done', at: 6200 },
    ], false),
    1,
  )

  // Turn 7: another real completed reply (even with 2 consecutive text chunks) -> +1 (total 2)
  assert.equal(
    step([
      { t: 'turn.start', turn: 7, at: 7000 },
      { t: 'text.delta', id: 'a7_p1', text: 'Part 1.', at: 7050 },
      { t: 'text.end', id: 'a7_p1', at: 7060 },
      { t: 'text.delta', id: 'a7_p2', text: 'Part 2.', at: 7100 },
      { t: 'turn.end', turn: 7, reason: 'done', at: 7200 },
    ], false),
    1,
  )

  assert.equal(unread, 2)
})

test('monitoring yield counts foreground update once, ignores wakeup work in progress, and counts later wakeup reply', () => {
  const folder = new TranscriptFolder()
  folder.pushAll([
    { t: 'user', id: 'u1', text: 'Monitor CI', at: 1000 },
    { t: 'turn.start', turn: 1, at: 1010 },
  ])
  let snap = folder.snapshot()
  let state = createUnreadReplyTrackerState(snap.nodes, snap.turns, true)

  // Streaming before yield -> 0
  folder.push({ t: 'text.delta', id: 'a1', text: 'Watching CI now.', at: 1200 })
  snap = folder.snapshot()
  let res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: true, following: false })
  state = res.next
  assert.equal(res.delta, 0)

  // Yield to monitoring -> +1
  folder.push({ t: 'turn.yield', turn: 1, mode: 'monitoring', activeTasks: 1, at: 1500 })
  snap = folder.snapshot()
  res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: true, following: false })
  state = res.next
  assert.equal(res.delta, 1)

  // Wakeup resumes foreground work and streams -> 0 while working
  folder.pushAll([
    { t: 'state', state: 'running', at: 5000 },
    { t: 'tool.start', callId: 'c_mon', name: 'Read', kind: 'read', at: 5050 },
    { t: 'text.delta', id: 'a2', text: 'CI finished green!', at: 5100 },
  ])
  snap = folder.snapshot()
  res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: true, following: false })
  state = res.next
  assert.equal(res.delta, 0)

  // Turn ends with a2 -> +1
  folder.push({ t: 'turn.end', turn: 1, reason: 'done', at: 5200 })
  snap = folder.snapshot()
  res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: false, following: false })
  state = res.next
  assert.equal(res.delta, 1)

  // Another turn yields with a3 then ends with no new text -> a3 counted once, NOT twice
  folder.pushAll([
    { t: 'turn.start', turn: 2, at: 6000 },
    { t: 'text.delta', id: 'a3', text: 'Watching deploy.', at: 6100 },
    { t: 'turn.yield', turn: 2, mode: 'monitoring', activeTasks: 1, at: 6200 },
  ])
  snap = folder.snapshot()
  res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: true, following: false })
  state = res.next
  assert.equal(res.delta, 1)

  folder.push({ t: 'turn.end', turn: 2, reason: 'done', at: 6500 })
  snap = folder.snapshot()
  res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: false, following: false })
  state = res.next
  assert.equal(res.delta, 0, 'turn.end after monitoring yield with same final reply must not double-count')
})

test('initial async hydration and prepended older history never count as unread, while simultaneous tail completion still counts', () => {
  // Start empty (loading snapshot)
  let state = createUnreadReplyTrackerState([], {}, false)

  // Initial snapshot arrives with historical turns 11..12
  const initialEvents: AgentEvent[] = [
    { t: 'user', id: 'u11', text: 'Q11', seq: 110, at: 11_000 },
    { t: 'turn.start', turn: 11, seq: 111, at: 11_010 },
    { t: 'text.delta', id: 'a11', text: 'A11', seq: 112, at: 11_050 },
    { t: 'turn.end', turn: 11, reason: 'done', seq: 113, at: 11_100 },
    { t: 'user', id: 'u12', text: 'Q12', seq: 120, at: 12_000 },
    { t: 'turn.start', turn: 12, seq: 121, at: 12_010 },
    { t: 'text.delta', id: 'a12', text: 'A12', seq: 122, at: 12_050 },
    { t: 'turn.end', turn: 12, reason: 'done', seq: 123, at: 12_100 },
  ]
  const tx1 = foldEvents(initialEvents)
  let res = stepUnreadReplies(state, { nodes: tx1.nodes, turns: tx1.turns, running: false, following: false })
  state = res.next
  assert.equal(res.delta, 0, 'initial hydration must not count existing history as unread')

  // Prepend older turns 9..10 while scrolled up -> delta MUST be 0
  const olderEvents: AgentEvent[] = [
    { t: 'user', id: 'u9', text: 'Q9', seq: 90, at: 9_000 },
    { t: 'turn.start', turn: 9, seq: 91, at: 9_010 },
    { t: 'text.delta', id: 'a9', text: 'A9', seq: 92, at: 9_050 },
    { t: 'turn.end', turn: 9, reason: 'done', seq: 93, at: 9_100 },
    { t: 'user', id: 'u10', text: 'Q10', seq: 100, at: 10_000 },
    { t: 'turn.start', turn: 10, seq: 101, at: 10_010 },
    { t: 'text.delta', id: 'a10', text: 'A10', seq: 102, at: 10_050 },
    { t: 'turn.end', turn: 10, reason: 'done', seq: 103, at: 10_100 },
  ]
  const tx2 = foldEvents([...olderEvents, ...initialEvents])
  res = stepUnreadReplies(state, { nodes: tx2.nodes, turns: tx2.turns, running: false, following: false })
  state = res.next
  assert.equal(res.delta, 0, 'prepended older history must never increment unread count')

  // Prepend even older turn 8 AND simultaneously complete a brand-new turn 13 at the tail -> delta MUST be 1
  const evenOlder: AgentEvent[] = [
    { t: 'user', id: 'u8', text: 'Q8', seq: 80, at: 8_000 },
    { t: 'turn.start', turn: 8, seq: 81, at: 8_010 },
    { t: 'text.delta', id: 'a8', text: 'A8', seq: 82, at: 8_050 },
    { t: 'turn.end', turn: 8, reason: 'done', seq: 83, at: 8_100 },
  ]
  const tailNew: AgentEvent[] = [
    { t: 'turn.start', turn: 13, seq: 130, at: 13_000 },
    { t: 'tool.start', callId: 'c13', name: 'Read', kind: 'read', seq: 131, at: 13_020 },
    { t: 'text.delta', id: 'a13', text: 'Fresh reply 13', seq: 132, at: 13_050 },
    { t: 'turn.end', turn: 13, reason: 'done', seq: 133, at: 13_100 },
  ]
  const tx3 = foldEvents([...evenOlder, ...olderEvents, ...initialEvents, ...tailNew])
  res = stepUnreadReplies(state, { nodes: tx3.nodes, turns: tx3.turns, running: false, following: false })
  state = res.next
  assert.equal(res.delta, 1, 'simultaneous prepend + new tail reply counts only the 1 new tail reply')
})

test('turnless legacy history mounted while a later turn is running does not trigger false unread when the running turn ends', () => {
  const baseEvents: AgentEvent[] = [
    { t: 'message', id: 'u1', role: 'user', text: 'Hi', at: 1000 },
    { t: 'message', id: 'm1', role: 'agent', text: 'Hello!', at: 1100 },
    { t: 'message', id: 'u2', role: 'user', text: 'Do task', at: 2000 },
    { t: 'turn.start', turn: 1, at: 2010 },
    { t: 'tool.start', callId: 'c1', name: 'Read', kind: 'read', at: 2050 },
  ]
  const folder = new TranscriptFolder()
  folder.pushAll(baseEvents)
  let snap = folder.snapshot()

  // Historical turnless m1 is behind later user/structured-turn boundary -> already recognized as completed
  const initialReplies = collectCompletedAgentReplies(snap.nodes, snap.turns, true)
  assert.deepEqual(initialReplies.map((r) => r.id), ['m1'])

  let state = createUnreadReplyTrackerState(snap.nodes, snap.turns, true)

  // Turn 1 completes while user is scrolled up -> only turn 1's reply counts (+1, NOT m1 + a1 = 2)
  folder.pushAll([
    { t: 'text.delta', id: 'a1', text: 'Task done.', at: 2200 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 2300 },
  ])
  snap = folder.snapshot()
  const res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: false, following: false })
  assert.equal(res.delta, 1)
})

test('orphan turnless streaming waits until session stops running and excludes commentary before tools', () => {
  const folder = new TranscriptFolder()
  folder.pushAll([
    { t: 'user', id: 'u1', text: 'Check', at: 1000 },
  ])
  let snap = folder.snapshot()
  let state = createUnreadReplyTrackerState(snap.nodes, snap.turns, true)

  // Adapter emits commentary + text.end WITHOUT turn.start while running=true
  folder.pushAll([
    { t: 'text.delta', id: 'mid', text: 'Let me run a tool', at: 1100 },
    { t: 'text.end', id: 'mid', at: 1150 },
  ])
  snap = folder.snapshot()
  let res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: true, following: false })
  state = res.next
  assert.equal(res.delta, 0, 'turnless text while running must not count before turn settles')

  // Adapter runs a tool, then emits final text, then session goes idle (running=false)
  folder.pushAll([
    { t: 'tool.start', callId: 't1', name: 'Bash', kind: 'run', at: 1200 },
    { t: 'tool.update', callId: 't1', status: 'done', at: 1300 },
    { t: 'text.delta', id: 'fin', text: 'Final answer', at: 1400 },
    { t: 'text.end', id: 'fin', at: 1450 },
  ])
  snap = folder.snapshot()
  res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: false, following: false })
  assert.equal(res.delta, 1, 'only final answer after tool counts once idle')
})

test('following at bottom marks replies seen without incrementing; new user prompt from "you" signals auto-scroll', () => {
  const folder = new TranscriptFolder()
  folder.pushAll([
    { t: 'user', id: 'u1', text: 'Hi', at: 1000 },
    { t: 'turn.start', turn: 1, at: 1010 },
  ])
  let snap = folder.snapshot()
  let state = createUnreadReplyTrackerState(snap.nodes, snap.turns, true)

  // Turn 1 finishes while user IS following at the bottom -> delta 0, marked seen
  folder.pushAll([
    { t: 'text.delta', id: 'a1', text: 'Hello!', at: 1100 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 1200 },
  ])
  snap = folder.snapshot()
  let res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: false, following: true })
  state = res.next
  assert.equal(res.delta, 0)
  assert.equal(res.newTailUser, false)

  // User later scrolls up; turn 1 was already seen, so no phantom unread
  res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: false, following: false })
  state = res.next
  assert.equal(res.delta, 0)

  // New user message from 'you' arrives at tail -> newTailUser = true, delta = 0
  folder.push({ t: 'user', id: 'u2', text: 'Next question', from: 'you', at: 2000 })
  snap = folder.snapshot()
  res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: false, following: false })
  assert.equal(res.newTailUser, true)
  assert.equal(res.delta, 0)
})

test('static guard: OrcaTranscript tracks completed replies via stepUnreadReplies rather than raw node count delta', () => {
  const src = readFileSync(resolve(webDir, 'src/features/orca-chat/OrcaTranscript.tsx'), 'utf8')
  assert.ok(src.includes('stepUnreadReplies('), 'OrcaTranscript must use stepUnreadReplies')
  assert.ok(!src.includes('nodes.length - prevCount.current'), 'OrcaTranscript must not count raw appended TNodes as unread messages')
})
