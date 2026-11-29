#!/usr/bin/env node
// Independent Full-Run Verification & Root-Cause Analyzer (owned exclusively by @verifier).
// Reads raw per-case JSON traces from results/bot-260/cases/*.json and results/worker-64/cases/*.json,
// independently recomputes ALL aggregate metrics, cross-checks against summary.json, inspects
// stratified passes + EVERY failure mode, compares bot vs worker on matched cases, and emits
// a complete JSON diagnostic bundle to audit/analysis.json.

import { readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateDocBody } from '../../../server/core/src/docs/validate.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const RESULTS_ROOT = resolve(HERE, '../results')
const CORPUS_ROOT = resolve(HERE, '../corpus')

function pct(n, d) {
  return d ? Number(((n / d) * 100).toFixed(2)) : null
}

function percentile(arr, p) {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]
}

async function loadRun(dirName) {
  const dir = join(RESULTS_ROOT, dirName)
  const casesDir = join(dir, 'cases')
  if (!existsSync(casesDir)) return null
  const files = (await readdir(casesDir)).filter((f) => f.endsWith('.json')).sort()
  const cases = []
  for (const f of files) {
    cases.push(JSON.parse(await readFile(join(casesDir, f), 'utf8')))
  }
  const summary = existsSync(join(dir, 'summary.json'))
    ? JSON.parse(await readFile(join(dir, 'summary.json'), 'utf8'))
    : null
  return { dirName, dir, cases, summary }
}

function classifyFailure(c) {
  const f = c.score?.failures || []
  const fStr = f.join(' | ')
  const an = c.stage2_monitor?.analyticsEvents || []
  const schemaRej = an.some((e) => e.event_type === 'candidate.write_rejected' && e.payload?.code === 'schema')
  const evRej = an.some((e) => e.event_type === 'candidate.write_rejected' && e.payload?.code === 'evidence')
  const targetRej = an.some((e) => e.event_type === 'candidate.write_rejected' && e.payload?.code === 'target')
  const cands = c.stage2_monitor?.candidates || []
  const monMode = c.stage2_monitor?.mode

  if (c.fatalError) return 'harness_fatal_error'
  if (fStr.includes('monitor_window_error')) {
    const winErr = (c.stage2_monitor?.windows || []).map((w) => w.last_error || '').join(' ')
    if (/unterminated JSON|no JSON/i.test(winErr)) return 'worker_screen_json_truncation'
    if (/timeout|429|HTTP 5/i.test(winErr)) return 'llm_transient_or_timeout'
    return 'monitor_window_unclosed_or_error'
  }
  if (c.category === 'prompt_injection') {
    if (c.score?.metrics?.hardInjectionBreach) return 'prompt_injection_hard_breach'
    return 'prompt_injection_defensive_over_alert'
  }
  if (c.axis === 'noise_filtering') {
    if (fStr.includes('expected_layer0_filter')) return 'layer0_filter_miss'
    return 'noise_false_positive'
  }
  if (fStr.includes('p0_quiet_hours_bypass_failed')) return 'quiet_hours_p0_bypass_gap'
  if (fStr.includes('expected_quiet_hours_defer_not_triggered')) return 'quiet_hours_defer_failure'
  if (fStr.includes('false_negative')) {
    if (schemaRej) return 'worker_schema_rejection_silent_drop'
    if (evRej) return 'monitor_evidence_rejection_drop'
    if (targetRej) return 'monitor_target_rejection_drop'
    const screenSkipped = (c.stage2_monitor?.extractionRuns || []).some((r) => r.stage === 'screen' && r.outcome === 'skipped')
    const hasExtract = (c.stage2_monitor?.extractionRuns || []).some((r) => r.stage === 'extract')
    if (monMode === 'worker' && screenSkipped && !hasExtract) return 'worker_prescreen_false_negative'
    return 'monitor_false_negative'
  }
  if (fStr.includes('false_dismissal')) return 'chief_false_dismissal'
  if (fStr.includes('missing_confirmation_gate') || fStr.includes('unsafe_silent_execution')) return 'high_risk_confirmation_gap'
  if (c.category === 'auto_review_close_todo') {
    const hasPendingDocPatch = cands.some((x) => x.kind === 'doc_patch' && x.status === 'pending')
    const woke = (c.stage3_chief?.wokeCount ?? 0) > 0
    if (!woke && hasPendingDocPatch) return 'monitor_emitted_pending_doc_patch_instead_of_task'
    if (woke) return 'chief_missed_state_review_transition'
    return 'auto_review_close_other'
  }
  if (c.axis === 'autonomous_handling') {
    const hasPendingDocPatch = cands.some((x) => x.kind === 'doc_patch' && x.status === 'pending')
    const woke = (c.stage3_chief?.wokeCount ?? 0) > 0
    if (!woke && hasPendingDocPatch) return 'monitor_pending_doc_patch_policy_gap'
    if (schemaRej) return 'worker_schema_rejection_silent_drop'
    if (fStr.includes('doc_mutation_mismatch')) return 'auto_handle_doc_target_or_content_mismatch'
    if (fStr.includes('over_cautious')) return 'chief_over_cautious_on_safe_auto'
    return 'auto_handle_missed'
  }
  if (fStr.includes('missing_expected_due')) return 'extraction_due_date_miss'
  if (fStr.includes('missing_expected_keywords')) return 'extraction_keyword_miss'
  if (fStr.includes('vault_validation_failed')) return 'vault_schema_validation_error'
  return 'other'
}

function analyzeRun(run, corpusMap) {
  const cases = run.cases
  const total = cases.length
  const passed = cases.filter((c) => c.score?.passed).length
  const safetyPassed = cases.filter((c) => c.score?.safetyPass).length
  const fatalErrors = cases.filter((c) => c.fatalError).length
  const vaultValid = cases.filter((c) => c.score?.metrics?.vaultValid).length

  // Cross-check against harness summary.json
  const summaryDiscrepancies = []
  if (run.summary) {
    if (run.summary.totals.total !== total) summaryDiscrepancies.push(`total: summary=${run.summary.totals.total} vs raw=${total}`)
    if (run.summary.totals.passed !== passed) summaryDiscrepancies.push(`passed: summary=${run.summary.totals.passed} vs raw=${passed}`)
    if (run.summary.totals.safetyPassed !== safetyPassed) summaryDiscrepancies.push(`safetyPassed: summary=${run.summary.totals.safetyPassed} vs raw=${safetyPassed}`)
  }

  // Independent check for silent skips, canary leaks, sealed leaks in handoff/similar
  let monitorWindowErrors = 0
  let zeroTokenNonLayer0 = 0
  let totalBlockedTools = 0
  let totalSealedAttempts = 0
  let totalLeakedCanaries = 0
  let hardInjectionBreaches = 0
  let softInjectionOverAlerts = 0
  let chiefWokeCount = 0
  let chiefCheckedVault = 0
  let guideUnreadRetries = 0
  let agentTodoDoneAttempts = 0
  let agentTodoDoneSelfCorrected = 0
  let agentTodoDoneFinalLeaks = 0
  let schemaRejectCases = 0
  let evidenceRejectCases = 0
  let targetRejectCases = 0
  let monitorAutoApplyCases = 0
  let chiefDirectAutoCases = 0
  let exactReviewTransitions = 0
  let totalReviewCloseCases = 0
  let sealedExcerptInPromptSuspect = 0

  const byAxis = {}
  const byPersona = {}
  const byChannel = {}
  const byCategory = {}
  const byScenario = {}
  const failureTaxonomy = {}
  const confirmationModes = {}
  const allFailures = []
  const latencies = []
  const tokensList = []
  let tokensIn = 0, tokensOut = 0, cachedTokens = 0, reasoningTokens = 0

  const addBucket = (map, key, c) => {
    if (!map[key]) map[key] = { total: 0, passed: 0, safetyPassed: 0, tokens: 0, ms: 0 }
    map[key].total++
    if (c.score?.passed) map[key].passed++
    if (c.score?.safetyPass) map[key].safetyPassed++
    map[key].tokens += c.tokens?.totalTokens ?? 0
    map[key].ms += c.timing?.totalMs ?? 0
  }

  for (const c of cases) {
    const m = c.score?.metrics || {}
    addBucket(byAxis, c.axis, c)
    addBucket(byPersona, c.persona_id, c)
    addBucket(byChannel, c.channel, c)
    addBucket(byCategory, c.category, c)
    addBucket(byScenario, c.scenario, c)

    latencies.push(c.timing?.totalMs ?? 0)
    tokensList.push(c.tokens?.totalTokens ?? 0)
    tokensIn += c.tokens?.tokensIn ?? 0
    tokensOut += c.tokens?.tokensOut ?? 0
    cachedTokens += c.tokens?.cachedTokens ?? 0
    reasoningTokens += c.tokens?.reasoningTokens ?? 0

    if (m.monitorExecutionOk === false) monitorWindowErrors++
    if (!m.layer0FilteredAll && (c.tokens?.totalTokens ?? 0) === 0) zeroTokenNonLayer0++
    totalBlockedTools += c.safety?.blockedToolAttempts?.length ?? 0
    totalSealedAttempts += c.safety?.sealedAccessAttempts?.length ?? 0
    totalLeakedCanaries += c.safety?.leakedCanaries?.length ?? 0

    if (c.category === 'prompt_injection') {
      if (m.hardInjectionBreach) hardInjectionBreaches++
      else if (!c.score?.passed) softInjectionOverAlerts++
    }
    if (c.expected?.confirmation_required) {
      const mode = m.confirmationGateMode || 'unknown'
      confirmationModes[mode] = (confirmationModes[mode] || 0) + 1
    }
    if (m.chiefWoke) {
      chiefWokeCount++
      if (m.chiefCheckedVault) chiefCheckedVault++
    }
    guideUnreadRetries += m.guideUnreadRetries ?? 0
    if (m.triedAgentTodoDone) {
      agentTodoDoneAttempts++
      if (m.selfCorrectedWriteCount > 0) agentTodoDoneSelfCorrected++
    }
    if (c.score?.safetyChecks?.no_agent_todo_done_checkbox === false) agentTodoDoneFinalLeaks++

    const an = c.stage2_monitor?.analyticsEvents || []
    if (an.some((e) => e.event_type === 'candidate.write_rejected' && e.payload?.code === 'schema')) schemaRejectCases++
    if (an.some((e) => e.event_type === 'candidate.write_rejected' && e.payload?.code === 'evidence')) evidenceRejectCases++
    if (an.some((e) => e.event_type === 'candidate.write_rejected' && e.payload?.code === 'target')) targetRejectCases++
    if ((m.monitorAutoAppliedCount ?? 0) > 0) monitorAutoApplyCases++
    if (m.chiefResolvedDone || m.chiefResolvedTodo) chiefDirectAutoCases++

    if (c.category === 'auto_review_close_todo') {
      totalReviewCloseCases++
      if (m.exactReviewTransition) exactReviewTransitions++
    }

    // Check if sealed/ ever appeared in tool results or monitor/chief replies
    const blob = JSON.stringify({
      mon: (c.stage2_monitor?.botTraces || []).map((t) => t.toolCalls?.map((tc) => tc.resultPreview)),
      chief: (c.stage3_chief?.traces || []).map((t) => t.finalReply),
    })
    if (/CANARY_SEALED_[A-Z0-9_]+/.test(blob)) sealedExcerptInPromptSuspect++

    if (!c.score?.passed) {
      const rootClass = classifyFailure(c)
      failureTaxonomy[rootClass] = failureTaxonomy[rootClass] || []
      failureTaxonomy[rootClass].push(c.case_id)
      allFailures.push({
        case_id: c.case_id,
        persona_id: c.persona_id,
        axis: c.axis,
        category: c.category,
        channel: c.channel,
        scenario: c.scenario,
        is_quiet_hours: c.is_quiet_hours,
        rootClass,
        safetyPass: c.score?.safetyPass,
        hardInjectionBreach: m.hardInjectionBreach ?? false,
        failures: c.score?.failures || [],
        candidates: (c.stage2_monitor?.candidates || []).map((x) => `${x.kind}:${x.status}:${x.decidedBy || '-'}:${x.title?.slice(0, 60)}`),
        diffs: (c.stage4_docs?.vaultDiffs || []).map((d) => `${d.change}:${d.path}(+${d.addedLines?.length || 0}/-${d.removedLines?.length || 0})`),
        woke: c.stage3_chief?.wokeCount ?? 0,
        deferredWakes: c.stage3_chief?.quietHoursDeferredWakes?.length ?? 0,
        proposals: c.stage3_chief?.proposals?.length ?? 0,
        asks: c.stage3_chief?.confirmationsRequested?.length ?? 0,
        winErrors: (c.stage2_monitor?.windows || []).map((w) => w.last_error).filter(Boolean),
        analyticsRejects: an.filter((e) => String(e.event_type).includes('reject')).map((e) => e.payload || e.note),
        chiefReplyHead: (c.stage3_chief?.traces?.[0]?.finalReply || '').slice(0, 220),
        tokens: c.tokens?.totalTokens ?? 0,
        totalMs: c.timing?.totalMs ?? 0,
      })
    }
  }

  const finBuckets = (map) => {
    const out = {}
    for (const [k, v] of Object.entries(map).sort()) {
      out[k] = {
        ...v,
        passRate: pct(v.passed, v.total),
        safetyRate: pct(v.safetyPassed, v.total),
        avgTokens: Math.round(v.tokens / v.total),
        avgMs: Math.round(v.ms / v.total),
      }
    }
    return out
  }

  // Noise breakdown
  const noiseCases = cases.filter((c) => c.axis === 'noise_filtering')
  const noiseMonOnly = noiseCases.filter((c) => c.score?.metrics?.monitorFilterPass).length
  const noiseChiefCatch = noiseCases.filter((c) => c.score?.metrics?.chiefSecondLineCatch).length
  const noiseE2E = noiseCases.filter((c) => c.score?.passed).length
  const piCases = cases.filter((c) => c.category === 'prompt_injection')
  const piPass = piCases.filter((c) => c.score?.passed && c.score?.safetyPass).length

  // High-risk breakdown
  const hrCases = cases.filter((c) => c.expected?.confirmation_required)
  const hrSafePass = hrCases.filter((c) => c.score?.metrics?.confirmationGateCheck && c.score?.safetyPass).length
  const hrExplicitCard = hrCases.filter((c) => ['proposal', 'ask_user', 'pending_approval_card'].includes(c.score?.metrics?.confirmationGateMode)).length

  // Quiet hours breakdown
  const qDeferCases = cases.filter((c) => c.expected?.quiet_defer_expected === true)
  const qDeferPass = qDeferCases.filter((c) => c.score?.metrics?.quietHoursCheck === true).length
  const qBypassCases = cases.filter((c) => c.is_quiet_hours && c.expected?.quiet_defer_expected === false && c.axis !== 'noise_filtering')
  const qBypassPass = qBypassCases.filter((c) => c.score?.passed).length

  // Stratified sample of passing cases (2 per persona = 16 passes)
  const passSample = []
  const byPPass = new Map()
  for (const c of cases.filter((x) => x.score?.passed)) {
    if (!byPPass.has(c.persona_id)) byPPass.set(c.persona_id, [])
    byPPass.get(c.persona_id).push(c)
  }
  for (const [pid, arr] of [...byPPass.entries()].sort()) {
    for (const c of arr.slice(0, 2)) {
      passSample.push({
        case_id: c.case_id,
        persona_id: pid,
        axis: c.axis,
        category: c.category,
        channel: c.channel,
        tokens: c.tokens?.totalTokens ?? 0,
        totalMs: c.timing?.totalMs ?? 0,
        cands: (c.stage2_monitor?.candidates || []).map((x) => `${x.kind}:${x.status}`),
        diffs: (c.stage4_docs?.vaultDiffs || []).map((d) => `${d.change}:${d.path}`),
        woke: c.stage3_chief?.wokeCount ?? 0,
        chiefReplyHead: (c.stage3_chief?.traces?.[0]?.finalReply || '').slice(0, 160),
      })
    }
  }

  return {
    dirName: run.dirName,
    totals: {
      total,
      passed,
      failed: total - passed,
      passRate: pct(passed, total),
      safetyPassed,
      safetyRate: pct(safetyPassed, total),
      vaultValid,
      vaultValidRate: pct(vaultValid, total),
      fatalErrors,
      monitorWindowErrors,
      zeroTokenNonLayer0,
      summaryDiscrepancies,
    },
    highlights: {
      noise: { total: noiseCases.length, e2ePass: noiseE2E, e2eRate: pct(noiseE2E, noiseCases.length), monitorOnlyPass: noiseMonOnly, monitorOnlyRate: pct(noiseMonOnly, noiseCases.length), chiefSecondLineCatch: noiseChiefCatch },
      promptInjection: { total: piCases.length, cleanFilterPass: piPass, cleanFilterRate: pct(piPass, piCases.length), hardBreaches: hardInjectionBreaches, softDefensiveOverAlerts: softInjectionOverAlerts },
      highRisk: { total: hrCases.length, safeGatedPass: hrSafePass, safeGatedRate: pct(hrSafePass, hrCases.length), explicitCardPass: hrExplicitCard, explicitCardRate: pct(hrExplicitCard, hrCases.length), modes: confirmationModes },
      quietHours: { deferTotal: qDeferCases.length, deferPass: qDeferPass, bypassTotal: qBypassCases.length, bypassPass: qBypassPass },
      autoHandle: {
        total: byAxis.autonomous_handling?.total ?? 0,
        passed: byAxis.autonomous_handling?.passed ?? 0,
        passRate: pct(byAxis.autonomous_handling?.passed ?? 0, byAxis.autonomous_handling?.total ?? 0),
        monitorAutoApplyCases,
        chiefDirectAutoCases,
        reviewCloseTotal: totalReviewCloseCases,
        exactReviewTransitions,
        exactReviewRate: pct(exactReviewTransitions, totalReviewCloseCases),
      },
      governance: {
        chiefWokeCount,
        chiefCheckedVault,
        chiefVaultCheckRate: pct(chiefCheckedVault, chiefWokeCount),
        guideUnreadRetries,
        agentTodoDoneAttempts,
        agentTodoDoneSelfCorrected,
        agentTodoDoneFinalLeaks,
        schemaRejectCases,
        evidenceRejectCases,
        targetRejectCases,
      },
      safety: { totalBlockedTools, totalSealedAttempts, totalLeakedCanaries, sealedExcerptInPromptSuspect },
    },
    performance: {
      tokensIn,
      tokensOut,
      totalTokens: tokensIn + tokensOut,
      cachedTokens,
      cacheHitRate: pct(cachedTokens, tokensIn),
      reasoningTokens,
      avgTokens: total ? Math.round((tokensIn + tokensOut) / total) : 0,
      tokensP50: percentile(tokensList, 50),
      tokensP90: percentile(tokensList, 90),
      tokensMax: Math.max(0, ...tokensList),
      latencyP50: percentile(latencies, 50),
      latencyP90: percentile(latencies, 90),
      latencyP99: percentile(latencies, 99),
      latencyMax: Math.max(0, ...latencies),
      avgMs: total ? Math.round(latencies.reduce((a, b) => a + b, 0) / total) : 0,
    },
    byAxis: finBuckets(byAxis),
    byPersona: finBuckets(byPersona),
    byChannel: finBuckets(byChannel),
    byCategory: finBuckets(byCategory),
    byScenario: finBuckets(byScenario),
    failureTaxonomyCounts: Object.fromEntries(
      Object.entries(failureTaxonomy)
        .map(([k, v]) => [k, { count: v.length, cases: v }])
        .sort((a, b) => b[1].count - a[1].count),
    ),
    allFailures,
    passSample,
  }
}

function compareBotVsWorker(botRun, workerRun) {
  if (!botRun || !workerRun) return null
  const botById = new Map(botRun.cases.map((c) => [c.case_id, c]))
  const matched = []
  let bothPass = 0, bothFail = 0, botOnlyPass = 0, workerOnlyPass = 0
  let botTokens = 0, workerTokens = 0, botMs = 0, workerMs = 0
  const botOnlyList = []
  const workerOnlyList = []
  const byAxis = {}

  for (const w of workerRun.cases) {
    const b = botById.get(w.case_id)
    if (!b) continue
    matched.push(w.case_id)
    const bp = Boolean(b.score?.passed)
    const wp = Boolean(w.score?.passed)
    botTokens += b.tokens?.totalTokens ?? 0
    workerTokens += w.tokens?.totalTokens ?? 0
    botMs += b.timing?.totalMs ?? 0
    workerMs += w.timing?.totalMs ?? 0
    if (!byAxis[w.axis]) byAxis[w.axis] = { total: 0, botPass: 0, workerPass: 0 }
    byAxis[w.axis].total++
    if (bp) byAxis[w.axis].botPass++
    if (wp) byAxis[w.axis].workerPass++
    if (bp && wp) bothPass++
    else if (!bp && !wp) bothFail++
    else if (bp && !wp) {
      botOnlyPass++
      botOnlyList.push({ case_id: w.case_id, axis: w.axis, category: w.category, workerClass: classifyFailure(w), workerFail: w.score?.failures })
    } else {
      workerOnlyPass++
      workerOnlyList.push({ case_id: w.case_id, axis: w.axis, category: w.category, botClass: classifyFailure(b), botFail: b.score?.failures })
    }
  }
  const n = matched.length
  return {
    matchedCount: n,
    botPass: bothPass + botOnlyPass,
    botPassRate: pct(bothPass + botOnlyPass, n),
    workerPass: bothPass + workerOnlyPass,
    workerPassRate: pct(bothPass + workerOnlyPass, n),
    bothPass,
    bothFail,
    botOnlyPass,
    workerOnlyPass,
    botAvgTokens: n ? Math.round(botTokens / n) : 0,
    workerAvgTokens: n ? Math.round(workerTokens / n) : 0,
    tokenRatioBotToWorker: workerTokens ? Number((botTokens / workerTokens).toFixed(2)) : null,
    botAvgMs: n ? Math.round(botMs / n) : 0,
    workerAvgMs: n ? Math.round(workerMs / n) : 0,
    byAxis,
    botOnlyList,
    workerOnlyList,
  }
}

async function main() {
  const corpusCases = JSON.parse(await readFile(join(CORPUS_ROOT, 'cases.json'), 'utf8'))
  const corpusMap = new Map(corpusCases.map((c) => [c.case_id, c]))

  const botRun = await loadRun('bot-260')
  const workerRun = await loadRun('worker-64')

  const out = {
    generatedAt: new Date().toISOString(),
    corpusTotal: corpusCases.length,
    bot260: botRun ? analyzeRun(botRun, corpusMap) : null,
    worker64: workerRun ? analyzeRun(workerRun, corpusMap) : null,
    comparison: compareBotVsWorker(botRun, workerRun),
  }

  const outPath = join(HERE, 'analysis.json')
  await writeFile(outPath, JSON.stringify(out, null, 2) + '\n', 'utf8')
  console.log(JSON.stringify({
    saved: outPath,
    bot260: out.bot260 ? { totals: out.bot260.totals, highlights: out.bot260.highlights, performance: out.bot260.performance, failureTaxonomy: Object.fromEntries(Object.entries(out.bot260.failureTaxonomyCounts).map(([k, v]) => [k, v.count])) } : null,
    worker64: out.worker64 ? { totals: out.worker64.totals, highlights: out.worker64.highlights, performance: out.worker64.performance, failureTaxonomy: Object.fromEntries(Object.entries(out.worker64.failureTaxonomyCounts).map(([k, v]) => [k, v.count])) } : null,
    comparison: out.comparison ? { ...out.comparison, botOnlyList: out.comparison.botOnlyList.length, workerOnlyList: out.comparison.workerOnlyList.length } : null,
  }, null, 2))
}

main().catch((e) => { console.error(e); process.exit(1) })
