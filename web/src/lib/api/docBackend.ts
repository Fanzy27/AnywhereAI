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
export interface RemoteDoc { path: string; revision: number; body: string; lang: 'zh' | 'en'; updatedAt: number }
export type CommitOutcome =
  | { ok: true; changesetId: string; revisions: { path: string; revision: number }[]; local?: boolean }
  | { ok: false; code: string; issues: PathIssues[]; approvalPaths?: string[]; message?: string }

export type FolderOutcome =
  | { ok: true; folders: string[]; changesetId?: string; local?: boolean }
  | { ok: false; code: string; message?: string }

export type MoveOutcome =
  | { ok: true; changesetId?: string; moved: { from: string; to: string }[]; movedFolders: { from: string; to: string }[]; updatedLinks: string[]; folders: string[]; local?: boolean }
  | { ok: false; code: string; message?: string }

export interface CommitRequest { path: string; body: string | null; baseRevision?: number; lang: 'zh' | 'en'; description?: string; approvalToken?: string }

export interface DocBackend {
  readonly kind: 'local' | 'http'
  list(): Promise<{ path: string; revision: number; lang: 'zh' | 'en'; updatedAt: number }[]>
  get(path: string): Promise<RemoteDoc | null>
  commit(req: CommitRequest): Promise<CommitOutcome>
  revert(changesetId: string): Promise<{ ok: true; changesetId: string } | { ok: false; code: string; message: string; paths?: string[] }>
  /** Mint a one-time approval token for exactly these (path, body) pairs (system/home, system/nav, …). */
  approve(items: { path: string; body: string | null }[]): Promise<{ token: string; expiresAt: number }>
  listFolders(): Promise<string[]>
  createFolder(path: string): Promise<FolderOutcome>
  deleteFolder(path: string, recursive?: boolean): Promise<FolderOutcome>
  move(from: string, to: string, kind?: 'auto' | 'doc' | 'folder'): Promise<MoveOutcome>
}

export const UI_SESSION = 'ui'
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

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
}

export function createHttpBackend(client: HubClient): DocBackend {
  return {
    kind: 'http',
    async list() {
      const out: { path: string; revision: number; lang: 'zh' | 'en'; updatedAt: number }[] = []
      let after: string | undefined
      for (let page = 0; page < 50; page++) {   // 50 x 200 docs is far beyond a personal vault; stops a runaway cursor
        const r = await client.get<{ docs: { path: string; revision: number; lang: 'zh' | 'en'; updated_at: number }[]; nextCursor: string | null }>('/api/v1/docs', { query: { limit: 200, after } })
        for (const d of r.docs) out.push({ path: d.path, revision: d.revision, lang: d.lang, updatedAt: d.updated_at })
        if (!r.nextCursor) break
        after = r.nextCursor
      }
      return out
    },
    async get(path) {
      try {
        const r = await client.get<{ doc: { path: string; revision: number; body: string; lang: 'zh' | 'en'; updated_at: number } }>(`/api/v1/docs/${path}`)
        return { path: r.doc.path, revision: r.doc.revision, body: r.doc.body, lang: r.doc.lang, updatedAt: r.doc.updated_at }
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
      if (isObj(r.json) && r.json.ok === true) return { ok: true, changesetId: String(r.json.changeset_id), revisions: (r.json.revisions as { path: string; revision: number }[]) ?? [] }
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
