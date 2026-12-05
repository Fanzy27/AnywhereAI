/**
 * Ultra-Long Chat, Dense Streaming, Concurrent Subagent & Memory Stress Benchmark + Regression Suite.
 *
 * Synthesizes realistic heavy workloads:
 *  - 200-turn coding session (6,000+ protocol events) with incremental O(1) vs O(N) scaling checks
 *  - 150-turn multi-subagent session (40 historical + 10 concurrent streaming subagents, 8,000+ events)
 *    checking per-delta P95 latency, exact `foldEvents` equivalence, and strict `===` TNode COW identity
 *  - Heavy turn diff rollup (chained 1,500-line file edits + 1,500 historical ToolNodes across 300 deltas)
 *  - 25 KiB dense streaming Markdown pipeline (600 deltas) + 60Hz rAF reveal scheduler cadence
 *  - 100-session hot-switch & eviction soak verifying `sessionStore` LRU, `sessionCache` / `draftBlobStore`
 *    memory bounds, and `docAssets` / `attachments` `blob:` URL LRU revocation counts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import {
  TranscriptFolder,
  foldEvents,
  latestDockedTodos,
  toolArgsOf,
  toolDiffs,
  toolSemantic,
  type AgentEvent,
  type AgentGroupNode,
  type TNode,
  type ToolNode,
} from '../src/lib/agentEvents.ts'
import { IncrementalMarkdownBlocks, splitStableMarkdownBlocks } from '../src/features/chat/engine/markdownBlocks.ts'
import { advanceText, arriveText, createRevealScheduler } from '../src/features/chat/engine/reveal.ts'
import { buildTurnDiffRollup, cachedToolDiffStats } from '../src/features/chat/engine/toolEngine.ts'
import { encodeInternalMarkdownLinks, linkifyDocRefs } from '../src/features/chat/wikilinks.ts'
import { normalizeMarkdownFileLinks } from '../src/features/chat/fileLinks.ts'
import { normalizeMarkdownBareUrls } from '../src/features/chat/urlLinks.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')

function pct(values: readonly number[], q: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!
}

function fmt(n: number): string {
  return n.toFixed(3)
}

async function loadWebBundle<T = Record<string, any>>(tag: string, contents: string): Promise<T> {
  const out = await build({
    stdin: {
      contents: `export const __tag = ${JSON.stringify(tag)}\n${contents}`,
      resolveDir: webDir,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

function synthesizeLongSessionEvents(turns: number, deltasPerTurn = 18): AgentEvent[] {
  const out: AgentEvent[] = []
  let seq = 1
  const baseAt = 1_760_000_000_000
  for (let t = 1; t <= turns; t++) {
    const at = baseAt + t * 15_000
    out.push({ t: 'user', id: `u_${t}`, text: `Turn ${t}: inspect src/mod_${t % 20}.ts and fix edge case`, at, seq: seq++ })
    out.push({ t: 'turn.start', turn: t, at: at + 20, seq: seq++ })
    out.push({ t: 'thought.delta', id: `th_${t}`, text: `Analyzing module ${t % 20} dependencies and invariants...`, at: at + 40, seq: seq++ })
    // 2 tool calls per turn (read + edit/run)
    const readId = `tc_read_${t}`
    out.push({
      t: 'tool.start',
      callId: readId,
      name: 'Read',
      kind: 'read',
      title: `src/mod_${t % 20}.ts`,
      input: JSON.stringify({ file_path: `src/mod_${t % 20}.ts`, offset: 1, limit: 120 }),
      locations: [{ path: `src/mod_${t % 20}.ts`, line: 1 }],
      at: at + 80,
      seq: seq++,
    })
    out.push({
      t: 'tool.update',
      callId: readId,
      status: 'done',
      output: `export function mod${t}() { return ${t} }\n`.repeat(12),
      at: at + 140,
      seq: seq++,
    })
    const editId = `tc_edit_${t}`
    out.push({
      t: 'tool.start',
      callId: editId,
      name: 'Edit',
      kind: 'edit',
      title: `src/mod_${t % 20}.ts`,
      input: JSON.stringify({
        file_path: `src/mod_${t % 20}.ts`,
        old_string: `return ${t - 1}`,
        new_string: `return ${t}`,
      }),
      at: at + 180,
      seq: seq++,
    })
    out.push({
      t: 'tool.update',
      callId: editId,
      status: 'done',
      diff: [{ path: `src/mod_${t % 20}.ts`, oldText: `return ${t - 1}`, newText: `return ${t}` }],
      at: at + 240,
      seq: seq++,
    })
    for (let d = 0; d < deltasPerTurn; d++) {
      out.push({
        t: 'text.delta',
        id: `m_${t}`,
        text: d === 0
          ? `Updated \`src/mod_${t % 20}.ts\` for turn ${t}. `
          : `Streaming chunk ${d} with [[docs/arch|Architecture]] and details.\n`,
        at: at + 300 + d * 15,
        seq: seq++,
      })
    }
    out.push({ t: 'text.end', id: `m_${t}`, at: at + 900, seq: seq++ })
    out.push({ t: 'turn.end', turn: t, reason: 'done', at: at + 1000, seq: seq++ })
  }
  return out
}

function synthesizeMultiSubagentScenario(opts: {
  historyTurns: number
  historicalSubagents: number
  activeSubagents: number
  burstDeltas: number
}): { prefix: AgentEvent[]; burst: AgentEvent[] } {
  const prefix: AgentEvent[] = []
  let seq = 1
  const baseAt = 1_760_100_000_000

  // 1. Historical turns with completed subagents + tools
  for (let t = 1; t <= opts.historyTurns; t++) {
    const at = baseAt + t * 20_000
    prefix.push({ t: 'user', id: `uh_${t}`, text: `Historical task ${t}`, at, seq: seq++ })
    prefix.push({ t: 'turn.start', turn: t, at: at + 10, seq: seq++ })
    const readCall = `h_read_${t}`
    prefix.push({
      t: 'tool.start', callId: readCall, name: 'Read', kind: 'read',
      input: JSON.stringify({ file_path: `src/hist_${t}.ts` }), at: at + 20, seq: seq++,
    })
    prefix.push({ t: 'tool.update', callId: readCall, status: 'done', output: 'ok', at: at + 30, seq: seq++ })
    if (t <= opts.historicalSubagents) {
      const subCallId = `h_sub_call_${t}`
      const subTaskId = `h_sub_task_${t}`
      prefix.push({
        t: 'task.start', taskId: subTaskId, taskType: 'agent', toolCallId: subCallId,
        description: `Worker ${t} audit`, model: 'claude-sonnet-4', at: at + 40, seq: seq++,
      })
      prefix.push({
        t: 'tool.start', callId: subCallId, name: 'Agent', kind: 'other',
        input: JSON.stringify({ description: `Worker ${t} audit`, prompt: `Check module ${t}` }),
        at: at + 41, seq: seq++,
      })
      for (let k = 1; k <= 3; k++) {
        const childTool = `h_child_${t}_${k}`
        prefix.push({
          t: 'tool.start', callId: childTool, name: 'Grep', kind: 'search', title: `pattern_${k}`,
          input: JSON.stringify({ pattern: `fn_${t}_${k}`, path: `src/hist_${t}.ts` }),
          agentPath: [subCallId], at: at + 50 + k * 10, seq: seq++,
        })
        prefix.push({
          t: 'tool.update', callId: childTool, status: 'done', output: `match ${k}`,
          agentPath: [subCallId], at: at + 55 + k * 10, seq: seq++,
        })
      }
      prefix.push({
        t: 'text.delta', id: `h_sub_msg_${t}`, text: `Worker ${t} found 0 issues.`,
        agentPath: [subCallId], at: at + 100, seq: seq++,
      })
      prefix.push({ t: 'tool.update', callId: subCallId, status: 'done', at: at + 120, seq: seq++ })
      prefix.push({ t: 'task.end', taskId: subTaskId, status: 'completed', summary: `Worker ${t} clean`, at: at + 121, seq: seq++ })
    }
    prefix.push({ t: 'text.delta', id: `hm_${t}`, text: `Completed historical turn ${t}.`, at: at + 200, seq: seq++ })
    prefix.push({ t: 'text.end', id: `hm_${t}`, at: at + 210, seq: seq++ })
    prefix.push({ t: 'turn.end', turn: t, reason: 'done', at: at + 220, seq: seq++ })
  }

  // 2. Active turn spawning N concurrent subagents
  const activeTurn = opts.historyTurns + 1
  const activeAt = baseAt + (activeTurn + 1) * 20_000
  prefix.push({ t: 'user', id: `u_active`, text: 'Run parallel deep audit across 10 subsystems', at: activeAt, seq: seq++ })
  prefix.push({ t: 'turn.start', turn: activeTurn, at: activeAt + 10, seq: seq++ })
  const activeSubIds: string[] = []
  for (let s = 1; s <= opts.activeSubagents; s++) {
    const callId = `live_sub_${s}`
    activeSubIds.push(callId)
    prefix.push({
      t: 'task.start', taskId: `live_task_${s}`, taskType: 'agent', toolCallId: callId,
      description: `Live subagent ${s}`, model: 'claude-sonnet-4', at: activeAt + 20 + s, seq: seq++,
    })
    prefix.push({
      t: 'tool.start', callId, name: 'Agent', kind: 'other',
      input: JSON.stringify({ description: `Live subagent ${s}`, subagent_type: 'explore' }),
      at: activeAt + 30 + s, seq: seq++,
    })
  }

  // 3. Dense interleaved streaming burst across all 10 active subagents + root
  const burst: AgentEvent[] = []
  for (let i = 0; i < opts.burstDeltas; i++) {
    const tAt = activeAt + 1_000 + i * 5
    const laneIdx = i % (opts.activeSubagents + 1)
    if (laneIdx === opts.activeSubagents) {
      burst.push({
        t: 'text.delta',
        id: 'root_live_msg',
        text: `Root synthesis token ${i}. `,
        at: tAt,
        seq: seq++,
      })
    } else {
      const subId = activeSubIds[laneIdx]!
      if (i % 17 === 0) {
        const cid = `sub_tool_${laneIdx}_${i}`
        burst.push({
          t: 'tool.start', callId: cid, name: 'Read', kind: 'read', title: `src/sub_${laneIdx}_${i}.ts`,
          input: JSON.stringify({ file_path: `src/sub_${laneIdx}_${i}.ts` }),
          agentPath: [subId], at: tAt, seq: seq++,
        })
      } else {
        burst.push({
          t: 'text.delta',
          id: `sub_msg_${laneIdx}`,
          text: `Subagent ${laneIdx} finding chunk ${i}. `,
          agentPath: [subId],
          at: tAt,
          seq: seq++,
        })
      }
    }
  }
  return { prefix, burst }
}

test('PERF-1: Ultra-long 200-turn session (5,000+ events) incremental fold throughput and O(1) scaling', () => {
  const events = synthesizeLongSessionEvents(200, 18) // 200 * 26 = 5,200 events
  assert.ok(events.length >= 5_000)

  const folder = new TranscriptFolder()
  const earlySamples: number[] = []
  const lateSamples: number[] = []

  const tAll0 = performance.now()
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!
    const measure = ev.t === 'text.delta' && (i < 600 || i >= events.length - 600)
    const t0 = measure ? performance.now() : 0
    folder.push(ev)
    const snap = folder.snapshot()
    if (measure) {
      const dt = performance.now() - t0
      if (i < 600) earlySamples.push(dt)
      else lateSamples.push(dt)
    }
    if (i === events.length - 1) {
      assert.equal(snap.state, 'idle')
      assert.equal(snap.turn, 200)
    }
  }
  const totalMs = performance.now() - tAll0
  const eventsPerSec = Math.round((events.length / totalMs) * 1000)
  const earlyP50 = pct(earlySamples, 0.5)
  const lateP50 = pct(lateSamples, 0.5)
  const lateP95 = pct(lateSamples, 0.95)

  console.log(
    `[PERF-1] 200 turns (${events.length} events): total=${fmt(totalMs)}ms (${eventsPerSec} ev/s) | early P50=${fmt(earlyP50)}ms | late P50=${fmt(lateP50)}ms, P95=${fmt(lateP95)}ms`,
  )

  const finalSnap = folder.snapshot()
  const freshSnap = foldEvents(events)
  assert.deepEqual(finalSnap, freshSnap, 'incremental TranscriptFolder must match fresh foldEvents byte-for-byte')
  assert.ok(lateP95 < 1.5, `late-turn incremental fold P95 must stay < 1.5ms (got ${fmt(lateP95)}ms)`)
})

test('PERF-2: 150 turns + 40 historical & 10 concurrent streaming subagents — COW === stability and sub-ms delta fold', () => {
  const { prefix, burst } = synthesizeMultiSubagentScenario({
    historyTurns: 150,
    historicalSubagents: 40,
    activeSubagents: 10,
    burstDeltas: 1_000,
  })
  const folder = new TranscriptFolder()
  folder.pushAll(prefix)
  const beforeBurst = folder.snapshot()
  const histAgentsBefore = beforeBurst.nodes.filter(
    (n): n is AgentGroupNode => n.k === 'agent' && n.id.startsWith('agent:h_sub_call_'),
  )
  assert.equal(histAgentsBefore.length, 40)

  // Verify strict COW === identity retention across a single subagent delta!
  const oneSubDelta = burst.find((e) => e.agentPath?.length === 1 && e.t === 'text.delta')!
  const liveAgentsBefore = new Map(
    beforeBurst.nodes
      .filter((n): n is AgentGroupNode => n.k === 'agent' && n.id.startsWith('agent:live_sub_'))
      .map((n) => [n.id, n]),
  )
  assert.equal(liveAgentsBefore.size, 0, 'lanes with no events yet only appear once they emit or have childSessionId')

  const samples: number[] = []
  let preservedHistIdentity = 0
  let totalHistChecks = 0
  let preservedSiblingIdentity = 0
  let totalSiblingChecks = 0

  let prevSnap = beforeBurst
  const t0 = performance.now()
  for (let i = 0; i < burst.length; i++) {
    const ev = burst[i]!
    const s0 = performance.now()
    folder.push(ev)
    const snap = folder.snapshot()
    samples.push(performance.now() - s0)

    // Spot-check COW identity on historical completed subagents & untouched active sibling subagents
    if (i >= 20 && i < 120 && ev.agentPath?.length === 1) {
      const targetAgentId = `agent:${ev.agentPath[0]}`
      const prevById = new Map<string, AgentGroupNode>()
      for (const n of prevSnap.nodes) if (n.k === 'agent') prevById.set(n.id, n)
      for (const n of snap.nodes) {
        if (n.k !== 'agent') continue
        const old = prevById.get(n.id)
        if (!old) continue
        if (n.id.startsWith('agent:h_sub_call_')) {
          totalHistChecks++
          if (n === old) preservedHistIdentity++
        } else if (n.id !== targetAgentId && n.id.startsWith('agent:live_sub_')) {
          totalSiblingChecks++
          if (n === old) preservedSiblingIdentity++
        }
      }
    }
    prevSnap = snap
  }
  const totalMs = performance.now() - t0
  const p50 = pct(samples, 0.5)
  const p95 = pct(samples, 0.95)
  const p99 = pct(samples, 0.99)
  const histRatio = totalHistChecks > 0 ? (preservedHistIdentity / totalHistChecks) * 100 : 0
  const sibRatio = totalSiblingChecks > 0 ? (preservedSiblingIdentity / totalSiblingChecks) * 100 : 0

  console.log(
    `[PERF-2] Multi-subagent burst (${prefix.length} prefix + ${burst.length} deltas, 40 hist + 10 live subagents): `
    + `total=${fmt(totalMs)}ms | P50=${fmt(p50)}ms P95=${fmt(p95)}ms P99=${fmt(p99)}ms | `
    + `COW === retention: hist=${histRatio.toFixed(1)}% (${preservedHistIdentity}/${totalHistChecks}), siblings=${sibRatio.toFixed(1)}% (${preservedSiblingIdentity}/${totalSiblingChecks})`,
  )

  // Exact structural equivalence with fresh foldEvents
  assert.deepEqual(prevSnap, foldEvents([...prefix, ...burst]), 'multi-subagent TranscriptFolder snapshot must match fresh foldEvents')

  // Strict performance & COW identity contracts:
  assert.equal(preservedHistIdentity, totalHistChecks, 'untouched historical AgentGroupNodes MUST retain strict === reference across live deltas')
  assert.equal(preservedSiblingIdentity, totalSiblingChecks, 'untouched active sibling AgentGroupNodes MUST retain strict === reference when another subagent streams')
  assert.ok(p95 < 0.8, `multi-subagent incremental snapshot P95 must be < 0.8ms (got ${fmt(p95)}ms)`)
  assert.ok(oneSubDelta !== undefined)
})

test('PERF-3: Tool metadata, TurnDiffRollup (large chained diffs), and latestDockedTodos per-delta overhead', () => {
  // Build 1,200 historical ToolNodes (no TodoWrite) + 1 heavy edit turn with 5 chained edits to 1,500-line files
  const baseLines = Array.from({ length: 1_500 }, (_, i) => `export const line_${i} = ${i} // sample source line`)
  const heavyTurnNodes: TNode[] = []
  for (let f = 0; f < 4; f++) {
    let cur = baseLines.slice()
    for (let e = 0; e < 4; e++) {
      const prevText = cur.join('\n')
      cur = cur.slice()
      cur[100 + e * 200] = `export const line_${100 + e * 200} = ${e + 9999} // edited`
      cur.splice(300 + e * 50, 0, `// inserted line ${e}`)
      const nextText = cur.join('\n')
      heavyTurnNodes.push({
        k: 'tool',
        id: `heavy_edit_${f}_${e}`,
        name: 'Edit',
        kind: 'edit',
        status: 'done',
        at: 1000 + f * 100 + e * 10,
        turn: 100,
        input: JSON.stringify({ file_path: `src/big_${f}.ts`, old_string: prevText, new_string: nextText }),
        diff: [{ path: `src/big_${f}.ts`, oldText: prevText, newText: nextText }],
      })
    }
  }

  // Add 30 non-edit tools + simulate 100 streaming updates to a trailing bash tool in the same ProcessGroup
  const baseProc = [...heavyTurnNodes]
  for (let k = 0; k < 30; k++) {
    baseProc.push({
      k: 'tool',
      id: `read_${k}`,
      name: 'Read',
      kind: 'read',
      status: 'done',
      at: 2000 + k,
      turn: 100,
      input: JSON.stringify({ file_path: `src/file_${k}.ts`, limit: 200 }),
      output: 'x'.repeat(200),
    })
  }

  // 1) Measure repeated buildTurnDiffRollup as non-edit tools stream in the same turn
  const rollupSamples: number[] = []
  const tRoll0 = performance.now()
  let lastRollup = buildTurnDiffRollup(baseProc, toolDiffs)
  for (let step = 0; step < 80; step++) {
    const trailingBash: ToolNode = {
      k: 'tool',
      id: 'bash_live',
      name: 'Bash',
      kind: 'run',
      status: 'running',
      at: 5000,
      turn: 100,
      input: JSON.stringify({ command: 'npm test' }),
      output: `running test ${step}...\n`.repeat(step + 1),
    }
    const s0 = performance.now()
    lastRollup = buildTurnDiffRollup([...baseProc, trailingBash], toolDiffs)
    rollupSamples.push(performance.now() - s0)
  }
  const rollTotalMs = performance.now() - tRoll0
  assert.equal(lastRollup.files.length, 4)

  // 2) Measure repeated toolArgsOf / toolSemantic / toolDiffs / latestDockedTodos over 1,200 historical tools across 200 streaming frames
  const longTools: ToolNode[] = []
  for (let i = 0; i < 1_200; i++) {
    longTools.push({
      k: 'tool',
      id: `hist_t_${i}`,
      name: i % 3 === 0 ? 'Edit' : i % 3 === 1 ? 'Read' : 'Bash',
      kind: i % 3 === 0 ? 'edit' : i % 3 === 1 ? 'read' : 'run',
      status: 'done',
      at: 10_000 + i,
      turn: Math.floor(i / 6) + 1,
      input: i % 3 === 0
        ? JSON.stringify({ file_path: `src/m_${i % 50}.ts`, old_string: `a_${i}`, new_string: `b_${i}` })
        : i % 3 === 1
          ? JSON.stringify({ file_path: `src/m_${i % 50}.ts` })
          : JSON.stringify({ command: `cat src/m_${i % 50}.ts` }),
    })
  }
  // Warm 1 cold pass (populates WeakMaps once when tools are first rendered) and verify strict === WeakMap cache hits
  assert.equal(latestDockedTodos(longTools), null)
  const firstArgs0 = toolArgsOf(longTools[0]!)
  const firstSem0 = toolSemantic(longTools[0]!)
  const firstDiffs0 = toolDiffs(longTools[0]!)
  const firstStats0 = cachedToolDiffStats(longTools[0]!, toolDiffs)
  for (let i = 1; i < longTools.length; i++) {
    const tn = longTools[i]!
    toolArgsOf(tn)
    toolSemantic(tn)
    toolDiffs(tn)
    cachedToolDiffStats(tn, toolDiffs)
  }
  assert.equal(toolArgsOf(longTools[0]!), firstArgs0, 'toolArgsOf must return cached === object for unchanged ToolNode')
  assert.equal(toolSemantic(longTools[0]!), firstSem0, 'toolSemantic must return cached === object for unchanged ToolNode')
  assert.equal(toolDiffs(longTools[0]!), firstDiffs0, 'toolDiffs must return cached === array for unchanged ToolNode')
  assert.equal(cachedToolDiffStats(longTools[0]!, toolDiffs), firstStats0, 'cachedToolDiffStats must return cached === object')

  const scanSamples: number[] = []
  const tScan0 = performance.now()
  for (let frame = 0; frame < 100; frame++) {
    const s0 = performance.now()
    const docked = latestDockedTodos(longTools)
    assert.equal(docked, null)
    for (let i = 0; i < longTools.length; i++) {
      const tn = longTools[i]!
      toolArgsOf(tn)
      toolSemantic(tn)
      toolDiffs(tn)
      cachedToolDiffStats(tn, toolDiffs)
    }
    scanSamples.push(performance.now() - s0)
  }
  const scanTotalMs = performance.now() - tScan0

  console.log(
    `[PERF-3] buildTurnDiffRollup (4×1500-line files, 80 frames): total=${fmt(rollTotalMs)}ms P50=${fmt(pct(rollupSamples, 0.5))}ms P95=${fmt(pct(rollupSamples, 0.95))}ms | `
    + `1,200 ToolNodes × 100 warm frames (args+semantic+diffs+dockedTodos): total=${fmt(scanTotalMs)}ms P50=${fmt(pct(scanSamples, 0.5))}ms P95=${fmt(pct(scanSamples, 0.95))}ms`,
  )

  const ciScale = process.env.CI ? 3 : 1
  assert.ok(pct(rollupSamples, 0.95) < 1.0 * ciScale, `buildTurnDiffRollup P95 on unchanged edit set must stay < ${1.0 * ciScale}ms (got ${fmt(pct(rollupSamples, 0.95))}ms)`)
  assert.ok(pct(scanSamples, 0.5) < 0.5 * ciScale, `cached tool inspection + latestDockedTodos over 1,200 tools P50 must stay < ${0.5 * ciScale}ms/frame (got ${fmt(pct(scanSamples, 0.5))}ms)`)
  assert.ok(pct(scanSamples, 0.95) < 2.0 * ciScale, `cached tool inspection + latestDockedTodos over 1,200 tools P95 must stay < ${2.0 * ciScale}ms/frame (got ${fmt(pct(scanSamples, 0.95))}ms)`)
})

test('PERF-4: 25 KiB dense streaming Markdown pipeline (600 deltas) + 60Hz reveal scheduler cadence', async () => {
  // Build a realistic 25 KiB markdown message with paragraphs, code fences, tables, wikilinks, file links, CJK+URLs
  const blocks: string[] = []
  for (let b = 0; b < 60; b++) {
    blocks.push(
      `## Section ${b + 1}\n\n`
      + `请查看 [[docs/design-${b}|设计文档 ${b}]] 以及参考链接https://example.com/path/${b}继续阅读，改动见 [app.ts](file:///repo/src/mod_${b}.ts#L42)。\n\n`
      + '```ts\n'
      + `export function compute_${b}(n: number): number {\n`
      + `  // https://not-a-link.test [[not-a-wiki]]\n`
      + `  return Array.from({ length: n }, (_, i) => i * ${b + 1}).reduce((a, b) => a + b, 0)\n`
      + '}\n'
      + '```\n\n'
      + `| Metric | Before | After |\n| --- | --- | --- |\n| P50_${b} | 12.4ms | 0.2ms |\n| P95_${b} | 48.1ms | 0.6ms |\n`,
    )
  }
  const fullMarkdown = blocks.join('\n')
  assert.ok(fullMarkdown.length > 24_000)

  const chunkCount = 600
  const stepSize = Math.ceil(fullMarkdown.length / chunkCount)
  const fullMdSamples: number[] = []
  const incMdSamples: number[] = []
  const revealSamples: number[] = []

  const normalizeBlock = (s: string) =>
    normalizeMarkdownBareUrls(normalizeMarkdownFileLinks(encodeInternalMarkdownLinks(linkifyDocRefs(s))))

  // Warm JIT on a small prefix before measuring streaming deltas
  {
    const warm = new IncrementalMarkdownBlocks()
    warm.update(fullMarkdown.slice(0, 800), true, normalizeBlock)
    warm.update(fullMarkdown.slice(0, 800), false, normalizeBlock)
  }

  const incremental = new IncrementalMarkdownBlocks()
  let revealState = { source: '', shown: 0, arrivals: [] as Array<{ from: number; to: number; at: number }> }
  let prevSegs: ReturnType<typeof splitStableMarkdownBlocks> = []
  let stablePrefixHits = 0
  let stablePrefixChecks = 0

  for (let i = 1; i <= chunkCount; i++) {
    const partial = fullMarkdown.slice(0, Math.min(fullMarkdown.length, i * stepSize))
    const streaming = i < chunkCount

    const sInc0 = performance.now()
    const segs = incremental.update(partial, streaming, normalizeBlock)
    incMdSamples.push(performance.now() - sInc0)

    if (prevSegs.length > 1 && segs.length >= prevSegs.length) {
      for (let k = 0; k < prevSegs.length - 1; k++) {
        stablePrefixChecks++
        // Verify strict === object identity on settled prefix MarkdownBlockSegments (not just equal string content!)
        if (segs[k] === prevSegs[k]) stablePrefixHits++
      }
    }
    prevSegs = segs

    // Spot-check exact equivalence against full normalize + splitStableMarkdownBlocks
    if (i === 1 || i % 100 === 0 || i === chunkCount) {
      const refSegs = splitStableMarkdownBlocks(normalizeBlock(partial), streaming)
      assert.deepEqual(segs, refSegs, `IncrementalMarkdownBlocks must match full pipeline at delta ${i}/${chunkCount}`)
    }

    const r0 = performance.now()
    const now = i * 16
    revealState = arriveText(revealState, partial, now)
    revealState = advanceText(revealState, now + 16, 180)
    revealSamples.push(performance.now() - r0)
  }

  // Head-to-head full-rescan comparison (same 600 deltas) to verify true O(1) vs O(N^2) speedup regardless of host load
  for (let i = 1; i <= chunkCount; i++) {
    const partial = fullMarkdown.slice(0, Math.min(fullMarkdown.length, i * stepSize))
    const sFull0 = performance.now()
    splitStableMarkdownBlocks(normalizeBlock(partial), i < chunkCount)
    fullMdSamples.push(performance.now() - sFull0)
  }

  const incTotalMs = incMdSamples.reduce((a, b) => a + b, 0)
  const fullTotalMs = fullMdSamples.reduce((a, b) => a + b, 0)
  const incP50 = pct(incMdSamples, 0.5)
  const incP95 = pct(incMdSamples, 0.95)
  const fullP50 = pct(fullMdSamples, 0.5)
  const fullP95 = pct(fullMdSamples, 0.95)
  let speedup = fullTotalMs / Math.max(0.001, incTotalMs)
  // A single wall-clock pass is easily skewed by a GC pause or a busy host (other suites run in parallel).
  // Re-measure both pipelines head to head up to 3 more times and keep the best ratio; a real regression to
  // O(N^2) stays far below 5x on every attempt.
  for (let attempt = 0; attempt < 3 && speedup < 5.0; attempt++) {
    const inc = new IncrementalMarkdownBlocks()
    let incMs = 0
    let fullMs = 0
    for (let i = 1; i <= chunkCount; i++) {
      const partial = fullMarkdown.slice(0, Math.min(fullMarkdown.length, i * stepSize))
      const streaming = i < chunkCount
      const t0 = performance.now()
      inc.update(partial, streaming, normalizeBlock)
      const t1 = performance.now()
      splitStableMarkdownBlocks(normalizeBlock(partial), streaming)
      fullMs += performance.now() - t1
      incMs += t1 - t0
    }
    speedup = Math.max(speedup, fullMs / Math.max(0.001, incMs))
  }

  console.log(
    `[PERF-4] Streaming Markdown (${fullMarkdown.length} chars across ${chunkCount} deltas): `
    + `incremental total=${fmt(incTotalMs)}ms (P50=${fmt(incP50)}ms P95=${fmt(incP95)}ms) vs full-rescan total=${fmt(fullTotalMs)}ms (P50=${fmt(fullP50)}ms P95=${fmt(fullP95)}ms) [${speedup.toFixed(1)}x faster] | `
    + `settled === identity=${stablePrefixHits}/${stablePrefixChecks} | reveal P95=${fmt(pct(revealSamples, 0.95))}ms`,
  )
  assert.equal(stablePrefixHits, stablePrefixChecks, 'settled MarkdownBlockSegment objects MUST retain strict === identity across streaming deltas')
  assert.ok(incP50 < 0.15, `IncrementalMarkdownBlocks streaming P50 must stay < 0.15ms (got ${fmt(incP50)}ms)`)
  assert.ok(speedup >= 5.0, `IncrementalMarkdownBlocks must be >= 5x faster than full rescan across 600 deltas (got ${speedup.toFixed(1)}x)`)

  // Regression: update(..., false) must NOT permanently settle an unclosed trailing block (so later appends never split a paragraph or code fence)
  {
    const incEdge = new IncrementalMarkdownBlocks()
    const s1 = incEdge.update('para1\n\nhello', false, normalizeBlock)
    assert.deepEqual(s1, splitStableMarkdownBlocks(normalizeBlock('para1\n\nhello'), false))
    const s2 = incEdge.update('para1\n\nhello world', false, normalizeBlock)
    assert.deepEqual(s2, splitStableMarkdownBlocks(normalizeBlock('para1\n\nhello world'), false))
    assert.equal(s2.length, 2, 'appending to an unclosed trailing paragraph after streaming=false must not split it')
    assert.equal(s2[0], s1[0], 'closed prefix block still retains strict === identity')
    const s3 = incEdge.update('para1\n\nhello world!', true, normalizeBlock)
    assert.deepEqual(s3, splitStableMarkdownBlocks(normalizeBlock('para1\n\nhello world!'), true))

    const incFence = new IncrementalMarkdownBlocks()
    const f1 = incFence.update('intro\n\n```ts\nconst a = 1', false, normalizeBlock)
    assert.deepEqual(f1, splitStableMarkdownBlocks(normalizeBlock('intro\n\n```ts\nconst a = 1'), false))
    const f2 = incFence.update('intro\n\n```ts\nconst a = 1\nconst b = 2\n```', false, normalizeBlock)
    assert.deepEqual(f2, splitStableMarkdownBlocks(normalizeBlock('intro\n\n```ts\nconst a = 1\nconst b = 2\n```'), false))
    assert.equal(f2.length, 2, 'continuing an unclosed code fence after streaming=false must keep it as one intact block')
    assert.equal(f2[0], f1[0], 'closed prefix before unclosed code fence retains strict === identity')
  }

  // Verify 60Hz rAF scheduler cadence under realistic 1.5ms main-thread callback entry offset (must NOT skip every other frame!)
  const g = globalThis as Record<string, any>
  const origRaf = g.requestAnimationFrame
  const origCancelRaf = g.cancelAnimationFrame
  const origPerf = g.performance
  let fakeNow = 1000
  let rafSeq = 0
  const rafQueue = new Map<number, (ts: number) => void>()
  g.requestAnimationFrame = (cb: (ts: number) => void) => { const id = ++rafSeq; rafQueue.set(id, cb); return id }
  g.cancelAnimationFrame = (id: number) => { rafQueue.delete(id) }
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => fakeNow } })
  try {
    const createClock = createRevealScheduler(16, () => false)
    const clock = createClock()
    let fired = 0
    const requestNext = () => {
      clock.request(() => {
        // Simulate 2.5ms of React render work inside the rAF callback
        fakeNow += 2.5
        fired++
        if (fired < 20) requestNext()
      })
    }
    requestNext()
    // Pump 20 realistic 60Hz display frames (16.67ms apart; callback starts 1.5ms after VSync frameStart)
    for (let f = 1; f <= 20; f++) {
      const frameStart = 1000 + f * 16.67
      fakeNow = frameStart + 1.5
      const cbs = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of cbs) cb(frameStart)
    }
    console.log(`[PERF-4] 60Hz rAF reveal scheduler cadence (1.5ms callback offset): fired ${fired}/20 frames`)
    assert.equal(fired, 20, `60Hz rAF reveal scheduler must fire on every 16.67ms frame (dropped frames: fired ${fired}/20)`)
  } finally {
    g.requestAnimationFrame = origRaf
    g.cancelAnimationFrame = origCancelRaf
    Object.defineProperty(globalThis, 'performance', { configurable: true, value: origPerf })
  }
})

test('PERF-5: 100 heavy sessions hot-switch & eviction soak — sessionStore, sessionCache, draftBlobStore & blob URL LRU', async () => {
  // Set up isolated fake browser globals (localStorage, indexedDB mock, URL.createObjectURL/revokeObjectURL tracker)
  const g = globalThis as Record<string, any>
  const origLS = g.localStorage
  const origWin = g.window
  const origIdb = g.indexedDB
  const origFetch = g.fetch
  const origCreateUrl = URL.createObjectURL
  const origRevokeUrl = URL.revokeObjectURL

  const lsMap = new Map<string, string>()
  g.localStorage = {
    getItem: (k: string) => lsMap.get(k) ?? null,
    setItem: (k: string, v: string) => { lsMap.set(k, String(v)) },
    removeItem: (k: string) => { lsMap.delete(k) },
    clear: () => { lsMap.clear() },
    key: (i: number) => [...lsMap.keys()][i] ?? null,
    get length() { return lsMap.size },
  }
  g.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  }

  // Minimal async IndexedDB mock so durable storage IS available (matches real Chrome/Safari/PWA)
  const idbStores = new Map<string, Map<string, any>>()
  g.indexedDB = {
    open(name: string) {
      const req: any = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null }
      queueMicrotask(() => {
        if (!idbStores.has(name)) idbStores.set(name, new Map())
        const storeMap = idbStores.get(name)!
        req.result = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => {},
          transaction: () => {
            const tx: any = { oncomplete: null, onerror: null, onabort: null }
            tx.objectStore = () => ({
              get(k: string) {
                const r: any = { result: storeMap.get(k), onsuccess: null, onerror: null }
                queueMicrotask(() => { r.onsuccess?.(); tx.oncomplete?.() })
                return r
              },
              put(v: any, k: string) {
                storeMap.set(k, v)
                queueMicrotask(() => tx.oncomplete?.())
              },
              delete(k: string) {
                storeMap.delete(k)
                queueMicrotask(() => tx.oncomplete?.())
              },
              clear() {
                storeMap.clear()
                queueMicrotask(() => tx.oncomplete?.())
              },
            })
            return tx
          },
        }
        req.onsuccess?.()
      })
      return req
    },
  }

  // Track every createObjectURL / revokeObjectURL call
  let blobUrlCounter = 0
  const liveBlobUrls = new Set<string>()
  let createdBlobUrls = 0
  let revokedBlobUrls = 0
  URL.createObjectURL = ((_obj: Blob | MediaSource) => {
    const u = `blob:perf-test/${++blobUrlCounter}`
    liveBlobUrls.add(u)
    createdBlobUrls++
    return u
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((u: string) => {
    if (liveBlobUrls.delete(u)) revokedBlobUrls++
  }) as typeof URL.revokeObjectURL

  // Mock fetch for docAssets + attachments blob downloads
  g.fetch = (async () => new Response(new Uint8Array(1024), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })) as typeof fetch

  try {
    const mod = await loadWebBundle<any>(
      'perf-soak-bundle',
      `
        export * as store from './src/features/live/sessionStore.ts'
        export * as sessionCache from './src/lib/sessionCache.ts'
        export * as draftBlobStore from './src/features/chat/draftBlobStore.ts'
        export * as docAssets from './src/lib/api/docAssets.ts'
        export * as attachments from './src/lib/api/attachments.ts'
        export { setHub, clearHub, stableHubKey } from './src/lib/api/index.ts'
      `,
    )

    const hub = { url: 'http://hub.perf.local', token: 'tok_perf_soak' }
    mod.setHub(hub)
    const hk = mod.stableHubKey(hub)

    // 1) Seed 100 sessions (30 turns = 150 protocol events each; total 15,000 events)
    const SESSION_COUNT = 100
    for (let s = 1; s <= SESSION_COUNT; s++) {
      const sid = `ses_soak_${s}`
      const evs: any[] = []
      let seq = 1
      for (let t = 1; t <= 30; t++) {
        const at = 1_760_000_000_000 + s * 100_000 + t * 1_000
        evs.push({ sessionId: sid, seq: seq++, kind: 'user_message', input: `Session ${s} Q${t}`, inputId: `u_${s}_${t}`, evidence: 'acknowledged', agentPath: [], receivedAt: at })
        evs.push({ sessionId: sid, seq: seq++, kind: 'turn_started', turn: t, agentPath: [], receivedAt: at + 10 })
        evs.push({ sessionId: sid, seq: seq++, kind: 'text_delta', messageId: `m_${s}_${t}`, text: `Answer ${s}-${t}: `.repeat(20), agentPath: [], receivedAt: at + 20 })
        evs.push({ sessionId: sid, seq: seq++, kind: 'text_end', id: `m_${s}_${t}`, agentPath: [], receivedAt: at + 30 })
        evs.push({ sessionId: sid, seq: seq++, kind: 'turn_ended', turn: t, outcome: { kind: 'completed' }, agentPath: [], receivedAt: at + 40 })
      }
      const entry = mod.store.storeEnsure(hk, sid)
      mod.store.applySnapshot(entry, {
        session: { id: sid, agentId: 'claude', title: `Soak ${s}`, state: 'idle', startedBy: 'you', writes: true, createdAt: 1_760_000_000_000, lastAt: 1_760_000_050_000, lastSeq: seq - 1 },
        events: evs,
        asOfSeq: seq - 1,
        cursor: `seq:${seq - 1}`,
        hasMoreBefore: false,
        oldestOrderSeq: 1,
        pendingRequests: [],
      })
    }
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(mod.store.storeSize(hk), mod.store.STORE_LRU, `sessionStore must evict down to STORE_LRU=${mod.store.STORE_LRU}`)

    // 2) Measure hot-switch latency across the 48 resident sessions (200 switches)
    const switchSamples: number[] = []
    for (let i = 0; i < 200; i++) {
      const sid = `ses_soak_${SESSION_COUNT - (i % mod.store.STORE_LRU)}`
      const t0 = performance.now()
      const view = mod.store.storeView(hk, sid)
      switchSamples.push(performance.now() - t0)
      assert.ok(view && view.ready && view.transcript.nodes.length > 0)
    }

    // 3) Check sessionCache & draftBlobStore RAM retention!
    const sessionCacheMemSize = typeof mod.sessionCache.__sessionCacheDebugStats === 'function'
      ? mod.sessionCache.__sessionCacheDebugStats().memoryEntries
      : null
    // Also test draftBlobStore with 80 draft blobs when IndexedDB IS available
    for (let b = 0; b < 80; b++) {
      await mod.draftBlobStore.saveDraftBlob(`draft_${b}`, {
        blob: new Blob([new Uint8Array(4096)], { type: 'image/png' }),
        kind: 'image',
        name: `img_${b}.png`,
        mediaType: 'image/png',
      })
    }
    const draftBlobMemSize = typeof mod.draftBlobStore.__draftBlobDebugStats === 'function'
      ? mod.draftBlobStore.__draftBlobDebugStats().memoryEntries
      : null

    // 4) Stress docAssets (200 distinct assets, LRU cap=120) & attachments (180 distinct attachments, LRU cap=100)
    const fakeClient = {
      connection: () => hub,
      urlOf: (path: string) => `${hub.url}${path}`,
    }
    for (let i = 0; i < 200; i++) {
      await mod.docAssets.fetchDocAssetBlobUrl(`assets/pic_${i}.png`, 'docs/a.md', fakeClient)
    }
    const liveAfterDocs = liveBlobUrls.size
    for (let i = 0; i < 180; i++) {
      await mod.attachments.fetchAttachmentBlobUrl(`att_${i}`, `/api/v1/attachments/att_${i}`, fakeClient)
    }
    const liveAfterBoth = liveBlobUrls.size
    mod.docAssets.clearDocAssetCache()
    mod.attachments.clearAttachmentBlobCache()
    const liveAfterClear = liveBlobUrls.size

    console.log(
      `[PERF-5] 100-session soak: storeSize=${mod.store.storeSize(hk)}/${mod.store.STORE_LRU} | `
      + `hot-switch P50=${fmt(pct(switchSamples, 0.5))}ms P95=${fmt(pct(switchSamples, 0.95))}ms P99=${fmt(pct(switchSamples, 0.99))}ms | `
      + `sessionCache.mem=${String(sessionCacheMemSize)} | draftBlobStore.mem=${String(draftBlobMemSize)} | `
      + `blobURLs created=${createdBlobUrls} revoked=${revokedBlobUrls} liveAfterDocs=${liveAfterDocs} liveAfterBoth=${liveAfterBoth} liveAfterClear=${liveAfterClear}`,
    )

    assert.ok(pct(switchSamples, 0.99) < 0.5, `hot-switch P99 must stay < 0.5ms`)
    assert.ok(liveAfterDocs <= 120, `docAssets blob LRU must cap live blob: URLs at <= 120 (got ${liveAfterDocs})`)
    assert.ok(liveAfterBoth <= 220, `combined docAssets + attachments blob LRU must cap live blob: URLs at <= 220 (got ${liveAfterBoth})`)
    assert.equal(liveAfterClear, 0, `clearing caches must revoke all blob: URLs (leaked ${liveAfterClear})`)
    assert.notEqual(sessionCacheMemSize, null, 'sessionCache must expose bounded memory stats and avoid retaining 100 evicted sessions when IndexedDB is available')
    assert.equal(sessionCacheMemSize, 0, `sessionCache must not retain evicted sessions in RAM when IndexedDB succeeds (got ${sessionCacheMemSize})`)
    assert.notEqual(draftBlobMemSize, null, 'draftBlobStore must expose bounded memory stats')
    assert.ok((draftBlobMemSize as number) <= 24, `draftBlobStore in-memory cache must stay bounded <= 24 (got ${draftBlobMemSize})`)

    // 5) Also verify bounded memory fallback when IndexedDB is unavailable (e.g. private browsing / restricted webview)
    g.indexedDB = undefined
    const modNoIdb = await loadWebBundle<any>(
      'perf-soak-no-idb',
      `
        export * as sessionCache from './src/lib/sessionCache.ts'
        export * as draftBlobStore from './src/features/chat/draftBlobStore.ts'
      `,
    )
    for (let i = 0; i < 60; i++) {
      await modNoIdb.sessionCache.cacheSave({
        hub: hk,
        id: `ses_fb_${i}`,
        events: [],
        lastSeq: 0,
        beforeSeq: null,
        hasMoreBefore: false,
        updatedAt: Date.now(),
      })
    }
    for (let i = 0; i < 40; i++) {
      await modNoIdb.draftBlobStore.saveDraftBlob(`fb_draft_${i}`, {
        blob: new Blob([new Uint8Array(1024)], { type: 'image/png' }),
        kind: 'image',
        name: `fb_${i}.png`,
        mediaType: 'image/png',
      })
    }
    const fbSessionMem = modNoIdb.sessionCache.__sessionCacheDebugStats().memoryEntries
    const fbDraftMem = modNoIdb.draftBlobStore.__draftBlobDebugStats().memoryEntries
    console.log(`[PERF-5] No-IDB fallback LRU bounds: sessionCache.mem=${fbSessionMem}/32 | draftBlobStore.mem=${fbDraftMem}/16`)
    assert.ok(fbSessionMem <= 32, `sessionCache no-IDB fallback must cap memory at <= 32 (got ${fbSessionMem})`)
    assert.ok(fbDraftMem <= 16, `draftBlobStore no-IDB fallback must cap memory at <= 16 (got ${fbDraftMem})`)

    // 6) Regression: async IndexedDB tx.onerror / tx.onabort (e.g. QuotaExceededError) must preserve RAM fallback & remain readable over stale IDB data
    let failMode: 'none' | 'error' | 'abort' = 'none'
    const quotaStores = new Map<string, Map<string, any>>()
    g.indexedDB = {
      open(name: string) {
        const req: any = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null }
        queueMicrotask(() => {
          if (!quotaStores.has(name)) quotaStores.set(name, new Map())
          const storeMap = quotaStores.get(name)!
          req.result = {
            objectStoreNames: { contains: () => true },
            createObjectStore: () => {},
            transaction: () => {
              const tx: any = { oncomplete: null, onerror: null, onabort: null }
              tx.objectStore = () => ({
                get(k: string) {
                  const r: any = { result: storeMap.get(k), onsuccess: null, onerror: null }
                  queueMicrotask(() => { r.onsuccess?.(); tx.oncomplete?.() })
                  return r
                },
                put(v: any, k: string) {
                  queueMicrotask(() => {
                    if (failMode === 'error') { tx.onerror?.(); return }
                    if (failMode === 'abort') { tx.onabort?.(); return }
                    storeMap.set(k, v)
                    tx.oncomplete?.()
                  })
                },
                delete(k: string) {
                  storeMap.delete(k)
                  queueMicrotask(() => tx.oncomplete?.())
                },
              })
              return tx
            },
          }
          req.onsuccess?.()
        })
        return req
      },
    }
    const modQuota = await loadWebBundle<any>(
      'perf-soak-idb-quota',
      `
        export * as sessionCache from './src/lib/sessionCache.ts'
        export * as draftBlobStore from './src/features/chat/draftBlobStore.ts'
      `,
    )
    // Seed an older v1 session into IDB cleanly first
    await modQuota.sessionCache.cacheSave({
      hub: hk,
      id: 'ses_quota',
      events: [],
      lastSeq: 1,
      beforeSeq: 1,
      hasMoreBefore: false,
      updatedAt: 1000,
    })
    assert.equal(modQuota.sessionCache.__sessionCacheDebugStats().memoryEntries, 0)

    // Now simulate async QuotaExceededError (tx.onerror) on a newer save -> must fall back to RAM and beat stale IDB on cacheLoad!
    failMode = 'error'
    await modQuota.sessionCache.cacheSave({
      hub: hk,
      id: 'ses_quota',
      events: [],
      lastSeq: 9,
      beforeSeq: 1,
      hasMoreBefore: false,
      updatedAt: 2000,
    })
    assert.equal(modQuota.sessionCache.__sessionCacheDebugStats().memoryEntries, 1, 'sessionCache must retain RAM fallback on async IDB tx.onerror')
    const loadedSessErr = await modQuota.sessionCache.cacheLoad(hk, 'ses_quota')
    assert.equal(loadedSessErr?.lastSeq, 9, 'sessionCache.cacheLoad must return fresher RAM fallback instead of stale IDB row')

    await modQuota.draftBlobStore.saveDraftBlob('draft_quota_err', {
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
      kind: 'image',
      name: 'err.png',
      mediaType: 'image/png',
    })
    assert.equal(modQuota.draftBlobStore.__draftBlobDebugStats().memoryEntries, 1, 'draftBlobStore must retain RAM fallback on async IDB tx.onerror')
    assert.equal((await modQuota.draftBlobStore.loadDraftBlob('draft_quota_err'))?.name, 'err.png')

    // Also simulate async tx.onabort for both stores
    failMode = 'abort'
    await modQuota.sessionCache.cacheSave({
      hub: hk,
      id: 'ses_quota_abort',
      events: [],
      lastSeq: 42,
      beforeSeq: 1,
      hasMoreBefore: false,
      updatedAt: 3000,
    })
    assert.equal((await modQuota.sessionCache.cacheLoad(hk, 'ses_quota_abort'))?.lastSeq, 42, 'sessionCache must preserve & read RAM fallback on tx.onabort')

    await modQuota.draftBlobStore.saveDraftBlob('draft_quota_abort', {
      blob: new Blob([new Uint8Array([4, 5, 6])], { type: 'image/png' }),
      kind: 'image',
      name: 'abort.png',
      mediaType: 'image/png',
    })
    assert.equal((await modQuota.draftBlobStore.loadDraftBlob('draft_quota_abort'))?.name, 'abort.png', 'draftBlobStore must preserve & read RAM fallback on tx.onabort')

    mod.store.storeClear()
    mod.clearHub()
  } finally {
    g.localStorage = origLS
    g.window = origWin
    g.indexedDB = origIdb
    g.fetch = origFetch
    URL.createObjectURL = origCreateUrl
    URL.revokeObjectURL = origRevokeUrl
  }
})

test('PERF-6: Timeline.pushDelta + sessionStore live streaming ingestion (6,000 events) + docMedia HTML hardening', async () => {
  const g = globalThis as Record<string, any>
  const origLS = g.localStorage
  const origWin = g.window
  const ls = new Map<string, string>()
  g.localStorage = {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => { ls.set(k, String(v)) },
    removeItem: (k: string) => { ls.delete(k) },
    clear: () => { ls.clear() },
    key: (i: number) => [...ls.keys()][i] ?? null,
    get length() { return ls.size },
  }
  g.window = { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true }

  try {
    const mod = await loadWebBundle<any>(
      'perf-timeline-docmedia',
      `
        export * as store from './src/features/live/sessionStore.ts'
        export { Timeline } from './src/lib/api/timeline.ts'
        export { loadProtocol } from './src/lib/api/protocol.ts'
        export * as docMedia from './src/pages/docs/docMedia.ts'
        export { setHub, clearHub, stableHubKey } from './src/lib/api/index.ts'
      `,
    )
    const proto = await mod.loadProtocol()
    const tl = new mod.Timeline(proto)
    const sid = 'ses_tl_bench'

    // Generate 6,000 realistic protocol SessionEvents (200 turns × 30 events)
    const protoEvents: any[] = []
    let seq = 1
    for (let t = 1; t <= 200; t++) {
      const at = 1_760_000_000_000 + t * 10_000
      protoEvents.push({ sessionId: sid, seq: seq++, kind: 'user_message', input: `Q${t}`, inputId: `u_${t}`, evidence: 'acknowledged', agentPath: [], receivedAt: at })
      protoEvents.push({ sessionId: sid, seq: seq++, kind: 'turn_started', turn: t, agentPath: [], receivedAt: at + 10 })
      protoEvents.push({ sessionId: sid, seq: seq++, kind: 'tool_call_started', callId: `c_${t}`, tool: 'Read', toolKind: 'read', title: `src/f_${t}.ts`, input: JSON.stringify({ file_path: `src/f_${t}.ts` }), agentPath: [], receivedAt: at + 20 })
      protoEvents.push({ sessionId: sid, seq: seq++, kind: 'tool_call_ended', callId: `c_${t}`, result: 'ok', content: [{ type: 'text', text: 'ok' }], agentPath: [], receivedAt: at + 30 })
      for (let d = 0; d < 25; d++) {
        protoEvents.push({ sessionId: sid, seq: seq++, kind: 'text_delta', messageId: `m_${t}`, text: `token_${d} `, agentPath: [], receivedAt: at + 40 + d * 10 })
      }
      protoEvents.push({ sessionId: sid, seq: seq++, kind: 'turn_ended', turn: t, outcome: { kind: 'completed' }, agentPath: [], receivedAt: at + 410 })
    }
    assert.equal(protoEvents.length, 6_000)

    const tlT0 = performance.now()
    for (let i = 0; i < protoEvents.length; i++) {
      tl.pushDelta(protoEvents[i]!)
    }
    const tlMs = performance.now() - tlT0
    const tlRate = Math.round((protoEvents.length / tlMs) * 1000)

    // Now benchmark sessionStore.storeApplyEventBatch per-delta latency (1-event live SSE arrivals) over 3,000 events!
    const hub = { url: 'http://hub.tl.local', token: 'tok_tl' }
    mod.setHub(hub)
    const hk = mod.stableHubKey(hub)
    const entry = mod.store.storeEnsure(hk, sid)
    mod.store.applySnapshot(entry, {
      session: { id: sid, agentId: 'claude', title: 'TL Bench', state: 'running', startedBy: 'you', writes: true, createdAt: 1_760_000_000_000, lastAt: 1_760_000_000_000, lastSeq: 1 },
      events: protoEvents.slice(0, 1),
      asOfSeq: 1,
      cursor: 'seq:1',
      hasMoreBefore: false,
      oldestOrderSeq: 1,
      pendingRequests: [],
    })
    // Wait a tick for lazy `loadProtocol()` inside sessionStore to populate `proto` so incremental tail path runs
    await new Promise((r) => setTimeout(r, 20))
    const storeEarly: number[] = []
    const storeLate: number[] = []
    const stT0 = performance.now()
    for (let i = 1; i < 3_000; i++) {
      const s0 = performance.now()
      mod.store.storeApplyEventBatch(hk, sid, [protoEvents[i]!])
      const dt = performance.now() - s0
      if (i < 500) storeEarly.push(dt)
      else if (i >= 2_500) storeLate.push(dt)
    }
    const stMs = performance.now() - stT0

    // Benchmark docMedia on heavy HTML doc with 200 images & 200 external links
    const imgTags = Array.from({ length: 200 }, (_, i) => `<img src="./assets/chart_${i}.png" alt="c${i}" /><a href="https://example.com/${i}">link ${i}</a>`).join('\n')
    const htmlDoc = `<!doctype html><html><head><title>Heavy Report</title></head><body>${imgTags}</body></html>`
    const replacements = new Map(Array.from({ length: 200 }, (_, i) => [`./assets/chart_${i}.png`, `data:image/png;base64,AAAA${i}`]))
    const dmT0 = performance.now()
    const refs = mod.docMedia.findHtmlLocalImgRefs(htmlDoc, 'reports/q4.html')
    const hardened = mod.docMedia.hardenHtmlForSandbox(htmlDoc, replacements)
    const dmMs = performance.now() - dmT0
    assert.equal(refs.length, 200)
    assert.ok(hardened.includes('Content-Security-Policy'))

    console.log(
      `[PERF-6] Timeline.pushDelta (6,000 ev): ${fmt(tlMs)}ms (${tlRate} ev/s) | `
      + `sessionStore 1-ev SSE ingest (3,000 ev): total=${fmt(stMs)}ms earlyP50=${fmt(pct(storeEarly, 0.5))}ms lateP50=${fmt(pct(storeLate, 0.5))}ms lateP95=${fmt(pct(storeLate, 0.95))}ms | `
      + `docMedia (200 imgs+links): ${fmt(dmMs)}ms`,
    )
    mod.store.storeClear()
    mod.clearHub()
  } finally {
    g.localStorage = origLS
    g.window = origWin
  }
})
