/**
 * HTTP Routes for Worktree Allocation Saga (`workspace_allocations` & `session_workspace_bindings`)
 * and Hardened Typed Device Verbs (`0.2.0` Phase 2B).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { DeviceVerbParamsSchema, Id, ProtocolError, issuesOf, requiredScopeForDeviceVerb, type JsonValue } from '@anywhereai/protocol'
import type { Principal } from '../auth/service.ts'
import type { WorkspaceAllocationService, WorkspaceAllocationStatus } from './workspace-allocations.ts'

const AllocationIdParam = z.object({ id: Id })
const DeviceIdParam = z.object({ id: Id })

const ListAllocationsQuery = z.object({
  projectId: Id.optional(),
  deviceId: Id.optional(),
  pluginId: z.string().min(3).max(85).optional(),
  sessionId: Id.optional(),
  status: z.enum(['preparing', 'ready', 'failed', 'releasing', 'released']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

const CreateAllocationBody = z.object({
  deviceId: Id,
  projectId: Id.optional(),
  pluginId: z.string().min(3).max(85),
  repoRoot: z.string().min(1).max(4_096).optional(),
  projectSlug: z.string().min(1).max(80).optional(),
  branchName: z.string().min(1).max(256).optional(),
  baseRef: z.string().min(1).max(256).optional(),
  existingBranch: z.boolean().optional(),
  forkPolicy: z.enum(['clone', 'share', 'deny']).optional(),
  forkDirty: z.boolean().optional(),
  sessionId: Id.optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
}).strict()

const BindSessionBody = z.object({
  sessionId: Id,
}).strict()

const MergeAllocationBody = z.object({
  targetBranch: z.string().min(1).max(256).optional(),
  noFf: z.boolean().optional(),
  message: z.string().min(1).max(2_000).optional(),
  confirmMerge: z.boolean().optional(),
  humanDecisionId: z.string().min(1).max(120).optional(),
}).strict().default({})

/** Strictly non-authoritative workflow metadata only; server-owned fields (`merged`, `keptBranch`, etc.) are forbidden here. */
const PatchAllocationMetaBody = z.object({
  prNumber: z.number().int().min(1).max(1_000_000).optional(),
  prTitle: z.string().min(1).max(240).optional(),
  prBaseRef: z.string().min(1).max(256).optional(),
  raceGroupId: z.string().min(1).max(120).optional(),
  racePrompt: z.string().min(1).max(600).optional(),
  agentId: z.string().min(1).max(160).optional(),
  agentName: z.string().min(1).max(160).optional(),
}).strict()

const ReleaseAllocationBody = z.object({
  deleteBranch: z.boolean().optional(),
  confirmDestructive: z.boolean().optional(),
  humanDecisionId: z.string().min(1).max(120).optional(),
  force: z.boolean().optional(),
}).strict().default({})

const CallDeviceVerbBody = z.object({
  pluginId: z.string().min(3).max(85).optional(),
  projectId: Id.optional(),
  params: DeviceVerbParamsSchema,
}).strict()

function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data)
  if (!r.success) {
    throw new ProtocolError('E_VALIDATION', 'invalid request', { issues: issuesOf(r.error) as unknown as JsonValue })
  }
  return r.data
}

export interface WorkspaceRouteDeps {
  workspaces: WorkspaceAllocationService
  clientAuth: (req: FastifyRequest, need?: 'read' | 'write' | 'full') => Promise<Principal>
  audit: (p: Principal, action: string, targetKind: string | null, targetId: string | null, details: Record<string, unknown>) => Promise<void>
}

export function registerWorkspaceRoutes(app: FastifyInstance, d: WorkspaceRouteDeps): void {
  const { workspaces, clientAuth, audit } = d

  app.get('/api/v1/workspaces/allocations', async (req) => {
    await clientAuth(req, 'read')
    const q = parse(ListAllocationsQuery, req.query ?? {})
    const allocations = await workspaces.listAllocations({
      ...(q.projectId ? { projectId: q.projectId } : {}),
      ...(q.deviceId ? { deviceId: q.deviceId } : {}),
      ...(q.pluginId ? { pluginId: q.pluginId } : {}),
      ...(q.sessionId ? { sessionId: q.sessionId } : {}),
      ...(q.status ? { status: q.status as WorkspaceAllocationStatus } : {}),
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
    })
    return { allocations }
  })

  app.get('/api/v1/workspaces/allocations/:id', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(AllocationIdParam, req.params)
    const allocation = await workspaces.getAllocation(id)
    if (!allocation) throw new ProtocolError('E_NOT_FOUND', `workspace allocation "${id}" not found`, { allocationId: id })
    return { allocation }
  })

  app.post('/api/v1/workspaces/allocations', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const b = parse(CreateAllocationBody, req.body ?? {})
    if (b.pluginId === 'kernel' && p.kind !== 'admin') {
      throw new ProtocolError('E_FORBIDDEN', 'pluginId "kernel" is reserved for admin callers; specify an enabled pluginId', {
        pluginId: b.pluginId,
      })
    }
    const out = await workspaces.allocate(b)
    await audit(p, 'workspace.allocate', 'workspace_allocation', out.allocation.id, {
      deviceId: out.allocation.deviceId,
      projectId: out.allocation.projectId,
      pluginId: out.allocation.pluginId,
      branchName: out.allocation.branchName,
      status: out.allocation.status,
      forkDirty: Boolean(b.forkDirty),
    })
    reply.code(201)
    return { ok: true, ...out }
  })

  app.post('/api/v1/workspaces/allocations/:id/bind', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(AllocationIdParam, req.params)
    const b = parse(BindSessionBody, req.body ?? {})
    const out = await workspaces.bindSession(id, b.sessionId)
    await audit(p, 'workspace.bind', 'workspace_allocation', id, { sessionId: b.sessionId })
    return { ok: true, ...out }
  })

  const handleRelease = async (req: FastifyRequest) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(AllocationIdParam, req.params)
    const b = parse(ReleaseAllocationBody, req.body ?? {})
    const out = await workspaces.release({
      allocationId: id,
      deleteBranch: b.deleteBranch,
      confirmDestructive: b.confirmDestructive,
      humanDecisionId: b.humanDecisionId,
      force: b.force,
    })
    await audit(p, 'workspace.release', 'workspace_allocation', id, {
      removed: out.removed,
      branchDeleted: out.branchDeleted,
      confirmDestructive: Boolean(b.confirmDestructive),
    })
    return out
  }

  app.post('/api/v1/workspaces/allocations/:id/release', handleRelease)
  app.delete('/api/v1/workspaces/allocations/:id', handleRelease)

  app.post('/api/v1/workspaces/allocations/:id/merge', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(AllocationIdParam, req.params)
    const b = parse(MergeAllocationBody, req.body ?? {})
    const out = await workspaces.mergeBranch({
      allocationId: id,
      targetBranch: b.targetBranch,
      noFf: b.noFf,
      message: b.message,
      confirmMerge: b.confirmMerge,
      humanDecisionId: b.humanDecisionId,
    })
    await audit(p, 'workspace.merge', 'workspace_allocation', id, {
      sourceBranch: out.sourceBranch,
      targetBranch: out.targetBranch,
      mergeCommitSha: out.mergeCommitSha,
    })
    return out
  })

  app.patch('/api/v1/workspaces/allocations/:id/meta', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(AllocationIdParam, req.params)
    const b = parse(PatchAllocationMetaBody, req.body ?? {})
    const existing = await workspaces.getAllocation(id)
    if (!existing) throw new ProtocolError('E_NOT_FOUND', `workspace allocation "${id}" not found`, { allocationId: id })
    if (existing.status !== 'ready') {
      throw new ProtocolError('E_CONFLICT', `workspace allocation "${id}" is not ready (status=${existing.status})`, {
        allocationId: id,
        status: existing.status,
      })
    }
    if (existing.pluginId && existing.pluginId !== 'kernel') {
      workspaces.assertPluginPermissions(existing.pluginId, {})
    }
    const allocation = await workspaces.updateAllocationMeta(id, b)
    await audit(p, 'workspace.meta', 'workspace_allocation', id, { keys: Object.keys(b) })
    return { ok: true, allocation }
  })

  app.post('/api/v1/devices/:id/verbs', async (req) => {
    let p = await clientAuth(req, 'read')
    const { id } = parse(DeviceIdParam, req.params)
    const b = parse(CallDeviceVerbBody, req.body ?? {})
    if (requiredScopeForDeviceVerb(b.params.verb) !== 'git.inspect') {
      p = await clientAuth(req, 'write')
    }
    if ((!b.pluginId || b.pluginId === 'kernel') && p.kind !== 'admin') {
      throw new ProtocolError('E_FORBIDDEN', 'an enabled pluginId is required to invoke device verbs', {
        verb: b.params.verb,
      })
    }
    const result = await workspaces.callDeviceVerb(id, b.params as never, {
      pluginId: b.pluginId,
      projectId: b.projectId,
    })
    // Never log oauthToken or raw secrets in audit details!
    await audit(p, 'device.verb', 'device', id, {
      verb: b.params.verb,
      pluginId: b.pluginId ?? null,
      projectId: b.projectId ?? null,
    })
    return { ok: true, result }
  })
}
