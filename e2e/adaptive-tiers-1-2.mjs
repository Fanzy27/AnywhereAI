/**
 * Tier 1 (24 Feature Coverage tests) & Tier 2 (21 Boundary & Corner Case tests)
 * for the AnywhereAI Adaptive Slash Commands & Attachment Pipeline.
 *
 * Every test is opaque-box and requirement-driven (ORIGINAL_REQUEST R1–R4, PROJECT.md § Interface Contracts,
 * TEST_INFRA.md). Never stubs/skips assertions for unimplemented features — fails cleanly with clear diagnostics.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  CleanupStack,
  MOBILE_DIR,
  WEB_DIST_DIR,
  assertAllBlobImagesLoaded,
  assertMinTouchTarget,
  assertNoHorizontalOverflow,
  assertSingleUserBubble,
  attachFilesViaInput,
  clickPlusButton,
  clickSend,
  createIsolatedRoot,
  isPlanIndicatorActive,
  launchBrowser,
  launchElectronApp,
  makeBinaryFile,
  makeGifBytes,
  makePngBytes,
  makeTestSafeStorage,
  openDraftInUi,
  openSeededPage,
  openSessionById,
  selectAgentInSidebar,
  sleep,
  startHubHarness,
  startRealMultiAgentNode,
  startWebProxy,
  tapDisabledPlusAndAssertNewFeedback,
  typeAndReadSlashMenu,
  waitFor,
  waitForDraftUploadsReady,
} from './adaptive-e2e-lib.mjs'

async function withHarness(name, opts, fn) {
  const root = createIsolatedRoot(`aa-e2e-${name.toLowerCase()}-`)
  const cleanup = new CleanupStack()
  try {
    const harness = await startHubHarness(root, cleanup)
    const proxy = opts.proxy !== false ? await startWebProxy(harness.corePort, cleanup, opts.proxyOpts) : undefined
    const nodeCtx = opts.node !== false ? await startRealMultiAgentNode(harness, root, cleanup, opts.nodeOpts) : undefined
    const browser = opts.browser ? await launchBrowser(cleanup) : undefined
    return await fn({ root, cleanup, harness, proxy, nodeCtx, browser })
  } finally {
    try {
      await cleanup.run()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

function writeClaudeCustomFixture(root) {
  mkdirSync(join(root, 'claude', 'commands'), { recursive: true })
  mkdirSync(join(root, 'workspace', '.claude', 'skills', 'proj-deploy'), { recursive: true })
  writeFileSync(
    join(root, 'claude', 'commands', 'user-audit.md'),
    '---\ndescription: User-scoped security audit\n---\nRun user audit\n',
  )
  writeFileSync(
    join(root, 'workspace', '.claude', 'skills', 'proj-deploy', 'SKILL.md'),
    '---\ndescription: Project deployment workflow\n---\nDeploy project\n',
  )
}

function writeCodexCustomFixture(root) {
  mkdirSync(join(root, 'codex', 'skills', 'codex-lint'), { recursive: true })
  writeFileSync(
    join(root, 'codex', 'skills', 'codex-lint', 'SKILL.md'),
    '---\ndescription: Codex workspace lint check\n---\nRun lint\n',
  )
}

async function createSessionViaRest(harness, deviceId, agentId, cwd, extra = {}) {
  const res = await harness.http('POST', '/api/v1/sessions', {
    deviceId,
    agentId,
    cwd,
    writes: true,
    ...extra,
  })
  assert.equal(res.status, 201, `POST /api/v1/sessions (${agentId}) failed: ${JSON.stringify(res.body)}`)
  return res.body.session
}

async function fetchSessionEvents(harness, sessionId) {
  const res = await harness.http('GET', `/api/v1/sessions/${sessionId}/events?after=seq:0&limit=500`)
  assert.equal(res.status, 200, `GET events failed: ${JSON.stringify(res.body)}`)
  return res.body.events ?? []
}

// ===========================================================================
// TIER 1 — FEATURE COVERAGE (24 tests, 6 per F1–F4)
// ===========================================================================

export const TIER_1_TESTS = [
  // ---- F1: Adaptive `/` Discovery (6) ----
  {
    id: 'T1-F1-1',
    tier: 1,
    feature: 'F1',
    title: 'Claude Code native + user/project custom .claude/commands & .claude/skills discovery in live session',
    async run() {
      await withHarness('T1-F1-1', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        writeClaudeCustomFixture(root)
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const cmdRes = await harness.http('GET', `/api/v1/sessions/${ses.id}/commands`)
        assert.equal(cmdRes.status, 200, `GET /api/v1/sessions/${ses.id}/commands returned ${cmdRes.status}: ${JSON.stringify(cmdRes.body)}`)
        const names = (cmdRes.body.commands ?? []).map((c) => c.name)
        assert.ok(names.includes('plan'), `Missing native /plan in ${JSON.stringify(names)}`)
        assert.ok(names.includes('compact'), `Missing native /compact in ${JSON.stringify(names)}`)
        assert.ok(names.includes('user-audit'), `Missing user .claude/commands/user-audit in ${JSON.stringify(names)}`)
        assert.ok(names.includes('proj-deploy'), `Missing project .claude/skills/proj-deploy in ${JSON.stringify(names)}`)

        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)
        const items = await typeAndReadSlashMenu(page, '/')
        const keys = items.map((i) => i.key)
        assert.ok(keys.includes('plan'), `UI slash menu missing /plan: ${JSON.stringify(keys)}`)
        assert.ok(keys.includes('user-audit'), `UI slash menu missing /user-audit: ${JSON.stringify(keys)}`)
        assert.ok(keys.includes('proj-deploy'), `UI slash menu missing /proj-deploy: ${JSON.stringify(keys)}`)
      })
    },
  },

  {
    id: 'T1-F1-2',
    tier: 1,
    feature: 'F1',
    title: 'Codex skills/list + collaborationMode native/skill command discovery in live session',
    async run() {
      await withHarness('T1-F1-2', { browser: true, nodeOpts: { claude: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        writeCodexCustomFixture(root)
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'codex', join(root, 'workspace'))
        const cmdRes = await harness.http('GET', `/api/v1/sessions/${ses.id}/commands`)
        assert.equal(cmdRes.status, 200, `GET codex commands returned ${cmdRes.status}: ${JSON.stringify(cmdRes.body)}`)
        const names = (cmdRes.body.commands ?? []).map((c) => c.name)
        assert.ok(names.includes('plan'), `Codex commands missing /plan: ${JSON.stringify(names)}`)
        assert.ok(names.includes('compact'), `Codex commands missing /compact: ${JSON.stringify(names)}`)
        assert.ok(names.includes('review'), `Codex commands missing /review: ${JSON.stringify(names)}`)
        assert.ok(names.includes('codex-plan-helper'), `Codex commands missing skill codex-plan-helper: ${JSON.stringify(names)}`)
        assert.ok(names.includes('codex-lint'), `Codex commands missing user skill codex-lint: ${JSON.stringify(names)}`)
        const modeIds = (cmdRes.body.modes ?? []).map((m) => m.id)
        assert.ok(modeIds.includes('plan'), `Codex modes missing 'plan': ${JSON.stringify(modeIds)}`)

        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)
        const keys = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
        assert.ok(keys.includes('review'), `UI slash menu missing Codex /review: ${JSON.stringify(keys)}`)
        assert.ok(keys.includes('codex-lint'), `UI slash menu missing Codex /codex-lint: ${JSON.stringify(keys)}`)
      })
    },
  },

  {
    id: 'T1-F1-3',
    tier: 1,
    feature: 'F1',
    title: 'ACP available_commands_update + modes adaptive discovery in live session',
    async run() {
      await withHarness('T1-F1-3', { browser: true, nodeOpts: { claude: false, codex: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'opencode', join(root, 'workspace'))
        await waitFor(async () => {
          const r = await harness.http('GET', `/api/v1/sessions/${ses.id}/commands`)
          return r.status === 200 && (r.body.commands ?? []).some((c) => c.name === 'acp-audit')
        }, 'ACP available_commands_update reflected in GET /commands')

        const cmdRes = await harness.http('GET', `/api/v1/sessions/${ses.id}/commands`)
        const names = (cmdRes.body.commands ?? []).map((c) => c.name)
        assert.ok(names.includes('acp-audit'), `ACP missing acp-audit: ${JSON.stringify(names)}`)
        assert.ok(names.includes('acp-custom-check'), `ACP missing acp-custom-check: ${JSON.stringify(names)}`)
        const modeIds = (cmdRes.body.modes ?? []).map((m) => m.id)
        assert.ok(modeIds.includes('plan') && modeIds.includes('architect'), `ACP modes missing plan/architect: ${JSON.stringify(modeIds)}`)

        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)
        const keys = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
        assert.ok(keys.includes('acp-audit'), `UI slash menu missing ACP /acp-audit: ${JSON.stringify(keys)}`)
      })
    },
  },

  {
    id: 'T1-F1-4',
    tier: 1,
    feature: 'F1',
    title: 'Built-in Platform Agent (DSH Chief / Ordinary DSH / Server-Bot) commands.list & skills.list adaptive discovery',
    async run() {
      await withHarness(
        'T1-F1-4',
        { browser: true, nodeOpts: { claude: false, codex: false, acp: false, dshChief: true, dshAgent: true } },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          const chiefCmds = await harness.http('GET', `/api/v1/agents/chief/commands?cwd=${encodeURIComponent(join(root, 'workspace'))}`)
          assert.equal(chiefCmds.status, 200, `GET /api/v1/agents/chief/commands failed: ${JSON.stringify(chiefCmds.body)}`)
          assert.ok((chiefCmds.body.commands ?? []).some((c) => c.name === 'plan'), `DSH Chief missing /plan: ${JSON.stringify(chiefCmds.body)}`)

          const ordCmds = await harness.http('GET', `/api/v1/agents/dsh-agent/commands`)
          assert.equal(ordCmds.status, 200, `GET /api/v1/agents/dsh-agent/commands failed: ${JSON.stringify(ordCmds.body)}`)
          assert.ok((ordCmds.body.commands ?? []).some((c) => c.name === 'plan'), `Ordinary DSH missing /plan: ${JSON.stringify(ordCmds.body)}`)

          const botRes = await harness.http('POST', '/api/v1/bots', { deviceId: nodeCtx.deviceId, name: 'QA Bot' })
          assert.equal(botRes.status, 201, `POST /api/v1/bots failed: ${JSON.stringify(botRes.body)}`)
          const botId = botRes.body.agent?.id ?? botRes.body.id
          const botCmds = await harness.http('GET', `/api/v1/agents/${botId}/commands`)
          assert.equal(botCmds.status, 200, `GET /api/v1/agents/${botId}/commands failed: ${JSON.stringify(botCmds.body)}`)
          assert.ok((botCmds.body.commands ?? []).length > 0, `Server-Bot commands empty: ${JSON.stringify(botCmds.body)}`)

          const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'chief', join(root, 'workspace'))
          const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
          await openSessionById(page, proxy.url, ses.id)
          const keys = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
          assert.ok(keys.includes('plan'), `DSH Chief UI slash menu missing /plan: ${JSON.stringify(keys)}`)
        },
      )
    },
  },

  {
    id: 'T1-F1-5',
    tier: 1,
    feature: 'F1',
    title: 'Cross-agent isolation in single Hub — switching between Claude, Codex, ACP, and DSH updates ul.cx-slash cleanly',
    async run() {
      await withHarness(
        'T1-F1-5',
        { browser: true, nodeOpts: { dshChief: true } },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          writeClaudeCustomFixture(root)
          writeCodexCustomFixture(root)
          const cwd = join(root, 'workspace')
          const sClaude = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', cwd)
          const sCodex = await createSessionViaRest(harness, nodeCtx.deviceId, 'codex', cwd)
          const sAcp = await createSessionViaRest(harness, nodeCtx.deviceId, 'opencode', cwd)
          const sDsh = await createSessionViaRest(harness, nodeCtx.deviceId, 'chief', cwd)

          const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)

          await openSessionById(page, proxy.url, sClaude.id)
          const kClaude = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
          assert.ok(kClaude.includes('user-audit'), `Claude missing user-audit: ${JSON.stringify(kClaude)}`)
          assert.ok(!kClaude.includes('acp-audit'), `Claude leaked acp-audit: ${JSON.stringify(kClaude)}`)
          assert.ok(!kClaude.includes('codex-lint'), `Claude leaked codex-lint: ${JSON.stringify(kClaude)}`)

          await openSessionById(page, proxy.url, sCodex.id)
          const kCodex = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
          assert.ok(kCodex.includes('codex-lint'), `Codex missing codex-lint: ${JSON.stringify(kCodex)}`)
          assert.ok(!kCodex.includes('user-audit'), `Codex leaked Claude user-audit: ${JSON.stringify(kCodex)}`)
          assert.ok(!kCodex.includes('acp-audit'), `Codex leaked ACP acp-audit: ${JSON.stringify(kCodex)}`)

          await openSessionById(page, proxy.url, sAcp.id)
          const kAcp = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
          assert.ok(kAcp.includes('acp-audit'), `ACP missing acp-audit: ${JSON.stringify(kAcp)}`)
          assert.ok(!kAcp.includes('user-audit'), `ACP leaked Claude user-audit: ${JSON.stringify(kAcp)}`)

          await openSessionById(page, proxy.url, sDsh.id)
          const kDsh = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
          assert.ok(kDsh.includes('plan'), `DSH missing /plan: ${JSON.stringify(kDsh)}`)
          assert.ok(!kDsh.includes('acp-audit'), `DSH leaked ACP acp-audit: ${JSON.stringify(kDsh)}`)
        },
      )
    },
  },

  {
    id: 'T1-F1-6',
    tier: 1,
    feature: 'F1',
    title: 'Draft session (#/chat/new~<agentId>) cold discovery via GET /api/v1/agents/:id/commands + prefix filter',
    async run() {
      await withHarness('T1-F1-6', { browser: true, nodeOpts: { dshChief: true } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        writeClaudeCustomFixture(root)
        writeCodexCustomFixture(root)
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)

        for (const [agentId, expectedKey] of [
          ['claude', 'user-audit'],
          ['codex', 'codex-lint'],
          ['opencode', 'acp-audit'],
          ['chief', 'plan'],
        ]) {
          const rest = await harness.http('GET', `/api/v1/agents/${agentId}/commands?cwd=${encodeURIComponent(join(root, 'workspace'))}`)
          assert.equal(rest.status, 200, `GET /api/v1/agents/${agentId}/commands failed: ${rest.status}`)
          assert.ok((rest.body.commands ?? []).some((c) => c.name === expectedKey), `Agent ${agentId} cold commands missing ${expectedKey}`)

          await openDraftInUi(page, proxy.url, agentId, nodeCtx.deviceId)
          const keys = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
          assert.ok(keys.includes(expectedKey), `DraftSession(${agentId}) missing /${expectedKey}: ${JSON.stringify(keys)}`)

          const filtered = (await typeAndReadSlashMenu(page, '/pl')).map((i) => i.key)
          assert.ok(filtered.includes('plan'), `DraftSession(${agentId}) /pl prefix missing plan: ${JSON.stringify(filtered)}`)
          assert.ok(filtered.every((k) => k.startsWith('pl')), `DraftSession(${agentId}) /pl filter leaked non-pl command: ${JSON.stringify(filtered)}`)
        }
      })
    },
  },

  // ---- F2: Real `/` Execution & State Reflection (6) ----
  {
    id: 'T1-F2-1',
    tier: 1,
    feature: 'F2',
    title: '/plan execution on Claude Code (setPermissionMode plan, UI Plan badge active, persists across reload)',
    async run() {
      await withHarness('T1-F2-1', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')

        await waitFor(() => isPlanIndicatorActive(page), 'Claude Plan indicator active in UI')
        const snap = await harness.http('GET', `/api/v1/sessions/${ses.id}/snapshot`)
        assert.equal(snap.body.session?.planMode, true, `Snapshot session.planMode should be true: ${JSON.stringify(snap.body.session)}`)

        const wire = nodeCtx.readClaudeWire()
        assert.ok(
          wire.some((w) => w.payload?.request?.subtype === 'set_permission_mode' && w.payload?.request?.mode === 'plan') ||
            wire.some((w) => w.type === 'slash_plan' && w.payload?.permissionMode === 'plan'),
          `Claude CLI fixture did not receive plan permission mode: ${JSON.stringify(wire)}`,
        )

        await page.reload({ waitUntil: 'domcontentloaded' })
        await page.locator('.chat-composer .chat-input').waitFor({ timeout: 10_000 })
        await waitFor(() => isPlanIndicatorActive(page), 'Claude Plan indicator persisted across reload')
      })
    },
  },

  {
    id: 'T1-F2-2',
    tier: 1,
    feature: 'F2',
    title: '/plan execution on Codex (collaborationMode plan in thread/settings/update & turn/start, UI Plan indicator active)',
    async run() {
      await withHarness('T1-F2-2', { browser: true, nodeOpts: { claude: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'codex', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(page), 'Codex Plan indicator active in UI')

        await page.locator('.chat-composer .chat-input').fill('Analyze architecture in plan mode')
        await clickSend(page)
        await waitFor(async () => {
          const evs = await fetchSessionEvents(harness, ses.id)
          return evs.some((e) => e.kind === 'turn_ended')
        }, 'Codex plan turn completed')

        const wire = nodeCtx.readCodexWire()
        assert.ok(
          wire.some((w) => w.method === 'thread/settings/update' && /plan/i.test(JSON.stringify(w.params))) ||
            wire.some((w) => w.method === 'turn/start' && /plan/i.test(JSON.stringify(w.params?.collaborationMode))),
          `Codex wire log missing collaborationMode 'plan': ${JSON.stringify(wire)}`,
        )
      })
    },
  },

  {
    id: 'T1-F2-3',
    tier: 1,
    feature: 'F2',
    title: '/plan & mode switching on ACP (session/set_mode, current_mode_update reflected in UI)',
    async run() {
      await withHarness('T1-F2-3', { browser: true, nodeOpts: { claude: false, codex: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'opencode', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(page), 'ACP Plan indicator active in UI')

        const wire = nodeCtx.readAcpWire()
        assert.ok(
          wire.some((w) => (w.method === 'session/set_mode' && w.params?.modeId === 'plan') || (w.method === 'session/set_config_option' && w.params?.value === 'plan')),
          `ACP wire log missing session/set_mode plan: ${JSON.stringify(wire)}`,
        )

        const patchRes = await harness.http('PATCH', `/api/v1/sessions/${ses.id}`, { modeId: 'architect' })
        assert.ok(patchRes.status >= 200 && patchRes.status < 300, `PATCH modeId architect failed: ${JSON.stringify(patchRes.body)}`)
        const snap = await harness.http('GET', `/api/v1/sessions/${ses.id}/snapshot`)
        assert.equal(snap.body.session?.modeId, 'architect', `Expected modeId 'architect', got ${JSON.stringify(snap.body.session)}`)
      })
    },
  },

  {
    id: 'T1-F2-4',
    tier: 1,
    feature: 'F2',
    title: '/plan & custom command execution on Built-in Platform Agent (DSH ctx.commands.execute, plan/mode & command/done projected)',
    async run() {
      await withHarness(
        'T1-F2-4',
        { browser: true, nodeOpts: { claude: false, codex: false, acp: false, dshChief: true, dshAgent: true } },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'chief', join(root, 'workspace'))
          const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
          await openSessionById(page, proxy.url, ses.id)

          await typeAndReadSlashMenu(page, '/plan')
          await page.locator('.chat-composer .chat-input').press('Enter')
          await waitFor(() => isPlanIndicatorActive(page), 'DSH Chief Plan indicator active')

          const execRes = await harness.http('POST', `/api/v1/sessions/${ses.id}/commands`, { command: 'plan', args: '' })
          assert.ok(execRes.status >= 200 && execRes.status < 300, `POST /commands on DSH failed: ${JSON.stringify(execRes.body)}`)

          const ordSes = await createSessionViaRest(harness, nodeCtx.deviceId, 'dsh-agent', join(root, 'workspace'))
          const ordExec = await harness.http('POST', `/api/v1/sessions/${ordSes.id}/commands`, { command: 'plan', args: '' })
          assert.ok(ordExec.status >= 200 && ordExec.status < 300, `POST /commands on Ordinary DSH failed: ${JSON.stringify(ordExec.body)}`)

          const evs = await fetchSessionEvents(harness, ses.id)
          assert.ok(
            evs.some((e) => e.kind === 'mode_changed' || e.kind === 'command_result'),
            `DSH projector swallowed plan/mode or command/done events: ${JSON.stringify(evs.map((e) => e.kind))}`,
          )
        },
      )
    },
  },

  {
    id: 'T1-F2-5',
    tier: 1,
    feature: 'F2',
    title: '/compact via slash menu + ModelPopover .cx-mp-ctx-action and custom skill insertion /<skill> args',
    async run() {
      await withHarness('T1-F2-5', { browser: true, nodeOpts: { acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        writeClaudeCustomFixture(root)
        writeCodexCustomFixture(root)
        const sesClaude = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const sesCodex = await createSessionViaRest(harness, nodeCtx.deviceId, 'codex', join(root, 'workspace'))

        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, sesClaude.id)

        // 0. Warm up 1 normal turn so tr.usage (usage.real === true) is populated for ModelPopover Context row
        await page.locator('.chat-composer .chat-input').fill('Warm up context usage')
        await clickSend(page)
        await waitFor(async () => {
          const evs = await fetchSessionEvents(harness, sesClaude.id)
          return evs.some((e) => e.kind === 'turn_ended') && evs.some((e) => e.kind === 'usage')
        }, 'Initial Claude turn populated usage')

        // 1a. Trigger /compact via slash menu
        const compactItems = await typeAndReadSlashMenu(page, '/compact')
        assert.ok(compactItems.some((i) => i.key === 'compact'), `Slash menu missing /compact: ${JSON.stringify(compactItems)}`)
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(async () => {
          const evs = await fetchSessionEvents(harness, sesClaude.id)
          return evs.filter((e) => e.kind === 'compaction_ended').length >= 1
        }, 'Slash menu /compact completed')

        // 1b. Trigger /compact via ModelPopover Context action (hover only so click doesn't toggle Context closed)
        await page.locator('.cx-mp-trigger').click()
        const ctxRow = page.locator('.cx-mp-row', { hasText: /Context/i })
        await ctxRow.waitFor({ timeout: 5_000 })
        await ctxRow.hover()
        const compactBtn = page.locator('.cx-mp-ctx-action')
        await compactBtn.waitFor({ timeout: 5_000 })
        await compactBtn.click()
        await waitFor(async () => {
          const evs = await fetchSessionEvents(harness, sesClaude.id)
          return evs.filter((e) => e.kind === 'compaction_ended').length >= 2
        }, 'ModelPopover /compact completed')

        // 2. Click custom skill entry in .cx-slash -> inserts '/proj-deploy ' -> type args -> submit
        await openSessionById(page, proxy.url, sesCodex.id)
        await typeAndReadSlashMenu(page, '/codex-lint')
        await page.locator('ul.cx-slash li[role="option"] button').first().dispatchEvent('mousedown')
        const val = await page.locator('.chat-composer .chat-input').inputValue()
        assert.ok(val.startsWith('/codex-lint'), `Clicking skill should fill '/codex-lint ', got: ${JSON.stringify(val)}`)
        await page.locator('.chat-composer .chat-input').fill('/codex-lint src/')
        await clickSend(page)
        await waitFor(async () => {
          const evs = await fetchSessionEvents(harness, sesCodex.id)
          return evs.some((e) => e.kind === 'turn_ended')
        }, 'Codex skill turn completed')
        const wire = nodeCtx.readCodexWire()
        assert.ok(
          wire.some((w) => w.method === 'turn/start' && JSON.stringify(w.params).includes('codex-lint')),
          `Codex wire missing skill invocation: ${JSON.stringify(wire)}`,
        )
      })
    },
  },

  {
    id: 'T1-F2-6',
    tier: 1,
    feature: 'F2',
    title: 'Draft session (#/chat/new~<agentId>) /plan + command execution handover into newly created ses_... session',
    async run() {
      await withHarness('T1-F2-6', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ cleanup, harness, proxy, nodeCtx, browser }) => {
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openDraftInUi(page, proxy.url, 'claude', nodeCtx.deviceId)

        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(page), 'DraftSession Plan mode activated')

        await page.locator('.chat-composer .chat-input').fill('First draft turn in plan mode')
        await clickSend(page)

        await waitFor(() => /#\/chat\/ses_/.test(page.url()), 'DraftSession transitioned to #/chat/ses_...')
        const sesId = page.url().split('#/chat/')[1]?.split('?')[0]
        assert.ok(sesId?.startsWith('ses_'), `Expected ses_ id, got ${sesId}`)

        await assertSingleUserBubble(page, 'First draft turn in plan mode')
        await waitFor(() => isPlanIndicatorActive(page), 'Plan indicator preserved after draft handover')
        let snap
        await waitFor(async () => {
          snap = await harness.http('GET', `/api/v1/sessions/${sesId}/snapshot`)
          return snap.status === 200 && Boolean(snap.body?.session)
        }, `Created session ${sesId} snapshot ready`)
        assert.equal(snap.status, 200, `Expected 200 from session snapshot, got ${snap.status}`)
        assert.equal(snap.body.session?.planMode, true, `Created session missing planMode: true: ${JSON.stringify(snap.body.session)}`)
      })
    },
  },

  // ---- F3: `+` Attachments & Delivery — Web & DSH (6) ----
  {
    id: 'T1-F3-1',
    tier: 1,
    feature: 'F3',
    title: 'Web desktop + PNG selection, blob: preview, POST /api/v1/attachments 201, send & .cx-att-link lightbox preview',
    async run() {
      await withHarness('T1-F3-1', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        const png = makePngBytes()
        const uploadPromise = page.waitForResponse((r) => r.url().includes('/api/v1/attachments') && r.request().method() === 'POST')
        const fcPromise = page.waitForEvent('filechooser')
        await clickPlusButton(page, false)
        const fc = await fcPromise
        await fc.setFiles([{ name: 'shot.png', mimeType: 'image/png', buffer: png }])

        const uploadRes = await uploadPromise
        assert.equal(uploadRes.status(), 201, `Expected 201 from POST /api/v1/attachments, got ${uploadRes.status()}`)
        await waitForDraftUploadsReady(page, 1)
        await assertAllBlobImagesLoaded(page.locator('.cx-att-draft .cx-att-chip img[src^="blob:"]'))

        await page.locator('.chat-composer .chat-input').fill('Inspect this PNG')
        await clickSend(page)

        await assertSingleUserBubble(page, 'Inspect this PNG', { expectAttachmentName: 'shot.png' })
        await assertAllBlobImagesLoaded(page.locator('.chat-msg-you .cx-att-link img[src^="blob:"]'))

        await page.locator('.chat-msg-you .cx-att-link').first().click()
        const lightbox = page.locator('img.cx-att-lightbox')
        await lightbox.waitFor({ timeout: 8_000 })
        await assertAllBlobImagesLoaded(lightbox)

        await waitFor(() => nodeCtx.readClaudeWire().some((w) => w.type === 'user_turn' && w.payload?.imageCount === 1), 'Claude received PNG image block')
      })
    },
  },

  {
    id: 'T1-F3-2',
    tier: 1,
    feature: 'F3',
    title: 'Web desktop expanded safe MIME upload (.ts video/mp2t & text/typescript, .py, .json, .md, .pdf, .zip) + runtime delivery',
    async run() {
      await withHarness('T1-F3-2', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        for (const [name, mime, content] of [
          ['app.ts', 'video/mp2t', 'export const x: number = 1\n'],
          ['mod.ts', 'text/typescript', 'export const y = 2\n'],
          ['tool.py', 'text/x-python', 'print("ok")\n'],
          ['data.json', 'application/json', '{"ok":true}\n'],
          ['doc.md', 'text/markdown', '# Title\n'],
          ['spec.pdf', 'application/pdf', '%PDF-1.4\n'],
          ['bundle.zip', 'application/zip', Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
        ]) {
          const r = await harness.uploadAttachment({
            name,
            mediaType: mime,
            buffer: typeof content === 'string' ? Buffer.from(content, 'utf8') : content,
          })
          assert.equal(r.status, 201, `REST upload failed for ${name} (${mime}): ${JSON.stringify(r.body)}`)
        }

        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        await attachFilesViaInput(page, [
          { name: 'app.ts', mimeType: 'video/mp2t', buffer: Buffer.from('export const a = 1\n') },
          { name: 'tool.py', mimeType: 'text/x-python', buffer: Buffer.from('print(1)\n') },
        ])
        await waitForDraftUploadsReady(page, 2)
        await page.locator('.chat-composer .chat-input').fill('Check attached code files')
        await clickSend(page)

        await assertSingleUserBubble(page, 'Check attached code files', { expectAttachmentName: 'app.ts' })
        await waitFor(
          () => nodeCtx.readClaudeWire().some((w) => w.type === 'user_turn' && JSON.stringify(w.payload?.blocks).includes('app.ts') && JSON.stringify(w.payload?.blocks).includes('tool.py')),
          'Claude received .ts and .py attachments',
        )
      })
    },
  },

  {
    id: 'T1-F3-3',
    tier: 1,
    feature: 'F3',
    title: 'Built-in Platform Agent (DSH Chief & Ordinary DSH) image + file attachment delivery end-to-end',
    async run() {
      await withHarness(
        'T1-F3-3',
        { browser: true, nodeOpts: { claude: false, codex: false, acp: false, dshChief: true, dshAgent: true } },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          const chiefSes = await createSessionViaRest(harness, nodeCtx.deviceId, 'chief', join(root, 'workspace'))
          const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
          await openSessionById(page, proxy.url, chiefSes.id)

          await attachFilesViaInput(page, [
            { name: 'diagram.png', mimeType: 'image/png', buffer: makePngBytes() },
            { name: 'config.json', mimeType: 'application/json', buffer: Buffer.from('{"env":"qa"}') },
          ])
          await waitForDraftUploadsReady(page, 2)
          await page.locator('.chat-composer .chat-input').fill('DSH chief inspect attachments')
          await clickSend(page)

          await waitFor(
            () => nodeCtx.dshChiefRt.llm.requests.some((r) => /config\.json/.test(JSON.stringify(r.body.messages)) && /image_url|image/.test(JSON.stringify(r.body.messages))),
            'DSH Chief LLM received both image and config.json attachment',
            20_000,
          )

          const ordSes = await createSessionViaRest(harness, nodeCtx.deviceId, 'dsh-agent', join(root, 'workspace'))
          await openSessionById(page, proxy.url, ordSes.id)
          await attachFilesViaInput(page, [
            { name: 'note.md', mimeType: 'text/markdown', buffer: Buffer.from('# DSH Ordinary') },
          ])
          await waitForDraftUploadsReady(page, 1)
          await page.locator('.chat-composer .chat-input').fill('Ordinary DSH inspect note')
          await clickSend(page)

          await waitFor(
            () => nodeCtx.dshAgentRt.llm.requests.some((r) => /note\.md/.test(JSON.stringify(r.body.messages))),
            'Ordinary DSH LLM received note.md attachment',
            20_000,
          )
        },
      )
    },
  },

  {
    id: 'T1-F3-4',
    tier: 1,
    feature: 'F3',
    title: 'DSH attachment echo deduplication ([data-pending-send] clears immediately; strictly 1 user bubble across SSE replay)',
    async run() {
      await withHarness(
        'T1-F3-4',
        { browser: true, nodeOpts: { claude: false, codex: false, acp: false, dshChief: true } },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'chief', join(root, 'workspace'))
          const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
          await openSessionById(page, proxy.url, ses.id)

          await attachFilesViaInput(page, [{ name: 'dedupe.png', mimeType: 'image/png', buffer: makePngBytes() }])
          await waitForDraftUploadsReady(page, 1)
          await page.locator('.chat-composer .chat-input').fill('Echo dedupe check')
          await clickSend(page)

          // Must deduplicate promptly (NOT wait 60s timeout)
          await assertSingleUserBubble(page, 'Echo dedupe check', { expectAttachmentName: 'dedupe.png', timeoutMs: 8_000 })

          // Also assert emitted user_message event preserves attachments
          const evs = await fetchSessionEvents(harness, ses.id)
          const userEv = evs.find((e) => e.kind === 'user_message' && String(e.input).includes('Echo dedupe check'))
          assert.ok(userEv && Array.isArray(userEv.attachments) && userEv.attachments.length === 1, `DSH user_message missing attachments: ${JSON.stringify(userEv)}`)

          // Reload / SSE replay must still show strictly 1 user bubble
          await page.reload({ waitUntil: 'domcontentloaded' })
          await page.locator('.chat-msg-you .cx-user-bubble').first().waitFor({ timeout: 10_000 })
          assert.equal(await page.locator('.chat-msg-you .cx-user-bubble').count(), 1, 'Duplicate user bubble appeared after reload/SSE replay')
        },
      )
    },
  },

  {
    id: 'T1-F3-5',
    tier: 1,
    feature: 'F3',
    title: 'Draft session (#/chat/new~<agentId>) + attachment upload & first-message handover to ses_...',
    async run() {
      await withHarness('T1-F3-5', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ cleanup, harness, proxy, nodeCtx, browser }) => {
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openDraftInUi(page, proxy.url, 'claude', nodeCtx.deviceId)

        await attachFilesViaInput(page, [{ name: 'draft.png', mimeType: 'image/png', buffer: makePngBytes() }])
        await waitForDraftUploadsReady(page, 1)
        await page.locator('.chat-composer .chat-input').fill('First draft with PNG')
        await clickSend(page)

        await waitFor(() => /#\/chat\/ses_/.test(page.url()), 'Draft session navigated to ses_...')
        await assertSingleUserBubble(page, 'First draft with PNG', { expectAttachmentName: 'draft.png' })
        await waitFor(() => nodeCtx.readClaudeWire().some((w) => w.type === 'user_turn' && w.payload?.imageCount === 1), 'Claude received draft image attachment')
      })
    },
  },

  {
    id: 'T1-F3-6',
    tier: 1,
    feature: 'F3',
    title: 'Paste image & long text (>2000 chars) paste attachment upload & send',
    async run() {
      await withHarness('T1-F3-6', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        const longText = 'L'.repeat(2500)
        const pngArr = Array.from(makePngBytes())

        // 1. Long text paste -> creates paste attachment chip
        await page.locator('.chat-composer .chat-input').evaluate((el, txt) => {
          const dt = new DataTransfer()
          dt.setData('text/plain', txt)
          el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
        }, longText)
        await waitForDraftUploadsReady(page, 1)

        // 2. Image file paste -> creates second attachment chip
        await page.locator('.chat-composer .chat-input').evaluate((el, bytes) => {
          const dt = new DataTransfer()
          const file = new File([new Uint8Array(bytes)], 'pasted.png', { type: 'image/png' })
          dt.items.add(file)
          el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
        }, pngArr)
        await waitForDraftUploadsReady(page, 2)

        await page.locator('.chat-composer .chat-input').fill('Pasted items')
        await clickSend(page)
        await assertSingleUserBubble(page, 'Pasted items', { expectAttachmentName: 'pasted.png' })
      })
    },
  },

  // ---- F4: Multi-Platform Parity — Desktop Electron & Mobile <720px (6) ----
  {
    id: 'T1-F4-1',
    tier: 1,
    feature: 'F4',
    title: 'Electron _electron.launch live + PNG upload & blob: preview in Composer & Transcript (0 CSP / E_RENDERER_FAILURE errors)',
    async run() {
      await withHarness('T1-F4-1', { proxy: false, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, nodeCtx }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const el = await launchElectronApp(root, cleanup, { seedHub: { url: harness.baseUrl, token: harness.token } })
        await el.page.evaluate((hash) => { window.location.hash = hash }, `#/chat/${ses.id}`)
        await el.page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })

        await attachFilesViaInput(el.page, [{ name: 'electron-shot.png', mimeType: 'image/png', buffer: makePngBytes() }])
        await waitForDraftUploadsReady(el.page, 1)
        await assertAllBlobImagesLoaded(el.page.locator('.cx-att-draft .cx-att-chip img[src^="blob:"]'))

        await el.page.locator('.chat-composer .chat-input').fill('Electron PNG check')
        await clickSend(el.page)
        await assertSingleUserBubble(el.page, 'Electron PNG check', { expectAttachmentName: 'electron-shot.png' })
        await assertAllBlobImagesLoaded(el.page.locator('.chat-msg-you .cx-att-link img[src^="blob:"]'))
        el.assertNoCspOrRendererErrors()
      })
    },
  },

  {
    id: 'T1-F4-2',
    tier: 1,
    feature: 'F4',
    title: 'Electron _electron.launch adaptive / menu + /plan toggle & reload persistence',
    async run() {
      await withHarness('T1-F4-2', { proxy: false, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, nodeCtx }) => {
        writeClaudeCustomFixture(root)
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const el = await launchElectronApp(root, cleanup, { seedHub: { url: harness.baseUrl, token: harness.token } })
        await el.page.evaluate((hash) => { window.location.hash = hash }, `#/chat/${ses.id}`)
        await el.page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })

        const keys = (await typeAndReadSlashMenu(el.page, '/')).map((i) => i.key)
        assert.ok(keys.includes('plan') && keys.includes('user-audit'), `Electron slash menu missing Claude commands: ${JSON.stringify(keys)}`)

        await typeAndReadSlashMenu(el.page, '/plan')
        await el.page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(el.page), 'Electron Plan badge active')

        await el.page.reload()
        await el.page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })
        await waitFor(() => isPlanIndicatorActive(el.page), 'Electron Plan badge persisted across reload')
        el.assertNoCspOrRendererErrors()
      })
    },
  },

  {
    id: 'T1-F4-3',
    tier: 1,
    feature: 'F4',
    title: 'Electron loopback gateway (setup.cjs) allows --dev origin (127.0.0.1:5180) for attachments & commands (not 403)',
    async run() {
      await withHarness('T1-F4-3', { proxy: false, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness }) => {
        // Launch real Electron with --dev pointing to our proxy and verify window origin
        const devProxy = await startWebProxy(harness.corePort, cleanup)
        const el = await launchElectronApp(root, cleanup, {
          dev: true,
          env: { AA_DEV_URL: `${devProxy.url}/` },
        })
        await el.page.locator('.onb, #main, .chat-list').first().waitFor({ timeout: 20_000 })
        const gwOrigin = await el.page.evaluate(() => window.location.origin)
        assert.equal(gwOrigin, devProxy.url, `Expected --dev Electron window origin ${devProxy.url}, got ${gwOrigin}`)
        el.assertNoCspOrRendererErrors()

        // Test setup.cjs gateway directly with real connected target and --dev origin 127.0.0.1:5180
        const { createSetupRuntime } = await import('../desktop/src/setup.cjs')
        const devOrigin = 'http://127.0.0.1:5180'
        const setupRt = createSetupRuntime({
          app: { getPath: () => join(root, 'shell'), getVersion: () => '1.0.0', isPackaged: false },
          safeStorage: makeTestSafeStorage(false),
          webIndex: join(WEB_DIST_DIR, 'index.html'),
          getManager: () => ({
            stop: async () => {},
            start: async () => {},
            status: () => ({ state: 'online' }),
          }),
          dev: true,
          devUrl: 'http://127.0.0.1:5180/',
          devOrigin,
        })
        const gwUrl = await setupRt.startGateway()
        cleanup.add('setupRt.shutdown', () => setupRt.shutdown())
        const conn = await setupRt.connectRemote({ url: harness.baseUrl, clientToken: harness.token })
        assert.ok(conn?.hub?.url, `setupRt.connectRemote failed: ${JSON.stringify(conn)}`)

        // Negative control: untrusted origin MUST be rejected with 403 (proving origin guard executes, not 503)
        const evilRes = await fetch(`${gwUrl}/api/v1/agents/claude/commands`, {
          headers: { Origin: 'http://evil.example', Authorization: `Bearer ${harness.token}` },
        })
        assert.equal(evilRes.status, 403, `Expected 403 for untrusted Origin, got ${evilRes.status}`)

        const resCmd = await fetch(`${gwUrl}/api/v1/agents/claude/commands`, {
          headers: { Origin: devOrigin, Authorization: `Bearer ${harness.token}` },
        })
        assert.equal(resCmd.status, 200, `Expected 200 on commands with Origin ${devOrigin}, got ${resCmd.status}`)
        const cmdJson = await resCmd.json()
        assert.ok(Array.isArray(cmdJson.commands), `Expected commands array, got ${JSON.stringify(cmdJson)}`)

        const resAtt = await fetch(`${gwUrl}/api/v1/attachments`, {
          method: 'POST',
          headers: {
            Origin: devOrigin,
            Authorization: `Bearer ${harness.token}`,
            'Content-Type': 'image/png',
            'x-attachment-name': 'dev.png',
            'x-attachment-kind': 'image',
          },
          body: makePngBytes(),
        })
        assert.equal(resAtt.status, 201, `Expected 201 on attachment upload with Origin ${devOrigin}, got ${resAtt.status}`)
        const attJson = await resAtt.json()
        assert.ok(attJson.attachment?.id, `Missing attachment.id in ${JSON.stringify(attJson)}`)
      })
    },
  },

  {
    id: 'T1-F4-4',
    tier: 1,
    feature: 'F4',
    title: 'Mobile <720px (390x844, hasTouch) .ph-round + attachment upload, preview, send & scrollWidth <= innerWidth',
    async run() {
      await withHarness('T1-F4-4', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
          viewport: { width: 390, height: 844 },
          phone: true,
        })
        await openSessionById(page, proxy.url, ses.id)
        await page.locator('.app-phone').waitFor({ timeout: 10_000 })

        const plusBtn = page.locator('button.ph-round')
        await plusBtn.waitFor({ timeout: 10_000 })
        const fcPromise = page.waitForEvent('filechooser')
        await plusBtn.tap()
        const fc = await fcPromise
        await fc.setFiles([
          { name: 'phone.png', mimeType: 'image/png', buffer: makePngBytes() },
          { name: 'log.txt', mimeType: 'text/plain', buffer: Buffer.from('mobile log') },
        ])
        await waitForDraftUploadsReady(page, 2)
        await assertAllBlobImagesLoaded(page.locator('.cx-att-draft .cx-att-chip img[src^="blob:"]'))
        await assertNoHorizontalOverflow(page)

        await page.locator('.chat-composer .chat-input').fill('Mobile upload')
        await clickSend(page)
        await assertSingleUserBubble(page, 'Mobile upload', { expectAttachmentName: 'phone.png' })
        await assertNoHorizontalOverflow(page)
      })
    },
  },

  {
    id: 'T1-F4-5',
    tier: 1,
    feature: 'F4',
    title: 'Mobile <720px / slash menu tap selection + .ph-opts-btn -> .sheet .ph-opts Plan mode toggle',
    async run() {
      await withHarness('T1-F4-5', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        writeClaudeCustomFixture(root)
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
          viewport: { width: 390, height: 844 },
          phone: true,
        })
        await openSessionById(page, proxy.url, ses.id)

        const items = await typeAndReadSlashMenu(page, '/')
        assert.ok(items.some((i) => i.key === 'plan'), `Mobile slash menu missing /plan: ${JSON.stringify(items)}`)
        await page.locator('.chat-composer .chat-input').press('Escape')

        await page.locator('button.ph-opts-btn').tap()
        const sheet = page.locator('.sheet .ph-opts')
        await sheet.waitFor({ timeout: 8_000 })
        const planToggle = sheet.locator('button.cx-toggle', { hasText: /Plan/i })
        await planToggle.waitFor({ timeout: 5_000 })
        await planToggle.tap()
        await waitFor(async () => (await planToggle.getAttribute('aria-pressed')) === 'true', 'Mobile sheet Plan toggle aria-pressed=true')

        // Close sheet & verify .ph-opts-btn reflects Plan mode
        await page.keyboard.press('Escape')
        const optsLabel = await page.locator('button.ph-opts-btn').getAttribute('aria-label')
        assert.ok(/plan/i.test(optsLabel || ''), `Mobile .ph-opts-btn aria-label missing Plan state: ${optsLabel}`)
      })
    },
  },

  {
    id: 'T1-F4-6',
    tier: 1,
    feature: 'F4',
    title: 'Mobile Capacitor packaging parity (Info.plist camera/photo usage descriptions, capacitor.config.json webDir, web/dist sync parity)',
    async run() {
      const plistPath = join(MOBILE_DIR, 'ios', 'App', 'App', 'Info.plist')
      assert.ok(existsSync(plistPath), `Missing ${plistPath}`)
      const plist = readFileSync(plistPath, 'utf8')
      assert.match(plist, /<key>NSCameraUsageDescription<\/key>\s*<string>[^<]+<\/string>/, 'Info.plist missing non-empty NSCameraUsageDescription')
      assert.match(plist, /<key>NSPhotoLibraryUsageDescription<\/key>\s*<string>[^<]+<\/string>/, 'Info.plist missing non-empty NSPhotoLibraryUsageDescription')

      const capCfgPath = join(MOBILE_DIR, 'capacitor.config.json')
      const capCfg = JSON.parse(readFileSync(capCfgPath, 'utf8'))
      assert.equal(capCfg.webDir, '../web/dist', `capacitor.config.json webDir must be '../web/dist', got ${capCfg.webDir}`)

      const webIndex = readFileSync(join(WEB_DIST_DIR, 'index.html'), 'utf8')
      const iosSyncedIndex = join(MOBILE_DIR, 'ios', 'App', 'App', 'public', 'index.html')
      const androidSyncedIndex = join(MOBILE_DIR, 'android', 'app', 'src', 'main', 'assets', 'public', 'index.html')
      assert.ok(existsSync(iosSyncedIndex), `Missing Capacitor iOS synced ${iosSyncedIndex}`)
      assert.ok(existsSync(androidSyncedIndex), `Missing Capacitor Android synced ${androidSyncedIndex}`)
      assert.equal(readFileSync(iosSyncedIndex, 'utf8'), webIndex, 'iOS public/index.html is out of sync with web/dist/index.html (run cap sync)')
      assert.equal(readFileSync(androidSyncedIndex, 'utf8'), webIndex, 'Android assets/public/index.html is out of sync with web/dist/index.html (run cap sync)')
    },
  },
]

// ===========================================================================
// TIER 2 — BOUNDARY & CORNER CASES (21 tests: 5 F1, 5 F2, 6 F3, 5 F4)
// ===========================================================================

export const TIER_2_TESTS = [
  // ---- F1 Boundaries (5) ----
  {
    id: 'T2-F1-1',
    tier: 2,
    feature: 'F1',
    title: 'Dynamic commands_updated SSE push refreshes open .cx-slash live without reload',
    async run() {
      const root = createIsolatedRoot('aa-e2e-t2-f1-1-')
      const unblockFile = join(root, 'slow-unblock')
      const cleanup = new CleanupStack()
      try {
        const harness = await startHubHarness(root, cleanup)
        const proxy = await startWebProxy(harness.corePort, cleanup)
        const nodeCtx = await startRealMultiAgentNode(harness, root, cleanup, {
          claude: false,
          codex: false,
          acpEnv: { AA_SLOW_UNBLOCK_FILE: unblockFile },
        })
        const browser = await launchBrowser(cleanup)
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'opencode', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        // Start a SLOW turn that defers available_commands_update until unblockFile exists
        await page.locator('.chat-composer .chat-input').fill('SLOW DYNAMIC_COMMANDS_PUSH')
        await clickSend(page)
        try {
          const beforeItems = await typeAndReadSlashMenu(page, '/')
          assert.ok(!beforeItems.some((i) => i.key === 'acp-dynamic-cmd'), 'acp-dynamic-cmd must not appear before dynamic push')
          writeFileSync(unblockFile, '1')

          // Keep the SAME .cx-slash menu open (do not re-type '/') and verify it refreshes live from commands_updated SSE
          await waitFor(async () => {
            const codes = await page.locator('ul.cx-slash[role="listbox"] li[role="option"] button code').allTextContents()
            return codes.some((c) => c.trim() === '/acp-dynamic-cmd')
          }, 'Open .cx-slash refreshed live with acp-dynamic-cmd from commands_updated SSE')
        } finally {
          writeFileSync(unblockFile, '1')
        }
      } finally {
        try {
          await cleanup.run()
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      }
    },
  },

  {
    id: 'T2-F1-2',
    tier: 2,
    feature: 'F1',
    title: 'Empty / no-match /nonexistent_xyz hides .cx-slash gracefully; Escape clears without sending',
    async run() {
      await withHarness('T2-F1-2', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        const input = page.locator('.chat-composer .chat-input')
        await input.fill('/nonexistent_xyz')
        await sleep(150)
        assert.equal(await page.locator('ul.cx-slash').count(), 0, '.cx-slash should stay hidden on no-match')

        await typeAndReadSlashMenu(page, '/')
        await input.press('Escape')
        assert.equal(await page.locator('ul.cx-slash').count(), 0, 'Escape should close .cx-slash')
        assert.equal(await input.inputValue(), '', 'Escape should clear / draft without sending')
        assert.equal(await page.locator('.chat-msg-you').count(), 0, 'Escape must not send a user message')
      })
    },
  },

  {
    id: 'T2-F1-3',
    tier: 2,
    feature: 'F1',
    title: 'IME composition (isComposing: true on Enter / ArrowDown) does not prematurely execute or navigate .cx-slash',
    async run() {
      await withHarness('T2-F1-3', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        await typeAndReadSlashMenu(page, '/')
        const before = await page.locator('ul.cx-slash li[aria-selected="true"] code').textContent()

        await page.locator('.chat-composer .chat-input').evaluate((el) => {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', isComposing: true, bubbles: true, cancelable: true }))
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
        })
        await sleep(150)
        assert.equal(await page.locator('ul.cx-slash').count(), 1, 'IME Enter must not close or execute .cx-slash')
        const after = await page.locator('ul.cx-slash li[aria-selected="true"] code').textContent()
        assert.equal(after, before, 'IME ArrowDown must not change selected slash option')
      })
    },
  },

  {
    id: 'T2-F1-4',
    tier: 2,
    feature: 'F1',
    title: 'Agent with commands: [] / missing optional skills capability degrades cleanly without crashing composer',
    async run() {
      await withHarness(
        'T2-F1-4',
        { browser: true, nodeOpts: { claude: false, codex: false, acpCommands: [] } },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'opencode', join(root, 'workspace'))
          const { page, pageErrors } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
          await openSessionById(page, proxy.url, ses.id)

          const input = page.locator('.chat-composer .chat-input')
          await input.fill('/')
          await sleep(200)
          assert.equal(pageErrors.length, 0, `Composer crashed with empty commands: ${JSON.stringify(pageErrors)}`)
          await input.fill('Normal text message works')
          await clickSend(page)
          await assertSingleUserBubble(page, 'Normal text message works')
        },
      )
    },
  },

  {
    id: 'T2-F1-5',
    tier: 2,
    feature: 'F1',
    title: 'Duplicate command names across native & custom scopes deduplicate/disambiguate deterministically',
    async run() {
      await withHarness('T2-F1-5', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        mkdirSync(join(root, 'claude', 'commands'), { recursive: true })
        // Deliberately shadow native 'plan' and 'review' in user .claude/commands
        writeFileSync(join(root, 'claude', 'commands', 'plan.md'), '---\ndescription: User override plan\n---\nCustom plan\n')
        writeFileSync(join(root, 'claude', 'commands', 'review.md'), '---\ndescription: User review\n---\nCustom review\n')

        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const cmdRes = await harness.http('GET', `/api/v1/sessions/${ses.id}/commands`)
        assert.equal(cmdRes.status, 200)
        const planCmds = (cmdRes.body.commands ?? []).filter((c) => c.name === 'plan')
        assert.equal(planCmds.length, 1, `Expected deterministic dedupe of 'plan' to 1 entry, got ${JSON.stringify(planCmds)}`)

        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)
        const items = await typeAndReadSlashMenu(page, '/')
        const uiPlans = items.filter((i) => i.key === 'plan')
        assert.equal(uiPlans.length, 1, `UI slash menu had duplicate /plan entries: ${JSON.stringify(uiPlans)}`)
      })
    },
  },

  // ---- F2 Boundaries (5) ----
  {
    id: 'T2-F2-1',
    tier: 2,
    feature: 'F2',
    title: 'Unknown or failing command returns ok: false + visible error feedback; composer stays interactive',
    async run() {
      await withHarness('T2-F2-1', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const badRes = await harness.http('POST', `/api/v1/sessions/${ses.id}/commands`, { command: 'definitely_nonexistent_cmd', args: '' })
        assert.notEqual(badRes.status, 501, 'node.session.command not implemented (501)')
        assert.notEqual(badRes.body?.error?.code, 'E_UNSUPPORTED_METHOD', 'node.session.command returned E_UNSUPPORTED_METHOD')
        assert.equal(badRes.status, 200, `Expected 200 with ok:false for unknown command, got ${badRes.status}: ${JSON.stringify(badRes.body)}`)
        assert.equal(badRes.body?.ok, false, `Expected ok:false for unknown command, got ${JSON.stringify(badRes.body)}`)
        assert.ok(typeof badRes.body?.error === 'string' && badRes.body.error.length > 0, `Expected non-empty error string, got ${JSON.stringify(badRes.body)}`)

        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        const input = page.locator('.chat-composer .chat-input')
        await input.fill('/definitely_nonexistent_cmd')
        await input.press('Enter')
        await waitFor(async () => {
          const texts = await page.locator('.toasts .toast, .cx-notice, .cx-cmd-result.is-error').allTextContents()
          return texts.some((t) => /unknown|not found|unsupported|invalid|fail|error|definitely_nonexistent_cmd/i.test(t))
        }, 'Visible UI error feedback for unknown slash command')
        assert.equal(await input.isDisabled(), false, 'Composer input must stay interactive after command error')

        // Composer must still accept normal prompt
        await input.fill('Still interactive')
        await clickSend(page)
        await assertSingleUserBubble(page, 'Still interactive')
      })
    },
  },

  {
    id: 'T2-F2-2',
    tier: 2,
    feature: 'F2',
    title: 'Busy turn guard — /compact during active turn shows busy-unavailable feedback without corrupting turn',
    async run() {
      const root = createIsolatedRoot('aa-e2e-t2-f2-2-')
      const unblockFile = join(root, 'slow-unblock')
      const cleanup = new CleanupStack()
      try {
        const harness = await startHubHarness(root, cleanup)
        const proxy = await startWebProxy(harness.corePort, cleanup)
        const nodeCtx = await startRealMultiAgentNode(harness, root, cleanup, {
          codex: false,
          acp: false,
          claudeEnv: { AA_SLOW_UNBLOCK_FILE: unblockFile },
        })
        const browser = await launchBrowser(cleanup)
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        await page.locator('.chat-composer .chat-input').fill('SLOW turn in progress')
        await clickSend(page)
        try {
          await page.locator('.cx-turn-header.is-running, button[aria-label="Stop"]').first().waitFor({ timeout: 5_000 })

          await page.locator('.chat-composer .chat-input').fill('/compact')
          await page.locator('.chat-composer .chat-input').press('Enter')

          const toast = page.locator('.toasts .toast')
          await toast.waitFor({ timeout: 5_000 })
          const txt = await toast.first().textContent()
          assert.ok(/finish|busy|unavailable|wait|compact/i.test(txt || ''), `Expected busy-unavailable toast, got: ${txt}`)
        } finally {
          writeFileSync(unblockFile, '1')
        }
      } finally {
        try {
          await cleanup.run()
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      }
    },
  },

  {
    id: 'T2-F2-3',
    tier: 2,
    feature: 'F2',
    title: 'Offline device / disconnected Hub blocks or errors command execution explicitly (never silent success)',
    async run() {
      await withHarness('T2-F2-3', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        // Online baseline: /plan command executes cleanly
        const okRes = await harness.http('POST', `/api/v1/sessions/${ses.id}/commands`, { command: 'plan', args: '' })
        assert.equal(okRes.status, 200, `Online baseline command failed: ${okRes.status} ${JSON.stringify(okRes.body)}`)
        assert.equal(okRes.body?.ok, true, `Online baseline command should return ok:true, got ${JSON.stringify(okRes.body)}`)
        await harness.http('PATCH', `/api/v1/sessions/${ses.id}`, { planMode: false })

        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)
        await typeAndReadSlashMenu(page, '/plan')

        await nodeCtx.node.stop()
        await waitFor(() => !harness.core.hub.isOnline(nodeCtx.deviceId), 'Device went offline')

        const res = await harness.http('POST', `/api/v1/sessions/${ses.id}/commands`, { command: 'plan', args: '' })
        assert.equal(res.status, 503, `Expected 503 E_DEVICE_OFFLINE, got ${res.status}: ${JSON.stringify(res.body)}`)
        assert.equal(res.body?.error?.code, 'E_DEVICE_OFFLINE', `Expected E_DEVICE_OFFLINE, got ${JSON.stringify(res.body)}`)

        const input = page.locator('.chat-composer .chat-input')
        if ((await input.count()) > 0 && !(await input.isDisabled())) {
          await input.press('Enter')
        }
        await waitFor(async () => {
          const texts = await page.locator('.toasts .toast, .chat-note[role="status"], .cx-readonly[role="status"]').allTextContents()
          return texts.some((t) => /offline|disconnect|unavailable|read-only/i.test(t))
        }, 'UI surfaces explicit offline feedback when device disconnects')
        assert.equal(await isPlanIndicatorActive(page), false, 'Plan indicator must not activate while device is offline')
      })
    },
  },

  {
    id: 'T2-F2-4',
    tier: 2,
    feature: 'F2',
    title: 'Dynamic mode_changed SSE event from runtime updates Plan badge without UI interaction',
    async run() {
      await withHarness('T2-F2-4', { browser: true, nodeOpts: { claude: false, codex: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'opencode', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        assert.equal(await isPlanIndicatorActive(page), false, 'Plan mode should initially be false')
        // ACP fixture DYNAMIC_COMMANDS_PUSH emits current_mode_update { currentModeId: 'plan' }
        await page.locator('.chat-composer .chat-input').fill('DYNAMIC_COMMANDS_PUSH')
        await clickSend(page)
        await waitFor(() => isPlanIndicatorActive(page), 'Plan indicator updated via SSE mode_changed without UI toggle')
      })
    },
  },

  {
    id: 'T2-F2-5',
    tier: 2,
    feature: 'F2',
    title: 'Toggling /plan off (planMode: false) restores default execution mode in both runtime and UI',
    async run() {
      await withHarness('T2-F2-5', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(page), 'Plan turned ON')

        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(async () => !(await isPlanIndicatorActive(page)), 'Plan turned OFF')

        const snap = await harness.http('GET', `/api/v1/sessions/${ses.id}/snapshot`)
        assert.equal(snap.body.session?.planMode, false, `Expected planMode=false after toggling off: ${JSON.stringify(snap.body.session)}`)
      })
    },
  },

  // ---- F3 Boundaries (6) ----
  {
    id: 'T2-F3-1',
    tier: 2,
    feature: 'F3',
    title: 'Blocked dangerous MIMEs (text/html, image/svg+xml, application/xhtml+xml) return 400 E_VALIDATION + actionable UI chip error',
    async run() {
      await withHarness('T2-F3-1', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        for (const [name, mime, body] of [
          ['evil.html', 'text/html', '<script>alert(1)</script>'],
          ['vec.svg', 'image/svg+xml', '<svg onload="alert(1)"/>'],
          ['doc.xhtml', 'application/xhtml+xml', '<html xmlns="http://www.w3.org/1999/xhtml"/>'],
        ]) {
          const r = await harness.uploadAttachment({ name, mediaType: mime, buffer: Buffer.from(body) })
          assert.equal(r.status, 400, `Expected 400 for blocked ${mime}, got ${r.status}`)
          assert.equal(r.body?.error?.code, 'E_VALIDATION', `Expected E_VALIDATION for ${mime}: ${JSON.stringify(r.body)}`)
          assert.ok(r.body?.error?.details, `Expected structured details on E_VALIDATION: ${JSON.stringify(r.body)}`)
        }

        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        await attachFilesViaInput(page, [{ name: 'bad.html', mimeType: 'text/html', buffer: Buffer.from('<h1>x</h1>') }])
        const errChip = page.locator('.cx-att-draft .cx-att-chip.is-error')
        await errChip.waitFor({ timeout: 8_000 })
        const title = await errChip.getAttribute('title')
        const toastTxt = await page.locator('.toasts .toast').first().textContent().catch(() => '')
        const combined = `${title || ''} ${toastTxt || ''}`
        assert.ok(/text\/html|media|type|unsupported|not supported|allowed/i.test(combined), `Expected specific media-type error, got "${combined}"`)
        assert.equal(await page.locator('.chat-composer .chat-submit').isDisabled(), true, 'Send must remain disabled with error chip')
      })
    },
  },

  {
    id: 'T2-F3-2',
    tier: 2,
    feature: 'F3',
    title: 'Size limits (>10 MiB image, >20 MiB file, >25 MiB HTTP 413, 0-byte empty file) rejected cleanly',
    async run() {
      await withHarness('T2-F3-2', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        // 0-byte REST
        const emptyRes = await harness.uploadAttachment({ name: 'empty.txt', mediaType: 'text/plain', buffer: Buffer.alloc(0) })
        assert.equal(emptyRes.status, 400)
        assert.equal(emptyRes.body?.error?.code, 'E_VALIDATION')

        // >25 MiB REST -> 413
        const hugeRes = await harness.uploadAttachment({ name: 'huge.bin', mediaType: 'application/octet-stream', buffer: makeBinaryFile(25 * 1024 * 1024 + 1024) })
        assert.equal(hugeRes.status, 413, `Expected 413 for >25 MiB, got ${hugeRes.status}`)

        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        // >10 MiB image in UI -> rejected toast + 0 chips
        await attachFilesViaInput(page, [{ name: 'big.png', mimeType: 'image/png', buffer: makeBinaryFile(10 * 1024 * 1024 + 100) }])
        await waitFor(async () => {
          const texts = await page.locator('.toasts .toast').allTextContents()
          return texts.some((t) => /big\.png/i.test(t) && /large|big|size|limit/i.test(t))
        }, 'big.png >10 MiB size rejection toast')
        assert.equal(await page.locator('.cx-att-draft .cx-att-chip').count(), 0, 'Oversized big.png must not add draft chip')

        // Wait for prior toast to clear before testing big.txt
        await waitFor(async () => (await page.locator('.toasts .toast').count()) === 0, 'big.png toast cleared', 6_000)

        // >20 MiB file in UI -> rejected toast + 0 chips
        await attachFilesViaInput(page, [{ name: 'big.txt', mimeType: 'text/plain', buffer: makeBinaryFile(20 * 1024 * 1024 + 100) }])
        await waitFor(async () => {
          const texts = await page.locator('.toasts .toast').allTextContents()
          return texts.some((t) => /big\.txt/i.test(t) && /large|big|size|limit/i.test(t))
        }, 'big.txt >20 MiB size rejection toast')
        assert.equal(await page.locator('.cx-att-draft .cx-att-chip').count(), 0, 'Oversized big.txt must not add draft chip')
      })
    },
  },

  {
    id: 'T2-F3-3',
    tier: 2,
    feature: 'F3',
    title: 'Max 20 attachments (21st triggers tooMany) + removing .is-uploading chip aborts upload, revokes blob: & restores send',
    async run() {
      let delayUpload = false
      await withHarness(
        'T2-F3-3',
        {
          browser: true,
          nodeOpts: { codex: false, acp: false },
          proxyOpts: {
            onApiRequest: (req, res, url) => {
              if (delayUpload && req.method === 'POST' && url.pathname === '/api/v1/attachments') {
                setTimeout(() => {
                  if (!res.destroyed) {
                    res.writeHead(500, { 'content-type': 'application/json' })
                    res.end(JSON.stringify({ error: { code: 'E_INTERNAL', message: 'delayed' } }))
                  }
                }, 4000)
                return true
              }
              return false
            },
          },
        },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
          const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
          await openSessionById(page, proxy.url, ses.id)

          const batch20 = Array.from({ length: 20 }, (_, i) => ({
            name: `f${i}.txt`,
            mimeType: 'text/plain',
            buffer: Buffer.from(`file ${i}`),
          }))
          await attachFilesViaInput(page, batch20)
          await waitForDraftUploadsReady(page, 20, 20_000)

          // 21st triggers cx.att.tooMany
          await attachFilesViaInput(page, [{ name: 'f21.txt', mimeType: 'text/plain', buffer: Buffer.from('21') }])
          await page.locator('.toasts .toast').first().waitFor({ timeout: 5_000 })
          assert.equal(await page.locator('.cx-att-draft .cx-att-chip').count(), 20)

          // Remove one so we can test in-flight abort + blob: revoke
          await page.locator('.cx-att-draft .cx-att-chip button[aria-label^="Remove "]').first().click()
          delayUpload = true
          await attachFilesViaInput(page, [{ name: 'slow-img.png', mimeType: 'image/png', buffer: makePngBytes() }])
          const uploadingChip = page.locator('.cx-att-draft .cx-att-chip.is-uploading')
          await uploadingChip.waitFor({ timeout: 5_000 })
          const blobUrl = await uploadingChip.locator('img').getAttribute('src')
          assert.ok(blobUrl?.startsWith('blob:'))
          assert.equal(await page.locator('.chat-composer .chat-submit').isDisabled(), true, 'Send disabled while uploading')

          await uploadingChip.locator('button[aria-label^="Remove "]').click()
          await waitFor(async () => (await page.locator('.cx-att-draft .cx-att-chip.is-uploading').count()) === 0, 'uploading chip removed')
          assert.equal(await page.locator('.chat-composer .chat-submit').isDisabled(), false, 'Send restored after aborting upload')

          const blobAlive = await page.evaluate(async (u) => {
            try {
              await fetch(u)
              return true
            } catch {
              return false
            }
          }, blobUrl)
          assert.equal(blobAlive, false, 'Removed attachment blob: URL should be revoked')
        },
      )
    },
  },

  {
    id: 'T2-F3-4',
    tier: 2,
    feature: 'F3',
    title: 'Upload failure (500) disables send -> .cx-att-retry succeeds on recovery + draft image/error persistence across reload',
    async run() {
      let failNextUpload = true
      await withHarness(
        'T2-F3-4',
        {
          browser: true,
          nodeOpts: { codex: false, acp: false },
          proxyOpts: {
            onApiRequest: (_req, res, url) => {
              if (failNextUpload && url.pathname === '/api/v1/attachments') {
                failNextUpload = false
                res.writeHead(500, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ error: { code: 'E_INTERNAL', message: 'injected failure' } }))
                return true
              }
              return false
            },
          },
        },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
          const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
          await openSessionById(page, proxy.url, ses.id)

          await attachFilesViaInput(page, [{ name: 'retry.png', mimeType: 'image/png', buffer: makePngBytes() }])
          await page.locator('.cx-att-draft .cx-att-chip.is-error').waitFor({ timeout: 8_000 })
          assert.equal(await page.locator('.chat-composer .chat-submit').isDisabled(), true, 'Send disabled on upload error')

          // Wait past useChatRuns 250ms debounce for draft persistence before reloading
          await waitFor(
            async () => (await page.evaluate(() => localStorage.getItem('anywhereai.chat.v2') || '')).includes('retry.png'),
            'Draft retry.png persisted in localStorage after >250ms debounce',
            3_000,
          )

          // Reload page — draft image/error persistence must keep the chip in error state for retry
          await page.reload({ waitUntil: 'domcontentloaded' })
          await page.locator('.chat-composer .chat-input').waitFor({ timeout: 10_000 })
          await waitFor(
            async () => (await page.locator('.cx-att-draft .cx-att-chip').count()) === 1,
            'Draft image attachment persisted across reload',
          )

          const retryBtn = page.locator('.cx-att-draft .cx-att-chip .cx-att-retry')
          assert.equal(await retryBtn.count(), 1, 'Expected .cx-att-retry on persisted error chip after reload')
          await retryBtn.click()
          await waitForDraftUploadsReady(page, 1)
          await page.locator('.chat-composer .chat-input').fill('Recovered retry upload')
          await clickSend(page)
          await assertSingleUserBubble(page, 'Recovered retry upload', { expectAttachmentName: 'retry.png' })
        },
      )
    },
  },

  {
    id: 'T2-F3-5',
    tier: 2,
    feature: 'F3',
    title: 'Node 5–10 MiB uncompressed image (6 MiB GIF) & ACP promptCapabilities.image === false gating',
    async run() {
      await withHarness(
        'T2-F3-5',
        { browser: true, nodeOpts: { claude: true, codex: false, acp: true, acpImageCap: false } },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
          const bigGif = makeGifBytes(6 * 1024 * 1024)

          // Part A: 6 MiB GIF (>5 MiB Node base64 threshold, <=10 MiB Web limit) on image-capable Claude
          const sesClaude = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
          await openSessionById(page, proxy.url, sesClaude.id)
          await attachFilesViaInput(page, [{ name: 'anim-6mb.gif', mimeType: 'image/gif', buffer: bigGif }])
          await waitForDraftUploadsReady(page, 1, 20_000)

          await page.locator('.chat-composer .chat-input').fill('Check 6MB GIF on image-capable Claude')
          await clickSend(page)
          await waitFor(
            () => nodeCtx.readClaudeWire().some((w) => w.type === 'user_turn' && w.payload?.text.includes('Check 6MB GIF')),
            'Claude received 6MB GIF turn',
            15_000,
          )
          const claudeTurn = nodeCtx.readClaudeWire().find((w) => w.type === 'user_turn' && w.payload?.text.includes('Check 6MB GIF'))
          assert.equal(claudeTurn.payload.imageCount, 1, `Node must deliver 6 MiB GIF image block to image-capable Claude: ${JSON.stringify(claudeTurn.payload)}`)

          // Part B: ACP promptCapabilities.image === false gating
          const sesAcp = await createSessionViaRest(harness, nodeCtx.deviceId, 'opencode', join(root, 'workspace'))
          await openSessionById(page, proxy.url, sesAcp.id)
          await attachFilesViaInput(page, [
            { name: 'gated.png', mimeType: 'image/png', buffer: makePngBytes('acp-gated') },
            { name: 'acp-6mb.gif', mimeType: 'image/gif', buffer: bigGif },
          ])
          await waitForDraftUploadsReady(page, 2, 20_000)

          await page.locator('.chat-composer .chat-input').fill('Check ACP imageCap=false gating')
          await clickSend(page)
          await waitFor(
            () => nodeCtx.readAcpWire().some((w) => w.method === 'prompt_blocks'),
            'ACP received prompt turn',
            15_000,
          )
          const acpTurn = nodeCtx.readAcpWire().find((w) => w.method === 'prompt_blocks')
          assert.equal(acpTurn.payload.imageCount, 0, `ACP with promptCapabilities.image=false must NOT receive image blocks: ${JSON.stringify(acpTurn.payload)}`)
          assert.ok(
            acpTurn.payload.text.includes('gated.png') && acpTurn.payload.text.includes('acp-6mb.gif'),
            `ACP fallback text should reference gated.png and acp-6mb.gif: ${acpTurn.payload.text}`,
          )
        },
      )
    },
  },

  {
    id: 'T2-F3-6',
    tier: 2,
    feature: 'F3',
    title: 'Device offline & browser/Hub SSE offline disables + with visible status feedback',
    async run() {
      await withHarness('T2-F3-6', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { ctx, page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        const input = page.locator('.chat-composer .chat-input')
        const plusBtn = page.locator('.chat-box-row button[aria-label*="Add attachment"]')
        await plusBtn.waitFor({ timeout: 10_000 })

        // Pre-state on online device + live session: no offline note, controls enabled
        assert.equal(await page.locator('.chat-note[role="status"]').count(), 0, 'Online live session must start with 0 .chat-note banners')
        assert.equal(await input.isDisabled(), false, 'Composer input enabled while online')
        assert.equal(await plusBtn.isDisabled(), false, 'Desktop + enabled while online')

        // 1. Browser offline -> store online becomes false -> chat.netOffline + controls disabled
        await ctx.setOffline(true)
        await page.evaluate(() => window.dispatchEvent(new Event('offline')))
        await waitFor(
          async () => {
            const notes = await page.locator('.chat-note[role="status"]').allTextContents()
            return notes.some((n) => /You.re offline|offline.*back online|network/i.test(n))
          },
          'Browser offline status banner rendered via store online state',
        )
        assert.equal(await input.isDisabled(), true, 'Composer input disabled while browser is offline')
        assert.equal(await plusBtn.isDisabled(), true, 'Desktop + disabled while browser is offline')

        // Restore browser online -> banner clears & controls re-enable
        await ctx.setOffline(false)
        await page.evaluate(() => window.dispatchEvent(new Event('online')))
        await waitFor(async () => (await page.locator('.chat-note[role="status"]').count()) === 0, 'Offline banner cleared on reconnect')
        assert.equal(await input.isDisabled(), false, 'Composer input re-enabled after reconnect')
        assert.equal(await plusBtn.isDisabled(), false, 'Desktop + re-enabled after reconnect')

        // 2. Separately test device offline on DraftSession
        await nodeCtx.node.stop()
        await waitFor(() => !harness.core.hub.isOnline(nodeCtx.deviceId), 'Device offline')

        await openDraftInUi(page, proxy.url, 'claude', nodeCtx.deviceId)
        await plusBtn.waitFor({ timeout: 10_000 })
        assert.equal(await plusBtn.isDisabled(), true, 'Desktop + must be disabled when device is offline')
        const label = await plusBtn.getAttribute('aria-label')
        assert.ok(/offline/i.test(label || ''), `Disabled + aria-label must state offline reason: ${label}`)
        await waitFor(
          async () => (await page.locator('.chat-note[role="status"]').allTextContents()).some((n) => /device is offline/i.test(n)),
          'DraftSession shows device-offline note',
        )
      })
    },
  },

  // ---- F4 Boundaries (5) ----
  {
    id: 'T2-F4-1',
    tier: 2,
    feature: 'F4',
    title: 'Mobile <720px touch tap on disabled + (device offline) produces visible status feedback (not silent swallow)',
    async run() {
      await withHarness('T2-F4-1', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ cleanup, harness, proxy, nodeCtx, browser }) => {
        await nodeCtx.node.stop()
        await waitFor(() => !harness.core.hub.isOnline(nodeCtx.deviceId), 'Device offline')

        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
          viewport: { width: 390, height: 844 },
          phone: true,
        })
        await openDraftInUi(page, proxy.url, 'claude', nodeCtx.deviceId)
        const plusBtn = page.locator('button.ph-round')
        await plusBtn.waitFor({ timeout: 10_000 })
        assert.equal(await plusBtn.isDisabled(), true, 'Mobile + must be disabled when device is offline')

        // Tap disabled + area and assert a NEW .toasts .toast (never pre-existing .chat-note)
        await tapDisabledPlusAndAssertNewFeedback(page, plusBtn, { isPhone: true })
      })
    },
  },

  {
    id: 'T2-F4-2',
    tier: 2,
    feature: 'F4',
    title: 'Mobile <720px non-bot CLI offline + idle transitions cleanly to .cx-readonly[role="status"] with View devices action',
    async run() {
      await withHarness('T2-F4-2', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
          viewport: { width: 390, height: 844 },
          phone: true,
        })
        await openSessionById(page, proxy.url, ses.id)
        await page.locator('.chat-composer .chat-input').waitFor({ timeout: 10_000 })

        await nodeCtx.node.stop()
        const ro = page.locator('.cx-readonly[role="status"]')
        await ro.waitFor({ timeout: 10_000 })
        const txt = await ro.textContent()
        assert.ok(/offline|read-only/i.test(txt || ''), `ReadOnlyDock text missing offline notice: ${txt}`)
        await ro.locator('button', { hasText: /View devices/i }).waitFor({ timeout: 5_000 })
      })
    },
  },

  {
    id: 'T2-F4-3',
    tier: 2,
    feature: 'F4',
    title: 'Mobile small viewport 375x667 with multiple attachment chips + .cx-slash open has zero horizontal overflow & >=44px targets',
    async run() {
      await withHarness('T2-F4-3', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        writeClaudeCustomFixture(root)
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
          viewport: { width: 375, height: 667 },
          phone: true,
        })
        await openSessionById(page, proxy.url, ses.id)

        await attachFilesViaInput(page, [
          { name: 'very-long-mobile-screenshot-name-1.png', mimeType: 'image/png', buffer: makePngBytes() },
          { name: 'very-long-mobile-config-file-name-2.json', mimeType: 'application/json', buffer: Buffer.from('{}') },
          { name: 'very-long-mobile-script-file-name-3.ts', mimeType: 'text/typescript', buffer: Buffer.from('export {}') },
        ])
        await waitForDraftUploadsReady(page, 3)
        await typeAndReadSlashMenu(page, '/')

        await assertNoHorizontalOverflow(page)
        await assertMinTouchTarget(page.locator('button.ph-round'), 44)
        await assertMinTouchTarget(page.locator('button.ph-send'), 44)
      })
    },
  },

  {
    id: 'T2-F4-4',
    tier: 2,
    feature: 'F4',
    title: 'Electron CSP blocks unsafe text/html / image/svg+xml inline execution while permitting blob: image previews',
    async run() {
      await withHarness('T2-F4-4', { proxy: false, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, nodeCtx }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const el = await launchElectronApp(root, cleanup, { seedHub: { url: harness.baseUrl, token: harness.token } })
        await el.page.evaluate((hash) => { window.location.hash = hash }, `#/chat/${ses.id}`)
        await el.page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })

        // Verify Electron CSP header on gateway allows img-src blob: and blocks script-src unsafe-inline
        const cspCheck = await el.page.evaluate(async () => {
          const r = await fetch(location.origin + '/')
          return r.headers.get('content-security-policy') || ''
        })
        const directives = Object.fromEntries(
          cspCheck
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((d) => {
              const [k, ...rest] = d.split(/\s+/)
              return [k.toLowerCase(), rest.join(' ')]
            }),
        )
        const effectiveScriptSrc = directives['script-src'] ?? directives['default-src'] ?? ''
        assert.ok(effectiveScriptSrc.includes("'self'"), `CSP script policy missing 'self': "${cspCheck}"`)
        assert.ok(!effectiveScriptSrc.includes("'unsafe-inline'"), `CSP script policy must not allow 'unsafe-inline': "${cspCheck}"`)
        assert.match(directives['img-src'] || '', /\bblob:/i, `Electron CSP missing blob: in img-src: "${cspCheck}"`)

        // Verify GET /api/v1/attachments/:id through Electron gateway preserves default-src 'none' & nosniff
        const uploaded = await harness.uploadAttachment({ name: 'csp-check.png', mediaType: 'image/png', kind: 'image', buffer: makePngBytes() })
        assert.equal(uploaded.status, 201, `Upload failed: ${JSON.stringify(uploaded.body)}`)
        const attHeaders = await el.page.evaluate(async ({ id, token }) => {
          const r = await fetch(`${location.origin}/api/v1/attachments/${id}`, {
            headers: { Authorization: `Bearer ${token}` },
          })
          return {
            status: r.status,
            csp: r.headers.get('content-security-policy') || '',
            nosniff: r.headers.get('x-content-type-options') || '',
          }
        }, { id: uploaded.body.attachment.id, token: harness.token })
        assert.equal(attHeaders.status, 200, `GET /api/v1/attachments/:id via Electron gateway returned ${attHeaders.status}`)
        assert.equal(attHeaders.csp, "default-src 'none'", `Unexpected attachment CSP: ${attHeaders.csp}`)
        assert.equal(attHeaders.nosniff, 'nosniff', `Unexpected X-Content-Type-Options: ${attHeaders.nosniff}`)

        // Verify blocked text/html & image/svg+xml are rejected
        for (const [name, mime, body] of [
          ['evil.html', 'text/html', '<script>alert(1)</script>'],
          ['evil.svg', 'image/svg+xml', '<svg onload="alert(1)"/>'],
        ]) {
          const r = await harness.uploadAttachment({ name, mediaType: mime, buffer: Buffer.from(body) })
          assert.equal(r.status, 400, `Expected 400 for blocked ${mime}, got ${r.status}`)
          assert.equal(r.body?.error?.code, 'E_VALIDATION')
        }

        // Verify valid PNG blob: renders with naturalWidth > 0 and 0 CSP errors
        await attachFilesViaInput(el.page, [{ name: 'safe.png', mimeType: 'image/png', buffer: makePngBytes() }])
        await waitForDraftUploadsReady(el.page, 1)
        await assertAllBlobImagesLoaded(el.page.locator('.cx-att-draft .cx-att-chip img[src^="blob:"]'))
        el.assertNoCspOrRendererErrors()
      })
    },
  },

  {
    id: 'T2-F4-5',
    tier: 2,
    feature: 'F4',
    title: 'Electron window reload preserves active session planMode and re-fetches blob: attachment thumbnails without CSP errors',
    async run() {
      await withHarness('T2-F4-5', { proxy: false, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, nodeCtx }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const el = await launchElectronApp(root, cleanup, { seedHub: { url: harness.baseUrl, token: harness.token } })
        await el.page.evaluate((hash) => { window.location.hash = hash }, `#/chat/${ses.id}`)
        await el.page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })

        await typeAndReadSlashMenu(el.page, '/plan')
        await el.page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(el.page), 'Electron Plan active')

        await attachFilesViaInput(el.page, [{ name: 'persist.png', mimeType: 'image/png', buffer: makePngBytes() }])
        await waitForDraftUploadsReady(el.page, 1)
        await el.page.locator('.chat-composer .chat-input').fill('Persist across Electron reload')
        await clickSend(el.page)
        await assertSingleUserBubble(el.page, 'Persist across Electron reload', { expectAttachmentName: 'persist.png' })

        await el.page.reload()
        await el.page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })
        await waitFor(() => isPlanIndicatorActive(el.page), 'Plan persisted after Electron reload')
        await assertAllBlobImagesLoaded(el.page.locator('.chat-msg-you .cx-att-link img[src^="blob:"]'))
        el.assertNoCspOrRendererErrors()
      })
    },
  },
]
