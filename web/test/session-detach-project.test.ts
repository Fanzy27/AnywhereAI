/**
 * Frontend regression tests for BUG 2: detaching a session from a project immediately clears
 * project ownership & updates workspace `cwd` across API client, session list cache, sessionStore,
 * sidebar grouping, and implicit handback tracking.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

const loadInlineTsx = async <T = Record<string, unknown>>(code: string): Promise<T> => {
  const out = await build({
    stdin: { contents: code, resolveDir: webRoot, loader: 'tsx' },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.css': 'empty', '.svg': 'text' },
    alias: { zod: resolve(webRoot, 'node_modules/zod') },
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
    banner: { js: cjsBanner },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

test('projectsApi.setSessionProjectDetailed forwards resetWorkspace and returns workspaceReset status while setSessionProject stays compatible', async () => {
  const mod = await loadInlineTsx<{
    run: () => Promise<{ bodies: any[]; detailed: any; compat: any }>
  }>(`
    import { HubClient } from './src/lib/api/client'
    import { createProjectsApi } from './src/lib/api/projects'

    export async function run() {
      const bodies: any[] = []
      const client = new HubClient({
        hub: () => ({ url: 'http://hub.local', token: 'tok' }),
        fetch: (async (_url: any, init: any) => {
          const parsed = JSON.parse(String(init.body || '{}'))
          bodies.push(parsed)
          return new Response(JSON.stringify({
            session: {
              id: 'ses_bug2',
              deviceId: 'dev_win',
              agentId: 'codex',
              title: 'AnywhereAI BUG',
              cwd: 'C:/Users/dev/.anywhereai/workspace',
              noProject: true,
              projectId: null,
              projectPin: 'detached',
              state: 'idle',
              startedBy: 'you',
              writes: true,
              createdAt: 1000,
              lastAt: 2000,
            },
            workspaceReset: parsed.resetWorkspace ? 'applied' : 'deferred',
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }) as any,
      })
      const api = createProjectsApi(client)
      const detailed = await api.setSessionProjectDetailed('ses_bug2', {
        projectId: null,
        pin: 'detached',
        resetWorkspace: true,
      })
      const compat = await api.setSessionProject('ses_bug2', {
        projectId: null,
        pin: 'detached',
      })
      return { bodies, detailed, compat }
    }
  `)

  const res = await mod.run()
  assert.deepEqual(res.bodies[0], { projectId: null, pin: 'detached', resetWorkspace: true })
  assert.equal(res.detailed.workspaceReset, 'applied')
  assert.equal(res.detailed.session.projectId, null)
  assert.equal(res.detailed.session.projectPin, 'detached')
  assert.equal(res.detailed.session.noProject, true)
  assert.equal(res.detailed.session.cwd, 'C:/Users/dev/.anywhereai/workspace')
  assert.equal(res.compat.id, 'ses_bug2')
  assert.equal(res.compat.projectId, null)
})

test('detaching a session immediately updates cached session list, sessionStore meta, and sidebar grouping (project -> temp direct)', async () => {
  const mod = await loadInlineTsx<{
    run: () => {
      beforeGroupCount: number
      beforeUnassignedCount: number
      afterGroupCount: number
      afterUnassignedIds: string[]
      afterSession: any
      storeMetaAfter: any
    }
  }>(`
    import { put, snapshot } from './src/lib/cache'
    import { mapSession } from './src/lib/api/mappers'
    import { patchCachedSessionMeta } from './src/features/live/liveSessionHelpers'
    import { storeSetMeta, storeGet, storeClear } from './src/features/live/sessionStore'
    import { computeProjectSidebarModel } from './src/features/chat/projectSidebar'
    import type { SessionMeta } from './src/lib/api/protocol'

    export function run() {
      storeClear()
      const hk = 'hub-detach-test'
      const initial: SessionMeta = {
        id: 'ses_bug2',
        deviceId: 'dev_win',
        agentId: 'codex',
        title: 'AnywhereAI BUG',
        cwd: 'D:/work/PrivateProj',
        noProject: false,
        projectId: 'prj_priv',
        projectPin: 'auto',
        state: 'idle',
        startedBy: 'you',
        writes: true,
        createdAt: 1000,
        lastAt: 2000,
      }
      put('live:' + hk + ':sessions', [initial], false)
      storeSetMeta(hk, initial.id, initial)

      const projects: any[] = [{
        id: 'prj_priv',
        name: 'PrivateProj',
        slug: 'private-proj',
        deviceId: 'dev_win',
        rootPath: 'D:/work/PrivateProj',
        status: 'active',
        hasBot: false,
        updatedAt: 2000,
        createdAt: 1000,
      }]
      const agents: any[] = [{ id: 'dev_win:codex', kind: 'cli', name: 'Codex', deviceId: 'dev_win' }]

      const beforeMapped = (snapshot<SessionMeta[]>('live:' + hk + ':sessions')?.value ?? []).map(mapSession)
      const beforeModel = computeProjectSidebarModel({
        projects,
        sessions: beforeMapped,
        agents,
        pinned: new Set(),
        filterMode: 'active',
      })

      // Apply authoritative detached response (clears projectId, sets projectPin='detached', resets cwd)
      const detached: SessionMeta = {
        ...initial,
        cwd: 'C:/Users/dev/.anywhereai/workspace',
        noProject: true,
        projectId: null,
        projectPin: 'detached',
      }
      patchCachedSessionMeta(hk, detached)
      storeSetMeta(hk, detached.id, detached)

      const afterMapped = (snapshot<SessionMeta[]>('live:' + hk + ':sessions')?.value ?? []).map(mapSession)
      const afterModel = computeProjectSidebarModel({
        projects,
        sessions: afterMapped,
        agents,
        pinned: new Set(),
        filterMode: 'active',
      })
      const storeMetaAfter = storeGet(hk, detached.id)?.meta
      return {
        beforeGroupCount: beforeModel.projectGroups[0]?.sessions.length ?? 0,
        beforeUnassignedCount: beforeModel.unassignedSessions.length,
        afterGroupCount: afterModel.projectGroups[0]?.sessions.length ?? 0,
        afterUnassignedIds: afterModel.unassignedSessions.map((s) => s.id),
        afterSession: afterMapped[0],
        storeMetaAfter,
      }
    }
  `)

  const res = mod.run()
  assert.equal(res.beforeGroupCount, 1)
  assert.equal(res.beforeUnassignedCount, 0)
  assert.equal(res.afterGroupCount, 0)
  assert.deepEqual(res.afterUnassignedIds, ['ses_bug2'])
  assert.equal(res.afterSession.projectId, null)
  assert.equal(res.afterSession.projectPin, 'detached')
  assert.equal(res.afterSession.noProject, true)
  assert.equal(res.afterSession.cwd, 'C:/Users/dev/.anywhereai/workspace')
  assert.equal(res.storeMetaAfter.projectId, null)
  assert.equal(res.storeMetaAfter.projectPin, 'detached')
  assert.equal(res.storeMetaAfter.cwd, 'C:/Users/dev/.anywhereai/workspace')
})

test('sessionLeaseModel clears old project attribution on explicit null turn or updateSubSessionProject(sid, null)', async () => {
  const mod = await loadInlineTsx<{
    run: () => {
      beforeProjectHandback: string | null
      afterNullTurnProjectHandback: string | null
      afterNullTurnChiefHandback: string | null
      afterDetachProjectHandback: string | null
    }
  }>(`
    import {
      findPendingImplicitHandback,
      recordSubSessionHumanTurn,
      resetAllSubSessionInteractionsForTest,
      updateSubSessionProject,
    } from './src/features/chat/sessionLeaseModel'

    export function run() {
      resetAllSubSessionInteractionsForTest()
      const t0 = 1_000_000
      recordSubSessionHumanTurn({ sessionId: 'ses_bug2', projectId: 'prj_old', title: 'AnywhereAI BUG', nowMs: t0 })
      const beforeProjectHandback = findPendingImplicitHandback({ targetProjectId: 'prj_old', isChief: false, nowMs: t0 + 1000 })?.sessionId ?? null

      // Explicit projectId: null must overwrite stale 'prj_old' instead of falling back to prev.projectId
      recordSubSessionHumanTurn({ sessionId: 'ses_bug2', projectId: null, title: 'AnywhereAI BUG', nowMs: t0 + 2000 })
      const afterNullTurnProjectHandback = findPendingImplicitHandback({ targetProjectId: 'prj_old', isChief: false, nowMs: t0 + 3000 })?.sessionId ?? null
      const afterNullTurnChiefHandback = findPendingImplicitHandback({ targetProjectId: null, isChief: true, nowMs: t0 + 3000 })?.sessionId ?? null

      // Explicit detach via updateSubSessionProject removes old project handback tracking immediately
      recordSubSessionHumanTurn({ sessionId: 'ses_bug3', projectId: 'prj_old', title: 'Other', nowMs: t0 + 4000 })
      updateSubSessionProject('ses_bug3', null)
      const afterDetachProjectHandback = findPendingImplicitHandback({ targetProjectId: 'prj_old', isChief: false, nowMs: t0 + 5000 })?.sessionId ?? null

      resetAllSubSessionInteractionsForTest()
      return { beforeProjectHandback, afterNullTurnProjectHandback, afterNullTurnChiefHandback, afterDetachProjectHandback }
    }
  `)

  const res = mod.run()
  assert.equal(res.beforeProjectHandback, 'ses_bug2')
  assert.equal(res.afterNullTurnProjectHandback, null, 'explicit null projectId must not retain old project attribution')
  assert.equal(res.afterNullTurnChiefHandback, 'ses_bug2')
  assert.equal(res.afterDetachProjectHandback, null, 'updateSubSessionProject(sid, null) must drop old project handback entry')
})
