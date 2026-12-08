/**
 * Document-structure index and rich Vault overview for both the Monitor Agent and the Super Agent. Own work.
 * Gives every agent upfront awareness of the Vault layout (directories and what each is for), existing documents
 * (what each project/person/knowledge/journal doc is doing and has recorded, its sections and status) and open
 * todos — bounded and deterministic so prompt prefix caches stay intact when nothing changed.
 */
import { createHash } from 'node:crypto'
import { MEMORY_PATH, extractCuratedMemoryText, extractHtmlHeadings, extractHtmlTitle, isHtmlDocPath, isTemplatePlaceholderText, isTodoDetailDoc, stripHtmlToText } from '@anywhereai/docs'
import type { DocQ } from '../docs/types.ts'
import { fmValue } from '../docs/module.ts'
import { AGENT_VISIBLE_DOC_SQL, searchDocs, type SearchHit, type SearchResult } from '../docs/query.ts'

export const TODO_SECTIONS = ['## 待办', '## Open tasks', '## Tasks'] as const
const CORE_DIRS = ['inbox', 'journal', 'calendar', 'projects', 'people', 'system'] as const

const DIR_DEFAULTS: Record<string, { label: string; purpose: string }> = {
  inbox: { label: '收集箱与待办', purpose: '日常待办（inbox/tasks）与尚未归类的想法' },
  projects: { label: '项目', purpose: '工程项目与科研课题（支持嵌套子项目），含日志、决策、课题实验与项目待办' },
  people: { label: '人物', purpose: '联系人、团队成员与合作对象的档案和往来记录' },
  knowledge: { label: '知识库', purpose: '跨项目复用的通用笔记、他人论文卡片（knowledge/papers/）、阅读清单与运行手册' },
  research: { label: '研究与论文', purpose: '论文阅读、调研笔记与研究资料（兼容目录；新文献建议放 knowledge/papers/）' },
  life: { label: '生活', purpose: '个人生活板块与日常安排（健康作息、居家、财务、出行与长期生活清单）' },
  areas: { label: '长期领域', purpose: '持续维护的个人/工作领域文档' },
  journal: { label: '日记与复盘', purpose: '按日/周/月分片的日记与复盘（journal/YYYY/MM/YYYY-MM-DD）' },
  calendar: { label: '日程', purpose: '按月组织的日程安排（calendar/YYYY-MM）' },
  bots: { label: 'Bot 团队与记忆', purpose: 'Bot 组织架构（bots/org）、各非总管 Bot 自维护名牌（bots/<id>/profile）与每个 Bot 专属长期记忆（bots/<id>/memory）' },
  system: { label: '系统配置', purpose: '导航、首页与规则指南（只读/受审批保护）' },
}

export interface StructureDoc {
  path: string
  type: string
  title: string
  revision: number
  updatedAt: number
  zone: string
  status?: string | undefined
  summary?: string | undefined
  nextStep?: string | undefined
  headings?: string[] | undefined
  openTodos?: number | undefined
  openTodoSamples?: string[] | undefined
  /** True when this doc is a companion todo-detail note (`inbox/tasks/<slug>` or `projects/<...>/<todo-detail>`). */
  isTodoDetail?: boolean | undefined
}
export interface StructureDir {
  dir: string
  label: string
  purpose: string
  docCount: number
  hasGuide: boolean
  mounted: boolean
}
export interface TodoDoc {
  path: string
  section: string
  revision: number
  openCount?: number | undefined
  samples?: string[] | undefined
}
export interface DocStructure {
  coreDirs: readonly string[]
  mounted: { path: string; label: string }[]
  dirs: StructureDir[]
  docs: StructureDoc[]
  todoDocs: TodoDoc[]
  guides: Record<string, string>
  modules: Record<string, string>
  /** Human/agent-curated personal memory extracted from `memory.md` (excludes auto-generated atlas). */
  curatedMemory?: string | undefined
}

export interface VaultOverviewOpts {
  maxChars?: number | undefined
  vaultPath?: string | undefined
  compact?: boolean | undefined
  includeRevisions?: boolean | undefined
  /** Optional rendered summary of `bots/org` + subordinate bot nameplates (injected for Chief). */
  botTeamSummary?: string | undefined
  /** Whether to include curated personal memory from `memory.md` (default true; false when injected via dedicated memory block). */
  includeCuratedMemory?: boolean | undefined
}

export interface VaultOverview {
  text: string
  chars: number
  hash: string
  truncated: boolean
  counts: { dirs: number; docs: number; todoDocs: number; openTodos: number }
}

/** Zone of a path for policy purposes (design §12.2). */
export function zoneOf(path: string): 'journal' | 'knowledge' | 'inbox' | 'project' | 'people' | 'calendar' | 'areas' | 'other' | 'system' {
  const norm = path.trim().replace(/^(?:\.\/|\/)+/, '').toLowerCase()
  const root = norm.split('/')[0] ?? ''
  if (root === 'system' || norm === 'agents.md' || norm === 'agents') return 'system'
  if (root === 'journal') return 'journal'
  if (root === 'knowledge' || root === 'research' || root === 'notes') return 'knowledge'
  if (root === 'inbox') return 'inbox'
  if (root === 'projects') return 'project'
  if (root === 'people') return 'people'
  if (root === 'calendar') return 'calendar'
  if (root === 'life' || root === 'areas') return 'areas'
  return 'other'
}

const isMetaDoc = (path: string): boolean =>
  path === 'AGENTS.md' || path.endsWith('/AGENTS.md') || path === '_module.md' || path.endsWith('/_module.md')

const stripFrontmatter = (body: string): string => {
  if (!body.startsWith('---')) return body
  const end = body.indexOf('\n---', 3)
  if (end < 0) return body
  const after = body.indexOf('\n', end + 4)
  return after < 0 ? '' : body.slice(after + 1)
}

const cleanInline = (raw: string, max: number): string => {
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max - 1) + '…'
}

const titleOf = (body: string): string => {
  const h1 = /^#\s+(.+)$/m.exec(body)?.[1]?.trim()
  if (h1) return cleanInline(h1, 160)
  const fm = fmValue(body, 'title')
  return fm ? cleanInline(fm, 160) : ''
}

const extractHeadings = (body: string, max = 6): string[] => {
  const content = stripFrontmatter(body)
  const out: string[] = []
  let inFence = false
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim()
    if (/^`{3,}/.test(t)) { inFence = !inFence; continue }
    if (inFence) continue
    const m = /^##\s+(.+)$/.exec(t)
    if (m?.[1]) {
      const h = cleanInline(m[1], 40)
      if (h !== '' && !out.includes(h)) out.push(h)
      if (out.length >= max) break
    }
  }
  return out
}

const extractOpenTodos = (body: string, sampleLimit = 5): { count: number; samples: string[] } => {
  const content = stripFrontmatter(body)
  let count = 0
  const samples: string[] = []
  let inFence = false
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim()
    if (/^`{3,}/.test(t)) { inFence = !inFence; continue }
    if (inFence) continue
    const m = /^[-*]\s+\[\s\]\s+(.+)$/.exec(t)
    if (!m?.[1]) continue
    count++
    if (samples.length < sampleLimit) {
      const text = cleanInline(m[1], 72)
      if (text !== '') samples.push(text)
    }
  }
  return { count, samples }
}

const extractSummary = (head: string): string | undefined => {
  for (const key of ['summary', 'description', 'goal', 'role', 'topic', 'focus']) {
    const v = fmValue(head, key)
    if (v) {
      const c = cleanInline(v, 96)
      if (c !== '' && !isTemplatePlaceholderText(c)) return c
    }
  }
  const content = stripFrontmatter(head)
  let inFence = false
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim()
    if (/^`{3,}/.test(t)) { inFence = !inFence; continue }
    if (inFence || t === '' || t.startsWith('#') || t.startsWith('---') || t.startsWith('|') || t.startsWith('<!--') || t.startsWith('>')) continue
    if (/^[-*]\s+\[[ xX]\]\s+/.test(t)) continue
    const stripped = t.replace(/^[-*+]\s+/, '').replace(/^\d+[.)、]\s*/, '')
    const c = cleanInline(stripped, 96)
    if (c.length >= 4 && !isTemplatePlaceholderText(c)) return c
  }
  return undefined
}

const extractNextStep = (head: string, type: string): string | undefined => {
  const targets = type === 'project'
    ? ['下一步', 'next steps', '当前下一步']
    : type === 'daily'
      ? ['今日重点', 'focus', '今日焦点']
      : null
  if (!targets) return undefined
  const content = stripFrontmatter(head)
  let inTarget = false
  let inFence = false
  for (const raw of content.split(/\r?\n/)) {
    const t = raw.trim()
    if (/^`{3,}/.test(t)) { inFence = !inFence; continue }
    if (inFence) continue
    const hm = /^##\s+(.+)$/.exec(t)
    if (hm) {
      inTarget = targets.includes(cleanInline(hm[1] ?? '', 40).toLowerCase())
      continue
    }
    if (!inTarget || !t || t.startsWith('#') || t.startsWith('<!--') || t.startsWith('---') || t.startsWith('>')) continue
    const stripped = t.replace(/^[-*+]\s*(\[[ xX]\]\s*)?/, '').replace(/^\d+[.)、]\s*/, '')
    const c = cleanInline(stripped, 72)
    if (c.length >= 2 && !isTemplatePlaceholderText(c)) return c
  }
  return undefined
}

const stripGuideBoilerplate = (s: string): string =>
  s
    .replace(/^(?:常驻规则[。.]\s*|先读根\s*AGENTS\.md[。.]\s*|Read the root AGENTS\.md first[。.]\s*|读写\s*\S+\s*下任何文档前读完本文[。.]\s*|Read this before touching any file under\s*\S+[。.]\s*)+/i, '')
    .trim()

const extractGuidePurpose = (dir: string, guides: Record<string, string>, modules: Record<string, string>, mountedLabel?: string): string => {
  const guide = guides[`${dir}/AGENTS.md`]
  if (guide) {
    const content = stripFrontmatter(guide)
    let inFence = false
    for (const line of content.split(/\r?\n/)) {
      const t = line.trim()
      if (/^`{3,}/.test(t)) { inFence = !inFence; continue }
      if (inFence || t === '' || t.startsWith('#') || t.startsWith('---') || t.startsWith('|')) continue
      const candidate = stripGuideBoilerplate(cleanInline(t.replace(/^>\s*/, '').replace(/^[-*]\s+/, ''), 110))
      if (candidate.length >= 6) return candidate.length <= 90 ? candidate : candidate.slice(0, 89) + '…'
    }
  }
  const mod = modules[`${dir}/_module.md`]
  if (mod) {
    const desc = fmValue(mod, 'description') ?? fmValue(mod, 'summary')
    if (desc) {
      const c = cleanInline(desc, 90)
      if (c !== '') return c
    }
  }
  return DIR_DEFAULTS[dir]?.purpose ?? (mountedLabel ? `自定义目录（${mountedLabel}）` : '自定义文档目录')
}

/**
 * Cheap library version: changes whenever a document revision lands (document_changes seq), a document is
 * inserted/deleted outside the revision log (count), or visibility/updated_at moves (agent-visible count, max updated_at).
 * One pass over `documents`, about 1 ms per few thousand rows.
 */
export async function structureVersionKey(q: DocQ): Promise<string> {
  const r = (await q.query<{ s: string | null; u: string | null; n: string }>(
    `SELECT (SELECT max(seq) FROM document_changes)::text AS s, max(updated_at)::text AS u, count(*)::text AS n,
            count(*) FILTER (WHERE agent_access <> 'none')::text AS v FROM documents`)).rows[0] as { s: string | null; u: string | null; n: string; v?: string } | undefined
  return `${r?.s ?? '0'}:${r?.u ?? '0'}:${r?.n ?? '0'}:${r?.v ?? '0'}`
}

/** Per-connection memo: loadStructure reads up to 2,000 × 4 KB heads and regex-parses each; callers run it on every
 * Chief turn, window handoff, atlas refresh and several tools while the library rarely changes in between. */
const structureMemo = new WeakMap<object, Map<string, { key: string; value: Promise<DocStructure> }>>()

/** Load the bounded structure index. `limit` caps the number of documents scanned (newest first). */
export async function loadStructure(q: DocQ, opts: { limit?: number; maxGuideChars?: number } = {}): Promise<DocStructure> {
  const limit = Math.min(Math.max(opts.limit ?? 400, 1), 2_000)
  const maxGuideChars = opts.maxGuideChars ?? 1_200
  const key = await structureVersionKey(q)
  let byOpts = structureMemo.get(q)
  if (byOpts === undefined) { byOpts = new Map(); structureMemo.set(q, byOpts) }
  const optsKey = `${String(limit)}:${String(maxGuideChars)}`
  const hit = byOpts.get(optsKey)
  if (hit !== undefined && hit.key === key) return structuredClone(await hit.value)
  const value = buildStructure(q, limit, maxGuideChars)
  byOpts.set(optsKey, { key, value })
  value.catch(() => { if (byOpts.get(optsKey)?.value === value) byOpts.delete(optsKey) })
  return structuredClone(await value)
}

async function buildStructure(q: DocQ, limit: number, maxGuideChars: number): Promise<DocStructure> {
  const rows = (await q.query<{ path: string; revision: number; updated_at: number; head: string }>(
    `SELECT path, revision, updated_at, left(body, 4000) AS head FROM documents WHERE ${AGENT_VISIBLE_DOC_SQL} ORDER BY updated_at DESC, path LIMIT $1`, [limit])).rows

  const docs: StructureDoc[] = []
  const todoDocs: TodoDoc[] = []
  const guides: Record<string, string> = {}
  const modules: Record<string, string> = {}
  let curatedMemory: string | undefined

  for (const r of rows) {
    if (r.path === 'AGENTS.md' || r.path.endsWith('/AGENTS.md')) guides[r.path] = r.head.slice(0, maxGuideChars)
    else if (r.path.endsWith('/_module.md')) modules[r.path] = r.head.slice(0, maxGuideChars)
    if (r.path === MEMORY_PATH) {
      const mem = extractCuratedMemoryText(r.head, 1_200)
      if (mem) curatedMemory = mem
    }

    const htmlDoc = isHtmlDocPath(r.path)
    const type = htmlDoc ? 'html' : (fmValue(r.head, 'type') ?? 'note')
    const zone = zoneOf(r.path)
    const status = htmlDoc ? undefined : (fmValue(r.head, 'status') ?? undefined)
    const meta = isMetaDoc(r.path)
    const headings = meta
      ? undefined
      : htmlDoc
        ? extractHtmlHeadings(r.head, 6).map((h) => h.text)
        : extractHeadings(r.head)
    const summary = meta
      ? undefined
      : htmlDoc
        ? (() => {
            const plain = stripHtmlToText(r.head)
            const first = plain.split('\n').map((l) => l.trim()).find((l) => l.length >= 4)
            return first ? cleanInline(first, 96) : undefined
          })()
        : extractSummary(r.head)
    const nextStep = meta || htmlDoc ? undefined : extractNextStep(r.head, type)
    const todos = meta || htmlDoc ? { count: 0, samples: [] } : extractOpenTodos(r.head)
    const todoDetail = !meta && !htmlDoc && isTodoDetailDoc({ path: r.path, type, head: r.head, headings })

    docs.push({
      path: r.path,
      type,
      title: htmlDoc ? extractHtmlTitle(r.head, r.path) : titleOf(r.head),
      revision: r.revision,
      updatedAt: r.updated_at,
      zone,
      ...(status !== undefined ? { status } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(nextStep !== undefined ? { nextStep } : {}),
      ...(headings !== undefined && headings.length > 0 ? { headings } : {}),
      ...(todos.count > 0 ? { openTodos: todos.count, openTodoSamples: todos.samples } : {}),
      ...(todoDetail ? { isTodoDetail: true } : {}),
    })

    if (!meta && !htmlDoc && zone !== 'system') {
      const section = TODO_SECTIONS.find((s) => r.head.includes('\n' + s) || r.head.startsWith(s))
      if (section !== undefined) todoDocs.push({ path: r.path, section, revision: r.revision, openCount: todos.count, samples: todos.samples })
      else if (type === 'tasks') todoDocs.push({ path: r.path, section: TODO_SECTIONS[0], revision: r.revision, openCount: todos.count, samples: todos.samples })
    }
  }

  const navRow = (await q.query<{ body: string }>(`SELECT body FROM documents WHERE path = 'system/nav'`)).rows[0]
  const mounted: { path: string; label: string }[] = []
  if (navRow) {
    let inMounted = false
    for (const line of navRow.body.split(/\r?\n/)) {
      if (/^##\s+mounted/i.test(line)) { inMounted = true; continue }
      if (/^##\s+/.test(line)) { inMounted = false; continue }
      if (!inMounted) continue
      const m = /^-\s+([^\{]+?)\s*(?:\{(.*)\})?\s*$/.exec(line.trim())
      if (!m || m[1] === undefined) continue
      const rawLabel = /label:\s*([^,}]+)/.exec(m[2] ?? '')?.[1] ?? m[1]
      const label = rawLabel.trim().replace(/^["']|["']$/g, '').trim()
      const mountedPath = m[1].trim()
      if (mountedPath.toLowerCase() === 'sealed' || mountedPath.toLowerCase().startsWith('sealed/')) continue
      mounted.push({ path: mountedPath, label: label || mountedPath })
    }
  }

  // Build deterministic directory overview (core dirs + mounted dirs + any extra top-level dirs present in docs).
  const docCountByDir = new Map<string, number>()
  const extraDirs = new Set<string>()
  for (const d of docs) {
    const slash = d.path.indexOf('/')
    if (slash <= 0) continue
    const top = d.path.slice(0, slash)
    if (!isMetaDoc(d.path)) docCountByDir.set(top, (docCountByDir.get(top) ?? 0) + 1)
    if (!(CORE_DIRS as readonly string[]).includes(top)) extraDirs.add(top)
  }
  const mountedMap = new Map(mounted.map((m) => [m.path.split('/')[0] ?? m.path, m.label]))
  for (const m of mounted) {
    const top = m.path.split('/')[0] ?? m.path
    if (!(CORE_DIRS as readonly string[]).includes(top)) extraDirs.add(top)
  }
  const orderedDirNames: string[] = [
    ...['projects', 'people', 'inbox', 'knowledge', 'life', 'research', 'areas', 'journal', 'calendar', 'system'].filter(
      (d) => (CORE_DIRS as readonly string[]).includes(d) || docCountByDir.has(d) || mountedMap.has(d) || guides[`${d}/AGENTS.md`] !== undefined,
    ),
    ...[...extraDirs].filter((d) => !['knowledge', 'life', 'research', 'areas'].includes(d)).sort(),
  ]
  const dirs: StructureDir[] = orderedDirNames.map((dir) => {
    const mountedLabel = mountedMap.get(dir)
    const label = mountedLabel ?? DIR_DEFAULTS[dir]?.label ?? dir
    return {
      dir,
      label,
      purpose: extractGuidePurpose(dir, guides, modules, mountedLabel),
      docCount: docCountByDir.get(dir) ?? 0,
      hasGuide: guides[`${dir}/AGENTS.md`] !== undefined,
      mounted: mountedMap.has(dir),
    }
  })

  // Sort todoDocs stably (inbox/tasks first, then alphabetical by path) for deterministic hashing.
  todoDocs.sort((a, b) => (a.path === 'inbox/tasks' ? -1 : b.path === 'inbox/tasks' ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  return { coreDirs: CORE_DIRS, mounted, dirs, docs, todoDocs, guides, modules, ...(curatedMemory ? { curatedMemory } : {}) }
}

const isUserContentDoc = (d: StructureDoc): boolean => {
  if (isMetaDoc(d.path) || d.zone === 'system' || d.path === MEMORY_PATH || d.path.startsWith('bots/') || d.isTodoDetail === true) return false
  return true
}

const statusRank = (status?: string): number => {
  const s = (status ?? '').toLowerCase()
  if (s === 'active' || s === 'in_progress' || s === 'doing' || s === '进行中') return 0
  if (s === 'paused' || s === 'hold' || s === 'blocked' || s === '暂停') return 1
  if (s === 'done' || s === 'completed' || s === 'archived' || s === '已完成') return 3
  return 2
}

const formatDocLine = (d: StructureDoc, opts: { includeRevisions: boolean; compact: boolean; mode?: 'full' | 'brief' | 'minimal' }): string => {
  const mode = opts.mode ?? 'full'
  const rev = opts.includeRevisions ? ` (rev ${String(d.revision)})` : ''
  const title = d.title && d.title !== d.path ? ` · ${d.title}` : ''
  const status = d.status ? ` [${d.status}]` : ''
  const todoTag = d.openTodos && d.openTodos > 0 ? ` | 待办(${String(d.openTodos)})` : ''
  if (mode === 'minimal') return `- ${d.path}${rev}${title}${status}${todoTag}`
  const summary = d.summary ? ` — ${mode === 'brief' && d.summary.length > 48 ? d.summary.slice(0, 47) + '…' : d.summary}` : ''
  if (mode === 'brief') return `- ${d.path}${rev} · ${d.type}${title}${status}${summary}${todoTag}`
  const maxHeadings = opts.compact ? 3 : 5
  const headings = d.headings && d.headings.length > 0
    ? ` | 章节: ${d.headings.slice(0, maxHeadings).join(' / ')}`
    : ''
  return `- ${d.path}${rev} · ${d.type}${title}${status}${summary}${todoTag}${headings}`
}

/**
 * Rich, deterministic, bounded Vault overview shared by Monitor Bot and Super Agent.
 * Covers: directory map & purposes, todo docs & open items, and what each existing doc is doing / has recorded.
 */
export function vaultOverviewText(s: DocStructure, opts: VaultOverviewOpts = {}): string {
  const maxChars = Math.max(400, opts.maxChars ?? 3_500)
  const compact = opts.compact === true
  const includeRevisions = opts.includeRevisions ?? !compact
  const lines: string[] = ['== Vault overview ==']
  if (opts.vaultPath) lines.push(`本地文档库路径（用原生 read / glob / grep 查阅全文；完整地图与个人记忆见 memory.md）：${opts.vaultPath}`)
  if (s.curatedMemory && opts.includeCuratedMemory !== false) {
    const cap = compact ? 900 : 1_200
    const snippet = s.curatedMemory.length > cap ? s.curatedMemory.slice(0, cap).trimEnd() + '…' : s.curatedMemory
    lines.push('用户长期记忆（来自 memory.md）：')
    lines.push(snippet)
  }
  if (opts.botTeamSummary) {
    lines.push(opts.botTeamSummary)
  }

  // 1. Directory structure & purpose
  lines.push('目录与用途（仅标有「有AGENTS.md」的目录存在子指南，其余目录无子 AGENTS.md）：')
  for (const dir of s.dirs) {
    const flags = [
      dir.docCount > 0 ? `${String(dir.docCount)}篇` : '空',
      ...(dir.hasGuide ? ['有AGENTS.md'] : []),
      ...(dir.mounted ? ['已挂载'] : []),
    ].join(', ')
    lines.push(`- ${dir.dir}/（${dir.label}，${flags}）：${dir.purpose}`)
  }

  // 2. Todo documents & currently recorded open items
  if (s.todoDocs.length > 0) {
    lines.push('待办文档与已记未完成事项：')
    const maxSamples = compact ? 3 : 5
    for (const t of s.todoDocs.slice(0, 12)) {
      const rev = includeRevisions ? ` (rev ${String(t.revision)})` : ''
      const count = t.openCount ?? 0
      const preview = t.samples && t.samples.length > 0
        ? `：${t.samples.slice(0, maxSamples).join('；')}${count > maxSamples ? ` …共${String(count)}项` : ''}`
        : '（当前无未完成待办）'
      lines.push(`- ${t.path}${rev} · ${t.section}${preview}`)
    }
  } else {
    lines.push('待办文档：暂无（默认可落到 inbox/tasks）')
  }

  // 3. Existing user documents grouped by role so both agents know what exists & what each is doing
  const userDocs = s.docs.filter(isUserContentDoc)
  const todoPaths = new Set(s.todoDocs.map((t) => t.path))
  const projects = userDocs.filter((d) => d.zone === 'project').sort((a, b) => statusRank(a.status) - statusRank(b.status) || (a.path < b.path ? -1 : 1))
  const people = userDocs.filter((d) => d.zone === 'people').sort((a, b) => (a.path < b.path ? -1 : 1))
  const knowledgeAndOther = userDocs
    .filter((d) => d.zone !== 'project' && d.zone !== 'people' && d.zone !== 'journal' && !d.path.startsWith('calendar/') && !todoPaths.has(d.path))
    .sort((a, b) => (a.path < b.path ? -1 : 1))
  const journals = userDocs
    .filter((d) => d.zone === 'journal')
    .sort((a, b) => (a.path > b.path ? -1 : 1))
    .slice(0, compact ? 3 : 5)
  const calendars = userDocs
    .filter((d) => d.path.startsWith('calendar/'))
    .sort((a, b) => (a.path > b.path ? -1 : 1))
    .slice(0, 2)

  const groups: Array<{ label: string; items: StructureDoc[] }> = [
    { label: '项目文档', items: projects },
    { label: '人物档案', items: people },
    { label: '知识与其它文档', items: knowledgeAndOther },
    { label: '近期日记与日程', items: [...calendars, ...journals] },
  ]

  const nonEmptyGroups = groups.filter((g) => g.items.length > 0)
  const reserve = 80
  const baseUsed = lines.reduce((acc, l) => acc + l.length + 1, 0)
  const available = Math.max(0, maxChars - baseUsed - reserve)

  if (nonEmptyGroups.length === 0) {
    lines.push('已有用户文档：（暂无）')
  } else {
    // Progressive tiering across ALL groups before omitting any group: full -> brief -> minimal -> balanced quota.
    const renderAll = (mode: 'full' | 'brief' | 'minimal'): string[] => {
      const out: string[] = []
      for (const g of nonEmptyGroups) {
        out.push(`${g.label}（${String(g.items.length)}）：`)
        for (const item of g.items) out.push(formatDocLine(item, { includeRevisions, compact, mode }))
      }
      return out
    }
    let chosenLines: string[] | undefined
    for (const mode of ['full', 'brief', 'minimal'] as const) {
      const candidate = renderAll(mode)
      const chars = candidate.reduce((acc, l) => acc + l.length + 1, 0)
      if (chars <= available) { chosenLines = candidate; break }
    }
    if (chosenLines !== undefined) {
      lines.push(...chosenLines)
    } else {
      // Balanced round-robin quota across every non-empty group so no category (e.g. people/journal) is ever starved out.
      const buckets = nonEmptyGroups.map((g) => ({
        label: g.label,
        total: g.items.length,
        rendered: g.items.map((item) => formatDocLine(item, { includeRevisions, compact, mode: 'minimal' })),
        kept: [] as string[],
      }))
      let used = buckets.reduce((acc, b) => acc + `${b.label}（${String(b.total)}）：`.length + 1, 0)
      let progressed = true
      while (progressed) {
        progressed = false
        for (const b of buckets) {
          const next = b.rendered[b.kept.length]
          if (next === undefined) continue
          if (used + next.length + 1 <= available) {
            b.kept.push(next)
            used += next.length + 1
            progressed = true
          }
        }
      }
      let omitted = 0
      for (const b of buckets) {
        lines.push(`${b.label}（${String(b.total)}）：`)
        for (const l of b.kept) lines.push(l)
        const left = b.total - b.kept.length
        if (left > 0) {
          omitted += left
          lines.push(`- …（本组另有 ${String(left)} 篇未展开，请用原生 glob/read 查阅）`)
        }
      }
      if (omitted > 0) {
        lines.push(`…（共 ${String(omitted)} 篇已按分组均衡折叠；需要全文或更多文档请用原生 read / glob / grep 查阅本地文档库）`)
      }
    }
  }

  let text = lines.join('\n')
  if (text.length > maxChars) {
    const marker = '\n…（文档概况已按预算压缩，请用原生 read / glob / grep 查阅本地文档库）'
    const budget = Math.max(0, maxChars - marker.length)
    let cut = text.slice(0, budget)
    const nl = cut.lastIndexOf('\n')
    if (nl > budget * 0.5) cut = cut.slice(0, nl)
    text = cut + marker
  }
  return text
}

/** Build the Vault overview directly from DB with a deterministic hash (safe for ETag & prompt prefix caching). */
export async function buildVaultOverview(q: DocQ, opts: VaultOverviewOpts = {}): Promise<VaultOverview> {
  const s = await loadStructure(q, {})
  const maxChars = Math.max(400, opts.maxChars ?? 2_400)
  const text = vaultOverviewText(s, { ...opts, maxChars })
  const userDocs = s.docs.filter(isUserContentDoc)
  const openTodos = s.todoDocs.reduce((acc, t) => acc + (t.openCount ?? 0), 0)
  return {
    text,
    chars: text.length,
    hash: createHash('sha256').update(text).digest('hex').slice(0, 16),
    truncated: text.includes('未展开') || text.includes('已截断') || text.includes('已按预算压缩'),
    counts: { dirs: s.dirs.length, docs: userDocs.length, todoDocs: s.todoDocs.length, openTodos },
  }
}

/** Compact, prompt-friendly rendering (bounded by `maxChars`). */
export function structureText(s: DocStructure, maxChars = 4_000): string {
  return vaultOverviewText(s, { maxChars, includeRevisions: true })
}

/** Keyword hits for target selection / dedupe. */
export async function searchTargets(q: DocQ, text: string, o: { limit?: number; tokenize?: ((t: string) => string) | undefined } = {}): Promise<SearchResult> {
  const clean = text.replace(/\s+/g, ' ').trim().slice(0, 200)
  if (clean === '') return { mode: 'substring', hits: [] }
  return searchDocs(q, clean, { limit: o.limit ?? 8, mode: 'fts', excludeSealed: true, ...(o.tokenize ? { tokenize: o.tokenize } : {}) })
}

/** Pick the todo document for a candidate: project-scoped first, then the generic tasks document. */
export function pickTodoDoc(s: DocStructure, hint: { project?: string | undefined; path?: string | undefined } = {}): TodoDoc | undefined {
  if (hint.path !== undefined) {
    const exact = s.todoDocs.find((t) => t.path === hint.path)
    if (exact) return exact
    const byPrefix = s.todoDocs.find((t) => t.path.startsWith(hint.path + '/'))
    if (byPrefix) return byPrefix
  }
  if (hint.project !== undefined && hint.project !== '') {
    const p = hint.project.toLowerCase()
    const hit = s.todoDocs.find((t) => t.path.toLowerCase().includes(p.split('/')[0] ?? '') || (s.docs.find((d) => d.path === t.path)?.title ?? '').toLowerCase().includes(p))
    if (hit) return hit
  }
  return s.todoDocs.find((t) => t.path === 'inbox/tasks') ?? s.todoDocs[0]
}
