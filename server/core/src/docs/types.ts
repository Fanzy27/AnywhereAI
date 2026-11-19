/** Document write pipeline: shared types and Zod input schemas. Own work. */
import { z } from 'zod'
import type { QueryResult, QueryResultRow } from 'pg'
import { MAX_PATH_LEN } from '@anywhereai/docs'

/** Vault-relative document path: no leading/trailing slash, no empty / `.` / `..` segments, no control chars or backslashes. */
/** Anything with a parameterised `query(sql, values)`: Db, a pool or a transaction client. */
export interface DocQ { query<R extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<R>> }

export function isSafeDocPath(p: string): boolean {
  if (p.length === 0 || p.length > MAX_PATH_LEN || p.startsWith('/') || p.endsWith('/')) return false
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') return false
    if (/[\u0000-\u001f\u007f\\]/.test(seg)) return false
  }
  return true
}
export const DocPath = z.string().min(1).max(MAX_PATH_LEN).refine(isSafeDocPath, 'invalid document path')
export const Lang = z.enum(['zh', 'en'])
export const SessionStr = z.string().min(1).max(200)
export const MAX_BODY_CHARS = 1_000_000
export const MAX_BATCH = 200

const BaseRev = z.number().int().min(0).optional()
export const WriteSchema = z.object({ path: DocPath, body: z.string().max(MAX_BODY_CHARS), base_revision: BaseRev })
export const DeleteSchema = z.object({ path: DocPath, base_revision: BaseRev })

export const CommitInputSchema = z.object({
  session: SessionStr,
  /** hub/agent session id used for guide receipts; defaults to `session` */
  sessionId: SessionStr.optional(),
  lang: Lang,
  /** who writes: agents are subject to the guide and core-lock checks. The HTTP layer derives it from the token; direct callers choose. */
  source: z.enum(['human', 'agent', 'sync']).default('agent'),
  writes: z.array(WriteSchema).max(MAX_BATCH).default([]),
  deletes: z.array(DeleteSchema).max(MAX_BATCH).default([]),
  description: z.string().max(500).default(''),
  approvalToken: z.string().min(8).max(200).optional(),
  /** the agent's declared doc_scope (path prefixes it may write inside core dirs). Never taken from an untrusted body: see routes.ts. */
  docScope: z.array(z.string().min(1).max(MAX_PATH_LEN)).max(100).default([]),
}).superRefine((v, ctx) => {
  if (v.writes.length + v.deletes.length === 0) ctx.addIssue({ code: 'custom', message: 'a commit needs at least one write or delete' })
  const seen = new Set<string>()
  for (const p of [...v.writes.map((w) => w.path), ...v.deletes.map((d) => d.path)]) {
    if (seen.has(p)) ctx.addIssue({ code: 'custom', message: `path appears more than once: ${p}` })
    seen.add(p)
  }
})
export type CommitInput = z.input<typeof CommitInputSchema>
export type ParsedCommitInput = z.output<typeof CommitInputSchema>

/** Structured validation error, same shape as @anywhereai/docs issues but with `expected` / `fix` always present. */
export interface CommitIssue { code: string; line: number; params: Record<string, string | number>; expected: string; fix: string }
export interface PathIssues { path: string; issues: CommitIssue[] }

export type CommitFailCode = 'E_CONFLICT' | 'E_GUIDE_UNREAD' | 'E_CORE_LOCKED' | 'E_DOC_INVALID' | 'E_APPROVAL_REQUIRED' | 'E_DOC_NOT_FOUND'
export interface CommitOk { ok: true; changeset_id: string; revisions: { path: string; revision: number }[] }
export interface CommitFail { ok: false; code: CommitFailCode; issues: PathIssues[]; /** E_APPROVAL_REQUIRED: the paths that need an approvalToken */ approvalPaths?: string[] }
export type CommitResult = CommitOk | CommitFail

export type RevertFailCode = 'E_NOT_FOUND' | 'E_ALREADY_REVERTED' | 'E_CONFLICT'
export type RevertResult =
  | { ok: true; changeset_id: string; revisions: { path: string; revision: number }[] }
  | { ok: false; code: RevertFailCode; message: string; paths?: string[] }

/** Emitted after a successful commit, once per touched path. docs/ stays decoupled from hub/: the caller wires this to the fanout. */
export interface DocWrittenEvent { kind: 'doc_written'; session: string; payload: { path: string; revision: number; changeset_id: string } }
export type DocEventSink = (e: DocWrittenEvent) => void

export interface DocRow { path: string; session: string; lang: 'zh' | 'en'; revision: number; body: string; body_hash: string; created_at: number; updated_at: number }
