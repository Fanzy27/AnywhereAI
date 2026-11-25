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

export interface CommitRequest { path: string; body: string | null; baseRevision?: number; lang: 'zh' | 'en'; description?: string; approvalToken?: string }

export interface DocBackend {
  readonly kind: 'local' | 'http'
  list(): Promise<{ path: string; revision: number; lang: 'zh' | 'en'; updatedAt: number }[]>
  get(path: string): Promise<RemoteDoc | null>
  commit(req: CommitRequest): Promise<CommitOutcome>
  revert(changesetId: string): Promise<{ ok: true; changesetId: string } | { ok: false; code: string; message: string; paths?: string[] }>
  /** Mint a one-time approval token for exactly these (path, body) pairs (system/home, system/nav, …). */
  approve(items: { path: string; body: string | null }[]): Promise<{ token: string; expiresAt: number }>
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
