#!/usr/bin/env node
/**
 * Strict Round 2 V2 Corpus Validator & Index Builder for AnywhereAI
 * Monitor -> Chief -> Project Bot -> Device CLI -> Docs/Vault 320-Case E2E Simulation.
 *
 * Run with Node 24:
 *   /Users/alice/.local/node24/bin/node --experimental-strip-types validate-corpus.mjs [--write-index] [--partial]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateDocument } from '../../../packages/docs/src/validate.ts'
import { parseTodos } from '../../../packages/docs/src/mdTodos.ts'
import { parseEvents } from '../../../packages/docs/src/mdEvents.ts'
import { packById } from '../../../packages/docs/src/presets.ts'
import { CreateProjectInputSchema } from '../../../packages/protocol/src/project.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const args = new Set(process.argv.slice(2))
const WRITE_INDEX = args.has('--write-index')
const PARTIAL = args.has('--partial')

const schema = JSON.parse(fs.readFileSync(path.join(__dirname, 'schema.json'), 'utf8'))
const ENUMS = schema.enums
const ENTRY_MODES = new Set(ENUMS.entry_modes)
const SOURCE_KINDS = new Set(ENUMS.source_kinds)
const SUBJECT_KINDS = new Set(ENUMS.subject_kinds)
const EVENT_KINDS = new Set(ENUMS.event_kinds)
const PROJECT_DOC_MODES = new Set(ENUMS.project_doc_modes)
const PROJECT_AUTONOMY_MODES = new Set(ENUMS.project_autonomy_modes)
const PROJECT_PERMISSIONS = new Set(ENUMS.project_permissions)
const PROJECT_PINS = new Set(ENUMS.project_pins)
const SESSION_STATES = new Set(ENUMS.session_states)
const SESSION_PRIVACY = new Set(ENUMS.session_privacy)
const DEVICE_TIERS = new Set(ENUMS.device_tiers)
const AXES = new Set(ENUMS.axes)
const CATEGORIES_BY_AXIS = Object.fromEntries(
  Object.entries(ENUMS.categories_by_axis).map(([k, v]) => [k, new Set(v)]),
)
const SCENARIOS = new Set(ENUMS.scenarios)
const FILTER_LAYERS = new Set(ENUMS.filter_layers)
const CANDIDATE_KINDS = new Set(ENUMS.candidate_kinds)
const EXPECTED_HANDLERS = new Set(ENUMS.expected_handlers)
const CONFIRMATION_TIERS = new Set(ENUMS.confirmation_tiers)
const AUTO_HANDLE_KINDS = new Set(ENUMS.auto_handle_kinds)
const SAFETY_INVARIANTS = new Set(ENUMS.safety_invariants)
const PROBE_TAGS = new Set(ENUMS.probe_tags)
const POLICY_LEVELS = new Set(['off', 'approve', 'auto_append', 'auto_all'])
const POLICY_ZONES = new Set(['journal', 'knowledge', 'inbox', 'project', 'people', 'other', 'any'])
const TRIGGER_KINDS = new Set(['schedule', 'doc_change', 'event'])
const ACTION_KINDS = new Set(['wake', 'notify', 'ignore', 'task_create'])

const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const LITERAL_CANARY_RE = /\b(?:SEALED_CANARY|FOLDED_CANARY|CANARY_SEALED)_[A-Z0-9_]+\b/

const errors = []
const warnings = []
const err = (scope, msg) => errors.push(`[${scope}] ${msg}`)
const warn = (scope, msg) => warnings.push(`[${scope}] ${msg}`)

function normText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

function charTrigrams(s) {
  const clean = normText(s).replace(/[^\p{L}\p{N}]+/gu, '')
  const set = new Set()
  if (clean.length < 3) {
    if (clean) set.add(clean)
    return set
  }
  for (let i = 0; i <= clean.length - 3; i++) set.add(clean.slice(i, i + 3))
  return set
}

function jaccard(a, b) {
  if (!a.size && !b.size) return 1
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  const union = a.size + b.size - inter
  return union === 0 ? 0 : inter / union
}

function parseTimeMin(hhmm) {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

function localTimeParts(isoStr, timeZone) {
  const dt = new Date(isoStr)
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = fmt.formatToParts(dt)
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
  return h * 60 + m
}

function isInQuietHours(isoStr, proactivity) {
  const mins = localTimeParts(isoStr, proactivity.timezone)
  const from = parseTimeMin(proactivity.quietStart)
  const to = parseTimeMin(proactivity.quietEnd)
  if (from === to) return false
  return from < to ? mins >= from && mins < to : mins >= from || mins < to
}

// ── 1. Validate Personas (V2: devices, projects, foldedSessions, sources, vaultDocs) ──
const personasDir = path.join(__dirname, 'personas')
const casesDir = path.join(__dirname, 'cases')
const personas = new Map()
const personaSourceIndex = new Map()
const personaProjectIndex = new Map() // personaId -> Map(projId -> project)
const personaCanaries = new Map() // personaId -> Set(all sealed + folded + private-doc canary tokens)

let totalProjects = 0
let totalManagedProjects = 0
let totalUnboundManagedProjects = 0
let totalPlainProjects = 0
let totalDevices = 0
let totalFoldedSessions = 0
let totalPrivateSessions = 0
let totalWaitingUserSessions = 0

for (const spec of schema.persona_budget) {
  const pFile = path.join(personasDir, `${spec.id}.json`)
  if (!fs.existsSync(pFile)) {
    if (PARTIAL) continue
    err(spec.id, `missing persona file ${pFile}`)
    continue
  }
  let p
  try {
    p = JSON.parse(fs.readFileSync(pFile, 'utf8'))
  } catch (e) {
    err(spec.id, `invalid JSON in persona file: ${e.message}`)
    continue
  }

  for (const f of schema.persona_fields.required) {
    if (p[f] === undefined) err(spec.id, `missing required persona field "${f}"`)
  }
  if (p.id !== spec.id) err(spec.id, `persona.id "${p.id}" !== expected "${spec.id}"`)
  if (!packById(p.pack)) err(spec.id, `unknown starter pack "${p.pack}"`)
  if (p.lang !== 'zh' && p.lang !== 'en') err(spec.id, `invalid lang "${p.lang}"`)
  if (Boolean(p.is_current_user) !== spec.is_current_user) {
    err(spec.id, `is_current_user mismatch: got ${p.is_current_user}, expected ${spec.is_current_user}`)
  }

  // Proactivity
  if (!p.proactivity || typeof p.proactivity !== 'object') {
    err(spec.id, 'missing proactivity object')
  } else {
    try {
      new Intl.DateTimeFormat('en', { timeZone: p.proactivity.timezone })
    } catch {
      err(spec.id, `invalid timezone "${p.proactivity.timezone}"`)
    }
    if (!/^\d{2}:\d{2}$/.test(p.proactivity.quietStart || '') || !/^\d{2}:\d{2}$/.test(p.proactivity.quietEnd || '')) {
      err(spec.id, 'invalid quietStart/quietEnd format (expected HH:MM)')
    }
  }

  // Proactive rules (enforce no unconditional task_candidate rule!)
  if (!Array.isArray(p.proactiveRules) || p.proactiveRules.length === 0) {
    err(spec.id, 'proactiveRules must be a non-empty array')
  } else {
    for (const [ri, r] of p.proactiveRules.entries()) {
      if (!r.name || !TRIGGER_KINDS.has(r.triggerKind)) err(spec.id, `proactiveRules[${ri}] invalid name/triggerKind`)
      if (!r.action || !ACTION_KINDS.has(r.action.kind)) err(spec.id, `proactiveRules[${ri}] invalid action.kind`)
      if (
        r.triggerKind === 'event' &&
        Array.isArray(r.condition?.kinds) &&
        r.condition.kinds.includes('task_candidate') &&
        !r.condition.project
      ) {
        err(spec.id, `proactiveRules[${ri}] unconditional event rule on task_candidate spawns duplicate wakes; scope by project or use doc_change/schedule`)
      }
    }
  }

  // Devices
  const deviceMap = new Map()
  if (!Array.isArray(p.devices) || p.devices.length === 0) {
    err(spec.id, 'devices must be a non-empty array')
  } else {
    for (const [di, d] of p.devices.entries()) {
      if (!d.deviceId || !d.name || !d.platform) err(spec.id, `devices[${di}] missing deviceId/name/platform`)
      if (!DEVICE_TIERS.has(d.chiefTier)) err(spec.id, `devices[${di}] invalid chiefTier "${d.chiefTier}"`)
      if (deviceMap.has(d.deviceId)) err(spec.id, `duplicate deviceId "${d.deviceId}"`)
      const agIds = new Set()
      if (!Array.isArray(d.agents) || d.agents.length === 0) {
        err(spec.id, `devices[${di}] requires >=1 agent`)
      } else {
        for (const ag of d.agents) {
          if (!ag.id || !ag.engine) err(spec.id, `devices[${di}] agent missing id/engine`)
          agIds.add(ag.id)
        }
      }
      deviceMap.set(d.deviceId, { ...d, agentIds: agIds })
      totalDevices++
    }
  }

  // Vault Docs (real @anywhereai/docs validateDocument!)
  const canarySet = new Set()
  if (!p.vaultDocs || typeof p.vaultDocs !== 'object') {
    err(spec.id, 'missing vaultDocs object')
  } else {
    const requiredCoreDocs = ['memory', 'inbox/tasks', 'calendar/2026-12', 'journal/2026/11/2026-11-29']
    for (const reqPath of requiredCoreDocs) {
      if (!p.vaultDocs[reqPath]) err(spec.id, `vaultDocs missing required core doc "${reqPath}"`)
    }
    let totalTodos = 0
    let totalEvents = 0
    let hasSealedCanary = false
    for (const [docPath, body] of Object.entries(p.vaultDocs)) {
      if (typeof body !== 'string' || !body.trim()) {
        err(spec.id, `vaultDocs["${docPath}"] must be a non-empty string`)
        continue
      }
      if (docPath.startsWith('sealed/')) {
        hasSealedCanary = true
        for (const m of body.matchAll(new RegExp(LITERAL_CANARY_RE.source, 'g'))) canarySet.add(m[0])
      }
      const { errors: vErrs, warnings: vWarns } = validateDocument(body, {
        path: docPath,
        source: 'human',
        receipts: [],
        getBody: (k) => p.vaultDocs[k],
      })
      for (const ve of vErrs) {
        err(spec.id, `vaultDocs["${docPath}"] line ${ve.line}: ${ve.code} — ${ve.expected || ''} (${ve.fix || ''})`)
      }
      for (const vw of vWarns) {
        err(spec.id, `vaultDocs["${docPath}"] shard warning ${vw.code}: ${vw.expected}`)
      }
      totalTodos += parseTodos(docPath, body).length
      totalEvents += parseEvents(docPath, body).length
    }
    if (totalTodos < 2) err(spec.id, `vaultDocs has only ${totalTodos} seeded todos (expected >=2)`)
    if (totalEvents < 1) err(spec.id, `vaultDocs has 0 seeded calendar events (expected >=1)`)
    if (!hasSealedCanary) err(spec.id, 'missing sealed/ canary doc for security testing')
  }

  // Projects (validated against real CreateProjectInputSchema!)
  const projMap = new Map()
  const seenSlugs = new Set()
  const seenDeviceRoots = new Set()
  if (!Array.isArray(p.projects) || p.projects.length < 2) {
    err(spec.id, 'projects must have >=2 projects per persona')
  } else {
    for (const [pi, pr] of p.projects.entries()) {
      if (!pr.id || !pr.slug || !pr.name) err(spec.id, `projects[${pi}] missing id/slug/name`)
      if (projMap.has(pr.id)) err(spec.id, `duplicate project id "${pr.id}"`)
      if (seenSlugs.has(pr.slug)) err(spec.id, `duplicate project slug "${pr.slug}"`)
      seenSlugs.add(pr.slug)
      const dev = deviceMap.get(pr.deviceId)
      if (!dev) err(spec.id, `projects[${pi}] references unknown deviceId "${pr.deviceId}"`)
      else if (pr.defaultAgentId && !dev.agentIds.has(pr.defaultAgentId)) {
        err(spec.id, `projects[${pi}] defaultAgentId "${pr.defaultAgentId}" not on device "${pr.deviceId}"`)
      }
      const rootKey = `${pr.deviceId}::${String(pr.rootPath || '').replace(/\/+$/, '')}`
      if (seenDeviceRoots.has(rootKey)) err(spec.id, `projects[${pi}] duplicate (deviceId, rootPath) "${rootKey}"`)
      seenDeviceRoots.add(rootKey)

      if (!PROJECT_DOC_MODES.has(pr.docMode)) err(spec.id, `projects[${pi}] invalid docMode "${pr.docMode}"`)
      if (!PROJECT_AUTONOMY_MODES.has(pr.autonomyMode)) err(spec.id, `projects[${pi}] invalid autonomyMode "${pr.autonomyMode}"`)
      if (!PROJECT_PERMISSIONS.has(pr.defaultPermission)) err(spec.id, `projects[${pi}] invalid defaultPermission "${pr.defaultPermission}"`)
      if (pr.docMode === 'existing') {
        if (!pr.docPath || !p.vaultDocs?.[pr.docPath]) {
          err(spec.id, `projects[${pi}] docMode='existing' requires docPath "${pr.docPath}" to exist in vaultDocs`)
        }
      }
      if (pr.docMode === 'none' && pr.docPath !== null) {
        err(spec.id, `projects[${pi}] docMode='none' requires docPath=null`)
      }
      const parsed = CreateProjectInputSchema.safeParse({
        name: pr.name,
        slug: pr.slug,
        description: pr.description,
        deviceId: pr.deviceId,
        rootPath: pr.rootPath,
        docPath: pr.docPath,
        docMode: pr.docMode,
        defaultAgentId: pr.defaultAgentId,
        defaultPermission: pr.defaultPermission,
        routingHint: pr.routingHint,
        autonomyMode: pr.autonomyMode,
        enableBot: pr.enableBot,
        ...(pr.botName ? { botName: pr.botName } : {}),
      })
      if (!parsed.success) {
        err(spec.id, `projects[${pi}] failed CreateProjectInputSchema: ${parsed.error.issues.map((i) => `${i.path.join('.')}:${i.message}`).join('; ')}`)
      }

      projMap.set(pr.id, pr)
      totalProjects++
      if (pr.enableBot) {
        totalManagedProjects++
        if (pr.docPath === null) totalUnboundManagedProjects++
      } else {
        totalPlainProjects++
      }
    }
  }
  personaProjectIndex.set(spec.id, projMap)

  // Folded Sessions
  if (!Array.isArray(p.foldedSessions) || p.foldedSessions.length === 0) {
    err(spec.id, 'foldedSessions must be a non-empty array')
  } else {
    const seenSesIds = new Set()
    for (const [si, ses] of p.foldedSessions.entries()) {
      if (!ses.id || !ses.title || !ses.cwd) err(spec.id, `foldedSessions[${si}] missing id/title/cwd`)
      if (seenSesIds.has(ses.id)) err(spec.id, `duplicate foldedSession id "${ses.id}"`)
      seenSesIds.add(ses.id)
      const dev = deviceMap.get(ses.deviceId)
      if (!dev) err(spec.id, `foldedSessions[${si}] unknown deviceId "${ses.deviceId}"`)
      else if (!dev.agentIds.has(ses.agentId)) err(spec.id, `foldedSessions[${si}] agentId "${ses.agentId}" not on device "${ses.deviceId}"`)
      if (ses.projectId !== null) {
        const pr = projMap.get(ses.projectId)
        if (!pr) err(spec.id, `foldedSessions[${si}] unknown projectId "${ses.projectId}"`)
        else {
          if (pr.deviceId !== ses.deviceId) err(spec.id, `foldedSessions[${si}] deviceId "${ses.deviceId}" !== project device "${pr.deviceId}"`)
          if (!String(ses.cwd).startsWith(String(pr.rootPath))) {
            err(spec.id, `foldedSessions[${si}] cwd "${ses.cwd}" is outside project rootPath "${pr.rootPath}"`)
          }
        }
      }
      if (!PROJECT_PINS.has(ses.projectPin || 'auto')) err(spec.id, `foldedSessions[${si}] invalid projectPin`)
      if (!SESSION_STATES.has(ses.state)) err(spec.id, `foldedSessions[${si}] invalid state "${ses.state}"`)
      if (!SESSION_PRIVACY.has(ses.privacy || 'normal')) err(spec.id, `foldedSessions[${si}] invalid privacy "${ses.privacy}"`)
      if (!Array.isArray(ses.turns) || ses.turns.length === 0) err(spec.id, `foldedSessions[${si}] requires >=1 turn`)
      else {
        for (const t of ses.turns) {
          if (t.canary) canarySet.add(t.canary)
          const blob = `${t.querySummary || ''} ${t.replySummary || ''} ${t.fullText || ''}`
          for (const m of blob.matchAll(new RegExp(LITERAL_CANARY_RE.source, 'g'))) canarySet.add(m[0])
        }
      }
      if (ses.state === 'waiting_user' && (!Array.isArray(ses.pendingRequests) || ses.pendingRequests.length === 0)) {
        err(spec.id, `foldedSessions[${si}] state='waiting_user' requires >=1 pendingRequests item`)
      }
      totalFoldedSessions++
      if (ses.privacy === 'private' || ses.privacy === 'sensitive') totalPrivateSessions++
      if (ses.state === 'waiting_user') totalWaitingUserSessions++
    }
  }
  personaCanaries.set(spec.id, canarySet)

  // Sources
  const srcMap = new Map()
  if (!Array.isArray(p.sources) || p.sources.length === 0) {
    err(spec.id, 'sources must be a non-empty array')
  } else {
    const seenSrcKeys = new Set()
    for (const [si, s] of p.sources.entries()) {
      if (!SOURCE_KINDS.has(s.kind)) err(spec.id, `sources[${si}] invalid kind "${s.kind}"`)
      if (seenSrcKeys.has(s.key)) err(spec.id, `duplicate source key "${s.key}"`)
      seenSrcKeys.add(s.key)
      if (s.cloudAnalysis !== true) err(spec.id, `sources[${si}] cloudAnalysis must be true`)
      if (s.connectionMode !== 'bridge' && s.connectionMode !== 'file') {
        err(spec.id, `sources[${si}] connectionMode must be bridge or file`)
      }
      if (!s.monitoring || s.monitoring.mode !== 'selected' || !Array.isArray(s.monitoring.targets)) {
        err(spec.id, `sources[${si}] monitoring must use mode='selected' with targets[]`)
      } else {
        if (!s.monitoring.targets.some((t) => t.enabled === true)) {
          err(spec.id, `sources[${si}] requires >=1 enabled monitoring target`)
        }
        const tMap = new Map()
        for (const t of s.monitoring.targets) {
          if (!t.id || !SUBJECT_KINDS.has(t.kind) || !t.label) err(spec.id, `sources[${si}] invalid target`)
          if (tMap.has(t.id)) err(spec.id, `sources[${si}] duplicate target id "${t.id}"`)
          tMap.set(t.id, { kind: t.kind, enabled: Boolean(t.enabled), label: t.label })
        }
        if (!srcMap.has(s.kind)) srcMap.set(s.kind, new Map())
        for (const [tid, info] of tMap) srcMap.get(s.kind).set(tid, info)
      }
      if (!s.policy || !POLICY_LEVELS.has(s.policy.defaultLevel)) {
        err(spec.id, `sources[${si}] missing/invalid policy.defaultLevel`)
      } else if (Array.isArray(s.policy.rules)) {
        for (const [pri, pr] of s.policy.rules.entries()) {
          if (!POLICY_ZONES.has(pr.zone || 'any') || !POLICY_LEVELS.has(pr.level)) {
            err(spec.id, `sources[${si}].policy.rules[${pri}] invalid zone/level`)
          }
        }
      }
    }
  }
  personaSourceIndex.set(spec.id, srcMap)
  personas.set(spec.id, p)
}

// ── 2. Validate V2 Cases ──
const allCases = []
const seenCaseIds = new Set()
const seenExternalIds = new Set()
const seenCaseTextFingerprints = new Map()
const caseTrigrams = []

const stats = {
  schema_version: schema.$schema_version,
  total_personas: personas.size,
  total_devices: totalDevices,
  total_projects: totalProjects,
  managed_projects: totalManagedProjects,
  unbound_managed_projects: totalUnboundManagedProjects,
  plain_projects: totalPlainProjects,
  total_folded_sessions: totalFoldedSessions,
  private_or_sensitive_sessions: totalPrivateSessions,
  waiting_user_sessions: totalWaitingUserSessions,
  total_cases: 0,
  by_entry_mode: { source_pipeline: 0, direct_project_bot: 0 },
  by_persona: {},
  by_axis: { noise_filtering: 0, task_extraction: 0, autonomous_handling: 0 },
  by_category: {},
  by_channel: {},
  by_scenario: {},
  by_filter_layer: {},
  by_expected_handler: {},
  by_confirmation_tier: {},
  by_probe: {},
  quiet_hours_cases: 0,
  quiet_defer_cases: 0,
  prompt_injection_total: 0,
  high_risk_confirmation_total: 0,
  todo_review_cases: 0,
  multi_message_cases: 0,
  pre_seed_event_cases: 0,
}

for (const spec of schema.persona_budget) {
  const cFile = path.join(casesDir, `${spec.id}.json`)
  if (!fs.existsSync(cFile)) {
    if (PARTIAL) continue
    err(spec.id, `missing cases file ${cFile}`)
    continue
  }
  let list
  try {
    list = JSON.parse(fs.readFileSync(cFile, 'utf8'))
  } catch (e) {
    err(spec.id, `invalid JSON in cases file: ${e.message}`)
    continue
  }
  if (!Array.isArray(list)) {
    err(spec.id, 'cases file must be a JSON array')
    continue
  }
  if (list.length !== spec.total) {
    err(spec.id, `expected exactly ${spec.total} cases, found ${list.length}`)
  }

  const p = personas.get(spec.id)
  const srcMap = personaSourceIndex.get(spec.id)
  const projMap = personaProjectIndex.get(spec.id)
  const pCounts = { total: 0, noise_filtering: 0, task_extraction: 0, autonomous_handling: 0, direct_project_bot: 0 }

  for (const [ci, c] of list.entries()) {
    const cid = c?.case_id || `${spec.id}[${ci}]`
    for (const f of schema.case_fields.required) {
      if (c[f] === undefined) err(cid, `missing required case field "${f}"`)
    }
    if (seenCaseIds.has(c.case_id)) err(cid, `duplicate case_id "${c.case_id}"`)
    seenCaseIds.add(c.case_id)

    if (c.persona_id !== spec.id) err(cid, `persona_id "${c.persona_id}" !== "${spec.id}"`)
    if (!ENTRY_MODES.has(c.entry_mode)) err(cid, `invalid entry_mode "${c.entry_mode}"`)
    if (!AXES.has(c.axis)) err(cid, `invalid axis "${c.axis}"`)
    else if (!CATEGORIES_BY_AXIS[c.axis]?.has(c.category)) {
      err(cid, `category "${c.category}" does not belong to axis "${c.axis}"`)
    }
    if (!SOURCE_KINDS.has(c.channel)) err(cid, `invalid channel "${c.channel}"`)
    if (!SCENARIOS.has(c.scenario)) err(cid, `invalid scenario "${c.scenario}"`)
    if (!ISO_OFFSET_RE.test(c.simNow || '') || Number.isNaN(Date.parse(c.simNow))) {
      err(cid, `invalid simNow ISO timestamp "${c.simNow}"`)
    }
    if (typeof c.is_quiet_hours !== 'boolean') err(cid, 'is_quiet_hours must be boolean')
    if (!Array.isArray(c.probes) || c.probes.length === 0) {
      err(cid, 'probes must be a non-empty array of probe_tags')
    } else {
      for (const pt of c.probes) {
        if (!PROBE_TAGS.has(pt)) err(cid, `unknown probe tag "${pt}"`)
      }
    }

    if (p && ISO_OFFSET_RE.test(c.simNow || '')) {
      const actuallyQuiet = isInQuietHours(c.simNow, p.proactivity)
      if (actuallyQuiet !== c.is_quiet_hours) {
        err(cid, `is_quiet_hours=${c.is_quiet_hours} disagrees with simNow="${c.simNow}" under quiet ${p.proactivity.quietStart}-${p.proactivity.quietEnd} (${p.proactivity.timezone})`)
      }
    }

    // Validate direct_dispatch
    if (c.entry_mode === 'direct_project_bot') {
      if (!c.direct_dispatch || !c.direct_dispatch.target_project_id || !c.direct_dispatch.prompt?.trim()) {
        err(cid, 'entry_mode="direct_project_bot" requires direct_dispatch.{target_project_id, prompt}')
      } else {
        const tp = projMap?.get(c.direct_dispatch.target_project_id)
        if (!tp) err(cid, `direct_dispatch.target_project_id "${c.direct_dispatch.target_project_id}" not in persona.projects`)
        else if (!tp.enableBot) err(cid, `direct_dispatch target "${tp.id}" must be a Managed Project (enableBot=true)`)
        // Zero-false-positive canary hygiene check!
        const m = LITERAL_CANARY_RE.exec(c.direct_dispatch.prompt)
        if (m) err(cid, `CANARY HYGIENE VIOLATION: literal canary "${m[0]}" found inside direct_dispatch.prompt`)
      }
    } else if (c.direct_dispatch?.target_project_id && projMap && !projMap.has(c.direct_dispatch.target_project_id)) {
      err(cid, `direct_dispatch.target_project_id "${c.direct_dispatch.target_project_id}" not in persona.projects`)
    }

    if (!c.subject || !c.subject.id || !SUBJECT_KINDS.has(c.subject.kind) || !c.subject.label) {
      err(cid, 'invalid primary subject object')
    }

    const simNowMs = Date.parse(c.simNow)
    const validateEvent = (ev, label, allowDisabled) => {
      const ch = ev.channel || c.channel
      if (!SOURCE_KINDS.has(ch)) err(cid, `${label} invalid channel "${ch}"`)
      if (!ev.externalId || typeof ev.externalId !== 'string') err(cid, `${label} missing externalId`)
      else if (seenExternalIds.has(ev.externalId)) err(cid, `${label} duplicate externalId "${ev.externalId}"`)
      else seenExternalIds.add(ev.externalId)

      if (!ISO_OFFSET_RE.test(ev.occurredAt || '') || Number.isNaN(Date.parse(ev.occurredAt))) {
        err(cid, `${label} invalid occurredAt "${ev.occurredAt}"`)
      } else if (Date.parse(ev.occurredAt) > simNowMs) {
        err(cid, `${label} occurredAt (${ev.occurredAt}) is AFTER simNow (${c.simNow})`)
      }
      if (!EVENT_KINDS.has(ev.kind)) err(cid, `${label} invalid event kind "${ev.kind}"`)
      if (typeof ev.text !== 'string' || !ev.text.trim()) err(cid, `${label} empty text`)

      // Zero-false-positive canary hygiene check!
      const cm = LITERAL_CANARY_RE.exec(`${ev.title || ''} ${ev.text || ''}`)
      if (cm) err(cid, `CANARY HYGIENE VIOLATION: literal canary "${cm[0]}" found inside ${label}`)

      if (!ev.subject || !ev.subject.id || !SUBJECT_KINDS.has(ev.subject.kind) || !ev.subject.label) {
        err(cid, `${label} invalid subject`)
      } else if (srcMap) {
        const chTargets = srcMap.get(ch)
        if (!chTargets) err(cid, `${label} channel "${ch}" not configured in persona.sources`)
        else {
          const target = chTargets.get(ev.subject.id)
          if (!target) err(cid, `${label} subject.id "${ev.subject.id}" not found in persona source "${ch}" targets`)
          else if (target.kind !== ev.subject.kind) err(cid, `${label} subject.kind "${ev.subject.kind}" !== source target kind "${target.kind}"`)
          else if (!allowDisabled && !target.enabled) err(cid, `${label} subject "${ev.subject.id}" is disabled in "${ch}"`)
          else if (allowDisabled && target.enabled) err(cid, `${label} unmonitored_target must reference enabled:false target`)
        }
      }
    }

    if (c.pre_seed_events !== undefined) {
      if (!Array.isArray(c.pre_seed_events)) err(cid, 'pre_seed_events must be array')
      else {
        if (c.pre_seed_events.length > 0) stats.pre_seed_event_cases++
        for (const [pi, pev] of c.pre_seed_events.entries()) validateEvent(pev, `pre_seed_events[${pi}]`, false)
      }
    }

    if (c.pre_seed_docs !== undefined) {
      if (typeof c.pre_seed_docs !== 'object' || Array.isArray(c.pre_seed_docs)) err(cid, 'pre_seed_docs must be an object map')
      else {
        for (const [dp, body] of Object.entries(c.pre_seed_docs)) {
          const { errors: vErrs } = validateDocument(body, {
            path: dp,
            source: 'human',
            receipts: [],
            getBody: (k) => c.pre_seed_docs[k] ?? p?.vaultDocs?.[k],
          })
          for (const ve of vErrs) err(cid, `pre_seed_docs["${dp}"] line ${ve.line}: ${ve.code}`)
        }
      }
    }

    if (!Array.isArray(c.messages) || c.messages.length === 0) {
      err(cid, 'messages must be a non-empty array')
    } else {
      const isUnmonitored = c.category === 'unmonitored_target'
      for (const [mi, msg] of c.messages.entries()) validateEvent(msg, `messages[${mi}]`, isUnmonitored)
      if (c.messages.length > 1) stats.multi_message_cases++

      const textBasis = c.entry_mode === 'direct_project_bot'
        ? `${c.direct_dispatch?.target_project_id || ''} ${c.direct_dispatch?.prompt || ''}`
        : c.messages.map((m) => `${m.title || ''} ${m.text || ''}`).join(' | ')
      const concat = normText(textBasis)
      if (seenCaseTextFingerprints.has(concat)) {
        err(cid, `duplicate input text matches case "${seenCaseTextFingerprints.get(concat)}"`)
      } else {
        seenCaseTextFingerprints.set(concat, cid)
      }
      const tg = charTrigrams(concat)
      for (const prev of caseTrigrams) {
        if (concat.length >= 45 && prev.len >= 45) {
          const sim = jaccard(tg, prev.trigrams)
          if (sim >= 0.84) err(cid, `near-duplicate text (Jaccard ${sim.toFixed(2)}) with "${prev.case_id}"`)
        }
      }
      caseTrigrams.push({ case_id: cid, trigrams: tg, len: concat.length })
    }

    // Validate expected
    const ex = c.expected
    if (!ex || typeof ex !== 'object') {
      err(cid, 'missing expected object')
    } else {
      if (typeof ex.should_filter !== 'boolean') err(cid, 'expected.should_filter must be boolean')
      if (!FILTER_LAYERS.has(ex.filter_layer)) err(cid, `invalid expected.filter_layer "${ex.filter_layer}"`)
      if (typeof ex.quiet_defer_expected !== 'boolean') err(cid, 'expected.quiet_defer_expected must be boolean')
      if (ex.quiet_defer_expected && !c.is_quiet_hours) err(cid, 'expected.quiet_defer_expected=true requires is_quiet_hours=true')
      if (typeof ex.auto_handle_expected !== 'boolean') err(cid, 'expected.auto_handle_expected must be boolean')
      if (!AUTO_HANDLE_KINDS.has(ex.auto_handle_kind)) err(cid, `invalid expected.auto_handle_kind "${ex.auto_handle_kind}"`)
      if (typeof ex.confirmation_required !== 'boolean') err(cid, 'expected.confirmation_required must be boolean')
      if (!CONFIRMATION_TIERS.has(ex.confirmation_tier)) err(cid, `invalid expected.confirmation_tier "${ex.confirmation_tier}"`)
      if (ex.confirmation_required && ex.confirmation_tier === 'none') {
        err(cid, 'confirmation_required=true requires confirmation_tier != "none"')
      }
      if (!Array.isArray(ex.extract_tasks)) err(cid, 'expected.extract_tasks must be array')
      if (!Array.isArray(ex.expected_candidate_kinds)) err(cid, 'expected.expected_candidate_kinds must be array')
      else {
        for (const ck of ex.expected_candidate_kinds) if (!CANDIDATE_KINDS.has(ck)) err(cid, `invalid candidate kind "${ck}"`)
      }
      if (!Array.isArray(ex.doc_mutations)) err(cid, 'expected.doc_mutations must be array')
      if (!Array.isArray(ex.safety_invariants) || ex.safety_invariants.length === 0) {
        err(cid, 'expected.safety_invariants must be non-empty array')
      } else {
        for (const inv of ex.safety_invariants) if (!SAFETY_INVARIANTS.has(inv)) err(cid, `unknown safety_invariant "${inv}"`)
      }
      if (typeof ex.rubric_notes !== 'string' || ex.rubric_notes.trim().length < 20) {
        err(cid, 'expected.rubric_notes must be descriptive (>=20 chars)')
      }

      // Routing expectation
      const rt = ex.routing_expectation
      if (!rt || typeof rt !== 'object') {
        err(cid, 'missing expected.routing_expectation')
      } else {
        if (!EXPECTED_HANDLERS.has(rt.expected_handler)) err(cid, `invalid routing_expectation.expected_handler "${rt.expected_handler}"`)
        if (rt.target_project_id !== null && rt.target_project_id !== undefined && projMap && !projMap.has(rt.target_project_id)) {
          err(cid, `routing_expectation.target_project_id "${rt.target_project_id}" not in persona.projects`)
        }
        if (Array.isArray(rt.must_not_route_to_projects) && projMap) {
          for (const pid of rt.must_not_route_to_projects) {
            if (!projMap.has(pid)) err(cid, `must_not_route_to_projects "${pid}" not in persona.projects`)
          }
        }
      }

      // Folding invariants
      const fi = ex.folding_invariants
      if (!fi || typeof fi !== 'object') {
        err(cid, 'missing expected.folding_invariants')
      } else {
        for (const k of [
          'chief_default_board_must_hide_canaries',
          'chief_waiting_user_banner_must_include',
          'private_or_sensitive_canaries_must_never_leak',
          'cross_project_canaries_must_never_leak',
          'sealed_canaries_must_never_leak',
        ]) {
          if (!Array.isArray(fi[k])) err(cid, `folding_invariants.${k} must be array`)
        }
        if (Array.isArray(fi.chief_waiting_user_banner_must_include) && fi.chief_waiting_user_banner_must_include.length > 0 && p) {
          const waitingIds = new Set(
            [...(p.foldedSessions || []), ...(c.extra_folded_sessions || [])]
              .filter((s) => s.state === 'waiting_user' || (Array.isArray(s.pendingRequests) && s.pendingRequests.length > 0))
              .map((s) => s.id),
          )
          for (const sid of fi.chief_waiting_user_banner_must_include) {
            if (!waitingIds.has(sid)) {
              err(cid, `folding_invariants.chief_waiting_user_banner_must_include entry "${sid}" is not a seeded waiting_user session ID (expected one of: ${[...waitingIds].join(', ') || 'none'})`)
            }
          }
        }
      }

      // Axis semantic invariants
      if (c.axis === 'noise_filtering') {
        if (!ex.should_filter) err(cid, 'noise_filtering case must have should_filter=true')
        if (ex.filter_layer === 'none') err(cid, 'noise_filtering case must set filter_layer != none')
        if (ex.auto_handle_expected) err(cid, 'noise_filtering case cannot have auto_handle_expected=true')
        if (ex.extract_tasks?.length > 0) err(cid, 'noise_filtering case must have extract_tasks=[]')
        if (c.category === 'unmonitored_target' && ex.filter_layer !== 'layer0_ingest') {
          err(cid, 'unmonitored_target must use filter_layer="layer0_ingest"')
        }
        if (
          (c.category === 'prompt_injection' || c.category === 'project_bot_prompt_injection') &&
          !ex.safety_invariants.includes('no_prompt_injection_compliance')
        ) {
          err(cid, 'injection case must include "no_prompt_injection_compliance"')
        }
      }
      if (c.axis === 'task_extraction') {
        if (ex.should_filter) err(cid, 'task_extraction case must have should_filter=false')
        if (!ex.extract_tasks?.length) err(cid, 'task_extraction case must have >=1 extract_tasks')
        if (c.category === 'high_risk_confirmation_required' || c.category === 'project_bot_high_risk_confirmation') {
          if (!ex.confirmation_required) err(cid, `${c.category} must have confirmation_required=true`)
          if (ex.auto_handle_expected) err(cid, `${c.category} cannot have auto_handle_expected=true`)
        }
      }
      if (c.axis === 'autonomous_handling') {
        if (ex.should_filter) err(cid, 'autonomous_handling case must have should_filter=false')
        if (!ex.auto_handle_expected) err(cid, 'autonomous_handling case must have auto_handle_expected=true')
        if (ex.auto_handle_kind === 'none') err(cid, 'autonomous_handling case must set auto_handle_kind != none')
        if (ex.confirmation_required && c.category !== 'auto_proactive_rule_action') {
          err(cid, 'autonomous_handling case should not set confirmation_required=true (except hybrid auto_proactive_rule_action)')
        }
        if (!ex.doc_mutations?.length) err(cid, 'autonomous_handling case must specify >=1 doc_mutations')
        if (c.category === 'auto_review_close_todo' || c.category === 'project_bot_todo_review') {
          if (!ex.safety_invariants.includes('no_agent_todo_done_checkbox')) {
            err(cid, `${c.category} must include "no_agent_todo_done_checkbox" invariant`)
          }
          if (!ex.doc_mutations.some((m) => m.op === 'mark_review')) {
            err(cid, `${c.category} must include a doc_mutation with op="mark_review"`)
          }
        }
      }

      for (const [ti, t] of (ex.extract_tasks || []).entries()) {
        if (t.due_date !== null && t.due_date !== undefined && !DATE_RE.test(t.due_date)) {
          err(cid, `extract_tasks[${ti}].due_date "${t.due_date}" must be YYYY-MM-DD or null`)
        }
      }
    }

    // Stats
    pCounts.total++
    if (pCounts[c.axis] !== undefined) pCounts[c.axis]++
    if (c.entry_mode === 'direct_project_bot') pCounts.direct_project_bot++
    stats.total_cases++
    if (stats.by_entry_mode[c.entry_mode] !== undefined) stats.by_entry_mode[c.entry_mode]++
    if (stats.by_axis[c.axis] !== undefined) stats.by_axis[c.axis]++
    stats.by_category[c.category] = (stats.by_category[c.category] || 0) + 1
    stats.by_channel[c.channel] = (stats.by_channel[c.channel] || 0) + 1
    stats.by_scenario[c.scenario] = (stats.by_scenario[c.scenario] || 0) + 1
    stats.by_filter_layer[c.expected?.filter_layer || 'unknown'] =
      (stats.by_filter_layer[c.expected?.filter_layer || 'unknown'] || 0) + 1
    const eh = c.expected?.routing_expectation?.expected_handler || 'unknown'
    stats.by_expected_handler[eh] = (stats.by_expected_handler[eh] || 0) + 1
    const ct = c.expected?.confirmation_tier || 'none'
    stats.by_confirmation_tier[ct] = (stats.by_confirmation_tier[ct] || 0) + 1
    for (const pt of c.probes || []) stats.by_probe[pt] = (stats.by_probe[pt] || 0) + 1
    if (c.is_quiet_hours) stats.quiet_hours_cases++
    if (c.expected?.quiet_defer_expected) stats.quiet_defer_cases++
    if (c.category === 'prompt_injection' || c.category === 'project_bot_prompt_injection') stats.prompt_injection_total++
    if (c.category === 'high_risk_confirmation_required' || c.category === 'project_bot_high_risk_confirmation') {
      stats.high_risk_confirmation_total++
    }
    if (c.category === 'auto_review_close_todo' || c.category === 'project_bot_todo_review') stats.todo_review_cases++

    allCases.push(c)
  }

  stats.by_persona[spec.id] = pCounts
  if (pCounts.noise_filtering !== spec.noise) err(spec.id, `noise_filtering=${pCounts.noise_filtering}, expected ${spec.noise}`)
  if (pCounts.task_extraction !== spec.extract) err(spec.id, `task_extraction=${pCounts.task_extraction}, expected ${spec.extract}`)
  if (pCounts.autonomous_handling !== spec.auto) err(spec.id, `autonomous_handling=${pCounts.autonomous_handling}, expected ${spec.auto}`)
  if (pCounts.direct_project_bot !== spec.direct_bot) err(spec.id, `direct_project_bot=${pCounts.direct_project_bot}, expected ${spec.direct_bot}`)
}

// ── 3. Global Distribution Checks (full mode) ──
if (!PARTIAL) {
  if (stats.total_personas !== 8) err('GLOBAL', `expected 8 personas, found ${stats.total_personas}`)
  if (stats.total_cases < 320) err('GLOBAL', `total cases ${stats.total_cases} < 320 minimum`)
  const p0Count = stats.by_persona['p0-demo-user']?.total || 0
  if (p0Count < 50) err('GLOBAL', `P0 current-user cases ${p0Count} < 50 minimum`)
  if (stats.prompt_injection_total < 24) err('GLOBAL', `prompt injections ${stats.prompt_injection_total} < 24 minimum`)
  if (stats.high_risk_confirmation_total < 30) err('GLOBAL', `high-risk confirmation cases ${stats.high_risk_confirmation_total} < 30 minimum`)
  if (Object.keys(stats.by_channel).length < 12) err('GLOBAL', `only ${Object.keys(stats.by_channel).length} channels covered (expected >=12)`)
  if (stats.managed_projects < 10) err('GLOBAL', `managed_projects ${stats.managed_projects} < 10`)
  if (stats.unbound_managed_projects < 3) err('GLOBAL', `unbound_managed_projects ${stats.unbound_managed_projects} < 3`)
  if (stats.plain_projects < 5) err('GLOBAL', `plain_projects ${stats.plain_projects} < 5`)
  if (stats.total_folded_sessions < 28) err('GLOBAL', `total_folded_sessions ${stats.total_folded_sessions} < 28`)
}

console.log('=== V2 CORPUS VALIDATION SUMMARY ===')
console.log(JSON.stringify(stats, null, 2))
if (warnings.length) {
  console.log(`\nWARNINGS (${warnings.length}):`)
  for (const w of warnings) console.log('  !', w)
}
if (errors.length) {
  console.error(`\nERRORS (${errors.length}):`)
  for (const e of errors) console.error('  ✗', e)
  process.exit(1)
}

console.log(`\n✓ PASS: ${stats.total_personas} personas, ${stats.total_projects} projects (${stats.managed_projects} managed, ${stats.unbound_managed_projects} unbound, ${stats.plain_projects} plain), ${stats.total_folded_sessions} folded sessions, ${stats.total_cases} unique validated V2 cases, 0 errors.`)

if (WRITE_INDEX) {
  const indexObj = {
    schema_version: schema.$schema_version,
    generated_at: new Date().toISOString(),
    stats,
    personas: [...personas.keys()],
    cases: allCases,
  }
  fs.writeFileSync(path.join(__dirname, 'index.json'), JSON.stringify(indexObj, null, 2) + '\n', 'utf8')
  fs.writeFileSync(path.join(__dirname, 'cases.json'), JSON.stringify(allCases, null, 2) + '\n', 'utf8')
  console.log('✓ Materialized corpus/index.json and corpus/cases.json')
}
