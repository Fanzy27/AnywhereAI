/**
 * Pure One-Time Obsidian Vault Importer (v1.3 §4.4.1). Node & browser safe (no fs, no React).
 * Plans folder/type/zone mapping, Templater stripping, Tasks emoji conversion, Day Planner extraction
 * to `calendar/YYYY-MM`, `.base` -> QueryBlock conversion, wikilink/attachment rewriting, frontmatter +
 * fixed-section normalization, and runs `validateDocument()` on every generated document.
 */
import type { CalEvent, Lang } from './types.ts'
import { MAX_PATH_LEN, MAX_SEGMENTS } from './docTree.ts'
import { clean, fenceClose, fenceOpen, formatComment, hash36, isRealDate } from './mdCore.ts'
import { newCalendarDoc, serializeEvent } from './mdEvents.ts'
import { journalPathOf, monthPathOf } from './shard.ts'
import { FIXED_SECTIONS, KNOWN_TYPES, parseFrontmatter, validateDocument } from './validate.ts'

export interface ObsidianFileInput {
  path: string
  content?: string
  body?: string
  sizeBytes?: number
}

export interface ObsidianFileOverride {
  targetPath?: string
  type?: string
  mappedType?: string
  zone?: 'open' | 'personal' | 'system' | 'sealed'
  skip?: boolean
}

export interface ObsidianImportOptions {
  lang?: Lang
  importDate?: string
  overrides?: Record<string, ObsidianFileOverride>
  attachmentMap?: Record<string, string>
}

export interface ObsidianMessage {
  code: string
  line: number
  message: string
  params?: Record<string, string | number>
  expected?: string
  fix?: string
}

export interface PlannedObsidianDoc {
  sourcePath: string
  targetPath: string
  mappedType: string
  zone: 'open' | 'personal' | 'system' | 'sealed'
  sealed: boolean
  agentAccess: 'open' | 'read' | 'none'
  body: string
  baseConvertedCount: number
  tasksConvertedCount: number
  dayPlannerCount: number
  warnings: ObsidianMessage[]
  issues: ObsidianMessage[]
}

export interface PlannedSkippedFile {
  sourcePath: string
  targetPath?: string
  reason: string
}

export interface PlannedUnconvertedBase {
  sourcePath: string
  targetPath: string
  reason: string
}

export interface PlannedAttachment {
  sourcePath: string
  attachmentId?: string
  sizeBytes?: number
}

export interface ObsidianImportPlan {
  docs: PlannedObsidianDoc[]
  calendarEvents: Record<string, CalEvent[]>
  calendarDocs: { path: string; month: string; body: string; eventCount: number }[]
  unconvertedBases: PlannedUnconvertedBase[]
  skipped: PlannedSkippedFile[]
  attachments: PlannedAttachment[]
  summary: {
    totalFiles: number
    mappedDocs: number
    toCreate: number
    toRename: number
    toSkip: number
    pendingFixCount: number
    sealedCount: number
    baseConvertedCount: number
    tasksConvertedCount: number
    dayPlannerCount: number
    attachmentCount: number
    calendarDocs: number
    unconvertedBasesCount: number
    invalidDocs: number
    warningCount: number
  }
}

const IGNORED_SEGMENTS = new Set(['.obsidian', '.trash', '.git', 'node_modules', '__MACOSX'])
const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const SEALED_DIR_RE = /^(_?private|sealed)$/i
const DATE_KEYS = new Set(['created', 'updated', 'date', 'due', 'deadline'])

function isUnsafeRawPath(raw: string): boolean {
  if (!raw || raw.includes('\0')) return true
  if (raw.startsWith('/') || raw.startsWith('\\')) return true
  if (/^[A-Za-z]:[\\/]/.test(raw)) return true
  const segs = raw.replace(/\\/g, '/').split('/')
  if (segs.some((s) => s === '..')) return true
  return false
}

function normSep(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '')
}

function isIgnoredPath(rel: string): boolean {
  if (!rel) return true
  const segs = rel.split('/')
  if (segs.some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.') || IGNORED_SEGMENTS.has(s))) return true
  const last = segs[segs.length - 1] ?? ''
  if (IGNORED_FILES.has(last) || /\.tmp$/i.test(last) || last.startsWith('~$')) return true
  return false
}

function sanitizeSegment(seg: string): string {
  const s = seg
    .replace(/[:*?"<>|#^[\]\\]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
  return s || 'untitled'
}

function trimSegToLen(seg: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  if (seg.length <= maxLen) return seg
  const cut = seg.slice(0, maxLen).replace(/^\.+|\.+$/g, '').trim()
  return cut || 'u'
}

/** Shrink directory segments so `segs.join('/').length <= maxDirLen` while keeping root category segments intact when possible. */
function fitDirSegments(dirSegs: string[], maxDirLen: number): string[] {
  if (dirSegs.length === 0 || maxDirLen <= 0) return []
  const segs = [...dirSegs]
  while (segs.length > 0 && segs.length * 2 - 1 > maxDirLen) {
    segs.pop()
  }
  if (segs.length === 0) return []
  let total = segs.reduce((n, s) => n + s.length, 0) + (segs.length - 1)
  while (total > maxDirLen) {
    let targetIdx = -1
    let maxLen = 1
    for (let i = segs.length - 1; i >= 1; i--) {
      if (segs[i]!.length > maxLen) {
        maxLen = segs[i]!.length
        targetIdx = i
      }
    }
    if (targetIdx < 0) {
      if (segs[0]!.length > 1) targetIdx = 0
      else break
    }
    const excess = total - maxDirLen
    const curLen = segs[targetIdx]!.length
    const nextLen = Math.max(1, curLen - excess)
    segs[targetIdx] = trimSegToLen(segs[targetIdx]!, nextLen)
    total = segs.reduce((n, s) => n + s.length, 0) + (segs.length - 1)
  }
  return segs
}

export function sanitizeVaultPath(raw: string): string {
  const parts = raw.split('/').map(sanitizeSegment).filter(Boolean)
  if (parts.length === 0) return 'knowledge/untitled'
  let segs = parts
  if (segs.length > MAX_SEGMENTS) {
    const head = segs.slice(0, MAX_SEGMENTS - 1)
    const tail = segs.slice(MAX_SEGMENTS - 1).join('-')
    segs = [...head, sanitizeSegment(tail)]
  }
  let joined = segs.join('/')
  if (joined.length > MAX_PATH_LEN) {
    const dirSegs = segs.slice(0, -1)
    const base = segs[segs.length - 1]!
    if (dirSegs.length === 0) {
      joined = trimSegToLen(base, MAX_PATH_LEN)
    } else {
      const minLeaf = Math.min(Math.max(1, base.length), 8)
      const fittedDir = fitDirSegments(dirSegs, MAX_PATH_LEN - 1 - minLeaf)
      const dir = fittedDir.join('/')
      const room = Math.max(1, MAX_PATH_LEN - (dir ? dir.length + 1 : 0))
      joined = (dir ? dir + '/' : '') + trimSegToLen(base, room)
    }
  }
  return joined
}

/** Append a collision suffix (e.g. `-2`, `-imported-3`) while ALWAYS preserving the suffix strictly within `MAX_PATH_LEN`. */
export function appendVaultPathSuffix(basePath: string, suffix: string): string {
  const cleanBase = sanitizeVaultPath(basePath)
  let cleanSuffix = sanitizeSegment(suffix)
  if (cleanSuffix.length >= MAX_PATH_LEN) {
    cleanSuffix = cleanSuffix.slice(cleanSuffix.length - (MAX_PATH_LEN - 1)).replace(/^\.+|\.+$/g, '').trim() || '2'
  }
  const parts = cleanBase.split('/')
  const dirSegs = parts.slice(0, -1)
  const leaf = parts[parts.length - 1] ?? 'untitled'
  const maxPrefixBudget = MAX_PATH_LEN - cleanSuffix.length
  if (dirSegs.length === 0) {
    return trimSegToLen(leaf, Math.max(1, maxPrefixBudget)) + cleanSuffix
  }
  const rawDirLen = dirSegs.join('/').length
  const desiredLeafRoom = Math.min(Math.max(1, leaf.length), 8, Math.max(1, maxPrefixBudget - 2))
  const fittedDir = rawDirLen + 1 + 1 + cleanSuffix.length <= MAX_PATH_LEN
    ? dirSegs
    : fitDirSegments(dirSegs, maxPrefixBudget - 1 - desiredLeafRoom)
  const dir = fittedDir.join('/')
  const dirLen = dir ? dir.length + 1 : 0
  const leafRoom = Math.max(1, MAX_PATH_LEN - dirLen - cleanSuffix.length)
  const trimmedLeaf = trimSegToLen(leaf, leafRoom)
  return (dir ? `${dir}/` : '') + trimmedLeaf + cleanSuffix
}

interface ParsedObsidianFm {
  fields: Record<string, string>
  aliases: string[]
  tags: string[]
  extras: [string, string][]
  bodyStartLine: number
}

function stripYamlScalar(raw: string): string {
  const s = raw.trim()
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim()
  }
  return s
}

function parseObsidianFm(text: string): ParsedObsidianFm {
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') {
    return { fields: {}, aliases: [], tags: [], extras: [], bodyStartLine: 0 }
  }
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === '---') { end = i; break }
  }
  if (end < 0) return { fields: {}, aliases: [], tags: [], extras: [], bodyStartLine: 0 }

  const fields: Record<string, string> = {}
  const aliases: string[] = []
  const tags: string[] = []
  const extras: [string, string][] = []
  let activeListKey: string | null = null

  for (let i = 1; i < end; i++) {
    const raw = lines[i] ?? ''
    const listItem = /^\s*-\s+(.+?)\s*$/.exec(raw)
    if (listItem && activeListKey) {
      const val = stripYamlScalar(listItem[1]!)
      if (val) {
        if (activeListKey === 'aliases' || activeListKey === 'alias') aliases.push(val)
        else if (activeListKey === 'tags' || activeListKey === 'tag') tags.push(val.replace(/^#/, ''))
      }
      continue
    }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(raw)
    if (!kv) { activeListKey = null; continue }
    const key = kv[1]!
    const valRaw = kv[2]!.trim()
    if (valRaw === '') {
      activeListKey = key.toLowerCase()
      continue
    }
    activeListKey = null
    if (key === 'aliases' || key === 'alias') {
      const inner = valRaw.startsWith('[') && valRaw.endsWith(']') ? valRaw.slice(1, -1) : valRaw
      for (const item of inner.split(',')) {
        const cleanItem = stripYamlScalar(item)
        if (cleanItem) aliases.push(cleanItem)
      }
      continue
    }
    if (key === 'tags' || key === 'tag') {
      const inner = valRaw.startsWith('[') && valRaw.endsWith(']') ? valRaw.slice(1, -1) : valRaw
      for (const item of inner.split(',')) {
        const cleanItem = stripYamlScalar(item).replace(/^#/, '')
        if (cleanItem) tags.push(cleanItem)
      }
      continue
    }
    const scalar = stripYamlScalar(valRaw)
    fields[key] = scalar
    if (!['type', 'created', 'zone', 'privacy', 'source'].includes(key)) {
      extras.push([key, scalar])
    }
  }

  return { fields, aliases, tags, extras, bodyStartLine: end + 1 }
}

function normalizeDateCandidate(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const m = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(raw.trim())
  if (!m) return undefined
  const cand = `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`
  return isRealDate(cand) ? cand : undefined
}

function padHm(hm: string): string {
  const [h, m] = hm.split(':')
  return `${(h ?? '0').padStart(2, '0')}:${m ?? '00'}`
}

function validHm(hm: string): boolean {
  const [h, m] = hm.split(':').map(Number)
  return Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h < 24 && m >= 0 && m < 60
}

interface RouteDecision {
  targetPath: string
  mappedType: string
  zone: 'open' | 'personal' | 'system' | 'sealed'
  sealed: boolean
  agentAccess: 'open' | 'read' | 'none'
  inferredDate?: string
}

function inferMdRoute(
  sourceRel: string,
  fm: ParsedObsidianFm,
  override?: ObsidianFileOverride,
): RouteDecision {
  const noExt = sourceRel.replace(/\.md$/i, '')
  const rawSegs = noExt.split('/').filter(Boolean)
  const top = rawSegs[0] ?? ''
  const rest = rawSegs.slice(1)
  const base = rawSegs[rawSegs.length - 1] ?? 'untitled'
  const fmType = KNOWN_TYPES.includes(fm.fields.type ?? '') ? fm.fields.type! : undefined
  const fmDate = normalizeDateCandidate(fm.fields.created) ?? normalizeDateCandidate(fm.fields.date)

  const hasSealedDir =
    SEALED_DIR_RE.test(top) ||
    rawSegs.slice(0, -1).some((s) => SEALED_DIR_RE.test(s))

  const isSealedInput =
    hasSealedDir ||
    fm.fields.zone === 'sealed' ||
    fm.fields.privacy === 'sealed' ||
    override?.zone === 'sealed'

  if (override?.targetPath) {
    const cleaned = sanitizeVaultPath(override.targetPath.replace(/\.md$/i, ''))
    const sealed = isSealedInput || cleaned === 'sealed' || cleaned.startsWith('sealed/')
    const finalPath = sealed && !cleaned.startsWith('sealed/') ? sanitizeVaultPath(`sealed/${cleaned}`) : cleaned
    const mappedType = override.mappedType ?? override.type ?? fmType ?? 'note'
    return {
      targetPath: finalPath,
      mappedType: KNOWN_TYPES.includes(mappedType) ? mappedType : 'note',
      zone: sealed ? 'sealed' : (override.zone ?? 'open'),
      sealed,
      agentAccess: sealed ? 'none' : 'open',
      ...(fmDate ? { inferredDate: fmDate } : {}),
    }
  }

  if (isSealedInput) {
    const dirSegs = rawSegs.slice(0, -1).filter((s) => !SEALED_DIR_RE.test(s))
    const leafSeg = rawSegs.length > 1 || !SEALED_DIR_RE.test(top) ? base : sanitizeSegment(base)
    const subSegs = [...dirSegs, leafSeg].filter(Boolean)
    const cleanSub = subSegs.length > 0 ? subSegs.map(sanitizeSegment).join('/') : sanitizeSegment(base)
    const targetPath = sanitizeVaultPath(`sealed/${cleanSub}`)
    const mappedType = override?.mappedType ?? override?.type ?? fmType ?? 'note'
    return {
      targetPath,
      mappedType: KNOWN_TYPES.includes(mappedType) ? mappedType : 'note',
      zone: 'sealed',
      sealed: true,
      agentAccess: 'none',
      ...(fmDate ? { inferredDate: fmDate } : {}),
    }
  }

  // Daily / Journal
  const isDailyDir = rawSegs.length > 1 && /^(?:\d+_)?(daily|journal|日记|日志)$/i.test(top)
  const dailyMatch = /^(\d{4}-\d{2}-\d{2})$/.exec(base)
  const weekMatch = /^(\d{4})-W(\d{2})$/.exec(base)
  const monthMatch = /^(\d{4})-(\d{2})$/.exec(base)

  if (isDailyDir || fmType === 'daily' || (dailyMatch && isRealDate(dailyMatch[1]!))) {
    if (dailyMatch && isRealDate(dailyMatch[1]!)) {
      const d = dailyMatch[1]!
      return { targetPath: journalPathOf(d), mappedType: override?.mappedType ?? override?.type ?? 'daily', zone: 'open', sealed: false, agentAccess: 'open', inferredDate: d }
    }
    if (weekMatch) {
      return { targetPath: `journal/${weekMatch[1]}/${base}`, mappedType: override?.mappedType ?? override?.type ?? 'review-week', zone: 'open', sealed: false, agentAccess: 'open' }
    }
    if (monthMatch && +monthMatch[2]! >= 1 && +monthMatch[2]! <= 12) {
      return { targetPath: monthPathOf(`${base}-01`), mappedType: override?.mappedType ?? override?.type ?? 'review-month', zone: 'open', sealed: false, agentAccess: 'open' }
    }
    if (fmType === 'daily' && fmDate) {
      return { targetPath: journalPathOf(fmDate), mappedType: override?.mappedType ?? override?.type ?? 'daily', zone: 'open', sealed: false, agentAccess: 'open', inferredDate: fmDate }
    }
    const cleanSub = (isDailyDir ? rest : rawSegs).map(sanitizeSegment).join('/') || sanitizeSegment(base)
    return {
      targetPath: sanitizeVaultPath(`journal/${cleanSub}`),
      mappedType: override?.mappedType ?? override?.type ?? fmType ?? 'note',
      zone: 'open',
      sealed: false,
      agentAccess: 'open',
      ...(fmDate ? { inferredDate: fmDate } : {}),
    }
  }

  // Projects
  const isProjectsDir = rawSegs.length > 1 && /^(?:\d+_)?(projects?|项目)$/i.test(top)
  if (isProjectsDir || fmType === 'project' || fmType === 'project-log' || fmType === 'project-decisions') {
    const sub = isProjectsDir ? rest : rawSegs
    const cleanSub = sub.map(sanitizeSegment).join('/') || sanitizeSegment(base)
    let mType = override?.mappedType ?? override?.type ?? fmType
    if (!mType) {
      if (/\b(log|进展)\b|日志$/i.test(base)) mType = 'project-log'
      else if (/\bdecisions?\b|决策$/i.test(base)) mType = 'project-decisions'
      else mType = sub.length <= 1 ? 'project' : 'note'
    }
    return {
      targetPath: sanitizeVaultPath(`projects/${cleanSub}`),
      mappedType: KNOWN_TYPES.includes(mType) ? mType : 'note',
      zone: 'open',
      sealed: false,
      agentAccess: 'open',
      ...(fmDate ? { inferredDate: fmDate } : {}),
    }
  }

  // People
  const isPeopleDir = rawSegs.length > 1 && /^(?:\d+_)?(people|contacts?|人物|联系人)$/i.test(top)
  if (isPeopleDir || fmType === 'person') {
    const sub = isPeopleDir ? rest : rawSegs
    const cleanSub = sub.map(sanitizeSegment).join('/') || sanitizeSegment(base)
    return {
      targetPath: sanitizeVaultPath(`people/${cleanSub}`),
      mappedType: override?.mappedType ?? override?.type ?? 'person',
      zone: 'open',
      sealed: false,
      agentAccess: 'open',
      ...(fmDate ? { inferredDate: fmDate } : {}),
    }
  }

  // Inbox / Tasks
  const isInboxDir = rawSegs.length > 1 && /^(?:\d+_)?(inbox|tasks?|收集箱|待办)$/i.test(top)
  const isTasksFile = /^(tasks|todo|待办|待办事项)$/i.test(base) && rawSegs.length <= 2
  if (isInboxDir || isTasksFile || fmType === 'tasks') {
    if (isTasksFile || fmType === 'tasks') {
      const target = rawSegs.length <= 1 || isInboxDir ? 'inbox/tasks' : sanitizeVaultPath(`inbox/${(isInboxDir ? rest : rawSegs).map(sanitizeSegment).join('/')}`)
      return {
        targetPath: target,
        mappedType: override?.mappedType ?? override?.type ?? 'tasks',
        zone: 'open',
        sealed: false,
        agentAccess: 'open',
        ...(fmDate ? { inferredDate: fmDate } : {}),
      }
    }
    const cleanSub = rest.map(sanitizeSegment).join('/') || sanitizeSegment(base)
    return {
      targetPath: sanitizeVaultPath(`inbox/${cleanSub}`),
      mappedType: override?.mappedType ?? override?.type ?? fmType ?? 'note',
      zone: 'open',
      sealed: false,
      agentAccess: 'open',
      ...(fmDate ? { inferredDate: fmDate } : {}),
    }
  }

  // Papers / Literature
  const isPapersDir = rawSegs.length > 1 && /^(?:\d+_)?(papers?|literature|文献|论文)$/i.test(top)
  if (isPapersDir || fmType === 'paper') {
    const sub = isPapersDir ? rest : rawSegs
    const cleanSub = sub.map(sanitizeSegment).join('/') || sanitizeSegment(base)
    return {
      targetPath: sanitizeVaultPath(`knowledge/papers/${cleanSub}`),
      mappedType: override?.mappedType ?? override?.type ?? 'paper',
      zone: 'open',
      sealed: false,
      agentAccess: 'open',
      ...(fmDate ? { inferredDate: fmDate } : {}),
    }
  }

  // Life / Areas
  const isLifeDir = rawSegs.length > 1 && /^(?:\d+_)?(life|生活)$/i.test(top)
  if (isLifeDir) {
    const cleanSub = rest.map(sanitizeSegment).join('/') || sanitizeSegment(base)
    return {
      targetPath: sanitizeVaultPath(`life/${cleanSub}`),
      mappedType: override?.mappedType ?? override?.type ?? (fmType === 'note' ? 'note' : 'area'),
      zone: 'open',
      sealed: false,
      agentAccess: 'open',
      ...(fmDate ? { inferredDate: fmDate } : {}),
    }
  }
  const isAreasDir = rawSegs.length > 1 && /^(?:\d+_)?(areas?|领域)$/i.test(top)
  if (isAreasDir || fmType === 'area') {
    const sub = isAreasDir ? rest : rawSegs
    const cleanSub = sub.map(sanitizeSegment).join('/') || sanitizeSegment(base)
    return {
      targetPath: sanitizeVaultPath(`areas/${cleanSub}`),
      mappedType: override?.mappedType ?? override?.type ?? 'area',
      zone: 'open',
      sealed: false,
      agentAccess: 'open',
      ...(fmDate ? { inferredDate: fmDate } : {}),
    }
  }

  // Research / Knowledge
  const isKnowledgeDir = rawSegs.length > 1 && /^(?:\d+_)?(research|knowledge|notes?|知识库?|研究)$/i.test(top)
  if (isKnowledgeDir) {
    const cleanSub = rest.map(sanitizeSegment).join('/') || sanitizeSegment(base)
    const subTop = rest[0] ?? ''
    const isPaperSub = /^(papers?|literature|文献|论文)$/i.test(subTop)
    const target = isPaperSub
      ? sanitizeVaultPath(`knowledge/papers/${rest.slice(1).map(sanitizeSegment).join('/') || sanitizeSegment(base)}`)
      : sanitizeVaultPath(`knowledge/${cleanSub}`)
    return {
      targetPath: target,
      mappedType: override?.mappedType ?? override?.type ?? (isPaperSub ? 'paper' : (fmType ?? 'note')),
      zone: 'open',
      sealed: false,
      agentAccess: 'open',
      ...(fmDate ? { inferredDate: fmDate } : {}),
    }
  }

  // Prevent landing in `system/` accidentally
  const fallbackSegs = rawSegs[0]?.toLowerCase() === 'system' ? ['imported-system', ...rawSegs.slice(1)] : rawSegs
  return {
    targetPath: sanitizeVaultPath(`knowledge/${fallbackSegs.map(sanitizeSegment).join('/')}`),
    mappedType: override?.mappedType ?? override?.type ?? fmType ?? 'note',
    zone: override?.zone ?? 'open',
    sealed: false,
    agentAccess: 'open',
    ...(fmDate ? { inferredDate: fmDate } : {}),
  }
}

function convertTasksQueryBlock(blockLines: string[]): { fence: string; lines: string[] } {
  const filters: string[] = []
  let translatable = true
  for (const raw of blockLines) {
    const line = raw.trim().toLowerCase()
    if (!line) continue
    if (line === 'not done') { filters.push('done=false'); continue }
    if (line === 'done') { filters.push('done=true'); continue }
    if (line === 'due today') { filters.push('due=today'); continue }
    if (line === 'due this week') { filters.push('due=week'); continue }
    if (line === 'due before today' || line === 'is overdue') { filters.push('due=overdue'); continue }
    const pathM = /^path includes\s+(.+)$/i.exec(raw.trim())
    if (pathM) {
      const p = pathM[1]!.replace(/["']/g, '').trim()
      if (p) { filters.push(`project=${p.replace(/\s+/g, '-')}`); continue }
    }
    translatable = false
    break
  }
  if (translatable) {
    return { fence: '```query', lines: [`tasks${filters.length ? ' ' + filters.join(' ') : ''}`] }
  }
  return { fence: '```text', lines: blockLines }
}

function tryConvertBase(sourcePath: string, content: string): { queryLine?: string; reason?: string } {
  const trimmed = content.trim()
  let parsed: Record<string, unknown> | null = null
  if (trimmed.startsWith('{')) {
    try { parsed = JSON.parse(trimmed) as Record<string, unknown> } catch { parsed = null }
  }
  const lower = trimmed.toLowerCase()
  const looksLikeTasks =
    (parsed && (parsed.source === 'tasks' || String(parsed.type ?? '').toLowerCase() === 'todo')) ||
    /\btype\s*[:=]\s*["']?todo\b/i.test(trimmed) ||
    /\bsource\s*:\s*tasks\b/i.test(trimmed) ||
    /file\.hasTag\(\s*["']#?task/i.test(trimmed)

  if (!looksLikeTasks) {
    const hasUnsupported = /\b(formulas|views|filters)\b/i.test(lower) || parsed !== null
    return {
      reason: hasUnsupported
        ? `Obsidian .base view (${sourcePath}) uses filters/columns beyond AnywhereAI's tasks QueryBlock`
        : `Obsidian .base view (${sourcePath}) could not be mapped to a tasks QueryBlock`,
    }
  }

  const parts: string[] = ['tasks']
  if (/\bdone\s*[:=!]=\s*false\b|\bnot\s+done\b|status\s*!=\s*["']done["']/i.test(trimmed)) parts.push('done=false')
  else if (/\bdone\s*[:=]=\s*true\b/i.test(trimmed)) parts.push('done=true')
  if (/\bdue\s*[:=]=\s*today\b/i.test(trimmed)) parts.push('due=today')
  else if (/\boverdue\b/i.test(trimmed)) parts.push('due=overdue')
  const projM = /project\s*[:=]=\s*["']([^"']+)["']/i.exec(trimmed)
  if (projM?.[1]) parts.push(`project=${projM[1].trim()}`)
  return { queryLine: parts.join(' ') }
}

function buildLookupKeys(
  rawList: { sourcePath: string; targetPath: string; aliases: string[] }[],
): Map<string, string> {
  const map = new Map<string, string>()
  const baseCounts = new Map<string, number>()
  const aliasCounts = new Map<string, number>()

  for (const item of rawList) {
    const noExt = item.sourcePath.replace(/\.md$/i, '')
    const base = noExt.split('/').pop() ?? noExt
    baseCounts.set(base.toLowerCase(), (baseCounts.get(base.toLowerCase()) ?? 0) + 1)
    for (const a of item.aliases) {
      aliasCounts.set(a.toLowerCase(), (aliasCounts.get(a.toLowerCase()) ?? 0) + 1)
    }
  }

  for (const item of rawList) {
    const noExt = item.sourcePath.replace(/\.md$/i, '')
    map.set(item.sourcePath, item.targetPath)
    map.set(noExt, item.targetPath)
    map.set(noExt.toLowerCase(), item.targetPath)
    const base = noExt.split('/').pop() ?? noExt
    if (baseCounts.get(base.toLowerCase()) === 1) {
      map.set(base, item.targetPath)
      map.set(base.toLowerCase(), item.targetPath)
    }
    for (const a of item.aliases) {
      if (aliasCounts.get(a.toLowerCase()) === 1) {
        map.set(a, item.targetPath)
        map.set(a.toLowerCase(), item.targetPath)
      }
    }
  }
  return map
}

/** Plan a full Obsidian vault import without performing database writes. Pure function. */
export function planObsidianImport(
  files: readonly ObsidianFileInput[],
  opts: ObsidianImportOptions = {},
): ObsidianImportPlan {
  const lang: Lang = opts.lang ?? 'zh'
  const importDate = opts.importDate && isRealDate(opts.importDate) ? opts.importDate : new Date().toISOString().slice(0, 10)
  const skipped: PlannedSkippedFile[] = []
  const attachments: PlannedAttachment[] = []
  const attachmentMap = opts.attachmentMap ?? {}

  const mdEntries: { sourcePath: string; rawText: string; fm: ParsedObsidianFm; route: RouteDecision }[] = []
  const baseEntries: { sourcePath: string; rawText: string; sealed: boolean; targetPath: string }[] = []

  for (const f of files) {
    if (isUnsafeRawPath(f.path)) {
      skipped.push({ sourcePath: f.path, reason: 'ignored_system_or_temp' })
      continue
    }
    const rel = normSep(f.path)
    if (isIgnoredPath(rel)) {
      skipped.push({ sourcePath: f.path, reason: 'ignored_system_or_temp' })
      continue
    }
    const ov = opts.overrides?.[f.path] ?? opts.overrides?.[rel]
    if (ov?.skip) {
      skipped.push({ sourcePath: f.path, reason: 'user_skipped' })
      continue
    }
    const text = (f.content ?? f.body ?? '').replace(/\r\n/g, '\n')
    if (/\.md$/i.test(rel)) {
      const fm = parseObsidianFm(text)
      const route = inferMdRoute(rel, fm, ov)
      mdEntries.push({ sourcePath: f.path, rawText: text, fm, route })
    } else if (/\.base$/i.test(rel)) {
      const noExt = rel.replace(/\.base$/i, '')
      const segs = noExt.split('/').filter(Boolean)
      const hasSealedDir = SEALED_DIR_RE.test(segs[0] ?? '') || segs.slice(0, -1).some((s) => SEALED_DIR_RE.test(s))
      const sealed = hasSealedDir || ov?.zone === 'sealed'
      const cleanSegs = (
        sealed
          ? [...segs.slice(0, -1).filter((s) => !SEALED_DIR_RE.test(s)), segs[segs.length - 1] ?? 'base']
          : segs
      ).filter(Boolean).map(sanitizeSegment)
      const baseSlug = cleanSegs.join('/') || 'base'
      const ovPath = ov?.targetPath ? sanitizeVaultPath(ov.targetPath.replace(/\.(md|base)$/i, '')) : undefined
      const targetPath = ovPath
        ? (sealed && !ovPath.startsWith('sealed/') ? sanitizeVaultPath(`sealed/${ovPath}`) : ovPath)
        : sanitizeVaultPath(sealed ? `sealed/bases/${baseSlug}` : `knowledge/bases/${baseSlug}`)
      baseEntries.push({ sourcePath: f.path, rawText: text, sealed, targetPath })
    } else {
      const baseName = rel.split('/').pop() ?? rel
      const attId = attachmentMap[f.path] ?? attachmentMap[rel] ?? attachmentMap[baseName]
      attachments.push({
        sourcePath: f.path,
        ...(attId ? { attachmentId: attId } : {}),
        ...(f.sizeBytes !== undefined ? { sizeBytes: f.sizeBytes } : {}),
      })
    }
  }

  // Deduplicate internal target paths case-insensitively within the batch (macOS APFS safety)
  // and keep suffixes strictly within MAX_PATH_LEN so long colliding paths never loop.
  const usedTargetsLower = new Set<string>()
  const uniqueTarget = (desired: string): string => {
    let cand = sanitizeVaultPath(desired)
    let n = 2
    while (usedTargetsLower.has(cand.toLowerCase())) {
      cand = appendVaultPathSuffix(desired, `-${String(n++)}`)
    }
    usedTargetsLower.add(cand.toLowerCase())
    return cand
  }
  for (const e of mdEntries) e.route.targetPath = uniqueTarget(e.route.targetPath)
  for (const b of baseEntries) b.targetPath = uniqueTarget(b.targetPath)

  const linkLookup = buildLookupKeys(
    mdEntries.map((e) => ({
      sourcePath: normSep(e.sourcePath),
      targetPath: e.route.targetPath,
      aliases: e.fm.aliases,
    })),
  )

  const calendarEventsMap = new Map<string, CalEvent[]>()
  const docs: PlannedObsidianDoc[] = []
  const unconvertedBases: PlannedUnconvertedBase[] = []

  let totalBaseConverted = 0
  let totalTasksConverted = 0
  let totalDayPlanner = 0

  for (const entry of mdEntries) {
    const warnings: ObsidianMessage[] = []
    const lines = entry.rawText.split('\n').slice(entry.fm.bodyStartLine)
    const outLines: string[] = []

    const noteDate = entry.route.inferredDate ?? normalizeDateCandidate(entry.fm.fields.created) ?? importDate
    const noteMonth = noteDate.slice(0, 7)

    let fence: { len: number; lang: string; buf: string[] } | null = null
    let tasksConvertedCount = 0
    let dayPlannerCount = 0

    for (let i = 0; i < lines.length; i++) {
      let line = lines[i]!
      if (fence) {
        if (fenceClose(line, fence.len)) {
          if (fence.lang === 'vault-nav') {
            // drop vault-nav blocks
          } else if (fence.lang === 'tasks') {
            const conv = convertTasksQueryBlock(fence.buf)
            outLines.push(conv.fence, ...conv.lines, '```')
          } else {
            outLines.push(...fence.buf, line)
          }
          fence = null
          continue
        }
        fence.buf.push(line)
        continue
      }

      const fo = fenceOpen(line)
      if (fo) {
        if (fo.info === 'vault-nav' || fo.info === 'tasks') {
          fence = { len: fo.len, lang: fo.info, buf: [] }
        } else {
          fence = { len: fo.len, lang: fo.info, buf: [line] }
        }
        continue
      }

      // Strip Templater tags `<% ... %>`
      line = line.replace(/<%[\s\S]*?%>/g, '')

      // Day Planner extraction (`- 09:00 - 10:30 Title` or `- [ ] 09:00-10:30 Title`)
      // Never extract events from sealed documents into public `calendar/YYYY-MM`!
      const dp = !entry.route.sealed
        ? /^(\s*)[-*+]\s+(?:\[[ xX]\]\s+)?(\d{1,2}:\d{2})\s*[-–~]\s*(\d{1,2}:\d{2})\s+(.+?)\s*$/.exec(line)
        : null
      if (dp && validHm(padHm(dp[2]!)) && validHm(padHm(dp[3]!))) {
        const startHm = padHm(dp[2]!)
        const endHm = padHm(dp[3]!)
        if (endHm > startHm) {
          const titleRaw = clean(dp[4]!)
          if (titleRaw) {
            const evId = 'ob_ev_' + hash36(`${entry.sourcePath}|${String(i)}|${startHm}|${titleRaw}`)
            const ev: CalEvent = {
              id: evId,
              title: titleRaw,
              start: `${noteDate}T${startHm}:00`,
              end: `${noteDate}T${endHm}:00`,
              status: 'confirmed',
              by: 'human',
            }
            const list = calendarEventsMap.get(noteMonth) ?? []
            list.push(ev)
            calendarEventsMap.set(noteMonth, list)
            line = `${dp[1]}- ${startHm}–${endHm} ${titleRaw} ([[calendar/${noteMonth}]])`
            dayPlannerCount++
            totalDayPlanner++
            outLines.push(line)
            continue
          }
        }
      }

      // Obsidian Tasks line conversion
      const taskM = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line)
      if (taskM) {
        const indent = taskM[1]!
        const check = taskM[2]!.toLowerCase() === 'x' ? 'x' : ' '
        let rest = taskM[3]!
        let converted = taskM[2] === 'X' || /^\s*[*+]\s/.test(line)

        let todoId: string | undefined
        const idM = /🆔\s*([A-Za-z0-9_-]+)/.exec(rest)
        if (idM) {
          todoId = idM[1]!
          rest = rest.replace(idM[0], ' ')
          converted = true
        }

        let dueTag: string | undefined
        const dueM = /(?:📅|🗓️)\s*(\d{4}-\d{2}-\d{2})/.exec(rest)
        if (dueM) {
          if (isRealDate(dueM[1]!)) dueTag = `@due(${dueM[1]!})`
          rest = rest.replace(dueM[0], ' ')
          converted = true
        }

        let prioTag: string | undefined
        if (/[🔺⏫]/.test(rest)) { prioTag = '@prio(high)'; rest = rest.replace(/[🔺⏫]/g, ' '); converted = true }
        else if (/🔼/.test(rest)) { prioTag = '@prio(medium)'; rest = rest.replace(/🔼/g, ' '); converted = true }
        else if (/[🔽⏬]/.test(rest)) { prioTag = '@prio(low)'; rest = rest.replace(/[🔽⏬]/g, ' '); converted = true }

        // Strip trailing Obsidian scheduled/done emojis
        const strippedExtra = rest.replace(/(?:✅|🛫|⏳|➕)\s*\d{4}-\d{2}-\d{2}/g, ' ')
        if (strippedExtra !== rest) { rest = strippedExtra; converted = true }

        rest = clean(rest) || '…'
        if (dueTag && !/@due\(/.test(rest)) rest += ` ${dueTag}`
        if (prioTag && !/@prio\(/.test(rest)) rest += ` ${prioTag}`
        if (converted && !/<!--\s*todo:/.test(rest)) {
          const finalId = todoId ?? ('ob_td_' + hash36(`${entry.sourcePath}|${String(i)}|${rest}`))
          rest += ` ${formatComment('todo', finalId, [])}`
        }
        if (converted) {
          tasksConvertedCount++
          totalTasksConverted++
        }
        line = `${indent}- [${check}] ${rest}`
      }

      // Rewrite wikilinks and attachment embeds
      if (line.includes('[[')) {
        line = line.replace(/(!?)\[\[([^\]#|]+?)((?:#[^\]|]*)?)((?:\|[^\]]*)?)\]\]/g, (full, bang: string, rawTarget: string, sec: string, alias: string) => {
          const trimmedTarget = rawTarget.trim()
          const targetNoExt = trimmedTarget.replace(/\.md$/i, '')
          const baseName = trimmedTarget.split('/').pop() ?? trimmedTarget

          const attId = attachmentMap[trimmedTarget] ?? attachmentMap[normSep(trimmedTarget)] ?? attachmentMap[baseName]
          if (attId) {
            const label = alias ? alias.slice(1).trim() : baseName
            return `${bang}[${label}](/api/v1/attachments/${attId})`
          }

          const mapped = linkLookup.get(trimmedTarget) ?? linkLookup.get(targetNoExt) ?? linkLookup.get(targetNoExt.toLowerCase())
          if (mapped) {
            return `${bang}[[${mapped}${sec}${alias}]]`
          }

          if (!/\.[a-z0-9]{2,5}$/i.test(trimmedTarget)) {
            warnings.push({
              code: 'W_IMPORT_UNRESOLVED_LINK',
              line: outLines.length + 1,
              message: `Unresolved wikilink [[${trimmedTarget}]] kept as-is`,
              params: { target: trimmedTarget },
            })
          }
          return full
        })
      }

      outLines.push(line)
    }

    if (fence) {
      if (fence.lang !== 'vault-nav') outLines.push(...fence.buf, '```')
    }

    // Build normalized frontmatter
    const created = normalizeDateCandidate(entry.fm.fields.created) ?? normalizeDateCandidate(entry.fm.fields.date) ?? entry.route.inferredDate ?? importDate
    const fmLines: string[] = ['---', `type: ${entry.route.mappedType}`, `created: ${created}`]
    if (entry.route.sealed) fmLines.push('zone: sealed')
    fmLines.push('source: obsidian')
    if (entry.fm.aliases.length > 0) fmLines.push(`aliases: [${entry.fm.aliases.map((a) => JSON.stringify(a)).join(', ')}]`)
    if (entry.fm.tags.length > 0) fmLines.push(`tags: [${entry.fm.tags.map((t) => JSON.stringify(t)).join(', ')}]`)
    for (const [k, v] of entry.fm.extras) {
      if (!v || k === 'aliases' || k === 'tags') continue
      if (DATE_KEYS.has(k)) {
        const nd = normalizeDateCandidate(v)
        if (nd) fmLines.push(`${k}: ${nd}`)
        continue
      }
      fmLines.push(`${k}: ${v}`)
    }
    fmLines.push('---')

    // Trim leading empty lines of body and ensure `# Title`
    while (outLines.length > 0 && outLines[0]!.trim() === '') outLines.shift()
    const hasH1 = outLines.some((l) => /^#\s+\S/.test(l))
    const fallbackTitle = entry.sourcePath.replace(/\\/g, '/').split('/').pop()!.replace(/\.md$/i, '')
    if (!hasH1) {
      outLines.unshift(`# ${fallbackTitle}`, '')
    }

    // Ensure FIXED_SECTIONS headings for typed documents
    const reqSections = FIXED_SECTIONS[entry.route.mappedType]
    if (reqSections) {
      const headings = outLines
        .filter((l) => /^#{1,6}\s+\S/.test(l))
        .map((l) => l.replace(/^#{1,6}\s+/, '').trim().toLowerCase())
      for (const variants of reqSections) {
        const has = headings.some((h) => variants.some((v) => v.toLowerCase() === h))
        if (!has) {
          const chosen = lang === 'zh' ? variants[0]! : (variants[1] ?? variants[0]!)
          if (outLines.length > 0 && outLines[outLines.length - 1]!.trim() !== '') outLines.push('')
          outLines.push(`## ${chosen}`, '')
          warnings.push({
            code: 'W_IMPORT_SECTION_ADDED',
            line: fmLines.length + outLines.length,
            message: `Added missing required section "## ${chosen}" for type "${entry.route.mappedType}"`,
            params: { section: chosen, type: entry.route.mappedType },
          })
        }
      }
    }

    const body = `${fmLines.join('\n')}\n${outLines.join('\n').replace(/\n+$/, '')}\n`
    const val = validateDocument(body, { path: entry.route.targetPath, source: 'human', receipts: [], getBody: () => undefined })
    for (const w of val.warnings) {
      warnings.push({
        code: w.code,
        line: w.line,
        message: w.expected,
        params: w.params,
        expected: w.expected,
        fix: w.fix,
      })
    }
    const issues: ObsidianMessage[] = val.errors.map((e) => ({
      code: e.code,
      line: e.line,
      message: e.expected ?? e.code,
      params: e.params,
      ...(e.expected ? { expected: e.expected } : {}),
      ...(e.fix ? { fix: e.fix } : {}),
    }))

    docs.push({
      sourcePath: entry.sourcePath,
      targetPath: entry.route.targetPath,
      mappedType: entry.route.mappedType,
      zone: entry.route.zone,
      sealed: entry.route.sealed,
      agentAccess: entry.route.agentAccess,
      body,
      baseConvertedCount: 0,
      tasksConvertedCount,
      dayPlannerCount,
      warnings,
      issues,
    })
  }

  // Convert .base files
  for (const b of baseEntries) {
    const conv = tryConvertBase(b.sourcePath, b.rawText)
    const title = b.sourcePath.replace(/\\/g, '/').split('/').pop()!.replace(/\.base$/i, '')
    const fm = ['---', 'type: note', `created: ${importDate}`, ...(b.sealed ? ['zone: sealed'] : []), 'source: obsidian', '---'].join('\n')
    let body: string
    let baseConvertedCount = 0
    const warnings: ObsidianMessage[] = []

    if (conv.queryLine) {
      baseConvertedCount = 1
      totalBaseConverted++
      body = `${fm}\n# ${title}\n\n\`\`\`query\n${conv.queryLine}\n\`\`\`\n`
    } else {
      const reason = conv.reason ?? 'unsupported .base view'
      unconvertedBases.push({ sourcePath: b.sourcePath, targetPath: b.targetPath, reason })
      warnings.push({
        code: 'W_IMPORT_BASE_UNCONVERTED',
        line: 1,
        message: reason,
        params: { sourcePath: b.sourcePath },
      })
      body = `${fm}\n# ${title}\n\n> ${reason}\n\n\`\`\`yaml\n${b.rawText.trim()}\n\`\`\`\n`
    }

    const val = validateDocument(body, { path: b.targetPath, source: 'human', receipts: [], getBody: () => undefined })
    for (const w of val.warnings) warnings.push({ code: w.code, line: w.line, message: w.expected, params: w.params, expected: w.expected, fix: w.fix })
    const issues: ObsidianMessage[] = val.errors.map((e) => ({
      code: e.code,
      line: e.line,
      message: e.expected ?? e.code,
      params: e.params,
      ...(e.expected ? { expected: e.expected } : {}),
      ...(e.fix ? { fix: e.fix } : {}),
    }))

    docs.push({
      sourcePath: b.sourcePath,
      targetPath: b.targetPath,
      mappedType: 'note',
      zone: b.sealed ? 'sealed' : 'open',
      sealed: b.sealed,
      agentAccess: b.sealed ? 'none' : 'open',
      body,
      baseConvertedCount,
      tasksConvertedCount: 0,
      dayPlannerCount: 0,
      warnings,
      issues,
    })
  }

  // Synthesize calendar docs from extracted Day Planner events
  const calendarEvents: Record<string, CalEvent[]> = {}
  const calendarDocs: { path: string; month: string; body: string; eventCount: number }[] = []
  for (const [ym, evs] of [...calendarEventsMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sorted = [...evs].sort((a, b) => a.start.localeCompare(b.start))
    calendarEvents[ym] = sorted
    const header = newCalendarDoc(ym, lang === 'zh' ? `${ym} 日历` : `Calendar ${ym}`, importDate)
    const lines = sorted.map((ev) => serializeEvent(ev))
    const body = header.replace(/\n+$/, '') + '\n' + lines.join('\n') + '\n'
    calendarDocs.push({ path: `calendar/${ym}`, month: ym, body, eventCount: sorted.length })
  }

  const invalidDocs = docs.filter((d) => d.issues.length > 0).length
  const sealedCount = docs.filter((d) => d.sealed).length
  const warningCount = docs.reduce((acc, d) => acc + d.warnings.length, 0)

  return {
    docs,
    calendarEvents,
    calendarDocs,
    unconvertedBases,
    skipped,
    attachments,
    summary: {
      totalFiles: files.length,
      mappedDocs: docs.length,
      toCreate: docs.length + calendarDocs.length,
      toRename: 0,
      toSkip: skipped.length,
      pendingFixCount: invalidDocs,
      sealedCount,
      baseConvertedCount: totalBaseConverted,
      tasksConvertedCount: totalTasksConverted,
      dayPlannerCount: totalDayPlanner,
      attachmentCount: attachments.length,
      calendarDocs: calendarDocs.length,
      unconvertedBasesCount: unconvertedBases.length,
      invalidDocs,
      warningCount,
    },
  }
}
