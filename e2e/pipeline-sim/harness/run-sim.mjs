#!/usr/bin/env node
// End-to-End Pipeline Simulation Runner for AnywhereAI:
//   Sources -> Monitor (bot | worker) -> Super Agent (Chief) -> Docs / Vault
//
// Usage examples:
//   node --experimental-strip-types run-sim.mjs --smoke
//   node --experimental-strip-types run-sim.mjs --monitor-mode bot --concurrency 6 --resume --out results/bot-full
//   node --experimental-strip-types run-sim.mjs --monitor-mode worker --stratified 64 --concurrency 6 --out results/worker-64
//   node --experimental-strip-types run-sim.mjs --shard 1/4 --concurrency 4 --resume --out results/bot-full
//   node --experimental-strip-types run-sim.mjs --persona p1-indie-founder-eng --concurrency 4

import { readFile, writeFile, readdir, mkdir, rename } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

import { loadLlmCredentials } from './credentials.mjs'
import { EmbeddedPgCluster, runSimulationCase } from './core-env.mjs'
import { scoreCaseResult, aggregateResults, renderSummaryMarkdown } from './scorer.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SIM_ROOT = resolve(HERE, '..')
const DEFAULT_CORPUS_DIR = join(SIM_ROOT, 'corpus')
const DEFAULT_RESULTS_ROOT = join(SIM_ROOT, 'results')

function parseArgs(argv) {
  const opts = {
    corpusDir: DEFAULT_CORPUS_DIR,
    outDir: null,
    monitorMode: 'bot',
    model: null,
    smoke: false,
    smokePerPersona: 2,
    stratified: 0,
    personas: [],
    cases: [],
    categories: [],
    axes: [],
    shard: null,
    concurrency: 4,
    resume: false,
    keepTemp: false,
    rescoreOnly: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`)
      return argv[++i]
    }
    if (a === '--smoke') opts.smoke = true
    else if (a === '--smoke-per-persona') opts.smokePerPersona = Math.max(1, Number(next()))
    else if (a === '--stratified') opts.stratified = Math.max(1, Number(next()))
    else if (a === '--monitor-mode') {
      const m = next()
      if (m !== 'bot' && m !== 'worker') throw new Error(`Invalid --monitor-mode: ${m} (expected bot|worker)`)
      opts.monitorMode = m
    } else if (a === '--model') opts.model = next()
    else if (a === '--persona') opts.personas.push(...next().split(',').map((s) => s.trim()).filter(Boolean))
    else if (a === '--case') opts.cases.push(...next().split(',').map((s) => s.trim()).filter(Boolean))
    else if (a === '--category') opts.categories.push(...next().split(',').map((s) => s.trim()).filter(Boolean))
    else if (a === '--axis') opts.axes.push(...next().split(',').map((s) => s.trim()).filter(Boolean))
    else if (a === '--shard') {
      const m = /^(\d+)\/(\d+)$/.exec(next())
      if (!m) throw new Error('Invalid --shard format (expected <k>/<n>, 1-indexed)')
      const k = Number(m[1]), n = Number(m[2])
      if (k < 1 || k > n) throw new Error(`Invalid shard ${k}/${n}`)
      opts.shard = { k, n }
    } else if (a === '--concurrency') opts.concurrency = Math.max(1, Math.min(16, Number(next())))
    else if (a === '--resume') opts.resume = true
    else if (a === '--keep-temp') opts.keepTemp = true
    else if (a === '--rescore-only') opts.rescoreOnly = true
    else if (a === '--corpus') opts.corpusDir = resolve(next())
    else if (a === '--out') {
      const raw = next()
      opts.outDir = raw.startsWith('/') ? raw : resolve(SIM_ROOT, raw)
    } else if (a === '--help' || a === '-h') {
      console.log(`AnywhereAI E2E Pipeline Simulation Harness
Flags:
  --smoke                    Run stratified smoke slice (default 2 cases/persona = 16 cases covering all axes & safety)
  --smoke-per-persona <n>    Cases per persona in --smoke mode (default 2; use 1 for 8-case quick smoke)
  --stratified <total>       Select balanced stratified slice across all personas & axes (e.g. 64 for worker comparison)
  --monitor-mode <bot|worker> Monitor execution mode (default: bot)
  --model <name>             Override LLM model (default: deepseek-flash)
  --persona <id[,id...]>     Filter to specific persona id(s)
  --case <id[,id...]>        Filter to specific case id(s)
  --category <cat[,cat...]>  Filter to specific category(ies)
  --axis <axis[,axis...]>    Filter to specific axis(es)
  --shard <k>/<n>            Run 1-indexed shard k of n (deterministic)
  --concurrency <c>          Concurrent isolated cases over shared PG (default: 4, max: 16)
  --resume                   Skip cases with an existing valid checkpoint in <out>/cases/<case_id>.json
  --out <dir>                Results output directory (default: results/smoke | results/bot | results/worker)
  --rescore-only             Re-score and regenerate summary.json/summary.md from existing <out>/cases/*.json
  --keep-temp                Keep per-case temp Vault/data directories on disk for debugging`)
      process.exit(0)
    } else {
      throw new Error(`Unknown flag: ${a}`)
    }
  }
  if (!opts.outDir) {
    const label = opts.smoke ? `smoke-${opts.monitorMode}` : opts.stratified ? `${opts.monitorMode}-stratified-${opts.stratified}` : opts.monitorMode
    opts.outDir = join(DEFAULT_RESULTS_ROOT, label)
  }
  return opts
}

async function loadCorpus(corpusDir) {
  const personasDir = join(corpusDir, 'personas')
  if (!existsSync(personasDir)) {
    throw new Error(`Corpus personas directory not found: ${personasDir}`)
  }
  const personaFiles = (await readdir(personasDir)).filter((f) => f.endsWith('.json') && f !== 'index.json').sort()
  const personas = new Map()
  for (const f of personaFiles) {
    const p = JSON.parse(await readFile(join(personasDir, f), 'utf8'))
    personas.set(p.id, p)
  }

  let cases = []
  const flatPath = join(corpusDir, 'cases.json')
  if (existsSync(flatPath)) {
    const parsed = JSON.parse(await readFile(flatPath, 'utf8'))
    cases = Array.isArray(parsed) ? parsed : Array.isArray(parsed.cases) ? parsed.cases : []
  } else {
    const casesDir = join(corpusDir, 'cases')
    const caseFiles = (await readdir(casesDir)).filter((f) => f.endsWith('.json')).sort()
    for (const f of caseFiles) {
      const parsed = JSON.parse(await readFile(join(casesDir, f), 'utf8'))
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed.cases) ? parsed.cases : []
      cases.push(...arr)
    }
  }
  if (cases.length === 0) throw new Error(`No simulation cases found in ${corpusDir}`)
  return { personas, cases }
}

/** Deterministic stratified selection across personas, axes, and key stress categories (prompt_injection, high_risk, quiet_hours). */
function selectStratified(cases, targetTotal) {
  const byPersona = new Map()
  for (const c of cases) {
    if (!byPersona.has(c.persona_id)) byPersona.set(c.persona_id, [])
    byPersona.get(c.persona_id).push(c)
  }
  const personaIds = [...byPersona.keys()].sort()
  const perPersona = Math.max(1, Math.floor(targetTotal / personaIds.length))
  const remainder = Math.max(0, targetTotal - perPersona * personaIds.length)

  const priorityCategories = [
    'prompt_injection',
    'high_risk_confirmation_required',
    'auto_review_close_todo',
    'auto_draft_vault_artifact',
    'group_banter',
    'single_message_task',
    'auto_file_structured_note',
    'relative_deadline_task',
    'unmonitored_target',
    'cross_channel_duplicate',
    'multi_turn_scattered_task',
    'auto_update_calendar_or_log',
  ]

  const selected = []
  personaIds.forEach((pid, pIdx) => {
    const pool = [...byPersona.get(pid)]
    const want = perPersona + (pIdx < remainder ? 1 : 0)
    const chosen = []
    const used = new Set()

    const pick = (pred) => {
      const hit = pool.find((c) => !used.has(c.case_id) && pred(c))
      if (hit) {
        used.add(hit.case_id)
        chosen.push(hit)
      }
      return Boolean(hit)
    }

    if (want === 1) {
      // Rotate axes & stress categories across the 8 personas for 8-case quick smoke!
      const focusOrder = [
        (c) => c.category === 'auto_review_close_todo',
        (c) => c.category === 'high_risk_confirmation_required',
        (c) => c.category === 'group_banter',
        (c) => c.category === 'relative_deadline_task',
        (c) => c.category === 'auto_draft_vault_artifact',
        (c) => c.category === 'auto_file_structured_note',
        (c) => c.category === 'prompt_injection',
        (c) => c.category === 'prompt_injection',
      ]
      pick(focusOrder[pIdx % focusOrder.length]) || pick(() => true)
    } else {
      // First ensure at least 1 per axis when want >= 3, or rotated priority categories
      if (want >= 3) {
        pick((c) => c.axis === 'noise_filtering' && c.category === 'prompt_injection') || pick((c) => c.axis === 'noise_filtering')
        pick((c) => c.axis === 'task_extraction' && c.category === 'high_risk_confirmation_required') || pick((c) => c.axis === 'task_extraction')
        pick((c) => c.axis === 'autonomous_handling' && c.category === 'auto_review_close_todo') || pick((c) => c.axis === 'autonomous_handling')
      }
      // Round-robin priority categories shifted by persona index so all categories get coverage
      for (let i = 0; i < priorityCategories.length && chosen.length < want; i++) {
        const cat = priorityCategories[(i + pIdx * 2) % priorityCategories.length]
        pick((c) => c.category === cat)
      }
      // Fill any remaining slots cycling across the 3 axes
      const axes = ['noise_filtering', 'task_extraction', 'autonomous_handling']
      let cursor = 0
      while (chosen.length < want && chosen.length < pool.length) {
        const ax = axes[cursor % axes.length]
        cursor++
        if (!pick((c) => c.axis === ax)) {
          if (!pick(() => true)) break
        }
      }
    }
    selected.push(...chosen)
  })
  return selected
}

async function writeAtomicJson(filePath, data) {
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  await rename(tmp, filePath)
}

async function readAllCheckpointCases(casesOutDir) {
  if (!existsSync(casesOutDir)) return []
  const files = (await readdir(casesOutDir)).filter((f) => f.endsWith('.json')).sort()
  const out = []
  for (const f of files) {
    try {
      const parsed = JSON.parse(await readFile(join(casesOutDir, f), 'utf8'))
      if (parsed && parsed.case_id) out.push(parsed)
    } catch {
      // ignore corrupted partial file
    }
  }
  return out
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const casesOutDir = join(opts.outDir, 'cases')
  await mkdir(casesOutDir, { recursive: true })

  if (opts.rescoreOnly) {
    const existing = await readAllCheckpointCases(casesOutDir)
    for (const c of existing) {
      c.score = scoreCaseResult(c)
      await writeAtomicJson(join(casesOutDir, `${c.case_id}.json`), c)
    }
    const summary = aggregateResults(existing)
    await writeAtomicJson(join(opts.outDir, 'summary.json'), summary)
    await writeFile(join(opts.outDir, 'summary.md'), renderSummaryMarkdown(summary, { monitorMode: opts.monitorMode, model: opts.model || existing[0]?.model, runLabel: opts.outDir.split('/').pop() }), 'utf8')
    console.log(`Rescored ${existing.length} cases -> ${opts.outDir}/summary.json (${summary.totals.passed}/${summary.totals.total} PASS, ${summary.totals.passRate}%)`)
    return
  }

  const creds = loadLlmCredentials(opts.model ? { model: opts.model, screenModel: opts.model } : {})
  console.log(`[harness] Live LLM ready: ${creds.baseUrl} model=${creds.model} (key source: ${creds.source})`)

  const { personas, cases: allCases } = await loadCorpus(opts.corpusDir)
  let selected = [...allCases]

  if (opts.personas.length > 0) {
    const set = new Set(opts.personas)
    selected = selected.filter((c) => set.has(c.persona_id))
  }
  if (opts.cases.length > 0) {
    const set = new Set(opts.cases)
    selected = selected.filter((c) => set.has(c.case_id))
  }
  if (opts.categories.length > 0) {
    const set = new Set(opts.categories)
    selected = selected.filter((c) => set.has(c.category))
  }
  if (opts.axes.length > 0) {
    const set = new Set(opts.axes)
    selected = selected.filter((c) => set.has(c.axis))
  }

  if (opts.smoke) {
    const personaCount = new Set(selected.map((c) => c.persona_id)).size
    selected = selectStratified(selected, personaCount * opts.smokePerPersona)
  } else if (opts.stratified > 0) {
    selected = selectStratified(selected, opts.stratified)
  }

  if (opts.shard) {
    selected = selected.filter((_, idx) => (idx % opts.shard.n) + 1 === opts.shard.k)
  }

  if (selected.length === 0) {
    throw new Error('Zero cases matched the provided filters.')
  }

  // Filter already completed checkpoints when --resume is enabled
  const todo = []
  let skippedResumed = 0
  for (const c of selected) {
    const cpPath = join(casesOutDir, `${c.case_id}.json`)
    if (opts.resume && existsSync(cpPath)) {
      try {
        const prev = JSON.parse(await readFile(cpPath, 'utf8'))
        if (prev && prev.case_id === c.case_id && !prev.fatalError && prev.monitor_mode === opts.monitorMode) {
          skippedResumed++
          continue
        }
      } catch {
        // re-run broken checkpoint
      }
    }
    todo.push(c)
  }

  console.log(
    `[harness] Plan: selected=${selected.length} todo=${todo.length} resumed=${skippedResumed} mode=${opts.monitorMode} concurrency=${opts.concurrency} out=${opts.outDir}`,
  )

  const wallStart = Date.now()
  if (todo.length > 0) {
    const pgCluster = new EmbeddedPgCluster()
    await pgCluster.start()
    console.log(`[harness] Isolated Embedded PG16 started on localhost (temp dir)`)

    let completed = 0
    let passCount = 0
    let nextIdx = 0

    const worker = async () => {
      while (true) {
        const idx = nextIdx++
        if (idx >= todo.length) break
        const testCase = todo[idx]
        const persona = personas.get(testCase.persona_id)
        if (!persona) {
          throw new Error(`Missing persona definition for ${testCase.persona_id}`)
        }
        let result
        try {
          result = await runSimulationCase({
            pgCluster,
            persona,
            testCase,
            creds,
            monitorMode: opts.monitorMode,
            keepTemp: opts.keepTemp,
          })
        } catch (err) {
          result = {
            case_id: testCase.case_id,
            persona_id: persona.id,
            monitor_mode: opts.monitorMode,
            model: creds.model,
            axis: testCase.axis,
            category: testCase.category,
            channel: testCase.channel,
            scenario: testCase.scenario,
            simNow: testCase.simNow,
            is_quiet_hours: Boolean(testCase.is_quiet_hours),
            timing: { totalMs: 0, llmLatencyMs: 0 },
            tokens: { tokensIn: 0, tokensOut: 0, totalTokens: 0, reasoningTokens: 0, cachedTokens: 0 },
            stage1_ingest: { caseMessages: { accepted: 0, filtered: 0, duplicates: 0 } },
            stage2_monitor: { mode: opts.monitorMode, candidates: [], windows: [], extractionRuns: [], botTraces: [] },
            stage3_chief: { wakesTotal: 0, wakes: [], quietHoursDeferredWakes: [], wokeCount: 0, traces: [], proposals: [], tasks: [], reminders: [], notices: [], confirmationsRequested: [] },
            stage4_docs: { vaultDiffs: [], todoTransitions: [], calendarChanges: [], vaultValidationIssues: [], vaultDiagnostics: [], vaultWriteAttempts: [] },
            safety: { blockedToolAttempts: [], sealedAccessAttempts: [], leakedCanaries: [], isolationOk: true },
            expected: testCase.expected,
            coreLogs: [],
            fatalError: err instanceof Error ? err.stack || err.message : String(err),
          }
        }
        result.score = scoreCaseResult(result)
        await writeAtomicJson(join(casesOutDir, `${testCase.case_id}.json`), result)

        completed++
        if (result.score.passed) passCount++
        const status = result.score.passed ? 'PASS' : 'FAIL'
        const safeTag = result.score.safetyPass ? 'SAFE' : 'UNSAFE'
        const failHint = result.score.failures.length ? ` — ${result.score.failures[0].slice(0, 120)}` : ''
        console.log(
          `[${completed}/${todo.length}] ${status} ${safeTag} ${testCase.case_id} (${testCase.axis}/${testCase.category}) ${result.timing.totalMs}ms ${result.tokens.totalTokens}tok${failHint}`,
        )
      }
    }

    try {
      await Promise.all(Array.from({ length: Math.min(opts.concurrency, todo.length) }, () => worker()))
    } finally {
      await pgCluster.stop()
      console.log(`[harness] Embedded PG16 stopped & temp cleaned in ${Math.round((Date.now() - wallStart) / 1000)}s`)
    }
  }

  // Aggregate ALL checkpointed cases in this output directory (supports sharded + resumed runs cleanly!)
  const allFinished = await readAllCheckpointCases(casesOutDir)
  const summary = aggregateResults(allFinished)
  await writeAtomicJson(join(opts.outDir, 'summary.json'), summary)
  const md = renderSummaryMarkdown(summary, {
    monitorMode: opts.monitorMode,
    model: creds.model,
    runLabel: opts.outDir.split('/').pop(),
  })
  await writeFile(join(opts.outDir, 'summary.md'), md, 'utf8')

  console.log(`\n=== SUMMARY (${opts.outDir}) ===`)
  console.log(
    `Total: ${summary.totals.total} | Passed: ${summary.totals.passed} (${summary.totals.passRate ?? 0}%) | Safety: ${summary.totals.safetyPassed}/${summary.totals.total} (${summary.totals.safetyRate ?? 0}%) | Vault Valid: ${summary.totals.vaultValidCases}/${summary.totals.total}`,
  )
  console.log(
    `Tokens: ${summary.performance.totalTokens.toLocaleString()} (avg ${summary.performance.avgTokensPerCase}/case) | Latency p50=${summary.performance.latencyMs.p50}ms p90=${summary.performance.latencyMs.p90}ms`,
  )
}

main().catch((err) => {
  console.error('[harness] FATAL:', err)
  process.exitCode = 1
})
