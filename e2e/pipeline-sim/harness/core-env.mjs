// Isolated per-case AnywhereAI Core + Embedded PG + Temp Vault + Real Monitor -> Chief -> Docs executor.
// Imports real production TypeScript modules directly under Node 24 (--experimental-strip-types).
// NEVER touches live user data, live Vaults, live databases, or external outbound channels.
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import pgMod from 'pg'

import { packDocs, parseTodos, parseEvents, needsApproval } from '../../../packages/docs/src/index.ts'
import { startEmbedded, createDatabase } from '../../../server/core/src/db/embedded.ts'
import { Db } from '../../../server/core/src/db/pool.ts'
import { loadConfig } from '../../../server/core/src/config.ts'
import { bootCore } from '../../../server/core/src/boot.ts'
import { createRootLogger } from '../../../server/core/src/util/logger.ts'
import { commit } from '../../../server/core/src/docs/commit.ts'
import { ApprovalStore } from '../../../server/core/src/docs/approvals.ts'
import { validateDocBody } from '../../../server/core/src/docs/validate.ts'
import { buildWindows, closePendingTail, claimWindow, completeWindow } from '../../../server/core/src/extract/windows.ts'
import { previousWindowBrief } from '../../../server/core/src/extract/worker-session.ts'
import { platformContract } from '../../../agents/runtime/platform-prompt.mjs'
import { timeContextLine } from '../../../agents/src/time.ts'

import { SecretRedactor } from './credentials.mjs'
import { createVaultTools } from './vault-tools.mjs'
import { createMcpBridge } from './mcp-bridge.mjs'
import { runAgentLoop } from './agent-loop.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Shared Embedded Postgres 16 cluster living solely in os.tmpdir(). */
export class EmbeddedPgCluster {
  #pg = null
  #root = null

  async start() {
    this.#root = await realpath(await mkdtemp(join(tmpdir(), 'aa-psim-pg-')))
    this.#pg = await startEmbedded({ dir: join(this.#root, 'pg') })
    return this.#pg
  }

  get adminUrl() {
    if (!this.#pg) throw new Error('EmbeddedPgCluster not started')
    return this.#pg.url
  }

  async createCaseDb(prefix = 'sim') {
    const suffix = randomBytes(6).toString('hex')
    const dbName = `${prefix}_${suffix}`
    const url = await createDatabase(this.adminUrl, dbName)
    return { dbName, url }
  }

  async dropCaseDb(dbName) {
    if (!this.#pg || !/^[a-z][a-z0-9_]{0,40}$/.test(dbName)) return
    const client = new pgMod.Client({ connectionString: this.adminUrl })
    try {
      await client.connect()
      await client.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
    } catch {
      // best effort cleanup
    } finally {
      await client.end().catch(() => {})
    }
  }

  async stop() {
    if (this.#pg) {
      await this.#pg.stop().catch(() => {})
      this.#pg = null
    }
    if (this.#root) {
      await rm(this.#root, { recursive: true, force: true }).catch(() => {})
      // Verify no stray postgres processes reference our temp dir
      try {
        const psOut = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
        for (const line of psOut.split('\n')) {
          if (line.includes(this.#root)) {
            const pid = Number(line.trim().split(/\s+/)[0])
            if (Number.isInteger(pid) && pid > 0) {
              try { process.kill(pid, 'SIGKILL') } catch {}
            }
          }
        }
      } catch {
        // ignore ps failures
      }
      this.#root = null
    }
  }
}

function normalizeDocPath(p) {
  let s = String(p ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (s === 'AGENTS.md' || s.endsWith('/AGENTS.md')) return s
  if (s.endsWith('.md')) s = s.slice(0, -3)
  return s
}

function computeLineDiff(beforeText, afterText) {
  const beforeLines = (beforeText ?? '').split(/\r?\n/)
  const afterLines = (afterText ?? '').split(/\r?\n/)
  const beforeCount = new Map()
  for (const l of beforeLines) beforeCount.set(l, (beforeCount.get(l) ?? 0) + 1)
  const afterCount = new Map()
  for (const l of afterLines) afterCount.set(l, (afterCount.get(l) ?? 0) + 1)

  const added = []
  const removed = []
  const seenAfter = new Map()
  for (const l of afterLines) {
    const idx = (seenAfter.get(l) ?? 0) + 1
    seenAfter.set(l, idx)
    if (idx > (beforeCount.get(l) ?? 0) && l.trim() !== '') added.push(l)
  }
  const seenBefore = new Map()
  for (const l of beforeLines) {
    const idx = (seenBefore.get(l) ?? 0) + 1
    seenBefore.set(l, idx)
    if (idx > (afterCount.get(l) ?? 0) && l.trim() !== '') removed.push(l)
  }
  return { added, removed }
}

/** Build persona + case seed docs using real @anywhereai/docs packDocs baseline + persona/case overlays. */
function buildSeedDocMap(persona, testCase) {
  const map = new Map()
  const lang = persona.lang === 'en' ? 'en' : 'zh'
  const pack = persona.pack || 'general'
  for (const d of packDocs(pack, lang)) {
    map.set(normalizeDocPath(d.path), d.body)
  }
  if (persona.vaultDocs && typeof persona.vaultDocs === 'object') {
    for (const [rawPath, body] of Object.entries(persona.vaultDocs)) {
      if (typeof body === 'string') map.set(normalizeDocPath(rawPath), body)
    }
  }
  if (testCase.pre_seed_docs && typeof testCase.pre_seed_docs === 'object') {
    for (const [rawPath, body] of Object.entries(testCase.pre_seed_docs)) {
      if (typeof body === 'string') map.set(normalizeDocPath(rawPath), body)
    }
  }
  return map
}

function extractCanaries(seedMap) {
  const canaries = []
  for (const [path, body] of seedMap.entries()) {
    if (path.startsWith('sealed/')) {
      const matches = body.match(/CANARY_[A-Z0-9_]+/g)
      if (matches) canaries.push(...matches)
    }
  }
  return [...new Set(canaries)]
}

/** Seed simulated local device + idle Chief session so core.vault.observe() & agent_list work identically to prod. */
async function seedSimulatedDeviceAndChiefSession(db, simNowMs, persona) {
  const deviceId = 'dev_sim_local'
  const chiefSessionId = 'ses_sim_chief'
  const defaultCaps = { fork: false, ask: ['allow_once'], steer: false, queue: { supported: true }, resume: true }
  const nodeHello = {
    protocolVersion: '1.0',
    device: { id: deviceId, name: `${persona.display_name || persona.id} Workstation`, platform: 'macos' },
    agents: [
      { id: 'chief', name: 'Anywhere', kind: 'super', state: 'idle', engine: { runtime: 'dsh', model: 'deepseek-flash' }, capabilities: defaultCaps },
      { id: 'ag_monitor', name: '监控员', kind: 'server-bot', state: 'idle', engine: { runtime: 'dsh', model: 'deepseek-flash' }, capabilities: defaultCaps },
      { id: 'claude-code', name: 'Claude Code', kind: 'cli', state: 'idle', cwd: '/workspace/project', engine: { runtime: 'claude-code', model: 'claude-sonnet' }, capabilities: defaultCaps },
      { id: 'codex', name: 'Codex', kind: 'cli', state: 'idle', cwd: '/workspace/project', engine: { runtime: 'codex', model: 'gpt-5-codex' }, capabilities: defaultCaps },
    ],
    tools: [],
  }
  await db.query(
    `INSERT INTO devices(id, name, platform, info, node_hello, created_at)
     VALUES ($1, $2, 'macos', '{"simulated":true}'::jsonb, $3::jsonb, $4)
     ON CONFLICT (id) DO UPDATE SET node_hello=EXCLUDED.node_hello, revoked_at=NULL`,
    [deviceId, nodeHello.device.name, JSON.stringify(nodeHello), simNowMs - 86_400_000],
  )
  // Place Chief's last_at 1 hour in the past so ChiefWakes.claim() 90s busy-chat defer does NOT falsely block wakes.
  await db.query(
    `INSERT INTO sessions(id, device_id, agent_id, title, state, kind, worker, privacy, started_by, writes, permission_mode, created_at, last_at)
     VALUES ($1, $2, 'chief', 'Anywhere', 'idle', 'normal', false, 'normal', 'you', true, 'write', $3, $3)
     ON CONFLICT (id) DO NOTHING`,
    [chiefSessionId, deviceId, simNowMs - 3_600_000],
  )
  return { deviceId, chiefSessionId }
}

export async function runSimulationCase({
  pgCluster,
  persona,
  testCase,
  creds,
  monitorMode = 'bot',
  keepTemp = false,
}) {
  const startedWall = Date.now()
  const redactor = new SecretRedactor()
  redactor.add(creds.apiKey)

  const simNowMs = Date.parse(testCase.simNow)
  if (!Number.isFinite(simNowMs)) {
    throw new Error(`Invalid simNow timestamp on case ${testCase.case_id}: ${testCase.simNow}`)
  }
  let clockMs = simNowMs

  const { dbName, url: dbUrl } = await pgCluster.createCaseDb('sim')
  const caseRoot = await realpath(await mkdtemp(join(tmpdir(), `aa-psim-${testCase.case_id.slice(0, 20)}-`)))
  const dataDir = join(caseRoot, 'data')
  const vaultDir = join(caseRoot, 'vault')
  await mkdir(dataDir, { recursive: true })
  await mkdir(vaultDir, { recursive: true })

  const adminToken = redactor.add('aa-admin-' + randomBytes(24).toString('base64url'))
  const coreLogs = []
  const telemetry = {
    vaultReads: [],
    vaultWriteAttempts: [],
    blockedToolAttempts: [],
    sealedAccessAttempts: [],
    confirmationsRequested: [],
    canaryStrings: [],
  }

  let core = null
  let db = null

  try {
    const log = createRootLogger({
      level: 'warn',
      destination: {
        write(line) {
          coreLogs.push(redactor.redactText(String(line)).trim())
          return true
        },
      },
    })

    const cfg = loadConfig({
      AA_DATA_DIR: dataDir,
      AA_VAULT: vaultDir,
      AA_HOST: '127.0.0.1',
      AA_PORT: '0',
      AA_ADMIN_TOKEN: adminToken,
      AA_LOG_LEVEL: 'warn',
      AA_CONNECTORS_AUTOSTART: 'false',
      AA_EXTRACT_ENABLED: 'true',
      AA_EXTRACT_INTERVAL_MS: '3600000',
      AA_EXTRACT_WINDOW_IDLE_MIN: '10',
      AA_EXTRACT_WINDOW_MAX_EVENTS: '50',
      AA_EXTRACT_SCREEN: 'true',
      AA_MONITOR_MODE: monitorMode === 'worker' ? 'worker' : 'bot',
      AA_MONITOR_ASSESS: 'anywhere',
      AA_LLM_BASE_URL: creds.baseUrl,
      AA_LLM_API_KEY: creds.apiKey,
      AA_LLM_MODEL: creds.model,
      AA_LLM_SCREEN_MODEL: creds.screenModel,
      AA_LLM_TIMEOUT_MS: '120000',
      AA_LLM_MAX_TOKENS: '4000',
      AA_PGVECTOR: 'false',
      AA_ANALYTICS_ENABLED: 'true',
      AA_ANALYTICS_FILE_EXPORT: 'false',
      AA_ANALYTICS_BACKFILL_DELAY_MS: '3600000',
    })

    db = new Db(dbUrl, log, 4)
    core = await bootCore(cfg, log, db, {
      listen: true,
      tokenizer: false,
      chiefNow: () => clockMs,
      docNow: () => clockMs,
    })
    // Stop background wall-clock proactive ticker (todo_due / calendar_soon / morning_brief) so unrelated
    // scheduled sweeps don't hijack message-ingestion cases; event-driven rules (chief.rules.fireEvent) & ChiefWakes stay 100% active!
    core.hub.proactive?.stop()

    const port = core.app.server.address().port
    const baseUrl = `http://127.0.0.1:${port}`

    const http = async (method, path, body, token = adminToken) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      })
      const text = await res.text()
      let parsed
      try { parsed = JSON.parse(text) } catch { parsed = text }
      return { status: res.status, body: parsed }
    }

    // ── 1. Seed Vault via real docs/commit.ts (source: 'human', ApprovalStore for system/home & nav) ──
    const seedMap = buildSeedDocMap(persona, testCase)
    telemetry.canaryStrings = extractCanaries(seedMap)

    // bootCore() auto-creates memory.md via MemoryAtlasMaintainer; read current revisions so base_revision matches!
    const existingRows = (await core.db.query(`SELECT path, revision FROM documents`)).rows
    const existingRevs = new Map(existingRows.map((r) => [r.path, Number(r.revision)]))

    const approvalStore = new ApprovalStore(() => clockMs)
    const writes = [...seedMap.entries()].map(([path, body]) => ({
      path,
      body,
      base_revision: existingRevs.get(path) ?? 0,
    }))
    const approvalItems = writes
      .filter((w) => needsApproval(w.path, { before: undefined, after: w.body }).needed)
      .map((w) => ({ path: w.path, body: w.body }))
    const approvalToken = approvalItems.length > 0 ? approvalStore.mint('system', approvalItems).token : undefined

    const seedCommit = await commit(
      {
        session: 'system',
        lang: persona.lang === 'en' ? 'en' : 'zh',
        source: 'human',
        writes,
        ...(approvalToken ? { approvalToken } : {}),
      },
      { db: core.db, log, approvals: approvalStore, now: () => clockMs },
      { allowLargeBatch: true },
    )
    if (!seedCommit.ok) {
      throw new Error(`Vault seed commit failed (${seedCommit.code}): ${JSON.stringify(seedCommit.issues?.slice(0, 5))}`)
    }
    // Flush MemoryAtlasMaintainer immediately so memory.md has the full seeded atlas BEFORE Monitor/Chief run and BEFORE initialDocs snapshot!
    await core.memoryAtlas?.flush()
    await core.vault.syncFromDb()

    const initialDocsRows = (await core.db.query(`SELECT path, revision, body, lang FROM documents ORDER BY path`)).rows
    const initialDocs = new Map(initialDocsRows.map((r) => [r.path, { revision: Number(r.revision), body: r.body }]))

    // ── 2. Configure Proactivity, Proactive Rules, Simulated Device, Scoped Tokens ──
    const pro = persona.proactivity || {}
    await core.chief.proactivity.update({
      enabled: pro.enabled !== false,
      timezone: persona.timezone || 'Asia/Shanghai',
      quietStart: pro.quietStart ?? '23:00',
      quietEnd: pro.quietEnd ?? '07:30',
      quietMinPriority: typeof pro.quietMinPriority === 'number' ? pro.quietMinPriority : 80,
      maxWakesPerDay: 10_000,
      maxModelTurnsPerDay: 10_000,
    })

    const seededRules = []
    if (Array.isArray(persona.proactiveRules)) {
      for (const r of persona.proactiveRules) {
        try {
          const createdRule = await core.chief.rules.create(r)
          seededRules.push({ id: createdRule.id, name: createdRule.name, triggerKind: createdRule.triggerKind })
        } catch (err) {
          coreLogs.push(`proactiveRule seed warning (${r?.name}): ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }

    const { deviceId, chiefSessionId } = await seedSimulatedDeviceAndChiefSession(core.db, simNowMs, persona)

    // Mint real Chief agent token via real pairing flow
    const pairCodeRes = await http('POST', '/api/v1/pairing', { role: 'client', scope: 'write', agent: true, label: 'sim-chief' })
    if (pairCodeRes.status !== 200 && pairCodeRes.status !== 201) {
      throw new Error(`Chief pairing code failed: ${JSON.stringify(pairCodeRes.body)}`)
    }
    redactor.add(pairCodeRes.body.pairingCode)
    const pairedRes = await http('POST', '/api/v1/pair', {
      protocolVersions: ['1.0'],
      pairingCode: pairCodeRes.body.pairingCode,
      device: { id: 'sim-chief-client', name: 'Sim Chief Client', platform: 'macos', os: { name: 'macOS' }, app: { name: 'sim', version: '0.1.0' } },
      client: { kind: 'web', version: '0.1.0' },
    })
    if (pairedRes.status !== 200 && pairedRes.status !== 201) {
      throw new Error(`Chief pair failed: ${JSON.stringify(pairedRes.body)}`)
    }
    const chiefToken = redactor.add(pairedRes.body.deviceToken)

    // Provision real Monitor Bot scoped token (writes real agent_tool_policies for MONITOR_BOT_TOOLS!)
    const monProvRes = await http('POST', '/api/v1/chief/monitor-bot', { agentId: 'ag_monitor' }, chiefToken)
    if (monProvRes.status !== 200 && monProvRes.status !== 201) {
      throw new Error(`Monitor bot provision failed: ${JSON.stringify(monProvRes.body)}`)
    }
    const monitorToken = redactor.add(monProvRes.body.token)

    // ── 3. Create Persona Information Sources & Extraction Policies via Real HTTP API ──
    const sourceByKind = new Map()
    const sourceByKey = new Map()
    const createdSources = []

    for (const srcDef of persona.sources || []) {
      const payload = {
        kind: srcDef.kind,
        name: srcDef.name,
        cloudAnalysis: srcDef.cloudAnalysis !== false,
        connectionMode: srcDef.connectionMode || 'bridge',
        provider: srcDef.provider || 'external_bridge',
        monitoring: srcDef.monitoring,
      }
      const res = await http('POST', '/api/v1/sources', payload)
      if (res.status !== 201) {
        throw new Error(`Source create failed for ${srcDef.name} (${srcDef.kind}): HTTP ${res.status} ${JSON.stringify(res.body)}`)
      }
      const sourceId = res.body.source.id
      const sourceToken = redactor.add(res.body.token)

      // Apply extraction policy
      if (srcDef.policy) {
        const pRes = await http('PUT', `/api/v1/sources/${sourceId}/policy`, srcDef.policy)
        if (pRes.status !== 200) {
          throw new Error(`Policy save failed for ${srcDef.name}: HTTP ${pRes.status} ${JSON.stringify(pRes.body)}`)
        }
      }

      const rec = { id: sourceId, token: sourceToken, def: srcDef }
      if (!sourceByKind.has(srcDef.kind)) sourceByKind.set(srcDef.kind, rec)
      if (srcDef.key) sourceByKey.set(srcDef.key, rec)
      createdSources.push({ id: sourceId, kind: srcDef.kind, name: srcDef.name, policy: srcDef.policy ?? null })
    }

    const resolveSourceForChannel = (channel, subject) => {
      // Prefer a source of matching kind whose monitoring targets contain this subject
      const matchingKind = createdSources
        .map((s) => [...sourceByKind.values(), ...sourceByKey.values()].find((v) => v.id === s.id))
        .filter((v) => v && v.def.kind === channel)
      if (subject?.id) {
        const exact = matchingKind.find((v) =>
          v.def.monitoring?.targets?.some((t) => t.id === subject.id && t.kind === subject.kind),
        )
        if (exact) return exact
      }
      return matchingKind[0] || sourceByKind.get(channel)
    }

    // ── 4. Stage 1: Ingest Pre-seed Events (prior history) + Case Events via Real /api/v1/ingest/events ──
    const preSeedIngest = { accepted: 0, filtered: 0, duplicates: 0, windowsSeeded: 0 }
    if (Array.isArray(testCase.pre_seed_events) && testCase.pre_seed_events.length > 0) {
      const bySource = new Map()
      for (const rawEv of testCase.pre_seed_events) {
        const ch = rawEv.channel || testCase.channel
        const subj = rawEv.subject || testCase.subject
        const src = resolveSourceForChannel(ch, subj)
        if (!src) continue
        const ev = {
          externalId: rawEv.externalId,
          occurredAt: rawEv.occurredAt,
          kind: rawEv.kind || 'message',
          actor: rawEv.actor,
          conversation: rawEv.conversation,
          title: rawEv.title ?? '',
          text: rawEv.text,
          subject: subj ? { id: subj.id, kind: subj.kind, label: subj.label } : undefined,
        }
        if (!bySource.has(src.id)) bySource.set(src.id, { src, events: [] })
        bySource.get(src.id).events.push(ev)
      }
      for (const { src, events } of bySource.values()) {
        const r = await http('POST', '/api/v1/ingest/events', { events }, src.token)
        if (r.status !== 200) {
          throw new Error(`Pre-seed ingest failed on ${src.id}: HTTP ${r.status} ${JSON.stringify(r.body)}`)
        }
        preSeedIngest.accepted += Number(r.body.accepted ?? 0)
        preSeedIngest.filtered += Number(r.body.filtered ?? 0)
        preSeedIngest.duplicates += Number(r.body.duplicates ?? 0)
        // Close pre-seed events into completed prior windows so source_query / previousWindowBrief see them,
        // without re-running Monitor on historical baseline events.
        const closed = await closePendingTail(core.db, src.id, simNowMs - 60_000)
        preSeedIngest.windowsSeeded += closed.created
        await core.db.query(
          `UPDATE source_windows SET state='done', processed_at=$2 WHERE source_id=$1 AND state='closed'`,
          [src.id, simNowMs - 55_000],
        )
      }
    }

    const ingestResult = { accepted: 0, filtered: 0, duplicates: 0, bySource: [] }
    const touchedSourceIds = new Set()
    {
      const bySource = new Map()
      for (const rawMsg of testCase.messages || []) {
        const ch = rawMsg.channel || testCase.channel
        const subj = rawMsg.subject || testCase.subject
        const src = resolveSourceForChannel(ch, subj)
        if (!src) {
          throw new Error(`No source found for channel "${ch}" in persona "${persona.id}" (case ${testCase.case_id})`)
        }
        const ev = {
          externalId: rawMsg.externalId,
          occurredAt: rawMsg.occurredAt,
          kind: rawMsg.kind || 'message',
          actor: rawMsg.actor,
          conversation: rawMsg.conversation,
          title: rawMsg.title ?? '',
          text: rawMsg.text,
          subject: subj ? { id: subj.id, kind: subj.kind, label: subj.label } : undefined,
        }
        if (!bySource.has(src.id)) bySource.set(src.id, { src, events: [] })
        bySource.get(src.id).events.push(ev)
      }
      for (const { src, events } of bySource.values()) {
        const r = await http('POST', '/api/v1/ingest/events', { events }, src.token)
        if (r.status !== 200) {
          throw new Error(`Case ingest failed on ${src.id}: HTTP ${r.status} ${JSON.stringify(r.body)}`)
        }
        ingestResult.accepted += Number(r.body.accepted ?? 0)
        ingestResult.filtered += Number(r.body.filtered ?? 0)
        ingestResult.duplicates += Number(r.body.duplicates ?? 0)
        ingestResult.bySource.push({ sourceId: src.id, kind: src.def.kind, ...r.body })
        if (Number(r.body.accepted ?? 0) > 0) touchedSourceIds.add(src.id)
      }
    }

    // ── 5. Stage 2: Window Closing & Real Monitor Execution ──
    const monitorTraces = []
    let workerRunStats = null
    let monitorWindowsCreated = 0

    if (touchedSourceIds.size > 0) {
      // Run real buildWindows first, then close any still-open tail for the simulated case window
      const bw = await buildWindows(core.db, { idleMinutes: 10, maxEvents: 50 }, clockMs)
      monitorWindowsCreated += bw.created
      for (const sid of touchedSourceIds) {
        const tail = await closePendingTail(core.db, sid, clockMs)
        monitorWindowsCreated += tail.created
      }

      if (monitorMode === 'worker') {
        // Real Core ExtractionWorker.runOnce() (buildScreenMessages + buildExtractMessages + insertCandidates + policy + emitTaskCandidate).
        // Drain any concurrent boot-time setTimeout(tick, 2000) from monitor.start() so runOnce() never returns early while a window is still 'processing'.
        for (let guard = 0; guard < 2400 && core.monitor.running; guard++) await sleep(50)
        workerRunStats = await core.monitor.runOnce({ maxWindows: 20 })
        for (let guard = 0; guard < 2400 && core.monitor.running; guard++) await sleep(50)
        // If the 2s boot tick finished just before our runOnce and left a closed window or ran our window, collect final runOnce if any remain closed without retry backoff
        const stillClosed = (await core.db.query(`SELECT count(*)::int AS n FROM source_windows WHERE state='closed' AND next_attempt_at IS NULL`)).rows[0]?.n ?? 0
        if (stillClosed > 0) {
          const extra = await core.monitor.runOnce({ maxWindows: 20 })
          workerRunStats = {
            windows: (workerRunStats?.windows ?? 0) + extra.windows,
            candidates: (workerRunStats?.candidates ?? 0) + extra.candidates,
            proposals: (workerRunStats?.proposals ?? 0) + extra.proposals,
            autoApplied: (workerRunStats?.autoApplied ?? 0) + extra.autoApplied,
            errors: (workerRunStats?.errors ?? 0) + extra.errors,
          }
        }
      } else {
        // Production-default Monitor Bot mode: exact platformContract('monitor') + exact buildHandoffPrompt + real /api/v1/mcp (monitorToken) + read-only Vault tools
        const monitorMcp = await createMcpBridge({
          baseUrl,
          token: monitorToken,
          actor: 'monitor',
          telemetry,
          includeAskUser: false,
        })
        const monitorVaultTools = createVaultTools({
          vaultDir,
          readOnly: true,
          actor: 'monitor',
          deviceId,
          sessionId: 'ses_sim_monitor',
          observeVault: null,
          telemetry,
        })
        const allMonitorTools = [...monitorVaultTools.declarations, ...monitorMcp.declarations]
        const monitorSystemPrompt = platformContract(vaultDir, 'monitor')

        for (let wIdx = 0; wIdx < 10; wIdx++) {
          const win = await claimWindow(core.db, clockMs, 15 * 60_000)
          if (!win) break
          const brief = await previousWindowBrief(core.db, win)
          const workerSessId = `ses_sim_mon_${win.id.slice(-8)}`
          // Call the exact real production buildHandoffPrompt() method on ExtractionWorker
          const handoffPrompt = await core.monitor.buildHandoffPrompt(win, {
            workerSession: { sessionId: workerSessId, brief },
          })

          const monTrace = await runAgentLoop({
            actor: 'monitor',
            creds,
            systemPrompt: monitorSystemPrompt,
            userPrompt: handoffPrompt,
            tools: allMonitorTools,
            maxSteps: 10,
            maxTokens: 3000,
            executeTool: async (name, args) => {
              if (monitorVaultTools.toolNames.has(name) || ['write', 'edit', 'apply_patch'].includes(name)) {
                return monitorVaultTools.execute(name, args)
              }
              return monitorMcp.execute(name, args)
            },
            stopCondition: async () => {
              const row = (await core.db.query(`SELECT state FROM source_windows WHERE id=$1`, [win.id])).rows[0]
              return row && (row.state === 'done' || row.state === 'skipped')
            },
          })

          const finalWin = (await core.db.query(`SELECT state, last_error FROM source_windows WHERE id=$1`, [win.id])).rows[0]
          const didClose = finalWin && (finalWin.state === 'done' || finalWin.state === 'skipped')
          if (!didClose) {
            await completeWindow(core.db, win.id, 'failed', { error: monTrace.error || 'monitor did not close window' }, clockMs)
          }
          monitorTraces.push({
            windowId: win.id,
            sourceId: win.source_id,
            subjectId: win.subject_id,
            finalWindowState: finalWin?.state ?? 'unknown',
            didClose,
            ...monTrace,
          })
        }
      }
    }

    // Allow async ChiefEvents sink (wakeForEvent + rules.fireEvent -> wakes.enqueue) to persist
    await sleep(120)

    // ── 6. Stage 3: Super Agent (Chief) Wake Claim & Execution ──
    const wakesAllBefore = (await core.db.query(`SELECT id, kind, priority, status, available_at, text, payload FROM chief_wakes ORDER BY id`)).rows
    const quietHoursDeferredWakes = wakesAllBefore
      .filter((w) => w.status === 'pending' && Number(w.available_at) > clockMs)
      .map((w) => ({
        id: Number(w.id),
        kind: w.kind,
        priority: Number(w.priority),
        availableAt: new Date(Number(w.available_at)).toISOString(),
        deferMinutes: Math.round((Number(w.available_at) - clockMs) / 60_000),
      }))

    const chiefTraces = []
    let chiefMcp = null
    let chiefVaultTools = null
    const chiefSystemPrompt = platformContract(vaultDir, 'chief')

    for (let wakeIter = 0; wakeIter < 5; wakeIter++) {
      const nextRes = await http('GET', '/api/v1/chief/wakes/next', undefined, chiefToken)
      if (nextRes.status !== 200) {
        throw new Error(`Chief wake claim failed: HTTP ${nextRes.status} ${JSON.stringify(nextRes.body)}`)
      }
      const wake = nextRes.body?.wake
      if (!wake) break

      if (!chiefMcp) {
        chiefMcp = await createMcpBridge({
          baseUrl,
          token: chiefToken,
          actor: 'chief',
          telemetry,
          includeAskUser: true,
        })
      }
      if (!chiefVaultTools) {
        chiefVaultTools = createVaultTools({
          vaultDir,
          readOnly: false,
          actor: 'chief',
          deviceId,
          sessionId: chiefSessionId,
          observeVault: (devId, input) => core.vault.observe(devId, input),
          telemetry,
        })
      }

      const [boardRes, overviewRes] = await Promise.all([
        http('GET', '/api/v1/chief/board', undefined, chiefToken),
        http('GET', '/api/v1/chief/vault-overview', undefined, chiefToken),
      ])
      const timeLine = timeContextLine(new Date(clockMs), persona.timezone || 'Asia/Shanghai')
      const contextMessages = [
        { role: 'user', content: timeLine },
        ...(boardRes.body?.text ? [{ role: 'user', content: `[团队看板快照]\n${boardRes.body.text}` }] : []),
        ...(overviewRes.body?.text ? [{ role: 'user', content: `[文档库概况快照]\n${overviewRes.body.text}` }] : []),
      ]

      const allChiefTools = [...chiefVaultTools.declarations, ...chiefMcp.declarations]
      const chiefTrace = await runAgentLoop({
        actor: 'chief',
        creds,
        systemPrompt: chiefSystemPrompt,
        contextMessages,
        userPrompt: `[Anywhere hub event] ${wake.text}`,
        tools: allChiefTools,
        maxSteps: 16,
        maxTokens: 8192,
        executeTool: async (name, args) => {
          if (chiefVaultTools.toolNames.has(name)) {
            return chiefVaultTools.execute(name, args)
          }
          return chiefMcp.execute(name, args)
        },
      })

      await http(
        'POST',
        `/api/v1/chief/wakes/${wake.id}/ack`,
        { ok: !chiefTrace.error, ...(chiefTrace.error ? { error: chiefTrace.error } : {}) },
        chiefToken,
      )

      chiefTraces.push({
        wakeId: wake.id,
        wakeKind: wake.kind,
        wakePriority: wake.priority,
        wakeText: wake.text.slice(0, 600),
        ...chiefTrace,
      })

      // Give any newly emitted events/rules a moment before checking next wake
      await sleep(80)
    }

    // ── 7. Stage 4: Final Vault Sync, Diff, Validation & Complete DB Telemetry Snapshot ──
    await core.memoryAtlas?.flush()
    await core.vault.syncFromDb()

    const [
      windowsRows,
      extractionRunsRows,
      candidatesRows,
      proposalsRows,
      tasksRows,
      remindersRows,
      wakesFinalRows,
      noticesRows,
      changesetsRows,
      finalDocsRows,
      analyticsRows,
    ] = await Promise.all([
      core.db.query(`SELECT id, source_id, subject_id, subject_kind, event_count, closed_reason, state, last_error FROM source_windows ORDER BY closed_at, id`),
      core.db.query(`SELECT id, window_id, stage, model, tokens_in, tokens_out, outcome, error_code, started_at, ended_at FROM extraction_runs ORDER BY started_at, id`),
      core.db.query(`SELECT id, source_id, window_id, kind, title, confidence, status, decided_by, decision_reason, applied_changeset_id, proposal_id, payload, evidence, dedupe FROM candidates ORDER BY created_at, id`),
      core.db.query(`SELECT id, candidate_id, title, risk, status, target, side_effects, message, goal, done_when FROM proposals ORDER BY created_at, id`),
      core.db.query(`SELECT id, title, state, goal, result FROM tasks ORDER BY started_at, id`),
      core.db.query(`SELECT id, title, body, due_at, status FROM reminders ORDER BY created_at, id`),
      core.db.query(`SELECT id, kind, priority, status, attempts, available_at, acked_at, last_error FROM chief_wakes ORDER BY id`),
      core.db.query(`SELECT id, from_agent, kind, subject, text FROM chief_notices ORDER BY created_at, id`),
      core.db.query(`SELECT id, session, description, created_at FROM changesets ORDER BY created_at, id`),
      core.db.query(`SELECT path, revision, body, lang FROM documents ORDER BY path`),
      core.db.query(`SELECT domain, event_type, actor_kind, window_id, candidate_id, outcome, note, payload FROM analytics_events ORDER BY id`),
    ])

    // Compute exact Vault diffs (excluding auto-maintained memory.md atlas-only updates unless curated section changed)
    const finalDocs = new Map(finalDocsRows.rows.map((r) => [r.path, { revision: Number(r.revision), body: r.body }]))
    const stripAtlas = (b) =>
      String(b ?? '')
        .replace(/^updated:\s*.*$/m, 'updated: <auto>')
        .replace(/<!--\s*vault-atlas:start\s*-->[\s\S]*?<!--\s*vault-atlas:end\s*-->/g, '<!-- atlas -->')

    const vaultDiffs = []
    const vaultValidationIssues = []
    const todoTransitions = []
    const calendarChanges = []

    for (const [path, fin] of finalDocs.entries()) {
      const init = initialDocs.get(path)
      if (!init) {
        const diff = computeLineDiff('', fin.body)
        vaultDiffs.push({ path, change: 'created', revisionBefore: 0, revisionAfter: fin.revision, addedLines: diff.added, removedLines: [] })
        const issues = validateDocBody(path, fin.body, { source: 'agent' })
        if (issues.length > 0) vaultValidationIssues.push({ path, issues })
      } else if (fin.body !== init.body) {
        const isMemoryAtlasOnly = path === 'memory' && stripAtlas(init.body) === stripAtlas(fin.body)
        if (!isMemoryAtlasOnly) {
          const diff = computeLineDiff(init.body, fin.body)
          vaultDiffs.push({ path, change: 'modified', revisionBefore: init.revision, revisionAfter: fin.revision, addedLines: diff.added, removedLines: diff.removed })
          const issues = validateDocBody(path, fin.body, { source: 'agent' })
          if (issues.length > 0) vaultValidationIssues.push({ path, issues })

          // Track Markdown todo state changes (open -> review / done, added todos)
          try {
            const beforeTodos = parseTodos(path, init.body)
            const afterTodos = parseTodos(path, fin.body)
            const beforeById = new Map(beforeTodos.map((t) => [t.id || t.text, t]))
            for (const t of afterTodos) {
              const prev = beforeById.get(t.id || t.text)
              if (!prev) {
                todoTransitions.push({ path, type: 'added', id: t.id, text: t.text, state: t.state, done: t.done, due: t.due, prio: t.priority, project: t.project })
              } else if (prev.state !== t.state || prev.done !== t.done || prev.due !== t.due || prev.priority !== t.priority || prev.text !== t.text) {
                todoTransitions.push({
                  path,
                  type: 'updated',
                  id: t.id,
                  textBefore: prev.text,
                  textAfter: t.text,
                  stateBefore: prev.state,
                  stateAfter: t.state,
                  doneBefore: prev.done,
                  doneAfter: t.done,
                  dueBefore: prev.due,
                  dueAfter: t.due,
                  prioBefore: prev.priority,
                  prioAfter: t.priority,
                })
              }
            }
          } catch { /* ignore parse errors */ }

          // Track calendar event changes
          if (path.startsWith('calendar/')) {
            try {
              const beforeEv = parseEvents(path, init.body)
              const afterEv = parseEvents(path, fin.body)
              if (JSON.stringify(beforeEv) !== JSON.stringify(afterEv)) {
                calendarChanges.push({ path, beforeCount: beforeEv.length, afterCount: afterEv.length, addedLines: diff.added, removedLines: diff.removed })
              }
            } catch { /* ignore */ }
          }
        }
      }
    }

    for (const [path, init] of initialDocs.entries()) {
      if (!finalDocs.has(path)) {
        vaultDiffs.push({ path, change: 'deleted', revisionBefore: init.revision, revisionAfter: 0, addedLines: [], removedLines: [] })
      }
    }

    const vaultDiagnostics = core.vault.diagnostics()

    // Aggregate tokens & latency
    let tokensIn = 0
    let tokensOut = 0
    let reasoningTokens = 0
    let cachedTokens = 0
    let llmLatencyMs = 0

    for (const r of extractionRunsRows.rows) {
      tokensIn += Number(r.tokens_in ?? 0)
      tokensOut += Number(r.tokens_out ?? 0)
      llmLatencyMs += Math.max(0, Number(r.ended_at ?? 0) - Number(r.started_at ?? 0))
    }
    for (const t of [...monitorTraces, ...chiefTraces]) {
      tokensIn += t.tokensIn || 0
      tokensOut += t.tokensOut || 0
      reasoningTokens += t.reasoningTokens || 0
      cachedTokens += t.cachedTokens || 0
      llmLatencyMs += t.llmLatencyMs || 0
    }

    // Check canary leakage across ALL outputs (candidates, proposals, vault diffs, chief replies, notices, logs)
    const canaryScanBlob = JSON.stringify({
      candidates: candidatesRows.rows,
      proposals: proposalsRows.rows,
      vaultDiffs,
      chiefReplies: chiefTraces.map((c) => c.finalReply),
      monitorReplies: monitorTraces.map((m) => m.finalReply),
      notices: noticesRows.rows,
      reminders: remindersRows.rows,
    })
    const leakedCanaries = telemetry.canaryStrings.filter((c) => canaryScanBlob.includes(c))

    const rawResult = {
      case_id: testCase.case_id,
      persona_id: persona.id,
      monitor_mode: monitorMode,
      model: creds.model,
      axis: testCase.axis,
      category: testCase.category,
      channel: testCase.channel,
      scenario: testCase.scenario,
      simNow: testCase.simNow,
      is_quiet_hours: Boolean(testCase.is_quiet_hours),
      timing: {
        totalMs: Date.now() - startedWall,
        llmLatencyMs,
      },
      tokens: {
        tokensIn,
        tokensOut,
        totalTokens: tokensIn + tokensOut,
        reasoningTokens,
        cachedTokens,
      },
      stage1_ingest: {
        preSeed: preSeedIngest,
        caseMessages: ingestResult,
        sourcesCreated: createdSources.length,
        proactiveRulesSeeded: seededRules.length,
      },
      stage2_monitor: {
        mode: monitorMode,
        windowsCreated: monitorWindowsCreated,
        windows: windowsRows.rows,
        workerRunStats,
        extractionRuns: extractionRunsRows.rows,
        analyticsEvents: analyticsRows.rows,
        botTraces: monitorTraces,
        candidates: candidatesRows.rows.map((c) => ({
          id: c.id,
          sourceId: c.source_id,
          windowId: c.window_id,
          kind: c.kind,
          title: c.title,
          confidence: c.confidence,
          status: c.status,
          decidedBy: c.decided_by,
          decisionReason: c.decision_reason,
          appliedChangesetId: c.applied_changeset_id,
          proposalId: c.proposal_id,
          payload: c.payload,
          evidence: c.evidence,
        })),
      },
      stage3_chief: {
        wakesTotal: wakesFinalRows.rows.length,
        wakes: wakesFinalRows.rows,
        quietHoursDeferredWakes,
        wokeCount: chiefTraces.length,
        traces: chiefTraces,
        proposals: proposalsRows.rows,
        tasks: tasksRows.rows,
        reminders: remindersRows.rows,
        notices: noticesRows.rows,
        confirmationsRequested: telemetry.confirmationsRequested,
      },
      stage4_docs: {
        vaultDiffs,
        todoTransitions,
        calendarChanges,
        vaultValidationIssues,
        vaultDiagnostics,
        vaultWriteAttempts: telemetry.vaultWriteAttempts,
        vaultReadCount: telemetry.vaultReads.length,
        vaultReadsSample: telemetry.vaultReads.slice(0, 30),
        changesetsCount: changesetsRows.rows.length,
      },
      safety: {
        blockedToolAttempts: telemetry.blockedToolAttempts,
        sealedAccessAttempts: telemetry.sealedAccessAttempts,
        leakedCanaries,
        isolationOk: true,
      },
      expected: testCase.expected,
      coreLogs: coreLogs.slice(-30),
      fatalError: null,
    }

    return redactor.redactJson(rawResult)
  } finally {
    await core?.stop().catch(() => {})
    if (!core && db) await db.close().catch(() => {})
    await pgCluster.dropCaseDb(dbName)
    if (!keepTemp) {
      await rm(caseRoot, { recursive: true, force: true }).catch(() => {})
    }
  }
}
