/**
 * Server-side One-Time Obsidian Vault Importer (`preview` + atomic single-changeset `apply`).
 * Uses `@anywhereai/docs/obsidian` for pure vault planning/conversion, `readObsidianZip` for `.zip`
 * input, and commits all documents in ONE atomic changeset (`allowLargeBatch: true`) with `sealed/`
 * `agent_access = 'none'` enforcement and `document_folders` ancestor creation.
 */
import { z } from 'zod'
import { ProtocolError } from '@anywhereai/protocol'
import {
  appendEvent,
  appendVaultPathSuffix,
  parseEvents,
  planObsidianImport,
  type ObsidianFileInput,
  type ObsidianFileOverride,
  type ObsidianImportOptions,
  type ObsidianMessage,
} from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import { commit, MAX_LARGE_BATCH, type DocDeps } from './commit.ts'
import { ancestorDirs, listFolders, notifyFolders } from './folders.ts'
import { rewriteLinksInBody } from './move.ts'
import { readObsidianZip } from './obsidian-zip.ts'
import { isSafeDocPath, Lang, MAX_BODY_CHARS, SessionStr, type AgentAccess, type CommitFail, type CommitWarning, type PathWarnings } from './types.ts'

const OverrideSchema = z.object({
  targetPath: z.string().max(300).optional(),
  type: z.string().max(50).optional(),
  mappedType: z.string().max(50).optional(),
  zone: z.enum(['open', 'personal', 'system', 'sealed']).optional(),
  skip: z.boolean().optional(),
})

const FileInputSchema = z.object({
  path: z.string().min(1).max(500),
  content: z.string().max(MAX_BODY_CHARS).optional(),
  body: z.string().max(MAX_BODY_CHARS).optional(),
  sizeBytes: z.number().int().min(0).optional(),
})

const ImportOptionsSchema = z.object({
  lang: Lang.optional(),
  importDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  overrides: z.record(z.string(), OverrideSchema).optional(),
  attachmentMap: z.record(z.string(), z.string().min(1).max(200)).optional(),
})

export const ObsidianPreviewInputSchema = z.object({
  files: z.array(FileInputSchema).max(MAX_LARGE_BATCH).optional(),
  zipBase64: z.string().max(36_000_000).optional(),
  options: ImportOptionsSchema.optional(),
  lang: Lang.optional(),
  collisionStrategy: z.enum(['skip', 'rename', 'overwrite']).optional(),
  onCollision: z.enum(['skip', 'rename', 'overwrite']).optional(),
  targetOverrides: z.record(z.string(), OverrideSchema).optional(),
}).refine((v) => (v.files !== undefined && v.files.length > 0) || (typeof v.zipBase64 === 'string' && v.zipBase64.trim().length > 0), {
  message: 'either files[] or zipBase64 is required',
})

export const ObsidianApplyInputSchema = ObsidianPreviewInputSchema.safeExtend({
  onInvalid: z.enum(['reject', 'skip']).default('reject'),
  session: SessionStr.default('import:obsidian'),
  description: z.string().max(500).optional(),
})

export type ObsidianPreviewInput = z.input<typeof ObsidianPreviewInputSchema>
export type ObsidianApplyInput = z.input<typeof ObsidianApplyInputSchema>

export interface ObsidianPreviewItem {
  sourcePath: string
  targetPath: string
  mappedType: string
  zone: 'open' | 'personal' | 'system' | 'sealed'
  sealed: boolean
  action: 'create' | 'skip' | 'rename' | 'pending_fix'
  baseConvertedCount: number
  tasksConvertedCount: number
  dayPlannerCount: number
  warnings: ObsidianMessage[]
  issues: ObsidianMessage[]
}

export interface ObsidianWarningEntry extends PathWarnings {
  code: string
  message: string
}

export interface ObsidianPreviewResponse {
  ok: true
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
    collisions: number
    invalidDocs: number
    warningCount: number
  }
  items: ObsidianPreviewItem[]
  unconvertedBases: { sourcePath: string; targetPath: string; reason: string }[]
  skipped: { sourcePath: string; targetPath?: string; reason: string }[]
  warnings: ObsidianWarningEntry[]
}

export interface ObsidianApplySuccess {
  ok: true
  changesetId: string
  changeset_id: string
  undoId: string
  importedCount: number
  skippedCount: number
  renamedCount: number
  pendingFixCount: number
  sealedCount: number
  baseConvertedCount: number
  tasksConvertedCount: number
  dayPlannerCount: number
  imported: { sourcePath: string; targetPath: string; revision: number; type: string; zone: string }[]
  skipped: { sourcePath: string; targetPath?: string; reason: string }[]
  unconvertedBases: { sourcePath: string; targetPath: string; reason: string }[]
  warnings: ObsidianWarningEntry[]
  folders: string[]
}

function resolveInputs(input: {
  files?: { path: string; content?: string; body?: string; sizeBytes?: number }[] | undefined
  zipBase64?: string | undefined
  options?: z.infer<typeof ImportOptionsSchema> | undefined
  lang?: 'zh' | 'en' | undefined
  targetOverrides?: Record<string, ObsidianFileOverride> | undefined
}): { files: ObsidianFileInput[]; options: ObsidianImportOptions } {
  const files: ObsidianFileInput[] = input.zipBase64
    ? readObsidianZip(input.zipBase64)
    : (input.files ?? []).map((f) => ({
        path: f.path,
        ...(f.content !== undefined ? { content: f.content } : {}),
        ...(f.body !== undefined ? { body: f.body } : {}),
        ...(f.sizeBytes !== undefined ? { sizeBytes: f.sizeBytes } : {}),
      }))
  if (files.length > MAX_LARGE_BATCH) {
    throw new ProtocolError('E_VALIDATION', `vault exceeds maximum ${String(MAX_LARGE_BATCH)} files per import`)
  }
  const mergedOverrides = {
    ...(input.options?.overrides ?? {}),
    ...(input.targetOverrides ?? {}),
  }
  const options: ObsidianImportOptions = {
    lang: input.options?.lang ?? input.lang ?? 'zh',
    ...(input.options?.importDate ? { importDate: input.options.importDate } : {}),
    ...(Object.keys(mergedOverrides).length > 0 ? { overrides: mergedOverrides } : {}),
    ...(input.options?.attachmentMap ? { attachmentMap: input.options.attachmentMap } : {}),
  }
  return { files, options }
}

function nextFreeTarget(desired: string, takenLower: ReadonlySet<string>): string {
  const base = appendVaultPathSuffix(desired, '-imported')
  if (!takenLower.has(base.toLowerCase())) return base
  let n = 2
  while (true) {
    const cand = appendVaultPathSuffix(desired, `-imported-${String(n++)}`)
    if (!takenLower.has(cand.toLowerCase())) return cand
  }
}

function toWarningEntry(path: string, msgs: readonly ObsidianMessage[]): ObsidianWarningEntry {
  const warnings: CommitWarning[] = msgs.map((m) => ({
    code: m.code,
    line: m.line,
    params: m.params ?? {},
    expected: m.expected ?? m.message,
    fix: m.fix ?? '',
  }))
  return {
    path,
    code: msgs[0]!.code,
    message: msgs.map((m) => m.message).join('; '),
    warnings,
  }
}

export async function previewObsidianImport(db: Db, raw: ObsidianPreviewInput): Promise<ObsidianPreviewResponse> {
  const parsed = ObsidianPreviewInputSchema.parse(raw)
  const { files, options } = resolveInputs(parsed)
  const strategy = parsed.collisionStrategy ?? parsed.onCollision ?? 'rename'
  const plan = planObsidianImport(files, options)

  const candidatePaths = [...new Set([...plan.docs.map((d) => d.targetPath), ...plan.calendarDocs.map((c) => c.path)])]
  const existingMap = new Map<string, { revision: number; body: string }>()
  if (candidatePaths.length > 0) {
    const r = await db.query<{ path: string; revision: number; body: string }>(
      'SELECT path, revision, body FROM documents WHERE path = ANY($1::text[])',
      [candidatePaths],
    )
    for (const row of r.rows) existingMap.set(row.path, { revision: row.revision, body: row.body })
  }

  // When renaming on collision, inspect all existing DB paths (case-insensitively) so preview matches apply exactly
  const allDbPathsLower = strategy === 'rename' && existingMap.size > 0
    ? new Set((await db.query<{ path: string }>('SELECT path FROM documents')).rows.map((r) => r.path.toLowerCase()))
    : new Set([...existingMap.keys()].map((p) => p.toLowerCase()))
  for (const d of plan.docs) allDbPathsLower.add(d.targetPath.toLowerCase())

  let toCreate = 0
  let toRename = 0
  let toSkip = plan.skipped.length
  let collisions = 0
  let pendingFixCount = 0
  const items: ObsidianPreviewItem[] = []
  const warnings: ObsidianWarningEntry[] = []

  for (const d of plan.docs) {
    let targetPath = d.targetPath
    let action: ObsidianPreviewItem['action'] = d.issues.length > 0 ? 'pending_fix' : 'create'

    if (existingMap.has(d.targetPath)) {
      collisions++
      if (strategy === 'skip') {
        action = 'skip'
        toSkip++
      } else if (strategy === 'rename') {
        targetPath = nextFreeTarget(d.targetPath, allDbPathsLower)
        allDbPathsLower.add(targetPath.toLowerCase())
        if (d.issues.length > 0) {
          action = 'pending_fix'
        } else {
          action = 'rename'
          toRename++
        }
      } else {
        // overwrite
        if (action === 'create') toCreate++
      }
    } else {
      if (action === 'create') toCreate++
    }

    if (action === 'pending_fix') pendingFixCount++
    if (d.warnings.length > 0) warnings.push(toWarningEntry(targetPath, d.warnings))

    items.push({
      sourcePath: d.sourcePath,
      targetPath,
      mappedType: d.mappedType,
      zone: d.zone,
      sealed: d.sealed,
      action,
      baseConvertedCount: d.baseConvertedCount,
      tasksConvertedCount: d.tasksConvertedCount,
      dayPlannerCount: d.dayPlannerCount,
      warnings: d.warnings,
      issues: d.issues,
    })
  }

  for (const cal of plan.calendarDocs) {
    if (!existingMap.has(cal.path)) toCreate++
  }

  for (const att of plan.attachments) {
    items.push({
      sourcePath: att.sourcePath,
      targetPath: att.attachmentId ? `/api/v1/attachments/${att.attachmentId}` : att.sourcePath,
      mappedType: 'attachment',
      zone: 'open',
      sealed: false,
      action: att.attachmentId ? 'create' : 'skip',
      baseConvertedCount: 0,
      tasksConvertedCount: 0,
      dayPlannerCount: 0,
      warnings: [],
      issues: [],
    })
  }

  return {
    ok: true,
    summary: {
      totalFiles: plan.summary.totalFiles,
      mappedDocs: plan.summary.mappedDocs,
      toCreate,
      toRename,
      toSkip,
      pendingFixCount,
      sealedCount: plan.summary.sealedCount,
      baseConvertedCount: plan.summary.baseConvertedCount,
      tasksConvertedCount: plan.summary.tasksConvertedCount,
      dayPlannerCount: plan.summary.dayPlannerCount,
      attachmentCount: plan.summary.attachmentCount,
      calendarDocs: plan.summary.calendarDocs,
      unconvertedBasesCount: plan.summary.unconvertedBasesCount,
      collisions,
      invalidDocs: plan.summary.invalidDocs,
      warningCount: plan.summary.warningCount,
    },
    items,
    unconvertedBases: plan.unconvertedBases,
    skipped: plan.skipped,
    warnings,
  }
}

export async function applyObsidianImport(
  raw: ObsidianApplyInput,
  deps: DocDeps,
): Promise<ObsidianApplySuccess | CommitFail> {
  const parsed = ObsidianApplyInputSchema.parse(raw)
  const { files, options } = resolveInputs(parsed)
  const strategy = parsed.collisionStrategy ?? parsed.onCollision ?? 'rename'
  const lang = options.lang ?? 'zh'
  const plan = planObsidianImport(files, options)

  const candidatePaths = [...new Set([...plan.docs.map((d) => d.targetPath), ...plan.calendarDocs.map((c) => c.path)])]
  const existingMap = new Map<string, { revision: number; body: string }>()
  if (candidatePaths.length > 0) {
    const r = await deps.db.query<{ path: string; revision: number; body: string }>(
      'SELECT path, revision, body FROM documents WHERE path = ANY($1::text[])',
      [candidatePaths],
    )
    for (const row of r.rows) existingMap.set(row.path, { revision: row.revision, body: row.body })
  }

  // When renaming on collision, check all existing DB docs (case-insensitively) so renamed paths are guaranteed free
  const allDbPathsLower = strategy === 'rename' && existingMap.size > 0
    ? new Set((await deps.db.query<{ path: string }>('SELECT path FROM documents')).rows.map((r) => r.path.toLowerCase()))
    : new Set([...existingMap.keys()].map((p) => p.toLowerCase()))
  for (const d of plan.docs) allDbPathsLower.add(d.targetPath.toLowerCase())

  const skipped: { sourcePath: string; targetPath?: string; reason: string }[] = [...plan.skipped]
  const renameMap = new Map<string, string>()
  let renamedCount = 0

  interface PreparedDoc {
    sourcePath: string
    targetPath: string
    mappedType: string
    zone: 'open' | 'personal' | 'system' | 'sealed'
    sealed: boolean
    agentAccess: AgentAccess
    body: string
    baseRevision: number
    warnings: ObsidianMessage[]
    issues: ObsidianMessage[]
  }

  const prepared: PreparedDoc[] = []
  for (const d of plan.docs) {
    if (parsed.onInvalid === 'skip' && d.issues.length > 0) {
      skipped.push({ sourcePath: d.sourcePath, targetPath: d.targetPath, reason: 'invalid_document' })
      continue
    }

    const existing = existingMap.get(d.targetPath)
    let targetPath = d.targetPath
    let baseRevision = 0

    if (existing) {
      if (strategy === 'skip') {
        skipped.push({ sourcePath: d.sourcePath, targetPath: d.targetPath, reason: 'collision_skipped' })
        continue
      } else if (strategy === 'rename') {
        targetPath = nextFreeTarget(d.targetPath, allDbPathsLower)
        allDbPathsLower.add(targetPath.toLowerCase())
        renameMap.set(d.targetPath, targetPath)
        renamedCount++
      } else {
        baseRevision = existing.revision
      }
    }

    prepared.push({
      sourcePath: d.sourcePath,
      targetPath,
      mappedType: d.mappedType,
      zone: d.zone,
      sealed: d.sealed,
      agentAccess: d.agentAccess,
      body: d.body,
      baseRevision,
      warnings: d.warnings,
      issues: d.issues,
    })
  }

  // Rewrite intra-batch wikilinks if any target paths were renamed due to DB collisions
  if (renameMap.size > 0) {
    for (const p of prepared) {
      p.body = rewriteLinksInBody(p.body, renameMap)
    }
  }

  // Prepare merged calendar/YYYY-MM writes
  const calendarWrites: { path: string; body: string; baseRevision: number }[] = []
  for (const cal of plan.calendarDocs) {
    const existing = existingMap.get(cal.path)
    const events = plan.calendarEvents[cal.month] ?? []
    if (existing) {
      const existingEvents = parseEvents(cal.path, existing.body)
      const existingIds = new Set(existingEvents.map((e) => e.id))
      let mergedBody = existing.body
      for (const ev of events) {
        if (!existingIds.has(ev.id)) {
          mergedBody = appendEvent(mergedBody, ev, { docPath: cal.path })
        }
      }
      if (mergedBody !== existing.body) {
        calendarWrites.push({ path: cal.path, body: mergedBody, baseRevision: existing.revision })
      }
    } else {
      calendarWrites.push({ path: cal.path, body: cal.body, baseRevision: 0 })
    }
  }

  const writes: { path: string; body: string; base_revision: number }[] = []
  const agentAccessByPath = new Map<string, AgentAccess>()
  const seenWritePaths = new Set<string>()
  const writtenPrepared: PreparedDoc[] = []
  const writtenCalendars: { path: string; body: string; baseRevision: number }[] = []

  for (const p of prepared) {
    if (!isSafeDocPath(p.targetPath) || seenWritePaths.has(p.targetPath)) continue
    seenWritePaths.add(p.targetPath)
    writtenPrepared.push(p)
    writes.push({ path: p.targetPath, body: p.body, base_revision: p.baseRevision })
    if (p.agentAccess !== 'open') agentAccessByPath.set(p.targetPath, p.agentAccess)
  }
  for (const cw of calendarWrites) {
    if (seenWritePaths.has(cw.path)) continue
    seenWritePaths.add(cw.path)
    writtenCalendars.push(cw)
    writes.push({ path: cw.path, body: cw.body, base_revision: cw.baseRevision })
  }

  if (writes.length === 0) {
    const folders = await listFolders(deps.db)
    return {
      ok: true,
      changesetId: '',
      changeset_id: '',
      undoId: '',
      importedCount: 0,
      skippedCount: skipped.length,
      renamedCount: 0,
      pendingFixCount: 0,
      sealedCount: 0,
      baseConvertedCount: 0,
      tasksConvertedCount: 0,
      dayPlannerCount: 0,
      imported: [],
      skipped,
      unconvertedBases: plan.unconvertedBases,
      warnings: [],
      folders,
    }
  }

  const commitRes = await commit(
    {
      session: parsed.session,
      lang,
      source: 'human',
      description: parsed.description ?? `Import Obsidian vault (${String(writes.length)} docs)`,
      writes,
      deletes: [],
      docScope: [],
    },
    deps,
    { allowLargeBatch: true, agentAccessByPath },
  )

  if (!commitRes.ok) return commitRes

  const changesetId = commitRes.changeset_id ?? ''
  const revByPath = new Map(commitRes.revisions.map((r) => [r.path, r.revision]))

  // Persist ancestor folders for all imported documents
  const now = (deps.now ?? Date.now)()
  const dirSet = new Set<string>()
  for (const w of writes) {
    if (!w.path.includes('/')) continue
    const parent = w.path.slice(0, w.path.lastIndexOf('/'))
    for (const anc of ancestorDirs(parent)) {
      if (anc === 'system' || anc.startsWith('system/')) continue
      dirSet.add(anc)
    }
  }
  if (dirSet.size > 0) {
    const dirs = [...dirSet].sort()
    await deps.db.tx(async (c) => {
      await c.query(
        'INSERT INTO document_folders (path, created_at, updated_at, changeset_id) SELECT d, $2, $2, $3 FROM unnest($1::text[]) AS d ON CONFLICT (path) DO NOTHING',
        [dirs, now, changesetId || null],
      )
    })
  }
  const folders = await listFolders(deps.db)
  if (dirSet.size > 0) await notifyFolders(deps.db, folders)

  // Combine planner warnings + commit W_SHARD_PATH warnings
  const warningsMap = new Map<string, ObsidianWarningEntry>()
  for (const p of prepared) {
    if (p.warnings.length > 0) warningsMap.set(p.targetPath, toWarningEntry(p.targetPath, p.warnings))
  }
  if (commitRes.warnings) {
    for (const pw of commitRes.warnings) {
      const prev = warningsMap.get(pw.path)
      if (prev) {
        const mergedWarnings = [...prev.warnings, ...pw.warnings]
        warningsMap.set(pw.path, {
          path: pw.path,
          code: prev.code,
          message: `${prev.message}; ${pw.warnings.map((w) => w.expected).join('; ')}`,
          warnings: mergedWarnings,
        })
      } else {
        warningsMap.set(pw.path, {
          path: pw.path,
          code: pw.warnings[0]?.code ?? 'W_SHARD_PATH',
          message: pw.warnings.map((w) => w.expected).join('; '),
          warnings: pw.warnings,
        })
      }
    }
  }

  return {
    ok: true,
    changesetId,
    changeset_id: changesetId,
    undoId: changesetId,
    importedCount: writtenPrepared.length + writtenCalendars.length,
    skippedCount: skipped.length,
    renamedCount,
    pendingFixCount: writtenPrepared.filter((p) => p.issues.length > 0).length,
    sealedCount: writtenPrepared.filter((p) => p.sealed).length,
    baseConvertedCount: plan.summary.baseConvertedCount,
    tasksConvertedCount: plan.summary.tasksConvertedCount,
    dayPlannerCount: plan.summary.dayPlannerCount,
    imported: [
      ...writtenPrepared.map((p) => ({
        sourcePath: p.sourcePath,
        targetPath: p.targetPath,
        revision: revByPath.get(p.targetPath) ?? 1,
        type: p.mappedType,
        zone: p.zone,
      })),
      ...writtenCalendars.map((cw) => ({
        sourcePath: cw.path,
        targetPath: cw.path,
        revision: revByPath.get(cw.path) ?? 1,
        type: 'calendar',
        zone: 'open',
      })),
    ],
    skipped,
    unconvertedBases: plan.unconvertedBases,
    warnings: [...warningsMap.values()],
    folders,
  }
}
