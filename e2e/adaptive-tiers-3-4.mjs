/**
 * Tier 3 (8 Cross-Feature Pairwise tests) & Tier 4 (6 Real-World Application Scenarios)
 * for the AnywhereAI Adaptive Slash Commands & Attachment Pipeline.
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  CleanupStack,
  WEB_DIST_DIR,
  assertAllBlobImagesLoaded,
  assertNoHorizontalOverflow,
  assertSingleUserBubble,
  attachFilesViaInput,
  clickPlusButton,
  clickSend,
  createIsolatedRoot,
  isPlanIndicatorActive,
  launchBrowser,
  launchElectronApp,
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

async function createSessionViaRest(harness, deviceId, agentId, cwd) {
  const res = await harness.http('POST', '/api/v1/sessions', { deviceId, agentId, cwd, writes: true })
  assert.equal(res.status, 201, `POST /api/v1/sessions (${agentId}) failed: ${JSON.stringify(res.body)}`)
  return res.body.session
}

async function fetchSessionEvents(harness, sessionId) {
  const res = await harness.http('GET', `/api/v1/sessions/${sessionId}/events?after=seq:0&limit=500`)
  assert.equal(res.status, 200)
  return res.body.events ?? []
}

// ===========================================================================
// TIER 3 — CROSS-FEATURE PAIRWISE COMBINATIONS (8 tests)
// ===========================================================================

export const TIER_3_TESTS = [
  {
    id: 'T3-PAIR-1',
    tier: 3,
    feature: 'F1,F2,F3,F4',
    title: 'Phone 390x844 x Claude x Live Session x /plan + PNG attachment + send',
    async run() {
      await withHarness('T3-PAIR-1', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
          viewport: { width: 390, height: 844 },
          phone: true,
        })
        await openSessionById(page, proxy.url, ses.id)

        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(page), 'Phone Plan active')

        await attachFilesViaInput(page, [{ name: 'pair1.png', mimeType: 'image/png', buffer: makePngBytes() }])
        await waitForDraftUploadsReady(page, 1)
        await assertNoHorizontalOverflow(page)

        await page.locator('.chat-composer .chat-input').fill('Phone Claude plan + png')
        await clickSend(page)
        await assertSingleUserBubble(page, 'Phone Claude plan + png', { expectAttachmentName: 'pair1.png' })
        await waitFor(
          () => nodeCtx.readClaudeWire().some((w) => w.type === 'user_turn' && w.payload?.permissionMode === 'plan' && w.payload?.imageCount === 1),
          'Claude received plan-mode turn with PNG',
        )
      })
    },
  },

  {
    id: 'T3-PAIR-2',
    tier: 3,
    feature: 'F1,F2,F3',
    title: 'Desktop 1280x800 x Codex x Busy Turn x attachment queue (.cx-queue-submit) + /review after turn',
    async run() {
      const root = createIsolatedRoot('aa-e2e-t3-pair-2-')
      const unblockFile = join(root, 'slow-unblock')
      const cleanup = new CleanupStack()
      try {
        const harness = await startHubHarness(root, cleanup)
        const proxy = await startWebProxy(harness.corePort, cleanup)
        const nodeCtx = await startRealMultiAgentNode(harness, root, cleanup, {
          claude: false,
          acp: false,
          codexEnv: { AA_SLOW_UNBLOCK_FILE: unblockFile },
        })
        const browser = await launchBrowser(cleanup)
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'codex', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, ses.id)

        // Start a slow turn deterministically gated on unblockFile
        await page.locator('.chat-composer .chat-input').fill('SLOW initial codex work')
        await clickSend(page)
        try {
          await page.locator('.cx-turn-header.is-running, button[aria-label="Stop"]').first().waitFor({ timeout: 5_000 })

          // Attach file while busy and queue via .cx-queue-submit
          await attachFilesViaInput(page, [{ name: 'queued.txt', mimeType: 'text/plain', buffer: Buffer.from('queued data') }])
          await waitForDraftUploadsReady(page, 1)
          await page.locator('.chat-composer .chat-input').fill('Queued follow-up')
          await page.locator('button.cx-queue-submit').click()
          await page.locator('.cx-queue').waitFor({ timeout: 5_000 })
        } finally {
          writeFileSync(unblockFile, '1')
        }

        // Wait for both turns to settle
        await waitFor(async () => {
          const evs = await fetchSessionEvents(harness, ses.id)
          return evs.filter((e) => e.kind === 'turn_ended').length >= 2
        }, 'Initial + queued Codex turns completed', 20_000)

        // Run /review slash command after turn settles
        await typeAndReadSlashMenu(page, '/review')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(
          () => nodeCtx.readCodexWire().some((w) => w.method === 'review/start'),
          'Codex received review/start after busy turn',
        )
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
    id: 'T3-PAIR-3',
    tier: 3,
    feature: 'F1,F2,F3,F4',
    title: 'Tablet 820x1180 x ACP x Draft Session x ACP custom command/mode + .ts (video/mp2t) attachment',
    async run() {
      await withHarness('T3-PAIR-3', { browser: true, nodeOpts: { claude: false, codex: false } }, async ({ cleanup, harness, proxy, nodeCtx, browser }) => {
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
          viewport: { width: 820, height: 1180 },
        })
        await openDraftInUi(page, proxy.url, 'opencode', nodeCtx.deviceId)

        const items = await typeAndReadSlashMenu(page, '/')
        assert.ok(items.some((i) => i.key === 'acp-audit'), `Tablet DraftSession missing ACP acp-audit: ${JSON.stringify(items)}`)
        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(page), 'Tablet ACP draft plan mode active')

        await attachFilesViaInput(page, [{ name: 'tablet.ts', mimeType: 'video/mp2t', buffer: Buffer.from('export const tablet = true\n') }])
        await waitForDraftUploadsReady(page, 1)
        await page.locator('.chat-composer .chat-input').fill('Tablet ACP draft with .ts')
        await clickSend(page)

        await waitFor(() => /#\/chat\/ses_/.test(page.url()), 'Tablet draft transitioned to ses_...')
        await assertSingleUserBubble(page, 'Tablet ACP draft with .ts', { expectAttachmentName: 'tablet.ts' })
        await waitFor(
          () => nodeCtx.readAcpWire().some((w) => w.method === 'prompt_blocks' && w.payload?.text.includes('tablet.ts')),
          'ACP received tablet.ts attachment',
        )
      })
    },
  },

  {
    id: 'T3-PAIR-4',
    tier: 3,
    feature: 'F2,F3,F4',
    title: 'Desktop Electron x DSH Chief x Live Session x /plan + image + >2000-char paste + reload (0 dupes, 0 CSP errors)',
    async run() {
      await withHarness('T3-PAIR-4', { proxy: false, nodeOpts: { claude: false, codex: false, acp: false, dshChief: true } }, async ({ root, cleanup, harness, nodeCtx }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'chief', join(root, 'workspace'))
        const el = await launchElectronApp(root, cleanup, { seedHub: { url: harness.baseUrl, token: harness.token } })
        await el.page.evaluate((hash) => { window.location.hash = hash }, `#/chat/${ses.id}`)
        await el.page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })

        await typeAndReadSlashMenu(el.page, '/plan')
        await el.page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(el.page), 'Electron DSH Plan active')

        await attachFilesViaInput(el.page, [{ name: 'chief.png', mimeType: 'image/png', buffer: makePngBytes() }])
        await el.page.locator('.chat-composer .chat-input').evaluate((elIn, txt) => {
          const dt = new DataTransfer()
          dt.setData('text/plain', txt)
          elIn.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
        }, 'P'.repeat(2300))
        await waitForDraftUploadsReady(el.page, 2)

        await el.page.locator('.chat-composer .chat-input').fill('Electron DSH combo')
        await clickSend(el.page)
        await assertSingleUserBubble(el.page, 'Electron DSH combo', { expectAttachmentName: 'chief.png', timeoutMs: 10_000 })

        await el.page.reload()
        await el.page.locator('.chat-msg-you .cx-user-bubble').first().waitFor({ timeout: 15_000 })
        assert.equal(await el.page.locator('.chat-msg-you .cx-user-bubble').count(), 1, 'Duplicate user bubble after Electron reload')
        await assertAllBlobImagesLoaded(el.page.locator('.chat-msg-you .cx-att-link img[src^="blob:"]'))
        el.assertNoCspOrRendererErrors()
      })
    },
  },

  {
    id: 'T3-PAIR-5',
    tier: 3,
    feature: 'F1,F3,F4',
    title: 'Desktop --dev Origin Proxy x Server-Bot x Live Gateway x POST /api/v1/attachments + SSE commands_updated',
    async run() {
      await withHarness('T3-PAIR-5', { proxy: false, nodeOpts: { claude: false, codex: false, acp: true, dshChief: true } }, async ({ root, cleanup, harness, nodeCtx }) => {
        const botRes = await harness.http('POST', '/api/v1/bots', { deviceId: nodeCtx.deviceId, name: 'Gateway Bot' })
        assert.equal(botRes.status, 201, `POST /api/v1/bots failed: ${JSON.stringify(botRes.body)}`)
        const botId = botRes.body.agent?.id ?? botRes.body.id
        assert.ok(botId && botId !== 'undefined', `Invalid botId from POST /api/v1/bots: ${JSON.stringify(botRes.body)}`)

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

        // Negative control: untrusted origin -> 403 (proving setup.cjs:178 origin guard runs, not 503)
        const evilCheck = await fetch(`${gwUrl}/api/v1/agents/${botId}/commands`, {
          headers: { Origin: 'http://evil.example', Authorization: `Bearer ${harness.token}` },
        })
        assert.equal(evilCheck.status, 403, `Expected 403 for evil Origin, got ${evilCheck.status}`)

        const cmdCheck = await fetch(`${gwUrl}/api/v1/agents/${botId}/commands`, {
          headers: { Origin: devOrigin, Authorization: `Bearer ${harness.token}` },
        })
        assert.equal(cmdCheck.status, 200, `Expected 200 on bot commands with Origin ${devOrigin}, got ${cmdCheck.status}`)
        const cmdJson = await cmdCheck.json()
        assert.ok(Array.isArray(cmdJson.commands), `Expected commands array, got ${JSON.stringify(cmdJson)}`)

        const attCheck = await fetch(`${gwUrl}/api/v1/attachments`, {
          method: 'POST',
          headers: {
            Origin: devOrigin,
            Authorization: `Bearer ${harness.token}`,
            'Content-Type': 'image/png',
            'x-attachment-name': 'bot.png',
            'x-attachment-kind': 'image',
          },
          body: makePngBytes(),
        })
        assert.equal(attCheck.status, 201, `Expected 201 on attachment upload with Origin ${devOrigin}, got ${attCheck.status}`)
        const attJson = await attCheck.json()
        assert.ok(attJson.attachment?.id, `Missing attachment.id in ${JSON.stringify(attJson)}`)

        // Verify SSE /api/v1/client/events through gwUrl delivers commands_updated (LIFO cleanup: register sse.close AFTER setupRt.shutdown)
        const { openSseStream } = await import('./mcp/harness/client.mjs')
        const sse = await openSseStream(`${gwUrl}/api/v1/client/events`, {
          headers: { Origin: devOrigin },
          token: harness.token,
        })
        cleanup.add('sse.close', () => sse.close())
        assert.equal(sse.status, 200, `SSE /api/v1/client/events through gwUrl failed: ${sse.status}`)

        const acpSes = await createSessionViaRest(harness, nodeCtx.deviceId, 'opencode', join(root, 'workspace'))
        const msgRes = await harness.http('POST', `/api/v1/sessions/${acpSes.id}/messages`, { text: 'DYNAMIC_COMMANDS_PUSH' })
        assert.ok(msgRes.status >= 200 && msgRes.status < 300, `POST message failed: ${msgRes.status}`)

        const cmdEvt = await sse.waitForEvent(
          (ev) =>
            ev.data?.type === 'event' &&
            ev.data?.event?.kind === 'commands_updated' &&
            (ev.data.event.commands ?? []).some((c) => c.name === 'acp-dynamic-cmd'),
          15_000,
        )
        assert.equal(cmdEvt.data.event.kind, 'commands_updated')
      })
    },
  },

  {
    id: 'T3-PAIR-6',
    tier: 3,
    feature: 'F2,F3,F4',
    title: 'Phone 390x844 x Codex x Offline -> Online x tap disabled + -> reconnect -> /compact + retry failed .cx-att-retry',
    async run() {
      let failUpload = true
      await withHarness(
        'T3-PAIR-6',
        {
          browser: true,
          nodeOpts: { claude: false, acp: false },
          proxyOpts: {
            onApiRequest: (_req, res, url) => {
              if (failUpload && url.pathname === '/api/v1/attachments') {
                failUpload = false
                res.writeHead(500, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ error: { code: 'E_INTERNAL', message: 'drop' } }))
                return true
              }
              return false
            },
          },
        },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'codex', join(root, 'workspace'))
          const { ctx, page } = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
            viewport: { width: 390, height: 844 },
            phone: true,
          })
          await openSessionById(page, proxy.url, ses.id)

          // First upload fails -> .is-error chip
          await attachFilesViaInput(page, [{ name: 'm-retry.png', mimeType: 'image/png', buffer: makePngBytes() }])
          await page.locator('.cx-att-draft .cx-att-chip.is-error').waitFor({ timeout: 8_000 })

          // Drop network -> wait for netOffline banner, tap disabled + -> new .toasts .toast feedback
          await ctx.setOffline(true)
          await page.evaluate(() => window.dispatchEvent(new Event('offline')))
          await waitFor(
            async () => (await page.locator('.chat-note[role="status"]').allTextContents()).some((n) => /offline/i.test(n)),
            'Phone offline status banner visible before disabled + tap',
          )
          await tapDisabledPlusAndAssertNewFeedback(page, page.locator('button.ph-round'), { isPhone: true })

          // Reconnect -> retry failed attachment -> send -> run /compact
          await ctx.setOffline(false)
          await page.evaluate(() => window.dispatchEvent(new Event('online')))
          await page.locator('.cx-att-draft .cx-att-chip .cx-att-retry').click()
          await waitForDraftUploadsReady(page, 1)

          await page.locator('.chat-composer .chat-input').fill('Recovered mobile Codex turn')
          await clickSend(page)
          await assertSingleUserBubble(page, 'Recovered mobile Codex turn', { expectAttachmentName: 'm-retry.png' })

          await waitFor(async () => {
            const evs = await fetchSessionEvents(harness, ses.id)
            return evs.some((e) => e.kind === 'turn_ended')
          }, 'Codex turn ended')

          await typeAndReadSlashMenu(page, '/compact')
          await page.locator('.chat-composer .chat-input').press('Enter')
          await waitFor(
            () => nodeCtx.readCodexWire().some((w) => w.method === 'thread/compact/start'),
            'Codex received thread/compact/start after reconnect',
          )
        },
      )
    },
  },

  {
    id: 'T3-PAIR-7',
    tier: 3,
    feature: 'F1,F2',
    title: 'Web Desktop x Claude + DSH x Multi-Session x /plan active in Claude, inactive in DSH (independent state)',
    async run() {
      await withHarness('T3-PAIR-7', { browser: true, nodeOpts: { codex: false, acp: false, dshChief: true } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const sClaude = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const sDsh = await createSessionViaRest(harness, nodeCtx.deviceId, 'chief', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)

        await openSessionById(page, proxy.url, sClaude.id)
        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(page), 'Claude session Plan ON')

        await openSessionById(page, proxy.url, sDsh.id)
        await sleep(200)
        assert.equal(await isPlanIndicatorActive(page), false, 'DSH session must remain Plan OFF when Claude is Plan ON')

        await openSessionById(page, proxy.url, sClaude.id)
        await waitFor(() => isPlanIndicatorActive(page), 'Claude session still Plan ON when switching back')
      })
    },
  },

  {
    id: 'T3-PAIR-8',
    tier: 3,
    feature: 'F2,F3,F4',
    title: 'Desktop Electron x ACP x Live Session x image/heic + blocked image/svg+xml mixed selection + current_mode_update SSE',
    async run() {
      await withHarness('T3-PAIR-8', { proxy: false, nodeOpts: { claude: false, codex: false } }, async ({ root, cleanup, harness, nodeCtx }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'opencode', join(root, 'workspace'))
        const el = await launchElectronApp(root, cleanup, { seedHub: { url: harness.baseUrl, token: harness.token } })
        await el.page.evaluate((hash) => { window.location.hash = hash }, `#/chat/${ses.id}`)
        await el.page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })

        await attachFilesViaInput(el.page, [
          { name: 'photo.heic', mimeType: 'image/heic', buffer: Buffer.from('ftypheic00000000') },
          { name: 'bad.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') },
        ])

        await el.page.locator('.cx-att-draft .cx-att-chip.is-error').waitFor({ timeout: 8_000 })
        await waitFor(async () => {
          const chips = el.page.locator('.cx-att-draft .cx-att-chip')
          if ((await chips.count()) !== 2) return false
          const errs = await el.page.locator('.cx-att-draft .cx-att-chip.is-error').count()
          const uploading = await el.page.locator('.cx-att-draft .cx-att-chip.is-uploading').count()
          return errs === 1 && uploading === 0
        }, 'HEIC succeeded while SVG errored')

        // Remove blocked SVG, keep HEIC, trigger ACP current_mode_update via DYNAMIC_COMMANDS_PUSH
        await el.page.locator('.cx-att-draft .cx-att-chip.is-error button[aria-label^="Remove "]').click()
        await waitForDraftUploadsReady(el.page, 1)

        await el.page.locator('.chat-composer .chat-input').fill('DYNAMIC_COMMANDS_PUSH with HEIC')
        await clickSend(el.page)
        await waitFor(() => isPlanIndicatorActive(el.page), 'Electron ACP updated Plan via current_mode_update SSE')
        el.assertNoCspOrRendererErrors()
      })
    },
  },
]

// ===========================================================================
// TIER 4 — REAL-WORLD APPLICATION SCENARIOS (6 workflows)
// ===========================================================================

export const TIER_4_TESTS = [
  {
    id: 'T4-E2E-1',
    tier: 4,
    feature: 'F1,F2,F3',
    title: 'Full Claude Code Engineering Workflow (Draft -> /plan -> attach spec.md + PNG -> send -> /compact -> exit /plan -> follow-up)',
    async run() {
      await withHarness('T4-E2E-1', { browser: true, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        mkdirSync(join(root, 'workspace', '.claude', 'commands'), { recursive: true })
        writeFileSync(join(root, 'workspace', '.claude', 'commands', 'eng-review.md'), '---\ndescription: Engineering review\n---\nReview\n')

        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await selectAgentInSidebar(page, 'QA Real Node', 'Claude Code')

        const keys = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
        assert.ok(keys.includes('plan') && keys.includes('compact'), `Draft Claude missing native commands: ${JSON.stringify(keys)}`)

        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(page), 'Entered Plan mode in draft')

        await attachFilesViaInput(page, [
          { name: 'spec.md', mimeType: 'text/markdown', buffer: Buffer.from('# Spec\nImplement feature X') },
          { name: 'wireframe.png', mimeType: 'image/png', buffer: makePngBytes() },
        ])
        await waitForDraftUploadsReady(page, 2)
        await page.locator('.chat-composer .chat-input').fill('Plan feature X from spec and wireframe')
        await clickSend(page)

        await waitFor(() => /#\/chat\/ses_/.test(page.url()), 'Transitioned to live ses_...')
        const sesId = page.url().split('#/chat/')[1]?.split('?')[0]
        await assertSingleUserBubble(page, 'Plan feature X', { expectAttachmentName: 'spec.md' })

        await waitFor(async () => {
          const evs = await fetchSessionEvents(harness, sesId)
          return evs.some((e) => e.kind === 'turn_ended')
        }, 'First Claude turn completed')

        await typeAndReadSlashMenu(page, '/compact')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(async () => {
          const evs = await fetchSessionEvents(harness, sesId)
          return evs.some((e) => e.kind === 'compaction_ended' || e.kind === 'command_result')
        }, 'Compaction completed')

        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(async () => !(await isPlanIndicatorActive(page)), 'Exited Plan mode')

        await page.locator('.chat-composer .chat-input').fill('Implement step 1 now')
        await clickSend(page)
        await waitFor(
          () => nodeCtx.readClaudeWire().filter((w) => w.type === 'user_turn').length >= 2,
          'Follow-up turn delivered after exiting plan mode',
        )
      })
    },
  },

  {
    id: 'T4-E2E-2',
    tier: 4,
    feature: 'F1,F2,F3,F4',
    title: 'Mobile Field Bug-Report Workflow (Phone 390x844 -> .ph-round photo + log -> /skill + .ph-opts-btn Plan -> send -> lightbox -> .phone-back)',
    async run() {
      await withHarness('T4-E2E-2', { browser: true, nodeOpts: { claude: false, acp: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        mkdirSync(join(root, 'codex', 'skills', 'bug-triage'), { recursive: true })
        writeFileSync(join(root, 'codex', 'skills', 'bug-triage', 'SKILL.md'), '---\ndescription: Triage mobile bug report\n---\nTriage\n')

        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
          viewport: { width: 390, height: 844 },
          phone: true,
        })
        await selectAgentInSidebar(page, 'QA Real Node', 'Codex')

        const fcPromise = page.waitForEvent('filechooser')
        await clickPlusButton(page, true)
        const fc = await fcPromise
        await fc.setFiles([
          { name: 'crash.png', mimeType: 'image/png', buffer: makePngBytes() },
          { name: 'device.log', mimeType: 'text/plain', buffer: Buffer.from('FATAL line 42') },
        ])
        await waitForDraftUploadsReady(page, 2)

        await typeAndReadSlashMenu(page, '/bug-triage')
        await page.locator('ul.cx-slash li[role="option"] button').first().dispatchEvent('mousedown')

        await page.locator('button.ph-opts-btn').tap()
        const sheet = page.locator('.sheet .ph-opts')
        await sheet.waitFor({ timeout: 5_000 })
        await sheet.locator('button.cx-toggle', { hasText: /Plan/i }).tap()
        await page.keyboard.press('Escape')

        const existing = await page.locator('.chat-composer .chat-input').inputValue()
        await page.locator('.chat-composer .chat-input').fill(`${existing} crash on launch`)
        await clickSend(page)

        await waitFor(() => /#\/chat\/ses_/.test(page.url()), 'Mobile draft created session')
        await assertSingleUserBubble(page, 'crash on launch', { expectAttachmentName: 'crash.png' })

        await page.locator('.chat-msg-you .cx-att-link').first().click()
        const lb = page.locator('img.cx-att-lightbox')
        await lb.waitFor({ timeout: 5_000 })
        await assertAllBlobImagesLoaded(lb)
        await page.keyboard.press('Escape')

        await page.locator('.phone-back').tap()
        await page.locator('.chat-list').waitFor({ timeout: 8_000 })
        await assertNoHorizontalOverflow(page)
        void nodeCtx
      })
    },
  },

  {
    id: 'T4-E2E-3',
    tier: 4,
    feature: 'F1,F2,F3',
    title: 'Built-in DSH Chief + Server-Bot Multi-Turn Document & Attachment Workflow (0 echo dupes + /plan + Bot attachment)',
    async run() {
      await withHarness('T4-E2E-3', { browser: true, nodeOpts: { claude: false, codex: false, acp: false, dshChief: true } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const chiefSes = await createSessionViaRest(harness, nodeCtx.deviceId, 'chief', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)
        await openSessionById(page, proxy.url, chiefSes.id)

        await attachFilesViaInput(page, [
          { name: 'arch.png', mimeType: 'image/png', buffer: makePngBytes() },
          { name: 'settings.json', mimeType: 'application/json', buffer: Buffer.from('{"port":8080}') },
        ])
        await waitForDraftUploadsReady(page, 2)
        await page.locator('.chat-composer .chat-input').fill('Chief multi-attachment turn')
        await clickSend(page)

        await assertSingleUserBubble(page, 'Chief multi-attachment turn', { expectAttachmentName: 'arch.png', timeoutMs: 10_000 })
        await waitFor(
          () => nodeCtx.dshChiefRt.llm.requests.some((r) => /settings\.json/.test(JSON.stringify(r.body.messages))),
          'DSH Chief received settings.json',
          20_000,
        )

        await typeAndReadSlashMenu(page, '/plan')
        await page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(page), 'DSH Chief Plan mode active')

        const botRes = await harness.http('POST', '/api/v1/bots', { deviceId: nodeCtx.deviceId, name: 'Release Bot' })
        assert.equal(botRes.status, 201)
        const botId = botRes.body.agent?.id ?? botRes.body.id
        const botSes = await createSessionViaRest(harness, nodeCtx.deviceId, botId, join(root, 'workspace'))

        await openSessionById(page, proxy.url, botSes.id)
        await attachFilesViaInput(page, [{ name: 'release.md', mimeType: 'text/markdown', buffer: Buffer.from('# v1.0') }])
        await waitForDraftUploadsReady(page, 1)
        await page.locator('.chat-composer .chat-input').fill('Bot release notes')
        await clickSend(page)
        await assertSingleUserBubble(page, 'Bot release notes', { expectAttachmentName: 'release.md', timeoutMs: 10_000 })
      })
    },
  },

  {
    id: 'T4-E2E-4',
    tier: 4,
    feature: 'F1,F2,F3,F4',
    title: 'Electron Desktop App Full Lifecycle (boot -> adaptive / + /plan -> + PNG blob: preview -> reload persistence)',
    async run() {
      await withHarness('T4-E2E-4', { proxy: false, nodeOpts: { codex: false, acp: false } }, async ({ root, cleanup, harness, nodeCtx }) => {
        const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
        const el = await launchElectronApp(root, cleanup, { seedHub: { url: harness.baseUrl, token: harness.token } })
        await el.page.evaluate((hash) => { window.location.hash = hash }, `#/chat/${ses.id}`)
        await el.page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })

        const keys = (await typeAndReadSlashMenu(el.page, '/')).map((i) => i.key)
        assert.ok(keys.includes('plan'))
        await typeAndReadSlashMenu(el.page, '/plan')
        await el.page.locator('.chat-composer .chat-input').press('Enter')
        await waitFor(() => isPlanIndicatorActive(el.page), 'Electron lifecycle Plan active')

        await attachFilesViaInput(el.page, [{ name: 'lifecycle.png', mimeType: 'image/png', buffer: makePngBytes() }])
        await waitForDraftUploadsReady(el.page, 1)
        await assertAllBlobImagesLoaded(el.page.locator('.cx-att-draft .cx-att-chip img[src^="blob:"]'))

        await el.page.locator('.chat-composer .chat-input').fill('Electron full lifecycle')
        await clickSend(el.page)
        await assertSingleUserBubble(el.page, 'Electron full lifecycle', { expectAttachmentName: 'lifecycle.png' })
        await assertAllBlobImagesLoaded(el.page.locator('.chat-msg-you .cx-att-link img[src^="blob:"]'))

        await el.page.reload()
        await el.page.locator('.chat-composer .chat-input').waitFor({ timeout: 15_000 })
        await waitFor(() => isPlanIndicatorActive(el.page), 'Electron reload preserved plan mode')
        await assertAllBlobImagesLoaded(el.page.locator('.chat-msg-you .cx-att-link img[src^="blob:"]'))
        el.assertNoCspOrRendererErrors()
      })
    },
  },

  {
    id: 'T4-E2E-5',
    tier: 4,
    feature: 'F3,F4',
    title: 'Offline -> Reconnect -> Retry Recovery Workflow (Desktop & Mobile)',
    async run() {
      let dropUploads = true
      await withHarness(
        'T4-E2E-5',
        {
          browser: true,
          nodeOpts: { codex: false, acp: false },
          proxyOpts: {
            onApiRequest: (_req, res, url) => {
              if (dropUploads && url.pathname === '/api/v1/attachments') {
                res.writeHead(503, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ error: { code: 'E_UNAVAILABLE', message: 'temporarily down' } }))
                return true
              }
              return false
            },
          },
        },
        async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
          const runOfflineRecoveryPass = async ({ viewport, phone, label }) => {
            dropUploads = true
            const ses = await createSessionViaRest(harness, nodeCtx.deviceId, 'claude', join(root, 'workspace'))
            const { ctx, page } = await openSeededPage(browser, proxy.url, harness.token, cleanup, { viewport, phone })
            await openSessionById(page, proxy.url, ses.id)

            const pngName = `recover-${label}.png`
            const htmlName = `blocked-${label}.html`
            await attachFilesViaInput(page, [
              { name: pngName, mimeType: 'image/png', buffer: makePngBytes(label) },
              { name: htmlName, mimeType: 'text/html', buffer: Buffer.from('<html/>') },
            ])
            await waitFor(async () => (await page.locator('.cx-att-draft .cx-att-chip.is-error').count()) === 2, `${label}: both error chips rendered`)

            await ctx.setOffline(true)
            await page.evaluate(() => window.dispatchEvent(new Event('offline')))
            await waitFor(
              async () => (await page.locator('.chat-note[role="status"]').allTextContents()).some((n) => /offline/i.test(n)),
              `${label}: offline banner visible`,
            )
            const plusBtn = phone ? page.locator('button.ph-round') : page.locator('.chat-box-row button[aria-label*="Add attachment"]')
            await tapDisabledPlusAndAssertNewFeedback(page, plusBtn, { isPhone: phone })

            // Restore network & backend upload availability
            dropUploads = false
            await ctx.setOffline(false)
            await page.evaluate(() => window.dispatchEvent(new Event('online')))
            await waitFor(async () => (await page.locator('.chat-note[role="status"]').count()) === 0, `${label}: offline banner cleared`)

            // Remove permanently blocked HTML chip, retry PNG
            await page.locator('.cx-att-draft .cx-att-chip', { hasText: htmlName }).locator('button[aria-label^="Remove "]').click()
            await page.locator('.cx-att-draft .cx-att-chip .cx-att-retry').click()
            await waitForDraftUploadsReady(page, 1)

            const msg = `Recovered cleanly (${label})`
            await page.locator('.chat-composer .chat-input').fill(msg)
            await clickSend(page)
            await assertSingleUserBubble(page, msg, { expectAttachmentName: pngName })
          }

          await runOfflineRecoveryPass({ viewport: { width: 1280, height: 800 }, phone: false, label: 'desktop' })
          await runOfflineRecoveryPass({ viewport: { width: 390, height: 844 }, phone: true, label: 'mobile' })
        },
      )
    },
  },

  {
    id: 'T4-E2E-6',
    tier: 4,
    feature: 'F1,F2,F4',
    title: 'ACP Dialect Multi-Session Switching & Dynamic Command Discovery (available_commands_update + Codex isolation)',
    async run() {
      await withHarness('T4-E2E-6', { browser: true, nodeOpts: { claude: false } }, async ({ root, cleanup, harness, proxy, nodeCtx, browser }) => {
        const sAcp = await createSessionViaRest(harness, nodeCtx.deviceId, 'opencode', join(root, 'workspace'))
        const sCodex = await createSessionViaRest(harness, nodeCtx.deviceId, 'codex', join(root, 'workspace'))
        const { page } = await openSeededPage(browser, proxy.url, harness.token, cleanup)

        await openSessionById(page, proxy.url, sAcp.id)
        await page.locator('.chat-composer .chat-input').fill('DYNAMIC_COMMANDS_PUSH')
        await clickSend(page)
        await waitFor(() => isPlanIndicatorActive(page), 'ACP current_mode_update activated Plan')

        const acpKeys = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
        assert.ok(acpKeys.includes('acp-dynamic-cmd'), `ACP missing dynamic command: ${JSON.stringify(acpKeys)}`)

        // Switch to Codex session and back
        await openSessionById(page, proxy.url, sCodex.id)
        const codexKeys = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
        assert.ok(!codexKeys.includes('acp-dynamic-cmd'), `Codex leaked ACP command: ${JSON.stringify(codexKeys)}`)
        assert.equal(await isPlanIndicatorActive(page), false, 'Codex must not inherit ACP Plan mode')

        await openSessionById(page, proxy.url, sAcp.id)
        await waitFor(() => isPlanIndicatorActive(page), 'ACP Plan mode preserved after switching back')
        const acpKeysAfter = (await typeAndReadSlashMenu(page, '/')).map((i) => i.key)
        assert.ok(acpKeysAfter.includes('acp-dynamic-cmd'), 'ACP dynamic command preserved after switching back')
      })
    },
  },
]
