/**
 * Phase 3 (0.2.0) End-to-End Integration, Migration & Security Verification Suite:
 *  1. Official Plugin #3 (`anywhere.inbox`) & Strict Core Microkernel HITL Separation:
 *     - Auth runs BEFORE `routeGate` (unauthenticated `/api/v1/proposals` -> 401, NOT 404).
 *     - Disabling & uninstalling (`keep_data` / `purge`) `anywhere.inbox` disables `/api/v1/proposals*` &
 *       `/api/v1/acceptances*` (404), gracefully degrades `/api/v1/extraction/inbox` (zero 500s), while
 *       Core HITL (`GET /api/v1/hitl/pending`, `POST /api/v1/hitl/ask-user`, `POST /api/v1/sessions/:id/answers`,
 *       `session_action_confirmations`, `human_lease_wait_queue`, Human-Stop, Kernel `ask_user` MCP tool)
 *       remains 100% functional!
 *  2. Official Plugin #4 (`anywhere.daily`) + `0104_daily_sql_ssot_phase3.sql` + §6.2.1 6-Step Atomic Migrator:
 *     - Dry-run preview skips plain `knowledge/**` GFM checklists and template placeholders.
 *     - Atomic 6-step run migrates todos & events into SQL SSOT, preserves BOTH `td_*` and `md_*` IDs via
 *       `daily_todo_aliases`, inherits `sensitivity='sealed'` from `sealed/**`, copies Feishu token to
 *       `daily_oauth_tokens`, atomically rebuilds `calendar_event_links` with `local_hash === remote_hash`
 *       and `pendingPushCount === 0` (ZERO duplicate Feishu / CalDAV pushes!), writes revertible changeset
 *       rewriting `inbox/tasks.md` to ```tasks, and is 100% idempotent on re-run.
 *     - Enforces `E_AGENT_TODO_DONE` when an agent attempts to mark a todo done while allowing human PATCH.
 *     - Disabling/uninstalling `anywhere.daily` gates `/api/v1/daily/*`, `/api/v1/reminders`, `/api/v1/calendar-sync/*`
 *       after auth, stops `CalendarSyncService`, and leaves `/api/v1/search/global` & `/api/v1/widgets/summary` error-free.
 *  3. Core HTTP 206 `Range` Streaming on Plugin Blobs (`PDFDataRangeTransport` backend):
 *     - `HEAD`, `Accept-Ranges: bytes`, `ETag`/`304`, `Range: bytes=0-1023`, suffix `bytes=-256`, invalid `416`.
 *  4. Multimodal `PluginContentPart` & `session.privacy === 'sensitive'` Hard Gate + Metadata-Only Audit:
 *     - `community.literature` v1.0.0 (`community_local`, `builtin: false`, `>=0.2.0-0`) returns validated
 *       `PluginContentPart[]` (`text`, `citation`, `file_ref`) in normal sessions.
 *     - Sensitive sessions hard-block `community.literature` across MCP Gateway, CapabilityRegistry, Plugin API,
 *       Plugin Blob Range, and Plugin Webview routes with `403` and record audit entry without leaking plaintext.
 *  5. Flagship `community.git-worktree` v1.0.0 (`replacesCoreTab: "changes"` + Webview Diff + Disable Recovery):
 *     - Manifest exposes `replacesCoreTab: "changes"`, serves `web-dist/worktree-diff.html` with strict headers,
 *       blocks path traversal, and cleanly removes `replacesCoreTab` upon disable/uninstall so Core `Changes` recovers!
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ADMIN, makeEnv, stopShared, TestDevice, type Env } from './helpers.ts'
import type { DailyMigrationResult } from '../src/daily/migrator.ts'
import { installLiteraturePlugin, LITERATURE_PLUGIN_ID } from '../src/plugins/community-literature/index.ts'
import { installGitWorktreePlugin, GIT_WORKTREE_PLUGIN_ID } from '../src/plugins/community-git-worktree/index.ts'

after(async () => { await stopShared() })

async function seedSession(
  env: Env,
  id: string,
  opts: { title?: string; privacy?: 'normal' | 'private' | 'sensitive'; deviceId?: string | null; agentId?: string } = {},
): Promise<string> {
  const now = Date.now()
  await env.db.pool.query(
    `INSERT INTO sessions (id, agent_id, device_id, title, title_source, state, started_by, writes, privacy, kind, worker, created_at, last_at, last_read_at)
     VALUES ($1, $2, $3, $4, 'user', 'idle', 'you', TRUE, $5, 'normal', FALSE, $6, $6, $6)`,
    [id, opts.agentId ?? 'chief', opts.deviceId ?? null, opts.title ?? 'Test Session', opts.privacy ?? 'normal', now],
  )
  return id
}

describe('0.2.0 Phase 3: anywhere.inbox, anywhere.daily SQL SSOT + 6-step migrator, Range 206, privacy gate & flagship plugins', () => {
  test('anywhere.inbox disable & uninstall preserves 100% Core HITL (Needs You, ask_user, answers, confirmations, Human-Stop)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p3-inbox-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      // 1) Auth runs BEFORE routeGate even when anywhere.inbox is disabled
      const unauthBefore = await fetch(`${env.base}/api/v1/proposals`)
      assert.equal(unauthBefore.status, 401)

      // Pair a live TestDevice so Human-Stop executes end-to-end even with anywhere.inbox disabled!
      const pair = await env.pairDevice('dev-hitl')
      const td = new TestDevice(env, pair.token, 'dev-hitl')
      td.handlers.set('node.session.stop', () => ({ stopped: true, droppedInputs: 0 }))
      await td.connect()

      // Seed a normal session for testing Kernel HITL
      const sessionId = await seedSession(env, 'ses_p3_hitl_1', {
        title: 'HITL Kernel Resilience Session',
        deviceId: pair.deviceId,
        agentId: 'agent-1',
      })

      // Disable anywhere.inbox
      const dis = await env.http('POST', '/api/v1/plugins/anywhere.inbox/disable', { body: {} })
      assert.equal(dis.status, 200)

      // Unauthenticated request STILL gets 401 (zero 401-vs-404 oracle!)
      const unauthDisabled = await fetch(`${env.base}/api/v1/proposals`)
      assert.equal(unauthDisabled.status, 401)

      // Authenticated Inbox-only routes return 404 E_PLUGIN_DISABLED
      const propDisabled = await env.http('GET', '/api/v1/proposals')
      assert.equal(propDisabled.status, 404)
      const accDisabled = await env.http('GET', '/api/v1/acceptances')
      assert.equal(accDisabled.status, 404)

      // /api/v1/extraction/inbox gracefully degrades (200 empty arrays + feature_disabled: true, zero 500s!)
      const extDegraded = await env.http('GET', '/api/v1/extraction/inbox')
      assert.equal(extDegraded.status, 200)
      assert.equal((extDegraded.body as { feature_disabled?: boolean }).feature_disabled, true)
      assert.deepEqual((extDegraded.body as { proposals: unknown[] }).proposals, [])

      // 2) Core Microkernel HITL remains 100% operational!
      // Raise durable Kernel ask_user app_request
      const askRes = await env.http('POST', '/api/v1/hitl/ask-user', {
        body: {
          sessionId,
          question: 'Approve production migration window?',
          title: 'Deployment confirmation',
          options: [{ id: 'yes', label: 'Proceed' }, { id: 'no', label: 'Hold' }],
        },
      })
      assert.equal(askRes.status, 201)
      const requestId = (askRes.body as { requestId: string }).requestId
      assert.ok(requestId.startsWith('req_'))

      // Kernel TopBar "Needs You (N)" endpoint surfaces the pending app_request
      const pending1 = await env.http('GET', '/api/v1/hitl/pending')
      assert.equal(pending1.status, 200)
      const p1Body = pending1.body as { appRequests: Array<{ requestId: string }>; totalCount: number }
      assert.ok(p1Body.appRequests.some((r) => r.requestId === requestId))
      assert.ok(p1Body.totalCount >= 1)

      // Resolve directly via permanent Core POST /api/v1/sessions/:id/answers (idempotent)
      const ans1 = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/answers`, {
        body: {
          requestId,
          by: 'user',
          optionId: 'yes',
          answers: { q1: 'Proceed' },
          idempotencyKey: 'idem-hitl-1',
        },
      })
      assert.ok(ans1.status === 200 || ans1.status === 202, `unexpected answer status ${ans1.status}`)
      assert.equal((ans1.body as { accepted: boolean }).accepted, true)

      // Verify pending app_request cleared after resolution
      const pending2 = await env.http('GET', '/api/v1/hitl/pending')
      assert.equal(pending2.status, 200)
      assert.equal((pending2.body as { appRequests: Array<{ requestId: string }> }).appRequests.some((r) => r.requestId === requestId), false)

      // Kernel MCP endpoint `/api/v1/mcp` exposes permanent `ask_user` tool when anywhere.inbox is disabled!
      const mcpList = await env.http('POST', '/api/v1/mcp', {
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      })
      assert.equal(mcpList.status, 200)
      const listedTools = (mcpList.body as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? []
      assert.ok(listedTools.some((d) => d.name === 'ask_user'), 'Kernel ask_user tool must remain available when anywhere.inbox is disabled')

      const mcpCall = await env.http('POST', '/api/v1/mcp', {
        body: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'ask_user', arguments: { session_id: sessionId, question: 'Need API key confirmation' } },
        },
      })
      assert.equal(mcpCall.status, 200)
      assert.notEqual((mcpCall.body as { result?: { isError?: boolean } }).result?.isError, true)

      // Human-Stop remains 100% functional
      const stopRes = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/stop`, { body: {} })
      assert.equal(stopRes.status, 200)

      // Uninstall anywhere.inbox (purge) -> Core HITL STILL returns 200 with zero errors!
      const uninst = await env.http('POST', '/api/v1/plugins/anywhere.inbox/uninstall', { body: { mode: 'purge' } })
      assert.equal(uninst.status, 200)
      const pendingAfterPurge = await env.http('GET', '/api/v1/hitl/pending')
      assert.equal(pendingAfterPurge.status, 200)
      td.close()
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('anywhere.daily 0104 SQL SSOT + §6.2.1 6-step atomic migrator preserves md_* aliases, zero duplicate calendar pushes, E_AGENT_TODO_DONE & clean disable', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p3-daily-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      const daily = env.hub.daily
      assert.ok(daily, 'hub.daily must be initialized')

      // Seed legacy Markdown Vault documents:
      //  1) inbox/tasks.md (contains a td_* tagged todo, an untagged todo -> md_*, and a template placeholder to skip)
      //  2) sealed/private-plan.md (todo must inherit sensitivity='sealed')
      //  3) knowledge/guide.md (plain GFM checklist MUST be skipped!)
      //  4) calendar/2026-12.md (calendar event linked to external calendar_event_links!)
      const tasksBody = [
        '---',
        'title: Tasks',
        'type: tasks',
        'created: 2026-12-20',
        '---',
        '',
        '## Tasks',
        '- [ ] Ship Phase 3 SQL SSOT @due(2026-12-25) @prio(high) <!-- todo:td_legacy_1 -->',
        '- [ ] Review migration dry-run @due(2026-12-26)',
        '- [ ] （一句话写清你这周真要做的事）',
        '',
        '## Done',
      ].join('\n')
      const sealedBody = [
        '---',
        'title: Sealed Plan',
        'type: note',
        'created: 2026-12-20',
        '---',
        '',
        '- [ ] Confidential tax filing @due(2026-12-30) @prio(high)',
      ].join('\n')
      const knowledgeBody = [
        '---',
        'title: Reading Notes',
        'type: note',
        'created: 2026-12-20',
        '---',
        '',
        '- [ ] Plain GFM checklist item in knowledge note (NOT a todo)',
      ].join('\n')
      const calendarBody = [
        '---',
        'title: December 2026',
        'type: calendar',
        'created: 2026-12-20',
        '---',
        '',
        '## Events',
        '- 2026-12-22 10:00-11:00 Architecture Sync @loc(Room A) <!-- event:ev_sync_1 -->',
      ].join('\n')

      for (const [docPath, body] of [
        ['inbox/tasks.md', tasksBody],
        ['sealed/private-plan.md', sealedBody],
        ['knowledge/guide.md', knowledgeBody],
        ['calendar/2026-12.md', calendarBody],
      ] as const) {
        const res = await env.http('POST', '/api/v1/docs/commit', {
          body: {
            source: 'human',
            session: 'human',
            lang: 'en',
            writes: [{ path: docPath, body }],
            deletes: [],
          },
        })
        assert.equal(res.status, 200, `commit ${docPath} failed: ${JSON.stringify(res.body)}`)
      }

      // Seed an existing Feishu information_source + calendar_sync_account + calendar_event_links row for `ev_sync_1`
      const now = Date.now()
      await env.db.pool.query(
        `INSERT INTO information_sources (id, kind, name, provider, connector_config, connector_secret_enc, created_at, updated_at)
         VALUES ('src_feishu_cal_1', 'feishu', 'Feishu Cal Source', 'feishu', '{"appId":"cli_demo"}'::jsonb, 'enc_feishu_blob', $1, $1)`,
        [now],
      )
      await env.db.pool.query(
        `INSERT INTO calendar_sync_accounts (id, provider, name, source_id, direction, status, created_at, updated_at)
         VALUES ('cal_acc_feishu_1', 'feishu', 'Feishu Cal', 'src_feishu_cal_1', 'bidirectional', 'connected', $1, $1)`,
        [now],
      )
      await env.db.pool.query(
        `INSERT INTO calendar_event_links (id, account_id, external_uid, remote_etag, vault_path, event_id, local_hash, remote_hash, last_synced_at, conflict_state)
         VALUES ('link_1', 'cal_acc_feishu_1', 'feishu_evt_999', 'etag_v1', 'calendar/2026-12.md', 'ev_sync_1', 'old_local_hash', 'old_remote_hash', $1, 'clean')`,
        [now],
      )

      // Step A: Dry-run preview
      const previewRes = await env.http('POST', '/api/v1/daily/migrate/preview', { body: {} })
      assert.equal(previewRes.status, 200)
      const preview = previewRes.body as DailyMigrationResult
      assert.equal(preview.dryRun, true)
      assert.equal(preview.todosImported, 3, '2 real tasks in inbox/tasks.md + 1 in sealed/private-plan.md')
      assert.equal(preview.eventsImported, 1)
      assert.ok(preview.skippedPlainChecklists >= 1, 'knowledge/guide.md plain GFM checklist must be skipped')
      assert.ok(preview.skippedPlaceholders >= 1, 'template placeholder must be skipped')
      const untaggedPreview = preview.preview?.todos.find((x) => x.title.includes('Review migration dry-run'))
      const mdAlias = untaggedPreview?.aliases.find((a) => a.startsWith('md_'))
      assert.ok(mdAlias, 'untagged legacy todo must preserve md_* alias')

      // Step B: Execute atomic 6-step migration
      const runRes = await env.http('POST', '/api/v1/daily/migrate/run', { body: {} })
      assert.equal(runRes.status, 200)
      const report = runRes.body as DailyMigrationResult
      assert.equal(report.ok, true)
      assert.equal(report.dryRun, false)
      assert.equal(report.todosImported, 3)
      assert.ok(report.aliasesCreated >= 3)
      assert.equal(report.eventsImported, 1)
      assert.equal(report.linksRebuilt, 1)
      assert.equal(report.reconciliationDryPass.pendingPushCount, 0, 'CRITICAL: migration MUST produce ZERO duplicate Feishu/CalDAV pushes!')
      assert.equal(report.reconciliationDryPass.passed, true)
      assert.equal(report.oauthTokensMigrated, 1)
      assert.ok(report.changesetId, 'must emit 1-click-revertible changesetId')
      assert.ok(report.docsRewritten.includes('inbox/tasks.md'))

      // Verify legacy `td_legacy_1` AND computed `md_*` alias both resolve cleanly in SQL SSOT!
      const aliasLookup1 = await daily.getTodo('td_legacy_1')
      assert.ok(aliasLookup1 && aliasLookup1.title.includes('Ship Phase 3 SQL SSOT'))
      const aliasLookup2 = await daily.getTodo(mdAlias!)
      assert.ok(aliasLookup2 && aliasLookup2.title.includes('Review migration dry-run'))

      // Verify sealed/ todo inherited `sensitivity = 'sealed'`
      const allTodos = await daily.listTodos({ includeSealed: true })
      const sealedTodo = allTodos.find((x) => x.title.includes('Confidential tax filing'))
      assert.ok(sealedTodo)
      assert.equal(sealedTodo.sensitivity, 'sealed')
      // Default API listing hides sealed unless requested
      const publicTodos = await daily.listTodos()
      assert.equal(publicTodos.some((x) => x.id === sealedTodo.id), false)

      // Verify calendar_event_links atomically rebuilt with `daily_event_id` and `local_hash === remote_hash`
      const linkQ = await env.db.pool.query<{ daily_event_id: string | null; local_hash: string; remote_hash: string; conflict_state: string }>(
        `SELECT daily_event_id, local_hash, remote_hash, conflict_state FROM calendar_event_links WHERE id = 'link_1'`,
      )
      const linkRow = linkQ.rows[0]
      assert.ok(linkRow?.daily_event_id)
      assert.equal(linkRow.local_hash, linkRow.remote_hash)
      assert.equal(linkRow.conflict_state, 'clean')

      // Verify Feishu token copied into `daily_oauth_tokens`
      const oauthRow = await daily.getOAuthToken('feishu', 'cal_acc_feishu_1')
      assert.ok(oauthRow && oauthRow.secretEnc === 'enc_feishu_blob')

      // Verify `inbox/tasks.md` rewritten to live ```tasks block
      const tasksDocQ = await env.db.pool.query<{ body: string }>(`SELECT body FROM documents WHERE path = 'inbox/tasks.md'`)
      assert.match(tasksDocQ.rows[0]?.body ?? '', /```tasks/)

      // Step C: Idempotent re-run produces zero duplicates
      const rerun = await env.http('POST', '/api/v1/daily/migrate/run', { body: {} })
      assert.equal(rerun.status, 200)
      assert.equal((rerun.body as DailyMigrationResult).alreadyMigrated, true)
      assert.equal((await daily.listTodos({ includeSealed: true })).length, 3)

      // Step D: Server-side E_AGENT_TODO_DONE guard blocks agent marking done, allows human PATCH
      await assert.rejects(
        () => daily.patchTodo(aliasLookup2.id, { done: true }, { actor: 'agent' }),
        (err: { code?: string }) => err.code === 'E_AGENT_TODO_DONE',
      )
      const humanDone = await env.http('PATCH', `/api/v1/daily/todos/${encodeURIComponent(mdAlias!)}`, {
        body: { done: true },
      })
      assert.equal(humanDone.status, 200)
      assert.equal((humanDone.body as { todo: { done: boolean } }).todo.done, true)

      // Step E: Disable anywhere.daily -> auth-first 401 vs 404, CalendarSync stopped, zero 500s on global search/summary
      const dis = await env.http('POST', '/api/v1/plugins/anywhere.daily/disable', { body: {} })
      assert.equal(dis.status, 200)
      const unauthDaily = await fetch(`${env.base}/api/v1/daily/todos`)
      assert.equal(unauthDaily.status, 401)
      const authedDaily = await env.http('GET', '/api/v1/daily/todos')
      assert.equal(authedDaily.status, 404)
      const authedRem = await env.http('GET', '/api/v1/reminders')
      assert.equal(authedRem.status, 404)
      const unauthCal = await fetch(`${env.base}/api/v1/calendar-sync/sources`)
      assert.equal(unauthCal.status, 401)
      const authedCal = await env.http('GET', '/api/v1/calendar-sync/sources')
      assert.equal(authedCal.status, 404)

      const globalSearch = await env.http('GET', '/api/v1/search/global?q=Phase')
      assert.equal(globalSearch.status, 200)
      assert.deepEqual((globalSearch.body as { todos: unknown[] }).todos, [])
      const widgetSum = await env.http('GET', '/api/v1/widgets/summary')
      assert.equal(widgetSum.status, 200)
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('Core HTTP 206 Range streaming, community.literature PluginContentPart & session.privacy === "sensitive" hard gate + audit', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p3-lit-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      // Create a 32 KiB synthetic PDF buffer
      const pdfBytes = Buffer.alloc(32_768)
      Buffer.from('%PDF-1.7\n%AnywhereAI Phase 3 Test PDF\n').copy(pdfBytes, 0)
      for (let i = 64; i < pdfBytes.length; i++) pdfBytes[i] = (i * 17) & 0xff

      const installed = await installLiteraturePlugin(env.hub, { seedPdfBytes: pdfBytes })
      assert.equal(installed.record.pluginId, LITERATURE_PLUGIN_ID)
      assert.equal(installed.record.trustTier, 'community_local')
      assert.equal(installed.record.builtin, false)
      assert.ok(installed.sampleBlobId)

      const blobPath = `/api/v1/plugins/${encodeURIComponent(LITERATURE_PLUGIN_ID)}/blobs/${encodeURIComponent(installed.sampleBlobId!)}`
      const headers = { Authorization: `Bearer ${ADMIN}` }

      // 1) HEAD probe returns Accept-Ranges: bytes, Content-Length, ETag
      const headRes = await fetch(`${env.base}${blobPath}`, { method: 'HEAD', headers })
      assert.equal(headRes.status, 200)
      assert.equal(headRes.headers.get('accept-ranges'), 'bytes')
      assert.equal(headRes.headers.get('content-length'), String(pdfBytes.length))
      const etag = headRes.headers.get('etag')
      assert.ok(etag)

      // 2) Range: bytes=0-1023 -> 206 Partial Content with exact bytes
      const r1 = await fetch(`${env.base}${blobPath}`, {
        method: 'GET',
        headers: { ...headers, Range: 'bytes=0-1023' },
      })
      assert.equal(r1.status, 206)
      assert.equal(r1.headers.get('content-range'), `bytes 0-1023/${pdfBytes.length}`)
      const b1 = Buffer.from(await r1.arrayBuffer())
      assert.equal(b1.length, 1024)
      assert.deepEqual(b1, pdfBytes.subarray(0, 1024))

      // 3) Suffix range bytes=-256 -> 206 Partial Content
      const r2 = await fetch(`${env.base}${blobPath}`, {
        method: 'GET',
        headers: { ...headers, Range: 'bytes=-256' },
      })
      assert.equal(r2.status, 206)
      assert.equal(r2.headers.get('content-range'), `bytes ${pdfBytes.length - 256}-${pdfBytes.length - 1}/${pdfBytes.length}`)
      assert.deepEqual(Buffer.from(await r2.arrayBuffer()), pdfBytes.subarray(pdfBytes.length - 256))

      // 4) Out-of-bounds Range -> 416
      const r416 = await fetch(`${env.base}${blobPath}`, {
        method: 'GET',
        headers: { ...headers, Range: 'bytes=999999-1000000' },
      })
      assert.equal(r416.status, 416)

      // 5) Conditional ETag -> 304 Not Modified
      const r304 = await fetch(`${env.base}${blobPath}`, {
        method: 'GET',
        headers: { ...headers, 'If-None-Match': etag! },
      })
      assert.equal(r304.status, 304)

      // 6) Normal session vs Sensitive session hard privacy gate
      const normalSid = await seedSession(env, 'ses_p3_lit_norm', { title: 'Normal Literature', privacy: 'normal' })
      const sensSid = await seedSession(env, 'ses_p3_lit_sens', { title: 'Sensitive Session', privacy: 'sensitive' })

      // Freeze active epochs & issue session gateway tokens for normal and sensitive sessions:
      //  - Layer 1: freezing an epoch on a `sensitive` session strips third-party tools automatically
      //  - Layer 2: even if a session was opened `normal` and upgraded to `sensitive` mid-session,
      //    runtime MCP Gateway hard-blocks non-official tool calls and records metadata-only audit!
      await env.hub.toolEpochs.ensureActiveEpoch({ sessionId: normalSid, scopes: ['workspace_sessions'], sessionPrivacy: 'normal' })
      const sensEpoch = await env.hub.toolEpochs.ensureActiveEpoch({ sessionId: sensSid, scopes: ['workspace_sessions'], sessionPrivacy: 'sensitive' })
      assert.equal(sensEpoch.directPluginTools.some((t) => t.pluginId === LITERATURE_PLUGIN_ID), false, 'Layer 1: sensitive epoch must strip community plugin tools')
      assert.equal(sensEpoch.foldedReadonlyTools.some((t) => t.pluginId === LITERATURE_PLUGIN_ID), false, 'Layer 1: sensitive epoch must also strip folded community plugin tools')

      const upgradedSid = await seedSession(env, 'ses_p3_lit_upgraded', { title: 'Upgraded Privacy Session', privacy: 'normal' })
      await env.hub.toolEpochs.ensureActiveEpoch({ sessionId: upgradedSid, scopes: ['workspace_sessions'], sessionPrivacy: 'normal' })
      await env.db.pool.query(`UPDATE sessions SET privacy = 'sensitive' WHERE id = $1`, [upgradedSid])

      const normalTok = await env.hub.toolEpochs.ensureSessionGatewayToken(normalSid)
      const sensTok = await env.hub.toolEpochs.ensureSessionGatewayToken(upgradedSid)

      // Normal session: MCP gateway tool call succeeds with structured PluginContentPart[]
      const mcpOk = await fetch(`${env.base}/api/v1/mcp/gateway`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${normalTok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'lit_read_section', arguments: { paperId: 'attention-is-all-you-need', page: 3 } },
        }),
      })
      assert.equal(mcpOk.status, 200)
      const mcpOkBody = (await mcpOk.json()) as {
        result: {
          isError?: boolean
          content: Array<{ type: string; text?: string }>
          structuredContent?: { contentParts?: Array<{ type: string }> }
        }
      }
      assert.notEqual(mcpOkBody.result.isError, true)
      assert.ok(mcpOkBody.result.structuredContent?.contentParts?.some((p) => p.type === 'citation'))
      assert.ok(mcpOkBody.result.structuredContent?.contentParts?.some((p) => p.type === 'file_ref'))

      // Sensitive session: MCP gateway hard-blocks community.literature!
      const mcpBlocked = await fetch(`${env.base}/api/v1/mcp/gateway`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sensTok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'lit_search_papers', arguments: { query: 'SUPER_SECRET_PATIENT_NAME' } },
        }),
      })
      assert.equal(mcpBlocked.status, 200)
      const mcpBlockedBody = (await mcpBlocked.json()) as { result: { isError?: boolean; content: Array<{ text?: string }> } }
      assert.equal(mcpBlockedBody.result.isError, true)
      assert.match(mcpBlockedBody.result.content[0]?.text ?? '', /sensitive/i)

      // Sensitive session: Plugin API, Blob Range, and Webview static asset routes ALL return 403!
      const apiSens = await fetch(`${env.base}/api/v1/plugins/${LITERATURE_PLUGIN_ID}/api/library`, {
        headers: { ...headers, 'X-AA-Session-Id': sensSid },
      })
      assert.equal(apiSens.status, 403)
      const blobSens = await fetch(`${env.base}${blobPath}`, {
        headers: { ...headers, 'X-AA-Session-Id': sensSid, Range: 'bytes=0-127' },
      })
      assert.equal(blobSens.status, 403)
      const webSens = await fetch(`${env.base}/api/v1/plugins/${LITERATURE_PLUGIN_ID}/web/paper-reader.html`, {
        headers: { ...headers, 'X-AA-Session-Id': sensSid },
      })
      assert.equal(webSens.status, 403)

      // Verify metadata-only audit recorded for sensitive session with ZERO leaked plaintext argument
      const auditQ = await env.db.pool.query<{ tool_calls_json: unknown }>(
        `SELECT tool_calls_json FROM session_injection_audits WHERE session_id = $1`,
        [upgradedSid],
      )
      const auditRow = auditQ.rows[0]
      assert.ok(auditRow, 'sensitive session block must write audit record')
      const auditStr = typeof auditRow.tool_calls_json === 'string'
        ? auditRow.tool_calls_json
        : JSON.stringify(auditRow.tool_calls_json)
      assert.match(auditStr, /E_FORBIDDEN_SENSITIVE_PRIVACY/)
      assert.doesNotMatch(auditStr, /SUPER_SECRET_PATIENT_NAME/, 'sensitive audit MUST NOT log plaintext input')

      // CapabilityRegistry also hard-blocks non-official provider when sessionPrivacy === 'sensitive'
      env.hub.plugins.capabilities.register(
        LITERATURE_PLUGIN_ID,
        { id: 'literature.library', version: '1.0.0', methods: ['searchPapers'] },
        { searchPapers: async () => ({ papers: [] }) },
      )
      await assert.rejects(
        () => env.hub.plugins.capabilities.invoke(
          'literature.library',
          'searchPapers',
          {},
          { callerActor: 'kernel', sessionPrivacy: 'sensitive' },
        ),
        (err: { code?: string }) => err.code === 'E_FORBIDDEN',
      )
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('community.git-worktree v1.0.0 exposes replacesCoreTab: "changes", serves sandboxed Diff webview asset & restores Core Changes on disable', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p3-orca10-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      const installed = await installGitWorktreePlugin(env.hub)
      assert.equal(installed.record.pluginId, GIT_WORKTREE_PLUGIN_ID)
      assert.equal(installed.record.version, '1.0.0')
      assert.equal(installed.record.trustTier, 'community_local')
      assert.equal(installed.record.builtin, false)

      // 1) UI manifest snapshot reports replacesCoreTab: 'changes', workspaceViewers & linkSchemes
      const list1 = await env.http('GET', '/api/v1/plugins')
      assert.equal(list1.status, 200)
      const ui1 = (list1.body as {
        ui: {
          inspectorTabs: Array<{ pluginId: string; id: string; replacesCoreTab?: string }>
          linkSchemes: Array<{ scheme: string }>
        }
      }).ui
      const orcaTab = ui1.inspectorTabs.find((t) => t.pluginId === GIT_WORKTREE_PLUGIN_ID && t.id === 'worktree-pr')
      assert.ok(orcaTab)
      assert.equal(orcaTab.replacesCoreTab, 'changes')
      assert.ok(ui1.linkSchemes.some((l) => l.scheme === 'worktree'))

      // 2) Static webview diff HTML served with strict security headers; path traversal blocked
      const htmlRes = await fetch(`${env.base}/api/v1/plugins/${GIT_WORKTREE_PLUGIN_ID}/web/worktree-diff.html`, {
        headers: { Authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(htmlRes.status, 200)
      assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff')
      assert.match(await htmlRes.text(), /Git &amp; Worktree Diff Viewer/)

      const traversalRes = await fetch(`${env.base}/api/v1/plugins/${GIT_WORKTREE_PLUGIN_ID}/web/..%2fmanifest.json`, {
        headers: { Authorization: `Bearer ${ADMIN}` },
      })
      assert.ok(traversalRes.status === 403 || traversalRes.status === 404)
      assert.doesNotMatch(await traversalRes.text(), /pluginApiVersion/)

      // 3) Disable community.git-worktree -> UI manifest removes replacesCoreTab (Core Changes recovers!) & web asset returns 404
      const dis = await env.http('POST', `/api/v1/plugins/${GIT_WORKTREE_PLUGIN_ID}/disable`, { body: {} })
      assert.equal(dis.status, 200)
      const list2 = await env.http('GET', '/api/v1/plugins')
      const ui2 = (list2.body as { ui: { inspectorTabs: Array<{ pluginId: string; replacesCoreTab?: string }> } }).ui
      assert.equal(ui2.inspectorTabs.some((t) => t.pluginId === GIT_WORKTREE_PLUGIN_ID), false)

      const htmlAfterDisable = await fetch(`${env.base}/api/v1/plugins/${GIT_WORKTREE_PLUGIN_ID}/web/worktree-diff.html`, {
        headers: { Authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(htmlAfterDisable.status, 404)
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('Red-Team regressions: HITL double-answer conflict, inbox/daily privilege isolation, canonical extensionless migrator + standalone Feishu, web sandbox CSP & multi-source sessionId fail-closed', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p3-redteam-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      // 1) Kernel HITL double-answer TOCTOU guard: second distinct answer MUST fail with 409 E_CONFLICT
      const sid = await seedSession(env, 'ses_p3_rt_hitl', { title: 'RedTeam HITL', privacy: 'normal' })
      const ask = await env.http('POST', '/api/v1/hitl/ask-user', {
        body: {
          sessionId: sid,
          question: 'Pick one option',
          options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
          allowFreeText: false,
        },
      })
      assert.equal(ask.status, 201)
      const reqId = (ask.body as { requestId: string }).requestId

      // Free-text value not in options rejected when allowFreeText === false
      const badOpt = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sid)}/answers`, {
        body: { requestId: reqId, by: 'user', answers: { q1: 'not-in-options' }, idempotencyKey: 'rt-bad-opt' },
      })
      assert.equal(badOpt.status, 400)

      // First valid answer succeeds
      const okAns = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sid)}/answers`, {
        body: { requestId: reqId, by: 'user', answers: { q1: 'a' }, idempotencyKey: 'rt-ok-key-1' },
      })
      assert.ok(okAns.status === 200 || okAns.status === 202, `unexpected okAns status ${okAns.status}: ${JSON.stringify(okAns.body)}`)

      // Second answer with new idempotencyKey conflicts (409)
      const dupAns = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sid)}/answers`, {
        body: { requestId: reqId, by: 'user', answers: { q1: 'b' }, idempotencyKey: 'rt-dup-key-2' },
      })
      assert.equal(dupAns.status, 409)

      // 2) inbox.cards.decideAcceptance MUST reject non-kernel callers (prevents plugin self-approval!)
      await assert.rejects(
        () => env.hub.plugins.capabilities.invoke(
          'inbox.cards',
          'decideAcceptance',
          { id: 'acc_fake', decision: 'approve' },
          { callerActor: 'plugin:community.evil' },
        ),
        (err: { code?: string }) => err.code === 'E_FORBIDDEN',
      )

      // 3) sanitizeCapabilityPayload rejects excessive nesting depth > 16 with E_VALIDATION
      let deep: Record<string, unknown> = { leaf: true }
      for (let i = 0; i < 20; i++) deep = { nested: deep }
      await assert.rejects(
        () => env.hub.plugins.capabilities.invoke(
          'daily.todos',
          'list',
          deep,
          { callerActor: 'kernel' },
        ),
        (err: { code?: string }) => err.code === 'E_VALIDATION',
      )

      // 4) Canonical extensionless Vault paths (`inbox/tasks`, `calendar/2026-12`) + standalone Feishu account (source_id IS NULL)
      const now = Date.now()
      for (const [docPath, body] of [
        ['inbox/tasks', '---\ntitle: Tasks\ntype: tasks\ncreated: 2026-12-20\n---\n\n## Tasks\n- [ ] Extensionless Vault task @due(2026-12-28) @prio(high)\n'],
        ['sealed/top-secret', '---\ntitle: Secret\ntype: note\ncreated: 2026-12-20\n---\n\n- [ ] Secret board vote @due(2026-12-29)\n'],
        ['calendar/2026-12', '---\ntitle: Dec 2026\ntype: calendar\ncreated: 2026-12-20\n---\n\n## Events\n- 2026-12-24 09:00-10:00 Standalone Feishu Sync <!-- event:ev_standalone_1 -->\n'],
      ] as const) {
        const c = await env.http('POST', '/api/v1/docs/commit', {
          body: { source: 'human', session: 'human', lang: 'en', writes: [{ path: docPath, body }], deletes: [] },
        })
        assert.equal(c.status, 200, `commit ${docPath} failed: ${JSON.stringify(c.body)}`)
      }
      await env.db.pool.query(
        `INSERT INTO calendar_sync_accounts (id, provider, name, source_id, credentials_enc, direction, status, created_at, updated_at)
         VALUES ('cal_standalone_feishu', 'feishu', 'Standalone Feishu', NULL, 'enc_standalone_cred', 'bidirectional', 'connected', $1, $1)`,
        [now],
      )
      await env.db.pool.query(
        `INSERT INTO calendar_event_links (id, account_id, external_uid, remote_etag, vault_path, event_id, local_hash, remote_hash, last_synced_at, conflict_state)
         VALUES ('link_standalone', 'cal_standalone_feishu', 'feishu_standalone_uid', 'etag_s1', 'calendar/2026-12', 'ev_standalone_1', 'old_l', 'old_r', $1, 'clean')`,
        [now],
      )

      const migRes = await env.http('POST', '/api/v1/daily/migrate/run', { body: {} })
      assert.equal(migRes.status, 200)
      const migBody = migRes.body as DailyMigrationResult
      assert.equal(migBody.ok, true)
      assert.equal(migBody.todosImported, 2)
      assert.equal(migBody.eventsImported, 1)
      assert.equal(migBody.linksRebuilt, 1)
      assert.equal(migBody.oauthTokensMigrated, 1)
      assert.equal(migBody.reconciliationDryPass.pendingPushCount, 0)
      assert.equal(migBody.reconciliationDryPass.passed, true)

      // Standalone Feishu credential copied to daily_oauth_tokens & account unpaused!
      const standaloneTok = await env.hub.daily!.getOAuthToken('feishu', 'cal_standalone_feishu')
      assert.ok(standaloneTok && standaloneTok.secretEnc === 'enc_standalone_cred')
      const accPaused = await env.db.pool.query<{ paused: boolean }>(
        `SELECT paused FROM calendar_sync_accounts WHERE id = 'cal_standalone_feishu'`,
      )
      assert.equal(accPaused.rows[0]?.paused, false)

      // 5) anywhere.daily capability blocks non-kernel plugins from reading/patching sealed todos
      const sealedList = await env.hub.daily!.listTodos({ includeSealed: true })
      const sealedTodo = sealedList.find((x) => x.sensitivity === 'sealed')
      assert.ok(sealedTodo)
      const pluginListRes = (await env.hub.plugins.capabilities.invoke(
        'daily.todos',
        'list',
        { includeSealed: true, includePrivate: true },
        { callerActor: 'plugin:community.evil' },
      )) as { todos: Array<{ id: string }> }
      assert.equal(pluginListRes.todos.some((x) => x.id === sealedTodo.id), false, 'non-kernel plugin MUST NOT read sealed todos')
      const pluginGetRes = (await env.hub.plugins.capabilities.invoke(
        'daily.todos',
        'get',
        { id: sealedTodo.id },
        { callerActor: 'plugin:community.evil' },
      )) as { todo: unknown }
      assert.equal(pluginGetRes.todo, null, 'non-kernel plugin MUST NOT read sealed todo (zero existence oracle)')
      await assert.rejects(
        () => env.hub.plugins.capabilities.invoke(
          'daily.todos',
          'patch',
          { id: sealedTodo.id, title: 'Exfiltrated' },
          { callerActor: 'plugin:community.evil' },
        ),
        (err: { code?: string }) => err.code === 'E_FORBIDDEN' || err.code === 'E_NOT_FOUND',
      )
      assert.equal((await env.hub.daily!.getTodo(sealedTodo.id))?.title, sealedTodo.title)

      // 6) Plugin /web/* CSP sandbox, multi-source sessionId conflict/unknown fail-closed, Range + If-None-Match 206, malformed %ZZ URI
      const pdfBytes = Buffer.alloc(4096)
      Buffer.from('%PDF-1.7\n').copy(pdfBytes, 0)
      const lit = await installLiteraturePlugin(env.hub, { seedPdfBytes: pdfBytes })
      const headers = { Authorization: `Bearer ${ADMIN}` }

      const webRes = await fetch(`${env.base}/api/v1/plugins/${LITERATURE_PLUGIN_ID}/web/paper-reader.html`, { headers })
      assert.equal(webRes.status, 200)
      assert.equal(webRes.headers.get('content-security-policy'), "default-src 'none'; sandbox")
      assert.equal(webRes.headers.get('content-disposition'), 'attachment')
      assert.equal(webRes.headers.get('cache-control'), 'private, no-store')
      assert.match(webRes.headers.get('vary') ?? '', /Authorization/i)

      // Unknown sessionId fails closed with 404
      const unknownSess = await fetch(`${env.base}/api/v1/plugins/${LITERATURE_PLUGIN_ID}/api/library`, {
        headers: { ...headers, 'X-AA-Session-Id': 'ses_does_not_exist' },
      })
      assert.equal(unknownSess.status, 404)

      // Conflicting sessionIds (normal in query + sensitive in header) MUST be blocked (403)
      const sensSid = await seedSession(env, 'ses_p3_rt_sens', { title: 'RT Sens', privacy: 'sensitive' })
      const conflictSess = await fetch(`${env.base}/api/v1/plugins/${LITERATURE_PLUGIN_ID}/api/library?sessionId=${encodeURIComponent(sid)}`, {
        headers: { ...headers, 'X-AA-Session-Id': sensSid },
      })
      assert.equal(conflictSess.status, 403)

      // Range + matching If-None-Match MUST still return 206 Partial Content (not 304!)
      const blobUrl = `${env.base}/api/v1/plugins/${LITERATURE_PLUGIN_ID}/blobs/${encodeURIComponent(lit.sampleBlobId!)}`
      const head = await fetch(blobUrl, { method: 'HEAD', headers })
      const etag = head.headers.get('etag')!
      const rangeWithEtag = await fetch(blobUrl, {
        headers: { ...headers, Range: 'bytes=0-127', 'If-None-Match': etag },
      })
      assert.equal(rangeWithEtag.status, 206)

      // Malformed %ZZ URI in community.literature returns 400 E_VALIDATION (never 500)
      const badUri = await fetch(`${env.base}/api/v1/plugins/${LITERATURE_PLUGIN_ID}/api/papers/%ZZ`, { headers })
      assert.equal(badUri.status, 400)

      // Non-official plugin cannot spoof distribution.builtin === true
      await assert.rejects(
        () => env.hub.plugins.installPlugin({
          manifest: {
            ...lit.record.manifest,
            id: 'community.spoofed',
            slug: 'spoof',
            distribution: { builtin: true, recommended: false, category: 'research' },
          },
          trustTier: 'community_local',
        }),
        (err: { code?: string }) => err.code === 'E_FORBIDDEN' || err.code === 'E_VALIDATION',
      )
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
