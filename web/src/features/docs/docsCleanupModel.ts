/**
 * E4 Existing Messy Docs Cleanup Flow — Pure Scanner, Grouping, Transform & Persistent 7-Day Undo History.
 *
 * Scans currently loaded Vault documents and classifies suggestions into 3 checkable groups:
 *   1. `fold_agent_system`: 仅折叠入「Agent 与系统」区（标 `audience: agent`，不移动文件）
 *   2. `archive_stale_logs`: 归档/折叠过期过程流水日志（标 `status: archived` + `audience: agent`）
 *   3. `merge_duplicates`: 疑似重复文档合并/整理建议（非破坏性标记指向主文档，保留原文）
 *
 * Pure, React-free so unit tests can verify scanning, transforms, atomic write deduplication, and 7-day undo history.
 */
import type { DocNode } from '../../data/types'
import { classifyDocDisplayTier, isProjectLogDoc } from '../../pages/docs/docsLayering'
import { isHtmlDocPath } from '../../pages/docs/docMedia'
import { parseFrontmatter, validate } from '../../pages/docs/validate'

export const CLEANUP_MAX_BATCH = 200

export type CleanupGroupId = 'fold_agent_system' | 'archive_stale_logs' | 'merge_duplicates'

export interface CleanupDocInput {
  path: string
  title: string
  type: string
  zone: DocNode['zone']
  body: string
  updatedAt?: string
}

export interface CleanupSuggestion {
  id: string
  group: CleanupGroupId
  path: string
  title: string
  type: string
  reasonKey: string
  reasonParams?: Record<string, string | number>
  /** Target primary document path for duplicate consolidation suggestions. */
  primaryPath?: string
  primaryTitle?: string
  /** Non-destructive transformed body ready to commit. */
  nextBody: string
  /** Whether checked by default in the modal. */
  defaultSelected: boolean
  /** True when `validate(nextBody)` detects pre-existing blocking E_* errors in the source document. */
  hasPreexistingIssues?: boolean
  /** First blocking validation issue detected on `nextBody`, if any. */
  firstIssue?: { code: string; line: number; params: Record<string, string | number> }
}

export interface CleanupGroup {
  id: CleanupGroupId
  items: CleanupSuggestion[]
}

export interface CleanupScanResult {
  groups: CleanupGroup[]
  totalCount: number
}

export interface CleanupBatchRecord {
  id: string
  changesetId: string
  appliedAt: number
  expiresAt: number
  itemCount: number
  counts: Record<CleanupGroupId, number>
  paths: string[]
  /** Fallback snapshots for non-live/demo mode so 7-day undo works without a hub too. */
  localSnapshots?: Record<string, string>
  undoneAt?: number
}

export const CLEANUP_HISTORY_KEY = 'aa.docs.cleanupHistory.v1'
export const CLEANUP_UNDO_TTL_MS = 7 * 24 * 60 * 60 * 1000
const STALE_LOG_DAYS = 30

const AGENT_ARTIFACT_PATH_RE = /(?:^|\/)(?:handoffs?|prompts?|scratch|tmp|temp|debug|traces?|agent[-_]|bot[-_]|context[-_]|dispatch[-_]|worklog|session[-_]|brief[-_]raw|report[-_]raw)/i
const LOG_NAME_RE = /(?:^|[-_/\s])(?:logs?|progress|runlog|changelog|worklog|流水|过程日志|进展日志|执行记录|运行日志)(?:$|[-_/\s\d])/i
const RAW_INTERNAL_REF_RE = /(?:\b(?:ses|tk|acc)_[a-z0-9_-]{4,}\b|\/Users\/[^\s)'"`]+|\/home\/[^\s)'"`]+)/gi
const DATED_LOG_ENTRY_RE = /^(?:#{2,4}\s+|[-*]\s+)(?:\*\*)?20\d{2}-\d{2}-\d{2}\b/gm
const TODO_DETAIL_HINT_RE = /^>\s*(?:所属待办清单|Parent list)[：:]/m
const COPY_SUFFIX_RE = /(?:\s*(?:副本|copy|bak|old|backup|draft|\(\d+\)|（\d+）|[-_]\d+))+$/i

function isGuidePath(path: string): boolean {
  return path === 'AGENTS.md' || path.endsWith('/AGENTS.md') || path === '_module.md' || path.endsWith('/_module.md')
}

/** Update or insert a single frontmatter scalar field while stripping UTF-8 BOM and preserving line endings. */
export function setFrontmatterScalar(body: string, key: string, value: string, fallbackDate = '2026-01-01'): string {
  const clean = body.replace(/^\uFEFF/, '')
  const eol = clean.includes('\r\n') ? '\r\n' : '\n'
  const lines = clean.replace(/\r\n?/g, '\n').split('\n')
  if (lines[0]?.trim() !== '---') {
    return ['---', 'type: note', `created: ${fallbackDate}`, `${key}: ${value}`, '---', ...lines].join(eol)
  }
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === '---') { end = i; break }
  }
  if (end < 0) return clean
  const keyRe = new RegExp(`^${key}\\s*:`, 'i')
  const idx = lines.slice(1, end).findIndex((l) => keyRe.test(l))
  if (idx >= 0) {
    lines[1 + idx] = `${key}: ${value}`
  } else {
    lines.splice(end, 0, `${key}: ${value}`)
  }
  return lines.join(eol)
}

/** Insert a non-destructive info callout right below the leading H1 (or frontmatter) if not already present. */
function prependMergeBanner(body: string, primaryPath: string, primaryTitle: string): string {
  const marker = `[[${primaryPath}]]`
  if (body.includes(marker) && body.includes('[!info]')) return body
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const fm = parseFrontmatter(body)
  let insertAt = fm && 'end' in fm ? fm.end + 1 : 0
  for (let i = insertAt; i < Math.min(lines.length, insertAt + 5); i++) {
    const t = lines[i]!.trim()
    if (!t) continue
    if (/^#\s+/.test(t)) { insertAt = i + 1; break }
    break
  }
  const banner = [
    '',
    `> [!info] 已合并整理至 [[${primaryPath}|${primaryTitle}]]`,
    `> 此文档已标记为历史副本并折叠至「Agent 与系统」区，原始内容完整保留。`,
    '',
  ]
  lines.splice(insertAt, 0, ...banner)
  return lines.join(eol)
}

function parseDocTimestampMs(doc: CleanupDocInput, fmFields: Record<string, string>): number | null {
  if (doc.updatedAt) {
    const t = Date.parse(doc.updatedAt)
    if (Number.isFinite(t)) return t
  }
  const rawDate = fmFields.updated || fmFields.created
  if (rawDate && /^\d{4}-\d{2}-\d{2}/.test(rawDate.trim())) {
    const t = Date.parse(rawDate.trim().slice(0, 10))
    if (Number.isFinite(t)) return t
  }
  return null
}

function normalizeDuplicateKey(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(COPY_SUFFIX_RE, '')
    .replace(/[\s\-_./·•:：()（）\[\]【】]+/g, ' ')
    .trim()
    .toLowerCase()
  return cleaned
}

function baseSlugOf(path: string): string {
  const parts = path.trim().replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  const last = (parts[parts.length - 1] ?? '').replace(/\.md$/i, '')
  if ((last.toLowerCase() === 'index' || last.toLowerCase() === 'readme') && parts.length >= 2) {
    return parts[parts.length - 2]!
  }
  return last
}

function attachValidationPrecheck(item: CleanupSuggestion): CleanupSuggestion {
  const errs = validate(item.nextBody)
  if (errs.length === 0) return item
  const first = errs[0]!
  return {
    ...item,
    defaultSelected: false,
    hasPreexistingIssues: true,
    firstIssue: { code: first.code, line: first.line, params: first.params },
  }
}

function primaryPriorityScore(doc: CleanupDocInput): number {
  let score = 0
  if (doc.path.startsWith('projects/')) score += 40
  else if (doc.path.startsWith('knowledge/') || doc.path.startsWith('people/') || doc.path.startsWith('life/')) score += 30
  else if (doc.path.startsWith('inbox/')) score -= 20
  if (doc.type === 'project' || doc.type === 'person' || doc.type === 'paper' || doc.type === 'area') score += 25
  if (COPY_SUFFIX_RE.test(doc.title) || COPY_SUFFIX_RE.test(baseSlugOf(doc.path))) score -= 35
  score += Math.min(30, Math.floor(doc.body.length / 200))
  return score
}

/**
 * Scan loaded Vault documents and build the 3 checkable E4 cleanup suggestion groups.
 * Every document appears in at most one group so single-changeset batch commit has zero path collisions.
 */
export function scanVaultForCleanup(
  docs: readonly CleanupDocInput[],
  nowMs: number = Date.now(),
): CleanupScanResult {
  const foldItems: CleanupSuggestion[] = []
  const archiveItems: CleanupSuggestion[] = []
  const dupItems: CleanupSuggestion[] = []
  const claimed = new Set<string>()
  const todayIso = new Date(nowMs).toISOString().slice(0, 10)

  const eligible: { doc: CleanupDocInput; fm: Record<string, string>; bodyNoFm: string; tier: ReturnType<typeof classifyDocDisplayTier> }[] = []

  for (const doc of docs) {
    if (!doc.path || doc.zone === 'system' || doc.zone === 'sealed') continue
    if (isGuidePath(doc.path) || isHtmlDocPath(doc.path)) continue
    const tier = classifyDocDisplayTier({ path: doc.path, type: doc.type, body: doc.body, zone: doc.zone })
    if (tier === 'agent_system' || tier === 'ai_memory') continue
    const parsedFm = parseFrontmatter(doc.body)
    const fm = parsedFm && 'fields' in parsedFm ? parsedFm.fields : {}
    const startLine = parsedFm && 'end' in parsedFm ? parsedFm.end + 1 : 0
    const bodyNoFm = doc.body.replace(/\r\n?/g, '\n').split('\n').slice(startLine).join('\n')
    eligible.push({ doc, fm, bodyNoFm, tier })
  }

  // Group 1: Fold machine/agent working artifacts into 「Agent 与系统」 (set `audience: agent`, no file move)
  for (const entry of eligible) {
    const { doc, fm, bodyNoFm } = entry
    if (claimed.has(doc.path)) continue
    if (doc.type === 'daily' || doc.type === 'review-week' || doc.type === 'review-month' || doc.type === 'calendar' || doc.type === 'project') continue

    let reasonKey: string | null = null
    let reasonParams: Record<string, string | number> | undefined

    if (AGENT_ARTIFACT_PATH_RE.test(doc.path)) {
      reasonKey = 'docs.cleanup.reason.agentPath'
    } else if (TODO_DETAIL_HINT_RE.test(bodyNoFm)) {
      reasonKey = 'docs.cleanup.reason.todoDetail'
    } else if (doc.type === 'note') {
      const internalHits = bodyNoFm.match(RAW_INTERNAL_REF_RE)
      if (internalHits && internalHits.length >= 2) {
        reasonKey = 'docs.cleanup.reason.internalRefs'
        reasonParams = { n: internalHits.length }
      } else if (fm.source === 'agent' || fm.generated === 'true' || fm.by === 'agent') {
        reasonKey = 'docs.cleanup.reason.agentGenerated'
      }
    }

    if (reasonKey) {
      const nextBody = setFrontmatterScalar(doc.body, 'audience', 'agent', todayIso)
      if (nextBody !== doc.body) {
        claimed.add(doc.path)
        foldItems.push(attachValidationPrecheck({
          id: `fold:${doc.path}`,
          group: 'fold_agent_system',
          path: doc.path,
          title: doc.title,
          type: doc.type,
          reasonKey,
          ...(reasonParams ? { reasonParams } : {}),
          nextBody,
          defaultSelected: true,
        }))
      }
    }
  }

  // Group 2: Archive/fold stale process/progress logs
  const staleCutoffMs = nowMs - STALE_LOG_DAYS * 24 * 60 * 60 * 1000
  for (const entry of eligible) {
    const { doc, fm, bodyNoFm } = entry
    if (claimed.has(doc.path)) continue
    if (fm.status === 'archived') continue
    if (doc.type === 'daily' || doc.type === 'review-week' || doc.type === 'review-month' || doc.type === 'calendar') continue

    const isProjLog = isProjectLogDoc(doc.path, doc.type)
    const looksLikeLog = isProjLog || LOG_NAME_RE.test(doc.path) || LOG_NAME_RE.test(doc.title)
    const datedBullets = bodyNoFm.match(DATED_LOG_ENTRY_RE)?.length ?? 0
    const ts = parseDocTimestampMs(doc, fm)
    const isStale = ts !== null && ts < staleCutoffMs
    // Active (non-stale) project-log docs are already folded at the bottom of the project page — never archive or tag audience: agent unless genuinely stale.
    const isLongNonProjLog = !isProjLog && looksLikeLog && (bodyNoFm.length >= 2400 || datedBullets >= 6)

    if ((looksLikeLog && isStale) || isLongNonProjLog || (!isProjLog && datedBullets >= 8 && isStale)) {
      let nextBody = setFrontmatterScalar(doc.body, 'status', 'archived', todayIso)
      nextBody = setFrontmatterScalar(nextBody, 'audience', 'agent', todayIso)
      if (nextBody !== doc.body) {
        claimed.add(doc.path)
        const days = ts !== null ? Math.max(1, Math.floor((nowMs - ts) / (24 * 60 * 60 * 1000))) : STALE_LOG_DAYS
        archiveItems.push(attachValidationPrecheck({
          id: `archive:${doc.path}`,
          group: 'archive_stale_logs',
          path: doc.path,
          title: doc.title,
          type: doc.type,
          reasonKey: isStale ? 'docs.cleanup.reason.staleLog' : 'docs.cleanup.reason.longLog',
          reasonParams: isStale ? { days } : { n: datedBullets || Math.round(bodyNoFm.length / 100) },
          nextBody,
          defaultSelected: isStale,
        }))
      }
    }
  }

  // Group 3: Suspected duplicate documents (title or slug collision across main human docs)
  const dupBuckets = new Map<string, CleanupDocInput[]>()
  for (const entry of eligible) {
    const { doc, fm } = entry
    if (claimed.has(doc.path) || fm.status === 'archived' || entry.tier !== 'main') continue
    if (doc.type === 'daily' || doc.type === 'review-week' || doc.type === 'review-month' || doc.type === 'calendar') continue
    const titleKey = normalizeDuplicateKey(doc.title)
    const slugKey = normalizeDuplicateKey(baseSlugOf(doc.path))
    const key = titleKey.length >= 2 ? `t:${titleKey}` : (slugKey.length >= 4 ? `s:${slugKey}` : '')
    if (!key) continue
    const list = dupBuckets.get(key) ?? []
    list.push(doc)
    dupBuckets.set(key, list)
  }

  for (const cluster of dupBuckets.values()) {
    if (cluster.length < 2) continue
    const sorted = [...cluster].sort((a, b) => primaryPriorityScore(b) - primaryPriorityScore(a) || a.path.localeCompare(b.path))
    const primary = sorted[0]!
    for (const dup of sorted.slice(1)) {
      if (claimed.has(dup.path)) continue
      let nextBody = setFrontmatterScalar(dup.body, 'status', 'archived', todayIso)
      nextBody = setFrontmatterScalar(nextBody, 'audience', 'agent', todayIso)
      nextBody = setFrontmatterScalar(nextBody, 'merged_into', primary.path, todayIso)
      nextBody = prependMergeBanner(nextBody, primary.path, primary.title)
      if (nextBody !== dup.body) {
        claimed.add(dup.path)
        dupItems.push(attachValidationPrecheck({
          id: `dup:${dup.path}`,
          group: 'merge_duplicates',
          path: dup.path,
          title: dup.title,
          type: dup.type,
          reasonKey: 'docs.cleanup.reason.duplicate',
          reasonParams: { primary: primary.title, path: primary.path },
          primaryPath: primary.path,
          primaryTitle: primary.title,
          nextBody,
          defaultSelected: false, // Safer default: let user explicitly opt in to duplicate consolidation
        }))
      }
    }
  }

  const groups: CleanupGroup[] = [
    { id: 'fold_agent_system', items: foldItems },
    { id: 'archive_stale_logs', items: archiveItems },
    { id: 'merge_duplicates', items: dupItems },
  ]
  return {
    groups,
    totalCount: foldItems.length + archiveItems.length + dupItems.length,
  }
}

/** Deduplicate selected suggestions into a single atomic batch of `{ path, body }` writes (excluding pre-existing invalid docs). */
export function buildCleanupCommitWrites(selected: readonly CleanupSuggestion[]): { path: string; body: string }[] {
  const seen = new Set<string>()
  const writes: { path: string; body: string }[] = []
  for (const item of selected) {
    if (item.hasPreexistingIssues) continue
    if (seen.has(item.path)) continue
    if (validate(item.nextBody).length > 0) continue
    seen.add(item.path)
    writes.push({ path: item.path, body: item.nextBody })
  }
  return writes
}

/** Split large write lists into sequential chunks respecting server `MAX_BATCH` (200). */
export function chunkCleanupWrites<T>(writes: readonly T[], maxBatch = CLEANUP_MAX_BATCH): T[][] {
  const limit = Math.max(1, Math.floor(maxBatch))
  const chunks: T[][] = []
  for (let i = 0; i < writes.length; i += limit) {
    chunks.push(writes.slice(i, i + limit))
  }
  return chunks
}

/**
 * Format a failed `/api/v1/docs/commit` response cleanly, surfacing the offending document `path`,
 * issue `code`, and `line` from `json.issues` instead of bare `E_DOC_INVALID`.
 */
export function formatCleanupCommitError(
  json: unknown,
  status: number,
  t?: (key: string, params?: Record<string, string | number>) => string,
): string {
  const o = json && typeof json === 'object' ? (json as Record<string, unknown>) : null
  const code = typeof o?.code === 'string' && o.code ? o.code : `HTTP_${status}`
  const rawIssues = Array.isArray(o?.issues) ? o.issues : []
  for (const entry of rawIssues) {
    if (!entry || typeof entry !== 'object') continue
    const path = typeof (entry as { path?: unknown }).path === 'string' ? (entry as { path: string }).path : ''
    const innerList = Array.isArray((entry as { issues?: unknown }).issues)
      ? ((entry as { issues: unknown[] }).issues)
      : []
    const first = innerList[0] as { code?: unknown; line?: unknown; params?: Record<string, string | number> } | undefined
    if (first && typeof first.code === 'string') {
      const line = typeof first.line === 'number' ? first.line : 1
      const key = `docs.err.${first.code}.msg`
      const translated = t ? t(key, first.params) : key
      const label = translated !== key ? `${translated} (${first.code})` : first.code
      return path ? `${path}:${line} — ${label}` : `${code} (${label}, L${line})`
    }
    if (path) return `${code}: ${path}`
  }
  if (typeof o?.message === 'string' && o.message.trim()) return o.message.trim()
  return code
}

/* ============================== Persistent 7-day undo history ============================== */
interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function getStorage(custom?: StorageLike): StorageLike | null {
  if (custom) return custom
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function loadCleanupHistory(nowMs: number = Date.now(), storage?: StorageLike): CleanupBatchRecord[] {
  const st = getStorage(storage)
  if (!st) return []
  try {
    const raw = JSON.parse(st.getItem(CLEANUP_HISTORY_KEY) || '[]') as unknown
    if (!Array.isArray(raw)) return []
    const valid = raw.filter((r): r is CleanupBatchRecord =>
      Boolean(
        r
        && typeof r === 'object'
        && typeof (r as CleanupBatchRecord).id === 'string'
        && typeof (r as CleanupBatchRecord).changesetId === 'string'
        && typeof (r as CleanupBatchRecord).appliedAt === 'number'
        && typeof (r as CleanupBatchRecord).expiresAt === 'number'
        && (r as CleanupBatchRecord).expiresAt > nowMs,
      ),
    )
    if (valid.length !== raw.length) {
      st.setItem(CLEANUP_HISTORY_KEY, JSON.stringify(valid))
    }
    return valid.sort((a, b) => b.appliedAt - a.appliedAt)
  } catch {
    return []
  }
}

export function recordCleanupBatch(
  input: Omit<CleanupBatchRecord, 'expiresAt'> & { expiresAt?: number },
  storage?: StorageLike,
): CleanupBatchRecord[] {
  const nowMs = input.appliedAt
  const entry: CleanupBatchRecord = {
    ...input,
    expiresAt: input.expiresAt ?? (input.appliedAt + CLEANUP_UNDO_TTL_MS),
  }
  const prev = loadCleanupHistory(nowMs, storage).filter((r) => r.id !== entry.id)
  const next = [entry, ...prev].slice(0, 12)
  const st = getStorage(storage)
  try { st?.setItem(CLEANUP_HISTORY_KEY, JSON.stringify(next)) } catch { /* quota */ }
  return next
}

export function markCleanupBatchUndone(
  id: string,
  nowMs: number = Date.now(),
  storage?: StorageLike,
): CleanupBatchRecord[] {
  const prev = loadCleanupHistory(nowMs, storage)
  const next = prev.map((r) => (r.id === id ? { ...r, undoneAt: nowMs } : r))
  const st = getStorage(storage)
  try { st?.setItem(CLEANUP_HISTORY_KEY, JSON.stringify(next)) } catch { /* ignore */ }
  return next
}

export function activeCleanupBatches(records: readonly CleanupBatchRecord[], nowMs: number = Date.now()): CleanupBatchRecord[] {
  return records.filter((r) => !r.undoneAt && r.expiresAt > nowMs)
}
