/**
 * Auto-maintained persistent Agent Memory & Live Vault Atlas (`memory.md`, path `'memory'`). Own work.
 *
 * `memory.md` has two cleanly separated zones:
 *   1. Curated Personal Memory (`## 关于我`, `## 当前主线`, `## 偏好与约定`): co-maintained by the user and
 *      agents; NEVER overwritten by system sync.
 *   2. Live Vault Atlas (`<!-- vault-atlas:start --> ... <!-- vault-atlas:end -->` under `## 文档库全景`):
 *      deterministically generated from `loadStructure(db)` whenever any non-memory document changes, giving
 *      every agent a fast, rich, up-to-date map of directories, summaries, active projects, people, notes,
 *      todos, and recent journal entries.
 */
import { MEMORY_PATH, mergeMemoryAtlas, type Lang } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { commit, onDocCommitted, SYSTEM_SESSION, type DocDeps } from './commit.ts'
import { loadStructure, type DocStructure, type StructureDoc } from '../extract/structure.ts'

const isMetaPath = (p: string): boolean =>
  p === 'AGENTS.md' || p.endsWith('/AGENTS.md') || p === '_module.md' || p.endsWith('/_module.md')

const statusRank = (status?: string): number => {
  const s = (status ?? '').toLowerCase()
  if (s === 'active' || s === 'in_progress' || s === 'doing' || s === '进行中') return 0
  if (s === 'paused' || s === 'hold' || s === 'blocked' || s === '暂停') return 1
  if (s === 'done' || s === 'completed' || s === 'archived' || s === '已完成') return 3
  return 2
}

const link = (d: Pick<StructureDoc, 'path' | 'title'>): string =>
  d.title && d.title !== d.path ? `[[${d.path}|${d.title}]]` : `[[${d.path}]]`

/** Pure deterministic renderer for the auto-maintained `<!-- vault-atlas:start --> ... <!-- vault-atlas:end -->` inner block. */
export function buildVaultAtlasMarkdown(
  s: DocStructure,
  lang: Lang = 'zh',
  opts: { maxProjects?: number; maxPeople?: number; maxPerDir?: number; maxJournals?: number } = {},
): string {
  const zh = lang === 'zh'
  const maxProjects = opts.maxProjects ?? 40
  const maxPeople = opts.maxPeople ?? 30
  const maxPerDir = opts.maxPerDir ?? 25
  const maxJournals = opts.maxJournals ?? 6

  const contentDocs = s.docs.filter((d) => !isMetaPath(d.path) && d.zone !== 'system' && d.path !== MEMORY_PATH)
  const openTodos = s.todoDocs.reduce((acc, t) => acc + (t.openCount ?? 0), 0)
  const projectRoots = contentDocs
    .filter((d) => d.path.startsWith('projects/') && d.path.split('/').length === 2)
    .sort((a, b) => statusRank(a.status) - statusRank(b.status) || a.path.localeCompare(b.path))
  const projectSubs = new Map<string, StructureDoc[]>()
  for (const d of contentDocs) {
    if (!d.path.startsWith('projects/')) continue
    const parts = d.path.split('/')
    if (parts.length <= 2) continue
    const owner = `${parts[0]}/${parts[1]}`
    const list = projectSubs.get(owner) ?? []
    list.push(d)
    projectSubs.set(owner, list)
  }
  const activeProjects = projectRoots.filter((p) => statusRank(p.status) === 0).length

  const out: string[] = []
  out.push(
    zh
      ? `> 目录 ${String(s.dirs.length)} 个 · 文档 ${String(contentDocs.length)} 篇 · 进行中项目 ${String(activeProjects)} 个 · 未完成待办 ${String(openTodos)} 项（系统自动维护，请勿手改此标记内区域）`
      : `> ${String(s.dirs.length)} dirs · ${String(contentDocs.length)} docs · ${String(activeProjects)} active projects · ${String(openTodos)} open todos (auto-maintained; do not edit inside these markers)`,
  )
  out.push('')

  // 1. Directory overview table
  out.push(zh ? '### 目录结构' : '### Directories')
  out.push(zh ? '| 目录 | 说明 | 篇数 | 规则 |' : '| Directory | Purpose | Docs | Guide |')
  out.push('|---|---|---|---|')
  for (const dir of s.dirs) {
    const guideMark = dir.hasGuide ? (zh ? `\`${dir.dir}/AGENTS.md\`` : `\`${dir.dir}/AGENTS.md\``) : '—'
    out.push(`| \`${dir.dir}/\`（${dir.label}） | ${dir.purpose.replace(/\|/g, '｜')} | ${String(dir.docCount)} | ${guideMark} |`)
  }

  // 2. Projects (primary cockpits + their owned sub-documents)
  if (projectRoots.length > 0) {
    out.push('')
    out.push(zh ? `### 项目目录（${String(projectRoots.length)}）` : `### Projects (${String(projectRoots.length)})`)
    for (const p of projectRoots.slice(0, maxProjects)) {
      const status = p.status ? ` [${p.status}]` : ''
      const summary = p.summary ? ` — ${p.summary}` : ''
      const todoTag = p.openTodos && p.openTodos > 0 ? (zh ? ` · 待办 ${String(p.openTodos)} 项` : ` · ${String(p.openTodos)} open`) : ''
      out.push(`- ${link(p)}${status}${summary}${todoTag}`)
      if (p.nextStep) out.push(`  - ${zh ? '下一步' : 'Next'}: ${p.nextStep}`)
      const subs = (projectSubs.get(p.path) ?? []).sort((a, b) => a.path.localeCompare(b.path))
      if (subs.length > 0) {
        const subText = subs.map((sd) => `${link(sd)}（${sd.type}）`).join(zh ? '、' : ', ')
        out.push(`  - ${zh ? '子文档' : 'Sub-docs'}: ${subText}`)
      }
      if (p.headings && p.headings.length > 0) {
        out.push(`  - ${zh ? '章节' : 'Sections'}: ${p.headings.slice(0, 6).join(' / ')}`)
      }
    }
    if (projectRoots.length > maxProjects) {
      out.push(zh ? `- … 另有 ${String(projectRoots.length - maxProjects)} 个项目` : `- … and ${String(projectRoots.length - maxProjects)} more projects`)
    }
  }

  // 3. People
  const people = contentDocs
    .filter((d) => d.zone === 'people')
    .sort((a, b) => a.path.localeCompare(b.path))
  if (people.length > 0) {
    out.push('')
    out.push(zh ? `### 人物档案（${String(people.length)}）` : `### People (${String(people.length)})`)
    for (const person of people.slice(0, maxPeople)) {
      const summary = person.summary ? ` — ${person.summary}` : ''
      const todoTag = person.openTodos && person.openTodos > 0 ? (zh ? ` · 待跟进 ${String(person.openTodos)}` : ` · ${String(person.openTodos)} follow-ups`) : ''
      out.push(`- ${link(person)}${summary}${todoTag}`)
    }
  }

  // 4. Research / Areas / Notes / Knowledge / Custom directories (grouped by top-level dir)
  const otherGroups = new Map<string, StructureDoc[]>()
  for (const d of contentDocs) {
    if (d.zone === 'project' || d.zone === 'people' || d.zone === 'journal' || d.path.startsWith('calendar/') || d.path === 'inbox/tasks') continue
    const slash = d.path.indexOf('/')
    const top = slash > 0 ? d.path.slice(0, slash) : '(root)'
    const list = otherGroups.get(top) ?? []
    list.push(d)
    otherGroups.set(top, list)
  }
  const dirLabelMap = new Map(s.dirs.map((d) => [d.dir, d.label]))
  if (otherGroups.size > 0) {
    out.push('')
    out.push(zh ? '### 知识、研究与其他目录' : '### Knowledge, Research & Other Folders')
    for (const top of [...otherGroups.keys()].sort()) {
      const items = otherGroups.get(top)!.sort((a, b) => a.path.localeCompare(b.path))
      const label = dirLabelMap.get(top)
      out.push(top === '(root)'
        ? (zh ? `#### 根目录（${String(items.length)}）` : `#### Root (${String(items.length)})`)
        : `#### \`${top}/\`${label ? ` · ${label}` : ''}（${String(items.length)}）`)
      for (const d of items.slice(0, maxPerDir)) {
        const summary = d.summary ? ` — ${d.summary}` : ''
        const headings = d.headings && d.headings.length > 0 ? ` | ${d.headings.slice(0, 4).join(' / ')}` : ''
        out.push(`- ${link(d)} \`${d.type}\`${summary}${headings}`)
      }
      if (items.length > maxPerDir) {
        out.push(zh ? `- … 另有 ${String(items.length - maxPerDir)} 篇` : `- … and ${String(items.length - maxPerDir)} more`)
      }
    }
  }

  // 5. Open todos rollup
  const activeTodoDocs = s.todoDocs.filter((t) => (t.openCount ?? 0) > 0)
  if (activeTodoDocs.length > 0) {
    out.push('')
    out.push(zh ? `### 待办汇总（共 ${String(openTodos)} 项）` : `### Open Todos (${String(openTodos)} total)`)
    for (const t of activeTodoDocs.slice(0, 15)) {
      const sampleStr = t.samples && t.samples.length > 0 ? `：${t.samples.slice(0, 3).join('；')}` : ''
      out.push(`- \`${t.path}\`（${String(t.openCount ?? 0)}）${sampleStr}`)
    }
  }

  // 6. Recent journal & calendar
  const journals = contentDocs
    .filter((d) => d.zone === 'journal')
    .sort((a, b) => b.path.localeCompare(a.path))
    .slice(0, maxJournals)
  const calendars = contentDocs
    .filter((d) => d.path.startsWith('calendar/'))
    .sort((a, b) => b.path.localeCompare(a.path))
    .slice(0, 2)
  if (journals.length > 0 || calendars.length > 0) {
    out.push('')
    out.push(zh ? '### 近期日记与日程' : '### Recent Journal & Calendar')
    for (const c of calendars) {
      out.push(`- ${link(c)} \`calendar\`${c.summary ? ` — ${c.summary}` : ''}`)
    }
    for (const j of journals) {
      const focus = j.nextStep ? (zh ? ` · 重点: ${j.nextStep}` : ` · Focus: ${j.nextStep}`) : ''
      const summary = j.summary ? ` — ${j.summary}` : ''
      out.push(`- ${link(j)} \`${j.type}\`${summary}${focus}`)
    }
  }

  return out.join('\n')
}

const todayIso = (now: () => number): string => new Date(now()).toISOString().slice(0, 10)

/** Synchronize `memory` (`memory.md`) in PostgreSQL + Markdown Vault mirror. Safe, idempotent, preserves curated user sections. */
export async function syncMemoryAtlas(
  deps: Pick<DocDeps, 'db' | 'log' | 'emit' | 'tokenize' | 'now'>,
  opts: { createIfMissing?: boolean; lang?: Lang } = {},
): Promise<{ ok: boolean; updated: boolean; created: boolean }> {
  const existingRow = (await deps.db.query<{ body: string; lang: Lang; revision: number }>(
    'SELECT body, lang, revision FROM documents WHERE path = $1',
    [MEMORY_PATH],
  )).rows[0]

  if (!existingRow && opts.createIfMissing === false) {
    return { ok: true, updated: false, created: false }
  }

  // Pick vault language: existing memory doc > explicit opt > dominant existing doc lang > 'zh'
  let lang: Lang = existingRow?.lang ?? opts.lang ?? 'zh'
  if (!existingRow && !opts.lang) {
    const langRow = (await deps.db.query<{ lang: Lang; n: number }>(
      'SELECT lang, count(*)::int AS n FROM documents GROUP BY lang ORDER BY n DESC LIMIT 1',
    )).rows[0]
    if (langRow?.lang === 'en' || langRow?.lang === 'zh') lang = langRow.lang
  }

  const structure = await loadStructure(deps.db, { limit: 600 })
  const atlas = buildVaultAtlasMarkdown(structure, lang)
  const date = todayIso(deps.now ?? Date.now)
  const merged = mergeMemoryAtlas(existingRow?.body, atlas, lang, date)
  if (!merged.changed) {
    return { ok: true, updated: false, created: false }
  }

  const res = await commit(
    {
      session: SYSTEM_SESSION,
      source: 'sync',
      lang,
      description: existingRow ? 'refresh memory vault atlas' : 'initialize memory vault atlas',
      writes: [
        {
          path: MEMORY_PATH,
          body: merged.body,
          base_revision: existingRow?.revision ?? 0,
        },
      ],
      deletes: [],
      docScope: [],
    },
    { db: deps.db, log: deps.log, emit: deps.emit, tokenize: deps.tokenize, now: deps.now },
  )

  if (!res.ok) {
    // E_CONFLICT can happen if a human edited memory.md at the exact same instant; next tick or caller can retry cleanly.
    deps.log?.debug?.({ code: res.code }, 'memory atlas sync skipped (will retry on next change)')
    return { ok: false, updated: false, created: false }
  }
  return { ok: true, updated: (res.revisions?.length ?? 0) > 0, created: !existingRow }
}

/**
 * Debounced background maintainer that keeps `memory.md`'s Vault Atlas up-to-date whenever any
 * other document is created, updated, deleted, or reverted.
 */
export class MemoryAtlasMaintainer {
  private readonly deps: Pick<DocDeps, 'db' | 'log' | 'emit' | 'tokenize' | 'now'>
  private readonly autoCreate: boolean
  private readonly debounceMs: number
  private off: (() => void) | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> | undefined
  private dirty = false
  private stopped = false

  constructor(
    deps: Pick<DocDeps, 'db' | 'log' | 'emit' | 'tokenize' | 'now'>,
    opts: { autoCreate?: boolean; debounceMs?: number } = {},
  ) {
    this.deps = deps
    this.autoCreate = opts.autoCreate ?? false
    this.debounceMs = opts.debounceMs ?? 300
  }

  async start(): Promise<void> {
    if (this.off) return
    this.off = onDocCommitted(this.deps.db, (paths) => {
      if (this.stopped) return
      // Never re-trigger when only `memory` itself changed (prevents recursion).
      if (paths.length > 0 && paths.every((p) => p === MEMORY_PATH)) return
      this.schedule()
    })
    if (this.autoCreate) {
      try {
        await syncMemoryAtlas(this.deps, { createIfMissing: true })
      } catch (err) {
        this.deps.log?.warn({ err: (err as Error).message }, 'initial memory atlas sync failed')
      }
    }
  }

  schedule(): void {
    if (this.stopped) return
    this.dirty = true
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.drain()
    }, this.debounceMs)
    this.timer.unref?.()
  }

  private async drain(): Promise<void> {
    if (this.running) return this.running
    this.running = (async () => {
      while (this.dirty && !this.stopped) {
        this.dirty = false
        try {
          await syncMemoryAtlas(this.deps, { createIfMissing: this.autoCreate })
        } catch (err) {
          this.deps.log?.warn({ err: (err as Error).message }, 'memory atlas refresh failed')
        }
      }
    })().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    if (this.dirty) await this.drain()
    else if (this.running) await this.running
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.dirty = false
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    this.off?.(); this.off = undefined
    if (this.running) await this.running.catch(() => undefined)
  }
}
