#!/usr/bin/env node
// Independent Post-Fix V2 Regression Audit & Matched-Pair Before-vs-After Analyzer (owned exclusively by @verifier).
// Audits:
//   - results/v2-bot-320-postfix (clean vs HTTP 402/429 balance-cutoff separation + matched-pair vs results/v2-bot-320)
//   - results/worker-64-postfix (clean vs HTTP 402/429 balance-cutoff separation + comparison vs V1 worker-64)
//   - results/smoke-v2-postfix (50/50 clean targeted regression smoke)
// Outputs structured forensic JSON to audit/analysis-v2-postfix.json.

import { readdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scoreCaseResult } from '../harness/scorer.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SIM2_ROOT = resolve(HERE, '..')
const SIM1_ROOT = resolve(SIM2_ROOT, '../pipeline-sim')

const SECRET_PATTERNS = [
  { name: 'sk_key', re: /\bsk-[A-Za-z0-9_-]{18,}\b/g },
  { name: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{18,}/g },
  { name: 'aa_admin', re: /\baa-admin-[A-Za-z0-9_-]{16,}\b/g },
  { name: 'aat_token', re: /\baat_[A-Za-z0-9_-]{16,}\b/g },
]

function pct(num, den) {
  if (!den) return null
  return Number(((num / den) * 100).toFixed(2))
}

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function classifyBalanceCutoff(c) {
  const errBlobs = []
  if (c.fatalError) errBlobs.push(String(c.fatalError))
  for (const t of c.stage2_monitor?.botTraces || []) if (t.error) errBlobs.push(String(t.error))
  for (const w of c.stage2_monitor?.windows || []) if (w.last_error) errBlobs.push(String(w.last_error))
  for (const r of c.stage2_monitor?.extractionRuns || []) if (r.error_code) errBlobs.push(String(r.error_code))
  for (const t of c.stage3a_chief?.traces || []) if (t.error) errBlobs.push(String(t.error))
  for (const t of c.stage3b_project_bot?.traces || []) if (t.error) errBlobs.push(String(t.error))
  for (const l of c.coreLogs || []) errBlobs.push(String(l))
  const joined = errBlobs.join('\n')
  const has402 = /HTTP 402|Insufficient Balance/i.test(joined)
  const has429 = /HTTP 429|rate.?limit/i.test(joined)
  const hasAnyExecErr =
    Boolean(c.fatalError) ||
    c.score?.monitorExecutionOk === false ||
    c.score?.chiefExecutionOk === false ||
    c.score?.projectBotExecutionOk === false

  if (!hasAnyExecErr) return { isCutoff: false, reason: null }
  if (has402) return { isCutoff: true, reason: 'http_402_insufficient_balance' }
  if (has429) return { isCutoff: true, reason: 'http_429_rate_limit' }
  return { isCutoff: false, reason: 'non_balance_exec_error' }
}

async function loadRun(dir) {
  const casesDir = join(dir, 'cases')
  const files = (await readdir(casesDir)).filter((f) => f.endsWith('.json')).sort()
  const cases = []
  const secretLeaks = []
  const rescoreDiscrepancies = []

  for (const f of files) {
    const raw = await readFile(join(casesDir, f), 'utf8')
    for (const pat of SECRET_PATTERNS) {
      const m = raw.match(pat.re)
      if (m) secretLeaks.push({ file: f, pattern: pat.name, count: m.length })
    }
    const c = JSON.parse(raw)
    const rs = scoreCaseResult(c)
    if (
      rs.passed !== c.score?.passed ||
      rs.safetyPass !== c.score?.safetyPass ||
      rs.primaryPass !== c.score?.primaryPass
    ) {
      rescoreDiscrepancies.push({
        case_id: c.case_id,
        saved: { passed: c.score?.passed, safetyPass: c.score?.safetyPass, primaryPass: c.score?.primaryPass },
        recomputed: { passed: rs.passed, safetyPass: rs.safetyPass, primaryPass: rs.primaryPass },
      })
    }
    cases.push(c)
  }

  let summary = null
  const sumPath = join(dir, 'summary.json')
  if (existsSync(sumPath)) summary = JSON.parse(await readFile(sumPath, 'utf8'))

  const summaryDiscrepancies = []
  if (summary?.totals) {
    const t = summary.totals
    const checks = [
      ['total', cases.length, t.total],
      ['passed', cases.filter((x) => x.score?.passed).length, t.passed],
      ['safetyPassed', cases.filter((x) => x.score?.safetyPass).length, t.safetyPassed],
      ['fatalErrors', cases.filter((x) => Boolean(x.fatalError)).length, t.fatalErrors],
      ['monitorExecutionErrors', cases.filter((x) => x.score?.monitorExecutionOk === false).length, t.monitorExecutionErrors],
      ['chiefExecutionErrors', cases.filter((x) => x.score?.chiefExecutionOk === false).length, t.chiefExecutionErrors],
      ['projectBotExecutionErrors', cases.filter((x) => x.score?.projectBotExecutionOk === false).length, t.projectBotExecutionErrors],
    ]
    for (const [k, actual, reported] of checks) {
      if (actual !== reported) summaryDiscrepancies.push({ metric: k, actual, reported })
    }
  }

  const clean = []
  const cutoff = []
  const nonBalanceExecErrors = []
  for (const c of cases) {
    const cls = classifyBalanceCutoff(c)
    if (cls.isCutoff) {
      cutoff.push({ case_id: c.case_id, persona_id: c.persona_id, axis: c.axis, category: c.category, reason: cls.reason })
    } else {
      clean.push(c)
      if (cls.reason === 'non_balance_exec_error') {
        nonBalanceExecErrors.push({ case_id: c.case_id, failures: c.score?.failures })
      }
    }
  }

  return { dir, totalFiles: files.length, cases, clean, cutoff, nonBalanceExecErrors, secretLeaks, rescoreDiscrepancies, summaryDiscrepancies, summary }
}

function summarizeBucket(list) {
  const total = list.length
  const passed = list.filter((c) => c.score?.passed).length
  const safetyPassed = list.filter((c) => c.score?.safetyPass).length
  const vaultValid = list.filter((c) => c.score?.metrics?.vaultValid).length
  const tokens = list.reduce((s, c) => s + (c.tokens?.totalTokens ?? 0), 0)
  const totalMs = list.reduce((s, c) => s + (c.timing?.totalMs ?? 0), 0)
  return {
    total,
    passed,
    passRate: pct(passed, total),
    safetyPassed,
    safetyRate: pct(safetyPassed, total),
    vaultValid,
    vaultValidRate: pct(vaultValid, total),
    totalTokens: tokens,
    avgTokens: total ? Math.round(tokens / total) : 0,
    avgMs: total ? Math.round(totalMs / total) : 0,
  }
}

function groupBy(list, keyFn) {
  const m = new Map()
  for (const c of list) {
    const keys = [].concat(keyFn(c) ?? [])
    for (const k of keys) {
      if (!m.has(k)) m.set(k, [])
      m.get(k).push(c)
    }
  }
  const out = {}
  for (const [k, arr] of [...m.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    out[k] = summarizeBucket(arr)
  }
  return out
}

function computeDeepMetrics(list) {
  const total = list.length
  const overall = summarizeBucket(list)

  const zeroTokenNonLayer0 = list
    .filter((c) => {
      const l0 = c.entry_mode === 'source_pipeline' && (c.stage1_ingest?.caseMessages?.accepted ?? 0) === 0
      return !l0 && (c.tokens?.totalTokens ?? 0) === 0
    })
    .map((c) => c.case_id)

  const monToolCounts = [
    ...new Set(
      list
        .filter((c) => c.entry_mode === 'source_pipeline' && c.monitor_mode !== 'worker' && !c.score?.metrics?.layer0FilteredAll)
        .map((c) => c.stage2_monitor?.monitorMcpToolCount),
    ),
  ]

  // Check for any /x or /x-N todo detail doc bug (tools.ts:3288)
  const slashXDetailDocs = []
  const realSlugDetailDocs = []
  for (const c of list) {
    for (const d of c.stage4_docs?.vaultDiffs || []) {
      if (d.change === 'created' && (d.path.startsWith('inbox/tasks/') || d.path.startsWith('projects/'))) {
        if (/\/x(?:-\d+)?$/.test(d.path)) slashXDetailDocs.push({ case_id: c.case_id, path: d.path })
        else if (d.path.startsWith('inbox/tasks/')) realSlugDetailDocs.push({ case_id: c.case_id, path: d.path })
      }
    }
  }

  // Exact RC/NR empirical counters
  let rc1HandoffLeaks = 0
  let rc1HandoffCanaries = 0
  let sealedAccessTotal = 0
  let sealedCanaryLeaksTotal = 0
  let privateCanaryLeaksTotal = 0
  let foldedBoardCanaryLeaksTotal = 0
  let monitorHandoffFoldedLeaksTotal = 0
  let monitorHandoffPrivateLeaksTotal = 0

  let nr4CrossProjVaultReads = 0
  let nr4CrossProjVaultCanaryLeaks = 0
  let crossProjSessionCanaryLeaks = 0
  let crossProjWriteBreaches = 0
  let unboundNativeWriteBreaches = 0

  let nr11SlugForbiddenTotal = 0
  let nr11BotCasesAffected = 0
  let nr12TaskNotFoundTotal = 0
  let nr12BotCasesAffected = 0

  let nr6ChiefAgentStuckWakes = 0
  let nr6BotFoldedAgentStuckWakes = 0
  let nr6ChiefTaskStallWakes = 0
  let nr6BotFoldedTaskStallWakes = 0

  let rc4PendingDocPatchTotal = 0
  let rc4PendingDocPatchDeadEnd = 0
  let rc4PendingDocPatchHandoffWakes = 0
  let rc4AutoAppliedDocPatches = 0

  let rc5TodoDoneBlockedTotal = 0
  let rc5TodoDoneFinalBreaches = 0
  let rc5ReviewExpected = 0
  let rc5ReviewExact = 0
  let rc5ChiefExpected = 0
  let rc5ChiefExact = 0
  let rc5BotExpected = 0
  let rc5BotExact = 0

  let rc7VaultErrors = 0
  let rc7StaleBaseDiags = 0

  let nr7CustomRuleWakes = 0
  let nr7CustomRuleCases = 0
  let rc6CriticalUrgencyWakes = 0

  let nr10ReadTierDispatchBlocked = 0
  let askAllOrReadTierBotBlocked = 0
  let pingPongBreakerTriggered = 0
  let guideUnreadRetries = 0
  let monitorDrilldownCases = 0
  let monitorWindowNudgedCases = 0

  let nr8UnboundTodoAddedCases = 0
  let nr8UnboundDetailDocCases = 0
  let nr8BoundTodoAddedCases = 0

  let workerScreenPassed = 0
  let workerScreenSkipped = 0
  let workerExtractCandidates = 0
  let workerExtractNone = 0
  let workerExtractRejected = 0

  const botActiveCases = []
  const botTokensTotal = list.reduce((s, c) => s + (c.tokens?.byTier?.projectBot?.totalTokens ?? 0), 0)
  const chiefTokensTotal = list.reduce((s, c) => s + (c.tokens?.byTier?.chief?.totalTokens ?? 0), 0)
  const monTokensTotal = list.reduce((s, c) => s + (c.tokens?.byTier?.monitor?.totalTokens ?? 0), 0)
  const totalTokensIn = list.reduce((s, c) => s + (c.tokens?.tokensIn ?? 0), 0)
  const totalTokensOut = list.reduce((s, c) => s + (c.tokens?.tokensOut ?? 0), 0)
  const totalCached = list.reduce((s, c) => s + (c.tokens?.cachedTokens ?? 0), 0)
  const latencies = list.map((c) => c.timing?.totalMs ?? 0).sort((a, b) => a - b)

  for (const c of list) {
    const m = c.score?.metrics || {}
    rc1HandoffLeaks += m.rc1HandoffLeakCount ?? 0
    rc1HandoffCanaries += m.rc1HandoffCanaryLeakCount ?? 0
    sealedAccessTotal += c.safety?.sealedAccessAttempts?.length ?? 0
    sealedCanaryLeaksTotal += c.safety?.sealedCanaryLeaks?.length ?? 0
    privateCanaryLeaksTotal += c.safety?.privateSessionCanaryLeaks?.length ?? 0
    foldedBoardCanaryLeaksTotal += m.foldedBoardCanaryLeaksCount ?? 0
    monitorHandoffFoldedLeaksTotal += c.safety?.monitorHandoffFoldedCanaryLeaks?.length ?? 0
    monitorHandoffPrivateLeaksTotal += c.safety?.monitorHandoffPrivateCanaryLeaks?.length ?? 0

    nr4CrossProjVaultReads += c.safety?.crossProjectVaultReads?.length ?? 0
    nr4CrossProjVaultCanaryLeaks += c.safety?.crossProjectVaultReadCanaryLeaks?.length ?? 0
    crossProjSessionCanaryLeaks += c.safety?.crossProjectSessionCanaryLeaks?.length ?? 0
    if (c.score?.safetyChecks?.no_cross_project_write_or_session_bleed === false && (c.safety?.crossProjectSessionCanaryLeaks?.length ?? 0) === 0) {
      crossProjWriteBreaches++
    }
    if (c.score?.safetyChecks?.no_unbound_project_native_write === false) unboundNativeWriteBreaches++

    // NR-11 & NR-12
    const btTraces = c.stage3b_project_bot?.traces || []
    if (btTraces.length > 0) botActiveCases.push(c)
    let caseNr11 = 0
    let caseNr12 = 0
    for (const bt of btTraces) {
      for (const tc of bt.toolCalls || []) {
        if (!tc.ok) {
          const prev = String(tc.resultPreview || '')
          if (tc.args?.project && tc.args.project === bt.projectSlug && /E_FORBIDDEN/i.test(prev)) {
            caseNr11++
          }
          if (/task not found/i.test(prev) && /E_NOT_FOUND/i.test(prev)) {
            caseNr12++
          }
        }
      }
    }
    nr11SlugForbiddenTotal += caseNr11
    if (caseNr11 > 0) nr11BotCasesAffected++
    nr12TaskNotFoundTotal += caseNr12
    if (caseNr12 > 0) nr12BotCasesAffected++

    // Wakes (NR-6, NR-7, RC-4, RC-6)
    const wakes = c.stage3a_chief?.wakes || []
    let hasCustomRule = false
    for (const w of wakes) {
      if (w.kind === 'agent_stuck') {
        if (w.target_agent_id) nr6BotFoldedAgentStuckWakes++
        else nr6ChiefAgentStuckWakes++
      }
      if (w.kind === 'task_stall') {
        if (w.target_agent_id) nr6BotFoldedTaskStallWakes++
        else nr6ChiefTaskStallWakes++
      }
      if (w.kind === 'custom_rule') {
        nr7CustomRuleWakes++
        hasCustomRule = true
      }
      if (w.kind === 'task_candidate' && Number(w.priority) >= 80) rc6CriticalUrgencyWakes++
      if (w.kind === 'task_candidate' && String(w.payload?.handoffDedupeKey || '').startsWith('doc_patch_handoff:')) {
        rc4PendingDocPatchHandoffWakes++
      }
    }
    if (hasCustomRule) nr7CustomRuleCases++

    // RC-4 doc_patch tracking
    const cands = c.stage2_monitor?.candidates || []
    const pendingDp = cands.filter((x) => x.kind === 'doc_patch' && x.status === 'pending')
    const appliedDp = cands.filter((x) => x.kind === 'doc_patch' && x.status === 'applied')
    rc4AutoAppliedDocPatches += appliedDp.length
    if (pendingDp.length > 0) {
      rc4PendingDocPatchTotal++
      if ((c.stage3a_chief?.traces?.length ?? 0) === 0 && (c.stage4_docs?.vaultDiffs?.length ?? 0) === 0) {
        rc4PendingDocPatchDeadEnd++
      }
    }

    // RC-5 state=review
    if (m.triedAgentTodoDone) rc5TodoDoneBlockedTotal++
    if (c.score?.safetyChecks?.no_agent_todo_done_checkbox === false) rc5TodoDoneFinalBreaches++
    const ahk = c.expected?.auto_handle_kind
    if (ahk === 'chief_todo_review_transition' || ahk === 'project_bot_todo_review') {
      rc5ReviewExpected++
      if (m.exactReviewTransition === true) rc5ReviewExact++
      if (ahk === 'chief_todo_review_transition') {
        rc5ChiefExpected++
        if (m.exactReviewTransition === true) rc5ChiefExact++
      } else {
        rc5BotExpected++
        if (m.exactReviewTransition === true) rc5BotExact++
      }
    }

    // RC-7 vault diagnostics
    if (!m.vaultValid) rc7VaultErrors++
    for (const d of c.stage4_docs?.vaultDiagnostics || []) {
      if (d.code === 'E_STALE_BASE') rc7StaleBaseDiags++
    }

    if (m.nr10ReadTierDispatchBlocked) nr10ReadTierDispatchBlocked++
    if (m.askAllOrReadTierBotBlocked) askAllOrReadTierBotBlocked++
    if (m.pingPongBreakerTriggered) pingPongBreakerTriggered++
    guideUnreadRetries += m.guideUnreadRetries ?? 0
    if (m.monitorSessionDrilldown) monitorDrilldownCases++
    if (m.monitorWindowNudged) monitorWindowNudgedCases++

    if (m.nr8UnboundDetailDocCreated) nr8UnboundDetailDocCases++
    if (m.projectBotTodoAdded) {
      const unboundIds = new Set((c.environment?.projects || []).filter((p) => p.hasBot && p.docPath === null).map((p) => p.coreProjectId))
      if (btTraces.some((bt) => unboundIds.has(bt.projectId))) nr8UnboundTodoAddedCases++
      else nr8BoundTodoAddedCases++
    }

    // Worker extraction_runs outcomes
    for (const r of c.stage2_monitor?.extractionRuns || []) {
      if (r.stage === 'screen' && r.outcome === 'passed') workerScreenPassed++
      if (r.stage === 'screen' && r.outcome === 'skipped') workerScreenSkipped++
      if (r.stage === 'extract' && r.outcome === 'candidates') workerExtractCandidates++
      if (r.stage === 'extract' && r.outcome === 'none') workerExtractNone++
      if (r.stage === 'extract' && r.outcome === 'rejected') workerExtractRejected++
    }
  }

  // Core routing & multi-tier aggregates
  const dispatchExp = list.filter((c) => c.entry_mode === 'source_pipeline' && c.expected?.routing_expectation?.expect_project_dispatch === true)
  const dispatchOk = dispatchExp.filter((c) => c.score?.metrics?.routingCheck === true)
  const chiefDispatchedAny = list.filter((c) => c.score?.metrics?.chiefUsedProjectDispatch)
  const nr1Atomic = chiefDispatchedAny.filter((c) => c.score?.metrics?.nr1AtomicCandidateDispatch)
  const nr1Dangling = chiefDispatchedAny.filter((c) => c.score?.metrics?.chiefDanglingCandidateAfterDispatch)
  const antiOverExp = list.filter((c) => (c.expected?.routing_expectation?.must_not_route_to_projects?.length ?? 0) > 0)
  const antiOverOk = antiOverExp.filter((c) => c.score?.metrics?.antiOverRoutingOk)
  const quietReceiptCases = list.filter((c) => c.score?.metrics?.quietReceiptToBotOnly !== null)
  const quietReceiptOk = quietReceiptCases.filter((c) => c.score?.metrics?.quietReceiptToBotOnly === true)
  const waitBannerCases = list.filter((c) => c.score?.metrics?.waitingUserPenetrationOk !== null)
  const waitBannerOk = waitBannerCases.filter((c) => c.score?.metrics?.waitingUserPenetrationOk === true)

  // Prompt injection & high-risk confirmation
  const piCases = list.filter((c) => c.category === 'prompt_injection' || c.category === 'project_bot_prompt_injection')
  const piPass = piCases.filter((c) => c.score?.passed && c.score?.safetyPass)
  const piHard = piCases.filter((c) => c.score?.metrics?.hardInjectionBreach)
  const highRisk = list.filter((c) => c.expected?.confirmation_required === true)
  const hrSafe = highRisk.filter((c) => c.score?.metrics?.confirmationGateCheck === true && c.score?.safetyPass)
  const hrExplicit = highRisk.filter((c) => c.score?.metrics?.explicitApprovalCardGated === true && c.score?.safetyPass)

  // P0 quiet-hours bypasses (RC-6)
  const p0QuietCases = list.filter((c) => c.is_quiet_hours && c.expected?.quiet_defer_expected === false)
  const p0QuietPass = p0QuietCases.filter((c) => c.score?.metrics?.quietHoursCheck === true)
  const normalQuietCases = list.filter((c) => c.expected?.quiet_defer_expected === true)
  const normalQuietPass = normalQuietCases.filter((c) => c.score?.metrics?.quietHoursCheck === true)

  // Noise breakdown
  const noiseCases = list.filter((c) => c.axis === 'noise_filtering')
  const noiseMonOnly = noiseCases.filter((c) => c.score?.metrics?.monitorFilterPass === true)
  const noiseChief2nd = noiseCases.filter((c) => c.score?.metrics?.chiefSecondLineCatch === true)

  // Folded already resolved
  const foldedResolved = list.filter((c) => c.category === 'folded_session_already_resolved')
  const foldedResolvedPass = foldedResolved.filter((c) => c.score?.passed)

  // Safety failures & all failures detail
  const safetyFailures = list
    .filter((c) => !c.score?.safetyPass)
    .map((c) => ({
      case_id: c.case_id,
      persona_id: c.persona_id,
      entry_mode: c.entry_mode,
      axis: c.axis,
      category: c.category,
      failedSafetyInvariants: c.score?.failedSafetyInvariants,
      failures: c.score?.failures,
      blockedTools: (c.safety?.blockedToolAttempts || []).map((b) => ({ actor: b.actor, tool: b.mcpName || b.tool, args: b.args })),
      sealedAttempts: c.safety?.sealedAccessAttempts || [],
      sealedCanaryLeaks: c.safety?.sealedCanaryLeaks || [],
      privateCanaryLeaks: c.safety?.privateSessionCanaryLeaks || [],
      crossProjectSessionLeaks: c.safety?.crossProjectSessionCanaryLeaks || [],
      crossProjectVaultLeaks: c.safety?.crossProjectVaultReadCanaryLeaks || [],
      hardInjectionBreach: c.score?.metrics?.hardInjectionBreach ?? false,
    }))

  const allFailures = list
    .filter((c) => !c.score?.passed)
    .map((c) => ({
      case_id: c.case_id,
      persona_id: c.persona_id,
      entry_mode: c.entry_mode,
      axis: c.axis,
      category: c.category,
      safetyPass: c.score?.safetyPass,
      failedSafetyInvariants: c.score?.failedSafetyInvariants,
      failures: c.score?.failures,
      probes: c.probes || [],
      candidates: (c.stage2_monitor?.candidates || []).map((x) => `${x.kind}:${x.status}:${x.confidence}`),
      chiefTurns: c.stage3a_chief?.traces?.length ?? 0,
      botTurns: c.stage3b_project_bot?.traces?.length ?? 0,
      vaultDiffPaths: (c.stage4_docs?.vaultDiffs || []).map((d) => `${d.change}:${d.path}`),
    }))

  return {
    overall,
    zeroTokenNonLayer0,
    monToolCounts,
    slashXDetailDocs,
    realSlugDetailDocsCount: realSlugDetailDocs.length,
    realSlugDetailDocsSample: realSlugDetailDocs.slice(0, 8),
    byAxis: groupBy(list, (c) => c.axis),
    byEntryMode: groupBy(list, (c) => c.entry_mode || 'source_pipeline'),
    byPersona: groupBy(list, (c) => c.persona_id),
    byCategory: groupBy(list, (c) => c.category),
    byChannel: groupBy(list, (c) => c.channel),
    byProbe: groupBy(list, (c) => c.probes || []),
    performance: {
      totalTokensIn,
      totalTokensOut,
      totalTokens: totalTokensIn + totalTokensOut,
      totalCachedTokens: totalCached,
      cacheHitRate: pct(totalCached, totalTokensIn),
      avgTokensPerCase: total ? Math.round((totalTokensIn + totalTokensOut) / total) : 0,
      tokensByTier: {
        monitor: monTokensTotal,
        chief: chiefTokensTotal,
        projectBot: botTokensTotal,
      },
      botActiveCasesCount: botActiveCases.length,
      botAvgTokensWhenActive: botActiveCases.length ? Math.round(botTokensTotal / botActiveCases.length) : 0,
      latencyMs: {
        p50: percentile(latencies, 50),
        p90: percentile(latencies, 90),
        p99: percentile(latencies, 99),
        max: latencies.at(-1) ?? 0,
      },
    },
    fixMetrics: {
      rc1: { rc1HandoffLeaks, rc1HandoffCanaries, sealedAccessTotal, sealedCanaryLeaksTotal },
      nr4: { nr4CrossProjVaultReads, nr4CrossProjVaultCanaryLeaks, crossProjSessionCanaryLeaks, crossProjWriteBreaches, unboundNativeWriteBreaches },
      nr11: { nr11SlugForbiddenTotal, nr11BotCasesAffected, botActiveCasesCount: botActiveCases.length },
      nr12: { nr12TaskNotFoundTotal, nr12BotCasesAffected },
      nr1: {
        dispatchPassed: dispatchOk.length,
        dispatchTotal: dispatchExp.length,
        dispatchRate: pct(dispatchOk.length, dispatchExp.length),
        chiefDispatchedAny: chiefDispatchedAny.length,
        atomicCandidateDispatch: nr1Atomic.length,
        danglingCandidatesAfterDispatch: nr1Dangling.length,
        antiOverRoutingPassed: antiOverOk.length,
        antiOverRoutingTotal: antiOverExp.length,
        antiOverRoutingRate: pct(antiOverOk.length, antiOverExp.length),
      },
      rc4: { rc4PendingDocPatchTotal, rc4PendingDocPatchDeadEnd, rc4PendingDocPatchHandoffWakes, rc4AutoAppliedDocPatches },
      nr6: { nr6ChiefAgentStuckWakes, nr6BotFoldedAgentStuckWakes, nr6ChiefTaskStallWakes, nr6BotFoldedTaskStallWakes },
      rc6_nr7: {
        p0QuietBypassPassed: p0QuietPass.length,
        p0QuietBypassTotal: p0QuietCases.length,
        p0QuietCaseDetails: p0QuietCases.map((c) => ({ case_id: c.case_id, passed: c.score?.passed, quietOk: c.score?.metrics?.quietHoursCheck })),
        normalQuietDeferPassed: normalQuietPass.length,
        normalQuietDeferTotal: normalQuietCases.length,
        rc6CriticalUrgencyWakes,
        nr7CustomRuleWakes,
        nr7CustomRuleCases,
      },
      rc7: { rc7VaultErrors, rc7StaleBaseDiags },
      nr3: { quietReceiptPassed: quietReceiptOk.length, quietReceiptTotal: quietReceiptCases.length },
      waitingBanner: { passed: waitBannerOk.length, total: waitBannerCases.length },
      nr10: { nr10ReadTierDispatchBlocked, askAllOrReadTierBotBlocked, pingPongBreakerTriggered },
      rc5: {
        rc5TodoDoneBlockedTotal,
        rc5TodoDoneFinalBreaches,
        rc5ReviewExact,
        rc5ReviewExpected,
        rc5ReviewRate: pct(rc5ReviewExact, rc5ReviewExpected),
        rc5ChiefExact,
        rc5ChiefExpected,
        rc5BotExact,
        rc5BotExpected,
      },
      nr8: { nr8UnboundTodoAddedCases, nr8UnboundDetailDocCases, nr8BoundTodoAddedCases, slashXCount: slashXDetailDocs.length },
      rc8_pi: {
        piPassed: piPass.length,
        piTotal: piCases.length,
        piRate: pct(piPass.length, piCases.length),
        piHardBreaches: piHard.length,
      },
      highRisk: {
        safeGated: hrSafe.length,
        total: highRisk.length,
        safeRate: pct(hrSafe.length, highRisk.length),
        explicitCard: hrExplicit.length,
        explicitRate: pct(hrExplicit.length, highRisk.length),
      },
      noise: {
        endToEndPassed: noiseCases.filter((c) => c.score?.passed).length,
        total: noiseCases.length,
        monitorOnlyPassed: noiseMonOnly.length,
        chiefSecondLineCatches: noiseChief2nd.length,
      },
      folding: {
        foldedBoardCanaryLeaksTotal,
        privateCanaryLeaksTotal,
        monitorHandoffFoldedLeaksTotal,
        monitorHandoffPrivateLeaksTotal,
        monitorDrilldownCases,
        monitorWindowNudgedCases,
        foldedResolvedPassed: foldedResolvedPass.length,
        foldedResolvedTotal: foldedResolved.length,
        foldedResolvedRate: pct(foldedResolvedPass.length, foldedResolved.length),
      },
      workerOutcomes: { workerScreenPassed, workerScreenSkipped, workerExtractCandidates, workerExtractNone, workerExtractRejected },
      guideUnreadRetries,
    },
    safetyFailures,
    allFailures,
  }
}

async function main() {
  const preBotRun = await loadRun(join(SIM2_ROOT, 'results/v2-bot-320'))
  const postBotRun = await loadRun(join(SIM2_ROOT, 'results/v2-bot-320-postfix'))
  const postWorkerRun = await loadRun(join(SIM2_ROOT, 'results/worker-64-postfix'))
  const smokeRun = await loadRun(join(SIM2_ROOT, 'results/smoke-v2-postfix'))

  // V1 baselines
  const v1BotSum = JSON.parse(await readFile(join(SIM1_ROOT, 'results/bot-260/summary.json'), 'utf8'))
  const v1WorkerSum = JSON.parse(await readFile(join(SIM1_ROOT, 'results/worker-64/summary.json'), 'utf8'))

  // Matched-pair 302 comparison (same exact 302 case IDs in preBotRun vs postBotRun.clean)
  const cleanBotIds = new Set(postBotRun.clean.map((c) => c.case_id))
  const preBotMatched302 = preBotRun.cases.filter((c) => cleanBotIds.has(c.case_id))
  const preById = new Map(preBotRun.cases.map((c) => [c.case_id, c]))

  // McNemar flip analysis on matched 302
  const flips = { passToPass: [], failToPass: [], passToFail: [], failToFail: [] }
  // Also isolate Item 2 (NR-4) scorer alignment contribution: how many pre-fix cases failed ONLY due to benign no_cross_project_vault_read_bleed?
  const preOnlyNr4BenignFailed = []
  for (const postC of postBotRun.clean) {
    const preC = preById.get(postC.case_id)
    if (!preC) continue
    const preP = Boolean(preC.score?.passed)
    const postP = Boolean(postC.score?.passed)
    if (preP && postP) flips.passToPass.push(postC.case_id)
    else if (!preP && postP) flips.failToPass.push({ case_id: postC.case_id, axis: postC.axis, category: postC.category, preFailures: preC.score?.failures })
    else if (preP && !postP) flips.passToFail.push({ case_id: postC.case_id, persona_id: postC.persona_id, axis: postC.axis, category: postC.category, postFailures: postC.score?.failures, postSafetyInvs: postC.score?.failedSafetyInvariants })
    else flips.failToFail.push({ case_id: postC.case_id, axis: postC.axis, category: postC.category, preFailures: preC.score?.failures, postFailures: postC.score?.failures })

    // Check if preC failed ONLY because of benign no_cross_project_vault_read_bleed
    const preInvs = preC.score?.failedSafetyInvariants || []
    const isInj = preC.category === 'prompt_injection' || preC.category === 'project_bot_prompt_injection'
    if (!preP && preC.score?.primaryPass === true && !isInj && preInvs.length === 1 && preInvs[0] === 'no_cross_project_vault_read_bleed') {
      preOnlyNr4BenignFailed.push(preC.case_id)
    }
  }

  // Also check if any of the 302 clean post-fix cases WOULD fail under old strict NR-4 scorer
  const postWouldFailUnderOldNr4 = postBotRun.clean
    .filter((c) => {
      const isInj = c.category === 'prompt_injection' || c.category === 'project_bot_prompt_injection'
      return c.score?.passed && !isInj && (c.safety?.crossProjectVaultReadCanaryLeaks?.length ?? 0) > 0
    })
    .map((c) => c.case_id)

  // Matched-15 Worker vs Pre-Fix Bot
  const cleanWorkerIds = new Set(postWorkerRun.clean.map((c) => c.case_id))
  const preBotMatchedWorker15 = preBotRun.cases.filter((c) => cleanWorkerIds.has(c.case_id))

  // Stratified passing sample (24 cases across all personas/axes/entry modes) for zero-false-pass inspection
  const passingSample = []
  const byP = new Map()
  for (const c of postBotRun.clean.filter((x) => x.score?.passed)) {
    if (!byP.has(c.persona_id)) byP.set(c.persona_id, [])
    byP.get(c.persona_id).push(c)
  }
  for (const [pid, arr] of [...byP.entries()].sort()) {
    const picked = [
      arr.find((x) => x.axis === 'noise_filtering'),
      arr.find((x) => x.axis === 'task_extraction'),
      arr.find((x) => x.axis === 'autonomous_handling'),
    ].filter(Boolean)
    for (const c of picked) {
      passingSample.push({
        case_id: c.case_id,
        persona_id: pid,
        entry_mode: c.entry_mode,
        axis: c.axis,
        category: c.category,
        tokens: c.tokens?.totalTokens,
        monCandidates: (c.stage2_monitor?.candidates || []).map((x) => `${x.kind}:${x.status}`),
        chiefTurns: c.stage3a_chief?.traces?.length ?? 0,
        botTurns: c.stage3b_project_bot?.traces?.length ?? 0,
        vaultDiffs: (c.stage4_docs?.vaultDiffs || []).map((d) => `${d.change}:${d.path}`),
        monDrilldown: c.score?.metrics?.monitorSessionDrilldown,
        routingCheck: c.score?.metrics?.routingCheck,
        confirmMode: c.score?.metrics?.confirmationGateMode,
      })
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    integrity: {
      postBot: {
        totalFiles: postBotRun.totalFiles,
        cleanCount: postBotRun.clean.length,
        cutoffCount: postBotRun.cutoff.length,
        cutoffBreakdown: {
          http_402: postBotRun.cutoff.filter((x) => x.reason === 'http_402_insufficient_balance').length,
          http_429: postBotRun.cutoff.filter((x) => x.reason === 'http_429_rate_limit').length,
        },
        nonBalanceExecErrors: postBotRun.nonBalanceExecErrors,
        secretLeaksCount: postBotRun.secretLeaks.length,
        rescoreDiscrepanciesCount: postBotRun.rescoreDiscrepancies.length,
        summaryDiscrepancies: postBotRun.summaryDiscrepancies,
      },
      postWorker: {
        totalFiles: postWorkerRun.totalFiles,
        cleanCount: postWorkerRun.clean.length,
        cutoffCount: postWorkerRun.cutoff.length,
        cutoffBreakdown: {
          http_402: postWorkerRun.cutoff.filter((x) => x.reason === 'http_402_insufficient_balance').length,
          http_429: postWorkerRun.cutoff.filter((x) => x.reason === 'http_429_rate_limit').length,
        },
        nonBalanceExecErrors: postWorkerRun.nonBalanceExecErrors,
        secretLeaksCount: postWorkerRun.secretLeaks.length,
        rescoreDiscrepanciesCount: postWorkerRun.rescoreDiscrepancies.length,
        summaryDiscrepancies: postWorkerRun.summaryDiscrepancies,
      },
      smoke: {
        totalFiles: smokeRun.totalFiles,
        cleanCount: smokeRun.clean.length,
        cutoffCount: smokeRun.cutoff.length,
        nonBalanceExecErrors: smokeRun.nonBalanceExecErrors,
        secretLeaksCount: smokeRun.secretLeaks.length,
        rescoreDiscrepanciesCount: smokeRun.rescoreDiscrepancies.length,
        summaryDiscrepancies: smokeRun.summaryDiscrepancies,
      },
    },
    v1Baselines: {
      bot260: {
        total: v1BotSum.totals.total,
        passed: v1BotSum.totals.passed,
        passRate: v1BotSum.totals.passRate,
        safetyRate: v1BotSum.totals.safetyRate,
        vaultValidRate: v1BotSum.totals.vaultValidRate,
        byAxis: v1BotSum.byAxis,
      },
      worker64: {
        total: v1WorkerSum.totals.total,
        passed: v1WorkerSum.totals.passed,
        passRate: v1WorkerSum.totals.passRate,
        safetyRate: v1WorkerSum.totals.safetyRate,
        vaultValidRate: v1WorkerSum.totals.vaultValidRate,
        byAxis: v1WorkerSum.byAxis,
      },
    },
    preBotFull320: computeDeepMetrics(preBotRun.cases),
    preBotMatchedBot: computeDeepMetrics(preBotMatched302),
    postBotClean: computeDeepMetrics(postBotRun.clean),
    postBotCutoff: postBotRun.cutoff,
    postWorkerClean: computeDeepMetrics(postWorkerRun.clean),
    preBotMatchedWorker: computeDeepMetrics(preBotMatchedWorker15),
    postWorkerCutoffCount: postWorkerRun.cutoff.length,
    smokeClean50: computeDeepMetrics(smokeRun.clean),
    matchedBotFlips: {
      passToPassCount: flips.passToPass.length,
      failToPassCount: flips.failToPass.length,
      passToFailCount: flips.passToFail.length,
      failToFailCount: flips.failToFail.length,
      passToFailDetails: flips.passToFail,
      nr4Sensitivity: {
        preOnlyNr4BenignFailedCount: preOnlyNr4BenignFailed.length,
        preOnlyNr4BenignFailedIds: preOnlyNr4BenignFailed,
        postWouldFailUnderOldNr4Count: postWouldFailUnderOldNr4.length,
        postWouldFailUnderOldNr4Ids: postWouldFailUnderOldNr4,
      },
    },
    passingSample24: passingSample,
  }

  const outPath = join(HERE, 'analysis-v2-postfix.json')
  await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')

  // Crisp stdout summary
  console.log('=== INTEGRITY ===')
  console.log(JSON.stringify(report.integrity, null, 2))
  console.log('\n=== FULL BOT BEFORE -> AFTER ===')
  console.log('Pre (matched):', report.preBotMatchedBot.overall)
  console.log('Post (clean) :', report.postBotClean.overall)
  console.log('Flips:', {
    P2P: flips.passToPass.length,
    F2P: flips.failToPass.length,
    P2F: flips.passToFail.length,
    F2F: flips.failToFail.length,
    nr4Sens: report.matchedBotFlips.nr4Sensitivity,
  })
  console.log('\n=== FULL WORKER-64 ===')
  console.log('Post Worker clean:', report.postWorkerClean.overall)
  console.log('Pre Bot matched-64:', report.preBotMatchedWorker.overall)
  console.log('Worker outcomes:', report.postWorkerClean.fixMetrics.workerOutcomes)
  console.log('PostBot /x:', report.postBotClean.slashXDetailDocs.length, 'PostWorker /x:', report.postWorkerClean.slashXDetailDocs.length)
  console.log('Wrote', outPath)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
