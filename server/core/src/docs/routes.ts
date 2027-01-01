/**
 * HTTP routes under /api/v1/docs (+ /api/v1/search). Own work. Every body/query/param goes through Zod.
 *  - auth: `Authorization: Bearer`. admin + client tokens act as `human`; device tokens act as `agent` (guide + core-lock checks apply, cannot use the
 *    `system` session, cannot mint approvals, cannot revert). Token scopes: commit / revert / approvals need `write` (read tokens get E_FORBIDDEN);
 *    the admin token is `full`.
 *  - rate limits: shared per-IP REST limiter + a per-principal write limiter (AA_DOC_WRITES_PER_MIN, default 120/min) on commit/revert/approvals/mark-read.
 *  - failures of a commit are returned as the CommitResult itself ({ok:false, code, issues}) with an HTTP status derived from `code`.
 *  - multi-segment doc paths: GET /api/v1/docs/* accepts real multi-segment paths (projects/paper-a/log) and the legacy
 *    URL-encoded single-segment form (projects%2Fpaper-a%2Flog) — both decode to the same validated path. Revisions
 *    are served at GET /api/v1/docs/revisions/* to avoid a trailing /revisions segment ambiguity with the wildcard.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ProtocolError, httpStatusOf, issuesOf, type JsonValue } from '@anywhereai/protocol'
import type { Hub } from '../hub/hub.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import { requireScope, type Principal } from '../auth/service.ts'
import { RateLimiter } from '../util/ratelimit.ts'
import { commit, notifyDocAccessChanged, SYSTEM_SESSION, type DocDeps } from './commit.ts'
import { isSealedPath } from './paths.ts'
import { DOC_ASSET_MAX_BYTES, DocAssetStore } from './assets.ts'
import { revert } from './revert.ts'
import { registerDocSync } from './sync.ts'
import { markGuideRead } from './guides.ts'
import { ApprovalStore } from './approvals.ts'
import { scrubMemoryAfterAccessRevoke, syncMemoryAtlas } from './memory.ts'
import { createFolder, deleteFolder, listFolders } from './folders.ts'
import { movePath, type MoveFailCode } from './move.ts'
import { getDoc, getRevisions, listDocs, searchDocs } from './query.ts'
import { detectPgvectorReady, type EmbeddingClient } from './embeddings.ts'
import { getTokenizerStatus } from './tokenize.ts'
import { applyObsidianImport, ObsidianApplyInputSchema, ObsidianPreviewInputSchema, previewObsidianImport } from './obsidian.ts'
import { CommitInputSchema, DocPath, Lang, SessionStr, MAX_BODY_CHARS, type CommitFail, type DocEventSink } from './types.ts'

const Limit = z.coerce.number().int().min(1).max(200)
const ListQuery = z.object({ prefix: z.string().max(200).optional(), lang: Lang.optional(), limit: Limit.default(50), after: z.string().max(512).optional() })
const AssetListQuery = z.object({ prefix: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(2000).default(500) })
const AssetGetQuery = z.object({ from: z.string().max(512).optional() })
const GetQuery = z.object({ revision: z.coerce.number().int().min(1).optional() })
const RevQuery = z.object({ limit: Limit.default(50), before: z.coerce.number().int().min(1).optional(), includeBody: z.enum(['true', 'false']).optional() })
const SearchQuery = z.object({ q: z.string().min(1).max(200), limit: Limit.default(20), prefix: z.string().max(200).optional(), lang: Lang.optional(), mode: z.enum(['auto', 'hybrid', 'fts']).optional() })
const PathParam = z.object({ path: DocPath })
const RevertParam = z.object({ changeset_id: z.string().min(1).max(100) })
const RevertBody = z.object({ session: SessionStr.default('ui') })
const AccessQuery = z.object({ path: DocPath })
const AccessBody = z.object({ path: DocPath, access: z.enum(['open', 'read', 'none']) })
const FolderCreateBody = z.object({ path: DocPath })
const FolderDeleteBody = z.object({ path: DocPath, recursive: z.boolean().default(false), session: SessionStr.default('ui') })
const MoveBody = z.object({ from: DocPath, to: DocPath, kind: z.enum(['auto', 'doc', 'folder']).default('auto'), session: SessionStr.default('ui'), lang: Lang.optional(), description: z.string().max(500).optional() })
const MarkReadBody = z.object({ sessionId: SessionStr, session: SessionStr, guidePath: DocPath })
const ApprovalBody = z.object({ session: SessionStr, items: z.array(z.object({ path: DocPath, body: z.string().max(MAX_BODY_CHARS).nullable() })).min(1).max(200), ttlSeconds: z.number().int().min(10).max(3_600).default(600) })

const FAIL_STATUS: Record<CommitFail['code'], number> = { E_CONFLICT: 409, E_GUIDE_UNREAD: 428, E_CORE_LOCKED: 403, E_AGENT_ACCESS: 403, E_SHARD_PATH: 422, E_DOC_INVALID: 422, E_APPROVAL_REQUIRED: 428, E_DOC_NOT_FOUND: 404 }
const MOVE_FAIL_STATUS: Record<MoveFailCode, number> = { E_VALIDATION: 400, E_DOC_NOT_FOUND: 404, E_MOVE_EXISTS: 409, E_MOVE_CYCLE: 422, E_CORE_LOCKED: 403, E_TREE_DEPTH: 422 }

/**
 * Decode a doc path from a Fastify wildcard param (`*`).
 * Fastify stores everything after the prefix in params['*'], URL-decoded (each segment separately).
 * We also accept the legacy form where the entire path was URL-encoded as one segment in the
 * old `:path` slot (e.g. `projects%2Fpaper-a%2Flog`).
 * Returns the decoded path string, or throws E_NOT_FOUND / E_VALIDATION on invalid input.
 */
function decodePath(raw: string | undefined, parse: <T extends z.ZodType>(s: T, v: unknown) => z.infer<T>): string {
  if (raw === undefined || raw === '') throw new ProtocolError('E_NOT_FOUND', 'document not found')
  // Fastify wildcard already URL-decoded each segment; validate directly.
  const { path } = parse(PathParam, { path: raw })
  return path
}

export interface DocRoutesDeps {
  hub: Hub; log: Log; cfg: Config
  emit?: DocEventSink
  approvals?: ApprovalStore
  tokenize?: (text: string) => string
  pgvectorEnabled?: boolean
  embedder?: EmbeddingClient
  /** per-principal write limit per minute; default cfg.AA_DOC_WRITES_PER_MIN */
  writesPerMin?: number
  /** clock for the write limiter (tests) */
  now?: () => number
}

export async function registerDocRoutes(app: FastifyInstance, d: DocRoutesDeps): Promise<{ approvals: ApprovalStore }> {
  await registerDocSync(app,d.hub)
  const approvals = d.approvals ?? new ApprovalStore()
  const rest = new RateLimiter(d.cfg.AA_REST_RATE_PER_MIN, 60_000)
  const writes = new RateLimiter(d.writesPerMin ?? d.cfg.AA_DOC_WRITES_PER_MIN, 60_000, d.now)
  const deps: DocDeps = { db: d.hub.db, log: d.log, emit: d.emit, approvals, tokenize: d.tokenize }

  const bearer = (req: FastifyRequest): string | undefined => { const h = req.headers.authorization; return typeof h === 'string' && h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined }
  const assertDocsEnabled = (): void => {
    if (!d.hub.plugins.isActiveOrUnbootstrapped('anywhere.docs')) {
      throw new ProtocolError('E_PLUGIN_DISABLED', 'Plugin "anywhere.docs" is disabled or uninstalled', {
        pluginId: 'anywhere.docs',
        feature_disabled: true,
      })
    }
  }
  const auth = async (req: FastifyRequest, o: { write?: boolean; scope?: 'write' } = {}): Promise<{ p: Principal; human: boolean }> => {
    rest.hit(req.ip)
    const p = await d.hub.auth.authenticate(bearer(req), req.ip)
    if (o.scope) requireScope(p, o.scope, 'writing documents')
    if (o.write) writes.hit(p.kind === 'admin' ? 'admin' : p.tokenId)
    // Strictly AFTER auth and rate-limit so unauthenticated probes always get 401, never plugin state enumeration!
    assertDocsEnabled()
    return { p, human: p.kind === 'admin' || p.role === 'client' }
  }
  const humanOnly = (human: boolean, what: string): void => { if (!human) throw new ProtocolError('E_FORBIDDEN', `${what} requires a client or admin token`) }
  const isAgentToken = (p: Principal, human: boolean): boolean => !human || (p.kind === 'token' && p.agent === true)
  const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
    const r = schema.safeParse(data)
    if (!r.success) throw new ProtocolError('E_VALIDATION', 'invalid request', { issues: issuesOf(r.error) as unknown as JsonValue })
    return r.data
  }

  app.post('/api/v1/docs/commit', async (req, reply) => {
    const { p, human } = await auth(req, { write: true, scope: 'write' })
    const body = parse(CommitInputSchema, req.body)
    if (!human && body.session === SYSTEM_SESSION) throw new ProtocolError('E_FORBIDDEN', 'the system session is reserved for client and admin tokens')
    // Disk-watcher sync sessions (`vault-replica` / `vault-files`) NEVER acquire human privileges even when a
    // client token is supplied: local disk edits cannot bypass server validation or spoof human attribution.
    const isDiskReplicaSession = body.session === 'vault-replica' || body.session === 'vault-files'
    const source = human && !isDiskReplicaSession && !(p.kind === 'token' && p.agent === true) ? 'human' : 'agent'
    const writer = source === 'human'
      ? (body.session === SYSTEM_SESSION ? { role: 'system' as const } : { role: 'human' as const })
      : { role: 'device_agent' as const }
    const result = await commit({ ...body, source, docScope: [] }, deps, { writer })
    if (!result.ok) {
      void reply.status(FAIL_STATUS[result.code])
      const touchedPaths = [...body.writes.map((w) => w.path), ...body.deletes.map((del) => del.path)]
      const issueCodes = result.issues.flatMap((x) => x.issues.map((i) => i.code))
      if (result.code === 'E_APPROVAL_REQUIRED') {
        d.hub.analytics?.recordDocApprovalRequired({ session: body.session, paths: result.approvalPaths ?? touchedPaths, source })
      }
      d.hub.analytics?.recordDocCommitFailed({ source, session: body.session, code: result.code, paths: touchedPaths, issueCodes })
    } else if (result.changeset_id !== undefined) {
      d.hub.analytics?.recordDocCommit({
        source,
        session: body.session,
        changesetId: result.changeset_id,
        paths: result.revisions.map((r) => r.path),
        withApprovalToken: body.approvalToken !== undefined,
      })
    }
    return result
  })

  app.post('/api/v1/docs/revert/:changeset_id', async (req, reply) => {
    const { human } = await auth(req, { write: true, scope: 'write' })
    humanOnly(human, 'revert')
    const { changeset_id } = parse(RevertParam, req.params)
    const b = parse(RevertBody, req.body ?? {})
    const r = await revert(changeset_id, b.session, deps)
    if (!r.ok) void reply.status(r.code === 'E_NOT_FOUND' ? 404 : 409)
    else d.hub.analytics?.recordDocReverted({ revertedChangesetId: changeset_id, newChangesetId: r.changeset_id, session: b.session, paths: r.revisions.map((x) => x.path) })
    return r
  })

  app.post('/api/v1/docs/guides/mark-read', async (req) => {
    const { p, human } = await auth(req, { write: true, scope: 'write' })
    const b = parse(MarkReadBody, req.body)
    const agent = isAgentToken(p, human)
    if (agent && (b.sessionId === 'vault-files' || b.sessionId === SYSTEM_SESSION || b.session === 'vault-files' || b.session === SYSTEM_SESSION)) {
      throw new ProtocolError('E_FORBIDDEN', 'agent tokens cannot mint guide receipts for internal vault/system sessions')
    }
    return { ok: true, ...(await markGuideRead(b.sessionId, b.session, b.guidePath, d.hub.db, undefined, { excludeSealed: agent })) }
  })

  app.post('/api/v1/docs/memory/refresh', async (req) => {
    const { p, human } = await auth(req, { write: true, scope: 'write' })
    humanOnly(human && !isAgentToken(p, human), 'refreshing memory atlas')
    return await syncMemoryAtlas(deps, { createIfMissing: true })
  })

  app.post('/api/v1/docs/memory/distill', async (req) => {
    const { p, human } = await auth(req, { write: true, scope: 'write' })
    humanOnly(human && !isAgentToken(p, human), 'distilling memory')
    const raw = (req.body ?? {}) as { date?: unknown; timezone?: unknown }
    const date = typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date.trim()) ? raw.date.trim() : undefined
    const timezone = typeof raw.timezone === 'string' && raw.timezone.trim() !== '' ? raw.timezone.trim() : undefined
    if (!d.hub.memoryDistiller) {
      return { ok: false, reason: 'memory_distiller_unavailable' }
    }
    const res = await d.hub.memoryDistiller.runForDate({ ...(date ? { date } : {}), ...(timezone ? { timezone } : {}) })
    return { ok: true, ...res }
  })

  app.get('/api/v1/docs/folders', async (req) => {
    const { p, human } = await auth(req)
    return { folders: await listFolders(d.hub.db, { excludeSealed: isAgentToken(p, human) }) }
  })

  app.post('/api/v1/docs/folders', async (req, reply) => {
    const { p, human } = await auth(req, { write: true, scope: 'write' })
    const b = parse(FolderCreateBody, req.body)
    const agent = isAgentToken(p, human)
    const r = await createFolder(d.hub.db, b.path, d.now, { allowSealed: !agent, excludeSealed: agent })
    if (!r.ok) void reply.status(r.code === 'E_CORE_LOCKED' ? 403 : r.code === 'E_CONFLICT' ? 409 : 400)
    return r
  })

  app.delete('/api/v1/docs/folders', async (req, reply) => {
    const { human } = await auth(req, { write: true, scope: 'write' })
    humanOnly(human, 'deleting folders')
    const b = parse(FolderDeleteBody, req.body ?? req.query ?? {})
    const r = await deleteFolder(d.hub.db, b.path, { recursive: b.recursive, session: b.session, deps })
    if (!r.ok) void reply.status(r.code === 'E_CORE_LOCKED' ? 403 : r.code === 'E_NOT_FOUND' ? 404 : r.code === 'E_CONFLICT' ? 409 : 400)
    return r
  })

  app.post('/api/v1/docs/move', async (req, reply) => {
    const { p, human } = await auth(req, { write: true, scope: 'write' })
    const b = parse(MoveBody, req.body)
    const isHuman = human && !isAgentToken(p, human)
    const r = await movePath({ ...b, source: isHuman ? 'human' : 'agent', writer: isHuman ? { role: 'human' } : { role: 'device_agent' } }, deps)
    if (!r.ok) void reply.status(MOVE_FAIL_STATUS[r.code])
    return r
  })

  app.post('/api/v1/docs/approvals', async (req) => {
    const { human } = await auth(req, { write: true, scope: 'write' })
    humanOnly(human, 'minting approvals')
    const b = parse(ApprovalBody, req.body)
    const minted = approvals.mint(b.session, b.items, b.ttlSeconds * 1000)
    d.hub.analytics?.recordDocApprovalGranted({ session: b.session, paths: b.items.map((i) => i.path) })
    return minted
  })

  // Scoped Obsidian importer plugin with 25 MiB body limit (registered before /api/v1/docs/*)
  await app.register(async (scope) => {
    scope.post('/api/v1/docs/import/obsidian/preview', { bodyLimit: 26_214_400 }, async (req) => {
      const { p, human } = await auth(req)
      humanOnly(human && !(p.kind === 'token' && p.agent === true), 'obsidian import')
      const body = parse(ObsidianPreviewInputSchema, req.body ?? {})
      return previewObsidianImport(d.hub.db, body)
    })
    scope.post('/api/v1/docs/import/obsidian/apply', { bodyLimit: 26_214_400 }, async (req, reply) => {
      const { p, human } = await auth(req, { write: true, scope: 'write' })
      humanOnly(human && !(p.kind === 'token' && p.agent === true), 'obsidian import')
      const body = parse(ObsidianApplyInputSchema, req.body ?? {})
      const result = await applyObsidianImport(body, deps)
      if (!result.ok) void reply.status(FAIL_STATUS[result.code])
      return result
    })
  })

  const search = async (req: FastifyRequest): Promise<unknown> => {
    const { p, human } = await auth(req)
    const q = parse(SearchQuery, req.query)
    return searchDocs(d.hub.db, q.q, {
      ...q,
      tokenize: d.tokenize,
      pgvectorEnabled: d.pgvectorEnabled,
      embedder: d.embedder,
      excludeSealed: isAgentToken(p, human),
    })
  }
  // Register /api/v1/docs/search and /api/v1/docs/search/status BEFORE /api/v1/docs/* so they are not captured by the wildcard doc route.
  app.get('/api/v1/docs/search/status', async (req) => {
    const { p, human } = await auth(req)
    const excludeSealed = isAgentToken(p, human)
    const pgvectorEnabled = Boolean(d.pgvectorEnabled)
    const pgv = await detectPgvectorReady(d.hub.db)
    const pgvectorReady = pgvectorEnabled && pgv.ready
    const filterSql = excludeSealed ? `WHERE agent_access <> 'none' AND lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%'` : ''
    const totalRes = await d.hub.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM documents ${filterSql}`)
    const docsTotal = totalRes.rows[0]?.n ?? 0
    let docsEmbedded = 0
    if (pgv.ready) {
      const embWhere = excludeSealed ? `WHERE agent_access <> 'none' AND lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%' AND embedding IS NOT NULL` : `WHERE embedding IS NOT NULL`
      const embRes = await d.hub.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM documents ${embWhere}`)
      docsEmbedded = embRes.rows[0]?.n ?? 0
    }
    const { engine } = getTokenizerStatus(d.tokenize)
    return {
      pgvectorEnabled,
      pgvectorReady,
      ...(!pgvectorReady ? { pgvectorReason: pgvectorEnabled ? 'pgvector_unavailable' : 'pgvector_disabled' } : {}),
      embedderConfigured: Boolean(d.embedder?.configured),
      embedderModel: d.embedder?.configured ? d.embedder.model : null,
      tokenizer: engine,
      docsTotal,
      docsEmbedded,
    }
  })
  app.get('/api/v1/docs/search', search)
  app.get('/api/v1/docs-search', search)
  app.get('/api/v1/search', search)

  // Vault binary image assets (registered BEFORE /api/v1/docs/* so wildcard doc route never shadows them).
  const assetStore = d.hub.docAssets ?? new DocAssetStore({ db: d.hub.db, dataDir: d.cfg.AA_DATA_DIR, log: d.log, now: d.now })
  d.hub.docAssets = assetStore

  const decodeHeaderValue = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string' || raw.trim() === '') return undefined
    try { return decodeURIComponent(raw.trim()) } catch { return raw.trim() }
  }

  app.get('/api/v1/docs/assets', async (req) => {
    const { p, human } = await auth(req)
    const q = parse(AssetListQuery, req.query ?? {})
    return {
      assets: await assetStore.list({
        ...(q.prefix ? { prefix: q.prefix } : {}),
        limit: q.limit,
        excludeSealed: isAgentToken(p, human),
      }),
    }
  })

  app.get('/api/v1/docs/assets/*', async (req, reply) => {
    const { p, human } = await auth(req)
    const params = req.params as Record<string, string>
    const rawTarget = (params['*'] ?? '').trim()
    if (!rawTarget) throw new ProtocolError('E_NOT_FOUND', 'document asset not found')
    const q = parse(AssetGetQuery, req.query ?? {})
    const excludeSealed = isAgentToken(p, human)
    let row = await assetStore.resolve(rawTarget, { fromDoc: q.from, excludeSealed })
    if (!row && d.hub.vault?.tryIngestAsset && !(excludeSealed && (isSealedPath(rawTarget) || (q.from !== undefined && isSealedPath(q.from))))) {
      const ingested = await d.hub.vault.tryIngestAsset(rawTarget, q.from).catch(() => null)
      if (ingested) {
        row = await assetStore.resolve(ingested, { fromDoc: q.from, excludeSealed })
      }
    }
    if (!row || !assetStore.blobExists(row.sha256)) {
      throw new ProtocolError('E_NOT_FOUND', 'document asset not found')
    }

    const lowerPath = row.path.toLowerCase()
    if (row.media_type === 'text/html' || lowerPath.endsWith('.html') || lowerPath.endsWith('.htm')) {
      throw new ProtocolError('E_FORBIDDEN', 'HTML files cannot be served from the asset endpoint')
    }
    const isSvg = row.media_type === 'image/svg+xml' || lowerPath.endsWith('.svg')
    const responseContentType = row.media_type === 'text/csv' || row.media_type === 'text/tab-separated-values'
      ? `${row.media_type}; charset=utf-8`
      : row.media_type
    const contentDisposition = isSvg ? 'attachment' : 'inline'

    const etag = `"${row.sha256}"`
    const ifNoneMatch = req.headers['if-none-match']
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').map((s) => s.trim()).includes(etag)) {
      void reply.status(304)
      return ''
    }

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : ''
    if (rangeHeader && row.size_bytes > 0) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader)
      if (!m || (m[1] === '' && m[2] === '')) {
        void reply.status(416).header('content-range', `bytes */${String(row.size_bytes)}`)
        return ''
      }
      let start: number
      let end: number
      if (m[1] === '') {
        const suffix = Number(m[2])
        if (!Number.isFinite(suffix) || suffix <= 0) {
          void reply.status(416).header('content-range', `bytes */${String(row.size_bytes)}`)
          return ''
        }
        start = Math.max(0, row.size_bytes - suffix)
        end = row.size_bytes - 1
      } else {
        start = Number(m[1])
        end = m[2] === '' ? row.size_bytes - 1 : Math.min(Number(m[2]), row.size_bytes - 1)
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= row.size_bytes || start > end) {
        void reply.status(416).header('content-range', `bytes */${String(row.size_bytes)}`)
        return ''
      }
      const chunkLen = end - start + 1
      void reply
        .status(206)
        .header('content-type', responseContentType)
        .header('content-length', String(chunkLen))
        .header('content-range', `bytes ${String(start)}-${String(end)}/${String(row.size_bytes)}`)
        .header('accept-ranges', 'bytes')
        .header('etag', etag)
        .header('x-doc-asset-path', encodeURIComponent(row.path))
        .header('access-control-expose-headers', 'x-doc-asset-path,etag,content-range,accept-ranges')
        .header('cache-control', 'private, no-cache')
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('content-disposition', contentDisposition)
      return reply.send(assetStore.openReadStream(row.sha256, { start, end }))
    }

    void reply
      .header('content-type', responseContentType)
      .header('content-length', String(row.size_bytes))
      .header('accept-ranges', 'bytes')
      .header('etag', etag)
      .header('x-doc-asset-path', encodeURIComponent(row.path))
      .header('access-control-expose-headers', 'x-doc-asset-path,etag,accept-ranges')
      .header('cache-control', 'private, no-cache')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('content-disposition', contentDisposition)

    return reply.send(assetStore.openReadStream(row.sha256))
  })

  await app.register(async (scoped) => {
    scoped.setErrorHandler((err: unknown, req, reply) => {
      if (err instanceof ProtocolError) {
        void reply.status(httpStatusOf(err.code)).send({ error: err.toObject() })
        return
      }
      const fe = err as { statusCode?: number; code?: string }
      if (fe.statusCode === 413 || fe.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        const pe = new ProtocolError('E_PAYLOAD_TOO_LARGE', `image exceeds ${String(DOC_ASSET_MAX_BYTES)} byte limit`, { maxBytes: DOC_ASSET_MAX_BYTES })
        void reply.status(413).send({ error: pe.toObject() })
        return
      }
      if (typeof fe.statusCode === 'number' && fe.statusCode >= 400 && fe.statusCode < 500) {
        const pe = new ProtocolError('E_VALIDATION', 'bad request')
        void reply.status(fe.statusCode).send({ error: pe.toObject() })
        return
      }
      req.log.error({ err: (err as Error).stack }, 'unhandled doc asset upload error')
      const pe = new ProtocolError('E_INTERNAL', 'internal error')
      void reply.status(500).send({ error: pe.toObject() })
    })

    scoped.removeAllContentTypeParsers()
    scoped.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body)
    })

    scoped.post('/api/v1/docs/assets', {
      bodyLimit: DOC_ASSET_MAX_BYTES,
      onRequest: async (req) => {
        const ct = req.headers['content-type']
        if (typeof ct === 'string' && ct.trim() === '') delete req.headers['content-type']
      },
    }, async (req, reply) => {
      const { p, human } = await auth(req, { write: true, scope: 'write' })
      const body = req.body
      if (!Buffer.isBuffer(body)) {
        throw new ProtocolError('E_VALIDATION', 'request body must be raw binary image bytes')
      }
      const assetPath = decodeHeaderValue(req.headers['x-asset-path'])
      const docPath = decodeHeaderValue(req.headers['x-doc-path'])
      const fileName = decodeHeaderValue(req.headers['x-asset-name'])
      const mediaType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined
      const session = human ? 'ui' : `agent:${p.kind === 'token' ? p.deviceId : 'unknown'}`
      const asset = await assetStore.save({
        path: assetPath,
        docPath,
        fileName,
        data: body,
        mediaType,
        session,
        allowSealed: !isAgentToken(p, human),
      })
      void reply.status(201)
      return { asset }
    })
  })

  app.delete('/api/v1/docs/assets/*', async (req) => {
    const { human } = await auth(req, { write: true, scope: 'write' })
    humanOnly(human, 'deleting document assets')
    const params = req.params as Record<string, string>
    const assetPath = decodePath(params['*'], parse)
    const removed = await assetStore.remove(assetPath)
    if (!removed) throw new ProtocolError('E_NOT_FOUND', 'document asset not found')
    return { ok: true, path: assetPath }
  })

  app.get('/api/v1/docs', async (req) => {
    const { p, human } = await auth(req)
    const q = parse(ListQuery, req.query)
    return listDocs(d.hub.db, { ...q, excludeSealed: isAgentToken(p, human) })
  })

  // Multi-segment wildcard: GET /api/v1/docs/* accepts paths like `projects/paper-a/log` directly,
  // AND the legacy form where the entire path was URL-encoded as a single segment in `:path`
  // (e.g. /api/v1/docs/projects%2Fpaper-a%2Flog). Fastify matches `:path` only when the
  // whole remainder is a single URL-decoded token with no unencoded slashes, so both forms
  // are handled cleanly by keeping both routes.
  const handleDocGet = async (req: FastifyRequest, path: string): Promise<unknown> => {
    const { p, human } = await auth(req)
    const docPath = decodePath(path, parse)
    const q = parse(GetQuery, req.query)
    const agent = isAgentToken(p, human)
    if (agent) {
      // Return uniform 404 E_DOC_NOT_FOUND for sealed/ and agent_access='none' documents (both latest and ?revision=N)
      // so agents cannot probe whether a hidden document exists.
      if (isSealedPath(docPath)) {
        throw new ProtocolError('E_DOC_NOT_FOUND', 'document not found')
      }
      if (q.revision !== undefined) {
        const cur = await getDoc(d.hub.db, docPath)
        if (cur?.agent_access === 'none') {
          throw new ProtocolError('E_DOC_NOT_FOUND', 'document not found')
        }
      }
    }
    const doc = await getDoc(d.hub.db, docPath, q)
    if (!doc) throw new ProtocolError('E_DOC_NOT_FOUND', 'document not found')
    if (agent && (doc.agent_access === 'none' || isSealedPath(doc.path))) {
      throw new ProtocolError('E_DOC_NOT_FOUND', 'document not found')
    }
    return { doc }
  }
  // Wildcard route (new, multi-segment)
  app.get('/api/v1/docs/*', async (req) => {
    const params = req.params as Record<string, string>
    return handleDocGet(req, params['*'] ?? '')
  })
  // Legacy single-segment encoded form kept for backward compat
  app.get('/api/v1/docs/:path', async (req) => {
    const params = req.params as Record<string, string>
    return handleDocGet(req, params['path'] ?? '')
  })

  // Revisions: served at /api/v1/docs/revisions/* to avoid trailing /revisions colliding with
  // the wildcard above. The legacy single-segment form /api/v1/docs/:path/revisions is also kept.
  const handleRevGet = async (req: FastifyRequest, path: string): Promise<unknown> => {
    const { p, human } = await auth(req)
    const docPath = decodePath(path, parse)
    const agent = isAgentToken(p, human)
    if (agent) {
      if (isSealedPath(docPath)) return { revisions: [], nextBefore: null }
      const cur = await getDoc(d.hub.db, docPath)
      if (cur?.agent_access === 'none') return { revisions: [], nextBefore: null }
    }
    const q = parse(RevQuery, req.query)
    return getRevisions(d.hub.db, docPath, {
      limit: q.limit,
      ...(q.before !== undefined ? { before: q.before } : {}),
      includeBody: q.includeBody === 'true',
      excludeSealed: agent,
    })
  }
  app.get('/api/v1/docs/revisions/*', async (req) => {
    const params = req.params as Record<string, string>
    return handleRevGet(req, params['*'] ?? '')
  })
  app.get('/api/v1/docs/:path/revisions', async (req) => {
    const params = req.params as Record<string, string>
    return handleRevGet(req, params['path'] ?? '')
  })
  // Per-document agent write access. Query form avoids colliding with the docs wildcard routes.
  app.get('/api/v1/doc-access', async (req) => {
    const { p, human } = await auth(req)
    const q = parse(AccessQuery, req.query)
    const agent = isAgentToken(p, human)
    if (agent && isSealedPath(q.path)) throw new ProtocolError('E_DOC_NOT_FOUND', 'document not found')
    const r = await d.hub.db.query<{ path: string; agent_access: string }>('SELECT path, agent_access FROM documents WHERE path=$1', [q.path])
    if (!r.rows[0]) throw new ProtocolError('E_DOC_NOT_FOUND', 'document not found')
    if (agent && r.rows[0].agent_access === 'none') throw new ProtocolError('E_DOC_NOT_FOUND', 'document not found')
    return { path: r.rows[0].path, access: r.rows[0].agent_access }
  })
  app.patch('/api/v1/doc-access', async (req) => {
    const { p, human } = await auth(req, { write: true, scope: 'write' })
    humanOnly(human && !isAgentToken(p, human), 'changing document access')
    const b = parse(AccessBody, req.body ?? {})
    if (isSealedPath(b.path) && b.access !== 'none') {
      throw new ProtocolError('E_FORBIDDEN', 'sealed documents remain permanently inaccessible to agents')
    }
    const ts = (d.now ?? Date.now)()
    const updated = await d.hub.db.tx(async (c) => {
      const r = await c.query<{ path: string; agent_access: string }>(
        'UPDATE documents SET agent_access=$2, updated_at=$3 WHERE path=$1 RETURNING path, agent_access',
        [b.path, b.access, ts],
      )
      if (!r.rows[0]) return null
      if (b.access === 'none') {
        // Retroactively redact history, change stream, and vector embedding so agents cannot read prior versions.
        await c.query(`UPDATE document_revisions SET agent_access = 'none' WHERE path = $1`, [b.path])
        await c.query(`UPDATE document_changes SET agent_access = 'none' WHERE path = $1`, [b.path])
        const hasEmb = await c.query(
          `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'documents' AND column_name = 'embedding' LIMIT 1`,
        )
        if ((hasEmb.rowCount ?? 0) > 0) {
          await c.query(`UPDATE documents SET embedding = NULL WHERE path = $1`, [b.path])
        }
      }
      return r.rows[0]
    })
    if (!updated) throw new ProtocolError('E_DOC_NOT_FOUND', 'document not found')
    await assetStore.syncDocAccess(b.path, b.access).catch(() => undefined)
    if (b.access === 'none') {
      await scrubMemoryAfterAccessRevoke(deps)
    }
    await notifyDocAccessChanged(d.hub.db, [b.path], b.access === 'none')
    return { path: updated.path, access: updated.agent_access }
  })
  return { approvals }
}
