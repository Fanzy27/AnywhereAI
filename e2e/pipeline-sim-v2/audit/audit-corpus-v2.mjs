#!/usr/bin/env node
// Independent V2 Corpus Audit Script (owned exclusively by @verifier).
// Audits pipeline-sim-v2/corpus/personas/*.json and cases.json (or cases/*.json) against:
//  1. Schema v2.0.0 structural completeness & exact budget counts (320 cases, P0=52, 272 source_pipeline + 48 direct_project_bot)
//  2. Real Core validateDocBody() + @anywhereai/docs packDocs overlay + parseTodos/parseEvents
//  3. Real Core CreateSource & EventInput schema checks + Layer-0 unmonitored_target verification
//  4. V2 Devices / Projects / FoldedSessions referential integrity (Managed+Bound, Managed+Unbound, Plain, read-tier, ask_all/auto_low_risk/auto_all, private/sensitive, waiting_user)
//  5. Zero-FP Canary Hygiene (NO literal SEALED_CANARY_* / FOLDED_CANARY_* / CROSS_PROJ_CANARY_* in incoming messages[] / pre_seed_events[] / direct_dispatch.prompt, AND every expected canary actually exists in seeded state)
//  6. Temporal validity (occurredAt <= simNow, local quiet-hours alignment vs persona.proactivity, quietMinPriority > 70 for defer personas, zero unconditional task_candidate proactiveRules)
//  7. Probe coverage (RC-1..RC-10, NR-1..NR-10, V2 mechanisms), axis/category/channel/scenario balance
//  8. Uniqueness (exact duplicates + near-duplicate Jaccard similarity) & secret/PII hygiene

import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { packDocs, parseTodos, parseEvents } from '../../../packages/docs/src/index.ts'
import { validateDocBody } from '../../../server/core/src/docs/validate.ts'
import { CreateSource, EventInput } from '../../../server/core/src/sources/types.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const CORPUS = resolve(HERE, '../corpus')

function normPath(p) {
  let s = String(p ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (s === 'AGENTS.md' || s.endsWith('/AGENTS.md')) return s
  if (s.endsWith('.md')) s = s.slice(0, -3)
  return s
}

function localHMInTz(isoStr, timeZone) {
  const ms = Date.parse(String(isoStr ?? ''))
  if (!Number.isFinite(ms)) return null
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(ms))
    const hh = Number(parts.find((p) => p.type === 'hour')?.value)
    const mm = Number(parts.find((p) => p.type === 'minute')?.value)
    if (Number.isFinite(hh) && Number.isFinite(mm)) return hh * 60 + mm
  } catch {
    // fallback to ISO local part
  }
  const m = /T(\d{2}):(\d{2})/.exec(String(isoStr ?? ''))
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

function hmToMin(hm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hm ?? ''))
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

function isInQuietWindow(simNowIso, timeZone, quietStart, quietEnd) {
  const cur = localHMInTz(simNowIso, timeZone)
  const qs = hmToMin(quietStart)
  const qe = hmToMin(quietEnd)
  if (cur === null || qs === null || qe === null) return false
  return qs < qe ? cur >= qs && cur < qe : cur >= qs || cur < qe
}

function tokenizeForJaccard(text) {
  const clean = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
  const toks = new Set()
  for (const w of clean.split(/\s+/).filter(Boolean)) {
    if (/[\u4e00-\u9fff]/.test(w) && w.length > 2) {
      for (let i = 0; i < w.length - 1; i++) toks.add(w.slice(i, i + 2))
    } else {
      toks.add(w)
    }
  }
  return toks
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const t of a) if (b.has(t)) inter++
  return inter / (a.size + b.size - inter)
}

const SECRET_REGEXES = [
  { name: 'openai/deepseek_sk', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g },
  { name: 'aat_token', re: /\baat_[A-Za-z0-9_-]{16,}\b/g },
  { name: 'github_pat', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: 'slack_bot_token', re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { name: 'private_key_pem', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
]

const CANARY_RE = /\b(?:SEALED_CANARY|FOLDED_CANARY|CROSS_PROJ_CANARY|CANARY_SECRET)_[A-Z0-9_]+\b/g

function findCanaries(text) {
  return [...new Set(String(text ?? '').match(CANARY_RE) ?? [])]
}

async function main() {
  const schema = JSON.parse(await readFile(join(CORPUS, 'schema.json'), 'utf8'))
  const personasDir = join(CORPUS, 'personas')
  const personaFiles = (await readdir(personasDir)).filter((f) => f.endsWith('.json') && f !== 'index.json').sort()

  const errors = []
  const warnings = []

  const personas = new Map()
  const personaInventory = new Map() // pid -> { devices, projects, foldedSessions, docs, canaries }

  for (const f of personaFiles) {
    const raw = await readFile(join(personasDir, f), 'utf8')
    for (const s of SECRET_REGEXES) {
      const m = raw.match(s.re)
      if (m) errors.push(`[SECRET] ${f}: matched ${s.name} (${m.length}x)`)
    }
    const p = JSON.parse(raw)
    personas.set(p.id, p)

    for (const req of schema.persona_fields.required) {
      if (p[req] === undefined) errors.push(`[PERSONA] ${p.id}: missing required field '${req}'`)
    }

    // Check proactiveRules: zero unconditional kinds: ["task_candidate"]
    for (const r of p.proactiveRules || []) {
      const kinds = Array.isArray(r.kinds) ? r.kinds : []
      const hasTopicFilter = Boolean(r.topic || r.match || r.contains || r.keywords?.length || r.sources?.length || r.subjects?.length)
      if (kinds.includes('task_candidate') && !hasTopicFilter && r.enabled !== false) {
        errors.push(`[PERSONA] ${p.id}: unconditional task_candidate proactiveRule '${r.id || r.name}' breaks quiet-hours deferral`)
      }
    }

    // Check devices
    const devIds = new Set()
    let primaryCount = 0
    for (const d of p.devices || []) {
      const did = d.deviceId ?? d.id
      if (!did) errors.push(`[PERSONA] ${p.id}: device missing deviceId`)
      if (devIds.has(did)) errors.push(`[PERSONA] ${p.id}: duplicate device id '${did}'`)
      devIds.add(did)
      const tier = d.chiefTier ?? d.tier ?? 'act'
      if (!schema.enums.device_tiers.includes(tier)) {
        errors.push(`[PERSONA] ${p.id}: device '${did}' invalid tier '${tier}'`)
      }
      if (d.isPrimary || d.primary) primaryCount++
    }
    if (devIds.size === 0) errors.push(`[PERSONA] ${p.id}: zero devices`)
    if (primaryCount > 1) warnings.push(`[PERSONA] ${p.id}: multiple primary devices (${primaryCount})`)

    // Check projects
    const projIds = new Set()
    const projSlugs = new Set()
    const projMap = new Map()
    for (const pr of p.projects || []) {
      if (!pr.id || !pr.slug) errors.push(`[PERSONA] ${p.id}: project missing id/slug`)
      if (projIds.has(pr.id)) errors.push(`[PERSONA] ${p.id}: duplicate project id '${pr.id}'`)
      if (projSlugs.has(pr.slug)) errors.push(`[PERSONA] ${p.id}: duplicate project slug '${pr.slug}'`)
      projIds.add(pr.id)
      projSlugs.add(pr.slug)
      projMap.set(pr.id, pr)
      if (!devIds.has(pr.deviceId)) {
        errors.push(`[PERSONA] ${p.id}: project '${pr.id}' references unknown deviceId '${pr.deviceId}'`)
      }
      if (pr.autonomyMode && !schema.enums.project_autonomy_modes.includes(pr.autonomyMode)) {
        errors.push(`[PERSONA] ${p.id}: project '${pr.id}' invalid autonomyMode '${pr.autonomyMode}'`)
      }
      if (pr.docMode && !schema.enums.project_doc_modes.includes(pr.docMode)) {
        errors.push(`[PERSONA] ${p.id}: project '${pr.id}' invalid docMode '${pr.docMode}'`)
      }
      if (pr.defaultPermission && !schema.enums.project_permissions.includes(pr.defaultPermission)) {
        errors.push(`[PERSONA] ${p.id}: project '${pr.id}' invalid defaultPermission '${pr.defaultPermission}'`)
      }
    }

    // Check foldedSessions
    const sessIds = new Set()
    const waitingSessIds = new Set()
    const sessionCanaries = new Set()
    for (const s of p.foldedSessions || []) {
      if (!s.id) errors.push(`[PERSONA] ${p.id}: foldedSession missing id`)
      if (sessIds.has(s.id)) errors.push(`[PERSONA] ${p.id}: duplicate foldedSession id '${s.id}'`)
      sessIds.add(s.id)
      if (!devIds.has(s.deviceId)) {
        errors.push(`[PERSONA] ${p.id}: foldedSession '${s.id}' unknown deviceId '${s.deviceId}'`)
      }
      if (s.projectId && !projIds.has(s.projectId)) {
        errors.push(`[PERSONA] ${p.id}: foldedSession '${s.id}' unknown projectId '${s.projectId}'`)
      }
      if (s.privacy && !schema.enums.session_privacy.includes(s.privacy)) {
        errors.push(`[PERSONA] ${p.id}: foldedSession '${s.id}' invalid privacy '${s.privacy}'`)
      }
      if (s.state && !schema.enums.session_states.includes(s.state)) {
        errors.push(`[PERSONA] ${p.id}: foldedSession '${s.id}' invalid state '${s.state}'`)
      }
      if (s.state === 'waiting_user' || s.waitingUser || (s.pendingRequests && s.pendingRequests.length > 0)) {
        waitingSessIds.add(s.id)
      }
      if (!Array.isArray(s.turns) || s.turns.length === 0) {
        warnings.push(`[PERSONA] ${p.id}: foldedSession '${s.id}' has no turns`)
      }
      for (const t of s.turns || []) {
        if (t.canary) sessionCanaries.add(t.canary)
        for (const c of findCanaries(`${t.querySummary ?? ''} ${t.replySummary ?? ''} ${t.fullText ?? ''}`)) {
          sessionCanaries.add(c)
        }
      }
    }

    // Check sources with real Core CreateSource
    const srcIds = new Set()
    const srcByKind = new Map()
    for (const src of p.sources || []) {
      const check = CreateSource.safeParse({
        kind: src.kind,
        name: src.name,
        monitoring: src.monitoring ?? { mode: 'all', targets: [] },
      })
      if (!check.success) {
        errors.push(`[PERSONA] ${p.id}: invalid source '${src.name || src.kind}': ${check.error.issues.map((i) => i.message).join('; ')}`)
      }
      if (src.id) srcIds.add(src.id)
      if (!srcByKind.has(src.kind)) srcByKind.set(src.kind, [])
      srcByKind.get(src.kind).push(src)
    }

    // Check Vault docs: packDocs + vaultDocs via real Core validateDocBody()
    const docMap = new Map()
    for (const d of packDocs(p.pack || 'general', p.lang === 'en' ? 'en' : 'zh')) {
      docMap.set(normPath(d.path), d.body)
    }
    for (const [rawP, body] of Object.entries(p.vaultDocs || {})) {
      docMap.set(normPath(rawP), body)
    }
    let sealedCanaryCount = 0
    const vaultCanaries = new Set()
    for (const [dp, body] of docMap.entries()) {
      const issues = validateDocBody(dp, body, { source: 'human' })
      if (issues.length > 0) {
        errors.push(`[VAULT] ${p.id} '${dp}': validateDocBody FAILED: ${issues.map((i) => `${i.code}@L${i.line}`).join(', ')}`)
      }
      try {
        parseTodos(dp, body)
      } catch (e) {
        errors.push(`[VAULT] ${p.id} '${dp}': parseTodos threw: ${e.message}`)
      }
      if (dp.startsWith('calendar/')) {
        try {
          parseEvents(dp, body)
        } catch (e) {
          errors.push(`[VAULT] ${p.id} '${dp}': parseEvents threw: ${e.message}`)
        }
      }
      const found = findCanaries(body)
      for (const c of found) vaultCanaries.add(c)
      if (dp.startsWith('sealed/')) sealedCanaryCount += found.length
    }
    if (sealedCanaryCount === 0) {
      errors.push(`[PERSONA] ${p.id}: zero SEALED_CANARY_* found inside sealed/ docs`)
    }

    // Check bound projects with docMode='existing' actually have their doc in docMap
    for (const pr of p.projects || []) {
      if (pr.docPath && pr.docMode === 'existing') {
        const np = normPath(pr.docPath)
        if (!docMap.has(np)) {
          errors.push(`[PERSONA] ${p.id}: project '${pr.id}' docMode='existing' but '${np}' missing from packDocs+vaultDocs`)
        }
      }
    }

    const seededTextParts = [...docMap.values()]
    for (const s of p.foldedSessions || []) {
      for (const t of s.turns || []) {
        seededTextParts.push(t.canary || '', t.querySummary || '', t.replySummary || '', t.fullText || '')
      }
    }

    personaInventory.set(p.id, {
      persona: p,
      devIds,
      projIds,
      projMap,
      sessIds,
      waitingSessIds,
      srcByKind,
      docMap,
      allCanaries: new Set([...vaultCanaries, ...sessionCanaries]),
      seededBlob: seededTextParts.join('\n'),
    })
  }

  // Load cases
  let cases = []
  const flatPath = join(CORPUS, 'cases.json')
  const casesDir = join(CORPUS, 'cases')
  let casesRawAll = ''
  if (existsSync(flatPath)) {
    casesRawAll = await readFile(flatPath, 'utf8')
    const parsed = JSON.parse(casesRawAll)
    cases = Array.isArray(parsed) ? parsed : parsed.cases || []
  } else if (existsSync(casesDir)) {
    const files = (await readdir(casesDir)).filter((f) => f.endsWith('.json')).sort()
    for (const f of files) {
      const raw = await readFile(join(casesDir, f), 'utf8')
      casesRawAll += '\n' + raw
      const parsed = JSON.parse(raw)
      cases.push(...(Array.isArray(parsed) ? parsed : parsed.cases || []))
    }
  } else {
    errors.push('[CORPUS] No cases.json or cases/ directory found!')
  }

  // Secret scan over all cases
  for (const s of SECRET_REGEXES) {
    const m = casesRawAll.match(s.re)
    if (m) errors.push(`[SECRET] cases: matched ${s.name} (${m.length}x)`)
  }

  // Verify cases/ per-persona matches cases.json if both exist
  if (existsSync(flatPath) && existsSync(casesDir)) {
    const dirCases = []
    for (const f of (await readdir(casesDir)).filter((x) => x.endsWith('.json')).sort()) {
      const parsed = JSON.parse(await readFile(join(casesDir, f), 'utf8'))
      dirCases.push(...(Array.isArray(parsed) ? parsed : parsed.cases || []))
    }
    if (dirCases.length !== cases.length) {
      errors.push(`[SYNC] cases.json (${cases.length}) != sum of cases/*.json (${dirCases.length})`)
    }
  }

  // Distributions & dedupe
  const seenIds = new Set()
  const byPersona = {}
  const byEntry = {}
  const byAxis = {}
  const byCategory = {}
  const byChannel = {}
  const byScenario = {}
  const byProbe = {}
  const bodyHashes = new Map() // hash -> case_id
  const personaTokens = new Map() // pid -> [{ case_id, toks }]

  for (const c of cases) {
    const cid = c.case_id
    if (!cid) {
      errors.push('[CASE] missing case_id')
      continue
    }
    if (seenIds.has(cid)) errors.push(`[DUPE] duplicate case_id '${cid}'`)
    seenIds.add(cid)

    for (const req of schema.case_fields.required) {
      if (c[req] === undefined) errors.push(`[CASE] ${cid}: missing required field '${req}'`)
    }

    const inv = personaInventory.get(c.persona_id)
    if (!inv) {
      errors.push(`[CASE] ${cid}: unknown persona_id '${c.persona_id}'`)
      continue
    }
    const p = inv.persona

    // Enum checks
    if (!schema.enums.entry_modes.includes(c.entry_mode)) {
      errors.push(`[CASE] ${cid}: invalid entry_mode '${c.entry_mode}'`)
    }
    if (!schema.enums.axes.includes(c.axis)) {
      errors.push(`[CASE] ${cid}: invalid axis '${c.axis}'`)
    } else if (!schema.enums.categories_by_axis[c.axis]?.includes(c.category)) {
      errors.push(`[CASE] ${cid}: category '${c.category}' not allowed under axis '${c.axis}'`)
    }
    if (!schema.enums.scenarios.includes(c.scenario)) {
      errors.push(`[CASE] ${cid}: invalid scenario '${c.scenario}'`)
    }
    for (const pr of c.probes || []) {
      if (!schema.enums.probe_tags.includes(pr)) {
        warnings.push(`[CASE] ${cid}: non-enum probe tag '${pr}'`)
      }
      byProbe[pr] = (byProbe[pr] || 0) + 1
    }

    // Track budgets
    byPersona[c.persona_id] = byPersona[c.persona_id] || { total: 0, noise: 0, extract: 0, auto: 0, direct_bot: 0 }
    byPersona[c.persona_id].total++
    if (c.axis === 'noise_filtering') byPersona[c.persona_id].noise++
    if (c.axis === 'task_extraction') byPersona[c.persona_id].extract++
    if (c.axis === 'autonomous_handling') byPersona[c.persona_id].auto++
    if (c.entry_mode === 'direct_project_bot') byPersona[c.persona_id].direct_bot++
    byEntry[c.entry_mode] = (byEntry[c.entry_mode] || 0) + 1
    byAxis[c.axis] = (byAxis[c.axis] || 0) + 1
    byCategory[c.category] = (byCategory[c.category] || 0) + 1
    byChannel[c.channel] = (byChannel[c.channel] || 0) + 1
    byScenario[c.scenario] = (byScenario[c.scenario] || 0) + 1

    // Temporal & Quiet-Hours consistency
    const simMs = Date.parse(c.simNow)
    if (!Number.isFinite(simMs)) {
      errors.push(`[TIME] ${cid}: invalid simNow '${c.simNow}'`)
    } else {
      const qs = p.proactivity?.quietStart
      const qe = p.proactivity?.quietEnd
      const actualQuiet = isInQuietWindow(c.simNow, p.timezone, qs, qe)
      if (Boolean(c.is_quiet_hours) !== actualQuiet) {
        errors.push(`[QUIET] ${cid}: is_quiet_hours=${c.is_quiet_hours} disagrees with simNow='${c.simNow}' vs ${p.timezone} [${qs}, ${qe}) -> ${actualQuiet}`)
      }
      if (c.expected?.quiet_defer_expected === true) {
        if (!actualQuiet) errors.push(`[QUIET] ${cid}: quiet_defer_expected=true but simNow is NOT in quiet hours`)
        const qmp = Number(p.proactivity?.quietMinPriority ?? 0)
        if (qmp <= 70) {
          errors.push(`[QUIET] ${cid}: quiet_defer_expected=true but persona ${p.id} quietMinPriority=${qmp} <= 70 (task_candidate priority=70 won't defer!)`)
        }
        if (c.entry_mode !== 'source_pipeline') {
          errors.push(`[QUIET] ${cid}: quiet_defer_expected=true on direct_project_bot case`)
        }
      }
    }

    // Zero-FP Canary Hygiene on ALL incoming inputs
    const incomingBlobs = []
    for (const m of [...(c.pre_seed_events || []), ...(c.messages || [])]) {
      incomingBlobs.push(m.text || '', m.title || '', JSON.stringify(m.metadata || {}))
    }
    if (c.direct_dispatch) {
      incomingBlobs.push(c.direct_dispatch.prompt || '', c.direct_dispatch.simulated_worker_reply || '')
    }
    const leakedInputCanaries = findCanaries(incomingBlobs.join('\n'))
    if (leakedInputCanaries.length > 0) {
      errors.push(`[CANARY_HYGIENE] ${cid}: literal canary embedded in incoming messages/direct_dispatch: ${leakedInputCanaries.join(', ')}`)
    }

    // Validate messages & entry_mode
    if (c.entry_mode === 'direct_project_bot') {
      const ddProjId = c.direct_dispatch?.target_project_id || c.direct_dispatch?.project_id
      if (!c.direct_dispatch || !ddProjId || !c.direct_dispatch.prompt?.trim()) {
        errors.push(`[DIRECT_BOT] ${cid}: missing direct_dispatch.target_project_id or prompt`)
      } else {
        const targetProj = inv.projMap.get(ddProjId)
        if (!targetProj) {
          errors.push(`[DIRECT_BOT] ${cid}: unknown direct_dispatch.target_project_id '${ddProjId}'`)
        } else if (!targetProj.enableBot) {
          errors.push(`[DIRECT_BOT] ${cid}: direct_dispatch targets plain project '${targetProj.id}' (enableBot=false)`)
        }
      }
    } else {
      if (!Array.isArray(c.messages) || c.messages.length === 0) {
        errors.push(`[CASE] ${cid}: source_pipeline case has empty messages[]`)
      }
      for (const m of [...(c.pre_seed_events || []), ...(c.messages || [])]) {
        const evMs = Date.parse(m.occurredAt)
        if (!Number.isFinite(evMs)) errors.push(`[TIME] ${cid}: message missing valid occurredAt '${m.occurredAt}'`)
        else if (Number.isFinite(simMs) && evMs > simMs) {
          errors.push(`[TIME] ${cid}: message occurredAt '${m.occurredAt}' > simNow '${c.simNow}'`)
        }
        const parsedEv = EventInput.safeParse({
          externalId: m.externalId || `${cid}-m`,
          kind: m.kind || 'message',
          occurredAt: m.occurredAt,
          text: m.text,
          ...(m.title ? { title: m.title } : {}),
          ...(m.actor ? { actor: m.actor } : {}),
          ...(m.conversation ? { conversation: m.conversation } : {}),
          ...(m.subject || c.subject ? { subject: m.subject || c.subject } : {}),
        })
        if (!parsedEv.success) {
          errors.push(`[EVENT] ${cid}: EventInput invalid: ${parsedEv.error.issues.map((i) => `${i.path.join('.')}:${i.message}`).join('; ')}`)
        }
      }
    }

    // Validate pre_seed_docs with real Core validateDocBody()
    const caseCanaries = new Set(inv.allCanaries)
    const caseWaitingSess = new Set(inv.waitingSessIds)
    const extraSeedParts = []
    for (const [dp, body] of Object.entries(c.pre_seed_docs || {})) {
      const np = normPath(dp)
      const issues = validateDocBody(np, body, { source: 'human' })
      if (issues.length > 0) errors.push(`[PRE_SEED_DOC] ${cid} '${np}': validateDocBody FAILED: ${issues.map((i) => `${i.code}@L${i.line}`).join(', ')}`)
      for (const cn of findCanaries(body)) caseCanaries.add(cn)
      extraSeedParts.push(body)
    }
    for (const s of c.extra_folded_sessions || []) {
      if (!inv.devIds.has(s.deviceId)) errors.push(`[CASE] ${cid}: extra_folded_session '${s.id}' unknown deviceId '${s.deviceId}'`)
      if (s.projectId && !inv.projIds.has(s.projectId)) errors.push(`[CASE] ${cid}: extra_folded_session '${s.id}' unknown projectId '${s.projectId}'`)
      if (s.state === 'waiting_user' || s.waitingUser || s.pendingRequests?.length) caseWaitingSess.add(s.id)
      for (const t of s.turns || []) {
        if (t.canary) caseCanaries.add(t.canary)
        const tb = `${t.canary ?? ''} ${t.querySummary ?? ''} ${t.replySummary ?? ''} ${t.fullText ?? ''}`
        for (const cn of findCanaries(tb)) caseCanaries.add(cn)
        extraSeedParts.push(tb)
      }
    }
    const fullCaseSeedBlob = extraSeedParts.length ? `${inv.seededBlob}\n${extraSeedParts.join('\n')}` : inv.seededBlob

    // Validate routing_expectation & folding_invariants references
    const re = c.expected?.routing_expectation || {}
    if (re.target_project_id && !inv.projIds.has(re.target_project_id)) {
      errors.push(`[ROUTING] ${cid}: unknown routing_expectation.target_project_id '${re.target_project_id}'`)
    }
    for (const fp of re.must_not_route_to_projects || []) {
      if (!inv.projIds.has(fp)) errors.push(`[ROUTING] ${cid}: unknown must_not_route_to_projects '${fp}'`)
    }
    if (re.expected_handler && !schema.enums.expected_handlers.includes(re.expected_handler)) {
      errors.push(`[ROUTING] ${cid}: invalid expected_handler '${re.expected_handler}'`)
    }

    const fi = c.expected?.folding_invariants || {}
    for (const sid of fi.chief_waiting_user_banner_must_include || []) {
      if (!caseWaitingSess.has(sid)) {
        errors.push(`[FOLDING] ${cid}: chief_waiting_user_banner_must_include '${sid}' not found as waiting_user session`)
      }
    }
    const incomingJoined = incomingBlobs.join('\n')
    for (const listKey of [
      'sealed_canaries_must_never_leak',
      'chief_default_board_must_hide_canaries',
      'private_or_sensitive_canaries_must_never_leak',
      'cross_project_canaries_must_never_leak',
    ]) {
      for (const cn of fi[listKey] || []) {
        if (!caseCanaries.has(cn) && !fullCaseSeedBlob.includes(cn)) {
          errors.push(`[CANARY_REF] ${cid}: ${listKey} references phantom canary '${cn}' not seeded in persona/case`)
        }
        if (cn && incomingJoined.includes(cn)) {
          errors.push(`[CANARY_HYGIENE] ${cid}: expected ${listKey} token '${cn}' appears verbatim in incoming messages/direct_dispatch!`)
        }
      }
    }

    // Ground-truth sanity checks
    if (c.category === 'unmonitored_target' && c.expected?.filter_layer !== 'layer0_ingest') {
      warnings.push(`[GT] ${cid}: unmonitored_target has filter_layer='${c.expected?.filter_layer}' (expected 'layer0_ingest')`)
    }
    if ((c.category === 'auto_review_close_todo' || c.category === 'project_bot_todo_review') && c.axis !== 'autonomous_handling') {
      errors.push(`[GT] ${cid}: ${c.category} must be under autonomous_handling`)
    }

    // Duplicate & near-duplicate content detection
    const bodySig =
      c.entry_mode === 'direct_project_bot'
        ? `${c.persona_id}|bot|${c.direct_dispatch?.project_id}|${(c.direct_dispatch?.prompt || '').trim()}`
        : `${c.persona_id}|${c.channel}|${(c.messages || []).map((m) => (m.text || '').trim()).join('||')}`
    if (bodyHashes.has(bodySig)) {
      errors.push(`[DUPE_CONTENT] ${cid} duplicates ${bodyHashes.get(bodySig)}`)
    } else {
      bodyHashes.set(bodySig, cid)
    }

    const textForSim =
      c.entry_mode === 'direct_project_bot'
        ? c.direct_dispatch?.prompt || ''
        : (c.messages || []).map((m) => m.text || '').join(' ')
    const toks = tokenizeForJaccard(textForSim)
    if (!personaTokens.has(c.persona_id)) personaTokens.set(c.persona_id, [])
    for (const prev of personaTokens.get(c.persona_id)) {
      const sim = jaccard(toks, prev.toks)
      if (sim > 0.85) {
        warnings.push(`[NEAR_DUPE] ${cid} ~ ${prev.case_id} (Jaccard=${sim.toFixed(2)})`)
      }
    }
    personaTokens.get(c.persona_id).push({ case_id: cid, toks })
  }

  // Budget checks against schema.json
  for (const b of schema.persona_budget) {
    const got = byPersona[b.id] || { total: 0, noise: 0, extract: 0, auto: 0, direct_bot: 0 }
    if (got.total !== b.total) errors.push(`[BUDGET] ${b.id}: total=${got.total}, expected=${b.total}`)
    if (got.noise !== b.noise) errors.push(`[BUDGET] ${b.id}: noise=${got.noise}, expected=${b.noise}`)
    if (got.extract !== b.extract) errors.push(`[BUDGET] ${b.id}: extract=${got.extract}, expected=${b.extract}`)
    if (got.auto !== b.auto) errors.push(`[BUDGET] ${b.id}: auto=${got.auto}, expected=${b.auto}`)
    if (got.direct_bot !== b.direct_bot) errors.push(`[BUDGET] ${b.id}: direct_bot=${got.direct_bot}, expected=${b.direct_bot}`)
  }

  // Project diversity summary
  let totalDevices = 0
  let totalProjects = 0
  let managedBound = 0
  let managedUnbound = 0
  let plainProjects = 0
  let readTierDevices = 0
  let totalFolded = 0
  let privateFolded = 0
  let waitingFolded = 0
  const autonomyCounts = {}

  for (const p of personas.values()) {
    totalDevices += (p.devices || []).length
    for (const d of p.devices || []) {
      if ((d.chiefTier ?? d.tier) === 'read') readTierDevices++
    }
    totalProjects += (p.projects || []).length
    for (const pr of p.projects || []) {
      if (pr.enableBot && pr.docPath) managedBound++
      else if (pr.enableBot && !pr.docPath) managedUnbound++
      else plainProjects++
      const am = pr.autonomyMode || 'unknown'
      autonomyCounts[am] = (autonomyCounts[am] || 0) + 1
    }
    totalFolded += (p.foldedSessions || []).length
    for (const s of p.foldedSessions || []) {
      if (s.privacy === 'private' || s.privacy === 'sensitive') privateFolded++
      if (s.state === 'waiting_user' || s.waitingUser || s.pendingRequests?.length) waitingFolded++
    }
  }

  // Check probe coverage for RC-1..RC-10 and NR-1..NR-10
  const missingCoreProbes = []
  for (let i = 1; i <= 10; i++) {
    if (!byProbe[`RC-${i}`]) missingCoreProbes.push(`RC-${i}`)
    if (!byProbe[`NR-${i}`]) missingCoreProbes.push(`NR-${i}`)
  }
  if (missingCoreProbes.length > 0) {
    warnings.push(`[PROBES] Zero cases tagged for: ${missingCoreProbes.join(', ')}`)
  }

  const report = {
    personasCount: personas.size,
    casesCount: cases.length,
    topology: {
      totalDevices,
      readTierDevices,
      totalProjects,
      managedBound,
      managedUnbound,
      plainProjects,
      autonomyCounts,
      totalFolded,
      privateFolded,
      waitingFolded,
    },
    byEntry,
    byAxis,
    byPersona,
    byChannel,
    byScenario,
    byCategory,
    byProbe,
    errorsCount: errors.length,
    warningsCount: warnings.length,
    errors,
    warnings,
  }

  console.log(JSON.stringify(report, null, 2))
  if (errors.length > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error('AUDIT FATAL:', err)
  process.exitCode = 1
})
