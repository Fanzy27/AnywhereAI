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
import {
  buildTurnDiffRollup,
  cachedToolDiffStats,
  isToolCallFailed,
  pairToolEvents,
  summarizeWorkRunOutcome,
} from '../src/features/chat/engine/toolEngine.ts'
import { buildResumeTerminalCommand, shellQuote, shellQuotePath } from '../src/features/chat/terminalHandoff.ts'
import { terminalHandoffErrorText } from '../src/features/live/errors.ts'
import zhLive from '../src/i18n/zh/live.ts'
import enLive from '../src/i18n/en/live.ts'
import zhWorkbench from '../src/i18n/zh/workbench.ts'
import enWorkbench from '../src/i18n/en/workbench.ts'
import { extractPartialJsonStringField, finalAnswerIds, foldEvents, latestDockedTodos, toolField, toolPartialField, TranscriptFolder, type AgentEvent, type ToolNode } from '../src/lib/agentEvents.ts'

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

test('toolEngine: large whole-file diffs, chained edits, and failed edits produce exact counts without whole-file inflation', () => {
  const baseLines = Array.from({ length: 2_000 }, (_, i) => `export const v${i} = ${i}`)
  const v0 = baseLines.join('\n')
  const v1Lines = baseLines.slice()
  v1Lines[500] = 'export const v500 = 5000'
  const v1 = v1Lines.join('\n')
  const v2Lines = v1Lines.slice()
  v2Lines.splice(1_200, 3) // delete 3 lines
  const v2 = v2Lines.join('\n')

  const edit1: ToolNode = {
    k: 'tool', id: 'e1', name: 'edit_file', kind: 'edit', status: 'done', at: 10, turn: 1,
    diff: [{ path: 'src/large.ts', oldText: v0, newText: v1 }],
  }
  const edit2: ToolNode = {
    k: 'tool', id: 'e2', name: 'edit_file', kind: 'edit', status: 'done', at: 20, turn: 1,
    diff: [{ path: 'src/large.ts', oldText: v1, newText: v2 }],
  }
  // A failed edit call MUST NOT inflate line counts or add untouched files to the rollup
  const failedEdit: ToolNode = {
    k: 'tool', id: 'e3', name: 'Write', kind: 'edit', status: 'failed', at: 30, turn: 1,
    diff: [{ path: 'src/unapplied.ts', oldText: null, newText: baseLines.join('\n') }],
  }
  const stoppedEdit: ToolNode = {
    k: 'tool', id: 'e4', name: 'Write', kind: 'edit', status: 'stopped', at: 40, turn: 1,
    diff: [{ path: 'src/cancelled.ts', oldText: null, newText: 'should not count\n'.repeat(500) }],
  }
  // An edit followed by an exact revert produces 0 net change and is omitted
  const rev1: ToolNode = {
    k: 'tool', id: 'r1', name: 'edit_file', kind: 'edit', status: 'done', at: 50, turn: 1,
    diff: [{ path: 'src/reverted.ts', oldText: 'a\nb', newText: 'a\nc' }],
  }
  const rev2: ToolNode = {
    k: 'tool', id: 'r2', name: 'edit_file', kind: 'edit', status: 'done', at: 60, turn: 1,
    diff: [{ path: 'src/reverted.ts', oldText: 'a\nc', newText: 'a\nb' }],
  }

  const rollup = buildTurnDiffRollup([edit1, edit2, failedEdit, stoppedEdit, rev1, rev2])
  assert.equal(rollup.files.length, 1, 'only src/large.ts actually changed')
  assert.equal(rollup.files[0]!.path, 'src/large.ts')
  assert.equal(rollup.totalAdded, 1, 'must report +1 (not +2000 or +3997)')
  assert.equal(rollup.totalRemoved, 4, 'must report -4 (1 replaced + 3 deleted)')
})

test('toolEngine: summarizeWorkRunOutcome separates partial tool errors from whole-run failure', () => {
  assert.equal(isToolCallFailed({ status: 'running', exitCode: 1 }), false)
  assert.equal(isToolCallFailed({ status: 'done', exitCode: 0 }), false)
  assert.equal(isToolCallFailed({ status: 'done', exitCode: 1 }), true)
  assert.equal(isToolCallFailed({ status: 'failed' }), true)
  assert.equal(isToolCallFailed({ status: 'stopped' }), false)

  // All succeeded
  assert.deepEqual(
    summarizeWorkRunOutcome([{ status: 'done' }, { status: 'done', exitCode: 0 }]),
    { toolTotal: 2, failedCount: 0, allFailed: false, partialFailed: false },
  )
  // 1 error out of 96 tools (or 10 out of 96) is partialFailed, NOT allFailed
  const mixed = [
    ...Array.from({ length: 86 }, () => ({ status: 'done' as const, exitCode: 0 })),
    ...Array.from({ length: 6 }, () => ({ status: 'done' as const, exitCode: 1 })),
    ...Array.from({ length: 4 }, () => ({ status: 'failed' as const })),
  ]
  assert.deepEqual(
    summarizeWorkRunOutcome(mixed),
    { toolTotal: 96, failedCount: 10, allFailed: false, partialFailed: true },
  )
  // Every tool failed -> allFailed
  assert.deepEqual(
    summarizeWorkRunOutcome([{ status: 'failed' }, { status: 'done', exitCode: 2 }]),
    { toolTotal: 2, failedCount: 2, allFailed: true, partialFailed: false },
  )
})

test('terminalHandoff: builds shell-safe resume commands for Claude, Codex, Antigravity, and ACP agents', () => {
  assert.equal(shellQuote("it's $(rm -rf /)"), `'it'\\''s $(rm -rf /)'`)
  assert.equal(shellQuotePath('~'), '"$HOME"')
  assert.equal(shellQuotePath("~/my's workspace"), `"$HOME"/'my'\\''s workspace'`)

  const claude = buildResumeTerminalCommand({ agentId: 'dev_1:claude', engineRef: 'sess-uuid-1', cwd: "/tmp/my's project" })
  assert.ok(claude)
  assert.equal(claude.command, `cd '/tmp/my'\\''s project' && claude --resume 'sess-uuid-1'`)

  const codex = buildResumeTerminalCommand({ agentId: 'dev_1:codex', engineRef: 'thr_123', cwd: '/repo' })
  assert.ok(codex)
  assert.equal(codex.command, `cd '/repo' && codex resume 'thr_123'`)

  const agyA = buildResumeTerminalCommand({ agentId: 'dev_1:antigravity', engineRef: 'conv-aaa-111', cwd: '/work/proj-a' })
  const agyB = buildResumeTerminalCommand({ agentId: 'dev_1:antigravity', engineRef: 'conv-bbb-222', cwd: '/work/proj-b' })
  assert.ok(agyA && agyB)
  assert.equal(agyA.command, `cd '/work/proj-a' && agy --conversation 'conv-aaa-111'`)
  assert.equal(agyB.command, `cd '/work/proj-b' && agy --conversation 'conv-bbb-222'`)
  assert.equal(agyA.prepareOnDevice, true)
  assert.equal(agyA.label, 'Fork in Antigravity CLI')
  assert.equal(agyA.previewCommand, `cd '/work/proj-a' && agy --conversation <fork>`)
  assert.equal(agyA.fallbackCommand, `cd '/work/proj-a' && agy`)
  assert.notEqual(agyA.command, agyB.command)

  const agyBare = buildResumeTerminalCommand({ agentId: 'dev_1:antigravity', cwd: '/work/proj-a' })
  assert.ok(agyBare)
  assert.equal(agyBare.command, `cd '/work/proj-a' && agy`)
  assert.equal(agyBare.prepareOnDevice, undefined)
  assert.equal(agyBare.label, 'Open Antigravity CLI')

  const agyCustom = buildResumeTerminalCommand({
    agentId: 'dev_1:antigravity-canary',
    agentName: 'Antigravity Canary',
    dialect: 'antigravity',
    engineRef: 'conv-canary-1',
    cwd: '/work/proj-c',
    resumeCommand: '/opt/agy-canary/agy --conversation {{sessionId}}',
  })
  assert.ok(agyCustom)
  assert.equal(agyCustom.prepareOnDevice, true)
  assert.equal(agyCustom.label, 'Fork in Antigravity Canary CLI')
  assert.equal(agyCustom.previewCommand, `cd '/work/proj-c' && /opt/agy-canary/agy --conversation <fork>`)
  assert.equal(agyCustom.fallbackCommand, `cd '/work/proj-c' && /opt/agy-canary/agy`)

  const agyTilde = buildResumeTerminalCommand({ agentId: 'dev_1:antigravity', engineRef: 'conv-ccc-333', cwd: '~/projects/demo' })
  assert.ok(agyTilde)
  assert.equal(agyTilde.command, `cd "$HOME"/'projects/demo' && agy --conversation 'conv-ccc-333'`)
  assert.equal(agyTilde.prepareOnDevice, true)

  const gemini = buildResumeTerminalCommand({ agentId: 'dev_1:gemini', engineRef: 'gem-1', cwd: '/repo' })
  assert.ok(gemini)
  assert.equal(gemini.command, `cd '/repo' && gemini --resume 'gem-1'`)

  const opencode = buildResumeTerminalCommand({ agentId: 'dev_1:opencode', engineRef: 'oc-9', cwd: '/repo' })
  assert.ok(opencode)
  assert.equal(opencode.command, `cd '/repo' && opencode -s 'oc-9'`)

  const cursor = buildResumeTerminalCommand({ agentId: 'cursor', engineRef: 'cur-1' })
  assert.ok(cursor)
  assert.equal(cursor.command, `cursor-agent --resume 'cur-1'`)

  assert.equal(buildResumeTerminalCommand({ agentId: 'dev_1:qoder', cwd: '/repo' })?.command, `cd '/repo' && qodercli`)
  assert.equal(buildResumeTerminalCommand({ agentId: 'dev_1:minimax-code', cwd: '/repo' })?.command, `cd '/repo' && mcode`)
  assert.equal(buildResumeTerminalCommand({ agentId: 'dev_1:mistral-vibe', cwd: '/repo' })?.command, `cd '/repo' && vibe`)
  assert.equal(buildResumeTerminalCommand({ agentId: 'dev_1:junie', cwd: '/repo' })?.command, `cd '/repo' && junie`)
  assert.equal(buildResumeTerminalCommand({ agentId: 'dev_1:iflow', cwd: '/repo' })?.command, `cd '/repo' && iflow`)

  assert.equal(buildResumeTerminalCommand({ agentId: 'dev_1:dsh', engineRef: 'x' }), null)
})

test('terminalHandoffErrorText: translates legacy Hub 404 no such route, outdated DeviceNode, and CLI/runtime errors cleanly', () => {
  const makeT = (dict: Record<string, string>) => (k: string, vars?: Record<string, string | number>) => {
    let v = dict[k] ?? k
    if (vars) for (const [vk, vv] of Object.entries(vars)) v = v.replaceAll(`{${vk}}`, String(vv))
    return v
  }
  const zhDict: Record<string, string> = { ...zhLive, ...zhWorkbench }
  const enDict: Record<string, string> = { ...enLive, ...enWorkbench }
  const tZh = makeT(zhDict)
  const tEn = makeT(enDict)

  // Legacy Hub (< 0.2.0-dev.4) Fastify 404 `{ code: 'E_NOT_FOUND', message: 'no such route' }`
  const oldHubZh = terminalHandoffErrorText(tZh, { code: 'E_NOT_FOUND', message: 'no such route', status: 404 })
  const oldHubEn = terminalHandoffErrorText(tEn, { code: 'E_NOT_FOUND', message: 'no such route', status: 404 })
  assert.equal(oldHubZh, zhWorkbench['insp.terminal.handoffErrHubOutdated'])
  assert.equal(oldHubEn, enWorkbench['insp.terminal.handoffErrHubOutdated'])
  assert.ok(!oldHubZh.includes('no such route'))

  // Structured `no_such_route` & bare reverse-proxy `HTTP 404`
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_NOT_FOUND', message: 'missing', details: { reason: 'no_such_route' } }),
    zhWorkbench['insp.terminal.handoffErrHubOutdated'],
  )
  assert.equal(
    terminalHandoffErrorText(tEn, { code: 'E_NOT_FOUND', message: 'HTTP 404', status: 404 }),
    enWorkbench['insp.terminal.handoffErrHubOutdated'],
  )

  // Outdated DeviceNode lacking `node.session.prepare_terminal_handoff` (codec / link / runtime variants)
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_UNSUPPORTED_METHOD', message: 'unknown method', details: { method: 'node.session.prepare_terminal_handoff' } }),
    zhWorkbench['insp.terminal.handoffErrNodeOutdated'],
  )
  assert.equal(
    terminalHandoffErrorText(tEn, { code: 'E_UNSUPPORTED_METHOD', message: 'not handled by this node', details: { method: 'node.session.prepare_terminal_handoff' } }),
    enWorkbench['insp.terminal.handoffErrNodeOutdated'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_UNSUPPORTED_METHOD', message: 'this runtime does not require device-side terminal handoff preparation' }),
    zhWorkbench['insp.terminal.handoffErrNodeOutdated'],
  )

  // CLI / runtime specific codes
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_FORK_UNSUPPORTED', message: 'Antigravity CLI does not support session/fork' }),
    zhWorkbench['insp.terminal.handoffErrForkUnsupported'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_NO_ENGINE_REF', message: 'session has no engine conversation yet' }),
    zhWorkbench['insp.terminal.handoffErrNoConversation'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_DEVICE_OFFLINE', message: 'session device is offline' }),
    zhWorkbench['insp.terminal.handoffErrOffline'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_TIMEOUT', message: 'request timed out' }),
    zhWorkbench['insp.terminal.handoffErrTimeout'],
  )

  // Forbidden & archived distinctions
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_FORBIDDEN', message: 'the session is archived' }),
    zhLive['live.err.E_SESSION_ARCHIVED'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_FORBIDDEN', message: 'isolated Bot sessions cannot be handed off to personal CLI' }),
    zhWorkbench['insp.terminal.handoffErrBotForbidden'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_FORBIDDEN', message: 'bot token is not allowed on this endpoint' }),
    zhLive['live.err.E_FORBIDDEN'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_FORBIDDEN', message: 'write scope required' }),
    zhLive['live.err.E_FORBIDDEN'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_CONFLICT', message: 'the session is archived', details: { reason: 'session_archived' } }),
    zhLive['live.err.E_SESSION_ARCHIVED'],
  )

  // Genuine 404s (missing session, device, conversation, or structured details) must NOT be misclassified as old Hub
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_SESSION_NOT_FOUND', message: 'session not found', status: 404 }),
    zhLive['live.err.E_SESSION_NOT_FOUND'],
  )
  assert.equal(
    terminalHandoffErrorText(tEn, { code: 'E_SESSION_NOT_FOUND', message: 'unknown session', status: 404, details: { sessionId: 'ses_1' } }),
    enLive['live.err.E_SESSION_NOT_FOUND'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_NOT_FOUND', message: 'not found', status: 404 }),
    zhLive['live.err.E_NOT_FOUND'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_NOT_FOUND', message: 'HTTP 404', status: 404, details: { reason: 'device_not_found' } }),
    zhLive['live.err.notFound.device'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_NOT_FOUND', message: 'Antigravity conversation conv-1 was not found on disk' }),
    zhWorkbench['insp.terminal.handoffErrConversationMissing'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_NOT_FOUND', message: 'Forked conversation conv-2 disappeared during export' }),
    zhWorkbench['insp.terminal.handoffErrConversationMissing'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_NOT_FOUND', message: 'unknown device' }),
    zhLive['live.err.notFound.device'],
  )

  // CLI auth vs Hub token auth
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_UNAUTHENTICATED', message: 'Antigravity CLI authentication required' }),
    zhWorkbench['insp.terminal.handoffErrCliAuth'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_UNAUTHENTICATED', message: 'invalid token' }),
    zhLive['live.err.E_UNAUTHENTICATED'],
  )

  // Internal export concurrency / ACP RPC timeout / missing binary (without false positives on generic `... not found`)
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_INTERNAL', message: 'Antigravity conversation files were modified concurrently while exporting; retry handoff' }),
    zhWorkbench['insp.terminal.handoffErrBusy'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_INTERNAL', message: 'ACP request "session/fork" timed out after 30000 ms' }),
    zhWorkbench['insp.terminal.handoffErrTimeout'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_INTERNAL', message: 'agy: not found on devcloud' }),
    zhWorkbench['insp.terminal.handoffErrCliMissing'],
  )
  assert.equal(
    terminalHandoffErrorText(tEn, { code: 'E_INTERNAL', message: 'agy: not found on My Dev Box' }),
    enWorkbench['insp.terminal.handoffErrCliMissing'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_INTERNAL', message: '/usr/local/bin/agy: not found' }),
    zhWorkbench['insp.terminal.handoffErrCliMissing'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_INTERNAL', message: 'C:\\Program Files\\Antigravity\\agy.exe: not found' }),
    zhWorkbench['insp.terminal.handoffErrCliMissing'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_INTERNAL', message: 'spawn agy ENOENT' }),
    zhWorkbench['insp.terminal.handoffErrCliMissing'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_INTERNAL', message: 'Remote Antigravity CLI export failed: file not found' }),
    zhLive['live.err.E_INTERNAL'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_INTERNAL', message: 'config.json not found' }),
    zhLive['live.err.E_INTERNAL'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_INTERNAL', message: 'method not found' }),
    zhLive['live.err.E_INTERNAL'],
  )
  assert.equal(
    terminalHandoffErrorText(tZh, { code: 'E_INTERNAL', message: 'unexpected crash' }),
    zhLive['live.err.E_INTERNAL'],
  )

  // Malformed 200 / HTML proxy response parsed by Zod must never leak raw ZodError JSON
  const zodErr = Object.assign(new Error('[{"code":"invalid_type","expected":"object","path":[],"message":"Invalid input"}]'), {
    name: 'ZodError',
    issues: [{ code: 'invalid_type', path: [], message: 'Invalid input' }],
  })
  assert.equal(terminalHandoffErrorText(tZh, zodErr), zhLive['live.err.E_INTERNAL'])
  assert.equal(terminalHandoffErrorText(tEn, zodErr), enLive['live.err.E_INTERNAL'])

  // Plain Error & unknown fallbacks
  assert.equal(terminalHandoffErrorText(tZh, new Error('no such route')), zhWorkbench['insp.terminal.handoffErrHubOutdated'])
  assert.equal(terminalHandoffErrorText(tZh, new Error('boom')), 'boom')
  assert.equal(terminalHandoffErrorText(tZh, null), zhLive['live.err.E_INTERNAL'])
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

test('extractPartialJsonStringField & toolPartialField: extracts streaming Shell command cleanly without matching nested keys', () => {
  const streamingRaw = '{"command":"node - <<\'EOF\'\\nconst a = \\"hi\\"\\nconsole.log(a)'
  assert.equal(
    extractPartialJsonStringField(streamingRaw, 'command', 'cmd'),
    "node - <<'EOF'\nconst a = \"hi\"\nconsole.log(a)",
  )

  // Key mention inside another string value must NOT be mistaken for a top-level field
  const nestedRaw = '{"description":"run \\"command\\": \\"wrong\\"","command":"echo right'
  assert.equal(extractPartialJsonStringField(nestedRaw, 'command', 'cmd'), 'echo right')

  const partialTool: ToolNode = {
    k: 'tool',
    id: 'tu_stream',
    name: 'Bash',
    kind: 'run',
    input: streamingRaw,
    inputPartial: true,
    status: 'running',
    at: 1,
    turn: 1,
  }
  assert.equal(toolField(partialTool, 'command', 'cmd'), undefined, 'toolField keeps returning undefined while inputPartial is true')
  assert.equal(
    toolPartialField(partialTool, 'command', 'cmd'),
    "node - <<'EOF'\nconst a = \"hi\"\nconsole.log(a)",
    'toolPartialField surfaces decoded command while streaming',
  )

  // Once ended (inputPartial: false), even an incomplete/aborted raw JSON string resolves to the extracted command
  const abortedTool: ToolNode = { ...partialTool, status: 'failed', inputPartial: false }
  assert.equal(
    toolField(abortedTool, 'command', 'cmd'),
    "node - <<'EOF'\nconst a = \"hi\"\nconsole.log(a)",
  )
})

test('FlatFolder: post-gap orphaned text_delta + turn.end never corrupts an earlier turn duration or hijacks its finalAnswerId', () => {
  const t4pm = 1_700_000_000_000
  const t7pm = t4pm + 145 * 60_000 + 14_000
  const events: AgentEvent[] = [
    { t: 'user', id: 'u4pm', text: '那你可以给项目总管发任务吗', at: t4pm },
    { t: 'turn.start', turn: 1, at: t4pm + 100 },
    { t: 'text.delta', id: 'm4pm', text: '可以，我可以通过 project_dispatch 转发给项目管家。', at: t4pm + 2_000 },
    { t: 'turn.end', turn: 1, reason: 'done', at: t4pm + 8_000 },
    // Simulated post-gap mid-turn tail arriving 145m14s later WITHOUT turn.start!
    { t: 'text.delta', id: 'm7pm', text: '已记进项目待办：手机端会话列表里“运行中”不明显', at: t7pm - 5_000 },
    { t: 'turn.end', turn: 42, reason: 'done', at: t7pm },
  ]
  const tr = foldEvents(events)
  // Turn 1 MUST keep its real 8-second duration and its real final answer
  assert.equal(tr.turns[1]!.startedAt, t4pm + 100)
  assert.equal(tr.turns[1]!.endedAt, t4pm + 8_000, 'turn 1 endedAt must never be overwritten by a post-gap turn.end hours later')
  const assistants = tr.nodes.filter((n) => n.k === 'assistant')
  assert.equal(assistants.length, 2)
  assert.equal(assistants[0]!.turn, 1)
  assert.notEqual(assistants[1]!.turn, 1, 'orphaned post-gap reply must be isolated into a separate turn')
  const orphanMeta = tr.turns[assistants[1]!.turn]!
  assert.ok(orphanMeta && orphanMeta.endedAt! - orphanMeta.startedAt <= 10_000, 'orphan turn duration must stay bounded to its own timestamps')
  const tails = finalAnswerIds(tr.nodes, tr.turns)
  assert.equal(tails.get(1), assistants[0]!.id, 'turn 1 real reply must remain its finalAnswerId')
  assert.equal(tails.get(assistants[1]!.turn), assistants[1]!.id)

  // Standalone receipt message appended after a completed turn must NOT merge into turn 1 or hide its answer
  const withReceipt = foldEvents([
    ...events.slice(0, 4),
    { t: 'message', id: 'receipt:req_1', role: 'agent', text: 'child session completed', at: t4pm + 60_000 },
  ])
  const rAssistants = withReceipt.nodes.filter((n) => n.k === 'assistant')
  assert.equal(rAssistants[0]!.turn, 1)
  assert.notEqual(rAssistants[1]!.turn, 1, 'standalone dispatch receipt must not attach to the previous completed turn')
  assert.equal(finalAnswerIds(withReceipt.nodes, withReceipt.turns).get(1), rAssistants[0]!.id)

  // Regression: a subsequent turn.start whose wire turn number (`turn: 2`) equals the synthetic turn slot
  // previously assigned to a standalone receipt message MUST allocate a fresh turn slot so the receipt
  // above NEVER flips back to "running / thinking" or loses its standalone visibility.
  const receiptThenNextTurnRunning = foldEvents([
    ...events.slice(0, 4), // turn 1 done
    { t: 'message', id: 'receipt:req_2', role: 'agent', text: '只读核查已完成', executedOn: { deviceId: 'dev_mac', summary: 'antigravity: done' }, at: t4pm + 60_000 },
    { t: 'user', id: 'u2', text: '你怎么实现的定时任务，用你的工具吗', at: t4pm + 120_000 },
    { t: 'turn.start', turn: 2, at: t4pm + 120_100 },
    { t: 'thought.delta', id: 'th2', text: '检查定时任务实现…', at: t4pm + 120_500 },
  ])
  const receiptNode = receiptThenNextTurnRunning.nodes.find((n) => n.k === 'assistant' && n.id === 'receipt:req_2')!
  const thoughtNode = receiptThenNextTurnRunning.nodes.find((n) => n.k === 'thought')!
  assert.equal(receiptNode.turn, 2)
  assert.equal(receiptThenNextTurnRunning.turns[receiptNode.turn], undefined, 'receipt slot must stay turnless (never hijacked by next turn.start)')
  assert.notEqual(thoughtNode.turn, receiptNode.turn, 'next turn.start must allocate a fresh non-colliding turn number')
  assert.equal(receiptThenNextTurnRunning.turns[thoughtNode.turn]?.endedAt, undefined)
  assert.equal(receiptThenNextTurnRunning.turns[1]?.endedAt, t4pm + 8_000)

  // Closing that remapped turn with wire `turn.end(turn: 2)` must close the active remapped turn without touching receipt or turn 1
  const receiptThenNextTurnDone = foldEvents([
    ...events.slice(0, 4),
    { t: 'message', id: 'receipt:req_2', role: 'agent', text: '只读核查已完成', executedOn: { deviceId: 'dev_mac', summary: 'antigravity: done' }, at: t4pm + 60_000 },
    { t: 'user', id: 'u2', text: '你怎么实现的定时任务，用你的工具吗', at: t4pm + 120_000 },
    { t: 'turn.start', turn: 2, at: t4pm + 120_100 },
    { t: 'text.delta', id: 'm2', text: '用的是原生 schedule。', at: t4pm + 125_000 },
    { t: 'turn.end', turn: 2, reason: 'done', at: t4pm + 128_000 },
  ])
  const doneReceipt = receiptThenNextTurnDone.nodes.find((n) => n.k === 'assistant' && n.id === 'receipt:req_2')!
  const doneReply2 = receiptThenNextTurnDone.nodes.find((n) => n.k === 'assistant' && n.text.includes('用的是原生 schedule'))!
  assert.equal(receiptThenNextTurnDone.turns[doneReceipt.turn], undefined)
  assert.equal(receiptThenNextTurnDone.turns[doneReply2.turn]?.endedAt, t4pm + 128_000)

  // Engine restart resetting wire turn number back to `turn: 1` must never overwrite completed turn 1
  const restartResetTurn = foldEvents([
    ...events.slice(0, 4), // turn 1 done
    { t: 'user', id: 'u_restart', text: '重启后继续', at: t4pm + 200_000 },
    { t: 'turn.start', turn: 1, at: t4pm + 200_100 },
    { t: 'thought.delta', id: 'th_restart', text: '重新检查…', at: t4pm + 200_200 },
  ])
  assert.equal(restartResetTurn.turns[1]?.endedAt, t4pm + 8_000, 'completed turn 1 must never flip back to running on turn counter reset')
  const restartThought = restartResetTurn.nodes.find((n) => n.k === 'thought')!
  assert.notEqual(restartThought.turn, 1)
  assert.equal(restartResetTurn.turns[restartThought.turn]?.endedAt, undefined)
})

