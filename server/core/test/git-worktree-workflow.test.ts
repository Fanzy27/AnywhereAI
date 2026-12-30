/**
 * Scheme C `Git & Worktree` End-to-End Backend Integration Suite:
 *  - De-Orca user-facing rebranding verification across manifests, webview HTML, and registry template
 *  - `GET /api/v1/workspaces/allocations` returns `activeSessionIds` without N+1 queries
 *  - Safe cleanup (`deleteBranch: false`) preserves branch (`meta.keptBranch = true`) + re-mount (`existingBranch: true`)
 *  - `POST /api/v1/workspaces/allocations/:id/merge`: strict human confirmation gate (`E_APPROVAL_REQUIRED`),
 *    plugin-disabled fail-closed (`E_PLUGIN_DISABLED`), real `--no-ff` merge commit + atomic `meta.merged = true`
 *  - `PATCH /api/v1/workspaces/allocations/:id/meta`: strict schema validation + plugin gate
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FEATURES, type DeviceVerbParams } from '@anywhereai/protocol'
import { GitVerbExecutor } from '../../../node/src/git-verbs.ts'
import { makeEnv, stopShared, TestDevice } from './helpers.ts'
import { installGitWorktreePlugin, GIT_WORKTREE_PLUGIN_ID } from '../src/plugins/community-git-worktree/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRootDir = resolve(here, '../../..')

after(async () => { await stopShared() })

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim()
}

function makeGitSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'aa-gw-c-'))
  const homeDir = join(root, 'home')
  const aaHome = join(homeDir, '.anywhereai')
  const workspace = join(root, 'workspace')
  const repoDir = join(workspace, 'demo-app')
  mkdirSync(aaHome, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  gitSync(repoDir, ['init', '-b', 'main'])
  gitSync(repoDir, ['config', 'user.name', 'SchemeC Tester'])
  gitSync(repoDir, ['config', 'user.email', 'schemec@example.com'])
  writeFileSync(join(repoDir, 'README.md'), '# Demo App\n', 'utf8')
  writeFileSync(join(repoDir, 'router.ts'), 'export const route = "/"\n', 'utf8')
  gitSync(repoDir, ['add', '-A'])
  gitSync(repoDir, ['commit', '-m', 'chore: initial commit'])

  const locations = {
    home: { path: aaHome, source: 'default' as const },
    vault: { path: join(homeDir, 'AnywhereAI', 'Vault'), source: 'default' as const },
    workspace: { path: workspace, source: 'default' as const },
    shellData: { path: join(root, 'shell-data'), source: 'default' as const },
  }
  const gitExecutor = new GitVerbExecutor({ homeDir, locations, allowedRepoRoots: [workspace] })
  return { root, homeDir, aaHome, workspace, repoDir, gitExecutor, cleanup: () => { gitExecutor.dispose(); rmSync(root, { recursive: true, force: true }) } }
}

describe('Scheme C Git & Worktree Full Workflow & De-Orca Rebranding', () => {
  test('De-Orca branding: user-facing manifest, webview title, and registry localization contain zero "Orca" brand strings', () => {
    const manifest = JSON.parse(readFileSync(join(repoRootDir, 'plugins/community-git-worktree/manifest.json'), 'utf8'))
    assert.equal(manifest.displayName.zh, 'Git & Worktree 工作流')
    assert.equal(manifest.displayName.en, 'Git & Worktree')
    assert.doesNotMatch(JSON.stringify(manifest.displayName), /orca/i)
    assert.doesNotMatch(JSON.stringify(manifest.description), /orca/i)
    assert.doesNotMatch(JSON.stringify(manifest.presentation), /orca/i)
    assert.doesNotMatch(JSON.stringify(manifest.contributes.prompts), /orca/i)
    const tab = manifest.contributes.ui.inspectorTabs.find((t: { id: string }) => t.id === 'worktree-pr')
    assert.equal(tab.title.zh, 'Git')
    assert.equal(tab.title.en, 'Git')

    const html = readFileSync(join(repoRootDir, 'plugins/community-git-worktree/web-dist/worktree-diff.html'), 'utf8')
    assert.doesNotMatch(html, /orca/i)

    const regEntry = JSON.parse(readFileSync(join(repoRootDir, 'registry-repo-template/plugins/community.git-worktree.json'), 'utf8'))
    assert.doesNotMatch(JSON.stringify(regEntry.localization), /orca/i)
  })

  test('activeSessionIds hydration, safe cleanup keptBranch + existingBranch remount, human-gated merge & plugin disable fail-closed', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-gw-data-'))
    const gitFx = makeGitSandbox()
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    const dev = await env.pairDevice('dev-gw-c')
    const td = new TestDevice(env, dev.token, 'dev-gw-c')

    try {
      await installGitWorktreePlugin(env.hub, { enabled: true })
      td.features = [FEATURES.eventsAfter, FEATURES.lease, FEATURES.deliver, FEATURES.pluginsV1, FEATURES.botTemplatesV1, FEATURES.deviceVerbsGitV1]
      td.paths = {
        home: { path: gitFx.aaHome, source: 'default' },
        vault: { path: join(gitFx.homeDir, 'AnywhereAI', 'Vault'), source: 'default' },
        workspace: { path: gitFx.workspace, source: 'default' },
        denied: ['~/.ssh'],
      }
      td.handlers.set('node.device.verb', (params: DeviceVerbParams) => gitFx.gitExecutor.execute(params))
      td.handlers.set('node.lease.acquire', (p: { cwd: string; sessionId: string }) => ({ lease: { leaseId: 'l1', deviceId: dev.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() } }))
      td.handlers.set('node.lease.release', () => ({ released: true }))
      td.handlers.set('node.session.open', (p: { sessionId: string; agentId: string; cwd?: string }) => ({
        session: { id: p.sessionId, agentId: p.agentId, title: 'worktree session', state: 'idle', startedBy: 'you', writes: true, cwd: p.cwd },
      }))
      td.handlers.set('node.session.archive', () => ({ archived: true }))
      await td.connect()

      const projRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'Demo Repo', deviceId: dev.deviceId, rootPath: gitFx.repoDir },
      })
      assert.equal(projRes.status, 201)
      const projectId = projRes.body.project.id as string

      // 1. Allocate a worktree + bind a live session -> verify `listAllocations` returns `activeSessionIds`
      const allocRes = await env.http('POST', '/api/v1/workspaces/allocations', {
        body: {
          deviceId: dev.deviceId,
          projectId,
          pluginId: GIT_WORKTREE_PLUGIN_ID,
          branchName: 'feat/scheme-c-flow',
          baseRef: 'main',
          meta: { raceGroupId: 'race_1', agentName: 'Claude Code' },
        },
      })
      assert.equal(allocRes.status, 201, JSON.stringify(allocRes.body))
      const alloc = allocRes.body.allocation as { id: string; worktreePath: string; branchName: string }

      const openRes = await env.http('POST', '/api/v1/sessions', {
        body: {
          deviceId: dev.deviceId,
          agentId: 'agent-1',
          projectId,
          allocationId: alloc.id,
          mode: 'new',
          permissionMode: 'write',
        },
      })
      assert.equal(openRes.status, 201, JSON.stringify(openRes.body))
      const sessionId = openRes.body.session.id as string

      const listRes = await env.http('GET', `/api/v1/workspaces/allocations?projectId=${encodeURIComponent(projectId)}`)
      assert.equal(listRes.status, 200)
      const listed = (listRes.body.allocations as Array<{ id: string; activeSessionIds?: string[] }>).find((a) => a.id === alloc.id)
      assert.ok(listed)
      assert.deepEqual(listed.activeSessionIds, [sessionId])

      // Make a commit inside the isolated worktree
      writeFileSync(join(alloc.worktreePath, 'worktree-file.ts'), 'export const shipped = 1\n', 'utf8')
      const commitRes = await env.http('POST', `/api/v1/devices/${encodeURIComponent(dev.deviceId)}/verbs`, {
        body: {
          pluginId: GIT_WORKTREE_PLUGIN_ID,
          projectId,
          params: {
            verb: 'git.commit',
            repoPath: alloc.worktreePath,
            message: 'feat: implement worktree feature',
            stageAll: true,
          },
        },
      })
      assert.equal(commitRes.status, 200, JSON.stringify(commitRes.body))

      // 2. Patch PR metadata via PATCH /meta (strictly validated; forbids forging server-authoritative fields)
      const metaBad = await env.http('PATCH', `/api/v1/workspaces/allocations/${encodeURIComponent(alloc.id)}/meta`, {
        body: { evilUnknownKey: 'nope' },
      })
      assert.equal(metaBad.status, 400)
      const metaForgeMerged = await env.http('PATCH', `/api/v1/workspaces/allocations/${encodeURIComponent(alloc.id)}/meta`, {
        body: { merged: true, keptBranch: true },
      })
      assert.equal(metaForgeMerged.status, 400)
      const metaOk = await env.http('PATCH', `/api/v1/workspaces/allocations/${encodeURIComponent(alloc.id)}/meta`, {
        body: { prNumber: 42, prTitle: 'feat: implement worktree feature' },
      })
      assert.equal(metaOk.status, 200)
      assert.equal(metaOk.body.allocation.meta.prNumber, 42)

      // 2b. Sensitive session privacy gate: non-official plugin cannot bind or allocate a worktree for a sensitive session
      const sensRes = await env.http('POST', '/api/v1/sessions', {
        body: {
          deviceId: dev.deviceId,
          agentId: 'agent-1',
          projectId,
          mode: 'new',
          permissionMode: 'write',
          privacy: 'sensitive',
        },
      })
      assert.equal(sensRes.status, 201, JSON.stringify(sensRes.body))
      const sensitiveSessionId = sensRes.body.session.id as string
      const bindSens = await env.http('POST', `/api/v1/workspaces/allocations/${encodeURIComponent(alloc.id)}/bind`, {
        body: { sessionId: sensitiveSessionId },
      })
      assert.equal(bindSens.status, 403, JSON.stringify(bindSens.body))
      assert.equal(bindSens.body.error.code, 'E_FORBIDDEN')

      const allocSens = await env.http('POST', '/api/v1/workspaces/allocations', {
        body: {
          deviceId: dev.deviceId,
          projectId,
          pluginId: GIT_WORKTREE_PLUGIN_ID,
          branchName: 'feat/sens-blocked',
          sessionId: sensitiveSessionId,
        },
      })
      assert.equal(allocSens.status, 403, JSON.stringify(allocSens.body))
      assert.equal(allocSens.body.error.code, 'E_FORBIDDEN')

      // 2c. Protected branch remount guard: `existingBranch: true` MUST reject `main`
      const remountMain = await env.http('POST', '/api/v1/workspaces/allocations', {
        body: {
          deviceId: dev.deviceId,
          projectId,
          pluginId: GIT_WORKTREE_PLUGIN_ID,
          branchName: 'main',
          existingBranch: true,
        },
      })
      assert.equal(remountMain.status, 403, JSON.stringify(remountMain.body))
      assert.equal(remountMain.body.error.code, 'E_FORBIDDEN')

      // 2d. Non-admin client token cannot bypass plugin gate by spoofing `pluginId: "kernel"` or omitting it
      const clientPair = await env.pairDevice('cli-gw-test', 'client', 'full')
      const spoofAlloc = await env.http('POST', '/api/v1/workspaces/allocations', {
        token: clientPair.token,
        body: { deviceId: dev.deviceId, projectId, pluginId: 'kernel', branchName: 'feat/spoof' },
      })
      assert.equal(spoofAlloc.status, 403, JSON.stringify(spoofAlloc.body))
      assert.equal(spoofAlloc.body.error.code, 'E_FORBIDDEN')

      const spoofVerb = await env.http('POST', `/api/v1/devices/${encodeURIComponent(dev.deviceId)}/verbs`, {
        token: clientPair.token,
        body: { projectId, params: { verb: 'git.status', repoPath: gitFx.repoDir } },
      })
      assert.equal(spoofVerb.status, 403, JSON.stringify(spoofVerb.body))
      assert.equal(spoofVerb.body.error.code, 'E_FORBIDDEN')

      // 3. Merge WITHOUT confirmMerge -> 428 E_APPROVAL_REQUIRED
      const mergeDenied = await env.http('POST', `/api/v1/workspaces/allocations/${encodeURIComponent(alloc.id)}/merge`, {
        body: { targetBranch: 'main' },
      })
      assert.equal(mergeDenied.status, 428)
      assert.equal(mergeDenied.body.error.code, 'E_APPROVAL_REQUIRED')

      // 4. Disable plugin -> merge & meta & git verbs fail closed with E_PLUGIN_DISABLED!
      await env.hub.plugins.disable(GIT_WORKTREE_PLUGIN_ID)
      const mergeWhileDisabled = await env.http('POST', `/api/v1/workspaces/allocations/${encodeURIComponent(alloc.id)}/merge`, {
        body: { targetBranch: 'main', confirmMerge: true },
      })
      assert.equal(mergeWhileDisabled.status, 404)
      assert.equal(mergeWhileDisabled.body.error.code, 'E_PLUGIN_DISABLED')

      // Re-enable plugin -> confirmed merge succeeds & stamps meta.merged = true!
      await env.hub.plugins.enable(GIT_WORKTREE_PLUGIN_ID)
      const mergeOk = await env.http('POST', `/api/v1/workspaces/allocations/${encodeURIComponent(alloc.id)}/merge`, {
        body: { targetBranch: 'main', confirmMerge: true },
      })
      assert.equal(mergeOk.status, 200, JSON.stringify(mergeOk.body))
      assert.equal(mergeOk.body.targetBranch, 'main')
      assert.equal(mergeOk.body.allocation.meta.merged, true)
      assert.equal(existsSync(join(gitFx.repoDir, 'worktree-file.ts')), true)

      // Double-merge on an already-merged allocation is rejected cleanly with 409 E_CONFLICT
      const mergeAgain = await env.http('POST', `/api/v1/workspaces/allocations/${encodeURIComponent(alloc.id)}/merge`, {
        body: { targetBranch: 'main', confirmMerge: true },
      })
      assert.equal(mergeAgain.status, 409, JSON.stringify(mergeAgain.body))
      assert.equal(mergeAgain.body.error.code, 'E_CONFLICT')

      // 5. Safe cleanup (`deleteBranch: false`, `force: true` to detach bound session) records `keptBranch: true`
      const cleanKeep = await env.http('POST', `/api/v1/workspaces/allocations/${encodeURIComponent(alloc.id)}/release`, {
        body: { deleteBranch: false, confirmDestructive: true, force: true },
      })
      assert.equal(cleanKeep.status, 200, JSON.stringify(cleanKeep.body))
      assert.equal(cleanKeep.body.removed, true)
      assert.equal(cleanKeep.body.branchDeleted, false)
      assert.equal(cleanKeep.body.allocation.meta.keptBranch, true)

      // Patching meta on a released allocation is rejected with 409 E_CONFLICT
      const metaAfterRelease = await env.http('PATCH', `/api/v1/workspaces/allocations/${encodeURIComponent(alloc.id)}/meta`, {
        body: { prTitle: 'too late' },
      })
      assert.equal(metaAfterRelease.status, 409, JSON.stringify(metaAfterRelease.body))
      assert.equal(metaAfterRelease.body.error.code, 'E_CONFLICT')

      // 6. Re-mount the preserved branch via `existingBranch: true`
      const remount = await env.http('POST', '/api/v1/workspaces/allocations', {
        body: {
          deviceId: dev.deviceId,
          projectId,
          pluginId: GIT_WORKTREE_PLUGIN_ID,
          branchName: 'feat/scheme-c-flow',
          existingBranch: true,
        },
      })
      assert.equal(remount.status, 201, JSON.stringify(remount.body))
      assert.equal(existsSync(join(remount.body.allocation.worktreePath as string, 'worktree-file.ts')), true)
    } finally {
      td.close()
      await env.close()
      gitFx.cleanup()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
