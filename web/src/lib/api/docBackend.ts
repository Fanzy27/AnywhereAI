/**
 * Document persistence behind the store's `putDocumentBody`. Own work.
 *  - `localBackend`: today's behaviour — the store already keeps bodies in localStorage; there is nothing more to do.
 *  - `httpBackend`: the hub's `/api/v1/docs/*` (server/core/src/docs/routes.ts). Reads list/get; writes go through POST /docs/commit
 *    (source `human` is derived by the hub from the client token), with `base_revision` = the revision last read/committed.
 *  Selected at runtime by `selectDocBackend()`: hub configured -> http, otherwise local.
 */
import { ApiError, errorFromResponse, type HubClient } from './client'
import { getHub } from './hub'

export type AgentAccess = 'open' | 'read' | 'none'

export interface DocIssue { code: string; line: number; params: Record<string, string | number>; expected: string; fix: string }
export interface PathIssues { path: string; issues: DocIssue[] }
export interface PathWarnings { path: string; warnings: DocIssue[] }
export interface RemoteDoc { path: string; revision: number; body: string; lang: 'zh' | 'en'; updatedAt: number; session?: string }
export type CommitOutcome =
  | { ok: true; changesetId: string; revisions: { path: string; revision: number }[]; warnings?: PathWarnings[]; local?: boolean }
  | { ok: false; code: string; issues: PathIssues[]; approvalPaths?: string[]; message?: string }

export type DocSearchMode = 'hybrid' | 'fts' | 'substring'
export interface DocSearchHit {
  path: string
  revision: number
  lang: string
  rank: number
  line?: number
  score?: number
  ftsRank?: number
  vectorScore?: number
  matchedBy?: ('vector' | 'fts' | 'substring')[]
  snippet: string
  title?: string
}
export interface DocSearchResponse {
  mode: DocSearchMode
  degradedReason?: string
  hits: DocSearchHit[]
}
export interface DocSearchOptions {
  limit?: number
  prefix?: string
  lang?: 'zh' | 'en'
  mode?: 'auto' | 'hybrid' | 'fts'
  signal?: AbortSignal
}

export type ObsidianCollisionStrategy = 'rename' | 'skip'
export interface ObsidianImportFileInput {
  path: string
  content: string
}
export interface ObsidianImportOptions {
  lang?: 'zh' | 'en'
  importDate?: string
  attachmentMap?: Record<string, string>
  overrides?: Record<string, { targetPath?: string; type?: string; zone?: 'open' | 'personal' | 'system' | 'sealed'; skip?: boolean }>
}
export interface ObsidianPreviewIssue {
  code: string
  message: string
  line?: number
  expected?: string
  fix?: string
  params?: Record<string, string | number>
}
export interface ObsidianPreviewItem {
  sourcePath: string
  targetPath: string
  mappedType: string
  zone: 'open' | 'personal' | 'system' | 'sealed'
  sealed: boolean
  action: 'create' | 'skip' | 'rename' | 'pending_fix'
  baseConvertedCount: number
  tasksIdAddedCount: number
  dayPlannerExtractedCount: number
  warnings: ObsidianPreviewIssue[]
  issues: ObsidianPreviewIssue[]
}
export interface ObsidianUnconvertedBase {
  sourcePath: string
  targetPath?: string
  reason: string
}
export interface ObsidianSkippedItem {
  sourcePath: string
  targetPath?: string
  reason: string
}
export interface ObsidianPreviewResponse {
  items: ObsidianPreviewItem[]
  summary: {
    totalFiles: number
    toCreate: number
    toRename: number
    toSkip: number
    pendingFixCount: number
    sealedCount: number
    calendarDocs: number
    baseConvertedCount: number
    tasksConvertedCount: number
    dayPlannerCount: number
    attachmentCount: number
    warningCount: number
  }
  unconvertedBases: ObsidianUnconvertedBase[]
  skipped: ObsidianSkippedItem[]
  warnings: { path?: string; code: string; message: string; expected?: string; fix?: string }[]
}
export interface ObsidianPreviewRequest {
  files: ObsidianImportFileInput[]
  options: ObsidianImportOptions
  collisionStrategy?: ObsidianCollisionStrategy
  signal?: AbortSignal
}
export interface ObsidianApplyRequest extends ObsidianPreviewRequest {
  onCollision?: ObsidianCollisionStrategy
  onInvalid?: 'skip' | 'reject'
  description?: string
}
export interface ObsidianApplyResponse {
  ok: true
  changesetId: string
  importedCount: number
  skippedCount: number
  renamedCount: number
  pendingFixCount: number
  sealedCount: number
  attachmentsUploaded: number
  baseConvertedCount: number
  tasksConvertedCount: number
  dayPlannerCount: number
  unconvertedBases: ObsidianUnconvertedBase[]
  skipped: ObsidianSkippedItem[]
  warnings: { path: string; code: string; message: string; expected?: string; fix?: string }[]
}

export type FolderOutcome =
  | { ok: true; folders: string[]; changesetId?: string; local?: boolean }
  | { ok: false; code: string; message?: string }

export type MoveOutcome =
  | { ok: true; changesetId?: string; moved: { from: string; to: string }[]; movedFolders: { from: string; to: string }[]; updatedLinks: string[]; folders: string[]; local?: boolean }
  | { ok: false; code: string; message?: string }

export interface CommitRequest { path: string; body: string | null; baseRevision?: number; lang: 'zh' | 'en'; description?: string; approvalToken?: string }

export interface DocBackend {
  readonly kind: 'local' | 'http'
  list(): Promise<{ path: string; revision: number; lang: 'zh' | 'en'; updatedAt: number; session?: string }[]>
  get(path: string, opts?: { revision?: number }): Promise<RemoteDoc | null>
  commit(req: CommitRequest): Promise<CommitOutcome>
  revert(changesetId: string): Promise<{ ok: true; changesetId: string } | { ok: false; code: string; message: string; paths?: string[] }>
  /** Mint a one-time approval token for exactly these (path, body) pairs (system/home, system/nav, …). */
  approve(items: { path: string; body: string | null }[]): Promise<{ token: string; expiresAt: number }>
  listFolders(): Promise<string[]>
  createFolder(path: string): Promise<FolderOutcome>
  deleteFolder(path: string, recursive?: boolean): Promise<FolderOutcome>
  move(from: string, to: string, kind?: 'auto' | 'doc' | 'folder'): Promise<MoveOutcome>
  search(q: string, opts?: DocSearchOptions): Promise<DocSearchResponse>
  previewObsidian(req: ObsidianPreviewRequest): Promise<ObsidianPreviewResponse>
  applyObsidian(req: ObsidianApplyRequest): Promise<ObsidianApplyResponse>
}

export const UI_SESSION = 'ui'

/** Returns true only when `expected` is a concrete vault document path (not a template like `calendar/YYYY-MM`). */
export function isConcreteTargetPath(expected: string | undefined, currentPath: string): expected is string {
  if (!expected) return false
  const target = expected.trim().replace(/^\/+|\/+$/g, '')
  if (!target || target === currentPath) return false
  if (/YYYY|MM|DD|Www|[<>{}*?\s\\]/.test(target)) return false
  if (target.includes('//')) return false
  const segs = target.split('/')
  if (segs.some((s) => !s || s === '.' || s === '..')) return false
  return true
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function parseDocIssueList(raw: unknown): DocIssue[] {
  if (!Array.isArray(raw)) return []
  const out: DocIssue[] = []
  for (const item of raw) {
    if (!isObj(item) || typeof item.code !== 'string') continue
    const params: Record<string, string | number> = {}
    if (isObj(item.params)) {
      for (const [k, v] of Object.entries(item.params)) {
        if (typeof v === 'string' || typeof v === 'number') params[k] = v
      }
    }
    out.push({
      code: item.code,
      line: num(item.line) ?? 1,
      params,
      expected: typeof item.expected === 'string' ? item.expected : '',
      fix: typeof item.fix === 'string' ? item.fix : '',
    })
  }
  return out
}

export function parseCommitWarnings(raw: unknown): PathWarnings[] {
  if (!Array.isArray(raw)) return []
  const byPath = new Map<string, DocIssue[]>()
  for (const entry of raw) {
    if (!isObj(entry) || typeof entry.path !== 'string' || !entry.path) continue
    if (Array.isArray(entry.warnings)) {
      const list = parseDocIssueList(entry.warnings)
      if (list.length) byPath.set(entry.path, [...(byPath.get(entry.path) ?? []), ...list])
    } else if (Array.isArray(entry.issues)) {
      const list = parseDocIssueList(entry.issues)
      if (list.length) byPath.set(entry.path, [...(byPath.get(entry.path) ?? []), ...list])
    } else if (typeof entry.code === 'string') {
      const list = parseDocIssueList([entry])
      if (list.length) byPath.set(entry.path, [...(byPath.get(entry.path) ?? []), ...list])
    }
  }
  return [...byPath.entries()].map(([path, warnings]) => ({ path, warnings }))
}

/**
 * Split a search snippet (e.g. Postgres `ts_headline` `<b>...</b>` or `<mark>...</mark>`)
 * into safe plain-text segments without ever injecting raw HTML.
 */
export function parseSnippetSegments(snippet: string, query?: string): { text: string; hit: boolean }[] {
  if (!snippet) return []
  const tagRe = /<(b|mark)>([\s\S]*?)<\/\1>/gi
  const segments: { text: string; hit: boolean }[] = []
  let last = 0
  let sawTag = false
  for (const m of snippet.matchAll(tagRe)) {
    const idx = m.index ?? 0
    if (idx > last) segments.push({ text: snippet.slice(last, idx), hit: false })
    if (m[2]) segments.push({ text: m[2], hit: true })
    last = idx + m[0].length
    sawTag = true
  }
  if (last < snippet.length) segments.push({ text: snippet.slice(last), hit: false })

  if (sawTag) return segments.filter((s) => s.text.length > 0)

  const q = (query ?? '').trim()
  if (!q) return [{ text: snippet, hit: false }]
  const lower = snippet.toLowerCase()
  const qLower = q.toLowerCase()
  const out: { text: string; hit: boolean }[] = []
  let pos = 0
  while (pos < snippet.length) {
    const found = lower.indexOf(qLower, pos)
    if (found < 0) {
      out.push({ text: snippet.slice(pos), hit: false })
      break
    }
    if (found > pos) out.push({ text: snippet.slice(pos, found), hit: false })
    out.push({ text: snippet.slice(found, found + q.length), hit: true })
    pos = found + q.length
  }
  return out
}

export function parseSearchResponse(raw: unknown): DocSearchResponse {
  const o = isObj(raw) ? raw : {}
  const mode: DocSearchMode = o.mode === 'hybrid' || o.mode === 'fts' || o.mode === 'substring' ? o.mode : 'fts'
  const degradedReason = str(o.degradedReason)
  const rawHits = Array.isArray(o.hits) ? o.hits : []
  const hits: DocSearchHit[] = []
  for (const item of rawHits) {
    if (!isObj(item) || typeof item.path !== 'string' || !item.path) continue
    const matchedBy = Array.isArray(item.matchedBy)
      ? item.matchedBy.filter((m): m is 'vector' | 'fts' | 'substring' => m === 'vector' || m === 'fts' || m === 'substring')
      : undefined
    hits.push({
      path: item.path,
      revision: num(item.revision) ?? 1,
      lang: str(item.lang) ?? 'zh',
      rank: num(item.rank) ?? 0,
      ...(num(item.line) !== undefined && (num(item.line) ?? 0) >= 1 ? { line: Math.floor(num(item.line)!) } : {}),
      ...(num(item.score) !== undefined ? { score: num(item.score) } : {}),
      ...(num(item.ftsRank) !== undefined ? { ftsRank: num(item.ftsRank) } : {}),
      ...(num(item.vectorScore) !== undefined ? { vectorScore: num(item.vectorScore) } : {}),
      ...(matchedBy && matchedBy.length > 0 ? { matchedBy } : {}),
      snippet: typeof item.snippet === 'string' ? item.snippet : '',
      ...(str(item.title) ? { title: str(item.title) } : {}),
    })
  }
  return { mode, ...(degradedReason ? { degradedReason } : {}), hits }
}

function parsePreviewIssues(raw: unknown): ObsidianPreviewIssue[] {
  if (!Array.isArray(raw)) return []
  const out: ObsidianPreviewIssue[] = []
  for (const x of raw) {
    if (!isObj(x) || typeof x.code !== 'string') continue
    const params: Record<string, string | number> = {}
    if (isObj(x.params)) {
      for (const [k, v] of Object.entries(x.params)) {
        if (typeof v === 'string' || typeof v === 'number') params[k] = v
      }
    }
    const msg = str(x.message) ?? str(x.fix) ?? str(x.expected) ?? x.code
    out.push({
      code: x.code,
      message: msg,
      ...(num(x.line) !== undefined ? { line: num(x.line) } : {}),
      ...(str(x.expected) ? { expected: str(x.expected) } : {}),
      ...(str(x.fix) ? { fix: str(x.fix) } : {}),
      ...(Object.keys(params).length > 0 ? { params } : {}),
    })
  }
  return out
}

export function parseObsidianPreviewResponse(raw: unknown): ObsidianPreviewResponse {
  const o = isObj(raw) ? raw : {}
  const rawItems = Array.isArray(o.items) ? o.items : []
  const items: ObsidianPreviewItem[] = []
  for (const it of rawItems) {
    if (!isObj(it)) continue
    const sourcePath = str(it.sourcePath) ?? str(it.path) ?? ''
    const targetPath = str(it.targetPath) ?? sourcePath
    if (!sourcePath && !targetPath) continue
    const zoneRaw = str(it.zone)
    const zone: ObsidianPreviewItem['zone'] =
      zoneRaw === 'sealed' || zoneRaw === 'system' || zoneRaw === 'personal' ? zoneRaw : 'open'
    const sealed = it.sealed === true || zone === 'sealed'
    const issues = parsePreviewIssues(it.issues ?? it.errors)
    const warnings = parsePreviewIssues(it.warnings)
    const actionRaw = str(it.action) ?? str(it.collision) ?? str(it.status)
    const action: ObsidianPreviewItem['action'] =
      issues.length > 0 || it.valid === false || actionRaw === 'pending_fix'
        ? 'pending_fix'
        : actionRaw === 'skip' || actionRaw === 'rename'
          ? actionRaw
          : 'create'
    items.push({
      sourcePath,
      targetPath,
      mappedType: str(it.mappedType) ?? str(it.type) ?? 'note',
      zone,
      sealed,
      action,
      baseConvertedCount: num(it.baseConvertedCount) ?? num(it.convertedBase) ?? (it.isBase === true ? 1 : 0),
      tasksIdAddedCount: num(it.tasksIdAddedCount) ?? num(it.tasksConvertedCount) ?? num(it.tasksConverted) ?? 0,
      dayPlannerExtractedCount: num(it.dayPlannerExtractedCount) ?? num(it.dayPlannerCount) ?? num(it.dayPlannerEvents) ?? 0,
      warnings,
      issues,
    })
  }

  const rawSummary = isObj(o.summary) ? o.summary : {}
  const rawUnconverted = Array.isArray(o.unconvertedBases)
    ? o.unconvertedBases
    : Array.isArray(rawSummary.unconvertibleBaseItems)
      ? rawSummary.unconvertibleBaseItems
      : []
  const unconvertedBases: ObsidianUnconvertedBase[] = rawUnconverted
    .filter(isObj)
    .map((u) => ({
      sourcePath: str(u.sourcePath) ?? '',
      ...(str(u.targetPath) ? { targetPath: str(u.targetPath) } : {}),
      reason: str(u.reason) ?? '',
    }))
    .filter((u) => u.sourcePath)

  const skipped: ObsidianSkippedItem[] = (Array.isArray(o.skipped) ? o.skipped : [])
    .filter(isObj)
    .map((s) => ({
      sourcePath: str(s.sourcePath) ?? '',
      ...(str(s.targetPath) ? { targetPath: str(s.targetPath) } : {}),
      reason: str(s.reason) ?? '',
    }))
    .filter((s) => s.sourcePath)

  const warnings: ObsidianPreviewResponse['warnings'] = []
  if (Array.isArray(o.warnings)) {
    for (const w of o.warnings) {
      if (!isObj(w)) continue
      if (Array.isArray(w.warnings)) {
        for (const inner of parsePreviewIssues(w.warnings)) {
          warnings.push({ ...(str(w.path) ? { path: str(w.path) } : {}), code: inner.code, message: inner.message, ...(inner.expected ? { expected: inner.expected } : {}), ...(inner.fix ? { fix: inner.fix } : {}) })
        }
      } else if (typeof w.code === 'string') {
        warnings.push({
          ...(str(w.path) ? { path: str(w.path) } : {}),
          code: w.code,
          message: str(w.message) ?? str(w.fix) ?? w.code,
          ...(str(w.expected) ? { expected: str(w.expected) } : {}),
          ...(str(w.fix) ? { fix: str(w.fix) } : {}),
        })
      }
    }
  }

  const toCreate = num(rawSummary.toCreate) ?? items.filter((i) => i.action === 'create').length
  const toRename = num(rawSummary.toRename) ?? items.filter((i) => i.action === 'rename').length
  const toSkip = num(rawSummary.toSkip) ?? (items.filter((i) => i.action === 'skip').length + skipped.length)
  const pendingFixCount = num(rawSummary.pendingFixCount) ?? num(rawSummary.invalidDocs) ?? items.filter((i) => i.action === 'pending_fix').length
  const sealedCount = num(rawSummary.sealedCount) ?? items.filter((i) => i.sealed).length
  const baseConvertedCount = num(rawSummary.baseConvertedCount) ?? items.reduce((a, b) => a + b.baseConvertedCount, 0)
  const tasksConvertedCount = num(rawSummary.tasksConvertedCount) ?? items.reduce((a, b) => a + b.tasksIdAddedCount, 0)
  const dayPlannerCount = num(rawSummary.dayPlannerCount) ?? items.reduce((a, b) => a + b.dayPlannerExtractedCount, 0)
  const attachmentCount = num(rawSummary.attachmentCount) ?? 0
  const calendarDocs = num(rawSummary.calendarDocs) ?? items.filter((i) => i.mappedType === 'calendar' || i.targetPath.startsWith('calendar/')).length
  const warningCount = num(rawSummary.warningCount) ?? (warnings.length || items.reduce((a, b) => a + b.warnings.length, 0))

  return {
    items,
    summary: {
      totalFiles: num(rawSummary.totalFiles) ?? items.length + skipped.length,
      toCreate,
      toRename,
      toSkip,
      pendingFixCount,
      sealedCount,
      calendarDocs,
      baseConvertedCount,
      tasksConvertedCount,
      dayPlannerCount,
      attachmentCount,
      warningCount,
    },
    unconvertedBases,
    skipped,
    warnings,
  }
}

export function parseObsidianApplyResponse(raw: unknown): ObsidianApplyResponse {
  const o = isObj(raw) ? raw : {}
  const changesetId = str(o.changesetId) ?? str(o.changeset_id) ?? str(o.undoId) ?? ''
  const imported = Array.isArray(o.imported) ? o.imported.filter(isObj) : []
  const skipped: ObsidianSkippedItem[] = (Array.isArray(o.skipped) ? o.skipped : [])
    .filter(isObj)
    .map((s) => ({
      sourcePath: str(s.sourcePath) ?? '',
      ...(str(s.targetPath) ? { targetPath: str(s.targetPath) } : {}),
      reason: str(s.reason) ?? '',
    }))
    .filter((s) => s.sourcePath)
  const unconvertedBases: ObsidianUnconvertedBase[] = (Array.isArray(o.unconvertedBases) ? o.unconvertedBases : [])
    .filter(isObj)
    .map((u) => ({
      sourcePath: str(u.sourcePath) ?? '',
      ...(str(u.targetPath) ? { targetPath: str(u.targetPath) } : {}),
      reason: str(u.reason) ?? '',
    }))
    .filter((u) => u.sourcePath)

  const warnings: ObsidianApplyResponse['warnings'] = []
  if (Array.isArray(o.warnings)) {
    for (const w of o.warnings) {
      if (!isObj(w)) continue
      if (Array.isArray(w.warnings)) {
        const p = str(w.path) ?? ''
        for (const inner of parsePreviewIssues(w.warnings)) {
          warnings.push({ path: p, code: inner.code, message: inner.message, ...(inner.expected ? { expected: inner.expected } : {}), ...(inner.fix ? { fix: inner.fix } : {}) })
        }
      } else if (typeof w.code === 'string') {
        warnings.push({
          path: str(w.path) ?? '',
          code: w.code,
          message: str(w.message) ?? str(w.fix) ?? w.code,
          ...(str(w.expected) ? { expected: str(w.expected) } : {}),
          ...(str(w.fix) ? { fix: str(w.fix) } : {}),
        })
      }
    }
  }

  return {
    ok: true,
    changesetId,
    importedCount: num(o.importedCount) ?? imported.length,
    skippedCount: num(o.skippedCount) ?? skipped.length,
    renamedCount: num(o.renamedCount) ?? 0,
    pendingFixCount: num(o.pendingFixCount) ?? 0,
    sealedCount: num(o.sealedCount) ?? imported.filter((x) => x.zone === 'sealed').length,
    attachmentsUploaded: num(o.attachmentsUploaded) ?? 0,
    baseConvertedCount: num(o.baseConvertedCount) ?? 0,
    tasksConvertedCount: num(o.tasksConvertedCount) ?? 0,
    dayPlannerCount: num(o.dayPlannerCount) ?? 0,
    unconvertedBases,
    skipped,
    warnings,
  }
}

export const localBackend: DocBackend = {
  kind: 'local',
  async list() { return [] },
  async get() { return null },
  async commit() { return { ok: true, changesetId: '', revisions: [], local: true } },
  async revert() { return { ok: false, code: 'E_NOT_FOUND', message: 'no hub' } },
  async approve() { throw new ApiError('E_UNAUTHENTICATED', 'no hub configured') },
  async listFolders() { return [] },
  async createFolder() { return { ok: true, folders: [], local: true } },
  async deleteFolder() { return { ok: true, folders: [], local: true } },
  async move() { return { ok: true, moved: [], movedFolders: [], updatedLinks: [], folders: [], local: true } },
  async search() { return { mode: 'substring', hits: [] } },
  async previewObsidian() { throw new ApiError('E_UNAUTHENTICATED', 'no hub configured') },
  async applyObsidian() { throw new ApiError('E_UNAUTHENTICATED', 'no hub configured') },
}

export function createHttpBackend(client: HubClient): DocBackend {
  return {
    kind: 'http',
    async list() {
      const out: { path: string; revision: number; lang: 'zh' | 'en'; updatedAt: number; session?: string }[] = []
      let after: string | undefined
      for (let page = 0; page < 50; page++) {   // 50 x 200 docs is far beyond a personal vault; stops a runaway cursor
        const r = await client.get<{ docs: { path: string; session?: string; revision: number; lang: 'zh' | 'en'; updated_at: number }[]; nextCursor: string | null }>('/api/v1/docs', { query: { limit: 200, after } })
        for (const d of r.docs) out.push({ path: d.path, revision: d.revision, lang: d.lang, updatedAt: d.updated_at, ...(typeof d.session === 'string' ? { session: d.session } : {}) })
        if (!r.nextCursor) break
        after = r.nextCursor
      }
      return out
    },
    async get(path, opts) {
      try {
        const encoded = path.split('/').map((s) => encodeURIComponent(s)).join('/')
        const query = opts?.revision !== undefined ? { revision: opts.revision } : undefined
        const r = await client.get<{ doc: { path: string; revision: number; body: string; lang: 'zh' | 'en'; updated_at: number; session?: string } }>(`/api/v1/docs/${encoded}`, query ? { query } : undefined)
        return {
          path: r.doc.path,
          revision: r.doc.revision,
          body: r.doc.body,
          lang: r.doc.lang,
          updatedAt: r.doc.updated_at,
          ...(typeof r.doc.session === 'string' && r.doc.session ? { session: r.doc.session } : {}),
        }
      } catch (e) { if (e instanceof ApiError && (e.code === 'E_NOT_FOUND' || e.code === 'E_DOC_NOT_FOUND')) return null; throw e }
    },
    async commit(req) {
      const body = {
        session: UI_SESSION, lang: req.lang, description: req.description ?? '',
        writes: req.body === null ? [] : [{ path: req.path, body: req.body, ...(req.baseRevision !== undefined ? { base_revision: req.baseRevision } : {}) }],
        deletes: req.body === null ? [{ path: req.path, ...(req.baseRevision !== undefined ? { base_revision: req.baseRevision } : {}) }] : [],
        ...(req.approvalToken ? { approvalToken: req.approvalToken } : {}),
      }
      const r = await client.raw('POST', '/api/v1/docs/commit', { body })
      if (isObj(r.json) && r.json.ok === true) {
        const warnings = parseCommitWarnings(r.json.warnings)
        return {
          ok: true,
          changesetId: String(r.json.changeset_id ?? ''),
          revisions: (r.json.revisions as { path: string; revision: number }[]) ?? [],
          ...(warnings.length ? { warnings } : {}),
        }
      }
      if (isObj(r.json) && r.json.ok === false && typeof r.json.code === 'string') {
        return { ok: false, code: r.json.code, issues: Array.isArray(r.json.issues) ? (r.json.issues as PathIssues[]) : [], ...(Array.isArray(r.json.approvalPaths) ? { approvalPaths: r.json.approvalPaths as string[] } : {}) }
      }
      throw errorFromResponse(r.status, r.json)   // transport / auth / validation of the request itself
    },
    async revert(changesetId) {
      const r = await client.raw('POST', `/api/v1/docs/revert/${encodeURIComponent(changesetId)}`, { body: { session: UI_SESSION } })
      if (isObj(r.json) && r.json.ok === true) return { ok: true, changesetId: String(r.json.changeset_id) }
      if (isObj(r.json) && r.json.ok === false) return { ok: false, code: String(r.json.code), message: String(r.json.message ?? ''), ...(Array.isArray(r.json.paths) ? { paths: r.json.paths as string[] } : {}) }
      throw errorFromResponse(r.status, r.json)
    },
    async approve(items) { return client.post<{ token: string; expiresAt: number }>('/api/v1/docs/approvals', { session: UI_SESSION, items }) },
    async listFolders() {
      const r = await client.get<{ folders?: string[] }>('/api/v1/docs/folders')
      return Array.isArray(r.folders) ? r.folders : []
    },
    async createFolder(path) {
      const r = await client.raw('POST', '/api/v1/docs/folders', { body: { path } })
      if (isObj(r.json) && r.json.ok === true) return { ok: true, folders: Array.isArray(r.json.folders) ? (r.json.folders as string[]) : [] }
      if (isObj(r.json) && r.json.ok === false && typeof r.json.code === 'string') return { ok: false, code: r.json.code, message: typeof r.json.message === 'string' ? r.json.message : undefined }
      throw errorFromResponse(r.status, r.json)
    },
    async deleteFolder(path, recursive = false) {
      const r = await client.raw('DELETE', '/api/v1/docs/folders', { body: { path, recursive, session: UI_SESSION } })
      if (isObj(r.json) && r.json.ok === true) return { ok: true, folders: Array.isArray(r.json.folders) ? (r.json.folders as string[]) : [], ...(typeof r.json.changeset_id === 'string' ? { changesetId: r.json.changeset_id } : {}) }
      if (isObj(r.json) && r.json.ok === false && typeof r.json.code === 'string') return { ok: false, code: r.json.code, message: typeof r.json.message === 'string' ? r.json.message : undefined }
      throw errorFromResponse(r.status, r.json)
    },
    async move(from, to, kind = 'auto') {
      const r = await client.raw('POST', '/api/v1/docs/move', { body: { from, to, kind, session: UI_SESSION } })
      if (isObj(r.json) && r.json.ok === true) {
        return {
          ok: true,
          ...(typeof r.json.changeset_id === 'string' ? { changesetId: r.json.changeset_id } : {}),
          moved: Array.isArray(r.json.moved) ? (r.json.moved as { from: string; to: string }[]) : [],
          movedFolders: Array.isArray(r.json.movedFolders) ? (r.json.movedFolders as { from: string; to: string }[]) : [],
          updatedLinks: Array.isArray(r.json.updatedLinks) ? (r.json.updatedLinks as string[]) : [],
          folders: Array.isArray(r.json.folders) ? (r.json.folders as string[]) : [],
        }
      }
      if (isObj(r.json) && r.json.ok === false && typeof r.json.code === 'string') return { ok: false, code: r.json.code, message: typeof r.json.message === 'string' ? r.json.message : undefined }
      throw errorFromResponse(r.status, r.json)
    },
    async search(q, opts = {}) {
      const r = await client.get<unknown>('/api/v1/docs-search', {
        query: {
          q,
          ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
          ...(opts.prefix ? { prefix: opts.prefix } : {}),
          ...(opts.lang ? { lang: opts.lang } : {}),
          ...(opts.mode ? { mode: opts.mode } : {}),
        },
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
      return parseSearchResponse(r)
    },
    async previewObsidian(req) {
      const collisionStrategy = req.collisionStrategy ?? 'rename'
      const body = {
        files: req.files,
        options: req.options,
        collisionStrategy,
        onCollision: collisionStrategy,
      }
      const r = await client.post<unknown>('/api/v1/docs/import/obsidian/preview', body, {
        ...(req.signal ? { signal: req.signal } : {}),
        timeoutMs: 60_000,
      })
      return parseObsidianPreviewResponse(r)
    },
    async applyObsidian(req) {
      const collisionStrategy = req.onCollision ?? req.collisionStrategy ?? 'rename'
      const body = {
        files: req.files,
        options: req.options,
        collisionStrategy,
        onCollision: collisionStrategy,
        onInvalid: req.onInvalid ?? 'skip',
        session: UI_SESSION,
        ...(req.description ? { description: req.description } : {}),
      }
      const r = await client.post<unknown>('/api/v1/docs/import/obsidian/apply', body, {
        ...(req.signal ? { signal: req.signal } : {}),
        timeoutMs: 120_000,
      })
      return parseObsidianApplyResponse(r)
    },
  }
}

let httpCache: { client: HubClient; backend: DocBackend } | undefined
/** Runtime selection: a configured hub -> http, else the local (today's) behaviour. */
export function selectDocBackend(makeClient: () => HubClient): DocBackend {
  if (!getHub()) return localBackend
  const client = makeClient()
  if (httpCache?.client !== client) httpCache = { client, backend: createHttpBackend(client) }
  return httpCache.backend
}
