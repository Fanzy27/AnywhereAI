/**
 * HTTP Routes for Worktree Allocation Saga (`workspace_allocations` & `session_workspace_bindings`)
 * and Hardened Typed Device Verbs (`0.2.0` Phase 2B).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { DeviceVerbParamsSchema, Id, ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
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
  pluginId: z.string().min(3).max(85).default('kernel'),
  repoRoot: z.string().min(1).max(4_096).optional(),
  projectSlug: z.string().min(1).max(80).optional(),
  branchName: z.string().min(1).max(256).optional(),
  baseRef: z.string().min(1).max(256).optional(),
  forkPolicy: z.enum(['clone', 'share', 'deny']).optional(),
  forkDirty: z.boolean().optional(),
  sessionId: Id.optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
}).strict()

const BindSessionBody = z.object({
  sessionId: Id,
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

  app.post('/api/v1/devices/:id/verbs', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(DeviceIdParam, req.params)
    const b = parse(CallDeviceVerbBody, req.body ?? {})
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
