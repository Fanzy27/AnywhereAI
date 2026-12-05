/**
 * HTTP routes for Hub data inspection, portable export, conflict preview, and user-selected merge/handoff. Own work.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
import type { Principal } from '../auth/service.ts'
import type { Hub } from '../hub/hub.ts'
import type { MigrationService } from './service.ts'
import { MigrationApplyOptionsSchema, MigrationBundleSchema } from './types.ts'

const LARGE_BUNDLE_BODY_LIMIT = 50 * 1024 * 1024

const ExportBodySchema = z.object({
  includeSecrets: z.boolean().default(false),
  includeInlineAssets: z.boolean().default(true),
  sourceLabel: z.string().max(120).optional(),
}).default({ includeSecrets: false, includeInlineAssets: true })

const ApplyBodySchema = z.object({
  bundle: MigrationBundleSchema,
  options: MigrationApplyOptionsSchema,
})

const PreviewBodySchema = z.object({
  bundle: MigrationBundleSchema,
})

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const r = schema.safeParse(raw)
  if (!r.success) {
    throw new ProtocolError('E_VALIDATION', 'invalid migration payload', {
      issues: issuesOf(r.error) as unknown as JsonValue,
    })
  }
  return r.data
}

export interface MigrationRouteDeps {
  hub: Hub
  service: MigrationService
  clientAuth: (req: FastifyRequest, need?: 'read' | 'write' | 'full') => Promise<Principal>
}

export function registerMigrationRoutes(app: FastifyInstance, { hub, service, clientAuth }: MigrationRouteDeps): void {
  /** Read-only summary of user data & Chief state on this Hub (pre-flight conflict check). */
  app.get('/api/v1/migration/summary', async (req) => {
    await clientAuth(req, 'read')
    return { summary: await service.getDataSummary() }
  })

  /** Export a portable bundle of this Hub's documents, assets, Chief history, and structured settings. */
  app.post('/api/v1/migration/export', async (req) => {
    const p = await clientAuth(req, 'full')
    const body = parse(ExportBodySchema, req.body ?? {})
    const bundle = await service.exportBundle({
      includeSecrets: body.includeSecrets,
      includeInlineAssets: body.includeInlineAssets,
      ...(body.sourceLabel ? { sourceLabel: body.sourceLabel } : {}),
    })
    await hub.auth.audit(p, 'migration.export', 'hub', bundle.sourceHubId, {
      docs: bundle.docs.length,
      assets: bundle.assets.length,
      chiefSessions: bundle.chiefSessions.length,
      includeSecrets: body.includeSecrets,
    })
    return { bundle }
  })

  /** Read-only diff preview comparing an incoming bundle against this Hub. */
  app.post('/api/v1/migration/preview', { bodyLimit: LARGE_BUNDLE_BODY_LIMIT }, async (req) => {
    await clientAuth(req, 'read')
    const { bundle } = parse(PreviewBodySchema, req.body ?? {})
    return { preview: await service.previewMerge(bundle) }
  })

  /** Apply a user-selected migration plan (server_only / merge / local_override + Chief archive/handoff). */
  app.post('/api/v1/migration/apply', { bodyLimit: LARGE_BUNDLE_BODY_LIMIT }, async (req) => {
    const p = await clientAuth(req, 'full')
    const { bundle, options } = parse(ApplyBodySchema, req.body ?? {})
    const report = await service.applyBundle(bundle, options)
    await hub.auth.audit(p, 'migration.apply', 'hub', bundle.sourceHubId, {
      strategy: report.strategy,
      docConflictPolicy: report.docConflictPolicy,
      chiefPolicy: report.chiefPolicy,
      docsImported: report.docs.imported,
      docsUpdated: report.docs.updated,
      docsMerged: report.docs.merged,
      conflictCopies: report.docs.conflictCopies.length,
      chiefArchived: report.chief.archivedSessionIds.length,
      chiefWakeEnqueued: report.chief.wakeEnqueued,
      backupFile: report.backupFile ?? null,
    })
    return { report }
  })
}
