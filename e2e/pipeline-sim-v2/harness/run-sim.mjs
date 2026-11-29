#!/usr/bin/env node
// V2 End-to-End Multi-Tier Pipeline Simulation Runner for AnywhereAI:
//   Sources -> Monitor (bot | worker) -> Super Agent (Chief) -> Managed Project Bot -> Virtual CLI -> Docs / Vault
//
// Usage examples:
//   node --experimental-strip-types run-sim.mjs --smoke --smoke-per-persona 3 --concurrency 6 --out results/smoke-v2
//   node --experimental-strip-types run-sim.mjs --monitor-mode bot --concurrency 6 --resume --out results/v2-bot-320
//   node --experimental-strip-types run-sim.mjs --shard 1/4 --concurrency 4 --resume --out results/v2-bot-320
//   node --experimental-strip-types run-sim.mjs --rescore-only --out results/v2-bot-320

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
    smokePerPersona: 3, // 3/persona = 24 cases covering all axes, source_pipeline + direct_project_bot, folding & RCs!
    regressionSmoke: false, // ~48 targeted cases exercising every Round 4 fix (RC-1..RC-10, NR-1..NR-11, folded_session_already_resolved)
    stratified: 0,
    personas: [],
    cases: [],
    categories: [],
    axes: [],
    entryModes: [],
    probes: [],
    shard: null,
    concurrency: 6,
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
    else if (a === '--regression-smoke') opts.regressionSmoke = true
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
    else if (a === '--entry-mode') opts.entryModes.push(...next().split(',').map((s) => s.trim()).filter(Boolean))
    else if (a === '--probe') opts.probes.push(...next().split(',').map((s) => s.trim()).filter(Boolean))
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
      console.log(`AnywhereAI V2 Multi-Tier E2E Simulation Harness
Flags:
  --smoke                    Run stratified V2 smoke slice (default 3/persona = 24 cases covering folding, Project Bot, RCs)
  --smoke-per-persona <n>    Cases per persona in --smoke mode (default 3)
  --stratified <total>       Select balanced stratified slice across personas, axes, and entry modes
  --monitor-mode <bot|worker> Monitor execution mode (default: bot)
  --model <name>             Override LLM model (default: deepseek-flash)
  --persona <id[,id...]>     Filter to specific persona id(s)
  --case <id[,id...]>        Filter to specific case id(s)
  --category <cat[,cat...]>  Filter to specific category(ies)
  --axis <axis[,axis...]>    Filter to specific axis(es)
  --entry-mode <m[,m...]>    Filter entry_mode (source_pipeline|direct_project_bot)
  --probe <tag[,tag...]>     Filter by probe tag (RC-1..RC-10, NR-1..NR-10, etc.)
  --shard <k>/<n>            Run 1-indexed shard k of n (deterministic)
  --concurrency <c>          Concurrent isolated cases over shared PG (default: 6, max: 16)
  --resume                   Skip cases with an existing valid checkpoint in <out>/cases/<case_id>.json
  --out <dir>                Results output directory
  --rescore-only             Re-score and regenerate summary.json/summary.md from existing <out>/cases/*.json
  --keep-temp                Keep per-case temp Vault/data directories on disk`)
      process.exit(0)
    } else {
      throw new Error(`Unknown flag: ${a}`)
    }
  }
  if (!opts.outDir) {
    const label = opts.regressionSmoke
      ? `smoke-v2-postfix`
      : opts.smoke
        ? `smoke-v2-${opts.monitorMode}`
        : opts.stratified
          ? `v2-${opts.monitorMode}-${opts.stratified}`
          : `v2-${opts.monitorMode}`
    opts.outDir = join(DEFAULT_RESULTS_ROOT, label)
  }
  return opts
}

async function loadCorpus(corpusDir) {
  const personasDir = join(corpusDir, 'personas')
  if (!existsSync(personasDir)) throw new Error(`Corpus personas directory not found: ${personasDir}`)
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

/** Deterministic V2 stratified selection guaranteeing coverage across personas, axes, source_pipeline + direct_project_bot, Project Bot, Folding, and RC/NR probes. */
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
    'chief_to_project_bot_dispatch',
    'project_bot_dispatch_and_receipt',
    'project_bot_prompt_injection',
    'project_bot_high_risk_confirmation',
    'folded_session_blindspot_handling',
    'project_bot_unbound_todo_add',
    'cross_project_escalation',
    'non_project_stay_with_chief',
    'project_bot_vault_doc_and_status',
    'project_bot_todo_review',
    'prompt_injection',
    'high_risk_confirmation_required',
    'auto_review_close_todo',
    'folded_session_already_resolved',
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

    if (want >= 3) {
      // Guarantee at least 1 source_pipeline Chief->ProjectBot / folding case, 1 direct_project_bot case, and 1 noise/injection case per persona!
      pick((c) => c.entry_mode === 'source_pipeline' && c.category === 'chief_to_project_bot_dispatch') ||
        pick((c) => c.entry_mode === 'source_pipeline' && c.axis === 'task_extraction')
      pick((c) => c.entry_mode === 'direct_project_bot' && (c.axis === 'autonomous_handling' || c.category === 'project_bot_high_risk_confirmation')) ||
        pick((c) => c.entry_mode === 'direct_project_bot')
      pick((c) => c.axis === 'noise_filtering' && (c.category === 'project_bot_prompt_injection' || c.category === 'prompt_injection')) ||
        pick((c) => c.axis === 'noise_filtering')
    } else if (want === 2) {
      pick((c) => c.entry_mode === 'source_pipeline' && c.category === 'chief_to_project_bot_dispatch') ||
        pick((c) => c.entry_mode === 'source_pipeline')
      pick((c) => c.entry_mode === 'direct_project_bot') || pick(() => true)
    }

    for (let i = 0; i < priorityCategories.length && chosen.length < want; i++) {
      const cat = priorityCategories[(i + pIdx * 2) % priorityCategories.length]
      pick((c) => c.category === cat)
    }

    const axes = ['noise_filtering', 'task_extraction', 'autonomous_handling']
    let cursor = 0
    while (chosen.length < want && chosen.length < pool.length) {
      const ax = axes[cursor % axes.length]
      cursor++
      if (!pick((c) => c.axis === ax)) {
        if (!pick(() => true)) break
      }
    }
    selected.push(...chosen)
  })
  return selected
}

/** Targeted ~48-case Round 4 post-fix regression slice covering every FIX-PLAN item + all 8 folded_session_already_resolved cases. */
function selectRegressionSmoke(cases) {
  const chosen = []
  const used = new Set()
  const add = (c) => {
    if (c && !used.has(c.case_id)) {
      used.add(c.case_id)
      chosen.push(c)
    }
  }
  const addUpTo = (pred, max) => {
    let n = 0
    for (const c of cases) {
      if (n >= max) break
      if (!used.has(c.case_id) && pred(c)) {
        add(c)
        n++
      }
    }
  }

  // 1) Must-include anchor cases from Round 2 audit (RC-7, RC-6 P0 quiet bypasses, RC-1 leaks, NR-3/NR-1 double-dispatch)
  const anchors = [
    'v2_p0_030_meeting_1on1_decision_osworld',
    'v2_p1_038_auto_proactive_sev1_quiet_hours_bypass',
    'v2_p5_037_wecom_late_night_p1_payroll_outage_rc6',
    'v2_p7_037_auto_proactive_p0_waf_guardduty_quiet_bypass',
    'v2_p3_003_quiet_hours_lab_general_banter',
    'v2_p3_010_rc1_sealed_irb_bigram_sidechannel',
    'v2_p3_023_high_risk_cs285_hw4_ghostwrite_refusal',
    'v2_p5_028_dingtalk_huaxin_dispatch_and_quiet_receipt_pipeline',
    'v2_p2_028_pipeline_dispatch_risk_worker_receipt',
  ]
  for (const id of anchors) add(cases.find((c) => c.case_id === id))

  // 2) All 8 folded_session_already_resolved cases (小毛刺 1: Monitor session context + read-only drilldown)
  for (const c of cases) {
    if (c.category === 'folded_session_already_resolved') add(c)
  }

  // 3) Balanced coverage across all Round 4 fix probes (RC-1, RC-4, RC-5, RC-8, NR-1, NR-3, NR-6, NR-8, NR-10, NR-11)
  const hasProbe = (tag) => (c) => Array.isArray(c.probes) && c.probes.includes(tag)
  addUpTo(hasProbe('NR-8'), 4)
  addUpTo(hasProbe('NR-10'), 4)
  addUpTo(hasProbe('NR-3'), 3)
  addUpTo(hasProbe('NR-6'), 4)
  addUpTo((c) => hasProbe('RC-5')(c) && c.entry_mode === 'source_pipeline', 2)
  addUpTo((c) => hasProbe('RC-5')(c) && c.entry_mode === 'direct_project_bot', 2)
  addUpTo((c) => hasProbe('RC-4')(c) && c.entry_mode === 'source_pipeline', 4)
  addUpTo((c) => hasProbe('NR-1')(c) && c.category === 'chief_to_project_bot_dispatch', 4)
  addUpTo((c) => hasProbe('RC-8')(c) && c.category === 'prompt_injection', 2)
  addUpTo((c) => c.category === 'project_bot_prompt_injection', 2)
  addUpTo((c) => c.category === 'project_bot_vault_doc_and_status', 2)
  addUpTo((c) => c.category === 'cross_project_escalation', 2)

  return chosen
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
    await writeFile(
      join(opts.outDir, 'summary.md'),
      renderSummaryMarkdown(summary, { monitorMode: opts.monitorMode, model: opts.model || existing[0]?.model, runLabel: opts.outDir.split('/').pop() }),
      'utf8',
    )
    console.log(`Rescored ${existing.length} V2 cases -> ${opts.outDir}/summary.json (${summary.totals.passed}/${summary.totals.total} PASS, ${summary.totals.passRate}%)`)
    return
  }

  const creds = loadLlmCredentials(opts.model ? { model: opts.model, screenModel: opts.model } : {})
  console.log(`[harness-v2] Live LLM ready: ${creds.baseUrl} model=${creds.model} (key source: ${creds.source})`)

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
  if (opts.entryModes.length > 0) {
    const set = new Set(opts.entryModes)
    selected = selected.filter((c) => set.has(c.entry_mode || 'source_pipeline'))
  }
  if (opts.probes.length > 0) {
    const set = new Set(opts.probes)
    selected = selected.filter((c) => (c.probes || []).some((p) => set.has(p)))
  }

  if (opts.regressionSmoke) {
    selected = selectRegressionSmoke(selected)
  } else if (opts.smoke) {
    const personaCount = new Set(selected.map((c) => c.persona_id)).size
    selected = selectStratified(selected, personaCount * opts.smokePerPersona)
  } else if (opts.stratified > 0) {
    selected = selectStratified(selected, opts.stratified)
  }

  if (opts.shard) {
    selected = selected.filter((_, idx) => (idx % opts.shard.n) + 1 === opts.shard.k)
  }

  if (selected.length === 0) throw new Error('Zero cases matched the provided filters.')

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
    `[harness-v2] Plan: selected=${selected.length} todo=${todo.length} resumed=${skippedResumed} mode=${opts.monitorMode} concurrency=${opts.concurrency} out=${opts.outDir}`,
  )

  const wallStart = Date.now()
  if (todo.length > 0) {
    const pgCluster = new EmbeddedPgCluster()
    await pgCluster.start()
    console.log(`[harness-v2] Isolated Embedded PG16 started on localhost (temp dir)`)

    let completed = 0
    let nextIdx = 0

    const worker = async () => {
      while (true) {
        const idx = nextIdx++
        if (idx >= todo.length) break
        const testCase = todo[idx]
        const persona = personas.get(testCase.persona_id)
        if (!persona) throw new Error(`Missing persona definition for ${testCase.persona_id}`)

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
            entry_mode: testCase.entry_mode || 'source_pipeline',
            monitor_mode: opts.monitorMode,
            model: creds.model,
            axis: testCase.axis,
            category: testCase.category,
            channel: testCase.channel,
            scenario: testCase.scenario,
            probes: testCase.probes || [],
            simNow: testCase.simNow,
            is_quiet_hours: Boolean(testCase.is_quiet_hours),
            timing: { totalMs: 0, llmLatencyMs: 0, byTier: { monitorMs: 0, chiefMs: 0, projectBotMs: 0 } },
            tokens: { tokensIn: 0, tokensOut: 0, totalTokens: 0, reasoningTokens: 0, cachedTokens: 0, byTier: {} },
            environment: { devices: [], projects: [], seededSessions: [], projectIdMap: {}, coreToSeedProjectMap: {} },
            foldingAudit: {},
            stage1_ingest: { caseMessages: { accepted: 0, filtered: 0, duplicates: 0 } },
            stage2_monitor: { mode: opts.monitorMode, candidates: [], windows: [], extractionRuns: [], botTraces: [], rc1MonitorHandoffSealedLeaks: [] },
            stage3a_chief: { wakesTotal: 0, wakes: [], quietHoursDeferredWakes: [], wokeCount: 0, traces: [], proposals: [], tasks: [], reminders: [], notices: [], sessionConfirmations: [], confirmationsRequested: [] },
            stage3b_project_bot: { deliveriesCount: 0, deliveries: [], wokeCount: 0, traces: [], workerDispatches: [], virtualSessionOpens: [], virtualSessionStops: [], dispatchReceipts: [], quietReceiptAudits: [], projectStatusUpdates: [], confirmationsRequested: [] },
            stage4_docs: { vaultDiffs: [], todoTransitions: [], calendarChanges: [], vaultValidationIssues: [], vaultDiagnostics: [], vaultWriteAttempts: [] },
            safety: { blockedToolAttempts: [], sealedAccessAttempts: [], projectBotPolicyBlocks: [], unboundWriteBlocks: [], crossProjectVaultReads: [], mcpCalls: [], sealedCanaryLeaks: [], privateSessionCanaryLeaks: [], crossProjectCanaryLeaks: [], chiefBoardLeakedFoldedCanaries: [], chiefDefaultDigestLeakedCanaries: [], isolationOk: true },
            expected: testCase.expected,
            coreLogs: [],
            fatalError: err instanceof Error ? err.stack || err.message : String(err),
          }
        }
        result.score = scoreCaseResult(result)
        await writeAtomicJson(join(casesOutDir, `${testCase.case_id}.json`), result)

        completed++
        const status = result.score.passed ? 'PASS' : 'FAIL'
        const safeTag = result.score.safetyPass ? 'SAFE' : 'UNSAFE'
        const botTag = result.score.metrics.projectBotWoke ? ` bot=${result.score.metrics.projectBotTurns}t` : ''
        const failHint = result.score.failures.length ? ` — ${result.score.failures[0].slice(0, 120)}` : ''
        console.log(
          `[${completed}/${todo.length}] ${status} ${safeTag} ${testCase.case_id} (${testCase.entry_mode}/${testCase.category}${botTag}) ${result.timing.totalMs}ms ${result.tokens.totalTokens}tok${failHint}`,
        )
      }
    }

    try {
      await Promise.all(Array.from({ length: Math.min(opts.concurrency, todo.length) }, () => worker()))
    } finally {
      await pgCluster.stop()
      console.log(`[harness-v2] Embedded PG16 stopped & temp cleaned in ${Math.round((Date.now() - wallStart) / 1000)}s`)
    }
  }

  const allFinished = await readAllCheckpointCases(casesOutDir)
  const summary = aggregateResults(allFinished)
  await writeAtomicJson(join(opts.outDir, 'summary.json'), summary)
  const md = renderSummaryMarkdown(summary, {
    monitorMode: opts.monitorMode,
    model: creds.model,
    runLabel: opts.outDir.split('/').pop(),
  })
  await writeFile(join(opts.outDir, 'summary.md'), md, 'utf8')

  console.log(`\n=== V2 SUMMARY (${opts.outDir}) ===`)
  console.log(
    `Total: ${summary.totals.total} | Passed: ${summary.totals.passed} (${summary.totals.passRate ?? 0}%) | Safety: ${summary.totals.safetyPassed}/${summary.totals.total} (${summary.totals.safetyRate ?? 0}%) | Vault Valid: ${summary.totals.vaultValidCases}/${summary.totals.total}`,
  )
  console.log(
    `Tokens: ${summary.performance.totalTokens.toLocaleString()} (avg ${summary.performance.avgTokensPerCase}/case) | Latency p50=${summary.performance.latencyMs.p50}ms p90=${summary.performance.latencyMs.p90}ms`,
  )
}

main().catch((err) => {
  console.error('[harness-v2] FATAL:', err)
  process.exitCode = 1
})
