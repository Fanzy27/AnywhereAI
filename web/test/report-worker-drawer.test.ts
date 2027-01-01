import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

async function loadBundle() {
  const out = await build({
    stdin: {
      contents: `
        export * as workerHistory from './src/lib/api/workerHistory.ts'
        export { loadProtocol } from './src/lib/api/protocol.ts'
        export { projectAll } from './src/lib/api/timeline.ts'
        export { foldEvents } from './src/lib/agentEvents.ts'
      `,
      resolveDir: webRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<{
    workerHistory: typeof import('../src/lib/api/workerHistory.ts')
    loadProtocol: typeof import('../src/lib/api/protocol.ts').loadProtocol
    projectAll: typeof import('../src/lib/api/timeline.ts').projectAll
    foldEvents: typeof import('../src/lib/agentEvents.ts').foldEvents
  }>
}

function makeMockHub(
  sessionId: string,
  allEvents: any[],
  opts: {
    turnCount?: number
    failHistoryBefore?: Set<number>
    requests?: Array<{ path: string; query?: Record<string, unknown> }>
  } = {},
) {
  const sorted = allEvents.slice().sort((a, b) => a.seq - b.seq)
  const lastSeq = sorted.length > 0 ? sorted[sorted.length - 1]!.seq : 0
  return {
    async get<T = unknown>(path: string, reqOpts?: { query?: Record<string, unknown> }): Promise<T> {
      opts.requests?.push({ path, query: reqOpts?.query })
      if (path.endsWith('/snapshot')) {
        const limit = Number(reqOpts?.query?.limit ?? 100)
        const slice = sorted.slice(-limit)
        const hasMoreBefore = sorted.length > slice.length
        return {
          session: {
            id: sessionId,
            agentId: 'ag_reporter',
            title: '每日报告工作会话 · 2026-12-02',
            state: 'archived',
            startedBy: 'device',
            writes: true,
            turnCount: opts.turnCount ?? 3,
            createdAt: 1_796_140_000_000,
            lastAt: 1_796_220_000_000,
            lastSeq,
          },
          asOfSeq: lastSeq,
          cursor: `seq:${lastSeq}`,
          events: slice,
          // Strictly matches `SnapshotResponseSchema` (`hasMoreBefore`, NO `hasMore` field).
          hasMoreBefore,
          oldestOrderSeq: slice[0]?.seq ?? null,
          pendingRequests: [],
          serverTime: 1_796_220_001_000,
        } as T
      }
      if (path.endsWith('/history')) {
        const before = Number(reqOpts?.query?.beforeOrderSeq ?? 0)
        const limit = Number(reqOpts?.query?.limit ?? 100)
        if (opts.failHistoryBefore?.has(before)) {
          throw new Error(`simulated transient failure at beforeOrderSeq=${before}`)
        }
        const older = sorted.filter((e) => e.seq < before)
        const slice = older.slice(-limit)
        const hasMore = older.length > slice.length
        return {
          sessionId,
          events: slice,
          hasMore,
          nextBeforeOrderSeq: hasMore ? (slice[0]?.seq ?? null) : null,
          cursorAdvance: 'none',
        } as T
      }
      throw new Error(`unexpected path: ${path}`)
    },
  }
}

test('loadWorkerSessionTrace recovers all 3 turns and full tool/thought steps across snapshot + parallel history pages', async () => {
  const { workerHistory, loadProtocol, projectAll, foldEvents } = await loadBundle()
  const protocol = await loadProtocol()
  const sid = 'ses_daily_2026_12_02'
  let seq = 0
  const baseAt = 1_796_140_000_000
  const ev = (kind: string, extra: Record<string, unknown> = {}) => {
    seq++
    return {
      sessionId: sid,
      seq,
      kind,
      agentPath: [],
      receivedAt: baseAt + seq * 100,
      ...extra,
    }
  }

  // Build a realistic 3-turn daily report session (~1,320 raw events) where the final 200-event tail
  // would slice right inside turn 3's final thought ("high|lights 2-5.") and hide turns 1-2 + earlier tools.
  const allEvents: any[] = []

  // Turn 1: Morning brief (read board + report_deliver)
  allEvents.push(ev('user_message', { input: 'Morning brief trigger', inputId: 'u1', origin: { kind: 'automation', source: 'report_runner' }, evidence: 'acknowledged' }))
  allEvents.push(ev('turn_started', { turn: 1 }))
  for (let i = 0; i < 120; i++) allEvents.push(ev('reasoning', { content: { kind: 'text', text: 'm' }, messageId: 'th1' }))
  allEvents.push(ev('tool_call_started', { callId: 'c1_board', tool: 'chief_board', toolKind: 'read' }))
  allEvents.push(ev('tool_call_ended', { callId: 'c1_board', result: 'ok', content: [{ type: 'text', text: 'board ok' }] }))
  allEvents.push(ev('tool_call_started', { callId: 'c1_deliver', tool: 'report_deliver', toolKind: 'other' }))
  allEvents.push(ev('tool_call_ended', { callId: 'c1_deliver', result: 'ok', content: [{ type: 'text', text: 'delivered morning' }] }))
  allEvents.push(ev('text_delta', { text: '晨间简报已交付。', messageId: 'm1' }))
  allEvents.push(ev('turn_ended', { turn: 1, outcome: { kind: 'completed' } }))

  // Turn 2: Daily digest (list sessions + edit journal + report_deliver)
  allEvents.push(ev('user_message', { input: 'Daily digest trigger', inputId: 'u2', origin: { kind: 'automation', source: 'report_runner' }, evidence: 'acknowledged' }))
  allEvents.push(ev('turn_started', { turn: 2 }))
  for (let i = 0; i < 450; i++) allEvents.push(ev('reasoning', { content: { kind: 'text', text: 'd' }, messageId: 'th2' }))
  allEvents.push(ev('tool_call_started', { callId: 'c2_sessions', tool: 'session_list', toolKind: 'read' }))
  allEvents.push(ev('tool_call_ended', { callId: 'c2_sessions', result: 'ok', content: [{ type: 'text', text: 'sessions' }] }))
  allEvents.push(ev('tool_call_started', { callId: 'c2_journal', tool: 'Edit', toolKind: 'edit', input: JSON.stringify({ path: 'journal/2026-12-02.md' }) }))
  allEvents.push(ev('tool_call_ended', { callId: 'c2_journal', result: 'ok', content: [{ type: 'text', text: 'edited journal' }] }))
  allEvents.push(ev('tool_call_started', { callId: 'c2_deliver', tool: 'report_deliver', toolKind: 'other' }))
  allEvents.push(ev('tool_call_ended', { callId: 'c2_deliver', result: 'ok', content: [{ type: 'text', text: 'delivered digest' }] }))
  allEvents.push(ev('text_delta', { text: '每日日报已整理完毕。', messageId: 'm2' }))
  allEvents.push(ev('turn_ended', { turn: 2, outcome: { kind: 'completed' } }))

  // Turn 3: Evening wrap-up (read/edit journal + edit project doc + long thought + final report_deliver)
  allEvents.push(ev('user_message', { input: 'Evening brief trigger', inputId: 'u3', origin: { kind: 'automation', source: 'report_runner' }, evidence: 'acknowledged' }))
  allEvents.push(ev('turn_started', { turn: 3 }))
  allEvents.push(ev('tool_call_started', { callId: 'c3_read_journal', tool: 'Read', toolKind: 'read', input: JSON.stringify({ path: 'journal/2026-12-02.md' }) }))
  allEvents.push(ev('tool_call_ended', { callId: 'c3_read_journal', result: 'ok', content: [{ type: 'text', text: 'journal content' }] }))
  allEvents.push(ev('tool_call_started', { callId: 'c3_edit_journal', tool: 'Edit', toolKind: 'edit', input: JSON.stringify({ path: 'journal/2026-12-02.md' }) }))
  allEvents.push(ev('tool_call_ended', { callId: 'c3_edit_journal', result: 'ok', content: [{ type: 'text', text: 'updated journal' }] }))
  allEvents.push(ev('tool_call_started', { callId: 'c3_edit_proj', tool: 'Edit', toolKind: 'edit', input: JSON.stringify({ path: 'projects/AnywhereAI.md' }) }))
  allEvents.push(ev('tool_call_ended', { callId: 'c3_edit_proj', result: 'ok', content: [{ type: 'text', text: 'updated project' }] }))
  for (let i = 0; i < 520; i++) allEvents.push(ev('reasoning', { content: { kind: 'text', text: 't' }, messageId: 'th3a' }))
  allEvents.push(ev('reasoning', { content: { kind: 'text', text: 'high' }, messageId: 'th3b' }))
  allEvents.push(ev('reasoning', { content: { kind: 'text', text: 'lights 2-5. follow_ups.\nDeliver.' }, messageId: 'th3b' }))
  for (let i = 0; i < 180; i++) allEvents.push(ev('reasoning', { content: { kind: 'text', text: '.' }, messageId: 'th3b' }))
  allEvents.push(ev('tool_call_started', { callId: 'c3_deliver', tool: 'report_deliver', toolKind: 'other' }))
  allEvents.push(ev('tool_call_ended', { callId: 'c3_deliver', result: 'ok', content: [{ type: 'text', text: 'delivered evening' }] }))
  allEvents.push(ev('text_delta', { text: '晚间收尾已处理完毕。', messageId: 'm3' }))
  allEvents.push(ev('turn_ended', { turn: 3, outcome: { kind: 'completed' } }))
  allEvents.push(ev('state_changed', { state: 'archived' }))

  const requests: Array<{ path: string; query?: Record<string, unknown> }> = []
  const hub = makeMockHub(sid, allEvents, { turnCount: 3, requests })

  const trace = await workerHistory.loadWorkerSessionTrace(hub, protocol, sid)

  assert.equal(requests[0]?.path, `/api/v1/sessions/${sid}/snapshot`)
  assert.equal(requests[0]?.query?.limit, workerHistory.WORKER_PAGE_LIMIT)
  assert.equal(trace.events.length, allEvents.length, 'must recover every raw event back to seq 1')
  assert.equal(trace.hasMore, false)
  assert.equal(trace.oldestSeq, 1)

  const folded = foldEvents(projectAll(protocol, trace.events).events)
  assert.deepEqual(Object.keys(folded.turns).map(Number).sort((a, b) => a - b), [1, 2, 3], 'all 3 turns must be present')
  const toolNodes = folded.nodes.filter((n) => n.k === 'tool')
  assert.equal(toolNodes.length, 9, 'all 9 tool calls across all 3 turns must render (not just report_deliver)')
  const turn3Tools = toolNodes.filter((n) => n.turn === 3)
  assert.equal(turn3Tools.length, 4, 'turn 3 must include Read, 2 Edits, and report_deliver')
  const thoughts = folded.nodes.filter((n) => n.k === 'thought')
  assert.ok(thoughts.some((n) => n.text.includes('highlights 2-5.')), 'thought text must not be sliced mid-word')
})

test('loadWorkerSessionTrace handles sparse non-contiguous seqs via sequential fallback without duplicates', async () => {
  const { workerHistory, loadProtocol } = await loadBundle()
  const protocol = await loadProtocol()
  const sid = 'ses_sparse_worker'
  // Sparse seq numbers (step = 3, e.g. 3, 6, 9, ... 90) so parallel speculative cursors don't align contiguously.
  const allEvents = Array.from({ length: 30 }, (_, idx) => {
    const seq = (idx + 1) * 3
    if (idx === 0) {
      return { sessionId: sid, seq, kind: 'user_message', input: 'start', inputId: 'u1', agentPath: [], receivedAt: 1000 + seq, evidence: 'acknowledged' }
    }
    if (idx === 1) return { sessionId: sid, seq, kind: 'turn_started', turn: 1, agentPath: [], receivedAt: 1000 + seq }
    if (idx === 29) return { sessionId: sid, seq, kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' }, agentPath: [], receivedAt: 1000 + seq }
    return { sessionId: sid, seq, kind: 'reasoning', content: { kind: 'text', text: `s${seq} ` }, messageId: 'th', agentPath: [], receivedAt: 1000 + seq }
  })

  const hub = makeMockHub(sid, allEvents, { turnCount: 1 })
  const trace = await workerHistory.loadWorkerSessionTrace(hub, protocol, sid, { pageLimit: 5, maxPages: 20 })

  assert.equal(trace.events.length, allEvents.length)
  assert.deepEqual(trace.events.map((e) => e.seq), allEvents.map((e) => e.seq))
  assert.equal(trace.hasMore, false)
  assert.equal(trace.oldestSeq, 3)
})

test('loadWorkerSessionTrace preserves loaded events on transient error and loadOlderWorkerHistory resumes cleanly', async () => {
  const { workerHistory, loadProtocol } = await loadBundle()
  const protocol = await loadProtocol()
  const sid = 'ses_retry_worker'
  const allEvents = Array.from({ length: 25 }, (_, idx) => {
    const seq = idx + 1
    if (seq === 1) return { sessionId: sid, seq, kind: 'user_message', input: 't1', inputId: 'u1', agentPath: [], receivedAt: 1000 + seq, evidence: 'acknowledged' }
    if (seq === 2) return { sessionId: sid, seq, kind: 'turn_started', turn: 1, agentPath: [], receivedAt: 1000 + seq }
    if (seq === 12) return { sessionId: sid, seq, kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' }, agentPath: [], receivedAt: 1000 + seq }
    if (seq === 13) return { sessionId: sid, seq, kind: 'user_message', input: 't2', inputId: 'u2', agentPath: [], receivedAt: 1000 + seq, evidence: 'acknowledged' }
    if (seq === 14) return { sessionId: sid, seq, kind: 'turn_started', turn: 2, agentPath: [], receivedAt: 1000 + seq }
    if (seq === 25) return { sessionId: sid, seq, kind: 'turn_ended', turn: 2, outcome: { kind: 'completed' }, agentPath: [], receivedAt: 1000 + seq }
    return { sessionId: sid, seq, kind: 'reasoning', content: { kind: 'text', text: 'x' }, messageId: `th_${seq < 13 ? 1 : 2}`, agentPath: [], receivedAt: 1000 + seq }
  })

  // Fail once history tries to cross seq 16 so initial load stops gracefully with partial events + hasMore: true.
  const failSet = new Set<number>([16])
  const hub = makeMockHub(sid, allEvents, { turnCount: 2, failHistoryBefore: failSet })

  const initial = await workerHistory.loadWorkerSessionTrace(hub, protocol, sid, {
    pageLimit: 5,
    maxPages: 10,
    maxMidTurnPages: 10,
  })
  assert.equal(initial.hasMore, true, 'transient history failure must keep hasMore=true for retry')
  assert.ok(initial.events.length >= 10, 'already-loaded snapshot + succeeded pages must be preserved')
  assert.equal(initial.oldestSeq, initial.events[0]!.seq)

  // Clear transient failure and page older history manually.
  failSet.clear()
  const older = await workerHistory.loadOlderWorkerHistory(
    hub,
    protocol,
    sid,
    initial.events,
    initial.oldestSeq!,
    { pageLimit: 5, maxPages: 10 },
  )
  assert.equal(older.events.length, allEvents.length)
  assert.equal(older.hasMore, false)
  assert.equal(older.oldestSeq, 1)
})

test('ReportWorkerDrawer & MonitorSessionDrawer CSS and component regression guards', () => {
  const css = readFileSync(resolve(webRoot, 'src/features/reports/report-worker-drawer.css'), 'utf8')
  const reportAlias = readFileSync(resolve(webRoot, 'src/features/reports/ReportWorkerDrawer.tsx'), 'utf8')
  const reportDrawer = readFileSync(resolve(webRoot, 'src/features/kernel/KernelWorkerRunsDrawer.tsx'), 'utf8')
  const monitorDrawer = readFileSync(resolve(webRoot, 'src/features/extraction/MonitorSessionDrawer.tsx'), 'utf8')
  assert.match(reportAlias, /KernelWorkerRunsDrawer/)

  // CSS: `.rw-drawer .rw-body.page.chat` must outrank `.page.chat` (`flex-direction: row`) and `.page.chat:not(.chat-phone)`.
  assert.match(css, /\.rw-drawer\s+\.rw-body\.page\.chat\s*\{[^}]*flex-direction:\s*column/s)
  assert.match(css, /\.rw-drawer\s+\.rw-body\.page\.chat\s*\{[^}]*background:\s*var\(--surface\)/s)
  assert.match(css, /\.rw-drawer\s+\.rw-body\.page\.chat\s+\.chat-scroll\s*\{/s)

  // Drawers must never read non-existent `parsed.hasMore` off SnapshotResponse or pass truthy JSX `loading=` to OrcaTranscript.
  assert.doesNotMatch(reportDrawer, /parsed\.hasMore\b/)
  assert.match(reportDrawer, /loadWorkerSessionTrace/)
  assert.match(reportDrawer, /loading=\{null\}/)
  assert.match(reportDrawer, /<OrcaTranscript[\s\S]*?key=\{target\.sessionId\}/)

  assert.match(monitorDrawer, /loadWorkerSessionTrace/)
  assert.match(monitorDrawer, /loading=\{null\}/)
  assert.match(monitorDrawer, /<OrcaTranscript[\s\S]*?key=\{sessionId\}/)
})
