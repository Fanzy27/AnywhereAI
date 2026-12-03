// Pure Markdown schema, parser, validator, and renderers for the file-based Bot organization
// hierarchy (`bots/org.md`), per-bot self-maintained nameplates (`bots/<seg>/profile.md`, all bots
// except Chief), and per-bot long-term memory (`bots/<seg>/memory.md`, every bot including Chief).
// Pure TypeScript, zero React/Node dependencies; imported by validate.ts, server/core, and agents.

import type { Lang } from './types.ts'

const TRAIL_MARK_RE = /\s*<!--\s*agent:\s*([^@>]+?)\s*@(\d+)\s*([mhd])\s*-->\s*$/

interface SimpleFm {
  fields: Record<string, string>
  lineOf: Record<string, number>
  end: number
}

function parseSimpleFrontmatter(body: string): SimpleFm | null {
  const lines = body.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  if ((lines[0] ?? '').replace(/^\uFEFF/, '').trim() !== '---') return null
  const fields: Record<string, string> = {}
  const lineOf: Record<string, number> = {}
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return { fields, lineOf, end: i }
    const m = lines[i].match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/)
    if (m) {
      fields[m[1]] = m[2].trim()
      lineOf[m[1]] = i + 1
    }
  }
  return null
}

export const BOTS_DIR = 'bots'
export const BOT_ORG_PATH = 'bots/org'
export const BOT_GUIDE_PATH = 'bots/AGENTS.md'
export const CHIEF_BOT_ID = 'chief'
export const CHIEF_BOT_NAME = 'Anywhere'
export const CHIEF_MEMORY_PATH = 'bots/chief/memory'

export const BOT_ORG_KINDS = ['custom', 'project-bot', 'monitor', 'reporter'] as const
export type BotOrgKind = (typeof BOT_ORG_KINDS)[number]

export type BotOrgIssueCode =
  | 'E_BOT_ORG_ROOT'
  | 'E_BOT_ORG_FORMAT'
  | 'E_BOT_ORG_DUP'
  | 'E_BOT_ORG_CYCLE'
  | 'E_BOT_ORG_UNKNOWN_SUPERVISOR'

export interface BotOrgIssue {
  code: BotOrgIssueCode
  line: number
  params: Record<string, string | number>
  expected: string
  fix: string
}

export interface BotOrgMember {
  id: string
  name: string
  kind: BotOrgKind
  reportsTo: string
  projectSlug?: string
  profilePath: string
  memoryPath: string
  note?: string
}

export interface LiveBotOrgInput {
  id: string
  name: string
  kind: BotOrgKind
  projectSlug?: string
  defaultReportsTo?: string
  note?: string
}

export interface ParsedBotOrgDoc {
  root: string
  members: BotOrgMember[]
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const PLACEHOLDER_ITEM_RE = /^[-*]\s*(?:[（(][^）)]*[）)]|_[^_]+_)?\s*$/

/** Deterministic FNV-1a 32-bit hex digest for fallback path sanitization (browser & Node safe). */
function shortHash(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** Stable, safe Vault folder segment under `bots/` for any bot agent id. */
export function botDirSegment(botId: string): string {
  const trimmed = botId.trim()
  if (!trimmed) return 'unknown'
  if (trimmed === CHIEF_BOT_ID) return CHIEF_BOT_ID
  if (SAFE_SEGMENT_RE.test(trimmed) && !trimmed.includes('..') && trimmed !== 'org' && trimmed !== 'AGENTS.md') {
    return trimmed
  }
  const cleaned = trimmed
    .replace(/\.\.+/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
  const prefix = cleaned && cleaned !== 'org' && cleaned !== 'chief' ? cleaned : 'bot'
  return `${prefix}-${shortHash(trimmed)}`
}

/** Nameplate doc path for a non-Chief bot (`bots/<seg>/profile`). Returns `null` for Chief (Chief has no nameplate). */
export function botProfilePath(botId: string): string | null {
  const trimmed = botId.trim()
  if (!trimmed || trimmed === CHIEF_BOT_ID) return null
  return `${BOTS_DIR}/${botDirSegment(trimmed)}/profile`
}

/** Personal long-term memory doc path for ANY bot, including Chief (`bots/chief/memory`). */
export function botMemoryPath(botId: string): string {
  const trimmed = botId.trim() || CHIEF_BOT_ID
  if (trimmed === CHIEF_BOT_ID) return CHIEF_MEMORY_PATH
  return `${BOTS_DIR}/${botDirSegment(trimmed)}/memory`
}

export function isBotDocPath(path: string): boolean {
  return path === BOTS_DIR || path.startsWith(`${BOTS_DIR}/`)
}

function stripWikilink(raw: string): string {
  const t = raw.trim()
  const m = t.match(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/)
  return (m ? m[1] : t).replace(/\.md$/i, '').trim()
}

function cleanDisplay(raw: string): string {
  return raw.replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function isMembersHeading(text: string): boolean {
  const lower = text.trim().toLowerCase()
  return lower === '成员与汇报关系'
    || lower === 'members & reporting'
    || lower === '汇报关系'
    || lower === '成员'
}

function isRootHeading(text: string): boolean {
  const lower = text.trim().toLowerCase()
  return lower === '总管（根）'
    || lower === 'chief (root)'
    || lower === '总管'
}

interface ParsedMemberLine {
  line: number
  member?: BotOrgMember
  issue?: BotOrgIssue
}

function parseMemberBullet(rawLine: string, lineNumber: number): ParsedMemberLine | null {
  const stripped = rawLine.replace(TRAIL_MARK_RE, '').trim()
  if (!stripped || stripped.startsWith('>') || stripped.startsWith('_') || stripped.startsWith('<!--')) return null
  const bullet = stripped.match(/^[-*]\s+(.+)$/)
  if (!bullet) return null
  const content = bullet[1].trim()
  if (!content || /^[(（_].*[)）_]$/.test(content)) return null

  const parts = content.split('|').map((p) => p.trim()).filter(Boolean)
  if (parts.length < 3) {
    return {
      line: lineNumber,
      issue: {
        code: 'E_BOT_ORG_FORMAT',
        line: lineNumber,
        params: { found: content.slice(0, 60) },
        expected: '- `<bot_id>` | <name> | kind=<custom|project-bot|monitor|reporter> | reports_to=<supervisor_id>',
        fix: 'format each bot entry as `- `<bot_id>` | <name> | kind=custom | reports_to=chief`',
      },
    }
  }

  const rawId = parts[0].replace(/^`|`$/g, '').trim()
  const name = parts[1].trim()
  if (!rawId || /\s/.test(rawId) || !name) {
    return {
      line: lineNumber,
      issue: {
        code: 'E_BOT_ORG_FORMAT',
        line: lineNumber,
        params: { found: content.slice(0, 60) },
        expected: 'non-empty `<bot_id>` (no whitespace) and `<name>` in the first two pipe-separated columns',
        fix: 'provide `- `<bot_id>` | <name> | kind=custom | reports_to=chief`',
      },
    }
  }

  if (rawId === CHIEF_BOT_ID) {
    return {
      line: lineNumber,
      issue: {
        code: 'E_BOT_ORG_ROOT',
        line: lineNumber,
        params: { value: rawId },
        expected: '`chief` is the sole root supervisor and cannot be listed as a subordinate member',
        fix: 'remove `chief` from `## 成员与汇报关系`; only non-Chief bots belong in the members list',
      },
    }
  }

  let kind: BotOrgKind = 'custom'
  let kindSeen = false
  let reportsTo = ''
  let projectSlug: string | undefined
  let profilePath: string | undefined
  let memoryPath: string | undefined
  let note: string | undefined

  for (let i = 2; i < parts.length; i++) {
    const seg = parts[i]
    const kv = seg.match(/^([A-Za-z_][\w-]*)\s*=\s*(.+)$/)
    if (!kv) {
      return {
        line: lineNumber,
        issue: {
          code: 'E_BOT_ORG_FORMAT',
          line: lineNumber,
          params: { found: seg.slice(0, 40) },
          expected: 'key=value fields such as `kind=custom`, `reports_to=chief`, `profile=[[bots/<id>/profile]]`',
          fix: `rewrite \`${seg}\` as a valid \`key=value\` field (e.g. \`reports_to=chief\`)`,
        },
      }
    }
    const key = kv[1].trim().toLowerCase()
    const val = kv[2].trim()
    if (key === 'kind') {
      if (!(BOT_ORG_KINDS as readonly string[]).includes(val)) {
        return {
          line: lineNumber,
          issue: {
            code: 'E_BOT_ORG_FORMAT',
            line: lineNumber,
            params: { found: `kind=${val}` },
            expected: `kind must be one of: ${BOT_ORG_KINDS.join(', ')}`,
            fix: `set \`kind\` to one of: ${BOT_ORG_KINDS.join(', ')}`,
          },
        }
      }
      kind = val as BotOrgKind
      kindSeen = true
    } else if (key === 'reports_to' || key === 'supervisor' || key === 'parent') {
      reportsTo = val.replace(/^`|`$/g, '').trim()
    } else if (key === 'project') {
      projectSlug = val.replace(/^`|`$/g, '').trim() || undefined
    } else if (key === 'profile') {
      profilePath = stripWikilink(val) || undefined
    } else if (key === 'memory') {
      memoryPath = stripWikilink(val) || undefined
    } else if (key === 'note') {
      note = val || undefined
    }
  }

  if (!reportsTo || /\s/.test(reportsTo)) {
    return {
      line: lineNumber,
      issue: {
        code: 'E_BOT_ORG_FORMAT',
        line: lineNumber,
        params: { found: content.slice(0, 60) },
        expected: 'every member line must specify `reports_to=<supervisor_id>` (default `reports_to=chief`)',
        fix: `add \`| reports_to=chief\` to the \`${rawId}\` entry`,
      },
    }
  }

  const defaultProfile = botProfilePath(rawId) ?? `${BOTS_DIR}/${botDirSegment(rawId)}/profile`
  return {
    line: lineNumber,
    member: {
      id: rawId,
      name,
      kind: kindSeen ? kind : (projectSlug ? 'project-bot' : 'custom'),
      reportsTo,
      ...(projectSlug ? { projectSlug } : {}),
      profilePath: profilePath || defaultProfile,
      memoryPath: memoryPath || botMemoryPath(rawId),
      ...(note ? { note } : {}),
    },
  }
}

/** Validate a `type: bot-org` Markdown document (root protection, syntax, duplicates, unknown supervisors, cycles). */
export function validateBotOrgDoc(body: string): BotOrgIssue[] {
  const issues: BotOrgIssue[] = []
  const fm = parseSimpleFrontmatter(body)
  if (!fm) return issues

  const rootVal = fm.fields.root?.replace(/^["']|["']$/g, '').trim()
  if (rootVal && rootVal !== CHIEF_BOT_ID) {
    issues.push({
      code: 'E_BOT_ORG_ROOT',
      line: fm.lineOf.root ?? 1,
      params: { value: rootVal },
      expected: `frontmatter \`root: ${CHIEF_BOT_ID}\` (the built-in Anywhere Chief is always the sole root)`,
      fix: `change \`root: ${rootVal}\` back to \`root: ${CHIEF_BOT_ID}\``,
    })
  }

  const lines = body.split('\n')
  let inMembers = false
  let inFence = false
  const members: Array<{ line: number; member: BotOrgMember }> = []
  const seenIds = new Map<string, number>()

  for (let i = fm.end + 1; i < lines.length; i++) {
    const raw = lines[i]
    const ln = i + 1
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue }
    if (inFence) continue
    const h = raw.match(/^##\s+(.+?)\s*$/)
    if (h) {
      inMembers = isMembersHeading(h[1].replace(TRAIL_MARK_RE, '').trim())
      continue
    }
    if (!inMembers) continue
    const parsed = parseMemberBullet(raw, ln)
    if (!parsed) continue
    if (parsed.issue) {
      issues.push(parsed.issue)
      continue
    }
    if (!parsed.member) continue
    const prevLine = seenIds.get(parsed.member.id)
    if (prevLine !== undefined) {
      issues.push({
        code: 'E_BOT_ORG_DUP',
        line: ln,
        params: { id: parsed.member.id, firstLine: prevLine },
        expected: `unique bot id \`${parsed.member.id}\` (already declared on line ${prevLine})`,
        fix: `remove the duplicate entry for \`${parsed.member.id}\` on line ${ln}`,
      })
      continue
    }
    seenIds.set(parsed.member.id, ln)
    members.push({ line: ln, member: parsed.member })
  }

  const byId = new Map<string, { line: number; member: BotOrgMember }>()
  for (const entry of members) byId.set(entry.member.id, entry)

  for (const { line, member } of members) {
    if (member.reportsTo === member.id) {
      issues.push({
        code: 'E_BOT_ORG_CYCLE',
        line,
        params: { id: member.id, chain: `${member.id} -> ${member.id}` },
        expected: 'a non-cyclic reporting chain leading to `chief`',
        fix: `change \`reports_to=${member.id}\` to \`reports_to=chief\` or another valid supervisor`,
      })
      continue
    }
    if (member.reportsTo !== CHIEF_BOT_ID && !byId.has(member.reportsTo)) {
      issues.push({
        code: 'E_BOT_ORG_UNKNOWN_SUPERVISOR',
        line,
        params: { id: member.id, supervisor: member.reportsTo },
        expected: '`reports_to` must reference `chief` or another declared bot id in `## 成员与汇报关系`',
        fix: `change \`reports_to=${member.reportsTo}\` to \`reports_to=chief\` or an existing bot id`,
      })
      continue
    }
    // Cycle detection
    const visited = new Set<string>([member.id])
    const chain = [member.id]
    let cur = member.reportsTo
    while (cur && cur !== CHIEF_BOT_ID) {
      chain.push(cur)
      if (visited.has(cur)) {
        issues.push({
          code: 'E_BOT_ORG_CYCLE',
          line,
          params: { id: member.id, chain: chain.join(' -> ') },
          expected: 'an acyclic reporting tree rooted at `chief`',
          fix: `break the reporting cycle (${chain.join(' -> ')}) by pointing one member to \`reports_to=chief\``,
        })
        break
      }
      visited.add(cur)
      const next = byId.get(cur)?.member.reportsTo
      if (!next) break
      cur = next
    }
  }

  return issues
}

/** Parse a `type: bot-org` Markdown document into a structured hierarchy (returns `null` if not a `bot-org` doc). */
export function parseBotOrgDoc(body: string): ParsedBotOrgDoc | null {
  const fm = parseSimpleFrontmatter(body)
  if (!fm) return null
  if (fm.fields.type !== 'bot-org') return null

  const root = fm.fields.root?.replace(/^["']|["']$/g, '').trim() || CHIEF_BOT_ID
  const lines = body.split('\n')
  let inMembers = false
  let inFence = false
  const members: BotOrgMember[] = []
  const seen = new Set<string>()

  for (let i = fm.end + 1; i < lines.length; i++) {
    const raw = lines[i]
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue }
    if (inFence) continue
    const h = raw.match(/^##\s+(.+?)\s*$/)
    if (h) {
      inMembers = isMembersHeading(h[1].replace(TRAIL_MARK_RE, '').trim())
      continue
    }
    if (!inMembers) continue
    const parsed = parseMemberBullet(raw, i + 1)
    if (parsed?.member && !seen.has(parsed.member.id)) {
      seen.add(parsed.member.id)
      members.push(parsed.member)
    }
  }

  return { root: root === CHIEF_BOT_ID ? CHIEF_BOT_ID : CHIEF_BOT_ID, members }
}

/** Check whether `ancestorId` is an ancestor (direct or indirect supervisor) of `descendantId`. */
export function isOrgAncestor(members: readonly BotOrgMember[], ancestorId: string, descendantId: string): boolean {
  if (!ancestorId || !descendantId || ancestorId === descendantId) return false
  if (ancestorId === CHIEF_BOT_ID) return true
  const byId = new Map(members.map((m) => [m.id, m]))
  const visited = new Set<string>([descendantId])
  let cur = byId.get(descendantId)?.reportsTo
  while (cur && cur !== CHIEF_BOT_ID) {
    if (cur === ancestorId) return true
    if (visited.has(cur)) return false
    visited.add(cur)
    cur = byId.get(cur)?.reportsTo
  }
  return false
}

/** Resolve the direct supervisor id of `botId` (`chief` when unknown, missing, or cyclic; `null` for `chief` itself). */
export function resolveOrgSupervisor(members: readonly BotOrgMember[], botId: string): string | null {
  const id = botId.trim()
  if (!id || id === CHIEF_BOT_ID) return null
  const byId = new Map(members.map((m) => [m.id, m]))
  const member = byId.get(id)
  if (!member) return CHIEF_BOT_ID
  const sup = member.reportsTo
  if (!sup || sup === CHIEF_BOT_ID || sup === id) return CHIEF_BOT_ID
  if (!byId.has(sup)) return CHIEF_BOT_ID
  // Verify no cycle back to `id`
  const visited = new Set<string>([id])
  let cur: string | undefined = sup
  while (cur && cur !== CHIEF_BOT_ID) {
    if (visited.has(cur)) return CHIEF_BOT_ID
    visited.add(cur)
    cur = byId.get(cur)?.reportsTo
  }
  return sup
}

/** Return direct subordinates of `supervisorId` (`chief` or another bot id). */
export function listDirectSubordinates(members: readonly BotOrgMember[], supervisorId: string): BotOrgMember[] {
  const target = supervisorId.trim() || CHIEF_BOT_ID
  return members.filter((m) => resolveOrgSupervisor(members, m.id) === target)
}

const KIND_ORDER: Record<BotOrgKind, number> = {
  custom: 0,
  'project-bot': 1,
  monitor: 2,
  reporter: 3,
}

/**
 * Reconcile existing `bots/org.md` member rows with the live runtime bot roster.
 * Preserves existing manual/bot `reports_to` edits whenever the supervisor is still alive and acyclic;
 * defaults newly added bots (or bots whose previous supervisor was removed) to `reports_to=chief`.
 */
export function reconcileBotOrgMembers(
  existingMembers: readonly BotOrgMember[],
  liveBots: readonly LiveBotOrgInput[],
): BotOrgMember[] {
  const existingById = new Map(existingMembers.map((m) => [m.id, m]))
  const liveById = new Map<string, LiveBotOrgInput>()
  for (const bot of liveBots) {
    const id = bot.id.trim()
    if (!id || id === CHIEF_BOT_ID) continue
    liveById.set(id, { ...bot, id })
  }

  const merged: BotOrgMember[] = []
  for (const bot of liveById.values()) {
    const prev = existingById.get(bot.id)
    let reportsTo = prev?.reportsTo || bot.defaultReportsTo || CHIEF_BOT_ID
    if (reportsTo !== CHIEF_BOT_ID && (!liveById.has(reportsTo) || reportsTo === bot.id)) {
      reportsTo = CHIEF_BOT_ID
    }
    const profilePath = prev?.profilePath || botProfilePath(bot.id) || `${BOTS_DIR}/${botDirSegment(bot.id)}/profile`
    const memoryPath = prev?.memoryPath || botMemoryPath(bot.id)
    const note = prev?.note ?? bot.note
    merged.push({
      id: bot.id,
      name: cleanDisplay(bot.name) || bot.id,
      kind: bot.kind,
      reportsTo,
      ...(bot.projectSlug ? { projectSlug: bot.projectSlug } : {}),
      profilePath,
      memoryPath,
      ...(note ? { note: cleanDisplay(note) } : {}),
    })
  }

  // Break any accidental cycles by falling back offending edges to chief
  const byId = new Map(merged.map((m) => [m.id, m]))
  for (const m of merged) {
    const visited = new Set<string>([m.id])
    let cur = m.reportsTo
    while (cur && cur !== CHIEF_BOT_ID) {
      if (visited.has(cur)) {
        m.reportsTo = CHIEF_BOT_ID
        break
      }
      visited.add(cur)
      cur = byId.get(cur)?.reportsTo ?? CHIEF_BOT_ID
    }
  }

  // Keep existing file order first, then append new bots in deterministic kind + id order
  const prevOrder = new Map(existingMembers.map((m, idx) => [m.id, idx]))
  merged.sort((a, b) => {
    const pa = prevOrder.get(a.id)
    const pb = prevOrder.get(b.id)
    if (pa !== undefined && pb !== undefined) return pa - pb
    if (pa !== undefined) return -1
    if (pb !== undefined) return 1
    const kd = KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    if (kd !== 0) return kd
    return a.id.localeCompare(b.id)
  })
  return merged
}

function extractExtraSections(existingBody: string | undefined): string {
  if (!existingBody) return ''
  const fm = parseSimpleFrontmatter(existingBody)
  const start = fm ? fm.end + 1 : 0
  const lines = existingBody.split('\n').slice(start)
  const extra: string[] = []
  let keep = false
  let inFence = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence
    if (!inFence) {
      const h = line.match(/^##\s+(.+?)\s*$/)
      if (h) {
        const heading = h[1].replace(TRAIL_MARK_RE, '').trim()
        keep = !isRootHeading(heading) && !isMembersHeading(heading)
      }
    }
    if (keep) extra.push(line)
  }
  return extra.join('\n').trim()
}

function formatMemberLine(m: BotOrgMember): string {
  const cols = [
    `\`${m.id}\``,
    cleanDisplay(m.name) || m.id,
    `kind=${m.kind}`,
    ...(m.projectSlug ? [`project=${m.projectSlug}`] : []),
    `reports_to=${m.reportsTo || CHIEF_BOT_ID}`,
    `profile=[[${m.profilePath}]]`,
    `memory=[[${m.memoryPath}]]`,
    ...(m.note ? [`note=${cleanDisplay(m.note)}`] : []),
  ]
  return `- ${cols.join(' | ')}`
}

/** Render a canonical `bots/org.md` document while preserving extra custom `##` sections from `existingBody`. */
export function renderBotOrgDoc(
  members: readonly BotOrgMember[],
  opts: { lang?: Lang; created?: string; updated?: string; existingBody?: string } = {},
): string {
  const lang: Lang = opts.lang ?? 'zh'
  const zh = lang === 'zh'
  const prevFm = opts.existingBody ? parseSimpleFrontmatter(opts.existingBody) : null
  const created = opts.created
    || (prevFm && prevFm.fields.created ? prevFm.fields.created : new Date().toISOString().slice(0, 10))
  const updated = opts.updated || created
  const extra = extractExtraSections(opts.existingBody)

  const memberLines = members.length > 0
    ? members.map(formatMemberLine)
    : [zh ? '_(暂无下级 Bot；新建或接入 Bot 后会自动登记于此，默认 `reports_to=chief`。)_' : '_(No subordinate bots yet; newly created bots are registered here with `reports_to=chief`.)_']

  const lines = zh ? [
    '---',
    'type: bot-org',
    `created: ${created}`,
    `updated: ${updated}`,
    `root: ${CHIEF_BOT_ID}`,
    'summary: Bot 组织架构与汇报关系配置（原生文件工具直接编辑即生效）',
    '---',
    '# Bot 组织架构',
    '',
    `> 平台中仅内置默认 Bot **${CHIEF_BOT_NAME}**（\`${CHIEF_BOT_ID}\`）是总管，所有其他 Bot（项目管家、自定义 Bot，以及单向后台管道角色信息源Bot、简报Bot）默认均向 \`${CHIEF_BOT_ID}\` 汇报。`,
    '> 内置后台角色（`kind=monitor` / `kind=reporter`，即信息源Bot 与简报Bot）由平台管线和日程单向驱动，**不可由总管或其他 Bot 主动发消息或对话**。',
    '> 如需调整汇报关系，直接使用原生文件工具（`edit` / `write`）修改下方成员行的 `reports_to=<上级bot_id>` 即可；不允许替换总管根或形成环路。',
    '',
    '## 总管（根）',
    `- \`${CHIEF_BOT_ID}\` | ${CHIEF_BOT_NAME} | 长期记忆：[[${CHIEF_MEMORY_PATH}]]（内置总管无独立名牌）`,
    '',
    '## 成员与汇报关系',
    ...memberLines,
    '',
  ] : [
    '---',
    'type: bot-org',
    `created: ${created}`,
    `updated: ${updated}`,
    `root: ${CHIEF_BOT_ID}`,
    'summary: Bot organization hierarchy & reporting lines (editable directly via native file tools)',
    '---',
    '# Bot Organization',
    '',
    `> Only the built-in default Bot **${CHIEF_BOT_NAME}** (\`${CHIEF_BOT_ID}\`) is Chief. All other bots (Project Bots, custom bots, and one-way background workers SourceBot & BriefingBot) report to \`${CHIEF_BOT_ID}\` by default.`,
    '> Built-in background workers (`kind=monitor` / `kind=reporter`, i.e., SourceBot & BriefingBot) are driven exclusively by platform pipelines and schedules; Chief and other bots must NEVER initiate chats or dispatch messages to them.',
    '> Edit `reports_to=<supervisor_bot_id>` on any member line below with native file tools (`edit` / `write`) to change reporting lines. Never replace root `chief` or introduce cycles.',
    '',
    '## Chief (root)',
    `- \`${CHIEF_BOT_ID}\` | ${CHIEF_BOT_NAME} | Memory: [[${CHIEF_MEMORY_PATH}]] (Chief has no separate nameplate)`,
    '',
    '## Members & reporting',
    ...memberLines,
    '',
  ]

  if (extra) {
    lines.push(extra, '')
  }
  return lines.join('\n')
}

function kindLabel(kind: BotOrgKind, zh: boolean): string {
  if (kind === 'project-bot') return zh ? '项目管家' : 'Project Bot'
  if (kind === 'monitor') return zh ? '信息源Bot（后台只读）' : 'SourceBot (background read-only)'
  if (kind === 'reporter') return zh ? '简报Bot（定期后台）' : 'BriefingBot (scheduled background)'
  return zh ? '自定义专项 Bot' : 'Custom Specialist Bot'
}

/** Seed a self-maintained nameplate (`bots/<seg>/profile.md`, `type: bot-profile`) for any non-Chief bot. */
export function renderBotProfileDoc(input: {
  id: string
  name: string
  kind: BotOrgKind
  role?: string
  projectSlug?: string
  projectName?: string
  supervisorId?: string
  supervisorName?: string
  created?: string
  lang?: Lang
}): string {
  const zh = (input.lang ?? 'zh') === 'zh'
  const date = input.created || new Date().toISOString().slice(0, 10)
  const displayName = cleanDisplay(input.name) || input.id
  const supId = input.supervisorId || CHIEF_BOT_ID
  const supName = input.supervisorName || (supId === CHIEF_BOT_ID ? CHIEF_BOT_NAME : supId)
  const roleDesc = input.role?.trim()
    || (input.kind === 'project-bot'
      ? (zh
        ? `负责托管项目「${input.projectName || input.projectSlug || displayName}」的进展统筹、待办维护、文档同步与执行派发`
        : `Manages project "${input.projectName || input.projectSlug || displayName}": progress tracking, todos, docs, and execution dispatch`)
      : input.kind === 'monitor'
        ? (zh ? '只读监控外部信息源事件窗口，提炼待办、任务与文档补丁候选并汇报上级' : 'Read-only monitoring of external source windows; extracts todo, task, and doc-patch candidates for supervisor triage')
        : input.kind === 'reporter'
          ? (zh ? '按日程生成早报、晚报、日报、周报与月报并归档复盘，随后向上级交付简报' : 'Generates scheduled briefings, daily digests, and weekly/monthly reviews, archiving docs and handing off summaries to supervisor')
          : (zh ? `作为「${displayName}」协助处理本领域专项事务（请由本 Bot 根据实际职责持续完善）` : `Specialist assistant "${displayName}" (update this nameplate as responsibilities evolve)`))

  const summary = roleDesc.replace(/\s+/g, ' ').slice(0, 120)
  const capabilities = input.kind === 'project-bot'
    ? (zh
      ? [
        `- 统筹项目 \`${input.projectSlug || displayName}\` 下的需求拆分、执行会话派发与进度跟踪`,
        '- 维护项目主文档、配置文档（`config.md`）、日志与决策记录',
        '- 承接上级转派的该项目任务，越界或跨项目事项升级给上级',
      ]
      : [
        `- Coordinate task breakdown, execution dispatch, and progress for project \`${input.projectSlug || displayName}\``,
        '- Maintain project overview, `config.md`, logs, and decision records',
        '- Handle delegated work within project scope and escalate cross-project blockers to supervisor',
      ])
    : input.kind === 'monitor'
      ? (zh
        ? [
          '- 消费外部消息源窗口并结合文档库上下文判断用户相关性',
          '- 输出带证据引用的 `doc_patch` / `todo` / `task` 候选（严格只读，不直接改写文档）',
        ]
        : [
          '- Inspect external source event windows against Vault context for user relevance',
          '- Emit evidence-backed `doc_patch` / `todo` / `task` candidates (strictly read-only)',
        ])
      : input.kind === 'reporter'
        ? (zh
          ? [
            '- 生成早报/晚报/日报/周复盘/月复盘并写入对应日记与复盘文档',
            '- 通过 `report_deliver` 向上级交付简明可读的汇报摘要',
          ]
          : [
            '- Generate morning/evening briefs, daily digests, and weekly/monthly reviews in `journal/`',
            '- Deliver concise briefings to supervisor via `report_deliver`',
          ])
        : (zh
          ? [
            `- 围绕「${roleDesc}」承接专项问答、分析与执行委派`,
            '- （请本 Bot 在明确具体分工后，直接用原生文件工具补充擅长场景、输入格式与交付标准）',
          ]
          : [
            `- Handle specialist requests around: ${roleDesc}`,
            '- (Update with concrete task types, expected inputs, and deliverables using native file tools)',
          ])

  return (zh ? [
    '---',
    'type: bot-profile',
    `bot_id: ${input.id}`,
    `bot_name: ${displayName}`,
    `kind: ${input.kind}`,
    ...(input.projectSlug ? [`project: ${input.projectSlug}`] : []),
    `created: ${date}`,
    `updated: ${date}`,
    `summary: ${summary}`,
    '---',
    `# ${displayName} · 名牌`,
    '',
    `> 本文件是 **${displayName}**（\`${input.id}\`）自维护的名牌，帮助自己明确职责，也让总管（${CHIEF_BOT_NAME}）和上级知道可以派发哪些任务。职责变化时请本 Bot 直接编辑更新（同时同步 frontmatter 的 \`summary\`）。`,
    '',
    '## 职责与定位',
    `- 身份：${displayName}（\`${input.id}\`，类型：${kindLabel(input.kind, true)}）`,
    `- 默认汇报上级：\`${supId}\`（${supName}，以 [[${BOT_ORG_PATH}]] 为准）`,
    ...(input.projectSlug ? [`- 归属项目：[[projects/${input.projectSlug}]]`] : []),
    `- 核心职责：${roleDesc}`,
    '',
    '## 擅长与可承接的任务',
    ...capabilities,
    '',
    '## 协作边界与说明',
    ...(input.kind === 'monitor' || input.kind === 'reporter'
      ? [
        '- 本角色属于内置单向后台管道 Bot，仅由平台管线/日程触发并单向上报，不接受总管或其他 Bot 主动发消息或派活。',
      ]
      : [
        `- 仅在自身职责范围内处理任务；超出边界或需跨 Bot 协调的事项，汇报给当前上级（默认 \`${CHIEF_BOT_ID}\` / ${CHIEF_BOT_NAME}）。`,
      ]),
    `- 专属长期要求记入 [[${botMemoryPath(input.id)}]]；全局共性用户信息记入 [[memory]]。`,
    '',
  ] : [
    '---',
    'type: bot-profile',
    `bot_id: ${input.id}`,
    `bot_name: ${displayName}`,
    `kind: ${input.kind}`,
    ...(input.projectSlug ? [`project: ${input.projectSlug}`] : []),
    `created: ${date}`,
    `updated: ${date}`,
    `summary: ${summary}`,
    '---',
    `# ${displayName} · Nameplate`,
    '',
    `> Self-maintained nameplate for **${displayName}** (\`${input.id}\`). Keep this file (and frontmatter \`summary\`) up to date so Chief (${CHIEF_BOT_NAME}) and supervisors know what tasks to delegate here.`,
    '',
    '## Role & scope',
    `- Identity: ${displayName} (\`${input.id}\`, kind: ${kindLabel(input.kind, false)})`,
    `- Reporting supervisor: \`${supId}\` (${supName}; source of truth: [[${BOT_ORG_PATH}]])`,
    ...(input.projectSlug ? [`- Project: [[projects/${input.projectSlug}]]`] : []),
    `- Core responsibility: ${roleDesc}`,
    '',
    '## Capabilities & tasks',
    ...capabilities,
    '',
    '## Collaboration notes',
    ...(input.kind === 'monitor' || input.kind === 'reporter'
      ? [
        '- Built-in one-way background pipeline worker: triggered exclusively by platform pipelines/schedules; Chief and other bots must not message or dispatch tasks to it.',
      ]
      : [
        `- Stay within scope; escalate out-of-scope or cross-team work to your configured supervisor (default \`${CHIEF_BOT_ID}\` / ${CHIEF_BOT_NAME}).`,
      ]),
    `- Record bot-specific standing rules in [[${botMemoryPath(input.id)}]]; keep shared user context in [[memory]].`,
    '',
  ]).join('\n')
}

/** Seed a per-bot long-term memory document (`bots/<seg>/memory.md`, `type: bot-memory`), for EVERY bot including Chief. */
export function renderBotMemoryDoc(input: {
  id: string
  name: string
  isChief?: boolean
  created?: string
  lang?: Lang
}): string {
  const zh = (input.lang ?? 'zh') === 'zh'
  const date = input.created || new Date().toISOString().slice(0, 10)
  const isChief = input.isChief === true || input.id === CHIEF_BOT_ID
  const displayName = cleanDisplay(input.name) || (isChief ? CHIEF_BOT_NAME : input.id)
  const botId = isChief ? CHIEF_BOT_ID : input.id

  return (zh ? [
    '---',
    'type: bot-memory',
    `bot_id: ${botId}`,
    `bot_name: ${displayName}`,
    `created: ${date}`,
    `updated: ${date}`,
    `summary: ${displayName} 的专属长期记忆（仅存本 Bot 的长期非共性要求与经验）`,
    '---',
    `# ${displayName} · 长期记忆`,
    '',
    isChief
      ? '> 本文件是内置总管 **Anywhere**（`chief`）的专属长期记忆：用于记录用户对总管本人的长期调度规则、汇报口径、委派偏好与专属约定。全局共性的用户背景、专有术语与文档库全景地图仍在根目录 [[memory]]。'
      : `> 本文件是 **${displayName}**（\`${botId}\`）的专属长期记忆：用于记录用户对本 Bot 的长期非共性要求、专属工作偏好、输出规范与踩坑经验。全局共性的用户背景与文档库地图在根目录 [[memory]]，不要把本 Bot 专属要求混入根目录。`,
    '',
    '## 专属长期要求',
    '- （记录用户对本 Bot 提出的长期行为约束、口径要求或固定规则）',
    '',
    '## 常用工作偏好与经验',
    '- （记录本 Bot 沉淀的可复用工作习惯、常用参考路径与避坑经验）',
    '',
  ] : [
    '---',
    'type: bot-memory',
    `bot_id: ${botId}`,
    `bot_name: ${displayName}`,
    `created: ${date}`,
    `updated: ${date}`,
    `summary: Dedicated long-term memory for ${displayName} (bot-specific standing rules & lessons)`,
    '---',
    `# ${displayName} · Long-Term Memory`,
    '',
    isChief
      ? '> Dedicated long-term memory for built-in Chief **Anywhere** (`chief`): store Chief-specific delegation rules, briefing style, and scheduling preferences here. Shared user background, acronyms, and Vault atlas live in root [[memory]].'
      : `> Dedicated long-term memory for **${displayName}** (\`${botId}\`): store bot-specific standing instructions, formatting rules, and reusable lessons here. Shared user context and the Vault atlas live in root [[memory]].`,
    '',
    '## Standing instructions',
    '- (Record long-term rules, output conventions, and constraints specific to this bot)',
    '',
    '## Preferences & lessons',
    '- (Record reusable workflows, reference paths, and lessons learned by this bot)',
    '',
  ]).join('\n')
}

/** Seed `bots/AGENTS.md` explaining native-tool editing of `bots/org.md`, nameplates, and per-bot memory. */
export function renderBotsGuideDoc(lang: Lang = 'zh', created = '2026-12-01'): string {
  const zh = lang === 'zh'
  return (zh ? [
    '---',
    'type: guide',
    `created: ${created}`,
    '---',
    '# bots/AGENTS.md · Bot 组织架构、名牌与长期记忆规则',
    '',
    '> 读写 `bots/` 下任意文件前先完整读完本规则。所有变更均使用原生文件工具（`read` / `write` / `edit` / `apply_patch`），无需额外专用工具。',
    '',
    '## 文件布局',
    '- `bots/org.md`（`type: bot-org`）：全局 Bot 组织架构与汇报关系配置。内置默认 Bot **Anywhere**（`chief`）永远是唯一总管（根）。',
    '- `bots/<bot_id>/profile.md`（`type: bot-profile`）：除总管外每个 Bot 的自维护**名牌**。由各 Bot 自己持续维护，说明自身职责、擅长领域与可承接的任务，便于总管与上级准确派活。总管不设名牌。',
    '- `bots/<bot_id>/memory.md`（`type: bot-memory`）：**每个 Bot（含总管 `bots/chief/memory.md`）**各自的专属长期记忆文件。只记录针对该 Bot 的长期非共性要求与经验；全局共性背景、术语与文档地图仍放在根目录 `memory.md`。',
    '',
    '## 修改 `bots/org.md` 的硬性规则',
    '- `frontmatter.root` 必须固定为 `chief`，不得替换总管，也不得把 `chief` 写入 `## 成员与汇报关系`（`E_BOT_ORG_ROOT`）。',
    '- 每行成员格式：``- `<bot_id>` | <显示名> | kind=<custom|project-bot|monitor|reporter> | reports_to=<上级id> | profile=[[bots/<id>/profile]] | memory=[[bots/<id>/memory]]``（`E_BOT_ORG_FORMAT`）。',
    '- `reports_to` 必须是 `chief` 或文件中已声明的其他 `bot_id`（`E_BOT_ORG_UNKNOWN_SUPERVISOR`），禁止重复 id（`E_BOT_ORG_DUP`）与自汇报/环路（`E_BOT_ORG_CYCLE`）。',
    '- 修改 `reports_to` 后即刻生效：对应 Bot 的汇报、升级与通知会自动路由到新的上级。',
    '',
    '## 维护名牌与个人记忆的规则',
    '- 非总管 Bot 应主动维护自己的 `bots/<自己id>/profile.md`（并保持 frontmatter `summary` 精炼准确），不要越权篡改其他 Bot 的名牌或记忆（除非用户明确要求或上级统筹整理）。',
    '- 当用户对某个 Bot 提出长期且仅适用于该 Bot 的要求时，该 Bot 应及时记入自己的 `bots/<自己id>/memory.md`，不要塞进根目录 `memory.md`。',
    '',
  ] : [
    '---',
    'type: guide',
    `created: ${created}`,
    '---',
    '# bots/AGENTS.md · Bot Organization, Nameplates & Memory Rules',
    '',
    '> Read this guide before editing anything under `bots/`. Use native file tools (`read` / `write` / `edit` / `apply_patch`); no special tools are needed.',
    '',
    '## Layout',
    '- `bots/org.md` (`type: bot-org`): File-based reporting hierarchy. Built-in default Bot **Anywhere** (`chief`) is always the sole root Chief.',
    '- `bots/<bot_id>/profile.md` (`type: bot-profile`): Self-maintained **nameplate** for every bot except Chief. Describes role, strengths, and delegatable tasks so Chief and supervisors can dispatch accurately. Chief has no nameplate.',
    '- `bots/<bot_id>/memory.md` (`type: bot-memory`): Dedicated **long-term memory** for EVERY bot (including `bots/chief/memory.md`). Store bot-specific standing rules and lessons here; keep shared user context in root `memory.md`.',
    '',
    '## Editing `bots/org.md`',
    '- Keep `frontmatter.root: chief` and never place `chief` inside `## Members & reporting` (`E_BOT_ORG_ROOT`).',
    '- Member row syntax: ``- `<bot_id>` | <name> | kind=<custom|project-bot|monitor|reporter> | reports_to=<supervisor_id> | profile=[[bots/<id>/profile]] | memory=[[bots/<id>/memory]]`` (`E_BOT_ORG_FORMAT`).',
    '- `reports_to` must be `chief` or another declared bot id (`E_BOT_ORG_UNKNOWN_SUPERVISOR`); duplicate ids (`E_BOT_ORG_DUP`) and cycles (`E_BOT_ORG_CYCLE`) are rejected.',
    '- Reporting changes take effect immediately for escalations, handoffs, and notices.',
    '',
    '## Nameplates & bot memory',
    '- Each non-Chief bot maintains its own `bots/<self>/profile.md` (keeping frontmatter `summary` concise and accurate).',
    '- Record long-term bot-specific instructions in `bots/<self>/memory.md`, keeping root `memory.md` for global user context.',
    '',
  ]).join('\n')
}

/** Extract concise role & capability info from a `bots/<seg>/profile.md` body for Chief's team overview. */
export function extractBotProfileSummary(body: string | undefined): {
  summary?: string
  roleLines: string[]
  capabilityLines: string[]
} {
  if (!body) return { roleLines: [], capabilityLines: [] }
  const fm = parseSimpleFrontmatter(body)
  const fmSummary = fm && fm.fields.summary
    ? fm.fields.summary.replace(/^["']|["']$/g, '').trim()
    : undefined
  const bodyStart = fm ? fm.end + 1 : 0
  const lines = body.split('\n').slice(bodyStart)
  let section: 'role' | 'cap' | 'other' = 'other'
  const roleLines: string[] = []
  const capabilityLines: string[] = []
  let inFence = false

  for (const raw of lines) {
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue }
    if (inFence) continue
    const h = raw.match(/^##\s+(.+?)\s*$/)
    if (h) {
      const title = h[1].replace(TRAIL_MARK_RE, '').trim().toLowerCase()
      if (title === '职责与定位' || title === 'role & scope' || title === '职责') section = 'role'
      else if (title === '擅长与可承接的任务' || title === 'capabilities & tasks' || title === '可承接的任务' || title === '能力与范围') section = 'cap'
      else section = 'other'
      continue
    }
    const cleaned = raw.replace(TRAIL_MARK_RE, '').trim()
    if (!cleaned || PLACEHOLDER_ITEM_RE.test(cleaned)) continue
    const m = cleaned.match(/^[-*]\s+(.+)$/)
    if (!m) continue
    const text = m[1].trim()
    if (!text || /^[(（]/.test(text)) continue
    if (section === 'role' && roleLines.length < 4) roleLines.push(text)
    else if (section === 'cap' && capabilityLines.length < 4) capabilityLines.push(text)
  }

  const coreRole = roleLines.find((l) => /^(?:核心职责|core responsibility)\s*[：:]/i.test(l))
    ?.replace(/^(?:核心职责|core responsibility)\s*[：:]\s*/i, '')
    .trim()
  const summary = fmSummary || coreRole || capabilityLines[0] || roleLines[0]
  return { ...(summary ? { summary } : {}), roleLines, capabilityLines }
}
