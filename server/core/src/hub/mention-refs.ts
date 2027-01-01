/**
 * Resolve & format user-selected `@` mention references (sessions & agents) into a bounded,
 * privacy-safe, scope-enforced pre-turn context block so every executor (DSH bots, isolated CLI/ACP bots,
 * external MCP bots, and direct CLI/ACP sessions) receives exact `session_id` disambiguation
 * even when multiple projects contain sessions with identical titles.
 *
 * Security & privacy invariants (fail-closed):
 *  - Private / sensitive (`privacy !== 'normal'`), archived, internal `worker`, `ask-fork`, and
 *    non-existent/deleted/forged `sessionId`s are strictly omitted — never leak titles, paths,
 *    previews, or existence oracles.
 *  - Project Keeper Bots (`projects.bot_session_id` / `bots.kind = 'project'`) are strictly scoped
 *    to sessions belonging to their own project & bound device.
 *  - External MCP Bots (`executor_kind = 'external-mcp'`) never receive internal permanent Bot
 *    sessions (`bot_id IS NOT NULL` or reserved system agents) in addition to privacy/project guards.
 *  - All emitted metadata is strictly Hub DB authoritative (never falls back to unverified client fields).
 */
import { MESSAGE_MENTION_LIMIT, type MessageMentionRef, type NodeHello } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import { isSilentPreviewArtifact } from '../store/rows.ts'

const ENVELOPE_TAG_RE = /\[\/?(?:Anywhere\s+Pre-Turn\s+Context|Referenced\s+Sessions|Referenced\s+Agents)\]/gi
const MAX_MENTION_BLOCK_CHARS = 4_000
const MAX_SUMMARY_CHARS = 220
const RESERVED_BOT_AGENT_IDS = new Set(['chief', 'ag_monitor', 'ag_reporter'])

export interface MentionTargetSession {
  id: string
  agent_id?: string | null | undefined
  bot_id?: string | null | undefined
  executor_kind?: string | null | undefined
  worker?: boolean | null | undefined
}

export interface ResolvedMentionRefs {
  text: string
  references: MessageMentionRef[]
}

export function sanitizeMentionField(raw: string | null | undefined, maxLen = 200): string {
  if (typeof raw !== 'string') return ''
  // Normalize control characters and whitespace FIRST so split/newline forms like
  // `[/Anywhere\nPre-Turn\nContext]` cannot reassemble into an envelope tag after stripping.
  let cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  let prev = ''
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned.replace(ENVELOPE_TAG_RE, ' ').replace(/\s+/g, ' ').trim()
  }
  if (cleaned === '') return ''
  if (cleaned.length <= maxLen) return cleaned
  return cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…'
}

function quoteField(raw: string | null | undefined, maxLen = 200): string {
  return JSON.stringify(sanitizeMentionField(raw, maxLen))
}

/** Deduplicate mention refs by `(kind, id)` while preserving user mention order and protocol cap. */
export function dedupeMentionRefs(refs?: readonly MessageMentionRef[] | null): MessageMentionRef[] {
  if (!refs || refs.length === 0) return []
  const seen = new Set<string>()
  const out: MessageMentionRef[] = []
  for (const r of refs) {
    const id = r.id.trim()
    const label = r.label.trim()
    if (!id || !label) continue
    const key = `${r.kind}\0${id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      kind: r.kind,
      id,
      label,
      ...(r.projectId ? { projectId: r.projectId } : {}),
      ...(r.projectName ? { projectName: r.projectName } : {}),
      ...(r.cwd ? { cwd: r.cwd } : {}),
      ...(r.agentId ? { agentId: r.agentId } : {}),
      ...(r.agentName ? { agentName: r.agentName } : {}),
      ...(r.deviceName ? { deviceName: r.deviceName } : {}),
    })
    if (out.length >= MESSAGE_MENTION_LIMIT) break
  }
  return out
}

interface SessionLookupRow {
  id: string
  title: string
  agent_id: string
  bot_id: string | null
  device_id: string | null
  cwd: string | null
  project_id: string | null
  state: string
  privacy: string
  kind: string
  worker: boolean
  last_preview: string | null
  project_name: string | null
  device_name: string | null
  last_query_summary: string | null
  last_reply_summary: string | null
}

interface MentionScope {
  projectScope?: { projectId: string; deviceId: string | null }
  isExternalBot: boolean
}

async function resolveMentionTargetScope(db: Db, target?: MentionTargetSession): Promise<MentionScope> {
  const isExternalBot = target?.executor_kind === 'external-mcp'
  if (!target) return { isExternalBot }
  const projBySessionOrAgent = (
    await db.query<{ id: string; device_id: string | null }>(
      `SELECT id, device_id
         FROM projects
        WHERE status <> 'archived'
          AND (
            bot_session_id = $1
            OR ($2::text IS NOT NULL AND bot_agent_id = $2)
            OR ($3::text IS NOT NULL AND bot_agent_id = $3)
          )
        LIMIT 1`,
      [target.id, target.bot_id ?? null, target.agent_id ?? null],
    )
  ).rows[0]
  if (projBySessionOrAgent) {
    return {
      projectScope: { projectId: projBySessionOrAgent.id, deviceId: projBySessionOrAgent.device_id },
      isExternalBot,
    }
  }
  if (target.bot_id) {
    const botRow = (
      await db.query<{ kind: string; project_id: string | null; proj_device_id: string | null }>(
        `SELECT b.kind, b.project_id, p.device_id AS proj_device_id
           FROM bots b
           LEFT JOIN projects p ON p.id = b.project_id AND p.status <> 'archived'
          WHERE b.id = $1 AND b.status <> 'deleted'
          LIMIT 1`,
        [target.bot_id],
      )
    ).rows[0]
    if (botRow && botRow.kind === 'project' && botRow.project_id) {
      return {
        projectScope: { projectId: botRow.project_id, deviceId: botRow.proj_device_id ?? null },
        isExternalBot,
      }
    }
  }
  return { isExternalBot }
}

interface VerifiedAgentInfo {
  id: string
  name: string
  projectId?: string
  projectName?: string
  deviceName?: string
}

async function resolveVerifiedAgents(
  db: Db,
  agentRefs: readonly MessageMentionRef[],
  scope: MentionScope,
): Promise<Map<string, VerifiedAgentInfo>> {
  const verified = new Map<string, VerifiedAgentInfo>()
  if (agentRefs.length === 0) return verified

  const [botRows, devRows] = await Promise.all([
    db.query<{ id: string; name: string; kind: string; project_id: string | null; project_name: string | null }>(
      `SELECT b.id, b.name, b.kind, b.project_id, p.name AS project_name
         FROM bots b
         LEFT JOIN projects p ON p.id = b.project_id AND p.status <> 'archived'
        WHERE b.status <> 'deleted'`,
    ).then((r) => r.rows),
    db.query<{ id: string; name: string; node_hello: NodeHello | null }>(
      `SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL`,
    ).then((r) => r.rows),
  ])

  const botsById = new Map(botRows.map((b) => [b.id, b]))
  const devicesById = new Map(devRows.map((d) => [d.id, d]))

  for (const ref of agentRefs) {
    const rawId = ref.id.trim()
    const bot = botsById.get(rawId)
    if (bot) {
      if (scope.projectScope && bot.kind === 'project' && bot.project_id && bot.project_id !== scope.projectScope.projectId) {
        continue
      }
      verified.set(rawId, {
        id: bot.id,
        name: sanitizeMentionField(bot.name, 160) || bot.id,
        ...(bot.project_id ? { projectId: bot.project_id } : {}),
        ...(bot.project_name ? { projectName: sanitizeMentionField(bot.project_name, 120) } : {}),
      })
      continue
    }

    // UI agent ids for CLI/device agents use `<deviceId>:<agentId>` (or bare `<agentId>`).
    const colonIdx = rawId.indexOf(':')
    if (colonIdx > 0) {
      const devId = rawId.slice(0, colonIdx)
      const wireAgentId = rawId.slice(colonIdx + 1)
      const dev = devicesById.get(devId)
      const decl = dev?.node_hello?.agents?.find((a) => a.id === wireAgentId)
      if (!dev || !decl) continue
      if (scope.projectScope?.deviceId && dev.id !== scope.projectScope.deviceId) continue
      verified.set(rawId, {
        id: rawId,
        name: sanitizeMentionField(decl.name || decl.id, 160) || rawId,
        deviceName: sanitizeMentionField(dev.name || dev.id, 120),
      })
      continue
    }

    for (const dev of devRows) {
      const decl = dev.node_hello?.agents?.find((a) => a.id === rawId)
      if (!decl) continue
      if (scope.projectScope?.deviceId && dev.id !== scope.projectScope.deviceId && decl.kind !== 'super') {
        continue
      }
      verified.set(rawId, {
        id: rawId,
        name: sanitizeMentionField(decl.name || decl.id, 160) || rawId,
        ...(decl.kind !== 'super' ? { deviceName: sanitizeMentionField(dev.name || dev.id, 120) } : {}),
      })
      break
    }
  }

  return verified
}

/**
 * Look up authoritative Hub metadata for all authorized referenced sessions/agents in a single
 * pass, enforce privacy & Bot/project scope isolation (fail-closed), and return both the bounded
 * pre-turn context block AND the sanitized, verified `references` list safe to forward downstream.
 */
export async function resolveMentionRefs(
  db: Db,
  refs?: readonly MessageMentionRef[] | null,
  opts?: { targetSession?: MentionTargetSession | undefined },
): Promise<ResolvedMentionRefs> {
  const deduped = dedupeMentionRefs(refs)
  if (deduped.length === 0) return { text: '', references: [] }

  let scope: MentionScope
  try {
    scope = await resolveMentionTargetScope(db, opts?.targetSession)
  } catch {
    return { text: '', references: [] }
  }

  const sessionRefs = deduped.filter((r) => r.kind === 'session')
  const agentRefs = deduped.filter((r) => r.kind === 'agent')

  const sessionRows = new Map<string, SessionLookupRow>()
  if (sessionRefs.length > 0) {
    const ids = sessionRefs.map((r) => r.id)
    try {
      const res = await db.query<SessionLookupRow>(
        `SELECT s.id,
                s.title,
                s.agent_id,
                s.bot_id,
                s.device_id,
                s.cwd,
                s.project_id,
                s.state,
                s.privacy,
                s.kind,
                s.worker,
                s.last_preview,
                p.name AS project_name,
                d.name AS device_name,
                e.query_summary AS last_query_summary,
                e.reply_summary AS last_reply_summary
           FROM sessions s
           LEFT JOIN projects p ON p.id = s.project_id AND p.status <> 'archived'
           LEFT JOIN devices d ON d.id = s.device_id AND d.revoked_at IS NULL
           LEFT JOIN LATERAL (
             SELECT query_summary, reply_summary
               FROM session_digest_entry
              WHERE session_id = s.id AND turn > 0
              ORDER BY turn DESC
              LIMIT 1
           ) e ON s.privacy = 'normal'
          WHERE s.id = ANY($1::text[])
            AND s.privacy = 'normal'
            AND s.state <> 'archived'
            AND s.worker = false
            AND s.kind = 'normal'`,
        [ids],
      )
      for (const row of res.rows) {
        if (row.privacy !== 'normal' || row.state === 'archived' || row.worker === true || row.kind !== 'normal') {
          continue
        }
        if (scope.projectScope) {
          if (row.project_id !== scope.projectScope.projectId) continue
          if (scope.projectScope.deviceId && row.device_id !== scope.projectScope.deviceId) continue
        }
        if (scope.isExternalBot) {
          if (row.bot_id || RESERVED_BOT_AGENT_IDS.has(row.agent_id)) continue
        }
        sessionRows.set(row.id, row)
      }
    } catch {
      // Fail closed on DB failure: never fall back to unverified client-supplied metadata.
      return { text: '', references: [] }
    }
  }

  let verifiedAgents = new Map<string, VerifiedAgentInfo>()
  if (agentRefs.length > 0) {
    try {
      verifiedAgents = await resolveVerifiedAgents(db, agentRefs, scope)
    } catch {
      verifiedAgents = new Map()
    }
  }

  const authorizedRefs: MessageMentionRef[] = []
  const sessionLines: string[] = []
  let sessionIdx = 0

  for (const ref of deduped) {
    if (ref.kind === 'session') {
      const row = sessionRows.get(ref.id)
      if (!row) continue

      const title = sanitizeMentionField(row.title, 160) || row.id
      const projectName = sanitizeMentionField(row.project_name, 120)
      const projectId = sanitizeMentionField(row.project_id, 120)
      const cwd = sanitizeMentionField(row.cwd, 300)
      const agent = sanitizeMentionField(row.agent_id, 120)
      const device = sanitizeMentionField(row.device_name ?? row.device_id, 120)
      const state = sanitizeMentionField(row.state, 40)
      const safePreview = row.last_preview && !isSilentPreviewArtifact(row.last_preview) ? row.last_preview : null
      const latest = sanitizeMentionField(row.last_reply_summary || safePreview || row.last_query_summary, MAX_SUMMARY_CHARS)

      authorizedRefs.push({
        kind: 'session',
        id: row.id,
        label: title,
        ...(projectId ? { projectId } : {}),
        ...(projectName ? { projectName } : {}),
        ...(cwd ? { cwd } : {}),
        ...(agent ? { agentId: agent } : {}),
        ...(device ? { deviceName: device } : {}),
      })

      const parts: string[] = [
        `session_id=${quoteField(row.id, 200)}`,
        `title=${quoteField(title, 160)}`,
      ]
      if (projectName && projectId) {
        parts.push(`project=${quoteField(projectName, 120)} (project_id=${quoteField(projectId, 120)})`)
      } else if (projectName) {
        parts.push(`project=${quoteField(projectName, 120)}`)
      } else if (projectId) {
        parts.push(`project_id=${quoteField(projectId, 120)}`)
      }
      if (cwd) parts.push(`cwd=${quoteField(cwd, 300)}`)
      if (agent) parts.push(`agent=${quoteField(agent, 120)}`)
      if (device) parts.push(`device=${quoteField(device, 120)}`)
      if (state) parts.push(`state=${quoteField(state, 40)}`)
      if (latest) parts.push(`latest=${quoteField(latest, MAX_SUMMARY_CHARS)}`)

      sessionIdx++
      sessionLines.push(`${String(sessionIdx)}. ${quoteField(`@${title}`, 160)} -> ${parts.join(' | ')}`)
    } else {
      const info = verifiedAgents.get(ref.id)
      if (!info) continue
      authorizedRefs.push({
        kind: 'agent',
        id: info.id,
        label: info.name,
        ...(info.projectId ? { projectId: info.projectId } : {}),
        ...(info.projectName ? { projectName: info.projectName } : {}),
        ...(info.deviceName ? { deviceName: info.deviceName } : {}),
      })
    }
  }

  const sections: string[] = []
  if (sessionLines.length > 0) {
    sections.push([
      '[Referenced Sessions]',
      'The user explicitly referenced the following session(s) via `@` mention (in mention order). Distinguish sessions by exact `session_id` (especially when different projects share the same title). If Hub MCP tools are available, use `session_outline(session="<session_id>")`, `session_read(session="<session_id>")`, `session_grep(session="<session_id>", ...)`, or `agent_ask(session="<session_id>", ...)` with these exact IDs.',
      ...sessionLines,
    ].join('\n'))
  }

  const authorizedAgents = authorizedRefs.filter((r) => r.kind === 'agent')
  if (authorizedAgents.length > 0) {
    const agentLines: string[] = ['[Referenced Agents]']
    authorizedAgents.forEach((ref, idx) => {
      const parts: string[] = [
        `agent_id=${quoteField(ref.id, 200)}`,
        `name=${quoteField(ref.label, 160)}`,
      ]
      if (ref.projectName) parts.push(`project=${quoteField(ref.projectName, 120)}`)
      if (ref.deviceName) parts.push(`device=${quoteField(ref.deviceName, 120)}`)
      agentLines.push(`${String(idx + 1)}. ${quoteField(`@${ref.label}`, 160)} -> ${parts.join(' | ')}`)
    })
    sections.push(agentLines.join('\n'))
  }

  const combined = sections.join('\n\n')
  const text = combined.length <= MAX_MENTION_BLOCK_CHARS
    ? combined
    : combined.slice(0, MAX_MENTION_BLOCK_CHARS - 1).trimEnd() + '…'
  return { text, references: authorizedRefs }
}

/**
 * Convenience wrapper returning only the formatted pre-turn context block.
 */
export async function resolveAndFormatMentionRefs(
  db: Db,
  refs?: readonly MessageMentionRef[] | null,
  opts?: { targetSession?: MentionTargetSession | undefined },
): Promise<string> {
  const res = await resolveMentionRefs(db, refs, opts)
  return res.text
}

/** Merge one or more pre-turn context blocks into a single `[Anywhere Pre-Turn Context]` envelope. */
export function mergePreTurnContextBlocks(blocks: readonly (string | null | undefined)[]): string {
  const nonEmpty: string[] = []
  for (const b of blocks) {
    if (typeof b !== 'string') continue
    const trimmed = b.trim()
    if (trimmed !== '') nonEmpty.push(trimmed)
  }
  if (nonEmpty.length === 0) return ''
  return `[Anywhere Pre-Turn Context]\n${nonEmpty.join('\n\n')}\n[/Anywhere Pre-Turn Context]`
}
