/**
 * Web regression tests for permission-revert bugs (`td_UNI5pUOaiuM8vCug`):
 *  1. Stale in-flight `GET /sessions/:id/commands` response resolving after a `PATCH` (`storeBumpModeEpoch` /
 *     `storeSetMeta`) or SSE `mode_changed` preserves `turbo` (never reverts back to `default`), while still
 *     updating `commands` and `availableModes`.
 *  2. Authoritative `PATCH` `storeSetMeta(..., { authoritative: true })` on a cold session entry (`meta === null`)
 *     wins over stale `pendingMeta.modeId = 'default'` left by `/commands` while preserving `pendingMeta.commands`.
 *  3. In-flight `applySnapshot` with `preserveMode: true` preserves concurrent `PATCH` to `turbo`/`full`/`writes: true`
 *     instead of overwriting back to stale snapshot `default`/`read`/`writes: false`.
 *  4. Mode resolution & enum compatibility across Antigravity (`turbo`), Claude (`bypassPermissions`),
 *     Codex (`danger-full-access`), and Cursor (`yolo`) on restart / revisit.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))

test('stale GET /commands and /snapshot responses never revert a newly configured turbo permission mode back to default', async () => {
  const out = await build({
    stdin: {
      contents: `
        export * as store from './src/features/live/sessionStore'
        export * as cmds from './src/lib/api/commands'
        export * as modeControl from './src/features/chat/modeControl'
        export * as agentConfig from './src/features/chat/agentConfig'
      `,
      resolveDir: resolve(here, '..'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.md': 'text', '.css': 'empty' },
    define: { 'import.meta.env': '{}' },
  })
  const mod = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as {
    store: any
    cmds: any
    modeControl: any
    agentConfig: any
  }

  const { store, cmds, modeControl, agentConfig } = mod
  store.storeClear()

  const hk = 'hub_perm_test'
  const sid = 'ses_agy_turbo'

  // 1. Stale GET /commands resolving AFTER PATCH -> turbo must NOT revert modeId back to default
  store.storeSetMeta(hk, sid, {
    id: sid,
    agentId: 'antigravity',
    title: 'Agy Session',
    state: 'idle',
    startedBy: 'you',
    writes: false,
    permissionMode: 'read',
    modeId: 'default',
    planMode: false,
  })
  const cmdStartEpoch = store.storeModeEpoch(hk, sid)

  // User clicks Turbo in ModePicker -> PATCH starts & resolves
  store.storeBumpModeEpoch(hk, sid)
  store.storeSetMeta(
    hk,
    sid,
    {
      id: sid,
      agentId: 'antigravity',
      title: 'Agy Session',
      state: 'idle',
      startedBy: 'you',
      writes: true,
      permissionMode: 'full',
      modeId: 'turbo',
      planMode: false,
    },
    { authoritative: true },
  )

  // Now the older in-flight GET /commands arrives with modeId: 'default'
  const applied = cmds.applySessionCommandsResult(
    hk,
    sid,
    {
      sessionId: sid,
      commands: [{ name: 'plan', description: 'Plan', source: 'builtin' }],
      modes: [
        { id: 'default', label: 'Default' },
        { id: 'accept-edits', label: 'Accept edits' },
        { id: 'auto', label: 'Auto' },
        { id: 'plan', label: 'Plan' },
        { id: 'turbo', label: 'Turbo' },
      ],
      modeId: 'default',
      planMode: false,
    },
    cmdStartEpoch,
  )
  assert.equal(applied.modeId, undefined, 'stale commands response must strip modeId before reaching component state')
  const afterCmd = store.storeGet(hk, sid)
  assert.equal(afterCmd.meta.modeId, 'turbo', 'sessionStore modeId must remain turbo')
  assert.equal(afterCmd.meta.permissionMode, 'full')
  assert.deepEqual(afterCmd.meta.commands.map((c: any) => c.name), ['plan'], 'commands list must still update')
  assert.equal(afterCmd.meta.availableModes.length, 5, 'availableModes must still update')

  // 2. Stale /snapshot resolving while PATCH -> turbo already landed (`preserveMode: true`) must NOT revert to default
  store.applySnapshot(
    afterCmd,
    {
      session: {
        id: sid,
        agentId: 'antigravity',
        title: 'Agy Session',
        state: 'idle',
        startedBy: 'you',
        writes: false,
        permissionMode: 'read',
        modeId: 'default',
        planMode: false,
      },
      events: [],
      asOfSeq: 0,
      oldestOrderSeq: null,
      hasMoreBefore: false,
      pendingRequests: [],
    },
    { preserveMode: true },
  )
  assert.equal(afterCmd.meta.modeId, 'turbo', 'stale snapshot with preserveMode must not revert modeId to default')
  assert.equal(afterCmd.meta.permissionMode, 'full')
  assert.equal(afterCmd.meta.writes, true)

  // 3. Cold entry (meta === null): /commands buffered pendingMeta.modeId='default', then authoritative PATCH sets 'turbo'
  const coldSid = 'ses_cold_patch'
  store.storePatchMeta(hk, coldSid, {
    commands: [{ name: 'compact', description: 'Compact', source: 'builtin' }],
    modeId: 'default',
    planMode: false,
  })
  store.storeSetMeta(
    hk,
    coldSid,
    {
      id: coldSid,
      agentId: 'antigravity',
      title: 'Cold',
      state: 'idle',
      startedBy: 'you',
      writes: true,
      permissionMode: 'full',
      modeId: 'turbo',
      planMode: false,
    },
    { authoritative: true },
  )
  const coldEntry = store.storeGet(hk, coldSid)
  assert.equal(coldEntry.meta.modeId, 'turbo', 'authoritative PATCH must beat stale cold pendingMeta.modeId')
  assert.equal(coldEntry.meta.permissionMode, 'full')
  assert.deepEqual(coldEntry.meta.commands.map((c: any) => c.name), ['compact'], 'pendingMeta commands preserved')

  // 4. Stale /commands after SSE mode_changed('turbo') also preserves 'turbo'
  const sseSid = 'ses_sse_mode'
  store.storeSetMeta(hk, sseSid, {
    id: sseSid,
    agentId: 'antigravity',
    title: 'SSE',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    permissionMode: 'write',
    modeId: 'auto',
    planMode: false,
  })
  const sseEpoch = store.storeModeEpoch(hk, sseSid)
  store.storeApplyFrame(hk, sseSid, {
    type: 'event',
    event: {
      sessionId: sseSid,
      agentPath: [],
      seq: 1,
      receivedAt: Date.now(),
      kind: 'mode_changed',
      modeId: 'turbo',
      planMode: false,
      permissionMode: 'full',
    },
  })
  cmds.applySessionCommandsResult(
    hk,
    sseSid,
    { sessionId: sseSid, commands: [], modeId: 'default', planMode: false },
    sseEpoch,
  )
  assert.equal(store.storeGet(hk, sseSid).meta.modeId, 'turbo')
  assert.equal(store.storeGet(hk, sseSid).meta.permissionMode, 'full')

  // 5. Enum compatibility across Antigravity, Claude, Codex, Cursor (full tier resolves native max mode, never default)
  const engineMatrix = [
    {
      engine: 'antigravity',
      expected: 'turbo',
      modes: [
        { id: 'default', label: 'Default' },
        { id: 'accept-edits', label: 'Accept edits' },
        { id: 'auto', label: 'Auto' },
        { id: 'plan', label: 'Plan' },
        { id: 'turbo', label: 'Turbo' },
      ],
    },
    {
      engine: 'claude',
      expected: 'bypassPermissions',
      modes: [
        { id: 'default', label: 'Default' },
        { id: 'acceptEdits', label: 'Accept Edits' },
        { id: 'plan', label: 'Plan' },
        { id: 'bypassPermissions', label: 'Bypass Permissions' },
      ],
    },
    {
      engine: 'codex',
      expected: 'danger-full-access',
      modes: [
        { id: 'read-only', label: 'Read Only' },
        { id: 'workspace-write', label: 'Workspace Write' },
        { id: 'danger-full-access', label: 'Danger Full Access' },
        { id: 'plan', label: 'Plan' },
      ],
    },
    {
      engine: 'cursor',
      expected: 'yolo',
      modes: [
        { id: 'ask', label: 'Ask' },
        { id: 'plan', label: 'Plan' },
        { id: 'agent', label: 'Agent' },
        { id: 'yolo', label: 'Full Access' },
      ],
    },
  ] as const

  for (const row of engineMatrix) {
    assert.equal(
      agentConfig.deriveDraftPermissionTier(row.engine, row.expected, 'write'),
      'full',
      `${row.engine} ${row.expected} must map to full tier`,
    )
    const resolved = modeControl.resolveComposerModeState({
      hasRuntime: true,
      modes: row.modes,
      modeId: row.expected,
      planActive: false,
      showPlanControl: true,
      permissionTier: 'full',
      engine: row.engine,
    })
    assert.equal(resolved.activeModeId, row.expected, `${row.engine} full mode must render ${row.expected}`)
  }

  // 6. Cold session (meta === null): non-authoritative GET /commands returning 'default' BEFORE /snapshot ('turbo')
  //    or SSE `meta` frame ('turbo') MUST NOT overwrite authoritative 'turbo' back to 'default'!
  const coldSnapSid = 'ses_cold_cmd_before_snap'
  cmds.applySessionCommandsResult(
    hk,
    coldSnapSid,
    {
      sessionId: coldSnapSid,
      commands: [{ name: 'plan', description: 'Plan', source: 'builtin' }],
      modes: [{ id: 'default', label: 'Default' }, { id: 'turbo', label: 'Turbo' }],
      modeId: 'default',
      planMode: false,
    },
    store.storeModeEpoch(hk, coldSnapSid),
  )
  const coldSnapEntry = store.storeGet(hk, coldSnapSid)
  store.applySnapshot(coldSnapEntry, {
    session: {
      id: coldSnapSid,
      agentId: 'antigravity',
      title: 'Cold Snap',
      state: 'idle',
      startedBy: 'you',
      writes: true,
      permissionMode: 'full',
      modeId: 'turbo',
      planMode: false,
    },
    events: [],
    asOfSeq: 0,
    oldestOrderSeq: null,
    hasMoreBefore: false,
    pendingRequests: [],
  })
  assert.equal(coldSnapEntry.meta.modeId, 'turbo', 'authoritative /snapshot turbo must beat non-authoritative cold /commands default')
  assert.equal(coldSnapEntry.meta.permissionMode, 'full')
  assert.deepEqual(coldSnapEntry.meta.commands.map((c: any) => c.name), ['plan'], 'pending commands catalog preserved')

  // Cold session with non-authoritative /commands ('default') followed by live SSE `meta` frame ('turbo')
  const coldSseMetaSid = 'ses_cold_cmd_before_sse_meta'
  cmds.applySessionCommandsResult(
    hk,
    coldSseMetaSid,
    { sessionId: coldSseMetaSid, commands: [{ name: 'compact', description: 'Compact', source: 'builtin' }], modeId: 'default', planMode: false },
    store.storeModeEpoch(hk, coldSseMetaSid),
  )
  store.storeApplyFrame(hk, coldSseMetaSid, {
    type: 'meta',
    session: {
      id: coldSseMetaSid,
      agentId: 'antigravity',
      title: 'Cold SSE Meta',
      state: 'idle',
      startedBy: 'you',
      writes: true,
      permissionMode: 'full',
      modeId: 'turbo',
      planMode: false,
    },
  })
  assert.equal(store.storeGet(hk, coldSseMetaSid).meta.modeId, 'turbo', 'live SSE meta turbo must beat non-authoritative cold /commands default')

  // Cold session with authoritative live SSE `mode_changed('turbo')` arriving BEFORE stale /snapshot ('default') -> SSE turbo wins!
  const coldSseEventSid = 'ses_cold_sse_event_before_snap'
  const coldSseEventEntry = store.storeEnsure(hk, coldSseEventSid)
  store.storeApplyFrame(hk, coldSseEventSid, {
    type: 'event',
    event: {
      sessionId: coldSseEventSid,
      agentPath: [],
      seq: 1,
      receivedAt: Date.now(),
      kind: 'mode_changed',
      modeId: 'turbo',
      planMode: false,
      permissionMode: 'full',
    },
  })
  store.applySnapshot(coldSseEventEntry, {
    session: {
      id: coldSseEventSid,
      agentId: 'antigravity',
      title: 'Stale Snap',
      state: 'idle',
      startedBy: 'you',
      writes: false,
      permissionMode: 'read',
      modeId: 'default',
      planMode: false,
    },
    events: [],
    asOfSeq: 1,
    oldestOrderSeq: null,
    hasMoreBefore: false,
    pendingRequests: [],
  })
  assert.equal(coldSseEventEntry.meta.modeId, 'turbo', 'authoritative live SSE mode_changed turbo on cold entry must beat stale snapshot default')
  assert.equal(coldSseEventEntry.meta.permissionMode, 'full')

  // Cold session with authoritative storePatchMeta (e.g. /plan executeCommand):
  // subsequent non-authoritative GET /commands ('default') must NOT clobber authoritative pendingMeta,
  // and non-authoritative storeSetMeta must preserve the authoritative pending patch.
  const coldAuthPatchSid = 'ses_cold_auth_patch_vs_cmds'
  store.storePatchMeta(hk, coldAuthPatchSid, { planMode: false, modeId: 'turbo' })
  cmds.applySessionCommandsResult(
    hk,
    coldAuthPatchSid,
    {
      sessionId: coldAuthPatchSid,
      commands: [{ name: 'plan', description: 'Plan', source: 'builtin' }],
      modes: [{ id: 'default', label: 'Default' }, { id: 'turbo', label: 'Turbo' }],
      modeId: 'default',
      planMode: false,
    },
    store.storeModeEpoch(hk, coldAuthPatchSid),
  )
  store.storeSetMeta(hk, coldAuthPatchSid, {
    id: coldAuthPatchSid,
    agentId: 'antigravity',
    title: 'Cold Auth Patch',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    permissionMode: 'full',
    modeId: 'plan',
    planMode: true,
  })
  assert.equal(store.storeGet(hk, coldAuthPatchSid).meta.modeId, 'turbo')
  assert.equal(store.storeGet(hk, coldAuthPatchSid).meta.planMode, false)
  assert.deepEqual(store.storeGet(hk, coldAuthPatchSid).meta.commands.map((c: any) => c.name), ['plan'])

  store.storeClear()
})
