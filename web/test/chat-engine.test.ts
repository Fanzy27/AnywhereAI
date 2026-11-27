import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CHAT_FOLLOW_REARM_PX,
  createProgrammaticScrollMarks,
  distanceFromBottom,
  isNearBottom,
  nextFollowingEnd,
  readerGestureLeavesEnd,
  shouldShowJumpToLatest,
} from '../src/features/chat/engine/autoscroll.ts'
import { advanceText, arriveText, pacedTextEnd } from '../src/features/chat/engine/reveal.ts'
import { splitStableMarkdownBlocks } from '../src/features/chat/engine/markdownBlocks.ts'
import { buildTurnDiffRollup, cachedToolDiffStats, pairToolEvents } from '../src/features/chat/engine/toolEngine.ts'
import { buildResumeTerminalCommand, shellQuote } from '../src/features/chat/terminalHandoff.ts'
import { foldEvents, latestDockedTodos, TranscriptFolder, type AgentEvent, type ToolNode } from '../src/lib/agentEvents.ts'

test('autoscroll: passive programmatic writes preserve following; wheel up detaches cleanly', () => {
  const atBottom = { scrollTop: 900, scrollHeight: 1500, clientHeight: 600 }
  assert.equal(distanceFromBottom(atBottom), 0)
  assert.equal(isNearBottom(atBottom), true)
  assert.equal(shouldShowJumpToLatest(true, atBottom), false)

  // Wheel up leaves the tail when scrollTop > 0
  assert.equal(readerGestureLeavesEnd({ kind: 'wheel', deltaY: -40, zoom: false }, atBottom), true)
  // Wheel down does not detach
  assert.equal(readerGestureLeavesEnd({ kind: 'wheel', deltaY: 40, zoom: false }, atBottom), false)

  // Detached reader moving down to within 4px re-arms follow
  const nearEnd = { scrollTop: 897, scrollHeight: 1500, clientHeight: 600 }
  assert.equal(distanceFromBottom(nearEnd) <= CHAT_FOLLOW_REARM_PX, true)
  assert.equal(
    nextFollowingEnd({ following: false, programmatic: false, geometry: nearEnd, previousDistanceFromEnd: 60, settling: false }),
    true,
  )
  // Programmatic write while detached does NOT re-arm follow
  assert.equal(
    nextFollowingEnd({ following: false, programmatic: true, geometry: nearEnd, previousDistanceFromEnd: 60, settling: false }),
    false,
  )

  const marks = createProgrammaticScrollMarks()
  marks.mark(900)
  assert.equal(marks.consume(901), true)
  assert.equal(marks.consume(901), false)
})

test('reveal: advances cleanly on Latin word boundaries and CJK character boundaries', () => {
  assert.equal(pacedTextEnd('hello world', 2, true), 5)
  assert.equal(pacedTextEnd('你好世界测试', 2, true), 2)

  let st = arriveText({ source: '', shown: 0, arrivals: [] }, 'hello world', 100)
  st = advanceText(st, 150, 200)
  assert.ok(st.shown > 0 && st.shown <= 'hello world'.length)
  st = advanceText(st, 400, 200)
  assert.equal(st.shown, 'hello world'.length)
  assert.equal(st.arrivals.length, 0)
})

test('markdownBlocks: splits stable prefix blocks and remends unclosed streaming tail fence', () => {
  const streamingMd = 'Paragraph one.\n\n```ts\nconst x = 1\n```\n\n```py\ndef fib(n):'
  const segs = splitStableMarkdownBlocks(streamingMd, true)
  assert.equal(segs.length, 3)
  assert.equal(segs[0]!.settled, true)
  assert.equal(segs[0]!.content, 'Paragraph one.')
  assert.equal(segs[1]!.settled, true)
  assert.equal(segs[1]!.content, '```ts\nconst x = 1\n```')
  assert.equal(segs[2]!.settled, false)
  // remend closes the unterminated code fence on the active tail
  assert.ok(segs[2]!.content.includes('```'), 'tail code fence should be closed by remend')

  // When streaming finishes, all blocks are settled
  const finalSegs = splitStableMarkdownBlocks('Paragraph one.\n\nParagraph two.', false)
  assert.equal(finalSegs.length, 2)
  assert.equal(finalSegs.every((s) => s.settled), true)
})

test('toolEngine: O(1) FIFO + out-of-order id pairing and WeakMap edit rollup', () => {
  const pairs = pairToolEvents([
    { kind: 'call', callId: 'a' },
    { kind: 'call', callId: 'b' },
    { kind: 'result', callId: 'b' },
    { kind: 'result', callId: 'a' },
    { kind: 'result', callId: 'orphan' },
  ])
  assert.equal(pairs.length, 3)
  assert.equal(pairs[0]!.call?.callId, 'a')
  assert.equal(pairs[0]!.result?.callId, 'a')
  assert.equal(pairs[1]!.call?.callId, 'b')
  assert.equal(pairs[1]!.result?.callId, 'b')
  assert.equal(pairs[2]!.call, undefined)
  assert.equal(pairs[2]!.result?.callId, 'orphan')

  const editTool: ToolNode = {
    k: 'tool',
    id: 't1',
    name: 'Edit',
    kind: 'edit',
    status: 'done',
    at: 100,
    turn: 1,
    diff: [
      { path: 'src/app.ts', oldText: 'const a = 1\nconst b = 2', newText: 'const a = 1\nconst b = 3\nconst c = 4' },
    ],
  }
  const s1 = cachedToolDiffStats(editTool)
  const s2 = cachedToolDiffStats(editTool)
  assert.strictEqual(s1, s2, 'WeakMap cache hit returns identical object')
  assert.equal(s1.added, 2)
  assert.equal(s1.removed, 1)

  const rollup = buildTurnDiffRollup([editTool])
  assert.equal(rollup.files.length, 1)
  assert.equal(rollup.files[0]!.path, 'src/app.ts')
  assert.equal(rollup.totalAdded, 2)
  assert.equal(rollup.totalRemoved, 1)
})

test('terminalHandoff: builds shell-safe resume commands for Claude, Codex, and ACP agents', () => {
  assert.equal(shellQuote("it's $(rm -rf /)"), `'it'\\''s $(rm -rf /)'`)

  const claude = buildResumeTerminalCommand({ agentId: 'dev_1:claude', engineRef: 'sess-uuid-1', cwd: "/tmp/my's project" })
  assert.ok(claude)
  assert.equal(claude.command, `cd '/tmp/my'\\''s project' && claude --resume 'sess-uuid-1'`)

  const codex = buildResumeTerminalCommand({ agentId: 'dev_1:codex', engineRef: 'thr_123', cwd: '/repo' })
  assert.ok(codex)
  assert.equal(codex.command, `cd '/repo' && codex resume 'thr_123'`)

  const opencode = buildResumeTerminalCommand({ agentId: 'dev_1:opencode', engineRef: 'oc-9', cwd: '/repo' })
  assert.ok(opencode)
  assert.equal(opencode.command, `cd '/repo' && opencode -s 'oc-9'`)

  const cursor = buildResumeTerminalCommand({ agentId: 'cursor', engineRef: 'cur-1' })
  assert.ok(cursor)
  assert.equal(cursor.command, `cursor-agent --resume 'cur-1'`)

  assert.equal(buildResumeTerminalCommand({ agentId: 'dev_1:dsh', engineRef: 'x' }), null)
})

test('TranscriptFolder: O(1) incremental deltas preserve untouched TNode === references and match foldEvents', () => {
  const folder = new TranscriptFolder()
  const all: AgentEvent[] = []
  const push = (e: AgentEvent) => { all.push(e); folder.push(e); return folder.snapshot() }

  push({ t: 'user', id: 'u1', text: 'Fix bug', at: 100 })
  push({ t: 'turn.start', turn: 1, at: 101 })
  push({ t: 'tool.start', callId: 'c1', name: 'fs_read', kind: 'read', title: 'src/app.ts', at: 102 })
  push({ t: 'tool.update', callId: 'c1', status: 'done', output: 'ok', at: 103 })
  const snap1 = push({ t: 'text.delta', id: 'm1', text: 'Hello ', at: 104 })
  const userRef1 = snap1.nodes[0]
  const toolRef1 = snap1.nodes[1]
  const msgRef1 = snap1.nodes[2]

  // Streaming another delta updates ONLY the tail assistant node — prior nodes keep strict === identity!
  const snap2 = push({ t: 'text.delta', id: 'm1', text: 'world!', at: 105 })
  assert.strictEqual(snap2.nodes[0], userRef1, 'prior user node must retain strict === reference')
  assert.strictEqual(snap2.nodes[1], toolRef1, 'prior tool node must retain strict === reference')
  assert.notStrictEqual(snap2.nodes[2], msgRef1, 'mutated streaming node must receive COW copy')
  assert.equal(snap2.nodes[2]?.k === 'assistant' ? snap2.nodes[2].text : '', 'Hello world!')

  // Sub-agent lane + TodoWrite docked checklist
  push({ t: 'tool.start', callId: 't_todo', name: 'TodoWrite', kind: 'other', input: { todos: [{ content: 'Step 1', status: 'completed' }, { content: 'Step 2', status: 'in_progress' }] }, at: 106 })
  push({ t: 'tool.update', callId: 't_todo', status: 'done', at: 107 })
  push({ t: 'task.start', taskId: 'sub1', toolCallId: 'sub_call', description: 'Check tests', model: 'claude', at: 108 })
  push({ t: 'tool.start', callId: 'sub_call', name: 'Agent', kind: 'other', at: 108 })
  push({ t: 'tool.start', callId: 'child_cmd', name: 'Bash', kind: 'run', title: 'npm test', agentPath: ['sub_call'], at: 109 })
  push({ t: 'tool.update', callId: 'child_cmd', status: 'done', output: 'pass', agentPath: ['sub_call'], at: 110 })
  push({ t: 'tool.update', callId: 'sub_call', status: 'done', at: 111 })
  const finalSnap = push({ t: 'turn.end', turn: 1, reason: 'done', at: 112 })

  // Exact structural equivalence with fresh foldEvents(all)
  assert.deepEqual(finalSnap, foldEvents(all))

  const docked = latestDockedTodos(finalSnap.nodes)
  assert.ok(docked)
  assert.equal(docked.totalCount, 2)
  assert.equal(docked.doneCount, 1)
  assert.equal(docked.activeItem?.text, 'Step 2')
})

