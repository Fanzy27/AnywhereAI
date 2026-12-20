/**
 * MigrationService: Hub data inspection, portable export, conflict preview, safe pre-migration backup,
 * structured data merge, Vault document merge (keep_both / merge3 / prefer_server / prefer_local),
 * and Chief (Super Agent) read-only history archival + memory handoff. Own work.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BOT_GUIDE_PATH, BOT_ORG_PATH, CHIEF_MEMORY_PATH } from '@anywhereai/protocol'
import { MEMORY_PATH, isHtmlDocPath, merge3 } from '@anywhereai/docs'
import { ProtocolError } from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import type { Log } from '../util/logger.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import type { ChiefService } from '../chief/service.ts'
import { newId, sha256hex } from '../util/ids.ts'
import { scrubText } from '../util/scrub.ts'
import { commit, type DocDeps } from '../docs/commit.ts'
import { createFolder, listFolders } from '../docs/folders.ts'
import { timelineSink } from '../docs/timeline.ts'
import type { AgentAccess } from '../docs/types.ts'
import { SecretVault } from '../kernel/secrets.ts'
import type {
  ChiefMigrationPolicy,
  DocConflictPolicy,
  ExportAssetMeta,
  ExportChiefSession,
  ExportDoc,
  ExportMcpServer,
  ExportProject,
  ExportReminder,
  ExportRule,
  ExportSessionEvent,
  ExportSource,
  ExportTask,
  ExportWatcher,
  HubDataSummary,
  MigrationApplyOptions,
  MigrationBundle,
  MigrationDocConflictPreview,
  MigrationPreview,
  MigrationReport,
} from './types.ts'

const BOT_RUNTIME_DOC_RE = /^bots\/[^/]+\/(memory|profile)$/
const BOT_MEMORY_DOC_RE = /^bots\/[^/]+\/memory$/
const JOURNAL_DOC_RE = /^(?:journal\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}|daily\/\d{4}-\d{2}-\d{2})$/
const SYSTEM_LOCKED_GUIDE_PATHS = new Set<string>(['system/AGENTS.md', 'AGENTS.md', BOT_GUIDE_PATH])
const BUILTIN_WORKER_NAMES = new Set<string>(['monitor', 'reporter', '信息源bot', '简报bot', '监控员', '报告员'])
const MAX_INLINE_ASSET_BYTES = 1_500_000
const MAX_INLINE_ASSETS_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_BACKUPS_RETAINED = 5

/** Same bootstrap-doc criteria as `web/src/lib/setupDocs.ts` so untouched system seeds are not mistaken for user data. */
export function isSystemBootstrapDocRow(doc: { path: string; session?: string | null }): boolean {
  if (doc.session !== 'system') return false
  return (
    doc.path === MEMORY_PATH
    || doc.path === BOT_GUIDE_PATH
    || doc.path === BOT_ORG_PATH
    || doc.path === CHIEF_MEMORY_PATH
    || BOT_RUNTIME_DOC_RE.test(doc.path)
  )
}

export function isMemoryDocPath(docPath: string): boolean {
  return (
    docPath === MEMORY_PATH
    || docPath === CHIEF_MEMORY_PATH
    || BOT_MEMORY_DOC_RE.test(docPath)
    || JOURNAL_DOC_RE.test(docPath)
  )
}

export function isSystemDocPath(docPath: string): boolean {
  const lower = docPath.toLowerCase()
  return lower.startsWith('system/') || lower === 'agents.md' || lower.endsWith('/agents.md')
}

function isoDateOf(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function stripFrontmatterAndH1(markdown: string): string {
  let body = markdown.replace(/\r\n/g, '\n').trim()
  if (body.startsWith('---\n')) {
    const end = body.indexOf('\n---\n', 4)
    if (end >= 0) body = body.slice(end + 5).trim()
    else if (body.endsWith('\n---')) body = ''
  }
  const lines = body.split('\n')
  if (lines[0]?.startsWith('# ')) {
    lines.shift()
    while (lines.length > 0 && lines[0]?.trim() === '') lines.shift()
  }
  return lines.join('\n').trim()
}

/**
 * Idempotently merge local memory / daily journal Markdown into an existing remote document body
 * without losing either side's notes or breaking YAML frontmatter.
 */
export function mergeMemoryMarkdown(
  remoteBody: string,
  localBody: string,
  dateStr: string,
  sourceLabel = '本机版',
): { body: string; changed: boolean } {
  if (remoteBody.trim() === localBody.trim()) return { body: remoteBody, changed: false }
  const localContent = stripFrontmatterAndH1(localBody)
  if (!localContent) return { body: remoteBody, changed: false }
  const markerHash = sha256hex(localContent).slice(0, 12)
  const marker = `<!-- aa-migration-merge:${markerHash} -->`
  if (remoteBody.includes(marker)) return { body: remoteBody, changed: false }

  // Skip lines that already exist verbatim in remoteBody to avoid noisy duplication while keeping structure.
  const remoteLineSet = new Set(
    remoteBody
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length >= 6),
  )
  const incomingLines = localContent.split('\n')
  const keptLines: string[] = []
  let meaningfulCount = 0
  for (const line of incomingLines) {
    const trimmed = line.trim()
    if (!trimmed) {
      if (keptLines.length > 0 && keptLines[keptLines.length - 1] !== '') keptLines.push('')
      continue
    }
    if (trimmed.startsWith('#')) {
      // Demote H1/H2 under the migration section so heading hierarchy remains clean.
      const demoted = trimmed.startsWith('## ') ? '### ' + trimmed.slice(3)
        : trimmed.startsWith('# ') ? '### ' + trimmed.slice(2)
          : line
      keptLines.push(demoted)
      continue
    }
    if (trimmed.length >= 6 && remoteLineSet.has(trimmed)) continue
    keptLines.push(line)
    meaningfulCount++
  }
  if (meaningfulCount === 0) return { body: remoteBody, changed: false }
  while (keptLines.length > 0 && keptLines[keptLines.length - 1] === '') keptLines.pop()

  const base = remoteBody.replace(/\s+$/, '')
  const merged = `${base}\n\n## 来自${sourceLabel}的合并记录（${dateStr}）\n${marker}\n\n${keptLines.join('\n')}\n`
  return { body: merged, changed: true }
}

/**
 * Try non-destructive three-way merge using `@anywhereai/docs` `merge3`.
 * Without a common ancestor, `merge3('', remote, local)` succeeds cleanly only when one side is empty
 * or lines align; for genuine overlaps we return `null` so callers cleanly fall back to `keep_both`
 * without ever emitting raw `<<<<<<<` markers into validated Markdown.
 */
export function trySmartDocMerge(
  path: string,
  remoteBody: string,
  localBody: string,
  dateStr: string,
  sourceLabel?: string,
): { body: string; merged: boolean } | null {
  if (remoteBody === localBody) return { body: remoteBody, merged: false }
  if (isMemoryDocPath(path)) {
    const res = mergeMemoryMarkdown(remoteBody, localBody, dateStr, sourceLabel)
    return { body: res.body, merged: res.changed }
  }
  if (isHtmlDocPath(path) || isSystemDocPath(path)) return null
  // Find longest common prefix (e.g., identical YAML frontmatter + heading) to act as safe synthetic base.
  const rLines = remoteBody.replace(/\r\n/g, '\n').split('\n')
  const lLines = localBody.replace(/\r\n/g, '\n').split('\n')
  let prefix = 0
  const minLen = Math.min(rLines.length, lLines.length)
  while (prefix < minLen && rLines[prefix] === lLines[prefix]) prefix++
  if (prefix === 0) return null
  const base = rLines.slice(0, prefix).join('\n') + '\n'
  const out = merge3(base, remoteBody, localBody)
  if (out === null) return null
  return { body: out, merged: out !== remoteBody }
}

/** Allocate a valid, collision-free `DocPath` for a local conflict copy (reusing an identical existing copy idempotently). */
export function allocateConflictCopyPath(
  originalPath: string,
  localBody: string,
  dateStr: string,
  existingDocs: ReadonlyMap<string, { body: string }>,
  reserved: ReadonlySet<string>,
): string {
  const htmlMatch = /^(.+)(\.html?)$/i.exec(originalPath)
  const stem = htmlMatch ? htmlMatch[1]! : originalPath
  const ext = htmlMatch ? htmlMatch[2]! : ''
  const isAgents = originalPath === 'AGENTS.md' || originalPath.endsWith('/AGENTS.md')
  const makeCandidate = (n: number): string => {
    const suffix = n === 1 ? `local-${dateStr}` : `local-${dateStr}-${n}`
    if (isAgents) {
      const dir = originalPath.includes('/') ? originalPath.slice(0, originalPath.lastIndexOf('/')) : 'archive'
      return `${dir}/agents-${suffix}`
    }
    const base = `${stem}-${suffix}${ext}`
    if (base.length <= 500) return base
    const hash = sha256hex(originalPath).slice(0, 8)
    return `archive/conflict-${hash}-${suffix}${ext}`
  }
  for (let i = 1; i <= 50; i++) {
    const cand = makeCandidate(i)
    const existing = existingDocs.get(cand)
    if (existing) {
      if (existing.body === localBody) return cand
      continue
    }
    if (!reserved.has(cand)) return cand
  }
  return `archive/conflict-${sha256hex(originalPath + ':' + localBody).slice(0, 12)}-${dateStr}${ext}`
}

function extractTurnDigestFromEvents(events: readonly ExportSessionEvent[]): ExportChiefSession['turnDigest'] {
  const turns: ExportChiefSession['turnDigest'] = []
  let curTurn = 0
  let curAt = 0
  let curUser = ''
  let curAssistantParts: string[] = []
  const flush = () => {
    const u = curUser.trim()
    const a = curAssistantParts.join('').trim()
    if (!u && !a) return
    curTurn++
    turns.push({
      turn: curTurn,
      at: curAt || Date.now(),
      user: scrubText(u).text.slice(0, 2_000),
      assistant: scrubText(a).text.slice(0, 3_000),
    })
    curUser = ''
    curAssistantParts = []
  }
  for (const ev of events) {
    if (ev.agentPath.length > 0) continue
    const p = ev.payload
    if (ev.kind === 'user_message') {
      if (curUser || curAssistantParts.length > 0) flush()
      const text = typeof p['input'] === 'string' ? p['input'] : (typeof p['text'] === 'string' ? p['text'] : '')
      const origin = p['origin'] as { kind?: string } | undefined
      if (origin?.kind === 'system' || origin?.kind === 'wake') {
        curUser = `[系统/唤醒] ${text.slice(0, 400)}`
      } else {
        curUser = text
      }
      curAt = ev.receivedAt
    } else if (ev.kind === 'text_delta' || ev.kind === 'assistant_message') {
      const text = typeof p['text'] === 'string' ? p['text'] : (typeof p['delta'] === 'string' ? p['delta'] : '')
      if (text) curAssistantParts.push(text)
    } else if (ev.kind === 'turn_ended') {
      flush()
    }
  }
  flush()
  return turns.slice(-60)
}

export interface MigrationServiceDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  chief?: ChiefService | undefined
  tokenize?: Tokenizer | undefined
  now?: (() => number) | undefined
}

export class MigrationService {
  private readonly db: Db
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly chief: ChiefService | undefined
  private readonly tokenize: Tokenizer | undefined
  private readonly now: () => number

  constructor(deps: MigrationServiceDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.cfg = deps.cfg
    this.log = deps.log
    this.chief = deps.chief
    this.tokenize = deps.tokenize
    this.now = deps.now ?? Date.now
  }

  private secretVault(): SecretVault {
    return this.hub.sources?.service.vault ?? SecretVault.fromDataDir(this.cfg.AA_DATA_DIR, this.cfg.AA_SOURCE_SECRET_KEY)
  }

  private docDeps(allowMigrationApproval: boolean): DocDeps {
    return {
      db: this.db,
      log: this.log,
      emit: timelineSink(this.hub.store),
      ...(this.tokenize ? { tokenize: this.tokenize } : {}),
      now: this.now,
      ...(allowMigrationApproval
        ? { approvals: { take: () => true } }
        : {}),
    }
  }

  /** Compute a stable, non-secret identifier for this Hub database instance. */
  async getHubId(): Promise<string> {
    const [dev, doc] = await Promise.all([
      this.db.query<{ id: string; created_at: number }>('SELECT id, created_at FROM devices ORDER BY created_at ASC, id ASC LIMIT 1'),
      this.db.query<{ path: string; created_at: number }>('SELECT path, created_at FROM documents ORDER BY created_at ASC, path ASC LIMIT 1'),
    ])
    const seed = [
      dev.rows[0]?.id ?? '',
      String(dev.rows[0]?.created_at ?? ''),
      doc.rows[0]?.path ?? '',
      String(doc.rows[0]?.created_at ?? ''),
      this.cfg.AA_DATA_DIR,
    ].join('|')
    return 'hub_' + createHash('sha256').update(seed).digest('hex').slice(0, 16)
  }

  /** Read-only summary of all user data on this Hub (used for pre-flight Local ↔ Server conflict detection). */
  async getDataSummary(): Promise<HubDataSummary> {
    const now = this.now()
    const [
      hubId,
      docRows,
      folderCount,
      assetCount,
      sessionRows,
      projectCount,
      taskCount,
      sourceCount,
      ruleCount,
      watcherCount,
      reminderCount,
      mcpCount,
      botRuleCount,
      calCount,
      chiefModelRow,
    ] = await Promise.all([
      this.getHubId(),
      this.db.query<{ path: string; session: string; updated_at: number; body_len: number }>(
        'SELECT path, session, updated_at, char_length(body)::int AS body_len FROM documents ORDER BY updated_at DESC, path ASC',
      ),
      this.safeCount('SELECT count(*)::int AS n FROM document_folders'),
      this.safeCount('SELECT count(*)::int AS n FROM document_assets'),
      this.db.query<{
        id: string; agent_id: string; state: string; title: string; turn_count: number; last_at: number; worker: boolean
      }>(
        `SELECT id, agent_id, state, title, turn_count, last_at, COALESCE(worker, false) AS worker
           FROM sessions
          WHERE kind = 'normal'
          ORDER BY last_at DESC`,
      ),
      this.safeCount("SELECT count(*)::int AS n FROM projects WHERE status <> 'archived'"),
      this.safeCount("SELECT count(*)::int AS n FROM tasks WHERE state NOT IN ('cancelled')"),
      this.safeCount('SELECT count(*)::int AS n FROM information_sources'),
      this.safeCount('SELECT count(*)::int AS n FROM proactive_rules'),
      this.safeCount('SELECT count(*)::int AS n FROM watchers'),
      this.safeCount("SELECT count(*)::int AS n FROM reminders WHERE status = 'pending'"),
      this.safeCount('SELECT count(*)::int AS n FROM mcp_servers'),
      this.safeCount("SELECT count(*)::int AS n FROM builtin_bot_rules WHERE trim(prompt) <> ''"),
      this.safeCount('SELECT count(*)::int AS n FROM calendar_sync_accounts'),
      this.db.query<{ protocol: string; primary_model: string; base_url: string; updated_at: number }>(
        'SELECT protocol, primary_model, base_url, updated_at FROM chief_model_config WHERE id = 1',
      ).catch(() => ({ rows: [] as Array<{ protocol: string; primary_model: string; base_url: string; updated_at: number }> })),
    ])

    let userDocs = 0
    let memoryDocs = 0
    let docsLastAt: number | null = null
    const samplePaths: string[] = []
    let chiefMemoryChars = 0

    for (const d of docRows.rows) {
      if (d.path === CHIEF_MEMORY_PATH && d.session !== 'system') {
        chiefMemoryChars = d.body_len
      }
      if (isSystemBootstrapDocRow(d)) continue
      userDocs++
      if (isMemoryDocPath(d.path)) memoryDocs++
      if (docsLastAt === null || d.updated_at > docsLastAt) docsLastAt = d.updated_at
      if (samplePaths.length < 8 && !isSystemDocPath(d.path)) samplePaths.push(d.path)
    }

    let chiefSessions = 0
    let chiefTurns = 0
    let chiefLastAt: number | null = null
    let botSessions = 0
    let cliSessions = 0
    let archivedSessions = 0
    let sessionsLastAt: number | null = null
    const chiefSessionIds: string[] = []
    const subordinateBotNames = new Set<string>()

    for (const s of sessionRows.rows) {
      if (s.worker) continue
      if (s.state === 'archived') archivedSessions++
      if (sessionsLastAt === null || s.last_at > sessionsLastAt) sessionsLastAt = s.last_at
      const aid = s.agent_id.toLowerCase()
      if (aid === 'dsh' || aid === 'chief') {
        chiefSessions++
        chiefTurns += Math.max(0, Number(s.turn_count) || 0)
        if (chiefLastAt === null || s.last_at > chiefLastAt) chiefLastAt = s.last_at
        if (s.state !== 'archived') chiefSessionIds.push(s.id)
      } else if (aid.startsWith('bot_') || aid.startsWith('server-bot') || aid.startsWith('dsh-bot')) {
        if (!BUILTIN_WORKER_NAMES.has(s.title.trim().toLowerCase())) {
          botSessions++
          if (s.title.trim()) subordinateBotNames.add(s.title.trim())
        }
      } else {
        cliSessions++
      }
    }

    let chiefMessageCount = 0
    if (chiefSessionIds.length > 0) {
      const msgRes = await this.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM session_events
          WHERE session_id = ANY($1::text[])
            AND kind IN ('user_message', 'assistant_message')`,
        [chiefSessionIds],
      ).catch(() => ({ rows: [{ n: 0 }] }))
      chiefMessageCount = msgRes.rows[0]?.n ?? 0
    }

    const cm = chiefModelRow.rows[0]
    const modelConfigured = Boolean(cm && cm.base_url.trim() !== '' && cm.primary_model.trim() !== '')

    const hasUserData =
      userDocs > 0
      || assetCount > 0
      || chiefTurns > 0
      || chiefMessageCount > 0
      || botSessions > 0
      || cliSessions > 0
      || projectCount > 0
      || taskCount > 0
      || sourceCount > 0
      || ruleCount > 0
      || watcherCount > 0
      || reminderCount > 0
      || mcpCount > 0
      || botRuleCount > 0
      || calCount > 0

    const recentActivityAt = [docsLastAt, sessionsLastAt, chiefLastAt]
      .filter((v): v is number => typeof v === 'number' && v > 0)
      .reduce<number | null>((acc, v) => (acc === null || v > acc ? v : acc), null)

    return {
      version: 1,
      hubId,
      generatedAt: now,
      hasUserData,
      docs: {
        total: docRows.rows.length,
        userDocs,
        memoryDocs,
        folders: folderCount,
        assets: assetCount,
        lastUpdatedAt: docsLastAt,
        samplePaths,
      },
      chief: {
        hasSession: chiefTurns > 0 || chiefMessageCount > 0,
        sessionCount: chiefSessions,
        turnCount: chiefTurns,
        messageCount: chiefMessageCount,
        lastAt: chiefLastAt,
        memoryChars: chiefMemoryChars,
        modelConfigured,
        modelName: modelConfigured && cm ? cm.primary_model : null,
        protocol: modelConfigured && cm ? cm.protocol : null,
        subordinateBotsCount: subordinateBotNames.size,
        subordinateBotNames: [...subordinateBotNames].slice(0, 20),
      },
      sessions: {
        total: chiefSessions + botSessions + cliSessions,
        chiefSessions,
        botSessions,
        cliSessions,
        archivedSessions,
        lastAt: sessionsLastAt,
      },
      structured: {
        projects: projectCount,
        tasks: taskCount,
        sources: sourceCount,
        rules: ruleCount,
        watchers: watcherCount,
        reminders: reminderCount,
        mcpServers: mcpCount,
        builtinBotRules: botRuleCount,
        calendarAccounts: calCount,
      },
      recentActivityAt,
    }
  }

  /** Export a portable, versioned `MigrationBundle` from this Hub. */
  async exportBundle(opts: {
    includeSecrets?: boolean | undefined
    includeInlineAssets?: boolean | undefined
    sourceLabel?: string | undefined
  } = {}): Promise<MigrationBundle> {
    const now = this.now()
    const hubId = await this.getHubId()
    const vault = this.secretVault()
    const includeSecrets = opts.includeSecrets === true
    const includeInlineAssets = opts.includeInlineAssets !== false

    // 1. Documents & folders
    const docRows = (await this.db.query<{
      path: string; body: string; lang: 'zh' | 'en'; session: string; revision: number; updated_at: number; agent_access?: 'open' | 'read' | 'none'
    }>('SELECT path, body, lang, session, revision, updated_at, COALESCE(agent_access, \'open\') AS agent_access FROM documents ORDER BY path ASC')).rows
    const docs: ExportDoc[] = docRows.map((r) => ({
      path: r.path,
      body: r.body,
      lang: r.lang,
      session: r.session,
      revision: Number(r.revision) || 1,
      updatedAt: Number(r.updated_at) || 0,
      ...(r.agent_access ? { agentAccess: r.agent_access } : {}),
    }))
    const folders = await listFolders(this.db)

    // 2. Document binary assets (inline base64 for small assets within budget; larger assets are uploaded via REST)
    const assets: ExportAssetMeta[] = []
    if (this.hub.docAssets) {
      const assetRows = await this.hub.docAssets.listAllRows().catch(() => [])
      let inlineBytes = 0
      for (const a of assetRows) {
        let dataBase64: string | undefined
        if (
          includeInlineAssets
          && a.size_bytes <= MAX_INLINE_ASSET_BYTES
          && inlineBytes + a.size_bytes <= MAX_INLINE_ASSETS_TOTAL_BYTES
          && this.hub.docAssets.blobExists(a.sha256)
        ) {
          try {
            const buf = await readFile(this.hub.docAssets.blobPath(a.sha256))
            dataBase64 = buf.toString('base64')
            inlineBytes += buf.length
          } catch { /* unreadable blob */ }
        }
        assets.push({
          path: a.path,
          sha256: a.sha256,
          mediaType: a.media_type,
          sizeBytes: a.size_bytes,
          updatedAt: Number(a.updated_at) || 0,
          ...(dataBase64 !== undefined ? { dataBase64 } : {}),
        })
      }
    }

    // 3. Chief & subordinate Bot sessions (with timeline events + turn digest)
    const chiefSessRows = (await this.db.query<{
      id: string; agent_id: string; title: string; state: string; turn_count: number; created_at: number; last_at: number; worker: boolean
    }>(
      `SELECT id, agent_id, title, state, turn_count, created_at, last_at, COALESCE(worker, false) AS worker
         FROM sessions
        WHERE kind = 'normal'
          AND COALESCE(worker, false) = false
          AND (lower(agent_id) IN ('dsh', 'chief') OR agent_id LIKE 'bot_%' OR agent_id LIKE 'server-bot%' OR agent_id LIKE 'dsh-bot%')
        ORDER BY last_at DESC
        LIMIT 50`,
    )).rows

    const chiefSessions: ExportChiefSession[] = []
    for (const s of chiefSessRows) {
      const aid = s.agent_id.toLowerCase()
      const isChief = aid === 'dsh' || aid === 'chief'
      if (!isChief && BUILTIN_WORKER_NAMES.has(s.title.trim().toLowerCase())) continue
      const evRows = (await this.db.query<{
        seq: number; agent_path: string[]; kind: string; payload: Record<string, unknown>; received_at: number
      }>(
        `SELECT seq, agent_path, kind, payload, received_at
           FROM session_events
          WHERE session_id = $1
          ORDER BY seq ASC
          LIMIT 4000`,
        [s.id],
      )).rows
      const events: ExportSessionEvent[] = evRows.map((e) => ({
        seq: Number(e.seq),
        agentPath: Array.isArray(e.agent_path) ? e.agent_path : [],
        kind: e.kind,
        payload: e.payload && typeof e.payload === 'object' ? e.payload : {},
        receivedAt: Number(e.received_at) || 0,
      }))
      const turnDigest = extractTurnDigestFromEvents(events)
      if (events.length === 0 && (Number(s.turn_count) || 0) === 0) continue
      chiefSessions.push({
        id: s.id,
        agentId: s.agent_id,
        title: s.title,
        role: isChief ? 'chief' : 'bot',
        state: s.state,
        turnCount: Math.max(Number(s.turn_count) || 0, turnDigest.length),
        createdAt: Number(s.created_at) || 0,
        lastAt: Number(s.last_at) || 0,
        events,
        turnDigest,
      })
    }

    // 4. Projects
    const projRows = (await this.db.query<{
      slug: string; name: string; description: string; status: 'active' | 'paused' | 'archived'; root_path: string; doc_path: string | null
      default_agent_id: string | null; default_permission: 'read' | 'write' | 'full'; default_mode_id: string | null
      default_model: string | null; default_effort: string | null; routing_hint: string
      autonomy_mode: 'ask_all' | 'auto_low_risk' | 'auto_all'; status_summary: string; created_at: number; updated_at: number
    }>('SELECT slug, name, description, status, root_path, doc_path, default_agent_id, default_permission, default_mode_id, default_model, default_effort, routing_hint, autonomy_mode, status_summary, created_at, updated_at FROM projects ORDER BY created_at ASC')).rows
    const projects: ExportProject[] = projRows.map((p) => ({
      slug: p.slug,
      name: p.name,
      description: p.description ?? '',
      status: p.status,
      rootPath: p.root_path,
      docPath: p.doc_path,
      defaultAgentId: p.default_agent_id,
      defaultPermission: p.default_permission,
      defaultModeId: p.default_mode_id,
      defaultModel: p.default_model,
      defaultEffort: p.default_effort,
      routingHint: p.routing_hint ?? '',
      autonomyMode: p.autonomy_mode,
      statusSummary: p.status_summary ?? '',
      createdAt: Number(p.created_at) || 0,
      updatedAt: Number(p.updated_at) || 0,
    }))

    // 5. Tasks
    const taskRows = (await this.db.query<{
      title: string; goal: string; state: ExportTask['state']; agent_id: string | null; done_when: string[]; result: string | null
      origin: 'chief' | 'user' | 'bot'; created_by: string; started_at: number; updated_at: number
    }>('SELECT title, goal, state, agent_id, done_when, result, origin, created_by, started_at, updated_at FROM tasks ORDER BY started_at ASC LIMIT 2000')).rows
    const tasks: ExportTask[] = taskRows.map((t) => ({
      title: t.title,
      goal: t.goal ?? '',
      state: t.state,
      agentId: t.agent_id,
      doneWhen: Array.isArray(t.done_when) ? t.done_when : [],
      result: t.result,
      origin: t.origin === 'chief' || t.origin === 'bot' ? t.origin : 'user',
      createdBy: t.created_by ?? 'user',
      startedAt: Number(t.started_at) || 0,
      updatedAt: Number(t.updated_at) || 0,
    }))

    // 6. Information sources + extraction policies
    const srcRows = (await this.db.query<{
      id: string; kind: string; name: string; paused: boolean; retention_days: number; stale_after_minutes: number
      cloud_analysis: boolean; connection_mode: ExportSource['connectionMode']; placement: ExportSource['placement']
      provider: string; connector_config: Record<string, unknown> | null; connector_secret_enc: string | null; created_at: number
    }>('SELECT id, kind, name, paused, retention_days, stale_after_minutes, cloud_analysis, connection_mode, placement, provider, connector_config, connector_secret_enc, created_at FROM information_sources ORDER BY created_at ASC')).rows
    const policyRows = (await this.db.query<{
      source_id: string; default_level: 'off' | 'approve' | 'auto_append' | 'auto_all'; rules: unknown[]; daily_cap: number
    }>('SELECT source_id, default_level, rules, daily_cap FROM extraction_policies').catch(() => ({ rows: [] }))).rows
    const policyBySource = new Map(policyRows.map((p) => [p.source_id, p]))
    const sources: ExportSource[] = srcRows.map((s) => {
      let connectorSecret: Record<string, unknown> | undefined
      if (includeSecrets && s.connector_secret_enc) {
        try {
          const dec = vault.decryptJson(s.connector_secret_enc)
          if (Object.keys(dec).length > 0) connectorSecret = dec
        } catch { /* ignore unreadable secret */ }
      }
      const pol = policyBySource.get(s.id)
      return {
        kind: s.kind,
        name: s.name,
        paused: Boolean(s.paused),
        retentionDays: Number(s.retention_days) || 30,
        staleAfterMinutes: Number(s.stale_after_minutes) || 60,
        cloudAnalysis: Boolean(s.cloud_analysis),
        connectionMode: s.connection_mode ?? 'file',
        placement: s.placement ?? 'manual',
        provider: s.provider ?? 'file_import',
        connectorConfig: s.connector_config && typeof s.connector_config === 'object' ? s.connector_config : {},
        ...(connectorSecret ? { connectorSecret } : {}),
        ...(pol ? {
          extractionPolicy: {
            defaultLevel: pol.default_level,
            rules: Array.isArray(pol.rules) ? pol.rules : [],
            dailyCap: Number(pol.daily_cap) || 20,
          },
        } : {}),
        createdAt: Number(s.created_at) || 0,
      }
    })

    // 7. Proactive rules
    const ruleRows = (await this.db.query<{
      name: string; enabled: boolean; trigger_kind: ExportRule['triggerKind']; condition: Record<string, unknown>
      action: Record<string, unknown>; quiet: boolean; priority: number
    }>('SELECT name, enabled, trigger_kind, condition, action, quiet, priority FROM proactive_rules ORDER BY created_at ASC')).rows
    const rules: ExportRule[] = ruleRows.map((r) => ({
      name: r.name,
      enabled: Boolean(r.enabled),
      triggerKind: r.trigger_kind,
      condition: r.condition && typeof r.condition === 'object' ? r.condition : {},
      action: r.action && typeof r.action === 'object' ? r.action : { kind: 'wake' },
      quiet: Boolean(r.quiet),
      priority: Number(r.priority) || 60,
    }))

    // 8. Watchers
    const watcherRows = (await this.db.query<{
      name: string; enabled: boolean; every_minutes: number; cooldown_minutes: number; max_wakes_per_day: number
      priority: number; quiet_bypass: boolean; evaluator_kind: ExportWatcher['evaluatorKind']; config: Record<string, unknown>; created_by: string
    }>('SELECT name, enabled, every_minutes, cooldown_minutes, max_wakes_per_day, priority, quiet_bypass, evaluator_kind, config, created_by FROM watchers ORDER BY created_at ASC')).rows
    const watchers: ExportWatcher[] = watcherRows.map((w) => ({
      name: w.name,
      enabled: Boolean(w.enabled),
      everyMinutes: Number(w.every_minutes) || 30,
      cooldownMinutes: Number(w.cooldown_minutes) || 60,
      maxWakesPerDay: Number(w.max_wakes_per_day) || 5,
      priority: Number(w.priority) || 82,
      quietBypass: Boolean(w.quiet_bypass),
      evaluatorKind: w.evaluator_kind,
      config: w.config && typeof w.config === 'object' ? w.config : {},
      createdBy: w.created_by ?? 'user',
    }))

    // 9. Pending reminders
    const remRows = (await this.db.query<{
      title: string; body: string; due_at: number; status: ExportReminder['status']
    }>("SELECT title, body, due_at, status FROM reminders WHERE status = 'pending' ORDER BY due_at ASC LIMIT 1000")).rows
    const reminders: ExportReminder[] = remRows.map((r) => ({
      title: r.title,
      body: r.body ?? '',
      dueAt: Number(r.due_at) || 0,
      status: r.status,
    }))

    // 10. MCP servers + credentials + bindings
    const mcpRows = (await this.db.query<{
      id: string; slug: string; name: string; enabled: boolean; transport: ExportMcpServer['transport']; url: string | null
      command: string | null; args_json: string[] | null; cwd: string | null; auth_type: ExportMcpServer['authType']
      auth_config_json: Record<string, unknown> | null; instructions: string | null; tool_call_timeout_ms: number | null
    }>('SELECT id, slug, name, enabled, transport, url, command, args_json, cwd, auth_type, auth_config_json, instructions, tool_call_timeout_ms FROM mcp_servers ORDER BY created_at ASC')).rows
    const mcpCredRows = (await this.db.query<{ server_id: string; secrets_enc: string | null }>(
      'SELECT server_id, secrets_enc FROM mcp_server_credentials',
    ).catch(() => ({ rows: [] }))).rows
    const mcpBindRows = (await this.db.query<{ server_id: string; agent_id: string; enabled: boolean; allowed_tools_json: string[] | null }>(
      'SELECT server_id, agent_id, enabled, allowed_tools_json FROM mcp_agent_bindings',
    ).catch(() => ({ rows: [] }))).rows
    const credByServer = new Map(mcpCredRows.map((c) => [c.server_id, c.secrets_enc]))
    const bindsByServer = new Map<string, ExportMcpServer['bindings']>()
    for (const b of mcpBindRows) {
      const list = bindsByServer.get(b.server_id) ?? []
      list.push({ agentId: b.agent_id, enabled: Boolean(b.enabled), allowedTools: b.allowed_tools_json })
      bindsByServer.set(b.server_id, list)
    }
    const mcpServers: ExportMcpServer[] = mcpRows.map((m) => {
      let secrets: Record<string, unknown> | undefined
      const enc = credByServer.get(m.id)
      if (includeSecrets && enc) {
        try {
          const dec = vault.decryptJson(enc)
          if (Object.keys(dec).length > 0) secrets = dec
        } catch { /* ignore */ }
      }
      return {
        slug: m.slug,
        name: m.name,
        enabled: Boolean(m.enabled),
        transport: m.transport,
        url: m.url,
        command: m.command,
        args: Array.isArray(m.args_json) ? m.args_json : [],
        cwd: m.cwd,
        authType: m.auth_type,
        authConfig: m.auth_config_json && typeof m.auth_config_json === 'object' ? m.auth_config_json : {},
        instructions: m.instructions,
        toolCallTimeoutMs: m.tool_call_timeout_ms,
        ...(secrets ? { secrets } : {}),
        bindings: bindsByServer.get(m.id) ?? [],
      }
    })

    // 11. Builtin bot rules, proactivity, daily digest, model metadata
    const botRulesRows = (await this.db.query<{ bot_key: string; enabled: boolean; prompt: string }>(
      'SELECT bot_key, enabled, prompt FROM builtin_bot_rules',
    ).catch(() => ({ rows: [] }))).rows
    const builtinBotRules: MigrationBundle['builtinBotRules'] = {}
    for (const r of botRulesRows) {
      if (r.prompt.trim() !== '') builtinBotRules[r.bot_key] = { enabled: Boolean(r.enabled), prompt: r.prompt }
    }
    const proactivity = this.hub.proactivity ? (await this.hub.proactivity.get().catch(() => null)) as Record<string, unknown> | null : null
    const dailyRow = (await this.db.query<{ enabled: boolean; local_time: string; timezone: string }>(
      "SELECT enabled, local_time, timezone FROM daily_digest_settings WHERE id = 'default'",
    ).catch(() => ({ rows: [] }))).rows[0]
    const dailyDigest = dailyRow ? { enabled: Boolean(dailyRow.enabled), localTime: dailyRow.local_time, timezone: dailyRow.timezone } : null
    const cmRow = (await this.db.query<{ protocol: string; primary_model: string; base_url: string; models: string[] }>(
      'SELECT protocol, primary_model, base_url, models FROM chief_model_config WHERE id = 1',
    ).catch(() => ({ rows: [] }))).rows[0]
    const modelConfigured = Boolean(cmRow && cmRow.base_url.trim() !== '' && cmRow.primary_model.trim() !== '')

    return {
      version: 1,
      sourceHubId: hubId,
      exportedAt: now,
      ...(opts.sourceLabel ? { sourceLabel: opts.sourceLabel } : {}),
      docs,
      folders,
      assets,
      chiefSessions,
      projects,
      tasks,
      sources,
      rules,
      watchers,
      reminders,
      mcpServers,
      builtinBotRules,
      proactivity,
      dailyDigest,
      modelMeta: {
        configured: modelConfigured,
        ...(modelConfigured && cmRow ? {
          protocol: cmRow.protocol,
          primaryModel: cmRow.primary_model,
          models: Array.isArray(cmRow.models) ? cmRow.models : [cmRow.primary_model],
        } : {}),
      },
    }
  }

  /** Read-only diff between an incoming local bundle and this target Hub before applying anything. */
  async previewMerge(bundle: MigrationBundle): Promise<MigrationPreview> {
    const dateStr = isoDateOf(this.now())
    const [
      remoteDocs,
      remoteAssets,
      remoteProjects,
      remoteTasks,
      remoteSources,
      remoteRules,
      remoteWatchers,
      remoteReminders,
      remoteMcp,
      remoteSummary,
    ] = await Promise.all([
      this.db.query<{ path: string; body: string; session: string; updated_at: number }>(
        'SELECT path, body, session, updated_at FROM documents',
      ),
      this.hub.docAssets ? this.hub.docAssets.listAllRows().catch(() => []) : Promise.resolve([]),
      this.db.query<{ slug: string }>('SELECT lower(slug) AS slug FROM projects'),
      this.db.query<{ title: string }>('SELECT lower(title) AS title FROM tasks'),
      this.db.query<{ kind: string; name: string; provider: string }>('SELECT kind, lower(name) AS name, provider FROM information_sources'),
      this.db.query<{ name: string; trigger_kind: string }>('SELECT lower(name) AS name, trigger_kind FROM proactive_rules'),
      this.db.query<{ name: string; evaluator_kind: string }>('SELECT lower(name) AS name, evaluator_kind FROM watchers'),
      this.db.query<{ title: string; due_at: number }>("SELECT lower(title) AS title, due_at FROM reminders WHERE status = 'pending'"),
      this.db.query<{ slug: string }>('SELECT lower(slug) AS slug FROM mcp_servers'),
      this.getDataSummary(),
    ])

    const remoteDocMap = new Map(remoteDocs.rows.map((d) => [d.path, d]))
    const incomingDocMap = new Map(bundle.docs.map((d) => [d.path, d]))
    const localOnly: string[] = []
    const remoteOnly: string[] = []
    const identical: string[] = []
    const conflicts: MigrationDocConflictPreview[] = []

    for (const ld of bundle.docs) {
      if (isSystemBootstrapDocRow(ld)) continue
      const rd = remoteDocMap.get(ld.path)
      if (!rd || isSystemBootstrapDocRow(rd)) {
        localOnly.push(ld.path)
      } else if (rd.body === ld.body) {
        identical.push(ld.path)
      } else {
        const merged = trySmartDocMerge(ld.path, rd.body, ld.body, dateStr, bundle.sourceLabel)
        conflicts.push({
          path: ld.path,
          localUpdatedAt: ld.updatedAt,
          remoteUpdatedAt: Number(rd.updated_at) || 0,
          localSize: Buffer.byteLength(ld.body, 'utf8'),
          remoteSize: Buffer.byteLength(rd.body, 'utf8'),
          canAutoMerge3: merged !== null,
          isMemoryDoc: isMemoryDocPath(ld.path),
          isSystemDoc: isSystemDocPath(ld.path),
        })
      }
    }
    for (const rd of remoteDocs.rows) {
      if (isSystemBootstrapDocRow(rd)) continue
      const ld = incomingDocMap.get(rd.path)
      if (!ld || isSystemBootstrapDocRow(ld)) remoteOnly.push(rd.path)
    }

    const remoteAssetMap = new Map(remoteAssets.map((a) => [a.path, a.sha256]))
    let assetsLocalOnly = 0
    let assetsConflicts = 0
    let assetsIdentical = 0
    for (const la of bundle.assets) {
      const rSha = remoteAssetMap.get(la.path)
      if (!rSha) assetsLocalOnly++
      else if (rSha === la.sha256) assetsIdentical++
      else assetsConflicts++
    }

    const rProjSlugs = new Set(remoteProjects.rows.map((r) => r.slug))
    const projLocalOnly: string[] = []
    const projOverlapping: string[] = []
    for (const p of bundle.projects) {
      if (rProjSlugs.has(p.slug.toLowerCase())) projOverlapping.push(p.slug)
      else projLocalOnly.push(p.slug)
    }

    const rTaskTitles = new Set(remoteTasks.rows.map((r) => r.title))
    let tasksLocalOnly = 0
    let tasksOverlapping = 0
    for (const t of bundle.tasks) {
      if (rTaskTitles.has(t.title.toLowerCase())) tasksOverlapping++
      else tasksLocalOnly++
    }

    const rSrcKeys = new Set(remoteSources.rows.map((r) => `${r.kind}\0${r.name}\0${r.provider}`))
    const srcLocalOnly: string[] = []
    const srcOverlapping: string[] = []
    for (const s of bundle.sources) {
      const k = `${s.kind}\0${s.name.toLowerCase()}\0${s.provider}`
      if (rSrcKeys.has(k)) srcOverlapping.push(s.name)
      else srcLocalOnly.push(s.name)
    }

    const rRuleKeys = new Set(remoteRules.rows.map((r) => `${r.name}\0${r.trigger_kind}`))
    let rulesLocalOnly = 0
    let rulesOverlapping = 0
    for (const r of bundle.rules) {
      if (rRuleKeys.has(`${r.name.toLowerCase()}\0${r.triggerKind}`)) rulesOverlapping++
      else rulesLocalOnly++
    }

    const rWatcherKeys = new Set(remoteWatchers.rows.map((r) => `${r.name}\0${r.evaluator_kind}`))
    let watchersLocalOnly = 0
    let watchersOverlapping = 0
    for (const w of bundle.watchers) {
      if (rWatcherKeys.has(`${w.name.toLowerCase()}\0${w.evaluatorKind}`)) watchersOverlapping++
      else watchersLocalOnly++
    }

    const rRemKeys = new Set(remoteReminders.rows.map((r) => `${r.title}\0${Number(r.due_at)}`))
    let remLocalOnly = 0
    let remOverlapping = 0
    for (const r of bundle.reminders) {
      if (rRemKeys.has(`${r.title.toLowerCase()}\0${r.dueAt}`)) remOverlapping++
      else remLocalOnly++
    }

    const rMcpSlugs = new Set(remoteMcp.rows.map((r) => r.slug))
    const mcpLocalOnly: string[] = []
    const mcpOverlapping: string[] = []
    for (const m of bundle.mcpServers) {
      if (rMcpSlugs.has(m.slug.toLowerCase())) mcpOverlapping.push(m.slug)
      else mcpLocalOnly.push(m.slug)
    }

    let localTurns = 0
    let localMessages = 0
    let localLastAt: number | null = null
    for (const cs of bundle.chiefSessions) {
      if (cs.role !== 'chief') continue
      localTurns += cs.turnCount
      localMessages += cs.events.filter((e) => e.kind === 'user_message' || e.kind === 'assistant_message').length
      if (localLastAt === null || cs.lastAt > localLastAt) localLastAt = cs.lastAt
    }

    const localModelConfigured = Boolean(bundle.modelMeta?.configured)
    const localModel = bundle.modelMeta?.primaryModel
    const remoteModelConfigured = remoteSummary.chief.modelConfigured
    const remoteModel = remoteSummary.chief.modelName ?? undefined
    const modelDiffers = localModelConfigured && remoteModelConfigured && localModel !== remoteModel

    return {
      docs: { localOnly, remoteOnly, identical, conflicts },
      assets: { localOnly: assetsLocalOnly, conflicts: assetsConflicts, identical: assetsIdentical },
      projects: { localOnly: projLocalOnly, overlapping: projOverlapping },
      tasks: { localOnly: tasksLocalOnly, overlapping: tasksOverlapping },
      sources: { localOnly: srcLocalOnly, overlapping: srcOverlapping },
      rules: { localOnly: rulesLocalOnly, overlapping: rulesOverlapping },
      watchers: { localOnly: watchersLocalOnly, overlapping: watchersOverlapping },
      reminders: { localOnly: remLocalOnly, overlapping: remOverlapping },
      mcpServers: { localOnly: mcpLocalOnly, overlapping: mcpOverlapping },
      chief: {
        localTurns,
        localMessages,
        localLastAt,
        remoteTurns: remoteSummary.chief.turnCount,
        remoteMessages: remoteSummary.chief.messageCount,
        remoteLastAt: remoteSummary.chief.lastAt,
        hasConflict: (localTurns > 0 || localMessages > 0) && (remoteSummary.chief.turnCount > 0 || remoteSummary.chief.messageCount > 0),
      },
      model: {
        localConfigured: localModelConfigured,
        ...(localModel ? { localModel } : {}),
        remoteConfigured: remoteModelConfigured,
        ...(remoteModel ? { remoteModel } : {}),
        differs: modelDiffers,
      },
    }
  }

  /** Write a bounded, mode-0600 pre-migration backup snapshot inside `${AA_DATA_DIR}/backups/`. */
  private async writeBackupSnapshot(): Promise<string | undefined> {
    try {
      const backupsDir = join(this.cfg.AA_DATA_DIR, 'backups')
      await mkdir(backupsDir, { recursive: true, mode: 0o700 })
      const snapshot = await this.exportBundle({ includeSecrets: false, includeInlineAssets: false, sourceLabel: 'pre-migration-backup' })
      const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
      const filename = `pre-migration-${stamp}.json`
      const dest = join(backupsDir, filename)
      const tmp = dest + '.tmp'
      await writeFile(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600 })
      await rename(tmp, dest)
      // Prune old pre-migration backups to keep disk usage bounded.
      const entries = (await readdir(backupsDir))
        .filter((f) => f.startsWith('pre-migration-') && f.endsWith('.json'))
        .sort()
      while (entries.length > MAX_BACKUPS_RETAINED) {
        const oldest = entries.shift()
        if (oldest) await unlink(join(backupsDir, oldest)).catch(() => undefined)
      }
      return filename
    } catch (err) {
      this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'failed to write pre-migration backup snapshot')
      return undefined
    }
  }

  /** Apply a user-selected migration plan onto this Hub cleanly, safely, and idempotently. */
  async applyBundle(bundle: MigrationBundle, options: MigrationApplyOptions): Promise<MigrationReport> {
    const now = this.now()
    const dateStr = isoDateOf(now)
    const sourceLabel = options.sourceLabel || bundle.sourceLabel || '本机版'
    const warnings: string[] = []

    const report: MigrationReport = {
      ok: true,
      strategy: options.strategy,
      docConflictPolicy: options.docConflictPolicy,
      chiefPolicy: options.chiefPolicy,
      appliedAt: now,
      docs: {
        imported: 0,
        updated: 0,
        merged: 0,
        conflictCopies: [],
        archivedRemoteOnly: 0,
        skipped: 0,
        failed: [],
        foldersCreated: 0,
        assetsImported: 0,
      },
      chief: {
        archivedSessionIds: [],
        memoryMerged: false,
        wakeEnqueued: false,
      },
      structured: {
        projectsImported: 0,
        projectsSkipped: 0,
        tasksImported: 0,
        tasksSkipped: 0,
        sourcesImported: 0,
        sourcesSkipped: 0,
        rulesImported: 0,
        rulesSkipped: 0,
        watchersImported: 0,
        watchersSkipped: 0,
        remindersImported: 0,
        remindersSkipped: 0,
        mcpImported: 0,
        mcpSkipped: 0,
        settingsUpdated: false,
      },
      warnings,
    }

    if (options.strategy === 'server_only') {
      return report
    }

    // Safety net: create a backup snapshot before mutating server data.
    if (options.createBackup) {
      const backupFile = await this.writeBackupSnapshot()
      if (backupFile) report.backupFile = backupFile
    }

    const isOverride = options.strategy === 'local_override'
    const cat = options.categories

    // Resolve effective target deviceId for local projects / local-device sources.
    let validTargetDeviceId: string | undefined
    if (options.targetDeviceId) {
      const dev = await this.db.query<{ id: string }>('SELECT id FROM devices WHERE id = $1 AND revoked_at IS NULL', [options.targetDeviceId])
      if (dev.rows[0]) validTargetDeviceId = dev.rows[0].id
    }
    if (!validTargetDeviceId) {
      const fallbackDev = await this.db.query<{ id: string }>(
        "SELECT id FROM devices WHERE revoked_at IS NULL AND COALESCE(info->>'internal', 'false') <> 'true' ORDER BY created_at DESC LIMIT 1",
      )
      validTargetDeviceId = fallbackDev.rows[0]?.id
    }

    // ── 1. Vault folders & documents ───────────────────────────────────────────────────────────────────────
    const localChiefMemoryDoc = bundle.docs.find((d) => d.path === CHIEF_MEMORY_PATH && !isSystemBootstrapDocRow(d))

    if (cat.docs) {
      for (const folder of bundle.folders) {
        const res = await createFolder(this.db, folder, this.now).catch(() => ({ ok: false as const }))
        if (res.ok) report.docs.foldersCreated++
      }

      const remoteDocRows = (await this.db.query<{
        path: string; body: string; lang: 'zh' | 'en'; session: string; revision: number
      }>('SELECT path, body, lang, session, revision FROM documents')).rows
      const remoteDocs = new Map(remoteDocRows.map((r) => [r.path, r]))
      const reservedPaths = new Set<string>(remoteDocs.keys())

      // Prepare writes (excluding `bots/chief/memory`, which is governed explicitly by `chiefPolicy` below).
      const writesToCommit: Array<{
        path: string
        body: string
        lang: 'zh' | 'en'
        agentAccess?: AgentAccess
        kind: 'import' | 'update' | 'merge' | 'conflict_copy' | 'archive_remote'
        originalPath?: string
      }> = []

      for (const ld of bundle.docs) {
        if (ld.path === CHIEF_MEMORY_PATH) continue
        if (SYSTEM_LOCKED_GUIDE_PATHS.has(ld.path)) {
          report.docs.skipped++
          continue
        }
        if (isSystemBootstrapDocRow(ld)) {
          report.docs.skipped++
          continue
        }

        const rd = remoteDocs.get(ld.path)
        if (!rd || isSystemBootstrapDocRow(rd)) {
          writesToCommit.push({
            path: ld.path,
            body: ld.body,
            lang: ld.lang,
            ...(ld.agentAccess ? { agentAccess: ld.agentAccess } : {}),
            kind: 'import',
          })
          reservedPaths.add(ld.path)
          continue
        }

        if (rd.body === ld.body) {
          report.docs.skipped++
          continue
        }

        // Both sides have different user content on `ld.path`.
        if (isOverride) {
          writesToCommit.push({
            path: ld.path,
            body: ld.body,
            lang: ld.lang,
            ...(ld.agentAccess ? { agentAccess: ld.agentAccess } : {}),
            kind: 'update',
          })
          continue
        }

        // Merge strategy: handle memory/journal docs smartly or follow `docConflictPolicy`.
        if (isMemoryDocPath(ld.path) && (options.docConflictPolicy === 'keep_both' || options.docConflictPolicy === 'merge3')) {
          const merged = mergeMemoryMarkdown(rd.body, ld.body, dateStr, sourceLabel)
          if (merged.changed) {
            writesToCommit.push({
              path: ld.path,
              body: merged.body,
              lang: rd.lang,
              kind: 'merge',
            })
          } else {
            report.docs.skipped++
          }
          continue
        }

        if (options.docConflictPolicy === 'prefer_server') {
          report.docs.skipped++
        } else if (options.docConflictPolicy === 'prefer_local') {
          writesToCommit.push({
            path: ld.path,
            body: ld.body,
            lang: ld.lang,
            ...(ld.agentAccess ? { agentAccess: ld.agentAccess } : {}),
            kind: 'update',
          })
        } else if (options.docConflictPolicy === 'merge3') {
          const smart = trySmartDocMerge(ld.path, rd.body, ld.body, dateStr, sourceLabel)
          if (smart && smart.merged) {
            writesToCommit.push({
              path: ld.path,
              body: smart.body,
              lang: rd.lang,
              kind: 'merge',
            })
          } else {
            // Genuine overlap: safely fall back to `keep_both` without leaving `<<<<<<<` markers.
            const copyPath = allocateConflictCopyPath(ld.path, ld.body, dateStr, remoteDocs, reservedPaths)
            reservedPaths.add(copyPath)
            writesToCommit.push({
              path: copyPath,
              body: ld.body,
              lang: ld.lang,
              ...(ld.agentAccess ? { agentAccess: ld.agentAccess } : {}),
              kind: 'conflict_copy',
              originalPath: ld.path,
            })
          }
        } else {
          // `keep_both` (default)
          const copyPath = allocateConflictCopyPath(ld.path, ld.body, dateStr, remoteDocs, reservedPaths)
          reservedPaths.add(copyPath)
          writesToCommit.push({
            path: copyPath,
            body: ld.body,
            lang: ld.lang,
            ...(ld.agentAccess ? { agentAccess: ld.agentAccess } : {}),
            kind: 'conflict_copy',
            originalPath: ld.path,
          })
        }
      }

      // In `local_override`, safely archive remote-only user docs under `archive/server-before-migration-<date>/`
      // instead of permanently destroying them, then remove their original paths.
      const incomingUserPaths = new Set(bundle.docs.filter((d) => !isSystemBootstrapDocRow(d)).map((d) => d.path))
      const deletesOnOverride: string[] = []
      if (isOverride && options.archiveRemoteOnlyDocsOnOverride) {
        for (const [rPath, rd] of remoteDocs) {
          if (incomingUserPaths.has(rPath)) continue
          if (isSystemBootstrapDocRow(rd) || isSystemDocPath(rPath) || rPath === CHIEF_MEMORY_PATH) continue
          if (rPath.startsWith('archive/server-before-migration-') || rPath.startsWith('archive/local-chief-handoff-')) continue
          const archivePath = `archive/server-before-migration-${dateStr}/${rPath}`
          if (archivePath.length <= 500 && !reservedPaths.has(archivePath)) {
            reservedPaths.add(archivePath)
            writesToCommit.push({
              path: archivePath,
              body: rd.body,
              lang: rd.lang,
              kind: 'archive_remote',
            })
            deletesOnOverride.push(rPath)
          }
        }
      }

      // Commit per-doc (or in clean chunks) so one invalid custom doc never blocks valid documents.
      await this.commitWritesSafely(writesToCommit, deletesOnOverride, report, `migration:${options.strategy}`)

      // Import inline binary assets (skip existing identical sha256).
      if (this.hub.docAssets && bundle.assets.length > 0) {
        const existingAssets = new Map((await this.hub.docAssets.listAllRows().catch(() => [])).map((a) => [a.path, a.sha256]))
        for (const asset of bundle.assets) {
          if (!asset.dataBase64) continue
          const curSha = existingAssets.get(asset.path)
          if (curSha === asset.sha256) continue
          if (curSha && !isOverride && options.docConflictPolicy === 'prefer_server') continue
          try {
            const data = Buffer.from(asset.dataBase64, 'base64')
            await this.hub.docAssets.save({
              path: asset.path,
              data,
              mediaType: asset.mediaType,
              session: 'migration',
              allowSealed: true,
            })
            report.docs.assetsImported++
          } catch (err) {
            warnings.push(`asset_failed:${asset.path}:${err instanceof Error ? err.message : String(err)}`)
          }
        }
      }
    }

    // ── 2. Structured data merge ───────────────────────────────────────────────────────────────────────────
    if (cat.projects && bundle.projects.length > 0) {
      await this.mergeProjects(bundle.projects, validTargetDeviceId, isOverride, report, warnings)
    }
    if (cat.tasks && bundle.tasks.length > 0) {
      await this.mergeTasks(bundle.tasks, validTargetDeviceId, report)
    }
    if (cat.sources && bundle.sources.length > 0) {
      await this.mergeSources(bundle.sources, validTargetDeviceId, report, warnings)
    }
    if (cat.rules && bundle.rules.length > 0) {
      await this.mergeRules(bundle.rules, report)
    }
    if (cat.watchers && bundle.watchers.length > 0) {
      await this.mergeWatchers(bundle.watchers, report)
    }
    if (cat.reminders && bundle.reminders.length > 0) {
      await this.mergeReminders(bundle.reminders, report)
    }
    if (cat.mcp && bundle.mcpServers.length > 0) {
      await this.mergeMcpServers(bundle.mcpServers, report, warnings)
    }
    if (cat.settings) {
      await this.mergeSettings(bundle, isOverride, report)
    }

    // ── 3. Chief (总管) archive + memory merge + handoff wake ──────────────────────────────────────────────
    await this.applyChiefMigration(bundle, localChiefMemoryDoc, options, dateStr, sourceLabel, report)

    return report
  }

  private async commitWritesSafely(
    writes: Array<{
      path: string
      body: string
      lang: 'zh' | 'en'
      agentAccess?: AgentAccess
      kind: 'import' | 'update' | 'merge' | 'conflict_copy' | 'archive_remote'
      originalPath?: string
    }>,
    deletes: string[],
    report: MigrationReport,
    description: string,
  ): Promise<void> {
    if (writes.length === 0 && deletes.length === 0) return
    const deps = this.docDeps(true)
    const accessMap = new Map<string, AgentAccess>()
    for (const w of writes) {
      if (w.agentAccess) accessMap.set(w.path, w.agentAccess)
    }

    // Fast path: try committing the whole batch atomically first (grouped by lang).
    const byLang = new Map<'zh' | 'en', typeof writes>()
    for (const w of writes) {
      const list = byLang.get(w.lang) ?? []
      list.push(w)
      byLang.set(w.lang, list)
    }

    const recordSuccess = (w: typeof writes[number]) => {
      if (w.kind === 'import') report.docs.imported++
      else if (w.kind === 'update') report.docs.updated++
      else if (w.kind === 'merge') report.docs.merged++
      else if (w.kind === 'conflict_copy') report.docs.conflictCopies.push({ originalPath: w.originalPath ?? w.path, copyPath: w.path })
      else if (w.kind === 'archive_remote') report.docs.archivedRemoteOnly++
    }

    for (const [lang, group] of byLang) {
      const batchRes = await commit(
        {
          session: 'migration',
          lang,
          source: 'human',
          description,
          writes: group.map((w) => ({ path: w.path, body: w.body })),
          deletes: [],
          docScope: [],
        },
        deps,
        { allowLargeBatch: true, ...(accessMap.size > 0 ? { agentAccessByPath: accessMap } : {}) },
      ).catch(() => null)

      if (batchRes?.ok) {
        const unchanged = new Set(batchRes.unchanged ?? [])
        for (const w of group) {
          if (unchanged.has(w.path)) report.docs.skipped++
          else recordSuccess(w)
        }
        continue
      }

      // Fallback: commit individually so one problematic file never blocks the rest.
      for (const w of group) {
        const res = await commit(
          {
            session: 'migration',
            lang: w.lang,
            source: 'human',
            description,
            writes: [{ path: w.path, body: w.body }],
            deletes: [],
            docScope: [],
          },
          deps,
          w.agentAccess ? { agentAccessByPath: new Map([[w.path, w.agentAccess]]) } : undefined,
        ).catch((err) => ({ ok: false as const, code: err instanceof ProtocolError ? err.code : 'E_COMMIT_FAILED' }))

        if (res.ok) {
          if (res.unchanged?.includes(w.path)) report.docs.skipped++
          else recordSuccess(w)
        } else {
          // Retry once with `source: 'sync'` (relaxes non-blocking custom `_module.md` schema quirks for legacy local notes)
          const retry = await commit(
            {
              session: 'migration',
              lang: w.lang,
              source: 'sync',
              description,
              writes: [{ path: w.path, body: w.body }],
              deletes: [],
              docScope: [],
            },
            deps,
            w.agentAccess ? { agentAccessByPath: new Map([[w.path, w.agentAccess]]) } : undefined,
          ).catch(() => null)
          if (retry?.ok) {
            if (retry.unchanged?.includes(w.path)) report.docs.skipped++
            else recordSuccess(w)
          } else {
            report.docs.failed.push({ path: w.path, code: res.code })
          }
        }
      }
    }

    // Apply deletes (only for archived remote-only docs during `local_override`).
    for (const delPath of deletes) {
      await commit(
        {
          session: 'migration',
          lang: 'zh',
          source: 'human',
          description: `${description}:archive_cleanup`,
          writes: [],
          deletes: [{ path: delPath }],
          docScope: [],
        },
        deps,
      ).catch(() => undefined)
    }
  }

  private async mergeProjects(
    projects: readonly ExportProject[],
    targetDeviceId: string | undefined,
    isOverride: boolean,
    report: MigrationReport,
    warnings: string[],
  ): Promise<void> {
    if (!targetDeviceId) {
      warnings.push('projects_skipped_no_target_device')
      report.structured.projectsSkipped += projects.length
      return
    }
    const existing = (await this.db.query<{ id: string; slug: string; device_id: string; root_path: string; status: string }>(
      'SELECT id, lower(slug) AS slug, device_id, root_path, status FROM projects',
    )).rows
    const bySlug = new Map(existing.map((e) => [e.slug, e]))
    const activeRoots = new Set(existing.filter((e) => e.status !== 'archived').map((e) => `${e.device_id}\0${e.root_path}`))
    const now = this.now()

    for (const p of projects) {
      const slugKey = p.slug.toLowerCase()
      const hit = bySlug.get(slugKey)
      if (hit) {
        if (isOverride) {
          await this.db.query(
            `UPDATE projects
                SET name = $2, description = $3, status = $4, doc_path = COALESCE($5, doc_path),
                    default_agent_id = COALESCE($6, default_agent_id), default_permission = $7,
                    default_mode_id = COALESCE($8, default_mode_id), default_model = COALESCE($9, default_model),
                    default_effort = COALESCE($10, default_effort), routing_hint = $11, autonomy_mode = $12,
                    status_summary = CASE WHEN $13 <> '' THEN $13 ELSE status_summary END, updated_at = $14
              WHERE id = $1`,
            [
              hit.id, p.name, p.description, p.status, p.docPath ?? null, p.defaultAgentId ?? null,
              p.defaultPermission, p.defaultModeId ?? null, p.defaultModel ?? null, p.defaultEffort ?? null,
              p.routingHint, p.autonomyMode, p.statusSummary, now,
            ],
          ).catch(() => undefined)
          report.structured.projectsImported++
        } else {
          report.structured.projectsSkipped++
        }
        continue
      }
      const rootKey = `${targetDeviceId}\0${p.rootPath}`
      if (p.status !== 'archived' && activeRoots.has(rootKey)) {
        report.structured.projectsSkipped++
        continue
      }
      const id = newId('prj')
      try {
        await this.db.query(
          `INSERT INTO projects (
             id, name, slug, description, status, device_id, root_path, doc_path,
             default_agent_id, default_permission, default_mode_id, default_model, default_effort,
             routing_hint, autonomy_mode, status_summary, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
          [
            id, p.name, p.slug, p.description, p.status, targetDeviceId, p.rootPath, p.docPath ?? null,
            p.defaultAgentId ?? null, p.defaultPermission, p.defaultModeId ?? null, p.defaultModel ?? null,
            p.defaultEffort ?? null, p.routingHint, p.autonomyMode, p.statusSummary,
            p.createdAt || now, p.updatedAt || now,
          ],
        )
        bySlug.set(slugKey, { id, slug: slugKey, device_id: targetDeviceId, root_path: p.rootPath, status: p.status })
        if (p.status !== 'archived') activeRoots.add(rootKey)
        report.structured.projectsImported++
      } catch {
        report.structured.projectsSkipped++
      }
    }
  }

  private async mergeTasks(
    tasks: readonly ExportTask[],
    targetDeviceId: string | undefined,
    report: MigrationReport,
  ): Promise<void> {
    const existing = (await this.db.query<{ title: string; state: string }>('SELECT lower(title) AS title, state FROM tasks')).rows
    const seen = new Set(existing.map((e) => `${e.title}\0${e.state}`))
    const now = this.now()
    for (const t of tasks) {
      // Never migrate stale mid-flight `running` state directly as running; downgrade to `queued` so Chief doesn't think a dead process is active.
      const safeState = t.state === 'running' || t.state === 'waiting_user' ? 'queued' : t.state
      const key = `${t.title.toLowerCase()}\0${safeState}`
      if (seen.has(key)) {
        report.structured.tasksSkipped++
        continue
      }
      await this.db.query(
        `INSERT INTO tasks (id, title, goal, state, agent_id, device_id, done_when, result, session_ids, created_by, origin, started_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'[]'::jsonb,$9,$10,$11,$12)`,
        [
          newId('tk'), scrubText(t.title).text.slice(0, 500), scrubText(t.goal).text.slice(0, 20_000),
          safeState, t.agentId ?? null, targetDeviceId ?? null, JSON.stringify(t.doneWhen),
          t.result ?? null, t.createdBy, t.origin, t.startedAt || now, t.updatedAt || now,
        ],
      ).catch(() => undefined)
      seen.add(key)
      report.structured.tasksImported++
    }
  }

  private async mergeSources(
    sources: readonly ExportSource[],
    targetDeviceId: string | undefined,
    report: MigrationReport,
    warnings: string[],
  ): Promise<void> {
    const vault = this.secretVault()
    const existing = (await this.db.query<{ kind: string; name: string; provider: string }>(
      'SELECT kind, lower(name) AS name, provider FROM information_sources',
    )).rows
    const seen = new Set(existing.map((e) => `${e.kind}\0${e.name}\0${e.provider}`))
    const now = this.now()
    for (const s of sources) {
      const key = `${s.kind}\0${s.name.toLowerCase()}\0${s.provider}`
      if (seen.has(key)) {
        report.structured.sourcesSkipped++
        continue
      }
      const id = newId('src')
      const tokenHash = createHash('sha256').update('aai_' + randomBytes(32).toString('base64url')).digest('hex')
      const encSecret = s.connectorSecret && Object.keys(s.connectorSecret).length > 0
        ? vault.encryptJson(s.connectorSecret)
        : null
      const deviceId = s.placement === 'local_device' ? (targetDeviceId ?? null) : null
      try {
        await this.db.query(
          `INSERT INTO information_sources (
             id, kind, name, paused, retention_days, stale_after_minutes, cloud_analysis,
             token_hash, created_at, updated_at, connection_mode, placement, provider,
             device_id, connector_config, connector_secret_enc
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13,$14::jsonb,$15)`,
          [
            id, s.kind, s.name, s.paused, s.retentionDays, s.staleAfterMinutes, s.cloudAnalysis,
            tokenHash, s.createdAt || now, s.connectionMode, s.placement, s.provider,
            deviceId, JSON.stringify(s.connectorConfig), encSecret,
          ],
        )
        if (s.extractionPolicy) {
          await this.db.query(
            `INSERT INTO extraction_policies (source_id, default_level, rules, daily_cap, updated_at)
             VALUES ($1,$2,$3::jsonb,$4,$5)
             ON CONFLICT (source_id) DO NOTHING`,
            [id, s.extractionPolicy.defaultLevel, JSON.stringify(s.extractionPolicy.rules), s.extractionPolicy.dailyCap, now],
          ).catch(() => undefined)
        }
        seen.add(key)
        report.structured.sourcesImported++
      } catch (err) {
        report.structured.sourcesSkipped++
        warnings.push(`source_skipped:${s.name}:${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  private async mergeRules(rules: readonly ExportRule[], report: MigrationReport): Promise<void> {
    const existing = (await this.db.query<{ name: string; trigger_kind: string }>('SELECT lower(name) AS name, trigger_kind FROM proactive_rules')).rows
    const seen = new Set(existing.map((e) => `${e.name}\0${e.trigger_kind}`))
    const now = this.now()
    for (const r of rules) {
      const key = `${r.name.toLowerCase()}\0${r.triggerKind}`
      if (seen.has(key)) {
        report.structured.rulesSkipped++
        continue
      }
      await this.db.query(
        `INSERT INTO proactive_rules (id, enabled, name, trigger_kind, condition, action, quiet, priority, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$9)`,
        [newId('rule'), r.enabled, r.name, r.triggerKind, JSON.stringify(r.condition), JSON.stringify(r.action), r.quiet, r.priority, now],
      ).catch(() => undefined)
      seen.add(key)
      report.structured.rulesImported++
    }
  }

  private async mergeWatchers(watchers: readonly ExportWatcher[], report: MigrationReport): Promise<void> {
    const existing = (await this.db.query<{ name: string; evaluator_kind: string }>('SELECT lower(name) AS name, evaluator_kind FROM watchers')).rows
    const seen = new Set(existing.map((e) => `${e.name}\0${e.evaluator_kind}`))
    const now = this.now()
    for (const w of watchers) {
      const key = `${w.name.toLowerCase()}\0${w.evaluatorKind}`
      if (seen.has(key)) {
        report.structured.watchersSkipped++
        continue
      }
      await this.db.query(
        `INSERT INTO watchers (
           id, name, enabled, every_minutes, cooldown_minutes, max_wakes_per_day,
           priority, quiet_bypass, evaluator_kind, config, state, last_status, created_by, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,'{}'::jsonb,'idle',$11,$12,$12)`,
        [
          newId('wat'), w.name, w.enabled, w.everyMinutes, w.cooldownMinutes, w.maxWakesPerDay,
          w.priority, w.quietBypass, w.evaluatorKind, JSON.stringify(w.config), w.createdBy, now,
        ],
      ).catch(() => undefined)
      seen.add(key)
      report.structured.watchersImported++
    }
  }

  private async mergeReminders(reminders: readonly ExportReminder[], report: MigrationReport): Promise<void> {
    const existing = (await this.db.query<{ title: string; due_at: number }>(
      "SELECT lower(title) AS title, due_at FROM reminders WHERE status = 'pending'",
    )).rows
    const seen = new Set(existing.map((e) => `${e.title}\0${Number(e.due_at)}`))
    const now = this.now()
    for (const r of reminders) {
      if (r.status !== 'pending') continue
      const key = `${r.title.toLowerCase()}\0${r.dueAt}`
      if (seen.has(key)) {
        report.structured.remindersSkipped++
        continue
      }
      await this.db.query(
        `INSERT INTO reminders (id, title, body, due_at, status, created_at)
         VALUES ($1,$2,$3,$4,'pending',$5)`,
        [newId('rem'), r.title, r.body, r.dueAt, now],
      ).catch(() => undefined)
      seen.add(key)
      report.structured.remindersImported++
    }
  }

  private async mergeMcpServers(
    servers: readonly ExportMcpServer[],
    report: MigrationReport,
    warnings: string[],
  ): Promise<void> {
    const vault = this.secretVault()
    const existing = (await this.db.query<{ slug: string }>('SELECT lower(slug) AS slug FROM mcp_servers')).rows
    const seen = new Set(existing.map((e) => e.slug))
    const now = this.now()
    for (const m of servers) {
      const slugKey = m.slug.toLowerCase()
      if (slugKey === 'anywhere' || seen.has(slugKey)) {
        report.structured.mcpSkipped++
        continue
      }
      const id = newId('mcp')
      try {
        const hasSecrets = Boolean(m.secrets && Object.keys(m.secrets).length > 0)
        const authStatus = m.authType === 'none' ? 'authorized' : (hasSecrets ? 'authorized' : 'unconfigured')
        await this.db.query(
          `INSERT INTO mcp_servers (
             id, slug, name, enabled, transport, url, command, args_json, cwd,
             auth_type, auth_config_json, auth_status, connection_status, instructions,
             tool_call_timeout_ms, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11::jsonb,$12,'unknown',$13,$14,$15,$15)`,
          [
            id, m.slug, m.name, m.enabled, m.transport, m.url ?? null, m.command ?? null,
            JSON.stringify(m.args), m.cwd ?? null, m.authType, JSON.stringify(m.authConfig),
            authStatus, m.instructions ?? null, m.toolCallTimeoutMs ?? null, now,
          ],
        )
        if (hasSecrets && m.secrets) {
          await this.db.query(
            `INSERT INTO mcp_server_credentials (server_id, secrets_enc, updated_at)
             VALUES ($1,$2,$3)
             ON CONFLICT (server_id) DO UPDATE SET secrets_enc = EXCLUDED.secrets_enc, updated_at = EXCLUDED.updated_at`,
            [id, vault.encryptJson(m.secrets), now],
          )
        }
        for (const b of m.bindings) {
          await this.db.query(
            `INSERT INTO mcp_agent_bindings (server_id, agent_id, enabled, allowed_tools_json, created_at, updated_at)
             VALUES ($1,$2,$3,$4::jsonb,$5,$5)
             ON CONFLICT (server_id, agent_id) DO NOTHING`,
            [id, b.agentId, b.enabled, b.allowedTools ? JSON.stringify(b.allowedTools) : null, now],
          ).catch(() => undefined)
        }
        seen.add(slugKey)
        report.structured.mcpImported++
      } catch (err) {
        report.structured.mcpSkipped++
        warnings.push(`mcp_skipped:${m.slug}:${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  private async mergeSettings(bundle: MigrationBundle, isOverride: boolean, report: MigrationReport): Promise<void> {
    const now = this.now()
    let updated = false
    for (const [botKey, rule] of Object.entries(bundle.builtinBotRules)) {
      if (botKey !== 'monitor' && botKey !== 'reporter') continue
      if (!rule.prompt.trim()) continue
      const cur = (await this.db.query<{ prompt: string }>('SELECT prompt FROM builtin_bot_rules WHERE bot_key = $1', [botKey])).rows[0]
      if (!cur || !cur.prompt.trim() || isOverride) {
        await this.db.query(
          `INSERT INTO builtin_bot_rules (bot_key, enabled, prompt, updated_at, updated_by)
           VALUES ($1,$2,$3,$4,'migration')
           ON CONFLICT (bot_key) DO UPDATE SET enabled = EXCLUDED.enabled, prompt = EXCLUDED.prompt, updated_at = EXCLUDED.updated_at, updated_by = 'migration'`,
          [botKey, rule.enabled, rule.prompt, now],
        ).catch(() => undefined)
        updated = true
      }
    }
    if (bundle.dailyDigest && (isOverride || bundle.dailyDigest.enabled)) {
      const cur = (await this.db.query<{ enabled: boolean; updated_at: number }>(
        "SELECT enabled, updated_at FROM daily_digest_settings WHERE id = 'default'",
      ).catch(() => ({ rows: [] }))).rows[0]
      if (!cur || Number(cur.updated_at) === 0 || isOverride) {
        await this.db.query(
          `UPDATE daily_digest_settings SET enabled = $1, local_time = $2, timezone = $3, updated_at = $4 WHERE id = 'default'`,
          [bundle.dailyDigest.enabled, bundle.dailyDigest.localTime, bundle.dailyDigest.timezone, now],
        ).catch(() => undefined)
        updated = true
      }
    }
    if (updated) report.structured.settingsUpdated = true
  }

  /**
   * Chief (总管) safe migration:
   * Never stitches two incompatible DS-Bot live conversation trees together. Instead:
   *  1. Archives local Chief & Bot timelines as read-only archived sessions (`state='archived'`, `device_id=NULL`)
   *     so they stay searchable and browsable in the UI without ever resuming a dead runtime.
   *  2. Writes a clean Vault handoff/archive Markdown doc (`archive/local-chief-handoff-<date>`).
   *  3. According to `chiefPolicy`:
   *     - `keep_server_handoff`: merges local `bots/chief/memory` into server `bots/chief/memory` + enqueues an
   *       idempotent `migration_handoff` wake so Server Chief smoothly takes over local context.
   *     - `keep_server_archive_only`: archives history only; leaves Server Chief memory & wake queue untouched.
   *     - `replace_with_local_handoff`: snapshots server's existing `bots/chief/memory` to `archive/`, replaces
   *       server `bots/chief/memory` with local memory, and enqueues a `migration_handoff` wake.
   *     - `discard_local`: skips all Chief archival/handoff.
   */
  private async applyChiefMigration(
    bundle: MigrationBundle,
    localChiefMemoryDoc: ExportDoc | undefined,
    options: MigrationApplyOptions,
    dateStr: string,
    sourceLabel: string,
    report: MigrationReport,
  ): Promise<void> {
    if (options.chiefPolicy === 'discard_local') return

    const now = this.now()
    const hasLocalChiefHistory = bundle.chiefSessions.length > 0
    const hasLocalChiefMemory = Boolean(localChiefMemoryDoc && localChiefMemoryDoc.body.trim().length > 0)

    // Step 1: Insert read-only archived sessions for local Chief / subordinate Bots (idempotent by deterministic ID).
    for (const cs of bundle.chiefSessions) {
      const archiveId = 'ses_mig_' + createHash('sha256').update(`${bundle.sourceHubId}:${cs.id}`).digest('hex').slice(0, 16)
      const baseTitle = cs.title.trim() || (cs.role === 'chief' ? 'Anywhere 总管' : cs.agentId)
      const archivedTitle = `[${sourceLabel}归档 ${dateStr}] ${baseTitle}`.slice(0, 500)
      const exists = (await this.db.query<{ id: string }>('SELECT id FROM sessions WHERE id = $1', [archiveId])).rows[0]
      if (!exists) {
        const lastSeq = cs.events.length > 0 ? cs.events[cs.events.length - 1]!.seq : 0
        await this.db.query(
          `INSERT INTO sessions (
             id, agent_id, device_id, title, state, started_by, writes, kind,
             turn_count, turn_active, last_seq, created_at, last_at
           ) VALUES ($1,$2,NULL,$3,'archived','you',false,'normal',$4,false,$5,$6,$7)`,
          [
            archiveId,
            cs.role === 'chief' ? 'dsh' : cs.agentId,
            archivedTitle,
            cs.turnCount,
            lastSeq,
            cs.createdAt || now,
            cs.lastAt || now,
          ],
        )
        for (const ev of cs.events) {
          await this.db.query(
            `INSERT INTO session_events (session_id, seq, agent_path, kind, payload, received_at)
             VALUES ($1,$2,$3::jsonb,$4,$5::jsonb,$6)
             ON CONFLICT (session_id, seq) DO NOTHING`,
            [archiveId, ev.seq, JSON.stringify(ev.agentPath), ev.kind, JSON.stringify(ev.payload), ev.receivedAt || now],
          ).catch(() => undefined)
        }
      }
      report.chief.archivedSessionIds.push(archiveId)
    }

    // Step 2: Generate a clean Vault handoff / archive Markdown note whenever there is local Chief history or memory.
    const deps = this.docDeps(true)
    const handoffDocPath = `archive/local-chief-handoff-${dateStr}`
    if (hasLocalChiefHistory || hasLocalChiefMemory) {
      const chiefDigestLines: string[] = []
      const chiefOnly = bundle.chiefSessions.filter((s) => s.role === 'chief')
      const subBots = bundle.chiefSessions.filter((s) => s.role === 'bot')
      for (const cs of chiefOnly) {
        const recent = cs.turnDigest.slice(-15)
        if (recent.length === 0) continue
        chiefDigestLines.push(`### ${cs.title || 'Anywhere 总管'}（共 ${cs.turnCount} 轮，摘录最近 ${recent.length} 轮）`)
        for (const t of recent) {
          const ts = new Date(t.at).toISOString().slice(0, 16).replace('T', ' ')
          chiefDigestLines.push(`- **第 ${t.turn} 轮（${ts}）**`)
          if (t.user) chiefDigestLines.push(`  - 用户：${t.user.replace(/\n+/g, ' ').slice(0, 300)}`)
          if (t.assistant) chiefDigestLines.push(`  - 总管：${t.assistant.replace(/\n+/g, ' ').slice(0, 500)}`)
        }
        chiefDigestLines.push('')
      }
      if (subBots.length > 0) {
        chiefDigestLines.push('### 本机自定义下属 Bot 记录')
        for (const b of subBots) {
          chiefDigestLines.push(`- ${b.title || b.agentId}（${b.turnCount} 轮，已只读归档）`)
        }
        chiefDigestLines.push('')
      }

      const memSection = hasLocalChiefMemory && localChiefMemoryDoc
        ? `## 本机总管记忆快照\n\n${stripFrontmatterAndH1(localChiefMemoryDoc.body)}\n`
        : ''

      const docBody = [
        '---',
        'type: note',
        `created: ${dateStr}`,
        `summary: ${sourceLabel}迁移至服务器的总管工作交接与对话归档`,
        '---',
        `# ${sourceLabel}总管迁移交接档案（${dateStr}）`,
        '',
        '## 迁移概况',
        `- 来源环境：${sourceLabel}（Hub \`${bundle.sourceHubId}\`）`,
        `- 迁移策略：\`${options.strategy}\` · 总管策略：\`${options.chiefPolicy}\``,
        `- 文档变更：新增 ${report.docs.imported} 篇，更新 ${report.docs.updated} 篇，合并 ${report.docs.merged} 篇，冲突副本 ${report.docs.conflictCopies.length} 篇`,
        `- 业务数据：项目 +${report.structured.projectsImported}，任务 +${report.structured.tasksImported}，信息源 +${report.structured.sourcesImported}，规则 +${report.structured.rulesImported}，监控 +${report.structured.watchersImported}，提醒 +${report.structured.remindersImported}，MCP +${report.structured.mcpImported}`,
        report.chief.archivedSessionIds.length > 0
          ? `- 只读归档会话 ID：${report.chief.archivedSessionIds.map((id) => `\`${id}\``).join('、')}`
          : '- 只读归档会话：无',
        '',
        memSection,
        chiefDigestLines.length > 0 ? `## 本机总管近期对话摘录\n\n${chiefDigestLines.join('\n')}` : '',
      ].filter((s) => s !== '').join('\n') + '\n'

      const handoffRes = await commit(
        {
          session: 'migration',
          lang: 'zh',
          source: 'human',
          description: 'migration:chief_handoff_archive',
          writes: [{ path: handoffDocPath, body: docBody }],
          deletes: [],
          docScope: [],
        },
        deps,
      ).catch(() => null)
      if (handoffRes?.ok) {
        report.chief.handoffDocPath = handoffDocPath
      }
    }

    // Step 3: Merge or replace `bots/chief/memory` according to `chiefPolicy`.
    if (options.chiefPolicy === 'keep_server_archive_only') {
      return
    }

    const remoteChiefMemRow = (await this.db.query<{ body: string; lang: 'zh' | 'en'; session: string }>(
      'SELECT body, lang, session FROM documents WHERE path = $1',
      [CHIEF_MEMORY_PATH],
    )).rows[0]

    if (options.chiefPolicy === 'replace_with_local_handoff') {
      // Preserve server's previous Chief memory before replacing it.
      if (remoteChiefMemRow && !isSystemBootstrapDocRow({ path: CHIEF_MEMORY_PATH, session: remoteChiefMemRow.session }) && remoteChiefMemRow.body.trim()) {
        const backupPath = `archive/server-chief-before-migration-${dateStr}`
        const backupBody = [
          '---',
          'type: note',
          `created: ${dateStr}`,
          'summary: 迁移覆盖前服务器总管记忆备份',
          '---',
          `# 迁移前服务器总管记忆备份（${dateStr}）`,
          '',
          stripFrontmatterAndH1(remoteChiefMemRow.body),
          '',
        ].join('\n')
        const bRes = await commit(
          {
            session: 'migration',
            lang: remoteChiefMemRow.lang,
            source: 'human',
            description: 'migration:backup_server_chief_memory',
            writes: [{ path: backupPath, body: backupBody }],
            deletes: [],
            docScope: [],
          },
          deps,
        ).catch(() => null)
        if (bRes?.ok) report.chief.serverMemoryBackupPath = backupPath
      }
      if (localChiefMemoryDoc) {
        const rep = await commit(
          {
            session: 'migration',
            lang: localChiefMemoryDoc.lang,
            source: 'human',
            description: 'migration:replace_chief_memory',
            writes: [{ path: CHIEF_MEMORY_PATH, body: localChiefMemoryDoc.body }],
            deletes: [],
            docScope: [],
          },
          deps,
        ).catch(() => null)
        if (rep?.ok) report.chief.memoryMerged = true
      }
    } else if (options.chiefPolicy === 'keep_server_handoff' && localChiefMemoryDoc) {
      if (!remoteChiefMemRow || isSystemBootstrapDocRow({ path: CHIEF_MEMORY_PATH, session: remoteChiefMemRow.session })) {
        const res = await commit(
          {
            session: 'migration',
            lang: localChiefMemoryDoc.lang,
            source: 'human',
            description: 'migration:import_chief_memory',
            writes: [{ path: CHIEF_MEMORY_PATH, body: localChiefMemoryDoc.body }],
            deletes: [],
            docScope: [],
          },
          deps,
        ).catch(() => null)
        if (res?.ok) report.chief.memoryMerged = true
      } else {
        const merged = mergeMemoryMarkdown(remoteChiefMemRow.body, localChiefMemoryDoc.body, dateStr, sourceLabel)
        if (merged.changed) {
          const res = await commit(
            {
              session: 'migration',
              lang: remoteChiefMemRow.lang,
              source: 'human',
              description: 'migration:merge_chief_memory',
              writes: [{ path: CHIEF_MEMORY_PATH, body: merged.body }],
              deletes: [],
              docScope: [],
            },
            deps,
          ).catch(() => null)
          if (res?.ok) report.chief.memoryMerged = true
        }
      }
    }

    // Step 4: Enqueue a single idempotent `migration_handoff` wake so Server Chief seamlessly absorbs local context.
    if (this.hub.wakes && (hasLocalChiefHistory || hasLocalChiefMemory || report.docs.imported > 0 || report.structured.projectsImported > 0)) {
      const fingerprint = createHash('sha256')
        .update(`${bundle.sourceHubId}:${bundle.exportedAt}:${options.chiefPolicy}`)
        .digest('hex')
        .slice(0, 16)
      const isReplace = options.chiefPolicy === 'replace_with_local_handoff'
      const wakeLines = [
        `[${sourceLabel}迁移交接通知]`,
        isReplace
          ? `用户已将 ${sourceLabel} 数据迁移到本服务器，并选择以本机阶段的工作上下文与记忆为主接管（原服务器总管记忆已归档备份${report.chief.serverMemoryBackupPath ? `至 \`${report.chief.serverMemoryBackupPath}\`` : ''}）。`
          : `用户刚将 ${sourceLabel} 的数据合并迁移到本服务器，并选择保留你作为主总管，同时交接本机阶段的工作记忆与上下文。`,
        `- 文档库变更：新增 ${report.docs.imported} 篇，更新 ${report.docs.updated} 篇，智能合并 ${report.docs.merged} 篇，生成冲突副本 ${report.docs.conflictCopies.length} 篇。`,
        `- 业务数据合并：项目 +${report.structured.projectsImported}，任务 +${report.structured.tasksImported}，信息源 +${report.structured.sourcesImported}，自动化规则 +${report.structured.rulesImported}，监控 +${report.structured.watchersImported}，提醒 +${report.structured.remindersImported}，MCP +${report.structured.mcpImported}。`,
        report.chief.handoffDocPath
          ? `- 完整本机总管对话摘录与记忆快照已归档至 \`${report.chief.handoffDocPath}\`（共只读归档 ${report.chief.archivedSessionIds.length} 条历史会话）。`
          : '',
        report.docs.conflictCopies.length > 0
          ? `- 存在同名冲突副本：${report.docs.conflictCopies.slice(0, 6).map((c) => `\`${c.copyPath}\``).join('、')}${report.docs.conflictCopies.length > 6 ? ' 等' : ''}。`
          : '',
        '请先静默阅读交接档案与更新后的长期记忆，了解用户此前在本机推进的事项，再用简短的一段话向用户确认交接完成（如发现需要合并处理的冲突副本或待续任务可顺便提醒，不要重复执行已完成的操作）。',
      ].filter(Boolean)

      const wakeId = await this.hub.wakes.enqueue({
        kind: 'migration_handoff',
        text: wakeLines.join('\n').slice(0, 12_000),
        priority: 78,
        dedupeKey: `migration_handoff:${fingerprint}`,
        payload: {
          sourceHubId: bundle.sourceHubId,
          strategy: options.strategy,
          chiefPolicy: options.chiefPolicy,
          ...(report.chief.handoffDocPath ? { handoffDocPath: report.chief.handoffDocPath } : {}),
          archivedSessionIds: report.chief.archivedSessionIds,
        },
      }).catch(() => undefined)
      if (typeof wakeId === 'number') {
        report.chief.wakeEnqueued = true
        report.chief.wakeId = wakeId
      }
    }
  }

  private async safeCount(sql: string): Promise<number> {
    try {
      const r = await this.db.query<{ n: number }>(sql)
      return Number(r.rows[0]?.n ?? 0)
    } catch {
      return 0
    }
  }
}
